/**
 * #1062 Phase C：统一 WebGPU 初始化与预览设备来源（复用主视图 waitForWebGPU / 自建回退 / 生命周期）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ticker } from 'feng3d';
import { createVirtualMeshPreviewController } from '../src/feng3d/virtualMeshPreview';
import { initEditorWebGPU, isEditorWebGPUAvailable } from '../src/feng3d/editorWebGPU';

const hoisted = vi.hoisted(() =>
{
    const state: {
        activeView: any;
        webgpuInitImpl: null | ((this: any) => Promise<unknown>);
        webgpuInstances: any[];
        runtimeCalls: any[];
        fakeDevice: any;
    } = {
        activeView: null,
        webgpuInitImpl: null,
        webgpuInstances: [],
        runtimeCalls: [],
        fakeDevice: null,
    };

    return state;
});

function createFakeDevice(): any
{
    return {
        addEventListener: () => undefined,
        queue: { onSubmittedWorkDone: async () => undefined },
        limits: {},
        features: new Set<string>(),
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
        submit()
        {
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
                streaming: null,
                getMemoryStats: () => ({ totalBytes: 1 }),
                getStreamingStats: () => ({ active: false, controller: null, fallback: { reason: '' } }),
                dispose() { /* noop */ },
            };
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

describe('编辑器 WebGPU 统一初始化（#1062 Phase C）', () =>
{
    it('无 WebGPU / 模拟无 WebGPU → no-webgpu；初始化失败返回原始消息；成功返回设备', async () =>
    {
        vi.stubGlobal('navigator', undefined);
        expect(isEditorWebGPUAvailable()).toBe(false);
        expect(await initEditorWebGPU()).toMatchObject({ ok: false, reason: 'no-webgpu' });
        vi.stubGlobal('navigator', { gpu: {} });
        expect(isEditorWebGPUAvailable()).toBe(true);
        expect(await initEditorWebGPU({ simulateNoWebGpu: true })).toMatchObject({ ok: false, reason: 'no-webgpu' });
        hoisted.webgpuInitImpl = async () => { throw new Error('adapter failed'); };

        const failed = await initEditorWebGPU();

        expect(failed).toMatchObject({ ok: false, reason: 'init-failed', message: 'adapter failed' });
        hoisted.webgpuInitImpl = null;
        hoisted.webgpuInstances.length = 0;
        const ok = await initEditorWebGPU({ canvasId: createCanvas() });

        expect(ok.ok).toBe(true);
        expect(ok.webgpu?.device).toBeTruthy();
        expect(hoisted.webgpuInstances.length).toBe(1);
    });

    it('自建设备返回不可用（deviceLost/无 device）时销毁并判失败', async () =>
    {
        hoisted.webgpuInitImpl = async function init(this: any)
        {
            this.device = null;
            this.deviceLost = true;

            return this;
        };
        const result = await initEditorWebGPU();

        expect(result).toMatchObject({ ok: false, reason: 'init-failed' });
        expect(hoisted.webgpuInstances[0].destroyed).toBe(true);
    });
});

describe('预览设备统一（#1062 Phase C）', () =>
{
    it('等待主视图 waitForWebGPU 复用共享设备（deviceSource=editor）；dispose 不销毁共享设备', async () =>
    {
        const shared = { device: hoisted.fakeDevice, deviceLost: false, submitCount: 0, destroyed: false };
        let waited = 0;

        hoisted.activeView = {
            get webgpu() { return null; },
            async waitForWebGPU()
            {
                waited++;

                return shared;
            },
        };
        const controller = createVirtualMeshPreviewController({ canvas: createCanvas() });

        expect(await controller.loadAsset('virtual-mesh/a.vgm')).toBe(true);
        expect(waited).toBeGreaterThanOrEqual(1);
        expect(controller.getWebGPU()).toBe(shared);
        expect(controller.getSnapshot().deviceSource).toBe('editor');
        expect(hoisted.webgpuInstances.length).toBe(0);
        controller.dispose();
        expect(shared.destroyed).toBe(false);
        expect(controller.getSnapshot().deviceSource).toBe('none');
        expect(hoisted.runtimeCalls[0].webgpu).toBe(shared);
    });

    it('主视图无设备/等待失败 → 自建设备（deviceSource=own）并在 dispose 时销毁；重复 dispose 幂等', async () =>
    {
        hoisted.activeView = {
            webgpu: null,
            async waitForWebGPU() { return null; },
        };
        const controller = createVirtualMeshPreviewController({ canvas: createCanvas() });

        expect(await controller.loadAsset('virtual-mesh/a.vgm')).toBe(true);
        expect(controller.getSnapshot().deviceSource).toBe('own');
        expect(hoisted.webgpuInstances.length).toBe(1);
        const own = hoisted.webgpuInstances[0];

        controller.dispose();
        expect(own.destroyed).toBe(true);
        controller.dispose();
        expect(controller.getSnapshot().deviceSource).toBe('none');

        // waitForWebGPU 抛错同样回退自建
        hoisted.webgpuInstances.length = 0;
        hoisted.activeView = {
            webgpu: null,
            async waitForWebGPU() { throw new Error('init failed'); },
        };
        const c2 = createVirtualMeshPreviewController({ canvas: createCanvas() });

        expect(await c2.loadAsset('virtual-mesh/b.vgm')).toBe(true);
        expect(c2.getSnapshot().deviceSource).toBe('own');
        expect(hoisted.webgpuInstances.length).toBe(1);
        c2.dispose();
    });
});
