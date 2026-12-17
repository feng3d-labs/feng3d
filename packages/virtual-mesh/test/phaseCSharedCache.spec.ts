/**
 * #1062 Phase C：共享资产实例缓存与 assetId 间接引用数据校验。
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
    acquireSharedVirtualMeshAsset,
    computePreloadedGeometryBytes,
    createVirtualMeshAsset,
    getVirtualMeshAssetCacheStats,
    resetVirtualMeshAssetCache,
    validateVirtualMeshAsset,
    type VirtualMeshPreloadedAsset,
} from '@feng3d/virtual-mesh';

function createFakePreloaded(tag = 'a'): VirtualMeshPreloadedAsset
{
    const vertexPos = new Float32Array(16);
    const vertexNormal = new Uint32Array(4);
    const indices = new Uint32Array(8);
    const clusterU32 = new Uint32Array(20);

    return {
        parsed: { header: { totalClusters: 1, assetUrl: tag } } as never,
        geometry: {
            vertexPos,
            vertexNormal,
            indices,
            clusterU32,
            stats: { totalVertices: 4, totalTriangles: 2, totalIndexWords: 3, decodedAabbMin: [0, 0, 0], decodedAabbMax: [1, 1, 1] },
            unpackMs: 1,
        } as never,
        baseline: { positions: new Float32Array(), normals: new Float32Array(), colors: new Float32Array(), indices: new Uint32Array(), vertexCount: 0, triangleCount: 0, buildMs: 0 } as never,
        stats: {
            assetUrl: tag,
            fetchMs: 1,
            parseMs: 2,
            decodeMs: 3,
            unpackMs: 4,
            totalTriangles: 2,
        } as never,
    };
}

afterEach(() =>
{
    resetVirtualMeshAssetCache();
});

describe('共享虚拟几何资产实例缓存（#1062 Phase C）', () =>
{
    it('空缓存/重置统计安全（无缓存时全零、重复 reset 幂等）；在途加载计入 inFlight，重置后在途结果不重新入缓存', async () =>
    {
        resetVirtualMeshAssetCache();
        resetVirtualMeshAssetCache();
        expect(getVirtualMeshAssetCacheStats()).toEqual({
            entries: 0,
            loads: 0,
            hits: 0,
            misses: 0,
            inFlight: 0,
            uniqueGeometryBytes: 0,
            allocatedGeometryBytes: 0,
            savedGeometryBytes: 0,
            loadMsTotal: 0,
        });

        let resolveLoader: ((asset: VirtualMeshPreloadedAsset) => void) | null = null;
        const pending = acquireSharedVirtualMeshAsset('in-flight', () => new Promise<VirtualMeshPreloadedAsset>((resolve) =>
        {
            resolveLoader = resolve;
        }));
        const inFlightStats = getVirtualMeshAssetCacheStats();

        expect(inFlightStats.entries).toBe(1);
        expect(inFlightStats.inFlight).toBe(1);
        expect(inFlightStats.uniqueGeometryBytes).toBe(0);
        expect(getVirtualMeshAssetCacheStats().misses).toBe(1);

        // 在途期间重置：加载完成后条目不应重新入缓存
        resetVirtualMeshAssetCache();
        resolveLoader!(createFakePreloaded('late'));
        const lease = await pending;

        expect(lease.reused).toBe(false);
        expect(lease.refCount).toBe(1);
        expect(lease.geometryBytes).toBe(192);
        expect(getVirtualMeshAssetCacheStats().entries).toBe(0);
        lease.release();
        expect(getVirtualMeshAssetCacheStats().entries).toBe(0);

        // 在途期间重置且加载失败：条目已被移除，catch 清理分支安全
        let rejectLoader: ((err: Error) => void) | null = null;
        const failing = acquireSharedVirtualMeshAsset('in-flight-fail', () => new Promise<VirtualMeshPreloadedAsset>((_resolve, reject) =>
        {
            rejectLoader = reject;
        }));

        resetVirtualMeshAssetCache();
        rejectLoader!(new Error('late-fail'));
        await expect(failing).rejects.toThrow('late-fail');
        expect(getVirtualMeshAssetCacheStats().entries).toBe(0);
        expect(getVirtualMeshAssetCacheStats().inFlight).toBe(0);
    });

    it('并发获取同一缓存键只加载一次；第二个租约复用同一对象并正确引用计数', async () =>
    {
        let loads = 0;
        const loader = async () =>
        {
            loads++;

            return createFakePreloaded('shared');
        };
        const [a, b] = await Promise.all([
            acquireSharedVirtualMeshAsset('virtual-mesh/cube.vgm', loader),
            acquireSharedVirtualMeshAsset('virtual-mesh/cube.vgm', loader),
        ]);

        expect(loads).toBe(1);
        expect(a.reused).toBe(false);
        expect(b.reused).toBe(true);
        expect(a.asset).toBe(b.asset);
        expect(a.refCount).toBe(2);
        expect(b.refCount).toBe(2);
        expect(a.geometryBytes).toBe(64 + 16 + 32 + 80);
        expect(b.geometryBytes).toBe(a.geometryBytes);
        expect(a.loadMs).toBeGreaterThanOrEqual(0);
        expect(b.loadMs).toBe(0);
        expect(computePreloadedGeometryBytes(a.asset)).toBe(64 + 16 + 32 + 80);

        const stats = getVirtualMeshAssetCacheStats();

        expect(stats.entries).toBe(1);
        expect(stats.loads).toBe(1);
        expect(stats.misses).toBe(1);
        expect(stats.hits).toBe(1);
        expect(stats.uniqueGeometryBytes).toBe(192);
        expect(stats.allocatedGeometryBytes).toBe(384);
        expect(stats.savedGeometryBytes).toBe(192);
        expect(stats.inFlight).toBe(0);

        // 释放一个仍保留缓存；全部释放后条目移除
        a.release();
        a.release(); // 幂等
        expect(b.refCount).toBe(1);
        expect(getVirtualMeshAssetCacheStats().entries).toBe(1);
        b.release();
        expect(getVirtualMeshAssetCacheStats().entries).toBe(0);

        // 重新获取 → 重新加载（命中计数不再增加）
        const c = await acquireSharedVirtualMeshAsset('virtual-mesh/cube.vgm', loader);

        expect(loads).toBe(2);
        expect(c.reused).toBe(false);
        expect(c.refCount).toBe(1);
        c.release();
    });

    it('加载失败移除条目并允许重试；不同缓存键互不共享', async () =>
    {
        let attempts = 0;

        await expect(acquireSharedVirtualMeshAsset('bad', async () =>
        {
            attempts++;
            throw new Error('boom');
        })).rejects.toThrow('boom');
        expect(attempts).toBe(1);
        expect(getVirtualMeshAssetCacheStats().entries).toBe(0);

        const ok = await acquireSharedVirtualMeshAsset('bad', async () =>
        {
            attempts++;

            return createFakePreloaded('ok');
        });

        expect(attempts).toBe(2);
        expect(ok.reused).toBe(false);
        ok.release();

        const x = await acquireSharedVirtualMeshAsset('a', async () => createFakePreloaded('a'));
        const y = await acquireSharedVirtualMeshAsset('b', async () => createFakePreloaded('b'));

        expect(x.asset).not.toBe(y.asset);
        expect(getVirtualMeshAssetCacheStats().entries).toBe(2);
        expect(getVirtualMeshAssetCacheStats().savedGeometryBytes).toBe(0);
        x.release();
        y.release();
        // 空缓存统计全零
        expect(getVirtualMeshAssetCacheStats()).toEqual({
            entries: 0,
            loads: 3,
            hits: 0,
            misses: 4,
            inFlight: 0,
            uniqueGeometryBytes: 0,
            allocatedGeometryBytes: 0,
            savedGeometryBytes: 0,
            loadMsTotal: expect.any(Number),
        });
    });
});

describe('assetId 间接引用数据校验（#1062 Phase C）', () =>
{
    it('允许仅提供 assetId 的引用；两者皆空仍非法；assetId 非字符串非法', () =>
    {
        expect(validateVirtualMeshAsset({ __type__: 'VirtualMeshAsset', assetUrl: '' }).ok).toBe(false);
        expect(validateVirtualMeshAsset({ __type__: 'VirtualMeshAsset', assetUrl: '   ' }).ok).toBe(false);
        expect(validateVirtualMeshAsset({ __type__: 'VirtualMeshAsset', assetUrl: '', assetId: 'vm-1' }).ok).toBe(true);
        expect(validateVirtualMeshAsset({ __type__: 'VirtualMeshAsset', assetUrl: 'a.vgm', assetId: 'vm-1' }).ok).toBe(true);
        expect(validateVirtualMeshAsset({ __type__: 'VirtualMeshAsset', assetUrl: 'a.vgm', assetId: 5 }).errors.join()).toContain('assetId');
        const asset = createVirtualMeshAsset({ assetUrl: '', assetId: 'vm-1' });

        expect(asset.assetId).toBe('vm-1');
        expect(asset.assetUrl).toBe('');
    });
});
