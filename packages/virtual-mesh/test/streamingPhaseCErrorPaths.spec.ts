/**
 * #1059 Phase C 错误路径/边缘补充（世界流式 Range + 控制器）：
 * - 世界引导：Content-Range 缺 total、前缀 200 回退、fetchWorldBytes 整包长度不一致；
 * - 世界取页：单资产取页失败隔离/非隔离抛错、取页中取消、未知资产/abort 打开失败、slice 访问越界；
 * - 世界贴图并行：单贴图失败传播、运行中取消、并发 runner 提前退出；
 * - 控制器：CPU 兜底抛错/非法页过滤、legacy Uint32Array 回读、ring 容量同步、根页/无效秩分组跳过、
 *   onFrameRendered 节流分支、并发 pump 合并与 waitForIdle、admission 冷却跳过等。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseVgc } from '../src/format/vgc-format';
import { computePageUnpackLayout } from '../src/GPU/page-unpack';
import { createStreamingPagePool } from '../src/GPU/streaming-page-pool';
import { createVirtualMeshStreamingController } from '../src/streaming/streaming-controller';
import { encodeFeedbackRing } from '../src/streaming/feedback-ring';
import { openVwp1StreamingWorld } from '../src/streaming/world-streaming';
import { parseVwp1 } from '../src/world/vwp1-format';
import { startRangeServer } from '../../../tools/vgm-offline/range-server.mjs';
import { encodeVgcFromFile, small16VgmPath } from './helpers/streamingFixtures';

const testDir = dirname(fileURLToPath(import.meta.url));
const worldDemoPath = join(testDir, '..', '..', 'feng3d', 'examples', 'resources', 'virtual-mesh', 'world', 'world_demo.vwp1');

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer
{
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function worldBytes(): Uint8Array
{
    const buf = readFileSync(worldDemoPath);

    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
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

describe('@feng3d/virtual-mesh #1059 Phase C 世界流式错误路径', () =>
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

    async function serveFile(bytes: Uint8Array, filename: string, range = true)
    {
        const dir = mkdtempSync(join(tmpdir(), 'vm1059ce2-'));

        writeFileSync(join(dir, filename), bytes);
        tempDirs.push(dir);
        const started = await startRangeServer({ root: dir, enableRange: range, queryRange: true });

        servers.push(started);

        return { url: `${started.url}/${filename}`, bytes };
    }

    function rangeOf(init?: RequestInit): { start: number; end: number } | null
    {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const value = headers.Range ?? headers.range;
        const m = /bytes=(\d+)-(\d+)/.exec(value ?? '');

        return m ? { start: Number(m[1]), end: Number(m[2]) } : null;
    }

    it('引导异常：Content-Range 缺 total、前缀 200 整包回退、资产整包回退长度不一致', async () =>
    {
        const bytes = worldBytes();
        const nativeFetch = globalThis.fetch;
        // 1) Content-Range total 为 * → 缺少合法总长度
        const noTotalFetch = ((_input: RequestInfo | URL, _init?: RequestInit) => Promise.resolve(new Response(bytes.subarray(0, 256), {
            status: 206,
            headers: { 'Content-Range': 'bytes 0-255/*' },
        }))) as typeof fetch;

        await expect(openVwp1StreamingWorld({ url: 'http://invalid/world.vwp1', fetchImpl: noTotalFetch, workerCount: 0, maxRetries: 0 }))
            .rejects.toThrow(/缺少合法 Content-Range total/);

        // 2) 前缀第二次 Range 返回 200 整包 → fallback range-unsupported，携带完整字节
        const served = await serveFile(bytes, 'world_demo.vwp1');

        // 用本地 server 提供第一个 Range；第二次请求（start=256）由包装器返回 200 整包
        const localWrapper = ((input: RequestInfo | URL, init?: RequestInit) =>
        {
            const range = rangeOf(init);

            if (range && range.start === 256)
            {
                return Promise.resolve(new Response(bytes.slice(), { status: 200 }));
            }

            return nativeFetch(input, init);
        }) as typeof fetch;
        const fb = await openVwp1StreamingWorld({ url: served.url, fetchImpl: localWrapper, workerCount: 0, maxRetries: 0 });

        expect(fb.kind).toBe('fallback');
        if (fb.kind === 'fallback')
        {
            expect(fb.reason).toBe('range-unsupported');
            expect(fb.fullBody?.byteLength).toBe(bytes.byteLength);
        }

        // 3) 资产引导请求返回 200 但长度 != 文件总长：fetchWorldBytes 长度校验抛错
        const parsedFull = parseVwp1(toArrayBuffer(bytes));
        const targetAsset = parsedFull.assets[0];
        const fullMismatch = ((input: RequestInfo | URL, init?: RequestInit) =>
        {
            const range = rangeOf(init);

            if (range && range.start === targetAsset.offset)
            {
                return Promise.resolve(new Response(new Uint8Array(100), { status: 200 }));
            }

            return nativeFetch(input, init);
        }) as typeof fetch;
        const opened = await openVwp1StreamingWorld({ url: served.url, fetchImpl: fullMismatch, workerCount: 0, maxRetries: 0 });

        expect(opened.kind).toBe('streaming');
        if (opened.kind !== 'streaming') return;
        const world = opened.world;

        worlds.push(world);
        expect(world.assets.size).toBeLessThan(world.parsed.assets.length);
        expect(world.assetErrors.size).toBeGreaterThanOrEqual(1);
        expect([...world.assetErrors.values()].join('|')).toMatch(/整包回退长度 100|解压|VGC1/);
        // isolateAssetErrors=false 时直接抛错
        await expect(openVwp1StreamingWorld({
            url: served.url,
            fetchImpl: fullMismatch,
            workerCount: 0,
            maxRetries: 0,
            isolateAssetErrors: false,
        })).rejects.toThrow(/整包回退长度 100|解压|VGC1/);
    });

    it('取页失败：隔离/非隔离抛错、在途取消、未知资产与 abort 打开失败、slice 访问越界', async () =>
    {
        const bytes = worldBytes();
        const { url } = await serveFile(bytes, 'world_demo.vwp1');
        const nativeFetch = globalThis.fetch;
        let failRange: { start: number; end: number } | null = null;
        let holdRange: { start: number; end: number } | null = null;
        const wrapper = ((input: RequestInfo | URL, init?: RequestInit) =>
        {
            const range = rangeOf(init);

            if (range && failRange && range.start === failRange.start)
            {
                return Promise.resolve(new Response('fail', { status: 500 }));
            }
            if (range && holdRange && range.start === holdRange.start)
            {
                return new Promise<Response>((resolve, reject) =>
                {
                    const timer = setTimeout(() => resolve(nativeFetch(input, init)), 50);

                    init?.signal?.addEventListener('abort', () =>
                    {
                        clearTimeout(timer);
                        const err = new Error('aborted');

                        err.name = 'AbortError';
                        reject(err);
                    }, { once: true });
                });
            }

            return nativeFetch(input, init);
        }) as typeof fetch;
        const opened = await openVwp1StreamingWorld({
            url,
            fetchImpl: wrapper,
            workerCount: 0,
            maxRetries: 0,
            retryDelayMs: 0,
            maxConcurrentSlices: 1,
        });

        expect(opened.kind).toBe('streaming');
        if (opened.kind !== 'streaming') return;
        const world = opened.world;

        worlds.push(world);
        const asset = [...world.assets.values()].find((a) => a.vgc.header.totalPages > a.vgc.header.rootPageCount);

        expect(asset).toBeTruthy();
        const target = asset!;
        const nonRootPage = Array.from({ length: target.vgc.header.totalPages }, (_, i) => i).find((p) => !target.vgc.pageEntries[p].isRoot)!;
        const rank = target.vgc.pidToPhysRank[nonRootPage];
        const sliceIndex = Math.floor(rank / target.vgc.header.pagesPerSlice);
        const slice = target.sliceWorldRanges[sliceIndex];

        // slice 访问越界
        expect(() => target.sliceWorldRange(-1)).toThrow(/越界/);
        expect(() => target.sliceWorldUrl(999)).toThrow(/越界/);
        // 隔离：单资产取页失败不拖垮整体，记录 failedAssets/failedTasks
        failRange = { start: slice.worldByteOffset, end: slice.endInclusive };
        const isolated = await world.fetchDecodePages([{ assetId: target.assetId, pageIds: [nonRootPage] }]);

        expect(isolated.items.length).toBe(1);
        expect(isolated.items[0].ok).toBe(false);
        expect(isolated.items[0].aborted).toBe(false);
        expect(isolated.failedAssets).toContain(target.assetId);
        expect(isolated.failedTasks).toBeGreaterThan(0);
        expect(world.stats().fetchErrorCount).toBeGreaterThan(0);
        // 非隔离：单任务失败直接抛错（isolateErrors=false）
        await expect(world.fetchDecodePages([{ assetId: target.assetId, pageIds: [nonRootPage] }], { isolateErrors: false }))
            .rejects.toThrow(/HTTP 500|VGC1 Range/);
        // 在途取消：延迟 slice 响应，外部 signal 取消 → cancelledTasks/cancelledAssets
        failRange = null;
        holdRange = { start: slice.worldByteOffset, end: slice.endInclusive };
        const aborter = new AbortController();
        const pending = world.fetchDecodePages([{ assetId: target.assetId, pageIds: [nonRootPage] }], { signal: aborter.signal });

        await new Promise((r) => setTimeout(r, 5));
        aborter.abort();
        const cancelled = await pending;

        expect(cancelled.cancelledTasks).toBeGreaterThan(0);
        expect(cancelled.failedTasks).toBe(0);
        expect(cancelled.cancelledAssets).toContain(target.assetId);
        expect(cancelled.items[0].aborted).toBe(true);
        holdRange = null;
        // 未知资产取页：隔离返回失败项；非隔离抛错
        const unknownIsolated = await world.fetchDecodePages([{ assetId: 'missing-asset', pageIds: [0] }]);

        expect(unknownIsolated.failedAssets).toContain('missing-asset');
        await expect(world.fetchDecodePages([{ assetId: 'missing-asset', pageIds: [0] }], { isolateErrors: false }))
            .rejects.toThrow(/未知资产/);
        // 未打开资产 + 预取消 signal：打开失败进入隔离 cancelled 分支（cancelledTasks++）
        const failOpenFetch = ((input: RequestInfo | URL, init?: RequestInit) =>
        {
            const range = rangeOf(init);

            if (range && range.start === asset!.entry.offset)
            {
                return Promise.resolve(new Response('open fail', { status: 500 }));
            }

            return nativeFetch(input, init);
        }) as typeof fetch;
        const partialOpen = await openVwp1StreamingWorld({
            url,
            fetchImpl: failOpenFetch,
            workerCount: 0,
            maxRetries: 0,
            retryDelayMs: 0,
        });

        expect(partialOpen.kind).toBe('streaming');
        if (partialOpen.kind !== 'streaming') return;
        const partialWorld = partialOpen.world;

        worlds.push(partialWorld);
        expect(partialWorld.assets.has(target.assetId)).toBe(false);
        const preAborted = new AbortController();

        preAborted.abort();
        const abortedOpen = await partialWorld.fetchDecodePages([{ assetId: target.assetId, pageIds: [nonRootPage] }], { signal: preAborted.signal });

        expect(abortedOpen.cancelledTasks).toBeGreaterThan(0);
        expect(abortedOpen.cancelledAssets).toContain(target.assetId);
        expect(abortedOpen.failedAssets).toEqual([]);
        expect(abortedOpen.items[0].aborted).toBe(true);
    });

    it('世界贴图并行失败传播/运行中取消/并发 runner 提前退出', async () =>
    {
        const bytes = worldBytes();
        const { url } = await serveFile(bytes, 'world_demo.vwp1');
        const nativeFetch = globalThis.fetch;
        // 先获取贴图世界范围
        const probeOpen = await openVwp1StreamingWorld({ url, workerCount: 0, maxRetries: 0, textureConcurrency: 2 });

        expect(probeOpen.kind).toBe('streaming');
        if (probeOpen.kind !== 'streaming') return;
        const probeWorld = probeOpen.world;

        worlds.push(probeWorld);
        const textures = probeWorld.parsed.textures;
        const firstTexture = textures[0];
        let failStart = firstTexture.offset;
        let holdTexture = false;
        let failMode: 'fail' | 'hold' = 'fail';
        const wrapper = ((input: RequestInfo | URL, init?: RequestInit) =>
        {
            const range = rangeOf(init);

            if (range && range.start === failStart)
            {
                if (failMode === 'fail') return Promise.resolve(new Response('tex fail', { status: 500 }));
                if (holdTexture)
                {
                    return new Promise<Response>((resolve, reject) =>
                    {
                        const timer = setTimeout(() => resolve(nativeFetch(input, init)), 50);

                        init?.signal?.addEventListener('abort', () =>
                        {
                            clearTimeout(timer);
                            const err = new Error('aborted');

                            err.name = 'AbortError';
                            reject(err);
                        }, { once: true });
                    });
                }
            }

            return nativeFetch(input, init);
        }) as typeof fetch;
        const opened = await openVwp1StreamingWorld({
            url,
            fetchImpl: wrapper,
            workerCount: 0,
            maxRetries: 0,
            retryDelayMs: 0,
            textureConcurrency: 2,
        });

        expect(opened.kind).toBe('streaming');
        if (opened.kind !== 'streaming') return;
        const world = opened.world;

        worlds.push(world);
        // 单贴图失败：并发 2 时另一 runner 继续后在下轮看到 firstError 提前退出
        await expect(world.loadAllTextures()).rejects.toThrow(/HTTP 500|VGC1 Range/);
        expect(world.stats().textureRangeRequests).toBeGreaterThanOrEqual(1);
        // 运行中取消：延迟首个贴图请求后 abort → 拒绝 AbortError
        failMode = 'hold';
        holdTexture = true;
        const aborter = new AbortController();
        const pending = world.loadAllTextures({ signal: aborter.signal });

        await new Promise((r) => setTimeout(r, 5));
        aborter.abort();
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
        holdTexture = false;
    });
});

describe('@feng3d/virtual-mesh #1059 Phase C 控制器错误/节流/并发边界', () =>
{
    const assets: Array<{ dispose: () => void }> = [];

    afterEach(() =>
    {
        while (assets.length > 0) assets.pop()!.dispose();
    });

    function makeVgc()
    {
        const { buffer } = encodeVgcFromFile(small16VgmPath, 1);
        const vgc = parseVgc(toArrayBuffer(buffer));

        return { vgc, slotBytes: computeSlotBytes(vgc), totalPages: vgc.header.totalPages };
    }

    function makeFakeAsset(vgc: ReturnType<typeof parseVgc>, fetchImpl?: (pages: readonly number[]) => Promise<unknown>)
    {
        return {
            vgc,
            dag: null as never,
            pageCache: { get: () => undefined, put: () => true, stats: () => ({}), clear: () => {} },
            workerPool: { stats: () => ({ workerCount: 0 }) },
            fetchDecodePages: fetchImpl ?? (async (pages: readonly number[]) => ({
                pages: pages.map((pageId) => ({ pageId, payload: new Uint8Array(16) })),
                requested: pages.length,
                cacheHits: 0,
                slicesRequested: 0,
                slicesDecoded: 0,
                decodeMs: 0,
                roundTripMs: 0,
                mainThreadDecodeMs: 0,
            })),
            dispose: () => {},
        } as never;
    }

    function makePool(vgc: ReturnType<typeof parseVgc>, slotBytes: number, slots = 8)
    {
        return createStreamingPagePool({
            memoryBudgetMB: Math.max(1, (slotBytes * slots) / (1024 * 1024)),
            slotBytes,
            maxPageBytes: vgc.header.maxPageBytes,
            pinnedPages: [0],
        });
    }

    it('CPU 兜底抛错/非法页过滤/legacy ring 回读/容量同步/overflow 无回调', async () =>
    {
        const { vgc, slotBytes, totalPages } = makeVgc();
        const pool = makePool(vgc, slotBytes);
        // 1) 无反馈源 + getCpuDemandPages 抛错 → 记录 lastError，需求为空
        const throwing = createVirtualMeshStreamingController({
            asset: makeFakeAsset(vgc),
            pool,
            getCpuDemandPages: () =>
            {
                throw new Error('cpu demand boom');
            },
            disposeAssetOnDispose: false,
        });

        await throwing.pumpOnce({ forceFeedback: true });
        expect(throwing.stats().lastError).toContain('CPU 兜底需求失败：cpu demand boom');
        expect(throwing.stats().lastDemandPages).toBe(0);
        throwing.dispose();
        // 2) 非法/重复页过滤 → 需求仍为空
        const filtered = createVirtualMeshStreamingController({
            asset: makeFakeAsset(vgc),
            pool,
            getCpuDemandPages: () => [-1, 1.5, totalPages, totalPages + 5, NaN, 0, 0],
            disposeAssetOnDispose: false,
        });

        await filtered.pumpOnce({ forceFeedback: true });
        expect(filtered.stats().lastDemandPages).toBe(1); // 仅页 0（根页）合法
        expect(filtered.stats().cpuFallbackDemandFrames).toBe(1);
        filtered.dispose();
        // 3) legacy Uint32Array 回读 + count 非有限 + 有效 ring
        const legacy = createVirtualMeshStreamingController({
            asset: makeFakeAsset(vgc),
            pool,
            readFeedbackRing: async () => encodeFeedbackRing([1], 4).ring as never,
            feedbackIntervalFrames: 1,
            disposeAssetOnDispose: false,
        });

        await legacy.pumpOnce({ forceFeedback: true });
        expect(legacy.stats().gpuFeedbackFrames).toBe(1);
        expect(legacy.stats().feedbackTouches).toBe(1);
        legacy.dispose();
        const nanCount = createVirtualMeshStreamingController({
            asset: makeFakeAsset(vgc),
            pool,
            readFeedbackRing: async () => ({ ring: encodeFeedbackRing([2], 4).ring, count: NaN }),
            feedbackIntervalFrames: 1,
            disposeAssetOnDispose: false,
        });

        await nanCount.pumpOnce({ forceFeedback: true });
        expect(nanCount.stats().feedbackMaxFeedbackCount).toBe(0);
        expect(nanCount.stats().gpuFeedbackFrames).toBe(1);
        nanCount.dispose();
        // 4) effectiveSize 增长同步 currentRingCapacity（无 getFeedbackRingCapacity 回退）
        let ringSize = 4;
        const growCap = createVirtualMeshStreamingController({
            asset: makeFakeAsset(vgc),
            pool,
            readFeedbackRing: async () => ({ ring: encodeFeedbackRing([1], 4).ring, count: 1 }),
            getFeedbackRingSize: () => ringSize,
            feedbackIntervalFrames: 1,
            disposeAssetOnDispose: false,
        });

        await growCap.pumpOnce({ forceFeedback: true });
        expect(growCap.stats().feedbackRingSize).toBe(4);
        ringSize = 8;
        await growCap.pumpOnce({ forceFeedback: true });
        expect(growCap.stats().feedbackRingSize).toBe(8);
        expect(growCap.stats().feedbackRingCapacity).toBe(8);
        expect(growCap.stats().feedbackRingOverflowFrames).toBe(0);
        growCap.dispose();
        // 5) count 超容量且无 applyFeedbackOverflow 回调 → 建议扩容但 actual 未变；CPU 并集抛错记录
        const overflowBlend = createVirtualMeshStreamingController({
            asset: makeFakeAsset(vgc),
            pool,
            readFeedbackRing: async () => ({ ring: encodeFeedbackRing([1, 2, 3, 4], 4).ring, count: 100 }),
            getFeedbackRingSize: () => 4,
            getFeedbackRingCapacity: () => 4,
            getCpuDemandPages: () =>
            {
                throw new Error('blend cpu boom');
            },
            feedbackIntervalFrames: 1,
            disposeAssetOnDispose: false,
        });

        await overflowBlend.pumpOnce({ forceFeedback: true });
        const os = overflowBlend.stats();

        expect(os.feedbackRingOverflowFrames).toBe(1);
        expect(os.feedbackRingExpansions).toBe(0);
        expect(os.feedbackRingSize).toBe(4);
        expect(os.feedbackCpuBlendFrames).toBe(1);
        expect(os.lastError).toContain('CPU 兜底需求失败：blend cpu boom');
        overflowBlend.dispose();
    });

    it('需求分组跳过根页/无效 rank、闭环节流跳过分支与单池循环', async () =>
    {
        const { vgc, slotBytes, totalPages } = makeVgc();
        const pool = makePool(vgc, slotBytes);
        // 根页未驻留时进入 toFetch 但分组跳过（不请求 slice）
        const rootOnly = createVirtualMeshStreamingController({
            asset: makeFakeAsset(vgc),
            pool,
            getCpuDemandPages: () => [0],
            disposeAssetOnDispose: false,
        });

        await rootOnly.pumpOnce({ forceFeedback: true });
        expect(rootOnly.stats().plannedRequests).toBe(1);
        expect(rootOnly.stats().sliceJobsAttempted).toBe(0);
        expect(rootOnly.stats().lastUnresolvedPages).toBe(1);
        rootOnly.dispose();
        // rank<0 的非根页：分组跳过
        const savedRank = vgc.pidToPhysRank[1];

        vgc.pidToPhysRank[1] = -1;
        const badRank = createVirtualMeshStreamingController({
            asset: makeFakeAsset(vgc),
            pool,
            getCpuDemandPages: () => [1],
            disposeAssetOnDispose: false,
        });

        await badRank.pumpOnce({ forceFeedback: true });
        expect(badRank.stats().plannedRequests).toBe(1);
        expect(badRank.stats().sliceJobsAttempted).toBe(0);
        expect(badRank.stats().lastUnresolvedPages).toBe(1);
        badRank.dispose();
        vgc.pidToPhysRank[1] = savedRank;
        // 节流跳过：空闲读（lastReadEmpty=true）与非空读（throttled）分支
        const idle = createVirtualMeshStreamingController({
            asset: makeFakeAsset(vgc),
            pool,
            readFeedbackRing: async () => ({ ring: new Uint32Array(4), count: 0 }),
            feedbackIntervalFrames: 5,
            disposeAssetOnDispose: false,
        });

        await idle.pumpOnce({ forceFeedback: true });
        expect(idle.stats().feedbackEmptyReads).toBe(1);
        idle.onFrameRendered(); // 未到期且上次空读 → idleSkips
        expect(idle.stats().feedbackSkippedReads).toBe(1);
        expect(idle.stats().feedbackIdleSkips).toBe(1);
        expect(idle.stats().feedbackThrottledSkips).toBe(0);
        idle.dispose();
        const throttled = createVirtualMeshStreamingController({
            asset: makeFakeAsset(vgc),
            pool,
            readFeedbackRing: async () => ({ ring: encodeFeedbackRing([1], 4).ring, count: 1 }),
            feedbackIntervalFrames: 5,
            disposeAssetOnDispose: false,
        });

        await throttled.pumpOnce({ forceFeedback: true });
        throttled.onFrameRendered(); // 未到期且上次非空读 → throttledSkips
        expect(throttled.stats().feedbackSkippedReads).toBe(1);
        expect(throttled.stats().feedbackThrottledSkips).toBe(1);
        expect(throttled.stats().feedbackIdleSkips).toBe(0);
        throttled.dispose();
        // 无反馈源且无 CPU 需求 → onFrameRendered 不触发
        const silent = createVirtualMeshStreamingController({
            asset: makeFakeAsset(vgc),
            pool,
            disposeAssetOnDispose: false,
        });

        silent.onFrameRendered();
        expect(silent.stats().pumpCalls).toBe(0);
        silent.dispose();
        // 总页数/预算边界：admission 关闭时安装失败仅计 pagesRejectedBudget（不写 admissionRejectedNoSlot）
        const tinyPool = createStreamingPagePool({
            memoryBudgetMB: 1,
            slotBytes,
            maxPageBytes: vgc.header.maxPageBytes,
            pinnedPages: [0],
        });
        const noAdmission = createVirtualMeshStreamingController({
            asset: makeFakeAsset(vgc, async (pages) => ({
                pages: pages.map((pageId) => ({ pageId, payload: new Uint8Array(vgc.header.maxPageBytes + 8) })),
                requested: pages.length,
                cacheHits: 0,
                slicesRequested: 0,
                slicesDecoded: 0,
                decodeMs: 0,
                roundTripMs: 0,
                mainThreadDecodeMs: 0,
            })),
            pool: tinyPool,
            getCpuDemandPages: () => Array.from({ length: totalPages - 1 }, (_, i) => i + 1),
            disposeAssetOnDispose: false,
        });

        await noAdmission.pumpOnce({ forceFeedback: true });
        expect(noAdmission.stats().admissionEnabled).toBe(false);
        expect(noAdmission.stats().admissionRejectedNoSlot).toBe(0);
        expect(noAdmission.stats().pagesRejectedBudget).toBeGreaterThan(0);
        noAdmission.dispose();
    });

    it('并发 pump 合并、waitForIdle 等待在途、init 幂等与 root 安装失败', async () =>
    {
        const { vgc, slotBytes } = makeVgc();
        const pool = makePool(vgc, slotBytes);
        let resolveFetch: ((value: unknown) => void) | null = null;
        let calls = 0;
        const deferredAsset = makeFakeAsset(vgc, async (pages: readonly number[]) =>
        {
            calls++;
            if (calls === 1)
            {
                // 根页初始化直接返回
                return {
                    pages: pages.map((pageId) => ({ pageId, payload: new Uint8Array(16) })),
                    requested: pages.length,
                    cacheHits: 0,
                    slicesRequested: 0,
                    slicesDecoded: 0,
                    decodeMs: 0,
                    roundTripMs: 0,
                    mainThreadDecodeMs: 0,
                };
            }

            return new Promise((resolve) =>
            {
                resolveFetch = resolve;
            });
        });
        const controller = createVirtualMeshStreamingController({
            asset: deferredAsset,
            pool,
            getCpuDemandPages: () => [1],
            disposeAssetOnDispose: false,
        });

        await controller.init();
        await controller.init(); // 幂等
        expect(calls).toBe(1);
        const p1 = controller.pumpOnce({ forceFeedback: true });
        const p2 = controller.pumpOnce({ forceFeedback: true });

        expect(p2).toBe(p1);
        const idle = controller.waitForIdle();

        await new Promise((r) => setTimeout(r, 0));
        expect(calls).toBe(2);
        resolveFetch!({
            pages: [{ pageId: 1, payload: new Uint8Array(16) }],
            requested: 1,
            cacheHits: 0,
            slicesRequested: 0,
            slicesDecoded: 0,
            decodeMs: 0,
            roundTripMs: 0,
            mainThreadDecodeMs: 0,
        });
        await Promise.all([p1, idle]);
        expect(controller.stats().pagesInstalled).toBeGreaterThanOrEqual(2);
        // dispose 幂等
        controller.dispose();
        controller.dispose();
        // 根页安装失败（载荷过大）→ init 抛错
        const failPool = createStreamingPagePool({
            memoryBudgetMB: 1,
            slotBytes,
            maxPageBytes: vgc.header.maxPageBytes,
            pinnedPages: [0],
        });
        const badRoot = createVirtualMeshStreamingController({
            asset: makeFakeAsset(vgc, async (pages) => ({
                pages: pages.map((pageId) => ({ pageId, payload: new Uint8Array(vgc.header.maxPageBytes + 1) })),
                requested: pages.length,
                cacheHits: 0,
                slicesRequested: 0,
                slicesDecoded: 0,
                decodeMs: 0,
                roundTripMs: 0,
                mainThreadDecodeMs: 0,
            })),
            pool: failPool,
            disposeAssetOnDispose: false,
        });

        await expect(badRoot.init()).rejects.toThrow(/根页 0 安装失败/);
        badRoot.dispose();
    });
});
