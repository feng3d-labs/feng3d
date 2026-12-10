import type { ArcCurve2 } from './EllipseCurve2';
import { ellipseCurve2 } from './EllipseCurve2';

/**
 * 创建二维圆弧曲线的兼容对象。
 *
 * 圆弧是 X/Y 半径相同的椭圆；类型判别保留为 `ArcCurve2`，算法复用椭圆纯函数。
 *
 * @param aX 圆心 X
 * @param aY 圆心 Y
 * @param aRadius 半径
 * @param aStartAngle 起始角
 * @param aEndAngle 结束角
 * @param aClockwise 是否顺时针
 */
export function arcCurve2(
    aX = 0,
    aY = 0,
    aRadius = 1,
    aStartAngle = 0,
    aEndAngle = 2 * Math.PI,
    aClockwise = false,
): ArcCurve2
{
    const curve = ellipseCurve2(aX, aY, aRadius, aRadius, aStartAngle, aEndAngle, aClockwise);

    return Object.defineProperty(curve, '__type__', { value: 'ArcCurve2', enumerable: true }) as unknown as ArcCurve2;
}
