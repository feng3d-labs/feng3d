import type { Vector3Like, WritableVector3Like } from '../src/geom/vector3';
import { vec3Dot, vec3Equals, vec3From, vec3Length, vec3Normalized } from '../src/geom/vector3';
import type { Curve } from '../src/shape/core/curve';
import { curveComputeFrenetFrames, curveDefault, curveGetLengths, curveGetPointAt, curveGetPoints, curveGetSpacedPoints, curveGetTangent, curveGetTangentAt, curveGetUtoTmapping } from '../src/shape/core/curve';

import { describe, expect, it, vi } from 'vitest';

/**
 * `Curve`（`packages/math/src/shape/core/Curve.ts`，覆盖率口径 121 行，此前**行覆盖率 19.8%**）。
 *
 * 它是所有曲线的抽象基类：`getPoint` 是占位实现（告警 + 返回 `null`），子类必须覆写。
 * 所以这里用三个**取点规则完全可控**的测试子类，把基类算法（弧长、映射、切线、Frenet 框架）钉死：
 *
 * | 子类 | 取点 | 为什么用它 |
 * |---|---|---|
 * | `LineCurve` | `(t, 0, 0)` | 弧长与参数 t **线性** ⇒ 长度数组、等距点、u→t 映射都能精确算 |
 * | `ParabolaCurve` | `(t, t², 0)` | 二次曲线 ⇒ **中心差分恰好等于解析导数**，可精确钉 `getTangent` |
 * | `HelixCurve` | `(cos 2πt, sin 2πt, t)` | 真三维且弧长与 t 线性 ⇒ Frenet 框架可用解析切线验证 |
 *
 * ★ **阶段 C-f**：`Vector3` 的 class 已删除，`Curve<T>` 的约束从「带实例方法的 `Vector`」
 * 改为纯数据形状 `VectorLike`（`{ readonly x, y(, z?) }`）。本文件里的取点、断言全部改用
 * `vec3Xxx` 纯函数；「返回传入的 optionalTarget 本身」这条既有契约仍然保留（`out` 语义）。
 */

/**
 * 用 `curveDefault()` + 覆写 `getPoint` 造一条测试曲线。
 *
 * 批 D 之前这里是三个 `extends Curve` 的测试子类；基类去掉后改为「工厂 + 覆写取点函数」，
 * 取点规则与旧测试子类逐位一致，因此下面所有算法断言不需要改数值。
 */
function testCurve(getPoint: (t: number, optionalTarget: WritableVector3Like) => WritableVector3Like): Curve<Vector3Like>
{
    const curve = curveDefault<Vector3Like>();

    curve.getPoint = (t: number, optionalTarget?: Vector3Like) => getPoint(t, optionalTarget as WritableVector3Like);

    return curve;
}

/** 沿 x 轴从 0 到 1 的直线：弧长 = t */
const lineCurve = () => testCurve((t, optionalTarget) => vec3From(t, 0, 0, optionalTarget));

/** 抛物线 (t, t², 0)：导数是 (1, 2t) */
const parabolaCurve = () => testCurve((t, optionalTarget) => vec3From(t, t * t, 0, optionalTarget));

/** 螺旋线 (cos 2πt, sin 2πt, t)：|dP/dt| 是常数 ⇒ 弧长与 t 线性 */
const helixCurve = () => testCurve((t, optionalTarget) =>
{
    const angle = Math.PI * 2 * t;

    return vec3From(Math.cos(angle), Math.sin(angle), t, optionalTarget);
});

/** 螺旋线在参数 t 处的解析切线（单位向量） */
function helixTangent(t: number)
{
    const angle = Math.PI * 2 * t;

    return vec3Normalized({ x: -Math.sin(angle) * Math.PI * 2, y: Math.cos(angle) * Math.PI * 2, z: 1 });
}

describe('Curve 基类（math/shape/core）', () =>
{
    describe('字段默认值', () =>
    {
        it('arcLengthDivisions = 200、needsUpdate = false、cacheArcLengths 未初始化', () =>
        {
            const curve = curveDefault<Vector3Like>();

            expect(curve.arcLengthDivisions).toBe(200);
            expect(curve.needsUpdate).toBe(false);
            expect(curve.cacheArcLengths).toBeUndefined();
        });
    });

    describe('getResolution / getPoint 占位实现', () =>
    {
        it('getResolution 原样返回分段数（子类可覆写）', () =>
        {
            const curve = curveDefault<Vector3Like>();

            expect(curve.getResolution(12)).toBe(12);
            expect(curve.getResolution(0)).toBe(0);
        });

        it('基类 getPoint 告警一次并返回 null（表示「未实现」）', () =>
        {
            const curve = curveDefault<Vector3Like>();
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => { });

            expect(curve.getPoint(0.5)).toBeNull();
            expect(warn).toHaveBeenCalledTimes(1);

            warn.mockRestore();
        });
    });

    describe('getPoints / getSpacedPoints / getPointAt', () =>
    {
        it('getPoints(divisions) 返回 divisions + 1 个点，取 t = d / divisions', () =>
        {
            const points = lineCurve().getPoints(4);

            expect(points.length).toBe(5);
            points.forEach((p, i) => expect(vec3Equals(p, { x: i / 4, y: 0, z: 0 }, 1e-12)).toBe(true));

            // 端点
            expect(points[0].x).toBe(0);
            expect(points[4].x).toBe(1);
        });

        it('getPoints 的默认分段数是 5', () =>
        {
            expect(lineCurve().getPoints().length).toBe(6);
        });

        it('getPointAt(u) 走弧长映射并返回传入的 optionalTarget 本身', () =>
        {
            const curve = lineCurve();
            const target = { x: -9, y: -9, z: -9 };

            expect(curve.getPointAt(0.25, target)).toBe(target);
            expect(target.x).toBeCloseTo(0.25, 10);
            expect(target.y).toBe(0);
            expect(target.z).toBe(0);
        });

        it('直线曲线上 getSpacedPoints 与 getPoints 一致', () =>
        {
            const curve = lineCurve();

            curve.getSpacedPoints(4).forEach((p, i) =>
            {
                expect(p.x).toBeCloseTo(i / 4, 10);
            });
        });

        it('getSpacedPoints 不传分段数时按 5 段处理', () =>
        {
            // 签名上是必填参数，但实现里对 undefined 有兜底分支；这里有意不传，覆盖该分支
            const points = (lineCurve() as { getSpacedPoints(d?: number): Vector3Like[] }).getSpacedPoints();

            expect(points.length).toBe(6);
        });
    });

    describe('getLengths / getLength 与弧长缓存', () =>
    {
        it('直线曲线：指定分段数的累积长度是等差数列（精确）', () =>
        {
            const curve = lineCurve();

            expect(curve.getLengths(4)).toEqual([0, 0.25, 0.5, 0.75, 1]);
        });

        it('getLength 等于累积长度的最后一项', () =>
        {
            const curve = lineCurve();

            expect(curve.getLength()).toBeCloseTo(1, 10);
        });

        it('默认分段数是 arcLengthDivisions（200）⇒ 长度数组有 201 项', () =>
        {
            const curve = lineCurve();

            expect(curve.getLengths().length).toBe(201);
            expect(curve.getLengths(10).length).toBe(11);
        });

        it('缓存命中时返回同一个数组；needsUpdate 之后重算', () =>
        {
            const curve = lineCurve();

            const first = curve.getLengths(4);
            const cached = curve.getLengths(4);

            expect(cached).toBe(first);

            curve.needsUpdate = true;
            const recomputed = curve.getLengths(4);

            expect(recomputed).not.toBe(first);
            expect(recomputed).toEqual(first);
            expect(curve.needsUpdate).toBe(false);
        });

        it('updateArcLengths 刷新缓存并把 needsUpdate 复位', () =>
        {
            const curve = lineCurve();

            curve.getLengths(4);
            curve.updateArcLengths();

            expect(curve.needsUpdate).toBe(false);
            expect(curve.cacheArcLengths.length).toBe(201);
            expect(curve.cacheArcLengths[200]).toBeCloseTo(1, 10);
        });
    });

    describe('getUtoTmapping', () =>
    {
        it('弧长与参数线性时 t === u', () =>
        {
            const curve = lineCurve();

            for (const u of [0.1, 0.25, 0.5, 0.75, 0.9])
            {
                expect(curve.getUtoTmapping(u)).toBeCloseTo(u, 10);
            }
        });

        it('两端命中缓存里的精确值（走 arcLengths[i] === targetArcLength 分支）', () =>
        {
            const curve = lineCurve();

            expect(curve.getUtoTmapping(0)).toBe(0);
            expect(curve.getUtoTmapping(1)).toBe(1);
        });

        it('传入 distance 时按距离映射（覆盖 u 的乘法）', () =>
        {
            const curve = lineCurve();

            // 直线曲线：距离 0.25 ⇒ 参数 0.25
            expect(curve.getUtoTmapping(0.9, 0.25)).toBeCloseTo(0.25, 10);
            // distance = 0 是假值 ⇒ 仍然按 u 计算
            expect(curve.getUtoTmapping(0.5, 0)).toBeCloseTo(0.5, 10);
        });
    });

    describe('getTangent / getTangentAt', () =>
    {
        it('抛物线：中心差分恰好等于解析导数（1, 2t）', () =>
        {
            const curve = parabolaCurve();

            for (const t of [0.25, 0.5, 0.75])
            {
                const expected = vec3Normalized({ x: 1, y: 2 * t, z: 0 });
                const tangent = curve.getTangent(t, { x: 0, y: 0, z: 0 });

                expect(tangent.x).toBeCloseTo(expected.x, 6);
                expect(tangent.y).toBeCloseTo(expected.y, 6);
                expect(tangent.z).toBeCloseTo(0, 6);
            }
        });

        it('边界 t = 0 / t = 1 会把取样区间夹回 [0, 1]，方向仍然正确', () =>
        {
            const curve = parabolaCurve();

            // t = 0：解析切线 (1, 0, 0)
            const atStart = curve.getTangent(0, { x: 0, y: 0, z: 0 });

            expect(atStart.x).toBeCloseTo(1, 6);
            expect(atStart.y).toBeCloseTo(0, 3);

            // t = 1：解析切线 (1, 2, 0) / √5。
            // 端点处 t + delta 被夹回 1，中心差分退化为单侧差分，误差是一阶的（~1e-4），故只要求 4 位
            const atEnd = curve.getTangent(1, { x: 0, y: 0, z: 0 });

            expect(atEnd.x).toBeCloseTo(1 / Math.sqrt(5), 4);
            expect(atEnd.y).toBeCloseTo(2 / Math.sqrt(5), 4);
        });

        it('切线写入并返回传入的 optionalTarget（单位向量）', () =>
        {
            const curve = lineCurve();
            const target = { x: 0, y: 0, z: 0 };

            expect(curve.getTangent(0.5, target)).toBe(target);
            expect(target.x).toBeCloseTo(1, 10);
            expect(vec3Length(target)).toBeCloseTo(1, 10);
        });

        it('getTangentAt(u) 等价于 getTangent(getUtoTmapping(u))', () =>
        {
            const curve = parabolaCurve();
            const byU = curve.getTangentAt(0.3, { x: 0, y: 0, z: 0 });
            const byT = curve.getTangent(curve.getUtoTmapping(0.3), { x: 0, y: 0, z: 0 });

            expect(vec3Equals(byU, byT, 1e-9)).toBe(true);
        });
    });

    describe('computeFrenetFrames', () =>
    {
        /**
         * 框架的三个向量在每个采样点上都必须是**单位向量且两两正交** ——
         * 这是 Frenet 框架的定义，与曲线的具体形状无关。
         */
        function expectOrthonormalFrames(frames: { tangents: WritableVector3Like[]; normals: WritableVector3Like[]; binormals: WritableVector3Like[] }, segments: number)
        {
            expect(frames.tangents.length).toBe(segments + 1);
            expect(frames.normals.length).toBe(segments + 1);
            expect(frames.binormals.length).toBe(segments + 1);

            for (let i = 0; i <= segments; i++)
            {
                const tangent = frames.tangents[i];
                const normal = frames.normals[i];
                const binormal = frames.binormals[i];

                expect(vec3Length(tangent), `tangents[${i}] 长度`).toBeCloseTo(1, 6);
                expect(vec3Length(normal), `normals[${i}] 长度`).toBeCloseTo(1, 6);
                expect(vec3Length(binormal), `binormals[${i}] 长度`).toBeCloseTo(1, 6);

                expect(Math.abs(vec3Dot(tangent, normal)), `t·n @${i}`).toBeLessThan(1e-6);
                expect(Math.abs(vec3Dot(tangent, binormal)), `t·b @${i}`).toBeLessThan(1e-6);
                expect(Math.abs(vec3Dot(normal, binormal)), `n·b @${i}`).toBeLessThan(1e-6);
            }
        }

        it('螺旋线：每个采样点都是正交单位框架，切线等于解析切线', () =>
        {
            const segments = 6;
            const frames = helixCurve().computeFrenetFrames(segments, false);

            expectOrthonormalFrames(frames, segments);

            // 螺旋线的弧长与 t 线性 ⇒ 第 i 个采样点就是 t = i / segments
            for (let i = 0; i <= segments; i++)
            {
                const expected = helixTangent(i / segments);
                // 端点（t = 0 / 1）的取样区间被夹回 [0, 1]，中心差分退化为单侧差分，精度约 1e-4
                const precision = (i === 0 || i === segments) ? 3 : 5;

                expect(frames.tangents[i].x, `t.x @${i}`).toBeCloseTo(expected.x, precision);
                expect(frames.tangents[i].y, `t.y @${i}`).toBeCloseTo(expected.y, precision);
                expect(frames.tangents[i].z, `t.z @${i}`).toBeCloseTo(expected.z, precision);
            }
        });

        it('直线曲线：相邻切线平行（走「不旋转」分支）仍是正交单位框架', () =>
        {
            expectOrthonormalFrames(lineCurve().computeFrenetFrames(4, false), 4);
        });

        it('closed = true：同样是正交单位框架，且首尾法线经扭转后对齐', () =>
        {
            const segments = 8;
            const frames = helixCurve().computeFrenetFrames(segments, true);

            expectOrthonormalFrames(frames, segments);

            // 闭合后首尾法线被扭转对齐（内积接近 1）
            expect(vec3Dot(frames.normals[0], frames.normals[segments])).toBeGreaterThan(0.99);
        });
    });
});

/**
 * 批 D 新增：**纯函数层**（`curve*`）与兼容对象方法必须等价。
 *
 * 去 class 化后算法都在模块级函数里、兼容对象只转调；这里逐项比对同一输入的结果
 * （含 `out` 别名语义），并补一条零长度曲线边界。
 */
describe('Curve 纯函数层（issue #603 批 D）', () =>
{
    it('★★ getPoints / getLengths / getSpacedPoints 与对象方法等价', () =>
    {
        const curve = lineCurve();

        expect(curveGetPoints(curve, 4)).toEqual(curve.getPoints(4));
        expect(curveGetLengths(curve, 4)).toEqual(curve.getLengths(4));
        expect(curveGetSpacedPoints(curve, 4)).toEqual(curve.getSpacedPoints(4));
        expect(curveGetSpacedPoints(curve)).toEqual(curve.getSpacedPoints());
    });

    it('★★ getPointAt / getTangent / getTangentAt 与对象方法等价（含 out 别名语义）', () =>
    {
        const curve = parabolaCurve();
        const methodTarget = { x: -9, y: -9, z: -9 };
        const functionTarget = { x: -9, y: -9, z: -9 };

        expect(curveGetPointAt(curve, 0.25, functionTarget)).toBe(functionTarget);
        expect(curve.getPointAt(0.25, methodTarget)).toBe(methodTarget);
        expect(functionTarget).toEqual(methodTarget);

        const methodTangent = { x: 0, y: 0, z: 0 };
        const functionTangent = { x: 0, y: 0, z: 0 };

        expect(curveGetTangent(curve, 0.5, functionTangent)).toBe(functionTangent);
        expect(curve.getTangent(0.5, methodTangent)).toBe(methodTangent);
        expect(functionTangent).toEqual(methodTangent);

        const methodTangentAt = { x: 0, y: 0, z: 0 };
        const functionTangentAt = { x: 0, y: 0, z: 0 };

        curveGetTangentAt(curve, 0.3, functionTangentAt);
        curve.getTangentAt(0.3, methodTangentAt);
        expect(functionTangentAt).toEqual(methodTangentAt);
    });

    it('★ getUtoTmapping 与对象方法等价（含 distance 分支）', () =>
    {
        const curve = lineCurve();

        for (const u of [0, 0.1, 0.5, 1])
        {
            expect(curveGetUtoTmapping(curve, u)).toBeCloseTo(curve.getUtoTmapping(u), 12);
        }
        expect(curveGetUtoTmapping(curve, 0.9, 0.25)).toBeCloseTo(curve.getUtoTmapping(0.9, 0.25), 12);
    });

    it('★ computeFrenetFrames 与对象方法等价（closed = false / true）', () =>
    {
        const curve = helixCurve();

        for (const closed of [false, true])
        {
            const byFunction = curveComputeFrenetFrames(curve, 6, closed);
            const byMethod = curve.computeFrenetFrames(6, closed);

            expect(byFunction.tangents).toEqual(byMethod.tangents);
            expect(byFunction.normals).toEqual(byMethod.normals);
            expect(byFunction.binormals).toEqual(byMethod.binormals);
        }
    });

    it('★ 边界：零长度曲线 → 总长 0、u→t 映射按缓存中点走、切向量为零向量', () =>
    {
        const curve = testCurve(() => ({ x: 0, y: 0, z: 0 }));

        expect(curve.getLengths(4)).toEqual([0, 0, 0, 0, 0]);
        expect(curve.getLength()).toBe(0);
        expect(curveGetLengths(curve, 4)).toEqual([0, 0, 0, 0, 0]);
        expect(curveGetUtoTmapping(curve, 0.5)).toBe(0.5);
        expect(curveGetTangent(curve, 0.5, { x: 1, y: 1, z: 1 })).toEqual({ x: 0, y: 0, z: 0 });
    });
});