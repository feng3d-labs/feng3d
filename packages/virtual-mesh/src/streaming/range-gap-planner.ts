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

/** 世界级规划输出：一个（可合并多 slice 的）Range span。 */
export interface WorldSliceSpan
{
    readonly assetId: string;
    readonly sliceIndexes: readonly number[];
    readonly rangeStart: number;
    readonly rangeEnd: number;
    readonly byteLength: number;
    /** 合并 span 中未被请求 slice 的间隙字节（对齐填充 + 桥接间隙） */
    readonly gapBytes: number;
    readonly merged: boolean;
    /** 该 span 内请求页（去重合并后，按首次请求顺序） */
    readonly pageIds: readonly number[];
    /** 全局优先级（最小 requestRank；越小越先执行） */
    readonly priority: number;
}

export interface WorldSpanPlanOptions extends RangeGapPolicyOptions
{
    /** 按资产解析策略（缺省用 options 解析同一策略）；世界流式可传每资产 sliceSource 当前策略 */
    readonly policyForAsset?: (assetId: string) => RangeGapPolicy;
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
    const spans: WorldSliceSpan[] = [];
    let mergedSpans = 0;
    let mergedSlices = 0;
    let gapBytesTotal = 0;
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
            let priority = Number.POSITIVE_INFINITY;
            let requestedBytes = 0;

            for (const sliceIndex of span.sliceIndexes)
            {
                const item = rangeBySlice.get(sliceIndex)!;

                requestedBytes += item.range.byteLength;
                if (item.priority < priority) priority = item.priority;
                for (const pageId of item.pageIds)
                {
                    if (pageSeen.has(pageId)) continue;
                    pageSeen.add(pageId);
                    pageIds.push(pageId);
                }
            }
            const gapBytes = Math.max(0, span.byteLength - requestedBytes);

            gapBytesTotal += gapBytes;
            if (span.sliceIndexes.length > 1)
            {
                mergedSpans++;
                mergedSlices += span.sliceIndexes.length;
            }
            spans.push({
                assetId,
                sliceIndexes: span.sliceIndexes,
                rangeStart: span.rangeStart,
                rangeEnd: span.rangeEnd,
                byteLength: span.byteLength,
                gapBytes,
                merged: span.sliceIndexes.length > 1,
                pageIds,
                priority: Number.isFinite(priority) ? priority : 0,
            });
        }
    }
    spans.sort((a, b) => a.priority - b.priority || a.byteLength - b.byteLength || a.rangeStart - b.rangeStart);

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
    };
}
