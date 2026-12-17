import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error 纯 JS 门禁脚本无类型声明（仓库 scripts 门禁的既有模式）
import {
    compareMeasured,
    evaluateMetricThreshold,
    validateBaseline,
} from '../check-virtual-mesh-bench.mjs';

const BASELINE_PATH = resolve(process.cwd(), 'docs/benchmarks/1063-virtual-mesh-bench-baseline.json');

function loadBaseline(): any
{
    return JSON.parse(readFileSync(BASELINE_PATH, 'utf8'));
}

/** 构造一份通过全部硬门禁的合成实测（只包含比较器读取的字段） */
function makeMeasured(baseline: any, overrides: Record<string, unknown> = {}): any
{
    const ref = baseline.referenceRun;
    return {
        format: 'feng3d-vm-bench-m2/1',
        environment: { ...ref.environment },
        asset: { sha256: baseline.hardExpectations.assetSha256, bytes: baseline.hardExpectations.assetBytes },
        metrics: { ...ref.metrics },
        pages: {
            VirtualMeshMetricsDemo: {
                loadInfo: {
                    loadStats: {
                        sourceTriangles: baseline.hardExpectations.metricsSourceTriangles,
                        totalClusters: baseline.hardExpectations.metricsTotalClusters,
                        totalPages: baseline.hardExpectations.metricsTotalPages,
                    },
                },
                verify: { pass: true, parentChildConflicts: 0 },
            },
            VirtualMeshStreamingDemo: {
                streaming: {
                    integrity: { pages: baseline.hardExpectations.streamingPages },
                    asset: { range: { fullResponses: baseline.hardExpectations.streamingRangeFullResponses } },
                    workerMode: baseline.hardExpectations.streamingWorkerMode,
                    controller: { converged: true },
                },
            },
        },
        checks: Array.from({ length: baseline.hardExpectations.minChecks }, (_, i) => ({ name: `check-${i}`, pass: true })),
        summary: { result: 'PASS' },
        ...overrides,
    };
}

describe('virtual-mesh 基准阈值比较器（#1063）', () => {
    it('仓库内基线文件本身通过 validateBaseline，且覆盖三项核心硬门禁常量', () => {
        const baseline = loadBaseline();
        const result = validateBaseline(baseline);
        expect(result.errors).toEqual([]);
        expect(result.ok).toBe(true);
        expect(baseline.hardExpectations.assetSha256).toBe('7c937be174eb659449032be0dd930bdb63c210148eaf7f83332fc12395e12646');
        expect(baseline.hardExpectations.metricsSourceTriangles).toBe(196608);
        expect(Object.keys(baseline.thresholds.perf).length).toBeGreaterThan(0);
    });

    it('阈值公式为 max(baseline × maxRatio, baseline + allowance)', () => {
        expect(evaluateMetricThreshold(10, 100, 2, 5).limit).toBe(200);
        expect(evaluateMetricThreshold(111, 100, 2, 5).limit).toBe(200);
        expect(evaluateMetricThreshold(201, 100, 2, 5).pass).toBe(false);
    });

    it('同环境实测与基线一致时通过（硬门禁 + 性能阈值全部 PASS）', () => {
        const baseline = loadBaseline();
        const result = compareMeasured(makeMeasured(baseline), baseline);
        expect(result.errors).toEqual([]);
        expect(result.ok).toBe(true);
        expect(result.skippedReason).toBeNull();
        expect(result.perf.every((p: any) => p.status === 'PASS')).toBe(true);
    });

    it('性能回归可被发现：超过阈值的指标判 FAIL 并给出指标名', () => {
        const baseline = loadBaseline();
        const measured = makeMeasured(baseline);
        // 把 rafP50 放大到远超阈值
        measured.metrics['VirtualMeshMetricsDemo.rafP50Ms'] = baseline.thresholds.perf['VirtualMeshMetricsDemo.rafP50Ms'].baseline * 100;
        const result = compareMeasured(measured, baseline);
        expect(result.ok).toBe(false);
        expect(result.errors.join('\n')).toContain('VirtualMeshMetricsDemo.rafP50Ms');
        const entry = result.perf.find((p: any) => p.metric === 'VirtualMeshMetricsDemo.rafP50Ms');
        expect(entry.status).toBe('FAIL');
    });

    it('流式整包回退会被硬门禁发现（fullResponses=1 / rangeBytes 超限）', () => {
        const baseline = loadBaseline();
        const measured = makeMeasured(baseline);
        measured.pages.VirtualMeshStreamingDemo.streaming.asset.range.fullResponses = 1;
        // 同时模拟整包传输导致字节数暴涨
        measured.metrics['VirtualMeshStreamingDemo.rangeBytesFetched'] = 1265377;
        const result = compareMeasured(measured, baseline);
        expect(result.ok).toBe(false);
        expect(result.errors.join('\n')).toContain('streaming.fullResponses');
        expect(result.errors.join('\n')).toContain('VirtualMeshStreamingDemo.rangeBytesFetched');
    });

    it('软件渲染环境跳过性能阈值、只判硬门禁（不把 SwiftShader 耗时当性能证据）', () => {
        const baseline = loadBaseline();
        const measured = makeMeasured(baseline);
        measured.environment = { ...measured.environment, software: true, adapterInfo: 'google / swiftshader /  / ' };
        measured.metrics['VirtualMeshMetricsDemo.gpuP50Ms'] = 99;
        const result = compareMeasured(measured, baseline);
        expect(result.skippedReason).toBe('software-renderer');
        expect(result.ok).toBe(true);
        expect(result.perf.every((p: any) => p.status === 'SKIP')).toBe(true);
    });

    it('跨环境（Edge / 不同 GPU）默认跳过性能阈值并说明原因；--enforce-perf 可按参考基线强制判定', () => {
        const baseline = loadBaseline();
        const measured = makeMeasured(baseline);
        measured.environment = { ...measured.environment, browser: { name: 'msedge', version: '159.0.4402.55' } };
        const skipped = compareMeasured(measured, baseline);
        expect(skipped.ok).toBe(true);
        expect(String(skipped.skippedReason)).toContain('cross-env');
        expect(skipped.skippedReason).toContain('browser msedge');

        measured.metrics['VirtualMeshMetricsDemo.rafP50Ms'] = baseline.thresholds.perf['VirtualMeshMetricsDemo.rafP50Ms'].baseline * 100;
        const enforced = compareMeasured(measured, baseline, { enforcePerf: true });
        expect(enforced.ok).toBe(false);
    });

    it('硬门禁不因软件渲染而放松：软件环境里 fullResponses/worker/Mode 仍会失败', () => {
        const baseline = loadBaseline();
        const measured = makeMeasured(baseline);
        measured.environment = { ...measured.environment, software: true, adapterInfo: 'google / swiftshader /  / ' };
        measured.pages.VirtualMeshStreamingDemo.streaming.workerMode = 'main';
        const result = compareMeasured(measured, baseline);
        expect(result.ok).toBe(false);
        expect(result.errors.join('\n')).toContain('streaming.workerMode');
    });

    it('基线防漂移：放宽参数无效、缺中文理由、指标键拼错或 baseline 与参考读数脱节都会失败', () => {
        const baseline = loadBaseline();

        const badRatio = structuredClone(baseline);
        badRatio.thresholds.perf['VirtualMeshMetricsDemo.rafP50Ms'].maxRatio = 0.5;
        expect(validateBaseline(badRatio).errors.join('\n')).toContain('maxRatio');

        const missingNote = structuredClone(baseline);
        missingNote.thresholds.perf['VirtualMeshMetricsDemo.rafP50Ms'].note = '';
        expect(validateBaseline(missingNote).errors.join('\n')).toContain('note');

        const typoKey = structuredClone(baseline);
        typoKey.thresholds.perf['VirtualMeshMetricsDemo.rafP50MsTypo'] = { baseline: 1, maxRatio: 2, allowance: 1, note: '拼写错误指标键' };
        expect(validateBaseline(typoKey).errors.join('\n')).toContain('不是已知指标键');

        const staleBaseline = structuredClone(baseline);
        staleBaseline.thresholds.perf['VirtualMeshMetricsDemo.rafP50Ms'].baseline += 1000;
        expect(validateBaseline(staleBaseline).errors.join('\n')).toContain('不一致');

        const fakeSoftwareRef = structuredClone(baseline);
        fakeSoftwareRef.referenceRun.environment.software = true;
        expect(validateBaseline(fakeSoftwareRef).errors.join('\n')).toContain('必须为 false');
    });

    it('权威基线绑定：拒绝脏工作树/非干净 head/非权威类型（#1063 Phase B 加固）', () => {
        const baseline = loadBaseline();

        const dirtyRef = structuredClone(baseline);
        dirtyRef.referenceRun.workingTreeDirtyAtRun = true;
        expect(validateBaseline(dirtyRef).errors.join('\n')).toContain('workingTreeDirtyAtRun 必须为 false');

        const missingHead = structuredClone(baseline);
        missingHead.referenceRun.gitHeadAtRun = '30b1aeb3d';
        expect(validateBaseline(missingHead).errors.join('\n')).toContain('gitHeadAtRun 必须为 40 位小写 commit sha');

        const referenceKind = structuredClone(baseline);
        referenceKind.baselineKind = 'reference';
        expect(validateBaseline(referenceKind).errors.join('\n')).toContain('baselineKind 必须为 authoritative');

        const badTime = structuredClone(baseline);
        badTime.referenceRun.measuredAt = 'not-a-date';
        expect(validateBaseline(badTime).errors.join('\n')).toContain('measuredAt 必须是有效 ISO 时间');
    });
});
