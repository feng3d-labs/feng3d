/**
 * #1059 Phase C 边界/分支补充测试：
 * - `shared-gpu-page-pool` 参数校验、推荐流比例、零顶点/仅载荷页、预算耗尽/无牺牲页、引用计数、
 *   planAndEvict/淘汰/复位/统计/回读、适配器全部方法与释放；
 * - 控制器准入优先级/配额/冷却/无槽拒绝/关闭 CPU 并集等分支；
 * - 共享 Worker 池句柄 root 解码/重复 init/释放后错误/禁止降级抛错；
 * - VWP1 世界贴图缓存/未知贴图/重复 loadAllTextures/预取消/并发参数 clamp 与外部资产复用。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseVgc } from '../src/format/vgc-format';
import { decodeVgcRootPage, decodeVgcSliceRange, parseVgcCodebooks } from '../src/format/vgc-decode';
import { computePageUnpackLayout } from '../src/GPU/page-unpack';
import { createStreamingPagePool } from '../src/GPU/streaming-page-pool';
import { createSharedPagePool } from '../src/GPU/shared-page-pool';
import {
    createSharedGpuPagePool,
    createSharedGpuPagePoolAdapter,
    recommendSharedGpuStreamShares,
} from '../src/GPU/shared-gpu-page-pool';
import { createVirtualMeshStreamingController } from '../src/streaming/streaming-controller';
import { encodeFeedbackRing } from '../src/streaming/feedback-ring';
import { createSharedWorkerDecodePool } from '../src/streaming/worker-decode-pool';
import { openVwp1StreamingWorld } from '../src/streaming/world-streaming';
import { startRangeServer } from '../../../tools/vgm-offline/range-server.mjs';
import {
    createFakeWorkerFactory,
    encodeVgcFromFile,
    sliceBytesOf,
    small16VgmPath,
} from './helpers/streamingFixtures';

const testDir = dirname(fileURLToPath(import.meta.url));
const worldDemoPath = join(testDir, '..', '..', 'feng3d', 'examples', 'resources', 'virtual-mesh', 'world', 'world_demo.vwp1');

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer
{
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function arraysEqual(a: Uint8Array, b: Uint8Array): boolean
{
    if (a.byteLength !== b.byteLength) return false;
    for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;

    return true;
}

function computeSlotBytes(vgc: ReturnType<typeof parseVgc>): number
{
    let maxVerts = 1;
    let maxIndexWords = 1;

    for (let p = 0; p < vgc.header.totalPages; p++)
    {
        const layout = computePageUnpackLayout(vgc.parsed, p);

        if (layout.vertexCount > maxVerts) maxVerts = layout.vertexCount;
        if (layout.indexWordCount > maxIndexWords) maxIndexWords = layout.indexWordCount;
    }

    return vgc.header.maxPageBytes + maxVerts * 20 + maxIndexWords * 4;
}

describe('@feng3d/virtual-mesh #1059 Phase C 共享 GPU 页池边界与分支', () =>
{
    it('参数校验与 recommendSharedGpuStreamShares（空输入/最小比例/自定义块大小/自定义份额）', () =>
    {
        expect(() => createSharedGpuPagePool({ blockBytes: 0 })).toThrow(/blockBytes 非法/);
        expect(() => createSharedGpuPagePool({ blockBytes: 8 })).toThrow(/blockBytes 非法/);
        expect(() => createSharedGpuPagePool({ memoryBudgetBytes: 1024 })).toThrow(/预算非法/);
        expect(() => createSharedGpuPagePool({ maxPageBytes: 20000 })).toThrow(/maxPageBytes 非法/);
        expect(() => createSharedGpuPagePool({ streamShares: { vertex: 0.8, indices: 0.5, payload: 0.5 } })).toThrow(/streamShares 非法/);
        expect(() => createSharedGpuPagePool({ streamShares: { vertex: 0, indices: 0, payload: 0 } })).toThrow(/streamShares 非法/);

        expect(recommendSharedGpuStreamShares([])).toEqual({ vertex: 0.5, indices: 0.24, payload: 0.26 });
        expect(recommendSharedGpuStreamShares([{ vertexCount: 0, indexWordCount: 0, payloadBytes: 0 }])).toEqual({ vertex: 0.5, indices: 0.24, payload: 0.26 });
        const rec = recommendSharedGpuStreamShares([
            { vertexCount: 256, indexWordCount: 1024, payloadBytes: 4096 },
            { vertexCount: 0, indexWordCount: 0, payloadBytes: 4096 },
        ], { blockBytes: 1024, minShare: 0.1 });

        expect(rec.vertex + rec.indices + rec.payload).toBeCloseTo(1, 10);
        expect(rec.vertex).toBeGreaterThanOrEqual(0.1);
        expect(rec.indices).toBeGreaterThanOrEqual(0.1);
        expect(rec.payload).toBeGreaterThanOrEqual(0.1);
        const dominant = recommendSharedGpuStreamShares([{ vertexCount: 0, indexWordCount: 0, payloadBytes: 100000 }], { minShare: 0.1 });

        expect(dominant.vertex).toBeCloseTo(0.1 / 1.2, 10);
        expect(dominant.indices).toBeCloseTo(0.1 / 1.2, 10);
        expect(dominant.payload).toBeCloseTo(1 / 1.2, 10);

        // 页大小可配置（Phase 1）：16/32/64 KiB 页默认块大小随页放大，单页载荷可完整安装
        for (const pageBytes of [16384, 32768, 65536])
        {
            const sized = createSharedGpuPagePool({ memoryBudgetMB: 2, maxPageBytes: pageBytes });
            const extent = { vertexCount: 4, indexWordCount: 4, payloadBytes: pageBytes };

            sized.registerOwner('sized', { estimatePageExtent: () => extent });
            const installed = sized.installPage('sized', 0, new Uint8Array(pageBytes), {
                frame: 0,
                vertexCount: extent.vertexCount,
                indexWordCount: extent.indexWordCount,
                payloadBytes: extent.payloadBytes,
            });

            expect(installed.ok, `maxPageBytes=${pageBytes}`).toBe(true);
            expect(installed.layout?.payloadBytes).toBe(pageBytes);
            expect(installed.layout!.payloadByteOffset % 4096).toBe(0);
        }
    });

    it('安装校验/零顶点仅载荷页/无牺牲页 budget-exhausted/引用计数保护/复位/读写回读', async () =>
    {
        const pool = createSharedGpuPagePool({
            memoryBudgetMB: 1,
            blockBytes: 4096,
            maxPageBytes: 8192,
            streamShares: { vertex: 0.5, indices: 0.25, payload: 0.25 },
        });
        const extents: Record<number, { vertexCount: number; indexWordCount: number; payloadBytes: number }> = {
            1: { vertexCount: 4, indexWordCount: 4, payloadBytes: 16 },
            2: { vertexCount: 100000, indexWordCount: 1, payloadBytes: 1 },
            3: { vertexCount: 1, indexWordCount: 1000000, payloadBytes: 1 },
            4: { vertexCount: 1, indexWordCount: 1, payloadBytes: 9000 },
        };

        pool.registerOwner('o', {
            pinnedPages: [-1, 1.5, 4],
            estimatePageExtent: (p) => extents[p] ?? null,
        });
        expect(pool.installPage('o', -1, new Uint8Array([1]), { frame: 0, vertexCount: 1, indexWordCount: 1 }).reason).toBe('invalid-page-id');
        expect(pool.installPage('', 0, new Uint8Array([1]), { frame: 0, vertexCount: 1, indexWordCount: 1 }).reason).toBe('invalid-page-id');
        expect(pool.installPage('o', 0, new Uint8Array(0), { frame: 0, vertexCount: 1, indexWordCount: 1 }).reason).toBe('empty-payload');
        expect(pool.installPage('o', 0, new Uint8Array(9000), { frame: 0, vertexCount: 1, indexWordCount: 1 }).reason).toBe('payload-too-large');
        expect(pool.installPage('o', 0, new Uint8Array(4), { frame: 0, vertexCount: 100000, indexWordCount: 1 }).reason).toBe('budget-exhausted');
        expect(pool.installPage('o', 0, new Uint8Array(4), { frame: 0, vertexCount: 0, indexWordCount: 1000000 }).reason).toBe('budget-exhausted');
        expect(pool.installPage('o', 0, new Uint8Array(4), { frame: 0, vertexCount: 0, indexWordCount: 0, payloadBytes: 1_000_000 }).reason).toBe('budget-exhausted');

        const zeroPayload = new Uint8Array([1, 2, 3, 4]);
        const rZero = pool.installPage('o', 5, zeroPayload, { frame: 1, vertexCount: 0, indexWordCount: 0, payloadBytes: 4 });

        expect(rZero.ok).toBe(true);
        expect(rZero.layout!.vertBase).toBe(0);
        expect(rZero.layout!.indexBaseWord).toBe(0);
        expect(rZero.layout!.vertexBlockCount).toBe(0);
        const rReuse = pool.installPage('o', 5, zeroPayload, { frame: 2, vertexCount: 0, indexWordCount: 0 });

        expect(rReuse.ok && rReuse.reused).toBe(true);
        const fb = pool.applyFeedback('o', [5, 5, -1, 1.5, 77], 3);

        expect(fb.hits).toBe(1);
        expect(fb.misses).toBe(1);
        expect(fb.missingPages).toEqual([77]);
        expect(pool.touch('o', 5, 4)).toBe(true);
        expect(pool.touch('o', 77, 4)).toBe(false);
        expect(pool.isResident('o', 5)).toBe(true);
        expect(pool.getLayout('o', 5)).toBeTruthy();
        expect(pool.getLayout('o', 77)).toBeNull();
        expect(pool.residentPagesOf('o')).toEqual([5]);
        expect(pool.stats().hitRate).toBeGreaterThan(0);

        const layout = rZero.layout!;
        const idxBytes = new Uint8Array([7, 8, 9, 10]);

        pool.writeStream('indices', layout.indicesByteOffset, idxBytes);
        pool.writeStream('vertexNormal', layout.vertexNormalByteOffset, new Uint8Array([11, 12]));
        const readIdx = await pool.readStreamBytes('indices', layout.indicesByteOffset, 4);
        const readNormal = await pool.readStreamBytes('vertexNormal', layout.vertexNormalByteOffset, 2);

        expect(arraysEqual(readIdx, idxBytes)).toBe(true);
        expect(arraysEqual(readNormal, new Uint8Array([11, 12]))).toBe(true);

        const plan = pool.planAndEvict('o', [5, 77, 2, 3, 1, 1], 10, new Set([5]));

        expect(plan.requests).toEqual([1]);
        expect(plan.deferred).toBeGreaterThanOrEqual(3);
        expect(pool.evictPage('o', 999)).toBe(false);
        expect(() => pool.acquire('o', -1, 'bad')).toThrow(/非法页号/);
        expect(pool.acquire('o', 1, 'r1')).toBe(1);
        expect(pool.acquire('o', 1, 'r1')).toBe(1);
        expect(pool.acquire('o', 1, 'r2')).toBe(2);
        expect(pool.refCount('o', 1)).toBe(2);
        expect(pool.releaseRefOwner('r1')).toEqual([]);
        expect(pool.releaseRefOwner('r2')).toEqual(['o#1']);
        expect(pool.releaseRefOwner('missing')).toEqual([]);
        // 引用保护/手动淘汰
        expect(pool.evictPage('o', 5, 'manual', 11)).toBe(true);
        expect(pool.evictLRU('o', 0)).toEqual([]);
        expect(pool.evictLRU('o', -1)).toEqual([]);
        // 清理 owner 与其引用
        pool.acquire('o', 1, 'r3');
        pool.unregisterOwner('o');
        expect(pool.stats().residentPages).toBe(0);
        expect(pool.refCount('o', 1)).toBe(0);
        pool.unregisterOwner('o');
        // reset 保留哑页块并重置 owner 计数
        pool.registerOwner('o', { estimatePageExtent: () => ({ vertexCount: 4, indexWordCount: 4, payloadBytes: 4 }) });
        expect(pool.installPage('o', 0, new Uint8Array(4), { frame: 0, vertexCount: 4, indexWordCount: 4 }).ok).toBe(true);
        pool.reset();
        const st = pool.stats();

        expect(st.residentPages).toBe(0);
        expect(st.vertex.usedBlocks).toBe(1);
        expect(st.indices.usedBlocks).toBe(1);
        expect(st.payload.usedBlocks).toBe(1);
        expect(st.evictionReasons.reset).toBeGreaterThan(0);
        expect(pool.installPage('o', 0, new Uint8Array(4), { frame: 1, vertexCount: 4, indexWordCount: 4 }).ok).toBe(true);
        pool.dispose();
        pool.dispose();
        expect(pool.installPage('o', 1, new Uint8Array(4), { frame: 2, vertexCount: 4, indexWordCount: 4 }).reason).toBe('disposed');
    });

    it('小预算填满：pinned 无牺牲页 budget-exhausted / planAndEvict 延迟 / 复位后可再次安装', () =>
    {
        const tiny = createSharedGpuPagePool({
            memoryBudgetBytes: 64 * 1024,
            blockBytes: 4096,
            maxPageBytes: 16384,
            streamShares: { vertex: 0.5, indices: 0.25, payload: 0.25 },
        });

        tiny.registerOwner('t', {
            pinnedPages: [0],
            estimatePageExtent: () => ({ vertexCount: 256, indexWordCount: 1024, payloadBytes: 16 }),
        });
        // 保留哑页块 0 后：vertex 5 块=1280 顶点、indices 3 块=3072 词、payload 3 块=12288 B
        const full = tiny.installPage('t', 0, new Uint8Array(12288), {
            frame: 0,
            vertexCount: 1280,
            indexWordCount: 3072,
            payloadBytes: 12288,
            pinned: true,
        });

        expect(full.ok).toBe(true);
        const blocked = tiny.installPage('t', 1, new Uint8Array(16), {
            frame: 1,
            vertexCount: 256,
            indexWordCount: 1024,
            payloadBytes: 16,
        });

        expect(blocked.ok).toBe(false);
        expect(blocked.reason).toBe('budget-exhausted');
        const planBlocked = tiny.planAndEvict('t', [1], 2);

        expect(planBlocked.requests).toEqual([]);
        expect(planBlocked.deferred).toBe(1);
        expect(tiny.stats().budgetExhausted).toBeGreaterThan(0);
        expect(tiny.evictPage('t', 0)).toBe(false);
        tiny.reset();
        expect(tiny.stats().residentPages).toBe(0);
        expect(tiny.installPage('t', 0, new Uint8Array(12288), {
            frame: 3,
            vertexCount: 1280,
            indexWordCount: 3072,
            payloadBytes: 12288,
            pinned: true,
        }).ok).toBe(true);
        tiny.dispose();
    });

    it('适配器：全部方法/自动 ownerId/映射淘汰/未知 extent 回退/释放幂等/统计回退', () =>
    {
        const shared = createSharedGpuPagePool({
            memoryBudgetBytes: 64 * 1024,
            blockBytes: 4096,
            maxPageBytes: 16384,
            streamShares: { vertex: 0.5, indices: 0.25, payload: 0.25 },
        });
        const adapterA = createSharedGpuPagePoolAdapter(shared, {
            ownerId: 'A',
            pinnedPages: [0],
            estimatePageExtent: (p) =>
            {
                if (p === 0) return { vertexCount: 4, indexWordCount: 4, payloadBytes: 4 };
                if (p === 1) return { vertexCount: 5000, indexWordCount: 4, payloadBytes: 4 };

                return null;
            },
            slotBytes: 128,
            maxPageBytes: 16384,
        });

        expect(adapterA.ownerId).toBe('A');
        expect(adapterA.assetId).toBe('A');
        expect(adapterA.pinnedPages()).toEqual([0]);
        expect(adapterA.isResident(0)).toBe(false);
        expect(adapterA.getSlot(0)).toBe(-1);
        expect(adapterA.residentPages()).toEqual([]);
        expect(adapterA.stats().residentSlots).toBe(0);
        const r0 = adapterA.installPage(0, new Uint8Array(4), { frame: 0, lodLevel: 1, clusterStart: 2, clusterCount: 3, pinned: true });

        expect(r0.ok).toBe(true);
        expect(r0.reused).toBe(false);
        expect(adapterA.getSlot(0)).toBeGreaterThanOrEqual(1);
        expect(adapterA.stats().pinnedSlots).toBe(1);
        // 未提供 extent 的页走 0 顶点/0 索引回退
        const r2 = adapterA.installPage(2, new Uint8Array(4), { frame: 1 });

        expect(r2.ok).toBe(true);
        const adapterB = createSharedGpuPagePoolAdapter(shared, {
            estimatePageExtent: () => ({ vertexCount: 4, indexWordCount: 4, payloadBytes: 4 }),
        });

        expect(adapterB.ownerId.startsWith('shared-owner-')).toBe(true);
        expect(adapterB.installPage(0, new Uint8Array(4), { frame: 2 }).ok).toBe(true);
        // 超出流容量 → 安装失败 budget-exhausted
        const rOversize = adapterA.installPage(1, new Uint8Array(4), { frame: 3 });

        expect(rOversize.ok).toBe(false);
        expect(rOversize.reason).toBe('budget-exhausted');
        const fb = adapterA.applyFeedback([0, 2, 3], 5);

        expect(fb.hits).toBe(2);
        expect(fb.misses).toBe(1);
        expect(adapterA.touch(0, 6)).toBe(true);
        expect(adapterA.touch(9, 6)).toBe(false);
        const plan = adapterA.planAndEvict([1, 2, 3], 7);

        expect(plan.requests).toEqual([]);
        expect(plan.deferred).toBe(2);
        expect(adapterA.evictPage(99)).toBe(false);
        expect(adapterA.evictLRU(0)).toEqual([]);
        // B 触发 LRU 淘汰 A 的非 pinned 页 → 本地映射为空数组（全局统计仍计入）
        const evForeign = adapterB.evictLRU(10, new Set(), 8);

        expect(Array.isArray(evForeign)).toBe(true);
        expect(shared.stats().evictions).toBeGreaterThan(0);
        adapterA.reset();
        expect(adapterA.residentPages()).toEqual([]);
        // 适配器查询方法与其他 owner 的本地淘汰映射
        expect(adapterA.getPageLayout(0)).toBeNull();
        expect(adapterA.getSharedStats().owners).toBeGreaterThan(0);
        expect(adapterA.stats().hitRate).toBeGreaterThanOrEqual(0);
        const adapterC = createSharedGpuPagePoolAdapter(shared, {
            ownerId: 'C',
            estimatePageExtent: () => ({ vertexCount: 4, indexWordCount: 4, payloadBytes: 4 }),
        });

        expect(adapterC.installPage(5, new Uint8Array(4), { frame: 9 }).ok).toBe(true);
        expect(adapterC.installPage(6, new Uint8Array(4), { frame: 9 }).ok).toBe(true);
        const evC = adapterC.evictLRU(10, new Set(), 10);

        expect(evC).toContain(5);
        expect(evC).toContain(6);
        adapterC.dispose();
        adapterB.dispose();
        adapterB.dispose();
        const stB = adapterB.stats();

        expect(stB.residentSlots).toBe(0);
        expect(stB.evictionReasons).toBeTruthy();
        adapterA.dispose();
        adapterA.dispose();
        shared.dispose();
    });

    it('SharedPagePool 补充 API：acquirePages/evictLRU/getBlockRange/residentKeys/residentPagesOf/引用释放', () =>
    {
        const pool = createSharedPagePool({ memoryBudgetBytes: 4 * 4096, blockBytes: 4096 });

        expect(pool.isResident('a', 0)).toBe(false);
        expect(pool.isReferenced('a', 0)).toBe(false);
        expect(pool.refCount('a', 0)).toBe(0);
        expect(pool.getBlockRange('a', 0)).toBeNull();
        expect(pool.acquirePages('owner1', [{ assetId: 'a', pageId: 0 }, { assetId: 'a', pageId: 1 }])).toBe(2);
        expect(pool.acquire('a', 0, 'owner1')).toBe(1);
        expect(pool.refCount('a', 0)).toBe(1);
        expect(pool.isReferenced('a', 0)).toBe(true);
        const r0 = pool.installPage('a', 0, new Uint8Array(16), { frame: 0, pinned: true });

        expect(r0.ok).toBe(true);
        expect(pool.getBlockRange('a', 0)!.blockStart).toBe(r0.blockStart);
        expect(pool.residentKeys()).toEqual(['a#0']);
        expect(pool.residentPagesOf('a')).toEqual([0]);
        expect(pool.installPage('a', 1, new Uint8Array(16), { frame: 1 }).ok).toBe(true);
        expect(pool.acquire('a', 0, 'owner2')).toBe(2);
        expect(pool.stats().sharedPageHits).toBeGreaterThan(0);
        expect(pool.releaseOwner('owner2')).toEqual([]);
        // 受保护键不淘汰
        expect(pool.evictLRU(5, new Set(['a#1']), 2)).toEqual([]);
        expect(pool.releaseOwner('owner1')).toEqual(['a#0', 'a#1']);
        expect(pool.evictLRU(5, undefined, 3)).toEqual(['a#1']);
        expect(pool.evictPage('a', 0, 'manual', 4)).toBe(false);
        pool.reset();
        expect(pool.stats().residentPages).toBe(0);
    });
});

describe('@feng3d/virtual-mesh #1059 Phase C 控制器准入/ring 边界分支', () =>
{
    const assets: Array<{ dispose: () => void }> = [];

    afterEach(() =>
    {
        while (assets.length > 0) assets.pop()!.dispose();
    });

    function makeFakeAsset(vgc: ReturnType<typeof parseVgc>, oversizePayload = false)
    {
        return {
            vgc,
            dag: null as never,
            pageCache: { get: () => undefined, put: () => true, stats: () => ({}), clear: () => {} },
            workerPool: { stats: () => ({ workerCount: 0 }) },
            fetchDecodePages: async (pages: readonly number[]) => ({
                pages: pages.map((pageId) => ({
                    pageId,
                    payload: new Uint8Array(oversizePayload && pageId !== 0 ? vgc.header.maxPageBytes + 4 : 16),
                })),
                requested: pages.length,
                cacheHits: 0,
                slicesRequested: 0,
                slicesDecoded: 0,
                decodeMs: 0,
                roundTripMs: 0,
                mainThreadDecodeMs: 0,
            }),
            dispose: () => {},
        } as never;
    }

    it('准入优先级 page-id/none/配额/关闭需求保护/冷却 0 与冷却跳过', async () =>
    {
        const { buffer } = encodeVgcFromFile(small16VgmPath, 1);
        const vgc = parseVgc(toArrayBuffer(buffer));
        const slotBytes = computeSlotBytes(vgc);
        const totalPages = vgc.header.totalPages;
        const demand = Array.from({ length: totalPages - 1 }, (_, i) => i + 1);
        for (const prioritize of ['page-id', 'none'] as const)
        {
            const pool = createStreamingPagePool({
                memoryBudgetMB: (slotBytes * 3) / (1024 * 1024),
                slotBytes,
                maxPageBytes: vgc.header.maxPageBytes,
                pinnedPages: [0],
            });
            const controller = createVirtualMeshStreamingController({
                asset: makeFakeAsset(vgc),
                pool,
                readFeedbackRing: async () => encodeFeedbackRing(demand, Math.max(64, totalPages)).ring,
                feedbackIntervalFrames: 1,
                maxConcurrentSlices: 2,
                disposeAssetOnDispose: false,
                admissionControl: {
                    enabled: true,
                    protectDemand: false,
                    evictionCooldownFrames: 0,
                    maxRequestsPerPump: 1,
                    prioritize,
                },
            });

            await controller.init();
            for (let i = 0; i < 3; i++) await controller.pumpOnce({ forceFeedback: true });
            const s = controller.stats();

            expect(s.admissionEnabled).toBe(true);
            expect(s.admissionFrames).toBe(3);
            expect(s.admissionAdmitted).toBeGreaterThanOrEqual(1);
            expect(s.converged).toBe(false);
            controller.dispose();
        }
        // 安装失败（载荷超限）→ pagesRejectedBudget / admissionRejectedNoSlot；下一轮冷却跳过
        const pool = createStreamingPagePool({
            memoryBudgetMB: 1,
            slotBytes,
            maxPageBytes: vgc.header.maxPageBytes,
            pinnedPages: [0],
        });
        const controller = createVirtualMeshStreamingController({
            asset: makeFakeAsset(vgc, true),
            pool,
            readFeedbackRing: () => Promise.resolve(encodeFeedbackRing(demand, Math.max(64, totalPages)).ring),
            feedbackIntervalFrames: 1,
            maxConcurrentSlices: 2,
            disposeAssetOnDispose: false,
            admissionControl: { enabled: true, evictionCooldownFrames: 10, protectDemand: true, prioritize: 'cluster-count' },
        });

        await controller.init();
        await controller.pumpOnce({ forceFeedback: true });
        await controller.pumpOnce({ forceFeedback: true });
        const stats = controller.stats();

        expect(stats.pagesRejectedBudget).toBeGreaterThan(0);
        expect(stats.admissionRejectedNoSlot).toBeGreaterThan(0);
        expect(stats.admissionCooldownSkipped).toBeGreaterThan(0);
        controller.dispose();
    });

    it('ring 截断超容量且 feedbackOverflowCpuBlend=false 时不走 CPU 并集（保持仅 ring 解码结果）', async () =>
    {
        const { buffer } = encodeVgcFromFile(small16VgmPath, 1);
        const vgc = parseVgc(toArrayBuffer(buffer));
        const slotBytes = computeSlotBytes(vgc);
        const totalPages = vgc.header.totalPages;
        const allPages = Array.from({ length: totalPages - 1 }, (_, i) => i + 1);
        const pool = createStreamingPagePool({
            memoryBudgetMB: Math.max(1, (slotBytes * (totalPages + 2)) / (1024 * 1024)),
            slotBytes,
            maxPageBytes: vgc.header.maxPageBytes,
            pinnedPages: [0],
        });
        const controller = createVirtualMeshStreamingController({
            asset: makeFakeAsset(vgc),
            pool,
            readFeedbackRing: async () => ({ ring: encodeFeedbackRing(allPages.slice(0, 1), 4).ring, count: 100 }),
            getFeedbackRingSize: () => 4,
            getFeedbackRingCapacity: () => 4,
            applyFeedbackOverflow: () => 4,
            feedbackOverflowCpuBlend: false,
            getCpuDemandPages: () => allPages,
            feedbackIntervalFrames: 1,
            maxConcurrentSlices: 2,
            disposeAssetOnDispose: false,
        });

        await controller.pumpOnce({ forceFeedback: true });
        const stats = controller.stats();

        expect(stats.feedbackRingOverflowFrames).toBe(1);
        expect(stats.feedbackRingExpansions).toBe(0);
        expect(stats.feedbackCpuBlendFrames).toBe(0);
        expect(stats.feedbackCpuBlendTouches).toBe(0);
        expect(stats.feedbackMaxFeedbackCount).toBe(100);
        controller.dispose();
    });

    it('waitForConverged 轮询间隔分支（未收敛时按 pollIntervalMs 延迟并退出）', async () =>
    {
        const { buffer } = encodeVgcFromFile(small16VgmPath, 1);
        const vgc = parseVgc(toArrayBuffer(buffer));
        const slotBytes = computeSlotBytes(vgc);
        const totalPages = vgc.header.totalPages;
        const demand = Array.from({ length: totalPages - 1 }, (_, i) => i + 1);
        const pool = createStreamingPagePool({
            memoryBudgetMB: (slotBytes * 2.5) / (1024 * 1024),
            slotBytes,
            maxPageBytes: vgc.header.maxPageBytes,
            pinnedPages: [0],
        });
        const controller = createVirtualMeshStreamingController({
            asset: makeFakeAsset(vgc),
            pool,
            readFeedbackRing: async () => encodeFeedbackRing(demand, Math.max(64, totalPages)).ring,
            feedbackIntervalFrames: 1,
            maxConcurrentSlices: 2,
            disposeAssetOnDispose: false,
        });

        await controller.init();
        const ok = await controller.waitForConverged({ maxIterations: 2, timeoutMs: 100000, pollIntervalMs: 1 });

        expect(ok).toBe(false);
        controller.dispose();
    });
});

describe('@feng3d/virtual-mesh #1059 Phase C 共享 Worker 池与世界边界分支', () =>
{
    const tempDirs: string[] = [];
    const servers: Array<{ close: () => Promise<void> }> = [];
    const worlds: Array<{ dispose: () => void }> = [];

    afterEach(async () =>
    {
        while (worlds.length > 0) worlds.pop()!.dispose();
        while (servers.length > 0) await servers.pop()!.close();
        while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
    });

    async function serveWorld()
    {
        const worldBytes = readFileSync(worldDemoPath);
        const bytes = new Uint8Array(worldBytes.buffer, worldBytes.byteOffset, worldBytes.byteLength);
        const dir = mkdtempSync(join(tmpdir(), 'vm1059ce-'));
        const filename = 'world_demo.vwp1';

        writeFileSync(join(dir, filename), bytes);
        tempDirs.push(dir);
        const started = await startRangeServer({ root: dir, enableRange: true, queryRange: true });
        const url = `${started.url}/${filename}`;

        servers.push(started);

        return { url, bytes };
    }

    it('共享 Worker 句柄 root 解码（Worker/主线程）/重复 init/释放后错误/禁止降级抛错/缺失资产', async () =>
    {
        const { buffer } = encodeVgcFromFile(small16VgmPath, 1);
        const vgc = parseVgc(toArrayBuffer(buffer));
        const rootBytes = buffer.subarray(vgc.header.rootDataOffset, vgc.header.rootDataOffset + vgc.header.rootDataBytes);
        const expectedRoot = decodeVgcRootPage(vgc, rootBytes, 0);
        const factory = createFakeWorkerFactory({ decodeDelayMs: 0 });
        const pool = createSharedWorkerDecodePool({ workerCount: 2, createWorker: factory.createWorker });
        const handle = pool.bindAsset('assetA');

        await handle.initAsset(vgc);
        await handle.initAsset(vgc); // 重复 init 同资产不新增 Worker
        expect(factory.created()).toBe(2);
        const rootRes = await handle.decodeRootPage(rootBytes.slice(), 0);

        expect(rootRes.mode).toBe('worker');
        expect(arraysEqual(rootRes.pages[0].payload, expectedRoot)).toBe(true);
        // 未知资产 id 的句柄：初始化前解码走主线程降级并报未初始化
        const unknown = pool.bindAsset('missing');
        await expect(unknown.decodeSlice(0, buffer.slice())).rejects.toThrow(/尚未初始化/);
        await expect(pool.initAssetFor('', vgc)).rejects.toThrow(/assetId 不能为空/);
        // 释放共享池后：init / decode 拒绝
        pool.dispose();
        await expect(handle.initAsset(vgc)).rejects.toThrow(/已释放/);
        await expect(handle.decodeSlice(0, buffer.slice())).rejects.toThrow(/已释放/);
        // 主线程模式共享池 root 解码（workerCount=0）
        const mainPool = createSharedWorkerDecodePool({ workerCount: 0 });
        const mainHandle = mainPool.bindAsset('mainA');

        await mainHandle.initAsset(vgc);
        const mainRoot = await mainHandle.decodeRootPage(rootBytes.slice(), 0);

        expect(mainRoot.mode).toBe('main');
        expect(arraysEqual(mainRoot.pages[0].payload, expectedRoot)).toBe(true);
        const slice0 = sliceBytesOf(buffer, vgc, 0);
        const mainSlice = await mainHandle.decodeSlice(0, slice0.slice());
        const expectedSlice = decodeVgcSliceRange(vgc, 0, slice0, parseVgcCodebooks(vgc));

        expect(mainSlice.mode).toBe('main');
        expect(mainSlice.pages.length).toBe(expectedSlice.length);
    });

    it('共享 Worker 池禁止降级：初始化全部失败时 initAsset 抛错', async () =>
    {
        const { buffer } = encodeVgcFromFile(small16VgmPath, 1);
        const vgc = parseVgc(toArrayBuffer(buffer));
        const failingFactory = createFakeWorkerFactory({ failInit: true });
        const pool = createSharedWorkerDecodePool({
            workerCount: 1,
            createWorker: failingFactory.createWorker,
            allowMainThreadFallback: false,
        });

        await expect(pool.bindAsset('strict').initAsset(vgc)).rejects.toThrow(/初始化全部失败/);
        pool.dispose();
    });

    it('世界贴图/资产边界：openAsset 复用与未知资产/未知贴图/缓存命中/重复 loadAllTextures/预取消/并发 clamp/空取页/取消未知', async () =>
    {
        const { url } = await serveWorld();
        const opened = await openVwp1StreamingWorld({
            url,
            workerCount: 0,
            maxRetries: 0,
            retryDelayMs: 0,
            textureConcurrency: 0, // clamp 到 1
        });

        expect(opened.kind).toBe('streaming');
        if (opened.kind !== 'streaming') return;
        const world = opened.world;

        worlds.push(world);
        const assetId = world.parsed.assets[0].id;
        const existing = world.getAsset(assetId);

        expect(existing).toBeTruthy();
        expect(await world.openAsset(assetId)).toBe(existing);
        await expect(world.openAsset('missing-asset')).rejects.toThrow(/未知资产/);
        await expect(world.loadTexture('missing-texture')).rejects.toThrow(/未知贴图/);
        const entry = world.parsed.textures[0];
        const t1 = await world.loadTexture(entry.id);

        expect(await world.loadTexture(entry.id)).toBe(t1);
        expect(world.stats().textureRangeRequests).toBe(1);
        expect(world.stats().textureConcurrency).toBe(1);
        const before = world.stats().textureRangeRequests;

        await world.loadAllTextures();
        expect(world.stats().textureRangeRequests).toBe(world.parsed.textures.length);
        await world.loadAllTextures();
        expect(world.stats().textureRangeRequests).toBe(world.parsed.textures.length);
        expect(world.stats().textureRangeRequests).toBeGreaterThan(before);
        const aborted = new AbortController();

        aborted.abort();
        await expect(world.loadAllTextures({ signal: aborted.signal })).rejects.toMatchObject({ name: 'AbortError' });
        const emptyDecode = await world.fetchDecodePages([]);

        expect(emptyDecode.items).toEqual([]);
        expect(emptyDecode.pages).toEqual([]);
        expect(world.cancelAsset('nope')).toBe(false);
        expect(world.cancelAsset(assetId)).toBe(true); // 资产控制器已建立但未在途 → 标记取消
        expect(world.cancelAsset(assetId)).toBe(false); // 已取消
        const reqUnknown = await world.fetchDecodePages([{ assetId: 'nope', pageIds: [0] }]);

        expect(reqUnknown.failedAssets).toContain('nope');
        // 重复 dispose 幂等（自有共享池只 dispose 一次）
        world.dispose();
        world.dispose();
        expect(world.stats().texturesLoaded).toBe(0);
    });

    it('世界外部 AbortSignal：预取消与打开后 abort 触发资产控制器取消', async () =>
    {
        const { url } = await serveWorld();
        const pre = new AbortController();

        pre.abort();
        await expect(openVwp1StreamingWorld({ url, workerCount: 0, signal: pre.signal, maxRetries: 0 })).rejects.toMatchObject({ name: 'AbortError' });
        const ac = new AbortController();
        const opened = await openVwp1StreamingWorld({ url, workerCount: 0, signal: ac.signal, maxRetries: 0, retryDelayMs: 0 });

        expect(opened.kind).toBe('streaming');
        if (opened.kind !== 'streaming') return;
        const world = opened.world;

        worlds.push(world);
        ac.abort();
        const assetId = world.parsed.assets[0].id;

        expect(world.cancelAsset(assetId)).toBe(false); // 外部 abort 已取消
        // 资产重新打开后仍可解码/取页（错误隔离）
        const reopened = await world.openAsset(assetId);

        expect(reopened).toBeTruthy();
    });
});
