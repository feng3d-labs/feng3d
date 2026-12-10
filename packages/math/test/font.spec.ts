import { describe, expect, it } from 'vitest';

import { font, fontCalculateGeometry, fontGenerateCharGeometry, type FontDataLike } from '../src/shape/core/Font';

/**
 * `Font` 工厂（issue #603 批 E）。
 *
 * 字体数据只保留一个正方形字形 `A` 与 `?` 回退字形。这样形状、单字缓存和整段几何
 * 都能用确定的数量关系验证，不依赖外部字体文件。
 */
const fontData: FontDataLike = {
    glyphs: {
        A: { ha: 100, x_min: 0, x_max: 100, o: 'm 0 0 l 100 0 l 100 100 l 0 100 z' },
        '?': { ha: 80, x_min: 0, x_max: 80, o: 'm 0 0 l 80 0 l 80 100 l 0 100 z' },
    },
    resolution: 100,
    ascender: 80,
    descender: -20,
    underlinePosition: -10,
    underlineThickness: 5,
    familyName: 'TestFont',
    boundingBox: { yMin: -20, xMin: 0, yMax: 100, xMax: 100 },
};

describe('Font（math/shape/core）', () =>
{
    it('工厂生成形状，并保留 isCCW 字段', () =>
    {
        const textFont = font(fontData);
        const shapes = textFont.generateShapes('A', 1);

        expect(textFont.isCCW).toBe(false);
        expect(shapes).toHaveLength(1);
        expect(shapes[0].extractPoints(4).shape.length).toBeGreaterThan(3);
    });

    it('单字几何按字符缓存，重复调用返回同一结果对象', () =>
    {
        const textFont = font(fontData);
        const first = textFont.generateCharGeometry('A');
        const second = textFont.generateCharGeometry('A');

        expect(second).toBe(first);
        expect(first.width).toBe(100);
        expect(first.geometry.points.length).toBeGreaterThan(0);
        expect(first.geometry.indices.length).toBeGreaterThan(0);
    });

    it('模块函数生成单字几何，isCCW 可写并影响后续形状方向', () =>
    {
        const textFont = font(fontData);
        const byFunction = fontGenerateCharGeometry(textFont, 'A');

        expect(byFunction.geometry.indices.length).toBeGreaterThan(0);

        textFont.isCCW = true;
        expect(textFont.isCCW).toBe(true);
        expect(() => textFont.generateShapes('A', 1)).not.toThrow();
    });

    it('缺失字符回退到问号字形', () =>
    {
        const textFont = font(fontData);
        const geometry = textFont.generateCharGeometry('Z');

        expect(geometry.width).toBe(80);
        expect(geometry.geometry.indices.length).toBeGreaterThan(0);
    });

    it('问号也不存在时明确抛出 TypeError', () =>
    {
        const textFont = font({ ...fontData, glyphs: {} });

        expect(() => textFont.generateCharGeometry('A')).toThrow(TypeError);
    });

    it('整段几何的兼容方法与模块函数一致', () =>
    {
        const textFont = font(fontData);
        const byMethod = textFont.calculateGeometry('AA', 2, 3, 'center', 'middle', 16);
        const byFunction = fontCalculateGeometry(textFont, 'AA', 2, 3, 'center', 'middle', 16);

        expect(byFunction).toEqual(byMethod);
        expect(byMethod.normals).toHaveLength(byMethod.vertices.length);
        expect(byMethod.uvs).toHaveLength(byMethod.vertices.length / 3 * 2);
        expect(byMethod.indices.length).toBeGreaterThan(0);
    });
});
