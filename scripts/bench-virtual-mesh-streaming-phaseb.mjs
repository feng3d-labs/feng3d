#!/usr/bin/env node
/**
 * #1059 Phase B 量化基准脚本（Node 22 + vitest 独立进程）：
 *  - 共享 4 KB 块页池 vs 固定槽位（citadel_128 真实页尺寸）；
 *  - ghost-ancestor bypass 跳过祖先页/字节；
 *  - feedback 回读降频（fixed 2/4 vs adaptive 1..16，40 ms/次回读）回读开销与需求发现延迟；
 *  - 多资产多实例 DAG 驻留去重/共享引用；
 *  - 可选合并浏览器实测报告（--browser-report）输出统一 JSON/CSV。
 *
 * Usage:
 *   node scripts/bench-virtual-mesh-streaming-phaseb.mjs \
 *     --out docs/benchmarks/1059b-streaming-phaseb.json \
 *     --csv docs/benchmarks/1059b-streaming-phaseb.csv \
 *     --browser-report docs/benchmarks/1059b-streaming-phaseb-browser.json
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
const outJson = resolve(args.out || join(repoRoot, 'docs/benchmarks/1059b-streaming-phaseb.json'));
const outCsv = resolve(args.csv || outJson.replace(/\.json$/i, '.csv'));
const rawPath = join(repoRoot, 'tmp', 'phaseb-bench-raw.json');
const browserReportPath = args.browserReport ? resolve(args.browserReport) : null;

mkdirSync(dirname(rawPath), { recursive: true });
mkdirSync(dirname(outJson), { recursive: true });

// 快照浏览器报告（若提供），避免被 rerun 覆盖/顺序影响
let browserReport = null;

if (browserReportPath && existsSync(browserReportPath))
{
    browserReport = JSON.parse(readFileSync(browserReportPath, 'utf8'));
}

const vitestBin = join(repoRoot, 'node_modules', 'vitest', 'vitest.mjs');
const spawn = spawnSync(process.execPath, [vitestBin, 'run', 'packages/virtual-mesh/test/streamingPhaseBBench.spec.ts', '--silent'], {
    cwd: repoRoot,
    env: { ...process.env, VM_STREAMING_PHASEB_BENCH_OUT: rawPath },
    encoding: 'utf8',
});

if (spawn.status !== 0)
{
    console.error(spawn.stdout?.slice(-3000));
    console.error(spawn.stderr?.slice(-3000));
    throw new Error(`phaseb bench vitest failed (status=${spawn.status})`);
}
if (!existsSync(rawPath))
{
    throw new Error(`phaseb bench raw output missing: ${rawPath}`);
}

const bench = JSON.parse(readFileSync(rawPath, 'utf8'));

if (browserReport)
{
    bench.browser = {
        format: browserReport.format,
        meta: browserReport.meta,
        summary: browserReport.summary,
        worldStreaming: {
            default: browserReport.scenarios?.worldStreamingDefault ? {
                worldStats: browserReport.scenarios.worldStreamingDefault.worldStats,
                rangePlan: browserReport.scenarios.worldStreamingDefault.rangePlan,
                runtimes: browserReport.scenarios.worldStreamingDefault.runtimeSummaries,
            } : null,
            views: browserReport.scenarios?.worldStreamingViews ?? null,
            staticCompare: browserReport.scenarios?.worldStaticCompare ?? null,
            errorIsolation: browserReport.scenarios?.worldStreamingErrorIsolation ? {
                worldStats: browserReport.scenarios.worldStreamingErrorIsolation.worldStats,
                assetErrors: browserReport.scenarios.worldStreamingErrorIsolation.assetErrors,
                runtimeSummaries: browserReport.scenarios.worldStreamingErrorIsolation.runtimeSummaries,
            } : null,
            fallback: browserReport.scenarios?.worldStreamingFallback ?? null,
        },
        large: {
            converged: browserReport.scenarios?.largeStreaming ?? null,
            pressure: browserReport.scenarios?.largeStreamingPressure ?? null,
        },
        screenshots: (browserReport.screenshots ?? []).map((s) => ({ name: s.name, width: s.width, height: s.height, nonBackgroundRatio: s.nonBackgroundRatio, avg: s.avg, meta: s.meta })),
    };
}

writeFileSync(outJson, `${JSON.stringify(bench, null, 2)}\n`);

// CSV：扁平化关键指标（section, metric, value, unit, note）
const rows = [];
const add = (section, metric, value, unit = '', note = '') =>
{
    rows.push({ section, metric, value: value === null || value === undefined ? '' : value, unit, note });
};
const sp = bench.sharedPool;
const gh = bench.ghostAncestorBypass;
const fb = bench.feedbackThrottle;
const ma = bench.multiAssetResidency;
const fx = bench.fixedSlotReference;

add('sharedPool', 'asset', sp.asset, '', 'citadel_128 pages=200');
add('sharedPool', 'budgetBytes', sp.budgetBytes, 'B');
add('sharedPool', 'slotBytes', sp.slotBytes, 'B', 'fixed slot = maxPageBytes + maxVerts*20 + maxIndexWords*4');
add('sharedPool', 'actualTotalBytes', sp.actualTotalBytes, 'B', 'payload+render actual');
add('sharedPool', 'fixedSlotTotalBytes', sp.fixedSlotTotalBytes, 'B');
add('sharedPool', 'actualVsFixedRatio', sp.actualVsFixedRatio, 'x');
add('sharedPool', 'fixedCapacitySlots', sp.fixedCapacitySlots, 'pages');
add('sharedPool', 'sharedMaxPages', sp.sharedMaxPages, 'pages', '4KB blocks, refs protected');
add('sharedPool', 'theoreticalMaxPagesByBlocks', sp.theoreticalMaxPagesByBlocks, 'pages');
add('sharedPool', 'sharedPageGainPercent', sp.sharedPageGainPercent, '%');
add('sharedPool', 'sharedUsedBytes', sp.sharedUsedBytes, 'B');
add('sharedPool', 'fixedBytesForSameSharedPages', sp.fixedBytesForSameSharedPages, 'B');
add('sharedPool', 'memorySavedForSamePageCountPercent', sp.memorySavedForSamePageCountPercent, '%');
add('sharedPool', 'sharedArenaPeakUsedBlocks', sp.sharedArenaPeakUsedBlocks, 'blocks');
add('sharedPool', 'lruHitRateSteady', sp.lruHitRateSteady, '', 'shared pool 5-cycle demand all 200 pages');
add('sharedPool', 'fixedHitRateSameDemand', sp.fixedHitRateSameDemand, '', 'fixed pool capacity/200');
add('fixedSlotReference', 'capacitySlots', fx.capacitySlots, 'slots');
add('fixedSlotReference', 'fixedPreallocatedBytes', fx.fixedPreallocatedBytes, 'B');
add('fixedSlotReference', 'payloadArenaPlusRenderArenaBytesAt8MB', fx.payloadArenaPlusRenderArenaBytesAt8MB, 'B');
add('ghostBypass', 'leafPages', gh.leafPages, 'pages');
add('ghostBypass', 'bypassPlannedPages', gh.bypassPlannedPages, 'pages');
add('ghostBypass', 'closurePlannedPages', gh.closurePlannedPages, 'pages');
add('ghostBypass', 'ancestorClosureExtraPages', gh.ancestorClosureExtraPages, 'pages');
add('ghostBypass', 'ghostAncestors', gh.ghostAncestors, 'pages');
add('ghostBypass', 'bypassedPages', gh.bypassedPages, 'pages');
add('ghostBypass', 'bypassedEdges', gh.bypassedEdges, 'edges');
add('ghostBypass', 'maxGhostDepth', gh.maxGhostDepth, 'edges');
add('ghostBypass', 'ancestorBytesSkipped', gh.ancestorBytesSkipped, 'B');
add('ghostBypass', 'bytesSkippedPercent', gh.bytesSkippedPercent, '%');
add('ghostBypass', 'blockedPages', gh.blockedPages, 'pages');
for (const p of fb.policies)
{
    add('feedbackThrottle', `${p.policy}.reads`, p.reads, 'reads', `${fb.scenario}`);
    add('feedbackThrottle', `${p.policy}.skippedFrames`, p.skippedFrames, 'frames');
    add('feedbackThrottle', `${p.policy}.totalReadMs`, p.totalReadMs, 'ms');
    add('feedbackThrottle', `${p.policy}.readbackOverheadSavedPercentVsFixed2`, p.readbackOverheadSavedPercentVsFixed2, '%');
    add('feedbackThrottle', `${p.policy}.effectiveIntervalFinal`, p.effectiveIntervalFinal, 'frames');
    add('feedbackThrottle', `${p.policy}.detectionLatencyFrames`, p.detectionLatencyFrames, 'frames');
    add('feedbackThrottle', `${p.policy}.detectionLatencyMs`, p.detectionLatencyMs, 'ms');
}
add('multiAssetResidency', 'assets', ma.assets, '');
add('multiAssetResidency', 'instances', ma.instances, '');
add('multiAssetResidency', 'uniquePages', ma.uniquePages, 'pages');
add('multiAssetResidency', 'totalRefs', ma.totalRefs, 'refs');
add('multiAssetResidency', 'sharedPages', ma.sharedPages, 'pages');
add('multiAssetResidency', 'duplicateRefsSaved', ma.duplicateRefsSaved, 'refs');
add('multiAssetResidency', 'roots', ma.roots, 'pages');
add('multiAssetResidency', 'ghostAncestors', ma.ghostBypass.ghostAncestors, 'pages');
if (bench.browser)
{
    const w = bench.browser.worldStreaming;
    const ws = w.default?.worldStats;

    add('browser.worldStreaming', 'worldFileBytes', ws?.fileBytes ?? '', 'B');
    add('browser.worldStreaming', 'rangeRequests206', ws?.rangeRequests206 ?? '', 'requests');
    add('browser.worldStreaming', 'rangeBytesFetched', ws?.rangeBytesFetched ?? '', 'B');
    add('browser.worldStreaming', 'openedAssets', ws?.openedAssetCount ?? '', 'assets');
    add('browser.worldStreaming', 'texturesLoaded', ws?.texturesLoaded ?? '', 'textures');
    add('browser.worldStreaming', 'peakConcurrentSlices', ws?.peakConcurrentSlices ?? '', 'tasks');
    const rs = w.default?.runtimes ?? [];

    for (const r of rs)
    {
        const id = (r.assetUrl || '').split('#').pop();

        add('browser.worldStreaming', `runtime.${id}.rangeRequests`, r.range?.requests ?? '', 'requests');
        if (r.pool)
        {
            add('browser.worldStreaming', `runtime.${id}.poolCapacitySlots`, r.pool.capacitySlots ?? '', 'slots');
            add('browser.worldStreaming', `runtime.${id}.poolHitRate`, r.pool.hitRate ?? '', '');
            add('browser.worldStreaming', `runtime.${id}.poolEvictions`, r.pool.evictions ?? '', 'pages');
        }
        add('browser.worldStreaming', `runtime.${id}.gpuFeedbackFrames`, r.controller?.gpuFeedbackFrames ?? '', 'frames');
        add('browser.worldStreaming', `runtime.${id}.feedbackSkippedReads`, r.controller?.feedbackSkippedReads ?? '', 'frames');
        add('browser.worldStreaming', `runtime.${id}.ghostAncestorsSkipped`, r.controller?.ghostAncestorsSkipped ?? '', 'ancestors');
        add('browser.worldStreaming', `runtime.${id}.workerJobs`, r.worker?.workerJobs ?? '', 'jobs');
        add('browser.worldStreaming', `runtime.${id}.mainThreadDecodeMs`, r.worker?.mainThreadDecodeMs ?? '', 'ms');
    }
    for (const [label, sc] of [['largeConverged', bench.browser.large.converged], ['largePressure', bench.browser.large.pressure]])
    {
        if (!sc || sc.skipped) continue;
        const st = sc.stats;
        const c = st?.controller;
        const p = st?.pool;

        add(`browser.${label}`, 'asset', sc.asset?.fileName ?? '', '', `bytes=${sc.asset?.bytes ?? ''} sha256=${sc.asset?.sha256 ?? ''}`);
        add(`browser.${label}`, 'sourceTriangles', sc.sourceTriangles ?? '', 'triangles');
        add(`browser.${label}`, 'totalPages', st?.totalPages ?? '', 'pages');
        add(`browser.${label}`, 'budgetMB', st?.budgetMB ?? '', 'MB');
        add(`browser.${label}`, 'converged', sc.converged ?? '', '');
        add(`browser.${label}`, 'firstFeedbackMs', st?.firstFeedbackMs ?? '', 'ms');
        add(`browser.${label}`, 'firstPageInstallMs', st?.firstPageInstallMs ?? '', 'ms');
        add(`browser.${label}`, 'firstConvergedMs', st?.firstConvergedMs ?? '', 'ms');
        add(`browser.${label}`, 'rangeRequestsTotal', st?.rangeRequestsTotal ?? '', 'requests');
        add(`browser.${label}`, 'rangeBytesFetched', st?.rangeBytesFetched ?? '', 'B');
        add(`browser.${label}`, 'workerMode', st?.workerMode ?? '', '');
        add(`browser.${label}`, 'workerJobs', st?.asset?.worker?.workerJobs ?? '', 'jobs');
        add(`browser.${label}`, 'mainThreadDecodeMs', st?.asset?.mainThreadDecodeMs ?? '', 'ms');
        add(`browser.${label}`, 'poolCapacitySlots', p?.capacitySlots ?? '', 'slots');
        add(`browser.${label}`, 'poolResidentSlots', p?.residentSlots ?? '', 'slots');
        add(`browser.${label}`, 'poolHitRate', p?.hitRate ?? '', '');
        add(`browser.${label}`, 'poolEvictions', p?.evictions ?? '', 'pages');
        add(`browser.${label}`, 'controllerDeferredRequests', c?.deferredRequests ?? '', 'pages');
        add(`browser.${label}`, 'ghostAncestorsSkipped', c?.ghostAncestorsSkipped ?? '', 'ancestors');
        add(`browser.${label}`, 'ghostBypassedEdges', c?.ghostBypassedEdges ?? '', 'edges');
        add(`browser.${label}`, 'feedbackReads', c?.feedbackReads ?? '', 'reads');
        add(`browser.${label}`, 'feedbackSkippedReads', c?.feedbackSkippedReads ?? '', 'frames');
        add(`browser.${label}`, 'feedbackEffectiveIntervalFrames', c?.feedbackEffectiveIntervalFrames ?? '', 'frames');
        add(`browser.${label}`, 'frameDtP50Ms', sc.frames?.frameDtP50 ?? '', 'ms');
        add(`browser.${label}`, 'frameDtP95Ms', sc.frames?.frameDtP95 ?? '', 'ms');
        add(`browser.${label}`, 'jsHeapUsedBytes', sc.memory?.jsHeap?.usedJSHeapSize ?? '', 'B');
        add(`browser.${label}`, 'deviceTotalMemoryBytes', sc.memory?.engine?.deviceTotalMemory ?? '', 'B');
    }
}

const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
const csv = ['section,metric,value,unit,note', ...rows.map((r) => [r.section, r.metric, r.value, r.unit, r.note].map(esc).join(','))].join('\n');

writeFileSync(outCsv, `${csv}\n`);
console.log(`[phaseb-bench] written ${outJson} and ${outCsv} (${rows.length} rows)`);
