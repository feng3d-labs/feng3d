#!/usr/bin/env node
/**
 * 真实照片级 PBR 贴图离线基准（M2 #1061 核心冲刺 A；feng3d 原创 MIT）。
 *
 * 输入：本地准备好的真实素材目录（默认 `tmp/real-assets/src/`），包含 Khronos glTF Sample Assets
 * `Models/DamagedHelmet/glTF`（CC-BY-4.0，来源 https://github.com/KhronosGroup/glTF-Sample-Assets）的
 * `Default_albedo.jpg` / `Default_normal.jpg` / `Default_metalRoughness.jpg` / `Default_AO.jpg` / `Default_emissive.jpg`。
 * 输出：`<out>/<1k|2k>/{png,avif,vtc1}/{baseColor,normal,orm,emissive}.*` + `metrics.json`
 * （体积/PSNR/法线角/编解码耗时/确定性 sha256；VTC1 为 BC1/BC5/BC4x3，AVIF 4:4:4 质量 62/66/58/62，对齐 VM
 * `compress-textures.py` 语义；不写入仓库大资产，不入库）。
 *
 * 依赖（可选外部工具链，不写入仓库 package.json）：
 *   - `sharp`：读取 JPG 并缩放到 1K/2K、输出 PNG（`--modules <dir>` 指向已安装目录，如 `tmp/aviftools`）
 *   - `@jsquash/avif@2.1.1`（libavif 1.0.1 WASM，Apache-2.0）：AVIF 编解码（`<modules>/node_modules/@jsquash/avif`）
 *
 * 用法：
 *   node tools/vgm-offline/build-real-pbr-bench.mjs --src tmp/real-assets/src --modules tmp/aviftools \
 *     --out tmp/real-assets/out --copy-to packages/feng3d/examples/resources/virtual-mesh/real
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import {
    loadAvifToolchain,
    rgbaToVtc1,
    vtc1ToRgba,
    computeAvifMetrics,
    avifDefaultsForSemantic,
    applyCbNull,
} from './avif-interop.mjs';
import {
    VTC1_ENC_BC1_RGB,
    VTC1_ENC_BC5_RG,
    VTC1_ENC_BC4X3_RGB,
    VTC1_SEM_BASE_COLOR,
    VTC1_SEM_NORMAL,
    VTC1_SEM_ORM,
    VTC1_SEM_EMISSIVE,
    VTC1_COLOR_SRGB,
    VTC1_COLOR_LINEAR,
} from './vtc1.mjs';

function parseArgs(argv)
{
    const out = {};

    for (let i = 0; i < argv.length; i++)
    {
        const key = argv[i];

        if (!key.startsWith('--')) continue;
        const name = key.slice(2);
        const next = argv[i + 1];

        if (!next || next.startsWith('--')) out[name] = true;
        else { out[name] = next; i++; }
    }

    return out;
}

const args = parseArgs(process.argv.slice(2));
const srcDir = path.resolve(String(args.src || 'tmp/real-assets/src'));
const outDir = path.resolve(String(args.out || 'tmp/real-assets/out'));
const modulesDir = path.resolve(String(args.modules || 'tmp/aviftools'));
const copyTo = args['copy-to'] ? path.resolve(String(args['copy-to'])) : null;
const require = createRequire(path.join(modulesDir, 'package.json'));
const sharp = require('sharp');
const jsquashDir = path.join(modulesDir, 'node_modules/@jsquash/avif');
const toolchain = await loadAvifToolchain({ jsquashDir });

if (!toolchain) throw new Error('AVIF 工具链不可用（需要 @jsquash/avif 或 avifenc/avifdec）');

async function loadRGBA(file, size)
{
    let img = sharp(file);

    if (size) img = img.resize(size, size, { fit: 'fill', kernel: 'lanczos3' });
    const { data, info } = await img.ensureAlpha().raw().toBuffer({ resolveWithObject: true });

    if (info.width !== size || info.height !== size) throw new Error(`${path.basename(file)} 尺寸 ${info.width}x${info.height} != ${size}`);
    if (info.channels !== 4) throw new Error(`${path.basename(file)} 通道 ${info.channels} != 4`);

    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

function composeOrm(ao, metalRoughness)
{
    const out = new Uint8Array(ao.length);

    for (let i = 0; i < out.length; i += 4)
    {
        out[i] = ao[i];
        out[i + 1] = metalRoughness[i + 1];
        out[i + 2] = metalRoughness[i + 2];
        out[i + 3] = 255;
    }

    return out;
}

const CHANNELS = [
    { name: 'baseColor', encoding: VTC1_ENC_BC1_RGB, semantic: VTC1_SEM_BASE_COLOR, colorSpace: VTC1_COLOR_SRGB },
    { name: 'normal', encoding: VTC1_ENC_BC5_RG, semantic: VTC1_SEM_NORMAL, colorSpace: VTC1_COLOR_LINEAR },
    { name: 'orm', encoding: VTC1_ENC_BC4X3_RGB, semantic: VTC1_SEM_ORM, colorSpace: VTC1_COLOR_LINEAR },
    { name: 'emissive', encoding: VTC1_ENC_BC1_RGB, semantic: VTC1_SEM_EMISSIVE, colorSpace: VTC1_COLOR_SRGB },
];
const SRC_FILES = ['Default_albedo.jpg', 'Default_normal.jpg', 'Default_metalRoughness.jpg', 'Default_AO.jpg', 'Default_emissive.jpg'];
const metrics = {
    source: {
        name: 'DamagedHelmet',
        license: 'CC-BY-4.0',
        url: 'https://github.com/KhronosGroup/glTF-Sample-Assets/tree/main/Models/DamagedHelmet',
        files: SRC_FILES.map((name) => ({ name, bytes: fs.statSync(path.join(srcDir, name)).size })),
    },
    avifToolchain: {
        module: toolchain.info.module,
        libavif: toolchain.info.libavif,
        note: 'AVIF 4:4:4（BT.709）质量 baseColor 62 / normal 66 / orm 58 / emissive 62；speed 6；normal 语义 BT.709 Cb-null 2 通道（着色器按 XY 重建 Z）；仅离线评估，不写入仓库依赖',
    },
    resolutions: {},
};

for (const [label, size] of [['2k', 2048], ['1k', 1024]])
{
    const res = metrics.resolutions[label] = { width: size, height: size, channels: {}, totals: {} };
    const sources = {};

    for (const file of SRC_FILES) sources[file] = await loadRGBA(path.join(srcDir, file), size);
    const pixels = {
        baseColor: sources['Default_albedo.jpg'],
        normal: sources['Default_normal.jpg'],
        orm: composeOrm(sources['Default_AO.jpg'], sources['Default_metalRoughness.jpg']),
        emissive: sources['Default_emissive.jpg'],
    };
    const totals = { pngBytes: 0, avifBytes: 0, vtc1Bytes: 0 };
    const dirs = {
        png: path.join(outDir, label, 'png'),
        avif: path.join(outDir, label, 'avif'),
        vtc1: path.join(outDir, label, 'vtc1'),
    };

    for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
    for (const ch of CHANNELS)
    {
        const rgba = pixels[ch.name];
        // PNG（无损参考）
        const pngBuf = await sharp(Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength), { raw: { width: size, height: size, channels: 4 } })
            .png({ compressionLevel: 9, adaptiveFiltering: false }).toBuffer();

        fs.writeFileSync(path.join(dirs.png, `${ch.name}.png`), pngBuf);
        // VTC1
        const tVtc = performance.now();
        const vtc = rgbaToVtc1(rgba, size, size, { encoding: ch.encoding, semantic: ch.semantic, colorSpace: ch.colorSpace });
        const vtcEncodeMs = performance.now() - tVtc;
        const vtcBuf = vtc.buffer;

        fs.writeFileSync(path.join(dirs.vtc1, `${ch.name}.vtc1`), vtcBuf);
        const tVtcDec = performance.now();
        const vtcDec = vtc1ToRgba(new Uint8Array(vtcBuf));
        const vtcDecodeMs = performance.now() - tVtcDec;
        const vtcMetrics = computeAvifMetrics(rgba, vtcDec.rgba, ch.semantic);
        // AVIF（4:4:4，质量按语义对齐 VM compress-textures.py；normal 语义 BT.709 Cb-null 2 通道：B=round((Kr*R+Kg*G)/(1-Kb))）
        const defaults = avifDefaultsForSemantic(ch.semantic, { speed: 6 });
        const avifPixels = defaults.cbNull ? applyCbNull(rgba) : rgba;
        const tAvif = performance.now();
        const avifBuf = await toolchain.encode(avifPixels, size, size, { quality: defaults.quality, speed: defaults.speed, subsample: 3 });
        const avifEncodeMs = performance.now() - tAvif;

        fs.writeFileSync(path.join(dirs.avif, `${ch.name}.avif`), avifBuf);
        const tAvifDec = performance.now();
        const avifDec = await toolchain.decode(new Uint8Array(avifBuf));
        const avifDecodeMs = performance.now() - tAvifDec;
        const avifMetrics = computeAvifMetrics(rgba, avifDec.rgba, ch.semantic, { cbNull: defaults.cbNull });

        res.channels[ch.name] = {
            pngBytes: pngBuf.length,
            avifBytes: avifBuf.length,
            avifEncodeMs: +avifEncodeMs.toFixed(2),
            avifDecodeMs: +avifDecodeMs.toFixed(2),
            avifPsnrDb: avifMetrics.psnrDb == null ? null : +avifMetrics.psnrDb.toFixed(2),
            avifCbNull: defaults.cbNull,
            avifNormalMeanDeg: avifMetrics.normalAngMeanDeg == null ? null : +avifMetrics.normalAngMeanDeg.toFixed(2),
            avifQuality: defaults.quality,
            vtc1Bytes: vtcBuf.length,
            vtc1EncodeMs: +vtcEncodeMs.toFixed(2),
            vtc1DecodeMs: +vtcDecodeMs.toFixed(2),
            vtc1PsnrDb: vtcMetrics.psnrDb == null ? null : +vtcMetrics.psnrDb.toFixed(2),
            vtc1NormalMeanDeg: vtcMetrics.normalAngMeanDeg == null ? null : +vtcMetrics.normalAngMeanDeg.toFixed(2),
            rgbaBytes: size * size * 4,
            sha256: {
                png: crypto.createHash('sha256').update(pngBuf).digest('hex'),
                avif: crypto.createHash('sha256').update(avifBuf).digest('hex'),
                vtc1: crypto.createHash('sha256').update(vtcBuf).digest('hex'),
            },
        };
        totals.pngBytes += pngBuf.length;
        totals.avifBytes += avifBuf.length;
        totals.vtc1Bytes += vtcBuf.length;
        if (copyTo)
        {
            for (const [fmt, dir] of Object.entries(dirs))
            {
                const target = path.join(copyTo, label, fmt);
                const name = `${ch.name}.${fmt}`;

                fs.mkdirSync(target, { recursive: true });
                fs.copyFileSync(path.join(dir, name), path.join(target, name));
            }
        }
    }
    res.totals = {
        rgbaBytes: size * size * 4 * 4,
        ...totals,
        avifVsPngRatio: +(totals.avifBytes / totals.pngBytes).toFixed(4),
        vtc1VsPngRatio: +(totals.vtc1Bytes / totals.pngBytes).toFixed(4),
        avifVsVtc1Ratio: +(totals.avifBytes / totals.vtc1Bytes).toFixed(4),
    };
}

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'metrics.json'), JSON.stringify(metrics, null, 2));
console.log(JSON.stringify({ resolutions: Object.fromEntries(Object.entries(metrics.resolutions).map(([k, v]) => [k, v.totals])) }));
