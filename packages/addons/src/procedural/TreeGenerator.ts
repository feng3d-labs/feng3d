/**
 * 程序化树生成器（issue #130 阶段 1）。
 *
 * 纯函数模块：不依赖响应式运行时、不依赖 GPU、不读写全局状态。
 * 参考 https://github.com/dgreenheck/ez-tree 的参数化思路（树干 → 递归分支 →
 * 叶簇），实现为 feng3d 仓内的独立算法，不搬运上游代码。
 *
 * 输出分两层：
 * - 骨架：每个分支的起点 / 终点 / 起止半径 / 层级，供后续 LOD、风摆或自研网格化使用；
 * - 网格：把骨架按“沿弯曲中心线的锥台”烘焙成一份可渲染几何（woodMesh）；
 *   叶簇位置另行输出（leafClusters），并额外烘焙成低面数的八面体簇（leafMesh）。
 *
 * 复杂度：设分支总数为 B、每个分支的纵向分段为 S、径向分段为 R，
 * 木头网格顶点数为 B × (S + 1) × (R + 1)，三角形数为 B × S × R × 2；
 * 叶簇数为 L，叶子网格顶点数为 L × leavesPerCluster × 6。时间与内存均为 O(顶点数)。
 *
 * 确定性：同一 seed + 同一参数在任意调用中输出逐位一致（PRNG 为 mulberry32，
 * 所有随机采样都走同一个实例，采样顺序固定）；不同 seed 会改变分支方向 / 叶簇位置。
 */

/** 生成器使用的三维点（纯数据，不依赖 @feng3d/math）。 */
export interface TreeVector3
{
    readonly x: number;
    readonly y: number;
    readonly z: number;
}

/**
 * 树生成参数（全部可选，缺省值见 {@link DEFAULT_TREE_PARAMS}）。
 *
 * 参数会先经过 {@link resolveTreeParams} 归一化（夹取到安全范围并取整），
 * 因此非法值不会抛出异常，只会退化为边界值。
 */
export interface TreeGeneratorParams
{
    /** 随机种子（uint32；同一 seed 输出完全一致，不同 seed 改变分支方向与叶簇） */
    readonly seed?: number;
    /** 树干高度 */
    readonly height?: number;
    /** 树干底部半径（0 表示不生成木头网格，仅保留骨架） */
    readonly trunkRadius?: number;
    /** 分支层数（0 = 只有树干，1 = 树干 + 一层分支） */
    readonly branchLevels?: number;
    /** 每个分支在下一层生成的分支数 */
    readonly branchesPerLevel?: number;
    /** 子分支相对父分支的偏转角（弧度） */
    readonly branchAngle?: number;
    /** 偏转角抖动幅度（弧度，均匀分布） */
    readonly branchAngleJitter?: number;
    /** 相邻子分支绕父轴的方位角步长（弧度；默认黄金角） */
    readonly branchTwist?: number;
    /** 方位角抖动幅度（弧度，均匀分布） */
    readonly branchTwistJitter?: number;
    /** 子分支长度相对父分支的比例 */
    readonly branchLengthRatio?: number;
    /** 子分支长度抖动比例（均匀分布） */
    readonly branchLengthJitter?: number;
    /** 子分支起始半径相对父分支对应位置半径的比例 */
    readonly branchRadiusRatio?: number;
    /** 子分支在父分支上的出生位置（0 = 根部，1 = 末端） */
    readonly branchStart?: number;
    /** 子分支方向的向上偏置（0 = 纯偏转角，越大越向上收拢） */
    readonly upwardBias?: number;
    /** 弯曲强度（相对分支长度，0 = 直线） */
    readonly bend?: number;
    /** 树干末端半径相对底部半径的比例 */
    readonly trunkTaper?: number;
    /** 分支末端半径相对起始半径的比例 */
    readonly branchTaper?: number;
    /** 圆柱截面的径向分段数（顶点数为该值 + 1，保证 UV 不跨缝） */
    readonly radialSegments?: number;
    /** 每个分支沿中心线的纵向分段数 */
    readonly lengthSegments?: number;
    /** 叶簇密度（0 = 无叶，1 = 每个末梢都长叶簇） */
    readonly leafDensity?: number;
    /** 叶簇基础尺寸 */
    readonly leafSize?: number;
    /** 每个叶簇包含的八面体叶片数（0 = 只输出叶簇位置，不烘焙叶子网格） */
    readonly leavesPerCluster?: number;
}

/** 归一化后的完整参数（所有字段必填）。 */
export interface ResolvedTreeGeneratorParams
{
    readonly seed: number;
    readonly height: number;
    readonly trunkRadius: number;
    readonly branchLevels: number;
    readonly branchesPerLevel: number;
    readonly branchAngle: number;
    readonly branchAngleJitter: number;
    readonly branchTwist: number;
    readonly branchTwistJitter: number;
    readonly branchLengthRatio: number;
    readonly branchLengthJitter: number;
    readonly branchRadiusRatio: number;
    readonly branchStart: number;
    readonly upwardBias: number;
    readonly bend: number;
    readonly trunkTaper: number;
    readonly branchTaper: number;
    readonly radialSegments: number;
    readonly lengthSegments: number;
    readonly leafDensity: number;
    readonly leafSize: number;
    readonly leavesPerCluster: number;
}

/** 默认参数（黄金角 ≈ 2.399963 弧度，让同层分支均匀错开）。 */
export const DEFAULT_TREE_PARAMS: ResolvedTreeGeneratorParams = {
    seed: 1,
    height: 12,
    trunkRadius: 0.45,
    branchLevels: 3,
    branchesPerLevel: 3,
    branchAngle: 0.55,
    branchAngleJitter: 0.12,
    branchTwist: 2.399963229728653,
    branchTwistJitter: 0.18,
    branchLengthRatio: 0.72,
    branchLengthJitter: 0.12,
    branchRadiusRatio: 0.65,
    branchStart: 1,
    upwardBias: 0.25,
    bend: 0.16,
    trunkTaper: 0.62,
    branchTaper: 0.72,
    radialSegments: 6,
    lengthSegments: 3,
    leafDensity: 1,
    leafSize: 0.55,
    leavesPerCluster: 3,
};

/** 骨架分支（纯数据）。 */
export interface TreeSegment
{
    readonly start: TreeVector3;
    readonly end: TreeVector3;
    readonly startRadius: number;
    readonly endRadius: number;
    readonly level: number;
}

/** 叶簇位置（阶段 2 的 billboard / 球簇可以直接消费这些点）。 */
export interface LeafCluster
{
    readonly position: TreeVector3;
    readonly size: number;
    /** 叶簇所在分支的层级（末梢层级恒等于 branchLevels） */
    readonly level: number;
}

/** 一份烘焙好的三角网格（顶点属性均为扁平数组）。 */
export interface TreeMeshData
{
    readonly positions: Float32Array;
    readonly normals: Float32Array;
    readonly uvs: Float32Array;
    readonly indices: Uint32Array;
}

/** 生成统计。 */
export interface TreeStats
{
    /** 骨架分支数（含树干） */
    readonly branchCount: number;
    /** 木头网格顶点数 */
    readonly vertexCount: number;
    /** 木头网格三角形数 */
    readonly triangleCount: number;
    /** 叶簇数 */
    readonly leafClusterCount: number;
    /** 叶子网格顶点数 */
    readonly leafVertexCount: number;
    /** 叶子网格三角形数 */
    readonly leafTriangleCount: number;
}

/** 生成结果。 */
export interface TreeData
{
    readonly params: ResolvedTreeGeneratorParams;
    readonly segments: readonly TreeSegment[];
    readonly leafClusters: readonly LeafCluster[];
    readonly woodMesh: TreeMeshData;
    readonly leafMesh: TreeMeshData;
    readonly stats: TreeStats;
}

/** 内部：带弯曲控制点的分支中心线（二次贝塞尔）。 */
interface BranchCurve
{
    readonly start: TreeVector3;
    readonly end: TreeVector3;
    readonly control: TreeVector3;
    readonly startRadius: number;
    readonly endRadius: number;
    readonly length: number;
    readonly level: number;
}

const UP: TreeVector3 = { x: 0, y: 1, z: 0 };
const RIGHT: TreeVector3 = { x: 1, y: 0, z: 0 };

/** 夹取数值到 [min, max]；非有限值退回 fallback。 */
function clampNumber(value: number | undefined, fallback: number, min: number, max: number): number
{
    if (value === undefined || !Number.isFinite(value)) return fallback;

    return Math.min(max, Math.max(min, value));
}

/** 夹取并取整到 [min, max]。 */
function clampInteger(value: number | undefined, fallback: number, min: number, max: number): number
{
    const clamped = clampNumber(value, fallback, min, max);

    return Math.round(clamped);
}

/**
 * 归一化参数：字段缺省取默认值，数值夹取到安全范围。
 *
 * @param params 用户参数
 * @returns 完整参数
 */
export function resolveTreeParams(params: Partial<TreeGeneratorParams> = {}): ResolvedTreeGeneratorParams
{
    return {
        seed: (params.seed === undefined || !Number.isFinite(params.seed) ? DEFAULT_TREE_PARAMS.seed : Math.floor(params.seed)) >>> 0,
        height: clampNumber(params.height, DEFAULT_TREE_PARAMS.height, 0, 1e4),
        trunkRadius: clampNumber(params.trunkRadius, DEFAULT_TREE_PARAMS.trunkRadius, 0, 1e4),
        branchLevels: clampInteger(params.branchLevels, DEFAULT_TREE_PARAMS.branchLevels, 0, 12),
        branchesPerLevel: clampInteger(params.branchesPerLevel, DEFAULT_TREE_PARAMS.branchesPerLevel, 0, 12),
        branchAngle: clampNumber(params.branchAngle, DEFAULT_TREE_PARAMS.branchAngle, 0, Math.PI / 2),
        branchAngleJitter: clampNumber(params.branchAngleJitter, DEFAULT_TREE_PARAMS.branchAngleJitter, 0, Math.PI),
        branchTwist: clampNumber(params.branchTwist, DEFAULT_TREE_PARAMS.branchTwist, -Math.PI, Math.PI),
        branchTwistJitter: clampNumber(params.branchTwistJitter, DEFAULT_TREE_PARAMS.branchTwistJitter, 0, Math.PI),
        branchLengthRatio: clampNumber(params.branchLengthRatio, DEFAULT_TREE_PARAMS.branchLengthRatio, 0, 4),
        branchLengthJitter: clampNumber(params.branchLengthJitter, DEFAULT_TREE_PARAMS.branchLengthJitter, 0, 1),
        branchRadiusRatio: clampNumber(params.branchRadiusRatio, DEFAULT_TREE_PARAMS.branchRadiusRatio, 0, 4),
        branchStart: clampNumber(params.branchStart, DEFAULT_TREE_PARAMS.branchStart, 0, 1),
        upwardBias: clampNumber(params.upwardBias, DEFAULT_TREE_PARAMS.upwardBias, 0, 10),
        bend: clampNumber(params.bend, DEFAULT_TREE_PARAMS.bend, 0, 2),
        trunkTaper: clampNumber(params.trunkTaper, DEFAULT_TREE_PARAMS.trunkTaper, 0, 2),
        branchTaper: clampNumber(params.branchTaper, DEFAULT_TREE_PARAMS.branchTaper, 0, 2),
        radialSegments: clampInteger(params.radialSegments, DEFAULT_TREE_PARAMS.radialSegments, 3, 64),
        lengthSegments: clampInteger(params.lengthSegments, DEFAULT_TREE_PARAMS.lengthSegments, 1, 32),
        leafDensity: clampNumber(params.leafDensity, DEFAULT_TREE_PARAMS.leafDensity, 0, 1),
        leafSize: clampNumber(params.leafSize, DEFAULT_TREE_PARAMS.leafSize, 0, 1e4),
        leavesPerCluster: clampInteger(params.leavesPerCluster, DEFAULT_TREE_PARAMS.leavesPerCluster, 0, 16),
    };
}

/**
 * 分支总数安全上限。
 *
 * `branchesPerLevel^branchLevels` 会指数增长（12^12 ≈ 8.9e12），没有上限时一次
 * 误用参数就会耗尽内存。达到上限后只停止生成新分支，已生成部分仍然自洽。
 */
export const MAX_TREE_BRANCHES = 10000;

/** mulberry32：小而稳定的 32 位 PRNG（同 seed 序列完全确定）。 */
function createRandom(seed: number): () => number
{
    let state = seed >>> 0;

    return () =>
    {
        state = (state + 0x6D2B79F5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);

        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function vecAdd(a: TreeVector3, b: TreeVector3): TreeVector3
{
    return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z };
}

function vecScale(a: TreeVector3, s: number): TreeVector3
{
    return { x: a.x * s, y: a.y * s, z: a.z * s };
}

function vecDot(a: TreeVector3, b: TreeVector3): number
{
    return a.x * b.x + a.y * b.y + a.z * b.z;
}

function vecCross(a: TreeVector3, b: TreeVector3): TreeVector3
{
    return {
        x: a.y * b.z - a.z * b.y,
        y: a.z * b.x - a.x * b.z,
        z: a.x * b.y - a.y * b.x,
    };
}

/** 归一化；零向量退化为 (0, 1, 0)，保证后续三角计算不产生 NaN。 */
function vecNormalize(a: TreeVector3): TreeVector3
{
    const length = Math.sqrt(vecDot(a, a));
    if (length <= 1e-12) return UP;

    return vecScale(a, 1 / length);
}

function lerp(a: number, b: number, t: number): number
{
    return a + (b - a) * t;
}

/** 构造与 tangent 正交的右手基底 (u, v)。 */
function perpendicularFrame(tangent: TreeVector3): { u: TreeVector3; v: TreeVector3 }
{
    const helper = Math.abs(tangent.y) < 0.99 ? UP : RIGHT;
    const u = vecNormalize(vecCross(helper, tangent));
    const v = vecCross(tangent, u);

    return { u, v };
}

/** 绕 axis（单位向量）旋转 v（罗德里格斯公式）。 */
function rotateAroundAxis(v: TreeVector3, axis: TreeVector3, angle: number): TreeVector3
{
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const cross = vecCross(axis, v);
    const axisDot = vecDot(axis, v);

    return vecNormalize({
        x: v.x * cos + cross.x * sin + axis.x * axisDot * (1 - cos),
        y: v.y * cos + cross.y * sin + axis.y * axisDot * (1 - cos),
        z: v.z * cos + cross.z * sin + axis.z * axisDot * (1 - cos),
    });
}

/** 在垂直于 axis 的平面内随机取一个单位方向。 */
function randomPerpendicular(axis: TreeVector3, random: () => number): TreeVector3
{
    const { u, v } = perpendicularFrame(axis);
    const azimuth = random() * Math.PI * 2;

    return vecNormalize(vecAdd(vecScale(u, Math.cos(azimuth)), vecScale(v, Math.sin(azimuth))));
}

/** 随机单位向量（叶簇抖动）。 */
function randomDirection(random: () => number): TreeVector3
{
    const y = random() * 2 - 1;
    const azimuth = random() * Math.PI * 2;
    const radius = Math.sqrt(Math.max(0, 1 - y * y));

    return { x: radius * Math.cos(azimuth), y, z: radius * Math.sin(azimuth) };
}

/** 二次贝塞尔中心线上的点。 */
function curvePoint(curve: BranchCurve, t: number): TreeVector3
{
    const oneMinus = 1 - t;

    return {
        x: oneMinus * oneMinus * curve.start.x + 2 * oneMinus * t * curve.control.x + t * t * curve.end.x,
        y: oneMinus * oneMinus * curve.start.y + 2 * oneMinus * t * curve.control.y + t * t * curve.end.y,
        z: oneMinus * oneMinus * curve.start.z + 2 * oneMinus * t * curve.control.z + t * t * curve.end.z,
    };
}

/** 二次贝塞尔中心线在 t 处的单位切线。 */
function curveTangent(curve: BranchCurve, t: number): TreeVector3
{
    const oneMinus = 1 - t;
    const tangent = vecAdd(
        vecScale(vecAdd(curve.control, vecScale(curve.start, -1)), 2 * oneMinus),
        vecScale(vecAdd(curve.end, vecScale(curve.control, -1)), 2 * t),
    );

    return vecNormalize(tangent);
}

/** 由起止点、长度与弯曲方向构造一条弯曲分支。 */
function createCurve(start: TreeVector3, direction: TreeVector3, length: number, bend: number, random: () => number): BranchCurve
{
    const end = vecAdd(start, vecScale(direction, length));
    const middle = vecScale(vecAdd(start, end), 0.5);
    const bendDirection = randomPerpendicular(direction, random);
    const control = vecAdd(middle, vecScale(bendDirection, bend * length));

    return { start, end, control, startRadius: 0, endRadius: 0, length, level: 0 };
}

/** 递归（此处用队列迭代）生成骨架。 */
function buildBranches(params: ResolvedTreeGeneratorParams, random: () => number): BranchCurve[]
{
    const trunkStart: TreeVector3 = { x: 0, y: 0, z: 0 };
    const trunk = createCurve(trunkStart, UP, params.height, params.bend, random);
    const trunkWithRadius: BranchCurve = {
        ...trunk,
        startRadius: params.trunkRadius,
        endRadius: params.trunkRadius * params.trunkTaper,
        level: 0,
    };
    const branches: BranchCurve[] = [trunkWithRadius];
    const queue: BranchCurve[] = [trunkWithRadius];
    let readIndex = 0;

    while (readIndex < queue.length)
    {
        const parent = queue[readIndex++];
        if (parent.level >= params.branchLevels) continue;

        const t = params.branchStart;
        const start = curvePoint(parent, t);
        const tangent = curveTangent(parent, t);
        const { u, v } = perpendicularFrame(tangent);
        const parentRadius = lerp(parent.startRadius, parent.endRadius, t);

        for (let i = 0; i < params.branchesPerLevel; i++)
        {
            if (branches.length >= MAX_TREE_BRANCHES) break;
            const azimuth = params.branchTwist * i + (random() * 2 - 1) * params.branchTwistJitter;
            const axis = vecNormalize(vecAdd(vecScale(u, Math.cos(azimuth)), vecScale(v, Math.sin(azimuth))));
            const angle = Math.min(
                Math.PI / 2,
                Math.max(0, params.branchAngle + (random() * 2 - 1) * params.branchAngleJitter),
            );
            const bentDirection = rotateAroundAxis(tangent, axis, angle);
            const direction = vecNormalize(vecAdd(bentDirection, vecScale(UP, params.upwardBias)));
            const length = parent.length * params.branchLengthRatio * (1 + (random() * 2 - 1) * params.branchLengthJitter);
            const child = createCurve(start, direction, Math.max(0, length), params.bend, random);
            const childRadius = parentRadius * params.branchRadiusRatio;
            const childWithRadius: BranchCurve = {
                ...child,
                startRadius: childRadius,
                endRadius: childRadius * params.branchTaper,
                level: parent.level + 1,
            };

            branches.push(childWithRadius);
            queue.push(childWithRadius);
        }
    }

    return branches;
}

/** 生成叶簇：末梢分支按 leafDensity 概率保留一个叶簇。 */
function buildLeafClusters(branches: readonly BranchCurve[], params: ResolvedTreeGeneratorParams, random: () => number): LeafCluster[]
{
    const clusters: LeafCluster[] = [];
    if (params.leafDensity <= 0) return clusters;

    for (const branch of branches)
    {
        if (branch.level !== params.branchLevels) continue;
        if (random() >= params.leafDensity) continue;

        const tip = curvePoint(branch, 1);
        const jitter = vecScale(randomDirection(random), params.leafSize * 0.35);
        const size = params.leafSize * (0.75 + random() * 0.5);

        clusters.push({ position: vecAdd(tip, jitter), size, level: branch.level });
    }

    return clusters;
}

/** 把骨架烘焙成锥台网格（每条分支沿弯曲中心线排布圆环）。 */
function buildWoodMesh(branches: readonly BranchCurve[], params: ResolvedTreeGeneratorParams): TreeMeshData
{
    const positions: number[] = [];
    const normals: number[] = [];
    const uvs: number[] = [];
    const indices: number[] = [];
    const radialSegments = params.radialSegments;
    const ringVertexCount = radialSegments + 1;

    for (const branch of branches)
    {
        // 半径为 0 的分支不产生网格（边界：trunkRadius = 0 时木头网格为空）
        if (branch.startRadius <= 0 && branch.endRadius <= 0) continue;

        const baseVertex = positions.length / 3;

        for (let i = 0; i <= params.lengthSegments; i++)
        {
            const t = i / params.lengthSegments;
            const center = curvePoint(branch, t);
            const tangent = curveTangent(branch, t);
            const { u, v } = perpendicularFrame(tangent);
            const radius = lerp(branch.startRadius, branch.endRadius, t);

            for (let j = 0; j <= radialSegments; j++)
            {
                const azimuth = j / radialSegments * Math.PI * 2;
                const nx = Math.cos(azimuth) * u.x + Math.sin(azimuth) * v.x;
                const ny = Math.cos(azimuth) * u.y + Math.sin(azimuth) * v.y;
                const nz = Math.cos(azimuth) * u.z + Math.sin(azimuth) * v.z;

                positions.push(center.x + nx * radius, center.y + ny * radius, center.z + nz * radius);
                normals.push(nx, ny, nz);
                uvs.push(t, j / radialSegments);
            }
        }

        for (let i = 0; i < params.lengthSegments; i++)
        {
            for (let j = 0; j < radialSegments; j++)
            {
                const a = baseVertex + i * ringVertexCount + j;
                const b = a + 1;
                const c = a + ringVertexCount;
                const d = c + 1;

                indices.push(a, b, c, b, d, c);
            }
        }
    }

    return {
        positions: new Float32Array(positions),
        normals: new Float32Array(normals),
        uvs: new Float32Array(uvs),
        indices: new Uint32Array(indices),
    };
}

/** 八面体的 6 个顶点与 8 个外向三角形（阶段 1 的“球簇”占位）。 */
const OCTAHEDRON_VERTICES: readonly TreeVector3[] = [
    { x: 0, y: 1, z: 0 },
    { x: 0, y: -1, z: 0 },
    { x: 1, y: 0, z: 0 },
    { x: -1, y: 0, z: 0 },
    { x: 0, y: 0, z: 1 },
    { x: 0, y: 0, z: -1 },
];

const OCTAHEDRON_FACES: readonly (readonly [number, number, number])[] = [
    [0, 4, 2], [0, 2, 5], [0, 5, 3], [0, 3, 4],
    [1, 2, 4], [1, 5, 2], [1, 3, 5], [1, 4, 3],
];

/** 把叶簇烘焙成低面数八面体网格。 */
function buildLeafMesh(clusters: readonly LeafCluster[], params: ResolvedTreeGeneratorParams, random: () => number): TreeMeshData
{
    const positions: number[] = [];
    const normals: number[] = [];
    const uvs: number[] = [];
    const indices: number[] = [];

    for (const cluster of clusters)
    {
        for (let leaf = 0; leaf < params.leavesPerCluster; leaf++)
        {
            const jitter = vecScale(randomDirection(random), cluster.size * 0.6);
            const center = vecAdd(cluster.position, jitter);
            const scale = cluster.size * (0.6 + random() * 0.6);
            const baseVertex = positions.length / 3;

            for (const vertex of OCTAHEDRON_VERTICES)
            {
                positions.push(center.x + vertex.x * scale, center.y + vertex.y * scale, center.z + vertex.z * scale);
                normals.push(vertex.x, vertex.y, vertex.z);
                uvs.push(0, 0);
            }
            for (const face of OCTAHEDRON_FACES)
            {
                indices.push(baseVertex + face[0], baseVertex + face[1], baseVertex + face[2]);
            }
        }
    }

    return {
        positions: new Float32Array(positions),
        normals: new Float32Array(normals),
        uvs: new Float32Array(uvs),
        indices: new Uint32Array(indices),
    };
}

/**
 * 生成一棵程序化树。
 *
 * @param params 部分参数（缺省字段取 {@link DEFAULT_TREE_PARAMS}）
 * @returns 骨架、叶簇、木头 / 叶子网格与统计
 */
export function generateTree(params: Partial<TreeGeneratorParams> = {}): TreeData
{
    const resolved = resolveTreeParams(params);
    const random = createRandom(resolved.seed);
    const branches = buildBranches(resolved, random);
    const leafClusters = buildLeafClusters(branches, resolved, random);
    const woodMesh = buildWoodMesh(branches, resolved);
    const leafMesh = buildLeafMesh(leafClusters, resolved, random);
    const segments: TreeSegment[] = branches.map((branch) => ({
        start: branch.start,
        end: branch.end,
        startRadius: branch.startRadius,
        endRadius: branch.endRadius,
        level: branch.level,
    }));
    const stats: TreeStats = {
        branchCount: segments.length,
        vertexCount: woodMesh.positions.length / 3,
        triangleCount: woodMesh.indices.length / 3,
        leafClusterCount: leafClusters.length,
        leafVertexCount: leafMesh.positions.length / 3,
        leafTriangleCount: leafMesh.indices.length / 3,
    };

    return {
        params: resolved,
        segments,
        leafClusters,
        woodMesh,
        leafMesh,
        stats,
    };
}
