import type { Color4 } from '../../color/color4';
import type { Vector2Like } from '../../geom/vector2';
import { shapeUtilsIsClockWise } from '../shapeUtils';
import type { Path2 } from './path2';
import { path2Default } from './path2';
import type { Shape2 } from './shape2';
import { shape2Default } from './shape2';

/**
 * 形状路径的纯函数层（issue #603 批 D：原 `class ShapePath2` 已删除）。
 *
 * 形状路径 = 若干条子路径（`Path2`）+ 一个颜色；`toShapes` 按轮廓朝向把子路径分成
 * 实心形状与孔洞。原 class 的成员与纯函数的对应：
 *
 * | 原 class 成员 | 新形态 |
 * |---|---|
 * | `color` / `subPaths` / `currentPath` 字段 | `ShapePath2` 接口字段（纯数据） |
 * | `moveTo` / `lineTo` / `quadraticCurveTo` / `bezierCurveTo` / `splineThru` / `closePath` | `shapePath2*` 同名纯函数 |
 * | `toShapes(isCCW?, noHoles?)` | `shapePath2ToShapes(path, isCCW?, noHoles?)` |
 * | `new ShapePath2()` | `shapePath2Default()` |
 */

/**
 * 形状路径（原 `class ShapePath2` 的兼容视图）。
 *
 * 注意 `closePath` 返回 `void`（原实现没有 `return this`，这里也如实保留）。
 */
export interface ShapePath2
{
    /** 路径颜色（默认白色不透明）。 */
    color: Color4;

    /** 子路径数组。 */
    subPaths: Path2[];

    /** 当前子路径：构造后到首次 `moveTo` 之前为 `null`。 */
    currentPath: Path2 | null;

    /** 新建一条子路径并设为当前路径。 */
    moveTo(x: number, y: number): ShapePath2;

    /** 在当前子路径上追加直线（未 `moveTo` 就调用会抛错，与原实现一致）。 */
    lineTo(x: number, y: number): ShapePath2;

    /** 在当前子路径上追加二次贝塞尔曲线。 */
    quadraticCurveTo(aCPx: number, aCPy: number, aX: number, aY: number): ShapePath2;

    /** 在当前子路径上追加三次贝塞尔曲线。 */
    bezierCurveTo(aCP1x: number, aCP1y: number, aCP2x: number, aCP2y: number, aX: number, aY: number): ShapePath2;

    /** 在当前子路径上追加样条曲线。 */
    splineThru(pts: Vector2Like[]): ShapePath2;

    /** 闭合当前子路径（原实现不返回 `this`）。 */
    closePath(): void;

    /** 按轮廓朝向把子路径切成形状与孔洞。 */
    toShapes(isCCW?: boolean, noHoles?: boolean): Shape2[];
}

/**
 * 新建一条子路径并设为当前路径（原 `ShapePath2.moveTo`）。
 *
 * @param shapePath 形状路径
 * @param x 起点横坐标
 * @param y 起点纵坐标
 */
export function shapePath2MoveTo(shapePath: ShapePath2, x: number, y: number): ShapePath2
{
    const path = path2Default();

    shapePath.currentPath = path;
    shapePath.subPaths.push(path);
    path.moveTo(x, y);

    return shapePath;
}

/**
 * 在当前子路径上追加直线（原 `ShapePath2.lineTo`）。
 *
 * 这些绘图方法语义上要求先调用 `moveTo`（`currentPath` 由 `moveTo` 创建）；
 * 未 `moveTo` 就调用时 `currentPath` 为 `null`，原实现在此处同样会抛错，故断言非空不改变运行时行为。
 *
 * @param shapePath 形状路径
 * @param x 终点横坐标
 * @param y 终点纵坐标
 */
export function shapePath2LineTo(shapePath: ShapePath2, x: number, y: number): ShapePath2
{
    shapePath.currentPath!.lineTo(x, y);

    return shapePath;
}

/**
 * 在当前子路径上追加二次贝塞尔曲线（原 `ShapePath2.quadraticCurveTo`）。
 *
 * @param shapePath 形状路径
 * @param aCPx 控制点横坐标
 * @param aCPy 控制点纵坐标
 * @param aX 终点横坐标
 * @param aY 终点纵坐标
 */
export function shapePath2QuadraticCurveTo(shapePath: ShapePath2, aCPx: number, aCPy: number, aX: number, aY: number): ShapePath2
{
    shapePath.currentPath!.quadraticCurveTo(aCPx, aCPy, aX, aY);

    return shapePath;
}

/**
 * 在当前子路径上追加三次贝塞尔曲线（原 `ShapePath2.bezierCurveTo`）。
 *
 * @param shapePath 形状路径
 * @param aCP1x 第一个控制点横坐标
 * @param aCP1y 第一个控制点纵坐标
 * @param aCP2x 第二个控制点横坐标
 * @param aCP2y 第二个控制点纵坐标
 * @param aX 终点横坐标
 * @param aY 终点纵坐标
 */
export function shapePath2BezierCurveTo(shapePath: ShapePath2, aCP1x: number, aCP1y: number, aCP2x: number, aCP2y: number, aX: number, aY: number): ShapePath2
{
    shapePath.currentPath!.bezierCurveTo(aCP1x, aCP1y, aCP2x, aCP2y, aX, aY);

    return shapePath;
}

/**
 * 在当前子路径上追加样条曲线（原 `ShapePath2.splineThru`）。
 *
 * @param shapePath 形状路径
 * @param pts 点列
 */
export function shapePath2SplineThru(shapePath: ShapePath2, pts: Vector2Like[]): ShapePath2
{
    shapePath.currentPath!.splineThru(pts);

    return shapePath;
}

/**
 * 闭合当前子路径（原 `ShapePath2.closePath`，注意原实现不返回 `this`）。
 *
 * @param shapePath 形状路径
 */
export function shapePath2ClosePath(shapePath: ShapePath2): void
{
    shapePath.currentPath!.closePath();
}

/**
 * 按轮廓朝向把子路径切成形状与孔洞（原 `ShapePath2.toShapes`）。
 *
 * @param shapePath 形状路径
 * @param isCCW 是否按逆时针判定孔洞
 * @param noHoles 是否跳过孔洞处理（直接把每条子路径变成独立形状）
 */
export function shapePath2ToShapes(shapePath: ShapePath2, isCCW = false, noHoles = false): Shape2[]
{
    /**
     * 转换没有孔的路径为形状
     *
     * @param inSubpaths
     */
    function toShapesNoHoles(inSubpaths: Path2[])
    {
        const shapes: Shape2[] = [];

        for (let i = 0, l = inSubpaths.length; i < l; i++)
        {
            const tmpPath = inSubpaths[i];

            const tmpShape = shape2Default();

            tmpShape.curves = tmpPath.curves;

            shapes.push(tmpShape);
        }

        return shapes;
    }

    /**
     * 判断点是否在多边形内
     * @param inPt
     * @param inPolygon
     */
    function isPointInsidePolygon(inPt: Vector2Like, inPolygon: Vector2Like[])
    {
        const polyLen = inPolygon.length;

        // inPt on polygon contour => immediate success    or
        // toggling of inside/outside at every single! intersection point of an edge
        //  with the horizontal line through inPt, left of inPt
        //  not counting lowerY endpoints of edges and whole edges on that line
        let inside = false;

        for (let p = polyLen - 1, q = 0; q < polyLen; p = q++)
        {
            let edgeLowPt = inPolygon[p];
            let edgeHighPt = inPolygon[q];

            let edgeDx = edgeHighPt.x - edgeLowPt.x;
            let edgeDy = edgeHighPt.y - edgeLowPt.y;

            if (Math.abs(edgeDy) > Number.EPSILON)
            {
                // not parallel
                if (edgeDy < 0)
                {
                    edgeLowPt = inPolygon[q]; edgeDx = -edgeDx;
                    edgeHighPt = inPolygon[p]; edgeDy = -edgeDy;
                }

                if ((inPt.y < edgeLowPt.y) || (inPt.y > edgeHighPt.y)) continue;

                if (inPt.y === edgeLowPt.y)
                {
                    if (inPt.x === edgeLowPt.x) return true; // inPt is on contour ?
                    // continue;                // no intersection or edgeLowPt => doesn't count !!!
                }
                else
                {
                    const perpEdge = (edgeDy * (inPt.x - edgeLowPt.x)) - (edgeDx * (inPt.y - edgeLowPt.y));

                    if (perpEdge === 0) return true; // inPt is on contour ?
                    if (perpEdge < 0) continue;
                    inside = !inside; // true intersection left of inPt
                }
            }
            else
            {
                // parallel or collinear
                if (inPt.y !== edgeLowPt.y) continue; // parallel
                // edge lies on the same horizontal line as inPt
                if (((edgeHighPt.x <= inPt.x) && (inPt.x <= edgeLowPt.x))
                    || ((edgeLowPt.x <= inPt.x) && (inPt.x <= edgeHighPt.x))) return true; // inPt: Point on contour !
                // continue;
            }
        }

        return inside;
    }

    const subPaths = shapePath.subPaths;

    if (subPaths.length === 0) return [];

    // 处理无孔形状
    if (noHoles === true) return toShapesNoHoles(subPaths);

    let solid: boolean;
    let tmpPath: Path2;
    let tmpShape: Shape2;
    const shapes: Shape2[] = [];

    if (subPaths.length === 1)
    {
        tmpPath = subPaths[0];
        tmpShape = shape2Default();
        tmpShape.curves = tmpPath.curves;
        shapes.push(tmpShape);

        return shapes;
    }

    // 第一个是否为空
    let holesFirst = !shapeUtilsIsClockWise(subPaths[0].getPoints());

    if (isCCW)// 判断是否为孔
    {
        holesFirst = !holesFirst;
    }

    // console.log("Holes first", holesFirst);

    const betterShapeHoles: { h: Path2, p: Vector2Like }[][] = [];
    const newShapes: { s: Shape2, p: Vector2Like[] }[] = [];
    let newShapeHoles: { h: Path2, p: Vector2Like }[][] = [];
    let mainIdx = 0;
    let tmpPoints: Vector2Like[];

    // 原实现写作 newShapes[mainIdx] = undefined 占位（保证长度至少为 1、该位置为空）。
    // 数组元素类型不含 undefined，这里等价地只设置长度：后续只按索引读写与比较长度，
    // 空槽与显式 undefined 在这些用法下完全一致。
    newShapes.length = mainIdx + 1;
    newShapeHoles[mainIdx] = [];

    for (let i = 0, l = subPaths.length; i < l; i++)
    {
        tmpPath = subPaths[i];
        tmpPoints = tmpPath.getPoints();
        solid = shapeUtilsIsClockWise(tmpPoints);
        if (isCCW)// 判断是否为实线
        {
            solid = !solid;
        }

        if (solid)
        {
            if ((!holesFirst) && (newShapes[mainIdx])) mainIdx++;

            newShapes[mainIdx] = { s: shape2Default(), p: tmpPoints };
            newShapes[mainIdx].s.curves = tmpPath.curves;

            if (holesFirst) mainIdx++;
            newShapeHoles[mainIdx] = [];
            // console.log('cw', i);
        }
        else
        {
            newShapeHoles[mainIdx].push({ h: tmpPath, p: tmpPoints[0] });
            // console.log('ccw', i);
        }
    }

    // only Holes? -> probably all Shapes with wrong orientation
    if (!newShapes[0]) return toShapesNoHoles(subPaths);

    if (newShapes.length > 1)
    {
        let ambiguous = false;
        const toChange: { froms: number, tos: number, hole: number }[] = [];

        for (let sIdx = 0, sLen = newShapes.length; sIdx < sLen; sIdx++)
        {
            betterShapeHoles[sIdx] = [];
        }

        for (let sIdx = 0, sLen = newShapes.length; sIdx < sLen; sIdx++)
        {
            const sho = newShapeHoles[sIdx];

            for (let hIdx = 0; hIdx < sho.length; hIdx++)
            {
                const ho = sho[hIdx];
                let holeUnassigned = true;

                for (let s2Idx = 0; s2Idx < newShapes.length; s2Idx++)
                {
                    if (isPointInsidePolygon(ho.p, newShapes[s2Idx].p))
                    {
                        if (sIdx !== s2Idx) toChange.push({ froms: sIdx, tos: s2Idx, hole: hIdx });
                        if (holeUnassigned)
                        {
                            holeUnassigned = false;
                            betterShapeHoles[s2Idx].push(ho);
                        }
                        else
                        {
                            ambiguous = true;
                        }
                    }
                }

                if (holeUnassigned)
                {
                    betterShapeHoles[sIdx].push(ho);
                }
            }
        }
        // console.log("ambiguous: ", ambiguous);

        if (toChange.length > 0)
        {
            // console.log("to change: ", toChange);
            if (!ambiguous) newShapeHoles = betterShapeHoles;
        }
    }

    let tmpHoles: { h: Path2; p: Vector2Like; }[];

    for (let i = 0, il = newShapes.length; i < il; i++)
    {
        tmpShape = newShapes[i].s;
        shapes.push(tmpShape);
        tmpHoles = newShapeHoles[i];

        for (let j = 0, jl = tmpHoles.length; j < jl; j++)
        {
            tmpShape.holes.push(tmpHoles[j].h);
        }
    }

    // console.log("shape", shapes);
    return shapes;
}

/**
 * `new ShapePath2()` 的替代品：对象字面量工厂。
 *
 * 字段默认值与原 class 一致（`color` 白色、`subPaths: []`、`currentPath: null`）。
 */
export function shapePath2Default(): ShapePath2
{
    const shapePath: ShapePath2 = {
        // 阶段 C-b：math 的 Color4 class 已删除，默认值显式写判别字段
        color: { __type__: 'Color4', r: 1, g: 1, b: 1, a: 1 },
        subPaths: [],
        currentPath: null,
        moveTo(x: number, y: number)
        {
            return shapePath2MoveTo(shapePath, x, y);
        },
        lineTo(x: number, y: number)
        {
            return shapePath2LineTo(shapePath, x, y);
        },
        quadraticCurveTo(aCPx: number, aCPy: number, aX: number, aY: number)
        {
            return shapePath2QuadraticCurveTo(shapePath, aCPx, aCPy, aX, aY);
        },
        bezierCurveTo(aCP1x: number, aCP1y: number, aCP2x: number, aCP2y: number, aX: number, aY: number)
        {
            return shapePath2BezierCurveTo(shapePath, aCP1x, aCP1y, aCP2x, aCP2y, aX, aY);
        },
        splineThru(pts: Vector2Like[])
        {
            return shapePath2SplineThru(shapePath, pts);
        },
        closePath()
        {
            shapePath2ClosePath(shapePath);
        },
        toShapes(isCCW?: boolean, noHoles?: boolean)
        {
            return shapePath2ToShapes(shapePath, isCCW, noHoles);
        },
    };

    return shapePath;
}
