import type { Vector2Like, WritableVector2Like } from '../../geom/vector2';
import { vec2From } from '../../geom/vector2';
import type { Curve } from '../core/curve';
import { curveAttachBaseApi } from '../core/curve';

interface EllipseCurve2Shape
{
    readonly aX: number;
    readonly aY: number;
    readonly xRadius: number;
    readonly yRadius: number;
    readonly aStartAngle: number;
    readonly aEndAngle: number;
    readonly aClockwise: boolean;
    readonly aRotation: number;
}

/** 二维椭圆曲线的只读数据。 */
export interface EllipseCurve2Like extends EllipseCurve2Shape
{
    readonly __type__: 'EllipseCurve2';
}

/** 圆弧曲线的只读数据；除类型判别外与椭圆曲线一致。 */
export type ArcCurve2Like = EllipseCurve2Shape & { readonly __type__: 'ArcCurve2' };

/** 二维椭圆曲线的兼容视图。 */
export type EllipseCurve2 = EllipseCurve2Like & Curve<Vector2Like>;

/** 圆弧曲线的兼容视图。 */
export type ArcCurve2 = ArcCurve2Like & Curve<Vector2Like>;

/**
 * 取椭圆曲线的细分段数。
 *
 * @param divisions 调用方建议的分段数
 */
export function ellipseCurve2GetResolution(divisions: number): number
{
    return divisions * 2;
}

/**
 * 取椭圆曲线在参数 `t` 处的点。
 *
 * @param curve 曲线数据
 * @param t 曲线参数
 * @param optionalTarget 可复用的输出点
 */
export function ellipseCurve2GetPoint(curve: EllipseCurve2Shape, t: number, optionalTarget: WritableVector2Like = { x: 0, y: 0 }): WritableVector2Like
{
    const point = optionalTarget;
    const twoPi = Math.PI * 2;
    let deltaAngle = curve.aEndAngle - curve.aStartAngle;
    const samePoints = Math.abs(deltaAngle) < Number.EPSILON;

    while (deltaAngle < 0) deltaAngle += twoPi;
    while (deltaAngle > twoPi) deltaAngle -= twoPi;

    if (deltaAngle < Number.EPSILON)
    {
        deltaAngle = samePoints ? 0 : twoPi;
    }

    if (curve.aClockwise === true && !samePoints)
    {
        deltaAngle = deltaAngle === twoPi ? -twoPi : deltaAngle - twoPi;
    }

    const angle = curve.aStartAngle + (t * deltaAngle);
    let x = curve.aX + (curve.xRadius * Math.cos(angle));
    let y = curve.aY + (curve.yRadius * Math.sin(angle));

    if (curve.aRotation !== 0)
    {
        const cos = Math.cos(curve.aRotation);
        const sin = Math.sin(curve.aRotation);
        const tx = x - curve.aX;
        const ty = y - curve.aY;

        x = (tx * cos) - (ty * sin) + curve.aX;
        y = (tx * sin) + (ty * cos) + curve.aY;
    }

    return vec2From(x, y, point);
}

function ellipseCurve2Create(curve: EllipseCurve2Like | ArcCurve2Like): EllipseCurve2 | ArcCurve2
{
    const result = {
        arcLengthDivisions: 200,
        needsUpdate: false,
        cacheArcLengths: undefined,
        get __type__() { return curve.__type__; },
        get aX() { return curve.aX; },
        get aY() { return curve.aY; },
        get xRadius() { return curve.xRadius; },
        get yRadius() { return curve.yRadius; },
        get aStartAngle() { return curve.aStartAngle; },
        get aEndAngle() { return curve.aEndAngle; },
        get aClockwise() { return curve.aClockwise; },
        get aRotation() { return curve.aRotation; },
        getResolution(divisions: number) { return ellipseCurve2GetResolution(divisions); },
        getPoint(t: number, optionalTarget?: WritableVector2Like) { return ellipseCurve2GetPoint(curve, t, optionalTarget); },
    } as EllipseCurve2 | ArcCurve2;

    return curveAttachBaseApi(result);
}

/**
 * 创建二维椭圆曲线的兼容对象。
 *
 * @param aX 中心 X
 * @param aY 中心 Y
 * @param xRadius X 半径
 * @param yRadius Y 半径
 * @param aStartAngle 起始角
 * @param aEndAngle 结束角
 * @param aClockwise 是否顺时针
 * @param aRotation 旋转角
 */
export function ellipseCurve2(
    aX = 0,
    aY = 0,
    xRadius = 1,
    yRadius = 1,
    aStartAngle = 0,
    aEndAngle = 2 * Math.PI,
    aClockwise = false,
    aRotation = 0,
): EllipseCurve2
{
    return ellipseCurve2Create({
        __type__: 'EllipseCurve2',
        aX,
        aY,
        xRadius,
        yRadius,
        aStartAngle,
        aEndAngle,
        aClockwise,
        aRotation,
    }) as EllipseCurve2;
}
