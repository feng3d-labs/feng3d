#!/usr/bin/env node
/**
 * #1061 Phase C 验收证据摘要在 CI 可跑的轻量门禁（无 GPU/无浏览器）。
 *
 * 校验：
 * - `docs/benchmarks/1061c-quality-thresholds.json` 结构/格式/预算字段齐全；
 * - `docs/benchmarks/1061c-quality-summary.json` 格式/commit（7-40 位 hex）/verify 全通过且 0 error/
 *   大资产标记不入库/无本机 D:\ 路径与 localhost URL；
 * - 逐项阈值数值判定由 `packages/virtual-mesh/test/qualityThresholds.spec.ts` 覆盖（vitest 进 CI 单测）。
 *
 * 用法：node scripts/check-virtual-mesh-quality-thresholds.mjs [--thresholds <path>] [--summary <path>]
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const args = {};
for (let i = 2; i < process.argv.length; i++)
{
    const k = process.argv[i];
    if (!k.startsWith('--')) continue;
    const next = process.argv[i + 1];
    if (!next || next.startsWith('--')) args[k.slice(2)] = true;
    else { args[k.slice(2)] = next; i++; }
}
const root = resolve(import.meta.dirname, '..');
const thresholdsPath = resolve(root, String(args.thresholds || 'docs/benchmarks/1061c-quality-thresholds.json'));
const summaryPath = resolve(root, String(args.summary || 'docs/benchmarks/1061c-quality-summary.json'));
const failures = [];
const check = (name, pass, detail) =>
{
    if (!pass) failures.push(`${name}: ${detail}`);
    console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ` :: ${detail}` : ''}`);
};

let thresholds;
let summary;
try { thresholds = JSON.parse(readFileSync(thresholdsPath, 'utf8')); }
catch (err) { failures.push(`读取阈值失败：${err}`); }
try { summary = JSON.parse(readFileSync(summaryPath, 'utf8')); }
catch (err) { failures.push(`读取摘要失败：${err}`); }

if (thresholds && summary)
{
    check('thresholds.format', thresholds.format === 'f3d-vm-1061c-quality-thresholds/1', String(thresholds.format));
    check('summary.format', summary.format === 'f3d-vm-1061c-quality-summary/1', String(summary.format));
    check('summary.issue/phase', summary.issue === '#1061' && summary.phase === 'C', `${summary.issue}/${summary.phase}`);
    check('summary.commit', typeof summary.commit === 'string' && /^[0-9a-f]{7,40}$/.test(summary.commit), String(summary.commit));
    check('summary.verify', summary.verify?.failed === 0 && summary.verify?.passed === summary.verify?.total && summary.verify?.zeroErrors === true,
        JSON.stringify(summary.verify));
    check('summary.assets.big.notInRepo', summary.assets?.big?.inRepo === false, String(summary.assets?.big?.inRepo));
    const text = JSON.stringify(summary);
    const drivePrefix = `${String.fromCharCode(68)}:`;
    check('summary.no-local-paths', !text.includes(`${drivePrefix}\\`) && !text.includes(`${drivePrefix}/`) && !text.includes('localhost') && !text.includes('127.0.0.1'),
        '无本机盘符绝对路径与 localhost/127.0.0.1');
    const std = summary.metrics?.standard ?? {};
    const big = summary.metrics?.big ?? {};
    check('summary.standard.required', std.viewport?.length === 2 && std.sourceTriangles === thresholds.standard?.assetSourceTriangles
        && typeof std.fxaaDiffStrongRatio === 'number' && typeof std.msaaMemoryBytes === 'number'
        && typeof std.ssaoMeanAbsDiff === 'number' && typeof std.sharedShadowDiffPixels === 'number'
        && std.mobileChecks === 20 && std.mobileFail === 0, `source=${std.sourceTriangles} mobile=${std.mobileChecks}/${std.mobileFail}`);
    check('summary.big.required', big.sourceTriangles === thresholds.big?.sourceTriangles
        && big.totalClusters === thresholds.big?.totalClusters
        && typeof big.firstFrameMs === 'number' && typeof big.deviceTotalMB === 'number'
        && typeof big.qualityTotalBytes === 'number' && big.triCullOverflow === 0
        && big.shadowMode === 'shared' && big.phaseCFxaa === true && big.phaseCIbl === true && big.phaseCSsao === true,
        `big source=${big.sourceTriangles} overflow=${big.triCullOverflow} shadow=${big.shadowMode}`);
    check('thresholds.budgets', typeof thresholds.standard?.perf?.maxSubmitP95Ms === 'number'
        && typeof thresholds.big?.maxLoadMs === 'number' && typeof thresholds.big?.maxQualityBytes === 'number'
        && typeof thresholds.big?.gpuCpuTolerance === 'number', `maxSubmitP95Ms=${thresholds.standard?.perf?.maxSubmitP95Ms} maxLoadMs=${thresholds.big?.maxLoadMs}`);
}

if (failures.length > 0)
{
    console.error(`RESULT: FAIL (${failures.length} problems)\n- ${failures.join('\n- ')}`);
    process.exit(1);
}
console.log('RESULT: PASS（阈值/摘要结构与证据卫生；逐项数值门禁见 qualityThresholds.spec.ts）');
