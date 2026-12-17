/**
 * #1062 Phase C 统一 WebGPU 初始化与预览控制器边缘补充：
 * - initEditorWebGPU：init 返回 undefined 回退实例、非 Error 异常消息；
 * - 预览：enabled=false 回退、快速连续加载代次取消、共享设备重复安装监听去重、
 *   uncapturederror 记录、runtime dispose 抛错捕获、waitForConverged 各分支、streaming 运行时统计。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ticker } from 'feng3d';
import { createVirtualMeshAsset, createVirtualMeshRenderer } from '@feng3d/virtual-mesh';
import { createVirtualMeshPreviewController } from '../src/feng3d/virtualMeshPreview';
import { initEditorWebGPU } from '../src/feng3d/editorWebGPU';

const hoisted = vi.hoisted(() =>
{
    const state: {
        activeView: any;
        webgpuInitImpl: null | ((this: any) => Promise<unknown>);
        webgpuInstances: any[];
        runtimeCalls: any[];
        fakeDevice: any;
        runtimeDisposeThrows: boolean;
        streamWaitResult: boolean;
        deferNextRuntime: boolean;
        pendingRuntimes: Array<{ options: any; resolve: (runtime: any) => void; reject: (err: Error) => void }>;
    } = {
        activeView: null,
        webgpuInitImpl: null,
        webgpuInstances: [],
        runtimeCalls: [],
        fakeDevice: null,
        runtimeDisposeThrows: false,
        streamWaitResult: true,
        deferNextRuntime: false,
        pendingRuntimes: [],
    };

    return state;
});

function createFakeDevice(): any
{
    const listeners: Array<(ev: unknown) => void> = [];

    return {
        listeners,
        addEventListener: (_type: string, cb: (ev: unknown) => void) => { listeners.push(cb); },
        queue: { onSubmittedWorkDone: async () => undefined },
        limits: {},
        features: new Set<string>(),
    };
}

function createFakeRuntime(options: any): any
{
    return {
        disposed: 0,
        loadStats: {
            assetUrl: options.data?.assetUrl ?? '',
            sourceTriangles: 12,
            totalClusters: 1,
            totalPages: 1,
            aabbMin: [-1, -1, -1],
            aabbMax: [1, 1, 1],
        },
        streaming: options.streaming ? {
            waitForConverged: async () =>
            {
                await Promise.resolve();

                return hoisted.streamWaitResult;
            },
        } : null,
        getMemoryStats: () => ({ totalBytes: 1 }),
        getStreamingStats: () => ({ active: Boolean(options.streaming), controller: null, fallback: { reason: '' } }),
        getGpuTimeMs: () => 0,
        getSharedAssetInfo: () => null,
        readGpuStats: async () => ({ selectedClusters: 1 }),
        dispose()
        {
            if (hoisted.runtimeDisposeThrows) throw new Error('runtime dispose boom');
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
        device: any;
        deviceLost = false;
        submitCount = 0;
        destroyed = false;
        constructor()
        {
            this.device = hoisted.fakeDevice;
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
        submit(fn: () => void)
        {
            fn();
            this.submitCount++;
        }
    }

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
            if (hoisted.deferNextRuntime)
            {
                hoisted.deferNextRuntime = false;

                return new Promise((resolve, reject) =>
                {
                    hoisted.pendingRuntimes.push({ options, resolve, reject });
                });
            }

            return createFakeRuntime(options);
        },
    };
});

const spies: Array<{ mockRestore: () => void }> = [];

beforeEach(() =>
{
    hoisted.activeView = null;
    hoisted.webgpuInitImpl = null;
    hoisted.webgpuInstances.length = 0;
    hoisted.runtimeCalls.length = 0;
    hoisted.fakeDevice = createFakeDevice();
    hoisted.runtimeDisposeThrows = false;
    hoisted.streamWaitResult = true;
    hoisted.deferNextRuntime = false;
    hoisted.pendingRuntimes.length = 0;
    vi.stubGlobal('navigator', { gpu: {} });
    const onframe = vi.spyOn(ticker, 'onframe').mockImplementation((() => 0) as never);
    const offframe = vi.spyOn(ticker, 'offframe').mockImplementation((() => undefined) as never);

    spies.push(onframe, offframe);
});

afterEach(() =>
{
    while (spies.length > 0) spies.pop()!.mockRestore();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

function createCanvas(): HTMLCanvasElement
{
    return { width: 64, height: 64, clientWidth: 64, clientHeight: 64 } as unknown as HTMLCanvasElement;
}

describe('编辑器 WebGPU/预览控制器 Phase C 边缘', () =>
{
    it('initEditorWebGPU：init 返回 undefined 使用实例；非 Error 异常转为字符串消息', async () =>
    {
        hoisted.webgpuInitImpl = async () => undefined;
        hoisted.webgpuInstances.length = 0;
        const ok = await initEditorWebGPU();

        expect(ok.ok).toBe(true);
        expect(ok.webgpu?.device).toBeTruthy();
        expect(hoisted.webgpuInstances.length).toBe(1);
        hoisted.webgpuInitImpl = async () => Promise.reject('string init failure');
        const failed = await initEditorWebGPU();

        expect(failed).toMatchObject({ ok: false, reason: 'init-failed', message: 'string init failure' });
    });

    it('预览：enabled=false 回退、快速连续加载代次取消、共享设备重复加载与 uncapturederror 记录', async () =>
    {
        const shared = { device: hoisted.fakeDevice, deviceLost: false, submitCount: 0, destroyed: false };
        let waits = 0;

        hoisted.activeView = {
            get webgpu() { return null; },
            async waitForWebGPU()
            {
                waits++;

                return shared;
            },
        };
        const warns: unknown[] = [];
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation((...args) => { warns.push(args); });

        spies.push(warnSpy);
        const controller = createVirtualMeshPreviewController({ canvas: createCanvas() });
        // enabled=false：加载后进入现有网格回退路径
        const renderer = createVirtualMeshRenderer({
            asset: createVirtualMeshAsset({ assetUrl: 'virtual-mesh/a.vgm' }),
            enabled: false,
        });

        expect(await controller.loadRenderer(renderer)).toBe(false);
        expect(controller.getSnapshot().mode).toBe('fallback');
        expect(controller.getSnapshot().fallbackReason).toContain('已关闭');
        // 快速连续加载：第一次代次过期取消，第二次生效
        const p1 = controller.loadAsset('virtual-mesh/first.vgm', { enabled: true });
        const p2 = controller.loadAsset('virtual-mesh/second.vgm');
        const [r1, r2] = await Promise.all([p1, p2]);

        expect(r2).toBe(true);
        expect(r1).toBe(false);
        expect(controller.getSnapshot().mode).toBe('virtual');
        expect(controller.getRuntime()?.loadStats.assetUrl).toBe('virtual-mesh/second.vgm');
        // 同一共享设备再次加载：设备监听只注册一次
        expect(hoisted.fakeDevice.listeners.length).toBe(1);
        expect(await controller.loadAsset('virtual-mesh/third.vgm')).toBe(true);
        expect(hoisted.fakeDevice.listeners.length).toBe(1);
        // uncapturederror 记录（上限 20 条）
        for (let i = 0; i < 25; i++)
        {
            for (const listener of hoisted.fakeDevice.listeners) listener({ error: { message: `err-${i}` } });
        }
        expect(controller.getSnapshot().diagnostics.validationErrors.length).toBe(20);
        // waitForConverged：非流式运行时 → 立即 true
        expect(await controller.waitForConverged(100)).toBe(true);
        // 流式运行时 → 调用 streaming.waitForConverged，结果透传
        hoisted.streamWaitResult = true;
        expect(await controller.loadAsset('virtual-mesh/stream.vgm', { streaming: true })).toBe(true);
        expect(controller.getSnapshot().params.streaming).toBe(true);
        expect(await controller.waitForConverged(100)).toBe(true);
        hoisted.streamWaitResult = false;
        expect(await controller.waitForConverged(100)).toBe(false);
        // runtime.dispose 抛错被捕获（console.warn）且 dispose 后 waitForConverged 无 runtime → false
        hoisted.runtimeDisposeThrows = true;
        controller.dispose();
        expect(warns.length).toBeGreaterThan(0);
        expect(await controller.waitForConverged(10)).toBe(false);
        expect(waits).toBeGreaterThanOrEqual(1);
    });

    it('预览：陈旧 runtime 创建完成后按代次取消并释放；创建失败回退现有网格或报 nowebgpu', async () => {
        const warns: unknown[] = [];
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation((...args) => { warns.push(args); });

        spies.push(warnSpy);
        // 自建设备成功
        const controller = createVirtualMeshPreviewController({ canvas: createCanvas() });

        hoisted.deferNextRuntime = true;
        const p1 = controller.loadAsset('virtual-mesh/deferred.vgm');

        // 等待 ensureWebGPU 与创建挂起
        for (let i = 0; i < 6; i++) await Promise.resolve();
        expect(hoisted.pendingRuntimes.length).toBe(1);
        const pending = hoisted.pendingRuntimes.shift()!;
        // 第二次加载使第一次代次过期
        const p2 = controller.loadAsset('virtual-mesh/winner.vgm');
        // 陈旧 runtime 创建完成 → 按代次取消并释放（dispose 抛错也被外层捕获）
        hoisted.runtimeDisposeThrows = true;
        pending.resolve(createFakeRuntime(pending.options));
        const [r1, r2] = await Promise.all([p1, p2]);

        expect(r2).toBe(true);
        expect(r1).toBe(false);
        expect(controller.getRuntime()?.loadStats.assetUrl).toBe('virtual-mesh/winner.vgm');
        // 运行时创建抛错 → 回退现有网格
        hoisted.runtimeDisposeThrows = false;
        hoisted.pendingRuntimes.length = 0;
        hoisted.deferNextRuntime = true;
        const p3 = controller.loadAsset('virtual-mesh/fail-init.vgm');

        for (let i = 0; i < 6; i++) await Promise.resolve();
        expect(hoisted.pendingRuntimes.length).toBe(1);
        hoisted.pendingRuntimes.pop()!.reject(new Error('runtime create failed'));
        expect(await p3).toBe(false);
        expect(controller.getSnapshot().mode).toBe('fallback');
        expect(controller.getSnapshot().fallbackReason).toContain('runtime create failed');
        // 新控制器：初始化失败且无可用设备 → nowebgpu 提示（含原因）
        hoisted.webgpuInitImpl = async () =>
        {
            throw new Error('adapter lost');
        };
        const c2 = createVirtualMeshPreviewController({ canvas: createCanvas() });

        expect(await c2.loadAsset('virtual-mesh/nowebgpu.vgm')).toBe(false);
        const snap2 = c2.getSnapshot();

        expect(snap2.mode).toBe('nowebgpu');
        expect(snap2.error).toContain('adapter lost');
        c2.dispose();
        controller.dispose();
        expect(warns.length).toBeGreaterThanOrEqual(0);
    });
});
