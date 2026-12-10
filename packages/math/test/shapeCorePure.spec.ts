import { describe, expect, it } from 'vitest';

import { path2Default } from '../src/shape/core/path2';
import {
    shape2Default,
    shape2ExtractArray,
    shape2ExtractPoints,
    shape2GetPointsHoles,
    shape2Triangulate,
    shape2TriangulateShape,
} from '../src/shape/core/shape2';
import {
    shapePath2BezierCurveTo,
    shapePath2ClosePath,
    shapePath2Default,
    shapePath2LineTo,
    shapePath2MoveTo,
    shapePath2QuadraticCurveTo,
    shapePath2SplineThru,
    shapePath2ToShapes,
} from '../src/shape/core/shapePath2';

/**
 * issue #603 批 D 新增：`Shape2` / `ShapePath2` 的**纯函数层**单测。
 *
 * 去 class 化后这两个类型只剩「接口 + 对象字面量工厂 + 模块级纯函数」，本文件钉住：
 *
 * | 类型 | 覆盖点 |
 * |---|---|
 * | `Shape2` | 字段默认值、孔洞取点、`extractPoints` / `extractArray`、**实例**三角化与**静态**三角化等价、空形状 / 无孔洞边界 |
 * | `ShapePath2` | 字段默认值、命令链（纯函数与对象方法等价）、`toShapes` 的纯函数形态、未 `moveTo` 就画线的失败语义 |
 *
 * 「行为等价」的判据统一是：**同一串命令用两种写法，结果逐点 / 逐索引相等**——
 * 这样纯函数层与兼容对象日后任何一边走偏都会红。
 */

const v = (x: number, y: number) => ({ x: x, y: y });

/** 用 4 条边画一个轴对齐矩形子路径（调用前需先 moveTo） */
function drawRect(path: ReturnType<typeof shapePath2Default>, x: number, y: number, w: number, h: number): void
{
    path.moveTo(x, y);
    path.lineTo(x + w, y);
    path.lineTo(x + w, y + h);
    path.lineTo(x, y + h);
    path.closePath();
}

/** 用纯函数画同一个矩形子路径 */
function drawRectByFunction(path: ReturnType<typeof shapePath2Default>, x: number, y: number, w: number, h: number): void
{
    shapePath2MoveTo(path, x, y);
    shapePath2LineTo(path, x + w, y);
    shapePath2LineTo(path, x + w, y + h);
    shapePath2LineTo(path, x, y + h);
    shapePath2ClosePath(path);
}

describe('Shape2 纯函数层（issue #603 批 D）', () =>
{
    describe('字段与继承面', () =>
    {
        it('★ 新建形状：holes 为空、currentPoint 为 (0, 0)，且具备路径 / 曲线方法', () =>
        {
            const shape = shape2Default();

            expect(shape.holes.length).toBe(0);
            expect(shape.currentPoint).toEqual({ x: 0, y: 0 });
            expect(shape.curves.length).toBe(0);
            expect(typeof shape.moveTo).toBe('function');
            expect(typeof shape.getPoints).toBe('function');
            expect(typeof shape.triangulate).toBe('function');
        });

        it('★ 带 points 的工厂等价于先新建再 fromPoints', () =>
        {
            const a = shape2Default([v(0, 0), v(2, 0), v(2, 2)]);
            const b = shape2Default();

            b.fromPoints([v(0, 0), v(2, 0), v(2, 2)]);

            expect(a.curves.length).toBe(b.curves.length);
            expect(a.currentPoint).toEqual(b.currentPoint);
        });
    });

    describe('孔洞与提取', () =>
    {
        it('★ shape2GetPointsHoles / shape2ExtractPoints / shape2ExtractArray 与对象方法等价', () =>
        {
            const shape = shape2Default();

            shape.moveTo(0, 0).lineTo(4, 0).lineTo(4, 4).lineTo(0, 4);
            shape.holes.push((() =>
            {
                const hole = path2Default();

                hole.moveTo(1, 1).lineTo(1, 3).lineTo(3, 3).lineTo(3, 1);

                return hole;
            })());

            expect(shape2GetPointsHoles(shape, 4)).toEqual(shape.getPointsHoles(4));
            expect(shape2ExtractPoints(shape, 4)).toEqual(shape.extractPoints(4));
            expect(shape2ExtractArray(shape, 4)).toEqual(shape.extractArray(4));
        });

        it('★ 边界：没有孔洞时 extractPoints 的 holes 是空数组', () =>
        {
            const shape = shape2Default();

            shape.moveTo(0, 0).lineTo(1, 0).lineTo(1, 1);

            expect(shape2ExtractPoints(shape).holes).toEqual([]);
        });
    });

    describe('三角化', () =>
    {
        it('★★ 静态 shape2Triangulate 与实例三角化等价（同一份输入 → 同一份索引）', () =>
        {
            const shape = shape2Default();

            shape.moveTo(0, 0).lineTo(4, 0).lineTo(4, 4).lineTo(0, 4);

            const extracted = shape2ExtractArray(shape);
            const byInstance = shape.triangulate();
            const byFunction = shape2Triangulate(extracted.points, extracted.holes);

            expect(byFunction).toBeDefined();
            expect(byFunction!.indices).toEqual(byInstance.indices);
            expect(byFunction!.points).toEqual(byInstance.points);
        });

        it('★ 形状三角化：索引数量是 3 的倍数且都落在顶点范围内', () =>
        {
            const shape = shape2Default();

            shape.moveTo(0, 0).lineTo(4, 0).lineTo(4, 4).lineTo(0, 4);

            const geometry = shape2TriangulateShape(shape);
            const vertexCount = geometry.points.length / 2;

            expect(geometry.indices.length).toBeGreaterThan(0);
            expect(geometry.indices.length % 3).toBe(0);
            for (const index of geometry.indices)
            {
                expect(index).toBeGreaterThanOrEqual(0);
                expect(index).toBeLessThan(vertexCount);
            }
        });

        it('★ 带孔洞：外层矩形 + 反向内层矩形 → 仍能三角化且索引合法', () =>
        {
            const outer = shape2Default();

            outer.moveTo(0, 0).lineTo(10, 0).lineTo(10, 10).lineTo(0, 10).closePath();

            const hole = path2Default();

            // 与外框相反的绕向
            hole.moveTo(3, 3).lineTo(3, 7).lineTo(7, 7).lineTo(7, 3).closePath();

            outer.holes.push(hole);

            const geometry = shape2TriangulateShape(outer);
            const vertexCount = geometry.points.length / 2;

            expect(geometry.indices.length % 3).toBe(0);
            for (const index of geometry.indices)
            {
                expect(index).toBeLessThan(vertexCount);
            }
        });

        it('★ 边界：空形状 / 点数不足 6 时三角化不产出索引（也不抛错）', () =>
        {
            const empty = shape2Default();
            const geometry = shape2TriangulateShape(empty);

            expect(geometry.points).toEqual([]);
            expect(geometry.indices).toEqual([]);

            // 只有两个点（< 3 个顶点）同样不三角化
            const triangle = shape2Default([v(0, 0), v(1, 0)]);
            const byPoints = shape2Triangulate([0, 0, 1, 0]);

            expect(triangle.extractArray().points).toEqual([0, 0, 1, 0]);
            expect(byPoints!.indices).toEqual([]);
        });
    });
});

describe('ShapePath2 纯函数层（issue #603 批 D）', () =>
{
    describe('字段与命令链', () =>
    {
        it('★ 新建：color 默认白色、subPaths / currentPath 为空', () =>
        {
            const shapePath = shapePath2Default();

            expect(shapePath.color).toEqual({ __type__: 'Color4', r: 1, g: 1, b: 1, a: 1 });
            expect(shapePath.subPaths).toEqual([]);
            expect(shapePath.currentPath).toBeNull();
        });

        it('★ 边界：未 moveTo 就 lineTo / closePath 会抛错（原实现如此）', () =>
        {
            const shapePath = shapePath2Default();

            expect(() => shapePath.lineTo(1, 0)).toThrow();
            expect(() => shapePath.closePath()).toThrow();
            expect(() => shapePath2LineTo(shapePath, 1, 0)).toThrow();
        });

        it('★★ 命令链：纯函数与对象方法画出等价子路径', () =>
        {
            const byMethod = shapePath2Default();

            drawRect(byMethod, 0, 0, 4, 4);

            const byFunction = shapePath2Default();

            drawRectByFunction(byFunction, 0, 0, 4, 4);

            expect(byFunction.subPaths.length).toBe(byMethod.subPaths.length);
            expect(byFunction.subPaths[0].curves.length).toBe(byMethod.subPaths[0].curves.length);
            expect(byFunction.subPaths[0].currentPoint).toEqual(byMethod.subPaths[0].currentPoint);
        });

        it('★ 曲线命令（quadraticCurveTo / bezierCurveTo / splineThru）纯函数与对象方法等价', () =>
        {
            const byMethod = shapePath2Default();

            byMethod.moveTo(0, 0);
            byMethod.quadraticCurveTo(1, 2, 3, 0);
            byMethod.bezierCurveTo(3, 0, 4, 1, 5, 0);
            byMethod.splineThru([v(6, 1), v(7, 0)]);

            const byFunction = shapePath2Default();

            shapePath2MoveTo(byFunction, 0, 0);
            shapePath2QuadraticCurveTo(byFunction, 1, 2, 3, 0);
            shapePath2BezierCurveTo(byFunction, 3, 0, 4, 1, 5, 0);
            shapePath2SplineThru(byFunction, [v(6, 1), v(7, 0)]);

            expect(byFunction.subPaths[0].curves.length).toBe(byMethod.subPaths[0].curves.length);
            for (let i = 0; i < byMethod.subPaths[0].curves.length; i++)
            {
                expect(byFunction.subPaths[0].curves[i].getPoint(0)).toEqual(byMethod.subPaths[0].curves[i].getPoint(0));
                expect(byFunction.subPaths[0].curves[i].getPoint(1)).toEqual(byMethod.subPaths[0].curves[i].getPoint(1));
            }
        });
    });

    describe('toShapes', () =>
    {
        it('★★ 纯函数 shapePath2ToShapes 与对象方法等价（noHoles = true）', () =>
        {
            const byMethod = shapePath2Default();

            drawRect(byMethod, 0, 0, 2, 2);
            drawRect(byMethod, 10, 10, 2, 2);

            const byFunction = shapePath2Default();

            drawRectByFunction(byFunction, 0, 0, 2, 2);
            drawRect(byFunction, 10, 10, 2, 2);

            const methodShapes = byMethod.toShapes(false, true);
            const functionShapes = shapePath2ToShapes(byFunction, false, true);

            expect(functionShapes.length).toBe(methodShapes.length);
            for (let i = 0; i < methodShapes.length; i++)
            {
                expect(functionShapes[i].curves.length).toBe(methodShapes[i].curves.length);
                expect(functionShapes[i].getPoints()).toEqual(methodShapes[i].getPoints());
            }
        });

        it('★ 边界：空路径 → 空数组（两种 noHoles 都不发散）', () =>
        {
            expect(shapePath2ToShapes(shapePath2Default(), false, false)).toEqual([]);
            expect(shapePath2ToShapes(shapePath2Default(), false, true)).toEqual([]);
        });

        it('★ 孔洞：反向内框与外框合并成一个形状（纯函数形态）', () =>
        {
            const shapePath = shapePath2Default();

            drawRectByFunction(shapePath, 0, 0, 10, 10);

            // 反向矩形：与外框绕向相反 → 判成孔洞
            shapePath2MoveTo(shapePath, 3, 3);
            shapePath2LineTo(shapePath, 3, 7);
            shapePath2LineTo(shapePath, 7, 7);
            shapePath2LineTo(shapePath, 7, 3);

            const shapes = shapePath2ToShapes(shapePath, false, false);

            expect(shapes.length).toBe(1);
            expect(shapes[0].holes.length).toBeGreaterThan(0);
        });
    });
});
