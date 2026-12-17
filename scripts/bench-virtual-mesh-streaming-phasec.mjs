#!/usr/bin/env node
/**
 * #1059 Phase C 量化基准脚本（Node 22 + vitest 独立进程，可合并浏览器实测报告）：
 *  - 跨 runtime 统一 GPU 4 KB 页池 vs 每 runtime 独立 arena（世界 3 资产 + citadel_128 真实页尺寸）；
 *  - feedback ring 大场景自适应/上限（citadel_1024 场景规模参数，来源 Phase B 浏览器实测记录）；
 *  - 低预算准入控制 churn 对照（citadel_128 2 MB 模型 / 20 轮 pump）；
 *  - 共享 Worker 解码池（3 资产 × 4 worker vs 3 个独立池）；
 *  - 可选合并 Phase C 浏览器报告（--browser-report）。
 *
 * Usage:
 *   node scripts/bench-virtual-mesh-streaming-phasec.mjs \
 *     --out docs/benchmarks/1059c-streaming-phasec.json \
 *     --csv docs/benchmarks/1059c-streaming-phasec.csv \
 *     --browser-report docs/benchmarks/1059c-streaming-phasec-browser.json
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');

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
const outJson = resolve(args.out || join(repoRoot, 'docs/benchmarks/1059c-streaming-phasec.json'));
const outCsv = resolve(args.csv || outJson.replace(/\.json$/i, '.csv'));
const rawPath = join(repoRoot, 'tmp', 'phasec-bench-raw.json');
const browserReportPath = args.browserReport ? resolve(args.browserReport) : null;

mkdirSync(dirname(rawPath), { recursive: true });
mkdirSync(dirname(outJson), { recursive: true });

let browserReport = null;

if (browserReportPath && existsSync(browserReportPath))
{
    browserReport = JSON.parse(readFileSync(browserReportPath, 'utf8'));
}

const vitestBin = join(repoRoot, 'node_modules', 'vitest', 'vitest.mjs');
const run = spawnSync(process.execPath, [vitestBin, 'run', 'packages/virtual-mesh/test/streamingPhaseCBench.spec.ts', '--silent'], {
    cwd: repoRoot,
    env: { ...process.env, VM_STREAMING_PHASEC_BENCH_OUT: rawPath },
    encoding: 'utf8',
});

if (run.status !== 0)
{
    console.error(run.stdout?.slice(-3000));
    console.error(run.stderr?.slice(-3000));
    throw new Error(`phasec bench vitest failed (status=${run.status})`);
}
if (!existsSync(rawPath))
{
    throw new Error(`phasec bench raw output missing: ${rawPath}`);
}

const bench = JSON.parse(readFileSync(rawPath, 'utf8'));

if (browserReport)
{
    bench.browser = {
        format: browserReport.format,
        meta: browserReport.meta,
        summary: browserReport.summary,
        worldShared: browserReport.scenarios?.worldStreamingSharedGpu ? {
            converged: browserReport.scenarios.worldStreamingSharedGpu.converged,
            worldStats: browserReport.scenarios.worldStreamingSharedGpu.worldStats,
            sharedGpuPool: browserReport.scenarios.worldStreamingSharedGpu.sharedGpuPool,
            contentChecks: browserReport.scenarios.worldStreamingSharedGpu.contentChecks?.map((c) => ({ owner: c.owner, ok: c.ok, diffs: c.diffs, layout: c.layout })),
            layoutsSummary: {
                relationOk: browserReport.scenarios.worldStreamingSharedGpu.layouts?.relationOk,
                disjoint: browserReport.scenarios.worldStreamingSharedGpu.layouts?.disjoint,
                layoutCount: browserReport.scenarios.worldStreamingSharedGpu.layouts?.layouts?.length,
            },
            dispose: browserReport.scenarios.worldStreamingSharedGpu.dispose,
            runtimeSummaries: browserReport.scenarios.worldStreamingSharedGpu.runtimeSummaries?.map((r) => ({
                owner: r.sharedGpuOwnerId,
                active: r.active,
                workerMode: r.workerMode,
                ring: [r.feedbackRingSize, r.feedbackRingCapacity],
                memory: r.memory,
                pool: r.pool,
                controller: r.controller,
            })),
        } : null,
        worldIndependent: browserReport.scenarios?.worldStreamingIndependent ?? null,
        worldTexturesCompare: browserReport.scenarios?.worldTexturesCompare ?? null,
        large: {
            converged: browserReport.scenarios?.largeStreaming ?? null,
            pressureBaseline: browserReport.scenarios?.largeStreamingPressureBaseline ?? null,
            pressureAdmission: browserReport.scenarios?.largeStreamingPressureAdmission ?? null,
        },
        screenshots: (browserReport.screenshots ?? []).map((s) => ({ name: s.name, width: s.width, height: s.height, nonBackgroundRatio: s.nonBackgroundRatio, avg: s.avg, meta: s.meta })),
    };
}

writeFileSync(outJson, `${JSON.stringify(bench, null, 2)}\n`);

const rows = [];
const add = (section, metric, value, unit = '', note = '') =>
{
    rows.push([section, metric, value === null || value === undefined ? '' : value, unit, note]);
};
const w = bench.worldUnifiedGpuPool;
const c128 = bench.citadel128UnifiedGpuPool;
const ring = bench.feedbackRingAdaptive;
const adm = bench.admissionChurn;
const workers = bench.sharedDecodePool;

add('worldUnifiedGpuPool', 'assets', w.assets.map((a) => a.id).join('+'), '', `pages=${w.assets.map((a) => a.pages).join('/')}`);
add('worldUnifiedGpuPool', 'budgetBytes', w.budgetBytes, 'B');
add('worldUnifiedGpuPool', 'independentArenaBytes', w.independentArenaBytes, 'B', '3 runtime × 8 MB 固定槽位预分配（payload+render）');
add('worldUnifiedGpuPool', 'sharedGpuBufferBytes', w.sharedGpuBufferBytes, 'B', '统一 GPU 4KB 页池真实缓冲（pos/normal/indices/payload）');
add('worldUnifiedGpuPool', 'independentTotalBytesWithMeta', w.independentTotalBytesWithMeta, 'B');
add('worldUnifiedGpuPool', 'sharedTotalBytesWithMeta', w.sharedTotalBytesWithMeta, 'B');
add('worldUnifiedGpuPool', 'savedBytes', w.savedBytes, 'B');
add('worldUnifiedGpuPool', 'savedPercent', w.savedPercent, '%');
add('citadel128UnifiedGpuPool', 'slotBytes', c128.slotBytes, 'B');
add('citadel128UnifiedGpuPool', 'fixedCapacitySlots', c128.fixedCapacitySlots, 'pages');
add('citadel128UnifiedGpuPool', 'unifiedPoolPagesFit', c128.unifiedPoolPagesFit, 'pages', '推荐流比例 + 4KB 流块分配');
add('citadel128UnifiedGpuPool', 'capacityGainPercent', c128.capacityGainPercent, '%');
add('citadel128UnifiedGpuPool', 'memorySavedForSamePageCountPercent', c128.memorySavedForSamePageCountPercent, '%');
add('citadel128UnifiedGpuPool', 'recommendedShares', JSON.stringify(c128.recommendedShares), '', 'vertex/indices/payload');
add('feedbackRingAdaptive', 'legacyRingSize', ring.legacyRingSize, 'slots');
add('feedbackRingAdaptive', 'adaptiveInitialSize', ring.adaptivePolicy.initialSize, 'slots');
add('feedbackRingAdaptive', 'adaptiveCapacity', ring.adaptivePolicy.capacity, 'slots');
add('feedbackRingAdaptive', 'selectedClustersDefaultView', ring.selectedClustersDefaultView, 'clusters');
add('feedbackRingAdaptive', 'legacyDroppedEntriesPerFrame', ring.legacyDroppedEntriesPerFrame, 'entries');
add('feedbackRingAdaptive', 'legacyDroppedRatio', ring.legacyDroppedRatio, '');
add('feedbackRingAdaptive', 'adaptiveDroppedEntriesDefaultView', ring.adaptiveDroppedEntriesDefaultView, 'entries');
add('feedbackRingAdaptive', 'readbackBytesLegacy', ring.readbackBytesLegacy, 'B');
add('feedbackRingAdaptive', 'readbackBytesAdaptiveInitial', ring.readbackBytesAdaptiveInitial, 'B');
add('feedbackRingAdaptive', 'clearWorkgroupsLegacy', ring.clearWorkgroupsLegacy, '');
add('feedbackRingAdaptive', 'clearWorkgroupsAdaptiveCapacity', ring.clearWorkgroupsAdaptiveCapacity, '');
for (const key of ['baseline', 'admission'])
{
    const a = adm[key];

    add('admissionChurn', `${key}.evictions`, a.evictions, 'pages');
    add('admissionChurn', `${key}.installs`, a.installs, 'pages');
    add('admissionChurn', `${key}.requests`, a.requests, 'pages');
    add('admissionChurn', `${key}.deferredRequests`, a.deferredRequests, 'pages');
    add('admissionChurn', `${key}.lastDemandCoverage`, a.lastDemandCoverage, '');
    add('admissionChurn', `${key}.converged`, a.converged, '');
}
add('admissionChurn', 'evictionReductionPercent', adm.evictionReductionPercent, '%');
add('admissionChurn', 'requestReductionPercent', adm.requestReductionPercent, '%');
add('sharedDecodePool', 'independentPoolsWorkers', workers.independentPoolsWorkers, 'workers');
add('sharedDecodePool', 'sharedPoolWorkers', workers.sharedPoolWorkers, 'workers');
add('sharedDecodePool', 'workerReductionPercent', workers.workerReductionPercent, '%');

if (bench.browser)
{
    const b = bench.browser;

    if (b.worldShared?.sharedGpuPool)
    {
        add('browser.worldShared', 'gpuBufferBytes', b.worldShared.sharedGpuPool.gpuBufferBytes, 'B');
        add('browser.worldShared', 'usedBytes', b.worldShared.sharedGpuPool.usedBytes, 'B');
        add('browser.worldShared', 'owners', b.worldShared.sharedGpuPool.owners, '');
        add('browser.worldShared', 'residentPages', b.worldShared.sharedGpuPool.residentPages, 'pages');
        add('browser.worldShared', 'contentMismatches', (b.worldShared.contentChecks ?? []).reduce((n, c) => n + Object.values(c.diffs ?? {}).reduce((m, d) => m + d.mismatches, 0), 0), 'bytes');
        add('browser.worldShared', 'decodePoolWorkers', b.worldShared.worldStats?.decodePoolWorkerCount ?? '', 'workers');
        add('browser.worldShared', 'texturePeakConcurrent', b.worldShared.worldStats?.texturePeakConcurrent ?? '', '');
        add('browser.worldShared', 'textureLoadMs', b.worldShared.worldStats?.textureLoadMs ?? '', 'ms');
    }
    if (b.worldIndependent)
    {
        add('browser.worldIndependent', 'independentArenaBytes', b.worldIndependent.memoryCompare?.independentRenderPayloadArenaBytes ?? '', 'B');
        add('browser.worldIndependent', 'savedPercent', b.worldIndependent.memoryCompare?.savedPercent ?? '', '%');
        add('browser.worldIndependent', 'renderStrongDiffRatio', b.worldIndependent.renderCompare?.strongDiffRatio ?? '', '');
    }
    if (b.large?.converged?.stats)
    {
        const s = b.large.converged;
        const st = s.stats;

        add('browser.largeConverged', 'converged', s.converged, '');
        add('browser.largeConverged', 'ringSize', st.feedbackRingSize, 'slots');
        add('browser.largeConverged', 'ringCapacity', st.feedbackRingCapacity, 'slots');
        add('browser.largeConverged', 'ringOverflowFrames', st.controller?.feedbackRingOverflowFrames ?? '', '');
        add('browser.largeConverged', 'firstConvergedMs', st.firstConvergedMs, 'ms');
        add('browser.largeConverged', 'rangeRequestsTotal', st.rangeRequestsTotal, 'req');
        add('browser.largeConverged', 'rangeBytesFetched', st.rangeBytesFetched, 'B');
        add('browser.largeConverged', 'mainThreadDecodeMs', st.asset?.mainThreadDecodeMs ?? 0, 'ms');
        add('browser.largeConverged', 'residentSlots', st.pool?.residentSlots, 'pages');
    }
    if (b.large?.pressureBaseline?.stats && b.large?.pressureAdmission?.stats)
    {
        const base = b.large.pressureBaseline.stats;
        const on = b.large.pressureAdmission.stats;

        add('browser.largePressureBaseline', 'evictions', base.pool?.evictions, 'pages');
        add('browser.largePressureBaseline', 'rangeRequestsTotal', base.rangeRequestsTotal, 'req');
        add('browser.largePressureBaseline', 'rangeBytesFetched', base.rangeBytesFetched, 'B');
        add('browser.largePressureBaseline', 'deferredRequests', base.controller?.deferredRequests, 'pages');
        add('browser.largePressureBaseline', 'converged', base.controller?.converged, '');
        add('browser.largePressureAdmission', 'evictions', on.pool?.evictions, 'pages');
        add('browser.largePressureAdmission', 'rangeRequestsTotal', on.rangeRequestsTotal, 'req');
        add('browser.largePressureAdmission', 'rangeBytesFetched', on.rangeBytesFetched, 'B');
        add('browser.largePressureAdmission', 'deferredRequests', on.controller?.deferredRequests, 'pages');
        add('browser.largePressureAdmission', 'admissionAdmitted', on.controller?.admissionAdmitted, 'pages');
        add('browser.largePressureAdmission', 'cooldownSkipped', on.controller?.admissionCooldownSkipped, 'pages');
        add('browser.largePressureAdmission', 'lastDemandCoverage', on.controller?.lastDemandCoverage, '');
        add('browser.largePressureAdmission', 'converged', on.controller?.converged, '');
        add('browser.largePressureAdmission', 'evictionReductionPercent', base.pool?.evictions > 0 ? Number(((base.pool.evictions - on.pool.evictions) / base.pool.evictions * 100).toFixed(2)) : '', '%');
        add('browser.largePressureAdmission', 'rangeRequestReductionPercent', base.rangeRequestsTotal > 0 ? Number(((base.rangeRequestsTotal - on.rangeRequestsTotal) / base.rangeRequestsTotal * 100).toFixed(2)) : '', '%');
    }
}

const csv = ['section,metric,value,unit,note', ...rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(','))].join('\n');

writeFileSync(outCsv, `${csv}\n`);
console.log(`bench phasec: ${outJson}`);
console.log(`bench phasec csv: ${outCsv}`);
console.log(`rows: ${rows.length}`);
