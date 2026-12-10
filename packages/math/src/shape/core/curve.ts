import { MATHUTIL_PRECISION, mathUtilClamp, mathUtilEquals } from '../../mathutil';
import { mat4FromAxisRotate, mat4TransformPoint3 } from '../../geom/matrix4x4';
import type { WritableMatrix4x4Like } from '../../geom/matrix4x4';
import type { VectorLike } from '../../geom/Vector';
import type { WritableVector2Like } from '../../geom/vector2';
import { vec2Copy, vec2Normalize, vec2Sub } from '../../geom/vector2';
import type { Vector3Like, WritableVector3Like } from '../../geom/vector3';
import { vec3Copy, vec3Cross, vec3Dot, vec3From, vec3Length, vec3NormalizeThickness, vec3Sub } from '../../geom/vector3';

/**
 * 曲线核心的纯函数层（issue #603 批 D：`shape/core` 去 class 化）。
 *
 * ## 原 `class Curve<T>` 的三部分拆解
 *
 * | 原 class 成员 | 新形态 |
 * |---|---|
 * | `arcLengthDivisions` / `needsUpdate` / `cacheArcLengths` 字段 | `CurveState`（纯数据） |
 * | `getResolution` / `getPoint`（多态原语，子类覆写） | `Curve<T>` 接口上的两个方法（由各曲线自己提供） |
 * | 其余算法（弧长、映射、切线、Frenet 框架） | `curveGetPointAt` / `curveGetPoints` / `curveGetSpacedPoints` / `curveGetLength` / `curveGetLengths` / `curveUpdateArcLengths` / `curveGetUtoTmapping` / `curveGetTangent` / `curveGetTangentAt` / `curveComputeFrenetFrames` |
 * | `new Curve()`（占位基类） | `curveDefault()`（对象字面量工厂，`getPoint` 仍是告警 + `null` 占位） |
 *
 * ## 为什么接口上保留方法
 *
 * 曲线是**运行时多态**的：`CurvePath` 持有 `Curve<T>[]` 并逐个 `getPoint(t)`/`getPointAt(u)`，
 * 上层（`addons` 的 `TubeGeometry`、`ExtrudeGeometry` 等）也直接调 `.getPoints()` / `.computeFrenetFrames()`。
 * 把这些调用全部改成 `curveGetPoints(curve, ...)` 会同时改掉对外 API 与全部消费点，超出「去 class 化」的边界
 * （issue #603 验收判据 3 允许保留**兼容对象 / 类型别名**）。因此本批的边界是：
 *
 * - **算法是模块级纯函数**（入参显式传曲线与 out，不再有 `this`）；
 * - `Curve<T>` 是**兼容视图接口**：方法签名与原 class 逐字一致，由 `curveDefault()` / 各曲线实例提供。
 *
 * 注意它**不是** `AGENTS.md` §11.1 意义上的纯数据接口（那种接口只声明 `readonly` 字段、不含方法）——
 * 这里的方法是有意的兼容层，等批 E 迁移曲线叶子类型时再决定是否收成「数据 + 纯函数」。
 *
 * ## 与曲线叶子类（批 E）的过渡桥
 *
 * `shape/curves/*` 的 10 个叶子类型本批仍是 class（`ArcCurve2` 甚至只 `extends EllipseCurve2`），
 * 它们已不再是 `extends Curve`（基类已不存在）。过渡期由 `curveInitBase()` 在构造函数里
 * **补齐基类默认方法**（子类在原型上覆写过的同名方法优先，判据是 `name in instance`）。
 * 批 E 把这些 class 改成工厂后，`curveInitBase` 可直接删除。
 */

/**
 * 是否为三维点（`z` 是数字）。
 *
 * 阶段 C-f：原 `Vector2` / `Vector3` 的实例方法（`distance` / `equals` / `normalize` …）
 * 随 class 一起退场，曲线算法改为「按形状分派到 `vec2Xxx` / `vec3Xxx` 纯函数」。
 * 形状判别只看 `z` 是否存在——`Vector2Like` 没有 z，`Vector3Like` 一定有。
 */
function isPoint3D(p: VectorLike): p is Vector3Like
{
    return typeof p.z === 'number';
}

/** 两点距离：二维走 `vec2Distance`、三维走 `vec3Distance`（与原 `a.distance(b)` 逐位一致）。 */
function pointDistance(a: VectorLike, b: VectorLike): number
{
    const dx = a.x - b.x;
    const dy = a.y - b.y;

    if (isPoint3D(a) && isPoint3D(b))
    {
        const dz = a.z - b.z;

        return Math.sqrt((dx * dx) + (dy * dy) + (dz * dz));
    }

    return Math.sqrt((dx * dx) + (dy * dy));
}

/** 两点是否相等：二维走 `vec2Equals`、三维走 `vec3Equals`（精度取 `MATHUTIL_PRECISION`）。 */
export function pointEquals(a: VectorLike, b: VectorLike): boolean
{
    if (!mathUtilEquals(a.x - b.x, 0, MATHUTIL_PRECISION))
    {
        return false;
    }
    if (!mathUtilEquals(a.y - b.y, 0, MATHUTIL_PRECISION))
    {
        return false;
    }
    if (isPoint3D(a) && isPoint3D(b) && !mathUtilEquals(a.z - b.z, 0, MATHUTIL_PRECISION))
    {
        return false;
    }

    return true;
}

/**
 * `out = normalize(pt2 - pt1)`——原 `tangent.copy(pt2).sub(pt1).normalize()` 的纯函数等价物。
 *
 * 照原顺序「先 copy 再 sub」：`out` 与 `pt1` 别名时结果与原实现逐位一致
 * （原实现也会先把 `pt2` 拷进入参 `pt1`，再自减成零向量）。
 */
function pointCopySubNormalize(out: VectorLike, pt2: VectorLike, pt1: VectorLike): void
{
    if (isPoint3D(pt2))
    {
        const o = out as WritableVector3Like;

        vec3Copy(pt2, o);
        vec3Sub(o, pt1 as Vector3Like, o);
        vec3NormalizeThickness(o, 1, o);

        return;
    }

    const o = out as WritableVector2Like;

    vec2Copy(pt2, o);
    vec2Sub(o, pt1, o);
    vec2Normalize(o, o);
}

/**
 * 取曲线上参数 t 处的点，并保证返回非空点。
 *
 * 基类 `getPoint` 的占位实现只打印告警并返回 `null`（表示"未实现"），凡是参与几何计算的
 * 曲线子类都必须覆写 `getPoint` 并返回实际点；原实现在 `getPoints` / `getLengths` / `getTangent`
 * 等内部算法中直接使用 `getPoint` 的返回值，取到 `null` 时会在后续运算中失败。
 * 因此这里集中做一次非空断言，其余内部调用点不再重复断言，运行时行为与原实现完全一致。
 *
 * @param curve 曲线
 * @param t 曲线参数 [0 .. 1]
 * @param optionalTarget 可选的目标向量
 * @returns 曲线上的点
 */
function getPointNonNull<T extends VectorLike>(curve: Curve<T>, t: number, optionalTarget?: T): T
{
    return curve.getPoint(t, optionalTarget)!;
}

/** 曲线的纯数据状态（原 `Curve` 的三个实例字段）。 */
export interface CurveState
{
    /**
     * 通过 `getLengths` 计算累积段长时的分段数。
     *
     * 曲线很大时建议调大，`getSpacedPoints` 一类方法的精度依赖它。
     */
    arcLengthDivisions: number;

    /** 弧长缓存是否需要重算（`updateArcLengths` 置位）。 */
    needsUpdate: boolean;

    /** 累积段长缓存；未计算时为 `undefined`。 */
    cacheArcLengths: number[] | undefined;
}

/** `computeFrenetFrames` 的返回结构（原内联返回类型的具名形态）。 */
export interface CurveFrenetFrames
{
    tangents: WritableVector3Like[];
    normals: WritableVector3Like[];
    binormals: WritableVector3Like[];
}

/**
 * 曲线兼容视图（原 `class Curve<T>` 的方法面）。
 *
 * `getResolution` / `getPoint` 是**多态原语**，由各具体曲线提供；其余方法本文件都给出了
 * 模块级纯函数实现（`curve*` 前缀），兼容对象只是转调。
 */
export interface Curve<T extends VectorLike> extends CurveState
{
    /** 取分段数（基类原样返回；具体曲线可覆写）。 */
    getResolution(divisions: number): number;

    /**
     * 曲线上参数 t 处的点。
     *
     * 基类占位实现告警并返回 `null`；参与计算的曲线必须覆写。
     */
    getPoint(t: number, optionalTarget?: T): T | null;

    /** 按弧长等距取参数 u 处的点。 */
    getPointAt(u: number, optionalTarget?: T): T;

    /** 按参数 t 等距取 `divisions + 1` 个点。 */
    getPoints(divisions?: number): T[];

    /** 按弧长等距取 `divisions + 1` 个点。 */
    getSpacedPoints(divisions?: number): T[];

    /** 曲线总弧长。 */
    getLength(): number;

    /** 累积段长数组（长度 `divisions + 1`）。 */
    getLengths(divisions?: number): number[];

    /** 使弧长缓存失效并立即重算。 */
    updateArcLengths(): void;

    /** 弧长 → 参数 t 的映射（二分 + 线性插值）。 */
    getUtoTmapping(u: number, distance?: number): number;

    /** 参数 t 处的切线（中心差分）。 */
    getTangent(t: number, optionalTarget: T): T;

    /** 弧长等距参数 u 处的切线。 */
    getTangentAt(u: number, optionalTarget: T): T;

    /** 计算 Frenet 框架（切线 / 法线 / 副法线）。 */
    computeFrenetFrames(segments: number, closed: boolean): CurveFrenetFrames;
}

/**
 * 按弧长等距取参数 u 处的点（原 `Curve.getPointAt`）。
 *
 * @param curve 曲线
 * @param u 弧长比例 [0 .. 1]
 * @param optionalTarget 可选的目标向量
 */
export function curveGetPointAt<T extends VectorLike>(curve: Curve<T>, u: number, optionalTarget?: T): T
{
    const t = curveGetUtoTmapping(curve, u);

    return getPointNonNull(curve, t, optionalTarget);
}

/**
 * 按参数 t 等距取 `divisions + 1` 个点（原 `Curve.getPoints`）。
 *
 * @param curve 曲线
 * @param divisions 分段数（缺省 5）
 */
export function curveGetPoints<T extends VectorLike>(curve: Curve<T>, divisions = 5): T[]
{
    const points: T[] = [];

    for (let d = 0; d <= divisions; d++)
    {
        points.push(getPointNonNull(curve, d / divisions));
    }

    return points;
}

/**
 * 按弧长等距取 `divisions + 1` 个点（原 `Curve.getSpacedPoints`）。
 *
 * @param curve 曲线
 * @param divisions 分段数（缺省 5；`CurvePath` 的兼容对象覆写为 40）
 */
export function curveGetSpacedPoints<T extends VectorLike>(curve: Curve<T>, divisions?: number): T[]
{
    if (divisions === undefined) divisions = 5;
    const points: T[] = [];

    for (let d = 0; d <= divisions; d++)
    {
        points.push(curveGetPointAt(curve, d / divisions));
    }

    return points;
}

/**
 * 曲线总弧长（原 `Curve.getLength`）。
 *
 * @param curve 曲线
 */
export function curveGetLength<T extends VectorLike>(curve: Curve<T>): number
{
    const lengths = curveGetLengths(curve);

    return lengths[lengths.length - 1];
}

/**
 * 累积段长数组（原 `Curve.getLengths`，含缓存语义）。
 *
 * @param curve 曲线
 * @param divisions 分段数（缺省取 `curve.arcLengthDivisions`）
 */
export function curveGetLengths<T extends VectorLike>(curve: Curve<T>, divisions?: number): number[]
{
    if (divisions === undefined) divisions = curve.arcLengthDivisions;

    if (curve.cacheArcLengths && (curve.cacheArcLengths.length === divisions + 1) && !curve.needsUpdate)
    {
        return curve.cacheArcLengths;
    }

    curve.needsUpdate = false;

    const cache: number[] = [];
    let current: T; let
        last = getPointNonNull(curve, 0);
    let sum = 0;

    cache.push(0);

    for (let p = 1; p <= divisions; p++)
    {
        current = getPointNonNull(curve, p / divisions);
        sum += pointDistance(current, last);
        cache.push(sum);
        last = current;
    }

    curve.cacheArcLengths = cache;

    return cache;
}

/**
 * 使弧长缓存失效并立即重算（原 `Curve.updateArcLengths`）。
 *
 * @param curve 曲线
 */
export function curveUpdateArcLengths<T extends VectorLike>(curve: Curve<T>): void
{
    curve.needsUpdate = true;
    curveGetLengths(curve);
}

/**
 * 弧长 → 参数 t 的映射（原 `Curve.getUtoTmapping`）。
 *
 * @param curve 曲线
 * @param u 弧长比例 [0 .. 1]
 * @param distance 直接指定的弧长距离（真值时优先于 `u`）
 */
export function curveGetUtoTmapping<T extends VectorLike>(curve: Curve<T>, u: number, distance?: number): number
{
    const arcLengths = curveGetLengths(curve);

    let i = 0;
    const il = arcLengths.length;

    let targetArcLength: number; // The targeted u distance value to get

    if (distance)
    {
        targetArcLength = distance;
    }
    else
    {
        targetArcLength = u * arcLengths[il - 1];
    }

    // binary search for the index with largest value smaller than target u distance
    let low = 0;
    let high = il - 1;
    let comparison: number;

    while (low <= high)
    {
        i = Math.floor(low + ((high - low) / 2)); // less likely to overflow, though probably not issue here, JS doesn't really have integers, all numbers are floats
        comparison = arcLengths[i] - targetArcLength;
        if (comparison < 0)
        {
            low = i + 1;
        }
        else if (comparison > 0)
        {
            high = i - 1;
        }
        else
        {
            high = i;
            break;
        }
    }

    i = high;

    if (arcLengths[i] === targetArcLength)
    {
        return i / (il - 1);
    }

    // we could get finer grain at lengths, or use simple interpolation between two points
    const lengthBefore = arcLengths[i];
    const lengthAfter = arcLengths[i + 1];

    const segmentLength = lengthAfter - lengthBefore;

    // determine where we are between the 'before' and 'after' points
    const segmentFraction = (targetArcLength - lengthBefore) / segmentLength;

    // add that fractional amount to t
    const t = (i + segmentFraction) / (il - 1);

    return t;
}

/**
 * 参数 t 处的切线（原 `Curve.getTangent`，中心差分 + 端点夹取）。
 *
 * @param curve 曲线
 * @param t 曲线参数 [0 .. 1]
 * @param optionalTarget 目标向量（必传，原 API 如此）
 */
export function curveGetTangent<T extends VectorLike>(curve: Curve<T>, t: number, optionalTarget: T): T
{
    const delta = 0.0001;
    let t1 = t - delta;
    let t2 = t + delta;

    // Capping in case of danger

    if (t1 < 0) t1 = 0;
    if (t2 > 1) t2 = 1;

    const pt1 = getPointNonNull(curve, t1);
    const pt2 = getPointNonNull(curve, t2);

    const tangent = optionalTarget;

    pointCopySubNormalize(tangent, pt2, pt1);

    return tangent;
}

/**
 * 弧长等距参数 u 处的切线（原 `Curve.getTangentAt`）。
 *
 * @param curve 曲线
 * @param u 弧长比例 [0 .. 1]
 * @param optionalTarget 目标向量（必传，原 API 如此）
 */
export function curveGetTangentAt<T extends VectorLike>(curve: Curve<T>, u: number, optionalTarget: T): T
{
    const t = curveGetUtoTmapping(curve, u);

    return curveGetTangent(curve, t, optionalTarget);
}

/**
 * 计算 Frenet 框架（原 `Curve.computeFrenetFrames`）。
 *
 * @param curve 曲线
 * @param segments 分段数
 * @param closed 是否闭合（闭合时把首尾法线扭转对齐）
 */
export function curveComputeFrenetFrames<T extends VectorLike>(curve: Curve<T>, segments: number, closed: boolean): CurveFrenetFrames
{
    // see http://www.cs.indiana.edu/pub/techreports/TR425.pdf

    const normal: WritableVector3Like = { x: 0, y: 0, z: 0 };

    const tangents: WritableVector3Like[] = [];
    const normals: WritableVector3Like[] = [];
    const binormals: WritableVector3Like[] = [];

    const vec: WritableVector3Like = { x: 0, y: 0, z: 0 };
    // 阶段 C-e：`Matrix4x4` 的 class 已删除，改为纯数据 out 字面量 + 纯函数（就地语义不变）
    const mat: WritableMatrix4x4Like = { elements: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] };

    // compute the tangent vectors for each segment on the curve
    // 本函数仅在 Vector3 曲线上有意义，将 curve 视为 Curve<Vector3Like>
    const curve3 = curve as unknown as Curve<Vector3Like>;

    for (let i = 0; i <= segments; i++)
    {
        const u = i / segments;

        tangents[i] = curve3.getTangentAt(u, { x: 0, y: 0, z: 0 }) as WritableVector3Like;
        vec3NormalizeThickness(tangents[i], 1, tangents[i]);
    }

    // select an initial normal vector perpendicular to the first tangent vector,
    // and in the direction of the minimum tangent xyz component
    normals[0] = { x: 0, y: 0, z: 0 };
    binormals[0] = { x: 0, y: 0, z: 0 };
    let min = Number.MAX_VALUE;
    const tx = Math.abs(tangents[0].x);
    const ty = Math.abs(tangents[0].y);
    const tz = Math.abs(tangents[0].z);

    if (tx <= min)
    {
        min = tx;
        vec3From(1, 0, 0, normal);
    }

    if (ty <= min)
    {
        min = ty;
        vec3From(0, 1, 0, normal);
    }

    if (tz <= min)
    {
        vec3From(0, 0, 1, normal);
    }

    vec3Cross(tangents[0], normal, vec);
    vec3NormalizeThickness(vec, 1, vec);
    vec3Cross(tangents[0], vec, normals[0]);
    vec3Cross(tangents[0], normals[0], binormals[0]);

    // compute the slowly-varying normal and binormal vectors for each segment on the curve
    for (let i = 1; i <= segments; i++)
    {
        normals[i] = vec3Copy(normals[i - 1]);
        binormals[i] = vec3Copy(binormals[i - 1]);
        vec3Cross(tangents[i - 1], tangents[i], vec);

        if (vec3Length(vec) > Number.EPSILON)
        {
            vec3NormalizeThickness(vec, 1, vec);

            const theta = Math.acos(mathUtilClamp(vec3Dot(tangents[i - 1], tangents[i]), -1, 1)); // clamp for floating pt errors

            mat4FromAxisRotate(vec, theta, mat);
            mat4TransformPoint3(mat, normals[i], normals[i]);
        }

        vec3Cross(tangents[i], normals[i], binormals[i]);
    }

    // if the curve is closed, postprocess the vectors so the first and last normal vectors are the same

    if (closed === true)
    {
        let theta = Math.acos(mathUtilClamp(vec3Dot(normals[0], normals[segments]), -1, 1));

        theta /= segments;

        vec3Cross(normals[0], normals[segments], vec);
        if (vec3Dot(tangents[0], vec) > 0)
        {
            theta = -theta;
        }

        for (let i = 1; i <= segments; i++)
        {
            // twist a little...
            mat4FromAxisRotate(tangents[i], theta * i, mat);
            mat4TransformPoint3(mat, normals[i], normals[i]);
            vec3Cross(tangents[i], normals[i], binormals[i]);
        }
    }

    return {
        tangents,
        normals,
        binormals
    };
}

/**
 * `new Curve()` 的替代品：基类占位曲线的对象字面量工厂。
 *
 * 与原 class 的默认值逐字一致（`arcLengthDivisions = 200`、`needsUpdate = false`、
 * `cacheArcLengths` 未初始化），`getPoint` 仍是「告警 + 返回 null」的占位实现。
 * `new Curve()` 不再可用（去 class 化的既定取舍，见 issue #603 验收判据 3）。
 */
export function curveDefault<T extends VectorLike>(): Curve<T>
{
    const curve: Curve<T> = {
        arcLengthDivisions: 200,
        needsUpdate: false,
        cacheArcLengths: undefined,
        getResolution(divisions: number)
        {
            return divisions;
        },
        getPoint(_t: number, _optionalTarget?: T): T | null
        {
            console.warn('Curve: .getPoint() not implemented.');

            return null;
        },
        getPointAt(u: number, optionalTarget?: T)
        {
            return curveGetPointAt(curve, u, optionalTarget);
        },
        getPoints(divisions?: number)
        {
            return curveGetPoints(curve, divisions);
        },
        getSpacedPoints(divisions?: number)
        {
            return curveGetSpacedPoints(curve, divisions);
        },
        getLength()
        {
            return curveGetLength(curve);
        },
        getLengths(divisions?: number)
        {
            return curveGetLengths(curve, divisions);
        },
        updateArcLengths()
        {
            curveUpdateArcLengths(curve);
        },
        getUtoTmapping(u: number, distance?: number)
        {
            return curveGetUtoTmapping(curve, u, distance);
        },
        getTangent(t: number, optionalTarget: T)
        {
            return curveGetTangent(curve, t, optionalTarget);
        },
        getTangentAt(u: number, optionalTarget: T)
        {
            return curveGetTangentAt(curve, u, optionalTarget);
        },
        computeFrenetFrames(segments: number, closed: boolean)
        {
            return curveComputeFrenetFrames(curve, segments, closed);
        },
    };

    return curve;
}

/**
 * 沿原型链判断成员是否存在。
 *
 * 单独包一层是为了躲开 TS 的 `in` 收窄：`target` 的静态类型上这些方法都存在，
 * 直接写 `'getXxx' in target` 会把「不存在」分支收窄成 `never`。
 *
 * @param target 目标对象
 * @param name 成员名
 */
function hasMember(target: object, name: string): boolean
{
    return name in target;
}

/**
 * 给**仍是 class** 的曲线叶子类型补齐基类默认方法（批 D 的过渡桥，批 E 完成后删除）。
 *
 * 这些叶子类本批只把 `extends Curve<T>` 换成 `implements` 风格的接口合并（`interface Xxx extends Curve<T>`），
 * 构造函数里调用本函数后，实例同时拥有：
 *
 * - 三个状态字段的默认值（子类自己赋过就不覆盖）；
 * - 原 `Curve` 原型上除 `getPoint` / 覆写项之外的全部方法（`getPoints` / `getLengths` / `getTangentAt` …）。
 *
 * 判据 `name in curve` 会沿原型链查找，因此**子类已经覆写的同名方法优先**：
 * `LineCurve2` 的 `getPointAt` / `getTangent`、`EllipseCurve2` 的 `getResolution` 等都不会被覆盖。
 *
 * @param curve 曲线实例（在构造函数最开头调用）
 */
export function curveInitBase<T extends VectorLike>(curve: Curve<T>): void
{
    const target = curve as Curve<T> & Record<string, unknown>;

    if (target.arcLengthDivisions === undefined) target.arcLengthDivisions = 200;
    if (target.needsUpdate === undefined) target.needsUpdate = false;

    // 以下每个分支都是「子类没在原型链上定义同名方法时才补基类默认实现」
    if (!hasMember(target, 'getResolution')) target.getResolution = (divisions: number) => divisions;
    if (!hasMember(target, 'getPointAt')) target.getPointAt = (u: number, optionalTarget?: T) => curveGetPointAt(curve, u, optionalTarget);
    if (!hasMember(target, 'getPoints')) target.getPoints = (divisions?: number) => curveGetPoints(curve, divisions);
    if (!hasMember(target, 'getSpacedPoints')) target.getSpacedPoints = (divisions?: number) => curveGetSpacedPoints(curve, divisions);
    if (!hasMember(target, 'getLength')) target.getLength = () => curveGetLength(curve);
    if (!hasMember(target, 'getLengths')) target.getLengths = (divisions?: number) => curveGetLengths(curve, divisions);
    if (!hasMember(target, 'updateArcLengths')) target.updateArcLengths = () => curveUpdateArcLengths(curve);
    if (!hasMember(target, 'getUtoTmapping')) target.getUtoTmapping = (u: number, distance?: number) => curveGetUtoTmapping(curve, u, distance);
    if (!hasMember(target, 'getTangent')) target.getTangent = (t: number, optionalTarget: T) => curveGetTangent(curve, t, optionalTarget);
    if (!hasMember(target, 'getTangentAt')) target.getTangentAt = (u: number, optionalTarget: T) => curveGetTangentAt(curve, u, optionalTarget);
    if (!hasMember(target, 'computeFrenetFrames')) target.computeFrenetFrames = (segments: number, closed: boolean) => curveComputeFrenetFrames(curve, segments, closed);
}
