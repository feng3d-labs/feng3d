/**
 * GPU feedback ring 回读降频策略（#1059 Phase B）。
 *
 * 背景：Phase A 浏览器实测 `webgpu.readBuffer` 回读一次约 40–50 ms（headless Chrome），每 1–2 帧回读会与
 * 渲染队列/统计回读抢队列并抬升 CPU 占用。本模块提供可配置/自适应降频：
 * - `fixed`：固定回读间隔帧数；
 * - `adaptive`：按最近回读耗时与反馈是否为空自适应调整间隔（目标 `targetReadMs`）：
 *   - 回读耗时 > target 或空读（场景已收敛/静止）→ 增大间隔（×growFactor，上限 maxIntervalFrames）；
 *   - 回读耗时低且有实际需求 → 减小间隔（÷growFactor，下限 minIntervalFrames）；
 * - `idleBackoff`：空读后按上述策略退避，减少静止场景的无效回读；新需求/相机变化可用 `notifyActivity` 立即复位；
 * - 统计 skipped（被降频跳过帧数）、skippedIdle、avg/max 回读耗时、自适应增减次数，用于量化回读开销与淘汰延迟。
 */
export type FeedbackThrottleMode = 'fixed' | 'adaptive';

export interface FeedbackThrottleOptions
{
    readonly mode?: FeedbackThrottleMode;
    /** 最小回读间隔帧数（默认 1；未提供时沿用控制器 feedbackIntervalFrames） */
    readonly minIntervalFrames?: number;
    /** 最大回读间隔帧数（默认 max(min, 8)） */
    readonly maxIntervalFrames?: number;
    /** 目标单次回读耗时 ms（默认 12） */
    readonly targetReadMs?: number;
    /** 自适应倍率（默认 1.5） */
    readonly growFactor?: number;
    /** 空读/收敛后是否退避（默认 true） */
    readonly idleBackoff?: boolean;
}

export interface FeedbackThrottleReadResult
{
    readonly intervalFrames: number;
    readonly readMs: number;
    readonly empty: boolean;
    readonly changed: boolean;
    readonly increased: boolean;
    readonly decreased: boolean;
}

export interface FeedbackThrottleStats
{
    readonly mode: FeedbackThrottleMode;
    readonly intervalFrames: number;
    readonly minIntervalFrames: number;
    readonly maxIntervalFrames: number;
    readonly targetReadMs: number;
    readonly growFactor: number;
    readonly idleBackoff: boolean;
    readonly reads: number;
    readonly skipped: number;
    readonly skippedIdle: number;
    readonly skippedThrottled: number;
    readonly readMsTotal: number;
    readonly lastReadMs: number;
    readonly avgReadMs: number;
    readonly maxReadMs: number;
    readonly emptyReads: number;
    readonly nonEmptyReads: number;
    readonly adaptiveIncreases: number;
    readonly adaptiveDecreases: number;
    readonly activityResets: number;
}

export interface FeedbackThrottle
{
    /** 当前帧是否到期可回读（frame - lastFeedbackFrame >= 当前有效间隔） */
    readonly due: (frame: number, lastFeedbackFrame: number) => boolean;
    /** 记录某帧被降频跳过（idle=true 表示上一轮为空读/已收敛） */
    readonly recordSkipped: (frame: number, idle: boolean) => void;
    /** 记录一次实际回读（readMs 与解码后的 touches 数），驱动自适应调整 */
    readonly recordRead: (readMs: number, touches: number) => FeedbackThrottleReadResult;
    /** 通知有新的外部活动（相机/阈值变化）→ 立即复位到最小间隔 */
    readonly notifyActivity: () => void;
    readonly intervalFrames: () => number;
    readonly stats: () => FeedbackThrottleStats;
    readonly reset: () => void;
}

export function createFeedbackThrottle(options: FeedbackThrottleOptions = {}): FeedbackThrottle
{
    const mode: FeedbackThrottleMode = options.mode ?? 'fixed';
    const minInterval = Math.max(1, Math.floor(options.minIntervalFrames ?? 1));
    const maxInterval = Math.max(minInterval, Math.floor(options.maxIntervalFrames ?? Math.max(minInterval, 8)));
    const targetReadMs = Math.max(0, options.targetReadMs ?? 12);
    const growFactor = Math.max(1.05, options.growFactor ?? 1.5);
    const idleBackoff = options.idleBackoff ?? true;
    let interval = minInterval;
    let reads = 0;
    let skipped = 0;
    let skippedIdle = 0;
    let skippedThrottled = 0;
    let readMsTotal = 0;
    let lastReadMs = 0;
    let maxReadMs = 0;
    let emptyReads = 0;
    let nonEmptyReads = 0;
    let adaptiveIncreases = 0;
    let adaptiveDecreases = 0;
    let activityResets = 0;

    function grow(): boolean
    {
        if (interval >= maxInterval) return false;
        const next = Math.min(maxInterval, Math.max(interval + 1, Math.round(interval * growFactor)));

        if (next === interval) return false;
        interval = next;
        adaptiveIncreases++;

        return true;
    }

    function shrink(): boolean
    {
        if (interval <= minInterval) return false;
        const next = Math.max(minInterval, Math.min(interval - 1, Math.floor(interval / growFactor)));

        if (next === interval) return false;
        interval = next;
        adaptiveDecreases++;

        return true;
    }

    return {
        due: (frame: number, lastFeedbackFrame: number) => frame - lastFeedbackFrame >= interval,
        recordSkipped: (frame: number, idle: boolean) =>
        {
            void frame;
            skipped++;
            if (idle) skippedIdle++;
            else skippedThrottled++;
        },
        recordRead: (readMs: number, touches: number): FeedbackThrottleReadResult =>
        {
            const ms = Math.max(0, readMs);
            const empty = touches <= 0;

            reads++;
            readMsTotal += ms;
            lastReadMs = ms;
            if (ms > maxReadMs) maxReadMs = ms;
            if (empty) emptyReads++;
            else nonEmptyReads++;
            let increased = false;
            let decreased = false;

            if (mode === 'adaptive')
            {
                if ((empty && idleBackoff) || ms > targetReadMs)
                {
                    increased = grow();
                }
                else if (ms <= targetReadMs * 0.5)
                {
                    decreased = shrink();
                }
            }

            return {
                intervalFrames: interval,
                readMs: ms,
                empty,
                changed: increased || decreased,
                increased,
                decreased,
            };
        },
        notifyActivity: () =>
        {
            if (interval !== minInterval)
            {
                interval = minInterval;
                activityResets++;
            }
        },
        intervalFrames: () => interval,
        stats: () => ({
            mode,
            intervalFrames: interval,
            minIntervalFrames: minInterval,
            maxIntervalFrames: maxInterval,
            targetReadMs,
            growFactor,
            idleBackoff,
            reads,
            skipped,
            skippedIdle,
            skippedThrottled,
            readMsTotal,
            lastReadMs,
            avgReadMs: reads > 0 ? readMsTotal / reads : 0,
            maxReadMs,
            emptyReads,
            nonEmptyReads,
            adaptiveIncreases,
            adaptiveDecreases,
            activityResets,
        }),
        reset: () =>
        {
            interval = minInterval;
            reads = 0;
            skipped = 0;
            skippedIdle = 0;
            skippedThrottled = 0;
            readMsTotal = 0;
            lastReadMs = 0;
            maxReadMs = 0;
            emptyReads = 0;
            nonEmptyReads = 0;
            adaptiveIncreases = 0;
            adaptiveDecreases = 0;
            activityResets = 0;
        },
    };
}
