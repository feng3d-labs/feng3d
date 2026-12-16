import { describe, expect, it } from 'vitest';
import {
    createStreamingPagePool,
    type PageEvictEvent,
    type PageUploadEvent,
} from '../src/GPU/streaming-page-pool';
import {
    createFeedbackRingMock,
    decodeFeedbackRing,
    encodeFeedbackRing,
} from '../src/streaming/feedback-ring';
import { createDecodedPageCache } from '../src/streaming/page-cache';

function payload(size: number, fill = 1): Uint8Array
{
    return new Uint8Array(size).fill(fill);
}

function info(lodLevel = 0, frame = 1, extra: Record<string, unknown> = {})
{
    return { lodLevel, clusterStart: 0, clusterCount: 1, frame, ...extra };
}

describe('@feng3d/virtual-mesh #1059 GPU 页池（预算/驻留/LRU 淘汰/反馈）', () =>
{
    it('预算与槽位计算 + 参数/预算不足错误', () =>
    {
        const pool = createStreamingPagePool({ memoryBudgetMB: 1, slotBytes: 65536, pinnedPages: [0] });

        expect(pool.budgetBytes).toBe(1048576);
        expect(pool.slotBytes).toBe(65536);
        expect(pool.capacitySlots).toBe(16);
        expect(pool.pinnedPages()).toEqual([0]);
        expect(pool.stats()).toMatchObject({
            capacitySlots: 16,
            residentSlots: 0,
            pinnedSlots: 0,
            freeSlots: 16,
            hits: 0,
            misses: 0,
            hitRate: 0,
        });

        expect(() => createStreamingPagePool({ memoryBudgetMB: 1, slotBytes: 0 })).toThrow(/slotBytes 非法/);
        expect(() => createStreamingPagePool({ memoryBudgetMB: 1, slotBytes: Number.NaN })).toThrow(/slotBytes 非法/);
        expect(() => createStreamingPagePool({ memoryBudgetMB: 0, slotBytes: 1024 })).toThrow(/memoryBudgetMB 非法/);
        expect(() => createStreamingPagePool({ memoryBudgetMB: -1, slotBytes: 1024 })).toThrow(/memoryBudgetMB 非法/);
        // 1 MB 预算 / 1 MB slot = 1 槽，无法容纳 2 个常驻根页
        expect(() => createStreamingPagePool({ memoryBudgetMB: 1, slotBytes: 1024 * 1024, pinnedPages: [0, 1] })).toThrow(/页池预算不足/);
        // 默认预算 8 MB
        expect(createStreamingPagePool({ slotBytes: 1024 * 1024 }).capacitySlots).toBe(8);
        // 非法 pinned 过滤
        const pool2 = createStreamingPagePool({ memoryBudgetMB: 1, slotBytes: 65536, pinnedPages: [1, -1, 1, 0.5, 2] });

        expect(pool2.pinnedPages()).toEqual([1, 2]);
    });

    it('页安装/上传回调/复用/淘汰/复位与统计', () =>
    {
        const uploads: PageUploadEvent[] = [];
        const evicts: PageEvictEvent[] = [];
        const pool = createStreamingPagePool({
            memoryBudgetMB: 1,
            slotBytes: 65536,
            maxPageBytes: 64,
            pinnedPages: [0],
            onUpload: (e) => uploads.push(e),
            onEvict: (e) => evicts.push(e),
        });

        expect(pool.installPage(-1, payload(4), info())).toMatchObject({ ok: false, reason: 'invalid-page-id' });
        expect(pool.installPage(0, new Uint8Array(0), info())).toMatchObject({ ok: false, reason: 'empty-payload' });
        expect(pool.installPage(0, payload(65), info())).toMatchObject({ ok: false, reason: 'payload-too-large' });
        expect(pool.stats().oversizeRejects).toBe(1);

        const p0 = payload(16, 7);
        const r0 = pool.installPage(0, p0, info(9, 1));

        expect(r0).toMatchObject({ ok: true, slot: 0, evicted: [], reused: false });
        expect(pool.isResident(0)).toBe(true);
        expect(pool.getSlot(0)).toBe(0);
        expect(pool.isResident(1)).toBe(false);
        expect(pool.getSlot(1)).toBe(-1);
        expect(uploads).toHaveLength(1);
        expect(uploads[0]).toMatchObject({ pageId: 0, slot: 0, byteSize: 16, lodLevel: 9, frame: 1 });
        expect(uploads[0].payload).toBe(p0);

        // 重复安装：复用槽位并刷新 touch
        const reused = pool.installPage(0, payload(16, 9), info(9, 5));

        expect(reused).toMatchObject({ ok: true, slot: 0, reused: true, evicted: [] });
        expect(pool.stats().installs).toBe(1);
        expect(uploads).toHaveLength(1);

        const r1 = pool.installPage(1, payload(32, 2), info(3, 2));

        expect(r1.ok).toBe(true);
        expect(r1.slot).toBe(1);
        expect(pool.residentPages().sort()).toEqual([0, 1]);
        // root 常驻页不可手动淘汰
        expect(pool.evictPage(0, 'manual', 3)).toBe(false);
        expect(pool.evictPage(99)).toBe(false);
        expect(pool.evictPage(1, 'manual', 4)).toBe(true);
        expect(evicts).toEqual([{ pageId: 1, slot: 1, reason: 'manual', frame: 4 }]);
        expect(pool.isResident(1)).toBe(false);
        // 空闲槽位 LIFO 复用
        expect(pool.installPage(2, payload(8), info(0, 5)).slot).toBe(1);

        const stats = pool.stats();

        expect(stats.installs).toBe(3);
        expect(stats.uploads).toBe(3);
        expect(stats.uploadBytes).toBe(16 + 32 + 8);
        expect(stats.evictions).toBe(1);
        expect(stats.evictionReasons.manual).toBe(1);
        expect(stats.residentSlots).toBe(2);
        expect(stats.pinnedSlots).toBe(1);
        expect(stats.freeSlots).toBe(14);
        expect(stats.usedBytes).toBe(2 * 65536);
        expect(stats.peakResidentSlots).toBe(2);

        pool.reset();
        expect(pool.stats().residentSlots).toBe(0);
        expect(pool.stats().evictionReasons.reset).toBe(2);
        expect(pool.stats().freeSlots).toBe(16);
    });

    it('feedback ring 回读驱动：命中/刷新 LRU/缺页 miss；LRU 淘汰顺序确定且保护 pinned/受保护页', () =>
    {
        const evicts: number[] = [];
        const pool = createStreamingPagePool({
            memoryBudgetMB: 1,
            slotBytes: 262144, // 4 槽
            pinnedPages: [0],
            onEvict: (e) => evicts.push(e.pageId),
        });

        pool.installPage(0, payload(8), info(0, 1));
        pool.installPage(1, payload(8), info(0, 1));
        pool.installPage(2, payload(8), info(0, 2));
        pool.installPage(3, payload(8), info(0, 3));

        // 页 2 被 touch 到 frame 5，页 1/3 保持旧 touch：帧 4 反馈 [2, 4, 4, -1, 999?]（4 未驻留）
        const fb = pool.applyFeedback([2, 4, 4, 2, -1], 4);

        expect(fb.hits).toBe(1);
        expect(fb.misses).toBe(1);
        expect(fb.touched).toEqual([2, 4]);
        expect(fb.missingPages).toEqual([4]);
        expect(fb.touchedResident).toEqual([2]);
        expect(pool.touch(4, 5)).toBe(false);
        expect(pool.touch(2, 5)).toBe(true);

        // LRU：页 1 installFrame=1 / 页 3 installFrame=3 / 页 2 touch=5；先淘汰页 1
        expect(pool.evictLRU(1)).toEqual([1]);
        // 保护页 3 时只能淘汰页 2（页 0 pinned 跳过）
        expect(pool.evictLRU(1, new Set([3]))).toEqual([2]);
        // 保护页 3 时只剩 pinned 页 0 可留 → 无可淘汰
        expect(pool.evictLRU(5, new Set([3]))).toEqual([]);
        expect(evicts).toEqual([1, 2]);

        // 相同 touch 帧：按 installSeq 先安装先淘汰，确定性
        const pool2 = createStreamingPagePool({ memoryBudgetMB: 1, slotBytes: 262144, pinnedPages: [] });

        pool2.installPage(5, payload(8), info(0, 10));
        pool2.installPage(6, payload(8), info(0, 10));
        pool2.installPage(7, payload(8), info(0, 10));
        expect(pool2.evictLRU(1)).toEqual([5]);
        const st = pool.stats();

        expect(st.hits).toBe(1);
        expect(st.misses).toBe(1);
        expect(st.hitRate).toBeCloseTo(0.5, 6);
        expect(st.evictions).toBe(2);
        expect(st.evictionReasons.lru).toBe(2);
    });

    it('planAndEvict：预算淘汰/需求页保护/容量截断 deferred；install 紧急 LRU 与 budget-exhausted', () =>
    {
        const evicted: number[] = [];
        const pool = createStreamingPagePool({
            memoryBudgetMB: 1,
            slotBytes: 262144, // 4 槽
            pinnedPages: [0],
            onEvict: (e) => evicted.push(e.pageId),
        });

        pool.installPage(0, payload(8), info(0, 1));
        pool.installPage(1, payload(8), info(0, 1));
        pool.installPage(2, payload(8), info(0, 2));
        pool.installPage(3, payload(8), info(0, 3));
        // 需求 [3, 4, 5, 1]：3/1 已驻留受保护；缺 4/5；需腾 2 槽 → 淘汰页 1? 页1 受保护，故淘汰页 2 与? 只剩页 0 pinned、页 1/3 受保护 → 只能腾 1 槽，缺 2 页仍会请求但安装时 budget-exhausted
        const plan = pool.planAndEvict([3, 4, 5, 1], 4);

        expect(plan.requests).toEqual([4, 5]);
        expect(plan.evictions).toEqual([2]);
        expect(plan.deferred).toBe(0);
        expect(pool.stats().evictionReasons.budget).toBe(1);

        // 需求超过容量：截断 deferred
        const bigPlan = pool.planAndEvict([10, 11, 12, 13, 14, 15], 5);

        expect(bigPlan.requests).toEqual([10, 11, 12, 13]);
        expect(bigPlan.deferred).toBe(2);

        // 安装满槽后紧急淘汰 LRU（非 pinned）
        const evictLog: number[] = [];
        const small = createStreamingPagePool({
            memoryBudgetMB: 1,
            slotBytes: 262144, // 4 槽
            pinnedPages: [0],
            onEvict: (e) => evictLog.push(e.pageId),
        });
        let seq = 0;

        for (const page of [0, 1, 2, 3])
        {
            const r = small.installPage(page, payload(8), info(0, 1));

            expect(r.ok).toBe(true);
            seq = page;
        }
        expect(seq).toBe(3);
        // 新页 4 安装 → 紧急淘汰最旧非 pinned 页 1
        const r4 = small.installPage(4, payload(8), { ...info(0, 2), protectedPages: new Set([4]) });

        expect(r4.ok).toBe(true);
        expect(r4.evicted).toEqual([1]);
        expect(evictLog).toEqual([1]);
        expect(small.stats().evictionReasons.lru).toBe(1);

        // 受保护集合覆盖全部可淘汰页且无空闲槽 → budget-exhausted
        const exhausted = createStreamingPagePool({ memoryBudgetMB: 1, slotBytes: 1048576, pinnedPages: [0] });

        exhausted.installPage(0, payload(8), info(0, 1));
        const fail = exhausted.installPage(1, payload(8), { ...info(0, 1), protectedPages: new Set([1]) });

        expect(fail).toMatchObject({ ok: false, slot: -1, reason: 'budget-exhausted' });
        expect(exhausted.stats().budgetExhausted).toBe(1);
        // 解除保护 → LRU 无法淘汰 pinned 页 → 仍失败
        const fail2 = exhausted.installPage(1, payload(8), info(0, 1));

        expect(fail2.ok).toBe(false);
        expect(fail2.reason).toBe('budget-exhausted');
    });

    it('feedback ring：编码/解码去重截断 + mock 异步回读/丢帧/空读 + 页池闭环', async () =>
    {
        const encoded = encodeFeedbackRing([3, 3, 0, 7, -2, 5], 4);

        expect(encoded.entries).toBe(4);
        expect(encoded.truncated).toBe(1);
        expect(Array.from(encoded.ring)).toEqual([4, 4, 1, 8]);
        expect(decodeFeedbackRing(encoded.ring)).toEqual([3, 0, 7]);
        expect(decodeFeedbackRing(encoded.ring, 7)).toEqual([3, 0]);
        const truncated = encodeFeedbackRing([1, 2, 3, 4, 5], 3);

        expect(truncated.truncated).toBe(2);
        expect(Array.from(truncated.ring)).toEqual([2, 3, 4]);
        // 非法/空 ring
        expect(decodeFeedbackRing([])).toEqual([]);
        expect(encodeFeedbackRing([], 4).entries).toBe(0);

        const mock = createFeedbackRingMock({ ringSize: 4, totalPages: 100, readLatencyMs: 1 });

        expect(await mock.readAsync()).toMatchObject({ empty: true, touches: [], entries: 0 });
        mock.writeFrame([1, 1, 2, 3, 4, 5]);
        let read = await mock.readAsync();

        expect(read.touches).toEqual([1, 2, 3]);
        expect(read.entries).toBe(4);
        expect(read.truncated).toBe(true);
        expect(read.frame).toBe(1);
        expect(read.empty).toBe(false);
        // 已读 → 再次读为空
        read = await mock.readAsync();
        expect(read.empty).toBe(true);
        // 写入两帧未读 → droppedFrames
        mock.writeFrame([10]);
        mock.writeFrame([20, 21]);
        read = await mock.readAsync();
        expect(read.touches).toEqual([20, 21]);
        let mstats = mock.stats();

        expect(mstats.frames).toBe(3);
        expect(mstats.droppedFrames).toBe(1);
        expect(mstats.truncatedFrames).toBe(1);
        expect(mstats.emptyReads).toBe(2);
        expect(mstats.duplicatesDropped).toBeGreaterThanOrEqual(1);
        expect(mstats.lastReadTouches).toBe(2);
        expect(mock.lastRing().length).toBe(4);

        // 页池 + mock ring 闭环：帧 1 需求页 1..3 → 安装；帧 2 切到 2/3/7 → 淘汰旧页 1 并缺页
        const pool = createStreamingPagePool({ memoryBudgetMB: 0.75, slotBytes: 262144, pinnedPages: [] }); // 3 槽
        const ring = createFeedbackRingMock({ ringSize: 8, totalPages: 32 });
        let frame = 0;

        async function step(touches: number[])
        {
            frame++;
            ring.writeFrame(touches);
            const pulled = await ring.readAsync();
            const applied = pool.applyFeedback(pulled.touches, frame);
            const plan = pool.planAndEvict(pulled.touches, frame);

            for (const page of plan.requests) pool.installPage(page, payload(4), info(0, frame));

            return { pulled, applied, plan };
        }
        const s1 = await step([1, 2, 3]);

        expect(s1.applied.misses).toBe(3);
        expect(s1.plan.requests).toEqual([1, 2, 3]);
        expect(pool.residentPages().sort()).toEqual([1, 2, 3]);
        const s2 = await step([2, 3, 7]);

        expect(s2.applied.hits).toBe(2);
        expect(s2.applied.missingPages).toEqual([7]);
        // 页 1 未被 touch → 被淘汰以容纳页 7
        expect(s2.plan.evictions).toEqual([1]);
        expect(pool.residentPages().sort()).toEqual([2, 3, 7]);
        const s3 = await step([1, 3]);

        expect(s3.applied.misses).toBe(1);
        expect(s3.applied.hits).toBe(1);
        expect(s3.plan.evictions.length).toBe(1);
        mstats = ring.stats();
        expect(mstats.reads).toBe(3);
        expect(pool.stats().hits + pool.stats().misses).toBeGreaterThanOrEqual(7);
    });

    it('解码页载荷 LRU 缓存：字节/条目上限、命中刷新、超大跳过、禁用与删除', () =>
    {
        const cache = createDecodedPageCache({ maxBytes: 10, maxEntries: 3 });

        expect(cache.get(1)).toBeNull();
        expect(cache.stats()).toMatchObject({ misses: 1, hits: 0, entries: 0 });
        cache.put(1, payload(4));
        cache.put(2, payload(4));
        expect(cache.has(1)).toBe(true);
        expect(cache.has(2)).toBe(true);
        // 命中页 1 → 刷新为最近使用
        expect(cache.get(1)?.byteLength).toBe(4);
        expect(cache.stats()).toMatchObject({ hits: 1, puts: 2, entries: 2, bytes: 8 });
        // 再放页 3（4B）→ 8+4 > 10 → 淘汰最旧（页 2）
        cache.put(3, payload(4));
        expect(cache.stats()).toMatchObject({ entries: 2, bytes: 8, evictions: 1, evictedBytes: 4 });
        expect(cache.has(1)).toBe(true);
        expect(cache.has(2)).toBe(false);
        expect(cache.has(3)).toBe(true);
        // 条目上限 maxEntries=3 已满足；同 key 覆盖替换
        cache.put(1, payload(5));
        expect(cache.get(1)?.byteLength).toBe(5);
        expect(cache.stats().bytes).toBe(5 + 4);
        // 超大载荷直接跳过
        cache.put(9, payload(11));
        expect(cache.stats().oversizedSkips).toBe(1);
        expect(cache.has(9)).toBe(false);
        // 条目数上限：maxEntries=2
        const capped = createDecodedPageCache({ maxBytes: 1024, maxEntries: 2 });

        capped.put(1, payload(2));
        capped.put(2, payload(2));
        capped.put(3, payload(2));
        expect(capped.stats().entries).toBe(2);
        expect(capped.has(1)).toBe(false);
        expect(capped.has(2)).toBe(true);
        expect(capped.has(3)).toBe(true);
        expect(capped.delete(2)).toBe(true);
        expect(capped.delete(2)).toBe(false);
        capped.clear();
        expect(capped.stats()).toMatchObject({ entries: 0, bytes: 0 });
        // 禁用
        const disabled = createDecodedPageCache({ maxBytes: 0 });

        disabled.put(1, payload(2));
        expect(disabled.get(1)).toBeNull();
        expect(disabled.stats().entries).toBe(0);
        expect(disabled.has(1)).toBe(false);
    });
});
