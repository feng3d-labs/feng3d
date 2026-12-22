/**
 * 测试替身：最小 fake GPUDevice（Node 单测用），支持：
 * - buffer 创建/写入/映射回读/销毁（与既有 sharedGpuPagePoolDevice.spec 的 fake 设备兼容）；
 * - 最小 compute 管线执行：模拟 `vmPageTableLookup` 着色器，按 GPU 页表 storage buffer 内容用
 *   CPU 的 `decodeGpuPageTableLookup` 语义填充结果缓冲（用于验证宿主打包/回读/对比逻辑，
 *   真实 WGSL 编译与执行仍由浏览器验收覆盖，不把该模拟当作真实 GPU 证据）。
 */
import { decodeGpuPageTableLookup } from '../../src/GPU/virtual-page-table';

export interface FakeGpuBuffer
{
    label?: string;
    size: number;
    usage: number;
    mappedAtCreation: boolean;
    destroyed: boolean;
    mapped: Uint8Array;
    getMappedRange(): ArrayBuffer;
    mapAsync?(mode?: number): Promise<void>;
    unmap(): void;
    destroy(): void;
}

interface FakeBindGroup
{
    readonly entries: ReadonlyArray<{ readonly binding: number; readonly resource: { readonly buffer: FakeGpuBuffer } }>;
}

interface FakeComputePipeline
{
    readonly kind: 'vm-page-table-lookup';
    getBindGroupLayout(index: number): unknown;
}

interface FakeComputePass
{
    pipeline: FakeComputePipeline | null;
    bindGroup: FakeBindGroup | null;
    dispatches: number[];
    setPipeline(p: FakeComputePipeline): void;
    setBindGroup(index: number, bg: FakeBindGroup): void;
    dispatchWorkgroups(x: number): void;
    end(): void;
}

interface FakeCommandEncoder
{
    beginComputePass(): FakeComputePass;
    copyBufferToBuffer(source: FakeGpuBuffer, sourceOffset: number, destination: FakeGpuBuffer, destinationOffset: number, size: number): void;
    finish(): { readonly ops: unknown[] };
}

export interface FakeGpuComputeDevice
{
    limits: { maxStorageBufferBindingSize: number };
    buffers: FakeGpuBuffer[];
    writes: Array<{ target: FakeGpuBuffer; offset: number; data: ArrayBuffer; dataOffset: number; size: number }>;
    computeDispatches: number;
    createBuffer(desc: { label?: string; size: number; usage: number; mappedAtCreation?: boolean }): FakeGpuBuffer;
    createShaderModule(desc: { code: string; label?: string }): { code: string; getCompilationInfo(): Promise<{ messages: Array<{ type: string; lineNum: number; linePos: number; message: string }> }> };
    createComputePipelineAsync(desc: { label?: string; layout?: unknown; compute: unknown }): Promise<FakeComputePipeline>;
    createBindGroup(desc: { entries: FakeBindGroup['entries'] }): FakeBindGroup;
    createCommandEncoder(): FakeCommandEncoder;
    queue: {
        writeBuffer(target: FakeGpuBuffer, offset: number, data: ArrayBuffer, dataOffset?: number, size?: number): void;
        submit(commandBuffers: Array<{ readonly ops: unknown[] }>): void;
        onSubmittedWorkDone(): Promise<void>;
    };
}

export interface FakeGpuComputeDeviceOptions
{
    readonly maxStorageBufferBindingSize?: number;
    readonly compilationErrors?: readonly string[];
    readonly compilationWarnings?: readonly string[];
}

export function createFakeGpuComputeDevice(options: FakeGpuComputeDeviceOptions = {}): FakeGpuComputeDevice
{
    const buffers: FakeGpuBuffer[] = [];
    const writes: FakeGpuComputeDevice['writes'] = [];

    const executeCompute = (pass: FakeComputePass): void =>
    {
        if (!pass.bindGroup) return;
        const byBinding = new Map<number, FakeGpuBuffer>();

        for (const entry of pass.bindGroup.entries) byBinding.set(entry.binding, entry.resource.buffer);
        const pageTable = byBinding.get(0);
        const requests = byBinding.get(1);
        const results = byBinding.get(2);
        const uniform = byBinding.get(3);

        if (!pageTable || !requests || !results || !uniform) throw new Error('fake compute 绑定缺失');
        const uniformWords = new Uint32Array(uniform.mapped.buffer, uniform.mapped.byteOffset, 4);
        const queries = uniformWords[0];
        const maxTables = uniformWords[1];
        const tableWords = new Uint32Array(pageTable.mapped.buffer, pageTable.mapped.byteOffset, pageTable.mapped.byteLength / 4);
        const requestWords = new Uint32Array(requests.mapped.buffer, requests.mapped.byteOffset, requests.mapped.byteLength / 4);
        const resultWords = new Uint32Array(results.mapped.buffer, results.mapped.byteOffset, results.mapped.byteLength / 4);

        for (let i = 0; i < queries; i++)
        {
            const vaLo = requestWords[i * 2] >>> 0;
            const vaHi = requestWords[i * 2 + 1] >>> 0;
            const va = vaLo + vaHi * 4294967296;
            const r = decodeGpuPageTableLookup(tableWords, maxTables, va);
            const base = i * 4;

            resultWords[base] = r.physicalPage >>> 0;
            resultWords[base + 1] = r.meta >>> 0;
            resultWords[base + 2] = r.status >>> 0;
            resultWords[base + 3] = (r.valid ? r.tableIndex : 0xffffffff) >>> 0;
        }
    };

    let computeDispatches = 0;
    const device: FakeGpuComputeDevice = {
        limits: { maxStorageBufferBindingSize: options.maxStorageBufferBindingSize ?? 16 * 1024 * 1024 },
        buffers,
        writes,
        get computeDispatches() { return computeDispatches; },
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
                mapAsync: async () => undefined,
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
        createShaderModule(desc)
        {
            const messages = [
                ...(options.compilationErrors ?? []).map((message) => ({ type: 'error', lineNum: 1, linePos: 1, message })),
                ...(options.compilationWarnings ?? []).map((message) => ({ type: 'warning', lineNum: 1, linePos: 1, message })),
            ];

            return { code: desc.code, getCompilationInfo: async () => ({ messages }) };
        },
        async createComputePipelineAsync(desc)
        {
            return {
                kind: 'vm-page-table-lookup',
                getBindGroupLayout: () => ({ pipeline: desc.label ?? 'fake' }),
            };
        },
        createBindGroup(desc)
        {
            return { entries: desc.entries };
        },
        createCommandEncoder()
        {
            const ops: unknown[] = [];
            const encoder: FakeCommandEncoder = {
                beginComputePass(): FakeComputePass
                {
                    const pass: FakeComputePass = {
                        pipeline: null,
                        bindGroup: null,
                        dispatches: [],
                        setPipeline(p) { pass.pipeline = p; },
                        setBindGroup(_index, bg) { pass.bindGroup = bg; },
                        dispatchWorkgroups(x) { pass.dispatches.push(x); },
                        end() { ops.push({ type: 'compute', pass }); },
                    };

                    return pass;
                },
                copyBufferToBuffer(source, sourceOffset, destination, destinationOffset, size)
                {
                    ops.push({ type: 'copy', source, sourceOffset, destination, destinationOffset, size });
                },
                finish: () => ({ ops }),
            };

            return encoder;
        },
        queue: {
            writeBuffer(target, offset, data, dataOffset = 0, size = data.byteLength - dataOffset)
            {
                target.mapped.set(new Uint8Array(data, dataOffset, size), offset);
                writes.push({ target, offset, data, dataOffset, size });
            },
            submit(commandBuffers)
            {
                for (const cb of commandBuffers)
                {
                    for (const op of cb.ops as Array<
                        | { type: 'compute'; pass: FakeComputePass }
                        | { type: 'copy'; source: FakeGpuBuffer; sourceOffset: number; destination: FakeGpuBuffer; destinationOffset: number; size: number }
                    >)
                    {
                        if (op.type === 'compute')
                        {
                            for (let d = 0; d < op.pass.dispatches.length; d++)
                            {
                                computeDispatches++;
                                executeCompute(op.pass);
                            }
                        }
                        else
                        {
                            op.destination.mapped.set(
                                op.source.mapped.subarray(op.sourceOffset, op.sourceOffset + op.size),
                                op.destinationOffset,
                            );
                        }
                    }
                }
            },
            onSubmittedWorkDone: async () => undefined,
        },
    };

    return device;
}
