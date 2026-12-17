/**
 * 虚拟几何编辑器集成 Phase A（#1062）单元测试：
 * - `VirtualMeshAsset` 纯数据声明（默认值 / 校验 / 格式与相对路径解析 / 序列化往返）；
 * - `VirtualMeshRenderer` 场景组件（默认值 / 参数 → `VirtualMeshScene` 映射 / 序列化往返 /
 *   场景保存与加载 / 回退网格渲染 / 响应式更新）。
 */
import { describe, expect, it } from 'vitest';
import {
    isRenderable,
    logicOrThrow,
    reactive,
    serialization,
    type Object3D,
    type Scene,
} from 'feng3d';
import {
    createVirtualMeshAsset,
    createVirtualMeshRenderer,
    createVirtualMeshSceneFromRenderer,
    detectVirtualMeshAssetFormat,
    getVirtualMeshAssetDisplayName,
    isVirtualMeshAsset,
    normalizeVirtualMeshAssetPath,
    resolveVirtualMeshAssetFormat,
    resolveVirtualMeshAssetUrl,
    validateVirtualMeshAsset,
    VIRTUAL_MESH_ASSET_FILE_SUFFIX,
    virtualMeshAssetFileName,
    virtualMeshRendererLogic,
    type VirtualMeshAsset,
    type VirtualMeshRenderer,
} from '../src';

describe('VirtualMeshAsset 纯数据声明（#1062）', () =>
{
    it('createVirtualMeshAsset 补默认字段并保留元数据', () =>
    {
        const empty = createVirtualMeshAsset();

        expect(empty.__type__).toBe('VirtualMeshAsset');
        expect(empty.assetUrl).toBe('');
        expect(empty.format).toBe('auto');
        expect(validateVirtualMeshAsset(empty).ok).toBe(false);

        const asset = createVirtualMeshAsset({
            assetUrl: 'virtual-mesh/citadel_128.vgm',
            format: 'vgm',
            name: 'Citadel 128',
            sourceBytes: 2470327,
            sha256: '7c937be174eb659449032be0dd930bdb63c210148eaf7f83332fc12395e12646',
            sourceTriangles: 196608,
            totalClusters: 3520,
            totalPages: 200,
            totalGroups: 405,
            maxLodLevel: 9,
            assetId: 'asset-1',
        });

        expect(asset).toMatchObject({
            __type__: 'VirtualMeshAsset',
            assetUrl: 'virtual-mesh/citadel_128.vgm',
            format: 'vgm',
            name: 'Citadel 128',
            sourceBytes: 2470327,
            sourceTriangles: 196608,
            totalClusters: 3520,
            totalPages: 200,
            totalGroups: 405,
            maxLodLevel: 9,
            assetId: 'asset-1',
        });
        expect(validateVirtualMeshAsset(asset)).toEqual({ ok: true, errors: [] });
        expect(isVirtualMeshAsset(asset)).toBe(true);
        expect(isVirtualMeshAsset(null)).toBe(false);
        expect(isVirtualMeshAsset({ __type__: 'VirtualMeshRenderer' })).toBe(false);
        expect(virtualMeshAssetFileName('citadel_128')).toBe(`citadel_128${VIRTUAL_MESH_ASSET_FILE_SUFFIX}`);
        expect(VIRTUAL_MESH_ASSET_FILE_SUFFIX).toBe('.virtualmesh.json');
    });

    it('validateVirtualMeshAsset 逐项报告非法字段', () =>
    {
        expect(validateVirtualMeshAsset(null).ok).toBe(false);
        expect(validateVirtualMeshAsset({}).errors[0]).toContain('不是 VirtualMeshAsset');

        const bad = {
            __type__: 'VirtualMeshAsset',
            assetUrl: 'a\u0000b',
            format: 'obj',
            name: 123,
            sourceBytes: -1,
            sourceTriangles: 1.5,
            totalClusters: Number.NaN,
            totalPages: Number.POSITIVE_INFINITY,
            sha256: 'xyz',
        };

        const result = validateVirtualMeshAsset(bad);

        expect(result.ok).toBe(false);
        expect(result.errors.some((e) => e.includes('空字符'))).toBe(true);
        expect(result.errors.some((e) => e.includes('format 非法'))).toBe(true);
        expect(result.errors.some((e) => e.includes('name'))).toBe(true);
        expect(result.errors.some((e) => e.includes('sourceBytes'))).toBe(true);
        expect(result.errors.some((e) => e.includes('sourceTriangles'))).toBe(true);
        expect(result.errors.some((e) => e.includes('totalClusters'))).toBe(true);
        expect(result.errors.some((e) => e.includes('totalPages'))).toBe(true);
        expect(result.errors.some((e) => e.includes('sha256'))).toBe(true);
        expect(validateVirtualMeshAsset({ __type__: 'VirtualMeshAsset', assetUrl: '' }).errors[0]).toContain('assetUrl');
        expect(validateVirtualMeshAsset({ __type__: 'VirtualMeshAsset', assetUrl: 'a.vgm' }).ok).toBe(true);
    });

    it('按后缀嗅探格式 / 有效格式回退 / 展示名', () =>
    {
        expect(detectVirtualMeshAssetFormat('a.VGM?x=1#h')).toBe('vgm');
        expect(detectVirtualMeshAssetFormat('dir/b.vgc')).toBe('vgc');
        expect(detectVirtualMeshAssetFormat('dir/b')).toBe('auto');
        expect(resolveVirtualMeshAssetFormat({ assetUrl: 'a.vgc', format: 'auto' })).toBe('vgc');
        expect(resolveVirtualMeshAssetFormat({ assetUrl: 'a.vgm', format: 'vgc' })).toBe('vgc');
        expect(resolveVirtualMeshAssetFormat({ assetUrl: 'a.bin' })).toBe('vgm');
        expect(getVirtualMeshAssetDisplayName({ assetUrl: 'x/y/model.vgm?t=1' })).toBe('model.vgm');
        expect(getVirtualMeshAssetDisplayName({ assetUrl: '', name: '命名资产' })).toBe('命名资产');
        expect(getVirtualMeshAssetDisplayName({ assetUrl: '' })).toBe('(未命名虚拟几何资产)');
    });

    it('相对路径归一化与基准解析（文件路径 / 页面 URL / 绝对路径 / blob）', () =>
    {
        expect(normalizeVirtualMeshAssetPath('a\\b\\..\\c//d')).toBe('a/c/d');
        expect(normalizeVirtualMeshAssetPath('/a/./b/../c')).toBe('/a/c');
        expect(normalizeVirtualMeshAssetPath('../x/../../y')).toBe('../../y');

        expect(resolveVirtualMeshAssetUrl('')).toBe('');
        expect(resolveVirtualMeshAssetUrl('  ')).toBe('');
        expect(resolveVirtualMeshAssetUrl('./virtual-mesh/a.vgm')).toBe('virtual-mesh/a.vgm');
        expect(resolveVirtualMeshAssetUrl('virtual-mesh/a.vgm', 'scenes/default.scene.json'))
            .toBe('scenes/virtual-mesh/a.vgm');
        expect(resolveVirtualMeshAssetUrl('../virtual-mesh/a.vgm', 'Assets/scene/a.scene.json'))
            .toBe('Assets/virtual-mesh/a.vgm');
        expect(resolveVirtualMeshAssetUrl('virtual-mesh/a.vgm', 'scenes/')).toBe('scenes/virtual-mesh/a.vgm');
        expect(resolveVirtualMeshAssetUrl('/virtual-mesh/a.vgm', 'scenes/default.scene.json'))
            .toBe('/virtual-mesh/a.vgm');
        expect(resolveVirtualMeshAssetUrl('https://example.com/a.vgm', 'scenes/default.scene.json'))
            .toBe('https://example.com/a.vgm');
        expect(resolveVirtualMeshAssetUrl('//cdn.example.com/a.vgm')).toBe('//cdn.example.com/a.vgm');
        expect(resolveVirtualMeshAssetUrl('blob:http://localhost/abc', 'scenes/default.scene.json'))
            .toBe('blob:http://localhost/abc');
        expect(resolveVirtualMeshAssetUrl('virtual-mesh/a.vgm', 'http://localhost:3000/preview/editor/'))
            .toBe('http://localhost:3000/preview/editor/virtual-mesh/a.vgm');
        expect(resolveVirtualMeshAssetUrl('./virtual-mesh/a.vgm', 'http://localhost:3000/preview/editor/index.html'))
            .toBe('http://localhost:3000/preview/editor/virtual-mesh/a.vgm');
        // 非法 URL 基准回退到相对归一化
        expect(resolveVirtualMeshAssetUrl('a.vgm', 'http://[::1')).toBe('a.vgm');
    });

    it('VirtualMeshAsset 经 serialization.serialize / deserialize 往返一致', () =>
    {
        const asset = createVirtualMeshAsset({
            assetUrl: './virtual-mesh/citadel_128.vgm',
            format: 'auto',
            name: '预览资产',
            sourceBytes: 2470327,
            totalClusters: 3520,
            maxLodLevel: 9,
        });
        const json = JSON.parse(JSON.stringify(serialization.serialize(asset)));
        const restored = serialization.deserialize<VirtualMeshAsset>(json);

        expect(restored).toEqual(asset);
        expect(isVirtualMeshAsset(restored)).toBe(true);
        expect(validateVirtualMeshAsset(restored).ok).toBe(true);
    });
});

describe('VirtualMeshRenderer 场景组件与序列化（#1062）', () =>
{
    it('createVirtualMeshRenderer 补默认参数并映射到 VirtualMeshScene', () =>
    {
        const renderer = createVirtualMeshRenderer({
            asset: createVirtualMeshAsset({ assetUrl: './virtual-mesh/citadel_128.vgc' }),
        });

        expect(renderer.__type__).toBe('VirtualMeshRenderer');
        expect(renderer.enabled).toBe(true);
        expect(renderer.errorThresholdPx).toBe(1);
        expect(renderer.modelScale).toBe(1);
        expect(renderer.debugMode).toBe('shaded');
        expect(renderer.mode).toBe('virtual');
        expect(renderer.frustumCulling).toBe(true);
        expect(renderer.backfaceCulling).toBe(true);
        expect(renderer.occlusionCulling).toBe(true);
        expect(renderer.visibilityBuffer).toBe(false);
        expect(renderer.materialCount).toBe(1);
        expect(renderer.streaming).toBe(false);
        expect(renderer.memoryBudgetMB).toBe(8);
        expect(renderer.feedbackMode).toBe('gpu');
        // 回退网格几何/材质显式写入（关闭虚拟几何 → 现有网格渲染；同时满足引擎阴影收集读取 material）
        expect(renderer.geometry).toEqual({ __type__: 'CubeGeometry' });
        expect(renderer.material).toMatchObject({ __type__: 'StandardMaterial' });

        const sceneData = createVirtualMeshSceneFromRenderer(renderer, 7);

        expect(sceneData).toMatchObject({
            __type__: 'VirtualMeshScene',
            assetUrl: './virtual-mesh/citadel_128.vgc',
            errorThresholdPx: 1,
            modelScale: 1,
            debugMode: 'shaded',
            mode: 'virtual',
            frustumCulling: true,
            backfaceCulling: true,
            occlusionCulling: true,
            visibilityBuffer: false,
            materialCount: 1,
            revision: 7,
        });

        const custom = createVirtualMeshRenderer({
            asset: createVirtualMeshAsset({ assetUrl: 'a.vgm', format: 'vgm' }),
            enabled: false,
            errorThresholdPx: 2.5,
            modelScale: 10,
            debugMode: 'lod',
            mode: 'static',
            frustumCulling: false,
            backfaceCulling: false,
            occlusionCulling: false,
            visibilityBuffer: true,
            materialCount: 4,
            streaming: true,
            memoryBudgetMB: 16,
            workerCount: 2,
            feedbackMode: 'cpu',
            geometry: { __type__: 'CubeGeometry' },
            castShadows: false,
            receiveShadows: false,
            renderWhenLoaded: true,
            morphWeights: [0.5],
        });

        expect(custom.enabled).toBe(false);
        expect(custom.geometry).toEqual({ __type__: 'CubeGeometry' });
        expect(custom.castShadows).toBe(false);
        expect(custom.morphWeights).toEqual([0.5]);
        expect(createVirtualMeshSceneFromRenderer(custom)).toMatchObject({
            assetUrl: 'a.vgm',
            errorThresholdPx: 2.5,
            modelScale: 10,
            debugMode: 'lod',
            mode: 'static',
            frustumCulling: false,
            backfaceCulling: false,
            occlusionCulling: false,
            visibilityBuffer: true,
            materialCount: 4,
            revision: 0,
        });
        // 空参数构造也安全
        expect(createVirtualMeshRenderer().asset.assetUrl).toBe('');
        expect(createVirtualMeshSceneFromRenderer({ __type__: 'VirtualMeshRenderer' } as VirtualMeshRenderer)).toMatchObject({
            assetUrl: '',
            errorThresholdPx: 1,
            mode: 'virtual',
        });
    });

    it('Logic 补默认、派生场景数据并响应参数写入；回退渲染标记随手修复', () =>
    {
        const renderer = createVirtualMeshRenderer({
            asset: createVirtualMeshAsset({ assetUrl: './virtual-mesh/citadel_128.vgm' }),
            errorThresholdPx: 1.5,
            debugMode: 'cluster',
        });
        // 模拟旧数据缺失字段（§11.5 工厂补默认）
        const legacy = { __type__: 'VirtualMeshRenderer', asset: { __type__: 'VirtualMeshAsset', assetUrl: 'x.vgm' } } as unknown as VirtualMeshRenderer;
        const legacyLogic = virtualMeshRendererLogic(legacy);

        expect(legacyLogic.asset.assetUrl).toBe('x.vgm');
        expect(legacyLogic.virtualMeshEnabled).toBe(true);
        expect(legacyLogic.fallbackActive).toBe(false);
        expect(legacy.enabled).toBe(true);
        // 旧数据/手写数据缺 geometry/material 时由工厂补默认回退网格（引擎阴影收集假定 material 存在）
        expect(legacy.geometry).toEqual({ __type__: 'CubeGeometry' });
        expect(legacy.material).toMatchObject({ __type__: 'StandardMaterial' });

        // 缺失 asset 的脏数据回退为空资产
        const noAsset = { __type__: 'VirtualMeshRenderer' } as unknown as VirtualMeshRenderer;
        const noAssetLogic = virtualMeshRendererLogic(noAsset);

        expect(noAsset.asset.assetUrl).toBe('');
        expect(noAssetLogic.virtualMeshEnabled).toBe(false);
        expect(noAsset.geometry).toEqual({ __type__: 'CubeGeometry' });
        expect(noAsset.material).toMatchObject({ __type__: 'StandardMaterial' });

        const r_logic = logicOrThrow(renderer);

        expect(r_logic.virtualMeshScene.value).toMatchObject({
            assetUrl: './virtual-mesh/citadel_128.vgm',
            errorThresholdPx: 1.5,
            debugMode: 'cluster',
        });
        expect(r_logic.asset.assetUrl).toBe('./virtual-mesh/citadel_128.vgm');
        expect(r_logic.virtualMeshEnabled).toBe(true);
        expect(r_logic.fallbackActive).toBe(false);
        expect(isRenderable(renderer)).toBe(true);

        // 挂到 Object3D 上（由 EntityLogic 的组件 effect 注入宿主）才能走完整 Renderable 链
        const host: Object3D = { __type__: 'Object3D', name: 'VMHost', components: [renderer] };
        logicOrThrow(host);

        // 经响应式代理写入组件字段：派生场景数据与回退标记自动更新
        reactive(renderer).errorThresholdPx = 3.25;
        reactive(renderer).modelScale = 0.1;
        reactive(renderer).debugMode = 'occlusion';
        reactive(renderer).occlusionCulling = false;
        reactive(renderer).visibilityBuffer = true;
        reactive(renderer).enabled = false;

        expect(r_logic.virtualMeshScene.value).toMatchObject({
            errorThresholdPx: 3.25,
            modelScale: 0.1,
            debugMode: 'occlusion',
            occlusionCulling: false,
            visibilityBuffer: true,
        });
        expect(r_logic.fallbackActive).toBe(true);
        expect(r_logic.virtualMeshEnabled).toBe(false);

        // 回退网格渲染：包围盒来自回退几何（默认 Cube）
        expect(r_logic.selfLocalBounds.value.max.x).toBeGreaterThan(0);
        const ro = r_logic.renderObject.value;

        expect(ro).toBeTruthy();
        expect(ro.bindingResources).toBeTruthy();

        r_logic.dispose();
    });

    it('场景保存/加载：含 VirtualMeshRenderer 组件的纯数据场景序列化往返等价', () =>
    {
        const sceneRoot: Object3D = {
            __type__: 'Object3D',
            name: 'VMScene',
            components: [{
                __type__: 'Scene',
                background: { __type__: 'Color4', r: 0.03, g: 0.035, b: 0.048, a: 1 },
            }] as unknown as Scene[],
            children: [{
                __type__: 'Object3D',
                name: 'VirtualMeshObject',
                position: { x: 1, y: 2, z: 3 },
                components: [createVirtualMeshRenderer({
                    asset: createVirtualMeshAsset({
                        assetUrl: 'virtual-mesh/citadel_128.vgm',
                        format: 'vgm',
                        sourceBytes: 2470327,
                        totalClusters: 3520,
                    }),
                    errorThresholdPx: 2.0,
                    modelScale: 10,
                    debugMode: 'lod',
                    streaming: true,
                    memoryBudgetMB: 16,
                    workerCount: 2,
                    feedbackMode: 'cpu',
                    occlusionCulling: false,
                    visibilityBuffer: true,
                    materialCount: 2,
                    geometry: { __type__: 'PlaneGeometry', width: 2, height: 2 },
                    material: {
                        __type__: 'ColorMaterial',
                        uniforms: { u_diffuseInput: { __type__: 'Color4', r: 0.2, g: 0.4, b: 0.8, a: 1 } },
                    },
                })],
            }],
        };

        // 保存：serialization.serialize → JSON 文本
        const saved = JSON.parse(JSON.stringify(serialization.serialize(sceneRoot)));
        const savedText = JSON.stringify(saved, null, 2);

        expect(savedText).toContain('"__type__": "VirtualMeshRenderer"');
        expect(savedText).toContain('"__type__": "VirtualMeshAsset"');
        expect(savedText).toContain('"assetUrl": "virtual-mesh/citadel_128.vgm"');

        // 加载：JSON 文本 → deserialize → logic 访问组件
        const loaded = serialization.deserialize<Object3D>(JSON.parse(savedText));
        const rootLogic = logicOrThrow(loaded);
        const vmObject = rootLogic.children.find((child) => child.name === 'VirtualMeshObject');

        expect(vmObject).toBeDefined();
        const component = logicOrThrow(vmObject!).getComponent<VirtualMeshRenderer>('VirtualMeshRenderer');

        expect(component, '加载后必须能取到 VirtualMeshRenderer 组件').toBeTruthy();
        expect(component.asset).toMatchObject({
            __type__: 'VirtualMeshAsset',
            assetUrl: 'virtual-mesh/citadel_128.vgm',
            format: 'vgm',
            sourceBytes: 2470327,
            totalClusters: 3520,
        });
        expect(component).toMatchObject({
            errorThresholdPx: 2,
            modelScale: 10,
            debugMode: 'lod',
            streaming: true,
            memoryBudgetMB: 16,
            workerCount: 2,
            feedbackMode: 'cpu',
            occlusionCulling: false,
            visibilityBuffer: true,
            materialCount: 2,
        });
        expect(component.geometry).toEqual({ __type__: 'PlaneGeometry', width: 2, height: 2 });
        expect(component.material).toMatchObject({ __type__: 'ColorMaterial' });
        expect(logicOrThrow(component).virtualMeshScene.value).toMatchObject({
            assetUrl: 'virtual-mesh/citadel_128.vgm',
            errorThresholdPx: 2,
            modelScale: 10,
            debugMode: 'lod',
            occlusionCulling: false,
            visibilityBuffer: true,
            materialCount: 2,
        });
        // 再次序列化再反序列化：组件数据与资产元数据保持一致（幂等往返；
        // 引擎挂载后会把子对象 `children` 预填为 []，因此整树文本允许该规范化字段差异）
        const reloaded = serialization.deserialize<Object3D>(JSON.parse(JSON.stringify(serialization.serialize(loaded))));
        const reloadedObject = logicOrThrow(reloaded).children.find((child) => child.name === 'VirtualMeshObject');
        const reloadedComponent = logicOrThrow(reloadedObject!).getComponent<VirtualMeshRenderer>('VirtualMeshRenderer');

        expect(reloadedComponent.asset).toEqual(component.asset);
        expect(reloadedComponent).toMatchObject({
            errorThresholdPx: 2,
            modelScale: 10,
            debugMode: 'lod',
            streaming: true,
            memoryBudgetMB: 16,
            feedbackMode: 'cpu',
            occlusionCulling: false,
            visibilityBuffer: true,
            materialCount: 2,
        });
    });

    it('相对路径资源引用：按场景文件目录解析资产地址', () =>
    {
        const renderer = createVirtualMeshRenderer({
            asset: createVirtualMeshAsset({ assetUrl: '../virtual-mesh/hero.vgc' }),
        });
        const scenePath = 'Assets/scenes/hero.scene.json';
        const resolved = resolveVirtualMeshAssetUrl(renderer.asset.assetUrl, scenePath);

        expect(resolved).toBe('Assets/virtual-mesh/hero.vgc');
        expect(createVirtualMeshSceneFromRenderer(renderer).assetUrl).toBe('../virtual-mesh/hero.vgc');
    });
});
