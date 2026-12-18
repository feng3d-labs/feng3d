/**
 * VGC1 流式资产加载器（#1059）：组合
 *   Range 源（`range-source`）→ 引导前缀（Header+索引+元数据+RootData）→ 切片字节源（`slice-source`）
 *   → Worker 解码池（`worker-decode-pool`）→ 解码页 LRU 缓存（`page-cache`）→ 页级 DAG（`dag-residency`）。
 *
 * `openVgcStreamingAsset` 完成引导与 Worker 初始化；`createVgcStreamingAssetFromVgc` 供 Phase B 的
 * VWP1 世界包内嵌资产（世界绝对偏移 Range）复用同一资产对象/解码/统计实现；`fetchDecodePages` 按页集合
 * 分组切片、优先命中解码缓存、其余经 Range + Worker 解码并缓存。非 VGC1 资产或服务端不支持 Range（200）
 * 时返回 `{ kind: 'fallback', ... }`，由运行时降级到整包静态加载（保留非流式回退路径）。
 */
import type { VgcHeader, VgcParsed } from '../format/vgc-format';
import type { WorkerPort, WorkerDecodePoolStats } from './worker-decode-pool';
import { createWorkerDecodePool, type WorkerDecodePool } from './worker-decode-pool';
import { buildPageDag, type PageDag } from './dag-residency';
import { createDecodedPageCache, type DecodedPageCache, type DecodedPageCacheStats } from './page-cache';
import {
    bootstrapVgcStreaming,
    createHttpRangeSource,
    type HttpRangeSource,
    type HttpRangeSourceStats,
    type RangeRequestLogEntry,
} from './range-source';
import { createVgcSliceSource, planSliceSpans, type SliceSourceStats, type VgcSliceSource } from './slice-source';
import { isDecodeAbortError, type DecodedPagePayload } from './worker-decode-pool';

export interface OpenVgcStreamingOptions
{
    readonly url: string;
    readonly fetchImpl?: typeof fetch;
    readonly rangeMode?: 'header' | 'query';
    readonly maxRetries?: number;
    readonly retryDelayMs?: number;
    readonly timeoutMs?: number;
    /** slice 字节 LRU 缓存上限（默认 4 MiB） */
    readonly sliceCacheBytes?: number;
    /** 解码页载荷 LRU 缓存上限（默认 8 MiB；0 禁用） */
    readonly decodedCacheBytes?: number;
    /** Worker 数（0 = 主线程；缺省自动） */
    readonly workerCount?: number;
    readonly createWorker?: () => WorkerPort;
    readonly allowMainThreadFallback?: boolean;
    /** #1059 Phase D：Worker 内 fetch 合并 Range（低层 loader 默认关；运行时/示例显式开启；Worker 不支持时自动回退主线程拉取） */
    readonly workerFetch?: boolean;
    /** #1059 Phase D：Worker 内 fetch 失败时回退主线程拉取（默认 true） */
    readonly workerFetchFallback?: boolean;
    /** #1059 Phase D：多段合并 Range 参数 */
    readonly rangeMergeGapBytes?: number;
    readonly rangeMergeMaxSlices?: number;
    readonly rangeMergeMaxBytes?: number;
    /** #1059 Phase E：RTT 自适应 HTTP/2 gap planner（单资产低层默认关；世界流式默认开） */
    readonly rangeGapAdaptive?: boolean;
    readonly signal?: AbortSignal;
    readonly onProgress?: (stage: string) => void;
    readonly onRequest?: (entry: RangeRequestLogEntry) => void;
}

export interface VgcStreamingIntegrity
{
    readonly format: 'VGC1';
    readonly version: string;
    readonly headerCrc32: number;
    readonly metadataCodec: number;
    readonly pageRecordFormat: number;
    readonly pages: number;
    readonly slices: number;
    readonly pagesDecoded: number;
    readonly pagesCrcVerified: number;
    readonly slicesCrcVerified: number;
}

export interface VgcStreamingAssetStats
{
    readonly bootstrapMs: number;
    readonly bootstrapBytes: number;
    readonly bootstrapRangeRequests: number;
    readonly range: HttpRangeSourceStats;
    readonly slices: SliceSourceStats;
    readonly worker: WorkerDecodePoolStats;
    readonly cache: DecodedPageCacheStats;
    readonly integrity: VgcStreamingIntegrity;
    readonly decodedSliceRequests: number;
    readonly decodedPages: number;
    readonly cacheDecodedHits: number;
    readonly sliceGroupsRequested: number;
    readonly sliceDecodeMs: number;
    readonly sliceRoundTripMs: number;
    readonly mainThreadDecodeMs: number;
    readonly rangeRequestsTotal: number;
    readonly rangeBytesFetched: number;
    /** #1059 Phase D：Worker 内 fetch 统计（请求数/字节/206/整包/失败/回退/耗时/最近错误） */
    readonly workerFetchEnabled: boolean;
    readonly workerFetchLastError: string;
    readonly workerFetchRequests: number;
    readonly workerFetchBytes: number;
    readonly workerFetch206: number;
    readonly workerFetchFullResponses: number;
    readonly workerFetchFailures: number;
    readonly workerFetchFallbacks: number;
    readonly workerFetchMs: number;
    /** #1059 Phase D：合并 Range span 统计（发出的 span 数 / 多 slice 合并请求数 / 合并的 slice 数） */
    readonly rangeSpansRequested: number;
    readonly mergedRangeRequests: number;
    readonly mergedSlices: number;
    /** #1059 Phase E2：跨资产 span 预取字节命中并跳过 Range 拉取的 slice 数/字节数（仍经 Worker 解码） */
    readonly prefetchedSlices: number;
    readonly prefetchedBytes: number;
}

export interface FetchDecodePagesOptions
{
    readonly signal?: AbortSignal;
    /**
     * #1059 Phase E2：世界级跨资产 span 已在主线程一次 Range 取回的 slice 字节（sliceIndex → bytes）。
     * 命中时跳过本资产的 Range 拉取/Worker 内 fetch，仍经 Worker 解码（主线程解码 0 ms）；缺省保持原拉取路径。
     */
    readonly prefetchedSlices?: ReadonlyMap<number, Uint8Array>;
}

export interface FetchDecodePagesResult
{
    readonly pages: readonly DecodedPagePayload[];
    readonly requested: number;
    readonly cacheHits: number;
    readonly slicesRequested: number;
    readonly slicesDecoded: number;
    readonly decodeMs: number;
    readonly roundTripMs: number;
    readonly mainThreadDecodeMs: number;
}

export interface VgcStreamingAsset
{
    readonly kind: 'vgc-streaming';
    readonly url: string;
    readonly fileBytes: number;
    readonly vgc: VgcParsed;
    readonly header: VgcHeader;
    readonly dag: PageDag;
    readonly rootDataBytes: Uint8Array;
    readonly source: HttpRangeSource;
    readonly sliceSource: VgcSliceSource;
    readonly workerPool: WorkerDecodePool;
    readonly pageCache: DecodedPageCache;
    readonly integrity: VgcStreamingIntegrity;
    readonly bootstrapMs: number;
    readonly bootstrapBytes: number;
    readonly bootstrapRangeRequests: number;
    readonly stats: () => VgcStreamingAssetStats;
    readonly fetchDecodePages: (pageIds: readonly number[], options?: FetchDecodePagesOptions) => Promise<FetchDecodePagesResult>;
    readonly dispose: () => void;
}

export type OpenVgcStreamingResult =
    | {
        readonly kind: 'streaming';
        readonly asset: VgcStreamingAsset;
    }
    | {
        readonly kind: 'fallback';
        readonly reason: 'asset-not-vgc' | 'range-unsupported';
        readonly magic?: number;
        readonly fileBytes?: number;
        readonly fullBody?: Uint8Array;
    };

/** 已解析引导前缀的 VGC1 资产装配输入（单文件 `openVgcStreamingAsset` 与 VWP1 内嵌资产共用）。 */
export interface CreateVgcStreamingAssetOptions
{
    readonly url: string;
    readonly source: HttpRangeSource;
    readonly vgc: VgcParsed;
    readonly header: VgcHeader;
    readonly fileBytes: number;
    readonly rootDataBytes: Uint8Array;
    readonly sliceSource: VgcSliceSource;
    readonly bootstrapMs: number;
    readonly bootstrapBytes: number;
    readonly bootstrapRangeRequests: number;
    readonly integrity: Omit<VgcStreamingIntegrity, 'pagesDecoded' | 'pagesCrcVerified' | 'slicesCrcVerified'>;
    readonly workerCount?: number;
    readonly createWorker?: () => WorkerPort;
    readonly allowMainThreadFallback?: boolean;
    readonly decodedCacheBytes?: number;
    readonly onProgress?: (stage: string) => void;
    /** 页面/解码完成回调（多资产世界统计用） */
    readonly onDecodedPage?: (pageId: number) => void;
    /** #1059 Phase C：复用外部共享解码池句柄（`SharedWorkerDecodePool.bindAsset(assetId)`）；缺省自建 */
    readonly workerPool?: WorkerDecodePool;
    /** #1059 Phase D：Worker 内 fetch 的 URL（VWP1 世界包传世界文件 URL；缺省 = options.url） */
    readonly fetchUrl?: string;
    /** #1059 Phase D：Worker 内 fetch 的文件总字节数（VWP1 世界包传世界文件总长） */
    readonly fetchExpectedTotal?: number;
    readonly rangeMode?: 'header' | 'query';
    readonly maxRetries?: number;
    readonly retryDelayMs?: number;
    readonly timeoutMs?: number;
    /** #1059 Phase D：Worker 内 fetch 合并 Range（低层 loader 默认关；运行时/示例显式开启；Worker 不支持时回退主线程） */
    readonly workerFetch?: boolean;
    readonly workerFetchFallback?: boolean;
    /** #1059 Phase D：主线程合并 Range 参数（与 sliceSource 配置一致） */
    readonly rangeMergeGapBytes?: number;
    readonly rangeMergeMaxSlices?: number;
    readonly rangeMergeMaxBytes?: number;
    /** #1059 Phase D：Worker 内 fetch 请求日志转发（demo/世界日志） */
    readonly onRangeRequest?: (entry: RangeRequestLogEntry) => void;
}

/**
 * 由已解析的 VGC1 引导前缀创建流式资产（初始化 Worker 解码池、创建解码页缓存与 `fetchDecodePages`）。
 * 不发起任何额外网络请求；Range 切片由调用方提供的 `sliceSource` 负责（单文件或 VWP1 世界绝对偏移）。
 */
export async function createVgcStreamingAssetFromVgc(options: CreateVgcStreamingAssetOptions): Promise<VgcStreamingAsset>
{
    const { vgc, header, fileBytes, source, sliceSource, rootDataBytes } = options;
    const dag = buildPageDag(vgc);
    const workerPool = options.workerPool ?? createWorkerDecodePool({
        workerCount: options.workerCount,
        createWorker: options.createWorker,
        allowMainThreadFallback: options.allowMainThreadFallback,
    });
    const pageCache = createDecodedPageCache({ maxBytes: options.decodedCacheBytes });

    options.onProgress?.('worker-init');
    await workerPool.initAsset(vgc);

    let decodedSliceRequests = 0;
    let decodedPages = 0;
    let cacheDecodedHits = 0;
    let sliceGroupsRequested = 0;
    let sliceDecodeMs = 0;
    let sliceRoundTripMs = 0;
    let mainThreadDecodeMs = 0;
    // #1059 Phase D：Worker 内 fetch + 合并 Range 统计
    const fetchUrl = options.fetchUrl ?? options.url;
    const fetchExpectedTotal = options.fetchExpectedTotal ?? fileBytes;
    // 低层 loader 默认主线程拉取（保持既有单测/注入 fetch 语义）；运行时/示例显式传 workerFetch=true 启用
    const workerFetchOption = options.workerFetch === true;
    const workerFetchFallback = options.workerFetchFallback !== false;
    let workerFetchRequests = 0;
    let workerFetchBytes = 0;
    let workerFetch206 = 0;
    let workerFetchFullResponses = 0;
    let workerFetchFailures = 0;
    let workerFetchFallbacks = 0;
    let workerFetchMs = 0;
    let workerFetchLastError = '';
    let workerSpansRequested = 0;
    let workerMergedSpans = 0;
    let workerMergedSlices = 0;
    let prefetchedSlicesDecoded = 0;
    let prefetchedBytesDecoded = 0;

    // Worker 内相对 URL 以 Worker 脚本 URL 为基准解析会与页面基准不同：主线程先解析为绝对 URL
    function resolveWorkerFetchUrl(rawUrl: string): string
    {
        try
        {
            if (typeof location !== 'undefined' && location && typeof location.href === 'string' && location.href)
            {
                return new URL(rawUrl, location.href).href;
            }
        }
        catch
        { /* 非浏览器/非法 URL：保持原值 */ }

        return rawUrl;
    }
    const workerFetchBaseUrl = resolveWorkerFetchUrl(fetchUrl);

    const integrity = {
        format: 'VGC1' as const,
        version: options.integrity.version,
        headerCrc32: options.integrity.headerCrc32,
        metadataCodec: options.integrity.metadataCodec,
        pageRecordFormat: options.integrity.pageRecordFormat,
        pages: options.integrity.pages,
        slices: options.integrity.slices,
        pagesDecoded: 0,
        pagesCrcVerified: 0,
        slicesCrcVerified: 0,
    };

    async function fetchDecodePages(
        pageIds: readonly number[],
        fetchOptions: FetchDecodePagesOptions = {},
    ): Promise<FetchDecodePagesResult>
    {
        if (fetchOptions.signal?.aborted)
        {
            throw Object.assign(new Error('流式页请求已取消'), { name: 'AbortError' });
        }
        const unique: number[] = [];
        const seen = new Set<number>();

        for (const page of pageIds)
        {
            if (!Number.isInteger(page) || page < 0 || page >= vgc.pageEntries.length) continue;
            if (seen.has(page)) continue;
            seen.add(page);
            unique.push(page);
        }
        const pageMap = new Map<number, DecodedPagePayload>();
        const missingNonRootBySlice = new Map<number, number[]>();
        const missingRoot: number[] = [];
        let cacheHits = 0;

        for (const page of unique)
        {
            const cached = pageCache.get(page);

            if (cached)
            {
                cacheHits++;
                cacheDecodedHits++;
                pageMap.set(page, { pageId: page, payload: cached });
                continue;
            }
            if (vgc.pageEntries[page].isRoot)
            {
                missingRoot.push(page);
                continue;
            }
            const rank = vgc.pidToPhysRank[page];
            const sliceIndex = Math.floor(rank / vgc.header.pagesPerSlice);

            if (rank < 0) throw new Error(`VGC1 非根页 ${page} 缺少物理顺序映射`);
            const list = missingNonRootBySlice.get(sliceIndex);

            if (list) list.push(page);
            else missingNonRootBySlice.set(sliceIndex, [page]);
        }

        let slicesRequested = 0;
        let slicesDecoded = 0;
        let decodeMs = 0;
        let roundTripMs = 0;
        let mainDecodeMs = 0;

        // 根页：解码池 decode-root（同样支持 Worker；主线程降级时同步解码）
        for (const page of missingRoot)
        {
            const result = await workerPool.decodeRootPage(rootDataBytes, page, { signal: fetchOptions.signal });

            for (const p of result.pages)
            {
                const copy = p.payload;

                pageMap.set(p.pageId, { pageId: p.pageId, payload: copy });
                pageCache.put(p.pageId, copy);
                decodedPages++;
                integrity.pagesDecoded++;
                integrity.pagesCrcVerified++;
                options.onDecodedPage?.(p.pageId);
            }
            decodeMs += result.decodeMs;
            roundTripMs += result.roundTripMs;
            if (result.mode === 'main') mainDecodeMs += result.decodeMs;
        }

        // 非根页：按 slice 分组，并把连续/近邻 slice 合并成尽量少的 Range span
        // （主线程路径 `sliceSource.fetchSliceBundle`；Worker 路径 Worker 内 fetch + 解码）
        const sliceGroups = Array.from(missingNonRootBySlice.entries()).sort((a, b) => a[0] - b[0]);
        const pagesBySlice = new Map<number, readonly number[]>();

        for (const [sliceIndex, pages] of sliceGroups) pagesBySlice.set(sliceIndex, pages);
        const sliceRanges = new Map<number, { start: number; endInclusive: number; byteLength: number }>();

        for (const [sliceIndex] of sliceGroups) sliceRanges.set(sliceIndex, sliceSource.sliceRange(sliceIndex));
        const mergeOptions = sliceSource.mergeOptions();
        const spans = planSliceSpans(sliceGroups.map(([sliceIndex]) => sliceIndex), (sliceIndex) => sliceRanges.get(sliceIndex)!, mergeOptions);
        let workerFetchUsable = workerFetchOption && (workerPool.supportsWorkerFetch?.() ?? false);

        for (const span of spans)
        {
            sliceGroupsRequested += span.sliceIndexes.length;
            slicesRequested += span.sliceIndexes.length;
            let spanHandled = false;
            // #1059 Phase E2：世界级跨资产 span 已取回的 slice 字节直接进入本地 Worker 解码（不再 Range/fetch）
            const prefetched = fetchOptions.prefetchedSlices;
            const prefetchedBundle = prefetched && span.sliceIndexes.every((sliceIndex) => prefetched.has(sliceIndex))
                ? new Map<number, Uint8Array>(span.sliceIndexes.map((sliceIndex) => [sliceIndex, prefetched.get(sliceIndex)!] as [number, Uint8Array]))
                : null;

            if (prefetchedBundle)
            {
                for (const sliceIndex of span.sliceIndexes)
                {
                    prefetchedSlicesDecoded++;
                    prefetchedBytesDecoded += prefetchedBundle.get(sliceIndex)?.byteLength ?? 0;
                }
            }
            else if (workerFetchUsable && workerPool.fetchDecodeSliceSpan)
            {
                const items = span.sliceIndexes.map((sliceIndex) =>
                {
                    const r = sliceRanges.get(sliceIndex)!;

                    return {
                        sliceIndex,
                        relativeOffset: r.start - span.rangeStart,
                        byteLength: r.byteLength,
                    };
                });
                try
                {
                    const result = await workerPool.fetchDecodeSliceSpan({
                        url: workerFetchBaseUrl,
                        rangeMode: options.rangeMode,
                        maxRetries: options.maxRetries,
                        retryDelayMs: options.retryDelayMs,
                        timeoutMs: options.timeoutMs,
                        expectedTotal: fetchExpectedTotal,
                        rangeStart: span.rangeStart,
                        rangeEnd: span.rangeEnd,
                        slices: items,
                    }, { signal: fetchOptions.signal });
                    const fetch = result.fetch;

                    if (!fetch) throw new Error('Worker fetch 结果缺少 fetch 明细');
                    decodeMs += result.decodeMs;
                    roundTripMs += result.roundTripMs;
                    if (result.mode === 'main') mainDecodeMs += result.decodeMs;
                    sliceSource.noteFetchMs(fetch.fetchMs);
                    workerFetchMs += fetch.fetchMs;
                    workerFetchBytes += fetch.wireBytes;
                    if (fetch.fullResponse) workerFetchFullResponses++;
                    for (const entry of fetch.requests)
                    {
                        options.onRangeRequest?.(entry);
                        if (entry.status === 206) workerFetch206++;
                        if (entry.kind === 'error') workerFetchFailures++;
                    }
                    workerFetchRequests += fetch.requests.length;
                    workerSpansRequested++;
                    if (span.sliceIndexes.length > 1)
                    {
                        workerMergedSpans++;
                        workerMergedSlices += span.sliceIndexes.length;
                    }
                    for (const sliceOutcome of fetch.slices)
                    {
                        slicesDecoded++;
                        decodedSliceRequests++;
                        integrity.slicesCrcVerified++;
                        for (const p of sliceOutcome.pages)
                        {
                            pageCache.put(p.pageId, p.payload);
                            decodedPages++;
                            integrity.pagesDecoded++;
                            integrity.pagesCrcVerified++;
                            options.onDecodedPage?.(p.pageId);
                        }
                        for (const p of sliceOutcome.pages)
                        {
                            if (seen.has(p.pageId) && !pageMap.has(p.pageId))
                            {
                                pageMap.set(p.pageId, { pageId: p.pageId, payload: p.payload });
                            }
                        }
                        const expectedPages = pagesBySlice.get(sliceOutcome.sliceIndex) ?? [];

                        for (const expected of expectedPages)
                        {
                            if (!pageMap.has(expected))
                            {
                                throw new Error(`VGC1 slice ${sliceOutcome.sliceIndex} Worker fetch 解码结果缺少页 ${expected}`);
                            }
                        }
                    }
                    spanHandled = true;
                }
                catch (err)
                {
                    if (isDecodeAbortError(err) || fetchOptions.signal?.aborted) throw err;
                    if (!workerFetchFallback) throw err;
                    workerFetchFallbacks++;
                    workerFetchLastError = err instanceof Error ? err.message : String(err);
                    // 运行时错误（CORS/Range 不支持/Worker fetch 失败等）回退主线程拉取路径
                    workerFetchUsable = workerPool.supportsWorkerFetch?.() ?? false;
                }
            }

            if (!spanHandled)
            {
                const bundleBytes = prefetchedBundle
                    ?? (await sliceSource.fetchSliceBundle(span.sliceIndexes, { signal: fetchOptions.signal })).bytesBySlice;

                for (const sliceIndex of span.sliceIndexes)
                {
                    const sliceBytes = bundleBytes.get(sliceIndex);

                    if (!sliceBytes) throw new Error(`VGC1 slice ${sliceIndex} 未取回字节`);
                    slicesDecoded++;
                    decodedSliceRequests++;
                    const result = await workerPool.decodeSlice(sliceIndex, sliceBytes, { signal: fetchOptions.signal });

                    decodeMs += result.decodeMs;
                    roundTripMs += result.roundTripMs;
                    if (result.mode === 'main') mainDecodeMs += result.decodeMs;
                    integrity.slicesCrcVerified++;
                    // 缓存该 slice 解码出的全部页（后续选择可能用到）；只返回请求页
                    for (const p of result.pages)
                    {
                        pageCache.put(p.pageId, p.payload);
                        decodedPages++;
                        integrity.pagesDecoded++;
                        integrity.pagesCrcVerified++;
                        options.onDecodedPage?.(p.pageId);
                    }
                    for (const p of result.pages)
                    {
                        if (seen.has(p.pageId) && !pageMap.has(p.pageId))
                        {
                            pageMap.set(p.pageId, { pageId: p.pageId, payload: p.payload });
                        }
                    }
                    // 请求页未出现在解码结果（理论不可能）：报错避免静默缺页
                    for (const expected of pagesBySlice.get(sliceIndex) ?? [])
                    {
                        if (!pageMap.has(expected))
                        {
                            throw new Error(`VGC1 slice ${sliceIndex} 解码结果缺少页 ${expected}`);
                        }
                    }
                }
            }
        }

        sliceDecodeMs += decodeMs;
        sliceRoundTripMs += roundTripMs;
        mainThreadDecodeMs += mainDecodeMs;

        return {
            pages: Array.from(pageMap.values()),
            requested: unique.length,
            cacheHits,
            slicesRequested,
            slicesDecoded,
            decodeMs,
            roundTripMs,
            mainThreadDecodeMs: mainDecodeMs,
        };
    }

    const asset: VgcStreamingAsset = {
        kind: 'vgc-streaming',
        url: options.url,
        fileBytes,
        vgc,
        header,
        dag,
        rootDataBytes,
        source,
        sliceSource,
        workerPool,
        pageCache,
        integrity: integrity as VgcStreamingIntegrity,
        bootstrapMs: options.bootstrapMs,
        bootstrapBytes: options.bootstrapBytes,
        bootstrapRangeRequests: options.bootstrapRangeRequests,
        stats: () =>
        {
            const sourceStats = source.stats();
            const sliceStats = sliceSource.stats();

            return {
                bootstrapMs: options.bootstrapMs,
                bootstrapBytes: options.bootstrapBytes,
                bootstrapRangeRequests: options.bootstrapRangeRequests,
                range: sourceStats,
                slices: sliceStats,
                worker: workerPool.stats(),
                cache: pageCache.stats(),
                integrity: integrity as VgcStreamingIntegrity,
                decodedSliceRequests,
                decodedPages,
                cacheDecodedHits,
                sliceGroupsRequested,
                sliceDecodeMs,
                sliceRoundTripMs,
                mainThreadDecodeMs,
                rangeRequestsTotal: sourceStats.requests + workerFetchRequests,
                rangeBytesFetched: sourceStats.bytesFetched + workerFetchBytes,
                workerFetchEnabled: workerFetchOption,
                workerFetchLastError,
                workerFetchRequests,
                workerFetchBytes,
                workerFetch206,
                workerFetchFullResponses,
                workerFetchFailures,
                workerFetchFallbacks,
                workerFetchMs,
                rangeSpansRequested: sliceStats.rangeSpansRequested + workerSpansRequested,
                mergedRangeRequests: sliceStats.mergedRangeFetches + workerMergedSpans,
                mergedSlices: sliceStats.mergedSlices + workerMergedSlices,
                prefetchedSlices: prefetchedSlicesDecoded,
                prefetchedBytes: prefetchedBytesDecoded,
            };
        },
        fetchDecodePages,
        dispose: () =>
        {
            workerPool.dispose();
            sliceSource.dispose();
        },
    };

    return asset;
}

/** 打开 VGC1 流式资产（引导 + 解码池初始化）；不支持/失败返回 fallback 结果或抛出 Range 错误。 */
export async function openVgcStreamingAsset(options: OpenVgcStreamingOptions): Promise<OpenVgcStreamingResult>
{
    const source = createHttpRangeSource({
        fetchImpl: options.fetchImpl,
        rangeMode: options.rangeMode,
        maxRetries: options.maxRetries,
        retryDelayMs: options.retryDelayMs,
        timeoutMs: options.timeoutMs,
        onRequest: options.onRequest,
    });
    const bootstrap = await bootstrapVgcStreaming(source, options.url, {
        signal: options.signal,
        onProgress: options.onProgress,
    });

    if (bootstrap.kind === 'fallback')
    {
        return {
            kind: 'fallback',
            reason: bootstrap.reason,
            magic: bootstrap.magic,
            fileBytes: bootstrap.fileBytes,
            fullBody: bootstrap.fullBody,
        };
    }
    const { vgc, header, fileBytes } = bootstrap;
    const sliceSource = createVgcSliceSource({
        url: options.url,
        source,
        vgc,
        fileBytes,
        maxCacheBytes: options.sliceCacheBytes,
        mergeGapBytes: options.rangeMergeGapBytes,
        mergeMaxSlices: options.rangeMergeMaxSlices,
        mergeMaxBytes: options.rangeMergeMaxBytes,
        mergeAdaptive: options.rangeGapAdaptive === true,
    });
    const asset = await createVgcStreamingAssetFromVgc({
        url: options.url,
        source,
        vgc,
        header,
        fileBytes,
        rootDataBytes: bootstrap.rootDataBytes,
        sliceSource,
        bootstrapMs: bootstrap.bootstrapMs,
        bootstrapBytes: bootstrap.prefixBytes,
        bootstrapRangeRequests: bootstrap.bootstrapRangeRequests,
        integrity: bootstrap.integrity,
        workerCount: options.workerCount,
        createWorker: options.createWorker,
        allowMainThreadFallback: options.allowMainThreadFallback,
        decodedCacheBytes: options.decodedCacheBytes,
        onProgress: options.onProgress,
        rangeMode: options.rangeMode,
        maxRetries: options.maxRetries,
        retryDelayMs: options.retryDelayMs,
        timeoutMs: options.timeoutMs,
        workerFetch: options.workerFetch,
        workerFetchFallback: options.workerFetchFallback,
        rangeMergeGapBytes: options.rangeMergeGapBytes,
        rangeMergeMaxSlices: options.rangeMergeMaxSlices,
        rangeMergeMaxBytes: options.rangeMergeMaxBytes,
        onRangeRequest: options.onRequest,
    });

    return { kind: 'streaming', asset };
}

/** 判断错误是否为流式任务取消错误。 */
export { isDecodeAbortError };
