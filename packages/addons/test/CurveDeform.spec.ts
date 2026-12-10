import { describe, expect, it } from 'vitest';
import { curveDeformCurveLength, curveDeformPositions } from '../src/deform/CurveDeform';
import type { CurveDeformSampler } from '../src/deform/CurveDeform';

/** 把扁平坐标按顶点切成 [x, y, z] 数组，便于断言。 */
function toVertices(positions: readonly number[]): number[][]
{
    const vertices: number[][] = [];
    for (let i = 0; i < positions.length; i += 3)
    {
        vertices.push([positions[i], positions[i + 1], positions[i + 2]]);
    }

    return vertices;
}

describe('curveDeformPositions（基于曲线的网格形变）', () =>
{
    describe('弯曲（bend）', () =>
    {
        it('★ 沿形变轴的直线曲线映射为恒等（x / y / z 三种轴）', () =>
        {
            // 所有分量都落在 [0, 1]，三种轴的取值范围均为 [0, 1]，可与 0→1 的直线曲线逐一对照
            const vertices = [
                [0, 0, 0],
                [1, 0, 0],
                [0, 1, 0],
                [0, 0, 1],
                [0.3, 0.7, 0.5],
            ];
            const positions = vertices.flat();

            const cases = [
                { axis: 'x' as const, curve: [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }] },
                { axis: 'y' as const, curve: [{ x: 0, y: 0, z: 0 }, { x: 0, y: 1, z: 0 }] },
                { axis: 'z' as const, curve: [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 }] },
            ];

            for (const { axis, curve } of cases)
            {
                const result = curveDeformPositions(positions, { axis, curve });
                toVertices(result.positions).forEach((v, i) =>
                {
                    expect(v[0]).toBeCloseTo(vertices[i][0], 10);
                    expect(v[1]).toBeCloseTo(vertices[i][1], 10);
                    expect(v[2]).toBeCloseTo(vertices[i][2], 10);
                });
                expect(result.maxDisplacement).toBeCloseTo(0, 10);
                expect(result.averageDisplacement).toBeCloseTo(0, 10);
            }
        });

        it('★ 90° 折线弯曲：中点落在拐角、末端落在曲线终点', () =>
        {
            // 沿 x 轴：曲线先走 (0,0,0)→(2,0,0)，再 90° 折向 (2,2,0)
            const curve = [{ x: 0, y: 0, z: 0 }, { x: 2, y: 0, z: 0 }, { x: 2, y: 2, z: 0 }];
            const positions = [0, 0, 0, 1, 0, 0, 2, 0, 0];

            const result = curveDeformPositions(positions, { axis: 'x', curve, rangeMin: 0, rangeMax: 2 });

            const v = toVertices(result.positions);
            // 起点保持
            expect(v[0]).toEqual([0, 0, 0]);
            // 弧形中点（x=1）落在拐角 (2,0,0)：拐角位于全曲线弧长一半处
            expect(v[1][0]).toBeCloseTo(2, 10);
            expect(v[1][1]).toBeCloseTo(0, 10);
            expect(v[1][2]).toBeCloseTo(0, 10);
            // 末端（x=2）落在曲线终点 (2,2,0)
            expect(v[2][0]).toBeCloseTo(2, 10);
            expect(v[2][1]).toBeCloseTo(2, 10);
            expect(v[2][2]).toBeCloseTo(0, 10);

            expect(result.curveLength).toBeCloseTo(4, 10);
            expect(result.axis).toBe(0);
            expect(result.vertexCount).toBe(3);
            // 位移：0 / 1 / 2
            expect(result.maxDisplacement).toBeCloseTo(2, 10);
            expect(result.averageDisplacement).toBeCloseTo(1, 10);
        });

        it('★ 曲线端点行为：t=0 / t=1 的顶点精确落在曲线起点 / 终点', () =>
        {
            const curve = [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 1 }, { x: 1, y: 0, z: 2 }];
            const positions = [0, 0, 0, 0, 0, 2];

            const result = curveDeformPositions(positions, { axis: 'z', curve });
            const v = toVertices(result.positions);

            expect(v[0][0]).toBeCloseTo(0, 10);
            expect(v[0][1]).toBeCloseTo(0, 10);
            expect(v[0][2]).toBeCloseTo(0, 10);
            expect(v[1][0]).toBeCloseTo(1, 10);
            expect(v[1][1]).toBeCloseTo(0, 10);
            expect(v[1][2]).toBeCloseTo(2, 10);
        });

        it('★ 支持 getPoint 采样器输入（引擎曲线族兼容）', () =>
        {
            // 等价于沿 z 的直线：z = 2t
            const sampler: CurveDeformSampler = { getPoint: (t) => ({ x: 0, y: 0, z: 2 * t }) };
            const positions = [0, 0, 0, 1, 2, 1, -1, 0.5, 2];

            const result = curveDeformPositions(positions, { axis: 'z', curve: sampler, segments: 16 });
            const v = toVertices(result.positions);

            expect(v[0]).toEqual([0, 0, 0]);
            expect(v[1][0]).toBeCloseTo(1, 10);
            expect(v[1][1]).toBeCloseTo(2, 10);
            expect(v[1][2]).toBeCloseTo(1, 10);
            expect(v[2][0]).toBeCloseTo(-1, 10);
            expect(v[2][2]).toBeCloseTo(2, 10);
            expect(result.curveLength).toBeCloseTo(2, 10);
        });

        it('零长度曲线（全部控制点重合）会抛错', () =>
        {
            const positions = [0, 0, 0, 0, 0, 1];
            expect(() => curveDeformPositions(positions, {
                axis: 'z',
                curve: [{ x: 1, y: 2, z: 3 }, { x: 1, y: 2, z: 3 }],
            })).toThrow(/曲线长度为 0/);
        });

        it('采样器恒返回同一点（退化曲线）也会抛错', () =>
        {
            const sampler: CurveDeformSampler = { getPoint: () => ({ x: 1, y: 1, z: 1 }) };
            expect(() => curveDeformPositions([0, 0, 0, 0, 0, 1], { axis: 'z', curve: sampler }))
                .toThrow(/曲线长度为 0/);
        });

        it('bend 模式缺少 curve 会抛错', () =>
        {
            expect(() => curveDeformPositions([0, 0, 0, 0, 0, 1], { axis: 'z' }))
                .toThrow(/必须提供 curve/);
        });
    });

    describe('扭转（twist）', () =>
    {
        it('★ 扭转角 0 为恒等', () =>
        {
            const positions = [1, 0, 0, 1, 0, 0.5, 1, 0, 1];
            const result = curveDeformPositions(positions, { axis: 'z', mode: 'twist', twist: 0 });
            const v = toVertices(result.positions);

            expect(v[0]).toEqual([1, 0, 0]);
            expect(v[1][0]).toBeCloseTo(1, 10);
            expect(v[1][1]).toBeCloseTo(0, 10);
            expect(v[2][0]).toBeCloseTo(1, 10);
            expect(v[2][1]).toBeCloseTo(0, 10);
            expect(result.maxDisplacement).toBeCloseTo(0, 10);
            expect(result.curveLength).toBe(0);
        });

        it('★ 扭转角 360°：末端截面旋转一整圈后与起始朝向重合', () =>
        {
            const positions = [1, 0, 0, 1, 0, 0.5, 1, 0, 1];
            const result = curveDeformPositions(positions, { axis: 'z', mode: 'twist', twist: Math.PI * 2 });
            const v = toVertices(result.positions);

            // t=0 起点不变
            expect(v[0][0]).toBeCloseTo(1, 10);
            expect(v[0][1]).toBeCloseTo(0, 10);
            // t=1 旋转 2π，回到原偏移
            expect(v[2][0]).toBeCloseTo(1, 10);
            expect(v[2][1]).toBeCloseTo(0, 10);
            // t=0.5 旋转 π，偏移翻向 -x
            expect(v[1][0]).toBeCloseTo(-1, 10);
            expect(v[1][1]).toBeCloseTo(0, 10);
        });

        it('扭转角 π/2：正中截面从 +x 转到 +y', () =>
        {
            const result = curveDeformPositions([1, 0, 0, 1, 0, 1], {
                axis: 'z',
                mode: 'twist',
                twist: Math.PI / 2,
                rangeMin: 0,
                rangeMax: 1,
            });
            const v = toVertices(result.positions);

            expect(v[0][0]).toBeCloseTo(1, 10);
            expect(v[0][1]).toBeCloseTo(0, 10);
            expect(v[1][0]).toBeCloseTo(0, 10);
            expect(v[1][1]).toBeCloseTo(1, 10);
        });

        it('★ 沿 x 轴扭转 π/2：偏移从 +y 转到 +z', () =>
        {
            // axis=x 时旋转平面为 (y,z)，起点 (0,1,0) 在末端旋到 (0,0,1)
            const result = curveDeformPositions([0, 1, 0, 1, 1, 0], {
                axis: 'x',
                mode: 'twist',
                twist: Math.PI / 2,
                rangeMin: 0,
                rangeMax: 1,
            });
            const v = toVertices(result.positions);

            expect(v[0][0]).toBeCloseTo(0, 10);
            expect(v[0][1]).toBeCloseTo(1, 10);
            expect(v[0][2]).toBeCloseTo(0, 10);
            expect(v[1][0]).toBeCloseTo(1, 10);
            expect(v[1][1]).toBeCloseTo(0, 10);
            expect(v[1][2]).toBeCloseTo(1, 10);
        });

        it('★ 沿 y 轴扭转 π/2：偏移从 +z 转到 +x', () =>
        {
            // axis=y 时旋转平面为 (z,x)，起点 (0,0,1) 在末端旋到 (1,0,0)
            const result = curveDeformPositions([0, 0, 1, 0, 1, 1], {
                axis: 'y',
                mode: 'twist',
                twist: Math.PI / 2,
                rangeMin: 0,
                rangeMax: 1,
            });
            const v = toVertices(result.positions);

            expect(v[0][0]).toBeCloseTo(0, 10);
            expect(v[0][1]).toBeCloseTo(0, 10);
            expect(v[0][2]).toBeCloseTo(1, 10);
            expect(v[1][0]).toBeCloseTo(1, 10);
            expect(v[1][1]).toBeCloseTo(1, 10);
            expect(v[1][2]).toBeCloseTo(0, 10);
        });
    });

    describe('输入校验与统计', () =>
    {
        it('不修改输入数组，返回新数组', () =>
        {
            const positions = [0, 0, 0, 0, 0, 1];
            const snapshot = positions.slice();
            const result = curveDeformPositions(positions, {
                axis: 'z',
                curve: [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 }],
            });

            expect(positions).toEqual(snapshot);
            expect(result.positions).not.toBe(positions);
        });

        it('顶点坐标长度不是 3 的倍数会抛错', () =>
        {
            expect(() => curveDeformPositions([0, 0], { axis: 'z', mode: 'twist' })).toThrow(/3 的倍数/);
        });

        it('合法但为空的顶点数组返回空结果', () =>
        {
            const result = curveDeformPositions([], { axis: 'z' });
            expect(result.positions).toEqual([]);
            expect(result.vertexCount).toBe(0);
            expect(result.maxDisplacement).toBe(0);
            expect(result.averageDisplacement).toBe(0);
        });

        it('形变范围长度为 0 会抛错', () =>
        {
            // 所有顶点沿 z 都是 5，无法归一化参数
            expect(() => curveDeformPositions([0, 0, 5, 1, 1, 5], { axis: 'z', mode: 'twist', twist: 1 }))
                .toThrow(/范围长度为 0/);
        });

        it('非法形变轴会抛错', () =>
        {
            expect(() => curveDeformPositions([0, 0, 0, 0, 0, 1], { axis: 'w' as unknown as 'z', mode: 'twist' }))
                .toThrow(/非法形变轴/);
        });
    });

    describe('曲线长度工具', () =>
    {
        it('折线长度等于各段长度之和', () =>
        {
            const curve = [{ x: 0, y: 0, z: 0 }, { x: 2, y: 0, z: 0 }, { x: 2, y: 2, z: 0 }];
            expect(curveDeformCurveLength(curve)).toBeCloseTo(4, 10);
        });

        it('采样器曲线按等距采样后的折线计算长度', () =>
        {
            const sampler: CurveDeformSampler = { getPoint: (t) => ({ x: 0, y: 0, z: 3 * t }) };
            expect(curveDeformCurveLength(sampler, 8)).toBeCloseTo(3, 10);
        });

        it('退化曲线长度为 0', () =>
        {
            expect(curveDeformCurveLength([{ x: 1, y: 1, z: 1 }, { x: 1, y: 1, z: 1 }])).toBe(0);
        });
    });
});
