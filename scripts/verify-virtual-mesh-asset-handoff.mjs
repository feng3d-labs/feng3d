#!/usr/bin/env node
/**
 * 虚拟几何「资产构建 → artifact → 浏览器 e2e」交接校验（M2 #1063 Phase B）。
 *
 * 用法：
 *   node scripts/verify-virtual-mesh-asset-handoff.mjs --dir tmp/vm-asset-artifact
 *       离线校验 virtual-mesh-assets job 上传的 artifact：report 通过、所有产物字节/sha256 与 report
 *       一致、世界包 verify-vwp1 解码通过、citadel_128.vgc verify-vgc --decode 与仓库源 VGM 逐页 bit-exact、
 *       证据文本无本机/runner 绝对路径残留。
 *   参数：
 *     --dir <dir>             artifact 解压目录（默认 tmp/vm-asset-artifact）
 *     --expect-head <sha>     断言 report.meta.gitHead === <sha>（CI 传 github.sha，验证干净 checkout 绑定）
 *     --require-clean         断言 report.meta.workingTreeDirtyAtRun === false（权威资产证据来自干净工作树）
 *     --prepare-e2e           把 artifact 资产/世界包复制到 examples resources 供浏览器 e2e 加载
 *                             （ci-artifact-world/ 与 ci-artifact-citadel_128.vgc；不入库，结束用 --cleanup 清理）
 *     --cleanup               删除 --prepare-e2e 写入的临时文件
 *     --json <path>           写出 JSON 校验摘要
 *
 * 纯 Node（零 npm 依赖、无需 GPU），供 CI `virtual-mesh-e2e` job 在浏览器 e2e 前执行；
 * 浏览器侧由 `e2e/virtualMeshHandoff.spec.ts` 通过 `VM_E2E_HANDOFF_ARTIFACT_DIR` 读取同一 artifact。
 * 许可：feng3d 原创（MIT）。
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RESOURCES_ASSETS = join(ROOT, 'packages/feng3d/examples/resources/virtual-mesh');
const E2E_WORLD_DIR = join(RESOURCES_ASSETS, 'ci-artifact-world');
const E2E_VGC_FILE = join(RESOURCES_ASSETS, 'ci-artifact-citadel_128.vgc');
const CITADEL_VGM = join(RESOURCES_ASSETS, 'citadel_128.vgm');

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
const artifactDir = resolve(ROOT, String(args.dir || 'tmp/vm-asset-artifact'));

function sha256File(file)
{
    return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function runNode(scriptRel, scriptArgs)
{
    const result = spawnSync(process.execPath, [join(ROOT, scriptRel), ...scriptArgs], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

    return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

function cleanupE2eCopies()
{
    rmSync(E2E_WORLD_DIR, { recursive: true, force: true });
    rmSync(E2E_VGC_FILE, { force: true });
}

if (args.cleanup)
{
    cleanupE2eCopies();
    console.log('✅ 已清理 examples resources 下的临时 CI 构建产物（ci-artifact-world/、ci-artifact-citadel_128.vgc）');
    process.exit(0);
}

const checks = [];

function check(name, pass, detail)
{
    checks.push({ name, pass: Boolean(pass), detail: detail === undefined ? null : String(detail) });
    console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? ` :: ${detail}` : ''}`);
}

function fileRecord(dir, rel)
{
    const abs = join(dir, rel);
    if (!existsSync(abs)) return null;

    return { bytes: statSync(abs).size, sha256: sha256File(abs) };
}

if (args['prepare-e2e'])
{
    const reportPath = join(artifactDir, 'report.json');
    if (!existsSync(reportPath))
    {
        console.error(`❌ artifact report.json 不存在：${reportPath}`);
        process.exit(1);
    }
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    const world = report.artifacts?.world;
    const vgc = report.artifacts?.citadel128Vgc;
    if (!world || !vgc)
    {
        console.error('❌ report.artifacts 缺少 world / citadel128Vgc');
        process.exit(1);
    }
    cleanupE2eCopies();
    mkdirSync(E2E_WORLD_DIR, { recursive: true });
    for (const rel of world.files || [])
    {
        copyFileSync(join(artifactDir, world.dir || 'world', rel), join(E2E_WORLD_DIR, rel));
    }
    copyFileSync(join(artifactDir, vgc.file), E2E_VGC_FILE);
    const worldSha = sha256File(join(E2E_WORLD_DIR, basename(world.file)));
    const vgcSha = sha256File(E2E_VGC_FILE);
    if (worldSha !== world.sha256 || vgcSha !== vgc.sha256)
    {
        console.error(`❌ 交接复制后 sha256 不一致：world=${worldSha} vgc=${vgcSha}`);
        process.exit(1);
    }
    console.log(`✅ 已准备浏览器 e2e 加载的 CI 构建产物：world=${world.sha256.slice(0, 12)}… vgc=${vgc.sha256.slice(0, 12)}…`);
    process.exit(0);
}

// ---- 离线校验 ----
const reportPath = join(artifactDir, 'report.json');
const runLogPath = join(artifactDir, 'run.log');
const reportExists = existsSync(reportPath);
check('artifact.report.exists', reportExists, reportExists ? `${statSync(reportPath).size} B` : 'missing');

let report = null;
if (reportExists)
{
    try
    {
        report = JSON.parse(readFileSync(reportPath, 'utf8'));
        check('artifact.report.format', report.format === 'feng3d-vm-asset-pipeline/1', String(report.format));
    }
    catch (e)
    {
        check('artifact.report.json', false, e instanceof Error ? e.message : String(e));
    }
}

if (report)
{
    check('artifact.report.result', report.summary?.result === 'PASS' && report.summary?.passed === report.summary?.total,
        `result=${report.summary?.result} passed=${report.summary?.passed}/${report.summary?.total}`);
    const failedChecks = Array.isArray(report.checks) ? report.checks.filter((c) => !c.pass) : [];
    check('artifact.report.checks', failedChecks.length === 0 && Array.isArray(report.checks) && report.checks.length > 0,
        failedChecks.length ? `failed=${failedChecks.map((c) => c.name).join(',')}` : `checks=${report.checks?.length ?? 0}`);
    check('artifact.meta.gitHead', /^[0-9a-f]{40}$/.test(String(report.meta?.gitHead ?? '')), String(report.meta?.gitHead));
    if (args['require-clean'])
    {
        check('artifact.meta.workingTreeDirtyAtRun', report.meta?.workingTreeDirtyAtRun === false, String(report.meta?.workingTreeDirtyAtRun));
    }
    if (args['expect-head'])
    {
        check('artifact.meta.gitHead.matches-ci-sha', report.meta?.gitHead === String(args['expect-head']),
            `report=${report.meta?.gitHead} ci=${String(args['expect-head'])}`);
    }

    const artifacts = report.artifacts || {};
    const expected = [
        ['smallVgm', artifacts.smallVgm],
        ['smallVgc', artifacts.smallVgc],
        ['citadel128Vgc', artifacts.citadel128Vgc],
        ['world', artifacts.world ? { file: artifacts.world.file, bytes: artifacts.world.bytes, sha256: artifacts.world.sha256 } : null],
    ];
    for (const [label, entry] of expected)
    {
        if (!entry) { check(`artifact.${label}.record`, false, 'report 缺少记录'); continue; }
        const rec = fileRecord(artifactDir, entry.file);
        const ok = Boolean(rec) && rec.bytes === entry.bytes && rec.sha256 === entry.sha256;
        check(`artifact.${label}.sha256`, ok, rec ? `bytes=${rec.bytes} sha256=${rec.sha256}` : `missing ${entry.file}`);
    }

    const world = artifacts.world;
    if (world)
    {
        const worldDir = join(artifactDir, world.dir || 'world');
        const missingFiles = (world.files || []).filter((f) => !existsSync(join(worldDir, f)));
        check('artifact.world.files', missingFiles.length === 0 && (world.files || []).length >= 7,
            missingFiles.length ? `missing=${missingFiles.join(',')}` : `files=${(world.files || []).length}`);
        if (existsSync(join(artifactDir, world.file)))
        {
            const res = runNode('tools/vgm-offline/verify-vwp1.mjs', [join(artifactDir, world.file)]);
            check('artifact.world.verify-vwp1', res.status === 0 && res.stdout.includes('RESULT=OK'),
                res.stdout.includes('RESULT=OK') ? 'RESULT=OK（含内嵌 VGC1/VTC1 解码）' : (res.stderr || res.stdout).slice(-300));
        }
    }
    const citadelVgc = artifacts.citadel128Vgc;
    if (citadelVgc && existsSync(join(artifactDir, citadelVgc.file)) && existsSync(CITADEL_VGM))
    {
        const res = runNode('tools/vgm-offline/verify-vgc.mjs', [join(artifactDir, citadelVgc.file), '--vgm', CITADEL_VGM, '--decode']);
        check('artifact.citadel128.verify-vgc-decode', res.status === 0 && res.stdout.includes('RESULT=OK'),
            res.stdout.includes('RESULT=OK') ? 'RESULT=OK（与仓库源 VGM 逐页 bit-exact）' : (res.stderr || res.stdout).slice(-300));
    }

    // 证据路径清洗：报告/日志（公开 artifact）不得残留本机/runner 绝对路径
    const publicText = [JSON.stringify(report), existsSync(runLogPath) ? readFileSync(runLogPath, 'utf8') : ''].join('\n');
    const winPath = /(?<![A-Za-z])[A-Za-z]:\\[^\s"',]*/.test(publicText);
    const posixPath = /(?<![A-Za-z0-9_.-])\/(?:home|Users|tmp|var|mnt|private)\/[^\s"',]*/.test(publicText);
    check('artifact.evidence.no-absolute-paths', !winPath && !posixPath, `windows=${winPath} posix=${posixPath}`);
    check('artifact.runLog.exists', existsSync(runLogPath) && statSync(runLogPath).size > 0, existsSync(runLogPath) ? `${statSync(runLogPath).size} B` : 'missing');
}

const failed = checks.filter((c) => !c.pass);
if (args.json)
{
    writeFileSync(resolve(ROOT, String(args.json)), `${JSON.stringify({ dir: artifactDir.replaceAll('\\', '/'), checks, summary: { passed: checks.length - failed.length, total: checks.length, result: failed.length ? 'FAIL' : 'PASS' } }, null, 2)}\n`);
}
console.log(`RESULT: ${failed.length === 0 ? 'PASS' : 'FAIL'} (${checks.length - failed.length}/${checks.length} checks)`);
process.exitCode = failed.length === 0 ? 0 : 1;
