/**
 * 虚拟几何编辑器面板预览控制器（M2 #1062 Phase A）。
 *
 * 职责：
 * - 独立预览 `View` + `WebGPU` 提交（优先复用当前编辑器 `EditorView` 的设备，避免同页多设备；
 *   编辑器视图尚未就绪时自行 `new WebGPU().init()`）；
 * - 调 `createVirtualMeshRuntime`（支持 `streaming` 选项）加载/渲染 `.vgm` / `.vgc`；
 * - 采集面板所需数据：簇/LOD/页/源三角形（loadStats）、GPU 选中/绘制/剔除与桶、显存分项（memoryStats）、
 *   流式状态（streamingStats）；
 * - 参数实时更新（误差阈值/缩放/模式/调试视图/剔除开关/遮挡/VisBuffer/材质槽）；
 * - 回退：关闭虚拟几何或虚拟几何初始化失败 → 现有网格渲染（`createFallbackPreviewView`）；
 *   无 WebGPU → 明确状态提示（不崩溃）。
 */
import type { WebGPU } from '@feng3d/webgpu';
import { initEditorWebGPU, isEditorWebGPUAvailable } from './editorWebGPU';
import {
    createVirtualMeshAsset,
    createVirtualMeshRuntime,
    createVirtualMeshSceneFromRenderer,
    type VirtualMeshAsset,
    type VirtualMeshDebugMode,
    type VirtualMeshGpuStats,
    type VirtualMeshLoadStats,
    type VirtualMeshMemoryStats,
    type VirtualMeshRenderMode,
    type VirtualMeshRenderer,
    type VirtualMeshRuntime,
    type VirtualMeshScene,
    type VirtualMeshStreamingOptions,
    type VirtualMeshStreamingStats,
} from '@feng3d/virtual-mesh';
import {
    logicOrThrow,
    markMutation,
    reactive,
    ticker,
    type Camera,
    type Geometrys,
    type Materials,
    type Object3D,
    type View,
    type ViewLogic,
} from 'feng3d';
import { getActiveEditorView } from './editorViewRegistry';
import {
    computePreviewOrbitPosition,
    createDefaultPreviewOrbit,
    createFallbackPreviewView,
    createVirtualMeshPreviewView,
    type VirtualMeshPreviewOrbit,
} from './virtualMeshPreviewScene';

/** 控制器暴露给面板/自动化的预览参数（与 `VirtualMeshRenderer` 同名同义） */
export interface VirtualMeshPreviewParams
{
    readonly enabled?: boolean;
    readonly errorThresholdPx?: number;
    readonly modelScale?: number;
    readonly debugMode?: VirtualMeshDebugMode;
    readonly mode?: VirtualMeshRenderMode;
    readonly frustumCulling?: boolean;
    readonly backfaceCulling?: boolean;
    readonly occlusionCulling?: boolean;
    readonly visibilityBuffer?: boolean;
    readonly materialCount?: number;
    readonly streaming?: boolean;
    readonly memoryBudgetMB?: number;
    readonly workerCount?: number;
    readonly feedbackMode?: 'gpu' | 'cpu';
}

/** 预览模式 */
export type VirtualMeshPreviewMode = 'idle' | 'loading' | 'virtual' | 'fallback' | 'nowebgpu';

/** 面板展示的快照（结构简单、可直接 Vue 渲染 / JSON 序列化） */
export interface VirtualMeshPreviewSnapshot
{
    readonly mode: VirtualMeshPreviewMode;
    readonly status: string;
    readonly error: string | null;
    readonly fallbackReason: string | null;
    readonly assetUrl: string;
    readonly assetName: string | null;
    readonly params: Required<Omit<VirtualMeshPreviewParams, 'workerCount'>> & { readonly workerCount: number | undefined };
    readonly frame: number;
    readonly renderedFrames: number;
    readonly submitCount: number;
    readonly canvasSize: readonly [number, number];
    readonly orbit: VirtualMeshPreviewOrbit;
    readonly autoRotate: boolean;
    readonly loadStats: VirtualMeshLoadStats | null;
    readonly gpuStats: VirtualMeshGpuStats | null;
    readonly memoryStats: VirtualMeshMemoryStats | null;
    readonly streamingStats: VirtualMeshStreamingStats | null;
    readonly diagnostics: { readonly validationErrors: readonly string[]; readonly lastReadbackError: string | null };
    /** #1062 Phase C：预览设备来源（editor = 复用主视口设备 / own = 无主视口时自建 / none = 未就绪） */
    readonly deviceSource: VirtualMeshPreviewDeviceSource;
}

/** 预览设备来源（Phase C 设备统一） */
export type VirtualMeshPreviewDeviceSource = 'editor' | 'own' | 'none';

/** 预览控制器选项 */
export interface VirtualMeshPreviewControllerOptions
{
    /** 预览画布 */
    readonly canvas: HTMLCanvasElement;
    /** 快照变化回调（节流，供 Vue 面板刷新） */
    readonly onSnapshot?: (snapshot: VirtualMeshPreviewSnapshot) => void;
    /** 模拟无 WebGPU（验收脚本用；不真正初始化设备） */
    readonly simulateNoWebGpu?: boolean;
    /** 初始参数 */
    readonly initialParams?: VirtualMeshPreviewParams;
    /** 回退网格（组件 geometry/material；缺省 Cube + ColorMaterial） */
    readonly fallback?: { readonly geometry?: Geometrys; readonly material?: Materials };
}

/** 预览控制器 */
export interface VirtualMeshPreviewController
{
    /** 加载资产并进入虚拟几何预览（失败/关闭/无 WebGPU 自动回退） */
    loadAsset(asset: VirtualMeshAsset | string, params?: VirtualMeshPreviewParams): Promise<boolean>;
    /** 从组件数据加载（同步参数 + 回退几何/材质 + 资产） */
    loadRenderer(renderer: VirtualMeshRenderer): Promise<boolean>;
    /** 更新参数（渲染相关即时生效；开关/流式参数变化自动重载） */
    updateParams(params: VirtualMeshPreviewParams): Promise<void>;
    /** 开关虚拟几何（false → 回退现有网格渲染） */
    setEnabled(enabled: boolean): Promise<void>;
    /** 轨道操作 */
    setOrbit(orbit: Partial<VirtualMeshPreviewOrbit>): void;
    /** 视角预设：default / near / mid / far */
    setViewPreset(name: string): void;
    /** 自动旋转 */
    setAutoRotate(on: boolean): void;
    /** 重新触发渲染（写入 revision） */
    requestRender(): void;
    /** 读取当前快照（同步） */
    getSnapshot(): VirtualMeshPreviewSnapshot;
    /** 等待当前加载完成 */
    waitForReady(): Promise<boolean>;
    /** 流式模式等待页驻留收敛；非流式直接 true */
    waitForConverged(timeoutMs?: number): Promise<boolean>;
    /** 运行时句柄（测试/调试用） */
    getRuntime(): VirtualMeshRuntime | null;
    /** 底层 WebGPU 实例 */
    getWebGPU(): WebGPU | null;
    /** 释放渲染循环、运行时与自建设备 */
    dispose(): void;
}

/** 默认参数（与 `createVirtualMeshRenderer` 默认值一致） */
export function createDefaultPreviewParams(): Required<Omit<VirtualMeshPreviewParams, 'workerCount'>>
{
    return {
        enabled: true,
        errorThresholdPx: 1.0,
        modelScale: 1,
        debugMode: 'shaded',
        mode: 'virtual',
        frustumCulling: true,
        backfaceCulling: true,
        occlusionCulling: true,
        visibilityBuffer: false,
        materialCount: 1,
        streaming: false,
        memoryBudgetMB: 8,
        feedbackMode: 'gpu',
    };
}

/** 创建预览控制器 */
export function createVirtualMeshPreviewController(options: VirtualMeshPreviewControllerOptions): VirtualMeshPreviewController
{
    const canvas = options.canvas;
    const orbit: VirtualMeshPreviewOrbit = createDefaultPreviewOrbit();
    let autoRotate = false;
    let params: Required<Omit<VirtualMeshPreviewParams, 'workerCount'>> & { workerCount?: number } = {
        ...createDefaultPreviewParams(),
        ...options.initialParams,
    };
    let fallback = { ...options.fallback };
    let asset: VirtualMeshAsset = createVirtualMeshAsset({ assetUrl: '' });
    let mode: VirtualMeshPreviewMode = 'idle';
    let status = '空闲';
    let error: string | null = null;
    let fallbackReason: string | null = null;

    let webgpu: WebGPU | null = null;
    let ownsWebGPU = false;
    let deviceSource: VirtualMeshPreviewDeviceSource = 'none';
    let runtime: VirtualMeshRuntime | null = null;
    let vmSceneData: VirtualMeshScene | null = null;
    let currentView: View | null = null;
    let currentViewLogic: ViewLogic | null = null;
    let cameraObject: Object3D | null = null;
    let cameraData: Camera | null = null;
    let fallbackView: View | null = null;
    let fallbackViewLogic: ViewLogic | null = null;

    let loadStats: VirtualMeshLoadStats | null = null;
    let gpuStats: VirtualMeshGpuStats | null = null;
    let memoryStats: VirtualMeshMemoryStats | null = null;
    let streamingStats: VirtualMeshStreamingStats | null = null;
    const validationErrors: string[] = [];
    let lastReadbackError: string | null = null;

    let frameCount = 0;
    let renderedFrames = 0;
    let lastRenderedAt = 0;
    let lastStatsAt = 0;
    let lastEmitAt = 0;
    let statsBusy = false;
    let disposed = false;
    let generation = 0;
    let viewBaseRadius = 14;
    let readyPromise: Promise<boolean> = Promise.resolve(false);
    let resolveReady: ((ok: boolean) => void) | null = null;
    const listenersInstalled = new WeakSet<GPUDevice>();

    function emit(force = false): void
    {
        if (!options.onSnapshot) return;
        const now = performance.now();

        if (!force && now - lastEmitAt < 120) return;
        lastEmitAt = now;
        options.onSnapshot(getSnapshot());
    }

    function setStatus(nextMode: VirtualMeshPreviewMode, text: string, nextError: string | null = null): void
    {
        mode = nextMode;
        status = text;
        error = nextError;
        emit(true);
    }

    function beginReady(): Promise<boolean>
    {
        if (resolveReady)
        {
            resolveReady(false);
            resolveReady = null;
        }
        readyPromise = new Promise<boolean>((resolve) => { resolveReady = resolve; });

        return readyPromise;
    }

    function settleReady(ok: boolean): void
    {
        const resolve = resolveReady;

        resolveReady = null;
        resolve?.(ok);
    }

    function getSnapshot(): VirtualMeshPreviewSnapshot
    {
        return {
            mode,
            status,
            error,
            fallbackReason,
            assetUrl: asset.assetUrl,
            assetName: asset.name ?? null,
            params: {
                enabled: params.enabled,
                errorThresholdPx: params.errorThresholdPx,
                modelScale: params.modelScale,
                debugMode: params.debugMode,
                mode: params.mode,
                frustumCulling: params.frustumCulling,
                backfaceCulling: params.backfaceCulling,
                occlusionCulling: params.occlusionCulling,
                visibilityBuffer: params.visibilityBuffer,
                materialCount: params.materialCount,
                streaming: params.streaming,
                memoryBudgetMB: params.memoryBudgetMB,
                feedbackMode: params.feedbackMode,
                workerCount: params.workerCount,
            },
            frame: frameCount,
            renderedFrames,
            submitCount: webgpu?.submitCount ?? 0,
            canvasSize: [canvas.width, canvas.height],
            orbit: { ...orbit, target: [...orbit.target] as [number, number, number] },
            autoRotate,
            loadStats,
            gpuStats,
            memoryStats,
            streamingStats,
            diagnostics: { validationErrors: validationErrors.slice(), lastReadbackError },
            deviceSource,
        };
    }

    /**
     * 取得 WebGPU（Phase C 设备统一）：优先等待并复用编辑器主视图设备（`EditorView.waitForWebGPU`，
     * 避免主视图初始化尚未完成时预览自建第二个设备）；无活动编辑器视图或主视图初始化失败时才自建
     * （记录所有权，dispose 时只销毁自建的）。
     */
    async function ensureWebGPU(): Promise<WebGPU | null>
    {
        if (options.simulateNoWebGpu) return null;
        if (!isEditorWebGPUAvailable()) return null;
        if (webgpu && webgpu.device && !webgpu.deviceLost) return webgpu;

        const activeView = getActiveEditorView() as {
            webgpu?: WebGPU | null;
            waitForWebGPU?: (timeoutMs?: number) => Promise<WebGPU | null>;
        } | null;
        let shared: WebGPU | null = null;

        if (activeView)
        {
            if (typeof activeView.waitForWebGPU === 'function')
            {
                try
                {
                    shared = await activeView.waitForWebGPU(5000);
                }
                catch
                {
                    shared = null;
                }
            }
            else
            {
                shared = activeView.webgpu ?? null;
            }
        }

        if (shared && shared.device && !shared.deviceLost)
        {
            webgpu = shared;
            ownsWebGPU = false;
            deviceSource = 'editor';
            installDeviceListeners(shared.device);

            return shared;
        }

        const result = await initEditorWebGPU({ powerPreference: 'high-performance' });

        if (!result.ok || !result.webgpu)
        {
            error = result.message ?? 'WebGPU 初始化失败';
            deviceSource = 'none';

            return null;
        }
        webgpu = result.webgpu;
        ownsWebGPU = true;
        deviceSource = 'own';
        installDeviceListeners(result.webgpu.device);
        error = null;

        return result.webgpu;
    }

    function installDeviceListeners(device: GPUDevice): void
    {
        if (listenersInstalled.has(device)) return;
        listenersInstalled.add(device);
        device.addEventListener('uncapturederror', (ev) =>
        {
            const message = (ev as GPUUncapturedErrorEvent).error.message;

            if (validationErrors.length < 20) validationErrors.push(message);
            emit(true);
        });
    }

    function clearView(): void
    {
        currentView = null;
        currentViewLogic = null;
        cameraObject = null;
        cameraData = null;
        fallbackView = null;
        fallbackViewLogic = null;
        vmSceneData = null;
    }

    function disposeRuntime(): void
    {
        if (runtime)
        {
            try { runtime.dispose(); }
            catch (err) { console.warn('[VirtualMeshPreview] 释放运行时失败：', err); }
            runtime = null;
        }
        gpuStats = null;
        memoryStats = null;
        streamingStats = null;
        loadStats = null;
    }

    function applyCamera(): void
    {
        if (!cameraObject || !cameraData) return;
        reactive(cameraObject).position = computePreviewOrbitPosition(orbit);
        logicOrThrow(cameraObject).lookAt({ x: orbit.target[0], y: orbit.target[1], z: orbit.target[2] });
        markMutation();
    }

    /** 进入现有网格渲染回退视图（需要 WebGPU 可用） */
    function enterFallbackView(reason: string): boolean
    {
        disposeRuntime();
        const wg = webgpu;

        if (!wg || !wg.device || wg.deviceLost)
        {
            fallbackReason = reason;
            clearView();
            setStatus('nowebgpu', `回退：无可用 WebGPU（${reason}）`, null);

            return false;
        }
        const view = createFallbackPreviewView(canvas, fallback);

        fallbackView = view;
        fallbackViewLogic = logicOrThrow(view);
        currentView = null;
        currentViewLogic = null;
        cameraObject = null;
        cameraData = null;
        fallbackReason = reason;
        setStatus('fallback', `回退：现有网格渲染路径（${reason}）`, null);
        markMutation();

        return true;
    }

    /** 重建虚拟几何运行时（资产/开关/流式参数变化时调用） */
    async function loadInternal(): Promise<boolean>
    {
        if (disposed) return false;
        const myGeneration = ++generation;
        const ready = beginReady();

        disposeRuntime();
        validationErrors.length = 0;
        lastReadbackError = null;
        fallbackReason = null;

        if (asset.assetUrl.trim() === '')
        {
            enterFallbackView('资产地址为空');
            settleReady(false);

            return ready;
        }

        if (params.enabled === false)
        {
            await ensureWebGPU();
            // 过期代次不再 settleReady：新代次的 beginReady 已把旧 ready 决议为 false，
            // 再 settle 会误决议新代次的 resolveReady（并发加载时第二次加载被误报 false）。
            if (myGeneration !== generation) return ready;
            enterFallbackView('虚拟几何已关闭（enabled=false）');
            settleReady(false);

            return ready;
        }

        setStatus('loading', `加载虚拟几何资产：${asset.assetUrl}`);
        const wg = await ensureWebGPU();

        if (myGeneration !== generation) return ready;
        if (!wg)
        {
            clearView();
            fallbackReason = 'WebGPU 不可用';
            // enterFallbackView 内的 setStatus 会清空 error：先保留初始化失败原因供下面如实报错
            const initError = error;

            if (options.simulateNoWebGpu || typeof navigator === 'undefined' || !navigator.gpu)
            {
                setStatus('nowebgpu', '无 WebGPU：无法渲染（已明确提示，未崩溃）', null);
            }
            else
            {
                // 设备初始化失败：退出现有网格也无从渲染，如实报错
                const ok = enterFallbackView('WebGPU 初始化失败');

                if (!ok) setStatus('nowebgpu', `WebGPU 初始化失败：${initError ?? '未知错误'}`, initError);
            }
            settleReady(false);

            return ready;
        }

        try
        {
            const sceneData = createVirtualMeshSceneFromRenderer({
                __type__: 'VirtualMeshRenderer',
                asset,
                enabled: params.enabled,
                errorThresholdPx: params.errorThresholdPx,
                modelScale: params.modelScale,
                debugMode: params.debugMode,
                mode: params.mode,
                frustumCulling: params.frustumCulling,
                backfaceCulling: params.backfaceCulling,
                occlusionCulling: params.occlusionCulling,
                visibilityBuffer: params.visibilityBuffer,
                materialCount: params.materialCount,
                streaming: params.streaming,
                memoryBudgetMB: params.memoryBudgetMB,
                workerCount: params.workerCount,
                feedbackMode: params.feedbackMode,
                geometry: fallback.geometry,
                material: fallback.material,
            }, 0);
            const views = createVirtualMeshPreviewView(canvas, orbit);
            // `logic(view)` 必须先于 createVirtualMeshRuntime：runtime 依赖 ViewLogic 场景/相机解析
            const vmViewLogic = logicOrThrow(views.view);
            cameraObject = views.cameraObject;
            cameraData = views.camera;
            vmSceneData = sceneData;

            const streamingOptions: VirtualMeshStreamingOptions | undefined = params.streaming
                ? {
                    memoryBudgetMB: params.memoryBudgetMB,
                    workerCount: params.workerCount,
                    feedbackMode: params.feedbackMode,
                }
                : undefined;
            const nextRuntime = await createVirtualMeshRuntime({
                webgpu: wg,
                view: views.view,
                data: sceneData,
                buildBaseline: false,
                streaming: streamingOptions,
                onProgress: (stage) => setStatus('loading', `加载虚拟几何资产（${stage}）…`),
            });

            if (myGeneration !== generation || disposed)
            {
                nextRuntime.dispose();

                return ready;
            }

            const loadedStats = nextRuntime.loadStats;

            runtime = nextRuntime;
            loadStats = loadedStats;
            currentView = views.view;
            currentViewLogic = vmViewLogic;
            lastRenderedAt = 0;
            renderedFrames = 0;

            // 以资产包围盒中心为目标，按尺寸取景
            const center: [number, number, number] = [
                (loadedStats.aabbMin[0] + loadedStats.aabbMax[0]) * 0.5,
                (loadedStats.aabbMin[1] + loadedStats.aabbMax[1]) * 0.5,
                (loadedStats.aabbMin[2] + loadedStats.aabbMax[2]) * 0.5,
            ];
            const extent = Math.max(
                loadedStats.aabbMax[0] - loadedStats.aabbMin[0],
                loadedStats.aabbMax[1] - loadedStats.aabbMin[1],
                loadedStats.aabbMax[2] - loadedStats.aabbMin[2],
                1,
            );

            viewBaseRadius = Math.max(2, extent * 1.8);
            orbit.target = center;
            orbit.radius = viewBaseRadius;
            orbit.theta = 0.65;
            orbit.phi = 1.18;
            applyCamera();

            const st = nextRuntime.getStreamingStats();

            memoryStats = nextRuntime.getMemoryStats();
            streamingStats = st;
            setStatus('virtual', st.fallback.reason ? `虚拟几何已加载（流式回退整包：${st.fallback.reason}）` : (nextRuntime.streaming ? '虚拟几何流式加载中' : '虚拟几何就绪'));
            markMutation();
            settleReady(true);

            return ready;
        }
        catch (err)
        {
            if (myGeneration !== generation || disposed) return ready;
            // 资产缺失 / 解码失败 / 运行时初始化失败 → 回退现有网格渲染路径
            // （过期代次不 settleReady：避免误决议新代次的 ready）
            console.warn('[VirtualMeshPreview] 虚拟几何初始化失败，回退现有网格渲染：', err);
            const reason = err instanceof Error ? err.message : String(err);
            const ok = enterFallbackView(`虚拟几何初始化失败：${reason}`);

            if (!ok) setStatus('nowebgpu', `虚拟几何初始化失败：${reason}`, reason);
            settleReady(false);

            return ready;
        }
    }

    function frame(): void
    {
        frameCount++;
        if (disposed) return;
        const now = performance.now();

        if (autoRotate && mode === 'virtual')
        {
            orbit.theta += 0.012;
            applyCamera();
        }
        // 画布尺寸同步
        const cw = canvas.clientWidth;
        const ch = canvas.clientHeight;

        if (cw > 0 && ch > 0)
        {
            if (canvas.width !== cw) canvas.width = cw;
            if (canvas.height !== ch) canvas.height = ch;
        }

        const wg = webgpu;
        const viewLogic = currentViewLogic ?? fallbackViewLogic;

        if (!wg || !wg.device || wg.deviceLost || !viewLogic)
        {
            if (frameCount % 15 === 0) emit();
            return;
        }

        const before = wg.submitCount;

        try
        {
            wg.submit(viewLogic.submit);
        }
        catch (err)
        {
            lastReadbackError = err instanceof Error ? err.message : String(err);
            emit(true);

            return;
        }
        if (wg.submitCount > before)
        {
            renderedFrames++;
            lastRenderedAt = now;
        }

        // 统计回读：节流 + 与流式回读错开
        if (runtime && !statsBusy && now - lastStatsAt > 320 && renderedFrames > 0)
        {
            lastStatsAt = now;
            statsBusy = true;
            const rt = runtime;
            (async () =>
            {
                try
                {
                    const device = wg.device;

                    if (!device || wg.deviceLost) return;
                    await device.queue.onSubmittedWorkDone();
                    if (rt !== runtime) return;
                    gpuStats = await rt.readGpuStats();
                    memoryStats = rt.getMemoryStats();
                    streamingStats = rt.getStreamingStats();
                    lastReadbackError = null;
                    const st = streamingStats;

                    if (mode === 'virtual' && st.active && st.controller?.converged)
                    {
                        setStatus('virtual', '虚拟几何流式页驻留已收敛');
                    }
                }
                catch (err)
                {
                    lastReadbackError = err instanceof Error ? err.message : String(err);
                }
                finally
                {
                    statsBusy = false;
                    emit();
                }
            })();
        }
        else if (!runtime && fallbackViewLogic)
        {
            // 回退网格视图：周期性刷新快照（静态画面时也保持面板状态最新）
            if (now - lastEmitAt > 300) emit();
        }
    }

    const tickerFrame = () => { frame(); };

    function startLoop(): void
    {
        ticker.onframe(tickerFrame);
    }

    function stopLoop(): void
    {
        ticker.offframe(tickerFrame);
    }

    function loadAsset(nextAsset: VirtualMeshAsset | string, nextParams?: VirtualMeshPreviewParams): Promise<boolean>
    {
        const normalized = typeof nextAsset === 'string'
            ? createVirtualMeshAsset({ assetUrl: nextAsset })
            : nextAsset;

        asset = normalized;
        if (nextParams) mergeParams(nextParams);
        startIfNeeded();

        return loadInternal();
    }

    function mergeParams(next: VirtualMeshPreviewParams): boolean
    {
        let needsReload = false;
        const prev = params;

        params = { ...params, ...next };
        if (next.enabled !== undefined && next.enabled !== prev.enabled) needsReload = true;
        if (next.streaming !== undefined && next.streaming !== prev.streaming) needsReload = true;
        if (next.memoryBudgetMB !== undefined && next.memoryBudgetMB !== prev.memoryBudgetMB) needsReload = true;
        if (next.workerCount !== undefined && next.workerCount !== prev.workerCount) needsReload = true;
        if (next.feedbackMode !== undefined && next.feedbackMode !== prev.feedbackMode) needsReload = true;

        return needsReload;
    }

    function applyLiveParams(): void
    {
        if (!vmSceneData) return;
        const r_data = reactive(vmSceneData) as unknown as {
            errorThresholdPx: number;
            modelScale: number;
            debugMode: VirtualMeshDebugMode;
            mode: VirtualMeshRenderMode;
            frustumCulling: boolean;
            backfaceCulling: boolean;
            occlusionCulling: boolean;
            visibilityBuffer: boolean;
            materialCount: number;
            revision: number;
        };

        r_data.errorThresholdPx = params.errorThresholdPx;
        r_data.modelScale = params.modelScale;
        r_data.debugMode = params.debugMode;
        r_data.mode = params.mode;
        r_data.frustumCulling = params.frustumCulling;
        r_data.backfaceCulling = params.backfaceCulling;
        r_data.occlusionCulling = params.occlusionCulling;
        r_data.visibilityBuffer = params.visibilityBuffer;
        r_data.materialCount = params.materialCount;
        r_data.revision = vmSceneData.revision + 1;
        markMutation();
    }

    async function updateParams(next: VirtualMeshPreviewParams): Promise<void>
    {
        const needsReload = mergeParams(next);

        if (needsReload)
        {
            await loadInternal();
        }
        else
        {
            applyLiveParams();
            emit(true);
        }
    }

    let started = false;
    function startIfNeeded(): void
    {
        if (started) return;
        started = true;
        startLoop();
    }

    const controller: VirtualMeshPreviewController = {
        loadAsset,
        loadRenderer(renderer)
        {
            fallback = { geometry: renderer.geometry, material: renderer.material };
            params = {
                ...params,
                enabled: renderer.enabled ?? true,
                errorThresholdPx: renderer.errorThresholdPx ?? 1.0,
                modelScale: renderer.modelScale ?? 1,
                debugMode: renderer.debugMode ?? 'shaded',
                mode: renderer.mode ?? 'virtual',
                frustumCulling: renderer.frustumCulling ?? true,
                backfaceCulling: renderer.backfaceCulling ?? true,
                occlusionCulling: renderer.occlusionCulling ?? true,
                visibilityBuffer: renderer.visibilityBuffer ?? false,
                materialCount: renderer.materialCount ?? 1,
                streaming: renderer.streaming ?? false,
                memoryBudgetMB: renderer.memoryBudgetMB ?? 8,
                workerCount: renderer.workerCount,
                feedbackMode: renderer.feedbackMode ?? 'gpu',
            };

            return loadAsset(renderer.asset ?? createVirtualMeshAsset({ assetUrl: '' }));
        },
        updateParams,
        async setEnabled(enabled)
        {
            await updateParams({ enabled });
        },
        setOrbit(next)
        {
            if (next.theta !== undefined) orbit.theta = next.theta;
            if (next.phi !== undefined) orbit.phi = Math.min(Math.PI - 0.12, Math.max(0.12, next.phi));
            if (next.radius !== undefined) orbit.radius = Math.max(0.05, next.radius);
            if (next.target !== undefined) orbit.target = [...next.target] as [number, number, number];
            applyCamera();
            emit(true);
        },
        setViewPreset(name)
        {
            const base = viewBaseRadius;

            if (name === 'near')
            {
                orbit.theta = 0.65;
                orbit.phi = 1.24;
                orbit.radius = base * 0.27;
            }
            else if (name === 'mid')
            {
                orbit.theta = 1.45;
                orbit.phi = 1.18;
                orbit.radius = base * 0.62;
            }
            else if (name === 'far')
            {
                orbit.theta = 0.65;
                orbit.phi = 1.08;
                orbit.radius = base * 2.35;
            }
            else
            {
                orbit.theta = 0.65;
                orbit.phi = 1.18;
                orbit.radius = base;
            }
            applyCamera();
            emit(true);
        },
        setAutoRotate(on)
        {
            autoRotate = on;
            emit(true);
        },
        requestRender()
        {
            applyLiveParams();
        },
        getSnapshot,
        waitForReady: () => readyPromise,
        async waitForConverged(timeoutMs = 15000)
        {
            if (!runtime) return false;
            if (!runtime.streaming) return true;
            const ok = await runtime.streaming.waitForConverged({ maxIterations: 400, timeoutMs, pollIntervalMs: 8 });

            if (runtime)
            {
                memoryStats = runtime.getMemoryStats();
                streamingStats = runtime.getStreamingStats();
                requestAnimationFrameSafe(() => emit(true));
            }

            return ok;
        },
        getRuntime: () => runtime,
        getWebGPU: () => webgpu,
        dispose()
        {
            disposed = true;
            generation++;
            stopLoop();
            disposeRuntime();
            clearView();
            if (ownsWebGPU && webgpu)
            {
                try { webgpu.destroy(); }
                catch { /* 忽略销毁失败 */ }
            }
            webgpu = null;
            ownsWebGPU = false;
            deviceSource = 'none';
            settleReady(false);
        },
    };

    return controller;
}

/** 下一帧刷新（非浏览器环境直接调用） */
function requestAnimationFrameSafe(fn: () => void): void
{
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(fn);
    else fn();
}

/**
 * 解析资产 URL：`blob:` / `data:` / `http(s)://` / `/` 开头原样；相对路径按当前页面地址解析。
 * （面板输入框与组件资产引用共用，保证 dev 与 Pages 子路径部署都能找到 `virtual-mesh/`）
 *
 * @param assetUrl 输入的资产地址
 * @param baseUrl 基准地址（默认当前页面）
 */
export function resolvePreviewAssetUrl(assetUrl: string, baseUrl?: string): string
{
    const trimmed = assetUrl.trim();

    if (trimmed === '') return '';
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|\/)/i.test(trimmed)) return trimmed;

    try
    {
        const base = baseUrl ?? (typeof location !== 'undefined' ? location.href : undefined);

        if (base)
        {
            const dir = base.endsWith('/') ? base : base.slice(0, base.lastIndexOf('/') + 1);

            return new URL(trimmed, dir).href;
        }
    }
    catch
    {
        // 非法页面地址时退回相对路径
    }

    return trimmed;
}
