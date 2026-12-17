/**
 * #1059 Phase C 单元/集成测试：
 * - feedback ring 大场景自适应策略/上限/截断检测/扩容与 CPU 需求并集；
 * - 32 MB 类低预算 churn 准入控制/背压/可见集保护（对比无准入的淘汰与请求）；
 * - 跨 runtime 统一 GPU 4 KB 页池（统一缓冲区布局/块基址/内容/回收复用/引用计数/LRU/多 runtime 并发共享预算/无泄漏）；
 * - 跨资产共享 Worker 解码池（单池多资产句柄/位一致/降级/释放）；
 * - VWP1 世界贴图并行 Range（并发上限/峰值/顺序回退）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseVgc } from '../src/format/vgc-format';
import { decodeVgcSliceRange, parseVgcCodebooks } from '../src/format/vgc-decode';
import { computePageUnpackLayout } from '../src/GPU/page-unpack';
import { createStreamingPagePool } from '../src/GPU/streaming-page-pool';
import {
    createSharedGpuPagePool,
    createSharedGpuPagePoolAdapter,
    type SharedGpuPageExtent,
} from '../src/GPU/shared-gpu-page-pool';
import { createVirtualMeshStreamingController } from '../src/streaming/streaming-controller';
import {
    computeFeedbackRingPolicy,
    encodeFeedbackRing,
    growFeedbackRingSize,
} from '../src/streaming/feedback-ring';
import { openVgcStreamingAsset } from '../src/streaming/streaming-loader';
import { openVwp1StreamingWorld } from '../src/streaming/world-streaming';
import { createSharedWorkerDecodePool } from '../src/streaming/worker-decode-pool';
import { parseVwp1 } from '../src/world/vwp1-format';
import { startRangeServer } from '../../../tools/vgm-offline/range-server.mjs';
import {
    citadel128VgmPath,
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

function pageExtentOf(vgc: ReturnType<typeof parseVgc>, pageId: number): SharedGpuPageExtent
{
    const layout = computePageUnpackLayout(vgc.parsed, pageId);

    return {
        vertexCount: layout.vertexCount,
        indexWordCount: layout.indexWordCount,
        payloadBytes: vgc.pageEntries[pageId].decodedByteSize,
    };
}

describe('@feng3d/virtual-mesh #1059 Phase C feedback ring 自适应/上限/截断', () =>
{
    it('策略：显式固定 / 旧默认回退 / 按场景规模自适应初始值与容量上限', () =>
    {
        const explicit = computeFeedbackRingPolicy({ totalClusters: 226443, requestedSize: 4096 });

        expect(explicit).toMatchObject({ mode: 'fixed', initialSize: 4096, capacity: 4096 });
        const legacy = computeFeedbackRingPolicy({ totalClusters: 3520, adaptive: false });

        expect(legacy).toMatchObject({ mode: 'fixed', initialSize: 2048, capacity: 2048 });
        const small = computeFeedbackRingPolicy({ totalClusters: 3520 });

        expect(small.mode).toBe('adaptive');
        expect(small.initialSize).toBe(2048);
        expect(small.capacity).toBe(4096);
        // 10M+ citadel_1024：totalClusters=226,443 → 初始 32,768（覆盖默认视角 18,380 选中簇），容量上限 65,536
        const large = computeFeedbackRingPolicy({ totalClusters: 226443 });

        expect(large.initialSize).toBe(32768);
        expect(large.capacity).toBe(65536);
        // 自定义上限/下限与 64 对齐
        const capped = computeFeedbackRingPolicy({ totalClusters: 226443, maxSize: 16384 });

        expect(capped.initialSize).toBe(16384);
        expect(capped.capacity).toBe(16384);
        const tiny = computeFeedbackRingPolicy({ totalClusters: 16 });

        expect(tiny.initialSize).toBe(64);
        expect(tiny.capacity).toBe(64);
        // 非法显式值
        expect(() => computeFeedbackRingPolicy({ totalClusters: 16, requestedSize: 0 })).toThrow(/feedbackRingSize 非法/);
    });

    it('growFeedbackRingSize：未截断保持、截断翻倍/按 count 向上取 2 的幂、封顶不超容量', () =>
    {
        expect(growFeedbackRingSize(2048, 2048, 4096)).toBe(2048);
        expect(growFeedbackRingSize(2048, 2049, 65536)).toBe(4096);
        expect(growFeedbackRingSize(4096, 18380, 65536)).toBe(32768);
        expect(growFeedbackRingSize(32768, 50000, 65536)).toBe(65536);
        expect(growFeedbackRingSize(65536, 90000, 65536)).toBe(65536);
        expect(growFeedbackRingSize(1024, 5000, 2048)).toBe(2048);
        expect(growFeedbackRingSize(512, 0, 4096)).toBe(512);
    });

    it('控制器：feedbackCount 截断触发扩容回调；容量用尽后 CPU 需求并集补全，不丢页', async () =>
    {
        const { buffer } = encodeVgcFromFile(small16VgmPath, 1);
        const vgc = parseVgc(toArrayBuffer(buffer));
        const totalPages = vgc.header.totalPages;
        const slotBytes = computeSlotBytes(vgc);
        const pool = createStreamingPagePool({
            memoryBudgetMB: Math.max(1, (slotBytes * (totalPages + 2)) / (1024 * 1024)),
            slotBytes,
            maxPageBytes: vgc.header.maxPageBytes,
            pinnedPages: [0],
        });
        // 轻量假资产：不需要网络，只验证控制器需求/扩容逻辑
        const asset = {
            vgc,
            dag: null as never,
            pageCache: { get: () => undefined, put: () => true, stats: () => ({}), clear: () => {} },
            workerPool: { stats: () => ({ workerCount: 0 }) },
            fetchDecodePages: async (pages: readonly number[]) => ({
                pages: pages.map((pageId) => ({ pageId, payload: new Uint8Array(vgc.header.maxPageBytes) })),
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
        const allPages = Array.from({ length: totalPages - 1 }, (_, i) => i + 1);
        let currentSize = 4;
        const capacity = 8;
        const overflowCalls: number[] = [];
        const reads: Array<{ ring: Uint32Array; count: number }> = [];
        let readCount = 0;
        const controller = createVirtualMeshStreamingController({
            asset,
            pool,
            readFeedbackRing: async () =>
            {
                readCount++;
                // 第 1 次：count=6 > 当前 4（应扩容到 8）；第 2 次：count=12 > 容量 8 且 ring 仅含 1 页（应 CPU 并集补全其余页）
                const count = readCount === 1 ? 6 : 12;
                const ringPages = readCount === 1
                    ? allPages.slice(0, Math.min(allPages.length, capacity))
                    : allPages.slice(0, 1);
                const encoded = encodeFeedbackRing(ringPages, capacity);

                reads.push({ ring: encoded.ring, count });

                return { ring: encoded.ring, count };
            },
            getFeedbackRingSize: () => currentSize,
            getFeedbackRingCapacity: () => capacity,
            applyFeedbackOverflow: (info) =>
            {
                overflowCalls.push(info.count);
                currentSize = info.suggestedSize > currentSize ? Math.min(capacity, info.suggestedSize) : currentSize;

                return currentSize;
            },
            getCpuDemandPages: () => allPages,
            feedbackIntervalFrames: 1,
            maxConcurrentSlices: 4,
            disposeAssetOnDispose: false,
        });

        await controller.pumpOnce({ forceFeedback: true });
        let stats = controller.stats();

        expect(overflowCalls).toEqual([6]);
        expect(stats.feedbackRingOverflowFrames).toBe(1);
        expect(stats.feedbackRingExpansions).toBe(1);
        expect(stats.feedbackRingSize).toBe(8);
        expect(stats.feedbackRingCapacity).toBe(8);
        expect(stats.feedbackMaxFeedbackCount).toBe(6);
        // 第 2 次截断超过容量 → CPU 并集补全
        await controller.pumpOnce({ forceFeedback: true });
        stats = controller.stats();

        expect(overflowCalls).toEqual([6, 12]);
        expect(stats.feedbackRingOverflowFrames).toBe(2);
        expect(stats.feedbackCpuBlendFrames).toBeGreaterThanOrEqual(1);
        expect(stats.feedbackMaxFeedbackCount).toBe(12);
        expect(stats.feedbackCpuBlendTouches).toBeGreaterThan(0);
        // CPU 并集后本帧 touches 应覆盖全部需求页（非仅容量内页）
        expect(stats.feedbackTouches).toBeGreaterThanOrEqual(allPages.length);
        controller.dispose();
    });
});

describe('@feng3d/virtual-mesh #1059 Phase C 低预算准入控制与 churn 抑制', () =>
{
    const tempDirs: string[] = [];
    const servers: Array<{ close: () => Promise<void> }> = [];
    const assets: Array<{ dispose: () => void }> = [];

    afterEach(async () =>
    {
        while (assets.length > 0) assets.pop()!.dispose();
        while (servers.length > 0) await servers.pop()!.close();
        while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
    });

    async function serveAsset(bytes: Uint8Array, filename = 'asset.vgc')
    {
        const dir = mkdtempSync(join(tmpdir(), 'vm1059c-'));
        writeFileSync(join(dir, filename), bytes);
        tempDirs.push(dir);
        const started = await startRangeServer({ root: dir, enableRange: true, queryRange: true });

        servers.push(started);

        return { url: `${started.url}/${filename}` };
    }

    it('需求 > 容量：准入/可见集保护抑制淘汰与重复请求（0 新增淘汰/请求、覆盖稳定、如实未收敛）', async () =>
    {
        const { buffer } = encodeVgcFromFile(small16VgmPath, 1);
        const vgc = parseVgc(toArrayBuffer(buffer));
        const totalPages = vgc.header.totalPages;
        const slotBytes = computeSlotBytes(vgc);
        const budgetMB = (slotBytes * 2.5) / (1024 * 1024);
        const width = 2;
        const { url } = await serveAsset(buffer, 'small_16.vgc');

        async function run(admission: boolean)
        {
            const factory = createFakeWorkerFactory({ decodeDelayMs: 0 });
            const opened = await openVgcStreamingAsset({
                url,
                workerCount: width,
                createWorker: factory.createWorker,
                maxRetries: 0,
                retryDelayMs: 0,
                decodedCacheBytes: 0,
            });

            expect(opened.kind).toBe('streaming');
            if (opened.kind !== 'streaming') throw new Error('streaming open failed');
            const asset = opened.asset;

            assets.push(asset);
            const pool = createStreamingPagePool({
                memoryBudgetMB: budgetMB,
                slotBytes,
                maxPageBytes: vgc.header.maxPageBytes,
                pinnedPages: [0],
            });
            const demand = Array.from({ length: totalPages - 1 }, (_, i) => i + 1);
            const controller = createVirtualMeshStreamingController({
                asset,
                pool,
                readFeedbackRing: async () => encodeFeedbackRing(demand, Math.max(64, totalPages)).ring,
                feedbackIntervalFrames: 1,
                maxConcurrentSlices: 4,
                disposeAssetOnDispose: false,
                admissionControl: admission
                    ? { enabled: true, protectDemand: true, evictionCooldownFrames: 30, prioritize: 'cluster-count' }
                    : undefined,
            });

            await controller.init();
            for (let i = 0; i < 5; i++) await controller.pumpOnce({ forceFeedback: true });
            const stats = controller.stats();
            const poolStats = pool.stats();

            controller.dispose();

            return { stats, poolStats };
        }

        const baseline = await run(false);
        const admitted = await run(true);

        // 无准入：需求超容量导致反复淘汰/重取
        expect(baseline.poolStats.evictions).toBeGreaterThan(0);
        expect(baseline.poolStats.installs).toBeGreaterThan(poolCapacityFor(budgetMB, slotBytes));
        expect(baseline.stats.converged).toBe(false);
        // 准入：只装载可容纳的可见集，之后无 churn（无新增淘汰/无新增请求），稳定未收敛并给出覆盖率
        const cap = Math.floor((budgetMB * 1024 * 1024) / slotBytes);

        expect(cap).toBeGreaterThanOrEqual(2);
        expect(admitted.stats.admissionEnabled).toBe(true);
        expect(admitted.stats.admissionFrames).toBe(5);
        expect(admitted.stats.admissionAdmitted).toBeLessThanOrEqual(totalPages - 1);
        expect(admitted.poolStats.evictions).toBe(0);
        expect(admitted.poolStats.installs).toBeLessThanOrEqual(cap);
        expect(admitted.stats.admissionDeferred).toBeGreaterThan(0);
        expect(admitted.stats.converged).toBe(false);
        expect(admitted.stats.lastDemandResidentPages).toBeGreaterThan(0);
        expect(admitted.stats.lastDemandCoverage).toBeGreaterThan(0);
        expect(admitted.stats.lastDemandCoverage).toBeLessThan(1);
        expect(admitted.stats.admissionAdmitted).toBe(admitted.stats.lastDemandResidentPages);
    });
});

function poolCapacityFor(budgetMB: number, slotBytes: number): number
{
    return Math.floor((budgetMB * 1024 * 1024) / slotBytes);
}

describe('@feng3d/virtual-mesh #1059 Phase C 跨 runtime 统一 GPU 4 KB 页池', () =>
{
    it('统一缓冲区布局/块基址/内容正确性/淘汰复用/引用计数/多 owner 共享预算/无泄漏', async () =>
    {
        const { buffer } = encodeVgcFromFile(citadel128VgmPath, 4);
        const vgc = parseVgc(toArrayBuffer(buffer));
        const totalPages = vgc.header.totalPages;
        const shared = createSharedGpuPagePool({
            memoryBudgetMB: 4,
            maxPageBytes: vgc.header.maxPageBytes,
        });

        expect(shared.owner).toBe('memory');
        const s0 = shared.stats();

        // 各流容量 4 KB 对齐且 sum = 实际 GPU 缓冲字节；pos:normal = 4:1
        expect(s0.gpuBuffers.vertexPosBytes % 4096).toBe(0);
        expect(s0.gpuBuffers.vertexNormalBytes * 4).toBe(s0.gpuBuffers.vertexPosBytes);
        expect(s0.gpuBuffers.indicesBytes % 4096).toBe(0);
        expect(s0.gpuBuffers.payloadBytes % 4096).toBe(0);
        expect(s0.gpuBuffers.totalBytes).toBeLessThanOrEqual(shared.budgetBytes);
        // 三条流各自保留 1 块全零哑页
        expect(s0.vertex.usedBlocks).toBe(1);
        expect(s0.indices.usedBlocks).toBe(1);
        expect(s0.payload.usedBlocks).toBe(1);

        const ownerA = 'runtimeA';
        const ownerB = 'runtimeB';
        const uploadsA: number[] = [];
        const evictionsA: number[] = [];

        shared.registerOwner(ownerA, {
            pinnedPages: [0],
            estimatePageExtent: (p) => pageExtentOf(vgc, p),
            onUpload: (e) =>
            {
                uploadsA.push(e.pageId);
                // 写入确定性内容以验证块偏移/内容/复用
                const vp = new Float32Array(e.layout.vertexCount * 4);
                const vn = new Uint32Array(e.layout.vertexCount);
                const ix = new Uint32Array(e.layout.indexWordCount);

                for (let i = 0; i < vp.length; i++) vp[i] = e.pageId + i * 0.25;
                for (let i = 0; i < vn.length; i++) vn[i] = (e.pageId * 1000 + i) >>> 0;
                for (let i = 0; i < ix.length; i++) ix[i] = (e.pageId * 100 + i) >>> 0;
                shared.writeStream('vertexPos', e.layout.vertexPosByteOffset, vp);
                shared.writeStream('vertexNormal', e.layout.vertexNormalByteOffset, vn);
                shared.writeStream('indices', e.layout.indicesByteOffset, ix);
                shared.writeStream('payload', e.layout.payloadByteOffset, e.payload);
            },
            onEvict: (e) => evictionsA.push(e.pageId),
        });
        shared.registerOwner(ownerB, {
            pinnedPages: [0],
            estimatePageExtent: (p) => pageExtentOf(vgc, p),
            onUpload: (e) =>
            {
                const vp = new Float32Array(e.layout.vertexCount * 4);

                vp.fill(e.pageId);
                shared.writeStream('vertexPos', e.layout.vertexPosByteOffset, vp);
            },
        });

        const page0Payload = new Uint8Array(vgc.pageEntries[0].decodedByteSize);

        page0Payload.fill(0xab);
        const r0 = shared.installPage(ownerA, 0, page0Payload, {
            frame: 0,
            vertexCount: pageExtentOf(vgc, 0).vertexCount,
            indexWordCount: pageExtentOf(vgc, 0).indexWordCount,
            pinned: true,
        });

        expect(r0.ok).toBe(true);
        expect(r0.layout).toBeTruthy();
        // 魔数/布局关系：vertBase*16 = vertexPosByteOffset；vertBase*4 = vertexNormalByteOffset；indexBaseWord*4 = indicesByteOffset
        const l0 = r0.layout!;

        expect(l0.vertBase * 16).toBe(l0.vertexPosByteOffset);
        expect(l0.vertBase * 4).toBe(l0.vertexNormalByteOffset);
        expect(l0.indexBaseWord * 4).toBe(l0.indicesByteOffset);
        expect(l0.payloadByteOffset).toBe(l0.payloadBlockStart * 4096);
        // 保留块 0 为哑页，因此首分配从块 1 开始
        expect(l0.vertexBlockStart).toBeGreaterThanOrEqual(1);
        expect(l0.indexBlockStart).toBeGreaterThanOrEqual(1);
        // 内容回读正确
        const payloadRead = await shared.readStreamBytes('payload', l0.payloadByteOffset, page0Payload.byteLength);

        expect(arraysEqual(payloadRead, page0Payload)).toBe(true);
        const vpRead = await shared.readStreamBytes('vertexPos', l0.vertexPosByteOffset, l0.vertexCount * 16);

        expect(new Float32Array(vpRead.buffer, vpRead.byteOffset, 4)[0]).toBe(0);

        // 安装 ownerB 的页：与 ownerA 页块不重叠、共享同一缓冲区预算
        const pB = 1;
        const extB = pageExtentOf(vgc, pB);
        const payloadB = new Uint8Array(vgc.pageEntries[pB].decodedByteSize);

        payloadB.fill(0x42);
        const rB = shared.installPage(ownerB, pB, payloadB, {
            frame: 1,
            vertexCount: extB.vertexCount,
            indexWordCount: extB.indexWordCount,
        });

        expect(rB.ok).toBe(true);
        expect(rB.layout!.vertexBlockStart).not.toBe(l0.vertexBlockStart);
        expect(shared.stats().perOwner[ownerA].residentPages).toBe(1);
        expect(shared.stats().perOwner[ownerB].residentPages).toBe(1);
        expect(shared.stats().residentPages).toBe(2);
        expect(shared.stats().usedBytes).toBeGreaterThan(0);
        // 根页 pinned 不可被手动淘汰；引用计数保护非 pinned 页不被 LRU 淘汰
        expect(shared.evictPage(ownerA, 0)).toBe(false);
        expect(shared.acquire(ownerB, pB, 'ref-1')).toBe(1);
        expect(shared.refCount(ownerB, pB)).toBe(1);
        expect(shared.evictLRU(ownerB, 5, undefined, 2)).toEqual([]);
        shared.releaseRefOwner('ref-1');
        expect(shared.refCount(ownerB, pB)).toBe(0);

        // 填满共享预算触发跨 owner LRU 淘汰 -> 旧页块被回收复用
        let installed = 2;
        let evictions = shared.stats().evictions;

        for (let p = 2; p < Math.min(totalPages, 120) && evictions === 0; p++)
        {
            const ext = pageExtentOf(vgc, p);
            const payload = new Uint8Array(vgc.pageEntries[p].decodedByteSize);

            payload.fill(p & 0xff);
            const owner = p % 2 === 0 ? ownerA : ownerB;
            const r = shared.installPage(owner, p, payload, {
                frame: p + 10,
                vertexCount: ext.vertexCount,
                indexWordCount: ext.indexWordCount,
            });

            expect(r.ok).toBe(true);
            installed++;
            evictions = shared.stats().evictions;
        }
        expect(evictions).toBeGreaterThan(0);
        const s1 = shared.stats();

        expect(s1.usedBytes).toBeLessThanOrEqual(s1.gpuBufferBytes);
        expect(s1.residentPages).toBeLessThan(installed);
        expect(s1.budgetExhausted).toBe(0);
        // 再次安装新页：应复用被淘汰页释放的块（不会无限增长 usedBytes）
        const pNew = totalPages - 1;
        const extNew = pageExtentOf(vgc, pNew);
        const rNew = shared.installPage(ownerA, pNew, new Uint8Array(vgc.pageEntries[pNew].decodedByteSize), {
            frame: 999,
            vertexCount: extNew.vertexCount,
            indexWordCount: extNew.indexWordCount,
        });

        expect(rNew.ok).toBe(true);
        // 写入新内容后从复用块读回正确（内容不串页）
        const vpNew = new Float32Array(extNew.vertexCount * 4);

        vpNew.fill(777);
        shared.writeStream('vertexPos', rNew.layout!.vertexPosByteOffset, vpNew);
        const readNew = await shared.readStreamBytes('vertexPos', rNew.layout!.vertexPosByteOffset, extNew.vertexCount * 16);

        expect(new Float32Array(readNew.buffer, readNew.byteOffset, 4)[0]).toBe(777);

        // 释放 owner：仅保留哑页块，无泄漏
        shared.unregisterOwner(ownerA);
        shared.unregisterOwner(ownerB);
        const sEnd = shared.stats();

        expect(sEnd.residentPages).toBe(0);
        expect(sEnd.vertex.usedBlocks).toBe(1);
        expect(sEnd.indices.usedBlocks).toBe(1);
        expect(sEnd.payload.usedBlocks).toBe(1);
        expect(sEnd.usedBytes).toBeLessThanOrEqual(3 * (4096 + 4096 + 4096));
        // 池释放幂等
        shared.dispose();
        shared.dispose();
        expect(shared.stats().residentPages).toBe(0);
    });

    it('适配器 + 双 runtime 控制器并发流式：共享预算内收敛、块偏移映射正确、无泄漏', async () => {
        const { buffer } = encodeVgcFromFile(small16VgmPath, 1);
        const vgc = parseVgc(toArrayBuffer(buffer));
        const totalPages = vgc.header.totalPages;
        const slotBytes = computeSlotBytes(vgc);
        const shared = createSharedGpuPagePool({
            memoryBudgetBytes: slotBytes * 16,
            maxPageBytes: vgc.header.maxPageBytes,
        });
        const poolAdapters = Array.from({ length: 2 }, (_, i) =>
        {
            const uploads: number[] = [];
            const evicts: number[] = [];
            const adapter = createSharedGpuPagePoolAdapter(shared, {
                ownerId: `runtime-${i}`,
                pinnedPages: [0],
                slotBytes,
                maxPageBytes: vgc.header.maxPageBytes,
                estimatePageExtent: (p) => pageExtentOf(vgc, p),
                onUpload: (e) =>
                {
                    uploads.push(e.pageId);
                    const l = e.layout;
                    const vp = new Float32Array(l.vertexCount * 4);

                    vp.fill(i + 1);
                    shared.writeStream('vertexPos', l.vertexPosByteOffset, vp);
                    shared.writeStream('payload', l.payloadByteOffset, e.payload);
                },
                onEvict: (e) => evicts.push(e.pageId),
            });

            return { adapter, uploads, evicts };
        });
        // 轻量假资产（共享同一 VGC 元数据，无网络）
        const makeFakeAsset = () => ({
            vgc,
            dag: null as never,
            pageCache: { get: () => undefined, put: () => true, stats: () => ({}), clear: () => {} },
            workerPool: { stats: () => ({ workerCount: 0 }) },
            fetchDecodePages: async (pages: readonly number[]) => ({
                pages: pages.map((pageId) => ({ pageId, payload: new Uint8Array(vgc.pageEntries[pageId].decodedByteSize) })),
                requested: pages.length,
                cacheHits: 0,
                slicesRequested: 0,
                slicesDecoded: 0,
                decodeMs: 0,
                roundTripMs: 0,
                mainThreadDecodeMs: 0,
            }),
            dispose: () => {},
        } as never);
        const demand = Array.from({ length: totalPages - 1 }, (_, i) => i + 1);
        const controllers = poolAdapters.map(({ adapter }) =>
        {
            let currentSize = 32;
            const controller = createVirtualMeshStreamingController({
                asset: makeFakeAsset(),
                pool: adapter,
                readFeedbackRing: async () => ({ ring: encodeFeedbackRing(demand, 32).ring, count: demand.length }),
                getFeedbackRingSize: () => currentSize,
                getFeedbackRingCapacity: () => 32,
                applyFeedbackOverflow: () => currentSize,
                feedbackIntervalFrames: 1,
                maxConcurrentSlices: 4,
                disposeAssetOnDispose: false,
            });

            return controller;
        });
        // 双 runtime 并发安装
        await Promise.all(controllers.map((c) => c.pumpOnce({ forceFeedback: true })));
        // 根页 + 需求页都装齐：两个 runtime 各自 owner 驻留同一批页号但独立块范围
        for (const { adapter } of poolAdapters)
        {
            expect(adapter.residentPages().length).toBeGreaterThan(0);
        }
        expect(shared.stats().owners).toBe(2);
        expect(shared.stats().residentPages).toBe(poolAdapters[0].adapter.residentPages().length + poolAdapters[1].adapter.residentPages().length);
        // 内容：不同 runtime 同页号写入各自块，互不覆盖
        const lA = shared.getLayout('runtime-0', 1);
        const lB = shared.getLayout('runtime-1', 1);

        expect(lA).toBeTruthy();
        expect(lB).toBeTruthy();
        if (lA && lB)
        {
            expect(lA.vertexBlockStart).not.toBe(lB.vertexBlockStart);
            const readA = await shared.readStreamBytes('vertexPos', lA.vertexPosByteOffset, 4);
            const readB = await shared.readStreamBytes('vertexPos', lB.vertexPosByteOffset, 4);

            expect(new Float32Array(readA.buffer)[0]).not.toBe(new Float32Array(readB.buffer)[0]);
        }
        // 释放 runtime0 只回收其 owner 页，runtime1 仍驻留
        poolAdapters[0].adapter.dispose();
        expect(shared.stats().perOwner['runtime-0']).toBeUndefined();
        expect(shared.stats().perOwner['runtime-1'].residentPages).toBeGreaterThan(0);
        poolAdapters[1].adapter.dispose();
        expect(shared.stats().residentPages).toBe(0);
        expect(shared.stats().vertex.usedBlocks).toBe(1);
        shared.dispose();
    });
});

describe('@feng3d/virtual-mesh #1059 Phase C 共享 Worker 解码池', () =>
{
    it('单池多资产：共享 Worker 数、按 assetId 初始化、并发解码 bit-exact、句柄释放不影响共享池', async () =>
    {
        const { buffer: vgcA } = encodeVgcFromFile(small16VgmPath, 1);
        const { buffer: vgcB } = encodeVgcFromFile(small16VgmPath, 1);
        const parsedA = parseVgc(toArrayBuffer(vgcA));
        const parsedB = parseVgc(toArrayBuffer(vgcB));
        const factory = createFakeWorkerFactory({ decodeDelayMs: 0 });
        const shared = createSharedWorkerDecodePool({ workerCount: 2, createWorker: factory.createWorker });
        const handleA = shared.bindAsset('assetA');
        const handleB = shared.bindAsset('assetB');

        await Promise.all([handleA.initAsset(parsedA), handleB.initAsset(parsedB)]);
        expect(shared.assetCount()).toBe(2);
        // 两个资产共享同一组 2 个 Worker（非每资产 2 个 = 4 个）
        expect(factory.created()).toBe(2);
        for (const w of factory.workers)
        {
            const inits = w.posted.filter((m) => m.type === 'init');

            expect(inits.length).toBe(2);
            expect(inits.map((m) => (m as { assetId?: string }).assetId).sort()).toEqual(['assetA', 'assetB']);
        }
        // 并发解码两资产同一 slice，结果与主线程解码逐字节一致
        const codebooksA = parseVgcCodebooks(parsedA);
        const codebooksB = parseVgcCodebooks(parsedB);
        const slice0A = sliceBytesOf(vgcA, parsedA, 0);
        const slice0B = sliceBytesOf(vgcB, parsedB, 0);
        const [resA, resB] = await Promise.all([
            handleA.decodeSlice(0, slice0A.slice()),
            handleB.decodeSlice(0, slice0B.slice()),
        ]);
        const expectedA = decodeVgcSliceRange(parsedA, 0, slice0A, codebooksA);
        const expectedB = decodeVgcSliceRange(parsedB, 0, slice0B, codebooksB);

        expect(resA.mode).toBe('worker');
        expect(resB.mode).toBe('worker');
        for (const p of expectedA)
        {
            const got = resA.pages.find((x) => x.pageId === p.pageId);

            expect(got).toBeTruthy();
            expect(arraysEqual(got!.payload, p.payload)).toBe(true);
        }
        for (const p of expectedB)
        {
            const got = resB.pages.find((x) => x.pageId === p.pageId);

            expect(got).toBeTruthy();
            expect(arraysEqual(got!.payload, p.payload)).toBe(true);
        }
        const stats = shared.stats();

        expect(stats.totalJobs).toBe(2);
        expect(stats.workerJobs).toBe(2);
        expect(stats.mainThreadDecodeMs).toBe(0);
        expect(stats.workerCount).toBe(2);
        // 资产句柄 dispose 不销毁共享池
        handleA.dispose();
        expect(factory.workers.every((w) => !w.terminated)).toBe(true);
        expect((await handleB.decodeSlice(0, slice0B.slice())).mode).toBe('worker');
        shared.dispose();
        expect(factory.workers.every((w) => w.terminated)).toBe(true);
    });

    it('共享池降级/回退：Worker 不可用或初始化失败时降级主线程解码（仍按 assetId 正确解码）', async () =>
    {
        const { buffer } = encodeVgcFromFile(small16VgmPath, 1);
        const parsed = parseVgc(toArrayBuffer(buffer));
        // workerCount=0（无 Worker）→ 主线程降级，多资产解码正确
        const mainPool = createSharedWorkerDecodePool({ workerCount: 0 });
        const h1 = mainPool.bindAsset('a');
        const h2 = mainPool.bindAsset('b');

        await h1.initAsset(parsed);
        await h2.initAsset(parsed);
        expect(mainPool.mode()).toBe('main');
        const slice0 = sliceBytesOf(buffer, parsed, 0);
        const result = await h1.decodeSlice(0, slice0.slice());
        const expected = decodeVgcSliceRange(parsed, 0, slice0, parseVgcCodebooks(parsed));

        expect(result.mode).toBe('main');
        expect(result.pages.length).toBe(expected.length);
        // 初始化全失败 → 允许降级时切主线程
        const failingFactory = createFakeWorkerFactory({ failInit: true });
        const failPool = createSharedWorkerDecodePool({ workerCount: 2, createWorker: failingFactory.createWorker, allowMainThreadFallback: true });
        const hA = failPool.bindAsset('assetFail');

        await hA.initAsset(parsed);
        // 等待 onerror 异步降级
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(failPool.mode()).toBe('main');
        const resFail = await hA.decodeSlice(0, slice0.slice());

        expect(resFail.mode).toBe('main');
        expect(arraysEqual(resFail.pages[0].payload, expected[0].payload)).toBe(true);
        mainPool.dispose();
        failPool.dispose();
    });

    it('世界包共享解码池 + 贴图并行 Range（峰值并发受控、可顺序回退）', async () =>
    {
        const worldBytes = readFileSync(worldDemoPath);
        const bytes = new Uint8Array(worldBytes.buffer, worldBytes.byteOffset, worldBytes.byteLength);
        const parsedWorld = parseVwp1(toArrayBuffer(bytes));
        const textureEntries = parsedWorld.textures.map((t) => ({ start: t.offset, end: t.offset + t.length }));
        const dir = mkdtempSync(join(tmpdir(), 'vm1059c-world-'));
        const filename = 'world_demo.vwp1';

        writeFileSync(join(dir, filename), bytes);
        const started = await startRangeServer({ root: dir, enableRange: true, queryRange: true });
        const url = `${started.url}/${filename}`;
        let inFlightTexture = 0;
        let peakTexture = 0;
        const nativeFetch = globalThis.fetch;

        const trackingFetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
        {
            const headers = (init?.headers ?? {}) as Record<string, string>;
            const range = headers.Range ?? headers.range;
            const m = /bytes=(\d+)-(\d+)/.exec(range ?? '');
            const start = m ? Number(m[1]) : -1;
            const isTexture = start >= 0 && textureEntries.some((t) => start >= t.start && start < t.end);

            if (!isTexture) return nativeFetch(input as any, init);
            inFlightTexture++;
            if (inFlightTexture > peakTexture) peakTexture = inFlightTexture;

            return new Promise<Response>((resolve, reject) =>
            {
                setTimeout(() =>
                {
                    nativeFetch(input as any, init).then(resolve, reject).finally(() =>
                    {
                        inFlightTexture--;
                    });
                }, 25);
            });
        }) as typeof fetch;
        const factory = createFakeWorkerFactory({ decodeDelayMs: 0 });
        const sharedPool = createSharedWorkerDecodePool({ workerCount: 2, createWorker: factory.createWorker });
        const opened = await openVwp1StreamingWorld({
            url,
            fetchImpl: trackingFetch,
            sharedWorkerPool: sharedPool,
            maxRetries: 0,
            retryDelayMs: 0,
            textureConcurrency: 4,
            maxConcurrentSlices: 2,
        });

        expect(opened.kind).toBe('streaming');
        if (opened.kind !== 'streaming') return;
        const world = opened.world;

        expect(sharedPool.assetCount()).toBe(parsedWorld.assets.length);
        expect(factory.created()).toBe(2); // 世界多资产共享同一组 2 个 Worker
        const t0 = performance.now();

        await world.loadAllTextures();
        const loadMs = performance.now() - t0;
        const stats = world.stats();

        expect(world.textures.size).toBe(parsedWorld.textures.length);
        expect(stats.textureRangeRequests).toBe(parsedWorld.textures.length);
        expect(stats.decodePoolShared).toBe(true);
        expect(stats.decodePoolWorkerCount).toBe(2);
        expect(stats.decodePoolAssetCount).toBe(parsedWorld.assets.length);
        expect(stats.textureConcurrency).toBe(4);
        expect(stats.texturePeakConcurrent).toBeGreaterThanOrEqual(2);
        expect(stats.texturePeakConcurrent).toBeLessThanOrEqual(4);
        expect(stats.textureLoadMs).toBeGreaterThan(0);
        expect(peakTexture).toBeGreaterThanOrEqual(2);
        expect(loadMs).toBeGreaterThan(0);
        // 再开一个世界复用同一共享池：不新增 Worker
        const opened2 = await openVwp1StreamingWorld({
            url,
            sharedWorkerPool: sharedPool,
            maxRetries: 0,
            retryDelayMs: 0,
            textureConcurrency: 1,
            isolateAssetErrors: true,
        });

        expect(opened2.kind).toBe('streaming');
        if (opened2.kind === 'streaming')
        {
            expect(factory.created()).toBe(2);
            const beforePeak = world.stats().texturePeakConcurrent;
            const w2 = opened2.world;

            // 顺序贴图加载：峰值并发 = 1（新世界独立统计口径；用跟踪器再次观察）
            const peakBefore = peakTexture;

            await w2.loadAllTextures();
            expect(w2.stats().textureConcurrency).toBe(1);
            expect(w2.stats().texturePeakConcurrent).toBe(1);
            expect(w2.textures.size).toBe(parsedWorld.textures.length);
            expect(peakTexture).toBeLessThanOrEqual(Math.max(peakBefore, 1));
            w2.dispose();
            expect(factory.workers.every((w) => !w.terminated)).toBe(true); // 外部共享池不被世界 dispose 销毁
            void beforePeak;
        }
        world.dispose();
        expect(world.stats().texturesLoaded).toBe(0); // dispose 清理贴图
        sharedPool.dispose();
        expect(factory.workers.every((w) => w.terminated)).toBe(true);
        await started.close();
        rmSync(dir, { recursive: true, force: true });
    });
});
