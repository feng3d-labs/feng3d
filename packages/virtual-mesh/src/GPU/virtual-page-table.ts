/**
 * #1059 Phase F-B Phase 2a：GPU 虚拟地址 / 多级页表存储缓冲（storage buffer）布局、上传与 CPU 查表镜像。
 *
 * 如实边界：WebGPU 不暴露 GPU 硬件虚拟地址/页表，shader 不能任意解引用 GPU 指针；本模块把 Phase 1
 * 软件页表（`streaming/virtual-memory.ts`）的确定性 8 B PTE 布局原样映射到 `array<u32>` storage buffer：
 * - 4 KB 页 / 48-bit VA / 4 级 × 9-bit 页表（每级 512 项）；
 * - 每个页表页 = 512 × 8 B = 4096 B（= 1024 个 u32 词，256 B 对齐的 16 倍）；
 * - 每条 PTE = `u32 target` + `u32 meta`（bit0 valid / bit1 read / bit2 write / bit3 pinned / bit8–31 generation）；
 * - 根表索引 0 位于缓冲偏移 0，其余页表页按分配顺序追加；
 * - GPU 缓冲容量 = `maxTables × 4096 B`（默认 64 表 = 256 KiB 元数据；可配置），无设备时回退为 CPU 镜像。
 *
 * 上传：`sync()` 将当前页表序列化结果与上次已同步镜像做逐页表页 diff，只对变化的页表页调用
 * `device.queue.writeBuffer`（首次全量写入已分配页表页），因此 map/remap/unmap 都能增量同步到 GPU。
 * 查表：`lookup(va)` 用与 TSL 查表着色器完全一致的 u32 路径解码镜像字节（越界返回 status=2）；
 * 宿主侧 `maxTables` 校验与缓冲上限校验在构造/映射时抛错，不产生部分映射。
 *
 * 遵循 AGENTS §3：工厂函数闭包（不用 class / this / `_` 前缀字段）；与 Phase 1 语义解耦，不修改其文件。
 */
import { Buffer, WGPUBuffer, flushDeferredReleases } from '@feng3d/webgpu';
import type { WebGPU } from '@feng3d/webgpu';
import {
    createVirtualAddressSpace,
    VM_ENTRIES_PER_TABLE,
    VM_LEVELS,
    VM_PAGE_SIZE,
    VM_TABLE_PAGE_BYTES,
    type VirtualAddressSpace,
    type VmMapFlags,
    type VmStats,
    type VmWalkResult,
} from '../streaming/virtual-memory';

/** 单条 GPU PTE 字节数（8 B：u32 target + u32 meta，与 Phase 1 序列化布局逐字节一致）。 */
export const VM_GPU_PTE_BYTES = 8;

/** 单条 GPU PTE 占用 u32 词数（2）。 */
export const VM_GPU_PTE_WORDS = VM_GPU_PTE_BYTES / 4;

/** 每个页表页字节数（4096 B）。 */
export const VM_GPU_TABLE_PAGE_BYTES = VM_TABLE_PAGE_BYTES;

/** 每个页表页占用 u32 词数（1024）。 */
export const VM_GPU_TABLE_PAGE_WORDS = VM_GPU_TABLE_PAGE_BYTES / 4;

/** GPU 页表存储缓冲对齐（256 B；4096 B 页表页天然满足 16× 对齐）。 */
export const VM_GPU_ALIGN_BYTES = 256;

/** GPU 页表默认页表页上限（64 表 × 4 KiB = 256 KiB 元数据；按世界规模可调）。 */
export const VM_GPU_DEFAULT_MAX_TABLES = 64;

/** GPU 查表状态码（与 TSL 查表着色器输出约定一致）。 */
export const VM_GPU_LOOKUP_STATUS = {
    /** 未映射 / 路径上存在 invalid PTE。 */
    UNMAPPED: 0,
    /** 成功翻译到物理页。 */
    VALID: 1,
    /** 页表索引越界或 VA 超出 48-bit / 缓冲越界。 */
    OUT_OF_BOUNDS: 2,
} as const;

/** GPU 查表结果（CPU 镜像/纯解码与 GPU 输出共用语义）。 */
export interface GpuPageTableLookupResult
{
    readonly va: number;
    /** 0=unmapped、1=valid、2=out-of-bounds。 */
    readonly status: number;
    readonly valid: boolean;
    readonly physicalPage: number;
    readonly meta: number;
    readonly generation: number;
    readonly read: boolean;
    readonly write: boolean;
    readonly pinned: boolean;
    /** 叶页表索引（有效时）；无效/越界为 -1。 */
    readonly tableIndex: number;
    readonly outOfBounds: boolean;
}

/** 页表同步结果（本次同步写入的页表页集合与字节数）。 */
export interface GpuPageTableSyncResult
{
    /** 是否首次全量同步。 */
    readonly full: boolean;
    /** 当前页表页总数。 */
    readonly tables: number;
    /** 本次写入的页表页索引（升序）。 */
    readonly dirtyTables: readonly number[];
    /** 本次写入字节数（dirtyTables.length × 4096）。 */
    readonly bytesWritten: number;
    /** 本次 writeBuffer/镜像写入次数。 */
    readonly writes: number;
    /** 缓冲总容量（maxTables × 4096）。 */
    readonly capacityBytes: number;
}

/** GPU 页表统计（只读）。 */
export interface GpuPageTableStats
{
    /** 'gpu'=真实 storage buffer；'cpu'=无设备回退 CPU 镜像。 */
    readonly mode: 'gpu' | 'cpu';
    /** CPU 回退原因（GPU 模式为 null）。 */
    readonly fallbackReason: string | null;
    readonly maxTables: number;
    readonly capacityBytes: number;
    readonly pteBytes: number;
    readonly tablePageBytes: number;
    readonly alignmentBytes: number;
    readonly tablePages: number;
    readonly usedTableBytes: number;
    readonly mappedPages: number;
    readonly tables: number;
    readonly leafMappings: number;
    readonly intermediateTables: number;
    readonly rootPhysicalPage: number | null;
    readonly syncs: number;
    readonly dirtyTablesLast: number;
    readonly writes: number;
    readonly bytesWritten: number;
    readonly gpuBufferBytes: number;
    readonly device: boolean;
    readonly disposed: boolean;
    readonly vm: VmStats;
}

/** GPU 页表缓冲选项。 */
export interface GpuPageTableOptions
{
    readonly device?: GPUDevice;
    readonly webgpu?: WebGPU;
    /** 页表页上限（默认 64；容量 = maxTables × 4096 B）。 */
    readonly maxTables?: number;
    /** 可选根表预留物理页号（透传 Phase 1 `rootPhysicalPage`；不分配物理页）。 */
    readonly rootPhysicalPage?: number;
}

/** GPU 页表缓冲工厂返回的只读行为契约。 */
export interface GpuPageTable
{
    /** 底层 Phase 1 虚拟地址空间（只读行为）。 */
    readonly space: VirtualAddressSpace;
    /** 真实 GPUBuffer（无设备回退时为 null）。 */
    readonly buffer: GPUBuffer | null;
    /** 页表缓冲容量（字节）。 */
    readonly capacityBytes: number;
    /** 页表页上限。 */
    readonly maxTables: number;
    /** 同步当前页表到 GPU 缓冲/CPU 镜像（增量 diff；只写变化的页表页）。 */
    readonly sync: () => GpuPageTableSyncResult;
    /** 按 Phase 1 语义映射一页（4 KB 对齐 / 48-bit / u32 physicalPage）。 */
    readonly mapPage: (va: number, physicalPage: number, flags?: VmMapFlags) => void;
    /** 重映射已映射页（更新物理页/flags 并 generation++）。 */
    readonly remapPage: (va: number, physicalPage: number, flags?: VmMapFlags) => void;
    /** 解除映射（清叶 PTE；Phase 1 不回收空页表）。 */
    readonly unmapPage: (va: number) => boolean;
    /** 翻译 VA（页内偏移忽略）。 */
    readonly translate: (va: number) => number | null;
    /** 逐级 walk（调试/测试）。 */
    readonly walk: (va: number) => VmWalkResult;
    /** 解码上次同步后的 GPU 等价镜像（与 TSL 查表逻辑一致）；未同步前全 0 → unmapped。 */
    readonly lookup: (va: number) => GpuPageTableLookupResult;
    /** 回读缓冲字节：有 device+webgpu 时走 `webgpu.readBuffer`（真实 GPU 回读），否则返回 CPU 镜像拷贝。 */
    readonly readGpuBytes: (byteOffset?: number, byteLength?: number) => Promise<Uint8Array>;
    readonly stats: () => GpuPageTableStats;
    readonly dispose: () => void;
}

/** 校验 VA 是否在 48-bit 非负整数范围内。 */
function isValidVa48(va: number): boolean
{
    return Number.isInteger(va) && va >= 0 && va < 2 ** 48;
}

/**
 * 纯函数：按 GPU 页表存储缓冲布局（`array<u32>`，每页表页 1024 词，每条 PTE 2 词）解码一次查表。
 *
 * 与 TSL 查表着色器逐位一致：48-bit VA 拆 4 级 × 9-bit 索引（L0 根 → L3 叶），
 * 中间/叶 PTE 校验 valid bit，任何页表索引 ≥ `maxTables` 或词缓冲越界返回 status=2；
 * 未映射返回 status=0。不依赖 GPU/浏览器，可用于单测与宿主侧校验。
 *
 * @param words 页表缓冲 u32 视图（容量 ≥ maxTables × 1024；可来自 CPU 镜像或 GPU 回读）
 * @param maxTables 页表页上限（uniform `params.y`）
 * @param va 48-bit 虚拟地址（页内偏移忽略）
 */
export function decodeGpuPageTableLookup(words: Uint32Array, maxTables: number, va: number): GpuPageTableLookupResult
{
    const invalid = (status: number, outOfBounds: boolean, tableIndex = -1): GpuPageTableLookupResult => ({
        va,
        status,
        valid: false,
        physicalPage: 0,
        meta: 0,
        generation: 0,
        read: false,
        write: false,
        pinned: false,
        tableIndex,
        outOfBounds,
    });

    if (!isValidVa48(va)) return invalid(VM_GPU_LOOKUP_STATUS.OUT_OF_BOUNDS, true);
    if (!Number.isInteger(maxTables) || maxTables < 1) return invalid(VM_GPU_LOOKUP_STATUS.OUT_OF_BOUNDS, true);
    // 与 TSL 着色器相同的 u32 拆分：vaLo=bits0..31、vaHi=bits32..47
    const vaLo = va >>> 0;
    const vaHi = Math.floor(va / 4294967296) >>> 0;
    const indices = [
        (vaHi >>> 7) & 0x1ff,
        ((vaLo >>> 30) | (vaHi << 2)) & 0x1ff,
        (vaLo >>> 21) & 0x1ff,
        (vaLo >>> 12) & 0x1ff,
    ];
    let tableIndex = 0;

    for (let level = 0; level < VM_LEVELS; level++)
    {
        if (tableIndex >= maxTables) return invalid(VM_GPU_LOOKUP_STATUS.OUT_OF_BOUNDS, true);
        const base = tableIndex * VM_GPU_TABLE_PAGE_WORDS + indices[level] * VM_GPU_PTE_WORDS;

        if (base + 1 >= words.length) return invalid(VM_GPU_LOOKUP_STATUS.OUT_OF_BOUNDS, true);
        const target = words[base] >>> 0;
        const meta = words[base + 1] >>> 0;

        if ((meta & 1) === 0) return invalid(VM_GPU_LOOKUP_STATUS.UNMAPPED, false);
        if (level < VM_LEVELS - 1)
        {
            if (target >= maxTables) return invalid(VM_GPU_LOOKUP_STATUS.OUT_OF_BOUNDS, true);
            tableIndex = target;
            continue;
        }

        return {
            va,
            status: VM_GPU_LOOKUP_STATUS.VALID,
            valid: true,
            physicalPage: target,
            meta,
            generation: (meta >>> 8) & 0xffffff,
            read: (meta & 2) !== 0,
            write: (meta & 4) !== 0,
            pinned: (meta & 8) !== 0,
            tableIndex,
            outOfBounds: false,
        };
    }

    return invalid(VM_GPU_LOOKUP_STATUS.UNMAPPED, false);
}

/**
 * 创建 GPU 页表存储缓冲（storage buffer 布局 + 上传 + CPU 查表镜像）。
 *
 * @param options `maxTables` 默认 64（256 KiB 元数据）；`device` 缺省时回退 CPU 镜像（mode='cpu'）
 * @returns 只读行为的 GPU 页表缓冲对象
 */
export function createGpuPageTable(options: GpuPageTableOptions = {}): GpuPageTable
{
    const maxTables = options.maxTables ?? VM_GPU_DEFAULT_MAX_TABLES;
    const device = options.device ?? null;

    if (!Number.isInteger(maxTables) || maxTables < 1)
    {
        throw new Error(`GPU 页表 maxTables 必须是 >=1 的整数：${maxTables}`);
    }
    const capacityBytes = maxTables * VM_GPU_TABLE_PAGE_BYTES;

    if (capacityBytes % VM_GPU_ALIGN_BYTES !== 0)
    {
        throw new Error(`GPU 页表容量 ${capacityBytes} B 未按 ${VM_GPU_ALIGN_BYTES} B 对齐`);
    }
    const space = createVirtualAddressSpace({ maxTables, rootPhysicalPage: options.rootPhysicalPage });
    const backing = new ArrayBuffer(capacityBytes);
    const mirrorBytes = new Uint8Array(backing);
    const mirrorWords = new Uint32Array(backing);
    const zeroTable = new Uint8Array(VM_GPU_TABLE_PAGE_BYTES);
    let holder: WGPUBuffer | null = null;
    let rawBuffer: GPUBuffer | null = null;
    let fallbackReason: string | null = null;

    if (device)
    {
        const limit = device.limits?.maxStorageBufferBindingSize;

        if (typeof limit === 'number' && Number.isFinite(limit) && capacityBytes > limit)
        {
            throw new Error(`GPU 页表缓冲 ${capacityBytes} B 超出 storage buffer 单绑定上限 ${limit} B（maxTables=${maxTables}）`);
        }
        const bufferConfig = Buffer.getBuffer(backing);
        const instance = WGPUBuffer.getInstance(device, bufferConfig);

        instance.retain();
        holder = instance;
        rawBuffer = instance.gpuBuffer;
        if (!rawBuffer)
        {
            instance.release();
            if (typeof flushDeferredReleases === 'function') flushDeferredReleases(device);
            holder = null;
            fallbackReason = 'buffer-unavailable';
        }
    }
    else
    {
        fallbackReason = 'no-device';
    }

    const mode: 'gpu' | 'cpu' = rawBuffer ? 'gpu' : 'cpu';
    let disposed = false;
    let syncs = 0;
    let totalWrites = 0;
    let totalBytesWritten = 0;
    let dirtyTablesLast = 0;
    let syncedTableCount = 0;

    const assertAlive = (): void =>
    {
        if (disposed) throw new Error('GPU 页表缓冲已释放');
    };

    const tableSourceOf = (current: Uint8Array, tableCount: number, tableIndex: number): Uint8Array =>
    {
        if (tableIndex < tableCount)
        {
            const offset = tableIndex * VM_GPU_TABLE_PAGE_BYTES;

            return current.subarray(offset, offset + VM_GPU_TABLE_PAGE_BYTES);
        }

        return zeroTable;
    };

    const pageTable: GpuPageTable = {
        space,
        buffer: rawBuffer,
        capacityBytes,
        maxTables,
        sync(): GpuPageTableSyncResult
        {
            assertAlive();
            const current = space.serializeTablePages();
            const tableCount = current.byteLength / VM_GPU_TABLE_PAGE_BYTES;
            const scanCount = Math.max(tableCount, syncedTableCount);
            const full = syncs === 0;
            const dirty: number[] = [];

            for (let t = 0; t < scanCount; t++)
            {
                const src = tableSourceOf(current, tableCount, t);
                const dstOffset = t * VM_GPU_TABLE_PAGE_BYTES;
                let changed = full || t >= tableCount && t < syncedTableCount;

                if (!changed)
                {
                    for (let i = 0; i < VM_GPU_TABLE_PAGE_BYTES; i++)
                    {
                        if (mirrorBytes[dstOffset + i] !== src[i])
                        {
                            changed = true;
                            break;
                        }
                    }
                }
                if (changed) dirty.push(t);
                // 镜像始终与本次序列化结果一致（含收缩后清零旧页表页）
                mirrorBytes.set(src, dstOffset);
            }
            if (rawBuffer && device)
            {
                for (const t of dirty)
                {
                    const src = tableSourceOf(current, tableCount, t);

                    device.queue.writeBuffer(rawBuffer, t * VM_GPU_TABLE_PAGE_BYTES, src.buffer as ArrayBuffer, src.byteOffset, VM_GPU_TABLE_PAGE_BYTES);
                }
            }
            syncs++;
            syncedTableCount = tableCount;
            dirtyTablesLast = dirty.length;
            totalWrites += dirty.length;
            totalBytesWritten += dirty.length * VM_GPU_TABLE_PAGE_BYTES;

            return {
                full,
                tables: tableCount,
                dirtyTables: dirty,
                bytesWritten: dirty.length * VM_GPU_TABLE_PAGE_BYTES,
                writes: dirty.length,
                capacityBytes,
            };
        },
        mapPage(va: number, physicalPage: number, flags?: VmMapFlags): void
        {
            assertAlive();
            space.mapPage(va, physicalPage, flags);
        },
        remapPage(va: number, physicalPage: number, flags?: VmMapFlags): void
        {
            assertAlive();
            space.remapPage(va, physicalPage, flags);
        },
        unmapPage(va: number): boolean
        {
            assertAlive();

            return space.unmapPage(va);
        },
        translate(va: number): number | null
        {
            assertAlive();

            return space.translate(va);
        },
        walk(va: number): VmWalkResult
        {
            assertAlive();

            return space.walk(va);
        },
        lookup(va: number): GpuPageTableLookupResult
        {
            assertAlive();

            return decodeGpuPageTableLookup(mirrorWords, maxTables, va);
        },
        async readGpuBytes(byteOffset = 0, byteLength = capacityBytes - byteOffset): Promise<Uint8Array>
        {
            assertAlive();
            if (!Number.isInteger(byteOffset) || !Number.isInteger(byteLength) || byteOffset < 0 || byteLength < 0 || byteOffset + byteLength > capacityBytes)
            {
                throw new Error(`GPU 页表回读范围非法：offset=${byteOffset} length=${byteLength} capacity=${capacityBytes}`);
            }
            if (rawBuffer && device && options.webgpu)
            {
                const copied = await options.webgpu.readBuffer(mirrorBytes, byteOffset, byteLength);

                return new Uint8Array(copied);
            }

            return mirrorBytes.slice(byteOffset, byteOffset + byteLength);
        },
        stats(): GpuPageTableStats
        {
            assertAlive();
            const vm = space.stats();

            return {
                mode,
                fallbackReason: mode === 'gpu' ? null : fallbackReason,
                maxTables,
                capacityBytes,
                pteBytes: VM_GPU_PTE_BYTES,
                tablePageBytes: VM_GPU_TABLE_PAGE_BYTES,
                alignmentBytes: VM_GPU_ALIGN_BYTES,
                tablePages: vm.tables,
                usedTableBytes: vm.tables * VM_GPU_TABLE_PAGE_BYTES,
                mappedPages: vm.mappedPages,
                tables: vm.tables,
                leafMappings: vm.leafMappings,
                intermediateTables: vm.intermediateTables,
                rootPhysicalPage: vm.rootPhysicalPage,
                syncs,
                dirtyTablesLast,
                writes: totalWrites,
                bytesWritten: totalBytesWritten,
                gpuBufferBytes: rawBuffer ? capacityBytes : 0,
                device: !!rawBuffer,
                disposed,
                vm,
            };
        },
        dispose(): void
        {
            if (disposed) return;
            disposed = true;
            if (holder)
            {
                const h = holder;

                holder = null;
                rawBuffer = null;
                h.release();
                if (device && typeof flushDeferredReleases === 'function') flushDeferredReleases(device);
            }
            space.dispose();
        },
    };

    return pageTable;
}

/** 页表页大小常量校验用（与 Phase 1 一致：512 项 × 8 B）。 */
export const VM_GPU_ENTRIES_PER_TABLE = VM_ENTRIES_PER_TABLE;
/** 页大小（4 KB，便于使用方引用，避免直接依赖 Phase 1 常量）。 */
export const VM_GPU_PAGE_SIZE = VM_PAGE_SIZE;
