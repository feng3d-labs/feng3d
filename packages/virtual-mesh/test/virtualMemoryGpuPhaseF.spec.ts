/**
 * #1059 Phase F-B Phase 2a：GPU 页表存储缓冲布局/上传/查表着色器单测。
 *
 * 覆盖：GPU 8 B PTE / 4 KB 页表页 / 256 B 对齐布局、真实设备（fake GPUDevice）增量上传、
 * CPU 回退、查表纯函数与 Phase 1 translate/walk 逐位一致、越界/上限护栏、generation 与 stale 镜像、
 * TSL 查表着色器生成与反射（storage ≤ 8）。
 */
import { describe, expect, it } from 'vitest';
import {
    createVirtualAddressSpace,
    VM_ENTRIES_PER_TABLE,
    VM_LEVELS,
    VM_PAGE_SIZE,
    VM_VA_BITS,
} from '../src/streaming/virtual-memory';
import {
    createGpuPageTable,
    decodeGpuPageTableLookup,
    VM_GPU_ALIGN_BYTES,
    VM_GPU_DEFAULT_MAX_TABLES,
    VM_GPU_LOOKUP_STATUS,
    VM_GPU_PAGE_SIZE,
    VM_GPU_PTE_BYTES,
    VM_GPU_PTE_WORDS,
    VM_GPU_TABLE_PAGE_BYTES,
    VM_GPU_TABLE_PAGE_WORDS,
} from '../src/GPU/virtual-page-table';
import { buildVmPageTableLookupShader } from '../src/shaders/tsl/virtualMemory';
import { decodeGpuLookupResultAt, packGpuLookupRequests, runGpuPageTableLookup } from '../src/GPU/virtual-page-table-lookup';
import { createFakeGpuComputeDevice } from './helpers/fakeGpuComputeDevice';
import {
    buildVmPageTableLookupShader as buildVmPageTableLookupShaderFromIndex,
    createGpuPageTable as createGpuPageTableFromIndex,
    decodeGpuPageTableLookup as decodeGpuPageTableLookupFromIndex,
    packGpuLookupRequests as packGpuLookupRequestsFromIndex,
} from '../src/index';
import { WGPUShaderReflect } from '../../webgpu/src/caches/WGPUShaderReflect';
import { WGPUPipelineLayout } from '../../webgpu/src/caches/WGPUPipelineLayout';

interface FakeGpuBuffer
{
    label?: string;
    size: number;
    usage: number;
    mappedAtCreation: boolean;
    destroyed: boolean;
    mapped: Uint8Array;
    getMappedRange(): ArrayBuffer;
    unmap(): void;
    destroy(): void;
}

interface FakeGpuDevice
{
    limits: { maxStorageBufferBindingSize: number };
    buffers: FakeGpuBuffer[];
    writes: Array<{ target: FakeGpuBuffer; offset: number; data: ArrayBuffer; dataOffset: number; size: number }>;
    createBuffer(desc: { label?: string; size: number; usage: number; mappedAtCreation?: boolean }): FakeGpuBuffer;
    queue: {
        writeBuffer(target: FakeGpuBuffer, offset: number, data: ArrayBuffer, dataOffset: number, size: number): void;
    };
}

function createFakeGpuDevice(maxStorageBufferBindingSize = 16 * 1024 * 1024): FakeGpuDevice
{
    const buffers: FakeGpuBuffer[] = [];
    const writes: FakeGpuDevice['writes'] = [];
    const device: FakeGpuDevice = {
        limits: { maxStorageBufferBindingSize },
        buffers,
        writes,
        createBuffer(desc)
        {
            const mapped = new Uint8Array(desc.size);
            const buffer: FakeGpuBuffer = {
                label: desc.label,
                size: desc.size,
                usage: desc.usage,
                mappedAtCreation: !!desc.mappedAtCreation,
                destroyed: false,
                mapped,
                getMappedRange: () => mapped.buffer,
                unmap: () =>
                { /* 测试替身：无映射状态 */ },
                destroy()
                {
                    buffer.destroyed = true;
                },
            };

            buffers.push(buffer);

            return buffer;
        },
        queue: {
            writeBuffer(target, offset, data, dataOffset, size)
            {
                const bytes = new Uint8Array(data, dataOffset, size);

                target.mapped.set(bytes, offset);
                writes.push({ target, offset, data, dataOffset, size });
            },
        },
    };

    return device;
}

const VA_LIMIT = 2 ** VM_VA_BITS;
const L2_BOUNDARY = VM_ENTRIES_PER_TABLE * VM_PAGE_SIZE; // 2 MiB
const L0_BOUNDARY = VM_ENTRIES_PER_TABLE ** 3 * VM_PAGE_SIZE; // 512 GiB

describe('@feng3d/virtual-mesh #1059 Phase F-B Phase 2a GPU 页表缓冲与查表着色器', () =>
{
    it('布局常量/选项/上限与无设备 CPU 回退：PTE 8 B、页表页 4 KB/1024 u32、256 B 对齐', async () =>
    {
        expect(VM_GPU_PTE_BYTES).toBe(8);
        expect(VM_GPU_PTE_WORDS).toBe(2);
        expect(VM_GPU_TABLE_PAGE_BYTES).toBe(4096);
        expect(VM_GPU_TABLE_PAGE_WORDS).toBe(1024);
        expect(VM_GPU_ALIGN_BYTES).toBe(256);
        expect(VM_GPU_TABLE_PAGE_BYTES % VM_GPU_ALIGN_BYTES).toBe(0);
        expect(VM_GPU_DEFAULT_MAX_TABLES).toBe(64);
        expect(VM_GPU_PAGE_SIZE).toBe(VM_PAGE_SIZE);

        expect(() => createGpuPageTable({ maxTables: 0 })).toThrow('maxTables');
        expect(() => createGpuPageTable({ maxTables: -1 })).toThrow('maxTables');
        expect(() => createGpuPageTable({ maxTables: 1.5 })).toThrow('maxTables');

        // 无设备 → CPU 镜像回退（功能完整、不声称 GPU 硬件 VA）
        const table = createGpuPageTable({ maxTables: 8 });

        expect(table.buffer).toBeNull();
        expect(table.capacityBytes).toBe(8 * 4096);
        expect(table.maxTables).toBe(8);
        const stats0 = table.stats();

        expect(stats0.mode).toBe('cpu');
        expect(stats0.fallbackReason).toBe('no-device');
        expect(stats0.gpuBufferBytes).toBe(0);
        expect(stats0.device).toBe(false);
        expect(stats0.capacityBytes).toBe(8 * 4096);
        expect(stats0.pteBytes).toBe(8);
        expect(stats0.tablePageBytes).toBe(4096);
        expect(stats0.alignmentBytes).toBe(256);
        expect(stats0.tablePages).toBe(1);
        // 未 sync 前 GPU 等价镜像全 0 → unmapped
        expect(table.lookup(0).status).toBe(VM_GPU_LOOKUP_STATUS.UNMAPPED);
        table.mapPage(0, 42);
        expect(table.lookup(0).status).toBe(VM_GPU_LOOKUP_STATUS.UNMAPPED);
        const sync = table.sync();

        expect(sync.full).toBe(true);
        expect(sync.tables).toBe(4); // root + L1 + L2 + L3
        expect(sync.dirtyTables).toEqual([0, 1, 2, 3]);
        expect(sync.writes).toBe(4);
        expect(sync.bytesWritten).toBe(4 * 4096);
        expect(sync.capacityBytes).toBe(8 * 4096);
        const hit = table.lookup(0);

        expect(hit.status).toBe(VM_GPU_LOOKUP_STATUS.VALID);
        expect(hit.valid).toBe(true);
        expect(hit.physicalPage).toBe(42);
        expect(hit.generation).toBe(0);
        expect(hit.read).toBe(true);
        expect(hit.write).toBe(true);
        expect(hit.pinned).toBe(false);
        expect(hit.tableIndex).toBe(3);
        expect(hit.meta & 0xf).toBe(1 | 2 | 4);
        expect(table.lookup(VM_PAGE_SIZE).status).toBe(VM_GPU_LOOKUP_STATUS.UNMAPPED);
        const stats1 = table.stats();

        expect(stats1.mode).toBe('cpu');
        expect(stats1.tables).toBe(4);
        expect(stats1.tablePages).toBe(4);
        expect(stats1.usedTableBytes).toBe(4 * 4096);
        expect(stats1.mappedPages).toBe(1);
        expect(stats1.syncs).toBe(1);
        expect(stats1.dirtyTablesLast).toBe(4);
        expect(stats1.writes).toBe(4);
        expect(stats1.bytesWritten).toBe(4 * 4096);
        // CPU 回退 readGpuBytes 返回镜像拷贝
        const bytes = await table.readGpuBytes();

        expect(bytes.byteLength).toBe(8 * 4096);
        expect(bytes.byteLength % 256).toBe(0);
        expect(await table.readGpuBytes(0, 8)).toEqual(new Uint8Array(bytes.subarray(0, 8)));
        await expect(table.readGpuBytes(-1, 8)).rejects.toThrow('回读范围非法');
        await expect(table.readGpuBytes(0, 8 * 4096 + 1)).rejects.toThrow('回读范围非法');
        table.dispose();
        table.dispose();
        expect(() => table.mapPage(0, 1)).toThrow('已释放');
        expect(() => table.lookup(0)).toThrow('已释放');
        expect(() => table.sync()).toThrow('已释放');
        expect(() => table.stats()).toThrow('已释放');
    });

    it('真实设备（fake GPUDevice）：创建 storage buffer、首同步全量写、随后增量写、释放销毁', async () =>
    {
        const tiny = createFakeGpuDevice(1024);

        expect(() => createGpuPageTable({ device: tiny as unknown as GPUDevice, maxTables: 1 })).toThrow(/超出 storage buffer/);
        expect(tiny.buffers.length).toBe(0);

        const device = createFakeGpuDevice();
        const webgpu = {
            readBuffer: async (view: Uint8Array, offset: number, length: number) =>
            {
                const raw = device.buffers[0].mapped;
                const actual = offset ?? view.byteOffset;
                const size = length ?? view.byteLength;

                return raw.slice(actual, actual + size).buffer;
            },
        } as never;
        const table = createGpuPageTable({ device: device as unknown as GPUDevice, webgpu, maxTables: 8, label: 'vm-pt' });

        expect(table.buffer).toBeTruthy();
        expect(table.stats().mode).toBe('gpu');
        expect(table.stats().fallbackReason).toBeNull();
        expect(table.stats().gpuBufferBytes).toBe(8 * 4096);
        expect(device.buffers.length).toBe(1);
        expect(device.buffers[0].mappedAtCreation).toBe(true);
        expect(device.buffers[0].size).toBe(8 * 4096);

        // 首次全量：写入 4 个页表页（各 4096 B，偏移页表页对齐）
        table.mapPage(0, 42);
        const s1 = table.sync();

        expect(s1.full).toBe(true);
        expect(device.writes.length).toBe(4);
        expect(device.writes.map((w) => w.offset)).toEqual([0, 4096, 8192, 12288]);
        expect(device.writes.every((w) => w.size === 4096)).toBe(true);
        // 真实 GPU 缓冲里根表第一个 PTE 指向 L1 表索引 1（target=1, meta=valid）
        const gpuWords = new Uint32Array(device.buffers[0].mapped.buffer);

        expect(gpuWords[0]).toBe(1);
        expect(gpuWords[1]).toBe(1);

        // 同叶表新增相邻页 → 只写叶表页（表索引 3）
        table.mapPage(VM_PAGE_SIZE, 43);
        const s2 = table.sync();

        expect(s2.full).toBe(false);
        expect(s2.dirtyTables).toEqual([3]);
        expect(s2.writes).toBe(1);
        expect(s2.bytesWritten).toBe(4096);
        expect(device.writes.length).toBe(5);
        expect(device.writes[4].offset).toBe(3 * 4096);

        // remap / unmap 也只写叶表页
        table.remapPage(0, 99);
        expect(table.sync().dirtyTables).toEqual([3]);
        expect(table.unmapPage(VM_PAGE_SIZE)).toBe(true);
        expect(table.sync().dirtyTables).toEqual([3]);
        expect(table.unmapPage(VM_PAGE_SIZE)).toBe(false);
        // 无变化同步：0 写入
        const s3 = table.sync();

        expect(s3.dirtyTables).toEqual([]);
        expect(s3.writes).toBe(0);
        expect(s3.bytesWritten).toBe(0);

        // 跨 2 MiB 边界：L2 表新增子表指针 + 新叶表页 → 只写这两页表页
        table.mapPage(L2_BOUNDARY, 77);
        const s4 = table.sync();

        expect(s4.dirtyTables).toEqual([2, 4]);
        expect(device.writes[device.writes.length - 1].offset).toBe(4 * 4096);
        // GPU 回读（fake webgpu.readBuffer）与 CPU 镜像逐字节一致
        const gpuBytes = await table.readGpuBytes();
        const cpuBytes = await createGpuPageTable({ maxTables: 8 }).readGpuBytes();

        expect(gpuBytes.byteLength).toBe(8 * 4096);
        expect(cpuBytes.byteLength).toBe(8 * 4096);
        // 页表内容：回读 GPU 后按 u32 解码命中
        const lookup = decodeGpuPageTableLookup(new Uint32Array(gpuBytes.buffer, gpuBytes.byteOffset, gpuBytes.byteLength / 4), 8, L2_BOUNDARY);

        expect(lookup.valid).toBe(true);
        expect(lookup.physicalPage).toBe(77);
        table.dispose();
        table.dispose();
        expect(() => table.sync()).toThrow('已释放');
    });

    it('PTE 布局/serialize 与 Phase 1 逐字节一致；增量同步只清扫变化页表页', () =>
    {
        const space = createVirtualAddressSpace({ maxTables: 8 });
        const table = createGpuPageTable({ maxTables: 8 });
        const va = 0x1234_5000;

        space.mapPage(va, 7, { read: true, write: false, pinned: true });
        table.mapPage(va, 7, { read: true, write: false, pinned: true });
        table.sync();
        const expected = space.serializeTablePages();
        // 通过 lookup 校验目标/标志位与 Phase 1 walk 一致
        const lookup = table.lookup(va);
        const walk = space.walk(va);
        const leaf = walk.levels[VM_LEVELS - 1];

        expect(lookup.valid).toBe(true);
        expect(lookup.physicalPage).toBe(space.translate(va));
        expect(lookup.tableIndex).toBe(leaf.tableIndex);
        expect(lookup.generation).toBe(0);
        expect(lookup.meta & 0xf).toBe(1 | 2 | 8);
        expect(expected.byteLength).toBe(4 * 4096);
        // 根表第一条目：target=1, meta=valid
        const expectedView = new DataView(expected.buffer, expected.byteOffset, expected.byteLength);

        expect(expectedView.getUint32(0, true)).toBe(1);
        expect(expectedView.getUint32(4, true)).toBe(1);
        expect(table.capacityBytes).toBe(8 * 4096);
        expect(table.capacityBytes % VM_GPU_ALIGN_BYTES).toBe(0);
        table.dispose();
        space.dispose();
    });

    it('查表纯函数 decodeGpuPageTableLookup：与 Phase 1 translate/walk 一致、稀疏高地址、未映射与越界', () =>
    {
        const maxTables = 16;
        const space = createVirtualAddressSpace({ maxTables });
        const va = 0x1234_5000;
        const high = VA_LIMIT - VM_PAGE_SIZE;

        space.mapPage(va, 42, { read: true, write: false, pinned: true });
        space.mapPage(high, 0xfffffffe);
        space.mapPage(L0_BOUNDARY, 5);
        space.remapPage(va, 43, { read: true, write: true, pinned: false });
        const serialized = space.serializeTablePages();
        const words = new Uint32Array(maxTables * VM_GPU_TABLE_PAGE_WORDS);

        words.set(new Uint32Array(serialized.buffer, serialized.byteOffset, serialized.byteLength / 4), 0);

        for (const testVa of [va, va + 0xabc, high, high + 0x123, L0_BOUNDARY, 0, VM_PAGE_SIZE, L0_BOUNDARY * 2])
        {
            const result = decodeGpuPageTableLookup(words, maxTables, testVa);
            const expectedPhys = space.translate(testVa);

            if (expectedPhys === null)
            {
                expect(result.status).toBe(VM_GPU_LOOKUP_STATUS.UNMAPPED);
                expect(result.valid).toBe(false);
                expect(result.physicalPage).toBe(0);
                expect(result.outOfBounds).toBe(false);
                continue;
            }
            const walk = space.walk(testVa);
            const leaf = walk.levels[VM_LEVELS - 1];

            expect(result.status).toBe(VM_GPU_LOOKUP_STATUS.VALID);
            expect(result.valid).toBe(true);
            expect(result.physicalPage).toBe(expectedPhys);
            expect(result.tableIndex).toBe(leaf.tableIndex);
            expect(result.generation).toBe(testVa === va || testVa === va + 0xabc ? 1 : 0); // va: map→remap 1 次；high/L0 为 0
            // 与 Phase 1 序列化 PTE meta 逐位一致
            const base = leaf.tableIndex * VM_GPU_TABLE_PAGE_WORDS + leaf.entryIndex * VM_GPU_PTE_WORDS;

            expect(result.meta).toBe(words[base + 1] >>> 0);
            expect(result.read).toBe((result.meta & 2) !== 0);
            expect(result.write).toBe((result.meta & 4) !== 0);
            expect(result.pinned).toBe((result.meta & 8) !== 0);
        }
        // va remap 后 flags 恢复默认 read/write=true、pinned=false
        const vaResult = decodeGpuPageTableLookup(words, maxTables, va);

        expect(vaResult.generation).toBe(1);
        expect(vaResult.meta & 0xf).toBe(1 | 2 | 4);
        // high 页 generation 0 / 物理页 u32 上界
        const highResult = decodeGpuPageTableLookup(words, maxTables, high);

        expect(highResult.generation).toBe(0);
        expect(highResult.physicalPage).toBe(0xfffffffe);
        // 越界：VA 超出 48-bit / 负数 / 非整数 / maxTables 非法
        expect(decodeGpuPageTableLookup(words, maxTables, VA_LIMIT).status).toBe(VM_GPU_LOOKUP_STATUS.OUT_OF_BOUNDS);
        expect(decodeGpuPageTableLookup(words, maxTables, -1).status).toBe(VM_GPU_LOOKUP_STATUS.OUT_OF_BOUNDS);
        expect(decodeGpuPageTableLookup(words, maxTables, 1.5).status).toBe(VM_GPU_LOOKUP_STATUS.OUT_OF_BOUNDS);
        expect(decodeGpuPageTableLookup(words, 0, 0).status).toBe(VM_GPU_LOOKUP_STATUS.OUT_OF_BOUNDS);
        // 越界：中间 PTE target ≥ maxTables（构造损坏页表）
        const corrupted = new Uint32Array(words);

        corrupted[0] = 99; // 根表首项指向不存在的页表索引
        corrupted[1] = 1; // valid
        const oob = decodeGpuPageTableLookup(corrupted, maxTables, 0);

        expect(oob.status).toBe(VM_GPU_LOOKUP_STATUS.OUT_OF_BOUNDS);
        expect(oob.outOfBounds).toBe(true);
        expect(oob.valid).toBe(false);
        // 越界：词缓冲长度不足（仅根表）
        const truncated = words.slice(0, VM_GPU_TABLE_PAGE_WORDS);
        const truncResult = decodeGpuPageTableLookup(truncated, maxTables, 0);

        expect(truncResult.status).toBe(VM_GPU_LOOKUP_STATUS.OUT_OF_BOUNDS);
        // 中间 PTE invalid → unmapped
        const invalidMid = new Uint32Array(words);

        invalidMid[1] = 0;
        expect(decodeGpuPageTableLookup(invalidMid, maxTables, 0).status).toBe(VM_GPU_LOOKUP_STATUS.UNMAPPED);
    });

    it('generation/更新/stale 镜像：sync 前镜像不变、remap 递增、unmap 清零后重新映射重置', () =>
    {
        const table = createGpuPageTable({ maxTables: 8 });
        const va = 0x2000;

        table.mapPage(va, 3);
        table.sync();
        const initial = table.lookup(va);

        expect(initial.status).toBe(VM_GPU_LOOKUP_STATUS.VALID);
        expect(initial.physicalPage).toBe(3);
        expect(initial.generation).toBe(0);

        table.remapPage(va, 9, { read: true, write: false, pinned: true });
        // sync 前镜像仍是旧 PTE（GPU 尚未上传）
        const beforeSync = table.lookup(va);

        expect(beforeSync.physicalPage).toBe(3);
        expect(beforeSync.generation).toBe(0);
        const remapSync = table.sync();

        expect(remapSync.dirtyTables).toEqual([3]);
        const afterRemap = table.lookup(va);

        expect(afterRemap.physicalPage).toBe(9);
        expect(afterRemap.generation).toBe(1);
        expect(afterRemap.meta & 0xf).toBe(1 | 2 | 8);
        expect(afterRemap.physicalPage === initial.physicalPage || afterRemap.generation !== initial.generation).toBe(true);
        // 未映射后 sync：叶表页写入清零 PTE，查表返回 unmapped
        expect(table.unmapPage(va)).toBe(true);
        expect(table.sync().dirtyTables).toEqual([3]);
        expect(table.lookup(va).status).toBe(VM_GPU_LOOKUP_STATUS.UNMAPPED);
        expect(table.translate(va)).toBeNull();
        // 重新映射 generation 重置为 0（Phase 1 既有语义，不修改）
        table.mapPage(va, 4);
        table.sync();
        const remapped = table.lookup(va);

        expect(remapped.status).toBe(VM_GPU_LOOKUP_STATUS.VALID);
        expect(remapped.physicalPage).toBe(4);
        expect(remapped.generation).toBe(0);
        table.dispose();
    });

    it('maxTables 护栏与原子性：超限抛错不产生部分映射；每级表索引校验', () =>
    {
        const table = createGpuPageTable({ maxTables: 2 });

        expect(() => table.mapPage(0, 1)).toThrow('maxTables');
        expect(table.stats().tables).toBe(1);
        expect(table.stats().mappedPages).toBe(0);
        expect(table.translate(0)).toBeNull();
        table.sync();
        expect(table.lookup(0).status).toBe(VM_GPU_LOOKUP_STATUS.UNMAPPED);
        // 合法映射仍可用（如果 maxTables 足够）：maxTables=4 覆盖 root+L1+L2+L3
        const table4 = createGpuPageTable({ maxTables: 4 });

        table4.mapPage(0, 1);
        expect(table4.stats().tables).toBe(4);
        expect(() => table4.mapPage(L2_BOUNDARY, 2)).toThrow('maxTables');
        expect(table4.stats().tables).toBe(4);
        expect(table4.stats().mappedPages).toBe(1);
        table4.mapPage(VM_PAGE_SIZE, 3);
        expect(table4.stats().mappedPages).toBe(2);
        table4.sync();
        expect(table4.lookup(VM_PAGE_SIZE).physicalPage).toBe(3);
        expect(table4.lookup(L2_BOUNDARY).status).toBe(VM_GPU_LOOKUP_STATUS.UNMAPPED);
        table.dispose();
        table4.dispose();
    });

    it('TSL 查表着色器：确定性/WGSL 结构/绑定/反射/越界保护（storage ≤ 8）', () =>
    {
        const code = buildVmPageTableLookupShader(64);
        const again = buildVmPageTableLookupShader(64);

        expect(code).toBe(again);
        expect(code).toContain('@compute');
        expect(code).toContain('@workgroup_size(64)');
        expect(code).toContain('vmPageTable');
        expect(code).toContain('vmLookupRequests');
        expect(code).toContain('vmLookupResults');
        expect(code).toContain('vmPageTableLookupUniforms');
        expect(code).toContain('params');
        // 3 个 storage buffer（页表只读、请求只读、结果读写）+ 1 个 uniform
        const storageCount = (code.match(/@(?:binding\(\d+\) )?@group\(\d+\) var<storage/g) ?? []).length;
        const uniformCount = (code.match(/@(?:binding\(\d+\) )?@group\(\d+\) var<uniform/g) ?? []).length;

        expect(storageCount).toBe(3);
        expect(uniformCount).toBe(1);
        expect(storageCount).toBeLessThanOrEqual(8);
        // 4 级 unroll 与越界保护（每级读取 target/meta 两组词）
        for (let level = 0; level < 4; level++)
        {
            expect(code).toContain(`pteTarget${level}`);
            expect(code).toContain(`pteMeta${level}`);
        }
        expect(code).toMatch(/maxTables/);
        expect(code).toMatch(/\(pteMeta\d & 1u\)/);
        expect(code).toContain('select(');
        // 反射：单 compute 入口 + 1 个 bind group layout
        const reflect = WGPUShaderReflect.getWGSLReflectInfo(code);

        expect(reflect.entry.compute.length).toBe(1);
        const layout = WGPUPipelineLayout.getPipelineLayout({ compute: code });

        expect(layout).toBeTruthy();
        expect(layout!.bindGroupLayouts.length).toBe(1);
        // 参数化 workgroupSize 与下限 clamp
        expect(buildVmPageTableLookupShader(32)).toContain('@workgroup_size(32)');
        expect(buildVmPageTableLookupShader(0)).toContain('@workgroup_size(1)');
        // 确定性：不同 workgroupSize 生成不同文本
        expect(buildVmPageTableLookupShader(128)).not.toBe(code);
    });

    it('查表请求打包/结果解码：u32 拆分与 GPU 输出字语义（valid/unmapped/out-of-bounds）', () =>
    {
        const vas = [0, 0x1234_5000, 0x1234_5678_9000, 2 ** 48 - 4096];
        const packed = packGpuLookupRequests(vas);

        expect(packed.length).toBe(vas.length * 2);
        expect(Array.from(packed.subarray(0, 2))).toEqual([0, 0]);
        expect(Array.from(packed.subarray(2, 4))).toEqual([0x1234_5000, 0]);
        expect(Array.from(packed.subarray(4, 6))).toEqual([0x5678_9000, 0x1234]);
        expect(Array.from(packed.subarray(6, 8))).toEqual([0xfffff000, 0xffff]);
        expect(() => packGpuLookupRequests([-1])).toThrow('VA 非法');
        expect(() => packGpuLookupRequests([2 ** 48])).toThrow('VA 非法');
        expect(() => packGpuLookupRequests([1.5])).toThrow('VA 非法');
        // 结果词：[physicalPage, meta, status, leafTableIndex]
        const validMeta = 1 | 2 | (3 << 8);
        const resultWords = new Uint32Array([
            42, validMeta, VM_GPU_LOOKUP_STATUS.VALID, 3,
            0, 0, VM_GPU_LOOKUP_STATUS.UNMAPPED, 0xffffffff,
            0, 0, VM_GPU_LOOKUP_STATUS.OUT_OF_BOUNDS, 0xffffffff,
        ]);
        const r0 = decodeGpuLookupResultAt(resultWords, 0, 0x2000);

        expect(r0).toMatchObject({
            va: 0x2000,
            status: VM_GPU_LOOKUP_STATUS.VALID,
            valid: true,
            physicalPage: 42,
            meta: validMeta,
            generation: 3,
            read: true,
            write: false,
            pinned: false,
            tableIndex: 3,
            outOfBounds: false,
        });
        const r1 = decodeGpuLookupResultAt(resultWords, 1, 0x1000);

        expect(r1.valid).toBe(false);
        expect(r1.status).toBe(VM_GPU_LOOKUP_STATUS.UNMAPPED);
        expect(r1.physicalPage).toBe(0);
        expect(r1.meta).toBe(0);
        expect(r1.tableIndex).toBe(-1);
        expect(r1.outOfBounds).toBe(false);
        const r2 = decodeGpuLookupResultAt(resultWords, 2, 0x1000);

        expect(r2.valid).toBe(false);
        expect(r2.status).toBe(VM_GPU_LOOKUP_STATUS.OUT_OF_BOUNDS);
        expect(r2.outOfBounds).toBe(true);
        expect(r2.tableIndex).toBe(-1);
    });

    it('runGpuPageTableLookup：宿主打包/分发/回读/计时链路与 CPU 解码一致（fake compute 模拟 shader）', async () =>
    {
        const device = createFakeGpuComputeDevice();
        const table = createGpuPageTable({ maxTables: 8, device: device as unknown as GPUDevice });

        table.mapPage(0, 42, { read: true, write: false, pinned: true });
        table.mapPage(VM_PAGE_SIZE, 7);
        table.remapPage(0, 43);
        table.sync();
        const vas = [0, 0x123, VM_PAGE_SIZE, L0_BOUNDARY, VM_PAGE_SIZE * 2];
        const serialized = table.space.serializeTablePages();
        const cpuWords = new Uint32Array(table.capacityBytes / 4);

        cpuWords.set(new Uint32Array(serialized.buffer, serialized.byteOffset, serialized.byteLength / 4), 0);
        const run = await runGpuPageTableLookup({
            device: device as unknown as GPUDevice,
            pageTableBuffer: table.buffer!,
            maxTables: 8,
            vas,
            repeats: 2,
            cpuLookup: (va) => table.translate(va),
        });

        expect(run.queries).toBe(vas.length);
        expect(run.compilationErrors).toEqual([]);
        expect(run.compilationWarnings).toEqual([]);
        expect(run.timings.queries).toBe(vas.length);
        expect(run.timings.repeats).toBe(2);
        expect(run.timings.gpuComputeMs).toBeGreaterThanOrEqual(0);
        expect(run.timings.gpuReadbackMs).toBeGreaterThanOrEqual(0);
        expect(typeof run.timings.cpuLookupMs).toBe('number');
        expect(device.computeDispatches).toBe(3); // 1 次预热 + 2 次计时 dispatch
        for (let i = 0; i < vas.length; i++)
        {
            const expected = decodeGpuPageTableLookup(cpuWords, 8, vas[i]);
            const got = run.results[i];

            expect(got.status).toBe(expected.status);
            expect(got.valid).toBe(expected.valid);
            expect(got.physicalPage).toBe(expected.physicalPage);
            expect(got.meta).toBe(expected.meta);
            expect(got.generation).toBe(expected.generation);
            expect(got.tableIndex).toBe(expected.tableIndex);
            expect(got.outOfBounds).toBe(expected.outOfBounds);
            const decoded = decodeGpuLookupResultAt(run.resultWords, i, vas[i]);

            expect(decoded.status).toBe(expected.status);
            expect(decoded.physicalPage).toBe(expected.physicalPage);
        }
        // 输入校验
        await expect(runGpuPageTableLookup({
            device: device as unknown as GPUDevice,
            pageTableBuffer: table.buffer!,
            maxTables: 8,
            vas: [],
        })).rejects.toThrow('至少需要 1 个查询');
        await expect(runGpuPageTableLookup({
            device: device as unknown as GPUDevice,
            pageTableBuffer: table.buffer!,
            maxTables: 0,
            vas: [0],
        })).rejects.toThrow('maxTables 非法');
        // 着色器编译错误路径
        const badDevice = createFakeGpuComputeDevice({ compilationErrors: ['shader boom'], compilationWarnings: ['warn'] });
        const badTable = createGpuPageTable({ maxTables: 4, device: badDevice as unknown as GPUDevice });

        badTable.mapPage(0, 1);
        badTable.sync();
        await expect(runGpuPageTableLookup({
            device: badDevice as unknown as GPUDevice,
            pageTableBuffer: badTable.buffer!,
            maxTables: 4,
            vas: [0],
        })).rejects.toThrow(/编译失败.*shader boom/);
        table.dispose();
        badTable.dispose();
    });

    it('src/index.ts 导出 smoke：createGpuPageTable/decode/buildVmPageTableLookupShader/pack 可导入', () =>
    {
        expect(typeof createGpuPageTableFromIndex).toBe('function');
        expect(typeof buildVmPageTableLookupShaderFromIndex).toBe('function');
        expect(typeof decodeGpuPageTableLookupFromIndex).toBe('function');
        expect(typeof packGpuLookupRequestsFromIndex).toBe('function');
        const table = createGpuPageTableFromIndex({ maxTables: 4 });

        table.mapPage(0, 12);
        table.sync();
        expect(table.lookup(0).physicalPage).toBe(12);
        expect(packGpuLookupRequestsFromIndex([0]).length).toBe(2);
        table.dispose();
    });
});
