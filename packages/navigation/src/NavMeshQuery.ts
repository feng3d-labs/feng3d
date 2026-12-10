import { vec3Distance } from '@feng3d/math';
import type { Vector3Like } from '@feng3d/math';
import type { NavMesh, NavMeshPolygon } from './NavMesh';

/** 路径查询参数。 */
export interface NavMeshPathOptions
{
    /**
     * 起点 / 终点不在导航网格内时，允许吸附到最近多边形的最大距离（世界单位）。
     *
     * 默认 `0`：起终点必须落在某个多边形内（仅比较 XZ 投影，Y 会被投影到网格表面）。
     * 设成更大的值可以容忍「角色位置略微在网格外」的输入；负值等同于 0。
     */
    readonly maxSnapDistance?: number;
}

/** 一段导航路径。 */
export interface NavMeshPath
{
    /** 路径点（起点 + 拐点 + 终点，均已吸附到导航网格表面）。 */
    readonly points: readonly Vector3Like[];
    /** 依次经过的多边形下标。 */
    readonly polygons: readonly number[];
    /** 路径总长度（世界单位）。 */
    readonly length: number;
}

/** 二维点（`y` 是取反后的 z，使朝上的导航网格多边形在平面内呈逆时针）。 */
interface Point2
{
    readonly x: number;
    readonly y: number;
    /** 对应的导航网格顶点下标；起点 / 终点为 -1。 */
    readonly vertex: number;
}

/** 漏斗算法的门户（左 / 右边界点）。 */
interface Portal2
{
    readonly left: Point2;
    readonly right: Point2;
}

/** A* 开放列表节点。 */
interface OpenNode
{
    /** 多边形下标。 */
    readonly polygon: number;
    /** 估价 `f = g + h`。 */
    readonly f: number;
}

/**
 * 查询点所在的多边形。
 *
 * 只比较 XZ 投影（导航网格多边形的法线都朝上，投影不会退化）。
 *
 * @param navMesh 导航网格
 * @param point 世界坐标
 * @returns 多边形下标；不在任何多边形内时返回 `-1`
 */
export function navMeshGetPolygonAt(navMesh: NavMesh, point: Vector3Like): number
{
    for (const polygon of navMesh.polygons)
    {
        if (pointInPolygon(navMesh, polygon, point.x, point.z)) return polygon.index;
    }

    return -1;
}

/**
 * 查找距离点最近的多边形。
 *
 * @param navMesh 导航网格
 * @param point 世界坐标
 * @param maxDistance 允许的最大距离（XZ 平面距离），默认不限制
 * @returns 多边形下标；超出 `maxDistance` 时返回 `-1`
 */
export function navMeshFindNearestPolygon(navMesh: NavMesh, point: Vector3Like, maxDistance = Infinity): number
{
    let nearest = -1;
    let nearestDistanceSquared = Infinity;

    for (const polygon of navMesh.polygons)
    {
        if (pointInPolygon(navMesh, polygon, point.x, point.z)) return polygon.index;
        const loop = polygon.vertices;
        for (let i = 0; i < loop.length; i++)
        {
            const a = navMesh.vertices[loop[i]];
            const b = navMesh.vertices[loop[(i + 1) % loop.length]];
            const distanceSquared = distanceToSegmentSquared(point.x, point.z, a.x, a.z, b.x, b.z);
            if (distanceSquared < nearestDistanceSquared)
            {
                nearestDistanceSquared = distanceSquared;
                nearest = polygon.index;
            }
        }
    }

    return Math.sqrt(nearestDistanceSquared) <= maxDistance ? nearest : -1;
}

/**
 * 在导航网格上查询两点之间的最短路径。
 *
 * 流程与 Detour 的主干一致：定位起终点所在多边形 → 多边形图上 A* 求走廊 →
 * 对走廊做漏斗（string pulling）得到拉直后的路径点。
 *
 * @param navMesh 导航网格
 * @param start 起点（世界坐标）
 * @param end 终点（世界坐标）
 * @param options 查询参数
 * @returns 路径；任一端点无法落到网格上或两多边形不连通时返回 `null`
 */
export function navMeshFindPath(
    navMesh: NavMesh,
    start: Vector3Like,
    end: Vector3Like,
    options: NavMeshPathOptions = {},
): NavMeshPath | null
{
    const maxSnapDistance = Math.max(0, options.maxSnapDistance ?? 0);
    const startPolygon = resolvePolygon(navMesh, start, maxSnapDistance);
    const endPolygon = resolvePolygon(navMesh, end, maxSnapDistance);
    if (startPolygon < 0 || endPolygon < 0) return null;

    const startPoint = projectToPolygon(navMesh, startPolygon, start);
    const endPoint = projectToPolygon(navMesh, endPolygon, end);

    if (startPolygon === endPolygon)
    {
        return createPath([startPoint, endPoint], [startPolygon]);
    }

    const corridor = findPolygonCorridor(navMesh, startPolygon, endPolygon);
    if (!corridor) return null;

    const points = buildStraightPath(navMesh, corridor, startPoint, endPoint);
    // 走廊数据不一致时宁可返回 null，也不返回可能穿墙的直线
    if (!points) return null;

    return createPath(points, corridor);
}

/**
 * 把路径点与经过的多边形包装成 `NavMeshPath` 并计算总长度。
 *
 * @param points 路径点
 * @param polygons 经过的多边形
 */
function createPath(points: Vector3Like[], polygons: readonly number[]): NavMeshPath
{
    let length = 0;
    for (let i = 1; i < points.length; i++) length += vec3Distance(points[i - 1], points[i]);

    return { points, polygons, length };
}

/**
 * 定位点所在多边形：优先精确命中，其次按 `maxSnapDistance` 吸附。
 *
 * @param navMesh 导航网格
 * @param point 世界坐标
 * @param maxSnapDistance 允许吸附的最大距离
 */
function resolvePolygon(navMesh: NavMesh, point: Vector3Like, maxSnapDistance: number): number
{
    const polygon = navMeshGetPolygonAt(navMesh, point);
    if (polygon >= 0) return polygon;

    return navMeshFindNearestPolygon(navMesh, point, maxSnapDistance);
}

/**
 * 把点投影到多边形上：XZ 落在多边形外时先夹到最近边界点，再按多边形平面重算 Y。
 *
 * @param navMesh 导航网格
 * @param polygonIndex 多边形下标
 * @param point 世界坐标
 */
function projectToPolygon(navMesh: NavMesh, polygonIndex: number, point: Vector3Like): Vector3Like
{
    const polygon = navMesh.polygons[polygonIndex];
    const origin = navMesh.vertices[polygon.vertices[0]];
    const normal = polygon.normal;
    let x = point.x;
    let z = point.z;
    if (!pointInPolygon(navMesh, polygon, x, z))
    {
        const closest = closestPointOnPolygon(navMesh, polygon, x, z);
        x = closest.x;
        z = closest.z;
    }
    if (Math.abs(normal.y) < 1e-9) return { x, y: origin.y, z };

    const y = origin.y - (normal.x * (x - origin.x) + normal.z * (z - origin.z)) / normal.y;

    return { x, y, z };
}

/**
 * 求多边形边界上距离给定 XZ 点最近的点。
 *
 * @param navMesh 导航网格
 * @param polygon 多边形
 * @param x 点 x
 * @param z 点 z
 */
function closestPointOnPolygon(navMesh: NavMesh, polygon: NavMeshPolygon, x: number, z: number): { x: number; z: number }
{
    const loop = polygon.vertices;
    let nearestX = x;
    let nearestZ = z;
    let nearestDistanceSquared = Infinity;
    for (let i = 0; i < loop.length; i++)
    {
        const a = navMesh.vertices[loop[i]];
        const b = navMesh.vertices[loop[(i + 1) % loop.length]];
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const lengthSquared = dx * dx + dz * dz;
        let t = lengthSquared > 0 ? ((x - a.x) * dx + (z - a.z) * dz) / lengthSquared : 0;
        t = Math.max(0, Math.min(1, t));
        const px = a.x + t * dx;
        const pz = a.z + t * dz;
        const distanceSquared = (x - px) * (x - px) + (z - pz) * (z - pz);
        if (distanceSquared < nearestDistanceSquared)
        {
            nearestDistanceSquared = distanceSquared;
            nearestX = px;
            nearestZ = pz;
        }
    }

    return { x: nearestX, z: nearestZ };
}

/**
 * 在多边形邻接图上用 A* 求多边形走廊。
 *
 * @param navMesh 导航网格
 * @param startPolygon 起点多边形
 * @param endPolygon 终点多边形
 * @returns 从起点到终点的多边形下标序列；不连通时返回 `null`
 */
function findPolygonCorridor(navMesh: NavMesh, startPolygon: number, endPolygon: number): number[] | null
{
    const polygonCount = navMesh.polygons.length;
    const endCenter = navMesh.polygons[endPolygon].center;
    const gScore = new Float64Array(polygonCount);
    const cameFrom = new Int32Array(polygonCount);
    const closed = new Uint8Array(polygonCount);
    for (let i = 0; i < polygonCount; i++)
    {
        gScore[i] = Infinity;
        cameFrom[i] = -1;
    }

    const open: OpenNode[] = [];
    gScore[startPolygon] = 0;
    heapPush(open, {
        polygon: startPolygon,
        f: vec3Distance(navMesh.polygons[startPolygon].center, endCenter),
    });

    while (open.length > 0)
    {
        const current = heapPop(open);
        if (closed[current.polygon] === 1) continue;
        closed[current.polygon] = 1;
        if (current.polygon === endPolygon)
        {
            return reconstructCorridor(cameFrom, startPolygon, endPolygon);
        }

        const polygon = navMesh.polygons[current.polygon];
        for (const neighbor of polygon.neighbors)
        {
            if (neighbor < 0 || closed[neighbor] === 1) continue;
            const cost = gScore[current.polygon] + vec3Distance(polygon.center, navMesh.polygons[neighbor].center);
            if (cost < gScore[neighbor])
            {
                gScore[neighbor] = cost;
                cameFrom[neighbor] = current.polygon;
                heapPush(open, {
                    polygon: neighbor,
                    f: cost + vec3Distance(navMesh.polygons[neighbor].center, endCenter),
                });
            }
        }
    }

    return null;
}

/**
 * 由 A* 的父指针还原多边形走廊。
 *
 * @param cameFrom 父指针
 * @param startPolygon 起点多边形
 * @param endPolygon 终点多边形
 */
function reconstructCorridor(cameFrom: Int32Array, startPolygon: number, endPolygon: number): number[] | null
{
    const corridor = [endPolygon];
    let current = endPolygon;
    while (current !== startPolygon)
    {
        current = cameFrom[current];
        if (current < 0) return null;
        corridor.push(current);
    }
    corridor.reverse();

    return corridor;
}

/**
 * 最小堆上浮。
 *
 * @param heap 堆数组
 * @param node 待插入节点
 */
function heapPush(heap: OpenNode[], node: OpenNode): void
{
    heap.push(node);
    let index = heap.length - 1;
    while (index > 0)
    {
        const parent = (index - 1) >> 1;
        if (heap[parent].f <= heap[index].f) break;
        const temp = heap[parent];
        heap[parent] = heap[index];
        heap[index] = temp;
        index = parent;
    }
}

/**
 * 最小堆弹出堆顶。
 *
 * @param heap 堆数组
 */
function heapPop(heap: OpenNode[]): OpenNode
{
    const top = heap[0];
    const last = heap.pop() as OpenNode;
    if (heap.length > 0)
    {
        heap[0] = last;
        let index = 0;
        while (true)
        {
            const left = index * 2 + 1;
            const right = left + 1;
            let smallest = index;
            if (left < heap.length && heap[left].f < heap[smallest].f) smallest = left;
            if (right < heap.length && heap[right].f < heap[smallest].f) smallest = right;
            if (smallest === index) break;
            const temp = heap[smallest];
            heap[smallest] = heap[index];
            heap[index] = temp;
            index = smallest;
        }
    }

    return top;
}

/**
 * 对多边形走廊做漏斗拉直，生成路径点。
 *
 * 二维坐标取 `(x, -z)`：朝上的多边形在平面内因此变为逆时针，漏斗的左右判断随之统一。
 *
 * @param navMesh 导航网格
 * @param corridor 多边形走廊
 * @param startPoint 吸附后的起点
 * @param endPoint 吸附后的终点
 * @returns 拉直后的路径点；走廊的相邻多边形找不到共享边时返回 `null`
 */
function buildStraightPath(
    navMesh: NavMesh,
    corridor: readonly number[],
    startPoint: Vector3Like,
    endPoint: Vector3Like,
): Vector3Like[] | null
{
    const portals = buildPortals(navMesh, corridor);
    // 数据不一致时不退化到「起点直连终点」——那可能直接穿墙
    if (!portals) return null;

    const start2: Point2 = { x: startPoint.x, y: -startPoint.z, vertex: -1 };
    const end2: Point2 = { x: endPoint.x, y: -endPoint.z, vertex: -1 };
    const portalPoints: Portal2[] = portals.map((portal) => ({
        left: toPoint2(navMesh, portal.left),
        right: toPoint2(navMesh, portal.right),
    }));
    // 终点作为零宽门户参与收束，保证强制经过最后一个拐点
    portalPoints.push({ left: end2, right: end2 });

    const result: Point2[] = [];
    funnel(start2, end2, portalPoints, result);

    const points: Vector3Like[] = [];
    for (const point of result)
    {
        if (point.vertex >= 0) points.push(navMesh.vertices[point.vertex]);
        else if (point === start2) points.push(startPoint);
        else points.push(endPoint);
    }

    return points;
}

/**
 * 为走廊的每对相邻多边形找出共享边，并约定门户的左右端点。
 *
 * 端点约定与 Detour 的 `getPortalPoints` 一致：取前一个多边形有向边 `a → b` 的
 * `a` 为左、`b` 为右。
 *
 * 共享边是**按顶点索引实际匹配**的，而不是只信 `neighbors`。这样即使导航网格被外部
 * 篡改成「邻接表说相连、顶点却不共享边」，查询也会返回 `null` 而不是一条穿墙直线。
 *
 * @param navMesh 导航网格
 * @param corridor 多边形走廊
 * @returns 门户顶点下标；数据不一致时返回 `null`
 */
function buildPortals(navMesh: NavMesh, corridor: readonly number[]): { left: number; right: number }[] | null
{
    const portals: { left: number; right: number }[] = [];
    for (let i = 0; i + 1 < corridor.length; i++)
    {
        const portal = findSharedEdge(navMesh.polygons[corridor[i]], navMesh.polygons[corridor[i + 1]]);
        if (!portal) return null;
        portals.push(portal);
    }

    return portals;
}

/**
 * 查找两个多边形的共享有向边（前一个多边形的 `a → b`，后一个多边形的 `b → a`）。
 *
 * @param from 前一个多边形
 * @param to 后一个多边形
 * @returns 门户左右端点；没有共享边时返回 `null`
 */
function findSharedEdge(from: NavMeshPolygon, to: NavMeshPolygon): { left: number; right: number } | null
{
    const fromLoop = from.vertices;
    const toLoop = to.vertices;
    for (let i = 0; i < fromLoop.length; i++)
    {
        const a = fromLoop[i];
        const b = fromLoop[(i + 1) % fromLoop.length];
        for (let j = 0; j < toLoop.length; j++)
        {
            if (toLoop[j] === b && toLoop[(j + 1) % toLoop.length] === a)
            {
                return { left: a, right: b };
            }
        }
    }

    return null;
}

/**
 * 把导航网格顶点转成二维点。
 *
 * @param navMesh 导航网格
 * @param vertexIndex 顶点下标
 */
function toPoint2(navMesh: NavMesh, vertexIndex: number): Point2
{
    const vertex = navMesh.vertices[vertexIndex];

    return { x: vertex.x, y: -vertex.z, vertex: vertexIndex };
}

/**
 * 简单愚蠢漏斗算法（Simple Stupid Funnel）：
 * 依次收束左右边界，遇到夹挤时把对应拐点写入路径并从该点继续。
 *
 * @param start 二维起点
 * @param end 二维终点
 * @param portals 门户序列（最后一项为终点零宽门户）
 * @param result 输出路径点
 */
function funnel(start: Point2, end: Point2, portals: readonly Portal2[], result: Point2[]): void
{
    let apex = start;
    let left = start;
    let right = start;
    let apexIndex = 0;
    let leftIndex = 0;
    let rightIndex = 0;
    pushPoint2(result, start);

    for (let i = 0; i < portals.length; i++)
    {
        const portalLeft = portals[i].left;
        const portalRight = portals[i].right;

        // 收束右侧
        if (cross2(apex, right, portalRight) <= 0)
        {
            if (equal2(apex, right) || cross2(apex, left, portalRight) > 0)
            {
                right = portalRight;
                rightIndex = i;
            }
            else
            {
                // 右侧越过左侧：在左侧拐点处夹挤
                pushPoint2(result, left);
                apex = left;
                apexIndex = leftIndex;
                left = apex;
                right = apex;
                leftIndex = apexIndex;
                rightIndex = apexIndex;
                i = apexIndex;
                continue;
            }
        }

        // 收束左侧
        if (cross2(apex, left, portalLeft) >= 0)
        {
            if (equal2(apex, left) || cross2(apex, right, portalLeft) < 0)
            {
                left = portalLeft;
                leftIndex = i;
            }
            else
            {
                // 左侧越过右侧：在右侧拐点处夹挤
                pushPoint2(result, right);
                apex = right;
                apexIndex = rightIndex;
                left = apex;
                right = apex;
                leftIndex = apexIndex;
                rightIndex = apexIndex;
                i = apexIndex;
                continue;
            }
        }
    }

    pushPoint2(result, end);
}

/**
 * 追加路径点（跳过与上一个点重合的点）。
 *
 * @param points 路径点数组
 * @param point 待追加的点
 */
function pushPoint2(points: Point2[], point: Point2): void
{
    if (points.length > 0 && equal2(points[points.length - 1], point)) return;
    points.push(point);
}

/**
 * 二维叉积：`(b - a) × (c - a)`，大于 0 表示 c 在 a → b 的逆时针（左）侧。
 *
 * @param a 起点
 * @param b 方向终点
 * @param c 待判定点
 */
function cross2(a: Point2, b: Point2, c: Point2): number
{
    return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

/**
 * 判断两个二维点是否重合。
 *
 * @param a 点 A
 * @param b 点 B
 */
function equal2(a: Point2, b: Point2): boolean
{
    return Math.abs(a.x - b.x) <= 1e-9 && Math.abs(a.y - b.y) <= 1e-9;
}

/**
 * 判断 XZ 投影下点是否在多边形内（含边界）。
 *
 * @param navMesh 导航网格
 * @param polygon 多边形
 * @param x 点 x
 * @param z 点 z
 */
function pointInPolygon(navMesh: NavMesh, polygon: NavMeshPolygon, x: number, z: number): boolean
{
    const loop = polygon.vertices;
    let inside = false;
    for (let i = 0, j = loop.length - 1; i < loop.length; j = i++)
    {
        const a = navMesh.vertices[loop[i]];
        const b = navMesh.vertices[loop[j]];
        if (distanceToSegmentSquared(x, z, a.x, a.z, b.x, b.z) <= 1e-12) return true;
        if (((a.z > z) !== (b.z > z)) && (x < (b.x - a.x) * (z - a.z) / (b.z - a.z) + a.x))
        {
            inside = !inside;
        }
    }

    return inside;
}

/**
 * 点到二维线段的最短距离平方。
 *
 * @param x 点 x
 * @param z 点 z
 * @param ax 线段起点 x
 * @param az 线段起点 z
 * @param bx 线段终点 x
 * @param bz 线段终点 z
 */
function distanceToSegmentSquared(x: number, z: number, ax: number, az: number, bx: number, bz: number): number
{
    const dx = bx - ax;
    const dz = bz - az;
    const lengthSquared = dx * dx + dz * dz;
    let t = lengthSquared > 0 ? ((x - ax) * dx + (z - az) * dz) / lengthSquared : 0;
    t = Math.max(0, Math.min(1, t));
    const px = ax + t * dx;
    const pz = az + t * dz;

    return (x - px) * (x - px) + (z - pz) * (z - pz);
}
