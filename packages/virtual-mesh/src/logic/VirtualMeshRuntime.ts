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
    type PassEncoder,
    type RenderObject,
    type RenderPass,
    type RenderPipeline,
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
import { COUNTER, getVirtualMeshShaders, VM_STUDIO_PBR_CONSTANTS } from '../shaders/tsl/index';
import { HIZ_HEADER_FLOATS } from '../shaders/tsl/hiz';
import { openVgcStreamingAsset, type VgcStreamingAsset } from '../streaming/streaming-loader';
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
import {
    buildHizPyramid,
    hizMipCount,
    hizMipSize,
    type HizCamera,
    type HizPyramid,
} from '../quality/hiz';
import {
    cullReferenceTwoPhase,
    maskClusterId,
    verifyTwoPhaseSelection,
    type OcclusionSelectionVerification,
    type VmTwoPhaseCullResult,
} from '../quality/occlusion-culling';
import {
    classifyVisibilityTiles,
    compareResolvedAttributes,
    resolveVisibilityReference,
    VIS_RESOLVED_FLOATS_PER_PIXEL,
    type VisResolvedComparison,
    type VisTileClassification,
} from '../quality/visibility';
import { assessMobileCompatibility, recommendQualityProfile, type MobileCompatReport, type MobileQualityProfile } from '../quality/mobile-compat';
import { buildShadowUniformValues, resolveShadowMapSize, VM_SHADOW_MAP_SIZE, type ShadowStatsSnapshot } from '../quality/shadow';
import { resolveInstanceTransformVec4 } from '../quality/scale-constants';
import {
    buildGtaoUniformValues,
    computeGtaoDepthPyramidSizes,
    computeGtaoHalfResolution,
    computeGtaoMemoryBytesForMode,
    parseGtaoMode,
    VM_GTAO_STRENGTH_MULTIPLIER,
    type VirtualMeshGtaoMode,
} from '../quality/gtao';
import {
    buildSharedShadowUniformValues,
    resolveSharedShadowSource,
    type ResolvedSharedShadowSource,
    type VirtualMeshSharedShadowSource,
} from '../quality/shared-shadow';
import { isFxaaAntiAliasing, isMsaaAntiAliasing, parseAntiAliasing, type VirtualMeshAntiAliasing } from '../quality/antialiasing';
import { computeModelDiagonalWorld, extractPerspectiveNearFar } from '../quality/ssao';
import {
    createProceduralEnvironmentCube,
    VM_ENV_CUBE_DEFAULT_SIZE,
    type ProceduralEnvironmentOptions,
} from '../quality/environment';
import {
    buildTriCullUniformValues,
    compareTriCullResults,
    computeClusterCullDispatchArgs,
    computePhaseBMemoryBytes,
    computePhaseCMemoryBytes,
    computeTriCullDispatchArgs,
    cullTrianglesReference,
    parseTriCullStats,
    TRI_CULL_DEFAULT_MIN_PIXELS,
    verifyIndirectDispatchArgs,
    type IndirectDispatchVerification,
    type TriCullStatsSnapshot,
} from '../quality/tri-cull';
import {
    buildPbrUniformValues,
    buildPostUniformValues,
    resolveVirtualMeshLighting,
    summarizePbrTextureBytes,
    type VirtualMeshLighting,
    type VirtualMeshPbrMaterial,
} from './VirtualMeshPbr';
import {
    acquireSharedVirtualMeshAsset,
    type SharedAssetLease,
    type VirtualMeshSharedAssetInfo,
} from './shared-asset-cache';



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

export interface VirtualMeshOcclusionStats
{
    /** 阶段一被 Hi-Z 遮挡写入候选列表的簇数 */
    readonly phase1Occluded: number;
    /** 阶段二复测仍被遮挡（最终遮挡剔除）的簇数 */
    readonly phase2Occluded: number;
    /** 阶段二补洞回选的簇数 */
    readonly phase2Rescued: number;
    /** 本帧阶段一是否应用了上一帧 Hi-Z */
    readonly hizApplied: boolean;
    /** 最终因遮挡剔除的簇数（= phase2Occluded，当阶段一未应用时为 0） */
    readonly occlusionCulled: number;
    /** 遮挡剔除关闭时（或首帧）为 false */
    readonly enabled: boolean;
}

export interface VirtualMeshOverdrawStats
{
    /** Visibility pass 片元调用次数（fragment shader invocations，含被遮挡但通过 early-z 的片元） */
    readonly fragmentInvocations: number;
    /** 视口像素总数 */
    readonly pixels: number;
    /** 视口内非空（有几何）像素数（来自 tile 分类汇总） */
    readonly coveredPixels: number;
    /** fragmentInvocations / pixels */
    readonly overdrawRatio: number;
    /** fragmentInvocations / coveredPixels */
    readonly overdrawOfCovered: number;
}

export interface VirtualMeshVisibilityStats
{
    readonly enabled: boolean;
    readonly tilesX: number;
    readonly tilesY: number;
    readonly paddedWidth: number;
    readonly paddedHeight: number;
    readonly emptyTiles: number;
    readonly partialTiles: number;
    readonly fullTiles: number;
    readonly boundaryTiles: number;
    readonly nonEmptyTiles: number;
    readonly coveredPixels: number;
    readonly emptyPixels: number;
}

/** 阴影贴图运行时统计（#1061 Phase B） */
export type VirtualMeshShadowStats = ShadowStatsSnapshot;

/** 逐三角形剔除统计（#1061 Phase B；GPU 回读 triStats） */
export type VirtualMeshTriCullStats = TriCullStatsSnapshot;

/** 逐三角形剔除 GPU vs CPU 参考校验结果 */
export interface VirtualMeshTriCullVerification
{
    readonly pass: boolean;
    readonly countsMatch: boolean;
    readonly recordsMatch: boolean;
    readonly missingCount: number;
    readonly extraCount: number;
    readonly gpu: VirtualMeshTriCullStats;
    readonly cpu: {
        readonly inputTriangles: number;
        readonly visibleTriangles: number;
        readonly culledBackface: number;
        readonly culledDegenerate: number;
        readonly culledSmall: number;
        readonly keptNearClip: number;
    };
    readonly params: {
        readonly minPixels: number;
        readonly backfaceEnabled: boolean;
        readonly modelScale: number;
        readonly width: number;
        readonly height: number;
    };
    /** #1061 Phase C：逐三角形 cull 的 GPU 写出 DispatchIndirect 参数与 CPU 期望校验 */
    readonly indirectDispatch?: IndirectDispatchVerification;
}

/** #1061 Phase C：GPU 写出的 DispatchIndirect 参数校验（簇 cull + 逐三角形 cull） */
export interface VirtualMeshIndirectDispatchStats
{
    readonly cullDispatch: IndirectDispatchVerification;
    readonly triDispatch: IndirectDispatchVerification | null;
}

/** #1061 Phase C：画质特性状态快照（HUD/自动化验收用） */
export interface VirtualMeshPhaseCState
{
    /** VM Studio PBR 公平对比模式（开启时下方 PBR 高级画质字段均为关闭） */
    readonly studioPbr?: boolean;
    readonly antiAliasing: VirtualMeshAntiAliasing;
    readonly fxaa: boolean;
    readonly msaa: { readonly enabled: boolean; readonly sampleCount: number };
    readonly ibl: boolean;
    readonly environmentCube: { readonly external: boolean; readonly faceSize: number };
    readonly ssao: { readonly enabled: boolean; readonly intensity: number; readonly radiusWorld: number };
    /** 核心冲刺 A：GTAO 状态（`ssao` 开关升级为 GTAO；关闭即回 Phase B/C 基线） */
    readonly gtao: {
        readonly enabled: boolean;
        readonly mode: 'gtao';
        /** 核心冲刺 C：当前 GTAO 技术路径（`2mip` = 2-Mip 线性深度 + LDS 双边去噪；`legacy` = 回退） */
        readonly technique: VirtualMeshGtaoMode;
        readonly radiusWorld: number;
        readonly strength: number;
    };
    readonly sharedShadow: {
        readonly active: boolean;
        readonly mode: 'self' | 'shared' | 'off';
        readonly mapSize: readonly [number, number] | null;
        readonly writeIntoSharedMap: boolean;
    };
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
    /** Hi-Z 两阶段遮挡剔除统计（#1061 Phase A） */
    readonly occlusion: VirtualMeshOcclusionStats;
    /** Visibility Buffer pass 过绘统计 */
    readonly overdraw: VirtualMeshOverdrawStats;
    /** 8×8 tile 分类汇总（visibilityBuffer 未启用时为 null） */
    readonly visibility: VirtualMeshVisibilityStats | null;
    /** Hi-Z 金字塔尺寸/级数（未启用时 null） */
    readonly hiz: { readonly width: number; readonly height: number; readonly mipCount: number } | null;
    /** #1061 Phase B：阴影贴图状态（未启用时 enabled=false） */
    readonly shadow: VirtualMeshShadowStats;
    /** #1061 Phase B：逐三角形剔除统计（未启用时 null） */
    readonly triCull: VirtualMeshTriCullStats | null;
    /** #1061 Phase C：间接分发（dispatchWorkgroupsIndirect）GPU 参数校验 */
    readonly indirectDispatch?: VirtualMeshIndirectDispatchStats;
    /** #1061 Phase B：PBR/HDR 后处理状态（`studioPbr` = VM Studio PBR 公平对比模式） */
    readonly material: {
        readonly pbr: boolean;
        readonly studioPbr?: boolean;
        readonly postProcess: boolean;
        readonly exposure: number;
        readonly toneMap: 'aces' | 'reinhard' | 'linear';
        readonly hdrTarget: boolean;
    };
}

export interface VirtualMeshOcclusionVerification extends OcclusionSelectionVerification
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
    readonly phase1: {
        readonly gpuOccluded: number;
        readonly cpuOccluded: number;
        readonly gpuTested: boolean;
    };
    readonly phase2: {
        readonly gpuOccluded: number;
        readonly cpuOccluded: number;
        readonly gpuRescued: number;
        readonly cpuRescued: number;
    };
    /** 阶段一使用上一帧相机/Hi-Z；阶段二使用当前帧相机/Hi-Z（校验时从 GPU 回读） */
    readonly hizMipCount: number;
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
    /** 遮挡剔除开启时的两阶段校验明细（关闭时 undefined，保持 M1 口径） */
    readonly occlusion?: VirtualMeshOcclusionVerification;
}

export interface VirtualMeshVisibilityVerification
{
    readonly pass: boolean;
    readonly width: number;
    readonly height: number;
    readonly paddedWidth: number;
    readonly paddedHeight: number;
    readonly tilesX: number;
    readonly tilesY: number;
    /** GPU tileWords 与 CPU 对 GPU 回读 visBuffer 的 8×8 tile 分类逐字一致 */
    readonly classificationMatch: boolean;
    readonly tileWordMismatches: number;
    readonly coveredPixels: number;
    readonly nonEmptyTiles: number;
    readonly emptyTiles: number;
    readonly boundaryTiles: number;
    readonly resolved: VisResolvedComparison;
    readonly gpuTileSummary: VirtualMeshVisibilityStats | null;
}

export interface VirtualMeshHizConsistencyVerification
{
    readonly pass: boolean;
    readonly prevHiz: { readonly maxDepth: number; readonly levels: number; readonly width: number; readonly height: number };
    readonly curHiz: { readonly maxDepth: number; readonly levels: number; readonly width: number; readonly height: number };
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
    /** #1061 Phase A 画质资源显存分项（Hi-Z 双金字塔 + Visibility Buffer/深度 + tile/resolved 缓冲） */
    readonly qualityBytes?: {
        readonly hizPyramids: number;
        readonly visibilityTextures: number;
        readonly visibilityBuffers: number;
        /** #1061 Phase B：阴影贴图（默认 2048² depth32float 启用时 16 MiB；回退 1024² 4 MiB） */
        readonly shadowMap?: number;
        /** 核心冲刺 A：GTAO 两张半分辨率 rgba8unorm 目标（AO + 双边去噪；启用时 ~2.4 MB@1440×840） */
        readonly gtaoTargets?: number;
        /** 核心冲刺 C：GTAO 2-Mip 线性深度金字塔（mip0+mip1；rgba8unorm 打包视深，~1.5 MB@1440×840；legacy 为 0） */
        readonly gtaoDepthPyramid?: number;
        /** #1061 Phase B：HDR 场景目标（rgba16float，8 B/像素） */
        readonly hdrTarget?: number;
        /** #1061 Phase B：逐三角形剔除可见表 + 统计/间接参数缓冲 */
        readonly triCullBuffers?: number;
        /** #1061 Phase C：MSAA 4× 颜色/深度多重采样附件 */
        readonly msaaColor?: number;
        readonly msaaDepth?: number;
        /** #1061 Phase C：程序化环境 cubemap */
        readonly environmentCube?: number;
        /** #1061 Phase C：GPU 写出的 DispatchIndirect 参数缓冲（簇 cull + 逐三角形 cull） */
        readonly indirectDispatch?: number;
        readonly total: number;
    };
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
    /** 回读 visibility buffer（r32uint）、tileWords 与 CPU 8×8 tile 分类汇总 */
    readonly readVisibilityBuffer: () => Promise<{
        readonly visBuffer: Uint32Array;
        readonly tileWords: Uint32Array;
        readonly classification: VisTileClassification;
    }>;
    /** 回读 GPU resolve 属性缓冲（8×8 对齐 padded，12 float/像素；可只读指定字节区间） */
    readonly readResolvedAttributes: (byteOffset?: number, byteLength?: number) => Promise<Float32Array>;
    /** 回读 GPU tile 分类与解析属性并与 CPU 参考（对 GPU 回读 visBuffer）逐像素对比 */
    readonly verifyVisibilityReference: () => Promise<VirtualMeshVisibilityVerification>;
    /** 回读上一帧/当前帧 Hi-Z 金字塔（用于 CPU 遮挡参考校验与调试） */
    readonly readHizPyramid: (slot: 'prev' | 'cur') => Promise<HizPyramid>;
    /** 回读 Hi-Z 原始 storage buffer（f32 数组：头部 64 float + 各级 maxDepth） */
    readonly readHizRawData: (slot: 'prev' | 'cur') => Promise<Float32Array>;
    /** 移动端/Android 兼容评估（features/limits/规模/开关；见 quality/mobile-compat.ts） */
    readonly getMobileCompatReport: () => MobileCompatReport;
    /** #1061 Phase B：按设备能力/资产规模推荐画质档位（低/中/高） */
    readonly getQualityProfile: () => MobileQualityProfile;
    /** #1061 Phase B：动态切换 PBR 贴图材质（null = 回退无贴图 Lambert 基线） */
    readonly setPbrMaterial: (material: VirtualMeshPbrMaterial | null) => void;
    /** #1061 Phase B：回读逐三角形剔除统计并与 CPU 参考逐项/逐记录校验 */
    readonly verifyTriangleCulling: () => Promise<VirtualMeshTriCullVerification>;
    /** #1061 Phase B：当前 PBR 贴图材质（只读快照；未启用为 null） */
    readonly getPbrMaterial: () => VirtualMeshPbrMaterial | null;
    /**
     * #1062 Phase C：共享资产实例信息（启用 `sharedAssetCache` 时返回缓存键/引用数/复用标记；
     * 未启用返回 null）。
     */
    readonly getSharedAssetInfo: () => VirtualMeshSharedAssetInfo | null;
    /**
     * #1062 Phase C：更新光照/环境/阴影/后处理配置（场景方向光/环境色变化时由编辑器调用）。
     * 会递增场景 revision 触发按需重渲染；缺省参数恢复默认光照。
     */
    readonly setLighting: (lighting?: VirtualMeshLighting) => void;
    /**
     * #1061 Phase C：设置/清除共享主场景阴影源（外部方向光阴影图 + 光源 viewProj）。
     * 传入 null 恢复运行时自有 1024² 阴影贴图；传入后 PBR 采样共享图（`writeIntoSharedMap` 为 true 时
     * 同时把虚拟几何深度追加写入该共享图）。
     */
    readonly setSharedShadowSource: (source: VirtualMeshSharedShadowSource | null) => void;
    /** #1061 Phase C：画质特性状态快照（抗锯齿/IBL/AO/共享阴影） */
    readonly getPhaseCState: () => VirtualMeshPhaseCState;
}

/**
 * #1062 Phase C：主视口叠加深度目标。
 *
 * 提供主场景 View 的深度附件视图（如编辑器主 pass 的 `depth24plus-stencil8`）后，虚拟几何
 * shade pass 不再使用自有 `depth32float`，而是以 `depthLoadOp:'load'` 复用场景深度并写入自身深度：
 * - 与现有场景网格互相遮挡（深度比较）；
 * - 多个虚拟几何组件之间按绘制顺序形成正确遮挡（后绘制者测试先绘制者写入的深度）。
 */
export interface VirtualMeshOverlayDepthTarget
{
    /** 外部深度附件视图（来自主场景 View 的深度纹理） */
    readonly view: TextureView;
    /** 深度格式是否携带 stencil 方面（`depth24plus-stencil8` = true；决定附件是否需要 stencilLoadOp/StoreOp） */
    readonly hasStencil?: boolean;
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
    /**
     * #1059 Phase B：预打开的流式资产（例如 VWP1 世界包内嵌资产经世界绝对偏移 Range 打开后复用同一
     * `VgcStreamingAsset` 装配）。提供时跳过 `openVgcStreamingAsset` 探测/引导，直接用其创建流式运行时；
     * 需同时提供 `streaming` 选项开启流式装配（`streamingAsset` 本身不触发流式）。
     */
    readonly streamingAsset?: VgcStreamingAsset;
    /**
     * 叠加渲染（#1062 Phase B）：`true` 时颜色附件使用 `loadOp: 'load'` 保留已有画面（供编辑器主视口
     * 与现有网格/背景叠加），不清屏；`false`（缺省）沿用替换语义（清屏并绘制虚拟几何背景）。
     * 与 {@link shadeOverlay} 等价（二者任一为 true 即叠加）。
     *
     * 注：深度附件仍为运行时自有的 `depth32float`，只用于本运行时内部遮挡；与主视口的深度合成留后续。
     */
    readonly overlay?: boolean;
    /**
     * #1060 Phase B 可选最小 PBR 贴图材质：提供后 `VirtualMeshShade` 使用 triplanar PBR 着色
     * （baseColor/normal/orm/emissive 四通道 VTC1 数据对象，见 `shaders/tsl/pbr.ts`）；
     * 未提供时走原有最小 Lambert 材质（行为不变）。
     */
    readonly pbrMaterial?: VirtualMeshPbrMaterial;
    /**
     * 同一 View 上注册多个虚拟几何运行时（多资产世界包示例）时，除第一个外的运行时设 `true`：
     * 其 shade pass 颜色附件改为 `loadOp:'load'`，保留前序资产输出（各自仍使用独立深度附件）。
     */
    readonly shadeOverlay?: boolean;
    /** 可选预加载资产（已做 parse/decode/unpack/transform）；提供时跳过 fetch/parse/decode/streaming */
    readonly preloaded?: VirtualMeshPreloadedAsset;
    /** #1061 Phase B：PBR 光照/环境/后处理配置（缺省见 DEFAULT_VIRTUAL_MESH_LIGHTING） */
    readonly lighting?: VirtualMeshLighting;
    /**
     * #1061 Phase B：逐三角形剔除可见三角形表容量（u32 条数；缺省 = min(DAG 三角形总数, 32M)）。
     * 10M+ 资产上整表可达 ~100 MB，可按视口可见三角形上界调小（溢出计入 triCull.overflow）。
     */
    readonly triCullCapacity?: number;
    /**
     * #1062 Phase C：与主场景共享深度附件（编辑器主视口 overlay 用）。提供后 overlay shade/fullscreen
     * pass 以 `depthLoadOp:'load'` 复用该深度视图并写回深度，实现与场景网格/其它虚拟几何组件的互相遮挡。
     */
    readonly overlayDepth?: VirtualMeshOverlayDepthTarget;
    /**
     * #1062 Phase C：共享资产实例缓存（静态加载路径）。为 true 时同一 `sharedAssetKey`（缺省 `assetUrl`）
     * 只 load/parse/decode/unpack 一次，多个运行时复用同一份预加载资产与 GPU 缓冲（引用计数随 dispose 释放）。
     */
    readonly sharedAssetCache?: boolean;
    /** #1062 Phase C：共享资产缓存键（缺省 `data.assetUrl`；可包含加载参数区分不同变体） */
    readonly sharedAssetKey?: string;
    /**
     * #1061 Phase C：共享主场景阴影源（可选）。提供后运行时不再使用自有 1024² 阴影贴图，
     * 而是采样外部方向光阴影图（并可在 `writeIntoSharedMap=true` 时把虚拟几何深度追加写入同一张图）。
     */
    readonly sharedShadowSource?: VirtualMeshSharedShadowSource;
    /** #1061 Phase C：外部环境 cubemap（如 feng3d SkyBox 同源贴图）；缺省按 lighting 生成程序化 cubemap */
    readonly environmentCube?: Texture;
    /** #1061 Phase C：程序化环境 cubemap 生成参数（面尺寸/天光/地面/太阳；缺省 32×32×6） */
    readonly environmentCubeOptions?: ProceduralEnvironmentOptions;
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
/** 预加载资产（#1060 Phase B 世界包示例：由调用方先完成 load/decode/transform，runtime 跳过 fetch/parse）。 */
export interface VirtualMeshPreloadedAsset
{
    readonly parsed: VgmParsed;
    readonly geometry: VmGeometryBuffers;
    readonly baseline: BaselineBuildResult;
    readonly stats: VirtualMeshLoadStats;
}

/** 视口/相机读数（在 computed 求值期间读取响应式数据）。 */
function readCameraState(camera: Camera, viewport: readonly [number, number]): {
    viewProj: Matrix4x4;
    view: Matrix4x4;
    proj: Matrix4x4;
    projScale: number;
    camPos: [number, number, number];
}
{
    const cameraLogic = logicOrThrow(camera) as CameraLogic;
    const uniforms = cameraLogic.uniforms;
    const viewProj = uniforms.u_viewProjection as Matrix4x4;
    const view = uniforms.u_viewMatrix as Matrix4x4;
    const proj = uniforms.u_projectionMatrix as Matrix4x4;
    const pos = uniforms.u_cameraPos as { x: number; y: number; z: number };
    const projScale = viewport[1] * 0.5 * proj.elements[5];

    return {
        viewProj,
        view,
        proj,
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
    buildCullPass(context: ViewRenderContext): readonly PassEncoder[];
    buildShadePass(context: ViewRenderContext): readonly PassEncoder[];
}

let _runtimes: WeakMap<View, RuntimeInternal[]> | null = null;
let _passesRegistered = false;

function getRuntimes(): WeakMap<View, RuntimeInternal[]>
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
            const runtimes = getRuntimes().get(view);

            if (!runtimes || runtimes.length === 0) return [];
            const passes: PassEncoder[] = [];

            for (const runtime of runtimes)
            {
                const list = runtime.buildCullPass(context);

                for (const p of list) passes.push(p);
            }

            return passes;
        },
    });
    registerViewPassContributor({
        name: 'VirtualMeshShade',
        stage: 'afterMain',
        build(view, context)
        {
            const runtimes = getRuntimes().get(view);

            if (!runtimes || runtimes.length === 0) return [];
            const passes: PassEncoder[] = [];

            for (const runtime of runtimes)
            {
                const list = runtime.buildShadePass(context);

                for (const p of list) passes.push(p);
            }

            return passes;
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
    // #1059 跨变换实例共享：顶点流保持资产局部坐标，实例平移+均匀缩放经 uniform 在着色器施加（缺省恒等）
    const instanceTransformTuple = resolveInstanceTransformVec4(streamingRequested?.instanceTransform);
    const instanceTransformVec4 = new Float32Array(instanceTransformTuple);
    const instanceTransformLike = {
        translation: [instanceTransformTuple[0], instanceTransformTuple[1], instanceTransformTuple[2]] as readonly [number, number, number],
        scale: instanceTransformTuple[3],
    };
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
    // #1062 Phase C：共享资产实例缓存（静态路径）租约
    let sharedAssetLease: SharedAssetLease | null = null;

    // 流式页面驻留/淘汰变化时递增响应式 tick，使 computed 失效 → 下一次 submit 重编码（静态收敛后不变 → 仍可跳过提交）
    const streamingTickRaw = { tick: 0 };
    const r_streamingTick = reactive(streamingTickRaw);
    const bumpStreamingTick = (): void =>
    {
        r_streamingTick.tick = streamingTickRaw.tick + 1;
    };
    // cull uniform 快照引用（供水面 CPU 兜底需求回调读取；在 ensureUniforms 里更新）
    const cullParamsRef: { current: VmCullParams | null } = { current: null };
    // #1059 Phase D：预算感知 LOD / 阈值降级倍率（运行时 cull 阈值 = scene.errorThresholdPx × budgetLodScale）
    let budgetLodScale = 1;

    if (streamingRequested)
    {
        streamingAttempted = true;
        onProgress?.('streaming-probe');
        try
        {
            const opened = options.streamingAsset
                ? { kind: 'streaming' as const, asset: options.streamingAsset }
                : await openVgcStreamingAsset({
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
                    workerFetch: streamingRequested.workerFetch !== false,
                    workerFetchFallback: streamingRequested.workerFetchFallback,
                    rangeMergeGapBytes: streamingRequested.rangeMergeGapBytes,
                    rangeMergeMaxSlices: streamingRequested.rangeMergeMaxSlices,
                    rangeMergeMaxBytes: streamingRequested.rangeMergeMaxBytes,
                    rangeGapAdaptive: streamingRequested.rangeGapAdaptive,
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
                    getBaseErrorThresholdPx: () => data.errorThresholdPx,
                    getBudgetLodScale: () => budgetLodScale,
                    applyBudgetLodScale: (scale: number) =>
                    {
                        if (budgetLodScale === scale) return;
                        budgetLodScale = scale;
                        bumpStreamingTick();
                    },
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
        if (options.preloaded)
        {
            const pre = options.preloaded;

            parsed = pre.parsed;
            geometry = pre.geometry;
            baseline = pre.baseline;
            loadStats = pre.stats;
            streamingStaticLoadMs = 0;
            if (streamingAssetKind === 'none')
            {
                streamingAssetKind = data.assetUrl.toLowerCase().endsWith('.vgc') ? 'static-vgc' : 'static-vgm';
            }
        }
        else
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
            const loadFresh = async () =>
            {
                const loaded = await loadVirtualMeshAsset(data.assetUrl, onProgress, fetchAsset);

                return {
                    parsed: loaded.parsed,
                    geometry: loaded.geometry,
                    baseline: loaded.baseline,
                    stats: loaded.stats,
                };
            };

            if (options.sharedAssetCache === true)
            {
                // 共享实例缓存：同一缓存键的多个运行时复用同一份预加载资产（CPU 解析/解码/解包只做一次；
                // 同一份 typed array 经 @feng3d/webgpu Buffer 缓存复用 GPU 缓冲）
                const cacheKey = options.sharedAssetKey ?? data.assetUrl;
                const lease = await acquireSharedVirtualMeshAsset(cacheKey, loadFresh);

                sharedAssetLease = lease;
                parsed = lease.asset.parsed;
                geometry = lease.asset.geometry;
                baseline = lease.asset.baseline;
                loadStats = lease.asset.stats;
            }
            else
            {
                const loaded = await loadFresh();

                parsed = loaded.parsed;
                geometry = loaded.geometry;
                baseline = loaded.baseline;
                loadStats = loaded.stats;
            }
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
    let pbrMaterial: VirtualMeshPbrMaterial | null = options.pbrMaterial ?? null;
    let pbrMaterialVersion = 0;
    let lighting = resolveVirtualMeshLighting(options.lighting);
    // `overlay`（#1062 Phase B 编辑器叠加）与 `shadeOverlay`（#1060B 多运行时世界包）语义一致
    const shadeOverlay = options.shadeOverlay === true || options.overlay === true;
    // #1062 Phase C：与主场景共享深度附件（overlay shade/fullscreen 复用主 pass 深度，不清理场景深度）
    const overlayDepth = options.overlayDepth ?? null;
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
        occlusionCulling?: boolean;
        visibilityBuffer?: boolean;
        materialCount?: number;
        shadows?: boolean;
        postProcess?: boolean;
        preserveBackground?: boolean;
        triangleCulling?: boolean;
        triCullMinPixels?: number;
        antiAliasing?: VirtualMeshAntiAliasing;
        ibl?: boolean;
        ssao?: boolean;
        ssaoIntensity?: number;
        ssaoRadius?: number;
        gtaoMode?: VirtualMeshGtaoMode;
        shadowMapSize?: number;
        studioPbr?: boolean;
        revision: number;
    };

    // ---- #1061 Phase C：共享阴影 / 环境 cubemap / MSAA / 间接分发状态 ----
    let sharedShadowSourceInput: VirtualMeshSharedShadowSource | null = options.sharedShadowSource ?? null;
    const externalEnvironmentCube: Texture | null = options.environmentCube ?? null;
    let proceduralEnvironmentCube: Texture | null = null;
    let lastEnvironmentCubeFaceSize = resolveEnvironmentCubeFaceSize(options.environmentCubeOptions);
    const r_phaseC = reactive({ version: 0 });
    const cubeSampler = {
        addressModeU: 'clamp-to-edge' as const,
        addressModeV: 'clamp-to-edge' as const,
        addressModeW: 'clamp-to-edge' as const,
        magFilter: 'linear' as const,
        minFilter: 'linear' as const,
    };
    const msaaDepthSize: [number, number] = [1, 1];
    const msaaDepthTexture: Texture = {
        descriptor: { label: 'VirtualMeshMsaaDepth', size: msaaDepthSize, format: 'depth32float', sampleCount: 4 },
    };
    const msaaDepthView: TextureView = { texture: msaaDepthTexture, label: 'VirtualMeshMsaaDepthView' };
    // GPU 写出的 DispatchIndirect 参数（[x,y,z,pad]；簇 cull + 逐三角形 cull）
    const cullDispatchU32 = new Uint32Array(4);
    const triDispatchU32 = new Uint32Array(4);
    const cullDispatchBuffer = Buffer.getBuffer(cullDispatchU32.buffer);
    const triDispatchBuffer = Buffer.getBuffer(triDispatchU32.buffer);

    function resolveEnvironmentCubeFaceSize(envOptions?: ProceduralEnvironmentOptions): number
    {
        const size = envOptions?.size;
        if (size === undefined || !Number.isFinite(size)) return VM_ENV_CUBE_DEFAULT_SIZE;

        return Math.max(1, Math.min(256, Math.floor(size)));
    }

    /** 取环境 cubemap（外部优先；缺省按需生成程序化 cubemap，仅 PBR 路径使用）。 */
    function getEnvironmentCube(): { readonly texture: Texture; readonly external: boolean; readonly faceSize: number }
    {
        if (externalEnvironmentCube)
        {
            const sizeArr = (externalEnvironmentCube.descriptor?.size ?? [0, 0, 0]) as readonly number[];

            return {
                texture: externalEnvironmentCube,
                external: true,
                faceSize: Number.isFinite(sizeArr[0]) ? sizeArr[0] : VM_ENV_CUBE_DEFAULT_SIZE,
            };
        }
        if (!proceduralEnvironmentCube)
        {
            proceduralEnvironmentCube = createProceduralEnvironmentCube(options.environmentCubeOptions ?? {});
        }
        const env = proceduralEnvironmentCube;
        const sizeArr = (env.descriptor?.size ?? [0, 0, 0]) as readonly number[];

        return {
            texture: env,
            external: false,
            faceSize: Number.isFinite(sizeArr[0]) ? sizeArr[0] : VM_ENV_CUBE_DEFAULT_SIZE,
        };
    }

    /** 解析当前共享阴影源（读取 r_phaseC.version 建立响应式依赖）。 */
    function resolveCurrentSharedShadow(): ResolvedSharedShadowSource | null
    {
        void r_phaseC.version;

        return resolveSharedShadowSource(sharedShadowSourceInput, { fallbackStrength: lighting.shadowStrength });
    }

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

    // ---- #1061 Phase B 资源：HDR 场景目标（rgba16float） + 方向光阴影贴图（1024² depth32float） ----
    const hdrSize: [number, number] = [1, 1];
    const hdrTexture: Texture = {
        descriptor: { label: 'VirtualMeshHdrTarget', size: hdrSize, format: 'rgba16float' },
    };
    const hdrView: TextureView = { texture: hdrTexture, label: 'VirtualMeshHdrTargetView' };
    // 核心冲刺 A：GTAO 半分辨率 AO + 双边去噪目标（rgba8unorm；R=AO, GB=压缩视深）
    const aoSizeA: [number, number] = [1, 1];
    const aoSizeB: [number, number] = [1, 1];
    const aoTextureA: Texture = { descriptor: { label: 'VirtualMeshGtaoRaw', size: aoSizeA, format: 'rgba8unorm' } };
    const aoTextureB: Texture = { descriptor: { label: 'VirtualMeshGtaoBlurred', size: aoSizeB, format: 'rgba8unorm' } };
    const aoViewA: TextureView = { texture: aoTextureA, label: 'VirtualMeshGtaoRawView' };
    const aoViewB: TextureView = { texture: aoTextureB, label: 'VirtualMeshGtaoBlurredView' };
    // 核心冲刺 C：GTAO 2-Mip 线性深度金字塔（mip0=半分辨率、mip1=1/4 分辨率；rgba8unorm 打包 16-bit 视深）
    const aoMipSize0: [number, number] = [1, 1];
    const aoMipSize1: [number, number] = [1, 1];
    const aoDepthMip0Texture: Texture = { descriptor: { label: 'VirtualMeshGtaoDepthMip0', size: aoMipSize0, format: 'rgba8unorm' } };
    const aoDepthMip1Texture: Texture = { descriptor: { label: 'VirtualMeshGtaoDepthMip1', size: aoMipSize1, format: 'rgba8unorm' } };
    const aoDepthMip0View: TextureView = { texture: aoDepthMip0Texture, label: 'VirtualMeshGtaoDepthMip0View' };
    const aoDepthMip1View: TextureView = { texture: aoDepthMip1Texture, label: 'VirtualMeshGtaoDepthMip1View' };
    // 核心冲刺 C：PBR ORM 拆分通道（G/B）未启用时的 1×1 白色占位绑定（uniform 开关关闭时不参与运算）
    let pbrWhiteTexture: Texture | null = null;
    const getPbrWhiteTexture = (): Texture =>
    {
        if (!pbrWhiteTexture)
        {
            pbrWhiteTexture = {
                descriptor: { label: 'VirtualMeshPbrWhite', size: [1, 1, 1], format: 'rgba8unorm', generateMipmap: false },
                sources: [{
                    __type__: 'TextureDataSource',
                    data: new Uint8Array([255, 255, 255, 255]),
                    dataLayout: { width: 1, height: 1 },
                    size: [1, 1, 1],
                }],
            };
        }

        return pbrWhiteTexture;
    };
    const aoSampler = {
        addressModeU: 'clamp-to-edge' as const,
        addressModeV: 'clamp-to-edge' as const,
        magFilter: 'linear' as const,
        minFilter: 'linear' as const,
        lodMinClamp: 0,
        lodMaxClamp: 0,
    };
    const shadowSize: [number, number] = [VM_SHADOW_MAP_SIZE, VM_SHADOW_MAP_SIZE];
    const shadowTexture: Texture = {
        descriptor: { label: 'VirtualMeshShadowMap', size: shadowSize, format: 'depth32float' },
    };
    const shadowView: TextureView = { texture: shadowTexture, label: 'VirtualMeshShadowMapView' };
    // PBR 贴图采样器（linear + mipmap + 各向异性 4；VTC1 数据对象 generateMipmap 生成 mip 链）
    const pbrSampler = {
        addressModeU: 'repeat' as const,
        addressModeV: 'repeat' as const,
        addressModeW: 'repeat' as const,
        magFilter: 'linear' as const,
        minFilter: 'linear' as const,
        mipmapFilter: 'linear' as const,
        maxAnisotropy: 4,
        lodMinClamp: 0,
        lodMaxClamp: 16,
    };
    const postSampler = {
        addressModeU: 'clamp-to-edge' as const,
        addressModeV: 'clamp-to-edge' as const,
        magFilter: 'linear' as const,
        minFilter: 'linear' as const,
        lodMinClamp: 0,
        lodMaxClamp: 0,
    };
    const shadowSampler = {
        compare: 'less-equal' as const,
        magFilter: 'nearest' as const,
        minFilter: 'nearest' as const,
    };

    // ---- #1061 Phase A 画质资源数据对象：Hi-Z 双金字塔（storage buffer：上一帧 / 当前帧） + Visibility Buffer ----
    // Hi-Z 金字塔存于单个 array<f32> 缓冲（头部 64 float 元数据 + 各级连续 maxDepth），避免跨 mip 纹理视图别名问题
    let hizPrevF32 = new Float32Array(HIZ_HEADER_FLOATS);
    let hizCurF32 = new Float32Array(HIZ_HEADER_FLOATS);
    const visSize: [number, number] = [1, 1];
    const visTexture: Texture = {
        descriptor: { label: 'VirtualMeshVisibility', size: visSize, format: 'r32uint' },
    };
    const visView: TextureView = { texture: visTexture, label: 'VirtualMeshVisibilityView' };
    const visDepthSize: [number, number] = [1, 1];
    const visDepthTexture: Texture = {
        descriptor: { label: 'VirtualMeshVisDepth', size: visDepthSize, format: 'depth32float' },
    };
    const visDepthView: TextureView = { texture: visDepthTexture, label: 'VirtualMeshVisDepthView' };

    // ---- 状态闭包 ----
    let disposed = false;
    let lastCullParams: VmCullParams | null = null;
    let renderedFrames = 0;
    let uploadSubmitMs = 0;
    let cullUniformsComputed: Computed<Record<string, unknown>> | null = null;
    let renderUniformsComputed: Computed<Record<string, unknown>> | null = null;
    let pbrUniformsComputed: Computed<Record<string, unknown>> | null = null;
    let shadowUniformsComputed: Computed<Record<string, unknown>> | null = null;
    let postUniformsComputed: Computed<Record<string, unknown>> | null = null;
    let gtaoUniformsComputed: Computed<Record<string, unknown>> | null = null;
    let gtaoBlurUniformsComputed: Computed<Record<string, unknown>> | null = null;
    let gtaoDepthMip1UniformsComputed: Computed<Record<string, unknown>> | null = null;
    let gtao2MipUniformsComputed: Computed<Record<string, unknown>> | null = null;
    let triUniformsComputed: Computed<Record<string, unknown>> | null = null;
    let visResolveUniformsComputed: Computed<Record<string, unknown>> | null = null;
    let visClassifyUniformsComputed: Computed<Record<string, unknown>> | null = null;
    let visDebugUniformsComputed: Computed<Record<string, unknown>> | null = null;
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

    // #1061 Phase A 附加缓冲与资源状态（纯 typed array / webgpu 数据对象）
    const occludedCandidatesU32 = new Uint32Array(Math.max(1, totalClusters));
    const indirectP1U32 = new Uint32Array(20);
    const occlusionStateU32 = new Uint32Array(4);
    const cameraHistoryF32 = new Float32Array(32);
    const visStatsU32 = new Uint32Array(4);
    const indirectP1Buffer = Buffer.getBuffer(indirectP1U32.buffer);

    // ---- #1061 Phase B 逐三角形剔除资源：可见三角形表 + 统计 + DrawIndirect 参数 ----
    // 可见三角形表容量默认取 DAG 三角形总数（安全上界；可通过 triCullCapacity 覆盖，溢出计入 overflow）
    const triCapacity = Math.max(1, Math.floor(
        options.triCullCapacity
        ?? Math.min(loadStats.totalTriangles || loadStats.sourceTriangles || 1, 32 * 1024 * 1024),
    ));
    const triStatsU32 = new Uint32Array(8);
    const triArgsU32 = new Uint32Array(4);
    const triArgsBuffer = Buffer.getBuffer(triArgsU32.buffer);
    // 可见三角形表按需分配（未启用逐三角形剔除时仅占位 1 u32，避免 10M+ 资产常驻分配数百 MB）
    let visibleTrisU32 = new Uint32Array(1);
    const ensureVisibleTris = (): void =>
    {
        if (visibleTrisU32.length < triCapacity) visibleTrisU32 = new Uint32Array(triCapacity);
    };

    // 资源尺寸/开关组合缓存（视口或 visibilityBuffer/阴影/后处理/逐三角形剔除/PBR 材质变化时重建 pass 数据对象）
    let qualityResW = 0;
    let qualityResH = 0;
    let qualityResVisEnabled = false;
    let qualityResMips = 1;
    let qualityResBuildKey = '';
    let lastShadowStats: VirtualMeshShadowStats = {
        enabled: false,
        mapSize: VM_SHADOW_MAP_SIZE,
        // 2048²（可回退 1024²）
        texelWorldSize: 0,
        depthRange: 0,
        depthBias: 0,
        lightDirection: [lighting.lightDirection[0], lighting.lightDirection[1], lighting.lightDirection[2]],
        strength: lighting.shadowStrength,
        mode: 'self',
    };
    let lastTriCullSnapshot: {
        readonly viewProj: Float32Array;
        readonly width: number;
        readonly height: number;
        readonly minPixels: number;
        readonly backfaceEnabled: boolean;
        readonly modelScale: number;
    } | null = null;
    let tileWordsU32 = new Uint32Array(4);
    let resolvedAttrsF32 = new Float32Array(VIS_RESOLVED_FLOATS_PER_PIXEL);
    const tilesXScratch = { value: 0 };
    const tilesYScratch = { value: 0 };

    // 最近一次提交的两阶段遮挡剔除参数快照（供 CPU 参考校验；普通对象，非响应式）
    interface SubmittedCamera
    {
        readonly view: Float32Array;
        readonly proj: Float32Array;
    }
    let previousSubmittedCamera: SubmittedCamera | null = null;
    let lastOcclusionFrame: {
        readonly occlusionEnabled: boolean;
        readonly prevCamera: SubmittedCamera;
        readonly curCamera: SubmittedCamera;
        readonly errorThresholdPx: number;
        readonly modelScale: number;
        readonly frustumEnabled: boolean;
        readonly backfaceEnabled: boolean;
        readonly viewProj: Float32Array;
        readonly camPos: [number, number, number];
        readonly projScale: number;
        readonly width: number;
        readonly height: number;
        readonly mips: number;
    } | null = null;
    let lastShadeViewProj: Float32Array | null = null;
    let lastShadeModelScale = 1;
    let lastShadeMaterialCount = 1;

    // 选择后的 pass 列表（由 ensureUniforms 创建，按开关切换）
    let baselineCullPassList: readonly PassEncoder[] = [];
    let occlusionCullPassList: readonly PassEncoder[] = [];
    let qualityShadePasses: {
        baseline: RenderPass;
        occlusion: RenderPass;
        fullscreen: RenderPass;
        visPass: RenderPass;
        classifyPass: ComputePass;
        resolvePass: ComputePass;
        /** #1061 Phase B：PBR 阴影/后处理/逐三角形剔除路径（数组含可选 GTAO compute/render 与 post 全屏 pass） */
        pbrBaseline: readonly PassEncoder[] | null;
        pbrOcclusion: readonly PassEncoder[] | null;
        pbrTriBaseline: readonly PassEncoder[] | null;
        pbrTriOcclusion: readonly PassEncoder[] | null;
    } | null = null;

    /** PBR 材质 uniform computed（动态切换材质时可重建）。 */
    function ensurePbrUniforms(): void
    {
        if (pbrUniformsComputed) return;
        pbrUniformsComputed = computed(() =>
        {
            void r_scene.revision;
            void r_streamingTick.tick;

            return buildPbrUniformValues(
                pbrMaterial,
                r_scene.postProcess !== false,
                r_scene.shadows === true,
                lighting,
                { iblEnabled: r_scene.ibl === true, environmentIntensity: 1 },
            ) as unknown as Record<string, unknown>;
        });
    }

    function ensureUniforms(context: ViewRenderContext): void
    {
        if (cullUniformsComputed) return;
        const camera = context.camera;
        const viewport = context.viewport;

        // cull uniform（432 B）：相机/视口/阈值/缩放/剔除开关/Occlusion 矩阵变化时重算（按需上传）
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

            const errorThresholdPx = r_scene.errorThresholdPx * budgetLodScale;
            const modelScale = r_scene.modelScale;
            const frustumEnabled = r_scene.frustumCulling;
            const backfaceEnabled = r_scene.backfaceCulling;
            const occlusionEnabled = r_scene.occlusionCulling !== false;
            // 基准/调试可写 revision 强制按需呈现重新提交（不改变相机/阈值）；写入 params0.z（shader 不使用该分量）
            const revision = r_scene.revision;
            const w = Math.max(1, Math.floor(vp[0]));
            const h = Math.max(1, Math.floor(vp[1]));
            const mips = hizMipCount(w, h);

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
                flags: new Uint32Array([frustumEnabled ? 1 : 0, backfaceEnabled ? 1 : 0, totalClusters, occlusionEnabled ? 1 : 0]),
                viewMat: cam.view,
                projMat: cam.proj,
                hizParams: new Uint32Array([w, h, Math.max(0, mips - 1), occlusionEnabled ? 1 : 0]),
            };
        });

        // render uniform（176 B）：相机 / 调试模式 / 缩放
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

            lastShadeModelScale = modelScale;

            // VM Studio PBR 对比模式：资产头 AABB（与 VM 元数据 header.aabbMin/aabbExtent 同源）用于高度分层着色
            const aabbMin = loadStats.aabbMin;
            const aabbMax = loadStats.aabbMax;

            return {
                viewProj: cam.viewProj,
                camPos: new Float32Array([cam.camPos[0], cam.camPos[1], cam.camPos[2], vp[1]]),
                params: new Float32Array([debugModeNumber, modelScale, 0, 0]),
                // #1062 Phase C：光照方向随统一 lighting 配置（缺省仍为 (0,1,0)，与既有行为一致）
                lightDir: new Float32Array([lighting.lightDirection[0], lighting.lightDirection[1], lighting.lightDirection[2], 0]),
                bucketBase: bucketBaseU32,
                // #1059 跨变换实例共享：实例平移+均匀缩放（着色器与 modelScale 相乘后施加到局部顶点）
                instanceTransform: new Float32Array(instanceTransformVec4),
                aabbMin: new Float32Array([aabbMin[0], aabbMin[1], aabbMin[2], 0]),
                aabbExtent: new Float32Array([
                    aabbMax[0] - aabbMin[0],
                    aabbMax[1] - aabbMin[1],
                    aabbMax[2] - aabbMin[2],
                    0,
                ]),
            };
        });

        if (pbrMaterial) ensurePbrUniforms();

        // #1061 Phase B：阴影 uniform（簇包围球 AABB × modelScale + 光源方向 → 光空间 viewProj 与纹素归一化偏置）
        // #1061 Phase C：存在共享主场景阴影源时改用外部 viewProj/mapSize（纹素偏移由 params2 传入），不再用自有 1024² 贴图
        shadowUniformsComputed = computed(() =>
        {
            void viewport.value;
            const scale = r_scene.modelScale;

            void r_scene.revision;
            void r_streamingTick.tick;
            const shadowsActive = r_scene.shadows === true;
            const shared = resolveCurrentSharedShadow();

            if (shared)
            {
                const values = buildSharedShadowUniformValues({
                    source: shared,
                    bucketBase: bucketBaseU32,
                    modelScale: scale,
                    enabled: r_scene.studioPbr !== true && pbrMaterial != null && shadowsActive,
                    instanceTransform: instanceTransformLike,
                });

                lastShadowStats = values.stats;

                return {
                    lightViewProj: values.lightViewProj,
                    bucketBase: values.bucketBase,
                    params: values.params,
                    params2: values.params2,
                    instanceTransform: values.instanceTransform,
                };
            }
            const values = buildShadowUniformValues({
                clusterU32,
                clusterCount: parsed.header.totalClusters,
                modelScale: scale,
                lightDirection: lighting.lightDirection,
                shadowStrength: lighting.shadowStrength,
                bucketBase: bucketBaseU32,
                enabled: r_scene.studioPbr !== true && pbrMaterial != null && shadowsActive,
                fallbackMin: loadStats.decodedAabbMin,
                fallbackMax: loadStats.decodedAabbMax,
                mapSize: resolveShadowMapSize(r_scene.shadowMapSize, VM_SHADOW_MAP_SIZE),
                instanceTransform: instanceTransformLike,
            });

            lastShadowStats = values.stats;

            return {
                lightViewProj: values.lightViewProj,
                bucketBase: values.bucketBase,
                params: values.params,
                params2: values.params2,
                instanceTransform: values.instanceTransform,
            };
        });

        // #1061 Phase B：后处理 uniform（曝光/色调映射/编码/背景色）
        // #1061 Phase C：FXAA / 深度 SSAO / 相机近远与投影尺度
        postUniformsComputed = computed(() =>
        {
            const vp = viewport.value;
            const cam = readCameraState(camera, vp);
            const w = Math.max(1, Math.floor(vp[0]));
            const h = Math.max(1, Math.floor(vp[1]));

            void r_scene.revision;
            void r_streamingTick.tick;
            const antiAliasing = parseAntiAliasing(r_scene.antiAliasing);
            const modelScale = r_scene.modelScale;
            const modelDiagonalWorld = computeModelDiagonalWorld(
                loadStats.decodedAabbMin,
                loadStats.decodedAabbMax,
                modelScale,
            );
            const nearFar = extractPerspectiveNearFar(cam.proj.elements);

            return buildPostUniformValues(lighting, VIRTUAL_MESH_BACKGROUND, {
                width: w,
                height: h,
                antiAliasing,
                // 核心冲刺 A：ssao 开关升级为 GTAO（AO pass 在 post 之前）；overlay 共享深度时读不到自有 depth32float，自动关闭
                ssao: r_scene.ssao === true && !overlayDepth,
                ssaoIntensity: r_scene.ssaoIntensity,
                ssaoRadiusFactor: r_scene.ssaoRadius,
                modelDiagonalWorld,
                cameraNear: nearFar[0],
                cameraFar: nearFar[1],
                projScale: cam.projScale,
            }) as unknown as Record<string, unknown>;
        });

        // 核心冲刺 A：GTAO AO pass uniform（AO 世界半径/强度/偏置 + 相机 near/far/proj00/proj11）
        gtaoUniformsComputed = computed(() =>
        {
            const vp = viewport.value;
            const cam = readCameraState(camera, vp);
            const w = Math.max(1, Math.floor(vp[0]));
            const h = Math.max(1, Math.floor(vp[1]));

            void r_scene.revision;
            void r_streamingTick.tick;
            const modelScale = r_scene.modelScale;
            const modelDiagonalWorld = computeModelDiagonalWorld(
                loadStats.decodedAabbMin,
                loadStats.decodedAabbMax,
                modelScale,
            );
            const nearFar = extractPerspectiveNearFar(cam.proj.elements);
            const vals = buildGtaoUniformValues({
                width: w,
                height: h,
                modelDiagonalWorld,
                radiusFactor: r_scene.ssaoRadius,
                intensity: r_scene.ssaoIntensity,
                near: nearFar[0],
                far: nearFar[1],
                proj00: cam.proj.elements[0],
                proj11: cam.proj.elements[5],
            });

            return {
                size: vals.ao.size,
                params: vals.ao.params,
                camera: vals.ao.camera,
            } as unknown as Record<string, unknown>;
        });

        // 核心冲刺 A：GTAO 双边去噪 pass uniform（半分辨率目标尺寸 + 模糊半径）
        gtaoBlurUniformsComputed = computed(() =>
        {
            const vp = viewport.value;
            const cam = readCameraState(camera, vp);
            const w = Math.max(1, Math.floor(vp[0]));
            const h = Math.max(1, Math.floor(vp[1]));

            void r_scene.revision;
            void r_streamingTick.tick;
            const modelScale = r_scene.modelScale;
            const modelDiagonalWorld = computeModelDiagonalWorld(
                loadStats.decodedAabbMin,
                loadStats.decodedAabbMax,
                modelScale,
            );
            const nearFar = extractPerspectiveNearFar(cam.proj.elements);
            const vals = buildGtaoUniformValues({
                width: w,
                height: h,
                modelDiagonalWorld,
                radiusFactor: r_scene.ssaoRadius,
                intensity: r_scene.ssaoIntensity,
                near: nearFar[0],
                far: nearFar[1],
                proj00: cam.proj.elements[0],
                proj11: cam.proj.elements[5],
            });

            return {
                size: vals.blur.size,
                params: vals.blur.params,
            } as unknown as Record<string, unknown>;
        });

        // 核心冲刺 C：GTAO 2-Mip 深度金字塔 pass uniform
        // depth mip1：size=[mip1W,mip1H,mip0W,mip0H]；AO 2mip：size=[mip0W,mip0H,mip1W,mip1H]
        const buildGtaoMipUniforms = (layout: 'mip1' | 'ao'): Record<string, unknown> =>
        {
            const vp = viewport.value;
            const cam = readCameraState(camera, vp);
            const w = Math.max(1, Math.floor(vp[0]));
            const h = Math.max(1, Math.floor(vp[1]));

            void r_scene.revision;
            void r_streamingTick.tick;
            const modelDiagonalWorld = computeModelDiagonalWorld(
                loadStats.decodedAabbMin,
                loadStats.decodedAabbMax,
                r_scene.modelScale,
            );
            const nearFar = extractPerspectiveNearFar(cam.proj.elements);
            const vals = buildGtaoUniformValues({
                width: w,
                height: h,
                modelDiagonalWorld,
                radiusFactor: r_scene.ssaoRadius,
                intensity: r_scene.ssaoIntensity,
                near: nearFar[0],
                far: nearFar[1],
                proj00: cam.proj.elements[0],
                proj11: cam.proj.elements[5],
            });
            const { mip0, mip1 } = computeGtaoDepthPyramidSizes(w, h);
            const size = layout === 'mip1'
                ? [mip1[0], mip1[1], mip0[0], mip0[1]]
                : [mip0[0], mip0[1], mip1[0], mip1[1]];

            return {
                size: new Float32Array(size),
                params: vals.ao.params,
                camera: vals.ao.camera,
            };
        };

        gtaoDepthMip1UniformsComputed = computed(() => buildGtaoMipUniforms('mip1'));
        gtao2MipUniformsComputed = computed(() => buildGtaoMipUniforms('ao'));

        // #1061 Phase B：逐三角形剔除 uniform（相机 viewProj/视口/阈值/容量/桶起始）
        triUniformsComputed = computed(() =>
        {
            const vp = viewport.value;
            const cam = readCameraState(camera, vp);
            const w = Math.max(1, Math.floor(vp[0]));
            const h = Math.max(1, Math.floor(vp[1]));
            const minPixels = r_scene.triCullMinPixels ?? TRI_CULL_DEFAULT_MIN_PIXELS;
            const backfaceEnabled = r_scene.backfaceCulling !== false;
            const modelScale = r_scene.modelScale;

            void r_scene.revision;
            void r_streamingTick.tick;

            lastTriCullSnapshot = {
                viewProj: new Float32Array(cam.viewProj.elements),
                width: w,
                height: h,
                minPixels,
                backfaceEnabled,
                modelScale,
            };

            return buildTriCullUniformValues({
                viewProj: cam.viewProj.elements,
                width: w,
                height: h,
                minPixels,
                backfaceEnabled,
                modelScale,
                capacity: triCapacity,
                bucketBase: bucketBaseU32,
                instanceTransform: instanceTransformLike,
            });
        });

        // Visibility resolve uniform：视口/相机/缩放/材质槽变化时重算
        visResolveUniformsComputed = computed(() =>
        {
            const vp = viewport.value;
            const cam = readCameraState(camera, vp);
            const w = Math.max(1, Math.floor(vp[0]));
            const h = Math.max(1, Math.floor(vp[1]));
            const tilesX = Math.ceil(w / 8);
            const tilesY = Math.ceil(h / 8);
            const materialCount = Math.max(1, Math.floor(r_scene.materialCount ?? 1));

            // 依赖 revision / streamingTick 以便按需重渲染
            void r_scene.revision;

            void r_streamingTick.tick;
            lastShadeViewProj = new Float32Array(cam.viewProj.elements);
            lastShadeMaterialCount = materialCount;

            return {
                size: new Uint32Array([w, h, tilesX, tilesY]),
                params: new Uint32Array([tilesX * 8, tilesY * 8, materialCount, 0]),
                viewProj: cam.viewProj,
                scale: new Float32Array([r_scene.modelScale, 0, 0, 0]),
                instanceTransform: new Float32Array(instanceTransformVec4),
            };
        });

        visClassifyUniformsComputed = computed(() =>
        {
            const vp = viewport.value;
            const w = Math.max(1, Math.floor(vp[0]));
            const h = Math.max(1, Math.floor(vp[1]));

            return {
                size: new Uint32Array([w, h, Math.ceil(w / 8), Math.ceil(h / 8)]),
            };
        });

        visDebugUniformsComputed = computed(() =>
        {
            const vp = viewport.value;
            const w = Math.max(1, Math.floor(vp[0]));
            const h = Math.max(1, Math.floor(vp[1]));
            const tilesX = Math.ceil(w / 8);
            const tilesY = Math.ceil(h / 8);
            const debugNum = debugModeToNumber(r_scene.debugMode);
            const fullscreenMode = debugNum === 7 ? 1 : (debugNum === 8 ? 2 : (debugNum === 9 ? 3 : 0));

            void r_scene.revision;
            void r_streamingTick.tick;

            return {
                params: new Uint32Array([fullscreenMode, w, h, debugNum]),
                hiz: new Uint32Array([tilesX, tilesY, Math.max(1, hizMipCount(w, h)), 0]),
            };
        });

    }

    /** 构建 #1061 Phase A 的 pass 数据对象（Hi-Z 两阶段 / Visibility Buffer / 调试全屏 / shade 变体）。 */
    function rebuildQualityPasses(w: number, h: number, visEnabled: boolean, mips: number): void
    {
        if (!cullUniformsComputed || !renderUniformsComputed || !visResolveUniformsComputed
            || !visClassifyUniformsComputed || !visDebugUniformsComputed) return;

        const tilesX = Math.ceil(w / 8);
        const tilesY = Math.ceil(h / 8);
        const paddedW = tilesX * 8;
        const paddedH = tilesY * 8;

        tilesXScratch.value = tilesX;
        tilesYScratch.value = tilesY;
        tileWordsU32 = new Uint32Array(Math.max(1, tilesX * tilesY));
        resolvedAttrsF32 = visEnabled
            ? new Float32Array(paddedW * paddedH * VIS_RESOLVED_FLOATS_PER_PIXEL)
            : new Float32Array(VIS_RESOLVED_FLOATS_PER_PIXEL);

        // ---- streaming feedback pass（可选，保持 #1059 路径） ----
        let feedbackPass: ComputePass | null = null;

        if (streamingSetup && streamingSetup.feedbackPassEnabled && streamingSetup.feedbackShaders)
        {
            const feedbackSetup = streamingSetup;
            const feedbackShaders = feedbackSetup.feedbackShaders!;
            const feedbackUniformsComputed = computed(() =>
            {
                // #1059 Phase C：自适应 ring 扩容通过 streamingTick 触发 uniform 重算（params.y = 当前有效槽位数）
                void r_streamingTick.tick;

                return {
                    bucketBase: feedbackSetup.bucketBaseU32,
                    params: new Uint32Array([totalClusters, feedbackSetup.getRingSize(), 0, 0]),
                };
            });
            const feedbackBindings = {
                feedbackSelected: { bufferView: selectedU32 },
                feedbackClusterPage: { bufferView: feedbackSetup.clusterPageU32 },
                feedbackCounters: { bufferView: countersU32 },
                feedbackRing: { bufferView: feedbackSetup.feedbackRingU32 },
                feedbackCount: { bufferView: feedbackSetup.feedbackCountU32 },
                vmFeedbackUniforms: { value: feedbackUniformsComputed },
            } as unknown as BindingResources;
            const feedbackObject: ComputeObject = {
                pipeline: { compute: { code: feedbackShaders.feedback } },
                bindingResources: feedbackBindings,
                workgroups: { workgroupCountX: Math.ceil(totalClusters / 64) },
            };

            feedbackPass = { __type__: 'ComputePass', computeObjects: [feedbackObject] };
        }

        // ---- reset / cull / finalize / finalizeP1 / phase2 / updateOcclusionState ----
        const resetObject: ComputeObject = {
            pipeline: { compute: { code: shaders.reset } },
            bindingResources: { counters: { bufferView: countersU32 } } as unknown as BindingResources,
            workgroups: { workgroupCountX: 1 },
        };
        const visStatsResetObject: ComputeObject = {
            pipeline: { compute: { code: shaders.visibility.resetStats } },
            bindingResources: { visStats: { bufferView: visStatsU32 } } as unknown as BindingResources,
            workgroups: { workgroupCountX: 1 },
        };
        const resetObjects: ComputeObject[] = [resetObject, visStatsResetObject];

        if (streamingSetup && streamingSetup.feedbackPassEnabled && streamingSetup.feedbackShaders)
        {
            const feedbackSetup = streamingSetup;
            const feedbackShaders = feedbackSetup.feedbackShaders!;
            const feedbackClearBindings = {
                feedbackRing: { bufferView: feedbackSetup.feedbackRingU32 },
                feedbackCount: { bufferView: feedbackSetup.feedbackCountU32 },
            } as unknown as BindingResources;

            resetObjects.push({
                pipeline: { compute: { code: feedbackShaders.clear } },
                bindingResources: feedbackClearBindings,
                workgroups: { workgroupCountX: Math.ceil((feedbackSetup.getRingCapacity() + 1) / 64) },
            });
        }
        const resetPass: ComputePass = { __type__: 'ComputePass', computeObjects: resetObjects };

        const cullBindings = {
            vmCullUniforms: { value: cullUniformsComputed },
            clusters: { bufferView: clusterU32 },
            selectedClusters: { bufferView: selectedU32 },
            counters: { bufferView: countersU32 },
            occludedCandidates: { bufferView: occludedCandidatesU32 },
            occlusionState: { bufferView: occlusionStateU32 },
            cameraHistory: { bufferView: cameraHistoryF32 },
            hizPyramid: { bufferView: hizPrevF32 },
        } as unknown as BindingResources;
        // Phase C：簇 cull 的 DispatchIndirect 参数由 GPU 写（clusterDispatchArgs），cull 用 dispatchWorkgroupsIndirect
        const cullDispatchObject: ComputeObject = {
            pipeline: { compute: { code: shaders.clusterDispatchArgs } },
            bindingResources: {
                vmCullUniforms: { value: cullUniformsComputed },
                cullDispatch: { bufferView: cullDispatchU32 },
            } as unknown as BindingResources,
            workgroups: { workgroupCountX: 1 },
        };
        const cullDispatchPass: ComputePass = { __type__: 'ComputePass', computeObjects: [cullDispatchObject] };
        const cullObject: ComputeObject = {
            pipeline: { compute: { code: shaders.cull } },
            bindingResources: cullBindings,
            workgroupsIndirect: { __type__: 'DispatchIndirect', buffer: cullDispatchBuffer, offset: 0 },
        };
        const cullPass: ComputePass = { __type__: 'ComputePass', computeObjects: [cullObject] };

        const finalizeBindings = {
            counters: { bufferView: countersU32 },
            indirect: { bufferView: indirectU32 },
            stats: { bufferView: statsU32 },
        } as unknown as BindingResources;
        const finalizeObject: ComputeObject = {
            pipeline: { compute: { code: shaders.finalize } },
            bindingResources: finalizeBindings,
            workgroups: { workgroupCountX: 1 },
        };
        const finalizePass: ComputePass = { __type__: 'ComputePass', computeObjects: [finalizeObject] };

        const finalizeP1Bindings = {
            counters: { bufferView: countersU32 },
            indirect: { bufferView: indirectP1U32 },
        } as unknown as BindingResources;
        const finalizeP1Object: ComputeObject = {
            pipeline: { compute: { code: shaders.finalizeP1 } },
            bindingResources: finalizeP1Bindings,
            workgroups: { workgroupCountX: 1 },
        };
        const finalizeP1Pass: ComputePass = { __type__: 'ComputePass', computeObjects: [finalizeP1Object] };

        const phase2Bindings = {
            vmCullUniforms: { value: cullUniformsComputed },
            clusters: { bufferView: clusterU32 },
            selectedClusters: { bufferView: selectedU32 },
            counters: { bufferView: countersU32 },
            occludedCandidates: { bufferView: occludedCandidatesU32 },
            hizPyramid: { bufferView: hizCurF32 },
        } as unknown as BindingResources;
        const phase2Object: ComputeObject = {
            pipeline: { compute: { code: shaders.phase2 } },
            bindingResources: phase2Bindings,
            workgroups: { workgroupCountX: Math.max(1, Math.ceil(totalClusters / 64)) },
        };
        const phase2Pass: ComputePass = { __type__: 'ComputePass', computeObjects: [phase2Object] };

        const updateStateBindings = {
            vmCullUniforms: { value: cullUniformsComputed },
            occlusionState: { bufferView: occlusionStateU32 },
            counters: { bufferView: countersU32 },
            cameraHistory: { bufferView: cameraHistoryF32 },
        } as unknown as BindingResources;
        const updateStateObject: ComputeObject = {
            pipeline: { compute: { code: shaders.updateOcclusionState } },
            bindingResources: updateStateBindings,
            workgroups: { workgroupCountX: 1 },
        };
        const updateStatePass: ComputePass = { __type__: 'ComputePass', computeObjects: [updateStateObject] };

        // ---- Hi-Z 双金字塔（storage buffer array<f32>，头部 64 float 元数据 + 各级 maxDepth） ----
        const hizOffsets: number[] = [];
        let hizCursor = HIZ_HEADER_FLOATS;

        for (let m = 0; m < mips; m++)
        {
            hizOffsets.push(hizCursor);
            const s = hizMipSize(w, h, m);

            hizCursor += s.width * s.height;
        }
        const makeHizPasses = (slotF32: Float32Array): ComputePass[] =>
        {
            const passes: ComputePass[] = [];
            const mip0Object: ComputeObject = {
                pipeline: { compute: { code: shaders.hiz.mip0 } },
                bindingResources: {
                    vmHizUniforms: {
                        value: {
                            srcW: w,
                            srcH: h,
                            dstW: w,
                            dstH: h,
                            srcOffset: 0,
                            dstOffset: hizOffsets[0],
                            mip: 0,
                            mipCount: mips,
                        },
                    },
                    hizDepth_texture: { texture: depthTexture },
                    hizPyramid: { bufferView: slotF32 },
                } as unknown as BindingResources,
                workgroups: { workgroupCountX: Math.max(1, Math.ceil(w / 8)), workgroupCountY: Math.max(1, Math.ceil(h / 8)) },
            };

            passes.push({ __type__: 'ComputePass', computeObjects: [mip0Object] });

            for (let m = 1; m < mips; m++)
            {
                const src = hizMipSize(w, h, m - 1);
                const dst = hizMipSize(w, h, m);
                const reduceObject: ComputeObject = {
                    pipeline: { compute: { code: shaders.hiz.reduce } },
                    bindingResources: {
                        vmHizUniforms: {
                            value: {
                                srcW: src.width,
                                srcH: src.height,
                                dstW: dst.width,
                                dstH: dst.height,
                                srcOffset: hizOffsets[m - 1],
                                dstOffset: hizOffsets[m],
                                mip: m,
                                mipCount: mips,
                            },
                        },
                        hizPyramid: { bufferView: slotF32 },
                    } as unknown as BindingResources,
                    workgroups: {
                        workgroupCountX: Math.max(1, Math.ceil(dst.width / 8)),
                        workgroupCountY: Math.max(1, Math.ceil(dst.height / 8)),
                    },
                };

                passes.push({ __type__: 'ComputePass', computeObjects: [reduceObject] });
            }

            return passes;
        };
        const hizPrevPasses = makeHizPasses(hizPrevF32);
        const hizCurPasses = makeHizPasses(hizCurF32);

        // ---- 深度预通道（阶段一可见簇 → depthView，无颜色附件） ----
        const depthBindings = {
            vmRenderUniforms: { value: renderUniformsComputed },
            clusters: { bufferView: clusterU32 },
            selectedClusters: { bufferView: selectedU32 },
            vertexPos: { bufferView: vertexPos },
            vertexNormal: { bufferView: vertexNormal },
            indices: { bufferView: indices },
        } as unknown as BindingResources;
        const depthPipeline = {
            label: 'VirtualMeshDepthPrepass',
            vertex: { code: shaders.visibility.depthVertex },
            primitive: { topology: 'triangle-list' as const, cullFace: 'back' as const, frontFace: 'ccw' as const },
            depthStencil: { depthWriteEnabled: true, depthCompare: 'less' as const },
        };
        const depthPrepassObjects: RenderObject[] = [];

        for (let b = 0; b < 4; b++)
        {
            depthPrepassObjects.push({
                pipeline: depthPipeline,
                indices: indicesBuffer,
                draw: { __type__: 'DrawIndexedIndirect', buffer: indirectP1Buffer, offset: b * 20 } as DrawIndexedIndirect,
                bindingResources: depthBindings,
            });
        }
        const depthPrepassPass: RenderPass = {
            __type__: 'RenderPass',
            descriptor: {
                label: 'VirtualMeshDepthPrepass',
                colorAttachments: [],
                depthStencilAttachment: {
                    view: depthView,
                    depthClearValue: 1,
                    depthLoadOp: 'clear',
                    depthStoreOp: 'store',
                },
            },
            renderPassObjects: depthPrepassObjects,
        };

        // ---- #1061 Phase B：阴影 / 逐三角形剔除 / 后处理开关（由场景响应式字段与 PBR 材质决定） ----
        if (pbrMaterial) ensurePbrUniforms();
        // VM Studio PBR 公平对比模式：优先于 PBR 贴图/阴影/后处理/逐三角形剔除/IBL/MSAA；
        // 这些高级画质路径仅在非 Studio 模式保留。
        const studioScene = r_scene.studioPbr === true;
        const studioShaded = studioScene && debugModeToNumber(r_scene.debugMode) === 0;
        const pbrMaterialNow = studioScene ? null : pbrMaterial;
        const shadowsActive = pbrMaterialNow != null && r_scene.shadows === true;
        const postActive = pbrMaterialNow != null && r_scene.postProcess !== false;
        const triCullActive = pbrMaterialNow != null && r_scene.triangleCulling === true;
        const preserveBg = r_scene.preserveBackground === true;
        const overlayColor = shadeOverlay || preserveBg;
        void r_phaseC.version;
        const sharedShadowNow = resolveCurrentSharedShadow();
        const antiAliasing = parseAntiAliasing(r_scene.antiAliasing);
        // MSAA 4×：有后处理链时 resolve 到 HDR 目标再混合背景；无后处理且需保留主 pass 背景时回退关闭
        const msaaActive = pbrMaterialNow != null && isMsaaAntiAliasing(antiAliasing) && (!overlayColor || postActive);
        const envCube = pbrMaterialNow ? getEnvironmentCube() : null;

        if (envCube)
        {
            lastEnvironmentCubeFaceSize = envCube.faceSize;
        }

        // ---- pass 列表：基线（关闭遮挡剔除，行为与 M1 一致）/ 两阶段遮挡剔除 + [阴影, 逐三角形剔除] 追加 ----
        const extraCullPasses: PassEncoder[] = [];

        if (shadowsActive && shadowUniformsComputed && !(sharedShadowNow && !sharedShadowNow.writeIntoSharedMap))
        {
            const shadowPipeline = {
                label: 'VirtualMeshShadow',
                vertex: { code: shaders.shadowVertex },
                primitive: { topology: 'triangle-list' as const, cullFace: 'back' as const, frontFace: 'ccw' as const },
                depthStencil: { depthWriteEnabled: true, depthCompare: 'less' as const },
            };
            const shadowBindings = {
                vmShadowUniforms: { value: shadowUniformsComputed },
                clusters: { bufferView: clusterU32 },
                selectedClusters: { bufferView: selectedU32 },
                vertexPos: { bufferView: vertexPos },
                indices: { bufferView: indices },
            } as unknown as BindingResources;
            const shadowObjects: RenderObject[] = [];

            for (let b = 0; b < 4; b++)
            {
                shadowObjects.push({
                    pipeline: shadowPipeline,
                    indices: indicesBuffer,
                    draw: { __type__: 'DrawIndexedIndirect', buffer: indirectBuffer, offset: b * 20 } as DrawIndexedIndirect,
                    bindingResources: shadowBindings,
                });
            }
            // Phase C：共享阴影图写入（load/store，追加虚拟几何深度到主场景阴影图）；否则写自有 1024² 阴影图
            const sharedWrite = sharedShadowNow && sharedShadowNow.writeIntoSharedMap;
            extraCullPasses.push({
                __type__: 'RenderPass',
                descriptor: {
                    label: sharedWrite ? 'VirtualMeshSharedShadowAppend' : 'VirtualMeshShadow',
                    colorAttachments: [],
                    depthStencilAttachment: sharedWrite
                        ? {
                            view: { texture: sharedShadowNow!.texture },
                            depthLoadOp: 'load' as const,
                            depthStoreOp: 'store' as const,
                        }
                        : {
                            view: shadowView,
                            depthClearValue: 1,
                            depthLoadOp: 'clear' as const,
                            depthStoreOp: 'store' as const,
                        },
                },
                renderPassObjects: shadowObjects,
            } as RenderPass);
        }

        if (triCullActive && triUniformsComputed)
        {
            ensureVisibleTris();
            const triResetObject: ComputeObject = {
                pipeline: { compute: { code: shaders.triCull.reset } },
                bindingResources: { triStats: { bufferView: triStatsU32 } } as unknown as BindingResources,
                workgroups: { workgroupCountX: 1 },
            };
            // Phase C：GPU 读 4 桶选中簇计数写 DispatchIndirect 参数 → triCull.cull 以 dispatchWorkgroupsIndirect 执行
            const triDispatchArgsObject: ComputeObject = {
                pipeline: { compute: { code: shaders.triCull.dispatchArgs } },
                bindingResources: {
                    counters: { bufferView: countersU32 },
                    triDispatchArgs: { bufferView: triDispatchU32 },
                } as unknown as BindingResources,
                workgroups: { workgroupCountX: 1 },
            };
            const triCullObject: ComputeObject = {
                pipeline: { compute: { code: shaders.triCull.cull } },
                bindingResources: {
                    vmTriCullUniforms: { value: triUniformsComputed },
                    clusters: { bufferView: clusterU32 },
                    selectedClusters: { bufferView: selectedU32 },
                    vertexPos: { bufferView: vertexPos },
                    counters: { bufferView: countersU32 },
                    indices: { bufferView: indices },
                    visibleTris: { bufferView: visibleTrisU32 },
                    triStats: { bufferView: triStatsU32 },
                } as unknown as BindingResources,
                workgroupsIndirect: { __type__: 'DispatchIndirect', buffer: triDispatchBuffer, offset: 0 },
            };
            const triFinalizeObject: ComputeObject = {
                pipeline: { compute: { code: shaders.triCull.finalize } },
                bindingResources: {
                    vmTriCullUniforms: { value: triUniformsComputed },
                    triStats: { bufferView: triStatsU32 },
                    triArgs: { bufferView: triArgsU32 },
                } as unknown as BindingResources,
                workgroups: { workgroupCountX: 1 },
            };

            extraCullPasses.push({ __type__: 'ComputePass', computeObjects: [triResetObject] } as ComputePass);
            extraCullPasses.push({ __type__: 'ComputePass', computeObjects: [triDispatchArgsObject] } as ComputePass);
            extraCullPasses.push({ __type__: 'ComputePass', computeObjects: [triCullObject] } as ComputePass);
            extraCullPasses.push({ __type__: 'ComputePass', computeObjects: [triFinalizeObject] } as ComputePass);
        }

        const baselineList: PassEncoder[] = [resetPass, cullDispatchPass, cullPass, finalizePass, updateStatePass];

        for (const p of extraCullPasses) baselineList.push(p);
        if (feedbackPass) baselineList.push(feedbackPass);
        baselineCullPassList = baselineList;

        const occlusionList: PassEncoder[] = [resetPass, cullDispatchPass];

        for (let i = 0; i < hizPrevPasses.length; i++) occlusionList.push(hizPrevPasses[i]);
        occlusionList.push(cullPass);
        occlusionList.push(finalizeP1Pass);
        occlusionList.push(depthPrepassPass);
        for (let i = 0; i < hizCurPasses.length; i++) occlusionList.push(hizCurPasses[i]);
        occlusionList.push(phase2Pass);
        // updateOcclusionState 在 finalize 前运行，使本帧 HIZ_APPLIED 计数进入 stats 快照
        occlusionList.push(updateStatePass);
        occlusionList.push(finalizePass);
        for (const p of extraCullPasses) occlusionList.push(p);
        if (feedbackPass) occlusionList.push(feedbackPass);
        occlusionCullPassList = occlusionList;

        // ---- shade（基线 / 遮挡剔除深度 load 变体）与全屏调试可视化 ----
        const shadowTextureForSampling = sharedShadowNow ? sharedShadowNow.texture : shadowTexture;
        const environmentCubeView: TextureView | null = envCube
            ? { texture: envCube.texture, dimension: 'cube', arrayLayerCount: 6, label: 'VirtualMeshEnvironmentCubeView' }
            : null;
        const pbrBindings: Record<string, unknown> = pbrMaterialNow && pbrUniformsComputed && shadowUniformsComputed && environmentCubeView
            ? {
                vmPbrMaterialUniforms: { value: pbrUniformsComputed },
                baseColorTexture_texture: { texture: pbrMaterialNow.textures.baseColor },
                baseColorTexture: pbrSampler,
                normalTexture_texture: { texture: pbrMaterialNow.textures.normal },
                normalTexture: pbrSampler,
                ormTexture_texture: { texture: pbrMaterialNow.textures.orm },
                ormTexture: pbrSampler,
                ormGTexture_texture: { texture: pbrMaterialNow.ormSplit?.g ?? getPbrWhiteTexture() },
                ormGTexture: pbrSampler,
                ormBTexture_texture: { texture: pbrMaterialNow.ormSplit?.b ?? getPbrWhiteTexture() },
                ormBTexture: pbrSampler,
                emissiveTexture_texture: { texture: pbrMaterialNow.textures.emissive },
                emissiveTexture: pbrSampler,
                vmShadowUniforms: { value: shadowUniformsComputed },
                shadowMap_texture: { texture: shadowTextureForSampling },
                shadowMap: shadowSampler,
                environmentCube_texture: environmentCubeView,
                environmentCube: cubeSampler,
            }
            : {};
        const shadeBindings = {
            vmRenderUniforms: { value: renderUniformsComputed },
            clusters: { bufferView: clusterU32 },
            selectedClusters: { bufferView: selectedU32 },
            vertexPos: { bufferView: vertexPos },
            vertexNormal: { bufferView: vertexNormal },
            indices: { bufferView: indices },
            ...pbrBindings,
        } as unknown as BindingResources;
        const triShadeBindings = {
            vmRenderUniforms: { value: renderUniformsComputed },
            clusters: { bufferView: clusterU32 },
            vertexPos: { bufferView: vertexPos },
            vertexNormal: { bufferView: vertexNormal },
            indices: { bufferView: indices },
            visibleTris: { bufferView: visibleTrisU32 },
            ...pbrBindings,
        } as unknown as BindingResources;
        const shadeShader = studioShaded ? shaders.studio : (pbrMaterialNow ? shaders.pbr : shaders.shade);
        const shadeLabelTag = studioShaded ? 'Studio' : (pbrMaterialNow ? 'Pbr' : '');
        const shadePipelineBaseline = {
            label: `VirtualMesh${shadeLabelTag}Shade`,
            vertex: { code: shadeShader.vertex },
            fragment: { code: shadeShader.fragment },
            primitive: { topology: 'triangle-list' as const, cullFace: 'back' as const, frontFace: 'ccw' as const },
            depthStencil: { depthWriteEnabled: true, depthCompare: 'less' as const },
        };
        // 共享场景深度时：遮挡剔除路径也写深度（`less`），使后续虚拟几何组件按深度正确遮挡；
        // 未共享时保持原 `less-equal` + 不写深度（内部深度预通道已写）。
        // Phase C：MSAA 4× 使用独立 4× 深度附件（clear），遮挡路径改用写深度 `less` 管线。
        const shadePipelineOcclusion = {
            label: `VirtualMesh${shadeLabelTag}ShadeOcclusion`,
            vertex: { code: shadeShader.vertex },
            fragment: { code: shadeShader.fragment },
            primitive: { topology: 'triangle-list' as const, cullFace: 'back' as const, frontFace: 'ccw' as const },
            depthStencil: overlayDepth || msaaActive
                ? { depthWriteEnabled: true, depthCompare: 'less' as const }
                : { depthWriteEnabled: false, depthCompare: 'less-equal' as const },
        };
        const pbrTriPipelineBaseline = pbrMaterialNow
            ? {
                label: 'VirtualMeshPbrTriShade',
                vertex: { code: shaders.pbrTri.vertex },
                fragment: { code: shaders.pbrTri.fragment },
                primitive: { topology: 'triangle-list' as const, cullFace: 'none' as const, frontFace: 'ccw' as const },
                depthStencil: { depthWriteEnabled: true, depthCompare: 'less' as const },
            }
            : shadePipelineBaseline;
        const pbrTriPipelineOcclusion = pbrMaterialNow
            ? {
                label: 'VirtualMeshPbrTriShadeOcclusion',
                vertex: { code: shaders.pbrTri.vertex },
                fragment: { code: shaders.pbrTri.fragment },
                primitive: { topology: 'triangle-list' as const, cullFace: 'none' as const, frontFace: 'ccw' as const },
                depthStencil: overlayDepth || msaaActive
                    ? { depthWriteEnabled: true, depthCompare: 'less' as const }
                    : { depthWriteEnabled: false, depthCompare: 'less-equal' as const },
            }
            : shadePipelineOcclusion;
        // VM Studio 对比模式：屏幕空间天空（目标在网格之后以 depthCompare less-equal、不写深度绘制全屏三角形）
        const studioSkyPipeline = studioScene
            ? {
                label: 'VirtualMeshStudioSky',
                vertex: { code: shaders.studioSky.vertex },
                fragment: { code: shaders.studioSky.fragment },
                primitive: { topology: 'triangle-list' as const, cullFace: 'none' as const, frontFace: 'ccw' as const },
                depthStencil: { depthWriteEnabled: false, depthCompare: 'less-equal' as const },
            }
            : null;
        const studioSkyObject: RenderObject | null = studioSkyPipeline
            ? {
                pipeline: studioSkyPipeline,
                draw: { __type__: 'DrawVertex', vertexCount: 3, instanceCount: 1 } as unknown as RenderObject['draw'],
            }
            : null;
        const makeClusterShadeObjects = (pipeline: RenderPipeline): RenderObject[] =>
        {
            const objects: RenderObject[] = [];

            for (let b = 0; b < 4; b++)
            {
                objects.push({
                    pipeline,
                    indices: indicesBuffer,
                    draw: { __type__: 'DrawIndexedIndirect', buffer: indirectBuffer, offset: b * 20 } as DrawIndexedIndirect,
                    bindingResources: shadeBindings,
                });
            }
            if (studioSkyObject) objects.push(studioSkyObject);

            return objects;
        };
        const makeTriShadeObjects = (pipeline: RenderPipeline): RenderObject[] => [{
            pipeline,
            draw: { __type__: 'DrawIndirect', buffer: triArgsBuffer, offset: 0 } as unknown as RenderObject['draw'],
            bindingResources: triShadeBindings,
        }];
        const bgClearValue: [number, number, number, number] = studioScene
            ? [
                VM_STUDIO_PBR_CONSTANTS.clearColor[0],
                VM_STUDIO_PBR_CONSTANTS.clearColor[1],
                VM_STUDIO_PBR_CONSTANTS.clearColor[2],
                VM_STUDIO_PBR_CONSTANTS.clearColor[3],
            ]
            : [
                VIRTUAL_MESH_BACKGROUND[0],
                VIRTUAL_MESH_BACKGROUND[1],
                VIRTUAL_MESH_BACKGROUND[2],
                VIRTUAL_MESH_BACKGROUND[3],
            ];
        /** 深附件：共享场景深度（load + store，永不清理）/ MSAA 4× 深度（clear）/ 运行时自有 depth32float */
        const makeShadeDepthAttachment = (depthLoad: 'clear' | 'load') =>
        {
            if (msaaActive)
            {
                return {
                    view: msaaDepthView,
                    depthClearValue: 1,
                    depthLoadOp: 'clear' as const,
                    depthStoreOp: 'store' as const,
                };
            }
            if (overlayDepth)
            {
                return {
                    view: overlayDepth.view,
                    depthLoadOp: 'load' as const,
                    depthStoreOp: 'store' as const,
                    ...(overlayDepth.hasStencil ? { stencilLoadOp: 'load' as const, stencilStoreOp: 'store' as const } : {}),
                };
            }

            return depthLoad === 'clear'
                ? { view: depthView, depthClearValue: 1, depthLoadOp: 'clear' as const, depthStoreOp: 'store' as const }
                : { view: depthView, depthLoadOp: 'load' as const, depthStoreOp: 'store' as const };
        };
        const makeShadePass = (
            label: string,
            pipeline: RenderPipeline,
            depthLoad: 'clear' | 'load',
            options: { readonly objects: RenderObject[]; readonly hdrTarget: boolean },
        ): RenderPass => ({
            __type__: 'RenderPass',
            descriptor: {
                label,
                colorAttachments: [options.hdrTarget
                    ? {
                        view: hdrView,
                        clearValue: [0, 0, 0, 0] as [number, number, number, number],
                        loadOp: 'clear' as const,
                        storeOp: 'store' as const,
                    }
                    : {
                        view: canvasView,
                        clearValue: bgClearValue,
                        loadOp: overlayColor ? 'load' as const : 'clear' as const,
                        storeOp: 'store' as const,
                    }],
                depthStencilAttachment: makeShadeDepthAttachment(depthLoad),
                ...(msaaActive ? { sampleCount: 4 as const } : {}),
                ...(enableTimestamp ? { timestampQuery } : {}),
            },
            renderPassObjects: options.objects,
        });
        const hdrTargetMode = pbrMaterialNow != null; // Studio 模式直写非 sRGB 画布（无 HDR/后处理）
        const shadePassBaseline = makeShadePass('VirtualMeshShade', shadePipelineBaseline, 'clear', {
            objects: makeClusterShadeObjects(shadePipelineBaseline),
            hdrTarget: hdrTargetMode && postActive,
        });
        const shadePassOcclusion = makeShadePass('VirtualMeshShadeOcclusion', shadePipelineOcclusion, msaaActive ? 'clear' : 'load', {
            objects: makeClusterShadeObjects(shadePipelineOcclusion),
            hdrTarget: hdrTargetMode && postActive,
        });

        // ---- 核心冲刺 C：GTAO 2-Mip + LDS（默认）/ 核心冲刺 A 片段路径（`gtaoMode='legacy'` 回退） ----
        const aoActive = pbrMaterialNow != null && postActive && r_scene.ssao === true && !msaaActive && !overlayDepth;
        const gtaoModeNow = parseGtaoMode(r_scene.gtaoMode);
        const aoPassList: PassEncoder[] = [];

        if (aoActive && gtaoUniformsComputed && gtaoBlurUniformsComputed)
        {
            const fullscreenPrimitive = { topology: 'triangle-list' as const, cullFace: 'none' as const, frontFace: 'ccw' as const };
            const fullscreenDraw = { __type__: 'DrawVertex', vertexCount: 3, instanceCount: 1 } as unknown as RenderObject['draw'];

            if (gtaoModeNow === '2mip' && gtaoDepthMip1UniformsComputed && gtao2MipUniformsComputed)
            {
                const depth0Object: RenderObject = {
                    pipeline: {
                        label: 'VirtualMeshGtaoDepthMip0',
                        vertex: { code: shaders.gtao2Mip.depthMip0Vertex },
                        fragment: { code: shaders.gtao2Mip.depthMip0Fragment },
                        primitive: fullscreenPrimitive,
                    },
                    draw: fullscreenDraw,
                    bindingResources: {
                        vmGtaoUniforms: { value: gtaoUniformsComputed },
                        depthTexture_texture: { texture: depthTexture },
                    } as unknown as BindingResources,
                };
                const depth0Pass: RenderPass = {
                    __type__: 'RenderPass',
                    descriptor: {
                        label: 'VirtualMeshGtaoDepthMip0',
                        colorAttachments: [{
                            view: aoDepthMip0View,
                            clearValue: [0, 0, 0, 0] as [number, number, number, number],
                            loadOp: 'clear' as const,
                            storeOp: 'store' as const,
                        }],
                    },
                    renderPassObjects: [depth0Object],
                };
                const depth1Object: RenderObject = {
                    pipeline: {
                        label: 'VirtualMeshGtaoDepthMip1',
                        vertex: { code: shaders.gtao2Mip.depthMip1Vertex },
                        fragment: { code: shaders.gtao2Mip.depthMip1Fragment },
                        primitive: fullscreenPrimitive,
                    },
                    draw: fullscreenDraw,
                    bindingResources: {
                        vmGtaoUniforms: { value: gtaoDepthMip1UniformsComputed },
                        depthMip0_texture: { texture: aoDepthMip0Texture },
                    } as unknown as BindingResources,
                };
                const depth1Pass: RenderPass = {
                    __type__: 'RenderPass',
                    descriptor: {
                        label: 'VirtualMeshGtaoDepthMip1',
                        colorAttachments: [{
                            view: aoDepthMip1View,
                            clearValue: [0, 0, 0, 0] as [number, number, number, number],
                            loadOp: 'clear' as const,
                            storeOp: 'store' as const,
                        }],
                    },
                    renderPassObjects: [depth1Object],
                };
                const ao2MipObject: RenderObject = {
                    pipeline: {
                        label: 'VirtualMeshGtao2Mip',
                        vertex: { code: shaders.gtao2Mip.aoVertex },
                        fragment: { code: shaders.gtao2Mip.aoFragment },
                        primitive: fullscreenPrimitive,
                    },
                    draw: fullscreenDraw,
                    bindingResources: {
                        vmGtaoUniforms: { value: gtao2MipUniformsComputed },
                        depthMip0_texture: { texture: aoDepthMip0Texture },
                        depthMip1_texture: { texture: aoDepthMip1Texture },
                    } as unknown as BindingResources,
                };
                const ao2MipPass: RenderPass = {
                    __type__: 'RenderPass',
                    descriptor: {
                        label: 'VirtualMeshGtao2Mip',
                        colorAttachments: [{
                            view: aoViewA,
                            clearValue: [1, 0, 0, 1] as [number, number, number, number],
                            loadOp: 'clear' as const,
                            storeOp: 'store' as const,
                        }],
                    },
                    renderPassObjects: [ao2MipObject],
                };
                const [aoWNow, aoHNow] = computeGtaoHalfResolution(w, h);
                const blurObject: ComputeObject = {
                    pipeline: { compute: { code: shaders.gtao2Mip.blurCompute } },
                    bindingResources: {
                        vmGtaoBlurUniforms: { value: gtaoBlurUniformsComputed },
                        aoSrc_texture: { texture: aoTextureA },
                        aoOut: { texture: aoTextureB },
                    } as unknown as BindingResources,
                    workgroups: {
                        workgroupCountX: Math.max(1, Math.ceil(aoWNow / 8)),
                        workgroupCountY: Math.max(1, Math.ceil(aoHNow / 8)),
                    },
                };
                const blurPass: ComputePass = { __type__: 'ComputePass', computeObjects: [blurObject] };

                aoPassList.push(depth0Pass, depth1Pass, ao2MipPass, blurPass);
            }
            else
            {
                const aoPipeline = {
                    label: 'VirtualMeshGtao',
                    vertex: { code: shaders.gtao.vertex },
                    fragment: { code: shaders.gtao.aoFragment },
                    primitive: fullscreenPrimitive,
                };
                const aoBlurPipeline = {
                    label: 'VirtualMeshGtaoBlur',
                    vertex: { code: shaders.gtao.blurVertex },
                    fragment: { code: shaders.gtao.blurFragment },
                    primitive: fullscreenPrimitive,
                };
                const aoObject: RenderObject = {
                    pipeline: aoPipeline,
                    draw: fullscreenDraw,
                    bindingResources: {
                        vmGtaoUniforms: { value: gtaoUniformsComputed },
                        depthTexture_texture: { texture: depthTexture },
                    } as unknown as BindingResources,
                };
                const aoBlurObject: RenderObject = {
                    pipeline: aoBlurPipeline,
                    draw: fullscreenDraw,
                    bindingResources: {
                        vmGtaoBlurUniforms: { value: gtaoBlurUniformsComputed },
                        aoSrc_texture: { texture: aoTextureA },
                    } as unknown as BindingResources,
                };
                const legacyAoPass: RenderPass = {
                    __type__: 'RenderPass',
                    descriptor: {
                        label: 'VirtualMeshGtao',
                        colorAttachments: [{
                            view: aoViewA,
                            clearValue: [1, 0, 0, 1] as [number, number, number, number],
                            loadOp: 'clear' as const,
                            storeOp: 'store' as const,
                        }],
                    },
                    renderPassObjects: [aoObject],
                };
                const legacyBlurPass: RenderPass = {
                    __type__: 'RenderPass',
                    descriptor: {
                        label: 'VirtualMeshGtaoBlur',
                        colorAttachments: [{
                            view: aoViewB,
                            clearValue: [1, 0, 0, 1] as [number, number, number, number],
                            loadOp: 'clear' as const,
                            storeOp: 'store' as const,
                        }],
                    },
                    renderPassObjects: [aoBlurObject],
                };

                aoPassList.push(legacyAoPass, legacyBlurPass);
            }
        }

        // ---- #1061 Phase B：HDR 后处理全屏 pass（PBR 路径） ----
        let postPass: RenderPass | null = null;

        if (postActive && postUniformsComputed)
        {
            const postPipeline = {
                label: 'VirtualMeshPostProcess',
                vertex: { code: shaders.post.vertex },
                fragment: {
                    code: shaders.post.fragment,
                    targets: [{
                        blend: {
                            color: { srcFactor: 'src-alpha' as const, dstFactor: 'one-minus-src-alpha' as const, operation: 'add' as const },
                            alpha: { srcFactor: 'one' as const, dstFactor: 'one-minus-src-alpha' as const, operation: 'add' as const },
                        },
                    }],
                },
                primitive: { topology: 'triangle-list' as const, cullFace: 'none' as const, frontFace: 'ccw' as const },
            };
            const postBindings = {
                vmPostUniforms: { value: postUniformsComputed },
                hdrTexture_texture: { texture: hdrTexture },
                hdrTexture: postSampler,
                // 核心冲刺 A：GTAO 半分辨率 AO（双边去噪后）线性采样；关闭时仍绑定（1×1/半分辨率有效纹理，if 内不乘）
                aoTexture_texture: { texture: aoTextureB },
                aoTexture: aoSampler,
            } as unknown as BindingResources;
            const postObject: RenderObject = {
                pipeline: postPipeline,
                draw: { __type__: 'DrawVertex', vertexCount: 3, instanceCount: 1 } as unknown as RenderObject['draw'],
                bindingResources: postBindings,
            };
            const postColorAttachment = overlayColor
                ? { view: canvasView, clearValue: bgClearValue, loadOp: 'load' as const, storeOp: 'store' as const }
                : { view: canvasView, clearValue: bgClearValue, loadOp: 'clear' as const, storeOp: 'store' as const };

            postPass = {
                __type__: 'RenderPass',
                descriptor: {
                    label: 'VirtualMeshPostProcess',
                    colorAttachments: [postColorAttachment],
                    ...(enableTimestamp ? { timestampQuery } : {}),
                },
                renderPassObjects: [postObject],
            };
        }
        const aoPasses: readonly PassEncoder[] = aoPassList;
        const withPost = (pass: PassEncoder): PassEncoder[] => (
            postActive && postPass ? [pass, ...aoPasses, postPass] : [pass]
        );
        let pbrBaselinePasses: readonly PassEncoder[] | null = null;
        let pbrOcclusionPasses: readonly PassEncoder[] | null = null;
        let pbrTriBaselinePasses: readonly PassEncoder[] | null = null;
        let pbrTriOcclusionPasses: readonly PassEncoder[] | null = null;

        if (pbrMaterialNow || studioScene)
        {
            const primaryLabel = studioScene ? 'VirtualMeshStudioShade' : 'VirtualMeshPbrShade';
            const primaryOcclusionLabel = studioScene ? 'VirtualMeshStudioShadeOcclusion' : 'VirtualMeshPbrShadeOcclusion';
            const pbrPassBaseline = makeShadePass(primaryLabel, shadePipelineBaseline, 'clear', {
                objects: makeClusterShadeObjects(shadePipelineBaseline),
                hdrTarget: postActive,
            });
            const pbrPassOcclusion = makeShadePass(primaryOcclusionLabel, shadePipelineOcclusion, 'load', {
                objects: makeClusterShadeObjects(shadePipelineOcclusion),
                hdrTarget: postActive,
            });

            pbrBaselinePasses = withPost(pbrPassBaseline);
            pbrOcclusionPasses = withPost(pbrPassOcclusion);
            if (triCullActive)
            {
                const triPassBaseline = makeShadePass('VirtualMeshPbrTriShade', pbrTriPipelineBaseline, 'clear', {
                    objects: makeTriShadeObjects(pbrTriPipelineBaseline),
                    hdrTarget: postActive,
                });
                const triPassOcclusion = makeShadePass('VirtualMeshPbrTriShadeOcclusion', pbrTriPipelineOcclusion, msaaActive ? 'clear' : 'load', {
                    objects: makeTriShadeObjects(pbrTriPipelineOcclusion),
                    hdrTarget: postActive,
                });

                pbrTriBaselinePasses = withPost(triPassBaseline);
                pbrTriOcclusionPasses = withPost(triPassOcclusion);
            }
        }

        const debugPipeline = {
            label: 'VirtualMeshDebugFullscreen',
            vertex: { code: shaders.visibility.debugVertex },
            fragment: { code: shaders.visibility.debugFragment },
            primitive: { topology: 'triangle-list' as const, cullFace: 'none' as const, frontFace: 'ccw' as const },
            depthStencil: { depthWriteEnabled: false, depthCompare: 'always' as const },
        };
        const debugBindings = {
            vmVisDebugUniforms: { value: visDebugUniformsComputed },
            debugVisTex_texture: { texture: visTexture },
            tileWords: { bufferView: tileWordsU32 },
            hizPyramid: { bufferView: hizCurF32 },
        } as unknown as BindingResources;
        const fullscreenObject: RenderObject = {
            pipeline: debugPipeline,
            draw: { __type__: 'DrawVertex', vertexCount: 3, instanceCount: 1 } as unknown as RenderObject['draw'],
            bindingResources: debugBindings,
        };
        const fullscreenPass: RenderPass = {
            __type__: 'RenderPass',
            descriptor: {
                label: 'VirtualMeshDebugFullscreen',
                colorAttachments: [{
                    view: canvasView,
                    clearValue: [
                        VIRTUAL_MESH_BACKGROUND[0],
                        VIRTUAL_MESH_BACKGROUND[1],
                        VIRTUAL_MESH_BACKGROUND[2],
                        VIRTUAL_MESH_BACKGROUND[3],
                    ],
                    loadOp: overlayColor ? 'load' : 'clear',
                    storeOp: 'store',
                }],
                depthStencilAttachment: makeShadeDepthAttachment('clear'),
                ...(enableTimestamp ? { timestampQuery } : {}),
            },
            renderPassObjects: [fullscreenObject],
        };

        // ---- Visibility pass（r32uint）+ 8×8 tile classify + deferred resolve ----
        const visBindings = {
            vmRenderUniforms: { value: renderUniformsComputed },
            clusters: { bufferView: clusterU32 },
            selectedClusters: { bufferView: selectedU32 },
            vertexPos: { bufferView: vertexPos },
            vertexNormal: { bufferView: vertexNormal },
            indices: { bufferView: indices },
            visStats: { bufferView: visStatsU32 },
        } as unknown as BindingResources;
        const visPipeline = {
            label: 'VirtualMeshVisibility',
            vertex: { code: shaders.visibility.vertex },
            fragment: { code: shaders.visibility.fragment },
            primitive: { topology: 'triangle-list' as const, cullFace: 'back' as const, frontFace: 'ccw' as const },
            depthStencil: { depthWriteEnabled: true, depthCompare: 'less' as const },
        };
        const visRenderObjects: RenderObject[] = [];

        for (let b = 0; b < 4; b++)
        {
            visRenderObjects.push({
                pipeline: visPipeline,
                indices: indicesBuffer,
                draw: { __type__: 'DrawIndexedIndirect', buffer: indirectBuffer, offset: b * 20 } as DrawIndexedIndirect,
                bindingResources: visBindings,
            });
        }
        const visPass: RenderPass = {
            __type__: 'RenderPass',
            descriptor: {
                label: 'VirtualMeshVisibility',
                colorAttachments: [{
                    view: visView,
                    clearValue: [0, 0, 0, 0],
                    loadOp: 'clear',
                    storeOp: 'store',
                }],
                depthStencilAttachment: {
                    view: visDepthView,
                    depthClearValue: 1,
                    depthLoadOp: 'clear',
                    depthStoreOp: 'store',
                },
            },
            renderPassObjects: visRenderObjects,
        };

        const classifyObject: ComputeObject = {
            pipeline: { compute: { code: shaders.visibility.classify } },
            bindingResources: {
                vmVisClassifyUniforms: { value: visClassifyUniformsComputed },
                visTex_texture: { texture: visTexture },
                tileWords: { bufferView: tileWordsU32 },
            } as unknown as BindingResources,
            workgroups: { workgroupCountX: Math.max(1, Math.ceil((tilesX * tilesY) / 64)) },
        };
        const classifyPass: ComputePass = { __type__: 'ComputePass', computeObjects: [classifyObject] };

        const resolveObject: ComputeObject = {
            pipeline: { compute: { code: shaders.visibility.resolve } },
            bindingResources: {
                vmVisResolveUniforms: { value: visResolveUniformsComputed },
                visTex_texture: { texture: visTexture },
                tileWords: { bufferView: tileWordsU32 },
                clusterWords: { bufferView: clusterU32 },
                vertexPos: { bufferView: vertexPos },
                vertexNormal: { bufferView: vertexNormal },
                indices: { bufferView: indices },
                resolvedAttrs: { bufferView: resolvedAttrsF32 },
            } as unknown as BindingResources,
            workgroups: { workgroupCountX: Math.max(1, tilesX), workgroupCountY: Math.max(1, tilesY) },
        };
        const resolvePass: ComputePass = { __type__: 'ComputePass', computeObjects: [resolveObject] };

        qualityShadePasses = {
            baseline: shadePassBaseline,
            occlusion: shadePassOcclusion,
            fullscreen: fullscreenPass,
            visPass,
            classifyPass,
            resolvePass,
            pbrBaseline: pbrBaselinePasses,
            pbrOcclusion: pbrOcclusionPasses,
            pbrTriBaseline: pbrTriBaselinePasses,
            pbrTriOcclusion: pbrTriOcclusionPasses,
        };
    }

    /** 同步资源尺寸（深度/Hi-Z/Visibility 纹理）并在尺寸或 vis 开关变化时重建 pass 数据对象。 */
    function syncQualityResources(w: number, h: number, visEnabled: boolean): void
    {
        const mips = hizMipCount(w, h);
        const sizeChanged = w !== qualityResW || h !== qualityResH;

        if (sizeChanged)
        {
            qualityResW = w;
            qualityResH = h;
            qualityResMips = mips;
            const rDepth = reactive(depthSize) as [number, number];

            rDepth[0] = w;
            rDepth[1] = h;
            const rMsaaDepth = reactive(msaaDepthSize) as [number, number];

            if (rMsaaDepth[0] !== w || rMsaaDepth[1] !== h)
            {
                rMsaaDepth[0] = w;
                rMsaaDepth[1] = h;
            }
            const rHdr = reactive(hdrSize) as [number, number];

            if (rHdr[0] !== w || rHdr[1] !== h)
            {
                rHdr[0] = w;
                rHdr[1] = h;
            }
            // 核心冲刺 A：GTAO 半分辨率目标尺寸（AO + 双边去噪）
            const [aoW, aoH] = computeGtaoHalfResolution(w, h);
            const rAoA = reactive(aoSizeA) as [number, number];
            const rAoB = reactive(aoSizeB) as [number, number];

            if (rAoA[0] !== aoW || rAoA[1] !== aoH)
            {
                rAoA[0] = aoW;
                rAoA[1] = aoH;
            }
            if (rAoB[0] !== aoW || rAoB[1] !== aoH)
            {
                rAoB[0] = aoW;
                rAoB[1] = aoH;
            }
            // 核心冲刺 C：GTAO 2-Mip 深度金字塔两级尺寸（mip0 同 AO，mip1 为其 1/2）
            const { mip0: aoMip0, mip1: aoMip1 } = computeGtaoDepthPyramidSizes(w, h);
            const rMip0 = reactive(aoMipSize0) as [number, number];
            const rMip1 = reactive(aoMipSize1) as [number, number];

            if (rMip0[0] !== aoMip0[0] || rMip0[1] !== aoMip0[1])
            {
                rMip0[0] = aoMip0[0];
                rMip0[1] = aoMip0[1];
            }
            if (rMip1[0] !== aoMip1[0] || rMip1[1] !== aoMip1[1])
            {
                rMip1[0] = aoMip1[0];
                rMip1[1] = aoMip1[1];
            }
            // 重建 Hi-Z 金字塔缓冲（头部 64 float 元数据 + 各级数据）
            const offsets: number[] = [];
            let cursor = HIZ_HEADER_FLOATS;

            for (let m = 0; m < mips; m++)
            {
                offsets.push(cursor);
                const s = hizMipSize(w, h, m);

                cursor += s.width * s.height;
            }
            hizPrevF32 = new Float32Array(cursor);
            hizCurF32 = new Float32Array(cursor);
            for (const arr of [hizPrevF32, hizCurF32])
            {
                arr[0] = mips;
                for (let m = 0; m < mips; m++)
                {
                    const s = hizMipSize(w, h, m);

                    arr[1 + m * 3] = s.width;
                    arr[2 + m * 3] = s.height;
                    arr[3 + m * 3] = offsets[m];
                }
            }
        }
        if (visEnabled)
        {
            const rVis = reactive(visSize) as [number, number];

            if (rVis[0] !== w || rVis[1] !== h)
            {
                rVis[0] = w;
                rVis[1] = h;
            }
            const rVisDepth = reactive(visDepthSize) as [number, number];

            if (rVisDepth[0] !== w || rVisDepth[1] !== h)
            {
                rVisDepth[0] = w;
                rVisDepth[1] = h;
            }
        }
        // #1061 Phase B：阴影/后处理/逐三角形剔除/保留背景/PBR 材质变化时重建 pass 数据对象
        // VM Studio PBR 对比模式：优先于 PBR 贴图/高级画质；shader 选择还依赖 debugMode（非 shaded 时回退调试着色）
        const studioScene = r_scene.studioPbr === true;
        const pbrActive = !studioScene && pbrMaterial != null;
        const shadowsActive = pbrActive && r_scene.shadows === true;
        const postActive = pbrActive && r_scene.postProcess !== false;
        const triCullActive = pbrActive && r_scene.triangleCulling === true;
        const preserveBg = r_scene.preserveBackground === true;
        void r_phaseC.version;
        const sharedShadowNow = resolveCurrentSharedShadow();
        const antiAliasing = parseAntiAliasing(r_scene.antiAliasing);
        // 自有阴影贴图尺寸（默认 2048²；scene.shadowMapSize 可回退 1024²）
        const selfShadowMapSize = resolveShadowMapSize(r_scene.shadowMapSize, VM_SHADOW_MAP_SIZE);
        const rShadowSize = reactive(shadowSize) as [number, number];

        if (rShadowSize[0] !== selfShadowMapSize || rShadowSize[1] !== selfShadowMapSize)
        {
            rShadowSize[0] = selfShadowMapSize;
            rShadowSize[1] = selfShadowMapSize;
        }
        const buildKey = [
            `${w}x${h}`,
            `v${visEnabled ? 1 : 0}`,
            `s${shadowsActive ? 1 : 0}`,
            `p${postActive ? 1 : 0}`,
            `t${triCullActive ? 1 : 0}`,
            `b${preserveBg ? 1 : 0}`,
            `m${pbrMaterialVersion}`,
            `o${shadeOverlay ? 1 : 0}`,
            `d${overlayDepth ? 1 : 0}`,
            `aa${antiAliasing}`,
            `st${studioScene ? 1 : 0}`,
            `dbg${r_scene.debugMode}`,
            `ibl${pbrActive && r_scene.ibl === true ? 1 : 0}`,
            `ao${pbrActive && r_scene.ssao === true ? 1 : 0}:${r_scene.ssaoIntensity ?? ''}:${r_scene.ssaoRadius ?? ''}:${parseGtaoMode(r_scene.gtaoMode)}`,
            `sm${selfShadowMapSize}`,
            `sh${sharedShadowNow ? 1 : 0}:${sharedShadowNow?.writeIntoSharedMap ? 1 : 0}:${sharedShadowNow?.mapSizeX ?? 0}x${sharedShadowNow?.mapSizeY ?? 0}:v${r_phaseC.version}`,
        ].join('|');

        if (sizeChanged || visEnabled !== qualityResVisEnabled || buildKey !== qualityResBuildKey)
        {
            qualityResVisEnabled = visEnabled;
            qualityResBuildKey = buildKey;
            rebuildQualityPasses(w, h, visEnabled, mips);
        }
    }

    function buildCullPass(context: ViewRenderContext): readonly PassEncoder[]
    {
        if (disposed || r_scene.mode !== 'virtual') return [];
        ensureUniforms(context);
        // 读取 computed 建立响应式依赖（相机/视口/阈值/缩放变化 → submit computed 失效 → 版本变化重提交）
        void cullUniformsComputed!.value;
        void shadowUniformsComputed!.value;
        void postUniformsComputed!.value;
        void gtaoUniformsComputed!.value;
        void gtaoBlurUniformsComputed!.value;
        void gtaoDepthMip1UniformsComputed!.value;
        void gtao2MipUniformsComputed!.value;
        void triUniformsComputed!.value;
        void r_phaseC.version;

        const vp = context.viewport.value;
        const w = Math.max(1, Math.floor(vp[0]));
        const h = Math.max(1, Math.floor(vp[1]));
        const occlusionEnabled = r_scene.occlusionCulling !== false;
        const debugNum = debugModeToNumber(r_scene.debugMode);
        const visEnabled = r_scene.visibilityBuffer === true || debugNum === 8 || debugNum === 9;

        syncQualityResources(w, h, visEnabled);

        // CPU 侧校验快照（prev = 上一次提交帧相机；cur = 当前帧相机；与 GPU cameraHistory/occlusionState 同步）
        const cam = readCameraState(context.camera, vp);
        const curCamera: SubmittedCamera = {
            view: new Float32Array(cam.view.elements),
            proj: new Float32Array(cam.proj.elements),
        };
        const prevCamera = previousSubmittedCamera ?? curCamera;

        lastOcclusionFrame = {
            occlusionEnabled,
            prevCamera,
            curCamera,
            errorThresholdPx: r_scene.errorThresholdPx * budgetLodScale,
            modelScale: r_scene.modelScale,
            frustumEnabled: r_scene.frustumCulling,
            backfaceEnabled: r_scene.backfaceCulling,
            viewProj: new Float32Array(cam.viewProj.elements),
            camPos: cam.camPos,
            projScale: cam.projScale,
            width: w,
            height: h,
            mips: hizMipCount(w, h),
        };
        previousSubmittedCamera = curCamera;
        renderedFrames++;
        // 流式模式：每提交帧推进 feedback 回读/页驻留闭环（异步，不阻塞帧）
        streamingSetup?.controller.onFrameRendered();

        return occlusionEnabled ? occlusionCullPassList : baselineCullPassList;
    }

    function buildShadePass(context: ViewRenderContext): readonly PassEncoder[]
    {
        if (disposed || r_scene.mode !== 'virtual') return [];
        ensureUniforms(context);
        void renderUniformsComputed!.value;
        void visResolveUniformsComputed!.value;
        void visClassifyUniformsComputed!.value;
        void visDebugUniformsComputed!.value;
        void shadowUniformsComputed!.value;
        void postUniformsComputed!.value;
        void gtaoUniformsComputed!.value;
        void gtaoBlurUniformsComputed!.value;
        void gtaoDepthMip1UniformsComputed!.value;
        void gtao2MipUniformsComputed!.value;
        void triUniformsComputed!.value;
        void r_phaseC.version;

        const vp = context.viewport.value;
        const w = Math.max(1, Math.floor(vp[0]));
        const h = Math.max(1, Math.floor(vp[1]));
        const occlusionEnabled = r_scene.occlusionCulling !== false;
        const debugNum = debugModeToNumber(r_scene.debugMode);
        const visEnabled = r_scene.visibilityBuffer === true || debugNum === 8 || debugNum === 9;

        syncQualityResources(w, h, visEnabled);

        const passes = qualityShadePasses;

        if (!passes) return [];
        const isFullscreenDebug = debugNum === 7 || debugNum === 8 || debugNum === 9;

        if (isFullscreenDebug)
        {
            return visEnabled
                ? [passes.visPass, passes.classifyPass, passes.resolvePass, passes.fullscreen]
                : [passes.fullscreen];
        }
        if (pbrMaterial || r_scene.studioPbr === true)
        {
            const triCull = r_scene.studioPbr !== true && r_scene.triangleCulling === true;
            const clusterList = occlusionEnabled ? (passes.pbrOcclusion ?? [passes.occlusion]) : (passes.pbrBaseline ?? [passes.baseline]);
            const triList = occlusionEnabled ? (passes.pbrTriOcclusion ?? clusterList) : (passes.pbrTriBaseline ?? clusterList);
            const selected = triCull ? triList : clusterList;

            if (visEnabled) return [passes.visPass, passes.classifyPass, passes.resolvePass, ...selected];

            return selected;
        }
        const selectedShade = occlusionEnabled ? passes.occlusion : passes.baseline;

        if (visEnabled) return [passes.visPass, passes.classifyPass, passes.resolvePass, selectedShade];

        return [selectedShade];
    }


    const baselineGeometry = withBaseline
        ? createBaselineGeometry(baseline, parsed.header.aabbMin, parsed.header.aabbMax)
        : createBaselineGeometry({
            positions: new Float32Array(), normals: new Float32Array(), colors: new Float32Array(), indices: new Uint32Array(),
            vertexCount: 0, triangleCount: 0, buildMs: 0,
        }, parsed.header.aabbMin, parsed.header.aabbMax);

    /** 汇总 tileWords（GPU 回读或 CPU 分类共用口径）。 */
    function summarizeTileWords(
        tileWords: Uint32Array,
        tilesX: number,
        tilesY: number,
        width: number,
        height: number,
    ): VirtualMeshVisibilityStats
    {
        let emptyTiles = 0;
        let partialTiles = 0;
        let fullTiles = 0;
        let boundaryTiles = 0;
        let nonEmptyTiles = 0;
        let coveredPixels = 0;

        for (let i = 0; i < tilesX * tilesY; i++)
        {
            const word = tileWords[i] >>> 0;
            const cls = word & 3;

            coveredPixels += (word >>> 8) & 0xff;
            if ((word & 4) !== 0) boundaryTiles++;
            if (cls === 0) emptyTiles++;
            else
            {
                nonEmptyTiles++;
                if (cls === 2) fullTiles++;
                else partialTiles++;
            }
        }

        return {
            enabled: true,
            tilesX,
            tilesY,
            paddedWidth: tilesX * 8,
            paddedHeight: tilesY * 8,
            emptyTiles,
            partialTiles,
            fullTiles,
            boundaryTiles,
            nonEmptyTiles,
            coveredPixels,
            emptyPixels: Math.max(0, width * height - coveredPixels),
        };
    }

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
        const occlusionEnabledNow = r_scene.occlusionCulling !== false;
        const occlusion: VirtualMeshOcclusionStats = {
            phase1Occluded: words[COUNTER.OCCLUDED_CANDIDATES],
            phase2Occluded: words[COUNTER.PHASE2_OCCLUDED],
            phase2Rescued: words[COUNTER.PHASE2_RESCUED],
            hizApplied: words[COUNTER.HIZ_APPLIED] > 0,
            occlusionCulled: words[COUNTER.PHASE2_OCCLUDED],
            enabled: occlusionEnabledNow,
        };

        const width = qualityResW;
        const height = qualityResH;
        const pixels = width * height;
        let fragmentInvocations = 0;
        let visibility: VirtualMeshVisibilityStats | null = null;

        if (qualityResVisEnabled)
        {
            const visStatsCopied = await webgpu.readBuffer(visStatsU32);
            const visStatsWords = new Uint32Array(visStatsCopied);

            fragmentInvocations = visStatsWords[0] ?? 0;
            const tilesX = Math.ceil(width / 8);
            const tilesY = Math.ceil(height / 8);
            const tileWordsCopied = await webgpu.readBuffer(tileWordsU32);
            const gpuTileWords = new Uint32Array(tileWordsCopied);

            visibility = summarizeTileWords(gpuTileWords, tilesX, tilesY, width, height);
        }
        const coveredPixels = visibility ? visibility.coveredPixels : 0;
        const overdraw: VirtualMeshOverdrawStats = {
            fragmentInvocations,
            pixels,
            coveredPixels,
            overdrawRatio: pixels > 0 ? fragmentInvocations / pixels : 0,
            overdrawOfCovered: coveredPixels > 0 ? fragmentInvocations / coveredPixels : 0,
        };
        const hiz = occlusionEnabledNow && width > 0 && height > 0
            ? { width, height, mipCount: qualityResMips }
            : null;
        const studioNow = r_scene.studioPbr === true;
        const pbrActiveNow = !studioNow && pbrMaterial != null;
        const shadow: VirtualMeshShadowStats = {
            ...lastShadowStats,
            enabled: pbrActiveNow && r_scene.shadows === true,
        };
        let triCull: VirtualMeshTriCullStats | null = null;

        if (pbrActiveNow && r_scene.triangleCulling === true)
        {
            const statsCopied = await webgpu.readBuffer(triStatsU32);
            const statsWords = new Uint32Array(statsCopied);
            const argsCopied = await webgpu.readBuffer(triArgsU32);
            const argsWords = new Uint32Array(argsCopied);

            triCull = parseTriCullStats(statsWords, argsWords, triCapacity);
        }
        // Phase C：回读 GPU 写出的 DispatchIndirect 参数并与 CPU 期望校验
        const cullDispatchCopied = await webgpu.readBuffer(cullDispatchU32);
        const cullDispatchWords = new Uint32Array(cullDispatchCopied);
        const triDispatchCopied = await webgpu.readBuffer(triDispatchU32);
        const triDispatchWords = new Uint32Array(triDispatchCopied);
        const indirectDispatch: VirtualMeshIndirectDispatchStats = {
            cullDispatch: verifyIndirectDispatchArgs(cullDispatchWords, computeClusterCullDispatchArgs(totalClusters)),
            triDispatch: pbrActiveNow && r_scene.triangleCulling === true
                ? verifyIndirectDispatchArgs(triDispatchWords, computeTriCullDispatchArgs(selectedSum))
                : null,
        };
        const postActiveNow = pbrActiveNow && r_scene.postProcess !== false;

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
            occlusion,
            overdraw,
            visibility,
            hiz,
            shadow,
            triCull,
            indirectDispatch,
            material: {
                pbr: pbrActiveNow,
                studioPbr: studioNow,
                postProcess: postActiveNow,
                exposure: lighting.exposure,
                toneMap: lighting.toneMap,
                hdrTarget: postActiveNow,
            },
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

    async function readHizPyramid(slot: 'prev' | 'cur'): Promise<HizPyramid>
    {
        await device.queue.onSubmittedWorkDone();
        const width = qualityResW;
        const height = qualityResH;

        if (width <= 0 || height <= 0)
        {
            // 尚未渲染：返回 1×1 空金字塔（空深度 1）
            return buildHizPyramid(new Float32Array([1]), 1, 1);
        }
        const source = slot === 'prev' ? hizPrevF32 : hizCurF32;
        const copied = await webgpu.readBuffer(source);
        const data = copied instanceof Float32Array ? copied : new Float32Array(copied);
        const mips = hizMipCount(width, height);
        const levels: { width: number; height: number; maxDepth: Float32Array }[] = [];

        for (let m = 0; m < mips; m++)
        {
            const mw = Math.max(1, Math.floor(data[1 + m * 3]));
            const mh = Math.max(1, Math.floor(data[2 + m * 3]));
            const off = Math.max(0, Math.floor(data[3 + m * 3]));
            const maxDepth = new Float32Array(mw * mh);

            maxDepth.set(data.subarray(off, off + mw * mh));
            levels.push({ width: mw, height: mh, maxDepth });
        }

        return { width, height, levels };
    }

    async function readVisibilityBuffer(): Promise<{
        readonly visBuffer: Uint32Array;
        readonly tileWords: Uint32Array;
        readonly classification: VisTileClassification;
    }>
    {
        if (!qualityResVisEnabled) throw new Error('visibilityBuffer 未启用（请在 VirtualMeshScene 中开启 visibilityBuffer）');
        await device.queue.onSubmittedWorkDone();
        const width = qualityResW;
        const height = qualityResH;
        const copied = await webgpu.readPixels({
            textureView: { texture: visTexture },
            origin: [0, 0],
            copySize: [width, height],
        });
        const visBuffer = copied instanceof Uint32Array
            ? copied
            : new Uint32Array(copied.buffer.slice(copied.byteOffset, copied.byteOffset + copied.byteLength));
        const tileCopied = await webgpu.readBuffer(tileWordsU32);
        const tileWords = new Uint32Array(tileCopied);
        const classification = classifyVisibilityTiles(visBuffer, width, height, 8);

        return { visBuffer, tileWords, classification };
    }

    async function readResolvedAttributes(byteOffset?: number, byteLength?: number): Promise<Float32Array>
    {
        if (!qualityResVisEnabled) throw new Error('visibilityBuffer 未启用（请在 VirtualMeshScene 中开启 visibilityBuffer）');
        await device.queue.onSubmittedWorkDone();
        const totalBytes = resolvedAttrsF32.byteLength;
        const offset = Math.max(0, Math.min(totalBytes, Math.floor(byteOffset ?? 0)));
        const length = Math.max(0, Math.min(totalBytes - offset, Math.floor(byteLength ?? (totalBytes - offset))));

        if (length === 0) return new Float32Array(0);
        const copied = await webgpu.readBuffer(resolvedAttrsF32, offset, length);

        return copied instanceof Float32Array ? copied : new Float32Array(copied);
    }

    async function verifyVisibilityReference(): Promise<VirtualMeshVisibilityVerification>
    {
        if (!qualityResVisEnabled) throw new Error('visibilityBuffer 未启用（请在 VirtualMeshScene 中开启 visibilityBuffer）');
        const gpu = await readGpuStats();
        const { visBuffer, tileWords, classification } = await readVisibilityBuffer();
        const width = qualityResW;
        const height = qualityResH;
        const tilesX = Math.ceil(width / 8);
        const tilesY = Math.ceil(height / 8);
        let tileWordMismatches = 0;

        for (let i = 0; i < tilesX * tilesY; i++)
        {
            if (((tileWords[i] ?? 0) >>> 0) !== (classification.tileWords[i] >>> 0)) tileWordMismatches++;
        }

        const gpuResolved = await readResolvedAttributes();
        const cpuResolved = resolveVisibilityReference(visBuffer, classification.tileWords, classification, {
            clusterWords: clusterU32,
            vertexPos,
            vertexNormal,
            indices,
            modelScale: lastShadeModelScale,
            viewProj: lastShadeViewProj ?? new Float32Array(16),
            materialCount: lastShadeMaterialCount,
        });
        // GPU f32 与 CPU f64 的逐像素解析在细长三角形/边界像素存在 ~1e-3 级别浮点舍入差，容差取 5e-3
        const resolved = compareResolvedAttributes(cpuResolved, gpuResolved, classification.paddedWidth, classification.paddedHeight, 5e-3);
        const classificationMatch = tileWordMismatches === 0;

        return {
            pass: classificationMatch && resolved.pass,
            width,
            height,
            paddedWidth: classification.paddedWidth,
            paddedHeight: classification.paddedHeight,
            tilesX: classification.tilesX,
            tilesY: classification.tilesY,
            classificationMatch,
            tileWordMismatches,
            coveredPixels: classification.coveredPixels,
            nonEmptyTiles: classification.nonEmptyTiles,
            emptyTiles: classification.emptyTiles,
            boundaryTiles: classification.boundaryTiles,
            resolved,
            gpuTileSummary: gpu.visibility,
        };
    }

    async function verifyCpuReference(): Promise<VirtualMeshCpuVerification>
    {
        const gpu = await readGpuStats();
        const selected = await readSelectedClusters();
        const gpuIndirectBucketCounts = [gpu.indirectArgs[1], gpu.indirectArgs[6], gpu.indirectArgs[11], gpu.indirectArgs[16]];
        const frame = lastOcclusionFrame;

        if (frame && frame.occlusionEnabled)
        {
            // 两阶段遮挡剔除：回读上一帧/当前帧 Hi-Z，与 GPU phase1/phase2 用同一输入复算
            const prevHiz = await readHizPyramid('prev');
            const curHiz = await readHizPyramid('cur');
            const params: VmCullParams = {
                viewProj: frame.viewProj,
                camPos: frame.camPos,
                projScale: frame.projScale,
                errorThresholdPx: frame.errorThresholdPx,
                modelScale: frame.modelScale,
                frustumEnabled: frame.frustumEnabled,
                backfaceEnabled: frame.backfaceEnabled,
            };
            const prevCamera: HizCamera = { view: frame.prevCamera.view, proj: frame.prevCamera.proj };
            const curCamera: HizCamera = { view: frame.curCamera.view, proj: frame.curCamera.proj };
            const phase1Valid = gpu.occlusion.hizApplied;
            const cpuTwo: VmTwoPhaseCullResult = cullReferenceTwoPhase(parsed.clusters, params, {
                phase1: phase1Valid ? { camera: prevCamera, hiz: prevHiz, valid: true } : null,
                phase2: { camera: curCamera, hiz: curHiz, valid: true },
            });
            const verification = verifyTwoPhaseSelection(gpu.bucketCounts, selected, bucketLayout.bases, parsed.clusters, cpuTwo, {
                phase1Occluded: gpu.occlusion.phase1Occluded,
                phase2Occluded: gpu.occlusion.phase2Occluded,
                phase2Rescued: gpu.occlusion.phase2Rescued,
            });
            const selectedGroups = new Set<number>();

            for (let i = 0; i < cpuTwo.selectedClusters; i++) selectedGroups.add(parsed.clusters.groupId[maskClusterId(cpuTwo.selected[i])]);
            const occlusion: VirtualMeshOcclusionVerification = {
                ...verification,
                cpu: {
                    bucketCounts: cpuTwo.bucketCounts,
                    selectedClusters: cpuTwo.selectedClusters,
                    visibleTriangles: cpuTwo.visibleTriangles,
                    frustumCulled: cpuTwo.frustumCulled,
                    backfaceCulled: cpuTwo.backfaceCulled,
                    parentGateCulled: cpuTwo.parentGateCulled,
                    ownFinerCulled: cpuTwo.ownFinerCulled,
                    lodHistogram: cpuTwo.lodHistogram,
                },
                gpu,
                gpuIndirectBucketCounts,
                phase1: {
                    gpuOccluded: gpu.occlusion.phase1Occluded,
                    cpuOccluded: cpuTwo.phase1Occluded,
                    gpuTested: phase1Valid,
                },
                phase2: {
                    gpuOccluded: gpu.occlusion.phase2Occluded,
                    cpuOccluded: cpuTwo.phase2Occluded,
                    gpuRescued: gpu.occlusion.phase2Rescued,
                    cpuRescued: cpuTwo.phase2Rescued,
                },
                hizMipCount: curHiz.levels.length,
            };

            return {
                pass: verification.pass,
                gpuSelected: verification.gpuSelected,
                cpuSelected: verification.cpuSelected,
                missing: verification.missing,
                extra: verification.extra,
                bucketCountMismatch: verification.bucketCountMismatch,
                parentChildConflicts: verification.parentChildConflicts,
                conflictSamples: verification.missingSamples.slice(0, 5).map((c) => `missing cluster ${c}`),
                selectedGroupCount: selectedGroups.size,
                cpu: occlusion.cpu,
                gpu,
                gpuIndirectBucketCounts,
                occlusion,
            };
        }

        // 基线路径（遮挡剔除关闭）：M1 逐簇精确校验
        const cpu = computeCpuReference();

        if (!cpu) throw new Error('尚无 cull uniform 快照（请先渲染至少一帧）');
        const verification = verifySelection(gpu.bucketCounts, selected, bucketLayout.bases, parsed.clusters, cpu);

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

    async function readHizRawData(slot: 'prev' | 'cur'): Promise<Float32Array>
    {
        await device.queue.onSubmittedWorkDone();
        const copied = await webgpu.readBuffer(slot === 'prev' ? hizPrevF32 : hizCurF32);

        return copied instanceof Float32Array ? copied : new Float32Array(copied);
    }

    async function verifyTriangleCulling(): Promise<VirtualMeshTriCullVerification>
    {
        if (pbrMaterial == null || r_scene.triangleCulling !== true)
        {
            throw new Error('triangleCulling 未启用（请设置 scene.triangleCulling=true 并使用 PBR 材质）');
        }
        const gpu = await readGpuStats();
        const tri = gpu.triCull;

        if (!tri) throw new Error('逐三角形剔除统计不可用（尚无提交帧）');
        const snapshot = lastTriCullSnapshot;

        if (!snapshot) throw new Error('尚无逐三角形剔除快照（请先渲染至少一帧）');
        const selected = await readSelectedClusters();
        const cpu = cullTrianglesReference(selected, bucketLayout.bases, gpu.bucketCounts, {
            clusterWords: clusterU32,
            vertexPos,
            indices,
            modelScale: snapshot.modelScale,
            viewProj: snapshot.viewProj,
            width: snapshot.width,
            height: snapshot.height,
        }, {
            minPixels: snapshot.minPixels,
            backfaceEnabled: snapshot.backfaceEnabled,
            maxVisible: triCapacity,
        });
        const copied = await webgpu.readBuffer(visibleTrisU32, 0, Math.max(4, tri.storedTriangles * 4));
        const gpuRecordsRaw = new Uint32Array(copied);
        const gpuRecords = gpuRecordsRaw.slice(0, Math.min(tri.storedTriangles, gpuRecordsRaw.length));
        const summary = compareTriCullResults(tri, cpu, gpuRecords);
        // Phase C：GPU 写出的逐三角形 cull DispatchIndirect 参数校验（期望按 4 桶选中簇总数）
        const triDispatchCopied = await webgpu.readBuffer(triDispatchU32);
        const triDispatchWords = new Uint32Array(triDispatchCopied);
        const selectedCount = gpu.bucketCounts[0] + gpu.bucketCounts[1] + gpu.bucketCounts[2] + gpu.bucketCounts[3];
        const indirectDispatch = verifyIndirectDispatchArgs(triDispatchWords, computeTriCullDispatchArgs(selectedCount));
        const pass = summary.pass && indirectDispatch.pass;

        return {
            pass,
            countsMatch: summary.countsMatch,
            recordsMatch: summary.recordsMatch,
            missingCount: summary.missingCount,
            extraCount: summary.extraCount,
            indirectDispatch,
            gpu: tri,
            cpu: {
                inputTriangles: cpu.inputTriangles,
                visibleTriangles: cpu.visibleTriangles,
                culledBackface: cpu.culledBackface,
                culledDegenerate: cpu.culledDegenerate,
                culledSmall: cpu.culledSmall,
                keptNearClip: cpu.keptNearClip,
            },
            params: {
                minPixels: snapshot.minPixels,
                backfaceEnabled: snapshot.backfaceEnabled,
                modelScale: snapshot.modelScale,
                width: snapshot.width,
                height: snapshot.height,
            },
        };
    }

    function getQualityProfile(): MobileQualityProfile
    {
        return recommendQualityProfile(buildMobileCompatInput());
    }

    function buildMobileCompatInput(): Parameters<typeof assessMobileCompatibility>[0]
    {
        const features = Array.from(device.features ?? []) as string[];
        const limits = device.limits;
        // #1059 Phase C：共享 GPU 页池模式下顶点流缓冲跨 runtime 共享，按本 runtime owner 占用统计
        const geometryBytes = streamingSetup?.memory.sharedGpuArena
            ? (streamingSetup.memory.sharedGpuOwnerUsedBytes ?? 0) + clusterU32.byteLength
            : vertexPos.byteLength + vertexNormal.byteLength + indices.byteLength + clusterU32.byteLength;
        const textureStats = summarizePbrTextureBytes(pbrMaterial);
        const studioNow = r_scene.studioPbr === true;
        const pbrActiveNow = !studioNow && pbrMaterial != null;

        return {
            features,
            limits: {
                maxStorageBuffersPerShaderStage: limits?.maxStorageBuffersPerShaderStage,
                maxStorageBufferBindingSize: limits?.maxStorageBufferBindingSize,
                maxBufferSize: limits?.maxBufferSize,
            },
            sourceTriangles: loadStats.sourceTriangles,
            geometryBytes,
            streaming: streamingSetup !== null,
            occlusionCulling: r_scene.occlusionCulling !== false,
            visibilityBuffer: qualityResVisEnabled,
            pbr: pbrActiveNow,
            shadows: pbrActiveNow && r_scene.shadows === true,
            postProcess: pbrActiveNow && r_scene.postProcess !== false,
            triangleCulling: pbrActiveNow && r_scene.triangleCulling === true,
            // Phase C：抗锯齿 / cubemap IBL / 深度 SSAO / 共享阴影 / 间接分发
            antiAliasing: studioNow ? 'none' : parseAntiAliasing(r_scene.antiAliasing),
            ibl: pbrActiveNow && r_scene.ibl === true,
            ssao: pbrActiveNow && r_scene.ssao === true,
            sharedShadow: !studioNow && resolveCurrentSharedShadow() !== null,
            indirectDispatch: true,
            textureCount: textureStats.textureCount,
            textureRawBytes: textureStats.textureRawBytes,
            textureStoredBytes: Math.round(textureStats.textureRawBytes * 0.25),
        };
    }

    function getMobileCompatReport(): MobileCompatReport
    {
        return assessMobileCompatibility(buildMobileCompatInput());
    }

    function getMemoryStats(): VirtualMeshMemoryStats
    {
        const gpuStats = getGPUDeviceStats(device);
        const baselineBytes = baselineGeometry.positions.byteLength + baselineGeometry.normals.byteLength
            + baselineGeometry.colors.byteLength + baselineGeometry.indices.byteLength;
        // #1059 Phase C：共享 GPU 页池模式顶点流为跨 runtime 共享缓冲视图，不按单 runtime 重复计入
        const sharedGpu = streamingSetup?.memory.sharedGpuArena === true;
        const geometryBytes = {
            vertexPos: sharedGpu ? 0 : vertexPos.byteLength,
            vertexNormal: sharedGpu ? 0 : vertexNormal.byteLength,
            indices: sharedGpu ? 0 : indices.byteLength,
            clusters: clusterU32.byteLength,
            selectedClusters: selectedU32.byteLength,
            countersIndirectStats: countersU32.byteLength + indirectU32.byteLength + statsU32.byteLength,
            total: (sharedGpu ? 0 : vertexPos.byteLength + vertexNormal.byteLength + indices.byteLength)
                + clusterU32.byteLength + selectedU32.byteLength + countersU32.byteLength + indirectU32.byteLength + statsU32.byteLength,
        };

        const streamingPoolStats = streamingSetup ? streamingSetup.pool.stats() : null;
        // #1061 Phase A 画质资源显存分项估算（数据对象口径）
        let hizBytes = 0;
        let visibilityTextures = 0;

        if (qualityResW > 0 && qualityResH > 0)
        {
            hizBytes = hizPrevF32.byteLength + hizCurF32.byteLength;
            if (qualityResVisEnabled)
            {
                visibilityTextures = qualityResW * qualityResH * 4 + qualityResW * qualityResH * 4;
            }
        }
        const visibilityBuffers = tileWordsU32.byteLength
            + resolvedAttrsF32.byteLength
            + occludedCandidatesU32.byteLength
            + occlusionStateU32.byteLength
            + cameraHistoryF32.byteLength
            + visStatsU32.byteLength;
        // #1061 Phase B 显存分项：阴影贴图 / HDR 目标 / 逐三角形剔除资源（Studio 对比模式全部关闭）
        const studioNow = r_scene.studioPbr === true;
        const pbrActiveNow = !studioNow && pbrMaterial != null;
        const phaseBExtra = computePhaseBMemoryBytes({
            pbr: pbrActiveNow,
            shadows: pbrActiveNow && r_scene.shadows === true,
            postProcess: pbrActiveNow && r_scene.postProcess !== false,
            triangleCulling: pbrActiveNow && r_scene.triangleCulling === true,
            width: qualityResW,
            height: qualityResH,
            shadowMapSize: resolveShadowMapSize(r_scene.shadowMapSize, VM_SHADOW_MAP_SIZE),
            visibleTrisBytes: visibleTrisU32.byteLength,
            triStatsBytes: triStatsU32.byteLength,
            triArgsBytes: triArgsU32.byteLength,
        });
        // #1061 Phase C 显存分项：MSAA 4× 附件 / 环境 cubemap / 间接分发参数
        const antiAliasingNow = parseAntiAliasing(r_scene.antiAliasing);
        const msaaNow = pbrActiveNow && isMsaaAntiAliasing(antiAliasingNow)
            && (!(r_scene.preserveBackground === true || shadeOverlay) || r_scene.postProcess !== false);
        const envCubeNow = pbrActiveNow
            ? getEnvironmentCube()
            : { texture: null, external: false, faceSize: VM_ENV_CUBE_DEFAULT_SIZE };
        const phaseCExtra = computePhaseCMemoryBytes({
            msaa4: msaaNow,
            width: qualityResW,
            height: qualityResH,
            environmentCubeFaceSize: envCubeNow.faceSize,
            environmentCubeEnabled: pbrActiveNow && r_scene.ibl === true,
            indirectDispatchBytes: cullDispatchU32.byteLength + (pbrActiveNow && r_scene.triangleCulling === true ? triDispatchU32.byteLength : 0),
        });
        // 核心冲刺 A：GTAO 两张半分辨率 rgba8unorm 目标（AO 开启且未被 MSAA/overlay 互斥关闭时）
        const gtaoOnNow = pbrActiveNow && r_scene.postProcess !== false && r_scene.ssao === true && !msaaNow && !overlayDepth;
        const gtaoMemoryNow = gtaoOnNow
            ? computeGtaoMemoryBytesForMode(qualityResW, qualityResH, parseGtaoMode(r_scene.gtaoMode))
            : { aoTargets: 0, depthPyramid: 0, total: 0 };
        const gtaoBytes = gtaoMemoryNow.total;
        const qualityBytes = {
            hizPyramids: hizBytes,
            visibilityTextures,
            visibilityBuffers,
            shadowMap: phaseBExtra.shadowMap,
            hdrTarget: phaseBExtra.hdrTarget,
            triCullBuffers: phaseBExtra.triCullBuffers,
            msaaColor: phaseCExtra.msaaColor,
            msaaDepth: phaseCExtra.msaaDepth,
            environmentCube: phaseCExtra.environmentCube,
            indirectDispatch: phaseCExtra.indirectDispatch,
            gtaoTargets: gtaoMemoryNow.aoTargets,
            gtaoDepthPyramid: gtaoMemoryNow.depthPyramid,
            total: hizBytes + visibilityTextures + visibilityBuffers + phaseBExtra.total + phaseCExtra.total + gtaoBytes,
        };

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
            qualityBytes,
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
            feedbackRingCapacity: 0,
            feedbackRingAdaptive: false,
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
            sharedGpuOwnerId: null,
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
            if (disposed) return;
            disposed = true;
            // 从 view 登记表移除，避免释放后的运行时继续被 pass 贡献者引用（生命周期清理）
            const list = getRuntimes().get(view);

            if (list)
            {
                const idx = list.indexOf(runtime);

                if (idx >= 0) list.splice(idx, 1);
                if (list.length === 0) getRuntimes().delete(view);
            }
            if (streamingSetup)
            {
                streamingSetup.dispose();
                streamingSetup = null;
            }
            if (sharedAssetLease)
            {
                // 引用计数释放：其它运行时仍持有同一资产时缓存保留
                sharedAssetLease.release();
                sharedAssetLease = null;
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
        readVisibilityBuffer,
        readResolvedAttributes,
        verifyVisibilityReference,
        readHizPyramid,
        readHizRawData,
        getMobileCompatReport,
        getQualityProfile,
        setPbrMaterial: (material: VirtualMeshPbrMaterial | null) =>
        {
            pbrMaterial = material;
            pbrMaterialVersion++;
            if (pbrUniformsComputed) pbrUniformsComputed = null;
            qualityResBuildKey = '';
        },
        getPbrMaterial: () => pbrMaterial,
        getSharedAssetInfo: (): VirtualMeshSharedAssetInfo | null =>
        {
            if (!sharedAssetLease) return null;

            return {
                key: sharedAssetLease.key,
                reused: sharedAssetLease.reused,
                refCount: sharedAssetLease.refCount,
                geometryBytes: sharedAssetLease.geometryBytes,
                loadMs: sharedAssetLease.loadMs,
            };
        },
        setLighting: (next?: VirtualMeshLighting) =>
        {
            lighting = resolveVirtualMeshLighting(next);
            // 触发按需重渲染（render/shadow/pbr/post uniforms computed 依赖 revision）
            const r_data = reactive(data) as { revision: number };

            r_data.revision = data.revision + 1;
        },
        setSharedShadowSource: (source: VirtualMeshSharedShadowSource | null) =>
        {
            sharedShadowSourceInput = source;
            r_phaseC.version++;
            // 触发按需重渲染（pass 构建读取 r_phaseC.version）
            const r_data = reactive(data) as { revision: number };

            r_data.revision = data.revision + 1;
        },
        getPhaseCState: (): VirtualMeshPhaseCState =>
        {
            const studioNow = r_scene.studioPbr === true;
            const pbrActiveNow = !studioNow && pbrMaterial != null;
            const antiAliasingNow = studioNow ? 'none' : parseAntiAliasing(r_scene.antiAliasing);
            const sharedNow = resolveCurrentSharedShadow();
            const msaaNow = pbrActiveNow && isMsaaAntiAliasing(antiAliasingNow)
                && (!(r_scene.preserveBackground === true || shadeOverlay) || r_scene.postProcess !== false);
            const modelScale = r_scene.modelScale;
            const modelDiagonalWorld = computeModelDiagonalWorld(
                loadStats.decodedAabbMin,
                loadStats.decodedAabbMax,
                modelScale,
            );
            const radiusFactor = Number.isFinite(r_scene.ssaoRadius)
                ? Math.max(0, r_scene.ssaoRadius as number)
                : 0.015;
            const ssaoOn = pbrActiveNow && r_scene.ssao === true && !msaaNow && !overlayDepth;
            const envInfo = pbrActiveNow
                ? getEnvironmentCube()
                : { texture: null, external: externalEnvironmentCube !== null, faceSize: lastEnvironmentCubeFaceSize };

            const ssaoIntensityNow = r_scene.ssaoIntensity ?? 0.75;
            const gtaoEnabled = ssaoOn && pbrActiveNow && r_scene.postProcess !== false;

            return {
                studioPbr: studioNow,
                antiAliasing: antiAliasingNow,
                fxaa: isFxaaAntiAliasing(antiAliasingNow) && pbrActiveNow && r_scene.postProcess !== false,
                msaa: { enabled: msaaNow, sampleCount: msaaNow ? 4 : 1 },
                ibl: pbrActiveNow && r_scene.ibl === true,
                environmentCube: { external: envInfo.external, faceSize: envInfo.faceSize },
                ssao: {
                    enabled: ssaoOn,
                    intensity: ssaoIntensityNow,
                    radiusWorld: ssaoOn ? modelDiagonalWorld * radiusFactor : 0,
                },
                gtao: {
                    enabled: gtaoEnabled,
                    mode: 'gtao',
                    technique: parseGtaoMode(r_scene.gtaoMode),
                    radiusWorld: gtaoEnabled ? modelDiagonalWorld * radiusFactor : 0,
                    strength: gtaoEnabled
                        ? Math.max(0, Math.min(1, Number.isFinite(ssaoIntensityNow) ? ssaoIntensityNow : 0.75))
                            * VM_GTAO_STRENGTH_MULTIPLIER
                        : 0,
                },
                sharedShadow: {
                    active: sharedNow !== null && !studioNow,
                    mode: sharedNow && !studioNow ? 'shared' : (pbrActiveNow && r_scene.shadows === true ? 'self' : 'off'),
                    mapSize: sharedNow && !studioNow ? [sharedNow.mapSizeX, sharedNow.mapSizeY] : null,
                    writeIntoSharedMap: sharedNow?.writeIntoSharedMap === true && !studioNow,
                },
            };
        },
        verifyTriangleCulling,
        buildCullPass,
        buildShadePass,
    };

    ensurePassContributors();
    const existing = getRuntimes().get(view);

    if (existing) existing.push(runtime);
    else getRuntimes().set(view, [runtime]);

    return runtime;
}


