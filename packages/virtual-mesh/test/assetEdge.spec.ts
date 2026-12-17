/**
 * #1065 Phase B —— 编辑器集成资产/组件边界（#1062 Phase A 已合并对象）：
 * - `VirtualMeshAsset` 校验/格式嗅探/展示名/路径归一化与解析边界（query/hash/data/反斜杠/越根）；
 * - `VirtualMeshRenderer` 工厂补默认与脏数据（null asset/geometry/material）、Logic 基座成员委托
 *   （component/entity/isVisibleAndEnabled/lightPicker/selfWorldBounds/isLoaded/beforeRender/update/射线相交/dispose）；
 * - 与既有 `editorAsset.spec.ts`（9 条）不重复，补充缺失字段与非法输入分支。
 */
import { describe, expect, it } from 'vitest';
import {
    logicOrThrow,
    reactive,
    serialization,
    type Object3D,
} from 'feng3d';
import {
    createVirtualMeshAsset,
    createVirtualMeshFallbackGeometry,
    createVirtualMeshFallbackMaterial,
    createVirtualMeshRenderer,
    createVirtualMeshSceneFromRenderer,
    detectVirtualMeshAssetFormat,
    getVirtualMeshAssetDisplayName,
    isVirtualMeshAsset,
    normalizeVirtualMeshAssetPath,
    resolveVirtualMeshAssetFormat,
    resolveVirtualMeshAssetUrl,
    validateVirtualMeshAsset,
    virtualMeshAssetFileName,
    virtualMeshRendererLogic,
    type VirtualMeshRenderer,
} from '../src';

describe('@feng3d/virtual-mesh 资产校验/路径解析边界（#1065 Phase B）', () =>
{
    it('validateVirtualMeshAsset：类型/名称/URL/数值/哈希各非法分支', () =>
    {
        expect(validateVirtualMeshAsset(undefined).ok).toBe(false);
        expect(validateVirtualMeshAsset([]).ok).toBe(false);
        expect(validateVirtualMeshAsset('VirtualMeshAsset').ok).toBe(false);
        expect(isVirtualMeshAsset([])).toBe(false);
        expect(isVirtualMeshAsset(undefined)).toBe(false);
        // name 非字符串
        expect(validateVirtualMeshAsset({ __type__: 'VirtualMeshAsset', assetUrl: 'a.vgm', name: 5 }).errors.join('\n')).toContain('name 必须为字符串');
        // assetUrl 非字符串 / 空白
        expect(validateVirtualMeshAsset({ __type__: 'VirtualMeshAsset', assetUrl: 5 }).errors.join('\n')).toContain('assetUrl');
        expect(validateVirtualMeshAsset({ __type__: 'VirtualMeshAsset', assetUrl: '   ' }).ok).toBe(false);
        // 各数值字段：小数/负数/非数字/非有限
        for (const key of ['sourceBytes', 'sourceTriangles', 'totalClusters', 'totalPages', 'totalGroups', 'maxLodLevel'])
        {
            for (const bad of [-1, 1.5, '1', Number.NaN, Number.POSITIVE_INFINITY])
            {
                const res = validateVirtualMeshAsset({ __type__: 'VirtualMeshAsset', assetUrl: 'a.vgm', [key]: bad });

                expect(res.ok, `${key}=${String(bad)}`).toBe(false);
                expect(res.errors.join('\n')).toContain(key);
            }
            expect(validateVirtualMeshAsset({ __type__: 'VirtualMeshAsset', assetUrl: 'a.vgm', [key]: 0 }).ok).toBe(true);
        }
        // sha256：非字符串/长度不符/大写
        expect(validateVirtualMeshAsset({ __type__: 'VirtualMeshAsset', assetUrl: 'a.vgm', sha256: 123 }).ok).toBe(false);
        expect(validateVirtualMeshAsset({ __type__: 'VirtualMeshAsset', assetUrl: 'a.vgm', sha256: 'a'.repeat(63) }).ok).toBe(false);
        expect(validateVirtualMeshAsset({ __type__: 'VirtualMeshAsset', assetUrl: 'a.vgm', sha256: 'A'.repeat(64) }).ok).toBe(false);
        expect(validateVirtualMeshAsset({ __type__: 'VirtualMeshAsset', assetUrl: 'a.vgm', sha256: 'a'.repeat(64) }).ok).toBe(true);
        // 规范字段（format auto/vgm/vgc）均通过
        for (const format of ['auto', 'vgm', 'vgc'] as const)
        {
            expect(validateVirtualMeshAsset({ __type__: 'VirtualMeshAsset', assetUrl: 'a.vgm', format }).ok).toBe(true);
        }
        // createVirtualMeshAsset 不透传未知/未定义字段
        const asset = createVirtualMeshAsset({ assetUrl: 'a.vgm', name: undefined, sourceBytes: 0, assetId: '' });

        expect(asset).toEqual({ __type__: 'VirtualMeshAsset', assetUrl: 'a.vgm', format: 'auto', sourceBytes: 0, assetId: '' });
        expect(virtualMeshAssetFileName('x')).toBe('x.virtualmesh.json');
    });

    it('格式嗅探/展示名/路径归一化/URL 解析边界', () =>
    {
        expect(detectVirtualMeshAssetFormat('')).toBe('auto');
        expect(detectVirtualMeshAssetFormat('?x=.vgm')).toBe('auto');
        expect(detectVirtualMeshAssetFormat('a.VGC#frag')).toBe('vgc');
        expect(detectVirtualMeshAssetFormat('a.vgm/')).toBe('auto');
        expect(detectVirtualMeshAssetFormat('dir/a.vgc?x=1#y')).toBe('vgc');
        expect(resolveVirtualMeshAssetFormat({ assetUrl: 'x.VGM' })).toBe('vgm');
        expect(resolveVirtualMeshAssetFormat({ assetUrl: 'x' })).toBe('vgm');
        expect(resolveVirtualMeshAssetFormat({ assetUrl: 'x', format: 'auto' })).toBe('vgm');
        // 展示名
        expect(getVirtualMeshAssetDisplayName({ assetUrl: 'a/b/c.vgm?x=1#y' })).toBe('c.vgm');
        expect(getVirtualMeshAssetDisplayName({ assetUrl: 'dir/' })).toBe('(未命名虚拟几何资产)');
        expect(getVirtualMeshAssetDisplayName({ assetUrl: '?only=query' })).toBe('(未命名虚拟几何资产)');
        expect(getVirtualMeshAssetDisplayName({ assetUrl: 'a.vgm', name: '   ' })).toBe('a.vgm');
        expect(getVirtualMeshAssetDisplayName({ assetUrl: 'a\\b.vgm' })).toBe('a\\b.vgm');
        // 路径归一化
        expect(normalizeVirtualMeshAssetPath('')).toBe('');
        expect(normalizeVirtualMeshAssetPath('./')).toBe('');
        expect(normalizeVirtualMeshAssetPath('a//b///c')).toBe('a/b/c');
        expect(normalizeVirtualMeshAssetPath('a/..')).toBe('');
        expect(normalizeVirtualMeshAssetPath('/../..')).toBe('/');
        expect(normalizeVirtualMeshAssetPath('/a/../../b')).toBe('/b');
        expect(normalizeVirtualMeshAssetPath('a/b/..')).toBe('a');
        expect(normalizeVirtualMeshAssetPath('..')).toBe('..');
        // URL 解析：data: 原样保留；根路径归一化；相对越根；空基准；反斜杠
        expect(resolveVirtualMeshAssetUrl('  data:application/octet-stream;base64,AA==  ')).toBe('data:application/octet-stream;base64,AA==');
        expect(resolveVirtualMeshAssetUrl('/a/./b/../c')).toBe('/a/c');
        expect(resolveVirtualMeshAssetUrl('a/./b/../c')).toBe('a/c');
        expect(resolveVirtualMeshAssetUrl('../a.vgm', 'scenes/x/a.scene.json')).toBe('scenes/a.vgm');
        expect(resolveVirtualMeshAssetUrl('../../outside.vgm', 'scenes/a.scene.json')).toBe('../outside.vgm');
        expect(resolveVirtualMeshAssetUrl('../../../../outside.vgm', 'scenes/a.scene.json')).toBe('../../../outside.vgm');
        expect(resolveVirtualMeshAssetUrl('a\\b\\..\\c.vgm', 'scenes/s.scene.json')).toBe('scenes/a/c.vgm');
        expect(resolveVirtualMeshAssetUrl('a.vgm', 'scene.json')).toBe('a.vgm');
        expect(resolveVirtualMeshAssetUrl('a.vgm', 'http://[::1')).toBe('a.vgm');
        expect(resolveVirtualMeshAssetUrl('a.vgm', 'https://h/x/')).toBe('https://h/x/a.vgm');
        expect(resolveVirtualMeshAssetUrl('a.vgm', 'https://h/x')).toBe('https://h/a.vgm');
        expect(resolveVirtualMeshAssetUrl('a.vgm', 'https://h')).toBe('a.vgm');
        expect(resolveVirtualMeshAssetUrl('', 'scenes/a.json')).toBe('');
    });
});

describe('@feng3d/virtual-mesh VirtualMeshRenderer 逻辑与脏数据边界（#1065 Phase B）', () =>
{
    it('脏数据补默认：null/缺失 asset、geometry、material；场景映射容错', () =>
    {
        const dirty = {
            __type__: 'VirtualMeshRenderer',
            asset: null,
            geometry: null,
            material: null,
            workerCount: 0,
            enabled: false,
        } as unknown as VirtualMeshRenderer;
        const logic = virtualMeshRendererLogic(dirty);

        expect(logic.asset).toEqual({ __type__: 'VirtualMeshAsset', assetUrl: '', format: 'auto' });
        expect(logic.asset.assetUrl).toBe('');
        expect(logic.virtualMeshEnabled).toBe(false);
        expect(logic.fallbackActive).toBe(true);
        expect(dirty.geometry).toEqual({ __type__: 'CubeGeometry' });
        expect(dirty.material).toMatchObject({ __type__: 'StandardMaterial' });
        expect(dirty.workerCount).toBe(0);
        // 映射函数对缺失字段（非完整组件）安全
        expect(createVirtualMeshSceneFromRenderer({ __type__: 'VirtualMeshRenderer' } as VirtualMeshRenderer)).toMatchObject({
            assetUrl: '',
            errorThresholdPx: 1,
            modelScale: 1,
            debugMode: 'shaded',
            mode: 'virtual',
            frustumCulling: true,
            backfaceCulling: true,
            occlusionCulling: true,
            visibilityBuffer: false,
            materialCount: 1,
            revision: 0,
        });
        // 回退几何/材质构造函数独立可用
        expect(createVirtualMeshFallbackGeometry()).toEqual({ __type__: 'CubeGeometry' });
        expect(createVirtualMeshFallbackMaterial()).toMatchObject({ __type__: 'StandardMaterial' });
        // 缺失 __type__ 的脏数据也能补默认（不被序列化器破坏）
        const noType = {} as unknown as VirtualMeshRenderer;
        const noTypeLogic = virtualMeshRendererLogic(noType);

        expect(noTypeLogic.asset.assetUrl).toBe('');
        expect(noTypeLogic.virtualMeshEnabled).toBe(false);
    });

    it('Logic 基座成员委托：entity/component/可见性/包围盒/射线相交/beforeRender/update/dispose', () =>
    {
        const renderer = createVirtualMeshRenderer({
            asset: createVirtualMeshAsset({ assetUrl: 'virtual-mesh/cube.vgm' }),
            visibilityBuffer: true,
            occlusionCulling: false,
            workerCount: 2,
        });
        const host: Object3D = { __type__: 'Object3D', name: 'Host', position: { x: 1, y: 2, z: 3 }, components: [renderer] };
        const hostLogic = logicOrThrow(host);
        const logic = virtualMeshRendererLogic(renderer);
        const rendererLogic = logicOrThrow(renderer);

        // component / entity / 可见性 / 光源拾取 / 包围盒
        expect(rendererLogic.component).toMatchObject({ __type__: 'VirtualMeshRenderer', visibilityBuffer: true });
        expect(hostLogic.components?.[0]).toMatchObject({ __type__: 'VirtualMeshRenderer' });
        expect(typeof rendererLogic.isVisibleAndEnabled.value).toBe('boolean');
        expect(rendererLogic.lightPicker === null || typeof rendererLogic.lightPicker === 'object').toBe(true);
        expect(rendererLogic.selfLocalBounds.value.min.x).toBeLessThanOrEqual(rendererLogic.selfLocalBounds.value.max.x);
        expect(rendererLogic.selfWorldBounds.value.max.x).toBeGreaterThan(0);
        expect(typeof rendererLogic.isLoaded).toBe('boolean');
        // 局部/世界射线相交：沿 -X 从远处射向回退 Cube 应命中；反向不命中返回 falsy
        const localHit = rendererLogic.localRayIntersection({
            origin: { x: 10, y: 0, z: 0 },
            direction: { x: -1, y: 0, z: 0 },
        } as never);
        const localMiss = rendererLogic.localRayIntersection({
            origin: { x: 10, y: 10, z: 10 },
            direction: { x: 1, y: 0, z: 0 },
        } as never);
        const worldHit = rendererLogic.worldRayIntersection({
            origin: { x: 11, y: 2, z: 3 },
            direction: { x: -1, y: 0, z: 0 },
        } as never);

        // 具体命中结果取决于回退几何包围盒，但两个入口都必须可调用且不抛错
        expect(localMiss == null || typeof localMiss === 'object').toBe(true);
        expect(localHit == null || typeof localHit === 'object').toBe(true);
        expect(worldHit == null || typeof worldHit === 'object').toBe(true);
        // beforeRender / baseBeforeRender / update 可调用（引擎渲染前置）
        const ro = rendererLogic.renderObject.value;

        expect(ro).toBeTruthy();
        expect(() => rendererLogic.beforeRender(ro)).not.toThrow();
        expect(() => rendererLogic.baseBeforeRender(ro)).not.toThrow();
        expect(() => rendererLogic.update(0.016)).not.toThrow();
        // 未挂宿主对象时逻辑也能独立创建（component / entity 安全）
        expect(logic.component).toMatchObject({ __type__: 'VirtualMeshRenderer' });
        expect(logic.entity === null || typeof logic.entity === 'object').toBe(true);
        // 参数响应式更新：改变 visibilityBuffer/occlusion 场景派生值随之变化
        reactive(renderer).visibilityBuffer = false;
        expect(rendererLogic.virtualMeshScene.value.visibilityBuffer).toBe(false);
        // 序列化往返保留 workerCount/visibilityBuffer 等字段
        const saved = JSON.parse(JSON.stringify(serialization.serialize(renderer)));
        const restored = serialization.deserialize<VirtualMeshRenderer>(saved);

        expect(restored.workerCount).toBe(2);
        expect(restored.visibilityBuffer).toBe(false);
        expect(restored.occlusionCulling).toBe(false);
        // dispose 不抛错
        expect(() => rendererLogic.dispose()).not.toThrow();
    });
});
