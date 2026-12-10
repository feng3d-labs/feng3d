import { describe, expect, it } from 'vitest';
import { generateTree, MAX_TREE_BRANCHES, resolveTreeParams } from '../src/procedural/TreeGenerator';
import type { TreeData, TreeGeneratorParams } from '../src/procedural/TreeGenerator';

/**
 * `TreeGenerator` 的核心行为（issue #130 阶段 1）。
 *
 * 这些用例不依赖 GPU / 浏览器：生成器是纯函数，只做数值与数组计算。覆盖：
 * - 确定性（同一 seed 逐位一致、不同 seed 改变结果）；
 * - 参数边界（层数 0 / 1、半径 0）；
 * - 分支数 / 顶点数 / 三角形数 / 叶簇数符合公式；
 * - 网格数据不出现 NaN / Infinity / 索引越界。
 */

/** 分支总数公式：sum(b^i, i = 0..levels)；b = 0 时只有树干。 */
function expectedBranchCount(levels: number, branchesPerLevel: number): number
{
    let count = 0;
    for (let i = 0; i <= levels; i++) count += Math.pow(branchesPerLevel, i);

    return count;
}

function flatten(data: TreeData): number[]
{
    return [
        ...Array.from(data.woodMesh.positions),
        ...Array.from(data.woodMesh.normals),
        ...Array.from(data.woodMesh.uvs),
        ...Array.from(data.woodMesh.indices),
        ...Array.from(data.leafMesh.positions),
        ...Array.from(data.leafMesh.indices),
    ];
}

const BASE: TreeGeneratorParams = {
    seed: 2026,
    height: 10,
    trunkRadius: 0.5,
    branchLevels: 3,
    branchesPerLevel: 3,
    radialSegments: 5,
    lengthSegments: 3,
    leafDensity: 1,
    leavesPerCluster: 2,
};

describe('TreeGenerator（issue #130）', () =>
{
    it('同一 seed + 同一参数输出逐位一致', () =>
    {
        const a = generateTree(BASE);
        const b = generateTree(BASE);

        expect(flatten(a)).toEqual(flatten(b));
        expect(a.segments).toEqual(b.segments);
        expect(a.leafClusters).toEqual(b.leafClusters);
        expect(a.stats).toEqual(b.stats);
    });

    it('不同 seed 改变分支方向与叶簇位置', () =>
    {
        const a = generateTree({ ...BASE, seed: 1 });
        const b = generateTree({ ...BASE, seed: 2 });

        expect(a.segments).not.toEqual(b.segments);
        expect(a.leafClusters).not.toEqual(b.leafClusters);
        expect(flatten(a)).not.toEqual(flatten(b));
    });

    it('层数 0：只有树干，末梢叶簇 1 个', () =>
    {
        const tree = generateTree({ ...BASE, branchLevels: 0 });

        expect(tree.segments).toHaveLength(1);
        expect(tree.segments[0].level).toBe(0);
        expect(tree.stats.branchCount).toBe(1);
        expect(tree.stats.leafClusterCount).toBe(1);
    });

    it('层数 1：树干 + branchesPerLevel 个分支', () =>
    {
        const tree = generateTree({ ...BASE, branchLevels: 1, branchesPerLevel: 3 });

        expect(tree.stats.branchCount).toBe(1 + 3);
        expect(tree.segments.filter((segment) => segment.level === 1)).toHaveLength(3);
    });

    it('半径 0：骨架保留，木头网格为空且不产生 NaN', () =>
    {
        const tree = generateTree({ ...BASE, trunkRadius: 0 });
        const params = resolveTreeParams(BASE);

        expect(tree.stats.branchCount).toBe(expectedBranchCount(params.branchLevels, params.branchesPerLevel));
        expect(tree.stats.vertexCount).toBe(0);
        expect(tree.stats.triangleCount).toBe(0);
        expect(tree.woodMesh.positions).toHaveLength(0);
        expect(tree.woodMesh.indices).toHaveLength(0);
        expect(Array.from(tree.woodMesh.positions).every(Number.isFinite)).toBe(true);
    });

    it('分支数符合 sum(b^i) 公式（多种层数 / 分支数组合）', () =>
    {
        const cases: [number, number][] = [[0, 0], [0, 4], [1, 1], [1, 3], [2, 2], [3, 3], [4, 2]];

        for (const [levels, branchesPerLevel] of cases)
        {
            const tree = generateTree({ ...BASE, branchLevels: levels, branchesPerLevel });
            expect(tree.stats.branchCount, `levels=${levels}, branchesPerLevel=${branchesPerLevel}`)
                .toBe(expectedBranchCount(levels, branchesPerLevel));
        }
    });

    it('顶点数 / 三角形数 / 叶簇数符合公式', () =>
    {
        const tree = generateTree(BASE);
        const params = resolveTreeParams(BASE);
        const branchCount = expectedBranchCount(params.branchLevels, params.branchesPerLevel);
        const tips = Math.pow(params.branchesPerLevel, params.branchLevels);

        expect(tree.stats.branchCount).toBe(branchCount);
        expect(tree.stats.vertexCount).toBe(branchCount * (params.lengthSegments + 1) * (params.radialSegments + 1));
        expect(tree.stats.triangleCount).toBe(branchCount * params.lengthSegments * params.radialSegments * 2);
        expect(tree.stats.leafClusterCount).toBe(tips);
        expect(tree.stats.leafVertexCount).toBe(tips * params.leavesPerCluster * 6);
        expect(tree.stats.leafTriangleCount).toBe(tips * params.leavesPerCluster * 8);
    });

    it('叶簇密度 0 时不输出叶簇，也不烘焙叶子网格', () =>
    {
        const tree = generateTree({ ...BASE, leafDensity: 0 });

        expect(tree.leafClusters).toHaveLength(0);
        expect(tree.stats.leafClusterCount).toBe(0);
        expect(tree.stats.leafVertexCount).toBe(0);
        expect(tree.leafMesh.positions).toHaveLength(0);
    });

    it('branchesPerLevel = 0 且层数 > 0：只有树干且没有末梢叶簇', () =>
    {
        const tree = generateTree({ ...BASE, branchesPerLevel: 0, branchLevels: 3 });

        expect(tree.stats.branchCount).toBe(1);
        expect(tree.stats.leafClusterCount).toBe(0);
    });

    it('网格数据全部有限、法线归一化、索引不越界', () =>
    {
        const tree = generateTree(BASE);

        for (const [name, mesh] of [['woodMesh', tree.woodMesh], ['leafMesh', tree.leafMesh]] as const)
        {
            const positions = Array.from(mesh.positions);
            const normals = Array.from(mesh.normals);
            const indices = Array.from(mesh.indices);

            expect(positions.every(Number.isFinite), `${name} positions`).toBe(true);
            expect(normals.every(Number.isFinite), `${name} normals`).toBe(true);
            expect(indices.every((index) => index >= 0 && index < positions.length / 3), `${name} indices`).toBe(true);

            for (let i = 0; i < normals.length; i += 3)
            {
                const length = Math.hypot(normals[i], normals[i + 1], normals[i + 2]);
                expect(Math.abs(length - 1), `${name} normal[${i / 3}]`).toBeLessThan(1e-5);
            }
        }
    });

    it('极端参数下分支数受安全上限约束', () =>
    {
        const tree = generateTree({
            ...BASE,
            branchLevels: 12,
            branchesPerLevel: 12,
            radialSegments: 3,
            lengthSegments: 1,
            leavesPerCluster: 0,
        });

        expect(tree.stats.branchCount).toBe(MAX_TREE_BRANCHES);
        expect(tree.stats.vertexCount).toBe(MAX_TREE_BRANCHES * 2 * 4);
        expect(Array.from(tree.woodMesh.positions).every(Number.isFinite)).toBe(true);
    });

    it('非法参数被夹取而不是抛异常', () =>
    {
        const resolved = resolveTreeParams({
            seed: Number.NaN,
            height: -5,
            trunkRadius: -1,
            branchLevels: -2,
            branchesPerLevel: -3,
            radialSegments: 0,
            lengthSegments: 0,
            leafDensity: 2,
        });

        expect(resolved.seed).toBe(1);
        expect(resolved.height).toBe(0);
        expect(resolved.trunkRadius).toBe(0);
        expect(resolved.branchLevels).toBe(0);
        expect(resolved.branchesPerLevel).toBe(0);
        expect(resolved.radialSegments).toBe(3);
        expect(resolved.lengthSegments).toBe(1);
        expect(resolved.leafDensity).toBe(1);
    });
});
