#!/usr/bin/env node
/**
 * AVIF 贴图集 → VTC1(BC) 批量转换 + 可选 VTCM 预生成 mip 缓存 + 世界 spec 生成（feng3d 原创 MIT；M2 #1060-A）。
 *
 * 链路：目录内 `baseColor/normal/orm/emissive*.avif`（或任意 `.avif`，按文件名推断语义）
 *   → 用可选 AVIF 工具链（`@jsquash/avif` 或系统 avifdec，仅离线临时工具，不入仓库依赖）
 *   → 语义默认编码（baseColor/emissive=BC1 sRGB、normal=BC5 linear、orm=BC4x3 linear）
 *      可选 `--orm-cb-null`：ORM 采用 #212 定稿「Cb-null + 固定金属度」——VTC1 写 BC5_RG 两通道
 *      （R=AO、G=roughness，不存 metalness B），spec/material 写入 `metallicFactor` scalar（默认 0，
 *      支持 `--metalness <0..1>` 默认值及每材质 `metallicFactor` 覆盖）；ORM 默认仍 RGB（BC4x3，保留 metalness B）。
 *   → 写 `<out>/<name>.vtc1`（可选同时写离线 VTCM `<out>/<name>.vtc1.mip`）
 *   → 可选 `--base-spec` + `--spec-out`：把转换后的 VTC1 写入现成 world.spec.json（按名称/id 匹配贴图，
 *      未匹配则追加），可直接交给 `pack-vwp1.mjs`（配合 `--embed-mip-cache` 把 VTCM 内嵌进 VWP1）。
 *
 * 用法：
 *   node tools/vgm-offline/avif-set-to-vtc1.mjs --in <dir> --out <dir> --jsquash <dir> \
 *        [--with-mip-cache] [--orm-cb-null] [--metalness <0..1>] \
 *        [--base-spec <world.spec.json> --spec-out <out.spec.json>] [--json <report.json>]
 *   node tools/vgm-offline/avif-set-to-vtc1.mjs --in <dir> --out <dir> --avifdec <exe> ...
 *
 * 说明：normal 的 Cb-null 是在 AVIF 编码侧应用的压缩技巧（见 avif-interop.mjs）；本工具解码后写 VTC1 BC5，
 * 运行时统一由 XY 重建 Z。ORM 默认保留金属度 B 通道（RGB ORM）；仅当显式 `--orm-cb-null` 时
 * 采用 #212 定稿「固定金属度」方案（丢失逐像素金属度，见文档限制；不新增独立 metalness 贴图）。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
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
    VTC1_SEM_OTHER,
    decodeVtc1,
} from './vtc1.mjs';
import { avifToVtc1, computeAvifMetrics, loadAvifToolchain } from './avif-interop.mjs';
import { buildVtc1MipCacheOffline } from './vtc1-mip-cache.mjs';

const SEMANTIC_DEFS = [
    { key: 'baseColor', re: /(basecolor|base_color|albedo|diffuse)/i, semantic: VTC1_SEM_BASE_COLOR, encoding: VTC1_ENC_BC1_RGB, colorSpace: VTC1_COLOR_SRGB },
    { key: 'normal', re: /(normal|nrm)/i, semantic: VTC1_SEM_NORMAL, encoding: VTC1_ENC_BC5_RG, colorSpace: VTC1_COLOR_LINEAR },
    { key: 'orm', re: /(orm|arm|occlusion|roughness|metallic)/i, semantic: VTC1_SEM_ORM, encoding: VTC1_ENC_BC4X3_RGB, colorSpace: VTC1_COLOR_LINEAR },
    { key: 'emissive', re: /(emissive|emission)/i, semantic: VTC1_SEM_EMISSIVE, encoding: VTC1_ENC_BC1_RGB, colorSpace: VTC1_COLOR_SRGB },
];

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** 报告中的路径：相对当前工作目录的 POSIX 相对路径（避免暴露本机绝对路径）。 */
function displayPath(p)
{
    if (!p) return null;
    const rel = path.relative(process.cwd(), path.resolve(p)).replace(/\\/g, '/');

    return rel || '.';
}

/** 绑定报告到当前 git head 与已跟踪工作树是否脏（无 git 环境返回 unknown）。 */
function readGitInfo()
{
    try
    {
        const cwd = fs.existsSync(path.join(process.cwd(), '.git')) || fs.existsSync(path.join(process.cwd(), '..', '.git')) ? process.cwd() : REPO_ROOT;
        const gitHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
        const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd, encoding: 'utf8' }).trim();

        return { gitHead, workingTreeDirty: status.length > 0 };
    }
    catch
    {
        return { gitHead: 'unknown', workingTreeDirty: null };
    }
}

/** 校验并归一化 metalness scalar（0..1 有限数；非法明确抛错）。 */
export function parseMetalnessValue(value, label = 'metalness')
{
    const num = typeof value === 'number' ? value : Number(value);

    if (!Number.isFinite(num) || num < 0 || num > 1) throw new Error(`${label} 必须是 0..1 的有限数：${value}`);

    return num;
}

/** 按文件名推断语义/编码/色彩空间；未识别按 other + BC1 sRGB。ORM 可选 Cb-null 固定金属度（BC5_RG 两通道）。 */
export function inferAvifTextureDef(fileName, options = {})
{
    const base = path.basename(fileName, path.extname(fileName));

    for (const def of SEMANTIC_DEFS)
    {
        if (def.re.test(base))
        {
            const ormCbNull = def.key === 'orm' && options.ormCbNull === true;

            return {
                name: base,
                ...def,
                ...(ormCbNull ? { encoding: VTC1_ENC_BC5_RG, ormCbNull: true } : {}),
            };
        }
    }

    return { name: base, key: 'other', semantic: VTC1_SEM_OTHER, encoding: VTC1_ENC_BC1_RGB, colorSpace: VTC1_COLOR_SRGB };
}

/** 生成可交给 pack-vwp1.mjs 的 world spec（就地或复制 baseSpec；尽量保留 assets/instances/materials）。 */
export function applyConvertedTexturesToSpec(baseSpec, converted, specOutPath, options = {})
{
    const dir = path.dirname(path.resolve(specOutPath));
    const rel = (p) => path.relative(dir, path.resolve(p)).replace(/\\/g, '/');
    const spec = baseSpec ? structuredClone(baseSpec) : { worldId: options.worldId || 'avif_world', textures: [] };
    const textures = Array.isArray(spec.textures) ? spec.textures.slice() : [];
    const used = new Set();
    const ormCbNullIds = new Set();
    const metalness = parseMetalnessValue(options.metalness ?? 0, 'metalness');

    for (const conv of converted)
    {
        const lowerName = conv.name.toLowerCase();
        const lowerKey = conv.key.toLowerCase();
        const keyRe = new RegExp(`(^|[_.\\-])${lowerKey}($|[_.\\-])`);
        const score = (t) =>
        {
            const id = String(t.id || '').toLowerCase();
            const name = String(t.name || '').toLowerCase();

            if (name === lowerName || id === lowerName) return 3;
            if (lowerKey !== 'other' && (name === lowerKey || id === lowerKey)) return 2;
            if (name && lowerKey !== 'other' && keyRe.test(name)) return 1;
            if (lowerKey !== 'other' && keyRe.test(id)) return 1;
            return 0;
        };
        let idx = -1;
        let best = 0;

        for (let i = 0; i < textures.length; i++)
        {
            if (used.has(i)) continue;
            const s = score(textures[i]);

            if (s > best)
            {
                best = s;
                idx = i;
            }
        }
        const baseEntry = idx >= 0 ? textures[idx] : { id: conv.id || conv.name };
        const { ormCbNull: _staleOrmCbNull, ...cleanBaseEntry } = baseEntry;
        const entry = {
            ...cleanBaseEntry,
            vtc1: rel(conv.outVtc1),
            ...(conv.ormCbNull ? { ormCbNull: true } : {}),
            ...(options.withMipCache ? { mipCache: true } : {}),
        };

        if (conv.ormCbNull && entry.id) ormCbNullIds.add(entry.id);
        if (idx >= 0)
        {
            textures[idx] = entry;
            used.add(idx);
        }
        else textures.push(entry);
    }
    spec.textures = textures;
    // #212 ORM Cb-null 固定金属度：引用 Cb-null ORM 的材质写入 scalar metallicFactor（默认 options.metalness；显式值校验覆盖）
    if (ormCbNullIds.size > 0 && Array.isArray(spec.materials))
    {
        for (const mat of spec.materials)
        {
            if (!mat || !mat.ormTexture || !ormCbNullIds.has(mat.ormTexture)) continue;
            if (mat.metallicFactor === undefined || mat.metallicFactor === null) mat.metallicFactor = metalness;
            else mat.metallicFactor = parseMetalnessValue(mat.metallicFactor, `材质 ${mat.id || ''} metallicFactor`);
        }
    }

    return spec;
}

function parseArgs(argv)
{
    const args = {};

    for (let i = 2; i < argv.length; i++)
    {
        const a = argv[i];

        if (a === '--help' || a === '-h') { args.help = true; continue; }
        if (a === '--with-mip-cache') { args.withMipCache = true; continue; }
        if (a === '--orm-cb-null') { args.ormCbNull = true; continue; }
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

    if (args.help || !args.in || !args.out)
    {
        console.log('用法：node tools/vgm-offline/avif-set-to-vtc1.mjs --in <dir> --out <dir> [--jsquash <dir> | --avifdec <exe> --avifenc <exe>] [--with-mip-cache] [--orm-cb-null] [--metalness <0..1>] [--base-spec <spec.json> --spec-out <spec.json>] [--world-id <id>] [--json <report.json>]');
        return;
    }
    const inDir = path.resolve(args.in);
    const outDir = path.resolve(args.out);
    const ormCbNull = args.ormCbNull === true;

    if (args.metalness !== undefined && !ormCbNull) throw new Error('--metalness 仅可与 --orm-cb-null 一起使用');
    const metalness = ormCbNull ? parseMetalnessValue(args.metalness ?? 0, '--metalness') : 0;
    const toolchain = await loadAvifToolchain({ jsquashDir: args.jsquash, avifdec: args.avifdec, avifenc: args.avifenc });

    if (!toolchain)
    {
        throw new Error('未检测到可用 AVIF 工具链：请提供 --jsquash <含 @jsquash/avif 的临时目录> 或 --avifdec/--avifenc');
    }
    const files = fs.readdirSync(inDir).filter((f) => /\.avif$/i.test(f)).sort();

    if (files.length === 0) throw new Error(`输入目录无 .avif 文件：${inDir}`);
    fs.mkdirSync(outDir, { recursive: true });
    const converted = [];
    const tAll = performance.now();

    for (const file of files)
    {
        const srcPath = path.join(inDir, file);
        const avifBytes = fs.readFileSync(srcPath);
        const def = inferAvifTextureDef(file, { ormCbNull });
        const outVtc1 = path.join(outDir, `${def.name}.vtc1`);
        const res = await avifToVtc1(toolchain, avifBytes, { semantic: def.semantic, encoding: def.encoding, colorSpace: def.colorSpace });
        const vtc1Bytes = new Uint8Array(res.vtc1.buffer, res.vtc1.byteOffset, res.vtc1.byteLength);

        fs.writeFileSync(outVtc1, res.vtc1);
        let mipCachePath = null;
        let mipCacheBytes = 0;
        let mipCacheBuildMs = 0;

        if (args.withMipCache)
        {
            const tMip = performance.now();
            const built = buildVtc1MipCacheOffline(vtc1Bytes);

            mipCachePath = `${outVtc1}.mip`;
            mipCacheBytes = built.bytes.byteLength;
            mipCacheBuildMs = performance.now() - tMip;
            fs.writeFileSync(mipCachePath, built.bytes);
        }
        // 量化：AVIF 解码 RGBA8 vs VTC1 解码 RGBA8（仅离线评估，不代表源 PNG 精度）
        const vtcDecoded = decodeVtc1(vtc1Bytes);
        const metrics = computeAvifMetrics(res.rgba, vtcDecoded.rgba, def.semantic, {
            normalReconstruct: def.semantic === VTC1_SEM_NORMAL,
            cbNull: def.ormCbNull === true,
        });

        converted.push({
            name: def.name,
            key: def.key,
            semantic: def.semantic,
            encoding: def.encoding,
            colorSpace: def.colorSpace,
            ormCbNull: def.ormCbNull === true,
            fixedMetalness: def.ormCbNull === true ? metalness : null,
            source: file,
            outVtc1: displayPath(outVtc1),
            mipCachePath: displayPath(mipCachePath),
            width: res.width,
            height: res.height,
            avifBytes: avifBytes.byteLength,
            vtc1Bytes: vtc1Bytes.byteLength,
            mipCacheBytes,
            decodeMs: res.decodeMs,
            encodeMs: res.encodeMs,
            mipCacheBuildMs,
            psnrDb: metrics.psnrDb,
            normalAngMeanDeg: metrics.normalAngMeanDeg,
            normalAngMaxDeg: metrics.normalAngMaxDeg,
            avifSha256: crypto.createHash('sha256').update(avifBytes).digest('hex'),
            vtc1Sha256: crypto.createHash('sha256').update(vtc1Bytes).digest('hex'),
        });
        console.log(`[avif-set] ${file} -> ${path.basename(outVtc1)} ${res.width}x${res.height} ${def.key} enc=${def.encoding} avif=${avifBytes.length}B vtc1=${vtc1Bytes.length}B psnr=${metrics.psnrDb.toFixed(2)}dB${args.withMipCache ? ` vtcm=${mipCacheBytes}B` : ''}`);
    }

    if (ormCbNull && !converted.some((c) => c.ormCbNull)) throw new Error('--orm-cb-null 未匹配到 ORM 贴图（文件名需含 orm/arm/occlusion/roughness/metallic）');
    let specOut = null;

    if (args.baseSpec && args.specOut)
    {
        const baseSpec = JSON.parse(fs.readFileSync(path.resolve(args.baseSpec), 'utf8'));
        const spec = applyConvertedTexturesToSpec(baseSpec, converted, args.specOut, {
            withMipCache: args.withMipCache === true,
            worldId: args.worldId,
            metalness,
        });

        fs.mkdirSync(path.dirname(path.resolve(args.specOut)), { recursive: true });
        fs.writeFileSync(path.resolve(args.specOut), JSON.stringify(spec, null, 2) + '\n');
        specOut = path.resolve(args.specOut);
        console.log(`[avif-set] world spec -> ${args.specOut} (textures=${spec.textures.length})`);
    }

    const report = {
        generator: 'tools/vgm-offline/avif-set-to-vtc1.mjs',
        meta: {
            generatedAt: new Date().toISOString(),
            command: `node tools/vgm-offline/avif-set-to-vtc1.mjs ${process.argv.slice(2).join(' ')}`,
            ...readGitInfo(),
            node: process.version,
            platform: process.platform,
            arch: process.arch,
        },
        inputDir: displayPath(inDir),
        outputDir: displayPath(outDir),
        withMipCache: args.withMipCache === true,
        ormCbNull,
        metalness: ormCbNull ? metalness : null,
        totalMs: performance.now() - tAll,
        files: converted.length,
        avifBytes: converted.reduce((s, c) => s + c.avifBytes, 0),
        vtc1Bytes: converted.reduce((s, c) => s + c.vtc1Bytes, 0),
        mipCacheBytes: converted.reduce((s, c) => s + c.mipCacheBytes, 0),
        specOut: displayPath(specOut),
        textures: converted,
    };

    if (args.json)
    {
        fs.mkdirSync(path.dirname(path.resolve(args.json)), { recursive: true });
        fs.writeFileSync(path.resolve(args.json), JSON.stringify(report, null, 2) + '\n');
        console.log(`[avif-set] report -> ${args.json}`);
    }
    console.log(`[avif-set] done: ${converted.length} files, avif=${report.avifBytes}B vtc1=${report.vtc1Bytes}B vtcm=${report.mipCacheBytes}B, ${report.totalMs.toFixed(1)} ms`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)))
{
    main().catch((err) =>
    {
        console.error(`[avif-set] ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
    });
}
