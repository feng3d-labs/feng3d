import {
    bezier,
    bezierBn,
    bezierBnDerivative,
    bezierBnND,
    bezierBnSecondDerivative,
    bezierGetDerivative,
    bezierGetExtremums,
    bezierGetMonotoneIntervals,
    bezierGetSamples,
    bezierGetSecondDerivative,
    bezierGetTFromValue,
    bezierGetValue,
    bezierMerge,
    bezierSplit,
} from '@feng3d/math';
import type { Bezier } from '@feng3d/math';
import { describe, expect, it } from 'vitest';

/**
 * `bezier/bezier.ts`（issue #603 批 C：`Bezier` 与 `BezierCurve` 两份重复实现合并后的唯一实现）。
 *
 * 断言口径遵循方案 §10.1 的 **P3 教训**：期望值用**独立闭式 / 手算 / 旧实现一次性产出后硬编码**，
 * 不拿任何 class 当正确性基准。基础族的一阶 / 二阶导数与伯恩斯坦闭式对照已在
 * `bezierCurve.spec.ts`（走别名层，执行的是同一份实现）覆盖；本文件补：
 *
 * - `getValue` / `getDerivative` / `getSecondDerivative` 的**长度分派**与端点；
 * - `getExtremums` / `getMonotoneIntervals` / `getTFromValue` 的分段查找；
 * - `split` / `merge` 的输出（硬编码自旧实现的一次性产出，防止合并时改变行为）；
 * - `bn*` 与 `getSamples` 的边界。
 */
describe('Bezier 纯函数（合并后的唯一实现）', () =>
{
    describe('按点列表长度分派', () =>
    {
        it('★ getValue 在 2 / 3 / 4 个控制点时等于 linear / quadratic / cubic', () =>
        {
            const ps2 = [3, 9];
            const ps3 = [1, -3, 7];
            const ps4 = [2, -1, 5, 11];

            expect(bezierGetValue(0.375, ps2)).toBe(bezier.linear(0.375, ps2[0], ps2[1]));
            expect(bezierGetValue(0.375, ps3)).toBe(bezier.quadratic(0.375, ps3[0], ps3[1], ps3[2]));
            expect(bezierGetValue(0.375, ps4)).toBe(bezier.cubic(0.375, ps4[0], ps4[1], ps4[2], ps4[3]));
        });

        it('★ getValue 在 5 个及以上控制点时走 n 次通用形式 bn', () =>
        {
            const ps5 = [1, 2, 4, 8, 16];

            expect(bezierGetValue(0.375, ps5)).toBe(bezierBn(0.375, ps5));
        });

        it('getValue 的端点落在首末控制点', () =>
        {
            expect(bezierGetValue(0, [1, -3, 7, 11])).toBe(1);
            expect(bezierGetValue(1, [1, -3, 7, 11])).toBe(11);
        });

        it('★ getDerivative / getSecondDerivative 同样按长度分派', () =>
        {
            const ps2 = [3, 9];
            const ps3 = [1, -3, 7];
            const ps4 = [2, -1, 5, 11];

            expect(bezierGetDerivative(0.375, ps2)).toBe(bezier.linearDerivative(0.375, ps2[0], ps2[1]));
            expect(bezierGetDerivative(0.375, ps3)).toBe(bezier.quadraticDerivative(0.375, ps3[0], ps3[1], ps3[2]));
            expect(bezierGetDerivative(0.375, ps4)).toBe(bezier.cubicDerivative(0.375, ps4[0], ps4[1], ps4[2], ps4[3]));
            expect(bezierGetDerivative(0.375, [1, 2, 4, 8, 16])).toBe(bezierBnDerivative(0.375, [1, 2, 4, 8, 16]));

            expect(bezierGetSecondDerivative(0.375, ps2)).toBe(bezier.linearSecondDerivative(0.375, ps2[0], ps2[1]));
            expect(bezierGetSecondDerivative(0.375, ps3)).toBe(bezier.quadraticSecondDerivative(0.375, ps3[0], ps3[1], ps3[2]));
            expect(bezierGetSecondDerivative(0.375, ps4)).toBe(bezier.cubicSecondDerivative(0.375, ps4[0], ps4[1], ps4[2], ps4[3]));
        });
    });

    describe('极值 / 单调区间 / 反求插值度', () =>
    {
        it('★ 极值恰好落在采样点上时不会被发现（既有行为，原样钉住）', () =>
        {
            // 二次曲线 [0, 1, 0]：B'(t) = 2 - 4t，在 t = 0.5 处为 0。
            // 但 getExtremums 用「两端采样值异号（< 0）」判定，恰为 0 时不算异号，故返回空。
            const extremums = bezierGetExtremums([0, 1, 0]);

            expect(extremums.ts).toEqual([]);
            expect(extremums.vs).toEqual([]);
            expect(bezierGetMonotoneIntervals([0, 1, 0])).toEqual({ ts: [0, 1], vs: [0, 0] });
            expect(bezierGetTFromValue(0.5, [0, 1, 0])).toEqual([]);
        });

        it('★ 极值落在两采样点之间时能查出（闭式手算：t = 1/3）', () =>
        {
            // P(t) = 3·t·(1−t)²，P'(t) = 3·(1−t)·(1−3t)，在 t = 1/3 处变号；
            // P(1/3) = 3·(1/3)·(2/3)² = 4/9。
            const extremums = bezierGetExtremums([0, 1, 0, 0], 10);

            expect(extremums.ts).toHaveLength(1);
            expect(extremums.ts[0]).toBeCloseTo(1 / 3, 6);
            expect(extremums.vs[0]).toBeCloseTo(4 / 9, 10);
            expect(bezierGetMonotoneIntervals([0, 1, 0, 0], 10).ts[1]).toBeCloseTo(1 / 3, 6);
        });

        it('★ 线性曲线用 getTFromValue 精确反求插值度', () =>
        {
            expect(bezierGetTFromValue(5, [0, 10])).toEqual([0.5]);
            expect(bezierGetTFromValue(0, [0, 10])).toEqual([0]);
            expect(bezierGetTFromValue(10, [0, 10])).toEqual([1]);
        });

        it('单调区间的端点为首末控制点值', () =>
        {
            const ps = [2, -1, 5, 11];
            const intervals = bezierGetMonotoneIntervals(ps);

            expect(intervals.ts[0]).toBe(0);
            expect(intervals.ts[intervals.ts.length - 1]).toBe(1);
            expect(intervals.vs[0]).toBe(ps[0]);
            expect(intervals.vs[intervals.vs.length - 1]).toBe(ps[ps.length - 1]);
        });
    });

    describe('split / merge（硬编码旧实现的一次性产出）', () =>
    {
        it('★ split 三分之二控制点的三次曲线（t = 0.5）', () =>
        {
            // 旧实现（class Bezier / class BezierCurve）在 HEAD 上的一次性产出，逐位硬编码
            expect(bezierSplit(0.5, [0, 0, 1, 1])).toEqual([[0, 0, 0.25, 0.5, 0.5], [0.75, 1, 1]]);
        });

        it('★ split 二次曲线（t = 0.5）', () =>
        {
            expect(bezierSplit(0.5, [0, 1, 0])).toEqual([[0, 0.5, 0.5, 0.5], [0.5, 0]]);
        });

        it('★ split 线性曲线（t = 0.5）', () =>
        {
            expect(bezierSplit(0.5, [0, 10])).toEqual([[0, 5, 5], [10]]);
        });

        it('★ merge 还原两条连接的曲线', () =>
        {
            expect(bezierMerge([1, -3, 7], [1, -3, 7])).toEqual([1, 4, 7]);
        });

        it('★ merge 的 mergeType = 0 / 1 都按旧实现产出（含 NaN 空洞）', () =>
        {
            // 旧实现的一次性产出：0 = 还原合并、1 = 拟合合并。
            // 这两组输入会让 t 算成 NaN（0/0），算法原样把 NaN 传播到结果里——这是既有行为，钉住不改。
            expect(bezierMerge([0, 0, 1, 1], [0, 1, 1, 1], 0)).toEqual([0, Number.NaN, Number.NaN, 1]);
            expect(bezierMerge([0, 0, 1, 1], [0, 1, 1, 1], 1)).toEqual([Number.NaN, Number.NaN, Number.NaN, Number.NaN]);
        });

        it('★ merge 收到非法 mergeType 时显式抛错（原 bezierCurveMerge 是 console.error 静默继续）', () =>
        {
            expect(() => bezierMerge([0, 0, 1, 1], [0, 1, 1, 1], 2)).toThrow('合并类型 mergeType 2 错误!');
            expect(() => bezierMerge([0, 0, 1, 1], [0, 1, 1, 1], -1)).toThrow('合并类型 mergeType -1 错误!');
        });
    });

    describe('样本与 n 次形式的边界', () =>
    {
        it('★ getSamples 返回 { t, v } 且 t 从 0 到 1 等距', () =>
        {
            const samples = bezierGetSamples([0, 1, 0], 4);

            expect(samples.map((s) => s.t)).toEqual([0, 0.25, 0.5, 0.75, 1]);
            expect(samples.map((s) => s.v)).toEqual([0, 0.375, 0.5, 0.375, 0]);
        });

        it('getSamples 默认采样 100 段（101 个点）', () =>
        {
            expect(bezierGetSamples([0, 1, 0])).toHaveLength(101);
        });

        it('★ bn 在单点 / 空点列表上的既有边界行为', () =>
        {
            // 单点：递推不执行，返回该点本身
            expect(bezierBn(0.5, [7])).toBe(7);
            // 空点列表：ps[0] 为 undefined（既有行为，原样钉住，不改成抛错）
            expect(bezierBn(0.5, [])).toBeUndefined();
            expect(bezierGetValue(0.5, [])).toBeUndefined();
        });

        it('★ bnDerivative / bnSecondDerivative 在点数不足时返回 0（早退）', () =>
        {
            expect(bezierBnDerivative(0.5, [])).toBe(0);
            expect(bezierBnDerivative(0.5, [1])).toBe(0);
            expect(bezierBnSecondDerivative(0.5, [])).toBe(0);
            expect(bezierBnSecondDerivative(0.5, [1, 2])).toBe(0);
        });

        it('★ bnND 在 dn = 0 时退化为 bn；点数不足时返回 0', () =>
        {
            expect(bezierBnND(0.5, 0, [0, 10])).toBe(bezierBn(0.5, [0, 10]));
            expect(bezierBnND(0.5, 1, [0, 10])).toBe(10);
            expect(bezierBnND(0.5, 3, [0, 10])).toBe(0);
        });

        it('★ 所有入参点列表都不会被就地修改', () =>
        {
            const ps = [1, 2, 4, 8, 16];
            const snapshot = ps.slice();

            bezierBn(0.375, ps);
            bezierBnDerivative(0.375, ps);
            bezierBnSecondDerivative(0.375, ps);
            bezierBnND(0.375, 2, ps);
            bezierSplit(0.5, ps);
            bezierMerge(ps, ps);

            expect(ps).toEqual(snapshot);
        });
    });

    describe('兼容对象与类型', () =>
    {
        it('★ `type Bezier` 仍可作为类型使用（class 已删除）', () =>
        {
            const legacy: Bezier = bezier;

            expect(legacy.linear(0.5, 0, 10)).toBe(5);
            expect(legacy.getValue(0.5, [0, 10])).toBe(5);
        });

        it('★ 兼容对象的 22 个旧方法名全部存在', () =>
        {
            const names = [
                'linear', 'linearDerivative', 'linearSecondDerivative',
                'quadratic', 'quadraticDerivative', 'quadraticSecondDerivative',
                'cubic', 'cubicDerivative', 'cubicSecondDerivative',
                'bn', 'bnDerivative', 'bnSecondDerivative', 'bnND',
                'getValue', 'getDerivative', 'getSecondDerivative',
                'getExtremums', 'getMonotoneIntervals', 'getTFromValue',
                'split', 'merge', 'getSamples',
            ];

            expect(Object.keys(bezier).sort()).toEqual(names.slice().sort());
        });

        it('★ 兼容对象的 getSamples 保持旧的 number[] 形态', () =>
        {
            const values = bezier.getSamples([0, 1, 0], 4);

            expect(values).toEqual([0, 0.375, 0.5, 0.375, 0]);
            expect(Array.isArray(values)).toBe(true);
            expect(typeof values[0]).toBe('number');
        });
    });
});
