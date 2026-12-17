/**
 * #1061 Phase C 自动门禁：阈值文件与证据摘要的结构/数值校验（纯 CPU，CI 可跑无需 GPU）。
 * 真实 GPU 数据由 `virtualMeshQualityPhaseCVerify.mjs --big` 采集；本 spec 守门禁口径不被放松/写坏。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
    evaluatePhaseCBigThresholds,
    evaluatePhaseCEvidence,
    evaluatePhaseCStandardThresholds,
    validatePhaseCSummary,
    validatePhaseCThresholds,
    type PhaseCSummaryFile,
    type PhaseCThresholdsFile,
} from '../src/quality/thresholds';
import {
    computeClusterCullDispatchArgs,
    computeTriCullDispatchArgs,
} from '../src/quality/tri-cull';

const thresholdsPath = fileURLToPath(new URL('../../../docs/benchmarks/1061c-quality-thresholds.json', import.meta.url));
const summaryPath = fileURLToPath(new URL('../../../docs/benchmarks/1061c-quality-summary.json', import.meta.url));
const thresholds = JSON.parse(readFileSync(thresholdsPath, 'utf8')) as PhaseCThresholdsFile;
const summary = JSON.parse(readFileSync(summaryPath, 'utf8')) as PhaseCSummaryFile;

describe('#1061 Phase C 验收阈值与证据摘要门禁（docs/benchmarks/1061c-quality-*.json）', () =>
{
    it('阈值文件结构合法：format/standard/big 数值齐全且预算为正', () =>
    {
        const res = validatePhaseCThresholds(thresholds);

        expect(res.ok, JSON.stringify(res.errors)).toBe(true);
        expect(thresholds.format).toBe('f3d-vm-1061c-quality-thresholds/1');
        expect(thresholds.standard.assetSourceTriangles).toBe(196608);
        expect(thresholds.standard.perf?.maxSubmitP95Ms).toBeGreaterThan(0);
        expect(thresholds.big.sourceTriangles).toBe(12582912);
        expect(thresholds.big.totalClusters).toBe(226443);
        expect(thresholds.big.gpuCpuTolerance).toBeLessThanOrEqual(16);
        expect(thresholds.big.maxLoadMs).toBeGreaterThan(0);
        expect(thresholds.big.maxQualityBytes).toBeGreaterThan(0);
    });

    it('阈值文件校验：错误 format / 缺字段 / 非有限数值被拒绝', () =>
    {
        expect(validatePhaseCThresholds(null).ok).toBe(false);
        expect(validatePhaseCThresholds({ format: 'wrong', standard: {}, big: {} }).ok).toBe(false);
        const bad = JSON.parse(JSON.stringify(thresholds));

        bad.standard.fxaa.maxStrongDiffRatio = Number.NaN;
        delete bad.big.maxQualityBytes;
        const res = validatePhaseCThresholds(bad);

        expect(res.ok).toBe(false);
        expect(res.errors.some((e) => e.includes('maxQualityBytes'))).toBe(true);
    });

    it('证据摘要结构合法且 verify 全通过/零错误', () =>
    {
        const res = validatePhaseCSummary(summary);

        expect(res.ok, JSON.stringify(res.errors)).toBe(true);
        expect(summary.format).toBe('f3d-vm-1061c-quality-summary/1');
        expect(summary.issue).toBe('#1061');
        expect(summary.phase).toBe('C');
        expect(summary.commit).toMatch(/^[0-9a-f]{7,40}$/);
        expect(summary.verify.failed).toBe(0);
        expect(summary.verify.zeroErrors).toBe(true);
        // 证据不含本机盘符绝对路径 / localhost URL（盘符前缀在运行时拼装，避免门禁误扫字面量）
        const text = JSON.stringify(summary);
        const drivePrefix = `${String.fromCharCode(68)}:`;

        expect(text).not.toContain(`${drivePrefix}\\`);
        expect(text).not.toContain(`${drivePrefix}/`);
        expect(text).not.toContain('localhost');
        expect(text).not.toContain('127.0.0.1');
        // 大资产明确标记不入库
        expect((summary.assets as { big?: { inRepo?: boolean } }).big?.inRepo).toBe(false);
    });

    it('标准资产实测指标满足阈值（FXAA/MSAA/IBL/SSAO/共享阴影/间接分发/性能/移动端 20 项）', () =>
    {
        const res = evaluatePhaseCStandardThresholds(thresholds, summary.metrics.standard);

        expect(res.ok, JSON.stringify(res.checks.filter((c) => !c.pass))).toBe(true);
        expect(res.checks.length).toBeGreaterThanOrEqual(15);
        // 间接分发参数与 CPU 期望一致（128 资产：3520 簇 → 55；763 选中簇 → 12）
        expect(summary.metrics.standard.indirectCullArgs).toEqual([...computeClusterCullDispatchArgs(3520)]);
        expect(summary.metrics.standard.indirectTriArgs).toEqual([...computeTriCullDispatchArgs(763)]);
        expect(summary.metrics.standard.triGpuCpuMissing).toBe(0);
        expect(summary.metrics.standard.triGpuCpuExtra).toBe(0);
        expect(summary.metrics.standard.triCullOverflow).toBe(0);
        // 尺度归一化：0.1×/1×/10× 世界半径等比
        expect(summary.metrics.standard.ssaoRadiusWorld1x).toBeGreaterThan(0);
        expect(summary.metrics.standard.ssaoRadiusPxRatio).toBeGreaterThan(0);
        // 移动端 20 项，无 fail（android-vm-issue-7 无真机恒 warn）
        expect(summary.metrics.standard.mobileChecks).toBe(20);
        expect(summary.metrics.standard.mobileFail).toBe(0);
        // 显存分项：MSAA 4× = 1440×840×(8+4)×4 B = 58,060,800 B
        expect(summary.metrics.standard.msaaMemoryBytes).toBe(1440 * 840 * 12 * 4);
    });

    it('10M+ 实测指标满足阈值（加载/显存/GPU 写 DispatchIndirect/可见三角形容差/overflow 0）', () =>
    {
        const res = evaluatePhaseCBigThresholds(thresholds, summary.metrics.big);

        expect(res.ok, JSON.stringify(res.checks.filter((c) => !c.pass))).toBe(true);
        expect(summary.metrics.big.sourceTriangles).toBe(12582912);
        expect(summary.metrics.big.totalClusters).toBe(226443);
        expect(summary.metrics.big.indirectCullArgs).toEqual([...computeClusterCullDispatchArgs(226443)]);
        expect(summary.metrics.big.indirectTriArgs[0]).toBe(Math.ceil(summary.metrics.big.selectedClusters / 64));
        expect(summary.metrics.big.indirectTriArgs[1]).toBe(1);
        expect(summary.metrics.big.indirectTriArgs[2]).toBe(1);
        expect(Math.abs(summary.metrics.big.gpuCpuVisibleDelta)).toBeLessThanOrEqual(16);
        expect(summary.metrics.big.gpuCpuMissingPlusExtra).toBeLessThanOrEqual(16);
        expect(Math.abs(summary.metrics.big.gpuCpuVisibleDelta)).toBeLessThanOrEqual(16);
        expect(summary.metrics.big.triCullVisible).toBeGreaterThan(0);
        expect(summary.metrics.big.triCullVisible).toBeLessThan(summary.metrics.big.triCullInput);
        expect(summary.metrics.big.triCullOverflow).toBe(0);
        expect(summary.metrics.big.phaseCFxaa && summary.metrics.big.phaseCIbl && summary.metrics.big.phaseCSsao).toBe(true);
        expect(summary.metrics.big.shadowMode).toBe('shared');
    });

    it('合并门禁 + 负例：超阈值/溢出/差异过大/缺项必须判失败', () =>
    {
        const ok = evaluatePhaseCEvidence(thresholds, summary);

        expect(ok.ok, JSON.stringify(ok.checks.filter((c) => !c.pass))).toBe(true);
        // 负例 1：FXAA 强差异超阈值
        const badFxaa = JSON.parse(JSON.stringify(summary.metrics.standard));

        badFxaa.fxaaDiffStrongRatio = 0.2;
        expect(evaluatePhaseCStandardThresholds(thresholds, badFxaa).ok).toBe(false);
        // 负例 2：GPU 与 CPU 可见三角形有差异 / overflow > 0
        const badTri = JSON.parse(JSON.stringify(summary.metrics.standard));

        badTri.triGpuCpuMissing = 1;
        expect(evaluatePhaseCStandardThresholds(thresholds, badTri).ok).toBe(false);
        const badOverflow = JSON.parse(JSON.stringify(summary.metrics.standard));

        badOverflow.triCullOverflow = 1;
        expect(evaluatePhaseCStandardThresholds(thresholds, badOverflow).ok).toBe(false);
        // 负例 3：10M+ 加载/显存/间接参数超预算或错误
        const badBig = JSON.parse(JSON.stringify(summary.metrics.big));

        badBig.firstFrameMs = (thresholds.big.maxLoadMs ?? 90000) + 1;
        expect(evaluatePhaseCBigThresholds(thresholds, badBig).ok).toBe(false);
        const badBigArgs = JSON.parse(JSON.stringify(summary.metrics.big));

        badBigArgs.indirectCullArgs = [1, 1, 1];
        expect(evaluatePhaseCBigThresholds(thresholds, badBigArgs).ok).toBe(false);
        const badBigDelta = JSON.parse(JSON.stringify(summary.metrics.big));

        badBigDelta.gpuCpuVisibleDelta = 999;
        expect(evaluatePhaseCBigThresholds(thresholds, badBigDelta).ok).toBe(false);
        // 负例 4：摘要结构缺 verified/commit 非 sha
        expect(validatePhaseCSummary({ ...summary, commit: 'not-a-sha' }).ok).toBe(false);
        expect(validatePhaseCSummary({ ...summary, verify: { passed: 1, failed: 1, total: 2, zeroErrors: true } }).ok).toBe(false);
    });
});
