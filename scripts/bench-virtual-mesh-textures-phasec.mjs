#!/usr/bin/env node
/**
 * #1060 Phase C 贴图/资产管线基准脚本（Node 22；真实 1K/2K 程序化 PBR 贴图 + AVIF/WTX1 互转评估 +
 * VWP1 贴图去重 + VMR3 blockSize auto/运行时 parse；可选合并浏览器 GPU 直传/mip 证据）。
 *
 * Usage:
 *   node scripts/bench-virtual-mesh-textures-phasec.mjs \
 *     --out docs/benchmarks/1060c-assets-bench.json \
 *     --jsquash tmp/avif-toolchain/node_modules/@jsquash/avif \
 *     --sizes 1024,2048 --iterations 3 \
 *     [--browser-report tmp/vm-texture-evidence/report.json] \
 *     [--citadel-1024 <path>]
 *
 * 说明：
 * - 1K/2K 贴图集为确定性程序化生成（大文件只写 tmp/，不入库）；
 * - AVIF 为可选外部工具链（`@jsquash/avif` 临时安装 或 系统 avifenc/avifdec）；缺失时如实记录
 *   `avif.available=false` 与工具链探测结果，不虚构数字；
 * - Node/CPU 口径（无浏览器/GPU）；GPU 上传/mip/显存由 `scripts/verify-virtual-mesh-textures-phasec.mjs`
 *   headless Chrome 实测后通过 `--browser-report` 合并。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
    VTC1_COLOR_LINEAR, VTC1_COLOR_SRGB, VTC1_ENC_BC1_RGB, VTC1_ENC_BC4X3_RGB, VTC1_ENC_BC5_RG,
    VTC1_SEM_BASE_COLOR, VTC1_SEM_EMISSIVE, VTC1_SEM_NORMAL, VTC1_SEM_ORM,
    computeTextureMetrics, decodeVtc1, encodeVtc1, verifyVtc1Structure,
} from '../tools/vgm-offline/vtc1.mjs';
import { generatePbrSet } from '../tools/vgm-offline/pbr-procedural.mjs';
import { buildVwp1, verifyVwp1Structure } from '../tools/vgm-offline/vwp1-codec.mjs';
import { encodeVgc1, verifyVgc1Structure } from '../tools/vgm-offline/vgc-codec.mjs';
import { decodeVmr3, VMR3_AUTO_BLOCK_SIZES } from '../tools/vgm-offline/vmr3-codec.mjs';
import { buildWtx1Bundle, parseWtx1Bundle, verifyWtx1Structure } from '../tools/vgm-offline/wtx1.mjs';
import {
    computeAvifMetrics, encodePng, loadAvifToolchain, probeAvifToolchain,
    vtc1ToAvif, avifToVtc1,
} from '../tools/vgm-offline/avif-interop.mjs';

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
const outJson = path.resolve(args.out || path.join(repoRoot, 'docs/benchmarks/1060c-assets-bench.json'));
const outCsv = outJson.replace(/\.json$/, '.csv');
const iterations = Math.max(1, Number(args.iterations || 3));
const sizes = String(args.sizes || '1024,2048').split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n >= 64 && n <= 2048);
const workDir = path.resolve(args.workDir || path.join(repoRoot, 'tmp/bench-assets/phasec'));
const browserDir = path.join(workDir, 'browser-textures');
const jsquashDir = args.jsquash || process.env.AVIF_JSQUASH_DIR || path.join(repoRoot, 'tmp/avif-toolchain/node_modules/@jsquash/avif');
const round = (v, d = 3) => Math.round(v * 10 ** d) / 10 ** d;
const median = (arr) =>
{
    const s = [...arr].sort((a, b) => a - b);

    return s[Math.floor(s.length / 2)];
};

/** 证据路径脱敏（入库 JSON/CSV 与 PR 证据不保留本机绝对路径）。 */
function sanitizeText(text)
{
    let s = String(text);

    s = s.split(repoRoot).join('<repo>');
    s = s.replace(/(?<![A-Za-z])[A-Za-z]:[\\/][^\s"'`,;)]*/g, '<local-path>');
    s = s.replace(/(?<![A-Za-z0-9_.-])\/(?:home|Users|tmp|var|mnt|private)\/[^\s"'`,;)]*/g, '<local-path>');

    return s;
}

function sanitizeValue(value)
{
    if (typeof value === 'string') return sanitizeText(value);
    if (Array.isArray(value)) return value.map((v) => sanitizeValue(v));
    if (value && typeof value === 'object')
    {
        const out = {};

        for (const [k, v] of Object.entries(value)) out[k] = sanitizeValue(v);

        return out;
    }

    return value;
}

/** git 绑定：HEAD + 工作树是否脏（排除本脚本输出文件，其他任何 tracked 改动都算 dirty）。 */
function gitBinding(excludeRelPaths)
{
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' });
    const status = spawnSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: repoRoot, encoding: 'utf8' });
    const gitHead = head.status === 0 ? head.stdout.trim() : null;
    const dirtyEntries = [];

    if (status.status === 0)
    {
        for (const line of status.stdout.split('\n'))
        {
            const t = line.trim();

            if (!t) continue;
            const rel = t.slice(3).trim().replace(/\\/g, '/').replace(/^"|"$/g, '');

            if (excludeRelPaths.includes(rel)) continue;
            dirtyEntries.push(rel);
        }
    }

    return { gitHead, workingTreeDirtyAtRun: dirtyEntries.length > 0, dirtyEntries, excludedPaths: excludeRelPaths };
}

const relOf = (abs) => path.relative(repoRoot, abs).replace(/\\/g, '/');
const gitInfo = gitBinding([relOf(outJson), relOf(outCsv)]);

const TEX_DEFS = [
    { name: 'baseColor', semantic: VTC1_SEM_BASE_COLOR, encoding: VTC1_ENC_BC1_RGB, colorSpace: VTC1_COLOR_SRGB, key: 'baseColor' },
    { name: 'normal', semantic: VTC1_SEM_NORMAL, encoding: VTC1_ENC_BC5_RG, colorSpace: VTC1_COLOR_LINEAR, key: 'normal' },
    { name: 'orm', semantic: VTC1_SEM_ORM, encoding: VTC1_ENC_BC4X3_RGB, colorSpace: VTC1_COLOR_LINEAR, key: 'orm' },
    { name: 'emissive', semantic: VTC1_SEM_EMISSIVE, encoding: VTC1_ENC_BC1_RGB, colorSpace: VTC1_COLOR_SRGB, key: 'emissive' },
];

function levelBytes(encoding, width, height)
{
    if (encoding === 0) return width * height * 4;
    const perBlock = encoding === 1 ? 8 : encoding === 2 ? 16 : 24;

    return Math.ceil(width / 4) * Math.ceil(height / 4) * perBlock;
}

function fullMipBytes(encoding, width, height)
{
    let total = 0;
    let w = width;
    let h = height;

    for (;;)
    {
        total += levelBytes(encoding, w, h);
        if (w === 1 && h === 1) break;
        w = Math.max(1, w >> 1);
        h = Math.max(1, h >> 1);
    }

    return total;
}

/** 运行时纯模块打包（esbuild；仅取纯 format 模块，避免拉入 GPU/引擎依赖），用于 parseVgc 计时。 */
async function buildRuntimeBundle()
{
    const esbuild = require('esbuild');
    const entry = path.join(workDir, 'runtime-entry.ts');
    const outfile = path.join(workDir, 'runtime-bundle.mjs');

    fs.mkdirSync(workDir, { recursive: true });
    const src = (p) => path.resolve(repoRoot, p).replace(/\\/g, '/');

    fs.writeFileSync(entry, [
        `export { parseVgc } from '${src('packages/virtual-mesh/src/format/vgc-format.ts')}';`,
        `export { decodeVmr3 } from '${src('packages/virtual-mesh/src/format/vmr3-decoder.ts')}';`,
        `export { decodeVtc1 } from '${src('packages/virtual-mesh/src/format/vtc1.ts')}';`,
        `export { generateVtc1MipChain, computeVtc1GpuByteLength } from '${src('packages/virtual-mesh/src/format/vtc1-mip.ts')}';`,
        `export { parseVwp1 } from '${src('packages/virtual-mesh/src/world/vwp1-format.ts')}';`,
        '',
    ].join('\n'));
    await esbuild.build({
        entryPoints: [entry],
        bundle: true,
        format: 'esm',
        platform: 'node',
        target: 'node22',
        outfile,
        logLevel: 'silent',
    });

    return import('file://' + outfile.replace(/\\/g, '/'));
}

async function main()
{
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(browserDir, { recursive: true });
    const tStart = performance.now();
    const measuredAt = new Date().toISOString();
    const report = {
        format: 'f3d-vm-1060c-assets-bench/2',
        issue: 1060,
        phase: 'C',
        runId: `1060c-${measuredAt}`,
        measuredAt,
        measuredCodeCommit: gitInfo.gitHead,
        gitHead: gitInfo.gitHead,
        workingTreeDirtyAtRun: gitInfo.workingTreeDirtyAtRun,
        dirtyEntries: gitInfo.dirtyEntries,
        dirtyCheckExcludedPaths: gitInfo.excludedPaths,
        command: sanitizeText(`node scripts/bench-virtual-mesh-textures-phasec.mjs ${process.argv.slice(2).join(' ')}`.trim()),
        env: {
            node: process.version,
            platform: process.platform,
            arch: process.arch,
            osRelease: `${os.type()} ${os.release()}`,
            osVersion: typeof os.version === 'function' ? os.version() : null,
            cpu: os.cpus()[0]?.model,
            cpuCount: os.cpus().length,
            totalMemMB: Math.round(os.totalmem() / 1048576),
        },
        method: {
            textures: '确定性程序化 PBR 贴图（baseColor/normal/orm/emissive；>128 分辨率启用细节倍频）；离线 JS VTC1 BC1/BC5/BC4x3 编码/解码（Node/CPU）；PNG 为无损参考（纯 JS PNG 编码）',
            avif: 'AVIF 4:4:4（BT.709，jsquash/libavif subsample=3；quality baseColor 62 / normal 66 / orm 58 / emissive 62；normal 与 ORM 可选 Cb-null；speed 6）；可选外部工具链，不是仓库依赖',
            vwp1: '1K 世界包：1 个 VGC1 资产 + 4 张唯一 VTC1 贴图 + 2 个重复贴图条目（baseColor/emissive 复制）+ 2 材质/2 实例；对比去重开关',
            vmr3: 'citadel_128（仓库夹具）与 citadel_1024（本机临时大资产，不入库）：VGC1 v1.0 VMT3 vs v1.1 VMR3(16384) vs VMR3(blockSize=auto)；运行时 parseVgc/decodeVmr3 计时',
            note: 'Node/CPU 口径（无浏览器/GPU）；共享主机负载会放大绝对耗时，字节数/比率确定可复现。GPU 上传/mip/显存见 browser 节（headless Chrome 实测）。',
        },
        textures: {},
        prototypeComparison: null,
        wtx1: null,
        vwp1: null,
        vmr3: null,
        runtimeParse: null,
        avifToolchain: null,
        browser: null,
    };

    const probe = probeAvifToolchain({ jsquashDir });
    let toolchain = null;

    if (fs.existsSync(path.join(jsquashDir, 'encode.js')) || probe.cli.ready)
    {
        toolchain = await loadAvifToolchain({ jsquashDir });
    }
    report.avifToolchain = {
        probe,
        used: toolchain ? toolchain.kind : null,
        info: toolchain ? toolchain.info : null,
    };

    const runtime = await buildRuntimeBundle();

    // -----------------------------------------------------------------------
    // 1) 1K/2K PBR 贴图：VTC1 + AVIF + PNG + GPU 显存口径
    // -----------------------------------------------------------------------
    const textureFiles = {};
    let bundleTextures1K = null;

    for (const size of sizes)
    {
        const tGen = performance.now();
        const maps = generatePbrSet(size);
        const genMs = performance.now() - tGen;
        const sizeEntry = {
            size,
            genMs: round(genMs),
            rawRgbaBytes: size * size * 4 * 4,
            rawRgbaBytesPerMap: size * size * 4,
            maps: {},
            totals: null,
            gpuBytes: null,
        };
        const texIds = TEX_DEFS.map((d) => `pbr_${size}_${d.name}`);
        const dir = path.join(browserDir, `pbr_${size}`);
        const vtc1Buffers = [];
        let totalRaw = 0;
        let totalStored = 0;
        let totalPng = 0;
        let totalAvif = 0;
        let totalVtc1EncodeMs = 0;
        let totalVtc1DecodeMs = 0;
        let totalAvifEncodeMs = 0;
        let totalAvifDecodeMs = 0;
        let gpuBaseDirect = 0;
        let gpuFullDirect = 0;
        let gpuBaseFallback = 0;
        let gpuFullFallback = 0;

        fs.mkdirSync(dir, { recursive: true });

        for (const def of TEX_DEFS)
        {
            const pixels = maps[def.key];
            const tEnc = performance.now();
            const enc = encodeVtc1(pixels, size, size, { encoding: def.encoding, semantic: def.semantic, colorSpace: def.colorSpace });
            const encodeMs = performance.now() - tEnc;
            const tDec = performance.now();
            const dec = decodeVtc1(enc.buffer);
            const decodeMs = performance.now() - tDec;
            const metrics = computeTextureMetrics(pixels, dec.rgba, def.semantic);
            const pngBuf = encodePng(pixels, size, size);
            const pngBytes = pngBuf.length;
            const gpuBytes = {
                base: levelBytes(def.encoding, size, size),
                fullMip: fullMipBytes(def.encoding, size, size),
                fallbackRgbaBase: size * size * 4,
                fallbackRgbaFullMip: fullMipBytes(0, size, size),
            };
            const record = {
                id: `pbr_${size}_${def.name}`,
                name: def.name,
                semantic: def.semantic,
                encoding: def.encoding,
                colorSpace: def.colorSpace,
                width: size,
                height: size,
                rawBytes: enc.stats.rawBytes,
                payloadBytes: enc.stats.payloadBytes,
                storedBytes: enc.stats.totalBytes,
                ratioPct: round(enc.stats.ratio * 100, 2),
                compressionRatio: round(size * size * 4 / enc.stats.totalBytes, 2),
                pngBytes,
                sha256: enc.stats.sha256,
                psnrDb: metrics.psnrDb,
                normalAngMeanDeg: metrics.normalAngMeanDeg ?? null,
                normalAngMaxDeg: metrics.normalAngMaxDeg ?? null,
                encodeMs: round(encodeMs),
                decodeMs: round(decodeMs),
                gpuBytes,
            };

            // AVIF 4:4:4（可选工具链）
            if (toolchain)
            {
                const vtc1Bytes = new Uint8Array(enc.buffer);
                const av = await vtc1ToAvif(toolchain, vtc1Bytes, { speed: 6 });

                totalAvifEncodeMs += av.encodeMs;
                const tD = performance.now();
                const avDec = await toolchain.decode(av.avif);
                const avDecodeMs = performance.now() - tD;
                const avMetrics = computeAvifMetrics(pixels, avDec.rgba, def.semantic, { cbNull: av.options.cbNull });

                totalAvifDecodeMs += avDecodeMs;
                record.avif = {
                    bytes: av.avif.length,
                    ratioPct: round(av.avif.length / (size * size * 4) * 100, 3),
                    quality: av.options.quality,
                    speed: av.options.speed,
                    subsample: av.options.subsample,
                    cbNull: av.options.cbNull,
                    psnrDb: round(avMetrics.psnrDb, 2),
                    comparedChannels: avMetrics.comparedChannels,
                    normalAngMeanDeg: avMetrics.normalAngMeanDeg !== null ? round(avMetrics.normalAngMeanDeg, 3) : null,
                    normalAngMaxDeg: avMetrics.normalAngMaxDeg !== null ? round(avMetrics.normalAngMaxDeg, 3) : null,
                    encodeMs: round(av.encodeMs),
                    decodeMs: round(avDecodeMs),
                    vtc1VsAvifSizeRatio: round(enc.stats.totalBytes / av.avif.length, 2),
                    vtc1VsAvifDecodeRatio: round(decodeMs / Math.max(1e-6, avDecodeMs), 3),
                };
                totalAvif += av.avif.length;
                if (size === 1024) fs.writeFileSync(path.join(dir, `${def.name}.avif`), av.avif);
            }
            record.avif = record.avif || null;

            if (size === 1024)
            {
                const vtcPath = path.join(dir, `${def.name}.vtc1`);

                fs.writeFileSync(vtcPath, enc.buffer);
                fs.writeFileSync(path.join(dir, `${def.name}.png`), pngBuf);
                vtc1Buffers.push({ file: `pbr_${def.name}.vtc1`, bytes: enc.buffer });
                textureFiles[def.name] = { vtc1: vtcPath, avif: toolchain ? path.join(dir, `${def.name}.avif`) : null };
            }
            totalRaw += enc.stats.rawBytes;
            totalStored += enc.stats.totalBytes;
            totalPng += pngBytes;
            totalVtc1EncodeMs += encodeMs;
            totalVtc1DecodeMs += decodeMs;
            gpuBaseDirect += gpuBytes.base;
            gpuFullDirect += gpuBytes.fullMip;
            gpuBaseFallback += gpuBytes.fallbackRgbaBase;
            gpuFullFallback += gpuBytes.fallbackRgbaFullMip;
            sizeEntry.maps[def.name] = record;
            void texIds;
        }
        sizeEntry.totals = {
            rawRgbaBytes: totalRaw,
            vtc1Bytes: totalStored,
            vtc1RatioPct: round(totalStored / totalRaw * 100, 2),
            vtc1CompressionRatio: round(totalRaw / totalStored, 2),
            pngBytes: totalPng,
            avifBytes: toolchain ? totalAvif : null,
            avifRatioPct: toolchain ? round(totalAvif / totalRaw * 100, 3) : null,
            vtc1EncodeMs: round(totalVtc1EncodeMs),
            vtc1DecodeMs: round(totalVtc1DecodeMs),
            avifEncodeMs: toolchain ? round(totalAvifEncodeMs) : null,
            avifDecodeMs: toolchain ? round(totalAvifDecodeMs) : null,
            vtc1VsAvifSizeRatio: toolchain ? round(totalStored / totalAvif, 2) : null,
        };
        sizeEntry.gpuBytes = {
            directBcBase: gpuBaseDirect,
            directBcFullMip: gpuFullDirect,
            directBcOverBase: round(gpuFullDirect / gpuBaseDirect, 3),
            fallbackRgbaBase: gpuBaseFallback,
            fallbackRgbaFullMip: gpuFullFallback,
            directVsRgbaFullMipRatio: round(gpuFullFallback / gpuFullDirect, 2),
            savedVsRgbaFullMipBytes: gpuFullFallback - gpuFullDirect,
        };
        report.textures[String(size)] = sizeEntry;
        if (size === 1024) bundleTextures1K = { vtc1Buffers, dir, avif: toolchain };
        console.log(`[bench] textures ${size}: vtc1=${totalStored} B (${sizeEntry.totals.vtc1RatioPct}%), avif=${toolchain ? totalAvif + ' B' : 'n/a'}, png=${totalPng} B, gpuDirectFull=${gpuFullDirect} vs rgbaFull=${gpuFullFallback}`);
    }

    // -----------------------------------------------------------------------
    // 2) AVIF→VTC1 互转闭环（1K baseColor，若工具链可用）
    // -----------------------------------------------------------------------
    if (toolchain && textureFiles.baseColor && fs.existsSync(textureFiles.baseColor.avif))
    {
        const avifBytes = new Uint8Array(fs.readFileSync(textureFiles.baseColor.avif));
        const t0 = performance.now();
        const back = await avifToVtc1(toolchain, avifBytes, { encoding: VTC1_ENC_BC1_RGB, semantic: VTC1_SEM_BASE_COLOR, colorSpace: VTC1_COLOR_SRGB });
        const totalMs = performance.now() - t0;
        const maps1k = generatePbrSet(1024);

        fs.writeFileSync(path.join(browserDir, 'pbr_1024', 'baseColor.from_avif.vtc1'), back.vtc1);
        report.avifRoundtrip = {
            inputAvifBytes: avifBytes.length,
            outputVtc1Bytes: back.vtc1.length,
            width: back.width,
            height: back.height,
            decodeMs: round(back.decodeMs),
            encodeMs: back.encodeMs !== null ? round(back.encodeMs) : null,
            totalMs: round(totalMs),
            verifyOk: verifyVtc1Structure(back.vtc1).ok,
            psnrDbVsOriginal: computeTextureMetrics(maps1k.baseColor, back.rgba, VTC1_SEM_BASE_COLOR).psnrDb,
        };
        console.log(`[bench] AVIF→VTC1 baseColor 1K: avif=${avifBytes.length} B → vtc1=${back.vtc1.length} B, verify=${report.avifRoundtrip.verifyOk}`);
    }
    else
    {
        report.avifRoundtrip = { skipped: true, reason: toolchain ? '缺少 1K baseColor AVIF' : 'AVIF 工具链不可用' };
    }

    // -----------------------------------------------------------------------
    // 3) WTX1 世界贴图包（1K VTC1 + 可选 AVIF）
    // -----------------------------------------------------------------------
    if (bundleTextures1K)
    {
        const entries = [];

        for (const { file, bytes } of bundleTextures1K.vtc1Buffers)
        {
            entries.push({ url: `textures/${file}`, mime: 'application/x-vtc1', bytes });
        }
        if (bundleTextures1K.avif)
        {
            for (const def of TEX_DEFS)
            {
                const p = path.join(bundleTextures1K.dir, `${def.name}.avif`);

                if (fs.existsSync(p)) entries.push({ url: `textures/${def.name}.avif`, mime: 'image/avif', bytes: fs.readFileSync(p) });
            }
        }
        const tPack = performance.now();
        const bundle = buildWtx1Bundle(entries);
        const packMs = performance.now() - tPack;
        const tParse = performance.now();
        const parsed = parseWtx1Bundle(bundle.buffer);
        const parseMs = performance.now() - tParse;
        const tVerify = performance.now();
        const vr = verifyWtx1Structure(bundle.buffer);
        const verifyMs = performance.now() - tVerify;
        const wtxPath = path.join(workDir, 'world_1k.wtx1');

        fs.writeFileSync(wtxPath, bundle.buffer);
        report.wtx1 = {
            entryCount: bundle.stats.entryCount,
            fileBytes: bundle.stats.fileBytes,
            dataBytes: bundle.stats.dataBytes,
            mimes: [...new Set(bundle.stats.entries.map((e) => e.mime))],
            packMs: round(packMs),
            parseMs: round(parseMs),
            verifyMs: round(verifyMs),
            verifyOk: vr.ok,
            parsedEntryCount: parsed.entryCount,
            vtC1Bytes: entries.filter((e) => e.mime === 'application/x-vtc1').reduce((s, e) => s + e.bytes.length, 0),
            avifBytes: entries.filter((e) => e.mime === 'image/avif').reduce((s, e) => s + e.bytes.length, 0),
            sha256: (await import('node:crypto')).createHash('sha256').update(bundle.buffer).digest('hex'),
        };
        console.log(`[bench] WTX1: entries=${bundle.stats.entryCount}, bytes=${bundle.stats.fileBytes}, verify=${vr.ok}`);
    }

    // -----------------------------------------------------------------------
    // 4) VWP1 贴图去重 / 多材质 / 多实例（1K 贴图）
    // -----------------------------------------------------------------------
    if (bundleTextures1K)
    {
        const cubeVgm = fs.readFileSync(path.join(repoRoot, 'packages/virtual-mesh/test/fixtures/cube.vgm'));
        const cubeVgc = encodeVgc1(cubeVgm, { pagesPerSlice: 4 }).buffer;
        const byName = Object.fromEntries(bundleTextures1K.vtc1Buffers.map((v) => [v.file, v.bytes]));
        const textures = [
            { id: 't_baseColor_a', bytes: byName['pbr_baseColor.vtc1'] },
            { id: 't_baseColor_b', bytes: byName['pbr_baseColor.vtc1'] },
            { id: 't_normal_a', bytes: byName['pbr_normal.vtc1'] },
            { id: 't_normal_b', bytes: byName['pbr_normal.vtc1'] },
            { id: 't_orm', bytes: byName['pbr_orm.vtc1'] },
            { id: 't_emissive_a', bytes: byName['pbr_emissive.vtc1'] },
            { id: 't_emissive_b', bytes: byName['pbr_emissive.vtc1'] },
        ];
        const input = {
            worldId: 'phasec_1k_world',
            title: 'Phase C 1K PBR 去重世界',
            assets: [{ id: 'cube', bytes: cubeVgc }],
            textures,
            materials: [
                { id: 'mat_a', baseColorTexture: 't_baseColor_a', normalTexture: 't_normal_a', ormTexture: 't_orm', emissiveTexture: 't_emissive_a' },
                { id: 'mat_b', baseColorTexture: 't_baseColor_b', normalTexture: 't_normal_b', ormTexture: 't_orm', emissiveTexture: 't_emissive_b' },
            ],
            instances: [
                { name: 'cube_a', asset: 'cube', material: 'mat_a', translation: [0, 0, 0] },
                { name: 'cube_b', asset: 'cube', material: 'mat_b', translation: [2, 0, 0] },
            ],
        };
        const tD = performance.now();
        const deduped = buildVwp1(input);
        const dedupePackMs = performance.now() - tD;
        const tO = performance.now();
        const off = buildVwp1({ ...input, dedupeTextures: false });
        const offPackMs = performance.now() - tO;
        const tV = performance.now();
        const dedupedVerify = verifyVwp1Structure(deduped.buffer, { decodeEmbedded: false });
        const dedupeVerifyMs = performance.now() - tV;
        const tP = performance.now();
        const runtimeParsed = runtime.parseVwp1(deduped.buffer);

        report.vwp1 = {
            worldId: 'phasec_1k_world',
            assetCount: 1,
            textureEntries: textures.length,
            uniqueTextures: 4,
            materialCount: 2,
            instanceCount: 2,
            dedupedBytes: deduped.buffer.length,
            noDedupeBytes: off.buffer.length,
            savedBytes: off.buffer.length - deduped.buffer.length,
            dedupeStats: deduped.stats.dedupe,
            breakdown: deduped.stats.breakdown,
            dedupePackMs: round(dedupePackMs),
            noDedupePackMs: round(offPackMs),
            dedupeVerifyMs: round(dedupeVerifyMs),
            dedupeVerifyOk: dedupedVerify.ok,
            runtimeParseMs: round(performance.now() - tP),
            runtimeParsedTextures: runtimeParsed.textures.length,
            runtimeSharedOffsets: new Set(runtimeParsed.textures.map((t) => t.offset)).size,
            manifestDedupe: deduped.manifest.dedupe,
        };
        console.log(`[bench] VWP1 1K: dedupe=${deduped.buffer.length} B vs noDedupe=${off.buffer.length} B (saved ${off.buffer.length - deduped.buffer.length} B), uniqueOffsets=${report.vwp1.runtimeSharedOffsets}`);
    }

    // -----------------------------------------------------------------------
    // 5) VMR3 blockSize auto / 运行时 parse（citadel_128 + 可选 citadel_1024）
    // -----------------------------------------------------------------------
    const citadel128Path = path.join(repoRoot, 'packages/feng3d/examples/resources/virtual-mesh/citadel_128.vgm');
    const citadel1024Path = args.citadel1024 || path.join(repoRoot, 'tools/vgm-offline/out/citadel_1024.vgm');
    const vgcAssets = [{ name: 'citadel_128', file: citadel128Path }];

    if (fs.existsSync(citadel1024Path)) vgcAssets.push({ name: 'citadel_1024', file: citadel1024Path });
    report.vmr3 = { assets: {}, autoBlockSizes: VMR3_AUTO_BLOCK_SIZES };
    report.runtimeParse = { assets: {} };

    for (const asset of vgcAssets)
    {
        const vgm = fs.readFileSync(asset.file);
        const tVmt = performance.now();
        const eVmt = encodeVgc1(vgm, { pagesPerSlice: 4, metadataCodec: 'vmt3' });
        const vmtMs = performance.now() - tVmt;
        const tDef = performance.now();
        const eDef = encodeVgc1(vgm, { pagesPerSlice: 4 });
        const defMs = performance.now() - tDef;
        const tAuto = performance.now();
        const eAuto = encodeVgc1(vgm, { pagesPerSlice: 4, metadataCodec: 'vmr3', vmr3BlockSize: 'auto' });
        const autoMs = performance.now() - tAuto;
        const okDef = verifyVgc1Structure(eDef.buffer).ok;
        const okAuto = verifyVgc1Structure(eAuto.buffer).ok;
        const meta = new Uint8Array(eDef.buffer.subarray(Number(eDef.buffer.readBigUInt64LE(72)), Number(eDef.buffer.readBigUInt64LE(72)) + eDef.buffer.readUInt32LE(80)));
        const vmr3DecodeTimes = [];
        const runtimeDecodeTimes = [];
        const decodeIters = Math.max(iterations * 3, 9);

        // 预热 JIT 后再计时（元数据很小时首调/调度抖动会淹没差异）
        decodeVmr3(meta);
        runtime.decodeVmr3(meta);
        for (let i = 0; i < decodeIters; i++)
        {
            let t = performance.now();

            decodeVmr3(meta);
            vmr3DecodeTimes.push(performance.now() - t);
            t = performance.now();
            runtime.decodeVmr3(meta);
            runtimeDecodeTimes.push(performance.now() - t);
        }
        // 运行时 parseVgc（含 VMR3 解压 + VMT3 还原；ArrayBuffer 拷贝在计时外完成）
        const parseTimes = { vmt3: [], vmr3: [], auto: [] };
        const abOf = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
        const abVmt = abOf(eVmt.buffer);
        const abDef = abOf(eDef.buffer);
        const abAuto = abOf(eAuto.buffer);
        const parseIters = Math.max(iterations, 5);

        // 预热 JIT
        runtime.parseVgc(abVmt);
        runtime.parseVgc(abDef);
        runtime.parseVgc(abAuto);
        for (let i = 0; i < parseIters; i++)
        {
            let t = performance.now();

            runtime.parseVgc(abVmt);
            parseTimes.vmt3.push(performance.now() - t);
            t = performance.now();
            runtime.parseVgc(abDef);
            parseTimes.vmr3.push(performance.now() - t);
            t = performance.now();
            runtime.parseVgc(abAuto);
            parseTimes.auto.push(performance.now() - t);
        }
        const storedAuto = eAuto.stats.output.metadataStoredBytes;
        const storedDef = eDef.stats.output.metadataStoredBytes;

        report.vmr3.assets[asset.name] = {
            inputBytes: vgm.length,
            vmt3: {
                totalBytes: eVmt.stats.output.bytes,
                metadataBytes: eVmt.stats.output.metadataStoredBytes,
                encodeMs: round(vmtMs),
            },
            vmr3Default: {
                totalBytes: eDef.stats.output.bytes,
                metadataBytes: storedDef,
                metadataRatioPct: round(eDef.stats.ratios.metadataVsVmt3Pct, 2),
                totalRatioPct: round(eDef.stats.output.bytes / vgm.length * 100, 2),
                encodeMs: round(defMs),
                verifyOk: okDef,
            },
            vmr3Auto: {
                totalBytes: eAuto.stats.output.bytes,
                metadataBytes: storedAuto,
                metadataRatioPct: round(eAuto.stats.ratios.metadataVsVmt3Pct, 2),
                totalRatioPct: round(eAuto.stats.output.bytes / vgm.length * 100, 2),
                encodeMs: round(autoMs),
                verifyOk: okAuto,
                blockSize: eAuto.stats.output.metadataVmr3BlockSize ?? null,
                savedVsDefaultBytes: eDef.stats.output.bytes - eAuto.stats.output.bytes,
                metadataSavedVsDefaultBytes: storedDef - storedAuto,
            },
            vmr3DecodeMedianMs: round(median(vmr3DecodeTimes)),
            runtimeDecodeVmr3MedianMs: round(median(runtimeDecodeTimes)),
            decoderSpeedupVsOfflineLoop: round(median(vmr3DecodeTimes) / Math.max(1e-6, median(runtimeDecodeTimes)), 2),
            decodeMedianIterations: decodeIters,
            vmr3DecodeRawMs: vmr3DecodeTimes.map((v) => round(v)),
            runtimeDecodeVmr3RawMs: runtimeDecodeTimes.map((v) => round(v)),
            parseMedianIterations: parseIters,
            runtimeParseMedianMs: {
                vmt3: round(median(parseTimes.vmt3)),
                vmr3: round(median(parseTimes.vmr3)),
                vmr3Auto: round(median(parseTimes.auto)),
                vmr3OverheadMs: round(median(parseTimes.vmr3) - median(parseTimes.vmt3)),
            },
        };
        report.runtimeParse.assets[asset.name] = report.vmr3.assets[asset.name].runtimeParseMedianMs;
        console.log(`[bench] VMR3 ${asset.name}: meta ${eVmt.stats.output.metadataStoredBytes}→${storedDef} B (auto→${storedAuto} B, saved ${storedDef - storedAuto} B), parse vmt3=${report.vmr3.assets[asset.name].runtimeParseMedianMs.vmt3} ms / vmr3=${report.vmr3.assets[asset.name].runtimeParseMedianMs.vmr3} ms, decode old=${report.vmr3.assets[asset.name].vmr3DecodeMedianMs} ms / new=${report.vmr3.assets[asset.name].runtimeDecodeVmr3MedianMs} ms (${report.vmr3.assets[asset.name].decoderSpeedupVsOfflineLoop}x)`);
    }

    // 6) 相对原型格式/口径对照（AC-1 证据：VGC1 vs .vgm / M1 VGS1+VMS1(gzip)；VTC1 vs RGBA8/PNG/AVIF）
    const M1_CITADEL1024_GZIP_REF = { bytes: 62099119, pctOfVgm: 40.3, source: 'docs/virtual-mesh-codec.md §5（M1 VGS1+VMS1(gzip) 参考体积）' };
    const protoTextures = {};

    for (const sizeEntry of Object.values(report.textures))
    {
        const key = String(sizeEntry.size);

        protoTextures[key] = {
            rawRgbaBytes: sizeEntry.totals.rawRgbaBytes,
            vtc1Bytes: sizeEntry.totals.vtc1Bytes,
            vtc1PctOfRaw: sizeEntry.totals.vtc1RatioPct,
            vtc1CompressionRatio: sizeEntry.totals.vtc1CompressionRatio,
            pngBytes: sizeEntry.totals.pngBytes,
            pngPctOfRaw: round(sizeEntry.totals.pngBytes / sizeEntry.totals.rawRgbaBytes * 100, 3),
            vtc1VsPngSizeRatio: round(sizeEntry.totals.vtc1Bytes / sizeEntry.totals.pngBytes, 3),
            avifBytes: sizeEntry.totals.avifBytes,
            avifPctOfRaw: sizeEntry.totals.avifRatioPct,
            vtc1VsAvifSizeRatio: sizeEntry.totals.vtc1VsAvifSizeRatio,
            vtc1DecodeMs: sizeEntry.totals.vtc1DecodeMs,
            avifDecodeMs: sizeEntry.totals.avifDecodeMs,
            vtc1VsAvifDecodeRatio: sizeEntry.totals.avifDecodeMs ? round(sizeEntry.totals.avifDecodeMs / Math.max(1e-6, sizeEntry.totals.vtc1DecodeMs), 2) : null,
            gpuDirectFullMipBytes: sizeEntry.gpuBytes.directBcFullMip,
            gpuFallbackRgbaFullMipBytes: sizeEntry.gpuBytes.fallbackRgbaFullMip,
            gpuDirectVsFallbackRatio: sizeEntry.gpuBytes.directVsRgbaFullMipRatio,
        };
    }
    const protoVgc = {};

    for (const [name, a] of Object.entries(report.vmr3.assets))
    {
        const entry = {
            inputVgmBytes: a.inputBytes,
            vmt3TotalBytes: a.vmt3.totalBytes,
            vmr3DefaultTotalBytes: a.vmr3Default.totalBytes,
            vmr3DefaultPctOfVgm: a.vmr3Default.totalRatioPct,
            vmr3DefaultMetadataBytes: a.vmr3Default.metadataBytes,
            vmt3MetadataBytes: a.vmt3.metadataBytes,
            metadataVsVmt3Pct: a.vmr3Default.metadataRatioPct,
            vmr3AutoTotalBytes: a.vmr3Auto.totalBytes,
            vmr3AutoBlockSize: a.vmr3Auto.blockSize,
            vmr3AutoSavedBytes: a.vmr3Auto.savedVsDefaultBytes,
            parseVmt3Ms: a.runtimeParseMedianMs.vmt3,
            parseVmr3Ms: a.runtimeParseMedianMs.vmr3,
            parseVmr3OverheadMs: a.runtimeParseMedianMs.vmr3OverheadMs,
        };

        if (name === 'citadel_1024')
        {
            entry.m1Vgs1Vms1GzipRefBytes = M1_CITADEL1024_GZIP_REF.bytes;
            entry.m1Vgs1Vms1GzipRefPctOfVgm = M1_CITADEL1024_GZIP_REF.pctOfVgm;
            entry.m1RefSource = M1_CITADEL1024_GZIP_REF.source;
            entry.vmr3DeltaVsM1Pct = round((a.vmr3Default.totalBytes - M1_CITADEL1024_GZIP_REF.bytes) / M1_CITADEL1024_GZIP_REF.bytes * 100, 2);
            entry.vmr3DeltaVsM1Bytes = a.vmr3Default.totalBytes - M1_CITADEL1024_GZIP_REF.bytes;
        }
        protoVgc[name] = entry;
    }
    report.prototypeComparison = {
        levels: {
            directlyComparable: '同输入/同环境/同口径的开关或编码对照（VGC1 VMT3 vs VMR3 vs auto；VTC1 vs RGBA8/PNG；VWP1 去重开关；直传 BC vs RGBA8 回退）',
            magnitudeOnly: '同源程序化内容但编码器/路径不同的体积/质量对照（VTC1 vs AVIF 4:4:4；Phase B 128² vs Phase C 1K/2K）；VM 公开 AVIF 数字仅作量级参考',
            notComparable: 'VM 真实照片级素材 AVIF 数字（42.92→20.95 MB / −51.2% / 37.5–40 dB / 法线 1.91°）与本批程序化素材、不同编码器/分辨率/硬件计时不可直接横比',
        },
        textures: protoTextures,
        vgc: protoVgc,
    };

    // 7) 合并浏览器 GPU 证据（可选）
    if (args.browserReport && fs.existsSync(args.browserReport))
    {
        try
        {
            report.browser = JSON.parse(fs.readFileSync(args.browserReport, 'utf8'));
            // 证据脱敏：不把本机绝对可执行文件路径写进入库基准 JSON
            if (report.browser.chrome && report.browser.chrome.path) report.browser.chrome.path = path.basename(report.browser.chrome.path);
        }
        catch (err)
        {
            report.browser = { error: `读取浏览器报告失败：${err instanceof Error ? err.message : String(err)}` };
        }
    }

    report.totalWallMs = round(performance.now() - tStart);
    const finalReport = sanitizeValue(report);

    fs.mkdirSync(path.dirname(outJson), { recursive: true });
    fs.writeFileSync(outJson, JSON.stringify(finalReport, null, 2) + '\n');

    // CSV 摘要
    const csvRows = [['section', 'item', 'width', 'height', 'rawBytes', 'vtc1Bytes', 'ratioPct', 'avifBytes', 'avifQuality', 'psnrDb', 'avifPsnrDb', 'normalAngMeanDeg', 'avifNormalAngDeg', 'vtc1EncodeMs', 'vtc1DecodeMs', 'avifEncodeMs', 'avifDecodeMs', 'gpuDirectBaseBytes', 'gpuDirectFullMipBytes', 'gpuFallbackRgbaFullMipBytes']];

    for (const sizeEntry of Object.values(report.textures))
    {
        for (const m of Object.values(sizeEntry.maps))
        {
            csvRows.push([
                'texture', m.id, m.width, m.height, m.rawBytes, m.storedBytes, m.ratioPct,
                m.avif?.bytes ?? '', m.avif?.quality ?? '', m.psnrDb, m.avif?.psnrDb ?? '',
                m.normalAngMeanDeg ?? '', m.avif?.normalAngMeanDeg ?? '',
                m.encodeMs, m.decodeMs, m.avif?.encodeMs ?? '', m.avif?.decodeMs ?? '',
                m.gpuBytes.base, m.gpuBytes.fullMip, m.gpuBytes.fallbackRgbaFullMip,
            ]);
        }
        csvRows.push(['textures-total', `pbr_${sizeEntry.size}`, sizeEntry.size, sizeEntry.size, sizeEntry.rawRgbaBytes, sizeEntry.totals.vtc1Bytes, sizeEntry.totals.vtc1RatioPct, sizeEntry.totals.avifBytes ?? '', '', '', '', '', '', '', '', '', '', sizeEntry.gpuBytes.directBcBase, sizeEntry.gpuBytes.directBcFullMip, sizeEntry.gpuBytes.fallbackRgbaFullMip]);
    }
    if (report.vwp1)
    {
        csvRows.push(['vwp1', 'phasec_1k_world', '', '', report.vwp1.noDedupeBytes, report.vwp1.dedupedBytes, round(report.vwp1.dedupedBytes / report.vwp1.noDedupeBytes * 100, 2), '', '', '', '', '', '', report.vwp1.dedupePackMs, '', '', '', '', '', '']);
    }
    for (const [name, a] of Object.entries(report.vmr3?.assets || {}))
    {
        csvRows.push(['vmr3', name, '', '', a.vmt3.metadataBytes, a.vmr3Default.metadataBytes, a.vmr3Default.metadataRatioPct, '', '', '', '', '', '', a.vmr3Default.encodeMs, a.vmr3DecodeMedianMs, '', '', '', '', '']);
        csvRows.push(['vmr3-auto', name, '', '', a.vmt3.metadataBytes, a.vmr3Auto.metadataBytes, a.vmr3Auto.metadataRatioPct, '', '', '', '', '', '', a.vmr3Auto.encodeMs, a.vmr3DecodeMedianMs, '', '', '', '', '']);
    }
    fs.writeFileSync(outCsv, csvRows.map((r) => r.map((v) => (typeof v === 'string' && v.includes(',') ? `"${v}"` : v)).join(',')).join('\n') + '\n');
    console.log(`[bench] wrote ${outJson} (${fs.statSync(outJson).size} B) and ${outCsv}`);
    console.log(`RESULT=OK totalWallMs=${report.totalWallMs}`);
}

main().catch((err) =>
{
    console.error(err?.stack || err);
    process.exit(1);
});
