import { describe, expect, it, vi } from 'vitest';
import { navMeshBuild } from '../src';
import type { NavMeshGeometry } from '../src';

/**
 * 由单位格子拼出水平网格：相邻格子共享完全相同的边，用于验证焊接与邻接。
 *
 * @param cells 格子坐标（`[x, z]`，每个格子覆盖 `[x, x + size] × [z, z + size]`）
 * @param size 格子边长
 */
function cellMesh(cells: readonly (readonly [number, number])[], size = 1): NavMeshGeometry
{
    const positions: number[] = [];
    const indices: number[] = [];
    for (const [cellX, cellZ] of cells)
    {
        const base = positions.length / 3;
        const minX = cellX * size;
        const maxX = minX + size;
        const minZ = cellZ * size;
        const maxZ = minZ + size;
        // 顶点按 +Y 法线方向环绕：v0 左下、v1 右下、v2 右上、v3 左上
        positions.push(minX, 0, minZ, maxX, 0, minZ, maxX, 0, maxZ, minX, 0, maxZ);
        indices.push(base, base + 2, base + 1, base, base + 3, base + 2);
    }

    return { positions, indices };
}

/**
 * 构造一块沿 +Z 方向升高的斜坡（法线朝上），用于验证坡度筛选与坡面投影。
 *
 * @param originX 斜坡起始 X
 * @param angleDeg 与水平面的夹角（度）
 */
function rampMesh(originX: number, angleDeg: number): NavMeshGeometry
{
    const radians = angleDeg * Math.PI / 180;
    const sin = Math.sin(radians);
    const cos = Math.cos(radians);

    return {
        positions: [
            originX, 0, 0,
            originX + 1, 0, 0,
            originX + 1, sin, cos,
            originX, sin, cos,
        ],
        indices: [0, 2, 1, 0, 3, 2],
    };
}

/**
 * 构造同一平面上互不共享顶点的三角形，用于验证合并上限的降级行为。
 *
 * @param triangleCount 三角形数量
 */
function manyTrianglesMesh(triangleCount: number): NavMeshGeometry
{
    const positions: number[] = [];
    const indices: number[] = [];
    for (let i = 0; i < triangleCount; i++)
    {
        const base = positions.length / 3;
        const x = (i % 100) * 2;
        const z = Math.floor(i / 100) * 2;
        // 法线 +Y：顶点顺序为 v0、v2、v1
        positions.push(x, 0, z, x + 1, 0, z, x, 0, z + 1);
        indices.push(base, base + 2, base + 1);
    }

    return { positions, indices };
}

describe('navigation/NavMeshBuild', () =>
{
    it('把两个三角形合并成一个凸多边形', () =>
    {
        const navMesh = navMeshBuild(cellMesh([[0, 0]]));

        expect(navMesh).not.toBeNull();
        expect(navMesh!.polygons.length).toBe(1);
        expect(navMesh!.polygons[0].vertices.length).toBe(4);
        expect(navMesh!.polygons[0].area).toBeCloseTo(1, 6);
        expect(navMesh!.polygons[0].normal.y).toBeCloseTo(1, 6);
        expect(navMesh!.polygons[0].center.x).toBeCloseTo(0.5, 6);
        expect(navMesh!.polygons[0].center.z).toBeCloseTo(0.5, 6);
        expect(navMesh!.polygons[0].neighbors).toEqual([-1, -1, -1, -1]);
        expect(navMesh!.bounds.min).toEqual({ x: 0, y: 0, z: 0 });
        expect(navMesh!.bounds.max).toEqual({ x: 1, y: 0, z: 1 });
        expect(navMesh!.stats).toEqual({
            inputTriangleCount: 2,
            walkableTriangleCount: 2,
            skippedMergePlaneCount: 0,
        });
    });

    it('把同平面的格子合并为尽量少的多边形（面积守恒）', () =>
    {
        const cells: [number, number][] = [];
        for (let x = 0; x < 4; x++)
        {
            for (let z = 0; z < 4; z++) cells.push([x, z]);
        }
        const navMesh = navMeshBuild(cellMesh(cells));

        expect(navMesh).not.toBeNull();
        const totalArea = navMesh!.polygons.reduce((sum, polygon) => sum + polygon.area, 0);
        expect(totalArea).toBeCloseTo(16, 6);
        // 16 个格子（32 个三角形）显然被合并了；这里不断言恰好 1 个，避免绑定贪心合并顺序
        expect(navMesh!.polygons.length).toBeLessThan(8);
    });

    it('不相连的两块平面保持为两个多边形且互不邻接', () =>
    {
        const navMesh = navMeshBuild(cellMesh([[0, 0], [5, 0]]));

        expect(navMesh).not.toBeNull();
        expect(navMesh!.polygons.length).toBe(2);
        for (const polygon of navMesh!.polygons)
        {
            expect(polygon.neighbors.every((neighbor) => neighbor < 0)).toBe(true);
        }
    });

    it('保留坡度内的斜坡，剔除超过 maxSlope 的斜坡', () =>
    {
        const shallow = navMeshBuild(rampMesh(0, 30), { maxSlope: 45 });
        expect(shallow).not.toBeNull();
        expect(shallow!.polygons.length).toBe(1);
        expect(shallow!.polygons[0].normal.y).toBeCloseTo(Math.cos(Math.PI / 6), 6);

        const steep = navMeshBuild(rampMesh(0, 60), { maxSlope: 45 });
        expect(steep).toBeNull();

        // 同一个 30° 斜坡在更严格的坡度参数下也应被剔除
        expect(navMeshBuild(rampMesh(0, 30), { maxSlope: 20 })).toBeNull();
    });

    it('反向环绕的面默认剔除，flipNormals 时翻转后可用', () =>
    {
        const geometry = cellMesh([[0, 0]]);
        // 反转环绕方向 → 法线朝 -Y
        const reversed: NavMeshGeometry = {
            positions: geometry.positions,
            indices: [0, 1, 2, 0, 2, 3],
        };

        // 默认只接受朝上的面；反向环绕的模型需要显式开启 flipNormals
        expect(navMeshBuild(reversed)).toBeNull();
        const flipped = navMeshBuild(reversed, { flipNormals: true });
        expect(flipped).not.toBeNull();
        expect(flipped!.polygons.length).toBe(1);
        expect(flipped!.polygons[0].normal.y).toBeCloseTo(1, 6);
        expect(flipped!.polygons[0].area).toBeCloseTo(1, 6);
    });

    it('面积小于 minArea 的多边形被丢弃', () =>
    {
        expect(navMeshBuild(cellMesh([[0, 0]]), { minArea: 2 })).toBeNull();
        expect(navMeshBuild(cellMesh([[0, 0]]), { minArea: 0.5 })).not.toBeNull();
    });

    it('空网格、退化三角形与非法长度都返回 null', () =>
    {
        expect(navMeshBuild({ positions: [], indices: [] })).toBeNull();
        expect(navMeshBuild({ positions: [0, 0, 0], indices: [] })).toBeNull();
        expect(navMeshBuild({ positions: [0, 0, 0, 1, 0, 0], indices: [0, 1] })).toBeNull();
        expect(navMeshBuild({ positions: [0, 0, 0, 1, 0, 0, 2, 0, 0], indices: [0, 1, 2] })).toBeNull();
        // 越界索引被跳过
        expect(navMeshBuild({ positions: [0, 0, 0, 1, 0, 0, 1, 0, 1], indices: [0, 1, 9] })).toBeNull();
    });

    it('焊接重复顶点后相邻三角形才能共享边', () =>
    {
        // 同一个四边形，但两个三角形各自拥有一份顶点副本
        const navMesh = navMeshBuild({
            positions: [
                0, 0, 0, 1, 0, 0, 1, 0, 1,
                0, 0, 0, 1, 0, 1, 0, 0, 1,
            ],
            indices: [0, 2, 1, 3, 5, 4],
        });

        expect(navMesh).not.toBeNull();
        expect(navMesh!.polygons.length).toBe(1);
        expect(navMesh!.polygons[0].vertices.length).toBe(4);
    });

    it('同一平面超过合并上限时告警降级，但仍返回合法网格', () =>
    {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try
        {
            const navMesh = navMeshBuild(manyTrianglesMesh(4001));
            expect(navMesh).not.toBeNull();
            expect(navMesh!.stats.inputTriangleCount).toBe(4001);
            expect(navMesh!.stats.walkableTriangleCount).toBe(4001);
            expect(navMesh!.stats.skippedMergePlaneCount).toBe(1);
            // 跳过合并后每个三角形就是一个多边形
            expect(navMesh!.polygons.length).toBe(4001);
            expect(warn).toHaveBeenCalledTimes(1);
            expect(String(warn.mock.calls[0][0])).toContain('超过合并上限');
        }
        finally
        {
            warn.mockRestore();
        }
    });
});
