/**
 * #1059 Phase C 量化基准（默认 skip；设置 `VM_STREAMING_PHASEC_BENCH_OUT` 触发）：
 *  - 跨 runtime 统一 GPU 4 KB 页池 vs 每 runtime 独立 arena（3 资产世界 + citadel_128 真实页尺寸）；
 *  - feedback ring 大场景自适应/上限策略（citadel_1024 场景规模参数，来源 Phase B 浏览器实测）；
 *  - 低预算准入控制 churn 对照（citadel_128 2 MB 预算 / 80 页需求，20 轮 pump）；
 *  - 共享 Worker 解码池（3 资产 × 4 worker vs 3 个独立池）。
 */
import { afterAll, describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { parseVgc } from '../src/format/vgc-format';
import { computePageUnpackLayout } from '../src/GPU/page-unpack';
import { createStreamingPagePool } from '../src/GPU/streaming-page-pool';
import { createSharedGpuPagePool, recommendSharedGpuStreamShares } from '../src/GPU/shared-gpu-page-pool';
import { computeFeedbackRingPolicy } from '../src/streaming/feedback-ring';
import { createVirtualMeshStreamingController } from '../src/streaming/streaming-controller';
import { encodeFeedbackRing } from '../src/streaming/feedback-ring';
import {
    citadel128VgmPath,
    cubeVgmPath,
    encodeVgcFromFile,
    small16VgmPath,
    twoComponentsVgmPath,
} from './helpers/streamingFixtures';

const outPath = process.env.VM_STREAMING_PHASEC_BENCH_OUT;

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer
{
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function round(value: number, digits = 2): number
{
    const p = 10 ** digits;

    return Math.round(value * p) / p;
}

function layoutStats(vgc: ReturnType<typeof parseVgc>)
{
    const totalPages = vgc.header.totalPages;
    let maxVerts = 1;
    let maxIndexWords = 1;
    const pageExtents: Array<{ pageId: number; vertexCount: number; indexWordCount: number; payloadBytes: number }> = [];

    for (let p = 0; p < totalPages; p++)
    {
        const layout = computePageUnpackLayout(vgc.parsed, p);

        if (layout.vertexCount > maxVerts) maxVerts = layout.vertexCount;
        if (layout.indexWordCount > maxIndexWords) maxIndexWords = layout.indexWordCount;
        pageExtents.push({
            pageId: p,
            vertexCount: layout.vertexCount,
            indexWordCount: layout.indexWordCount,
            payloadBytes: vgc.pageEntries[p].decodedByteSize,
        });
    }
    const maxPageBytes = vgc.header.maxPageBytes;
    const slotBytes = maxPageBytes + maxVerts * 20 + maxIndexWords * 4;

    return { totalPages, maxVerts, maxIndexWords, slotBytes, maxPageBytes, pageExtents };
}

describe.skipIf(!outPath)('@feng3d/virtual-mesh #1059 Phase C 基准（共享 GPU 4KB 池/自适应 ring/准入 churn/共享解码池）', () =>
{
    it('Phase C 量化：Node 确定性模型 + 真实页尺寸', async () =>
    {
        // ---------- 1) 统一 GPU 4 KB 页池 vs 独立 arena（world_demo 3 资产：small_16 / cube / two_components） ----------
        const worldAssets = [
            { id: 'small_16', vgm: small16VgmPath },
            { id: 'cube', vgm: cubeVgmPath },
            { id: 'two_components', vgm: twoComponentsVgmPath },
        ].map((a) =>
        {
            const { buffer } = encodeVgcFromFile(a.vgm, 4);
            const vgc = parseVgc(toArrayBuffer(buffer));

            return { id: a.id, vgc, stats: layoutStats(vgc) };
        });
        const budgetMB = 8;
        const budgetBytes = budgetMB * 1024 * 1024;
        const sharedGpu = createSharedGpuPagePool({ memoryBudgetMB: budgetMB, maxPageBytes: 16384 });
        let clusterMetaBytes = 0;
        let ringBytes = 0;
        let independentArenaBytes = 0;
        let independentPayloadArenaBytes = 0;
        let independentRenderArenaBytes = 0;
        const totalPagesPerAsset: Record<string, number> = {};
        const totalInstalledByAsset: Record<string, number> = {};

        for (const a of worldAssets)
        {
            const s = a.stats;
            const capacitySlots = Math.floor(budgetBytes / s.slotBytes);
            const arenaSlots = 1 + capacitySlots;
            const payloadArena = arenaSlots * s.maxPageBytes;
            const renderArena = arenaSlots * (s.maxVerts * 20 + s.maxIndexWords * 4);

            independentPayloadArenaBytes += payloadArena;
            independentRenderArenaBytes += renderArena;
            independentArenaBytes += payloadArena + renderArena;
            clusterMetaBytes += a.vgc.header.totalClusters * 80 + a.vgc.header.totalClusters * 4;
            const policy = computeFeedbackRingPolicy({ totalClusters: a.vgc.header.totalClusters });

            ringBytes += (Math.ceil(policy.capacity / 64) * 64 + 1) * 4;
            totalPagesPerAsset[a.id] = s.totalPages;
            sharedGpu.registerOwner(a.id, { pinnedPages: [0], estimatePageExtent: (p) => s.pageExtents[p] });
            let installed = 0;

            for (const ext of s.pageExtents)
            {
                const payload = new Uint8Array(ext.payloadBytes || 4);

                payload.fill(ext.pageId & 0xff);
                const r = sharedGpu.installPage(a.id, ext.pageId, payload, {
                    frame: ext.pageId,
                    vertexCount: ext.vertexCount,
                    indexWordCount: ext.indexWordCount,
                    payloadBytes: ext.payloadBytes,
                    pinned: ext.pageId === 0,
                });

                if (!r.ok) break;
                installed++;
            }
            totalInstalledByAsset[a.id] = installed;
        }
        const sharedStats = sharedGpu.stats();
        const sharedTotalBytesWithMeta = sharedStats.gpuBufferBytes + clusterMetaBytes + ringBytes;
        const independentTotalBytesWithMeta = independentArenaBytes + clusterMetaBytes + ringBytes;
        const worldQuant = {
            assets: worldAssets.map((a) => ({
                id: a.id,
                pages: totalPagesPerAsset[a.id],
                totalPages: a.stats.totalPages,
                maxVertsPerPage: a.stats.maxVerts,
                maxIndexWordsPerPage: a.stats.maxIndexWords,
                slotBytes: a.stats.slotBytes,
                installedPages: totalInstalledByAsset[a.id],
            })),
            budgetBytes,
            independentArenaBytes,
            independentPayloadArenaBytes,
            independentRenderArenaBytes,
            sharedGpuBufferBytes: sharedStats.gpuBufferBytes,
            sharedUsedBytes: sharedStats.usedBytes,
            sharedResidentPages: sharedStats.residentPages,
            sharedOwners: sharedStats.owners,
            clusterMetadataBytes: clusterMetaBytes,
            feedbackRingBytes: ringBytes,
            independentTotalBytesWithMeta,
            sharedTotalBytesWithMeta,
            savedBytes: independentTotalBytesWithMeta - sharedTotalBytesWithMeta,
            savedPercent: round((independentTotalBytesWithMeta - sharedTotalBytesWithMeta) / independentTotalBytesWithMeta * 100),
            gpuBuffers: sharedStats.gpuBuffers,
        };

        // ---------- 2) citadel_128 真实页尺寸：统一 GPU 池 8 MB 可容纳页数 vs 固定槽位 ----------
        {
            const { buffer } = encodeVgcFromFile(citadel128VgmPath, 4);
            const vgc = parseVgc(toArrayBuffer(buffer));
            const s = layoutStats(vgc);
            const fixedCapacity = Math.floor(budgetBytes / s.slotBytes);
            // 统计全页各流实际字节/块数（用于评估流预算比例）
            let totalVertexBlocks = 0;
            let totalIndexBlocks = 0;
            let totalPayloadBlocks = 0;
            let totalPosBytes = 0;
            let totalNormalBytes = 0;
            let totalIndexBytes = 0;
            let totalPayloadBytes = 0;

            for (const ext of s.pageExtents)
            {
                totalVertexBlocks += Math.ceil((ext.vertexCount * 16) / 4096);
                totalIndexBlocks += Math.ceil((ext.indexWordCount * 4) / 4096);
                totalPayloadBlocks += Math.ceil(ext.payloadBytes / 4096);
                totalPosBytes += ext.vertexCount * 16;
                totalNormalBytes += ext.vertexCount * 4;
                totalIndexBytes += ext.indexWordCount * 4;
                totalPayloadBytes += ext.payloadBytes;
            }
            const recommendedShares = recommendSharedGpuStreamShares(s.pageExtents);

            const pool = createSharedGpuPagePool({ memoryBudgetMB: budgetMB, maxPageBytes: vgc.header.maxPageBytes, streamShares: recommendedShares });

            pool.registerOwner('c128', { pinnedPages: [0], estimatePageExtent: (p) => s.pageExtents[p] });
            let fit = 0;
            let usedBytes = 0;

            for (const ext of s.pageExtents)
            {
                const payload = new Uint8Array(ext.payloadBytes || 4);
                const r = pool.installPage('c128', ext.pageId, payload, {
                    frame: ext.pageId,
                    vertexCount: ext.vertexCount,
                    indexWordCount: ext.indexWordCount,
                    payloadBytes: ext.payloadBytes,
                    pinned: ext.pageId === 0,
                });

                if (!r.ok) break;
                fit++;
                usedBytes += r.layout?.byteSize ?? 0;
            }
            const poolStatsAfterFit = pool.stats();
            const shared128 = {
                pagesTotal: s.totalPages,
                slotBytes: s.slotBytes,
                fixedCapacitySlots: fixedCapacity,
                unifiedPoolPagesFit: fit,
                unifiedPoolUsedBytesForFit: usedBytes,
                recommendedShares,
                allPagesStreamTotals: {
                    vertexBlocks: totalVertexBlocks,
                    indexBlocks: totalIndexBlocks,
                    payloadBlocks: totalPayloadBlocks,
                    posBytes: totalPosBytes,
                    normalBytes: totalNormalBytes,
                    indexBytes: totalIndexBytes,
                    payloadBytes: totalPayloadBytes,
                    vertexBytes: totalVertexBlocks * 5120,
                },
                streamUsedBlocksAfterFit: {
                    vertex: poolStatsAfterFit.vertex.usedBlocks,
                    vertexTotal: poolStatsAfterFit.vertex.totalBlocks,
                    indices: poolStatsAfterFit.indices.usedBlocks,
                    indicesTotal: poolStatsAfterFit.indices.totalBlocks,
                    payload: poolStatsAfterFit.payload.usedBlocks,
                    payloadTotal: poolStatsAfterFit.payload.totalBlocks,
                },
                capacityGainPercent: round((fit - fixedCapacity) / fixedCapacity * 100),
                memorySavedForSamePageCountPercent: round((1 - usedBytes / (fit * s.slotBytes)) * 100),
                note: '统一 GPU 4 KB 池：vertexPos/normal/indices/payload 分块按实际页尺寸分配；固定槽位按最坏页预分配',
            };

            // ---------- 3) feedback ring 大场景自适应策略（citadel_1024 场景规模参数取自 Phase B 浏览器实测记录） ----------
            const c1024Meta = {
                metricsSource: 'Phase B 浏览器实测记录（docs/virtual-mesh-streaming.md §8）：citadel_1024 totalClusters=226,443 / 11,708 页 / 默认视角选中簇 18,380 / 需求页 1,141',
                totalClusters: 226443,
                selectedClustersDefaultView: 18380,
                demandPagesDefaultView: 1141,
                legacyRingSize: 2048,
                adaptivePolicy: computeFeedbackRingPolicy({ totalClusters: 226443 }),
                legacyDroppedEntriesPerFrame: 18380 - 2048,
                legacyDroppedRatio: round((18380 - 2048) / 18380, 4),
                adaptiveDroppedEntriesDefaultView: Math.max(0, 18380 - computeFeedbackRingPolicy({ totalClusters: 226443 }).initialSize),
                readbackBytesLegacy: (2048 + 1) * 4,
                readbackBytesAdaptiveInitial: (32768 + 1) * 4,
                ringBufferBytesAdaptiveCapacity: (Math.ceil(65536 / 64) * 64 + 1) * 4,
                clearWorkgroupsLegacy: Math.ceil((2048 + 1) / 64),
                clearWorkgroupsAdaptiveCapacity: Math.ceil((65536 + 1) / 64),
                citadel128Policy: computeFeedbackRingPolicy({ totalClusters: vgc.header.totalClusters }),
            };

            // ---------- 4) 低预算准入 churn 对照（citadel_128 2 MB / 需求 80 页 / 20 轮 pump） ----------
            const admissionBudgetMB = 2;
            const demandPages = Array.from({ length: 80 }, (_, i) => (i + 1) % s.totalPages);
            const runAdmission = async (admission: boolean) =>
            {
                const slotPool = createStreamingPagePool({
                    memoryBudgetMB: admissionBudgetMB,
                    slotBytes: s.slotBytes,
                    maxPageBytes: vgc.header.maxPageBytes,
                    pinnedPages: [0],
                });
                const fakeAsset = {
                    vgc,
                    dag: null as never,
                    pageCache: { get: () => undefined, put: () => true, stats: () => ({}), clear: () => {} },
                    workerPool: { stats: () => ({ workerCount: 0 }) },
                    fetchDecodePages: async (pages: readonly number[]) => ({
                        pages: pages.map((pageId) => ({ pageId, payload: new Uint8Array(s.pageExtents[pageId].payloadBytes || 4) })),
                        requested: pages.length,
                        cacheHits: 0,
                        slicesRequested: 0,
                        slicesDecoded: 0,
                        decodeMs: 0,
                        roundTripMs: 0,
                        mainThreadDecodeMs: 0,
                    }),
                    dispose: () => {},
                } as never;
                const controller = createVirtualMeshStreamingController({
                    asset: fakeAsset,
                    pool: slotPool,
                    readFeedbackRing: async () => encodeFeedbackRing(demandPages, 128).ring,
                    feedbackIntervalFrames: 1,
                    maxConcurrentSlices: 4,
                    disposeAssetOnDispose: false,
                    admissionControl: admission
                        ? { enabled: true, protectDemand: true, evictionCooldownFrames: 30, prioritize: 'cluster-count' }
                        : undefined,
                });
                const pumps = 20;

                for (let i = 0; i < pumps; i++) await controller.pumpOnce({ forceFeedback: true });
                const c = controller.stats();
                const p = slotPool.stats();

                controller.dispose();

                return {
                    pumps,
                    budgetMB: admissionBudgetMB,
                    capacitySlots: slotPool.capacitySlots,
                    demandPages: demandPages.length,
                    evictions: p.evictions,
                    installs: p.installs,
                    requests: c.plannedRequests,
                    deferredRequests: c.deferredRequests,
                    pagesRejectedBudget: c.pagesRejectedBudget,
                    admissionEnabled: c.admissionEnabled,
                    admissionAdmitted: c.admissionAdmitted,
                    admissionDeferred: c.admissionDeferred,
                    admissionCooldownSkipped: c.admissionCooldownSkipped,
                    lastDemandResidentPages: c.lastDemandResidentPages,
                    lastDemandCoverage: round(c.lastDemandCoverage, 4),
                    converged: c.converged,
                    note: '2 MB 槽位模型（32 槽）对应 32 MB 压力场景「需求 > 容量」的确定性 churn 模型；浏览器 10M+ 实测见 Phase C 报告',
                };
            };
            const admissionBaseline = await runAdmission(false);
            const admissionOn = await runAdmission(true);
            const admissionQuant = {
                baseline: admissionBaseline,
                admission: admissionOn,
                evictionReductionPercent: admissionBaseline.evictions > 0
                    ? round((admissionBaseline.evictions - admissionOn.evictions) / admissionBaseline.evictions * 100)
                    : null,
                requestReductionPercent: admissionBaseline.requests > 0
                    ? round((admissionBaseline.requests - admissionOn.requests) / admissionBaseline.requests * 100)
                    : null,
            };

            // ---------- 5) 共享 Worker 解码池（世界 3 资产 × workerCount=4） ----------
            const workerQuant = {
                assets: 3,
                workerCount: 4,
                independentPoolsWorkers: 3 * 4,
                sharedPoolWorkers: 4,
                workerReductionPercent: round((3 * 4 - 4) / (3 * 4) * 100),
                duplicateWorldAssumption: 'WorldDemo 3 实例（3 资产）+ 同资产重复实例共享同一池（Phase C browser 实测 decodePoolWorkerCount=4 / decodePoolAssetCount=3）',
            };

            const result = {
                format: 'f3d-vm-streaming-phasec-bench/1',
                generatedAt: new Date().toISOString(),
                worldUnifiedGpuPool: worldQuant,
                citadel128UnifiedGpuPool: shared128,
                feedbackRingAdaptive: c1024Meta,
                admissionChurn: admissionQuant,
                sharedDecodePool: workerQuant,
            };

            writeFileSync(outPath!, `${JSON.stringify(result, null, 2)}\n`);
            expect(worldQuant.savedPercent).toBeGreaterThan(0);
            expect(admissionOn.evictions).toBeLessThan(admissionBaseline.evictions);
            expect(c1024Meta.adaptivePolicy.initialSize).toBe(32768);
            pool.dispose();
            sharedGpu.dispose();
        }
    });
});

afterAll(() =>
{
    // 无模块级副作用；输出由测试体写入
});
