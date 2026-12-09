import { describe, expect, it } from 'vitest';
import { reactive } from '@feng3d/reactivity';
import type { RenderObject } from '@feng3d/webgpu';
import { createGroundGridGeometry } from '../src/feng3d/GroundGrid';
import type { GroundGridMaterial } from '../src/feng3d/GroundGridMaterial';
import { groundGridMaterialLogic } from '../src/feng3d/GroundGridMaterial';
import { getGroundGridShaderWGSL } from '../src/feng3d/shaders/groundGrid';

describe('GroundGrid', () =>
{
    it('把覆盖面细分为小三角形，降低跨近裁剪面的深度插值误差', () =>
    {
        const segments = 4;
        const geometry = createGroundGridGeometry(50, segments);

        expect(geometry.positions).toHaveLength((segments + 1) ** 2 * 3);
        expect(geometry.indices).toHaveLength(segments ** 2 * 6);
        expect(geometry.positions.slice(0, 3)).toEqual([-50, 0, -50]);
        expect(geometry.positions.slice(-3)).toEqual([50, 0, 50]);
        expect(geometry.indices.slice(0, 6)).toEqual([0, 5, 6, 0, 6, 1]);
    });

    it('着色器用屏幕导数保持线宽，并包含 Unity 风格的多级网格 LOD', () =>
    {
        const shader = getGroundGridShaderWGSL();

        expect(shader.fragment).toContain('dpdx(');
        expect(shader.fragment).toContain('dpdy(');
        expect(shader.fragment).toContain('smoothstep(');
        expect(shader.fragment).toContain('u_gridSize');
        expect(shader.fragment).toContain('gridFineScaled');
        expect(shader.fragment).toContain('gridMajorScaled');
        expect(shader.fragment).toContain('gridFineDensity');
        expect(shader.fragment).toContain('gridMajorDensity');
        expect(shader.fragment).not.toContain('gridSuperScaled');
        expect(shader.fragment).toContain('* 1.5 / 1.0');
        expect(shader.fragment).toContain('smoothstep(0.2, 0.42');
        expect(shader.fragment).not.toContain('material_uniforms.u_specular');
        expect(shader.vertex).not.toContain('gridClipPosition.w *');
    });

    it('网格材质在 y=0 与地面共面时用 less-equal、不写深度并启用 alpha 混合', () =>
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
        expect(pipeline.depthStencil.depthCompare).toBe('less-equal');
        expect(pipeline.depthStencil.depthBias).toBe(-16);
        expect(pipeline.depthStencil.depthBiasSlopeScale).toBe(-16);

        const uniforms = (renderObject.bindingResources as unknown as {
            material_uniforms: { value: { u_gridSize: number, u_opacity: number } };
        }).material_uniforms.value;
        expect(uniforms.u_gridSize).toBe(1);
        expect(uniforms.u_opacity).toBe(0.66);
    });

    it('材质 uniforms 从纯数据对象读取并能响应修改', () =>
    {
        const material: GroundGridMaterial = {
            __type__: 'GroundGridMaterial',
            uniforms: { u_gridSize: 2, u_opacity: 0.4, u_fadeStart: 800, u_fadeEnd: 2400 },
        };
        const logic = groundGridMaterialLogic(material);
        const renderObject = {} as RenderObject;

        logic.beforeRender(renderObject);

        const bindingResources = renderObject.bindingResources as unknown as {
            material_uniforms: {
                value: {
                    u_gridSize: number,
                    u_opacity: number,
                    u_fadeStart: number,
                    u_fadeEnd: number,
                };
            };
        };
        expect(bindingResources.material_uniforms.value.u_gridSize).toBe(2);
        expect(bindingResources.material_uniforms.value.u_opacity).toBe(0.4);
        expect(bindingResources.material_uniforms.value.u_fadeStart).toBe(800);
        expect(bindingResources.material_uniforms.value.u_fadeEnd).toBe(2400);

        reactive(material.uniforms as { u_fadeEnd: number }).u_fadeEnd = 3000;
        logic.beforeRender(renderObject);

        expect(bindingResources.material_uniforms.value.u_fadeEnd).toBe(3000);
    });
});
