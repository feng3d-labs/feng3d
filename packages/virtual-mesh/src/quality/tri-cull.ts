/**
 * 逐三角形剔除 CPU 参考（M2 #1061 Phase B，与 GPU `shaders/tsl/triCull.ts` 同公式）。
 *
 * 在 cluster 剔除/选层之后、绘制之前，对 4 桶选中簇的每个三角形做：
 * 1. **退化剔除**：NDC 有符号面积 ≈ 0（含共线/重叠重复顶点）；
 * 2. **背面剔除**（可选）：NDC 有符号面积 < 0（NDC y 向上，CCW 为正；
 *    与光栅化 `frontFace:'ccw' + cullFace:'back'` 语义一致，仅提前在 compute 阶段剔除，
 *    减少顶点着色与间接绘制实例数）；
 * 3. **微三角形剔除**（可选）：投影像素面积 `< minPixels`（默认 0.25 px²）的亚像素三角形；
 *    阈值 0 时只剔除严格退化三角形（保守，不产生可见空洞）。
 *
 * 保守性：任一顶点在近平面后方/相机后方（clip.w ≤ 1e-6）或投影非有限时**保留**该三角形，
 * 交由光栅化器裁剪（避免破坏近平面裁剪语义）。
 *
 * 输出与 GPU 可见三角形表相同口径的打包记录：
 * `record = ((clusterId & 0xFFFFF) << 7) | (triIndex & 0x7F)`（与 Visibility Buffer 的
 * 簇/三角序号打包一致，但 0 表示合法簇 0 三角 0，空槽无意义，由计数决定有效长度）。
 */
import { resolveInstanceTransformVec4, type VmInstanceTransformLike } from './scale-constants';

/** 微三角形默认像素面积阈值（px²；仅 `triangleCulling` 开启且未显式设置时生效） */
export const TRI_CULL_DEFAULT_MIN_PIXELS = 0.25;

/** 退化判定阈值（NDC 面积） */
export const TRI_CULL_DEGENERATE_AREA_EPS = 1e-12;

/** 近平面保护阈值（clip.w） */
export const TRI_CULL_NEAR_CLIP_W = 1e-6;

/** 逐三角形剔除几何输入（与 Visibility Buffer CPU 参考布局一致） */
export interface TriCullGeometry
{
    /** 簇结构 20×u32：12=vertBase, 13=indexBaseWord, 14=triCount, 15=vertCount|lod<<8|groupId<<12 */
    readonly clusterWords: Uint32Array;
    /** 顶点位置 float4（xyz 为模型空间，w 为 cavity） */
    readonly vertexPos: Float32Array;
    /** 索引流（每 word 打包 2 个 u16） */
    readonly indices: Uint32Array;
    /** 统一模型缩放 */
    readonly modelScale: number;
    /** #1059 跨变换实例共享：实例平移+均匀缩放（缺省恒等；与 GPU `uniforms.instanceTransform` 一致） */
    readonly instanceTransform?: VmInstanceTransformLike;
    /** 列主序 4×4 viewProj */
    readonly viewProj: ArrayLike<number>;
    /** 视口宽高（像素） */
    readonly width: number;
    readonly height: number;
}

/** 逐三角形剔除参数 */
export interface TriCullParams
{
    /** 投影像素面积阈值（px²；0 = 仅退化剔除） */
    readonly minPixels: number;
    /** 是否剔除背面三角形 */
    readonly backfaceEnabled: boolean;
    /** 可选可见表容量（默认不限制；超容量计数但不写入） */
    readonly maxVisible?: number;
}

/** 逐三角形剔除统计与结果 */
export interface TriCullResult
{
    /** 输入三角形总数（4 桶选中簇） */
    readonly inputTriangles: number;
    /** 通过剔除、需要绘制的三角形数（统计口径） */
    readonly visibleTriangles: number;
    /** 写入可见表条数（≤ maxVisible） */
    readonly storedTriangles: number;
    readonly culledBackface: number;
    readonly culledDegenerate: number;
    readonly culledSmall: number;
    /** 因近平面/相机后方/非有限投影而保守保留的三角形数（计入 visible） */
    readonly keptNearClip: number;
    /** 可见三角形打包记录（长度 = storedTriangles） */
    readonly visibleRecords: Uint32Array;
    /** 剔除率（(input - visible) / input） */
    readonly cullRate: number;
}

/** 打包可见三角形记录（clusterId 20 bit + triIndex 7 bit） */
export function encodeTriRecord(clusterId: number, triIndex: number): number
{
    return ((((clusterId | 0) & 0xfffff) << 7) | ((triIndex | 0) & 0x7f)) >>> 0;
}

/** 解包可见三角形记录 */
export function decodeTriRecord(record: number): { readonly clusterId: number; readonly triIndex: number }
{
    const r = record >>> 0;

    return { clusterId: (r >>> 7) & 0xfffff, triIndex: r & 0x7f };
}

/** 读取簇内三角形 3 个顶点的世界坐标（与 GPU 解码一致）。 */
function readTriangleWorldPositions(
    geometry: TriCullGeometry,
    clusterId: number,
    triIndex: number,
): readonly [number, number, number][] | null
{
    const base = clusterId * 20;
    const geomVertBase = geometry.clusterWords[base + 12] >>> 0;
    const geomIndexBase = geometry.clusterWords[base + 13] >>> 0;
    const triCount = geometry.clusterWords[base + 14] >>> 0;

    if (triIndex >= triCount) return null;
    const [tx, ty, tz, instScale] = resolveInstanceTransformVec4(geometry.instanceTransform);
    const scale = geometry.modelScale * instScale;
    const out: [number, number, number][] = [];

    for (let corner = 0; corner < 3; corner++)
    {
        const k = triIndex * 3 + corner;
        const idxWord = geometry.indices[geomIndexBase + (k >>> 1)] >>> 0;
        const localVert = (idxWord >>> ((k & 1) * 16)) & 0xffff;
        const v = (geomVertBase + localVert) * 4;

        out.push([
            geometry.vertexPos[v] * scale + tx,
            geometry.vertexPos[v + 1] * scale + ty,
            geometry.vertexPos[v + 2] * scale + tz,
        ]);
    }

    return out;
}

/** 投影世界坐标（返回 NDC x/y/w；w 为 clip.w）。 */
function projectWorld(
    viewProj: ArrayLike<number>,
    p: readonly [number, number, number],
): readonly [number, number, number, number]
{
    const x = p[0];
    const y = p[1];
    const z = p[2];

    return [
        viewProj[0] * x + viewProj[4] * y + viewProj[8] * z + viewProj[12],
        viewProj[1] * x + viewProj[5] * y + viewProj[9] * z + viewProj[13],
        viewProj[2] * x + viewProj[6] * y + viewProj[10] * z + viewProj[14],
        viewProj[3] * x + viewProj[7] * y + viewProj[11] * z + viewProj[15],
    ];
}

/** 单个三角形投影后的面积分类（供单测/参考复用）。 */
export function classifyProjectedTriangle(
    p0: readonly [number, number, number],
    p1: readonly [number, number, number],
    p2: readonly [number, number, number],
    viewProj: ArrayLike<number>,
    width: number,
    height: number,
    params: Pick<TriCullParams, 'minPixels' | 'backfaceEnabled'>,
): {
    readonly kind: 'visible' | 'near-clip' | 'degenerate' | 'backface' | 'small';
    readonly ndcArea: number;
    readonly pixelArea: number;
}
{
    const c0 = projectWorld(viewProj, p0);
    const c1 = projectWorld(viewProj, p1);
    const c2 = projectWorld(viewProj, p2);

    if (!(c0[3] > TRI_CULL_NEAR_CLIP_W && c1[3] > TRI_CULL_NEAR_CLIP_W && c2[3] > TRI_CULL_NEAR_CLIP_W))
    {
        return { kind: 'near-clip', ndcArea: NaN, pixelArea: NaN };
    }
    const x0 = c0[0] / c0[3];
    const y0 = c0[1] / c0[3];
    const x1 = c1[0] / c1[3];
    const y1 = c1[1] / c1[3];
    const x2 = c2[0] / c2[3];
    const y2 = c2[1] / c2[3];
    const ndcArea = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);

    if (!Number.isFinite(ndcArea)) return { kind: 'near-clip', ndcArea, pixelArea: NaN };

    const pixelArea = Math.abs(ndcArea) * 0.25 * width * height;

    if (Math.abs(ndcArea) < TRI_CULL_DEGENERATE_AREA_EPS) return { kind: 'degenerate', ndcArea, pixelArea };
    if (params.backfaceEnabled && ndcArea < 0) return { kind: 'backface', ndcArea, pixelArea };
    if (params.minPixels > 0 && pixelArea < params.minPixels) return { kind: 'small', ndcArea, pixelArea };

    return { kind: 'visible', ndcArea, pixelArea };
}

/**
 * 逐三角形剔除 CPU 参考（对 4 桶选中簇执行，与 GPU compute 同输入同公式）。
 *
 * @param selected 选中簇数组（含高 bit 补洞标记，按 0x7fffffff 掩码）
 * @param bucketBases 4 桶起始槽位
 * @param bucketCounts 4 桶簇计数（GPU 回读或 CPU 参考）
 * @param geometry 几何缓冲
 * @param params 剔除参数
 */
export function cullTrianglesReference(
    selected: ArrayLike<number>,
    bucketBases: ArrayLike<number>,
    bucketCounts: ArrayLike<number>,
    geometry: TriCullGeometry,
    params: TriCullParams,
): TriCullResult
{
    const minPixels = Number.isFinite(params.minPixels) ? Math.max(0, params.minPixels) : 0;
    const maxVisible = params.maxVisible === undefined ? Number.POSITIVE_INFINITY : Math.max(0, Math.floor(params.maxVisible));
    const records: number[] = [];
    let inputTriangles = 0;
    let culledBackface = 0;
    let culledDegenerate = 0;
    let culledSmall = 0;
    let keptNearClip = 0;
    let visibleTriangles = 0;

    for (let b = 0; b < 4; b++)
    {
        const base = bucketBases[b] >>> 0;
        const count = bucketCounts[b] >>> 0;

        for (let i = 0; i < count; i++)
        {
            const raw = selected[base + i] >>> 0;
            const clusterId = raw & 0x7fffffff;
            const clusterBase = clusterId * 20;
            const triCount = geometry.clusterWords[clusterBase + 14] >>> 0;

            for (let triIndex = 0; triIndex < triCount; triIndex++)
            {
                inputTriangles++;
                const pos = readTriangleWorldPositions(geometry, clusterId, triIndex);

                if (!pos)
                {
                    culledDegenerate++;
                    continue;
                }
                const cls = classifyProjectedTriangle(
                    pos[0], pos[1], pos[2], geometry.viewProj, geometry.width, geometry.height,
                    { minPixels, backfaceEnabled: params.backfaceEnabled },
                );

                if (cls.kind === 'near-clip')
                {
                    keptNearClip++;
                    visibleTriangles++;
                    if (records.length < maxVisible) records.push(encodeTriRecord(clusterId, triIndex));
                    continue;
                }
                if (cls.kind === 'degenerate')
                {
                    culledDegenerate++;
                    continue;
                }
                if (cls.kind === 'backface')
                {
                    culledBackface++;
                    continue;
                }
                if (cls.kind === 'small')
                {
                    culledSmall++;
                    continue;
                }
                visibleTriangles++;
                if (records.length < maxVisible) records.push(encodeTriRecord(clusterId, triIndex));
            }
        }
    }

    return {
        inputTriangles,
        visibleTriangles,
        storedTriangles: records.length,
        culledBackface,
        culledDegenerate,
        culledSmall,
        keptNearClip,
        visibleRecords: Uint32Array.from(records),
        cullRate: inputTriangles > 0 ? 1 - visibleTriangles / inputTriangles : 0,
    };
}

/** 逐三角形剔除统计快照（与 runtime `VirtualMeshTriCullStats` 字段一致；GPU 回读解析或 CPU 参考生成） */
export interface TriCullStatsSnapshot
{
    readonly enabled: boolean;
    readonly capacity: number;
    readonly inputTriangles: number;
    readonly visibleTriangles: number;
    readonly storedTriangles: number;
    readonly culledBackface: number;
    readonly culledDegenerate: number;
    readonly culledSmall: number;
    readonly keptNearClip: number;
    readonly overflow: number;
    readonly cullRate: number;
    readonly drawArgs: readonly number[];
}

/** 解析 GPU 回读的 triStats（8×u32）与 triArgs（4×u32）为统计快照（纯函数）。 */
export function parseTriCullStats(
    statsWords: ArrayLike<number>,
    argsWords: ArrayLike<number>,
    capacity: number,
): TriCullStatsSnapshot
{
    const cap = Math.max(0, Math.floor(capacity));
    const input = (statsWords[5] ?? 0) >>> 0;
    const visible = (statsWords[0] ?? 0) >>> 0;

    return {
        enabled: true,
        capacity: cap,
        inputTriangles: input,
        visibleTriangles: visible,
        storedTriangles: Math.min(visible, cap),
        culledBackface: (statsWords[1] ?? 0) >>> 0,
        culledDegenerate: (statsWords[2] ?? 0) >>> 0,
        culledSmall: (statsWords[3] ?? 0) >>> 0,
        keptNearClip: (statsWords[4] ?? 0) >>> 0,
        overflow: (statsWords[6] ?? 0) >>> 0,
        cullRate: input > 0 ? 1 - visible / input : 0,
        drawArgs: [(argsWords[0] ?? 0) >>> 0, (argsWords[1] ?? 0) >>> 0, (argsWords[2] ?? 0) >>> 0, (argsWords[3] ?? 0) >>> 0],
    };
}

/** 逐三角形剔除 GPU 统计与 CPU 参考的对比结果 */
export interface TriCullVerificationSummary
{
    readonly pass: boolean;
    readonly countsMatch: boolean;
    readonly recordsMatch: boolean;
    readonly missingCount: number;
    readonly extraCount: number;
}

/**
 * 对比 GPU 统计 + GPU 可见记录与 CPU 参考结果（纯函数；记录按多重集比较，顺序无关）。
 */
export function compareTriCullResults(
    gpu: TriCullStatsSnapshot,
    cpu: Pick<TriCullResult, 'inputTriangles' | 'visibleTriangles' | 'culledBackface' | 'culledDegenerate' | 'culledSmall' | 'keptNearClip' | 'visibleRecords'>,
    gpuRecords: ArrayLike<number>,
): TriCullVerificationSummary
{
    const countsMatch = gpu.inputTriangles === cpu.inputTriangles
        && gpu.visibleTriangles === cpu.visibleTriangles
        && gpu.culledBackface === cpu.culledBackface
        && gpu.culledDegenerate === cpu.culledDegenerate
        && gpu.culledSmall === cpu.culledSmall
        && gpu.keptNearClip === cpu.keptNearClip
        && gpu.overflow === 0;
    const gpuCounts = new Map<number, number>();
    const cpuCounts = new Map<number, number>();

    for (let i = 0; i < gpuRecords.length; i++)
    {
        const r = gpuRecords[i] >>> 0;

        gpuCounts.set(r, (gpuCounts.get(r) ?? 0) + 1);
    }
    for (let i = 0; i < cpu.visibleRecords.length; i++)
    {
        const r = cpu.visibleRecords[i] >>> 0;

        cpuCounts.set(r, (cpuCounts.get(r) ?? 0) + 1);
    }
    let missingCount = 0;
    let extraCount = 0;

    for (const [r, c] of cpuCounts)
    {
        const g = gpuCounts.get(r) ?? 0;

        if (g < c) missingCount += c - g;
    }
    for (const [r, c] of gpuCounts)
    {
        const k = cpuCounts.get(r) ?? 0;

        if (c > k) extraCount += c - k;
    }
    const recordsMatch = missingCount === 0 && extraCount === 0;

    return { pass: countsMatch && recordsMatch, countsMatch, recordsMatch, missingCount, extraCount };
}

/** 构建逐三角形剔除 uniform 数据（纯函数；对应 `vmTriCullUniformsStruct`）。 */
export function buildTriCullUniformValues(input: {
    readonly viewProj: ArrayLike<number>;
    readonly width: number;
    readonly height: number;
    readonly minPixels: number;
    readonly backfaceEnabled: boolean;
    readonly modelScale: number;
    readonly capacity: number;
    readonly bucketBase: Uint32Array;
    /** #1059 跨变换实例共享：实例平移+均匀缩放（缺省恒等） */
    readonly instanceTransform?: VmInstanceTransformLike;
}): {
    readonly viewProj: Float32Array;
    readonly params: Float32Array;
    readonly viewport: Float32Array;
    readonly bucketBase: Uint32Array;
    readonly instanceTransform: Float32Array;
}
{
    const viewProj = input.viewProj instanceof Float32Array ? input.viewProj : new Float32Array(input.viewProj);

    return {
        viewProj,
        params: new Float32Array([
            Number.isFinite(input.minPixels) ? Math.max(0, input.minPixels) : 0,
            input.backfaceEnabled ? 1 : 0,
            input.modelScale,
            Math.max(0, Math.floor(input.capacity)),
        ]),
        viewport: new Float32Array([Math.max(1, Math.floor(input.width)), Math.max(1, Math.floor(input.height)), 0, 0]),
        bucketBase: input.bucketBase,
        instanceTransform: new Float32Array(resolveInstanceTransformVec4(input.instanceTransform)),
    };
}

/** 逐三角形剔除 compute workgroup 大小（与 `buildVmTriCullShaders(64)` 一致） */
export const TRI_CULL_WORKGROUP_SIZE = 64;

/** 计算间接分发 workgroup 数（`ceil(workItems / workgroupSize)`；非法输入返回 0） */
export function computeDispatchWorkgroupCount(workItems: number, workgroupSize = TRI_CULL_WORKGROUP_SIZE): number
{
    const size = Math.max(1, Math.floor(Number.isFinite(workgroupSize) ? workgroupSize : TRI_CULL_WORKGROUP_SIZE));
    const items = Number.isFinite(workItems) ? Math.max(0, Math.floor(workItems)) : 0;

    return Math.ceil(items / size);
}

/** 簇 cull 的 DispatchIndirect 参数 `[x, y, z]`（Phase C；GPU uniform 同公式） */
export function computeClusterCullDispatchArgs(totalClusters: number, workgroupSize = TRI_CULL_WORKGROUP_SIZE): readonly [number, number, number]
{
    return [computeDispatchWorkgroupCount(totalClusters, workgroupSize), 1, 1];
}

/** 逐三角形 cull 的 DispatchIndirect 参数（按 4 桶选中簇总数；GPU 读 counters 后同公式） */
export function computeTriCullDispatchArgs(selectedClusters: number, workgroupSize = TRI_CULL_WORKGROUP_SIZE): readonly [number, number, number]
{
    return [computeDispatchWorkgroupCount(selectedClusters, workgroupSize), 1, 1];
}

/** 间接分发参数校验结果 */
export interface IndirectDispatchVerification
{
    readonly pass: boolean;
    readonly expected: readonly [number, number, number];
    readonly actual: readonly [number, number, number];
}

/**
 * 校验 GPU 回读的 DispatchIndirect 参数（`[x,y,z]`）与 CPU 期望一致（严格 GPU-driven dispatch 门禁）。
 * 允许 GPU 缓冲第 4 个 padding 字任意；只比较 x/y/z。
 */
export function verifyIndirectDispatchArgs(
    actual: ArrayLike<number> | null | undefined,
    expected: readonly [number, number, number],
): IndirectDispatchVerification
{
    const a: readonly [number, number, number] = [
        (actual?.[0] ?? 0) >>> 0,
        (actual?.[1] ?? 0) >>> 0,
        (actual?.[2] ?? 0) >>> 0,
    ];
    const pass = a[0] === (expected[0] >>> 0) && a[1] === (expected[1] >>> 0) && a[2] === (expected[2] >>> 0);

    return { pass, expected, actual: a };
}

/** #1061 Phase C 新增显存分项（纯函数；与 runtime `qualityBytes` 对应）：MSAA/MSAA 深度/程序化 cubemap/间接分发参数 */
export function computePhaseCMemoryBytes(input: {
    readonly msaa4: boolean;
    readonly width: number;
    readonly height: number;
    readonly environmentCubeFaceSize?: number;
    readonly environmentCubeEnabled: boolean;
    readonly indirectDispatchBytes: number;
}): {
    readonly msaaColor: number;
    readonly msaaDepth: number;
    readonly environmentCube: number;
    readonly indirectDispatch: number;
    readonly total: number;
}
{
    const w = Math.max(0, Math.floor(input.width));
    const h = Math.max(0, Math.floor(input.height));
    const msaaColor = input.msaa4 ? w * h * 8 * 4 : 0;
    const msaaDepth = input.msaa4 ? w * h * 4 * 4 : 0;
    const face = Math.max(1, Math.floor(input.environmentCubeFaceSize ?? 32));
    const environmentCube = input.environmentCubeEnabled ? face * face * 6 * 4 : 0;
    const indirectDispatch = Math.max(0, Math.floor(input.indirectDispatchBytes));

    return {
        msaaColor,
        msaaDepth,
        environmentCube,
        indirectDispatch,
        total: msaaColor + msaaDepth + environmentCube + indirectDispatch,
    };
}

/** #1061 Phase B 新增显存分项（纯函数；与 runtime `qualityBytes` 对应） */
export function computePhaseBMemoryBytes(input: {
    readonly pbr: boolean;
    readonly shadows: boolean;
    readonly postProcess: boolean;
    readonly triangleCulling: boolean;
    readonly width: number;
    readonly height: number;
    readonly shadowMapSize?: number;
    readonly visibleTrisBytes: number;
    readonly triStatsBytes: number;
    readonly triArgsBytes: number;
}): { readonly shadowMap: number; readonly hdrTarget: number; readonly triCullBuffers: number; readonly total: number }
{
    const shadowMap = input.pbr && input.shadows ? (input.shadowMapSize ?? 1024) * (input.shadowMapSize ?? 1024) * 4 : 0;
    const hdrTarget = input.pbr && input.postProcess && input.width > 0 && input.height > 0 ? input.width * input.height * 8 : 0;
    const triCullBuffers = input.pbr && input.triangleCulling
        ? input.visibleTrisBytes + input.triStatsBytes + input.triArgsBytes
        : 0;

    return { shadowMap, hdrTarget, triCullBuffers, total: shadowMap + hdrTarget + triCullBuffers };
}
