import type { Vector2Like, WritableVector2Like } from '../../geom/vector2';
import { vec2Add, vec2Copy, vec2Normalize, vec2ScaleNumber, vec2Sub } from '../../geom/vector2';
import type { Curve } from '../core/curve';
import { curveAttachBaseApi } from '../core/curve';

/**
 * 二维直线曲线的只读数据。
 *
 * 实例行为由 {@link lineCurve2} 装配；算法集中在 `lineCurve2*` 模块函数中。
 */
export interface LineCurve2Like
{
    readonly __type__: 'LineCurve2';
    readonly v1: Vector2Like;
    readonly v2: Vector2Like;
}

/** 二维直线曲线的兼容视图（数据 + 原实例方法面）。 */
export type LineCurve2 = LineCurve2Like & Curve<Vector2Like>;

/**
 * 取二维直线曲线的分段数。
 *
 * @param _divisions 调用方建议的分段数
 */
export function lineCurve2GetResolution(_divisions: number): number
{
    return 1;
}

/**
 * 取二维直线曲线在参数 `t` 处的点。
 *
 * @param curve 曲线数据
 * @param t 曲线参数
 * @param optionalTarget 可复用的输出点
 */
export function lineCurve2GetPoint(curve: LineCurve2Like, t: number, optionalTarget: WritableVector2Like = { x: 0, y: 0 }): WritableVector2Like
{
    const point = optionalTarget;

    if (t === 1)
    {
        vec2Copy(curve.v2, point);
    }
    else
    {
        vec2Copy(curve.v2, point);
        vec2Sub(point, curve.v1, point);
        vec2ScaleNumber(point, t, point);
        vec2Add(point, curve.v1, point);
    }

    return point;
}

/**
 * 取二维直线曲线在弧长参数 `u` 处的点。
 *
 * 直线曲线的弧长参数与普通参数一致，因此直接转调 `lineCurve2GetPoint`。
 */
export function lineCurve2GetPointAt(curve: LineCurve2Like, u: number, optionalTarget: WritableVector2Like = { x: 0, y: 0 }): WritableVector2Like
{
    return lineCurve2GetPoint(curve, u, optionalTarget);
}

/**
 * 取二维直线曲线的单位切向量。
 *
 * @param curve 曲线数据
 * @param _t 曲线参数（直线处处相同）
 * @param optionalTarget 可复用的输出点
 */
export function lineCurve2GetTangent(curve: LineCurve2Like, _t: number, optionalTarget: WritableVector2Like = { x: 0, y: 0 }): WritableVector2Like
{
    const tangent = optionalTarget;

    vec2Copy(curve.v2, tangent);
    vec2Sub(tangent, curve.v1, tangent);
    vec2Normalize(tangent, tangent);

    return tangent;
}

/**
 * 创建二维直线曲线的兼容对象。
 *
 * @param v1 起点（缺省原点）
 * @param v2 终点（缺省原点）
 */
export function lineCurve2(v1: Vector2Like = { x: 0, y: 0 }, v2: Vector2Like = { x: 0, y: 0 }): LineCurve2
{
    const data: LineCurve2Like = { __type__: 'LineCurve2', v1, v2 };
    const curve = {
        arcLengthDivisions: 200,
        needsUpdate: false,
        cacheArcLengths: undefined,
        get __type__() { return data.__type__; },
        get v1() { return data.v1; },
        get v2() { return data.v2; },
        getResolution(divisions: number) { return lineCurve2GetResolution(divisions); },
        getPoint(t: number, optionalTarget?: WritableVector2Like) { return lineCurve2GetPoint(data, t, optionalTarget); },
    } as LineCurve2;

    curveAttachBaseApi(curve);
    curve.getPointAt = (u, optionalTarget) => lineCurve2GetPointAt(data, u, optionalTarget);
    curve.getTangent = (t, optionalTarget) => lineCurve2GetTangent(data, t, optionalTarget);

    return curve;
}
