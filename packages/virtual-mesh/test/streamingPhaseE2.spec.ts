import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseVgc, type VgcParsed } from '../src/format/vgc-format';
import { decodeAllVgcPages } from '../src/format/vgc-decode';
import { computePageUnpackLayout } from '../src/GPU/page-unpack';
import { createStreamingPagePool } from '../src/GPU/streaming-page-pool';
import { createSharedGpuPagePool } from '../src/GPU/shared-gpu-page-pool';
import { encodeFeedbackRing } from '../src/streaming/feedback-ring';
import { planWorldSliceSpans } from '../src/streaming/range-gap-planner';
import { createVirtualMeshStreamingController } from '../src/streaming/streaming-controller';
import { createWorldPageFetchScheduler } from '../src/streaming/world-page-scheduler';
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

describe('@feng3d/virtual-mesh #1059 Phase E2 世界运行时 planner / 跨资产 span / 调度批处理', () =>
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
        const dir = mkdtempSync(join(tmpdir(), 'vm1059e2-'));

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
            worldId: 'phase-e2-world',
            assets: [{ id: 'a', bytes: buffer }, { id: 'b', bytes: buffer }],
            textures: [],
            materials: [],
            instances: [{ name: 'i0', asset: 'a' }, { name: 'i1', asset: 'b' }],
            dedupeTextures: false,
        });

        return new Uint8Array(built.buffer);
    }

    it('planWorldSliceSpans：跨资产相邻 span 合并为单 span（segments/assetIds/crossAsset）并可关闭回退', () =>
    {
        const items = [
            { assetId: 'a', sliceIndex: 0, range: { start: 1000, endInclusive: 1499, byteLength: 500 }, pageIds: [1, 2], requestRank: 0 },
            { assetId: 'b', sliceIndex: 0, range: { start: 1560, endInclusive: 2059, byteLength: 500 }, pageIds: [3], requestRank: 1 },
            { assetId: 'a', sliceIndex: 1, range: { start: 4000, endInclusive: 4499, byteLength: 500 }, pageIds: [5], requestRank: 2 },
        ];
        const merged = planWorldSliceSpans(items, { maxGapBytes: 256, maxSlices: 8, maxBytes: 4096, crossAssetMerge: true });

        expect(merged.crossAssetSpans).toBe(1);
        expect(merged.crossAssetSlices).toBe(2);
        expect(merged.mergedSpans).toBe(1);
        expect(merged.mergedSlices).toBe(2);
        expect(merged.gapBytes).toBe(60);
        expect(merged.spans.map((s) => `${s.assetIds.join('+')}:${s.sliceIndexes.join(',')}`)).toEqual(['a+b:0,0', 'a:1']);
        const cross = merged.spans[0];

        expect(cross).toMatchObject({
            assetId: 'a',
            assetIds: ['a', 'b'],
            crossAsset: true,
            merged: true,
            rangeStart: 1000,
            rangeEnd: 2059,
            byteLength: 1060,
            gapBytes: 60,
            pageIds: [1, 2, 3],
            priority: 0,
        });
        expect(cross.segments.map((s) => `${s.assetId}:${s.sliceIndex}:${s.pageIds.join('|')}`)).toEqual(['a:0:1|2', 'b:0:3']);
        // 关闭跨资产合并：回退为按资产独立 span
        const separate = planWorldSliceSpans(items, { maxGapBytes: 256, maxSlices: 8, maxBytes: 4096, crossAssetMerge: false });

        expect(separate.crossAssetSpans).toBe(0);
        expect(separate.crossAssetSlices).toBe(0);
        expect(separate.spans.map((s) => `${s.assetId}:${s.sliceIndexes.join(',')}`)).toEqual(['a:0', 'b:0', 'a:1']);
        // 间隙超限 / 跨资产最大字节限制时不合并
        const tooWide = planWorldSliceSpans(items, { maxGapBytes: 16, crossAssetMerge: true });

        expect(tooWide.crossAssetSpans).toBe(0);
        const tooBig = planWorldSliceSpans(items, { maxGapBytes: 256, crossAssetMaxBytes: 900, crossAssetMerge: true });

        expect(tooBig.crossAssetSpans).toBe(0);
    });

    it('world.fetchDecodePages：跨资产 span 一次 Range 取回 + 各资产 Worker 解码（主线程 0 ms、bit-exact）', async () =>
    {
        const worldBytes = buildWorldOfTwoSmallAssets();
        const { url } = await serveFile(worldBytes, 'phase_e2_cross.vwp1');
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
            rangeGapAdaptive: false,
            rangeMergeGapBytes: 16384,
            rangeMergeMaxSlices: 8,
            rangeMergeMaxBytes: 256 * 1024,
            maxConcurrentSlices: 2,
            crossAssetMerge: true,
            bootstrapMergeMaxBytes: 64 * 1024,
        });

        expect(opened.kind).toBe('streaming');
        if (opened.kind !== 'streaming') return;
        const world = opened.world;

        worlds.push(world);
        expect(world.assets.size).toBe(2);
        expect(world.assetErrors.size).toBe(0);
        const pageIds = Array.from({ length: parsedAsset.header.totalPages }, (_, i) => i);
        const decoded = await world.fetchDecodePages([
            { assetId: 'a', pageIds },
            { assetId: 'b', pageIds },
        ]);

        expect(decoded.failedAssets).toEqual([]);
        expect(decoded.failedTasks).toBe(0);
        expect(decoded.crossAssetSpans).toBe(1);
        expect(decoded.crossAssetSlices).toBe(6);
        expect(decoded.crossAssetFetches).toBe(1);
        expect(decoded.crossAssetFetchedBytes).toBeGreaterThan(0);
        expect(decoded.plannedSpans).toBe(1);
        expect(decoded.mergedSpans).toBe(1);
        expect(decoded.mergedSlices).toBe(6);
        expect(decoded.mainThreadDecodeMs).toBe(0);
        expect(decoded.slicesDecoded).toBe(6);
        for (const assetId of ['a', 'b'])
        {
            const pages = decoded.pages.filter((p) => p.assetId === assetId);

            expect(pages).toHaveLength(parsedAsset.header.totalPages);
            for (const p of pages) expect(arraysEqual(p.payload, full.payloads[p.pageId])).toBe(true);
        }
        const st = world.stats();

        expect(st.worldPlanCalls).toBe(1);
        expect(st.worldPlannedSpans).toBe(1);
        expect(st.worldMergedSpans).toBe(1);
        expect(st.worldMergedSlices).toBe(6);
        expect(st.worldCrossAssetSpans).toBe(1);
        expect(st.worldCrossAssetSlices).toBe(6);
        expect(st.worldCrossAssetFetches).toBe(1);
        expect(st.worldCrossAssetFetchedBytes).toBeGreaterThan(0);
        expect(st.worldRequestedPages).toBe(6);
        expect(st.prefetchedSlices).toBe(6);
        expect(st.prefetchedBytes).toBeGreaterThan(0);
        expect(st.mainThreadDecodeMs).toBe(0);
        // 跨资产 span 由主线程 Range 一次取回（不再按资产各自 Worker fetch）
        expect(st.workerFetchRequests).toBe(0);
        // 世界前缀 2 + 资产引导合并 1（两资产总字节 ≤ 64 KiB）+ 跨资产 span 1
        expect(st.assetBootstrapMergedAssets).toBe(2);
        expect(st.assetBootstrapMergedRangeRequests).toBe(1);
        expect(st.assetBootstrapMergeSavedRequests).toBe(3);
        expect(st.rangeRequestsTotal).toBe(2 + 1 + 1);
        expect(st.rangeRequests206).toBe(st.rangeRequestsTotal);
        // 对照：关闭跨资产合并则按资产各自取回（2 个跨 slice span → Worker fetch 2 次）
        const openedSeparate = await openVwp1StreamingWorld({
            url,
            workerCount: 1,
            createWorker: factory.createWorker,
            maxRetries: 0,
            retryDelayMs: 0,
            workerFetch: true,
            rangeGapAdaptive: false,
            rangeMergeGapBytes: 16384,
            rangeMergeMaxSlices: 8,
            rangeMergeMaxBytes: 256 * 1024,
            maxConcurrentSlices: 2,
            crossAssetMerge: false,
            bootstrapMergeMaxBytes: 64 * 1024,
        });

        expect(openedSeparate.kind).toBe('streaming');
        if (openedSeparate.kind !== 'streaming') return;
        const separateWorld = openedSeparate.world;

        worlds.push(separateWorld);
        const separateDecoded = await separateWorld.fetchDecodePages([
            { assetId: 'a', pageIds },
            { assetId: 'b', pageIds },
        ]);

        expect(separateDecoded.crossAssetSpans).toBe(0);
        expect(separateDecoded.crossAssetFetches).toBe(0);
        expect(separateDecoded.mainThreadDecodeMs).toBe(0);
        expect(separateWorld.stats().workerFetchRequests).toBe(2);
        expect(separateWorld.stats().rangeRequestsTotal).toBe(2 + 1 + 2);
        expect(separateWorld.stats().worldCrossAssetFetches).toBe(0);
    });

    it('createWorldPageFetchScheduler：同批跨实例/跨资产请求合并为一次 world.fetchDecodePages（去重页/跨资产 span/bit-exact）', async () =>
    {
        const worldBytes = buildWorldOfTwoSmallAssets();
        const { url } = await serveFile(worldBytes, 'phase_e2_scheduler.vwp1');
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
            rangeGapAdaptive: false,
            rangeMergeGapBytes: 16384,
            rangeMergeMaxSlices: 8,
            rangeMergeMaxBytes: 256 * 1024,
            maxConcurrentSlices: 2,
            bootstrapMergeMaxBytes: 64 * 1024,
        });

        expect(opened.kind).toBe('streaming');
        if (opened.kind !== 'streaming') return;
        const world = opened.world;

        worlds.push(world);
        const scheduler = createWorldPageFetchScheduler(world, { batchWindowMs: 0 });
        const pageIds = Array.from({ length: parsedAsset.header.totalPages }, (_, i) => i);
        const fetcherA = scheduler.forAsset('a');
        const fetcherB = scheduler.forAsset('b');
        // 同时发起：资产 a 两个实例（页集合重叠 → 世界级去重）+ 资产 b（相邻 → 跨资产合并）
        const [ra1, ra2, rb] = await Promise.all([
            fetcherA.fetchDecodePages(pageIds),
            fetcherA.fetchDecodePages(pageIds),
            fetcherB.fetchDecodePages(pageIds),
        ]);

        expect(ra1.pages).toHaveLength(parsedAsset.header.totalPages);
        expect(ra2.pages).toHaveLength(parsedAsset.header.totalPages);
        expect(rb.pages).toHaveLength(parsedAsset.header.totalPages);
        for (const p of ra1.pages) expect(arraysEqual(p.payload, full.payloads[p.pageId])).toBe(true);
        for (const p of rb.pages) expect(arraysEqual(p.payload, full.payloads[p.pageId])).toBe(true);
        const ss = scheduler.stats();

        expect(ss.batches).toBe(1);
        expect(ss.maxBatchSeen).toBe(3);
        expect(ss.requests).toBe(3);
        expect(ss.worldPlanCalls).toBe(1);
        expect(ss.worldDedupedPages).toBe(parsedAsset.header.totalPages);
        expect(ss.worldCrossAssetSpans).toBe(1);
        expect(ss.pagesReturned).toBe(parsedAsset.header.totalPages * 3);
        const st = world.stats();

        expect(st.worldPlanCalls).toBe(1);
        expect(st.worldDedupedPages).toBe(parsedAsset.header.totalPages);
        expect(st.worldCrossAssetSpans).toBe(1);
        expect(st.worldCrossAssetFetches).toBe(1);
        expect(st.prefetchedSlices).toBe(6);
        expect(st.mainThreadDecodeMs).toBe(0);
        // 同一批同资产的 slice/decode 统计只归属首个请求方（避免重复计数）
        expect(ra1.slicesDecoded).toBe(3);
        expect(ra2.slicesDecoded).toBe(0);
        expect(rb.slicesDecoded).toBe(3);
        // 第二次请求全部命中解码页缓存（0 Range 增量）
        const rangeBefore = world.stats().rangeRequestsTotal;
        const cached = await fetcherA.fetchDecodePages(pageIds);

        expect(cached.cacheHits).toBe(parsedAsset.header.totalPages);
        expect(world.stats().rangeRequestsTotal).toBe(rangeBefore);
        expect(scheduler.stats().worldDedupedPages).toBe(parsedAsset.header.totalPages);
        scheduler.dispose();
    });

    it('streaming-controller 注入 fetchDecodePages：世界调度器接管页面取回（worldPlanCalls>0、收敛、bit-exact）', async () =>
    {
        const worldBytes = buildWorldOfTwoSmallAssets();
        const { url } = await serveFile(worldBytes, 'phase_e2_controller.vwp1');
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
            rangeMergeMaxSlices: 8,
            maxConcurrentSlices: 2,
        });

        expect(opened.kind).toBe('streaming');
        if (opened.kind !== 'streaming') return;
        const world = opened.world;

        worlds.push(world);
        const asset = world.getAsset('a')!;
        const scheduler = createWorldPageFetchScheduler(world, { batchWindowMs: 0 });
        const uploads = new Map<number, Uint8Array>();
        let maxVerts = 1;
        let maxIndexWords = 1;

        for (let p = 0; p < asset.vgc.header.totalPages; p++)
        {
            const layout = computePageUnpackLayout(asset.vgc.parsed, p);

            maxVerts = Math.max(maxVerts, layout.vertexCount);
            maxIndexWords = Math.max(maxIndexWords, layout.indexWordCount);
        }
        const slotBytes = asset.vgc.header.maxPageBytes + maxVerts * 20 + maxIndexWords * 4;
        const pool = createStreamingPagePool({
            memoryBudgetMB: 1,
            slotBytes,
            maxPageBytes: asset.vgc.header.maxPageBytes,
            pinnedPages: [0],
            onUpload: (e) => uploads.set(e.pageId, e.payload.slice()),
            onEvict: () => undefined,
        });
        let injectedCalls = 0;
        const fetcher = scheduler.forAsset('a');
        const controller = createVirtualMeshStreamingController({
            asset,
            pool,
            fetchDecodePages: (pages, options) =>
            {
                injectedCalls++;

                return fetcher.fetchDecodePages(pages, options);
            },
            readFeedbackRing: async () => encodeFeedbackRing(pageIdsOf(parsedAsset), 16).ring,
            feedbackIntervalFrames: 1,
            maxConcurrentSlices: 2,
            disposeAssetOnDispose: false,
        });

        await controller.init();
        const converged = await controller.waitForConverged({ maxIterations: 100, timeoutMs: 5000, pollIntervalMs: 1 });

        expect(converged).toBe(true);
        expect(injectedCalls).toBeGreaterThanOrEqual(2);
        const st = world.stats();

        expect(st.worldPlanCalls).toBeGreaterThanOrEqual(2);
        expect(st.worldRequestedPages).toBeGreaterThan(0);
        for (let p = 0; p < asset.vgc.header.totalPages; p++)
        {
            expect(uploads.has(p)).toBe(true);
            expect(arraysEqual(uploads.get(p)!, full.payloads[p])).toBe(true);
        }
        scheduler.dispose();
    });

    it('共享 GPU 解码流去重：同资产不同变换实例复用 vertexPos/vertexNormal/indices/payload 四流块与上传（释放引用计数）', async () =>
    {
        const sharedOptions = {
            memoryBudgetMB: 2,
            dedupeDecodedStreams: true,
            streamShares: { vertex: 0.4, indices: 0.3, payload: 0.3 },
        };
        const pool = createSharedGpuPagePool(sharedOptions);
        const dedupePool = createSharedGpuPagePool({ ...sharedOptions, dedupeDecodedStreams: false });
        const payload = new Uint8Array(6000);
        const indices = new Uint32Array(512);
        const vertexPos = new Float32Array(128 * 4);
        const vertexNormal = new Uint32Array(128);

        for (let i = 0; i < payload.length; i++) payload[i] = (i * 7 + 3) & 0xff;
        for (let i = 0; i < indices.length; i++) indices[i] = (i * 13 + 5) >>> 0;
        for (let i = 0; i < vertexPos.length; i++) vertexPos[i] = (i % 17) * 0.25 - 2;
        for (let i = 0; i < vertexNormal.length; i++) vertexNormal[i] = (i * 2654435761) >>> 0;
        for (const p of [pool, dedupePool])
        {
            p.registerOwner('citadel_128#0', {
                shareKeyForPage: (pageId) => `citadel_128#${pageId}`,
                estimatePageExtent: () => ({ vertexCount: 128, indexWordCount: indices.length, payloadBytes: payload.length }),
            });
            p.registerOwner('citadel_128#1', {
                shareKeyForPage: (pageId) => `citadel_128#${pageId}`,
                estimatePageExtent: () => ({ vertexCount: 128, indexWordCount: indices.length, payloadBytes: payload.length }),
            });
        }
        const info = { frame: 0, vertexCount: 128, indexWordCount: indices.length, payloadBytes: payload.length, shareKey: 'citadel_128#0' };
        const r0 = pool.installPage('citadel_128#0', 0, payload, info);
        // 共享规划：第二个实例需求页不重复预留任何流容量（四流均复用）
        const plan1 = pool.planAndEvict('citadel_128#1', [0], 0);
        const r1 = pool.installPage('citadel_128#1', 0, payload, info);
        const d0 = dedupePool.installPage('citadel_128#0', 0, payload, info);
        const d1 = dedupePool.installPage('citadel_128#1', 0, payload, { ...info, shareKey: undefined });

        expect(r0.ok && r1.ok && d0.ok && d1.ok).toBe(true);
        expect(plan1.requests).toEqual([0]);
        expect(r1.reused).toBe(false);
        // 顶点流（实例变换已分离到着色器 uniform）与 indices/payload 一样复用同一块偏移
        expect(r1.layout!.sharedVertices).toBe(true);
        expect(r1.layout!.sharedIndices).toBe(true);
        expect(r1.layout!.sharedPayload).toBe(true);
        expect(r1.layout!.vertexBlockStart).toBe(r0.layout!.vertexBlockStart);
        expect(r1.layout!.vertexBlockCount).toBe(r0.layout!.vertexBlockCount);
        expect(r1.layout!.vertBase).toBe(r0.layout!.vertBase);
        expect(r1.layout!.vertexPosByteOffset).toBe(r0.layout!.vertexPosByteOffset);
        expect(r1.layout!.vertexNormalByteOffset).toBe(r0.layout!.vertexNormalByteOffset);
        expect(r1.layout!.indexBlockStart).toBe(r0.layout!.indexBlockStart);
        expect(r1.layout!.indexBaseWord).toBe(r0.layout!.indexBaseWord);
        expect(r1.layout!.payloadBlockStart).toBe(r0.layout!.payloadBlockStart);
        expect(r1.layout!.payloadByteOffset).toBe(r0.layout!.payloadByteOffset);
        // 对照（关闭去重）：同 shareKey 也各自分配
        expect(d1.layout!.sharedVertices).toBe(false);
        expect(d1.layout!.sharedIndices).toBe(false);
        expect(d1.layout!.sharedPayload).toBe(false);
        expect(d1.layout!.vertexBlockStart).not.toBe(d0.layout!.vertexBlockStart);
        expect(d1.layout!.indexBlockStart).not.toBe(d0.layout!.indexBlockStart);
        expect(d1.layout!.payloadBlockStart).not.toBe(d0.layout!.payloadBlockStart);
        const st = pool.stats();
        const dst = dedupePool.stats();

        expect(st.residentPages).toBe(2);
        expect(st.sharedStreamPages).toBe(1);
        expect(st.sharedStreamHits).toBe(1);
        expect(st.sharedStreamBlocksSaved).toBeGreaterThan(0);
        expect(st.sharedStreamBytesSaved).toBe(st.sharedStreamBlocksSaved * st.blockBytes);
        expect(st.sharedStreamVertexBlocksSaved).toBeGreaterThan(0);
        expect(st.sharedStreamVertexBytesSaved).toBe(st.sharedStreamVertexBlocksSaved * (st.blockBytes + st.blockBytes / 4));
        expect(st.sharedStreamActiveKeys).toBe(1);
        expect(st.usedBytes).toBeLessThan(dst.usedBytes);
        expect(st.uploadBytes).toBeLessThan(dst.uploadBytes);
        // 写入一次四流（模拟 adapter 跳过共享流写入），两个 owner 读取同一共享块内容一致
        pool.writeStream('vertexPos', r0.layout!.vertexPosByteOffset, vertexPos);
        pool.writeStream('vertexNormal', r0.layout!.vertexNormalByteOffset, vertexNormal);
        pool.writeStream('indices', r0.layout!.indicesByteOffset, indices);
        pool.writeStream('payload', r0.layout!.payloadByteOffset, payload);
        const readVertexPos = await pool.readStreamBytes('vertexPos', r1.layout!.vertexPosByteOffset, vertexPos.byteLength);
        const readVertexNormal = await pool.readStreamBytes('vertexNormal', r1.layout!.vertexNormalByteOffset, vertexNormal.byteLength);
        const readIndices = await pool.readStreamBytes('indices', r1.layout!.indicesByteOffset, indices.byteLength);
        const readPayload = await pool.readStreamBytes('payload', r1.layout!.payloadByteOffset, payload.byteLength);

        expect(arraysEqual(readVertexPos, new Uint8Array(vertexPos.buffer))).toBe(true);
        expect(arraysEqual(readVertexNormal, new Uint8Array(vertexNormal.buffer))).toBe(true);
        expect(arraysEqual(readIndices, new Uint8Array(indices.buffer))).toBe(true);
        expect(arraysEqual(readPayload, payload)).toBe(true);
        // 淘汰第一个 owner：共享块仍被第二个 owner 引用，四流均不释放
        expect(pool.evictPage('citadel_128#0', 0, 'manual', 1)).toBe(true);
        expect(pool.isResident('citadel_128#1', 0)).toBe(true);
        expect(pool.stats().sharedStreamActiveKeys).toBe(1);
        expect(pool.stats().vertex.usedBlocks).toBeGreaterThan(1);
        const keptPayload = await pool.readStreamBytes('payload', r1.layout!.payloadByteOffset, payload.byteLength);
        const keptVertexPos = await pool.readStreamBytes('vertexPos', r1.layout!.vertexPosByteOffset, vertexPos.byteLength);

        expect(arraysEqual(keptPayload, payload)).toBe(true);
        expect(arraysEqual(keptVertexPos, new Uint8Array(vertexPos.buffer))).toBe(true);
        // 淘汰最后一个引用：共享块释放、记录清空、arena 只保留哑页块
        expect(pool.evictPage('citadel_128#1', 0, 'manual', 2)).toBe(true);
        const after = pool.stats();

        expect(after.residentPages).toBe(0);
        expect(after.sharedStreamActiveKeys).toBe(0);
        expect(after.indices.usedBlocks).toBe(1);
        expect(after.payload.usedBlocks).toBe(1);
        expect(after.vertex.usedBlocks).toBe(1);
    });
});

function pageIdsOf(vgc: VgcParsed): number[]
{
    return Array.from({ length: vgc.header.totalPages }, (_, i) => i);
}
