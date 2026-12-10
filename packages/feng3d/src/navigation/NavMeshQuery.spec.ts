import { describe, expect, it } from 'vitest';
import { navMeshBuild } from './NavMesh';
import type { NavMesh, NavMeshGeometry } from './NavMesh';
import { navMeshFindNearestPolygon, navMeshFindPath, navMeshGetPolygonAt } from './NavMeshQuery';

/**
 * 由单位格子拼出水平网格（相邻格子共享完全相同的边）。
 *
 * @param cells 格子坐标（`[x, z]`）
 */
function cellMesh(cells: readonly (readonly [number, number])[]): NavMeshGeometry
{
    const positions: number[] = [];
    const indices: number[] = [];
    for (const [cellX, cellZ] of cells)
    {
        const base = positions.length / 3;
        const minX = cellX;
        const minZ = cellZ;
        const maxX = minX + 1;
        const maxZ = minZ + 1;
        positions.push(minX, 0, minZ, maxX, 0, minZ, maxX, 0, maxZ, minX, 0, maxZ);
        indices.push(base, base + 2, base + 1, base, base + 3, base + 2);
    }

    return { positions, indices };
}

/**
 * 断言路径的每一段都落在导航网格内。
 *
 * @param navMesh 导航网格
 * @param path 路径点
 */
function expectPathInside(navMesh: NavMesh, path: readonly { readonly x: number, readonly y: number, readonly z: number }[]): void
{
    for (let i = 1; i < path.length; i++)
    {
        const from = path[i - 1];
        const to = path[i];
        for (let step = 0; step <= 20; step++)
        {
            const t = step / 20;
            const point = {
                x: from.x + (to.x - from.x) * t,
                y: from.y + (to.y - from.y) * t,
                z: from.z + (to.z - from.z) * t,
            };
            expect(navMeshGetPolygonAt(navMesh, point)).toBeGreaterThanOrEqual(0);
        }
    }
}

describe('navigation/NavMeshQuery', () =>
{
    it('单块平面内的直线路径只有起点与终点', () =>
    {
        const navMesh = navMeshBuild(cellMesh([[0, 0]]))!;
        const path = navMeshFindPath(navMesh, { x: 0.1, y: 0, z: 0.1 }, { x: 0.9, y: 0, z: 0.9 });

        expect(path).not.toBeNull();
        expect(path!.points.length).toBe(2);
        expect(path!.polygons).toEqual([0]);
        expect(path!.length).toBeCloseTo(Math.SQRT2 * 0.8, 6);
    });

    it('把 Y 吸附到导航网格表面', () =>
    {
        const navMesh = navMeshBuild(cellMesh([[0, 0]]))!;
        const path = navMeshFindPath(navMesh, { x: 0.2, y: 5, z: 0.2 }, { x: 0.8, y: -3, z: 0.8 });

        expect(path).not.toBeNull();
        expect(path!.points[0].y).toBeCloseTo(0, 6);
        expect(path!.points[path!.points.length - 1].y).toBeCloseTo(0, 6);
    });

    it('L 形走廊的路径经过内侧拐点且不穿出网格', () =>
    {
        const navMesh = navMeshBuild(cellMesh([[0, 0], [1, 0], [1, 1]]))!;
        const path = navMeshFindPath(navMesh, { x: 0.2, y: 0, z: 0.5 }, { x: 1.5, y: 0, z: 1.8 });

        expect(path).not.toBeNull();
        expect(path!.points.length).toBe(3);
        // 中间拐点应贴住内角 (1, 1)
        expect(path!.points[1].x).toBeCloseTo(1, 6);
        expect(path!.points[1].z).toBeCloseTo(1, 6);
        // 两段拐角长度之和；且必然长于「无视墙体」的直线距离
        expect(path!.length).toBeCloseTo(Math.hypot(0.8, 0.5) * 2, 6);
        expect(path!.length).toBeGreaterThan(Math.hypot(1.3, 1.3));
        expectPathInside(navMesh, path!.points);
    });

    it('绕开中间镂空区域（不穿墙）', () =>
    {
        // 3×3 去掉中心
        const cells: [number, number][] = [];
        for (let x = 0; x < 3; x++)
        {
            for (let z = 0; z < 3; z++)
            {
                if (x === 1 && z === 1) continue;
                cells.push([x, z]);
            }
        }
        const navMesh = navMeshBuild(cellMesh(cells))!;
        const path = navMeshFindPath(navMesh, { x: 0.5, y: 0, z: 1.5 }, { x: 2.5, y: 0, z: 1.5 });

        expect(path).not.toBeNull();
        expect(path!.length).toBeGreaterThan(2.1);
        expectPathInside(navMesh, path!.points);
    });

    it('不连通的两块网格返回 null', () =>
    {
        const navMesh = navMeshBuild(cellMesh([[0, 0], [5, 0]]))!;
        const path = navMeshFindPath(navMesh, { x: 0.5, y: 0, z: 0.5 }, { x: 5.5, y: 0, z: 0.5 });

        expect(path).toBeNull();
    });

    it('端点不在网格内时默认返回 null，允许吸附时返回路径', () =>
    {
        const navMesh = navMeshBuild(cellMesh([[0, 0]]))!;
        const start = { x: 1.5, y: 0, z: 0.5 };
        const end = { x: 0.5, y: 0, z: 0.5 };

        expect(navMeshFindPath(navMesh, start, end)).toBeNull();
        const snapped = navMeshFindPath(navMesh, start, end, { maxSnapDistance: 1 });
        expect(snapped).not.toBeNull();
        // 吸附点被夹到网格边界上，且确实落在网格内
        expect(snapped!.points[0].x).toBeCloseTo(1, 6);
        expect(navMeshGetPolygonAt(navMesh, snapped!.points[0])).toBeGreaterThanOrEqual(0);
    });

    it('定位与最近多边形查询', () =>
    {
        const navMesh = navMeshBuild(cellMesh([[0, 0], [5, 0]]))!;

        expect(navMeshGetPolygonAt(navMesh, { x: 0.5, y: 0, z: 0.5 })).toBeGreaterThanOrEqual(0);
        expect(navMeshGetPolygonAt(navMesh, { x: 3, y: 0, z: 0.5 })).toBe(-1);
        expect(navMeshFindNearestPolygon(navMesh, { x: 3, y: 0, z: 0.5 }, 1)).toBe(-1);
        expect(navMeshFindNearestPolygon(navMesh, { x: 3, y: 0, z: 0.5 }, 5)).toBeGreaterThanOrEqual(0);
    });

    it('同一多边形的路径长度为两点距离', () =>
    {
        const navMesh = navMeshBuild(cellMesh([[0, 0]]))!;
        const path = navMeshFindPath(navMesh, { x: 0.2, y: 0, z: 0.2 }, { x: 0.8, y: 0, z: 0.2 });

        expect(path).not.toBeNull();
        expect(path!.points.length).toBe(2);
        expect(path!.length).toBeCloseTo(0.6, 6);
    });
});
