/**
 * VGC1 切片字节源（#1059）：按 sliceIndex 通过 HTTP Range 拉取独立自描述 slice 字节段，
 * 提供同 slice 在途请求去重（in-flight dedup）、有界 LRU 字节缓存、完整字节回退与确定性 URL。
 *
 * 每个 slice 为 `[byteOffset, byteOffset + byteLength)`（32 B VSL1 头 + 载荷，VGC1 契约 §3.6/§4.1），
 * 解码不依赖其它 slice 字节；请求失败不写缓存（由 `decodeVgcSliceRange` / range 层抛错）。
 */
import type { VgcParsed } from '../format/vgc-format';
import { buildRangeQueryUrl, type HttpRangeSource, type RangeRequestLogEntry } from './range-source';
import {
    resolveRangeGapPolicy,
    type RangeGapPlannerMode,
    type RangeGapPolicy,
    type RangeGapRttTier,
} from './range-gap-policy';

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
    /** #1059 Phase D：合并 Range span 统计（多段合并请求次数 / 合并的 slice 数 / 请求的 span 数） */
    readonly mergedRangeFetches: number;
    readonly mergedSlices: number;
    readonly rangeSpansRequested: number;
    /** #1059 Phase E：HTTP/2 gap planner（RTT 自适应 gap / 桥接间隙缓存）统计 */
    readonly rangeRttMs: number;
    readonly rangeRttSamples: number;
    readonly maxGapBytes: number;
    readonly maxBytes: number;
    readonly gapPolicyMode: RangeGapPlannerMode;
    readonly gapRttTier: RangeGapRttTier;
    readonly gapPolicyAdaptive: boolean;
    readonly bridgedSlices: number;
    readonly gapBytesFetched: number;
    readonly bridgedCacheHits: number;
}

/** #1059 Phase D：多段合并 Range 的 span 计划（连续/近邻 slice 合并成一次 Range）。 */
export interface MergedSliceSpan
{
    readonly sliceIndexes: readonly number[];
    readonly rangeStart: number;
    readonly rangeEnd: number;
    readonly byteLength: number;
}

export interface SliceSpanPlanOptions
{
    /** 相邻 slice 字节间隙 ≤ 该值才合并（默认 256 B；0 = 仅严格连续） */
    readonly maxGapBytes?: number;
    /** 单个合并 Range 最多包含的 slice 数（默认 8） */
    readonly maxSlices?: number;
    /** 单个合并 Range 最大字节数（默认 512 KiB） */
    readonly maxBytes?: number;
}

/** 把一组 sliceIndex 按字节区间规划为尽量少的合并 Range span（纯函数，供主线程与 Worker 路径共用）。 */
export function planSliceSpans(
    sliceIndexes: readonly number[],
    sliceRange: (sliceIndex: number) => { start: number; endInclusive: number; byteLength: number },
    options: SliceSpanPlanOptions = {},
): MergedSliceSpan[]
{
    const maxGapBytes = Math.max(0, Math.floor(options.maxGapBytes ?? 256));
    const maxSlices = Math.max(1, Math.floor(options.maxSlices ?? 8));
    const maxBytes = Math.max(1, Math.floor(options.maxBytes ?? 512 * 1024));
    const unique = Array.from(new Set(sliceIndexes.filter((s) => Number.isInteger(s) && s >= 0)));
    const ranges = unique.map((s) => ({ s, r: sliceRange(s) })).sort((a, b) => a.r.start - b.r.start || a.s - b.s);
    const spans: MergedSliceSpan[] = [];
    let current: { sliceIndexes: number[]; rangeStart: number; rangeEnd: number; byteLength: number } | null = null;

    for (const { s, r } of ranges)
    {
        if (!current)
        {
            current = { sliceIndexes: [s], rangeStart: r.start, rangeEnd: r.endInclusive, byteLength: r.byteLength };
            continue;
        }
        const gap = r.start - current.rangeEnd - 1;
        const nextEnd = Math.max(current.rangeEnd, r.endInclusive);
        const nextLength = nextEnd - current.rangeStart + 1;

        if (gap <= maxGapBytes && current.sliceIndexes.length < maxSlices && nextLength <= maxBytes)
        {
            current.sliceIndexes.push(s);
            current.rangeEnd = nextEnd;
            current.byteLength = nextLength;
        }
        else
        {
            spans.push({ sliceIndexes: current.sliceIndexes, rangeStart: current.rangeStart, rangeEnd: current.rangeEnd, byteLength: current.byteLength });
            current = { sliceIndexes: [s], rangeStart: r.start, rangeEnd: r.endInclusive, byteLength: r.byteLength };
        }
    }
    if (current)
    {
        spans.push({ sliceIndexes: current.sliceIndexes, rangeStart: current.rangeStart, rangeEnd: current.rangeEnd, byteLength: current.byteLength });
    }

    return spans;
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
    /**
     * #1059 Phase B：自定义 slice 的绝对字节段（世界包内嵌资产用：`asset.offset + slice.byteOffset`）。
     * 缺省按 VGC1 单文件自身偏移计算（Phase A 行为不变）。
     */
    readonly resolveSliceRange?: (sliceIndex: number) => { start: number; endInclusive: number; byteLength: number };
    /** 期望的 Range 所属文件总字节数（缺省 = fileBytes；VWP1 世界包需传世界文件总长） */
    readonly expectedTotal?: number;
    /** #1059 Phase D：合并 Range 间隙阈值（默认 256 B；0 = 仅严格连续） */
    readonly mergeGapBytes?: number;
    /** #1059 Phase D：单个合并 Range 最多包含的 slice 数（默认 8） */
    readonly mergeMaxSlices?: number;
    /** #1059 Phase D：单个合并 Range 最大字节数（默认 512 KiB） */
    readonly mergeMaxBytes?: number;
    /** #1059 Phase E：RTT 自适应 gap（缺省 false；世界流式默认开启；显式 mergeGapBytes 时自动退化为静态） */
    readonly mergeAdaptive?: boolean;
}

export interface SliceBundleFetchResult
{
    /** sliceIndex → 字节（缓存与本次拉取的并集） */
    readonly bytesBySlice: ReadonlyMap<number, Uint8Array>;
    /** 本次逻辑请求的 slice 数 */
    readonly slicesRequested: number;
    /** 本次实际发出的 Range span 数 */
    readonly spansFetched: number;
    /** 被合并进多 slice span 的 slice 数 */
    readonly mergedSlices: number;
    /** 缓存命中 slice 数 */
    readonly cacheHits: number;
}

export interface VgcSliceSource
{
    readonly stats: () => SliceSourceStats;
    /** 拉取指定 slice 字节（长度 == sliceEntry.byteLength；缓存返回只读视图，调用方不得修改） */
    readonly fetchSliceBytes: (sliceIndex: number, options?: { signal?: AbortSignal }) => Promise<Uint8Array>;
    /** #1059 Phase D：按合并 span 一次 Range 拉取多个 slice（减少请求数；仍做 slice 级 LRU 缓存/在途去重） */
    readonly fetchSliceBundle: (sliceIndexes: readonly number[], options?: { signal?: AbortSignal }) => Promise<SliceBundleFetchResult>;
    /** #1059 Phase D：当前合并 Range 配置（Phase E 起按 RTT 自适应动态解析） */
    readonly mergeOptions: () => Required<Pick<SliceSpanPlanOptions, 'maxGapBytes' | 'maxSlices' | 'maxBytes'>>;
    /** #1059 Phase E：当前 HTTP/2 gap planner 策略（含模式/RTT 档位/是否自适应） */
    readonly gapPolicy: () => RangeGapPolicy;
    /** #1059 Phase E：记录一次实际 Range fetch 耗时（毫秒）用于 RTT 自适应（Worker 路径由 loader 转发） */
    readonly noteFetchMs: (ms: number) => void;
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
    const expectedTotal = options.expectedTotal ?? fileBytes;
    const maxCacheBytes = Math.max(0, options.maxCacheBytes ?? 4 * 1024 * 1024);
    const cacheEnabled = (options.cacheSlices ?? true) && maxCacheBytes > 0;
    const mergeAdaptive = options.mergeAdaptive === true;
    const explicitMergeGapBytes = options.mergeGapBytes;
    const explicitMergeMaxSlices = options.mergeMaxSlices;
    const explicitMergeMaxBytes = options.mergeMaxBytes;
    const cache = new Map<number, CacheEntry>();
    const inflight = new Map<number, Promise<Uint8Array>>();
    const bundleInflight = new Map<number, Promise<Map<number, Uint8Array>>>();
    const bridgedSliceSet = new Set<number>();
    let orderedSliceRanges: Array<{ sliceIndex: number; start: number; endInclusive: number; byteLength: number }> | null = null;
    let cacheBytes = 0;
    let sliceRequests = 0;
    let cacheHits = 0;
    let cacheMisses = 0;
    let inflightDedup = 0;
    let rangeFetches = 0;
    let fullFallbacks = 0;
    let bytesFetched = 0;
    let failedFetches = 0;
    let mergedRangeFetches = 0;
    let mergedSlices = 0;
    let rangeSpansRequested = 0;
    let rangeRttMs = 0;
    let rangeRttSamples = 0;
    let bridgedSlices = 0;
    let gapBytesFetched = 0;
    let bridgedCacheHits = 0;

    function noteFetchMs(ms: number): void
    {
        if (!Number.isFinite(ms) || ms < 0) return;
        rangeRttMs = rangeRttSamples === 0 ? ms : rangeRttMs * 0.65 + ms * 0.35;
        rangeRttSamples++;
    }

    function gapPolicy(): RangeGapPolicy
    {
        return resolveRangeGapPolicy({
            maxGapBytes: explicitMergeGapBytes,
            maxSlices: explicitMergeMaxSlices,
            maxBytes: explicitMergeMaxBytes,
            adaptive: mergeAdaptive,
            rttMs: rangeRttMs,
        });
    }

    function getOrderedSliceRanges(): Array<{ sliceIndex: number; start: number; endInclusive: number; byteLength: number }>
    {
        if (orderedSliceRanges) return orderedSliceRanges;
        const list: Array<{ sliceIndex: number; start: number; endInclusive: number; byteLength: number }> = [];

        for (let s = 0; s < vgc.sliceEntries.length; s++)
        {
            try
            {
                const r = sliceRange(s);

                list.push({ sliceIndex: s, start: r.start, endInclusive: r.endInclusive, byteLength: r.byteLength });
            }
            catch
            {
                // 非法 slice 字节段不参与间隙桥接缓存（请求到它时由 sliceRange 正常抛错）
            }
        }
        list.sort((a, b) => a.start - b.start || a.sliceIndex - b.sliceIndex);
        orderedSliceRanges = list;

        return list;
    }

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
        if (bridgedSliceSet.has(sliceIndex))
        {
            bridgedCacheHits++;
            bridgedSliceSet.delete(sliceIndex);
        }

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

        if (options.resolveSliceRange)
        {
            const custom = options.resolveSliceRange(sliceIndex);

            if (custom.byteLength !== entry.byteLength || custom.endInclusive !== custom.start + custom.byteLength - 1)
            {
                throw new Error(`VGC1 slice ${sliceIndex} 自定义字节段与目录不一致`);
            }
            if (custom.start < 0 || custom.endInclusive >= expectedTotal)
            {
                throw new Error(`VGC1 slice ${sliceIndex} 越界：end=${custom.endInclusive} >= total=${expectedTotal}`);
            }

            return custom;
        }
        const start = entry.byteOffset;
        const endInclusive = entry.byteOffset + entry.byteLength - 1;

        if (endInclusive >= expectedTotal)
        {
            throw new Error(`VGC1 slice ${sliceIndex} 越界：end=${endInclusive} >= fileBytes=${expectedTotal}`);
        }

        return { start, endInclusive, byteLength: entry.byteLength };
    }

    async function fetchFromRange(sliceIndex: number, signal?: AbortSignal): Promise<Uint8Array>
    {
        const { start, endInclusive, byteLength } = sliceRange(sliceIndex);
        const fetchStart = performance.now();
        const response = await source.fetchRange(url, start, endInclusive, { expectedTotal, signal });

        noteFetchMs(performance.now() - fetchStart);

        if (response.kind === 'full')
        {
            if (response.bytes.byteLength !== expectedTotal)
            {
                throw new Error(`VGC1 slice ${sliceIndex} 整包回退长度 ${response.bytes.byteLength} != 期望 ${expectedTotal}`);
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
        const bundlePending = bundleInflight.get(sliceIndex);

        if (pending)
        {
            inflightDedup++;

            return pending;
        }
        if (bundlePending)
        {
            inflightDedup++;
            const map = await bundlePending;
            const bytes = map.get(sliceIndex);

            if (!bytes) throw new Error(`VGC1 合并 span 未包含 slice ${sliceIndex}`);
            cachePut(sliceIndex, bytes);

            return bytes;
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

    async function fetchSpan(span: MergedSliceSpan, signal?: AbortSignal): Promise<Map<number, Uint8Array>>
    {
        const fetchStart = performance.now();
        const response = await source.fetchRange(url, span.rangeStart, span.rangeEnd, { expectedTotal, signal });

        noteFetchMs(performance.now() - fetchStart);
        const bySlice = new Map<number, Uint8Array>();
        let baseOffset = 0;
        let requestedSpanBytes = 0;

        if (response.kind === 'full')
        {
            if (response.bytes.byteLength !== expectedTotal)
            {
                throw new Error(`VGC1 合并 span 整包回退长度 ${response.bytes.byteLength} != 期望 ${expectedTotal}`);
            }
            fullFallbacks++;
            bytesFetched += response.bytes.byteLength;
        }
        else
        {
            rangeFetches++;
            bytesFetched += response.bytes.byteLength;
            baseOffset = span.rangeStart;
        }
        for (const s of span.sliceIndexes)
        {
            const r = sliceRange(s);
            const startInResponse = r.start - baseOffset;
            const endInResponse = startInResponse + r.byteLength;

            if (startInResponse < 0 || endInResponse > response.bytes.byteLength)
            {
                throw new Error(`VGC1 合并 span 响应不覆盖 slice ${s}：响应 ${response.bytes.byteLength} B，需要 [${startInResponse}, ${endInResponse})`);
            }
            const bytes = response.bytes.subarray(startInResponse, endInResponse);

            if (bytes.byteLength !== getSliceEntry(s).byteLength)
            {
                throw new Error(`VGC1 slice ${s} 字节数 ${bytes.byteLength} != 目录 ${getSliceEntry(s).byteLength}`);
            }
            requestedSpanBytes += bytes.byteLength;
            cachePut(s, bytes);
            bySlice.set(s, bytes);
        }
        // #1059 Phase E：桥接间隙缓存（对齐/间隙内未请求的完整 slice 已随同一 Range 拉回，写入 LRU 供后续 0 Range 命中）
        if (response.kind === 'partial' && cacheEnabled)
        {
            const spanned = new Set(span.sliceIndexes);

            for (const s of getOrderedSliceRanges())
            {
                if (s.start < span.rangeStart) continue;
                if (s.endInclusive > span.rangeEnd) break;
                if (spanned.has(s.sliceIndex) || bridgedSliceSet.has(s.sliceIndex) || cache.has(s.sliceIndex)) continue;
                if (s.byteLength > maxCacheBytes) continue;
                const startInResponse = s.start - span.rangeStart;
                const bytes = response.bytes.subarray(startInResponse, startInResponse + s.byteLength);

                cachePut(s.sliceIndex, bytes);
                bridgedSliceSet.add(s.sliceIndex);
                bridgedSlices++;
            }
            gapBytesFetched += Math.max(0, response.bytes.byteLength - requestedSpanBytes);
        }
        rangeSpansRequested++;
        if (span.sliceIndexes.length > 1)
        {
            mergedRangeFetches++;
            mergedSlices += span.sliceIndexes.length;
        }

        return bySlice;
    }

    async function fetchSliceBundle(
        sliceIndexes: readonly number[],
        fetchOptions: { signal?: AbortSignal } = {},
    ): Promise<SliceBundleFetchResult>
    {
        const requested: number[] = [];
        const seen = new Set<number>();

        for (const s of sliceIndexes)
        {
            getSliceEntry(s);
            if (seen.has(s)) continue;
            seen.add(s);
            requested.push(s);
            sliceRequests++;
        }
        const bytesBySlice = new Map<number, Uint8Array>();
        const missing: number[] = [];
        let cacheHitsLocal = 0;
        let mergedSlicesLocal = 0;
        let spansFetched = 0;

        for (const s of requested)
        {
            const cached = cacheGet(s);

            if (cached)
            {
                cacheHits++;
                cacheHitsLocal++;
                bytesBySlice.set(s, cached);
                continue;
            }
            const pending = inflight.get(s);
            const bundlePending = bundleInflight.get(s);

            if (pending)
            {
                inflightDedup++;
                bytesBySlice.set(s, await pending);
                continue;
            }
            if (bundlePending)
            {
                inflightDedup++;
                const map = await bundlePending;

                if (!map.has(s)) throw new Error(`VGC1 合并 span 未包含 slice ${s}`);
                bytesBySlice.set(s, map.get(s)!);
                continue;
            }
            missing.push(s);
        }
        if (missing.length > 0)
        {
            cacheMisses += missing.length;
            const policy = gapPolicy();
            const spans = planSliceSpans(missing, sliceRange, {
                maxGapBytes: policy.maxGapBytes,
                maxSlices: policy.maxSlices,
                maxBytes: policy.maxBytes,
            });

            for (const span of spans)
            {
                const task = fetchSpan(span, fetchOptions.signal).catch((err) =>
                {
                    failedFetches++;
                    throw err;
                });

                for (const s of span.sliceIndexes) bundleInflight.set(s, task);
                try
                {
                    const map = await task;

                    spansFetched++;
                    if (span.sliceIndexes.length > 1) mergedSlicesLocal += span.sliceIndexes.length;
                    for (const s of span.sliceIndexes)
                    {
                        const bytes = map.get(s);

                        if (bytes) bytesBySlice.set(s, bytes);
                    }
                }
                finally
                {
                    for (const s of span.sliceIndexes) bundleInflight.delete(s);
                }
            }
        }

        return {
            bytesBySlice,
            slicesRequested: requested.length,
            spansFetched,
            mergedSlices: mergedSlicesLocal,
            cacheHits: cacheHitsLocal,
        };
    }

    return {
        stats: () =>
        {
            const policy = gapPolicy();

            return {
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
                mergedRangeFetches,
                mergedSlices,
                rangeSpansRequested,
                rangeRttMs,
                rangeRttSamples,
                maxGapBytes: policy.maxGapBytes,
                maxBytes: policy.maxBytes,
                gapPolicyMode: policy.mode,
                gapRttTier: policy.rttTier,
                gapPolicyAdaptive: policy.adaptive,
                bridgedSlices,
                gapBytesFetched,
                bridgedCacheHits,
            };
        },
        fetchSliceBytes,
        fetchSliceBundle,
        mergeOptions: () =>
        {
            const policy = gapPolicy();

            return { maxGapBytes: policy.maxGapBytes, maxSlices: policy.maxSlices, maxBytes: policy.maxBytes };
        },
        gapPolicy,
        noteFetchMs,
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
            bridgedSliceSet.clear();
        },
        dispose: () =>
        {
            cache.clear();
            cacheBytes = 0;
            inflight.clear();
            bundleInflight.clear();
            bridgedSliceSet.clear();
        },
    };
}
