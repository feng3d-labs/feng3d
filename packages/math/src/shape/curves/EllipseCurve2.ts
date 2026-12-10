import type { Vector2Like, WritableVector2Like } from '../../geom/vector2';
import { vec2From } from '../../geom/vector2';
import type { Curve } from '../core/curve';
import { curveInitBase } from '../core/curve';

/** 批 D 过渡：把基类方法面并进类类型（运行时由构造函数里的 `curveInitBase` 补齐）。 */
export interface EllipseCurve2 extends Curve<Vector2Like> { }

export class EllipseCurve2
{
    aX: number;
    aY: number;
    xRadius: number;
    yRadius: number;
    aStartAngle: number;
    aEndAngle: number;
    aClockwise: boolean;
    aRotation: number;

    constructor(aX = 0, aY = 0, xRadius = 1, yRadius = 1, aStartAngle = 0, aEndAngle = 2 * Math.PI, aClockwise = false, aRotation = 0)
    {
        curveInitBase(this);

        this.aX = aX;
        this.aY = aY;

        this.xRadius = xRadius;
        this.yRadius = yRadius;

        this.aStartAngle = aStartAngle;
        this.aEndAngle = aEndAngle;

        this.aClockwise = aClockwise;

        this.aRotation = aRotation;
    }

    getResolution(divisions: number): number
    {
        return divisions * 2;
    }

    getPoint(t: number, optionalTarget: WritableVector2Like = { x: 0, y: 0 }): WritableVector2Like
    {
        const point = optionalTarget;

        const twoPi = Math.PI * 2;
        let deltaAngle = this.aEndAngle - this.aStartAngle;
        const samePoints = Math.abs(deltaAngle) < Number.EPSILON;

        // ensures that deltaAngle is 0 .. 2 PI
        while (deltaAngle < 0) deltaAngle += twoPi;
        while (deltaAngle > twoPi) deltaAngle -= twoPi;

        if (deltaAngle < Number.EPSILON)
        {
            if (samePoints)
            {
                deltaAngle = 0;
            }
            else
            {
                deltaAngle = twoPi;
            }
        }

        if (this.aClockwise === true && !samePoints)
        {
            if (deltaAngle === twoPi)
            {
                deltaAngle = -twoPi;
            }
            else
            {
                deltaAngle = deltaAngle - twoPi;
            }
        }

        const angle = this.aStartAngle + (t * deltaAngle);
        let x = this.aX + (this.xRadius * Math.cos(angle));
        let y = this.aY + (this.yRadius * Math.sin(angle));

        if (this.aRotation !== 0)
        {
            const cos = Math.cos(this.aRotation);
            const sin = Math.sin(this.aRotation);

            const tx = x - this.aX;
            const ty = y - this.aY;

            // Rotate the point about the center of the ellipse.
            x = (tx * cos) - (ty * sin) + this.aX;
            y = (tx * sin) + (ty * cos) + this.aY;
        }
        vec2From(x, y, point);

        return point;
    }
}
