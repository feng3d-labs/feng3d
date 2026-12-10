import type { Vector3Like, WritableVector3Like } from '../../geom/vector3';
import { vec3Add, vec3Copy, vec3ScaleNumber, vec3Sub } from '../../geom/vector3';
import type { Curve } from '../core/curve';
import { curveAttachBaseApi } from '../core/curve';

/**
 * 三维直线曲线的只读数据。
 *
 * 实例行为由 {@link lineCurve3} 装配；算法集中在 `lineCurve3*` 模块函数中。
 */
export interface LineCurve3Like
{
    readonly __type__: 'LineCurve3';
    readonly v1: Vector3Like;
    readonly v2: Vector3Like;
}

/** 三维直线曲线的兼容视图（数据 + 原实例方法面）。 */
export type LineCurve3 = LineCurve3Like & Curve<Vector3Like>;

/**
 * 取三维直线曲线的分段数。
 *
 * @param _divisions 调用方建议的分段数
 */
export function lineCurve3GetResolution(_divisions: number): number
{
    return 1;
}

/**
 * 取三维直线曲线在参数 `t` 处的点。
 *
 * @param curve 曲线数据
 * @param t 曲线参数
 * @param optionalTarget 可复用的输出点
 */
export function lineCurve3GetPoint(curve: LineCurve3Like, t: number, optionalTarget: WritableVector3Like = { x: 0, y: 0, z: 0 }): WritableVector3Like
{
    const point = optionalTarget;

    if (t === 1)
    {
        vec3Copy(curve.v2, point);
    }
    else
    {
        vec3Copy(curve.v2, point);
        vec3Sub(point, curve.v1, point);
        vec3ScaleNumber(point, t, point);
        vec3Add(point, curve.v1, point);
    }

    return point;
}

/**
 * 取三维直线曲线在弧长参数 `u` 处的点。
 *
 * 直线曲线的弧长参数与普通参数一致，因此直接转调 `lineCurve3GetPoint`。
 */
export function lineCurve3GetPointAt(curve: LineCurve3Like, u: number, optionalTarget: WritableVector3Like = { x: 0, y: 0, z: 0 }): WritableVector3Like
{
    return lineCurve3GetPoint(curve, u, optionalTarget);
}

/**
 * 创建三维直线曲线的兼容对象。
 *
 * @param v1 起点（缺省原点）
 * @param v2 终点（缺省原点）
 */
export function lineCurve3(v1: Vector3Like = { x: 0, y: 0, z: 0 }, v2: Vector3Like = { x: 0, y: 0, z: 0 }): LineCurve3
{
    const data: LineCurve3Like = { __type__: 'LineCurve3', v1, v2 };
    const curve = {
        arcLengthDivisions: 200,
        needsUpdate: false,
        cacheArcLengths: undefined,
        get __type__() { return data.__type__; },
        get v1() { return data.v1; },
        get v2() { return data.v2; },
        getResolution(divisions: number) { return lineCurve3GetResolution(divisions); },
        getPoint(t: number, optionalTarget?: WritableVector3Like) { return lineCurve3GetPoint(data, t, optionalTarget); },
    } as LineCurve3;

    curveAttachBaseApi(curve);
    curve.getPointAt = (u, optionalTarget) => lineCurve3GetPointAt(data, u, optionalTarget);

    return curve;
}
