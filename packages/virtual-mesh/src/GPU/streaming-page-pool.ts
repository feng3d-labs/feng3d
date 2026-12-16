/**
 * 流式 GPU 页池控制器（#1059，Phase A）：页粒度槽位、预算配置、驻留/淘汰（LRU）与反馈驱动。
 *
 * 与 M1 全量页池（`page-pool.ts` 的 `buildGeometryBuffers`）不同，本页池是**有界槽位**：
 * - 每个驻留页占 1 个 slot（`slotBytes` = 页解码载荷上限 + 该页最坏解包顶点/索引/簇结构体字节，
 *   由调用方按资产元数据计算）；容量 `capacitySlots = floor(memoryBudgetMB * 1 MiB / slotBytes)`；
 * - 根页（`pinnedPages`）常驻不可淘汰；预算必须至少容纳根页，否则构造即抛明确错误；
 * - `applyFeedback` 消费 GPU feedback ring 回读的 touched 页集合：驻留 → 命中并刷新 LRU 时间戳；
 *   未驻留 → 记为 miss（由上层发起 Range/Worker 请求）；
 * - `planAndEvict` 按需求页与预算挑出 LRU 淘汰对象；`installPage` 写入载荷（回调 onUpload 做 GPU
 *   写入/解包），`evictPage` 释放槽位（回调 onEvict 清理集群 geom 引用）；
 * - 本文件不依赖 GPU API（上传/回收通过回调注入），可在 Node 单测做确定性验证；运行时注入真实
 *   GPU 写入实现（`device.queue.writeBuffer`）。
 */
export interface StreamingPagePoolOptions
{
    /** 显存预算（MB；按 slotBytes 取整为槽位数） */
    readonly memoryBudgetMB?: number;
    /** 单槽预算字节（页载荷 + 最坏解包渲染数据） */
    readonly slotBytes: number;
    /** 单页载荷字节上限（默认 16384，与 VGC1 maxPageBytes 一致） */
    readonly maxPageBytes?: number;
    /** 常驻不可淘汰页（根页 pageId） */
    readonly pinnedPages?: readonly number[];
    /** 载荷写入回调（运行时：上传 GPU 页池 arena + 解包渲染数据；测试：记录调用） */
    readonly onUpload?: (event: PageUploadEvent) => void;
    /** 淘汰回调（运行时：把该页簇 geom 指回哑页 arena） */
    readonly onEvict?: (event: PageEvictEvent) => void;
}

export interface PageUploadEvent
{
    readonly pageId: number;
    readonly slot: number;
    readonly payload: Uint8Array;
    readonly byteSize: number;
    readonly lodLevel: number;
    readonly clusterStart: number;
    readonly clusterCount: number;
    readonly frame: number;
}

export interface PageEvictEvent
{
    readonly pageId: number;
    readonly slot: number;
    readonly reason: PageEvictReason;
    readonly frame: number;
}

export type PageEvictReason = 'lru' | 'budget' | 'manual' | 'reset';

export interface PageInstallInfo
{
    readonly lodLevel: number;
    readonly clusterStart: number;
    readonly clusterCount: number;
    readonly frame: number;
    readonly pinned?: boolean;
    readonly protectedPages?: ReadonlySet<number>;
}

export interface InstallPageResult
{
    readonly ok: boolean;
    readonly slot: number;
    readonly evicted: readonly number[];
    readonly reused: boolean;
    readonly reason?: string;
}

export interface FeedbackApplyResult
{
    readonly frame: number;
    readonly touched: readonly number[];
    readonly hits: number;
    readonly misses: number;
    readonly missingPages: readonly number[];
    readonly touchedResident: readonly number[];
}

export interface ResidencyPlanResult
{
    /** 应发起加载的缺页（保持需求顺序，已按容量截断） */
    readonly requests: readonly number[];
    /** 为腾出槽位被淘汰的页 */
    readonly evictions: readonly number[];
    /** 因容量不足未能纳入本轮的缺页数 */
    readonly deferred: number;
}

export interface StreamingPagePoolStats
{
    readonly budgetBytes: number;
    readonly slotBytes: number;
    readonly capacitySlots: number;
    readonly residentSlots: number;
    readonly pinnedSlots: number;
    readonly freeSlots: number;
    readonly usedBytes: number;
    readonly peakResidentSlots: number;
    readonly installs: number;
    readonly uploads: number;
    readonly uploadBytes: number;
    readonly evictions: number;
    readonly evictionReasons: Readonly<Record<PageEvictReason, number>>;
    readonly evictedBytes: number;
    readonly hits: number;
    readonly misses: number;
    readonly hitRate: number;
    readonly touches: number;
    readonly touchEvents: number;
    readonly oversizeRejects: number;
    readonly budgetExhausted: number;
}

export interface StreamingPagePool
{
    readonly capacitySlots: number;
    readonly budgetBytes: number;
    readonly slotBytes: number;
    readonly isResident: (pageId: number) => boolean;
    readonly getSlot: (pageId: number) => number;
    readonly residentPages: () => number[];
    readonly pinnedPages: () => number[];
    readonly applyFeedback: (touchedPages: readonly number[], frame: number) => FeedbackApplyResult;
    readonly touch: (pageId: number, frame: number) => boolean;
    readonly planAndEvict: (demandPages: readonly number[], frame: number, protectedPages?: ReadonlySet<number>) => ResidencyPlanResult;
    readonly installPage: (pageId: number, payload: Uint8Array, info: PageInstallInfo) => InstallPageResult;
    readonly evictPage: (pageId: number, reason?: PageEvictReason, frame?: number) => boolean;
    readonly evictLRU: (count: number, protectedPages?: ReadonlySet<number>, frame?: number) => number[];
    readonly stats: () => StreamingPagePoolStats;
    readonly reset: () => void;
}

interface ResidentEntry
{
    readonly pageId: number;
    readonly slot: number;
    readonly lodLevel: number;
    readonly clusterStart: number;
    readonly clusterCount: number;
    readonly byteSize: number;
    readonly installFrame: number;
    readonly installSeq: number;
    lastTouchFrame: number;
    touchCount: number;
    readonly pinned: boolean;
}

export function createStreamingPagePool(options: StreamingPagePoolOptions): StreamingPagePool
{
    const slotBytes = Math.floor(options.slotBytes);
    const maxPageBytes = options.maxPageBytes ?? 16384;
    const memoryBudgetMB = options.memoryBudgetMB ?? 8;

    if (!Number.isFinite(slotBytes) || slotBytes <= 0)
    {
        throw new Error(`页池 slotBytes 非法：${options.slotBytes}`);
    }
    if (!Number.isFinite(memoryBudgetMB) || memoryBudgetMB <= 0)
    {
        throw new Error(`页池 memoryBudgetMB 非法：${memoryBudgetMB}`);
    }
    const budgetBytes = Math.floor(memoryBudgetMB * 1024 * 1024);
    const capacitySlots = Math.floor(budgetBytes / slotBytes);
    const pinnedList = Array.from(new Set(options.pinnedPages ?? [])).filter((p) => Number.isInteger(p) && p >= 0).sort((a, b) => a - b);
    const pinnedSet = new Set<number>(pinnedList);

    if (capacitySlots < Math.max(1, pinnedList.length))
    {
        throw new Error(
            `页池预算不足：memoryBudgetMB=${memoryBudgetMB}（${budgetBytes} B）按 slotBytes=${slotBytes} 仅 ${capacitySlots} 槽，`
            + `无法容纳 ${pinnedList.length} 个常驻根页`,
        );
    }
    const resident = new Map<number, ResidentEntry>();
    const freeSlots: number[] = [];

    for (let s = capacitySlots - 1; s >= 0; s--) freeSlots.push(s);
    let installSeq = 0;
    let peakResidentSlots = 0;
    const counts = {
        installs: 0,
        uploads: 0,
        uploadBytes: 0,
        evictions: 0,
        hits: 0,
        misses: 0,
        touches: 0,
        touchEvents: 0,
        oversizeRejects: 0,
        budgetExhausted: 0,
        evictedBytes: 0,
    };
    const evictionReasons: Record<PageEvictReason, number> = { lru: 0, budget: 0, manual: 0, reset: 0 };

    function pickLruVictim(protectedPages?: ReadonlySet<number>): ResidentEntry | null
    {
        let best: ResidentEntry | null = null;

        for (const entry of resident.values())
        {
            if (entry.pinned) continue;
            if (protectedPages?.has(entry.pageId)) continue;
            if (!best)
            {
                best = entry;
                continue;
            }
            if (entry.lastTouchFrame < best.lastTouchFrame
                || (entry.lastTouchFrame === best.lastTouchFrame && entry.installSeq < best.installSeq)
                || (entry.lastTouchFrame === best.lastTouchFrame && entry.installSeq === best.installSeq && entry.pageId > best.pageId))
            {
                best = entry;
            }
        }

        return best;
    }

    function doEvict(entry: ResidentEntry, reason: PageEvictReason, frame: number): void
    {
        resident.delete(entry.pageId);
        freeSlots.push(entry.slot);
        counts.evictions++;
        counts.evictedBytes += entry.byteSize;
        evictionReasons[reason]++;
        options.onEvict?.({ pageId: entry.pageId, slot: entry.slot, reason, frame });
    }

    function evictLRU(count: number, protectedPages?: ReadonlySet<number>, frame = 0, reason: PageEvictReason = 'lru'): number[]
    {
        const evicted: number[] = [];
        const target = Math.max(0, Math.floor(count));

        for (let i = 0; i < target; i++)
        {
            const victim = pickLruVictim(protectedPages);

            if (!victim) break;
            doEvict(victim, reason, frame);
            evicted.push(victim.pageId);
        }

        return evicted;
    }

    function applyFeedback(touchedPages: readonly number[], frame: number): FeedbackApplyResult
    {
        const seen = new Set<number>();
        const touched: number[] = [];

        for (let i = 0; i < touchedPages.length; i++)
        {
            const page = touchedPages[i];

            if (!Number.isInteger(page) || page < 0 || seen.has(page)) continue;
            seen.add(page);
            touched.push(page);
        }
        const missingPages: number[] = [];
        const touchedResident: number[] = [];
        let hits = 0;
        let misses = 0;

        for (const page of touched)
        {
            const entry = resident.get(page);

            if (entry)
            {
                hits++;
                counts.hits++;
                entry.lastTouchFrame = Math.max(entry.lastTouchFrame, frame);
                entry.touchCount++;
                counts.touches++;
                touchedResident.push(page);
            }
            else
            {
                misses++;
                counts.misses++;
                missingPages.push(page);
            }
        }
        counts.touchEvents++;

        return { frame, touched, hits, misses, missingPages, touchedResident };
    }

    function touch(pageId: number, frame: number): boolean
    {
        const entry = resident.get(pageId);

        if (!entry) return false;
        entry.lastTouchFrame = Math.max(entry.lastTouchFrame, frame);
        entry.touchCount++;
        counts.touches++;

        return true;
    }

    function planAndEvict(demandPages: readonly number[], frame: number, protectedPages?: ReadonlySet<number>): ResidencyPlanResult
    {
        const seen = new Set<number>();
        const missing: number[] = [];

        for (const page of demandPages)
        {
            if (!Number.isInteger(page) || page < 0 || seen.has(page)) continue;
            seen.add(page);
            if (!resident.has(page)) missing.push(page);
        }
        const effectiveMissing = missing.slice(0, capacitySlots);
        const deferred = missing.length - effectiveMissing.length;
        const slotsNeeded = Math.max(0, resident.size + effectiveMissing.length - capacitySlots);
        // 保护本帧需求页中已驻留的页（不被淘汰）
        const protect = new Set<number>(protectedPages ?? []);

        for (const page of seen) if (resident.has(page)) protect.add(page);
        const evictions = slotsNeeded > 0 ? evictLRU(slotsNeeded, protect, frame, 'budget') : [];

        return { requests: effectiveMissing, evictions, deferred };
    }

    function installPage(pageId: number, payload: Uint8Array, info: PageInstallInfo): InstallPageResult
    {
        if (!Number.isInteger(pageId) || pageId < 0)
        {
            return { ok: false, slot: -1, evicted: [], reused: false, reason: 'invalid-page-id' };
        }
        const existing = resident.get(pageId);

        if (existing)
        {
            existing.lastTouchFrame = Math.max(existing.lastTouchFrame, info.frame);
            existing.touchCount++;
            counts.touches++;

            return { ok: true, slot: existing.slot, evicted: [], reused: true };
        }
        if (!(payload instanceof Uint8Array) || payload.byteLength === 0)
        {
            return { ok: false, slot: -1, evicted: [], reused: false, reason: 'empty-payload' };
        }
        if (payload.byteLength > maxPageBytes)
        {
            counts.oversizeRejects++;

            return { ok: false, slot: -1, evicted: [], reused: false, reason: 'payload-too-large' };
        }
        const evicted: number[] = [];

        while (freeSlots.length === 0)
        {
            const pressure = new Set<number>(info.protectedPages ?? []);

            const victim = pickLruVictim(pressure);

            if (!victim)
            {
                counts.budgetExhausted++;

                return { ok: false, slot: -1, evicted, reused: false, reason: 'budget-exhausted' };
            }
            doEvict(victim, 'lru', info.frame);
            evicted.push(victim.pageId);
        }
        const slot = freeSlots.pop()!;
        const pinned = pinnedSet.has(pageId) || !!info.pinned;
        const entry: ResidentEntry = {
            pageId,
            slot,
            lodLevel: info.lodLevel,
            clusterStart: info.clusterStart,
            clusterCount: info.clusterCount,
            byteSize: payload.byteLength,
            installFrame: info.frame,
            installSeq: installSeq++,
            lastTouchFrame: info.frame,
            touchCount: 1,
            pinned,
        };

        resident.set(pageId, entry);
        counts.installs++;
        counts.uploads++;
        counts.uploadBytes += payload.byteLength;
        counts.touches++;
        if (resident.size > peakResidentSlots) peakResidentSlots = resident.size;
        options.onUpload?.({
            pageId,
            slot,
            payload,
            byteSize: payload.byteLength,
            lodLevel: info.lodLevel,
            clusterStart: info.clusterStart,
            clusterCount: info.clusterCount,
            frame: info.frame,
        });

        return { ok: true, slot, evicted, reused: false };
    }

    function evictPage(pageId: number, reason: PageEvictReason = 'manual', frame = 0): boolean
    {
        const entry = resident.get(pageId);

        if (!entry) return false;
        if (entry.pinned && reason !== 'reset')
        {
            return false;
        }
        doEvict(entry, reason, frame);

        return true;
    }

    function reset(): void
    {
        const entries = Array.from(resident.values());

        for (const entry of entries) doEvict(entry, 'reset', 0);
        freeSlots.length = 0;
        for (let s = capacitySlots - 1; s >= 0; s--) freeSlots.push(s);
    }

    function stats(): StreamingPagePoolStats
    {
        const pinned = Array.from(resident.values()).filter((e) => e.pinned).length;
        const hitTotal = counts.hits + counts.misses;

        return {
            budgetBytes,
            slotBytes,
            capacitySlots,
            residentSlots: resident.size,
            pinnedSlots: pinned,
            freeSlots: freeSlots.length,
            usedBytes: resident.size * slotBytes,
            peakResidentSlots,
            installs: counts.installs,
            uploads: counts.uploads,
            uploadBytes: counts.uploadBytes,
            evictions: counts.evictions,
            evictionReasons: { ...evictionReasons },
            evictedBytes: counts.evictedBytes,
            hits: counts.hits,
            misses: counts.misses,
            hitRate: hitTotal > 0 ? counts.hits / hitTotal : 0,
            touches: counts.touches,
            touchEvents: counts.touchEvents,
            oversizeRejects: counts.oversizeRejects,
            budgetExhausted: counts.budgetExhausted,
        };
    }

    return {
        capacitySlots,
        budgetBytes,
        slotBytes,
        isResident: (pageId: number) => resident.has(pageId),
        getSlot: (pageId: number) => resident.get(pageId)?.slot ?? -1,
        residentPages: () => Array.from(resident.keys()),
        pinnedPages: () => pinnedList.slice(),
        applyFeedback,
        touch,
        planAndEvict,
        installPage,
        evictPage,
        evictLRU: (count, protectedPages, frame = 0) => evictLRU(count, protectedPages, frame, 'lru'),
        stats,
        reset,
    };
}
