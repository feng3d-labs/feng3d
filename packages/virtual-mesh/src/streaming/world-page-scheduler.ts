/**
 * #1059 Phase E2：世界级页面取回调度器。
 *
 * 浏览器世界运行时（多个 `VirtualMeshRuntime` / `streaming-controller`）不再各自直调
 * `asset.fetchDecodePages`，而是经本调度器把同一批时间窗口内的页请求合并为一次
 * `world.fetchDecodePages(requests)`：
 * - 跨实例/跨资产同一批请求在 `world.fetchDecodePages` 内按 `(assetId, pageId)` 去重
 *   （`worldDedupedPages`）并走 `planWorldSliceSpans` 世界级缺口规划（跨 slice / 跨资产 span 合并）；
 * - 结果按资产/页路由回各请求方，页面载荷原样透传（解码与缓存仍由世界资产与 Worker 池完成）；
 * - 批窗口（默认 4 ms）内没有新请求即 flush；`batchWindowMs <= 0` 用微任务聚合；
 * - 单资产统计（slices/decodeMs 等）在同一批同资产的请求间只归属首个请求方，避免重复计数；
 * - 世界/调用方释放后拒绝悬挂请求；保留 `?worldPlanner=0` 时直走 `asset.fetchDecodePages` 的回退路径。
 */
import type { FetchDecodePagesResult } from './streaming-loader';
import type { Vwp1StreamingWorld } from './world-streaming';

export interface WorldPageFetchSchedulerOptions
{
    /** 聚合窗口（ms；默认 4；<=0 使用微任务） */
    readonly batchWindowMs?: number;
    /** 单批最多请求数（默认 64） */
    readonly maxBatchRequests?: number;
}

export interface StreamingPageFetcher
{
    readonly assetId: string;
    readonly fetchDecodePages: (pageIds: readonly number[], options?: { signal?: AbortSignal }) => Promise<FetchDecodePagesResult>;
}

export interface WorldPageFetchSchedulerStats
{
    readonly batches: number;
    readonly requests: number;
    readonly pendingRequests: number;
    readonly maxBatchRequests: number;
    readonly maxBatchSeen: number;
    readonly errors: number;
    readonly pagesReturned: number;
    readonly worldPlanCalls: number;
    readonly worldPlannedSpans: number;
    readonly worldMergedSpans: number;
    readonly worldCrossAssetSpans: number;
    readonly worldDedupedPages: number;
    readonly worldRequestedPages: number;
}

export interface WorldPageFetchScheduler
{
    /** 绑定某资产的请求入口（同一 assetId 复用同一入口对象） */
    readonly forAsset: (assetId: string) => StreamingPageFetcher;
    /** 立即 flush 当前挂起请求（验收/单测用于确定性批处理） */
    readonly flush: () => Promise<void>;
    readonly pendingCount: () => number;
    readonly stats: () => WorldPageFetchSchedulerStats;
    readonly dispose: () => void;
}

interface PendingPageRequest
{
    readonly assetId: string;
    readonly pageIds: number[];
    readonly resolve: (result: FetchDecodePagesResult) => void;
    readonly reject: (err: Error) => void;
    cacheHits: number;
    cancelled: boolean;
    cleanup: () => void;
}

function makeAbortError(message = '页面请求已取消'): Error
{
    const err = new Error(message);

    err.name = 'AbortError';

    return err;
}

export function createWorldPageFetchScheduler(
    world: Vwp1StreamingWorld,
    options: WorldPageFetchSchedulerOptions = {},
): WorldPageFetchScheduler
{
    const batchWindowMs = Math.max(0, options.batchWindowMs ?? 4);
    const maxBatchRequests = Math.max(1, Math.floor(options.maxBatchRequests ?? 64));
    const fetchers = new Map<string, StreamingPageFetcher>();
    let pending: PendingPageRequest[] = [];
    let timer: ReturnType<typeof setTimeout> | null = null;
    let microtaskScheduled = false;
    let flushing: Promise<void> | null = null;
    let disposed = false;
    const counters = {
        batches: 0,
        requests: 0,
        maxBatchSeen: 0,
        errors: 0,
        pagesReturned: 0,
        worldPlanCalls: 0,
        worldPlannedSpans: 0,
        worldMergedSpans: 0,
        worldCrossAssetSpans: 0,
        worldDedupedPages: 0,
        worldRequestedPages: 0,
    };

    function scheduleFlush(): void
    {
        if (disposed || flushing || timer !== null || microtaskScheduled) return;
        if (pending.length >= maxBatchRequests)
        {
            void flush();

            return;
        }
        if (batchWindowMs <= 0)
        {
            microtaskScheduled = true;
            queueMicrotask(() =>
            {
                microtaskScheduled = false;
                if (!disposed) void flush();
            });

            return;
        }
        timer = setTimeout(() =>
        {
            timer = null;
            if (!disposed) void flush();
        }, batchWindowMs);
    }

    function clearScheduled(): void
    {
        if (timer !== null)
        {
            clearTimeout(timer);
            timer = null;
        }
        microtaskScheduled = false;
    }

    function enqueue(assetId: string, pageIds: readonly number[], fetchOptions?: { signal?: AbortSignal }): Promise<FetchDecodePagesResult>
    {
        if (disposed) return Promise.reject(new Error('世界页面调度器已释放'));
        if (fetchOptions?.signal?.aborted) return Promise.reject(makeAbortError());

        const unique: number[] = [];
        const seen = new Set<number>();

        for (const page of pageIds)
        {
            if (!Number.isInteger(page) || page < 0 || seen.has(page)) continue;
            seen.add(page);
            unique.push(page);
        }
        if (unique.length === 0)
        {
            return Promise.resolve({
                pages: [],
                requested: 0,
                cacheHits: 0,
                slicesRequested: 0,
                slicesDecoded: 0,
                decodeMs: 0,
                roundTripMs: 0,
                mainThreadDecodeMs: 0,
            });
        }

        return new Promise<FetchDecodePagesResult>((resolve, reject) =>
        {
            const signal = fetchOptions?.signal;
            const request: PendingPageRequest = {
                assetId,
                pageIds: unique,
                resolve,
                reject,
                cacheHits: 0,
                cancelled: false,
                cleanup: () =>
                {
                    if (signal) signal.removeEventListener('abort', onAbort);
                },
            };
            const onAbort = (): void =>
            {
                request.cancelled = true;
                request.cleanup();
                reject(makeAbortError());
            };

            if (signal) signal.addEventListener('abort', onAbort, { once: true });
            pending.push(request);
            scheduleFlush();
        });
    }

    async function runFlush(): Promise<void>
    {
        while (pending.length > 0 && !disposed)
        {
            const batch = pending.splice(0, maxBatchRequests);

            pending = pending.filter((r) => !r.cancelled);
            if (batch.length === 0) break;
            counters.batches++;
            counters.requests += batch.length;
            if (batch.length > counters.maxBatchSeen) counters.maxBatchSeen = batch.length;
            for (const req of batch)
            {
                if (req.cancelled) continue;
                const asset = world.getAsset(req.assetId);

                req.cacheHits = asset ? req.pageIds.filter((p) => asset.pageCache.has(p)).length : 0;
            }
            let result: Awaited<ReturnType<Vwp1StreamingWorld['fetchDecodePages']>>;

            try
            {
                result = await world.fetchDecodePages(batch.filter((r) => !r.cancelled).map((r) => ({
                    assetId: r.assetId,
                    pageIds: r.pageIds,
                })));
            }
            catch (err)
            {
                counters.errors++;
                const error = err instanceof Error ? err : new Error(String(err));

                for (const req of batch)
                {
                    req.cleanup();
                    if (!req.cancelled) req.reject(error);
                }

                continue;
            }
            counters.worldPlanCalls++;
            counters.worldPlannedSpans += result.plannedSpans;
            counters.worldMergedSpans += result.mergedSpans;
            counters.worldCrossAssetSpans += result.crossAssetSpans;
            counters.worldDedupedPages += result.dedupedPages;
            counters.worldRequestedPages += result.requestedPages;

            const itemByAsset = new Map<string, (typeof result.items)[number]>();

            for (const item of result.items) itemByAsset.set(item.assetId, item);
            const pagesByAsset = new Map<string, Map<number, Uint8Array>>();

            for (const p of result.pages)
            {
                let map = pagesByAsset.get(p.assetId);

                if (!map)
                {
                    map = new Map<number, Uint8Array>();
                    pagesByAsset.set(p.assetId, map);
                }
                map.set(p.pageId, p.payload);
            }
            const statOwner = new Set<string>();

            for (const req of batch)
            {
                req.cleanup();
                if (req.cancelled) continue;
                const item = itemByAsset.get(req.assetId);

                if (!item || !item.ok)
                {
                    counters.errors++;
                    const err = new Error(item?.error ?? `资产 ${req.assetId} 取页失败`);

                    if (item?.aborted) err.name = 'AbortError';
                    req.reject(err);
                    continue;
                }
                const pageMap = pagesByAsset.get(req.assetId);
                const pages: { pageId: number; payload: Uint8Array }[] = [];

                for (const pageId of req.pageIds)
                {
                    const payload = pageMap?.get(pageId);

                    if (payload) pages.push({ pageId, payload });
                }
                counters.pagesReturned += pages.length;
                const owner = !statOwner.has(req.assetId);

                if (owner) statOwner.add(req.assetId);
                req.resolve({
                    pages,
                    requested: req.pageIds.length,
                    cacheHits: req.cacheHits,
                    slicesRequested: owner ? item.slicesRequested : 0,
                    slicesDecoded: owner ? item.slicesDecoded : 0,
                    decodeMs: owner ? item.decodeMs : 0,
                    roundTripMs: owner ? item.roundTripMs : 0,
                    mainThreadDecodeMs: owner ? item.mainThreadDecodeMs : 0,
                });
            }
        }
    }

    function flush(): Promise<void>
    {
        if (flushing) return flushing;
        clearScheduled();
        const run = runFlush().finally(() =>
        {
            if (flushing === run) flushing = null;
            if (!disposed && pending.length > 0) scheduleFlush();
        });

        flushing = run;

        return run;
    }

    function stats(): WorldPageFetchSchedulerStats
    {
        return {
            batches: counters.batches,
            requests: counters.requests,
            pendingRequests: pending.length,
            maxBatchRequests,
            maxBatchSeen: counters.maxBatchSeen,
            errors: counters.errors,
            pagesReturned: counters.pagesReturned,
            worldPlanCalls: counters.worldPlanCalls,
            worldPlannedSpans: counters.worldPlannedSpans,
            worldMergedSpans: counters.worldMergedSpans,
            worldCrossAssetSpans: counters.worldCrossAssetSpans,
            worldDedupedPages: counters.worldDedupedPages,
            worldRequestedPages: counters.worldRequestedPages,
        };
    }

    function dispose(): void
    {
        if (disposed) return;
        disposed = true;
        clearScheduled();
        const rest = pending;

        pending = [];
        for (const req of rest)
        {
            req.cancelled = true;
            req.cleanup();
            req.reject(new Error('世界页面调度器已释放'));
        }
    }

    return {
        forAsset: (assetId: string) =>
        {
            let fetcher = fetchers.get(assetId);

            if (!fetcher)
            {
                fetcher = {
                    assetId,
                    fetchDecodePages: (pageIds, fetchOptions) => enqueue(assetId, pageIds, fetchOptions),
                };
                fetchers.set(assetId, fetcher);
            }

            return fetcher;
        },
        flush,
        pendingCount: () => pending.length,
        stats,
        dispose,
    };
}
