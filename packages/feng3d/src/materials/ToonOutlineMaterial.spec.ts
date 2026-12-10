import { describe, expect, it } from 'vitest';

// 必须最先：在任何 @feng3d/webgpu 间接导入之前 stub 全局
import '../test/webgpu-stub';

import { logicOrThrow } from '@feng3d/reactivity';
import type { RenderObject } from '@feng3d/webgpu';
import './ToonOutlineMaterial';
import type { MaterialLogic } from './Material';
import { resolveToonOutlineUniforms, type ToonOutlineMaterial } from './ToonOutlineMaterial';

/**
 * ToonOutlineMaterial 的无 GPU 单测：默认 uniform、正反面剔除与深度写入。
 */
describe('ToonOutlineMaterial', () =>
{
    it('默认黑色描边、宽度 0.03；负宽度夹到 0', () =>
    {
        expect(resolveToonOutlineUniforms()).toEqual({
            u_outlineColor: { __type__: 'Color4', r: 0, g: 0, b: 0, a: 1 },
            u_outlineWidth: 0.03,
        });
        expect(resolveToonOutlineUniforms({ u_outlineWidth: -0.5 }).u_outlineWidth).toBe(0);
    });

    it('pipeline 只画背面（cullFace = front），默认写深度', () =>
    {
        const material: ToonOutlineMaterial = { __type__: 'ToonOutlineMaterial' };
        const l = logicOrThrow(material) as MaterialLogic;
        const renderObject = {} as RenderObject;

        l.beforeRender(renderObject);

        expect((renderObject.pipeline?.primitive as { cullFace?: string }).cullFace).toBe('front');
        expect((renderObject.pipeline?.depthStencil as { depthWriteEnabled?: boolean }).depthWriteEnabled).toBe(true);

        const bindingResources = renderObject.bindingResources as unknown as {
            material_uniforms: { value: Record<string, unknown> };
        };
        expect(bindingResources.material_uniforms.value.u_outlineWidth).toBe(0.03);
    });

    it('数据字段原样参与 JSON 序列化', () =>
    {
        const material: ToonOutlineMaterial = {
            __type__: 'ToonOutlineMaterial',
            uniforms: { u_outlineColor: { __type__: 'Color4', r: 1, g: 0, b: 0, a: 1 }, u_outlineWidth: 0.1 },
            depthWrite: false,
        };

        expect(JSON.parse(JSON.stringify(material))).toEqual(material);
    });
});
