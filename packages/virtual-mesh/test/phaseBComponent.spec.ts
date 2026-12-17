/**
 * #1062 Phase B 组件侧能力：回退网格抑制、运行时资产包围盒注入、缩略图字段校验。
 */
import { describe, expect, it } from 'vitest';
import { box3GetCenter, box3GetSize, logicOrThrow, reactive, type Object3D } from 'feng3d';
import {
    createVirtualMeshAsset,
    createVirtualMeshRenderer,
    isVirtualMeshFallbackSuppressed,
    setVirtualMeshFallbackSuppressed,
    setVirtualMeshRendererRuntimeBounds,
    validateVirtualMeshAsset,
} from '@feng3d/virtual-mesh';

describe('VirtualMeshRenderer Phase B 组件侧（#1062）', () =>
{
    it('缩略图字段：工厂保留、校验拒绝空串/非字符串', () =>
    {
        const asset = createVirtualMeshAsset({ assetUrl: 'virtual-mesh/a.vgm', thumbnail: 'a.virtualmesh.thumb.svg' });

        expect(asset.thumbnail).toBe('a.virtualmesh.thumb.svg');
        expect(validateVirtualMeshAsset(asset).ok).toBe(true);
        expect(validateVirtualMeshAsset({ ...asset, thumbnail: '' }).errors.join()).toContain('thumbnail');
        expect(validateVirtualMeshAsset({ ...asset, thumbnail: 123 }).errors.join()).toContain('thumbnail');
    });

    it('回退网格抑制：isVisibleAndEnabled 响应抑制开关，清除后恢复', () =>
    {
        const component = createVirtualMeshRenderer({ asset: createVirtualMeshAsset({ assetUrl: 'virtual-mesh/a.vgm' }) });
        const object: Object3D = { __type__: 'Object3D', name: 'VM', components: [component] };

        logicOrThrow(object);
        const logic = logicOrThrow(component);

        expect(logic.isVisibleAndEnabled.value).toBe(true);
        expect(isVirtualMeshFallbackSuppressed(component)).toBe(false);

        setVirtualMeshFallbackSuppressed(component, true);
        expect(isVirtualMeshFallbackSuppressed(component)).toBe(true);
        expect(logic.isVisibleAndEnabled.value).toBe(false);
        // 幂等：重复设置不重复触发
        setVirtualMeshFallbackSuppressed(component, true);
        expect(logic.isVisibleAndEnabled.value).toBe(false);

        // enabled=false 表示关闭虚拟几何走回退网格：回退网格仍可见；节点 activeSelf=false 才隐藏
        setVirtualMeshFallbackSuppressed(component, false);
        expect(logic.isVisibleAndEnabled.value).toBe(true);
        reactive(component).enabled = false;
        expect(logic.isVisibleAndEnabled.value).toBe(true);
        reactive(object).activeSelf = false;
        expect(logic.isVisibleAndEnabled.value).toBe(false);
        reactive(object).activeSelf = true;
        expect(logic.isVisibleAndEnabled.value).toBe(true);
    });

    it('运行时包围盒注入：selfLocalBounds / selfWorldBounds 使用资产 AABB 并随宿主变换换算', () =>
    {
        const component = createVirtualMeshRenderer({
            asset: createVirtualMeshAsset({ assetUrl: 'virtual-mesh/a.vgm' }),
            modelScale: 1,
        });
        const object: Object3D = {
            __type__: 'Object3D',
            name: 'VM',
            position: { x: 10, y: 20, z: 30 },
            components: [component],
        };

        logicOrThrow(object);
        const logic = logicOrThrow(component);
        const fallbackSize = box3GetSize(logic.selfLocalBounds.value);

        expect(fallbackSize.x).toBeGreaterThan(0);

        setVirtualMeshRendererRuntimeBounds(component, { min: [-1, -2, -3], max: [4, 6, 8] });
        const local = logic.selfLocalBounds.value;

        expect(local.min).toMatchObject({ x: -1, y: -2, z: -3 });
        expect(local.max).toMatchObject({ x: 4, y: 6, z: 8 });
        const worldCenter = box3GetCenter(logic.selfWorldBounds.value);

        // 对称 AABB 中心随宿主平移
        expect(worldCenter.x).toBeCloseTo(11.5, 5);
        expect(worldCenter.y).toBeCloseTo(22, 5);
        expect(worldCenter.z).toBeCloseTo(32.5, 5);

        // 相同值再次注入幂等；清除后回到回退几何包围盒
        setVirtualMeshRendererRuntimeBounds(component, { min: [-1, -2, -3], max: [4, 6, 8] });
        setVirtualMeshRendererRuntimeBounds(component, null);
        expect(box3GetSize(logic.selfLocalBounds.value).x).toBeCloseTo(fallbackSize.x, 5);
    });
});
