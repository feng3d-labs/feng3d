import { describe, expect, it } from 'vitest';

import {
    createEmptyResourcePoolStats,
    createGpuBufferPoolKey,
    createGpuTexturePoolKey,
    createResourcePool,
    estimateGpuTexturePoolBytes,
} from '../src/utils/ResourcePool';
import type { PoolableResource } from '../src/utils/ResourcePool';

/**
 * GPU 资源池语义（issue #98）。
 *
 * 只需要对象身份与销毁计数，不需要真 GPU 资源——池是纯逻辑，与 device 的实际实现无关。
 */
interface FakeResource extends PoolableResource
{
    readonly name: string;
    destroyed: number;
}

function makeResource(name: string): FakeResource
{
    return {
        name,
        destroyed: 0,
        destroy()
        {
            this.destroyed++;
        },
    };
}

describe('GPU 资源池（issue #98）', () =>
{
    const mkDevice = () => ({}) as GPUDevice;

    it('acquire 未命中时调用注入工厂，release 后同 key acquire 复用并更新统计', () =>
    {
        const device = mkDevice();
        let createdIndex = 0;
        const pool = createResourcePool<FakeResource>({
            create: () =>
            {
                createdIndex++;

                return makeResource(`created-${createdIndex}`);
            },
        });

        const first = pool.acquire(device, 'buffer|16|32');

        expect(first.name).toBe('created-1');
        expect(pool.getStats(device)).toMatchObject({
            hits: 0,
            misses: 1,
            creates: 1,
            reused: 0,
            released: 0,
            idle: 0,
        });

        pool.release(device, 'buffer|16|32', first);

        const second = pool.acquire(device, 'buffer|16|32');

        expect(second).toBe(first);
        expect(createdIndex).toBe(1);
        expect(pool.getStats(device)).toMatchObject({
            hits: 1,
            misses: 1,
            creates: 1,
            reused: 1,
            released: 1,
            idle: 0,
        });
    });

    it('不同用途或规格 key 不复用', () =>
    {
        const device = mkDevice();
        let created = 0;
        const pool = createResourcePool<FakeResource>({
            create: (_device, key) =>
            {
                created++;

                return makeResource(key);
            },
        });
        const first = pool.acquire(device, createGpuBufferPoolKey({ size: 16, usage: 0x20 }));

        pool.release(device, createGpuBufferPoolKey({ size: 16, usage: 0x20 }), first);

        const second = pool.acquire(device, createGpuBufferPoolKey({ size: 32, usage: 0x20 }));

        expect(second).not.toBe(first);
        expect(created).toBe(2);
        expect(pool.getStats(device).reused).toBe(0);
    });

    it('release 后延迟 N 帧才销毁，延迟窗口内仍可复用', () =>
    {
        const device = mkDevice();
        const pool = createResourcePool<FakeResource>({
            create: () => makeResource('created'),
            releaseDelayFrames: 2,
        });
        const resource = pool.acquire(device, 'k');

        pool.release(device, 'k', resource);
        pool.advanceFrame(device);

        expect(resource.destroyed).toBe(0);
        expect(pool.acquire(device, 'k')).toBe(resource);

        pool.release(device, 'k', resource);
        pool.advanceFrame(device);

        expect(resource.destroyed).toBe(0);
        expect(pool.getStats(device).idle).toBe(1);

        pool.advanceFrame(device);

        expect(resource.destroyed).toBe(1);
        expect(pool.getStats(device)).toMatchObject({ destroyed: 1, expired: 1, idle: 0 });
    });

    it('池满时立即按最旧优先淘汰，超时统计与销毁统计分开', () =>
    {
        const device = mkDevice();
        const pool = createResourcePool<FakeResource>({
            create: () => makeResource('created'),
            maxIdlePerKey: 1,
            releaseDelayFrames: 3,
        });
        const first = pool.acquire(device, 'k');
        const second = pool.acquire(device, 'k');

        pool.release(device, 'k', first);
        pool.release(device, 'k', second);

        expect(first.destroyed).toBe(1);
        expect(second.destroyed).toBe(0);
        expect(pool.getStats(device)).toMatchObject({ idle: 1, destroyed: 1, expired: 0 });
    });

    it('Buffer/Texture key 包含用途、尺寸、格式与 usage，且 viewFormats 顺序无关', () =>
    {
        expect(createGpuBufferPoolKey({ size: 16, usage: 0x20 }))
            .toBe('buffer|16|32');

        const textureA = createGpuTexturePoolKey({
            size: [4, 8, 2],
            format: 'rgba8unorm',
            usage: 0x11,
            dimension: '2d',
            mipLevelCount: 1,
            sampleCount: 1,
            viewFormats: ['rgba8unorm-srgb', 'rgba8unorm'],
        });
        const textureB = createGpuTexturePoolKey({
            size: [4, 8, 2],
            format: 'rgba8unorm',
            usage: 0x11,
            dimension: '2d',
            mipLevelCount: 1,
            sampleCount: 1,
            viewFormats: ['rgba8unorm', 'rgba8unorm-srgb'],
        });

        expect(textureA).toContain('texture|4x8x2|rgba8unorm|17');
        expect(textureA).toBe(textureB);
        expect(textureA).not.toBe(createGpuTexturePoolKey({
            size: [4, 8, 2],
            format: 'bgra8unorm',
            usage: 0x11,
        }));
    });

    it('空池 take 返回 undefined', () =>
    {
        const pool = createResourcePool<PoolableResource>();

        expect(pool.take(mkDevice(), 'k')).toBeUndefined();
        expect(pool.getStats(mkDevice()).idle).toBe(0);
    });

    it('put 后 take 拿回同一对象，并计入 released / reused', () =>
    {
        const device = mkDevice();
        const pool = createResourcePool<PoolableResource>();
        const resource = makeResource('a');

        pool.put(device, 'k', resource);
        expect(pool.getStats(device)).toMatchObject({ reused: 0, released: 1, destroyed: 0, idle: 1 });

        expect(pool.take(device, 'k')).toBe(resource);
        expect(pool.getStats(device)).toMatchObject({ reused: 1, released: 1, destroyed: 0, idle: 0 });
        expect(resource.destroyed).toBe(0);
    });

    it('不同规格键互不串用', () =>
    {
        const device = mkDevice();
        const pool = createResourcePool<PoolableResource>();

        pool.put(device, '16', makeResource('a'));

        expect(pool.take(device, '32')).toBeUndefined();
        expect(pool.getStats(device).idle).toBe(1);
    });

    it('单键容量溢出：淘汰最旧（take 从最新开始出池）', () =>
    {
        const device = mkDevice();
        const pool = createResourcePool<PoolableResource>({ maxIdlePerKey: 2, maxIdleTotal: 8 });
        const r1 = makeResource('r1');
        const r2 = makeResource('r2');
        const r3 = makeResource('r3');

        pool.put(device, 'k', r1);
        pool.put(device, 'k', r2);
        pool.put(device, 'k', r3);

        expect(r1.destroyed).toBe(1);
        expect(pool.getStats(device).idle).toBe(2);
        expect(pool.take(device, 'k')).toBe(r3);
        expect(pool.take(device, 'k')).toBe(r2);
        expect(pool.take(device, 'k')).toBeUndefined();
    });

    it('单 device 总容量溢出：跨键淘汰最旧', () =>
    {
        const device = mkDevice();
        const pool = createResourcePool<PoolableResource>({ maxIdlePerKey: 4, maxIdleTotal: 3 });
        const a1 = makeResource('a1');
        const b1 = makeResource('b1');

        pool.put(device, 'a', a1);
        pool.put(device, 'b', b1);
        pool.put(device, 'a', makeResource('a2'));
        expect(pool.getStats(device).idle).toBe(3);

        // 第 4 个入池触发跨键淘汰：最旧的是键 a 的 a1
        pool.put(device, 'b', makeResource('b2'));

        expect(a1.destroyed).toBe(1);
        expect(b1.destroyed).toBe(0);
        expect(pool.getStats(device).idle).toBe(3);
        expect(pool.getStats(device).destroyed).toBe(1);
    });

    it('clear 销毁全部闲置资源并清空池', () =>
    {
        const device = mkDevice();
        const pool = createResourcePool<PoolableResource>();
        const r1 = makeResource('r1');
        const r2 = makeResource('r2');

        pool.put(device, 'a', r1);
        pool.put(device, 'b', r2);
        pool.clear(device);

        expect(r1.destroyed).toBe(1);
        expect(r2.destroyed).toBe(1);
        expect(pool.getStats(device).idle).toBe(0);
        expect(pool.take(device, 'a')).toBeUndefined();
    });

    it('容量为 0 等价于关闭池化：put 立即销毁', () =>
    {
        const device = mkDevice();
        const pool = createResourcePool<PoolableResource>({ maxIdleTotal: 0 });
        const resource = makeResource('a');

        pool.put(device, 'k', resource);

        expect(resource.destroyed).toBe(1);
        expect(pool.take(device, 'k')).toBeUndefined();
    });

    it('提供 onDestroy 时由回调负责释放（不调用 resource.destroy）', () =>
    {
        const device = mkDevice();
        const destroyed: string[] = [];
        const pool = createResourcePool<PoolableResource>({
            maxIdleTotal: 1,
            onDestroy: (_device, resource) =>
            {
                destroyed.push((resource as FakeResource).name);
            },
        });
        const r1 = makeResource('r1');
        const r2 = makeResource('r2');

        pool.put(device, 'k', r1);
        pool.put(device, 'k', r2);

        expect(destroyed).toEqual(['r1']);
        expect(r1.destroyed).toBe(0);
        expect(r2.destroyed).toBe(0);
    });

    it('未使用过的 device 读数为全 0，且不同 device 的池互不影响', () =>
    {
        const deviceA = mkDevice();
        const deviceB = mkDevice();
        const pool = createResourcePool<PoolableResource>();

        expect(pool.getStats(deviceA)).toMatchObject({ reused: 0, released: 0, destroyed: 0, idle: 0 });

        pool.put(deviceA, 'k', makeResource('a'));

        expect(pool.getStats(deviceB).idle).toBe(0);
        expect(pool.take(deviceB, 'k')).toBeUndefined();
        expect(pool.take(deviceA, 'k')).toBeDefined();
    });
});

/**
 * 字节预算（issue #98 阶段 3）。
 *
 * 池只认调用方给的 `estimateSize`，因此这里用带字节数的假资源验证淘汰与记账；
 * 纹理估算本身的精度边界单独测 `estimateGpuTexturePoolBytes`。
 */
interface SizedResource extends PoolableResource
{
    readonly name: string;
    /** estimateSize 读取的估算字节数；允许写入非法值以验证池的兜底 */
    bytes: number;
    destroyed: number;
}

function makeSizedResource(name: string, bytes: number): SizedResource
{
    return {
        name,
        bytes,
        destroyed: 0,
        destroy()
        {
            this.destroyed++;
        },
    };
}

describe('GPU 资源池字节预算（issue #98 阶段 3）', () =>
{
    const mkDevice = () => ({}) as GPUDevice;
    const sizeOf = (resource: SizedResource) => resource.bytes;

    it('超过字节预算时跨键按最旧优先淘汰，负数不出现', () =>
    {
        const device = mkDevice();
        const pool = createResourcePool<SizedResource>({
            maxIdlePerKey: 8,
            maxIdleTotal: 16,
            maxIdleBytes: 100,
            releaseDelayFrames: 4,
            estimateSize: sizeOf,
        });
        const a1 = makeSizedResource('a1', 40);
        const b1 = makeSizedResource('b1', 40);
        const a2 = makeSizedResource('a2', 40);

        pool.release(device, 'a', a1);
        pool.release(device, 'b', b1);
        pool.release(device, 'a', a2);

        // 80 + 40 > 100：淘汰 Map 里最旧桶的桶头（a1）
        expect(a1.destroyed).toBe(1);
        expect(b1.destroyed).toBe(0);
        expect(a2.destroyed).toBe(0);
        expect(pool.getStats(device)).toEqual({
            hits: 0,
            misses: 0,
            creates: 0,
            reused: 0,
            released: 3,
            expired: 0,
            destroyed: 1,
            idle: 2,
            idleBytes: 80,
            releasedBytes: 120,
            reusedBytes: 0,
            destroyedBytes: 40,
            peakIdleBytes: 80,
        });

        // 命中带走最新项（a2）后字节数同步扣减
        expect(pool.take(device, 'a')).toBe(a2);
        expect(pool.getStats(device)).toMatchObject({ idle: 1, idleBytes: 40, reused: 1, reusedBytes: 40 });
        expect(pool.getStats(device).idleBytes).toBeLessThan(100);
    });

    it('条数上限与字节预算同时生效，取先到者', () =>
    {
        const device = mkDevice();
        const countFirst = createResourcePool<SizedResource>({
            maxIdlePerKey: 2,
            maxIdleTotal: 8,
            maxIdleBytes: 10_000,
            releaseDelayFrames: 4,
            estimateSize: sizeOf,
        });
        const r1 = makeSizedResource('r1', 10);
        const r2 = makeSizedResource('r2', 10);
        const r3 = makeSizedResource('r3', 10);

        countFirst.release(device, 'k', r1);
        countFirst.release(device, 'k', r2);
        countFirst.release(device, 'k', r3);

        // 单键 2 条先到：淘汰 r1，字节只有 20
        expect(r1.destroyed).toBe(1);
        expect(countFirst.getStats(device)).toMatchObject({ idle: 2, idleBytes: 20, destroyedBytes: 10 });

        const byteFirst = createResourcePool<SizedResource>({
            maxIdlePerKey: 8,
            maxIdleTotal: 8,
            maxIdleBytes: 50,
            releaseDelayFrames: 4,
            estimateSize: sizeOf,
        });
        const big1 = makeSizedResource('big1', 30);
        const big2 = makeSizedResource('big2', 30);

        byteFirst.release(device, 'a', big1);
        byteFirst.release(device, 'b', big2);

        // 条数远未到上限，30 + 30 > 50 由字节预算先触发
        expect(big1.destroyed).toBe(1);
        expect(byteFirst.getStats(device)).toMatchObject({ idle: 1, idleBytes: 30, destroyedBytes: 30 });
    });

    it('单个资源就超过整池预算时不驻留（避免入池即永久越界）', () =>
    {
        const device = mkDevice();
        const pool = createResourcePool<SizedResource>({
            maxIdleBytes: 64,
            releaseDelayFrames: 4,
            estimateSize: sizeOf,
        });
        const huge = makeSizedResource('huge', 100);

        pool.release(device, 'k', huge);

        expect(huge.destroyed).toBe(1);
        expect(pool.getStats(device)).toEqual({
            hits: 0,
            misses: 0,
            creates: 0,
            reused: 0,
            released: 1,
            expired: 0,
            destroyed: 1,
            idle: 0,
            idleBytes: 0,
            releasedBytes: 100,
            reusedBytes: 0,
            destroyedBytes: 100,
            peakIdleBytes: 0,
        });
        expect(pool.take(device, 'k')).toBeUndefined();
        expect(pool.getStats(device).misses).toBe(1);
    });

    it('超预算的归还不得先淘汰已有驻留项（它注定进不了池）', () =>
    {
        const device = mkDevice();
        const pool = createResourcePool<SizedResource>({
            // 单键只留 1 条：若先按条数淘汰，会把 kept 白扔
            maxIdlePerKey: 1,
            maxIdleTotal: 4,
            maxIdleBytes: 100,
            releaseDelayFrames: 4,
            estimateSize: sizeOf,
        });
        const kept = makeSizedResource('kept', 20);
        const huge = makeSizedResource('huge', 200);

        pool.release(device, 'k', kept);
        pool.release(device, 'k', huge);

        expect(kept.destroyed).toBe(0);
        expect(huge.destroyed).toBe(1);
        expect(pool.getStats(device)).toMatchObject({ idle: 1, idleBytes: 20, destroyedBytes: 200 });
        expect(pool.take(device, 'k')).toBe(kept);
    });

    it('估算值非法（NaN / 负数 / Infinity）按 0 处理，小数向下取整', () =>
    {
        const device = mkDevice();
        const pool = createResourcePool<SizedResource>({
            maxIdleBytes: 1000,
            releaseDelayFrames: 4,
            estimateSize: sizeOf,
        });

        pool.release(device, 'a', makeSizedResource('nan', Number.NaN));
        pool.release(device, 'b', makeSizedResource('negative', -5));
        pool.release(device, 'c', makeSizedResource('fraction', 10.9));
        pool.release(device, 'd', makeSizedResource('infinite', Number.POSITIVE_INFINITY));

        // 只有 10.9 被记为 10；其余三项记 0，且预算不会被 NaN 卡死
        expect(pool.getStats(device)).toMatchObject({
            idle: 4,
            idleBytes: 10,
            releasedBytes: 10,
            peakIdleBytes: 10,
        });
        expect(pool.getStats(device).idleBytes).toBeLessThanOrEqual(1000);
    });

    it('字节预算为 0 等价于关闭池化：归还即销毁', () =>
    {
        const device = mkDevice();
        const pool = createResourcePool<SizedResource>({
            maxIdleBytes: 0,
            releaseDelayFrames: 4,
            estimateSize: sizeOf,
        });
        const resource = makeSizedResource('r', 40);

        pool.release(device, 'k', resource);

        expect(resource.destroyed).toBe(1);
        expect(pool.take(device, 'k')).toBeUndefined();
        expect(pool.getStats(device)).toMatchObject({ idle: 0, idleBytes: 0, destroyedBytes: 40 });
    });

    it('有限字节预算但缺少 estimateSize 时创建即抛错', () =>
    {
        expect(() => createResourcePool<PoolableResource>({ maxIdleBytes: 64 })).toThrow(/estimateSize/);
        // 预算为 0 不需要估算器（行为等于关闭池化）
        expect(() => createResourcePool<PoolableResource>({ maxIdleBytes: 0 })).not.toThrow();
    });

    it('超时回收与 clear 同步扣减池内字节，且满足 released = reused + destroyed + idle 不变式', () =>
    {
        const device = mkDevice();
        const pool = createResourcePool<SizedResource>({
            maxIdleBytes: 10_000,
            releaseDelayFrames: 1,
            estimateSize: sizeOf,
        });
        const expired = makeSizedResource('expired', 40);

        pool.release(device, 'k', expired);
        expect(pool.getStats(device).idleBytes).toBe(40);

        pool.advanceFrame(device);

        expect(expired.destroyed).toBe(1);
        expect(pool.getStats(device)).toMatchObject({
            idle: 0,
            idleBytes: 0,
            expired: 1,
            destroyedBytes: 40,
            peakIdleBytes: 40,
        });

        const kept = makeSizedResource('kept', 24);
        const reused = makeSizedResource('reused', 8);

        pool.release(device, 'a', kept);
        pool.release(device, 'b', reused);
        expect(pool.take(device, 'b')).toBe(reused);
        pool.clear(device);

        const stats = pool.getStats(device);

        expect(stats).toMatchObject({ idle: 0, idleBytes: 0, reusedBytes: 8, destroyedBytes: 64 });
        expect(stats.releasedBytes).toBe(stats.reusedBytes + stats.destroyedBytes + stats.idleBytes);
        expect(pool.take(device, 'a')).toBeUndefined();
        // 从未进过池的 device 返回全 0（每次都是独立对象）
        expect(createEmptyResourcePoolStats()).toEqual(pool.getStats(mkDevice()));
    });
});

describe('纹理字节估算精度（issue #98 阶段 3）', () =>
{
    it('未压缩格式按 尺寸 × 格式字节数 计算', () =>
    {
        // 4×4 rgba8unorm：16 像素 × 4 B
        expect(estimateGpuTexturePoolBytes({ width: 4, height: 4, bytesPerPixel: 4 })).toBe(64);
        // 512×512 rgba8unorm = 1 MiB
        expect(estimateGpuTexturePoolBytes({ width: 512, height: 512, bytesPerPixel: 4 })).toBe(1024 * 1024);
        // 深度/数组层与 MSAA 采样数参与计算
        expect(estimateGpuTexturePoolBytes({
            width: 4, height: 4, bytesPerPixel: 4, depthOrArrayLayers: 3, sampleCount: 4,
        })).toBe(64 * 3 * 4);
    });

    it('多 mip 用 4/3 近似：2 级比精确值高估约 6.7%，级数越多越接近', () =>
    {
        // 2 级精确值 = 4×4 + 2×2 = 20 像素 × 4 B = 80 B；近似值 = 64 × 4/3
        const twoLevels = estimateGpuTexturePoolBytes({ width: 4, height: 4, bytesPerPixel: 4, mipLevelCount: 2 });

        expect(twoLevels).toBeCloseTo(85.333, 2);
        expect((twoLevels - 80) / 80).toBeCloseTo(0.0667, 3);

        // 3 级精确值 = 16 + 4 + 1 = 21 像素；近似值 64 × 4/3，高估约 1.6%
        const threeLevels = estimateGpuTexturePoolBytes({ width: 4, height: 4, bytesPerPixel: 4, mipLevelCount: 3 });

        expect((threeLevels - 84) / 84).toBeCloseTo(0.0159, 3);
    });

    it('压缩格式 bytesPerPixel 为 0 时结果 0（完全低估，池仍按条数管理）', () =>
    {
        expect(estimateGpuTexturePoolBytes({ width: 1024, height: 1024, bytesPerPixel: 0 })).toBe(0);
    });

    it('不含 256 字节行对齐：窄纹理按逻辑字节计，实际分配可能远大于估算', () =>
    {
        const logical = estimateGpuTexturePoolBytes({ width: 3, height: 1, bytesPerPixel: 4 });

        // 逻辑 12 B；WebGPU 的 bytesPerRow 对齐到 256 B 时为 256 B（约 21.3 倍）
        expect(logical).toBe(12);
        expect(Math.ceil(256 / (3 * 4))).toBe(22);
    });

    it('mipLevelCount / sampleCount / depthOrArrayLayers 缺省或 0 时按 1 处理', () =>
    {
        expect(estimateGpuTexturePoolBytes({ width: 4, height: 4, bytesPerPixel: 4, mipLevelCount: 0 })).toBe(64);
        expect(estimateGpuTexturePoolBytes({ width: 4, height: 4, bytesPerPixel: 4, sampleCount: 0 })).toBe(64);
        expect(estimateGpuTexturePoolBytes({ width: 4, height: 4, bytesPerPixel: 4, depthOrArrayLayers: 0 })).toBe(64);
    });
});
