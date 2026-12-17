/**
 * 共享虚拟几何资产实例缓存（M2 #1062 Phase C）。
 *
 * 多个运行时（编辑器多个 `VirtualMeshRenderer` 组件、示例多个实例）引用同一资产
 * （同一解析后 URL / 缓存键）时，只执行一次 fetch / parse / decode / unpack，并把同一份
 * `parsed` / `geometry` / `baseline` / `stats` 数据对象复用给所有运行时：
 * - CPU 侧：避免重复解码/解包与重复内存；
 * - GPU 侧：`@feng3d/webgpu` 按 ArrayBuffer → `Buffer` 数据对象缓存（WeakMap）并按键复用
 *   `WGPUBuffer`，因此同一份 typed array 的顶点/法线/索引/簇缓冲天然共享；
 * - 引用计数：每个运行时持有一个租约（`SharedAssetLease`），`dispose()` 释放；引用数归零时
 *   缓存条目移除（下次加载重新读取），避免常驻泄漏。
 *
 * 缓存一律 lazy-init（AGENTS.md §15 R2：模块顶层不创建 `new Map()`）。
 */
import type { VirtualMeshPreloadedAsset } from './VirtualMeshRuntime';

/** 共享资产缓存条目统计快照 */
export interface VirtualMeshAssetCacheStats
{
    /** 当前活跃缓存键数 */
    readonly entries: number;
    /** 实际执行加载的次数（未命中缓存） */
    readonly loads: number;
    /** 命中缓存（复用已加载或正在加载的资产）次数 */
    readonly hits: number;
    /** 未命中次数（= loads） */
    readonly misses: number;
    /** 正在进行中的加载数 */
    readonly inFlight: number;
    /** 当前缓存持有的唯一资产几何字节（不重复计） */
    readonly uniqueGeometryBytes: number;
    /** 所有运行时若各自加载会占用的几何字节合计（用于量化共享节省） */
    readonly allocatedGeometryBytes: number;
    /** 因共享而避免的几何字节（allocated - unique，≥ 0） */
    readonly savedGeometryBytes: number;
    /** 加载耗时合计（ms，仅实际加载） */
    readonly loadMsTotal: number;
}

/** 共享资产租约（运行时持有；释放后幂等） */
export interface SharedAssetLease
{
    readonly key: string;
    /** 共享的预加载资产（同一缓存键下所有租约引用同一对象） */
    readonly asset: VirtualMeshPreloadedAsset;
    /** 本次获取是否命中缓存（false = 本次实际加载） */
    readonly reused: boolean;
    /** 当前租约对应的引用数（读取时实时值） */
    readonly refCount: number;
    /** 该资产几何字节（顶点位置/法线/索引/簇结构体） */
    readonly geometryBytes: number;
    /** 本次租约加载耗时（复用命中为 0） */
    readonly loadMs: number;
    /** 释放租约（幂等；引用数归零时删除缓存条目） */
    release(): void;
}

/** 共享资产运行期信息（运行时快照用） */
export interface VirtualMeshSharedAssetInfo
{
    readonly key: string;
    readonly reused: boolean;
    readonly refCount: number;
    readonly geometryBytes: number;
    readonly loadMs: number;
}

interface CacheEntry
{
    readonly key: string;
    readonly promise: Promise<VirtualMeshPreloadedAsset>;
    asset: VirtualMeshPreloadedAsset | null;
    refs: number;
    loadMs: number;
    removed: boolean;
}

interface CacheState
{
    readonly entries: Map<string, CacheEntry>;
    loads: number;
    hits: number;
    misses: number;
    loadMsTotal: number;
}

let cacheState: CacheState | null = null;

function getCacheState(): CacheState
{
    if (!cacheState)
    {
        cacheState = {
            entries: new Map(),
            loads: 0,
            hits: 0,
            misses: 0,
            loadMsTotal: 0,
        };
    }

    return cacheState;
}

/** 计算预加载资产的几何字节（顶点位置/法线/索引/簇结构体） */
export function computePreloadedGeometryBytes(asset: Pick<VirtualMeshPreloadedAsset, 'geometry'>): number
{
    const g = asset.geometry;

    return g.vertexPos.byteLength + g.vertexNormal.byteLength + g.indices.byteLength + g.clusterU32.byteLength;
}

/**
 * 获取共享资产租约。
 *
 * 同一 `key` 的在途加载会被复用（并发组件只触发一次加载）；加载失败时条目移除并重新抛出，
 * 后续调用可重试。调用方必须在使用完毕后 `release()`。
 *
 * @param key 缓存键（通常为解析后的资产 URL + 加载参数）
 * @param loader 实际加载函数（仅未命中缓存时调用）
 */
export async function acquireSharedVirtualMeshAsset(
    key: string,
    loader: () => Promise<VirtualMeshPreloadedAsset>,
): Promise<SharedAssetLease>
{
    const cache = getCacheState();
    let entry = cache.entries.get(key);
    let reused = true;

    if (!entry)
    {
        reused = false;
        cache.misses++;
        const startedAt = performance.now();
        const created: CacheEntry = {
            key,
            promise: null as unknown as Promise<VirtualMeshPreloadedAsset>,
            asset: null,
            refs: 0,
            loadMs: 0,
            removed: false,
        };
        const promise = (async () =>
        {
            try
            {
                const asset = await loader();
                created.asset = asset;
                created.loadMs = performance.now() - startedAt;
                cache.loads++;
                cache.loadMsTotal += created.loadMs;
                if (created.removed) cache.entries.delete(key);

                return asset;
            }
            catch (err)
            {
                if (cache.entries.get(key) === created) cache.entries.delete(key);
                throw err;
            }
        })();

        (created as { promise: Promise<VirtualMeshPreloadedAsset> }).promise = promise;
        cache.entries.set(key, created);
        entry = created;
    }
    else
    {
        cache.hits++;
    }

    const currentEntry = entry;
    currentEntry.refs++;

    let asset: VirtualMeshPreloadedAsset;

    try
    {
        asset = await currentEntry.promise;
    }
    catch (err)
    {
        currentEntry.refs = Math.max(0, currentEntry.refs - 1);
        throw err;
    }

    let released = false;
    const geometryBytes = computePreloadedGeometryBytes(asset);
    const leaseLoadMs = reused ? 0 : currentEntry.loadMs;
    const lease: SharedAssetLease = {
        key,
        asset,
        reused,
        geometryBytes,
        loadMs: leaseLoadMs,
        get refCount() { return currentEntry.refs; },
        release()
        {
            if (released) return;
            released = true;
            currentEntry.refs = Math.max(0, currentEntry.refs - 1);
            if (currentEntry.refs === 0)
            {
                currentEntry.removed = true;
                if (cache.entries.get(key) === currentEntry) cache.entries.delete(key);
            }
        },
    };

    return lease;
}

/** 读取共享资产缓存统计快照（无缓存时返回全零） */
export function getVirtualMeshAssetCacheStats(): VirtualMeshAssetCacheStats
{
    const cache = cacheState;
    if (!cache)
    {
        return {
            entries: 0,
            loads: 0,
            hits: 0,
            misses: 0,
            inFlight: 0,
            uniqueGeometryBytes: 0,
            allocatedGeometryBytes: 0,
            savedGeometryBytes: 0,
            loadMsTotal: 0,
        };
    }

    let uniqueGeometryBytes = 0;
    let allocatedGeometryBytes = 0;
    let inFlight = 0;

    for (const entry of cache.entries.values())
    {
        if (!entry.asset)
        {
            inFlight++;
            continue;
        }
        const bytes = computePreloadedGeometryBytes(entry.asset);

        uniqueGeometryBytes += bytes;
        allocatedGeometryBytes += bytes * Math.max(1, entry.refs);
    }

    return {
        entries: cache.entries.size,
        loads: cache.loads,
        hits: cache.hits,
        misses: cache.misses,
        inFlight,
        uniqueGeometryBytes,
        allocatedGeometryBytes,
        savedGeometryBytes: Math.max(0, allocatedGeometryBytes - uniqueGeometryBytes),
        loadMsTotal: cache.loadMsTotal,
    };
}

/** 清空共享资产缓存（测试/场景切换用；不释放已返回的租约引用，仅移除缓存映射） */
export function resetVirtualMeshAssetCache(): void
{
    if (!cacheState) return;
    for (const entry of cacheState.entries.values()) entry.removed = true;
    cacheState.entries.clear();
    cacheState = null;
}
