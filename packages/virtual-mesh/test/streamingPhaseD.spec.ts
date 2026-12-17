import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseVgc, type VgcParsed } from '../src/format/vgc-format';
import { decodeAllVgcPages } from '../src/format/vgc-decode';
import { createStreamingPagePool } from '../src/GPU/streaming-page-pool';
import { createDecodedPageCache } from '../src/streaming/page-cache';
import { encodeFeedbackRing } from '../src/streaming/feedback-ring';
import { openVgcStreamingAsset, type VgcStreamingAsset } from '../src/streaming/streaming-loader';
import { createVirtualMeshStreamingController } from '../src/streaming/streaming-controller';
import { planSliceSpans } from '../src/streaming/slice-source';
import { startRangeServer } from '../../../tools/vgm-offline/range-server.mjs';
import { createFakeWorkerFactory, encodeVgcFromFile, small16VgmPath } from './helpers/streamingFixtures';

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

describe('@feng3d/virtual-mesh #1059 Phase D 预算感知 LOD 与 Worker 内 fetch/合并 Range', () =>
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
        const dir = mkdtempSync(join(tmpdir(), 'vm1059d-int-'));

        writeFileSync(join(dir, filename), bytes);
        tempDirs.push(dir);
        const started = await startRangeServer({ root: dir, enableRange: true, queryRange: true });

        servers.push(started);

        return { started, url: `${started.url}/${filename}` };
    }

    function pageOfSlice(vgc: VgcParsed, sliceIndex: number): number
    {
        const pagesPerSlice = vgc.header.pagesPerSlice;

        for (let page = 0; page < vgc.header.totalPages; page++)
        {
            if (vgc.pageEntries[page].isRoot) continue;
            if (Math.floor(vgc.pidToPhysRank[page] / pagesPerSlice) === sliceIndex) return page;
        }
        throw new Error(`slice ${sliceIndex} 没有非根页`);
    }

    it('预算感知 LOD：需求页数超容量时提高阈值倍率并等待新反馈，随后按新需求收敛', async () =>
    {
        const { buffer } = encodeVgcFromFile(small16VgmPath, 1);
        const vgc = parseVgc(toArrayBuffer(buffer));
        const full = decodeAllVgcPages(vgc, toArrayBuffer(buffer));
        const payloadOf = (pageId: number) => full.payloads[pageId];
        let scale = 1;
        const demandForScale = () => (scale >= 1.49 ? [1, 2, 3, 4, 5, 6] : [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
        const fakeAsset = {
            kind: 'vgc-streaming',
            url: 'memory://phase-d-budget',
            fileBytes: 0,
            vgc,
            header: vgc.header,
            dag: { pages: [], roots: [], children: new Map() },
            rootDataBytes: new Uint8Array(0),
            source: { stats: () => ({}) },
            sliceSource: { stats: () => ({}), sliceRange: (s: number) => vgc.sliceEntries[s] },
            workerPool: { stats: () => ({ workerCount: 0 }), mode: () => 'main', dispose: () => {} },
            pageCache: createDecodedPageCache({ maxBytes: 0 }),
            integrity: { format: 'VGC1', version: '1.1', pagesDecoded: 0, pagesCrcVerified: 0, slicesCrcVerified: 0 },
            bootstrapMs: 0,
            bootstrapBytes: 0,
            bootstrapRangeRequests: 0,
            stats: () => ({}),
            fetchDecodePages: async (pageIds: readonly number[]) => ({
                pages: pageIds.map((pageId) => ({ pageId, payload: payloadOf(pageId) })),
                requested: pageIds.length,
                cacheHits: 0,
                slicesRequested: 1,
                slicesDecoded: 1,
                decodeMs: 0,
                roundTripMs: 0,
                mainThreadDecodeMs: 0,
            }),
            dispose: () => {},
        } as unknown as VgcStreamingAsset;
        const slotBytes = 116508; // 1 MiB / 9 槽
        const pool = createStreamingPagePool({
            memoryBudgetMB: 1,
            slotBytes,
            maxPageBytes: vgc.header.maxPageBytes,
            pinnedPages: [0],
        });
        const controller = createVirtualMeshStreamingController({
            asset: fakeAsset,
            pool,
            readFeedbackRing: async () => encodeFeedbackRing(demandForScale(), 64).ring,
            disposeAssetOnDispose: false,
            budgetLod: { enabled: true, targetFill: 0.9, maxScale: 4 },
            getBudgetLodScale: () => scale,
            applyBudgetLodScale: (next) => { scale = next; },
            estimateDemandPagesForScale: (s) => (s >= 1.49 ? 6 : 12),
        });

        await controller.init();
        expect(pool.capacitySlots).toBe(9);
        expect(pool.isResident(0)).toBe(true);
        await controller.pumpOnce({ forceFeedback: true });
        let st = controller.stats();

        expect(st.budgetLodEnabled).toBe(true);
        expect(st.budgetLodUpgrades).toBe(1);
        expect(st.budgetLodAwaitingFrame).toBe(1);
        expect(st.budgetLodScale).toBeGreaterThanOrEqual(1.49);
        expect(st.budgetLodScale).toBeLessThanOrEqual(1.5);
        expect(st.budgetLodTargetPages).toBe(8);
        expect(st.converged).toBe(false);
        // 阈值变更当轮不为过时需求拉页（仅根页驻留）
        expect(pool.residentPages().sort((a, b) => a - b)).toEqual([0]);

        const converged = await controller.waitForConverged({ maxIterations: 20, timeoutMs: 2000, pollIntervalMs: 1 });

        expect(converged).toBe(true);
        st = controller.stats();
        expect(st.lastDemandPages).toBe(3);
        expect(st.lastDemandResidentPages).toBe(3);
        expect(st.budgetLodUpgrades).toBe(1);
        expect(st.deferredRequests).toBe(0);
        for (const p of [1, 2, 3]) expect(pool.isResident(p)).toBe(true);
        expect(pool.stats().residentSlots).toBeLessThanOrEqual(pool.capacitySlots);
        controller.dispose();
    });

    it('planSliceSpans：相邻/近邻 slice 合并、超间隙/超数量/超字节拆分', () =>
    {
        const ranges = new Map([
            [0, { start: 100, endInclusive: 199, byteLength: 100 }],
            [1, { start: 200, endInclusive: 299, byteLength: 100 }],
            [2, { start: 320, endInclusive: 419, byteLength: 100 }],
            [3, { start: 760, endInclusive: 859, byteLength: 100 }],
            [4, { start: 860, endInclusive: 959, byteLength: 100 }],
        ]);
        const sr = (s: number) => ranges.get(s)!;

        expect(planSliceSpans([0, 1, 2, 3], sr, { maxGapBytes: 256, maxSlices: 8, maxBytes: 1024 }))
            .toEqual([
                { sliceIndexes: [0, 1, 2], rangeStart: 100, rangeEnd: 419, byteLength: 320 },
                { sliceIndexes: [3], rangeStart: 760, rangeEnd: 859, byteLength: 100 },
            ]);
        expect(planSliceSpans([0, 4, 2, 1, 3], sr, { maxGapBytes: 256, maxSlices: 2, maxBytes: 1024 }))
            .toEqual([
                { sliceIndexes: [0, 1], rangeStart: 100, rangeEnd: 299, byteLength: 200 },
                { sliceIndexes: [2], rangeStart: 320, rangeEnd: 419, byteLength: 100 },
                { sliceIndexes: [3, 4], rangeStart: 760, rangeEnd: 959, byteLength: 200 },
            ]);
        expect(planSliceSpans([0, 3], sr, { maxGapBytes: 0, maxSlices: 8, maxBytes: 1024 }))
            .toEqual([
                { sliceIndexes: [0], rangeStart: 100, rangeEnd: 199, byteLength: 100 },
                { sliceIndexes: [3], rangeStart: 760, rangeEnd: 859, byteLength: 100 },
            ]);
        expect(planSliceSpans([0, 1, 2], sr, { maxGapBytes: 256, maxSlices: 8, maxBytes: 250 }))
            .toEqual([
                { sliceIndexes: [0, 1], rangeStart: 100, rangeEnd: 299, byteLength: 200 },
                { sliceIndexes: [2], rangeStart: 320, rangeEnd: 419, byteLength: 100 },
            ]);
    });

    it('主线程多段合并 Range：连续 4 个 slice 合并为 1 次 Range 206，页载荷 bit-exact', async () =>
    {
        const { buffer } = encodeVgcFromFile(small16VgmPath, 1);
        const vgc = parseVgc(toArrayBuffer(buffer));
        const full = decodeAllVgcPages(vgc, toArrayBuffer(buffer));
        const { url } = await serveAsset(buffer, 'small_16.vgc');
        const opened = await openVgcStreamingAsset({
            url,
            workerCount: 0,
            maxRetries: 0,
            retryDelayMs: 0,
            workerFetch: false,
            rangeMergeMaxSlices: 4,
            rangeMergeGapBytes: 256,
            onRequest: () => {},
        });

        expect(opened.kind).toBe('streaming');
        if (opened.kind !== 'streaming') return;
        const asset = opened.asset;

        assets.push(asset);
        expect(vgc.header.pagesPerSlice).toBe(1);
        const pageIds = [pageOfSlice(vgc, 0), pageOfSlice(vgc, 1), pageOfSlice(vgc, 2)];
        const result = await asset.fetchDecodePages(pageIds);

        expect(result.pages.length).toBe(3);
        for (const p of result.pages) expect(arraysEqual(p.payload, full.payloads[p.pageId])).toBe(true);
        const stats = asset.stats();

        expect(stats.mergedRangeRequests).toBe(1);
        expect(stats.mergedSlices).toBe(3);
        expect(stats.slices.rangeFetches).toBe(1);
        expect(stats.workerFetchRequests).toBe(0);
        expect(stats.rangeRequestsTotal).toBe(2 + 1); // bootstrap 2 + 合并 slice 1
    });

    it('Worker 内 fetch + 合并 Range：真实 Range 服务器 + 假 Worker 执行同一 Worker 运行时，bit-exact 且统计可证', async () =>
    {
        const { buffer } = encodeVgcFromFile(small16VgmPath, 1);
        const vgc = parseVgc(toArrayBuffer(buffer));
        const full = decodeAllVgcPages(vgc, toArrayBuffer(buffer));
        const { url } = await serveAsset(buffer, 'small_16.vgc');
        const rangeLog: Array<{ status: number; kind: string; rangeStart: number; rangeEnd: number }> = [];
        const factory = createFakeWorkerFactory({ decodeDelayMs: 0 });
        const opened = await openVgcStreamingAsset({
            url,
            workerCount: 1,
            createWorker: factory.createWorker,
            maxRetries: 0,
            retryDelayMs: 0,
            workerFetch: true,
            rangeMergeMaxSlices: 4,
            rangeMergeGapBytes: 256,
            onRequest: (entry) => rangeLog.push(entry),
        });

        expect(opened.kind).toBe('streaming');
        if (opened.kind !== 'streaming') return;
        const asset = opened.asset;

        assets.push(asset);
        expect(asset.workerPool.supportsWorkerFetch?.()).toBe(true);
        expect(asset.stats().worker.workerFetchSupported).toBe(true);
        const pageIds = [pageOfSlice(vgc, 0), pageOfSlice(vgc, 1), pageOfSlice(vgc, 2)];
        const result = await asset.fetchDecodePages(pageIds);

        expect(result.pages.length).toBe(3);
        for (const p of result.pages) expect(arraysEqual(p.payload, full.payloads[p.pageId])).toBe(true);
        const stats = asset.stats();

        expect(stats.workerFetchRequests).toBe(1);
        expect(stats.workerFetch206).toBe(1);
        expect(stats.workerFetchFallbacks).toBe(0);
        expect(stats.mergedRangeRequests).toBe(1);
        expect(stats.mergedSlices).toBe(3);
        expect(stats.workerFetchBytes).toBeGreaterThan(0);
        expect(stats.worker.workerFetchJobs).toBe(1);
        expect(stats.rangeRequestsTotal).toBe(2 + 1);
        expect(rangeLog.filter((e) => e.status === 206).length).toBe(3); // bootstrap 2 + worker fetch 1
        expect(rangeLog.filter((e) => e.rangeEnd - e.rangeStart > 0).length).toBeGreaterThanOrEqual(1);
    });

    it('Worker 内 fetch 失败回退主线程拉取（保留回退路径），页载荷仍 bit-exact', async () =>
    {
        const { buffer } = encodeVgcFromFile(small16VgmPath, 1);
        const vgc = parseVgc(toArrayBuffer(buffer));
        const full = decodeAllVgcPages(vgc, toArrayBuffer(buffer));
        const { url } = await serveAsset(buffer, 'small_16.vgc');
        const realFetch = globalThis.fetch;
        const factory = createFakeWorkerFactory({ decodeDelayMs: 0 });
        const opened = await openVgcStreamingAsset({
            url,
            workerCount: 1,
            createWorker: factory.createWorker,
            fetchImpl: realFetch,
            maxRetries: 0,
            retryDelayMs: 0,
            workerFetch: true,
            workerFetchFallback: true,
            rangeMergeMaxSlices: 4,
            rangeMergeGapBytes: 256,
        });

        expect(opened.kind).toBe('streaming');
        if (opened.kind !== 'streaming') return;
        const asset = opened.asset;

        assets.push(asset);
        const pageIds = [pageOfSlice(vgc, 0), pageOfSlice(vgc, 1)];
        // Worker 内 fetch 委托 globalThis.fetch：注入 503 使其失败；主线程回退使用 fetchImpl（真实 fetch）
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
        {
            const headers = (init?.headers ?? {}) as Record<string, string>;
            const range = headers.Range ?? '';

            if (range.startsWith('bytes=') && !range.startsWith('bytes=0-255') && !range.startsWith('bytes=256-'))
            {
                return new Response('down', { status: 503 });
            }

            return realFetch(input, init);
        }) as typeof fetch;
        try
        {
            const result = await asset.fetchDecodePages(pageIds);

            expect(result.pages.length).toBe(2);
            for (const p of result.pages) expect(arraysEqual(p.payload, full.payloads[p.pageId])).toBe(true);
            const stats = asset.stats();

            expect(stats.workerFetchFallbacks).toBeGreaterThanOrEqual(1);
            expect(stats.workerFetchRequests).toBe(0);
            expect(stats.mergedRangeRequests).toBe(1);
            expect(stats.mergedSlices).toBe(2);
            expect(stats.slices.rangeFetches).toBe(1);
            expect(stats.rangeRequestsTotal).toBe(2 + 1);
        }
        finally
        {
            globalThis.fetch = realFetch;
        }
    });
});
