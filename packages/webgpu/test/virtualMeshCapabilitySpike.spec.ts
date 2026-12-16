import { readFileSync } from 'node:fs';
import { ResourceType } from 'wgsl_reflect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ComputeObject } from '../src/data/ComputeObject';
import { DispatchIndirect } from '../src/data/DispatchIndirect';
import { runComputeObject } from '../src/internal/runComputeObject';
import { WGPUShaderReflect } from '../src/caches/WGPUShaderReflect';
import { WGPUPipelineLayout } from '../src/caches/WGPUPipelineLayout';
import { getGPUDevice } from '../src/utils/getGPUDevice';
import { WGPUTimestampQuery } from '../src/caches/WGPUTimestampQuery';
import { TimestampQuery } from '../src/data/TimestampQuery';
import { getMutationCount, noMutationCount, reactive } from '@feng3d/reactivity';
import { getCapabilitySpikeShaders } from '../examples/src/webgpu/virtualMeshCapabilitySpike/shaders.tsl';

const VM_CULL_SELECT = readFileSync(new URL('./fixtures/vm/cull_select.wgsl', import.meta.url), 'utf8');
const VM_HIZ_BUILD = readFileSync(new URL('./fixtures/vm/hiz_build.wgsl', import.meta.url), 'utf8');

function entriesByGroup(code: string)
{
    const entryMap = WGPUShaderReflect.getIGPUBindGroupLayoutEntryMap(code);
    const groups = new Map<number, { storage: number; uniform: number; texture: number; storageTexture: number; sampler: number }>();

    Object.values(entryMap).forEach((entry) =>
    {
        const group = entry.variableInfo.group;
        let counts = groups.get(group);

        if (!counts)
        {
            counts = { storage: 0, uniform: 0, texture: 0, storageTexture: 0, sampler: 0 };
            groups.set(group, counts);
        }
        if (entry.buffer)
        {
            if (entry.buffer.type === 'uniform') counts.uniform++;
            else counts.storage++;
        }
        else if (entry.storageTexture) counts.storageTexture++;
        else if (entry.texture) counts.texture++;
        else if (entry.sampler) counts.sampler++;
    });

    return { entryMap, groups };
}

describe('#1054 TSL 能力适配 shader 反射与布局', () =>
{
    it('T1：cull shader 在 group(0) 使用 8 个 storage buffer（≤8），group(1) 1 个 storage，反射出 2 个 bind group', () =>
    {
        const shaders = getCapabilitySpikeShaders();
        const cull = shaders.cull;
        const { entryMap, groups } = entriesByGroup(cull);

        // 反射结果：group(0) = 1 uniform + 8 storage；group(1) = 1 storage
        expect(groups.get(0)?.uniform).toBe(1);
        expect(groups.get(0)?.storage).toBe(8);
        expect(groups.get(1)?.storage).toBe(1);

        // 每个 storage 绑定名都在正确位置
        const storageByBinding = Object.values(entryMap)
            .filter((entry) => entry.buffer && entry.buffer.type !== 'uniform')
            .map((entry) => ({ group: entry.variableInfo.group, binding: entry.variableInfo.binding, name: entry.variableInfo.name }))
            .sort((a, b) => a.group - b.group || a.binding - b.binding);

        expect(storageByBinding).toEqual([
            { group: 0, binding: 1, name: 'dataA' },
            { group: 0, binding: 2, name: 'drawArgs' },
            { group: 0, binding: 3, name: 'dispatchArgs' },
            { group: 0, binding: 4, name: 'counters' },
            { group: 0, binding: 5, name: 'probeB' },
            { group: 0, binding: 6, name: 'extraA' },
            { group: 0, binding: 7, name: 'extraB' },
            { group: 0, binding: 8, name: 'extraC' },
            { group: 1, binding: 0, name: 'group1Data' },
        ]);

        // 反射生成的 pipeline layout 覆盖 2 个 bind group，group(0) 共 9 个 entry
        const layout = WGPUPipelineLayout.getPipelineLayout({ compute: cull });

        expect(layout.bindGroupLayouts.length).toBe(2);
        expect(layout.bindGroupLayouts[0].entries.length).toBe(9);
        expect(layout.bindGroupLayouts[0].entries.filter((entry) => entry.buffer && entry.buffer.type !== 'uniform').length).toBe(8);
        expect(layout.bindGroupLayouts[1].entries.length).toBe(1);
    });

    it('T3：indirect dispatch shader 跨 2 个 bind group 读取只读 storage，渲染 shader 使用 instance_index 与显式 varying location', () =>
    {
        const shaders = getCapabilitySpikeShaders();
        const indirect = entriesByGroup(shaders.indirectDispatch);

        expect(indirect.groups.get(0)?.storage).toBe(1);
        expect(indirect.groups.get(1)?.storage).toBe(1);
        expect(shaders.indirectDispatch).toContain('@workgroup_size(4)');

        expect(shaders.render.vertex).toContain('@builtin(instance_index)');
        expect(shaders.render.vertex).toContain('@location(0)');
        expect(shaders.render.fragment).toContain('@fragment');
    });

    it('T4：reset shader 为 4 个 storage 绑定，workgroup_size(64) 覆盖 64 个探针元素', () =>
    {
        const shaders = getCapabilitySpikeShaders();
        const reset = entriesByGroup(shaders.reset);

        expect(reset.groups.get(0)?.storage).toBe(4);
        expect(shaders.reset).toContain('@workgroup_size(64)');
    });
});

describe('#1054 VM 原文 WGSL 反射兼容性对照（Apache-2.0，见 THIRD_PARTY_NOTICES.md）', () =>
{
    it('cull_select.wgsl：group(0) 恰好 8 个 storage + 1 uniform，group(1) 1 个 sampled texture；反射与布局均成功', () =>
    {
        const { entryMap, groups } = entriesByGroup(VM_CULL_SELECT);

        expect(groups.get(0)?.uniform).toBe(1);
        expect(groups.get(0)?.storage).toBe(8);
        expect(groups.get(1)?.texture).toBe(1);

        // 访问模式映射：read -> read-only-storage；read_write -> storage
        expect(entryMap.clustersRaw.buffer?.type).toBe('read-only-storage');
        expect(entryMap.visibleClusters.buffer?.type).toBe('storage');
        expect(entryMap.groupRequests.buffer?.type).toBe('storage');
        expect(entryMap.ctrl.buffer?.type).toBe('storage');

        // 布局结构：2 个 bind group，group(0) 9 entries（含 8 storage）
        const layout = WGPUPipelineLayout.getPipelineLayout({ compute: VM_CULL_SELECT });

        expect(layout.bindGroupLayouts.length).toBe(2);
        expect(layout.bindGroupLayouts[0].entries.length).toBe(9);
        expect(layout.bindGroupLayouts[1].entries.length).toBe(1);
        expect(layout.bindGroupLayouts[0].entries.filter((entry) => entry.buffer && entry.buffer.type !== 'uniform').length).toBe(8);
    });

    it('hiz_build.wgsl：texture_storage_2d<r32float, write> / depth / sampled / uniform 反射成功且格式正确', () =>
    {
        const { entryMap, groups } = entriesByGroup(VM_HIZ_BUILD);

        expect(groups.get(0)?.uniform).toBe(1);
        expect(groups.get(0)?.storageTexture).toBe(4);
        expect(groups.get(0)?.texture).toBe(2);

        const storageTextures = ['dstMipTex', 'dstMipTex2', 'dstMipTex3', 'dstMipTex4'].map((name) => entryMap[name].storageTexture);

        storageTextures.forEach((layout) =>
        {
            expect(layout?.format).toBe('r32float');
            expect(layout?.access).toBe('write-only');
            expect(layout?.viewDimension).toBe('2d');
        });
        expect(entryMap.srcDepthTex.texture?.sampleType).toBe('depth');
    });

    it('限制记录：反射按整个 WGSL 模块汇总全部 entry point 的绑定，多入口模块可能超过 8 storage/阶段', () =>
    {
        // 两个 entry point 各自只用 8 个 storage，但模块级汇总为 16 个 group(0) storage。
        // 说明 @feng3d/webgpu 当前 WGPUShaderReflect 不按 entryPoint 过滤：
        // VM 的 virtual_mesh_scene.wgsl 直接反射也会得到 group(0) 16 个 storage。
        // 约束（留给 #1055）：每个 ComputePipeline / RenderPipeline 使用单入口着色器模块，或后续按 entryPoint 过滤反射。
        const multiEntry = `
            @group(0) @binding(0) var<storage, read_write> a0: array<u32>;
            @group(0) @binding(1) var<storage, read_write> a1: array<u32>;
            @group(0) @binding(2) var<storage, read_write> a2: array<u32>;
            @group(0) @binding(3) var<storage, read_write> a3: array<u32>;
            @group(0) @binding(4) var<storage, read_write> a4: array<u32>;
            @group(0) @binding(5) var<storage, read_write> a5: array<u32>;
            @group(0) @binding(6) var<storage, read_write> a6: array<u32>;
            @group(0) @binding(7) var<storage, read_write> a7: array<u32>;
            @group(0) @binding(8) var<storage, read_write> b0: array<u32>;
            @group(0) @binding(9) var<storage, read_write> b1: array<u32>;
            @group(0) @binding(10) var<storage, read_write> b2: array<u32>;
            @group(0) @binding(11) var<storage, read_write> b3: array<u32>;
            @group(0) @binding(12) var<storage, read_write> b4: array<u32>;
            @group(0) @binding(13) var<storage, read_write> b5: array<u32>;
            @group(0) @binding(14) var<storage, read_write> b6: array<u32>;
            @group(0) @binding(15) var<storage, read_write> b7: array<u32>;
            @compute @workgroup_size(1) fn mainA() { a0[0] = 1u; a1[0] = 1u; a2[0] = 1u; a3[0] = 1u; a4[0] = 1u; a5[0] = 1u; a6[0] = 1u; a7[0] = 1u; }
            @compute @workgroup_size(1) fn mainB() { b0[0] = 1u; b1[0] = 1u; b2[0] = 1u; b3[0] = 1u; b4[0] = 1u; b5[0] = 1u; b6[0] = 1u; b7[0] = 1u; }
        `;
        const { groups } = entriesByGroup(multiEntry);

        expect(groups.get(0)?.storage).toBe(16);
        const layout = WGPUPipelineLayout.getPipelineLayout({ compute: multiEntry });

        expect(layout.bindGroupLayouts[0].entries.length).toBe(16);
    });
});

describe('#1054 T3 dispatchWorkgroupsIndirect 最小扩展（runComputeObject）', () =>
{
    function createMockComputeDevice()
    {
        const buffers: { label?: string; size: number; destroyed: number }[] = [];
        const dispatchCalls: { buffer: unknown; offset: number }[] = [];
        const device = {
            createBuffer: (descriptor: GPUBufferDescriptor) =>
            {
                const buffer = {
                    label: descriptor.label,
                    size: descriptor.size,
                    destroyed: 0,
                    getMappedRange: () => new ArrayBuffer(descriptor.size),
                    unmap: () =>
                    { },
                    destroy()
                    {
                        buffer.destroyed++;
                    },
                };

                buffers.push(buffer);

                return buffer;
            },
            createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
            createPipelineLayout: () => ({}),
            createBindGroupLayout: () => ({}),
            createComputePipeline: () => ({}),
            queue: { writeBuffer: () =>
            { } },
        };
        const setPipeline: unknown[] = [];
        const dispatchWorkgroups: number[][] = [];
        const passEncoder = {
            setPipeline: (pipeline: unknown) =>
            {
                setPipeline.push(pipeline);
            },
            setBindGroup: () =>
            { },
            dispatchWorkgroups: (...args: number[]) =>
            {
                dispatchWorkgroups.push(args);
            },
            dispatchWorkgroupsIndirect: (buffer: unknown, offset: number) =>
            {
                dispatchCalls.push({ buffer, offset });
            },
        };

        return { device: device as unknown as GPUDevice, passEncoder: passEncoder as unknown as GPUComputePassEncoder, buffers, setPipeline, dispatchWorkgroups, dispatchCalls };
    }

    const EMPTY_COMPUTE_CODE = '@compute @workgroup_size(1) fn main() { }';

    it('workgroupsIndirect：调用 dispatchWorkgroupsIndirect(buffer, offset)，不调用 dispatchWorkgroups', () =>
    {
        const { device, passEncoder, buffers, dispatchWorkgroups, dispatchCalls } = createMockComputeDevice();
        const indirectBuffer = { size: 12, label: 'dispatchArgs' };
        const dispatchIndirect: DispatchIndirect = { __type__: 'DispatchIndirect', buffer: indirectBuffer, offset: 0 };
        const computeObject: ComputeObject = {
            pipeline: { compute: { code: EMPTY_COMPUTE_CODE } },
            workgroupsIndirect: dispatchIndirect,
        };

        runComputeObject(computeObject, device, passEncoder);

        expect(dispatchWorkgroups.length).toBe(0);
        expect(dispatchCalls.length).toBe(1);
        expect(dispatchCalls[0].buffer).toBe(buffers[0]);
        expect(dispatchCalls[0].offset).toBe(0);
    });

    it('workgroupsIndirect：offset 原样透传', () =>
    {
        const { device, passEncoder, buffers, dispatchCalls } = createMockComputeDevice();
        const computeObject: ComputeObject = {
            pipeline: { compute: { code: EMPTY_COMPUTE_CODE } },
            workgroupsIndirect: { __type__: 'DispatchIndirect', buffer: { size: 24 }, offset: 12 },
        };

        runComputeObject(computeObject, device, passEncoder);

        expect(dispatchCalls.length).toBe(1);
        expect(dispatchCalls[0].buffer).toBe(buffers[0]);
        expect(dispatchCalls[0].offset).toBe(12);
    });

    it('向后兼容：workgroups 仍走 dispatchWorkgroups，两者同时给出时优先间接分发', () =>
    {
        const { device, passEncoder, dispatchWorkgroups, dispatchCalls } = createMockComputeDevice();
        const fixed: ComputeObject = {
            pipeline: { compute: { code: EMPTY_COMPUTE_CODE } },
            workgroups: { workgroupCountX: 2, workgroupCountY: 3, workgroupCountZ: 4 },
        };

        runComputeObject(fixed, device, passEncoder);
        expect(dispatchWorkgroups).toEqual([[2, 3, 4]]);
        expect(dispatchCalls.length).toBe(0);

        const both: ComputeObject = {
            ...fixed,
            workgroupsIndirect: { __type__: 'DispatchIndirect', buffer: { size: 12 } },
        };

        runComputeObject(both, device, passEncoder);
        expect(dispatchWorkgroups.length).toBe(1);
        expect(dispatchCalls.length).toBe(1);
    });

    it('既缺 workgroups 又缺 workgroupsIndirect 时抛出明确错误', () =>
    {
        const { device, passEncoder } = createMockComputeDevice();
        const computeObject: ComputeObject = {
            pipeline: { compute: { code: EMPTY_COMPUTE_CODE } },
        };

        expect(() => runComputeObject(computeObject, device, passEncoder)).toThrow('缺少 workgroups（或 workgroupsIndirect）');
    });
});

describe('#1054 T6 timestamp-query 回读不污染按需呈现版本号', () =>
{
    it('WGPUTimestampQuery 回写 result 包在 noMutationCount 内：global mutation count 不增长', async () =>
    {
        const timestampQuery: TimestampQuery = {};
        let resultBuffer: { mapState: string } | undefined;
        const device = {
            createQuerySet: () => ({ count: 2, destroy: () =>
            { } }),
            createBuffer: (descriptor: GPUBufferDescriptor) =>
            {
                const buffer = {
                    size: descriptor.size,
                    destroyed: 0,
                    mapState: 'unmapped',
                    async mapAsync()
                    {
                        buffer.mapState = 'mapped';
                    },
                    getMappedRange: () => new BigUint64Array([1000n, 1042000n]).buffer,
                    unmap()
                    {
                        buffer.mapState = 'unmapped';
                    },
                    destroy()
                    {
                        buffer.destroyed++;
                    },
                };

                if (descriptor.usage === (GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ)) resultBuffer = buffer;

                return buffer;
            },
            queue: { afterSubmit: 0 },
        } as unknown as GPUDevice;

        const wgpuQuery = new WGPUTimestampQuery(device, timestampQuery);
        const timestampWrites = wgpuQuery.gpuPassTimestampWrites as GPUComputePassTimestampWrites & { resolve?: (encoder: unknown) => void };

        timestampWrites.resolve?.({
            resolveQuerySet: () =>
            { },
            copyBufferToBuffer: () =>
            { },
        });
        expect(resultBuffer).toBeDefined();

        const mutationBefore = getMutationCount();

        // 模拟 runSubmit：afterSubmit 写入本身在 noMutationCount 内
        noMutationCount(() =>
        {
            reactive(device.queue).afterSubmit = 1;
        });
        // 等待 mapAsync 微任务与回写完成
        await new Promise<void>((resolve) => setTimeout(resolve, 0));

        expect(timestampQuery.result?.elapsedNs).toBe(1_041_000);
        expect(getMutationCount()).toBe(mutationBefore);
    });
});

describe('#1054 T6 WebGPU.init 透传行为（getGPUDevice）', () =>
{
    const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

    afterEach(() =>
    {
        vi.restoreAllMocks();
        if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
        else delete (globalThis as { navigator?: unknown }).navigator;
    });

    it('requiredLimits 透传，不支持的 requiredFeatures 被剔除并 console.error，maxStorageBuffersPerShaderStage 提升到适配器上限', async () =>
    {
        let captured: GPUDeviceDescriptor | undefined;
        const adapter = {
            features: new Set(['timestamp-query', 'depth-clip-control']),
            limits: {
                maxStorageBuffersPerShaderStage: 16,
                maxStorageBufferBindingSize: 2147483644,
                maxBufferSize: 2147483648,
            },
            requestDevice: async (descriptor: GPUDeviceDescriptor) =>
            {
                captured = descriptor;

                return { lost: Promise.resolve({ reason: 'destroyed', message: '' }) };
            },
        };

        Object.defineProperty(globalThis, 'navigator', {
            configurable: true,
            value: { gpu: { requestAdapter: async () => adapter } },
        });
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() =>
        { });

        await getGPUDevice(undefined, {
            requiredFeatures: ['timestamp-query', 'shader-f16'] as GPUFeatureName[],
            requiredLimits: {
                maxStorageBufferBindingSize: 536870912,
                maxBufferSize: 536870912,
            },
        });

        expect(captured).toBeDefined();
        expect(captured!.requiredFeatures).toEqual(['timestamp-query']);
        expect(captured!.requiredLimits?.maxStorageBufferBindingSize).toBe(536870912);
        expect(captured!.requiredLimits?.maxBufferSize).toBe(536870912);
        expect(captured!.requiredLimits?.maxStorageBuffersPerShaderStage).toBe(16);
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(String(errorSpy.mock.calls[0][0])).toContain('shader-f16');
    });

    it('不传 requiredFeatures 时默认请求适配器全部 features（记录现状）', async () =>
    {
        let captured: GPUDeviceDescriptor | undefined;
        const adapter = {
            features: new Set(['timestamp-query', 'depth-clip-control']),
            limits: {
                maxStorageBuffersPerShaderStage: 8,
                maxStorageBufferBindingSize: 2147483644,
                maxBufferSize: 2147483648,
            },
            requestDevice: async (descriptor: GPUDeviceDescriptor) =>
            {
                captured = descriptor;

                return { lost: Promise.resolve({ reason: 'destroyed', message: '' }) };
            },
        };

        Object.defineProperty(globalThis, 'navigator', {
            configurable: true,
            value: { gpu: { requestAdapter: async () => adapter } },
        });

        await getGPUDevice();

        expect(captured!.requiredFeatures).toEqual(['timestamp-query', 'depth-clip-control']);
        // 适配器上限不大于 8 时不会主动提高 maxStorageBuffersPerShaderStage
        expect(captured!.requiredLimits?.maxStorageBuffersPerShaderStage).toBeUndefined();
    });
});
