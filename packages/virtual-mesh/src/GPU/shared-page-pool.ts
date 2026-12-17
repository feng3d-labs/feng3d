/**
 * 跨资产共享页池（#1059 Phase B）：统一 4 KB 块 arena 上管理多资产/多实例页驻留、LRU 淘汰、
 * 页引用计数（多实例共享同一物理驻留页）与回收。
 *
 * 与 Phase A `StreamingPagePool`（单资产固定 `slotBytes` 预分配槽位）的差异：
 * - 预算按**实际页字节数**（解码载荷 + 实际解包渲染数据）向上取整到 4 KB 块分配，空闲块回收并合并；
 *   多资产共享同一预算池，不再按每资产最坏页尺寸预分配；
 * - 页键为 `assetId#pageId`；多实例/多根通过 `acquire`/`releaseOwner` 引用计数共享同一驻留页（跨资产多实例
 *   不重复占显存、不重复请求）；根页可 pinned；
 * - 自动淘汰（LRU：lastTouchFrame 最小 → installSeq 最小 → key 字典序）跳过 pinned/被引用/受保护页；
 * - 不依赖 GPU API（上传/淘汰经回调注入，测试/基准可直接用真实页尺寸驱动）；统一 GPU 缓冲区的 4 KB
 *   偏移装配（共享 vertexPos/vertexNormal/indices/payload arena 跨 runtime）留 Phase C，本模块提供分配器/
 *   回收/统计与确定性验证。
 */
import {
    createSharedPageArena,
    type SharedPageArena,
    type SharedPageArenaStats,
} from './shared-page-arena';

export interface SharedPageKey
{
    readonly assetId: string;
    readonly pageId: number;
}

/** 页键编码（`assetId#pageId`；VWP1 资产 id 字符集不含 `#`）。 */
export function encodeSharedPageKey(assetId: string, pageId: number): string
{
    return `${assetId}#${pageId}`;
}

export interface SharedPagePoolOptions
{
    /** 显存预算（MB；缺省用 memoryBudgetBytes 或 8 MiB） */
    readonly memoryBudgetMB?: number;
    /** 显存预算（字节；优先于 memoryBudgetMB） */
    readonly memoryBudgetBytes?: number;
    /** 块大小（字节；默认 4096） */
    readonly blockBytes?: number;
    /** 单页解码载荷上限（默认 16384，与 VGC1 maxPageBytes 一致） */
    readonly maxPageBytes?: number;
    /** 常驻不可淘汰页 */
    readonly pinnedPages?: readonly SharedPageKey[];
    /** 页尺寸估算回调（planAndEvict 用；未提供时用 demand.byteSize 或 maxPageBytes） */
    readonly estimatePageBytes?: (assetId: string, pageId: number) => number;
    readonly onUpload?: (event: SharedPageUploadEvent) => void;
    readonly onEvict?: (event: SharedPageEvictEvent) => void;
}

export interface SharedPagePoolDemand
{
    readonly assetId: string;
    readonly pageId: number;
    /** 预估页总字节（载荷 + 渲染）；缺省使用 estimatePageBytes 或 maxPageBytes */
    readonly byteSize?: number;
}

export interface SharedPageUploadEvent
{
    readonly key: string;
    readonly assetId: string;
    readonly pageId: number;
    readonly blockStart: number;
    readonly blockCount: number;
    readonly byteOffset: number;
    readonly byteLength: number;
    readonly payloadBytes: number;
    readonly renderBytes: number;
    readonly byteSize: number;
    readonly lodLevel: number;
    readonly clusterStart: number;
    readonly clusterCount: number;
    readonly frame: number;
}

export type SharedPageEvictReason = 'lru' | 'budget' | 'manual' | 'reset';

export interface SharedPageEvictEvent
{
    readonly key: string;
    readonly assetId: string;
    readonly pageId: number;
    readonly blockStart: number;
    readonly blockCount: number;
    readonly reason: SharedPageEvictReason;
    readonly frame: number;
}

export interface SharedPageInstallInfo
{
    readonly frame: number;
    readonly lodLevel?: number;
    readonly clusterStart?: number;
    readonly clusterCount?: number;
    readonly payloadBytes?: number;
    readonly renderBytes?: number;
    /** 页总字节（缺省 = payloadBytes + renderBytes） */
    readonly byteSize?: number;
    readonly pinned?: boolean;
    readonly protectedKeys?: ReadonlySet<string>;
}

export interface SharedPageInstallResult
{
    readonly ok: boolean;
    readonly key: string;
    readonly blockStart: number;
    readonly blockCount: number;
    readonly evicted: readonly string[];
    readonly reused: boolean;
    readonly reason?: string;
}

export interface SharedFeedbackApplyResult
{
    readonly assetId: string;
    readonly frame: number;
    readonly touched: readonly number[];
    readonly hits: number;
    readonly misses: number;
    readonly missingPages: readonly number[];
    readonly touchedResident: readonly number[];
}

export interface SharedResidencyPlanResult
{
    readonly requests: readonly { readonly key: string; readonly assetId: string; readonly pageId: number; readonly byteSize: number }[];
    readonly evictions: readonly string[];
    readonly deferred: number;
}

export interface SharedPagePoolAssetStats
{
    readonly residentPages: number;
    readonly peakResidentPages: number;
    readonly installedPages: number;
    readonly evictions: number;
    readonly hits: number;
    readonly misses: number;
    readonly payloadBytes: number;
    readonly renderBytes: number;
    readonly referencedPages: number;
}

export interface SharedPagePoolStats
{
    readonly arena: SharedPageArenaStats;
    readonly budgetBytes: number;
    readonly blockBytes: number;
    readonly totalBlocks: number;
    readonly usedBlocks: number;
    readonly freeBlocks: number;
    readonly usedBytes: number;
    readonly residentPages: number;
    readonly pinnedPages: number;
    readonly referencedPages: number;
    readonly peakResidentPages: number;
    readonly peakUsedBlocks: number;
    readonly installs: number;
    readonly uploads: number;
    readonly uploadBytes: number;
    readonly payloadBytesResident: number;
    readonly renderBytesResident: number;
    readonly evictions: number;
    readonly evictionReasons: Readonly<Record<SharedPageEvictReason, number>>;
    readonly evictedBytes: number;
    readonly hits: number;
    readonly misses: number;
    readonly hitRate: number;
    readonly touches: number;
    readonly touchEvents: number;
    readonly oversizeRejects: number;
    readonly budgetExhausted: number;
    readonly deferred: number;
    readonly sharedPageHits: number;
    readonly perAsset: Readonly<Record<string, SharedPagePoolAssetStats>>;
}

export interface SharedPagePool
{
    readonly blockBytes: number;
    readonly budgetBytes: number;
    readonly totalBlocks: number;
    readonly arena: SharedPageArena;
    readonly isResident: (assetId: string, pageId: number) => boolean;
    readonly isReferenced: (assetId: string, pageId: number) => boolean;
    readonly refCount: (assetId: string, pageId: number) => number;
    readonly getBlockRange: (assetId: string, pageId: number) => { readonly blockStart: number; readonly blockCount: number; readonly byteOffset: number; readonly byteLength: number } | null;
    readonly residentKeys: () => string[];
    readonly residentPagesOf: (assetId: string) => number[];
    readonly acquire: (assetId: string, pageId: number, ownerId: string) => number;
    readonly acquirePages: (ownerId: string, pages: readonly SharedPageKey[]) => number;
    readonly releaseOwner: (ownerId: string) => string[];
    readonly applyFeedback: (assetId: string, touchedPages: readonly number[], frame: number) => SharedFeedbackApplyResult;
    readonly touch: (assetId: string, pageId: number, frame: number) => boolean;
    readonly planAndEvict: (demand: readonly SharedPagePoolDemand[], frame: number, protectedKeys?: ReadonlySet<string>) => SharedResidencyPlanResult;
    readonly installPage: (assetId: string, pageId: number, payload: Uint8Array, info: SharedPageInstallInfo) => SharedPageInstallResult;
    readonly evictPage: (assetId: string, pageId: number, reason?: SharedPageEvictReason, frame?: number) => boolean;
    readonly evictLRU: (count: number, protectedKeys?: ReadonlySet<string>, frame?: number) => string[];
    readonly stats: () => SharedPagePoolStats;
    readonly reset: () => void;
}

interface ResidentEntry
{
    readonly key: string;
    readonly assetId: string;
    readonly pageId: number;
    readonly blockStart: number;
    readonly blockCount: number;
    readonly byteSize: number;
    readonly payloadBytes: number;
    readonly renderBytes: number;
    readonly lodLevel: number;
    readonly clusterStart: number;
    readonly clusterCount: number;
    readonly installSeq: number;
    readonly pinned: boolean;
    lastTouchFrame: number;
    touchCount: number;
}

interface AssetCounters
{
    resident: number;
    peakResident: number;
    installs: number;
    evictions: number;
    hits: number;
    misses: number;
    payloadBytes: number;
    renderBytes: number;
}

export function createSharedPagePool(options: SharedPagePoolOptions = {}): SharedPagePool
{
    const blockBytes = Math.floor(options.blockBytes ?? 4096);
    const maxPageBytes = options.maxPageBytes ?? 16384;
    const budgetBytes = options.memoryBudgetBytes !== undefined
        ? Math.floor(options.memoryBudgetBytes)
        : Math.floor((options.memoryBudgetMB ?? 8) * 1024 * 1024);

    if (!Number.isFinite(budgetBytes) || budgetBytes <= 0)
    {
        throw new Error(`共享页池预算非法：${budgetBytes}`);
    }
    const arena = createSharedPageArena({ memoryBudgetBytes: budgetBytes, blockBytes });
    const pinnedSet = new Set<string>();

    for (const key of options.pinnedPages ?? [])
    {
        if (isValidPageId(key.pageId)) pinnedSet.add(encodeSharedPageKey(key.assetId, key.pageId));
    }
    const resident = new Map<string, ResidentEntry>();
    const owners = new Map<string, Set<string>>();
    const refCounts = new Map<string, number>();
    const assetCounters = new Map<string, AssetCounters>();
    let installSeq = 0;
    let peakResidentPages = 0;
    let installs = 0;
    let uploads = 0;
    let uploadBytes = 0;
    let payloadBytesResident = 0;
    let renderBytesResident = 0;
    let evictions = 0;
    let evictedBytes = 0;
    let hits = 0;
    let misses = 0;
    let touches = 0;
    let touchEvents = 0;
    let oversizeRejects = 0;
    let budgetExhausted = 0;
    let deferred = 0;
    let sharedPageHits = 0;
    const evictionReasons: Record<SharedPageEvictReason, number> = { lru: 0, budget: 0, manual: 0, reset: 0 };

    function isValidPageId(pageId: number): boolean
    {
        return Number.isInteger(pageId) && pageId >= 0;
    }

    function countersOf(assetId: string): AssetCounters
    {
        let c = assetCounters.get(assetId);

        if (!c)
        {
            c = { resident: 0, peakResident: 0, installs: 0, evictions: 0, hits: 0, misses: 0, payloadBytes: 0, renderBytes: 0 };
            assetCounters.set(assetId, c);
        }

        return c;
    }

    function isReferencedKey(key: string): boolean
    {
        return (refCounts.get(key) ?? 0) > 0;
    }

    function pickLruVictim(protectedKeys?: ReadonlySet<string>): ResidentEntry | null
    {
        let best: ResidentEntry | null = null;

        for (const entry of resident.values())
        {
            if (entry.pinned || pinnedSet.has(entry.key)) continue;
            if (isReferencedKey(entry.key)) continue;
            if (protectedKeys?.has(entry.key)) continue;
            if (!best
                || entry.lastTouchFrame < best.lastTouchFrame
                || (entry.lastTouchFrame === best.lastTouchFrame && entry.installSeq < best.installSeq)
                || (entry.lastTouchFrame === best.lastTouchFrame && entry.installSeq === best.installSeq && entry.key < best.key))
            {
                best = entry;
            }
        }

        return best;
    }

    function doEvict(entry: ResidentEntry, reason: SharedPageEvictReason, frame: number): void
    {
        resident.delete(entry.key);
        arena.free(entry.blockStart, entry.blockCount);
        const c = countersOf(entry.assetId);

        c.resident--;
        c.evictions++;
        c.payloadBytes -= entry.payloadBytes;
        c.renderBytes -= entry.renderBytes;
        evictions++;
        evictedBytes += entry.byteSize;
        payloadBytesResident -= entry.payloadBytes;
        renderBytesResident -= entry.renderBytes;
        evictionReasons[reason]++;
        options.onEvict?.({
            key: entry.key,
            assetId: entry.assetId,
            pageId: entry.pageId,
            blockStart: entry.blockStart,
            blockCount: entry.blockCount,
            reason,
            frame,
        });
    }

    function evictLRUWithReason(count: number, protectedKeys: ReadonlySet<string> | undefined, frame: number, reason: SharedPageEvictReason): string[]
    {
        const evicted: string[] = [];
        const target = Math.max(0, Math.floor(count));

        for (let i = 0; i < target; i++)
        {
            const victim = pickLruVictim(protectedKeys);

            if (!victim) break;
            doEvict(victim, reason, frame);
            evicted.push(victim.key);
        }

        return evicted;
    }

    function acquire(assetId: string, pageId: number, ownerId: string): number
    {
        if (!isValidPageId(pageId)) throw new Error(`共享页池非法页号：${pageId}`);
        const key = encodeSharedPageKey(assetId, pageId);
        let set = owners.get(ownerId);

        if (!set)
        {
            set = new Set<string>();
            owners.set(ownerId, set);
        }
        if (set.has(key)) return refCounts.get(key) ?? 0;
        set.add(key);
        const next = (refCounts.get(key) ?? 0) + 1;

        refCounts.set(key, next);
        if (resident.has(key)) sharedPageHits++;

        return next;
    }

    function acquirePages(ownerId: string, pages: readonly SharedPageKey[]): number
    {
        const before = owners.get(ownerId)?.size ?? 0;

        for (const page of pages) acquire(page.assetId, page.pageId, ownerId);

        return (owners.get(ownerId)?.size ?? 0) - before;
    }

    function releaseOwner(ownerId: string): string[]
    {
        const set = owners.get(ownerId);

        if (!set) return [];
        const released: string[] = [];

        for (const key of set)
        {
            const next = (refCounts.get(key) ?? 0) - 1;

            if (next <= 0)
            {
                refCounts.delete(key);
                released.push(key);
            }
            else refCounts.set(key, next);
        }
        owners.delete(ownerId);

        return released;
    }

    function applyFeedback(assetId: string, touchedPages: readonly number[], frame: number): SharedFeedbackApplyResult
    {
        const seen = new Set<number>();
        const touched: number[] = [];

        for (const page of touchedPages)
        {
            if (!isValidPageId(page) || seen.has(page)) continue;
            seen.add(page);
            touched.push(page);
        }
        const c = countersOf(assetId);
        const missingPages: number[] = [];
        const touchedResident: number[] = [];
        let hitCount = 0;
        let missCount = 0;

        for (const pageId of touched)
        {
            const key = encodeSharedPageKey(assetId, pageId);
            const entry = resident.get(key);

            if (entry)
            {
                hitCount++;
                hits++;
                c.hits++;
                entry.lastTouchFrame = Math.max(entry.lastTouchFrame, frame);
                entry.touchCount++;
                touches++;
                touchedResident.push(pageId);
                if (isReferencedKey(key)) sharedPageHits++;
            }
            else
            {
                missCount++;
                misses++;
                c.misses++;
                missingPages.push(pageId);
            }
        }
        touchEvents++;

        return { assetId, frame, touched, hits: hitCount, misses: missCount, missingPages, touchedResident };
    }

    function touch(assetId: string, pageId: number, frame: number): boolean
    {
        const entry = resident.get(encodeSharedPageKey(assetId, pageId));

        if (!entry) return false;
        entry.lastTouchFrame = Math.max(entry.lastTouchFrame, frame);
        entry.touchCount++;
        touches++;

        return true;
    }

    function estimateBytes(demand: SharedPagePoolDemand): number
    {
        if (demand.byteSize !== undefined && Number.isFinite(demand.byteSize) && demand.byteSize > 0) return Math.ceil(demand.byteSize);
        if (options.estimatePageBytes)
        {
            const estimate = options.estimatePageBytes(demand.assetId, demand.pageId);

            if (Number.isFinite(estimate) && estimate > 0) return Math.ceil(estimate);
        }

        return maxPageBytes;
    }

    function planAndEvict(demand: readonly SharedPagePoolDemand[], frame: number, protectedKeys?: ReadonlySet<string>): SharedResidencyPlanResult
    {
        const seen = new Set<string>();
        const protect = new Set<string>(protectedKeys ?? []);
        const missing: { key: string; assetId: string; pageId: number; byteSize: number }[] = [];

        for (const item of demand)
        {
            if (!isValidPageId(item.pageId)) continue;
            const key = encodeSharedPageKey(item.assetId, item.pageId);

            if (seen.has(key)) continue;
            seen.add(key);
            if (resident.has(key))
            {
                protect.add(key);
                continue;
            }
            missing.push({ key, assetId: item.assetId, pageId: item.pageId, byteSize: estimateBytes(item) });
        }
        const requests: { key: string; assetId: string; pageId: number; byteSize: number }[] = [];
        const evicted: string[] = [];
        let deferredCount = 0;

        for (const item of missing)
        {
            if (item.byteSize > budgetBytes || !arena.blocksFor(item.byteSize))
            {
                deferredCount++;
                continue;
            }
            while (!arena.canAllocate(item.byteSize))
            {
                const victim = pickLruVictim(protect);

                if (!victim)
                {
                    budgetExhausted++;
                    deferredCount++;
                    break;
                }
                doEvict(victim, 'budget', frame);
                evicted.push(victim.key);
            }
            if (arena.canAllocate(item.byteSize)) requests.push(item);
        }
        deferred += deferredCount;

        return { requests, evictions: evicted, deferred: deferredCount };
    }

    function installPage(assetId: string, pageId: number, payload: Uint8Array, info: SharedPageInstallInfo): SharedPageInstallResult
    {
        const key = encodeSharedPageKey(assetId, pageId);

        if (!isValidPageId(pageId) || !assetId)
        {
            return { ok: false, key, blockStart: -1, blockCount: 0, evicted: [], reused: false, reason: 'invalid-page-id' };
        }
        const existing = resident.get(key);

        if (existing)
        {
            existing.lastTouchFrame = Math.max(existing.lastTouchFrame, info.frame);
            existing.touchCount++;
            touches++;

            return { ok: true, key, blockStart: existing.blockStart, blockCount: existing.blockCount, evicted: [], reused: true };
        }
        if (!(payload instanceof Uint8Array) || payload.byteLength === 0)
        {
            return { ok: false, key, blockStart: -1, blockCount: 0, evicted: [], reused: false, reason: 'empty-payload' };
        }
        if (payload.byteLength > maxPageBytes)
        {
            oversizeRejects++;

            return { ok: false, key, blockStart: -1, blockCount: 0, evicted: [], reused: false, reason: 'payload-too-large' };
        }
        const payloadBytes = info.payloadBytes ?? payload.byteLength;
        const renderBytes = Math.max(0, Math.floor(info.renderBytes ?? 0));
        const byteSize = info.byteSize !== undefined ? Math.ceil(info.byteSize) : payloadBytes + renderBytes;

        if (!Number.isFinite(byteSize) || byteSize <= 0 || byteSize > budgetBytes)
        {
            budgetExhausted++;

            return { ok: false, key, blockStart: -1, blockCount: 0, evicted: [], reused: false, reason: 'budget-exhausted' };
        }
        const evicted: string[] = [];
        const pressure = new Set<string>(info.protectedKeys ?? []);

        while (!arena.canAllocate(byteSize))
        {
            const victim = pickLruVictim(pressure);

            if (!victim)
            {
                budgetExhausted++;

                return { ok: false, key, blockStart: -1, blockCount: 0, evicted, reused: false, reason: 'budget-exhausted' };
            }
            doEvict(victim, 'lru', info.frame);
            evicted.push(victim.key);
        }
        const allocation = arena.allocate(byteSize);

        if (!allocation)
        {
            budgetExhausted++;

            return { ok: false, key, blockStart: -1, blockCount: 0, evicted, reused: false, reason: 'budget-exhausted' };
        }
        const entry: ResidentEntry = {
            key,
            assetId,
            pageId,
            blockStart: allocation.blockStart,
            blockCount: allocation.blockCount,
            byteSize,
            payloadBytes,
            renderBytes,
            lodLevel: info.lodLevel ?? 0,
            clusterStart: info.clusterStart ?? 0,
            clusterCount: info.clusterCount ?? 0,
            installSeq: installSeq++,
            pinned: pinnedSet.has(key) || !!info.pinned,
            lastTouchFrame: info.frame,
            touchCount: 1,
        };

        resident.set(key, entry);
        const c = countersOf(assetId);

        c.resident++;
        c.installs++;
        c.payloadBytes += payloadBytes;
        c.renderBytes += renderBytes;
        if (c.resident > c.peakResident) c.peakResident = c.resident;
        installs++;
        uploads++;
        uploadBytes += byteSize;
        payloadBytesResident += payloadBytes;
        renderBytesResident += renderBytes;
        touches++;
        if (resident.size > peakResidentPages) peakResidentPages = resident.size;
        options.onUpload?.({
            key,
            assetId,
            pageId,
            blockStart: allocation.blockStart,
            blockCount: allocation.blockCount,
            byteOffset: allocation.byteOffset,
            byteLength: allocation.byteLength,
            payloadBytes,
            renderBytes,
            byteSize,
            lodLevel: info.lodLevel ?? 0,
            clusterStart: info.clusterStart ?? 0,
            clusterCount: info.clusterCount ?? 0,
            frame: info.frame,
        });

        return { ok: true, key, blockStart: allocation.blockStart, blockCount: allocation.blockCount, evicted, reused: false };
    }

    function evictPage(assetId: string, pageId: number, reason: SharedPageEvictReason = 'manual', frame = 0): boolean
    {
        const key = encodeSharedPageKey(assetId, pageId);
        const entry = resident.get(key);

        if (!entry) return false;
        if ((entry.pinned || pinnedSet.has(key)) && reason !== 'reset') return false;
        doEvict(entry, reason, frame);

        return true;
    }

    function stats(): SharedPagePoolStats
    {
        const arenaStats = arena.stats();
        const pinned = Array.from(resident.values()).filter((e) => e.pinned || pinnedSet.has(e.key)).length;
        let referenced = 0;

        for (const entry of resident.values()) if (isReferencedKey(entry.key)) referenced++;
        const hitTotal = hits + misses;
        const perAsset: Record<string, SharedPagePoolAssetStats> = {};

        for (const [assetId, c] of assetCounters)
        {
            let referencedPages = 0;

            for (const entry of resident.values())
            {
                if (entry.assetId === assetId && isReferencedKey(entry.key)) referencedPages++;
            }
            perAsset[assetId] = {
                residentPages: c.resident,
                peakResidentPages: c.peakResident,
                installedPages: c.installs,
                evictions: c.evictions,
                hits: c.hits,
                misses: c.misses,
                payloadBytes: c.payloadBytes,
                renderBytes: c.renderBytes,
                referencedPages,
            };
        }

        return {
            arena: arenaStats,
            budgetBytes,
            blockBytes,
            totalBlocks: arena.totalBlocks,
            usedBlocks: arenaStats.usedBlocks,
            freeBlocks: arenaStats.freeBlocks,
            usedBytes: arenaStats.usedBytes,
            residentPages: resident.size,
            pinnedPages: pinned,
            referencedPages: referenced,
            peakResidentPages,
            peakUsedBlocks: arenaStats.peakUsedBlocks,
            installs,
            uploads,
            uploadBytes,
            payloadBytesResident,
            renderBytesResident,
            evictions,
            evictionReasons: { ...evictionReasons },
            evictedBytes,
            hits,
            misses,
            hitRate: hitTotal > 0 ? hits / hitTotal : 0,
            touches,
            touchEvents,
            oversizeRejects,
            budgetExhausted,
            deferred,
            sharedPageHits,
            perAsset,
        };
    }

    function reset(): void
    {
        const entries = Array.from(resident.values());

        for (const entry of entries) doEvict(entry, 'reset', 0);
        arena.reset();
        for (const c of assetCounters.values())
        {
            c.resident = 0;
            c.payloadBytes = 0;
            c.renderBytes = 0;
        }
        payloadBytesResident = 0;
        renderBytesResident = 0;
    }

    return {
        blockBytes,
        budgetBytes,
        totalBlocks: arena.totalBlocks,
        arena,
        isResident: (assetId: string, pageId: number) => resident.has(encodeSharedPageKey(assetId, pageId)),
        isReferenced: (assetId: string, pageId: number) => isReferencedKey(encodeSharedPageKey(assetId, pageId)),
        refCount: (assetId: string, pageId: number) => refCounts.get(encodeSharedPageKey(assetId, pageId)) ?? 0,
        getBlockRange: (assetId: string, pageId: number) =>
        {
            const entry = resident.get(encodeSharedPageKey(assetId, pageId));

            if (!entry) return null;

            return {
                blockStart: entry.blockStart,
                blockCount: entry.blockCount,
                byteOffset: entry.blockStart * blockBytes,
                byteLength: entry.blockCount * blockBytes,
            };
        },
        residentKeys: () => Array.from(resident.keys()),
        residentPagesOf: (assetId: string) => Array.from(resident.values()).filter((e) => e.assetId === assetId).map((e) => e.pageId).sort((a, b) => a - b),
        acquire,
        acquirePages,
        releaseOwner,
        applyFeedback,
        touch,
        planAndEvict,
        installPage,
        evictPage,
        evictLRU: (count, protectedKeys, frame = 0) => evictLRUWithReason(count, protectedKeys, frame, 'lru'),
        stats,
        reset,
    };
}
