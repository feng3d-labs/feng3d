/**
 * #1062 Phase C 主视口虚拟几何控制器边界补充：
 * - 资产引用解析同步抛错/异步拒绝/空 URL/回退警告/错误同键不重试；
 * - runtime 创建失败、旧 runtime dispose 抛错、过期创建回收、加载中改键取消、重建 streaming 选项；
 * - 场景光照同步 setLighting 抛错与 revision、实时参数全量同步与包围盒缩放、流式选项透传；
 * - 异步 GPU 统计代次过期成功/失败忽略、runtime 查询抛错回退、无设备释放条目、waitForComponent 分支。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    logicOrThrow,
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
        deferCreates: boolean;
        failNextCreate: Error | null;
        pendingCreates: Array<{ options: any; resolve: (runtime: any) => void; reject: (err: Error) => void }>;
    } = {
        runtimeCalls: [],
        runtimes: [],
        viewPasses: new WeakMap(),
        gpuResolvers: [],
        gpuRejecters: [],
        deferCreates: false,
        failNextCreate: null,
        pendingCreates: [],
    };

    return state;
});

function makeRuntime(options: any): any
{
    const runtime: any = {
        disposed: 0,
        disposeThrows: false,
        disposeError: 'dispose boom',
        frames: 0,
        lighting: options.lighting ?? null,
        setLightingCalls: [],
        setLightingThrows: false,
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
            reused: hoisted.runtimeCalls.filter((c) => c.sharedAssetKey === options.sharedAssetKey).length > 1,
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
            if (runtime.setLightingThrows) throw new Error('setLighting boom');
            runtime.lighting = next;
        },
        dispose()
        {
            runtime.disposed++;
            if (runtime.disposeThrows) throw new Error(runtime.disposeError);
        },
    };

    hoisted.runtimes.push(runtime);
    hoisted.viewPasses.set(options.view, [runtime]);

    return runtime;
}

vi.mock('@feng3d/virtual-mesh', async (importOriginal) =>
{
    const actual = await importOriginal<Record<string, unknown>>();

    return {
        ...actual,
        createVirtualMeshRuntime: async (options: any) =>
        {
            hoisted.runtimeCalls.push(options);
            if (hoisted.deferCreates)
            {
                return new Promise((resolve, reject) =>
                {
                    hoisted.pendingCreates.push({ options, resolve, reject });
                });
            }
            if (hoisted.failNextCreate)
            {
                const err = hoisted.failNextCreate;

                hoisted.failNextCreate = null;
                throw err;
            }

            return makeRuntime(options);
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

function createFakeWebGPU(): any
{
    return { device: {}, deviceLost: false };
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
    const comp = createVirtualMeshRenderer({ asset: createVirtualMeshAsset({ assetUrl }), modelScale: 1 });
    const vmObject: Object3D = {
        __type__: 'Object3D',
        name: 'VMA',
        position: { x: 1, y: 0, z: 0 },
        rotation: { x: 0, y: 0.4, z: 0 },
        components: [comp],
    };
    const root: Object3D = {
        __type__: 'Object3D',
        name: 'SceneRoot',
        components: [{
            __type__: 'Scene',
            background: { __type__: 'Color4', r: 0.1, g: 0.1, b: 0.1, a: 1 },
            ambientColor: { __type__: 'Color4', r: 0.4, g: 0.45, b: 0.5, a: 1 },
        }],
        children: [
            cameraObject,
            vmObject,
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

    return { root, scene, cameraData, comp, vmObject };
}

async function flush(times = 4): Promise<void>
{
    for (let i = 0; i < times; i++) await Promise.resolve();
}

beforeEach(() =>
{
    registerTestPassContributors();
    hoisted.runtimeCalls.length = 0;
    hoisted.runtimes.length = 0;
    hoisted.gpuResolvers.length = 0;
    hoisted.gpuRejecters.length = 0;
    hoisted.deferCreates = false;
    hoisted.failNextCreate = null;
    hoisted.pendingCreates.length = 0;
    resetVirtualMeshAssetCache();
});

afterEach(() =>
{
    vi.restoreAllMocks();
});

describe('虚拟几何主视口控制器 Phase C 边缘分支', () =>
{
    it('资产引用解析：同步抛错/空 URL 无警告/异步拒绝/警告回退与同键不重试', async () =>
    {
        const env = createEnv('virtual-mesh/cube.vgm');
        const webgpu = createFakeWebGPU();
        const errors: string[] = [];
        let mode = 'throw-sync';
        let calls = 0;
        const resolver = async (asset: any): Promise<VirtualMeshAssetReferenceResolution> =>
        {
            calls++;
            if (mode === 'throw-sync')
            {
                // 由外层 resolveAssetReference 同步抛出（见下方包装）
            }
            if (mode === 'reject') throw new Error('async resolve boom');
            if (mode === 'empty') return {
                runtimeUrl: '',
                asset,
                resolvedVia: 'missing',
                assetId: 'missing-id',
                warning: null,
                fallbackToUrl: false,
            };

            return {
                runtimeUrl: 'virtual-mesh/resolved.vgm',
                asset,
                resolvedVia: 'path',
                assetId: null,
                warning: 'warning from resolver',
                fallbackToUrl: false,
            };
        };
        const controller = createVirtualMeshViewportController({
            canvas: createFakeCanvas(),
            getMainCamera: () => env.cameraData,
            getScene: () => env.scene,
            onError: (message) => errors.push(message),
            resolveAssetReference: (asset) =>
            {
                if (mode === 'throw-sync') throw new Error('sync resolve boom');

                return resolver(asset);
            },
        });

        // 同步抛错 → onRejected(catch) 记录 error 状态
        controller.collectPassEncoders(webgpu);
        await flush();
        expect(controller.getSnapshot().entries[0].status).toBe('error');
        expect(controller.getSnapshot().entries[0].error).toBe('sync resolve boom');
        expect(errors.some((m) => m.includes('资产引用解析失败'))).toBe(true);
        // 同一重建键失败后不自动重试
        const beforeCalls = calls;

        controller.collectPassEncoders(webgpu);
        await flush();
        expect(calls).toBe(beforeCalls);
        // 更换资产 URL → 重新解析（异步拒绝）
        mode = 'reject';
        reactive(env.comp).asset = createVirtualMeshAsset({ assetUrl: 'virtual-mesh/cube2.vgm' });
        controller.collectPassEncoders(webgpu);
        await flush();
        expect(controller.getSnapshot().entries[0].status).toBe('error');
        expect(controller.getSnapshot().entries[0].error).toBe('async resolve boom');
        // 空 URL 且无 warning → 默认提示
        mode = 'empty';
        reactive(env.comp).asset = createVirtualMeshAsset({ assetUrl: 'virtual-mesh/cube3.vgm' });
        controller.collectPassEncoders(webgpu);
        await flush();
        const emptySnap = controller.getSnapshot().entries[0];

        expect(emptySnap.status).toBe('error');
        expect(emptySnap.error).toBe('资产引用解析为空');
        expect(emptySnap.resolvedAssetUrl).toBe('');
        expect(emptySnap.assetId).toBe('missing-id');
        expect(errors.some((m) => m.includes('资产引用无法解析'))).toBe(true);
        // 有效 URL 且带 warning → 加载并报告 warning
        mode = 'warn';
        reactive(env.comp).asset = createVirtualMeshAsset({ assetUrl: 'virtual-mesh/cube4.vgm' });
        controller.collectPassEncoders(webgpu);
        expect(await controller.waitForComponent(env.comp, 2000)).toBe(true);
        const warnSnap = controller.getSnapshot().entries[0];

        expect(warnSnap.status).toBe('active');
        expect(warnSnap.resolutionWarning).toBe('warning from resolver');
        expect(warnSnap.resolvedAssetUrl).toBe('virtual-mesh/resolved.vgm');
        expect(errors.some((m) => m === '[VirtualMeshViewport] warning from resolver')).toBe(true);
        controller.dispose();
    });

    it('runtime 创建失败/陈旧创建回收/加载中改键取消/旧 runtime dispose 抛错与释放失败', async () =>
    {
        const env = createEnv('virtual-mesh/cube.vgm');
        const webgpu = createFakeWebGPU();
        const errors: string[] = [];
        const controller = createVirtualMeshViewportController({
            canvas: createFakeCanvas(),
            getMainCamera: () => env.cameraData,
            getScene: () => env.scene,
            onError: (message) => errors.push(message),
        });
        // 1) 首次创建失败 → error 状态，回退网格恢复
        hoisted.failNextCreate = new Error('create boom');
        controller.collectPassEncoders(webgpu);
        await flush();
        let snap = controller.getSnapshot();

        expect(snap.entries[0].status).toBe('error');
        expect(snap.entries[0].error).toBe('create boom');
        expect(snap.lastError).toBe('create boom');
        expect(isVirtualMeshFallbackSuppressed(env.comp)).toBe(false);
        expect(errors.some((m) => m.includes('虚拟几何加载失败'))).toBe(true);
        // 同键不重试
        const callsAfterFail = hoisted.runtimeCalls.length;

        controller.collectPassEncoders(webgpu);
        await flush();
        expect(hoisted.runtimeCalls.length).toBe(callsAfterFail);
        // 2) 更换资产成功加载
        reactive(env.comp).asset = createVirtualMeshAsset({ assetUrl: 'virtual-mesh/cube-ok.vgm' });
        controller.collectPassEncoders(webgpu);
        expect(await controller.waitForComponent(env.comp, 2000)).toBe(true);
        expect(hoisted.runtimes.length).toBe(1);
        // 3) 禁用组件 → releaseEntry 时 runtime.dispose 抛错被捕获
        const firstRuntime = hoisted.runtimes[0];

        firstRuntime.disposeThrows = true;
        reactive(env.comp).enabled = false;
        controller.collectPassEncoders(webgpu);
        await flush();
        snap = controller.getSnapshot();
        expect(snap.entries[0].status).toBe('fallback');
        expect(firstRuntime.disposed).toBe(1);
        expect(errors.some((m) => m.includes('释放运行时失败'))).toBe(true);
        // 4) 重新启用并改资产：活跃 runtime 重建时旧 dispose 抛错被静默捕获
        reactive(env.comp).enabled = true;
        controller.collectPassEncoders(webgpu);
        expect(await controller.waitForComponent(env.comp, 2000)).toBe(true);
        const secondRuntime = hoisted.runtimes[1];

        secondRuntime.disposeThrows = true;
        reactive(env.comp).asset = createVirtualMeshAsset({ assetUrl: 'virtual-mesh/cube-rebuild.vgm' });
        controller.collectPassEncoders(webgpu);
        expect(await controller.waitForComponent(env.comp, 2000)).toBe(true);
        expect(secondRuntime.disposed).toBe(1);
        expect(controller.getSnapshot().entries[0].status).toBe('active');
        // 5) 加载中改键：旧创建请求过期回收（dispose 抛错被捕获），新创建生效
        hoisted.deferCreates = true;
        reactive(env.comp).asset = createVirtualMeshAsset({ assetUrl: 'virtual-mesh/cube-defer-a.vgm' });
        controller.collectPassEncoders(webgpu);
        await flush();
        expect(hoisted.pendingCreates.length).toBe(1);
        const firstPending = hoisted.pendingCreates.shift()!;
        const staleRuntime = makeRuntime(firstPending.options);

        staleRuntime.disposeThrows = true;
        reactive(env.comp).asset = createVirtualMeshAsset({ assetUrl: 'virtual-mesh/cube-defer-b.vgm' });
        controller.collectPassEncoders(webgpu);
        await flush();
        // 加载中改键会把旧 loading 代次作废并重新发起创建
        expect(hoisted.pendingCreates.length).toBe(1);
        const secondPending = hoisted.pendingCreates.shift()!;

        firstPending.resolve(staleRuntime);
        await flush();
        expect(staleRuntime.disposed).toBe(1);
        const freshRuntime = makeRuntime(secondPending.options);

        secondPending.resolve(freshRuntime);
        await flush();
        expect(freshRuntime.disposed).toBe(0);
        controller.collectPassEncoders(webgpu);
        expect(controller.getSnapshot().entries[0].status).toBe('active');
        // 6) 无设备：释放活跃条目并回到回退
        controller.collectPassEncoders({ device: null, deviceLost: false } as never);
        await flush();
        snap = controller.getSnapshot();
        expect(snap.webgpuAvailable).toBe(false);
        expect(snap.active).toBe(false);
        expect(freshRuntime.disposed).toBeGreaterThanOrEqual(1);
        controller.dispose();
    });

    it('光照同步失败与阴影变化 revision、实时参数/流式选项/统计代次与查询回退', async () =>
    {
        const env = createEnv('virtual-mesh/cube.vgm');
        const webgpu = createFakeWebGPU();
        const errors: string[] = [];
        const overlayDepth = { view: { label: 'depth' } };
        const controller = createVirtualMeshViewportController({
            canvas: createFakeCanvas(),
            getMainCamera: () => env.cameraData,
            getScene: () => env.scene,
            getOverlayDepth: () => overlayDepth as never,
            onError: (message) => errors.push(message),
            gpuStatsIntervalMs: 0,
        });

        // 组件流式参数进入 runtime.streaming 选项
        reactive(env.comp).streaming = true;
        reactive(env.comp).memoryBudgetMB = 4;
        reactive(env.comp).workerCount = 2;
        reactive(env.comp).feedbackMode = 'cpu';
        controller.collectPassEncoders(webgpu);
        expect(await controller.waitForComponent(env.comp, 2000)).toBe(true);
        const call0 = hoisted.runtimeCalls[0];

        expect(call0.overlayDepth).toBe(overlayDepth);
        expect(call0.streaming).toEqual({ memoryBudgetMB: 4, workerCount: 2, feedbackMode: 'cpu' });
        const runtime = hoisted.runtimes[0];

        controller.collectPassEncoders(webgpu);
        expect(hoisted.gpuResolvers.length).toBe(1);
        // 实时参数：全字段变化同步到 snapshot/revision 与包围盒（modelScale）
        reactive(env.comp).errorThresholdPx = 2.5;
        reactive(env.comp).modelScale = 2;
        reactive(env.comp).debugMode = 'lod';
        reactive(env.comp).mode = 'static';
        reactive(env.comp).frustumCulling = false;
        reactive(env.comp).backfaceCulling = false;
        reactive(env.comp).occlusionCulling = false;
        reactive(env.comp).visibilityBuffer = true;
        reactive(env.comp).materialCount = 3;
        controller.collectPassEncoders(webgpu);
        const liveSnap = controller.getSnapshot().entries[0];

        expect(liveSnap.modelScale).toBe(2);
        expect(liveSnap.errorThresholdPx).toBe(2.5);
        expect(liveSnap.debugMode).toBe('lod');
        expect(liveSnap.mode).toBe('static');
        expect(liveSnap.occlusionCulling).toBe(false);
        expect(liveSnap.visibilityBuffer).toBe(true);
        // 组件旋转 + setLighting 抛错：记录错误，不崩溃
        runtime.setLightingThrows = true;
        const oldRotation = env.vmObject.rotation;

        reactive(env.vmObject).rotation = { x: 0.1, y: 1.4, z: oldRotation!.z };
        const sun = env.root.children!.find((c) => c.name === 'Sun')!;
        const lightComp = sun.components![0] as { shadowType?: number };

        reactive(lightComp).shadowType = 0; // 关闭阴影 → 同时触发 shadows 字段变更
        controller.collectPassEncoders(webgpu);
        expect(runtime.setLightingThrows).toBe(true);
        expect(errors.some((m) => m.includes('场景光照同步失败'))).toBe(true);
        expect(controller.getSnapshot().entries[0].shadows).toBe(false);
        // 再次收集：光照 key 已更新，不再重复 setLighting
        const callsBefore = runtime.setLightingCalls.length;

        controller.collectPassEncoders(webgpu);
        expect(runtime.setLightingCalls.length).toBe(callsBefore);
        // 代次过期：统计回读挂起时禁用组件释放 → 成功解析与失败都忽略
        const pendingResolve = hoisted.gpuResolvers[hoisted.gpuResolvers.length - 1];
        const pendingReject = hoisted.gpuRejecters[hoisted.gpuRejecters.length - 1];

        reactive(env.comp).enabled = false;
        controller.collectPassEncoders(webgpu);
        pendingResolve({ selectedClusters: 99 });
        await flush();
        expect(controller.getSnapshot().gpuStatsReadbacks).toBe(0);
        // 重新启用 → 触发新的回读；禁用后拒绝旧回读不报告错误
        reactive(env.comp).enabled = true;
        controller.collectPassEncoders(webgpu);
        expect(await controller.waitForComponent(env.comp, 2000)).toBe(true);
        controller.collectPassEncoders(webgpu);
        const rejectOld = hoisted.gpuRejecters[hoisted.gpuRejecters.length - 1];
        const runtimeNow = controller.getSnapshot().entries[0];

        reactive(env.comp).enabled = false;
        controller.collectPassEncoders(webgpu);
        rejectOld(new Error('stale gpu stats'));
        await flush();
        expect(errors.some((m) => m.includes('GPU 统计回读失败'))).toBe(false);
        expect(runtimeNow).toBeTruthy();
        // 查询方法抛错/返回非有限：快照回退 null
        reactive(env.comp).enabled = true;
        controller.collectPassEncoders(webgpu);
        expect(await controller.waitForComponent(env.comp, 2000)).toBe(true);
        const activeRuntime = hoisted.runtimes[hoisted.runtimes.length - 1];

        activeRuntime.getStreamingStats = () =>
        {
            throw new Error('streaming stats boom');
        };
        activeRuntime.getMemoryStats = () =>
        {
            throw new Error('memory stats boom');
        };
        activeRuntime.getGpuTimeMs = () => Number.NaN;
        activeRuntime.getSharedAssetInfo = () =>
        {
            throw new Error('shared boom');
        };
        const fallbackSnap = controller.getSnapshot().entries[0];

        expect(fallbackSnap.streamingStats).toBeNull();
        expect(fallbackSnap.memoryStats).toBeNull();
        expect(fallbackSnap.gpuTimeMs).toBeNull();
        expect(fallbackSnap.sharedAsset).toBeNull();
        // waitForComponent 分支：未注册组件 false / 禁用 fallback false / disposed false
        const env2 = createEnv('virtual-mesh/cube.vgm');
        const other = createVirtualMeshRenderer({ asset: createVirtualMeshAsset({ assetUrl: 'virtual-mesh/x.vgm' }) });

        expect(await controller.waitForComponent(other, 10)).toBe(false);
        reactive(env.comp).enabled = false;
        controller.collectPassEncoders(webgpu);
        expect(await controller.waitForComponent(env.comp, 10)).toBe(false);
        controller.dispose();
        expect(await controller.waitForComponent(env.comp, 5)).toBe(false);
        expect(env2.scene).toBeTruthy();
        // 超时（loading 挂起）返回 false
        hoisted.deferCreates = true;
        const controller2 = createVirtualMeshViewportController({
            canvas: createFakeCanvas(),
            getMainCamera: () => env2.cameraData,
            getScene: () => env2.scene,
        });

        controller2.collectPassEncoders(webgpu);
        expect(await controller2.waitForComponent(env2.comp, 20)).toBe(false);
        controller2.dispose();
    });
});
