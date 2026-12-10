import type { Vector2Like, WritableVector2Like } from '../../geom/vector2';
import { vec2From } from '../../geom/vector2';
import type { Curve } from '../core/curve';
import { curveAttachBaseApi } from '../core/curve';
import { interpolationsCubicBezier } from '../core/interpolations';

/** 二维三次贝塞尔曲线的只读数据。 */
export interface CubicBezierCurve2Like
{
    readonly __type__: 'CubicBezierCurve2';
    readonly v0: Vector2Like;
    readonly v1: Vector2Like;
    readonly v2: Vector2Like;
    readonly v3: Vector2Like;
}

/** 二维三次贝塞尔曲线的兼容视图。 */
export type CubicBezierCurve2 = CubicBezierCurve2Like & Curve<Vector2Like>;

/**
 * 取二维三次贝塞尔曲线在参数 `t` 处的点。
 *
 * @param curve 曲线数据
 * @param t 曲线参数
 * @param optionalTarget 可复用的输出点
 */
export function cubicBezierCurve2GetPoint(curve: CubicBezierCurve2Like, t: number, optionalTarget: WritableVector2Like = { x: 0, y: 0 }): WritableVector2Like
{
    const point = optionalTarget;

    vec2From(
        interpolationsCubicBezier(t, curve.v0.x, curve.v1.x, curve.v2.x, curve.v3.x),
        interpolationsCubicBezier(t, curve.v0.y, curve.v1.y, curve.v2.y, curve.v3.y),
        point
    );

    return point;
}

/**
 * 创建二维三次贝塞尔曲线的兼容对象。
 *
 * @param v0 起点（缺省原点）
 * @param v1 第一控制点（缺省原点）
 * @param v2 第二控制点（缺省原点）
 * @param v3 终点（缺省原点）
 */
export function cubicBezierCurve2(
    v0: Vector2Like = { x: 0, y: 0 },
    v1: Vector2Like = { x: 0, y: 0 },
    v2: Vector2Like = { x: 0, y: 0 },
    v3: Vector2Like = { x: 0, y: 0 },
): CubicBezierCurve2
{
    const data: CubicBezierCurve2Like = { __type__: 'CubicBezierCurve2', v0, v1, v2, v3 };
    const curve = {
        arcLengthDivisions: 200,
        needsUpdate: false,
        cacheArcLengths: undefined,
        get __type__() { return data.__type__; },
        get v0() { return data.v0; },
        get v1() { return data.v1; },
        get v2() { return data.v2; },
        get v3() { return data.v3; },
        getResolution(divisions: number) { return divisions; },
        getPoint(t: number, optionalTarget?: WritableVector2Like) { return cubicBezierCurve2GetPoint(data, t, optionalTarget); },
    } as CubicBezierCurve2;

    return curveAttachBaseApi(curve);
}
