#!/usr/bin/env node
/**
 * 离线 PBR 贴图压缩打包 CLI（feng3d 原创，MIT）。
 *
 * 生成小型确定性程序化 PBR 贴图集（无外部素材/无大资产入库），逐通道编码为 VTC1：
 *   - baseColor（sRGB，BC1_RGB）
 *   - normal（线性，BC5_RG，XY 存储 + 解码重建 Z）
 *   - orm（线性，BC4x3_RGB：R=AO / G=roughness / B=metallic）
 *   - emissive（sRGB，BC1_RGB）
 *
 * Usage:
 *   node tools/vgm-offline/pack-textures.mjs --out <dir> [--prefix pbr] [--size 128]
 *        [--verify] [--manifest <path>] [--stats <path>] [--mip-cache]
 */
import fs from 'node:fs';
import path from 'node:path';
import { generatePbrSet } from './pbr-procedural.mjs';
import {
    VTC1_COLOR_LINEAR,
    VTC1_COLOR_SRGB,
    VTC1_ENC_BC1_RGB,
    VTC1_ENC_BC4X3_RGB,
    VTC1_ENC_BC5_RG,
    VTC1_SEM_BASE_COLOR,
    VTC1_SEM_EMISSIVE,
    VTC1_SEM_NORMAL,
    VTC1_SEM_ORM,
    computeTextureMetrics,
    decodeVtc1,
    encodeVtc1,
    verifyVtc1Structure,
    vtc1Crc32,
} from './vtc1.mjs';
import { buildVtc1MipCacheOffline } from './vtc1-mip-cache.mjs';

function parseArgs(argv)
{
    const args = {};

    for (let i = 2; i < argv.length; i++)
    {
        const a = argv[i];

        if (a === '--verify')
        {
            args.verify = true;
            continue;
        }
        if (a === '--mip-cache')
        {
            args.mipCache = true;
            continue;
        }
        if (!a.startsWith('--')) throw new Error(`Unexpected positional argument: ${a}`);
        const key = a.slice(2).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        const val = argv[++i];

        if (val === undefined) throw new Error(`Missing value for ${a}`);
        args[key] = val;
    }

    return args;
}

async function main()
{
    const args = parseArgs(process.argv);
    const outDir = path.resolve(args.out || 'tools/vgm-offline/out/pbr');
    const prefix = args.prefix || 'pbr';
    const size = args.size ? Number(args.size) : 128;

    if (!Number.isInteger(size) || size < 8 || size > 2048) throw new Error(`非法 --size：${size}（8..2048）`);
    const tGen = performance.now();
    const maps = generatePbrSet(size);
    const genMs = performance.now() - tGen;
    const defs = [
        { name: 'baseColor', semantic: VTC1_SEM_BASE_COLOR, encoding: VTC1_ENC_BC1_RGB, colorSpace: VTC1_COLOR_SRGB, pixels: maps.baseColor },
        { name: 'normal', semantic: VTC1_SEM_NORMAL, encoding: VTC1_ENC_BC5_RG, colorSpace: VTC1_COLOR_LINEAR, pixels: maps.normal },
        { name: 'orm', semantic: VTC1_SEM_ORM, encoding: VTC1_ENC_BC4X3_RGB, colorSpace: VTC1_COLOR_LINEAR, pixels: maps.orm },
        { name: 'emissive', semantic: VTC1_SEM_EMISSIVE, encoding: VTC1_ENC_BC1_RGB, colorSpace: VTC1_COLOR_SRGB, pixels: maps.emissive },
    ];
    fs.mkdirSync(outDir, { recursive: true });
    const results = [];
    let totalRaw = 0;
    let totalStored = 0;

    for (const def of defs)
    {
        const tEnc = performance.now();
        const { buffer, stats } = encodeVtc1(def.pixels, size, size, {
            encoding: def.encoding,
            semantic: def.semantic,
            colorSpace: def.colorSpace,
        });
        const encodeMs = performance.now() - tEnc;

        if (args.verify && !verifyVtc1Structure(buffer).ok) throw new Error(`VTC1 校验失败：${def.name}`);
        const tDec = performance.now();
        const decoded = decodeVtc1(buffer);
        const decodeMs = performance.now() - tDec;
        const metrics = computeTextureMetrics(def.pixels, decoded.rgba, def.semantic);
        const file = `${prefix}_${def.name}.vtc1`;
        const filePath = path.join(outDir, file);

        fs.writeFileSync(filePath, buffer);
        // 核心冲刺 E2：可选生成 VTCM mip 缓存 sidecar（`<file>.mip`；运行时 ?mip=pregen 直接校验上传）
        if (args.mipCache === true)
        {
            const cached = buildVtc1MipCacheOffline(buffer);

            fs.writeFileSync(`${filePath}.mip`, cached.bytes);
        }
        totalRaw += stats.rawBytes;
        totalStored += stats.totalBytes;
        results.push({
            id: `${prefix}_${def.name}`,
            name: def.name,
            file,
            semantic: def.semantic,
            encoding: def.encoding,
            colorSpace: def.colorSpace,
            width: size,
            height: size,
            rawBytes: stats.rawBytes,
            payloadBytes: stats.payloadBytes,
            storedBytes: stats.totalBytes,
            ratioPct: Math.round(stats.ratio * 10000) / 100,
            compressionRatio: Math.round((stats.rawBytes / stats.totalBytes) * 100) / 100,
            sha256: stats.sha256,
            crc32: vtc1Crc32(buffer) >>> 0,
            psnrDb: metrics.psnrDb,
            normalAngMeanDeg: metrics.normalAngMeanDeg ?? null,
            normalAngMaxDeg: metrics.normalAngMaxDeg ?? null,
            timingsMs: {
                encode: Math.round(encodeMs * 100) / 100,
                decode: Math.round(decodeMs * 100) / 100,
            },
        });
        console.log(`[pack-textures] ${file}: ${size}x${size} ${def.name} enc=${def.encoding} ${stats.rawBytes} B -> ${stats.totalBytes} B (${(stats.ratio * 100).toFixed(1)}%, ${(stats.rawBytes / stats.totalBytes).toFixed(2)}x) PSNR=${metrics.psnrDb}${metrics.normalAngMeanDeg !== undefined ? ` ang=${metrics.normalAngMeanDeg}°` : ''}`);
    }

    const manifest = {
        format: 'f3d-vtc1-texture-set/1',
        preset: 'pbr-demo',
        prefix,
        size,
        totalRawBytes: totalRaw,
        totalStoredBytes: totalStored,
        totalRatioPct: Math.round((totalStored / totalRaw) * 10000) / 100,
        totalCompressionRatio: Math.round((totalRaw / totalStored) * 100) / 100,
        generatorMs: Math.round(genMs * 100) / 100,
        textures: results,
    };
    const manifestPath = args.manifest ? path.resolve(args.manifest) : path.join(outDir, `${prefix}.manifest.json`);

    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    if (args.stats)
    {
        fs.mkdirSync(path.dirname(path.resolve(args.stats)), { recursive: true });
        fs.writeFileSync(path.resolve(args.stats), JSON.stringify({
            ...manifest,
            env: { node: process.version, platform: process.platform, arch: process.arch },
        }, null, 2) + '\n');
    }
    console.log(`[pack-textures] total ${totalRaw} B -> ${totalStored} B (${manifest.totalRatioPct}%, ${manifest.totalCompressionRatio}x), manifest=${manifestPath}`);
}

main().catch((err) =>
{
    console.error(err);
    process.exit(1);
});
