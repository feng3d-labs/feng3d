/**
 * 虚拟几何面板 Phase B 组合式逻辑（项目资产清单/引用解析/缩略图/导入到项目/主视口状态，#1062）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { shallowRef } from 'vue';
import { createVirtualMeshAsset } from '@feng3d/virtual-mesh';

const hoisted = vi.hoisted(() =>
{
    const state: Record<string, any> = {
        mounted: [],
        unmounted: [],
        selectionCallback: null,
        controllerCalls: [],
        controller: null,
        editorStore: null,
        hostAvailable: true,
        projectEntries: [],
        importResult: null,
        importError: null,
        listError: null,
        resolveImpl: null,
        activeView: null,
        manifest: { ok: true, assets: ['citadel_128.vgm'] },
    };

    state.controller = {
        snapshot: null,
        loadAsset: vi.fn(async (asset: any, params: any) => { state.controllerCalls.push({ method: 'loadAsset', asset, params }); return true; }),
        loadRenderer: vi.fn(async () => true),
        updateParams: vi.fn(async () => undefined),
        setOrbit: vi.fn(),
        setViewPreset: vi.fn(),
        setAutoRotate: vi.fn(),
        requestRender: vi.fn(),
        getSnapshot: vi.fn(() => state.controller.snapshot),
        waitForReady: vi.fn(async () => true),
        waitForConverged: vi.fn(async () => true),
        getRuntime: vi.fn(() => null),
        getWebGPU: vi.fn(() => null),
        dispose: vi.fn(),
    };

    return state;
});

vi.mock('vue', async (importOriginal) =>
{
    const actual = await importOriginal<Record<string, any>>();

    return {
        ...actual,
        onMounted: (fn: () => unknown) => { hoisted.mounted.push(fn); },
        onUnmounted: (fn: () => unknown) => { hoisted.unmounted.push(fn); },
    };
});

vi.mock('../src/feng3d/virtualMeshPreview', async (importOriginal) =>
{
    const actual = await importOriginal<Record<string, any>>();

    return {
        ...actual,
        createVirtualMeshPreviewController: (options: any) =>
        {
            hoisted.controller.snapshot = {
                mode: 'virtual', status: '', error: null, fallbackReason: null, assetUrl: '', assetName: null,
                params: { ...options.initialParams }, frame: 0, renderedFrames: 0, submitCount: 0,
                canvasSize: [640, 360], orbit: { theta: 0.65, phi: 1.18, radius: 14, target: [0, 0, 0] },
                autoRotate: false, loadStats: null, gpuStats: null, memoryStats: null, streamingStats: null,
                diagnostics: { validationErrors: [], lastReadbackError: null },
            };

            return hoisted.controller;
        },
    };
});

vi.mock('../src/vue-app/composables/useSelectionSync', () => ({
    useSelectionSync: (cb: (selected: unknown[]) => void) => { hoisted.selectionCallback = cb; },
}));
vi.mock('../src/vue-app/composables/useI18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('../src/vue-app/stores/editorStore', () => ({ useEditorStore: () => hoisted.editorStore }));
vi.mock('../src/assets/EditorRS', () => ({ isHostAvailable: () => hoisted.hostAvailable }));
vi.mock('../src/feng3d/editorViewRegistry', () => ({ getActiveEditorView: () => hoisted.activeView }));
vi.mock('../src/assets/virtualMeshProject', () => ({
    listProjectVirtualMeshAssets: async () =>
    {
        if (hoisted.listError) throw new Error('list failed');

        return hoisted.projectEntries;
    },
    importVirtualMeshToProject: async () =>
    {
        if (hoisted.importError) throw new Error('import failed');

        return hoisted.importResult;
    },
    resolveVirtualMeshRuntimeReference: async (url: string) =>
    {
        if (hoisted.resolveImpl) return hoisted.resolveImpl(url);

        if (url === 'Assets/virtual-mesh/cube.vgm') return 'virtual-mesh/cube.vgm';

        return url;
    },
    createVirtualMeshThumbnailDataUrl: (asset: { assetUrl: string }) => `data:image/svg+xml,placeholder:${asset.assetUrl}`,
    parseVirtualMeshImportMetadata: () => ({
        sourceBytes: 439, sourceTriangles: 12, totalClusters: 1, totalPages: 1, totalGroups: 1, maxLodLevel: 0,
    }),
}));

import { useVirtualMeshPanel } from '../src/vue-app/views/VirtualMeshView';

const saved: Record<string, PropertyDescriptor | undefined> = {};

function makeCanvas(): any
{
    return {
        width: 0, height: 0, clientWidth: 640, clientHeight: 360,
        addEventListener: vi.fn(), removeEventListener: vi.fn(),
        setPointerCapture: vi.fn(), hasPointerCapture: vi.fn(() => false), releasePointerCapture: vi.fn(),
    };
}

beforeEach(() =>
{
    hoisted.mounted.length = 0;
    hoisted.unmounted.length = 0;
    hoisted.controllerCalls.length = 0;
    hoisted.controller.loadAsset.mockClear();
    hoisted.hostAvailable = true;
    hoisted.projectEntries = [];
    hoisted.importError = null;
    hoisted.listError = null;
    hoisted.resolveImpl = null;
    hoisted.activeView = null;
    hoisted.manifest = { ok: true, assets: ['citadel_128.vgm'] };
    hoisted.importResult = {
        descriptorPath: 'Assets/virtual-mesh/cube.virtualmesh.json',
        assetPath: 'Assets/virtual-mesh/cube.vgm',
        thumbnailPath: 'Assets/virtual-mesh/cube.virtualmesh.thumb.svg',
        asset: createVirtualMeshAsset({ assetUrl: 'virtual-mesh/cube.vgm', name: 'cube.vgm', sourceTriangles: 12, totalClusters: 1 }),
        runtimeUrl: 'virtual-mesh/cube.vgm',
        thumbnailDataUrl: 'data:image/svg+xml,imported',
        metadata: { sourceBytes: 439, sourceTriangles: 12, totalClusters: 1, totalPages: 1, totalGroups: 1, maxLodLevel: 0 },
        sha256: 'a'.repeat(64),
    };
    hoisted.editorStore = {
        selectedObject3Ds: [],
        gameScene: null,
        selectObject: vi.fn(),
    };
    saved.window = Object.getOwnPropertyDescriptor(globalThis, 'window');
    saved.location = Object.getOwnPropertyDescriptor(globalThis, 'location');
    Object.defineProperty(globalThis, 'window', { value: {}, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'location', { value: { search: '', href: 'http://localhost/editor/index.html' }, configurable: true, writable: true });
    vi.stubGlobal('fetch', vi.fn(async () => ({
        ok: hoisted.manifest.ok,
        json: async () => ({ assets: hoisted.manifest.assets }),
    })));
    if (typeof (URL as unknown as { createObjectURL?: unknown }).createObjectURL !== 'function')
    {
        (URL as unknown as { createObjectURL: () => string }).createObjectURL = () => 'blob:test';
    }
    vi.spyOn(URL as unknown as { createObjectURL: (blob: unknown) => string }, 'createObjectURL').mockReturnValue('blob:test');
});

afterEach(() =>
{
    hoisted.unmounted.forEach((fn: () => void) => fn());
    vi.unstubAllGlobals();
    for (const key of ['window', 'location'] as const)
    {
        if (saved[key]) Object.defineProperty(globalThis, key, saved[key]!);
        else delete (globalThis as any)[key];
    }
    vi.restoreAllMocks();
});

async function flush(n = 8): Promise<void>
{
    for (let i = 0; i < n; i++) await Promise.resolve();
}

function projectEntry()
{
    return {
        descriptorPath: 'Assets/virtual-mesh/cube.virtualmesh.json',
        asset: createVirtualMeshAsset({
            assetUrl: 'virtual-mesh/cube.vgm',
            format: 'vgm',
            name: 'cube.vgm',
            sourceTriangles: 12,
            totalClusters: 1,
            sourceBytes: 439,
            thumbnail: 'cube.virtualmesh.thumb.svg',
        }),
        runtimeUrl: 'virtual-mesh/cube.vgm',
        thumbnailDataUrl: 'data:image/svg+xml,project-thumb',
        source: 'descriptor',
    };
}

describe('虚拟几何面板 Phase B（#1062）', () =>
{
    it('项目资产清单/引用解析/选择项目资产/面板状态', async () =>
    {
        const entry = projectEntry();

        hoisted.projectEntries = [entry];
        const panel = useVirtualMeshPanel(shallowRef(makeCanvas()));

        await hoisted.mounted[0]();
        await flush();
        expect(panel.hostAvailable.value).toBe(true);
        expect(panel.projectAssets.value.length).toBe(1);
        expect(panel.assetOptions.value).toContain('virtual-mesh/cube.vgm');
        expect(panel.assetOptions.value).toContain('virtual-mesh/citadel_128.vgm');

        // 初始资产来自查询/默认；这里默认 citadel_128.vgm 调用控制器字符串
        expect(hoisted.controller.loadAsset).toHaveBeenCalled();
        const api = (globalThis as any).window.__vmEditor;
        const state = api.getPanelState();

        expect(state.hostAvailable).toBe(true);
        expect(state.projectAssets).toEqual([{
            descriptorPath: entry.descriptorPath,
            name: 'cube.vgm',
            runtimeUrl: 'virtual-mesh/cube.vgm',
            source: 'descriptor',
        }]);
        expect(state.thumbnailDataUrl.startsWith('data:image/svg+xml')).toBe(true);

        // 解析引用：项目相对路径 → 运行期 URL，并带出项目缩略图
        const resolved = await panel.resolveReference('Assets/virtual-mesh/cube.vgm');

        expect(resolved).toBe('virtual-mesh/cube.vgm');
        expect(panel.resolvedReference.value).toBe('http://localhost/editor/virtual-mesh/cube.vgm');
        expect(panel.thumbnailDataUrl.value).toBe(entry.thumbnailDataUrl);

        // 选择项目资产：更新 draft/解析/缩略图并加载预览
        hoisted.controller.loadAsset.mockClear();
        await panel.onSelectProjectAsset(entry.descriptorPath);
        expect(panel.assetUrlDraft.value).toBe('virtual-mesh/cube.vgm');
        expect(panel.thumbnailDataUrl.value).toBe(entry.thumbnailDataUrl);
        expect(hoisted.controller.loadAsset).toHaveBeenCalledTimes(1);
        expect(hoisted.controller.loadAsset.mock.calls[0][0]).toMatchObject({
            assetUrl: 'virtual-mesh/cube.vgm',
            name: 'cube.vgm',
            sourceTriangles: 12,
        });

        // 不存在的条目忽略
        hoisted.controller.loadAsset.mockClear();
        await panel.onSelectProjectAsset('Assets/virtual-mesh/missing.virtualmesh.json');
        expect(hoisted.controller.loadAsset).not.toHaveBeenCalled();

        // 通过 URL 输入加载：命中项目条目时复用元数据
        panel.assetUrlDraft.value = entry.descriptorPath;
        hoisted.controller.loadAsset.mockClear();
        await panel.loadAssetFromDraft();
        expect(hoisted.controller.loadAsset.mock.calls[0][0]).toMatchObject({
            assetUrl: 'virtual-mesh/cube.vgm',
            name: 'cube.vgm',
        });

        // 未命中项目条目走解析（引用解析失败回落页面相对）
        panel.assetUrlDraft.value = 'virtual-mesh/other.vgm';
        await panel.loadAssetFromDraft();
        expect(hoisted.controller.loadAsset.mock.calls.at(-1)?.[0]).toMatchObject({ assetUrl: 'virtual-mesh/other.vgm' });

        // 刷新失败静默清空
        hoisted.listError = true;
        await panel.refreshProjectAssets();
        expect(panel.projectAssets.value).toEqual([]);
        hoisted.listError = null;

        // 调试 API：引用解析 / 主视口快照 / 缩略图
        const viewport = { webgpuAvailable: true, active: true, entries: [], passCount: 0, passTypes: [], lastError: null };

        hoisted.activeView = { getVirtualMeshViewportSnapshot: () => viewport };
        expect(api.getViewportSnapshot()).toEqual(viewport);
        expect(api.getThumbnailDataUrl()).toBe(panel.thumbnailDataUrl.value);
        await api.refreshProjectAssets();
        expect(await api.resolveReference('Assets/virtual-mesh/cube.vgm')).toBe('virtual-mesh/cube.vgm');
    });

    it('本地文件选择 → 导入到项目（写资产/描述/缩略图）与错误分支', async () =>
    {
        const entry = projectEntry();
        const panel = useVirtualMeshPanel(shallowRef(makeCanvas()));

        hoisted.projectEntries = [];
        await hoisted.mounted[0]();
        await flush();

        // 无待导入文件
        expect(await panel.importCurrentToProject()).toBeNull();
        expect(panel.feedbackMessage.value).toContain('请先选择本地');

        // 选择本地 .vgm：读取字节、生成缩略图占位、blob 预览
        const bytes = new Uint8Array(64);
        const inputEvent = {
            target: {
                files: [{ name: 'cube.vgm', arrayBuffer: async () => bytes.buffer }],
                value: 'fake',
            },
        };

        await panel.onLocalFileSelected(inputEvent as any);
        expect(panel.importedFileName.value).toBe('cube.vgm');
        expect(panel.assetUrlDraft.value).toBe('blob:test');
        expect(panel.thumbnailDataUrl.value).toContain('placeholder:virtual-mesh/cube.vgm');
        expect(inputEvent.target.value).toBe('');

        // 导入失败分支
        hoisted.importError = true;
        expect(await panel.importCurrentToProject()).toBeNull();
        expect(panel.feedbackMessage.value).toContain('导入项目失败');
        hoisted.importError = null;

        // 导入成功：刷新项目资产列表、切换资产、反馈路径/元数据
        hoisted.projectEntries = [entry];
        hoisted.controller.loadAsset.mockClear();
        const result = await panel.importCurrentToProject();

        expect(result).toMatchObject({
            descriptorPath: hoisted.importResult.descriptorPath,
            runtimeUrl: 'virtual-mesh/cube.vgm',
            sha256: 'a'.repeat(64),
        });
        expect(panel.assetUrlDraft.value).toBe('virtual-mesh/cube.vgm');
        expect(panel.thumbnailDataUrl.value).toBe('data:image/svg+xml,imported');
        expect(panel.resolvedReference.value).toBe('http://localhost/editor/virtual-mesh/cube.vgm');
        expect(panel.feedbackMessage.value).toContain('已导入到项目');
        expect(panel.projectAssets.value.length).toBe(1);
        expect(hoisted.controller.loadAsset).toHaveBeenCalledTimes(1);
        expect(hoisted.controller.loadAsset.mock.calls[0][0]).toMatchObject({ assetUrl: 'virtual-mesh/cube.vgm', name: 'cube.vgm', sourceTriangles: 12 });

        // 调试 API importToProject（无新的待导入文件 → 返回 null）
        const api = (globalThis as any).window.__vmEditor;

        expect(await api.importToProject()).toBeNull();
    });

    it('本地文件读取失败提示；无宿主可识别；准备资产在无条目时按解析 URL 建描述', async () =>
    {
        hoisted.hostAvailable = false;
        hoisted.manifest = { ok: true, assets: ['citadel_128.vgm'] };
        const panel = useVirtualMeshPanel(shallowRef(makeCanvas()));

        await hoisted.mounted[0]();
        await flush();
        expect(panel.hostAvailable.value).toBe(false);
        expect(panel.projectAssets.value).toEqual([]);

        const failingEvent = {
            target: { files: [{ name: 'bad.vgm', arrayBuffer: async () => { throw new Error('disk fail'); } }], value: 'x' },
        };

        await panel.onLocalFileSelected(failingEvent as any);
        expect(panel.feedbackMessage.value).toContain('本地文件读取失败');
        expect(failingEvent.target.value).toBe('');

        // 无文件忽略
        await panel.onLocalFileSelected({ target: { files: [], value: '' } } as any);

        // 引用解析为项目相对路径（无项目条目）→ 新建描述
        panel.assetUrlDraft.value = 'Assets/virtual-mesh/cube.vgm';
        hoisted.controller.loadAsset.mockClear();
        await panel.loadAssetFromDraft();
        expect(hoisted.controller.loadAsset.mock.calls[0][0]).toMatchObject({
            assetUrl: 'virtual-mesh/cube.vgm',
        });
        expect(panel.resolvedReference.value).toBe('http://localhost/editor/virtual-mesh/cube.vgm');
    });
});
