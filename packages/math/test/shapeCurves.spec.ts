import { describe, expect, it } from 'vitest';
import {
    arcCurve2,
    cubicBezierCurve2,
    cubicBezierCurve2GetPoint,
    cubicBezierCurve3,
    ellipseCurve2,
    ellipseCurve2GetPoint,
    lineCurve2,
    lineCurve2GetPoint,
    lineCurve3,
    quadraticBezierCurve2,
    quadraticBezierCurve2GetPoint,
    quadraticBezierCurve3,
    splineCurve2,
    splineCurve2GetPoint,
} from '@feng3d/math';

/**
 * `packages/math/src/shape/curves/` 下的曲线族（此前**行覆盖率 0%**）。
 *
 * 它们都是 `Curve<T>` 的子类，公开入口统一为 `getPoint(t, target?)`，是这一包里最适合单测的形态。
 *
 * 断言刻意选**数学上精确**的性质（贝塞尔有闭式公式、椭圆有半径界），而不是"不抛异常"：
 * - 二次贝塞尔：`B(0.5) = 0.25·v0 + 0.5·v1 + 0.25·v2`；
 * - 三次贝塞尔：`B(0.5) = (v0 + 3·v1 + 3·v2 + v3) / 8`；
 * - 椭圆：所有点到中心距离落在 `[min(rx,ry), max(rx,ry)]`，全周时首尾闭合。
 */

describe('直线与圆弧（math/shape/curves）', () =>
{
    it('二维直线的中点、终点与切向量', () =>
    {
        const curve = lineCurve2({ x: 0, y: 0 }, { x: 4, y: 2 });

        expect(curve.getPoint(0.5)).toEqual({ x: 2, y: 1 });
        expect(curve.getPoint(1)).toEqual({ x: 4, y: 2 });

        const tangent = curve.getTangent(0.5);

        expect(tangent.x).toBeCloseTo(2 / Math.sqrt(5), 10);
        expect(tangent.y).toBeCloseTo(1 / Math.sqrt(5), 10);
    });

    it('圆弧保留 ArcCurve2 判别，且 X/Y 半径相同', () =>
    {
        const curve = arcCurve2(2, 3, 4, 0, Math.PI * 2);
        const start = curve.getPoint(0);
        const quarter = curve.getPoint(0.25);

        expect(curve.__type__).toBe('ArcCurve2');
        expect(start).toEqual({ x: 6, y: 3 });
        expect(quarter.x).toBeCloseTo(2, 10);
        expect(quarter.y).toBeCloseTo(7, 10);
    });
});

describe('曲线数据接口与模块函数的等价性', () =>
{
    it('全部工厂暴露完整的数据读取面与分辨率方法', () =>
    {
        const line2 = lineCurve2({ x: 0, y: 0 }, { x: 1, y: 1 });
        const line3 = lineCurve3({ x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 });
        const quad2 = quadraticBezierCurve2({ x: 0, y: 0 }, { x: 1, y: 2 }, { x: 2, y: 0 });
        const quad3 = quadraticBezierCurve3({ x: 0, y: 0, z: 0 }, { x: 1, y: 2, z: 1 }, { x: 2, y: 0, z: 0 });
        const cubic2 = cubicBezierCurve2({ x: 0, y: 0 }, { x: 1, y: 2 }, { x: 2, y: 2 }, { x: 3, y: 0 });
        const cubic3 = cubicBezierCurve3({ x: 0, y: 0, z: 0 }, { x: 1, y: 2, z: 1 }, { x: 2, y: 2, z: 2 }, { x: 3, y: 0, z: 0 });
        const ellipse = ellipseCurve2(1, 2, 3, 4, 0, Math.PI, true, 0.5);
        const arc = arcCurve2(1, 2, 3, 0, Math.PI, false);
        const spline = splineCurve2([{ x: 0, y: 0 }, { x: 1, y: 2 }]);

        expect(line2.__type__).toBe('LineCurve2');
        expect(line2.v1).toEqual({ x: 0, y: 0 });
        expect(line2.v2).toEqual({ x: 1, y: 1 });
        expect(line2.arcLengthDivisions).toBe(200);
        expect(line2.needsUpdate).toBe(false);

        expect(line3.__type__).toBe('LineCurve3');
        expect(line3.v1.z).toBe(0);
        expect(line3.v2.z).toBe(1);
        expect(line3.getResolution(8)).toBe(1);

        expect(quad2.v0.y).toBe(0);
        expect(quad2.v1.y).toBe(2);
        expect(quad2.v2.x).toBe(2);
        expect(quad2.getResolution(8)).toBe(8);

        expect(quad3.v0.z).toBe(0);
        expect(quad3.v1.z).toBe(1);
        expect(quad3.v2.z).toBe(0);
        expect(quad3.getResolution(8)).toBe(8);

        expect(cubic2.v0.x).toBe(0);
        expect(cubic2.v1.x).toBe(1);
        expect(cubic2.v2.x).toBe(2);
        expect(cubic2.v3.x).toBe(3);
        expect(cubic2.getResolution(8)).toBe(8);

        expect(cubic3.v0.z).toBe(0);
        expect(cubic3.v1.z).toBe(1);
        expect(cubic3.v2.z).toBe(2);
        expect(cubic3.v3.z).toBe(0);
        expect(cubic3.getResolution(8)).toBe(8);

        expect(ellipse.__type__).toBe('EllipseCurve2');
        expect(ellipse.aX).toBe(1);
        expect(ellipse.aY).toBe(2);
        expect(ellipse.xRadius).toBe(3);
        expect(ellipse.yRadius).toBe(4);
        expect(ellipse.aStartAngle).toBe(0);
        expect(ellipse.aEndAngle).toBe(Math.PI);
        expect(ellipse.aClockwise).toBe(true);
        expect(ellipse.aRotation).toBe(0.5);
        expect(ellipse.getResolution(8)).toBe(16);

        expect(arc.__type__).toBe('ArcCurve2');
        expect(arc.getResolution(8)).toBe(16);

        expect(spline.__type__).toBe('SplineCurve2');
        expect(spline.points).toHaveLength(2);
        expect(spline.getResolution(8)).toBe(16);
    });

    it('二维直线、二次/三次贝塞尔、椭圆与样条的纯函数结果等于兼容方法', () =>
    {
        const line = lineCurve2({ x: 0, y: 0 }, { x: 2, y: 4 });
        const quadratic = quadraticBezierCurve2({ x: 0, y: 0 }, { x: 1, y: 2 }, { x: 2, y: 0 });
        const cubic = cubicBezierCurve2({ x: 0, y: 0 }, { x: 1, y: 2 }, { x: 2, y: 2 }, { x: 3, y: 0 });
        const ellipse = ellipseCurve2(1, 2, 3, 4, 0, Math.PI * 2, false, 0.25);
        const spline = splineCurve2([{ x: 0, y: 0 }, { x: 1, y: 2 }, { x: 3, y: 0 }]);

        expect(lineCurve2GetPoint(line, 0.3)).toEqual(line.getPoint(0.3));
        expect(quadraticBezierCurve2GetPoint(quadratic, 0.3)).toEqual(quadratic.getPoint(0.3));
        expect(cubicBezierCurve2GetPoint(cubic, 0.3)).toEqual(cubic.getPoint(0.3));
        expect(ellipseCurve2GetPoint(ellipse, 0.3)).toEqual(ellipse.getPoint(0.3));
        expect(splineCurve2GetPoint(spline, 0.3)).toEqual(spline.getPoint(0.3));
    });
});

describe('二次贝塞尔曲线（math/shape/curves）', () =>
{
    it('2D：★ 两端落在 v0 / v2', () =>
    {
        const curve = quadraticBezierCurve2({ x: 0, y: 0 }, { x: 5, y: 10 }, { x: 10, y: 0 });

        expect(curve.getPoint(0).x).toBeCloseTo(0, 8);
        expect(curve.getPoint(0).y).toBeCloseTo(0, 8);
        expect(curve.getPoint(1).x).toBeCloseTo(10, 8);
        expect(curve.getPoint(1).y).toBeCloseTo(0, 8);
    });

    it('2D：★ t = 0.5 等于 0.25·v0 + 0.5·v1 + 0.25·v2（闭式公式）', () =>
    {
        const v0 = { x: 0, y: 0 };
        const v1 = { x: 4, y: 8 };
        const v2 = { x: 8, y: 0 };
        const curve = quadraticBezierCurve2(v0, v1, v2);

        const mid = curve.getPoint(0.5);

        expect(mid.x).toBeCloseTo(0.25 * v0.x + 0.5 * v1.x + 0.25 * v2.x, 8);
        expect(mid.y).toBeCloseTo(0.25 * v0.y + 0.5 * v1.y + 0.25 * v2.y, 8);
        // 具体数值：(0 + 2 + 2) = 4, (0 + 4 + 0) = 4
        expect(mid.x).toBeCloseTo(4, 8);
        expect(mid.y).toBeCloseTo(4, 8);
    });

    it('3D：★ 两端落在 v0 / v2，且 z 参与插值', () =>
    {
        const curve = quadraticBezierCurve3({ x: 0, y: 0, z: 0 }, { x: 0, y: 10, z: 5 }, { x: 10, y: 0, z: 0 });

        expect(curve.getPoint(0).z).toBeCloseTo(0, 8);
        expect(curve.getPoint(1).z).toBeCloseTo(0, 8);
        // t=0.5 → z = 0.5 * 5 = 2.5
        expect(curve.getPoint(0.5).z).toBeCloseTo(2.5, 8);
    });
});

describe('三次贝塞尔曲线（math/shape/curves）', () =>
{
    it('2D：★ 两端落在 v0 / v3', () =>
    {
        const curve = cubicBezierCurve2(
            { x: 0, y: 0 }, { x: 1, y: 2 }, { x: 3, y: 2 }, { x: 4, y: 0 },
        );

        expect(curve.getPoint(0).x).toBeCloseTo(0, 8);
        expect(curve.getPoint(1).x).toBeCloseTo(4, 8);
        expect(curve.getPoint(1).y).toBeCloseTo(0, 8);
    });

    it('2D：★ t = 0.5 等于 (v0 + 3·v1 + 3·v2 + v3) / 8（闭式公式）', () =>
    {
        const v0 = { x: 0, y: 0 };
        const v1 = { x: 2, y: 6 };
        const v2 = { x: 6, y: 6 };
        const v3 = { x: 8, y: 0 };
        const curve = cubicBezierCurve2(v0, v1, v2, v3);

        const mid = curve.getPoint(0.5);
        const ex = (v0.x + 3 * v1.x + 3 * v2.x + v3.x) / 8;
        const ey = (v0.y + 3 * v1.y + 3 * v2.y + v3.y) / 8;

        expect(mid.x).toBeCloseTo(ex, 8);
        expect(mid.y).toBeCloseTo(ey, 8);
    });

    it('3D：t = 0.5 的三个分量都符合闭式公式', () =>
    {
        const v0 = { x: 0, y: 0, z: 0 };
        const v1 = { x: 1, y: 3, z: 0 };
        const v2 = { x: 2, y: 3, z: 6 };
        const v3 = { x: 3, y: 0, z: 6 };
        const curve = cubicBezierCurve3(v0, v1, v2, v3);

        const mid = curve.getPoint(0.5);

        expect(mid.x).toBeCloseTo((v0.x + 3 * v1.x + 3 * v2.x + v3.x) / 8, 8);
        expect(mid.y).toBeCloseTo((v0.y + 3 * v1.y + 3 * v2.y + v3.y) / 8, 8);
        expect(mid.z).toBeCloseTo((v0.z + 3 * v1.z + 3 * v2.z + v3.z) / 8, 8);
    });
});

describe('椭圆曲线（math/shape/curves）', () =>
{
    it('★ 起点由起始角决定', () =>
    {
        // 中心 (1,1)、半径 (2,3)、从 0 开始 → 起点 (1+2, 1) = (3, 1)
        const curve = ellipseCurve2(1, 1, 2, 3, 0, Math.PI * 2, false, 0);

        const p = curve.getPoint(0);

        expect(p.x).toBeCloseTo(3, 6);
        expect(p.y).toBeCloseTo(1, 6);
    });

    it('★ 全周时首尾闭合（起点 ≈ 终点）', () =>
    {
        const curve = ellipseCurve2(0, 0, 5, 2, 0, Math.PI * 2, false, 0);

        const start = curve.getPoint(0);
        const end = curve.getPoint(1);

        expect(end.x).toBeCloseTo(start.x, 6);
        expect(end.y).toBeCloseTo(start.y, 6);
    });

    it('★ 所有点到中心的距离落在 [min(rx,ry), max(rx,ry)] 内', () =>
    {
        const aX = 3;
        const aY = -2;
        const xRadius = 5;
        const yRadius = 2;
        const curve = ellipseCurve2(aX, aY, xRadius, yRadius, 0, Math.PI * 2, false, 0);

        for (let i = 0; i <= 36; i++)
        {
            const p = curve.getPoint(i / 36);
            const d = Math.sqrt((p.x - aX) ** 2 + (p.y - aY) ** 2);

            expect(d, `t=${i / 36} 距离 ${d}`).toBeGreaterThanOrEqual(yRadius - 1e-6);
            expect(d, `t=${i / 36} 距离 ${d}`).toBeLessThanOrEqual(xRadius + 1e-6);
        }
    });

    it('半周时终点落在对面（相差 π）', () =>
    {
        const curve = ellipseCurve2(0, 0, 4, 4, 0, Math.PI, false, 0);

        const end = curve.getPoint(1);

        expect(end.x).toBeCloseTo(-4, 6);
        expect(end.y).toBeCloseTo(0, 6);
    });

    it('旋转参数会改变起点位置（参数确实生效）', () =>
    {
        const noRotation = ellipseCurve2(0, 0, 2, 1, 0, Math.PI * 2, false, 0);
        const rotated = ellipseCurve2(0, 0, 2, 1, 0, Math.PI * 2, false, Math.PI / 2);

        const a = noRotation.getPoint(0);
        const b = rotated.getPoint(0);

        expect(Math.abs(a.y - b.y)).toBeGreaterThan(1e-6);
    });
});

describe('样条曲线（math/shape/curves）', () =>
{
    it('★ 两端落在首末控制点', () =>
    {
        const pts = [{ x: 0, y: 0 }, { x: 5, y: 10 }, { x: 10, y: 0 }];
        const curve = splineCurve2(pts);

        const start = curve.getPoint(0);
        const end = curve.getPoint(1);

        expect(start.x).toBeCloseTo(pts[0].x, 6);
        expect(start.y).toBeCloseTo(pts[0].y, 6);
        expect(end.x).toBeCloseTo(pts[2].x, 6);
        expect(end.y).toBeCloseTo(pts[2].y, 6);
    });

    it('沿 t 扫一遍不产生 NaN', () =>
    {
        const curve = splineCurve2([{ x: 0, y: 0 }, { x: 1, y: 3 }, { x: 4, y: -1 }, { x: 7, y: 2 }]);

        for (let i = 0; i <= 20; i++)
        {
            const p = curve.getPoint(i / 20);
            expect(Number.isFinite(p.x), `t=${i / 20} x`).toBe(true);
            expect(Number.isFinite(p.y), `t=${i / 20} y`).toBe(true);
        }
    });

    it('控制点退化（全部相同）时不产生 NaN', () =>
    {
        const curve = splineCurve2([{ x: 2, y: 2 }, { x: 2, y: 2 }, { x: 2, y: 2 }]);

        for (const t of [0, 0.25, 0.5, 0.75, 1])
        {
            const p = curve.getPoint(t);
            expect(Number.isFinite(p.x), `t=${t}`).toBe(true);
            expect(Number.isFinite(p.y), `t=${t}`).toBe(true);
        }
    });
});

describe('曲线族的通用契约', () =>
{
    it('★ getPoint 的 target 参数被复用（返回同一个对象）', () =>
    {
        const curves: [string, { getPoint(t: number, target?: unknown): unknown }][] = [
            ['QuadraticBezierCurve2', quadraticBezierCurve2({ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 0 })],
            ['CubicBezierCurve2', cubicBezierCurve2({ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 1 }, { x: 3, y: 0 })],
            ['EllipseCurve2', ellipseCurve2(0, 0, 1, 1, 0, Math.PI * 2, false, 0)],
            ['SplineCurve2', splineCurve2([{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 0 }])],
        ];

        for (const [name, curve] of curves)
        {
            const target = { x: 0, y: 0 };
            const returned = curve.getPoint(0.3, target);

            expect(returned, name).toBe(target);
        }
    });

    it('★ 3D 曲线返回三维形状、2D 返回二维形状（纯数据、无原型方法）', () =>
    {
        const c3 = cubicBezierCurve3({ x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }, { x: 2, y: 1, z: 1 }, { x: 3, y: 0, z: 0 });
        const p3 = { x: 0, y: 0, z: 0 };
        c3.getPoint(0.5, p3);
        expect(typeof (p3 as unknown as { z?: number }).z).toBe('number');
        expect(Object.getPrototypeOf(p3)).toBe(Object.prototype);

        const c2 = quadraticBezierCurve2({ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 0 });
        const p2 = c2.getPoint(0.5);

        expect(Object.getPrototypeOf(p2)).toBe(Object.prototype);
        expect((p2 as unknown as { z?: number }).z).toBeUndefined();
    });
});
