/**
 * 虚拟几何流式加载公开类型（#1059 Phase A）：选项、运行期统计与运行时句柄。
 *
 * 纯类型/纯数据声明（无运行时行为、import 期零副作用）。
 */
import type { StreamingPagePool, StreamingPagePoolStats } from '../GPU/streaming-page-pool';
import type { RangeRequestLogEntry } from '../streaming/range-source';
import type { FetchDecodePagesOptions, FetchDecodePagesResult, VgcStreamingAsset, VgcStreamingAssetStats, VgcStreamingIntegrity } from '../streaming/streaming-loader';
import type { StreamingAdmissionControlOptions, StreamingBudgetLodOptions, VirtualMeshStreamingController, VirtualMeshStreamingControllerStats } from '../streaming/streaming-controller';
import type { SharedGpuPagePool } from '../GPU/shared-gpu-page-pool';
import type { VirtualMemoryPoolBridge, VirtualMemoryPoolStats } from '../GPU/virtual-memory-pool';
import type { WorkerPort } from '../streaming/worker-decode-pool';
import type { FeedbackThrottleOptions } from '../streaming/feedback-throttle';

export interface VirtualMeshStreamingOptions
{
    /** 页池显存预算（MB；默认 8；按资产 slot 尺寸取整为槽位数，必须至少容纳常驻根页） */
    readonly memoryBudgetMB?: number;
    /** Worker 解码池大小（0 = 主线程；缺省自动 2..4） */
    readonly workerCount?: number;
    /** Range 传递方式：`header`（默认）或确定性 `?r=start-end` 查询参数 */
    readonly rangeMode?: 'header' | 'query';
    readonly maxRetries?: number;
    readonly retryDelayMs?: number;
    readonly timeoutMs?: number;
    /** slice 字节 LRU 缓存上限（字节；默认 4 MiB） */
    readonly sliceCacheBytes?: number;
    /** 解码页载荷 LRU 缓存上限（字节；默认 8 MiB；0 禁用） */
    readonly decodedCacheBytes?: number;
    /** feedback ring 回读间隔帧数（默认 2） */
    readonly feedbackIntervalFrames?: number;
    /** #1059 Phase B：feedback 回读降频策略（fixed/adaptive；缺省用 feedbackIntervalFrames） */
    readonly feedbackThrottle?: FeedbackThrottleOptions;
    /** #1059 Phase B：页级 DAG ghost-ancestor 旁路（缺失祖先不阻塞/不强制拉取，仅统计与状态跟踪） */
    readonly ghostAncestorBypass?: boolean;
    /** #1059 Phase C：低预算准入控制/背压/可见集保护（32MB 等需求超过容量场景抑制 churn） */
    readonly admissionControl?: StreamingAdmissionControlOptions;
    /**
     * #1059 Phase D：预算感知 LOD / 阈值降级（紧预算下提高屏幕误差阈值倍率，使选层需求页数收敛到容量内）。
     * 未显式提供时：准入控制开启则默认启用（与准入协同），否则关闭。
     */
    readonly budgetLod?: StreamingBudgetLodOptions;
    /** #1059 Phase D：Worker 内 fetch 合并 Range（运行时默认 true；低层 loader 默认关；Worker 不支持时自动回退主线程拉取） */
    readonly workerFetch?: boolean;
    /** #1059 Phase D：Worker 内 fetch 失败时回退主线程拉取（默认 true） */
    readonly workerFetchFallback?: boolean;
    /** #1059 Phase D：多段合并 Range 参数 */
    readonly rangeMergeGapBytes?: number;
    readonly rangeMergeMaxSlices?: number;
    readonly rangeMergeMaxBytes?: number;
    /** #1059 Phase E：RTT 自适应 HTTP/2 gap planner（单资产默认关；传入 streamingAsset 的世界运行时由世界选项决定） */
    readonly rangeGapAdaptive?: boolean;
    /** #1059 Phase E：runtime dispose 时是否同时 dispose 传入/打开的流式资产（默认 true；同资产多实例共享资产时由世界统一释放设为 false） */
    readonly disposeAssetOnDispose?: boolean;
    /**
     * #1059 Phase E2：页面取回入口（缺省 `asset.fetchDecodePages`）。
     * 世界运行时传入 `createWorldPageFetchScheduler(world).forAsset(assetId).fetchDecodePages`，
     * 使浏览器运行时控制器接入 `world.fetchDecodePages` / `planWorldSliceSpans` 世界级 planner。
     */
    readonly fetchDecodePages?: (pageIds: readonly number[], options?: FetchDecodePagesOptions) => Promise<FetchDecodePagesResult>;
    /** 并发 slice 取回上限（默认 2） */
    readonly maxConcurrentSlices?: number;
    /** 流式不可用/失败时回退整包静态加载（默认 true） */
    readonly fallbackToStatic?: boolean;
    /** 自定义 Worker 工厂（测试注入） */
    readonly workerFactory?: () => WorkerPort;
    /** 自定义 fetch（测试注入） */
    readonly fetchImpl?: typeof fetch;
    /** Range 请求日志回调（demo/验收） */
    readonly onRangeRequest?: (entry: RangeRequestLogEntry) => void;
    /** feedback ring 槽位数（显式固定值；未提供时默认按场景规模自适应，见 feedbackRingAdaptive） */
    readonly feedbackRingSize?: number;
    /**
     * #1059 Phase C：默认启用反馈 ring 自适应容量（初始 `nextPow2(totalClusters * 0.125)`，夹在
     * `[minSize, maxSize]`，着色器容量 `min(maxSize, nextPow2(totalClusters))`，运行期按 feedbackCount
     * 截断自动扩容到容量上限）。设为 false 恢复旧默认 `min(2048, max(64, totalClusters))`。
     */
    readonly feedbackRingAdaptive?: boolean;
    /** 自适应 ring 下限（默认 min(2048, max(64, totalClusters))） */
    readonly feedbackRingMinSize?: number;
    /** 自适应 ring 上限（默认 65536，向下取整到 64 的倍数） */
    readonly feedbackRingMaxSize?: number;
    /** ring 截断且容量已用尽时用 CPU 参考需求并集补全（默认 true） */
    readonly feedbackOverflowCpuBlend?: boolean;
    /** feedback 驱动模式：`gpu`（默认：反馈着色器 + ring 回读，空时 CPU 兜底）或 `cpu`（仅 CPU 参考选层需求） */
    readonly feedbackMode?: 'gpu' | 'cpu';
    /** Worker 不可用/失败时是否允许降级主线程解码（默认 true） */
    readonly allowMainThreadDecodeFallback?: boolean;
    /**
     * #1059 Phase C：跨 runtime 统一 GPU 4 KB 页池（多个 runtime/资产/实例共享同一组 GPUBuffer 与预算）。
     * 提供时本 runtime 不再独立预分配 payload/render arena；缺省回退为每 runtime 独立 arena（保守路径）。
     */
    readonly sharedGpuPool?: SharedGpuPagePool;
    /** #1059 Phase C：共享 GPU 页池中的 owner 命名空间（缺省自动生成唯一 id） */
    readonly sharedGpuOwnerId?: string;
    /**
     * #1059 Phase F-B Phase 2b：GPU 虚拟地址/多级页表页池桥接（显式 opt-in；缺省不启用，
     * 现有共享 GPU 4 KB 页池默认流式路径不变）。提供时必须同时提供同一页池的 `sharedGpuPool`。
     */
    readonly virtualMemory?: VirtualMemoryPoolBridge;
    /**
     * #1059：共享 GPU 页池解码流去重键前缀（同资产不同变换实例传 assetId）。
     * 提供且池启用 `dedupeDecodedStreams` 时，同资产同页的 vertexPos/vertexNormal/indices/payload
     * 四流全部跨实例复用块与上传（实例平移+均匀缩放已分离到着色器 `instanceTransform`，顶点流保存资产局部坐标）。
     */
    readonly sharedGpuDecodedShareKey?: string;
    /**
     * #1059 Phase B 可选实例变换（世界包多实例流式：平移 + 均匀缩放）。
     * 作用于簇球/误差（CPU 兜底选层）与着色器 `instanceTransform` uniform（顶点流保持资产局部坐标，
     * 由着色器按 `localPos * (modelScale * scale) + translation` 还原世界坐标）；不修改共享资产元数据。
     */
    readonly instanceTransform?: {
        readonly translation: readonly [number, number, number];
        readonly scale: number;
    };
}

export interface VirtualMeshStreamingFallbackInfo
{
    readonly attempted: boolean;
    readonly reason: string | null;
    readonly fullBodyUsed: boolean;
    readonly staticLoadMs: number;
}

export interface VirtualMeshStreamingMemoryBreakdown
{
    readonly budgetBytes: number;
    readonly slotBytes: number;
    readonly capacitySlots: number;
    readonly payloadArenaBytes: number;
    readonly renderArenaBytes: number;
    readonly clusterMetadataBytes: number;
    readonly feedbackRingBytes: number;
    /** #1059 Phase C：是否接入跨 runtime 统一 GPU 4 KB 页池 */
    readonly sharedGpuArena?: boolean;
    /** 共享 GPU 页池真实分配字节（vertexPos + vertexNormal + indices + payload） */
    readonly sharedGpuPoolBytes?: number;
    /** 共享 GPU 页池当前已用字节（块口径） */
    readonly sharedGpuUsedBytes?: number;
    /** 本 runtime 在共享池中的驻留页字节 */
    readonly sharedGpuOwnerUsedBytes?: number;
    /** 共享 GPU 页池当前注册的 runtime owner 数 */
    readonly sharedGpuPoolOwners?: number;
    /** #1059 Phase F-B Phase 2b：GPU 页表存储缓冲容量字节（未启用虚拟页表时为 0） */
    readonly virtualPageTableBytes?: number;
    /** #1059 Phase F-B Phase 2b：页表页实际使用字节（tables × 4096） */
    readonly virtualPageTableUsedBytes?: number;
}

export interface VirtualMeshStreamingStats
{
    readonly active: boolean;
    readonly fallback: VirtualMeshStreamingFallbackInfo;
    readonly assetUrl: string;
    readonly assetKind: 'vgc-streaming' | 'static-vgm' | 'static-vgc' | 'none';
    readonly budgetMB: number;
    readonly totalPages: number;
    readonly totalAssetBytes: number;
    readonly workerMode: 'worker' | 'main' | 'none';
    readonly workerCount: number;
    readonly bootstrapMs: number;
    readonly bootstrapBytes: number;
    readonly bootstrapRangeRequests: number;
    readonly rangeRequestsTotal: number;
    readonly rangeBytesFetched: number;
    /** #1059 Phase D：主线程发起的 Range 请求数/字节（其余为 Worker 内 fetch） */
    readonly rangeRequestsFromMainThread?: number;
    readonly rangeBytesFromMainThread?: number;
    readonly decodedPagesTotal: number;
    readonly feedbackRingSize: number;
    /** #1059 Phase C：feedback ring 着色器/缓冲区容量上限（自适应模式可运行期扩容到该值） */
    readonly feedbackRingCapacity: number;
    readonly feedbackRingAdaptive: boolean;
    readonly feedbackPassEnabled: boolean;
    readonly feedbackReadbackMs: number;
    readonly feedbackReadbackCount: number;
    readonly unpackMsTotal: number;
    readonly unpackBytesTotal: number;
    readonly arenaUploadBytes: number;
    readonly clusterGeomUpdates: number;
    readonly evictionsGeomUpdates: number;
    readonly unpackMismatchCount: number;
    readonly firstFeedbackMs: number;
    readonly firstPageInstallMs: number;
    readonly firstConvergedMs: number;
    readonly startedAt: number;
    readonly elapsedMs: number;
    readonly pool: StreamingPagePoolStats | null;
    readonly controller: VirtualMeshStreamingControllerStats | null;
    /** #1059 Phase E2：页面取回路径（asset=直调资产；world=经世界级调度器/planner） */
    readonly pageFetcher?: 'asset' | 'world';
    readonly asset: VgcStreamingAssetStats | null;
    readonly integrity: VgcStreamingIntegrity | null;
    readonly memory: VirtualMeshStreamingMemoryBreakdown | null;
    /** #1059 Phase C：共享 GPU 页池 owner 命名空间（未接入共享池时为 null/空） */
    readonly sharedGpuOwnerId?: string | null;
    /** #1059 Phase F-B Phase 2b：虚拟地址/页表桥接统计（未启用 opt-in 虚拟页表时为 undefined） */
    readonly virtualMemory?: VirtualMemoryPoolStats | null;
    /** #1059 Phase D：Worker 内 fetch / 合并 Range 统计 */
    readonly workerFetch?: {
        readonly enabled: boolean;
        readonly requests: number;
        readonly bytes: number;
        readonly status206: number;
        readonly fullResponses: number;
        readonly failures: number;
        readonly fallbacks: number;
        readonly fetchMs: number;
        readonly lastError?: string;
    };
    readonly rangeSpansRequested?: number;
    readonly mergedRangeRequests?: number;
    readonly mergedSlices?: number;
}

export interface VirtualMeshStreamingRuntimeHandle
{
    readonly controller: VirtualMeshStreamingController;
    readonly pool: StreamingPagePool;
    readonly asset: VgcStreamingAsset;
    readonly ringSize: number;
    readonly ringCapacity?: number;
    readonly getRingSize?: () => number;
    readonly getRingCapacity?: () => number;
    readonly feedbackPassEnabled: boolean;
    readonly waitForConverged: (options?: { maxIterations?: number; timeoutMs?: number; pollIntervalMs?: number }) => Promise<boolean>;
    readonly pumpOnce: () => Promise<void>;
    readonly stats: () => VirtualMeshStreamingStats;
    readonly getIntegrity: () => VgcStreamingIntegrity;
    readonly dispose: () => void;
}
