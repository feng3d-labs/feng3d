import earcut from 'earcut';
import type { Vector2Like } from '../../geom/vector2';
import type { Path2 } from './path2';
import { path2Default } from './path2';

/**
 * 二维形状的纯函数层（issue #603 批 D：原 `class Shape2 extends Path2` 已删除）。
 *
 * 形状 = 路径 + 若干孔洞。本文件把原 class 的三类成员拆开：
 *
 * | 原 class 成员 | 新形态 |
 * |---|---|
 * | `holes` 字段 | `Shape2` 接口字段（纯数据） |
 * | `getPointsHoles` / `extractPoints` / `extractArray` | `shape2GetPointsHoles` / `shape2ExtractPoints` / `shape2ExtractArray` |
 * | **实例** `triangulate(geometry?)` | `shape2TriangulateShape(shape, geometry?)` |
 * | **静态** `Shape2.triangulate(points, holes, geometry?)` | `shape2Triangulate(points, holes?, geometry?)` |
 * | `new Shape2(points?)` | `shape2Default(points?)` |
 * | 继承自 `Path2` / `CurvePath` / `Curve` 的成员 | `path2Default()` 的对象字面量（本工厂在其上追加形状字段与方法） |
 */

/** 三角化结果：扁平的顶点数组 + 索引数组（原 `triangulate` 的 `geometry` 形状）。 */
export interface Shape2Geometry
{
    points: number[];
    indices: number[];
}

/** 形状的「轮廓点 + 孔洞点」提取结果（原 `extractPoints` 的返回形状）。 */
export interface Shape2ExtractedPoints
{
    shape: Vector2Like[];
    holes: Vector2Like[][];
}

/**
 * 二维形状（原 `class Shape2` 的兼容视图）。
 */
export interface Shape2 extends Path2
{
    /** 孔洞路径数组。 */
    holes: Path2[];

    /** 取各孔洞的点列。 */
    getPointsHoles(divisions?: number): Vector2Like[][];

    /** 取轮廓点与孔洞点（`getPoints` 的偏移量在此一并取出）。 */
    extractPoints(divisions?: number): Shape2ExtractedPoints;

    /** 取三角化用的扁平数据（`points` / `holes` 都是扁平坐标数组）。 */
    extractArray(divisions?: number): { points: number[]; holes: number[][] };

    /** 把当前形状三角化，结果写进 `geometry`（缺省新建）。 */
    triangulate(geometry?: Shape2Geometry): Shape2Geometry;
}

/**
 * 取各孔洞的点列（原 `Shape2.getPointsHoles`）。
 *
 * @param shape 二维形状
 * @param divisions 分辨率（透传给孔洞的 `getPoints`）
 */
export function shape2GetPointsHoles(shape: Shape2, divisions?: number): Vector2Like[][]
{
    const holesPts: Vector2Like[][] = [];

    for (let i = 0, l = shape.holes.length; i < l; i++)
    {
        holesPts[i] = shape.holes[i].getPoints(divisions);
    }

    return holesPts;
}

/**
 * 取轮廓点与孔洞点（原 `Shape2.extractPoints`）。
 *
 * @param shape 二维形状
 * @param divisions 分辨率（透传给 `getPoints`；`undefined` 时由 `getPoints` 的默认值兜底）
 */
export function shape2ExtractPoints(shape: Shape2, divisions?: number): Shape2ExtractedPoints
{
    return {
        shape: shape.getPoints(divisions),
        holes: shape2GetPointsHoles(shape, divisions)
    };
}

/**
 * 取三角化用的扁平数据（原 `Shape2.extractArray`）。
 *
 * @param shape 二维形状
 * @param divisions 分辨率
 */
export function shape2ExtractArray(shape: Shape2, divisions?: number): { points: number[]; holes: number[][] }
{
    const result = shape2ExtractPoints(shape, divisions);
    //
    const points = result.shape.reduce((pv: number[], cv) =>
    {
        pv.push(cv.x, cv.y);

        return pv;
    }, []);
    const holes = result.holes.reduce((pv: number[][], cv) =>
    {
        const arr = cv.reduce((pv1: number[], cv1) =>
        {
            pv1.push(cv1.x, cv1.y);

            return pv1;
        }, []);

        pv.push(arr);

        return pv;
    }, []);

    return { points, holes };
}

/**
 * 三角化一组扁平多边形数据（原 **静态** `Shape2.triangulate`）。
 *
 * @param points 轮廓的扁平坐标数组 `[x0, y0, x1, y1, …]`
 * @param holes 孔洞的扁平坐标数组（缺省空）
 * @param geometry 结果写出口（缺省新建）
 */
export function shape2Triangulate(points: number[], holes: number[][] = [], geometry: Shape2Geometry = { points: [], indices: [] }): Shape2Geometry | undefined
{
    const verts = geometry.points;
    const indices = geometry.indices;

    if (points.length >= 6)
    {
        const holeArray: number[] = [];
        // Process holes..

        for (let i = 0; i < holes.length; i++)
        {
            const hole = holes[i];

            holeArray.push(points.length / 2);
            points = points.concat(hole);
        }

        // sort color
        const triangles = earcut(points, holeArray, 2);

        if (!triangles)
        {
            return;
        }

        const vertPos = verts.length / 2;

        for (let i = 0; i < triangles.length; i += 3)
        {
            indices.push(triangles[i] + vertPos);
            indices.push(triangles[i + 1] + vertPos);
            indices.push(triangles[i + 2] + vertPos);
        }

        for (let i = 0; i < points.length; i++)
        {
            verts.push(points[i]);
        }
    }

    return geometry;
}

/**
 * 把当前形状三角化，结果写进 `geometry`（原 **实例** `Shape2.triangulate`）。
 *
 * @param shape 二维形状
 * @param geometry 结果写出口（缺省新建）
 */
export function shape2TriangulateShape(shape: Shape2, geometry: Shape2Geometry = { points: [], indices: [] }): Shape2Geometry
{
    const result = shape2ExtractArray(shape);
    //

    shape2Triangulate(result.points, result.holes, geometry);

    return geometry;
}

/**
 * `new Shape2(points?)` 的替代品：在 `path2Default()` 的对象字面量上追加形状字段与方法。
 *
 * 字段默认值与原 class 一致（`holes: []`，传了 `points` 时先执行 `fromPoints`）。
 */
export function shape2Default(points?: Vector2Like[]): Shape2
{
    const shape = path2Default(points) as unknown as Shape2;

    shape.holes = [];
    shape.getPointsHoles = (divisions?: number) => shape2GetPointsHoles(shape, divisions);
    shape.extractPoints = (divisions?: number) => shape2ExtractPoints(shape, divisions);
    shape.extractArray = (divisions?: number) => shape2ExtractArray(shape, divisions);
    shape.triangulate = (geometry?: Shape2Geometry) => shape2TriangulateShape(shape, geometry);

    return shape;
}
