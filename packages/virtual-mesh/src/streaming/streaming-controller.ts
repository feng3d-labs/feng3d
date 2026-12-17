/**
 * 流式页驻留控制器（#1059，Phase A）：把 GPU feedback ring 回读 → 页池驻留/淘汰 → 缺页请求
 * （解码缓存 → Range 分片 + Worker 解码）→ 页安装闭环串起来。
 *
 * 工作流（每个 pump）：
 * 1. 读取 GPU feedback ring（异步回读注入；或在无 GPU/单测中读取确定性 mock ring），解码去重
 *    得到被选中的页集合；ring 为空/不可用时可用 `getCpuDemandPages`（CPU 参考选层）兜底；
 * 2. `pool.applyFeedback(touches, frame)`：驻留页命中并刷新 LRU；缺页记为 miss；
 * 3. `pool.planAndEvict(demand, frame, inflight)`：按预算计算缺页请求与 LRU 淘汰（保护在途页）；
 * 4. 缺页优先命中解码页缓存直接安装；其余按 slice 分组，经 Range + Worker 解码池取回并安装；
 * 5. 更新收敛统计：上一帧需求页全部驻留且无在途任务即 `converged=true`。
 */
import type { VgcStreamingAsset } from './streaming-loader';
import type { StreamingPagePool } from '../GPU/streaming-page-pool';
import { decodeFeedbackRing } from './feedback-ring';
import { createFeedbackThrottle, type FeedbackThrottleOptions } from './feedback-throttle';
import { computeGhostAncestorBypass, createGhostAncestorTracker } from './dag-residency';
import { isDecodeAbortError } from './worker-decode-pool';

export interface VirtualMeshStreamingControllerOptions
{
    readonly asset: VgcStreamingAsset;
    readonly pool: StreamingPagePool;
    /** 异步回读 GPU feedback ring（返回 ring u32 内容）；不提供时只用 CPU 兜底需求 */
    readonly readFeedbackRing?: () => Promise<Uint32Array>;
    /** 需求兜底：CPU 参考选层选中的簇映射到的页集合（GPU feedback 为空/不可用时） */
    readonly getCpuDemandPages?: () => readonly number[];
    /** feedback ring 回读间隔帧数（默认 1） */
    readonly feedbackIntervalFrames?: number;
    /** 同时进行的 slice 拉取+解码并发上限（默认 2） */
    readonly maxConcurrentSlices?: number;
    /** dispose 时是否同时 dispose 资产（默认 true） */
    readonly disposeAssetOnDispose?: boolean;
    /** #1059 Phase B：feedback 回读降频策略（fixed/adaptive；缺省固定 `feedbackIntervalFrames`） */
    readonly feedbackThrottle?: FeedbackThrottleOptions;
    /** #1059 Phase B：启用页级 DAG ghost-ancestor 旁路统计/状态跟踪（缺失祖先不阻塞、不强制拉取） */
    readonly ghostAncestorBypass?: boolean;
}

export type StreamingDemandSource = 'gpu-feedback' | 'cpu-fallback' | null;

export interface VirtualMeshStreamingControllerStats
{
    readonly frame: number;
    readonly pumpCalls: number;
    readonly feedbackReads: number;
    readonly feedbackReadErrors: number;
    readonly feedbackReadMs: number;
    readonly feedbackTouches: number;
    readonly feedbackEmptyReads: number;
    readonly gpuFeedbackFrames: number;
    readonly cpuFallbackDemandFrames: number;
    readonly cpuFallbackTouches: number;
    readonly feedbackRingBytes: number;
    readonly slicesRequested: number;
    readonly slicesCompleted: number;
    readonly slicesFailed: number;
    readonly slicesCancelled: number;
    readonly sliceJobsAttempted: number;
    readonly pagesInstalled: number;
    readonly pagesRejectedBudget: number;
    readonly pagesEvicted: number;
    readonly decodedPagesTotal: number;
    readonly cacheFastInstalls: number;
    readonly decodeMsTotal: number;
    readonly roundTripMsTotal: number;
    readonly mainThreadDecodeMsTotal: number;
    readonly installMsTotal: number;
    readonly plannedRequests: number;
    readonly planEvictions: number;
    readonly deferredRequests: number;
    readonly inFlightPages: number;
    readonly lastDemandPages: number;
    readonly lastUnresolvedPages: number;
    readonly lastDemandSource: StreamingDemandSource;
    readonly converged: boolean;
    readonly lastError: string;
    /** #1059 Phase B：feedback 降频统计 */
    readonly feedbackThrottleMode: 'fixed' | 'adaptive';
    readonly feedbackEffectiveIntervalFrames: number;
    readonly feedbackSkippedReads: number;
    readonly feedbackIdleSkips: number;
    readonly feedbackThrottledSkips: number;
    readonly feedbackLastReadMs: number;
    readonly feedbackAvgReadMs: number;
    readonly feedbackAdaptiveIncreases: number;
    readonly feedbackAdaptiveDecreases: number;
    /** #1059 Phase B：ghost-ancestor bypass 统计 */
    readonly ghostBypassEnabled: boolean;
    readonly ghostBypassFrames: number;
    readonly ghostAncestorsSkipped: number;
    readonly ghostBypassedPages: number;
    readonly ghostBypassedEdges: number;
    readonly ghostBypassActivations: number;
    readonly ghostMaxDepth: number;
}

export interface WaitForConvergedOptions
{
    readonly maxIterations?: number;
    readonly timeoutMs?: number;
    readonly pollIntervalMs?: number;
}

export interface VirtualMeshStreamingController
{
    readonly rootPages: readonly number[];
    readonly init: () => Promise<void>;
    /** 每帧调用（由运行时 cull pass 构建触发）：按间隔异步触发 pump（不阻塞帧） */
    readonly onFrameRendered: () => void;
    /** 手动执行一次闭环（feedback 回读 → 计划 → 缓存安装/分片取回 → 安装/淘汰） */
    readonly pumpOnce: (options?: { forceFeedback?: boolean }) => Promise<void>;
    readonly waitForIdle: () => Promise<void>;
    readonly waitForConverged: (options?: WaitForConvergedOptions) => Promise<boolean>;
    readonly isConverged: () => boolean;
    readonly stats: () => VirtualMeshStreamingControllerStats;
    readonly dispose: () => void;
}

function delay(ms: number): Promise<void>
{
    return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createVirtualMeshStreamingController(options: VirtualMeshStreamingControllerOptions): VirtualMeshStreamingController
{
    const { asset, pool } = options;
    const vgc = asset.vgc;
    const pageEntries = vgc.pageEntries;
    const totalPages = vgc.header.totalPages;
    const rootPages: number[] = [];

    for (let p = 0; p < vgc.header.rootPageCount; p++) rootPages.push(p);

    const feedbackIntervalFrames = Math.max(1, options.feedbackIntervalFrames ?? 1);
    const maxConcurrentSlices = Math.max(1, options.maxConcurrentSlices ?? 2);
    const throttle = options.feedbackThrottle
        ? createFeedbackThrottle({
            mode: options.feedbackThrottle.mode ?? 'fixed',
            minIntervalFrames: options.feedbackThrottle.minIntervalFrames ?? feedbackIntervalFrames,
            maxIntervalFrames: options.feedbackThrottle.maxIntervalFrames ?? Math.max(feedbackIntervalFrames, 8),
            targetReadMs: options.feedbackThrottle.targetReadMs,
            growFactor: options.feedbackThrottle.growFactor,
            idleBackoff: options.feedbackThrottle.idleBackoff,
        })
        : null;
    const ghostTracker = options.ghostAncestorBypass ? createGhostAncestorTracker(asset.dag) : null;
    const inFlightPages = new Set<number>();
    let frame = 0;
    let lastFeedbackFrame = -1;
    let lastTriggerFrame = -1;
    let initialized = false;
    let initPromise: Promise<void> | null = null;
    let activePump: Promise<void> | null = null;
    let pendingFrameTrigger = false;
    let disposed = false;
    let lastDemand: number[] = [];
    let lastDemandSource: StreamingDemandSource = null;
    let converged = false;
    let lastReadEmpty = false;
    const stats = {
        feedbackReadMsLast: 0,
        feedbackSkippedReads: 0,
        feedbackIdleSkips: 0,
        feedbackThrottledSkips: 0,
        ghostBypassFrames: 0,
        ghostAncestorsSkipped: 0,
        ghostBypassedPages: 0,
        ghostBypassedEdges: 0,
        ghostBypassActivations: 0,
        ghostMaxDepth: 0,
        pumpCalls: 0,
        feedbackReads: 0,
        feedbackReadErrors: 0,
        feedbackReadMs: 0,
        feedbackTouches: 0,
        feedbackEmptyReads: 0,
        gpuFeedbackFrames: 0,
        cpuFallbackDemandFrames: 0,
        cpuFallbackTouches: 0,
        feedbackRingBytes: 0,
        slicesRequested: 0,
        slicesCompleted: 0,
        slicesFailed: 0,
        slicesCancelled: 0,
        sliceJobsAttempted: 0,
        pagesInstalled: 0,
        pagesRejectedBudget: 0,
        pagesEvicted: 0,
        decodedPagesTotal: 0,
        cacheFastInstalls: 0,
        decodeMsTotal: 0,
        roundTripMsTotal: 0,
        mainThreadDecodeMsTotal: 0,
        installMsTotal: 0,
        plannedRequests: 0,
        planEvictions: 0,
        deferredRequests: 0,
        lastError: '',
    };

    function installOne(pageId: number, payload: Uint8Array, pinned: boolean): boolean
    {
        const entry = pageEntries[pageId];
        const t0 = performance.now();
        const result = pool.installPage(pageId, payload, {
            lodLevel: entry.lodLevel,
            clusterStart: entry.clusterStart,
            clusterCount: entry.clusterCount,
            frame,
            pinned: pinned || rootPages.includes(pageId),
            protectedPages: inFlightPages,
        });

        stats.installMsTotal += performance.now() - t0;
        if (result.ok)
        {
            stats.pagesInstalled++;
            stats.pagesEvicted += result.evicted.length;
        }
        else
        {
            stats.pagesRejectedBudget++;
            stats.lastError = `页 ${pageId} 安装失败：${result.reason ?? '未知'}`;
        }

        return result.ok;
    }

    function feedbackDue(forceFeedback: boolean): boolean
    {
        if (!options.readFeedbackRing) return false;
        if (forceFeedback) return true;
        if (throttle) return throttle.due(frame, lastFeedbackFrame);

        return frame - lastFeedbackFrame >= feedbackIntervalFrames;
    }

    async function readDemand(forceFeedback: boolean): Promise<number[]>
    {
        let touches: number[] = [];
        let source: StreamingDemandSource = null;
        const due = feedbackDue(forceFeedback);
        let attemptedFeedback = false;

        if (due && options.readFeedbackRing)
        {
            lastFeedbackFrame = frame;
            stats.feedbackReads++;
            attemptedFeedback = true;
            const t0 = performance.now();

            try
            {
                const ring = await options.readFeedbackRing();
                const readMs = performance.now() - t0;

                stats.feedbackReadMs += readMs;
                stats.feedbackReadMsLast = readMs;
                stats.feedbackRingBytes = ring.byteLength;
                const decoded = decodeFeedbackRing(ring, totalPages);

                lastReadEmpty = decoded.length === 0;
                throttle?.recordRead(readMs, decoded.length);
                stats.feedbackTouches += decoded.length;
                if (decoded.length === 0)
                {
                    stats.feedbackEmptyReads++;
                }
                else
                {
                    stats.gpuFeedbackFrames++;
                    touches = decoded;
                    source = 'gpu-feedback';
                }
            }
            catch (err)
            {
                const readMs = performance.now() - t0;

                stats.feedbackReadMs += readMs;
                stats.feedbackReadMsLast = readMs;
                lastReadEmpty = true;
                throttle?.recordRead(readMs, 0);
                stats.feedbackReadErrors++;
                stats.lastError = `feedback ring 回读失败：${err instanceof Error ? err.message : String(err)}`;
            }
        }
        if (touches.length === 0 && options.getCpuDemandPages && (!options.readFeedbackRing || attemptedFeedback))
        {
            try
            {
                const seen = new Set<number>();
                const demand: number[] = [];

                for (const page of options.getCpuDemandPages())
                {
                    if (!Number.isInteger(page) || page < 0 || page >= totalPages || seen.has(page)) continue;
                    seen.add(page);
                    demand.push(page);
                }
                if (demand.length > 0)
                {
                    stats.cpuFallbackDemandFrames++;
                    stats.cpuFallbackTouches += demand.length;
                    touches = demand;
                    source = 'cpu-fallback';
                    lastReadEmpty = false;
                }
            }
            catch (err)
            {
                stats.lastError = `CPU 兜底需求失败：${err instanceof Error ? err.message : String(err)}`;
            }
        }
        lastDemandSource = source;

        return touches;
    }

    function groupPagesBySlice(pages: readonly number[]): Array<[number, number[]]>
    {
        const bySlice = new Map<number, number[]>();

        for (const page of pages)
        {
            const entry = pageEntries[page];

            if (entry.isRoot) continue;
            const rank = vgc.pidToPhysRank[page];

            if (rank < 0) continue;
            const sliceIndex = Math.floor(rank / vgc.header.pagesPerSlice);
            const list = bySlice.get(sliceIndex);

            if (list) list.push(page);
            else bySlice.set(sliceIndex, [page]);
        }

        return Array.from(bySlice.entries()).sort((a, b) => a[0] - b[0]);
    }

    async function runLimited<T>(items: readonly T[], limit: number, worker: (item: T) => Promise<void>): Promise<void>
    {
        let cursor = 0;
        const runners: Promise<void>[] = [];

        for (let i = 0; i < Math.min(limit, items.length); i++)
        {
            runners.push((async () =>
            {
                while (cursor < items.length && !disposed)
                {
                    const item = items[cursor++];

                    await worker(item);
                }
            })());
        }
        await Promise.all(runners);
    }

    function recomputeConvergence(): void
    {
        let unresolved = 0;

        for (const page of lastDemand) if (!pool.isResident(page)) unresolved++;
        converged = lastDemand.length > 0 && unresolved === 0 && inFlightPages.size === 0;
    }

    async function runPump(forceFeedback: boolean): Promise<void>
    {
        stats.pumpCalls++;
        const demand = await readDemand(forceFeedback);

        lastDemand = demand;
        if (ghostTracker)
        {
            ghostTracker.updateResident(pool.residentPages());
            if (demand.length > 0)
            {
                const bypass = computeGhostAncestorBypass(asset.dag, demand, {
                    isResident: (p) => pool.isResident(p),
                    ghostPages: new Set(ghostTracker.ghostPages()),
                });

                stats.ghostBypassFrames++;
                stats.ghostAncestorsSkipped += bypass.ghostAncestors.length;
                stats.ghostBypassedPages += bypass.bypassedPages.length;
                stats.ghostBypassedEdges += bypass.bypassedEdges;
                if (bypass.maxGhostDepth > stats.ghostMaxDepth) stats.ghostMaxDepth = bypass.maxGhostDepth;
            }
            stats.ghostBypassActivations = ghostTracker.stats().bypassActivations;
        }
        if (demand.length === 0)
        {
            converged = false;
            recomputeConvergence();

            return;
        }
        const applied = pool.applyFeedback(demand, frame);

        const plan = pool.planAndEvict(applied.touched, frame, inFlightPages);

        stats.plannedRequests += plan.requests.length;
        stats.planEvictions += plan.evictions.length;
        stats.deferredRequests += plan.deferred;
        stats.pagesEvicted += plan.evictions.length;

        const toFetch: number[] = [];

        for (const page of plan.requests)
        {
            if (inFlightPages.has(page)) continue;
            const cached = asset.pageCache.get(page);

            if (cached)
            {
                stats.cacheFastInstalls++;
                installOne(page, cached, false);
            }
            else
            {
                toFetch.push(page);
            }
        }
        if (toFetch.length > 0)
        {
            const groups = groupPagesBySlice(toFetch);

            await runLimited(groups, maxConcurrentSlices, async ([, pages]) =>
            {
                for (const page of pages) inFlightPages.add(page);
                stats.sliceJobsAttempted++;
                stats.slicesRequested++;
                try
                {
                    const result = await asset.fetchDecodePages(pages);

                    stats.slicesCompleted++;
                    stats.decodeMsTotal += result.decodeMs;
                    stats.roundTripMsTotal += result.roundTripMs;
                    stats.mainThreadDecodeMsTotal += result.mainThreadDecodeMs;
                    stats.decodedPagesTotal += result.pages.length;
                    for (const p of result.pages)
                    {
                        installOne(p.pageId, p.payload, false);
                    }
                }
                catch (err)
                {
                    if (isDecodeAbortError(err))
                    {
                        stats.slicesCancelled++;
                    }
                    else
                    {
                        stats.slicesFailed++;
                        stats.lastError = `流式页取回失败：${err instanceof Error ? err.message : String(err)}`;
                    }
                }
                finally
                {
                    for (const page of pages) inFlightPages.delete(page);
                }
            });
        }
        if (ghostTracker)
        {
            // 安装完成后刷新驻留集合：新驻留子页的缺失祖先进入 ghost 集合（旁路激活计数）
            ghostTracker.updateResident(pool.residentPages());
            stats.ghostBypassActivations = ghostTracker.stats().bypassActivations;
        }
        recomputeConvergence();
    }

    function pumpOnce(pumpOptions: { forceFeedback?: boolean } = {}): Promise<void>
    {
        if (disposed) return Promise.resolve();
        if (activePump) return activePump;
        const p = runPump(!!pumpOptions.forceFeedback).finally(() =>
        {
            if (activePump === p) activePump = null;
            if (pendingFrameTrigger && !disposed)
            {
                pendingFrameTrigger = false;
                const due = !options.readFeedbackRing || feedbackDue(false);

                // 延迟到当前帧 submit 入队之后执行（微任务），确保 feedback ring 回读 copy 排在渲染 submit 之后
                if (due && !activePump)
                {
                    Promise.resolve().then(() =>
                    {
                        if (!disposed && !activePump) void pumpOnce().catch(() =>
                        { /* 统计已记录错误；帧路径不抛出 */ });
                    });
                }
            }
        });

        activePump = p;

        return p;
    }

    async function init(): Promise<void>
    {
        if (initialized) return initPromise ?? Promise.resolve();
        initialized = true;
        initPromise = (async () =>
        {
            const result = await asset.fetchDecodePages(rootPages);

            for (const p of result.pages)
            {
                if (!installOne(p.pageId, p.payload, true))
                {
                    throw new Error(`根页 ${p.pageId} 安装失败：${stats.lastError}`);
                }
            }
        })();

        return initPromise;
    }

    function onFrameRendered(): void
    {
        frame++;
        if (disposed) return;
        if (activePump)
        {
            pendingFrameTrigger = true;

            return;
        }
        if (options.readFeedbackRing)
        {
            if (!feedbackDue(false))
            {
                stats.feedbackSkippedReads++;
                if (lastReadEmpty) stats.feedbackIdleSkips++;
                else stats.feedbackThrottledSkips++;
                throttle?.recordSkipped(frame, lastReadEmpty);

                return;
            }
        }
        else if (!options.getCpuDemandPages)
        {
            return;
        }
        if (lastTriggerFrame === frame) return;
        lastTriggerFrame = frame;
        // buildCullPass 在 queue.submit 之前执行：把 pump 推迟到微任务（当前帧 submit 入队之后），
        // 否则 readBuffer 的 copy 命令会排在本次渲染 submit 之前，读到上一帧/已清零的 ring。
        Promise.resolve().then(() =>
        {
            if (disposed || activePump) return;
            void pumpOnce().catch(() =>
            { /* 统计已记录错误；帧路径不抛出 */ });
        });
    }

    async function waitForIdle(): Promise<void>
    {
        while (activePump) await activePump;
    }

    async function waitForConverged(waitOptions: WaitForConvergedOptions = {}): Promise<boolean>
    {
        const maxIterations = waitOptions.maxIterations ?? 300;
        const timeoutMs = waitOptions.timeoutMs ?? 15000;
        const pollIntervalMs = waitOptions.pollIntervalMs ?? 8;
        const deadline = performance.now() + timeoutMs;

        for (let i = 0; i < maxIterations; i++)
        {
            await waitForIdle();
            // 始终至少执行一轮闭环：需求可能在本轮之前已变化（相机/阈值/外部反馈切换）
            await pumpOnce({ forceFeedback: true });
            await waitForIdle();
            if (converged) return true;
            if (performance.now() > deadline) return false;
            if (pollIntervalMs > 0) await delay(pollIntervalMs);
        }

        return converged;
    }

    function statsSnapshot(): VirtualMeshStreamingControllerStats
    {
        let unresolved = 0;

        for (const page of lastDemand) if (!pool.isResident(page)) unresolved++;

        return {
            frame,
            pumpCalls: stats.pumpCalls,
            feedbackReads: stats.feedbackReads,
            feedbackReadErrors: stats.feedbackReadErrors,
            feedbackReadMs: stats.feedbackReadMs,
            feedbackTouches: stats.feedbackTouches,
            feedbackEmptyReads: stats.feedbackEmptyReads,
            gpuFeedbackFrames: stats.gpuFeedbackFrames,
            cpuFallbackDemandFrames: stats.cpuFallbackDemandFrames,
            cpuFallbackTouches: stats.cpuFallbackTouches,
            feedbackRingBytes: stats.feedbackRingBytes,
            slicesRequested: stats.slicesRequested,
            slicesCompleted: stats.slicesCompleted,
            slicesFailed: stats.slicesFailed,
            slicesCancelled: stats.slicesCancelled,
            sliceJobsAttempted: stats.sliceJobsAttempted,
            pagesInstalled: stats.pagesInstalled,
            pagesRejectedBudget: stats.pagesRejectedBudget,
            pagesEvicted: stats.pagesEvicted,
            decodedPagesTotal: stats.decodedPagesTotal,
            cacheFastInstalls: stats.cacheFastInstalls,
            decodeMsTotal: stats.decodeMsTotal,
            roundTripMsTotal: stats.roundTripMsTotal,
            mainThreadDecodeMsTotal: stats.mainThreadDecodeMsTotal,
            installMsTotal: stats.installMsTotal,
            plannedRequests: stats.plannedRequests,
            planEvictions: stats.planEvictions,
            deferredRequests: stats.deferredRequests,
            inFlightPages: inFlightPages.size,
            lastDemandPages: lastDemand.length,
            lastUnresolvedPages: unresolved,
            lastDemandSource,
            converged,
            lastError: stats.lastError,
            feedbackThrottleMode: throttle?.stats().mode ?? 'fixed',
            feedbackEffectiveIntervalFrames: throttle ? throttle.intervalFrames() : feedbackIntervalFrames,
            feedbackSkippedReads: stats.feedbackSkippedReads,
            feedbackIdleSkips: stats.feedbackIdleSkips,
            feedbackThrottledSkips: stats.feedbackThrottledSkips,
            feedbackLastReadMs: stats.feedbackReadMsLast,
            feedbackAvgReadMs: stats.feedbackReads > 0 ? stats.feedbackReadMs / stats.feedbackReads : 0,
            feedbackAdaptiveIncreases: throttle?.stats().adaptiveIncreases ?? 0,
            feedbackAdaptiveDecreases: throttle?.stats().adaptiveDecreases ?? 0,
            ghostBypassEnabled: !!ghostTracker,
            ghostBypassFrames: stats.ghostBypassFrames,
            ghostAncestorsSkipped: stats.ghostAncestorsSkipped,
            ghostBypassedPages: stats.ghostBypassedPages,
            ghostBypassedEdges: stats.ghostBypassedEdges,
            ghostBypassActivations: stats.ghostBypassActivations,
            ghostMaxDepth: stats.ghostMaxDepth,
        };
    }

    function dispose(): void
    {
        if (disposed) return;
        disposed = true;
        inFlightPages.clear();
        if (options.disposeAssetOnDispose ?? true) asset.dispose();
    }

    return {
        rootPages,
        init,
        onFrameRendered,
        pumpOnce,
        waitForIdle,
        waitForConverged,
        isConverged: () => converged,
        stats: statsSnapshot,
        dispose,
    };
}
