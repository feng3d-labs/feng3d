/**
 * 虚拟几何流式加载公开类型（#1059 Phase A）：选项、运行期统计与运行时句柄。
 *
 * 纯类型/纯数据声明（无运行时行为、import 期零副作用）。
 */
import type { StreamingPagePool, StreamingPagePoolStats } from '../GPU/streaming-page-pool';
import type { RangeRequestLogEntry } from '../streaming/range-source';
import type { VgcStreamingAsset, VgcStreamingAssetStats, VgcStreamingIntegrity } from '../streaming/streaming-loader';
import type { VirtualMeshStreamingController, VirtualMeshStreamingControllerStats } from '../streaming/streaming-controller';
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
    /** feedback ring 槽位数（默认 min(4096, max(64, totalClusters))） */
    readonly feedbackRingSize?: number;
    /** feedback 驱动模式：`gpu`（默认：反馈着色器 + ring 回读，空时 CPU 兜底）或 `cpu`（仅 CPU 参考选层需求） */
    readonly feedbackMode?: 'gpu' | 'cpu';
    /** Worker 不可用/失败时是否允许降级主线程解码（默认 true） */
    readonly allowMainThreadDecodeFallback?: boolean;
    /**
     * #1059 Phase B 可选实例变换（世界包多实例流式：平移 + 均匀缩放）。
     * 仅影响流式渲染几何与 CPU 兜底选层的簇球/误差；不修改共享资产元数据（多实例可各自独立）。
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
    readonly decodedPagesTotal: number;
    readonly feedbackRingSize: number;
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
    readonly asset: VgcStreamingAssetStats | null;
    readonly integrity: VgcStreamingIntegrity | null;
    readonly memory: VirtualMeshStreamingMemoryBreakdown | null;
}

export interface VirtualMeshStreamingRuntimeHandle
{
    readonly controller: VirtualMeshStreamingController;
    readonly pool: StreamingPagePool;
    readonly asset: VgcStreamingAsset;
    readonly ringSize: number;
    readonly feedbackPassEnabled: boolean;
    readonly waitForConverged: (options?: { maxIterations?: number; timeoutMs?: number; pollIntervalMs?: number }) => Promise<boolean>;
    readonly pumpOnce: () => Promise<void>;
    readonly stats: () => VirtualMeshStreamingStats;
    readonly getIntegrity: () => VgcStreamingIntegrity;
    readonly dispose: () => void;
}
