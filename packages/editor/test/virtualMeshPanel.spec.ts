/**
 * 虚拟几何编辑器面板接线与纯逻辑测试（M2 #1062 Phase A）。
 *
 * 覆盖：
 * - 面板插件清单（标签键 / 落位 / 图标 / 选中 VirtualMeshRenderer 自动打开 / 视图文件存在）；
 * - 中英文 i18n 标签与字段键完整；
 * - 虚拟几何资产资源类（`VirtualMeshAssetFile`）的资产类型、默认数据与纯数据往返；
 * - 预览场景构造纯函数（轨道相机、回退视图、虚拟几何视图 pass 声明）；
 * - 预览资产 URL 解析（相对页面 / blob / 绝对路径）。
 */
import { describe, expect, it, beforeEach } from 'vitest';
import { existsSync } from 'node:fs';
import {
    PANEL_PLUGINS,
    VIRTUAL_MESH_PLUGIN,
    getPanelContributions,
    getPanelContributionsAt,
    installBuiltinPlugins,
    resetPluginState,
    resetPlugins,
    setPluginEnabled,
} from '../src/plugins';
import { selectionHasComponent } from '../src/vue-app/composables/usePanelAutoOpen';
import { zh_CN } from '../src/utils/i18n/zh_CN';
import { en_US } from '../src/utils/i18n/en_US';
import type { LanguageResources } from '../src/utils/i18n';
import { VirtualMeshAssetFile, registerVirtualMeshAssetType } from '../src/assets/VirtualMeshAssetFile';
import {
    computePreviewOrbitPosition,
    createDefaultPreviewOrbit,
    createFallbackPreviewView,
    createVirtualMeshPreviewView,
} from '../src/feng3d/virtualMeshPreviewScene';
import { resolvePreviewAssetUrl } from '../src/feng3d/virtualMeshPreview';
import { AssetType, getAssetTypeClass, serialization } from 'feng3d';
import {
    createVirtualMeshAsset,
    createVirtualMeshRenderer,
    validateVirtualMeshAsset,
} from '@feng3d/virtual-mesh';

beforeEach(() =>
{
    resetPlugins();
    resetPluginState();
    localStorage.clear();
});

describe('虚拟几何面板接线（#1062）', () =>
{
    it('内置插件安装后虚拟几何面板出现在可用面板清单', () =>
    {
        installBuiltinPlugins();

        const panel = getPanelContributions().find((entry) => entry.id === 'virtualMesh');

        expect(panel, '虚拟几何面板必须出现在面板清单里').toBeDefined();
        expect(panel?.labelKey).toBe('panels.virtualMesh');
        expect(panel?.source).toBe(VIRTUAL_MESH_PLUGIN.id);
        expect(typeof panel?.view).toBe('function');
        expect(panel?.icon).toBe('mdi:vector-triangle');
        expect(getPanelContributionsAt('bottom').map((entry) => entry.id))
            .toEqual(['inspector', 'animation', 'terrain', 'virtualMesh']);
        expect(panel?.order).toBe(3);
    });

    it('虚拟几何面板是独立插件，可单独关闭/开启', () =>
    {
        installBuiltinPlugins();
        expect(PANEL_PLUGINS.map((plugin) => plugin.id)).toContain(VIRTUAL_MESH_PLUGIN.id);

        expect(() => setPluginEnabled(VIRTUAL_MESH_PLUGIN.id, false)).not.toThrow();
        expect(getPanelContributions().map((entry) => entry.id)).not.toContain('virtualMesh');

        expect(() => setPluginEnabled(VIRTUAL_MESH_PLUGIN.id, true)).not.toThrow();
        expect(getPanelContributions().map((entry) => entry.id)).toContain('virtualMesh');
    });

    it('视图 loader 指向真实存在的 VirtualMeshView.vue', () =>
    {
        expect(existsSync(new URL('../src/vue-app/views/VirtualMeshView.vue', import.meta.url))).toBe(true);
        expect(existsSync(new URL('../src/vue-app/views/VirtualMeshView.ts', import.meta.url))).toBe(true);
    });

    it('面板标签与界面文案在中英文 i18n 中都有翻译', () =>
    {
        expect((zh_CN.panels as LanguageResources).virtualMesh).toBe('虚拟几何');
        expect((en_US.panels as LanguageResources).virtualMesh).toBe('Virtual Mesh');

        const zhKeys = Object.keys(zh_CN.virtualMesh);
        const enKeys = Object.keys(en_US.virtualMesh);

        expect(zhKeys).toEqual(enKeys);
        expect(zhKeys.length).toBeGreaterThan(20);
        for (const key of ['title', 'assetPlaceholder', 'load', 'mount', 'updateComponent', 'statsLoad', 'statsGpu', 'statsMemory', 'statsStreaming', 'diagnostics'])
        {
            expect(zhKeys).toContain(key);
        }
    });

    it('选中含 VirtualMeshRenderer 组件的对象时声明自动打开', () =>
    {
        installBuiltinPlugins();
        const panel = getPanelContributions().find((entry) => entry.id === 'virtualMesh');

        expect(panel?.openOnSelectionComponent).toBe('VirtualMeshRenderer');
        expect(selectionHasComponent([{ __type__: 'Object3D', components: [{ __type__: 'VirtualMeshRenderer' }] } as never], 'VirtualMeshRenderer')).toBe(true);
        expect(selectionHasComponent([{ __type__: 'Object3D', components: [{ __type__: 'MeshRenderer' }] } as never], 'VirtualMeshRenderer')).toBe(false);
    });
});

describe('VirtualMeshAssetFile 资产类型（#1062）', () =>
{
    it('注册后可按资产类型取到类（显式注册入口幂等）', () =>
    {
        registerVirtualMeshAssetType();
        registerVirtualMeshAssetType();

        expect(getAssetTypeClass('virtualMesh')).toBe(VirtualMeshAssetFile);
        expect(AssetType.virtualMesh).toBe('virtualMesh');
    });

    it('新建资产默认数据与纯数据往返', () =>
    {
        const asset = new VirtualMeshAssetFile();

        asset.initAsset();

        expect(asset.assetType).toBe(AssetType.virtualMesh);
        expect(VirtualMeshAssetFile.extenson).toBe('.virtualmesh.json');
        expect(asset.data).toMatchObject({ __type__: 'VirtualMeshAsset', assetUrl: '', format: 'auto' });
        expect(validateVirtualMeshAsset(asset.data).ok).toBe(false);

        const data = createVirtualMeshAsset({
            assetUrl: 'assets/virtual-mesh/citadel_128.vgm',
            format: 'vgm',
            name: 'Citadel 128',
            sourceBytes: 2470327,
            totalClusters: 3520,
            maxLodLevel: 9,
        });
        const raw = JSON.parse(JSON.stringify(serialization.serialize(data)));
        const restored = serialization.deserialize<typeof data>(raw);

        expect(restored).toEqual(data);
        expect(validateVirtualMeshAsset(restored).ok).toBe(true);
    });
});

describe('虚拟几何预览场景纯函数（#1062）', () =>
{
    it('默认轨道与球坐标相机位置', () =>
    {
        const orbit = createDefaultPreviewOrbit();

        expect(orbit).toEqual({ theta: 0.65, phi: 1.18, radius: 14, target: [0, 0, 0] });

        const pos = computePreviewOrbitPosition(orbit);
        const distance = Math.hypot(pos.x, pos.y, pos.z);

        expect(distance).toBeCloseTo(14, 5);
        expect(pos.y).toBeGreaterThan(0);

        const moved = computePreviewOrbitPosition({ ...orbit, target: [1, 2, 3], radius: 2 });
        const movedDistance = Math.hypot(moved.x - 1, moved.y - 2, moved.z - 3);

        expect(movedDistance).toBeCloseTo(2, 5);
    });

    it('虚拟几何预览视图声明 VM pass 序列与相机/场景', () =>
    {
        const fakeCanvas = { width: 320, height: 180 } as unknown as HTMLCanvasElement;
        const orbit = createDefaultPreviewOrbit();
        const { view, cameraObject, camera } = createVirtualMeshPreviewView(fakeCanvas, orbit);

        expect(view.__type__).toBe('View');
        expect(view.canvas).toBe(fakeCanvas);
        expect(view.passes).toEqual(['VirtualMeshCull', 'main', 'VirtualMeshShade']);
        expect(cameraObject.components?.[0]).toBe(camera);
        expect(camera.__type__).toBe('PerspectiveCamera');
        expect(cameraObject.position).toEqual(computePreviewOrbitPosition(orbit));
        expect(view.root.components?.[0]).toMatchObject({ __type__: 'Scene' });
        expect(view.root.children?.[0]).toBe(cameraObject);
    });

    it('回退网格预览视图走现有 MeshRenderer（缺省 Cube + ColorMaterial）', () =>
    {
        const fakeCanvas = { width: 320, height: 180 } as unknown as HTMLCanvasElement;
        const fallback = createFallbackPreviewView(fakeCanvas);
        const meshObject = fallback.root.children?.[1];
        const meshComp = (meshObject?.components?.[0] ?? {}) as { __type__?: string; geometry?: unknown; material?: unknown };

        expect(fallback.passes).toBeUndefined();
        expect(meshComp.__type__).toBe('MeshRenderer');
        expect(meshComp.geometry).toEqual({ __type__: 'CubeGeometry' });
        expect(meshComp.material).toMatchObject({ __type__: 'ColorMaterial' });
        expect(fallback.root.children?.[0]?.components?.[0]).toMatchObject({ __type__: 'PerspectiveCamera' });

        // 传入组件回退几何/材质时优先使用
        const customGeometry = { __type__: 'PlaneGeometry', width: 2, height: 3 } as const;
        const customMaterial = {
            __type__: 'ColorMaterial',
            uniforms: { u_diffuseInput: { __type__: 'Color4', r: 1, g: 0, b: 0, a: 1 } },
        } as const;
        const custom = createFallbackPreviewView(fakeCanvas, {
            geometry: customGeometry as never,
            material: customMaterial as never,
        });
        const customComp = (custom.root.children?.[1]?.components?.[0] ?? {}) as { geometry?: unknown; material?: unknown };

        expect(customComp.geometry).toBe(customGeometry);
        expect(customComp.material).toBe(customMaterial);

        // 组件构造纯数据与回退能力验证
        const renderer = createVirtualMeshRenderer({ asset: createVirtualMeshAsset({ assetUrl: 'a.vgm' }) });

        expect(renderer.__type__).toBe('VirtualMeshRenderer');
    });

    it('resolvePreviewAssetUrl 解析相对/绝对/blob URL', () =>
    {
        expect(resolvePreviewAssetUrl('')).toBe('');
        expect(resolvePreviewAssetUrl('  ')).toBe('');
        expect(resolvePreviewAssetUrl('virtual-mesh/a.vgm', 'http://localhost:3000/'))
            .toBe('http://localhost:3000/virtual-mesh/a.vgm');
        expect(resolvePreviewAssetUrl('./virtual-mesh/a.vgm', 'http://localhost:3000/editor/index.html'))
            .toBe('http://localhost:3000/editor/virtual-mesh/a.vgm');
        expect(resolvePreviewAssetUrl('blob:http://localhost/abc', 'http://localhost:3000/')).toBe('blob:http://localhost/abc');
        expect(resolvePreviewAssetUrl('https://example.com/a.vgc', 'http://localhost:3000/')).toBe('https://example.com/a.vgc');
        expect(resolvePreviewAssetUrl('/virtual-mesh/a.vgm', 'http://localhost:3000/editor/')).toBe('/virtual-mesh/a.vgm');
        expect(resolvePreviewAssetUrl('//cdn.example.com/a.vgm')).toBe('//cdn.example.com/a.vgm');
    });
});
