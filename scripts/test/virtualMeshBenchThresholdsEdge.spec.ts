/**
 * #1065 Phase B —— 虚拟几何基准比较器/门禁脚本边界（#1063 Phase A 已合并对象）：
 * 补充 `virtualMeshBenchThresholds.spec.ts`（9 条）之外的：
 * - `evaluateMetricThreshold` 公式/边界；
 * - `validateBaseline` 结构缺项/类型/非法值的逐项错误累积；
 * - `compareMeasured` 硬门禁失败分支、性能阈值缺失/超限/软件环境 enforcePerf；
 * - `check-virtual-mesh-bench.mjs` CLI（--help/未知参数/缺值/缺文件/坏 JSON/合法/失败/--json 输出）。
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error 纯 JS 门禁脚本无类型声明（仓库 scripts 门禁的既有模式）
import {
    compareMeasured,
    evaluateMetricThreshold,
    validateBaseline,
} from '../check-virtual-mesh-bench.mjs';

const SCRIPT_PATH = resolve(process.cwd(), 'scripts/check-virtual-mesh-bench.mjs');
const BASELINE_PATH = resolve(process.cwd(), 'docs/benchmarks/1063-virtual-mesh-bench-baseline.json');

function loadBaseline(): any
{
    return JSON.parse(readFileSync(BASELINE_PATH, 'utf8'));
}

function makeMeasured(baseline: any, overrides: Record<string, unknown> = {}): any
{
    const ref = baseline.referenceRun;
    const measured: any = {
        format: 'feng3d-vm-bench-m2/1',
        environment: structuredClone(ref.environment),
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

    return measured;
}

const tempDirs: string[] = [];

function makeTempDir(): string
{
    const dir = mkdtempSync(join(tmpdir(), 'vm1065b-bench-'));

    tempDirs.push(dir);

    return dir;
}

function runCli(args: string[]): { status: number | null; stdout: string; stderr: string }
{
    const result = spawnSync(process.execPath, [SCRIPT_PATH, ...args], { encoding: 'utf8', timeout: 30000 });

    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

afterEach(() =>
{
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('virtual-mesh 基准阈值比较器边界（#1065 Phase B）', () =>
{
    it('evaluateMetricThreshold：max(基线×倍率, 基线+容差) 两支与边界相等', () =>
    {
        expect(evaluateMetricThreshold(150, 100, 1.5, 100)).toEqual({
            metric: 150, baseline: 100, limit: 200, maxRatio: 1.5, allowance: 100, pass: true,
        });
        expect(evaluateMetricThreshold(0, 100, 1.5, 100).limit).toBe(200); // 100+100 胜出
        expect(evaluateMetricThreshold(0, 1000, 2, 100).limit).toBe(2000); // 1000×2 胜出
        // 恰好等于上限通过；超一丁点失败
        expect(evaluateMetricThreshold(200, 100, 2, 5).pass).toBe(true);
        expect(evaluateMetricThreshold(200.0001, 100, 2, 5).pass).toBe(false);
        // 基线 0：limit=allowance；allowance 0 时仅 0 通过
        expect(evaluateMetricThreshold(0, 0, 2, 0).limit).toBe(0);
        expect(evaluateMetricThreshold(0, 0, 2, 0).pass).toBe(true);
        expect(evaluateMetricThreshold(0.0001, 0, 2, 0).pass).toBe(false);
        expect(evaluateMetricThreshold(5, 0, 2, 5).limit).toBe(5);
        expect(evaluateMetricThreshold(5, 0, 2, 5).pass).toBe(true);
    });

    it('validateBaseline：结构缺项/类型/非法值/正数约束的错误累积', () =>
    {
        expect(validateBaseline(null)).toEqual({ ok: false, errors: ['基线不是 JSON 对象'] });
        expect(validateBaseline('x')).toEqual({ ok: false, errors: ['基线不是 JSON 对象'] });
        // 数组按对象继续逐项校验（不抛错）
        const arrayResult = validateBaseline([]);

        expect(arrayResult.ok).toBe(false);
        expect(arrayResult.errors.join('\n')).toContain('format 必须为');

        const empty = validateBaseline({});

        expect(empty.ok).toBe(false);
        expect(empty.errors.join('\n')).toContain('format 必须为');
        expect(empty.errors.join('\n')).toContain('缺少 referenceRun');
        expect(empty.errors.join('\n')).toContain('缺少 referenceRun.environment');
        expect(empty.errors.join('\n')).toContain('缺少 referenceRun.metrics');
        expect(empty.errors.join('\n')).toContain('缺少 hardExpectations');
        expect(empty.errors.join('\n')).toContain('thresholds.policy.perfGate');
        expect(empty.errors.join('\n')).toContain('缺少 thresholds.perf');

        const baseline = loadBaseline();

        // 环境字段非法
        {
            const b = structuredClone(baseline);

            b.referenceRun.environment = {
                software: 'no',
                adapterInfo: 123,
                browser: {},
                platform: '',
            };
            const errors = validateBaseline(b).errors.join('\n');

            expect(errors).toContain('software 必须为 false');
            expect(errors).toContain('adapterInfo 缺失');
            expect(errors).toContain('browser.name 缺失');
            expect(errors).toContain('platform 缺失');
        }
        // 硬门禁常量非法
        {
            const b = structuredClone(baseline);

            b.hardExpectations.assetSha256 = 'XYZ';
            b.hardExpectations.assetFile = 'other.vgm';
            b.hardExpectations.assetBytes = 1;
            for (const key of ['assetBytes', 'metricsSourceTriangles', 'metricsTotalClusters', 'metricsTotalPages', 'streamingPages', 'minLitPixels', 'minChecks'])
            {
                if (key !== 'assetBytes') b.hardExpectations[key] = 0;
            }
            b.hardExpectations.streamingRangeFullResponses = 2;
            b.hardExpectations.streamingWorkerMode = 'main';
            const errors = validateBaseline(b).errors.join('\n');

            expect(errors).toContain('assetSha256 必须是 64 位小写 hex');
            expect(errors).toContain('assetFile 不是仓库内预览资产');
            expect(errors).toContain('assetBytes 应为 2470327');
            expect(errors).toContain('hardExpectations.minChecks 必须为正数');
            expect(errors).toContain('streamingRangeFullResponses 必须为 0');
            expect(errors).toContain('streamingWorkerMode 必须为 worker');
        }
        // policy 无中文 / perf 空 / 条目非对象 / 数值与说明非法 / 与参考读数脱节 / 参考读数非数字
        {
            const b = structuredClone(baseline);
            const key = Object.keys(b.thresholds.perf)[0];
            const secondKey = Object.keys(b.thresholds.perf)[1];

            b.thresholds.policy.perfGate = 'english only';
            b.thresholds.perf = { [key]: null, [secondKey]: { baseline: -1, maxRatio: 1, allowance: -5, note: 'short' } };
            const errors = validateBaseline(b).errors.join('\n');

            expect(errors).toContain('policy.perfGate 缺失或无中文口径说明');
            expect(errors).toContain('不是对象');
            expect(errors).toContain('baseline 必须为非负数字');
            expect(errors).toContain('maxRatio 必须 > 1');
            expect(errors).toContain('allowance 必须 >= 0');
            expect(errors).toContain('note 必须有中文口径/理由说明');
            b.thresholds.perf = {};
            expect(validateBaseline(b).errors.join('\n')).toContain('thresholds.perf 不能为空');
            const b2 = structuredClone(baseline);

            b2.referenceRun.metrics[key] = 'not-a-number';
            const errors2 = validateBaseline(b2).errors.join('\n');

            expect(errors2).toContain('没有数字读数');
            const b3 = structuredClone(baseline);

            b3.thresholds.perf[key].baseline = baseline.thresholds.perf[key].baseline + 1;
            expect(validateBaseline(b3).errors.join('\n')).toContain('不一致');
        }
    });

    it('compareMeasured：硬门禁逐项失败与性能指标缺失/边界', () =>
    {
        const baseline = loadBaseline();
        // 非法实测/基线
        expect(compareMeasured(null, baseline).errors[0]).toContain('format 必须为');
        expect(compareMeasured({ ...makeMeasured(baseline), format: 'wrong' }, baseline).ok).toBe(false);
        const badBaseline = compareMeasured(makeMeasured(baseline), { format: 'bad' });

        expect(badBaseline.ok).toBe(false);
        expect(badBaseline.errors[0]).toContain('基线非法');

        // 逐项硬门禁失败
        const cases: Array<[string, (m: any) => void, string]> = [
            ['checks 失败', (m) => { m.checks[0].pass = false; }, 'measured.checks-all-pass'],
            ['checks 数量不足', (m) => { m.checks = m.checks.slice(0, 2); }, 'measured.checks-all-pass'],
            ['summary 非 PASS', (m) => { m.summary.result = 'FAIL'; }, 'measured.summary'],
            ['asset sha 不一致', (m) => { m.asset.sha256 = '0'.repeat(64); }, 'asset.sha256'],
            ['asset bytes 不一致', (m) => { m.asset.bytes += 1; }, 'asset.bytes'],
            ['源三角形不一致', (m) => { m.pages.VirtualMeshMetricsDemo.loadInfo.loadStats.sourceTriangles = 1; }, 'metrics.sourceTriangles'],
            ['簇数不一致', (m) => { m.pages.VirtualMeshMetricsDemo.loadInfo.loadStats.totalClusters = 1; }, 'metrics.totalClusters'],
            ['页数不一致', (m) => { m.pages.VirtualMeshMetricsDemo.loadInfo.loadStats.totalPages = 1; }, 'metrics.totalPages'],
            ['verify 失败', (m) => { m.pages.VirtualMeshMetricsDemo.verify.pass = false; }, 'metrics.verify'],
            ['父子冲突', (m) => { m.pages.VirtualMeshMetricsDemo.verify.parentChildConflicts = 1; }, 'metrics.verify'],
            ['流式页数不一致', (m) => { m.pages.VirtualMeshStreamingDemo.streaming.integrity.pages = 1; }, 'streaming.pages'],
            ['整包回退', (m) => { m.pages.VirtualMeshStreamingDemo.streaming.asset.range.fullResponses = 1; }, 'streaming.fullResponses'],
            ['Worker 模式', (m) => { m.pages.VirtualMeshStreamingDemo.streaming.workerMode = 'main'; }, 'streaming.workerMode'],
            ['未收敛', (m) => { m.pages.VirtualMeshStreamingDemo.streaming.controller.converged = false; }, 'streaming.converged'],
            ['亮像素不足', (m) => { m.pages.VirtualMeshMetricsDemo.screenshots = { canvas: { litPixels: 1 } }; }, 'screenshots.VirtualMeshMetricsDemo.litPixels'],
        ];

        for (const [name, mutate, expectedHard] of cases)
        {
            const m = makeMeasured(baseline);

            mutate(m);
            const result = compareMeasured(m, baseline);

            expect(result.ok, name).toBe(false);
            expect(result.hard.some((h: any) => h.name === expectedHard && h.pass === false), name).toBe(true);
            expect(result.errors.join('\n'), name).toContain(expectedHard);
        }
        // 亮像素达标不失败
        const litOk = makeMeasured(baseline);

        litOk.pages.VirtualMeshMetricsDemo.screenshots = { canvas: { litPixels: baseline.hardExpectations.minLitPixels } };
        expect(compareMeasured(litOk, baseline).ok).toBe(true);
        // 性能指标缺失 → 该指标 FAIL 并报错
        const key = Object.keys(baseline.thresholds.perf)[0];
        const missing = makeMeasured(baseline);

        delete missing.metrics[key];
        const missingResult = compareMeasured(missing, baseline);

        expect(missingResult.ok).toBe(false);
        expect(missingResult.perf.find((p: any) => p.metric === key)).toMatchObject({ value: null, status: 'FAIL' });
        expect(missingResult.errors.join('\n')).toContain('缺少数字读数');
        // 恰好等于阈值上限通过；超限失败并给出 ratio/limit
        const spec = baseline.thresholds.perf[key];
        const limit = Math.max(spec.baseline * spec.maxRatio, spec.baseline + spec.allowance);
        const edge = makeMeasured(baseline);

        edge.metrics[key] = limit;
        const edgeResult = compareMeasured(edge, baseline);
        const edgeEntry = edgeResult.perf.find((p: any) => p.metric === key);

        expect(edgeEntry.status).toBe('PASS');
        expect(edgeEntry.limit).toBeCloseTo(Number(limit.toFixed(4)), 4);
        expect(edgeEntry.ratio).toBeCloseTo(Number((limit / spec.baseline).toFixed(3)), 3);
        const over = makeMeasured(baseline);

        over.metrics[key] = limit + Math.max(1, limit * 0.01);
        const overResult = compareMeasured(over, baseline);
        const overEntry = overResult.perf.find((p: any) => p.metric === key);

        expect(overResult.ok).toBe(false);
        expect(overEntry.status).toBe('FAIL');
        expect(overEntry.reason).toContain('超过阈值');
    });

    it('compareMeasured：软件/跨环境跳过口径与 enforcePerf 覆盖', () =>
    {
        const baseline = loadBaseline();
        const key = Object.keys(baseline.thresholds.perf)[0];
        const refSpec = baseline.thresholds.perf[key];
        // 软件渲染：即使 enforcePerf 也跳过（不可比数字不得当阈值）
        const software = makeMeasured(baseline);

        software.environment = { ...software.environment, software: true };
        software.metrics[key] = refSpec.baseline * 1000;
        const softwareResult = compareMeasured(software, baseline, { enforcePerf: true });

        expect(softwareResult.ok).toBe(true);
        expect(softwareResult.skippedReason).toBe('software-renderer');
        expect(softwareResult.perf.every((p: any) => p.status === 'SKIP' && p.limit === null)).toBe(true);
        // 跨环境：分别由 platform / adapterInfo / browser.version 触发
        for (const [name, mutate] of [
            ['platform', (env: any) => { env.platform = 'linux'; }],
            ['adapter', (env: any) => { env.adapterInfo = 'amd / rdna /  / '; }],
            ['browser.version', (env: any) => { env.browser.version = '0.0'; }],
        ] as Array<[string, (env: any) => void]>)
        {
            const m = makeMeasured(baseline);

            mutate(m.environment);
            const skipped = compareMeasured(m, baseline);

            expect(skipped.ok, name).toBe(true);
            expect(String(skipped.skippedReason), name).toContain('cross-env');
            expect(skipped.perf.every((p: any) => p.status === 'SKIP'), name).toBe(true);
        }
        // 同环境但实测为 NaN/Infinity：视为缺失数字读数失败
        const badNum = makeMeasured(baseline);

        badNum.metrics[key] = Number.NaN;
        expect(compareMeasured(badNum, baseline).ok).toBe(false);
    });

    it('CLI：--help/未知参数/缺值/缺文件/坏 JSON/基线非法/比较通过/失败/跨环境 SKIP/--json 输出', () =>
    {
        const baseline = loadBaseline();
        const dir = makeTempDir();
        // 参数错误（退出码 2）
        const help = runCli(['--help']);

        expect(help.status).toBe(0);
        expect(help.stdout).toContain('用法：node scripts/check-virtual-mesh-bench.mjs');
        const unknown = runCli(['--unknown']);

        expect(unknown.status).toBe(2);
        expect(unknown.stderr).toContain('未知参数');
        expect(runCli(['--baseline']).status).toBe(2);
        expect(runCli(['--measured']).status).toBe(2);
        expect(runCli(['--json']).status).toBe(2);
        // 缺失基线文件/坏 JSON 基线/基线内容非法
        expect(runCli(['--baseline', join(dir, 'nope.json')]).status).toBe(2);
        const badJsonPath = join(dir, 'bad.json');

        writeFileSync(badJsonPath, 'not json');
        const badJson = runCli(['--baseline', badJsonPath]);

        expect(badJson.status).toBe(2);
        expect(badJson.stderr).toContain('基线文件不是合法 JSON');
        const badBaselinePath = join(dir, 'bad-baseline.json');

        writeFileSync(badBaselinePath, JSON.stringify({ format: 'wrong' }));
        const badBaseline = runCli(['--baseline', badBaselinePath]);

        expect(badBaseline.status).toBe(1);
        expect(badBaseline.stderr).toContain('虚拟几何性能基线校验失败');
        // 默认 --check-baseline 通过
        const check = runCli(['--check-baseline']);

        expect(check.status).toBe(0);
        expect(check.stdout).toContain('虚拟几何性能基线合法');
        expect(check.stdout).toContain(`${Object.keys(baseline.thresholds.perf).length} 项性能阈值`);
        // 比较：缺失实测/坏 JSON 实测
        expect(runCli(['--measured', join(dir, 'nope.json')]).status).toBe(2);
        const badMeasuredPath = join(dir, 'bad-measured.json');

        writeFileSync(badMeasuredPath, 'not json');
        const badMeasured = runCli(['--measured', badMeasuredPath]);

        expect(badMeasured.status).toBe(2);
        expect(badMeasured.stderr).toContain('实测文件不是合法 JSON');
        // 比较通过 + --json 输出
        const measuredPath = join(dir, 'measured.json');
        const outJsonPath = join(dir, 'result.json');

        writeFileSync(measuredPath, JSON.stringify(makeMeasured(baseline)));
        const pass = runCli(['--measured', measuredPath, '--json', outJsonPath]);

        expect(pass.status).toBe(0);
        expect(pass.stdout).toContain('硬门禁');
        expect(pass.stdout).toContain('性能阈值（环境相关）');
        expect(pass.stdout).toContain('虚拟几何性能基准通过');
        const outJson = JSON.parse(readFileSync(outJsonPath, 'utf8'));

        expect(outJson.ok).toBe(true);
        expect(outJson.baseline).toBe(BASELINE_PATH);
        expect(outJson.measured).toBe(measuredPath);
        expect(outJson.hard.every((h: any) => h.pass)).toBe(true);
        expect(outJson.perf.every((p: any) => p.status === 'PASS')).toBe(true);
        // 比较失败（硬门禁 + 性能阈值超限）退出 1
        const failMeasured = makeMeasured(baseline);

        failMeasured.pages.VirtualMeshStreamingDemo.streaming.asset.range.fullResponses = 1;
        const key = Object.keys(baseline.thresholds.perf)[0];

        failMeasured.metrics[key] = baseline.thresholds.perf[key].baseline * 1000;
        const failPath = join(dir, 'fail.json');

        writeFileSync(failPath, JSON.stringify(failMeasured));
        const fail = runCli(['--measured', failPath]);

        expect(fail.status).toBe(1);
        expect(fail.stdout).toContain('FAIL streaming.fullResponses');
        expect(fail.stdout).toContain(`FAIL ${key}`);
        expect(fail.stderr).toContain('虚拟几何性能基准比较失败');
        // 软件渲染：仅硬门禁，性能 SKIP，退出 0
        const softwareMeasured = makeMeasured(baseline);

        softwareMeasured.environment = { ...softwareMeasured.environment, software: true };
        softwareMeasured.metrics[key] = baseline.thresholds.perf[key].baseline * 1000;
        const softwarePath = join(dir, 'software.json');

        writeFileSync(softwarePath, JSON.stringify(softwareMeasured));
        const softwareCli = runCli(['--measured', softwarePath]);

        expect(softwareCli.status).toBe(0);
        expect(softwareCli.stdout).toContain('SKIP 性能阈值未判定：software-renderer');
        // 跨环境 + --enforce-perf：性能阈值强制判定导致失败退出 1
        const crossMeasured = makeMeasured(baseline);

        crossMeasured.environment = { ...crossMeasured.environment, platform: 'linux' };
        crossMeasured.metrics[key] = baseline.thresholds.perf[key].baseline * 1000;
        const crossPath = join(dir, 'cross.json');

        writeFileSync(crossPath, JSON.stringify(crossMeasured));
        expect(runCli(['--measured', crossPath]).status).toBe(0);
        const enforced = runCli(['--measured', crossPath, '--enforce-perf']);

        expect(enforced.status).toBe(1);
        expect(enforced.stderr).toContain(key);
    });
});
