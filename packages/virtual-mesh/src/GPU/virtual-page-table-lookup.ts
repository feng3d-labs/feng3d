/**
 * #1059 Phase F-B Phase 2a：GPU 页表查表着色器宿主运行器（真实 WebGPU compute 执行 + 回读 + 计时）。
 *
 * 用途：
 * - 浏览器验收/微基准：把 48-bit VA 批量打包为 `vmLookupRequests`，用 TSL 生成的查表着色器在真实
 *   GPU 上对页表 storage buffer 做 4 级查表，回读 `vmLookupResults` 并与 CPU 侧结果逐字段对比；
 * - 供世界示例 `?vm=1` 的 `verifyVirtualMemoryLookup` 调用（真实 device，非模拟）。
 *
 * 边界：不宣称 GPU 硬件 VA；这只是把软件页表放进 storage buffer 后的 GPU 查表（数据/参数间接层），
 * 不能替代 WebGPU 的物理 buffer 绑定约束；无 device 时调用方应走 CPU 回退（本模块不触碰全局状态）。
 */
import { VM_GPU_LOOKUP_STATUS, type GpuPageTableLookupResult } from './virtual-page-table';
import { buildVmPageTableLookupShader } from '../shaders/tsl/virtualMemory';

/** 单次 GPU 查表批次的计时（ms）。 */
export interface GpuPageTableLookupTimings
{
    readonly queries: number;
    readonly repeats: number;
    /** 重复 dispatch 的 GPU 计算总耗时（不含 shader 编译与回读）。 */
    readonly gpuComputeMs: number;
    /** 结果回读（copyBufferToBuffer + mapAsync）耗时。 */
    readonly gpuReadbackMs: number;
    /** 若传入 cpuLookup：CPU 侧同 VA 集合查表总耗时。 */
    readonly cpuLookupMs: number | null;
}

/** GPU 查表运行结果。 */
export interface GpuPageTableLookupRunResult
{
    readonly queries: number;
    /** 每次查询 4 个 u32：physicalPage/meta/status/leafTableIndex。 */
    readonly resultWords: Uint32Array;
    readonly results: readonly GpuPageTableLookupResult[];
    readonly compilationErrors: readonly string[];
    readonly compilationWarnings: readonly string[];
    readonly timings: GpuPageTableLookupTimings;
}

/** GPU 查表运行选项。 */
export interface RunGpuPageTableLookupOptions
{
    readonly device: GPUDevice;
    /** 页表 storage buffer（`GpuPageTable.buffer`；需含 STORAGE 用途且容量 ≥ maxTables×4096 B）。 */
    readonly pageTableBuffer: GPUBuffer;
    readonly maxTables: number;
    readonly vas: readonly number[];
    readonly workgroupSize?: number;
    readonly repeats?: number;
    /** 可选 CPU 对照函数（同 VA 集合），用于计时对比（结果不参与正确性判断）。 */
    readonly cpuLookup?: (va: number) => unknown;
}

/** 把 48-bit VA 列表打包为请求 u32 数组（每查询 2 词：vaLo、vaHi）。 */
export function packGpuLookupRequests(vas: readonly number[]): Uint32Array
{
    const out = new Uint32Array(vas.length * 2);

    for (let i = 0; i < vas.length; i++)
    {
        const va = vas[i];

        if (!Number.isInteger(va) || va < 0 || va >= 2 ** 48)
        {
            throw new Error(`GPU 查表请求 VA 非法：${va}`);
        }
        out[i * 2] = va >>> 0;
        out[i * 2 + 1] = Math.floor(va / 4294967296) >>> 0;
    }

    return out;
}

/** 解码单条 GPU 查表结果（4 个 u32）为与 `decodeGpuPageTableLookup` 相同形状的结果。 */
export function decodeGpuLookupResultAt(resultWords: Uint32Array, queryIndex: number, va: number): GpuPageTableLookupResult
{
    const base = queryIndex * 4;
    const physicalPage = resultWords[base] >>> 0;
    const meta = resultWords[base + 1] >>> 0;
    const status = resultWords[base + 2] >>> 0;
    const tableIndex = resultWords[base + 3] >>> 0;
    const valid = status === VM_GPU_LOOKUP_STATUS.VALID && tableIndex !== 0xffffffff;

    return {
        va,
        status,
        valid,
        physicalPage: valid ? physicalPage : 0,
        meta: valid ? meta : 0,
        generation: valid ? (meta >>> 8) & 0xffffff : 0,
        read: valid && (meta & 2) !== 0,
        write: valid && (meta & 4) !== 0,
        pinned: valid && (meta & 8) !== 0,
        tableIndex: valid ? tableIndex : -1,
        outOfBounds: status === VM_GPU_LOOKUP_STATUS.OUT_OF_BOUNDS,
    };
}

/**
 * 在真实 WebGPU device 上运行页表查表着色器并回读结果。
 *
 * 待测缓冲（requests/results/uniform/readback）全部在本函数内创建并在结束时销毁；
 * 传入的 `pageTableBuffer` 由调用方持有，不被销毁。`repeats` 用于微基准多次 dispatch（取总耗时）。
 */
export async function runGpuPageTableLookup(options: RunGpuPageTableLookupOptions): Promise<GpuPageTableLookupRunResult>
{
    const { device, pageTableBuffer, maxTables, vas } = options;
    const queries = vas.length;

    if (queries < 1) throw new Error('GPU 查表至少需要 1 个查询');
    if (!Number.isInteger(maxTables) || maxTables < 1) throw new Error(`GPU 查表 maxTables 非法：${maxTables}`);
    const workgroupSize = Math.max(1, Math.floor(options.workgroupSize ?? 64));
    const repeats = Math.max(1, Math.floor(options.repeats ?? 1));
    const code = buildVmPageTableLookupShader(workgroupSize);
    const module = device.createShaderModule({ label: 'vm-page-table-lookup', code });
    const compilation = await module.getCompilationInfo();
    const compilationErrors = compilation.messages.filter((m) => m.type === 'error').map((m) => `${m.lineNum}:${m.linePos} ${m.message}`);
    const compilationWarnings = compilation.messages.filter((m) => m.type === 'warning').map((m) => `${m.lineNum}:${m.linePos} ${m.message}`);

    if (compilationErrors.length > 0)
    {
        throw new Error(`页表查表着色器编译失败：${compilationErrors.join('; ')}`);
    }

    const pipeline = await device.createComputePipelineAsync({
        label: 'vm-page-table-lookup',
        layout: 'auto',
        compute: { module, entryPoint: 'main' },
    });
    const bindGroupLayout = pipeline.getBindGroupLayout(0);
    const requestsData = packGpuLookupRequests(vas);
    const requestsBytes = requestsData.byteLength;
    const resultsBytes = queries * 4 * 4;
    const requestsBuffer = device.createBuffer({
        label: 'vm-lookup-requests',
        size: requestsBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const resultsBuffer = device.createBuffer({
        label: 'vm-lookup-results',
        size: resultsBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    const uniformData = new Uint32Array([queries, maxTables, 0, 0]);
    const uniformBuffer = device.createBuffer({
        label: 'vm-lookup-uniforms',
        size: 16,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const readBuffer = device.createBuffer({
        label: 'vm-lookup-readback',
        size: resultsBytes,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });

    try
    {
        device.queue.writeBuffer(requestsBuffer, 0, requestsData.buffer, requestsData.byteOffset, requestsData.byteLength);
        device.queue.writeBuffer(uniformBuffer, 0, uniformData.buffer, 0, 16);
        const bindGroup = device.createBindGroup({
            label: 'vm-page-table-lookup',
            layout: bindGroupLayout,
            entries: [
                { binding: 0, resource: { buffer: pageTableBuffer } },
                { binding: 1, resource: { buffer: requestsBuffer } },
                { binding: 2, resource: { buffer: resultsBuffer } },
                { binding: 3, resource: { buffer: uniformBuffer } },
            ],
        });
        const workgroups = Math.max(1, Math.ceil(queries / workgroupSize));
        const dispatchOnce = (): void =>
        {
            const encoder = device.createCommandEncoder();
            const pass = encoder.beginComputePass();

            pass.setPipeline(pipeline);
            pass.setBindGroup(0, bindGroup);
            pass.dispatchWorkgroups(workgroups);
            pass.end();
            device.queue.submit([encoder.finish()]);
        };

        // 预热（shader/管线首次提交）后计时：多次 dispatch 取总耗时（不含回读）
        dispatchOnce();
        await device.queue.onSubmittedWorkDone();
        const t0 = performance.now();

        for (let r = 0; r < repeats; r++) dispatchOnce();
        await device.queue.onSubmittedWorkDone();
        const gpuComputeMs = performance.now() - t0;
        const tRead0 = performance.now();
        const copyEncoder = device.createCommandEncoder();

        copyEncoder.copyBufferToBuffer(resultsBuffer, 0, readBuffer, 0, resultsBytes);
        device.queue.submit([copyEncoder.finish()]);
        await readBuffer.mapAsync(GPUMapMode.READ);
        const mapped = new Uint32Array(readBuffer.getMappedRange().slice(0));
        const gpuReadbackMs = performance.now() - tRead0;

        readBuffer.unmap();
        let cpuLookupMs: number | null = null;

        if (options.cpuLookup)
        {
            const tCpu0 = performance.now();

            for (let r = 0; r < repeats; r++)
            {
                for (let i = 0; i < vas.length; i++) options.cpuLookup(vas[i]);
            }
            cpuLookupMs = performance.now() - tCpu0;
        }
        const results: GpuPageTableLookupResult[] = [];

        for (let i = 0; i < queries; i++) results.push(decodeGpuLookupResultAt(mapped, i, vas[i]));

        return {
            queries,
            resultWords: mapped,
            results,
            compilationErrors,
            compilationWarnings,
            timings: { queries, repeats, gpuComputeMs, gpuReadbackMs, cpuLookupMs },
        };
    }
    finally
    {
        requestsBuffer.destroy();
        resultsBuffer.destroy();
        uniformBuffer.destroy();
        readBuffer.destroy();
    }
}
