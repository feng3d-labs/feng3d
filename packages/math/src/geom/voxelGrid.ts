import type { Line3Like } from './line3';
import { VEC3_ZERO } from './vector3';
import type { Vector3Like } from './vector3';

/**
 * 体素网格（**密集存储**）的只读形状。
 *
 * 网格把世界空间切成 `size.x × size.y × size.z` 个轴对齐的盒子：
 * 第 `(x, y, z)` 个体素覆盖世界区间
 * `[min + (x, y, z) * cellSize, min + (x + 1, y + 1, z + 1) * cellSize]`。
 * `data` 为行优先的占用表（长度 `size.x * size.y * size.z`），非 0 表示实心。
 *
 * ## 为什么是密集表，而不是稀疏八叉树
 *
 * 这是 issue #121 预研的**最小可行数据结构**：它足够跑通 DDA 命中测试与单测，
 * 且与编辑器 `Recastnavigation` 里的 `Voxel[][][]`（导航体素）语义一致，可互相印证。
 * 稀疏八叉树 / 块状稀疏（brick）留给后续——决策与理由见
 * [docs/RESEARCH_VOXEL_PATHTRACING.md](../../../../docs/RESEARCH_VOXEL_PATHTRACING.md) §4。
 *
 * 约定：`size` 与 `cellSize` 必须为正（`size` 由 {@link voxelGridCreate} 向下取整）；
 * 空网格（任一轴为 0）合法，所有查询返回空 / `null`。
 */
export interface VoxelGridLike
{
    /** 网格最小角（世界坐标） */
    readonly min: Vector3Like;
    /** 单个体素的世界尺寸（每轴可不同，必须为正） */
    readonly cellSize: Vector3Like;
    /** 每轴上的体素数（正整数） */
    readonly size: Vector3Like;
    /** 占用表：长度 `size.x * size.y * size.z`，非 0 = 实心 */
    readonly data: Uint8Array;
}

/**
 * 射线与体素网格的命中信息（{@link voxelGridRaycast} 的返回值）。
 */
export interface VoxelRaycastHitLike
{
    /** 命中体素的 x 索引 */
    readonly x: number;
    /** 命中体素的 y 索引 */
    readonly y: number;
    /** 命中体素的 z 索引 */
    readonly z: number;
    /** 命中距离：沿**归一化后**的射线方向、以世界单位计 */
    readonly distance: number;
    /** 命中点世界坐标 */
    readonly position: Vector3Like;
    /**
     * 命中面法线（朝向射线来源），单位轴向量。
     *
     * 射线起点已经在实心体素内部时为零向量（没有「命中面」）。
     */
    readonly normal: Vector3Like;
}

/**
 * 创建体素网格（全部体素为空）。
 *
 * @param size 每轴体素数；非整数向下取整，负数按 0 处理
 * @param cellSize 单个体素的世界尺寸，默认 `(1, 1, 1)`
 * @param min 网格最小角（世界坐标），默认 `(0, 0, 0)`
 * @returns 新建的密集体素网格
 */
export function voxelGridCreate(
    size: Vector3Like,
    cellSize: Vector3Like = { x: 1, y: 1, z: 1 },
    min: Vector3Like = { x: 0, y: 0, z: 0 },
): VoxelGridLike
{
    const nx = Math.max(0, Math.floor(size.x));
    const ny = Math.max(0, Math.floor(size.y));
    const nz = Math.max(0, Math.floor(size.z));

    return {
        min: { x: min.x, y: min.y, z: min.z },
        cellSize: { x: cellSize.x, y: cellSize.y, z: cellSize.z },
        size: { x: nx, y: ny, z: nz },
        data: new Uint8Array(nx * ny * nz),
    };
}

/**
 * 把体素索引换算成 `data` 的下标。
 *
 * @param grid 体素网格
 * @param x x 索引
 * @param y y 索引
 * @param z z 索引
 * @returns `data` 下标；越界或非整数索引返回 `-1`
 */
export function voxelGridIndex(grid: VoxelGridLike, x: number, y: number, z: number): number
{
    const { x: nx, y: ny, z: nz } = grid.size;

    if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(z)) return -1;
    if (x < 0 || y < 0 || z < 0 || x >= nx || y >= ny || z >= nz) return -1;

    return (x * ny + y) * nz + z;
}

/**
 * 读取体素占用状态。
 *
 * @param grid 体素网格
 * @param x x 索引
 * @param y y 索引
 * @param z z 索引
 * @returns 越界返回 `false`
 */
export function voxelGridGetCell(grid: VoxelGridLike, x: number, y: number, z: number): boolean
{
    const index = voxelGridIndex(grid, x, y, z);

    return index >= 0 && grid.data[index] !== 0;
}

/**
 * 写入体素占用状态（就地修改 `grid.data`）。
 *
 * 与 `vec3*` 的 `out` 参数同属「由调用方持有可变存储」的形态：`grid` 本身仍按只读形状暴露。
 *
 * @param grid 体素网格
 * @param x x 索引
 * @param y y 索引
 * @param z z 索引
 * @param solid 是否实心，默认 `true`
 * @returns 是否写入成功（越界返回 `false`，不做任何修改）
 */
export function voxelGridSetCell(grid: VoxelGridLike, x: number, y: number, z: number, solid = true): boolean
{
    const index = voxelGridIndex(grid, x, y, z);

    if (index < 0) return false;

    grid.data[index] = solid ? 1 : 0;

    return true;
}

/**
 * 射线与体素网格的**首次命中**测试（Amanatides & Woo 的 DDA 光线步进）。
 *
 * 算法分两步：先用 slab 法求射线与网格包围盒的相交区间，再从入射体素开始逐格步进，
 * 每步只跨过一条网格平面，因此命中结果与「沿射线连续采样」等价，但代价是
 * `O(经过的体素数)` 而不是 `O(1/步长)`。
 *
 * ## 约定
 *
 * - `ray.direction` **不必归一化**：函数内部归一化，`distance` 与 `position` 都以世界单位返回；
 * - 方向分量为 0 是合法的（射线平行于该轴）；
 * - 起点在实心体素内部时立即命中（`distance = 0`、`normal` 为零向量）；
 * - 起点在网格包围盒表面时 `distance = 0`，`normal` 取入射面；
 * - 恰沿体素棱 / 面的射线只保证命中**棱两侧之一**，不保证命中哪一侧（与 DDA 的确定性
 *   步进顺序一致，调用方不应依赖）；
 * - 退化射线（零方向）返回 `null`。
 *
 * @param grid 体素网格
 * @param ray 射线（`Line3Like`，`Ray3` 即其类型别名）
 * @param maxDistance 最大命中距离（世界单位，归一化方向）；用于阴影 / 遮挡查询
 * @returns 首次命中信息；未命中（含空网格、越界、超出 `maxDistance`）返回 `null`
 */
export function voxelGridRaycast(
    grid: VoxelGridLike,
    ray: Line3Like,
    maxDistance = Infinity,
): VoxelRaycastHitLike | null
{
    const { x: nx, y: ny, z: nz } = grid.size;

    if (nx <= 0 || ny <= 0 || nz <= 0) return null;
    if (maxDistance < 0) return null;

    // ---- 归一化方向（distance 统一为世界单位） ----
    const dirLength = Math.sqrt(
        ray.direction.x * ray.direction.x
        + ray.direction.y * ray.direction.y
        + ray.direction.z * ray.direction.z,
    );

    if (!(dirLength > 0)) return null;

    const ox = ray.origin.x;
    const oy = ray.origin.y;
    const oz = ray.origin.z;
    const dx = ray.direction.x / dirLength;
    const dy = ray.direction.y / dirLength;
    const dz = ray.direction.z / dirLength;

    // ---- slab 法求包围盒相交区间 ----
    const gridMin = grid.min;
    const gridMax = {
        x: gridMin.x + nx * grid.cellSize.x,
        y: gridMin.y + ny * grid.cellSize.y,
        z: gridMin.z + nz * grid.cellSize.z,
    };

    let tEnter = -Infinity;
    let tExit = Infinity;
    let enterAxis = -1;

    const slab = (origin: number, direction: number, lo: number, hi: number, axis: number): boolean =>
    {
        if (direction === 0) return origin >= lo && origin < hi;

        let tNear = (lo - origin) / direction;
        let tFar = (hi - origin) / direction;

        if (tFar < tNear)
        {
            const tmp = tNear;

            tNear = tFar;
            tFar = tmp;
        }
        if (tNear > tEnter)
        {
            tEnter = tNear;
            enterAxis = axis;
        }
        if (tFar < tExit) tExit = tFar;

        return true;
    };

    if (!slab(ox, dx, gridMin.x, gridMax.x, 0)) return null;
    if (!slab(oy, dy, gridMin.y, gridMax.y, 1)) return null;
    if (!slab(oz, dz, gridMin.z, gridMax.z, 2)) return null;

    if (tEnter > tExit || tExit < 0) return null;

    const originInside = tEnter < 0;

    if (originInside) tEnter = 0;

    if (tEnter > maxDistance) return null;

    // ---- 入射体素 ----
    const cellSize = grid.cellSize;
    const clampCell = (value: number, count: number): number => Math.min(count - 1, Math.max(0, value));
    let cx = clampCell(Math.floor((ox + dx * tEnter - gridMin.x) / cellSize.x), nx);
    let cy = clampCell(Math.floor((oy + dy * tEnter - gridMin.y) / cellSize.y), ny);
    let cz = clampCell(Math.floor((oz + dz * tEnter - gridMin.z) / cellSize.z), nz);

    if (voxelGridGetCell(grid, cx, cy, cz))
    {
        return makeHit(cx, cy, cz, tEnter, originInside ? -1 : enterAxis, originInside, ox, oy, oz, dx, dy, dz);
    }

    // ---- 逐格步进 ----
    const stepX = dx > 0 ? 1 : dx < 0 ? -1 : 0;
    const stepY = dy > 0 ? 1 : dy < 0 ? -1 : 0;
    const stepZ = dz > 0 ? 1 : dz < 0 ? -1 : 0;

    let tMaxX = stepX === 0
        ? Infinity
        : (gridMin.x + (cx + (stepX > 0 ? 1 : 0)) * cellSize.x - ox) / dx;
    let tMaxY = stepY === 0
        ? Infinity
        : (gridMin.y + (cy + (stepY > 0 ? 1 : 0)) * cellSize.y - oy) / dy;
    let tMaxZ = stepZ === 0
        ? Infinity
        : (gridMin.z + (cz + (stepZ > 0 ? 1 : 0)) * cellSize.z - oz) / dz;

    const tDeltaX = stepX === 0 ? Infinity : Math.abs(cellSize.x / dx);
    const tDeltaY = stepY === 0 ? Infinity : Math.abs(cellSize.y / dy);
    const tDeltaZ = stepZ === 0 ? Infinity : Math.abs(cellSize.z / dz);

    // 从一角进入时最多跨过 nx+ny+nz 个体素；+3 只是防浮点意外导致的不收敛，不参与正确性。
    const maxSteps = nx + ny + nz + 3;

    for (let step = 0; step < maxSteps; step++)
    {
        let axis: number;
        let t: number;

        if (tMaxX <= tMaxY && tMaxX <= tMaxZ)
        {
            axis = 0;
            t = tMaxX;
            tMaxX += tDeltaX;
            cx += stepX;
            if (cx < 0 || cx >= nx) return null;
        }
        else if (tMaxY <= tMaxZ)
        {
            axis = 1;
            t = tMaxY;
            tMaxY += tDeltaY;
            cy += stepY;
            if (cy < 0 || cy >= ny) return null;
        }
        else
        {
            axis = 2;
            t = tMaxZ;
            tMaxZ += tDeltaZ;
            cz += stepZ;
            if (cz < 0 || cz >= nz) return null;
        }

        if (t > maxDistance) return null;

        if (voxelGridGetCell(grid, cx, cy, cz))
        {
            return makeHit(cx, cy, cz, t, axis, false, ox, oy, oz, dx, dy, dz);
        }
    }

    return null;
}

/**
 * 组装命中结果。
 *
 * @param x 体素 x 索引
 * @param y 体素 y 索引
 * @param z 体素 z 索引
 * @param distance 命中距离
 * @param axis 入射轴（0/1/2；-1 表示起点在体素内部）
 * @param inside 起点是否在实心体素内部
 * @param ox 射线起点 x
 * @param oy 射线起点 y
 * @param oz 射线起点 z
 * @param dx 归一化方向 x
 * @param dy 归一化方向 y
 * @param dz 归一化方向 z
 * @returns 命中信息
 */
function makeHit(
    x: number,
    y: number,
    z: number,
    distance: number,
    axis: number,
    inside: boolean,
    ox: number,
    oy: number,
    oz: number,
    dx: number,
    dy: number,
    dz: number,
): VoxelRaycastHitLike
{
    const normal = inside || axis < 0
        ? VEC3_ZERO
        : axis === 0
            ? { x: dx > 0 ? -1 : 1, y: 0, z: 0 }
            : axis === 1
                ? { x: 0, y: dy > 0 ? -1 : 1, z: 0 }
                : { x: 0, y: 0, z: dz > 0 ? -1 : 1 };

    return {
        x,
        y,
        z,
        distance,
        position: { x: ox + dx * distance, y: oy + dy * distance, z: oz + dz * distance },
        normal,
    };
}
