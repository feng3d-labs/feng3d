/**
 * 虚拟几何编辑器面板逻辑（视图在 `VirtualMeshView.vue`，M2 #1062 Phase A）。
 *
 * 面板职责：
 * - 资产：输入 `.vgm` / `.vgc` 地址加载，或选择本地文件（`blob:` URL）预览；从 `virtual-mesh/manifest.json`
 *   读取可用资产清单；提供「挂载到场景」把 `VirtualMeshRenderer` 组件挂到选中对象（无选中则新建对象）；
 * - 预览：`VirtualMeshPreviewController` 在面板画布内以 `View` + 共享/独立 WebGPU 设备渲染，
 *   参数调整实时生效（误差阈值 / 缩放 / 调试视图 / 剔除 / 遮挡 / VisBuffer / 材质槽 / 流式预算）；
 * - 数据：簇 / LOD / 页 / 显存 / 流式 / GPU 选中与剔除 / 诊断；
 * - 回退：关闭虚拟几何 / 资产失败 → 现有网格渲染；无 WebGPU → 明确提示；
 * - 选中联动：经 `useSelectionSync` 跟随选中对象上的 `VirtualMeshRenderer` 组件并同步参数。
 */
import { computed, onMounted, onUnmounted, reactive as vueReactive, ref, shallowRef, type Ref } from 'vue';
import {
    logicOrThrow,
    markMutation,
    reactive as f3dReactive,
    type Object3D,
} from 'feng3d';
import {
    createVirtualMeshAsset,
    createVirtualMeshRenderer,
    detectVirtualMeshAssetFormat,
    getVirtualMeshAssetDisplayName,
    validateVirtualMeshAsset,
    VIRTUAL_MESH_DEBUG_MODES,
    type VirtualMeshAsset,
    type VirtualMeshDebugMode,
    type VirtualMeshRenderer,
} from '@feng3d/virtual-mesh';
import {
    createDefaultPreviewParams,
    createVirtualMeshPreviewController,
    resolvePreviewAssetUrl,
    type VirtualMeshPreviewController,
    type VirtualMeshPreviewParams,
    type VirtualMeshPreviewSnapshot,
} from '../../feng3d/virtualMeshPreview';
import { useSelectionSync } from '../composables/useSelectionSync';
import { useI18n } from '../composables/useI18n';
import { useEditorStore } from '../stores/editorStore';
import type { AssetNode } from '../../ui/assets/AssetNode';

/** 默认虚拟几何资产地址（相对编辑器页面；dev 与 Pages 子路径部署同源有效） */
export const DEFAULT_VIRTUAL_MESH_ASSET_URL = 'virtual-mesh/citadel_128.vgm';

/** 面板暴露给自动化验收（`window.__vmEditor`）的接口 */
export interface VirtualMeshEditorDebugApi
{
    readonly panel: 'virtualMesh';
    readonly ready: () => Promise<boolean>;
    readonly getSnapshot: () => VirtualMeshPreviewSnapshot | null;
    readonly getPanelState: () => VirtualMeshPanelState;
    readonly loadAsset: (assetUrl: string, params?: VirtualMeshPreviewParams) => Promise<boolean>;
    readonly setParams: (params: VirtualMeshPreviewParams) => Promise<void>;
    readonly setEnabled: (enabled: boolean) => Promise<void>;
    readonly setDebugMode: (mode: VirtualMeshDebugMode) => Promise<void>;
    readonly setView: (name: string) => void;
    readonly setOrbit: (orbit: { theta?: number; phi?: number; radius?: number; target?: [number, number, number] }) => void;
    readonly requestRender: () => void;
    readonly mountToScene: () => VirtualMeshPanelState['mounted'];
    readonly reload: () => Promise<boolean>;
    readonly waitForConverged: () => Promise<boolean>;
    readonly getRuntime: () => ReturnType<VirtualMeshPreviewController['getRuntime']>;
    readonly getWebGPU: () => ReturnType<VirtualMeshPreviewController['getWebGPU']>;
}

/** 面板状态快照（自动化可读） */
export interface VirtualMeshPanelState
{
    readonly assetUrl: string;
    readonly resolvedAssetUrl: string;
    readonly params: VirtualMeshPreviewParams;
    readonly selectedComponent: VirtualMeshRenderer | null;
    readonly importedFileName: string | null;
    readonly assetOptions: readonly string[];
    readonly mounted: { readonly objectName: string; readonly componentType: string } | null;
}

/** 面板参数（Vue 响应式；workerCountChoice=-1 表示自动） */
export interface VirtualMeshPanelParams
{
    enabled: boolean;
    errorThresholdPx: number;
    modelScale: number;
    debugMode: VirtualMeshDebugMode;
    mode: 'virtual' | 'static';
    frustumCulling: boolean;
    backfaceCulling: boolean;
    occlusionCulling: boolean;
    visibilityBuffer: boolean;
    materialCount: number;
    streaming: boolean;
    memoryBudgetMB: number;
    feedbackMode: 'gpu' | 'cpu';
}

/**
 * 虚拟几何面板的组合式逻辑。
 *
 * @param canvasRef 预览画布模板引用
 */
export function useVirtualMeshPanel(canvasRef: Ref<HTMLCanvasElement | null>)
{
    const { t } = useI18n();
    const editorStore = useEditorStore();

    const assetUrlDraft = ref(DEFAULT_VIRTUAL_MESH_ASSET_URL);
    const params = vueReactive<VirtualMeshPanelParams>({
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
    });
    const workerCountChoice = ref(-1);
    const autoRotate = ref(false);
    const assetOptions = ref<string[]>([]);
    const importedFileName = ref<string | null>(null);
    const snapshot = shallowRef<VirtualMeshPreviewSnapshot | null>(null);
    const selectedComponent = shallowRef<VirtualMeshRenderer | null>(null);
    const mountedInfo = shallowRef<{ objectName: string; componentType: string } | null>(null);
    const feedbackMessage = ref('');

    const debugModes = VIRTUAL_MESH_DEBUG_MODES;
    const budgetOptions = [2, 4, 6, 8, 12, 16, 24, 32];
    const workerOptions = [
        { label: '自动', value: -1 },
        { label: '0（主线程）', value: 0 },
        { label: '2', value: 2 },
        { label: '4', value: 4 },
    ];

    let controller: VirtualMeshPreviewController | null = null;
    let disposed = false;
    let dragging = false;
    let dragButton = 0;
    let lastX = 0;
    let lastY = 0;

    const isLoading = computed(() => snapshot.value?.mode === 'loading');
    const previewMode = computed(() => snapshot.value?.mode ?? 'idle');
    const stats = computed(() => snapshot.value?.loadStats ?? null);
    const gpu = computed(() => snapshot.value?.gpuStats ?? null);
    const memory = computed(() => snapshot.value?.memoryStats ?? null);
    const streaming = computed(() => snapshot.value?.streamingStats ?? null);
    const diagnostics = computed(() => snapshot.value?.diagnostics ?? null);
    const canMount = computed(() => assetUrlDraft.value.trim() !== '');

    /** 收集预览参数（供控制器 / 组件共用） */
    function collectParams(): VirtualMeshPreviewParams
    {
        const workerCount = workerCountChoice.value < 0 ? undefined : workerCountChoice.value;

        return {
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
            ...(workerCount !== undefined ? { workerCount } : {}),
        };
    }

    function getPanelState(): VirtualMeshPanelState
    {
        return {
            assetUrl: assetUrlDraft.value,
            resolvedAssetUrl: resolvePreviewAssetUrl(assetUrlDraft.value),
            params: { ...collectParams() },
            selectedComponent: selectedComponent.value ? { ...selectedComponent.value } : null,
            importedFileName: importedFileName.value,
            assetOptions: assetOptions.value.slice(),
            mounted: mountedInfo.value,
        };
    }

    async function applyParams(): Promise<void>
    {
        if (!controller) return;
        await controller.updateParams(collectParams());
    }

    async function setParam<K extends keyof VirtualMeshPanelParams>(key: K, value: VirtualMeshPanelParams[K]): Promise<void>
    {
        params[key] = value;
        await applyParams();
    }

    async function loadAssetFromDraft(nextParams?: VirtualMeshPreviewParams): Promise<boolean>
    {
        if (!controller) return false;
        importedFileName.value = null;
        return controller.loadAsset(createVirtualMeshAsset({
            assetUrl: assetUrlDraft.value.trim(),
            format: detectVirtualMeshAssetFormat(assetUrlDraft.value.trim()),
        }), nextParams ?? collectParams());
    }

    async function reload(): Promise<boolean>
    {
        return loadAssetFromDraft();
    }

    /** 读取可用资产清单（`virtual-mesh/manifest.json`；缺失时静默保持默认） */
    async function loadManifest(): Promise<void>
    {
        try
        {
            const url = resolvePreviewAssetUrl('virtual-mesh/manifest.json');
            const response = await fetch(url, { cache: 'no-store' });

            if (!response.ok) return;
            const payload = await response.json() as { assets?: unknown };

            if (Array.isArray(payload.assets))
            {
                const assets = payload.assets.filter((a): a is string => typeof a === 'string');
                assetOptions.value = assets.map((name) => `virtual-mesh/${name}`);

                if (assets.length > 0 && !assetOptions.value.includes(assetUrlDraft.value))
                {
                    assetUrlDraft.value = assetOptions.value[0];
                }
            }
        }
        catch
        {
            // 清单不可用不影响手动输入地址 / 本地导入
        }
    }

    function onSelectAssetOption(value: string): void
    {
        assetUrlDraft.value = value;
    }

    /** 本地文件导入（仅用于预览；写入项目资源走 `tools/vgm-offline/virtual-mesh-import.mjs`） */
    async function onLocalFileSelected(event: Event): Promise<void>
    {
        const input = event.target as HTMLInputElement;
        const file = input.files?.[0];

        if (!file || !controller) return;
        try
        {
            const buffer = await file.arrayBuffer();
            const blobUrl = URL.createObjectURL(new Blob([buffer]));
            const asset = createVirtualMeshAsset({
                assetUrl: blobUrl,
                format: detectVirtualMeshAssetFormat(file.name),
                name: file.name,
                sourceBytes: buffer.byteLength,
            });

            importedFileName.value = file.name;
            assetUrlDraft.value = blobUrl;
            feedbackMessage.value = `已导入本地文件 ${file.name}（${buffer.byteLength} B，仅预览；写入项目请用导入脚本）`;
            await controller.loadAsset(asset, collectParams());
        }
        catch (err)
        {
            feedbackMessage.value = `本地文件读取失败：${err instanceof Error ? err.message : String(err)}`;
        }
        finally
        {
            input.value = '';
        }
    }

    /** 将当前面板参数构造成组件并挂到选中对象（无选中则新建 VirtualMesh 对象） */
    function mountToScene(): { objectName: string; componentType: string } | null
    {
        const assetUrl = assetUrlDraft.value.trim();

        if (assetUrl === '')
        {
            feedbackMessage.value = '资产地址为空，无法挂载';
            return null;
        }
        const baseAsset = createVirtualMeshAsset({
            assetUrl,
            format: detectVirtualMeshAssetFormat(assetUrl),
            ...(importedFileName.value ? { name: importedFileName.value } : {}),
        });
        const workerCount = workerCountChoice.value < 0 ? undefined : workerCountChoice.value;
        const component = createVirtualMeshRenderer({
            asset: baseAsset,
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
            ...(workerCount !== undefined ? { workerCount } : {}),
        });

        const target = editorStore.selectedObject3Ds[0] as Object3D | undefined;
        let host: Object3D;

        if (target)
        {
            host = target;
            const targetLogic = logicOrThrow(host);

            // 取组件列表（EntityLogic 已预填 components 数组），替换/追加 VirtualMeshRenderer
            const r_components = f3dReactive(host).components as unknown as unknown[];

            void targetLogic;
            const index = r_components.findIndex((c) => (c as { __type__?: string })?.__type__ === 'VirtualMeshRenderer');

            if (index >= 0) r_components.splice(index, 1, component);
            else r_components.push(component);
        }
        else
        {
            const scene = editorStore.gameScene;
            const sceneEntity = scene ? logicOrThrow(scene).entity as Object3D | null : null;

            if (!sceneEntity) throw new Error('当前没有场景，无法挂载虚拟几何组件');
            host = {
                __type__: 'Object3D',
                name: 'VirtualMesh',
                components: [component],
            } as unknown as Object3D;
            logicOrThrow(sceneEntity);
            (f3dReactive(sceneEntity).children as unknown as Object3D[]).push(host);
            logicOrThrow(host);
        }
        editorStore.selectObject(host);
        selectedComponent.value = component;
        mountedInfo.value = { objectName: host.name ?? '(未命名)', componentType: 'VirtualMeshRenderer' };
        markMutation();
        feedbackMessage.value = `已挂载 VirtualMeshRenderer 到「${host.name ?? '(未命名)'}」`;

        return mountedInfo.value;
    }

    /** 从选中的组件同步面板参数并加载预览 */
    async function syncFromSelectedComponent(component: VirtualMeshRenderer | null): Promise<void>
    {
        selectedComponent.value = component;

        if (!component || !controller) return;
        const nextAsset = component.asset;

        assetUrlDraft.value = nextAsset?.assetUrl ?? '';
        importedFileName.value = null;
        params.enabled = component.enabled !== false;
        params.errorThresholdPx = component.errorThresholdPx ?? 1.0;
        params.modelScale = component.modelScale ?? 1;
        params.debugMode = component.debugMode ?? 'shaded';
        params.mode = component.mode ?? 'virtual';
        params.frustumCulling = component.frustumCulling ?? true;
        params.backfaceCulling = component.backfaceCulling ?? true;
        params.occlusionCulling = component.occlusionCulling ?? true;
        params.visibilityBuffer = component.visibilityBuffer ?? false;
        params.materialCount = component.materialCount ?? 1;
        params.streaming = component.streaming ?? false;
        params.memoryBudgetMB = component.memoryBudgetMB ?? 8;
        params.feedbackMode = component.feedbackMode ?? 'gpu';
        workerCountChoice.value = component.workerCount === undefined ? -1 : component.workerCount;

        // `loadRenderer` 会合并组件上的参数与回退几何/材质
        await controller.loadRenderer(component);
    }

    /** 读取选中对象上的 VirtualMeshRenderer 组件 */
    function findRendererComponent(selected: readonly (Object3D | AssetNode)[]): VirtualMeshRenderer | null
    {
        for (const item of selected)
        {
            if (!item || typeof item !== 'object') continue;
            const data = item as Object3D;

            if (!Array.isArray(data.components)) continue;
            const component = data.components.find((c) => (c as { __type__?: string })?.__type__ === 'VirtualMeshRenderer') as VirtualMeshRenderer | undefined;

            if (component) return component;
        }

        return null;
    }

    useSelectionSync((selected) =>
    {
        const component = findRendererComponent(selected);

        if (component !== selectedComponent.value)
        {
            void syncFromSelectedComponent(component);
        }
    });

    // ---- 画布交互：拖拽旋转 / 滚轮缩放 ----
    function onPointerDown(ev: PointerEvent): void
    {
        if (!canvasRef.value || !controller) return;
        dragging = true;
        dragButton = ev.button;
        lastX = ev.clientX;
        lastY = ev.clientY;
        canvasRef.value.setPointerCapture(ev.pointerId);
    }

    function onPointerUp(ev: PointerEvent): void
    {
        dragging = false;
        if (canvasRef.value?.hasPointerCapture(ev.pointerId)) canvasRef.value.releasePointerCapture(ev.pointerId);
    }

    function onPointerMove(ev: PointerEvent): void
    {
        if (!dragging || !controller) return;
        const dx = ev.clientX - lastX;
        const dy = ev.clientY - lastY;

        lastX = ev.clientX;
        lastY = ev.clientY;
        const orbit = snapshot.value?.orbit ?? { theta: 0.65, phi: 1.18, radius: 14, target: [0, 0, 0] as [number, number, number] };

        if (dragButton === 2 || ev.shiftKey)
        {
            const rightX = Math.cos(orbit.theta);
            const rightZ = -Math.sin(orbit.theta);
            const upY = Math.cos(orbit.phi);
            const scale = orbit.radius * 0.0016;
            const target: [number, number, number] = [
                orbit.target[0] - rightX * dx * scale,
                orbit.target[1] + upY * dy * scale,
                orbit.target[2] - rightZ * dx * scale,
            ];

            controller.setOrbit({ target });
        }
        else
        {
            controller.setOrbit({
                theta: orbit.theta - dx * 0.006,
                phi: Math.min(Math.PI - 0.12, Math.max(0.12, orbit.phi - dy * 0.006)),
            });
        }
    }

    function onWheel(ev: WheelEvent): void
    {
        if (!controller) return;
        ev.preventDefault();
        const orbit = snapshot.value?.orbit;

        controller.setOrbit({ radius: Math.max(0.05, (orbit?.radius ?? 14) * Math.exp(ev.deltaY * 0.0012)) });
    }

    function onContextMenu(ev: Event): void
    {
        ev.preventDefault();
    }

    function applyViewPreset(name: string): void
    {
        controller?.setViewPreset(name);
    }

    function toggleAutoRotate(): void
    {
        autoRotate.value = !autoRotate.value;
        controller?.setAutoRotate(autoRotate.value);
    }

    function requestRender(): void
    {
        controller?.requestRender();
    }

    function exposeDebugApi(): void
    {
        const api: VirtualMeshEditorDebugApi = {
            panel: 'virtualMesh',
            ready: async () => controller?.waitForReady() ?? false,
            getSnapshot: () => controller?.getSnapshot() ?? null,
            getPanelState,
            loadAsset: async (assetUrl, nextParams) =>
            {
                assetUrlDraft.value = assetUrl;
                if (nextParams)
                {
                    const { workerCount, ...rest } = nextParams;

                    Object.assign(params, rest);
                    if (workerCount !== undefined) workerCountChoice.value = workerCount;
                }
                return controller?.loadAsset(createVirtualMeshAsset({
                    assetUrl,
                    format: detectVirtualMeshAssetFormat(assetUrl),
                }), collectParams()) ?? false;
            },
            setParams: async (nextParams) =>
            {
                const { workerCount, ...rest } = nextParams;

                Object.assign(params, rest);
                if (workerCount !== undefined) workerCountChoice.value = workerCount;
                await applyParams();
            },
            setEnabled: async (enabled) => { await setParam('enabled', enabled); },
            setDebugMode: async (mode) => { await setParam('debugMode', mode); },
            setView: (name) => applyViewPreset(name),
            setOrbit: (orbit) => controller?.setOrbit(orbit),
            requestRender,
            mountToScene,
            reload,
            waitForConverged: async () => controller?.waitForConverged() ?? false,
            getRuntime: () => controller?.getRuntime() ?? null,
            getWebGPU: () => controller?.getWebGPU() ?? null,
        };

        (window as unknown as { __vmEditor?: VirtualMeshEditorDebugApi }).__vmEditor = api;
    }

    onMounted(async () =>
    {
        const canvas = canvasRef.value;

        if (!canvas) return;
        canvas.width = Math.max(1, canvas.clientWidth || 640);
        canvas.height = Math.max(1, canvas.clientHeight || 360);
        canvas.addEventListener('pointerdown', onPointerDown);
        canvas.addEventListener('pointerup', onPointerUp);
        canvas.addEventListener('pointermove', onPointerMove);
        canvas.addEventListener('wheel', onWheel, { passive: false });
        canvas.addEventListener('contextmenu', onContextMenu);

        const simulateNoWebGpu = new URLSearchParams(location.search).get('vm-nowebgpu') === '1';

        controller = createVirtualMeshPreviewController({
            canvas,
            simulateNoWebGpu,
            initialParams: collectParams(),
            onSnapshot: (next) =>
            {
                if (!disposed) snapshot.value = next;
            },
        });
        exposeDebugApi();
        await loadManifest();
        const assetUrl = new URLSearchParams(location.search).get('vmAsset') ?? assetUrlDraft.value;

        assetUrlDraft.value = assetUrl;
        await controller.loadAsset(assetUrl, collectParams());
    });

    onUnmounted(() =>
    {
        disposed = true;
        const canvas = canvasRef.value;

        if (canvas)
        {
            canvas.removeEventListener('pointerdown', onPointerDown);
            canvas.removeEventListener('pointerup', onPointerUp);
            canvas.removeEventListener('pointermove', onPointerMove);
            canvas.removeEventListener('wheel', onWheel);
            canvas.removeEventListener('contextmenu', onContextMenu);
        }
        controller?.dispose();
        controller = null;
        const w = window as unknown as { __vmEditor?: VirtualMeshEditorDebugApi };
        if (w.__vmEditor?.panel === 'virtualMesh') delete w.__vmEditor;
    });

    return {
        t,
        assetUrlDraft,
        params,
        workerCountChoice,
        autoRotate,
        assetOptions,
        importedFileName,
        snapshot,
        selectedComponent,
        mountedInfo,
        feedbackMessage,
        debugModes,
        budgetOptions,
        workerOptions,
        isLoading,
        previewMode,
        stats,
        gpu,
        memory,
        streaming,
        diagnostics,
        canMount,
        loadAssetFromDraft,
        reload,
        applyParams,
        setParam,
        onSelectAssetOption,
        onLocalFileSelected,
        mountToScene,
        applyViewPreset,
        toggleAutoRotate,
        requestRender,
        validateVirtualMeshAsset,
        getVirtualMeshAssetDisplayName,
    };
}

/** 供调试/面板使用的默认参数类型保持可读 */
export { createDefaultPreviewParams };
