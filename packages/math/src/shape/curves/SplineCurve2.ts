import type { Vector2Like, WritableVector2Like } from '../../geom/vector2';
import { vec2From } from '../../geom/vector2';
import type { Curve } from '../core/curve';
import { curveAttachBaseApi } from '../core/curve';
import { interpolationsCatmullRom } from '../core/interpolations';

/** 二维 Catmull-Rom 样条曲线的只读数据。 */
export interface SplineCurve2Like
{
    readonly __type__: 'SplineCurve2';
    readonly points: readonly Vector2Like[];
}

/** 二维 Catmull-Rom 样条曲线的兼容视图。 */
export type SplineCurve2 = SplineCurve2Like & Curve<Vector2Like>;

/**
 * 取样条曲线的细分段数。
 *
 * @param divisions 调用方建议的分段数
 * @param pointCount 控制点数量
 */
export function splineCurve2GetResolution(divisions: number, pointCount: number): number
{
    return divisions * pointCount;
}

/**
 * 取二维样条曲线在参数 `t` 处的点。
 *
 * @param curve 曲线数据
 * @param t 曲线参数
 * @param optionalTarget 可复用的输出点
 */
export function splineCurve2GetPoint(curve: SplineCurve2Like, t: number, optionalTarget: WritableVector2Like = { x: 0, y: 0 }): WritableVector2Like
{
    const point = optionalTarget;
    const points = curve.points;
    const p = (points.length - 1) * t;
    const intPoint = Math.floor(p);
    const weight = p - intPoint;
    const p0 = points[intPoint === 0 ? intPoint : intPoint - 1];
    const p1 = points[intPoint];
    const p2 = points[intPoint > points.length - 2 ? points.length - 1 : intPoint + 1];
    const p3 = points[intPoint > points.length - 3 ? points.length - 1 : intPoint + 2];

    vec2From(
        interpolationsCatmullRom(weight, p0.x, p1.x, p2.x, p3.x),
        interpolationsCatmullRom(weight, p0.y, p1.y, p2.y, p3.y),
        point
    );

    return point;
}

/**
 * 创建二维 Catmull-Rom 样条曲线的兼容对象。
 *
 * @param points 控制点（缺省空数组）
 */
export function splineCurve2(points: readonly Vector2Like[] = []): SplineCurve2
{
    const data: SplineCurve2Like = { __type__: 'SplineCurve2', points };
    const curve = {
        arcLengthDivisions: 200,
        needsUpdate: false,
        cacheArcLengths: undefined,
        get __type__() { return data.__type__; },
        get points() { return data.points; },
        getResolution(divisions: number) { return splineCurve2GetResolution(divisions, data.points.length); },
        getPoint(t: number, optionalTarget?: WritableVector2Like) { return splineCurve2GetPoint(data, t, optionalTarget); },
    } as SplineCurve2;

    return curveAttachBaseApi(curve);
}
