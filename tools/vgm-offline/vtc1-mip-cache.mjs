#!/usr/bin/env node
/**
 * VTCM（VTC1 mip 缓存）离线生成工具（核心冲刺 E2；feng3d 原创 MIT）。
 *
 * 预生成 VTC1 的 level ≥1 mip 载荷（与运行时 `generateVtc1MipChain` + `encodeVtc1MipPayload` 逐字节一致），
 * 打包为 sidecar（`<name>.vtc1.mip`），运行时可 `?mip=pregen` 直接校验上传，免 CPU 重编码。
 *
 * 用法：
 *   node tools/vgm-offline/vtc1-mip-cache.mjs --vtc1 <in.vtc1> --out <out.vtc1.mip>
 *   node tools/vgm-offline/vtc1-mip-cache.mjs --dir <dir> --ext .vtc1 --suffix .mip
 *
 * 布局见 packages/virtual-mesh/src/format/vtc1-mip-cache.ts。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    VTC1_COLOR_SRGB,
    VTC1_HEADER_BYTES,
    VTC1_SEM_NORMAL,
    decodeVtc1,
    encodeVtc1,
    vtc1Crc32,
} from './vtc1.mjs';

export const VTC1_MIP_CACHE_MAGIC = 0x4d435456; // "VTCM"
export const VTC1_MIP_CACHE_VERSION = 1;
export const VTC1_MIP_CACHE_HEADER_BYTES = 40;

function clampByte(v)
{
    return v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
}

function blockBytesPerBlock(encoding)
{
    if (encoding === 0) return 0;
    if (encoding === 1) return 8;
    if (encoding === 2) return 16;
    if (encoding === 3) return 24;
    throw new Error(`VTCM 未知 encoding：${encoding}`);
}

export function mipLevelGpuBytes(encoding, width, height)
{
    if (encoding === 0) return width * height * 4;
    return Math.ceil(width / 4) * Math.ceil(height / 4) * blockBytesPerBlock(encoding);
}

export function fullMipLevelCount(width, height)
{
    const maxDim = Math.max(width, height);
    let levels = 1;

    while ((maxDim >> levels) > 0) levels++;

    return levels;
}

let lutCache = null;

function srgbToLinearLut()
{
    if (lutCache) return lutCache;
    const lut = new Float32Array(256);

    for (let i = 0; i < 256; i++)
    {
        const c = i / 255;

        lut[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    }
    lutCache = lut;

    return lut;
}

function linearToSrgb(c)
{
    const v = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;

    return clampByte(v * 255);
}

/** 与运行时 `downsampleRgba8` 同一算法的 box 下采样（sRGB 线性平均 / normal 向量平均）。 */
export function downsampleRgba8(src, width, height, dstWidth, dstHeight, options = {})
{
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

function writeU16(buf, off, v)
{
    buf[off] = v & 0xff;
    buf[off + 1] = (v >>> 8) & 0xff;
}

function writeU32(buf, off, v)
{
    buf[off] = v & 0xff;
    buf[off + 1] = (v >>> 8) & 0xff;
    buf[off + 2] = (v >>> 16) & 0xff;
    buf[off + 3] = (v >>> 24) & 0xff;
}

/**
 * 生成 VTCM 缓存（完整 mip 链；level 0 不重复存储）。
 *
 * @param {Uint8Array} vtc1Bytes 源 VTC1 完整字节
 * @returns {{ bytes: Uint8Array, info: object }}
 */
export function buildVtc1MipCacheOffline(vtc1Bytes)
{
    const t0 = performance.now();
    const src = Buffer.isBuffer(vtc1Bytes) ? vtc1Bytes : Buffer.from(vtc1Bytes.buffer, vtc1Bytes.byteOffset, vtc1Bytes.byteLength);
    const decoded = decodeVtc1(src);
    const width = decoded.width;
    const height = decoded.height;
    const encoding = decoded.encoding;
    const semantic = decoded.semantic;
    const colorSpace = decoded.colorSpace;
    const full = fullMipLevelCount(width, height);
    const srgb = colorSpace === VTC1_COLOR_SRGB;
    const normalAware = semantic === VTC1_SEM_NORMAL;
    const levelPayloads = [];
    let srcRgba = decoded.rgba;
    let w = width;
    let h = height;

    for (let level = 1; level < full; level++)
    {
        const nw = Math.max(1, w >> 1);
        const nh = Math.max(1, h >> 1);
        const next = downsampleRgba8(srcRgba, w, h, nw, nh, { srgb, normalAware });
        const enc = encodeVtc1(next, nw, nh, { encoding, semantic, colorSpace });

        levelPayloads.push(Buffer.from(enc.buffer.subarray(VTC1_HEADER_BYTES)));
        srcRgba = next;
        w = nw;
        h = nh;
    }
    let payloadBytes = 0;

    for (const p of levelPayloads) payloadBytes += p.length;
    const out = Buffer.alloc(VTC1_MIP_CACHE_HEADER_BYTES + payloadBytes);

    writeU32(out, 0, VTC1_MIP_CACHE_MAGIC);
    writeU16(out, 4, VTC1_MIP_CACHE_VERSION);
    writeU16(out, 6, full);
    writeU32(out, 8, src.length);
    writeU32(out, 12, vtc1Crc32(src));
    writeU32(out, 16, width);
    writeU32(out, 20, height);
    out[24] = encoding;
    out[25] = semantic;
    out[26] = colorSpace;
    out[27] = 0;
    writeU32(out, 28, vtc1Crc32(out, 0, 28));
    writeU32(out, 32, payloadBytes);
    let off = VTC1_MIP_CACHE_HEADER_BYTES;

    for (const p of levelPayloads)
    {
        p.copy(out, off);
        off += p.length;
    }
    writeU32(out, 36, vtc1Crc32(out, VTC1_MIP_CACHE_HEADER_BYTES, out.length));

    return {
        bytes: new Uint8Array(out.buffer, out.byteOffset, out.byteLength),
        info: {
            version: VTC1_MIP_CACHE_VERSION,
            mipLevelCount: full,
            sourceBytes: src.length,
            sourceCrc32: vtc1Crc32(src),
            width,
            height,
            encoding,
            semantic,
            colorSpace,
            payloadBytes,
            cacheBytes: out.length,
            buildMs: performance.now() - t0,
            sha256: null,
        },
    };
}

function parseArgs(argv)
{
    const out = {};

    for (let i = 2; i < argv.length; i++)
    {
        const a = argv[i];

        if (!a.startsWith('--')) throw new Error(`Unexpected positional argument: ${a}`);
        out[a.slice(2)] = argv[++i];
    }

    return out;
}

/**
 * 校验 VTCM 缓存与源 VTC1 匹配（离线 packer/校验用；与运行时 `parseVtc1MipCache` 同判据）。
 * 失败抛 `VTCM` 前缀 Error；成功返回缓存摘要信息。
 */
export function verifyVtc1MipCacheOffline(cacheInput, vtc1Input)
{
    const cache = Buffer.isBuffer(cacheInput) ? cacheInput : Buffer.from(cacheInput.buffer, cacheInput.byteOffset, cacheInput.byteLength);
    const src = Buffer.isBuffer(vtc1Input) ? vtc1Input : Buffer.from(vtc1Input.buffer, vtc1Input.byteOffset, vtc1Input.byteLength);
    const u32 = (buf, off) => (buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16) | (buf[off + 3] << 24)) >>> 0;

    if (cache.length < VTC1_MIP_CACHE_HEADER_BYTES) throw new Error(`VTCM 长度不足：${cache.length} B`);
    if (u32(cache, 0) !== VTC1_MIP_CACHE_MAGIC) throw new Error('VTCM magic 不匹配（应为 VTCM）');
    const version = cache.readUInt16LE(4);
    const mipLevelCount = cache.readUInt16LE(6);

    if (version !== VTC1_MIP_CACHE_VERSION) throw new Error(`VTCM 版本不支持：${version}`);
    if (cache[27] !== 0) throw new Error(`VTCM 保留字节非零：${cache[27]}`);
    if (vtc1Crc32(cache, 0, 28) !== u32(cache, 28)) throw new Error('VTCM 头 CRC 不匹配');
    const payloadBytes = u32(cache, 32);

    if (cache.length !== VTC1_MIP_CACHE_HEADER_BYTES + payloadBytes) throw new Error(`VTCM 长度不匹配：${cache.length} != ${VTC1_MIP_CACHE_HEADER_BYTES + payloadBytes}`);
    if (vtc1Crc32(cache, VTC1_MIP_CACHE_HEADER_BYTES, cache.length) !== u32(cache, 36)) throw new Error('VTCM 载荷 CRC 不匹配');
    const dec = decodeVtc1(src);
    const full = fullMipLevelCount(dec.width, dec.height);

    if (u32(cache, 8) !== src.length) throw new Error(`VTCM 源长度不匹配：${u32(cache, 8)} != ${src.length}`);
    if (u32(cache, 12) !== vtc1Crc32(src)) throw new Error('VTCM 源 VTC1 CRC 不匹配（缓存与贴图不匹配或已过期）');
    if (u32(cache, 16) !== dec.width || u32(cache, 20) !== dec.height) throw new Error(`VTCM 尺寸不匹配：${u32(cache, 16)}x${u32(cache, 20)} != ${dec.width}x${dec.height}`);
    if (cache[24] !== dec.encoding || cache[25] !== dec.semantic || cache[26] !== dec.colorSpace)
    {
        throw new Error(`VTCM 格式摘要不匹配：enc=${cache[24]}/sem=${cache[25]}/cs=${cache[26]} vs ${dec.encoding}/${dec.semantic}/${dec.colorSpace}`);
    }
    if (mipLevelCount !== full) throw new Error(`VTCM mip 层数不匹配：${mipLevelCount} != ${full}`);
    if (mipLevelCount < 1) throw new Error('VTCM mip 层数非法');

    return {
        version,
        mipLevelCount,
        sourceBytes: src.length,
        sourceCrc32: u32(cache, 12),
        width: dec.width,
        height: dec.height,
        encoding: dec.encoding,
        semantic: dec.semantic,
        colorSpace: dec.colorSpace,
        payloadBytes,
        cacheBytes: cache.length,
    };
}

function main()
{
    const args = parseArgs(process.argv);
    const suffix = args.suffix ?? '.mip';

    if (args.vtc1)
    {
        if (!args.out) throw new Error('--vtc1 需同时给 --out <out.vtc1.mip>');
        const input = fs.readFileSync(path.resolve(args.vtc1));
        const built = buildVtc1MipCacheOffline(input);

        fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
        fs.writeFileSync(path.resolve(args.out), built.bytes);
        console.log(`[vtcm] ${args.vtc1} -> ${args.out}: ${built.bytes.byteLength} B, levels=${built.info.mipLevelCount}, build=${built.info.buildMs.toFixed(1)} ms`);

        return;
    }
    if (args.dir)
    {
        const dir = path.resolve(args.dir);
        const ext = args.ext ?? '.vtc1';
        const files = fs.readdirSync(dir).filter((f) => f.endsWith(ext)).sort();
        let total = 0;

        for (const file of files)
        {
            const input = fs.readFileSync(path.join(dir, file));
            const built = buildVtc1MipCacheOffline(input);
            const outPath = path.join(dir, `${file}${suffix}`);

            fs.writeFileSync(outPath, built.bytes);
            total += built.bytes.byteLength;
            console.log(`[vtcm] ${file}${suffix}: ${built.bytes.byteLength} B, levels=${built.info.mipLevelCount}`);
        }
        console.log(`[vtcm] ${files.length} files -> ${total} B`);

        return;
    }
    throw new Error('用法：node tools/vgm-offline/vtc1-mip-cache.mjs --vtc1 <in.vtc1> --out <out.vtc1.mip> | --dir <dir>');
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)))
{
    main();
}
