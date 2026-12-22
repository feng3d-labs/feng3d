import { describe, expect, it } from 'vitest';
import {
    createVirtualAddressSpace,
    encodePteMeta,
    nextGeneration,
    VM_ENTRIES_PER_TABLE,
    VM_LEVELS,
    VM_PAGE_SHIFT,
    VM_PAGE_SIZE,
    VM_TABLE_PAGE_BYTES,
    VM_VA_BITS,
} from '../src/streaming/virtual-memory';
import { createVirtualAddressSpace as createVirtualAddressSpaceFromIndex } from '../src/index';

const VA_LIMIT = 2 ** VM_VA_BITS;
const L2_BOUNDARY = VM_ENTRIES_PER_TABLE * VM_PAGE_SIZE; // 2 MiB
const L1_BOUNDARY = VM_ENTRIES_PER_TABLE ** 2 * VM_PAGE_SIZE; // 1 GiB
const L0_BOUNDARY = VM_ENTRIES_PER_TABLE ** 3 * VM_PAGE_SIZE; // 512 GiB

/** 读取序列化页表中某条 PTE 的 target/meta（u32 little-endian）。 */
function readPte(space: ReturnType<typeof createVirtualAddressSpace>, va: number): { target: number; meta: number } | null
{
    const walk = space.walk(va);
    const leaf = walk.levels[VM_LEVELS - 1];
    const bytes = space.serializeTablePages();
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const base = leaf.tableIndex * VM_TABLE_PAGE_BYTES + leaf.entryIndex * 8;

    return { target: view.getUint32(base, true), meta: view.getUint32(base + 4, true) };
}

describe('@feng3d/virtual-mesh #1059 Phase F-B GPU 虚拟地址/多级页表 Phase 1', () =>
{
    it('常量/选项校验：默认统计、maxTables/rootPhysicalPage/VA/physicalPage/flags 非法输入拒绝', () =>
    {
        expect(VM_PAGE_SIZE).toBe(4096);
        expect(VM_PAGE_SHIFT).toBe(12);
        expect(VM_VA_BITS).toBe(48);
        expect(VM_LEVELS).toBe(4);
        expect(VM_ENTRIES_PER_TABLE).toBe(512);
        expect(VM_TABLE_PAGE_BYTES).toBe(4096);

        const space = createVirtualAddressSpace();

        expect(space.stats()).toEqual({
            tables: 1,
            leafMappings: 0,
            mappedPages: 0,
            intermediateTables: 0,
            maxTables: 4096,
            rootPhysicalPage: null,
        });
        expect(() => createVirtualAddressSpace({ maxTables: 0 })).toThrow('maxTables');
        expect(() => createVirtualAddressSpace({ maxTables: -1 })).toThrow('maxTables');
        expect(() => createVirtualAddressSpace({ maxTables: 1.5 })).toThrow('maxTables');
        expect(() => createVirtualAddressSpace({ rootPhysicalPage: -1 })).toThrow('physicalPage');
        expect(() => createVirtualAddressSpace({ rootPhysicalPage: 2 ** 32 })).toThrow('physicalPage');
        expect(createVirtualAddressSpace({ rootPhysicalPage: 0 }).stats().rootPhysicalPage).toBe(0);
        expect(createVirtualAddressSpace({ rootPhysicalPage: 7 }).stats().rootPhysicalPage).toBe(7);

        // 非法 VA
        expect(() => space.mapPage(1, 0)).toThrow('4 KB 对齐');
        expect(() => space.mapPage(-4096, 0)).toThrow('48-bit');
        expect(() => space.mapPage(VA_LIMIT, 0)).toThrow('48-bit');
        expect(() => space.mapPage(0.5, 0)).toThrow('整数');
        // 非法 physicalPage / flags
        expect(() => space.mapPage(0, -1)).toThrow('physicalPage');
        expect(() => space.mapPage(0, 2 ** 32)).toThrow('physicalPage');
        expect(() => space.mapPage(0, 1.25)).toThrow('physicalPage');
        expect(() => space.mapPage(0, 1, { read: 'yes' as unknown as boolean })).toThrow('布尔值');
        expect(() => space.translate(VA_LIMIT)).toThrow('48-bit');
        expect(() => space.translate(-1)).toThrow('48-bit');
        expect(() => space.translate(1.5)).toThrow('整数');
        expect(space.stats().tables).toBe(1);
    });

    it('映射/翻译/walk：页内偏移忽略、4 级索引一致、未映射返回 null/逐级 present=false', () =>
    {
        const space = createVirtualAddressSpace();
        const va = 0x1234_5000; // 对齐且 < 2^48
        const vpn = va / VM_PAGE_SIZE;

        space.mapPage(va, 42);
        expect(space.translate(va)).toBe(42);
        expect(space.translate(va + 0x123)).toBe(42);
        expect(space.translate(va + VM_PAGE_SIZE)).toBeNull();

        const walk = space.walk(va + 0xabc);
        const expectedIndices = [
            Math.floor(vpn / VM_ENTRIES_PER_TABLE ** 3) % VM_ENTRIES_PER_TABLE,
            Math.floor(vpn / VM_ENTRIES_PER_TABLE ** 2) % VM_ENTRIES_PER_TABLE,
            Math.floor(vpn / VM_ENTRIES_PER_TABLE) % VM_ENTRIES_PER_TABLE,
            vpn % VM_ENTRIES_PER_TABLE,
        ];

        expect(walk.va).toBe(va + 0xabc);
        expect(walk.vpn).toBe(vpn);
        expect(walk.offset).toBe(0xabc);
        expect(walk.physicalPage).toBe(42);
        expect(walk.levels).toHaveLength(4);
        expect(walk.levels.map((l) => l.entryIndex)).toEqual(expectedIndices);
        expect(walk.levels.map((l) => l.present)).toEqual([true, true, true, true]);
        expect(walk.levels[0].tableIndex).toBe(0);

        const miss = space.walk(L0_BOUNDARY);

        expect(miss.physicalPage).toBeNull();
        expect(miss.levels).toHaveLength(4);
        expect(miss.levels[0]).toEqual({ level: 0, tableIndex: 0, entryIndex: 1, present: false });
        expect(miss.levels.slice(1).map((l) => l.tableIndex)).toEqual([-1, -1, -1]);
        expect(miss.levels.map((l) => l.present)).toEqual([false, false, false, false]);
        expect(miss.offset).toBe(0);
    });

    it('重复映射抛错、remapPage 更新物理页/flags/generation（PTE 8B 布局位）', () =>
    {
        const space = createVirtualAddressSpace();
        const va = 0x2000;

        space.mapPage(va, 3);
        expect(() => space.mapPage(va, 4)).toThrow('已映射');
        expect(space.stats().mappedPages).toBe(1);

        space.mapPage(va + VM_PAGE_SIZE, 9, { read: true, write: false, pinned: true });
        expect(space.translate(va + VM_PAGE_SIZE)).toBe(9);
        let pte = readPte(space, va + VM_PAGE_SIZE);

        expect(pte).not.toBeNull();
        expect(pte!.target).toBe(9);
        // valid(1)|read(2)|pinned(8) = 11；write 关、generation=0
        expect(pte!.meta & 0xf).toBe(1 | 2 | 8);
        expect((pte!.meta >>> 8) & 0xffffff).toBe(0);

        space.remapPage(va, 7, { read: true, write: false, pinned: true });
        expect(space.translate(va)).toBe(7);
        pte = readPte(space, va);
        expect(pte!.target).toBe(7);
        expect(pte!.meta & 0xf).toBe(1 | 2 | 8);
        expect((pte!.meta >>> 8) & 0xffffff).toBe(1);

        space.remapPage(va, 8);
        expect(space.translate(va)).toBe(8);
        pte = readPte(space, va);
        expect(pte!.meta & 0xf).toBe(1 | 2 | 4); // 默认 read=true/write=true/pinned=false
        expect((pte!.meta >>> 8) & 0xffffff).toBe(2);
        expect(() => space.remapPage(0x4000, 1)).toThrow('未映射');
        expect(space.stats().mappedPages).toBe(2);
    });

    it('稀疏高地址/48-bit 边界：映射/解映射、unmap 不回收空表（Phase 1）', () =>
    {
        const space = createVirtualAddressSpace();
        const high = VA_LIMIT - VM_PAGE_SIZE;
        const low = L0_BOUNDARY; // i0=1

        space.mapPage(high, 5);
        space.mapPage(low, 6);
        expect(space.translate(high)).toBe(5);
        expect(space.translate(low)).toBe(6);
        expect(space.stats().mappedPages).toBe(2);
        // 两条路径各自 3 张表 + 根表 = 7
        expect(space.stats().tables).toBe(7);
        expect(space.stats().intermediateTables).toBe(6);

        const tablesBefore = space.stats().tables;
        expect(space.unmapPage(high)).toBe(true);
        expect(space.unmapPage(high)).toBe(false);
        expect(space.translate(high)).toBeNull();
        expect(space.stats().mappedPages).toBe(1);
        expect(space.stats().tables).toBe(tablesBefore); // Phase 1 不回收空表
        expect(space.walk(high).levels.map((l) => l.present)).toEqual([true, true, true, false]);

        expect(space.unmapPage(0x1000)).toBe(false);
    });

    it('跨页表边界按需分配：相邻页+0；2MiB/1GiB/512GiB 分别+1/+2/+3 张表', () =>
    {
        const space = createVirtualAddressSpace();

        space.mapPage(0, 10);
        expect(space.stats().tables).toBe(4); // root + L1 + L2 + L3
        space.mapPage(VM_PAGE_SIZE, 11); // 同一 L3 叶表
        expect(space.stats().tables).toBe(4);
        expect(space.translate(0)).toBe(10);
        expect(space.translate(VM_PAGE_SIZE)).toBe(11);

        space.mapPage(L2_BOUNDARY, 12);
        expect(space.stats().tables).toBe(5); // 只新增叶表
        space.mapPage(L1_BOUNDARY, 13);
        expect(space.stats().tables).toBe(7); // 新增 L2 + L3
        space.mapPage(L0_BOUNDARY, 14);
        expect(space.stats().tables).toBe(10); // 新增 L1 + L2 + L3
        expect(space.stats().mappedPages).toBe(5);
        expect(space.translate(L2_BOUNDARY)).toBe(12);
        expect(space.translate(L1_BOUNDARY)).toBe(13);
        expect(space.translate(L0_BOUNDARY)).toBe(14);
        expect(space.walk(L0_BOUNDARY).levels.map((l) => l.tableIndex).every((t) => t >= 0)).toBe(true);
    });

    it('maxTables 护栏与原子性：超限抛错不产生部分映射/部分新表，已有前缀仍可复用', () =>
    {
        const small = createVirtualAddressSpace({ maxTables: 2 });

        expect(() => small.mapPage(0, 0)).toThrow('maxTables'); // 需要 3 张新表
        expect(small.stats().tables).toBe(1);
        expect(small.stats().mappedPages).toBe(0);
        expect(small.translate(0)).toBeNull();

        const space = createVirtualAddressSpace({ maxTables: 4 });

        space.mapPage(0, 1);
        expect(space.stats().tables).toBe(4);
        expect(() => space.mapPage(L2_BOUNDARY, 2)).toThrow('maxTables'); // 需要 +1 张叶表
        expect(space.stats().tables).toBe(4);
        expect(space.stats().mappedPages).toBe(1);
        expect(space.translate(L2_BOUNDARY)).toBeNull();
        // 共享已有叶表的相邻页不需要新表，仍可映射
        space.mapPage(VM_PAGE_SIZE, 3);
        expect(space.translate(VM_PAGE_SIZE)).toBe(3);
        expect(space.stats().mappedPages).toBe(2);
        expect(space.stats().tables).toBe(4);
    });

    it('serializeTablePages：确定性、tables×4096 B、根表/叶表 PTE 8 B little-endian 对齐布局', () =>
    {
        const space = createVirtualAddressSpace();

        space.mapPage(0, 0x11223344, { read: true, write: false, pinned: true });
        space.mapPage(L2_BOUNDARY, 0x55667788);
        const a = space.serializeTablePages();
        const b = space.serializeTablePages();
        const stats = space.stats();

        expect(a).toEqual(b);
        expect(a.byteLength).toBe(stats.tables * VM_TABLE_PAGE_BYTES);
        expect(a.byteLength % VM_PAGE_SIZE).toBe(0);

        const view = new DataView(a.buffer, a.byteOffset, a.byteLength);
        // 根表索引 0 的第一个条目为指向 L1 的中间条目（target=L1 表索引 1，meta valid=1）
        expect(view.getUint32(0, true)).toBe(1);
        expect(view.getUint32(4, true)).toBe(1);
        // 叶 PTE 8B 布局
        const pte = readPte(space, 0);

        expect(pte!.target).toBe(0x11223344);
        expect(pte!.meta & 0xf).toBe(1 | 2 | 8);
        // 真正未映射槽（L3 叶表内相邻条目）8 B 全 0
        const unmappedWalk = space.walk(VM_PAGE_SIZE);
        const unmappedBase = unmappedWalk.levels[3].tableIndex * VM_TABLE_PAGE_BYTES + unmappedWalk.levels[3].entryIndex * 8;

        expect(unmappedWalk.levels[3].present).toBe(false);
        expect(view.getUint32(unmappedBase, true)).toBe(0);
        expect(view.getUint32(unmappedBase + 4, true)).toBe(0);

        // L2 边界页位于另一叶表，其叶 PTE 为已映射值
        const walk2 = space.walk(L2_BOUNDARY);
        const leafBase = walk2.levels[3].tableIndex * VM_TABLE_PAGE_BYTES + walk2.levels[3].entryIndex * 8;

        expect(view.getUint32(leafBase, true)).toBe(0x55667788);
    });

    it('unmap 清零 PTE 并允许重新映射（保留页表、generation 重置），walk/translate 一致', () =>
    {
        const space = createVirtualAddressSpace();
        const va = 0x1234_5000;

        space.mapPage(va, 21);
        space.remapPage(va, 22);
        const tablesAfterMap = space.stats().tables;

        expect(space.unmapPage(va)).toBe(true);
        expect(space.translate(va)).toBeNull();
        expect(space.walk(va).levels[3].present).toBe(false);
        const zeroed = readPte(space, va);

        expect(zeroed).toEqual({ target: 0, meta: 0 });
        expect(space.stats().tables).toBe(tablesAfterMap);
        expect(space.stats().mappedPages).toBe(0);

        space.mapPage(va, 23);
        expect(space.translate(va)).toBe(23);
        const pte = readPte(space, va);

        expect(pte!.target).toBe(23);
        expect((pte!.meta >>> 8) & 0xffffff).toBe(0);
        expect(space.stats().tables).toBe(tablesAfterMap);
        expect(space.stats().mappedPages).toBe(1);
    });

    it('rootPhysicalPage：Phase 1 仅校验/记录不分配物理页；stats 反映映射与上限', () =>
    {
        const space = createVirtualAddressSpace({ maxTables: 8, rootPhysicalPage: 9 });

        expect(space.stats().rootPhysicalPage).toBe(9);
        space.mapPage(0, 0);
        space.mapPage(VM_PAGE_SIZE, 1);
        const stats = space.stats();

        expect(stats.tables).toBe(4);
        expect(stats.leafMappings).toBe(2);
        expect(stats.mappedPages).toBe(2);
        expect(stats.intermediateTables).toBe(3);
        expect(stats.maxTables).toBe(8);
        expect(stats.rootPhysicalPage).toBe(9);
        expect(space.serializeTablePages().byteLength).toBe(4 * VM_TABLE_PAGE_BYTES);
    });

    it('dispose：幂等释放；释放后 map/remap/unmap/translate/walk/serialize/stats 抛错', () =>
    {
        const space = createVirtualAddressSpace();

        space.mapPage(0, 1);
        expect(() => space.dispose()).not.toThrow();
        expect(() => space.dispose()).not.toThrow();

        expect(() => space.mapPage(VM_PAGE_SIZE, 2)).toThrow('已释放');
        expect(() => space.remapPage(0, 2)).toThrow('已释放');
        expect(() => space.unmapPage(0)).toThrow('已释放');
        expect(() => space.translate(0)).toThrow('已释放');
        expect(() => space.walk(0)).toThrow('已释放');
        expect(() => space.serializeTablePages()).toThrow('已释放');
        expect(() => space.stats()).toThrow('已释放');
    });

    it('generation 24-bit 回绕：0xfffffe→0xffffff→0 且序列化 PTE meta bit8-31 同步回绕', () =>
    {
        const generations = [0xfffffe, nextGeneration(0xfffffe)];

        generations.push(nextGeneration(generations[1]));
        expect(generations).toEqual([0xfffffe, 0xffffff, 0]);
        expect(nextGeneration(0)).toBe(1);
        expect(generations.map((generation) => (encodePteMeta(true, true, false, generation) >>> 8) & 0xffffff)).toEqual([
            0xfffffe,
            0xffffff,
            0,
        ]);
        for (const generation of generations)
        {
            const meta = encodePteMeta(true, true, false, generation);

            expect(meta & 0xf).toBe(1 | 2 | 4);
            expect((meta >>> 8) & 0xffffff).toBe(generation);
            expect(meta & 0xf0).toBe(0); // bit4–7 保留 0
        }
        // serializeTablePages 与 encodePteMeta 使用同一 meta 编码
        const space = createVirtualAddressSpace();

        space.mapPage(0, 1);
        space.remapPage(0, 2);
        const pte = readPte(space, 0);

        expect(pte!.target).toBe(2);
        expect(pte!.meta).toBe(encodePteMeta(true, true, false, nextGeneration(0)));
    });

    it('src/index.ts 导出 smoke：createVirtualAddressSpace 可导入并完成映射/翻译/序列化', () =>
    {
        const space = createVirtualAddressSpaceFromIndex();
        const va = 0x2000;

        expect(typeof createVirtualAddressSpaceFromIndex).toBe('function');
        space.mapPage(va, 12);
        expect(space.translate(va)).toBe(12);
        space.remapPage(va, 13);
        expect(space.translate(va)).toBe(13);
        const pte = readPte(space, va);

        expect(pte).not.toBeNull();
        expect(pte!.target).toBe(13);
        expect((pte!.meta >>> 8) & 0xffffff).toBe(1);
        expect(space.stats().mappedPages).toBe(1);
    });
});
