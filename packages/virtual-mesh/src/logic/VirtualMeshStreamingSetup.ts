/**
 * 流式运行时装配（#1059）：把打开的 VGC1 流式资产装配为运行时可直接消费的
 * arena 渲染缓冲（页槽位解包区 + 常驻簇元数据 + GPU 页载荷 arena）、GPU 页池、
 * feedback ring 着色器入口与驻留控制器，并在初始化阶段安装常驻根页。
 *
 * 渲染侧零着色器改动复用 M1 的 shade/cull：
 * - 簇 struct（80 B/簇，常驻）中的 `geom.vertBase/indexBaseWord` 指向 arena 槽位（未驻留页指向
 *   保留的全零哑页区域 → 三角形退化不产生可见像素；cull 选层/统计仍按完整元数据，GPU feedback
 *   仍能上报该页需求）；
 * - 页驻留时把该页解包后的顶点/法线/索引写入其 arena 槽并更新簇 geom 指向；淘汰时指回哑页；
 * - 页面解码载荷同步写入 GPU page payload arena 槽（stride = 资产头 `maxPageBytes`，支持 16/32/64 KiB；VGC1 契约 §4.5）；
 * - #1059 跨变换实例共享：`instanceTransform`（平移+均匀缩放）不再烘焙进 vertexPos，顶点/法线流保存资产
 *   局部坐标并由着色器 uniform 施加；簇球/误差仍在元数据侧按实例变换（cull/LOD 不变），因此同资产不同
 *   变换实例的四条 GPU 流（vertexPos/vertexNormal/indices/payload）可全部复用同一批共享块。
 */
import type { WebGPU } from '@feng3d/webgpu';
import { Buffer, WGPUBuffer } from '@feng3d/webgpu';
import type { VgmClusterTable, VgmParsed } from '../format/vgm-format';
import type { VmGeometryBuffers } from '../GPU/page-pool';
import { CLUSTER_GPU_BYTES, CLUSTER_GPU_FLOATS } from '../GPU/page-pool';
import { computePageUnpackLayout, unpackPagePayload, type PageUnpackLayout } from '../GPU/page-unpack';
import { createStreamingPagePool, type PageEvictEvent, type PageUploadEvent, type StreamingPagePool } from '../GPU/streaming-page-pool';
import {
    createSharedGpuPagePoolAdapter,
    type SharedGpuPageEvictEvent,
    type SharedGpuPageUploadEvent,
    type SharedGpuStreamingPagePoolAdapter,
} from '../GPU/shared-gpu-page-pool';
import { computeCpuBucketLayout, cullReference, type VmCullParams } from './VirtualMeshCpuReference';
import { buildVmFeedbackShaders, type VmFeedbackShaderSet } from '../shaders/tsl/index';
import { createVirtualMeshStreamingController, type VirtualMeshStreamingController } from '../streaming/streaming-controller';
import { computeFeedbackRingPolicy, growFeedbackRingSize, type FeedbackRingReadback } from '../streaming/feedback-ring';
import { planResidencyForSelection } from '../streaming/dag-residency';
import type { VgcStreamingAsset } from '../streaming/streaming-loader';
import type {
    VirtualMeshStreamingMemoryBreakdown,
    VirtualMeshStreamingOptions,
    VirtualMeshStreamingRuntimeHandle,
    VirtualMeshStreamingStats,
} from '../data/VirtualMeshStreaming';
import type { BaselineBuildResult } from './StaticBaseline';
import type { VirtualMeshLoadStats } from './VirtualMeshRuntime';

export interface StreamingSetupDeps
{
    readonly asset: VgcStreamingAsset;
    readonly device: GPUDevice;
    readonly webgpu: WebGPU;
    readonly options: VirtualMeshStreamingOptions;
    /** 页面驻留/淘汰变化时触发重渲染（响应式 tick 递增） */
    readonly onResidencyChange: () => void;
    /** 取当前 cull uniform 快照（CPU 需求兜底） */
    readonly getCullParams: () => VmCullParams | null;
    /** #1059 Phase D：场景基础误差阈值（未乘预算 LOD 倍率；运行时 cull uniform = 基础 × 倍率） */
    readonly getBaseErrorThresholdPx?: () => number;
    /** #1059 Phase D：读取当前预算感知 LOD 阈值倍率 */
    readonly getBudgetLodScale?: () => number;
    /** #1059 Phase D：应用预算感知 LOD 阈值倍率（递增响应式 tick 触发重选层） */
    readonly applyBudgetLodScale?: (scale: number) => void;
    readonly onProgress?: (stage: string) => void;
    readonly startedAt: number;
}

export interface StreamingSetupResult
{
    readonly parsed: VgmParsed;
    readonly geometry: VmGeometryBuffers;
    readonly baseline: BaselineBuildResult;
    readonly loadStats: VirtualMeshLoadStats;
    readonly pool: StreamingPagePool;
    readonly controller: VirtualMeshStreamingController;
    /** 初始生效 ring 槽位数（运行期可自适应扩容，读取请用 getRingSize） */
    readonly ringSize: number;
    readonly ringCapacity: number;
    readonly getRingSize: () => number;
    readonly getRingCapacity: () => number;
    readonly applyFeedbackOverflow: (count: number) => number;
    readonly feedbackPassEnabled: boolean;
    readonly feedbackShaders: VmFeedbackShaderSet | null;
    readonly feedbackRingU32: Uint32Array;
    readonly feedbackCountU32: Uint32Array;
    readonly clusterPageU32: Uint32Array;
    readonly bucketBaseU32: Uint32Array;
    readonly bucketCapsU32: Uint32Array;
    readonly readFeedbackRing: () => Promise<FeedbackRingReadback>;
    readonly getCpuDemandPages: () => number[];
    readonly memory: VirtualMeshStreamingMemoryBreakdown;
    readonly handle: VirtualMeshStreamingRuntimeHandle;
    readonly getStats: () => VirtualMeshStreamingStats;
    readonly dispose: () => void;
}

function rawGpuBufferOf(device: GPUDevice, view: ArrayBufferView): GPUBuffer
{
    const buffer = Buffer.getBuffer(view.buffer as ArrayBuffer);

    return WGPUBuffer.getInstance(device, buffer).gpuBuffer;
}

/** 由打开的流式资产装配 arena/页池/控制器并安装根页。 */
export async function createStreamingSetup(deps: StreamingSetupDeps): Promise<StreamingSetupResult>
{
    const { asset, device, webgpu, options } = deps;
    const vgc = asset.vgc;
    const parsed = vgc.parsed;
    const header = vgc.header;
    const totalClusters = header.totalClusters;
    const totalPages = header.totalPages;
    const maxPageBytes = header.maxPageBytes;
    const rootPageCount = header.rootPageCount;
    const ct = parsed.clusters;
    const bucketLayout = computeCpuBucketLayout(ct.triCount);
    const bucketBaseU32 = new Uint32Array(bucketLayout.bases);
    const bucketCapsU32 = new Uint32Array(bucketLayout.caps);

    // 1) 页解包布局与总计数（slot 尺寸按最坏页）
    const pageLayouts: PageUnpackLayout[] = new Array(totalPages);
    let maxVertsPerPage = 0;
    let maxIndexWordsPerPage = 0;
    let totalVertices = 0;
    let totalTriangles = 0;
    let totalIndexWords = 0;

    for (let p = 0; p < totalPages; p++)
    {
        const layout = computePageUnpackLayout(parsed, p);

        pageLayouts[p] = layout;
        if (layout.vertexCount > maxVertsPerPage) maxVertsPerPage = layout.vertexCount;
        if (layout.indexWordCount > maxIndexWordsPerPage) maxIndexWordsPerPage = layout.indexWordCount;
    }
    for (let c = 0; c < ct.count; c++)
    {
        totalVertices += ct.vertCount[c];
        totalTriangles += ct.triCount[c];
        totalIndexWords += Math.ceil((ct.triCount[c] * 3) / 2);
    }
    const transform = options.instanceTransform;
    const transformScale = transform ? transform.scale : 1;
    const transformTx = transform ? transform.translation[0] : 0;
    const transformTy = transform ? transform.translation[1] : 0;
    const transformTz = transform ? transform.translation[2] : 0;
    const maxVerts = Math.max(1, maxVertsPerPage);
    const maxIndexWords = Math.max(1, maxIndexWordsPerPage);
    const slotBytes = maxPageBytes + maxVerts * 20 + maxIndexWords * 4;
    const sharedPool = options.sharedGpuPool ?? null;
    // #1059 Phase F-B Phase 2b：虚拟地址/页表桥接（显式 opt-in；默认 null 时现有共享页池路径完全不变）
    const virtualMemory = options.virtualMemory ?? null;

    if (sharedPool && sharedPool.device !== device)
    {
        throw new Error('sharedGpuPool 必须与流式 runtime 使用同一 GPUDevice 创建');
    }
    if (virtualMemory)
    {
        if (!sharedPool) throw new Error('virtualMemory 需要同时提供 sharedGpuPool（共享 GPU 页池）');
        if (virtualMemory.sharedPool !== sharedPool) throw new Error('virtualMemory 必须绑定与 streaming 相同的 sharedGpuPool 实例');
    }
    const budgetMB = sharedPool ? sharedPool.budgetBytes / (1024 * 1024) : (options.memoryBudgetMB ?? 8);
    const budgetBytes = sharedPool ? sharedPool.budgetBytes : Math.floor(budgetMB * 1024 * 1024);
    const capacitySlots = Math.floor(budgetBytes / slotBytes);

    if (!sharedPool && capacitySlots < Math.max(1, rootPageCount))
    {
        throw new Error(`流式页池预算不足：memoryBudgetMB=${budgetMB}（${budgetBytes} B）/ slotBytes=${slotBytes} = ${capacitySlots} 槽，无法容纳 ${rootPageCount} 个常驻根页`);
    }

    // 2) arena 缓冲（独立模式保留槽 0 作为全零哑页区域；共享 GPU 模式使用跨 runtime 统一 4 KB 页池视图）
    const arenaSlots = sharedPool ? 0 : 1 + capacitySlots;
    const vertexPos = sharedPool ? sharedPool.views.vertexPos : new Float32Array(arenaSlots * maxVerts * 4);
    const vertexNormal = sharedPool ? sharedPool.views.vertexNormal : new Uint32Array(arenaSlots * maxVerts);
    const indices = sharedPool ? sharedPool.views.indices : new Uint32Array(arenaSlots * maxIndexWords);
    const payloadArena = sharedPool ? sharedPool.views.payload : new Uint8Array(arenaSlots * maxPageBytes);
    const clusterU32 = new Uint32Array(totalClusters * CLUSTER_GPU_FLOATS);
    const clusterF32 = new Float32Array(clusterU32.buffer);
    const clusterPageU32 = new Uint32Array(totalClusters);

    // 常驻簇元数据（geom 初始指向哑页区域 0；triCount 保留原值，保证 cull 选层/桶/统计与整包一致）
    for (let c = 0; c < totalClusters; c++)
    {
        const f = c * CLUSTER_GPU_FLOATS;
        const cs = c * 4;

        for (let k = 0; k < 4; k++)
        {
            const cull = ct.cullSphere[cs + k];
            const own = ct.ownSphere[cs + k];
            const parent = ct.parentSphere[cs + k];

            if (transform && k < 3)
            {
                clusterF32[f + k] = cull * transformScale + (k === 0 ? transformTx : k === 1 ? transformTy : transformTz);
                clusterF32[f + 4 + k] = own * transformScale + (k === 0 ? transformTx : k === 1 ? transformTy : transformTz);
                clusterF32[f + 8 + k] = parent * transformScale + (k === 0 ? transformTx : k === 1 ? transformTy : transformTz);
            }
            else if (transform)
            {
                clusterF32[f + k] = cull * transformScale;
                clusterF32[f + 4 + k] = own * transformScale;
                clusterF32[f + 8 + k] = parent * transformScale;
            }
            else
            {
                clusterF32[f + k] = cull;
                clusterF32[f + 4 + k] = own;
                clusterF32[f + 8 + k] = parent;
            }
        }
        clusterU32[f + 12] = 0; // 哑页 vertBase
        clusterU32[f + 13] = 0; // 哑页 indexBaseWord
        clusterU32[f + 14] = ct.triCount[c];
        clusterU32[f + 15] = ((ct.vertCount[c] & 0xff) | ((ct.lod[c] & 0xf) << 8) | ((ct.groupId[c] & 0x7fff) << 12)) >>> 0;
        clusterF32[f + 16] = ct.ownError[c] * transformScale;
        clusterF32[f + 17] = ct.parentError[c] * transformScale;
        clusterU32[f + 18] = ct.conePacked[c];
        clusterU32[f + 19] = ct.childGroupId[c];
        clusterPageU32[c] = ct.pageId[c];
    }

    // 3) 原始 GPUBuffer 句柄（经 @feng3d/webgpu Buffer 缓存，显存统计统一计入）
    const rawVertexPos = sharedPool?.gpuBuffers.vertexPos ?? rawGpuBufferOf(device, vertexPos);
    const rawVertexNormal = sharedPool?.gpuBuffers.vertexNormal ?? rawGpuBufferOf(device, vertexNormal);
    const rawIndices = sharedPool?.gpuBuffers.indices ?? rawGpuBufferOf(device, indices);
    const rawCluster = rawGpuBufferOf(device, clusterU32);
    const rawPayloadArena = sharedPool ? sharedPool.gpuBuffers.payload : rawGpuBufferOf(device, payloadArena);

    let unpackMsTotal = 0;
    let unpackBytesTotal = 0;
    let arenaUploadBytes = 0;
    let clusterGeomUpdates = 0;
    let evictionsGeomUpdates = 0;
    let unpackMismatchCount = 0;
    let firstPageInstallMs = 0;
    let firstFeedbackMs = 0;
    let firstConvergedMs = 0;

    function writeClusterGeomRange(clusterStart: number, clusterCount: number): void
    {
        if (clusterCount <= 0) return;
        device.queue.writeBuffer(
            rawCluster,
            clusterStart * CLUSTER_GPU_BYTES,
            clusterU32.buffer,
            clusterStart * CLUSTER_GPU_BYTES,
            clusterCount * CLUSTER_GPU_BYTES,
        );
        clusterGeomUpdates++;
    }

    let setupDisposed = false;

    /**
     * 解码页载荷并解包为可上传流；#1059 跨变换实例共享后不再在 CPU 侧烘焙实例变换
     * （顶点/法线保持资产局部坐标，着色器 uniform `instanceTransform` 施加平移+均匀缩放）。
     */
    function unpackPageForUpload(pageId: number, payload: Uint8Array): ReturnType<typeof unpackPagePayload>
    {
        return unpackPagePayload(parsed, pageId, payload);
    }

    function resetPageClusters(pageId: number): void
    {
        const layout = pageLayouts[pageId];

        if (!layout) return;
        for (let i = 0; i < layout.clusterCount; i++)
        {
            const c = layout.clusterStart + i;
            const f = c * CLUSTER_GPU_FLOATS;

            clusterU32[f + 12] = 0;
            clusterU32[f + 13] = 0;
        }
        writeClusterGeomRange(layout.clusterStart, layout.clusterCount);
    }

    function handlePageUpload(event: PageUploadEvent): void
    {
        const t0 = performance.now();
        const layout = pageLayouts[event.pageId];
        const unpacked = unpackPageForUpload(event.pageId, event.payload);
        const slot = event.slot;
        const arenaSlot = slot + 1;
        const slotVertBase = arenaSlot * maxVerts;
        const slotIndexBase = arenaSlot * maxIndexWords;

        unpackMsTotal += unpacked.unpackMs;
        unpackBytesTotal += unpacked.vertexPos.byteLength + unpacked.vertexNormal.byteLength + unpacked.indices.byteLength;
        unpackMismatchCount += unpacked.mismatchCount;

        // GPU 页载荷 arena（maxPageBytes 槽 stride：16/32/64 KiB 随资产头配置）
        const payloadOffset = arenaSlot * maxPageBytes;

        if (rawPayloadArena)
        {
            device.queue.writeBuffer(rawPayloadArena, payloadOffset, event.payload.buffer, event.payload.byteOffset, event.payload.byteLength);
        }
        // 解包渲染 arena
        if (unpacked.vertexCount > 0)
        {
            device.queue.writeBuffer(rawVertexPos, slotVertBase * 16, unpacked.vertexPos.buffer, 0, unpacked.vertexCount * 16);
            device.queue.writeBuffer(rawVertexNormal, slotVertBase * 4, unpacked.vertexNormal.buffer, 0, unpacked.vertexCount * 4);
        }
        if (layout.indexWordCount > 0)
        {
            device.queue.writeBuffer(rawIndices, slotIndexBase * 4, unpacked.indices.buffer, 0, layout.indexWordCount * 4);
        }
        // 更新该页簇 geom 指向槽位（局部基址 + 槽基址）
        for (let i = 0; i < layout.clusterCount; i++)
        {
            const c = layout.clusterStart + i;
            const f = c * CLUSTER_GPU_FLOATS;

            clusterU32[f + 12] = slotVertBase + unpacked.clusterLocalVertBase[i];
            clusterU32[f + 13] = slotIndexBase + unpacked.clusterLocalIndexBase[i];
        }
        writeClusterGeomRange(layout.clusterStart, layout.clusterCount);
        arenaUploadBytes += event.payload.byteLength + unpacked.vertexPos.byteLength + unpacked.vertexNormal.byteLength + unpacked.indices.byteLength;
        if (event.pageId >= rootPageCount && firstPageInstallMs === 0)
        {
            firstPageInstallMs = performance.now() - deps.startedAt;
        }
        unpackMsTotal += performance.now() - t0 - unpacked.unpackMs;
        deps.onResidencyChange();
    }

    function handlePageEvict(event: PageEvictEvent): void
    {
        if (!pageLayouts[event.pageId]) return;
        // 簇 geom 指回哑页（triCount 保留 → cull/统计不变，绘制退化为不可见零面积三角形）
        resetPageClusters(event.pageId);
        evictionsGeomUpdates++;
        deps.onResidencyChange();
    }

    // #1059 Phase C：共享 GPU 4 KB 页池的上传/淘汰回调（写入共享缓冲块偏移 + 更新本 runtime 簇 geom）
    function handleSharedPageUpload(event: SharedGpuPageUploadEvent): void
    {
        if (setupDisposed || !sharedPool) return;
        const t0 = performance.now();
        const layout = pageLayouts[event.pageId];
        const unpacked = unpackPageForUpload(event.pageId, event.payload);
        const sharedLayout = event.layout;

        unpackMsTotal += unpacked.unpackMs;
        unpackBytesTotal += unpacked.vertexPos.byteLength + unpacked.vertexNormal.byteLength + unpacked.indices.byteLength;
        unpackMismatchCount += unpacked.mismatchCount;
        // #1059 跨变换实例共享：四流均可复用同 shareKey 伙伴实例已上传的块（sharedVertices sharedIndices sharedPayload）
        if (unpacked.vertexCount > 0 && sharedLayout.vertexBlockCount > 0 && !sharedLayout.sharedVertices)
        {
            sharedPool.writeStream('vertexPos', sharedLayout.vertexPosByteOffset, unpacked.vertexPos.subarray(0, unpacked.vertexCount * 4));
            sharedPool.writeStream('vertexNormal', sharedLayout.vertexNormalByteOffset, unpacked.vertexNormal.subarray(0, unpacked.vertexCount));
        }
        if (layout.indexWordCount > 0 && sharedLayout.indexBlockCount > 0 && !sharedLayout.sharedIndices)
        {
            sharedPool.writeStream('indices', sharedLayout.indicesByteOffset, unpacked.indices.subarray(0, layout.indexWordCount));
        }
        if (sharedLayout.payloadBlockCount > 0 && !sharedLayout.sharedPayload)
        {
            sharedPool.writeStream('payload', sharedLayout.payloadByteOffset, event.payload);
        }
        // 簇 geom 指向共享缓冲中的块基址（局部基址 + 统一基址）
        for (let i = 0; i < layout.clusterCount; i++)
        {
            const c = layout.clusterStart + i;
            const f = c * CLUSTER_GPU_FLOATS;

            clusterU32[f + 12] = sharedLayout.vertBase + unpacked.clusterLocalVertBase[i];
            clusterU32[f + 13] = sharedLayout.indexBaseWord + unpacked.clusterLocalIndexBase[i];
        }
        writeClusterGeomRange(layout.clusterStart, layout.clusterCount);
        arenaUploadBytes += (sharedLayout.sharedPayload ? 0 : event.payload.byteLength)
            + (sharedLayout.sharedVertices ? 0 : unpacked.vertexPos.byteLength + unpacked.vertexNormal.byteLength)
            + (sharedLayout.sharedIndices ? 0 : unpacked.indices.byteLength);
        if (event.pageId >= rootPageCount && firstPageInstallMs === 0)
        {
            firstPageInstallMs = performance.now() - deps.startedAt;
        }
        unpackMsTotal += performance.now() - t0 - unpacked.unpackMs;
        // #1059 Phase F-B Phase 2b：opt-in 虚拟页表映射（共享页池安装成功后登记 VA→物理页槽，PTE 增量上传）
        virtualMemory?.onPageInstalled({
            ownerId: event.ownerId,
            pageId: event.pageId,
            layout: sharedLayout,
            frame: event.frame,
            pinned: event.pageId < rootPageCount,
        });
        deps.onResidencyChange();
    }

    function handleSharedPageEvict(event: SharedGpuPageEvictEvent): void
    {
        if (setupDisposed || !pageLayouts[event.pageId]) return;
        // 簇 geom 指回全零哑页块 0
        resetPageClusters(event.pageId);
        // #1059 Phase F-B Phase 2b：opt-in 虚拟页表淘汰（清 PTE + 回收物理页槽，generation/epoch 递增）
        virtualMemory?.onPageEvicted({
            ownerId: event.ownerId,
            pageId: event.pageId,
            reason: event.reason,
            frame: event.frame,
        });
        evictionsGeomUpdates++;
        deps.onResidencyChange();
    }

    // 4) 有界 GPU 页池（共享 GPU 4 KB 页池适配器或每 runtime 独立 arena 回退）
    const pinnedPages: number[] = [];

    for (let p = 0; p < rootPageCount; p++) pinnedPages.push(p);
    let sharedAdapter: SharedGpuStreamingPagePoolAdapter | null = null;
    const pool: StreamingPagePool = sharedPool
        ? (sharedAdapter = createSharedGpuPagePoolAdapter(sharedPool, {
            ownerId: options.sharedGpuOwnerId,
            pinnedPages,
            slotBytes,
            maxPageBytes,
            estimatePageExtent: (pageId) =>
            {
                const layout = pageLayouts[pageId];

                if (!layout) return null;

                return {
                    vertexCount: layout.vertexCount,
                    indexWordCount: layout.indexWordCount,
                    payloadBytes: vgc.pageEntries[pageId]?.decodedByteSize ?? maxPageBytes,
                };
            },
            onUpload: handleSharedPageUpload,
            onEvict: handleSharedPageEvict,
            shareKeyPrefix: options.sharedGpuDecodedShareKey,
        }))
        : createStreamingPagePool({
            memoryBudgetMB: budgetMB,
            slotBytes,
            maxPageBytes,
            pinnedPages,
            onUpload: handlePageUpload,
            onEvict: handlePageEvict,
        });

    // 5) feedback ring（#1059 Phase C：自适应容量 + feedbackCount 合并回读检测截断）+ 控制器
    const ringPolicy = computeFeedbackRingPolicy({
        totalClusters,
        requestedSize: options.feedbackRingSize,
        adaptive: options.feedbackRingAdaptive,
        minSize: options.feedbackRingMinSize,
        maxSize: options.feedbackRingMaxSize,
    });
    const ringCapacity = ringPolicy.capacity;
    let ringSize = ringPolicy.initialSize;
    const feedbackPassEnabled = (options.feedbackMode ?? 'gpu') === 'gpu';
    const feedbackShaders = feedbackPassEnabled ? buildVmFeedbackShaders(ringCapacity, 64) : null;
    // 合并缓冲区：前 ringCapacity 个 u32 为 ring，feedbackCount 放在 256 B 对齐的单独词位（single readback）
    const feedbackCountWordOffset = Math.ceil(ringCapacity / 64) * 64;
    const feedbackBufferU32 = new Uint32Array(feedbackCountWordOffset + 1);
    const feedbackRingU32 = feedbackBufferU32.subarray(0, ringCapacity);
    const feedbackCountU32 = feedbackBufferU32.subarray(feedbackCountWordOffset, feedbackCountWordOffset + 1);
    let feedbackReadbackMs = 0;
    let feedbackReadbackCount = 0;

    async function readFeedbackRing(): Promise<FeedbackRingReadback>
    {
        const t0 = performance.now();

        // webgpu.readBuffer 内部提交 copy 命令并 mapAsync：队列顺序保证读到已提交帧的 ring
        const copied = await webgpu.readBuffer(feedbackBufferU32);
        const words = new Uint32Array(copied);
        const ring = words.subarray(0, ringCapacity);
        const count = words[feedbackCountWordOffset] >>> 0;

        feedbackReadbackMs += performance.now() - t0;
        feedbackReadbackCount++;
        if (firstFeedbackMs === 0)
        {
            for (let i = 0; i < ring.length; i++)
            {
                if (ring[i] !== 0)
                {
                    firstFeedbackMs = performance.now() - deps.startedAt;
                    break;
                }
            }
        }

        return { ring, count };
    }

    function applyFeedbackOverflow(info: { readonly count: number } | number): number
    {
        const count = typeof info === 'number' ? info : info.count;
        const next = growFeedbackRingSize(ringSize, count, ringCapacity);

        if (next > ringSize)
        {
            ringSize = next;
            // 通过响应式 tick 触发下一次提交重算 feedback uniform（params.y = 有效 ring 槽位数）
            deps.onResidencyChange();
        }

        return ringSize;
    }

    function transformClustersForCpu(): VgmClusterTable
    {
        if (!transform) return ct;
        const cullSphere = new Float32Array(ct.cullSphere);
        const ownSphere = new Float32Array(ct.ownSphere);
        const parentSphere = new Float32Array(ct.parentSphere);
        const ownError = new Float32Array(ct.ownError);
        const parentError = new Float32Array(ct.parentError);

        for (const arr of [cullSphere, ownSphere, parentSphere])
        {
            for (let i = 0; i < arr.length; i += 4)
            {
                arr[i] = arr[i] * transformScale + transformTx;
                arr[i + 1] = arr[i + 1] * transformScale + transformTy;
                arr[i + 2] = arr[i + 2] * transformScale + transformTz;
                arr[i + 3] *= transformScale;
            }
        }
        for (let i = 0; i < ownError.length; i++)
        {
            ownError[i] *= transformScale;
            parentError[i] *= transformScale;
        }

        return {
            ...ct,
            cullSphere,
            ownSphere,
            parentSphere,
            ownError,
            parentError,
        };
    }

    const cpuClusters = transformClustersForCpu();

    const getCurrentLodScale = (): number => Math.max(1, deps.getBudgetLodScale ? deps.getBudgetLodScale() : 1);
    const getBaseThreshold = (): number => deps.getBaseErrorThresholdPx ? deps.getBaseErrorThresholdPx() : 1;

    function getCpuDemandPages(): number[]
    {
        const params = deps.getCullParams();

        if (!params) return [];
        try
        {
            const effective = { ...params, errorThresholdPx: getBaseThreshold() * getCurrentLodScale() };
            const cpu = cullReference(cpuClusters, effective);
            const plan = planResidencyForSelection(asset.vgc, asset.dag, cpu.selected, { includeAncestors: false });

            return [...plan.pages];
        }
        catch
        {
            return [];
        }
    }

    /** #1059 Phase D：给定误差阈值倍率下的 CPU 参考需求页数（预算感知 LOD 探测用；缓存每倍率结果）。 */
    const demandEstimateCache = new Map<number, number>();

    function estimateDemandPagesForScale(scale: number): number
    {
        const key = Math.round(scale * 1e4) / 1e4;
        const cached = demandEstimateCache.get(key);

        if (cached !== undefined) return cached;
        const params = deps.getCullParams();

        if (!params) return 0;
        try
        {
            const effective = { ...params, errorThresholdPx: getBaseThreshold() * scale };
            const cpu = cullReference(cpuClusters, effective);
            const plan = planResidencyForSelection(asset.vgc, asset.dag, cpu.selected, { includeAncestors: false });
            const count = plan.pages.length;

            if (demandEstimateCache.size > 256) demandEstimateCache.clear();
            demandEstimateCache.set(key, count);

            return count;
        }
        catch
        {
            return 0;
        }
    }

    const budgetLod = options.budgetLod ?? (options.admissionControl?.enabled && budgetMB <= 48 ? { enabled: true } : undefined);
    const virtualMemoryOwnerId = sharedAdapter?.ownerId ?? options.sharedGpuOwnerId ?? '';
    const controller = createVirtualMeshStreamingController({
        asset,
        pool,
        fetchDecodePages: options.fetchDecodePages,
        onFeedbackApplied: virtualMemory ? (applied, frame) => virtualMemory.onFeedback(virtualMemoryOwnerId, applied, frame) : undefined,
        onGhostBypass: virtualMemory ? (bypass, frame) => virtualMemory.onGhostBypass(virtualMemoryOwnerId, bypass, frame) : undefined,
        readFeedbackRing: feedbackPassEnabled ? readFeedbackRing : undefined,
        getFeedbackRingSize: () => ringSize,
        getFeedbackRingCapacity: () => ringCapacity,
        applyFeedbackOverflow: applyFeedbackOverflow,
        feedbackOverflowCpuBlend: options.feedbackOverflowCpuBlend,
        getCpuDemandPages,
        feedbackIntervalFrames: options.feedbackIntervalFrames ?? 2,
        feedbackThrottle: options.feedbackThrottle,
        ghostAncestorBypass: options.ghostAncestorBypass,
        admissionControl: options.admissionControl,
        budgetLod,
        getBudgetLodScale: deps.getBudgetLodScale,
        applyBudgetLodScale: deps.applyBudgetLodScale,
        estimateDemandPagesForScale,
        rangeMergeGapBytes: options.rangeMergeGapBytes,
        rangeMergeMaxSlices: options.rangeMergeMaxSlices,
        rangeMergeMaxBytes: options.rangeMergeMaxBytes,
        maxConcurrentSlices: options.maxConcurrentSlices ?? Math.max(2, Math.min(4, asset.workerPool.stats().workerCount || 1)),
        disposeAssetOnDispose: options.disposeAssetOnDispose ?? true,
    });

    const memory: VirtualMeshStreamingMemoryBreakdown = {
        budgetBytes: pool.budgetBytes,
        slotBytes,
        capacitySlots: pool.capacitySlots,
        payloadArenaBytes: sharedPool ? 0 : payloadArena.byteLength,
        renderArenaBytes: sharedPool ? 0 : vertexPos.byteLength + vertexNormal.byteLength + indices.byteLength,
        clusterMetadataBytes: clusterU32.byteLength + clusterPageU32.byteLength,
        feedbackRingBytes: feedbackBufferU32.byteLength,
        sharedGpuArena: !!sharedPool,
        get sharedGpuPoolBytes()
        {
            return sharedPool ? sharedPool.gpuBufferBytes : 0;
        },
        get sharedGpuUsedBytes()
        {
            return sharedPool ? sharedPool.stats().usedBytes : 0;
        },
        get sharedGpuOwnerUsedBytes()
        {
            return sharedAdapter ? sharedAdapter.stats().usedBytes : 0;
        },
        get sharedGpuPoolOwners()
        {
            return sharedPool ? sharedPool.stats().owners : 0;
        },
        get virtualPageTableBytes()
        {
            return virtualMemory ? virtualMemory.stats().gpuPageTableBytes : 0;
        },
        get virtualPageTableUsedBytes()
        {
            return virtualMemory ? virtualMemory.stats().pageTableUsedBytes : 0;
        },
    };

    // 6) loadStats（元数据口径；流式页解码/上传耗时在 streaming stats 动态统计）
    const assetSha256 = '';
    const loadStats: VirtualMeshLoadStats = {
        assetUrl: asset.url,
        assetBytes: asset.fileBytes,
        assetSha256,
        fetchMs: asset.bootstrapMs,
        parseMs: 0,
        decodeMs: 0,
        unpackMs: 0,
        baselineMs: 0,
        hashMs: 0,
        sourceTriangles: header.sourceTriangleCount,
        sourceVertices: header.sourceVertexCount,
        dagTriangles: header.totalDagTriangles,
        pageSizeBytes: header.maxPageBytes,
        totalClusters,
        totalPages,
        totalGroups: header.totalGroups,
        maxLodLevel: header.maxLodLevel,
        totalVertices,
        totalTriangles,
        totalIndexWords,
        totalDecodedBytes: header.totalDecodedBytes,
        aabbMin: header.aabbMin,
        aabbMax: header.aabbMax,
        decodedAabbMin: header.aabbMin,
        decodedAabbMax: header.aabbMax,
        bucketBases: bucketLayout.bases,
        bucketCaps: bucketLayout.caps,
        baselineVertexCount: 0,
        baselineTriangleCount: 0,
    };
    const geometry: VmGeometryBuffers = {
        vertexPos,
        vertexNormal,
        indices,
        clusterU32,
        stats: {
            totalVertices,
            totalTriangles,
            totalIndexWords,
            clusterCount: totalClusters,
            decodedAabbMin: header.aabbMin,
            decodedAabbMax: header.aabbMax,
            mismatchCount: 0,
        },
        unpackMs: 0,
    };
    const baseline: BaselineBuildResult = {
        positions: new Float32Array(),
        normals: new Float32Array(),
        colors: new Float32Array(),
        indices: new Uint32Array(),
        vertexCount: 0,
        triangleCount: 0,
        buildMs: 0,
    };

    const startedAt = deps.startedAt;

    function getStats(): VirtualMeshStreamingStats
    {
        const controllerStats = controller.stats();
        const poolStats = pool.stats();
        const assetStats = asset.stats();
        const now = performance.now();

        if (firstConvergedMs === 0 && controllerStats.converged) firstConvergedMs = now - startedAt;

        return {
            active: true,
            fallback: { attempted: true, reason: null, fullBodyUsed: false, staticLoadMs: 0 },
            assetUrl: asset.url,
            assetKind: 'vgc-streaming',
            budgetMB,
            totalPages,
            totalAssetBytes: asset.fileBytes,
            workerMode: assetStats.worker.mode === 'worker' ? 'worker' : 'main',
            workerCount: assetStats.worker.workerCount,
            bootstrapMs: asset.bootstrapMs,
            bootstrapBytes: asset.bootstrapBytes,
            bootstrapRangeRequests: asset.bootstrapRangeRequests,
            rangeRequestsTotal: assetStats.rangeRequestsTotal,
            rangeBytesFetched: assetStats.rangeBytesFetched,
            rangeRequestsFromMainThread: assetStats.range.requests,
            rangeBytesFromMainThread: assetStats.range.bytesFetched,
            decodedPagesTotal: assetStats.decodedPages,
            feedbackRingSize: ringSize,
            feedbackRingCapacity: ringCapacity,
            feedbackRingAdaptive: ringPolicy.mode === 'adaptive',
            feedbackPassEnabled,
            feedbackReadbackMs,
            feedbackReadbackCount,
            unpackMsTotal,
            unpackBytesTotal,
            arenaUploadBytes,
            clusterGeomUpdates,
            evictionsGeomUpdates,
            unpackMismatchCount,
            firstFeedbackMs,
            firstPageInstallMs,
            firstConvergedMs,
            startedAt,
            elapsedMs: now - startedAt,
            pool: poolStats,
            controller: controllerStats,
            pageFetcher: options.fetchDecodePages ? 'world' : 'asset',
            asset: assetStats,
            integrity: asset.integrity,
            memory,
            sharedGpuOwnerId: sharedAdapter?.ownerId ?? null,
            virtualMemory: virtualMemory ? virtualMemory.stats() : null,
            workerFetch: {
                enabled: assetStats.workerFetchEnabled,
                requests: assetStats.workerFetchRequests,
                bytes: assetStats.workerFetchBytes,
                status206: assetStats.workerFetch206,
                fullResponses: assetStats.workerFetchFullResponses,
                failures: assetStats.workerFetchFailures,
                fallbacks: assetStats.workerFetchFallbacks,
                fetchMs: assetStats.workerFetchMs,
                lastError: assetStats.workerFetchLastError,
            },
            rangeSpansRequested: assetStats.rangeSpansRequested,
            mergedRangeRequests: assetStats.mergedRangeRequests,
            mergedSlices: assetStats.mergedSlices,
        };
    }

    const disposeSetup = (): void =>
    {
        if (setupDisposed) return;
        setupDisposed = true;
        controller.dispose();
        sharedAdapter?.dispose();
    };
    const handle: VirtualMeshStreamingRuntimeHandle = {
        controller,
        pool,
        asset,
        ringSize,
        ringCapacity,
        getRingSize: () => ringSize,
        getRingCapacity: () => ringCapacity,
        feedbackPassEnabled,
        waitForConverged: (waitOptions) => controller.waitForConverged(waitOptions),
        pumpOnce: () => controller.pumpOnce({ forceFeedback: true }),
        stats: getStats,
        getIntegrity: () => asset.integrity,
        dispose: disposeSetup,
    };

    // 7) 初始化：解码并安装常驻根页
    deps.onProgress?.('streaming-root-pages');
    await controller.init();

    return {
        parsed,
        geometry,
        baseline,
        loadStats,
        pool,
        controller,
        ringSize,
        ringCapacity,
        getRingSize: () => ringSize,
        getRingCapacity: () => ringCapacity,
        applyFeedbackOverflow,
        feedbackPassEnabled,
        feedbackShaders,
        feedbackRingU32,
        feedbackCountU32,
        clusterPageU32,
        bucketBaseU32,
        bucketCapsU32,
        readFeedbackRing,
        getCpuDemandPages,
        memory,
        handle,
        getStats,
        dispose: disposeSetup,
    };
}
