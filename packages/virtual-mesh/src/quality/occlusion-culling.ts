/**
 * Hi-Z 两阶段遮挡剔除 + 二次补洞（CPU 参考实现，M2 #1061 Phase A）。
 *
 * 与 GPU 管线（`shaders/tsl/cull.ts` + `occlusion.ts`）同一套语义：
 * 1. 基础选层/剔除（父门 → 自身细分 → 视锥 → 法线锥）得到「基础可见簇」；
 * 2. **阶段一（粗测）**：用「上一帧相机矩阵 + 上一帧 Hi-Z」对基础可见簇做保守球体遮挡测试，
 *    被遮挡的进入候选列表（不写 4 桶）；
 * 3. 深度预通道 + **当前帧 Hi-Z 构建**（GPU 上由 `VirtualMeshCull` 内的 depth prepass + Hi-Z mip 链完成）；
 * 4. **阶段二（精选 / 二次补洞）**：用「当前帧相机矩阵 + 当前帧 Hi-Z」复测阶段一候选：
 *    仍被遮挡 → 计入最终遮挡剔除；不再被遮挡（相机移动/遮挡物移开/阶段一误判）→ 补洞回选，
 *    追加到 4 桶选中列表并置高 bit `0x80000000`（调试着色用；所有消费者需掩码）。
 *
 * 二次补洞保证：最终选中集合 = 基础可见簇中「未被当前帧 Hi-Z 保守遮挡」的全部簇，
 * 因此阶段一使用过期/错误 Hi-Z 只影响性能与阶段一计数，不会造成漏画（holes）。
 */
import { bucketForTriCount, INVALID_GROUP, type VgmClusterTable } from '../format/vgm-format';
import {
    computeCpuBucketLayout,
    extractFrustumPlanes,
    isBackfaceCulled,
    projectErrorPx,
    type VmCpuCullResult,
    type VmCullParams,
} from '../logic/VirtualMeshCpuReference';
import { scaledSphere, testSphereOccludedByHiz, type HizCamera, type HizOcclusionOptions, type HizPyramid } from './hiz';
import { vmMinProjectDistance } from './scale-constants';

/** 阶段一/阶段二使用的 Hi-Z 资源与相机。 */
export interface VmOcclusionStage
{
    readonly camera: HizCamera;
    readonly hiz: HizPyramid | null;
    /** 阶段一是否可用（上一帧 Hi-Z 有效；无效时跳过遮挡测试） */
    readonly valid: boolean;
}

/** 两阶段遮挡剔除配置（GPU 回读校验与服务端 CPU 参考共用）。 */
export interface VmTwoPhaseCullOptions
{
    /** 阶段一：上一帧相机 + 上一帧 Hi-Z；null 表示关闭阶段一（等价于无遮挡剔除） */
    readonly phase1: VmOcclusionStage | null;
    /** 阶段二：当前帧相机 + 当前帧 Hi-Z；null 表示无当前帧 Hi-Z（候选不补洞，直接剔除） */
    readonly phase2: VmOcclusionStage | null;
    readonly hizOptions?: HizOcclusionOptions;
}

/** 两阶段遮挡剔除 CPU 参考结果。 */
export interface VmTwoPhaseCullResult extends VmCpuCullResult
{
    /** 阶段一被遮挡并进入候选列表的簇数 */
    readonly phase1Occluded: number;
    /** 阶段一实际参与遮挡测试的簇数（基础可见簇中阶段一有效的部分） */
    readonly phase1Tested: number;
    /** 阶段二仍被遮挡（最终遮挡剔除）的簇数 */
    readonly phase2Occluded: number;
    /** 阶段二补洞回选的簇数 */
    readonly phase2Rescued: number;
    /** 最终因遮挡剔除的簇数（= phase2Occluded） */
    readonly occlusionCulled: number;
    /** 阶段一候选簇 id（按基础可见顺序） */
    readonly candidates: Uint32Array;
    /** 补洞回选的簇 id（按基础可见顺序） */
    readonly rescued: Uint32Array;
}

/** 选中簇条目的高 bit：阶段二补洞回选标记（GPU/CPU 共用）。 */
export const RESCUED_CLUSTER_FLAG = 0x80000000;

/** 掩码取真实簇 id（去除 `RESCUED_CLUSTER_FLAG`）。 */
export function maskClusterId(entry: number): number
{
    return entry & 0x7fffffff;
}

/** 判断选中条目是否来自阶段二补洞回选。 */
export function isRescuedClusterEntry(entry: number): boolean
{
    return (entry & RESCUED_CLUSTER_FLAG) !== 0;
}

/** 基础选层/剔除通过的簇（与 `cullReference` 的父门/自身细分/视锥/法线锥判定一致，未做桶压缩）。 */
interface BaseVisibleCluster
{
    readonly id: number;
    readonly bucket: number;
    readonly triCount: number;
    readonly lod: number;
}

/**
 * 两阶段遮挡剔除 CPU 参考（与 GPU cull phase1 + phase2 + finalize 语义一致）。
 *
 * @param clusters 簇元数据表
 * @param params 相机/阈值/剔除开关
 * @param occlusion 两阶段 Hi-Z 配置
 */
export function cullReferenceTwoPhase(
    clusters: VgmClusterTable,
    params: VmCullParams,
    occlusion: VmTwoPhaseCullOptions,
): VmTwoPhaseCullResult
{
    const N = clusters.count;
    const layout = computeCpuBucketLayout(clusters.triCount);
    const planes = extractFrustumPlanes(params.viewProj);
    const scale = params.modelScale;
    const camPos = params.camPos;
    const threshold = params.errorThresholdPx;
    const projScale = params.projScale;
    const minProjectDistance = vmMinProjectDistance(scale);
    const hizOptions = occlusion.hizOptions;
    const phase1 = occlusion.phase1 && occlusion.phase1.valid ? occlusion.phase1 : null;
    const phase2 = occlusion.phase2;
    const baseVisible: BaseVisibleCluster[] = [];
    let frustumCulled = 0;
    let backfaceCulled = 0;
    let parentGateCulled = 0;
    let ownFinerCulled = 0;

    for (let c = 0; c < N; c++)
    {
        const cs = c * 4;
        const pSphere = clusters.parentSphere;
        const pPx = projectErrorPx(
            clusters.parentError[c] * scale,
            pSphere[cs] * scale,
            pSphere[cs + 1] * scale,
            pSphere[cs + 2] * scale,
            pSphere[cs + 3] * scale,
            camPos,
            projScale,
            minProjectDistance,
        );

        if (pPx <= threshold)
        {
            parentGateCulled++;
            continue;
        }

        const oSphere = clusters.ownSphere;
        const oPx = projectErrorPx(
            clusters.ownError[c] * scale,
            oSphere[cs] * scale,
            oSphere[cs + 1] * scale,
            oSphere[cs + 2] * scale,
            oSphere[cs + 3] * scale,
            camPos,
            projScale,
            minProjectDistance,
        );

        if (oPx > threshold && clusters.childGroupId[c] !== INVALID_GROUP)
        {
            ownFinerCulled++;
            continue;
        }

        const cSphere = clusters.cullSphere;
        const cx = cSphere[cs] * scale;
        const cy = cSphere[cs + 1] * scale;
        const cz = cSphere[cs + 2] * scale;
        const cr = cSphere[cs + 3] * scale;

        if (params.frustumEnabled)
        {
            let outside = false;

            for (let i = 0; i < 6; i++)
            {
                if (planes[i * 4] * cx + planes[i * 4 + 1] * cy + planes[i * 4 + 2] * cz + planes[i * 4 + 3] < -cr)
                {
                    outside = true;
                    break;
                }
            }
            if (outside)
            {
                frustumCulled++;
                continue;
            }
        }

        if (params.backfaceEnabled && isBackfaceCulled(cx, cy, cz, cr, clusters.conePacked[c], camPos))
        {
            backfaceCulled++;
            continue;
        }

        const triCnt = clusters.triCount[c];

        baseVisible.push({
            id: c,
            bucket: bucketForTriCount(triCnt),
            triCount: triCnt,
            lod: clusters.lod[c],
        });
    }

    // 阶段一：保守遮挡粗测（用上一帧相机 + 上一帧 Hi-Z）
    let phase1Tested = 0;
    const candidates: number[] = [];
    const phase1Selected: BaseVisibleCluster[] = [];

    for (let i = 0; i < baseVisible.length; i++)
    {
        const item = baseVisible[i];

        if (phase1 && phase1.hiz)
        {
            phase1Tested++;
            const test = testSphereOccludedByHiz(scaledSphere(clusters, item.id, scale), phase1.camera, phase1.hiz, hizOptions);

            if (test.occluded)
            {
                candidates.push(item.id);
                continue;
            }
        }
        phase1Selected.push(item);
    }

    // 阶段二：当前帧 Hi-Z 复测 + 补洞回选
    let phase2Occluded = 0;
    const rescued: number[] = [];
    const rescuedItems: BaseVisibleCluster[] = [];

    if (phase2 === null)
    {
        // 无当前帧 Hi-Z：阶段一候选全部视为最终被遮挡（用于对照「无二次补洞」的漏画风险测试）
        phase2Occluded = candidates.length;
    }
    else if (phase2.hiz)
    {
        for (let i = 0; i < candidates.length; i++)
        {
            const cid = candidates[i];
            const test = testSphereOccludedByHiz(scaledSphere(clusters, cid, scale), phase2.camera, phase2.hiz, hizOptions);

            if (test.occluded)
            {
                phase2Occluded++;
            }
            else
            {
                const triCnt = clusters.triCount[cid];

                rescued.push(cid);
                rescuedItems.push({
                    id: cid,
                    bucket: bucketForTriCount(triCnt),
                    triCount: triCnt,
                    lod: clusters.lod[cid],
                });
            }
        }
    }
    else
    {
        // phase2 存在但 Hi-Z 无效（例如首帧/视口变化后的浅层测试）：全部补洞
        for (let i = 0; i < candidates.length; i++)
        {
            const cid = candidates[i];
            const triCnt = clusters.triCount[cid];

            rescued.push(cid);
            rescuedItems.push({
                id: cid,
                bucket: bucketForTriCount(triCnt),
                triCount: triCnt,
                lod: clusters.lod[cid],
            });
        }
    }

    // 桶压缩：阶段一可见 + 阶段二补洞（均按桶容量截断，容量按全簇统计不会溢出）
    const selectedByBucket: number[][] = [[], [], [], []];
    let visibleTriangles = 0;
    const lodHistogram = new Array<number>(16).fill(0);

    const pushSelected = (item: BaseVisibleCluster, entry: number): void =>
    {
        const bucket = item.bucket;

        if (selectedByBucket[bucket].length < layout.caps[bucket])
        {
            selectedByBucket[bucket].push(entry);
            visibleTriangles += item.triCount;
            if (item.lod < lodHistogram.length) lodHistogram[item.lod]++;
        }
    };

    for (let i = 0; i < phase1Selected.length; i++) pushSelected(phase1Selected[i], phase1Selected[i].id);
    for (let i = 0; i < rescuedItems.length; i++) pushSelected(rescuedItems[i], (rescuedItems[i].id | RESCUED_CLUSTER_FLAG) >>> 0);

    const selected = new Uint32Array(
        selectedByBucket[0].length + selectedByBucket[1].length + selectedByBucket[2].length + selectedByBucket[3].length,
    );
    const bucketCounts: number[] = [];
    let cursor = 0;

    for (let b = 0; b < 4; b++)
    {
        selected.set(selectedByBucket[b], cursor);
        bucketCounts.push(selectedByBucket[b].length);
        cursor += selectedByBucket[b].length;
    }

    return {
        bucketCounts: bucketCounts as [number, number, number, number],
        selectedClusters: selected.length,
        visibleTriangles,
        frustumCulled,
        backfaceCulled,
        parentGateCulled,
        ownFinerCulled,
        lodHistogram,
        selected,
        bucketBases: layout.bases,
        bucketCaps: layout.caps,
        phase1Occluded: candidates.length,
        phase1Tested,
        phase2Occluded,
        phase2Rescued: rescued.length,
        occlusionCulled: phase2Occluded,
        candidates: Uint32Array.from(candidates),
        rescued: Uint32Array.from(rescued),
    };
}

/** 两阶段 GPU 回读一致性校验结果。 */
export interface OcclusionSelectionVerification
{
    readonly pass: boolean;
    readonly gpuSelected: number;
    readonly cpuSelected: number;
    readonly missing: number;
    readonly extra: number;
    readonly bucketCountMismatch: number;
    readonly parentChildConflicts: number;
    readonly phase1OccludedMismatch: number;
    readonly phase2OccludedMismatch: number;
    readonly phase2RescuedMismatch: number;
    readonly missingSamples: readonly number[];
    readonly extraSamples: readonly number[];
}

/**
 * 校验 GPU 两阶段遮挡剔除回读结果与 CPU 参考一致（含 4 桶计数、父子互斥、阶段计数）。
 *
 * GPU 选中条目可能带 {@link RESCUED_CLUSTER_FLAG} 高 bit，校验时掩码还原簇 id。
 */
export function verifyTwoPhaseSelection(
    gpuBucketCounts: readonly [number, number, number, number],
    gpuSelectedClusters: Uint32Array,
    bucketBases: readonly [number, number, number, number],
    clusters: VgmClusterTable,
    cpu: VmTwoPhaseCullResult,
    gpuCounters: {
        readonly phase1Occluded: number;
        readonly phase2Occluded: number;
        readonly phase2Rescued: number;
    },
): OcclusionSelectionVerification
{
    const gpuTotal = gpuBucketCounts[0] + gpuBucketCounts[1] + gpuBucketCounts[2] + gpuBucketCounts[3];
    const gpuSet = new Set<number>();

    for (let b = 0; b < 4; b++)
    {
        const base = bucketBases[b];

        for (let i = 0; i < gpuBucketCounts[b]; i++) gpuSet.add(maskClusterId(gpuSelectedClusters[base + i]));
    }

    const cpuSet = new Set<number>();

    for (let i = 0; i < cpu.selectedClusters; i++) cpuSet.add(maskClusterId(cpu.selected[i]));

    let missing = 0;
    let extra = 0;
    const missingSamples: number[] = [];
    const extraSamples: number[] = [];

    for (const c of cpuSet)
    {
        if (!gpuSet.has(c))
        {
            missing++;
            if (missingSamples.length < 8) missingSamples.push(c);
        }
    }
    for (const c of gpuSet)
    {
        if (!cpuSet.has(c))
        {
            extra++;
            if (extraSamples.length < 8) extraSamples.push(c);
        }
    }

    let bucketCountMismatch = 0;

    for (let b = 0; b < 4; b++) if (gpuBucketCounts[b] !== cpu.bucketCounts[b]) bucketCountMismatch++;

    // 父子互斥（只看掩码后的真实簇 id）
    const selectedGroups = new Map<number, number[]>();

    for (const c of gpuSet)
    {
        const g = clusters.groupId[c];
        const list = selectedGroups.get(g);

        if (list) list.push(c); else selectedGroups.set(g, [c]);
    }

    let parentChildConflicts = 0;

    for (const c of gpuSet)
    {
        const childG = clusters.childGroupId[c];

        if (childG === INVALID_GROUP) continue;
        const childSelected = selectedGroups.get(childG);

        if (childSelected && childSelected.length > 0) parentChildConflicts++;
    }

    const phase1OccludedMismatch = gpuCounters.phase1Occluded - cpu.phase1Occluded;
    const phase2OccludedMismatch = gpuCounters.phase2Occluded - cpu.phase2Occluded;
    const phase2RescuedMismatch = gpuCounters.phase2Rescued - cpu.phase2Rescued;
    const pass = missing === 0
        && extra === 0
        && bucketCountMismatch === 0
        && parentChildConflicts === 0
        && phase1OccludedMismatch === 0
        && phase2OccludedMismatch === 0
        && phase2RescuedMismatch === 0
        && gpuTotal === cpu.selectedClusters;

    return {
        pass,
        gpuSelected: gpuTotal,
        cpuSelected: cpu.selectedClusters,
        missing,
        extra,
        bucketCountMismatch,
        parentChildConflicts,
        phase1OccludedMismatch,
        phase2OccludedMismatch,
        phase2RescuedMismatch,
        missingSamples,
        extraSamples,
    };
}
