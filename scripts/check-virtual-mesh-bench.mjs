#!/usr/bin/env node
/**
 * 虚拟几何性能基准阈值校验/比较脚本（M2 #1063 Phase A）。
 *
 * 两种模式：
 *   1. `--check-baseline`（默认基线 `docs/benchmarks/1063-virtual-mesh-bench-baseline.json`）：
 *      离线校验基线文件自身合法（格式/硬门禁常量/阈值键/阈值参数/参考读数一致），不依赖浏览器/GPU，
 *      可在 CI/本地门禁中运行，防止阈值被改成无效值或与参考读数脱节。
 *   2. `--measured <path>`：读取 `scripts/bench-virtual-mesh-m2.mjs` 的输出 JSON，与基线比较：
 *      - **硬门禁（始终执行）**：资产 sha256/字节、断言全通过且数量下限、源三角形/簇/页数、
 *        流式完整性页数/Range 206/Worker 模式、校验通过等；
 *      - **性能阈值（环境相关）**：`limit = max(baseline × maxRatio, baseline + allowance)`；
 *        仅在 `measured.environment.software === false` 且环境指纹（platform + browser.name +
 *        adapterInfo）与基线参考环境一致时判定；软件渲染或跨机/跨浏览器/跨 GPU 时跳过并如实
 *        打印 `SKIP(software)` / `SKIP(cross-env)`（Phase B 再按环境分基线）。
 *
 * 退出码：0 通过（硬门禁全过且无性能超限）；1 失败；2 用法错误。
 *
 * 许可：feng3d 原创（MIT）。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_BASELINE_PATH = resolve(SCRIPT_ROOT, 'docs/benchmarks/1063-virtual-mesh-bench-baseline.json');
export const BASELINE_FORMAT = 'feng3d-vm-bench-baseline/1';
export const MEASURED_FORMAT = 'feng3d-vm-bench-m2/1';

/** bench-virtual-mesh-m2.mjs 输出的全部指标键（阈值只能引用这些键，避免拼写错误导致恒真/漏判） */
export const KNOWN_METRICS = Object.freeze(new Set([
    'VirtualMeshDemo.loadMs',
    'VirtualMeshDemo.submitCount',
    'VirtualMeshMetricsDemo.loadMs',
    'VirtualMeshMetricsDemo.pipelineTotalMs',
    'VirtualMeshMetricsDemo.coldFetchMs',
    'VirtualMeshMetricsDemo.initToFirstFrameMs',
    'VirtualMeshMetricsDemo.rafP50Ms',
    'VirtualMeshMetricsDemo.rafP95Ms',
    'VirtualMeshMetricsDemo.fpsP50',
    'VirtualMeshMetricsDemo.cpuFrameP50Ms',
    'VirtualMeshMetricsDemo.submitP50Ms',
    'VirtualMeshMetricsDemo.gpuP50Ms',
    'VirtualMeshMetricsDemo.gpuP95Ms',
    'VirtualMeshMetricsDemo.cacheFillFetchMs',
    'VirtualMeshMetricsDemo.warmFetchMs',
    'VirtualMeshMetricsDemo.warmLoadMs',
    'VirtualMeshStreamingDemo.loadMs',
    'VirtualMeshStreamingDemo.loadElapsedMs',
    'VirtualMeshStreamingDemo.firstConvergedMs',
    'VirtualMeshStreamingDemo.bootstrapMs',
    'VirtualMeshStreamingDemo.rangeRequestsTotal',
    'VirtualMeshStreamingDemo.rangeBytesFetched',
    'VirtualMeshStreamingDemo.workerDecodeMs',
    'VirtualMeshStreamingDemo.sliceDecodeMs',
    'VirtualMeshStreamingDemo.decodedPages',
    'VirtualMeshStreamingDemo.workerJobs',
]));

/** 计算单项阈值上限：max(baseline × maxRatio, baseline + allowance) */
export function evaluateMetricThreshold(metric, baseline, maxRatio, allowance)
{
    return {
        metric,
        baseline,
        limit: Math.max(baseline * maxRatio, baseline + allowance),
        maxRatio,
        allowance,
        pass: metric <= Math.max(baseline * maxRatio, baseline + allowance),
    };
}

function isFiniteNumber(v)
{
    return typeof v === 'number' && Number.isFinite(v);
}

/**
 * 校验基线文件结构（纯函数，不读写文件）。返回 { ok, errors }。
 * @param {unknown} baseline 解析后的基线 JSON 对象
 */
export function validateBaseline(baseline)
{
    const errors = [];
    const push = (msg) => errors.push(msg);

    if (!baseline || typeof baseline !== 'object') return { ok: false, errors: ['基线不是 JSON 对象'] };
    if (baseline.format !== BASELINE_FORMAT) push(`format 必须为 ${BASELINE_FORMAT}（实际 ${String(baseline.format)}）`);
    // #1063 Phase B 加固：基线必须声明为权威基线（干净 head 重跑），拒绝 Phase A 式「脏工作树参考运行」冒充
    if (baseline.baselineKind !== 'authoritative') push('baselineKind 必须为 authoritative（Phase B 干净 head 权威基线；参考运行留档见文档）');

    const ref = baseline.referenceRun;
    if (!ref || typeof ref !== 'object') push('缺少 referenceRun');
    if (!/^[0-9a-f]{40}$/.test(String(ref?.gitHeadAtRun ?? ''))) push('referenceRun.gitHeadAtRun 必须为 40 位小写 commit sha（权威基线须绑定实际干净 head）');
    if (ref?.workingTreeDirtyAtRun !== false) push('referenceRun.workingTreeDirtyAtRun 必须为 false（权威基线须在干净工作树上重跑）');
    if (typeof ref?.measuredAt !== 'string' || Number.isNaN(Date.parse(ref.measuredAt))) push('referenceRun.measuredAt 必须是有效 ISO 时间');
    const env = ref?.environment;
    if (!env || typeof env !== 'object') push('缺少 referenceRun.environment');
    else
    {
        if (env.software !== false) push('referenceRun.environment.software 必须为 false（参考基线必须来自真实 GPU）');
        if (!env.adapterInfo || typeof env.adapterInfo !== 'string') push('referenceRun.environment.adapterInfo 缺失');
        if (!env.browser || typeof env.browser.name !== 'string') push('referenceRun.environment.browser.name 缺失');
        if (!env.platform) push('referenceRun.environment.platform 缺失');
    }
    const refMetrics = ref?.metrics;
    if (!refMetrics || typeof refMetrics !== 'object') push('缺少 referenceRun.metrics');

    const hard = baseline.hardExpectations;
    if (!hard || typeof hard !== 'object') push('缺少 hardExpectations');
    else
    {
        if (!/^[0-9a-f]{64}$/.test(String(hard.assetSha256 ?? ''))) push('hardExpectations.assetSha256 必须是 64 位小写 hex');
        if (hard.assetFile !== 'packages/feng3d/examples/resources/virtual-mesh/citadel_128.vgm') push('hardExpectations.assetFile 不是仓库内预览资产 citadel_128.vgm');
        for (const key of ['assetBytes', 'metricsSourceTriangles', 'metricsTotalClusters', 'metricsTotalPages', 'streamingPages', 'minLitPixels', 'minChecks'])
        {
            if (!isFiniteNumber(hard[key]) || hard[key] <= 0) push(`hardExpectations.${key} 必须为正数`);
        }
        if (hard.assetBytes !== 2470327) push(`hardExpectations.assetBytes 应为 2470327（实际 ${String(hard.assetBytes)}）`);
        if (hard.streamingRangeFullResponses !== 0) push('hardExpectations.streamingRangeFullResponses 必须为 0（Range 206 链路不得整包回退）');
        if (hard.streamingWorkerMode !== 'worker') push('hardExpectations.streamingWorkerMode 必须为 worker');
    }

    const policy = baseline.thresholds?.policy;
    if (!policy || typeof policy !== 'object' || typeof policy.perfGate !== 'string' || !/[\u4e00-\u9fa5]/.test(policy.perfGate))
    {
        push('thresholds.policy.perfGate 缺失或无中文口径说明');
    }
    const perf = baseline.thresholds?.perf;
    if (!perf || typeof perf !== 'object') push('缺少 thresholds.perf');
    else
    {
        const keys = Object.keys(perf);
        if (keys.length === 0) push('thresholds.perf 不能为空');
        for (const key of keys)
        {
            if (!KNOWN_METRICS.has(key)) push(`thresholds.perf.${key} 不是已知指标键（拼写错误或未登记）`);
            const entry = perf[key];
            if (!entry || typeof entry !== 'object')
            {
                push(`thresholds.perf.${key} 不是对象`);
                continue;
            }
            if (!isFiniteNumber(entry.baseline) || entry.baseline < 0) push(`thresholds.perf.${key}.baseline 必须为非负数字`);
            if (!isFiniteNumber(entry.maxRatio) || entry.maxRatio <= 1) push(`thresholds.perf.${key}.maxRatio 必须 > 1（允许重试/环境抖动）`);
            if (!isFiniteNumber(entry.allowance) || entry.allowance < 0) push(`thresholds.perf.${key}.allowance 必须 >= 0`);
            if (typeof entry.note !== 'string' || !/[\u4e00-\u9fa5]/.test(entry.note) || entry.note.trim().length < 8)
            {
                push(`thresholds.perf.${key}.note 必须有中文口径/理由说明`);
            }
            if (isFiniteNumber(entry.baseline) && isFiniteNumber(refMetrics?.[key]) && Math.abs(entry.baseline - refMetrics[key]) > 1e-6)
            {
                push(`thresholds.perf.${key}.baseline=${entry.baseline} 与 referenceRun.metrics[${key}]=${refMetrics[key]} 不一致（基线读数与阈值脱节）`);
            }
            if (isFiniteNumber(refMetrics?.[key]) === false)
            {
                push(`thresholds.perf.${key} 在 referenceRun.metrics 中没有数字读数`);
            }
        }
    }

    return { ok: errors.length === 0, errors };
}

/**
 * 比较实测 JSON 与基线（纯函数，便于单测）。返回 { ok, errors, hard: [...], perf: [...], skippedReason }.
 * @param {object} measured bench-virtual-mesh-m2.mjs 输出
 * @param {object} baseline 基线 JSON
 * @param {{ enforcePerf?: boolean }} options 选项
 */
export function compareMeasured(measured, baseline, options = {})
{
    const errors = [];
    const hard = [];
    const perf = [];
    const addHard = (name, pass, detail) =>
    {
        hard.push({ name, pass: Boolean(pass), detail });
        if (!pass) errors.push(`硬门禁失败：${name}${detail ? `（${detail}）` : ''}`);
    };

    const baseCheck = validateBaseline(baseline);
    if (!baseCheck.ok)
    {
        errors.push(...baseCheck.errors.map((e) => `基线非法：${e}`));
        return { ok: false, errors, hard, perf, skippedReason: null };
    }
    if (!measured || typeof measured !== 'object' || measured.format !== MEASURED_FORMAT)
    {
        errors.push(`实测文件 format 必须为 ${MEASURED_FORMAT}（实际 ${String(measured?.format)}）`);
        return { ok: false, errors, hard, perf, skippedReason: null };
    }

    const hardExp = baseline.hardExpectations;
    const env = measured.environment ?? {};
    const checks = Array.isArray(measured.checks) ? measured.checks : [];
    const failedChecks = checks.filter((c) => !c || c.pass !== true);
    addHard('measured.checks-all-pass', failedChecks.length === 0 && checks.length >= hardExp.minChecks,
        `checks=${checks.length} failed=${failedChecks.length} min=${hardExp.minChecks}${failedChecks.length ? `: ${failedChecks.slice(0, 3).map((c) => c.name).join(',')}` : ''}`);
    addHard('measured.summary', measured.summary?.result === 'PASS', `result=${String(measured.summary?.result)}`);

    addHard('asset.sha256', measured.asset?.sha256 === hardExp.assetSha256, `sha256=${String(measured.asset?.sha256)} expected=${hardExp.assetSha256}`);
    addHard('asset.bytes', measured.asset?.bytes === hardExp.assetBytes, `bytes=${String(measured.asset?.bytes)} expected=${hardExp.assetBytes}`);

    const metricsPage = measured.pages?.VirtualMeshMetricsDemo;
    const loadStats = metricsPage?.loadInfo?.loadStats;
    addHard('metrics.sourceTriangles', loadStats?.sourceTriangles === hardExp.metricsSourceTriangles, `sourceTriangles=${String(loadStats?.sourceTriangles)}`);
    addHard('metrics.totalClusters', loadStats?.totalClusters === hardExp.metricsTotalClusters, `totalClusters=${String(loadStats?.totalClusters)}`);
    addHard('metrics.totalPages', loadStats?.totalPages === hardExp.metricsTotalPages, `totalPages=${String(loadStats?.totalPages)}`);
    addHard('metrics.verify', metricsPage?.verify?.pass === true && metricsPage?.verify?.parentChildConflicts === 0,
        `pass=${String(metricsPage?.verify?.pass)} conflicts=${String(metricsPage?.verify?.parentChildConflicts)}`);

    const streamingPage = measured.pages?.VirtualMeshStreamingDemo;
    addHard('streaming.pages', streamingPage?.streaming?.integrity?.pages === hardExp.streamingPages, `pages=${String(streamingPage?.streaming?.integrity?.pages)}`);
    addHard('streaming.fullResponses', streamingPage?.streaming?.asset?.range?.fullResponses === hardExp.streamingRangeFullResponses,
        `fullResponses=${String(streamingPage?.streaming?.asset?.range?.fullResponses)}`);
    addHard('streaming.workerMode', streamingPage?.streaming?.workerMode === hardExp.streamingWorkerMode,
        `workerMode=${String(streamingPage?.streaming?.workerMode)}`);
    addHard('streaming.converged', streamingPage?.streaming?.controller?.converged === true,
        `converged=${String(streamingPage?.streaming?.controller?.converged)}`);

    for (const [pageName, page] of Object.entries(measured.pages ?? {}))
    {
        const lit = page?.screenshots?.canvas?.litPixels;
        if (isFiniteNumber(lit))
        {
            addHard(`screenshots.${pageName}.litPixels`, lit >= hardExp.minLitPixels, `lit=${lit} min=${hardExp.minLitPixels}`);
        }
    }

    // ---- 性能阈值：仅在真实 GPU 且环境指纹一致时判定；否则跳过并说明 ----
    const refEnv = baseline.referenceRun.environment;
    const software = env.software === true;
    const envDiff = [];
    if (env.platform !== refEnv.platform) envDiff.push(`platform ${String(env.platform)}≠${refEnv.platform}`);
    if (env.browser?.name !== refEnv.browser.name) envDiff.push(`browser ${String(env.browser?.name)}≠${refEnv.browser.name}`);
    if ((env.adapterInfo ?? '') !== (refEnv.adapterInfo ?? '')) envDiff.push(`adapterInfo ${String(env.adapterInfo)}≠${String(refEnv.adapterInfo)}`);
    if (env.browser?.version !== refEnv.browser.version) envDiff.push(`browser.version ${String(env.browser?.version)}≠${String(refEnv.browser?.version)}`);

    let skippedReason = null;
    if (software)
    {
        skippedReason = 'software-renderer';
    }
    else if (envDiff.length > 0 && !options.enforcePerf)
    {
        skippedReason = `cross-env(${envDiff.join('; ')})`;
    }

    const perfSpec = baseline.thresholds.perf;
    for (const [metric, spec] of Object.entries(perfSpec))
    {
        const value = measured.metrics?.[metric];
        if (skippedReason)
        {
            perf.push({ metric, baseline: spec.baseline, value: isFiniteNumber(value) ? value : null, limit: null, status: 'SKIP', reason: skippedReason });
            continue;
        }
        if (!isFiniteNumber(value))
        {
            perf.push({ metric, baseline: spec.baseline, value: null, limit: null, status: 'FAIL', reason: '实测缺少该指标数字读数' });
            errors.push(`性能阈值失败：${metric} 实测缺少数字读数`);
            continue;
        }
        const evalResult = evaluateMetricThreshold(value, spec.baseline, spec.maxRatio, spec.allowance);
        perf.push({
            metric,
            baseline: spec.baseline,
            value,
            limit: Number(evalResult.limit.toFixed(4)),
            ratio: spec.baseline > 0 ? Number((value / spec.baseline).toFixed(3)) : null,
            status: evalResult.pass ? 'PASS' : 'FAIL',
            reason: evalResult.pass ? null : `超过阈值 max(${spec.baseline}×${spec.maxRatio}, ${spec.baseline}+${spec.allowance})=${evalResult.limit.toFixed(4)}`,
        });
        if (!evalResult.pass) errors.push(`性能阈值失败：${metric}=${value} 超过阈值 ${evalResult.limit.toFixed(4)}（${spec.note}）`);
    }

    return { ok: errors.length === 0, errors, hard, perf, skippedReason };
}

function formatComparisonTable(result)
{
    const lines = [];
    lines.push('=== 硬门禁 ===');
    for (const h of result.hard) lines.push(`${h.pass ? 'PASS' : 'FAIL'} ${h.name}${h.detail ? ` :: ${h.detail}` : ''}`);
    lines.push('=== 性能阈值（环境相关） ===');
    if (result.skippedReason)
    {
        lines.push(`SKIP 性能阈值未判定：${result.skippedReason}`);
    }
    for (const p of result.perf)
    {
        const limitText = p.limit === null ? '-' : String(p.limit);
        lines.push(`${p.status} ${p.metric} baseline=${p.baseline} measured=${p.value === null ? 'N/A' : p.value} limit=${limitText}${p.reason ? ` :: ${p.reason}` : ''}`);
    }
    return lines.join('\n');
}

function parseCli(argv)
{
    const options = { mode: 'check-baseline', baseline: DEFAULT_BASELINE_PATH, measured: null, enforcePerf: false, jsonOut: null };

    for (let i = 0; i < argv.length; i++)
    {
        const arg = argv[i];
        if (arg === '--check-baseline') options.mode = 'check-baseline';
        else if (arg === '--baseline')
        {
            const val = argv[++i];
            if (!val) throw new Error('--baseline 需要路径');
            options.baseline = resolve(val);
        }
        else if (arg === '--measured')
        {
            const val = argv[++i];
            if (!val) throw new Error('--measured 需要路径');
            options.mode = 'compare';
            options.measured = resolve(val);
        }
        else if (arg === '--enforce-perf') options.enforcePerf = true;
        else if (arg === '--json')
        {
            const val = argv[++i];
            if (!val) throw new Error('--json 需要路径');
            options.jsonOut = resolve(val);
        }
        else if (arg === '--help' || arg === '-h')
        {
            console.log('用法：node scripts/check-virtual-mesh-bench.mjs [--check-baseline] [--baseline <json>] [--measured <json>] [--enforce-perf] [--json <path>]');
            process.exit(0);
        }
        else
        {
            throw new Error(`未知参数：${arg}`);
        }
    }
    return options;
}

function runCli()
{
    let options;
    try
    {
        options = parseCli(process.argv.slice(2));
    }
    catch (e)
    {
        console.error(String(e));
        process.exit(2);
    }
    if (!existsSync(options.baseline))
    {
        console.error(`❌ 找不到基线文件：${options.baseline}`);
        process.exit(2);
    }
    let baseline;
    try
    {
        baseline = JSON.parse(readFileSync(options.baseline, 'utf8'));
    }
    catch (e)
    {
        console.error(`❌ 基线文件不是合法 JSON：${String(e)}`);
        process.exit(2);
    }

    if (options.mode === 'check-baseline')
    {
        const result = validateBaseline(baseline);
        if (!result.ok)
        {
            console.error('❌ 虚拟几何性能基线校验失败：');
            for (const e of result.errors) console.error(`  - ${e}`);
            process.exit(1);
        }
        const perfCount = Object.keys(baseline.thresholds.perf).length;
        console.log(`✅ 虚拟几何性能基线合法：${options.baseline}（${perfCount} 项性能阈值；参考环境 ${baseline.referenceRun.environment.platform}/${baseline.referenceRun.environment.browser?.name}/${baseline.referenceRun.environment.adapterInfo}）`);
        return;
    }

    if (!existsSync(options.measured))
    {
        console.error(`❌ 找不到实测文件：${options.measured}`);
        process.exit(2);
    }
    let measured;
    try
    {
        measured = JSON.parse(readFileSync(options.measured, 'utf8'));
    }
    catch (e)
    {
        console.error(`❌ 实测文件不是合法 JSON：${String(e)}`);
        process.exit(2);
    }
    const result = compareMeasured(measured, baseline, { enforcePerf: options.enforcePerf });
    console.log(formatComparisonTable(result));
    if (options.jsonOut)
    {
        writeFileSync(options.jsonOut, `${JSON.stringify({ baseline: options.baseline, measured: options.measured, ...result }, null, 2)}\n`);
    }
    if (!result.ok)
    {
        console.error('\n❌ 虚拟几何性能基准比较失败：');
        for (const e of result.errors) console.error(`  - ${e}`);
        process.exit(1);
    }
    const passedPerf = result.perf.filter((p) => p.status === 'PASS').length;
    const skippedPerf = result.perf.filter((p) => p.status === 'SKIP').length;
    console.log(`\n✅ 虚拟几何性能基准通过：硬门禁 ${result.hard.length}/${result.hard.length}；性能阈值 PASS ${passedPerf}/${result.perf.length}${skippedPerf ? `（SKIP ${skippedPerf}：${result.skippedReason}）` : ''}`);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) runCli();
