import { describe, expect, it } from 'vitest';
import {
    buildTrailGeometry,
    createTrailHistory,
    sampleTrailColor,
    sampleTrailWidth,
} from '../src/trail/trail';
import type { TrailColor, TrailPoint } from '../src/trail/trail';

/**
 * 拖尾纯逻辑单测（issue #7 阶段 1）。
 *
 * 覆盖任务要求的五项不变量：点数上限、最小间距过滤、宽度插值、颜色 alpha 渐变、
 * 零历史 / 单点不生成几何。另有条带几何的形状（顶点数 / 索引 / UV / 法线朝向）校验。
 */

const WHITE: TrailColor = { r: 1, g: 1, b: 1, a: 1 };
const CLEAR: TrailColor = { r: 0, g: 0, b: 0, a: 0 };

/** 两点距离 */
function distance(a: TrailPoint, b: TrailPoint): number
{
    return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

describe('createTrailHistory', () =>
{
    it('点数超过 maxPoints 时丢弃最旧点，最新点在前', () =>
    {
        const history = createTrailHistory({ maxPoints: 3, minDistance: 0 });

        for (let i = 0; i < 5; i++) history.push({ x: i, y: 0, z: 0 });

        expect(history.count).toBe(3);
        // 最新在前：保留 4、3、2
        expect(history.points.map((p) => p.x)).toEqual([4, 3, 2]);
        expect(history.points[0]).not.toBe(history.points[1]);
    });

    it('最小间距过滤：太近的点被丢弃，首点总是接受', () =>
    {
        const history = createTrailHistory({ maxPoints: 16, minDistance: 0.5 });

        expect(history.push({ x: 0, y: 0, z: 0 })).toBe(true);
        expect(history.push({ x: 0.1, y: 0, z: 0 })).toBe(false);
        expect(history.push({ x: 0.49, y: 0, z: 0 })).toBe(false);
        expect(history.push({ x: 0.6, y: 0, z: 0 })).toBe(true);
        expect(history.count).toBe(2);
    });

    it('minDistance 缺省为 0：重复点也被接受', () =>
    {
        const history = createTrailHistory({ maxPoints: 4 });

        expect(history.push({ x: 1, y: 2, z: 3 })).toBe(true);
        expect(history.push({ x: 1, y: 2, z: 3 })).toBe(true);
        expect(history.count).toBe(2);
    });

    it('maxPoints 至少为 1（非法值被钳制）', () =>
    {
        const history = createTrailHistory({ maxPoints: 0, minDistance: 0 });

        history.push({ x: 0, y: 0, z: 0 });
        history.push({ x: 1, y: 0, z: 0 });
        expect(history.count).toBe(1);
    });

    it('clear 清空历史', () =>
    {
        const history = createTrailHistory({ maxPoints: 4, minDistance: 0 });

        history.push({ x: 0, y: 0, z: 0 });
        history.clear();

        expect(history.count).toBe(0);
        expect(history.points).toEqual([]);
    });

    it('points 是只读视图（拷贝入参，后续改入参不影响历史）', () =>
    {
        const history = createTrailHistory({ maxPoints: 4, minDistance: 0 });
        const point = { x: 1, y: 2, z: 3 };

        history.push(point);
        (point as { x: number }).x = 99;

        expect(history.points[0].x).toBe(1);
    });
});

describe('sampleTrailWidth / sampleTrailColor', () =>
{
    it('宽度线性插值：起止端点精确、中点线性', () =>
    {
        expect(sampleTrailWidth(0, 2, 0.5)).toBe(2);
        expect(sampleTrailWidth(1, 2, 0.5)).toBe(0.5);
        expect(sampleTrailWidth(0.5, 2, 0.5)).toBeCloseTo(1.25, 10);
    });

    it('宽度越界被钳制到端点', () =>
    {
        expect(sampleTrailWidth(-1, 2, 0)).toBe(2);
        expect(sampleTrailWidth(2, 2, 0)).toBe(0);
    });

    it('颜色（含 alpha）线性插值', () =>
    {
        const middle = sampleTrailColor(0.5, { r: 1, g: 0, b: 0, a: 1 }, { r: 0, g: 0, b: 1, a: 0 });

        expect(middle.r).toBeCloseTo(0.5, 10);
        expect(middle.g).toBeCloseTo(0, 10);
        expect(middle.b).toBeCloseTo(0.5, 10);
        expect(middle.a).toBeCloseTo(0.5, 10);
    });

    it('颜色 alpha 端点取值', () =>
    {
        expect(sampleTrailColor(0, WHITE, CLEAR).a).toBe(1);
        expect(sampleTrailColor(1, WHITE, CLEAR).a).toBe(0);
    });
});

describe('buildTrailGeometry', () =>
{
    const options = {
        startWidth: 2,
        endWidth: 0,
        startColor: WHITE,
        endColor: CLEAR,
        facing: 'up' as const,
        up: { x: 0, y: 1, z: 0 },
    };

    it('零历史不生成几何', () =>
    {
        const geometry = buildTrailGeometry([], options);

        expect(geometry.positions).toEqual([]);
        expect(geometry.normals).toEqual([]);
        expect(geometry.uvs).toEqual([]);
        expect(geometry.colors).toEqual([]);
        expect(geometry.indices).toEqual([]);
    });

    it('单点不生成几何', () =>
    {
        const geometry = buildTrailGeometry([{ x: 0, y: 0, z: 0 }], options);

        expect(geometry.positions).toEqual([]);
        expect(geometry.indices).toEqual([]);
    });

    it('两点生成 4 个顶点 / 6 个索引，宽度沿长度衰减', () =>
    {
        const geometry = buildTrailGeometry([{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }], options);

        expect(geometry.positions.length).toBe(4 * 3);
        expect(geometry.normals.length).toBe(4 * 3);
        expect(geometry.uvs.length).toBe(4 * 2);
        expect(geometry.colors.length).toBe(4 * 4);
        expect(geometry.indices).toEqual([0, 1, 2, 1, 3, 2]);

        const headLeft = { x: geometry.positions[0], y: geometry.positions[1], z: geometry.positions[2] };
        const headRight = { x: geometry.positions[3], y: geometry.positions[4], z: geometry.positions[5] };
        const tailLeft = { x: geometry.positions[6], y: geometry.positions[7], z: geometry.positions[8] };
        const tailRight = { x: geometry.positions[9], y: geometry.positions[10], z: geometry.positions[11] };

        expect(distance(headLeft, headRight)).toBeCloseTo(2, 10);
        expect(distance(tailLeft, tailRight)).toBeCloseTo(0, 10);
    });

    it('顶点色 alpha 从头部 1 渐变到尾部 0', () =>
    {
        const geometry = buildTrailGeometry([
            { x: 0, y: 0, z: 0 },
            { x: 1, y: 0, z: 0 },
            { x: 2, y: 0, z: 0 },
        ], options);

        // 每顶点 4 分量；顶点顺序 [headL, headR, midL, midR, tailL, tailR]
        expect(geometry.colors[3]).toBeCloseTo(1, 10); // head alpha
        expect(geometry.colors[11]).toBeCloseTo(0.5, 10); // mid alpha（t = 0.5）
        expect(geometry.colors[19]).toBeCloseTo(0, 10); // tail alpha
    });

    it('UV：u 左右 0/1，v 沿长度 0 → 1', () =>
    {
        const geometry = buildTrailGeometry([
            { x: 0, y: 0, z: 0 },
            { x: 1, y: 0, z: 0 },
            { x: 2, y: 0, z: 0 },
        ], options);

        expect(geometry.uvs.slice(0, 8)).toEqual([0, 0, 1, 0, 0, 0.5, 1, 0.5]);
        expect(geometry.uvs.slice(8)).toEqual([0, 1, 1, 1]);
    });

    it('up 模式法线朝上', () =>
    {
        const geometry = buildTrailGeometry([{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }], options);

        expect(geometry.normals[1]).toBeCloseTo(1, 6);
        expect(geometry.normals[0]).toBeCloseTo(0, 6);
        expect(geometry.normals[2]).toBeCloseTo(0, 6);
    });

    it('billboard 模式：法线朝向相机侧', () =>
    {
        const geometry = buildTrailGeometry(
            [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }],
            { ...options, facing: 'billboard', cameraPosition: { x: 0, y: 0, z: 10 } },
        );

        expect(geometry.normals[2]).toBeGreaterThan(0.9); // 指向 +Z 相机
    });

    it('billboard 相机与切线平行时仍生成有限几何（退化回退）', () =>
    {
        const geometry = buildTrailGeometry(
            [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: -1 }],
            { ...options, facing: 'billboard', cameraPosition: { x: 0, y: 0, z: 10 } },
        );

        expect(geometry.positions).toHaveLength(12);
        expect(geometry.positions.every((value) => Number.isFinite(value))).toBe(true);
        expect(geometry.indices.every((index) => index >= 0 && index < 4)).toBe(true);
    });

    it('重合历史点不产生 NaN', () =>
    {
        const geometry = buildTrailGeometry([
            { x: 0, y: 0, z: 0 },
            { x: 0, y: 0, z: 0 },
            { x: 0, y: 0, z: 0 },
        ], options);

        expect(geometry.positions.every((value) => Number.isFinite(value))).toBe(true);
        expect(geometry.normals.every((value) => Number.isFinite(value))).toBe(true);
    });

    it('三点条带索引数 = 6 × (n − 1)，且索引不越界', () =>
    {
        const geometry = buildTrailGeometry([
            { x: 0, y: 0, z: 0 },
            { x: 1, y: 0, z: 0 },
            { x: 2, y: 0, z: 0 },
        ], options);

        expect(geometry.indices).toHaveLength(12);
        expect(Math.max(...geometry.indices)).toBeLessThan(geometry.positions.length / 3);
    });
});
