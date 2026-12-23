/**
 * #1059 Phase F-B Phase 2b：GPU 虚拟地址 / 多级页表与共享 GPU 4 KB 页池的桥接（opt-in，默认不启用）。
 *
 * 目标：把 `shared-gpu-page-pool.ts` 中实际驻留的逻辑页（`ownerId#pageId`）映射到 48-bit 虚拟地址空间
 * 与 GPU 页表存储缓冲，并与页槽/LRU 淘汰/ghost bypass/feedback ring/generation 同步：
 * - **页槽映射**：每个驻留逻辑页分配一个 4 KB 物理页槽号（`physicalPage` ∈ `[0, maxPhysicalPages)`），
 *   `resolvePhysicalPage(physicalPage)` 返回该逻辑页在共享页池里的 `SharedGpuPageLayout`（四流块偏移），
 *   页表本身不拥有/不复制共享页池的显存块；
 * - **安装/重装**：`onPageInstalled` 分配 VA（稳定逻辑地址）与物理页槽并 `mapPage`，`sync()` 只上传变化的
 *   页表页到 GPU storage buffer；同 VA 重新安装复用 VA，淘汰时 `unmapPage` 清 PTE（防 stale）；
 * - **LRU 淘汰**：`onPageEvicted` 清 PTE、回收物理页槽、递增 `mappingEpoch`；`reconcile()` 以共享页池
 *   `residentPagesOf` 为权威源修复漂移（漏挂载/漏淘汰/布局不一致）；
 * - **generation / stale 检测**：映射内 `remapPage` 使 PTE generation++（24-bit 回绕，Phase 1 语义），
 *   每次安装/淘汰/重映射递增 `mappingEpoch`；`isStale()` 按（物理页槽、mappingEpoch、PTE generation）
 *   判定缓存结果是否过期；
 * - **feedback ring**：`onFeedback` 接收控制器应用后的反馈结果（touched/hits/misses/touchedResident），
 *   刷新驻留映射的 LRU 时间戳并统计“驻留但页表未映射”的不一致；
 * - **ghost bypass**：`onGhostBypass` 记录被旁路的 ghost 祖先/页，确认 ghost 页不产生有效映射；
 * - **不支持回退**：无 GPU device 时页表回退 CPU 镜像（`mode='cpu'`）仍可完成映射/反馈/统计；
 *   页表页上限/物理页槽上限溢出时记录错误并降级（不抛错打断渲染路径），`fallbackActive=true`。
 *
 * 本桥接为显式 opt-in：调用方不传入/不创建它时，现有共享 GPU 页池默认流式路径完全不变。
 * 遵循 AGENTS §3：工厂函数闭包（不用 class / this / `_` 前缀字段）；接口字段一律 readonly。
 */
import type { WebGPU } from '@feng3d/webgpu';
import type { SharedGpuPageEvictReason, SharedGpuPageLayout, SharedGpuPagePool } from './shared-gpu-page-pool';
import type { FeedbackApplyResult } from './streaming-page-pool';
import type { GhostAncestorBypassResult } from '../streaming/dag-residency';
import { VM_PAGE_SIZE } from '../streaming/virtual-memory';
import {
    createGpuPageTable,
    decodeGpuPageTableLookup,
    VM_GPU_DEFAULT_MAX_TABLES,
    VM_GPU_LOOKUP_STATUS,
    type GpuPageTable,
    type GpuPageTableLookupResult,
    type GpuPageTableStats,
    type GpuPageTableSyncResult,
} from './virtual-page-table';
import { runGpuPageTableLookup } from './virtual-page-table-lookup';

/** 页表桥接选项（显式 opt-in；`sharedPool` 必填）。 */
export interface VirtualMemoryPoolBridgeOptions
{
    readonly sharedPool: SharedGpuPagePool;
    /** 真实 GPU device（缺省取 `sharedPool.device`；无 device 回退 CPU 镜像）。 */
    readonly device?: GPUDevice;
    /** 回读辅助（可选；缺省时 GPU 验收使用原生 mapAsync 回读）。 */
    readonly webgpu?: WebGPU;
    /** GPU 页表页上限（默认 64 表 = 256 KiB 元数据）。 */
    readonly maxTables?: number;
    /** 逻辑物理页槽上限（默认 4096 槽 = 16 MiB 4 KB 页槽口径；仅逻辑槽号，不额外分配显存）。 */
    readonly maxPhysicalPages?: number;
    /** 虚拟地址分配起点（4 KB 对齐，默认 0）。 */
    readonly vaBase?: number;
    /** 每次安装/淘汰/重映射后是否自动 sync 上传（默认 true；false 时由调用方手动 sync）。 */
    readonly autoUpload?: boolean;
}

/** 页安装/重映射事件（与共享 GPU 页池 onUpload/onEvict 事件字段对齐）。 */
export interface VirtualMemoryPageInstallEvent
{
    readonly ownerId: string;
    readonly pageId: number;
    readonly layout: SharedGpuPageLayout;
    readonly frame?: number;
    readonly pinned?: boolean;
}

/** 页淘汰事件。 */
export interface VirtualMemoryPageEvictEvent
{
    readonly ownerId: string;
    readonly pageId: number;
    readonly reason?: SharedGpuPageEvictReason;
    readonly frame?: number;
}

/** 单条 VA→物理页槽映射快照（只读）。 */
export interface VirtualMemoryMappingInfo
{
    readonly ownerId: string;
    readonly pageId: number;
    readonly key: string;
    readonly va: number;
    readonly physicalPage: number;
    readonly mapped: boolean;
    readonly pinned: boolean;
    readonly installs: number;
    readonly evictions: number;
    readonly mappingEpoch: number;
    readonly mappingRemaps: number;
    readonly pteGeneration: number;
    readonly lastTouchFrame: number;
    readonly layout: SharedGpuPageLayout | null;
}

/** 映射过期判定结果。 */
export interface VirtualMemoryStaleCheck
{
    readonly stale: boolean;
    readonly reason: 'unmapped' | 'physical-page' | 'mapping-epoch' | 'generation' | null;
}

/** 页池桥接统计（只读；含页表缓冲与共享页池口径）。 */
export interface VirtualMemoryPoolStats
{
    readonly enabled: boolean;
    readonly mode: 'gpu' | 'cpu';
    readonly fallbackActive: boolean;
    readonly fallbackReason: string | null;
    readonly maxPhysicalPages: number;
    readonly gpuPageTableBytes: number;
    readonly pageTableCapacityBytes: number;
    readonly pageTableUsedBytes: number;
    readonly pageTableTables: number;
    readonly pageTableMaxTables: number;
    readonly pageTableSyncs: number;
    readonly pageTableWrites: number;
    readonly pageTableBytesWritten: number;
    readonly pageTableDirtyTablesLast: number;
    readonly mappedPages: number;
    readonly allocatedVAs: number;
    readonly physicalPagesAllocated: number;
    readonly physicalPagesPeak: number;
    readonly physicalPagesFree: number;
    readonly physicalPagesReused: number;
    readonly physicalPagesInUse: number;
    readonly mappingInstalls: number;
    readonly mappingRemaps: number;
    readonly mappingUnmaps: number;
    readonly mappingRejects: number;
    readonly generationIncrements: number;
    readonly feedbackEvents: number;
    readonly feedbackTouches: number;
    readonly feedbackHits: number;
    readonly feedbackMisses: number;
    readonly feedbackResidentMatched: number;
    readonly feedbackResidentUnmapped: number;
    readonly ghostBypassEvents: number;
    readonly ghostAncestorsSkipped: number;
    readonly ghostBypassedPages: number;
    /** 被旁路的 ghost 祖先中意外已有有效映射的数量（正常应为 0，用于暴露不一致） */
    readonly ghostAncestorsMapped: number;
    readonly reconcileCalls: number;
    readonly reconcileAdded: number;
    readonly reconcileRemoved: number;
    readonly reconcileMismatches: number;
    readonly staleLookupDetections: number;
    readonly errors: number;
    readonly lastError: string | null;
    readonly poolResidentPages: number;
    readonly poolOwners: number;
    readonly poolGpuBufferBytes: number;
    readonly pageTable: GpuPageTableStats;
    readonly disposed: boolean;
}

/** GPU 查表验收结果（真实 device compute 执行 + 回读 + CPU 对照）。 */
export interface VirtualMemoryLookupVerification
{
    readonly ok: boolean;
    readonly reason?: string;
    readonly mode: 'gpu' | 'cpu';
    readonly gpuMirror?: {
        readonly ok: boolean;
        readonly comparedBytes: number;
        readonly mismatches: number;
        readonly firstMismatchOffset: number;
    };
    readonly lookup?: {
        readonly queries: number;
        readonly validCount: number;
        readonly unmappedCount: number;
        readonly outOfBoundsCount: number;
        readonly mismatches: number;
    };
    readonly generation?: {
        readonly checked: number;
        readonly mismatches: number;
    };
    readonly benchmark?: {
        readonly queries: number;
        readonly repeats: number;
        readonly gpuComputeMs: number;
        readonly gpuReadbackMs: number;
        readonly cpuTranslateMs: number;
        readonly gpuNsPerQuery: number;
        readonly cpuNsPerQuery: number;
    };
    readonly compilationErrors: readonly string[];
    readonly compilationWarnings: readonly string[];
}

/** GPU 虚拟地址/页表页池桥接（只读行为契约）。 */
export interface VirtualMemoryPoolBridge
{
    readonly sharedPool: SharedGpuPagePool;
    readonly pageTable: GpuPageTable;
    readonly mode: 'gpu' | 'cpu';
    readonly maxPhysicalPages: number;
    /** 页面安装（池 onUpload 后调用）：分配/复用 VA+物理页槽并映射，返回映射快照（溢出降级时 null）。 */
    readonly onPageInstalled: (event: VirtualMemoryPageInstallEvent) => VirtualMemoryMappingInfo | null;
    /** 页面淘汰（池 onEvict 后调用）：清 PTE、回收物理页槽并递增 mappingEpoch。 */
    readonly onPageEvicted: (event: VirtualMemoryPageEvictEvent) => boolean;
    /** 已映射页重映射（换布局/刷新 flags；PTE generation++）。 */
    readonly remapPage: (event: VirtualMemoryPageInstallEvent) => VirtualMemoryMappingInfo | null;
    readonly onFeedback: (ownerId: string, applied: FeedbackApplyResult, frame?: number) => void;
    readonly onGhostBypass: (ownerId: string, bypass: GhostAncestorBypassResult, frame?: number) => void;
    /** 以共享页池驻留集合为权威源对齐映射（修复漏挂载/漏淘汰/布局不一致）。 */
    readonly reconcile: () => { readonly added: number; readonly removed: number; readonly mismatches: number; readonly poolResident: number; readonly bridgeMapped: number };
    readonly sync: () => GpuPageTableSyncResult;
    readonly getMapping: (ownerId: string, pageId: number) => VirtualMemoryMappingInfo | null;
    readonly resolvePhysicalPage: (physicalPage: number) => VirtualMemoryMappingInfo | null;
    readonly listMappings: () => readonly VirtualMemoryMappingInfo[];
    readonly lookup: (va: number) => GpuPageTableLookupResult;
    readonly isStale: (ownerId: string, pageId: number, cached: { readonly physicalPage: number; readonly mappingEpoch: number; readonly generation?: number }) => VirtualMemoryStaleCheck;
    readonly verifyCpuLookup: (extraVas?: readonly number[]) => { readonly checked: number; readonly valid: number; readonly unmapped: number; readonly outOfBounds: number; readonly mismatches: number };
    readonly verifyGpuLookup: (options?: { readonly benchQueries?: number; readonly repeats?: number }) => Promise<VirtualMemoryLookupVerification>;
    readonly stats: () => VirtualMemoryPoolStats;
    readonly dispose: () => void;
}

interface MappingEntry
{
    readonly ownerId: string;
    readonly pageId: number;
    readonly key: string;
    readonly va: number;
    physicalPage: number;
    mapped: boolean;
    pinned: boolean;
    installs: number;
    evictions: number;
    mappingEpoch: number;
    mappingRemaps: number;
    pteGeneration: number;
    lastTouchFrame: number;
    layout: SharedGpuPageLayout | null;
}

/** 校验页标识。 */
function validateOwnerPageId(ownerId: string, pageId: number): void
{
    if (typeof ownerId !== 'string' || ownerId.length === 0)
    {
        throw new Error('虚拟内存页池桥 ownerId 必须是非空字符串');
    }
    if (!Number.isInteger(pageId) || pageId < 0)
    {
        throw new Error(`虚拟内存页池桥 pageId 必须是非负整数：${pageId}`);
    }
}

/** 比较两份共享页池布局的块偏移/计数（用于 reconcile 漂移判定）。 */
function layoutsEqual(a: SharedGpuPageLayout | null, b: SharedGpuPageLayout | null): boolean
{
    if (a === b) return true;
    if (!a || !b) return false;

    return a.vertexBlockStart === b.vertexBlockStart
        && a.vertexBlockCount === b.vertexBlockCount
        && a.indexBlockStart === b.indexBlockStart
        && a.indexBlockCount === b.indexBlockCount
        && a.payloadBlockStart === b.payloadBlockStart
        && a.payloadBlockCount === b.payloadBlockCount
        && a.vertexCount === b.vertexCount
        && a.indexWordCount === b.indexWordCount
        && a.payloadBytes === b.payloadBytes;
}

/** 原生 WebGPU 回读整个页表缓冲（不依赖 @feng3d/webgpu readBuffer；用于 GPU 镜像一致性校验）。 */
async function readBufferBytes(device: GPUDevice, source: GPUBuffer, byteLength: number): Promise<Uint8Array>
{
    const readBuffer = device.createBuffer({
        label: 'vm-page-table-readback',
        size: byteLength,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });

    try
    {
        const encoder = device.createCommandEncoder();

        encoder.copyBufferToBuffer(source, 0, readBuffer, 0, byteLength);
        device.queue.submit([encoder.finish()]);
        await readBuffer.mapAsync(GPUMapMode.READ);
        const copy = new Uint8Array(readBuffer.getMappedRange().slice(0));

        readBuffer.unmap();

        return copy;
    }
    finally
    {
        readBuffer.destroy();
    }
}

/**
 * 创建共享 GPU 页池的虚拟地址/页表桥接（opt-in）。
 *
 * @param options 必须提供 `sharedPool`；`device` 缺省取 `sharedPool.device`；无 device 回退 CPU 镜像
 * @returns 只读行为的桥接对象
 */
export function createVirtualMemoryPoolBridge(options: VirtualMemoryPoolBridgeOptions): VirtualMemoryPoolBridge
{
    const sharedPool = options.sharedPool;

    if (!sharedPool) throw new Error('虚拟内存页池桥需要 sharedPool');
    const maxTables = options.maxTables ?? VM_GPU_DEFAULT_MAX_TABLES;
    const maxPhysicalPages = options.maxPhysicalPages ?? 4096;
    const vaBase = options.vaBase ?? 0;
    const autoUpload = options.autoUpload !== false;

    if (!Number.isInteger(maxTables) || maxTables < 1) throw new Error(`虚拟内存页池桥 maxTables 非法：${maxTables}`);
    if (!Number.isInteger(maxPhysicalPages) || maxPhysicalPages < 1) throw new Error(`虚拟内存页池桥 maxPhysicalPages 非法：${maxPhysicalPages}`);
    if (!Number.isInteger(vaBase) || vaBase < 0 || vaBase >= 2 ** 48 || vaBase % VM_PAGE_SIZE !== 0)
    {
        throw new Error(`虚拟内存页池桥 vaBase 必须是 48-bit 内 4 KB 对齐整数：${vaBase}`);
    }
    const device = options.device ?? sharedPool.device ?? undefined;
    const pageTable = createGpuPageTable({
        device,
        webgpu: options.webgpu,
        maxTables,
    });
    const mode = pageTable.stats().mode;
    const mappingsByKey = new Map<string, MappingEntry>();
    const mappingsByVa = new Map<number, MappingEntry>();
    const mappingsByPhysical = new Map<number, MappingEntry>();
    const freePhysicalPages: number[] = [];
    let nextPhysicalPage = 0;
    let vaNext = vaBase;
    let disposed = false;
    let bridgeFallbackReason: string | null = null;
    let lastError: string | null = null;
    let peakPhysicalPagesInUse = 0;
    let staleLookupDetections = 0;
    let disposedStats: GpuPageTableStats | null = null;
    const counts = {
        mappedPages: 0,
        allocatedVAs: 0,
        physicalPagesAllocated: 0,
        physicalPagesReused: 0,
        mappingInstalls: 0,
        mappingRemaps: 0,
        mappingUnmaps: 0,
        mappingRejects: 0,
        generationIncrements: 0,
        feedbackEvents: 0,
        feedbackTouches: 0,
        feedbackHits: 0,
        feedbackMisses: 0,
        feedbackResidentMatched: 0,
        feedbackResidentUnmapped: 0,
        ghostBypassEvents: 0,
        ghostAncestorsSkipped: 0,
        ghostBypassedPages: 0,
        ghostAncestorsMapped: 0,
        reconcileCalls: 0,
        reconcileAdded: 0,
        reconcileRemoved: 0,
        reconcileMismatches: 0,
        errors: 0,
    };

    const keyOf = (ownerId: string, pageId: number): string => `${ownerId}#${pageId}`;
    const mappingInfoOf = (entry: MappingEntry): VirtualMemoryMappingInfo => ({
        ownerId: entry.ownerId,
        pageId: entry.pageId,
        key: entry.key,
        va: entry.va,
        physicalPage: entry.physicalPage,
        mapped: entry.mapped,
        pinned: entry.pinned,
        installs: entry.installs,
        evictions: entry.evictions,
        mappingEpoch: entry.mappingEpoch,
        mappingRemaps: entry.mappingRemaps,
        pteGeneration: entry.pteGeneration,
        lastTouchFrame: entry.lastTouchFrame,
        layout: entry.layout,
    });
    const recordError = (err: unknown, fallback: string): void =>
    {
        counts.errors++;
        lastError = err instanceof Error ? err.message : String(err);
        if (!bridgeFallbackReason) bridgeFallbackReason = fallback;
    };
    const allocPhysicalPage = (): number | null =>
    {
        if (freePhysicalPages.length > 0)
        {
            counts.physicalPagesReused++;

            return freePhysicalPages.pop()!;
        }
        if (nextPhysicalPage >= maxPhysicalPages) return null;
        counts.physicalPagesAllocated++;

        return nextPhysicalPage++;
    };
    const releasePhysicalPage = (physicalPage: number): void =>
    {
        if (!Number.isInteger(physicalPage) || physicalPage < 0) return;
        if (freePhysicalPages.includes(physicalPage)) return;
        freePhysicalPages.push(physicalPage);
    };
    const maybeUpload = (): void =>
    {
        if (autoUpload && !disposed) pageTable.sync();
    };

    /** 内部安装（reconcile/onPageInstalled 共用；不触发 autoUpload，单次调用可批量后统一 sync）。 */
    const installMapping = (
        ownerId: string,
        pageId: number,
        layout: SharedGpuPageLayout,
        frame: number,
        pinned: boolean,
    ): { entry: MappingEntry; createdVa: boolean } | null =>
    {
        const key = keyOf(ownerId, pageId);
        let entry = mappingsByKey.get(key);
        const existing = entry;

        if (existing?.mapped)
        {
            // 幂等重入：仅刷新布局/flags/触达时间（不重复释放/分配）
            existing.layout = layout;
            existing.pinned = pinned;
            existing.lastTouchFrame = Math.max(existing.lastTouchFrame, frame);

            return { entry: existing, createdVa: false };
        }
        const va = existing ? existing.va : vaNext;

        if (!existing)
        {
            if (va >= 2 ** 48)
            {
                counts.mappingRejects++;
                recordError(new Error('虚拟地址空间耗尽（48-bit 上限）'), 'va-space-exhausted');

                return null;
            }
        }
        let physicalPage: number | null = null;

        try
        {
            physicalPage = allocPhysicalPage();
            if (physicalPage === null)
            {
                counts.mappingRejects++;
                recordError(new Error(`物理页槽数量超过上限 maxPhysicalPages=${maxPhysicalPages}`), 'physical-page-limit');

                return null;
            }
            pageTable.mapPage(va, physicalPage, { read: true, write: true, pinned });
        }
        catch (err)
        {
            if (physicalPage !== null) releasePhysicalPage(physicalPage);
            const message = err instanceof Error ? err.message : String(err);
            const reason = /maxTables|页表页数量超过上限/.test(message) ? 'page-table-limit' : 'page-table-error';

            counts.mappingRejects++;
            recordError(err, reason);

            return null;
        }
        const createdVa = !existing;

        if (!existing)
        {
            entry = {
                ownerId,
                pageId,
                key,
                va,
                physicalPage: physicalPage!,
                mapped: true,
                pinned,
                installs: 1,
                evictions: 0,
                mappingEpoch: 1,
                mappingRemaps: 0,
                pteGeneration: 0,
                lastTouchFrame: frame,
                layout,
            };
            mappingsByKey.set(key, entry);
            mappingsByVa.set(va, entry);
            counts.allocatedVAs++;
            vaNext = va + VM_PAGE_SIZE;
        }
        else
        {
            entry = existing;
            entry.mapped = true;
            entry.physicalPage = physicalPage!;
            entry.pinned = pinned;
            entry.installs++;
            entry.mappingEpoch++;
            entry.pteGeneration = 0;
            entry.lastTouchFrame = Math.max(entry.lastTouchFrame, frame);
            entry.layout = layout;
        }
        mappingsByPhysical.set(physicalPage!, entry);
        counts.mappedPages++;
        counts.mappingInstalls++;
        if (counts.mappedPages > peakPhysicalPagesInUse) peakPhysicalPagesInUse = counts.mappedPages;

        return { entry, createdVa };
    };

    /** 内部淘汰（unmap + 回收物理页槽）。 */
    const removeMapping = (entry: MappingEntry): boolean =>
    {
        if (!entry.mapped) return false;
        const unmapped = pageTable.unmapPage(entry.va);

        if (!unmapped) return false;
        mappingsByPhysical.delete(entry.physicalPage);
        releasePhysicalPage(entry.physicalPage);
        entry.mapped = false;
        entry.evictions++;
        entry.mappingEpoch++;
        entry.pteGeneration = 0;
        entry.layout = null;
        counts.mappedPages--;
        counts.mappingUnmaps++;

        return true;
    };

    const bridge: VirtualMemoryPoolBridge = {
        sharedPool,
        pageTable,
        mode,
        maxPhysicalPages,
        onPageInstalled(event: VirtualMemoryPageInstallEvent): VirtualMemoryMappingInfo | null
        {
            // 释放后安全 no-op（页池 dispose 可能晚于桥接 dispose 触发 onEvict 回调）
            if (disposed) return null;
            validateOwnerPageId(event.ownerId, event.pageId);
            if (!event.layout) throw new Error(`虚拟内存页池桥安装事件缺少 layout：${event.ownerId}#${event.pageId}`);
            const installed = installMapping(event.ownerId, event.pageId, event.layout, event.frame ?? 0, event.pinned === true);

            if (!installed) return null;
            maybeUpload();

            return mappingInfoOf(installed.entry);
        },
        onPageEvicted(event: VirtualMemoryPageEvictEvent): boolean
        {
            if (disposed) return false;
            validateOwnerPageId(event.ownerId, event.pageId);
            const entry = mappingsByKey.get(keyOf(event.ownerId, event.pageId));

            if (!entry || !entry.mapped) return false;
            const removed = removeMapping(entry);

            if (removed) maybeUpload();

            return removed;
        },
        remapPage(event: VirtualMemoryPageInstallEvent): VirtualMemoryMappingInfo | null
        {
            if (disposed) return null;
            validateOwnerPageId(event.ownerId, event.pageId);
            const entry = mappingsByKey.get(keyOf(event.ownerId, event.pageId));

            if (!entry || !entry.mapped)
            {
                counts.mappingRejects++;

                return null;
            }
            const flags = { read: true, write: true, pinned: event.pinned === true };

            try
            {
                pageTable.remapPage(entry.va, entry.physicalPage, flags);
            }
            catch (err)
            {
                recordError(err, 'remap-error');

                return null;
            }
            entry.layout = event.layout;
            entry.pinned = flags.pinned;
            entry.pteGeneration = (entry.pteGeneration + 1) & 0xffffff;
            entry.mappingRemaps++;
            entry.mappingEpoch++;
            entry.lastTouchFrame = Math.max(entry.lastTouchFrame, event.frame ?? 0);
            counts.mappingRemaps++;
            counts.generationIncrements++;
            maybeUpload();

            return mappingInfoOf(entry);
        },
        onFeedback(ownerId: string, applied: FeedbackApplyResult, frame?: number): void
        {
            if (disposed) return;
            const f = frame ?? applied.frame;

            counts.feedbackEvents++;
            counts.feedbackTouches += applied.touched.length;
            counts.feedbackHits += applied.hits;
            counts.feedbackMisses += applied.misses;
            for (const pageId of applied.touchedResident)
            {
                const entry = mappingsByKey.get(keyOf(ownerId, pageId));

                if (entry && entry.mapped)
                {
                    entry.lastTouchFrame = Math.max(entry.lastTouchFrame, f);
                    counts.feedbackResidentMatched++;
                }
                else
                {
                    counts.feedbackResidentUnmapped++;
                }
            }
        },
        onGhostBypass(ownerId: string, bypass: GhostAncestorBypassResult, _frame?: number): void
        {
            if (disposed) return;
            counts.ghostBypassEvents++;
            counts.ghostAncestorsSkipped += bypass.ghostAncestors.length;
            counts.ghostBypassedPages += bypass.bypassedPages.length;
            // ghost 祖先应是缺失/被旁路的页：若其中出现已映射页，记录不一致（不主动解映射已驻留被选中页）
            for (const pageId of bypass.ghostAncestors)
            {
                const entry = mappingsByKey.get(keyOf(ownerId, pageId));

                if (entry?.mapped) counts.ghostAncestorsMapped++;
            }
        },
        reconcile(): { added: number; removed: number; mismatches: number; poolResident: number; bridgeMapped: number }
        {
            if (disposed) return { added: 0, removed: 0, mismatches: 0, poolResident: 0, bridgeMapped: 0 };
            counts.reconcileCalls++;
            const poolStats = sharedPool.stats();
            const resident = new Map<string, { ownerId: string; pageId: number; layout: SharedGpuPageLayout }>();

            for (const ownerId of Object.keys(poolStats.perOwner))
            {
                for (const pageId of sharedPool.residentPagesOf(ownerId))
                {
                    const layout = sharedPool.getLayout(ownerId, pageId);

                    if (layout) resident.set(keyOf(ownerId, pageId), { ownerId, pageId, layout });
                }
            }
            let added = 0;
            let removed = 0;
            let mismatches = 0;

            for (const [key, entry] of Array.from(mappingsByKey.entries()))
            {
                if (!entry.mapped) continue;
                const r = resident.get(key);

                if (!r)
                {
                    if (removeMapping(entry)) removed++;
                    continue;
                }
                if (!layoutsEqual(entry.layout, r.layout))
                {
                    entry.layout = r.layout;
                    mismatches++;
                }
            }
            for (const [key, r] of resident)
            {
                const entry = mappingsByKey.get(key);

                if (entry?.mapped) continue;
                const installed = installMapping(r.ownerId, r.pageId, r.layout, 0, entry?.pinned ?? false);

                if (installed) added++;
                else mismatches++;
            }
            if (added > 0 || removed > 0 || mismatches > 0) pageTable.sync();
            counts.reconcileAdded += added;
            counts.reconcileRemoved += removed;
            counts.reconcileMismatches += mismatches;

            return { added, removed, mismatches, poolResident: resident.size, bridgeMapped: counts.mappedPages };
        },
        sync(): GpuPageTableSyncResult
        {
            if (disposed) return { full: false, tables: 0, dirtyTables: [], bytesWritten: 0, writes: 0, capacityBytes: pageTable.capacityBytes };

            return pageTable.sync();
        },
        getMapping(ownerId: string, pageId: number): VirtualMemoryMappingInfo | null
        {
            const entry = mappingsByKey.get(keyOf(ownerId, pageId));

            return entry ? mappingInfoOf(entry) : null;
        },
        resolvePhysicalPage(physicalPage: number): VirtualMemoryMappingInfo | null
        {
            const entry = mappingsByPhysical.get(physicalPage);

            return entry ? mappingInfoOf(entry) : null;
        },
        listMappings(): readonly VirtualMemoryMappingInfo[]
        {
            return Array.from(mappingsByKey.values()).map(mappingInfoOf);
        },
        lookup(va: number): GpuPageTableLookupResult
        {
            if (disposed)
            {
                return {
                    va,
                    status: VM_GPU_LOOKUP_STATUS.UNMAPPED,
                    valid: false,
                    physicalPage: 0,
                    meta: 0,
                    generation: 0,
                    read: false,
                    write: false,
                    pinned: false,
                    tableIndex: -1,
                    outOfBounds: false,
                };
            }

            return pageTable.lookup(va);
        },
        isStale(ownerId: string, pageId: number, cached: { readonly physicalPage: number; readonly mappingEpoch: number; readonly generation?: number }): VirtualMemoryStaleCheck
        {
            const entry = mappingsByKey.get(keyOf(ownerId, pageId));
            let reason: VirtualMemoryStaleCheck['reason'] = null;

            if (!entry || !entry.mapped) reason = 'unmapped';
            else if (entry.physicalPage !== cached.physicalPage) reason = 'physical-page';
            else if (entry.mappingEpoch !== cached.mappingEpoch) reason = 'mapping-epoch';
            else if (cached.generation !== undefined && entry.pteGeneration !== cached.generation) reason = 'generation';
            if (reason !== null) staleLookupDetections++;

            return { stale: reason !== null, reason };
        },
        verifyCpuLookup(extraVas: readonly number[] = []): { checked: number; valid: number; unmapped: number; outOfBounds: number; mismatches: number }
        {
            if (disposed) return { checked: 0, valid: 0, unmapped: 0, outOfBounds: 0, mismatches: 0 };
            let checked = 0;
            let valid = 0;
            let unmapped = 0;
            let outOfBounds = 0;
            let mismatches = 0;

            for (const entry of mappingsByKey.values())
            {
                const result = pageTable.lookup(entry.va);

                checked++;
                if (result.status === VM_GPU_LOOKUP_STATUS.VALID) valid++;
                else if (result.status === VM_GPU_LOOKUP_STATUS.UNMAPPED) unmapped++;
                else outOfBounds++;
                if (entry.mapped)
                {
                    if (!result.valid || result.physicalPage !== entry.physicalPage || result.generation !== entry.pteGeneration) mismatches++;
                }
                else if (result.valid)
                {
                    mismatches++;
                }
                if (entry.mapped)
                {
                    // 页内偏移忽略：VA+0x123 与 VA 翻译结果一致
                    const offsetResult = pageTable.lookup(entry.va + 0x123);

                    checked++;
                    if (!offsetResult.valid || offsetResult.physicalPage !== result.physicalPage) mismatches++;
                    else valid++;
                }
            }
            for (const va of extraVas)
            {
                const result = pageTable.lookup(va);

                checked++;
                if (result.status === VM_GPU_LOOKUP_STATUS.VALID) valid++;
                else if (result.status === VM_GPU_LOOKUP_STATUS.UNMAPPED) unmapped++;
                else outOfBounds++;
            }
            // 从未映射的 VA（vaNext 起）应为 unmapped
            if (vaNext + VM_PAGE_SIZE < 2 ** 48)
            {
                const never = pageTable.lookup(vaNext + VM_PAGE_SIZE);

                checked++;
                if (never.status === VM_GPU_LOOKUP_STATUS.UNMAPPED) unmapped++;
                else
                {
                    if (never.status === VM_GPU_LOOKUP_STATUS.VALID) valid++;
                    else outOfBounds++;
                    mismatches++;
                }
            }

            return { checked, valid, unmapped, outOfBounds, mismatches };
        },
        async verifyGpuLookup(verifyOptions: { readonly benchQueries?: number; readonly repeats?: number } = {}): Promise<VirtualMemoryLookupVerification>
        {
            if (disposed) return { ok: false, reason: 'disposed', mode, compilationErrors: [], compilationWarnings: [] };
            const base = {
                mode,
                compilationErrors: [] as string[],
                compilationWarnings: [] as string[],
            };

            if (mode !== 'gpu' || !pageTable.buffer) return { ...base, ok: false, reason: 'no-gpu-device' };
            const rawBuffer = pageTable.buffer;
            const gpuDevice = device;

            if (!gpuDevice) return { ...base, ok: false, reason: 'no-gpu-device' };
            // 1) GPU 页表缓冲回读与 CPU 序列化逐字节对比（含容量尾部零）
            const gpuBytes = await readBufferBytes(gpuDevice, rawBuffer, pageTable.capacityBytes);
            const serialized = pageTable.space.serializeTablePages();
            let mirrorMismatches = 0;
            let firstMismatchOffset = -1;

            for (let i = 0; i < pageTable.capacityBytes; i++)
            {
                const expected = i < serialized.byteLength ? serialized[i] : 0;

                if (gpuBytes[i] !== expected)
                {
                    if (firstMismatchOffset < 0) firstMismatchOffset = i;
                    mirrorMismatches++;
                }
            }
            // 2) GPU 查表 vs CPU 页表解码（覆盖所有已分配 VA、页内偏移、未映射 VA）
            const uniqueVas = new Set<number>();
            let firstMappedVa: number | null = null;

            for (const entry of mappingsByKey.values())
            {
                uniqueVas.add(entry.va);
                if (entry.mapped && firstMappedVa === null) firstMappedVa = entry.va;
            }
            if (firstMappedVa !== null) uniqueVas.add(firstMappedVa + 0x123);
            if (vaNext + VM_PAGE_SIZE < 2 ** 48)
            {
                uniqueVas.add(vaNext + VM_PAGE_SIZE);
                if (vaNext + 2 * VM_PAGE_SIZE < 2 ** 48) uniqueVas.add(vaNext + 2 * VM_PAGE_SIZE);
            }
            if (uniqueVas.size === 0)
            {
                uniqueVas.add(0);
                uniqueVas.add(VM_PAGE_SIZE);
            }
            const vas = Array.from(uniqueVas);
            const cpuWords = new Uint32Array(pageTable.capacityBytes / 4);

            cpuWords.set(new Uint32Array(serialized.buffer, serialized.byteOffset, serialized.byteLength / 4), 0);
            const run = await runGpuPageTableLookup({
                device: gpuDevice,
                pageTableBuffer: rawBuffer,
                maxTables,
                vas,
                repeats: 1,
                cpuLookup: (va) => pageTable.space.translate(va),
            });
            let lookupMismatches = 0;
            let validCount = 0;
            let unmappedCount = 0;
            let outOfBoundsCount = 0;
            let generationChecked = 0;
            let generationMismatches = 0;

            for (let i = 0; i < vas.length; i++)
            {
                const va = vas[i];
                const expected = decodeGpuPageTableLookup(cpuWords, maxTables, va);
                const actual = run.results[i];

                if (expected.status === VM_GPU_LOOKUP_STATUS.VALID) validCount++;
                else if (expected.status === VM_GPU_LOOKUP_STATUS.UNMAPPED) unmappedCount++;
                else outOfBoundsCount++;
                if (actual.status !== expected.status
                    || actual.valid !== expected.valid
                    || actual.physicalPage !== expected.physicalPage
                    || actual.meta !== expected.meta
                    || actual.generation !== expected.generation
                    || actual.tableIndex !== expected.tableIndex
                    || actual.outOfBounds !== expected.outOfBounds)
                {
                    lookupMismatches++;
                }
            }
            // 3) 驻留映射的 GPU 查表物理页/generation 与桥接状态一致
            for (const entry of mappingsByKey.values())
            {
                if (!entry.mapped) continue;
                const idx = vas.indexOf(entry.va);

                generationChecked++;
                if (idx < 0)
                {
                    generationMismatches++;
                    continue;
                }
                const gpuResult = run.results[idx];

                if (!gpuResult.valid || gpuResult.physicalPage !== entry.physicalPage || gpuResult.generation !== entry.pteGeneration)
                {
                    generationMismatches++;
                }
            }
            // 4) 微基准：GPU compute 多次 dispatch vs CPU translate（同 VA 集合循环复用）
            const benchQueries = Math.max(1, Math.floor(verifyOptions.benchQueries ?? 4096));
            const repeats = Math.max(1, Math.floor(verifyOptions.repeats ?? 4));
            const benchVas: number[] = [];

            for (let i = 0; i < benchQueries; i++) benchVas.push(vas[i % vas.length]);
            const bench = await runGpuPageTableLookup({
                device: gpuDevice,
                pageTableBuffer: rawBuffer,
                maxTables,
                vas: benchVas,
                repeats,
                cpuLookup: (va) => pageTable.space.translate(va),
            });
            const gpuComputeMs = bench.timings.gpuComputeMs;
            const cpuTranslateMs = bench.timings.cpuLookupMs ?? 0;
            const gpuNsPerQuery = gpuComputeMs * 1e6 / (benchQueries * repeats);
            const cpuNsPerQuery = cpuTranslateMs * 1e6 / (benchQueries * repeats);
            const ok = mirrorMismatches === 0 && lookupMismatches === 0 && generationMismatches === 0 && run.compilationErrors.length === 0;

            return {
                ok,
                mode,
                gpuMirror: {
                    ok: mirrorMismatches === 0,
                    comparedBytes: pageTable.capacityBytes,
                    mismatches: mirrorMismatches,
                    firstMismatchOffset,
                },
                lookup: {
                    queries: vas.length,
                    validCount,
                    unmappedCount,
                    outOfBoundsCount,
                    mismatches: lookupMismatches,
                },
                generation: { checked: generationChecked, mismatches: generationMismatches },
                benchmark: {
                    queries: benchQueries,
                    repeats,
                    gpuComputeMs,
                    gpuReadbackMs: bench.timings.gpuReadbackMs,
                    cpuTranslateMs,
                    gpuNsPerQuery,
                    cpuNsPerQuery,
                },
                compilationErrors: run.compilationErrors,
                compilationWarnings: run.compilationWarnings.concat(bench.compilationWarnings),
            };
        },
        stats(): VirtualMemoryPoolStats
        {
            const pt = disposed && disposedStats ? disposedStats : pageTable.stats();
            const pool = sharedPool.stats();
            const physicsAllocated = counts.physicalPagesAllocated;

            return {
                enabled: true,
                mode,
                fallbackActive: mode === 'cpu' || bridgeFallbackReason !== null,
                // 桥接侧降级原因优先（如页表/物理页上限）；否则 CPU 回退时报告无设备原因
                fallbackReason: bridgeFallbackReason ?? (mode === 'cpu' ? pt.fallbackReason : null),
                maxPhysicalPages,
                gpuPageTableBytes: pt.gpuBufferBytes,
                pageTableCapacityBytes: pt.capacityBytes,
                pageTableUsedBytes: pt.usedTableBytes,
                pageTableTables: pt.tables,
                pageTableMaxTables: pt.maxTables,
                pageTableSyncs: pt.syncs,
                pageTableWrites: pt.writes,
                pageTableBytesWritten: pt.bytesWritten,
                pageTableDirtyTablesLast: pt.dirtyTablesLast,
                mappedPages: counts.mappedPages,
                allocatedVAs: counts.allocatedVAs,
                physicalPagesAllocated: physicsAllocated,
                physicalPagesPeak: peakPhysicalPagesInUse,
                physicalPagesFree: freePhysicalPages.length,
                physicalPagesReused: counts.physicalPagesReused,
                physicalPagesInUse: counts.mappedPages,
                mappingInstalls: counts.mappingInstalls,
                mappingRemaps: counts.mappingRemaps,
                mappingUnmaps: counts.mappingUnmaps,
                mappingRejects: counts.mappingRejects,
                generationIncrements: counts.generationIncrements,
                feedbackEvents: counts.feedbackEvents,
                feedbackTouches: counts.feedbackTouches,
                feedbackHits: counts.feedbackHits,
                feedbackMisses: counts.feedbackMisses,
                feedbackResidentMatched: counts.feedbackResidentMatched,
                feedbackResidentUnmapped: counts.feedbackResidentUnmapped,
                ghostBypassEvents: counts.ghostBypassEvents,
                ghostAncestorsSkipped: counts.ghostAncestorsSkipped,
                ghostBypassedPages: counts.ghostBypassedPages,
                ghostAncestorsMapped: counts.ghostAncestorsMapped,
                reconcileCalls: counts.reconcileCalls,
                reconcileAdded: counts.reconcileAdded,
                reconcileRemoved: counts.reconcileRemoved,
                reconcileMismatches: counts.reconcileMismatches,
                staleLookupDetections,
                errors: counts.errors,
                lastError,
                poolResidentPages: pool.residentPages,
                poolOwners: pool.owners,
                poolGpuBufferBytes: sharedPool.gpuBufferBytes,
                pageTable: pt,
                disposed,
            };
        },
        dispose(): void
        {
            if (disposed) return;
            disposedStats = { ...pageTable.stats(), disposed: true };
            disposed = true;
            pageTable.dispose();
            mappingsByKey.clear();
            mappingsByVa.clear();
            mappingsByPhysical.clear();
            freePhysicalPages.length = 0;
        },
    };

    return bridge;
}
