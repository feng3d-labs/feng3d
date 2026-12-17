import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseVgc } from '../src/format/vgc-format';
import { decodeAllVgcPages } from '../src/format/vgc-decode';
import { createHttpRangeSource } from '../src/streaming/range-source';
import { createVgcSliceSource } from '../src/streaming/slice-source';
import { resolveRangeGapPolicy } from '../src/streaming/range-gap-policy';
import { planWorldSliceSpans } from '../src/streaming/range-gap-planner';
import { openVwp1StreamingWorld } from '../src/streaming/world-streaming';
import { startRangeServer } from '../../../tools/vgm-offline/range-server.mjs';
import { buildVwp1 } from '../../../tools/vgm-offline/vwp1-codec.mjs';
import { createFakeWorkerFactory, encodeVgcFromFile, small16VgmPath } from './helpers/streamingFixtures';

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

describe('@feng3d/virtual-mesh #1059 Phase E HTTP/2 gap planner 与世界跨 slice 合并', () =>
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

    async function serveFile(bytes: Uint8Array, filename: string)
    {
        const dir = mkdtempSync(join(tmpdir(), 'vm1059e-'));

        writeFileSync(join(dir, filename), bytes);
        tempDirs.push(dir);
        const started = await startRangeServer({ root: dir, enableRange: true, queryRange: true });

        servers.push(started as { close: () => Promise<void> });

        return { started, url: `${started.url}/${filename}` };
    }

    function buildWorldOfTwoSmallAssets(): Uint8Array
    {
        const { buffer } = encodeVgcFromFile(small16VgmPath, 1);
        const built = buildVwp1({
            worldId: 'phase-e-world',
            assets: [{ id: 'a', bytes: buffer }, { id: 'b', bytes: buffer }],
            textures: [],
            materials: [],
            instances: [{ name: 'i0', asset: 'a' }, { name: 'i1', asset: 'b' }],
            dedupeTextures: false,
        });

        return new Uint8Array(built.buffer);
    }

    it('resolveRangeGapPolicy：低/中/高 RTT 档位、显式覆盖与静态默认', () =>
    {
        expect(resolveRangeGapPolicy({ adaptive: true, rttMs: 5 })).toMatchObject({
            mode: 'h2-parallel',
            rttTier: 'low-latency',
            adaptive: true,
            maxGapBytes: 64,
            maxSlices: 8,
            maxBytes: 192 * 1024,
        });
        expect(resolveRangeGapPolicy({ adaptive: true, rttMs: 40 })).toMatchObject({
            mode: 'merge',
            rttTier: 'medium-latency',
            maxGapBytes: 8 * 1024,
            maxBytes: 320 * 1024,
        });
        expect(resolveRangeGapPolicy({ adaptive: true, rttMs: 120 })).toMatchObject({
            mode: 'merge',
            rttTier: 'high-latency',
            maxGapBytes: 24 * 1024,
            maxBytes: 384 * 1024,
        });
        expect(resolveRangeGapPolicy({ maxGapBytes: 512, maxSlices: 4, maxBytes: 1024, adaptive: true, rttMs: 500 })).toMatchObject({
            mode: 'merge',
            adaptive: false,
            maxGapBytes: 512,
            maxSlices: 4,
            maxBytes: 1024,
        });
        expect(resolveRangeGapPolicy({ adaptive: false, rttMs: 500 })).toMatchObject({
            mode: 'merge',
            adaptive: false,
            maxGapBytes: 256,
            maxSlices: 8,
            maxBytes: 512 * 1024,
        });
    });

    it('planWorldSliceSpans：去重/优先级/跨 slice 合并 gap 统计/跨资产独立 span/maxSlices 拆分', () =>
    {
        const items = [
            { assetId: 'a', sliceIndex: 0, range: { start: 1000, endInclusive: 1499, byteLength: 500 }, pageIds: [1, 2], requestRank: 0 },
            { assetId: 'a', sliceIndex: 1, range: { start: 1560, endInclusive: 2059, byteLength: 500 }, pageIds: [3], requestRank: 5 },
            { assetId: 'a', sliceIndex: 3, range: { start: 4000, endInclusive: 4499, byteLength: 500 }, pageIds: [5, 6], requestRank: 1 },
            { assetId: 'b', sliceIndex: 0, range: { start: 8000, endInclusive: 8499, byteLength: 500 }, pageIds: [1], requestRank: 2 },
            { assetId: 'a', sliceIndex: 0, range: { start: 1000, endInclusive: 1499, byteLength: 500 }, pageIds: [2, 7], requestRank: 9 },
        ];
        const plan = planWorldSliceSpans(items, { maxGapBytes: 256, maxSlices: 8, maxBytes: 4096 });

        expect(plan.dedupedSlices).toBe(1);
        expect(plan.dedupedPages).toBe(1);
        expect(plan.requestedPages).toBe(7);
        expect(plan.requestedSlices).toBe(4);
        expect(plan.mergedSpans).toBe(1);
        expect(plan.mergedSlices).toBe(2);
        expect(plan.gapBytes).toBe(60);
        expect(plan.spans.map((s) => `${s.assetId}:${s.sliceIndexes.join(',')}`)).toEqual(['a:0,1', 'a:3', 'b:0']);
        expect(plan.spans[0]).toMatchObject({
            rangeStart: 1000,
            rangeEnd: 2059,
            byteLength: 1060,
            gapBytes: 60,
            merged: true,
            pageIds: [1, 2, 7, 3],
            priority: 0,
        });
        expect(plan.spans[1]).toMatchObject({ rangeStart: 4000, rangeEnd: 4499, gapBytes: 0, merged: false, pageIds: [5, 6], priority: 1 });
        // maxSlices=1 禁止合并 slice
        const split = planWorldSliceSpans(items, { maxGapBytes: 256, maxSlices: 1, maxBytes: 4096 });

        expect(split.mergedSpans).toBe(0);
        expect(split.spans).toHaveLength(4);
        // 按资产策略覆盖：显式 gap 0 时 a 的相邻 slice 不再合并
        const noMerge = planWorldSliceSpans(items, {
            policyForAsset: (assetId) => resolveRangeGapPolicy({ maxGapBytes: assetId === 'a' ? 0 : 256, maxSlices: 8, maxBytes: 4096 }),
        });

        expect(noMerge.mergedSpans).toBe(0);
        expect(noMerge.gapBytes).toBe(0);
    });

    it('slice-source：低 RTT 只合并对齐相邻 slice，高 RTT 桥接间隙并缓存未请求 slice（后续 0 Range 命中）', async () =>
    {
        const { buffer } = encodeVgcFromFile(small16VgmPath, 1);
        const vgc = parseVgc(toArrayBuffer(buffer));
        const { started, url } = await serveFile(buffer, 'small_16.vgc');
        const source = createHttpRangeSource();

        expect(vgc.sliceEntries.length).toBe(3);
        const lowSource = createVgcSliceSource({
            url,
            source,
            vgc,
            fileBytes: buffer.byteLength,
            maxCacheBytes: 1024 * 1024,
            mergeAdaptive: true,
        });

        expect(lowSource.gapPolicy()).toMatchObject({ mode: 'h2-parallel', rttTier: 'low-latency', maxGapBytes: 64, adaptive: true });
        // 请求 slice 0 与 2（跳过中间的 slice 1）：低延迟档 gap 64 不桥接 → 2 个 span
        const lowBundle = await lowSource.fetchSliceBundle([0, 2]);

        expect(lowSource.stats()).toMatchObject({ mergedRangeFetches: 0, rangeFetches: 2, bridgedSlices: 0, gapBytesFetched: 0 });
        expect(arraysEqual(lowBundle.bytesBySlice.get(0)!, buffer.subarray(vgc.sliceEntries[0].byteOffset, vgc.sliceEntries[0].byteOffset + vgc.sliceEntries[0].byteLength))).toBe(true);
        expect(arraysEqual(lowBundle.bytesBySlice.get(2)!, buffer.subarray(vgc.sliceEntries[2].byteOffset, vgc.sliceEntries[2].byteOffset + vgc.sliceEntries[2].byteLength))).toBe(true);
        expect(started.requests.filter((r: any) => r.status === 206).length).toBe(2);

        const highSource = createVgcSliceSource({
            url,
            source,
            vgc,
            fileBytes: buffer.byteLength,
            maxCacheBytes: 1024 * 1024,
            mergeAdaptive: true,
        });

        for (let i = 0; i < 4; i++) highSource.noteFetchMs(130);
        expect(highSource.gapPolicy()).toMatchObject({ mode: 'merge', rttTier: 'high-latency', maxGapBytes: 24 * 1024, adaptive: true });
        // 高延迟档 gap 24 KiB：请求 slice 0/2 合并为一个覆盖 slice 0..2 的 span，并把间隙 slice 1 写入 LRU
        const highBundle = await highSource.fetchSliceBundle([0, 2]);
        const highStats = highSource.stats();

        expect(highStats.mergedRangeFetches).toBe(1);
        expect(highStats.mergedSlices).toBe(2);
        expect(highStats.rangeFetches).toBe(1);
        expect(highStats.bridgedSlices).toBe(1);
        expect(highStats.gapBytesFetched).toBeGreaterThan(0);
        expect(highStats.rangeRttSamples).toBe(5);
        expect(highStats.rangeRttMs).toBeGreaterThan(0);
        expect(arraysEqual(highBundle.bytesBySlice.get(0)!, buffer.subarray(vgc.sliceEntries[0].byteOffset, vgc.sliceEntries[0].byteOffset + vgc.sliceEntries[0].byteLength))).toBe(true);
        expect(arraysEqual(highBundle.bytesBySlice.get(2)!, buffer.subarray(vgc.sliceEntries[2].byteOffset, vgc.sliceEntries[2].byteOffset + vgc.sliceEntries[2].byteLength))).toBe(true);
        const s1 = vgc.sliceEntries[1];
        const slice1 = await highSource.fetchSliceBytes(1);
        const afterHit = highSource.stats();

        expect(arraysEqual(slice1, buffer.subarray(s1.byteOffset, s1.byteOffset + s1.byteLength))).toBe(true);
        expect(afterHit.rangeFetches).toBe(1);
        expect(afterHit.cacheHits).toBe(1);
        expect(afterHit.bridgedCacheHits).toBe(1);
        expect(afterHit.bridgedSlices).toBe(1);
        lowSource.dispose();
        highSource.dispose();
    });

    it('world.fetchDecodePages：缺失页去重 + 跨 slice 合并 span（Worker 内 fetch）+ 主线程 0ms + 回退/缓存', async () =>
    {
        const worldBytes = buildWorldOfTwoSmallAssets();
        const { url } = await serveFile(worldBytes, 'phase_e_world.vwp1');
        const { buffer: assetBytes } = encodeVgcFromFile(small16VgmPath, 1);
        const parsedAsset = parseVgc(toArrayBuffer(assetBytes));
        const full = decodeAllVgcPages(parsedAsset, toArrayBuffer(assetBytes));
        const factory = createFakeWorkerFactory({ decodeDelayMs: 0 });
        const opened = await openVwp1StreamingWorld({
            url,
            workerCount: 1,
            createWorker: factory.createWorker,
            maxRetries: 0,
            retryDelayMs: 0,
            workerFetch: true,
            rangeMergeMaxSlices: 4,
            maxConcurrentSlices: 2,
        });

        expect(opened.kind).toBe('streaming');
        if (opened.kind !== 'streaming') return;
        const world = opened.world;

        worlds.push(world);
        expect(world.assets.size).toBe(2);
        expect(world.assetErrors.size).toBe(0);
        const requests = [
            { assetId: 'a', pageIds: [0, 1, 2, 3] },
            { assetId: 'b', pageIds: [0, 1, 1, 2, 3] },
            { assetId: 'a', pageIds: [2] },
        ];
        const decoded = await world.fetchDecodePages(requests);

        expect(decoded.failedAssets).toEqual([]);
        expect(decoded.failedTasks).toBe(0);
        expect(decoded.dedupedPages).toBe(2);
        expect(decoded.requestedPages).toBe(6);
        expect(decoded.requestedSlices).toBe(6);
        expect(decoded.plannedSpans).toBe(2);
        expect(decoded.mergedSpans).toBe(2);
        expect(decoded.mergedSlices).toBe(6);
        expect(decoded.gapBytes).toBeGreaterThan(0);
        expect(decoded.slicesDecoded).toBe(6);
        expect(decoded.mainThreadDecodeMs).toBe(0);
        // 每个请求页与 VGC1 整包解码逐字节一致（含根页）
        for (const assetId of ['a', 'b'])
        {
            const pages = decoded.pages.filter((p) => p.assetId === assetId);

            expect(pages).toHaveLength(4);
            for (const p of pages) expect(arraysEqual(p.payload, full.payloads[p.pageId])).toBe(true);
        }
        const st = world.stats();

        expect(st.workerFetchRequests).toBe(2);
        expect(st.workerFetch206).toBe(2);
        expect(st.workerFetchFallbacks).toBe(0);
        expect(st.mergedRangeRequests).toBe(2);
        expect(st.mergedSlices).toBe(6);
        expect(st.rangeSpansRequested).toBe(2);
        expect(st.rangeRequestsFull200).toBe(0);
        expect(st.rangeRequestsFailed).toBe(0);
        expect(st.workerFetchBytes).toBeGreaterThan(0);
        expect(st.mainThreadDecodeMs).toBe(0);
        expect(st.rangeGapAdaptive).toBe(true);
        // RTT 由实际 fetch 耗时 EWMA 决定：低/中/高档位均合法（仅档位不同，不影响跨 slice 合并结果）
        expect(st.rangeGapMode === 'h2-parallel' || st.rangeGapMode === 'merge').toBe(true);
        expect(st.rangeMaxGapBytes).toBeGreaterThanOrEqual(64);
        expect(st.worldPlanCalls).toBe(1);
        expect(st.worldPlannedSpans).toBe(2);
        expect(st.worldMergedSpans).toBe(2);
        expect(st.worldMergedSlices).toBe(6);
        expect(st.worldDedupedPages).toBe(2);
        expect(st.worldRequestedPages).toBe(6);
        expect(st.worldRequestedSlices).toBe(6);
        expect(st.worldGapBytesPlanned).toBeGreaterThan(0);
        // 第二次请求相同页：全部命中解码缓存，不再发 Range / Worker fetch
        const rangeBefore = st.rangeRequestsTotal;
        const workerBefore = st.workerFetchRequests;
        const cached = await world.fetchDecodePages(requests);

        expect(cached.cacheHits).toBe(8);
        expect(cached.slicesDecoded).toBe(0);
        expect(cached.plannedSpans).toBe(0);
        expect(world.stats().rangeRequestsTotal).toBe(rangeBefore);
        expect(world.stats().workerFetchRequests).toBe(workerBefore);
        expect(world.stats().worldPlanCalls).toBe(2);
    });

    it('world.fetchDecodePages：Worker fetch 失败回退主线程拉取（保留回退），跨 slice 合并仍 bit-exact', async () =>
    {
        const worldBytes = buildWorldOfTwoSmallAssets();
        const { url } = await serveFile(worldBytes, 'phase_e_fallback.vwp1');
        const { buffer: assetBytes } = encodeVgcFromFile(small16VgmPath, 1);
        const parsedAsset = parseVgc(toArrayBuffer(assetBytes));
        const full = decodeAllVgcPages(parsedAsset, toArrayBuffer(assetBytes));
        const realFetch = globalThis.fetch;
        const factory = createFakeWorkerFactory({ decodeDelayMs: 0 });
        const opened = await openVwp1StreamingWorld({
            url,
            workerCount: 1,
            createWorker: factory.createWorker,
            fetchImpl: realFetch,
            maxRetries: 0,
            retryDelayMs: 0,
            workerFetch: true,
            workerFetchFallback: true,
            rangeMergeMaxSlices: 4,
            maxConcurrentSlices: 2,
        });

        expect(opened.kind).toBe('streaming');
        if (opened.kind !== 'streaming') return;
        const world = opened.world;

        worlds.push(world);
        // Worker 内 fetch 委托 globalThis.fetch：注入 503；主线程回退使用真实 fetchImpl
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
            const decoded = await world.fetchDecodePages([{ assetId: 'a', pageIds: [0, 1, 2, 3] }]);
            const st = world.stats();

            expect(decoded.failedAssets).toEqual([]);
            expect(decoded.pages).toHaveLength(4);
            for (const p of decoded.pages) expect(arraysEqual(p.payload, full.payloads[p.pageId])).toBe(true);
            expect(st.workerFetchFallbacks).toBeGreaterThanOrEqual(1);
            expect(st.workerFetchRequests).toBe(0);
            expect(st.mergedRangeRequests).toBe(1);
            expect(st.mergedSlices).toBe(3);
            expect(st.worldMergedSpans).toBe(1);
            expect(st.worldMergedSlices).toBe(3);
            expect(st.rangeRequestsFull200).toBe(0);
        }
        finally
        {
            globalThis.fetch = realFetch;
        }
    });
});
