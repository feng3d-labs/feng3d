import type { Vector2Like, WritableVector2Like } from '../../geom/vector2';
import { vec2From } from '../../geom/vector2';
import type { Curve } from '../core/curve';
import { curveInitBase } from '../core/curve';
import { interpolationsCubicBezier } from '../core/interpolations';

/** 批 D 过渡：把基类方法面并进类类型（运行时由构造函数里的 `curveInitBase` 补齐）。 */
export interface CubicBezierCurve2 extends Curve<Vector2Like> { }

export class CubicBezierCurve2
{
    v0: Vector2Like;
    v1: Vector2Like;
    v2: Vector2Like;
    v3: Vector2Like;

    constructor(v0: Vector2Like = { x: 0, y: 0 }, v1: Vector2Like = { x: 0, y: 0 }, v2: Vector2Like = { x: 0, y: 0 }, v3: Vector2Like = { x: 0, y: 0 })
    {
        curveInitBase(this);

        this.v0 = v0;
        this.v1 = v1;
        this.v2 = v2;
        this.v3 = v3;
    }

    getPoint(t: number, optionalTarget: WritableVector2Like = { x: 0, y: 0 }): WritableVector2Like
    {
        const point = optionalTarget;

        const v0 = this.v0;
        const v1 = this.v1;
        const v2 = this.v2;
        const v3 = this.v3;

        vec2From(
            interpolationsCubicBezier(t, v0.x, v1.x, v2.x, v3.x),
            interpolationsCubicBezier(t, v0.y, v1.y, v2.y, v3.y),
            point
        );

        return point;
    }
}
