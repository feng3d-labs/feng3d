import type { Shape2 } from './shape2';
import type { ShapePath2 } from './shapePath2';
import { shapePath2Default } from './shapePath2';

interface CharGeometry
{
    geometry: {
        points: number[];
        indices: number[];
    };
    width: number;
}

/** 字体生成器对外的方法面（兼容原 `Font` class）。 */
export interface FontApi
{
    generateShapes(text: string, size: number, lineHeight?: number, align?: 'left' | 'center' | 'right'): Shape2[];
    generateCharGeometry(char: string, geometry?: { points: number[]; indices: number[] }): CharGeometry;
    calculateGeometry(
        text: string,
        fontSize: number,
        lineHeight?: number,
        align?: 'left' | 'center' | 'right',
        textBaseline?: 'alphabetic' | 'top' | 'middle' | 'bottom',
        tabCharWidth?: number,
    ): { vertices: Float32Array; normals: Float32Array; uvs: Float32Array; indices: Uint32Array };
}

/** 字体生成器的只读数据。 */
export interface FontLike
{
    readonly data: FontDataLike;
    readonly isCCW: boolean;
}

/** 字体生成器兼容视图。 */
export type Font = Omit<FontLike, 'isCCW'> & FontApi & { isCCW: boolean };

/**
 * 生成文本对应的形状。
 *
 * @param font 字体兼容对象
 * @param text 文本
 * @param size 字号
 * @param lineHeight 行高
 * @param align 对齐方式
 */
export function fontGenerateShapes(
    font: FontLike,
    text: string,
    size: number,
    lineHeight?: number,
    align: 'left' | 'center' | 'right' = 'left',
): Shape2[]
{
    if (size === undefined)
    {
        size = 100;
    }
    if (lineHeight === undefined)
    {
        lineHeight = size * 1.25;
    }

    const shapes: Shape2[] = [];
    const paths = createPaths(text, size, lineHeight, font.data, align);

    for (let p = 0, pl = paths.length; p < pl; p++)
    {
        const pathShapes = paths[p].toShapes(font.isCCW);

        for (let i = 0, il = pathShapes.length; i < il; i++)
        {
            shapes.push(pathShapes[i]);
        }
    }

    return shapes;
}

/**
 * 生成单个字符的几何。
 *
 * 此函数不缓存；兼容对象的方法会传入实例闭包缓存，保持原 class 的重复调用行为。
 *
 * @param font 字体数据
 * @param char 单字符
 * @param geometry 可复用的输出几何
 */
export function fontGenerateCharGeometry(
    font: FontLike,
    char: string,
    geometry: { points: number[]; indices: number[] } = { points: [], indices: [] },
): CharGeometry
{
    return fontGenerateCharGeometryCached(font, char, geometry, {});
}

function fontGenerateCharGeometryCached(
    font: FontLike,
    char: string,
    geometry: { points: number[]; indices: number[] },
    cache: Record<string, CharGeometry>,
): CharGeometry
{
    if (cache[char])
    {
        return cache[char];
    }
    const { path, offsetX } = createPath(char, 1, 0, 0, font.data);
    const shapes = path.toShapes(font.isCCW);

    for (let i = 0, n = shapes.length; i < n; i++)
    {
        shapes[i].triangulate(geometry);
    }

    cache[char] = { geometry, width: offsetX };

    return cache[char];
}

/**
 * 计算整段文本的 GPU 几何。
 *
 * @param font 字体数据
 * @param text 文本
 * @param fontSize 字号
 * @param lineHeight 行高
 * @param align 水平对齐
 * @param textBaseline 垂直基线
 * @param tabCharWidth 制表符宽度
 */
export function fontCalculateGeometry(
    font: FontLike,
    text: string,
    fontSize: number,
    lineHeight?: number,
    align: 'left' | 'center' | 'right' = 'left',
    textBaseline: 'alphabetic' | 'top' | 'middle' | 'bottom' = 'alphabetic',
    tabCharWidth = 128,
): { vertices: Float32Array; normals: Float32Array; uvs: Float32Array; indices: Uint32Array }
{
    return fontCalculateGeometryCached(font, text, fontSize, lineHeight, align, textBaseline, tabCharWidth, {});
}

function fontCalculateGeometryCached(
    font: FontLike,
    text: string,
    fontSize: number,
    lineHeight: number | undefined,
    align: 'left' | 'center' | 'right',
    textBaseline: 'alphabetic' | 'top' | 'middle' | 'bottom',
    tabCharWidth: number,
    cache: Record<string, CharGeometry>,
): { vertices: Float32Array; normals: Float32Array; uvs: Float32Array; indices: Uint32Array }
{
    if (lineHeight === undefined)
    {
        lineHeight = fontSize * 1.25;
    }
    lineHeight = lineHeight / fontSize * font.data.resolution;

    const textInfo = calculateTextInfo(font, text, tabCharWidth, cache);
    const { vertices, indices } = calculateTextStyle(textInfo, fontSize, lineHeight, align, textBaseline);
    const { normals, uvs } = calculateNormalUV(vertices);

    return { vertices, normals, uvs, indices };
}

/**
 * 创建字体生成器的兼容对象。
 *
 * @param data 字体数据
 */
export function font(data: FontDataLike): Font
{
    let isCCW = false;
    const charGeometryCache: Record<string, CharGeometry> = {};
    const instance = {
        get data() { return data; },
        get isCCW() { return isCCW; },
        set isCCW(value: boolean) { isCCW = value; },
        generateShapes(text: string, size: number, lineHeight?: number, align: 'left' | 'center' | 'right' = 'left')
        {
            return fontGenerateShapes(instance, text, size, lineHeight, align);
        },
        generateCharGeometry(char: string, geometry: { points: number[]; indices: number[] } = { points: [], indices: [] })
        {
            return fontGenerateCharGeometryCached(instance, char, geometry, charGeometryCache);
        },
        calculateGeometry(
            text: string,
            fontSize: number,
            lineHeight?: number,
            align: 'left' | 'center' | 'right' = 'left',
            textBaseline: 'alphabetic' | 'top' | 'middle' | 'bottom' = 'alphabetic',
            tabCharWidth = 128,
        )
        {
            return fontCalculateGeometryCached(instance, text, fontSize, lineHeight, align, textBaseline, tabCharWidth, charGeometryCache);
        },
    };

    return instance as Font;
}

function createPaths(text: string, size: number, lineHeight: number, data: FontDataLike, align: 'left' | 'center' | 'right' = 'left'): ShapePath2[]
{
    const scale = size / data.resolution;
    const paths: ShapePath2[] = [];
    let offsetX = 0;
    let offsetY = 0;

    const lines = text.split('\n');

    const lineWidths: number[] = [];
    let maxLineWidth = 0;

    for (let i = 0, ni = lines.length; i < ni; i++)
    {
        const lineStr = lines[i];

        if (i > 0)
        {
            offsetX = 0;
        }
        const chars = Array.from ? Array.from(lineStr) : String(lineStr).split(''); // see #13988

        for (let j = 0, nj = chars.length; j < nj; j++)
        {
            const char = chars[j];

            if (char.charCodeAt(0) === 9)
            {
                offsetX += 20;
            }
            else
            {
                const glyph = data.glyphs[char] || data.glyphs['?'];

                if (glyph)
                {
                    offsetX += glyph.ha * scale;
                }
            }
        }
        lineWidths[i] = offsetX;
        maxLineWidth = Math.max(maxLineWidth, offsetX);
    }

    for (let i = 0, ni = lines.length; i < ni; i++)
    {
        const lineStr = lines[i];

        offsetX = 0;
        offsetY = -lineHeight * i;
        if (align === 'center')
        {
            offsetX = (maxLineWidth - lineWidths[i]) / 2;
        }
        else if (align === 'right')
        {
            offsetX = maxLineWidth - lineWidths[i];
        }

        const chars = Array.from ? Array.from(lineStr) : String(lineStr).split(''); // see #13988

        for (let j = 0, nj = chars.length; j < nj; j++)
        {
            const char = chars[j];

            if (char.charCodeAt(0) === 9)
            {
                offsetX += 20;
            }
            else
            {
                const ret = createPath(char, scale, offsetX, offsetY, data);

                offsetX += ret.offsetX;
                paths.push(ret.path);
            }
        }
    }

    return paths;
}

function createPath(char: string, scale: number, offsetX: number, offsetY: number, data: FontDataLike): { offsetX: number, path: ShapePath2 }
{
    const glyph = data.glyphs[char] || data.glyphs['?'];

    if (!glyph)
    {
        const message = `    Font: character "${char}" does not exists in font family ${data.familyName}.`;

        console.error(message);

        // 字体与 '?' 回退字形都不存在：原实现只打印错误后返回 undefined，调用方解构 / 访问
        // 时会抛 TypeError。这里保持同样的失败语义（抛 TypeError），只是把隐式的空值传播
        // 变成明确抛出，并使本函数的返回类型为非空对象。
        throw new TypeError(message);
    }

    const path = shapePath2Default();

    let x: number;
    let y: number;
    let cpx: number;
    let cpy: number;
    let cpx1: number;
    let cpy1: number;
    let cpx2: number;
    let cpy2: number;

    if (glyph.o)
    {
        const outline = glyph.o.split(' ');

        for (let i = 0, l = outline.length; i < l;)
        {
            const action = outline[i++];

            switch (action)
            {
                case 'm': // moveTo
                    x = (+outline[i++] * scale) + offsetX;
                    y = (+outline[i++] * scale) + offsetY;
                    path.moveTo(x, y);
                    break;
                case 'l': // lineTo
                    x = (+outline[i++] * scale) + offsetX;
                    y = (+outline[i++] * scale) + offsetY;
                    path.lineTo(x, y);
                    break;
                case 'q': // quadraticCurveTo
                    cpx = (+outline[i++] * scale) + offsetX;
                    cpy = (+outline[i++] * scale) + offsetY;
                    cpx1 = (+outline[i++] * scale) + offsetX;
                    cpy1 = (+outline[i++] * scale) + offsetY;
                    path.quadraticCurveTo(cpx1, cpy1, cpx, cpy);
                    break;
                case 'b': // bezierCurveTo
                    cpx = (+outline[i++] * scale) + offsetX;
                    cpy = (+outline[i++] * scale) + offsetY;
                    cpx1 = (+outline[i++] * scale) + offsetX;
                    cpy1 = (+outline[i++] * scale) + offsetY;
                    cpx2 = (+outline[i++] * scale) + offsetX;
                    cpy2 = (+outline[i++] * scale) + offsetY;
                    path.bezierCurveTo(cpx1, cpy1, cpx2, cpy2, cpx, cpy);
                    break;
                case 'z':
                    path.closePath();
                    break;
                default:
                    console.assert(action.trim() === '');
                    break;
            }
        }
    }

    return { offsetX: glyph.ha * scale, path };
}

/** 字体字形数据。 */
export interface GlyphLike
{
    readonly ha: number;
    readonly x_min: number;
    readonly x_max: number;
    readonly o: string;
}

/** 兼容原 `Glyph` 类型名。 */
export type Glyph = GlyphLike;

/** typeface.json 的只读数据形状。 */
export interface FontDataLike
{
    readonly glyphs: { readonly [index: string]: GlyphLike };
    /**
     * 每个 em 的坐标分辨率。
     *
     * typeface.json 里的字段名就是 `resolution`（three 的 `Font.js` 也读它）。
     * 这里原先写作 `unitsPerEm`——**字体数据里没有这个字段**，于是 `scale = size / undefined = NaN`，
     * 生成出来的轮廓点全是 NaN（表现为文字画不出来、几何包围盒是 ±Infinity）。
     */
    readonly resolution: number;
    readonly ascender: number;
    readonly descender: number;
    readonly underlinePosition: number;
    readonly underlineThickness: number;
    readonly familyName: string;
    readonly boundingBox: {
        readonly yMin: number;
        readonly xMin: number;
        readonly yMax: number;
        readonly xMax: number;
    };
}

function calculateTextInfo(font: FontLike, text: string, tabCharWidth: number, charGeometryCache: Record<string, CharGeometry>)
{
    const textInfo: TextInfo = { text, font, width: 0, numVertices: 0, numIndices: 0, lines: [] };
    //
    const lines = text.split('\n');

    for (let i = 0, ni = lines.length; i < ni; i++)
    {
        textInfo.lines[i] = { text: lines[i], width: 0, numVertices: 0, numIndices: 0, chars: [] };
        const lineItem = textInfo.lines[i];

        if (i > 0)
        {
            lineItem.width = 0;
        }
        const chars = Array.from ? Array.from(lineItem.text) : String(lineItem.text).split(''); // see #13988

        for (let j = 0, nj = chars.length; j < nj; j++)
        {
            const char = chars[j];

            if (char === '\t')
            {
                lineItem.width += tabCharWidth;
            }
            else
            {
                const charVertices = fontGenerateCharGeometryCached(font, char, { points: [], indices: [] }, charGeometryCache);
                const charItem = lineItem.chars[j] = {
                    text: char,
                    width: charVertices.width,
                    offsetX: lineItem.width,
                    offsetVertices: textInfo.numVertices,
                    offsetIndices: textInfo.numIndices,
                    numVertices: charVertices.geometry.points.length,
                    numIndices: charVertices.geometry.indices.length,
                    geometry: charVertices.geometry,
                };

                lineItem.width += charItem.width;
                lineItem.numVertices += charItem.numVertices;
                lineItem.numIndices += charItem.numIndices;
                textInfo.numVertices += charItem.numVertices;
                textInfo.numIndices += charItem.numIndices;
            }
        }
        textInfo.width = Math.max(textInfo.width, lineItem.width);
    }

    return textInfo;
}

function calculateTextStyle(textInfo: TextInfo, fontSize: number, lineHeight: number, align: string, textBaseline: string)
{
    const { resolution, ascender, descender } = textInfo.font.data;
    const scale = fontSize / resolution;
    const vertices = new Float32Array(textInfo.numVertices / 2 * 3);
    const indices = new Uint32Array(textInfo.numIndices);

    let baselineOffsetY = 0;

    if (textBaseline === 'top')
    {
        baselineOffsetY = ascender;
    }
    else if (textBaseline === 'bottom')
    {
        baselineOffsetY = descender;
    }
    else if (textBaseline === 'middle')
    {
        baselineOffsetY = (ascender + descender) / 2;
    }
    else if (textBaseline === 'alphabetic')
    {
        baselineOffsetY = 0;
    }

    //
    const { lines, width: maxLineWidth } = textInfo;

    for (let i = 0, ni = lines.length; i < ni; i++)
    {
        const { width: lineWidth, chars } = lines[i];
        let alignOffsetX = 0;
        const offsetY = -lineHeight * i;

        if (align === 'center')
        {
            alignOffsetX = (maxLineWidth - lineWidth) / 2;
        }
        else if (align === 'right')
        {
            alignOffsetX = maxLineWidth - lineWidth;
        }

        for (let j = 0, nj = chars.length; j < nj; j++)
        {
            const charItem = chars[j];

            if (!charItem)
            {
                continue;
            }
            const { offsetX: charOffsetX, offsetVertices, offsetIndices, geometry } = charItem;

            updateCharGeometry({
                offsetX: alignOffsetX + charOffsetX, offsetY: offsetY - baselineOffsetY, scale,
                targetVertices: vertices, targetIndices: indices,
                offsetVertices, offsetIndices,
                sourceVertices: geometry.points, sourceIndices: geometry.indices
            });
        }
    }

    return { vertices, indices };

    function updateCharGeometry({
        offsetX, offsetY, scale,
        targetVertices, targetIndices,
        offsetVertices, offsetIndices,
        sourceVertices, sourceIndices,
    }: {
        offsetX: number, offsetY: number, scale: number,
        targetVertices: Float32Array, targetIndices: Uint32Array,
        offsetVertices: number, offsetIndices: number,
        sourceVertices: number[], sourceIndices: number[],
    })
    {
        let offsetVertices3 = offsetVertices / 2 * 3;
        let offsetVertices2 = 0;

        for (let i = 0, n = sourceVertices.length / 2; i < n; i++)
        {
            targetVertices[offsetVertices3++] = (sourceVertices[offsetVertices2++] + offsetX) * scale;
            targetVertices[offsetVertices3++] = -(sourceVertices[offsetVertices2++] + offsetY) * scale;
            targetVertices[offsetVertices3++] = 0;
        }

        const offsetVerticesIndex = offsetVertices / 2;

        for (let i = 0, n = sourceIndices.length; i < n; i++)
        {
            targetIndices[offsetIndices + i] = sourceIndices[i] + offsetVerticesIndex;
        }
    }
}

function calculateNormalUV(vertices: Float32Array)
{
    const normals = new Float32Array(vertices.length);
    const uvs = new Float32Array(vertices.length / 3 * 2);
    let verticesIndex = 0;
    let normalsIndex = 0;
    let uvsIndex = 0;

    for (let i = 0, n = vertices.length / 3; i < n; i++)
    {
        uvs[uvsIndex++] = vertices[verticesIndex++];
        uvs[uvsIndex++] = vertices[verticesIndex++];
        verticesIndex++;
        //
        normals[normalsIndex++] = 0;
        normals[normalsIndex++] = 0;
        normals[normalsIndex++] = 1;
    }

    return { normals, uvs };
}

interface TextInfo
{
    text: string,
    font: FontLike,
    width: number,
    numVertices: number,
    numIndices: number,
    lines: {
        text: string,
        width: number,
        numVertices: number,
        numIndices: number,
        chars: {
            text: string,
            width: number;
            offsetX: number,
            offsetVertices: number,
            offsetIndices: number,
            numVertices: number,
            numIndices: number,
            geometry: {
                points: number[];
                indices: number[];
            },
        }[]
    }[],
}

