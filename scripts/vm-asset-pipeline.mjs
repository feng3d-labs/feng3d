#!/usr/bin/env node
/**
 * 虚拟几何离线资产构建链路（M2 #1063 Phase A + Phase B 世界包）：
 *   「编译 vgm-builder（带缓存复用）→ 确定性生成小型资产 → 结构/不变量校验 →
 *     pack-vgc1 打包 → verify-vgc 解码逐页 bit-exact 校验 → 仓库内 citadel_128 全量打包/解码校验 →
 *     确定性生成 VWP1 世界包（world_demo.vwp1 + 4 张 VTC1 贴图）并 verify-vwp1 全量解码校验」
 *
 * 设计目标：CI（ubuntu-latest，系统 g++ + Node 22，无需 npm ci/GPU）与本地 Linux/WSL2 均可重复运行；
 * 大资产不入库，产物写入 `--out` 目录（默认 tmp/vm-asset-pipeline，被 .gitignore 忽略）；
 * GitHub Actions 上缓存编译好的 `vgm-builder`（按 `tools/vgm-builder/**` 哈希做 key），命中则跳过编译。
 *
 * 用法：
 *   node scripts/vm-asset-pipeline.mjs --out tmp/vm-asset-pipeline
 *   node scripts/vm-asset-pipeline.mjs --out tmp/vm-asset-pipeline --builder .ci-cache/vgm-builder
 * 参数：--out <dir>  --builder <path>（不存在则编译到该路径）  --res <N>（small 预设分辨率，默认 32）
 *       --cxx <编译器>（默认 env CXX 或 g++）  --skip-citadel（仅调试用）
 *
 * 许可：feng3d 原创（MIT）。使用的 builder/codec 脚本为仓库既有实现（见 THIRD_PARTY_NOTICES.md）。
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generatePbrSet } from '../tools/vgm-offline/pbr-procedural.mjs';
import {
    VTC1_COLOR_LINEAR, VTC1_COLOR_SRGB, VTC1_ENC_BC1_RGB, VTC1_ENC_BC4X3_RGB, VTC1_ENC_BC5_RG,
    VTC1_SEM_BASE_COLOR, VTC1_SEM_EMISSIVE, VTC1_SEM_NORMAL, VTC1_SEM_ORM, encodeVtc1, verifyVtc1Structure,
} from '../tools/vgm-offline/vtc1.mjs';
import { buildWtx1Bundle, verifyWtx1Structure } from '../tools/vgm-offline/wtx1.mjs';
import { encodePng } from '../tools/vgm-offline/avif-interop.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv)
{
    const out = {};

    for (let i = 0; i < argv.length; i++)
    {
        const key = argv[i];

        if (!key.startsWith('--')) continue;
        const name = key.slice(2);
        const next = argv[i + 1];

        if (next === undefined || next.startsWith('--')) out[name] = true;
        else
        {
            out[name] = next;
            i++;
        }
    }

    return out;
}

const args = parseArgs(process.argv.slice(2));
const outDir = resolve(String(args.out || 'tmp/vm-asset-pipeline'));
const res = Math.max(4, Math.floor(Number(args.res || 32)));
const cxx = String(args.cxx || process.env.CXX || 'g++');
const builderArg = args.builder ? resolve(String(args.builder)) : null;
const skipCitadel = Boolean(args['skip-citadel']);

mkdirSync(outDir, { recursive: true });
const assetDir = join(outDir, 'assets');
mkdirSync(assetDir, { recursive: true });

const SMALL_NAME = `small_${res}`;
const SMALL_VGM = join(assetDir, `${SMALL_NAME}.vgm`);
const SMALL_VGC = join(assetDir, `${SMALL_NAME}.vgc`);
const CITADEL_VGM = join(ROOT, 'packages/feng3d/examples/resources/virtual-mesh/citadel_128.vgm');
const CITADEL_VGC = join(assetDir, 'citadel_128.vgc');
const EXPECTED_CITADEL_VGM_SHA256 = '7c937be174eb659449032be0dd930bdb63c210148eaf7f83332fc12395e12646';
// #1060 Phase B（VGC1 v1.1，默认 metadataCodec=auto → VMR3 元数据熵压缩）citadel_128 期望产物；
// Phase A v1.0（metadataCodec=vmt3）另保留兼容性回归校验（--metadata-codec vmt3）。
const EXPECTED_CITADEL_VGC_BYTES = 1254817;
const EXPECTED_CITADEL_VGC_SHA256 = '9dcca53a7cc0737feaca54aca6ba29d3321f79faa17faccf371211919f0f2750';
const EXPECTED_CITADEL_VGC_V10_BYTES = 1265377;
const EXPECTED_CITADEL_VGC_V10_SHA256 = '1841d6c9d971c89f57e3f98e5248b9e8facc1f54279a57514a697317f8dd9a8b';
// #1063 Phase B：确定性 VWP1 世界包（3 个小型 VGM 夹具 → VGC1 + 4 张程序化 VTC1 → world_demo.vwp1），
// 与仓库 resources/virtual-mesh/world/ 逐字节一致（CI 资产作业产出 → artifact → e2e 浏览器加载）。
const EXPECTED_WORLD_BYTES = 92480;
const EXPECTED_WORLD_SHA256 = '576078323fd7b434660d67a95cae4dbe4b4f52a4fdd735c758b754be7ebd18e9';
const WORLD_DIR = join(outDir, 'world');
const WORLD_VWP1 = join(WORLD_DIR, 'world_demo.vwp1');

const logLines = [];
const commands = [];
const timings = {};
const checks = [];

/**
 * 证据路径脱敏（#1063 Phase B）：报告/日志会作为 CI artifact 与 pr-screenshots 证据公开，
 * 不保留本机/runner 绝对路径（仓库根替换为 <repo>，Windows 盘符与 POSIX 绝对路径替换为 <local-path>）。
 */
function sanitizeText(text)
{
    let s = String(text);

    s = s.split(ROOT).join('<repo>');
    s = s.replace(/(?<![A-Za-z])[A-Za-z]:[\\/][^\s"'`,;)]*/g, '<local-path>');
    s = s.replace(/(?<![A-Za-z0-9_.-])\/(?:home|Users|tmp|var|mnt|private)\/[^\s"'`,;)]*/g, '<local-path>');

    return s;
}

function log(...parts)
{
    const line = sanitizeText(parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' '));

    logLines.push(line);
    console.log(line);
}

function round(n, digits = 1)
{
    return Number.isFinite(n) ? Number(n.toFixed(digits)) : null;
}

function sha256File(file)
{
    return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function check(name, pass, detail)
{
    checks.push({ name, pass: Boolean(pass), detail: detail === undefined ? null : detail });
    log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? ` :: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
}

function run(cmd, cmdArgs, label, opts = {})
{
    const t0 = performance.now();
    const result = spawnSync(cmd, cmdArgs, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
    const ms = performance.now() - t0;
    commands.push({ label, command: sanitizeText([cmd, ...cmdArgs].join(' ')), elapsedMs: round(ms), status: result.status });

    if (result.error) log(`[${label}] spawn error: ${result.error.message}`);
    if (result.status !== 0)
    {
        log(`[${label}] exit=${result.status} elapsed=${round(ms)}ms`);
        log((result.stdout || '').slice(-2000));
        log((result.stderr || '').slice(-2000));
        throw new Error(`${label} 失败（exit=${result.status}）`);
    }
    log(`[${label}] OK elapsed=${round(ms)}ms`);

    return { ms, stdout: result.stdout || '', stderr: result.stderr || '' };
}

const startedAt = new Date().toISOString();
const totalStart = performance.now();
let gitHead = null;
let workingTreeDirtyAtRun = null;
try
{
    const r = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' });
    if (r.status === 0) gitHead = r.stdout.trim();
    const s = spawnSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' });
    if (s.status === 0) workingTreeDirtyAtRun = s.stdout.trim().length > 0;
}
catch
{
    // git 不可用时忽略
}

// ---------------------------------------------------------------------------
// 1) 编译 / 复用 vgm-builder（缓存策略：传入已缓存的 --builder 路径则跳过编译）
// ---------------------------------------------------------------------------
const builderPath = builderArg || join(outDir, 'vgm-builder');
let builderCacheHit = false;
let compileMs = null;
let builderVersion = null;

if (existsSync(builderPath) && statSync(builderPath).size > 0)
{
    builderCacheHit = true;
    log(`[builder] cache hit: ${builderPath}`);
}
else
{
    mkdirSync(dirname(builderPath), { recursive: true });
    const versionResult = spawnSync(cxx, ['--version'], { encoding: 'utf8' });
    builderVersion = (versionResult.stdout || '').split('\n')[0] || null;
    log(`[builder] compiling with ${cxx} -> ${builderPath}`);
    const compile = run(cxx, [
        '-O3', '-std=c++20', '-fopenmp', '-Wall', '-Wextra',
        join(ROOT, 'tools/vgm-builder/main.cpp'), '-o', builderPath,
    ], 'compile-vgm-builder');
    compileMs = compile.ms;
    check('builder.compiled', existsSync(builderPath), `bytes=${existsSync(builderPath) ? statSync(builderPath).size : 0}`);
}
timings.compileMs = round(compileMs);

// ---------------------------------------------------------------------------
// 2) 小型确定性资产：连续两次构建逐字节一致 + 结构校验 + DAG 不变量
// ---------------------------------------------------------------------------
const buildArgs = ['--preset', 'small', '--res', String(res)];
const smallBuildMs0 = performance.now();
run(builderPath, [...buildArgs, '--out', SMALL_VGM], 'build-small-run1');
const SMALL_VGM_RUN2 = join(assetDir, `${SMALL_NAME}.run2.vgm`);
run(builderPath, [...buildArgs, '--out', SMALL_VGM_RUN2], 'build-small-run2');
timings.smallBuildMs = round(performance.now() - smallBuildMs0);

const smallSha1 = sha256File(SMALL_VGM);
const smallSha2 = sha256File(SMALL_VGM_RUN2);
const smallDeterministic = smallSha1 === smallSha2 && readFileSync(SMALL_VGM).equals(readFileSync(SMALL_VGM_RUN2));
rmSync(SMALL_VGM_RUN2, { force: true });
check('small.deterministic', smallDeterministic, `sha256=${smallSha1} bytes=${statSync(SMALL_VGM).size} preset=small res=${res}`);

const smallVerify = run(process.execPath, [join(ROOT, 'tools/vgm-offline/verify-vgm.mjs'), SMALL_VGM], 'verify-vgm-small');
check('small.verify-vgm', smallVerify.stdout.includes('RESULT=OK'), smallVerify.stdout.trim().split('\n').slice(-1)[0] ?? '');
const smallInvariants = run(process.execPath, [join(ROOT, 'tools/vgm-offline/verify-vgm-invariants.mjs'), SMALL_VGM], 'verify-vgm-invariants-small');
check('small.verify-vgm-invariants', smallInvariants.stdout.includes('RESULT=OK'), smallInvariants.stdout.trim().split('\n').slice(-1)[0] ?? '');

// ---------------------------------------------------------------------------
// 3) pack-vgc1 → verify-vgc --decode → 再次打包比对确定性
// ---------------------------------------------------------------------------
const smallManifest = join(assetDir, `${SMALL_NAME}.vgc.manifest.json`);
const smallStats = join(assetDir, `${SMALL_NAME}.vgc.stats.json`);
const smallPackMs0 = performance.now();
run(process.execPath, [
    join(ROOT, 'tools/vgm-offline/pack-vgc1.mjs'),
    '--vgm', SMALL_VGM, '--out', SMALL_VGC, '--id', SMALL_NAME,
    '--pages-per-slice', '4', '--verify', '--manifest', smallManifest, '--stats', smallStats,
], 'pack-vgc1-small');
timings.smallPackMs = round(performance.now() - smallPackMs0);

const SMALL_VGC_RUN2 = join(assetDir, `${SMALL_NAME}.run2.vgc`);
run(process.execPath, [
    join(ROOT, 'tools/vgm-offline/pack-vgc1.mjs'),
    '--vgm', SMALL_VGM, '--out', SMALL_VGC_RUN2, '--id', SMALL_NAME, '--pages-per-slice', '4',
], 'pack-vgc1-small-run2');
const smallVgcDeterministic = sha256File(SMALL_VGC) === sha256File(SMALL_VGC_RUN2);
rmSync(SMALL_VGC_RUN2, { force: true });
check('small.vgc.deterministic', smallVgcDeterministic, `sha256=${sha256File(SMALL_VGC)} bytes=${statSync(SMALL_VGC).size}`);

const smallVgcVerifyMs0 = performance.now();
const smallVgcVerify = run(process.execPath, [
    join(ROOT, 'tools/vgm-offline/verify-vgc.mjs'), SMALL_VGC, '--vgm', SMALL_VGM, '--decode',
], 'verify-vgc-small-decode');
timings.smallVgcVerifyMs = round(performance.now() - smallVgcVerifyMs0);
check('small.verify-vgc-decode', smallVgcVerify.stdout.includes('RESULT=OK'), smallVgcVerify.stdout.trim().split('\n').slice(-1)[0] ?? '');

// ---------------------------------------------------------------------------
// 4) 仓库内预览资产 citadel_128.vgm：打包 → 结构/解码逐页 bit-exact 校验（固定字节/sha256）
// ---------------------------------------------------------------------------
let citadelVgc = null;
if (!skipCitadel)
{
    check('citadel128.source-sha256', existsSync(CITADEL_VGM) && sha256File(CITADEL_VGM) === EXPECTED_CITADEL_VGM_SHA256,
        existsSync(CITADEL_VGM) ? `sha256=${sha256File(CITADEL_VGM)} bytes=${statSync(CITADEL_VGM).size}` : 'missing');
    if (existsSync(CITADEL_VGM))
    {
        const citeInv = run(process.execPath, [join(ROOT, 'tools/vgm-offline/verify-vgm-invariants.mjs'), CITADEL_VGM], 'verify-vgm-invariants-citadel128');
        check('citadel128.verify-vgm-invariants', citeInv.stdout.includes('RESULT=OK'), citeInv.stdout.trim().split('\n').slice(-1)[0] ?? '');

        const citadelManifest = join(assetDir, 'citadel_128.vgc.manifest.json');
        const citadelStats = join(assetDir, 'citadel_128.vgc.stats.json');
        const citadelPackMs0 = performance.now();
        run(process.execPath, [
            join(ROOT, 'tools/vgm-offline/pack-vgc1.mjs'),
            '--vgm', CITADEL_VGM, '--out', CITADEL_VGC, '--id', 'citadel_128',
            '--pages-per-slice', '4', '--verify', '--manifest', citadelManifest, '--stats', citadelStats,
        ], 'pack-vgc1-citadel128');
        timings.citadelPackMs = round(performance.now() - citadelPackMs0);

        const citadelVgcBytes = statSync(CITADEL_VGC).size;
        const citadelVgcSha = sha256File(CITADEL_VGC);
        check('citadel128.vgc.bytes', citadelVgcBytes === EXPECTED_CITADEL_VGC_BYTES, `bytes=${citadelVgcBytes} expected=${EXPECTED_CITADEL_VGC_BYTES}`);
        check('citadel128.vgc.sha256', citadelVgcSha === EXPECTED_CITADEL_VGC_SHA256, `sha256=${citadelVgcSha}`);

        // #1060 Phase B 兼容性：--metadata-codec vmt3 仍输出 Phase A v1.0 逐字节一致产物
        const citadelV10 = join(assetDir, 'citadel_128_v10.vgc');
        const citadelV10Manifest = join(assetDir, 'citadel_128_v10.vgc.manifest.json');

        run(process.execPath, [
            join(ROOT, 'tools/vgm-offline/pack-vgc1.mjs'),
            '--vgm', CITADEL_VGM, '--out', citadelV10, '--id', 'citadel_128',
            '--pages-per-slice', '4', '--metadata-codec', 'vmt3', '--manifest', citadelV10Manifest,
        ], 'pack-vgc1-citadel128-v10');
        const citadelV10Bytes = statSync(citadelV10).size;
        const citadelV10Sha = sha256File(citadelV10);

        check('citadel128.v10.bytes', citadelV10Bytes === EXPECTED_CITADEL_VGC_V10_BYTES, `bytes=${citadelV10Bytes} expected=${EXPECTED_CITADEL_VGC_V10_BYTES}`);
        check('citadel128.v10.sha256', citadelV10Sha === EXPECTED_CITADEL_VGC_V10_SHA256, `sha256=${citadelV10Sha}`);

        const citadelVerifyMs0 = performance.now();
        const citadelVerify = run(process.execPath, [
            join(ROOT, 'tools/vgm-offline/verify-vgc.mjs'), CITADEL_VGC, '--vgm', CITADEL_VGM, '--decode',
        ], 'verify-vgc-citadel128-decode');
        timings.citadelVgcVerifyMs = round(performance.now() - citadelVerifyMs0);
        check('citadel128.verify-vgc-decode', citadelVerify.stdout.includes('RESULT=OK'), citadelVerify.stdout.trim().split('\n').slice(-1)[0] ?? '');

        citadelVgc = { file: `assets/${basename(CITADEL_VGC)}`, bytes: citadelVgcBytes, sha256: citadelVgcSha };
    }
}

// ---------------------------------------------------------------------------
// 4b) 确定性 VWP1 世界包（#1063 Phase B：资产构建 → artifact → e2e 浏览器运行）
// ---------------------------------------------------------------------------
let worldArtifact = null;
{
    rmSync(WORLD_DIR, { recursive: true, force: true });
    const worldStart = performance.now();
    run(process.execPath, [join(ROOT, 'tools/vgm-offline/make-world-demo.mjs'), '--out', WORLD_DIR, '--verify'], 'make-world-demo');
    timings.worldBuildMs = round(performance.now() - worldStart);

    if (existsSync(WORLD_VWP1))
    {
        const worldBytes = statSync(WORLD_VWP1).size;
        const worldSha = sha256File(WORLD_VWP1);
        check('world.vwp1.bytes', worldBytes === EXPECTED_WORLD_BYTES, `bytes=${worldBytes} expected=${EXPECTED_WORLD_BYTES}`);
        check('world.vwp1.sha256', worldSha === EXPECTED_WORLD_SHA256, `sha256=${worldSha} expected=${EXPECTED_WORLD_SHA256}`);
        const expectedFiles = ['world_demo.vwp1', 'world_demo.manifest.json', 'world_demo.build.json', 'pbr_baseColor.vtc1', 'pbr_normal.vtc1', 'pbr_orm.vtc1', 'pbr_emissive.vtc1'];
        const missing = expectedFiles.filter((f) => !existsSync(join(WORLD_DIR, f)));
        check('world.files', missing.length === 0, missing.length ? `missing=${missing.join(',')}` : `files=${expectedFiles.length}`);
        const worldVerifyStart = performance.now();
        const worldVerify = run(process.execPath, [join(ROOT, 'tools/vgm-offline/verify-vwp1.mjs'), WORLD_VWP1], 'verify-vwp1');
        timings.worldVerifyMs = round(performance.now() - worldVerifyStart);
        check('world.verify-vwp1', worldVerify.stdout.includes('RESULT=OK'), worldVerify.stdout.trim().split('\n').slice(-1)[0] ?? '');
        worldArtifact = {
            dir: 'world',
            file: 'world/world_demo.vwp1',
            bytes: worldBytes,
            sha256: worldSha,
            manifest: 'world/world_demo.manifest.json',
            build: 'world/world_demo.build.json',
            files: expectedFiles,
            textures: 4,
            instances: 3,
        };
    }
    else
    {
        check('world.vwp1.exists', false, 'world_demo.vwp1 未生成');
    }
}

// ---------------------------------------------------------------------------
// 4c) Phase C 贴图管线最小回归（#1060 Phase C）：64² 程序化 PBR → VTC1 4 通道 → WTX1 世界贴图包
//     （纯 JS/零 npm 依赖；大尺寸 1K/2K 与 AVIF 评估由 scripts/bench-virtual-mesh-textures-phasec.mjs
//      与 scripts/verify-virtual-mesh-textures-phasec.mjs 在本地/GPU 环境执行，不入 CI 常规链路）
// ---------------------------------------------------------------------------
let phaseCTextures;
{
    const texDir = join(outDir, 'textures');

    rmSync(texDir, { recursive: true, force: true });
    mkdirSync(texDir, { recursive: true });
    const t0 = performance.now();
    const texSize = 64;
    const maps = generatePbrSet(texSize);
    const defs = [
        { name: 'baseColor', semantic: VTC1_SEM_BASE_COLOR, encoding: VTC1_ENC_BC1_RGB, colorSpace: VTC1_COLOR_SRGB },
        { name: 'normal', semantic: VTC1_SEM_NORMAL, encoding: VTC1_ENC_BC5_RG, colorSpace: VTC1_COLOR_LINEAR },
        { name: 'orm', semantic: VTC1_SEM_ORM, encoding: VTC1_ENC_BC4X3_RGB, colorSpace: VTC1_COLOR_LINEAR },
        { name: 'emissive', semantic: VTC1_SEM_EMISSIVE, encoding: VTC1_ENC_BC1_RGB, colorSpace: VTC1_COLOR_SRGB },
    ];
    const entries = [];
    const vtcStats = {};
    let vtcOk = true;

    for (const def of defs)
    {
        const enc = encodeVtc1(maps[def.name], texSize, texSize, { encoding: def.encoding, semantic: def.semantic, colorSpace: def.colorSpace });

        if (!verifyVtc1Structure(enc.buffer).ok) vtcOk = false;
        entries.push({ url: `textures/pbr_${def.name}.vtc1`, mime: 'application/x-vtc1', bytes: enc.buffer });
        vtcStats[def.name] = { bytes: enc.buffer.length, sha256: enc.stats.sha256, ratioPct: round(enc.stats.ratio * 100, 2) };
    }
    const png = encodePng(maps.baseColor, texSize, texSize);

    entries.push({ url: 'textures/pbr_baseColor.png', mime: 'image/png', bytes: png });
    const bundle = buildWtx1Bundle(entries);
    const wtx1Path = join(texDir, 'phasec_textures_64.wtx1');

    writeFileSync(wtx1Path, bundle.buffer);
    const vr = verifyWtx1Structure(bundle.buffer);
    const roundtrip = vr.ok && bundle.stats.entryCount === entries.length && entries.every((e, i) => bundle.stats.entries[i].url === e.url && bundle.stats.entries[i].bytes === e.bytes.length);

    check('phasec.vtc1.4maps', vtcOk && entries.length === 5, `vtc1=${vtcStats.baseColor.bytes + vtcStats.normal.bytes + vtcStats.orm.bytes + vtcStats.emissive.bytes} B`);
    check('phasec.wtx1.verify', vr.ok, `bytes=${bundle.buffer.length} entries=${bundle.stats.entryCount} data=${bundle.stats.dataBytes} crc32=${bundle.stats.crc32}`);
    check('phasec.wtx1.roundtrip', roundtrip, `entries=${bundle.stats.entries.map((e) => `${e.url}:${e.bytes}`).join(',')}`);
    phaseCTextures = {
        dir: 'textures',
        file: 'textures/phasec_textures_64.wtx1',
        bytes: bundle.buffer.length,
        sha256: bundle.stats.crc32 !== undefined ? sha256File(wtx1Path) : null,
        textures: vtcStats,
        pngBytes: png.length,
        timingsMs: round(performance.now() - t0),
    };
}

// ---------------------------------------------------------------------------
// 5) 报告
// ---------------------------------------------------------------------------
timings.totalMs = round(performance.now() - totalStart);
const failed = checks.filter((c) => !c.pass);
const report = {
    format: 'feng3d-vm-asset-pipeline/1',
    issue: '#1063',
    meta: {
        script: 'scripts/vm-asset-pipeline.mjs',
        startedAt,
        finishedAt: new Date().toISOString(),
        gitHead,
        workingTreeDirtyAtRun,
        command: sanitizeText(`node scripts/vm-asset-pipeline.mjs ${process.argv.slice(2).join(' ')}`.trim()),
    },
    builder: {
        path: basename(builderPath),
        externalPathProvided: Boolean(builderArg),
        cacheHit: builderCacheHit,
        compileMs: round(compileMs),
        cxx: builderCacheHit ? null : cxx,
        version: builderVersion,
    },
    timings,
    artifacts: {
        smallVgm: { file: `assets/${SMALL_NAME}.vgm`, bytes: statSync(SMALL_VGM).size, sha256: smallSha1, deterministic: smallDeterministic, preset: 'small', res },
        smallVgc: { file: `assets/${SMALL_NAME}.vgc`, bytes: statSync(SMALL_VGC).size, sha256: sha256File(SMALL_VGC), deterministic: smallVgcDeterministic },
        citadel128Vgc: citadelVgc,
        world: worldArtifact,
        phaseCTextures,
    },
    checks,
    summary: { passed: checks.length - failed.length, total: checks.length, result: failed.length === 0 ? 'PASS' : 'FAIL' },
    commands,
    log: logLines,
};
writeFileSync(join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
writeFileSync(join(outDir, 'run.log'), `${logLines.join('\n')}\n`);

log(`RESULT: ${report.summary.result} (${report.summary.passed}/${report.summary.total} checks), total=${timings.totalMs} ms, report=${join(outDir, 'report.json')}`);
process.exitCode = failed.length === 0 ? 0 : 1;
