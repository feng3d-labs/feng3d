/**
 * #1065 Phase B —— 虚拟几何编辑器预览控制器集成边界（#1062 Phase A，mock WebGPU/runtime）：
 * 在 Node 环境用可控替身覆盖 `virtualMeshPreview.ts` 的主路径与错误/回退分支：
 * - 共享编辑器 WebGPU 设备复用 / 自建设备初始化与释放归属；
 * - 运行时加载成功、流式选项透传、失败回退现有网格渲染/无 WebGPU 提示；
 * - 参数实时更新（派生场景 revision）与重载参数（streaming/预算/worker/feedback/enabled）；
 * - 帧循环提交、画布尺寸同步、自动旋转、GPU 统计回读/失败记录/设备错误监听上限；
 * - 流式收敛等待、`waitForConverged`、并发加载代数取消（generation）；
 * - 释放幂等与资源回收。
 *
 * 真实 GPU/WebGPU 渲染路径仍由 `scripts/virtual-mesh-editor-verify.mjs`（headless Chrome）验收。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ticker } from 'feng3d';
import {
    createVirtualMeshAsset,
    createVirtualMeshRenderer,
    type VirtualMeshAsset,
    type VirtualMeshRenderer,
} from '@feng3d/virtual-mesh';
import {
    createVirtualMeshPreviewController,
    type VirtualMeshPreviewSnapshot,
} from '../src/feng3d/virtualMeshPreview';

const hoisted = vi.hoisted(() =>
{
    const state: {
        activeView: { webgpu?: unknown } | null;
        webgpuInitImpl: null | ((this: any) => Promise<unknown>);
        webgpuInstances: any[];
        runtimeImpl: null | ((options: any) => Promise<any>);
        runtimeCalls: any[];
        tickerFrame: null | (() => void);
        offCount: number;
        FakeWebGPUClass: any;
        createFakeRuntime: (options: any, overrides?: Record<string, any>) => any;
    } = {
        activeView: null,
        webgpuInitImpl: null,
        webgpuInstances: [],
        runtimeImpl: null,
        runtimeCalls: [],
        tickerFrame: null,
        offCount: 0,
        FakeWebGPUClass: null,
        createFakeRuntime: () => undefined,
    };

    state.createFakeRuntime = (options: any, overrides: Record<string, any> = {}) =>
    {
        const streamingStats = overrides.streamingStats ?? {
            active: false,
            controller: null,
            fallback: { reason: '' },
        };
        const runtime: Record<string, any> = {
            disposed: 0,
            loadStats: overrides.loadStats ?? {
                assetUrl: options.data?.assetUrl ?? '',
                sourceTriangles: 196608,
                totalClusters: 3520,
                totalPages: 200,
                aabbMin: [-1, -2, -3],
                aabbMax: [3, 4, 5],
            },
            streaming: overrides.streaming ?? null,
            readGpuStats: overrides.readGpuStats ?? (async () => ({ selectedClusters: 10, drawnClusters: 8 })),
            getMemoryStats: overrides.getMemoryStats ?? (() => ({ totalBytes: 1234 })),
            getStreamingStats: overrides.getStreamingStats ?? (() => streamingStats),
            dispose()
            {
                runtime.disposed++;
            },
        };

        if (overrides.streaming !== null && overrides.streaming !== undefined)
        {
            runtime.streaming = overrides.streaming;
        }

        return runtime;
    };

    return state;
});

interface FakeDevice
{
    addEventListener: (type: string, cb: (ev: unknown) => void) => void;
    queue: { onSubmittedWorkDone: () => Promise<void> };
    dispatchError: (message: string) => void;
    listeners: Record<string, Array<(ev: unknown) => void>>;
}

function createFakeDevice(): FakeDevice
{
    const listeners: Record<string, Array<(ev: unknown) => void>> = {};

    return {
        listeners,
        addEventListener: (type, cb) =>
        {
            (listeners[type] ??= []).push(cb);
        },
        queue: { onSubmittedWorkDone: async () => undefined },
        dispatchError: (message: string) =>
        {
            for (const cb of listeners.uncapturederror ?? []) cb({ error: { message } });
        },
    };
}

vi.mock('../src/feng3d/editorViewRegistry', () => ({
    getActiveEditorView: () => hoisted.activeView,
}));

vi.mock('@feng3d/webgpu', async (importOriginal) =>
{
    const actual = await importOriginal<Record<string, unknown>>();

    class FakeWebGPU
    {
        device: FakeDevice | null;
        deviceLost = false;
        submitCount = 0;
        destroyed = false;
        submitImpl: (() => void) | null = null;

        constructor()
        {
            this.device = createFakeDevice();
            hoisted.webgpuInstances.push(this);
        }

        async init()
        {
            if (hoisted.webgpuInitImpl) return hoisted.webgpuInitImpl.call(this);

            return this;
        }

        destroy()
        {
            this.destroyed = true;
            this.device = null;
        }

        submit(_submit: unknown)
        {
            this.submitCount++;
            if (this.submitImpl) this.submitImpl();
        }
    }

    hoisted.FakeWebGPUClass = FakeWebGPU;

    return { ...actual, WebGPU: FakeWebGPU };
});

vi.mock('@feng3d/virtual-mesh', async (importOriginal) =>
{
    const actual = await importOriginal<Record<string, unknown>>();

    return {
        ...actual,
        createVirtualMeshRuntime: async (options: any) =>
        {
            hoisted.runtimeCalls.push(options);
            if (hoisted.runtimeImpl) return hoisted.runtimeImpl(options);

            return hoisted.createFakeRuntime(options);
        },
    };
});

function createFakeRuntime(options: any, overrides: Record<string, any> = {}): any
{
    return hoisted.createFakeRuntime(options, overrides);
}

function makeFakeWebGPU(): any
{
    return new hoisted.FakeWebGPUClass();
}

function createFakeCanvas(width = 320, height = 180, clientWidth = 320, clientHeight = 180): HTMLCanvasElement
{
    return {
        width,
        height,
        clientWidth,
        clientHeight,
    } as unknown as HTMLCanvasElement;
}

const spies: Array<{ mockRestore: () => void }> = [];

beforeEach(() =>
{
    vi.stubGlobal('navigator', { gpu: {} });
    hoisted.activeView = null;
    hoisted.webgpuInitImpl = null;
    hoisted.webgpuInstances.length = 0;
    hoisted.runtimeImpl = null;
    hoisted.runtimeCalls.length = 0;
    hoisted.tickerFrame = null;
    hoisted.offCount = 0;
    const onframe = vi.spyOn(ticker, 'onframe').mockImplementation(((func: () => void) =>
    {
        hoisted.tickerFrame = func;

        return 0;
    }) as never);
    const offframe = vi.spyOn(ticker, 'offframe').mockImplementation((() =>
    {
        hoisted.offCount++;
    }) as never);

    spies.push(onframe, offframe);
});

afterEach(() =>
{
    while (spies.length > 0) spies.pop()!.mockRestore();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

async function flushMicrotasks(): Promise<void>
{
    for (let i = 0; i < 6; i++) await Promise.resolve();
}

describe('编辑器虚拟几何预览控制器集成（#1065 Phase B，mock WebGPU/runtime）', () =>
{
    it('复用编辑器共享设备：加载/实时参数/重载参数/回退/自动旋转/统计回读/释放', async () =>
    {
        const shared = makeFakeWebGPU();
        const device = shared.device!;
        let fakeNow = 1000;
        const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);

        spies.push({ mockRestore: () => nowSpy.mockRestore() });
        hoisted.activeView = { webgpu: shared };
        const snapshots: VirtualMeshPreviewSnapshot[] = [];
        const canvas = createFakeCanvas();
        const controller = createVirtualMeshPreviewController({
            canvas,
            onSnapshot: (s) => snapshots.push(s),
            fallback: { geometry: { __type__: 'CubeGeometry' } },
        });

        // 加载资产（非流式）
        const asset = createVirtualMeshAsset({ assetUrl: 'virtual-mesh/cube.vgc', name: 'Cube', sourceBytes: 1000, totalClusters: 3520 });
        const ready = await controller.loadAsset(asset, { debugMode: 'lod', errorThresholdPx: 1.5 });

        expect(ready).toBe(true);
        expect(hoisted.runtimeCalls.length).toBe(1);
        const call = hoisted.runtimeCalls[0];

        expect(call.webgpu).toBe(shared);
        expect(call.buildBaseline).toBe(false);
        expect(call.streaming).toBeUndefined();
        expect(call.data).toMatchObject({
            assetUrl: 'virtual-mesh/cube.vgc',
            debugMode: 'lod',
            errorThresholdPx: 1.5,
            mode: 'virtual',
        });
        expect(call.view.__type__).toBe('View');
        expect(typeof call.onProgress).toBe('function');
        const snap = controller.getSnapshot();

        expect(snap.mode).toBe('virtual');
        expect(snap.status).toContain('虚拟几何就绪');
        expect(snap.assetName).toBe('Cube');
        expect(snap.loadStats?.totalClusters).toBe(3520);
        expect(snap.memoryStats).toEqual({ totalBytes: 1234 });
        expect(snap.streamingStats).toEqual({ active: false, controller: null, fallback: { reason: '' } });
        // 以资产 AABB 中心与尺度取景
        expect(snap.orbit.target).toEqual([1, 1, 1]);
        expect(snap.orbit.radius).toBeCloseTo(Math.max(2, Math.max(4, 6, 8) * 1.8), 6);
        expect(controller.getRuntime()).toBeTruthy();
        expect(controller.getWebGPU()).toBe(shared);
        // 实时参数：不重载，写入派生场景数据并递增 revision
        const revisionBefore = call.data.revision;
        const runtimeCountBefore = hoisted.runtimeCalls.length;

        await controller.updateParams({
            errorThresholdPx: 2,
            debugMode: 'occlusion',
            visibilityBuffer: true,
            occlusionCulling: false,
            mode: 'static',
            materialCount: 3,
            modelScale: 5,
            frustumCulling: false,
            backfaceCulling: false,
        });

        expect(hoisted.runtimeCalls.length).toBe(runtimeCountBefore);
        expect(call.data).toMatchObject({
            errorThresholdPx: 2,
            debugMode: 'occlusion',
            visibilityBuffer: true,
            occlusionCulling: false,
            mode: 'static',
            materialCount: 3,
            modelScale: 5,
            frustumCulling: false,
            backfaceCulling: false,
        });
        expect(call.data.revision).toBeGreaterThan(revisionBefore);
        // 重载参数：streaming/预算/worker/feedback 触发重建并透传 streaming 选项
        hoisted.runtimeImpl = async (options: any) => createFakeRuntime(options, {
            streaming: { waitForConverged: async () => true, active: true, controller: { converged: false } },
            streamingStats: { active: true, controller: { converged: false }, fallback: { reason: '' } },
        });
        await controller.updateParams({ streaming: true, memoryBudgetMB: 16, workerCount: 2, feedbackMode: 'cpu' });

        expect(hoisted.runtimeCalls.length).toBe(2);
        const streamingCall = hoisted.runtimeCalls[1];

        expect(streamingCall.streaming).toEqual({ memoryBudgetMB: 16, workerCount: 2, feedbackMode: 'cpu' });
        expect(controller.getSnapshot().status).toContain('流式');
        expect(controller.getSnapshot().params.workerCount).toBe(2);
        // waitForConverged（流式 runtime 调用并刷新统计）
        expect(await controller.waitForConverged(123)).toBe(true);
        // 关闭虚拟几何 → 回退现有网格渲染（fallback 视图）
        await controller.setEnabled(false);

        expect(controller.getSnapshot().mode).toBe('fallback');
        expect(controller.getSnapshot().fallbackReason).toContain('enabled=false');
        expect(controller.getSnapshot().params.enabled).toBe(false);
        // 重新启用（非流式）→ 回到虚拟几何
        hoisted.runtimeImpl = null;
        await controller.setEnabled(true);
        expect(controller.getSnapshot().mode).toBe('virtual');
        // 轨道/视角预设/自动旋转/requestRender
        controller.setOrbit({ phi: -10, radius: -5, target: [0, 0, 0] });
        expect(controller.getSnapshot().orbit.phi).toBeCloseTo(0.12, 6);
        expect(controller.getSnapshot().orbit.radius).toBeCloseTo(0.05, 6);
        controller.setViewPreset('near');
        expect(controller.getSnapshot().orbit.radius).toBeGreaterThan(0);
        controller.setViewPreset('mid');
        controller.setViewPreset('far');
        controller.setViewPreset('unknown');
        controller.setAutoRotate(true);
        controller.requestRender();
        // 帧循环：画布尺寸同步 + 提交计数 + 自动旋转 + 统计回读
        const frame = hoisted.tickerFrame!;

        expect(frame).toBeTruthy();
        (canvas as unknown as { clientWidth: number; clientHeight: number }).clientWidth = 640;
        (canvas as unknown as { clientWidth: number; clientHeight: number }).clientHeight = 360;
        const thetaBefore = controller.getSnapshot().orbit.theta;

        fakeNow += 1000;
        frame();
        await flushMicrotasks();
        const afterFrame = controller.getSnapshot();

        expect(afterFrame.frame).toBe(1);
        expect(afterFrame.canvasSize).toEqual([640, 360]);
        expect(afterFrame.renderedFrames).toBe(1);
        expect(afterFrame.submitCount).toBe(1);
        expect(afterFrame.orbit.theta).toBeGreaterThan(thetaBefore);
        expect(afterFrame.gpuStats).toEqual({ selectedClusters: 10, drawnClusters: 8 });
        // 统计回读失败：记录 lastReadbackError，成功后清除
        const currentRuntime = controller.getRuntime()! as any;

        currentRuntime.readGpuStats = async () => { throw new Error('readback boom'); };
        fakeNow += 1000;
        frame();
        await flushMicrotasks();
        expect(controller.getSnapshot().diagnostics.lastReadbackError).toContain('readback boom');
        currentRuntime.readGpuStats = async () => ({ selectedClusters: 3 });
        fakeNow += 1000;
        frame();
        await flushMicrotasks();
        expect(controller.getSnapshot().diagnostics.lastReadbackError).toBeNull();
        // 设备 uncapturederror 监听：记录消息且最多 20 条
        for (let i = 0; i < 25; i++) device.dispatchError(`validation ${i}`);
        expect(controller.getSnapshot().diagnostics.validationErrors.length).toBe(20);
        expect(controller.getSnapshot().diagnostics.validationErrors[0]).toBe('validation 0');
        // 提交抛错：记录 lastReadbackError 不崩溃
        shared.submitImpl = () => { throw new Error('submit boom'); };
        fakeNow += 1000;
        frame();
        expect(controller.getSnapshot().diagnostics.lastReadbackError).toContain('submit boom');
        shared.submitImpl = null;
        // 释放：共享设备不销毁；runtime.dispose；移除帧回调；重复释放安全
        const runtimeBeforeDispose = controller.getRuntime()! as any;

        controller.dispose();
        controller.dispose();
        expect(shared.destroyed).toBe(false);
        expect(runtimeBeforeDispose.disposed).toBeGreaterThanOrEqual(1);
        expect(hoisted.offCount).toBeGreaterThanOrEqual(1);
        expect(controller.getWebGPU()).toBeNull();
        expect(controller.getRuntime()).toBeNull();
        // 释放后帧回调仍计数但不再提交/读取
        const submitsBefore = shared.submitCount;

        frame();
        expect(controller.getSnapshot().frame).toBeGreaterThanOrEqual(1);
        expect(shared.submitCount).toBe(submitsBefore);
        expect(await controller.loadAsset('x.vgm')).toBe(false);
        expect(snapshots.length).toBeGreaterThan(0);
    });

    it('自建设备路径：加载成功后释放只销毁自有设备；初始化失败给出 nowebgpu/回退提示', async () =>
    {
        // 自建 WebGPU 成功
        const controller = createVirtualMeshPreviewController({ canvas: createFakeCanvas(), onSnapshot: () => undefined });
        const ready = await controller.loadAsset('virtual-mesh/any.vgc');

        expect(ready).toBe(true);
        const own = controller.getWebGPU() as any;

        expect(own).toBeInstanceOf(hoisted.FakeWebGPUClass);
        expect(hoisted.webgpuInstances.length).toBe(1);
        expect(hoisted.webgpuInstances[0].destroyed).toBe(false);
        controller.dispose();
        expect(own.destroyed).toBe(true);
        // 初始化抛错且存在 navigator.gpu：进入回退提示（无可用设备 → nowebgpu + 错误原因）
        vi.stubGlobal('navigator', { gpu: {} });
        hoisted.webgpuInitImpl = async () => { throw new Error('adapter failed'); };
        const failed = createVirtualMeshPreviewController({ canvas: createFakeCanvas() });
        const readyFailed = await failed.loadAsset('virtual-mesh/any.vgc');

        expect(readyFailed).toBe(false);
        expect(failed.getSnapshot().mode).toBe('nowebgpu');
        expect(failed.getSnapshot().status).toContain('WebGPU 初始化失败：adapter failed');
        expect(failed.getSnapshot().error).toBe('adapter failed');
        expect(failed.getSnapshot().fallbackReason).toBe('WebGPU 初始化失败');
        expect(failed.getWebGPU()).toBeNull();
        failed.dispose();
    });

    it('运行时初始化失败回退现有网格渲染；空资产在共享设备下回退；loadRenderer 透传组件参数', async () =>
    {
        const shared = makeFakeWebGPU();

        hoisted.activeView = { webgpu: shared };
        hoisted.runtimeImpl = async () => { throw new Error('decode failed'); };
        const controller = createVirtualMeshPreviewController({
            canvas: createFakeCanvas(),
            fallback: { geometry: { __type__: 'PlaneGeometry', width: 2, height: 2 } },
        });
        const renderer: VirtualMeshRenderer = createVirtualMeshRenderer({
            asset: createVirtualMeshAsset({ assetUrl: 'virtual-mesh/bad.vgc', format: 'vgc' }),
            errorThresholdPx: 2,
            modelScale: 10,
            debugMode: 'lod',
            streaming: true,
            memoryBudgetMB: 4,
            workerCount: 0,
            feedbackMode: 'cpu',
            visibilityBuffer: true,
        });
        const ready = await controller.loadRenderer(renderer);

        expect(ready).toBe(false);
        expect(controller.getSnapshot().mode).toBe('fallback');
        expect(controller.getSnapshot().fallbackReason).toContain('虚拟几何初始化失败：decode failed');
        expect(controller.getSnapshot().params).toMatchObject({
            enabled: true,
            errorThresholdPx: 2,
            modelScale: 10,
            debugMode: 'lod',
            streaming: true,
            memoryBudgetMB: 4,
            workerCount: 0,
            feedbackMode: 'cpu',
            visibilityBuffer: true,
        });
        // 回退视图帧循环：无 runtime，提交回退视图（MeshRenderer）
        const frame = hoisted.tickerFrame!;

        frame();
        expect(controller.getSnapshot().renderedFrames).toBe(1);
        // 空资产地址：不初始化设备，直接给出无可用 WebGPU 提示（fallbackReason=资产地址为空）
        const emptyController = createVirtualMeshPreviewController({ canvas: createFakeCanvas() });
        const emptyReady = await emptyController.loadAsset('');

        expect(emptyReady).toBe(false);
        expect(emptyController.getSnapshot().mode).toBe('nowebgpu');
        expect(emptyController.getSnapshot().fallbackReason).toContain('资产地址为空');
        emptyController.dispose();
        controller.dispose();
    });

    it('流式收敛回读更新状态；并发加载代数取消（旧运行时被释放）；无运行时 waitForConverged 分支', async () =>
    {
        const shared = makeFakeWebGPU();
        let resolveFirst: ((runtime: any) => void) | null = null;
        let callIndex = 0;

        hoisted.activeView = { webgpu: shared };
        hoisted.runtimeImpl = async (options: any) =>
        {
            callIndex++;
            if (callIndex === 1)
            {
                return new Promise((resolve) => { resolveFirst = resolve; });
            }

            return createFakeRuntime(options, {
                streaming: { waitForConverged: async () => true, active: true, controller: { converged: true } },
                streamingStats: { active: true, controller: { converged: true }, fallback: { reason: '' } },
            });
        };
        const controller = createVirtualMeshPreviewController({ canvas: createFakeCanvas() });
        const first = controller.loadAsset('virtual-mesh/first.vgc', { streaming: true });

        // 让第一次加载先进入 createVirtualMeshRuntime（挂起），随后发起第二次加载抢占代数
        await flushMicrotasks();
        const second = controller.loadAsset('virtual-mesh/second.vgc', { streaming: true });

        // 第二次加载完成：旧代 runtime 稍后返回应被立即释放
        expect(await second).toBe(true);
        expect(controller.getSnapshot().assetUrl).toBe('virtual-mesh/second.vgc');
        expect(controller.getSnapshot().status).toContain('流式');
        const firstRuntime = createFakeRuntime({ data: { assetUrl: 'first.vgc' } });

        resolveFirst!(firstRuntime);
        await flushMicrotasks();
        expect(await first).toBe(false);
        expect(firstRuntime.disposed).toBe(1);
        // 流式收敛状态：帧回读后状态更新为已收敛
        const frame = hoisted.tickerFrame!;
        const runtime = controller.getRuntime()!;

        expect(runtime.streaming).toBeTruthy();
        expect(await controller.waitForConverged()).toBe(true);
        frame();
        await flushMicrotasks();
        expect(controller.getSnapshot().status).toContain('流式页驻留已收敛');
        // requestAnimationFrame 存在时的收敛刷新路径
        let rafFn: (() => void) | null = null;

        vi.stubGlobal('requestAnimationFrame', (fn: () => void) => { rafFn = fn; return 1; });
        expect(await controller.waitForConverged(50)).toBe(true);
        expect(rafFn).toBeTruthy();
        rafFn!();
        // 非流式 runtime 的 waitForConverged 直接 true；无 runtime 为 false
        controller.dispose();
        const nonStreaming = createVirtualMeshPreviewController({ canvas: createFakeCanvas() });

        await nonStreaming.loadAsset('virtual-mesh/nonstream.vgc');
        expect(await nonStreaming.waitForConverged()).toBe(true);
        nonStreaming.dispose();
        expect(await nonStreaming.waitForConverged()).toBe(false);
        // 无 WebGPU 环境（navigator 未定义）→ nowebgpu，不尝试初始化设备
        vi.stubGlobal('navigator', undefined);
        const noGpu = createVirtualMeshPreviewController({ canvas: createFakeCanvas() });

        await noGpu.loadAsset('virtual-mesh/x.vgc');
        expect(noGpu.getSnapshot().mode).toBe('nowebgpu');
        expect(noGpu.getWebGPU()).toBeNull();
        noGpu.dispose();
        expect(callIndex).toBeGreaterThanOrEqual(2);
    });

    it('自建 WebGPU 初始化返回无设备/deviceLost 时视为不可用；资产为空/共享设备不存在等分支', async () =>
    {
        hoisted.webgpuInitImpl = async function init(this: any)
        {
            this.device = null as never;
            this.deviceLost = true;

            return this;
        };
        const controller = createVirtualMeshPreviewController({ canvas: createFakeCanvas() });
        const ready = await controller.loadAsset('virtual-mesh/a.vgm');

        expect(ready).toBe(false);
        expect(controller.getSnapshot().mode).toBe('nowebgpu');
        expect(hoisted.webgpuInstances[0].destroyed).toBe(true);
        expect(controller.getWebGPU()).toBeNull();
        controller.dispose();
        // 共享设备 deviceLost 时不会被复用 → 走自建（初始化抛错）
        const lost = makeFakeWebGPU();

        lost.device = null as never;
        lost.deviceLost = true;
        hoisted.activeView = { webgpu: lost };
        hoisted.webgpuInitImpl = async () => { throw new Error('init failed again'); };
        const c2 = createVirtualMeshPreviewController({ canvas: createFakeCanvas() });
        const r2 = await c2.loadAsset('virtual-mesh/b.vgm');

        expect(r2).toBe(false);
        expect(c2.getWebGPU()).toBeNull();
        c2.dispose();
        // 资产对象（非字符串）与无 onSnapshot 的控制器安全
        hoisted.activeView = null;
        hoisted.webgpuInitImpl = null;
        const noCb = createVirtualMeshPreviewController({ canvas: createFakeCanvas() });
        const asset = createVirtualMeshAsset({ assetUrl: 'virtual-mesh/c.vgm', name: 'C' });

        expect(await noCb.loadAsset(asset)).toBe(true);
        expect(noCb.getSnapshot().assetName).toBe('C');
        noCb.dispose();
    });
});
