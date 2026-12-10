import type { VectorLike } from '../../geom/Vector';
import type { Vector2Like } from '../../geom/vector2';
import { LineCurve2 } from '../curves/LineCurve2';
import type { Curve } from './curve';
import { curveComputeFrenetFrames, curveGetLengths, curveGetPointAt, curveGetTangent, curveGetTangentAt, curveGetUtoTmapping, pointEquals } from './curve';

/**
 * 曲线路径的纯函数层（issue #603 批 D：原 `class CurvePath<T>` 已删除）。
 *
 * 「曲线路径」就是若干条首尾相连的曲线，但对外的 API 仍然像一条曲线。
 *
 * ## 原 class 成员与新形态
 *
 * | 原 class 成员 | 新形态 |
 * |---|---|
 * | `curves` / `autoClose` / `cacheLengths` 字段 | `CurvePath<T>` 接口字段（纯数据） |
 * | `add` / `closePath` | `curvePathAdd` / `curvePathClosePath` |
 * | `getPoint` / `getLength` / `updateArcLengths` / `getCurveLengths` | `curvePathGetPoint` / `curvePathGetLength` / `curvePathUpdateArcLengths` / `curvePathGetCurveLengths` |
 * | `getSpacedPoints` / `getPoints`（覆写默认分段数） | `curvePathGetSpacedPoints`（缺省 40）/ `curvePathGetPoints`（缺省 12） |
 * | `new CurvePath<T>()` | `curvePathDefault<T>()` |
 * | 其余继承自 `Curve` 的方法 | `curve.ts` 的 `curve*` 纯函数（兼容对象转调） |
 *
 * ## 为什么 `getPoint` 仍是多态调用
 *
 * 子曲线可能是 `LineCurve2` / `EllipseCurve2` / `CatmullRomCurve3` 等（批 E 才迁移），
 * 本批保留它们的 `getPoint` / `getPointAt` 方法，`curvePathGetPoint` 通过 `Curve<T>` 接口逐个调用——
 * 这与原 class 的运行时多态逐位一致，只是 `this` 换成了显式入参。
 */

/**
 * 曲线路径（原 `class CurvePath<T>` 的兼容视图）。
 *
 * 除 `Curve<T>` 的成员外，另有 `curves` / `autoClose` / `cacheLengths` 三个字段与 `add` / `closePath` /
 * `getCurveLengths` 三个方法。`getPoint` / `getLength` / `updateArcLengths` / `getSpacedPoints` / `getPoints`
 * 的签名与基接口相同，但**语义被覆写**（见各 `curvePath*` 纯函数）。
 */
export interface CurvePath<T extends VectorLike> extends Curve<T>
{
    /** 子曲线数组（首尾相连）。 */
    curves: Curve<T>[];

    /** 是否在 `getSpacedPoints` / `getPoints` 末尾自动补上首点。 */
    autoClose: boolean;

    /** 子曲线累积长度缓存：未计算时为 `undefined`，`updateArcLengths` 置 `null` 表示失效。 */
    cacheLengths: number[] | null | undefined;

    /** 追加一条子曲线。 */
    add(curve: Curve<T>): void;

    /** 首尾不相接时追加一条闭合直线。 */
    closePath(): void;

    /** 各子曲线的**累积**长度（不是单段长度，原实现如此）。 */
    getCurveLengths(): number[];
}

/**
 * 追加一条子曲线（原 `CurvePath.add`）。
 *
 * @param path 曲线路径
 * @param curve 子曲线
 */
export function curvePathAdd<T extends VectorLike>(path: CurvePath<T>, curve: Curve<T>): void
{
    path.curves.push(curve);
}

/**
 * 首尾不相接时追加一条闭合直线（原 `CurvePath.closePath`）。
 *
 * 子曲线都是实际曲线，`getPoint` 返回实际点；接口类型含占位实现返回的 `null`，
 * 原实现在这里同样直接使用返回值（为 null 时会失败），故断言不改变运行时行为。
 *
 * @param path 曲线路径
 */
export function curvePathClosePath<T extends VectorLike>(path: CurvePath<T>): void
{
    // 本方法仅在二维路径上使用，将 path 视为 CurvePath<Vector2Like>
    const self = path as unknown as CurvePath<Vector2Like>;
    const startPoint = self.curves[0].getPoint(0)!;
    const endPoint = self.curves[self.curves.length - 1].getPoint(1)!;

    if (!pointEquals(startPoint, endPoint))
    {
        self.curves.push(new LineCurve2(endPoint, startPoint));
    }
}

// To get accurate point with reference to
// entire path distance at time t,
// following has to be done:

// 1. Length of each sub path have to be known
// 2. Locate and identify type of curve
// 3. Get t for the curve
// 4. Return curve.getPointAt(t')

/**
 * 路径上参数 t 处的点（原 `CurvePath.getPoint`）。
 *
 * 先按弧长定位到具体子曲线，再在该子曲线上按弧长比例取点；越界返回 `null`。
 *
 * @param path 曲线路径
 * @param t 路径参数 [0 .. 1]
 */
export function curvePathGetPoint<T extends VectorLike>(path: CurvePath<T>, t: number): T | null
{
    const d = t * curvePathGetLength(path);
    const curveLengths = curvePathGetCurveLengths(path);
    let i = 0;

    // To think about boundaries points.
    while (i < curveLengths.length)
    {
        if (curveLengths[i] >= d)
        {
            const diff = curveLengths[i] - d;
            const curve = path.curves[i];

            const segmentLength = curve.getLength();
            const u = segmentLength === 0 ? 0 : 1 - (diff / segmentLength);

            return curve.getPointAt(u);
        }
        i++;
    }

    return null; // loop where sum !== 0, sum > d , sum+1 <d
}

// We cannot use the default Curve getPoint() with getLength() because in
// Curve, getLength() depends on getPoint() but in CurvePath
// getPoint() depends on getLength

/**
 * 路径总弧长（原 `CurvePath.getLength`）。
 *
 * 空路径返回 `undefined`（不是 0）——原实现如此，`curvePath.spec.ts` 已如实钉住。
 *
 * @param path 曲线路径
 */
export function curvePathGetLength<T extends VectorLike>(path: CurvePath<T>): number
{
    const lens = curvePathGetCurveLengths(path);

    return lens[lens.length - 1];
}

/**
 * 使子曲线长度缓存失效并立即重算（原 `CurvePath.updateArcLengths`）。
 *
 * @param path 曲线路径
 */
export function curvePathUpdateArcLengths<T extends VectorLike>(path: CurvePath<T>): void
{
    path.needsUpdate = true;
    path.cacheLengths = null;
    curvePathGetCurveLengths(path);
}

/**
 * 计算并缓存各子曲线的累积长度（原 `CurvePath.getCurveLengths`）。
 *
 * @param path 曲线路径
 */
export function curvePathGetCurveLengths<T extends VectorLike>(path: CurvePath<T>): number[]
{
    // We use cache values if curves and cache array are same length
    if (path.cacheLengths && path.cacheLengths.length === path.curves.length)
    {
        return path.cacheLengths;
    }

    // Get length of sub-curve
    // Push sums into cached array
    const lengths: number[] = [];
    let sums = 0;

    for (let i = 0, l = path.curves.length; i < l; i++)
    {
        sums += path.curves[i].getLength();
        lengths.push(sums);
    }
    path.cacheLengths = lengths;

    return lengths;
}

/**
 * 按弧长等距取 `divisions + 1` 个点（原 `CurvePath.getSpacedPoints`，缺省 40 段）。
 *
 * @param path 曲线路径
 * @param divisions 分段数（缺省 40）
 */
export function curvePathGetSpacedPoints<T extends VectorLike>(path: CurvePath<T>, divisions = 40): T[]
{
    const points: T[] = [];

    for (let i = 0; i <= divisions; i++)
    {
        // CurvePath 覆写后的 getPoint 在路径非空时必定取到点，取不到点的情况不存在
        points.push(curvePathGetPoint(path, i / divisions)!);
    }

    if (path.autoClose)
    {
        points.push(points[0]);
    }

    return points;
}

/**
 * 按子曲线逐个取点（原 `CurvePath.getPoints`，缺省 12 段）。
 *
 * 注意语义：**`divisions` 会作为分辨率传给每条子曲线的 `getResolution`**，而不是把整条路径等分；
 * 相邻重复点会被去掉。
 *
 * @param path 曲线路径
 * @param divisions 子曲线分辨率（缺省 12）
 */
export function curvePathGetPoints<T extends VectorLike>(path: CurvePath<T>, divisions = 12): T[]
{
    const points: T[] = [];
    // 首次迭代时 last 为 undefined（与原实现一致：undefined 参与真值判断为假）
    let last: T | undefined;

    for (let i = 0, curves = path.curves; i < curves.length; i++)
    {
        const curve = curves[i];
        const resolution = curve.getResolution(divisions);
        const pts = curve.getPoints(resolution);

        for (let j = 0; j < pts.length; j++)
        {
            const point = pts[j];

            if (last && pointEquals(last, point)) continue; // ensures no consecutive points are duplicates
            points.push(point);
            last = point;
        }
    }

    if (path.autoClose && points.length > 1 && !pointEquals(points[points.length - 1], points[0]))
    {
        points.push(points[0]);
    }

    return points;
}

/**
 * `new CurvePath<T>()` 的替代品：对象字面量工厂。
 *
 * 字段默认值与原 class 一致（`curves: []`、`autoClose: false`、`cacheLengths` 未初始化）；
 * 除 `getPoint` / `getLength` / `updateArcLengths` / `getSpacedPoints` / `getPoints` 是路径语义外，
 * 其余方法转调 `curve.ts` 的纯函数。
 */
export function curvePathDefault<T extends VectorLike>(): CurvePath<T>
{
    const path: CurvePath<T> = {
        curves: [],
        autoClose: false,
        cacheLengths: undefined,
        arcLengthDivisions: 200,
        needsUpdate: false,
        cacheArcLengths: undefined,
        add(curve: Curve<T>)
        {
            curvePathAdd(path, curve);
        },
        closePath()
        {
            curvePathClosePath(path);
        },
        getCurveLengths()
        {
            return curvePathGetCurveLengths(path);
        },
        getResolution(divisions: number)
        {
            return divisions;
        },
        getPoint(t: number)
        {
            return curvePathGetPoint(path, t);
        },
        getPointAt(u: number, optionalTarget?: T)
        {
            return curveGetPointAt(path, u, optionalTarget);
        },
        getPoints(divisions?: number)
        {
            return curvePathGetPoints(path, divisions);
        },
        getSpacedPoints(divisions?: number)
        {
            return curvePathGetSpacedPoints(path, divisions);
        },
        getLength()
        {
            return curvePathGetLength(path);
        },
        getLengths(divisions?: number)
        {
            return curveGetLengths(path, divisions);
        },
        updateArcLengths()
        {
            curvePathUpdateArcLengths(path);
        },
        getUtoTmapping(u: number, distance?: number)
        {
            return curveGetUtoTmapping(path, u, distance);
        },
        getTangent(t: number, optionalTarget: T)
        {
            return curveGetTangent(path, t, optionalTarget);
        },
        getTangentAt(u: number, optionalTarget: T)
        {
            return curveGetTangentAt(path, u, optionalTarget);
        },
        computeFrenetFrames(segments: number, closed: boolean)
        {
            return curveComputeFrenetFrames(path, segments, closed);
        },
    };

    return path;
}
