/**
 * CPU 参考实现：与 TSL cull 计算着色器同一套选层/剔除公式（供 M1 原型对照与不变量验证）。
 *
 * 用途：
 * 1. 对 GPU 回读的选中簇集合做逐簇比对（必须完全一致）；
 * 2. 验证「父子簇不同时被选中」（选中集合内不存在 groupId == 其他选中簇 childGroupId 的冲突对）；
 * 3. 统计桶计数 / 可见三角形 / 剔除分布 / LOD 分布，并在无 GPU / 调试时作为 HUD 参考值。
 *
 * 公式来源：webgpu-virtual-mesh cull_select.wgsl（Apache-2.0）的阈值语义，独立重写为 TS。
 */
import { BUCKET_MAX_INDICES, BUCKET_VERTEX_BASE, bucketForTriCount, INVALID_GROUP, type VgmClusterTable } from '../format/vgm-format';
import { vmMinProjectDistance } from '../quality/scale-constants';

export interface VmCullParams
{
    /** 列主序 4x4 viewProjection（与 WGSL mat4x4<f32> 相同布局） */
    readonly viewProj: ArrayLike<number>;
    /** 相机世界位置 */
    readonly camPos: readonly [number, number, number];
    /** 投影像素尺度：viewportH * 0.5 * proj[1][1] */
    readonly projScale: number;
    /** 屏幕误差阈值（像素） */
    readonly errorThresholdPx: number;
    /** 统一模型缩放（AC-5 尺度稳健） */
    readonly modelScale: number;
    readonly frustumEnabled: boolean;
    readonly backfaceEnabled: boolean;
}

export interface VmCpuCullResult
{
    readonly bucketCounts: readonly [number, number, number, number];
    readonly selectedClusters: number;
    readonly visibleTriangles: number;
    readonly frustumCulled: number;
    readonly backfaceCulled: number;
    readonly parentGateCulled: number;
    readonly ownFinerCulled: number;
    readonly lodHistogram: readonly number[];
    /** 按桶顺序（桶 0..3 连续拼接）的选中簇 id */
    readonly selected: Uint32Array;
    readonly bucketBases: readonly [number, number, number, number];
    readonly bucketCaps: readonly [number, number, number, number];
}

/** 从列主序 viewProjection 提取 6 个归一化视锥平面（vec4×6，与 feng3d frustumFromMatrix 同公式）。 */
export function extractFrustumPlanes(viewProj: ArrayLike<number>, out = new Float32Array(24)): Float32Array
{
    const me0 = viewProj[0]; const me1 = viewProj[1]; const me2 = viewProj[2]; const me3 = viewProj[3];
    const me4 = viewProj[4]; const me5 = viewProj[5]; const me6 = viewProj[6]; const me7 = viewProj[7];
    const me8 = viewProj[8]; const me9 = viewProj[9]; const me10 = viewProj[10]; const me11 = viewProj[11];
    const me12 = viewProj[12]; const me13 = viewProj[13]; const me14 = viewProj[14]; const me15 = viewProj[15];

    const set = (i: number, a: number, b: number, c: number, d: number) =>
    {
        const len = Math.sqrt(a * a + b * b + c * c) || 1;

        out[i * 4] = a / len;
        out[i * 4 + 1] = b / len;
        out[i * 4 + 2] = c / len;
        out[i * 4 + 3] = d / len;
    };

    set(0, me3 - me0, me7 - me4, me11 - me8, me15 - me12);
    set(1, me3 + me0, me7 + me4, me11 + me8, me15 + me12);
    set(2, me3 + me1, me7 + me5, me11 + me9, me15 + me13);
    set(3, me3 - me1, me7 - me5, me11 - me9, me15 - me13);
    set(4, me3 - me2, me7 - me6, me11 - me10, me15 - me14);
    set(5, me2, me6, me10, me14);

    return out;
}

function unpackSnorm8(b: number): number
{
    const s = (b & 0xff) >= 128 ? (b & 0xff) - 256 : (b & 0xff);

    return s / 127;
}

/** 与 cull.ts 相同的球锥背面剔除判定。 */
export function isBackfaceCulled(cx: number, cy: number, cz: number, radius: number, conePacked: number, camPos: readonly [number, number, number]): boolean
{
    const cutoff = unpackSnorm8((conePacked >>> 24) & 0xff);

    if (cutoff >= 0.99) return false;
    const ax = unpackSnorm8(conePacked & 0xff);
    const ay = unpackSnorm8((conePacked >>> 8) & 0xff);
    const az = unpackSnorm8((conePacked >>> 16) & 0xff);
    const tx = cx - camPos[0];
    const ty = cy - camPos[1];
    const tz = cz - camPos[2];
    const cRaw = tx * ax + ty * ay + tz * az;

    if (cRaw <= 0) return false;
    const axisLen = Math.sqrt(ax * ax + ay * ay + az * az) || 1;
    const c = cRaw / axisLen;
    const t2 = tx * tx + ty * ty + tz * tz;
    const s = Math.sqrt(Math.max(0, t2 - c * c));
    const cosT = Math.sqrt(Math.max(0, 1 - cutoff * cutoff));

    return c * cosT - s * cutoff > radius;
}

/** 与 cull.ts 相同的屏幕投影误差（像素）。最小有效距离相对 `modelScale`（见 `scale-constants.ts`）。 */
export function projectErrorPx(
    worldErr: number,
    sx: number,
    sy: number,
    sz: number,
    sr: number,
    camPos: readonly [number, number, number],
    projScale: number,
    minDistance = 0.0001,
): number
{
    const err = Math.max(worldErr, 0);
    const dx = sx - camPos[0];
    const dy = sy - camPos[1];
    const dz = sz - camPos[2];
    const dist = Math.max(Math.sqrt(dx * dx + dy * dy + dz * dz) - sr, minDistance);

    return (err * projScale) / dist;
}

/** 计算 4 桶容量与分桶起始偏移（与 cull uniform 的 bucketBase/bucketCaps 一致）。 */
export function computeCpuBucketLayout(triCounts: Uint16Array): { bases: [number, number, number, number]; caps: [number, number, number, number] }
{
    const caps: [number, number, number, number] = [0, 0, 0, 0];

    for (let c = 0; c < triCounts.length; c++) caps[bucketForTriCount(triCounts[c])]++;

    return {
        bases: [0, caps[0], caps[0] + caps[1], caps[0] + caps[1] + caps[2]],
        caps,
    };
}

/**
 * 生成与 `finalize` compute 着色器（`shaders/tsl/cull.ts`）完全一致的 4 桶 `drawIndexedIndirect` 参数（20×u32）。
 *
 * 桶 b（共 5 个 u32，字节偏移 `b*20`）：
 * `[indexCount=BUCKET_MAX_INDICES[b], instanceCount=bucketCounts[b], firstIndex=0,
 *   baseVertex=BUCKET_VERTEX_BASE[b]（即 firstVertex 桶 0/512/1024/1536）, firstInstance=0]`。
 */
export function buildIndirectDrawArgs(bucketCounts: readonly [number, number, number, number]): Uint32Array
{
    const args = new Uint32Array(20);

    for (let b = 0; b < 4; b++)
    {
        const base = b * 5;

        args[base] = BUCKET_MAX_INDICES[b];
        args[base + 1] = bucketCounts[b] >>> 0;
        args[base + 2] = 0;
        args[base + 3] = BUCKET_VERTEX_BASE[b];
        args[base + 4] = 0;
    }

    return args;
}

/** CPU 参考选层/剔除（与 cull.ts 的判定顺序和阈值完全一致）。 */
export function cullReference(clusters: VgmClusterTable, params: VmCullParams): VmCpuCullResult
{
    const N = clusters.count;
    const layout = computeCpuBucketLayout(clusters.triCount);
    const planes = extractFrustumPlanes(params.viewProj);
    const scale = params.modelScale;
    const camPos = params.camPos;
    const threshold = params.errorThresholdPx;
    const projScale = params.projScale;
    const minProjectDistance = vmMinProjectDistance(scale);
    const lodHistogram = new Array<number>(16).fill(0);
    const selectedByBucket: number[][] = [[], [], [], []];
    let visibleTriangles = 0;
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
        const bucket = bucketForTriCount(triCnt);

        if (selectedByBucket[bucket].length < layout.caps[bucket])
        {
            selectedByBucket[bucket].push(c);
            visibleTriangles += triCnt;
            const lod = clusters.lod[c];

            if (lod < lodHistogram.length) lodHistogram[lod]++;
        }
    }

    const selected = new Uint32Array(selectedByBucket[0].length + selectedByBucket[1].length + selectedByBucket[2].length + selectedByBucket[3].length);
    let cursor = 0;
    const bucketCounts: number[] = [];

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
    };
}

export interface SelectionVerification
{
    readonly pass: boolean;
    readonly gpuSelected: number;
    readonly cpuSelected: number;
    readonly missing: number;
    readonly extra: number;
    readonly bucketCountMismatch: number;
    readonly parentChildConflicts: number;
    readonly conflictSamples: readonly string[];
    readonly selectedGroupCount: number;
}

/**
 * 验证 GPU 回读的选层结果与 CPU 参考一致，并检查「父子簇不同时被选中」不变量。
 *
 * GPU 侧的 `selectedClusters` 按 4 个桶的固定起始偏移（`bucketBases`，由 CPU 预计算并作为
 * cull uniform 传入）分段存放：桶 b 的选中簇位于 `[bucketBases[b], bucketBases[b] + gpuBucketCounts[b])`。
 *
 * @param gpuBucketCounts GPU 计数器 0..3（桶计数）
 * @param gpuSelectedClusters GPU 选中簇缓冲原始内容（`totalClusters` 长度）
 * @param bucketBases 4 桶固定起始偏移（与 cull uniform 的 bucketBase 一致）
 * @param clusters 簇元数据表（取 groupId / childGroupId）
 * @param cpu CPU 参考结果
 */
export function verifySelection(
    gpuBucketCounts: readonly [number, number, number, number],
    gpuSelectedClusters: Uint32Array,
    bucketBases: readonly [number, number, number, number],
    clusters: VgmClusterTable,
    cpu: VmCpuCullResult,
): SelectionVerification
{
    const gpuTotal = gpuBucketCounts[0] + gpuBucketCounts[1] + gpuBucketCounts[2] + gpuBucketCounts[3];
    const gpuSet = new Set<number>();

    for (let b = 0; b < 4; b++)
    {
        const base = bucketBases[b];
        const count = gpuBucketCounts[b];

        for (let i = 0; i < count; i++) gpuSet.add(gpuSelectedClusters[base + i]);
    }

    const cpuSet = new Set<number>();

    for (let i = 0; i < cpu.selectedClusters; i++) cpuSet.add(cpu.selected[i]);

    let missing = 0;
    let extra = 0;

    for (const c of cpuSet) if (!gpuSet.has(c)) missing++;
    for (const c of gpuSet) if (!cpuSet.has(c)) extra++;

    let bucketCountMismatch = 0;

    for (let b = 0; b < 4; b++) if (gpuBucketCounts[b] !== cpu.bucketCounts[b]) bucketCountMismatch++;

    // 父子不同时被选中：选中集合内，任意选中簇的 childGroupId 不得等于另一选中簇的 groupId
    const selectedGroups = new Map<number, number[]>();

    for (const c of gpuSet)
    {
        const g = clusters.groupId[c];
        const list = selectedGroups.get(g);

        if (list) list.push(c); else selectedGroups.set(g, [c]);
    }

    let parentChildConflicts = 0;
    const conflictSamples: string[] = [];

    for (const c of gpuSet)
    {
        const childG = clusters.childGroupId[c];

        if (childG === INVALID_GROUP) continue;
        const childSelected = selectedGroups.get(childG);

        if (childSelected && childSelected.length > 0)
        {
            parentChildConflicts++;
            if (conflictSamples.length < 5) conflictSamples.push(`cluster ${c} (group ${clusters.groupId[c]}) -> childGroup ${childG} has ${childSelected.length} selected`);
        }
    }

    const pass = missing === 0 && extra === 0 && bucketCountMismatch === 0 && parentChildConflicts === 0 && gpuTotal === cpu.selectedClusters;

    return {
        pass,
        gpuSelected: gpuTotal,
        cpuSelected: cpu.selectedClusters,
        missing,
        extra,
        bucketCountMismatch,
        parentChildConflicts,
        conflictSamples,
        selectedGroupCount: selectedGroups.size,
    };
}
