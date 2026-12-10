import {
    bezier,
    bezierBn,
    bezierBnDerivative,
    bezierBnND,
    bezierBnSecondDerivative,
    bezierCurveBn,
    bezierCurveBnDerivative,
    bezierCurveBnND,
    bezierCurveBnSecondDerivative,
    bezierCurveCubic,
    bezierCurveCubicDerivative,
    bezierCurveCubicSecondDerivative,
    bezierCurveGetDerivative,
    bezierCurveGetExtremums,
    bezierCurveGetMonotoneIntervals,
    bezierCurveGetSamples,
    bezierCurveGetSecondDerivative,
    bezierCurveGetTFromValue,
    bezierCurveGetValue,
    bezierCurveLinear,
    bezierCurveLinearDerivative,
    bezierCurveLinearSecondDerivative,
    bezierCurveMerge,
    bezierCurveQuadratic,
    bezierCurveQuadraticDerivative,
    bezierCurveQuadraticSecondDerivative,
    bezierCurveSplit,
    bezierCubic,
    bezierCubicDerivative,
    bezierCubicSecondDerivative,
    bezierGetDerivative,
    bezierGetExtremums,
    bezierGetMonotoneIntervals,
    bezierGetSamples,
    bezierGetSecondDerivative,
    bezierGetTFromValue,
    bezierGetValue,
    bezierLinear,
    bezierLinearDerivative,
    bezierLinearSecondDerivative,
    bezierMerge,
    bezierQuadratic,
    bezierQuadraticDerivative,
    bezierQuadraticSecondDerivative,
    bezierSplit,
} from '@feng3d/math';
import type { Bezier } from '@feng3d/math';
import { describe, expect, it } from 'vitest';

/**
 * **合并之后的一致性对照**（issue #603 批 C）。
 *
 * 本文件在批 B 时钉的是「`class Bezier` 与 `class BezierCurve` 两份重复实现必须一致」。
 * 批 C 已把两份实现合并为 `bezier/bezier.ts` 唯一一份，`bezierCurve*` 变成它的**别名层**——
 * 于是本文件的作用从「防两份实现分道扬镳」变成：
 *
 * 1. 钉住**别名层没有指错**（22 个 `bezierCurveXxx` 必须逐个等价于对应 `bezierXxx`）；
 * 2. 钉住**兼容对象 `bezier` 没有指错**（旧 `Bezier` 实例的方法名与函数层一一对应）；
 * 3. 钉住合并时**两个分歧点**的决策（`getSamples` 两种形态、`merge` 非法入参抛错），见方案 §11.20.2；
 * 4. 保留与**标准伯恩斯坦闭式**的对照——避免「只剩一份实现却一起错」。
 *
 * ⚠️ 遵循方案 §10.1 P3：**不拿任何 class 当期望值**（class 已删除），数值断言一律走独立闭式。
 */

const T = 0.375;
const PS2 = [1, -3, 7];
const PS3 = [2, -1, 5, 11];
const PS4 = [1, 2, 4, 8, 16];

/** 标准伯恩斯坦形式：n 次贝塞尔在 t 处的值 */
function bernstein(n: number, t: number, ps: number[]): number
{
    const fact = (k: number) =>
    {
        let r = 1;

        for (let i = 2; i <= k; i++) r *= i;

        return r;
    };
    let sum = 0;

    for (let i = 0; i <= n; i++)
    {
        sum += (fact(n) / (fact(i) * fact(n - i))) * (1 - t) ** (n - i) * t ** i * ps[i];
    }

    return sum;
}

/** 一次对照：名字 + 核心函数 + 兼容别名 */
type Case = [name: string, core: () => unknown, alias: () => unknown];

/**
 * 22 个函数名的对照表（`getSamples` 的两种形态单列在后面）。
 * ⚠️ 每个用例都传 `slice()` 出来的**新数组**，避免两个入口共享可变输入而互相影响。
 */
const cases: Case[] = [
    ['linear', () => bezierLinear(T, 3, 9), () => bezierCurveLinear(T, 3, 9)],
    ['linearDerivative', () => bezierLinearDerivative(T, 3, 9), () => bezierCurveLinearDerivative(T, 3, 9)],
    ['linearSecondDerivative', () => bezierLinearSecondDerivative(T, 3, 9), () => bezierCurveLinearSecondDerivative(T, 3, 9)],
    ['quadratic', () => bezierQuadratic(T, PS2[0], PS2[1], PS2[2]), () => bezierCurveQuadratic(T, PS2[0], PS2[1], PS2[2])],
    ['quadraticDerivative', () => bezierQuadraticDerivative(T, PS2[0], PS2[1], PS2[2]), () => bezierCurveQuadraticDerivative(T, PS2[0], PS2[1], PS2[2])],
    ['quadraticSecondDerivative', () => bezierQuadraticSecondDerivative(T, PS2[0], PS2[1], PS2[2]), () => bezierCurveQuadraticSecondDerivative(T, PS2[0], PS2[1], PS2[2])],
    ['cubic', () => bezierCubic(T, PS3[0], PS3[1], PS3[2], PS3[3]), () => bezierCurveCubic(T, PS3[0], PS3[1], PS3[2], PS3[3])],
    ['cubicDerivative', () => bezierCubicDerivative(T, PS3[0], PS3[1], PS3[2], PS3[3]), () => bezierCurveCubicDerivative(T, PS3[0], PS3[1], PS3[2], PS3[3])],
    ['cubicSecondDerivative', () => bezierCubicSecondDerivative(T, PS3[0], PS3[1], PS3[2], PS3[3]), () => bezierCurveCubicSecondDerivative(T, PS3[0], PS3[1], PS3[2], PS3[3])],
    ['bn (2 次)', () => bezierBn(T, PS2.slice()), () => bezierCurveBn(T, PS2.slice())],
    ['bn (4 次)', () => bezierBn(T, PS4.slice()), () => bezierCurveBn(T, PS4.slice())],
    ['bnDerivative', () => bezierBnDerivative(T, PS4.slice()), () => bezierCurveBnDerivative(T, PS4.slice())],
    ['bnSecondDerivative', () => bezierBnSecondDerivative(T, [1, -3, 7]), () => bezierCurveBnSecondDerivative(T, [1, -3, 7])],
    ['bnND (1 阶)', () => bezierBnND(T, 1, PS4.slice()), () => bezierCurveBnND(T, 1, PS4.slice())],
    ['bnND (2 阶)', () => bezierBnND(T, 2, PS4.slice()), () => bezierCurveBnND(T, 2, PS4.slice())],
    ['getValue', () => bezierGetValue(T, PS4.slice()), () => bezierCurveGetValue(T, PS4.slice())],
    ['getDerivative', () => bezierGetDerivative(T, PS4.slice()), () => bezierCurveGetDerivative(T, PS4.slice())],
    ['getSecondDerivative', () => bezierGetSecondDerivative(T, PS4.slice()), () => bezierCurveGetSecondDerivative(T, PS4.slice())],
    ['getExtremums', () => bezierGetExtremums(PS3.slice()), () => bezierCurveGetExtremums(PS3.slice())],
    ['getMonotoneIntervals', () => bezierGetMonotoneIntervals(PS3.slice()), () => bezierCurveGetMonotoneIntervals(PS3.slice())],
    ['getTFromValue', () => bezierGetTFromValue(5, PS3.slice()), () => bezierCurveGetTFromValue(5, PS3.slice())],
    ['split', () => bezierSplit(0.5, PS3.slice()), () => bezierCurveSplit(0.5, PS3.slice())],
    ['merge', () => bezierMerge(PS2.slice(), PS2.slice()), () => bezierCurveMerge(PS2.slice(), PS2.slice())],
    ['getSamples', () => bezierGetSamples(PS3.slice(), 4), () => bezierCurveGetSamples(PS3.slice(), 4)],
];

describe('Bezier 合并后的一致性（核心函数 / 别名层 / 兼容对象）', () =>
{
    it('★ 对照表覆盖 23 个导出（22 个方法 + getSamples）', () =>
    {
        // bn 与 bnND 各用两条数据，故表长不少于 22
        expect(cases.length).toBeGreaterThanOrEqual(22);
    });

    it('★★ 22 个 bezierCurveXxx 别名与对应 bezierXxx 完全等价', () =>
    {
        for (const [name, fromCore, fromAlias] of cases)
        {
            expect(fromAlias(), `别名 ${name} 与核心函数结果不同`).toEqual(fromCore());
        }
    });

    it('★★ 兼容对象 bezier 的每个方法都等价于对应核心函数', () =>
    {
        expect(bezier.linear(T, 3, 9)).toBe(bezierLinear(T, 3, 9));
        expect(bezier.linearDerivative(T, 3, 9)).toBe(bezierLinearDerivative(T, 3, 9));
        expect(bezier.linearSecondDerivative(T, 3, 9)).toBe(bezierLinearSecondDerivative(T, 3, 9));
        expect(bezier.quadratic(T, PS2[0], PS2[1], PS2[2])).toBe(bezierQuadratic(T, PS2[0], PS2[1], PS2[2]));
        expect(bezier.quadraticDerivative(T, PS2[0], PS2[1], PS2[2])).toBe(bezierQuadraticDerivative(T, PS2[0], PS2[1], PS2[2]));
        expect(bezier.quadraticSecondDerivative(T, PS2[0], PS2[1], PS2[2])).toBe(bezierQuadraticSecondDerivative(T, PS2[0], PS2[1], PS2[2]));
        expect(bezier.cubic(T, PS3[0], PS3[1], PS3[2], PS3[3])).toBe(bezierCubic(T, PS3[0], PS3[1], PS3[2], PS3[3]));
        expect(bezier.cubicDerivative(T, PS3[0], PS3[1], PS3[2], PS3[3])).toBe(bezierCubicDerivative(T, PS3[0], PS3[1], PS3[2], PS3[3]));
        expect(bezier.cubicSecondDerivative(T, PS3[0], PS3[1], PS3[2], PS3[3])).toBe(bezierCubicSecondDerivative(T, PS3[0], PS3[1], PS3[2], PS3[3]));
        expect(bezier.bn(T, PS4.slice())).toBe(bezierBn(T, PS4.slice()));
        expect(bezier.bnDerivative(T, PS4.slice())).toBe(bezierBnDerivative(T, PS4.slice()));
        expect(bezier.bnSecondDerivative(T, PS4.slice())).toBe(bezierBnSecondDerivative(T, PS4.slice()));
        expect(bezier.bnND(T, 2, PS4.slice())).toBe(bezierBnND(T, 2, PS4.slice()));
        expect(bezier.getValue(T, PS4.slice())).toBe(bezierGetValue(T, PS4.slice()));
        expect(bezier.getDerivative(T, PS4.slice())).toBe(bezierGetDerivative(T, PS4.slice()));
        expect(bezier.getSecondDerivative(T, PS4.slice())).toBe(bezierGetSecondDerivative(T, PS4.slice()));
        expect(bezier.getExtremums(PS3.slice())).toEqual(bezierGetExtremums(PS3.slice()));
        expect(bezier.getMonotoneIntervals(PS3.slice())).toEqual(bezierGetMonotoneIntervals(PS3.slice()));
        expect(bezier.getTFromValue(5, PS3.slice())).toEqual(bezierGetTFromValue(5, PS3.slice()));
        expect(bezier.split(0.5, PS3.slice())).toEqual(bezierSplit(0.5, PS3.slice()));
        expect(bezier.merge(PS2.slice(), PS2.slice())).toEqual(bezierMerge(PS2.slice(), PS2.slice()));
    });

    it('★★★ 分歧点 1：getSamples 的两种形态都被保留', () =>
    {
        // 函数层（核心与 `bezierCurve*` 别名）→ [{ t, v }, ...]
        const fromFunctions = bezierGetSamples(PS3.slice(), 4);

        expect(fromFunctions).toHaveLength(5);
        expect(fromFunctions[0]).toEqual({ t: 0, v: PS3[0] });
        expect(bezierCurveGetSamples(PS3.slice(), 4)).toEqual(fromFunctions);

        // 兼容对象（旧 `Bezier.getSamples`）→ [number, ...]
        const fromObject = bezier.getSamples(PS3.slice(), 4);

        expect(fromObject).toHaveLength(5);
        expect(typeof fromObject[0]).toBe('number');
        expect(fromObject).toEqual(fromFunctions.map((sample) => sample.v));
    });

    it('★★★ 分歧点 2：merge 的非法 mergeType 在三个入口都显式抛错', () =>
    {
        const bad = () => bezierMerge([0, 0, 1, 1], [0, 1, 1, 1], 2);

        expect(bad).toThrow('合并类型 mergeType 2 错误!');
        expect(() => bezierCurveMerge([0, 0, 1, 1], [0, 1, 1, 1], 2)).toThrow('合并类型 mergeType 2 错误!');
        expect(() => bezier.merge([0, 0, 1, 1], [0, 1, 1, 1], 2)).toThrow('合并类型 mergeType 2 错误!');
    });

    it('★ `type Bezier` 仍可导入并接受兼容对象', () =>
    {
        const legacy: Bezier = bezier;

        expect(legacy.linear(T, 3, 9)).toBe(bezierLinear(T, 3, 9));
        expect(legacy.bn(T, PS4.slice())).toBe(bezierBn(T, PS4.slice()));
    });

    describe('★★ 与标准伯恩斯坦闭式对照（避免「只剩一份实现却一起错」）', () =>
    {
        it('★ linear 与一次伯恩斯坦一致', () =>
        {
            expect(bezierLinear(T, 3, 9)).toBeCloseTo(bernstein(1, T, [3, 9]), 9);
            expect(bezierCurveLinear(T, 3, 9)).toBeCloseTo(bernstein(1, T, [3, 9]), 9);
        });

        it('★ quadratic 与二次伯恩斯坦一致', () =>
        {
            expect(bezierQuadratic(T, PS2[0], PS2[1], PS2[2])).toBeCloseTo(bernstein(2, T, PS2), 9);
            expect(bezierCurveQuadratic(T, PS2[0], PS2[1], PS2[2])).toBeCloseTo(bernstein(2, T, PS2), 9);
        });

        it('★ cubic 与三次伯恩斯坦一致', () =>
        {
            expect(bezierCubic(T, PS3[0], PS3[1], PS3[2], PS3[3])).toBeCloseTo(bernstein(3, T, PS3), 9);
            expect(bezierCurveCubic(T, PS3[0], PS3[1], PS3[2], PS3[3])).toBeCloseTo(bernstein(3, T, PS3), 9);
        });

        it('★ bn 与标准伯恩斯坦一致（4 次）', () =>
        {
            expect(bezierBn(T, PS4.slice())).toBeCloseTo(bernstein(4, T, PS4), 8);
            expect(bezierCurveBn(T, PS4.slice())).toBeCloseTo(bernstein(4, T, PS4), 8);
        });

        it('★ bn 与 quadratic / cubic 在相同数据上一致（同族自洽）', () =>
        {
            expect(bezierBn(T, PS2.slice())).toBeCloseTo(bezierQuadratic(T, PS2[0], PS2[1], PS2[2]), 9);
            expect(bezierBn(T, PS3.slice())).toBeCloseTo(bezierCubic(T, PS3[0], PS3[1], PS3[2], PS3[3]), 9);
        });
    });
});
