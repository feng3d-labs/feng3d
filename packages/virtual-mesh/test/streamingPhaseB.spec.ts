/**
 * #1059 Phase B 单元/集成测试：共享 4 KB arena/跨资产页池（引用计数/回收/LRU/预算）、
 * ghost-ancestor bypass、feedback 回读降频、多资产/多实例 DAG 驻留、VWP1 世界包并发 Range 流式
 * （206/Content-Range、贴图 Range、错误隔离、取消、回退）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSharedPageArena } from '../src/GPU/shared-page-arena';
import { createStreamingPagePool } from '../src/GPU/streaming-page-pool';
import { createVirtualMeshStreamingController } from '../src/streaming/streaming-controller';
import { encodeFeedbackRing } from '../src/streaming/feedback-ring';
import { openVgcStreamingAsset } from '../src/streaming/streaming-loader';
import { sleep } from './helpers/streamingFixtures';
import { createSharedPagePool, encodeSharedPageKey } from '../src/GPU/shared-page-pool';
import { createFeedbackThrottle } from '../src/streaming/feedback-throttle';
import {
    buildPageDag,
    computeAncestorClosure,
    computeGhostAncestorBypass,
    createGhostAncestorTracker,
    pageIdsOfSelection,
    planResidencyForSelection,
    planResidencyWithGhostBypass,
    type PageDag,
} from '../src/streaming/dag-residency';
import { createMultiAssetDagResidency } from '../src/streaming/multi-asset-residency';
import { openVwp1StreamingWorld } from '../src/streaming/world-streaming';
import { parseVgc } from '../src/format/vgc-format';
import { decodeAllVgcPages } from '../src/format/vgc-decode';
import { decodeVtc1 } from '../src/format/vtc1';
import { computePageUnpackLayout } from '../src/GPU/page-unpack';
import { parseVwp1 } from '../src/world/vwp1-format';
import { startRangeServer } from '../../../tools/vgm-offline/range-server.mjs';
import {
    citadel128VgmPath,
    createFakeWorkerFactory,
    encodeVgcFromFile,
    small16VgmPath,
} from './helpers/streamingFixtures';

const testDir = dirname(fileURLToPath(import.meta.url));
const worldDemoPath = join(testDir, '..', '..', 'feng3d', 'examples', 'resources', 'virtual-mesh', 'world', 'world_demo.vwp1');

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer
{
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function arraysEqual(a: Uint8Array, b: Uint8Array): boolean
{
    if (a.byteLength !== b.byteLength) return false;
    for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;

    return true;
}

function makeSyntheticDag(parentPages: number[][], rootCount = 1): PageDag
{
    const totalPages = parentPages.length;
    const childPages: number[][] = Array.from({ length: totalPages }, () => []);
    let edgeCount = 0;

    for (let p = 0; p < totalPages; p++)
    {
        for (const parent of parentPages[p])
        {
            childPages[parent].push(p);
            edgeCount++;
        }
    }
    const rootPages: number[] = [];

    for (let p = 0; p < rootCount; p++) rootPages.push(p);

    return {
        totalPages,
        rootPageCount: rootCount,
        rootPages,
        pageLod: new Uint16Array(totalPages),
        pageClusterStart: new Uint32Array(totalPages),
        pageClusterCount: new Uint32Array(totalPages),
        parentPages,
        childPages,
        groupCount: 0,
        groupPage: new Int32Array(0),
        groupLod: new Uint8Array(0),
        groupParentGroups: [],
        groupChildGroups: [],
        pageEdgeCount: edgeCount,
    };
}

function clustersOfPages(vgc: any, pageIds: readonly number[]): number[]
{
    const set = new Set(pageIds);
    const out: number[] = [];
    const clusters = vgc.parsed.clusters;

    for (let c = 0; c < clusters.count; c++) if (set.has(clusters.pageId[c])) out.push(c);

    return out;
}

describe('@feng3d/virtual-mesh #1059 Phase B 共享 4 KB arena 与跨资产页池', () =>
{
    it('SharedPageArena：4 KB 块 best-fit 分配、边界校验、释放合并与统计', () =>
    {
        const arena = createSharedPageArena({ memoryBudgetBytes: 20 * 1024 });

        expect(arena.blockBytes).toBe(4096);
        expect(arena.totalBlocks).toBe(5);
        expect(arena.blocksFor(0)).toBe(0);
        expect(arena.blocksFor(1)).toBe(1);
        expect(arena.blocksFor(4096)).toBe(1);
        expect(arena.blocksFor(4097)).toBe(2);

        const a = arena.allocate(5000)!;

        expect(a.blockStart).toBe(0);
        expect(a.blockCount).toBe(2);
        expect(a.byteOffset).toBe(0);
        expect(a.byteLength).toBe(8192);

        const b = arena.allocate(4096)!;

        expect(b.blockStart).toBe(2);
        const c = arena.allocate(4096)!;

        expect(c.blockStart).toBe(3);
        expect(arena.stats()).toMatchObject({ usedBlocks: 4, freeBlocks: 1, allocations: 3, peakUsedBlocks: 4 });
        // 剩余 1 块无法分配 2 块：best-fit 失败计入 failedAllocations
        expect(arena.canAllocate(8192)).toBe(false);
        expect(arena.allocate(8192)).toBeNull();
        expect(arena.stats().failedAllocations).toBe(1);
        // 释放中间段 → 与相邻空闲段合并；再释放首段合并成单一空闲段
        expect(arena.free(2, 1)).toBe(true);
        expect(arena.free(2, 1)).toBe(false); // 重复释放拒绝
        expect(arena.free(0, 9)).toBe(false); // 长度不匹配拒绝
        expect(arena.stats().coalesces).toBe(0);
        expect(arena.free(3, 1)).toBe(true);
        // 释放块 2 后释放块 3：与右侧空闲块 4 合并、再与左侧块 2 合并 → coalesces=2
        expect(arena.stats()).toMatchObject({ usedBlocks: 2, freeBlocks: 3, coalesces: 2, largestFreeRunBlocks: 3 });
        expect(arena.free(0, 2)).toBe(true);
        const s = arena.stats();

        expect(s).toMatchObject({ usedBlocks: 0, freeBlocks: 5, largestFreeRunBlocks: 5, fragmentation: 0, frees: 3, coalesces: 3 });
        // best-fit 选更小空闲段（碎片场景）
        arena.reset();
        const d1 = arena.allocate(4096)!;
        const d2 = arena.allocate(4096)!;
        const d3 = arena.allocate(4096)!;

        arena.free(d2.blockStart, d2.blockCount);
        arena.free(d1.blockStart, d1.blockCount); // [0..1] 空闲 2 块
        expect(arena.stats().largestFreeRunBlocks).toBe(2);
        const small = arena.allocate(4096)!;

        expect(small.blockStart).toBe(0); // best-fit 选 2 块空闲段
        expect(d3.blockStart).toBe(2);
        // 非法预算/块大小
        expect(() => createSharedPageArena({ memoryBudgetBytes: 0 })).toThrow(/预算非法/);
        expect(() => createSharedPageArena({ memoryBudgetBytes: 1000, blockBytes: 4096 })).toThrow(/小于单块/);
        expect(() => createSharedPageArena({ blockBytes: 0 })).toThrow(/blockBytes 非法/);
    });

    it('SharedPagePool：跨资产共享预算、4 KB 块按实际页尺寸分配/回收、LRU 淘汰、引用计数与多实例共享', () =>
    {
        const events: string[] = [];
        const pool = createSharedPagePool({
            memoryBudgetBytes: 5 * 4096,
            blockBytes: 4096,
            maxPageBytes: 16384,
            pinnedPages: [{ assetId: 'a', pageId: 0 }],
            onUpload: (e) => events.push(`up:${e.key}:${e.blockStart}:${e.blockCount}`),
            onEvict: (e) => events.push(`ev:${e.key}:${e.reason}`),
        });

        // 共享 5 块预算：a#0 根页 1 块（payload 1000 + render 1000 => 1 块）
        expect(pool.totalBlocks).toBe(5);
        const r0 = pool.installPage('a', 0, new Uint8Array(1000), { frame: 1, payloadBytes: 1000, renderBytes: 1000, pinned: true });

        expect(r0.ok).toBe(true);
        expect(r0.blockCount).toBe(1);
        expect(pool.getBlockRange('a', 0)!.blockCount).toBe(1);
        // b#1 2 块（payload 3000 + render 5000 => 2 块）；a#1 1 块（位于 b#1 之后，便于淘汰后与尾部空闲块合并）
        const r2 = pool.installPage('b', 1, new Uint8Array(3000), { frame: 3, payloadBytes: 3000, renderBytes: 5000 });

        expect(r2.ok).toBe(true);
        expect(r2.blockCount).toBe(2);
        const r1 = pool.installPage('a', 1, new Uint8Array(2000), { frame: 2, payloadBytes: 2000, renderBytes: 1000 });

        expect(r1.ok).toBe(true);
        expect(r1.blockStart).toBe(3);
        // 引用计数：两实例共享同页（b#1）
        expect(pool.acquire('b', 1, 'inst-1')).toBe(1);
        expect(pool.acquire('b', 1, 'inst-2')).toBe(2);
        expect(pool.refCount('b', 1)).toBe(2);
        expect(pool.acquire('b', 1, 'inst-1')).toBe(2); // 同 owner 去重
        expect(pool.stats().sharedPageHits).toBeGreaterThan(0);
        // 剩余 2 块；c#1 需要 2 块（3000+4000=7000 → 2 块），但先验证需要 3 块的页触发淘汰与引用保护
        // 释放实例 1 后 b#1 仍被实例 2 引用；此处 b#1 已占 2 块 + a#0 1 块 + a#1 1 块 = 4/5 块，free 1
        const r3 = pool.installPage('c', 1, new Uint8Array(2000), { frame: 4, payloadBytes: 2000, renderBytes: 3000 });

        // c#1 = 5000 B → 2 块：先淘汰 a#1（1 块）仍只有 2 块空闲 → 成功
        expect(r3.ok).toBe(true);
        expect(r3.evicted).toEqual(['a#1']);
        expect(pool.isResident('a', 1)).toBe(false);
        expect(pool.stats().evictionReasons.lru).toBe(1);
        // 再装需要 3 块的页：仅剩可淘汰 c#1（2 块）→ 淘汰后仍不足 3 块（b#1 被引用/pinned a#0 不可淘汰）→ budget-exhausted
        const r4 = pool.installPage('d', 1, new Uint8Array(3000), { frame: 5, payloadBytes: 3000, renderBytes: 8000 });

        expect(r4.ok).toBe(false);
        expect(r4.reason).toBe('budget-exhausted');
        expect(pool.stats().budgetExhausted).toBe(1);
        expect(r4.evicted).toEqual(['c#1']);
        // 重装 c#1 成功占用释放的 2 块；释放实例 1：b#1 仍被实例 2 引用；释放实例 2 后引用归零并返回可释放页键（不自动淘汰）
        const r5 = pool.installPage('c', 1, new Uint8Array(2000), { frame: 6, payloadBytes: 2000, renderBytes: 3000 });

        expect(r5.ok).toBe(true);
        expect(pool.releaseOwner('inst-1')).toEqual([]);
        expect(pool.refCount('b', 1)).toBe(1);
        const released = pool.releaseOwner('inst-2');

        expect(released).toEqual([encodeSharedPageKey('b', 1)]);
        expect(pool.refCount('b', 1)).toBe(0);
        expect(pool.evictPage('b', 1, 'manual', 7)).toBe(true);
        expect(pool.getBlockRange('b', 1)).toBeNull();
        // 根页 pinned 不可手动淘汰（reset 除外）
        expect(pool.evictPage('a', 0)).toBe(false);
        // 重装复用空闲块，块统计守恒、不泄漏
        const r6 = pool.installPage('d', 1, new Uint8Array(3000), { frame: 8, payloadBytes: 3000, renderBytes: 3000 });

        expect(r6.ok).toBe(true);
        const st = pool.stats();

        expect(st.pinnedPages).toBe(1);
        expect(st.residentPages).toBe(pool.residentKeys().length);
        expect(st.usedBlocks).toBe(pool.residentKeys().reduce((n, k) => n + pool.getBlockRange(k.split('#')[0], Number(k.split('#')[1]))!.blockCount, 0));
        expect(st.perAsset.a.installedPages).toBe(2);
        expect(st.perAsset.a.evictions).toBe(1);
        expect(st.perAsset.b.evictions).toBe(1);
        expect(st.perAsset.c.installedPages).toBe(2);
        expect(st.perAsset.c.evictions).toBe(1);
        expect(st.blockBytes).toBe(4096);
        expect(pool.stats().arena.usedBlocks).toBe(st.usedBlocks);
        expect(events.some((e) => e.startsWith('up:c#1'))).toBe(true);
        expect(events.some((e) => e === 'ev:a#1:lru')).toBe(true);
        // payload-too-large / empty / invalid / reset
        expect(pool.installPage('x', 1, new Uint8Array(20000), { frame: 8 }).reason).toBe('payload-too-large');
        expect(pool.installPage('x', 1, new Uint8Array(0), { frame: 8 }).reason).toBe('empty-payload');
        expect(pool.installPage('', 1, new Uint8Array(10), { frame: 8 }).reason).toBe('invalid-page-id');
        expect(pool.installPage('x', -1, new Uint8Array(10), { frame: 8 }).reason).toBe('invalid-page-id');
        pool.reset();
        expect(pool.stats().residentPages).toBe(0);
        expect(pool.stats().usedBlocks).toBe(0);
        expect(pool.stats().arena.freeBlocks).toBe(5);
    });

    it('SharedPagePool：feedback 命中/缺页、planAndEvict（保护 demand/引用/pinned）与按资产统计', () =>
    {
        const pool = createSharedPagePool({
            memoryBudgetBytes: 5 * 4096,
            pinnedPages: [{ assetId: 'a', pageId: 0 }],
            estimatePageBytes: (assetId, pageId) => (assetId === 'a' && pageId === 0 ? 4096 : 8192),
        });

        expect(pool.installPage('a', 0, new Uint8Array(100), { frame: 1, renderBytes: 4000, pinned: true }).ok).toBe(true);
        expect(pool.installPage('a', 1, new Uint8Array(100), { frame: 2, renderBytes: 7000 }).ok).toBe(true);
        // 预算 5 块：root 1（2 块） + a#1 2 块 = 3 块，剩 2 块
        const fb = pool.applyFeedback('a', [0, 1, 2, 2, -1, 500], 10);

        // 负值过滤、重复去重；500 未越界校验（由调用方按 totalPages 过滤）→ 记为缺页
        expect(fb.touched).toEqual([0, 1, 2, 500]);
        expect(fb.hits).toBe(2);
        expect(fb.misses).toBe(2);
        expect(fb.missingPages).toEqual([2, 500]);
        expect(pool.isResident('a', 2)).toBe(false);
        expect(pool.touch('a', 1, 11)).toBe(true);
        expect(pool.touch('a', 999, 12)).toBe(false);
        // 引用 a#1 保护不被 planAndEvict 淘汰
        pool.acquire('a', 1, 'inst-a');
        // 需求 b#1（8192 = 2 块）与 b#2（8192 = 2 块）：需 4 块，仅剩 2 块且 a#1 被引用/root pinned → 全部 deferred
        const plan1 = pool.planAndEvict([
            { assetId: 'b', pageId: 1, byteSize: 8192 },
            { assetId: 'b', pageId: 2, byteSize: 8192 },
            { assetId: 'a', pageId: 1 },
            { assetId: 'b', pageId: 1, byteSize: 8192 },
        ], 20);

        expect(plan1.requests).toEqual([]);
        expect(plan1.deferred).toBe(2);
        expect(plan1.evictions).toEqual([]);
        expect(pool.stats().deferred).toBe(2);
        // 释放引用后，planAndEvict 淘汰 a#1（LRU）为 b#1 腾出 2 块
        pool.releaseOwner('inst-a');
        const plan2 = pool.planAndEvict([{ assetId: 'b', pageId: 1, byteSize: 8192 }], 21);

        expect(plan2.evictions).toEqual(['a#1']);
        expect(plan2.requests).toHaveLength(1);
        expect(plan2.requests[0].key).toBe('b#1');
        expect(pool.isResident('b', 1)).toBe(false); // plan 只规划，不安装
        // 安装 b#1 并验证 perAsset 统计
        expect(pool.installPage('b', 1, new Uint8Array(1000), { frame: 22, renderBytes: 7000, lodLevel: 3, clusterStart: 5, clusterCount: 2 }).ok).toBe(true);
        const st = pool.stats();

        expect(st.residentPages).toBe(2);
        expect(st.perAsset.a.residentPages).toBe(1);
        expect(st.perAsset.b.residentPages).toBe(1);
        expect(st.perAsset.b.installedPages).toBe(1);
        expect(st.perAsset.b.renderBytes).toBe(7000);
        expect(st.payloadBytesResident).toBe(1100);
        expect(st.hitRate).toBeCloseTo(2 / 4, 5);
    });

    it('真实 citadel_128 页尺寸：共享 4 KB 块页池 vs 固定槽位预分配的显存节省量化', () =>
    {
        const { buffer } = encodeVgcFromFile(citadel128VgmPath, 4);
        const vgc = parseVgc(toArrayBuffer(buffer));
        const decoded = decodeAllVgcPages(vgc, toArrayBuffer(buffer));
        const P = vgc.header.totalPages;
        let totalActualBytes = 0;
        let totalPayloadBytes = 0;
        let totalRenderBytes = 0;
        let maxVerts = 0;
        let maxIndexWords = 0;
        const pageSizes: number[] = [];

        for (let p = 0; p < P; p++)
        {
            const layout = computePageUnpackLayout(vgc.parsed, p);
            const payloadBytes = decoded.payloads[p].byteLength;
            const renderBytes = layout.vertexCount * 20 + layout.indexWordCount * 4;

            totalPayloadBytes += payloadBytes;
            totalRenderBytes += renderBytes;
            totalActualBytes += payloadBytes + renderBytes;
            pageSizes.push(payloadBytes + renderBytes);
            if (layout.vertexCount > maxVerts) maxVerts = layout.vertexCount;
            if (layout.indexWordCount > maxIndexWords) maxIndexWords = layout.indexWordCount;
        }
        const slotBytes = vgc.header.maxPageBytes + maxVerts * 20 + maxIndexWords * 4;
        const budgetBytes = 8 * 1024 * 1024;
        const fixedCapacity = Math.floor(budgetBytes / slotBytes);
        const fixedBytesForAll = P * slotBytes;

        // 共享 4KB 块页池：8 MB 预算可容纳全部 200 页，且实际占用块数/字节远小于固定槽位口径
        const pool = createSharedPagePool({ memoryBudgetBytes: budgetBytes, maxPageBytes: vgc.header.maxPageBytes });
        let installed = 0;

        for (let p = 0; p < P; p++)
        {
            const layout = computePageUnpackLayout(vgc.parsed, p);
            const payload = decoded.payloads[p];
            const renderBytes = layout.vertexCount * 20 + layout.indexWordCount * 4;
            const res = pool.installPage('citadel_128', p, payload, {
                frame: p,
                payloadBytes: payload.byteLength,
                renderBytes,
                lodLevel: vgc.pageEntries[p].lodLevel,
                clusterStart: vgc.pageEntries[p].clusterStart,
                clusterCount: vgc.pageEntries[p].clusterCount,
                pinned: p === 0,
            });

            if (res.ok) installed++;
        }
        const st = pool.stats();

        expect(installed).toBe(P);
        // 8 MB 预算下共享 4 KB 块池装下 147 页（> 固定槽位容量 129 槽），继续安装触发 LRU 淘汰且始终不超预算
        expect(fixedCapacity).toBe(129);
        expect(st.residentPages).toBeLessThan(P);
        expect(st.residentPages).toBeGreaterThan(fixedCapacity);
        expect(st.peakResidentPages).toBeGreaterThan(fixedCapacity);
        expect(st.evictions).toBeGreaterThan(0);
        expect(st.evictionReasons.lru).toBeGreaterThan(0);
        expect(st.usedBytes).toBeLessThanOrEqual(budgetBytes);
        expect(st.usedBlocks).toBeLessThanOrEqual(st.totalBlocks);
        // 无泄漏：驻留页块数之和 == usedBlocks
        let residentBlocks = 0;

        for (const key of pool.residentKeys())
        {
            const [assetId, pageId] = key.split('#');

            residentBlocks += pool.getBlockRange(assetId, Number(pageId))!.blockCount;
        }
        expect(residentBlocks).toBe(st.usedBlocks);
        // 全部 200 页的实际字节（payload+render）小于固定槽位口径 200 × 64,528 B（真正节省来自按实际尺寸分配）
        expect(totalActualBytes).toBeLessThan(fixedBytesForAll);
        // 200 页按 4 KB 块总计需要 > 8 MB 预算块数 → 必须淘汰；驻留页块数守恒
        const totalBlocksAllPages = pageSizes.reduce((n, s) => n + Math.ceil(s / 4096), 0);

        expect(totalBlocksAllPages).toBeGreaterThan(st.totalBlocks);
        expect(st.totalBlocks).toBe(Math.floor(budgetBytes / 4096));
        expect(pageSizes.every((n) => n > 0)).toBe(true);
        expect(totalPayloadBytes + totalRenderBytes).toBe(totalActualBytes);
    });
});

describe('@feng3d/virtual-mesh #1059 Phase B ghost-ancestor bypass 与 feedback 回读降频', () =>
{
    it('ghost-ancestor bypass：父/祖先缺失时子页仍请求不阻塞、统计旁路边数/深度、includeAncestors 行为', () =>
    {
        // 合成页级 DAG：0 根；1 依赖 0；2 依赖 1；3 依赖 2；4 依赖 0；5 依赖 4/1（多父）
        const dag = makeSyntheticDag([[], [0], [1], [2], [0], [4, 1]], 1);

        const bypass = computeGhostAncestorBypass(dag, [3], { isResident: () => false });

        expect(bypass.selectedPages).toEqual([3]);
        expect(bypass.ghostAncestors).toEqual([1, 2]); // 根 0 常驻不计入
        expect(bypass.bypassedPages).toEqual([3]);
        expect(bypass.bypassedEdges).toBe(2);
        expect(bypass.maxGhostDepth).toBe(2);
        // 父页 2 驻留、1 缺失：仍旁路 1，子页不阻塞
        const bypass2 = computeGhostAncestorBypass(dag, [3], { isResident: (p) => p === 2 });

        expect(bypass2.ghostAncestors).toEqual([1]);
        expect(bypass2.bypassedPages).toEqual([3]);
        expect(bypass2.bypassedEdges).toBe(1);
        // 祖先链全部驻留：无 ghost
        const noGhost = computeGhostAncestorBypass(dag, [3], { isResident: (p) => p === 1 || p === 2 });

        expect(noGhost.ghostAncestors).toEqual([]);
        expect(noGhost.bypassedPages).toEqual([]);
        expect(noGhost.bypassedEdges).toBe(0);
        // 多父页 5：4/1 都缺失时两条边都计入
        const multi = computeGhostAncestorBypass(dag, [5], { isResident: () => false });

        expect(multi.ghostAncestors).toEqual([1, 4]);
        expect(multi.bypassedEdges).toBe(2);
        expect(multi.maxGhostDepth).toBe(1);
        // 显式 ghostPages 可把已驻留页也视为可旁路；成环 DAG 不挂起
        const extra = computeGhostAncestorBypass(dag, [3], { isResident: () => true, ghostPages: new Set([2]) });

        expect(extra.ghostAncestors).toEqual([2]);
        const cyclic = makeSyntheticDag([[], [2], [1]], 1);

        expect(computeGhostAncestorBypass(cyclic, [2], { isResident: () => false }).bypassedEdges).toBeGreaterThan(0);
        // 非法/根页输入被过滤
        expect(computeGhostAncestorBypass(dag, [0, -1, 99, 3], { isResident: () => false }).selectedPages).toEqual([0, 3]);
        // 与选层计划集成：ghost bypass 计划保留选中页且 blockedPages 为空
        const { buffer } = encodeVgcFromFile(citadel128VgmPath, 4);
        const vgc = parseVgc(toArrayBuffer(buffer));
        const realDag = buildPageDag(vgc);
        let childPage = -1;
        let parentPage = -1;

        for (let p = realDag.rootPageCount; p < realDag.totalPages; p++)
        {
            const parents = realDag.parentPages[p];

            for (const parent of parents)
            {
                if (parent >= realDag.rootPageCount)
                {
                    childPage = p;
                    parentPage = parent;
                    break;
                }
            }
            if (childPage >= 0) break;
        }
        expect(childPage).toBeGreaterThanOrEqual(0);
        expect(parentPage).toBeGreaterThanOrEqual(0);
        const clusters = clustersOfPages(vgc, [childPage]);

        expect(clusters.length).toBeGreaterThan(0);
        const basePlan = planResidencyForSelection(vgc, realDag, clusters, { includeAncestors: false });

        expect(basePlan.pages).toContain(childPage);
        expect(basePlan.pages).not.toContain(parentPage);
        const ghostPlan = planResidencyWithGhostBypass(vgc, realDag, clusters, { isResident: () => false, includeAncestors: false });

        expect(ghostPlan.pages).toContain(childPage);
        expect(ghostPlan.blockedPages).toEqual([]);
        expect(ghostPlan.ghostAncestors).toContain(parentPage);
        expect(ghostPlan.bypassedPages).toContain(childPage);
        expect(ghostPlan.bypassedEdges).toBeGreaterThan(0);
        expect(ghostPlan.maxGhostDepth).toBeGreaterThanOrEqual(1);
        // 保守闭包模式：祖先也进入请求计划 → 不再计入 ghostAncestors
        const closurePlan = planResidencyWithGhostBypass(vgc, realDag, clusters, { isResident: () => false, includeAncestors: true });

        expect(closurePlan.pages).toContain(parentPage);
        expect(closurePlan.ghostAncestors).not.toContain(parentPage);
        expect(computeAncestorClosure(realDag, [childPage]).length).toBeGreaterThan(0);
        expect(pageIdsOfSelection(vgc, realDag, clusters)).toContain(childPage);
    });

    it('GhostAncestorTracker：祖先淘汰标记 ghost 且后代保持驻留；祖先回归清除 ghost；状态统计', () =>
    {
        const dag = makeSyntheticDag([[], [0], [1], [2], [1]], 1);
        const tracker = createGhostAncestorTracker(dag);
        const r0 = tracker.updateResident([0, 1, 2, 3, 4]);

        expect(r0.ghostAncestors).toEqual([]);
        expect(tracker.isGhost(1)).toBe(false);
        // 淘汰祖先 1：后代 2/3/4 仍驻留 → 1 标 ghost，不淘汰后代
        const evict = tracker.onPageEvicted(1);

        expect(evict.ghosted).toBe(true);
        expect(evict.affectedDescendants.sort((a, b) => a - b)).toEqual([2, 3, 4]);
        expect(tracker.isGhost(1)).toBe(true);
        expect(tracker.isResident(2)).toBe(true);
        expect(tracker.isResident(3)).toBe(true);
        expect(tracker.stats()).toMatchObject({ evictedAncestors: 1, ghostedPages: 1, currentGhostPages: 1 });
        // 后代 3 仍被选中且不阻塞；ghost 祖先 1 被旁路
        const bypass = tracker.updateResident([0, 2, 4]);

        expect(bypass.ghostAncestors).toEqual([1]);
        // 3 已不在驻留集合；仍驻留且祖先 1 缺失的页 2/4 被标记旁路
        expect(bypass.bypassedPages).toEqual([2, 4]);
        expect(tracker.isGhost(1)).toBe(true);
        expect(tracker.stats().clearedGhosts).toBe(0);
        // 叶子页淘汰没有后代 → 不标 ghost
        expect(tracker.onPageEvicted(4).ghosted).toBe(false);
        expect(tracker.onPageEvicted(999).ghosted).toBe(false);
        // 祖先 1 重新驻留：ghost 清除
        tracker.updateResident([0, 1, 2]);
        expect(tracker.isGhost(1)).toBe(false);
        expect(tracker.stats().clearedGhosts).toBeGreaterThanOrEqual(1);
        const before = tracker.stats().bypassActivations;

        expect(before).toBeGreaterThanOrEqual(1);
        tracker.clear();
        expect(tracker.stats().currentResidentPages).toBe(0);
    });

    it('FeedbackThrottle：固定间隔、自适应（高回读/空读增大、低回读减小）、上下界与活动复位', () =>
    {
        const fixed = createFeedbackThrottle({ mode: 'fixed', minIntervalFrames: 2, maxIntervalFrames: 8 });

        expect(fixed.intervalFrames()).toBe(2);
        expect(fixed.due(3, -1)).toBe(true);
        expect(fixed.due(0, 0)).toBe(false);
        const fr = fixed.recordRead(45, 3);

        expect(fr.changed).toBe(false);
        expect(fixed.intervalFrames()).toBe(2);
        fixed.recordSkipped(1, false);
        fixed.recordSkipped(2, true);
        expect(fixed.stats()).toMatchObject({ skipped: 2, skippedIdle: 1, skippedThrottled: 1, reads: 1, lastReadMs: 45, maxReadMs: 45 });
        expect(fixed.stats().avgReadMs).toBeCloseTo(45, 5);

        const adaptive = createFeedbackThrottle({
            mode: 'adaptive',
            minIntervalFrames: 1,
            maxIntervalFrames: 6,
            targetReadMs: 10,
            growFactor: 2,
            idleBackoff: true,
        });

        expect(adaptive.intervalFrames()).toBe(1);
        // 高耗时回读 (45 > 10) → 增大间隔 1→2→4→6（上限）
        let r = adaptive.recordRead(45, 5);

        expect(r.increased).toBe(true);
        expect(adaptive.intervalFrames()).toBe(2);
        adaptive.recordRead(45, 5);
        expect(adaptive.intervalFrames()).toBe(4);
        adaptive.recordRead(45, 5);
        expect(adaptive.intervalFrames()).toBe(6);
        expect(adaptive.recordRead(45, 5).increased).toBe(false); // 到上限不再增
        expect(adaptive.stats().adaptiveIncreases).toBe(3);
        // 空读即使耗时低也退避（idleBackoff）：先复位到 1 再空读增到 2
        adaptive.notifyActivity();
        expect(adaptive.intervalFrames()).toBe(1);
        expect(adaptive.stats().activityResets).toBe(1);
        r = adaptive.recordRead(1, 0);
        expect(r.empty).toBe(true);
        expect(r.increased).toBe(true);
        expect(adaptive.intervalFrames()).toBe(2);
        // 非空且低耗时（<= target/2）→ 减小 2→1
        r = adaptive.recordRead(2, 3);
        expect(r.decreased).toBe(true);
        expect(adaptive.intervalFrames()).toBe(1);
        expect(adaptive.recordRead(2, 3).decreased).toBe(false); // 到下限不再减
        expect(adaptive.stats()).toMatchObject({ mode: 'adaptive', reads: 7, emptyReads: 1, nonEmptyReads: 6, adaptiveDecreases: 1 });
        expect(adaptive.stats().avgReadMs).toBeCloseTo((45 * 4 + 1 + 2 * 2) / 7, 4);
        // 关闭 idleBackoff：空读低耗时不会增大（但高耗时仍增大）
        const noIdle = createFeedbackThrottle({ mode: 'adaptive', minIntervalFrames: 1, maxIntervalFrames: 4, targetReadMs: 10, idleBackoff: false });

        expect(noIdle.recordRead(1, 0).increased).toBe(false);
        expect(noIdle.intervalFrames()).toBe(1);
        expect(noIdle.recordRead(20, 0).increased).toBe(true);
        expect(noIdle.intervalFrames()).toBe(2);
        // reset 清空统计并复位
        adaptive.reset();
        expect(adaptive.stats()).toMatchObject({ reads: 0, skipped: 0, intervalFrames: 1, adaptiveIncreases: 0 });
        // 参数边界：最大 < 最小时抬到最小；growFactor 过小会被钳制
        const clamped = createFeedbackThrottle({ mode: 'adaptive', minIntervalFrames: 4, maxIntervalFrames: 2, growFactor: 0.1 });

        expect(clamped.intervalFrames()).toBe(4);
        expect(clamped.stats().maxIntervalFrames).toBe(4);
        expect(clamped.stats().growFactor).toBeGreaterThanOrEqual(1.05);
    });

    it('MultiAssetDagResidency：多资产多实例去重/引用计数/共享页节省、多根、实例释放、ghost 旁路', () =>
    {
        const small = encodeVgcFromFile(small16VgmPath, 1);
        const smallVgc = parseVgc(toArrayBuffer(small.buffer));
        const citadel = encodeVgcFromFile(citadel128VgmPath, 4);
        const citadelVgc = parseVgc(toArrayBuffer(citadel.buffer));
        const residency = createMultiAssetDagResidency();
        const smallDag = residency.registerAsset('small', smallVgc);
        const citadelDag = residency.registerAsset('citadel', citadelVgc);

        expect(smallDag.totalPages).toBe(smallVgc.header.totalPages);
        expect(citadelDag.totalPages).toBe(citadelVgc.header.totalPages);
        expect(residency.registerAsset('small', smallVgc)).toBe(smallDag); // 幂等
        expect(() => residency.registerAsset('small', citadelVgc)).toThrow(/已注册/);
        expect(residency.getDag('missing')).toBeNull();
        expect(() => residency.setInstanceSelection('x', 'missing', [])).toThrow(/未知资产/);
        // 同一资产两个实例选相同簇（页）→ 去重 + 共享引用
        const smallPage1 = 1 % smallVgc.header.totalPages;
        const clustersSmall = clustersOfPages(smallVgc, [smallPage1]);
        const citadelPage = Math.min(5, citadelVgc.header.totalPages - 1);
        const clustersCitadel = clustersOfPages(citadelVgc, [citadelPage]);
        const planA = residency.setInstanceSelection('inst-a', 'small', clustersSmall, {});
        const planB = residency.setInstanceSelection('inst-b', 'small', clustersSmall, {});
        const planC = residency.setInstanceSelection('inst-c', 'citadel', clustersCitadel, {});
        const planD = residency.setInstanceSelection('inst-d', 'citadel', clustersCitadel, {});

        expect(planA.pages).toEqual(planB.pages);
        expect(planC.pages).toEqual(planD.pages);
        expect(residency.instances()).toHaveLength(4);
        const plan = residency.plan();

        expect(plan.requests.length).toBeGreaterThan(0);
        expect(plan.roots.length).toBe(smallDag.rootPageCount + citadelDag.rootPageCount);
        expect(plan.stats.instances).toBe(4);
        expect(plan.stats.assets).toBe(2);
        expect(plan.stats.sharedPages).toBeGreaterThanOrEqual(plan.requests.length);
        expect(plan.stats.extraRefsSaved).toBeGreaterThanOrEqual(plan.requests.length);
        expect(plan.stats.perAsset.small.instances).toBe(2);
        expect(plan.stats.perAsset.citadel.instances).toBe(2);
        // 所有页键唯一、refCount>=1
        const keys = plan.pages.map((p) => p.key);

        expect(new Set(keys).size).toBe(keys.length);
        expect(plan.pages.every((p) => p.refCount >= 1)).toBe(true);
        // ghost 旁路：citadel 选中页的父页缺失 → 父页进 ghostAncestors（非根祖先）
        let childPage = -1;
        let parentPage = -1;

        for (let p = citadelDag.rootPageCount; p < citadelDag.totalPages; p++)
        {
            for (const parent of citadelDag.parentPages[p])
            {
                if (parent >= citadelDag.rootPageCount)
                {
                    childPage = p;
                    parentPage = parent;
                    break;
                }
            }
            if (childPage >= 0) break;
        }
        const childClusters = clustersOfPages(citadelVgc, [childPage]);
        const parentClusters = clustersOfPages(citadelVgc, [parentPage]);

        residency.setInstanceSelection('inst-e', 'citadel', childClusters, {});
        residency.setInstanceSelection('inst-f', 'citadel', parentClusters, {});
        const ghostPlan = residency.plan({ ghostAncestorBypass: true, isResident: () => false });

        expect(ghostPlan.stats.bypassedEdges).toBeGreaterThan(0);
        expect(ghostPlan.bypassedPages.some((p) => p.assetId === 'citadel' && p.pageId === childPage)).toBe(true);
        expect(ghostPlan.ghostAncestors).not.toContainEqual({ assetId: 'citadel', pageId: parentPage }); // 被 inst-f 显式请求 → 不算 ghost
        // 移除 inst-f 后 parentPage 作为 ghost 祖先出现
        const removedF = residency.removeInstance('inst-f');

        expect(removedF.length).toBeGreaterThan(0);
        const ghostPlan2 = residency.plan({ ghostAncestorBypass: true, isResident: () => false });

        expect(ghostPlan2.ghostAncestors).toContainEqual({ assetId: 'citadel', pageId: parentPage });
        // 移除一个共享实例：共享页仍被另一实例引用 → 不返回这些共享页；独占页返回
        const removedA = residency.removeInstance('inst-a');

        // inst-a 的页全部与 inst-b 共享（含根页）→ 无引用归零页
        expect(removedA).toEqual([]);
        const planAfter = residency.plan();

        expect(planAfter.stats.perAsset.small.instances).toBe(1);
        expect(planAfter.requests.some((p) => p.assetId === 'small' && p.pageId === smallPage1)).toBe(true);
        const removedB = residency.removeInstance('inst-b');

        expect(removedB.some((k) => k === encodeSharedPageKey('small', smallPage1))).toBe(true);
        expect(residency.removeInstance('missing')).toEqual([]);
        // 无实例引用的已注册资产仍保留多根
        expect(residency.plan().roots.some((r) => r.assetId === 'small' && r.root)).toBe(true);
        // 统计与清空
        expect(residency.stats().assets).toBe(2);
        residency.clear();
        expect(residency.plan().stats.assets).toBe(0);
        expect(residency.plan().pages).toEqual([]);
    });
});

describe('@feng3d/virtual-mesh #1059 Phase B VWP1 世界包并发 Range 流式', () =>
{
    const tempDirs: string[] = [];
    const servers: Array<{ close: () => Promise<void> }> = [];
    const worlds: Array<{ dispose: () => void }> = [];

    afterEach(async () =>
    {
        while (worlds.length > 0) worlds.pop()!.dispose();
        while (servers.length > 0) await servers.pop()!.close();
        while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
    });

    async function serveFile(bytes: Uint8Array, filename: string, enableRange = true)
    {
        const dir = mkdtempSync(join(tmpdir(), 'vm1059b-world-'));

        writeFileSync(join(dir, filename), bytes);
        tempDirs.push(dir);
        const started = await startRangeServer({ root: dir, enableRange, queryRange: true });

        servers.push(started);

        return { started, dir, url: `${started.url}/${filename}` };
    }

    function worldDemoBytes(): Uint8Array
    {
        const buffer = readFileSync(worldDemoPath);

        return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    }

    it('世界前缀/资产引导/slice/贴图映射到世界绝对 Range：全部 206 + Content-Range，多资产并发取页 bit-exact', async () =>
    {
        const bytes = worldDemoBytes();
        const parsedFull = parseVwp1(toArrayBuffer(bytes));
        const { started, url } = await serveFile(bytes, 'world_demo.vwp1');
        const factory = createFakeWorkerFactory({ decodeDelayMs: 1 });
        const opened = await openVwp1StreamingWorld({
            url,
            workerCount: 2,
            createWorker: factory.createWorker,
            maxRetries: 0,
            retryDelayMs: 0,
            sliceCacheBytes: 512 * 1024,
            decodedCacheBytes: 2 * 1024 * 1024,
            maxConcurrentSlices: 3,
        });

        expect(opened.kind).toBe('streaming');
        if (opened.kind !== 'streaming') return;
        const world = opened.world;

        worlds.push(world);
        expect(world.assets.size).toBe(3);
        expect(world.assetErrors.size).toBe(0);
        expect(world.stats().worldPrefixRangeRequests).toBe(2);
        expect(world.stats().openedAssetCount).toBe(3);
        expect([...world.assets.keys()].sort()).toEqual(parsedFull.assets.map((a) => a.id).sort());
        // 世界 Range 请求全部 206 + 合法 Content-Range（无 200 整包/失败）
        const log = world.rangeLog();

        expect(log.length).toBeGreaterThanOrEqual(2 + 3 * 2);
        expect(log.every((e) => e.status === 206 && e.kind === 'partial')).toBe(true);
        expect(log.every((e) => e.contentRange?.startsWith('bytes ') && e.contentRange.includes(`/${bytes.byteLength}`))).toBe(true);
        const rangePlan = world.rangePlan();

        expect(rangePlan.worldHeader).toMatchObject({ worldByteOffset: 0, endInclusive: 255, byteLength: 256 });
        expect(rangePlan.worldPrefix.worldByteOffset).toBe(0);
        expect(rangePlan.worldPrefix.byteLength).toBeGreaterThanOrEqual(256);
        expect(rangePlan.metadata.manifest.byteLength).toBeGreaterThan(0);
        expect(rangePlan.textures).toHaveLength(4);
        // 每个资产的引导/RootData/slice 世界偏移均为 asset.offset + 相对偏移，且 slice 字节段落在资产范围内
        for (const entry of parsedFull.assets)
        {
            const asset = world.getAsset(entry.id)!;

            expect(asset).toBeTruthy();
            expect(asset.assetId).toBe(entry.id);
            expect(asset.fileBytes).toBe(entry.length);
            expect(asset.sliceWorldRanges).toHaveLength(asset.vgc.sliceEntries.length);
            const plan = rangePlan.assets.find((a) => a.assetId === entry.id)!;

            expect(plan.opened).toBe(true);
            expect(plan.entry).toEqual({ offset: entry.offset, length: entry.length });
            expect(plan.bootstrap!.worldByteOffset).toBe(entry.offset);
            expect(plan.rootData!.worldByteOffset).toBe(entry.offset + asset.header.rootDataOffset);
            for (let s = 0; s < asset.sliceWorldRanges.length; s++)
            {
                const r = asset.sliceWorldRange(s);

                expect(r.sliceIndex).toBe(s);
                expect(r.worldByteOffset).toBe(entry.offset + asset.vgc.sliceEntries[s].byteOffset);
                expect(r.endInclusive).toBe(r.worldByteOffset + r.byteLength - 1);
                expect(r.endInclusive).toBeLessThan(entry.offset + entry.length);
                expect(asset.sliceWorldUrl(s)).toContain(`r=${r.worldByteOffset}-${r.endInclusive}`);
            }
        }
        // 多资产并发取页：每个资产取根页 + 若干非根页（含跨 slice），对比整包解码 bit-exact
        const requests: Array<{ assetId: string; pageIds: number[] }> = [];

        for (const entry of parsedFull.assets)
        {
            const asset = world.getAsset(entry.id)!;
            const P = asset.vgc.header.totalPages;
            const ids = new Set<number>([0]);

            ids.add(1 % P);
            ids.add(Math.min(P - 1, 5));
            if (P > 6) ids.add(P - 1);
            requests.push({ assetId: entry.id, pageIds: Array.from(ids) });
        }
        const decoded = await world.fetchDecodePages(requests);

        expect(decoded.failedAssets).toEqual([]);
        expect(decoded.failedTasks).toBe(0);
        expect(decoded.tasks).toBeGreaterThanOrEqual(3);
        expect(decoded.peakConcurrentSlices).toBeGreaterThanOrEqual(2);
        expect(decoded.slicesDecoded).toBeGreaterThan(0);
        expect(decoded.requested).toBeGreaterThan(0);
        // 每个请求页与完整世界内嵌 VGC1 整包解码逐字节一致
        for (const req of requests)
        {
            const embedded = parsedFull.getAssetBytes(req.assetId);
            const vgc = parseVgc(toArrayBuffer(embedded));
            const full = decodeAllVgcPages(vgc, toArrayBuffer(embedded));

            for (const pageId of req.pageIds)
            {
                const got = decoded.pages.find((p) => p.assetId === req.assetId && p.pageId === pageId);

                expect(got, `${req.assetId} page ${pageId}`).toBeTruthy();
                expect(arraysEqual(got!.payload, full.payloads[pageId])).toBe(true);
            }
        }
        // 第二次取相同页命中原解码缓存：不再发 Range
        const beforeRange = world.stats().rangeRequestsTotal;
        const cached = await world.fetchDecodePages(requests);

        expect(cached.cacheHits).toBeGreaterThan(0);
        expect(cached.slicesDecoded).toBe(0);
        expect(world.stats().rangeRequestsTotal).toBe(beforeRange);
        // 贴图按 VTC1 表项绝对偏移 Range 取回并解码，全部 206
        const textures = await world.loadAllTextures();

        expect(textures.size).toBe(4);
        for (const t of parsedFull.textures)
        {
            const expected = decodeVtc1(parsedFull.getTextureBytes(t.id));

            expect(arraysEqual(textures.get(t.id)!.rgba, expected.rgba)).toBe(true);
        }
        const st = world.stats();

        expect(st.textureRangeRequests).toBe(4);
        expect(st.texturesLoaded).toBe(4);
        expect(st.rangeRequestsFull200).toBe(0);
        expect(st.rangeRequestsFailed).toBe(0);
        expect(st.rangeRequests206).toBeGreaterThan(0);
        expect(st.workerJobs).toBeGreaterThan(0);
        expect(st.mainThreadDecodeMs).toBe(0);
        expect(factory.created()).toBeGreaterThan(0);
        expect(started.requests.every((r: any) => r.status === 206)).toBe(true);
        // query 模式：世界/资产/slice Range 均走 ?r=start-end，服务器仍返回 206
        const queryOpened = await openVwp1StreamingWorld({
            url,
            rangeMode: 'query',
            workerCount: 0,
            maxRetries: 0,
            retryDelayMs: 0,
            assetIds: ['small_16'],
        });

        expect(queryOpened.kind).toBe('streaming');
        if (queryOpened.kind === 'streaming')
        {
            worlds.push(queryOpened.world);
            expect(queryOpened.world.assets.size).toBe(1);
            expect(queryOpened.world.getAsset('small_16')).toBeTruthy();
            const qd = await queryOpened.world.fetchDecodePages([{ assetId: 'small_16', pageIds: [0, 1] }]);

            expect(qd.failedAssets).toEqual([]);
            expect(qd.pages.length).toBeGreaterThanOrEqual(1);
            expect(queryOpened.world.rangeLog().every((e) => e.mode === 'query' && e.status === 206)).toBe(true);
        }
    });

    it('错误隔离：单资产 Range 失败不拖垮其他资产；isolateAssetErrors=false 抛错；fallback（200 整包/非 VWP1/404）', async () =>
    {
        const bytes = worldDemoBytes();
        const parsedFull = parseVwp1(toArrayBuffer(bytes));
        const { url } = await serveFile(bytes, 'world_demo.vwp1');
        const failAsset = parsedFull.assets[1];
        const nativeFetch = globalThis.fetch;
        let failedRequests = 0;
        const failingFetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
        {
            const headers = (init?.headers ?? {}) as Record<string, string>;
            const range = headers.Range ?? headers.range;
            const match = /bytes=(\d+)-(\d+)/.exec(range ?? '');

            if (match)
            {
                const start = Number(match[1]);

                if (start >= failAsset.offset && start < failAsset.offset + failAsset.length)
                {
                    failedRequests++;

                    return Promise.resolve(new Response('fail', { status: 500 }));
                }
            }

            return nativeFetch(input as any, init);
        }) as typeof fetch;
        const opened = await openVwp1StreamingWorld({
            url,
            fetchImpl: failingFetch,
            workerCount: 1,
            createWorker: createFakeWorkerFactory({ decodeDelayMs: 0 }).createWorker,
            maxRetries: 0,
            retryDelayMs: 0,
            maxConcurrentSlices: 3,
            isolateAssetErrors: true,
        });

        expect(opened.kind).toBe('streaming');
        if (opened.kind !== 'streaming') return;
        const world = opened.world;

        worlds.push(world);
        expect(world.assets.size).toBe(2);
        expect(world.assets.has(failAsset.id)).toBe(false);
        expect(world.assetErrors.has(failAsset.id)).toBe(true);
        expect(failedRequests).toBeGreaterThan(0);
        expect(world.stats().failedAssetCount).toBe(1);
        // 其他资产仍可正常取页；失败资产出现在 failedAssets 且不抛错
        const reqs = parsedFull.assets.map((a) => ({ assetId: a.id, pageIds: [0, 1 % Math.max(1, Math.min(world.getAsset(a.id)?.vgc.header.totalPages ?? 2, 2))] }));
        const decoded = await world.fetchDecodePages(reqs);

        expect(decoded.pages.length).toBeGreaterThan(0);
        expect(decoded.failedAssets).toContain(failAsset.id);
        expect(decoded.failedTasks).toBeGreaterThan(0);
        for (const item of decoded.items) if (item.assetId !== failAsset.id) expect(item.ok).toBe(true);
        expect(world.stats().fetchErrorCount).toBeGreaterThan(0);
        // 不隔离：打开阶段直接抛错
        await expect(openVwp1StreamingWorld({
            url,
            fetchImpl: failingFetch,
            workerCount: 0,
            maxRetries: 0,
            retryDelayMs: 0,
            isolateAssetErrors: false,
        })).rejects.toThrow(/VGC1|Range|HTTP 500/);
        // 服务端不支持 Range（200 整包）→ fallback range-unsupported 且带完整字节
        const noRange = await serveFile(bytes, 'world_demo.vwp1', false);
        const fb = await openVwp1StreamingWorld({ url: noRange.url, workerCount: 0 });

        expect(fb.kind).toBe('fallback');
        if (fb.kind === 'fallback')
        {
            expect(fb.reason).toBe('range-unsupported');
            expect(fb.fullBody?.byteLength).toBe(bytes.byteLength);
            expect(arraysEqual(fb.fullBody!, bytes)).toBe(true);
        }
        // 非 VWP1 → fallback not-vwp1（不抛错）
        const vgcBytes = encodeVgcFromFile(small16VgmPath, 1).buffer;
        const notWorld = await serveFile(vgcBytes, 'not-world.vwp1');
        const fb2 = await openVwp1StreamingWorld({ url: notWorld.url, workerCount: 0 });

        expect(fb2.kind).toBe('fallback');
        if (fb2.kind === 'fallback') expect(fb2.reason).toBe('not-vwp1');
        // 世界缺失 → 404 抛错
        const missing = await serveFile(bytes, 'present.vwp1');

        await expect(openVwp1StreamingWorld({ url: `${missing.url}.missing`, maxRetries: 0, retryDelayMs: 0 })).rejects.toThrow(/HTTP 404/);
    });

    it('取消与信号：预取消的 signal / cancelAsset 取消在途 Range 与解码任务，结果隔离标记 cancelled 不崩溃', async () =>
    {
        const bytes = worldDemoBytes();
        const parsedFull = parseVwp1(toArrayBuffer(bytes));
        const { url } = await serveFile(bytes, 'world_demo.vwp1');
        const opened = await openVwp1StreamingWorld({
            url,
            workerCount: 1,
            createWorker: createFakeWorkerFactory({ decodeDelayMs: 0 }).createWorker,
            maxRetries: 0,
            retryDelayMs: 0,
            maxConcurrentSlices: 2,
        });

        expect(opened.kind).toBe('streaming');
        if (opened.kind !== 'streaming') return;
        const world = opened.world;

        worlds.push(world);
        // 选一个含非根页的资产（多页）以实际触发 slice Range/解码任务
        const assetId = parsedFull.assets.map((a) => a.id).find((id) => (world.getAsset(id)?.vgc.header.totalPages ?? 0) > 1)
            ?? parsedFull.assets[0].id;
        // 1) 预取消 signal：所有任务立即以 cancelled 返回，不抛错
        const preAborted = new AbortController();

        preAborted.abort();
        const cancelledResult = await world.fetchDecodePages([{ assetId, pageIds: [0, 1] }], { signal: preAborted.signal });

        expect(cancelledResult.cancelledTasks).toBeGreaterThan(0);
        expect(cancelledResult.cancelledAssets).toContain(assetId);
        expect(cancelledResult.failedAssets).toEqual([]);
        expect(cancelledResult.items.every((i) => !i.ok && i.aborted)).toBe(true);
        // 2) 在途取消：延迟 slice Range 响应，调用 cancelAsset 后任务以 cancelled 结束
        const slowFetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
        {
            const headers = (init?.headers ?? {}) as Record<string, string>;
            const range = headers.Range ?? headers.range;
            const m = /bytes=(\d+)-(\d+)/.exec(range ?? '');
            const asset = world.getAsset(assetId)!;
            const isSlice = m && Number(m[1]) >= asset.entry.offset + 256;

            if (isSlice && !(init?.signal as AbortSignal | undefined)?.aborted)
            {
                return new Promise((resolve, reject) =>
                {
                    const timer = setTimeout(() => resolve(globalThis.fetch(input as any, init)), 60);

                    init?.signal?.addEventListener('abort', () =>
                    {
                        clearTimeout(timer);
                        const err = new Error('aborted');

                        err.name = 'AbortError';
                        reject(err);
                    }, { once: true });
                });
            }

            return globalThis.fetch(input as any, init);
        }) as typeof fetch;
        const opened2 = await openVwp1StreamingWorld({
            url,
            fetchImpl: slowFetch,
            workerCount: 0,
            maxRetries: 0,
            retryDelayMs: 0,
            maxConcurrentSlices: 1,
        });

        expect(opened2.kind).toBe('streaming');
        if (opened2.kind !== 'streaming') return;
        const world2 = opened2.world;

        worlds.push(world2);
        const a2 = world2.getAsset(assetId)!;
        const P = a2.vgc.header.totalPages;
        const pageIds: number[] = [];

        for (let p = 1; p < Math.min(P, 8); p++) pageIds.push(p);
        const inFlight = world2.fetchDecodePages([{ assetId, pageIds }]);
        const cancelled = world2.cancelAsset(assetId);

        expect(cancelled).toBe(true);
        expect(world2.cancelAsset(assetId)).toBe(false); // 已取消
        const res2 = await inFlight;

        expect(res2.cancelledTasks).toBeGreaterThan(0);
        expect(res2.failedAssets).toEqual([]);
        // dispose 幂等；无未处理拒绝
        world2.dispose();
        world2.dispose();
        expect(world.cancelAll()).toBeGreaterThanOrEqual(0);
    });

    it('StreamingController Phase B：ghost-ancestor 旁路统计不阻塞、feedback 自适应降频跳帧与 effective interval', async () =>
    {
        const { buffer } = encodeVgcFromFile(citadel128VgmPath, 4);
        const vgc = parseVgc(toArrayBuffer(buffer));
        const { url } = await serveFile(buffer, 'citadel_128.vgc');
        const factory = createFakeWorkerFactory({ decodeDelayMs: 0 });
        const opened = await openVgcStreamingAsset({
            url,
            workerCount: 2,
            createWorker: factory.createWorker,
            maxRetries: 0,
            retryDelayMs: 0,
            sliceCacheBytes: 512 * 1024,
            decodedCacheBytes: 2 * 1024 * 1024,
        });

        expect(opened.kind).toBe('streaming');
        if (opened.kind !== 'streaming') return;
        const asset = opened.asset;

        worlds.push(asset);
        // 找一个存在非根父页的子页，并选中该页簇作为需求
        const dag = asset.dag;
        let childPage = -1;

        for (let p = dag.rootPageCount; p < dag.totalPages; p++)
        {
            if (dag.parentPages[p].some((parent) => parent >= dag.rootPageCount))
            {
                childPage = p;
                break;
            }
        }
        expect(childPage).toBeGreaterThanOrEqual(0);
        const demandClusters = clustersOfPages(asset.vgc, [childPage]);

        expect(demandClusters.length).toBeGreaterThan(0);
        const pool = createStreamingPagePool({
            memoryBudgetMB: 8,
            slotBytes: vgc.header.maxPageBytes + 64 * 1024 * 2,
            maxPageBytes: vgc.header.maxPageBytes,
            pinnedPages: [0],
        });
        const ring = encodeFeedbackRing(demandClusters.map((c) => asset.vgc.parsed.clusters.pageId[c]), 64).ring;
        let reads = 0;
        const controller = createVirtualMeshStreamingController({
            asset,
            pool,
            readFeedbackRing: async () =>
            {
                reads++;
                // 5 ms 模拟回读延迟（避免 Linux CI 上 1 ms 定时器提前触发导致自适应判定抖动）
                await sleep(5);

                return ring;
            },
            getCpuDemandPages: () => [childPage],
            feedbackIntervalFrames: 1,
            feedbackThrottle: { mode: 'adaptive', minIntervalFrames: 1, maxIntervalFrames: 4, targetReadMs: 0, growFactor: 2 },
            ghostAncestorBypass: true,
            maxConcurrentSlices: 2,
            disposeAssetOnDispose: false,
        });

        await controller.init();
        await controller.pumpOnce({ forceFeedback: true });
        expect(pool.isResident(0)).toBe(true);
        expect(pool.isResident(childPage)).toBe(true);
        const c1 = controller.stats();

        expect(c1.ghostBypassEnabled).toBe(true);
        expect(c1.ghostBypassFrames).toBeGreaterThan(0);
        expect(c1.ghostAncestorsSkipped).toBeGreaterThan(0);
        expect(c1.ghostBypassedEdges).toBeGreaterThan(0);
        expect(c1.ghostBypassedPages).toBeGreaterThan(0);
        expect(c1.ghostBypassActivations).toBeGreaterThanOrEqual(1);
        expect(c1.ghostMaxDepth).toBeGreaterThanOrEqual(1);
        expect(c1.feedbackThrottleMode).toBe('adaptive');
        expect(c1.feedbackReads).toBe(1);
        expect(c1.feedbackAdaptiveIncreases).toBeGreaterThanOrEqual(1);
        expect(c1.feedbackEffectiveIntervalFrames).toBeGreaterThanOrEqual(2);
        expect(c1.feedbackLastReadMs).toBeGreaterThan(0);
        // 推进帧：间隔未到被降频跳过；到间隔后再次回读并继续自适应增大
        controller.onFrameRendered(); // frame=1 < interval(>=2) → skip

        await sleep(10);
        const c2 = controller.stats();

        expect(c2.feedbackSkippedReads).toBeGreaterThanOrEqual(1);
        expect(c2.feedbackReads).toBe(1);
        const interval = c2.feedbackEffectiveIntervalFrames;

        for (let i = 0; i < interval; i++)
        {
            controller.onFrameRendered();
            await sleep(2);
        }
        await controller.waitForIdle();
        await sleep(10);
        const c3 = controller.stats();

        expect(c3.feedbackReads).toBeGreaterThanOrEqual(2);
        expect(reads).toBe(c3.feedbackReads);
        expect(c3.feedbackAdaptiveIncreases).toBeGreaterThanOrEqual(2);
        expect(c3.feedbackEffectiveIntervalFrames).toBeGreaterThan(interval);
        expect(c3.lastUnresolvedPages).toBe(0);
        expect(c3.converged).toBe(true);
        controller.dispose();
    });
});
