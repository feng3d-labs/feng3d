/**
 * 编辑器主视口虚拟几何集成（M2 #1062 Phase B）。
 *
 * 职责：
 * - 每帧扫描游戏场景树中的 `VirtualMeshRenderer` 组件，按组件维护独立的虚拟几何运行时
 *   （多组件实例：每个组件一个辅助 `View`，共享主视口画布但以 `overlay: true` 叠加绘制）；
 * - 变换：不改写着色器，使用「等价相机」把主视口相机变换到组件局部空间
 *   （`W' = M_component^-1 * W_camera`），于是运行时既有的 `viewProj` 路径天然支持组件位置/旋转/缩放；
 * - 增删/启用禁用/资产切换：组件出现 → 异步加载；组件移除/`enabled=false`/节点禁用/资产地址变化 →
 *   释放运行时并把回退网格交还现有 `MeshRenderer`/ForwardRenderer 渲染路径；
 * - 回退：无 WebGPU、资产缺失、运行时失败 → 不清除场景回退网格（`setVirtualMeshFallbackSuppressed(false)`），
 *   记录错误状态；主视口不崩溃；
 * - 拾取/聚焦：把资产真实 AABB 注入组件 logic（`setVirtualMeshRendererRuntimeBounds`），`selfWorldBounds`、
 *   `SceneView.pickNearestObject` 与 `EditorView.focusOn` 使用真实包围盒；
 * - 面板/验收：暴露 `getSnapshot()`（组件/状态/簇/LOD/流式/显存/错误）供面板与 headless 脚本读取。
 */
import type { PassEncoder, WebGPU } from '@feng3d/webgpu';
import {
    createVirtualMeshRuntime,
    setVirtualMeshFallbackSuppressed,
    setVirtualMeshRendererRuntimeBounds,
    type VirtualMeshAssetFetcher,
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
    mat4Append,
    mat4GetPosition,
    mat4GetRotation,
    mat4GetScale,
    mat4Invert,
    reactive,
    toRaw,
    type Camera,
    type Object3D,
    type PerspectiveCamera,
    type Scene,
    type View,
    type ViewLogic,
} from 'feng3d';

/** 主视口虚拟几何组件状态 */
export type VirtualMeshViewportEntryStatus = 'loading' | 'active' | 'fallback' | 'error';

/** 主视口虚拟几何组件快照（面板 / 自动化可读） */
export interface VirtualMeshViewportEntrySnapshot
{
    readonly component: VirtualMeshRenderer;
    readonly entity: Object3D;
    readonly entityName: string;
    readonly assetUrl: string;
    readonly resolvedAssetUrl: string;
    readonly status: VirtualMeshViewportEntryStatus;
    readonly error: string | null;
    readonly loadStats: VirtualMeshLoadStats | null;
    readonly memoryStats: VirtualMeshMemoryStats | null;
    readonly streamingStats: VirtualMeshStreamingStats | null;
    readonly gpuStats: VirtualMeshGpuStats | null;
    readonly modelScale: number;
    readonly errorThresholdPx: number;
    readonly debugMode: VirtualMeshDebugMode;
    readonly mode: VirtualMeshRenderMode;
    readonly occlusionCulling: boolean;
    readonly visibilityBuffer: boolean;
    readonly streaming: boolean;
    readonly passCount: number;
    readonly renderedFrames: number;
}

/** 主视口虚拟几何快照 */
export interface VirtualMeshViewportSnapshot
{
    /** 当前是否有可用 WebGPU 设备 */
    readonly webgpuAvailable: boolean;
    /** 是否正在渲染虚拟几何（任一条目 active 且有 pass） */
    readonly active: boolean;
    readonly entries: readonly VirtualMeshViewportEntrySnapshot[];
    /** 本帧追加到主视口提交的 pass 数 */
    readonly passCount: number;
    /** 本帧收集的 pass（调试/验收用：类型名列表） */
    readonly passTypes: readonly string[];
    /** 最近错误（加载/运行时失败；无错误为 null） */
    readonly lastError: string | null;
}

/** 主视口虚拟几何控制器 */
export interface VirtualMeshViewportController
{
    /**
     * 每帧调用：同步组件树（增删/开关/参数）、推进异步加载、更新等价相机，
     * 返回需要追加到主视口提交的 pass 列表（顺序：各组件按场景遍历顺序）。
     *
     * @param webgpu 编辑器 WebGPU 实例（设备不可用时自动释放运行时并回退）
     */
    collectPassEncoders(webgpu: WebGPU | null): readonly PassEncoder[];

    /** 同步读取快照（面板/自动化） */
    getSnapshot(): VirtualMeshViewportSnapshot;

    /** 等待指定组件加载结束（成功或失败）；组件不在场景/已释放时返回 false */
    waitForComponent(component: VirtualMeshRenderer, timeoutMs?: number): Promise<boolean>;

    /** 释放全部运行时/辅助视图（幂等） */
    dispose(): void;
}

/** 主视口虚拟几何控制器选项 */
export interface CreateVirtualMeshViewportControllerOptions
{
    /** 主视口画布（与编辑器主 View 同一 canvas 元素） */
    readonly canvas: HTMLCanvasElement;
    /** 编辑器主视口相机组件（`EditorView.camera`） */
    readonly getMainCamera: () => Camera | null;
    /** 当前游戏场景（`EditorView.scene`） */
    readonly getScene: () => Scene | null;
    /** 资产引用解析（组件相对路径 → 运行时可 fetch 的 URL）；缺省原样使用 */
    readonly resolveAssetUrl?: (assetUrl: string) => Promise<string> | string;
    /** 自定义资产获取（测试/特殊宿主）；缺省运行时 `fetch` */
    readonly fetchAsset?: VirtualMeshAssetFetcher;
    /** 运行时/加载错误回调（默认 console.warn） */
    readonly onError?: (message: string, error?: unknown) => void;
}

/** 需要触发运行时重建的字段集合（其余参数实时写入场景数据） */
interface ReloadKeyFields
{
    readonly assetUrl: string;
    readonly streaming: boolean;
    readonly memoryBudgetMB: number;
    readonly workerCount: number | undefined;
    readonly feedbackMode: 'gpu' | 'cpu';
}

interface InternalEntry
{
    component: VirtualMeshRenderer;
    entity: Object3D;
    helperView: View | null;
    helperViewLogic: ViewLogic | null;
    cameraObject: Object3D | null;
    cameraData: PerspectiveCamera | null;
    sceneData: VirtualMeshScene | null;
    runtime: VirtualMeshRuntime | null;
    status: VirtualMeshViewportEntryStatus;
    error: string | null;
    resolvedAssetUrl: string;
    reloadKey: string;
    generation: number;
    loading: boolean;
    gpuStats: VirtualMeshGpuStats | null;
    lastStatsAt: number;
    statsBusy: boolean;
    renderedFrames: number;
}

/** 组件数据（raw）→ 重建键 */
function getReloadKey(renderer: VirtualMeshRenderer): { key: string; fields: ReloadKeyFields }
{
    const fields: ReloadKeyFields = {
        assetUrl: renderer.asset?.assetUrl ?? '',
        streaming: renderer.streaming === true,
        memoryBudgetMB: renderer.memoryBudgetMB ?? 8,
        workerCount: renderer.workerCount,
        feedbackMode: renderer.feedbackMode ?? 'gpu',
    };

    return { key: JSON.stringify(fields), fields };
}

/** 比较/写入响应式向量（避免无变化时重复写） */
function writeVector(target: Object3D, field: 'position' | 'rotation' | 'scale', value: { x: number; y: number; z: number }): boolean
{
    const current = (target as unknown as Record<string, { x: number; y: number; z: number } | undefined>)[field];
    const eps = 1e-6;

    if (current
        && Math.abs(current.x - value.x) < eps
        && Math.abs(current.y - value.y) < eps
        && Math.abs(current.z - value.z) < eps) return false;
    (reactive(target) as unknown as Record<string, { x: number; y: number; z: number }>)[field] = { x: value.x, y: value.y, z: value.z };

    return true;
}

/**
 * 创建主视口虚拟几何控制器。
 *
 * @param options 控制器选项
 */
export function createVirtualMeshViewportController(options: CreateVirtualMeshViewportControllerOptions): VirtualMeshViewportController
{
    const entries = new Map<VirtualMeshRenderer, InternalEntry>();
    let disposed = false;
    let webgpuAvailable = false;
    let lastPassCount = 0;
    let lastPassTypes: string[] = [];
    let lastError: string | null = null;
    const reportError = options.onError ?? ((message: string, error?: unknown) => console.warn(message, error));

    /** 释放运行时 + 辅助视图 + 恢复回退网格/包围盒 */
    function releaseEntry(entry: InternalEntry): void
    {
        entry.generation++;
        entry.loading = false;
        if (entry.runtime)
        {
            try { entry.runtime.dispose(); }
            catch (err) { reportError('[VirtualMeshViewport] 释放运行时失败：', err); }
            entry.runtime = null;
        }
        setVirtualMeshFallbackSuppressed(entry.component, false);
        setVirtualMeshRendererRuntimeBounds(entry.component, null);
        entry.helperView = null;
        entry.helperViewLogic = null;
        entry.cameraObject = null;
        entry.cameraData = null;
        entry.sceneData = null;
        entry.gpuStats = null;
        entry.status = 'fallback';
        entry.renderedFrames = 0;
    }

    /** 创建辅助视图（相机稍后由等价相机每帧写入；显式 passes 仅虚拟几何 cull/shade） */
    function createHelperView(entry: InternalEntry): void
    {
        const cameraData: PerspectiveCamera = {
            __type__: 'PerspectiveCamera',
            fov: 60,
            aspect: 1,
            near: 0.3,
            far: 5000,
        };
        const cameraObject: Object3D = {
            __type__: 'Object3D',
            name: `VirtualMeshViewportCamera:${entry.entity.name ?? 'VirtualMesh'}`,
            position: { x: 0, y: 0, z: 0 },
            components: [cameraData],
        };
        const view: View = {
            __type__: 'View',
            canvas: options.canvas,
            root: {
                __type__: 'Object3D',
                name: 'VirtualMeshViewportRoot',
                components: [{
                    __type__: 'Scene',
                    background: { __type__: 'Color4', r: 0, g: 0, b: 0, a: 1 },
                }],
                children: [cameraObject],
            },
            // 显式声明：只跑虚拟几何 cull/shade（不跑主 pass；主 pass 由编辑器主 View 负责）
            passes: ['VirtualMeshCull', 'VirtualMeshShade'],
        };
        // 先取 logic 建立 View 环（相机 entity / world 矩阵在等价相机更新时经 logic 读取）
        entry.helperView = view;
        entry.helperViewLogic = logicOrThrow(view);
        entry.cameraObject = cameraObject;
        entry.cameraData = cameraData;
    }

    /** 启动一次异步加载（同一 entry 的旧代次自动失效） */
    function startLoad(entry: InternalEntry, webgpu: WebGPU, resolvedUrl: string, fields: ReloadKeyFields): void
    {
        const myGeneration = ++entry.generation;

        entry.loading = true;
        entry.status = 'loading';
        entry.error = null;
        entry.resolvedAssetUrl = resolvedUrl;
        entry.reloadKey = getReloadKey(entry.component).key;
        if (entry.runtime)
        {
            try { entry.runtime.dispose(); }
            catch { /* 忽略旧运行时释放失败 */ }
            entry.runtime = null;
        }
        // 新运行时前先恢复回退网格（加载成功后接管时再抑制），避免加载期间画面消失
        setVirtualMeshFallbackSuppressed(entry.component, false);
        setVirtualMeshRendererRuntimeBounds(entry.component, null);
        entry.helperView = null;
        entry.helperViewLogic = null;
        entry.cameraObject = null;
        entry.cameraData = null;
        entry.sceneData = null;
        entry.gpuStats = null;
        createHelperView(entry);
        const sceneData = createVirtualMeshSceneFromRendererForViewport(entry.component);
        const view = entry.helperView!;
        const sceneRequest: VirtualMeshScene = { ...sceneData, assetUrl: resolvedUrl };

        entry.sceneData = sceneRequest;
        const streamingOptions: VirtualMeshStreamingOptions | undefined = fields.streaming
            ? {
                memoryBudgetMB: fields.memoryBudgetMB,
                ...(fields.workerCount !== undefined ? { workerCount: fields.workerCount } : {}),
                feedbackMode: fields.feedbackMode,
            }
            : undefined;

        void createVirtualMeshRuntime({
            webgpu,
            view,
            data: sceneRequest,
            buildBaseline: false,
            overlay: true,
            ...(options.fetchAsset ? { fetchAsset: options.fetchAsset } : {}),
            ...(streamingOptions ? { streaming: streamingOptions } : {}),
        }).then((runtime) =>
        {
            if (disposed || entry.generation !== myGeneration || entries.get(entry.component) !== entry)
            {
                try { runtime.dispose(); }
                catch { /* 忽略过期运行时释放失败 */ }
                return;
            }
            entry.runtime = runtime;
            entry.loading = false;
            entry.status = 'active';
            entry.error = null;
            const stats = runtime.loadStats;
            const modelScale = entry.component.modelScale ?? 1;
            setVirtualMeshRendererRuntimeBounds(entry.component, {
                min: [stats.aabbMin[0] * modelScale, stats.aabbMin[1] * modelScale, stats.aabbMin[2] * modelScale],
                max: [stats.aabbMax[0] * modelScale, stats.aabbMax[1] * modelScale, stats.aabbMax[2] * modelScale],
            });
            setVirtualMeshFallbackSuppressed(entry.component, true);
            markMutation();
        }).catch((err) =>
        {
            if (disposed || entry.generation !== myGeneration || entries.get(entry.component) !== entry) return;
            entry.loading = false;
            entry.status = 'error';
            entry.error = err instanceof Error ? err.message : String(err);
            entry.runtime = null;
            lastError = entry.error;
            setVirtualMeshFallbackSuppressed(entry.component, false);
            setVirtualMeshRendererRuntimeBounds(entry.component, null);
            reportError(`[VirtualMeshViewport] 虚拟几何加载失败，回退现有网格渲染（${entry.resolvedAssetUrl}）：`, err);
            markMutation();
        });
    }

    /** 启动加载前解析资产引用 */
    function resolveUrl(assetUrl: string): Promise<string>
    {
        if (!options.resolveAssetUrl) return Promise.resolve(assetUrl);
        try
        {
            return Promise.resolve(options.resolveAssetUrl(assetUrl));
        }
        catch (err)
        {
            return Promise.reject(err);
        }
    }

    /** 把等价相机同步到主视口相机 + 组件世界变换（`W' = M^-1 * C`） */
    function updateDerivedCamera(entry: InternalEntry, mainCamera: Camera | null): boolean
    {
        const entity = entry.entity;
        const cameraObject = entry.cameraObject;
        const cameraData = entry.cameraData;

        if (!entity || !cameraObject || !cameraData || !mainCamera) return false;
        const mainCameraEntity = getCameraEntity(mainCamera);
        if (!mainCameraEntity) return false;

        const componentWorld = logicOrThrow(entity).local2world;
        const mainCameraWorld = logicOrThrow(mainCameraEntity).local2world;
        // 等价相机世界矩阵 W' = M_component^-1 × W_camera（mat4Append(a, lhs) = lhs × a）
        const invComponent = mat4Invert(componentWorld);
        const derived = mat4Append(mainCameraWorld, invComponent);

        const position = mat4GetPosition(derived);
        const rotation = mat4GetRotation(derived);
        const scale = mat4GetScale(derived);
        const changedPosition = writeVector(cameraObject, 'position', position);
        const changedRotation = writeVector(cameraObject, 'rotation', rotation);
        const changedScale = writeVector(cameraObject, 'scale', scale);

        // 投影参数跟随主视口相机（fov / near / far；aspect 由辅助 View 按同一画布尺寸同步）
        const main = mainCamera as Partial<PerspectiveCamera>;
        const fov = typeof main.fov === 'number' ? main.fov : cameraData.fov;
        const near = typeof main.near === 'number' ? main.near : cameraData.near;
        const far = typeof main.far === 'number' ? main.far : cameraData.far;
        let changedProjection = false;

        if (cameraData.fov !== fov) { (reactive(cameraData) as { fov: number }).fov = fov; changedProjection = true; }
        if (cameraData.near !== near) { (reactive(cameraData) as { near: number }).near = near; changedProjection = true; }
        if (cameraData.far !== far) { (reactive(cameraData) as { far: number }).far = far; changedProjection = true; }

        return changedPosition || changedRotation || changedScale || changedProjection;
    }

    /** 同步组件实时参数到运行时场景数据（仅值变化时写响应式并递增 revision） */
    function syncLiveParams(entry: InternalEntry): void
    {
        const data = entry.sceneData;
        const component = entry.component;

        if (!data) return;
        const next = {
            errorThresholdPx: component.errorThresholdPx ?? 1.0,
            modelScale: component.modelScale ?? 1,
            debugMode: (component.debugMode ?? 'shaded') as VirtualMeshDebugMode,
            mode: (component.mode ?? 'virtual') as VirtualMeshRenderMode,
            frustumCulling: component.frustumCulling ?? true,
            backfaceCulling: component.backfaceCulling ?? true,
            occlusionCulling: component.occlusionCulling ?? true,
            visibilityBuffer: component.visibilityBuffer ?? false,
            materialCount: component.materialCount ?? 1,
        };
        let changed = false;

        if (data.errorThresholdPx !== next.errorThresholdPx) { (reactive(data) as { errorThresholdPx: number }).errorThresholdPx = next.errorThresholdPx; changed = true; }
        if (data.modelScale !== next.modelScale) { (reactive(data) as { modelScale: number }).modelScale = next.modelScale; changed = true; }
        if (data.debugMode !== next.debugMode) { (reactive(data) as { debugMode: VirtualMeshDebugMode }).debugMode = next.debugMode; changed = true; }
        if (data.mode !== next.mode) { (reactive(data) as { mode: VirtualMeshRenderMode }).mode = next.mode; changed = true; }
        if (data.frustumCulling !== next.frustumCulling) { (reactive(data) as { frustumCulling: boolean }).frustumCulling = next.frustumCulling; changed = true; }
        if (data.backfaceCulling !== next.backfaceCulling) { (reactive(data) as { backfaceCulling: boolean }).backfaceCulling = next.backfaceCulling; changed = true; }
        if (data.occlusionCulling !== next.occlusionCulling) { (reactive(data) as { occlusionCulling: boolean }).occlusionCulling = next.occlusionCulling; changed = true; }
        if (data.visibilityBuffer !== next.visibilityBuffer) { (reactive(data) as { visibilityBuffer: boolean }).visibilityBuffer = next.visibilityBuffer; changed = true; }
        if (data.materialCount !== next.materialCount) { (reactive(data) as { materialCount: number }).materialCount = next.materialCount; changed = true; }
        if (changed)
        {
            (reactive(data) as { revision: number }).revision = data.revision + 1;
            // 模型缩放变化时同步包围盒
            const stats = entry.runtime?.loadStats;

            if (stats)
            {
                const ms = next.modelScale;

                setVirtualMeshRendererRuntimeBounds(component, {
                    min: [stats.aabbMin[0] * ms, stats.aabbMin[1] * ms, stats.aabbMin[2] * ms],
                    max: [stats.aabbMax[0] * ms, stats.aabbMax[1] * ms, stats.aabbMax[2] * ms],
                });
            }
            markMutation();
        }
    }

    function collectPassEncoders(webgpu: WebGPU | null): readonly PassEncoder[]
    {
        if (disposed) return [];

        const usable = Boolean(webgpu && webgpu.device && !webgpu.deviceLost);

        webgpuAvailable = usable;
        if (!usable)
        {
            // 无设备：全部条目回到回退网格，等待设备恢复后重建
            for (const entry of entries.values())
            {
                if (entry.runtime || entry.status !== 'fallback')
                {
                    releaseEntry(entry);
                    entry.reloadKey = '';
                }
            }
            lastPassCount = 0;
            lastPassTypes = [];

            return [];
        }

        const scene = options.getScene();
        const root = scene ? logicOrThrow(scene).entity as Object3D | null : null;
        const components = root ? logicOrThrow(root).getComponentsInChildren<VirtualMeshRenderer>('VirtualMeshRenderer', true).map((c) => toRaw(c) as VirtualMeshRenderer) : [];
        const present = new Set<VirtualMeshRenderer>(components);
        const mainCamera = options.getMainCamera();
        const mainCameraEntity = mainCamera ? getCameraEntity(mainCamera) : null;
        const mainCameraActive = Boolean(mainCameraEntity && logicOrThrow(mainCameraEntity).activeSelf);

        // 1) 移除已不在场景中的组件
        for (const [component, entry] of entries)
        {
            if (!present.has(component))
            {
                releaseEntry(entry);
                entries.delete(component);
            }
        }

        // 2) 同步组件（新增/启用/参数/重建）
        for (const component of components)
        {
            const entity = getComponentEntity(component);
            if (!entity) continue;
            const active = component.enabled !== false
                && typeof component.asset?.assetUrl === 'string'
                && component.asset.assetUrl.trim() !== ''
                && logicOrThrow(entity).activeSelf
                && mainCameraActive;

            let entry = entries.get(component);

            if (!entry)
            {
                entry = {
                    component,
                    entity,
                    helperView: null,
                    helperViewLogic: null,
                    cameraObject: null,
                    cameraData: null,
                    sceneData: null,
                    runtime: null,
                    status: active ? 'loading' : 'fallback',
                    error: null,
                    resolvedAssetUrl: '',
                    reloadKey: '',
                    generation: 0,
                    loading: false,
                    gpuStats: null,
                    lastStatsAt: 0,
                    statsBusy: false,
                    renderedFrames: 0,
                };
                entries.set(component, entry);
            }
            entry.component = component;
            entry.entity = entity;

            if (!active)
            {
                if (entry.runtime || entry.status !== 'fallback' || entry.loading)
                {
                    releaseEntry(entry);
                }
                entry.error = null;
                entry.reloadKey = '';
                entry.resolvedAssetUrl = '';
                continue;
            }

            const { key, fields } = getReloadKey(component);

            if (entry.status === 'loading' && entry.loading)
            {
                // 重建键变化时取消旧加载重新解析
                if (entry.reloadKey !== key)
                {
                    entry.generation++;
                    entry.loading = false;
                }
                else
                {
                    continue;
                }
            }
            if (entry.runtime && entry.reloadKey === key)
            {
                syncLiveParams(entry);
                continue;
            }
            // 新增或重建键变化 → 解析资产地址后加载；失败后同一重建键不自动重试（等待组件变化）
            if (entry.status === 'error' && entry.reloadKey === key) continue;
            entry.reloadKey = key;
            entry.status = 'loading';
            entry.loading = false;
            entry.error = null;
            entry.generation++;
            const resolveGeneration = entry.generation;
            const wg = webgpu as WebGPU;

            void resolveUrl(fields.assetUrl).then((resolved) =>
            {
                if (disposed || entry!.generation !== resolveGeneration || entries.get(component) !== entry)
                {
                    return;
                }
                startLoad(entry!, wg, resolved, fields);
                markMutation();
            }).catch((err) =>
            {
                if (disposed || entry!.generation !== resolveGeneration || entries.get(component) !== entry) return;
                entry!.loading = false;
                entry!.status = 'error';
                entry!.error = err instanceof Error ? err.message : String(err);
                lastError = entry!.error;
                reportError(`[VirtualMeshViewport] 资产引用解析失败（${fields.assetUrl}）：`, err);
                markMutation();
            });
        }

        // 3) 更新相机 + 收集 pass
        const passEncoders: PassEncoder[] = [];

        for (const entry of entries.values())
        {
            if (entry.status !== 'active' || !entry.runtime || !entry.helperViewLogic) continue;
            if (!entry.component.enabled || !logicOrThrow(entry.entity).activeSelf)
            {
                releaseEntry(entry);
                continue;
            }
            syncLiveParams(entry);
            updateDerivedCamera(entry, mainCamera);
            let submit;
            try
            {
                submit = entry.helperViewLogic.submit;
            }
            catch (err)
            {
                entry.status = 'error';
                entry.error = err instanceof Error ? err.message : String(err);
                lastError = entry.error;
                reportError('[VirtualMeshViewport] 主视口虚拟几何提交求值失败：', err);
                releaseEntry(entry);
                continue;
            }
            const commandEncoders = submit.commandEncoders ?? [];
            let count = 0;
            for (const encoder of commandEncoders)
            {
                for (const pass of encoder.passEncoders ?? [])
                {
                    passEncoders.push(pass);
                    count++;
                }
            }
            entry.renderedFrames++;
            if (count > 0 && entry.runtime.getRenderedFrames() > 0)
            {
                // 轻量统计回读（节流）：供面板主视口区块展示
                const now = performance.now();
                // 注意：不在此处直接 readGpuStats（异步、会与预览控制器抢回读），留显式 API；
                // 这里仅缓存 memory/streaming 同步数据（每次读取成本低）
                entry.gpuStats = entry.gpuStats ?? null;
                if (!entry.statsBusy && now - entry.lastStatsAt > 1000)
                {
                    entry.lastStatsAt = now;
                }
            }
        }

        lastPassCount = passEncoders.length;
        lastPassTypes = passEncoders.map((p) => (p as { __type__?: string }).__type__ ?? 'pass');

        return passEncoders;
    }

    function getSnapshot(): VirtualMeshViewportSnapshot
    {
        const list: VirtualMeshViewportEntrySnapshot[] = [];

        for (const entry of entries.values())
        {
            const runtime = entry.runtime;
            const streamingStats = runtime ? safeCall(() => runtime.getStreamingStats(), null) : null;
            const memoryStats = runtime ? safeCall(() => runtime.getMemoryStats(), null) : null;
            const gpuStats = entry.gpuStats;

            list.push({
                component: entry.component,
                entity: entry.entity,
                entityName: entry.entity.name ?? '(未命名)',
                assetUrl: entry.component.asset?.assetUrl ?? '',
                resolvedAssetUrl: entry.resolvedAssetUrl,
                status: entry.status,
                error: entry.error,
                loadStats: runtime ? runtime.loadStats : null,
                memoryStats,
                streamingStats,
                gpuStats,
                modelScale: entry.component.modelScale ?? 1,
                errorThresholdPx: entry.component.errorThresholdPx ?? 1.0,
                debugMode: (entry.component.debugMode ?? 'shaded') as VirtualMeshDebugMode,
                mode: (entry.component.mode ?? 'virtual') as VirtualMeshRenderMode,
                occlusionCulling: entry.component.occlusionCulling !== false,
                visibilityBuffer: entry.component.visibilityBuffer === true,
                streaming: entry.component.streaming === true,
                passCount: entry.status === 'active' ? lastPassCount : 0,
                renderedFrames: entry.renderedFrames,
            });
        }

        return {
            webgpuAvailable,
            active: list.some((e) => e.status === 'active' && e.passCount > 0),
            entries: list,
            passCount: lastPassCount,
            passTypes: lastPassTypes.slice(),
            lastError,
        };
    }

    async function waitForComponent(component: VirtualMeshRenderer, timeoutMs = 30000): Promise<boolean>
    {
        const start = typeof performance !== 'undefined' ? performance.now() : Date.now();

        while (!disposed && (typeof performance !== 'undefined' ? performance.now() : Date.now()) - start <= timeoutMs)
        {
            const entry = entries.get(component);
            if (!entry) return false;
            if (entry.status === 'active' && entry.runtime) return true;
            if (entry.status === 'error') return false;
            if (entry.status === 'fallback' && !entry.loading && !entry.runtime) return false;
            await new Promise<void>((resolve) => setTimeout(resolve, 16));
        }

        return false;
    }

    function dispose(): void
    {
        if (disposed) return;
        disposed = true;
        for (const entry of entries.values()) releaseEntry(entry);
        entries.clear();
        lastPassCount = 0;
        lastPassTypes = [];
    }

    return {
        collectPassEncoders,
        getSnapshot,
        waitForComponent,
        dispose,
    };
}

/** 组件宿主对象（经 logic 读，缺省返回 null） */
function getComponentEntity(component: VirtualMeshRenderer): Object3D | null
{
    try
    {
        return (logicOrThrow(component).entity as Object3D | null) ?? null;
    }
    catch
    {
        return null;
    }
}

/** 相机组件宿主对象 */
function getCameraEntity(camera: Camera): Object3D | null
{
    try
    {
        return (logicOrThrow(camera).entity as Object3D | null) ?? null;
    }
    catch
    {
        return null;
    }
}

/** 组件数据 → 主视口场景数据（与面板/运行时共用映射；assetUrl 由调用方覆盖为解析后的运行期 URL） */
function createVirtualMeshSceneFromRendererForViewport(renderer: VirtualMeshRenderer): VirtualMeshScene
{
    // 延迟要求：createVirtualMeshSceneFromRenderer 在模块顶部未导入（避免循环依赖）；直接用 createVirtualMeshScene 映射
    // 注意这里用 raw 数据构造，调用方随后用 reactive 写入实时参数
    return {
        __type__: 'VirtualMeshScene',
        assetUrl: renderer.asset?.assetUrl ?? '',
        errorThresholdPx: renderer.errorThresholdPx ?? 1.0,
        modelScale: renderer.modelScale ?? 1,
        debugMode: (renderer.debugMode ?? 'shaded') as VirtualMeshDebugMode,
        mode: (renderer.mode ?? 'virtual') as VirtualMeshRenderMode,
        frustumCulling: renderer.frustumCulling ?? true,
        backfaceCulling: renderer.backfaceCulling ?? true,
        occlusionCulling: renderer.occlusionCulling ?? true,
        visibilityBuffer: renderer.visibilityBuffer ?? false,
        materialCount: renderer.materialCount ?? 1,
        revision: 0,
    };
}

function safeCall<T>(fn: () => T, fallback: T): T
{
    try
    {
        return fn();
    }
    catch
    {
        return fallback;
    }
}
