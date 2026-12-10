import type { Vector2Like, WritableVector2Like } from '../../geom/vector2';
import { vec2Copy, vec2Equals, vec2From } from '../../geom/vector2';
import { CubicBezierCurve2 } from '../curves/CubicBezierCurve2';
import { EllipseCurve2 } from '../curves/EllipseCurve2';
import { LineCurve2 } from '../curves/LineCurve2';
import { QuadraticBezierCurve2 } from '../curves/QuadraticBezierCurve2';
import { SplineCurve2 } from '../curves/SplineCurve2';
import type { CurvePath } from './curvePath';
import { curvePathDefault } from './curvePath';

/**
 * 二维路径的纯函数层（issue #603 批 D：原 `class Path2 extends CurvePath<Vector2Like>` 已删除）。
 *
 * 每条绘图命令都遵循同一模式：
 *
 * ```
 * 1. 用 currentPoint 的副本作为曲线起点，构造一条具体曲线；
 * 2. curves.push(curve)；
 * 3. 把 currentPoint 更新为命令终点（splineThru 用最后一点覆盖）；
 * 4. 返回 path 本身（可链式调用）。
 * ```
 *
 * 因此 `currentPoint` 始终等于「上一条曲线的终点」——连续 `lineTo` 一定首尾相接。
 *
 * | 原 class 成员 | 新形态 |
 * |---|---|
 * | `currentPoint` 字段 | `Path2` 接口字段（可写数据槽） |
 * | `fromPoints` / `moveTo` / `lineTo` / `quadraticCurveTo` / `bezierCurveTo` / `splineThru` | `path2*` 同名纯函数 |
 * | `arc` / `absarc` / `ellipse` / `absellipse` | `path2*` 同名纯函数 |
 * | `new Path2(points?)` | `path2Default(points?)` |
 * | 继承自 `CurvePath` / `Curve` 的成员 | `curvePathDefault()` 的对象字面量（本工厂在其上追加路径字段与方法） |
 */

/**
 * 二维路径（原 `class Path2` 的兼容视图）。
 *
 * 绘图方法都返回路径本身，保留原 class 的链式调用契约。
 */
export interface Path2 extends CurvePath<Vector2Like>
{
    /** 当前点（上一条曲线的终点）。 */
    currentPoint: WritableVector2Like;

    /** 把一串点翻译成 `moveTo` + 连续 `lineTo`。 */
    fromPoints(points: Vector2Like[]): Path2;

    /** 只设置当前点，不产生曲线。 */
    moveTo(x: number, y: number): Path2;

    /** 追加一条直线。 */
    lineTo(x: number, y: number): Path2;

    /** 追加一条二次贝塞尔曲线。 */
    quadraticCurveTo(aCPx: number, aCPy: number, aX: number, aY: number): Path2;

    /** 追加一条三次贝塞尔曲线。 */
    bezierCurveTo(aCP1x: number, aCP1y: number, aCP2x: number, aCP2y: number, aX: number, aY: number): Path2;

    /** 追加一条经过给定点列的样条曲线。 */
    splineThru(pts: Vector2Like[]): Path2;

    /** 以当前点为圆心偏移追加圆弧。 */
    arc(aX?: number, aY?: number, aRadius?: number, aStartAngle?: number, aEndAngle?: number, aClockwise?: boolean): Path2;

    /** 追加绝对坐标圆弧。 */
    absarc(aX?: number, aY?: number, aRadius?: number, aStartAngle?: number, aEndAngle?: number, aClockwise?: boolean): Path2;

    /** 以当前点为圆心偏移追加椭圆弧。 */
    ellipse(aX?: number, aY?: number, xRadius?: number, yRadius?: number, aStartAngle?: number, aEndAngle?: number, aClockwise?: boolean, aRotation?: number): Path2;

    /** 追加绝对坐标椭圆弧。 */
    absellipse(aX?: number, aY?: number, xRadius?: number, yRadius?: number, aStartAngle?: number, aEndAngle?: number, aClockwise?: boolean, aRotation?: number): Path2;
}

/**
 * 把一串点翻译成 `moveTo` + 连续 `lineTo`（原 `Path2.fromPoints`）。
 *
 * @param path 二维路径
 * @param points 点列（至少 1 个；空数组会因 `points[0].x` 而抛 TypeError，与原实现一致）
 */
export function path2FromPoints(path: Path2, points: Vector2Like[]): Path2
{
    path.moveTo(points[0].x, points[0].y);
    for (let i = 1, l = points.length; i < l; i++)
    {
        path.lineTo(points[i].x, points[i].y);
    }

    return path;
}

/**
 * 只设置当前点，不产生曲线（原 `Path2.moveTo`）。
 *
 * @param path 二维路径
 * @param x 横坐标
 * @param y 纵坐标
 */
export function path2MoveTo(path: Path2, x: number, y: number): Path2
{
    vec2From(x, y, path.currentPoint); // TODO consider referencing vectors instead of copying?

    return path;
}

/**
 * 追加一条直线（原 `Path2.lineTo`）。
 *
 * @param path 二维路径
 * @param x 终点横坐标
 * @param y 终点纵坐标
 */
export function path2LineTo(path: Path2, x: number, y: number): Path2
{
    const curve = new LineCurve2(vec2Copy(path.currentPoint), vec2From(x, y));

    path.curves.push(curve);

    vec2From(x, y, path.currentPoint);

    return path;
}

/**
 * 追加一条二次贝塞尔曲线（原 `Path2.quadraticCurveTo`）。
 *
 * @param path 二维路径
 * @param aCPx 控制点横坐标
 * @param aCPy 控制点纵坐标
 * @param aX 终点横坐标
 * @param aY 终点纵坐标
 */
export function path2QuadraticCurveTo(path: Path2, aCPx: number, aCPy: number, aX: number, aY: number): Path2
{
    const curve = new QuadraticBezierCurve2(
        vec2Copy(path.currentPoint),
        vec2From(aCPx, aCPy),
        vec2From(aX, aY)
    );

    path.curves.push(curve);

    vec2From(aX, aY, path.currentPoint);

    return path;
}

/**
 * 追加一条三次贝塞尔曲线（原 `Path2.bezierCurveTo`）。
 *
 * @param path 二维路径
 * @param aCP1x 第一个控制点横坐标
 * @param aCP1y 第一个控制点纵坐标
 * @param aCP2x 第二个控制点横坐标
 * @param aCP2y 第二个控制点纵坐标
 * @param aX 终点横坐标
 * @param aY 终点纵坐标
 */
export function path2BezierCurveTo(path: Path2, aCP1x: number, aCP1y: number, aCP2x: number, aCP2y: number, aX: number, aY: number): Path2
{
    const curve = new CubicBezierCurve2(
        vec2Copy(path.currentPoint),
        vec2From(aCP1x, aCP1y),
        vec2From(aCP2x, aCP2y),
        vec2From(aX, aY)
    );

    path.curves.push(curve);

    vec2From(aX, aY, path.currentPoint);

    return path;
}

/**
 * 追加一条经过给定点列的样条曲线（原 `Path2.splineThru`）。
 *
 * @param path 二维路径
 * @param pts 中间点列（至少 1 个；空数组会因 `pts[pts.length - 1]` 而抛 TypeError，与原实现一致）
 */
export function path2SplineThru(path: Path2, pts: Vector2Like[]): Path2
{
    const npts = [vec2Copy(path.currentPoint)].concat(pts);

    const curve = new SplineCurve2(npts);

    path.curves.push(curve);

    vec2Copy(pts[pts.length - 1], path.currentPoint);

    return path;
}

/**
 * 以当前点为圆心偏移追加圆弧（原 `Path2.arc`）。
 *
 * @param path 二维路径
 * @param aX 圆心横坐标偏移
 * @param aY 圆心纵坐标偏移
 * @param aRadius 半径
 * @param aStartAngle 起始角
 * @param aEndAngle 结束角
 * @param aClockwise 是否顺时针
 */
export function path2Arc(path: Path2, aX = 0, aY = 0, aRadius = 1, aStartAngle = 0, aEndAngle = 2 * Math.PI, aClockwise = false): Path2
{
    const x0 = path.currentPoint.x;
    const y0 = path.currentPoint.y;

    path2AbsArc(path, aX + x0, aY + y0, aRadius,
        aStartAngle, aEndAngle, aClockwise);

    return path;
}

/**
 * 追加绝对坐标圆弧（原 `Path2.absarc`）。
 *
 * @param path 二维路径
 * @param aX 圆心横坐标
 * @param aY 圆心纵坐标
 * @param aRadius 半径
 * @param aStartAngle 起始角
 * @param aEndAngle 结束角
 * @param aClockwise 是否顺时针
 */
export function path2AbsArc(path: Path2, aX = 0, aY = 0, aRadius = 1, aStartAngle = 0, aEndAngle = 2 * Math.PI, aClockwise = false): Path2
{
    path2AbsEllipse(path, aX, aY, aRadius, aRadius, aStartAngle, aEndAngle, aClockwise);

    return path;
}

/**
 * 以当前点为圆心偏移追加椭圆弧（原 `Path2.ellipse`）。
 *
 * @param path 二维路径
 * @param aX 圆心横坐标偏移
 * @param aY 圆心纵坐标偏移
 * @param xRadius 横半径
 * @param yRadius 纵半径
 * @param aStartAngle 起始角
 * @param aEndAngle 结束角
 * @param aClockwise 是否顺时针
 * @param aRotation 旋转角
 */
export function path2Ellipse(path: Path2, aX = 0, aY = 0, xRadius = 1, yRadius = 1, aStartAngle = 0, aEndAngle = 2 * Math.PI, aClockwise = false, aRotation = 0): Path2
{
    const x0 = path.currentPoint.x;
    const y0 = path.currentPoint.y;

    path2AbsEllipse(path, aX + x0, aY + y0, xRadius, yRadius, aStartAngle, aEndAngle, aClockwise, aRotation);

    return path;
}

/**
 * 追加绝对坐标椭圆弧（原 `Path2.absellipse`）。
 *
 * 若路径上已有曲线且椭圆起点与当前点不重合，会先补一条直线接上。
 *
 * @param path 二维路径
 * @param aX 圆心横坐标
 * @param aY 圆心纵坐标
 * @param xRadius 横半径
 * @param yRadius 纵半径
 * @param aStartAngle 起始角
 * @param aEndAngle 结束角
 * @param aClockwise 是否顺时针
 * @param aRotation 旋转角
 */
export function path2AbsEllipse(path: Path2, aX = 0, aY = 0, xRadius = 1, yRadius = 1, aStartAngle = 0, aEndAngle = 2 * Math.PI, aClockwise = false, aRotation = 0): Path2
{
    const curve = new EllipseCurve2(aX, aY, xRadius, yRadius, aStartAngle, aEndAngle, aClockwise, aRotation);

    if (path.curves.length > 0)
    {
        // if a previous curve is present, attempt to join
        const firstPoint = curve.getPoint(0)!;

        if (!vec2Equals(firstPoint, path.currentPoint))
        {
            path.lineTo(firstPoint.x, firstPoint.y);
        }
    }

    path.curves.push(curve);

    const lastPoint = curve.getPoint(1)!;

    vec2Copy(lastPoint, path.currentPoint);

    return path;
}

/**
 * `new Path2(points?)` 的替代品：在 `curvePathDefault()` 的对象字面量上追加路径字段与方法。
 *
 * 字段默认值与原 class 一致（`currentPoint: { x: 0, y: 0 }`，传了 `points` 时执行 `fromPoints`）。
 */
export function path2Default(points?: Vector2Like[]): Path2
{
    const path = curvePathDefault<Vector2Like>() as unknown as Path2;

    path.currentPoint = { x: 0, y: 0 };
    path.fromPoints = (pts: Vector2Like[]) => path2FromPoints(path, pts);
    path.moveTo = (x: number, y: number) => path2MoveTo(path, x, y);
    path.lineTo = (x: number, y: number) => path2LineTo(path, x, y);
    path.quadraticCurveTo = (aCPx: number, aCPy: number, aX: number, aY: number) => path2QuadraticCurveTo(path, aCPx, aCPy, aX, aY);
    path.bezierCurveTo = (aCP1x: number, aCP1y: number, aCP2x: number, aCP2y: number, aX: number, aY: number) => path2BezierCurveTo(path, aCP1x, aCP1y, aCP2x, aCP2y, aX, aY);
    path.splineThru = (pts: Vector2Like[]) => path2SplineThru(path, pts);
    path.arc = (aX?: number, aY?: number, aRadius?: number, aStartAngle?: number, aEndAngle?: number, aClockwise?: boolean) => path2Arc(path, aX, aY, aRadius, aStartAngle, aEndAngle, aClockwise);
    path.absarc = (aX?: number, aY?: number, aRadius?: number, aStartAngle?: number, aEndAngle?: number, aClockwise?: boolean) => path2AbsArc(path, aX, aY, aRadius, aStartAngle, aEndAngle, aClockwise);
    path.ellipse = (aX?: number, aY?: number, xRadius?: number, yRadius?: number, aStartAngle?: number, aEndAngle?: number, aClockwise?: boolean, aRotation?: number) => path2Ellipse(path, aX, aY, xRadius, yRadius, aStartAngle, aEndAngle, aClockwise, aRotation);
    path.absellipse = (aX?: number, aY?: number, xRadius?: number, yRadius?: number, aStartAngle?: number, aEndAngle?: number, aClockwise?: boolean, aRotation?: number) => path2AbsEllipse(path, aX, aY, xRadius, yRadius, aStartAngle, aEndAngle, aClockwise, aRotation);

    if (points)
    {
        path.fromPoints(points);
    }

    return path;
}
