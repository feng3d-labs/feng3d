import { describe, expect, it } from 'vitest';
import { reactive } from '@feng3d/reactivity';
import type { RenderObject } from '@feng3d/webgpu';
import { createGroundGridGeometry } from '../src/feng3d/GroundGrid';
import type { GroundGridMaterial } from '../src/feng3d/GroundGridMaterial';
import { groundGridMaterialLogic } from '../src/feng3d/GroundGridMaterial';
import { getGroundGridShaderWGSL } from '../src/feng3d/shaders/groundGrid';

describe('GroundGrid', () =>
{
    it('用细分覆盖面承载屏幕空间网格，避免超长三角形的深度插值误差', () =>
    {
        const geometry = createGroundGridGeometry(50, 4);

        expect(geometry.positions).toHaveLength((4 + 1) * (4 + 1) * 3);
        expect(geometry.indices).toHaveLength(4 * 4 * 6);
        expect(geometry.normals).toHaveLength((4 + 1) * (4 + 1) * 3);
        expect(geometry.uvs).toHaveLength((4 + 1) * (4 + 1) * 2);

        // 世界网格高度必须是 y = 0，细分不得改变它
        for (let i = 1; i < geometry.positions!.length; i += 3)
        {
            expect(geometry.positions![i]).toBe(0);
        }

        // 覆盖面四角仍是 ±halfNum
        const xs = geometry.positions!.filter((_, i) => i % 3 === 0);
        const zs = geometry.positions!.filter((_, i) => i % 3 === 2);
        expect(Math.min(...xs)).toBe(-50);
        expect(Math.max(...xs)).toBe(50);
        expect(Math.min(...zs)).toBe(-50);
        expect(Math.max(...zs)).toBe(50);
    });

    it('默认覆盖面细分足够细，避免退回 2 个超长三角形', () =>
    {
        // 回归保护：issue #939 的根因是 40000 边长的大三角形让 1e-4 裁剪空间深度前移
        // 在光栅化插值中失效。默认细分必须把单三角形边长降到远小于 40000 的量级。
        const geometry = createGroundGridGeometry(20000);
        const vertexCount = geometry.positions!.length / 3;

        expect(vertexCount).toBeGreaterThan(1000);
        expect(geometry.indices!.length / 6).toBeGreaterThan(1000);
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
        expect(shader.vertex).toContain('gridClipPosition.w * 0.0001');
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
        expect(pipeline.depthStencil.depthBias).toBeUndefined();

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
