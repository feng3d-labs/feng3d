/**
 * #1059 Phase E：世界级跨 slice 缺口规划器（纯函数）。
 *
 * - 把一次 `fetchDecodePages` 中的全部缺失页按 (assetId, sliceIndex) 去重、按首次请求顺序设优先级；
 * - 逐资产用 `planSliceSpans` 把相邻/近邻 slice 合并成 span（遵守 RTT 自适应策略 gap/maxSlices/maxBytes）；
 * - 输出按全局优先级排序（min requestRank，其次 span 字节数升序）；跨资产不做单 span 字节合并
 *   （不同资产 VGC1 元数据/Worker 解码槽不同，Worker 内 fetch 需按资产解码）。
 */
import { planSliceSpans, type MergedSliceSpan } from './slice-source';
import {
    resolveRangeGapPolicy,
    type RangeGapPolicy,
    type RangeGapPolicyOptions,
} from './range-gap-policy';

export type {
    RangeGapPolicy,
    RangeGapPolicyOptions,
    RangeGapPlannerMode,
    RangeGapRttTier,
} from './range-gap-policy';
export {
    RANGE_GAP_ALIGNMENT_BYTES,
    RANGE_GAP_RTT_HIGH_MS,
    RANGE_GAP_RTT_MEDIUM_MS,
    RANGE_GAP_STATIC_DEFAULT_BYTES,
    RANGE_GAP_STATIC_MAX_BYTES,
    resolveRangeGapPolicy,
} from './range-gap-policy';

/** 世界级缺口规划输入：单个待取 slice 的世界绝对范围与请求页顺序。 */
export interface WorldSliceRequestItem
{
    readonly assetId: string;
    readonly sliceIndex: number;
    readonly range: { readonly start: number; readonly endInclusive: number; readonly byteLength: number };
    /** 该 slice 在本次批次请求的页（用于 span 结果回填与页计数） */
    readonly pageIds?: readonly number[];
    /** 首次请求顺序（越小越优先；缺省按 items 下标） */
    readonly requestRank?: number;
}

/** 世界级 span 中单个资产的一段 slice 映射（跨资产合并后按此切分字节并路由到各资产解码）。 */
export interface WorldSliceSpanSegment
{
    readonly assetId: string;
    readonly sliceIndex: number;
    readonly rangeStart: number;
    readonly rangeEnd: number;
    readonly byteLength: number;
    readonly pageIds: readonly number[];
}

/** 世界级规划输出：一个（可合并多 slice / 跨资产相邻 slice 的）Range span。 */
export interface WorldSliceSpan
{
    /** 单资产 span 为该资产；跨资产合并 span 为首个分段资产（完整分组见 assetIds/segments） */
    readonly assetId: string;
    /** 涉及的资产 id 列表（去重，按 span 内字节顺序）；单资产 span 长度为 1 */
    readonly assetIds: readonly string[];
    readonly sliceIndexes: readonly number[];
    readonly rangeStart: number;
    readonly rangeEnd: number;
    readonly byteLength: number;
    /** 合并 span 中未被请求 slice 的间隙字节（对齐填充 + 桥接间隙） */
    readonly gapBytes: number;
    readonly merged: boolean;
    /** 是否跨资产合并（segments 中 assetId 数 > 1） */
    readonly crossAsset: boolean;
    /** 按字节顺序的 slice 分段（含所属资产与请求页） */
    readonly segments: readonly WorldSliceSpanSegment[];
    /** 该 span 内请求页（去重合并后，按首次请求顺序） */
    readonly pageIds: readonly number[];
    /** 全局优先级（最小 requestRank；越小越先执行） */
    readonly priority: number;
    /** #1059 Phase F-A：本次跨资产合并因桥接引导前缀而额外接受的间隔字节（仅在 >0 时出现） */
    readonly bridgeGapBytes?: number;
}

/** #1059 Phase F-A：跨资产间隔桥接决策输入（gap 为两资产 span 之间的未请求字节区间）。 */
export interface CrossAssetGapBridgeInfo
{
    readonly fromAssetId: string;
    readonly toAssetId: string;
    /** 间隔起始世界字节偏移（前一段 rangeEnd + 1） */
    readonly gapStart: number;
    /** 间隔结束世界字节偏移（后一段 rangeStart - 1） */
    readonly gapEnd: number;
    readonly gapBytes: number;
    /** 当前采用的跨资产最大间隔（两资产策略 maxGapBytes 较小值或显式 crossAssetMaxGapBytes） */
    readonly maxGapBytes: number;
}

export interface WorldSpanPlanOptions extends RangeGapPolicyOptions
{
    /** 按资产解析策略（缺省用 options 解析同一策略）；世界流式可传每资产 sliceSource 当前策略 */
    readonly policyForAsset?: (assetId: string) => RangeGapPolicy;
    /**
     * 跨资产合并：把不同资产在字节上相邻/近邻的 slice span 合并为一次 Range（分资产段解码）。
     * 默认 false（保持旧「跨资产独立 span」语义）；世界流式运行时默认开启。
     */
    readonly crossAssetMerge?: boolean;
    /** 跨资产合并允许的最大间隙字节（缺省取相邻两资产当前策略 maxGapBytes 的较小值） */
    readonly crossAssetMaxGapBytes?: number;
    /** 跨资产合并 span 的最大 slice 数（缺省用默认策略 maxSlices） */
    readonly crossAssetMaxSlices?: number;
    /** 跨资产合并 span 的最大字节数（缺省用默认策略 maxBytes） */
    readonly crossAssetMaxBytes?: number;
    /**
     * #1059 Phase F-A：跨资产间隔桥接（返回可额外接受的间隔字节，如已缓存的下一资产引导前缀长度）。
     * 仅在 gap > maxGapBytes 时改变合并决策；实际额外间隔计入 `bridgeGapBytes`/`crossAssetBridgedGapBytes`；
     * 未提供或返回非正数时行为与旧规划完全一致。
     */
    readonly crossAssetGapBridge?: (info: CrossAssetGapBridgeInfo) => number;
}

export interface WorldSliceSpanPlan
{
    readonly spans: readonly WorldSliceSpan[];
    readonly policy: RangeGapPolicy;
    /** 输入中重复的 (assetId, sliceIndex) 数（去重） */
    readonly dedupedSlices: number;
    /** 输入中重复 pageId 数（同资产内去重） */
    readonly dedupedPages: number;
    readonly requestedSlices: number;
    readonly requestedPages: number;
    readonly mergedSpans: number;
    readonly mergedSlices: number;
    readonly gapBytes: number;
    /** 跨资产合并 span 数（计入 mergedSpans） */
    readonly crossAssetSpans: number;
    /** 跨资产合并 span 覆盖的 slice 数（计入 mergedSlices） */
    readonly crossAssetSlices: number;
    /** #1059 Phase F-A：经引导前缀桥接达成的跨资产合并 span 数（计入 crossAssetSpans） */
    readonly crossAssetBridgedSpans: number;
    /** #1059 Phase F-A：桥接跨资产合并额外接受的间隔字节合计（实际 Range 中已包含） */
    readonly crossAssetBridgedGapBytes: number;
}

interface NormalizedSliceItem
{
    assetId: string;
    sliceIndex: number;
    range: { start: number; endInclusive: number; byteLength: number };
    pageIds: number[];
    pageSeen: Set<number>;
    priority: number;
}

/**
 * 世界级跨 slice 缺口规划（纯函数）：
 * 1. 按 (assetId, sliceIndex) 去重并合并页集合（同资产内重复页去重计数）；
 * 2. 按资产分组，用 `planSliceSpans` 把相邻/近邻 slice 合并成 span（遵守策略 gap/maxSlices/maxBytes）；
 * 3. 计算每个 span 的请求页与间隙字节，并按全局优先级排序（min requestRank，其次字节数升序）。
 */
export function planWorldSliceSpans(
    items: readonly WorldSliceRequestItem[],
    options: WorldSpanPlanOptions = {},
): WorldSliceSpanPlan
{
    const defaultPolicy = resolveRangeGapPolicy(options);
    const dedup = new Map<string, NormalizedSliceItem>();
    const assetOrder: string[] = [];
    const assetGroups = new Map<string, NormalizedSliceItem[]>();
    let inputPages = 0;
    let uniquePages = 0;
    let dedupedSlices = 0;

    for (let i = 0; i < items.length; i++)
    {
        const item = items[i];
        if (!item || !Number.isInteger(item.sliceIndex) || item.sliceIndex < 0) continue;
        const key = `${item.assetId}:${item.sliceIndex}`;
        const rank = Number.isFinite(item.requestRank) ? Math.max(0, Math.floor(item.requestRank as number)) : i;
        const pages = item.pageIds ?? [];
        let entry = dedup.get(key);

        if (!entry)
        {
            entry = {
                assetId: item.assetId,
                sliceIndex: item.sliceIndex,
                range: { start: item.range.start, endInclusive: item.range.endInclusive, byteLength: item.range.byteLength },
                pageIds: [],
                pageSeen: new Set<number>(),
                priority: rank,
            };
            dedup.set(key, entry);
            if (!assetGroups.has(item.assetId))
            {
                assetGroups.set(item.assetId, []);
                assetOrder.push(item.assetId);
            }
            assetGroups.get(item.assetId)!.push(entry);
        }
        else
        {
            dedupedSlices++;
            if (rank < entry.priority) entry.priority = rank;
        }
        for (const pageId of pages)
        {
            inputPages++;
            if (entry.pageSeen.has(pageId)) continue;
            entry.pageSeen.add(pageId);
            entry.pageIds.push(pageId);
            uniquePages++;
        }
    }
    interface UnitSpan
    {
        span: WorldSliceSpan;
        policy: RangeGapPolicy;
        requestedBytes: number;
    }
    const units: UnitSpan[] = [];
    let firstPolicy: RangeGapPolicy | null = null;

    for (const assetId of assetOrder)
    {
        const group = assetGroups.get(assetId)!;
        const policy = options.policyForAsset ? options.policyForAsset(assetId) : defaultPolicy;

        if (!firstPolicy) firstPolicy = policy;
        const rangeBySlice = new Map<number, NormalizedSliceItem>();

        for (const item of group) rangeBySlice.set(item.sliceIndex, item);
        const sortedItems = group.slice().sort((a, b) => a.range.start - b.range.start || a.sliceIndex - b.sliceIndex);
        const merged: MergedSliceSpan[] = planSliceSpans(sortedItems.map((s) => s.sliceIndex), (sliceIndex) =>
        {
            const r = rangeBySlice.get(sliceIndex)!.range;

            return { start: r.start, endInclusive: r.endInclusive, byteLength: r.byteLength };
        }, {
            maxGapBytes: policy.maxGapBytes,
            maxSlices: policy.maxSlices,
            maxBytes: policy.maxBytes,
        });

        for (const span of merged)
        {
            const pageIds: number[] = [];
            const pageSeen = new Set<number>();
            const segments: WorldSliceSpanSegment[] = [];
            let priority = Number.POSITIVE_INFINITY;
            let requestedBytes = 0;

            for (const sliceIndex of span.sliceIndexes)
            {
                const item = rangeBySlice.get(sliceIndex)!;

                requestedBytes += item.range.byteLength;
                if (item.priority < priority) priority = item.priority;
                const segPageIds: number[] = [];

                for (const pageId of item.pageIds)
                {
                    segPageIds.push(pageId);
                    if (pageSeen.has(pageId)) continue;
                    pageSeen.add(pageId);
                    pageIds.push(pageId);
                }
                segments.push({
                    assetId,
                    sliceIndex,
                    rangeStart: item.range.start,
                    rangeEnd: item.range.endInclusive,
                    byteLength: item.range.byteLength,
                    pageIds: segPageIds,
                });
            }
            const gapBytes = Math.max(0, span.byteLength - requestedBytes);

            units.push({
                policy,
                requestedBytes,
                span: {
                    assetId,
                    assetIds: [assetId],
                    sliceIndexes: span.sliceIndexes.slice(),
                    rangeStart: span.rangeStart,
                    rangeEnd: span.rangeEnd,
                    byteLength: span.byteLength,
                    gapBytes,
                    merged: span.sliceIndexes.length > 1,
                    crossAsset: false,
                    segments,
                    pageIds,
                    priority: Number.isFinite(priority) ? priority : 0,
                },
            });
        }
    }

    let finalUnits = units;

    // 跨资产合并：把字节相邻/近邻的不同资产 span 合并为一次 Range（执行侧按 segments 切分并路由到各资产解码）
    if (options.crossAssetMerge)
    {
        const sorted = units.slice().sort((a, b) => a.span.rangeStart - b.span.rangeStart || a.span.rangeEnd - b.span.rangeEnd);
        const mergedUnits: UnitSpan[] = [];
        let cur: UnitSpan | null = null;

        for (const unit of sorted)
        {
            if (!cur)
            {
                cur = unit;
                continue;
            }
            const curSpan = cur.span;
            const nextSpan = unit.span;
            const gap = nextSpan.rangeStart - curSpan.rangeEnd - 1;
            const maxGap = options.crossAssetMaxGapBytes ?? Math.min(cur.policy.maxGapBytes, unit.policy.maxGapBytes);
            const maxSlices = options.crossAssetMaxSlices ?? defaultPolicy.maxSlices;
            const maxBytes = options.crossAssetMaxBytes ?? defaultPolicy.maxBytes;
            const nextSlices = nextSpan.segments.length;
            const curSlices = curSpan.segments.length;
            let bridgeExtra = 0;
            const crossAssetCandidate = gap >= 0 && !curSpan.assetIds.includes(nextSpan.assetId);

            if (crossAssetCandidate && gap > maxGap && options.crossAssetGapBridge)
            {
                const raw = options.crossAssetGapBridge({
                    fromAssetId: curSpan.assetId,
                    toAssetId: nextSpan.assetId,
                    gapStart: curSpan.rangeEnd + 1,
                    gapEnd: nextSpan.rangeStart - 1,
                    gapBytes: gap,
                    maxGapBytes: maxGap,
                });

                if (Number.isFinite(raw) && raw > 0) bridgeExtra = Math.floor(raw);
            }
            const bridgeUsed = bridgeExtra > 0 && gap > maxGap;
            const canMerge = crossAssetCandidate
                && gap <= maxGap + bridgeExtra
                && curSlices + nextSlices <= maxSlices
                && nextSpan.rangeEnd - curSpan.rangeStart + 1 <= maxBytes;

            if (!canMerge)
            {
                mergedUnits.push(cur);
                cur = unit;
                continue;
            }
            const segments = [...curSpan.segments, ...nextSpan.segments];
            const assetIds = [...curSpan.assetIds, ...nextSpan.assetIds.filter((id) => !curSpan.assetIds.includes(id))];
            const sliceIndexes = [...curSpan.sliceIndexes, ...nextSpan.sliceIndexes];
            const pageIds = [...curSpan.pageIds];
            const seen = new Set(pageIds);
            const bridgeGapBytes = (curSpan.bridgeGapBytes ?? 0) + (bridgeUsed ? gap : 0);

            for (const p of nextSpan.pageIds)
            {
                if (seen.has(p)) continue;
                seen.add(p);
                pageIds.push(p);
            }
            const rangeEnd = nextSpan.rangeEnd;
            const byteLength = rangeEnd - curSpan.rangeStart + 1;
            const requestedBytes = cur.requestedBytes + unit.requestedBytes;

            cur = {
                policy: unit.policy,
                requestedBytes,
                span: {
                    assetId: curSpan.assetId,
                    assetIds,
                    sliceIndexes,
                    rangeStart: curSpan.rangeStart,
                    rangeEnd,
                    byteLength,
                    gapBytes: Math.max(0, byteLength - requestedBytes),
                    merged: segments.length > 1,
                    crossAsset: assetIds.length > 1,
                    segments,
                    pageIds,
                    priority: Math.min(curSpan.priority, nextSpan.priority),
                    ...(bridgeGapBytes > 0 ? { bridgeGapBytes } : {}),
                },
            };
        }
        if (cur) mergedUnits.push(cur);
        finalUnits = mergedUnits;
    }

    finalUnits.sort((a, b) => a.span.priority - b.span.priority || a.span.byteLength - b.span.byteLength || a.span.rangeStart - b.span.rangeStart);

    const spans: WorldSliceSpan[] = [];
    let mergedSpans = 0;
    let mergedSlices = 0;
    let gapBytesTotal = 0;
    let crossAssetSpans = 0;
    let crossAssetSlices = 0;
    let crossAssetBridgedSpans = 0;
    let crossAssetBridgedGapBytes = 0;

    for (const unit of finalUnits)
    {
        const span = unit.span;

        spans.push(span);
        gapBytesTotal += span.gapBytes;
        if (span.sliceIndexes.length > 1)
        {
            mergedSpans++;
            mergedSlices += span.sliceIndexes.length;
        }
        if (span.crossAsset)
        {
            crossAssetSpans++;
            crossAssetSlices += span.sliceIndexes.length;
            if (span.bridgeGapBytes && span.bridgeGapBytes > 0)
            {
                crossAssetBridgedSpans++;
                crossAssetBridgedGapBytes += span.bridgeGapBytes;
            }
        }
    }

    return {
        spans,
        policy: firstPolicy ?? defaultPolicy,
        dedupedSlices,
        dedupedPages: inputPages - uniquePages,
        requestedSlices: dedup.size,
        requestedPages: uniquePages,
        mergedSpans,
        mergedSlices,
        gapBytes: gapBytesTotal,
        crossAssetSpans,
        crossAssetSlices,
        crossAssetBridgedSpans,
        crossAssetBridgedGapBytes,
    };
}
