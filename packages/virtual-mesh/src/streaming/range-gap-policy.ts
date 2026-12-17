/**
 * #1059 Phase E：HTTP/2 gap planner 策略解析（纯函数，slice-source 与世界规划器共用，避免模块循环依赖）。
 *
 * 设计目标（对齐 VM 参考的 RTT 自适应 gap bridging 思路，独立原创实现）：
 * - 低延迟（HTTP/2 本地/近端，RTT < 28 ms）：相邻 slice 只做对齐填充级合并（≤ 64 B，VGC1 64 B 对齐），
 *   避免为了桥接大间隙把不相关字节拉回来；策略标记 `h2-parallel`。
 * - 中延迟（28–95 ms）：gap ≤ 8 KiB 合并、单 span ≤ 320 KiB（多段合并换请求数）。
 * - 高延迟（≥ 95 ms）：gap ≤ 24 KiB 合并、单 span ≤ 384 KiB（尽量少往返）。
 * - 显式传入 `rangeMergeGapBytes/MaxSlices/MaxBytes` 时以显式值为准（静态合并，保持既有可复现口径）。
 */
export type RangeGapRttTier = 'low-latency' | 'medium-latency' | 'high-latency';

export type RangeGapPlannerMode = 'h2-parallel' | 'merge';

export interface RangeGapPolicyOptions
{
    /** 显式 gap 阈值（字节）；提供时禁用 RTT 自适应 gap（静态合并） */
    readonly maxGapBytes?: number;
    /** 单 span 最多 slice 数（默认 8） */
    readonly maxSlices?: number;
    /** 单 span 最大字节数；缺省按策略档位或静态默认 512 KiB */
    readonly maxBytes?: number;
    /** 是否启用 RTT 自适应 gap（默认 true；显式 maxGapBytes 时忽略） */
    readonly adaptive?: boolean;
    /** 当前估算 RTT 毫秒（缺省 0 = 低延迟档） */
    readonly rttMs?: number;
}

export interface RangeGapPolicy
{
    /** `h2-parallel` = 低延迟档只合并对齐相邻 slice；`merge` = 带 gap 桥接的多段合并 */
    readonly mode: RangeGapPlannerMode;
    readonly rttTier: RangeGapRttTier;
    readonly adaptive: boolean;
    readonly maxGapBytes: number;
    readonly maxSlices: number;
    readonly maxBytes: number;
    readonly rttMs: number;
}

export const RANGE_GAP_RTT_MEDIUM_MS = 28;
export const RANGE_GAP_RTT_HIGH_MS = 95;
export const RANGE_GAP_ALIGNMENT_BYTES = 64;
export const RANGE_GAP_STATIC_DEFAULT_BYTES = 256;
export const RANGE_GAP_STATIC_MAX_BYTES = 512 * 1024;

/** 由 RTT 档位与显式覆盖解析当前合并策略（纯函数，供主线程/Worker/世界规划共用）。 */
export function resolveRangeGapPolicy(options: RangeGapPolicyOptions = {}): RangeGapPolicy
{
    const rttMs = Number.isFinite(options.rttMs) ? Math.max(0, options.rttMs as number) : 0;
    let rttTier: RangeGapRttTier;
    let adaptiveGap: number;
    let adaptiveMaxBytes: number;

    if (rttMs >= RANGE_GAP_RTT_HIGH_MS)
    {
        rttTier = 'high-latency';
        adaptiveGap = 24 * 1024;
        adaptiveMaxBytes = 384 * 1024;
    }
    else if (rttMs >= RANGE_GAP_RTT_MEDIUM_MS)
    {
        rttTier = 'medium-latency';
        adaptiveGap = 8 * 1024;
        adaptiveMaxBytes = 320 * 1024;
    }
    else
    {
        rttTier = 'low-latency';
        adaptiveGap = RANGE_GAP_ALIGNMENT_BYTES;
        adaptiveMaxBytes = 192 * 1024;
    }
    const maxSlices = Math.max(1, Math.floor(options.maxSlices ?? 8));
    const hasExplicitGap = options.maxGapBytes !== undefined && Number.isFinite(options.maxGapBytes);
    const adaptive = options.adaptive !== false && !hasExplicitGap;
    const maxGapBytes = hasExplicitGap
        ? Math.max(0, Math.floor(options.maxGapBytes as number))
        : (adaptive ? adaptiveGap : RANGE_GAP_STATIC_DEFAULT_BYTES);
    const fallbackMaxBytes = adaptive ? adaptiveMaxBytes : RANGE_GAP_STATIC_MAX_BYTES;
    const maxBytes = Math.max(1, Math.floor(Number.isFinite(options.maxBytes) ? (options.maxBytes as number) : fallbackMaxBytes));
    const mode: RangeGapPlannerMode = adaptive && rttTier === 'low-latency' ? 'h2-parallel' : 'merge';

    return { mode, rttTier, adaptive, maxGapBytes, maxSlices, maxBytes, rttMs };
}
