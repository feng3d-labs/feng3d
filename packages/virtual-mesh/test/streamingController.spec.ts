import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseVgc, type VgcParsed } from '../src/format/vgc-format';
import { decodeAllVgcPages, decodeVgcRootPage, decodeVgcSliceRange, parseVgcCodebooks } from '../src/format/vgc-decode';
import { computePageUnpackLayout } from '../src/GPU/page-unpack';
import { createStreamingPagePool } from '../src/GPU/streaming-page-pool';
import { encodeFeedbackRing } from '../src/streaming/feedback-ring';
import { openVgcStreamingAsset, type VgcStreamingAsset } from '../src/streaming/streaming-loader';
import { createVirtualMeshStreamingController } from '../src/streaming/streaming-controller';
import { startRangeServer } from '../../../tools/vgm-offline/range-server.mjs';
import {
    citadel128VgmPath,
    createFakeWorkerFactory,
    encodeVgcFromFile,
    readFileBytes,
    sliceBytesOf,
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

function computeSlotBytes(vgc: VgcParsed): number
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

describe('@feng3d/virtual-mesh #1059 流式加载集成（真实 Range 206 服务器 + Worker 解码池 + 页池/淘汰/反馈 + DAG）', () =>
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

    async function serveAsset(bytes: Uint8Array, filename = 'asset.vgc', enableRange = true)
    {
        const dir = mkdtempSync(join(tmpdir(), 'vm1059-int-'));

        writeFileSync(join(dir, filename), bytes);
        tempDirs.push(dir);
        const started = await startRangeServer({ root: dir, enableRange, queryRange: true });

        servers.push(started);

        return { started, url: `${started.url}/${filename}` };
    }

    it('闭环：小资产 Range 206 → 前缀引导 → 根页常驻 → 反馈 ring 缺页请求 → Worker 解码 → 页池驻留（逐字节 bit-exact）', async () =>
    {
        const { buffer } = encodeVgcFromFile(small16VgmPath, 1);
        const vgc = parseVgc(toArrayBuffer(buffer));
        const fullDecoded = decodeAllVgcPages(vgc, toArrayBuffer(buffer));
        const { started, url } = await serveAsset(buffer, 'small_16.vgc');
        const factory = createFakeWorkerFactory({ decodeDelayMs: 1 });
        const opened = await openVgcStreamingAsset({
            url,
            workerCount: 2,
            createWorker: factory.createWorker,
            maxRetries: 1,
            retryDelayMs: 0,
            sliceCacheBytes: 512 * 1024,
            decodedCacheBytes: 2 * 1024 * 1024,
        });

        expect(opened.kind).toBe('streaming');
        if (opened.kind !== 'streaming') return;
        const asset: VgcStreamingAsset = opened.asset;

        assets.push(asset);
        expect(asset.vgc.header.totalPages).toBe(vgc.header.totalPages);
        expect(asset.bootstrapRangeRequests).toBe(2);
        expect(asset.integrity.format).toBe('VGC1');
        expect(asset.integrity.pagesDecoded).toBe(0); // 根页在 controller.init 解码
        const uploads = new Map<number, { slot: number; payload: Uint8Array; frame: number }>();

        const slotBytes = computeSlotBytes(vgc);
        const evicts: any[] = [];
        const pool = createStreamingPagePool({
            memoryBudgetMB: 1,
            slotBytes,
            maxPageBytes: vgc.header.maxPageBytes,
            pinnedPages: [0],
            onUpload: (e) => uploads.set(e.pageId, { slot: e.slot, payload: e.payload.slice(), frame: e.frame }),
            onEvict: (e) => evicts.push(e),
        });
        // 需求：全部非根页（通过确定性 mock feedback ring 驱动，不使用 CPU 兜底）
        let demandPages = Array.from({ length: vgc.header.totalPages - 1 }, (_, i) => i + 1);
        const ringSize = 16;
        const controller = createVirtualMeshStreamingController({
            asset,
            pool,
            readFeedbackRing: async () => encodeFeedbackRing(demandPages, ringSize).ring,
            feedbackIntervalFrames: 1,
            maxConcurrentSlices: 2,
            disposeAssetOnDispose: false,
        });

        await controller.init();
        expect(pool.isResident(0)).toBe(true);
        expect(pool.getSlot(0)).toBe(0);
        // 根页 payload 与 decodeVgcRootPage 逐字节一致
        expect(arraysEqual(uploads.get(0)!.payload, fullDecoded.payloads[0])).toBe(true);

        const converged = await controller.waitForConverged({ maxIterations: 100, timeoutMs: 5000, pollIntervalMs: 1 });

        expect(converged).toBe(true);
        expect(controller.isConverged()).toBe(true);
        for (const p of demandPages) expect(pool.isResident(p)).toBe(true);
        // 所有安装的载荷与整包解码逐字节一致
        for (let p = 0; p < vgc.header.totalPages; p++)
        {
            expect(uploads.has(p)).toBe(true);
            expect(arraysEqual(uploads.get(p)!.payload, fullDecoded.payloads[p])).toBe(true);
        }
        const cstats = controller.stats();
        const astats = asset.stats();

        expect(cstats.gpuFeedbackFrames).toBeGreaterThan(0);
        expect(cstats.cpuFallbackDemandFrames).toBe(0);
        expect(cstats.slicesFailed).toBe(0);
        expect(cstats.slicesCompleted).toBeGreaterThan(0);
        expect(cstats.pagesInstalled).toBe(vgc.header.totalPages);
        expect(cstats.lastDemandSource).toBe('gpu-feedback');
        expect(astats.worker.mode).toBe('worker');
        expect(astats.worker.workerCount).toBe(2);
        expect(astats.worker.workerJobs).toBeGreaterThan(0);
        expect(astats.worker.mainThreadDecodeMs).toBe(0);
        expect(astats.range.rangeRequests).toBeGreaterThanOrEqual(1);
        expect(astats.range.fullResponses).toBe(0);
        expect(astats.integrity.pagesDecoded).toBe(vgc.header.totalPages);
        expect(astats.integrity.pagesCrcVerified).toBe(vgc.header.totalPages);
        expect(astats.slices.rangeFetches).toBeGreaterThan(0);
        // 服务器 206 日志
        expect(started.requests.some((r: any) => r.status === 206 && r.contentRange?.startsWith('bytes '))).toBe(true);
        expect(started.requests.every((r: any) => r.status === 206)).toBe(true);
        // 根页常驻占用 1 槽，其余页驻留
        expect(pool.stats().pinnedSlots).toBe(1);
        controller.dispose();
    });

    it('淘汰与缓存重载：切换需求集触发 LRU 淘汰、重新请求命中解码缓存（cacheFastInstalls）、服务器 Range 计数受控', async () =>
    {
        const { buffer } = encodeVgcFromFile(citadel128VgmPath, 4);
        const vgc = parseVgc(toArrayBuffer(buffer));
        const { started, url } = await serveAsset(buffer, 'citadel_128.vgc');
        const factory = createFakeWorkerFactory({ decodeDelayMs: 0 });
        const opened = await openVgcStreamingAsset({
            url,
            workerCount: 2,
            createWorker: factory.createWorker,
            maxRetries: 1,
            retryDelayMs: 0,
            decodedCacheBytes: 4 * 1024 * 1024,
        });

        expect(opened.kind).toBe('streaming');
        if (opened.kind !== 'streaming') return;
        const asset = opened.asset;

        assets.push(asset);
        // 预算 2 MB → 32 槽（citadel_128 slotBytes≈63604 → 32 槽）；根页 1 槽 → 31 非根槽
        const slotBytes = computeSlotBytes(vgc);
        const uploads: Array<{ pageId: number; slot: number; frame: number }> = [];
        const evicts: Array<{ pageId: number; slot: number; reason: string }> = [];
        const pool = createStreamingPagePool({
            memoryBudgetMB: 2,
            slotBytes,
            maxPageBytes: vgc.header.maxPageBytes,
            pinnedPages: [0],
            onUpload: (e) => uploads.push({ pageId: e.pageId, slot: e.slot, frame: e.frame }),
            onEvict: (e) => evicts.push({ pageId: e.pageId, slot: e.slot, reason: e.reason }),
        });
        const ringSize = 64;
        const setA = Array.from({ length: 20 }, (_, i) => 1 + i);
        const setB = Array.from({ length: 20 }, (_, i) => 21 + i);
        let demand = setA;
        const controller = createVirtualMeshStreamingController({
            asset,
            pool,
            readFeedbackRing: async () => encodeFeedbackRing(demand, ringSize).ring,
            feedbackIntervalFrames: 1,
            maxConcurrentSlices: 2,
            disposeAssetOnDispose: false,
        });

        await controller.init();
        const convergedA = await controller.waitForConverged({ maxIterations: 150, timeoutMs: 8000, pollIntervalMs: 1 });

        expect(convergedA).toBe(true);
        for (const p of setA) expect(pool.isResident(p)).toBe(true);
        const rangeAfterA = asset.stats().range.requests;
        const uploadsA = uploads.length;

        // 切换需求集到 B：A 页全部失宠 → LRU 淘汰；B 页需拉取（slice 复用/部分重叠无妨）
        demand = setB;
        const convergedB = await controller.waitForConverged({ maxIterations: 150, timeoutMs: 8000, pollIntervalMs: 1 });

        expect(convergedB).toBe(true);
        for (const p of setB) expect(pool.isResident(p)).toBe(true);
        // 容量 32（根 1 + 31 非根）容纳 20+20 页需淘汰至少 9 页；淘汰原因 LRU/预算
        const evictsAfterB = evicts.length;

        expect(evictsAfterB).toBeGreaterThanOrEqual(9);
        expect(evicts.every((e) => e.reason === 'lru' || e.reason === 'budget')).toBe(true);
        expect(uploads.length).toBeGreaterThan(uploadsA);
        const poolAfterB = pool.stats();

        expect(poolAfterB.peakResidentSlots).toBeLessThanOrEqual(pool.capacitySlots);
        expect(poolAfterB.evictions).toBeGreaterThanOrEqual(9);
        expect(poolAfterB.evictionReasons.lru + poolAfterB.evictionReasons.budget).toBeGreaterThanOrEqual(9);
        const rangeAfterB = asset.stats().range.requests;

        expect(rangeAfterB).toBeGreaterThanOrEqual(rangeAfterA);
        // 切回 A：部分 A 页已在缓存/驻留，缺页应由解码缓存直装（cacheFastInstalls），不新增 Range 请求
        demand = setA;
        const convergedA2 = await controller.waitForConverged({ maxIterations: 150, timeoutMs: 8000, pollIntervalMs: 1 });

        expect(convergedA2).toBe(true);
        const cstats = controller.stats();

        expect(cstats.cacheFastInstalls).toBeGreaterThanOrEqual(9);
        expect(cstats.pagesInstalled).toBeGreaterThanOrEqual(1 + 20 + 20 + 9);
        expect(cstats.slicesFailed).toBe(0);
        expect(cstats.deferredRequests).toBe(0);
        expect(asset.stats().range.requests - rangeAfterB).toBe(0);
        expect(asset.stats().range.fullResponses).toBe(0);
        // 所有页槽位均在容量内，且服务器收到 206 日志
        for (const u of uploads) expect(u.slot).toBeGreaterThanOrEqual(0);
        expect(pool.stats().residentSlots).toBeLessThanOrEqual(pool.capacitySlots);
        expect(started.requests.some((r: any) => r.status === 206)).toBe(true);
        // 抽查：解码缓存中的页载荷与整包解码一致
        const samplePage = 1;
        const cached = asset.pageCache.get(samplePage);

        if (cached)
        {
            const expected = decodeVgcSliceRange(vgc, 0, sliceBytesOf(buffer, vgc, 0), parseVgcCodebooks(vgc)).find((p) => p.pageId === samplePage);

            if (expected) expect(arraysEqual(cached, expected.payload)).toBe(true);
        }
    });

    it('预算不足/需求超出容量：deferred 截断、安装 budget-exhausted、不崩溃且未收敛', async () =>
    {
        const { buffer } = encodeVgcFromFile(citadel128VgmPath, 4);
        const vgc = parseVgc(toArrayBuffer(buffer));
        const { url } = await serveAsset(buffer, 'citadel_128.vgc');
        const factory = createFakeWorkerFactory({ decodeDelayMs: 0 });
        const opened = await openVgcStreamingAsset({
            url,
            workerCount: 2,
            createWorker: factory.createWorker,
            retryDelayMs: 0,
            decodedCacheBytes: 0,
        });

        expect(opened.kind).toBe('streaming');
        if (opened.kind !== 'streaming') return;
        const asset = opened.asset;

        assets.push(asset);
        const slotBytes = computeSlotBytes(vgc);
        const pool = createStreamingPagePool({
            memoryBudgetMB: 1,
            slotBytes,
            maxPageBytes: vgc.header.maxPageBytes,
            pinnedPages: [0],
            onUpload: () => {},
            onEvict: () => {},
        });
        // 1 MB → 16 槽（含根页 1 槽）→ 最多 15 非根页
        expect(pool.capacitySlots).toBe(16);
        const demand = Array.from({ length: 30 }, (_, i) => i + 1);
        const controller = createVirtualMeshStreamingController({
            asset,
            pool,
            readFeedbackRing: async () => encodeFeedbackRing(demand, 32).ring,
            maxConcurrentSlices: 1,
            disposeAssetOnDispose: false,
        });

        await controller.init();
        await controller.pumpOnce({ forceFeedback: true });
        const stats = controller.stats();

        expect(stats.deferredRequests).toBeGreaterThan(0);
        expect(stats.pagesEvicted + stats.pagesRejectedBudget).toBeGreaterThan(0);
        expect(stats.converged).toBe(false);
        expect(stats.lastUnresolvedPages).toBeGreaterThan(0);
        expect(stats.slicesFailed).toBe(0);
        expect(pool.stats().residentSlots).toBeLessThanOrEqual(pool.capacitySlots);
        // pumpOnce 之后仍可继续调用且不抛错（真实渲染循环将持续重试/收敛）
        await controller.pumpOnce({ forceFeedback: true });
        expect(controller.stats().pumpCalls).toBe(2);
    });

    it('重试与降级：503 重试后成功；Range 不可用/非 VGC/404 回退结果；永久失败记录错误不抛；取消；query 模式', async () =>
    {
        const { buffer } = encodeVgcFromFile(small16VgmPath, 1);
        const vgc = parseVgc(toArrayBuffer(buffer));
        const cbSet = parseVgcCodebooks(vgc);
        const { url } = await serveAsset(buffer, 'small_16.vgc');
        const realFetch = globalThis.fetch;
        let injectedFailures = 0;

        // 1) 第一个 slice Range 请求返回 503 一次，重试成功
        const flakyFetch = ((input: RequestInfo | URL, init?: RequestInit) =>
        {
            const headers = (init?.headers ?? {}) as Record<string, string>;
            const range = headers.Range ?? '';
            const isSliceRange = range.startsWith('bytes=') && !range.startsWith('bytes=0-255') && !range.startsWith('bytes=256-');

            if (isSliceRange && injectedFailures === 0)
            {
                injectedFailures++;

                return Promise.resolve(new Response('busy', { status: 503 }));
            }

            return realFetch(input, init);
        }) as typeof fetch;
        const factory = createFakeWorkerFactory({ decodeDelayMs: 0 });
        const opened = await openVgcStreamingAsset({
            url,
            workerCount: 1,
            createWorker: factory.createWorker,
            fetchImpl: flakyFetch,
            maxRetries: 2,
            retryDelayMs: 0,
        });

        expect(opened.kind).toBe('streaming');
        if (opened.kind !== 'streaming') return;
        const asset = opened.asset;

        assets.push(asset);
        const pageId = vgc.header.rootPageCount;
        const res = await asset.fetchDecodePages([pageId]);
        const expected = decodeVgcSliceRange(vgc, 0, sliceBytesOf(buffer, vgc, 0), cbSet).find((p) => p.pageId === pageId)!;

        expect(injectedFailures).toBe(1);
        expect(res.pages[0].pageId).toBe(pageId);
        expect(arraysEqual(res.pages[0].payload, expected.payload)).toBe(true);
        const astats = asset.stats();

        expect(astats.range.retries).toBe(1);
        expect(astats.range.failures).toBe(1);
        expect(astats.range.rangeRequests).toBeGreaterThanOrEqual(3);
        expect(astats.worker.mode).toBe('worker');
        // 解码缓存命中（第二次取同一页不再请求 Range/Worker）
        const res2 = await asset.fetchDecodePages([pageId]);
        const astats2 = asset.stats();

        expect(arraysEqual(res2.pages[0].payload, expected.payload)).toBe(true);
        expect(astats2.range.requests).toBe(astats.range.requests);
        expect(astats2.worker.totalJobs).toBe(astats.worker.totalJobs);
        expect(astats2.cache.hits).toBeGreaterThanOrEqual(1);
        // 取消：已中止信号直接拒绝
        const aborted = new AbortController();

        aborted.abort();
        await expect(asset.fetchDecodePages([pageId + 1], { signal: aborted.signal })).rejects.toMatchObject({ name: 'AbortError' });

        // 2) query 模式：服务端日志为 ?r=
        const queryStarted = await serveAsset(buffer, 'small_16.vgc');
        const queryOpened = await openVgcStreamingAsset({ url: queryStarted.url, workerCount: 0, rangeMode: 'query', retryDelayMs: 0 });

        expect(queryOpened.kind).toBe('streaming');
        if (queryOpened.kind === 'streaming')
        {
            assets.push(queryOpened.asset);
            const qres = await queryOpened.asset.fetchDecodePages([pageId]);

            expect(arraysEqual(qres.pages[0].payload, expected.payload)).toBe(true);
            expect(queryOpened.asset.stats().worker.mode).toBe('main');
            expect(queryOpened.asset.stats().worker.mainThreadJobs).toBeGreaterThan(0);
            expect(queryStarted.started.requests.every((r: any) => r.status === 206 && r.query.startsWith('?r='))).toBe(true);
        }

        // 3) 永久失败：controller 捕获错误记录（不抛出），slicesFailed/lastError 可见
        const failingFetch = ((input: RequestInfo | URL, init?: RequestInit) =>
        {
            const headers = (init?.headers ?? {}) as Record<string, string>;
            const range = headers.Range ?? '';
            const isSliceRange = range.startsWith('bytes=') && !range.startsWith('bytes=0-255') && !range.startsWith('bytes=256-');

            if (isSliceRange) return Promise.resolve(new Response('down', { status: 503 }));

            return realFetch(input, init);
        }) as typeof fetch;
        const failOpened = await openVgcStreamingAsset({
            url,
            workerCount: 0,
            fetchImpl: failingFetch,
            maxRetries: 0,
            retryDelayMs: 0,
        });

        expect(failOpened.kind).toBe('streaming');
        if (failOpened.kind === 'streaming')
        {
            assets.push(failOpened.asset);
            const failPool = createStreamingPagePool({
                memoryBudgetMB: 1,
                slotBytes: slotBytesFor([vgc]),
                maxPageBytes: vgc.header.maxPageBytes,
                pinnedPages: [0],
                onUpload: () => {},
                onEvict: () => {},
            });
            const failController = createVirtualMeshStreamingController({
                asset: failOpened.asset,
                pool: failPool,
                readFeedbackRing: async () => encodeFeedbackRing([1, 2, 3], 8).ring,
                disposeAssetOnDispose: false,
            });

            await failController.init();
            await failController.pumpOnce({ forceFeedback: true });
            const fs = failController.stats();

            expect(fs.slicesFailed).toBeGreaterThan(0);
            expect(fs.lastError).toContain('流式页取回失败');
            expect(fs.converged).toBe(false);
            expect(failPool.isResident(1)).toBe(false);
        }

        // 4) Range 不支持 / 非 VGC / 404
        const noRange = await serveAsset(buffer, 'small_16.vgc', false);
        const nrOpened = await openVgcStreamingAsset({ url: noRange.url, workerCount: 0 });

        expect(nrOpened.kind).toBe('fallback');
        if (nrOpened.kind === 'fallback')
        {
            expect(nrOpened.reason).toBe('range-unsupported');
            expect(nrOpened.fullBody?.byteLength).toBe(buffer.byteLength);
        }
        const vgmBytes = readFileBytes(small16VgmPath);
        const vgmServed = await serveAsset(vgmBytes, 'small_16.vgm');

        expect((await openVgcStreamingAsset({ url: vgmServed.url })).kind).toBe('fallback');
        await expect(openVgcStreamingAsset({ url: `${url}.missing`, maxRetries: 0, retryDelayMs: 0 })).rejects.toThrow(/HTTP 404/);
    });

    it('根页解码与 workerCount=0 主线程降级路径可用（root decode bit-exact、mainThreadDecodeMs 统计）', async () =>
    {
        const { buffer } = encodeVgcFromFile(small16VgmPath, 4);
        const vgc = parseVgc(toArrayBuffer(buffer));
        const { url } = await serveAsset(buffer, 'small_16.vgc');
        const opened = await openVgcStreamingAsset({ url, workerCount: 0, retryDelayMs: 0 });

        expect(opened.kind).toBe('streaming');
        if (opened.kind !== 'streaming') return;
        const asset = opened.asset;

        assets.push(asset);
        const rootBytes = buffer.subarray(vgc.header.rootDataOffset, vgc.header.rootDataOffset + vgc.header.rootDataBytes);
        const res = await asset.fetchDecodePages([0]);
        const expected = decodeVgcRootPage(vgc, rootBytes, 0);

        expect(res.pages).toHaveLength(1);
        expect(arraysEqual(res.pages[0].payload, expected)).toBe(true);
        expect(asset.stats().worker.mode).toBe('main');
        expect(asset.stats().worker.mainThreadJobs).toBe(1);
        expect(asset.stats().worker.workerJobs).toBe(0);
        expect(asset.stats().worker.fallbackReason).toContain('workerCount=0');
        await expect(asset.fetchDecodePages([vgc.header.rootPageCount])).resolves.toMatchObject({ pages: expect.any(Array) });
    });
});

function slotBytesFor(vgcs: VgcParsed[]): number
{
    let slot = 0;

    for (const vgc of vgcs)
    {
        const bytes = computeSlotBytes(vgc);

        if (bytes > slot) slot = bytes;
    }

    return slot;
}
