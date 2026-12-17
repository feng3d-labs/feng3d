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
 * - 页面解码载荷同步写入 GPU page payload arena 槽（`maxPageBytes=16384` stride，VGC1 契约 §4.5）。
 */
import type { WebGPU } from '@feng3d/webgpu';
import { Buffer, WGPUBuffer } from '@feng3d/webgpu';
import type { VgmClusterTable, VgmParsed } from '../format/vgm-format';
import type { VmGeometryBuffers } from '../GPU/page-pool';
import { CLUSTER_GPU_BYTES, CLUSTER_GPU_FLOATS } from '../GPU/page-pool';
import { computePageUnpackLayout, unpackPagePayload, type PageUnpackLayout } from '../GPU/page-unpack';
import { createStreamingPagePool, type PageEvictEvent, type PageUploadEvent, type StreamingPagePool } from '../GPU/streaming-page-pool';
import { computeCpuBucketLayout, cullReference, type VmCullParams } from './VirtualMeshCpuReference';
import { buildVmFeedbackShaders, type VmFeedbackShaderSet } from '../shaders/tsl/index';
import { createVirtualMeshStreamingController, type VirtualMeshStreamingController } from '../streaming/streaming-controller';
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
    readonly ringSize: number;
    readonly feedbackPassEnabled: boolean;
    readonly feedbackShaders: VmFeedbackShaderSet | null;
    readonly feedbackRingU32: Uint32Array;
    readonly feedbackCountU32: Uint32Array;
    readonly clusterPageU32: Uint32Array;
    readonly bucketBaseU32: Uint32Array;
    readonly bucketCapsU32: Uint32Array;
    readonly readFeedbackRing: () => Promise<Uint32Array>;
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
    const budgetMB = options.memoryBudgetMB ?? 8;
    const budgetBytes = Math.floor(budgetMB * 1024 * 1024);
    const capacitySlots = Math.floor(budgetBytes / slotBytes);

    if (capacitySlots < Math.max(1, rootPageCount))
    {
        throw new Error(`流式页池预算不足：memoryBudgetMB=${budgetMB}（${budgetBytes} B）/ slotBytes=${slotBytes} = ${capacitySlots} 槽，无法容纳 ${rootPageCount} 个常驻根页`);
    }

    // 2) arena 缓冲（保留槽 0 作为全零哑页区域；slots 1..capacitySlots 对应页池 slot 0..capacitySlots-1）
    const arenaSlots = 1 + capacitySlots;
    const vertexPos = new Float32Array(arenaSlots * maxVerts * 4);
    const vertexNormal = new Uint32Array(arenaSlots * maxVerts);
    const indices = new Uint32Array(arenaSlots * maxIndexWords);
    const payloadArena = new Uint8Array(arenaSlots * maxPageBytes);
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
    const rawVertexPos = rawGpuBufferOf(device, vertexPos);
    const rawVertexNormal = rawGpuBufferOf(device, vertexNormal);
    const rawIndices = rawGpuBufferOf(device, indices);
    const rawCluster = rawGpuBufferOf(device, clusterU32);
    const rawPayloadArena = rawGpuBufferOf(device, payloadArena);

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

    function handlePageUpload(event: PageUploadEvent): void
    {
        const t0 = performance.now();
        const layout = pageLayouts[event.pageId];
        const unpacked = unpackPagePayload(parsed, event.pageId, event.payload);

        if (transform)
        {
            const vp = unpacked.vertexPos;

            for (let i = 0; i < vp.length; i += 4)
            {
                vp[i] = vp[i] * transformScale + transformTx;
                vp[i + 1] = vp[i + 1] * transformScale + transformTy;
                vp[i + 2] = vp[i + 2] * transformScale + transformTz;
            }
        }
        const slot = event.slot;
        const arenaSlot = slot + 1;
        const slotVertBase = arenaSlot * maxVerts;
        const slotIndexBase = arenaSlot * maxIndexWords;

        unpackMsTotal += unpacked.unpackMs;
        unpackBytesTotal += unpacked.vertexPos.byteLength + unpacked.vertexNormal.byteLength + unpacked.indices.byteLength;
        unpackMismatchCount += unpacked.mismatchCount;

        // GPU 页载荷 arena（16 KiB 槽 stride）
        const payloadOffset = arenaSlot * maxPageBytes;

        device.queue.writeBuffer(rawPayloadArena, payloadOffset, event.payload.buffer, event.payload.byteOffset, event.payload.byteLength);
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
        const layout = pageLayouts[event.pageId];

        if (!layout) return;
        // 簇 geom 指回哑页（triCount 保留 → cull/统计不变，绘制退化为不可见零面积三角形）
        for (let i = 0; i < layout.clusterCount; i++)
        {
            const c = layout.clusterStart + i;
            const f = c * CLUSTER_GPU_FLOATS;

            clusterU32[f + 12] = 0;
            clusterU32[f + 13] = 0;
        }
        writeClusterGeomRange(layout.clusterStart, layout.clusterCount);
        evictionsGeomUpdates++;
        deps.onResidencyChange();
    }

    // 4) 有界 GPU 页池
    const pinnedPages: number[] = [];

    for (let p = 0; p < rootPageCount; p++) pinnedPages.push(p);
    const pool = createStreamingPagePool({
        memoryBudgetMB: budgetMB,
        slotBytes,
        maxPageBytes,
        pinnedPages,
        onUpload: handlePageUpload,
        onEvict: handlePageEvict,
    });

    // 5) feedback ring + 控制器
    const ringSize = Math.max(1, Math.floor(options.feedbackRingSize ?? Math.min(2048, Math.max(64, totalClusters))));
    const feedbackPassEnabled = (options.feedbackMode ?? 'gpu') === 'gpu';
    const feedbackShaders = feedbackPassEnabled ? buildVmFeedbackShaders(ringSize, 64) : null;
    const feedbackRingU32 = new Uint32Array(ringSize);
    const feedbackCountU32 = new Uint32Array(1);
    let feedbackReadbackMs = 0;
    let feedbackReadbackCount = 0;

    async function readFeedbackRing(): Promise<Uint32Array>
    {
        const t0 = performance.now();

        // webgpu.readBuffer 内部提交 copy 命令并 mapAsync：队列顺序保证读到已提交帧的 ring
        const copied = await webgpu.readBuffer(feedbackRingU32);
        const words = new Uint32Array(copied);

        feedbackReadbackMs += performance.now() - t0;
        feedbackReadbackCount++;
        if (firstFeedbackMs === 0)
        {
            for (let i = 0; i < words.length; i++)
            {
                if (words[i] !== 0)
                {
                    firstFeedbackMs = performance.now() - deps.startedAt;
                    break;
                }
            }
        }

        return words;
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

    function getCpuDemandPages(): number[]
    {
        const params = deps.getCullParams();

        if (!params) return [];
        try
        {
            const cpu = cullReference(cpuClusters, params);
            const plan = planResidencyForSelection(asset.vgc, asset.dag, cpu.selected, { includeAncestors: false });

            return [...plan.pages];
        }
        catch
        {
            return [];
        }
    }

    const controller = createVirtualMeshStreamingController({
        asset,
        pool,
        readFeedbackRing: feedbackPassEnabled ? readFeedbackRing : undefined,
        getCpuDemandPages,
        feedbackIntervalFrames: options.feedbackIntervalFrames ?? 2,
        feedbackThrottle: options.feedbackThrottle,
        ghostAncestorBypass: options.ghostAncestorBypass,
        maxConcurrentSlices: options.maxConcurrentSlices ?? Math.max(2, Math.min(4, asset.workerPool.stats().workerCount || 1)),
        disposeAssetOnDispose: true,
    });

    const memory: VirtualMeshStreamingMemoryBreakdown = {
        budgetBytes: pool.budgetBytes,
        slotBytes,
        capacitySlots: pool.capacitySlots,
        payloadArenaBytes: payloadArena.byteLength,
        renderArenaBytes: vertexPos.byteLength + vertexNormal.byteLength + indices.byteLength,
        clusterMetadataBytes: clusterU32.byteLength + clusterPageU32.byteLength,
        feedbackRingBytes: feedbackRingU32.byteLength + feedbackCountU32.byteLength,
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
            rangeRequestsTotal: assetStats.range.requests,
            rangeBytesFetched: assetStats.range.bytesFetched,
            decodedPagesTotal: assetStats.decodedPages,
            feedbackRingSize: ringSize,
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
            asset: assetStats,
            integrity: asset.integrity,
            memory,
        };
    }

    const handle: VirtualMeshStreamingRuntimeHandle = {
        controller,
        pool,
        asset,
        ringSize,
        feedbackPassEnabled,
        waitForConverged: (waitOptions) => controller.waitForConverged(waitOptions),
        pumpOnce: () => controller.pumpOnce({ forceFeedback: true }),
        stats: getStats,
        getIntegrity: () => asset.integrity,
        dispose: () => controller.dispose(),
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
        dispose: () =>
        {
            controller.dispose();
        },
    };
}
