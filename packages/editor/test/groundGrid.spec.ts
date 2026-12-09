import { describe, expect, it } from 'vitest';
import { reactive } from '@feng3d/reactivity';
import type { RenderObject } from '@feng3d/webgpu';
import { createGroundGridGeometry } from '../src/feng3d/GroundGrid';
import type { GroundGridMaterial } from '../src/feng3d/GroundGridMaterial';
import { groundGridMaterialLogic } from '../src/feng3d/GroundGridMaterial';
import { getGroundGridShaderWGSL } from '../src/feng3d/shaders/groundGrid';

describe('GroundGrid', () =>
{
    it('用单个覆盖面承载屏幕空间网格，避免上百条亚像素三角形', () =>
    {
        const geometry = createGroundGridGeometry(50);

        expect(geometry.positions).toHaveLength(4 * 3);
        expect(geometry.indices).toEqual([0, 1, 2, 0, 2, 3]);
        expect(geometry.positions).toEqual([
            -50, 0, -50,
            -50, 0, 50,
            50, 0, 50,
            50, 0, -50,
        ]);
    });

    it('着色器用屏幕导数保持线宽，并按相机距离淡出', () =>
    {
        const shader = getGroundGridShaderWGSL();

        expect(shader.fragment).toContain('dpdx(');
        expect(shader.fragment).toContain('dpdy(');
        expect(shader.fragment).toContain('smoothstep(');
        expect(shader.fragment).toContain('gridMinorScaled');
        expect(shader.fragment).toContain('gridMajorScaled');
        expect(shader.fragment).not.toContain('material_uniforms.u_specular');
    });

    it('网格材质不写深度、不剔除面并启用 alpha 混合', () =>
    {
        const logic = groundGridMaterialLogic({ __type__: 'GroundGridMaterial' });
        const renderObject = {} as RenderObject;

        logic.beforeRender(renderObject);

        const pipeline = renderObject.pipeline as unknown as {
            fragment: { targets: { blend: Record<string, unknown> }[] };
            primitive: Record<string, unknown>;
            depthStencil: Record<string, unknown>;
        };
        expect(logic.isTransparent).toBe(true);
        expect(pipeline.fragment.targets[0]!.blend).toEqual({
            color: { operation: 'add', srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
            alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
        });
        expect(pipeline.primitive.cullFace).toBe('none');
        expect(pipeline.depthStencil.depthWriteEnabled).toBe(false);
    });

    it('材质 uniforms 从纯数据对象读取并能响应修改', () =>
    {
        const material: GroundGridMaterial = {
            __type__: 'GroundGridMaterial',
            uniforms: { u_fadeStart: 8, u_fadeEnd: 24 },
        };
        const logic = groundGridMaterialLogic(material);
        const renderObject = {} as RenderObject;

        logic.beforeRender(renderObject);

        const bindingResources = renderObject.bindingResources as unknown as {
            material_uniforms: { value: { u_fadeStart: number, u_fadeEnd: number } };
        };
        expect(bindingResources.material_uniforms.value.u_fadeStart).toBe(8);
        expect(bindingResources.material_uniforms.value.u_fadeEnd).toBe(24);

        reactive(material.uniforms as { u_fadeEnd: number }).u_fadeEnd = 30;
        logic.beforeRender(renderObject);

        expect(bindingResources.material_uniforms.value.u_fadeEnd).toBe(30);
    });
});
