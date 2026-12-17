/**
 * VTC1（Virtual Texture Container v1）运行时解码器（feng3d 原创 MIT）。
 *
 * 与离线编码器 `tools/vgm-offline/vtc1.mjs` 逐字节对应，支持 PBR 贴图通道：
 *   - encoding 0 = RAW RGBA8；
 *   - encoding 1 = BC1_RGB（4x4 块 8 B，标准 BC1 布局，可直传 WebGPU `bc1-rgba-unorm(-srgb)`）；
 *   - encoding 2 = BC5_RG（4x4 块 16 B = 两个 BC4 块；normal 语义时按标准公式重建 Z 写入 B）；
 *   - encoding 3 = BC4x3_RGB（4x4 块 24 B = R/G/B 三个 BC4 块，ORM 通道打包）。
 *
 * 解码输出 canonical RGBA8（alpha=255），并校验头/尺寸/块数/长度/段 CRC/原始 CRC；
 * 任意截断/损坏/非法输入抛带 `VTC1` 前缀的 Error，不崩溃/不越界。
 */

export const VTC1_MAGIC = 0x31435456; // "VTC1"
export const VTC1_MAJOR = 1;
export const VTC1_MINOR = 0;
export const VTC1_HEADER_BYTES = 64;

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
/** 单边尺寸安全上限（与离线编码器一致）。 */
export const VTC1_MAX_DIMENSION = 4096;

/** VTC1 头信息（解析/校验后）。 */
export interface Vtc1Header
{
    readonly magic: number;
    readonly major: number;
    readonly minor: number;
    readonly width: number;
    readonly height: number;
    readonly encoding: number;
    readonly semantic: number;
    readonly colorSpace: number;
    readonly flags: number;
    readonly blocksX: number;
    readonly blocksY: number;
    readonly payloadBytes: number;
    readonly rawBytes: number;
    readonly payloadCrc32: number;
    readonly rawCrc32: number;
    readonly headerCrc32: number;
}

/** 解码后的 VTC1 纹理（canonical RGBA8）。 */
export interface Vtc1DecodedTexture
{
    readonly header: Vtc1Header;
    readonly width: number;
    readonly height: number;
    readonly encoding: number;
    readonly semantic: number;
    readonly colorSpace: number;
    readonly rgba: Uint8Array;
    readonly decodeMs: number;
}

let crcTable: Uint32Array | null = null;

/** CRC-32/ISO-HDLC（与 vgc-format.ts / vtc1.mjs 相同口径）。 */
function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number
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

function readU16(bytes: Uint8Array, off: number): number
{
    return bytes[off] | (bytes[off + 1] << 8);
}

function readU32(bytes: Uint8Array, off: number): number
{
    return (bytes[off] | (bytes[off + 1] << 8) | (bytes[off + 2] << 16) | (bytes[off + 3] << 24)) >>> 0;
}

function blockBytesPerBlock(encoding: number): number
{
    if (encoding === VTC1_ENC_RAW_RGBA8) return 0;
    if (encoding === VTC1_ENC_BC1_RGB) return 8;
    if (encoding === VTC1_ENC_BC5_RG) return 16;
    if (encoding === VTC1_ENC_BC4X3_RGB) return 24;

    throw new Error(`VTC1 未知 encoding：${encoding}`);
}

function rgb565Expand(c: number): [number, number, number]
{
    const r5 = (c >>> 11) & 31;
    const g6 = (c >>> 5) & 63;
    const b5 = c & 31;

    return [(r5 << 3) | (r5 >>> 2), (g6 << 2) | (g6 >>> 4), (b5 << 3) | (b5 >>> 2)];
}

function bc1Palette(c0: number, c1: number): [number, number, number][]
{
    const p0 = rgb565Expand(c0);
    const p1 = rgb565Expand(c1);
    const palette: [number, number, number][] = [
        p0,
        p1,
        [0, 0, 0],
        [0, 0, 0],
    ];

    if (c0 > c1)
    {
        for (let k = 0; k < 3; k++)
        {
            palette[2][k] = Math.floor((2 * p0[k] + p1[k]) / 3);
            palette[3][k] = Math.floor((p0[k] + 2 * p1[k]) / 3);
        }
    }
    else
    {
        for (let k = 0; k < 3; k++) palette[2][k] = Math.floor((p0[k] + p1[k]) / 2);
    }

    return palette;
}

function decodeBc1Block(src: Uint8Array, off: number, out: Uint8Array, width: number, height: number, bx: number, by: number): void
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
            out[o] = 0;
            out[o + 1] = 0;
            out[o + 2] = 0;
            out[o + 3] = 0;
        }
        else
        {
            const p = palette[idx];

            out[o] = p[0];
            out[o + 1] = p[1];
            out[o + 2] = p[2];
            out[o + 3] = 255;
        }
    }
}

function bc4Palette(r0: number, r1: number): Uint8Array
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

function decodeBc4Block(src: Uint8Array, off: number, out16: Uint8Array): void
{
    const r0 = src[off];
    const r1 = src[off + 1];
    const pal = bc4Palette(r0, r1);

    for (let i = 0; i < 16; i++)
    {
        const bitPos = i * 3;
        const byteOff = off + 2 + (bitPos >>> 3);
        const bitInByte = bitPos & 7;
        const b0 = src[byteOff];
        const b1 = byteOff + 1 < off + 8 ? src[byteOff + 1] : 0;
        const b2 = byteOff + 2 < off + 8 ? src[byteOff + 2] : 0;
        const idx = ((b0 | (b1 << 8) | (b2 << 16)) >>> bitInByte) & 7;

        out16[i] = pal[idx];
    }
}

function reconstructNormalB(r: number, g: number): number
{
    const nx = (r / 255) * 2 - 1;
    const ny = (g / 255) * 2 - 1;
    const nz = Math.sqrt(Math.max(0, 1 - nx * nx - ny * ny));

    return Math.max(0, Math.min(255, Math.round((nz * 0.5 + 0.5) * 255)));
}

/**
 * 解析并校验 VTC1 头（不读取/解码 payload）。
 *
 * @param bytes 完整或至少 64 B 的 VTC1 字节
 */
export function parseVtc1Header(bytes: Uint8Array): Vtc1Header
{
    if (bytes.byteLength < VTC1_HEADER_BYTES) throw new Error(`VTC1 文件过短：${bytes.byteLength} B < ${VTC1_HEADER_BYTES} B`);
    if (readU32(bytes, 0) !== VTC1_MAGIC) throw new Error('VTC1 magic 不匹配');
    const major = readU16(bytes, 4);
    const minor = readU16(bytes, 6);

    if (major !== VTC1_MAJOR) throw new Error(`VTC1 主版本不支持：${major}`);
    if (minor > VTC1_MINOR) throw new Error(`VTC1 次版本不支持：${minor}`);
    const headerCrc32 = readU32(bytes, 60);

    if (crc32(bytes, 0, 60) !== headerCrc32) throw new Error('VTC1 头 CRC 不匹配');
    const width = readU32(bytes, 8);
    const height = readU32(bytes, 12);
    const encoding = bytes[16];
    const semantic = bytes[17];
    const colorSpace = bytes[18];
    const flags = bytes[19];
    const blocksX = readU16(bytes, 20);
    const blocksY = readU16(bytes, 22);
    const payloadBytes = readU32(bytes, 24);
    const rawBytes = readU32(bytes, 28);
    const payloadCrc32 = readU32(bytes, 32);
    const rawCrc32 = readU32(bytes, 36);

    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > VTC1_MAX_DIMENSION || height > VTC1_MAX_DIMENSION)
    {
        throw new Error(`VTC1 尺寸非法：${width}x${height}（允许 1..${VTC1_MAX_DIMENSION}）`);
    }
    if (encoding !== VTC1_ENC_RAW_RGBA8 && encoding !== VTC1_ENC_BC1_RGB && encoding !== VTC1_ENC_BC5_RG && encoding !== VTC1_ENC_BC4X3_RGB)
    {
        throw new Error(`VTC1 encoding 不支持：${encoding}`);
    }
    if (semantic > VTC1_SEM_OTHER) throw new Error(`VTC1 semantic 不支持：${semantic}`);
    if (colorSpace !== VTC1_COLOR_SRGB && colorSpace !== VTC1_COLOR_LINEAR) throw new Error(`VTC1 colorSpace 不支持：${colorSpace}`);
    if ((flags & ~VTC1_KNOWN_FLAGS) !== 0) throw new Error(`VTC1 flags 含未知位：${flags}`);
    const expBlocksX = Math.ceil(width / 4);
    const expBlocksY = Math.ceil(height / 4);

    if (blocksX !== expBlocksX || blocksY !== expBlocksY) throw new Error(`VTC1 块数非法：${blocksX}x${blocksY}`);
    if (rawBytes !== width * height * 4) throw new Error(`VTC1 rawBytes ${rawBytes} != ${width * height * 4}`);
    const expectPayload = encoding === VTC1_ENC_RAW_RGBA8 ? rawBytes : expBlocksX * expBlocksY * blockBytesPerBlock(encoding);

    if (payloadBytes !== expectPayload) throw new Error(`VTC1 payloadBytes ${payloadBytes} != ${expectPayload}`);
    if (bytes.byteLength !== VTC1_HEADER_BYTES + payloadBytes)
    {
        throw new Error(`VTC1 长度不一致：文件 ${bytes.byteLength} B != ${VTC1_HEADER_BYTES + payloadBytes} B`);
    }

    return {
        magic: VTC1_MAGIC,
        major,
        minor,
        width,
        height,
        encoding,
        semantic,
        colorSpace,
        flags,
        blocksX,
        blocksY,
        payloadBytes,
        rawBytes,
        payloadCrc32,
        rawCrc32,
        headerCrc32,
    };
}

/**
 * 解码 VTC1 为 canonical RGBA8（normal+BC5 时按标准公式重建 Z 写入 B 通道）。
 *
 * @param bytes 完整 VTC1 字节
 */
export function decodeVtc1(bytes: Uint8Array): Vtc1DecodedTexture
{
    const t0 = performance.now();
    const header = parseVtc1Header(bytes);
    const payload = bytes.subarray(VTC1_HEADER_BYTES);

    if (crc32(payload) !== header.payloadCrc32) throw new Error('VTC1 payload CRC 不匹配');
    const { width, height, encoding, semantic, blocksX, blocksY, rawBytes } = header;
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
                decodeBc1Block(payload, off, rgba, width, height, bx, by);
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
                decodeBc4Block(payload, off, out16);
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
                decodeBc4Block(payload, off + 8, out16);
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
                    decodeBc4Block(payload, off + c * 8, out16);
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
    if (crc32(rgba) !== header.rawCrc32) throw new Error('VTC1 raw CRC 不匹配');

    return {
        header,
        width,
        height,
        encoding,
        semantic,
        colorSpace: header.colorSpace,
        rgba,
        decodeMs: performance.now() - t0,
    };
}
