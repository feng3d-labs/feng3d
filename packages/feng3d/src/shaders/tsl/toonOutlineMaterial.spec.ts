import { describe, expect, it } from 'vitest';
import { getToonOutlineShaderWGSL } from './toonOutlineMaterial';

/**
 * ToonOutlineMaterial 的 TSL 着色器生成验收（离线，不需要 GPU）。
 *
 * 反向外壳的两条判据：顶点沿法线外扩、片元只输出描边色；剔除正面由
 * Material Logic 的 pipeline 状态负责（见 materials/ToonOutlineMaterial.spec.ts）。
 */
describe('ToonOutlineMaterial 的 TSL 着色器', () =>
{
    const { vertex, fragment } = getToonOutlineShaderWGSL();

    it('顶点着色器沿法线外扩后再做常规变换', () =>
    {
        expect(vertex).toContain('@location(0) a_position: vec3<f32>');
        expect(vertex).toContain('@location(1) a_normal: vec3<f32>');
        expect(vertex).toContain('normalize(a_normal)');
        expect(vertex).toContain('material_uniforms.u_outlineWidth');
        expect(vertex).toContain('transform.u_modelMatrix * vec4<f32>(expandedPosition, 1.0)');
        expect(vertex).toContain('cameraUniforms.u_viewProjection * worldPosition');
    });

    it('uniform 槽位与 ToonMaterial 本体一致（同一个 material_uniforms 绑定）', () =>
    {
        expect(vertex).toContain('@group(0) @binding(3) var<uniform> material_uniforms: ToonOutlineUniforms;');
        expect(fragment).toContain('@group(0) @binding(3) var<uniform> material_uniforms: ToonOutlineUniforms;');
        expect(fragment).toContain('struct ToonOutlineUniforms');
    });

    it('片元只输出描边色', () =>
    {
        expect(fragment).toContain('return material_uniforms.u_outlineColor;');
    });

    it('结果被缓存', () =>
    {
        expect(getToonOutlineShaderWGSL()).toBe(getToonOutlineShaderWGSL());
    });
});
