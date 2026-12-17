/**
 * VTC1（Virtual Texture Container v1）离线编码/解码/校验（feng3d 原创，MIT）。
 *
 * 面向 PBR 贴图通道（baseColor / normal / ORM / emissive）的自包含纹理容器：
 *   - Header 64 B（magic/版本/尺寸/encoding/semantic/colorSpace/flags/blocks/payload/raw/CRC）；
 *   - encoding 0 = RAW RGBA8；
 *   - encoding 1 = BC1_RGB（4x4 块 8 B，标准 BC1 4-color/3-color 布局，可直传 WebGPU
 *     `bc1-rgba-unorm` / `-srgb`）；
 *   - encoding 2 = BC5_RG（4x4 块 16 B = 两个标准 BC4 块，法线贴图存储 XY，解码时按
 *     semantic=normal 重建 Z 写入 B 通道；可直传 `bc5-rg-unorm`）；
 *   - encoding 3 = BC4x3_RGB（4x4 块 24 B = R/G/B 三个标准 BC4 块，用于 ORM 通道打包
 *     R=AO / G=roughness / B=metallic；CPU 解码为 RGBA8 后上传 rgba8unorm）。
 *
 * 所有格式均为 4x4 块、行主序（by 外层、bx 内层）；边缘块以边界像素钳制填充，解码按
 * width/height 裁剪。块内索引与端点布局遵循通用 BC 约定（BC1 2-bit 索引 / BC4 3-bit 索引）。
 */
import crypto from 'node:crypto';

export const VTC1_MAGIC = 0x31435456; // "VTC1"
export const VTC1_MAJOR = 1;
export const VTC1_MINOR = 0;
export const VTC1_HEADER_BYTES = 64;
export const VTC1_ALIGNMENT = 64;

export const VTC1_ENC_RAW_RGBA8 = 0;
export const VTC1_ENC_BC1_RGB = 1;
export const VTC1_ENC_BC5_RG = 2;
export const VTC1_ENC_BC4X3_RGB = 3;

export const VTC1_SEM_BASE_COLOR = 0;
export const VTC1_SEM_NORMAL = 1;
export const VTC1_SEM_ORM = 2;
export const VTC1_SEM_EMISSIVE = 3;
export const VTC1_SEM_OTHER = 4;

export const VTC1_COLOR_SRGB = 0;
export const VTC1_COLOR_LINEAR = 1;

export const VTC1_KNOWN_FLAGS = 0x1; // bit0 hasAlpha

let crcTable = null;

export function vtc1Crc32(bytes, start = 0, end = bytes.length)
{
    if (!crcTable)
    {
        crcTable = new Uint32Array(256);
        for (let i = 0; i < 256; i++)
        {
            let c = i;
            for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
            crcTable[i] = c >>> 0;
        }
    }
    let crc = 0xffffffff;
    for (let i = start; i < end; i++) crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);

    return (crc ^ 0xffffffff) >>> 0;
}

function writeU32(buf, off, v)
{
    buf[off] = v & 0xff;
    buf[off + 1] = (v >>> 8) & 0xff;
    buf[off + 2] = (v >>> 16) & 0xff;
    buf[off + 3] = (v >>> 24) & 0xff;
}

function readU32(buf, off)
{
    return (buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16) | (buf[off + 3] << 24)) >>> 0;
}

function writeU16(buf, off, v)
{
    buf[off] = v & 0xff;
    buf[off + 1] = (v >>> 8) & 0xff;
}

function readU16(buf, off)
{
    return buf[off] | (buf[off + 1] << 8);
}

// ---------------------------------------------------------------------------
// BC1
// ---------------------------------------------------------------------------

function rgb565Encode(r, g, b)
{
    const r5 = Math.round((r * 31) / 255);
    const g6 = Math.round((g * 63) / 255);
    const b5 = Math.round((b * 31) / 255);

    return ((r5 << 11) | (g6 << 5) | b5) & 0xffff;
}

function rgb565Expand(c)
{
    const r5 = (c >>> 11) & 31;
    const g6 = (c >>> 5) & 63;
    const b5 = c & 31;

    return [(r5 << 3) | (r5 >>> 2), (g6 << 2) | (g6 >>> 4), (b5 << 3) | (b5 >>> 2)];
}

function bc1Palette(c0, c1)
{
    const p0 = rgb565Expand(c0);
    const p1 = rgb565Expand(c1);
    const palette = [p0, p1, [0, 0, 0], [0, 0, 0]];

    if (c0 > c1)
    {
        for (let k = 0; k < 3; k++)
        {
            palette[2][k] = ((2 * p0[k] + p1[k]) / 3) | 0;
            palette[3][k] = ((p0[k] + 2 * p1[k]) / 3) | 0;
        }
    }
    else
    {
        for (let k = 0; k < 3; k++) palette[2][k] = ((p0[k] + p1[k]) / 2) | 0;
    }

    return palette;
}

function encodeBc1Block(rgba, width, height, bx, by, out, outOff)
{
    const rs = new Uint8Array(16);
    const gs = new Uint8Array(16);
    const bs = new Uint8Array(16);
    let minR = 255; let minG = 255; let minB = 255;
    let maxR = 0; let maxG = 0; let maxB = 0;

    for (let y = 0; y < 4; y++)
    {
        for (let x = 0; x < 4; x++)
        {
            const px = Math.min(width - 1, bx * 4 + x);
            const py = Math.min(height - 1, by * 4 + y);
            const o = (py * width + px) * 4;
            const i = y * 4 + x;
            const r = rgba[o]; const g = rgba[o + 1]; const b = rgba[o + 2];

            rs[i] = r; gs[i] = g; bs[i] = b;
            if (r < minR) minR = r; if (r > maxR) maxR = r;
            if (g < minG) minG = g; if (g > maxG) maxG = g;
            if (b < minB) minB = b; if (b > maxB) maxB = b;
        }
    }

    let c0 = rgb565Encode(maxR, maxG, maxB);
    let c1 = rgb565Encode(minR, minG, minB);

    if (c0 < c1) { const t = c0; c0 = c1; c1 = t; }
    const palette = bc1Palette(c0, c1);
    const maxIndex = c0 > c1 ? 4 : 3;
    let bits = 0;

    for (let i = 0; i < 16; i++)
    {
        let best = 0;
        let bestD = Infinity;

        for (let p = 0; p < maxIndex; p++)
        {
            const dr = rs[i] - palette[p][0];
            const dg = gs[i] - palette[p][1];
            const db = bs[i] - palette[p][2];
            const d = dr * dr + dg * dg + db * db;

            if (d < bestD) { bestD = d; best = p; }
        }
        bits |= (best & 3) << (i * 2);
    }

    writeU16(out, outOff, c0);
    writeU16(out, outOff + 2, c1);
    writeU32(out, outOff + 4, bits >>> 0);
}

function decodeBc1Block(src, off, out, outOff, width, height, bx, by)
{
    const c0 = readU16(src, off);
    const c1 = readU16(src, off + 2);
    const bits = readU32(src, off + 4);
    const palette = bc1Palette(c0, c1);
    const transparent = c0 <= c1;

    for (let i = 0; i < 16; i++)
    {
        const x = bx * 4 + (i & 3);
        const y = by * 4 + (i >> 2);

        if (x >= width || y >= height) continue;
        const idx = (bits >>> (i * 2)) & 3;
        const o = (y * width + x) * 4;

        if (transparent && idx === 3)
        {
            out[o] = 0; out[o + 1] = 0; out[o + 2] = 0; out[o + 3] = 0;
        }
        else
        {
            const p = palette[idx];

            out[o] = p[0]; out[o + 1] = p[1]; out[o + 2] = p[2]; out[o + 3] = 255;
        }
    }
}

// ---------------------------------------------------------------------------
// BC4（单通道 4x4，8 B：r0,r1 + 16×3-bit 索引）
// ---------------------------------------------------------------------------

function bc4Palette(r0, r1)
{
    const pal = new Uint8Array(8);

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

    return pal;
}

// ---------------------------------------------------------------------------
// 公共解码：BC4 3-bit 索引读取（与编码逐 bit 对应）
// ---------------------------------------------------------------------------

function readBc4Index(src, blockOff, i)
{
    // 48 位索引流位于 blockOff+2..blockOff+8
    const bitPos = i * 3;
    const byteOff = blockOff + 2 + (bitPos >>> 3);
    const bitInByte = bitPos & 7;
    const b0 = src[byteOff];
    const b1 = byteOff + 1 < blockOff + 8 ? src[byteOff + 1] : 0;
    const b2 = byteOff + 2 < blockOff + 8 ? src[byteOff + 2] : 0;
    const v = b0 | (b1 << 8) | (b2 << 16);

    return (v >>> bitInByte) & 7;
}

function decodeBc4BlockSimple(src, off, out16)
{
    const r0 = src[off];
    const r1 = src[off + 1];
    const pal = bc4Palette(r0, r1);

    for (let i = 0; i < 16; i++) out16[i] = pal[readBc4Index(src, off, i)];
}

function writeBc4Indices(out, outOff, indices)
{
    // indices: 16 × 3-bit，写入 out[outOff+2..outOff+8)
    let acc = 0;
    let bits = 0;
    let p = outOff + 2;

    for (let i = 0; i < 16; i++)
    {
        acc |= (indices[i] & 7) << bits;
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

function encodeBc4Block2(vals, out, outOff)
{
    let min = 255;
    let max = 0;

    for (let i = 0; i < 16; i++)
    {
        const v = vals[i];

        if (v < min) min = v;
        if (v > max) max = v;
    }

    let r0 = max;
    let r1 = min;

    if (r0 === r1)
    {
        if (r0 > 0) r1 = r0 - 1; else r0 = 1;
    }
    const pal = bc4Palette(r0, r1);
    const indices = new Uint8Array(16);

    for (let i = 0; i < 16; i++)
    {
        let best = 0;
        let bestD = Infinity;

        for (let p = 0; p < 8; p++)
        {
            const d = Math.abs(vals[i] - pal[p]);

            if (d < bestD) { bestD = d; best = p; }
        }
        indices[i] = best;
    }
    out[outOff] = r0;
    out[outOff + 1] = r1;
    writeBc4Indices(out, outOff, indices);
}

// ---------------------------------------------------------------------------
// 编码/解码主入口
// ---------------------------------------------------------------------------

function blockBytesPerBlock(encoding)
{
    if (encoding === VTC1_ENC_RAW_RGBA8) return 0;
    if (encoding === VTC1_ENC_BC1_RGB) return 8;
    if (encoding === VTC1_ENC_BC5_RG) return 16;
    if (encoding === VTC1_ENC_BC4X3_RGB) return 24;
    throw new Error(`VTC1 未知 encoding：${encoding}`);
}

function reconstructNormalB(r, g)
{
    const nx = (r / 255) * 2 - 1;
    const ny = (g / 255) * 2 - 1;
    const nz = Math.sqrt(Math.max(0, 1 - nx * nx - ny * ny));

    return Math.max(0, Math.min(255, Math.round((nz * 0.5 + 0.5) * 255)));
}

/**
 * 编码 VTC1。
 * @param {Uint8Array} rgba 原始 RGBA8（width*height*4）
 * @param {number} width
 * @param {number} height
 * @param {{ encoding?: number, semantic?: number, colorSpace?: number, flags?: number }} [options]
 */
export function encodeVtc1(rgba, width, height, options = {})
{
    const t0 = performance.now();

    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || width > 4096 || height < 1 || height > 4096)
    {
        throw new Error(`VTC1 非法尺寸：${width}x${height}（允许 1..4096）`);
    }
    if (!rgba || rgba.length !== width * height * 4) throw new Error(`VTC1 输入 RGBA 字节数 ${rgba ? rgba.length : 0} != ${width * height * 4}`);
    const encoding = options.encoding ?? VTC1_ENC_BC1_RGB;
    const semantic = options.semantic ?? VTC1_SEM_BASE_COLOR;
    const colorSpace = options.colorSpace ?? (semantic === VTC1_SEM_BASE_COLOR || semantic === VTC1_SEM_EMISSIVE ? VTC1_COLOR_SRGB : VTC1_COLOR_LINEAR);
    const flags = options.flags ?? 0;

    if (![0, 1, 2, 3].includes(encoding)) throw new Error(`VTC1 非法 encoding：${encoding}`);
    if (![0, 1, 2, 3, 4].includes(semantic)) throw new Error(`VTC1 非法 semantic：${semantic}`);
    if (![0, 1].includes(colorSpace)) throw new Error(`VTC1 非法 colorSpace：${colorSpace}`);
    if ((flags & ~VTC1_KNOWN_FLAGS) !== 0) throw new Error(`VTC1 非法 flags：${flags}`);

    const blocksX = Math.ceil(width / 4);
    const blocksY = Math.ceil(height / 4);
    const perBlock = blockBytesPerBlock(encoding);
    const payloadBytes = encoding === VTC1_ENC_RAW_RGBA8 ? width * height * 4 : blocksX * blocksY * perBlock;
    const payload = Buffer.allocUnsafe(payloadBytes);
    const rawBuf = Buffer.isBuffer(rgba) ? rgba : Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength);

    if (encoding === VTC1_ENC_RAW_RGBA8)
    {
        payload.set(rawBuf);
    }
    else if (encoding === VTC1_ENC_BC1_RGB)
    {
        let off = 0;

        for (let by = 0; by < blocksY; by++)
        {
            for (let bx = 0; bx < blocksX; bx++)
            {
                encodeBc1Block(rawBuf, width, height, bx, by, payload, off);
                off += 8;
            }
        }
    }
    else if (encoding === VTC1_ENC_BC5_RG)
    {
        let off = 0;
        const rv = new Uint8Array(16);
        const gv = new Uint8Array(16);

        for (let by = 0; by < blocksY; by++)
        {
            for (let bx = 0; bx < blocksX; bx++)
            {
                for (let y = 0; y < 4; y++)
                {
                    for (let x = 0; x < 4; x++)
                    {
                        const px = Math.min(width - 1, bx * 4 + x);
                        const py = Math.min(height - 1, by * 4 + y);
                        const o = (py * width + px) * 4;
                        const i = y * 4 + x;

                        rv[i] = rawBuf[o];
                        gv[i] = rawBuf[o + 1];
                    }
                }
                encodeBc4Block2(rv, payload, off);
                encodeBc4Block2(gv, payload, off + 8);
                off += 16;
            }
        }
    }
    else
    {
        let off = 0;
        const rv = new Uint8Array(16);
        const gv = new Uint8Array(16);
        const bv = new Uint8Array(16);

        for (let by = 0; by < blocksY; by++)
        {
            for (let bx = 0; bx < blocksX; bx++)
            {
                for (let y = 0; y < 4; y++)
                {
                    for (let x = 0; x < 4; x++)
                    {
                        const px = Math.min(width - 1, bx * 4 + x);
                        const py = Math.min(height - 1, by * 4 + y);
                        const o = (py * width + px) * 4;
                        const i = y * 4 + x;

                        rv[i] = rawBuf[o];
                        gv[i] = rawBuf[o + 1];
                        bv[i] = rawBuf[o + 2];
                    }
                }
                encodeBc4Block2(rv, payload, off);
                encodeBc4Block2(gv, payload, off + 8);
                encodeBc4Block2(bv, payload, off + 16);
                off += 24;
            }
        }
    }

    // 先构造头（payload 已知），解码 canonical 以计算 rawCrc32（与运行时解码逐字节一致）
    const total = VTC1_HEADER_BYTES + payloadBytes;
    const header = Buffer.alloc(VTC1_HEADER_BYTES);

    writeU32(header, 0, VTC1_MAGIC);
    writeU16(header, 4, VTC1_MAJOR);
    writeU16(header, 6, VTC1_MINOR);
    writeU32(header, 8, width);
    writeU32(header, 12, height);
    header[16] = encoding;
    header[17] = semantic;
    header[18] = colorSpace;
    header[19] = flags;
    writeU16(header, 20, blocksX);
    writeU16(header, 22, blocksY);
    writeU32(header, 24, payloadBytes);
    writeU32(header, 28, width * height * 4);
    writeU32(header, 32, vtc1Crc32(payload));
    // rawCrc 以解码后的 RGBA8 计算（编码完成后回填）
    const out = Buffer.alloc(total);

    out.set(header, 0);
    out.set(payload, VTC1_HEADER_BYTES);
    // 先写临时头 CRC 供 canonical 解码（rawCrc 字段此时 0，解码路径 skipRawCrc），再回填 rawCrc 与最终头 CRC。
    writeU32(out, 60, vtc1Crc32(out, 0, 60));
    const decoded = decodeVtc1(out, { skipRawCrc: true, recordTiming: false });
    const rawCrc = vtc1Crc32(decoded.rgba);

    writeU32(out, 36, rawCrc);
    // header CRC 覆盖 [0,60)
    writeU32(out, 60, vtc1Crc32(out, 0, 60));

    const encodeMs = performance.now() - t0;
    const hash = crypto.createHash('sha256').update(out).digest('hex');

    return {
        buffer: out,
        stats: {
            width,
            height,
            encoding,
            semantic,
            colorSpace,
            flags,
            blocksX,
            blocksY,
            rawBytes: width * height * 4,
            payloadBytes,
            totalBytes: total,
            ratio: total / (width * height * 4),
            crc32: vtc1Crc32(out),
            sha256: hash,
            encodeMs,
        },
    };
}

/**
 * 解码 VTC1 为 RGBA8（canonical 输出；normal+BC5 使用标准公式重建 Z 写入 B）。
 * @param {Uint8Array|Buffer} input
 * @param {{ skipRawCrc?: boolean, recordTiming?: boolean }} [options]
 */
export function decodeVtc1(input, options = {})
{
    const t0 = performance.now();
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);

    if (buf.length < VTC1_HEADER_BYTES) throw new Error(`VTC1 文件过短：${buf.length} B < ${VTC1_HEADER_BYTES} B`);
    if (readU32(buf, 0) !== VTC1_MAGIC) throw new Error('VTC1 magic 不匹配');
    const major = readU16(buf, 4);
    const minor = readU16(buf, 6);

    if (major !== VTC1_MAJOR) throw new Error(`VTC1 主版本不支持：${major}`);
    if (minor > VTC1_MINOR) throw new Error(`VTC1 次版本不支持：${minor}`);
    const headerCrc = readU32(buf, 60);

    if (vtc1Crc32(buf, 0, 60) !== headerCrc) throw new Error('VTC1 头 CRC 不匹配');
    const width = readU32(buf, 8);
    const height = readU32(buf, 12);
    const encoding = buf[16];
    const semantic = buf[17];
    const colorSpace = buf[18];
    const flags = buf[19];
    const blocksX = readU16(buf, 20);
    const blocksY = readU16(buf, 22);
    const payloadBytes = readU32(buf, 24);
    const rawBytes = readU32(buf, 28);
    const payloadCrc = readU32(buf, 32);
    const rawCrc = readU32(buf, 36);

    if (width < 1 || width > 4096 || height < 1 || height > 4096) throw new Error(`VTC1 尺寸非法：${width}x${height}`);
    if (![0, 1, 2, 3].includes(encoding)) throw new Error(`VTC1 encoding 不支持：${encoding}`);
    if (![0, 1, 2, 3, 4].includes(semantic)) throw new Error(`VTC1 semantic 不支持：${semantic}`);
    if (![0, 1].includes(colorSpace)) throw new Error(`VTC1 colorSpace 不支持：${colorSpace}`);
    if ((flags & ~VTC1_KNOWN_FLAGS) !== 0) throw new Error(`VTC1 flags 含未知位：${flags}`);
    if (blocksX !== Math.ceil(width / 4) || blocksY !== Math.ceil(height / 4)) throw new Error(`VTC1 块数非法：${blocksX}x${blocksY}`);
    if (rawBytes !== width * height * 4) throw new Error(`VTC1 rawBytes ${rawBytes} != ${width * height * 4}`);
    const expectPayload = encoding === VTC1_ENC_RAW_RGBA8 ? rawBytes : blocksX * blocksY * blockBytesPerBlock(encoding);

    if (payloadBytes !== expectPayload) throw new Error(`VTC1 payloadBytes ${payloadBytes} != ${expectPayload}`);
    if (buf.length !== VTC1_HEADER_BYTES + payloadBytes) throw new Error(`VTC1 长度不一致：文件 ${buf.length} B != ${VTC1_HEADER_BYTES + payloadBytes} B`);
    const payload = buf.subarray(VTC1_HEADER_BYTES);

    if (vtc1Crc32(payload) !== payloadCrc) throw new Error('VTC1 payload CRC 不匹配');

    const rgba = new Uint8Array(rawBytes);

    if (encoding === VTC1_ENC_RAW_RGBA8)
    {
        rgba.set(payload);
    }
    else if (encoding === VTC1_ENC_BC1_RGB)
    {
        let off = 0;

        for (let by = 0; by < blocksY; by++)
        {
            for (let bx = 0; bx < blocksX; bx++)
            {
                decodeBc1Block(payload, off, rgba, 0, width, height, bx, by);
                off += 8;
            }
        }
    }
    else if (encoding === VTC1_ENC_BC5_RG)
    {
        const out16 = new Uint8Array(16);
        let off = 0;

        for (let by = 0; by < blocksY; by++)
        {
            for (let bx = 0; bx < blocksX; bx++)
            {
                decodeBc4BlockSimple(payload, off, out16);
                for (let y = 0; y < 4; y++)
                {
                    for (let x = 0; x < 4; x++)
                    {
                        const px = bx * 4 + x;
                        const py = by * 4 + y;

                        if (px >= width || py >= height) continue;
                        const o = (py * width + px) * 4;

                        rgba[o] = out16[y * 4 + x];
                        rgba[o + 3] = 255;
                    }
                }
                decodeBc4BlockSimple(payload, off + 8, out16);
                for (let y = 0; y < 4; y++)
                {
                    for (let x = 0; x < 4; x++)
                    {
                        const px = bx * 4 + x;
                        const py = by * 4 + y;

                        if (px >= width || py >= height) continue;
                        const o = (py * width + px) * 4;

                        rgba[o + 1] = out16[y * 4 + x];
                    }
                }
                off += 16;
            }
        }
        if (semantic === VTC1_SEM_NORMAL)
        {
            for (let i = 0; i < width * height; i++)
            {
                const o = i * 4;

                rgba[o + 2] = reconstructNormalB(rgba[o], rgba[o + 1]);
            }
        }
    }
    else
    {
        const out16 = new Uint8Array(16);
        let off = 0;

        for (let by = 0; by < blocksY; by++)
        {
            for (let bx = 0; bx < blocksX; bx++)
            {
                for (let c = 0; c < 3; c++)
                {
                    decodeBc4BlockSimple(payload, off + c * 8, out16);
                    for (let y = 0; y < 4; y++)
                    {
                        for (let x = 0; x < 4; x++)
                        {
                            const px = bx * 4 + x;
                            const py = by * 4 + y;

                            if (px >= width || py >= height) continue;
                            const o = (py * width + px) * 4 + c;

                            rgba[o] = out16[y * 4 + x];
                        }
                    }
                }
                for (let y = 0; y < 4; y++)
                {
                    for (let x = 0; x < 4; x++)
                    {
                        const px = bx * 4 + x;
                        const py = by * 4 + y;

                        if (px >= width || py >= height) continue;
                        rgba[(py * width + px) * 4 + 3] = 255;
                    }
                }
                off += 24;
            }
        }
    }

    if (!options.skipRawCrc && vtc1Crc32(rgba) !== rawCrc) throw new Error('VTC1 raw CRC 不匹配');

    return {
        width,
        height,
        encoding,
        semantic,
        colorSpace,
        flags,
        rgba,
        rawBytes,
        payloadBytes,
        header: { major, minor, blocksX, blocksY, payloadCrc32: payloadCrc, rawCrc32: rawCrc },
        decodeMs: options.recordTiming === false ? 0 : performance.now() - t0,
    };
}

/** 结构校验（头/边界/CRC/解码回环）。 */
export function verifyVtc1Structure(input)
{
    const errors = [];

    try
    {
        const buf = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);

        decodeVtc1(buf, { recordTiming: false });
    }
    catch (err)
    {
        errors.push(err instanceof Error ? err.message : String(err));
    }

    return { ok: errors.length === 0, errors };
}

/** 纹理质量指标（PSNR / 法线角误差），返回 { psnrDb, normalAngMeanDeg?, normalAngMaxDeg? }。 */
export function computeTextureMetrics(original, decoded, semantic)
{
    const n = Math.min(original.length, decoded.length);
    let mse = 0;
    let count = 0;

    for (let i = 0; i < n; i += 4)
    {
        for (let k = 0; k < 3; k++)
        {
            const d = original[i + k] - decoded[i + k];

            mse += d * d;
            count++;
        }
    }
    mse /= Math.max(1, count);
    const psnr = mse < 1e-12 ? 99.0 : 10 * Math.log10((255 * 255) / mse);
    const out = { psnrDb: Math.round(psnr * 100) / 100 };

    if (semantic === VTC1_SEM_NORMAL)
    {
        let sum = 0;
        let max = 0;
        let px = 0;

        const toVec = (arr, o) =>
        {
            const x = (arr[o] / 255) * 2 - 1;
            const y = (arr[o + 1] / 255) * 2 - 1;
            const z = (arr[o + 2] / 255) * 2 - 1;
            const l = Math.hypot(x, y, z) || 1;

            return [x / l, y / l, z / l];
        };

        for (let i = 0; i < n; i += 4)
        {
            const a = toVec(original, i);
            const b = toVec(decoded, i);
            const dot = Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]));
            const ang = Math.acos(dot) * 180 / Math.PI;

            sum += ang;
            if (ang > max) max = ang;
            px++;
        }
        out.normalAngMeanDeg = Math.round((sum / Math.max(1, px)) * 100) / 100;
        out.normalAngMaxDeg = Math.round(max * 100) / 100;
    }

    return out;
}

export default { encodeVtc1, decodeVtc1, verifyVtc1Structure, computeTextureMetrics };
