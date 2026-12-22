#!/usr/bin/env node
/**
 * 离线 VWP1 世界包打包 CLI（feng3d 原创，MIT）。
 *
 * Usage:
 *   node tools/vgm-offline/pack-vwp1.mjs --spec <world.spec.json> --out <world.vwp1>
 *        [--verify] [--embed-mip-cache] [--avif-direct] [--metalness <0..1>] [--manifest <path>] [--stats <path>]
 *   --metalness：ORM Cb-null（BC5_RG 两通道）材质的默认 scalar metalness（0..1；spec 材质显式
 *   metallicFactor 优先；不适用于 RGB ORM，RGB 默认仍为 1）。
 *
 * spec JSON（路径相对 spec 文件所在目录）：
 * {
 *   "worldId": "feng3d_demo_world", "title": "...", "description": "...",
 *   "assets": [{ "id": "cube", "vgm": "cube.vgm" } | { "id": "x", "vgc": "x.vgc" }],
 *   "textures": [{ "id": "pbr_baseColor", "vtc1": "pbr_baseColor.vtc1" }],
 *   "materials": [{ "id": "stone", "baseColorTexture": "pbr_baseColor", ... }],
 *   "instances": [{ "name": "...", "asset": "cube", "material": "stone", "translation": [0,0,0], ... }]
 * }
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeVgc1, verifyVgc1Structure } from './vgc-codec.mjs';
import { buildVwp1, verifyVwp1Structure } from './vwp1-codec.mjs';
import { buildVtc1MipCacheOffline, verifyVtc1MipCacheOffline } from './vtc1-mip-cache.mjs';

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
        if (a === '--embed-mip-cache')
        {
            args.embedMipCache = true;
            continue;
        }
        if (a === '--avif-direct')
        {
            args.avifDirect = true;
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

const USAGE = 'Usage: node tools/vgm-offline/pack-vwp1.mjs --spec <world.spec.json> --out <world.vwp1> [--verify] [--embed-mip-cache] [--avif-direct] [--metalness <0..1>] [--manifest <path>] [--stats <path>]';

function parseMetalnessOption(value)
{
    const num = Number(value);

    if (!Number.isFinite(num) || num < 0 || num > 1) throw new Error(`--metalness 必须是 0..1 的有限数：${value}`);

    return num;
}

function readU32le(bytes, off)
{
    return (bytes[off] | (bytes[off + 1] << 8) | (bytes[off + 2] << 16) | (bytes[off + 3] << 24)) >>> 0;
}

async function main()
{
    const t0 = performance.now();
    const args = parseArgs(process.argv);

    if (!args.spec || !args.out)
    {
        console.error(USAGE);
        process.exit(2);
    }
    const specPath = path.resolve(args.spec);
    const specDir = path.dirname(specPath);
    const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
    const outPath = path.resolve(args.out);
    const defaultMetalness = args.metalness !== undefined ? parseMetalnessOption(args.metalness) : undefined;
    const assets = [];
    const assetStats = [];
    const pagesPerSlice = spec.pagesPerSlice ?? 4;

    for (const a of spec.assets || [])
    {
        let bytes;
        let source;

        if (a.vgc)
        {
            const p = path.resolve(specDir, a.vgc);

            bytes = fs.readFileSync(p);
            const vr = verifyVgc1Structure(bytes);

            if (!vr.ok) throw new Error(`资产 ${a.id} VGC1 校验失败：${vr.errors.slice(0, 3).join('; ')}`);
            source = { kind: 'vgc', file: path.basename(p), bytes: bytes.length };
        }
        else if (a.vgm)
        {
            const p = path.resolve(specDir, a.vgm);
            const vgm = fs.readFileSync(p);
            const enc = encodeVgc1(vgm, { pagesPerSlice: a.pagesPerSlice ?? pagesPerSlice });

            bytes = enc.buffer;
            source = { kind: 'vgm', file: path.basename(p), bytes: vgm.length, sha256: enc.stats.input.sha256 };
            assetStats.push({ id: a.id, vgcBytes: bytes.length, metadataCodec: enc.stats.output.metadataCodec, timingsMs: enc.stats.timingsMs });
        }
        else
        {
            throw new Error(`资产 ${a.id} 需指定 vgm 或 vgc 路径`);
        }
        assets.push({ id: a.id, bytes, source });
    }
    const embedMipCacheDefault = args.embedMipCache === true || spec.embedMipCache === true;
    const textures = (spec.textures || []).map((t) =>
    {
        // #1060 Phase F-B：VWP1 AVIF 直存（format:'avif' 或 avif/file 路径；与 mipCache 互斥）
        if (t.format === 'avif' || t.avif || (args.avifDirect === true && !t.vtc1))
        {
            const src = t.avif || t.file;

            if (!src) throw new Error(`AVIF 贴图 ${t.id} 需指定 avif/file 路径`);
            if (t.mipCache !== undefined || t.mipCachePath || t.embedMipCache === true)
            {
                throw new Error(`贴图 ${t.id}：AVIF 直存与 mipCache（VTCM）互斥`);
            }
            const p = path.resolve(specDir, src);
            const bytes = fs.readFileSync(p);

            return { id: t.id, bytes, format: 'avif', semantic: t.semantic, colorSpace: t.colorSpace };
        }
        if (!t.vtc1) throw new Error(`贴图 ${t.id} 需指定 vtc1 路径`);
        const p = path.resolve(specDir, t.vtc1);
        const bytes = fs.readFileSync(p);
        let mipCache = null;
        const cacheOpt = t.mipCache !== undefined ? t.mipCache : (t.embedMipCache !== undefined ? t.embedMipCache : embedMipCacheDefault);

        if (cacheOpt === true || cacheOpt === 'auto')
        {
            mipCache = buildVtc1MipCacheOffline(bytes).bytes;
        }
        else if (typeof cacheOpt === 'string' && cacheOpt.length > 0)
        {
            const cp = path.resolve(specDir, cacheOpt);

            mipCache = fs.readFileSync(cp);
            verifyVtc1MipCacheOffline(mipCache, bytes);
        }
        else if (t.mipCachePath)
        {
            mipCache = fs.readFileSync(path.resolve(specDir, t.mipCachePath));
            verifyVtc1MipCacheOffline(mipCache, bytes);
        }

        return {
            id: t.id,
            bytes,
            ...(t.ormCbNull !== undefined ? { ormCbNull: t.ormCbNull } : {}),
            ...(mipCache ? { mipCache } : {}),
        };
    });
    // #212：--metalness 仅作为 ORM Cb-null（VTC1 BC5_RG + semantic=ORM）材质的缺省 scalar；
    // RGB ORM 材质保持缺省 metallicFactor=1（不写入 0..1 默认值）；每材质显式 metallicFactor 优先。
    const ormCbNullTextureIds = new Set(textures
        .filter((t) => t.bytes.length >= 18 && readU32le(t.bytes, 0) === 0x31435456
            && t.bytes[16] === 2 && t.bytes[17] === 2)
        .map((t) => t.id));
    const materials = (spec.materials || []).map((m) =>
    {
        if (m.metallicFactor === undefined && defaultMetalness !== undefined && m.ormTexture && ormCbNullTextureIds.has(m.ormTexture))
        {
            return { ...m, metallicFactor: defaultMetalness };
        }

        return { ...m };
    });
    const tPack = performance.now();
    const { buffer, manifest, stats } = buildVwp1({
        worldId: spec.worldId,
        title: spec.title,
        description: spec.description,
        pagesPerSlice,
        dedupeTextures: spec.dedupeTextures,
        assets,
        textures,
        materials,
        instances: spec.instances || [],
    });
    const packMs = performance.now() - tPack;

    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, buffer);

    if (args.verify)
    {
        const vr = verifyVwp1Structure(buffer, { decodeEmbedded: true });

        if (!vr.ok)
        {
            for (const e of vr.errors) console.error(`ERROR: ${e}`);
            throw new Error(`VWP1 校验失败（${vr.errors.length} 项）`);
        }
    }
    if (args.manifest)
    {
        fs.mkdirSync(path.dirname(path.resolve(args.manifest)), { recursive: true });
        fs.writeFileSync(path.resolve(args.manifest), JSON.stringify(manifest, null, 2) + '\n');
    }
    if (args.stats)
    {
        const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
        let gitHead = 'unknown';
        let workingTreeDirty = null;

        try
        {
            gitHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
            workingTreeDirty = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: repoRoot, encoding: 'utf8' }).trim().length > 0;
        }
        catch
        {
            // 无 git 环境：保持 unknown（不阻断打包）
        }
        fs.mkdirSync(path.dirname(path.resolve(args.stats)), { recursive: true });
        fs.writeFileSync(path.resolve(args.stats), JSON.stringify({
            ...stats,
            meta: {
                generator: 'tools/vgm-offline/pack-vwp1.mjs',
                generatedAt: new Date().toISOString(),
                command: `node tools/vgm-offline/pack-vwp1.mjs ${process.argv.slice(2).join(' ')}`,
                gitHead,
                workingTreeDirty,
            },
            timingsMs: { total: performance.now() - t0, pack: packMs },
            env: {
                // 仅保留必要运行时信息；不输出 CPU 型号/内存等本机硬件信息（公开证据脱敏）
                node: process.version,
                platform: process.platform,
                arch: process.arch,
            },
        }, null, 2) + '\n');
    }

    console.log(`[pack-vwp1] ${spec.worldId}: ${stats.bytes} B, assets=${stats.assets}, textures=${stats.textures}, materials=${stats.materials}, instances=${stats.instances}, sha256=${stats.sha256}`);
    console.log(`  breakdown: header=${stats.breakdown.header} manifest=${stats.breakdown.manifest} assetTable=${stats.breakdown.assetTable} textureTable=${stats.breakdown.textureTable} materialTable=${stats.breakdown.materialTable} instanceTable=${stats.breakdown.instanceTable} assets=${stats.breakdown.assetsBytes} textures=${stats.breakdown.texturesBytes} mipCaches=${stats.breakdown.mipCachesBytes ?? 0} padding=${stats.breakdown.alignmentPadding}`);
    if (stats.dedupe && stats.dedupe.savedBytes > 0) console.log(`  dedupe: logicalTextures=${stats.dedupe.logicalBytes} uniqueTextures=${stats.dedupe.storedBytes} saved=${stats.dedupe.savedBytes} B (${stats.dedupe.textureEntries} entries → ${stats.dedupe.uniqueTextures} blobs)`);
    console.log(`  pack: ${packMs.toFixed(2)} ms total wall=${(performance.now() - t0).toFixed(2)} ms`);
    console.log(`  output: ${outPath}`);
}

main().catch((err) =>
{
    console.error(err);
    process.exit(1);
});
