/**
 * Worker 解码池（#1059）：固定大小 Web Worker 池 + 任务队列 + 取消 + 错误传播 + 主线程降级。
 *
 * - 每个 Worker 初始化一次资产元数据（`init`），任务按 FIFO 分发给空闲 Worker；
 * - 任务取消：排队中直接拒绝并移出队列；在途任务终止对应 Worker 并用新 Worker 替换（真取消）；
 * - 错误传播：Worker 返回 error 消息或 `onerror` 时拒绝对应任务；Worker 崩溃/取消后重建并重新 init；
 * - 降级：`workerCount=0`、环境无 Worker、全部 Worker 初始化/重建失败且允许降级时，切到主线程
 *   同步解码（使用同一 `decodeVgcSliceRange` 实现，bit-exact），并记录 `fallbackReason` 与主线程耗时；
 * - 统计：Worker/主线程解码次数、Worker 内解码耗时、主线程阻塞耗时、往返耗时、取消/失败/重启数；
 * - #1059 Phase C：跨资产共享池——同一组 Worker 可按 assetId 初始化多份资产元数据（`initAssetFor` /
 *   `bindAsset`），多个资产/实例共享同一池（`initAsset(vgc)` 保持单资产/默认槽兼容语义）。
 */
import type { VgcParsed } from '../format/vgc-format';
import { decodeVgcRootPage, decodeVgcSliceRange } from '../format/vgc-decode';
import { parseVgcCodebooks } from '../format/vgc-decode';
import type { Vgs1CodebookSet } from '../format/vgs1-decoder';
import {
    copyToTransferable,
    serializeVgcDecodeInfo,
    type DecodeWorkerFetchSlicesRequest,
    type DecodeWorkerInitRequest,
    type DecodeWorkerRequest,
    type DecodeWorkerResponse,
    type DecodeWorkerSliceSpanItem,
    type SerializedVgcDecodeInfo,
} from './worker-protocol';
import type { RangeRequestLogEntry } from './range-source';

/** Worker 最小端口接口（浏览器 Worker 或测试替身）。 */
export interface WorkerPort
{
    postMessage(message: unknown, transfer?: Transferable[]): void;
    onmessage: ((ev: { data: unknown }) => void) | null;
    onerror: ((ev: { message?: string; error?: unknown }) => void) | null;
    terminate(): void;
}

export interface WorkerDecodePoolOptions
{
    /** Worker 数（0 = 强制主线程；缺省按硬件并发自动取 2..4，无 Worker 环境为 0） */
    readonly workerCount?: number;
    /** 自定义 Worker 工厂（测试注入；默认 `new Worker(new URL('./decode-worker.ts', import.meta.url), { type: 'module' })`） */
    readonly createWorker?: () => WorkerPort;
    /** Worker 不可用/失败时是否允许降级主线程（默认 true） */
    readonly allowMainThreadFallback?: boolean;
    /** 可选统计变化回调 */
    readonly onStatsChange?: () => void;
}

export interface DecodedPagePayload
{
    readonly pageId: number;
    readonly payload: Uint8Array;
}

export interface WorkerFetchDecodeSpanRequest
{
    readonly url: string;
    readonly rangeMode?: 'header' | 'query';
    readonly maxRetries?: number;
    readonly retryDelayMs?: number;
    readonly timeoutMs?: number;
    readonly expectedTotal: number;
    readonly rangeStart: number;
    readonly rangeEnd: number;
    readonly slices: readonly DecodeWorkerSliceSpanItem[];
}

export interface WorkerFetchDecodeSliceOutcome
{
    readonly sliceIndex: number;
    readonly pages: readonly DecodedPagePayload[];
}

export interface WorkerFetchDecodeSpanDetails
{
    readonly slices: readonly WorkerFetchDecodeSliceOutcome[];
    readonly fetchMs: number;
    readonly requests: readonly RangeRequestLogEntry[];
    readonly wireBytes: number;
    readonly fullResponse: boolean;
}

export interface DecodeTaskResult
{
    readonly pages: readonly DecodedPagePayload[];
    readonly mode: 'worker' | 'main';
    readonly workerIndex?: number;
    /** 解码本身耗时（Worker 内测量或主线程测量，ms） */
    readonly decodeMs: number;
    /** 派发→返回往返耗时（Worker 模式，ms） */
    readonly roundTripMs: number;
    readonly attempts: number;
    /** #1059 Phase D：Worker 内 fetch 合并 Range span 的附加结果（仅 fetchDecodeSliceSpan） */
    readonly fetch?: WorkerFetchDecodeSpanDetails;
}

export interface WorkerDecodePoolStats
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
    readonly cancelledJobs: number;
    readonly failedJobs: number;
    readonly workerErrors: number;
    readonly workerRestarts: number;
    readonly workerDecodeMs: number;
    readonly mainThreadDecodeMs: number;
    readonly roundTripMs: number;
    readonly averageWorkerDecodeMs: number;
    readonly averageRoundTripMs: number;
    readonly perWorkerJobs: readonly number[];
    /** #1059 Phase D：真实 Worker 支持 Worker 内 fetch（能力握手） */
    readonly workerFetchSupported: boolean;
    readonly workerFetchJobs: number;
    readonly workerFetchRequests: number;
    readonly workerFetchBytes: number;
    readonly workerFetchMs: number;
    readonly workerFetchFullResponses: number;
}

export interface DecodeCallOptions
{
    readonly signal?: AbortSignal;
}

export interface WorkerDecodePool
{
    /** 当前解码模式（worker=Worker 池；main=主线程降级） */
    readonly mode: () => 'worker' | 'main';
    readonly initAsset: (vgc: VgcParsed) => Promise<void>;
    readonly decodeSlice: (sliceIndex: number, sliceBytes: Uint8Array, options?: DecodeCallOptions) => Promise<DecodeTaskResult>;
    readonly decodeRootPage: (rootDataBytes: Uint8Array, pageId: number, options?: DecodeCallOptions) => Promise<DecodeTaskResult>;
    /** #1059 Phase D：Worker 内 fetch 合并 Range 并解码多个 slice（仅真实 Worker 支持；否则抛 worker-fetch-unsupported） */
    readonly fetchDecodeSliceSpan?: (request: WorkerFetchDecodeSpanRequest, options?: DecodeCallOptions) => Promise<DecodeTaskResult>;
    /** #1059 Phase D：Worker 内 fetch 能力是否可用（Worker 初始化握手） */
    readonly supportsWorkerFetch?: () => boolean;
    readonly stats: () => WorkerDecodePoolStats;
    readonly dispose: () => void;
    /** #1059 Phase C：共享池按 assetId 初始化（缺省池也实现） */
    readonly initAssetFor?: (assetId: string, vgc: VgcParsed) => Promise<void>;
    /** #1059 Phase C：返回绑定到指定 assetId 的资产句柄（共享同一组 Worker；dispose 不销毁共享池） */
    readonly bindAsset?: (assetId: string) => WorkerDecodePool;
    /** #1059 Phase C：共享池已初始化的资产数 */
    readonly assetCount?: () => number;
}

/** 共享多资产 Worker 解码池（单个池实例可绑定多个资产句柄）。 */
export interface SharedWorkerDecodePool extends WorkerDecodePool
{
    readonly initAssetFor: (assetId: string, vgc: VgcParsed) => Promise<void>;
    readonly bindAsset: (assetId: string) => WorkerDecodePool;
    readonly assetCount: () => number;
}

interface RegisteredAsset
{
    readonly key: string;
    readonly vgc: VgcParsed;
    readonly info: SerializedVgcDecodeInfo;
    codebooks: Vgs1CodebookSet | null;
}

interface WorkerSlot
{
    readonly index: number;
    port: WorkerPort | null;
    ready: boolean;
    busyJobId: number;
    alive: boolean;
    jobsCompleted: number;
    /** 已在本 Worker 上完成 init 的资产键集合（'' 为单资产默认槽） */
    readyAssets: Set<string>;
}

interface PendingTask
{
    readonly id: number;
    readonly assetId: string;
    readonly kind: 'slice' | 'root' | 'fetch-slice';
    readonly sliceIndex: number;
    readonly pageId: number;
    readonly bytes: Uint8Array | null;
    readonly fetch?: WorkerFetchDecodeSpanRequest;
    readonly signal?: AbortSignal;
    readonly resolve: (result: DecodeTaskResult) => void;
    readonly reject: (err: Error) => void;
    cancelled: boolean;
    attempts: number;
    sentAt: number;
    slotIndex: number;
    assignedWorker: boolean;
    onAbort: (() => void) | null;
}

function makeAbortError(message = '解码任务已取消'): Error
{
    const err = new Error(message);

    err.name = 'AbortError';

    return err;
}

function isAbortError(err: unknown): boolean
{
    return err instanceof Error && err.name === 'AbortError';
}

function defaultWorkerCount(): number
{
    if (typeof Worker === 'undefined') return 0;
    const hc = typeof navigator !== 'undefined' && typeof navigator.hardwareConcurrency === 'number'
        ? navigator.hardwareConcurrency
        : 4;

    return Math.min(4, Math.max(2, hc - 1));
}

function defaultCreateWorker(): WorkerPort
{
    // 保留字面量形态供 Vite 静态识别并打包 Worker 入口
    return new Worker(new URL('./decode-worker.ts', import.meta.url), { type: 'module' }) as unknown as WorkerPort;
}

/** 创建 Worker 解码池（闭包状态，无模块级副作用）；同时支持跨资产共享与单资产默认槽。 */
export function createWorkerDecodePool(options: WorkerDecodePoolOptions = {}): SharedWorkerDecodePool
{
    const allowFallback = options.allowMainThreadFallback ?? true;
    const requestedWorkers = options.workerCount ?? defaultWorkerCount();
    const createWorker = options.createWorker ?? defaultCreateWorker;
    const canUseWorker = typeof Worker !== 'undefined' || !!options.createWorker;

    let mode: 'worker' | 'main' = requestedWorkers > 0 && canUseWorker ? 'worker' : 'main';
    let fallbackReason: string | null = mode === 'main'
        ? (requestedWorkers <= 0 ? 'workerCount=0（主线程解码）' : '当前环境无 Worker（主线程解码）')
        : null;
    const slots: WorkerSlot[] = [];
    const queue: PendingTask[] = [];
    const pending = new Map<number, PendingTask>();
    const assets = new Map<string, RegisteredAsset>();
    const initJobs = new Map<number, { slotIndex: number; assetKey: string; reject: (err: Error) => void }>();
    let nextJobId = 1;
    let nextTaskSeq = 1;
    let disposed = false;
    let initialized = false;
    let initPending = 0;
    let initResolvers: Array<() => void> = [];
    let initChain: Promise<void> = Promise.resolve();
    let workerFetchSupported = false;
    const stats = {
        totalJobs: 0,
        workerJobs: 0,
        mainThreadJobs: 0,
        cancelledJobs: 0,
        failedJobs: 0,
        workerErrors: 0,
        workerRestarts: 0,
        workerDecodeMs: 0,
        mainThreadDecodeMs: 0,
        roundTripMs: 0,
        workerFetchJobs: 0,
        workerFetchRequests: 0,
        workerFetchBytes: 0,
        workerFetchMs: 0,
        workerFetchFullResponses: 0,
    };

    const notify = (): void => { options.onStatsChange?.(); };
    const isMainMode = (): boolean => mode === 'main';

    function getCodebooksFor(asset: RegisteredAsset): Vgs1CodebookSet
    {
        if (!asset.codebooks) asset.codebooks = parseVgcCodebooks(asset.vgc);

        return asset.codebooks;
    }

    function mainDecode(task: PendingTask): void
    {
        if (task.cancelled || task.signal?.aborted)
        {
            finishCancel(task);
            stats.cancelledJobs++;
            rejectTask(task, makeAbortError());
            notify();

            return;
        }
        if (task.kind === 'fetch-slice')
        {
            stats.failedJobs++;
            cleanupTask(task);
            rejectTask(task, Object.assign(new Error('worker-fetch-unsupported（主线程模式不支持 Worker 内 fetch）'), { code: 'worker-fetch-unsupported' }));
            notify();

            return;
        }
        const asset = assets.get(task.assetId);

        if (!asset)
        {
            stats.failedJobs++;
            rejectTask(task, new Error('解码池尚未初始化 VGC1 资产'));
            notify();

            return;
        }
        const t0 = performance.now();
        try
        {
            let pages: DecodedPagePayload[];
            if (task.kind === 'slice')
            {
                const decoded = decodeVgcSliceRange(asset.vgc, task.sliceIndex, task.bytes!, getCodebooksFor(asset));

                pages = decoded.map((p) => ({ pageId: p.pageId, payload: p.payload }));
            }
            else
            {
                const payload = decodeVgcRootPage(asset.vgc, task.bytes!, task.pageId);

                pages = [{ pageId: task.pageId, payload }];
            }
            const decodeMs = performance.now() - t0;

            stats.mainThreadDecodeMs += decodeMs;
            stats.mainThreadJobs++;
            if (task.signal?.aborted)
            {
                finishCancel(task);
                rejectTask(task, makeAbortError());
                notify();

                return;
            }
            cleanupTask(task);
            stats.totalJobs++;
            task.resolve({ pages, mode: 'main', decodeMs, roundTripMs: decodeMs, attempts: 1 });
        }
        catch (err)
        {
            stats.failedJobs++;
            stats.mainThreadJobs++;
            cleanupTask(task);
            rejectTask(task, err instanceof Error ? err : new Error(String(err)));
        }
        notify();
    }

    function cleanupTask(task: PendingTask): void
    {
        pending.delete(task.id);
        if (task.signal && task.onAbort) task.signal.removeEventListener('abort', task.onAbort);
        task.onAbort = null;
    }

    function rejectTask(task: PendingTask, err: Error): void
    {
        pending.delete(task.id);
        if (task.signal && task.onAbort) task.signal.removeEventListener('abort', task.onAbort);
        task.onAbort = null;
        task.reject(err);
    }

    function finishCancel(task: PendingTask): void
    {
        task.cancelled = true;
        pending.delete(task.id);
        if (task.signal && task.onAbort) task.signal.removeEventListener('abort', task.onAbort);
        task.onAbort = null;
    }

    /** 向单个 Worker 发送若干资产的 init 请求，全部 ready 后 resolve。 */
    function sendInit(slot: WorkerSlot, assetKeys: readonly string[]): Promise<void>
    {
        if (!slot.port) return Promise.reject(new Error('Worker 端口不存在'));
        const keys = assetKeys.filter((key, index) => assetKeys.indexOf(key) === index);

        if (keys.length === 0) return Promise.resolve();

        return new Promise<void>((resolve, reject) =>
        {
            let remaining = keys.length;
            let settled = false;
            const jobIds: number[] = [];
            const fail = (err: Error): void =>
            {
                if (settled) return;
                settled = true;
                for (const jobId of jobIds)
                {
                    const entry = initJobs.get(jobId);

                    if (entry) initJobs.delete(jobId);
                }
                reject(err);
            };

            for (const key of keys)
            {
                const asset = assets.get(key);

                if (!asset)
                {
                    fail(new Error(`共享解码池缺少资产 ${key}`));

                    return;
                }
                const jobId = nextJobId++;

                jobIds.push(jobId);
                initJobs.set(jobId, { slotIndex: slot.index, assetKey: key, reject: fail });
                const req: DecodeWorkerInitRequest = { type: 'init', jobId, probeFetch: true, info: asset.info };
                const wireReq = req as { assetId?: string };

                if (key !== '') wireReq.assetId = key;
                // 为每个 init job 记录完成回调（ready 时在 onmessage 中触发）
                initJobResolvers.set(jobId, () =>
                {
                    slot.readyAssets.add(key);
                    slot.ready = true;
                    remaining--;
                    if (remaining === 0 && !settled)
                    {
                        settled = true;
                        resolve();
                    }
                });
                try
                {
                    slot.port!.postMessage(wireReq);
                }
                catch (err)
                {
                    fail(err instanceof Error ? err : new Error(String(err)));

                    return;
                }
            }
        });
    }
    const initJobResolvers = new Map<number, () => void>();

    function spawnSlot(index: number): Promise<void>
    {
        const slot: WorkerSlot = {
            index,
            port: null,
            ready: false,
            busyJobId: 0,
            alive: true,
            jobsCompleted: 0,
            readyAssets: new Set<string>(),
        };

        slots[index] = slot;
        let port: WorkerPort;

        try
        {
            port = createWorker();
        }
        catch (err)
        {
            slot.alive = false;

            return Promise.reject(err instanceof Error ? err : new Error(String(err)));
        }
        slot.port = port;
        const initKeys = Array.from(assets.keys());

        return new Promise<void>((resolve, reject) =>
        {
            let settled = false;
            const settle = (ok: boolean, error?: Error): void =>
            {
                if (settled) return;
                settled = true;
                if (ok) resolve();
                else reject(error ?? new Error('Worker 初始化失败'));
            };

            port.onmessage = (ev: { data: unknown }) =>
            {
                const res = ev.data as DecodeWorkerResponse;

                if (res.type === 'ready')
                {
                    if (res.supportsFetch === true) workerFetchSupported = true;
                    const resolver = initJobResolvers.get(res.jobId);

                    if (resolver)
                    {
                        initJobResolvers.delete(res.jobId);
                        initJobs.delete(res.jobId);
                        resolver();
                        notify();

                        return;
                    }

                    return;
                }
                if (res.type === 'error')
                {
                    const pendingInit = initJobs.get(res.jobId);

                    if (pendingInit)
                    {
                        initJobResolvers.delete(res.jobId);
                        pendingInit.reject(new Error(res.message));

                        return;
                    }
                }
                handleWorkerResponse(slot, res);
            };
            port.onerror = (ev) =>
            {
                const message = typeof ev.message === 'string' && ev.message ? ev.message : 'Worker 运行时错误（onerror）';
                const inFlight = slot.busyJobId ? pending.get(slot.busyJobId) : undefined;

                stats.workerErrors++;
                slot.alive = false;
                slot.ready = false;
                // 拒绝该 Worker 上所有未完成的 init（含新增资产初始化）
                for (const [jobId, entry] of Array.from(initJobs.entries()))
                {
                    if (entry.slotIndex !== slot.index) continue;
                    initJobs.delete(jobId);
                    initJobResolvers.delete(jobId);
                    entry.reject(new Error(message));
                }
                if (inFlight)
                {
                    slot.busyJobId = 0;
                    inFlight.assignedWorker = false;
                    stats.failedJobs++;
                    rejectTask(inFlight, new Error(`解码 Worker #${slot.index} 异常：${message}`));
                }
                if (!settled)
                {
                    settle(false, new Error(message));

                    return;
                }
                respawnSlot(slot.index);
            };
            const initPromise = sendInit(slot, initKeys);

            initPromise.then(() =>
            {
                slot.ready = true;
                settle(true);
                notify();
                dispatch();
            }).catch((err) =>
            {
                slot.alive = false;
                stats.workerErrors++;
                settle(false, err instanceof Error ? err : new Error(String(err)));
            });
        });
    }

    function respawnSlot(index: number): void
    {
        if (disposed || mode !== 'worker' || assets.size === 0) return;
        const old = slots[index];

        if (old?.port)
        {
            try { old.port.terminate(); }
            catch { /* 忽略释放异常 */ }
            old.port = null;
        }
        stats.workerRestarts++;
        // 异步重建，不阻塞当前调用栈
        Promise.resolve().then(() =>
        {
            if (disposed || mode !== 'worker') return;
            initPending++;
            return spawnSlot(index).then(() =>
            {
                initPending--;
                tryInitResolve();
                notify();
                dispatch();
            }).catch((err) =>
            {
                initPending--;
                handleWorkerUnavailable(`Worker #${index} 重建失败：${err instanceof Error ? err.message : String(err)}`);
            });
        });
    }

    function tryInitResolve(): void
    {
        if (initPending <= 0)
        {
            const resolvers = initResolvers;

            initResolvers = [];
            resolvers.forEach((r) => r());
        }
    }

    function handleWorkerUnavailable(reason: string): void
    {
        if (disposed) return;
        const aliveSlots = slots.filter((s) => s && s.alive && s.ready);

        if (aliveSlots.length > 0) return;
        if (!allowFallback)
        {
            // 无可用 Worker 且不允许降级：拒绝排队任务
            const err = new Error(`解码 Worker 不可用：${reason}`);

            mode = 'main';
            fallbackReason = reason;
            while (queue.length > 0)
            {
                const task = queue.shift()!;

                if (!task.cancelled) rejectTask(task, err);
            }
            notify();

            return;
        }
        switchToMain(reason);
    }

    function switchToMain(reason: string): void
    {
        if (mode === 'main') return;
        mode = 'main';
        fallbackReason = reason;
        stats.workerErrors++;
        for (const slot of slots)
        {
            if (slot?.port)
            {
                try { slot.port.terminate(); }
                catch { /* 忽略 */ }
                slot.alive = false;
                slot.ready = false;
                slot.port = null;
            }
        }
        // 已终止的 Worker 不会再回送 ready/error：清空初始化等待计数，避免 initAsset 永久挂起
        initPending = 0;
        for (const [jobId, entry] of Array.from(initJobs.entries()))
        {
            initJobs.delete(jobId);
            initJobResolvers.delete(jobId);
            entry.reject(new Error(reason));
        }
        tryInitResolve();
        // 排队中的任务改由主线程执行
        const queued = queue.splice(0, queue.length);

        for (const task of queued)
        {
            if (task.cancelled) continue;
            mainDecode(task);
        }
        notify();
    }

    function handleWorkerResponse(slot: WorkerSlot, res: DecodeWorkerResponse): void
    {
        if (res.type === 'ready') return;
        const task = pending.get(res.jobId);

        if (!task)
        {
            // 已取消/已拒绝任务的迟到响应：忽略
            if (slot.busyJobId === res.jobId) slot.busyJobId = 0;

            return;
        }
        slot.busyJobId = 0;
        slot.jobsCompleted++;
        if (res.type === 'error')
        {
            if (task.cancelled || task.signal?.aborted)
            {
                finishCancel(task);
                rejectTask(task, makeAbortError());

                return;
            }
            stats.failedJobs++;
            cleanupTask(task);
            rejectTask(task, new Error(res.message));

            return;
        }
        if (task.cancelled || task.signal?.aborted)
        {
            finishCancel(task);
            rejectTask(task, makeAbortError());

            return;
        }
        const roundTripMs = performance.now() - task.sentAt;
        let pages: DecodedPagePayload[];
        let fetchDetails: WorkerFetchDecodeSpanDetails | undefined;

        if (res.type === 'decoded-slice')
        {
            pages = res.pages.map((p) => ({ pageId: p.pageId, payload: new Uint8Array(p.payload) }));
        }
        else if (res.type === 'decoded-fetched-slices')
        {
            const slices = res.slices.map((s) => ({
                sliceIndex: s.sliceIndex,
                pages: s.pages.map((p) => ({ pageId: p.pageId, payload: new Uint8Array(p.payload) })),
            }));

            fetchDetails = {
                slices,
                fetchMs: res.fetchMs,
                requests: res.requests,
                wireBytes: res.wireBytes,
                fullResponse: res.fullResponse,
            };
            pages = slices.flatMap((s) => s.pages);
            stats.workerFetchJobs++;
            stats.workerFetchRequests += res.requests.length;
            stats.workerFetchBytes += res.wireBytes;
            stats.workerFetchMs += res.fetchMs;
            if (res.fullResponse) stats.workerFetchFullResponses++;
        }
        else
        {
            pages = [{ pageId: res.pageId, payload: new Uint8Array(res.payload) }];
        }
        stats.workerJobs++;
        stats.totalJobs++;
        stats.workerDecodeMs += res.decodeMs;
        stats.roundTripMs += roundTripMs;
        cleanupTask(task);
        task.resolve({
            pages,
            mode: 'worker',
            workerIndex: slot.index,
            decodeMs: res.decodeMs,
            roundTripMs,
            attempts: task.attempts,
            ...(fetchDetails ? { fetch: fetchDetails } : {}),
        });
        notify();
        dispatch();
    }

    function findIdleSlot(assetId: string): WorkerSlot | null
    {
        for (const slot of slots)
        {
            if (slot && slot.alive && slot.ready && slot.port && slot.busyJobId === 0 && slot.readyAssets.has(assetId)) return slot;
        }

        return null;
    }

    function dispatch(): void
    {
        if (disposed || mode !== 'worker') return;
        while (queue.length > 0)
        {
            let pickedIndex = -1;
            let pickedSlot: WorkerSlot | null = null;

            for (let i = 0; i < queue.length; i++)
            {
                const candidate = queue[i];

                if (candidate.cancelled) continue;
                const slot = findIdleSlot(candidate.assetId);

                if (slot)
                {
                    pickedIndex = i;
                    pickedSlot = slot;
                    break;
                }
            }
            if (pickedIndex < 0 || !pickedSlot) return;
            const task = queue.splice(pickedIndex, 1)[0];

            pickedSlot.busyJobId = task.id;
            task.sentAt = performance.now();
            task.attempts++;
            task.slotIndex = pickedSlot.index;
            task.assignedWorker = true;
            try
            {
                let req: DecodeWorkerRequest;

                if (task.kind === 'slice')
                {
                    const copy = copyToTransferable(task.bytes!);

                    req = { type: 'decode-slice', jobId: task.id, sliceIndex: task.sliceIndex, sliceBytes: copy };
                    if (task.assetId !== '') (req as { assetId?: string }).assetId = task.assetId;
                    pickedSlot.port!.postMessage(req, [copy]);
                }
                else if (task.kind === 'fetch-slice')
                {
                    const f = task.fetch!;
                    const fetchReq: DecodeWorkerFetchSlicesRequest = {
                        type: 'fetch-decode-slices',
                        jobId: task.id,
                        url: f.url,
                        rangeMode: f.rangeMode,
                        maxRetries: f.maxRetries,
                        retryDelayMs: f.retryDelayMs,
                        timeoutMs: f.timeoutMs,
                        expectedTotal: f.expectedTotal,
                        rangeStart: f.rangeStart,
                        rangeEnd: f.rangeEnd,
                        slices: f.slices,
                    };

                    if (task.assetId !== '') (fetchReq as { assetId?: string }).assetId = task.assetId;
                    pickedSlot.port!.postMessage(fetchReq);
                }
                else
                {
                    const copy = copyToTransferable(task.bytes!);

                    req = { type: 'decode-root', jobId: task.id, rootDataBytes: copy, pageId: task.pageId };
                    if (task.assetId !== '') (req as { assetId?: string }).assetId = task.assetId;
                    pickedSlot.port!.postMessage(req, [copy]);
                }
            }
            catch (err)
            {
                pickedSlot.busyJobId = 0;
                stats.workerErrors++;
                rejectTask(task, new Error(`向解码 Worker 派发任务失败：${err instanceof Error ? err.message : String(err)}`));
                respawnSlot(pickedSlot.index);
            }
        }
    }

    function createTask(
        kind: 'slice' | 'root' | 'fetch-slice',
        sliceIndex: number,
        pageId: number,
        bytes: Uint8Array | null,
        callOptions: DecodeCallOptions,
        assetId = '',
        fetchRequest?: WorkerFetchDecodeSpanRequest,
    ): Promise<DecodeTaskResult>
    {
        if (disposed) return Promise.reject(new Error('解码池已释放'));
        if (callOptions.signal?.aborted)
        {
            stats.cancelledJobs++;

            return Promise.reject(makeAbortError());
        }
        if (mode === 'main' || !assets.has(assetId))
        {
            return new Promise<DecodeTaskResult>((resolve, reject) =>
            {
                const task: PendingTask = {
                    id: nextTaskSeq++,
                    assetId,
                    kind,
                    sliceIndex,
                    pageId,
                    bytes,
                    ...(fetchRequest ? { fetch: fetchRequest } : {}),
                    signal: callOptions.signal,
                    resolve,
                    reject,
                    cancelled: false,
                    attempts: 0,
                    sentAt: 0,
                    slotIndex: -1,
                    assignedWorker: false,
                    onAbort: null,
                };

                pending.set(task.id, task);
                mainDecode(task);
            });
        }
        return new Promise<DecodeTaskResult>((resolve, reject) =>
        {
            const task: PendingTask = {
                id: nextTaskSeq++,
                assetId,
                kind,
                sliceIndex,
                pageId,
                bytes,
                ...(fetchRequest ? { fetch: fetchRequest } : {}),
                signal: callOptions.signal,
                resolve,
                reject,
                cancelled: false,
                attempts: 0,
                sentAt: 0,
                slotIndex: -1,
                assignedWorker: false,
                onAbort: null,
            };

            task.onAbort = () =>
            {
                if (task.cancelled) return;
                task.cancelled = true;
                stats.cancelledJobs++;
                const queueIndex = queue.indexOf(task);

                if (queueIndex >= 0)
                {
                    queue.splice(queueIndex, 1);
                    cleanupTask(task);
                    rejectTask(task, makeAbortError());
                    notify();

                    return;
                }
                const slot = task.slotIndex >= 0 ? slots[task.slotIndex] : undefined;

                if (slot && slot.busyJobId === task.id)
                {
                    // 在途取消：终止 Worker（真取消）并重建替换
                    slot.busyJobId = 0;
                    slot.alive = false;
                    slot.ready = false;
                    if (slot.port)
                    {
                        try { slot.port.terminate(); }
                        catch { /* 忽略 */ }
                        slot.port = null;
                    }
                    cleanupTask(task);
                    rejectTask(task, makeAbortError());
                    respawnSlot(slot.index);
                    notify();
                }
            };
            if (task.signal) task.signal.addEventListener('abort', task.onAbort, { once: true });
            pending.set(task.id, task);
            queue.push(task);
            dispatch();
            notify();
        });
    }

    /** 单资产兼容初始化（清空旧 Worker/资产，初始化默认槽 `''`）。 */
    async function initAsset(vgc: VgcParsed): Promise<void>
    {
        if (disposed) throw new Error('解码池已释放');
        // 重新初始化：清理旧 Worker
        for (const slot of slots)
        {
            if (slot?.port)
            {
                try { slot.port.terminate(); }
                catch { /* 忽略 */ }
            }
        }
        slots.length = 0;
        queue.length = 0;
        pending.clear();
        initJobs.clear();
        initJobResolvers.clear();
        assets.clear();
        assets.set('', { key: '', vgc, info: serializeVgcDecodeInfo(vgc), codebooks: null });
        workerFetchSupported = false;
        initialized = true;
        if (mode !== 'worker')
        {
            initPending = 0;

            return;
        }
        initPending = requestedWorkers;
        const initPromise = new Promise<void>((resolve) => { initResolvers.push(resolve); });
        const failures: string[] = [];

        for (let i = 0; i < requestedWorkers; i++)
        {
            spawnSlot(i).then(() =>
            {
                initPending--;
                tryInitResolve();
                dispatch();
                notify();
            }).catch((err) =>
            {
                initPending--;
                failures.push(err instanceof Error ? err.message : String(err));
                handleWorkerUnavailable(`Worker #${i} 初始化失败：${failures[failures.length - 1]}`);
                tryInitResolve();
            });
        }
        await initPromise;
        if (isMainMode() && !allowFallback && failures.length >= requestedWorkers)
        {
            throw new Error(`解码 Worker 初始化全部失败：${failures.join('; ')}`);
        }
        notify();
    }

    /** 共享多资产初始化：不清空其他资产/Worker，向已存在 Worker 追加该资产 init（失败按降级策略处理）。 */
    function initAssetFor(assetId: string, vgc: VgcParsed): Promise<void>
    {
        if (disposed) return Promise.reject(new Error('解码池已释放'));
        if (!assetId) return Promise.reject(new Error('共享解码池 assetId 不能为空'));
        const run = async (): Promise<void> =>
        {
            if (disposed) throw new Error('解码池已释放');
            const previous = assets.get(assetId);

            assets.set(assetId, { key: assetId, vgc, info: serializeVgcDecodeInfo(vgc), codebooks: previous?.codebooks ?? null });
            initialized = true;
            if (mode !== 'worker') return;
            if (slots.length === 0)
            {
                initPending = requestedWorkers;
                const wait = new Promise<void>((resolve) => { initResolvers.push(resolve); });
                const failures: string[] = [];

                for (let i = 0; i < requestedWorkers; i++)
                {
                    spawnSlot(i).then(() =>
                    {
                        initPending--;
                        tryInitResolve();
                        dispatch();
                        notify();
                    }).catch((err) =>
                    {
                        initPending--;
                        failures.push(err instanceof Error ? err.message : String(err));
                        handleWorkerUnavailable(`Worker #${i} 初始化失败：${failures[failures.length - 1]}`);
                        tryInitResolve();
                    });
                }
                await wait;
                if (isMainMode() && !allowFallback && failures.length >= requestedWorkers)
                {
                    throw new Error(`解码 Worker 初始化全部失败：${failures.join('; ')}`);
                }
                notify();

                return;
            }
            // 已有 Worker：为尚缺该资产的 Worker 追加 init
            const tasks: Promise<void>[] = [];
            const failures: string[] = [];

            for (let i = 0; i < slots.length; i++)
            {
                const slot = slots[i];

                if (!slot || !slot.port || !slot.alive) continue;
                if (slot.readyAssets.has(assetId)) continue;
                tasks.push(sendInit(slot, [assetId]).catch((err) =>
                {
                    failures.push(err instanceof Error ? err.message : String(err));
                    handleWorkerUnavailable(`Worker #${i} 初始化资产 ${assetId} 失败：${failures[failures.length - 1]}`);
                }));
            }
            await Promise.all(tasks);
            if (mode === 'worker')
            {
                const available = slots.filter((s) => s && s.alive && s.ready && s.readyAssets.has(assetId)).length;

                if (available === 0)
                {
                    if (allowFallback) switchToMain(`共享解码池无可用 Worker（资产 ${assetId} 初始化失败：${failures.join('; ')}）`);
                    else throw new Error(`解码 Worker 初始化资产 ${assetId} 失败：${failures.join('; ')}`);
                }
            }
            notify();
        };

        const p = initChain.then(run, run);

        initChain = p.catch(() => { /* 错误交给调用方，链路继续 */ });

        return p;
    }

    function statsSnapshot(): WorkerDecodePoolStats
    {
        const busy = slots.filter((s) => s && s.busyJobId !== 0).length;
        const active = slots.filter((s) => s && s.alive && s.ready).length;

        return {
            mode,
            fallbackReason,
            workerCount: requestedWorkers,
            activeWorkers: active,
            busyWorkers: busy,
            queuedJobs: queue.length,
            inFlightJobs: pending.size,
            totalJobs: stats.totalJobs,
            workerJobs: stats.workerJobs,
            mainThreadJobs: stats.mainThreadJobs,
            cancelledJobs: stats.cancelledJobs,
            failedJobs: stats.failedJobs,
            workerErrors: stats.workerErrors,
            workerRestarts: stats.workerRestarts,
            workerDecodeMs: stats.workerDecodeMs,
            mainThreadDecodeMs: stats.mainThreadDecodeMs,
            roundTripMs: stats.roundTripMs,
            averageWorkerDecodeMs: stats.workerJobs > 0 ? stats.workerDecodeMs / stats.workerJobs : 0,
            averageRoundTripMs: stats.workerJobs > 0 ? stats.roundTripMs / stats.workerJobs : 0,
            perWorkerJobs: slots.map((s) => (s ? s.jobsCompleted : 0)),
            workerFetchSupported,
            workerFetchJobs: stats.workerFetchJobs,
            workerFetchRequests: stats.workerFetchRequests,
            workerFetchBytes: stats.workerFetchBytes,
            workerFetchMs: stats.workerFetchMs,
            workerFetchFullResponses: stats.workerFetchFullResponses,
        };
    }

    function dispose(): void
    {
        if (disposed) return;
        disposed = true;
        for (const task of pending.values())
        {
            if (!task.cancelled) rejectTask(task, new Error('解码池已释放'));
        }
        pending.clear();
        queue.length = 0;
        for (const entry of Array.from(initJobs.values())) entry.reject(new Error('解码池已释放'));
        initJobs.clear();
        initJobResolvers.clear();
        assets.clear();
        for (const slot of slots)
        {
            if (slot?.port)
            {
                try { slot.port.terminate(); }
                catch { /* 忽略 */ }
                slot.port = null;
                slot.alive = false;
                slot.ready = false;
            }
        }
        slots.length = 0;
        notify();
    }

    function fetchDecodeSliceSpanFor(assetId: string)
    {
        return (request: WorkerFetchDecodeSpanRequest, callOptions: DecodeCallOptions = {}): Promise<DecodeTaskResult> =>
        {
            if (!initialized) return Promise.reject(new Error('解码池尚未初始化 VGC1 资产'));
            if (!workerFetchSupported || mode !== 'worker')
            {
                return Promise.reject(Object.assign(new Error('worker-fetch-unsupported（当前 Worker 不支持 Worker 内 fetch）'), { code: 'worker-fetch-unsupported' }));
            }

            return createTask('fetch-slice', -1, -1, null, callOptions, assetId, request);
        };
    }

    const pool: SharedWorkerDecodePool = {
        mode: () => mode,
        initAsset,
        decodeSlice: (sliceIndex, sliceBytes, callOptions = {}) =>
        {
            if (!initialized) return Promise.reject(new Error('解码池尚未初始化 VGC1 资产'));

            return createTask('slice', sliceIndex, -1, sliceBytes, callOptions, '');
        },
        decodeRootPage: (rootDataBytes, pageId, callOptions = {}) =>
        {
            if (!initialized) return Promise.reject(new Error('解码池尚未初始化 VGC1 资产'));

            return createTask('root', -1, pageId, rootDataBytes, callOptions, '');
        },
        fetchDecodeSliceSpan: fetchDecodeSliceSpanFor(''),
        supportsWorkerFetch: () => workerFetchSupported && mode === 'worker',
        stats: statsSnapshot,
        dispose,
        initAssetFor,
        assetCount: () => assets.size,
        bindAsset: (assetId: string): WorkerDecodePool => ({
            mode: () => mode,
            initAsset: (vgc) => initAssetFor(assetId, vgc),
            decodeSlice: (sliceIndex, sliceBytes, callOptions = {}) =>
            {
                if (!initialized) return Promise.reject(new Error('解码池尚未初始化 VGC1 资产'));

                return createTask('slice', sliceIndex, -1, sliceBytes, callOptions, assetId);
            },
            decodeRootPage: (rootDataBytes, pageId, callOptions = {}) =>
            {
                if (!initialized) return Promise.reject(new Error('解码池尚未初始化 VGC1 资产'));

                return createTask('root', -1, pageId, rootDataBytes, callOptions, assetId);
            },
            fetchDecodeSliceSpan: fetchDecodeSliceSpanFor(assetId),
            supportsWorkerFetch: () => workerFetchSupported && mode === 'worker',
            stats: statsSnapshot,
            // 资产句柄释放不影响共享池（由池拥有者 dispose）
            dispose: () =>
            { /* 共享池由创建者释放 */ },
            initAssetFor,
            assetCount: () => assets.size,
            bindAsset: (id: string) => pool.bindAsset!(id),
        }),
    };

    return pool;
}

/** #1059 Phase C：创建共享多资产 Worker 解码池（等价于 createWorkerDecodePool，语义化别名）。 */
export function createSharedWorkerDecodePool(options: WorkerDecodePoolOptions = {}): SharedWorkerDecodePool
{
    return createWorkerDecodePool(options);
}

/** 判断错误是否为取消错误（供上层区分取消与真实失败）。 */
export function isDecodeAbortError(err: unknown): boolean
{
    return isAbortError(err);
}
