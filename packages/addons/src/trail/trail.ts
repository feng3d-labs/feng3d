/**
 * 拖尾纯逻辑层（R13 纯函数模块，无任何 import）。
 *
 * 本文件只做三件事，全部是「输入 → 输出」的纯计算，不依赖响应式运行时、不碰 GPU：
 * - **历史维护**：{@link createTrailHistory} 维护固定长度、带最小间距过滤的点历史；
 * - **点 → 条带几何**：{@link buildTrailGeometry} 把历史点转成带状网格（位置 / 法线 / UV / 顶点色 / 索引）；
 * - **宽度 / 颜色采样**：{@link sampleTrailWidth} / {@link sampleTrailColor} 沿长度插值。
 *
 * 时间、相机、宿主对象都由调用方（{@link TrailRenderer} 的 logic）在边界处取值后传进来，
 * 因此本文件可以在 Node 里直接单测（见 `packages/addons/test/trail.spec.ts`）。
 */

/** 拖尾历史点（世界坐标） */
export interface TrailPoint
{
    readonly x: number;
    readonly y: number;
    readonly z: number;
}

/** 拖尾顶点色（RGBA，0–1） */
export interface TrailColor
{
    readonly r: number;
    readonly g: number;
    readonly b: number;
    readonly a: number;
}

/** 拖尾历史配置 */
export interface TrailHistoryOptions
{
    /** 最大点数（历史缓冲上限，超出后丢弃最旧的点） */
    readonly maxPoints: number;
    /** 最小间距（新点与当前最新点的距离小于它时丢弃；缺省 0） */
    readonly minDistance?: number;
}

/**
 * 拖尾历史缓冲。
 *
 * `points[0]` 是**最新**点（拖尾头部），`points[count-1]` 是最旧点（尾部）。
 * 这样条带几何按 `t = i / (count - 1)` 采样时，`t = 0` 对应头部（起宽度 / 起颜色），
 * 与「拖尾从物体处最宽最亮、向尾部收窄淡出」的直觉一致。
 */
export interface TrailHistory
{
    /** 历史点（最新在前，只读视图） */
    readonly points: readonly TrailPoint[];
    /** 当前点数 */
    readonly count: number;
    /**
     * 追加一个点。
     *
     * - 与最新点距离小于 `minDistance` 时**丢弃**并返回 `false`；
     * - 接受后插入头部，超过 `maxPoints` 时丢弃最旧点。
     *
     * @param point 新点（世界坐标）
     * @returns 是否被接受
     */
    push(point: TrailPoint): boolean;
    /** 清空历史 */
    clear(): void;
}

/** 条带几何的朝向模式：billboard 朝相机 / up 法线朝上 */
export type TrailFacing = 'billboard' | 'up';

/** 点 → 条带几何的参数 */
export interface TrailGeometryOptions
{
    /** 头部宽度（`t = 0`） */
    readonly startWidth: number;
    /** 尾部宽度（`t = 1`） */
    readonly endWidth: number;
    /** 头部颜色（`t = 0`） */
    readonly startColor: TrailColor;
    /** 尾部颜色（`t = 1`） */
    readonly endColor: TrailColor;
    /** 朝向模式（缺省 `'billboard'`） */
    readonly facing?: TrailFacing;
    /** up 模式使用的上方向（缺省 (0, 1, 0)） */
    readonly up?: TrailPoint;
    /** billboard 模式使用的相机位置（缺省或未提供时退化为 up 模式） */
    readonly cameraPosition?: TrailPoint | null;
}

/**
 * 条带几何输出（顶点属性均为扁平数组）。
 *
 * - `positions` / `normals` / `uvs` / `colors`：每个历史点产生 **2 个顶点**（左 / 右）；
 * - `indices`：每两个相邻点产生 2 个三角形（共 `6 * (n - 1)` 个索引）。
 */
export interface TrailGeometry
{
    /** 位置（每顶点 3 分量） */
    readonly positions: number[];
    /** 法线（每顶点 3 分量） */
    readonly normals: number[];
    /** UV（每顶点 2 分量：u=0 左 / u=1 右，v = t） */
    readonly uvs: number[];
    /** 顶点色（每顶点 4 分量 RGBA） */
    readonly colors: number[];
    /** 索引 */
    readonly indices: number[];
}

/** 距离平方小于该值视为退化（避免对零向量归一化） */
const EPSILON = 1e-8;

/**
 * 创建拖尾历史缓冲。
 *
 * @param options 最大点数与最小间距
 * @returns 历史缓冲实例
 */
export function createTrailHistory(options: TrailHistoryOptions): TrailHistory
{
    const maxPoints = Math.max(1, Math.floor(options.maxPoints));
    const minDistance = Math.max(0, options.minDistance ?? 0);

    // 最新点在前：插入头部即可，点数超过上限时从尾部丢弃最旧点
    const points: TrailPoint[] = [];

    const history: TrailHistory = {
        get points() { return points; },
        get count() { return points.length; },
        push(point)
        {
            if (points.length > 0 && distance(points[0], point) < minDistance) return false;

            points.unshift({ x: point.x, y: point.y, z: point.z });
            while (points.length > maxPoints) points.pop();

            return true;
        },
        clear() { points.length = 0; },
    };

    return history;
}

/**
 * 沿长度插值宽度。
 *
 * @param t 归一化位置（0 头部 → 1 尾部，越界会被钳制）
 * @param startWidth 头部宽度
 * @param endWidth 尾部宽度
 * @returns 插值后的宽度（`t` 之外取端点值）
 */
export function sampleTrailWidth(t: number, startWidth: number, endWidth: number): number
{
    return startWidth + (endWidth - startWidth) * clamp01(t);
}

/**
 * 沿长度插值颜色（含 alpha）。
 *
 * @param t 归一化位置（0 头部 → 1 尾部，越界会被钳制）
 * @param startColor 头部颜色
 * @param endColor 尾部颜色
 * @returns 插值后的 RGBA
 */
export function sampleTrailColor(t: number, startColor: TrailColor, endColor: TrailColor): TrailColor
{
    const k = clamp01(t);

    return {
        r: startColor.r + (endColor.r - startColor.r) * k,
        g: startColor.g + (endColor.g - startColor.g) * k,
        b: startColor.b + (endColor.b - startColor.b) * k,
        a: startColor.a + (endColor.a - startColor.a) * k,
    };
}

/**
 * 由历史点生成带状网格。
 *
 * 每个点沿「侧向」展开左右两个顶点，相邻点之间连成两个三角形。侧向与法线的取法：
 * `side = normalize(cross(tangent, facingDir))`、`normal = normalize(cross(side, tangent))`；
 * billboard 模式取 `facingDir = 相机位置 - 点`，up 模式取 `facingDir = up`。
 *
 * **点数不足**（0 或 1）时不生成任何几何——零历史 / 单点都不应画出三角形。
 *
 * @param points 历史点（最新在前）
 * @param options 宽度 / 颜色 / 朝向参数
 * @returns 条带几何（点数 < 2 时各数组为空）
 */
export function buildTrailGeometry(points: readonly TrailPoint[], options: TrailGeometryOptions): TrailGeometry
{
    const count = points.length;
    if (count < 2)
    {
        return { positions: [], normals: [], uvs: [], colors: [], indices: [] };
    }

    const facingMode = options.facing ?? 'billboard';
    const up = normalize(options.up ?? { x: 0, y: 1, z: 0 });
    const positions: number[] = [];
    const normals: number[] = [];
    const uvs: number[] = [];
    const colors: number[] = [];
    const indices: number[] = [];

    for (let i = 0; i < count; i++)
    {
        const point = points[i];
        const t = i / (count - 1);

        const tangent = tangentAt(points, i);
        const facingDir = facingAt(facingMode, point, options.cameraPosition, up);
        const side = sideOf(tangent, facingDir);
        const normal = normalize(cross(side, tangent));

        const halfWidth = sampleTrailWidth(t, options.startWidth, options.endWidth) * 0.5;
        const left = add(point, scale(side, halfWidth));
        const right = subtract(point, scale(side, halfWidth));
        const color = sampleTrailColor(t, options.startColor, options.endColor);

        positions.push(left.x, left.y, left.z, right.x, right.y, right.z);
        normals.push(normal.x, normal.y, normal.z, normal.x, normal.y, normal.z);
        uvs.push(0, t, 1, t);
        colors.push(color.r, color.g, color.b, color.a, color.r, color.g, color.b, color.a);
    }

    // 每个相邻点对生成两个三角形（绕序使法线侧为正面，见文件头推导）
    for (let i = 0; i < count - 1; i++)
    {
        const a = i * 2;
        const b = a + 1;
        const c = a + 2;
        const d = a + 3;
        indices.push(a, b, c, b, d, c);
    }

    return { positions, normals, uvs, colors, indices };
}

/** 把数值钳制到 [0, 1] */
function clamp01(value: number): number
{
    if (value < 0) return 0;
    if (value > 1) return 1;

    return value;
}

/** 两点距离 */
function distance(a: TrailPoint, b: TrailPoint): number
{
    const dx = a.x - b.x;
    const dy = a.y - b.y;
    const dz = a.z - b.z;

    return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/** 向量加法 */
function add(a: TrailPoint, b: TrailPoint): TrailPoint
{
    return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z };
}

/** 向量减法 */
function subtract(a: TrailPoint, b: TrailPoint): TrailPoint
{
    return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

/** 向量数乘 */
function scale(a: TrailPoint, k: number): TrailPoint
{
    return { x: a.x * k, y: a.y * k, z: a.z * k };
}

/** 叉积 */
function cross(a: TrailPoint, b: TrailPoint): TrailPoint
{
    return {
        x: a.y * b.z - a.z * b.y,
        y: a.z * b.x - a.x * b.z,
        z: a.x * b.y - a.y * b.x,
    };
}

/** 归一化（零向量返回零向量，由调用方决定回退） */
function normalize(v: TrailPoint): TrailPoint
{
    const length = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
    if (length < EPSILON) return { x: 0, y: 0, z: 0 };

    return { x: v.x / length, y: v.y / length, z: v.z / length };
}

/**
 * 取第 i 个点的切线方向（指向前一个点 / 头部一侧）。
 *
 * 端点用相邻点差分；若退化（重合点）再尝试「当前 → 下一点」，仍退化则回退 +X。
 */
function tangentAt(points: readonly TrailPoint[], i: number): TrailPoint
{
    const count = points.length;
    const prev = points[Math.max(0, i - 1)];
    const next = points[Math.min(count - 1, i + 1)];

    let tangent = normalize(subtract(prev, next));
    if (isZero(tangent)) tangent = normalize(subtract(points[i], next));
    if (isZero(tangent)) tangent = { x: 1, y: 0, z: 0 };

    return tangent;
}

/**
 * 取某一朝向模式下、用于求侧向的「朝向方向」。
 *
 * billboard 模式返回「点 → 相机」方向；相机缺失时退化为 up 方向。
 */
function facingAt(mode: TrailFacing, point: TrailPoint, cameraPosition: TrailPoint | null | undefined, up: TrailPoint): TrailPoint
{
    if (mode === 'billboard' && cameraPosition)
    {
        const toCamera = normalize(subtract(cameraPosition, point));
        if (!isZero(toCamera)) return toCamera;
    }

    return isZero(up) ? { x: 0, y: 1, z: 0 } : up;
}

/** 求侧向：cross(tangent, facing)，退化时换一个与切线不平行的轴重试 */
function sideOf(tangent: TrailPoint, facingDir: TrailPoint): TrailPoint
{
    let side = normalize(cross(tangent, facingDir));
    if (!isZero(side)) return side;

    // 切线与朝向平行（如相机就在拖尾延长线上）：换一根垂直轴
    const fallback = Math.abs(tangent.y) < 0.9 ? { x: 0, y: 1, z: 0 } : { x: 1, y: 0, z: 0 };
    side = normalize(cross(tangent, fallback));
    if (!isZero(side)) return side;

    return { x: 1, y: 0, z: 0 };
}

/** 是否零向量 */
function isZero(v: TrailPoint): boolean
{
    return Math.abs(v.x) < EPSILON && Math.abs(v.y) < EPSILON && Math.abs(v.z) < EPSILON;
}
