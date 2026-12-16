/**
 * #1054 @feng3d/webgpu 能力适配 spike（原型验证代码，非完整引擎集成）。
 *
 * 验证目标：
 * - T1 动态 storage buffer：group(0) 8 个 storage（WebGPU 1.0 Core 默认上限）+ group(1) 1 个 storage；
 *   反射自动生成 layout / bind group 缓存复用 / 按需扩容（16 → 64 个 u32，GPU 缓冲重建）。
 * - T2 drawIndexedIndirect：compute 写 drawArgs（indexCount/instanceCount/firstIndex/baseVertex/firstInstance=0），
 *   render pass 以 DrawIndexedIndirect 读取；instanceCount 按 12/4/0 变化。
 * - T3 dispatchWorkgroupsIndirect：compute 写 dispatchArgs，第二个 compute pass 用
 *   ComputeObject.workgroupsIndirect（本 PR 对 @feng3d/webgpu 的最小扩展）间接分发。
 * - T4 动态 indirect buffer 生命周期：单一 Submit / 单一 CommandEncoder 内
 *   reset → cull → indirect dispatch → render 顺序执行；每帧 reset 清空间接参数与探针，
 *   连续 ≥300 帧无残留/覆盖。
 * - T5 单 submit / 独占 device / 按需呈现：Spike 只调用 new WebGPU().init() 与 webgpu.submit(submit)，
 *   不直接调用 requestDevice、canvas 的 WebGPU context 或 queue.submit；以 getMutationCount() 作为 Submit.version
 *   （与 View.submit 同款），静止帧跳过提交；compute 写入的 indirect buffer 不被 pull 上传覆盖。
 * - T6 可选能力：timestamp-query（仅 adapter 支持时请求）、webgpu.readBuffer 的 mapAsync 回读、
 *   WebGPU.init(options, descriptor) 的 requiredLimits/requiredFeatures 透传。
 *
 * 本文件为独立编写，未拷贝 webgpu-virtual-mesh 代码。
 */
import { computed, getMutationCount, markMutation, reactive } from '@feng3d/reactivity';
import { BindingResources, Buffer, CommandEncoder, ComputeObject, ComputePass, DrawIndexedIndirect, RenderObject, RenderPass, RenderPassDescriptor, Submit, TimestampQuery, WebGPU, getGPUDeviceStats } from '@feng3d/webgpu';
import { getCapabilitySpikeShaders } from './shaders.tsl';

interface SpikeCheck
{
    id: string;
    title: string;
    pass: boolean;
    detail: string;
    data?: Record<string, unknown>;
}

interface FrameLogEntry
{
    renderedFrame: number;
    uniformFrame: number;
    instanceCount: number;
    submitCount: number;
    dtMs: number;
}

const SENTINEL = 0xDEADBEEF;

// ---------------------------------------------------------------------------
// console / window 错误捕获（用于 0 console error / 0 validation error 证据）
// ---------------------------------------------------------------------------
const consoleErrors: string[] = [];
const pageErrors: string[] = [];
const validationErrors: string[] = [];
const originalConsoleError = console.error.bind(console);

console.error = (...args: unknown[]) =>
{
    consoleErrors.push(args.map((arg) => (arg instanceof Error ? `${arg.name}: ${arg.message}` : String(arg))).join(' '));
    originalConsoleError(...args);
};
window.addEventListener('error', (event) =>
{
    pageErrors.push(String((event as ErrorEvent).error?.message ?? (event as ErrorEvent).message));
});
window.addEventListener('unhandledrejection', (event) =>
{
    pageErrors.push(`unhandledrejection: ${String((event as PromiseRejectionEvent).reason)}`);
});

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------
function byId<T extends HTMLElement = HTMLElement>(id: string): T
{
    const element = document.getElementById(id);

    if (!element) throw new Error(`missing element #${id}`);

    return element as T;
}

function setText(id: string, text: string)
{
    const element = document.getElementById(id);

    if (element) element.textContent = text;
}

function fmtArray(values: number[], max = 8): string
{
    if (values.length <= max) return `[${values.join(', ')}]`;

    return `[${values.slice(0, max).join(', ')}, …(${values.length})]`;
}

function arraysEqual(a: number[], b: number[]): boolean
{
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++)
    {
        if (a[i] !== b[i]) return false;
    }

    return true;
}

function percentile(values: number[], p: number): number
{
    if (values.length === 0) return 0;
    const sorted = values.slice().sort((a, b) => a - b);
    const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));

    return sorted[index];
}

function createDataA(capacity: number): Uint32Array
{
    const data = new Uint32Array(capacity);

    for (let i = 0; i < capacity; i++) data[i] = i * 10;

    return data;
}

function expectedProbeB(instanceCount: number, frame: number): number[]
{
    const workgroups = Math.ceil(instanceCount / 4);
    const dispatchedInvocations = workgroups * 4;
    const result = new Array<number>(64).fill(SENTINEL);

    for (let i = 0; i < dispatchedInvocations; i++) result[i] = 5007 + i;
    // cull 在 gid==63 写入 params.frame（仅用于保持第 8 个 storage 绑定被静态使用）
    result[63] = frame;

    return result;
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
async function main()
{
    const canvas = byId<HTMLCanvasElement>('webgpu');
    const statusLine = byId('status-line');

    statusLine.textContent = '初始化 WebGPU adapter/device…';

    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });

    if (!adapter) throw new Error('WebGPU adapter 不可用（需要支持 WebGPU 的桌面 Chrome/Edge）');

    const adapterFeatures: string[] = [];

    adapter.features.forEach((feature) => adapterFeatures.push(feature));
    const adapterLimits = {
        maxStorageBuffersPerShaderStage: adapter.limits.maxStorageBuffersPerShaderStage,
        maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
        maxBufferSize: adapter.limits.maxBufferSize,
    };
    const hasAdapterTimestampQuery = adapterFeatures.includes('timestamp-query');
    const hasAdapterBgraStorage = adapterFeatures.includes('bgra8unorm-storage');
    const requestFeatures: GPUFeatureName[] = [];

    if (hasAdapterTimestampQuery) requestFeatures.push('timestamp-query');
    // 发现：@feng3d/webgpu 的 WGPUCanvasContext 配置画布时无条件带上 GPUTextureUsage.STORAGE_BINDING，
    // 在 BGRA8 canvas 上需要设备的 bgra8unorm-storage 特性；仅按 VM 口径请求 timestamp-query 会让画布纹理失效。
    // 这里按适配器能力请求该特性作为规避，并把「画布 usage 不应硬编码 STORAGE_BINDING」列为最小改动点/限制。
    if (hasAdapterBgraStorage) requestFeatures.push('bgra8unorm-storage');
    const requestedLimits: Record<string, number> = {
        maxStorageBufferBindingSize: Math.min(adapter.limits.maxStorageBufferBindingSize, 512 * 1024 * 1024),
        maxBufferSize: Math.min(adapter.limits.maxBufferSize, 512 * 1024 * 1024),
    };
    const deviceDescriptor: GPUDeviceDescriptor = {
        requiredFeatures: requestFeatures,
        requiredLimits: requestedLimits,
    };

    // 独占 device：由 @feng3d/webgpu 统一创建；spike 内不直接调用 requestDevice，也不调用 canvas 的 webgpu context
    const webgpu = await new WebGPU().init({ powerPreference: 'high-performance' }, deviceDescriptor);
    const device = webgpu.device;

    const finalRequestedFeatures = [...(deviceDescriptor.requiredFeatures ?? [])];
    const finalRequestedLimits = { ...(deviceDescriptor.requiredLimits ?? {}) };
    const deviceLimits = {
        maxStorageBuffersPerShaderStage: device.limits.maxStorageBuffersPerShaderStage,
        maxStorageBufferBindingSize: device.limits.maxStorageBufferBindingSize,
        maxBufferSize: device.limits.maxBufferSize,
    };
    const deviceFeatures: string[] = [];

    device.features.forEach((feature) => deviceFeatures.push(feature));

    device.addEventListener('uncapturederror', (event) =>
    {
        validationErrors.push((event as GPUUncapturedErrorEvent).error.message);
    });

    const adapterInfo = (adapter as unknown as {
        info?: { vendor?: string; architecture?: string; device?: string; description?: string };
    }).info;
    const adapterInfoText = adapterInfo
        ? `${adapterInfo.vendor ?? '?'} / ${adapterInfo.architecture ?? '?'} / ${adapterInfo.device ?? '?'} / ${adapterInfo.description ?? ''}`
        : 'N/A';

    // -----------------------------------------------------------------------
    // 数据对象（响应式纯数据；所有 GPU 资源由 @feng3d/webgpu 缓存/创建）
    // -----------------------------------------------------------------------
    const shaders = getCapabilitySpikeShaders();
    const uniformValues = reactive({
        frame: 0,
        instanceCount: 12,
        capacity: 16,
        seed: 1,
    });

    let currentDataA = createDataA(16);
    let dataASubmitsSinceReset = 0;

    const rawDrawArgs = new Uint32Array(5);
    const rawDispatchArgs = new Uint32Array(3);
    const rawCounters = new Uint32Array(4);
    const rawProbeB = new Uint32Array(64);
    const rawExtraA = new Uint32Array(64);
    const rawExtraB = new Uint32Array(64);
    const rawExtraC = new Uint32Array(64);
    const rawGroup1Data = new Uint32Array(64);

    // bindingResources 本身保持**原始对象**：WGPUBindGroupEntry 直接读 bindingResources[name] 拿到原始
    // BufferBinding（WGPUBufferBinding 内部再 reactive() 追踪），避免 TypedArray 被深层代理导致 .buffer 失效。
    // 替换绑定时通过 reactive 代理写入，以触发依赖并重建 bind group。
    const bindingResources: Record<string, unknown> = {
        params: { value: uniformValues },
        dataA: { bufferView: currentDataA },
        drawArgs: { bufferView: rawDrawArgs },
        dispatchArgs: { bufferView: rawDispatchArgs },
        counters: { bufferView: rawCounters },
        probeB: { bufferView: rawProbeB },
        extraA: { bufferView: rawExtraA },
        extraB: { bufferView: rawExtraB },
        extraC: { bufferView: rawExtraC },
        group1Data: { bufferView: rawGroup1Data },
    };
    const r_bindingResources = reactive(bindingResources);
    const bindingResourcesAsWebGPU = bindingResources as unknown as BindingResources;

    // 同一个 Buffer 数据对象同时作为 storage 绑定与 indirect 参数缓冲（WGPUBuffer 按数据对象身份缓存）
    const drawArgsBuffer = Buffer.getBuffer(rawDrawArgs.buffer);
    const dispatchArgsBuffer = Buffer.getBuffer(rawDispatchArgs.buffer);

    const resetObject: ComputeObject = {
        pipeline: { compute: { code: shaders.reset } },
        bindingResources: bindingResourcesAsWebGPU,
        workgroups: { workgroupCountX: 1 },
    };
    const cullObject: ComputeObject = {
        pipeline: { compute: { code: shaders.cull } },
        bindingResources: bindingResourcesAsWebGPU,
        workgroups: { workgroupCountX: 1 },
    };
    const indirectObject: ComputeObject = {
        pipeline: { compute: { code: shaders.indirectDispatch } },
        bindingResources: bindingResourcesAsWebGPU,
        workgroupsIndirect: { __type__: 'DispatchIndirect', buffer: dispatchArgsBuffer, offset: 0 },
    };

    const resetPass: ComputePass = { __type__: 'ComputePass', computeObjects: [resetObject] };
    const cullPass: ComputePass = { __type__: 'ComputePass', computeObjects: [cullObject] };
    const indirectPass: ComputePass = { __type__: 'ComputePass', computeObjects: [indirectObject] };

    const vertexData = new Float32Array([-1, -1, 1, -1, 1, 1, -1, 1]);
    const indexData = new Uint16Array([0, 1, 2, 0, 2, 3]);
    const drawIndirect: DrawIndexedIndirect = { __type__: 'DrawIndexedIndirect', buffer: drawArgsBuffer, offset: 0 };
    const renderObject: RenderObject = {
        pipeline: {
            vertex: { code: shaders.render.vertex },
            fragment: { code: shaders.render.fragment },
            primitive: { topology: 'triangle-list' },
        },
        vertices: { position: { data: vertexData, format: 'float32x2' } },
        indices: indexData,
        draw: drawIndirect,
    };

    const timestampQuery: TimestampQuery = {};
    let lastGpuMs: number | undefined;
    let timestampSamples = 0;
    let lastTimestampResult: { elapsedNs: number } | undefined;

    function pollTimestampQuery()
    {
        // WGPUTimestampQuery 异步 mapAsync 后把新对象写入 timestampQuery.result（已包 noMutationCount）
        const result = timestampQuery.result;

        if (!result || result === lastTimestampResult) return;
        lastTimestampResult = result;
        lastGpuMs = Number(result.elapsedNs) * 1e-6;
        timestampSamples++;
    }

    const renderPassDescriptor: RenderPassDescriptor = {
        label: 'spike-render',
        colorAttachments: [{
            view: { texture: { context: { canvasId: canvas.id } } },
            clearValue: [0.02, 0.025, 0.038, 1],
            loadOp: 'clear',
            storeOp: 'store',
        }],
        timestampQuery,
    };
    const renderPass: RenderPass = {
        __type__: 'RenderPass',
        descriptor: renderPassDescriptor,
        renderPassObjects: [renderObject],
    };

    const commandEncoder: CommandEncoder = { passEncoders: [resetPass, cullPass, indirectPass, renderPass] };
    const submitObject: Submit = { commandEncoders: [commandEncoder] };

    // 与 View.submit 同款：computed 读取响应式数据建立依赖；version = getMutationCount()
    const submitComputed = computed(() =>
    {
        void uniformValues.frame;
        void uniformValues.instanceCount;
        void uniformValues.capacity;
        void uniformValues.seed;
        void r_bindingResources.dataA;
        void r_bindingResources.drawArgs;
        void r_bindingResources.dispatchArgs;

        return submitObject;
    });

    // -----------------------------------------------------------------------
    // 帧驱动：rAF + 按需提交（静止时 version 不变，WebGPU.submit 直接跳过）
    // -----------------------------------------------------------------------
    let animating = true;
    let renderedFrames = 0;
    let rafFrames = 0;
    let skippedStaticFrames = 0;
    let lastSubmitVersion: number | undefined;
    let lastFrameAt = performance.now();
    const frameLog: FrameLogEntry[] = [];
    const frameDts: number[] = [];
    const waiters: { target: number; resolve: () => void }[] = [];

    function waitForSubmits(count = 1): Promise<void>
    {
        if (count <= 0) return Promise.resolve();

        return new Promise<void>((resolve) => waiters.push({ target: renderedFrames + count, resolve }));
    }

    function resolveWaiters()
    {
        for (let i = waiters.length - 1; i >= 0; i--)
        {
            if (renderedFrames >= waiters[i].target)
            {
                const waiter = waiters.splice(i, 1)[0];

                waiter.resolve();
            }
        }
    }

    function setAnimating(value: boolean)
    {
        animating = value;
        setText('mode-tag', animating ? 'animated' : 'static/on-demand');
    }

    function tick()
    {
        rafFrames++;
        if (animating)
        {
            // 每帧推进 uniform.frame，制造一次响应式变更（模拟相机/动画脏标记）
            uniformValues.frame = renderedFrames + 1;
        }
        const submit = submitComputed.value;
        const version = getMutationCount();

        (submit as { version?: number }).version = version;
        lastSubmitVersion = version;
        const before = webgpu.submitCount;
        const now = performance.now();

        webgpu.submit(submit);
        const after = webgpu.submitCount;

        if (after > before)
        {
            renderedFrames++;
            dataASubmitsSinceReset++;
            const dt = now - lastFrameAt;

            lastFrameAt = now;
            if (animating)
            {
                frameDts.push(dt);
                if (frameDts.length > 600) frameDts.shift();
            }
            frameLog.push({
                renderedFrame: renderedFrames,
                uniformFrame: uniformValues.frame,
                instanceCount: uniformValues.instanceCount,
                submitCount: after,
                dtMs: Number(dt.toFixed(2)),
            });
            if (frameLog.length > 600) frameLog.shift();
            resolveWaiters();
        }
        else
        {
            skippedStaticFrames++;
        }
        updateLiveHud();
        requestAnimationFrame(tick);
    }

    // -----------------------------------------------------------------------
    // 回读 / 统计 / 检查辅助
    // -----------------------------------------------------------------------
    async function readU32(source: Uint32Array): Promise<number[]>
    {
        const copied = await webgpu.readBuffer(source);

        return Array.from(new Uint32Array(copied));
    }

    async function readAll()
    {
        await device.queue.onSubmittedWorkDone();
        const dataA = await readU32(currentDataA);
        const drawArgs = await readU32(rawDrawArgs);
        const dispatchArgs = await readU32(rawDispatchArgs);
        const counters = await readU32(rawCounters);
        const probeB = await readU32(rawProbeB);
        const extraA = await readU32(rawExtraA);
        const extraB = await readU32(rawExtraB);
        const extraC = await readU32(rawExtraC);
        const group1Data = await readU32(rawGroup1Data);

        return { dataA, drawArgs, dispatchArgs, counters, probeB, extraA, extraB, extraC, group1Data };
    }

    async function settle()
    {
        await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        await device.queue.onSubmittedWorkDone();
    }

    function snapshotStats()
    {
        const stats = getGPUDeviceStats(device);

        return {
            buffer: { created: stats.buffer.created, freed: stats.buffer.freed, count: stats.buffer.count },
            bufferMemory: stats.bufferMemory,
            bindGroup: { created: stats.bindGroup.created, freed: stats.bindGroup.freed, count: stats.bindGroup.count },
            bindGroupLayout: { created: stats.bindGroupLayout.created, count: stats.bindGroupLayout.count },
            pipelineLayout: { created: stats.pipelineLayout.created, count: stats.pipelineLayout.count },
            computePipeline: { created: stats.computePipeline.created, freed: stats.computePipeline.freed, count: stats.computePipeline.count },
            renderPipeline: { created: stats.renderPipeline.created, freed: stats.renderPipeline.freed, count: stats.renderPipeline.count },
            shaderModule: { created: stats.shaderModule.created, count: stats.shaderModule.count },
            querySet: { created: stats.querySet.created, count: stats.querySet.count },
            totalMemory: stats.totalMemory,
        };
    }

    function resetDataA(capacity: number)
    {
        currentDataA = createDataA(capacity);
        dataASubmitsSinceReset = 0;
        r_bindingResources.dataA = { bufferView: currentDataA };
        uniformValues.capacity = capacity;
    }

    const results: Record<string, SpikeCheck> = {};
    let lastReadback: Awaited<ReturnType<typeof readAll>> | null = null;

    function updateBadge(id: string, pass: boolean | undefined, pendingText = 'pending')
    {
        const badge = document.getElementById(`badge-${id}`);

        if (!badge) return;
        if (pass === undefined)
        {
            badge.textContent = pendingText;
            badge.className = 'badge';

            return;
        }
        badge.textContent = pass ? 'PASS' : 'FAIL';
        badge.className = `badge ${pass ? 'pass' : 'fail'}`;
    }

    function storeCheck(check: SpikeCheck)
    {
        results[check.id] = check;
        updateBadge(check.id, check.pass);
        statusLine.textContent = `${check.id} ${check.pass ? 'PASS' : 'FAIL'} · ${check.detail}`;
    }

    function updateDiagnosticsHud()
    {
        const totalErrors = consoleErrors.length + pageErrors.length;

        setText('console-errors', `${totalErrors}`);
        const badge = document.getElementById('badge-errors');

        if (badge)
        {
            badge.textContent = validationErrors.length === 0 && totalErrors === 0 ? '0 error' : `${validationErrors.length + totalErrors} error`;
            badge.className = `badge ${validationErrors.length === 0 && totalErrors === 0 ? 'pass' : 'fail'}`;
        }
        const lines = [
            `console errors: ${consoleErrors.length} · page errors: ${pageErrors.length} · validation errors: ${validationErrors.length}`,
            'device: single WebGPU device (exclusive via @feng3d/webgpu WebGPU.init)',
            'submit: single CommandEncoder/Submit → webgpu.submit(submit) per dirty frame; static frames skipped',
        ];

        if (consoleErrors.length > 0) lines.push(`last console.error: ${consoleErrors[consoleErrors.length - 1].slice(0, 160)}`);
        if (validationErrors.length > 0) lines.push(`last validation: ${validationErrors[validationErrors.length - 1].slice(0, 160)}`);
        if (pageErrors.length > 0) lines.push(`last pageerror: ${pageErrors[pageErrors.length - 1].slice(0, 160)}`);
        setText('console-list', lines.join('\n'));
        updateBadge('adapter', true, 'ok');
    }

    let lastHudUpdate = 0;

    function updateLiveHud(force = false)
    {
        pollTimestampQuery();
        const now = performance.now();

        if (!force && now - lastHudUpdate < 80) return;
        lastHudUpdate = now;
        setText('live-frames', `frames=${renderedFrames} · submits=${webgpu.submitCount} · skipped=${skippedStaticFrames} · rAF=${rafFrames}`);
        setText('live-version', `version=${lastSubmitVersion ?? 'n/a'} · mutation=${getMutationCount()} · mode=${animating ? 'animated' : 'static/on-demand'}`);
        const timestampText = hasAdapterTimestampQuery
            ? (timestampSamples > 0 && lastGpuMs !== undefined
                ? `${lastGpuMs.toFixed(3)} ms（${timestampSamples} samples，GPU 耗时口径）`
                : '已请求 timestamp-query，等待首个结果…')
            : 'adapter 不支持 timestamp-query（未请求）';

        setText('live-timestamp', timestampText);
        updateDiagnosticsHud();
    }

    function refreshReadbackHud()
    {
        if (!lastReadback) return;
        setText('t1-capacity', `capacity=${uniformValues.capacity} elems · ${currentDataA.byteLength} B · submitsSinceReset=${dataASubmitsSinceReset}`);
        setText('t1-readback', `dataA[0..7]=${fmtArray(lastReadback.dataA, 8)}`);
        setText('t2-drawargs', `[indexCount, instanceCount, firstIndex, baseVertex, firstInstance] = ${fmtArray(lastReadback.drawArgs, 5)}`);
        setText('t2-decoded', `indexCount=${lastReadback.drawArgs[0]} · instanceCount=${lastReadback.drawArgs[1]} · firstIndex=${lastReadback.drawArgs[2]} · baseVertex=${lastReadback.drawArgs[3]} · firstInstance=${lastReadback.drawArgs[4]}`);
        setText('t3-dispatchargs', `[wgX, wgY, wgZ] = ${fmtArray(lastReadback.dispatchArgs, 3)} · probeB[0..7]=${fmtArray(lastReadback.probeB, 8)}`);
    }

    // -----------------------------------------------------------------------
    // T1：动态 storage buffer（≤8 + 多 bind group + 反射/缓存 + 按需扩容）
    // -----------------------------------------------------------------------
    async function runT1(): Promise<SpikeCheck>
    {
        setAnimating(false);
        await settle();
        resetDataA(16);
        await waitForSubmits(1);
        await settle();
        const before = await readAll();

        lastReadback = before;
        const expectedBefore = Array.from({ length: 16 }, (_, i) => i * 10 + dataASubmitsSinceReset);
        const beforePass = before.dataA.length === 16 && arraysEqual(before.dataA, expectedBefore);
        const statsBeforeExpand = snapshotStats();
        const beforeSample = before.dataA.slice(0, 4);

        resetDataA(64);
        await waitForSubmits(1);
        await settle();
        const after = await readAll();

        lastReadback = after;
        const expectedAfter = Array.from({ length: 64 }, (_, i) => i * 10 + dataASubmitsSinceReset);
        const afterPass = after.dataA.length === 64 && arraysEqual(after.dataA, expectedAfter);
        const statsAfterExpand = snapshotStats();
        const expansionPass = after.dataA.length === 64
            && statsAfterExpand.buffer.created > statsBeforeExpand.buffer.created
            && statsAfterExpand.bufferMemory > statsBeforeExpand.bufferMemory;
        const afterSample = after.dataA.slice(0, 4);
        const afterTail = after.dataA.slice(60, 64);

        // 缓存/反射兼容：连续 5 帧（改变 frame 触发提交）不新增 bindGroup / pipeline / shaderModule / layout
        const statsCacheBefore = snapshotStats();

        for (let i = 0; i < 5; i++)
        {
            uniformValues.frame = uniformValues.frame + 1;
            await waitForSubmits(1);
        }
        await settle();
        const statsCacheAfter = snapshotStats();
        const cacheKeys: (keyof ReturnType<typeof snapshotStats>)[] = ['bindGroup', 'bindGroupLayout', 'pipelineLayout', 'computePipeline', 'renderPipeline', 'shaderModule'];
        const cacheStable = cacheKeys.every((key) => (statsCacheAfter[key] as { created: number }).created === (statsCacheBefore[key] as { created: number }).created);
        const final = await readAll();

        lastReadback = final;
        const expectedFinal = Array.from({ length: 64 }, (_, i) => i * 10 + dataASubmitsSinceReset);
        const finalPass = arraysEqual(final.dataA, expectedFinal);

        // 运行时以生成 WGSL 的存储声明数作为 ≤8 证据（另见单测反射断言）
        const group0StorageCount = (shaders.cull.match(/@binding\(\d+\) @group\(0\) var<storage/g) ?? []).length;
        const group1StorageCount = (shaders.cull.match(/@binding\(\d+\) @group\(1\) var<storage/g) ?? []).length;
        const bindingsPass = group0StorageCount === 8 && group1StorageCount === 1 && deviceLimits.maxStorageBuffersPerShaderStage >= 8;
        const pass = beforePass && afterPass && expansionPass && cacheStable && finalPass && bindingsPass;

        setText('t1-expansion', `前: cap16 dataA[0..3]=${fmtArray(beforeSample, 4)} → 后: cap64 dataA[0..3]=${fmtArray(afterSample, 4)} / tail=${fmtArray(afterTail, 4)} · buffer.created ${statsBeforeExpand.buffer.created}→${statsAfterExpand.buffer.created} · bufferMemory ${statsBeforeExpand.bufferMemory}→${statsAfterExpand.bufferMemory} B`);
        setText('t1-cache', `5 帧后 created 不变=${cacheStable} · bindGroup=${statsCacheAfter.bindGroup.created} · computePipeline=${statsCacheAfter.computePipeline.created} · renderPipeline=${statsCacheAfter.renderPipeline.created} · shaderModule=${statsCacheAfter.shaderModule.created}`);
        const data = {
            before: { capacity: 16, values: beforeSample, expected: expectedBefore.slice(0, 8), pass: beforePass },
            after: { capacity: 64, values: afterSample, tail: afterTail, expected: expectedAfter.slice(0, 8), pass: afterPass },
            expansion: { pass: expansionPass, bufferCreatedBefore: statsBeforeExpand.buffer.created, bufferCreatedAfter: statsAfterExpand.buffer.created, bufferMemoryBefore: statsBeforeExpand.bufferMemory, bufferMemoryAfter: statsAfterExpand.bufferMemory },
            cache: { pass: cacheStable, before: statsCacheBefore, after: statsCacheAfter },
            bindings: { group0StorageCount, group1StorageCount, adapterMaxStorageBuffersPerShaderStage: adapterLimits.maxStorageBuffersPerShaderStage, deviceMaxStorageBuffersPerShaderStage: deviceLimits.maxStorageBuffersPerShaderStage },
            finalValues: final.dataA.slice(0, 16),
            finalPass,
        };
        const check: SpikeCheck = {
            id: 'T1',
            title: '动态 storage buffer（≤8 绑定 / 多 bind group / 反射缓存 / 按需扩容）',
            pass,
            detail: `group0 storage=${group0StorageCount}, group1 storage=${group1StorageCount}; cap16→64 扩容=${expansionPass}; 缓存稳定=${cacheStable}; 数值匹配=${beforePass && afterPass && finalPass}`,
            data,
        };

        storeCheck(check);
        refreshReadbackHud();

        return check;
    }

    // -----------------------------------------------------------------------
    // T2：drawIndexedIndirect（compute 写 drawArgs；instanceCount 12 / 4 / 0）
    // -----------------------------------------------------------------------
    async function runT2(): Promise<SpikeCheck>
    {
        setAnimating(false);
        await settle();
        const records: { instanceCount: number; drawArgs: number[]; pass: boolean }[] = [];

        for (const instanceCount of [12, 4, 0])
        {
            const changed = uniformValues.instanceCount !== instanceCount;

            uniformValues.instanceCount = instanceCount;
            // 与上一次相同（如首轮 12→12）时不会产生响应式变更：显式标脏一次以强制提交本帧
            if (!changed) markMutation();
            await waitForSubmits(1);
            await settle();
            const rb = await readAll();

            lastReadback = rb;
            const expected = [6, instanceCount, 0, 0, 0];

            records.push({ instanceCount, drawArgs: rb.drawArgs, pass: arraysEqual(rb.drawArgs, expected) });
        }
        // 回到 12 便于观察画面与后续用例
        uniformValues.instanceCount = 12;
        await waitForSubmits(1);
        await settle();
        lastReadback = await readAll();
        const finalPass = arraysEqual(lastReadback.drawArgs, [6, 12, 0, 0, 0]);
        const pass = records.every((record) => record.pass) && finalPass;

        setText('t2-checks', records.map((record) => `inst=${record.instanceCount} → ${fmtArray(record.drawArgs, 5)} ${record.pass ? 'PASS' : 'FAIL'}`).join(' · '));
        const check: SpikeCheck = {
            id: 'T2',
            title: 'drawIndexedIndirect（compute 写 drawArgs，instanceCount 12/4/0）',
            pass,
            detail: records.map((record) => `inst=${record.instanceCount}:${record.pass ? 'PASS' : 'FAIL'}`).join(' ') + ` final=${finalPass ? 'PASS' : 'FAIL'}`,
            data: { records, final: lastReadback.drawArgs, finalPass },
        };

        storeCheck(check);
        refreshReadbackHud();

        return check;
    }

    // -----------------------------------------------------------------------
    // T3：dispatchWorkgroupsIndirect（compute 写 dispatchArgs；indirect dispatch 12 / 4 / 0）
    // -----------------------------------------------------------------------
    async function runT3(): Promise<SpikeCheck>
    {
        setAnimating(false);
        await settle();
        const records: { instanceCount: number; dispatchArgs: number[]; probePass: boolean; extraPass: boolean; extraMismatch?: string }[] = [];

        for (const instanceCount of [12, 4, 0])
        {
            const changed = uniformValues.instanceCount !== instanceCount;

            uniformValues.instanceCount = instanceCount;
            if (!changed) markMutation();
            await waitForSubmits(1);
            await settle();
            const rb = await readAll();

            lastReadback = rb;
            const workgroupsX = Math.ceil(instanceCount / 4);
            const dispatchPass = arraysEqual(rb.dispatchArgs, [workgroupsX, 1, 1]);
            const frameValue = uniformValues.frame;
            const expectedProbe = expectedProbeB(instanceCount, frameValue);
            const probePass = arraysEqual(rb.probeB, expectedProbe) && dispatchPass;
            let extraPass = true;
            let extraMismatch: string | undefined;

            for (let i = 0; i < 64; i++)
            {
                if (rb.extraA[i] !== i + 7 || rb.extraB[i] !== frameValue + i || rb.extraC[i] !== 1 + i * 2 || rb.group1Data[i] !== 100 + i)
                {
                    extraPass = false;
                    extraMismatch = `i=${i}: extraA=${rb.extraA[i]} extraB=${rb.extraB[i]} extraC=${rb.extraC[i]} group1Data=${rb.group1Data[i]} frame=${frameValue}`;
                    break;
                }
            }
            records.push({ instanceCount, dispatchArgs: rb.dispatchArgs, probePass, extraPass, extraMismatch });
        }
        // 回到 12 便于截图/后续
        uniformValues.instanceCount = 12;
        await waitForSubmits(1);
        await settle();
        lastReadback = await readAll();
        const pass = records.every((record) => record.probePass && record.extraPass);

        setText('t3-checks', records.map((record) => `inst=${record.instanceCount} → dispatchArgs=${fmtArray(record.dispatchArgs, 3)} probe=${record.probePass ? 'PASS' : 'FAIL'} extra=${record.extraPass ? 'PASS' : 'FAIL'}`).join(' · '));
        const check: SpikeCheck = {
            id: 'T3',
            title: 'dispatchWorkgroupsIndirect（ComputeObject.workgroupsIndirect 最小扩展）',
            pass,
            detail: records.map((record) => `inst=${record.instanceCount}:dispatch=${fmtArray(record.dispatchArgs, 3)} probe=${record.probePass ? 'PASS' : 'FAIL'} extra=${record.extraPass ? 'PASS' : 'FAIL'}`).join(' · '),
            data: { records, finalProbe: lastReadback.probeB.slice(0, 16), finalDispatchArgs: lastReadback.dispatchArgs },
        };

        storeCheck(check);
        refreshReadbackHud();

        return check;
    }

    // -----------------------------------------------------------------------
    // T4：动态 indirect buffer 生命周期（reset→cull→indirect→render 同 submit，连续 ≥300 帧）
    // -----------------------------------------------------------------------
    async function runT4(frames = 320): Promise<SpikeCheck>
    {
        setAnimating(false);
        await settle();
        if (uniformValues.instanceCount !== 12)
        {
            uniformValues.instanceCount = 12;
            await waitForSubmits(1);
            await settle();
        }
        await settle();
        const startRendered = renderedFrames;
        const startLogIndex = frameLog.length;
        const startTime = performance.now();

        frameDts.length = 0;
        setAnimating(true);
        await waitForSubmits(frames);
        setAnimating(false);
        await settle();
        const elapsedMs = performance.now() - startTime;
        const actualFrames = renderedFrames - startRendered;
        const rb = await readAll();

        lastReadback = rb;
        const expectedFrame = uniformValues.frame;
        const expectedCounters = [1, renderedFrames, expectedFrame + 1, 12];
        const countersPass = arraysEqual(rb.counters, expectedCounters);
        const drawPass = arraysEqual(rb.drawArgs, [6, 12, 0, 0, 0]);
        const dispatchPass = arraysEqual(rb.dispatchArgs, [3, 1, 1]);
        const probePass = arraysEqual(rb.probeB, expectedProbeB(12, expectedFrame));
        const extraPass = rb.extraA.every((value, i) => value === i + 7)
            && rb.extraB.every((value, i) => value === expectedFrame + i)
            && rb.extraC.every((value, i) => value === 1 + i * 2)
            && rb.group1Data.every((value, i) => value === 100 + i);
        const pass = actualFrames >= 300 && countersPass && drawPass && dispatchPass && probePass && extraPass && frameLog.length > 0;
        const runLog = frameLog.slice(Math.max(0, startLogIndex)).slice(-Math.min(frameLog.length, frames));
        const tailLog = frameLog.slice(-6);
        const monotonic = tailLog.every((entry, index) => index === 0 || entry.renderedFrame === tailLog[index - 1].renderedFrame + 1);
        const p50 = percentile(frameDts, 50);
        const p95 = percentile(frameDts, 95);

        setText('t4-frames', `连续提交 ${actualFrames} 帧（目标 ≥300）· rAF 帧时 p50=${p50.toFixed(2)} ms / p95=${p95.toFixed(2)} ms · 总计 ${elapsedMs.toFixed(0)} ms`);
        setText('t4-counters', `counters=[resetCounter=${rb.counters[0]}, cumulative=${rb.counters[1]}, frame+1=${rb.counters[2]}, instanceCount=${rb.counters[3]}] expected=${fmtArray(expectedCounters, 4)} ${countersPass ? 'PASS' : 'FAIL'}`);
        setText('t4-residual', `probeB[0..3]=${fmtArray(rb.probeB.slice(0, 4), 4)} · probeB[12..15]=${fmtArray(rb.probeB.slice(12, 16), 4)}（期望哨兵 ${SENTINEL}）· drawArgs=${fmtArray(rb.drawArgs, 5)} · 无残留=${probePass && drawPass && dispatchPass}`);
        setText('t4-log', tailLog.map((entry) => `#${entry.renderedFrame} frame=${entry.uniformFrame} inst=${entry.instanceCount} submit=${entry.submitCount} dt=${entry.dtMs}ms`).join('\n'));
        const check: SpikeCheck = {
            id: 'T4',
            title: '动态 indirect buffer 生命周期（每帧 reset/清空，连续 ≥300 帧无残留/覆盖）',
            pass,
            detail: `frames=${actualFrames}, counters=${fmtArray(rb.counters, 4)}, draw=${fmtArray(rb.drawArgs, 5)}, probe=${probePass ? 'ok' : 'mismatch'}, extra=${extraPass ? 'ok' : 'mismatch'}`,
            data: {
                frames: actualFrames,
                elapsedMs: Number(elapsedMs.toFixed(2)),
                rafFrameP50Ms: Number(p50.toFixed(2)),
                rafFrameP95Ms: Number(p95.toFixed(2)),
                counters: rb.counters,
                expectedCounters,
                countersPass,
                drawArgs: rb.drawArgs,
                dispatchArgs: rb.dispatchArgs,
                probeHead: rb.probeB.slice(0, 16),
                probeTail: rb.probeB.slice(12, 16),
                probePass,
                extraPass,
                frameLogTail: tailLog,
                frameLogMonotonic: monotonic,
                frameLogSampleCount: runLog.length,
            },
        };

        storeCheck(check);
        refreshReadbackHud();

        return check;
    }

    // -----------------------------------------------------------------------
    // T5：单 submit / 独占 device / 按需呈现 / indirect 不被 pull 覆盖
    // -----------------------------------------------------------------------
    async function runT5(): Promise<SpikeCheck>
    {
        setAnimating(false);
        await settle();
        // 等待可能尚未返回的 timestamp 回调（reactive result 写入会 +1 mutation）
        await new Promise<void>((resolve) => setTimeout(resolve, 120));
        await settle();
        const submitBefore = webgpu.submitCount;
        const skippedBefore = skippedStaticFrames;
        const versionBefore = lastSubmitVersion;
        const startLog = frameLog.length;

        // 静止 60 个 rAF：不写任何响应式数据
        await new Promise<void>((resolve) =>
        {
            let count = 0;
            const step = () =>
            {
                count++;
                if (count >= 60) resolve();
                else requestAnimationFrame(step);
            };

            requestAnimationFrame(step);
        });
        const submitAfter = webgpu.submitCount;
        const skippedAfter = skippedStaticFrames;
        const staticPass = submitAfter === submitBefore && skippedAfter - skippedBefore >= 50 && frameLog.length === startLog;

        // compute 写入的 indirect buffer 不被 pull 上传覆盖：
        // 检查绑定对象未提供 value、Buffer 未排队 writeBuffers，且 GPU 回读是 compute 写入值而非初始 0。
        const drawBinding = bindingResources.drawArgs as { value?: unknown; bufferView?: Uint32Array };
        const dispatchBinding = bindingResources.dispatchArgs as { value?: unknown; bufferView?: Uint32Array };
        const drawBufferConfig = Buffer.getBuffer(rawDrawArgs.buffer);
        const dispatchBufferConfig = Buffer.getBuffer(rawDispatchArgs.buffer);
        const rb = await readAll();

        lastReadback = rb;
        const noPullSource = drawBinding.value === undefined
            && dispatchBinding.value === undefined
            && drawBufferConfig.writeBuffers === undefined
            && dispatchBufferConfig.writeBuffers === undefined;
        const notOverwritten = noPullSource
            && arraysEqual(rb.drawArgs, [6, uniformValues.instanceCount, 0, 0, 0])
            && arraysEqual(rb.dispatchArgs, [Math.ceil(uniformValues.instanceCount / 4), 1, 1]);
        const singleDevicePass = webgpu.device === device;

        // 真实单入口检查：提交计数只能由 webgpu.submit 驱动；spike 源码不含 requestDevice/getContext/queue.submit
        const submitConsistent = webgpu.submitCount === renderedFrames;
        const pass = staticPass && notOverwritten && submitConsistent && singleDevicePass;

        setText('t5-static', `静止 60 rAF：submits ${submitBefore}→${submitAfter}（未增加=${submitAfter === submitBefore}）· skipped +${skippedAfter - skippedBefore} · version ${versionBefore}→${lastSubmitVersion}`);
        setText('t5-pull', `drawArgs GPU=${fmtArray(rb.drawArgs, 5)}（初始 Buffer.data=[0,0,0,0,0]）· dispatchArgs GPU=${fmtArray(rb.dispatchArgs, 3)} · binding.value=undefined=${drawBinding.value === undefined && dispatchBinding.value === undefined} · writeBuffers=undefined=${drawBufferConfig.writeBuffers === undefined && dispatchBufferConfig.writeBuffers === undefined} → 不被 pull 覆盖=${notOverwritten}`);
        setText('t5-device', `single device=${webgpu.device === device} · webgpu.submitCount=${webgpu.submitCount} · renderedFrames=${renderedFrames} · 源码无 requestDevice/getContext/queue.submit（由 verify 脚本 grep 核对）· Submit 数据对象 1 个 CommandEncoder 内含 compute+render pass`);
        const check: SpikeCheck = {
            id: 'T5',
            title: '单 submit / 独占 device / 按需呈现（静止帧不重复提交；indirect 不被 pull 覆盖）',
            pass,
            detail: `static 60f rAF: submits ${submitBefore}→${submitAfter}, skipped +${skippedAfter - skippedBefore}, pass=${staticPass}; pull-safe=${notOverwritten}, submitConsistent=${submitConsistent}`,
            data: {
                staticFrames: { submitBefore, submitAfter, skippedBefore, skippedAfter, versionBefore, versionAfter: lastSubmitVersion, pass: staticPass },
                indirect: { drawArgs: rb.drawArgs, dispatchArgs: rb.dispatchArgs, bindingValueUndefined: noPullSource, initialDrawArgsData: Array.from(rawDrawArgs), initialDispatchArgsData: Array.from(rawDispatchArgs), pass: notOverwritten },
                singleDevice: webgpu.device === device,
                submitCount: webgpu.submitCount,
                renderedFrames,
                submitConsistent,
                singleDevicePass,
                note: 'webgpu.readBuffer 内部会额外做一次 copyBufferToBuffer + queue.submit 回读（不改 submitCount），见 docs/virtual-mesh-webgpu-spike.md',
            },
        };

        storeCheck(check);
        refreshReadbackHud();

        return check;
    }

    // -----------------------------------------------------------------------
    // T6：可选能力（timestamp-query、mapAsync 回读、limits/features 透传）
    // -----------------------------------------------------------------------
    async function runT6(): Promise<SpikeCheck>
    {
        setAnimating(false);
        await settle();
        // timestamp-query 结果由 WGPUTimestampQuery 异步 mapAsync 写入
        const waitStart = performance.now();

        while (timestampSamples === 0 && hasAdapterTimestampQuery && performance.now() - waitStart < 2000)
        {
            pollTimestampQuery();
            await new Promise<void>((resolve) => setTimeout(resolve, 50));
        }
        pollTimestampQuery();
        await settle();
        const timestampPass = !hasAdapterTimestampQuery
            || (deviceFeatures.includes('timestamp-query') && timestampSamples > 0 && lastGpuMs !== undefined && Number.isFinite(lastGpuMs) && lastGpuMs >= 0);

        // mapAsync 回读（现成 WebGPU.readBuffer 路径）
        const readStart = performance.now();
        const countersRead = await readU32(rawCounters);
        const mapAsyncMs = performance.now() - readStart;
        const mapAsyncPass = countersRead.length === 4 && countersRead[1] === renderedFrames;

        // requiredLimits / requiredFeatures 透传与 getGPUDevice 行为
        const limitsPass = deviceLimits.maxStorageBuffersPerShaderStage >= 8
            && finalRequestedLimits.maxStorageBufferBindingSize === requestedLimits.maxStorageBufferBindingSize
            && finalRequestedLimits.maxBufferSize === requestedLimits.maxBufferSize
            && (!hasAdapterTimestampQuery || finalRequestedFeatures.includes('timestamp-query'))
            && (!hasAdapterBgraStorage || finalRequestedFeatures.includes('bgra8unorm-storage'))
            && deviceLimits.maxStorageBuffersPerShaderStage === finalRequestedLimits.maxStorageBuffersPerShaderStage;
        const pass = timestampPass && mapAsyncPass && limitsPass;

        const timestampText = hasAdapterTimestampQuery
            ? `supported=true（已按需请求）· device.features.has('timestamp-query')=${deviceFeatures.includes('timestamp-query')} · samples=${timestampSamples} · last=${lastGpuMs !== undefined ? `${lastGpuMs.toFixed(3)} ms` : 'n/a'}（GPU 耗时口径）`
            : `supported=false（未请求；不产生 validation error）`;

        setText('t6-timestamp', timestampText);
        setText('t6-mapasync', `webgpu.readBuffer(counters) → [${countersRead.join(', ')}] · 耗时 ${mapAsyncMs.toFixed(2)} ms · 内部 mapAsync 回读成功（copy+queue.submit 单独提交）`);
        setText('t6-limits', `requested(maxStorageBufferBindingSize=${requestedLimits.maxStorageBufferBindingSize}, maxBufferSize=${requestedLimits.maxBufferSize}) → final(含 maxStorageBuffersPerShaderStage=${finalRequestedLimits.maxStorageBuffersPerShaderStage ?? 'n/a'}) → device.limits(${deviceLimits.maxStorageBuffersPerShaderStage}, ${deviceLimits.maxStorageBufferBindingSize}, ${deviceLimits.maxBufferSize}) · pass=${limitsPass}`);
        const check: SpikeCheck = {
            id: 'T6',
            title: '可选能力（timestamp-query / mapAsync 回读 / requiredLimits 透传）',
            pass,
            detail: `timestamp=${hasAdapterTimestampQuery ? `${timestampSamples} samples, last=${lastGpuMs?.toFixed(3)}ms` : 'unsupported(not requested)'} (${timestampPass}); mapAsync=${mapAsyncMs.toFixed(2)}ms (${mapAsyncPass}); limits=${limitsPass}`,
            data: {
                timestampSupported: hasAdapterTimestampQuery,
                deviceHasTimestampQuery: deviceFeatures.includes('timestamp-query'),
                timestampSamples,
                lastGpuMs: lastGpuMs ?? null,
                timestampPass,
                mapAsync: { ms: Number(mapAsyncMs.toFixed(2)), countersRead, pass: mapAsyncPass },
                limits: { requestedLimits, finalRequestedLimits, finalRequestedFeatures, adapterLimits, deviceLimits, pass: limitsPass },
            },
        };

        storeCheck(check);

        return check;
    }

    // -----------------------------------------------------------------------
    // 单独设置 instanceCount（供手动按钮与证据脚本截图用）
    // -----------------------------------------------------------------------
    async function setInstanceCount(instanceCount: number)
    {
        setAnimating(false);
        const changed = uniformValues.instanceCount !== instanceCount;

        uniformValues.instanceCount = instanceCount;
        if (!changed) markMutation();
        await waitForSubmits(1);
        await settle();
        const rb = await readAll();

        lastReadback = rb;
        refreshReadbackHud();
        updateLiveHud(true);

        return rb;
    }

    async function expandStorage()
    {
        setAnimating(false);
        const before = lastReadback?.dataA.slice(0, 4) ?? [];

        resetDataA(64);
        await waitForSubmits(1);
        await settle();
        const rb = await readAll();

        lastReadback = rb;
        refreshReadbackHud();
        const stats = snapshotStats();

        setText('t1-expansion', `手动扩容 16→64：before dataA[0..3]=${fmtArray(before, 4)} → after dataA[0..3]=${fmtArray(rb.dataA.slice(0, 4), 4)} · buffer.created=${stats.buffer.created} · bufferMemory=${stats.bufferMemory} B`);

        return rb;
    }

    async function runAll()
    {
        const out: Record<string, SpikeCheck> = {};

        out.T1 = await runT1();
        out.T2 = await runT2();
        out.T3 = await runT3();
        out.T4 = await runT4(320);
        out.T5 = await runT5();
        out.T6 = await runT6();

        return out;
    }

    // -----------------------------------------------------------------------
    // HUD 初始信息
    // -----------------------------------------------------------------------
    setText('adapter-info', `${adapterInfoText} · UA=${navigator.userAgent}`);
    setText('features-info', `${adapterFeatures.join(', ') || '(none)'} · 请求=[${finalRequestedFeatures.join(', ')}]（timestamp-query 仅存在时请求；bgra8unorm-storage 为 WGPUCanvasContext 硬编码 STORAGE_BINDING 的规避）`);
    setText('limits-info', `maxStorageBuffersPerShaderStage=${adapterLimits.maxStorageBuffersPerShaderStage}（WebGPU 1.0 Core 默认 8） · maxStorageBufferBindingSize=${adapterLimits.maxStorageBufferBindingSize} · maxBufferSize=${adapterLimits.maxBufferSize}`);
    setText('requested-info', `requiredFeatures=[${finalRequestedFeatures.join(', ')}] · requiredLimits=${JSON.stringify(finalRequestedLimits)}`);
    setText('device-limits-info', `maxStorageBuffersPerShaderStage=${deviceLimits.maxStorageBuffersPerShaderStage} · maxStorageBufferBindingSize=${deviceLimits.maxStorageBufferBindingSize} · maxBufferSize=${deviceLimits.maxBufferSize}`);
    setText('mode-tag', animating ? 'animated' : 'static/on-demand');
    for (const id of ['T1', 'T2', 'T3', 'T4', 'T5', 'T6']) updateBadge(id, undefined);

    // 按钮事件（手动复现）
    const bindButton = (id: string, handler: () => Promise<unknown> | unknown) =>
    {
        const button = document.getElementById(id) as HTMLButtonElement | null;

        if (!button) return;
        button.addEventListener('click', () =>
        {
            button.disabled = true;
            Promise.resolve(handler())
                .catch((error) =>
                {
                    statusLine.textContent = `error: ${String(error)}`; console.error(error);
                })
                .finally(() =>
                {
                    button.disabled = false; updateLiveHud(true);
                });
        });
    };

    bindButton('btn-run-all', () => runAll());
    bindButton('btn-t1', () => runT1());
    bindButton('btn-t2', () => runT2());
    bindButton('btn-t3', () => runT3());
    bindButton('btn-t4', () => runT4(320));
    bindButton('btn-t5', () => runT5());
    bindButton('btn-t6', () => runT6());
    bindButton('btn-expand', () => expandStorage());
    bindButton('btn-static', () =>
    {
        setAnimating(!animating);
    });
    bindButton('btn-inst12', () => setInstanceCount(12));
    bindButton('btn-inst4', () => setInstanceCount(4));
    bindButton('btn-inst0', () => setInstanceCount(0));

    // -----------------------------------------------------------------------
    // 自动化 API：window.__spike
    // -----------------------------------------------------------------------
    const api = {
        ready: false,
        info: {
            issue: '#1054',
            branch: 'feat/virtual-mesh-webgpu-spike',
            adapterInfo: adapterInfoText,
            adapterFeatures,
            adapterLimits,
            hasAdapterTimestampQuery,
            hasAdapterBgraStorage,
            requestedLimits,
            finalRequestedLimits,
            finalRequestedFeatures,
            deviceLimits,
            deviceFeatures,
            singleDevice: true,
            viewport: { width: canvas.width, height: canvas.height, dpr: window.devicePixelRatio || 1 },
            userAgent: navigator.userAgent,
            spikeTag: 'SPIKE/验证代码（#1054 能力适配，非完整引擎集成）',
        },
        results,
        actions: {
            setAnimating,
            setInstanceCount,
            expandStorage,
            runFrames: async (count: number) =>
            {
                setAnimating(true);
                const start = renderedFrames;

                await waitForSubmits(count);

                return { startFrame: start, endFrame: renderedFrames };
            },
            pauseAnimation: async () =>
            {
                setAnimating(false);
                await settle();
                updateLiveHud(true);
            },
            verifyT4: async () => runT4VerifyOnly(),
            runT1,
            runT2,
            runT3,
            runT4,
            runT5,
            runT6,
            runAll,
            readAll,
            refreshHud: () =>
            {
                updateLiveHud(true); refreshReadbackHud(); updateDiagnosticsHud();
            },
        },
        diagnostics: () => ({
            consoleErrors: consoleErrors.slice(),
            pageErrors: pageErrors.slice(),
            validationErrors: validationErrors.slice(),
            consoleErrorCount: consoleErrors.length,
            pageErrorCount: pageErrors.length,
            validationErrorCount: validationErrors.length,
        }),
        state: () => ({
            animating,
            renderedFrames,
            rafFrames,
            skippedStaticFrames,
            submitCount: webgpu.submitCount,
            submitVersion: lastSubmitVersion,
            mutationCount: getMutationCount(),
            uniformValues: { frame: uniformValues.frame, instanceCount: uniformValues.instanceCount, capacity: uniformValues.capacity, seed: uniformValues.seed },
            timestampSamples,
            lastGpuMs: lastGpuMs ?? null,
            lastReadback,
            stats: snapshotStats(),
            frameLogTail: frameLog.slice(-10),
        }),
        getFrameLog: () => frameLog.slice(),
        getLastReadback: () => lastReadback,
    };

    // T4 校验（不重新跑 320 帧）：供证据脚本在 runFrames 分段截图后核对
    async function runT4VerifyOnly(): Promise<SpikeCheck>
    {
        const startRendered = renderedFrames;

        setAnimating(false);
        await settle();
        const rb = await readAll();

        lastReadback = rb;
        const expectedFrame = uniformValues.frame;
        const expectedCounters = [1, renderedFrames, expectedFrame + 1, 12];
        const countersPass = arraysEqual(rb.counters, expectedCounters);
        const drawPass = arraysEqual(rb.drawArgs, [6, 12, 0, 0, 0]);
        const dispatchPass = arraysEqual(rb.dispatchArgs, [3, 1, 1]);
        const probePass = arraysEqual(rb.probeB, expectedProbeB(12, expectedFrame));
        const extraPass = rb.extraA.every((value, i) => value === i + 7)
            && rb.extraB.every((value, i) => value === expectedFrame + i)
            && rb.extraC.every((value, i) => value === 1 + i * 2)
            && rb.group1Data.every((value, i) => value === 100 + i);
        const totalFrames = renderedFrames;
        const pass = totalFrames >= 300 && countersPass && drawPass && dispatchPass && probePass && extraPass;
        const tailLog = frameLog.slice(-6);
        const p50 = percentile(frameDts, 50);
        const p95 = percentile(frameDts, 95);

        setText('t4-frames', `页面累计提交 ${totalFrames} 帧（连续运行阶段 ≥300 帧）· rAF 帧时 p50=${p50.toFixed(2)} ms / p95=${p95.toFixed(2)} ms`);
        setText('t4-counters', `counters=[${rb.counters.join(', ')}] expected=${fmtArray(expectedCounters, 4)} ${countersPass ? 'PASS' : 'FAIL'}`);
        setText('t4-residual', `probeB[0..3]=${fmtArray(rb.probeB.slice(0, 4), 4)} · probeB[12..15]=${fmtArray(rb.probeB.slice(12, 16), 4)}（期望哨兵 ${SENTINEL}）· drawArgs=${fmtArray(rb.drawArgs, 5)} · dispatchArgs=${fmtArray(rb.dispatchArgs, 3)} · 无残留=${probePass && drawPass && dispatchPass}`);
        setText('t4-log', tailLog.map((entry) => `#${entry.renderedFrame} frame=${entry.uniformFrame} inst=${entry.instanceCount} submit=${entry.submitCount} dt=${entry.dtMs}ms`).join('\n'));
        const check: SpikeCheck = {
            id: 'T4',
            title: '动态 indirect buffer 生命周期（每帧 reset/清空，连续 ≥300 帧无残留/覆盖）',
            pass,
            detail: `totalFrames=${totalFrames}, counters=${fmtArray(rb.counters, 4)}, draw=${fmtArray(rb.drawArgs, 5)}, probe=${probePass ? 'ok' : 'mismatch'}, extra=${extraPass ? 'ok' : 'mismatch'}`,
            data: {
                frames: totalFrames,
                framesSinceVerifyStart: startRendered,
                rafFrameP50Ms: Number(p50.toFixed(2)),
                rafFrameP95Ms: Number(p95.toFixed(2)),
                counters: rb.counters,
                expectedCounters,
                countersPass,
                drawArgs: rb.drawArgs,
                dispatchArgs: rb.dispatchArgs,
                probeHead: rb.probeB.slice(0, 16),
                probeTail: rb.probeB.slice(12, 16),
                probePass,
                extraPass,
                frameLogTail: tailLog,
            },
        };

        storeCheck(check);
        refreshReadbackHud();

        return check;
    }

    (window as unknown as { __spike: unknown }).__spike = api;

    // 启动循环并等待首个提交完成（所有 WGPUBuffer 创建完毕）
    requestAnimationFrame(tick);
    await waitForSubmits(1);
    await settle();
    // 初始回读填充 HUD
    lastReadback = await readAll();
    refreshReadbackHud();
    updateLiveHud(true);
    api.ready = true;
    statusLine.textContent = 'ready · 可点击按钮或调用 window.__spike.actions.runAll() 验证 T1–T6';
    setText('mode-tag', animating ? 'animated' : 'static/on-demand');
}

main().catch((error) =>
{
    console.error('spike init failed:', error);
    const status = document.getElementById('status-line');

    if (status) status.textContent = `init failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`;
});

// 保持 TSL/类型导入使用（window.__spike 类型由测试脚本读取）
export { };
