/**
 * #1065 Phase B —— 虚拟几何编辑器面板组合式逻辑（`VirtualMeshView.ts`，#1062 Phase A）：
 * 通过 mock Vue 生命周期钩子 + 预览控制器/选中同步/编辑器 store，在 Node 环境覆盖面板控制面：
 * - onMounted：画布初始化/事件监听/查询参数（vmAsset、vm-nowebgpu）/清单抓取（成功/失败/缺失字段）；
 * - 调试 API（window.__vmEditor）：快照、加载/参数/开关/调试视图/视角/轨道/挂载/重载/收敛/运行时/设备；
 * - 本地文件选择（blob URL/错误/清空 input）、挂载到选中对象/新建对象/无场景/空地址；
 * - 选中联动（findRendererComponent / 参数同步 / 相同组件不重复加载）；
 * - 鼠标拖拽旋转/右键平移/滚轮缩放/右键菜单/自动旋转/视角预设；
 * - 卸载：事件解绑、controller.dispose、删除调试 API、快照回调失效。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ref, shallowRef } from 'vue';
import {
    createVirtualMeshAsset,
    createVirtualMeshRenderer,
    type VirtualMeshRenderer,
} from '@feng3d/virtual-mesh';

const hoisted = vi.hoisted(() =>
{
    const state: Record<string, any> = {
        mountedCallbacks: [],
        unmountedCallbacks: [],
        selectionCallback: null,
        controllerOptions: null,
        controllerCallbacks: [],
        controllerCalls: [],
        fakeController: null,
        editorStore: null,
    };

    state.fakeController = {
        snapshot: {
            mode: 'idle',
            status: '空闲',
            error: null,
            fallbackReason: null,
            assetUrl: '',
            assetName: null,
            params: {},
            frame: 0,
            renderedFrames: 0,
            submitCount: 0,
            canvasSize: [640, 360],
            orbit: { theta: 0.65, phi: 1.18, radius: 14, target: [0, 0, 0] },
            autoRotate: false,
            loadStats: null,
            gpuStats: null,
            memoryStats: null,
            streamingStats: null,
            diagnostics: { validationErrors: [], lastReadbackError: null },
        },
        loadAsset: vi.fn(async (asset: any, params: any) =>
        {
            state.controllerCalls.push({ method: 'loadAsset', asset, params });

            return true;
        }),
        loadRenderer: vi.fn(async (renderer: any) =>
        {
            state.controllerCalls.push({ method: 'loadRenderer', renderer });

            return true;
        }),
        updateParams: vi.fn(async (params: any) =>
        {
            state.controllerCalls.push({ method: 'updateParams', params });
        }),
        setOrbit: vi.fn((orbit: any) => { state.controllerCalls.push({ method: 'setOrbit', orbit }); }),
        setViewPreset: vi.fn((name: string) => { state.controllerCalls.push({ method: 'setViewPreset', name }); }),
        setAutoRotate: vi.fn((on: boolean) => { state.controllerCalls.push({ method: 'setAutoRotate', on }); }),
        requestRender: vi.fn(() => { state.controllerCalls.push({ method: 'requestRender' }); }),
        getSnapshot: vi.fn(() => state.fakeController.snapshot),
        waitForReady: vi.fn(async () => true),
        waitForConverged: vi.fn(async () => true),
        getRuntime: vi.fn(() => ({ runtimeId: 1 })),
        getWebGPU: vi.fn(() => ({ webgpuId: 1 })),
        dispose: vi.fn(() => { state.controllerCalls.push({ method: 'dispose' }); }),
    };

    return state;
});

vi.mock('vue', async (importOriginal) =>
{
    const actual = await importOriginal<Record<string, any>>();

    return {
        ...actual,
        onMounted: (fn: () => unknown) => { hoisted.mountedCallbacks.push(fn); },
        onUnmounted: (fn: () => unknown) => { hoisted.unmountedCallbacks.push(fn); },
    };
});

vi.mock('../src/feng3d/virtualMeshPreview', async (importOriginal) =>
{
    const actual = await importOriginal<Record<string, any>>();

    return {
        ...actual,
        createVirtualMeshPreviewController: (options: any) =>
        {
            hoisted.controllerOptions = options;
            hoisted.controllerCallbacks.push(options.onSnapshot);
            // 用 options.initialParams 初始化快照参数，便于断言
            hoisted.fakeController.snapshot = {
                ...hoisted.fakeController.snapshot,
                params: { ...options.initialParams },
            };

            return hoisted.fakeController;
        },
    };
});

vi.mock('../src/vue-app/composables/useSelectionSync', () => ({
    useSelectionSync: (cb: (selected: unknown[]) => void) => { hoisted.selectionCallback = cb; },
}));

vi.mock('../src/vue-app/composables/useI18n', () => ({
    useI18n: () => ({ t: (key: string) => key }),
}));

vi.mock('../src/vue-app/stores/editorStore', () => ({
    useEditorStore: () => hoisted.editorStore,
}));

import { useVirtualMeshPanel, DEFAULT_VIRTUAL_MESH_ASSET_URL } from '../src/vue-app/views/VirtualMeshView';

function makeFakeCanvas(clientWidth = 640, clientHeight = 360)
{
    const listeners = new Map<string, Array<(ev: any) => void>>();
    const canvas: any = {
        width: 0,
        height: 0,
        clientWidth,
        clientHeight,
        listeners,
        addEventListener(type: string, fn: (ev: any) => void)
        {
            const list = listeners.get(type) ?? [];

            list.push(fn);
            listeners.set(type, list);
        },
        removeEventListener(type: string, fn: (ev: any) => void)
        {
            const list = listeners.get(type) ?? [];
            const index = list.indexOf(fn);

            if (index >= 0) list.splice(index, 1);
        },
        dispatch(type: string, ev: any)
        {
            for (const fn of [...(listeners.get(type) ?? [])]) fn(ev);
        },
        listenerCount(type: string)
        {
            return (listeners.get(type) ?? []).length;
        },
        setPointerCapture: vi.fn(),
        hasPointerCapture: vi.fn(() => true),
        releasePointerCapture: vi.fn(),
    };

    return canvas;
}

function makeFile(name: string, bytes: number, fail = false): any
{
    return {
        name,
        arrayBuffer: async () =>
        {
            if (fail) throw new Error('disk read failed');

            return new ArrayBuffer(bytes);
        },
    };
}

const originals: Record<string, PropertyDescriptor | undefined> = {};

beforeEach(() =>
{
    hoisted.mountedCallbacks.length = 0;
    hoisted.unmountedCallbacks.length = 0;
    hoisted.controllerCallbacks.length = 0;
    hoisted.controllerCalls.length = 0;
    hoisted.selectionCallback = null;
    hoisted.fakeController.snapshot = {
        mode: 'virtual',
        status: '虚拟几何就绪',
        error: null,
        fallbackReason: null,
        assetUrl: 'virtual-mesh/a.vgm',
        assetName: 'A',
        params: {},
        frame: 3,
        renderedFrames: 2,
        submitCount: 1,
        canvasSize: [640, 360],
        orbit: { theta: 0.65, phi: 1.18, radius: 14, target: [0, 0, 0] },
        autoRotate: false,
        loadStats: { totalClusters: 10, totalPages: 2 },
        gpuStats: { selected: 4 },
        memoryStats: { totalBytes: 100 },
        streamingStats: { active: false },
        diagnostics: { validationErrors: [], lastReadbackError: null },
    };
    hoisted.fakeController.loadAsset.mockClear();
    hoisted.fakeController.loadRenderer.mockClear();
    hoisted.fakeController.updateParams.mockClear();
    hoisted.fakeController.setOrbit.mockClear();
    hoisted.fakeController.setViewPreset.mockClear();
    hoisted.fakeController.setAutoRotate.mockClear();
    hoisted.fakeController.requestRender.mockClear();
    hoisted.fakeController.dispose.mockClear();
    hoisted.fakeController.waitForConverged.mockClear();
    hoisted.fakeController.waitForReady.mockClear();
    hoisted.editorStore = {
        selectedObject3Ds: [],
        gameScene: null,
        selected: null,
        selectObject(object: unknown)
        {
            hoisted.editorStore.selected = object;
        },
    };
    // window / location / fetch / URL.createObjectURL 最小替身
    const win: any = {};
    originals.window = Object.getOwnPropertyDescriptor(globalThis, 'window');
    originals.location = Object.getOwnPropertyDescriptor(globalThis, 'location');

    Object.defineProperty(globalThis, 'window', { value: win, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'location', {
        value: { search: '', href: 'http://localhost/editor/index.html' },
        configurable: true,
        writable: true,
    });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, json: async () => ({}) })));
    if (typeof (URL as unknown as { createObjectURL?: unknown }).createObjectURL !== 'function')
    {
        (URL as unknown as { createObjectURL: () => string }).createObjectURL = () => 'blob:test-url';
    }
    vi.spyOn(URL as unknown as { createObjectURL: (blob: unknown) => string }, 'createObjectURL').mockReturnValue('blob:test-url');
});

async function flush(): Promise<void>
{
    for (let i = 0; i < 4; i++) await Promise.resolve();
}

afterEach(() =>
{
    vi.unstubAllGlobals();
    for (const key of ['window', 'location'] as const)
    {
        const descriptor = originals[key];

        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete (globalThis as any)[key];
    }
    vi.restoreAllMocks();
});

describe('虚拟几何面板组合式逻辑 VirtualMeshView（#1065 Phase B）', () =>
{
    it('onMounted：清单加载（成功/切换默认资产）、查询参数 vmAsset/vm-nowebgpu、调试 API 暴露与快照同步', async () =>
    {
        (globalThis as any).location = { search: '?vmAsset=virtual-mesh/from-query.vgc&vm-nowebgpu=1', href: 'http://localhost/editor/index.html' };
        const fetchMock = vi.fn(async () => ({
            ok: true,
            json: async () => ({ assets: ['a.vgm', 'b.vgc', 123, null] }),
        }));

        vi.stubGlobal('fetch', fetchMock);
        const canvas = makeFakeCanvas(800, 450);
        const canvasRef = shallowRef(canvas);
        const panel = useVirtualMeshPanel(canvasRef);

        expect(hoisted.mountedCallbacks.length).toBe(1);
        expect(hoisted.unmountedCallbacks.length).toBe(1);
        expect(DEFAULT_VIRTUAL_MESH_ASSET_URL).toBe('virtual-mesh/citadel_128.vgm');
        await hoisted.mountedCallbacks[0]();
        // 清单抓取与过滤
        expect(fetchMock).toHaveBeenCalledWith('http://localhost/editor/virtual-mesh/manifest.json', { cache: 'no-store' });
        expect(panel.assetOptions.value).toEqual(['virtual-mesh/a.vgm', 'virtual-mesh/b.vgc']);
        // 查询参数 vmAsset 覆盖默认资产；vm-nowebgpu 透传到控制器
        expect(hoisted.controllerOptions).toBeTruthy();
        expect(hoisted.controllerOptions.canvas).toBe(canvas);
        expect(hoisted.controllerOptions.simulateNoWebGpu).toBe(true);
        expect(panel.assetUrlDraft.value).toBe('virtual-mesh/from-query.vgc');
        expect(hoisted.fakeController.loadAsset).toHaveBeenCalledTimes(1);
        const firstLoad = hoisted.fakeController.loadAsset.mock.calls[0];

        expect(firstLoad[0]).toBe('virtual-mesh/from-query.vgc');
        expect(firstLoad[1]).toMatchObject({ enabled: true, debugMode: 'shaded', streaming: false, memoryBudgetMB: 8 });
        // 画布初始化与事件监听
        expect(canvas.width).toBe(800);
        expect(canvas.height).toBe(450);
        for (const type of ['pointerdown', 'pointerup', 'pointermove', 'wheel', 'contextmenu'])
        {
            expect(canvas.listenerCount(type)).toBe(1);
        }
        // 调试 API 暴露
        const api = (globalThis as any).window.__vmEditor;

        expect(api).toBeTruthy();
        expect(api.panel).toBe('virtualMesh');
        expect(await api.ready()).toBe(true);
        expect(api.getSnapshot()).toBe(hoisted.fakeController.snapshot);
        expect(await api.setEnabled(false)).toBeUndefined();
        expect(hoisted.fakeController.updateParams).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
        await api.setDebugMode('lod');
        expect(panel.params.debugMode).toBe('lod');
        await api.setParams({ errorThresholdPx: 2.5, workerCount: 3, visibilityBuffer: true });
        expect(panel.params.errorThresholdPx).toBe(2.5);
        expect(panel.workerCountChoice.value).toBe(3);
        expect(panel.params.visibilityBuffer).toBe(true);
        await api.setParams({ workerCount: -1 });
        expect(panel.workerCountChoice.value).toBe(-1);
        expect(api.getRuntime()).toEqual({ runtimeId: 1 });
        expect(api.getWebGPU()).toEqual({ webgpuId: 1 });
        expect(await api.waitForConverged()).toBe(true);
        api.setView('near');
        expect(hoisted.fakeController.setViewPreset).toHaveBeenCalledWith('near');
        api.setOrbit({ radius: 5 });
        expect(hoisted.fakeController.setOrbit).toHaveBeenCalledWith({ radius: 5 });
        api.requestRender();
        expect(hoisted.fakeController.requestRender).toHaveBeenCalled();
        expect(api.getPanelState()).toMatchObject({
            assetUrl: 'virtual-mesh/from-query.vgc',
            resolvedAssetUrl: 'http://localhost/editor/virtual-mesh/from-query.vgc',
            importedFileName: null,
            selectedComponent: null,
            mounted: null,
        });
        // 调试 API loadAsset：更新 draft/params/workerCount 并调用控制器
        await api.loadAsset('virtual-mesh/other.vgm', { modelScale: 4, workerCount: 2 });
        expect(panel.assetUrlDraft.value).toBe('virtual-mesh/other.vgm');
        expect(panel.params.modelScale).toBe(4);
        expect(panel.workerCountChoice.value).toBe(2);
        expect(hoisted.fakeController.loadAsset).toHaveBeenCalledTimes(2);
        expect(hoisted.fakeController.loadAsset.mock.calls[1][0]).toMatchObject({ assetUrl: 'virtual-mesh/other.vgm', format: 'vgm' });
        // 快照回调同步到面板 computed
        hoisted.controllerCallbacks[0]({ ...hoisted.fakeController.snapshot, mode: 'loading' });
        expect(panel.snapshot.value?.mode).toBe('loading');
        expect(panel.isLoading.value).toBe(true);
        expect(panel.previewMode.value).toBe('loading');
        expect(panel.stats.value?.totalClusters).toBe(10);
        expect((panel.gpu.value as any)?.selected).toBe(4);
        expect((panel.memory.value as any)?.totalBytes).toBe(100);
        expect(panel.streaming.value?.active).toBe(false);
        expect(panel.diagnostics.value?.lastReadbackError).toBeNull();
        hoisted.controllerCallbacks[0]({ ...hoisted.fakeController.snapshot, mode: 'virtual' });
        expect(panel.isLoading.value).toBe(false);
        expect(panel.canMount.value).toBe(true);
        panel.onSelectAssetOption('virtual-mesh/a.vgm');
        expect(panel.assetUrlDraft.value).toBe('virtual-mesh/a.vgm');
        panel.toggleAutoRotate();
        expect(panel.autoRotate.value).toBe(true);
        expect(hoisted.fakeController.setAutoRotate).toHaveBeenCalledWith(true);
        panel.toggleAutoRotate();
        expect(panel.autoRotate.value).toBe(false);
        // 卸载：移除监听、释放控制器、删除调试 API、忽略后续快照
        hoisted.unmountedCallbacks[0]();
        for (const type of ['pointerdown', 'pointerup', 'pointermove', 'wheel', 'contextmenu'])
        {
            expect(canvas.listenerCount(type)).toBe(0);
        }
        expect(hoisted.fakeController.dispose).toHaveBeenCalled();
        expect((globalThis as any).window.__vmEditor).toBeUndefined();
        const before = panel.snapshot.value;
        hoisted.controllerCallbacks[0]({ ...hoisted.fakeController.snapshot, mode: 'fallback' });
        expect(panel.snapshot.value).toBe(before);
    });

    it('清单抓取失败/响应非 OK/缺少 assets 数组时静默保持默认；无 canvas 时 onMounted 不初始化', async () =>
    {
        (globalThis as any).location = { search: '', href: 'http://localhost/editor/index.html' };
        const panel = useVirtualMeshPanel(shallowRef(makeFakeCanvas()));
        const fetchMock = vi.fn(async () => ({ ok: false, json: async () => ({ assets: ['x.vgm'] }) }));

        vi.stubGlobal('fetch', fetchMock);
        await hoisted.mountedCallbacks[0]();
        // fetch 失败但 loadAsset 仍按默认资产执行
        expect(panel.assetOptions.value).toEqual([]);
        expect(panel.assetUrlDraft.value).toBe(DEFAULT_VIRTUAL_MESH_ASSET_URL);
        expect(hoisted.fakeController.loadAsset).toHaveBeenCalledTimes(1);
        hoisted.unmountedCallbacks[0]();
        // fetch 抛错
        const panel2 = useVirtualMeshPanel(shallowRef(makeFakeCanvas()));

        vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down'); }));
        await hoisted.mountedCallbacks[1]();
        expect(panel2.assetOptions.value).toEqual([]);
        expect(panel2.assetUrlDraft.value).toBe(DEFAULT_VIRTUAL_MESH_ASSET_URL);
        // ok=true 但 assets 非数组
        const panel3 = useVirtualMeshPanel(shallowRef(makeFakeCanvas()));

        vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ assets: 'bad' }) })));
        await hoisted.mountedCallbacks[2]();
        expect(panel3.assetOptions.value).toEqual([]);
        // 空 assets 数组：保持默认
        const panel4 = useVirtualMeshPanel(shallowRef(makeFakeCanvas()));

        vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ assets: [] }) })));
        await hoisted.mountedCallbacks[3]();
        expect(panel4.assetOptions.value).toEqual([]);
        // 无 canvas：onMounted 直接返回，不创建控制器
        const panel5 = useVirtualMeshPanel(shallowRef(null));
        const beforeControllerOptions = hoisted.controllerOptions;

        await hoisted.mountedCallbacks[4]();
        expect(hoisted.controllerOptions).toBe(beforeControllerOptions);
        expect(panel5.canMount.value).toBe(true);
    });

    it('本地文件选择：blob URL 加载预览、反馈信息、错误提示与 input 清空；无文件/无控制器忽略', async () =>
    {
        (globalThis as any).location = { search: '', href: 'http://localhost/editor/index.html' };
        const panel = useVirtualMeshPanel(shallowRef(makeFakeCanvas()));

        await hoisted.mountedCallbacks[0]();
        hoisted.fakeController.loadAsset.mockClear();
        // 无控制器/无文件：忽略（卸载后 controller 为 null）
        const file = makeFile('local.vgm', 32);
        const event: any = { target: { files: [file], value: 'C:/fake/local.vgm' } };

        await panel.onLocalFileSelected(event);
        expect(hoisted.fakeController.loadAsset).toHaveBeenCalledTimes(1);
        expect(hoisted.fakeController.loadAsset.mock.calls[0][0]).toMatchObject({
            __type__: 'VirtualMeshAsset',
            assetUrl: 'blob:test-url',
            format: 'vgm',
            name: 'local.vgm',
            sourceBytes: 32,
        });
        expect(panel.importedFileName.value).toBe('local.vgm');
        expect(panel.assetUrlDraft.value).toBe('blob:test-url');
        expect(panel.feedbackMessage.value).toContain('已导入本地文件 local.vgm（32 B');
        expect(event.target.value).toBe('');
        // 无文件
        await panel.onLocalFileSelected({ target: { files: [], value: '' } } as unknown as Event);
        expect(hoisted.fakeController.loadAsset).toHaveBeenCalledTimes(1);
        // 读取失败：反馈错误信息、清空 input、不调用 loadAsset
        await panel.onLocalFileSelected({ target: { files: [makeFile('bad.vgm', 8, true)], value: 'bad' } } as unknown as Event);
        expect(panel.feedbackMessage.value).toContain('本地文件读取失败：disk read failed');
        // 无控制器（卸载后）
        hoisted.unmountedCallbacks[0]();
        hoisted.fakeController.loadAsset.mockClear();
        await panel.onLocalFileSelected({ target: { files: [file], value: 'x' } } as unknown as Event);
        expect(hoisted.fakeController.loadAsset).not.toHaveBeenCalled();
    });

    it('挂载到场景：空地址拒绝、选中对象追加/替换组件、无选中新建对象、无场景报错', async () =>
    {
        (globalThis as any).location = { search: '', href: 'http://localhost/editor/index.html' };
        const panel = useVirtualMeshPanel(shallowRef(makeFakeCanvas()));

        await hoisted.mountedCallbacks[0]();
        // 空资产地址
        panel.assetUrlDraft.value = '   ';
        expect(panel.mountToScene()).toBeNull();
        expect(panel.feedbackMessage.value).toContain('资产地址为空');
        // 选中对象已有组件 → 替换
        panel.assetUrlDraft.value = 'virtual-mesh/citadel_128.vgc';
        panel.importedFileName.value = 'local.vgc';
        const existing = createVirtualMeshRenderer({ asset: createVirtualMeshAsset({ assetUrl: 'old.vgm' }) });
        const selectedObject: any = { __type__: 'Object3D', name: 'Hero', components: [existing] };

        hoisted.editorStore.selectedObject3Ds = [selectedObject];
        panel.params.errorThresholdPx = 2.5;
        panel.params.modelScale = 10;
        panel.params.debugMode = 'lod';
        panel.params.visibilityBuffer = true;
        panel.workerCountChoice.value = 2;
        const mounted = panel.mountToScene();

        expect(mounted).toEqual({ objectName: 'Hero', componentType: 'VirtualMeshRenderer' });
        expect(selectedObject.components.length).toBe(1);
        expect(selectedObject.components[0]).toMatchObject({
            __type__: 'VirtualMeshRenderer',
            errorThresholdPx: 2.5,
            modelScale: 10,
            debugMode: 'lod',
            visibilityBuffer: true,
            workerCount: 2,
        });
        expect(selectedObject.components[0].asset).toMatchObject({
            assetUrl: 'virtual-mesh/citadel_128.vgc',
            format: 'vgc',
            name: 'local.vgc',
        });
        expect(hoisted.editorStore.selected).toBe(selectedObject);
        expect(panel.selectedComponent.value).toBe(selectedObject.components[0]);
        expect(panel.feedbackMessage.value).toContain('已挂载 VirtualMeshRenderer 到「Hero」');
        expect((globalThis as any).window.__vmEditor.getPanelState().mounted).toEqual({ objectName: 'Hero', componentType: 'VirtualMeshRenderer' });
        // 选中对象无组件 → 追加
        const otherObject: any = { __type__: 'Object3D', name: 'Other', components: [] };

        hoisted.editorStore.selectedObject3Ds = [otherObject];
        expect(panel.mountToScene()?.objectName).toBe('Other');
        expect(otherObject.components.length).toBe(1);
        // 无选中：使用 gameScene 创建 VirtualMesh 对象并挂到场景
        hoisted.editorStore.selectedObject3Ds = [];
        const sceneEntity: any = { __type__: 'Object3D', name: 'GameScene', components: [{ __type__: 'Scene' }], children: [] };

        hoisted.editorStore.gameScene = sceneEntity;
        const created = panel.mountToScene();

        expect(created).toEqual({ objectName: 'VirtualMesh', componentType: 'VirtualMeshRenderer' });
        expect(hoisted.editorStore.selected.name).toBe('VirtualMesh');
        // 无场景 → 抛错
        hoisted.editorStore.gameScene = null;
        expect(() => panel.mountToScene()).toThrow(/当前没有场景/);
        hoisted.unmountedCallbacks[0]();
    });

    it('选中联动：同步组件参数并调用 loadRenderer；无组件/相同组件不重复触发', async () =>
    {
        (globalThis as any).location = { search: '', href: 'http://localhost/editor/index.html' };
        const panel = useVirtualMeshPanel(shallowRef(makeFakeCanvas()));

        await hoisted.mountedCallbacks[0]();
        expect(typeof hoisted.selectionCallback).toBe('function');
        const component: VirtualMeshRenderer = createVirtualMeshRenderer({
            asset: createVirtualMeshAsset({ assetUrl: 'virtual-mesh/sel.vgc', format: 'vgc' }),
            enabled: false,
            errorThresholdPx: 3,
            modelScale: 0.1,
            debugMode: 'cluster',
            mode: 'static',
            frustumCulling: false,
            backfaceCulling: false,
            occlusionCulling: false,
            visibilityBuffer: true,
            materialCount: 2,
            streaming: true,
            memoryBudgetMB: 16,
            workerCount: 4,
            feedbackMode: 'cpu',
        });
        const selected = [{ __type__: 'Object3D', name: 'Obj', components: [component] }];

        hoisted.fakeController.loadRenderer.mockClear();
        hoisted.selectionCallback!(selected);
        await flush();
        expect(hoisted.fakeController.loadRenderer).toHaveBeenCalledWith(component);
        expect(panel.selectedComponent.value).toBe(component);
        expect(panel.assetUrlDraft.value).toBe('virtual-mesh/sel.vgc');
        expect(panel.importedFileName.value).toBeNull();
        expect(panel.params).toMatchObject({
            enabled: false,
            errorThresholdPx: 3,
            modelScale: 0.1,
            debugMode: 'cluster',
            mode: 'static',
            frustumCulling: false,
            backfaceCulling: false,
            occlusionCulling: false,
            visibilityBuffer: true,
            materialCount: 2,
            streaming: true,
            memoryBudgetMB: 16,
            feedbackMode: 'cpu',
        });
        expect(panel.workerCountChoice.value).toBe(4);
        // 相同组件再次选中：不重复 loadRenderer
        hoisted.selectionCallback!(selected);
        await flush();
        expect(hoisted.fakeController.loadRenderer).toHaveBeenCalledTimes(1);
        // 选中无组件对象：清空 selectedComponent，不调用 loadRenderer
        hoisted.selectionCallback!([{ __type__: 'Object3D', name: 'Empty' }]);
        await flush();
        expect(panel.selectedComponent.value).toBeNull();
        expect(hoisted.fakeController.loadRenderer).toHaveBeenCalledTimes(1);
        // 混入非对象/字符串条目安全跳过
        hoisted.selectionCallback!([null, 'x', { components: 'not-array' }]);
        expect(panel.selectedComponent.value).toBeNull();
        // 选中组件缺失 workerCount → 自动（-1）
        const simple = createVirtualMeshRenderer({ asset: createVirtualMeshAsset({ assetUrl: 'a.vgm' }) });

        delete (simple as any).workerCount;
        hoisted.fakeController.loadRenderer.mockClear();
        hoisted.selectionCallback!([{ components: [simple] }]);
        await flush();
        expect(panel.workerCountChoice.value).toBe(-1);
        hoisted.unmountedCallbacks[0]();
    });

    it('画布交互：左键旋转/右键平移/Shift 平移/滚轮缩放/右键菜单/视角预设；未挂载时安全返回', async () =>
    {
        (globalThis as any).location = { search: '', href: 'http://localhost/editor/index.html' };
        const canvas = makeFakeCanvas();
        const panel = useVirtualMeshPanel(shallowRef(canvas));

        // 挂载前调用交互处理函数：无控制器/未拖动安全返回
        expect(() => panel.requestRender()).not.toThrow();
        await hoisted.mountedCallbacks[0]();
        hoisted.fakeController.setOrbit.mockClear();
        // 左键拖拽旋转
        const down = { button: 0, clientX: 100, clientY: 80, pointerId: 7, shiftKey: false, preventDefault: vi.fn() };

        canvas.dispatch('pointerdown', down);
        expect(canvas.setPointerCapture).toHaveBeenCalledWith(7);
        panel.snapshot.value = { ...hoisted.fakeController.snapshot, orbit: { theta: 0.65, phi: 1.18, radius: 14, target: [0, 0, 0] } };
        canvas.dispatch('pointermove', { button: 0, clientX: 110, clientY: 70, pointerId: 7, shiftKey: false, preventDefault: vi.fn() });
        expect(hoisted.fakeController.setOrbit).toHaveBeenCalledWith(expect.objectContaining({
            theta: 0.65 - 10 * 0.006,
            phi: 1.18 + 10 * 0.006,
        }));
        canvas.dispatch('pointerup', { pointerId: 7 });
        expect(canvas.hasPointerCapture).toHaveBeenCalledWith(7);
        expect(canvas.releasePointerCapture).toHaveBeenCalledWith(7);
        // 未按下时移动不触发
        hoisted.fakeController.setOrbit.mockClear();
        canvas.dispatch('pointermove', { button: 0, clientX: 120, clientY: 90, pointerId: 7, shiftKey: false });
        expect(hoisted.fakeController.setOrbit).not.toHaveBeenCalled();
        // 右键拖拽平移
        canvas.dispatch('pointerdown', { button: 2, clientX: 100, clientY: 80, pointerId: 8, shiftKey: false });
        canvas.dispatch('pointermove', { button: 2, clientX: 120, clientY: 90, pointerId: 8, shiftKey: false });
        expect(hoisted.fakeController.setOrbit).toHaveBeenCalledWith({ target: expect.any(Array) });
        const panCall = hoisted.fakeController.setOrbit.mock.calls[hoisted.fakeController.setOrbit.mock.calls.length - 1][0];

        expect(panCall.target).not.toEqual([0, 0, 0]);
        canvas.dispatch('pointerup', { pointerId: 8 });
        // Shift + 左键同样平移
        hoisted.fakeController.setOrbit.mockClear();
        canvas.dispatch('pointerdown', { button: 0, clientX: 100, clientY: 80, pointerId: 9, shiftKey: true });
        canvas.dispatch('pointermove', { button: 0, clientX: 90, clientY: 70, pointerId: 9, shiftKey: true });
        expect(hoisted.fakeController.setOrbit).toHaveBeenCalledWith({ target: expect.any(Array) });
        canvas.dispatch('pointerup', { pointerId: 9 });
        // 滚轮缩放（无快照 orbit 时用默认半径）
        hoisted.fakeController.setOrbit.mockClear();
        panel.snapshot.value = null;
        const wheelEv = { deltaY: -100, preventDefault: vi.fn() };

        canvas.dispatch('wheel', wheelEv);
        expect(wheelEv.preventDefault).toHaveBeenCalled();
        expect(hoisted.fakeController.setOrbit).toHaveBeenCalledWith({ radius: expect.closeTo(14 * Math.exp(-100 * 0.0012), 5) });
        // 带快照轨道
        hoisted.fakeController.setOrbit.mockClear();
        panel.snapshot.value = { ...hoisted.fakeController.snapshot, orbit: { theta: 0, phi: 1, radius: 20, target: [0, 0, 0] } };
        const wheelEv2 = { deltaY: 100, preventDefault: vi.fn() };

        canvas.dispatch('wheel', wheelEv2);
        expect(hoisted.fakeController.setOrbit).toHaveBeenCalledWith({ radius: expect.closeTo(20 * Math.exp(0.12), 5) });
        // 右键菜单阻止默认行为
        const menuEv = { preventDefault: vi.fn() };

        canvas.dispatch('contextmenu', menuEv);
        expect(menuEv.preventDefault).toHaveBeenCalled();
        // 视角预设 / 自动旋转 / 重载
        panel.applyViewPreset('far');
        expect(hoisted.fakeController.setViewPreset).toHaveBeenCalledWith('far');
        hoisted.fakeController.loadAsset.mockClear();
        panel.assetUrlDraft.value = 'virtual-mesh/reload.vgm';
        panel.importedFileName.value = 'x.vgm';
        expect(await panel.reload()).toBe(true);
        expect(panel.importedFileName.value).toBeNull();
        expect(hoisted.fakeController.loadAsset).toHaveBeenCalledTimes(1);
        expect(hoisted.fakeController.loadAsset.mock.calls[0][0]).toMatchObject({ assetUrl: 'virtual-mesh/reload.vgm', format: 'vgm' });
        hoisted.unmountedCallbacks[0]();
    });
});
