/**
 * VTC1 mip 链生成与运行时 BC 块重编码（M2 #1060 Phase C；feng3d 原创 MIT）。
 *
 * 用途：
 * - `generateVtc1MipChain(bytes)` 解析 VTC1，解码 level 0 为 canonical RGBA8，按 box filter
 *   逐级下采样（sRGB 颜色做线性空间平均；normal 语义按单位向量平均后归一化）并重新编码为同一
 *   encoding（RAW_RGBA8 / BC1_RGB / BC5_RG / BC4X3_RGB）的 mip 层；level 0 直接复用原始 payload
 *   （逐字节不变），只有 level ≥1 重编码；
 * - `downsampleRgba8` / `encodeVtc1MipPayload` 供 GPU 上传回退路径复用；
 * - `fullMipLevelCount` / `computeVtc1GpuByteLength` 给出显存口径纯函数。
 *
 * 说明：GPU 直传 BC 格式时 WebGPU 不能对 BC 纹理做 compute mipmap 生成，因此 mip 链在 CPU 侧
 * 编码后逐层 `writeTexture(mipLevel)`；无 BC feature 的 RGBA8 回退同样上传完整 mip 链，
 * 采样器直接 `mipmapFilter: 'linear'` 即可，不依赖设备可选能力。
 */
import {
    VTC1_COLOR_SRGB,
    VTC1_ENC_BC1_RGB,
    VTC1_ENC_BC4X3_RGB,
    VTC1_ENC_BC5_RG,
    VTC1_ENC_RAW_RGBA8,
    VTC1_HEADER_BYTES,
    VTC1_SEM_NORMAL,
    decodeVtc1,
    parseVtc1Header,
    type Vtc1Header,
} from './vtc1';

/** 单个 mip 层的编码载荷。 */
export interface Vtc1MipLevel
{
    readonly level: number;
    readonly width: number;
    readonly height: number;
    readonly blocksX: number;
    readonly blocksY: number;
    /** RAW_RGBA8 为 RGBA8 像素；BC 为 4×4 块数据（行主序，边缘块钳制） */
    readonly payload: Uint8Array;
    readonly payloadBytes: number;
}

/** VTC1 mip 链（level 0 为原始 VTC1 payload 视图）。 */
export interface Vtc1MipChain
{
    readonly header: Vtc1Header;
    readonly mipLevelCount: number;
    readonly levels: readonly Vtc1MipLevel[];
    readonly reencodeMs: number;
}

export interface GenerateVtc1MipChainOptions
{
    /** 最大 mip 层数（默认完整链 floor(log2(max(w,h)))+1；1 表示仅 base） */
    readonly maxMipLevels?: number;
    /** normal 语义是否按向量平均重建（默认 true；false 则各通道独立 box 平均） */
    readonly normalAware?: boolean;
}

function clampByte(v: number): number
{
    return v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
}

/** 完整 mip 链层数：floor(log2(max(width, height))) + 1（1×1 → 1）。 */
export function fullMipLevelCount(width: number, height: number): number
{
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1)
    {
        throw new Error(`VTC1 mip 尺寸非法：${width}x${height}`);
    }
    const maxDim = Math.max(width, height);
    let levels = 1;

    while ((maxDim >> levels) > 0) levels++;

    return levels;
}

/** VTC1 encoding 对应的每 4×4 块字节数（RAW 返回 0，按 4 B/像素计）。 */
export function getVtc1MipBlockBytes(encoding: number): number
{
    if (encoding === VTC1_ENC_RAW_RGBA8) return 0;
    if (encoding === VTC1_ENC_BC1_RGB) return 8;
    if (encoding === VTC1_ENC_BC5_RG) return 16;
    if (encoding === VTC1_ENC_BC4X3_RGB) return 24;

    throw new Error(`VTC1 未知 encoding：${encoding}`);
}

/** 单层 mip 的 GPU 位块字节数（BC 按块计，RAW/RGBA8 按像素 4 B 计）。 */
export function computeVtc1LevelGpuBytes(encoding: number, width: number, height: number): number
{
    if (encoding === VTC1_ENC_RAW_RGBA8) return width * height * 4;
    const blocksX = (width + 3) >> 2;
    const blocksY = (height + 3) >> 2;

    return blocksX * blocksY * getVtc1MipBlockBytes(encoding);
}

/** 完整 mip 链的显存/GPU 位块字节数。 */
export function computeVtc1GpuByteLength(encoding: number, width: number, height: number, mipLevelCount: number): number
{
    const count = Math.min(Math.max(1, mipLevelCount), fullMipLevelCount(width, height));
    let total = 0;

    for (let level = 0; level < count; level++)
    {
        total += computeVtc1LevelGpuBytes(encoding, Math.max(1, width >> level), Math.max(1, height >> level));
    }

    return total;
}

// ---------------------------------------------------------------------------
// BC1 / BC4 块编码（与 tools/vgm-offline/vtc1.mjs 同一算法，运行时用于 mip 层重编码）
// ---------------------------------------------------------------------------

function rgb565Encode(r: number, g: number, b: number): number
{
    const r5 = Math.round((r * 31) / 255);
    const g6 = Math.round((g * 63) / 255);
    const b5 = Math.round((b * 31) / 255);

    return ((r5 << 11) | (g6 << 5) | b5) & 0xffff;
}

function rgb565Expand(c: number): [number, number, number]
{
    const r5 = (c >>> 11) & 31;
    const g6 = (c >>> 5) & 63;
    const b5 = c & 31;

    return [(r5 << 3) | (r5 >>> 2), (g6 << 2) | (g6 >>> 4), (b5 << 3) | (b5 >>> 2)];
}

function bc1Palette(c0: number, c1: number, palette: Uint8Array): void
{
    const p0 = rgb565Expand(c0);
    const p1 = rgb565Expand(c1);

    palette[0] = p0[0];
    palette[1] = p0[1];
    palette[2] = p0[2];
    palette[3] = p1[0];
    palette[4] = p1[1];
    palette[5] = p1[2];
    if (c0 > c1)
    {
        for (let k = 0; k < 3; k++)
        {
            palette[6 + k] = ((2 * p0[k] + p1[k]) / 3) | 0;
            palette[9 + k] = ((p0[k] + 2 * p1[k]) / 3) | 0;
        }
    }
    else
    {
        for (let k = 0; k < 3; k++) palette[6 + k] = ((p0[k] + p1[k]) / 2) | 0;
        palette[9] = 0;
        palette[10] = 0;
        palette[11] = 0;
    }
}

function encodeBc1Block(rgba: Uint8Array, width: number, height: number, bx: number, by: number, out: Uint8Array, outOff: number, scratch: Uint8Array): void
{
    let minR = 255;
    let minG = 255;
    let minB = 255;
    let maxR = 0;
    let maxG = 0;
    let maxB = 0;

    for (let y = 0; y < 4; y++)
    {
        for (let x = 0; x < 4; x++)
        {
            const px = Math.min(width - 1, bx * 4 + x);
            const py = Math.min(height - 1, by * 4 + y);
            const o = (py * width + px) * 4;
            const i = y * 4 + x;
            const r = rgba[o];
            const g = rgba[o + 1];
            const b = rgba[o + 2];

            scratch[i] = r;
            scratch[16 + i] = g;
            scratch[32 + i] = b;
            if (r < minR) minR = r;
            if (r > maxR) maxR = r;
            if (g < minG) minG = g;
            if (g > maxG) maxG = g;
            if (b < minB) minB = b;
            if (b > maxB) maxB = b;
        }
    }

    let c0 = rgb565Encode(maxR, maxG, maxB);
    let c1 = rgb565Encode(minR, minG, minB);

    if (c0 < c1)
    {
        const t = c0;

        c0 = c1;
        c1 = t;
    }
    const palette = scratch.subarray(48, 60);

    bc1Palette(c0, c1, palette);
    const maxIndex = c0 > c1 ? 4 : 3;
    let bits = 0;

    for (let i = 0; i < 16; i++)
    {
        const r = scratch[i];
        const g = scratch[16 + i];
        const b = scratch[32 + i];
        let best = 0;
        let bestD = Infinity;

        for (let p = 0; p < maxIndex; p++)
        {
            const dr = r - palette[p * 3];
            const dg = g - palette[p * 3 + 1];
            const db = b - palette[p * 3 + 2];
            const d = dr * dr + dg * dg + db * db;

            if (d < bestD)
            {
                bestD = d;
                best = p;
            }
        }
        bits |= (best & 3) << (i * 2);
    }

    out[outOff] = c0 & 0xff;
    out[outOff + 1] = (c0 >>> 8) & 0xff;
    out[outOff + 2] = c1 & 0xff;
    out[outOff + 3] = (c1 >>> 8) & 0xff;
    out[outOff + 4] = bits & 0xff;
    out[outOff + 5] = (bits >>> 8) & 0xff;
    out[outOff + 6] = (bits >>> 16) & 0xff;
    out[outOff + 7] = (bits >>> 24) & 0xff;
}

function bc4Palette(r0: number, r1: number, pal: Uint8Array): void
{
    pal[0] = r0;
    pal[1] = r1;
    if (r0 > r1)
    {
        for (let i = 1; i <= 6; i++) pal[1 + i] = Math.round(((7 - i) * r0 + i * r1) / 7);
    }
    else
    {
        pal[2] = Math.round((4 * r0 + r1) / 5);
        pal[3] = Math.round((3 * r0 + 2 * r1) / 5);
        pal[4] = Math.round((2 * r0 + 3 * r1) / 5);
        pal[5] = Math.round((1 * r0 + 4 * r1) / 5);
        pal[6] = 0;
        pal[7] = 255;
    }
}

function encodeBc4Block(vals: Uint8Array, valsOff: number, out: Uint8Array, outOff: number, scratch: Uint8Array): void
{
    let min = 255;
    let max = 0;

    for (let i = 0; i < 16; i++)
    {
        const v = vals[valsOff + i];

        if (v < min) min = v;
        if (v > max) max = v;
    }

    let r0 = max;
    let r1 = min;

    if (r0 === r1)
    {
        if (r0 > 0) r1 = r0 - 1;
        else r0 = 1;
    }
    const pal = scratch.subarray(0, 8);

    bc4Palette(r0, r1, pal);
    out[outOff] = r0;
    out[outOff + 1] = r1;
    let acc = 0;
    let bits = 0;
    let p = outOff + 2;

    for (let i = 0; i < 16; i++)
    {
        const v = vals[valsOff + i];
        let best = 0;
        let bestD = Infinity;

        for (let q = 0; q < 8; q++)
        {
            const d = Math.abs(v - pal[q]);

            if (d < bestD)
            {
                bestD = d;
                best = q;
            }
        }
        acc |= (best & 7) << bits;
        bits += 3;
        while (bits >= 8)
        {
            out[p++] = acc & 0xff;
            acc >>>= 8;
            bits -= 8;
        }
    }
    if (bits > 0) out[p++] = acc & 0xff;
}

/**
 * 将 RGBA8 图像编码为 VTC1 mip 层 payload（与离线编码器同一块布局）。
 *
 * @param rgba canonical RGBA8（width*height*4）
 * @param width 图像宽
 * @param height 图像高
 * @param encoding VTC1 encoding（0/1/2/3）
 */
export function encodeVtc1MipPayload(rgba: Uint8Array, width: number, height: number, encoding: number): Uint8Array
{
    if (encoding === VTC1_ENC_RAW_RGBA8)
    {
        if (rgba.byteLength !== width * height * 4) throw new Error(`VTC1 mip RGBA 长度非法：${rgba.byteLength} != ${width * height * 4}`);

        return rgba;
    }
    const blockBytes = getVtc1MipBlockBytes(encoding);
    const blocksX = (width + 3) >> 2;
    const blocksY = (height + 3) >> 2;
    const out = new Uint8Array(blocksX * blocksY * blockBytes);
    const scratch = new Uint8Array(64);

    if (encoding === VTC1_ENC_BC1_RGB)
    {
        let off = 0;

        for (let by = 0; by < blocksY; by++)
        {
            for (let bx = 0; bx < blocksX; bx++)
            {
                encodeBc1Block(rgba, width, height, bx, by, out, off, scratch);
                off += 8;
            }
        }

        return out;
    }
    // BC5_RG（两个 BC4 块：R/G）与 BC4X3_RGB（三个 BC4 块：R/G/B）
    const channels = encoding === VTC1_ENC_BC5_RG ? 2 : 3;
    const vals = new Uint8Array(16);

    let off = 0;

    for (let by = 0; by < blocksY; by++)
    {
        for (let bx = 0; bx < blocksX; bx++)
        {
            for (let c = 0; c < channels; c++)
            {
                for (let y = 0; y < 4; y++)
                {
                    for (let x = 0; x < 4; x++)
                    {
                        const px = Math.min(width - 1, bx * 4 + x);
                        const py = Math.min(height - 1, by * 4 + y);

                        vals[y * 4 + x] = rgba[(py * width + px) * 4 + c];
                    }
                }
                encodeBc4Block(vals, 0, out, off, scratch);
                off += 8;
            }
        }
    }

    return out;
}

// ---------------------------------------------------------------------------
// 下采样
// ---------------------------------------------------------------------------

let srgbToLinearCache: Float32Array | null = null;

function srgbToLinearLut(): Float32Array
{
    // 256 项 sRGB→线性查找表（延迟构建，R2 零模块级副作用）
    if (srgbToLinearCache) return srgbToLinearCache;
    const lut = new Float32Array(256);

    for (let i = 0; i < 256; i++)
    {
        const c = i / 255;

        lut[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    }
    srgbToLinearCache = lut;

    return lut;
}

function linearToSrgb(c: number): number
{
    const v = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;

    return clampByte(v * 255);
}

/**
 * RGBA8 box-filter 下采样（2×2 平均，任意目标尺寸取源覆盖区域）。
 *
 * - sRGB 颜色空间：先线性化再平均（近似 GPU 硬件 mip 生成）；
 * - normal 语义：重建 Z 后按单位向量平均并归一化，只输出 XY（Z 由解码/着色器重建）。
 *
 * @param src 源 RGBA8
 * @param width 源宽
 * @param height 源高
 * @param dstWidth 目标宽
 * @param dstHeight 目标高
 * @param options 颜色空间/法线语义
 */
export function downsampleRgba8(
    src: Uint8Array,
    width: number,
    height: number,
    dstWidth: number,
    dstHeight: number,
    options: { readonly srgb?: boolean; readonly normalAware?: boolean } = {},
): Uint8Array
{
    if (src.byteLength !== width * height * 4) throw new Error(`VTC1 mip 下采样源长度非法：${src.byteLength} != ${width * height * 4}`);
    if (dstWidth < 1 || dstHeight < 1 || dstWidth > width || dstHeight > height) throw new Error(`VTC1 mip 下采样尺寸非法：${width}x${height} → ${dstWidth}x${dstHeight}`);
    const out = new Uint8Array(dstWidth * dstHeight * 4);
    const srgb = options.srgb === true;
    const lut = srgb ? srgbToLinearLut() : null;
    const normalAware = options.normalAware === true;
    const scaleX = width / dstWidth;
    const scaleY = height / dstHeight;

    for (let dy = 0; dy < dstHeight; dy++)
    {
        const sy0 = Math.floor(dy * scaleY);
        const sy1 = Math.max(sy0 + 1, Math.min(height, Math.floor((dy + 1) * scaleY)));

        for (let dx = 0; dx < dstWidth; dx++)
        {
            const sx0 = Math.floor(dx * scaleX);
            const sx1 = Math.max(sx0 + 1, Math.min(width, Math.floor((dx + 1) * scaleX)));
            const count = (sx1 - sx0) * (sy1 - sy0);
            let sumR = 0;
            let sumG = 0;
            let sumB = 0;
            let sumA = 0;

            for (let sy = sy0; sy < sy1; sy++)
            {
                for (let sx = sx0; sx < sx1; sx++)
                {
                    const o = (sy * width + sx) * 4;

                    if (normalAware)
                    {
                        const nx = (src[o] / 255) * 2 - 1;
                        const ny = (src[o + 1] / 255) * 2 - 1;
                        const nz = Math.sqrt(Math.max(0, 1 - nx * nx - ny * ny));

                        sumR += nx;
                        sumG += ny;
                        sumB += nz;
                    }
                    else if (lut)
                    {
                        sumR += lut[src[o]];
                        sumG += lut[src[o + 1]];
                        sumB += lut[src[o + 2]];
                    }
                    else
                    {
                        sumR += src[o];
                        sumG += src[o + 1];
                        sumB += src[o + 2];
                    }
                    sumA += src[o + 3];
                }
            }
            const o = (dy * dstWidth + dx) * 4;

            if (normalAware)
            {
                let nx = sumR / count;
                let ny = sumG / count;
                let nz = sumB / count;
                const len = Math.hypot(nx, ny, nz) || 1;

                nx /= len;
                ny /= len;
                nz /= len;
                // 编码 XY；若 len 后 nz 为负（极少见）仍钳制 XY 到合法范围
                out[o] = clampByte((nx * 0.5 + 0.5) * 255);
                out[o + 1] = clampByte((ny * 0.5 + 0.5) * 255);
                out[o + 2] = clampByte((nz * 0.5 + 0.5) * 255);
                out[o + 3] = 255;
            }
            else if (lut)
            {
                out[o] = linearToSrgb(sumR / count);
                out[o + 1] = linearToSrgb(sumG / count);
                out[o + 2] = linearToSrgb(sumB / count);
                out[o + 3] = clampByte(sumA / count);
            }
            else
            {
                out[o] = clampByte(sumR / count);
                out[o + 1] = clampByte(sumG / count);
                out[o + 2] = clampByte(sumB / count);
                out[o + 3] = clampByte(sumA / count);
            }
        }
    }

    return out;
}

/**
 * 生成 VTC1 完整 mip 链（level 0 复用原始 payload；level ≥1 在 CPU 重编码）。
 *
 * @param bytes 完整 VTC1 字节
 * @param options 最大层数 / normal 平均策略
 */
export function generateVtc1MipChain(bytes: Uint8Array, options: GenerateVtc1MipChainOptions = {}): Vtc1MipChain
{
    const t0 = performance.now();
    const header = parseVtc1Header(bytes);
    const full = fullMipLevelCount(header.width, header.height);
    const requested = options.maxMipLevels ?? full;
    const count = Math.min(Math.max(1, Math.floor(requested)), full);
    const basePayload = bytes.subarray(VTC1_HEADER_BYTES);
    const levels: Vtc1MipLevel[] = [{
        level: 0,
        width: header.width,
        height: header.height,
        blocksX: header.blocksX,
        blocksY: header.blocksY,
        payload: basePayload,
        payloadBytes: basePayload.byteLength,
    }];

    if (count > 1)
    {
        const decoded = decodeVtc1(bytes);
        const srgb = header.colorSpace === VTC1_COLOR_SRGB;
        const normalAware = (options.normalAware ?? true) && header.semantic === VTC1_SEM_NORMAL;
        let src = decoded.rgba;
        let width = header.width;
        let height = header.height;

        for (let level = 1; level < count; level++)
        {
            const nextWidth = Math.max(1, width >> 1);
            const nextHeight = Math.max(1, height >> 1);
            const next = downsampleRgba8(src, width, height, nextWidth, nextHeight, { srgb, normalAware });

            const payload = encodeVtc1MipPayload(next, nextWidth, nextHeight, header.encoding);

            levels.push({
                level,
                width: nextWidth,
                height: nextHeight,
                blocksX: (nextWidth + 3) >> 2,
                blocksY: (nextHeight + 3) >> 2,
                payload,
                payloadBytes: payload.byteLength,
            });
            src = next;
            width = nextWidth;
            height = nextHeight;
        }
    }

    return {
        header,
        mipLevelCount: count,
        levels,
        reencodeMs: performance.now() - t0,
    };
}
