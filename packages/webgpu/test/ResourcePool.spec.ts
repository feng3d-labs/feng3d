import { describe, expect, it } from 'vitest';

import {
    createGpuBufferPoolKey,
    createGpuTexturePoolKey,
    createResourcePool,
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
