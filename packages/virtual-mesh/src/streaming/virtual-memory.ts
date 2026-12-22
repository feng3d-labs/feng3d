/**
 * #1059 Phase F-B（Phase 1）：GPU 虚拟地址 / 多级页表纯逻辑规划层。
 *
 * 如实边界：WebGPU 无硬件虚拟内存/shader 不能任意解引用 GPU 指针；本模块是**软件管理**的
 * 4 KB 页、48-bit VA、4 级 × 9-bit 页表逻辑实现，只做映射/翻译/确定性页表序列化，不分配 GPU 物理内存。
 * Phase 2 才评估 GPU storage buffer 页表/TSL 查表微基准并与共享 4 KB 页池集成（见 docs/virtual-mesh-virtual-memory.md）。
 *
 * 遵循 AGENTS §3：工厂函数闭包（不用 class / this / `_` 前缀字段）。
 */

/** 页大小：4 KB。 */
export const VM_PAGE_SIZE = 4096;

/** 页内偏移位数（12）。 */
export const VM_PAGE_SHIFT = 12;

/** 虚拟地址总位数（48）。 */
export const VM_VA_BITS = 48;

/** 页表级数（4 级：L0 根 → L1 → L2 → L3 叶）。 */
export const VM_LEVELS = 4;

/** 每级页表条目数（9-bit，512 项）。 */
export const VM_ENTRIES_PER_TABLE = 512;

/** 每个页表页字节数（512 × 8 B = 4096 B）。 */
export const VM_TABLE_PAGE_BYTES = VM_ENTRIES_PER_TABLE * 8;

/** 48-bit VA 上界（开区间）。 */
const VM_VA_LIMIT = 2 ** VM_VA_BITS;

/** 物理页号 u32 上界（含）。 */
const VM_PAGE_NUMBER_MAX = 0xffffffff;

/** 单条 PTE 字节数（8 B：u32 target + u32 meta）。 */
const VM_PTE_BYTES = 8;

/** PTE meta 位：valid/read/write/pinned + generation（24-bit 左移 8 位）。 */
const PTE_VALID = 1;
const PTE_READ = 2;
const PTE_WRITE = 4;
const PTE_PINNED = 8;
const PTE_GENERATION_SHIFT = 8;
const PTE_GENERATION_MASK = 0xffffff;

/** 映射权限标志（只读）；缺省 read=true、write=true、pinned=false。 */
export interface VmMapFlags
{
    readonly read?: boolean;
    readonly write?: boolean;
    readonly pinned?: boolean;
}

/** 单条映射记录（只读）。 */
export interface VmMapping
{
    readonly va: number;
    readonly physicalPage: number;
    readonly flags: VmMapFlags;
}

/** walk 的逐级结果。 */
export interface VmWalkLevel
{
    readonly level: number;
    readonly tableIndex: number;
    readonly entryIndex: number;
    readonly present: boolean;
}

/** walk 完整结果。 */
export interface VmWalkResult
{
    readonly va: number;
    readonly vpn: number;
    readonly offset: number;
    readonly physicalPage: number | null;
    readonly levels: readonly VmWalkLevel[];
}

/** 页表统计。 */
export interface VmStats
{
    /** 页表页总数（含根表）。 */
    readonly tables: number;
    /** 有效叶映射数。 */
    readonly leafMappings: number;
    /** 已映射物理页数（与 leafMappings 同值，保留明确命名）。 */
    readonly mappedPages: number;
    /** 中间页表数（tables - 1；Phase 1 不回收空表）。 */
    readonly intermediateTables: number;
    /** 页表页上限。 */
    readonly maxTables: number;
    /** 可选根页表物理页号（Phase 1 只校验/记录，不分配物理页；未设置 null）。 */
    readonly rootPhysicalPage: number | null;
}

/** 虚拟地址空间工厂返回的只读行为契约。 */
export interface VirtualAddressSpace
{
    /** 映射一页（VA 需 4 KB 对齐且未映射；重复映射抛错）。 */
    mapPage(va: number, physicalPage: number, flags?: VmMapFlags): void;
    /** 重映射已映射页（更新 physicalPage/flags 并 generation++；未映射抛错）。 */
    remapPage(va: number, physicalPage: number, flags?: VmMapFlags): void;
    /** 解除映射；返回是否存在有效映射。Phase 1 不回收空页表（compact 留 Phase 2）。 */
    unmapPage(va: number): boolean;
    /** 翻译 VA（页内偏移忽略）为物理页号；未映射返回 null。 */
    translate(va: number): number | null;
    /** 返回逐级 walk 结果（调试/测试用）。 */
    walk(va: number): VmWalkResult;
    /** 输出确定性的页表页字节（tables × 4096 B，每项 8 B little-endian；根表索引 0）。 */
    serializeTablePages(): Uint8Array;
    /** 返回页表统计。 */
    stats(): VmStats;
    /** 释放闭包状态（幂等；释放后其它操作抛错）。 */
    dispose(): void;
}

/** 内部条目（仅本模块使用）。 */
interface VmTableEntry
{
    valid: boolean;
    /** 内部表：子页表索引；叶表：物理页号。 */
    target: number;
    read: boolean;
    write: boolean;
    pinned: boolean;
    generation: number;
    leaf: boolean;
}

/** 内部页表页。 */
interface VmTable
{
    level: number;
    entries: Array<VmTableEntry | null>;
}

/** 校验并归一化 VA（必须是 48-bit 内整数且 4 KB 对齐）。 */
function normalizePageVa(va: number, label: string): void
{
    if (!Number.isInteger(va)) throw new Error(`${label} 必须是整数`);
    if (va < 0 || va >= VM_VA_LIMIT) throw new Error(`${label} 超出 48-bit 范围`);
    if (va % VM_PAGE_SIZE !== 0) throw new Error(`${label} 必须按 4 KB 对齐`);
}

/** 校验任意 VA（translate/walk 用：48-bit 内整数，允许页内偏移）。 */
function validateAddress(va: number): void
{
    if (!Number.isInteger(va)) throw new Error('VA 必须是整数');
    if (va < 0 || va >= VM_VA_LIMIT) throw new Error('VA 超出 48-bit 范围');
}

/** 校验物理页号（u32 整数）。 */
function validatePhysicalPage(physicalPage: number): void
{
    if (!Number.isInteger(physicalPage) || physicalPage < 0 || physicalPage > VM_PAGE_NUMBER_MAX)
    {
        throw new Error('physicalPage 必须是 0..4294967295 的整数');
    }
}

/** 归一化 flags（缺省 read=true、write=true、pinned=false；非布尔值抛错）。 */
function normalizeFlags(flags: VmMapFlags | undefined): { read: boolean; write: boolean; pinned: boolean }
{
    const read = flags?.read ?? true;
    const write = flags?.write ?? true;
    const pinned = flags?.pinned ?? false;

    if (typeof read !== 'boolean' || typeof write !== 'boolean' || typeof pinned !== 'boolean')
    {
        throw new Error('VmMapFlags 字段必须是布尔值');
    }

    return { read, write, pinned };
}

/** 24-bit generation 自增（0xffffff → 0 回绕）。 */
export function nextGeneration(generation: number): number
{
    return (generation + 1) & PTE_GENERATION_MASK;
}

/** 编码 PTE meta（bit0 valid、bit1 read、bit2 write、bit3 pinned、bit4–7 保留 0、bit8–31 generation）。 */
export function encodePteMeta(read: boolean, write: boolean, pinned: boolean, generation: number): number
{
    let meta = PTE_VALID;

    if (read) meta |= PTE_READ;
    if (write) meta |= PTE_WRITE;
    if (pinned) meta |= PTE_PINNED;
    meta |= (generation & PTE_GENERATION_MASK) << PTE_GENERATION_SHIFT;

    return meta >>> 0;
}

/** 拆分 48-bit VA 为 4 级页表索引（L0..L3，高位到低位）。 */
function splitVaIndices(vpn: number): [number, number, number, number]
{
    const i3 = vpn % VM_ENTRIES_PER_TABLE;
    const i2 = Math.floor(vpn / VM_ENTRIES_PER_TABLE) % VM_ENTRIES_PER_TABLE;
    const i1 = Math.floor(vpn / (VM_ENTRIES_PER_TABLE ** 2)) % VM_ENTRIES_PER_TABLE;
    const i0 = Math.floor(vpn / (VM_ENTRIES_PER_TABLE ** 3)) % VM_ENTRIES_PER_TABLE;

    return [i0, i1, i2, i3];
}

/**
 * 创建软件虚拟地址空间（4 KB 页 / 48-bit VA / 4 级 × 9-bit 页表）。
 *
 * Phase 1 Q-2：`rootPhysicalPage` 仅校验（0..2^32-1 整数）并记录于 stats，供 Phase 2 GPU 根表上传预留；
 * Phase 1 不分配/占用物理页。Q-1：`remapPage` 已在本阶段提供；空页表回收 `compact` 明确留 Phase 2。
 *
 * @param options `maxTables` 默认 4096 页表页（16 MiB 元数据）；`rootPhysicalPage` 可选根表物理页号
 * @returns 只读行为的虚拟地址空间对象
 */
export function createVirtualAddressSpace(options?: { maxTables?: number; rootPhysicalPage?: number }): VirtualAddressSpace
{
    const maxTables = options?.maxTables ?? 4096;

    if (!Number.isInteger(maxTables) || maxTables < 1)
    {
        throw new Error('maxTables 必须是 >=1 的整数');
    }

    const rootPhysicalPage = options?.rootPhysicalPage;

    if (rootPhysicalPage !== undefined)
    {
        validatePhysicalPage(rootPhysicalPage);
    }

    let disposed = false;
    let mappedPages = 0;
    const tables: VmTable[] = [];

    const createTable = (level: number): number =>
    {
        if (tables.length >= maxTables)
        {
            throw new Error(`页表页数量超过上限 maxTables=${maxTables}`);
        }
        tables.push({ level, entries: new Array<VmTableEntry | null>(VM_ENTRIES_PER_TABLE).fill(null) });

        return tables.length - 1;
    };
    // 根表始终为索引 0（level 0）
    createTable(0);

    const assertAlive = (): void =>
    {
        if (disposed) throw new Error('VirtualAddressSpace 已释放');
    };

    /** 计算从根到叶需要新建的页表数（不分配）。 */
    const countNeededTables = (indices: readonly number[]): number =>
    {
        let tableIndex = 0;
        let needed = 0;

        for (let level = 0; level < VM_LEVELS - 1; level++)
        {
            const entry = tables[tableIndex].entries[indices[level]];

            if (!entry || !entry.valid)
            {
                // 该级及以下每级都需新表
                return needed + (VM_LEVELS - 1 - level);
            }
            tableIndex = entry.target;
        }

        return needed;
    };

    /** 确保 L0..L2 中间页表路径存在，返回叶页表索引。 */
    const ensureLeafTable = (indices: readonly number[]): number =>
    {
        let tableIndex = 0;

        for (let level = 0; level < VM_LEVELS - 1; level++)
        {
            const entryIndex = indices[level];
            const entry = tables[tableIndex].entries[entryIndex];

            if (entry && entry.valid)
            {
                tableIndex = entry.target;
                continue;
            }
            const childIndex = createTable(level + 1);

            tables[tableIndex].entries[entryIndex] = {
                valid: true,
                target: childIndex,
                read: false,
                write: false,
                pinned: false,
                generation: 0,
                leaf: false,
            };
            tableIndex = childIndex;
        }

        return tableIndex;
    };

    /** 定位叶条目（不创建）。 */
    const findLeaf = (indices: readonly number[]): { tableIndex: number; entry: VmTableEntry | null } =>
    {
        let tableIndex = 0;

        for (let level = 0; level < VM_LEVELS - 1; level++)
        {
            const entry = tables[tableIndex].entries[indices[level]];

            if (!entry || !entry.valid) return { tableIndex: -1, entry: null };
            tableIndex = entry.target;
        }

        return { tableIndex, entry: tables[tableIndex].entries[indices[VM_LEVELS - 1]] };
    };

    const space: VirtualAddressSpace = {
        mapPage(va: number, physicalPage: number, flags?: VmMapFlags): void
        {
            assertAlive();
            normalizePageVa(va, 'VA');
            validatePhysicalPage(physicalPage);
            const normalized = normalizeFlags(flags);
            const vpn = Math.floor(va / VM_PAGE_SIZE);
            const indices = splitVaIndices(vpn);
            const existing = findLeaf(indices);

            if (existing.entry && existing.entry.valid)
            {
                throw new Error(`VA 0x${va.toString(16)} 已映射；如需更新请用 remapPage`);
            }
            const needed = countNeededTables(indices);

            if (tables.length + needed > maxTables)
            {
                throw new Error(`页表页数量超过上限 maxTables=${maxTables}`);
            }
            const leafTable = ensureLeafTable(indices);

            tables[leafTable].entries[indices[VM_LEVELS - 1]] = {
                valid: true,
                target: physicalPage,
                read: normalized.read,
                write: normalized.write,
                pinned: normalized.pinned,
                generation: 0,
                leaf: true,
            };
            mappedPages++;
        },
        remapPage(va: number, physicalPage: number, flags?: VmMapFlags): void
        {
            assertAlive();
            normalizePageVa(va, 'VA');
            validatePhysicalPage(physicalPage);
            const normalized = normalizeFlags(flags);
            const vpn = Math.floor(va / VM_PAGE_SIZE);
            const indices = splitVaIndices(vpn);
            const existing = findLeaf(indices);

            if (!existing.entry || !existing.entry.valid)
            {
                throw new Error(`VA 0x${va.toString(16)} 未映射，无法 remapPage`);
            }
            existing.entry.target = physicalPage;
            existing.entry.read = normalized.read;
            existing.entry.write = normalized.write;
            existing.entry.pinned = normalized.pinned;
            existing.entry.generation = nextGeneration(existing.entry.generation);
        },
        unmapPage(va: number): boolean
        {
            assertAlive();
            normalizePageVa(va, 'VA');
            const vpn = Math.floor(va / VM_PAGE_SIZE);
            const indices = splitVaIndices(vpn);
            const existing = findLeaf(indices);

            if (!existing.entry || !existing.entry.valid) return false;
            tables[existing.tableIndex].entries[indices[VM_LEVELS - 1]] = null;
            mappedPages--;

            return true;
        },
        translate(va: number): number | null
        {
            assertAlive();
            validateAddress(va);
            const vpn = Math.floor(va / VM_PAGE_SIZE);
            const indices = splitVaIndices(vpn);
            const existing = findLeaf(indices);

            return existing.entry && existing.entry.valid ? existing.entry.target : null;
        },
        walk(va: number): VmWalkResult
        {
            assertAlive();
            validateAddress(va);
            const vpn = Math.floor(va / VM_PAGE_SIZE);
            const offset = va - vpn * VM_PAGE_SIZE;
            const indices = splitVaIndices(vpn);
            const levels: VmWalkLevel[] = [];
            let tableIndex = 0;
            let physicalPage: number | null = null;
            let alivePath = true;

            for (let level = 0; level < VM_LEVELS; level++)
            {
                const entryIndex = indices[level];

                if (!alivePath)
                {
                    levels.push({ level, tableIndex: -1, entryIndex, present: false });
                    continue;
                }
                const entry = tables[tableIndex].entries[entryIndex];
                const present = !!entry && entry.valid;

                levels.push({ level, tableIndex, entryIndex, present });
                if (!present)
                {
                    alivePath = false;
                    continue;
                }
                if (level === VM_LEVELS - 1)
                {
                    physicalPage = entry.target;
                }
                else
                {
                    tableIndex = entry.target;
                }
            }

            return { va, vpn, offset, physicalPage, levels };
        },
        serializeTablePages(): Uint8Array
        {
            assertAlive();
            const out = new Uint8Array(tables.length * VM_TABLE_PAGE_BYTES);
            const view = new DataView(out.buffer);

            for (let t = 0; t < tables.length; t++)
            {
                const table = tables[t];
                const tableBase = t * VM_TABLE_PAGE_BYTES;

                for (let e = 0; e < VM_ENTRIES_PER_TABLE; e++)
                {
                    const entry = table.entries[e];

                    if (!entry || !entry.valid) continue;
                    const base = tableBase + e * VM_PTE_BYTES;
                    const meta = encodePteMeta(entry.read, entry.write, entry.pinned, entry.generation);

                    view.setUint32(base, entry.target >>> 0, true);
                    view.setUint32(base + 4, meta, true);
                }
            }

            return out;
        },
        stats(): VmStats
        {
            assertAlive();

            return {
                tables: tables.length,
                leafMappings: mappedPages,
                mappedPages,
                intermediateTables: Math.max(0, tables.length - 1),
                maxTables,
                rootPhysicalPage: rootPhysicalPage ?? null,
            };
        },
        dispose(): void
        {
            if (disposed) return;
            disposed = true;
            mappedPages = 0;
            tables.length = 0;
        },
    };

    return space;
}
