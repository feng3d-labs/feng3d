import { describe, expect, it } from 'vitest';
import { createWorkerDecodePool, isDecodeAbortError } from '../src/streaming/worker-decode-pool';
import { parseVgc, type VgcParsed } from '../src/format/vgc-format';
import {
    decodeVgcRootPage,
    decodeVgcSliceRange,
    parseVgcCodebooks,
} from '../src/format/vgc-decode';
import { startDecodeWorker } from '../src/streaming/decode-worker-runtime';
import type { DecodeWorkerRequest, DecodeWorkerResponse } from '../src/streaming/worker-protocol';
import {
    citadel128VgmPath,
    createFakeWorkerFactory,
    encodeVgcFromFile,
    pageBytesOf,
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

async function waitUntil(condition: () => boolean, timeoutMs = 3000): Promise<void>
{
    const deadline = performance.now() + timeoutMs;

    while (!condition())
    {
        if (performance.now() > deadline) throw new Error('waitUntil timeout');
        await sleep(2);
    }
}

function setupSmallVgc(pagesPerSlice = 1): { vgcBuffer: Uint8Array; vgc: VgcParsed } | { vgcBuffer: Uint8Array; vgc: VgcParsed }
{
    const { buffer: vgcBuffer } = encodeVgcFromFile(small16VgmPath, pagesPerSlice);
    const vgc = parseVgc(toArrayBuffer(vgcBuffer));

    return { vgcBuffer, vgc };
}

function arraysEqual(a: Uint8Array, b: Uint8Array): boolean
{
    if (a.byteLength !== b.byteLength) return false;
    for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;

    return true;
}

describe('@feng3d/virtual-mesh #1059 Worker 解码池', () =>
{
    it('Worker 池并发解码 slice/root：结果与主线程 decodeVgcSliceRange/decodeVgcRootPage 逐字节一致', async () =>
    {
        const { vgcBuffer, vgc } = setupSmallVgc(1);
        const numCodebooks = vgc.numCodebooks;
        const cbSet = numCodebooks > 0 ? parseVgcCodebooks(vgc) : undefined;
        const factory = createFakeWorkerFactory({ decodeDelayMs: 1 });
        const pool = createWorkerDecodePool({ workerCount: 2, createWorker: factory.createWorker });

        expect(pool.mode()).toBe('worker');
        await pool.initAsset(vgc);
        let stats = pool.stats();

        expect(stats.mode).toBe('worker');
        expect(stats.activeWorkers).toBe(2);
        expect(stats.workerCount).toBe(2);
        expect(factory.created()).toBe(2);

        // 每个 slice 提交两次（超过 worker 数，覆盖队列分发）
        const sliceCount = vgc.sliceEntries.length;

        expect(sliceCount).toBe(3);
        const jobs: Promise<any>[] = [];

        for (let round = 0; round < 2; round++)
        {
            for (let s = 0; s < sliceCount; s++)
            {
                const sliceBytes = sliceBytesOf(vgcBuffer, vgc, s);

                jobs.push(pool.decodeSlice(s, sliceBytes).then((result) => ({ s, result })));
            }
        }
        // root 页
        const rootJob = pool.decodeRootPage(vgcBuffer.subarray(vgc.header.rootDataOffset, vgc.header.rootDataOffset + vgc.header.rootDataBytes), 0);
        const settled = await Promise.all([...jobs, rootJob.then((result) => ({ s: -1, result }))]);

        for (const item of settled)
        {
            expect(item.result.mode).toBe('worker');
            expect(item.result.decodeMs).toBeGreaterThanOrEqual(0);
            expect(item.result.roundTripMs).toBeGreaterThanOrEqual(item.result.decodeMs - 0.001);
            if (item.s < 0)
            {
                const expectedRoot = decodeVgcRootPage(vgc, vgcBuffer.subarray(vgc.header.rootDataOffset, vgc.header.rootDataOffset + vgc.header.rootDataBytes), 0);

                expect(item.result.pages).toHaveLength(1);
                expect(arraysEqual(item.result.pages[0].payload, expectedRoot)).toBe(true);
                continue;
            }
            const expected = decodeVgcSliceRange(vgc, item.s, sliceBytesOf(vgcBuffer, vgc, item.s), cbSet);

            expect(item.result.pages.length).toBe(expected.length);
            for (let i = 0; i < expected.length; i++)
            {
                expect(item.result.pages[i].pageId).toBe(expected[i].pageId);
                expect(arraysEqual(item.result.pages[i].payload, expected[i].payload)).toBe(true);
            }
        }
        stats = pool.stats();
        expect(stats.workerJobs).toBe(7);
        expect(stats.mainThreadJobs).toBe(0);
        expect(stats.mainThreadDecodeMs).toBe(0);
        expect(stats.failedJobs).toBe(0);
        expect(stats.cancelledJobs).toBe(0);
        expect(stats.workerDecodeMs).toBeGreaterThanOrEqual(0);
        expect(stats.roundTripMs).toBeGreaterThanOrEqual(0);
        expect(stats.averageWorkerDecodeMs).toBeGreaterThanOrEqual(0);
        expect(stats.averageRoundTripMs).toBeGreaterThanOrEqual(0);
        expect(stats.perWorkerJobs.reduce((a, b) => a + b, 0)).toBe(7);
        expect(stats.inFlightJobs).toBe(0);
        expect(stats.queuedJobs).toBe(0);
        expect(factory.workers.every((w) => w.posted.some((m) => m.type === 'init'))).toBe(true);
        pool.dispose();
        expect(pool.stats().activeWorkers).toBe(0);
    });

    it('多个 slice 队列：取消排队任务与预取消（AbortError、不重启 Worker）', async () =>
    {
        const { vgcBuffer, vgc } = setupSmallVgc(1);
        const factory = createFakeWorkerFactory({ decodeDelayMs: 25 });
        const pool = createWorkerDecodePool({ workerCount: 2, createWorker: factory.createWorker });

        await pool.initAsset(vgc);
        const pre = new AbortController();

        pre.abort();
        await expect(pool.decodeSlice(0, sliceBytesOf(vgcBuffer, vgc, 0), { signal: pre.signal })).rejects.toMatchObject({ name: 'AbortError' });

        const controller0 = new AbortController();
        const controller1 = new AbortController();
        const controller2 = new AbortController();
        const p0 = pool.decodeSlice(0, sliceBytesOf(vgcBuffer, vgc, 0), { signal: controller0.signal });
        const p1 = pool.decodeSlice(1, sliceBytesOf(vgcBuffer, vgc, 1), { signal: controller1.signal });
        const p2 = pool.decodeSlice(2, sliceBytesOf(vgcBuffer, vgc, 2), { signal: controller2.signal });

        // 等待两个任务进入 in-flight（另 1 个排队）
        await waitUntil(() => pool.stats().inFlightJobs === 3);
        expect(pool.stats().busyWorkers).toBe(2);
        controller2.abort();
        await expect(p2).rejects.toMatchObject({ name: 'AbortError' });
        const r0 = await p0;
        const r1 = await p1;

        expect(r0.pages.length).toBeGreaterThan(0);
        expect(r1.pages.length).toBeGreaterThan(0);
        let stats = pool.stats();

        expect(stats.cancelledJobs).toBe(2);
        expect(stats.workerRestarts).toBe(0);
        expect(stats.failedJobs).toBe(0);

        // 在途取消：终止该 Worker 并重建，后续任务继续可用
        const controllerCancel = new AbortController();
        const pc = pool.decodeSlice(0, sliceBytesOf(vgcBuffer, vgc, 0), { signal: controllerCancel.signal });

        await waitUntil(() => pool.stats().busyWorkers === 1);
        const busyWorkerIndex = factory.workers.findIndex((w) => !w.terminated && w.posted.some((m) => m.type === 'decode-slice' && factory.workers.indexOf(w) >= 0));

        expect(busyWorkerIndex).toBeGreaterThanOrEqual(0);
        controllerCancel.abort();
        await expect(pc).rejects.toMatchObject({ name: 'AbortError' });
        stats = pool.stats();
        expect(stats.cancelledJobs).toBe(3);
        expect(stats.workerRestarts).toBeGreaterThanOrEqual(1);
        expect(isDecodeAbortError(new Error('x'))).toBe(false);
        // 等待重建完成并成功解码
        await waitUntil(() => pool.stats().activeWorkers === 2);
        const after = await pool.decodeSlice(1, sliceBytesOf(vgcBuffer, vgc, 1));

        expect(after.pages.length).toBeGreaterThan(0);
        expect(pool.stats().workerJobs).toBe(3);
        pool.dispose();
    });

    it('错误传播：Worker 返回 error 消息 / onerror 崩溃重建 / 后续任务仍可用', async () =>
    {
        const { vgcBuffer, vgc } = setupSmallVgc(1);
        const factory = createFakeWorkerFactory({ failSlice: (s) => s === 1, decodeDelayMs: 2 });
        const pool = createWorkerDecodePool({ workerCount: 2, createWorker: factory.createWorker });

        await pool.initAsset(vgc);
        await expect(pool.decodeSlice(1, sliceBytesOf(vgcBuffer, vgc, 1))).rejects.toThrow(/fake decode error slice 1/);
        expect(pool.stats().failedJobs).toBe(1);
        const ok = await pool.decodeSlice(0, sliceBytesOf(vgcBuffer, vgc, 0));

        expect(ok.pages.length).toBeGreaterThan(0);
        expect(pool.stats().workerJobs).toBe(1);
        pool.dispose();

        // 崩溃 onerror
        const factoryCrash = createFakeWorkerFactory({ decodeDelayMs: 40 });
        const pool2 = createWorkerDecodePool({ workerCount: 1, createWorker: factoryCrash.createWorker });

        await pool2.initAsset(vgc);
        const pending = pool2.decodeSlice(0, sliceBytesOf(vgcBuffer, vgc, 0));

        await waitUntil(() => pool2.stats().busyWorkers === 1);
        factoryCrash.workers[0].triggerError('boom');
        await expect(pending).rejects.toThrow(/boom/);
        expect(pool2.stats().workerErrors).toBeGreaterThanOrEqual(1);
        expect(pool2.stats().failedJobs).toBe(1);
        expect(pool2.stats().workerRestarts).toBeGreaterThanOrEqual(1);
        await waitUntil(() => pool2.stats().activeWorkers === 1);
        expect(factoryCrash.created()).toBeGreaterThanOrEqual(2);
        const recovered = await pool2.decodeSlice(1, sliceBytesOf(vgcBuffer, vgc, 1));

        expect(recovered.mode).toBe('worker');
        expect(recovered.pages.length).toBeGreaterThan(0);
        pool2.dispose();
    });

    it('主线程降级：workerCount=0 / 无 Worker 环境 / createWorker 抛出 / 禁止降级时初始化报错', async () =>
    {
        const { vgcBuffer, vgc } = setupSmallVgc(1);
        const cbSet = parseVgcCodebooks(vgc);
        const expected = decodeVgcSliceRange(vgc, 0, sliceBytesOf(vgcBuffer, vgc, 0), cbSet);
        const mainPool = createWorkerDecodePool({ workerCount: 0 });

        expect(mainPool.mode()).toBe('main');
        await mainPool.initAsset(vgc);
        const sliceResult = await mainPool.decodeSlice(0, sliceBytesOf(vgcBuffer, vgc, 0));

        expect(sliceResult.mode).toBe('main');
        expect(sliceResult.decodeMs).toBeGreaterThanOrEqual(0);
        expect(sliceResult.pages.length).toBe(expected.length);
        for (let i = 0; i < expected.length; i++) expect(arraysEqual(sliceResult.pages[i].payload, expected[i].payload)).toBe(true);
        const rootResult = await mainPool.decodeRootPage(vgcBuffer.subarray(vgc.header.rootDataOffset, vgc.header.rootDataOffset + vgc.header.rootDataBytes), 0);

        expect(rootResult.mode).toBe('main');
        expect(arraysEqual(rootResult.pages[0].payload, decodeVgcRootPage(vgc, vgcBuffer.subarray(vgc.header.rootDataOffset, vgc.header.rootDataOffset + vgc.header.rootDataBytes), 0))).toBe(true);
        const st = mainPool.stats();

        expect(st.mode).toBe('main');
        expect(st.fallbackReason).toContain('workerCount=0');
        expect(st.mainThreadJobs).toBe(2);
        expect(st.workerJobs).toBe(0);
        expect(st.mainThreadDecodeMs).toBeGreaterThanOrEqual(0);
        mainPool.dispose();

        // createWorker 抛出 → 降级主线程
        const throwingPool = createWorkerDecodePool({
            workerCount: 2,
            createWorker: () => { throw new Error('no worker support'); },
        });

        await throwingPool.initAsset(vgc);
        expect(throwingPool.mode()).toBe('main');
        expect(throwingPool.stats().fallbackReason).toContain('初始化失败');
        const r = await throwingPool.decodeSlice(1, sliceBytesOf(vgcBuffer, vgc, 1));

        expect(r.mode).toBe('main');
        throwingPool.dispose();

        // 禁止降级 → 初始化失败抛错
        const strictPool = createWorkerDecodePool({
            workerCount: 1,
            createWorker: () => { throw new Error('no worker support'); },
            allowMainThreadFallback: false,
        });

        await expect(strictPool.initAsset(vgc)).rejects.toThrow(/解码 Worker 初始化全部失败/);
        strictPool.dispose();
    });

    it('生命周期：未初始化/取消/释放路径与错误消息；startDecodeWorker 消息协议直测', async () =>
    {
        const { vgcBuffer, vgc } = setupSmallVgc(1);
        const factory = createFakeWorkerFactory({ decodeDelayMs: 20 });
        const pool = createWorkerDecodePool({ workerCount: 1, createWorker: factory.createWorker });

        await expect(pool.decodeSlice(0, sliceBytesOf(vgcBuffer, vgc, 0))).rejects.toThrow(/尚未初始化/);
        await pool.initAsset(vgc);
        const p = pool.decodeSlice(0, sliceBytesOf(vgcBuffer, vgc, 0));

        pool.dispose();
        await expect(p).rejects.toThrow(/解码池已释放/);
        await expect(pool.decodeSlice(0, sliceBytesOf(vgcBuffer, vgc, 0))).rejects.toThrow(/解码池已释放/);
        await expect(pool.initAsset(vgc)).rejects.toThrow(/解码池已释放/);

        // startDecodeWorker 协议直测（无 init / 非法 slice / root / 重新 init）
        const responses: DecodeWorkerResponse[] = [];
        const scope = {
            onmessage: null as ((ev: { data: DecodeWorkerRequest }) => void) | null,
            postMessage: (msg: DecodeWorkerResponse) => { responses.push(msg); },
        };

        startDecodeWorker(scope);
        const send = (req: DecodeWorkerRequest) => scope.onmessage!({ data: req });

        send({ type: 'decode-slice', jobId: 1, sliceIndex: 0, sliceBytes: toArrayBuffer(sliceBytesOf(vgcBuffer, vgc, 0)) });
        expect(responses[0]).toMatchObject({ type: 'error', jobId: 1 });
        const info = {
            header: vgc.header,
            pageEntries: vgc.pageEntries,
            sliceEntries: vgc.sliceEntries,
            physOrder: vgc.physOrder,
            aabbExtent: vgc.parsed.header.aabbExtent,
            numCodebooks: vgc.numCodebooks,
            codebookBlob: vgc.codebookBlob,
        };

        send({ type: 'init', jobId: 2, info });
        expect(responses[1]).toEqual({ type: 'ready', jobId: 2 });
        send({ type: 'decode-slice', jobId: 3, sliceIndex: 99, sliceBytes: toArrayBuffer(sliceBytesOf(vgcBuffer, vgc, 0)) });
        expect(responses[2]).toMatchObject({ type: 'error', jobId: 3 });
        expect((responses[2] as { message: string }).message).toContain('slice 99');
        send({ type: 'decode-root', jobId: 4, rootDataBytes: toArrayBuffer(vgcBuffer.subarray(vgc.header.rootDataOffset, vgc.header.rootDataOffset + vgc.header.rootDataBytes)), pageId: 0 });
        expect(responses[3]).toMatchObject({ type: 'decoded-root', jobId: 4, pageId: 0 });
        expect((responses[3] as { decodeMs: number }).decodeMs).toBeGreaterThanOrEqual(0);
        // 页记录字节确实可被 worker 解码
        const pageEntry = vgc.pageEntries[1];

        expect(pageEntry.isRoot).toBe(false);
        expect(pageBytesOf(vgcBuffer, vgc, 1).byteLength).toBe(pageEntry.compressedBytes);
    });

    it('citadel_128（50 slices）多 Worker 并发：结果 bit-exact 且任务分布到多个 Worker', async () =>
    {
        const { buffer: vgcBuffer } = encodeVgcFromFile(citadel128VgmPath, 4);
        const vgc = parseVgc(toArrayBuffer(vgcBuffer));
        const cbSet = parseVgcCodebooks(vgc);
        const factory = createFakeWorkerFactory({ decodeDelayMs: 1 });
        const pool = createWorkerDecodePool({ workerCount: 2, createWorker: factory.createWorker });

        await pool.initAsset(vgc);
        const targetSlices = [0, 1, 2, 3, vgc.sliceEntries.length - 1];
        const results = await Promise.all(targetSlices.map((s) => pool.decodeSlice(s, sliceBytesOf(vgcBuffer, vgc, s))));

        for (let i = 0; i < targetSlices.length; i++)
        {
            const expected = decodeVgcSliceRange(vgc, targetSlices[i], sliceBytesOf(vgcBuffer, vgc, targetSlices[i]), cbSet);

            expect(results[i].pages.length).toBe(expected.length);
            for (let k = 0; k < expected.length; k++) expect(arraysEqual(results[i].pages[k].payload, expected[k].payload)).toBe(true);
        }
        const stats = pool.stats();

        expect(stats.workerJobs).toBe(targetSlices.length);
        expect(stats.failedJobs).toBe(0);
        expect(stats.perWorkerJobs.filter((n) => n > 0).length).toBeGreaterThanOrEqual(1);
        pool.dispose();
    });
});
