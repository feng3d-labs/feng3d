#!/usr/bin/env node
/**
 * #1060 Phase B 资产管线基准脚本（Node 22；编码/纹理/世界包 + 运行时 parse/decode/世界加载）：
 *   - VGC1 v1.0（VMT3）vs v1.1（VMR3 元数据熵压缩）：总包/元数据大小、编码耗时、运行时 parse/decode、逐页 bit-exact；
 *   - VTC1 PBR 贴图（BC1/BC5/BC4x3）：相对 RGBA8/PNG 体积、PSNR/法线角误差、编解码耗时、上传显存口径；
 *   - VWP1 世界包：打包/校验耗时、分项大小、运行时加载分项。
 *
 * Usage:
 *   node scripts/bench-virtual-mesh-assets.mjs \
 *     --citadel-128 packages/feng3d/examples/resources/virtual-mesh/citadel_128.vgm \
 *     --citadel-512 tools/vgm-offline/out/citadel_512.vgm \
 *     --citadel-1024 tools/vgm-offline/out/citadel_1024.vgm \
 *     --out docs/benchmarks/1060b-assets-bench.json --iterations 3
 *
 * 缺失的资产自动跳过；输出 JSON/CSV/SVG（不入库的大资产只在本地/工作区）。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { encodeVgc1, verifyVgc1Structure } from '../tools/vgm-offline/vgc-codec.mjs';
import { generatePbrSet } from '../tools/vgm-offline/pbr-procedural.mjs';
import {
    VTC1_COLOR_LINEAR, VTC1_COLOR_SRGB, VTC1_ENC_BC1_RGB, VTC1_ENC_BC4X3_RGB, VTC1_ENC_BC5_RG,
    VTC1_SEM_BASE_COLOR, VTC1_SEM_EMISSIVE, VTC1_SEM_NORMAL, VTC1_SEM_ORM,
    computeTextureMetrics, decodeVtc1, encodeVtc1,
} from '../tools/vgm-offline/vtc1.mjs';
import { buildVwp1, verifyVwp1Structure } from '../tools/vgm-offline/vwp1-codec.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

function parseArgs(argv)
{
    const args = {};

    for (let i = 2; i < argv.length; i++)
    {
        const a = argv[i];

        if (!a.startsWith('--')) throw new Error(`Unexpected positional argument: ${a}`);
        const key = a.slice(2).replace(/-([a-z0-9])/g, (_, ch) => ch.toUpperCase());
        const val = argv[++i];

        if (val === undefined) throw new Error(`Missing value for ${a}`);
        args[key] = val;
    }

    return args;
}

const args = parseArgs(process.argv);
const outJson = path.resolve(args.out || path.join(repoRoot, 'docs/benchmarks/1060b-assets-bench.json'));
const iterations = Math.max(1, Number(args.iterations || 3));
const workDir = path.join(repoRoot, 'tmp/bench-assets');
const assets = [
    { name: 'citadel_128', file: path.resolve(args.citadel128 || path.join(repoRoot, 'packages/feng3d/examples/resources/virtual-mesh/citadel_128.vgm')) },
    { name: 'citadel_512', file: path.resolve(args.citadel512 || path.join(repoRoot, 'tools/vgm-offline/out/citadel_512.vgm')) },
    { name: 'citadel_1024', file: path.resolve(args.citadel1024 || path.join(repoRoot, 'tools/vgm-offline/out/citadel_1024.vgm')) },
].filter((a) => fs.existsSync(a.file));

const round = (v, d = 2) => Math.round(v * 10 ** d) / 10 ** d;
// Phase A 文档记录的 M1 VGS1+VMS1(gzip) 参考体积（citadel_1024，docs/virtual-mesh-codec.md §5）
const M1_VGS1_VMS1_GZIP_REF = { citadel_1024: 62099119 };

function main()
{
    fs.mkdirSync(workDir, { recursive: true });
    const tStart = performance.now();
    const report = {
        format: 'f3d-vm-1060b-assets-bench/1',
        issue: 1060,
        phase: 'B',
        measuredAt: new Date().toISOString(),
        env: {
            node: process.version,
            platform: process.platform,
            arch: process.arch,
            cpu: os.cpus()[0]?.model,
            cpuCount: os.cpus().length,
            totalMemMB: Math.round(os.totalmem() / 1048576),
        },
        method: {
            vgc: 'VGC1 v1.0 (metadataCodec=VMT3) vs v1.1 (metadataCodec=VMR3) 同输入编码；运行时 parseVgc/decodeAllVgcPages 由 assets-bench.spec.ts 在独立 vitest 进程 warmup 1 + 中位数迭代采集',
            texture: '程序化 PBR 贴图 128x128（确定性），VTC1 编码/解码为离线 JS（Node/CPU）；PNG 体积为 pngjs 无损参考；PSNR/法线角误差对比原始 RGBA8',
            world: '示例世界 VWP1（3 个 VGC1 资产 + 4 张 VTC1 贴图 + 1 材质 + 3 实例）；运行时 loadVirtualWorldAsset（含资产解码/几何/贴图解码）',
            note: 'Node/CPU 口径，无浏览器/GPU；共享主机负载会放大绝对耗时，请在独占机/CI 复测；比率与字节数确定可复现。',
        },
        assets: {},
        textures: null,
        world: null,
        runtime: null,
        phaseAReference: null,
    };

    // 0) Phase A 基准参考（若存在）
    const phaseAPath = path.join(repoRoot, 'docs/benchmarks/1060-codec-bench.json');

    if (fs.existsSync(phaseAPath))
    {
        try
        {
            const pa = JSON.parse(fs.readFileSync(phaseAPath, 'utf8'));

            report.phaseAReference = {
                source: 'docs/benchmarks/1060-codec-bench.json',
                assets: (pa.assets || []).map((a) => ({
                    name: a.name,
                    vgcBytes: a.vgc?.bytes,
                    metadataCodec: a.vgc?.metadataCodec,
                    metadataBytes: a.encode?.breakdown?.metadata,
                    pageRecords: a.encode?.breakdown?.pageRecords,
                    encodeTotalMs: a.encode?.timingsMs?.total,
                    decodeMs: a.decode?.vgcMsMedian,
                    runtimeLoadMs: a.decode?.runtimeLoad?.wallMs,
                })),
            };
        }
        catch
        {
            // 参考文件缺失/损坏不影响本基准
        }
    }

    // 1) VGC1 v1.0 vs v1.1 编码
    const config = { assets: [], worldPath: null };

    for (const a of assets)
    {
        const vgm = fs.readFileSync(a.file);
        const vmt3Path = path.join(workDir, `${a.name}.vmt3.vgc`);
        const vmr3Path = path.join(workDir, `${a.name}.vmr3.vgc`);
        const tA = performance.now();
        const eA = encodeVgc1(vgm, { pagesPerSlice: 4, metadataCodec: 'vmt3' });
        const encMsA = performance.now() - tA;
        const tB = performance.now();
        const eB = encodeVgc1(vgm, { pagesPerSlice: 4, metadataCodec: 'vmr3' });
        const encMsB = performance.now() - tB;

        fs.writeFileSync(vmt3Path, eA.buffer);
        fs.writeFileSync(vmr3Path, eB.buffer);
        const okA = verifyVgc1Structure(eA.buffer).ok;
        const okB = verifyVgc1Structure(eB.buffer).ok;

        if (!okA || !okB) throw new Error(`VGC1 verify failed for ${a.name}: vmt3=${okA} vmr3=${okB}`);
        report.assets[a.name] = {
            input: { bytes: vgm.length, sha256: eA.stats.input.sha256 },
            vmt3: {
                fileBytes: eA.stats.output.bytes,
                sha256: eA.stats.output.sha256,
                minorVersion: eA.stats.output.minorVersion,
                metadataCodec: eA.stats.output.metadataCodec,
                metadataBytes: eA.stats.output.metadataStoredBytes,
                pageRecordsBytes: eA.stats.output.totalCompressedPageBytes,
                breakdown: eA.stats.breakdown,
                ratios: eA.stats.ratios,
                encodeTimingsMs: eA.stats.timingsMs,
                encodeTotalMsThisRun: round(encMsA),
            },
            vmr3: {
                fileBytes: eB.stats.output.bytes,
                sha256: eB.stats.output.sha256,
                minorVersion: eB.stats.output.minorVersion,
                metadataCodec: eB.stats.output.metadataCodec,
                metadataStoredBytes: eB.stats.output.metadataStoredBytes,
                metadataVmt3Bytes: eB.stats.output.metadataVmt3Bytes,
                metadataRatioPct: round(eB.stats.ratios.metadataVsVmt3Pct),
                pageRecordsBytes: eB.stats.output.totalCompressedPageBytes,
                breakdown: eB.stats.breakdown,
                ratios: eB.stats.ratios,
                encodeTimingsMs: eB.stats.timingsMs,
                encodeTotalMsThisRun: round(encMsB),
            },
            delta: {
                totalSavedBytes: eA.stats.output.bytes - eB.stats.output.bytes,
                metadataSavedBytes: eA.stats.output.metadataStoredBytes - eB.stats.output.metadataStoredBytes,
                metadataSavedPct: round((1 - eB.stats.output.metadataStoredBytes / Math.max(1, eA.stats.output.metadataStoredBytes)) * 100),
                totalPctVsVgm: round(eB.stats.ratios.totalPct),
                phaseATotalPctVsVgm: round(eA.stats.ratios.totalPct),
                vsM1Vgs1Vms1Gzip: M1_VGS1_VMS1_GZIP_REF[a.name]
                    ? {
                        m1Bytes: M1_VGS1_VMS1_GZIP_REF[a.name],
                        vmr3OverM1Bytes: eB.stats.output.bytes - M1_VGS1_VMS1_GZIP_REF[a.name],
                        vmr3OverM1Pct: round((eB.stats.output.bytes / M1_VGS1_VMS1_GZIP_REF[a.name] - 1) * 100),
                        phaseAOverM1Pct: round((eA.stats.output.bytes / M1_VGS1_VMS1_GZIP_REF[a.name] - 1) * 100),
                        vmr3OverM1Pp: round((eB.stats.output.bytes / eA.stats.input.bytes - M1_VGS1_VMS1_GZIP_REF[a.name] / eA.stats.input.bytes) * 100),
                    }
                    : null,
            },
        };
        config.assets.push({ asset: a.name, vmt3: vmt3Path, vmr3: vmr3Path });
    }

    // 2) VTC1 PBR 贴图基准（128x128 程序化；PNG 无损参考）
    const PNG = (() =>
    {
        try
        {
            return require('pngjs').PNG;
        }
        catch
        {
            return null;
        }
    })();
    const texSize = 128;
    const tGen = performance.now();
    const maps = generatePbrSet(texSize);
    const genMs = performance.now() - tGen;
    const texDefs = [
        { name: 'baseColor', semantic: VTC1_SEM_BASE_COLOR, encoding: VTC1_ENC_BC1_RGB, colorSpace: VTC1_COLOR_SRGB, pixels: maps.baseColor },
        { name: 'normal', semantic: VTC1_SEM_NORMAL, encoding: VTC1_ENC_BC5_RG, colorSpace: VTC1_COLOR_LINEAR, pixels: maps.normal },
        { name: 'orm', semantic: VTC1_SEM_ORM, encoding: VTC1_ENC_BC4X3_RGB, colorSpace: VTC1_COLOR_LINEAR, pixels: maps.orm },
        { name: 'emissive', semantic: VTC1_SEM_EMISSIVE, encoding: VTC1_ENC_BC1_RGB, colorSpace: VTC1_COLOR_SRGB, pixels: maps.emissive },
    ];
    const texResults = [];
    let totalRaw = 0;
    let totalStored = 0;
    let totalPng = 0;
    let totalUploadRgba = 0;
    let totalDirectBc = 0;

    for (const def of texDefs)
    {
        const tEnc = performance.now();
        const { buffer, stats } = encodeVtc1(def.pixels, texSize, texSize, { encoding: def.encoding, semantic: def.semantic, colorSpace: def.colorSpace });
        const encodeMs = performance.now() - tEnc;
        const tDec = performance.now();
        const decoded = decodeVtc1(buffer);
        const decodeMs = performance.now() - tDec;
        const metrics = computeTextureMetrics(def.pixels, decoded.rgba, def.semantic);
        let pngBytes = null;

        if (PNG)
        {
            const png = new PNG({ width: texSize, height: texSize });

            png.data.set(def.pixels);
            pngBytes = PNG.sync.write(png, { deflateLevel: 9 }).length;
        }
        const uploadRgbaBytes = def.pixels.length;
        const directBcBytes = (def.encoding === VTC1_ENC_BC1_RGB) ? stats.payloadBytes : null;

        totalRaw += stats.rawBytes;
        totalStored += stats.totalBytes;
        totalPng += pngBytes || 0;
        totalUploadRgba += uploadRgbaBytes;
        totalDirectBc += directBcBytes || 0;
        texResults.push({
            name: def.name,
            width: texSize,
            height: texSize,
            semantic: def.semantic,
            encoding: def.encoding,
            colorSpace: def.colorSpace,
            rawBytes: stats.rawBytes,
            storedBytes: stats.totalBytes,
            payloadBytes: stats.payloadBytes,
            ratioPct: round(stats.ratio * 100),
            compressionRatio: round(stats.rawBytes / stats.totalBytes),
            pngBytes,
            ratioVsPngPct: pngBytes ? round(stats.totalBytes / pngBytes * 100) : null,
            psnrDb: metrics.psnrDb,
            normalAngMeanDeg: metrics.normalAngMeanDeg ?? null,
            normalAngMaxDeg: metrics.normalAngMaxDeg ?? null,
            encodeMs: round(encodeMs),
            decodeMs: round(decodeMs),
            sha256: stats.sha256,
            uploadRgbaBytes,
            directBcGpuBytes: directBcBytes,
            gpuFormatCompat: def.encoding === VTC1_ENC_BC1_RGB
                ? 'bc1-rgba-unorm(-srgb) 直传（需 texture-compression-bc）或 CPU 解码 rgba8unorm(-srgb)'
                : def.encoding === VTC1_ENC_BC5_RG
                    ? 'CPU 解码 rgba8unorm（B 通道重建 Z）；块布局为 BC5/BC4 兼容，直传留后续（需 shader 重建 Z）'
                    : 'CPU 解码 rgba8unorm（BC4x3 自定义三通道块）',
        });
    }
    report.textures = {
        size: texSize,
        generatorMs: round(genMs),
        totals: {
            rawBytes: totalRaw,
            storedBytes: totalStored,
            ratioPct: round(totalStored / totalRaw * 100),
            compressionRatio: round(totalRaw / totalStored),
            pngBytes: totalPng || null,
            ratioVsPngPct: totalPng ? round(totalStored / totalPng * 100) : null,
            uploadRgbaBytes: totalUploadRgba,
            uploadRgbaOverStoredRatio: round(totalUploadRgba / totalStored),
            uploadBestCaseBytes: totalDirectBc + totalUploadRgba - texResults.filter((t) => t.directBcGpuBytes !== null).reduce((s, t) => s + t.rawBytes, 0),
            uploadBestCaseOverStoredRatio: round((totalDirectBc + totalUploadRgba - texResults.filter((t) => t.directBcGpuBytes !== null).reduce((s, t) => s + t.rawBytes, 0)) / totalStored),
        },
        items: texResults,
        note: '上传显存口径：CPU 解码回退为 rgba8unorm（每像素 4 B，128×128=65,536 B/张）；若设备支持 texture-compression-bc 且 encoding=BC1（baseColor/emissive）可直传 bc1-rgba-unorm，显存按块字节（8 B/4x4 块）计，其余仍解码为 RGBA8。',
    };

    // 3) VWP1 示例世界包（3 VGC1 + 4 VTC1 + 材质/实例）
    const vgcCube = encodeVgc1(fs.readFileSync(path.join(repoRoot, 'packages/virtual-mesh/test/fixtures/cube.vgm')), { pagesPerSlice: 4 }).buffer;
    const vgcTwo = encodeVgc1(fs.readFileSync(path.join(repoRoot, 'packages/virtual-mesh/test/fixtures/two_components.vgm')), { pagesPerSlice: 4 }).buffer;
    const vgcSmall = encodeVgc1(fs.readFileSync(path.join(repoRoot, 'packages/virtual-mesh/test/fixtures/small_16.vgm')), { pagesPerSlice: 4 }).buffer;
    const texById = {};

    for (const t of texResults)
    {
        // 重新生成 .vtc1 字节（确定性）
        const def = texDefs.find((d) => d.name === t.name);

        texById[`pbr_${t.name}`] = encodeVtc1(def.pixels, texSize, texSize, { encoding: def.encoding, semantic: def.semantic, colorSpace: def.colorSpace }).buffer;
    }
    const tPack = performance.now();
    const world = buildVwp1({
        worldId: 'feng3d_pbr_demo_world',
        title: 'feng3d PBR 虚拟几何多资产示例世界',
        description: '基准/示例世界：3 个 VGC1 + 4 张 VTC1 PBR 贴图 + 材质/实例',
        pagesPerSlice: 4,
        assets: [
            { id: 'cube', bytes: vgcCube },
            { id: 'two_components', bytes: vgcTwo },
            { id: 'small_16', bytes: vgcSmall },
        ],
        textures: Object.entries(texById).map(([id, bytes]) => ({ id, bytes })),
        materials: [{
            id: 'stone_pbr',
            baseColorTexture: 'pbr_baseColor',
            normalTexture: 'pbr_normal',
            ormTexture: 'pbr_orm',
            emissiveTexture: 'pbr_emissive',
        }],
        instances: [
            { name: 'small16_center', asset: 'small_16', material: 'stone_pbr', translation: [0, 0, 0], scale: [1, 1, 1] },
            { name: 'cube_left', asset: 'cube', material: 'stone_pbr', translation: [-6, 0, 0], scale: [0.75, 0.75, 0.75] },
            { name: 'two_components_right', asset: 'two_components', material: 'stone_pbr', translation: [6, 0.8, 0], scale: [0.3, 0.3, 0.3] },
        ],
    });
    const packMs = performance.now() - tPack;
    const tVerify = performance.now();
    const verified = verifyVwp1Structure(world.buffer, { decodeEmbedded: true });
    const verifyMs = performance.now() - tVerify;

    if (!verified.ok) throw new Error(`world verify failed: ${verified.errors.slice(0, 3).join('; ')}`);
    const worldPath = path.join(workDir, 'world_demo.vwp1');

    fs.writeFileSync(worldPath, world.buffer);
    report.world = {
        worldId: 'feng3d_pbr_demo_world',
        bytes: world.stats.bytes,
        sha256: world.stats.sha256,
        breakdown: world.stats.breakdown,
        assets: world.stats.assets,
        textures: world.stats.textures,
        materials: world.stats.materials,
        instances: world.stats.instances,
        packMs: round(packMs),
        verifyMs: round(verifyMs),
        verified: verified.ok,
        assetOffsets: world.stats.assetOffsets,
        textureOffsets: world.stats.textureOffsets,
    };
    config.worldPath = worldPath;

    // 4) 运行时 parse/decode/world-load 采集（vitest 独立进程）
    const configPath = path.join(workDir, 'bench-config.json');
    const runtimeOut = path.join(workDir, 'runtime-bench.json');

    fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
    const env = {
        ...process.env,
        VM_ASSETS_BENCH_FILES: configPath,
        VM_ASSETS_BENCH_OUT: runtimeOut,
        VM_ASSETS_BENCH_WORLD: worldPath,
        VM_ASSETS_BENCH_ITER: String(iterations),
    };
    const vitestBin = path.join(repoRoot, 'node_modules/vitest/vitest.mjs');
    const spawn = spawnSync(process.execPath, [vitestBin, 'run', 'packages/virtual-mesh/test/assets-bench.spec.ts', '--silent'], {
        cwd: repoRoot,
        env,
        encoding: 'utf8',
        timeout: 900000,
    });

    if (spawn.status !== 0)
    {
        console.error(spawn.stdout?.slice(-2000));
        console.error(spawn.stderr?.slice(-2000));
        throw new Error(`runtime bench vitest failed (status=${spawn.status})`);
    }
    if (fs.existsSync(runtimeOut))
    {
        const rt = JSON.parse(fs.readFileSync(runtimeOut, 'utf8'));

        report.runtime = rt.results;
        for (const [name, r] of Object.entries(rt.results.assets || {}))
        {
            if (report.assets[name] && r)
            {
                report.assets[name].runtime = {
                    vmt3: r.vmt3,
                    vmr3: r.vmr3,
                    pagesEqual: r.pagesEqual,
                    pages: r.pages,
                    parseTimeDeltaMs: round(r.vmr3.parseMsMedian - r.vmt3.parseMsMedian),
                    decodeTimeDeltaMs: round(r.vmr3.decodeMsMedian - r.vmt3.decodeMsMedian),
                    decodeTimeRatio: round(r.vmr3.decodeMsMedian / Math.max(1e-9, r.vmt3.decodeMsMedian), 3),
                };
            }
        }
    }
    report.totalWallMs = round(performance.now() - tStart);

    // 5) 写出 JSON / CSV / SVG
    fs.mkdirSync(path.dirname(outJson), { recursive: true });
    fs.writeFileSync(outJson, JSON.stringify(report, null, 2) + '\n');

    const csvLines = ['section,asset,metric,value,unit,note'];
    const pushCsv = (section, asset, metric, value, unit, note = '') =>
    {
        csvLines.push([section, asset, metric, value, unit, note].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(','));
    };

    for (const [name, a] of Object.entries(report.assets))
    {
        pushCsv('vgc', name, 'input_bytes', a.input.bytes, 'B');
        pushCsv('vgc', name, 'vmt3_total_bytes', a.vmt3.fileBytes, 'B');
        pushCsv('vgc', name, 'vmr3_total_bytes', a.vmr3.fileBytes, 'B');
        pushCsv('vgc', name, 'vmt3_metadata_bytes', a.vmt3.metadataBytes, 'B');
        pushCsv('vgc', name, 'vmr3_metadata_bytes', a.vmr3.metadataStoredBytes, 'B');
        pushCsv('vgc', name, 'metadata_saved_bytes', a.delta.metadataSavedBytes, 'B');
        pushCsv('vgc', name, 'metadata_saved_pct', a.delta.metadataSavedPct, '%');
        pushCsv('vgc', name, 'total_pct_vs_vgm', a.delta.totalPctVsVgm, '%');
        pushCsv('vgc', name, 'pages_bit_exact', a.runtime?.pagesEqual ?? '', 'bool');
        if (a.runtime)
        {
            pushCsv('runtime', name, 'vmt3_parse_ms', a.runtime.vmt3.parseMsMedian, 'ms');
            pushCsv('runtime', name, 'vmr3_parse_ms', a.runtime.vmr3.parseMsMedian, 'ms');
            pushCsv('runtime', name, 'vmt3_decode_ms', a.runtime.vmt3.decodeMsMedian, 'ms');
            pushCsv('runtime', name, 'vmr3_decode_ms', a.runtime.vmr3.decodeMsMedian, 'ms');
            pushCsv('runtime', name, 'decode_ratio_vmr3_over_vmt3', a.runtime.decodeTimeRatio, 'x');
        }
    }
    for (const t of texResults)
    {
        pushCsv('texture', t.name, 'raw_rgba8_bytes', t.rawBytes, 'B');
        pushCsv('texture', t.name, 'vtc1_bytes', t.storedBytes, 'B');
        pushCsv('texture', t.name, 'ratio_pct', t.ratioPct, '%');
        pushCsv('texture', t.name, 'png_bytes', t.pngBytes ?? '', 'B');
        pushCsv('texture', t.name, 'psnr_db', t.psnrDb, 'dB');
        if (t.normalAngMeanDeg !== null) pushCsv('texture', t.name, 'normal_ang_mean_deg', t.normalAngMeanDeg, 'deg');
        pushCsv('texture', t.name, 'encode_ms', t.encodeMs, 'ms');
        pushCsv('texture', t.name, 'decode_ms', t.decodeMs, 'ms');
    }
    pushCsv('world', 'world_demo', 'bytes', report.world.bytes, 'B');
    pushCsv('world', 'world_demo', 'pack_ms', report.world.packMs, 'ms');
    pushCsv('world', 'world_demo', 'verify_ms', report.world.verifyMs, 'ms');
    if (report.runtime?.world) pushCsv('world', 'world_demo', 'load_median_ms', report.runtime.world.medianTotalMs, 'ms');
    fs.writeFileSync(outJson.replace(/\.json$/, '.csv'), csvLines.join('\n') + '\n');

    // SVG 图表：纹理体积对比 + citadel_1024 元数据 VMT3 vs VMR3
    const svgWidth = 1120;
    const svgHeight = 560;
    const parts = [];
    parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${svgWidth}" height="${svgHeight}" viewBox="0 0 ${svgWidth} ${svgHeight}" font-family="Consolas, Menlo, monospace">`);
    parts.push('<rect width="100%" height="100%" fill="#0e141c"/>');
    parts.push('<text x="24" y="30" fill="#8fd3ff" font-size="18" font-weight="bold">#1060 Phase B — VTC1 PBR 贴图 / VGC1 元数据熵压缩 / VWP1 世界包</text>');
    // panel 1: texture sizes
    parts.push('<text x="24" y="64" fill="#ffd479" font-size="14">VTC1 PBR 贴图（128x128，RGBA8 → VTC1 容器，PNG 为无损参考）</text>');
    const maxTex = Math.max(...texResults.map((t) => Math.max(t.rawBytes, t.pngBytes || 0, t.storedBytes)));
    const barW = 300;
    texResults.forEach((t, i) =>
    {
        const y = 84 + i * 74;

        parts.push(`<text x="24" y="${y + 12}" fill="#dbe4ee" font-size="12">${t.name} · ${t.encoding === 1 ? 'BC1' : t.encoding === 2 ? 'BC5' : 'BC4x3'} · PSNR ${t.psnrDb}${t.normalAngMeanDeg !== null ? ` · 法线角 ${t.normalAngMeanDeg}°` : ''}</text>`);
        const rows = [
            ['RGBA8 raw', t.rawBytes, '#5b6b7f'],
            ['PNG', t.pngBytes || 0, '#7ea2c9'],
            ['VTC1', t.storedBytes, '#7ee787'],
        ];

        rows.forEach(([label, val, color], r) =>
        {
            const yy = y + 20 + r * 15;

            parts.push(`<text x="24" y="${yy + 10}" fill="#8b98a8" font-size="10">${label}</text>`);
            parts.push(`<rect x="90" y="${yy}" width="${Math.max(2, (val / maxTex) * barW)}" height="10" fill="${color}" rx="2"/>`);
            parts.push(`<text x="${96 + (val / maxTex) * barW}" y="${yy + 9}" fill="#cfe3f7" font-size="10">${(val / 1024).toFixed(1)} KiB</text>`);
        });
    });
    // panel 2: metadata + total for assets
    parts.push('<text x="560" y="64" fill="#ffd479" font-size="14">VGC1 元数据（VMT3 → VMR3）与总包对比</text>');
    const assetEntries = Object.entries(report.assets);

    assetEntries.forEach(([name, a], i) =>
    {
        const y = 88 + i * 108;
        const maxMeta = 4 * 1024 * 1024;

        parts.push(`<text x="560" y="${y + 12}" fill="#dbe4ee" font-size="12">${name}</text>`);
        parts.push(`<text x="560" y="${y + 30}" fill="#8b98a8" font-size="10">VMT3 元数据</text>`);
        parts.push(`<rect x="670" y="${y + 20}" width="${Math.max(2, (a.vmt3.metadataBytes / maxMeta) * 300)}" height="12" fill="#ff7b72" rx="2"/>`);
        parts.push(`<text x="${676 + (a.vmt3.metadataBytes / maxMeta) * 300}" y="${y + 30}" fill="#cfe3f7" font-size="10">${a.vmt3.metadataBytes} B</text>`);
        parts.push(`<text x="560" y="${y + 50}" fill="#8b98a8" font-size="10">VMR3 元数据</text>`);
        parts.push(`<rect x="670" y="${y + 40}" width="${Math.max(2, (a.vmr3.metadataStoredBytes / maxMeta) * 300)}" height="12" fill="#7ee787" rx="2"/>`);
        parts.push(`<text x="${676 + (a.vmr3.metadataStoredBytes / maxMeta) * 300}" y="${y + 50}" fill="#cfe3f7" font-size="10">${a.vmr3.metadataStoredBytes} B (${a.vmr3.metadataRatioPct}%)</text>`);
        parts.push(`<text x="560" y="${y + 74}" fill="#9fb3c8" font-size="11">总包：${a.vmt3.fileBytes} B → ${a.vmr3.fileBytes} B（vs .vgm ${a.delta.totalPctVsVgm}%，省 ${a.delta.totalSavedBytes} B）</text>`);
        if (a.runtime)
        {
            parts.push(`<text x="560" y="${y + 92}" fill="#9fb3c8" font-size="11">parse ${a.runtime.vmt3.parseMsMedian} → ${a.runtime.vmr3.parseMsMedian} ms · decode ${a.runtime.vmt3.decodeMsMedian} → ${a.runtime.vmr3.decodeMsMedian} ms · 逐页 bit-exact=${a.runtime.pagesEqual}</text>`);
        }
    });
    parts.push(`<text x="24" y="${svgHeight - 40}" fill="#7ee787" font-size="13">VTC1 合计：${totalRaw} B RGBA8 → ${totalStored} B（${(totalStored / totalRaw * 100).toFixed(1)}%，${(totalRaw / totalStored).toFixed(2)}×）${totalPng ? ` · vs PNG ${(totalStored / totalPng * 100).toFixed(1)}%` : ''}</text>`);
    parts.push(`<text x="24" y="${svgHeight - 18}" fill="#8b98a8" font-size="11">VWP1 世界包 ${report.world.bytes} B（${report.world.assets} 资产 + ${report.world.textures} 贴图 + ${report.world.materials} 材质 + ${report.world.instances} 实例）· pack ${report.world.packMs} ms · verify ${report.world.verifyMs} ms${report.runtime?.world ? ` · 运行时加载中位 ${report.runtime.world.medianTotalMs} ms` : ''}</text>`);
    parts.push('</svg>');
    fs.writeFileSync(outJson.replace(/\.json$/, '.svg'), parts.join('\n') + '\n');

    console.log(`[bench-assets] out=${outJson}`);
    for (const [name, a] of Object.entries(report.assets))
    {
        console.log(`  ${name}: ${a.vmt3.fileBytes} -> ${a.vmr3.fileBytes} B (${a.delta.totalPctVsVgm}% of .vgm), meta ${a.vmt3.metadataBytes} -> ${a.vmr3.metadataStoredBytes} B (${a.delta.metadataSavedPct}% saved), parse ${a.runtime?.vmt3.parseMsMedian} -> ${a.runtime?.vmr3.parseMsMedian} ms, decode ${a.runtime?.vmt3.decodeMsMedian} -> ${a.runtime?.vmr3.decodeMsMedian} ms, bit-exact=${a.runtime?.pagesEqual}`);
    }
    console.log(`  textures 128x128: ${totalRaw} -> ${totalStored} B (${(totalStored / totalRaw * 100).toFixed(1)}%, ${(totalRaw / totalStored).toFixed(2)}x)` + (totalPng ? `, PNG ${totalPng} B (${(totalStored / totalPng * 100).toFixed(1)}%)` : ''));
    console.log(`  world: ${report.world.bytes} B, pack ${report.world.packMs} ms, verify ${report.world.verifyMs} ms, load median ${report.runtime?.world?.medianTotalMs} ms`);
}

main();
