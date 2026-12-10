import type { Vector3Like } from '@feng3d/math';

/**
 * 曲线形变的形变轴。
 *
 * 支持小写轴名（`'x' | 'y' | 'z'`）或轴索引（`0 | 1 | 2`）。
 */
export type CurveDeformAxis = 'x' | 'y' | 'z' | 0 | 1 | 2;

/**
 * 结构上兼容 `@feng3d/math` 曲线族的采样接口。
 *
 * `Curve#getPoint(t, target?)`、`LineCurve3#getPoint(t, target?)` 等都可直接传进来：
 * 本模块只在 `[0, 1]` 上等距采样，把采样点串成折线后再按**弧长**重新参数化，
 * 因此对非弧长参数化的曲线同样成立。
 */
export interface CurveDeformSampler
{
    /**
     * 取曲线参数 `t`（`0..1`）处的点。
     *
     * @param t 归一化曲线参数
     */
    getPoint(t: number): Vector3Like | null | undefined;
}

/**
 * 曲线形变的曲线输入。
 *
 * - 控制点数组：直接当作折线顶点（保留拐角），不做重采样；
 * - 采样器对象：在 `[0, 1]` 上等距采样 `segments` 段后当作折线。
 */
export type CurveDeformCurveInput = readonly Vector3Like[] | CurveDeformSampler;

/** 曲线形变模式。 */
export type CurveDeformMode = 'bend' | 'twist';

/**
 * 曲线形变参数。
 */
export interface CurveDeformOptions
{
    /**
     * 形变曲线。`bend` 模式必填；`twist` 模式忽略。
     */
    readonly curve?: CurveDeformCurveInput;
    /**
     * 形变轴（顶点沿该轴被参数化），默认 `'z'`。
     */
    readonly axis?: CurveDeformAxis;
    /**
     * 形变模式，默认 `'bend'`。
     *
     * - `bend`：把顶点沿轴的分布映射到曲线上（网格随曲线弯曲）；
     * - `twist`：按沿轴位置渐进旋转顶点在轴垂直平面内的偏移。
     */
    readonly mode?: CurveDeformMode;
    /**
     * `twist` 模式的**总**扭转角（弧度），默认 `0`。角度按 `twist * t` 渐进施加。
     */
    readonly twist?: number;
    /**
     * 沿形变轴的参数范围起点；默认取所有顶点沿该轴的最小分量。
     */
    readonly rangeMin?: number;
    /**
     * 沿形变轴的参数范围终点；默认取所有顶点沿该轴的最大分量。
     */
    readonly rangeMax?: number;
    /**
     * 采样器输入时的曲线采样段数，默认 `64`。控制点数组输入忽略该值。
     */
    readonly segments?: number;
}

/**
 * 曲线形变结果。
 */
export interface CurveDeformResult
{
    /** 形变后的扁平顶点坐标（新数组，每顶点 x/y/z 连续排列，输入数组不被修改）。 */
    readonly positions: number[];
    /** 全部顶点位移（欧氏距离）的最大值。 */
    readonly maxDisplacement: number;
    /** 全部顶点位移（欧氏距离）的平均值。 */
    readonly averageDisplacement: number;
    /** 曲线总长度；`twist` 模式（不使用曲线）为 `0`。 */
    readonly curveLength: number;
    /** 解析后的形变轴索引（0 = x，1 = y，2 = z）。 */
    readonly axis: 0 | 1 | 2;
    /** 顶点数。 */
    readonly vertexCount: number;
}

/** 内部三维点（可变，便于就地构造）。 */
interface Point3
{
    x: number;
    y: number;
    z: number;
}

/** 判定一个分量为浮点容差内的零。 */
const EPSILON = 1e-10;

/**
 * 构造内部点。
 *
 * @param x x 分量
 * @param y y 分量
 * @param z z 分量
 */
function point3(x: number, y: number, z: number): Point3
{
    return { x, y, z };
}

/**
 * 两向量相减（`a - b`）。
 *
 * @param a 被减向量
 * @param b 减向量
 */
function sub(a: Vector3Like, b: Vector3Like): Point3
{
    return point3(a.x - b.x, a.y - b.y, a.z - b.z);
}

/**
 * 两向量点积。
 *
 * @param a 向量 a
 * @param b 向量 b
 */
function dot(a: Vector3Like, b: Vector3Like): number
{
    return a.x * b.x + a.y * b.y + a.z * b.z;
}

/**
 * 两向量叉积（`a × b`）。
 *
 * @param a 向量 a
 * @param b 向量 b
 */
function cross(a: Vector3Like, b: Vector3Like): Point3
{
    return point3(
        a.y * b.z - a.z * b.y,
        a.z * b.x - a.x * b.z,
        a.x * b.y - a.y * b.x,
    );
}

/**
 * 向量长度。
 *
 * @param a 向量
 */
function vectorLength(a: Vector3Like): number
{
    return Math.sqrt(dot(a, a));
}

/**
 * 归一化向量；长度过小时返回零向量（调用方保证不会用到该结果的分量）。
 *
 * @param a 向量
 */
function normalize(a: Vector3Like): Point3
{
    const len = vectorLength(a);
    if (len <= EPSILON) return point3(0, 0, 0);

    return point3(a.x / len, a.y / len, a.z / len);
}

/**
 * 线性插值（`a + (b - a) * t`）。
 *
 * @param a 起点
 * @param b 终点
 * @param t 插值参数
 */
function lerp(a: Vector3Like, b: Vector3Like, t: number): Point3
{
    return point3(
        a.x + (b.x - a.x) * t,
        a.y + (b.y - a.y) * t,
        a.z + (b.z - a.z) * t,
    );
}

/**
 * 单位轴向量。
 *
 * @param axis 轴索引（0/1/2）
 */
function unitAxis(axis: 0 | 1 | 2): Point3
{
    return point3(axis === 0 ? 1 : 0, axis === 1 ? 1 : 0, axis === 2 ? 1 : 0);
}

/**
 * 把形变轴声明解析为 0/1/2；非法值抛错。
 *
 * @param axis 轴声明
 */
function resolveAxis(axis: CurveDeformAxis | undefined): 0 | 1 | 2
{
    if (axis === undefined || axis === 'z' || axis === 2) return 2;
    if (axis === 'x' || axis === 0) return 0;
    if (axis === 'y' || axis === 1) return 1;

    throw new Error(`曲线形变：非法形变轴 ${String(axis)}（仅支持 x/y/z 或 0/1/2）`);
}

/**
 * 把取值范围限制到 `[0, 1]`。
 *
 * @param v 输入值
 */
function clamp01(v: number): number
{
    if (v < 0) return 0;
    if (v > 1) return 1;

    return v;
}

/** 判定输入是否为控制点数组（而非采样器）。 */
function isPointsArray(input: CurveDeformCurveInput): input is readonly Vector3Like[]
{
    return Array.isArray(input);
}

/**
 * 把曲线输入统一成折线顶点。
 *
 * 控制点数组直接使用；采样器在 `[0, 1]` 上等距采样 `segments` 段。
 * 相邻重合点会被丢弃，避免零长度线段让切向量无定义。
 *
 * @param input 曲线输入
 * @param segments 采样段数
 */
function buildPolyline(input: CurveDeformCurveInput, segments: number): Point3[]
{
    let raw: readonly Vector3Like[];

    if (isPointsArray(input))
    {
        raw = input;
    }
    else
    {
        const count = Math.max(1, Math.floor(segments));
        const sampled: Point3[] = [];
        for (let i = 0; i <= count; i++)
        {
            const p = input.getPoint(i / count);
            if (!p) throw new Error(`曲线形变：曲线采样失败（t=${i / count}）`);
            sampled.push(point3(p.x, p.y, p.z));
        }
        raw = sampled;
    }

    // 丢弃相邻重合点
    const points: Point3[] = [];
    for (let i = 0; i < raw.length; i++)
    {
        const p = point3(raw[i].x, raw[i].y, raw[i].z);
        const last = points[points.length - 1];
        if (last && vectorLength(sub(p, last)) <= EPSILON) continue;
        points.push(p);
    }

    return points;
}

/** 折线的弧长参数化与逐段参考标架。 */
interface CurveSamples
{
    /** 折线顶点 */
    readonly points: Point3[];
    /** 累计弧长（与 points 等长） */
    readonly distances: number[];
    /** 每段切向量（单位，长度 = points.length - 1） */
    readonly tangents: Point3[];
    /** 每段的参考标架 e1（长度 = points.length - 1） */
    readonly frame1: Point3[];
    /** 每段的参考标架 e2（长度 = points.length - 1） */
    readonly frame2: Point3[];
    /** 总弧长 */
    readonly length: number;
}

/**
 * 对折线做弧长参数化并构造旋转最小化标架（parallel transport）。
 *
 * 起始标架取自形变轴垂直平面内的两个世界轴，并对切向量做正交投影，
 * 保证「沿形变轴的直线」这种退化曲线下映射为恒等。
 *
 * @param points 折线顶点（至少 2 个，且相邻不重合）
 * @param axis 形变轴
 */
function buildCurveSamples(points: Point3[], axis: 0 | 1 | 2): CurveSamples
{
    const distances: number[] = [0];
    for (let i = 1; i < points.length; i++)
    {
        distances.push(distances[i - 1] + vectorLength(sub(points[i], points[i - 1])));
    }

    const tangents: Point3[] = [];
    for (let i = 0; i < points.length - 1; i++)
    {
        tangents.push(normalize(sub(points[i + 1], points[i])));
    }

    // 起始标架取形变轴之外的首根世界轴（axis 的下一个轴），并投影到切向垂直平面。
    // 沿轴直线时切向就是该轴，投影结果恰为这根世界轴，配合 e2 = cross(tangent, e1)
    // 得到另外两根世界轴，从而映射为恒等。
    const world1 = unitAxis(((axis + 1) % 3) as 0 | 1 | 2);
    const tangent0 = tangents[0];
    const projected = point3(
        world1.x - tangent0.x * dot(world1, tangent0),
        world1.y - tangent0.y * dot(world1, tangent0),
        world1.z - tangent0.z * dot(world1, tangent0),
    );
    let e1 = normalize(projected);
    // world1 与起始切向重合的极端情形：改用另一根世界轴
    if (vectorLength(e1) <= EPSILON)
    {
        const world2 = unitAxis(((axis + 2) % 3) as 0 | 1 | 2);
        e1 = normalize(point3(
            world2.x - tangent0.x * dot(world2, tangent0),
            world2.y - tangent0.y * dot(world2, tangent0),
            world2.z - tangent0.z * dot(world2, tangent0),
        ));
    }
    const frame1: Point3[] = [e1];
    const frame2: Point3[] = [cross(tangent0, e1)];

    for (let i = 1; i < tangents.length; i++)
    {
        const prev = tangents[i - 1];
        const cur = tangents[i];
        const axisVec = cross(prev, cur);
        const axisLen = vectorLength(axisVec);
        const cosAngle = Math.max(-1, Math.min(1, dot(prev, cur)));

        if (axisLen > EPSILON)
        {
            // Rodrigues 旋转：把上一段标架绕转轴旋转到与当前切向垂直
            const rotAxis = normalize(axisVec);
            const angle = Math.atan2(axisLen, cosAngle);
            e1 = rotateAroundAxis(e1, rotAxis, angle);
        }
        // 切向反向（180° 折返）时上一段 e1 仍与当前切向垂直，无需旋转；
        // 下方正交化与 e2 叉积会继续保持右手系。

        // 数值漂移后重新正交化：e1 投影到切向垂直平面，e2 用叉积保持右手系
        e1 = normalize(point3(
            e1.x - cur.x * dot(e1, cur),
            e1.y - cur.y * dot(e1, cur),
            e1.z - cur.z * dot(e1, cur),
        ));

        frame1.push(e1);
        frame2.push(cross(cur, e1));
    }

    return {
        points,
        distances,
        tangents,
        frame1,
        frame2,
        length: distances[distances.length - 1],
    };
}

/**
 * 绕单位轴旋转向量（Rodrigues 公式）。
 *
 * @param v 被旋转向量
 * @param axis 单位转轴
 * @param angle 旋转角（弧度）
 */
function rotateAroundAxis(v: Vector3Like, axis: Vector3Like, angle: number): Point3
{
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const term1 = point3(v.x * cos, v.y * cos, v.z * cos);
    const term2 = point3(
        (axis.y * v.z - axis.z * v.y) * sin,
        (axis.z * v.x - axis.x * v.z) * sin,
        (axis.x * v.y - axis.y * v.x) * sin,
    );
    const proj = dot(axis, v) * (1 - cos);
    const term3 = point3(axis.x * proj, axis.y * proj, axis.z * proj);

    return point3(term1.x + term2.x + term3.x, term1.y + term2.y + term3.y, term1.z + term2.z + term3.z);
}

/**
 * 在弧长参数 `u`（0..1）处采样曲线：位置、切向与参考标架。
 *
 * @param samples 曲线采样
 * @param u 归一化弧长
 */
function sampleCurveAt(samples: CurveSamples, u: number)
{
    const target = u * samples.length;

    // 二分查找所在线段（最后一个线段兜底，保证 u=1 落在末端）
    let lo = 0;
    let hi = samples.tangents.length - 1;
    while (lo < hi)
    {
        const mid = (lo + hi + 1) >> 1;
        if (samples.distances[mid] <= target) lo = mid;
        else hi = mid - 1;
    }

    const segment = Math.min(lo, samples.tangents.length - 1);
    const startDistance = samples.distances[segment];
    const endDistance = samples.distances[segment + 1];
    const segmentLength = endDistance - startDistance;
    const localT = segmentLength <= EPSILON ? 0 : (target - startDistance) / segmentLength;
    const clampedT = Math.max(0, Math.min(1, localT));

    return {
        position: lerp(samples.points[segment], samples.points[segment + 1], clampedT),
        tangent: samples.tangents[segment],
        frame1: samples.frame1[segment],
        frame2: samples.frame2[segment],
    };
}

/**
 * 计算顶点沿形变轴的取值范围。
 *
 * @param positions 扁平顶点坐标
 * @param axis 轴索引
 * @param rangeMin 显式起点
 * @param rangeMax 显式终点
 */
function resolveRange(
    positions: ArrayLike<number>, axis: 0 | 1 | 2, rangeMin: number | undefined, rangeMax: number | undefined,
): { min: number; max: number }
{
    let min = rangeMin;
    let max = rangeMax;

    if (min === undefined || max === undefined)
    {
        let computedMin = Infinity;
        let computedMax = -Infinity;
        for (let i = axis; i < positions.length; i += 3)
        {
            const value = positions[i];
            if (value < computedMin) computedMin = value;
            if (value > computedMax) computedMax = value;
        }
        if (min === undefined) min = computedMin;
        if (max === undefined) max = computedMax;
    }

    if (!(max - min > EPSILON))
    {
        throw new Error(`曲线形变：沿形变轴 ${axis} 的范围长度为 0，无法参数化顶点`);
    }

    return { min, max };
}

/**
 * 基于曲线对网格顶点做形变（纯函数，不修改输入）。
 *
 * ## 弯曲（bend）
 *
 * 顶点按沿形变轴的分量归一化到 `t ∈ [0, 1]`，再以**弧长比例** `t` 采样曲线：
 * 曲线上的采样点成为顶点的轴向新位置，顶点在轴垂直平面内的偏移
 * `(o1, o2)`（两根世界轴上）沿曲线的参考标架 `(e1, e2)` 落位。
 * 当曲线是沿形变轴、穿过原点的直线时，映射为恒等。
 *
 * ## 扭转（twist）
 *
 * 顶点在形变轴垂直平面内的偏移按角度 `twist * t` 绕形变轴旋转（轴向位置不变）。
 * `twist = 0` 为恒等；`twist = 2π` 时末端截面旋转一整圈后与起始朝向重合。
 *
 * ## 端点行为
 *
 * 位于 `t = 0` / `t = 1` 的顶点分别精确落在曲线起点 / 终点（叠加其垂直偏移）。
 *
 * @param positions 扁平顶点坐标（`ArrayLike<number>`，每顶点 x/y/z 连续；长度必须为 3 的倍数）
 * @param options 形变参数
 * @returns 形变后的新坐标与位移统计
 * @throws 顶点数量不合法、曲线为空 / 零长度、形变范围为零长度、曲线采样失败
 */
export function curveDeformPositions(positions: ArrayLike<number>, options: CurveDeformOptions = {}): CurveDeformResult
{
    if (positions.length % 3 !== 0)
    {
        throw new Error(`曲线形变：顶点坐标长度 ${positions.length} 不是 3 的倍数`);
    }

    const vertexCount = positions.length / 3;
    const axis = resolveAxis(options.axis);
    if (vertexCount === 0)
    {
        return { positions: [], maxDisplacement: 0, averageDisplacement: 0, curveLength: 0, axis, vertexCount: 0 };
    }
    const mode: CurveDeformMode = options.mode ?? 'bend';
    const otherAxes = [((axis + 1) % 3), ((axis + 2) % 3)] as const;
    const { min, max } = resolveRange(positions, axis, options.rangeMin, options.rangeMax);
    const span = max - min;

    // bend 模式准备曲线采样
    let curveSamples: CurveSamples | null = null;
    if (mode === 'bend')
    {
        if (options.curve === undefined)
        {
            throw new Error('曲线形变：bend 模式必须提供 curve');
        }
        const polyline = buildPolyline(options.curve, options.segments ?? 64);
        if (polyline.length < 2)
        {
            throw new Error('曲线形变：曲线长度为 0（至少需要 2 个不重合的点）');
        }
        const samples = buildCurveSamples(polyline, axis);
        if (!(samples.length > EPSILON))
        {
            throw new Error('曲线形变：曲线长度为 0');
        }
        curveSamples = samples;
    }
    else if (mode !== 'twist')
    {
        throw new Error(`曲线形变：未知形变模式 ${String(mode)}（仅支持 bend / twist）`);
    }

    const twist = options.twist ?? 0;
    const out = new Array<number>(positions.length);
    let maxDisplacement = 0;
    let totalDisplacement = 0;

    for (let v = 0; v < vertexCount; v++)
    {
        const base = v * 3;
        const px = positions[base];
        const py = positions[base + 1];
        const pz = positions[base + 2];
        const t = clamp01((positions[base + axis] - min) / span);

        let nx: number;
        let ny: number;
        let nz: number;
        const o1 = positions[base + otherAxes[0]];
        const o2 = positions[base + otherAxes[1]];

        if (curveSamples)
        {
            const sample = sampleCurveAt(curveSamples, t);
            const f1 = sample.frame1;
            const f2 = sample.frame2;
            nx = sample.position.x + o1 * f1.x + o2 * f2.x;
            ny = sample.position.y + o1 * f1.y + o2 * f2.y;
            nz = sample.position.z + o1 * f1.z + o2 * f2.z;
        }
        else
        {
            const angle = twist * t;
            const cos = Math.cos(angle);
            const sin = Math.sin(angle);
            const rotated1 = o1 * cos - o2 * sin;
            const rotated2 = o1 * sin + o2 * cos;

            nx = px;
            ny = py;
            nz = pz;
            if (axis === 0)
            {
                nx = px;
                ny = rotated1;
                nz = rotated2;
            }
            else if (axis === 1)
            {
                nx = rotated2;
                ny = py;
                nz = rotated1;
            }
            else
            {
                nx = rotated1;
                ny = rotated2;
                nz = pz;
            }
        }

        out[base] = nx;
        out[base + 1] = ny;
        out[base + 2] = nz;

        const dx = nx - px;
        const dy = ny - py;
        const dz = nz - pz;
        const displacement = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (displacement > maxDisplacement) maxDisplacement = displacement;
        totalDisplacement += displacement;
    }

    return {
        positions: out,
        maxDisplacement,
        averageDisplacement: vertexCount > 0 ? totalDisplacement / vertexCount : 0,
        curveLength: curveSamples ? curveSamples.length : 0,
        axis,
        vertexCount,
    };
}

/**
 * 计算曲线的总长度（按折线弧长）。
 *
 * @param curve 曲线输入
 * @param segments 采样器输入时的采样段数，默认 64
 * @returns 曲线总长度；曲线退化（少于 2 个不重合点）时返回 0
 */
export function curveDeformCurveLength(curve: CurveDeformCurveInput, segments = 64): number
{
    const polyline = buildPolyline(curve, segments);
    if (polyline.length < 2) return 0;

    let length = 0;
    for (let i = 1; i < polyline.length; i++)
    {
        length += vectorLength(sub(polyline[i], polyline[i - 1]));
    }

    return length;
}
