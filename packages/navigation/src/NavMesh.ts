import { MATHF_DEG2RAD, vec3Cross, vec3Dot, vec3Length, vec3ScaleNumber, vec3Sub } from '@feng3d/math';
import type { Vector3Like, WritableVector3Like } from '@feng3d/math';

/**
 * 导航网格构建参数。
 *
 * 生成规则（与 Recast 的第一阶段同构，但实现收敛为纯 TypeScript）：
 * 1. 焊接重复顶点，保证相邻三角形能按边配对；
 * 2. 只保留法线与 +Y 夹角不超过 `maxSlope` 的三角形（朝上的可行走面）；
 * 3. 把同一平面内相邻且合并后仍为凸多边形的三角形合并成尽量大的凸多边形；
 * 4. 丢弃面积小于 `minArea` 的多边形，并建立共享边邻接关系。
 *
 * 依赖取舍：本模块**不引入** recastnavigation / Detour / recast-wasm 等外部依赖——
 * 它们要么是 C++ 编译产物（体积与构建链成本高），要么是 WASM 包（启动异步、打包体积大），
 * 与「源码发布的子包 / 可被 tree-shake」的仓库形态冲突。这里用纯 TypeScript 覆盖
 * 「生成 + 查询」的主干，代价是几何清理不如 Recast 完整（见模块 README 的后续阶段）。
 */
export interface NavMeshBuildSettings
{
    /** 允许行走的最大坡度（角度，0–90），默认 45。 */
    readonly maxSlope?: number;
    /** 面积小于该值（平方单位）的多边形会被丢弃，默认 1e-4。 */
    readonly minArea?: number;
    /** 顶点焊接容差（世界单位），默认 1e-4；设为 0 时按精确坐标焊接。 */
    readonly weldTolerance?: number;
    /**
     * 是否把法线朝下的三角形翻转为朝上的可行走面。
     *
     * 默认 `false`：只接受朝上的面（背面 / 天花板被剔除）。
     * 设为 `true` 可兼容反向环绕的导入模型——此时会同时翻转三角形顶点顺序，保证多边形
     * 仍按法线方向逆时针环绕。坡度判定本身始终用 `|normal.y|`，与环绕方向无关。
     */
    readonly flipNormals?: boolean;
}

/** 实际生效的构建参数（默认值已填充）。 */
export type ResolvedNavMeshBuildSettings = Required<NavMeshBuildSettings>;

/**
 * 输入网格（与 `Geometry` 的顶点 / 索引数据同形）。
 *
 * 默认按「法线朝上」的环绕方向解释三角形；反向环绕的模型可设置
 * {@link NavMeshBuildSettings.flipNormals} 为 `true` 来自动翻转。
 */
export interface NavMeshGeometry
{
    /** 顶点坐标，每 3 个数字一个点。 */
    readonly positions: readonly number[];
    /** 三角形索引，每 3 个索引一个三角形。 */
    readonly indices: readonly number[];
}

/** 导航网格包围盒。 */
export interface NavMeshBounds
{
    /** 最小角点。 */
    readonly min: Vector3Like;
    /** 最大角点。 */
    readonly max: Vector3Like;
}

/** 导航网格多边形（凸多边形，顶点按法线方向逆时针环绕）。 */
export interface NavMeshPolygon
{
    /** 多边形索引（等于在 `NavMesh.polygons` 中的下标）。 */
    readonly index: number;
    /** 顶点索引环（指向 `NavMesh.vertices`）。 */
    readonly vertices: readonly number[];
    /**
     * 与 `vertices` 平行的邻接表：
     * 第 `i` 条边（`vertices[i]` → `vertices[(i + 1) % n]`）的邻接多边形下标，`-1` 表示边界。
     */
    readonly neighbors: readonly number[];
    /** 多边形中心（顶点均值；凸多边形的均值点必在内部）。 */
    readonly center: Vector3Like;
    /** 多边形法线（单位向量，指向可行走侧）。 */
    readonly normal: Vector3Like;
    /** 多边形面积（平方单位）。 */
    readonly area: number;
}

/** 生成统计（用于诊断，不参与寻路）。 */
export interface NavMeshStats
{
    /** 输入三角形总数（`indices.length / 3`，含无效三角形）。 */
    readonly inputTriangleCount: number;
    /** 通过坡度与朝向筛选的三角形数量。 */
    readonly walkableTriangleCount: number;
    /** 因超过合并上限而被跳过合并的平面分组数量。 */
    readonly skippedMergePlaneCount: number;
}

/** 导航网格（纯数据，可作为运行时只读结果保存或序列化）。 */
export interface NavMesh
{
    /** 焊接后的顶点表。 */
    readonly vertices: readonly Vector3Like[];
    /** 凸多边形表。 */
    readonly polygons: readonly NavMeshPolygon[];
    /** 包围盒。 */
    readonly bounds: NavMeshBounds;
    /** 实际生效的构建参数。 */
    readonly settings: ResolvedNavMeshBuildSettings;
    /** 生成统计。 */
    readonly stats: NavMeshStats;
}

/**
 * 合并阶段的规模上限：同一平面上的初始三角形超过该数量时跳过合并。
 *
 * 贪心合并每次成功都要重建边表，最坏复杂度 O(n²)；对超大平面（如地形）先直接
 * 以三角形为多边形（仍是合法导航网格，只是没那么简化），避免生成过程卡死。
 * 后续阶段会换成按 tile 分块 + 更优的轮廓合并算法。
 */
const MAX_MERGE_TRIANGLES = 4000;

/** 工作态多边形（生成过程中的可变结构）。 */
interface WorkingPolygon
{
    /** 顶点索引环。 */
    vertices: number[];
    /** 平面法线（单位向量，朝上）。 */
    normal: WritableVector3Like;
    /** 面积（平方单位）。 */
    area: number;
}

/** 边表项：某条有向边（a → b）属于哪个多边形的第几条边。 */
interface EdgeReference
{
    /** 多边形下标。 */
    polygon: number;
    /** 边下标。 */
    edge: number;
}

/**
 * 从三角网格生成导航网格。
 *
 * @param geometry 输入网格（顶点坐标数组 + 三角形索引数组）
 * @param settings 构建参数；缺省时使用 {@link DEFAULT_NAV_MESH_BUILD_SETTINGS}
 * @returns 导航网格；没有任何可行走多边形时返回 `null`
 */
export function navMeshBuild(geometry: NavMeshGeometry, settings: NavMeshBuildSettings = {}): NavMesh | null
{
    const resolved = resolveSettings(settings);
    if (!resolved) return null;

    const positions = geometry.positions;
    const indices = geometry.indices;
    if (positions.length < 9 || indices.length < 3) return null;
    if (positions.length % 3 !== 0 || indices.length % 3 !== 0) return null;

    const welded = weldVertices(positions, resolved.weldTolerance);
    const vertices = welded.vertices;
    const indexMap = welded.indexMap;
    const minCosSlope = Math.cos(resolved.maxSlope * MATHF_DEG2RAD);
    let walkableTriangleCount = 0;

    // 按平面分组：只有同平面的相邻三角形才允许合并（合并结果必须保持平面）。
    const groups = new Map<string, WorkingPolygon[]>();
    for (let i = 0; i < indices.length; i += 3)
    {
        const a = indexMap[indices[i]];
        const b = indexMap[indices[i + 1]];
        const c = indexMap[indices[i + 2]];
        // 越界索引视为无效三角形，跳过而不是抛错（与 `null` 返回语义一致）
        if (a === undefined || b === undefined || c === undefined) continue;
        if (a === b || b === c || c === a) continue;

        // `Vector3Like` 顶点已由焊接阶段保证存在
        const pa = vertices[a];
        const pb = vertices[b];
        const pc = vertices[c];
        const cross = vec3Cross(vec3Sub(pb, pa), vec3Sub(pc, pa));
        const crossLength = vec3Length(cross);
        if (crossLength < 1e-12) continue;

        const normal = vec3ScaleNumber(cross, 1 / crossLength);
        // 坡度始终用 |normal.y| 判定，与三角形环绕方向无关
        if (Math.abs(normal.y) < minCosSlope) continue;

        // 朝向由 normal.y 符号判定：向下的面默认视为背面；flipNormals 时翻转为朝上
        let loop: number[] = [a, b, c];
        let upNormal = normal;
        if (normal.y < 0)
        {
            if (!resolved.flipNormals) continue;
            upNormal = { x: -normal.x, y: -normal.y, z: -normal.z };
            loop = [a, c, b];
        }
        walkableTriangleCount++;

        const key = planeKey(upNormal, vec3Dot(upNormal, pa));
        const polygon: WorkingPolygon = {
            vertices: loop,
            normal: upNormal,
            area: 0.5 * crossLength,
        };
        const group = groups.get(key);
        if (group) group.push(polygon);
        else groups.set(key, [polygon]);
    }

    let skippedMergePlaneCount = 0;
    const workingPolygons: WorkingPolygon[] = [];
    groups.forEach((group) =>
    {
        if (group.length > MAX_MERGE_TRIANGLES)
        {
            skippedMergePlaneCount++;
            // 不静默降级：保留三角形级多边形仍是合法导航网格，但调用方需要知道这次没有简化
            console.warn(
                `[navigation] 同一平面有 ${group.length} 个三角形，超过合并上限 ${MAX_MERGE_TRIANGLES}；`
                + '本次保留三角形级多边形（仍可寻路，但未做简化）。可减少单个平面的三角形数，或等待阶段 2 的 tile 化。',
            );
            group.forEach((polygon) => workingPolygons.push(polygon));
            return;
        }
        mergeCoplanarPolygons(group, vertices, minCosSlope).forEach((polygon) => workingPolygons.push(polygon));
    });

    const keptPolygons = workingPolygons.filter((polygon) => polygon.area >= resolved.minArea);
    if (keptPolygons.length === 0) return null;

    return createNavMesh(keptPolygons, vertices, resolved, {
        inputTriangleCount: indices.length / 3,
        walkableTriangleCount,
        skippedMergePlaneCount,
    });
}

/** 默认构建参数。 */
export const DEFAULT_NAV_MESH_BUILD_SETTINGS: ResolvedNavMeshBuildSettings = {
    maxSlope: 45,
    minArea: 1e-4,
    weldTolerance: 1e-4,
    flipNormals: false,
};

/**
 * 补齐默认值并校验参数。
 *
 * @param settings 用户参数
 * @returns 生效参数；参数非法时返回 `null`
 */
function resolveSettings(settings: NavMeshBuildSettings): ResolvedNavMeshBuildSettings | null
{
    const resolved: ResolvedNavMeshBuildSettings = {
        maxSlope: settings.maxSlope ?? DEFAULT_NAV_MESH_BUILD_SETTINGS.maxSlope,
        minArea: settings.minArea ?? DEFAULT_NAV_MESH_BUILD_SETTINGS.minArea,
        weldTolerance: settings.weldTolerance ?? DEFAULT_NAV_MESH_BUILD_SETTINGS.weldTolerance,
        flipNormals: settings.flipNormals ?? DEFAULT_NAV_MESH_BUILD_SETTINGS.flipNormals,
    };
    if (!Number.isFinite(resolved.maxSlope) || resolved.maxSlope < 0 || resolved.maxSlope > 90) return null;
    if (!Number.isFinite(resolved.minArea) || resolved.minArea < 0) return null;
    if (!Number.isFinite(resolved.weldTolerance) || resolved.weldTolerance < 0) return null;

    return resolved;
}

/**
 * 焊接重复顶点：把坐标相同（或在容差内）的顶点映射到同一个下标。
 *
 * @param positions 原始顶点坐标（每 3 个数字一个点）
 * @param tolerance 焊接容差
 * @returns 焊接后的顶点表与「原始顶点下标 → 焊接后下标」映射
 */
function weldVertices(positions: readonly number[], tolerance: number)
{
    const vertices: Vector3Like[] = [];
    const indexMap: number[] = [];
    const buckets = new Map<string, number[]>();
    const invTolerance = tolerance > 0 ? 1 / tolerance : 0;
    const toleranceSquared = tolerance * tolerance;

    for (let i = 0; i < positions.length; i += 3)
    {
        const x = positions[i];
        const y = positions[i + 1];
        const z = positions[i + 2];
        const cx = Math.round(x * invTolerance);
        const cy = Math.round(y * invTolerance);
        const cz = Math.round(z * invTolerance);
        let welded = -1;

        if (invTolerance > 0)
        {
            // 容差网格的相邻 3×3×3 格都可能落在同一容差内
            for (let dx = -1; dx <= 1 && welded < 0; dx++)
            {
                for (let dy = -1; dy <= 1 && welded < 0; dy++)
                {
                    for (let dz = -1; dz <= 1 && welded < 0; dz++)
                    {
                        const bucket = buckets.get(`${cx + dx},${cy + dy},${cz + dz}`);
                        if (!bucket) continue;
                        for (const candidate of bucket)
                        {
                            const vertex = vertices[candidate];
                            const ddx = vertex.x - x;
                            const ddy = vertex.y - y;
                            const ddz = vertex.z - z;
                            if (ddx * ddx + ddy * ddy + ddz * ddz <= toleranceSquared)
                            {
                                welded = candidate;
                                break;
                            }
                        }
                    }
                }
            }
        }
        else
        {
            const exact = buckets.get(`${x},${y},${z}`);
            if (exact && exact.length > 0) welded = exact[0];
        }

        if (welded < 0)
        {
            welded = vertices.length;
            vertices.push({ x, y, z });
            const key = invTolerance > 0 ? `${cx},${cy},${cz}` : `${x},${y},${z}`;
            const bucket = buckets.get(key);
            if (bucket) bucket.push(welded);
            else buckets.set(key, [welded]);
        }
        indexMap.push(welded);
    }

    return { vertices, indexMap };
}

/**
 * 平面分组键：法线与平面距离都量化到 1e-4，避免相邻三角形的浮点误差阻止合并。
 *
 * @param normal 单位法线
 * @param distance 平面到原点的有符号距离
 */
function planeKey(normal: Vector3Like, distance: number): string
{
    return `${quantize(normal.x)},${quantize(normal.y)},${quantize(normal.z)},${quantize(distance)}`;
}

/**
 * 量化到 1e-4。
 *
 * @param value 原始值
 */
function quantize(value: number): number
{
    return Math.round(value * 1e4) / 1e4;
}

/**
 * 合并同一平面内相邻的三角形 / 多边形，直到没有可合并的凸并集为止。
 *
 * @param polygons 同平面的初始多边形（通常是三角形）
 * @param vertices 焊接后的顶点表
 * @param minCosSlope 可行走坡度阈值（用于二次校验法线方向）
 * @returns 合并后的凸多边形
 */
function mergeCoplanarPolygons(polygons: WorkingPolygon[], vertices: readonly Vector3Like[], minCosSlope: number): WorkingPolygon[]
{
    const result = polygons.slice();
    let changed = true;

    while (changed)
    {
        changed = false;
        const edgeMap = buildEdgeMap(result);

        for (let i = 0; i < result.length; i++)
        {
            const polygon = result[i];
            const edgeCount = polygon.vertices.length;
            for (let edge = 0; edge < edgeCount; edge++)
            {
                const a = polygon.vertices[edge];
                const b = polygon.vertices[(edge + 1) % edgeCount];
                const references = edgeMap.get(`${b},${a}`);
                // 只与恰好一条反向边配对；非流形边（>1）不合并
                if (!references || references.length !== 1) continue;
                const neighbor = references[0];
                if (neighbor.polygon <= i) continue;

                const merged = mergeAtEdge(polygon, edge, result[neighbor.polygon], neighbor.edge, vertices);
                if (!merged) continue;
                if (merged.normal.y < minCosSlope) continue;

                result[i] = merged;
                result.splice(neighbor.polygon, 1);
                changed = true;
                break;
            }
            if (changed) break;
        }
    }

    return result;
}

/**
 * 建立有向边 → 多边形/边下标的多重映射。
 *
 * @param polygons 多边形表
 */
function buildEdgeMap(polygons: readonly WorkingPolygon[]): Map<string, EdgeReference[]>
{
    const edgeMap = new Map<string, EdgeReference[]>();
    for (let polygonIndex = 0; polygonIndex < polygons.length; polygonIndex++)
    {
        const loop = polygons[polygonIndex].vertices;
        for (let edge = 0; edge < loop.length; edge++)
        {
            const a = loop[edge];
            const b = loop[(edge + 1) % loop.length];
            const key = `${a},${b}`;
            const references = edgeMap.get(key);
            if (references) references.push({ polygon: polygonIndex, edge });
            else edgeMap.set(key, [{ polygon: polygonIndex, edge }]);
        }
    }

    return edgeMap;
}

/**
 * 沿共享边合并两个多边形，并校验结果是简单凸多边形。
 *
 * @param first 第一个多边形
 * @param edge 共享边在 `first.vertices` 中的下标（边为 `a → b`）
 * @param second 第二个多边形（含反向边 `b → a`）
 * @param reverseEdge 反向边在 `second.vertices` 中的下标
 * @param vertices 焊接后的顶点表
 * @returns 合并后的多边形；不能合并时返回 `null`
 */
function mergeAtEdge(
    first: WorkingPolygon,
    edge: number,
    second: WorkingPolygon,
    reverseEdge: number,
    vertices: readonly Vector3Like[],
): WorkingPolygon | null
{
    const firstLoop = first.vertices;
    const secondLoop = second.vertices;
    const a = firstLoop[edge];
    const mergedLoop: number[] = [a];

    // 从 `second` 的 a 点出发，沿其正向绕行到 b 点
    let index = (reverseEdge + 2) % secondLoop.length;
    while (true)
    {
        mergedLoop.push(secondLoop[index]);
        if (index === reverseEdge) break;
        index = (index + 1) % secondLoop.length;
    }

    // 再从 `first` 的 b 点继续绕行回 a 点（a 已在开头，不重复）
    index = (edge + 2) % firstLoop.length;
    while (index !== edge)
    {
        mergedLoop.push(firstLoop[index]);
        index = (index + 1) % firstLoop.length;
    }

    // 顶点重复意味着并集不是简单多边形（例如只在一点相接）
    const uniqueVertices = new Set(mergedLoop);
    if (uniqueVertices.size !== mergedLoop.length) return null;
    if (!isConvexLoop(mergedLoop, vertices, first.normal)) return null;

    const area = polygonArea(mergedLoop, vertices);
    const expectedArea = first.area + second.area;
    if (Math.abs(area - expectedArea) > expectedArea * 1e-4 + 1e-9) return null;

    return { vertices: mergedLoop, normal: first.normal, area };
}

/**
 * 判断顶点环是否为凸多边形（允许共线点）。
 *
 * @param loop 顶点索引环
 * @param vertices 顶点表
 * @param normal 平面法线
 */
function isConvexLoop(loop: readonly number[], vertices: readonly Vector3Like[], normal: Vector3Like): boolean
{
    for (let i = 0; i < loop.length; i++)
    {
        const p0 = vertices[loop[i]];
        const p1 = vertices[loop[(i + 1) % loop.length]];
        const p2 = vertices[loop[(i + 2) % loop.length]];
        const edge0 = vec3Sub(p1, p0);
        const edge1 = vec3Sub(p2, p1);
        const length0 = vec3Length(edge0);
        const length1 = vec3Length(edge1);
        if (length0 < 1e-12 || length1 < 1e-12) return false;
        if (vec3Dot(vec3Cross(edge0, edge1), normal) < -1e-6 * length0 * length1) return false;
    }

    return true;
}

/**
 * 计算三维多边形面积（Newell 向量长度的一半）。
 *
 * @param loop 顶点索引环
 * @param vertices 顶点表
 */
function polygonArea(loop: readonly number[], vertices: readonly Vector3Like[]): number
{
    let x = 0;
    let y = 0;
    let z = 0;
    for (let i = 0; i < loop.length; i++)
    {
        const a = vertices[loop[i]];
        const b = vertices[loop[(i + 1) % loop.length]];
        x += (a.y - b.y) * (a.z + b.z);
        y += (a.z - b.z) * (a.x + b.x);
        z += (a.x - b.x) * (a.y + b.y);
    }

    return 0.5 * Math.hypot(x, y, z);
}

/**
 * 把工作态多边形整理成只读的 `NavMesh`：压缩顶点、计算中心与邻接表。
 *
 * @param polygons 最终保留的多边形
 * @param vertices 焊接后的顶点表
 * @param settings 生效参数
 * @param stats 生成统计
 */
function createNavMesh(
    polygons: readonly WorkingPolygon[],
    vertices: readonly Vector3Like[],
    settings: ResolvedNavMeshBuildSettings,
    stats: NavMeshStats,
): NavMesh
{
    const vertexRemap = new Map<number, number>();
    const meshVertices: Vector3Like[] = [];
    const polygonLoops: number[][] = [];
    const polygonNormals: Vector3Like[] = [];
    const polygonAreas: number[] = [];

    for (const polygon of polygons)
    {
        const loop: number[] = [];
        for (const vertexIndex of polygon.vertices)
        {
            let remapped = vertexRemap.get(vertexIndex);
            if (remapped === undefined)
            {
                remapped = meshVertices.length;
                vertexRemap.set(vertexIndex, remapped);
                meshVertices.push(vertices[vertexIndex]);
            }
            loop.push(remapped);
        }
        polygonLoops.push(loop);
        polygonNormals.push(polygon.normal);
        polygonAreas.push(polygon.area);
    }

    const neighbors = buildNeighbors(polygonLoops);
    const meshPolygons: NavMeshPolygon[] = polygonLoops.map((loop, index) => ({
        index,
        vertices: loop,
        neighbors: neighbors[index],
        center: averagePoint(loop, meshVertices),
        normal: polygonNormals[index],
        area: polygonAreas[index],
    }));

    return {
        vertices: meshVertices,
        polygons: meshPolygons,
        bounds: boundsOf(meshVertices),
        settings,
        stats,
    };
}

/**
 * 由多边形顶点环建立邻接表：只有恰好配对的反向边才算连通。
 *
 * @param loops 多边形顶点索引环
 * @returns 与每个环平行的邻接表
 */
function buildNeighbors(loops: readonly (readonly number[])[]): number[][]
{
    const edgeMap = new Map<string, EdgeReference[]>();
    for (let polygon = 0; polygon < loops.length; polygon++)
    {
        const loop = loops[polygon];
        for (let edge = 0; edge < loop.length; edge++)
        {
            const key = `${loop[edge]},${loop[(edge + 1) % loop.length]}`;
            const references = edgeMap.get(key);
            if (references) references.push({ polygon, edge });
            else edgeMap.set(key, [{ polygon, edge }]);
        }
    }

    const neighbors = loops.map((loop) => loop.map(() => -1));
    for (let polygon = 0; polygon < loops.length; polygon++)
    {
        const loop = loops[polygon];
        for (let edge = 0; edge < loop.length; edge++)
        {
            const a = loop[edge];
            const b = loop[(edge + 1) % loop.length];
            const references = edgeMap.get(`${b},${a}`);
            if (references && references.length === 1) neighbors[polygon][edge] = references[0].polygon;
        }
    }

    return neighbors;
}

/**
 * 计算顶点环的均值点。
 *
 * @param loop 顶点索引环
 * @param vertices 顶点表
 */
function averagePoint(loop: readonly number[], vertices: readonly Vector3Like[]): Vector3Like
{
    let x = 0;
    let y = 0;
    let z = 0;
    for (const vertexIndex of loop)
    {
        const vertex = vertices[vertexIndex];
        x += vertex.x;
        y += vertex.y;
        z += vertex.z;
    }

    return { x: x / loop.length, y: y / loop.length, z: z / loop.length };
}

/**
 * 计算包围盒。
 *
 * @param vertices 顶点表
 */
function boundsOf(vertices: readonly Vector3Like[]): NavMeshBounds
{
    const min: WritableVector3Like = { x: Infinity, y: Infinity, z: Infinity };
    const max: WritableVector3Like = { x: -Infinity, y: -Infinity, z: -Infinity };
    for (const vertex of vertices)
    {
        min.x = Math.min(min.x, vertex.x);
        min.y = Math.min(min.y, vertex.y);
        min.z = Math.min(min.z, vertex.z);
        max.x = Math.max(max.x, vertex.x);
        max.y = Math.max(max.y, vertex.y);
        max.z = Math.max(max.z, vertex.z);
    }

    return { min, max };
}
