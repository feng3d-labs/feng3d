/**
 * 流式加载测试夹具（#1059）：小型确定性 VGC1 资产生成（来自入库 `.vgm`）、Range 分片切取、
 * 以及模拟 Web Worker 的确定性测试替身（复用真实 `startDecodeWorker` 运行时逻辑）。
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeVgc1 } from '../../../../tools/vgm-offline/vgc-codec.mjs';
import { startDecodeWorker } from '../../src/streaming/decode-worker-runtime';
import type { WorkerPort } from '../../src/streaming/worker-decode-pool';
import type { DecodeWorkerRequest, DecodeWorkerResponse, DecodeWorkerScope } from '../../src/streaming/worker-protocol';
import type { VgcParsed } from '../../src/format/vgc-format';

const testDir = dirname(fileURLToPath(import.meta.url));
const fixturesDir = join(testDir, '..', 'fixtures');

export const cubeVgmPath = join(fixturesDir, 'cube.vgm');
export const small16VgmPath = join(fixturesDir, 'small_16.vgm');
export const twoComponentsVgmPath = join(fixturesDir, 'two_components.vgm');
export const citadel128VgmPath = join(testDir, '..', '..', '..', 'feng3d', 'examples', 'resources', 'virtual-mesh', 'citadel_128.vgm');

export function readFileBytes(path: string): Uint8Array
{
    const buffer = readFileSync(path);

    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}

export function encodeVgcFromFile(path: string, pagesPerSlice = 4, verify = false): { buffer: Uint8Array; stats: any }
{
    const bytes = readFileSync(path);
    const result = encodeVgc1(bytes, { pagesPerSlice, verify });
    const src = result.buffer as Uint8Array;

    return {
        buffer: new Uint8Array(src.buffer, src.byteOffset, src.byteLength).slice(),
        stats: result.stats,
    };
}

export function sliceBytesOf(vgcBuffer: Uint8Array, vgc: VgcParsed, sliceIndex: number): Uint8Array
{
    const slice = vgc.sliceEntries[sliceIndex];
    const out = new Uint8Array(slice.byteLength);

    out.set(vgcBuffer.subarray(slice.byteOffset, slice.byteOffset + slice.byteLength));

    return out;
}

export function pageBytesOf(vgcBuffer: Uint8Array, vgc: VgcParsed, pageId: number): Uint8Array
{
    const entry = vgc.pageEntries[pageId];

    return vgcBuffer.subarray(entry.byteOffset, entry.byteOffset + entry.compressedBytes);
}

export interface FakeWorkerOptions
{
    /** 初始化消息失败（触发 onerror） */
    readonly failInit?: boolean;
    /** 指定 slice 解码返回 error 消息 */
    readonly failSlice?: (sliceIndex: number) => boolean;
    /** 解码延迟（ms，模拟异步穿线；默认 0） */
    readonly decodeDelayMs?: number;
    /** 初始化延迟（ms；默认 0） */
    readonly initDelayMs?: number;
}

export interface FakeWorkerControl
{
    readonly index: number;
    readonly port: WorkerPort;
    readonly posted: DecodeWorkerRequest[];
    terminated: boolean;
    errorCalls: number;
    triggerError(message?: string): void;
}

export interface FakeWorkerFactory
{
    readonly createWorker: () => WorkerPort;
    readonly workers: FakeWorkerControl[];
    readonly created: () => number;
}

/** 创建模拟 Worker 工厂：真实执行 `startDecodeWorker`，消息异步回送，可注入失败/延迟/崩溃。 */
export function createFakeWorkerFactory(options: FakeWorkerOptions = {}): FakeWorkerFactory
{
    const workers: FakeWorkerControl[] = [];
    let createdCount = 0;

    const createWorker = (): WorkerPort =>
    {
        const index = createdCount++;
        let terminated = false;
        const posted: DecodeWorkerRequest[] = [];
        let scope: DecodeWorkerScope = { onmessage: null, postMessage: () => {} };
        const port: WorkerPort = {
            onmessage: null,
            onerror: null,
            postMessage: (message) =>
            {
                if (terminated) return;
                const req = message as DecodeWorkerRequest;

                posted.push(req);
                const delay = req.type === 'init' ? (options.initDelayMs ?? 0) : (options.decodeDelayMs ?? 0);

                if (req.type === 'init' && options.failInit)
                {
                    setTimeout(() =>
                    {
                        if (!terminated) port.onerror?.({ message: 'fake worker init failure' });
                    }, delay);

                    return;
                }
                if (req.type === 'decode-slice' && options.failSlice?.(req.sliceIndex))
                {
                    setTimeout(() =>
                    {
                        if (terminated) return;
                        port.onmessage?.({ data: { type: 'error', jobId: req.jobId, message: `fake decode error slice ${req.sliceIndex}` } satisfies DecodeWorkerResponse });
                    }, delay);

                    return;
                }
                // 模拟结构化克隆/转移（sliceBytes/rootDataBytes 为独立副本；响应 ArrayBuffer 也独立）
                let cloned: DecodeWorkerRequest;

                try
                {
                    const transfer = req.type === 'init' ? [] : [req.type === 'decode-slice' ? req.sliceBytes : req.rootDataBytes];

                    cloned = structuredClone(req, { transfer });
                }
                catch
                {
                    cloned = req;
                }
                setTimeout(() =>
                {
                    if (terminated) return;
                    scope.onmessage?.({ data: cloned });
                }, delay);
            },
            terminate: () =>
            {
                terminated = true;
            },
        };
        const scopeImpl: DecodeWorkerScope = {
            onmessage: null,
            postMessage: (res: DecodeWorkerResponse, transfer?: Transferable[]) =>
            {
                let cloned: DecodeWorkerResponse;

                try
                {
                    cloned = structuredClone(res, { transfer: transfer ?? [] });
                }
                catch
                {
                    cloned = res;
                }
                setTimeout(() =>
                {
                    if (terminated) return;
                    port.onmessage?.({ data: cloned });
                }, 0);
            },
        };

        scope = scopeImpl;
        startDecodeWorker(scopeImpl);
        const control: FakeWorkerControl = {
            index,
            port,
            posted,
            get terminated() { return terminated; },
            set terminated(v: boolean) { terminated = v; },
            errorCalls: 0,
            triggerError: (message = 'simulated worker crash') =>
            {
                control.errorCalls++;
                port.onerror?.({ message });
            },
        };

        workers.push(control);

        return port;
    };

    return { createWorker, workers, created: () => createdCount };
}

/** 等待微任务/定时器队列清空（默认 5ms 延迟的 fake worker 任务完成）。 */
export function sleep(ms: number): Promise<void>
{
    return new Promise((resolve) => setTimeout(resolve, ms));
}
