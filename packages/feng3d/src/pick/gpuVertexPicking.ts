import {
    Box3Like,
    Line3Like,
    mat4TransformPoint3,
    Matrix4x4Like,
    vec3Add,
    vec3Copy,
    vec3Distance,
    vec3Dot,
    vec3Length,
    vec3ScaleNumber,
    vec3Sub,
    Vector3Like,
} from '@feng3d/math';

/**
 * GPU 顶点处理对象的拾取**纯几何层**（issue #59 阶段 1）。
 *
 * 这里的函数只做纯数学：CPU 蒙皮变换、包围体求交、粒子中心选择。它们不知道
 * `Object3D` / `Geometry` / 响应式系统，因此可以脱离 GPU 与场景单独测试
 * （见 `GpuVertexPick.spec.ts`），也供 `@feng3d/particlesystem` 复用粒子判据。
 *
 * 精度边界与方案比较见 [docs/GPU_VERTEX_PICKING.md](../../../../docs/GPU_VERTEX_PICKING.md)。
 */

/**
 * 拾取候选点：世界空间中心 + 拾取半径。
 *
 * 粒子系统把每个活跃粒子投影成这种近似体（中心 = 粒子 center，半径 = 半尺寸），
 * 由 {@link pickPointsByRay} 统一判定。
 */
export interface GpuVertexPickPoint
{
    /** 世界空间中心 */
    readonly center: Vector3Like;

    /** 拾取半径（世界单位；`0` 表示只接受中心正好落在射线上的点） */
    readonly radius: number;
}

/**
 * 一次拾取的几何结果（纯几何层或 provider 都会产出这种形状）。
 */
export interface GpuVertexPickHit
{
    /** 是否命中 */
    readonly hit: boolean;

    /** 沿射线方向的世界空间距离；未命中为 `Infinity` */
    readonly distance: number;

    /** 世界空间命中点；未命中为 `null` */
    readonly point: Vector3Like | null;
}

/**
 * 多点拾取结果：额外给出被选中的点下标（`-1` 表示未命中）。
 */
export interface GpuVertexPickPointHit extends GpuVertexPickHit
{
    /** 被选中的点下标；未命中为 `-1` */
    readonly index: number;
}

/**
 * 粒子拾取策略。
 *
 * - `bounds`：把所有粒子的中心 + 半径并成一个世界包围盒，与射线求交。
 *   快（`O(n)` 只算包围盒），但一个粒子都没有的方向也可能因包围盒被算作命中——
 *   精度最低，适合「只要知道点没点到大致的粒子团」的场景。
 * - `nearest-center`（默认）：逐粒子把中心投影到射线上，取**离射线起点最近**且
 *   中心到射线距离 ≤ 该粒子半径的那个中心。结果是「最近粒子的中心」，
 *   不是公告牌四边形的真实表面——见文档的精度限制。
 */
export type GpuVertexPickPointStrategy = 'bounds' | 'nearest-center';

/** 浮点容差：中心到射线距离与半径比较时吸收尾差 */
const POINT_HIT_EPSILON = 1e-6;

/**
 * 单位矩阵常量（CPU 蒙皮在骨骼下标越界时按着色器的零填充语义兜底）。
 *
 * 纯字面量，不是模块级 `new`（R2），也不依赖任何响应式对象。
 */
const IDENTITY_MATRIX: Matrix4x4Like = {
    elements: [
        1, 0, 0, 0,
        0, 1, 0, 0,
        0, 0, 1, 0,
        0, 0, 0, 1,
    ],
};

/** 未命中结果 */
function miss(): GpuVertexPickHit
{
    return { hit: false, distance: Infinity, point: null };
}

/**
 * 顶点属性形状（纯数据；`VertexAttribute` 与普通字面量都满足）。
 *
 * `offset` / `arrayStride` 是 **WebGPU 的字节单位**——多个属性共享同一个交错缓冲时，
 * 它们指向同一份 `data`，靠这两个字段区分。
 */
export interface GpuVertexPickAttribute
{
    /** 顶点数据（共享/交错时为整块缓冲） */
    readonly data: ArrayLike<number>;

    /** 在缓冲中的字节偏移（默认 0） */
    readonly offset?: number;

    /** 顶点步长（字节；默认 `componentCount * 4`） */
    readonly arrayStride?: number;
}

/**
 * 把（可能交错的）顶点属性抽成**每顶点连续分量**的数组。
 *
 * 蒙皮属性在本仓的 `CustomGeometry` 里是交错进同一个缓冲的
 * （`a_skinIndices` / `a_skinWeights` / `a_skinIndices1` / `a_skinWeights1` 共享 data，
 * 靠字节 offset 0/16/32/48 与 stride 64 区分）。CPU 侧要逐顶点读，必须先按
 * offset / stride 解交错；直接把整块 data 当成紧凑数组读会读到「别的属性」。
 *
 * @param attribute 顶点属性；`null` / `undefined` 返回 `undefined`
 * @param componentCount 每个顶点的分量数（蒙皮属性为 4）
 * @param vertexCount 顶点数
 * @returns 每顶点 `componentCount` 个分量的连续数组；属性缺失时为 `undefined`
 */
export function readVertexAttribute(
    attribute: GpuVertexPickAttribute | null | undefined,
    componentCount: number,
    vertexCount: number,
): Float32Array | undefined
{
    if (!attribute) return undefined;

    const offsetFloats = Math.floor((attribute.offset ?? 0) / 4);
    const strideFloats = Math.max(
        componentCount,
        Math.floor((attribute.arrayStride ?? componentCount * 4) / 4),
    );
    const out = new Float32Array(vertexCount * componentCount);

    for (let vertex = 0; vertex < vertexCount; vertex++)
    {
        const sourceBase = vertex * strideFloats + offsetFloats;
        const targetBase = vertex * componentCount;

        for (let i = 0; i < componentCount; i++)
        {
            out[targetBase + i] = attribute.data[sourceBase + i] ?? 0;
        }
    }

    return out;
}

/**
 * 对每个顶点做 CPU 蒙皮变换（与 WGSL `skinPosition` 同语义）。
 *
 * 着色器公式：`Σ (矩阵[骨骼下标] × position × 权重)`，两组骨骼（每顶点的
 * 前 4 根 + 后 4 根）累加后直接返回加权和（**不做归一化**，权重之和不为 1 时
 * 结果会按比例缩放——与 WGSL 侧逐字一致）。权重和为 0 时原样返回 position。
 *
 * 缺失的属性组按 0 权重跳过；骨骼下标越界时使用单位矩阵（WGSL 里骨骼矩阵会
 * 被补齐到固定槽位，越界槽位是单位矩阵，因此两边行为一致）。
 *
 * @param positions 绑定姿态顶点坐标（每顶点 3 个分量，扁平数组）
 * @param skinIndices 第一组骨骼下标（每顶点 4 个分量）
 * @param skinWeights 第一组骨骼权重（每顶点 4 个分量）
 * @param skinIndices1 第二组骨骼下标（每顶点 4 个分量）
 * @param skinWeights1 第二组骨骼权重（每顶点 4 个分量）
 * @param matrices 骨骼蒙皮矩阵（`SkeletonLogic.globalMatrices`）
 * @returns 蒙皮后的顶点坐标（新数组；顶点数与 `positions` 一致）
 */
export function cpuSkinPositions(
    positions: ArrayLike<number>,
    skinIndices: ArrayLike<number> | null | undefined,
    skinWeights: ArrayLike<number> | null | undefined,
    skinIndices1: ArrayLike<number> | null | undefined,
    skinWeights1: ArrayLike<number> | null | undefined,
    matrices: readonly Matrix4x4Like[],
): Float32Array
{
    const vertexCount = Math.floor(positions.length / 3);
    const out = new Float32Array(vertexCount * 3);
    const groups: [ArrayLike<number> | null | undefined, ArrayLike<number> | null | undefined][] = [
        [skinIndices, skinWeights],
        [skinIndices1, skinWeights1],
    ];
    const hasAnySkin = !!(skinIndices || skinWeights || skinIndices1 || skinWeights1);

    if (!hasAnySkin)
    {
        for (let i = 0; i < out.length; i++) out[i] = positions[i] ?? 0;

        return out;
    }

    const source = { x: 0, y: 0, z: 0 };
    const transformed = { x: 0, y: 0, z: 0 };

    for (let vertex = 0; vertex < vertexCount; vertex++)
    {
        const base = vertex * 3;

        source.x = positions[base] ?? 0;
        source.y = positions[base + 1] ?? 0;
        source.z = positions[base + 2] ?? 0;

        let weightSum = 0;
        let x = 0;
        let y = 0;
        let z = 0;

        for (let groupIndex = 0; groupIndex < groups.length; groupIndex++)
        {
            const indices = groups[groupIndex][0];
            const weights = groups[groupIndex][1];

            if (!indices || !weights) continue;

            const offset = vertex * 4;
            for (let i = 0; i < 4; i++)
            {
                const weight = weights[offset + i] ?? 0;
                if (!Number.isFinite(weight) || weight === 0) continue;

                const matrix = matrices[(indices[offset + i] ?? 0) | 0] ?? IDENTITY_MATRIX;
                mat4TransformPoint3(matrix, source, transformed);

                weightSum += weight;
                x += transformed.x * weight;
                y += transformed.y * weight;
                z += transformed.z * weight;
            }
        }

        if (weightSum === 0)
        {
            out[base] = source.x;
            out[base + 1] = source.y;
            out[base + 2] = source.z;
        }
        else
        {
            out[base] = x;
            out[base + 1] = y;
            out[base + 2] = z;
        }
    }

    return out;
}

/**
 * 射线与轴对齐包围盒求交（标准 slab 判据），返回世界空间命中点。
 *
 * 射线方向不需要归一化（内部会归一化），因此 `distance` 始终是**世界距离**。
 * 起点在盒内时 `distance` 为 0、`point` 为起点。
 *
 * 不直接用 `@feng3d/math` 的 `box3RayIntersection` 的原因：后者用「命中点严格位于
 * 其余两个 slab 内部」判据，**零厚度包围盒**（平面 / 蒙皮后压扁的网格）在恰好沿法线
 * 方向时会被判成不命中。拾取需要的是「射线是否穿过盒子」，slab 判据对退化盒同样成立。
 *
 * @param ray 世界空间射线
 * @param bounds 世界空间包围盒
 */
export function pickBoundsByRay(ray: Line3Like, bounds: Box3Like): GpuVertexPickHit
{
    const direction = normalizeDirection(ray);
    if (!direction) return miss();

    const { min, max } = bounds;
    if (min.x > max.x || min.y > max.y || min.z > max.z) return miss();

    let tMin = -Infinity;
    let tMax = Infinity;
    let outsideSlab = false;

    const updateSlab = (origin: number, dir: number, slabMin: number, slabMax: number) =>
    {
        if (dir === 0)
        {
            if (origin < slabMin || origin > slabMax) outsideSlab = true;

            return;
        }

        let t1 = (slabMin - origin) / dir;
        let t2 = (slabMax - origin) / dir;

        if (t1 > t2)
        {
            const swap = t1;
            t1 = t2;
            t2 = swap;
        }

        if (t1 > tMin) tMin = t1;
        if (t2 < tMax) tMax = t2;
    };

    updateSlab(ray.origin.x, direction.x, min.x, max.x);
    updateSlab(ray.origin.y, direction.y, min.y, max.y);
    updateSlab(ray.origin.z, direction.z, min.z, max.z);

    if (outsideSlab || tMin > tMax || tMax < 0) return miss();

    const distance = tMin > 0 ? tMin : 0;

    return {
        hit: true,
        distance,
        point: vec3Add(ray.origin, vec3ScaleNumber(direction, distance)),
    };
}

/**
 * 对一组「中心 + 半径」候选点做射线拾取。
 *
 * `bounds` 策略把所有候选并成一个包围盒求交（`index` 恒为 `-1`）；
 * `nearest-center` 策略选择沿射线**最先到达**、且中心到射线距离不超过半径的点，
 * 命中点是该粒子的中心（不是公告牌表面）。
 *
 * @param ray 世界空间射线
 * @param points 候选点（空数组直接未命中）
 * @param strategy 策略，默认 `nearest-center`
 */
export function pickPointsByRay(
    ray: Line3Like,
    points: readonly GpuVertexPickPoint[],
    strategy: GpuVertexPickPointStrategy = 'nearest-center',
): GpuVertexPickPointHit
{
    if (points.length === 0)
    {
        return { ...miss(), index: -1 };
    }

    if (strategy === 'bounds')
    {
        const bounds = pointsWorldBounds(points);
        if (!bounds) return { ...miss(), index: -1 };

        const hit = pickBoundsByRay(ray, bounds);

        return { ...hit, index: -1 };
    }

    const direction = normalizeDirection(ray);
    if (!direction) return { ...miss(), index: -1 };

    let nearestIndex = -1;
    let nearestDistance = Infinity;

    for (let i = 0; i < points.length; i++)
    {
        const point = points[i];
        const toCenter = vec3Sub(point.center, ray.origin);
        const distance = vec3Dot(toCenter, direction);

        // 射线是单向的：中心在起点背后（含起点平面上的点）不算命中
        if (!(distance >= 0)) continue;

        const closest = vec3Add(ray.origin, vec3ScaleNumber(direction, distance));
        const radius = point.radius > 0 ? point.radius : 0;

        if (vec3Distance(closest, point.center) > radius + POINT_HIT_EPSILON) continue;

        if (distance < nearestDistance)
        {
            nearestDistance = distance;
            nearestIndex = i;
        }
    }

    if (nearestIndex < 0) return { ...miss(), index: -1 };

    return {
        hit: true,
        distance: nearestDistance,
        point: vec3Copy(points[nearestIndex].center),
        index: nearestIndex,
    };
}

/**
 * 把候选点（中心 ± 半径）并成世界包围盒。
 *
 * 中心或半径含非有限值时跳过该点；一个有效点都没有时返回 `null`。
 */
function pointsWorldBounds(points: readonly GpuVertexPickPoint[]): Box3Like | null
{
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;

    for (const point of points)
    {
        const { center } = point;
        const radius = point.radius > 0 ? point.radius : 0;

        if (!Number.isFinite(center.x) || !Number.isFinite(center.y) || !Number.isFinite(center.z)) continue;
        if (!Number.isFinite(radius)) continue;

        if (center.x - radius < minX) minX = center.x - radius;
        if (center.y - radius < minY) minY = center.y - radius;
        if (center.z - radius < minZ) minZ = center.z - radius;
        if (center.x + radius > maxX) maxX = center.x + radius;
        if (center.y + radius > maxY) maxY = center.y + radius;
        if (center.z + radius > maxZ) maxZ = center.z + radius;
    }

    if (minX > maxX) return null;

    return { min: { x: minX, y: minY, z: minZ }, max: { x: maxX, y: maxY, z: maxZ } };
}

/**
 * 归一化射线方向；零长度方向返回 `null`（退化为「没有方向」，无法拾取）。
 */
function normalizeDirection(ray: Line3Like): Vector3Like | null
{
    const length = vec3Length(ray.direction);
    if (!Number.isFinite(length) || length === 0) return null;

    return vec3ScaleNumber(ray.direction, 1 / length);
}
