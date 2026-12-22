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
import type { FetchDecodePagesOptions, FetchDecodePagesResult, VgcStreamingAsset } from './streaming-loader';
import type { FeedbackApplyResult, StreamingPagePool } from '../GPU/streaming-page-pool';
import { decodeFeedbackRing, growFeedbackRingSize, type FeedbackRingReadback } from './feedback-ring';
import { createFeedbackThrottle, type FeedbackThrottleOptions } from './feedback-throttle';
import { computeGhostAncestorBypass, createGhostAncestorTracker, type GhostAncestorBypassResult } from './dag-residency';
import { isDecodeAbortError } from './worker-decode-pool';
import { planSliceSpans } from './slice-source';

/** #1059 Phase C：低预算准入/背压/可见集保护（32MB 等需求超过容量的场景抑制 churn）。 */
export interface StreamingAdmissionControlOptions
{
    readonly enabled?: boolean;
    /** 每轮 pump 最多准入的新页数（缺省不额外限制，仅受可容纳槽位约束） */
    readonly maxRequestsPerPump?: number;
    /** 保护当前帧需求集中已驻留页不被淘汰（默认 true） */
    readonly protectDemand?: boolean;
    /** 被淘汰/安装失败页在 N 帧内不再准入（默认 30；0 禁用） */
    readonly evictionCooldownFrames?: number;
    /** 缺页准入优先级（默认 'cluster-count'） */
    readonly prioritize?: 'none' | 'cluster-count' | 'page-id';
}

/**
 * #1059 Phase D：预算感知 LOD / 阈值降级（紧预算下让选层需求页数收敛到容量内）。
 *
 * 控制器每轮 pump 读取需求后，用 `estimateDemandPagesForScale(scale)` 估算增大屏幕误差阈值后
 * 的页需求；若超过 `capacitySlots * targetFill`，逐步提高阈值倍率（仅升到刚好可容纳的最小倍率），
 * 并将本轮 (旧阈值的) 缺页请求延后到下一次渲染反馈，避免为即将过时的需求浪费 Range 带宽。
 * 当需求长期显著低于容量时按 `shrinkStableFrames` 缓慢回落（带回差防抖）。
 */
export interface StreamingBudgetLodOptions
{
    readonly enabled?: boolean;
    /** 目标占用率（需求页数 ≤ capacitySlots * targetFill；默认 0.9） */
    readonly targetFill?: number;
    /** 最大阈值倍率（默认 16） */
    readonly maxScale?: number;
    /** 每次外推/探测倍率（默认 1.5） */
    readonly growFactor?: number;
    /** 回落倍率（默认 1.25） */
    readonly shrinkFactor?: number;
    /** 需求连续低于 targetFill * 0.6 的 pump 次数后才回落（默认 60，防抖） */
    readonly shrinkStableFrames?: number;
}

export interface VirtualMeshStreamingControllerOptions
{
    readonly asset: VgcStreamingAsset;
    readonly pool: StreamingPagePool;
    /**
     * #1059 Phase E2：页面取回入口（缺省 `asset.fetchDecodePages`）；世界运行时注入
     * 世界级调度器/`world.fetchDecodePages` 接入世界级 planner 与跨资产合并。
     */
    readonly fetchDecodePages?: (pageIds: readonly number[], options?: FetchDecodePagesOptions) => Promise<FetchDecodePagesResult>;
    /** 异步回读 GPU feedback ring（返回 ring u32 内容，或 `{ring, count}` 以便检测截断）；不提供时只用 CPU 兜底需求 */
    readonly readFeedbackRing?: () => Promise<Uint32Array | FeedbackRingReadback>;
    /** #1059 Phase C：读取当前生效的 feedback ring 槽位数（自适应扩容后变化） */
    readonly getFeedbackRingSize?: () => number;
    /** #1059 Phase C：读取 feedback ring 着色器/缓冲区容量上限 */
    readonly getFeedbackRingCapacity?: () => number;
    /** #1059 Phase C：截断时请求扩容，返回扩容后的有效槽位数（上限由着色器容量决定） */
    readonly applyFeedbackOverflow?: (info: { readonly count: number; readonly currentSize: number; readonly suggestedSize: number }) => number;
    /** #1059 Phase C：ring 截断且无法继续扩容时，是否用 CPU 参考需求并集补全（默认 true） */
    readonly feedbackOverflowCpuBlend?: boolean;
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
    /** #1059 Phase F-B Phase 2b：feedback 应用后回调（虚拟页表桥接同步触摸/命中统计；默认不调用，不改变默认路径） */
    readonly onFeedbackApplied?: (applied: FeedbackApplyResult, frame: number) => void;
    /** #1059 Phase F-B Phase 2b：ghost-ancestor 旁路结果回调（虚拟页表桥接记录旁路页；默认不调用） */
    readonly onGhostBypass?: (bypass: GhostAncestorBypassResult, frame: number) => void;
    /** #1059 Phase C：低预算准入控制/背压/可见集保护（默认关闭；低预算压力场景显式启用） */
    readonly admissionControl?: StreamingAdmissionControlOptions;
    /** #1059 Phase D：预算感知 LOD / 阈值降级（默认关闭；与准入控制协同时显式启用） */
    readonly budgetLod?: StreamingBudgetLodOptions;
    /** #1059 Phase D：读取当前生效的误差阈值倍率（运行时 cull uniform = 场景阈值 × 倍率） */
    readonly getBudgetLodScale?: () => number;
    /** #1059 Phase D：应用新的误差阈值倍率（运行时递增响应式 tick 触发重选层） */
    readonly applyBudgetLodScale?: (scale: number) => void;
    /** #1059 Phase D：CPU 参考估算给定阈值倍率下的需求页数（返回 0/缺省表示不可用） */
    readonly estimateDemandPagesForScale?: (scale: number) => number;
    /** #1059 Phase D：多段合并 Range 参数（相邻 slice 合并为一次请求） */
    readonly rangeMergeGapBytes?: number;
    readonly rangeMergeMaxSlices?: number;
    readonly rangeMergeMaxBytes?: number;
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
    /** #1059 Phase C：当前生效 ring 槽位数 / 着色器容量 / 截断与自适应扩容统计 */
    readonly feedbackRingSize: number;
    readonly feedbackRingCapacity: number;
    readonly feedbackRingOverflowFrames: number;
    readonly feedbackRingExpansions: number;
    readonly feedbackMaxFeedbackCount: number;
    readonly feedbackCpuBlendFrames: number;
    readonly feedbackCpuBlendTouches: number;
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
    /** #1059 Phase C：低预算准入/背压/可见集覆盖统计 */
    readonly admissionEnabled: boolean;
    readonly admissionFrames: number;
    readonly admissionAdmitted: number;
    readonly admissionDeferred: number;
    readonly admissionCooldownSkipped: number;
    readonly admissionRejectedNoSlot: number;
    readonly lastDemandResidentPages: number;
    readonly lastDemandCoverage: number;
    /** #1059 Phase D：预算感知 LOD / 阈值降级统计 */
    readonly budgetLodEnabled: boolean;
    readonly budgetLodScale: number;
    readonly budgetLodTargetPages: number;
    readonly budgetLodEstimatedPages: number;
    readonly budgetLodUpgrades: number;
    readonly budgetLodDowngrades: number;
    readonly budgetLodFrames: number;
    readonly budgetLodAwaitingFrame: number;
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
    const fetchPagePayloads = options.fetchDecodePages ?? asset.fetchDecodePages;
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
    const admissionEnabled = !!options.admissionControl?.enabled;
    const admissionCooldown = Math.max(0, Math.floor(options.admissionControl?.evictionCooldownFrames ?? 30));
    const budgetLodEnabled = !!options.budgetLod?.enabled;
    const budgetLodTargetFill = Math.min(1, Math.max(0.05, options.budgetLod?.targetFill ?? 0.9));
    const budgetLodMaxScale = Math.max(1, options.budgetLod?.maxScale ?? 16);
    const budgetLodGrowFactor = Math.max(1.05, options.budgetLod?.growFactor ?? 1.5);
    const budgetLodShrinkFactor = Math.max(1.02, options.budgetLod?.shrinkFactor ?? 1.25);
    const budgetLodShrinkStableFrames = Math.max(1, Math.floor(options.budgetLod?.shrinkStableFrames ?? 60));
    const evictedFrameByPage = new Map<number, number>();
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
    let currentRingCapacity = options.getFeedbackRingSize ? options.getFeedbackRingSize() : 0;
    let budgetLodChangedAtFrame = -1;
    let budgetLodStableUnder = 0;
    let budgetLodEstimatedPages = 0;
    const stats = {
        budgetLodFrames: 0,
        budgetLodUpgrades: 0,
        budgetLodDowngrades: 0,
        budgetLodAwaitingFrame: 0,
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
        admissionFrames: 0,
        admissionAdmitted: 0,
        admissionDeferred: 0,
        admissionCooldownSkipped: 0,
        admissionRejectedNoSlot: 0,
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
        feedbackRingOverflowFrames: 0,
        feedbackRingExpansions: 0,
        feedbackMaxFeedbackCount: 0,
        feedbackCpuBlendFrames: 0,
        feedbackCpuBlendTouches: 0,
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

    function blendCpuDemand(existing: readonly number[]): { pages: number[]; added: number }
    {
        const known = new Set<number>();
        const pages: number[] = [];

        for (const page of existing)
        {
            if (!Number.isInteger(page) || page < 0 || page >= totalPages || known.has(page)) continue;
            known.add(page);
            pages.push(page);
        }
        let added = 0;

        if (options.getCpuDemandPages)
        {
            try
            {
                for (const page of options.getCpuDemandPages())
                {
                    if (!Number.isInteger(page) || page < 0 || page >= totalPages || known.has(page)) continue;
                    known.add(page);
                    pages.push(page);
                    added++;
                }
            }
            catch (err)
            {
                stats.lastError = `CPU 兜底需求失败：${err instanceof Error ? err.message : String(err)}`;
            }
        }

        return { pages, added };
    }

    function noteEvictedPages(pages: readonly number[], atFrame: number): void
    {
        if (!admissionEnabled || admissionCooldown <= 0) return;
        for (const page of pages) evictedFrameByPage.set(page, atFrame);
        if (evictedFrameByPage.size > Math.max(4096, pool.capacitySlots * 4))
        {
            const cutoff = atFrame - admissionCooldown * 4;

            for (const [page, f] of evictedFrameByPage) if (f < cutoff) evictedFrameByPage.delete(page);
        }
    }

    function installOne(pageId: number, payload: Uint8Array, pinned: boolean, protectedPages?: ReadonlySet<number>): boolean
    {
        const entry = pageEntries[pageId];
        const t0 = performance.now();
        const result = pool.installPage(pageId, payload, {
            lodLevel: entry.lodLevel,
            clusterStart: entry.clusterStart,
            clusterCount: entry.clusterCount,
            frame,
            pinned: pinned || rootPages.includes(pageId),
            protectedPages: protectedPages ?? inFlightPages,
        });

        stats.installMsTotal += performance.now() - t0;
        if (result.ok)
        {
            stats.pagesInstalled++;
            stats.pagesEvicted += result.evicted.length;
            noteEvictedPages(result.evicted, frame);
        }
        else
        {
            stats.pagesRejectedBudget++;
            if (admissionEnabled)
            {
                stats.admissionRejectedNoSlot++;
                if (admissionCooldown > 0) evictedFrameByPage.set(pageId, frame);
            }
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
                const readback = await options.readFeedbackRing();
                const readMs = performance.now() - t0;
                const ring = readback instanceof Uint32Array ? readback : readback.ring;
                const feedbackCount = readback instanceof Uint32Array ? undefined : readback.count;

                stats.feedbackReadMs += readMs;
                stats.feedbackReadMsLast = readMs;
                stats.feedbackRingBytes = ring.byteLength;
                const decoded = decodeFeedbackRing(ring, totalPages);

                if (feedbackCount !== undefined && Number.isFinite(feedbackCount))
                {
                    const count = Math.max(0, Math.floor(feedbackCount));

                    if (count > stats.feedbackMaxFeedbackCount) stats.feedbackMaxFeedbackCount = count;
                    const effectiveSize = options.getFeedbackRingSize ? options.getFeedbackRingSize() : currentRingCapacity;
                    const capacity = options.getFeedbackRingCapacity
                        ? options.getFeedbackRingCapacity()
                        : Math.max(currentRingCapacity, effectiveSize);

                    if (count > effectiveSize)
                    {
                        stats.feedbackRingOverflowFrames++;
                        const suggestedSize = growFeedbackRingSize(effectiveSize, count, capacity);
                        const newSize = options.applyFeedbackOverflow
                            ? options.applyFeedbackOverflow({ count, currentSize: effectiveSize, suggestedSize })
                            : effectiveSize;

                        if (newSize > effectiveSize)
                        {
                            stats.feedbackRingExpansions++;
                            currentRingCapacity = Math.max(currentRingCapacity, newSize);
                        }
                        // 已到容量上限仍截断：用 CPU 参考需求并集补全（避免截断丢页）
                        if (count > Math.max(capacity, newSize) && options.feedbackOverflowCpuBlend !== false && options.getCpuDemandPages)
                        {
                            // 容量已用尽：把 CPU 参考需求并入本帧 touches，避免截断丢页
                            const blended = blendCpuDemand(decoded);

                            if (blended.added > 0 || blended.pages.length > 0)
                            {
                                stats.feedbackCpuBlendFrames++;
                                stats.feedbackCpuBlendTouches += blended.added;
                            }
                            decoded.length = 0;
                            decoded.push(...blended.pages);
                        }
                    }
                    else if (effectiveSize > currentRingCapacity)
                    {
                        currentRingCapacity = effectiveSize;
                    }
                }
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

    /** #1059 Phase D：把待取页按 slice 分组后，再按字节相邻关系合并成多 slice 批次（一次 Range span）。 */
    function groupPagesBySliceBatches(pages: readonly number[]): Array<[number, number[]]>
    {
        const bySlice = new Map<number, number[]>();
        const sliceRanges = new Map<number, { start: number; endInclusive: number; byteLength: number }>();
        const sliceSource = (asset as { sliceSource?: { sliceRange?: (sliceIndex: number) => { start: number; endInclusive: number; byteLength: number } } }).sliceSource;

        if (!sliceSource?.sliceRange) return groupPagesBySlice(pages);
        for (const page of pages)
        {
            const entry = pageEntries[page];

            if (!entry || entry.isRoot) continue;
            const rank = vgc.pidToPhysRank[page];

            if (rank < 0) continue;
            const sliceIndex = Math.floor(rank / vgc.header.pagesPerSlice);
            const list = bySlice.get(sliceIndex);

            if (list) list.push(page);
            else bySlice.set(sliceIndex, [page]);
        }
        if (bySlice.size <= 1) return Array.from(bySlice.entries()).sort((a, b) => a[0] - b[0]);
        for (const sliceIndex of bySlice.keys())
        {
            try
            {
                sliceRanges.set(sliceIndex, sliceSource.sliceRange(sliceIndex));
            }
            catch
            {
                return Array.from(bySlice.entries()).sort((a, b) => a[0] - b[0]);
            }
        }
        const spans = planSliceSpans([...bySlice.keys()], (s) => sliceRanges.get(s)!, {
            maxGapBytes: options.rangeMergeGapBytes ?? 256,
            maxSlices: options.rangeMergeMaxSlices ?? 8,
            maxBytes: options.rangeMergeMaxBytes ?? 512 * 1024,
        });
        const batches: Array<[number, number[]]> = [];

        for (const span of spans)
        {
            const batchPages: number[] = [];

            for (const sliceIndex of span.sliceIndexes) batchPages.push(...(bySlice.get(sliceIndex) ?? []));
            if (batchPages.length > 0) batches.push([span.sliceIndexes[0], batchPages]);
        }

        return batches;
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
                options.onGhostBypass?.(bypass, frame);
            }
            stats.ghostBypassActivations = ghostTracker.stats().bypassActivations;
        }
        if (demand.length === 0)
        {
            converged = false;
            recomputeConvergence();

            return;
        }

        // #1059 Phase D：预算感知 LOD / 阈值降级——需求超过容量目标时提高误差阈值倍率，
        // 让 GPU 选层切到更深/更粗 LOD，使需求页数收敛到容量内；阈值倍率变更后的本轮不发起旧需求请求。
        let budgetLodChangedThisPump = false;

        if (budgetLodEnabled)
        {
            stats.budgetLodFrames++;
            const capacity = Math.max(1, pool.capacitySlots);
            const targetPages = Math.max(1, Math.floor(capacity * budgetLodTargetFill));
            const currentScale = Math.max(1, options.getBudgetLodScale ? options.getBudgetLodScale() : 1);
            const estimated = options.estimateDemandPagesForScale ? options.estimateDemandPagesForScale(currentScale) : 0;

            budgetLodEstimatedPages = Math.max(0, Math.floor(estimated || 0));
            const demandFresh = !options.readFeedbackRing || budgetLodChangedAtFrame < 0 || lastFeedbackFrame > budgetLodChangedAtFrame;
            const pressurePages = demandFresh
                ? Math.max(demand.length, budgetLodEstimatedPages)
                : budgetLodEstimatedPages;

            if (pressurePages > targetPages && currentScale < budgetLodMaxScale - 1e-6 && options.applyBudgetLodScale)
            {
                let nextScale = Math.min(budgetLodMaxScale, currentScale * Math.max(budgetLodGrowFactor, pressurePages / targetPages));

                if (options.estimateDemandPagesForScale)
                {
                    // 先用几何步进找到可容纳的倍率，再二分收紧，避免不必要的画质降级
                    let low = currentScale;
                    let high = Math.max(currentScale * budgetLodGrowFactor, nextScale);
                    let guard = 0;

                    while (high < budgetLodMaxScale && options.estimateDemandPagesForScale(high) > targetPages && guard++ < 12)
                    {
                        low = high;
                        high = Math.min(budgetLodMaxScale, high * budgetLodGrowFactor);
                    }
                    if (options.estimateDemandPagesForScale(high) > targetPages) high = budgetLodMaxScale;
                    for (let i = 0; i < 6; i++)
                    {
                        const mid = (low + high) * 0.5;

                        if (options.estimateDemandPagesForScale(mid) <= targetPages) high = mid;
                        else low = mid;
                    }
                    nextScale = high;
                }
                if (nextScale > currentScale + 1e-4)
                {
                    options.applyBudgetLodScale(nextScale);
                    stats.budgetLodUpgrades++;
                    budgetLodChangedThisPump = true;
                    budgetLodChangedAtFrame = frame;
                    budgetLodStableUnder = 0;
                }
            }
            else if (demandFresh && currentScale > 1 + 1e-4 && demand.length <= Math.floor(targetPages * 0.6))
            {
                budgetLodStableUnder++;
                if (budgetLodStableUnder >= budgetLodShrinkStableFrames && options.applyBudgetLodScale)
                {
                    const nextScale = Math.max(1, currentScale / budgetLodShrinkFactor);

                    options.applyBudgetLodScale(nextScale);
                    stats.budgetLodDowngrades++;
                    budgetLodChangedThisPump = true;
                    budgetLodChangedAtFrame = frame;
                    budgetLodStableUnder = 0;
                }
            }
            else
            {
                budgetLodStableUnder = 0;
            }
            if (budgetLodChangedThisPump && options.readFeedbackRing)
            {
                // 阈值倍率刚变更：等待下一帧渲染后的新反馈，再按新需求准入/请求（避免为过时需求消耗 Range）
                stats.budgetLodAwaitingFrame++;
                converged = false;

                return;
            }
        }
        const applied = pool.applyFeedback(demand, frame);

        options.onFeedbackApplied?.(applied, frame);
        let planDemand: readonly number[] = applied.touched;
        let deferredExtra = 0;
        let protectedForInstall: ReadonlySet<number> = inFlightPages;

        if (admissionEnabled)
        {
            stats.admissionFrames++;
            const admission = options.admissionControl!;
            const protectDemand = admission.protectDemand !== false;
            const protect = new Set<number>(inFlightPages);

            if (protectDemand) for (const p of applied.touchedResident) protect.add(p);
            const demandSet = new Set(applied.touched);
            // 冷却中的页暂不准入（避免淘汰后立即重拉造成 churn）
            const candidates: number[] = [];

            for (const page of applied.missingPages)
            {
                const evictedAt = evictedFrameByPage.get(page);

                if (admissionCooldown > 0 && evictedAt !== undefined && frame - evictedAt < admissionCooldown)
                {
                    stats.admissionCooldownSkipped++;

                    continue;
                }
                candidates.push(page);
            }
            const prioritize = admission.prioritize ?? 'cluster-count';

            if (prioritize === 'cluster-count')
            {
                candidates.sort((a, b) =>
                    pageEntries[b].clusterCount - pageEntries[a].clusterCount
                    || pageEntries[a].lodLevel - pageEntries[b].lodLevel
                    || a - b);
            }
            else if (prioritize === 'page-id')
            {
                candidates.sort((a, b) => a - b);
            }
            // 可容纳槽位 = 空槽 + 可淘汰的非需求/非在途/非常驻页
            const resident = new Set(pool.residentPages());
            const pinned = new Set(pool.pinnedPages());
            let evictable = 0;

            for (const page of resident)
            {
                if (pinned.has(page)) continue;
                if (protectDemand && demandSet.has(page)) continue;
                if (inFlightPages.has(page)) continue;
                evictable++;
            }
            const freeSlots = Math.max(0, pool.capacitySlots - resident.size);
            const admittable = freeSlots + evictable;
            const quota = admission.maxRequestsPerPump !== undefined
                ? Math.max(1, Math.floor(admission.maxRequestsPerPump))
                : Number.MAX_SAFE_INTEGER;
            const take = Math.max(0, Math.min(admittable, quota, candidates.length));
            const admittedMissing = candidates.slice(0, take);

            stats.admissionAdmitted += admittedMissing.length;
            stats.admissionDeferred += applied.missingPages.length - admittedMissing.length;
            deferredExtra = applied.missingPages.length - admittedMissing.length;
            for (const page of admittedMissing) protect.add(page);
            protectedForInstall = protect;
            // 只把驻留需求页 + 本轮准入缺页交给页池规划（避免把全部缺页塞给 planAndEvict 造成超量请求/淘汰）
            planDemand = protectDemand
                ? [...applied.touchedResident, ...admittedMissing]
                : [...applied.touched];
        }
        const plan = pool.planAndEvict(planDemand, frame, inFlightPages);

        stats.plannedRequests += plan.requests.length;
        stats.planEvictions += plan.evictions.length;
        stats.deferredRequests += plan.deferred + deferredExtra;
        stats.pagesEvicted += plan.evictions.length;
        noteEvictedPages(plan.evictions, frame);

        const toFetch: number[] = [];

        for (const page of plan.requests)
        {
            if (inFlightPages.has(page)) continue;
            const cached = asset.pageCache.get(page);

            if (cached)
            {
                stats.cacheFastInstalls++;
                installOne(page, cached, false, protectedForInstall);
            }
            else
            {
                toFetch.push(page);
            }
        }
        if (toFetch.length > 0)
        {
            const groups = groupPagesBySliceBatches(toFetch);

            await runLimited(groups, maxConcurrentSlices, async ([, pages]) =>
            {
                for (const page of pages) inFlightPages.add(page);
                stats.sliceJobsAttempted++;
                stats.slicesRequested++;
                try
                {
                    const result = await fetchPagePayloads(pages);

                    stats.slicesCompleted++;
                    stats.decodeMsTotal += result.decodeMs;
                    stats.roundTripMsTotal += result.roundTripMs;
                    stats.mainThreadDecodeMsTotal += result.mainThreadDecodeMs;
                    stats.decodedPagesTotal += result.pages.length;
                    for (const p of result.pages)
                    {
                        installOne(p.pageId, p.payload, false, protectedForInstall);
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
            const result = await fetchPagePayloads(rootPages);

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
        const residentDemand = lastDemand.length - unresolved;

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
            feedbackRingSize: options.getFeedbackRingSize ? options.getFeedbackRingSize() : currentRingCapacity,
            feedbackRingCapacity: options.getFeedbackRingCapacity
                ? options.getFeedbackRingCapacity()
                : Math.max(currentRingCapacity, options.getFeedbackRingSize ? options.getFeedbackRingSize() : 0),
            feedbackRingOverflowFrames: stats.feedbackRingOverflowFrames,
            feedbackRingExpansions: stats.feedbackRingExpansions,
            feedbackMaxFeedbackCount: stats.feedbackMaxFeedbackCount,
            feedbackCpuBlendFrames: stats.feedbackCpuBlendFrames,
            feedbackCpuBlendTouches: stats.feedbackCpuBlendTouches,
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
            admissionEnabled,
            admissionFrames: stats.admissionFrames,
            admissionAdmitted: stats.admissionAdmitted,
            admissionDeferred: stats.admissionDeferred,
            admissionCooldownSkipped: stats.admissionCooldownSkipped,
            admissionRejectedNoSlot: stats.admissionRejectedNoSlot,
            lastDemandResidentPages: residentDemand,
            lastDemandCoverage: lastDemand.length > 0 ? residentDemand / lastDemand.length : 0,
            budgetLodEnabled,
            budgetLodScale: budgetLodEnabled
                ? Math.max(1, options.getBudgetLodScale ? options.getBudgetLodScale() : 1)
                : 1,
            budgetLodTargetPages: Math.max(1, Math.floor(Math.max(1, pool.capacitySlots) * budgetLodTargetFill)),
            budgetLodEstimatedPages,
            budgetLodUpgrades: stats.budgetLodUpgrades,
            budgetLodDowngrades: stats.budgetLodDowngrades,
            budgetLodFrames: stats.budgetLodFrames,
            budgetLodAwaitingFrame: stats.budgetLodAwaitingFrame,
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
