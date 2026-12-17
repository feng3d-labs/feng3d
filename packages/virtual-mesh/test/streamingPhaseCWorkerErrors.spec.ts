/**
 * #1059 Phase C 共享 Worker 解码池错误路径/边缘：
 * - 默认 Worker 创建与 hardwareConcurrency 分支；
 * - init error 消息 / init onerror 降级与严格失败；
 * - 运行期 onerror、重建失败降级、dispatch postMessage 抛错重建；
 * - 排队取消/在途取消/迟到响应、error 响应、ready 迟到；
 * - 已有 Worker 追加资产（部分失败继续 / 全部失败降级或抛错）；
 * - dispose 拒绝在途任务与 init、句柄未初始化/释放后拒绝、主线程模式解码后取消守卫。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseVgc } from '../src/format/vgc-format';
import { decodeVgcRootPage } from '../src/format/vgc-decode';
import {
    createSharedWorkerDecodePool,
    type WorkerPort,
} from '../src/streaming/worker-decode-pool';
import type { DecodeWorkerRequest, DecodeWorkerResponse } from '../src/streaming/worker-protocol';
import { cubeVgmPath, encodeVgcFromFile, small16VgmPath } from './helpers/streamingFixtures';

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer
{
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

interface ControlledPort extends WorkerPort
{
    readonly index: number;
    readonly requests: DecodeWorkerRequest[];
    terminated: boolean;
    readonly emit: (data: DecodeWorkerResponse) => void;
    readonly crash: (message: string) => void;
}

type PortHandler = (port: ControlledPort, req: DecodeWorkerRequest, index: number) => void;

function createControlledFactory(handler: PortHandler, onCreate?: (index: number) => void)
{
    const ports: ControlledPort[] = [];
    let created = 0;
    const createWorker = (): WorkerPort =>
    {
        const index = created++;

        onCreate?.(index);
        const requests: DecodeWorkerRequest[] = [];
        const port: ControlledPort = {
            index,
            requests,
            terminated: false,
            onmessage: null,
            onerror: null,
            postMessage(message)
            {
                const req = message as DecodeWorkerRequest;

                requests.push(req);
                handler(port, req, index);
            },
            terminate()
            {
                port.terminated = true;
            },
            emit(data)
            {
                port.onmessage?.({ data });
            },
            crash(message)
            {
                port.onerror?.({ message });
            },
        };

        ports.push(port);

        return port;
    };

    return { createWorker, ports, created: () => created };
}

function autoReadyPort(port: ControlledPort, req: DecodeWorkerRequest): boolean
{
    if (req.type === 'init')
    {
        setTimeout(() =>
        {
            port.emit({ type: 'ready', jobId: req.jobId });
        }, 0);

        return true;
    }

    return false;
}

afterEach(() =>
{
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('@feng3d/virtual-mesh #1059 Phase C 共享 Worker 解码池错误路径', () =>
{
    it('默认 Worker 创建/解码与 hardwareConcurrency 分支（Worker 全局存在）', async () =>
    {
        const { buffer } = encodeVgcFromFile(cubeVgmPath, 1);
        const vgc = parseVgc(toArrayBuffer(buffer));
        const created: Array<{ url: unknown; options: unknown; terminated: boolean }> = [];

        class StubWorker
        {
            onmessage: ((ev: { data: unknown }) => void) | null = null;
            onerror: ((ev: { message?: string }) => void) | null = null;
            readonly record: { url: unknown; options: unknown; terminated: boolean };

            constructor(url: unknown, options: unknown)
            {
                this.record = { url, options, terminated: false };
                created.push(this.record);
            }

            postMessage(msg: DecodeWorkerRequest): void
            {
                setTimeout(() =>
                {
                    if (this.record.terminated) return;
                    if (msg.type === 'init')
                    {
                        this.onmessage?.({ data: { type: 'ready', jobId: msg.jobId } });
                    }
                    else if (msg.type === 'decode-slice')
                    {
                        this.onmessage?.({ data: { type: 'decoded-slice', jobId: msg.jobId, pages: [], decodeMs: 1 } });
                    }
                    else
                    {
                        this.onmessage?.({ data: { type: 'decoded-root', jobId: msg.jobId, pageId: msg.pageId, payload: new Uint8Array([1, 2]), decodeMs: 1 } });
                    }
                }, 0);
            }

            terminate(): void
            {
                this.record.terminated = true;
            }
        }

        vi.stubGlobal('navigator', { hardwareConcurrency: 3 });
        vi.stubGlobal('Worker', StubWorker);
        const pool = createSharedWorkerDecodePool();

        expect(pool.mode()).toBe('worker');
        expect(pool.stats().workerCount).toBe(2);
        await pool.initAsset(vgc);
        expect(created.length).toBe(2);
        expect(String(created[0].url)).toContain('decode-worker');
        expect(created[0].options).toEqual({ type: 'module' });
        const sliceState = pool.decodeSlice(0, new Uint8Array(0));

        // 等待队列调度；空 slice 载荷在 stub worker 中直接返回空页列表
        const result = await sliceState;

        expect(result.mode).toBe('worker');
        expect(result.pages).toEqual([]);
        expect(pool.stats().workerJobs).toBe(1);
        const root = await pool.decodeRootPage(new Uint8Array(0), 0);

        expect(root.mode).toBe('worker');
        expect(root.pages[0].pageId).toBe(0);
        pool.dispose();
        expect(created.every((c) => c.terminated)).toBe(true);

        // 高 hardwareConcurrency 时默认封顶 4
        vi.stubGlobal('navigator', { hardwareConcurrency: 8 });
        const pool2 = createSharedWorkerDecodePool();

        expect(pool2.stats().workerCount).toBe(4);
        await pool2.initAsset(vgc);
        expect(created.length).toBe(6);
        pool2.dispose();
    });

    it('init error 消息与 init onerror：降级主线程或严格抛错', async () =>
    {
        const { buffer } = encodeVgcFromFile(cubeVgmPath, 1);
        const vgc = parseVgc(toArrayBuffer(buffer));
        // init 回 error 消息
        const errorFactory = createControlledFactory((port, req) =>
        {
            if (req.type === 'init')
            {
                setTimeout(() => port.emit({ type: 'error', jobId: req.jobId, message: 'init error message' }), 0);
            }
        });
        const strict = createSharedWorkerDecodePool({
            workerCount: 1,
            createWorker: errorFactory.createWorker,
            allowMainThreadFallback: false,
        });

        await expect(strict.initAsset(vgc)).rejects.toThrow(/初始化全部失败.*init error message/);
        strict.dispose();

        const fallbackFactory = createControlledFactory((port, req) =>
        {
            if (req.type === 'init')
            {
                setTimeout(() => port.emit({ type: 'error', jobId: req.jobId, message: 'init error fallback' }), 0);
            }
        });
        const fallback = createSharedWorkerDecodePool({ workerCount: 1, createWorker: fallbackFactory.createWorker });

        await fallback.initAsset(vgc);
        expect(fallback.mode()).toBe('main');
        expect(fallback.stats().fallbackReason).toContain('init error fallback');
        const rootBytes = buffer.subarray(vgc.header.rootDataOffset, vgc.header.rootDataOffset + vgc.header.rootDataBytes);
        const res = await fallback.decodeRootPage(rootBytes, 0);

        expect(res.mode).toBe('main');
        expect(res.pages[0].payload.byteLength).toBe(decodeVgcRootPage(vgc, rootBytes, 0).byteLength);
        fallback.dispose();

        // init 期间 onerror（未 settle）：严格失败 / 降级主线程
        const crashFactory = createControlledFactory((port, req) =>
        {
            if (req.type === 'init')
            {
                setTimeout(() => port.crash('init crash onerror'), 0);
            }
        });
        const strictCrash = createSharedWorkerDecodePool({
            workerCount: 1,
            createWorker: crashFactory.createWorker,
            allowMainThreadFallback: false,
        });

        await expect(strictCrash.initAsset(vgc)).rejects.toThrow(/初始化全部失败.*init crash onerror/);
        strictCrash.dispose();

        const crashFactory2 = createControlledFactory((port, req) =>
        {
            if (req.type === 'init')
            {
                setTimeout(() => port.crash('init crash fallback'), 0);
            }
        });
        const crashFallback = createSharedWorkerDecodePool({ workerCount: 1, createWorker: crashFactory2.createWorker });

        await crashFallback.initAsset(vgc);
        expect(crashFallback.mode()).toBe('main');
        expect(crashFallback.stats().fallbackReason).toContain('init crash fallback');
        crashFallback.dispose();
    });

    it('运行期 onerror：在途任务拒绝、重建失败降级；dispatch postMessage 抛错重建', async () =>
    {
        const { buffer } = encodeVgcFromFile(cubeVgmPath, 1);
        const vgc = parseVgc(toArrayBuffer(buffer));
        const slice0 = buffer.slice(0, 32);
        let holdPort: ControlledPort | null = null;
        let failCreateAt = -1;
        const factory = createControlledFactory((port, req) =>
        {
            if (autoReadyPort(port, req)) return;
        }, (index) =>
        {
            if (index === failCreateAt) throw new Error('respawn create failed');
        });
        // 包一层以捕获端口
        const createWorker = () =>
        {
            const port = factory.createWorker() as ControlledPort;

            holdPort = port;

            return port;
        };
        const pool = createSharedWorkerDecodePool({ workerCount: 1, createWorker });

        await pool.initAsset(vgc);
        holdPort!.emit({ type: 'ready', jobId: 9999 }); // 未知 job 的 ready 被忽略
        const task = pool.decodeSlice(0, slice0);

        await new Promise((r) => setTimeout(r, 0));
        failCreateAt = factory.created();
        holdPort!.crash('worker crash during decode');
        await expect(task).rejects.toThrow(/解码 Worker #0 异常：worker crash during decode/);
        // 重建失败 → 降级主线程
        await new Promise((r) => setTimeout(r, 5));
        expect(pool.mode()).toBe('main');
        expect(pool.stats().fallbackReason).toContain('重建失败');
        expect(pool.stats().workerErrors).toBeGreaterThan(0);
        pool.dispose();

        // dispatch 时 postMessage 抛错 → 任务拒绝并重建 Worker
        const throwPorts: ControlledPort[] = [];
        let dispatchCount = 0;
        const throwingFactory = createControlledFactory((port, req) =>
        {
            if (req.type === 'init')
            {
                setTimeout(() => port.emit({ type: 'ready', jobId: req.jobId }), 0);

                return;
            }
            dispatchCount++;
            if (dispatchCount === 1) throw new Error('postMessage boom');
            setTimeout(() => port.emit({ type: 'decoded-slice', jobId: req.jobId, pages: [], decodeMs: 1 }), 0);
        });
        const throwingPool = createSharedWorkerDecodePool({
            workerCount: 1,
            createWorker: () =>
            {
                const port = throwingFactory.createWorker() as ControlledPort;

                throwPorts.push(port);

                return port;
            },
        });

        await throwingPool.initAsset(vgc);
        await expect(throwingPool.decodeSlice(0, slice0.slice())).rejects.toThrow(/向解码 Worker 派发任务失败：postMessage boom/);
        // 等待重建完成后再派发：第二端口正常返回
        await new Promise((r) => setTimeout(r, 5));
        expect(throwingPool.stats().workerRestarts).toBe(1);
        expect(throwingPool.mode()).toBe('worker');
        const decoded2 = await throwingPool.decodeSlice(0, slice0.slice());

        expect(decoded2.mode).toBe('worker');
        expect(throwPorts.length).toBe(2);
        throwingPool.dispose();
    });

    it('排队/在途取消、迟到响应、error 响应与重复 ready', async () => {
        const { buffer } = encodeVgcFromFile(cubeVgmPath, 1);
        const vgc = parseVgc(toArrayBuffer(buffer));
        const slice0 = buffer.slice(0, 32);
        let current: ControlledPort | null = null;
        const factory = createControlledFactory((port, req) =>
        {
            if (req.type === 'init')
            {
                setTimeout(() => port.emit({ type: 'ready', jobId: req.jobId }), 0);
            }
            // decode 请求由测试手动响应
        });
        const createWorker = () =>
        {
            const port = factory.createWorker() as ControlledPort;

            if (!current) current = port;

            return port;
        };
        const pool = createSharedWorkerDecodePool({ workerCount: 1, createWorker });

        await pool.initAsset(vgc);
        const oldPort = current!;
        // 三个任务：第一个在途（可取消），第二个排队；第三个排队后立即取消
        const cancelSignal = new AbortController();
        const first = pool.decodeSlice(0, slice0.slice(), { signal: cancelSignal.signal });
        const second = pool.decodeSlice(0, slice0.slice());
        const aborter = new AbortController();
        const third = pool.decodeSlice(0, slice0.slice(), { signal: aborter.signal });

        await new Promise((r) => setTimeout(r, 0));
        // 排队取消：直接移出队列
        aborter.abort();
        await expect(third).rejects.toMatchObject({ name: 'AbortError' });
        expect(pool.stats().cancelledJobs).toBe(1);
        // 在途取消：终止 Worker 并重建
        cancelSignal.abort();
        await expect(first).rejects.toMatchObject({ name: 'AbortError' });
        expect(oldPort.terminated).toBe(true);
        // 旧端口迟到响应（对应已取消 jobId）被忽略
        const lateJobId = oldPort.requests.filter((r) => r.type === 'decode-slice').at(-1)!.jobId;

        oldPort.emit({ type: 'decoded-slice', jobId: lateJobId, pages: [], decodeMs: 1 });
        // 等待重建后的新端口就绪并处理排队任务（second 挂到新端口上未响应）
        await new Promise((r) => setTimeout(r, 10));
        expect(factory.created()).toBeGreaterThanOrEqual(2);
        const newPort = factory.ports[1];

        newPort.terminated = false;
        pool.dispose();
        await expect(second).rejects.toThrow(/已释放/);

        // error 响应与重复 ready
        const errorFactory = createControlledFactory((port, req) =>
        {
            if (req.type === 'init')
            {
                setTimeout(() => port.emit({ type: 'ready', jobId: req.jobId }), 0);

                return;
            }
            setTimeout(() =>
            {
                if (req.type === 'decode-slice') port.emit({ type: 'error', jobId: req.jobId, message: 'decode failed' });
            }, 0);
        });
        const errorPool = createSharedWorkerDecodePool({ workerCount: 1, createWorker: errorFactory.createWorker });

        await errorPool.initAsset(vgc);
        const port = errorFactory.ports[0];

        port.emit({ type: 'ready', jobId: 123456 }); // 重复/未知 ready 忽略
        await expect(errorPool.decodeSlice(0, slice0.slice())).rejects.toThrow(/decode failed/);
        expect(errorPool.stats().failedJobs).toBe(1);
        errorPool.dispose();
    });

    it('已有 Worker 追加资产：部分失败继续 / 全部失败降级 / 全部失败严格抛错', async () =>
    {
        const { buffer } = encodeVgcFromFile(small16VgmPath, 1);
        const vgc = parseVgc(toArrayBuffer(buffer));
        const otherFile = encodeVgcFromFile(cubeVgmPath, 1);
        const otherBuffer = otherFile.buffer;
        const other = parseVgc(toArrayBuffer(otherBuffer));
        const rootBytes = buffer.subarray(vgc.header.rootDataOffset, vgc.header.rootDataOffset + vgc.header.rootDataBytes);
        const makeFactory = (failAssetOn: (assetId: string | undefined, index: number) => boolean) =>
            createControlledFactory((port, req) =>
            {
                if (req.type === 'init')
                {
                    const wire = req as { assetId?: string };
                    const fail = failAssetOn(wire.assetId, port.index);

                    setTimeout(() =>
                    {
                        if (fail) port.emit({ type: 'error', jobId: req.jobId, message: `init ${wire.assetId ?? ''} failed` });
                        else port.emit({ type: 'ready', jobId: req.jobId });
                    }, 0);

                    return;
                }
                if (req.type === 'decode-root')
                {
                    setTimeout(() => port.emit({ type: 'decoded-root', jobId: req.jobId, pageId: req.pageId, payload: new Uint8Array([9]), decodeMs: 1 }), 0);
                }
                else
                {
                    setTimeout(() => port.emit({ type: 'decoded-slice', jobId: req.jobId, pages: [], decodeMs: 1 }), 0);
                }
            });
        // 场景 1：资产 A 两个 Worker 正常；追加 B 时 Worker0 失败、Worker1 成功
        const partial = makeFactory((assetId, index) => assetId === 'B' && index === 0);
        const pool = createSharedWorkerDecodePool({ workerCount: 2, createWorker: partial.createWorker });
        const handleA = pool.bindAsset('A');

        await handleA.initAsset(vgc);
        expect(pool.mode()).toBe('worker');
        const handleB = pool.bindAsset('B');

        await handleB.initAsset(other);
        expect(pool.mode()).toBe('worker');
        expect(pool.assetCount()).toBe(2);
        const rootA = await handleA.decodeRootPage(rootBytes.slice(), 0);

        expect(rootA.mode).toBe('worker');
        // B 仅 Worker1 就绪；句柄 B 解码应路由到 Worker1
        await handleB.decodeSlice(0, new Uint8Array(0));
        const bReqs = partial.ports[1].requests.filter((r) => (r as { assetId?: string }).assetId === 'B');

        expect(bReqs.length).toBeGreaterThanOrEqual(2); // init + decode
        // 场景 2：追加 B 全部失败（allowFallback 默认 true）→ 降级主线程
        const allFail = makeFactory((assetId) => assetId === 'B');
        const fallbackPool = createSharedWorkerDecodePool({ workerCount: 2, createWorker: allFail.createWorker });
        const fbA = fallbackPool.bindAsset('A');

        await fbA.initAsset(vgc);
        const fbB = fallbackPool.bindAsset('B');

        await fbB.initAsset(other);
        expect(fallbackPool.mode()).toBe('main');
        expect(fallbackPool.stats().fallbackReason).toContain('资产 B 初始化失败');
        const otherRootBytes = otherBuffer.slice(other.header.rootDataOffset, other.header.rootDataOffset + other.header.rootDataBytes);
        const fbRoot = await fbB.decodeRootPage(otherRootBytes, 0);

        expect(fbRoot.mode).toBe('main');
        fallbackPool.dispose();
        // 场景 3：严格模式全部失败 → 抛错
        const strictFail = makeFactory((assetId) => assetId === 'B');
        const strictPool = createSharedWorkerDecodePool({
            workerCount: 1,
            createWorker: strictFail.createWorker,
            allowMainThreadFallback: false,
        });

        await strictPool.bindAsset('A').initAsset(vgc);
        await expect(strictPool.bindAsset('B').initAsset(other)).rejects.toThrow(/初始化资产 B 失败/);
        strictPool.dispose();
        pool.dispose();
    });

    it('主线程模式解码后取消守卫、未初始化句柄与 dispose 拒绝在途任务/终止 Worker', async () =>
    {
        const { buffer } = encodeVgcFromFile(cubeVgmPath, 1);
        const vgc = parseVgc(toArrayBuffer(buffer));
        const rootBytes = buffer.subarray(vgc.header.rootDataOffset, vgc.header.rootDataOffset + vgc.header.rootDataBytes);
        const mainPool = createSharedWorkerDecodePool({ workerCount: 0 });
        const main = mainPool.bindAsset('main');

        await main.initAsset(vgc);
        // 构造在 createTask/mainDecode 前两次读 false、解码后读 true 的 AbortSignal，覆盖解码后取消守卫
        let abortedReads = 0;
        const fakeSignal = {
            get aborted()
            {
                abortedReads++;

                return abortedReads >= 3;
            },
            addEventListener: () =>
            { /* 不需要注册 */ },
            removeEventListener: () =>
            { /* 不需要注册 */ },
        } as unknown as AbortSignal;
        const result = main.decodeRootPage(rootBytes.slice(), 0, { signal: fakeSignal });

        await expect(result).rejects.toMatchObject({ name: 'AbortError' });
        expect(abortedReads).toBeGreaterThanOrEqual(3);
        // 未初始化的句柄：decode 拒绝（未初始化）
        const uninit = mainPool.bindAsset('uninit');

        await expect(uninit.decodeSlice(0, new Uint8Array(0))).rejects.toThrow(/尚未初始化/);
        await expect(uninit.decodeRootPage(rootBytes.slice(), 0)).rejects.toThrow(/尚未初始化/);
        // 未初始化池本身（新池，无 init）
        const emptyPool = createSharedWorkerDecodePool({ workerCount: 0 });

        await expect(emptyPool.decodeSlice(0, new Uint8Array(0))).rejects.toThrow(/尚未初始化/);
        await expect(emptyPool.decodeRootPage(new Uint8Array(0), 0)).rejects.toThrow(/尚未初始化/);
        emptyPool.dispose();

        // dispose 拒绝在途 decode 与挂起 init
        const holdFactory = createControlledFactory((_port, _req) =>
        {
            // 全部挂起不响应
        });
        const pendingPool = createSharedWorkerDecodePool({ workerCount: 1, createWorker: holdFactory.createWorker });
        const pendingHandle = pendingPool.bindAsset('P');
        const initPromise = pendingHandle.initAsset(vgc);

        // 让 initAssetFor 进入 run 并发出 init 请求（不等待完成）
        await new Promise((r) => setTimeout(r, 0));
        const decodePromise = pendingHandle.decodeSlice(0, buffer.slice(0, 32));

        await new Promise((r) => setTimeout(r, 0));
        pendingPool.dispose();
        await expect(decodePromise).rejects.toThrow(/已释放/);
        // 挂起的 init 经 initJobs 拒绝后收敛（不永久悬挂）
        await expect(initPromise).resolves.toBeUndefined();
        expect(holdFactory.ports[0].terminated).toBe(true);
        // dispose 后再 init/decode 拒绝
        await expect(pendingHandle.initAsset(vgc)).rejects.toThrow(/已释放/);
        await expect(pendingHandle.decodeSlice(0, new Uint8Array(0))).rejects.toThrow(/已释放/);
        // 共享池默认绑定空 assetId 拒绝
        await expect(mainPool.initAssetFor('', vgc)).rejects.toThrow(/assetId 不能为空/);
        mainPool.dispose();
    });
});
