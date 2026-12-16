/**
 * 虚拟几何运行时最小闭环（M1 #1055，原型）：
 *
 * `.vgm` fetch → 解析元数据 → VMZ8 页解码 → CPU 解包为 GPU 页池缓冲（顶点/索引/簇结构体）
 * → 注册 View pass 贡献者：
 *   - `VirtualMeshCull`（beforeMain）：reset ComputePass → cull ComputePass（选层/剔除 + 4 桶压缩）
 *     → finalize ComputePass（写 4 桶 drawIndexedIndirect 参数 + 统计快照）；
 *   - `VirtualMeshShade`（afterMain）：单 RenderPass 内 4 次 `DrawIndexedIndirect`（baseVertex
 *     = 0/512/1024/1536 桶），TSL 最小材质 + 调试视图（簇色/LOD 色/线框/法线/腔体）。
 *
 * 约束（AC-4）：不直接创建设备 / 不直接取画布上下文 / 不直接向队列提交命令；
 * 唯一 device 来自注入的 `@feng3d/webgpu` `WebGPU`；每帧 1 个 Submit；
 * 静止相机下不写响应式数据 → `Submit.version` 不变 → `WebGPU.submit` 跳过编码/提交。
 * 性能/统计回读仅在显式调用 `readGpuStats()` 时经 `webgpu.readBuffer`（与 #1054 T6 同口径）。
 */
import type { Matrix4x4 } from '@feng3d/math';
import { computed, logicOrThrow, reactive, type Computed } from '@feng3d/reactivity';
import {
    Buffer,
    getGPUDeviceStats,
    type BindingResources,
    type CanvasContext,
    type CanvasTexture,
    type ComputeObject,
    type ComputePass,
    type DrawIndexedIndirect,
    type RenderObject,
    type RenderPass,
    type RenderPassDescriptor,
    type Texture,
    type TextureView,
    type TimestampQuery,
    type WebGPU,
} from '@feng3d/webgpu';
import { registerViewPassContributor, type Camera, type CameraLogic, type View, type ViewRenderContext } from 'feng3d';
import { decodeAllVmz8Pages, type DecodedPages } from '../format/decode-pages';
import { BUCKET_MAX_INDICES, parseVgm, type VgmParsed } from '../format/vgm-format';
import { VGC1_MAGIC, parseVgc } from '../format/vgc-format';
import { decodeAllVgcPages } from '../format/vgc-decode';
import { buildGeometryBuffers, type VmGeometryBuffers } from '../GPU/page-pool';
import { COUNTER, getVirtualMeshShaders } from '../shaders/tsl/index';
import { openVgcStreamingAsset } from '../streaming/streaming-loader';
import { createStreamingSetup, type StreamingSetupResult } from './VirtualMeshStreamingSetup';
import type {
    VirtualMeshStreamingMemoryBreakdown,
    VirtualMeshStreamingOptions,
    VirtualMeshStreamingRuntimeHandle,
    VirtualMeshStreamingStats,
} from '../data/VirtualMeshStreaming';
import {
    debugModeToNumber,
    type VirtualMeshDebugMode,
    type VirtualMeshScene,
} from '../data/VirtualMeshScene';
import {
    buildStaticBaseline,
    createBaselineGeometry,
    registerVirtualMeshBaselineGeometry,
    type BaselineBuildResult,
    type VirtualMeshBaselineGeometry,
} from './StaticBaseline';
import {
    computeCpuBucketLayout,
    cullReference,
    extractFrustumPlanes,
    verifySelection,
    type SelectionVerification,
    type VmCpuCullResult,
    type VmCullParams,
} from './VirtualMeshCpuReference';

/** 虚拟几何渲染背景色（与示例场景 background / 静态基线主 pass 保持一致）。 */
export const VIRTUAL_MESH_BACKGROUND: readonly [number, number, number, number] = [0.03, 0.035, 0.048, 1];

/** 世界空间光照方向（表面指向光源；与示例 DirectionalLight 顶部照明一致）。 */
export const VIRTUAL_MESH_LIGHT_DIR: readonly [number, number, number] = [0, 1, 0];

/** 每桶索引模式（0..383；由 DrawIndexedIndirect 的 baseVertex = 桶号*512 映射到 firstVertex 桶 0/512/1024/1536）。 */

export interface VirtualMeshLoadStats
{
    readonly assetUrl: string;
    readonly assetBytes: number;
    readonly assetSha256: string;
    readonly fetchMs: number;
    readonly parseMs: number;
    readonly decodeMs: number;
    readonly unpackMs: number;
    readonly baselineMs: number;
    readonly hashMs: number;
    readonly sourceTriangles: number;
    readonly sourceVertices: number;
    readonly dagTriangles: number;
    readonly pageSizeBytes: number;
    readonly totalClusters: number;
    readonly totalPages: number;
    readonly totalGroups: number;
    readonly maxLodLevel: number;
    readonly totalVertices: number;
    readonly totalTriangles: number;
    readonly totalIndexWords: number;
    readonly totalDecodedBytes: number;
    readonly aabbMin: readonly [number, number, number];
    readonly aabbMax: readonly [number, number, number];
    readonly decodedAabbMin: readonly [number, number, number];
    readonly decodedAabbMax: readonly [number, number, number];
    readonly bucketBases: readonly [number, number, number, number];
    readonly bucketCaps: readonly [number, number, number, number];
    readonly baselineVertexCount: number;
    readonly baselineTriangleCount: number;
}

export interface VirtualMeshGpuStats
{
    readonly bucketCounts: [number, number, number, number];
    readonly selectedClusters: number;
    readonly selectedClustersSum: number;
    readonly visibleTriangles: number;
    readonly frustumCulled: number;
    readonly backfaceCulled: number;
    readonly parentGateCulled: number;
    readonly ownFinerCulled: number;
    readonly lodHistogram: number[];
    readonly indirectArgs: number[];
    readonly cullRate: number;
}

export interface VirtualMeshCpuVerification extends SelectionVerification
{
    readonly cpu: {
        readonly bucketCounts: readonly number[];
        readonly selectedClusters: number;
        readonly visibleTriangles: number;
        readonly frustumCulled: number;
        readonly backfaceCulled: number;
        readonly parentGateCulled: number;
        readonly ownFinerCulled: number;
        readonly lodHistogram: readonly number[];
    };
    readonly gpu: VirtualMeshGpuStats;
    readonly gpuIndirectBucketCounts: readonly number[];
}

export interface VirtualMeshMemoryStats
{
    readonly geometryBytes: {
        readonly vertexPos: number;
        readonly vertexNormal: number;
        readonly indices: number;
        readonly clusters: number;
        readonly selectedClusters: number;
        readonly countersIndirectStats: number;
        readonly total: number;
    };
    readonly baselineBytes: number;
    /** 页池容量（页数 × 页大小；M1 全量解码，无流式淘汰） */
    readonly pagePoolCapacityBytes: number;
    /** 页池解码载荷占用（VMZ8 页解码后字节总数） */
    readonly pagePoolDecodedBytes: number;
    /** 资产文件字节数 */
    readonly assetBytes: number;
    /** 资产字节 / 源三角形 */
    readonly bytesPerSourceTriangle: number;
    /** 设备纹理显存合计（字节） */
    readonly textureMemory: number;
    /** 存活纹理数 */
    readonly textureCount: number;
    readonly deviceBufferMemory: number;
    readonly deviceTotalMemory: number;
    readonly bufferCount: number;
    /** 流式页池内存分项（仅流式模式；静态加载为 undefined） */
    readonly streaming?: VirtualMeshStreamingMemoryBreakdown;
}

export interface VirtualMeshRuntime
{
    readonly scene: VirtualMeshScene;
    readonly loadStats: VirtualMeshLoadStats;
    readonly baseline: VirtualMeshBaselineGeometry;
    /** 流式加载运行时句柄（#1059；未启用流式或流式不可用回退静态时为 null） */
    readonly streaming: VirtualMeshStreamingRuntimeHandle | null;
    /** 流式加载/回退统计（始终可用；active=false 表示当前为静态路径） */
    readonly getStreamingStats: () => VirtualMeshStreamingStats;
    /** 释放流式 Worker/缓存资源（静态路径为无操作；运行时卸载/切换资产时调用） */
    readonly dispose: () => void;
    /** 首次渲染提交耗时（含 GPU 缓冲首次上传/创建；由示例在首帧提交后写入） */
    uploadSubmitMs: number;
    readonly getGpuTimeMs: () => number | undefined;
    readonly getGpuTimeSamples: () => number;
    readonly readGpuStats: () => Promise<VirtualMeshGpuStats>;
    readonly readSelectedClusters: () => Promise<Uint32Array>;
    readonly computeCpuReference: () => VmCpuCullResult | null;
    readonly verifyCpuReference: () => Promise<VirtualMeshCpuVerification>;
    readonly getMemoryStats: () => VirtualMeshMemoryStats;
    readonly getUniformSnapshot: () => VmCullParams | null;
    readonly getRenderedFrames: () => number;
}

export interface CreateVirtualMeshRuntimeOptions
{
    readonly webgpu: WebGPU;
    readonly view: View;
    readonly data: VirtualMeshScene;
    readonly enableTimestamp?: boolean;
    readonly buildBaseline?: boolean;
    readonly onProgress?: (stage: string) => void;
    /**
     * 可选资产获取实现（默认 `fetch(assetUrl)`）。示例页可用 Cache Storage 做冷/热缓存对照，
     * 或由 M2 #1059 的流式/Worker 加载器注入；返回值需含原始 ArrayBuffer 与 fetch 分项耗时（ms）。
     */
    readonly fetchAsset?: VirtualMeshAssetFetcher;
    /**
     * #1059 流式加载配置：`true` 使用默认配置；对象为细粒度选项；未提供/false = 非流式静态加载。
     * VGC1 资产自动启用 HTTP Range 分片 + Worker 解码 + GPU 页池/淘汰/反馈；非 VGC1 或服务端不支持
     * Range/失败时默认回退到整包静态加载（`fallbackToStatic: false` 可禁用回退）。
     */
    readonly streaming?: boolean | VirtualMeshStreamingOptions;
}

/** 自定义资产获取结果：原始字节 + fetch/读取分项耗时（ms）。 */
export interface VirtualMeshAssetFetchResult
{
    readonly arrayBuffer: ArrayBuffer;
    readonly fetchMs: number;
}

/** 自定义资产获取函数（返回原始 ArrayBuffer 与 fetch/读取耗时）。 */
export type VirtualMeshAssetFetcher = (assetUrl: string) => Promise<VirtualMeshAssetFetchResult>;

/** 视口/相机读数（在 computed 求值期间读取响应式数据）。 */
function readCameraState(camera: Camera, viewport: readonly [number, number]): {
    viewProj: Matrix4x4;
    projScale: number;
    camPos: [number, number, number];
}
{
    const cameraLogic = logicOrThrow(camera) as CameraLogic;
    const uniforms = cameraLogic.uniforms;
    const viewProj = uniforms.u_viewProjection as Matrix4x4;
    const proj = uniforms.u_projectionMatrix as Matrix4x4;
    const pos = uniforms.u_cameraPos as { x: number; y: number; z: number };
    const projScale = viewport[1] * 0.5 * proj.elements[5];

    return {
        viewProj,
        projScale,
        camPos: [pos.x, pos.y, pos.z],
    };
}

async function sha256Hex(buffer: ArrayBuffer): Promise<string>
{
    if (typeof crypto === 'undefined' || !crypto.subtle) return '';

    try
    {
        const digest = await crypto.subtle.digest('SHA-256', buffer);
        const bytes = new Uint8Array(digest);
        let out = '';

        for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');

        return out;
    }
    catch
    {
        return '';
    }
}

/**
 * 加载 `.vgm` 资产并完成解析 / VMZ8 解码 / CPU 解包 / 基线网格构建（纯 CPU，无 GPU 依赖）。
 */
export async function loadVirtualMeshAsset(
    assetUrl: string,
    onProgress?: (stage: string) => void,
    fetchAsset?: VirtualMeshAssetFetcher,
): Promise<{
    parsed: VgmParsed;
    geometry: VmGeometryBuffers;
    baseline: BaselineBuildResult;
    stats: VirtualMeshLoadStats;
}>
{
    onProgress?.('fetch');
    let arrayBuffer: ArrayBuffer;
    let fetchMs: number;

    if (fetchAsset)
    {
        const fetched = await fetchAsset(assetUrl);

        arrayBuffer = fetched.arrayBuffer;
        fetchMs = fetched.fetchMs;
    }
    else
    {
        const tFetch = performance.now();
        // 流式探测会先对同一 URL 发 Range 206；部分静态托管（实测 GitHub Pages）的浏览器缓存
        // 可能把该部分响应误用于后续无 Range 整包 fetch，导致 body 静默截断（HTTP 200 但仅 256 B）。
        // 整包静态加载强制 no-store 绕开缓存，保证拿到完整资产；流式主路径走 Range/Worker 不受影响。
        const response = await fetch(assetUrl, { cache: 'no-store' });

        if (!response.ok) throw new Error(`资产加载失败：${assetUrl}（HTTP ${response.status}）`);
        arrayBuffer = await response.arrayBuffer();
        fetchMs = performance.now() - tFetch;
    }

    onProgress?.('parse');
    const tParse = performance.now();
    const magic = arrayBuffer.byteLength >= 4 ? new DataView(arrayBuffer).getUint32(0, true) : 0;
    let parsed: VgmParsed;
    let decoded: DecodedPages;
    let parseMs: number;

    if (magic === VGC1_MAGIC)
    {
        // VGC1 压缩分片容器（#1060）：解析容器索引/元数据 + VGS1 页解码，还原与 `.vgm` 同结构表
        const vgc = parseVgc(arrayBuffer);

        parsed = vgc.parsed;
        parseMs = performance.now() - tParse;
        onProgress?.('decode');
        decoded = decodeAllVgcPages(vgc, arrayBuffer);
    }
    else
    {
        parsed = parseVgm(arrayBuffer);
        parseMs = performance.now() - tParse;
        onProgress?.('decode');
        decoded = decodeAllVmz8Pages(parsed, arrayBuffer);
    }

    onProgress?.('unpack');
    const geometry = buildGeometryBuffers(parsed, decoded.payloads);

    onProgress?.('baseline');
    const baseline = buildStaticBaseline(parsed, geometry);

    onProgress?.('hash');
    const tHash = performance.now();
    const sha256 = await sha256Hex(arrayBuffer);
    const hashMs = performance.now() - tHash;

    const bucketLayout = computeCpuBucketLayout(parsed.clusters.triCount);

    const stats: VirtualMeshLoadStats = {
        assetUrl,
        assetBytes: arrayBuffer.byteLength,
        assetSha256: sha256,
        fetchMs,
        parseMs,
        decodeMs: decoded.decodeMs,
        unpackMs: geometry.unpackMs,
        baselineMs: baseline.buildMs,
        hashMs,
        sourceTriangles: parsed.header.sourceTriangleCount,
        sourceVertices: parsed.header.sourceVertexCount,
        dagTriangles: parsed.header.totalDagTriangles,
        pageSizeBytes: parsed.header.maxPageBytes,
        totalClusters: parsed.header.totalClusters,
        totalPages: parsed.header.totalPages,
        totalGroups: parsed.header.totalGroups,
        maxLodLevel: parsed.header.maxLodLevel,
        totalVertices: geometry.stats.totalVertices,
        totalTriangles: geometry.stats.totalTriangles,
        totalIndexWords: geometry.stats.totalIndexWords,
        totalDecodedBytes: decoded.totalDecodedBytes,
        aabbMin: parsed.header.aabbMin,
        aabbMax: parsed.header.aabbMax,
        decodedAabbMin: geometry.stats.decodedAabbMin,
        decodedAabbMax: geometry.stats.decodedAabbMax,
        bucketBases: bucketLayout.bases,
        bucketCaps: bucketLayout.caps,
        baselineVertexCount: baseline.vertexCount,
        baselineTriangleCount: baseline.triangleCount,
    };

    return { parsed, geometry, baseline, stats };
}

// ---------------------------------------------------------------------------
// pass 贡献者注册与运行时登记（lazy-init，import 期零副作用）
// ---------------------------------------------------------------------------

interface RuntimeInternal extends VirtualMeshRuntime
{
    buildCullPass(context: ViewRenderContext): readonly ComputePass[];
    buildShadePass(context: ViewRenderContext): readonly RenderPass[];
}

let _runtimes: WeakMap<View, RuntimeInternal> | null = null;
let _passesRegistered = false;

function getRuntimes(): WeakMap<View, RuntimeInternal>
{
    if (!_runtimes) _runtimes = new WeakMap();

    return _runtimes;
}

function ensurePassContributors(): void
{
    if (_passesRegistered) return;
    _passesRegistered = true;

    registerViewPassContributor({
        name: 'VirtualMeshCull',
        stage: 'beforeMain',
        build(view, context)
        {
            const runtime = getRuntimes().get(view);

            return runtime ? runtime.buildCullPass(context) : [];
        },
    });
    registerViewPassContributor({
        name: 'VirtualMeshShade',
        stage: 'afterMain',
        build(view, context)
        {
            const runtime = getRuntimes().get(view);

            return runtime ? runtime.buildShadePass(context) : [];
        },
    });
}

/**
 * 构建虚拟几何运行时：加载/解码/上传数据对象、创建 pass 数据、注册
 * `VirtualMeshCull` / `VirtualMeshShade` 贡献者并把运行时登记到 view。
 *
 * 注意：必须在首次 `webgpu.submit(viewLogic.submit)` 之前调用；`View.passes` 需显式声明
 * `['VirtualMeshCull', 'main', 'VirtualMeshShade']`（示例页已声明）。
 */
export async function createVirtualMeshRuntime(options: CreateVirtualMeshRuntimeOptions): Promise<VirtualMeshRuntime>
{
    const { webgpu, view, data, onProgress } = options;
    const enableTimestamp = options.enableTimestamp ?? false;
    const buildBaselineOption = options.buildBaseline ?? true;
    const device = webgpu.device;

    if (!device) throw new Error('WebGPU 设备未初始化');

    registerVirtualMeshBaselineGeometry();

    const streamingRequested: VirtualMeshStreamingOptions | null = options.streaming === true
        ? {}
        : (options.streaming ? options.streaming : null);
    const streamingStartedAt = performance.now();
    let streamingSetup: StreamingSetupResult | null = null;
    let streamingAttempted = false;
    let streamingFallbackReason: string | null = null;
    let streamingFallbackFullBody: Uint8Array | undefined;
    let streamingFallbackFullBodyUsed = false;
    let streamingStaticLoadMs = 0;
    let streamingAssetKind: VirtualMeshStreamingStats['assetKind'] = 'none';
    let parsed!: VgmParsed;
    let geometry!: VmGeometryBuffers;
    let baseline!: BaselineBuildResult;
    let loadStats!: VirtualMeshLoadStats;

    // 流式页面驻留/淘汰变化时递增响应式 tick，使 computed 失效 → 下一次 submit 重编码（静态收敛后不变 → 仍可跳过提交）
    const streamingTickRaw = { tick: 0 };
    const r_streamingTick = reactive(streamingTickRaw);
    const bumpStreamingTick = (): void =>
    {
        r_streamingTick.tick = streamingTickRaw.tick + 1;
    };
    // cull uniform 快照引用（供水面 CPU 兜底需求回调读取；在 ensureUniforms 里更新）
    const cullParamsRef: { current: VmCullParams | null } = { current: null };

    if (streamingRequested)
    {
        streamingAttempted = true;
        onProgress?.('streaming-probe');
        try
        {
            const opened = await openVgcStreamingAsset({
                url: data.assetUrl,
                fetchImpl: streamingRequested.fetchImpl,
                rangeMode: streamingRequested.rangeMode,
                maxRetries: streamingRequested.maxRetries,
                retryDelayMs: streamingRequested.retryDelayMs,
                timeoutMs: streamingRequested.timeoutMs,
                sliceCacheBytes: streamingRequested.sliceCacheBytes,
                decodedCacheBytes: streamingRequested.decodedCacheBytes,
                workerCount: streamingRequested.workerCount,
                createWorker: streamingRequested.workerFactory,
                allowMainThreadFallback: streamingRequested.allowMainThreadDecodeFallback,
                onProgress,
                onRequest: streamingRequested.onRangeRequest,
            });

            if (opened.kind === 'streaming')
            {
                streamingSetup = await createStreamingSetup({
                    asset: opened.asset,
                    device,
                    webgpu,
                    options: streamingRequested,
                    onResidencyChange: bumpStreamingTick,
                    getCullParams: () => cullParamsRef.current,
                    onProgress,
                    startedAt: streamingStartedAt,
                });
                parsed = streamingSetup.parsed;
                geometry = streamingSetup.geometry;
                baseline = streamingSetup.baseline;
                loadStats = streamingSetup.loadStats;
                streamingAssetKind = 'vgc-streaming';
            }
            else
            {
                streamingFallbackReason = opened.reason === 'asset-not-vgc'
                    ? 'asset-not-vgc（非 VGC1 资产，回退整包静态加载）'
                    : 'range-unsupported（服务端不支持 Range/返回 200 整包，回退整包静态加载）';
                streamingFallbackFullBody = opened.fullBody;
                streamingAssetKind = opened.reason === 'asset-not-vgc' ? 'static-vgm' : 'static-vgc';
                if (streamingRequested.fallbackToStatic === false)
                {
                    throw new Error(`流式加载不可用：${streamingFallbackReason}`);
                }
            }
        }
        catch (err)
        {
            if (streamingRequested.fallbackToStatic === false)
            {
                streamingSetup?.dispose();
                throw err;
            }
            streamingFallbackReason = `streaming-error: ${err instanceof Error ? err.message : String(err)}`;
            streamingSetup = null;
            onProgress?.('streaming-fallback');
        }
    }

    if (!streamingSetup)
    {
        const staticStart = performance.now();
        const fallbackBytes = streamingFallbackFullBody;
        const fetchAsset: VirtualMeshAssetFetcher | undefined = fallbackBytes
            ? async () =>
            {
                streamingFallbackFullBodyUsed = true;
                const copy = new Uint8Array(fallbackBytes.byteLength);

                copy.set(fallbackBytes);

                return { arrayBuffer: copy.buffer as ArrayBuffer, fetchMs: 0 };
            }
            : options.fetchAsset;
        const loaded = await loadVirtualMeshAsset(data.assetUrl, onProgress, fetchAsset);

        parsed = loaded.parsed;
        geometry = loaded.geometry;
        baseline = loaded.baseline;
        loadStats = loaded.stats;
        streamingStaticLoadMs = performance.now() - staticStart;
        if (streamingAssetKind === 'none' && streamingAttempted)
        {
            streamingAssetKind = data.assetUrl.toLowerCase().endsWith('.vgc') ? 'static-vgc' : 'static-vgm';
        }
        else if (streamingAssetKind === 'none')
        {
            streamingAssetKind = data.assetUrl.toLowerCase().endsWith('.vgc') ? 'static-vgc' : 'static-vgm';
        }
    }
    const withBaseline = buildBaselineOption && streamingSetup === null;

    const canvasElement = typeof view.canvas === 'string'
        ? document.getElementById(view.canvas) as HTMLCanvasElement
        : view.canvas;
    // 与 View 的 CanvasContext.canvasId（resolveCanvas 返回 HTMLCanvasElement 元素对象）保持同一 key：
    // WGPUCanvasTexture/WGPUCanvasContext 按 [device, canvasId] 缓存，两侧同 key 才会复用同一个
    // 画布上下文/纹理实例，避免同一帧内对同一 GPUCanvasContext 二次 configure 使纹理失效。
    const canvasIdForContext: string | HTMLCanvasElement = canvasElement;

    // ---- 运行时数据对象（纯 typed array + @feng3d/webgpu 数据对象；不建第二套设备/缓存） ----
    const shaders = getVirtualMeshShaders();
    const totalClusters = parsed.header.totalClusters;
    const bucketLayout = computeCpuBucketLayout(parsed.clusters.triCount);

    const selectedU32 = new Uint32Array(totalClusters);
    const countersU32 = new Uint32Array(COUNTER.COUNTER_COUNT);
    const indirectU32 = new Uint32Array(20);
    const statsU32 = new Uint32Array(64);
    const indirectBuffer = Buffer.getBuffer(indirectU32.buffer);
    const { clusterU32, vertexPos, vertexNormal, indices } = geometry;

    const indicesBuffer = new Uint16Array(BUCKET_MAX_INDICES[3]);

    for (let i = 0; i < indicesBuffer.length; i++) indicesBuffer[i] = i;

    // ---- 响应式场景数据代理（只读依赖来源；外部经 reactive(data) 写入） ----
    const r_scene = reactive(data) as unknown as {
        assetUrl: string;
        errorThresholdPx: number;
        modelScale: number;
        debugMode: VirtualMeshDebugMode;
        mode: 'virtual' | 'static';
        frustumCulling: boolean;
        backfaceCulling: boolean;
        revision: number;
    };

    // ---- 画布 / 深度附件（缓存数据对象，避免每帧重建资源） ----
    const canvasContext: CanvasContext = { canvasId: canvasIdForContext };
    const canvasTexture: CanvasTexture = { context: canvasContext };
    const canvasView: TextureView = { texture: canvasTexture };
    const depthSize: [number, number] = [1, 1];
    const depthTexture: Texture = {
        descriptor: {
            label: 'VirtualMeshDepth',
            size: depthSize,
            format: 'depth32float',
        },
    };
    const depthView: TextureView = { texture: depthTexture };

    // ---- 状态闭包 ----
    let lastCullParams: VmCullParams | null = null;
    let renderedFrames = 0;
    let uploadSubmitMs = 0;
    let cullUniformsComputed: Computed<Record<string, unknown>> | null = null;
    let renderUniformsComputed: Computed<Record<string, unknown>> | null = null;
    let cullPasses: readonly ComputePass[] = [];
    let shadePasses: readonly RenderPass[] = [];
    const timestampQuery: TimestampQuery = {};
    let lastTimestampResult: { elapsedNs: number } | undefined;
    let lastGpuMs: number | undefined;
    let gpuTimeSamples = 0;

    function pollTimestamp(): void
    {
        const result = timestampQuery.result;

        if (!result || result === lastTimestampResult) return;
        lastTimestampResult = result;
        lastGpuMs = Number(result.elapsedNs) * 1e-6;
        gpuTimeSamples++;
    }

    const frustumPlaneScratch = new Float32Array(24);
    const bucketBaseU32 = new Uint32Array(bucketLayout.bases);
    const bucketCapsU32 = new Uint32Array(bucketLayout.caps);

    function ensureUniforms(context: ViewRenderContext): void
    {
        if (cullUniformsComputed) return;
        const camera = context.camera;
        const viewport = context.viewport;

        // cull uniform（240 B）：相机/视口/阈值/缩放/剔除开关变化时重算（按需上传）
        cullUniformsComputed = computed(() =>
        {
            const vp = viewport.value;
            const cam = readCameraState(camera, vp);

            extractFrustumPlanes(cam.viewProj.elements, frustumPlaneScratch);
            const planes: Float32Array[] = [];

            for (let i = 0; i < 6; i++)
            {
                planes.push(new Float32Array(frustumPlaneScratch.subarray(i * 4, i * 4 + 4)));
            }

            const errorThresholdPx = r_scene.errorThresholdPx;
            const modelScale = r_scene.modelScale;
            const frustumEnabled = r_scene.frustumCulling;
            const backfaceEnabled = r_scene.backfaceCulling;
            // 基准/调试可写 revision 强制按需呈现重新提交（不改变相机/阈值）；写入 params0.z（shader 不使用该分量）
            const revision = r_scene.revision;

            // 流式页驻留/淘汰变化时 tick 递增 → 重新提交（静态收敛后 tick 不变，仍可跳过提交）
            void r_streamingTick.tick;

            lastCullParams = {
                viewProj: cam.viewProj.elements,
                camPos: cam.camPos,
                projScale: cam.projScale,
                errorThresholdPx,
                modelScale,
                frustumEnabled,
                backfaceEnabled,
            };
            cullParamsRef.current = lastCullParams;

            return {
                viewProj: cam.viewProj,
                frustumPlanes: planes,
                camPosAndProjScale: new Float32Array([cam.camPos[0], cam.camPos[1], cam.camPos[2], cam.projScale]),
                params0: new Float32Array([errorThresholdPx, modelScale, revision, 0]),
                bucketBase: bucketBaseU32,
                bucketCaps: bucketCapsU32,
                flags: new Uint32Array([frustumEnabled ? 1 : 0, backfaceEnabled ? 1 : 0, totalClusters, 0]),
            };
        });

        // render uniform（128 B）：相机 / 调试模式 / 缩放
        renderUniformsComputed = computed(() =>
        {
            const vp = viewport.value;
            const cam = readCameraState(camera, vp);
            const debugModeNumber = debugModeToNumber(r_scene.debugMode);
            const modelScale = r_scene.modelScale;
            // 建立 revision 依赖（同上：变更 revision 可强制重渲染）
            void r_scene.revision;
            // 流式页驻留/淘汰变化时重绘
            void r_streamingTick.tick;

            return {
                viewProj: cam.viewProj,
                camPos: new Float32Array([cam.camPos[0], cam.camPos[1], cam.camPos[2], vp[1]]),
                params: new Float32Array([debugModeNumber, modelScale, 0, 0]),
                lightDir: new Float32Array([VIRTUAL_MESH_LIGHT_DIR[0], VIRTUAL_MESH_LIGHT_DIR[1], VIRTUAL_MESH_LIGHT_DIR[2], 0]),
                bucketBase: bucketBaseU32,
            };
        });

        // ---- 绑定资源（raw 对象；bindingResources 不整体传 reactive 代理，#1054 注意点） ----
        const cullBindings = {
            vmCullUniforms: { value: cullUniformsComputed },
            clusters: { bufferView: clusterU32 },
            selectedClusters: { bufferView: selectedU32 },
            counters: { bufferView: countersU32 },
        } as unknown as BindingResources;

        const resetBindings = {
            counters: { bufferView: countersU32 },
        } as unknown as BindingResources;

        const finalizeBindings = {
            counters: { bufferView: countersU32 },
            indirect: { bufferView: indirectU32 },
            stats: { bufferView: statsU32 },
        } as unknown as BindingResources;

        const resetObject: ComputeObject = {
            pipeline: { compute: { code: shaders.reset } },
            bindingResources: resetBindings,
            workgroups: { workgroupCountX: 1 },
        };
        const cullObject: ComputeObject = {
            pipeline: { compute: { code: shaders.cull } },
            bindingResources: cullBindings,
            workgroups: { workgroupCountX: Math.ceil(totalClusters / 64) },
        };
        const finalizeObject: ComputeObject = {
            pipeline: { compute: { code: shaders.finalize } },
            bindingResources: finalizeBindings,
            workgroups: { workgroupCountX: 1 },
        };

        const resetObjects: ComputeObject[] = [resetObject];
        const cullPass: ComputePass = { __type__: 'ComputePass', computeObjects: [cullObject] };
        const finalizePass: ComputePass = { __type__: 'ComputePass', computeObjects: [finalizeObject] };
        let feedbackPass: ComputePass | null = null;

        // 流式模式：reset 阶段额外清零 feedback ring/计数；finalize 后追加 feedback compute pass
        if (streamingSetup && streamingSetup.feedbackPassEnabled && streamingSetup.feedbackShaders)
        {
            const feedbackSetup = streamingSetup;
            const feedbackUniformsComputed = computed(() => ({
                bucketBase: feedbackSetup.bucketBaseU32,
                params: new Uint32Array([totalClusters, feedbackSetup.ringSize, 0, 0]),
            }));
            const feedbackClearBindings = {
                feedbackRing: { bufferView: feedbackSetup.feedbackRingU32 },
                feedbackCount: { bufferView: feedbackSetup.feedbackCountU32 },
            } as unknown as BindingResources;
            const feedbackClearObject: ComputeObject = {
                pipeline: { compute: { code: feedbackSetup.feedbackShaders!.clear } },
                bindingResources: feedbackClearBindings,
                workgroups: { workgroupCountX: Math.ceil((feedbackSetup.ringSize + 1) / 64) },
            };

            resetObjects.push(feedbackClearObject);
            const feedbackBindings = {
                feedbackSelected: { bufferView: selectedU32 },
                feedbackClusterPage: { bufferView: feedbackSetup.clusterPageU32 },
                feedbackCounters: { bufferView: countersU32 },
                feedbackRing: { bufferView: feedbackSetup.feedbackRingU32 },
                feedbackCount: { bufferView: feedbackSetup.feedbackCountU32 },
                vmFeedbackUniforms: { value: feedbackUniformsComputed },
            } as unknown as BindingResources;
            const feedbackObject: ComputeObject = {
                pipeline: { compute: { code: feedbackSetup.feedbackShaders!.feedback } },
                bindingResources: feedbackBindings,
                workgroups: { workgroupCountX: Math.ceil(totalClusters / 64) },
            };

            feedbackPass = { __type__: 'ComputePass', computeObjects: [feedbackObject] };
        }
        const resetPass: ComputePass = { __type__: 'ComputePass', computeObjects: resetObjects };

        cullPasses = feedbackPass ? [resetPass, cullPass, finalizePass, feedbackPass] : [resetPass, cullPass, finalizePass];

        // ---- 渲染（VirtualMeshShade）：单 RenderPass 内 4 桶 drawIndexedIndirect ----
        const shadeBindings = {
            vmRenderUniforms: { value: renderUniformsComputed },
            clusters: { bufferView: clusterU32 },
            selectedClusters: { bufferView: selectedU32 },
            vertexPos: { bufferView: vertexPos },
            vertexNormal: { bufferView: vertexNormal },
            indices: { bufferView: indices },
        } as unknown as BindingResources;

        const pipeline = {
            label: 'VirtualMeshShade',
            vertex: { code: shaders.shade.vertex },
            fragment: { code: shaders.shade.fragment },
            primitive: { topology: 'triangle-list' as const, cullFace: 'back' as const, frontFace: 'ccw' as const },
            depthStencil: { depthWriteEnabled: true, depthCompare: 'less' as const },
        };

        const renderObjects: RenderObject[] = [];

        for (let b = 0; b < 4; b++)
        {
            const draw: DrawIndexedIndirect = {
                __type__: 'DrawIndexedIndirect',
                buffer: indirectBuffer,
                offset: b * 20,
            };

            renderObjects.push({
                pipeline,
                indices: indicesBuffer,
                draw,
                bindingResources: shadeBindings,
            });
        }

        const descriptor: RenderPassDescriptor = {
            label: 'VirtualMeshShade',
            colorAttachments: [{
                view: canvasView,
                clearValue: [VIRTUAL_MESH_BACKGROUND[0], VIRTUAL_MESH_BACKGROUND[1], VIRTUAL_MESH_BACKGROUND[2], VIRTUAL_MESH_BACKGROUND[3]],
                loadOp: 'clear',
                storeOp: 'store',
            }],
            depthStencilAttachment: {
                view: depthView,
                depthClearValue: 1,
                depthLoadOp: 'clear',
                depthStoreOp: 'store',
            },
            ...(enableTimestamp ? { timestampQuery } : {}),
        };
        const shadePass: RenderPass = {
            __type__: 'RenderPass',
            descriptor,
            renderPassObjects: renderObjects,
        };

        shadePasses = [shadePass];
    }

    function buildCullPass(context: ViewRenderContext): readonly ComputePass[]
    {
        if (r_scene.mode !== 'virtual') return [];
        ensureUniforms(context);
        // 读取 computed 建立响应式依赖（相机/视口/阈值/缩放变化 → submit computed 失效 → 版本变化重提交）
        void cullUniformsComputed!.value;
        renderedFrames++;
        // 流式模式：每提交帧推进 feedback 回读/页驻留闭环（异步，不阻塞帧）
        streamingSetup?.controller.onFrameRendered();

        return cullPasses;
    }

    function buildShadePass(context: ViewRenderContext): readonly RenderPass[]
    {
        if (r_scene.mode !== 'virtual') return [];
        ensureUniforms(context);
        void renderUniformsComputed!.value;

        const vp = context.viewport.value;
        const w = Math.max(1, Math.floor(vp[0]));
        const h = Math.max(1, Math.floor(vp[1]));

        if (depthSize[0] !== w || depthSize[1] !== h)
        {
            // 与 View.depthTextureComputed 同一模式：按视口尺寸更新深度目标尺寸（WGPUTexture 按 descriptor 缓存/重建）
            const r_size = reactive(depthSize) as [number, number];

            r_size[0] = w;
            r_size[1] = h;
        }

        return shadePasses;
    }

    const baselineGeometry = withBaseline
        ? createBaselineGeometry(baseline, parsed.header.aabbMin, parsed.header.aabbMax)
        : createBaselineGeometry({
            positions: new Float32Array(), normals: new Float32Array(), colors: new Float32Array(), indices: new Uint32Array(),
            vertexCount: 0, triangleCount: 0, buildMs: 0,
        }, parsed.header.aabbMin, parsed.header.aabbMax);

    async function readGpuStats(): Promise<VirtualMeshGpuStats>
    {
        await device.queue.onSubmittedWorkDone();
        const copied = await webgpu.readBuffer(statsU32);
        const words = new Uint32Array(copied);
        const bucketCounts: [number, number, number, number] = [words[0], words[1], words[2], words[3]];
        const lodHistogram: number[] = [];

        for (let i = 0; i < 16; i++) lodHistogram.push(words[COUNTER.LOD_HIST_BASE + i]);

        const indirectArgs: number[] = [];

        for (let i = 0; i < 20; i++) indirectArgs.push(words[32 + i]);
        const selectedSum = bucketCounts[0] + bucketCounts[1] + bucketCounts[2] + bucketCounts[3];

        return {
            bucketCounts,
            selectedClusters: words[COUNTER.VISIBLE_CLUSTERS],
            selectedClustersSum: selectedSum,
            visibleTriangles: words[COUNTER.VISIBLE_TRIANGLES],
            frustumCulled: words[COUNTER.FRUSTUM_CULLED],
            backfaceCulled: words[COUNTER.BACKFACE_CULLED],
            parentGateCulled: words[COUNTER.PARENT_GATE_CULLED],
            ownFinerCulled: words[COUNTER.OWN_FINER_CULLED],
            lodHistogram,
            indirectArgs,
            cullRate: totalClusters > 0 ? 1 - selectedSum / totalClusters : 0,
        };
    }

    async function readSelectedClusters(): Promise<Uint32Array>
    {
        await device.queue.onSubmittedWorkDone();
        const copied = await webgpu.readBuffer(selectedU32);

        return new Uint32Array(copied);
    }

    function computeCpuReference(): VmCpuCullResult | null
    {
        if (!lastCullParams) return null;

        return cullReference(parsed.clusters, lastCullParams);
    }

    async function verifyCpuReference(): Promise<VirtualMeshCpuVerification>
    {
        const cpu = computeCpuReference();

        if (!cpu) throw new Error('尚无 cull uniform 快照（请先渲染至少一帧）');
        const gpu = await readGpuStats();
        const selected = await readSelectedClusters();
        const verification = verifySelection(gpu.bucketCounts, selected, bucketLayout.bases, parsed.clusters, cpu);
        const gpuIndirectBucketCounts = [gpu.indirectArgs[1], gpu.indirectArgs[6], gpu.indirectArgs[11], gpu.indirectArgs[16]];

        return {
            ...verification,
            cpu: {
                bucketCounts: cpu.bucketCounts,
                selectedClusters: cpu.selectedClusters,
                visibleTriangles: cpu.visibleTriangles,
                frustumCulled: cpu.frustumCulled,
                backfaceCulled: cpu.backfaceCulled,
                parentGateCulled: cpu.parentGateCulled,
                ownFinerCulled: cpu.ownFinerCulled,
                lodHistogram: cpu.lodHistogram,
            },
            gpu,
            gpuIndirectBucketCounts,
        };
    }

    function getMemoryStats(): VirtualMeshMemoryStats
    {
        const gpuStats = getGPUDeviceStats(device);
        const baselineBytes = baselineGeometry.positions.byteLength + baselineGeometry.normals.byteLength
            + baselineGeometry.colors.byteLength + baselineGeometry.indices.byteLength;
        const geometryBytes = {
            vertexPos: vertexPos.byteLength,
            vertexNormal: vertexNormal.byteLength,
            indices: indices.byteLength,
            clusters: clusterU32.byteLength,
            selectedClusters: selectedU32.byteLength,
            countersIndirectStats: countersU32.byteLength + indirectU32.byteLength + statsU32.byteLength,
            total: vertexPos.byteLength + vertexNormal.byteLength + indices.byteLength + clusterU32.byteLength
                + selectedU32.byteLength + countersU32.byteLength + indirectU32.byteLength + statsU32.byteLength,
        };

        const streamingPoolStats = streamingSetup ? streamingSetup.pool.stats() : null;

        return {
            geometryBytes,
            baselineBytes,
            pagePoolCapacityBytes: streamingSetup ? streamingSetup.pool.budgetBytes : loadStats.totalPages * loadStats.pageSizeBytes,
            pagePoolDecodedBytes: streamingSetup ? (streamingPoolStats?.uploadBytes ?? 0) : loadStats.totalDecodedBytes,
            assetBytes: loadStats.assetBytes,
            bytesPerSourceTriangle: loadStats.sourceTriangles > 0 ? loadStats.assetBytes / loadStats.sourceTriangles : 0,
            textureMemory: gpuStats.textureMemory,
            textureCount: gpuStats.texture.count,
            deviceBufferMemory: gpuStats.bufferMemory,
            deviceTotalMemory: gpuStats.totalMemory,
            bufferCount: gpuStats.buffer.count,
            ...(streamingSetup ? { streaming: streamingSetup.memory } : {}),
        };
    }

    function getStreamingStats(): VirtualMeshStreamingStats
    {
        if (streamingSetup)
        {
            const activeStats = streamingSetup.getStats();

            return {
                ...activeStats,
                fallback: {
                    attempted: streamingAttempted,
                    reason: streamingFallbackReason,
                    fullBodyUsed: streamingFallbackFullBodyUsed,
                    staticLoadMs: streamingStaticLoadMs,
                },
            };
        }

        return {
            active: false,
            fallback: {
                attempted: streamingAttempted,
                reason: streamingFallbackReason,
                fullBodyUsed: streamingFallbackFullBodyUsed,
                staticLoadMs: streamingStaticLoadMs,
            },
            assetUrl: loadStats.assetUrl,
            assetKind: streamingAssetKind,
            budgetMB: streamingRequested?.memoryBudgetMB ?? 0,
            totalPages: loadStats.totalPages,
            totalAssetBytes: loadStats.assetBytes,
            workerMode: 'none',
            workerCount: 0,
            bootstrapMs: 0,
            bootstrapBytes: 0,
            bootstrapRangeRequests: 0,
            rangeRequestsTotal: 0,
            rangeBytesFetched: 0,
            decodedPagesTotal: loadStats.totalPages,
            feedbackRingSize: 0,
            feedbackPassEnabled: false,
            feedbackReadbackMs: 0,
            feedbackReadbackCount: 0,
            unpackMsTotal: loadStats.unpackMs,
            unpackBytesTotal: 0,
            arenaUploadBytes: 0,
            clusterGeomUpdates: 0,
            evictionsGeomUpdates: 0,
            unpackMismatchCount: 0,
            firstFeedbackMs: 0,
            firstPageInstallMs: 0,
            firstConvergedMs: 0,
            startedAt: streamingStartedAt,
            elapsedMs: performance.now() - streamingStartedAt,
            pool: null,
            controller: null,
            asset: null,
            integrity: null,
            memory: null,
        };
    }

    const runtime: RuntimeInternal = {
        scene: data,
        loadStats,
        baseline: baselineGeometry,
        streaming: streamingSetup ? streamingSetup.handle : null,
        getStreamingStats,
        dispose: () =>
        {
            if (streamingSetup)
            {
                streamingSetup.dispose();
                streamingSetup = null;
            }
        },
        get uploadSubmitMs() { return uploadSubmitMs; },
        set uploadSubmitMs(value: number) { uploadSubmitMs = value; },
        getGpuTimeMs: () =>
        {
            pollTimestamp();

            return lastGpuMs;
        },
        getGpuTimeSamples: () =>
        {
            pollTimestamp();

            return gpuTimeSamples;
        },
        readGpuStats,
        readSelectedClusters,
        computeCpuReference,
        verifyCpuReference,
        getMemoryStats,
        getUniformSnapshot: () => lastCullParams,
        getRenderedFrames: () => renderedFrames,
        buildCullPass,
        buildShadePass,
    };

    ensurePassContributors();
    getRuntimes().set(view, runtime);

    return runtime;
}


