#!/usr/bin/env node
/**
 * 确定性生成示例世界包（VWP1）：程序化 PBR VTC1 贴图 + 3 个仓库内小型 VGM 夹具 → VGC1 → VWP1。
 * 输出到 packages/feng3d/examples/resources/virtual-mesh/world/（小型确定性资产，随仓库跟踪）。
 *
 * Usage: node tools/vgm-offline/make-world-demo.mjs [--out <dir>] [--verify] [--embed-mip-cache]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
} from './vtc1.mjs';
import { encodeVgc1 } from './vgc-codec.mjs';
import { buildVwp1, verifyVwp1Structure } from './vwp1-codec.mjs';
import { buildVtc1MipCacheOffline } from './vtc1-mip-cache.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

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
    const outDir = path.resolve(args.out || path.join(repoRoot, 'packages/feng3d/examples/resources/virtual-mesh/world'));
    const size = 128;

    fs.mkdirSync(outDir, { recursive: true });
    const maps = generatePbrSet(size);
    const texDefs = [
        { name: 'baseColor', semantic: VTC1_SEM_BASE_COLOR, encoding: VTC1_ENC_BC1_RGB, colorSpace: VTC1_COLOR_SRGB, pixels: maps.baseColor },
        { name: 'normal', semantic: VTC1_SEM_NORMAL, encoding: VTC1_ENC_BC5_RG, colorSpace: VTC1_COLOR_LINEAR, pixels: maps.normal },
        { name: 'orm', semantic: VTC1_SEM_ORM, encoding: VTC1_ENC_BC4X3_RGB, colorSpace: VTC1_COLOR_LINEAR, pixels: maps.orm },
        { name: 'emissive', semantic: VTC1_SEM_EMISSIVE, encoding: VTC1_ENC_BC1_RGB, colorSpace: VTC1_COLOR_SRGB, pixels: maps.emissive },
    ];
    const textures = [];
    const textureStats = [];

    for (const def of texDefs)
    {
        const { buffer, stats } = encodeVtc1(def.pixels, size, size, {
            encoding: def.encoding,
            semantic: def.semantic,
            colorSpace: def.colorSpace,
        });
        const dec = decodeVtc1(buffer);
        const metrics = computeTextureMetrics(def.pixels, dec.rgba, def.semantic);

        textures.push({ id: `pbr_${def.name}`, bytes: buffer, ...(args.embedMipCache ? { mipCache: buildVtc1MipCacheOffline(buffer).bytes } : {}) });
        textureStats.push({
            id: `pbr_${def.name}`,
            name: def.name,
            file: `pbr_${def.name}.vtc1`,
            semantic: def.semantic,
            encoding: def.encoding,
            width: size,
            height: size,
            rawBytes: stats.rawBytes,
            storedBytes: stats.totalBytes,
            ratioPct: Math.round(stats.ratio * 10000) / 100,
            compressionRatio: Math.round((stats.rawBytes / stats.totalBytes) * 100) / 100,
            sha256: stats.sha256,
            psnrDb: metrics.psnrDb,
            normalAngMeanDeg: metrics.normalAngMeanDeg ?? null,
        });
        // 同时写出独立 .vtc1（供单贴图复用/校验/文档示例）
        fs.writeFileSync(path.join(outDir, `pbr_${def.name}.vtc1`), buffer);
    }

    const assetDefs = [
        { id: 'cube', file: 'packages/virtual-mesh/test/fixtures/cube.vgm' },
        { id: 'two_components', file: 'packages/virtual-mesh/test/fixtures/two_components.vgm' },
        { id: 'small_16', file: 'packages/virtual-mesh/test/fixtures/small_16.vgm' },
    ];
    const assets = [];
    const assetStats = [];

    for (const a of assetDefs)
    {
        const vgm = fs.readFileSync(path.join(repoRoot, a.file));
        const enc = encodeVgc1(vgm, { pagesPerSlice: 4 });

        assets.push({ id: a.id, bytes: enc.buffer, source: { kind: 'vgm-fixture', file: a.file.split('/').pop(), bytes: vgm.length } });
        assetStats.push({
            id: a.id,
            vgmBytes: vgm.length,
            vgcBytes: enc.buffer.length,
            sha256: enc.stats.output.sha256,
            metadataCodec: enc.stats.output.metadataCodec,
            version: enc.stats.version,
            sourceTriangles: enc.stats.input.bytes > 0 ? undefined : undefined,
        });
    }

    const materials = [
        {
            id: 'stone_pbr',
            baseColorTexture: 'pbr_baseColor',
            normalTexture: 'pbr_normal',
            ormTexture: 'pbr_orm',
            emissiveTexture: 'pbr_emissive',
            baseColorFactor: [1.0, 1.0, 1.0, 1.0],
            metallicFactor: 1.0,
            roughnessFactor: 1.0,
            emissiveStrength: 0.8,
        },
    ];
    const instances = [
        { name: 'small16_center', asset: 'small_16', material: 'stone_pbr', translation: [0.0, 0.0, 0.0], rotation: [0.0, 0.0, 0.0, 1.0], scale: [1.0, 1.0, 1.0] },
        { name: 'cube_left', asset: 'cube', material: 'stone_pbr', translation: [-6.0, 0.0, 0.0], rotation: [0.0, 0.0, 0.0, 1.0], scale: [0.75, 0.75, 0.75] },
        { name: 'two_components_right', asset: 'two_components', material: 'stone_pbr', translation: [6.0, 0.8, 0.0], rotation: [0.0, 0.0, 0.0, 1.0], scale: [0.3, 0.3, 0.3] },
    ];
    const { buffer, manifest, stats } = buildVwp1({
        worldId: 'feng3d_pbr_demo_world',
        title: 'feng3d PBR 虚拟几何多资产示例世界',
        description: '小型确定性程序化 PBR 贴图（VTC1）+ 3 个小型 VGC1 虚拟几何资产（cube / two_components / small_16）+ 材质/实例；用于 VWP1 世界包与带纹理 PBR 虚拟几何渲染示例。',
        pagesPerSlice: 4,
        assets,
        textures,
        materials,
        instances,
    });
    const worldFile = 'world_demo.vwp1';

    fs.writeFileSync(path.join(outDir, worldFile), buffer);
    fs.writeFileSync(path.join(outDir, 'world_demo.manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    fs.writeFileSync(path.join(outDir, 'world_demo.build.json'), JSON.stringify({
        format: 'f3d-vwp1-demo-build/1',
        worldId: 'feng3d_pbr_demo_world',
        file: worldFile,
        bytes: stats.bytes,
        sha256: stats.sha256,
        breakdown: stats.breakdown,
        textures: textureStats,
        assets: assetStats.map((a) => ({ ...a, sourceTriangles: undefined })),
    }, (k, v) => (k === 'sourceTriangles' && v === undefined ? undefined : v), 2) + '\n');

    if (args.verify || true)
    {
        const vr = verifyVwp1Structure(buffer, { decodeEmbedded: true });

        if (!vr.ok)
        {
            for (const e of vr.errors) console.error(`ERROR: ${e}`);
            throw new Error(`VWP1 demo verification failed (${vr.errors.length})`);
        }
    }
    console.log(`[make-world-demo] ${worldFile}: ${stats.bytes} B, assets=${stats.assets}, textures=${stats.textures}, sha256=${stats.sha256}`);
    console.log(`  breakdown: header=${stats.breakdown.header} manifest=${stats.breakdown.manifest} tables=${stats.breakdown.assetTable + stats.breakdown.textureTable + stats.breakdown.materialTable + stats.breakdown.instanceTable} assets=${stats.breakdown.assetsBytes} textures=${stats.breakdown.texturesBytes} padding=${stats.breakdown.alignmentPadding}`);
    console.log(`  out: ${outDir}`);
}

main().catch((err) =>
{
    console.error(err);
    process.exit(1);
});
