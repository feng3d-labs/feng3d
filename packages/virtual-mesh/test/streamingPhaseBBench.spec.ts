/**
 * #1059 Phase B 量化基准（仅设置 VM_STREAMING_PHASEB_BENCH_OUT 时运行；CI 默认 skip）：
 *  - 共享 4 KB 块页池 vs 固定槽位预分配（citadel_128 真实页尺寸）：容量/占用/显存节省/命中率；
 *  - ghost-ancestor bypass：叶子页选择下跳过祖先下载数与字节节省；
 *  - feedback 回读降频：fixed(2/4) vs adaptive（40 ms 回读耗时、场景静止+新需求）回读次数/耗时/需求发现延迟；
 *  - 多资产多实例 DAG 驻留（world_demo.vwp1 3 资产 × 2 实例）：去重/共享引用/节省请求。
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';
import { createSharedPagePool } from '../src/GPU/shared-page-pool';
import { createStreamingPagePool } from '../src/GPU/streaming-page-pool';
import { buildPageDag, computeAncestorClosure, computeGhostAncestorBypass, planResidencyWithGhostBypass } from '../src/streaming/dag-residency';
import { createFeedbackThrottle } from '../src/streaming/feedback-throttle';
import { createMultiAssetDagResidency } from '../src/streaming/multi-asset-residency';
import { parseVgc } from '../src/format/vgc-format';
import { decodeAllVgcPages } from '../src/format/vgc-decode';
import { computePageUnpackLayout } from '../src/GPU/page-unpack';
import { parseVwp1 } from '../src/world/vwp1-format';
import { citadel128VgmPath, encodeVgcFromFile } from './helpers/streamingFixtures';

const outPath = process.env.VM_STREAMING_PHASEB_BENCH_OUT;
const suite = outPath ? describe : describe.skip;
const testDir = dirname(fileURLToPath(import.meta.url));
const worldDemoPath = join(testDir, '..', '..', 'feng3d', 'examples', 'resources', 'virtual-mesh', 'world', 'world_demo.vwp1');

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer
{
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function round(v: number, digits = 4): number
{
    const p = 10 ** digits;

    return Math.round(v * p) / p;
}

function clustersOfPages(vgc: any, pageSet: Set<number>): number[]
{
    const out: number[] = [];
    const clusters = vgc.parsed.clusters;

    for (let c = 0; c < clusters.count; c++) if (pageSet.has(clusters.pageId[c])) out.push(c);

    return out;
}

suite('@feng3d/virtual-mesh #1059 Phase B benchmark', () =>
{
    it('collect Phase B benchmarks', () =>
    {
        const result: Record<string, any> = {
            format: 'f3d-vm-streaming-phaseb-bench/1',
            generatedAt: new Date().toISOString(),
            node: process.version,
            platform: process.platform,
            arch: process.arch,
        };

        // ---------------- 1) 共享 4 KB 块页池 vs 固定槽位预分配 ----------------
        {
            const { buffer } = encodeVgcFromFile(citadel128VgmPath, 4);
            const vgc = parseVgc(toArrayBuffer(buffer));
            const decoded = decodeAllVgcPages(vgc, toArrayBuffer(buffer));
            const P = vgc.header.totalPages;
            const budgetBytes = 8 * 1024 * 1024;
            const blockBytes = 4096;
            let payloadTotal = 0;
            let renderTotal = 0;
            let maxVerts = 0;
            let maxIndexWords = 0;
            const pageSizes: number[] = [];
            const payloads: Uint8Array[] = [];
            const pageRender: number[] = [];

            for (let p = 0; p < P; p++)
            {
                const layout = computePageUnpackLayout(vgc.parsed, p);
                const payload = decoded.payloads[p];
                const renderBytes = layout.vertexCount * 20 + layout.indexWordCount * 4;

                payloads.push(payload);
                pageRender.push(renderBytes);
                pageSizes.push(payload.byteLength + renderBytes);
                payloadTotal += payload.byteLength;
                renderTotal += renderBytes;
                if (layout.vertexCount > maxVerts) maxVerts = layout.vertexCount;
                if (layout.indexWordCount > maxIndexWords) maxIndexWords = layout.indexWordCount;
            }
            const slotBytes = vgc.header.maxPageBytes + maxVerts * 20 + maxIndexWords * 4;
            const fixedCapacityBytes = budgetBytes - (budgetBytes % slotBytes);
            const fixedCapacitySlots = Math.floor(budgetBytes / slotBytes);

            // 共享页池：需求 = 全部 200 页循环 5 轮；引用保护为 false（默认 demand 保护语义），记录驻留/命中/淘汰
            const shared = createSharedPagePool({ memoryBudgetBytes: budgetBytes, blockBytes, maxPageBytes: vgc.header.maxPageBytes });
            const demand = Array.from({ length: P }, (_, p) => ({ assetId: 'citadel_128', pageId: p }));
            let cycleStats: any[] = [];

            for (let cycle = 0; cycle < 5; cycle++)
            {
                const feedback = shared.applyFeedback('citadel_128', demand.map((d) => d.pageId), cycle);
                const plan = shared.planAndEvict(demand, cycle);
                let installedThisCycle = 0;

                for (const req of plan.requests)
                {
                    const res = shared.installPage(req.assetId, req.pageId, payloads[req.pageId], {
                        frame: cycle,
                        payloadBytes: payloads[req.pageId].byteLength,
                        renderBytes: pageRender[req.pageId],
                        pinned: req.pageId === 0,
                    });

                    if (res.ok) installedThisCycle++;
                }
                const st = shared.stats();

                cycleStats.push({
                    cycle,
                    hits: feedback.hits,
                    misses: feedback.misses,
                    hitRate: round(feedback.hits / Math.max(1, feedback.hits + feedback.misses)),
                    requested: plan.requests.length,
                    deferred: plan.deferred,
                    installedThisCycle,
                    residentPages: st.residentPages,
                    usedBlocks: st.usedBlocks,
                    usedBytes: st.usedBytes,
                    evictions: st.evictions,
                });
            }
            // 共享池可容纳页数（同预算、按页真实尺寸 4 KB 对齐；与固定槽位容量比较）
            const sharedFill = createSharedPagePool({ memoryBudgetBytes: budgetBytes, blockBytes, maxPageBytes: vgc.header.maxPageBytes });
            let sharedMaxPages = 0;
            let sharedFilledBytes = 0;
            const fillOrder = Array.from({ length: P }, (_, p) => p);

            for (const p of fillOrder)
            {
                // 先引用保护（已驻留页不被 LRU 淘汰）→ 能装下多少页纯由预算/4KB 块决定
                sharedFill.acquire('citadel_128', p, 'fill');
                const res = sharedFill.installPage('citadel_128', p, payloads[p], {
                    frame: p,
                    payloadBytes: payloads[p].byteLength,
                    renderBytes: pageRender[p],
                });

                if (!res.ok)
                {
                    sharedFill.releaseOwner('fill');
                    for (let q = 0; q < p; q++) sharedFill.acquire('citadel_128', q, 'fill-keep');
                    break;
                }
                sharedMaxPages++;
                sharedFilledBytes += pageSizes[p];
            }
            const greedySorted = [...pageSizes].sort((a, b) => a - b);
            let greedyBytes = 0;
            let theoreticalMaxPagesByBlocks = 0;

            for (const size of greedySorted)
            {
                const blocks = Math.ceil(size / blockBytes);

                if (greedyBytes + blocks > Math.floor(budgetBytes / blockBytes)) break;
                greedyBytes += blocks;
                theoreticalMaxPagesByBlocks++;
            }
            const totalActualBytes = payloadTotal + renderTotal;
            const totalFixedBytes = P * slotBytes;
            const sharedFillStats = sharedFill.stats();
            const fixedForSharedPagesBytes = sharedMaxPages * slotBytes;

            result.sharedPool = {
                asset: 'citadel_128',
                pages: P,
                budgetBytes,
                blockBytes,
                totalBlocks: Math.floor(budgetBytes / blockBytes),
                slotBytes,
                payloadTotalBytes: payloadTotal,
                renderTotalBytes: renderTotal,
                actualTotalBytes: totalActualBytes,
                fixedSlotTotalBytes: totalFixedBytes,
                actualVsFixedRatio: round(totalActualBytes / totalFixedBytes),
                fixedCapacitySlots,
                fixedCapacityBytes,
                sharedMaxPages,
                theoreticalMaxPagesByBlocks,
                sharedPageGainPercent: round((sharedMaxPages - fixedCapacitySlots) / fixedCapacitySlots * 100, 2),
                sharedMaxPagesActualBytes: sharedFilledBytes,
                fixedBytesForSameSharedPages: fixedForSharedPagesBytes,
                sharedUsedBlocks: sharedFillStats.usedBlocks,
                sharedUsedBytes: sharedFillStats.usedBytes,
                memorySavedForSamePageCountBytes: fixedForSharedPagesBytes - sharedFillStats.usedBytes,
                memorySavedForSamePageCountPercent: round((fixedForSharedPagesBytes - sharedFillStats.usedBytes) / fixedForSharedPagesBytes * 100, 2),
                sharedArenaPeakUsedBlocks: sharedFillStats.peakUsedBlocks,
                sharedFillEvictions: sharedFillStats.evictions,
                sharedFillResidentPages: sharedFillStats.residentPages,
                lruCycles: cycleStats,
                lruHitRateSteady: cycleStats[cycleStats.length - 1].hitRate,
                fixedHitRateSameDemand: round(fixedCapacitySlots / P),
            };

            // ---------------- 2) ghost-ancestor bypass（citadel_128 叶子页选择） ----------------
            const dag = buildPageDag(vgc);
            const leafPages: number[] = [];

            for (let p = dag.rootPageCount; p < dag.totalPages; p++) if ((dag.childPages[p]?.length ?? 0) === 0) leafPages.push(p);
            const leafSet = new Set(leafPages);
            const leafClusters = clustersOfPages(vgc, leafSet);
            const bypassPlan = planResidencyWithGhostBypass(vgc, dag, leafClusters, { isResident: () => false, includeAncestors: false });
            const closurePlan = planResidencyWithGhostBypass(vgc, dag, leafClusters, { isResident: () => false, includeAncestors: true });
            const closure = computeAncestorClosure(dag, leafPages, { includeRoots: false });
            const ancestorOnly = closure.filter((p) => p >= dag.rootPageCount && !leafSet.has(p));
            const bypass = computeGhostAncestorBypass(dag, leafPages, { isResident: () => false });
            const pageBytes = (pageId: number): number => Math.ceil(pageSizes[pageId] / blockBytes) * blockBytes;
            const closureBytes = closure.reduce((n, p) => n + pageBytes(p), 0);
            const ancestorBytes = ancestorOnly.reduce((n, p) => n + pageBytes(p), 0);

            result.ghostAncestorBypass = {
                asset: 'citadel_128',
                totalPages: dag.totalPages,
                leafPages: leafPages.length,
                selectedClusters: leafClusters.length,
                bypassPlannedPages: bypassPlan.pages.length,
                closurePlannedPages: closurePlan.pages.length,
                ancestorClosureExtraPages: closurePlan.pages.length - bypassPlan.pages.length,
                ancestorOnlyPages: ancestorOnly.length,
                ghostAncestors: bypass.ghostAncestors.length,
                bypassedPages: bypass.bypassedPages.length,
                bypassedEdges: bypass.bypassedEdges,
                maxGhostDepth: bypass.maxGhostDepth,
                closureBytes,
                ancestorBytesSkipped: ancestorBytes,
                bytesSkippedPercent: round(ancestorBytes / Math.max(1, closureBytes) * 100, 2),
                blockedPages: bypassPlan.blockedPages.length,
                planGhostAncestors: bypassPlan.ghostAncestors.length,
            };
        }

        // ---------------- 3) feedback 回读降频模拟（150 帧；每次回读 40 ms） ----------------
        {
            const readLatencyMs = 40;
            const frames = 150;
            const demandChangeFrame = 60;
            // 新需求从第 60 帧起持续（相机移动后新页集合稳定存在）
            const isNewDemand = (frame: number): boolean => frame >= demandChangeFrame;
            const policy = (name: string, intervalFor: (frame: number, lastRead: number) => number, opts: { throttle?: any; notifyAtNewDemand?: boolean } = {}) =>
            {
                const throttle = opts.throttle ? createFeedbackThrottle(opts.throttle) : null;
                let lastRead = -1;
                let reads = 0;
                let skipped = 0;
                let totalReadMs = 0;
                let detectionFrame = -1;
                const intervals: number[] = [];

                for (let frame = 1; frame <= frames; frame++)
                {
                    if (opts.notifyAtNewDemand && frame === demandChangeFrame) throttle?.notifyActivity();
                    const interval = throttle ? throttle.intervalFrames() : intervalFor(frame, lastRead);

                    if (frame - lastRead < interval)
                    {
                        skipped++;
                        if (throttle) throttle.recordSkipped(frame, false);
                        continue;
                    }
                    reads++;
                    lastRead = frame;
                    totalReadMs += readLatencyMs;
                    const touchCount = frame <= 20 ? 8 : (isNewDemand(frame) ? 12 : 0);

                    if (throttle)
                    {
                        const r = throttle.recordRead(readLatencyMs, touchCount);

                        intervals.push(r.intervalFrames);
                    }
                    else intervals.push(interval);
                    if (touchCount > 0 && frame >= demandChangeFrame && detectionFrame < 0) detectionFrame = frame;
                }

                return {
                    policy: name,
                    frames,
                    readLatencyMs,
                    reads,
                    skippedFrames: skipped,
                    totalReadMs,
                    avgReadMsPerFrame: round(totalReadMs / frames, 3),
                    readbackOverheadSavedPercentVsFixed2: 0,
                    effectiveIntervalFinal: intervals[intervals.length - 1] ?? 0,
                    maxInterval: intervals.length > 0 ? Math.max(...intervals) : 0,
                    demandChangeDetectionFrame: detectionFrame,
                    detectionLatencyFrames: detectionFrame > 0 ? detectionFrame - demandChangeFrame : -1,
                    detectionLatencyMs: detectionFrame > 0 ? round((detectionFrame - demandChangeFrame) * (1000 / 60), 1) : -1,
                    throttleStats: throttle ? throttle.stats() : null,
                };
            };
            const fixed2 = policy('fixed-2', (_f, _l) => 2);
            const fixed4 = policy('fixed-4', (_f, _l) => 4);
            const adaptive = policy('adaptive-1..16(target12,idleBackoff)', () => 0, {
                throttle: { mode: 'adaptive', minIntervalFrames: 1, maxIntervalFrames: 16, targetReadMs: 12, growFactor: 2, idleBackoff: true },
            });
            const adaptiveNotify = policy('adaptive-notifyActivity-on-new-demand', () => 0, {
                throttle: { mode: 'adaptive', minIntervalFrames: 1, maxIntervalFrames: 16, targetReadMs: 12, growFactor: 2, idleBackoff: true },
                notifyAtNewDemand: true,
            });

            for (const p of [fixed4, adaptive, adaptiveNotify])
            {
                p.readbackOverheadSavedPercentVsFixed2 = round((fixed2.totalReadMs - p.totalReadMs) / fixed2.totalReadMs * 100, 2);
            }
            result.feedbackThrottle = {
                scenario: 'frames 1-20 active demand A; 21-59 empty/converged; 60-150 new demand B persists; each readback 40 ms',
                policies: [fixed2, fixed4, adaptive, adaptiveNotify],
            };
        }

        // ---------------- 4) 多资产多实例 DAG 驻留（world_demo.vwp1：3 资产 × 2 实例） ----------------
        {
            const worldBytes = readFileSync(worldDemoPath);
            const world = parseVwp1(toArrayBuffer(new Uint8Array(worldBytes.buffer, worldBytes.byteOffset, worldBytes.byteLength)));
            const residency = createMultiAssetDagResidency();
            const vgcs: Record<string, any> = {};

            for (const entry of world.assets)
            {
                const embedded = world.getAssetBytes(entry.id);
                const vgc = parseVgc(toArrayBuffer(embedded));

                vgcs[entry.id] = vgc;
                residency.registerAsset(entry.id, vgc);
            }
            for (const entry of world.assets)
            {
                const vgc = vgcs[entry.id];
                const allPages = new Set<number>();

                for (let p = 0; p < vgc.header.totalPages; p++) allPages.add(p);
                const clusters = clustersOfPages(vgc, allPages);

                residency.setInstanceSelection(`${entry.id}#0`, entry.id, clusters, {});
                residency.setInstanceSelection(`${entry.id}#1`, entry.id, clusters, {});
            }
            const plan = residency.plan();
            const ghostPlan = residency.plan({ ghostAncestorBypass: true, isResident: () => false });

            result.multiAssetResidency = {
                world: 'world_demo.vwp1',
                worldBytes: worldBytes.byteLength,
                assets: world.assets.length,
                instances: 6,
                uniquePages: plan.stats.uniquePages,
                totalRefs: plan.stats.totalRefs,
                sharedPages: plan.stats.sharedPages,
                duplicateRefsSaved: plan.stats.extraRefsSaved,
                roots: plan.roots.length,
                perAsset: plan.stats.perAsset,
                ghostBypass: {
                    ghostAncestors: ghostPlan.stats.ghostAncestors,
                    bypassedPages: ghostPlan.bypassedPages.length,
                    bypassedEdges: ghostPlan.bypassedEdges,
                },
            };
        }

        // ---------------- 5) 固定槽位池参照（同预算 citadel_128：命中率 129/200） ----------------
        {
            const { buffer } = encodeVgcFromFile(citadel128VgmPath, 4);
            const vgc = parseVgc(toArrayBuffer(buffer));
            const dag = buildPageDag(vgc);
            const fixed = createStreamingPagePool({ memoryBudgetMB: 8, slotBytes: result.sharedPool.slotBytes, maxPageBytes: vgc.header.maxPageBytes, pinnedPages: [0] });

            result.fixedSlotReference = {
                asset: 'citadel_128',
                memoryBudgetMB: 8,
                slotBytes: result.sharedPool.slotBytes,
                capacitySlots: fixed.capacitySlots,
                budgetBytes: fixed.budgetBytes,
                fixedPreallocatedBytes: fixed.capacitySlots * result.sharedPool.slotBytes,
                pageCount: dag.totalPages,
                capacityHitRate: round(fixed.capacitySlots / dag.totalPages),
                payloadArenaPlusRenderArenaBytesAt8MB: (1 + fixed.capacitySlots) * vgc.header.maxPageBytes
                    + fixed.capacitySlots * (result.sharedPool.slotBytes - vgc.header.maxPageBytes),
            };
        }

        mkdirSync(dirname(resolve(outPath!)), { recursive: true });
        writeFileSync(resolve(outPath!), `${JSON.stringify(result, null, 2)}\n`);
        console.log(`[phaseb-bench] written ${outPath}`);
    });
});
