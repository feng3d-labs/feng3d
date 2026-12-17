#!/usr/bin/env node
/**
 * VTC1 ↔ PNG ↔ AVIF 与 WTX1 世界贴图包离线互转/评估工具（feng3d 原创 MIT；M2 #1060 Phase C）。
 *
 * 设计口径（不引入仓库重型依赖）：
 * - AVIF 编解码通过「可选外部工具链」完成：
 *   1) `--jsquash <dir>`：指向已安装的 `@jsquash/avif`（libavif 1.0.1 WASM；Apache-2.0）。仅用于离线评估，
 *      不写入仓库 package.json / package-lock（安装到临时目录即可，见 docs/virtual-mesh-world.md §13）；
 *   2) `--avifenc <path> --avifdec <path>`：系统 avifenc/avifdec（libavif CLI；VM `compress-textures.py` 同类工具链）。
 * - 没有可用 AVIF 工具链时，仍可执行 VTC1↔PNG 与 WTX1 打包/解包，并输出标准/工具链评估（不虚报 AVIF 数字）。
 * - AVIF 编码参数对齐 VM `compress-textures.py` 语义：BT.709 YUV 4:4:4（jsquash `subsample: 3`）、
 *   quality：baseColor 62 / normal 66 / orm 58 / emissive 62；normal 与「仅 RG 的 ORM」使用 Cb-null
 *   （B = round((0.2126R + 0.7152G)/0.9278)）使 Cb 平面恒为 0；ORM 默认保留完整 RGB 三通道（metallic 不丢）。
 *
 * Usage:
 *   node tools/vgm-offline/avif-interop.mjs --probe
 *   node tools/vgm-offline/avif-interop.mjs --vtc1-to-png a.vtc1 --out a.png
 *   node tools/vgm-offline/avif-interop.mjs --png-to-vtc1 a.png --out a.vtc1 --encoding 1 --semantic 0 --color-space 0
 *   node tools/vgm-offline/avif-interop.mjs --vtc1-to-avif a.vtc1 --out a.avif --semantic 0 --quality 62 --speed 6 --jsquash <dir>
 *   node tools/vgm-offline/avif-interop.mjs --avif-to-vtc1 a.avif --out a.vtc1 --encoding 1 --semantic 0 --color-space 0 --jsquash <dir>
 *   node tools/vgm-offline/avif-interop.mjs --pack-wtx1 spec.json --out world.wtx1
 *   node tools/vgm-offline/avif-interop.mjs --unpack-wtx1 world.wtx1 --out <dir>
 *   node tools/vgm-offline/avif-interop.mjs --verify-wtx1 world.wtx1
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import {
    VTC1_COLOR_LINEAR,
    VTC1_COLOR_SRGB,
    VTC1_ENC_BC1_RGB,
    VTC1_ENC_BC4X3_RGB,
    VTC1_ENC_BC5_RG,
    VTC1_ENC_RAW_RGBA8,
    VTC1_SEM_BASE_COLOR,
    VTC1_SEM_EMISSIVE,
    VTC1_SEM_NORMAL,
    VTC1_SEM_ORM,
    decodeVtc1,
    encodeVtc1,
    computeTextureMetrics,
} from './vtc1.mjs';
import { buildWtx1Bundle, parseWtx1Bundle, verifyWtx1Structure } from './wtx1.mjs';

export const AVIF_QUALITY_BY_SEMANTIC = {
    [VTC1_SEM_BASE_COLOR]: 62,
    [VTC1_SEM_NORMAL]: 66,
    [VTC1_SEM_ORM]: 58,
    [VTC1_SEM_EMISSIVE]: 62,
};

/** 按 semantic 给出 AVIF 编码默认质量与是否 Cb-null（normal 总是；org 仅当明确要求 cbNull）。 */
export function avifDefaultsForSemantic(semantic, options = {})
{
    return {
        quality: options.quality ?? AVIF_QUALITY_BY_SEMANTIC[semantic] ?? 62,
        speed: options.speed ?? 6,
        // libavif/avif_enc：subsample 3 = YUV 4:4:4（见 jsquash encode.js lossless 警告：subsample 必须为 3）
        subsample: options.subsample ?? 3,
        cbNull: options.cbNull ?? (semantic === VTC1_SEM_NORMAL),
    };
}

/** BT.709 Cb-null：B = round((Kr*R + Kg*G) / (1 - Kb))，使 YUV Cb 平面恒为 0（R/G 全分辨率保留）。 */
export function applyCbNull(rgba)
{
    const out = new Uint8Array(rgba);
    const kr = 0.2126;
    const kg = 0.7152;
    const kb = 0.0722;

    for (let i = 0; i < out.length; i += 4)
    {
        const b = (kr * out[i] + kg * out[i + 1]) / (1 - kb);

        out[i + 2] = b < 0 ? 0 : b > 255 ? 255 : Math.round(b);
    }

    return out;
}

// ---------------------------------------------------------------------------
// 极简 PNG 编解码（8-bit RGBA，无外部依赖；用于与 avifenc/avifdec 互转及视觉对比截图）
// ---------------------------------------------------------------------------

let pngCrcTable = null;

function pngCrc32(bytes, start = 0, end = bytes.length)
{
    if (!pngCrcTable)
    {
        pngCrcTable = new Uint32Array(256);
        for (let i = 0; i < 256; i++)
        {
            let c = i;

            for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
            pngCrcTable[i] = c >>> 0;
        }
    }
    let crc = 0xffffffff;

    for (let i = start; i < end; i++) crc = pngCrcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);

    return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data)
{
    const len = Buffer.allocUnsafe(4);
    const typeBuf = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.allocUnsafe(4);
    const body = Buffer.concat([typeBuf, data]);

    len.writeUInt32BE(data.length, 0);
    crcBuf.writeUInt32BE(pngCrc32(body), 0);

    return Buffer.concat([len, body, crcBuf]);
}

/**
 * 编码 RGBA8 为 PNG（8-bit RGBA、filter 0、无交错；确定性输出）。
 * @param {Uint8Array} rgba
 * @param {number} width
 * @param {number} height
 * @returns {Buffer}
 */
export function encodePng(rgba, width, height)
{
    if (rgba.length !== width * height * 4) throw new Error(`PNG 编码长度非法：${rgba.length} != ${width * height * 4}`);
    const stride = width * 4;
    const raw = Buffer.allocUnsafe((stride + 1) * height);

    for (let y = 0; y < height; y++)
    {
        raw[y * (stride + 1)] = 0;
        Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
    }
    const ihdr = Buffer.alloc(13);

    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;

    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
        pngChunk('IEND', Buffer.alloc(0)),
    ]);
}

/**
 * 解码 PNG（8-bit RGB/RGBA、非交错、filter 0..4）为 RGBA8。
 * @param {Uint8Array|Buffer} input
 */
export function decodePng(input)
{
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    if (buf.length < 8 || !buf.subarray(0, 8).equals(sig)) throw new Error('PNG magic 不匹配');
    let off = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    let interlace = 0;
    const idat = [];
    let sawIhdr = false;
    let sawIend = false;

    while (off + 8 <= buf.length)
    {
        const len = buf.readUInt32BE(off);
        const type = buf.subarray(off + 4, off + 8).toString('ascii');

        if (off + 12 + len > buf.length) throw new Error('PNG chunk 截断');

        const data = buf.subarray(off + 8, off + 8 + len);
        const crc = buf.readUInt32BE(off + 8 + len);
        const calc = pngCrc32(buf, off + 4, off + 8 + len);

        if (crc !== calc) throw new Error(`PNG ${type} CRC 不匹配`);
        if (type === 'IHDR')
        {
            if (len !== 13) throw new Error('PNG IHDR 长度非法');
            width = data.readUInt32BE(0);
            height = data.readUInt32BE(4);
            bitDepth = data[8];
            colorType = data[9];
            interlace = data[12];
            sawIhdr = true;
        }
        else if (type === 'IDAT') idat.push(data);
        else if (type === 'IEND')
        {
            sawIend = true;
            break;
        }
        off += 12 + len;
    }
    if (!sawIhdr) throw new Error('PNG 缺少 IHDR');
    if (!sawIend) throw new Error('PNG 缺少 IEND（截断）');
    if (bitDepth !== 8 || interlace !== 0 || (colorType !== 6 && colorType !== 2)) throw new Error(`PNG 不支持的格式：bitDepth=${bitDepth} colorType=${colorType} interlace=${interlace}`);
    if (width < 1 || height < 1 || width > 8192 || height > 8192) throw new Error(`PNG 尺寸非法：${width}x${height}`);
    const channels = colorType === 6 ? 4 : 3;
    const stride = width * channels;
    let raw;

    try
    {
        raw = zlib.inflateSync(Buffer.concat(idat));
    }
    catch (err)
    {
        throw new Error(`PNG IDAT 解压失败：${err instanceof Error ? err.message : String(err)}`);
    }

    if (raw.length !== (stride + 1) * height) throw new Error('PNG IDAT 解码长度不符');
    const pixels = new Uint8Array(stride * height);

    for (let y = 0; y < height; y++)
    {
        const f = raw[y * (stride + 1)];
        const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
        const outOff = y * stride;
        const prevOff = (y - 1) * stride;

        for (let x = 0; x < stride; x++)
        {
            const a = x >= channels ? pixels[outOff + x - channels] : 0;
            const b = y > 0 ? pixels[prevOff + x] : 0;
            const c = y > 0 && x >= channels ? pixels[prevOff + x - channels] : 0;
            let v = row[x];

            if (f === 1) v += a;
            else if (f === 2) v += b;
            else if (f === 3) v += (a + b) >> 1;
            else if (f === 4)
            {
                const p = a + b - c;
                const pa = Math.abs(p - a);
                const pb = Math.abs(p - b);
                const pc = Math.abs(p - c);
                const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;

                v += pr;
            }
            else if (f !== 0) throw new Error(`PNG filter 不支持：${f}`);
            pixels[outOff + x] = v & 0xff;
        }
    }
    const rgba = new Uint8Array(width * height * 4);

    for (let i = 0; i < width * height; i++)
    {
        if (channels === 4)
        {
            rgba[i * 4] = pixels[i * 4];
            rgba[i * 4 + 1] = pixels[i * 4 + 1];
            rgba[i * 4 + 2] = pixels[i * 4 + 2];
            rgba[i * 4 + 3] = pixels[i * 4 + 3];
        }
        else
        {
            rgba[i * 4] = pixels[i * 3];
            rgba[i * 4 + 1] = pixels[i * 3 + 1];
            rgba[i * 4 + 2] = pixels[i * 3 + 2];
            rgba[i * 4 + 3] = 255;
        }
    }

    return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// AVIF 工具链适配（jsquash WASM / 外部 CLI / 不可用）
// ---------------------------------------------------------------------------

function fileExists(p)
{
    try
    {
        fs.accessSync(p);

        return true;
    }
    catch
    {
        return false;
    }
}

function findOnPath(name)
{
    const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
    const exts = process.platform === 'win32' ? ['.exe', '.cmd', ''] : [''];

    for (const dir of dirs)
    {
        for (const ext of exts)
        {
            const p = path.join(dir, name + ext);

            if (fileExists(p)) return p;
        }
    }

    return null;
}

/**
 * 探测可用 AVIF 工具链（不执行任何子进程，仅检查文件/环境）。
 * @param {{ jsquashDir?: string, avifenc?: string, avifdec?: string }} [options]
 */
export function probeAvifToolchain(options = {})
{
    const jsquashDir = options.jsquashDir || process.env.AVIF_JSQUASH_DIR || null;
    const jsquashReady = Boolean(jsquashDir && fileExists(path.join(jsquashDir, 'encode.js')) && fileExists(path.join(jsquashDir, 'decode.js'))
        && fileExists(path.join(jsquashDir, 'codec/enc/avif_enc.wasm')) && fileExists(path.join(jsquashDir, 'codec/dec/avif_dec.wasm')));
    const avifenc = options.avifenc || findOnPath('avifenc');
    const avifdec = options.avifdec || findOnPath('avifdec');

    return {
        jsquash: { dir: jsquashDir, ready: jsquashReady },
        cli: { avifenc: avifenc || null, avifdec: avifdec || null, ready: Boolean(avifenc && avifdec) },
        available: jsquashReady || Boolean(avifenc && avifdec),
        note: jsquashReady || (avifenc && avifdec)
            ? 'AVIF 工具链可用（仅离线评估；不写入仓库依赖）'
            : '未检测到 AVIF 编解码工具链：请提供 --jsquash <临时安装目录> 或系统 avifenc/avifdec；VTC1↔PNG/WTX1 仍可用',
    };
}

/**
 * 加载 AVIF 编解码工具链。
 * @param {{ jsquashDir?: string, avifenc?: string, avifdec?: string }} options
 * @returns {Promise<{ kind: 'jsquash'|'cli', encode: Function, decode: Function, info: object } | null>}
 */
export async function loadAvifToolchain(options = {})
{
    const probe = probeAvifToolchain(options);

    if (probe.jsquash.ready)
    {
        const base = path.resolve(probe.jsquash.dir);
        const toUrl = (p) => 'file://' + p.replace(/\\/g, '/');
        const encMod = await import(toUrl(path.join(base, 'encode.js')));
        const decMod = await import(toUrl(path.join(base, 'decode.js')));
        const encodeMod = encMod.default;
        const decodeMod = decMod.default;

        await encMod.init({ wasmBinary: fs.readFileSync(path.join(base, 'codec/enc/avif_enc.wasm')) });
        await decMod.init({ wasmBinary: fs.readFileSync(path.join(base, 'codec/dec/avif_dec.wasm')) });

        return {
            kind: 'jsquash',
            info: { module: '@jsquash/avif', libavif: '1.0.1', dir: options.jsquashDir ?? probe.jsquash.dir },
            async encode(rgba, width, height, encodeOptions = {})
            {
                const data = new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength);
                const out = await encodeMod({ data, width, height }, encodeOptions);

                return Buffer.from(out);
            },
            async decode(bytes)
            {
                const out = await decodeMod(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));

                if (!out) throw new Error('AVIF 解码失败');

                return { width: out.width, height: out.height, rgba: new Uint8Array(out.data.buffer, out.data.byteOffset, out.data.byteLength) };
            },
        };
    }

    if (probe.cli.ready)
    {
        const tmpBase = path.join(process.cwd(), 'tmp');
        const enc = probe.cli.avifenc;
        const dec = probe.cli.avifdec;

        return {
            kind: 'cli',
            info: { avifenc: enc, avifdec: dec },
            async encode(rgba, width, height, encodeOptions = {})
            {
                fs.mkdirSync(tmpBase, { recursive: true });
                const tmpPng = path.join(tmpBase, `avif-interop-in-${process.pid}.png`);
                const tmpAvif = path.join(tmpBase, `avif-interop-out-${process.pid}.avif`);

                fs.writeFileSync(tmpPng, encodePng(rgba, width, height));
                const args = ['-q', String(encodeOptions.quality ?? 62), '-s', String(encodeOptions.speed ?? 6), '-y', '444', '--cicp', '1/13/1', '-j', '2', tmpPng, tmpAvif];
                const r = spawnSync(enc, args, { encoding: 'utf8' });

                if (r.status !== 0) throw new Error(`avifenc 失败：${r.stderr || r.error?.message || r.status}`);
                const out = fs.readFileSync(tmpAvif);

                fs.rmSync(tmpPng, { force: true });
                fs.rmSync(tmpAvif, { force: true });

                return out;
            },
            async decode(bytes)
            {
                fs.mkdirSync(tmpBase, { recursive: true });
                const tmpAvif = path.join(tmpBase, `avif-interop-dec-${process.pid}.avif`);
                const tmpPng = path.join(tmpBase, `avif-interop-dec-${process.pid}.png`);

                fs.writeFileSync(tmpAvif, bytes);
                const r = spawnSync(dec, [tmpAvif, tmpPng], { encoding: 'utf8' });

                if (r.status !== 0) throw new Error(`avifdec 失败：${r.stderr || r.error?.message || r.status}`);
                const png = decodePng(fs.readFileSync(tmpPng));

                fs.rmSync(tmpAvif, { force: true });
                fs.rmSync(tmpPng, { force: true });

                return { width: png.width, height: png.height, rgba: png.rgba };
            },
        };
    }

    return null;
}

// ---------------------------------------------------------------------------
// 画质指标（PSNR / 法线角）
// ---------------------------------------------------------------------------

function mseChannels(a, b, channels)
{
    let sum = 0;
    let n = 0;

    for (let i = 0; i < a.length; i += 4)
    {
        for (let c = 0; c < channels; c++)
        {
            const d = a[i + c] - b[i + c];

            sum += d * d;
            n++;
        }
    }

    return n > 0 ? sum / n : 0;
}

function normalAngleStats(orig, dec, compareAll = false)
{
    let sum = 0;
    let max = 0;
    let count = 0;

    for (let i = 0; i < orig.length; i += 4)
    {
        const ox = (orig[i] / 255) * 2 - 1;
        const oy = (orig[i + 1] / 255) * 2 - 1;
        const oz = Math.sqrt(Math.max(0, 1 - ox * ox - oy * oy));
        const dx = (dec[i] / 255) * 2 - 1;
        const dy = (dec[i + 1] / 255) * 2 - 1;
        const dz = Math.sqrt(Math.max(0, 1 - dx * dx - dy * dy));
        const dot = Math.min(1, Math.max(-1, ox * dx + oy * dy + oz * dz));
        const deg = Math.acos(dot) * 180 / Math.PI;

        sum += deg;
        if (deg > max) max = deg;
        count++;
    }
    void compareAll;

    return {
        meanDeg: count ? sum / count : 0,
        maxDeg: max,
    };
}

/**
 * 比较原图与编码解码后的 RGBA8（PSNR/法线角）。
 * @param {Uint8Array} original
 * @param {Uint8Array} decoded
 * @param {number} semantic
 * @param {{ cbNull?: boolean, normalReconstruct?: boolean }} [options]
 */
export function computeAvifMetrics(original, decoded, semantic, options = {})
{
    if (original.byteLength !== decoded.byteLength) throw new Error('AVIF 指标比较尺寸不一致');
    if (semantic === VTC1_SEM_NORMAL)
    {
        const psnrDb = psnrFromMse(mseChannels(original, decoded, 2));
        const angle = normalAngleStats(original, decoded);

        return { psnrDb, normalAngMeanDeg: angle.meanDeg, normalAngMaxDeg: angle.maxDeg, comparedChannels: 2 };
    }
    const channels = options.cbNull ? 2 : 3;
    const psnrDb = psnrFromMse(mseChannels(original, decoded, channels));

    return { psnrDb, normalAngMeanDeg: null, normalAngMaxDeg: null, comparedChannels: channels };
}

function psnrFromMse(mse)
{
    return mse < 1e-12 ? 99 : 10 * Math.log10((255 * 255) / mse);
}

// ---------------------------------------------------------------------------
// VTC1 ↔ PNG / AVIF 互转
// ---------------------------------------------------------------------------

/** VTC1 → RGBA8 + 元数据。 */
export function vtc1ToRgba(bytes)
{
    const dec = decodeVtc1(bytes);

    return {
        rgba: dec.rgba,
        width: dec.width,
        height: dec.height,
        semantic: dec.semantic,
        encoding: dec.encoding,
        colorSpace: dec.colorSpace,
    };
}

/**
 * 将 RGBA8 编码为 VTC1（可选择 encoding/semantic/colorSpace）。
 */
export function rgbaToVtc1(rgba, width, height, options = {})
{
    return encodeVtc1(rgba, width, height, {
        encoding: options.encoding ?? VTC1_ENC_RAW_RGBA8,
        semantic: options.semantic ?? VTC1_SEM_BASE_COLOR,
        colorSpace: options.colorSpace ?? VTC1_COLOR_SRGB,
    });
}

/**
 * VTC1 → AVIF 编码（可选 Cb-null），返回 AVIF 字节与元数据。
 */
export async function vtc1ToAvif(toolchain, bytes, options = {})
{
    if (!toolchain) throw new Error('VTC1→AVIF 需要可用 AVIF 编码工具链（--jsquash 或系统 avifenc/avifdec）');
    const src = vtc1ToRgba(bytes);
    const defaults = avifDefaultsForSemantic(src.semantic, options);
    const pixels = defaults.cbNull ? applyCbNull(src.rgba) : src.rgba;
    const t0 = performance.now();
    const encoded = await toolchain.encode(pixels, src.width, src.height, { quality: defaults.quality, speed: defaults.speed, subsample: defaults.subsample });
    const encodeMs = performance.now() - t0;

    return {
        avif: encoded,
        width: src.width,
        height: src.height,
        semantic: src.semantic,
        options: defaults,
        encodeMs,
    };
}

/**
 * AVIF → VTC1：解码 AVIF 为 RGBA8 后按指定 encoding/semantic 编码 VTC1。
 */
export async function avifToVtc1(toolchain, avifBytes, options = {})
{
    if (!toolchain) throw new Error('AVIF→VTC1 需要可用 AVIF 解码工具链（--jsquash 或系统 avifenc/avifdec）');
    const t0 = performance.now();
    const decoded = await toolchain.decode(avifBytes);
    const decodeMs = performance.now() - t0;
    const enc = rgbaToVtc1(decoded.rgba, decoded.width, decoded.height, options);

    return {
        vtc1: Buffer.from(enc.buffer),
        width: decoded.width,
        height: decoded.height,
        rgba: decoded.rgba,
        decodeMs,
        encodeMs: enc.stats.encodeMs ?? null,
        stats: enc.stats,
    };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv)
{
    const args = {};

    for (let i = 2; i < argv.length; i++)
    {
        const a = argv[i];

        if (!a.startsWith('--')) throw new Error(`Unexpected positional argument: ${a}`);
        const key = a.slice(2).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());

        if (['probe', 'help', 'cbNull'].includes(key))
        {
            args[key] = true;
            continue;
        }
        const val = argv[++i];

        if (val === undefined) throw new Error(`Missing value for ${a}`);
        args[key] = val;
    }

    return args;
}

function buildToolchainOptions(args)
{
    return { jsquashDir: args.jsquash, avifenc: args.avifenc, avifdec: args.avifdec };
}

const USAGE = `Usage: node tools/vgm-offline/avif-interop.mjs <mode> [options]
  --probe
  --vtc1-to-png <in.vtc1> --out <out.png>
  --png-to-vtc1 <in.png> --out <out.vtc1> [--encoding 0..3] [--semantic 0..4] [--color-space 0..1]
  --vtc1-to-avif <in.vtc1> --out <out.avif> [--quality N] [--speed N] [--cb-null] [--jsquash <dir>] [--avifenc <exe>] [--avifdec <exe>]
  --avif-to-vtc1 <in.avif> --out <out.vtc1> [--encoding 0..3] [--semantic 0..4] [--color-space 0..1] [--jsquash <dir>]
  --pack-wtx1 <spec.json> --out <out.wtx1>
  --unpack-wtx1 <in.wtx1> --out <dir>
  --verify-wtx1 <in.wtx1>`;

async function main()
{
    const args = parseArgs(process.argv);

    if (args.help || process.argv.length <= 2)
    {
        console.log(USAGE);

        return;
    }
    if (args.probe)
    {
        console.log(JSON.stringify(probeAvifToolchain(buildToolchainOptions(args)), null, 2));

        return;
    }
    if (args.vtc1ToPng)
    {
        if (!args.out) throw new Error('--vtc1-to-png 需要 --out');
        const src = vtc1ToRgba(fs.readFileSync(path.resolve(args.vtc1ToPng)));

        fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
        fs.writeFileSync(path.resolve(args.out), encodePng(src.rgba, src.width, src.height));
        console.log(JSON.stringify({ mode: 'vtc1-to-png', out: path.resolve(args.out), width: src.width, height: src.height, semantic: src.semantic, encoding: src.encoding }));

        return;
    }
    if (args.pngToVtc1)
    {
        if (!args.out) throw new Error('--png-to-vtc1 需要 --out');
        const png = decodePng(fs.readFileSync(path.resolve(args.pngToVtc1)));
        const enc = rgbaToVtc1(png.rgba, png.width, png.height, {
            encoding: Number(args.encoding ?? VTC1_ENC_BC1_RGB),
            semantic: Number(args.semantic ?? VTC1_SEM_BASE_COLOR),
            colorSpace: Number(args.colorSpace ?? VTC1_COLOR_SRGB),
        });

        fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
        fs.writeFileSync(path.resolve(args.out), enc.buffer);
        console.log(JSON.stringify({ mode: 'png-to-vtc1', out: path.resolve(args.out), width: png.width, height: png.height, bytes: enc.stats.totalBytes, sha256: enc.stats.sha256 }));

        return;
    }
    if (args.vtc1ToAvif)
    {
        if (!args.out) throw new Error('--vtc1-to-avif 需要 --out');
        const tc = await loadAvifToolchain(buildToolchainOptions(args));

        if (!tc) throw new Error(probeAvifToolchain(buildToolchainOptions(args)).note);
        const res = await vtc1ToAvif(tc, new Uint8Array(fs.readFileSync(path.resolve(args.vtc1ToAvif))), {
            quality: args.quality !== undefined ? Number(args.quality) : undefined,
            speed: args.speed !== undefined ? Number(args.speed) : undefined,
            cbNull: args.cbNull ? true : undefined,
        });

        fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
        fs.writeFileSync(path.resolve(args.out), res.avif);
        console.log(JSON.stringify({ mode: 'vtc1-to-avif', out: path.resolve(args.out), bytes: res.avif.length, width: res.width, height: res.height, options: res.options, encodeMs: res.encodeMs, toolchain: tc.info }));

        return;
    }
    if (args.avifToVtc1)
    {
        if (!args.out) throw new Error('--avif-to-vtc1 需要 --out');
        const tc = await loadAvifToolchain(buildToolchainOptions(args));

        if (!tc) throw new Error(probeAvifToolchain(buildToolchainOptions(args)).note);
        const res = await avifToVtc1(tc, new Uint8Array(fs.readFileSync(path.resolve(args.avifToVtc1))), {
            encoding: Number(args.encoding ?? VTC1_ENC_BC1_RGB),
            semantic: Number(args.semantic ?? VTC1_SEM_BASE_COLOR),
            colorSpace: Number(args.colorSpace ?? VTC1_COLOR_SRGB),
        });

        fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
        fs.writeFileSync(path.resolve(args.out), res.vtc1);
        console.log(JSON.stringify({ mode: 'avif-to-vtc1', out: path.resolve(args.out), bytes: res.stats.totalBytes, width: res.width, height: res.height, decodeMs: res.decodeMs, toolchain: tc.info }));

        return;
    }
    if (args.packWtx1)
    {
        if (!args.out) throw new Error('--pack-wtx1 需要 --out');
        const specPath = path.resolve(args.packWtx1);
        const spec = JSON.parse(fs.readFileSync(specPath, 'utf8').replace(/^\uFEFF/, ''));
        const dir = path.dirname(specPath);
        const entries = (spec.entries || []).map((e) => ({
            url: e.url,
            mime: e.mime,
            bytes: fs.readFileSync(path.resolve(dir, e.file)),
        }));
        const bundle = buildWtx1Bundle(entries);

        fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
        fs.writeFileSync(path.resolve(args.out), bundle.buffer);
        console.log(JSON.stringify({ mode: 'pack-wtx1', out: path.resolve(args.out), ...bundle.stats }));

        return;
    }
    if (args.unpackWtx1)
    {
        if (!args.out) throw new Error('--unpack-wtx1 需要 --out');
        const parsed = parseWtx1Bundle(fs.readFileSync(path.resolve(args.unpackWtx1)));
        const outDir = path.resolve(args.out);

        fs.mkdirSync(outDir, { recursive: true });
        const files = [];

        for (const e of parsed.entries)
        {
            const safe = path.basename(e.url);

            fs.writeFileSync(path.join(outDir, safe), e.bytes);
            files.push({ url: e.url, file: safe, mime: e.mime, bytes: e.length, crc32: e.crc32 });
        }
        console.log(JSON.stringify({ mode: 'unpack-wtx1', entryCount: parsed.entryCount, outDir, files }));

        return;
    }
    if (args.verifyWtx1)
    {
        const res = verifyWtx1Structure(fs.readFileSync(path.resolve(args.verifyWtx1)));

        console.log(JSON.stringify({ mode: 'verify-wtx1', ...res }));
        if (!res.ok) process.exitCode = 1;

        return;
    }
    console.error(USAGE);
    process.exitCode = 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')))
{
    main().catch((err) =>
    {
        console.error(err?.stack || err);
        process.exit(1);
    });
}

export { VTC1_ENC_BC1_RGB, VTC1_ENC_BC4X3_RGB, VTC1_ENC_BC5_RG, VTC1_ENC_RAW_RGBA8, VTC1_SEM_BASE_COLOR, VTC1_SEM_EMISSIVE, VTC1_SEM_NORMAL, VTC1_SEM_ORM, VTC1_COLOR_SRGB, VTC1_COLOR_LINEAR, computeTextureMetrics };
