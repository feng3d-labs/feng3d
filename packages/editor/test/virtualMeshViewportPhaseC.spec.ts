/**
 * #1062 Phase C：主视口虚拟几何统一深度/光照/阴影、共享资产缓存、异步 GPU 统计、assetId 引用。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    logicOrThrow,
    mat4TransformVector3,
    reactive,
    registerViewPassContributor,
    type Object3D,
    type PerspectiveCamera,
    type Scene,
    type View,
} from 'feng3d';
import {
    createVirtualMeshAsset,
    createVirtualMeshRenderer,
    isVirtualMeshFallbackSuppressed,
    resetVirtualMeshAssetCache,
    type VirtualMeshRenderer,
} from '@feng3d/virtual-mesh';
import {
    createVirtualMeshViewportController,
    type VirtualMeshViewportController,
} from '../src/feng3d/virtualMeshViewport';
import type { VirtualMeshAssetReferenceResolution } from '../src/assets/virtualMeshProject';

const hoisted = vi.hoisted(() =>
{
    const state: {
        runtimeCalls: any[];
        runtimes: any[];
        viewPasses: WeakMap<object, unknown[]>;
        gpuResolvers: Array<(stats: any) => void>;
        gpuRejecters: Array<(err: Error) => void>;
    } = {
        runtimeCalls: [],
        runtimes: [],
        viewPasses: new WeakMap(),
        gpuResolvers: [],
        gpuRejecters: [],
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
            const sharedReusedAtCreation = options.sharedAssetCache
                ? hoisted.runtimeCalls.filter((c) => c.sharedAssetKey === options.sharedAssetKey).length > 1
                : false;
            const runtime: any = {
                disposed: 0,
                frames: 0,
                lighting: options.lighting ?? null,
                setLightingCalls: [],
                sharedRefs: options.sharedAssetKey ? 1 : 0,
                streaming: options.streaming ? {} : null,
                loadStats: {
                    assetUrl: options.data.assetUrl,
                    assetBytes: 4096,
                    sourceTriangles: 1234,
                    totalClusters: 56,
                    totalPages: 7,
                    aabbMin: [-2, -2, -2],
                    aabbMax: [2, 2, 2],
                },
                getMemoryStats: () => ({ deviceTotalMemory: 123456 }),
                getStreamingStats: () => ({ active: Boolean(options.streaming), fallback: { reason: '' } }),
                getGpuTimeMs: () => 1.5,
                getSharedAssetInfo: () => (options.sharedAssetCache ? {
                    key: options.sharedAssetKey,
                    reused: sharedReusedAtCreation,
                    refCount: hoisted.runtimeCalls.filter((c) => c.sharedAssetKey === options.sharedAssetKey).length,
                    geometryBytes: 2048,
                    loadMs: 0,
                } : null),
                readGpuStats: () => new Promise((resolve, reject) =>
                {
                    hoisted.gpuResolvers.push(resolve);
                    hoisted.gpuRejecters.push(reject);
                }),
                getRenderedFrames: () => ++runtime.frames,
                setLighting(next: any)
                {
                    runtime.setLightingCalls.push(next);
                    runtime.lighting = next;
                },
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
            return hoisted.viewPasses.has(view) ? [{ __type__: 'TestCullPass' } as never] : [];
        },
    });
    registerViewPassContributor({
        name: 'VirtualMeshShade',
        stage: 'afterMain',
        build(view: View)
        {
            return hoisted.viewPasses.has(view) ? [{ __type__: 'TestShadePass' } as never] : [];
        },
    });
}

function createFakeCanvas(): HTMLCanvasElement
{
    return { width: 320, height: 180, clientWidth: 320, clientHeight: 180 } as unknown as HTMLCanvasElement;
}

function createEnv(assetOne = 'virtual-mesh/cube.vgm', assetTwo?: string)
{
    const cameraData: PerspectiveCamera = { __type__: 'PerspectiveCamera', fov: 60, aspect: 1, near: 0.1, far: 1000 };
    const cameraObject: Object3D = {
        __type__: 'Object3D',
        name: 'Camera',
        position: { x: 0, y: 0, z: 10 },
        components: [cameraData],
    };
    const compA = createVirtualMeshRenderer({ asset: createVirtualMeshAsset({ assetUrl: assetOne }), modelScale: 1 });
    const vmObjectA: Object3D = {
        __type__: 'Object3D',
        name: 'VMA',
        position: { x: 1, y: 0, z: 0 },
        rotation: { x: 0, y: 0.4, z: 0 },
        components: [compA],
    };
    const children: Object3D[] = [cameraObject, vmObjectA];
    let compB: VirtualMeshRenderer | null = null;
    let vmObjectB: Object3D | null = null;

    if (assetTwo)
    {
        compB = createVirtualMeshRenderer({ asset: createVirtualMeshAsset({ assetUrl: assetTwo }), modelScale: 1 });
        vmObjectB = {
            __type__: 'Object3D',
            name: 'VMB',
            position: { x: -2, y: 0, z: 0 },
            rotation: { x: 0, y: -0.2, z: 0 },
            components: [compB],
        };
        children.push(vmObjectB);
    }
    const root: Object3D = {
        __type__: 'Object3D',
        name: 'SceneRoot',
        components: [{
            __type__: 'Scene',
            background: { __type__: 'Color4', r: 0.1, g: 0.1, b: 0.1, a: 1 },
            ambientColor: { __type__: 'Color4', r: 0.4, g: 0.45, b: 0.5, a: 1 },
        }],
        children: [
            ...children,
            {
                __type__: 'Object3D',
                name: 'Sun',
                rotation: { x: 0.9, y: -0.4, z: 0.1 },
                components: [{
                    __type__: 'DirectionalLight',
                    color: { r: 1, g: 0.8, b: 0.6 },
                    intensity: 2,
                    shadowType: 1,
                }],
            },
        ],
    };

    logicOrThrow(root);
    const scene = logicOrThrow(root).getComponent<Scene>('Scene')!;

    return { root, scene, cameraData, compA, vmObjectA, compB, vmObjectB };
}

function createFakeWebGPU(): any
{
    return { device: {}, deviceLost: false };
}

const spies: Array<{ mockRestore: () => void }> = [];

beforeEach(() =>
{
    registerTestPassContributors();
    hoisted.runtimeCalls.length = 0;
    hoisted.runtimes.length = 0;
    hoisted.gpuResolvers.length = 0;
    hoisted.gpuRejecters.length = 0;
    resetVirtualMeshAssetCache();
});

afterEach(() =>
{
    while (spies.length > 0) spies.pop()!.mockRestore();
    vi.restoreAllMocks();
});

async function waitBoth(controller: VirtualMeshViewportController, a: VirtualMeshRenderer, b: VirtualMeshRenderer): Promise<void>
{
    expect(await controller.waitForComponent(a, 2000)).toBe(true);
    expect(await controller.waitForComponent(b, 2000)).toBe(true);
}

describe('主视口虚拟几何 Phase C（统一深度/光照/阴影 + 共享缓存 + 异步 GPU 统计）', () =>
{
    it('传递共享场景深度、相机光照/阴影、默认共享 PBR 材质与共享资产缓存键；多组件共享键一致', async () =>
    {
        const env = createEnv('virtual-mesh/cube.vgm', 'virtual-mesh/cube.vgm');
        const webgpu = createFakeWebGPU();
        const overlayView = { texture: { label: 'main-depth' } } as never;
        const controller = createVirtualMeshViewportController({
            canvas: createFakeCanvas(),
            getMainCamera: () => env.cameraData,
            getScene: () => env.scene,
            getOverlayDepth: () => ({ view: overlayView, hasStencil: true }),
        });

        controller.collectPassEncoders(webgpu);
        await waitBoth(controller, env.compA, env.compB!);
        const passes = controller.collectPassEncoders(webgpu);

        expect(passes.length).toBeGreaterThan(0);
        expect(hoisted.runtimeCalls).toHaveLength(2);
        const [callA, callB] = hoisted.runtimeCalls;

        expect(callA.overlay).toBe(true);
        expect(callA.overlayDepth).toEqual({ view: overlayView, hasStencil: true });
        expect(callA.sharedAssetCache).toBe(true);
        expect(callA.sharedAssetKey).toBe('virtual-mesh/cube.vgm');
        expect(callB.sharedAssetKey).toBe('virtual-mesh/cube.vgm');
        expect(callA.pbrMaterial).toBe(callB.pbrMaterial);
        expect(Object.keys(callA.pbrMaterial.textures).length).toBe(4);
        expect(callA.data.shadows).toBe(true);
        expect(callA.data.preserveBackground).toBe(true);
        expect(callA.data.postProcess).toBe(true);
        // 光照方向为组件局部空间（两个组件旋转不同 → 局部光方向不同但长度均为 1）
        const dirA = callA.lighting.lightDirection as [number, number, number];
        const dirB = callB.lighting.lightDirection as [number, number, number];

        expect(Math.hypot(...dirA)).toBeCloseTo(1, 5);
        expect(Math.hypot(...dirB)).toBeCloseTo(1, 5);
        expect(dirA).not.toEqual(dirB);
        expect(callA.lighting.lightColor).toEqual([1, 0.8, 0.6]);
        expect(callA.lighting.lightIntensity).toBe(2);
        expect(callA.lighting.ambientSkyColor).toEqual([0.4, 0.45, 0.5]);

        // 组件世界旋转 × 局部光方向 = 场景世界光方向
        const world = logicOrThrow(env.vmObjectA).local2world;
        const back = mat4TransformVector3(world, { x: dirA[0], y: dirA[1], z: dirA[2] });
        const sceneLight = controller.getSnapshot().sceneLighting!;

        expect(back.x).toBeCloseTo(sceneLight.lightDirectionWorld[0], 4);
        expect(back.y).toBeCloseTo(sceneLight.lightDirectionWorld[1], 4);
        expect(back.z).toBeCloseTo(sceneLight.lightDirectionWorld[2], 4);

        const snap = controller.getSnapshot();

        expect(snap.webgpuAvailable).toBe(true);
        expect(snap.active).toBe(true);
        expect(snap.sharedTextureCount).toBe(4);
        expect(snap.sceneLighting?.shadowsEnabled).toBe(true);
        expect(snap.entries).toHaveLength(2);
        expect(snap.entries[0].overlayDepthShared).toBe(true);
        expect(snap.entries[0].shadows).toBe(true);
        expect(snap.entries[0].sharedAsset).toMatchObject({
            key: 'virtual-mesh/cube.vgm',
            reused: false,
            refCount: 2,
            geometryBytes: 2048,
        });
        expect(snap.entries[1].sharedAsset).toMatchObject({ reused: true, refCount: 2 });
        // 缓存统计字段存在（实际共享缓存由 runtime + 单独单测覆盖）
        expect(snap.sharedAssetCache).toBeTruthy();
        controller.dispose();
    });

    it('组件旋转/场景光照变化触发 setLighting（局部方向/强度同步）', async () => {
        const env = createEnv('virtual-mesh/cube.vgm');
        const webgpu = createFakeWebGPU();
        const controller = createVirtualMeshViewportController({
            canvas: createFakeCanvas(),
            getMainCamera: () => env.cameraData,
            getScene: () => env.scene,
        });

        controller.collectPassEncoders(webgpu);
        expect(await controller.waitForComponent(env.compA, 2000)).toBe(true);
        controller.collectPassEncoders(webgpu);
        const runtime = hoisted.runtimes[0];

        expect(runtime.setLightingCalls).toHaveLength(0);

        // 旋转组件 → 局部光方向变化 → setLighting 调用一次
        const oldRotation = env.vmObjectA.rotation;

        reactive(env.vmObjectA).rotation = { x: 0.3, y: 1.2, z: oldRotation!.z };
        controller.collectPassEncoders(webgpu);
        expect(runtime.setLightingCalls).toHaveLength(1);
        expect(runtime.setLightingCalls[0].lightDirection).not.toEqual(hoisted.runtimeCalls[0].lighting.lightDirection);

        // 同一旋转再次收集不重复 setLighting
        controller.collectPassEncoders(webgpu);
        expect(runtime.setLightingCalls).toHaveLength(1);

        // 场景光照强度变化 → 再次同步
        const sun = env.root.children!.find((c) => c.name === 'Sun')!;
        const lightComp = sun.components![0] as { intensity?: number };

        reactive(lightComp).intensity = 3;
        controller.collectPassEncoders(webgpu);
        expect(runtime.setLightingCalls).toHaveLength(2);
        expect(runtime.setLightingCalls[1].lightIntensity).toBe(3);
        controller.dispose();
    });

    it('异步 GPU 统计回读：先 pending，解析后写入快照与 GPU 帧时；节流期内不重复回读', async () => {
        const env = createEnv('virtual-mesh/cube.vgm');
        const webgpu = createFakeWebGPU();
        const controller = createVirtualMeshViewportController({
            canvas: createFakeCanvas(),
            getMainCamera: () => env.cameraData,
            getScene: () => env.scene,
            gpuStatsIntervalMs: 60000,
        });

        controller.collectPassEncoders(webgpu);
        expect(await controller.waitForComponent(env.compA, 2000)).toBe(true);
        controller.collectPassEncoders(webgpu);
        const pending = controller.getSnapshot();

        expect(hoisted.gpuResolvers.length).toBe(1);
        expect(pending.entries[0].gpuStatsPending).toBe(true);
        expect(pending.entries[0].gpuStats).toBeNull();
        expect(pending.entries[0].gpuStatsAt).toBeNull();
        expect(pending.entries[0].gpuTimeMs).toBe(1.5);
        expect(pending.gpuStatsReadbacks).toBe(0);

        const stats = { selectedClusters: 12, visibleTriangles: 3456, cullRate: 0.5, lodHistogram: [1, 2], bucketCounts: [1, 2, 3, 4] };

        hoisted.gpuResolvers[0](stats);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        const done = controller.getSnapshot();

        expect(done.entries[0].gpuStatsPending).toBe(false);
        expect(done.entries[0].gpuStats).toEqual(stats);
        expect(done.entries[0].gpuStatsAt).not.toBeNull();
        expect(done.gpuStatsReadbacks).toBe(1);

        // 节流期内再次收集不触发新回读
        controller.collectPassEncoders(webgpu);
        expect(hoisted.gpuResolvers.length).toBe(1);
        expect(controller.getSnapshot().gpuStatsReadbacks).toBe(1);
        controller.dispose();
    });

    it('异步 GPU 统计回读失败不崩溃：记录错误、释放 busy 后可再次回读', async () => {
        const env = createEnv('virtual-mesh/cube.vgm');
        const webgpu = createFakeWebGPU();
        const errors: string[] = [];
        const controller = createVirtualMeshViewportController({
            canvas: createFakeCanvas(),
            getMainCamera: () => env.cameraData,
            getScene: () => env.scene,
            gpuStatsIntervalMs: 0,
            onError: (message) => errors.push(message),
        });

        controller.collectPassEncoders(webgpu);
        expect(await controller.waitForComponent(env.compA, 2000)).toBe(true);
        controller.collectPassEncoders(webgpu);
        expect(hoisted.gpuResolvers.length).toBe(1);
        hoisted.gpuRejecters[0](new Error('readback boom'));
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        const failed = controller.getSnapshot();

        expect(failed.entries[0].gpuStats).toBeNull();
        expect(failed.entries[0].gpuStatsPending).toBe(false);
        expect(failed.gpuStatsReadbacks).toBe(0);
        expect(errors.some((m) => m.includes('GPU 统计回读失败'))).toBe(true);

        // 再次收集触发新的回读并成功
        controller.collectPassEncoders(webgpu);
        expect(hoisted.gpuResolvers.length).toBe(2);
        hoisted.gpuResolvers[1]({ selectedClusters: 3 });
        await Promise.resolve();
        await Promise.resolve();
        expect(controller.getSnapshot().entries[0].gpuStats).toEqual({ selectedClusters: 3 });
        expect(controller.getSnapshot().gpuStatsReadbacks).toBe(1);
        controller.dispose();
    });

    it('assetId 间接引用：回退 assetUrl 时记录警告并加载；缺失且无回退 → error + 回退网格；仅 assetId 命中可加载', async () => {
        const env = createEnv();
        const webgpu = createFakeWebGPU();
        const fallbackResolution = async (asset: { assetId?: string; assetUrl?: string }): Promise<VirtualMeshAssetReferenceResolution> => ({
            runtimeUrl: 'virtual-mesh/cube.vgm',
            asset: asset as never,
            resolvedVia: 'url',
            assetId: asset.assetId ?? null,
            warning: `资产编号 ${asset.assetId} 未找到，已回退到资产路径 ${asset.assetUrl}`,
            fallbackToUrl: true,
        });
        const errors: string[] = [];
        const controller = createVirtualMeshViewportController({
            canvas: createFakeCanvas(),
            getMainCamera: () => env.cameraData,
            getScene: () => env.scene,
            resolveAssetReference: fallbackResolution,
            onError: (message) => errors.push(message),
        });
        const comp = env.compA;

        reactive(comp).asset = createVirtualMeshAsset({ assetId: 'gone-id', assetUrl: 'virtual-mesh/cube.vgm' });
        controller.collectPassEncoders(webgpu);
        expect(await controller.waitForComponent(comp, 2000)).toBe(true);
        const snap = controller.getSnapshot();

        expect(snap.entries[0]).toMatchObject({
            assetUrl: 'virtual-mesh/cube.vgm',
            assetId: 'gone-id',
            resolvedAssetUrl: 'virtual-mesh/cube.vgm',
            resolvedVia: 'url',
            status: 'active',
        });
        expect(snap.entries[0].resolutionWarning).toContain('gone-id');
        expect(errors.some((m) => m.includes('未找到'))).toBe(true);

        // 仅 assetId 命中 → 可加载
        const env2 = createEnv('');
        const comp2 = env2.compA;

        reactive(comp2).asset = createVirtualMeshAsset({ assetId: 'hit-id' });
        const controller2 = createVirtualMeshViewportController({
            canvas: createFakeCanvas(),
            getMainCamera: () => env2.cameraData,
            getScene: () => env2.scene,
            resolveAssetReference: async (asset) => ({
                runtimeUrl: 'virtual-mesh/resolved-by-id.vgm',
                asset: asset as never,
                resolvedVia: 'assetId',
                assetId: 'hit-id',
                warning: null,
                fallbackToUrl: false,
            }),
        });

        controller2.collectPassEncoders(webgpu);
        expect(await controller2.waitForComponent(comp2, 2000)).toBe(true);
        expect(controller2.getSnapshot().entries[0]).toMatchObject({
            assetId: 'hit-id',
            resolvedAssetUrl: 'virtual-mesh/resolved-by-id.vgm',
            resolvedVia: 'assetId',
            status: 'active',
        });

        // 缺失且无回退 → error，不创建运行时，回退网格不被抑制
        const env3 = createEnv('');
        const comp3 = env3.compA;

        reactive(comp3).asset = createVirtualMeshAsset({ assetId: 'missing-only' });
        const callsBefore = hoisted.runtimeCalls.length;
        const controller3 = createVirtualMeshViewportController({
            canvas: createFakeCanvas(),
            getMainCamera: () => env3.cameraData,
            getScene: () => env3.scene,
            resolveAssetReference: async (asset) => ({
                runtimeUrl: '',
                asset: asset as never,
                resolvedVia: 'missing',
                assetId: 'missing-only',
                warning: '资产编号 missing-only 未找到且没有可回退的资产路径',
                fallbackToUrl: false,
            }),
            onError: () => undefined,
        });

        controller3.collectPassEncoders(webgpu);
        await Promise.resolve();
        await Promise.resolve();
        controller3.collectPassEncoders(webgpu);
        const snap3 = controller3.getSnapshot();

        expect(snap3.entries[0].status).toBe('error');
        expect(snap3.entries[0].error).toContain('missing-only');
        expect(hoisted.runtimeCalls.length).toBe(callsBefore);
        expect(isVirtualMeshFallbackSuppressed(comp3)).toBe(false);
        controller.dispose();
        controller2.dispose();
        controller3.dispose();
    });
});
