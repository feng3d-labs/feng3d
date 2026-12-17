/**
 * 虚拟几何场景组件（M2 #1062 Phase A）。
 *
 * `VirtualMeshRenderer` 是纯数据组件：继承 `Renderable`，其 `geometry` / `material` 作为
 * 「关闭虚拟几何 / 无 WebGPU / 虚拟几何不可用」时的现有网格渲染回退；虚拟几何参数映射到
 * `VirtualMeshScene` 供运行时与编辑器面板消费。
 *
 * 注册方式与核心组件一致：模块顶层 `registerLogic` + `registerComponentType` 同步登记
 * （导入 `@feng3d/virtual-mesh` 即完成注册；不依赖编辑器才能使用）。
 */
import {
    box3ApplyMatrix,
    box3Clone,
    box3Init,
    createRenderableLogicBase,
    logicOrThrow as getLogicOrThrow,
    registerComponentType,
    Renderable,
    type Box3,
    type Geometrys,
    type Materials,
    type RenderableLogic,
} from 'feng3d';
import { computed, reactive, registerLogic, UnReadonly, type Computed } from '@feng3d/reactivity';
import {
    createVirtualMeshAsset,
    type VirtualMeshAsset,
} from './VirtualMeshAsset';
import {
    createVirtualMeshScene,
    type VirtualMeshDebugMode,
    type VirtualMeshRenderMode,
    type VirtualMeshScene,
} from './VirtualMeshScene';

declare module 'feng3d'
{
    export interface ComponentMap
    {
        VirtualMeshRenderer: VirtualMeshRenderer;
    }
}

declare module '@feng3d/reactivity'
{
    interface LogicMap
    {
        VirtualMeshRenderer: VirtualMeshRendererLogic;
    }
}

/**
 * 虚拟几何渲染组件（纯数据接口）。
 *
 * 参数在组件上可选、由 Logic 工厂补默认（AGENTS.md §11.5），因此场景字面量可以只写
 * `{ __type__: 'VirtualMeshRenderer', asset: { __type__: 'VirtualMeshAsset', assetUrl: '...' } }`。
 * `geometry` / `material` 是回退网格（缺省时由 Renderable 回退到 CubeGeometry + StandardMaterial）。
 */
export interface VirtualMeshRenderer extends Renderable
{
    /** 类型字面量 */
    readonly __type__: 'VirtualMeshRenderer';

    /** 虚拟几何资产（引用 `.vgm` / `.vgc` 相对路径或 URL + 可选元数据） */
    readonly asset: VirtualMeshAsset;

    /** 虚拟几何总开关：`false` 时关闭虚拟几何并走回退网格渲染（默认 `true`） */
    readonly enabled?: boolean;

    /** 屏幕误差阈值（像素，默认 1.0） */
    readonly errorThresholdPx?: number;

    /** 模型缩放（默认 1） */
    readonly modelScale?: number;

    /** 调试视图（默认 `shaded`） */
    readonly debugMode?: VirtualMeshDebugMode;

    /** 渲染模式（`virtual` 虚拟几何 / `static` 静态基线；默认 `virtual`） */
    readonly mode?: VirtualMeshRenderMode;

    /** 视锥剔除开关（默认 `true`） */
    readonly frustumCulling?: boolean;

    /** 法线锥背面剔除开关（默认 `true`） */
    readonly backfaceCulling?: boolean;

    /** Hi-Z 两阶段遮挡剔除开关（默认 `true`） */
    readonly occlusionCulling?: boolean;

    /** Visibility Buffer + 8×8 tile 延迟解析开关（默认 `false`） */
    readonly visibilityBuffer?: boolean;

    /** 延迟材质解析材质槽数量（默认 1） */
    readonly materialCount?: number;

    /** 流式加载开关（HTTP Range + Worker + 页池；默认 `false`） */
    readonly streaming?: boolean;

    /** 页池显存预算（MB，默认 8） */
    readonly memoryBudgetMB?: number;

    /** Worker 解码池大小（0 = 主线程；缺省自动） */
    readonly workerCount?: number;

    /** feedback 驱动模式（`gpu` 默认 / `cpu`） */
    readonly feedbackMode?: 'gpu' | 'cpu';
}

/** 虚拟几何组件 Logic：复用 RenderableLogic（回退网格渲染）并派生 `VirtualMeshScene`。 */
export interface VirtualMeshRendererLogic extends RenderableLogic
{
    /** 虚拟几何资产（原始数据） */
    readonly asset: VirtualMeshAsset;

    /**
     * 由组件字段派生的 `VirtualMeshScene`（computed；字段变化自动失效）。
     * 供编辑器面板预览、运行时与序列化校验共用同一套映射。
     */
    readonly virtualMeshScene: Computed<VirtualMeshScene>;

    /** 虚拟几何是否启用（`enabled !== false` 且资产地址非空） */
    readonly virtualMeshEnabled: boolean;

    /** 是否处于回退网格渲染（`enabled === false`） */
    readonly fallbackActive: boolean;
}

/**
 * 组件字段 → `VirtualMeshScene` 纯数据映射（与 `VirtualMeshRenderer` 字段一一对应）。
 *
 * @param renderer 组件数据（缺失字段按默认值补全）
 * @param revision 变更版本号（运行时按需提交用）
 */
export function createVirtualMeshSceneFromRenderer(renderer: VirtualMeshRenderer, revision = 0): VirtualMeshScene
{
    return createVirtualMeshScene({
        assetUrl: renderer.asset?.assetUrl ?? '',
        errorThresholdPx: renderer.errorThresholdPx ?? 1.0,
        modelScale: renderer.modelScale ?? 1,
        debugMode: renderer.debugMode ?? 'shaded',
        mode: renderer.mode ?? 'virtual',
        frustumCulling: renderer.frustumCulling ?? true,
        backfaceCulling: renderer.backfaceCulling ?? true,
        occlusionCulling: renderer.occlusionCulling ?? true,
        visibilityBuffer: renderer.visibilityBuffer ?? false,
        materialCount: renderer.materialCount ?? 1,
        revision,
    });
}

/**
 * 虚拟几何组件运行时附加状态（#1062 Phase B，编辑器主视口用）。
 *
 * 引擎/组件层不直接依赖编辑器：由主视口控制器在运行时加载成功后调用
 * {@link setVirtualMeshFallbackSuppressed} 隐藏回退网格，并可选注入资产真实包围盒
 * （{@link setVirtualMeshRendererRuntimeBounds}）供拾取/聚焦使用。
 * 状态放在 lazy-init 的闭包容器里（R2：模块顶层不创建缓存），用响应式版本号驱动 computed 失效。
 */
interface VirtualMeshRuntimeAttachState
{
    version: number;
}

let runtimeAttachState: VirtualMeshRuntimeAttachState | null = null;
let fallbackSuppressedSet: WeakSet<VirtualMeshRenderer> | null = null;
let runtimeBoundsMap: WeakMap<VirtualMeshRenderer, VirtualMeshRuntimeBounds> | null = null;

function getRuntimeAttachState(): VirtualMeshRuntimeAttachState
{
    if (!runtimeAttachState) runtimeAttachState = { version: 0 };

    return runtimeAttachState;
}

function getFallbackSuppressedSet(): WeakSet<VirtualMeshRenderer>
{
    if (!fallbackSuppressedSet) fallbackSuppressedSet = new WeakSet();

    return fallbackSuppressedSet;
}

function getRuntimeBoundsMap(): WeakMap<VirtualMeshRenderer, VirtualMeshRuntimeBounds>
{
    if (!runtimeBoundsMap) runtimeBoundsMap = new WeakMap();

    return runtimeBoundsMap;
}

function bumpRuntimeAttachState(): void
{
    const state = getRuntimeAttachState();

    reactive(state).version = state.version + 1;
}

/**
 * 设置/清除「回退网格抑制」：主视口虚拟几何运行时成功接管渲染时抑制回退网格，
 * 关闭/失败/无 WebGPU 时清除以回退到现有 `MeshRenderer`/ForwardRenderer 路径。
 *
 * @param renderer 组件数据
 * @param suppressed 是否由虚拟几何接管（true 隐藏回退网格）
 */
export function setVirtualMeshFallbackSuppressed(renderer: VirtualMeshRenderer, suppressed: boolean): void
{
    const set = getFallbackSuppressedSet();
    const current = set.has(renderer);

    if (current === suppressed) return;
    if (suppressed) set.add(renderer);
    else set.delete(renderer);
    bumpRuntimeAttachState();
}

/** 回退网格是否被虚拟几何接管抑制（未设置时 false） */
export function isVirtualMeshFallbackSuppressed(renderer: VirtualMeshRenderer): boolean
{
    return getFallbackSuppressedSet().has(renderer);
}

/** 资产真实包围盒（局部空间，组件 `modelScale` 之外的原始 AABB） */
export interface VirtualMeshRuntimeBounds
{
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
}

/**
 * 注入/清除组件运行时资产包围盒（模型局部空间，供 `selfLocalBounds`/`selfWorldBounds`、
 * 相机聚焦与拾取使用；缺省回退到回退几何的包围盒）。
 *
 * @param renderer 组件数据
 * @param bounds 资产 AABB；null 清除
 */
export function setVirtualMeshRendererRuntimeBounds(renderer: VirtualMeshRenderer, bounds: VirtualMeshRuntimeBounds | null): void
{
    const map = getRuntimeBoundsMap();
    const previous = map.get(renderer);

    if (bounds === null)
    {
        if (!previous) return;
        map.delete(renderer);
        bumpRuntimeAttachState();

        return;
    }
    if (previous
        && previous.min[0] === bounds.min[0] && previous.min[1] === bounds.min[1] && previous.min[2] === bounds.min[2]
        && previous.max[0] === bounds.max[0] && previous.max[1] === bounds.max[1] && previous.max[2] === bounds.max[2]) return;
    map.set(renderer, {
        min: [bounds.min[0], bounds.min[1], bounds.min[2]],
        max: [bounds.max[0], bounds.max[1], bounds.max[2]],
    });
    bumpRuntimeAttachState();
}

/** 读取组件当前注入的资产包围盒（未注入返回 null） */
export function getVirtualMeshRendererRuntimeBounds(renderer: VirtualMeshRenderer): VirtualMeshRuntimeBounds | null
{
    return getRuntimeBoundsMap().get(renderer) ?? null;
}

/** 默认回退几何（虚拟几何关闭/不可用时走现有网格渲染：CubeGeometry） */
export function createVirtualMeshFallbackGeometry(): Geometrys
{
    return { __type__: 'CubeGeometry' };
}

/** 默认回退材质（StandardMaterial；与模板场景默认材质一致） */
export function createVirtualMeshFallbackMaterial(): Materials
{
    return {
        __type__: 'StandardMaterial',
        uniforms: {
            u_diffuse: { __type__: 'Color4', r: 0.55, g: 0.65, b: 0.8, a: 1 },
        },
    };
}

/**
 * 创建虚拟几何渲染组件纯数据（补默认参数与回退网格几何/材质）。
 *
 * 回退 `geometry` / `material` 显式写入组件数据：一是「关闭虚拟几何」时场景可直接走
 * 现有 `MeshRenderer`/ForwardRenderer 渲染链；二是引擎阴影收集（`Scene.getPickByDirectionalLight`）
 * 会直接读取 `renderable.material`（缺省 `undefined` 会在阴影 Pass 抛错），显式回退材质同时兜住该约束。
 *
 * @param options 组件参数（`asset` 缺省时创建一个空地址资产描述）
 */
export function createVirtualMeshRenderer(options: Partial<Omit<VirtualMeshRenderer, '__type__'>> = {}): VirtualMeshRenderer
{
    const asset = options.asset ?? createVirtualMeshAsset();
    const renderer: VirtualMeshRenderer = {
        __type__: 'VirtualMeshRenderer',
        asset,
        enabled: options.enabled ?? true,
        errorThresholdPx: options.errorThresholdPx ?? 1.0,
        modelScale: options.modelScale ?? 1,
        debugMode: options.debugMode ?? 'shaded',
        mode: options.mode ?? 'virtual',
        frustumCulling: options.frustumCulling ?? true,
        backfaceCulling: options.backfaceCulling ?? true,
        occlusionCulling: options.occlusionCulling ?? true,
        visibilityBuffer: options.visibilityBuffer ?? false,
        materialCount: options.materialCount ?? 1,
        streaming: options.streaming ?? false,
        memoryBudgetMB: options.memoryBudgetMB ?? 8,
        ...(options.workerCount !== undefined ? { workerCount: options.workerCount } : {}),
        feedbackMode: options.feedbackMode ?? 'gpu',
        geometry: options.geometry ?? createVirtualMeshFallbackGeometry(),
        material: options.material ?? createVirtualMeshFallbackMaterial(),
        ...(options.castShadows !== undefined ? { castShadows: options.castShadows } : {}),
        ...(options.receiveShadows !== undefined ? { receiveShadows: options.receiveShadows } : {}),
        ...(options.renderWhenLoaded !== undefined ? { renderWhenLoaded: options.renderWhenLoaded } : {}),
        ...(options.morphWeights !== undefined ? { morphWeights: options.morphWeights } : {}),
    };

    return renderer;
}

/**
 * 工厂函数：VirtualMeshRendererLogic 的唯一创建入口（registerLogic 注册它）。
 *
 * @param data 组件数据（raw）
 */
export function virtualMeshRendererLogic(data: VirtualMeshRenderer): VirtualMeshRendererLogic
{
    // §11.5：可选字段默认值由工厂补全（写入 raw 数据，供序列化与面板读取）
    const writable = data as UnReadonly<VirtualMeshRenderer>;
    if (writable.enabled === undefined) writable.enabled = true;
    if (writable.errorThresholdPx === undefined) writable.errorThresholdPx = 1.0;
    if (writable.modelScale === undefined) writable.modelScale = 1;
    if (writable.debugMode === undefined) writable.debugMode = 'shaded';
    if (writable.mode === undefined) writable.mode = 'virtual';
    if (writable.frustumCulling === undefined) writable.frustumCulling = true;
    if (writable.backfaceCulling === undefined) writable.backfaceCulling = true;
    if (writable.occlusionCulling === undefined) writable.occlusionCulling = true;
    if (writable.visibilityBuffer === undefined) writable.visibilityBuffer = false;
    if (writable.materialCount === undefined) writable.materialCount = 1;
    if (writable.streaming === undefined) writable.streaming = false;
    if (writable.memoryBudgetMB === undefined) writable.memoryBudgetMB = 8;
    if (writable.feedbackMode === undefined) writable.feedbackMode = 'gpu';
    if (writable.asset === undefined || writable.asset === null) writable.asset = createVirtualMeshAsset({ assetUrl: '' });
    // 回退网格几何/材质：引擎阴影收集按 `model.material` 读取材质（缺省会抛错），必须显式补齐
    if (writable.geometry === undefined || writable.geometry === null) writable.geometry = createVirtualMeshFallbackGeometry();
    if (writable.material === undefined || writable.material === null) writable.material = createVirtualMeshFallbackMaterial();

    const { members } = createRenderableLogicBase(data);

    const virtualMeshScene = computed<VirtualMeshScene>(() =>
    {
        // 读取响应式代理建立依赖：任一参数变化时派生场景数据自动更新
        const r_renderer = reactive(data) as unknown as VirtualMeshRenderer;

        return createVirtualMeshSceneFromRenderer(r_renderer);
    });

    // 回退网格可见性：被主视口虚拟几何接管（抑制）时隐藏回退网格；`enabled=false` 是「关闭虚拟几何
    // 走回退网格」的开关，不应把回退网格一起隐藏——因此只按节点 activeSelf 与抑制状态判定。
    // 读响应式版本号建立依赖，抑制开关变化即失效。
    const isVisibleAndEnabled = computed<boolean>(() =>
    {
        const state = getRuntimeAttachState();
        const r_state = reactive(state);

        void r_state.version;
        const entity = members.entity;

        if (!entity) return false;

        return getLogicOrThrow(entity).activeSelf && !isVirtualMeshFallbackSuppressed(data);
    });

    // 包围盒：注入运行时资产 AABB 后替代回退几何包围盒（局部空间；世界空间按宿主变换换算）
    const baseSelfLocalBounds = members.selfLocalBounds;
    const selfLocalBounds = computed<Box3>(() =>
    {
        const state = getRuntimeAttachState();
        const r_state = reactive(state);

        void r_state.version;
        const bounds = getVirtualMeshRendererRuntimeBounds(data);

        if (!bounds) return baseSelfLocalBounds.value;

        return {
            __type__: 'Box3',
            ...box3Init(
                { x: bounds.min[0], y: bounds.min[1], z: bounds.min[2] },
                { x: bounds.max[0], y: bounds.max[1], z: bounds.max[2] },
            ),
        };
    });
    const selfWorldBounds = computed<Box3>(() =>
    {
        const worldBounds: Box3 = { __type__: 'Box3', ...box3Clone(selfLocalBounds.value) };
        const entity = members.entity;

        if (entity)
        {
            box3ApplyMatrix(worldBounds, getLogicOrThrow(entity).local2world, worldBounds);
        }

        return worldBounds;
    });

    const logic: VirtualMeshRendererLogic = {
        get component() { return members.component; },
        get entity() { return members.entity; },
        get isVisibleAndEnabled() { return isVisibleAndEnabled; },
        get lightPicker() { return members.lightPicker; },
        get renderObject() { return members.renderObject; },
        get selfLocalBounds() { return selfLocalBounds; },
        get selfWorldBounds() { return selfWorldBounds; },
        get isLoaded() { return members.isLoaded; },
        get asset() { return reactive(data).asset as VirtualMeshAsset; },
        get virtualMeshScene() { return virtualMeshScene; },
        get virtualMeshEnabled()
        {
            const r_renderer = reactive(data);

            return r_renderer.enabled !== false && typeof r_renderer.asset?.assetUrl === 'string' && r_renderer.asset.assetUrl.trim() !== '';
        },
        get fallbackActive() { return reactive(data).enabled === false; },
        baseBeforeRender(renderObject) { members.baseBeforeRender(renderObject); },
        beforeRender(renderObject) { members.beforeRender(renderObject); },
        init(object3D) { members.init(object3D); },
        update(interval) { members.update(interval); },
        localRayIntersection(localRay) { return members.localRayIntersection(localRay); },
        worldRayIntersection(worldRay) { return members.worldRayIntersection(worldRay); },
        dispose() { members.dispose(); },
    };

    return logic;
}

// 注册到分发与组件登记表（与核心组件、Canvas/CanvasRenderer 同一模式）
registerLogic('VirtualMeshRenderer', virtualMeshRendererLogic);
registerComponentType('VirtualMeshRenderer', { baseTypes: ['Renderable'] });
