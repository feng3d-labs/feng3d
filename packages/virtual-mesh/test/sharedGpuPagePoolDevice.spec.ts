/**
 * #1059 Phase C 共享 GPU 4 KB 页池（真实设备装配分支）与 SharedPagePool 边界补充：
 * - 虚拟 GPUDevice：统一缓冲创建/写入/回读/销毁、超单绑定上限报错、retainPayload=false、indices/payload 份额为 0；
 * - SharedPagePool：预算/页号/重复安装/非法估尺寸/超预算/保护键/引用共享命中/计划去重等剩余边界。
 */
import { describe, expect, it } from 'vitest';
import {
    createSharedGpuPagePool,
    createSharedGpuPagePoolAdapter,
    recommendSharedGpuStreamShares,
} from '../src/GPU/shared-gpu-page-pool';
import { createSharedPagePool } from '../src/GPU/shared-page-pool';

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

describe('@feng3d/virtual-mesh #1059 Phase C 共享 GPU 页池设备路径', () =>
{
    it('虚拟 GPUDevice：缓冲创建/写入/回读/释放与超单绑定上限报错', async () =>
    {
        const device = createFakeGpuDevice();
        const readCalls: Array<{ offset: number; length: number }> = [];
        const webgpu = {
            readBuffer: async (view: Float32Array | Uint32Array | Uint8Array, offset: number, length: number) =>
            {
                readCalls.push({ offset, length });

                return new Uint8Array(view.buffer as ArrayBuffer, view.byteOffset + offset, length).slice();
            },
        } as never;
        const pool = createSharedGpuPagePool({
            device: device as unknown as GPUDevice,
            webgpu,
            memoryBudgetMB: 1,
            blockBytes: 4096,
            maxPageBytes: 16384,
            streamShares: { vertex: 0.5, indices: 0.25, payload: 0.25 },
        });

        expect(pool.owner).toBe('gpu');
        expect(pool.device).toBeTruthy();
        expect(pool.gpuBuffers.vertexPos).toBeTruthy();
        expect(pool.gpuBuffers.vertexNormal).toBeTruthy();
        expect(pool.gpuBuffers.indices).toBeTruthy();
        expect(pool.gpuBuffers.payload).toBeTruthy();
        expect(pool.stats().gpuBuffers.device).toBe(true);
        // 4 条统一缓冲（pos/normal/indices/payload）各创建 1 个映射缓冲
        expect(device.buffers.length).toBe(4);
        expect(device.buffers.every((b) => b.mappedAtCreation)).toBe(true);

        pool.registerOwner('gpuA', {
            pinnedPages: [0],
            estimatePageExtent: () => ({ vertexCount: 8, indexWordCount: 8, payloadBytes: 16 }),
        });
        const installed = pool.installPage('gpuA', 0, new Uint8Array(16), {
            frame: 0,
            vertexCount: 8,
            indexWordCount: 8,
            pinned: true,
        });

        expect(installed.ok).toBe(true);
        const layout = installed.layout!;
        const pos = new Float32Array(8 * 4);

        for (let i = 0; i < pos.length; i++) pos[i] = i + 1;
        const normal = new Uint32Array(8);

        normal.set([1, 2, 3, 4, 5, 6, 7, 8]);
        pool.writeStream('vertexPos', layout.vertexPosByteOffset, pos);
        pool.writeStream('vertexNormal', layout.vertexNormalByteOffset, normal);
        pool.writeStream('indices', layout.indicesByteOffset, new Uint32Array([9, 10, 11, 12]));
        pool.writeStream('payload', layout.payloadByteOffset, new Uint8Array([13, 14, 15, 16]));
        // 设备写入走 queue.writeBuffer；镜像同步更新
        expect(device.writes.length).toBe(4);
        expect(device.writes.every((w) => w.target.mapped.byteLength >= w.offset + w.size)).toBe(true);
        // 设备路径写入落在真实 GPUBuffer（而非 CPU 镜像）
        expect(Array.from(device.buffers[0].mapped.subarray(layout.vertexPosByteOffset, layout.vertexPosByteOffset + 32))).toEqual(Array.from(new Uint8Array(pos.buffer, 0, 32)));
        const memPos = await pool.readStreamBytes('vertexPos', layout.vertexPosByteOffset, 16);

        // 带 device+webgpu 时回读统一走 readBuffer；回读函数自行从 GPU 路径取数
        expect(Array.from(memPos)).toEqual(new Array(16).fill(0));
        const gpuRead = await pool.readStreamBytes('indices', layout.indicesByteOffset, 8);

        expect(readCalls).toEqual([
            { offset: layout.vertexPosByteOffset, length: 16 },
            { offset: layout.indicesByteOffset, length: 8 },
        ]);
        expect(Array.from(gpuRead)).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
        // 适配器复制页面 extent，走安装路径
        const adapter = createSharedGpuPagePoolAdapter(pool, {
            ownerId: 'gpuB',
            estimatePageExtent: () => ({ vertexCount: 4, indexWordCount: 4, payloadBytes: 16 }),
        });
        const instB = adapter.installPage(1, new Uint8Array(16), { frame: 1 });

        expect(instB.ok).toBe(true);
        // 释放：持有者 release 后经 flushDeferredReleases 销毁所有设备缓冲
        pool.dispose();
        expect(device.buffers.every((b) => b.destroyed)).toBe(true);
        // disposed 后 writeStream/install/read 安全
        pool.writeStream('vertexPos', 0, new Uint8Array(4));
        expect(device.writes.length).toBe(4);
        expect(pool.installPage('gpuA', 2, new Uint8Array(4), { frame: 2, vertexCount: 0, indexWordCount: 0 }).reason).toBe('disposed');
        adapter.dispose();
        pool.dispose();

        // 超单绑定上限：构造即报错
        const tinyDevice = createFakeGpuDevice(1024);

        expect(() => createSharedGpuPagePool({
            device: tinyDevice as unknown as GPUDevice,
            memoryBudgetMB: 1,
            blockBytes: 4096,
            maxPageBytes: 16384,
        })).toThrow(/超出单绑定上限/);
        expect(tinyDevice.buffers.length).toBe(0);
    });

    it('retainPayload=false / indices 与 payload 份额为 0 / 非法份额组合', () =>
    {
        // 仅顶点流（indices=0，payload=0 + retainPayload=false）：不创建 indices/payload 设备缓冲，索引/载荷不分配
        const device = createFakeGpuDevice();
        const pool = createSharedGpuPagePool({
            device: device as unknown as GPUDevice,
            memoryBudgetMB: 1,
            blockBytes: 4096,
            maxPageBytes: 16384,
            retainPayload: false,
            streamShares: { vertex: 1, indices: 0, payload: 0 },
        });

        expect(pool.gpuBuffers.vertexPos).toBeTruthy();
        expect(pool.gpuBuffers.indices).toBeNull();
        expect(pool.gpuBuffers.payload).toBeNull();
        expect(device.buffers.length).toBe(2);
        expect(pool.stats().gpuBuffers.indicesBytes).toBe(0);
        expect(pool.stats().gpuBuffers.payloadBytes).toBe(0);
        pool.registerOwner('v', { estimatePageExtent: () => ({ vertexCount: 4, indexWordCount: 0, payloadBytes: 0 }) });

        const ok = pool.installPage('v', 0, new Uint8Array(4), { frame: 0, vertexCount: 4, indexWordCount: 0, payloadBytes: 0 });

        expect(ok.ok).toBe(true);
        expect(ok.layout!.indexBlockCount).toBe(0);
        expect(ok.layout!.payloadBlockCount).toBe(0);
        expect(ok.layout!.indicesByteOffset).toBe(0);
        expect(ok.layout!.payloadByteOffset).toBe(0);
        // 带索引的页在禁用索引流上被拒绝；retainPayload=false 时载荷不分配块（仅记录字节）
        expect(pool.installPage('v', 1, new Uint8Array(4), { frame: 1, vertexCount: 4, indexWordCount: 4, payloadBytes: 0 }).reason).toBe('budget-exhausted');
        const noRetain = pool.installPage('v', 2, new Uint8Array(4), { frame: 1, vertexCount: 4, indexWordCount: 0, payloadBytes: 16 });

        expect(noRetain.ok).toBe(true);
        expect(noRetain.layout!.payloadBlockCount).toBe(0);
        pool.reset();
        expect(pool.stats().residentPages).toBe(0);
        pool.dispose();

        // retainPayload=false：默认 indices 0.24，payload 强制 0
        const device2 = createFakeGpuDevice();
        const noPayload = createSharedGpuPagePool({
            device: device2 as unknown as GPUDevice,
            memoryBudgetMB: 1,
            blockBytes: 4096,
            maxPageBytes: 16384,
            retainPayload: false,
        });

        expect(noPayload.gpuBuffers.payload).toBeNull();
        expect(noPayload.gpuBuffers.indices).toBeTruthy();
        expect(device2.buffers.length).toBe(3);
        noPayload.registerOwner('np', { estimatePageExtent: () => ({ vertexCount: 4, indexWordCount: 4, payloadBytes: 16 }) });
        const r = noPayload.installPage('np', 0, new Uint8Array(16), { frame: 0, vertexCount: 4, indexWordCount: 4 });

        expect(r.ok).toBe(true);
        expect(r.layout!.payloadBlockCount).toBe(0);
        expect(r.layout!.payloadBytes).toBe(16);
        noPayload.dispose();

        // 份额和 >1 / 负份额全部归零 → 非法
        expect(() => createSharedGpuPagePool({ memoryBudgetBytes: 64 * 1024, streamShares: { vertex: 1, indices: 0.2, payload: 0 } })).toThrow(/streamShares 非法/);
        expect(() => createSharedGpuPagePool({ memoryBudgetBytes: 64 * 1024, streamShares: { vertex: -1, indices: 0, payload: 0 } })).toThrow(/streamShares 非法/);
        expect(recommendSharedGpuStreamShares([], { minShare: 0.9 })).toEqual({ vertex: 0.5, indices: 0.24, payload: 0.26 });
        expect(recommendSharedGpuStreamShares([{ vertexCount: -5, indexWordCount: NaN, payloadBytes: -1 }])).toEqual({ vertex: 0.5, indices: 0.24, payload: 0.26 });
    });
});

describe('@feng3d/virtual-mesh SharedPagePool 剩余边界', () =>
{
    it('参数/页号/引用计数/计划去重/估尺寸钩子与非法字节数分支', () =>
    {
        expect(() => createSharedPagePool({ memoryBudgetBytes: 0 })).toThrow(/预算非法/);
        expect(() => createSharedPagePool({ memoryBudgetBytes: NaN })).toThrow(/预算非法/);
        const pool = createSharedPagePool({
            memoryBudgetBytes: 4 * 4096,
            blockBytes: 4096,
            maxPageBytes: 4096,
            pinnedPages: [
                { assetId: 'a', pageId: 0 },
                { assetId: 'a', pageId: -1 },
                { assetId: 'a', pageId: 1.5 },
            ],
            estimatePageBytes: (assetId, pageId) =>
            {
                if (assetId === 'hook' && pageId === 1) return 8192;
                if (assetId === 'hook' && pageId === 2) return -3;
                if (assetId === 'hook' && pageId === 3) return NaN;

                return 0;
            },
        });

        expect(() => pool.acquire('a', -1, 'o')).toThrow(/非法页号/);
        expect(() => pool.acquire('a', 2.5, 'o')).toThrow(/非法页号/);
        expect(pool.releaseOwner('missing')).toEqual([]);
        // 引用与共享命中：同一 owner 重复 acquire 不重复计数
        expect(pool.acquirePages('ref1', [{ assetId: 'a', pageId: 0 }, { assetId: 'a', pageId: 0 }])).toBe(1);
        expect(pool.acquire('a', 0, 'ref1')).toBe(1);
        expect(pool.acquire('a', 0, 'ref2')).toBe(2);
        expect(pool.installPage('a', 0, new Uint8Array(8), { frame: 0 }).ok).toBe(true);
        // 已存在页重复安装：复用并刷新 LRU/touches
        const reused = pool.installPage('a', 0, new Uint8Array(8), { frame: 5 });

        expect(reused.ok && reused.reused).toBe(true);
        expect(pool.applyFeedback('a', [0, 0, -1, 1.5, 9], 6)).toMatchObject({ hits: 1, misses: 1, missingPages: [9] });
        expect(pool.stats().sharedPageHits).toBeGreaterThan(0);
        // 引用保护：evictPage/evictLRU 跳过被引用页
        expect(pool.evictPage('a', 0)).toBe(false);
        expect(pool.releaseOwner('ref2')).toEqual([]);
        expect(pool.releaseOwner('ref1')).toEqual(['a#0']);
        expect(pool.evictLRU(1, new Set(['a#0']), 7)).toEqual([]);
        // 安装优先级与保护键/已存在页
        expect(pool.installPage('a', 1, new Uint8Array(8), { frame: 1 }).ok).toBe(true);
        expect(pool.planAndEvict([
            { assetId: 'a', pageId: 1 },
            { assetId: 'a', pageId: 1 },
            { assetId: 'a', pageId: -2 },
        ], 10)).toMatchObject({ requests: [], deferred: 0 });
        // estimatePageBytes：合法钩子向上取整；非法/0 回退 maxPageBytes
        const planHook = pool.planAndEvict([
            { assetId: 'hook', pageId: 1 },
            { assetId: 'hook', pageId: 2 },
            { assetId: 'hook', pageId: 3 },
            { assetId: 'hook', pageId: 4 },
        ], 11);

        // 4 块预算已被 a#0/a#1 占满：hook#1=8192 请求 2 块被延后或需淘汰；其余回退 maxPageBytes=4096
        expect(planHook.requests.length + planHook.deferred).toBeGreaterThan(0);
        // 显式 byteSize 优先级与超预算延迟
        const planSizes = pool.planAndEvict([
            { assetId: 'b', pageId: 0, byteSize: 1 },
            { assetId: 'b', pageId: 1, byteSize: 100000 },
            { assetId: 'b', pageId: 2, byteSize: NaN },
        ], 12);

        expect(planSizes.deferred).toBeGreaterThanOrEqual(1);
        // 非法字节数安装：NaN / 0 / 超预算 → budget-exhausted
        expect(pool.installPage('a', 5, new Uint8Array(8), { frame: 2, byteSize: NaN }).reason).toBe('budget-exhausted');
        expect(pool.installPage('a', 5, new Uint8Array(8), { frame: 2, byteSize: 0 }).reason).toBe('budget-exhausted');
        expect(pool.installPage('a', 5, new Uint8Array(8), { frame: 2, byteSize: 100000 }).reason).toBe('budget-exhausted');
        // 空载荷/超长载荷/非法页号安装
        expect(pool.installPage('a', 5, new Uint8Array(0), { frame: 2 }).reason).toBe('empty-payload');
        expect(pool.installPage('a', 5, new Uint8Array(8192), { frame: 2 }).reason).toBe('payload-too-large');
        expect(pool.installPage('', 5, new Uint8Array(8), { frame: 2 }).reason).toBe('invalid-page-id');
        expect(pool.installPage('a', -1, new Uint8Array(8), { frame: 2 }).reason).toBe('invalid-page-id');
        // pinned 页不可手动淘汰；reset 后释放
        expect(pool.evictPage('a', 0, 'manual', 3)).toBe(false);
        const pinned0 = pool.installPage('a', 0, new Uint8Array(8), { frame: 3 });

        expect(pinned0.ok).toBe(true);
        pool.reset();
        expect(pool.stats().residentPages).toBe(0);
        expect(pool.stats().evictionReasons.reset).toBeGreaterThan(0);
    });

    it('installPage 满预算淘汰/无牺牲页预算耗尽/受保护键与非法需求尺寸', () =>
    {
        const pool = createSharedPagePool({ memoryBudgetBytes: 2 * 4096, blockBytes: 4096, maxPageBytes: 4096 });

        // 第一页占 1 块；第二页占 1 块；第三页需淘汰 LRU
        expect(pool.installPage('a', 0, new Uint8Array(4096), { frame: 0 }).ok).toBe(true);
        expect(pool.installPage('a', 1, new Uint8Array(4096), { frame: 1 }).ok).toBe(true);
        const ev = pool.installPage('a', 2, new Uint8Array(4096), { frame: 2 });

        expect(ev.ok).toBe(true);
        expect(ev.evicted).toEqual(['a#0']);
        // 保护键阻止淘汰 → budget-exhausted 且无部分分配残留
        const blocked = pool.installPage('a', 3, new Uint8Array(4096), {
            frame: 3,
            protectedKeys: ['a#1', 'a#2'],
        });

        expect(blocked.ok).toBe(false);
        expect(blocked.reason).toBe('budget-exhausted');
        expect(pool.stats().residentPages).toBe(2);
        // 需求计划：无法容纳（无牺牲页/受保护）→ 延迟并计 budgetExhausted
        const plan = pool.planAndEvict([{ assetId: 'a', pageId: 4, byteSize: 4096 }], 4, new Set(['a#1', 'a#2']));

        expect(plan.requests).toEqual([]);
        expect(plan.deferred).toBe(1);
        // 超预算/零块需求直接延迟；已有驻留需求进入保护且不请求
        const plan2 = pool.planAndEvict([
            { assetId: 'a', pageId: 1 },
            { assetId: 'a', pageId: 5, byteSize: 4096 * 8 },
            { assetId: 'a', pageId: 6, byteSize: 0 },
        ], 5);

        // 超预算的需求计入 deferred；byteSize=0 回退 maxPageBytes 后成为请求（淘汰非保护页 a#2）
        expect(plan2.requests.map((r) => r.pageId)).toEqual([6]);
        expect(plan2.deferred).toBe(1);
        // 手动淘汰非法页 / 存在页
        expect(pool.evictPage('a', 99)).toBe(false);
        expect(pool.evictPage('a', 1)).toBe(true);
    });
});
