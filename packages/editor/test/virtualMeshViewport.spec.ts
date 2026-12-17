/**
 * 编辑器主视口虚拟几何集成（#1062 Phase B）单元测试（mock runtime / 轻量 pass 贡献者）。
 *
 * 覆盖：pass 收集与主视口叠加提交、等价相机变换、多组件实例、增删/启用禁用/参数实时与重建、
 * 回退抑制与真实包围盒、资产引用解析失败/运行时失败回退、无 WebGPU 回退、等待与释放生命周期。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    box3GetCenter,
    logicOrThrow,
    mat4Append,
    mat4Invert,
    reactive,
    registerViewPassContributor,
    type Object3D,
    type PerspectiveCamera,
    type Scene,
} from 'feng3d';
import {
    createVirtualMeshAsset,
    createVirtualMeshRenderer,
    type VirtualMeshRenderer,
} from '@feng3d/virtual-mesh';
import {
    createVirtualMeshViewportController,
    type VirtualMeshViewportController,
} from '../src/feng3d/virtualMeshViewport';
import type { View } from 'feng3d';

const hoisted = vi.hoisted(() =>
{
    const state: {
        runtimeCalls: any[];
        runtimeFactory: null | ((options: any) => Promise<any>);
        viewPasses: WeakMap<object, unknown[]>;
        runtimes: any[];
    } = {
        runtimeCalls: [],
        runtimeFactory: null,
        viewPasses: new WeakMap(),
        runtimes: [],
    };

    return state;
});

vi.mock('@feng3d/virtual-mesh', async (importOriginal) =>
{
    const actual = await importOriginal<Record<string, unknown>>();

    return {
        ...actual,
        createVirtualMeshRuntime: async (options: any) =>
        {
            hoisted.runtimeCalls.push(options);
            if (hoisted.runtimeFactory) return hoisted.runtimeFactory(options);
            const runtime: any = {
                disposed: 0,
                frames: 0,
                streaming: options.streaming ? {} : null,
                loadStats: {
                    assetUrl: options.data.assetUrl,
                    assetBytes: 4096,
                    sourceTriangles: 1234,
                    totalClusters: 56,
                    totalPages: 7,
                    totalGroups: 8,
                    maxLodLevel: 3,
                    aabbMin: [-2, -2, -2],
                    aabbMax: [2, 2, 2],
                },
                getMemoryStats: () => ({ deviceTotalMemory: 123456 }),
                getStreamingStats: () => ({ active: Boolean(options.streaming), assetKind: options.streaming ? 'vgc-streaming' : 'static-vgm', rangeRequestsTotal: 3, fallback: { reason: '' } }),
                getRenderedFrames: () => ++runtime.frames,
                dispose() { runtime.disposed++; },
            };

            hoisted.runtimes.push(runtime);
            hoisted.viewPasses.set(options.view, [runtime]);

            return runtime;
        },
    };
});

function registerTestPassContributors(): void
{
    registerViewPassContributor({
        name: 'VirtualMeshCull',
        stage: 'beforeMain',
        build(view: View)
        {
            if (!hoisted.viewPasses.has(view)) return [];

            return [{ __type__: 'TestCullPass' } as never];
        },
    });
    registerViewPassContributor({
        name: 'VirtualMeshShade',
        stage: 'afterMain',
        build(view: View)
        {
            if (!hoisted.viewPasses.has(view)) return [];

            return [{ __type__: 'TestShadePass' } as never];
        },
    });
}

function createFakeCanvas(): HTMLCanvasElement
{
    return { width: 320, height: 180, clientWidth: 320, clientHeight: 180 } as unknown as HTMLCanvasElement;
}

function createEnv(assetUrl = 'virtual-mesh/cube.vgm')
{
    const cameraData: PerspectiveCamera = { __type__: 'PerspectiveCamera', fov: 60, aspect: 1, near: 0.1, far: 1000 };
    const cameraObject: Object3D = {
        __type__: 'Object3D',
        name: 'Camera',
        position: { x: 0, y: 0, z: 10 },
        components: [cameraData],
    };
    const component = createVirtualMeshRenderer({
        asset: createVirtualMeshAsset({ assetUrl }),
        modelScale: 1,
    });
    const vmObject: Object3D = {
        __type__: 'Object3D',
        name: 'VMA',
        position: { x: 1, y: 2, z: 3 },
        rotation: { x: 0.2, y: 0.4, z: 0.1 },
        components: [component],
    };
    const root: Object3D = {
        __type__: 'Object3D',
        name: 'SceneRoot',
        components: [{
            __type__: 'Scene',
            background: { __type__: 'Color4', r: 0.1, g: 0.1, b: 0.1, a: 1 },
            ambientColor: { __type__: 'Color4', r: 0.4, g: 0.4, b: 0.4, a: 1 },
        }],
        children: [cameraObject, vmObject],
    };

    logicOrThrow(root);
    const scene = logicOrThrow(root).getComponent<Scene>('Scene');

    return { root, scene, cameraData, cameraObject, component, vmObject };
}

function createFakeWebGPU(deviceLost = false): any
{
    return { device: {}, deviceLost };
}

async function flushLoad(controller: VirtualMeshViewportController, component: VirtualMeshRenderer): Promise<boolean>
{
    return controller.waitForComponent(component, 2000);
}

const spies: Array<{ mockRestore: () => void }> = [];

beforeEach(() =>
{
    registerTestPassContributors();
    hoisted.runtimeCalls.length = 0;
    hoisted.runtimeFactory = null;
    hoisted.runtimes.length = 0;
});

afterEach(() =>
{
    while (spies.length > 0) spies.pop()!.mockRestore();
    vi.restoreAllMocks();
});

describe('主视口虚拟几何控制器（#1062 Phase B）', () =>
{
    it('加载资产、收集 cull/shade pass、叠加 overlay 标志并清除回退网格', async () =>
    {
        const env = createEnv();
        const webgpu = createFakeWebGPU();
        const controller = createVirtualMeshViewportController({
            canvas: createFakeCanvas(),
            getMainCamera: () => env.cameraData,
            getScene: () => env.scene,
            resolveAssetUrl: (url) => `resolved/${url}`,
        });

        const firstPasses = controller.collectPassEncoders(webgpu);

        expect(firstPasses).toEqual([]);
        // 资产引用解析是异步的：等待微任务后运行时才开始创建
        await Promise.resolve();
        await Promise.resolve();
        expect(hoisted.runtimeCalls.length).toBe(1);
        const call = hoisted.runtimeCalls[0];

        expect(call.webgpu).toBe(webgpu);
        expect(call.overlay).toBe(true);
        expect(call.buildBaseline).toBe(false);
        expect(call.data.assetUrl).toBe('resolved/virtual-mesh/cube.vgm');
        expect(call.data.debugMode).toBe('shaded');

        expect(await flushLoad(controller, env.component)).toBe(true);
        const passes = controller.collectPassEncoders(webgpu);

        expect(passes.map((p) => (p as { __type__?: string }).__type__)).toEqual(['TestCullPass', 'TestShadePass']);

        const snapshot = controller.getSnapshot();

        expect(snapshot.webgpuAvailable).toBe(true);
        expect(snapshot.active).toBe(true);
        expect(snapshot.passCount).toBe(2);
        expect(snapshot.entries.length).toBe(1);
        expect(snapshot.entries[0]).toMatchObject({
            entityName: 'VMA',
            status: 'active',
            assetUrl: 'virtual-mesh/cube.vgm',
            resolvedAssetUrl: 'resolved/virtual-mesh/cube.vgm',
            streaming: false,
        });
        expect(snapshot.entries[0].loadStats?.totalClusters).toBe(56);
        expect(snapshot.entries[0].memoryStats?.deviceTotalMemory).toBe(123456);

        // 回退网格被抑制；真实 AABB 注入组件 bounds
        expect(logicOrThrow(env.component).isVisibleAndEnabled.value).toBe(false);
        const localBounds = logicOrThrow(env.component).selfLocalBounds.value;

        expect(localBounds.min).toMatchObject({ x: -2, y: -2, z: -2 });
        expect(localBounds.max).toMatchObject({ x: 2, y: 2, z: 2 });
        const worldBounds = logicOrThrow(env.component).selfWorldBounds.value;
        const center = box3GetCenter(worldBounds);

        expect(center.x).toBeCloseTo(1, 5);
        expect(center.y).toBeCloseTo(2, 5);
        expect(center.z).toBeCloseTo(3, 5);

        controller.dispose();
        expect(hoisted.runtimes[0].disposed).toBe(1);
        expect(logicOrThrow(env.component).isVisibleAndEnabled.value).toBe(true);
    });

    it('等价相机变换：W\' = M_component^-1 * W_camera，并随组件/主相机移动更新', async () =>
    {
        const env = createEnv();
        const webgpu = createFakeWebGPU();
        const controller = createVirtualMeshViewportController({
            canvas: createFakeCanvas(),
            getMainCamera: () => env.cameraData,
            getScene: () => env.scene,
        });

        controller.collectPassEncoders(webgpu);
        expect(await flushLoad(controller, env.component)).toBe(true);
        controller.collectPassEncoders(webgpu);

        const helperView = hoisted.runtimeCalls[0].view as View;
        const helperCameraObject = (helperView.root.children ?? [])[0] as Object3D;
        const helperCameraEntity = logicOrThrow(helperCameraObject);
        const componentWorld = logicOrThrow(env.vmObject).local2world;
        const mainWorld = logicOrThrow(env.cameraObject).local2world;
        // 期望 derived = inv(M) * C
        const expected = mat4AppendLocal(mainWorld, mat4InvertLocal(componentWorld));
        const actual = helperCameraEntity.local2world;

        for (let i = 0; i < 16; i++) expect(actual.elements[i]).toBeCloseTo(expected.elements[i], 4);

        // 移动组件 + 旋转主相机：下一帧等价相机随之更新
        reactive(env.vmObject).position = { x: 4, y: 0, z: 0 };
        reactive(env.cameraObject).rotation = { x: 0.1, y: 0.5, z: 0 };
        controller.collectPassEncoders(webgpu);
        const expected2 = mat4AppendLocal(
            { elements: logicOrThrow(env.cameraObject).local2world.elements } as never,
            mat4InvertLocal({ elements: logicOrThrow(env.vmObject).local2world.elements } as never),
        );
        const actual2 = logicOrThrow(helperCameraObject).local2world;

        for (let i = 0; i < 16; i++) expect(actual2.elements[i]).toBeCloseTo(expected2.elements[i], 4);

        // 投影参数跟随主相机
        reactive(env.cameraData).fov = 75;
        controller.collectPassEncoders(webgpu);
        expect((helperCameraObject.components?.[0] as PerspectiveCamera).fov).toBe(75);

        controller.dispose();
    });

    it('多组件实例：各自加载运行时、各自收集 pass、移除/禁用时释放并恢复回退', async () =>
    {
        const env = createEnv();
        const component2 = createVirtualMeshRenderer({ asset: createVirtualMeshAsset({ assetUrl: 'virtual-mesh/second.vgc' }) });
        const object2: Object3D = {
            __type__: 'Object3D',
            name: 'VMB',
            position: { x: -3, y: 0, z: 0 },
            components: [component2],
        };

        reactive(env.root).children.push(object2);
        logicOrThrow(object2);
        const webgpu = createFakeWebGPU();
        const controller = createVirtualMeshViewportController({
            canvas: createFakeCanvas(),
            getMainCamera: () => env.cameraData,
            getScene: () => env.scene,
        });

        controller.collectPassEncoders(webgpu);
        expect(await flushLoad(controller, env.component)).toBe(true);
        expect(await flushLoad(controller, component2)).toBe(true);
        const passes = controller.collectPassEncoders(webgpu);

        expect(hoisted.runtimeCalls.length).toBe(2);
        expect(passes.length).toBe(4);
        expect(controller.getSnapshot().entries.length).toBe(2);
        expect(controller.getSnapshot().entries.map((e) => e.entityName)).toEqual(['VMA', 'VMB']);

        // 禁用第二个组件 → 释放它并恢复回退，另一个保持 active
        reactive(component2).enabled = false;
        const afterDisable = controller.collectPassEncoders(webgpu);

        expect(afterDisable.length).toBe(2);
        expect(hoisted.runtimes[1].disposed).toBe(1);
        expect(logicOrThrow(component2).isVisibleAndEnabled.value).toBe(true);
        const entries = controller.getSnapshot().entries;

        expect(entries.find((e) => e.entityName === 'VMB')?.status).toBe('fallback');

        // 移除第二个对象 → 条目被删除
        const children = reactive(env.root).children as Object3D[];
        const index = children.indexOf(object2);

        if (index >= 0) children.splice(index, 1);
        controller.collectPassEncoders(webgpu);
        expect(controller.getSnapshot().entries.length).toBe(1);

        // 禁用第一个组件 → 释放
        reactive(env.component).enabled = false;
        controller.collectPassEncoders(webgpu);
        expect(hoisted.runtimes[0].disposed).toBe(1);
        expect(controller.getSnapshot().entries[0].status).toBe('fallback');
        expect(controller.getSnapshot().active).toBe(false);

        controller.dispose();
    });

    it('实时参数写入场景数据并递增 revision；streaming/预算变化触发重建并透传选项', async () =>
    {
        const env = createEnv();
        const webgpu = createFakeWebGPU();
        const controller = createVirtualMeshViewportController({
            canvas: createFakeCanvas(),
            getMainCamera: () => env.cameraData,
            getScene: () => env.scene,
        });

        controller.collectPassEncoders(webgpu);
        expect(await flushLoad(controller, env.component)).toBe(true);
        controller.collectPassEncoders(webgpu);
        const sceneData = hoisted.runtimeCalls[0].data;

        reactive(env.component).debugMode = 'lod';
        reactive(env.component).errorThresholdPx = 2.5;
        reactive(env.component).occlusionCulling = false;
        reactive(env.component).visibilityBuffer = true;
        reactive(env.component).modelScale = 2;
        controller.collectPassEncoders(webgpu);

        expect(hoisted.runtimeCalls.length).toBe(1);
        expect(sceneData.debugMode).toBe('lod');
        expect(sceneData.errorThresholdPx).toBe(2.5);
        expect(sceneData.occlusionCulling).toBe(false);
        expect(sceneData.visibilityBuffer).toBe(true);
        expect(sceneData.modelScale).toBe(2);
        expect(sceneData.revision).toBeGreaterThan(0);
        expect(controller.getSnapshot().entries[0]).toMatchObject({
            debugMode: 'lod',
            occlusionCulling: false,
            visibilityBuffer: true,
            modelScale: 2,
        });
        // 模型缩放同步到资产包围盒
        const bounds = logicOrThrow(env.component).selfLocalBounds.value;

        expect(bounds.min).toMatchObject({ x: -4, y: -4, z: -4 });
        expect(bounds.max).toMatchObject({ x: 4, y: 4, z: 4 });

        // 流式开关变化 → 重建（旧运行时释放，新运行时带 streaming 选项）
        reactive(env.component).streaming = true;
        reactive(env.component).memoryBudgetMB = 16;
        reactive(env.component).workerCount = 2;
        reactive(env.component).feedbackMode = 'cpu';
        controller.collectPassEncoders(webgpu);
        expect(await flushLoad(controller, env.component)).toBe(true);
        controller.collectPassEncoders(webgpu);
        expect(hoisted.runtimeCalls.length).toBe(2);
        expect(hoisted.runtimes[0].disposed).toBe(1);
        expect(hoisted.runtimeCalls[1].streaming).toEqual({
            memoryBudgetMB: 16,
            workerCount: 2,
            feedbackMode: 'cpu',
        });

        controller.dispose();
    });

    it('无 WebGPU / 运行时失败 / 引用解析失败：释放并回退现有网格，不自动重试', async () =>
    {
        const env = createEnv();
        const webgpu = createFakeWebGPU();
        let resolveCalls = 0;
        let rejectResolve = false;
        const controller = createVirtualMeshViewportController({
            canvas: createFakeCanvas(),
            getMainCamera: () => env.cameraData,
            getScene: () => env.scene,
            resolveAssetUrl: async (url) =>
            {
                resolveCalls++;
                if (rejectResolve) throw new Error('解析失败');

                return url;
            },
            onError: () => undefined,
        });

        // 1) 无设备：回退状态、不创建运行时
        expect(controller.collectPassEncoders(null)).toEqual([]);
        expect(controller.getSnapshot().webgpuAvailable).toBe(false);
        expect(hoisted.runtimeCalls.length).toBe(0);

        // 2) 运行时失败：错误状态 + 回退网格可见 + 同键不重试
        hoisted.runtimeFactory = async () => { throw new Error('decode failed'); };
        controller.collectPassEncoders(webgpu);
        expect(await flushLoad(controller, env.component)).toBe(false);
        controller.collectPassEncoders(webgpu);
        reactorFlush();
        expect(hoisted.runtimeCalls.length).toBe(1);
        const snap = controller.getSnapshot();

        expect(snap.entries[0].status).toBe('error');
        expect(snap.entries[0].error).toContain('decode failed');
        expect(snap.lastError).toContain('decode failed');
        expect(logicOrThrow(env.component).isVisibleAndEnabled.value).toBe(true);
        expect(snap.passCount).toBe(0);

        // 3) 引用解析失败 → 错误状态，改变资产地址后重新解析
        const env2 = createEnv();
        rejectResolve = true;
        const controller2 = createVirtualMeshViewportController({
            canvas: createFakeCanvas(),
            getMainCamera: () => env2.cameraData,
            getScene: () => env2.scene,
            resolveAssetUrl: async (url) =>
            {
                resolveCalls++;
                if (rejectResolve) throw new Error('解析失败');

                return `ok/${url}`;
            },
            onError: () => undefined,
        });

        controller2.collectPassEncoders(webgpu);
        await Promise.resolve();
        await Promise.resolve();
        controller2.collectPassEncoders(webgpu);
        expect(controller2.getSnapshot().entries[0].status).toBe('error');
        expect(controller2.getSnapshot().entries[0].error).toContain('解析失败');

        rejectResolve = false;
        hoisted.runtimeFactory = null;
        reactive(env2.component).asset.assetUrl;
        // 资产引用变化会触发重新解析（替换 asset 对象）
        reactive(env2.component).asset = createVirtualMeshAsset({ assetUrl: 'virtual-mesh/other.vgm' });
        controller2.collectPassEncoders(webgpu);
        expect(await flushLoad(controller2, env2.component)).toBe(true);
        expect(controller2.getSnapshot().entries[0].resolvedAssetUrl).toBe('ok/virtual-mesh/other.vgm');

        controller.dispose();
        controller2.dispose();
    });

    it('设备丢失后释放运行时空闲资源；dispose 幂等；空场景/无相机安全', async () =>
    {
        const env = createEnv();
        const webgpu = createFakeWebGPU();
        const controller = createVirtualMeshViewportController({
            canvas: createFakeCanvas(),
            getMainCamera: () => env.cameraData,
            getScene: () => env.scene,
        });

        controller.collectPassEncoders(webgpu);
        expect(await flushLoad(controller, env.component)).toBe(true);
        controller.collectPassEncoders(webgpu);
        expect(hoisted.runtimes[0].disposed).toBe(0);

        // 设备丢失 → 释放运行时并恢复回退
        webgpu.deviceLost = true;
        expect(controller.collectPassEncoders(webgpu)).toEqual([]);
        expect(hoisted.runtimes[0].disposed).toBe(1);
        expect(logicOrThrow(env.component).isVisibleAndEnabled.value).toBe(true);
        expect(controller.getSnapshot().entries[0].status).toBe('fallback');

        controller.dispose();
        controller.dispose();
        expect(controller.collectPassEncoders(webgpu)).toEqual([]);
        expect(logicOrThrow(env.component).isVisibleAndEnabled.value).toBe(true);

        // 无场景 / 无相机：不抛异常
        const emptyController = createVirtualMeshViewportController({
            canvas: createFakeCanvas(),
            getMainCamera: () => null,
            getScene: () => null,
        });

        expect(emptyController.collectPassEncoders(webgpu)).toEqual([]);
        expect(emptyController.getSnapshot()).toMatchObject({ active: false, entries: [], passCount: 0 });
        expect(await emptyController.waitForComponent(env.component, 10)).toBe(false);
        emptyController.dispose();
    });
});

/** 测试内矩阵运算（与控制器同口径：mat4Append(a, lhs) = lhs × a） */
function mat4InvertLocal(source: { elements: readonly number[] }): { elements: number[] }
{
    return mat4Invert(source as never);
}

function mat4AppendLocal(a: { elements: readonly number[] }, lhs: { elements: readonly number[] }): { elements: number[] }
{
    return mat4Append(a as never, lhs as never);
}

/** 让已排队的微任务执行（部分场景不依赖真实定时器） */
function reactorFlush(): void
{
    // 空操作占位：异步链由上一行 await 驱动
}
