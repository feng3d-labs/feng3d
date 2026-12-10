import type { Vector3Like, WritableVector3Like } from '../../geom/vector3';
import { vec3From } from '../../geom/vector3';
import type { Curve } from '../core/curve';
import { curveAttachBaseApi } from '../core/curve';
import { interpolationsCubicBezier } from '../core/interpolations';

/** 三维三次贝塞尔曲线的只读数据。 */
export interface CubicBezierCurve3Like
{
    readonly __type__: 'CubicBezierCurve3';
    readonly v0: Vector3Like;
    readonly v1: Vector3Like;
    readonly v2: Vector3Like;
    readonly v3: Vector3Like;
}

/** 三维三次贝塞尔曲线的兼容视图。 */
export type CubicBezierCurve3 = CubicBezierCurve3Like & Curve<Vector3Like>;

/**
 * 取三维三次贝塞尔曲线在参数 `t` 处的点。
 *
 * @param curve 曲线数据
 * @param t 曲线参数
 * @param optionalTarget 可复用的输出点
 */
export function cubicBezierCurve3GetPoint(curve: CubicBezierCurve3Like, t: number, optionalTarget: WritableVector3Like = { x: 0, y: 0, z: 0 }): WritableVector3Like
{
    const point = optionalTarget;

    vec3From(
        interpolationsCubicBezier(t, curve.v0.x, curve.v1.x, curve.v2.x, curve.v3.x),
        interpolationsCubicBezier(t, curve.v0.y, curve.v1.y, curve.v2.y, curve.v3.y),
        interpolationsCubicBezier(t, curve.v0.z, curve.v1.z, curve.v2.z, curve.v3.z),
        point
    );

    return point;
}

/**
 * 创建三维三次贝塞尔曲线的兼容对象。
 *
 * @param v0 起点（缺省原点）
 * @param v1 第一控制点（缺省原点）
 * @param v2 第二控制点（缺省原点）
 * @param v3 终点（缺省原点）
 */
export function cubicBezierCurve3(
    v0: Vector3Like = { x: 0, y: 0, z: 0 },
    v1: Vector3Like = { x: 0, y: 0, z: 0 },
    v2: Vector3Like = { x: 0, y: 0, z: 0 },
    v3: Vector3Like = { x: 0, y: 0, z: 0 },
): CubicBezierCurve3
{
    const data: CubicBezierCurve3Like = { __type__: 'CubicBezierCurve3', v0, v1, v2, v3 };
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
        getPoint(t: number, optionalTarget?: WritableVector3Like) { return cubicBezierCurve3GetPoint(data, t, optionalTarget); },
    } as CubicBezierCurve3;

    return curveAttachBaseApi(curve);
}
