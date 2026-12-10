import type { Vector3Like, WritableVector3Like } from '../../geom/vector3';
import { vec3DistanceSquared, vec3From } from '../../geom/vector3';
import type { Curve } from '../core/curve';
import { curveAttachBaseApi } from '../core/curve';

/** 三维 Catmull-Rom 曲线的只读数据。 */
export interface CatmullRomCurve3Like
{
    readonly __type__: 'CatmullRomCurve3';
    readonly points: readonly Vector3Like[];
    readonly closed: boolean;
    readonly curveType: string;
    readonly tension: number;
}

/** 三维 Catmull-Rom 曲线的兼容视图。 */
export type CatmullRomCurve3 = CatmullRomCurve3Like & Curve<Vector3Like>;

function cubicPolynomial(x0: number, x1: number, t0: number, t1: number, t: number): number
{
    const c0 = x0;
    const c1 = t0;
    const c2 = (-3 * x0) + (3 * x1) - (2 * t0) - t1;
    const c3 = (2 * x0) - (2 * x1) + t0 + t1;
    const t2 = t * t;
    const t3 = t2 * t;

    return c0 + (c1 * t) + (c2 * t2) + (c3 * t3);
}

function cubicPolynomialCatmullRom(x0: number, x1: number, x2: number, x3: number, tension: number, t: number): number
{
    return cubicPolynomial(x1, x2, tension * (x2 - x0), tension * (x3 - x1), t);
}

function cubicPolynomialNonuniform(
    x0: number,
    x1: number,
    x2: number,
    x3: number,
    dt0: number,
    dt1: number,
    dt2: number,
    t: number,
): number
{
    let t1 = ((x1 - x0) / dt0) - ((x2 - x0) / (dt0 + dt1)) + ((x2 - x1) / dt1);
    let t2 = ((x2 - x1) / dt1) - ((x3 - x1) / (dt1 + dt2)) + ((x3 - x2) / dt2);

    t1 *= dt1;
    t2 *= dt1;

    return cubicPolynomial(x1, x2, t1, t2, t);
}

/**
 * 取三维 Catmull-Rom 曲线在参数 `t` 处的点。
 *
 * @param curve 曲线数据
 * @param t 曲线参数
 * @param optionalTarget 可复用的输出点
 */
export function catmullRomCurve3GetPoint(curve: CatmullRomCurve3Like, t: number, optionalTarget: WritableVector3Like = { x: 0, y: 0, z: 0 }): WritableVector3Like
{
    const point = optionalTarget;
    const points = curve.points;
    const length = points.length;
    const p = (length - (curve.closed ? 0 : 1)) * t;
    let intPoint = Math.floor(p);
    let weight = p - intPoint;

    if (curve.closed)
    {
        intPoint += intPoint > 0 ? 0 : (Math.floor(Math.abs(intPoint) / length) + 1) * length;
    }
    else if (weight === 0 && intPoint === length - 1)
    {
        intPoint = length - 2;
        weight = 1;
    }

    let p0: Vector3Like;
    let p3: Vector3Like;

    if (curve.closed || intPoint > 0)
    {
        p0 = points[(intPoint - 1) % length];
    }
    else
    {
        p0 = {
            x: (2 * points[0].x) - points[1].x,
            y: (2 * points[0].y) - points[1].y,
            z: (2 * points[0].z) - points[1].z,
        };
    }

    const p1 = points[intPoint % length];
    const p2 = points[(intPoint + 1) % length];

    if (curve.closed || intPoint + 2 < length)
    {
        p3 = points[(intPoint + 2) % length];
    }
    else
    {
        p3 = {
            x: (2 * points[length - 1].x) - points[length - 2].x,
            y: (2 * points[length - 1].y) - points[length - 2].y,
            z: (2 * points[length - 1].z) - points[length - 2].z,
        };
    }

    if (curve.curveType === 'centripetal' || curve.curveType === 'chordal')
    {
        const power = curve.curveType === 'chordal' ? 0.5 : 0.25;
        let dt0 = Math.pow(vec3DistanceSquared(p0, p1), power);
        let dt1 = Math.pow(vec3DistanceSquared(p1, p2), power);
        let dt2 = Math.pow(vec3DistanceSquared(p2, p3), power);

        if (dt1 < 1e-4) dt1 = 1.0;
        if (dt0 < 1e-4) dt0 = dt1;
        if (dt2 < 1e-4) dt2 = dt1;

        return vec3From(
            cubicPolynomialNonuniform(p0.x, p1.x, p2.x, p3.x, dt0, dt1, dt2, weight),
            cubicPolynomialNonuniform(p0.y, p1.y, p2.y, p3.y, dt0, dt1, dt2, weight),
            cubicPolynomialNonuniform(p0.z, p1.z, p2.z, p3.z, dt0, dt1, dt2, weight),
            point,
        );
    }

    if (curve.curveType === 'catmullrom')
    {
        return vec3From(
            cubicPolynomialCatmullRom(p0.x, p1.x, p2.x, p3.x, curve.tension, weight),
            cubicPolynomialCatmullRom(p0.y, p1.y, p2.y, p3.y, curve.tension, weight),
            cubicPolynomialCatmullRom(p0.z, p1.z, p2.z, p3.z, curve.tension, weight),
            point,
        );
    }

    throw new Error(`CatmullRomCurve3: unsupported curveType "${curve.curveType}"`);
}

/**
 * 创建三维 Catmull-Rom 曲线的兼容对象。
 *
 * @param points 控制点（缺省空数组）
 * @param closed 是否闭合
 * @param curveType `centripetal` / `chordal` / `catmullrom`
 * @param tension `catmullrom` 的张力
 */
export function catmullRomCurve3(
    points: readonly Vector3Like[] = [],
    closed = false,
    curveType = 'centripetal',
    tension = 0.5,
): CatmullRomCurve3
{
    const data: CatmullRomCurve3Like = { __type__: 'CatmullRomCurve3', points, closed, curveType, tension };
    const curve = {
        arcLengthDivisions: 200,
        needsUpdate: false,
        cacheArcLengths: undefined,
        get __type__() { return data.__type__; },
        get points() { return data.points; },
        get closed() { return data.closed; },
        get curveType() { return data.curveType; },
        get tension() { return data.tension; },
        getResolution(divisions: number) { return divisions; },
        getPoint(t: number, optionalTarget?: WritableVector3Like) { return catmullRomCurve3GetPoint(data, t, optionalTarget); },
    } as CatmullRomCurve3;

    return curveAttachBaseApi(curve);
}
