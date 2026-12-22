/**
 * 跨 runtime 统一 GPU 4 KB 页池（#1059 Phase C）：把 Phase B 的逻辑共享 4 KB 块 arena / 页池 /
 * LRU / 引用计数真正接到 GPU 侧统一缓冲区装配。
 *
 * 设计（受 M1 着色器单 `vertBase` 索引约束）：
 * - 着色器用同一个 `geom.vertBase` 同时索引 `vertexPos`（vec4，16 B/顶点）与 `vertexNormal`
 *   （u32，4 B/顶点），因此顶点位置/法线必须是两个独立 storage buffer；索引 `indexBaseWord`
 *   与页解码载荷另属独立流。本模块把总预算按流划分为统一缓冲区（默认 vertex 62.5% =
 *   vertexPos 50% + vertexNormal 12.5%，indices 12.5%，payload 25%）：
 *     · vertexPos：4 KB 块 = 256 顶点（块起点 p → 顶点基址 `p*256`，字节偏移 `p*4096`）
 *     · vertexNormal：与 vertexPos 共享同一顶点块号（p*256 顶点 → 字节偏移 `p*1024`，缓冲大小 = pos/4）
 *     · indices：4 KB 块 = 1024 个 u32 词（块起点 q → `indexBaseWord = q*1024`，字节偏移 `q*4096`）
 *     · payload：4 KB 块（解码载荷留存；着色器不读取，仅与 Phase B 口径一致；可 retainPayload=false 关闭）
 * - 所有 runtime（多资产/多实例）共享同一组 GPUBuffer 与同一预算：页按**实际页字节数**取块，
 *   写入统一缓冲区；淘汰时释放块并由任意 runtime 复用；每个 runtime 的簇 `geom.vertBase/indexBaseWord`
 *   指向其在共享缓冲中的块基址，未驻留/被淘汰指回保留的全零哑页块 0。
 * - WebGPU 约束（如实标注边界）：binding offset = 0（整个共享缓冲），缓冲大小限制在
 *   `device.limits.maxStorageBufferBindingSize`/`maxBufferSize` 内（≥ 预算时按预算创建，超出需调低预算）；
 *   所有流容量按 4096 B 块对齐；4 条绑定同属一个 bind group 但缓冲互不重叠；payload 留存不参与绑定。
 * - 无 GPU（Node 单测/基准）时以同一布局在 ArrayBuffer 视图上确定性模拟分配/写入/回收/内容校验。
 */
import { Buffer, WGPUBuffer, flushDeferredReleases } from '@feng3d/webgpu';
import type { WebGPU } from '@feng3d/webgpu';
import { createSharedPageArena, type SharedPageArena, type SharedPageArenaStats } from './shared-page-arena';
import { encodeSharedPageKey } from './shared-page-pool';
import type { StreamingPagePool } from './streaming-page-pool';

export interface SharedGpuStreamBudgetShares
{
    /** 顶点流（vertexPos + vertexNormal）占总预算比例（默认 0.50，其中 pos 占 4/5、normal 占 1/5） */
    readonly vertex?: number;
    /** 索引流比例（默认 0.24） */
    readonly indices?: number;
    /** 解码载荷留存比例（默认 0.26） */
    readonly payload?: number;
}

export interface SharedGpuExtentLike
{
    readonly vertexCount: number;
    readonly indexWordCount: number;
    readonly payloadBytes: number;
}

/**
 * #1059 Phase C：按资产实际页数据推荐流预算比例（vertexPos+vertexNormal / indices / payload）。
 * 输入可为单资产或世界多资产的页 extent 列表；按 4 KB 块取整后的各流总字节占比分配，避免固定默认比例
 * 在索引/载荷占比偏高的资产上过早耗尽某一流容量。返回值之和恒为 1（可配置最小值下限）。
 */
export function recommendSharedGpuStreamShares(
    extents: Iterable<SharedGpuExtentLike>,
    options: { readonly blockBytes?: number; readonly minShare?: number } = {},
): Required<SharedGpuStreamBudgetShares>
{
    const blockBytes = Math.max(16, Math.floor(options.blockBytes ?? 4096));
    const minShare = Math.max(0, Math.min(0.2, options.minShare ?? 0.02));
    let vertexBlocks = 0;
    let indexBlocks = 0;
    let payloadBlocks = 0;

    for (const e of extents)
    {
        // 非有限/负输入按 0 处理：避免 NaN 污染归一化结果（预算比例出现 NaN 会让后续容量计算全部失效）
        const vertexCount = Number.isFinite(e.vertexCount) ? Math.max(0, e.vertexCount) : 0;
        const indexWordCount = Number.isFinite(e.indexWordCount) ? Math.max(0, e.indexWordCount) : 0;
        const payloadBytes = Number.isFinite(e.payloadBytes) ? Math.max(0, e.payloadBytes) : 0;

        vertexBlocks += Math.ceil(vertexCount * 16 / blockBytes);
        indexBlocks += Math.ceil(indexWordCount * 4 / blockBytes);
        payloadBlocks += Math.ceil(payloadBytes / blockBytes);
    }
    const vBytes = vertexBlocks * (blockBytes + blockBytes / 4);
    const iBytes = indexBlocks * blockBytes;
    const pBytes = payloadBlocks * blockBytes;
    const total = vBytes + iBytes + pBytes;

    if (total <= 0) return { vertex: 0.5, indices: 0.24, payload: 0.26 };
    let v = Math.max(minShare, vBytes / total);
    let i = Math.max(minShare, iBytes / total);
    let p = Math.max(minShare, pBytes / total);
    const sum = v + i + p;

    v = v / sum;
    i = i / sum;
    p = 1 - v - i;

    return { vertex: v, indices: i, payload: p };
}

export interface SharedGpuPagePoolOptions
{
    readonly device?: GPUDevice;
    /** 可选：用于 e2e 回读校验共享 GPU 缓冲内容（缺省由调用方自行 readBuffer） */
    readonly webgpu?: WebGPU;
    readonly memoryBudgetMB?: number;
    readonly memoryBudgetBytes?: number;
    /** 块大小（默认 4096；32/64 KiB 页且未显式指定时自动取 8192/16384；必须为 16 的倍数） */
    readonly blockBytes?: number;
    /** 单页载荷上限（默认 16384；支持 16/32/64 KiB 页资产） */
    readonly maxPageBytes?: number;
    /** 统一缓冲区镜像（= 磁盘资产镜像，不随资源） */
    readonly streamShares?: SharedGpuStreamBudgetShares;
    /** 是否在共享 GPU 缓冲中留存解码页载荷（默认 true；false 时只存可渲染流） */
    readonly retainPayload?: boolean;
    /**
     * #1059 同资产不同变换实例的解码数据流去重（默认 false）。
     * 提供 `shareKey`（同一 assetId#pageId）时，vertexPos/vertexNormal/indices/payload 四流全部与实例变换无关
     * （实例平移+均匀缩放已分离到着色器 `instanceTransform` uniform），后续 owner 复用已分配块
     * （不重复占显存/不重复上传；布局 `sharedVertices/sharedIndices/sharedPayload`）；引用计数为零时释放共享块。
     */
    readonly dedupeDecodedStreams?: boolean;
    readonly onUpload?: (event: SharedGpuPageUploadEvent) => void;
    readonly onEvict?: (event: SharedGpuPageEvictEvent) => void;
}

export interface SharedGpuPageExtent
{
    readonly vertexCount: number;
    readonly indexWordCount: number;
    readonly payloadBytes?: number;
}

export interface SharedGpuPageLayout
{
    readonly vertexBlockStart: number;
    readonly vertexBlockCount: number;
    readonly vertexPosByteOffset: number;
    readonly vertexNormalByteOffset: number;
    readonly vertBase: number;
    readonly indexBlockStart: number;
    readonly indexBlockCount: number;
    readonly indicesByteOffset: number;
    readonly indexBaseWord: number;
    readonly payloadBlockStart: number;
    readonly payloadBlockCount: number;
    readonly payloadByteOffset: number;
    readonly payloadBytes: number;
    readonly vertexCount: number;
    readonly indexWordCount: number;
    readonly byteSize: number;
    /** #1059 跨变换实例共享：vertexPos/vertexNormal 流复用自同 shareKey 的其它实例（无需重复上传，布局偏移相同） */
    readonly sharedVertices?: boolean;
    /** #1059 Phase E2：indices 流复用自同 shareKey 的其它实例（无需重复上传，布局偏移相同） */
    readonly sharedIndices?: boolean;
    /** #1059 Phase E2：payload 流复用自同 shareKey 的其它实例（无需重复上传，布局偏移相同） */
    readonly sharedPayload?: boolean;
}

export interface SharedGpuPageUploadEvent
{
    readonly key: string;
    readonly ownerId: string;
    readonly pageId: number;
    readonly layout: SharedGpuPageLayout;
    readonly payload: Uint8Array;
    readonly byteSize: number;
    readonly lodLevel: number;
    readonly clusterStart: number;
    readonly clusterCount: number;
    readonly frame: number;
}

export type SharedGpuPageEvictReason = 'lru' | 'budget' | 'manual' | 'reset';

export interface SharedGpuPageEvictEvent
{
    readonly key: string;
    readonly ownerId: string;
    readonly pageId: number;
    readonly layout: SharedGpuPageLayout;
    readonly reason: SharedGpuPageEvictReason;
    readonly frame: number;
}

export interface SharedGpuOwnerStats
{
    readonly residentPages: number;
    readonly peakResidentPages: number;
    readonly installedPages: number;
    readonly evictions: number;
    readonly hits: number;
    readonly misses: number;
    readonly payloadBytes: number;
    readonly renderBytes: number;
}

export interface SharedGpuPagePoolStats
{
    readonly budgetBytes: number;
    readonly gpuBufferBytes: number;
    readonly blockBytes: number;
    readonly vertex: SharedPageArenaStats;
    readonly indices: SharedPageArenaStats;
    readonly payload: SharedPageArenaStats;
    readonly usedBytes: number;
    readonly peakUsedBytes: number;
    readonly residentPages: number;
    readonly pinnedPages: number;
    readonly referencedPages: number;
    readonly peakResidentPages: number;
    readonly installs: number;
    readonly uploads: number;
    readonly uploadBytes: number;
    readonly payloadBytesResident: number;
    readonly renderBytesResident: number;
    readonly evictions: number;
    readonly evictionReasons: Readonly<Record<SharedGpuPageEvictReason, number>>;
    readonly evictedBytes: number;
    readonly hits: number;
    readonly misses: number;
    readonly hitRate: number;
    readonly touches: number;
    readonly touchEvents: number;
    readonly oversizeRejects: number;
    readonly budgetExhausted: number;
    readonly deferred: number;
    readonly sharedPageHits: number;
    /** #1059 解码数据流（vertexPos/vertexNormal/indices/payload）跨实例共享统计 */
    readonly sharedStreamPages: number;
    readonly sharedStreamHits: number;
    /** indices/payload 复用块总数与字节数（每块 = blockBytes） */
    readonly sharedStreamBlocksSaved: number;
    readonly sharedStreamBytesSaved: number;
    /** 顶点流（vertexPos+vertexNormal）复用块总数与字节数（每块 = blockBytes + blockBytes/4） */
    readonly sharedStreamVertexBlocksSaved: number;
    readonly sharedStreamVertexBytesSaved: number;
    readonly sharedStreamActiveKeys: number;
    readonly owners: number;
    readonly perOwner: Readonly<Record<string, SharedGpuOwnerStats>>;
    readonly gpuBuffers: {
        readonly vertexPosBytes: number;
        readonly vertexNormalBytes: number;
        readonly indicesBytes: number;
        readonly payloadBytes: number;
        readonly totalBytes: number;
        readonly device: boolean;
    };
}

export interface SharedGpuOwnerHooks
{
    readonly pinnedPages?: readonly number[];
    readonly estimatePageExtent?: (pageId: number) => SharedGpuPageExtent | null;
    readonly onUpload?: (event: SharedGpuPageUploadEvent) => void;
    readonly onEvict?: (event: SharedGpuPageEvictEvent) => void;
    /** #1059 Phase E2：页的解码数据共享键（同资产同页 → 同键；缺省按 owner 隔离） */
    readonly shareKeyForPage?: (pageId: number) => string;
}

export interface SharedGpuResidencyPlanResult
{
    readonly requests: readonly number[];
    readonly evictions: readonly string[];
    readonly deferred: number;
}

export interface SharedGpuPageInstallInfo
{
    readonly frame: number;
    readonly lodLevel?: number;
    readonly clusterStart?: number;
    readonly clusterCount?: number;
    readonly vertexCount: number;
    readonly indexWordCount: number;
    readonly payloadBytes?: number;
    readonly pinned?: boolean;
    /** 本 owner 的本地保护页（在途/当前需求），不会被淘汰 */
    readonly protectedPages?: ReadonlySet<number>;
    /** #1059 Phase E2：解码数据共享键（缺省用 owner 的 shareKeyForPage(pageId)） */
    readonly shareKey?: string;
}

export interface SharedGpuPageInstallResult
{
    readonly ok: boolean;
    readonly key: string;
    readonly layout: SharedGpuPageLayout | null;
    readonly evicted: readonly string[];
    readonly reused: boolean;
    readonly reason?: string;
}

export interface SharedGpuFeedbackApplyResult
{
    readonly ownerId: string;
    readonly frame: number;
    readonly touched: readonly number[];
    readonly hits: number;
    readonly misses: number;
    readonly missingPages: readonly number[];
    readonly touchedResident: readonly number[];
}

export interface SharedGpuPagePool
{
    readonly owner: 'gpu' | 'memory';
    readonly device: GPUDevice | null;
    readonly blockBytes: number;
    readonly budgetBytes: number;
    readonly gpuBufferBytes: number;
    readonly views: {
        readonly vertexPos: Float32Array;
        readonly vertexNormal: Uint32Array;
        readonly indices: Uint32Array;
        readonly payload: Uint8Array;
    };
    readonly gpuBuffers: {
        readonly vertexPos: GPUBuffer | null;
        readonly vertexNormal: GPUBuffer | null;
        readonly indices: GPUBuffer | null;
        readonly payload: GPUBuffer | null;
    };
    readonly registerOwner: (ownerId: string, hooks?: SharedGpuOwnerHooks) => void;
    readonly unregisterOwner: (ownerId: string) => void;
    readonly isResident: (ownerId: string, pageId: number) => boolean;
    readonly getLayout: (ownerId: string, pageId: number) => SharedGpuPageLayout | null;
    readonly residentPagesOf: (ownerId: string) => number[];
    readonly acquire: (ownerId: string, pageId: number, refOwnerId: string) => number;
    readonly releaseRefOwner: (refOwnerId: string) => string[];
    readonly refCount: (ownerId: string, pageId: number) => number;
    readonly applyFeedback: (ownerId: string, touchedPages: readonly number[], frame: number) => SharedGpuFeedbackApplyResult;
    readonly touch: (ownerId: string, pageId: number, frame: number) => boolean;
    readonly planAndEvict: (
        ownerId: string,
        demandPages: readonly number[],
        frame: number,
        protectedPages?: ReadonlySet<number>,
    ) => SharedGpuResidencyPlanResult;
    readonly installPage: (
        ownerId: string,
        pageId: number,
        payload: Uint8Array,
        info: SharedGpuPageInstallInfo,
    ) => SharedGpuPageInstallResult;
    readonly evictPage: (ownerId: string, pageId: number, reason?: SharedGpuPageEvictReason, frame?: number) => boolean;
    readonly evictLRU: (ownerId: string, count: number, protectedPages?: ReadonlySet<number>, frame?: number) => string[];
    readonly writeStream: (stream: 'vertexPos' | 'vertexNormal' | 'indices' | 'payload', byteOffset: number, data: ArrayBufferView) => void;
    /** 回读共享 GPU 缓冲片段（需提供 webgpu；无 GPU 时返回 CPU 镜像拷贝） */
    readonly readStreamBytes: (stream: 'vertexPos' | 'vertexNormal' | 'indices' | 'payload', byteOffset: number, byteLength: number) => Promise<Uint8Array>;
    readonly stats: () => SharedGpuPagePoolStats;
    readonly reset: () => void;
    readonly dispose: () => void;
}

interface OwnerState
{
    readonly ownerId: string;
    readonly pinnedPages: Set<number>;
    estimatePageExtent?: (pageId: number) => SharedGpuPageExtent | null;
    onUpload?: (event: SharedGpuPageUploadEvent) => void;
    onEvict?: (event: SharedGpuPageEvictEvent) => void;
    shareKeyForPage?: (pageId: number) => string;
    resident: number;
    peakResident: number;
    installs: number;
    evictions: number;
    hits: number;
    misses: number;
    payloadBytes: number;
    renderBytes: number;
}

interface ResidentEntry
{
    readonly key: string;
    readonly ownerId: string;
    readonly pageId: number;
    readonly layout: SharedGpuPageLayout;
    readonly byteSize: number;
    readonly payloadBytes: number;
    readonly renderBytes: number;
    readonly lodLevel: number;
    readonly clusterStart: number;
    readonly clusterCount: number;
    readonly installSeq: number;
    readonly pinned: boolean;
    lastTouchFrame: number;
    touchCount: number;
    /** #1059 Phase E2：该页引用的解码数据共享记录键（indices/payload） */
    sharedStreamKey?: string;
}

interface SharedStreamRecord
{
    readonly shareKey: string;
    readonly vertexBlockStart: number;
    readonly vertexBlockCount: number;
    readonly indexBlockStart: number;
    readonly indexBlockCount: number;
    readonly payloadBlockStart: number;
    readonly payloadBlockCount: number;
    readonly payloadBytes: number;
    readonly refs: Set<string>;
}

interface GpuBufferHolder
{
    readonly holder: WGPUBuffer;
    readonly raw: GPUBuffer;
}

/** 创建跨 runtime 统一 GPU 4 KB 页池（闭包工厂，无模块级副作用）。 */
export function createSharedGpuPagePool(options: SharedGpuPagePoolOptions = {}): SharedGpuPagePool
{
    const maxPageBytes = Math.max(4, Math.floor(options.maxPageBytes ?? 16384));
    // 页大小可配置（Phase 1）：16 KiB 保持 4 KiB 块（逐字节兼容旧资产）；32/64 KiB 默认把块放大到
    // maxPageBytes/4，使单页载荷仍只占 ≤4 块，同时保持块大小为 16 的倍数。显式 blockBytes 仍按原
    // 约束校验（maxPageBytes ≤ blockBytes*4）。
    const defaultBlockBytes = maxPageBytes === 65536 ? 16384 : (maxPageBytes === 32768 ? 8192 : 4096);
    const blockBytes = Math.floor(options.blockBytes ?? defaultBlockBytes);
    const budgetBytes = options.memoryBudgetBytes !== undefined
        ? Math.floor(options.memoryBudgetBytes)
        : Math.floor((options.memoryBudgetMB ?? 8) * 1024 * 1024);
    const retainPayload = options.retainPayload !== false;
    const dedupeDecodedStreams = options.dedupeDecodedStreams === true;

    if (!Number.isFinite(blockBytes) || blockBytes <= 0 || blockBytes % 16 !== 0)
    {
        throw new Error(`共享 GPU 页池 blockBytes 非法：${options.blockBytes}`);
    }
    if (!Number.isFinite(budgetBytes) || budgetBytes < 64 * 1024)
    {
        throw new Error(`共享 GPU 页池预算非法：${budgetBytes}`);
    }
    if (!Number.isFinite(maxPageBytes) || maxPageBytes <= 0 || maxPageBytes > blockBytes * 4)
    {
        throw new Error(`共享 GPU 页池 maxPageBytes 非法：${options.maxPageBytes}`);
    }
    const shares = {
        vertex: Math.max(0, options.streamShares?.vertex ?? 0.50),
        indices: Math.max(0, options.streamShares?.indices ?? 0.24),
        payload: retainPayload ? Math.max(0, options.streamShares?.payload ?? 0.26) : 0,
    };
    const shareSum = shares.vertex + shares.indices + shares.payload;

    if (shareSum > 1.0001 || shareSum <= 0)
    {
        throw new Error(`共享 GPU 页池 streamShares 非法：${shareSum}`);
    }
    // 各流容量按 4 KB 块对齐（vertex 按 pos 4 KB 块，normal 容量 = pos/4 保证同一顶点块号）
    const vertexPosBytes = Math.max(blockBytes, Math.floor((budgetBytes * shares.vertex * 0.8) / blockBytes) * blockBytes);
    const vertexNormalBytes = vertexPosBytes / 4;
    const vertexBlocks = vertexPosBytes / blockBytes;
    const indicesBytes = Math.max(shares.indices > 0 ? blockBytes : 0, Math.floor((budgetBytes * shares.indices) / blockBytes) * blockBytes);
    const payloadBytesCap = retainPayload
        ? Math.max(blockBytes, Math.floor((budgetBytes * shares.payload) / blockBytes) * blockBytes)
        : 0;
    const gpuBufferBytes = vertexPosBytes + vertexNormalBytes + indicesBytes + payloadBytesCap;

    const vertexArena = createSharedPageArena({ memoryBudgetBytes: vertexBlocks * blockBytes, blockBytes });
    // indices 份额为 0 时禁用索引流：仍保留 1 块占位（arena 不接受 0 预算），实际分配由 blocks/容量校验拒绝
    const indexArena = createSharedPageArena({ memoryBudgetBytes: Math.max(blockBytes, indicesBytes), blockBytes });
    const payloadArena = createSharedPageArena({ memoryBudgetBytes: Math.max(blockBytes, payloadBytesCap), blockBytes });
    const dummyPayloadBlocks = payloadBytesCap > 0 ? 1 : 0;

    // 保留块 0 作为全零哑页（簇默认 geom 指向 0）——vertex 块 0 同时覆盖 vertexPos/normal 0 基址
    vertexArena.allocate(blockBytes);
    if (indicesBytes > 0) indexArena.allocate(blockBytes);
    if (dummyPayloadBlocks > 0) payloadArena.allocate(blockBytes);

    // 缓冲镜像（无 GPU 时用于确定性内容校验；有 GPU 时作为初始零数据）
    const vertexPosBuffer = new ArrayBuffer(vertexPosBytes);
    const vertexNormalBuffer = new ArrayBuffer(vertexNormalBytes);
    const indicesBuffer = new ArrayBuffer(indicesBytes);
    const payloadBuffer = new ArrayBuffer(payloadBytesCap);
    const views = {
        vertexPos: new Float32Array(vertexPosBuffer),
        vertexNormal: new Uint32Array(vertexNormalBuffer),
        indices: new Uint32Array(indicesBuffer),
        payload: new Uint8Array(payloadBuffer),
    };
    const device = options.device ?? null;
    const gpuHolder: { vertexPos: GpuBufferHolder | null; vertexNormal: GpuBufferHolder | null; indices: GpuBufferHolder | null; payload: GpuBufferHolder | null } = {
        vertexPos: null,
        vertexNormal: null,
        indices: null,
        payload: null,
    };

    function createGpuHolder(arrayBuffer: ArrayBuffer, _label: string): GpuBufferHolder
    {
        if (!device) throw new Error('无 GPU 设备');
        const buffer = Buffer.getBuffer(arrayBuffer);
        const holder = WGPUBuffer.getInstance(device, buffer);

        holder.retain();

        return { holder, raw: holder.gpuBuffer };
    }

    if (device)
    {
        if (gpuBufferBytes > device.limits?.maxStorageBufferBindingSize)
        {
            throw new Error(`共享 GPU 页池总容量 ${gpuBufferBytes} B 超出单绑定上限 ${device.limits.maxStorageBufferBindingSize}`);
        }
        gpuHolder.vertexPos = createGpuHolder(vertexPosBuffer, 'vm-shared-vertexPos');
        gpuHolder.vertexNormal = createGpuHolder(vertexNormalBuffer, 'vm-shared-vertexNormal');
        if (indicesBytes > 0) gpuHolder.indices = createGpuHolder(indicesBuffer, 'vm-shared-indices');
        if (payloadBytesCap > 0) gpuHolder.payload = createGpuHolder(payloadBuffer, 'vm-shared-payload');
    }

    const owners = new Map<string, OwnerState>();
    const resident = new Map<string, ResidentEntry>();
    const refOwners = new Map<string, Set<string>>();
    let installSeq = 0;
    let peakResidentPages = 0;
    let peakUsedBytes = 0;
    let installs = 0;
    let uploads = 0;
    let uploadBytes = 0;
    let evictions = 0;
    let evictedBytes = 0;
    let hits = 0;
    let misses = 0;
    let touches = 0;
    let touchEvents = 0;
    let oversizeRejects = 0;
    let budgetExhausted = 0;
    let deferred = 0;
    let sharedPageHits = 0;
    let sharedStreamPages = 0;
    let sharedStreamHits = 0;
    let sharedStreamBlocksSaved = 0;
    let sharedStreamBytesSaved = 0;
    let sharedStreamVertexBlocksSaved = 0;
    let sharedStreamVertexBytesSaved = 0;
    const sharedStreams = new Map<string, SharedStreamRecord>();
    let disposed = false;
    const evictionReasons: Record<SharedGpuPageEvictReason, number> = { lru: 0, budget: 0, manual: 0, reset: 0 };

    function requireOwner(ownerId: string): OwnerState
    {
        let owner = owners.get(ownerId);

        if (!owner)
        {
            owner = {
                ownerId,
                pinnedPages: new Set<number>(),
                resident: 0,
                peakResident: 0,
                installs: 0,
                evictions: 0,
                hits: 0,
                misses: 0,
                payloadBytes: 0,
                renderBytes: 0,
            };
            owners.set(ownerId, owner);
        }

        return owner;
    }

    function isValidPageId(pageId: number): boolean
    {
        return Number.isInteger(pageId) && pageId >= 0;
    }

    function isRefProtected(key: string): boolean
    {
        return (refOwners.get(key)?.size ?? 0) > 0;
    }

    function blocksForVertex(vertexCount: number): number
    {
        if (!Number.isFinite(vertexCount) || vertexCount <= 0) return 0;

        return Math.ceil((Math.ceil(vertexCount) * 16) / blockBytes);
    }

    function blocksForIndices(indexWordCount: number): number
    {
        if (!Number.isFinite(indexWordCount) || indexWordCount <= 0) return 0;

        return Math.ceil((Math.ceil(indexWordCount) * 4) / blockBytes);
    }

    function blocksForPayload(payloadBytes: number): number
    {
        if (!retainPayload || !Number.isFinite(payloadBytes) || payloadBytes <= 0) return 0;

        return Math.ceil(Math.ceil(payloadBytes) / blockBytes);
    }

    function freeBlocks(arena: SharedPageArena): number
    {
        const s = arena.stats();

        return s.totalBlocks - s.usedBlocks;
    }

    function usedBytesTotal(): number
    {
        const vUsed = vertexArena.stats().usedBlocks;
        const iUsed = indexArena.stats().usedBlocks;
        const pUsed = payloadArena.stats().usedBlocks;

        // vertex 块 = pos 4 KB + normal 1 KB = 5 KB
        return vUsed * (blockBytes + blockBytes / 4) + iUsed * blockBytes + pUsed * blockBytes;
    }

    function pickLruVictim(protectedKeys?: ReadonlySet<string>): ResidentEntry | null
    {
        let best: ResidentEntry | null = null;

        for (const entry of resident.values())
        {
            if (entry.pinned) continue;
            if (owners.get(entry.ownerId)?.pinnedPages.has(entry.pageId)) continue;
            if (isRefProtected(entry.key)) continue;
            if (protectedKeys?.has(entry.key)) continue;
            if (!best
                || entry.lastTouchFrame < best.lastTouchFrame
                || (entry.lastTouchFrame === best.lastTouchFrame && entry.installSeq < best.installSeq)
                || (entry.lastTouchFrame === best.lastTouchFrame && entry.installSeq === best.installSeq && entry.key < best.key))
            {
                best = entry;
            }
        }

        return best;
    }

    function doEvict(entry: ResidentEntry, reason: SharedGpuPageEvictReason, frame: number): void
    {
        resident.delete(entry.key);
        const sharedRec = entry.sharedStreamKey ? sharedStreams.get(entry.sharedStreamKey) : undefined;
        let releaseVertices = entry.layout.vertexBlockCount > 0;
        let releaseIndices = entry.layout.indexBlockCount > 0 && indicesBytes > 0;
        let releasePayload = entry.layout.payloadBlockCount > 0 && payloadBytesCap > 0;

        if (sharedRec)
        {
            sharedRec.refs.delete(entry.key);
            if (sharedRec.refs.size > 0)
            {
                // 仍有其它实例引用共享块：vertexPos/vertexNormal/indices/payload 均不释放
                releaseVertices = false;
                releaseIndices = false;
                releasePayload = false;
            }
            else
            {
                // 最后一个引用：按共享记录释放全部共享块（先按记录释放，避免依赖各自 layout 重复释放）
                sharedStreams.delete(sharedRec.shareKey);
                if (sharedRec.vertexBlockCount > 0) vertexArena.free(sharedRec.vertexBlockStart, sharedRec.vertexBlockCount);
                if (sharedRec.indexBlockCount > 0 && indicesBytes > 0) indexArena.free(sharedRec.indexBlockStart, sharedRec.indexBlockCount);
                if (sharedRec.payloadBlockCount > 0 && payloadBytesCap > 0) payloadArena.free(sharedRec.payloadBlockStart, sharedRec.payloadBlockCount);
                releaseVertices = false;
                releaseIndices = false;
                releasePayload = false;
            }
        }
        if (releaseVertices) vertexArena.free(entry.layout.vertexBlockStart, entry.layout.vertexBlockCount);
        if (releaseIndices) indexArena.free(entry.layout.indexBlockStart, entry.layout.indexBlockCount);
        if (releasePayload) payloadArena.free(entry.layout.payloadBlockStart, entry.layout.payloadBlockCount);
        const owner = requireOwner(entry.ownerId);

        owner.resident--;
        owner.evictions++;
        owner.payloadBytes -= entry.payloadBytes;
        owner.renderBytes -= entry.renderBytes;
        evictions++;
        evictedBytes += entry.byteSize;
        evictionReasons[reason]++;
        const ev = {
            key: entry.key,
            ownerId: entry.ownerId,
            pageId: entry.pageId,
            layout: entry.layout,
            reason,
            frame,
        };

        owners.get(entry.ownerId)?.onEvict?.(ev);
        options.onEvict?.(ev);
    }

    function touchEntry(entry: ResidentEntry, frame: number): void
    {
        entry.lastTouchFrame = Math.max(entry.lastTouchFrame, frame);
        entry.touchCount++;
        touches++;
    }

    function applyFeedback(ownerId: string, touchedPages: readonly number[], frame: number): SharedGpuFeedbackApplyResult
    {
        const seen = new Set<number>();
        const touched: number[] = [];

        for (const page of touchedPages)
        {
            if (!isValidPageId(page) || seen.has(page)) continue;
            seen.add(page);
            touched.push(page);
        }
        const owner = requireOwner(ownerId);
        const missingPages: number[] = [];
        const touchedResident: number[] = [];
        let hitCount = 0;
        let missCount = 0;

        for (const pageId of touched)
        {
            const key = encodeSharedPageKey(ownerId, pageId);
            const entry = resident.get(key);

            if (entry)
            {
                hitCount++;
                hits++;
                owner.hits++;
                touchEntry(entry, frame);
                touchedResident.push(pageId);
                if (isRefProtected(key)) sharedPageHits++;
            }
            else
            {
                missCount++;
                misses++;
                owner.misses++;
                missingPages.push(pageId);
            }
        }
        touchEvents++;

        return { ownerId, frame, touched, hits: hitCount, misses: missCount, missingPages, touchedResident };
    }

    function touch(ownerId: string, pageId: number, frame: number): boolean
    {
        const entry = resident.get(encodeSharedPageKey(ownerId, pageId));

        if (!entry) return false;
        touchEntry(entry, frame);

        return true;
    }

    function extendFromOwner(ownerId: string, pageId: number): SharedGpuPageExtent | null
    {
        const owner = requireOwner(ownerId);
        const estimate = owner.estimatePageExtent?.(pageId);

        if (estimate) return estimate;

        return null;
    }

    function resolveShareKey(ownerId: string, pageId: number, explicit?: string): string
    {
        if (!dedupeDecodedStreams) return '';
        if (explicit) return explicit;
        const owner = owners.get(ownerId);

        return owner?.shareKeyForPage?.(pageId) ?? '';
    }

    function planAndEvict(
        ownerId: string,
        demandPages: readonly number[],
        frame: number,
        protectedPages?: ReadonlySet<number>,
    ): SharedGpuResidencyPlanResult
    {
        const owner = requireOwner(ownerId);
        const seen = new Set<number>();
        const protect = new Set<string>();

        if (protectedPages) for (const p of protectedPages) if (isValidPageId(p)) protect.add(encodeSharedPageKey(ownerId, p));
        interface Need
        {
            pageId: number;
            key: string;
            vBlocks: number;
            iBlocks: number;
            pBlocks: number;
            shareKey: string;
        }
        const missing: Need[] = [];
        let deferredCount = 0;

        for (const pageId of demandPages)
        {
            if (!isValidPageId(pageId) || seen.has(pageId)) continue;
            seen.add(pageId);
            const key = encodeSharedPageKey(ownerId, pageId);

            if (resident.has(key))
            {
                protect.add(key);

                continue;
            }
            const extent = extendFromOwner(ownerId, pageId);

            if (!extent)
            {
                deferredCount++;
                continue;
            }
            const vBlocks = blocksForVertex(extent.vertexCount);
            const iBlocks = blocksForIndices(extent.indexWordCount);
            const pBlocks = blocksForPayload(extent.payloadBytes ?? maxPageBytes);
            const shareKey = resolveShareKey(ownerId, pageId);
            const existingShared = shareKey ? sharedStreams.get(shareKey) : undefined;
            const sharedMatch = !!existingShared
                && existingShared.vertexBlockCount === vBlocks
                && existingShared.indexBlockCount === iBlocks
                && existingShared.payloadBlockCount === pBlocks
                && existingShared.payloadBytes === (extent.payloadBytes ?? maxPageBytes);

            if (vBlocks > vertexBlocks || iBlocks > (indicesBytes > 0 ? indicesBytes / blockBytes : 0) || pBlocks > payloadBytesCap / blockBytes)
            {
                deferredCount++;

                continue;
            }
            missing.push({
                pageId,
                key,
                vBlocks: sharedMatch ? 0 : vBlocks,
                iBlocks: sharedMatch ? 0 : iBlocks,
                pBlocks: sharedMatch ? 0 : pBlocks,
                shareKey,
            });
        }
        const requests: number[] = [];
        const evictionsLocal: string[] = [];
        const reserved = { v: 0, i: 0, p: 0 };
        const canFit = (need: Need): boolean =>
            freeBlocks(vertexArena) - reserved.v >= need.vBlocks
            && freeBlocks(indexArena) - reserved.i >= need.iBlocks
            && freeBlocks(payloadArena) - reserved.p >= need.pBlocks;

        for (const need of missing)
        {
            let ok = true;

            while (!canFit(need))
            {
                const victim = pickLruVictim(protect);

                if (!victim)
                {
                    budgetExhausted++;
                    ok = false;
                    break;
                }
                doEvict(victim, 'budget', frame);
                evictionsLocal.push(victim.key);
            }
            if (!ok)
            {
                deferredCount++;

                continue;
            }
            reserved.v += need.vBlocks;
            reserved.i += need.iBlocks;
            reserved.p += need.pBlocks;
            requests.push(need.pageId);
            void need.shareKey;
        }
        deferred += deferredCount;
        // 统计按 owner 口径（其它 owner 被淘汰仅记录全局 + 回调）
        void owner;

        return { requests, evictions: evictionsLocal, deferred: deferredCount };
    }

    function installPage(
        ownerId: string,
        pageId: number,
        payload: Uint8Array,
        info: SharedGpuPageInstallInfo,
    ): SharedGpuPageInstallResult
    {
        const key = encodeSharedPageKey(ownerId, pageId);
        const owner = requireOwner(ownerId);

        if (disposed) return { ok: false, key, layout: null, evicted: [], reused: false, reason: 'disposed' };
        if (!isValidPageId(pageId) || !ownerId)
        {
            return { ok: false, key, layout: null, evicted: [], reused: false, reason: 'invalid-page-id' };
        }
        const existing = resident.get(key);

        if (existing)
        {
            touchEntry(existing, info.frame);

            return { ok: true, key, layout: existing.layout, evicted: [], reused: true };
        }
        if (!(payload instanceof Uint8Array) || payload.byteLength === 0)
        {
            return { ok: false, key, layout: null, evicted: [], reused: false, reason: 'empty-payload' };
        }
        if (payload.byteLength > maxPageBytes)
        {
            oversizeRejects++;

            return { ok: false, key, layout: null, evicted: [], reused: false, reason: 'payload-too-large' };
        }
        const vertexCount = Math.max(0, Math.floor(info.vertexCount || 0));
        const indexWordCount = Math.max(0, Math.floor(info.indexWordCount || 0));
        const decodedPayloadBytes = info.payloadBytes ?? payload.byteLength;
        const vBlocks = blocksForVertex(vertexCount);
        const iBlocks = blocksForIndices(indexWordCount);
        const pBlocks = blocksForPayload(decodedPayloadBytes);
        const shareKey = resolveShareKey(ownerId, pageId, info.shareKey);
        let sharedRec = shareKey ? sharedStreams.get(shareKey) : undefined;
        const canShare = !!sharedRec
            && sharedRec.vertexBlockCount === vBlocks
            && sharedRec.indexBlockCount === iBlocks
            && sharedRec.payloadBlockCount === pBlocks
            && sharedRec.payloadBytes === decodedPayloadBytes;
        const reuseVertices = canShare && vBlocks > 0;
        const reuseIndices = canShare && iBlocks > 0;
        const reusePayload = canShare && pBlocks > 0;
        const needVBlocks = reuseVertices ? 0 : vBlocks;
        const needIBlocks = reuseIndices ? 0 : iBlocks;
        const needPBlocks = reusePayload ? 0 : pBlocks;

        if (vBlocks > vertexBlocks || iBlocks > (indicesBytes > 0 ? indicesBytes / blockBytes : 0) || pBlocks > payloadBytesCap / blockBytes)
        {
            budgetExhausted++;

            return { ok: false, key, layout: null, evicted: [], reused: false, reason: 'budget-exhausted' };
        }
        const protect = new Set<string>();

        if (info.protectedPages) for (const p of info.protectedPages) protect.add(encodeSharedPageKey(ownerId, p));
        const evicted: string[] = [];
        // 与 arena.allocate 的连续块 best-fit 判据一致：必须存在足够大的连续空闲段（而非仅空闲块总数）
        const canAlloc = (arena: SharedPageArena, bytes: number): boolean => bytes <= 0 || arena.canAllocate(bytes);
        const canFit = (): boolean =>
            (needVBlocks === 0 || canAlloc(vertexArena, vertexCount * 16))
            && (needIBlocks === 0 || canAlloc(indexArena, indexWordCount * 4))
            && (needPBlocks === 0 || canAlloc(payloadArena, pBlocks > 0 ? decodedPayloadBytes : 0));

        while (!canFit())
        {
            const victim = pickLruVictim(protect);

            if (!victim)
            {
                budgetExhausted++;

                return { ok: false, key, layout: null, evicted, reused: false, reason: 'budget-exhausted' };
            }
            doEvict(victim, 'lru', info.frame);
            evicted.push(victim.key);
            // 伙伴页可能已被淘汰并释放共享记录：重新解析
            sharedRec = shareKey ? sharedStreams.get(shareKey) : undefined;
            const canShareNow = !!sharedRec
                && sharedRec.vertexBlockCount === vBlocks
                && sharedRec.indexBlockCount === iBlocks
                && sharedRec.payloadBlockCount === pBlocks
                && sharedRec.payloadBytes === decodedPayloadBytes;

            if (!canShareNow && (reuseVertices || reuseIndices || reusePayload))
            {
                // 共享块已释放：改为完整分配（canFit 将按未共享需求重新检查）
                return installPage(ownerId, pageId, payload, { ...info, shareKey: undefined });
            }
        }
        const vAlloc = needVBlocks > 0 ? vertexArena.allocate(vertexCount * 16) : null;
        const iAlloc = needIBlocks > 0 ? indexArena.allocate(indexWordCount * 4) : null;
        const pAlloc = needPBlocks > 0 ? payloadArena.allocate(decodedPayloadBytes) : null;

        if ((needVBlocks > 0 && !vAlloc) || (needIBlocks > 0 && !iAlloc) || (needPBlocks > 0 && !pAlloc))
        {
            if (vAlloc) vertexArena.free(vAlloc.blockStart, vAlloc.blockCount);
            if (iAlloc) indexArena.free(iAlloc.blockStart, iAlloc.blockCount);
            if (pAlloc) payloadArena.free(pAlloc.blockStart, pAlloc.blockCount);
            budgetExhausted++;

            return { ok: false, key, layout: null, evicted, reused: false, reason: 'budget-exhausted' };
        }
        const vertexBlockStart = reuseVertices ? sharedRec!.vertexBlockStart : (vAlloc?.blockStart ?? 0);
        const vertexBlockCount = reuseVertices ? sharedRec!.vertexBlockCount : (vAlloc?.blockCount ?? 0);
        const indexBlockStart = reuseIndices ? sharedRec!.indexBlockStart : (iAlloc?.blockStart ?? 0);
        const indexBlockCount = reuseIndices ? sharedRec!.indexBlockCount : (iAlloc?.blockCount ?? 0);
        const payloadBlockStart = reusePayload ? sharedRec!.payloadBlockStart : (pAlloc?.blockStart ?? 0);
        const payloadBlockCount = reusePayload ? sharedRec!.payloadBlockCount : (pAlloc?.blockCount ?? 0);
        const layout: SharedGpuPageLayout = {
            vertexBlockStart,
            vertexBlockCount,
            vertexPosByteOffset: vertexBlockStart * blockBytes,
            vertexNormalByteOffset: vertexBlockStart * (blockBytes / 4),
            vertBase: vertexBlockStart * (blockBytes / 16),
            indexBlockStart,
            indexBlockCount,
            indicesByteOffset: indexBlockStart * blockBytes,
            indexBaseWord: indexBlockStart * (blockBytes / 4),
            payloadBlockStart,
            payloadBlockCount,
            payloadByteOffset: payloadBlockStart * blockBytes,
            payloadBytes: decodedPayloadBytes,
            vertexCount,
            indexWordCount,
            byteSize: (reuseVertices ? 0 : vertexBlockCount * (blockBytes + blockBytes / 4))
                + (reuseIndices ? 0 : indexBlockCount * blockBytes)
                + (reusePayload ? 0 : payloadBlockCount * blockBytes),
            sharedVertices: reuseVertices,
            sharedIndices: reuseIndices,
            sharedPayload: reusePayload,
        };
        let sharedStreamKey: string | undefined;

        if (shareKey && (vBlocks > 0 || iBlocks > 0 || pBlocks > 0))
        {
            if (canShare && sharedRec)
            {
                sharedRec.refs.add(key);
                sharedStreamKey = shareKey;
                sharedStreamHits++;
                sharedStreamPages++;
                const savedBlocks = (reuseIndices ? iBlocks : 0) + (reusePayload ? pBlocks : 0);
                const savedVertexBlocks = reuseVertices ? vBlocks : 0;

                sharedStreamBlocksSaved += savedBlocks;
                sharedStreamBytesSaved += savedBlocks * blockBytes;
                sharedStreamVertexBlocksSaved += savedVertexBlocks;
                sharedStreamVertexBytesSaved += savedVertexBlocks * (blockBytes + blockBytes / 4);
            }
            else if (!sharedRec)
            {
                const rec: SharedStreamRecord = {
                    shareKey,
                    vertexBlockStart,
                    vertexBlockCount,
                    indexBlockStart,
                    indexBlockCount,
                    payloadBlockStart,
                    payloadBlockCount,
                    payloadBytes: decodedPayloadBytes,
                    refs: new Set([key]),
                };

                sharedStreams.set(shareKey, rec);
                sharedStreamKey = shareKey;
            }
        }
        const renderBytes = vertexCount * 20 + indexWordCount * 4;
        const entry: ResidentEntry = {
            key,
            ownerId,
            pageId,
            layout,
            byteSize: layout.byteSize,
            payloadBytes: decodedPayloadBytes,
            renderBytes,
            lodLevel: info.lodLevel ?? 0,
            clusterStart: info.clusterStart ?? 0,
            clusterCount: info.clusterCount ?? 0,
            installSeq: installSeq++,
            pinned: !!info.pinned || owner.pinnedPages.has(pageId),
            lastTouchFrame: info.frame,
            touchCount: 1,
            sharedStreamKey,
        };

        resident.set(key, entry);
        owner.resident++;
        if (owner.resident > owner.peakResident) owner.peakResident = owner.resident;
        owner.installs++;
        owner.payloadBytes += decodedPayloadBytes;
        owner.renderBytes += renderBytes;
        installs++;
        uploads++;
        uploadBytes += layout.byteSize;
        touches++;
        if (resident.size > peakResidentPages) peakResidentPages = resident.size;
        const used = usedBytesTotal();

        if (used > peakUsedBytes) peakUsedBytes = used;
        const event: SharedGpuPageUploadEvent = {
            key,
            ownerId,
            pageId,
            layout,
            payload,
            byteSize: layout.byteSize,
            lodLevel: info.lodLevel ?? 0,
            clusterStart: info.clusterStart ?? 0,
            clusterCount: info.clusterCount ?? 0,
            frame: info.frame,
        };

        owner.onUpload?.(event);
        options.onUpload?.(event);

        return { ok: true, key, layout, evicted, reused: false };
    }

    function evictPage(ownerId: string, pageId: number, reason: SharedGpuPageEvictReason = 'manual', frame = 0): boolean
    {
        const key = encodeSharedPageKey(ownerId, pageId);
        const entry = resident.get(key);

        if (!entry) return false;
        if ((entry.pinned || owners.get(ownerId)?.pinnedPages.has(pageId)) && reason !== 'reset') return false;
        if (reason !== 'reset' && isRefProtected(key)) return false;
        doEvict(entry, reason, frame);

        return true;
    }

    function evictLRU(ownerId: string, count: number, protectedPages?: ReadonlySet<number>, frame = 0): string[]
    {
        const protect = new Set<string>();

        if (protectedPages) for (const p of protectedPages) if (isValidPageId(p)) protect.add(encodeSharedPageKey(ownerId, p));
        const evicted: string[] = [];
        const target = Math.max(0, Math.floor(count));

        for (let i = 0; i < target; i++)
        {
            const victim = pickLruVictim(protect);

            if (!victim) break;
            doEvict(victim, 'lru', frame);
            evicted.push(victim.key);
        }

        return evicted;
    }

    function writeStream(stream: 'vertexPos' | 'vertexNormal' | 'indices' | 'payload', byteOffset: number, data: ArrayBufferView): void
    {
        if (disposed) return;
        const raw = gpuHolder[stream]?.raw ?? null;

        if (raw && device)
        {
            device.queue.writeBuffer(raw, byteOffset, data.buffer as ArrayBuffer, data.byteOffset, data.byteLength);

            return;
        }
        // 无 GPU：写入 CPU 镜像（确定性内容校验/复用验证）
        const target = new Uint8Array(
            stream === 'vertexPos' ? vertexPosBuffer
                : stream === 'vertexNormal' ? vertexNormalBuffer
                    : stream === 'indices' ? indicesBuffer
                        : payloadBuffer,
            byteOffset,
            data.byteLength,
        );
        const src = new Uint8Array(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength);

        target.set(src);
    }

    async function readStreamBytes(
        stream: 'vertexPos' | 'vertexNormal' | 'indices' | 'payload',
        byteOffset: number,
        byteLength: number,
    ): Promise<Uint8Array>
    {
        const view = views[stream];

        if (device && options.webgpu)
        {
            const copied = await options.webgpu.readBuffer(view, byteOffset, byteLength);

            return new Uint8Array(copied);
        }
        const source = new Uint8Array(view.buffer as ArrayBuffer, view.byteOffset + byteOffset, byteLength);
        const copy = new Uint8Array(byteLength);

        copy.set(source);

        return copy;
    }

    function registerOwner(ownerId: string, hooks: SharedGpuOwnerHooks = {}): void
    {
        const owner = requireOwner(ownerId);

        owner.pinnedPages.clear();
        for (const p of hooks.pinnedPages ?? []) if (isValidPageId(p)) owner.pinnedPages.add(p);
        owner.estimatePageExtent = hooks.estimatePageExtent;
        owner.onUpload = hooks.onUpload;
        owner.onEvict = hooks.onEvict;
        owner.shareKeyForPage = hooks.shareKeyForPage;
    }

    function unregisterOwner(ownerId: string): void
    {
        const entries = Array.from(resident.values()).filter((e) => e.ownerId === ownerId);

        for (const entry of entries) doEvict(entry, 'reset', 0);
        const owner = owners.get(ownerId);

        if (owner)
        {
            owner.pinnedPages.clear();
            owner.onUpload = undefined;
            owner.onEvict = undefined;
            owner.estimatePageExtent = undefined;
            owner.shareKeyForPage = undefined;
        }
        for (const [key, set] of Array.from(refOwners.entries()))
        {
            if (!key.startsWith(`${ownerId}#`)) continue;
            set.clear();
            refOwners.delete(key);
        }
        owners.delete(ownerId);
    }

    function stats(): SharedGpuPagePoolStats
    {
        const vertex = vertexArena.stats();
        const indices = indexArena.stats();
        const payload = payloadArena.stats();
        const pinned = Array.from(resident.values()).filter((e) => e.pinned || owners.get(e.ownerId)?.pinnedPages.has(e.pageId)).length;
        let referenced = 0;

        for (const entry of resident.values()) if (isRefProtected(entry.key)) referenced++;
        const hitTotal = hits + misses;
        const perOwner: Record<string, SharedGpuOwnerStats> = {};

        for (const [id, o] of owners)
        {
            perOwner[id] = {
                residentPages: o.resident,
                peakResidentPages: o.peakResident,
                installedPages: o.installs,
                evictions: o.evictions,
                hits: o.hits,
                misses: o.misses,
                payloadBytes: o.payloadBytes,
                renderBytes: o.renderBytes,
            };
        }

        return {
            budgetBytes,
            gpuBufferBytes,
            blockBytes,
            vertex,
            indices,
            payload,
            usedBytes: usedBytesTotal(),
            peakUsedBytes,
            residentPages: resident.size,
            pinnedPages: pinned,
            peakResidentPages,
            referencedPages: referenced,
            installs,
            uploads,
            uploadBytes,
            payloadBytesResident: payload.usedBlocks * blockBytes,
            renderBytesResident: vertex.usedBlocks * blockBytes + vertex.usedBlocks * (blockBytes / 4) + indices.usedBlocks * blockBytes,
            evictions,
            evictionReasons: { ...evictionReasons },
            evictedBytes,
            hits,
            misses,
            hitRate: hitTotal > 0 ? hits / hitTotal : 0,
            touches,
            touchEvents,
            oversizeRejects,
            budgetExhausted,
            deferred,
            sharedPageHits,
            sharedStreamPages,
            sharedStreamHits,
            sharedStreamBlocksSaved,
            sharedStreamBytesSaved,
            sharedStreamVertexBlocksSaved,
            sharedStreamVertexBytesSaved,
            sharedStreamActiveKeys: sharedStreams.size,
            owners: owners.size,
            perOwner,
            gpuBuffers: {
                vertexPosBytes,
                vertexNormalBytes,
                indicesBytes,
                payloadBytes: payloadBytesCap,
                totalBytes: gpuBufferBytes,
                device: !!device,
            },
        };
    }

    function reset(): void
    {
        const entries = Array.from(resident.values());

        for (const entry of entries) doEvict(entry, 'reset', 0);
        sharedStreams.clear();
        vertexArena.reset();
        indexArena.reset();
        payloadArena.reset();
        vertexArena.allocate(blockBytes);
        if (indicesBytes > 0) indexArena.allocate(blockBytes);
        if (dummyPayloadBlocks > 0) payloadArena.allocate(blockBytes);
        for (const owner of owners.values())
        {
            owner.resident = 0;
            owner.payloadBytes = 0;
            owner.renderBytes = 0;
        }
        peakUsedBytes = 0;
    }

    function dispose(): void
    {
        if (disposed) return;
        disposed = true;
        for (const entry of Array.from(resident.values())) doEvict(entry, 'reset', 0);
        const holders = [gpuHolder.vertexPos, gpuHolder.vertexNormal, gpuHolder.indices, gpuHolder.payload];

        for (const h of holders)
        {
            if (!h) continue;
            h.holder.release();
        }
        if (device) flushDeferredReleases(device);
        gpuHolder.vertexPos = null;
        gpuHolder.vertexNormal = null;
        gpuHolder.indices = null;
        gpuHolder.payload = null;
    }

    return {
        owner: device ? 'gpu' : 'memory',
        device,
        blockBytes,
        budgetBytes,
        gpuBufferBytes,
        views,
        gpuBuffers: {
            vertexPos: gpuHolder.vertexPos?.raw ?? null,
            vertexNormal: gpuHolder.vertexNormal?.raw ?? null,
            indices: gpuHolder.indices?.raw ?? null,
            payload: gpuHolder.payload?.raw ?? null,
        },
        registerOwner,
        unregisterOwner,
        isResident: (ownerId, pageId) => resident.has(encodeSharedPageKey(ownerId, pageId)),
        getLayout: (ownerId, pageId) => resident.get(encodeSharedPageKey(ownerId, pageId))?.layout ?? null,
        residentPagesOf: (ownerId) => Array.from(resident.values()).filter((e) => e.ownerId === ownerId).map((e) => e.pageId).sort((a, b) => a - b),
        acquire: (ownerId, pageId, refOwnerId) =>
        {
            if (!isValidPageId(pageId)) throw new Error(`共享 GPU 页池非法页号：${pageId}`);
            const key = encodeSharedPageKey(ownerId, pageId);
            let set = refOwners.get(key);

            if (!set)
            {
                set = new Set<string>();
                refOwners.set(key, set);
            }
            if (set.has(refOwnerId)) return set.size;
            set.add(refOwnerId);
            if (resident.has(key)) sharedPageHits++;

            return set.size;
        },
        releaseRefOwner: (refOwnerId: string) =>
        {
            const released: string[] = [];

            for (const [key, set] of Array.from(refOwners.entries()))
            {
                if (!set.has(refOwnerId)) continue;
                set.delete(refOwnerId);
                if (set.size === 0)
                {
                    refOwners.delete(key);
                    released.push(key);
                }
            }

            return released;
        },
        refCount: (ownerId, pageId) => refOwners.get(encodeSharedPageKey(ownerId, pageId))?.size ?? 0,
        applyFeedback,
        touch,
        planAndEvict,
        installPage,
        evictPage,
        evictLRU,
        writeStream,
        readStreamBytes,
        stats,
        reset,
        dispose,
    };
}

/** #1059 Phase C：共享 GPU 页池的 runtime 适配器（实现 StreamingPagePool 接口，命名空间隔离各 runtime 页）。 */
export interface SharedGpuStreamingPagePoolAdapter extends StreamingPagePool
{
    readonly ownerId: string;
    readonly assetId: string;
    readonly shared: SharedGpuPagePool;
    readonly dispose: () => void;
    readonly getPageLayout: (pageId: number) => SharedGpuPageLayout | null;
    readonly getSharedStats: () => SharedGpuPagePoolStats;
}

export interface SharedGpuAdapterOptions
{
    readonly ownerId?: string;
    readonly pinnedPages?: readonly number[];
    readonly estimatePageExtent: (pageId: number) => SharedGpuPageExtent | null;
    readonly onUpload?: (event: SharedGpuPageUploadEvent) => void;
    readonly onEvict?: (event: SharedGpuPageEvictEvent) => void;
    /** 独立页池口径的 slotBytes（用于 capacitySlots/百分比统计/HUD；缺省按 maxPageBytes 估算） */
    readonly slotBytes?: number;
    readonly maxPageBytes?: number;
    readonly pinnedSlotCount?: number;
    /**
     * #1059 Phase E2：同资产不同变换实例的解码流共享键前缀（通常为 assetId）。
     * 提供时本 owner 的页 shareKey = `${prefix}#${pageId}`（indices/payload 跨实例共享；vertexPos 独立）。
     */
    readonly shareKeyPrefix?: string;
}

let adapterSeq = 0;

/** 创建绑定到共享 GPU 页池的 runtime 适配器（命名空间 = ownerId；多 runtime 共享同一缓冲与预算）。 */
export function createSharedGpuPagePoolAdapter(
    shared: SharedGpuPagePool,
    options: SharedGpuAdapterOptions,
): SharedGpuStreamingPagePoolAdapter
{
    const ownerId = options.ownerId ?? `shared-owner-${++adapterSeq}`;
    const assetId = ownerId;
    const pinnedList = Array.from(new Set(options.pinnedPages ?? [])).filter((p) => Number.isInteger(p) && p >= 0).sort((a, b) => a - b);
    const slotBytes = Math.max(1, Math.floor(options.slotBytes ?? options.maxPageBytes ?? 16384));
    let disposed = false;
    let touchEvents = 0;

    shared.registerOwner(ownerId, {
        pinnedPages: pinnedList,
        estimatePageExtent: options.estimatePageExtent,
        onUpload: options.onUpload,
        onEvict: options.onEvict,
        shareKeyForPage: options.shareKeyPrefix ? (pageId: number) => `${options.shareKeyPrefix}#${pageId}` : undefined,
    });

    const capacitySlots = Math.max(1, Math.floor(shared.gpuBufferBytes / slotBytes));

    function ownerStats() { return shared.stats().perOwner[ownerId] ?? {
        residentPages: 0,
        peakResidentPages: 0,
        installedPages: 0,
        evictions: 0,
        hits: 0,
        misses: 0,
        payloadBytes: 0,
        renderBytes: 0,
    }; }

    function mapLocalEvictions(keys: readonly string[]): number[] {
        const out: number[] = [];

        for (const key of keys) {
            const prefix = `${ownerId}#`;
            if (!key.startsWith(prefix)) continue;
            const id = Number(key.slice(prefix.length));
            if (Number.isInteger(id)) out.push(id);
        }

        return out;
    }

    const adapter: SharedGpuStreamingPagePoolAdapter = {
        ownerId,
        assetId,
        shared,
        capacitySlots,
        budgetBytes: shared.budgetBytes,
        slotBytes,
        isResident: (pageId) => shared.isResident(ownerId, pageId),
        getSlot: (pageId) => shared.getLayout(ownerId, pageId)?.vertexBlockStart ?? -1,
        residentPages: () => shared.residentPagesOf(ownerId),
        pinnedPages: () => pinnedList.slice(),
        applyFeedback: (touchedPages, frame) => {
            const r = shared.applyFeedback(ownerId, touchedPages, frame);
            touchEvents = shared.stats().touchEvents;

            return r;
        },
        touch: (pageId, frame) => shared.touch(ownerId, pageId, frame),
        planAndEvict: (demandPages, frame, protectedPages) => {
            const r = shared.planAndEvict(ownerId, demandPages, frame, protectedPages);
            const evictions = mapLocalEvictions(r.evictions);

            return { requests: r.requests, evictions, deferred: r.deferred };
        },
        installPage: (pageId, payload, info) => {
            const extent = options.estimatePageExtent(pageId) ?? {
                vertexCount: 0,
                indexWordCount: 0,
                payloadBytes: payload.byteLength,
            };
            const r = shared.installPage(ownerId, pageId, payload, {
                frame: info.frame,
                lodLevel: info.lodLevel,
                clusterStart: info.clusterStart,
                clusterCount: info.clusterCount,
                vertexCount: extent.vertexCount,
                indexWordCount: extent.indexWordCount,
                payloadBytes: payload.byteLength,
                pinned: info.pinned,
                protectedPages: info.protectedPages,
                shareKey: options.shareKeyPrefix ? `${options.shareKeyPrefix}#${pageId}` : undefined,
            });
            const evicted = mapLocalEvictions(r.evicted);

            return {
                ok: r.ok,
                slot: r.layout?.vertexBlockStart ?? -1,
                evicted,
                reused: r.reused,
                reason: r.reason,
            };
        },
        evictPage: (pageId, reason, frame) => shared.evictPage(ownerId, pageId, reason, frame),
        evictLRU: (count, protectedPages, frame) => mapLocalEvictions(shared.evictLRU(ownerId, count, protectedPages, frame)),
        stats: () => {
            const s = shared.stats();
            const o = ownerStats();
            const pinnedCount = pinnedList.filter((p) => shared.isResident(ownerId, p)).length;
            const hitTotal = o.hits + o.misses;

            return {
                budgetBytes: s.budgetBytes,
                slotBytes,
                capacitySlots,
                residentSlots: o.residentPages,
                pinnedSlots: pinnedCount,
                freeSlots: Math.max(0, capacitySlots - o.residentPages),
                usedBytes: o.payloadBytes + o.renderBytes,
                peakResidentSlots: o.peakResidentPages,
                installs: o.installedPages,
                uploads: o.installedPages,
                uploadBytes: o.payloadBytes + o.renderBytes,
                evictions: o.evictions,
                evictionReasons: { ...s.evictionReasons },
                evictedBytes: s.evictedBytes,
                hits: o.hits,
                misses: o.misses,
                hitRate: hitTotal > 0 ? o.hits / hitTotal : 0,
                touches: s.touches,
                touchEvents,
                oversizeRejects: s.oversizeRejects,
                budgetExhausted: s.budgetExhausted,
            };
        },
        reset: () => shared.reset(),
        dispose: () => {
            if (disposed) return;
            disposed = true;
            shared.unregisterOwner(ownerId);
        },
        getPageLayout: (pageId) => shared.getLayout(ownerId, pageId),
        getSharedStats: () => shared.stats(),
    };

    return adapter;
}
