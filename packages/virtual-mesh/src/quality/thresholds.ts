/**
 * Phase C 画质/性能/10M+ 自动门禁阈值与证据摘要校验（M2 #1061 Phase C，纯函数）。
 *
 * - 阈值文件：`docs/benchmarks/1061c-quality-thresholds.json`（`format=f3d-vm-1061c-quality-thresholds/1`）；
 * - 证据摘要：`docs/benchmarks/1061c-quality-summary.json`（`format=f3d-vm-1061c-quality-summary/1`）；
 * - 本地/CI 门禁：`qualityThresholds.spec.ts` 读取两份 JSON 并用本模块校验（无 GPU 也可在 CI 运行）；
 *   真实 GPU 数据由 `virtualMeshQualityPhaseCVerify.mjs --big` 生成并写入摘要。
 * 所有预算/阈值基于本仓实测基线留余量，**不引用 webgpu-virtual-mesh 的数字**。
 */

/** 阈值文件中的标准资产（citadel_128）阈值 */
export interface PhaseCStandardThresholds
{
    readonly assetSourceTriangles?: number;
    readonly nonBgTolerancePx?: number;
    readonly fxaa?: {
        readonly maxEdgeMeanRatio?: number;
        readonly maxStrongDiffRatio?: number;
        readonly maxDiffRatio?: number;
    };
    readonly msaa4?: {
        readonly maxEdgeMeanRatio?: number;
        readonly maxStrongDiffRatio?: number;
        readonly maxDiffRatio?: number;
    };
    readonly ibl?: {
        readonly minStrongDiffRatio?: number;
    };
    readonly ssao?: {
        readonly minMeanAbsDiff?: number;
        readonly maxMeanAbsDiff?: number;
        readonly minDarkenedPixels?: number;
    };
    readonly sharedShadow?: {
        readonly minDiffPixels?: number;
    };
    readonly perf?: {
        readonly maxSubmitP95Ms?: number;
    };
}

/** 阈值文件中的 10M+ 大资产阈值 */
export interface PhaseCBigThresholds
{
    readonly sourceTriangles?: number;
    readonly totalClusters?: number;
    readonly maxLoadMs?: number;
    readonly maxDeviceTotalBytes?: number;
    readonly maxQualityBytes?: number;
    readonly gpuCpuTolerance?: number;
    readonly overflow?: number;
}

/** 阈值文件结构 */
export interface PhaseCThresholdsFile
{
    readonly format: string;
    readonly description?: string;
    readonly standard: PhaseCStandardThresholds;
    readonly big: PhaseCBigThresholds;
}

/** 证据摘要中的标准资产指标（由 verify 脚本 report.json 提取） */
export interface PhaseCStandardSummaryMetrics
{
    readonly viewport: readonly [number, number];
    readonly sourceTriangles: number;
    readonly totalClusters: number;
    readonly selectedClusters: number;
    readonly baseNonBgPixels: number;
    readonly fxaaDiffStrongRatio: number;
    readonly fxaaDiffRatio: number;
    readonly fxaaEdgeBaseMean: number;
    readonly fxaaEdgeStrongMean: number;
    readonly msaaStrongDiffRatio: number;
    readonly msaaDiffRatio: number;
    readonly msaaEdgeStrongMean: number;
    readonly msaaMemoryBytes: number;
    readonly iblStrongDiffRatio: number;
    readonly iblMeanAbsDiff: number;
    readonly ssaoMeanAbsDiff: number;
    readonly ssaoDarkenedPixels: number;
    readonly ssaoRadiusWorld1x: number;
    readonly ssaoRadiusPxRatio: number;
    readonly sharedShadowDiffPixels: number;
    readonly sharedShadowStrongDiffRatio: number;
    readonly triCullInput: number;
    readonly triCullVisible: number;
    readonly triCullBackface: number;
    readonly triCullSmall: number;
    readonly triCullOverflow: number;
    readonly indirectCullArgs: readonly [number, number, number];
    readonly indirectTriArgs: readonly [number, number, number];
    readonly triGpuCpuMissing: number;
    readonly triGpuCpuExtra: number;
    readonly submitP95Base: number;
    readonly submitP95AllOn: number;
    readonly mobileChecks: number;
    readonly mobileFail: number;
}

/** 证据摘要中的 10M+ 指标 */
export interface PhaseCBigSummaryMetrics
{
    readonly sourceTriangles: number;
    readonly totalClusters: number;
    readonly totalPages: number;
    readonly firstFrameMs: number;
    readonly deviceTotalMB: number;
    readonly qualityTotalBytes: number;
    readonly selectedClusters: number;
    readonly triCullInput: number;
    readonly triCullVisible: number;
    readonly triCullOverflow: number;
    readonly indirectCullArgs: readonly [number, number, number];
    readonly indirectTriArgs: readonly [number, number, number];
    readonly gpuCpuVisibleDelta: number;
    readonly gpuCpuMissingPlusExtra: number;
    readonly phaseCFxaa: boolean;
    readonly phaseCIbl: boolean;
    readonly phaseCSsao: boolean;
    readonly shadowMode: string;
}

/** 证据摘要文件结构 */
export interface PhaseCSummaryFile
{
    readonly format: string;
    readonly issue: string;
    readonly phase: string;
    readonly measuredAt: string;
    readonly commit: string;
    readonly environment: Readonly<Record<string, unknown>>;
    readonly assets: Readonly<Record<string, unknown>>;
    readonly verify: {
        readonly passed: number;
        readonly failed: number;
        readonly total: number;
        readonly zeroErrors: boolean;
    };
    readonly metrics: {
        readonly standard: PhaseCStandardSummaryMetrics;
        readonly big: PhaseCBigSummaryMetrics;
    };
}

/** 单条阈值检查结果 */
export interface PhaseCThresholdCheck
{
    readonly id: string;
    readonly pass: boolean;
    readonly detail: string;
}

/** 阈值评测结果 */
export interface PhaseCThresholdEvaluation
{
    readonly ok: boolean;
    readonly checks: readonly PhaseCThresholdCheck[];
}

function isFiniteNumber(v: unknown): v is number
{
    return typeof v === 'number' && Number.isFinite(v);
}

/**
 * 校验阈值文件结构（`format`/`standard`/`big` 必填与数值合法性）。
 */
export function validatePhaseCThresholds(input: unknown): { readonly ok: boolean; readonly errors: readonly string[] }
{
    const errors: string[] = [];
    const obj = input as Partial<PhaseCThresholdsFile> | null;

    if (!obj || typeof obj !== 'object')
    {
        return { ok: false, errors: ['阈值文件必须是对象'] };
    }
    if (obj.format !== 'f3d-vm-1061c-quality-thresholds/1') errors.push(`format 必须为 f3d-vm-1061c-quality-thresholds/1（实际 ${String(obj.format)}）`);
    if (!obj.standard || typeof obj.standard !== 'object') errors.push('缺少 standard');
    if (!obj.big || typeof obj.big !== 'object') errors.push('缺少 big');

    const reqNums: [string, unknown][] = [
        ['standard.assetSourceTriangles', obj.standard?.assetSourceTriangles],
        ['standard.nonBgTolerancePx', obj.standard?.nonBgTolerancePx],
        ['standard.fxaa.maxEdgeMeanRatio', obj.standard?.fxaa?.maxEdgeMeanRatio],
        ['standard.fxaa.maxStrongDiffRatio', obj.standard?.fxaa?.maxStrongDiffRatio],
        ['standard.fxaa.maxDiffRatio', obj.standard?.fxaa?.maxDiffRatio],
        ['standard.msaa4.maxStrongDiffRatio', obj.standard?.msaa4?.maxStrongDiffRatio],
        ['standard.msaa4.maxDiffRatio', obj.standard?.msaa4?.maxDiffRatio],
        ['standard.ibl.minStrongDiffRatio', obj.standard?.ibl?.minStrongDiffRatio],
        ['standard.ssao.minMeanAbsDiff', obj.standard?.ssao?.minMeanAbsDiff],
        ['standard.ssao.maxMeanAbsDiff', obj.standard?.ssao?.maxMeanAbsDiff],
        ['standard.ssao.minDarkenedPixels', obj.standard?.ssao?.minDarkenedPixels],
        ['standard.sharedShadow.minDiffPixels', obj.standard?.sharedShadow?.minDiffPixels],
        ['standard.perf.maxSubmitP95Ms', obj.standard?.perf?.maxSubmitP95Ms],
        ['big.sourceTriangles', obj.big?.sourceTriangles],
        ['big.totalClusters', obj.big?.totalClusters],
        ['big.maxLoadMs', obj.big?.maxLoadMs],
        ['big.maxDeviceTotalBytes', obj.big?.maxDeviceTotalBytes],
        ['big.maxQualityBytes', obj.big?.maxQualityBytes],
        ['big.gpuCpuTolerance', obj.big?.gpuCpuTolerance],
        ['big.overflow', obj.big?.overflow],
    ];

    for (const [path, value] of reqNums)
    {
        if (!isFiniteNumber(value)) errors.push(`${path} 缺失或非有限数值`);
    }

    return { ok: errors.length === 0, errors };
}

/** 校验证据摘要结构（format/verify/metrics 字段齐全，commit 非空且非本地路径） */
export function validatePhaseCSummary(input: unknown): { readonly ok: boolean; readonly errors: readonly string[] }
{
    const errors: string[] = [];
    const obj = input as Partial<PhaseCSummaryFile> | null;

    if (!obj || typeof obj !== 'object') return { ok: false, errors: ['摘要文件必须是对象'] };
    if (obj.format !== 'f3d-vm-1061c-quality-summary/1') errors.push(`format 必须为 f3d-vm-1061c-quality-summary/1（实际 ${String(obj.format)}）`);
    if (obj.issue !== '#1061') errors.push('issue 必须为 #1061');
    if (obj.phase !== 'C') errors.push('phase 必须为 C');
    if (typeof obj.commit !== 'string' || !/^[0-9a-f]{7,40}$/.test(obj.commit)) errors.push('commit 必须为 7-40 位十六进制 git sha');
    if (typeof obj.measuredAt !== 'string' || Number.isNaN(Date.parse(obj.measuredAt))) errors.push('measuredAt 必须为 ISO 时间');
    if (!obj.verify || !isFiniteNumber(obj.verify.passed) || !isFiniteNumber(obj.verify.failed)
        || !isFiniteNumber(obj.verify.total) || obj.verify.zeroErrors !== true)
    {
        errors.push('verify 字段不完整或 zeroErrors 非 true');
    }
    else if (obj.verify.failed !== 0 || obj.verify.passed !== obj.verify.total)
    {
        errors.push(`verify 未全通过（passed=${obj.verify.passed}/${obj.verify.total}, failed=${obj.verify.failed}）`);
    }
    if (!obj.environment || typeof obj.environment !== 'object') errors.push('缺少 environment');
    if (!obj.assets || typeof obj.assets !== 'object') errors.push('缺少 assets');
    const std = obj.metrics?.standard;
    const big = obj.metrics?.big;

    if (!std || typeof std !== 'object') errors.push('缺少 metrics.standard');
    if (!big || typeof big !== 'object') errors.push('缺少 metrics.big');
    const stdNums: [string, unknown][] = [
        ['viewport', std?.viewport],
        ['sourceTriangles', std?.sourceTriangles],
        ['totalClusters', std?.totalClusters],
        ['selectedClusters', std?.selectedClusters],
        ['baseNonBgPixels', std?.baseNonBgPixels],
        ['fxaaDiffStrongRatio', std?.fxaaDiffStrongRatio],
        ['fxaaEdgeBaseMean', std?.fxaaEdgeBaseMean],
        ['fxaaEdgeStrongMean', std?.fxaaEdgeStrongMean],
        ['msaaStrongDiffRatio', std?.msaaStrongDiffRatio],
        ['msaaMemoryBytes', std?.msaaMemoryBytes],
        ['iblStrongDiffRatio', std?.iblStrongDiffRatio],
        ['ssaoMeanAbsDiff', std?.ssaoMeanAbsDiff],
        ['ssaoDarkenedPixels', std?.ssaoDarkenedPixels],
        ['ssaoRadiusWorld1x', std?.ssaoRadiusWorld1x],
        ['ssaoRadiusPxRatio', std?.ssaoRadiusPxRatio],
        ['sharedShadowDiffPixels', std?.sharedShadowDiffPixels],
        ['triCullInput', std?.triCullInput],
        ['triCullVisible', std?.triCullVisible],
        ['triCullOverflow', std?.triCullOverflow],
        ['submitP95Base', std?.submitP95Base],
        ['submitP95AllOn', std?.submitP95AllOn],
        ['mobileChecks', std?.mobileChecks],
        ['mobileFail', std?.mobileFail],
    ];
    const bigNums: [string, unknown][] = [
        ['sourceTriangles', big?.sourceTriangles],
        ['totalClusters', big?.totalClusters],
        ['totalPages', big?.totalPages],
        ['firstFrameMs', big?.firstFrameMs],
        ['deviceTotalMB', big?.deviceTotalMB],
        ['qualityTotalBytes', big?.qualityTotalBytes],
        ['selectedClusters', big?.selectedClusters],
        ['triCullInput', big?.triCullInput],
        ['triCullVisible', big?.triCullVisible],
        ['triCullOverflow', big?.triCullOverflow],
        ['gpuCpuVisibleDelta', big?.gpuCpuVisibleDelta],
        ['gpuCpuMissingPlusExtra', big?.gpuCpuMissingPlusExtra],
    ];

    for (const [name, value] of stdNums)
    {
        if (name === 'viewport')
        {
            if (!Array.isArray(value) || value.length !== 2 || !isFiniteNumber(value[0]) || !isFiniteNumber(value[1]))
            {
                errors.push('metrics.standard.viewport 必须为 [w,h]');
            }
        }
        else if (!isFiniteNumber(value))
        {
            errors.push(`metrics.standard.${name} 缺失或非有限数值`);
        }
    }
    for (const [name, value] of bigNums)
    {
        if (!isFiniteNumber(value)) errors.push(`metrics.big.${name} 缺失或非有限数值`);
    }
    for (const [name, value] of [
        ['indirectCullArgs', std?.indirectCullArgs],
        ['indirectTriArgs', std?.indirectTriArgs],
    ] as [string, unknown][])
    {
        if (!Array.isArray(value) || value.length !== 3 || !value.every(isFiniteNumber)) errors.push(`metrics.standard.${name} 必须为 [x,y,z]`);
    }
    for (const [name, value] of [
        ['indirectCullArgs', big?.indirectCullArgs],
        ['indirectTriArgs', big?.indirectTriArgs],
    ] as [string, unknown][])
    {
        if (!Array.isArray(value) || value.length !== 3 || !value.every(isFiniteNumber)) errors.push(`metrics.big.${name} 必须为 [x,y,z]`);
    }

    return { ok: errors.length === 0, errors };
}

/** 评测标准资产指标是否满足阈值（纯函数；供 CI 单测与本地脚本共用口径） */
export function evaluatePhaseCStandardThresholds(
    thresholds: PhaseCThresholdsFile,
    std: PhaseCStandardSummaryMetrics,
): PhaseCThresholdEvaluation
{
    const t = thresholds.standard;
    const checks: PhaseCThresholdCheck[] = [];
    const add = (id: string, pass: boolean, detail: string): void => { checks.push({ id, pass, detail }); };

    add('sourceTriangles', std.sourceTriangles === t.assetSourceTriangles, `sourceTriangles=${std.sourceTriangles} expected=${t.assetSourceTriangles}`);
    const fxaaEdgeRatio = std.fxaaEdgeStrongMean / std.fxaaEdgeBaseMean;

    add('fxaa-edge', fxaaEdgeRatio <= (t.fxaa?.maxEdgeMeanRatio ?? 0.995), `edgeMeanRatio=${fxaaEdgeRatio.toFixed(4)} ≤ ${t.fxaa?.maxEdgeMeanRatio ?? 0.995}`);
    add('fxaa-diff', std.fxaaDiffStrongRatio <= (t.fxaa?.maxStrongDiffRatio ?? 0.03) && std.fxaaDiffRatio <= (t.fxaa?.maxDiffRatio ?? 0.15),
        `strong=${std.fxaaDiffStrongRatio} diff=${std.fxaaDiffRatio}`);
    const msaaEdgeRatio = std.msaaEdgeStrongMean / std.fxaaEdgeBaseMean;

    add('msaa4-edge', msaaEdgeRatio <= (t.msaa4?.maxEdgeMeanRatio ?? 1.0), `edgeMeanRatio=${msaaEdgeRatio.toFixed(4)} ≤ ${t.msaa4?.maxEdgeMeanRatio ?? 1.0}`);
    add('msaa4-diff', std.msaaStrongDiffRatio <= (t.msaa4?.maxStrongDiffRatio ?? 0.02) && std.msaaDiffRatio <= (t.msaa4?.maxDiffRatio ?? 0.15),
        `strong=${std.msaaStrongDiffRatio} diff=${std.msaaDiffRatio}`);
    const expectedMsaaBytes = std.viewport[0] * std.viewport[1] * (8 + 4) * 4;

    add('msaa4-memory', std.msaaMemoryBytes === expectedMsaaBytes, `msaaBytes=${std.msaaMemoryBytes} expected=${expectedMsaaBytes}`);
    add('ibl-diff', std.iblStrongDiffRatio >= (t.ibl?.minStrongDiffRatio ?? 0.005) && std.iblMeanAbsDiff > 0,
        `strong=${std.iblStrongDiffRatio} mean=${std.iblMeanAbsDiff}`);
    add('ssao-diff', std.ssaoMeanAbsDiff >= (t.ssao?.minMeanAbsDiff ?? 0.02)
        && std.ssaoMeanAbsDiff <= (t.ssao?.maxMeanAbsDiff ?? 12)
        && std.ssaoDarkenedPixels >= (t.ssao?.minDarkenedPixels ?? 200),
    `mean=${std.ssaoMeanAbsDiff} darkened=${std.ssaoDarkenedPixels}`);
    add('ssao-scale', std.ssaoRadiusWorld1x > 0 && std.ssaoRadiusPxRatio > 0 && Number.isFinite(std.ssaoRadiusPxRatio),
        `radius1x=${std.ssaoRadiusWorld1x} pxRatio=${std.ssaoRadiusPxRatio}`);
    add('shared-shadow-diff', std.sharedShadowDiffPixels >= (t.sharedShadow?.minDiffPixels ?? 100) && std.sharedShadowStrongDiffRatio < 0.1,
        `diffPixels=${std.sharedShadowDiffPixels} strong=${std.sharedShadowStrongDiffRatio}`);
    const cullWorkgroups = Math.ceil(std.totalClusters / 64);
    const triWorkgroups = Math.ceil(std.selectedClusters / 64);

    add('indirect-cull-args', std.indirectCullArgs[0] === cullWorkgroups && std.indirectCullArgs[1] === 1 && std.indirectCullArgs[2] === 1,
        `actual=${std.indirectCullArgs.join(',')} expected=${cullWorkgroups},1,1`);
    add('indirect-tri-args', std.indirectTriArgs[0] === triWorkgroups && std.indirectTriArgs[1] === 1 && std.indirectTriArgs[2] === 1,
        `actual=${std.indirectTriArgs.join(',')} expected=${triWorkgroups},1,1`);
    add('tri-cull-gpu-cpu', std.triGpuCpuMissing === 0 && std.triGpuCpuExtra === 0 && std.triCullOverflow === 0,
        `missing=${std.triGpuCpuMissing} extra=${std.triGpuCpuExtra} overflow=${std.triCullOverflow}`);
    add('tri-cull-stats', std.triCullInput === 88727 && std.triCullVisible === 49371 && std.triCullBackface === 37530 && std.triCullSmall === 1826,
        `input=${std.triCullInput} visible=${std.triCullVisible} backface=${std.triCullBackface} small=${std.triCullSmall}`);
    add('perf', Math.max(std.submitP95Base, std.submitP95AllOn) <= (t.perf?.maxSubmitP95Ms ?? 120),
        `submitP95Base=${std.submitP95Base} allOn=${std.submitP95AllOn} budget=${t.perf?.maxSubmitP95Ms ?? 120}`);
    add('mobile', std.mobileChecks === 20 && std.mobileFail === 0, `checks=${std.mobileChecks} fail=${std.mobileFail}`);

    return { ok: checks.every((c) => c.pass), checks };
}

/** 评测 10M+ 指标是否满足阈值（纯函数；摘要中的大资产测量来自本地 citadel_1024.vgc，不入库） */
export function evaluatePhaseCBigThresholds(
    thresholds: PhaseCThresholdsFile,
    big: PhaseCBigSummaryMetrics,
): PhaseCThresholdEvaluation
{
    const t = thresholds.big;
    const checks: PhaseCThresholdCheck[] = [];
    const add = (id: string, pass: boolean, detail: string): void => { checks.push({ id, pass, detail }); };

    add('sourceTriangles', big.sourceTriangles === (t.sourceTriangles ?? 12582912), `sourceTriangles=${big.sourceTriangles}`);
    add('totalClusters', big.totalClusters === (t.totalClusters ?? 226443), `totalClusters=${big.totalClusters}`);
    add('load-budget', big.firstFrameMs <= (t.maxLoadMs ?? 90000), `firstFrameMs=${big.firstFrameMs} ≤ ${t.maxLoadMs ?? 90000}`);
    add('device-memory-budget', big.deviceTotalMB * 1024 * 1024 <= (t.maxDeviceTotalBytes ?? 838860800), `deviceTotalMB=${big.deviceTotalMB}`);
    add('quality-memory-budget', big.qualityTotalBytes <= (t.maxQualityBytes ?? 40 * 1024 * 1024), `qualityTotalBytes=${big.qualityTotalBytes}`);
    const cullWorkgroups = Math.ceil(big.totalClusters / 64);
    const triWorkgroups = Math.ceil(big.selectedClusters / 64);

    add('indirect-cull-args', big.indirectCullArgs[0] === cullWorkgroups && big.indirectCullArgs[1] === 1 && big.indirectCullArgs[2] === 1,
        `actual=${big.indirectCullArgs.join(',')} expected=${cullWorkgroups},1,1`);
    add('indirect-tri-args', big.indirectTriArgs[0] === triWorkgroups && big.indirectTriArgs[1] === 1 && big.indirectTriArgs[2] === 1,
        `actual=${big.indirectTriArgs.join(',')} expected=${triWorkgroups},1,1`);
    const tol = t.gpuCpuTolerance ?? 16;

    add('tri-cull-gpu-cpu-tolerance', Math.abs(big.gpuCpuVisibleDelta) <= tol && big.gpuCpuMissingPlusExtra <= tol,
        `visibleDelta=${big.gpuCpuVisibleDelta} missing+extra=${big.gpuCpuMissingPlusExtra} tol=${tol}`);
    add('tri-cull-overflow', big.triCullOverflow === (t.overflow ?? 0) && big.triCullOverflow === 0, `overflow=${big.triCullOverflow}`);
    add('phase-c-enabled', big.phaseCFxaa && big.phaseCIbl && big.phaseCSsao && big.shadowMode === 'shared',
        `fxaa=${big.phaseCFxaa} ibl=${big.phaseCIbl} ssao=${big.phaseCSsao} shadow=${big.shadowMode}`);

    return { ok: checks.every((c) => c.pass), checks };
}

/** 合并评测标准 + 10M+ 阈值（门禁入口） */
export function evaluatePhaseCEvidence(
    thresholds: PhaseCThresholdsFile,
    summary: PhaseCSummaryFile,
): PhaseCThresholdEvaluation
{
    const checks = [
        ...evaluatePhaseCStandardThresholds(thresholds, summary.metrics.standard).checks,
        ...evaluatePhaseCBigThresholds(thresholds, summary.metrics.big).checks,
    ];

    return { ok: checks.every((c) => c.pass), checks };
}
