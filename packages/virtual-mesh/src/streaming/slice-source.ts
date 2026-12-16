/**
 * VGC1 切片字节源（#1059）：按 sliceIndex 通过 HTTP Range 拉取独立自描述 slice 字节段，
 * 提供同 slice 在途请求去重（in-flight dedup）、有界 LRU 字节缓存、完整字节回退与确定性 URL。
 *
 * 每个 slice 为 `[byteOffset, byteOffset + byteLength)`（32 B VSL1 头 + 载荷，VGC1 契约 §3.6/§4.1），
 * 解码不依赖其它 slice 字节；请求失败不写缓存（由 `decodeVgcSliceRange` / range 层抛错）。
 */
import type { VgcParsed } from '../format/vgc-format';
import { buildRangeQueryUrl, type HttpRangeSource, type RangeRequestLogEntry } from './range-source';

export interface SliceSourceStats
{
    /** 逻辑 slice 取用次数（含缓存命中/合并） */
    readonly sliceRequests: number;
    /** LRU 缓存命中次数 */
    readonly cacheHits: number;
    /** 缓存未命中并真正发起 Range 的次数 */
    readonly cacheMisses: number;
    /** 在途同 slice 合并次数 */
    readonly inflightDedup: number;
    /** 收到 206 分片的次数 */
    readonly rangeFetches: number;
    /** 服务端返回 200 整包时从中切出 slice 的次数 */
    readonly fullFallbacks: number;
    /** 拉取字节总数（含整包回退） */
    readonly bytesFetched: number;
    /** 失败请求次数 */
    readonly failedFetches: number;
    /** 当前缓存字节数 */
    readonly cacheBytes: number;
    readonly cacheEntries: number;
}

export interface VgcSliceSourceOptions
{
    readonly url: string;
    readonly source: HttpRangeSource;
    readonly vgc: VgcParsed;
    readonly fileBytes: number;
    /** slice 字节 LRU 缓存上限（字节；默认 4 MiB） */
    readonly maxCacheBytes?: number;
    /** 是否缓存 slice 字节（默认 true） */
    readonly cacheSlices?: boolean;
    /** 可选 Range 日志转发（demo 统计） */
    readonly onRangeLog?: (entry: RangeRequestLogEntry) => void;
}

export interface VgcSliceSource
{
    readonly stats: () => SliceSourceStats;
    /** 拉取指定 slice 字节（长度 == sliceEntry.byteLength；缓存返回只读视图，调用方不得修改） */
    readonly fetchSliceBytes: (sliceIndex: number, options?: { signal?: AbortSignal }) => Promise<Uint8Array>;
    /** 确定性切片 URL（`?r=start-end`，契约 §4.2） */
    readonly sliceUrl: (sliceIndex: number) => string;
    readonly sliceRange: (sliceIndex: number) => { start: number; endInclusive: number; byteLength: number };
    readonly hasInFlight: () => boolean;
    readonly clearCache: () => void;
    readonly dispose: () => void;
}

interface CacheEntry
{
    readonly bytes: Uint8Array;
}

export function createVgcSliceSource(options: VgcSliceSourceOptions): VgcSliceSource
{
    const { url, source, vgc, fileBytes } = options;
    const maxCacheBytes = Math.max(0, options.maxCacheBytes ?? 4 * 1024 * 1024);
    const cacheEnabled = (options.cacheSlices ?? true) && maxCacheBytes > 0;
    const cache = new Map<number, CacheEntry>();
    const inflight = new Map<number, Promise<Uint8Array>>();
    let cacheBytes = 0;
    let sliceRequests = 0;
    let cacheHits = 0;
    let cacheMisses = 0;
    let inflightDedup = 0;
    let rangeFetches = 0;
    let fullFallbacks = 0;
    let bytesFetched = 0;
    let failedFetches = 0;

    function getSliceEntry(sliceIndex: number)
    {
        if (!Number.isInteger(sliceIndex) || sliceIndex < 0 || sliceIndex >= vgc.sliceEntries.length)
        {
            throw new Error(`VGC1 sliceIndex=${sliceIndex} 越界（sliceCount=${vgc.sliceEntries.length}）`);
        }

        return vgc.sliceEntries[sliceIndex];
    }

    function cacheGet(sliceIndex: number): Uint8Array | null
    {
        if (!cacheEnabled) return null;
        const entry = cache.get(sliceIndex);

        if (!entry) return null;
        // LRU：命中后移动到末尾
        cache.delete(sliceIndex);
        cache.set(sliceIndex, entry);

        return entry.bytes;
    }

    function cachePut(sliceIndex: number, bytes: Uint8Array): void
    {
        if (!cacheEnabled) return;
        if (bytes.byteLength > maxCacheBytes)
        {
            // 单个 slice 超过缓存上限：不缓存，直接返回
            return;
        }
        const existing = cache.get(sliceIndex);

        if (existing)
        {
            cacheBytes -= existing.bytes.byteLength;
            cache.delete(sliceIndex);
        }
        cache.set(sliceIndex, { bytes });
        cacheBytes += bytes.byteLength;
        while (cacheBytes > maxCacheBytes && cache.size > 0)
        {
            const oldestKey = cache.keys().next().value as number;
            const oldest = cache.get(oldestKey)!;

            cache.delete(oldestKey);
            cacheBytes -= oldest.bytes.byteLength;
        }
    }

    function sliceRange(sliceIndex: number): { start: number; endInclusive: number; byteLength: number }
    {
        const entry = getSliceEntry(sliceIndex);
        const start = entry.byteOffset;
        const endInclusive = entry.byteOffset + entry.byteLength - 1;

        if (endInclusive >= fileBytes)
        {
            throw new Error(`VGC1 slice ${sliceIndex} 越界：end=${endInclusive} >= fileBytes=${fileBytes}`);
        }

        return { start, endInclusive, byteLength: entry.byteLength };
    }

    async function fetchFromRange(sliceIndex: number, signal?: AbortSignal): Promise<Uint8Array>
    {
        const { start, endInclusive, byteLength } = sliceRange(sliceIndex);
        const response = await source.fetchRange(url, start, endInclusive, { expectedTotal: fileBytes, signal });

        if (response.kind === 'full')
        {
            if (response.bytes.byteLength !== fileBytes)
            {
                throw new Error(`VGC1 slice ${sliceIndex} 整包回退长度 ${response.bytes.byteLength} != 期望 ${fileBytes}`);
            }
            fullFallbacks++;
            bytesFetched += response.bytes.byteLength;
            const out = response.bytes.subarray(start, start + byteLength);

            return out;
        }
        rangeFetches++;
        bytesFetched += response.bytes.byteLength;

        return response.bytes;
    }

    async function fetchSliceBytes(sliceIndex: number, fetchOptions: { signal?: AbortSignal } = {}): Promise<Uint8Array>
    {
        getSliceEntry(sliceIndex);
        sliceRequests++;
        const cached = cacheGet(sliceIndex);

        if (cached)
        {
            cacheHits++;

            return cached;
        }
        const pending = inflight.get(sliceIndex);

        if (pending)
        {
            inflightDedup++;

            return pending;
        }
        cacheMisses++;
        const task = (async () =>
        {
            try
            {
                const bytes = await fetchFromRange(sliceIndex, fetchOptions.signal);

                if (bytes.byteLength !== getSliceEntry(sliceIndex).byteLength)
                {
                    throw new Error(`VGC1 slice ${sliceIndex} 字节数 ${bytes.byteLength} != 目录 ${getSliceEntry(sliceIndex).byteLength}`);
                }
                cachePut(sliceIndex, bytes);

                return bytes;
            }
            catch (err)
            {
                failedFetches++;
                throw err;
            }
            finally
            {
                inflight.delete(sliceIndex);
            }
        })();

        inflight.set(sliceIndex, task);

        return task;
    }

    return {
        stats: () => ({
            sliceRequests,
            cacheHits,
            cacheMisses,
            inflightDedup,
            rangeFetches,
            fullFallbacks,
            bytesFetched,
            failedFetches,
            cacheBytes,
            cacheEntries: cache.size,
        }),
        fetchSliceBytes,
        sliceUrl: (sliceIndex: number) =>
        {
            const { start, endInclusive } = sliceRange(sliceIndex);

            return buildRangeQueryUrl(url, start, endInclusive);
        },
        sliceRange,
        hasInFlight: () => inflight.size > 0,
        clearCache: () =>
        {
            cache.clear();
            cacheBytes = 0;
        },
        dispose: () =>
        {
            cache.clear();
            cacheBytes = 0;
            inflight.clear();
        },
    };
}
