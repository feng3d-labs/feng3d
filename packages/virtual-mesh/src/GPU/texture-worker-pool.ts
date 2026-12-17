/**
 * 贴图 Worker 池（核心冲刺 E2；feng3d 原创 MIT）。
 *
 * - `mipChain`：把 VTC1 BC mip 重编码（`generateVtc1MipChain`）移到 Worker 池并行执行（4 通道可同时重编码），
 *   主线程只做验收/打包；结果与主线程同步实现逐字节一致（同一 `generateVtc1MipChain`）。
 * - `decodeVtc1`：VTC1 → RGBA8 在 Worker 内解码（世界贴图回退路径可用）。
 * - `decodeImage`：AVIF/PNG/JPEG 在 Worker 内用 `createImageBitmap` + OffscreenCanvas 原生解码后 Transferable 返回，
 *   避免主线程解码与中转拷贝。
 * - 延迟创建 Worker（首个任务才 spawn，import 期零副作用）；环境无 `Worker`、Worker 构造失败、Worker 异常/
 *   错误响应时按任务自动回退主线程执行（结果一致），并保留 `mode/fallbackReason/统计`。
 * - 与 `VirtualMeshWorldDemo`/`VirtualMeshDemo` 共用懒加载共享池 `getSharedTextureWorkerPool()`；
 *   测试可用 `createWorker` 注入替身或 `dispose` 释放。
 */
import type { ImagePixels } from '../format/image-decode';
import { decodeImagePixelsWithBitmap } from '../format/image-decode';
import { VTC1_HEADER_BYTES, decodeVtc1, parseVtc1Header, type Vtc1DecodedTexture } from '../format/vtc1';
import {
    computeVtc1LevelGpuBytes,
    fullMipLevelCount,
    generateVtc1MipChain,
    type Vtc1MipChain,
    type Vtc1MipLevel,
} from '../format/vtc1-mip';
import type { TextureWorkerPort } from './texture-worker-types';
import type {
    TextureWorkerRequest,
    TextureWorkerResponse,
} from './texture-worker-runtime';
export type { TextureWorkerPort } from './texture-worker-types';

export interface MipChainWorkerOptions
{
    readonly maxMipLevels?: number;
    readonly normalAware?: boolean;
}

export interface TextureWorkerPoolOptions
{
    /** Worker 数（0 = 强制主线程；缺省按硬件并发取 2..4，无 Worker 环境为 0） */
    readonly workerCount?: number;
    /** 自定义 Worker 工厂（测试注入；默认 `new Worker(new URL('./texture-worker.ts', import.meta.url), { type: 'module' })`） */
    readonly createWorker?: () => TextureWorkerPort;
    /** Worker 不可用/失败时是否允许降级主线程（默认 true） */
    readonly allowMainThreadFallback?: boolean;
    /** 可选统计变化回调 */
    readonly onStatsChange?: () => void;
}

export interface MipChainWorkerResult
{
    readonly chain: Vtc1MipChain;
    readonly source: 'worker' | 'main';
    readonly workerMs: number;
    readonly roundTripMs: number;
    readonly workerIndex: number | null;
}

export interface DecodeVtc1WorkerResult
{
    readonly decoded: Vtc1DecodedTexture;
    readonly source: 'worker' | 'main';
    readonly workerMs: number;
    readonly roundTripMs: number;
    readonly workerIndex: number | null;
}

export interface DecodeImageWorkerResult
{
    readonly pixels: ImagePixels;
    readonly source: 'worker' | 'main';
    readonly workerMs: number;
    readonly roundTripMs: number;
    readonly workerIndex: number | null;
}

export interface TextureWorkerPoolStats
{
    readonly mode: 'worker' | 'main';
    readonly fallbackReason: string | null;
    readonly workerCount: number;
    readonly activeWorkers: number;
    readonly busyWorkers: number;
    readonly queuedJobs: number;
    readonly inFlightJobs: number;
    readonly totalJobs: number;
    readonly workerJobs: number;
    readonly mainThreadJobs: number;
    readonly failedJobs: number;
    readonly workerErrors: number;
    readonly workerRestarts: number;
    readonly workerMipJobs: number;
    readonly workerDecodeJobs: number;
    readonly workerImageDecodeJobs: number;
    readonly mainMipJobs: number;
    readonly mainDecodeJobs: number;
    readonly mainImageDecodeJobs: number;
    /** Worker 内 mip 生成/重编码累计耗时（ms，仅 Worker 任务） */
    readonly workerReencodeMs: number;
    /** Worker 内解码累计耗时（ms，VTC1 + 图像） */
    readonly workerDecodeMs: number;
    /** 主线程回退时 mip 生成阻塞耗时（ms） */
    readonly mainThreadMipMs: number;
    /** 主线程回退时解码阻塞耗时（ms） */
    readonly mainThreadDecodeMs: number;
    /** 派发→返回累计往返耗时（ms，仅 Worker 任务） */
    readonly roundTripMs: number;
    readonly perWorkerJobs: readonly number[];
}

export interface TextureWorkerPool
{
    readonly mode: () => 'worker' | 'main';
    readonly mipChain: (bytes: Uint8Array, options?: MipChainWorkerOptions) => Promise<MipChainWorkerResult>;
    readonly decodeVtc1: (bytes: Uint8Array) => Promise<DecodeVtc1WorkerResult>;
    readonly decodeImage: (bytes: Uint8Array, mime: string, colorSpace: 'srgb' | 'linear') => Promise<DecodeImageWorkerResult>;
    readonly stats: () => TextureWorkerPoolStats;
    readonly dispose: () => void;
}

type TextureJobKind = 'mip-chain' | 'decode-vtc1' | 'decode-image';

interface PendingTextureJob
{
    readonly id: number;
    readonly kind: TextureJobKind;
    readonly bytes: Uint8Array;
    readonly maxMipLevels?: number;
    readonly normalAware?: boolean;
    readonly mime?: string;
    readonly colorSpace?: 'srgb' | 'linear';
    readonly resolve: (result: unknown) => void;
    readonly reject: (err: Error) => void;
    sentAt: number;
    slotIndex: number;
    attempts: number;
}

interface WorkerSlot
{
    readonly index: number;
    port: TextureWorkerPort | null;
    alive: boolean;
    busyJobId: number;
    jobsCompleted: number;
}

function defaultWorkerCount(): number
{
    if (typeof Worker === 'undefined') return 0;
    const hc = typeof navigator !== 'undefined' && typeof navigator.hardwareConcurrency === 'number'
        ? navigator.hardwareConcurrency
        : 4;

    return Math.min(4, Math.max(2, hc - 1));
}

function defaultCreateWorker(): TextureWorkerPort
{
    // 保留字面量形态供 Vite 静态识别并打包 Worker 入口
    return new Worker(new URL('./texture-worker.ts', import.meta.url), { type: 'module' }) as unknown as TextureWorkerPort;
}

function buildMipChainFromWorker(bytes: Uint8Array, res: Extract<TextureWorkerResponse, { type: 'mip-chain' }>): Vtc1MipChain
{
    const header = parseVtc1Header(bytes);
    const full = fullMipLevelCount(header.width, header.height);

    if (res.header.width !== header.width || res.header.height !== header.height || res.header.encoding !== header.encoding)
    {
        throw new Error(`贴图 Worker mip 头不匹配：${res.header.width}x${res.header.height}/enc${res.header.encoding}`);
    }
    if (!Number.isInteger(res.mipLevelCount) || res.mipLevelCount < 1 || res.mipLevelCount > full)
    {
        throw new Error(`贴图 Worker mip 层数非法：${res.mipLevelCount}（完整链 ${full}）`);
    }
    if (res.levels.length !== res.mipLevelCount - 1)
    {
        throw new Error(`贴图 Worker mip 层载荷数不匹配：${res.levels.length} != ${res.mipLevelCount - 1}`);
    }
    const basePayload = bytes.subarray(VTC1_HEADER_BYTES);
    const levels: Vtc1MipLevel[] = [{
        level: 0,
        width: header.width,
        height: header.height,
        blocksX: header.blocksX,
        blocksY: header.blocksY,
        payload: basePayload,
        payloadBytes: basePayload.byteLength,
    }];

    for (let i = 0; i < res.levels.length; i++)
    {
        const lv = res.levels[i];
        const level = i + 1;
        const w = Math.max(1, header.width >> level);
        const h = Math.max(1, header.height >> level);
        const expected = computeVtc1LevelGpuBytes(header.encoding, w, h);
        const payload = new Uint8Array(lv.payload);

        if (lv.level !== level || lv.width !== w || lv.height !== h || payload.byteLength !== expected)
        {
            throw new Error(`贴图 Worker mip 第 ${level} 层不合法：${lv.width}x${lv.height} / ${payload.byteLength} B（期望 ${w}x${h} / ${expected} B）`);
        }
        levels.push({
            level,
            width: w,
            height: h,
            blocksX: (w + 3) >> 2,
            blocksY: (h + 3) >> 2,
            payload,
            payloadBytes: payload.byteLength,
        });
    }

    return { header, mipLevelCount: res.mipLevelCount, levels, reencodeMs: res.reencodeMs };
}

/** 创建贴图 Worker 池（闭包状态，无模块级副作用）。 */
export function createTextureWorkerPool(options: TextureWorkerPoolOptions = {}): TextureWorkerPool
{
    const allowFallback = options.allowMainThreadFallback ?? true;
    const requestedWorkers = options.workerCount ?? defaultWorkerCount();
    const createWorker = options.createWorker ?? defaultCreateWorker;
    const canUseWorker = typeof Worker !== 'undefined' || !!options.createWorker;
    let mode: 'worker' | 'main' = requestedWorkers > 0 && canUseWorker ? 'worker' : 'main';
    let fallbackReason: string | null = mode === 'main'
        ? (requestedWorkers <= 0 ? 'workerCount=0（主线程执行）' : '当前环境无 Worker（主线程执行）')
        : null;
    const slots: WorkerSlot[] = [];
    const queue: PendingTextureJob[] = [];
    const pending = new Map<number, PendingTextureJob>();
    let nextTaskSeq = 1;
    let disposed = false;
    let slotsCreated = false;
    const counters = {
        totalJobs: 0,
        workerJobs: 0,
        mainThreadJobs: 0,
        failedJobs: 0,
        workerErrors: 0,
        workerRestarts: 0,
        workerMipJobs: 0,
        workerDecodeJobs: 0,
        workerImageDecodeJobs: 0,
        mainMipJobs: 0,
        mainDecodeJobs: 0,
        mainImageDecodeJobs: 0,
        workerReencodeMs: 0,
        workerDecodeMs: 0,
        mainThreadMipMs: 0,
        mainThreadDecodeMs: 0,
        roundTripMs: 0,
    };

    const notify = (): void => { options.onStatsChange?.(); };

    function runMainMipChain(job: PendingTextureJob): MipChainWorkerResult
    {
        const t0 = performance.now();
        const header = parseVtc1Header(job.bytes);
        const full = fullMipLevelCount(header.width, header.height);
        const requested = Math.min(Math.max(1, job.maxMipLevels ?? full), full);
        let chain: Vtc1MipChain;

        if (requested <= 1)
        {
            const basePayload = job.bytes.subarray(VTC1_HEADER_BYTES);

            chain = {
                header,
                mipLevelCount: 1,
                levels: [{
                    level: 0,
                    width: header.width,
                    height: header.height,
                    blocksX: header.blocksX,
                    blocksY: header.blocksY,
                    payload: basePayload,
                    payloadBytes: basePayload.byteLength,
                }],
                reencodeMs: 0,
            };
        }
        else
        {
            chain = generateVtc1MipChain(job.bytes, {
                maxMipLevels: requested,
                ...(job.normalAware !== undefined ? { normalAware: job.normalAware } : {}),
            });
        }
        const elapsed = performance.now() - t0;

        counters.mainMipJobs++;
        counters.mainThreadJobs++;
        counters.mainThreadMipMs += elapsed;

        return { chain, source: 'main', workerMs: 0, roundTripMs: elapsed, workerIndex: null };
    }

    function runMainDecodeVtc1(job: PendingTextureJob): DecodeVtc1WorkerResult
    {
        const t0 = performance.now();
        const decoded = decodeVtc1(job.bytes);
        const elapsed = performance.now() - t0;

        counters.mainDecodeJobs++;
        counters.mainThreadJobs++;
        counters.mainThreadDecodeMs += elapsed;

        return { decoded, source: 'main', workerMs: 0, roundTripMs: elapsed, workerIndex: null };
    }

    async function runMainDecodeImage(job: PendingTextureJob): Promise<DecodeImageWorkerResult>
    {
        const t0 = performance.now();
        const pixels = await decodeImagePixelsWithBitmap(job.bytes, job.mime!, job.colorSpace!);
        const elapsed = performance.now() - t0;

        counters.mainImageDecodeJobs++;
        counters.mainThreadJobs++;
        counters.mainThreadDecodeMs += elapsed;

        return { pixels, source: 'main', workerMs: 0, roundTripMs: elapsed, workerIndex: null };
    }

    function settleMain(job: PendingTextureJob): void
    {
        try
        {
            if (job.kind === 'mip-chain')
            {
                counters.totalJobs++;
                job.resolve(runMainMipChain(job));
            }
            else if (job.kind === 'decode-vtc1')
            {
                counters.totalJobs++;
                job.resolve(runMainDecodeVtc1(job));
            }
            else
            {
                void runMainDecodeImage(job).then((result) =>
                {
                    counters.totalJobs++;
                    job.resolve(result);
                    notify();
                }).catch((err) =>
                {
                    counters.failedJobs++;
                    job.reject(err instanceof Error ? err : new Error(String(err)));
                    notify();
                });
            }
        }
        catch (err)
        {
            counters.failedJobs++;
            job.reject(err instanceof Error ? err : new Error(String(err)));
        }
        notify();
    }

    function switchToMain(reason: string): void
    {
        if (mode === 'main') return;
        mode = 'main';
        fallbackReason = reason;
        counters.workerErrors++;
        for (const slot of slots)
        {
            if (slot.port)
            {
                try { slot.port.terminate(); }
                catch { /* 忽略释放异常 */ }
                slot.alive = false;
                slot.port = null;
            }
        }
        const queued = queue.splice(0, queue.length);

        for (const job of queued) settleMain(job);
        notify();
    }

    function handleWorkerFailure(slot: WorkerSlot, job: PendingTextureJob | null, reason: string): void
    {
        counters.workerErrors++;
        slot.alive = false;
        slot.busyJobId = 0;
        if (slot.port)
        {
            try { slot.port.terminate(); }
            catch { /* 忽略 */ }
            slot.port = null;
        }
        if (job)
        {
            const alive = slots.some((s) => s && s.alive && s.port);
            const allow = allowFallback && alive;
            // 清除旧任务等待状态后回退主线程或拒绝
            pending.delete(job.id);
            if (allow || allowFallback)
            {
                // 主线程降级（即使无其它 Worker 也执行当前任务）
                pending.delete(job.id);
                settleMain(job);
            }
            else
            {
                counters.failedJobs++;
                job.reject(new Error(reason));
            }
        }
        if (!slots.some((s) => s && s.alive && s.port) && allowFallback) switchToMain(reason);
        dispatch();
        notify();
    }

    function onWorkerMessage(slot: WorkerSlot, res: TextureWorkerResponse): void
    {
        const job = pending.get(res.jobId);

        if (!job) return;
        if (slot.busyJobId === res.jobId) slot.busyJobId = 0;
        pending.delete(res.jobId);
        if (res.type === 'error')
        {
            counters.failedJobs++;
            job.reject(new Error(`贴图 Worker 错误：${res.message}`));
            dispatch();
            notify();

            return;
        }
        try
        {
            const roundTripMs = performance.now() - job.sentAt;

            slot.jobsCompleted++;
            counters.workerJobs++;
            counters.totalJobs++;
            counters.roundTripMs += roundTripMs;
            if (job.kind === 'mip-chain')
            {
                if (res.type !== 'mip-chain') throw new Error('贴图 Worker 响应类型不匹配（mip-chain）');
                counters.workerMipJobs++;
                counters.workerReencodeMs += res.reencodeMs;
                const result: MipChainWorkerResult = {
                    chain: buildMipChainFromWorker(job.bytes, res),
                    source: 'worker',
                    workerMs: res.reencodeMs,
                    roundTripMs,
                    workerIndex: slot.index,
                };

                job.resolve(result);
            }
            else if (job.kind === 'decode-vtc1')
            {
                if (res.type !== 'decoded-vtc1') throw new Error('贴图 Worker 响应类型不匹配（decode-vtc1）');
                const rgba = new Uint8Array(res.rgba);

                if (rgba.byteLength !== res.width * res.height * 4)
                {
                    throw new Error(`贴图 Worker 解码 VTC1 尺寸非法：${res.width}x${res.height} / ${rgba.byteLength} B`);
                }
                counters.workerDecodeJobs++;
                counters.workerDecodeMs += res.decodeMs;
                const result: DecodeVtc1WorkerResult = {
                    decoded: {
                        header: res.header,
                        width: res.width,
                        height: res.height,
                        encoding: res.encoding,
                        semantic: res.semantic,
                        colorSpace: res.colorSpace,
                        rgba,
                        decodeMs: res.decodeMs,
                    },
                    source: 'worker',
                    workerMs: res.decodeMs,
                    roundTripMs,
                    workerIndex: slot.index,
                };

                job.resolve(result);
            }
            else
            {
                if (res.type !== 'decoded-image') throw new Error('贴图 Worker 响应类型不匹配（decode-image）');
                const rgba = new Uint8Array(res.rgba);

                if (rgba.byteLength !== res.width * res.height * 4)
                {
                    throw new Error(`贴图 Worker 解码图像尺寸非法：${res.width}x${res.height} / ${rgba.byteLength} B`);
                }
                counters.workerImageDecodeJobs++;
                counters.workerDecodeMs += res.decodeMs;
                const result: DecodeImageWorkerResult = {
                    pixels: { width: res.width, height: res.height, rgba, colorSpace: job.colorSpace! },
                    source: 'worker',
                    workerMs: res.decodeMs,
                    roundTripMs,
                    workerIndex: slot.index,
                };

                job.resolve(result);
            }
        }
        catch (err)
        {
            counters.failedJobs++;
            job.reject(err instanceof Error ? err : new Error(String(err)));
        }
        dispatch();
        notify();
    }

    function spawnSlot(index: number): void
    {
        const slot: WorkerSlot = { index, port: null, alive: false, busyJobId: 0, jobsCompleted: 0 };

        slots[index] = slot;
        try
        {
            const port = createWorker();

            slot.port = port;
            slot.alive = true;
            port.onmessage = (ev: { data: unknown }) =>
            {
                onWorkerMessage(slot, ev.data as TextureWorkerResponse);
            };
            port.onerror = (ev) =>
            {
                const message = typeof ev.message === 'string' && ev.message ? ev.message : '贴图 Worker 运行时错误（onerror）';
                const job = slot.busyJobId ? pending.get(slot.busyJobId) ?? null : null;

                handleWorkerFailure(slot, job, `贴图 Worker #${index} 异常：${message}`);
            };
        }
        catch (err)
        {
            slot.alive = false;
            counters.workerErrors++;
            counters.workerRestarts++;
            if (allowFallback) switchToMain(`贴图 Worker #${index} 创建失败：${err instanceof Error ? err.message : String(err)}`);
        }
    }

    function ensureWorkers(): void
    {
        if (slotsCreated || mode !== 'worker' || requestedWorkers <= 0) return;
        slotsCreated = true;
        for (let i = 0; i < requestedWorkers; i++)
        {
            if (mode !== 'worker') break;
            spawnSlot(i);
        }
        if (mode === 'worker' && !slots.some((s) => s && s.alive && s.port))
        {
            if (allowFallback) switchToMain('贴图 Worker 全部创建失败（主线程执行）');
        }
    }

    function dispatch(): void
    {
        if (disposed || mode !== 'worker') return;
        ensureWorkers();
        if (mode !== 'worker') return;
        while (queue.length > 0)
        {
            const idle = slots.find((s) => s && s.alive && s.port && s.busyJobId === 0);

            if (!idle) return;
            const job = queue.shift()!;

            idle.busyJobId = job.id;
            job.sentAt = performance.now();
            job.attempts++;
            job.slotIndex = idle.index;
            // 拷贝一份字节给 Worker（主线程仍保留源字节用于 level 0 上传/回退）
            const copy = job.bytes.slice();
            const req: TextureWorkerRequest = job.kind === 'mip-chain'
                ? {
                    type: 'mip-chain',
                    jobId: job.id,
                    bytes: copy.buffer as ArrayBuffer,
                    ...(job.maxMipLevels !== undefined ? { maxMipLevels: job.maxMipLevels } : {}),
                    ...(job.normalAware !== undefined ? { normalAware: job.normalAware } : {}),
                }
                : (job.kind === 'decode-vtc1'
                    ? { type: 'decode-vtc1', jobId: job.id, bytes: copy.buffer as ArrayBuffer }
                    : { type: 'decode-image', jobId: job.id, bytes: copy.buffer as ArrayBuffer, mime: job.mime!, colorSpace: job.colorSpace! });
            try
            {
                idle.port!.postMessage(req, [copy.buffer as ArrayBuffer]);
            }
            catch (err)
            {
                handleWorkerFailure(idle, job, `向贴图 Worker #${idle.index} 派发失败：${err instanceof Error ? err.message : String(err)}`);
            }
        }
    }

    function submit(kind: TextureJobKind, args: {
        readonly bytes: Uint8Array;
        readonly maxMipLevels?: number;
        readonly normalAware?: boolean;
        readonly mime?: string;
        readonly colorSpace?: 'srgb' | 'linear';
    }): Promise<unknown>
    {
        if (disposed) return Promise.reject(new Error('贴图 Worker 池已释放'));
        return new Promise<unknown>((resolve, reject) =>
        {
            const job: PendingTextureJob = {
                id: nextTaskSeq++,
                kind,
                bytes: args.bytes,
                ...(args.maxMipLevels !== undefined ? { maxMipLevels: args.maxMipLevels } : {}),
                ...(args.normalAware !== undefined ? { normalAware: args.normalAware } : {}),
                ...(args.mime !== undefined ? { mime: args.mime } : {}),
                ...(args.colorSpace !== undefined ? { colorSpace: args.colorSpace } : {}),
                resolve,
                reject,
                sentAt: 0,
                slotIndex: -1,
                attempts: 0,
            };

            if (mode === 'main')
            {
                settleMain(job);

                return;
            }
            pending.set(job.id, job);
            queue.push(job);
            dispatch();
            notify();
        });
    }

    function statsSnapshot(): TextureWorkerPoolStats
    {
        const busy = slots.filter((s) => s && s.busyJobId !== 0).length;
        const active = slots.filter((s) => s && s.alive && s.port).length;

        return {
            mode,
            fallbackReason,
            workerCount: requestedWorkers,
            activeWorkers: active,
            busyWorkers: busy,
            queuedJobs: queue.length,
            inFlightJobs: pending.size,
            ...counters,
            perWorkerJobs: slots.map((s) => (s ? s.jobsCompleted : 0)),
        };
    }

    function dispose(): void
    {
        if (disposed) return;
        disposed = true;
        for (const job of pending.values()) job.reject(new Error('贴图 Worker 池已释放'));
        pending.clear();
        queue.length = 0;
        for (const slot of slots)
        {
            if (slot?.port)
            {
                try { slot.port.terminate(); }
                catch { /* 忽略 */ }
                slot.port = null;
                slot.alive = false;
            }
        }
        slots.length = 0;
        notify();
    }

    return {
        mode: () => mode,
        mipChain: (bytes, mipOptions = {}) => submit('mip-chain', {
            bytes,
            ...(mipOptions.maxMipLevels !== undefined ? { maxMipLevels: mipOptions.maxMipLevels } : {}),
            ...(mipOptions.normalAware !== undefined ? { normalAware: mipOptions.normalAware } : {}),
        }) as Promise<MipChainWorkerResult>,
        decodeVtc1: (bytes) => submit('decode-vtc1', { bytes }) as Promise<DecodeVtc1WorkerResult>,
        decodeImage: (bytes, mime, colorSpace) => submit('decode-image', { bytes, mime, colorSpace }) as Promise<DecodeImageWorkerResult>,
        stats: statsSnapshot,
        dispose,
    };
}

let sharedPool: TextureWorkerPool | null = null;

/** 懒加载共享贴图 Worker 池（无 Worker 环境返回 null，由调用方走主线程）。 */
export function getSharedTextureWorkerPool(options: TextureWorkerPoolOptions = {}): TextureWorkerPool | null
{
    const canUseWorker = typeof Worker !== 'undefined' || !!options.createWorker;

    if (!canUseWorker && options.workerCount !== 0) return null;
    if (!sharedPool)
    {
        sharedPool = createTextureWorkerPool(options);
    }

    return sharedPool;
}

/** 释放共享贴图 Worker 池（测试/页面清理；下一次 get 重新创建）。 */
export function disposeSharedTextureWorkerPool(): void
{
    if (!sharedPool) return;
    sharedPool.dispose();
    sharedPool = null;
}
