/**
 * #1059 Phase F-B Phase 2b：GPU 虚拟地址/页表页池桥接单测。
 *
 * 覆盖：与 shared-gpu-page-pool 页槽映射（VA→物理页槽→四流布局）、安装/淘汰/重映射、
 * LRU 淘汰同步、reconcile 漂移修复、feedback ring 触达、ghost bypass 不产生映射、
 * generation/mappingEpoch/isStale、CPU 回退、页表/物理页上限降级、dispose 与导出 smoke。
 */
import { describe, expect, it } from 'vitest';
import {
    createSharedGpuPagePool,
    createSharedGpuPagePoolAdapter,
    type SharedGpuPageEvictEvent,
    type SharedGpuPageLayout,
    type SharedGpuPagePool,
    type SharedGpuPageUploadEvent,
} from '../src/GPU/shared-gpu-page-pool';
import { createVirtualMeshStreamingController } from '../src/streaming/streaming-controller';
import type { PageDag } from '../src/streaming/dag-residency';
import type { VgcStreamingAsset } from '../src/streaming/streaming-loader';
import {
    createVirtualMemoryPoolBridge,
    type VirtualMemoryPoolBridge,
} from '../src/GPU/virtual-memory-pool';
import {
    createVirtualMemoryPoolBridge as createVirtualMemoryPoolBridgeFromIndex,
    VM_GPU_LOOKUP_STATUS,
} from '../src/index';
import { VM_PAGE_SIZE } from '../src/streaming/virtual-memory';
import type { FeedbackApplyResult } from '../src/GPU/streaming-page-pool';
import { createFakeGpuComputeDevice, type FakeGpuBuffer as FakeComputeGpuBuffer } from './helpers/fakeGpuComputeDevice';

function createSmallPool(device?: { readonly limits: { maxStorageBufferBindingSize: number } }): SharedGpuPagePool
{
    return createSharedGpuPagePool({
        device: device as unknown as GPUDevice | undefined,
        memoryBudgetBytes: 64 * 1024,
        blockBytes: 4096,
        maxPageBytes: 16384,
        retainPayload: false,
        streamShares: { vertex: 0.5, indices: 0.5, payload: 0 },
    });
}

function installPage(
    pool: SharedGpuPagePool,
    ownerId: string,
    pageId: number,
    frame: number,
    options: { readonly pinned?: boolean; readonly vertexCount?: number; readonly indexWordCount?: number } = {},
)
{
    const vertexCount = options.vertexCount ?? 8;
    const indexWordCount = options.indexWordCount ?? 8;
    const payload = new Uint8Array(16);

    payload.fill((pageId + 1) & 0xff);

    return pool.installPage(ownerId, pageId, payload, {
        frame,
        vertexCount,
        indexWordCount,
        payloadBytes: 0,
        pinned: options.pinned,
    });
}

/** 模拟 StreamingSetup：把共享页池上传/淘汰事件接到虚拟页表桥。 */
function wirePoolHooks(pool: SharedGpuPagePool, bridge: VirtualMemoryPoolBridge, ownerId: string): { uploads: SharedGpuPageUploadEvent[]; evicts: SharedGpuPageEvictEvent[] } {
    const uploads: SharedGpuPageUploadEvent[] = [];
    const evicts: SharedGpuPageEvictEvent[] = [];

    pool.registerOwner(ownerId, {
        estimatePageExtent: () => ({ vertexCount: 8, indexWordCount: 8, payloadBytes: 0 }),
        onUpload: (event) =>
        {
            uploads.push(event);
            bridge.onPageInstalled({
                ownerId: event.ownerId,
                pageId: event.pageId,
                layout: event.layout,
                frame: event.frame,
                pinned: event.pageId < 1,
            });
        },
        onEvict: (event) =>
        {
            evicts.push(event);
            bridge.onPageEvicted({
                ownerId: event.ownerId,
                pageId: event.pageId,
                reason: event.reason,
                frame: event.frame,
            });
        },
    });

    return { uploads, evicts };
}

describe('@feng3d/virtual-mesh #1059 Phase F-B Phase 2b 虚拟地址/页表与共享 GPU 页池集成', () =>
{
    it('选项校验与无设备 CPU 回退：VA→物理页槽→布局映射、安装/淘汰、CPU 查表一致', () =>
    {
        const pool = createSmallPool();

        expect(() => createVirtualMemoryPoolBridge({ sharedPool: null as never })).toThrow('需要 sharedPool');
        expect(() => createVirtualMemoryPoolBridge({ sharedPool: pool, maxTables: 0 })).toThrow('maxTables');
        expect(() => createVirtualMemoryPoolBridge({ sharedPool: pool, maxPhysicalPages: 0 })).toThrow('maxPhysicalPages');
        expect(() => createVirtualMemoryPoolBridge({ sharedPool: pool, vaBase: 1 })).toThrow('vaBase');
        expect(() => createVirtualMemoryPoolBridge({ sharedPool: pool, vaBase: 2 ** 48 })).toThrow('vaBase');

        const bridge = createVirtualMemoryPoolBridge({ sharedPool: pool, maxTables: 8, maxPhysicalPages: 4 });

        expect(bridge.mode).toBe('cpu');
        expect(bridge.maxPhysicalPages).toBe(4);
        const initial = bridge.stats();

        expect(initial.enabled).toBe(true);
        expect(initial.mode).toBe('cpu');
        expect(initial.fallbackActive).toBe(true);
        expect(initial.fallbackReason).toBe('no-device');
        expect(initial.gpuPageTableBytes).toBe(0);
        expect(initial.pageTableCapacityBytes).toBe(8 * 4096);
        expect(initial.mappedPages).toBe(0);
        expect(initial.pageTableTables).toBe(1);
        expect(initial.mappingInstalls).toBe(0);
        expect(initial.poolResidentPages).toBe(0);
        // 非法参数
        expect(() => bridge.onPageInstalled({ ownerId: '', pageId: 0, layout: {} as SharedGpuPageLayout })).toThrow('ownerId');
        expect(() => bridge.onPageInstalled({ ownerId: 'o', pageId: -1, layout: {} as SharedGpuPageLayout })).toThrow('pageId');
        expect(() => bridge.onPageInstalled({ ownerId: 'o', pageId: 0, layout: null as never })).toThrow('缺少 layout');
        bridge.dispose();
        bridge.dispose();
        // 释放后桥接方法安全 no-op（页池 dispose 可能晚于桥接 dispose 触发 onEvict 回调）
        expect(bridge.onPageInstalled({ ownerId: 'o', pageId: 0, layout: {} as SharedGpuPageLayout })).toBeNull();
        expect(bridge.onPageEvicted({ ownerId: 'o', pageId: 0 })).toBe(false);
        expect(bridge.sync().writes).toBe(0);
        expect(bridge.lookup(0).status).toBe(VM_GPU_LOOKUP_STATUS.UNMAPPED);
        const disposedStats = bridge.stats();

        expect(disposedStats.disposed).toBe(true);
        pool.dispose();

        // 完整 CPU 回退流程：共享池安装 → 桥接 VA/物理页槽映射
        const pool2 = createSmallPool();
        const bridge2 = createVirtualMemoryPoolBridge({ sharedPool: pool2, maxTables: 8, maxPhysicalPages: 4 });
        const ownerId = 'asset#0';
        const hooks = wirePoolHooks(pool2, bridge2, ownerId);
        const installed = installPage(pool2, ownerId, 0, 0);

        expect(installed.ok).toBe(true);
        expect(installed.layout).toBeTruthy();
        expect(hooks.uploads.length).toBe(1);
        const layout = installed.layout!;
        const mapping = bridge2.getMapping(ownerId, 0);

        expect(mapping).toBeTruthy();
        expect(mapping!.va).toBe(0);
        expect(mapping!.physicalPage).toBe(0);
        expect(mapping!.mapped).toBe(true);
        expect(mapping!.pinned).toBe(true);
        expect(mapping!.pteGeneration).toBe(0);
        expect(mapping!.mappingEpoch).toBe(1);
        expect(mapping!.installs).toBe(1);
        expect(mapping!.evictions).toBe(0);
        expect(mapping!.layout).toEqual(layout);
        expect(bridge2.resolvePhysicalPage(0)?.key).toBe(`${ownerId}#0`);
        expect(bridge2.resolvePhysicalPage(99)).toBeNull();
        expect(bridge2.getMapping(ownerId, 99)).toBeNull();
        expect(bridge2.listMappings().length).toBe(1);
        // 逻辑物理页槽 ↔ 共享页池布局一致
        expect(bridge2.resolvePhysicalPage(0)?.layout?.vertexBlockStart).toBe(layout.vertexBlockStart);
        expect(bridge2.resolvePhysicalPage(0)?.layout?.indicesByteOffset).toBe(layout.indicesByteOffset);
        // 页表已同步到 CPU 镜像：VA 有效、相邻页未映射、标志位 pinned
        const hit = bridge2.lookup(0);

        expect(hit.status).toBe(VM_GPU_LOOKUP_STATUS.VALID);
        expect(hit.physicalPage).toBe(0);
        expect(hit.pinned).toBe(true);
        expect(hit.generation).toBe(0);
        expect(bridge2.lookup(VM_PAGE_SIZE).status).toBe(VM_GPU_LOOKUP_STATUS.UNMAPPED);
        const stats = bridge2.stats();

        expect(stats.mappedPages).toBe(1);
        expect(stats.allocatedVAs).toBe(1);
        expect(stats.mappingInstalls).toBe(1);
        expect(stats.physicalPagesAllocated).toBe(1);
        expect(stats.physicalPagesInUse).toBe(1);
        expect(stats.physicalPagesPeak).toBe(1);
        expect(stats.pageTableSyncs).toBe(1);
        expect(stats.pageTableWrites).toBe(4);
        expect(stats.pageTableBytesWritten).toBe(4 * 4096);
        expect(stats.pageTableTables).toBe(4);
        expect(stats.pageTableUsedBytes).toBe(4 * 4096);
        expect(stats.pageTableMaxTables).toBe(8);
        expect(stats.poolResidentPages).toBe(1);
        expect(stats.errors).toBe(0);
        const cpu = bridge2.verifyCpuLookup();

        expect(cpu.mismatches).toBe(0);
        expect(cpu.valid).toBeGreaterThan(0);
        expect(cpu.unmapped).toBeGreaterThan(0);
        // 淘汰：共享页池移除 → 桥接清 PTE、回收物理页槽、mappingEpoch 递增
        expect(pool2.evictPage(ownerId, 0, 'manual', 3)).toBe(true);
        expect(hooks.evicts.length).toBe(1);
        const evictedMapping = bridge2.getMapping(ownerId, 0)!;

        expect(evictedMapping.mapped).toBe(false);
        expect(evictedMapping.evictions).toBe(1);
        expect(evictedMapping.mappingEpoch).toBe(2);
        expect(evictedMapping.layout).toBeNull();
        expect(bridge2.resolvePhysicalPage(0)).toBeNull();
        expect(bridge2.lookup(0).status).toBe(VM_GPU_LOOKUP_STATUS.UNMAPPED);
        expect(bridge2.onPageEvicted({ ownerId, pageId: 0 })).toBe(false);
        const statsAfterEvict = bridge2.stats();

        expect(statsAfterEvict.mappedPages).toBe(0);
        expect(statsAfterEvict.mappingUnmaps).toBe(1);
        expect(statsAfterEvict.physicalPagesFree).toBe(1);
        expect(statsAfterEvict.physicalPagesInUse).toBe(0);
        expect(bridge2.verifyCpuLookup().mismatches).toBe(0);
        bridge2.dispose();
        pool2.dispose();
    });

    it('LRU 淘汰同步：共享页池预算压力下安装/淘汰事件驱动页表增量更新，映射集合始终等于驻留集合', () =>
    {
        const pool = createSmallPool();
        const bridge = createVirtualMemoryPoolBridge({ sharedPool: pool, maxTables: 16, maxPhysicalPages: 16 });
        const ownerId = 'asset#lru';

        wirePoolHooks(pool, bridge, ownerId);
        let lastLayouts = new Map<number, SharedGpuPageLayout>();

        for (let pageId = 0; pageId < 7; pageId++)
        {
            const r = installPage(pool, ownerId, pageId, pageId, { pinned: pageId < 1 });

            expect(r.ok).toBe(true);
            expect(bridge.getMapping(ownerId, pageId)?.mapped).toBe(true);
            lastLayouts.set(pageId, r.layout!);
        }
        const poolStats = pool.stats();
        const vmStats = bridge.stats();
        const residentPages = pool.residentPagesOf(ownerId);

        // 64 KiB 预算按 4 KB 块：顶点流 6 块（1 哑页 → 5 可用）；7 页安装必然触发 LRU 淘汰
        expect(poolStats.evictions).toBeGreaterThanOrEqual(1);
        expect(poolStats.residentPages).toBeLessThan(7);
        expect(vmStats.mappedPages).toBe(poolStats.residentPages);
        expect(vmStats.mappedPages).toBe(residentPages.length);
        expect(vmStats.mappingInstalls).toBe(7);
        expect(vmStats.mappingUnmaps).toBe(poolStats.evictions);
        expect(vmStats.physicalPagesAllocated).toBeLessThanOrEqual(7);
        expect(vmStats.physicalPagesReused).toBeGreaterThanOrEqual(1);
        expect(vmStats.physicalPagesPeak).toBe(poolStats.residentPages);
        expect(vmStats.pageTableSyncs).toBe(7 + poolStats.evictions);
        expect(vmStats.errors).toBe(0);
        // 淘汰页映射已解映射（PTE 清零），驻留页映射/布局与共享池一致
        for (let pageId = 0; pageId < 7; pageId++)
        {
            const mapping = bridge.getMapping(ownerId, pageId)!;
            const isResident = pool.isResident(ownerId, pageId);

            expect(mapping.mapped).toBe(isResident);
            if (isResident)
            {
                expect(mapping.layout).toEqual(pool.getLayout(ownerId, pageId));
                expect(mapping.layout).toEqual(lastLayouts.get(pageId));
                expect(bridge.lookup(mapping.va).valid).toBe(true);
                expect(bridge.lookup(mapping.va).physicalPage).toBe(mapping.physicalPage);
                expect(bridge.resolvePhysicalPage(mapping.physicalPage)?.pageId).toBe(pageId);
            }
            else
            {
                expect(bridge.lookup(mapping.va).status).toBe(VM_GPU_LOOKUP_STATUS.UNMAPPED);
            }
        }
        // 以共享页池为权威对账：无漂移
        const rec = bridge.reconcile();

        expect(rec.added).toBe(0);
        expect(rec.removed).toBe(0);
        expect(rec.mismatches).toBe(0);
        expect(rec.bridgeMapped).toBe(rec.poolResident);
        expect(bridge.verifyCpuLookup().mismatches).toBe(0);
        bridge.dispose();
        pool.dispose();
    });

    it('reconcile 漂移修复：漏挂载/漏淘汰/布局不一致以共享页池 resident 集合为准', () =>
    {
        const pool = createSmallPool();
        const bridge = createVirtualMemoryPoolBridge({ sharedPool: pool, maxTables: 16, maxPhysicalPages: 8 });
        const ownerId = 'asset#drift';

        pool.registerOwner(ownerId, { estimatePageExtent: () => ({ vertexCount: 8, indexWordCount: 8, payloadBytes: 0 }) });
        const r0 = installPage(pool, ownerId, 0, 0);

        expect(r0.ok).toBe(true);
        // 未接桥接钩子：共享池驻留 1 页但桥接 0 映射
        expect(bridge.stats().mappedPages).toBe(0);
        const add1 = bridge.reconcile();

        expect(add1.added).toBe(1);
        expect(add1.removed).toBe(0);
        expect(add1.mismatches).toBe(0);
        expect(add1.poolResident).toBe(1);
        expect(add1.bridgeMapped).toBe(1);
        const mapping0 = bridge.getMapping(ownerId, 0)!;

        expect(mapping0.mapped).toBe(true);
        expect(mapping0.layout).toEqual(r0.layout);
        expect(bridge.lookup(mapping0.va).valid).toBe(true);
        // 无变化 reconcile 幂等
        const add2 = bridge.reconcile();

        expect(add2.added).toBe(0);
        expect(add2.removed).toBe(0);
        expect(bridge.stats().mappedPages).toBe(1);
        // 布局漂移：桥接记录被改写成不一致布局，reconcile 以共享页池布局修复
        const staleLayout: SharedGpuPageLayout = { ...r0.layout!, vertexBlockStart: 999, vertexBlockCount: 7 };
        const remapped = bridge.remapPage({ ownerId, pageId: 0, layout: staleLayout, frame: 1 });

        expect(remapped).not.toBeNull();
        expect(remapped!.layout).toEqual(staleLayout);
        const drift = bridge.reconcile();

        expect(drift.mismatches).toBe(1);
        expect(bridge.getMapping(ownerId, 0)!.layout).toEqual(r0.layout);
        // 共享池直接淘汰但桥接未收到回调：reconcile 清理解映射
        expect(pool.evictPage(ownerId, 0, 'manual', 2)).toBe(true);
        expect(bridge.getMapping(ownerId, 0)!.mapped).toBe(true);
        const removed = bridge.reconcile();

        expect(removed.removed).toBe(1);
        expect(removed.added).toBe(0);
        expect(removed.poolResident).toBe(0);
        expect(removed.bridgeMapped).toBe(0);
        expect(bridge.getMapping(ownerId, 0)!.mapped).toBe(false);
        expect(bridge.lookup(bridge.getMapping(ownerId, 0)!.va).status).toBe(VM_GPU_LOOKUP_STATUS.UNMAPPED);
        // 重新安装共享池页并 reconcile：复用同一 VA、mappingEpoch 递增、物理页槽复用
        const r1 = installPage(pool, ownerId, 0, 3);

        expect(r1.ok).toBe(true);
        const addedAgain = bridge.reconcile();

        expect(addedAgain.added).toBe(1);
        const mapping1 = bridge.getMapping(ownerId, 0)!;

        expect(mapping1.va).toBe(mapping0.va);
        expect(mapping1.mapped).toBe(true);
        expect(mapping1.mappingEpoch).toBeGreaterThan(mapping0.mappingEpoch);
        expect(mapping1.physicalPage).toBe(mapping0.physicalPage);
        const stats = bridge.stats();

        expect(stats.reconcileCalls).toBe(5);
        expect(stats.reconcileAdded).toBe(2);
        expect(stats.reconcileRemoved).toBe(1);
        expect(stats.reconcileMismatches).toBe(1);
        expect(bridge.verifyCpuLookup().mismatches).toBe(0);
        bridge.dispose();
        pool.dispose();
    });

    it('feedback ring 触达与 ghost bypass 集成：刷新 LRU 帧、统计命中/缺页、旁路页不产生映射', () =>
    {
        const pool = createSmallPool();
        const bridge = createVirtualMemoryPoolBridge({ sharedPool: pool, maxTables: 16, maxPhysicalPages: 8 });
        const ownerId = 'asset#fb';
        const hooks = wirePoolHooks(pool, bridge, ownerId);

        installPage(pool, ownerId, 0, 0, { pinned: true });
        installPage(pool, ownerId, 1, 0);
        expect(hooks.uploads.length).toBe(2);
        const applied: FeedbackApplyResult = {
            frame: 5,
            touched: [0, 1, 2],
            hits: 2,
            misses: 1,
            missingPages: [2],
            touchedResident: [0, 1],
        };

        bridge.onFeedback(ownerId, applied);
        bridge.onFeedback(ownerId, { ...applied, frame: 8, touched: [2], hits: 0, misses: 1, missingPages: [2], touchedResident: [] });
        // 驻留集合中的页 2 没有映射 → 统计 residentUnmapped 递增（不是 bridge 自己映射出来的）
        bridge.onFeedback(ownerId, { ...applied, frame: 9, touched: [2], hits: 1, misses: 0, missingPages: [], touchedResident: [2] });
        let stats = bridge.stats();

        expect(stats.feedbackEvents).toBe(3);
        expect(stats.feedbackTouches).toBe(3 + 1 + 1);
        expect(stats.feedbackHits).toBe(2 + 0 + 1);
        expect(stats.feedbackMisses).toBe(1 + 1 + 0);
        expect(stats.feedbackResidentMatched).toBe(2);
        expect(stats.feedbackResidentUnmapped).toBe(1);
        expect(stats.ghostBypassEvents).toBe(0);
        expect(bridge.getMapping(ownerId, 0)!.lastTouchFrame).toBe(5);
        expect(bridge.getMapping(ownerId, 1)!.lastTouchFrame).toBe(5);
        // ghost bypass：页 3 是缺失祖先被旁路，不产生 VA/页表映射
        bridge.onGhostBypass(ownerId, {
            selectedPages: [4],
            ghostAncestors: [3],
            bypassedPages: [4],
            bypassedEdges: 1,
            maxGhostDepth: 1,
        }, 10);
        stats = bridge.stats();

        expect(stats.ghostBypassEvents).toBe(1);
        expect(stats.ghostAncestorsSkipped).toBe(1);
        expect(stats.ghostBypassedPages).toBe(1);
        expect(stats.ghostAncestorsMapped).toBe(0);
        expect(bridge.getMapping(ownerId, 3)).toBeNull();
        expect(bridge.getMapping(ownerId, 4)).toBeNull();
        // 若 ghost 祖先恰好已映射（异常输入），统计 ghostAncestorsMapped 以暴露不一致
        bridge.onGhostBypass(ownerId, {
            selectedPages: [4],
            ghostAncestors: [0],
            bypassedPages: [4],
            bypassedEdges: 1,
            maxGhostDepth: 1,
        }, 11);
        expect(bridge.stats().ghostAncestorsMapped).toBe(1);
        bridge.dispose();
        pool.dispose();
    });

    it('generation/mappingEpoch/isStale 与 remap：PTE generation++、旧缓存判 stale、未映射 remap 拒绝', () =>
    {
        const pool = createSmallPool();
        const bridge = createVirtualMemoryPoolBridge({ sharedPool: pool, maxTables: 16, maxPhysicalPages: 8 });
        const ownerId = 'asset#gen';
        const hooks = wirePoolHooks(pool, bridge, ownerId);

        installPage(pool, ownerId, 0, 0);
        expect(hooks.uploads.length).toBe(1);
        const m0 = bridge.getMapping(ownerId, 0)!;
        const cached0 = { physicalPage: m0.physicalPage, mappingEpoch: m0.mappingEpoch, generation: m0.pteGeneration };

        expect(bridge.isStale(ownerId, 0, cached0)).toEqual({ stale: false, reason: null });
        // 映射状态下 remap：PTE generation++（Phase 1 remapPage 语义），mappingEpoch++，同步只写叶表页
        const remapped = bridge.remapPage({ ownerId, pageId: 0, layout: m0.layout!, frame: 4, pinned: true });

        expect(remapped).not.toBeNull();
        expect(remapped!.pteGeneration).toBe(1);
        expect(remapped!.mappingEpoch).toBe(m0.mappingEpoch + 1);
        expect(remapped!.mappingRemaps).toBe(1);
        expect(remapped!.pinned).toBe(true);
        expect(remapped!.lastTouchFrame).toBe(4);
        const hit = bridge.lookup(m0.va);

        expect(hit.status).toBe(VM_GPU_LOOKUP_STATUS.VALID);
        expect(hit.physicalPage).toBe(m0.physicalPage);
        expect(hit.generation).toBe(1);
        expect(hit.pinned).toBe(true);
        const stats = bridge.stats();

        expect(stats.mappingRemaps).toBe(1);
        expect(stats.generationIncrements).toBe(1);
        // 旧缓存 generation/epoch 均失配
        expect(bridge.isStale(ownerId, 0, cached0)).toEqual({ stale: true, reason: 'mapping-epoch' });
        const cachedGen = { physicalPage: m0.physicalPage, mappingEpoch: remapped!.mappingEpoch, generation: 0 };

        expect(bridge.isStale(ownerId, 0, cachedGen)).toEqual({ stale: true, reason: 'generation' });
        const cachedPhys = { physicalPage: m0.physicalPage + 1, mappingEpoch: remapped!.mappingEpoch, generation: 1 };

        expect(bridge.isStale(ownerId, 0, cachedPhys)).toEqual({ stale: true, reason: 'physical-page' });
        expect(stats.staleLookupDetections).toBe(0);
        // 淘汰后未映射判定 stale
        pool.evictPage(ownerId, 0, 'manual', 5);
        expect(bridge.isStale(ownerId, 0, { physicalPage: m0.physicalPage, mappingEpoch: remapped!.mappingEpoch, generation: 1 }))
            .toEqual({ stale: true, reason: 'unmapped' });
        expect(bridge.stats().staleLookupDetections).toBe(4);
        // 未映射页 remap 拒绝
        expect(bridge.remapPage({ ownerId, pageId: 0, layout: m0.layout!, frame: 6 })).toBeNull();
        expect(bridge.stats().mappingRejects).toBe(1);
        // 重新安装后：新 mappingEpoch、pteGeneration 重置 0、物理页槽复用
        installPage(pool, ownerId, 0, 7);
        const m1 = bridge.getMapping(ownerId, 0)!;

        expect(m1.mapped).toBe(true);
        expect(m1.mappingEpoch).toBeGreaterThan(remapped!.mappingEpoch);
        expect(m1.pteGeneration).toBe(0);
        expect(bridge.lookup(m1.va).generation).toBe(0);
        expect(bridge.isStale(ownerId, 0, cached0)).toEqual({ stale: true, reason: 'mapping-epoch' });
        bridge.dispose();
        pool.dispose();
    });

    it('autoUpload=false 手动 sync、无 GPU 时 verifyGpuLookup 显式回退、页表上限降级', async () =>
    {
        const pool = createSmallPool();
        const bridge = createVirtualMemoryPoolBridge({ sharedPool: pool, maxTables: 16, maxPhysicalPages: 8, autoUpload: false });
        const ownerId = 'asset#manual';

        wirePoolHooks(pool, bridge, ownerId);
        installPage(pool, ownerId, 0, 0);
        const m = bridge.getMapping(ownerId, 0)!;

        // 未手动 sync：镜像仍全 0 → lookup unmapped 直到 sync
        expect(bridge.stats().pageTableSyncs).toBe(0);
        expect(bridge.lookup(m.va).status).toBe(VM_GPU_LOOKUP_STATUS.UNMAPPED);
        expect(bridge.sync().tables).toBe(4);
        expect(bridge.lookup(m.va).status).toBe(VM_GPU_LOOKUP_STATUS.VALID);
        const verifyNoGpu = await bridge.verifyGpuLookup();

        expect(verifyNoGpu.ok).toBe(false);
        expect(verifyNoGpu.reason).toBe('no-gpu-device');
        expect(verifyNoGpu.mode).toBe('cpu');
        bridge.dispose();
        pool.dispose();

        // 页表上限降级：maxTables=2 无法容纳 root+L1+L2+L3（4 表）→ 不抛错、记录 fallback 且无部分映射
        const pool2 = createSmallPool();

        pool2.registerOwner('o', { estimatePageExtent: () => ({ vertexCount: 8, indexWordCount: 8, payloadBytes: 0 }) });
        const bridge2 = createVirtualMemoryPoolBridge({ sharedPool: pool2, maxTables: 2, maxPhysicalPages: 8 });
        const r = installPage(pool2, 'o', 0, 0);

        expect(r.ok).toBe(true); // 共享页池渲染路径不受影响
        const rejected = bridge2.onPageInstalled({ ownerId: 'o', pageId: 0, layout: r.layout!, frame: 0 });

        expect(rejected).toBeNull();
        const s2 = bridge2.stats();

        expect(s2.fallbackActive).toBe(true);
        expect(s2.fallbackReason).toBe('page-table-limit');
        expect(s2.errors).toBe(1);
        expect(s2.mappingRejects).toBe(1);
        expect(s2.mappedPages).toBe(0);
        expect(s2.physicalPagesFree).toBe(1); // 失败的物理页槽已回收到 free 列表供下次复用
        expect(s2.physicalPagesInUse).toBe(0);
        expect(bridge2.lookup(0).status).toBe(VM_GPU_LOOKUP_STATUS.UNMAPPED);
        // reconcile 同样优雅降级
        const rec = bridge2.reconcile();

        expect(rec.added).toBe(0);
        expect(rec.mismatches).toBe(1);
        expect(bridge2.stats().errors).toBe(2);
        bridge2.dispose();
        pool2.dispose();
    });

    it('物理页槽上限/VA 上限降级与真实设备（fake GPUDevice）GPU 缓冲生命周期', async () =>
    {
        const pool = createSmallPool();
        const bridge = createVirtualMemoryPoolBridge({ sharedPool: pool, maxTables: 16, maxPhysicalPages: 1 });
        const ownerId = 'asset#limit';

        wirePoolHooks(pool, bridge, ownerId);
        const r0 = installPage(pool, ownerId, 0, 0);

        expect(r0.ok).toBe(true);
        expect(bridge.getMapping(ownerId, 0)?.mapped).toBe(true);
        const r1 = installPage(pool, ownerId, 1, 1);

        expect(r1.ok).toBe(true);
        const m1 = bridge.getMapping(ownerId, 1);

        expect(m1).toBeNull();
        const s1 = bridge.stats();

        expect(s1.fallbackActive).toBe(true);
        expect(s1.fallbackReason).toBe('physical-page-limit');
        expect(s1.errors).toBe(1);
        expect(s1.mappingRejects).toBe(1);
        expect(s1.mappedPages).toBe(1);
        expect(s1.physicalPagesPeak).toBe(1);
        expect(bridge.lookup(bridge.getMapping(ownerId, 0)!.va).valid).toBe(true);
        expect(bridge.verifyCpuLookup().mismatches).toBe(0);
        bridge.dispose();
        pool.dispose();

        // VA 空间耗尽（vaBase 贴近 48-bit 上限）：优雅降级
        const poolVa = createSmallPool();
        const bridgeVa = createVirtualMemoryPoolBridge({
            sharedPool: poolVa,
            maxTables: 16,
            vaBase: 2 ** 48 - VM_PAGE_SIZE,
        });

        wirePoolHooks(poolVa, bridgeVa, 'o');
        const rv = installPage(poolVa, 'o', 0, 0);

        expect(rv.ok).toBe(true);
        expect(bridgeVa.getMapping('o', 0)?.mapped).toBe(true);
        // 第二个 VA 将越过 48-bit 上限（vaNext = 2^48），优雅降级
        installPage(poolVa, 'o', 1, 1);
        const sv = bridgeVa.stats();

        expect(sv.fallbackActive).toBe(true);
        expect(sv.fallbackReason).toBe('va-space-exhausted');
        expect(sv.errors).toBe(1);
        expect(sv.mappingRejects).toBe(1);
        expect(bridgeVa.getMapping('o', 1)).toBeNull();
        bridgeVa.dispose();
        poolVa.dispose();

        // 真实设备（fake GPUDevice）：页表占用独立 storage buffer、写路径走 queue.writeBuffer、dispose 销毁
        const device = createFakeGpuComputeDevice();
        const poolGpu = createSmallPool(device as never);
        const bridgeGpu = createVirtualMemoryPoolBridge({
            sharedPool: poolGpu,
            device: device as unknown as GPUDevice,
            maxTables: 8,
            maxPhysicalPages: 4,
        });

        expect(bridgeGpu.mode).toBe('gpu');
        expect(bridgeGpu.pageTable.buffer).toBeTruthy();
        expect(bridgeGpu.stats().gpuPageTableBytes).toBe(8 * 4096);
        expect(bridgeGpu.stats().fallbackActive).toBe(false);
        expect(bridgeGpu.stats().fallbackReason).toBeNull();
        // 共享页池 3 条统一缓冲（retainPayload=false、payload 份额 0）+ 页表 1 条 = 4 条
        expect(device.buffers.length).toBe(4);
        const ownerGpu = 'asset#gpu';

        wirePoolHooks(poolGpu, bridgeGpu, ownerGpu);
        const rg = installPage(poolGpu, ownerGpu, 0, 0);

        expect(rg.ok).toBe(true);
        expect(bridgeGpu.getMapping(ownerGpu, 0)?.mapped).toBe(true);
        expect(bridgeGpu.stats().pageTableWrites).toBeGreaterThanOrEqual(4);
        expect(bridgeGpu.verifyCpuLookup().mismatches).toBe(0);
        // GPU 查表路径：fake compute 模拟 shader 执行；宿主打包/回读/对比/计时全链路
        const verify = await bridgeGpu.verifyGpuLookup({ benchQueries: 64, repeats: 2 });

        expect(verify.ok).toBe(true);
        expect(verify.mode).toBe('gpu');
        expect(verify.compilationErrors).toEqual([]);
        expect(verify.gpuMirror?.ok).toBe(true);
        expect(verify.gpuMirror?.comparedBytes).toBe(8 * 4096);
        expect(verify.gpuMirror?.mismatches).toBe(0);
        expect(verify.gpuMirror?.firstMismatchOffset).toBe(-1);
        expect(verify.lookup?.queries).toBeGreaterThan(0);
        expect(verify.lookup?.validCount).toBeGreaterThan(0);
        expect(verify.lookup?.unmappedCount).toBeGreaterThan(0);
        expect(verify.lookup?.outOfBoundsCount).toBe(0);
        expect(verify.lookup?.mismatches).toBe(0);
        expect(verify.generation?.checked).toBeGreaterThan(0);
        expect(verify.generation?.mismatches).toBe(0);
        expect(verify.benchmark?.queries).toBe(64);
        expect(verify.benchmark?.repeats).toBe(2);
        expect(verify.benchmark?.gpuComputeMs).toBeGreaterThanOrEqual(0);
        expect(verify.benchmark?.cpuTranslateMs).toBeGreaterThanOrEqual(0);
        expect(Number.isFinite(verify.benchmark?.gpuNsPerQuery)).toBe(true);
        expect(Number.isFinite(verify.benchmark?.cpuNsPerQuery)).toBe(true);
        expect(device.computeDispatches).toBeGreaterThan(0);
        // 篡改 GPU 页表缓冲字节：镜像对比与查表校验应检出不一致（不误报 ok）
        const gpuTableBuffer = bridgeGpu.pageTable.buffer as unknown as FakeComputeGpuBuffer;

        gpuTableBuffer.mapped[0] ^= 0xff;
        const tampered = await bridgeGpu.verifyGpuLookup({ benchQueries: 16, repeats: 1 });

        expect(tampered.ok).toBe(false);
        expect(tampered.gpuMirror?.ok).toBe(false);
        expect(tampered.gpuMirror?.mismatches).toBeGreaterThan(0);
        expect(tampered.gpuMirror?.firstMismatchOffset).toBeGreaterThanOrEqual(0);
        expect(tampered.lookup?.mismatches).toBeGreaterThan(0);
        bridgeGpu.dispose();
        expect(bridgeGpu.stats().disposed).toBe(true);
        poolGpu.dispose();
        expect(device.buffers.every((b) => b.destroyed)).toBe(true);
    });

    it('控制器反馈/ghost 钩子接线：feedback ring 触达与 ghost-ancestor 旁路回调驱动桥接统计', async () =>
    {
        const pool = createSmallPool();
        const bridge = createVirtualMemoryPoolBridge({ sharedPool: pool, maxTables: 16, maxPhysicalPages: 8 });
        const ownerId = 'asset#hook';
        const hooks = {
            estimatePageExtent: () => ({ vertexCount: 8, indexWordCount: 8, payloadBytes: 0 }),
            onUpload: (event: SharedGpuPageUploadEvent) =>
            {
                bridge.onPageInstalled({ ownerId: event.ownerId, pageId: event.pageId, layout: event.layout, frame: event.frame });
            },
            onEvict: (event: SharedGpuPageEvictEvent) =>
            {
                bridge.onPageEvicted({ ownerId: event.ownerId, pageId: event.pageId, reason: event.reason, frame: event.frame });
            },
        };

        pool.registerOwner(ownerId, hooks);
        const adapter = createSharedGpuPagePoolAdapter(pool, { ownerId, ...hooks });
        const installed = adapter.installPage(2, new Uint8Array(16), { frame: 0, lodLevel: 1, clusterStart: 0, clusterCount: 1 });

        expect(installed.ok).toBe(true);
        expect(bridge.getMapping(ownerId, 2)?.mapped).toBe(true);
        const pageEntries = Array.from({ length: 4 }, (_, i) => ({ lodLevel: i === 3 ? 2 : (i === 0 ? 0 : 1), clusterStart: 0, clusterCount: 1 }));

        // 最小资产/页 DAG：页 2 的父页 1 缺失（非根、不驻留）→ ghost-ancestor 旁路命中
        const dag: PageDag = {
            totalPages: 4,
            rootPageCount: 1,
            rootPages: [0],
            pageLod: new Uint16Array([0, 1, 1, 2]),
            pageClusterStart: new Uint32Array([0, 0, 0, 0]),
            pageClusterCount: new Uint32Array([1, 1, 1, 1]),
            parentPages: [[], [0], [1], [2]],
            childPages: [[1], [2], [3], []],
            groupCount: 0,
            groupPage: new Int32Array(0),
            groupLod: new Uint8Array(0),
            groupParentGroups: [],
            groupChildGroups: [],
            pageEdgeCount: 3,
        };
        const asset = {
            url: 'virtual:asset',
            vgc: {
                header: { totalPages: 4, rootPageCount: 1, pagesPerSlice: 1 },
                pageEntries,
                pidToPhysRank: new Uint32Array([0, 1, 2, 3]),
            },
            dag,
            pageCache: new Map(),
            fetchDecodePages: async () => { throw new Error('不应触发页取回（需求页已驻留）'); },
            dispose: () => { /* 测试替身 */ },
        } as unknown as VgcStreamingAsset;
        const controller = createVirtualMeshStreamingController({
            asset,
            pool: adapter,
            feedbackMode: 'gpu',
            ghostAncestorBypass: true,
            // ring 槽位编码 pageId+1：页 2 → 3
            readFeedbackRing: async () => new Uint32Array([3]),
            feedbackIntervalFrames: 1,
            disposeAssetOnDispose: false,
            onFeedbackApplied: (applied, frame) => bridge.onFeedback(ownerId, applied, frame),
            onGhostBypass: (bypass, frame) => bridge.onGhostBypass(ownerId, bypass, frame),
        });

        await controller.pumpOnce({ forceFeedback: true });
        const stats = bridge.stats();

        expect(stats.feedbackEvents).toBe(1);
        expect(stats.feedbackTouches).toBe(1);
        expect(stats.feedbackHits).toBe(1);
        expect(stats.feedbackMisses).toBe(0);
        expect(stats.feedbackResidentMatched).toBe(1);
        expect(stats.feedbackResidentUnmapped).toBe(0);
        expect(stats.ghostBypassEvents).toBe(1);
        expect(stats.ghostAncestorsSkipped).toBe(1);
        expect(stats.ghostBypassedPages).toBe(1);
        expect(stats.ghostAncestorsMapped).toBe(0);
        expect(bridge.getMapping(ownerId, 2)!.lastTouchFrame).toBeGreaterThanOrEqual(0);
        expect(bridge.verifyCpuLookup().mismatches).toBe(0);
        controller.dispose();
        adapter.dispose();
        bridge.dispose();
        pool.dispose();
    });

    it('src/index.ts 导出 smoke：createVirtualMemoryPoolBridge 可导入并完成最小映射', () =>
    {
        const pool = createSmallPool();

        pool.registerOwner('s', { estimatePageExtent: () => ({ vertexCount: 8, indexWordCount: 8, payloadBytes: 0 }) });
        const bridge = createVirtualMemoryPoolBridgeFromIndex({ sharedPool: pool, maxTables: 8 });
        const r = installPage(pool, 's', 0, 0);

        expect(r.ok).toBe(true);
        const info = bridge.onPageInstalled({ ownerId: 's', pageId: 0, layout: r.layout!, frame: 0 });

        expect(info?.mapped).toBe(true);
        expect(bridge.stats().mappedPages).toBe(1);
        bridge.dispose();
        pool.dispose();
    });
});
