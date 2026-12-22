/**
 * VWP1 多资产世界包并发流式加载器（#1059 Phase B）。
 *
 * 数据流：世界前缀 Range（Header 256 B + Manifest/4 表）→ `parseVwp1Prefix` → 逐资产
 * Range 取 Header 256 B + 内嵌 VGC1 引导前缀（码本/元数据/目录/RootData）→ `parseVgcStreaming`
 * → 每个资产复用 Phase A 的 `VgcStreamingAsset`（Worker 解码池 + 解码页缓存 + 页级 DAG），
 * 其 slice 字节段映射为世界绝对偏移 `asset.offset + slice.byteOffset`（`VgcSliceSource` 自定义 Range
 * 解析 + 世界文件总长校验）；贴图按 VTC1 表项世界绝对偏移按需 Range 取回并由 `decodeVtc1` 解码。
 *
 * 多资产并发/取消/错误隔离/回退：
 * - `openVwp1StreamingWorld` 并发打开多个内嵌资产（`assetIds` 可筛选）；单资产打开失败默认隔离记录
 *   `assetErrors`，不拖垮其他资产（`isolateAssetErrors: false` 时直接抛错）；
 * - `fetchDecodePages` 把多资产页请求按 `(assetId, sliceIndex/root)` 拆任务，用世界级并发上限
 *   `maxConcurrentSlices` 调度（跨资产并发、同 slice 在途合并由资产 sliceSource 保证），单任务/单资产
 *   失败或取消隔离记录（`failedAssets`/`cancelledAssets`/`items`），不影响其他资产返回结果；
 * - `cancelAsset(assetId)`/`cancelAll()` 通过 AbortSignal 取消对应资产在途 Range 与 Worker 解码；
 * - 世界探测返回 200 整包（不支持 Range）→ `{ kind: 'fallback', reason: 'range-unsupported', fullBody }`
 *   供调用方走既有 `loadVirtualWorldAsset` 整包静态加载/单资产回退；非 VWP1 → `not-vwp1`。
 */
import type { VgcHeader, VgcParsed } from '../format/vgc-format';
import { parseVgcStreaming } from '../format/vgc-format';
import type { Vtc1DecodedTexture } from '../format/vtc1';
import { createFallbackAvifDecodedTexture, decodeAvifTexture, type AvifDecodeFn } from '../format/avif-direct';
import { decodeVtc1WithWorkerPool } from '../logic/VirtualMeshTextureLoader';
import type { TextureWorkerPool } from '../GPU/texture-worker-pool';
import { createSharedWorkerDecodePool, type SharedWorkerDecodePool, type WorkerPort } from './worker-decode-pool';
import {
    createHttpRangeSource,
    buildRangeQueryUrl,
    type HttpRangeSource,
    type RangeRequestLogEntry,
} from './range-source';
import { createVgcSliceSource } from './slice-source';
import {
    planWorldSliceSpans,
    resolveRangeGapPolicy,
    type RangeGapPlannerMode,
    type RangeGapPolicy,
    type RangeGapRttTier,
    type WorldSliceRequestItem,
    type WorldSliceSpanSegment,
} from './range-gap-planner';
import {
    createVgcStreamingAssetFromVgc,
    type FetchDecodePagesResult,
    type VgcStreamingAsset,
} from './streaming-loader';
import {
    VWP1_ALIGNMENT,
    VWP1_MAGIC,
    VWP1_TEXTURE_ENCODING_AVIF,
    getVwp1AssetBootstrapRange,
    parseVwp1Header,
    parseVwp1Prefix,
    type Vwp1AssetEntry,
    type Vwp1Instance,
    type Vwp1Manifest,
    type Vwp1Material,
    type Vwp1Parsed,
    type Vwp1TextureEntry,
} from '../world/vwp1-format';
import { buildWorldAssetUrl } from '../world/virtual-world-loader';

export interface OpenVwp1StreamingOptions
{
    readonly url: string;
    readonly fetchImpl?: typeof fetch;
    readonly rangeMode?: 'header' | 'query';
    readonly maxRetries?: number;
    readonly retryDelayMs?: number;
    readonly timeoutMs?: number;
    /** 每个资产的 slice 字节 LRU 缓存上限（默认 4 MiB） */
    readonly sliceCacheBytes?: number;
    /** 每个资产的解码页载荷 LRU 缓存上限（默认 8 MiB；0 禁用） */
    readonly decodedCacheBytes?: number;
    /** 每个资产的 Worker 数（0 = 主线程；缺省自动） */
    readonly workerCount?: number;
    readonly createWorker?: () => WorkerPort;
    readonly allowMainThreadFallback?: boolean;
    /** 只打开指定资产（缺省打开全部）；用于最小演示/按需加载 */
    readonly assetIds?: readonly string[];
    /** 世界级并发上限：同时进行的 slice/root 取回+解码任务数（默认 4） */
    readonly maxConcurrentSlices?: number;
    /** 单资产打开失败是否隔离（默认 true）；false 时首个失败直接抛错 */
    readonly isolateAssetErrors?: boolean;
    /** #1059 Phase C：世界贴图并行 Range 并发上限（默认 4；1 = 顺序） */
    readonly textureConcurrency?: number;
    /** 核心冲刺 E2：默认 true（有 Worker 时）用贴图 Worker 池解码 VTC1 贴图；false 强制主线程 */
    readonly useTextureWorker?: boolean;
    /** 核心冲刺 E2：显式贴图 Worker 池（null = 强制主线程；缺省懒加载共享池） */
    readonly textureWorkerPool?: TextureWorkerPool | null;
    /** #1060 Phase F-B：AVIF 直存解码注入（Node 测试/宿主自定义解码器；缺省走浏览器 createImageBitmap） */
    readonly decodeAvif?: AvifDecodeFn;
    /**
     * #1059 Phase C：外部共享解码池（多个世界/资产/实例复用同一组 Worker）。
     * 提供时本世界不拥有该池（dispose 不销毁），缺省自建一个世界级共享池（跨资产共享）。
     */
    readonly sharedWorkerPool?: SharedWorkerDecodePool;
    /** #1059 Phase D：Worker 内 fetch 合并 Range（缺省透传低层 loader 默认关；WorldDemo 显式传 true；Worker 不支持/失败时回退主线程拉取） */
    readonly workerFetch?: boolean;
    readonly workerFetchFallback?: boolean;
    /** #1059 Phase D：多段合并 Range 参数 */
    readonly rangeMergeGapBytes?: number;
    readonly rangeMergeMaxSlices?: number;
    readonly rangeMergeMaxBytes?: number;
    /** #1059 Phase E：RTT 自适应 HTTP/2 gap planner（缺省：未显式给 rangeMergeGapBytes 时开启） */
    readonly rangeGapAdaptive?: boolean;
    /** #1059 Phase E2：跨资产单 span 合并（字节相邻/近邻的不同资产 slice 一次 Range 取回、按资产段路由解码；默认开启） */
    readonly crossAssetMerge?: boolean;
    /**
     * #1059 Phase F-A：低延迟下跨资产引导前缀桥接（默认关闭，opt-in；WorldDemo `?bootstrapBridge=1`）。
     * 当相邻资产 span 间隙 > 策略 maxGapBytes、但间隙完整覆盖「下一资产已打开并缓存的引导前缀
     * （header+bootstrap）」（+ ≤2×64 B 对齐填充）时，允许合并为一次跨资产 Range：省 1 次请求、
     * 代价是重新取回该引导前缀字节（wire 字节增加）；统计见 worldCrossAssetBridged*。默认关闭以避免
     * 低 RTT 场景用字节换请求；高 RTT/请求开销大的链路可显式开启。
     */
    readonly crossAssetBootstrapBridge?: boolean;
    /**
     * #1059 Phase E2：资产引导合并上限（字节；低层默认 0 禁用，保持既有逐资产引导语义/单测；
     * 示例世界运行时显式启用 64 KiB）。当全部目标资产总字节与资产区跨度 ≤ 上限时，一次 Range
     * 取回资产区（含各资产 header+bootstrap），资产打开阶段不再逐资产发 header/rest 两次 Range；
     * 大世界超过上限自动回退逐资产引导。
     */
    readonly bootstrapMergeMaxBytes?: number;
    readonly signal?: AbortSignal;
    readonly onProgress?: (stage: string) => void;
    readonly onRequest?: (entry: RangeRequestLogEntry) => void;
}

/** 世界绝对偏移的 slice 字节段（可与 HTTP Range 直接对应）。 */
export interface Vwp1WorldSliceRange
{
    readonly sliceIndex: number;
    readonly worldByteOffset: number;
    readonly endInclusive: number;
    readonly byteLength: number;
}

export interface Vwp1WorldStreamingAsset extends VgcStreamingAsset
{
    readonly assetId: string;
    readonly entry: Vwp1AssetEntry;
    readonly sliceWorldRanges: readonly Vwp1WorldSliceRange[];
    readonly sliceWorldRange: (sliceIndex: number) => Vwp1WorldSliceRange;
    readonly sliceWorldUrl: (sliceIndex: number) => string;
}

export interface Vwp1RangeSegment
{
    readonly worldByteOffset: number;
    readonly endInclusive: number;
    readonly byteLength: number;
}

export interface Vwp1AssetRangePlan
{
    readonly assetId: string;
    readonly entry: { readonly offset: number; readonly length: number };
    readonly bootstrap?: Vwp1RangeSegment;
    readonly rootData?: Vwp1RangeSegment;
    readonly opened: boolean;
    readonly slices: readonly Vwp1WorldSliceRange[];
}

export interface Vwp1TextureRangePlan
{
    readonly textureId: string;
    readonly entry: { readonly offset: number; readonly length: number };
    readonly range: Vwp1RangeSegment;
}

export interface Vwp1RangePlan
{
    readonly worldHeader: Vwp1RangeSegment;
    readonly worldPrefix: Vwp1RangeSegment;
    readonly metadata: {
        readonly manifest: Vwp1RangeSegment;
        readonly assetTable: Vwp1RangeSegment;
        readonly textureTable: Vwp1RangeSegment;
        readonly materialTable: Vwp1RangeSegment;
        readonly instanceTable: Vwp1RangeSegment;
    };
    readonly assets: readonly Vwp1AssetRangePlan[];
    readonly textures: readonly Vwp1TextureRangePlan[];
}

export interface Vwp1WorldStreamingStats
{
    readonly url: string;
    readonly fileBytes: number;
    readonly worldPrefixBytes: number;
    readonly worldPrefixRangeRequests: number;
    readonly worldBootstrapMs: number;
    readonly assetCount: number;
    readonly targetAssetCount: number;
    readonly openedAssetCount: number;
    readonly failedAssetCount: number;
    readonly failedAssets: Readonly<Record<string, string>>;
    readonly assetOpenMs: Readonly<Record<string, number>>;
    readonly assetBootstrapBytes: Readonly<Record<string, number>>;
    readonly rangeRequestsTotal: number;
    readonly rangeRequests206: number;
    readonly rangeRequestsFull200: number;
    readonly rangeRequestsFailed: number;
    readonly rangeBytesFetched: number;
    readonly sliceRequests: number;
    readonly sliceRequestsFailed: number;
    readonly slicesDecodedByWorkers: number;
    readonly decodedPages: number;
    readonly cacheDecodedHits: number;
    readonly workerJobs: number;
    readonly workerDecodeMs: number;
    readonly mainThreadDecodeMs: number;
    /** #1059 Phase C：共享解码池统计（跨资产/实例复用同一组 Worker） */
    readonly decodePoolShared: boolean;
    readonly decodePoolMode: 'worker' | 'main';
    readonly decodePoolWorkerCount: number;
    readonly decodePoolAssetCount: number;
    readonly decodePoolTotalJobs: number;
    readonly textureRangeRequests: number;
    readonly textureRangeBytes: number;
    readonly texturesLoaded: number;
    /** #1060-A：内嵌离线 VTCM Range 统计（缓存命中数/请求数/字节/失败数） */
    readonly textureMipCacheCount: number;
    readonly textureMipCacheRequests: number;
    readonly textureMipCacheBytes: number;
    readonly textureMipCacheFailures: number;
    /** #1060 Phase F-B：AVIF 直存条目数/请求数/字节/解码耗时/失败数（encoding=4） */
    readonly textureAvifDirectCount: number;
    readonly textureAvifDirectRequests: number;
    readonly textureAvifDirectBytes: number;
    readonly textureAvifDirectDecodeMs: number;
    readonly textureAvifDirectFailures: number;
    /** #1059 Phase C：贴图并行 Range 统计（loadAllTextures 墙钟耗时、并发峰值、配置并发） */
    readonly textureLoadMs: number;
    readonly texturePeakConcurrent: number;
    readonly textureConcurrency: number;
    /** 核心冲刺 E2：贴图解码来源（worker=Worker 内 decodeVtc1；main=主线程 VTC1/AVIF 解码；none=未加载） */
    readonly textureDecodeSource: 'worker' | 'main' | 'none';
    readonly textureDecodeWorkerJobs: number;
    /** 主线程贴图解码耗时（VTC1 同步解码 + AVIF 直存解码，ms；`mainThreadBlockMs=0` 仅 VTC1 mip Worker 指标，不代表 AVIF 解码零耗时） */
    readonly textureMainThreadDecodeMs: number;
    readonly peakConcurrentSlices: number;
    readonly cancelledAssets: number;
    readonly fetchErrorCount: number;
    readonly lastError: string;
    /** #1059 Phase D：Worker 内 fetch / 合并 Range 统计（跨资产生成汇总） */
    readonly workerFetchRequests: number;
    readonly workerFetchBytes: number;
    readonly workerFetch206: number;
    readonly workerFetchFallbacks: number;
    readonly workerFetchMs: number;
    readonly rangeSpansRequested: number;
    readonly mergedRangeRequests: number;
    readonly mergedSlices: number;
    /** #1059 Phase E：HTTP/2 gap planner 统计（世界级规划 + 每资产 RTT 自适应/间隙桥接） */
    readonly rangeGapAdaptive: boolean;
    readonly rangeGapMode: RangeGapPlannerMode;
    readonly rangeGapRttTier: RangeGapRttTier;
    readonly rangeRttMs: number;
    readonly rangeMaxGapBytes: number;
    readonly rangeMaxBytes: number;
    readonly bridgedSlices: number;
    readonly gapBytesFetched: number;
    readonly bridgedCacheHits: number;
    readonly worldPlanCalls: number;
    readonly worldPlannedSpans: number;
    readonly worldMergedSpans: number;
    readonly worldMergedSlices: number;
    readonly worldGapBytesPlanned: number;
    readonly worldDedupedPages: number;
    readonly worldRequestedPages: number;
    readonly worldRequestedSlices: number;
    /** #1059 Phase E2：跨资产合并 span 数与执行统计 */
    readonly worldCrossAssetSpans: number;
    readonly worldCrossAssetSlices: number;
    readonly worldCrossAssetFetches: number;
    readonly worldCrossAssetFetchedBytes: number;
    /** #1059 Phase F-A：跨资产引导前缀桥接 span 数 / 桥接额外接受的间隔字节合计（实际 Range 已包含） */
    readonly worldCrossAssetBridgedSpans: number;
    readonly worldCrossAssetBridgedGapBytes: number;
    /** #1059 Phase E2：跨资产预取字节命中并在 Worker 解码的 slice 数/字节数（资产级汇总） */
    readonly prefetchedSlices: number;
    readonly prefetchedBytes: number;
    /** #1059 Phase E2：资产引导合并统计（合并资产数 / 实际 Range 次数与字节 / 相对逐资产引导省下的 Range 次数） */
    readonly assetBootstrapMergedAssets: number;
    readonly assetBootstrapMergedRangeRequests: number;
    readonly assetBootstrapMergedBytes: number;
    readonly assetBootstrapMergeSavedRequests: number;
}

export interface Vwp1WorldDecodeRequest
{
    readonly assetId: string;
    readonly pageIds: readonly number[];
}

export interface Vwp1WorldDecodeItem
{
    readonly assetId: string;
    readonly ok: boolean;
    readonly pages: readonly { readonly pageId: number; readonly payload: Uint8Array }[];
    readonly requested: number;
    readonly cacheHits: number;
    readonly slicesRequested: number;
    readonly slicesDecoded: number;
    readonly decodeMs: number;
    readonly roundTripMs: number;
    readonly mainThreadDecodeMs: number;
    readonly error?: string;
    readonly aborted?: boolean;
}

export interface Vwp1WorldDecodeResult
{
    readonly items: readonly Vwp1WorldDecodeItem[];
    readonly pages: readonly { readonly assetId: string; readonly pageId: number; readonly payload: Uint8Array }[];
    readonly requested: number;
    readonly cacheHits: number;
    readonly slicesRequested: number;
    readonly slicesDecoded: number;
    readonly decodeMs: number;
    readonly roundTripMs: number;
    readonly mainThreadDecodeMs: number;
    readonly failedAssets: readonly string[];
    readonly cancelledAssets: readonly string[];
    readonly peakConcurrentSlices: number;
    readonly tasks: number;
    readonly failedTasks: number;
    readonly cancelledTasks: number;
    /** #1059 Phase E：世界级缺口规划统计（缺失页去重/跨 slice 合并 span/优先级） */
    readonly plannedSpans: number;
    readonly mergedSpans: number;
    readonly mergedSlices: number;
    readonly gapBytes: number;
    readonly dedupedPages: number;
    readonly requestedPages: number;
    readonly requestedSlices: number;
    /** #1059 Phase E2：跨资产合并 span 数 / 覆盖 slice 数 / 实际执行 Range 次数与字节 */
    readonly crossAssetSpans: number;
    readonly crossAssetSlices: number;
    readonly crossAssetFetches: number;
    readonly crossAssetFetchedBytes: number;
    /** #1059 Phase F-A：跨资产引导前缀桥接 span 数 / 桥接额外间隔字节 */
    readonly crossAssetBridgedSpans: number;
    readonly crossAssetBridgedGapBytes: number;
}

export interface Vwp1StreamingWorld
{
    readonly kind: 'vwp1-streaming';
    readonly url: string;
    readonly fileBytes: number;
    readonly header: Vwp1Parsed['header'];
    readonly parsed: Vwp1Parsed;
    readonly manifest: Vwp1Manifest;
    readonly assets: ReadonlyMap<string, Vwp1WorldStreamingAsset>;
    readonly assetErrors: ReadonlyMap<string, string>;
    readonly materials: ReadonlyMap<string, Vwp1Material>;
    readonly instances: readonly Vwp1Instance[];
    readonly textures: ReadonlyMap<string, Vtc1DecodedTexture>;
    /** 核心冲刺 E2：原始 VTC1 字节（按贴图 id；BC 直传世界贴图用） */
    readonly textureBytes: ReadonlyMap<string, Uint8Array>;
    /** #1060-A：内嵌离线 VTCM（预生成 mip 缓存）字节（按贴图 id；Range 取回后缓存） */
    readonly textureMipCaches: ReadonlyMap<string, Uint8Array>;
    readonly getAsset: (assetId: string) => Vwp1WorldStreamingAsset | undefined;
    readonly openAsset: (assetId: string, options?: { signal?: AbortSignal }) => Promise<Vwp1WorldStreamingAsset>;
    readonly fetchDecodePages: (
        requests: readonly Vwp1WorldDecodeRequest[],
        options?: { signal?: AbortSignal; isolateErrors?: boolean },
    ) => Promise<Vwp1WorldDecodeResult>;
    readonly loadTexture: (textureId: string, options?: { signal?: AbortSignal }) => Promise<Vtc1DecodedTexture>;
    readonly loadAllTextures: (options?: { signal?: AbortSignal }) => Promise<ReadonlyMap<string, Vtc1DecodedTexture>>;
    readonly rangePlan: () => Vwp1RangePlan;
    readonly rangeLog: () => readonly RangeRequestLogEntry[];
    /** #1059 Phase C：世界级共享解码池（资产句柄由池分配；世界拥有时 dispose 释放） */
    readonly workerPool?: SharedWorkerDecodePool;
    readonly stats: () => Vwp1WorldStreamingStats;
    readonly cancelAsset: (assetId: string) => boolean;
    readonly cancelAll: () => number;
    readonly dispose: () => void;
}

export type OpenVwp1StreamingWorldResult =
    | { readonly kind: 'streaming'; readonly world: Vwp1StreamingWorld }
    | {
        readonly kind: 'fallback';
        readonly reason: 'not-vwp1' | 'range-unsupported' | 'world-invalid';
        readonly magic?: number;
        readonly fileBytes?: number;
        readonly fullBody?: Uint8Array;
        readonly error?: string;
    };

function makeAbortError(message = '已取消'): Error
{
    const err = new Error(message);

    err.name = 'AbortError';

    return err;
}

function isAbortError(err: unknown): boolean
{
    return err instanceof Error && err.name === 'AbortError';
}

function readU32(bytes: Uint8Array, off: number): number
{
    return (bytes[off] | (bytes[off + 1] << 8) | (bytes[off + 2] << 16) | (bytes[off + 3] << 24)) >>> 0;
}

function segment(rangeStart: number, byteLength: number): Vwp1RangeSegment
{
    return { worldByteOffset: rangeStart, endInclusive: rangeStart + byteLength - 1, byteLength };
}

/**
 * 打开 VWP1 世界流式加载器：Range 引导世界前缀 + 并发打开内嵌资产（Range 引导 + Worker 初始化）。
 * 不支持 Range（200 整包）/非 VWP1 返回 fallback 结果；世界结构损坏抛错（由调用方走静态回退）。
 */
export async function openVwp1StreamingWorld(options: OpenVwp1StreamingOptions): Promise<OpenVwp1StreamingWorldResult>
{
    const url = options.url;
    const rangeLog: RangeRequestLogEntry[] = [];
    const recordRequest = (entry: RangeRequestLogEntry): void =>
    {
        rangeLog.push(entry);
        options.onRequest?.(entry);
    };
    const source: HttpRangeSource = createHttpRangeSource({
        fetchImpl: options.fetchImpl,
        rangeMode: options.rangeMode,
        maxRetries: options.maxRetries,
        retryDelayMs: options.retryDelayMs,
        timeoutMs: options.timeoutMs,
        onRequest: recordRequest,
    });
    const t0 = performance.now();
    const worldSignal = options.signal;

    options.onProgress?.('world-probe');
    const probe = await source.fetchRange(url, 0, 255, { signal: worldSignal });

    if (probe.kind === 'full')
    {
        return {
            kind: 'fallback',
            reason: 'range-unsupported',
            magic: probe.bytes.byteLength >= 4 ? readU32(probe.bytes, 0) : undefined,
            fileBytes: probe.bytes.byteLength,
            fullBody: probe.bytes,
        } as const;
    }
    if (probe.bytes.byteLength < 256)
    {
        return { kind: 'fallback', reason: 'world-invalid', error: `VWP1 头长度不足：${probe.bytes.byteLength}` };
    }
    const magic = readU32(probe.bytes, 0);

    if (magic !== VWP1_MAGIC)
    {
        return { kind: 'fallback', reason: 'not-vwp1', magic, fileBytes: probe.totalBytes ?? undefined };
    }
    const totalBytes = probe.totalBytes;

    if (totalBytes === null || !Number.isSafeInteger(totalBytes) || totalBytes < 256)
    {
        throw new Error('VWP1 Range 引导缺少合法 Content-Range total');
    }
    const fileBytes: number = totalBytes;
    const header = parseVwp1Header(probe.bytes, fileBytes);
    const metadataEnd = Math.max(
        header.manifestOffset + header.manifestBytes,
        header.assetTableOffset + header.assetTableBytes,
        header.textureTableOffset + header.textureTableBytes,
        header.materialTableOffset + header.materialTableBytes,
        header.instanceTableOffset + header.instanceTableBytes,
    );
    const prefixEnd = Math.max(256, metadataEnd);
    let prefix: Uint8Array;
    let prefixRequests = 1;

    if (prefixEnd === 256)
    {
        prefix = probe.bytes.slice(0, 256);
    }
    else
    {
        options.onProgress?.('world-prefix');
        const rest = await source.fetchRange(url, 256, prefixEnd - 1, { expectedTotal: fileBytes, signal: worldSignal });

        prefixRequests++;
        if (rest.kind === 'full')
        {
            return {
                kind: 'fallback',
                reason: 'range-unsupported',
                magic,
                fileBytes: rest.bytes.byteLength,
                fullBody: rest.bytes,
            };
        }
        if (rest.bytes.byteLength !== prefixEnd - 256)
        {
            throw new Error(`VWP1 前缀字节数 ${rest.bytes.byteLength} != 期望 ${prefixEnd - 256}`);
        }
        prefix = new Uint8Array(prefixEnd);
        prefix.set(probe.bytes.subarray(0, 256), 0);
        prefix.set(rest.bytes, 256);
    }
    const parsed = parseVwp1Prefix(prefix, fileBytes);
    const worldPrefixMs = performance.now() - t0;
    // #1059 Phase C：世界级共享解码池（跨资产/实例复用同一组 Worker；外部传入时由调用方拥有）
    const ownsWorkerPool = !options.sharedWorkerPool;
    const sharedPool: SharedWorkerDecodePool = options.sharedWorkerPool ?? createSharedWorkerDecodePool({
        workerCount: options.workerCount,
        createWorker: options.createWorker,
        allowMainThreadFallback: options.allowMainThreadFallback,
    });
    const assetControllers = new Map<string, AbortController>();
    const assetBootstrapSegments = new Map<string, Vwp1RangeSegment>();
    const assetRootSegments = new Map<string, Vwp1RangeSegment>();
    const assetOpenMs: Record<string, number> = {};
    const assetBootstrapBytes: Record<string, number> = {};
    const assetErrors = new Map<string, string>();
    const prefetchedAssetBlobs = new Map<string, Uint8Array>();
    let assetBootstrapMergedAssets = 0;
    let assetBootstrapMergedRangeRequests = 0;
    let assetBootstrapMergedBytes = 0;
    let assetBootstrapMergedExpectedRequests = 0;
    const assets = new Map<string, Vwp1WorldStreamingAsset>();
    const textures = new Map<string, Vtc1DecodedTexture>();
    const textureBytes = new Map<string, Uint8Array>();
    const textureMipCaches = new Map<string, Uint8Array>();
    const textureMipCachesByOffset = new Map<number, Uint8Array>();
    const textureMipCachesInFlight = new Map<number, Promise<Uint8Array | null>>();
    const textureEntries = new Map<string, Vwp1TextureEntry>();

    for (const entry of parsed.textures) textureEntries.set(entry.id, entry);

    let textureRangeRequests = 0;
    let textureRangeBytes = 0;
    let textureMipCacheRequests = 0;
    let textureMipCacheBytes = 0;
    let textureMipCacheFailures = 0;
    let textureAvifDirectCount = 0;
    let textureAvifDirectRequests = 0;
    let textureAvifDirectBytes = 0;
    let textureAvifDirectDecodeMs = 0;
    let textureAvifDirectFailures = 0;
    // #1059 Phase C：世界贴图并行 Range 统计
    const textureConcurrency = Math.max(1, Math.floor(options.textureConcurrency ?? 4));
    let textureInFlight = 0;
    let texturePeakConcurrent = 0;
    let textureLoadMs = 0;
    let textureDecodeSource: 'worker' | 'main' | 'none' = 'none';
    let textureDecodeWorkerJobs = 0;
    let textureMainThreadDecodeMs = 0;
    let peakConcurrentSlices = 0;
    let activeSliceTasks = 0;
    let cancelledAssets = 0;
    let fetchErrorCount = 0;
    let lastError = '';
    let disposed = false;
    // #1059 Phase E：世界级缺口规划/跨 slice 合并统计（累计各次 fetchDecodePages）
    const rangeGapAdaptiveEffective = options.rangeGapAdaptive ?? (options.rangeMergeGapBytes === undefined);
    let worldPlanCalls = 0;
    let worldPlannedSpans = 0;
    let worldMergedSpans = 0;
    let worldMergedSlices = 0;
    let worldGapBytesPlanned = 0;
    let worldDedupedPages = 0;
    let worldRequestedPages = 0;
    let worldRequestedSlices = 0;
    let worldCrossAssetSpans = 0;
    let worldCrossAssetSlices = 0;
    let worldCrossAssetFetches = 0;
    let worldCrossAssetFetchedBytes = 0;
    let worldCrossAssetBridgedSpans = 0;
    let worldCrossAssetBridgedGapBytes = 0;

    function onExternalAbort(): void
    {
        for (const controller of assetControllers.values()) if (!controller.signal.aborted) controller.abort();
    }

    if (worldSignal)
    {
        if (worldSignal.aborted) throw makeAbortError();
        worldSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    function combinedSignal(assetId: string, extra?: AbortSignal): AbortSignal
    {
        const state = assetControllers.get(assetId);

        if (!extra) return state ? state.signal : new AbortController().signal;
        if (!state) return extra;
        const out = new AbortController();
        const forward = (): void => out.abort();

        if (state.signal.aborted || extra.aborted) out.abort();
        else
        {
            state.signal.addEventListener('abort', forward, { once: true });
            extra.addEventListener('abort', forward, { once: true });
        }

        return out.signal;
    }

    async function fetchWorldBytes(
        start: number,
        endInclusive: number,
        signal?: AbortSignal,
    ): Promise<{ bytes: Uint8Array; status: number; contentRange: string | null; kind: 'partial' | 'full' }>
    {
        const response = await source.fetchRange(url, start, endInclusive, { expectedTotal: fileBytes, signal });
        const need = endInclusive - start + 1;

        if (response.kind === 'full')
        {
            if (response.bytes.byteLength !== fileBytes)
            {
                throw new Error(`VWP1 整包回退长度 ${response.bytes.byteLength} != 期望 ${fileBytes}`);
            }

            return {
                bytes: response.bytes.subarray(start, start + need),
                status: response.status,
                contentRange: response.contentRange,
                kind: 'full',
            };
        }
        if (response.bytes.byteLength !== need)
        {
            throw new Error(`VWP1 Range 字节数 ${response.bytes.byteLength} != 期望 ${need}`);
        }

        return { bytes: response.bytes, status: response.status, contentRange: response.contentRange, kind: 'partial' };
    }

    async function openAssetInternal(assetId: string, extraSignal?: AbortSignal): Promise<Vwp1WorldStreamingAsset>
    {
        const existing = assets.get(assetId);

        if (existing) return existing;
        const entry = parsed.assetMap.get(assetId);

        if (!entry) throw new Error(`VWP1 未知资产：${assetId}`);
        if (entry.length < 256) throw new Error(`VWP1 资产 ${assetId} 长度非法：${entry.length}`);
        const assetStart = performance.now();
        let controller = assetControllers.get(assetId);

        if (!controller || controller.signal.aborted)
        {
            controller = new AbortController();
            assetControllers.set(assetId, controller);
        }
        const signal = combinedSignal(assetId, extraSignal);

        options.onProgress?.(`world-asset:${assetId}`);
        try
        {
            const prefetchedBlob = prefetchedAssetBlobs.get(assetId);
            let bootstrap: ReturnType<typeof getVwp1AssetBootstrapRange>;
            let bootstrapBytes: Uint8Array;
            let assetRangeRequests: number;

            if (prefetchedBlob)
            {
                // #1059 Phase E2：资产引导合并——字节已一次 Range 取回，直接切出 header + 引导前缀
                if (prefetchedBlob.byteLength < 256) throw new Error(`VWP1 资产 ${assetId} 预取字节不足 256`);
                const headerBytes = prefetchedBlob.subarray(0, 256);

                bootstrap = getVwp1AssetBootstrapRange(parsed, assetId, headerBytes);
                if (bootstrap.byteLength > prefetchedBlob.byteLength)
                {
                    throw new Error(`VWP1 资产 ${assetId} 引导长度 ${bootstrap.byteLength} 超出预取字节 ${prefetchedBlob.byteLength}`);
                }
                bootstrapBytes = prefetchedBlob.slice(0, bootstrap.byteLength);
                assetRangeRequests = 0;
                assetBootstrapMergedExpectedRequests += 1 + (bootstrap.byteLength > 256 ? 1 : 0);
            }
            else
            {
                const headerResp = await fetchWorldBytes(entry.offset, entry.offset + 255, signal);

                bootstrap = getVwp1AssetBootstrapRange(parsed, assetId, headerResp.bytes);
                if (bootstrap.byteLength <= 256)
                {
                    bootstrapBytes = headerResp.bytes.slice(0, bootstrap.byteLength);
                    assetRangeRequests = 1;
                }
                else
                {
                    const rest = await fetchWorldBytes(entry.offset + 256, entry.offset + bootstrap.byteLength - 1, signal);

                    bootstrapBytes = new Uint8Array(bootstrap.byteLength);
                    bootstrapBytes.set(headerResp.bytes.subarray(0, 256), 0);
                    bootstrapBytes.set(rest.bytes, 256);
                    assetRangeRequests = 2;
                }
            }
            const header: VgcHeader = bootstrap.header;
            const vgc: VgcParsed = parseVgcStreaming(bootstrapBytes, entry.length);
            const rootStart = entry.offset + header.rootDataOffset;
            const rootDataBytes = bootstrapBytes.subarray(header.rootDataOffset, header.rootDataOffset + header.rootDataBytes);
            const slices: Vwp1WorldSliceRange[] = [];

            for (let s = 0; s < vgc.sliceEntries.length; s++)
            {
                const slice = vgc.sliceEntries[s];
                const worldByteOffset = entry.offset + slice.byteOffset;
                const endInclusive = worldByteOffset + slice.byteLength - 1;

                if (worldByteOffset < entry.offset || endInclusive >= entry.offset + entry.length || endInclusive >= fileBytes)
                {
                    throw new Error(`VWP1 资产 ${assetId} slice ${s} 世界字节段越界：[${worldByteOffset}, ${endInclusive}]`);
                }
                slices.push({ sliceIndex: s, worldByteOffset, endInclusive, byteLength: slice.byteLength });
            }
            const sliceResolution = (sliceIndex: number): { start: number; endInclusive: number; byteLength: number } =>
            {
                if (!Number.isInteger(sliceIndex) || sliceIndex < 0 || sliceIndex >= slices.length)
                {
                    throw new Error(`VWP1 资产 ${assetId} sliceIndex=${sliceIndex} 越界（sliceCount=${slices.length}）`);
                }
                const s = slices[sliceIndex];

                return { start: s.worldByteOffset, endInclusive: s.endInclusive, byteLength: s.byteLength };
            };
            const sliceSource = createVgcSliceSource({
                url,
                source,
                vgc,
                fileBytes: entry.length,
                maxCacheBytes: options.sliceCacheBytes,
                resolveSliceRange: sliceResolution,
                expectedTotal: fileBytes,
                mergeGapBytes: options.rangeMergeGapBytes,
                mergeMaxSlices: options.rangeMergeMaxSlices,
                mergeMaxBytes: options.rangeMergeMaxBytes,
                mergeAdaptive: rangeGapAdaptiveEffective,
            });
            const core = await createVgcStreamingAssetFromVgc({
                url: buildWorldAssetUrl(url, assetId),
                source,
                vgc,
                header,
                fileBytes: entry.length,
                rootDataBytes,
                sliceSource,
                bootstrapMs: performance.now() - assetStart,
                bootstrapBytes: bootstrapBytes.byteLength,
                bootstrapRangeRequests: assetRangeRequests,
                integrity: {
                    format: 'VGC1',
                    version: `${header.majorVersion}.${header.minorVersion}`,
                    headerCrc32: header.headerCrc32,
                    metadataCodec: header.metadataCodec,
                    pageRecordFormat: header.pageRecordFormat,
                    pages: header.totalPages,
                    slices: header.sliceCount,
                },
                workerPool: sharedPool.bindAsset(assetId),
                decodedCacheBytes: options.decodedCacheBytes,
                onProgress: options.onProgress,
                fetchUrl: url,
                fetchExpectedTotal: fileBytes,
                rangeMode: options.rangeMode,
                maxRetries: options.maxRetries,
                retryDelayMs: options.retryDelayMs,
                timeoutMs: options.timeoutMs,
                workerFetch: options.workerFetch,
                workerFetchFallback: options.workerFetchFallback,
                rangeMergeGapBytes: options.rangeMergeGapBytes,
                rangeMergeMaxSlices: options.rangeMergeMaxSlices,
                rangeMergeMaxBytes: options.rangeMergeMaxBytes,
                onRangeRequest: recordRequest,
            });
            const asset: Vwp1WorldStreamingAsset = {
                ...core,
                assetId,
                entry,
                sliceWorldRanges: slices,
                sliceWorldRange: (sliceIndex: number) =>
                {
                    if (!Number.isInteger(sliceIndex) || sliceIndex < 0 || sliceIndex >= slices.length)
                    {
                        throw new Error(`VWP1 资产 ${assetId} sliceIndex=${sliceIndex} 越界（sliceCount=${slices.length}）`);
                    }

                    return slices[sliceIndex];
                },
                sliceWorldUrl: (sliceIndex: number) =>
                {
                    const r = slices[sliceIndex];

                    if (!r) throw new Error(`VWP1 资产 ${assetId} sliceIndex=${sliceIndex} 越界`);

                    return buildRangeQueryUrl(url, r.worldByteOffset, r.endInclusive);
                },
            };

            assets.set(assetId, asset);
            assetBootstrapSegments.set(assetId, segment(entry.offset, bootstrap.byteLength));
            assetRootSegments.set(assetId, segment(rootStart, header.rootDataBytes));
            assetOpenMs[assetId] = performance.now() - assetStart;
            assetBootstrapBytes[assetId] = bootstrapBytes.byteLength;
            assetErrors.delete(assetId);

            return asset;
        }
        catch (err)
        {
            const message = err instanceof Error ? err.message : String(err);

            if (isAbortError(err))
            {
                cancelledAssets++;
                lastError = `资产 ${assetId} 打开已取消`;
            }
            else
            {
                assetErrors.set(assetId, message);
                lastError = `资产 ${assetId} 打开失败：${message}`;
            }
            throw err;
        }
    }

    function buildRangePlan(): Vwp1RangePlan
    {
        const assetsPlan: Vwp1AssetRangePlan[] = [];

        for (const entry of parsed.assets)
        {
            const asset = assets.get(entry.id);

            assetsPlan.push({
                assetId: entry.id,
                entry: { offset: entry.offset, length: entry.length },
                bootstrap: assetBootstrapSegments.get(entry.id),
                rootData: assetRootSegments.get(entry.id),
                opened: !!asset,
                slices: asset ? asset.sliceWorldRanges : [],
            });
        }
        const texturesPlan: Vwp1TextureRangePlan[] = parsed.textures.map((t) => ({
            textureId: t.id,
            entry: { offset: t.offset, length: t.length },
            range: segment(t.offset, t.length),
        }));

        return {
            worldHeader: { worldByteOffset: 0, endInclusive: 255, byteLength: 256 },
            worldPrefix: { worldByteOffset: 0, endInclusive: prefixEnd - 1, byteLength: prefixEnd },
            metadata: {
                manifest: segment(header.manifestOffset, header.manifestBytes),
                assetTable: segment(header.assetTableOffset, header.assetTableBytes),
                textureTable: segment(header.textureTableOffset, header.textureTableBytes),
                materialTable: segment(header.materialTableOffset, header.materialTableBytes),
                instanceTable: segment(header.instanceTableOffset, header.instanceTableBytes),
            },
            assets: assetsPlan,
            textures: texturesPlan,
        };
    }

    function stats(): Vwp1WorldStreamingStats
    {
        const range = source.stats();
        let decodedPages = 0;
        let cacheDecodedHits = 0;
        let workerJobs = 0;
        let workerDecodeMs = 0;
        let mainThreadDecodeMs = 0;
        let slicesDecodedByWorkers = 0;
        let sliceRequests = 0;
        let sliceRequestsFailed = 0;
        let workerFetchRequests = 0;
        let workerFetchBytes = 0;
        let workerFetch206 = 0;
        let workerFetchFailures = 0;
        let workerFetchFallbacks = 0;
        let workerFetchMs = 0;
        let rangeSpansRequested = 0;
        let mergedRangeRequests = 0;
        let mergedSlices = 0;
        let bridgedSlices = 0;
        let gapBytesFetched = 0;
        let bridgedCacheHits = 0;
        let rttWeightedSum = 0;
        let rttSampleCount = 0;
        let firstPolicy: RangeGapPolicy | null = null;
        let prefetchedSlices = 0;
        let prefetchedBytes = 0;

        for (const asset of assets.values())
        {
            const a = asset.stats();

            decodedPages += a.decodedPages;
            cacheDecodedHits += a.cacheDecodedHits;
            slicesDecodedByWorkers += a.decodedSliceRequests;
            sliceRequests += a.slices.sliceRequests;
            sliceRequestsFailed += a.slices.failedFetches;
            workerFetchRequests += a.workerFetchRequests;
            workerFetchBytes += a.workerFetchBytes;
            workerFetch206 += a.workerFetch206;
            workerFetchFailures += a.workerFetchFailures;
            workerFetchFallbacks += a.workerFetchFallbacks;
            workerFetchMs += a.workerFetchMs;
            rangeSpansRequested += a.rangeSpansRequested;
            mergedRangeRequests += a.mergedRangeRequests;
            mergedSlices += a.mergedSlices;
            prefetchedSlices += a.prefetchedSlices;
            prefetchedBytes += a.prefetchedBytes;
            bridgedSlices += a.slices.bridgedSlices;
            gapBytesFetched += a.slices.gapBytesFetched;
            bridgedCacheHits += a.slices.bridgedCacheHits;
            if (a.slices.rangeRttSamples > 0)
            {
                rttWeightedSum += a.slices.rangeRttMs * a.slices.rangeRttSamples;
                rttSampleCount += a.slices.rangeRttSamples;
            }
            const policy = asset.sliceSource.gapPolicy();

            if (!firstPolicy) firstPolicy = policy;
        }
        const rttAvg = rttSampleCount > 0 ? rttWeightedSum / rttSampleCount : 0;
        const plannerPolicy = firstPolicy ?? resolveRangeGapPolicy({
            maxGapBytes: options.rangeMergeGapBytes,
            maxSlices: options.rangeMergeMaxSlices,
            maxBytes: options.rangeMergeMaxBytes,
            adaptive: rangeGapAdaptiveEffective,
            rttMs: rttAvg,
        });
        // #1059 Phase C：共享池统计按池口径取一次（不再按资产重复累计）
        const poolStats = sharedPool.stats();

        workerJobs = poolStats.totalJobs;
        workerDecodeMs = poolStats.workerDecodeMs;
        mainThreadDecodeMs = poolStats.mainThreadDecodeMs;
        const failedAssets: Record<string, string> = {};

        for (const [id, message] of assetErrors) failedAssets[id] = message;

        return {
            url,
            fileBytes,
            worldPrefixBytes: prefix.length,
            worldPrefixRangeRequests: prefixRequests,
            worldBootstrapMs: worldPrefixMs,
            assetCount: parsed.assets.length,
            targetAssetCount: options.assetIds ? options.assetIds.length : parsed.assets.length,
            openedAssetCount: assets.size,
            failedAssetCount: assetErrors.size,
            failedAssets,
            assetOpenMs: { ...assetOpenMs },
            assetBootstrapBytes: { ...assetBootstrapBytes },
            rangeRequestsTotal: range.requests + workerFetchRequests,
            rangeRequests206: range.rangeRequests + workerFetch206,
            rangeRequestsFull200: range.fullResponses,
            rangeRequestsFailed: range.failures + workerFetchFailures,
            rangeBytesFetched: range.bytesFetched + workerFetchBytes,
            sliceRequests,
            sliceRequestsFailed,
            slicesDecodedByWorkers,
            decodedPages,
            cacheDecodedHits,
            workerJobs,
            workerDecodeMs,
            mainThreadDecodeMs,
            decodePoolShared: true,
            decodePoolMode: poolStats.mode,
            decodePoolWorkerCount: poolStats.workerCount,
            decodePoolAssetCount: sharedPool.assetCount(),
            decodePoolTotalJobs: poolStats.totalJobs,
            textureRangeRequests,
            textureRangeBytes,
            texturesLoaded: textures.size,
            textureMipCacheCount: textureMipCaches.size,
            textureMipCacheRequests,
            textureMipCacheBytes,
            textureMipCacheFailures,
            textureAvifDirectCount,
            textureAvifDirectRequests,
            textureAvifDirectBytes,
            textureAvifDirectDecodeMs,
            textureAvifDirectFailures,
            textureLoadMs,
            texturePeakConcurrent,
            textureConcurrency,
            textureDecodeSource,
            textureDecodeWorkerJobs,
            textureMainThreadDecodeMs,
            peakConcurrentSlices,
            cancelledAssets,
            fetchErrorCount,
            lastError,
            workerFetchRequests,
            workerFetchBytes,
            workerFetch206,
            workerFetchFallbacks,
            workerFetchMs,
            rangeSpansRequested,
            mergedRangeRequests,
            mergedSlices,
            rangeGapAdaptive: rangeGapAdaptiveEffective,
            rangeGapMode: plannerPolicy.mode,
            rangeGapRttTier: plannerPolicy.rttTier,
            rangeRttMs: rttAvg,
            rangeMaxGapBytes: plannerPolicy.maxGapBytes,
            rangeMaxBytes: plannerPolicy.maxBytes,
            bridgedSlices,
            gapBytesFetched,
            bridgedCacheHits,
            worldPlanCalls,
            worldPlannedSpans,
            worldMergedSpans,
            worldMergedSlices,
            worldGapBytesPlanned,
            worldDedupedPages,
            worldRequestedPages,
            worldRequestedSlices,
            worldCrossAssetSpans,
            worldCrossAssetSlices,
            worldCrossAssetFetches,
            worldCrossAssetFetchedBytes,
            worldCrossAssetBridgedSpans,
            worldCrossAssetBridgedGapBytes,
            prefetchedSlices,
            prefetchedBytes,
            assetBootstrapMergedAssets,
            assetBootstrapMergedRangeRequests,
            assetBootstrapMergedBytes,
            assetBootstrapMergeSavedRequests: Math.max(0, assetBootstrapMergedExpectedRequests - assetBootstrapMergedRangeRequests),
        };
    }

    async function fetchDecodePages(
        requests: readonly Vwp1WorldDecodeRequest[],
        fetchOptions: { signal?: AbortSignal; isolateErrors?: boolean } = {},
    ): Promise<Vwp1WorldDecodeResult>
    {
        const isolate = fetchOptions.isolateErrors ?? options.isolateAssetErrors ?? true;
        const limit = Math.max(1, Math.floor(options.maxConcurrentSlices ?? 4));
        const assetOrder: string[] = [];
        const requestedPagesByAsset = new Map<string, number[]>();
        const requestedPageSets = new Map<string, Set<number>>();
        const pageRankByKey = new Map<string, number>();
        let globalRank = 0;
        let dedupedPages = 0;

        for (const req of requests)
        {
            if (!requestedPagesByAsset.has(req.assetId))
            {
                requestedPagesByAsset.set(req.assetId, []);
                requestedPageSets.set(req.assetId, new Set<number>());
                assetOrder.push(req.assetId);
            }
            const list = requestedPagesByAsset.get(req.assetId)!;
            const set = requestedPageSets.get(req.assetId)!;

            for (const pageId of req.pageIds)
            {
                if (!Number.isInteger(pageId) || pageId < 0) continue;
                if (set.has(pageId))
                {
                    dedupedPages++;
                    continue;
                }
                set.add(pageId);
                list.push(pageId);
                pageRankByKey.set(`${req.assetId}:${pageId}`, globalRank++);
            }
        }

        interface DecodeTask
        {
            assetId: string;
            asset: Vwp1WorldStreamingAsset | null;
            pageIds: number[];
            kind: 'cached' | 'root' | 'span' | 'cross';
            sliceIndexes: number[];
            merged: boolean;
            gapBytes: number;
            segments?: readonly WorldSliceSpanSegment[];
            rangeStart?: number;
            rangeEnd?: number;
        }
        let crossAssetFetches = 0;
        let crossAssetFetchedBytes = 0;
        const tasks: DecodeTask[] = [];
        const assetFailure = new Map<string, { error: string; aborted: boolean }>();
        const assetResults = new Map<string, Vwp1WorldDecodeItem[]>();
        let failedTasks = 0;
        let cancelledTasks = 0;
        const rootsByAsset = new Map<string, number[]>();
        const cachedByAsset = new Map<string, number[]>();
        const planItems: WorldSliceRequestItem[] = [];

        for (const assetId of assetOrder)
        {
            const pageList = requestedPagesByAsset.get(assetId)!;
            const asset = assets.get(assetId) ?? await openAssetInternal(assetId, fetchOptions.signal).catch((err) =>
            {
                const aborted = isAbortError(err) || !!fetchOptions.signal?.aborted;
                const message = err instanceof Error ? err.message : String(err);

                assetFailure.set(assetId, { error: message, aborted });
                if (aborted) cancelledTasks++;
                else
                {
                    failedTasks++;
                    fetchErrorCount++;
                }
                lastError = `资产 ${assetId} 取页失败：${message}`;
                if (!isolate) throw err;

                return null;
            });

            if (!asset) continue;
            assetResults.set(assetId, []);
            const bySlice = new Map<number, number[]>();
            const roots: number[] = [];
            const cached: number[] = [];

            for (const pageId of pageList)
            {
                if (pageId >= asset.vgc.header.totalPages) continue;
                if (asset.pageCache.has(pageId))
                {
                    cached.push(pageId);
                    continue;
                }
                if (asset.vgc.pageEntries[pageId].isRoot)
                {
                    roots.push(pageId);
                    continue;
                }
                const rank = asset.vgc.pidToPhysRank[pageId];

                if (rank < 0) continue;
                const sliceIndex = Math.floor(rank / asset.vgc.header.pagesPerSlice);
                const list = bySlice.get(sliceIndex);

                if (list) list.push(pageId);
                else bySlice.set(sliceIndex, [pageId]);
            }
            if (cached.length > 0) cachedByAsset.set(assetId, cached);
            if (roots.length > 0) rootsByAsset.set(assetId, roots.sort((a, b) => a - b));
            for (const [sliceIndex, pages] of Array.from(bySlice.entries()).sort((a, b) => a[0] - b[0]))
            {
                const sliceRange = asset.sliceWorldRanges[sliceIndex];

                if (!sliceRange) continue;
                let minRank = Number.POSITIVE_INFINITY;

                for (const p of pages)
                {
                    const r = pageRankByKey.get(`${assetId}:${p}`);

                    if (r !== undefined && r < minRank) minRank = r;
                }
                planItems.push({
                    assetId,
                    sliceIndex,
                    range: { start: sliceRange.worldByteOffset, endInclusive: sliceRange.endInclusive, byteLength: sliceRange.byteLength },
                    pageIds: pages.slice().sort((a, b) => a - b),
                    requestRank: Number.isFinite(minRank) ? minRank : globalRank,
                });
            }
        }
        // #1059 Phase E：世界级跨 slice 缺口规划（缺失页去重 + 优先级 + 每资产 RTT 自适应 gap 合并 span）
        const plan = planWorldSliceSpans(planItems, {
            maxGapBytes: options.rangeMergeGapBytes,
            maxSlices: options.rangeMergeMaxSlices,
            maxBytes: options.rangeMergeMaxBytes,
            adaptive: rangeGapAdaptiveEffective,
            crossAssetMerge: options.crossAssetMerge !== false,
            // #1059 Phase F-A：低延迟跨资产桥接——间隙完整覆盖下一资产已缓存的引导前缀时允许合并
            crossAssetGapBridge: options.crossAssetBootstrapBridge === true
                ? (info) =>
                {
                    const seg = assetBootstrapSegments.get(info.toAssetId);

                    if (!seg || !assets.has(info.toAssetId)) return 0;
                    // 仅当 gap 完整覆盖该资产引导前缀（header+bootstrap）时桥接；剩余 gap 由 planner 的 maxGap 约束
                    if (info.gapStart > seg.worldByteOffset || info.gapEnd < seg.endInclusive) return 0;

                    // 额外容忍资产/slice 两端各最多 63 B 的 64 B 对齐填充（≤2×VWP1_ALIGNMENT）；
                    // 未请求的 A 资产 slice 数据仍受 maxGap 约束，不会桥接大块未请求数据。
                    return seg.byteLength + 2 * VWP1_ALIGNMENT;
                }
                : undefined,
            policyForAsset: (assetId) =>
            {
                const asset = assets.get(assetId);

                return asset ? asset.sliceSource.gapPolicy() : resolveRangeGapPolicy({
                    maxGapBytes: options.rangeMergeGapBytes,
                    maxSlices: options.rangeMergeMaxSlices,
                    maxBytes: options.rangeMergeMaxBytes,
                    adaptive: rangeGapAdaptiveEffective,
                });
            },
        });

        worldPlanCalls++;
        worldPlannedSpans += plan.spans.length;
        worldMergedSpans += plan.mergedSpans;
        worldMergedSlices += plan.mergedSlices;
        worldGapBytesPlanned += plan.gapBytes;
        worldDedupedPages += dedupedPages;
        worldRequestedPages += plan.requestedPages;
        worldRequestedSlices += plan.requestedSlices;
        worldCrossAssetSpans += plan.crossAssetSpans;
        worldCrossAssetSlices += plan.crossAssetSlices;
        worldCrossAssetBridgedSpans += plan.crossAssetBridgedSpans;
        worldCrossAssetBridgedGapBytes += plan.crossAssetBridgedGapBytes;

        for (const assetId of assetOrder)
        {
            const asset = assets.get(assetId);

            if (!asset || !assetResults.has(assetId)) continue;
            const cached = cachedByAsset.get(assetId);

            if (cached && cached.length > 0)
            {
                tasks.push({ assetId, asset, pageIds: cached, kind: 'cached', sliceIndexes: [], merged: false, gapBytes: 0 });
            }
            const roots = rootsByAsset.get(assetId);

            if (roots && roots.length > 0)
            {
                tasks.push({ assetId, asset, pageIds: roots, kind: 'root', sliceIndexes: [], merged: false, gapBytes: 0 });
            }
        }
        for (const span of plan.spans)
        {
            if (span.crossAsset)
            {
                tasks.push({
                    assetId: span.assetId,
                    asset: null,
                    pageIds: span.pageIds.slice(),
                    kind: 'cross',
                    sliceIndexes: span.sliceIndexes.slice(),
                    merged: span.merged,
                    gapBytes: span.gapBytes,
                    segments: span.segments,
                    rangeStart: span.rangeStart,
                    rangeEnd: span.rangeEnd,
                });
                continue;
            }
            const asset = assets.get(span.assetId);

            if (!asset) continue;
            tasks.push({
                assetId: span.assetId,
                asset,
                pageIds: span.pageIds.slice(),
                kind: 'span',
                sliceIndexes: span.sliceIndexes.slice(),
                merged: span.merged,
                gapBytes: span.gapBytes,
            });
        }

        let cursor = 0;
        let failedTaskError: unknown = null;
        const runners: Promise<void>[] = [];
        const runnerCount = Math.min(limit, tasks.length);

        for (let i = 0; i < runnerCount; i++)
        {
            runners.push((async () =>
            {
                while (cursor < tasks.length && !disposed)
                {
                    const task = tasks[cursor++];

                    activeSliceTasks++;
                    if (activeSliceTasks > peakConcurrentSlices) peakConcurrentSlices = activeSliceTasks;
                    try
                    {
                        const pushOk = (assetId: string, result: FetchDecodePagesResult): void =>
                        {
                            const item: Vwp1WorldDecodeItem = {
                                assetId,
                                ok: true,
                                pages: result.pages.map((p) => ({ pageId: p.pageId, payload: p.payload })),
                                requested: result.requested,
                                cacheHits: result.cacheHits,
                                slicesRequested: result.slicesRequested,
                                slicesDecoded: result.slicesDecoded,
                                decodeMs: result.decodeMs,
                                roundTripMs: result.roundTripMs,
                                mainThreadDecodeMs: result.mainThreadDecodeMs,
                            };

                            assetResults.get(assetId)?.push(item);
                        };
                        const pushErr = (assetId: string, requestedCount: number, err: unknown, aborted: boolean): void =>
                        {
                            const message = err instanceof Error ? err.message : String(err);

                            if (aborted) cancelledTasks++;
                            else
                            {
                                failedTasks++;
                                fetchErrorCount++;
                            }
                            lastError = `资产 ${assetId} 取页失败：${message}`;
                            if (isAbortError(err) || aborted) cancelledAssets++;
                            assetFailure.set(assetId, { error: message, aborted });
                            const item: Vwp1WorldDecodeItem = {
                                assetId,
                                ok: false,
                                pages: [],
                                requested: requestedCount,
                                cacheHits: 0,
                                slicesRequested: 0,
                                slicesDecoded: 0,
                                decodeMs: 0,
                                roundTripMs: 0,
                                mainThreadDecodeMs: 0,
                                error: message,
                                aborted,
                            };

                            assetResults.get(assetId)?.push(item);
                        };

                        if (task.kind === 'cross')
                        {
                            // #1059 Phase E2：跨资产单 span——一次 Range 取回整个 span 字节，按资产段切分后
                            // 交给各资产 `fetchDecodePages(prefetchedSlices)` 经 Worker 解码（主线程只搬运不解码）
                            const segs = task.segments ?? [];
                            const rangeStart = task.rangeStart ?? 0;
                            const rangeEnd = task.rangeEnd ?? -1;
                            let spanBytes: Uint8Array | null = null;

                            try
                            {
                                const resp = await fetchWorldBytes(rangeStart, rangeEnd, fetchOptions.signal);

                                spanBytes = resp.bytes;
                                crossAssetFetches++;
                                crossAssetFetchedBytes += resp.bytes.byteLength;
                            }
                            catch (err)
                            {
                                const aborted = isAbortError(err) || !!fetchOptions.signal?.aborted;

                                for (const assetId of Array.from(new Set(segs.map((s) => s.assetId))))
                                {
                                    pushErr(assetId, requestedPagesByAsset.get(assetId)?.length ?? 0, err, aborted);
                                }
                                if (!isolate)
                                {
                                    failedTaskError = err;
                                    cursor = tasks.length;
                                }
                                continue;
                            }
                            if (!spanBytes) continue;
                            const byAsset = new Map<string, { prefetched: Map<number, Uint8Array>; pageIds: number[] }>();

                            for (const seg of segs)
                            {
                                if (!assets.has(seg.assetId)) continue;
                                let entry = byAsset.get(seg.assetId);

                                if (!entry)
                                {
                                    entry = { prefetched: new Map<number, Uint8Array>(), pageIds: [] };
                                    byAsset.set(seg.assetId, entry);
                                }
                                const relStart = seg.rangeStart - rangeStart;
                                const sliceBytes = spanBytes.slice(relStart, relStart + seg.byteLength);

                                entry.prefetched.set(seg.sliceIndex, sliceBytes);
                                for (const p of seg.pageIds)
                                {
                                    if (!entry.pageIds.includes(p)) entry.pageIds.push(p);
                                }
                            }
                            for (const [assetId, entry] of byAsset)
                            {
                                const asset = assets.get(assetId);

                                if (!asset) continue;
                                const assetSignal = combinedSignal(assetId, fetchOptions.signal);

                                try
                                {
                                    const result = await asset.fetchDecodePages(entry.pageIds, {
                                        signal: assetSignal,
                                        prefetchedSlices: entry.prefetched,
                                    });

                                    pushOk(assetId, result);
                                }
                                catch (err)
                                {
                                    const aborted = isAbortError(err) || assetSignal.aborted;

                                    pushErr(assetId, entry.pageIds.length, err, aborted);
                                    if (!isolate)
                                    {
                                        failedTaskError = err;
                                        cursor = tasks.length;

                                        break;
                                    }
                                }
                            }
                        }
                        else
                        {
                            if (!task.asset) continue;
                            const assetSignal = combinedSignal(task.assetId, fetchOptions.signal);

                            try
                            {
                                const result: FetchDecodePagesResult = await task.asset.fetchDecodePages(task.pageIds, { signal: assetSignal });

                                pushOk(task.assetId, result);
                            }
                            catch (err)
                            {
                                const aborted = isAbortError(err) || assetSignal.aborted;

                                pushErr(task.assetId, task.pageIds.length, err, aborted);
                                if (!isolate)
                                {
                                    failedTaskError = err;
                                    cursor = tasks.length;
                                }
                            }
                        }
                    }
                    finally
                    {
                        activeSliceTasks--;
                    }
                }
            })());
        }
        await Promise.all(runners);
        if (failedTaskError) throw failedTaskError;
        const items: Vwp1WorldDecodeItem[] = [];

        for (const assetId of assetOrder)
        {
            const sub = assetResults.get(assetId);

            if (sub && sub.length > 0)
            {
                // 多任务合并为单资产结果
                const merged: Vwp1WorldDecodeItem = {
                    assetId,
                    ok: sub.every((s) => s.ok),
                    pages: sub.flatMap((s) => s.pages),
                    requested: sub.reduce((n, s) => n + s.requested, 0),
                    cacheHits: sub.reduce((n, s) => n + s.cacheHits, 0),
                    slicesRequested: sub.reduce((n, s) => n + s.slicesRequested, 0),
                    slicesDecoded: sub.reduce((n, s) => n + s.slicesDecoded, 0),
                    decodeMs: sub.reduce((n, s) => n + s.decodeMs, 0),
                    roundTripMs: sub.reduce((n, s) => n + s.roundTripMs, 0),
                    mainThreadDecodeMs: sub.reduce((n, s) => n + s.mainThreadDecodeMs, 0),
                    error: sub.find((s) => !s.ok)?.error,
                    aborted: sub.some((s) => s.aborted),
                };

                items.push(merged);
            }
            else if (assetFailure.has(assetId))
            {
                const f = assetFailure.get(assetId)!;

                items.push({
                    assetId,
                    ok: false,
                    pages: [],
                    requested: requestedPagesByAsset.get(assetId)?.length ?? 0,
                    cacheHits: 0,
                    slicesRequested: 0,
                    slicesDecoded: 0,
                    decodeMs: 0,
                    roundTripMs: 0,
                    mainThreadDecodeMs: 0,
                    error: f.error,
                    aborted: f.aborted,
                });
            }
        }
        const pages: { assetId: string; pageId: number; payload: Uint8Array }[] = [];
        let requested = 0;
        let cacheHits = 0;
        let slicesRequested = 0;
        let slicesDecoded = 0;
        let decodeMs = 0;
        let roundTripMs = 0;
        let mainThreadDecodeMs = 0;

        for (const item of items)
        {
            requested += item.requested;
            cacheHits += item.cacheHits;
            slicesRequested += item.slicesRequested;
            slicesDecoded += item.slicesDecoded;
            decodeMs += item.decodeMs;
            roundTripMs += item.roundTripMs;
            mainThreadDecodeMs += item.mainThreadDecodeMs;
            if (item.ok) for (const p of item.pages) pages.push({ assetId: item.assetId, pageId: p.pageId, payload: p.payload });
        }
        const failedAssets: string[] = [];
        const cancelledAssetSet = new Set<string>();

        for (const item of items)
        {
            if (!item.ok)
            {
                if (item.aborted || (assetFailure.get(item.assetId)?.aborted ?? false)) cancelledAssetSet.add(item.assetId);
                else failedAssets.push(item.assetId);
            }
        }
        const cancelledList = Array.from(cancelledAssetSet);

        worldCrossAssetFetches += crossAssetFetches;
        worldCrossAssetFetchedBytes += crossAssetFetchedBytes;

        return {
            items,
            pages,
            requested,
            cacheHits,
            slicesRequested,
            slicesDecoded,
            decodeMs,
            roundTripMs,
            mainThreadDecodeMs,
            failedAssets,
            cancelledAssets: cancelledList,
            peakConcurrentSlices,
            tasks: tasks.length,
            failedTasks,
            cancelledTasks,
            plannedSpans: plan.spans.length,
            mergedSpans: plan.mergedSpans,
            mergedSlices: plan.mergedSlices,
            gapBytes: plan.gapBytes,
            dedupedPages,
            requestedPages: plan.requestedPages,
            requestedSlices: plan.requestedSlices,
            crossAssetSpans: plan.crossAssetSpans,
            crossAssetSlices: plan.crossAssetSlices,
            crossAssetFetches,
            crossAssetFetchedBytes,
            crossAssetBridgedSpans: plan.crossAssetBridgedSpans,
            crossAssetBridgedGapBytes: plan.crossAssetBridgedGapBytes,
        };
    }

    async function openAsset(assetId: string, openOptions: { signal?: AbortSignal } = {}): Promise<Vwp1WorldStreamingAsset>
    {
        return openAssetInternal(assetId, openOptions.signal);
    }

    async function loadTexture(textureId: string, textureOptions: { signal?: AbortSignal } = {}): Promise<Vtc1DecodedTexture>
    {
        const existing = textures.get(textureId);

        if (existing) return existing;
        const entry = textureEntries.get(textureId);

        if (!entry) throw new Error(`VWP1 未知贴图：${textureId}`);
        const signal = textureOptions.signal ?? (worldSignal ?? undefined);

        textureRangeRequests++;
        textureInFlight++;
        if (textureInFlight > texturePeakConcurrent) texturePeakConcurrent = textureInFlight;
        try
        {
            const resp = await fetchWorldBytes(entry.offset, entry.offset + entry.length - 1, signal);

            textureRangeBytes += resp.bytes.byteLength;
            textureBytes.set(textureId, resp.bytes);
            if (entry.encoding === VWP1_TEXTURE_ENCODING_AVIF)
            {
                const avifMeta = { width: entry.width, height: entry.height, semantic: entry.semantic, colorSpace: entry.colorSpace };
                let decoded: Vtc1DecodedTexture;

                textureAvifDirectRequests++;
                textureAvifDirectBytes += resp.bytes.byteLength;
                const tAvif = performance.now();
                try
                {
                    decoded = await decodeAvifTexture(resp.bytes, avifMeta, { decodeAvif: options.decodeAvif });
                    textureAvifDirectCount++;
                    textureAvifDirectDecodeMs += decoded.decodeMs;
                    textureMainThreadDecodeMs += decoded.decodeMs;
                    textureDecodeSource = 'main';
                }
                catch (err)
                {
                    if (isAbortError(err)) throw err;
                    textureAvifDirectFailures++;
                    textureMainThreadDecodeMs += performance.now() - tAvif;
                    textureDecodeSource = 'main';
                    decoded = createFallbackAvifDecodedTexture(avifMeta);
                }
                textures.set(textureId, decoded);

                return decoded;
            }
            // #1060-A：按需 Range 取回内嵌离线 VTCM（同 blob 偏移共享 + 并发 in-flight 去重；失败不阻断页面，回退 Worker mip）
            if (entry.mipCache)
            {
                const mipOffset = entry.mipCache.offset;
                const mipLength = entry.mipCache.length;
                let cacheBytes = textureMipCachesByOffset.get(mipOffset);

                if (!cacheBytes)
                {
                    let pending = textureMipCachesInFlight.get(mipOffset);

                    if (!pending)
                    {
                        textureMipCacheRequests++;
                        pending = (async () =>
                        {
                            try
                            {
                                const cacheResp = await fetchWorldBytes(mipOffset, mipOffset + mipLength - 1, signal);

                                textureMipCacheBytes += cacheResp.bytes.byteLength;
                                textureMipCachesByOffset.set(mipOffset, cacheResp.bytes);

                                return cacheResp.bytes;
                            }
                            catch (err)
                            {
                                if (isAbortError(err)) throw err;
                                textureMipCacheFailures++;

                                return null;
                            }
                            finally
                            {
                                textureMipCachesInFlight.delete(mipOffset);
                            }
                        })();
                        textureMipCachesInFlight.set(mipOffset, pending);
                    }
                    cacheBytes = await pending ?? undefined;
                }
                if (cacheBytes) textureMipCaches.set(textureId, cacheBytes);
            }
            const res = await decodeVtc1WithWorkerPool(resp.bytes, {
                decodeWorkerPool: options.textureWorkerPool,
                useDecodeWorker: options.useTextureWorker,
            });
            const decoded = res.decoded;

            if (res.source === 'worker')
            {
                textureDecodeSource = 'worker';
                textureDecodeWorkerJobs++;
            }
            else
            {
                textureDecodeSource = 'main';
                textureMainThreadDecodeMs += res.mainThreadMs;
            }
            textures.set(textureId, decoded);

            return decoded;
        }
        finally
        {
            textureInFlight--;
        }
    }

    async function loadAllTextures(textureOptions: { signal?: AbortSignal } = {}): Promise<ReadonlyMap<string, Vtc1DecodedTexture>>
    {
        const pending = parsed.textures.filter((entry) => !textures.has(entry.id));
        const t0 = performance.now();

        if (textureOptions.signal?.aborted) throw makeAbortError();
        // #1059 Phase C：并发 Range 加载（上限 textureConcurrency，默认 4；1 = 顺序兼容）
        let cursor = 0;
        let firstError: unknown = null;

        const runner = async (): Promise<void> =>
        {
            while (cursor < pending.length)
            {
                if (textureOptions.signal?.aborted) throw makeAbortError();
                if (firstError) return;
                const entry = pending[cursor++];

                try
                {
                    await loadTexture(entry.id, textureOptions);
                }
                catch (err)
                {
                    if (!firstError) firstError = err;

                    return;
                }
            }
        };
        const runners: Promise<void>[] = [];

        for (let i = 0; i < Math.min(textureConcurrency, pending.length); i++) runners.push(runner());
        await Promise.all(runners);
        textureLoadMs = performance.now() - t0;
        if (firstError) throw firstError;

        return textures;
    }

    const materials = new Map<string, Vwp1Material>();

    for (const m of parsed.materials) materials.set(m.id, m);
    const targetAssetIds = options.assetIds
        ? options.assetIds.filter((id) => parsed.assetMap.has(id))
        : parsed.assets.map((a) => a.id);

    options.onProgress?.('world-assets');
    // #1059 Phase E2：资产引导合并——小世界（目标资产总字节/资产区跨度 ≤ 上限）一次 Range 取回资产区，
    // 跳过逐资产 header/rest 两次 Range；大世界超限自动回退逐资产引导。
    const bootstrapMergeMaxBytes = Math.max(0, Math.floor(options.bootstrapMergeMaxBytes ?? 0));

    if (bootstrapMergeMaxBytes > 0 && targetAssetIds.length > 1)
    {
        const targetEntries = targetAssetIds
            .map((id) => parsed.assetMap.get(id))
            .filter((e): e is Vwp1AssetEntry => !!e);
        const totalBytes = targetEntries.reduce((s, e) => s + e.length, 0);
        const minOffset = Math.min(...targetEntries.map((e) => e.offset));
        const maxEnd = Math.max(...targetEntries.map((e) => e.offset + e.length - 1));
        const assetRegionBytes = maxEnd - minOffset + 1;

        if (targetEntries.length > 1 && totalBytes <= bootstrapMergeMaxBytes && assetRegionBytes <= bootstrapMergeMaxBytes)
        {
            try
            {
                const resp = await fetchWorldBytes(minOffset, maxEnd, worldSignal);

                assetBootstrapMergedRangeRequests++;
                assetBootstrapMergedBytes += resp.bytes.byteLength;
                for (const e of targetEntries)
                {
                    prefetchedAssetBlobs.set(e.id, resp.bytes.subarray(e.offset - minOffset, e.offset - minOffset + e.length));
                    assetBootstrapMergedAssets++;
                }
            }
            catch (err)
            {
                if (isAbortError(err)) throw err;
                // 失败回退逐资产引导（保留原路径）
                prefetchedAssetBlobs.clear();
                assetBootstrapMergedAssets = 0;
                assetBootstrapMergedRangeRequests = 0;
                assetBootstrapMergedBytes = 0;
            }
        }
    }
    if (options.isolateAssetErrors === false)
    {
        await Promise.all(targetAssetIds.map((id) => openAssetInternal(id)));
    }
    else
    {
        await Promise.allSettled(targetAssetIds.map((id) => openAssetInternal(id)));
    }

    const world: Vwp1StreamingWorld = {
        kind: 'vwp1-streaming',
        url,
        fileBytes,
        header,
        parsed,
        manifest: parsed.manifest,
        assets,
        assetErrors,
        materials,
        instances: parsed.instances,
        textures,
        textureBytes,
        textureMipCaches,
        getAsset: (assetId: string) => assets.get(assetId),
        openAsset,
        fetchDecodePages,
        loadTexture,
        loadAllTextures,
        rangePlan: buildRangePlan,
        rangeLog: () => rangeLog.slice(),
        workerPool: sharedPool,
        stats,
        cancelAsset: (assetId: string) =>
        {
            const controller = assetControllers.get(assetId);

            if (!controller || controller.signal.aborted) return false;
            controller.abort();

            return true;
        },
        cancelAll: () =>
        {
            let count = 0;

            for (const controller of assetControllers.values())
            {
                if (!controller.signal.aborted)
                {
                    controller.abort();
                    count++;
                }
            }

            return count;
        },
        dispose: () =>
        {
            if (disposed) return;
            disposed = true;
            if (worldSignal) worldSignal.removeEventListener('abort', onExternalAbort);
            for (const controller of assetControllers.values()) if (!controller.signal.aborted) controller.abort();
            for (const asset of assets.values()) asset.dispose();
            assets.clear();
            textures.clear();
            textureBytes.clear();
            textureMipCaches.clear();
            textureMipCachesByOffset.clear();
            textureMipCachesInFlight.clear();
            if (ownsWorkerPool) sharedPool.dispose();
        },
    };

    return { kind: 'streaming', world };
}
