/**
 * #1065 Phase B —— 流式/页缓存边界与可控 mock 覆盖（#1059 Phase A 已合并对象）：
 * - 流式控制器：CPU 兜底需求/反馈回读失败/空读/间隔节流/在途合并/取消/初始化失败/释放/收敛超时；
 * - 页缓存 LRU 淘汰与统计；页池边界；
 * - 切片源 LRU 淘汰、整包回退长度校验、在途失败清理；
 * - Range 源超时/预取消/重试回调/probe 200 回退/引导第二阶段 200 回退；
 * - Worker 解码池可控端口：postMessage 抛错、初始化 onerror（降级/严格拒绝）、在途取消后迟到响应、重复 init；
 * - 流式加载器：进度阶段、页过滤/去重、缓存命中、取消、fallback 分支（无真实网络/真实 GPU）。
 */
import { describe, expect, it } from 'vitest';
import {
    VGC1_HEADER_BYTES,
    parseVgc,
    type VgcParsed,
} from '../src/format/vgc-format';
import { decodeAllVgcPages } from '../src/format/vgc-decode';
import { createStreamingPagePool } from '../src/GPU/streaming-page-pool';
import { createDecodedPageCache } from '../src/streaming/page-cache';
import { encodeFeedbackRing } from '../src/streaming/feedback-ring';
import { createVirtualMeshStreamingController } from '../src/streaming/streaming-controller';
import { openVgcStreamingAsset } from '../src/streaming/streaming-loader';
import {
    bootstrapVgcStreaming,
    createHttpRangeSource,
    parseContentRange,
    probeVgcHeader,
} from '../src/streaming/range-source';
import { createVgcSliceSource } from '../src/streaming/slice-source';
import { createWorkerDecodePool } from '../src/streaming/worker-decode-pool';
import { buildPageDag, planResidencyForSelection, selectMissingPages } from '../src/streaming/dag-residency';
import type { DecodeWorkerRequest, WorkerPort } from '../src/streaming/worker-protocol';
import {
    encodeVgcFromFile,
    readFileBytes,
    sliceBytesOf,
    sleep,
    small16VgmPath,
} from './helpers/streamingFixtures';

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer
{
    const copy = new Uint8Array(bytes.byteLength);

    copy.set(bytes);

    return copy.buffer;
}

function arraysEqual(a: Uint8Array, b: Uint8Array): boolean
{
    if (a.byteLength !== b.byteLength) return false;
    for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;

    return true;
}

/** 构造基于 small_16 的假流式资产（可控 fetchDecodePages/pageCache/dispose），用于控制器分支覆盖。 */
function makeFakeStreamingAsset(
    vgc: VgcParsed,
    decodedPayloads: readonly Uint8Array[],
    overrides: {
        fetchDecodePages?: (pages: readonly number[]) => Promise<{
            pages: Array<{ pageId: number; payload: Uint8Array }>;
            requested: number;
            cacheHits: number;
            slicesRequested: number;
            slicesDecoded: number;
            decodeMs: number;
            roundTripMs: number;
            mainThreadDecodeMs: number;
        }>;
    } = {},
)
{
    const cache = createDecodedPageCache({ maxBytes: 512 * 1024 });
    const calls: Array<readonly number[]> = [];
    let disposed = 0;
    const asset = {
        kind: 'vgc-streaming' as const,
        vgc,
        pageCache: cache,
        fetchDecodePages: async (pages: readonly number[]) =>
        {
            calls.push([...pages]);
            if (overrides.fetchDecodePages) return overrides.fetchDecodePages(pages);
            const out = pages.map((pageId) => ({ pageId, payload: decodedPayloads[pageId] }));

            return {
                pages: out,
                requested: pages.length,
                cacheHits: 0,
                slicesRequested: 1,
                slicesDecoded: 1,
                decodeMs: 0.5,
                roundTripMs: 0.8,
                mainThreadDecodeMs: 0,
            };
        },
        dispose: () => { disposed++; },
        disposedCount: () => disposed,
        calls,
    };

    return asset;
}

function makePool(vgc: VgcParsed, budgetMB = 1, slotBytes = 131072)
{
    return createStreamingPagePool({
        memoryBudgetMB: budgetMB,
        slotBytes,
        maxPageBytes: vgc.header.maxPageBytes,
        pinnedPages: [0],
    });
}

describe('@feng3d/virtual-mesh 流式控制器边界（#1065 Phase B）', () =>
{
    const { buffer: vgcBuffer } = encodeVgcFromFile(small16VgmPath, 1);
    const vgc = parseVgc(toArrayBuffer(vgcBuffer));
    const decoded = decodeAllVgcPages(vgc, toArrayBuffer(vgcBuffer));
    const totalPages = vgc.header.totalPages;

    it('CPU 兜底需求：过滤非法/重复页、安装与收敛；兜底抛错/空需求不崩溃', async () =>
    {
        const asset = makeFakeStreamingAsset(vgc, decoded.payloads);
        const pool = makePool(vgc);
        const cpuPages: Array<readonly number[]> = [[99, -1, 1, 1.5, 1, 2, 1], []];
        const controller = createVirtualMeshStreamingController({
            asset: asset as never,
            pool,
            getCpuDemandPages: () => cpuPages.shift() ?? [],
            disposeAssetOnDispose: true,
        });

        await controller.init();
        await controller.pumpOnce();
        let st = controller.stats();

        expect(st.lastDemandSource).toBe('cpu-fallback');
        expect(st.cpuFallbackDemandFrames).toBe(1);
        expect(st.cpuFallbackTouches).toBe(2);
        expect(st.lastDemandPages).toBe(2);
        expect(st.lastUnresolvedPages).toBe(0);
        expect(st.converged).toBe(true);
        expect(pool.isResident(1)).toBe(true);
        expect(pool.isResident(2)).toBe(true);
        expect(asset.calls.some((c) => c.length === 1 && c[0] === 1)).toBe(true);
        expect(asset.calls.some((c) => c.length === 1 && c[0] === 2)).toBe(true);
        // 空 CPU 需求：不安装、未收敛、不崩溃
        await controller.pumpOnce();
        st = controller.stats();
        expect(st.converged).toBe(false);
        expect(st.lastDemandPages).toBe(0);
        // CPU 兜底抛错：记录 lastError、不抛出
        const throwAsset = makeFakeStreamingAsset(vgc, decoded.payloads);
        const throwController = createVirtualMeshStreamingController({
            asset: throwAsset as never,
            pool: makePool(vgc),
            getCpuDemandPages: () => { throw new Error('cpu boom'); },
            disposeAssetOnDispose: false,
        });

        await expect(throwController.pumpOnce()).resolves.toBeUndefined();
        expect(throwController.stats().lastError).toContain('CPU 兜底需求失败：cpu boom');
        throwController.dispose();
        // disposeAssetOnDispose=true 调用资产 dispose；重复释放幂等
        controller.dispose();
        controller.dispose();
        expect(asset.disposedCount()).toBe(1);
        // 释放后 pumpOnce / onFrameRendered 不再计数
        const before = controller.stats();
        await controller.pumpOnce();
        controller.onFrameRendered();
        expect(controller.stats().pumpCalls).toBe(before.pumpCalls);
        expect(controller.stats().frame).toBe(before.frame + 1);
    });

    it('反馈回读失败/空读 → CPU 兜底；反馈未到期时不走 CPU 兜底', async () =>
    {
        const asset = makeFakeStreamingAsset(vgc, decoded.payloads);
        const pool = makePool(vgc);
        let fail = true;
        const controller = createVirtualMeshStreamingController({
            asset: asset as never,
            pool,
            readFeedbackRing: async () =>
            {
                if (fail) throw new Error('gpu read failed');

                return encodeFeedbackRing([], 8).ring;
            },
            getCpuDemandPages: () => [1],
            feedbackIntervalFrames: 5,
            disposeAssetOnDispose: false,
        });

        await controller.init();
        // frame=0，forceFeedback=true 触发回读失败 → CPU 兜底
        await controller.pumpOnce({ forceFeedback: true });
        let st = controller.stats();

        expect(st.feedbackReads).toBe(1);
        expect(st.feedbackReadErrors).toBe(1);
        expect(st.lastError).toContain('feedback ring 回读失败：gpu read failed');
        expect(st.lastDemandSource).toBe('cpu-fallback');
        expect(pool.isResident(1)).toBe(true);
        // 空反馈 ring（不抛错）→ feedbackEmptyReads 且仍 CPU 兜底
        fail = false;
        await controller.pumpOnce({ forceFeedback: false });
        st = controller.stats();
        // frame 仍为 0，未到期（0 - 0 = 0 < 5）→ 既未回读也未 CPU 兜底
        expect(st.feedbackReads).toBe(1);
        expect(st.cpuFallbackDemandFrames).toBe(1);
        expect(st.lastDemandPages).toBe(0);
        await controller.pumpOnce({ forceFeedback: true });
        st = controller.stats();
        expect(st.feedbackReads).toBe(2);
        expect(st.feedbackEmptyReads).toBe(1);
        expect(st.cpuFallbackDemandFrames).toBe(2);
        expect(st.lastDemandSource).toBe('cpu-fallback');
        controller.dispose();
    });

    it('onFrameRendered：反馈间隔节流、微任务触发、在途合并（pendingFrameTrigger）', async () =>
    {
        const asset = makeFakeStreamingAsset(vgc, decoded.payloads);
        const pool = makePool(vgc);
        let reads = 0;
        const controller = createVirtualMeshStreamingController({
            asset: asset as never,
            pool,
            readFeedbackRing: async () =>
            {
                reads++;

                return encodeFeedbackRing([1], 8).ring;
            },
            feedbackIntervalFrames: 3,
            disposeAssetOnDispose: false,
        });

        await controller.init();
        // frame 0→1,1→2 未到期；frame 3 到期并微任务触发 pump
        controller.onFrameRendered();
        controller.onFrameRendered();
        controller.onFrameRendered();
        await sleep(5);
        await controller.waitForIdle();
        let st = controller.stats();

        expect(st.frame).toBe(3);
        expect(st.feedbackReads).toBeGreaterThanOrEqual(1);
        expect(st.pumpCalls).toBeGreaterThanOrEqual(1);
        expect(reads).toBeGreaterThanOrEqual(1);
        // 没有 readFeedbackRing/getCpuDemandPages 的控制器：onFrameRendered 不触发 pump
        const idleController = createVirtualMeshStreamingController({
            asset: makeFakeStreamingAsset(vgc, decoded.payloads) as never,
            pool: makePool(vgc),
            disposeAssetOnDispose: false,
        });

        idleController.onFrameRendered();
        idleController.onFrameRendered();
        await sleep(5);
        expect(idleController.stats().frame).toBe(2);
        expect(idleController.stats().pumpCalls).toBe(0);
        idleController.dispose();
        controller.dispose();
    });

    it('pumpOnce 在途合并与并发调用；maxConcurrentSlices 与按 slice 分组', async () =>
    {
        // pagesPerSlice=4：非根页 1/2/3 同属 slice 0，应合并为一次 fetchDecodePages
        const { buffer: b4 } = encodeVgcFromFile(small16VgmPath, 4);
        const v4 = parseVgc(toArrayBuffer(b4));
        const d4 = decodeAllVgcPages(v4, toArrayBuffer(b4));
        let release: (() => void) | null = null;
        let hold = false;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const asset = makeFakeStreamingAsset(v4, d4.payloads, {
            fetchDecodePages: async (pages) =>
            {
                if (hold) await gate;
                const out = pages.map((pageId) => ({ pageId, payload: d4.payloads[pageId] }));

                return {
                    pages: out,
                    requested: pages.length,
                    cacheHits: 0,
                    slicesRequested: 1,
                    slicesDecoded: 1,
                    decodeMs: 1,
                    roundTripMs: 2,
                    mainThreadDecodeMs: 0,
                };
            },
        });
        const pool = makePool(v4);
        const controller = createVirtualMeshStreamingController({
            asset: asset as never,
            pool,
            readFeedbackRing: async () => encodeFeedbackRing([1, 2, 3], 8).ring,
            disposeAssetOnDispose: false,
        });

        await controller.init();
        hold = true;
        const p1 = controller.pumpOnce({ forceFeedback: true });
        const p2 = controller.pumpOnce({ forceFeedback: true });

        expect(p2).toBe(p1);
        // pump 在途时 onFrameRendered 设置 pendingFrameTrigger，完成后微任务再触发一轮
        controller.onFrameRendered();
        release!();
        await p1;
        await sleep(5);
        await controller.waitForIdle();
        const st = controller.stats();

        expect(st.pumpCalls).toBeGreaterThanOrEqual(2);
        expect(st.slicesRequested).toBeGreaterThanOrEqual(1);
        // 所有 3 个非根页在一次 slice fetch 中取回（calls[0] 为 init 根页请求）
        const nonRootCall = asset.calls.find((c) => c.some((p) => p > 0));

        expect(nonRootCall ? [...nonRootCall].sort((a, b) => a - b) : []).toEqual([1, 2, 3]);
        expect(pool.isResident(1) && pool.isResident(2) && pool.isResident(3)).toBe(true);
        expect(st.converged).toBe(true);
        controller.dispose();
    });

    it('取消与失败：AbortError 计入 slicesCancelled，真实失败记录 lastError 且不抛出', async () =>
    {
        let mode: 'abort' | 'fail' | 'ok' = 'ok';
        const asset = makeFakeStreamingAsset(vgc, decoded.payloads, {
            fetchDecodePages: async (pages) =>
            {
                if (mode === 'abort') throw Object.assign(new Error('aborted by test'), { name: 'AbortError' });
                if (mode === 'fail') throw new Error('fetch failed');
                const out = pages.map((pageId) => ({ pageId, payload: decoded.payloads[pageId] }));

                return {
                    pages: out,
                    requested: pages.length,
                    cacheHits: 0,
                    slicesRequested: 1,
                    slicesDecoded: 1,
                    decodeMs: 0,
                    roundTripMs: 0,
                    mainThreadDecodeMs: 0,
                };
            },
        });
        const pool = makePool(vgc);
        const controller = createVirtualMeshStreamingController({
            asset: asset as never,
            pool,
            readFeedbackRing: async () => encodeFeedbackRing([1], 8).ring,
            disposeAssetOnDispose: false,
        });

        await controller.init();
        mode = 'abort';
        await controller.pumpOnce({ forceFeedback: true });
        let st = controller.stats();

        expect(st.slicesCancelled).toBe(1);
        expect(st.slicesFailed).toBe(0);
        expect(st.inFlightPages).toBe(0);
        expect(st.converged).toBe(false);
        expect(pool.isResident(1)).toBe(false);
        mode = 'fail';
        await controller.pumpOnce({ forceFeedback: true });
        st = controller.stats();
        expect(st.slicesFailed).toBe(1);
        expect(st.lastError).toContain('流式页取回失败：fetch failed');
        expect(st.inFlightPages).toBe(0);
        mode = 'ok';
        await controller.pumpOnce({ forceFeedback: true });
        st = controller.stats();
        expect(st.converged).toBe(true);
        expect(st.pagesInstalled).toBeGreaterThanOrEqual(2);
        controller.dispose();
    });

    it('cacheFastInstalls：解码缓存命中直接安装，不计入 slice fetch', async () =>
    {
        const asset = makeFakeStreamingAsset(vgc, decoded.payloads);
        const pool = makePool(vgc);
        const controller = createVirtualMeshStreamingController({
            asset: asset as never,
            pool,
            readFeedbackRing: async () => encodeFeedbackRing([1], 8).ring,
            disposeAssetOnDispose: false,
        });

        await controller.init();
        const callsAfterInit = asset.calls.length;
        asset.pageCache.put(1, decoded.payloads[1]);
        await controller.pumpOnce({ forceFeedback: true });
        const st = controller.stats();

        expect(st.cacheFastInstalls).toBe(1);
        expect(st.slicesRequested).toBe(0);
        expect(asset.calls.length).toBe(callsAfterInit);
        expect(pool.isResident(1)).toBe(true);
        expect(st.converged).toBe(true);
        controller.dispose();
    });

    it('init：幂等、根页安装失败抛错、waitForConverged 超时/迭代上限', async () =>
    {
        const asset = makeFakeStreamingAsset(vgc, decoded.payloads, {
            fetchDecodePages: async () => ({
                pages: [{ pageId: 0, payload: new Uint8Array(0) }],
                requested: 1,
                cacheHits: 0,
                slicesRequested: 1,
                slicesDecoded: 1,
                decodeMs: 0,
                roundTripMs: 0,
                mainThreadDecodeMs: 0,
            }),
        });
        const controller = createVirtualMeshStreamingController({
            asset: asset as never,
            pool: makePool(vgc),
            readFeedbackRing: async () => encodeFeedbackRing([1], 8).ring,
            disposeAssetOnDispose: false,
        });

        // 空载荷根页 → installPage 返回 empty-payload → init 抛错；重复 init 复用同一失败 promise
        const p1 = controller.init();
        const p2 = controller.init();
        const results = await Promise.allSettled([p1, p2]);

        expect(results.every((r) => r.status === 'rejected')).toBe(true);
        for (const r of results)
        {
            if (r.status === 'rejected') expect(String(r.reason)).toMatch(/根页 0 安装失败/);
        }
        expect(asset.calls.length).toBe(1);
        // waitForConverged：需求页超出容量（根页 1 槽 + 15 非根槽，需求 20 页）→ 迭代上限返回 false
        const smallPool = createStreamingPagePool({
            memoryBudgetMB: 1,
            slotBytes: 349525,
            maxPageBytes: vgc.header.maxPageBytes,
            pinnedPages: [0],
        });
        const cap = smallPool.capacitySlots;

        expect(cap).toBe(3);
        const demand = Array.from({ length: totalPages - 1 }, (_, i) => i + 1);

        expect(demand.length).toBeGreaterThan(cap - 1);
        const bigAsset = makeFakeStreamingAsset(vgc, decoded.payloads);
        const c2 = createVirtualMeshStreamingController({
            asset: bigAsset as never,
            pool: smallPool,
            readFeedbackRing: async () => encodeFeedbackRing(demand, 32).ring,
            disposeAssetOnDispose: false,
            maxConcurrentSlices: 1,
        });

        await c2.init();
        const converged = await c2.waitForConverged({ maxIterations: 2, timeoutMs: 0, pollIntervalMs: 0 });

        expect(converged).toBe(false);
        expect(c2.isConverged()).toBe(false);
        expect(c2.stats().lastUnresolvedPages).toBeGreaterThan(0);
        expect(c2.stats().pagesEvicted).toBeGreaterThan(0);
        c2.dispose();
        controller.dispose();
    });
});

describe('@feng3d/virtual-mesh 页缓存/页池/切片源/Range/引导边界（#1065 Phase B）', () =>
{
    const { buffer: vgcBuffer } = encodeVgcFromFile(small16VgmPath, 1);
    const vgc = parseVgc(toArrayBuffer(vgcBuffer));

    it('页缓存：LRU 淘汰/替换/条目上限/统计', () =>
    {
        const cache = createDecodedPageCache({ maxBytes: 10, maxEntries: 2 });

        cache.put(1, new Uint8Array(6).fill(1));
        cache.put(2, new Uint8Array(4).fill(2));
        let st = cache.stats();

        expect(st).toMatchObject({ entries: 2, bytes: 10, puts: 2, evictions: 0, oversizedSkips: 0 });
        // 再次写入同页：旧字节扣除，不触发淘汰
        cache.put(1, new Uint8Array(2).fill(9));
        st = cache.stats();
        expect(st.entries).toBe(2);
        expect(st.bytes).toBe(6);
        expect(cache.get(1)![0]).toBe(9);
        // 新增页使字节超限：按 LRU 淘汰（2 是最旧）
        cache.put(3, new Uint8Array(5).fill(3));
        st = cache.stats();
        expect(st.entries).toBe(2);
        expect(st.bytes).toBe(7);
        expect(st.evictions).toBe(1);
        expect(st.evictedBytes).toBe(4);
        expect(cache.has(2)).toBe(false);
        expect(cache.has(1)).toBe(true);
        expect(cache.has(3)).toBe(true);
        // 命中刷新 LRU：1 变新，3 变旧；再写 4 淘汰 3
        expect(cache.get(1)).toBeTruthy();
        cache.put(4, new Uint8Array(2).fill(4));
        expect(cache.has(3)).toBe(false);
        expect(cache.has(1)).toBe(true);
        // 条目上限：maxEntries=1 时只保留最新
        const one = createDecodedPageCache({ maxBytes: 100, maxEntries: 1 });

        one.put(1, new Uint8Array(2));
        one.put(2, new Uint8Array(2));
        expect(one.stats().entries).toBe(1);
        expect(one.has(1)).toBe(false);
        expect(one.has(2)).toBe(true);
        // delete 已有/不存在；clear 清空字节与条目
        expect(one.delete(2)).toBe(true);
        expect(one.delete(2)).toBe(false);
        expect(one.stats().entries).toBe(0);
        expect(one.stats().bytes).toBe(0);
        cache.clear();
        expect(cache.stats()).toMatchObject({ entries: 0, bytes: 0 });
        // maxBytes<=0 禁用：put 忽略、get 恒 null
        const disabled = createDecodedPageCache({ maxBytes: 0 });

        disabled.put(1, new Uint8Array(2));
        expect(disabled.get(1)).toBeNull();
        expect(disabled.stats().puts).toBe(0);
        // 超大载荷跳过
        const tiny = createDecodedPageCache({ maxBytes: 4 });

        tiny.put(1, new Uint8Array(5));
        expect(tiny.stats()).toMatchObject({ oversizedSkips: 1, entries: 0 });
    });

    it('页池边界：reset 淘汰常驻页/非法参数/命中率统计/LRU tie-break', () =>
    {
        const pool = createStreamingPagePool({ memoryBudgetMB: 1, slotBytes: 65536, pinnedPages: [0] });
        const evicts: Array<{ pageId: number; reason: string }> = [];
        const p2 = createStreamingPagePool({
            memoryBudgetMB: 1,
            slotBytes: 65536,
            maxPageBytes: 64,
            pinnedPages: [0],
            onEvict: (e) => evicts.push({ pageId: e.pageId, reason: e.reason }),
        });

        expect(p2.installPage(0.5 as never, new Uint8Array(2), { lodLevel: 0, clusterStart: 0, clusterCount: 1, frame: 1 })).toMatchObject({ ok: false, reason: 'invalid-page-id' });
        expect(p2.installPage(0, new Uint8Array(2), { lodLevel: 0, clusterStart: 0, clusterCount: 1, frame: 1 }).ok).toBe(true);
        expect(p2.installPage(1, new Uint8Array(2), { lodLevel: 0, clusterStart: 0, clusterCount: 1, frame: 1 }).ok).toBe(true);
        // 同一帧安装的两个页：先安装的（installSeq 更小）优先淘汰
        expect(p2.planAndEvict([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18], 1)).toMatchObject({ deferred: 1 });
        // applyFeedback 非法/重复页过滤 + hitRate
        const fb = p2.applyFeedback([0, 0, -1, 1.5, 99], 2);

        expect(fb).toMatchObject({ touched: [0, 99], hits: 1, misses: 1, missingPages: [99], touchedResident: [0] });
        const st = p2.stats();

        expect(st.hitRate).toBeGreaterThan(0);
        expect(st.touches).toBeGreaterThan(0);
        expect(st.touchEvents).toBe(1);
        // touch 不存在页返回 false；touch 驻留页刷新
        expect(p2.touch(999, 3)).toBe(false);
        expect(p2.touch(0, 3)).toBe(true);
        // reset 连常驻页一起淘汰（reason=reset）并复位空闲槽位
        p2.reset();
        expect(p2.isResident(0)).toBe(false);
        expect(evicts.some((e) => e.reason === 'reset')).toBe(true);
        expect(p2.stats().residentSlots).toBe(0);
        expect(p2.stats().freeSlots).toBe(p2.capacitySlots);
        // 默认参数
        expect(pool.slotBytes).toBe(65536);
        expect(pool.pinnedPages()).toEqual([0]);
        expect(pool.evictPage(0, 'reset', 1)).toBe(false); // 未驻留
    });

    it('切片源：LRU 淘汰/超大不缓存/整包回退长度校验/失败清理', async () =>
    {
        const { buffer: slicesBuffer } = encodeVgcFromFile(small16VgmPath, 1);
        const V = parseVgc(toArrayBuffer(slicesBuffer));
        const s0 = V.sliceEntries[0];
        const s1 = V.sliceEntries[1];
        let calls = 0;
        const fullCalls: Array<[number, number]> = [];
        const source = {
            fetchRange: async (_url: string, start: number, endInclusive: number) =>
            {
                calls++;
                fullCalls.push([start, endInclusive]);

                return {
                    bytes: new Uint8Array(slicesBuffer.subarray(start, endInclusive + 1)),
                    status: 206,
                    kind: 'partial' as const,
                    contentRange: `bytes ${start}-${endInclusive}/${slicesBuffer.byteLength}`,
                    totalBytes: slicesBuffer.byteLength,
                    attempts: 1,
                    durationMs: 0,
                };
            },
        };

        // 仅缓存 1 个 slice 大小：第 2 个不同 slice 写入时淘汰旧 slice
        const sliceSource = createVgcSliceSource({
            url: '/asset.vgc',
            source: source as never,
            vgc: V,
            fileBytes: slicesBuffer.byteLength,
            maxCacheBytes: Math.max(s0.byteLength, V.sliceEntries[1].byteLength) + 16,
        });

        expect(sliceSource.sliceRange(0)).toEqual({ start: s0.byteOffset, endInclusive: s0.byteOffset + s0.byteLength - 1, byteLength: s0.byteLength });
        expect(sliceSource.sliceUrl(1)).toContain(`r=${s1.byteOffset}-${s1.byteOffset + s1.byteLength - 1}`);
        expect(() => sliceSource.sliceRange(-1)).toThrow(/越界/);
        expect(() => sliceSource.sliceUrl(V.sliceEntries.length)).toThrow(/越界/);
        const b0 = await sliceSource.fetchSliceBytes(0);

        expect(b0.byteLength).toBe(s0.byteLength);
        expect(sliceSource.hasInFlight()).toBe(false);
        expect(sliceSource.stats().cacheEntries).toBe(1);
        const b1 = await sliceSource.fetchSliceBytes(1);

        expect(b1.byteLength).toBe(s1.byteLength);
        // 缓存上限仅容纳 1 个 slice：淘汰 slice0
        expect(sliceSource.stats().cacheEntries).toBe(1);
        expect(sliceSource.stats().cacheBytes).toBeLessThanOrEqual(s0.byteLength + 16);
        const callsBefore = calls;
        const again0 = await sliceSource.fetchSliceBytes(0);

        expect(again0.byteLength).toBe(s0.byteLength);
        expect(calls).toBe(callsBefore + 1);
        // 超大 slice 不进入缓存
        const tiny = createVgcSliceSource({
            url: '/asset.vgc',
            source: source as never,
            vgc: V,
            fileBytes: slicesBuffer.byteLength,
            maxCacheBytes: 8,
        });
        await tiny.fetchSliceBytes(0);
        expect(tiny.stats().cacheEntries).toBe(0);
        expect(tiny.stats().rangeFetches).toBe(1);
        // 整包回退长度不匹配 → 抛错
        const badFullSource = {
            fetchRange: async () => ({
                bytes: new Uint8Array(24),
                status: 200,
                kind: 'full' as const,
                contentRange: null,
                totalBytes: 24,
                attempts: 1,
                durationMs: 0,
            }),
        };
        const badFull = createVgcSliceSource({
            url: '/asset.vgc',
            source: badFullSource as never,
            vgc: V,
            fileBytes: slicesBuffer.byteLength,
        });

        await expect(badFull.fetchSliceBytes(0)).rejects.toThrow(/整包回退长度/);
        expect(badFull.stats().failedFetches).toBe(1);
        expect(badFull.hasInFlight()).toBe(false);
        // 整包回退成功：从整包切出 slice 并计入 fullFallbacks
        const okFullSource = {
            fetchRange: async () => ({
                bytes: new Uint8Array(slicesBuffer),
                status: 200,
                kind: 'full' as const,
                contentRange: null,
                totalBytes: slicesBuffer.byteLength,
                attempts: 1,
                durationMs: 0,
            }),
        };
        const okFull = createVgcSliceSource({
            url: '/asset.vgc',
            source: okFullSource as never,
            vgc: V,
            fileBytes: slicesBuffer.byteLength,
        });
        const cut = await okFull.fetchSliceBytes(0);

        expect(arraysEqual(cut, slicesBuffer.subarray(s0.byteOffset, s0.byteOffset + s0.byteLength))).toBe(true);
        expect(okFull.stats().fullFallbacks).toBe(1);
        sliceSource.clearCache();
        expect(sliceSource.stats().cacheEntries).toBe(0);
        sliceSource.dispose();
        expect(sliceSource.stats().cacheEntries).toBe(0);
    });

    it('Range 源：解析/预取消/超时/重试回调/不可重试状态/清理日志', async () =>
    {
        expect(parseContentRange('bytes */abc')).toBeNull();
        expect(parseContentRange('bytes 0-1/0')).toBeNull();
        expect(parseContentRange('bytes 0-1/x')).toBeNull();
        // 非安全整数/区间非法
        expect(parseContentRange('bytes 99999999999999999999-99999999999999999999/100')).toBeNull();

        const retryEvents: Array<{ attempt: number; delayMs: number }> = [];
        let calls = 0;
        const retrySource = createHttpRangeSource({
            maxRetries: 2,
            retryDelayMs: 5,
            retryBackoff: 2,
            sleep: async () => {},
            onRetry: (e) => retryEvents.push({ attempt: e.attempt, delayMs: e.delayMs }),
            fetchImpl: (async (_input: unknown, _init?: RequestInit) =>
            {
                calls++;
                if (calls === 1) return new Response('busy', { status: 503 });
                if (calls === 2) return new Response('slow', { status: 429 });

                return new Response(new Uint8Array(4).fill(3), { status: 206, headers: { 'Content-Range': 'bytes 0-3/4' } });
            }) as unknown as typeof fetch,
        });
        const ok = await retrySource.fetchRange('/a.vgc', 0, 3, { expectedTotal: 4 });

        expect(ok.kind).toBe('partial');
        expect(ok.attempts).toBe(3);
        expect(calls).toBe(3);
        expect(retryEvents).toEqual([{ attempt: 1, delayMs: 5 }, { attempt: 2, delayMs: 10 }]);
        expect(retrySource.stats()).toMatchObject({ retries: 2, failures: 2, requests: 3, rangeRequests: 1 });
        expect(retrySource.log().length).toBe(3);
        retrySource.clearLog();
        expect(retrySource.log()).toEqual([]);
        // 404 不重试（已有），网络异常重试
        let netCalls = 0;
        const netSource = createHttpRangeSource({
            maxRetries: 1,
            sleep: async () => {},
            fetchImpl: (async () =>
            {
                netCalls++;
                throw new TypeError('socket hang up');
            }) as unknown as typeof fetch,
        });

        await expect(netSource.fetchRange('/a.vgc', 0, 3)).rejects.toThrow(/网络错误|Range 请求失败/);
        expect(netCalls).toBe(2);
        // 预取消：不发起 fetch
        let preCalls = 0;
        const preSource = createHttpRangeSource({
            fetchImpl: (async () => { preCalls++; return new Response('', { status: 200 }); }) as unknown as typeof fetch,
        });
        const ac = new AbortController();

        ac.abort();
        await expect(preSource.fetchRange('/a.vgc', 0, 3, { signal: ac.signal })).rejects.toMatchObject({ name: 'AbortError' });
        expect(preCalls).toBe(0);
        // 超时中止
        const timeoutSource = createHttpRangeSource({
            timeoutMs: 5,
            maxRetries: 0,
            fetchImpl: ((_input: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) =>
            {
                init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
            })) as unknown as typeof fetch,
        });

        await expect(timeoutSource.fetchRange('/a.vgc', 0, 3)).rejects.toThrow(/已取消|Range 请求失败|网络错误/);
        // 非法 Range 参数
        const plain = createHttpRangeSource();

        await expect(plain.fetchRange('/a.vgc', -1, 3)).rejects.toThrow(/Range 非法/);
        await expect(plain.fetchRange('/a.vgc', 5, 3)).rejects.toThrow(/Range 非法/);
    });

    it('probeVgcHeader / bootstrapVgcStreaming：200 整包与第二阶段 200 降级/非法 Content-Range', async () =>
    {
        // 200 整包（非 VGC）
        const nonVgc = readFileBytes(small16VgmPath);
        const fullNonVgc = createHttpRangeSource({
            fetchImpl: (async () => new Response(nonVgc, { status: 200 })) as unknown as typeof fetch,
        });
        const probeNon = await probeVgcHeader(fullNonVgc, '/a.vgm');

        expect(probeNon.isVgc).toBe(false);
        expect(probeNon.rangeUnsupported).toBe(true);
        expect(probeNon.fullBody?.byteLength).toBe(nonVgc.byteLength);
        // 200 整包（VGC 合法）
        const fullVgc = createHttpRangeSource({
            fetchImpl: (async () => new Response(new Uint8Array(vgcBuffer), { status: 200 })) as unknown as typeof fetch,
        });
        const probeVgc = await probeVgcHeader(fullVgc, '/a.vgc');

        expect(probeVgc.isVgc).toBe(true);
        expect(probeVgc.rangeUnsupported).toBe(true);
        expect(probeVgc.header?.totalPages).toBe(vgc.header.totalPages);
        expect(probeVgc.fullBody?.byteLength).toBe(vgcBuffer.byteLength);
        const bootFallback = await bootstrapVgcStreaming(fullVgc, '/a.vgc');

        expect(bootFallback.kind).toBe('fallback');
        if (bootFallback.kind === 'fallback')
        {
            expect(bootFallback.reason).toBe('range-unsupported');
            expect(bootFallback.fullBody?.byteLength).toBe(vgcBuffer.byteLength);
        }
        // 200 整包但 VGC 头截断（<256 B）→ 抛错
        const shortVgc = new Uint8Array(vgcBuffer.subarray(0, 64));
        const fullShort = createHttpRangeSource({
            fetchImpl: (async () => new Response(shortVgc, { status: 200 })) as unknown as typeof fetch,
        });

        await expect(probeVgcHeader(fullShort, '/a.vgc')).rejects.toThrow(/文件过短/);
        // 第一次 206（Header），第二次返回 200 → bootstrap 降级 range-unsupported
        let call = 0;
        const secondFullFetch = (async (_input: unknown, _init?: RequestInit) =>
        {
            call++;
            if (call === 1)
            {
                const header = vgcBuffer.subarray(0, VGC1_HEADER_BYTES);

                return new Response(header, {
                    status: 206,
                    headers: { 'Content-Range': `bytes 0-${VGC1_HEADER_BYTES - 1}/${vgcBuffer.byteLength}` },
                });
            }

            return new Response(new Uint8Array(vgcBuffer), { status: 200 });
        }) as unknown as typeof fetch;
        const secondFull = createHttpRangeSource({ fetchImpl: secondFullFetch, maxRetries: 0 });
        const stages: string[] = [];
        const bootSecond = await bootstrapVgcStreaming(secondFull, '/a.vgc', { onProgress: (s) => stages.push(s) });

        expect(bootSecond.kind).toBe('fallback');
        if (bootSecond.kind === 'fallback')
        {
            expect(bootSecond.reason).toBe('range-unsupported');
            expect(bootSecond.fullBody?.byteLength).toBe(vgcBuffer.byteLength);
        }
        expect(stages).toEqual(['probe', 'bootstrap']);
        expect(secondFull.stats().fullResponses).toBe(1);
        // 206 Content-Range total 小于 256 → 抛错
        const badTotalFetch = (async () => new Response(vgcBuffer.subarray(0, 128), {
            status: 206,
            headers: { 'Content-Range': 'bytes 0-127/128' },
        })) as unknown as typeof fetch;
        const badTotalSource = createHttpRangeSource({ fetchImpl: badTotalFetch });

        await expect(probeVgcHeader(badTotalSource, '/a.vgc')).rejects.toThrow(/Content-Range|字节数/);
        // 206 Content-Range total=* → totalBytes NaN → bootstrap header 期望总长非法
        const starTotalFetch = (async () => new Response(vgcBuffer.subarray(0, VGC1_HEADER_BYTES), {
            status: 206,
            headers: { 'Content-Range': `bytes 0-${VGC1_HEADER_BYTES - 1}/*` },
        })) as unknown as typeof fetch;
        const starSource = createHttpRangeSource({ fetchImpl: starTotalFetch });

        await expect(probeVgcHeader(starSource, '/a.vgc')).rejects.toThrow();
    });
});

describe('@feng3d/virtual-mesh Worker 解码池可控端口边界（#1065 Phase B）', () =>
{
    const { buffer: vgcBuffer } = encodeVgcFromFile(small16VgmPath, 1);
    const vgc = parseVgc(toArrayBuffer(vgcBuffer));
    const rootBytes = vgcBuffer.subarray(vgc.header.rootDataOffset, vgc.header.rootDataOffset + vgc.header.rootDataBytes);

    interface ManualWorker
    {
        readonly port: WorkerPort;
        readonly posted: DecodeWorkerRequest[];
        readonly terminated: () => boolean;
        emit(message: unknown): void;
        fail(message?: string): void;
        throwOnPost?: boolean;
        failInit?: boolean | 'empty-message';
        autoRespond?: boolean;
    }

    function createManualWorkerFactory(configure?: (worker: ManualWorker, index: number) => void)
    {
        const workers: ManualWorker[] = [];

        const createWorker = (): WorkerPort =>
        {
            let terminated = false;
            const posted: DecodeWorkerRequest[] = [];
            const port: WorkerPort = {
                onmessage: null,
                onerror: null,
                postMessage: (message) =>
                {
                    const req = message as DecodeWorkerRequest;

                    posted.push(req);
                    if (worker.throwOnPost && req.type === 'decode-slice') throw new Error('postMessage boom');
                    if (req.type === 'init')
                    {
                        if (worker.failInit)
                        {
                            setTimeout(() => worker.fail(worker.failInit === 'empty-message' ? '' : 'init crash'), 0);
                        }
                        else
                        {
                            setTimeout(() => worker.emit({ type: 'ready', jobId: req.jobId }), 0);
                        }

                        return;
                    }
                    if (req.type === 'decode-slice')
                    {
                        if (worker.autoRespond !== false)
                        {
                            setTimeout(() => worker.emit({
                                type: 'decoded-slice',
                                jobId: req.jobId,
                                pages: req.sliceIndex === 0
                                    ? [{ pageId: vgc.header.rootPageCount, payload: toArrayBuffer(new Uint8Array(4).fill(7)) }]
                                    : [],
                                decodeMs: 0.25,
                            }), 0);
                        }

                        return;
                    }
                    if (req.type === 'decode-root')
                    {
                        if (worker.autoRespond !== false)
                        {
                            setTimeout(() => worker.emit({
                                type: 'decoded-root',
                                jobId: req.jobId,
                                pageId: req.pageId,
                                payload: toArrayBuffer(new Uint8Array(8).fill(9)),
                                decodeMs: 0.5,
                            }), 0);
                        }
                    }
                },
                terminate: () => { terminated = true; },
            };
            const worker: ManualWorker = {
                port,
                posted,
                terminated: () => terminated,
                emit: (message) => { if (!terminated) port.onmessage?.({ data: message }); },
                fail: (message = 'worker error') => { if (!terminated) port.onerror?.({ message }); },
                autoRespond: true,
            };

            configure?.(worker, workers.length);
            workers.push(worker);

            return port;
        };

        return { createWorker, workers };
    }

    async function waitUntil(condition: () => boolean, timeoutMs = 3000): Promise<void>
    {
        const deadline = performance.now() + timeoutMs;

        while (!condition())
        {
            if (performance.now() > deadline) throw new Error('waitUntil timeout');
            await sleep(2);
        }
    }

    it('postMessage 抛错：任务拒绝并重建 Worker，后续任务恢复', async () =>
    {
        const factory = createManualWorkerFactory((worker, index) =>
        {
            worker.throwOnPost = index === 0;
        });
        const pool = createWorkerDecodePool({ workerCount: 1, createWorker: factory.createWorker });

        await pool.initAsset(vgc);
        await expect(pool.decodeSlice(0, sliceBytesOf(vgcBuffer, vgc, 0))).rejects.toThrow(/派发任务失败/);
        expect(pool.stats().workerErrors).toBeGreaterThanOrEqual(1);
        await waitUntil(() => pool.stats().activeWorkers === 1 && pool.stats().workerRestarts >= 1);
        const result = await pool.decodeSlice(0, sliceBytesOf(vgcBuffer, vgc, 0));

        expect(result.mode).toBe('worker');
        expect(result.pages[0].payload.byteLength).toBe(4);
        expect(pool.stats().workerJobs).toBe(1);
        pool.dispose();
    });

    it('Worker 初始化 onerror：允许降级切主线程；严格模式初始化失败；空消息默认文案', async () =>
    {
        // 允许降级：onerror 后切 main，后续任务主线程真实解码
        const factory = createManualWorkerFactory((worker) => { worker.failInit = true; });
        const pool = createWorkerDecodePool({ workerCount: 2, createWorker: factory.createWorker });

        await pool.initAsset(vgc);
        expect(pool.mode()).toBe('main');
        expect(pool.stats().fallbackReason).toContain('初始化失败');
        expect(pool.stats().workerErrors).toBeGreaterThanOrEqual(1);
        const mainResult = await pool.decodeSlice(0, sliceBytesOf(vgcBuffer, vgc, 0));

        expect(mainResult.mode).toBe('main');
        expect(mainResult.pages.length).toBeGreaterThan(0);
        expect(mainResult.pages[0].payload.byteLength).toBeGreaterThan(0);
        pool.dispose();
        // 严格模式：全部初始化失败 → reject
        const strictFactory = createManualWorkerFactory((worker) => { worker.failInit = 'empty-message'; });
        const strictPool = createWorkerDecodePool({
            workerCount: 1,
            createWorker: strictFactory.createWorker,
            allowMainThreadFallback: false,
        });

        await expect(strictPool.initAsset(vgc)).rejects.toThrow(/解码 Worker 初始化全部失败/);
        expect(strictPool.stats().workerErrors).toBeGreaterThanOrEqual(1);
        strictPool.dispose();
        // decodeRootPage 未初始化拒绝
        const uninitPool = createWorkerDecodePool({ workerCount: 0 });

        await expect(uninitPool.decodeRootPage(rootBytes, 0)).rejects.toThrow(/尚未初始化/);
        uninitPool.dispose();
    });

    it('在途取消后旧 Worker 迟到响应被忽略；重复 initAsset 终止旧 Worker；默认无 Worker 环境降级', async () =>
    {
        const factory = createManualWorkerFactory((worker, index) =>
        {
            if (index === 0) worker.autoRespond = false;
        });
        const pool = createWorkerDecodePool({ workerCount: 1, createWorker: factory.createWorker });

        await pool.initAsset(vgc);
        const ac = new AbortController();
        const job = pool.decodeSlice(0, sliceBytesOf(vgcBuffer, vgc, 0), { signal: ac.signal });

        await waitUntil(() => pool.stats().busyWorkers === 1);
        ac.abort();
        await expect(job).rejects.toMatchObject({ name: 'AbortError' });
        // 旧 worker 已终止；迟到响应不会抛错（直接投递到旧端口消息处理函数）
        expect(factory.workers[0].terminated()).toBe(true);
        factory.workers[0].port.onmessage?.({ data: { type: 'decoded-slice', jobId: 1, pages: [], decodeMs: 0 } } as never);
        await waitUntil(() => pool.stats().activeWorkers === 1);
        const recovered = await pool.decodeSlice(0, sliceBytesOf(vgcBuffer, vgc, 0));

        expect(recovered.mode).toBe('worker');
        // 重复 initAsset：终止旧 Worker 并重新建立
        const beforeCreated = factory.workers.length;

        await pool.initAsset(vgc);
        expect(factory.workers.length).toBe(beforeCreated + 1);
        expect(factory.workers[beforeCreated - 1].terminated()).toBe(true);
        expect(pool.stats().activeWorkers).toBe(1);
        pool.dispose();
        // Node 无 Worker 全局：默认 workerCount=0 → main
        const defaultPool = createWorkerDecodePool();

        expect(defaultPool.mode()).toBe('main');
        expect(defaultPool.stats().fallbackReason).toContain('主线程');
        await defaultPool.initAsset(vgc);
        const rootRes = await defaultPool.decodeRootPage(rootBytes, 0);

        expect(rootRes.mode).toBe('main');
        expect(rootRes.pages[0].pageId).toBe(0);
        defaultPool.dispose();
    });

    it('页级 DAG 驻留边界：父页闭包/预算截断/inFlight 排除/根页集合', () =>
    {
        const dag = buildPageDag(vgc);
        const clusters = vgc.parsed.clusters;
        let selectedCluster = -1;

        for (let c = 0; c < clusters.count; c++)
        {
            if (clusters.pageId[c] >= vgc.header.rootPageCount)
            {
                selectedCluster = c;
                break;
            }
        }
        expect(selectedCluster).toBeGreaterThanOrEqual(0);
        const plan = planResidencyForSelection(vgc, dag, [selectedCluster], { includeAncestors: true, maxPages: 0 });

        expect(plan.pages).toEqual([]);
        expect(plan.truncated).toBeGreaterThan(0);
        expect(plan.rootPages).toEqual([0]);
        expect(plan.pageSet.has(0)).toBe(true);
        // selectMissingPages：跳过已驻留与在途
        const allPages = [1, 2, 3].filter((p) => p < dag.totalPages);
        const missing = selectMissingPages(
            { pages: allPages, rootPages: [0], truncated: 0, pageSet: new Set(allPages) },
            (p) => p === allPages[0],
            new Set([allPages[1]]),
        );

        expect(missing).toEqual(allPages.slice(2));
        // 空选择/越界簇返回根页计划
        const emptyPlan = planResidencyForSelection(vgc, dag, [-1, 999, 1.5]);

        expect(emptyPlan.pages).toEqual([]);
        expect(emptyPlan.rootPages).toEqual([0]);
        // 页级图对称性：非根页均有父页或为根页
        for (let p = 0; p < dag.totalPages; p++)
        {
            expect(dag.pageLod[p]).toBe(vgc.pageEntries[p].lodLevel);
        }
        expect(dag.pageEdgeCount).toBeGreaterThanOrEqual(0);
    });
});

describe('@feng3d/virtual-mesh 流式加载器边界（mock Range fetch，无真实网络）', () =>
{
    const { buffer: vgcBuffer } = encodeVgcFromFile(small16VgmPath, 1);
    const vgc = parseVgc(toArrayBuffer(vgcBuffer));
    const decoded = decodeAllVgcPages(vgc, toArrayBuffer(vgcBuffer));

    function createRangeFetchImpl(bytes: Uint8Array, mode: { secondFull?: boolean } = {}): typeof fetch
    {
        let calls = 0;

        return (async (_input: unknown, init?: RequestInit) =>
        {
            calls++;
            const headers = (init?.headers ?? {}) as Record<string, string>;
            const range = headers.Range ?? '';
            const m = /^bytes=(\d+)-(\d+)$/.exec(range);

            if (mode.secondFull && calls >= 2)
            {
                return new Response(new Uint8Array(bytes), { status: 200 });
            }
            if (m)
            {
                const start = Number(m[1]);
                const end = Number(m[2]);

                return new Response(new Uint8Array(bytes.subarray(start, end + 1)), {
                    status: 206,
                    headers: { 'Content-Range': `bytes ${start}-${end}/${bytes.byteLength}` },
                });
            }

            return new Response(new Uint8Array(bytes), { status: 200 });
        }) as unknown as typeof fetch;
    }

    it('openVgcStreamingAsset：进度阶段/页过滤去重/缓存命中/取消/释放（主线程解码）', async () =>
    {
        const stages: string[] = [];
        const opened = await openVgcStreamingAsset({
            url: '/virtual-mesh/small_16.vgc',
            fetchImpl: createRangeFetchImpl(vgcBuffer),
            workerCount: 0,
            retryDelayMs: 0,
            onProgress: (s) => stages.push(s),
            decodedCacheBytes: 256 * 1024,
        });

        expect(opened.kind).toBe('streaming');
        if (opened.kind !== 'streaming') return;
        const asset = opened.asset;

        expect(stages).toEqual(['probe', 'bootstrap', 'bootstrap-done', 'worker-init']);
        expect(asset.kind).toBe('vgc-streaming');
        expect(asset.integrity.format).toBe('VGC1');
        expect(asset.integrity.pages).toBe(vgc.header.totalPages);
        expect(asset.dag.totalPages).toBe(vgc.header.totalPages);
        // 过滤非法/重复页 + 根页与非根页解码载荷与整包一致
        const result = await asset.fetchDecodePages([0, 1, 1, -1, 99, 1.5, 2]);

        expect(result.requested).toBe(3);
        expect(result.pages.map((p) => p.pageId).sort((a, b) => a - b)).toEqual([0, 1, 2]);
        for (const p of result.pages)
        {
            expect(arraysEqual(p.payload, decoded.payloads[p.pageId])).toBe(true);
        }
        const stats = asset.stats();

        expect(stats.worker.mode).toBe('main');
        expect(stats.decodedPages).toBeGreaterThanOrEqual(2);
        expect(stats.slices.rangeFetches).toBeGreaterThanOrEqual(1);
        // 第二次取同页命中解码缓存，不新增 Range 请求
        const reqBefore = stats.range.requests;
        const cached = await asset.fetchDecodePages([0, 1]);

        expect(cached.cacheHits).toBe(2);
        expect(asset.stats().range.requests).toBe(reqBefore);
        expect(asset.stats().cacheDecodedHits).toBeGreaterThanOrEqual(2);
        // 取消信号：预取消拒绝
        const ac = new AbortController();

        ac.abort();
        await expect(asset.fetchDecodePages([1], { signal: ac.signal })).rejects.toMatchObject({ name: 'AbortError' });
        // 空请求：返回空页集合
        const empty = await asset.fetchDecodePages([]);

        expect(empty.pages).toEqual([]);
        expect(empty.requested).toBe(0);
        // 释放不抛错
        asset.dispose();
        expect(asset.workerPool.stats().activeWorkers).toBe(0);
    });

    it('openVgcStreamingAsset：非 VGC / 第一阶段 200 / 第二阶段 200 / 404 分支', async () =>
    {
        // 非 VGC + 206 部分响应（服务端支持 Range 但资产不是 VGC）
        const vgmBytes = readFileBytes(small16VgmPath);
        const vgmOpened = await openVgcStreamingAsset({
            url: '/small_16.vgm',
            fetchImpl: async () => new Response(new Uint8Array(vgmBytes.subarray(0, VGC1_HEADER_BYTES)), {
                status: 206,
                headers: { 'Content-Range': `bytes 0-${VGC1_HEADER_BYTES - 1}/${vgmBytes.byteLength}` },
            }),
            workerCount: 0,
        });

        expect(vgmOpened.kind).toBe('fallback');
        if (vgmOpened.kind === 'fallback')
        {
            expect(vgmOpened.reason).toBe('asset-not-vgc');
            expect(vgmOpened.fullBody).toBeUndefined();
        }
        // 正常 Range 206 链路
        const fullOpened = await openVgcStreamingAsset({
            url: '/small_16.vgc',
            fetchImpl: createRangeFetchImpl(vgcBuffer),
            workerCount: 0,
        });

        expect(fullOpened.kind).toBe('streaming');
        if (fullOpened.kind === 'streaming') fullOpened.asset.dispose();
        const fullFallbackOpened = await openVgcStreamingAsset({
            url: '/small_16.vgc',
            fetchImpl: (async () => new Response(new Uint8Array(vgcBuffer), { status: 200 })) as unknown as typeof fetch,
            workerCount: 0,
        });

        expect(fullFallbackOpened.kind).toBe('fallback');
        if (fullFallbackOpened.kind === 'fallback')
        {
            expect(fullFallbackOpened.reason).toBe('range-unsupported');
            expect(fullFallbackOpened.fullBody?.byteLength).toBe(vgcBuffer.byteLength);
        }
        // 第一阶段 206、第二阶段 200 → fallback range-unsupported
        const secondFullOpened = await openVgcStreamingAsset({
            url: '/small_16.vgc',
            fetchImpl: createRangeFetchImpl(vgcBuffer, { secondFull: true }),
            workerCount: 0,
            retryDelayMs: 0,
        });

        expect(secondFullOpened.kind).toBe('fallback');
        if (secondFullOpened.kind === 'fallback')
        {
            expect(secondFullOpened.reason).toBe('range-unsupported');
            expect(secondFullOpened.fullBody?.byteLength).toBe(vgcBuffer.byteLength);
        }
        // 404 抛错
        await expect(openVgcStreamingAsset({
            url: '/missing.vgc',
            fetchImpl: (async () => new Response('missing', { status: 404 })) as unknown as typeof fetch,
            maxRetries: 0,
            retryDelayMs: 0,
        })).rejects.toThrow(/HTTP 404/);
    });
});
