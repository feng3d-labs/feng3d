import { describe, expect, it } from 'vitest';
import { getToonShaderWGSL } from './toonMaterial';

/**
 * ToonMaterial 的 TSL 着色器生成验收（离线，不需要 GPU）。
 *
 * 钉住三件事：与引擎几何 / 片元对齐的 attribute & varying location、uniform 槽位、
 * 以及量化/高光/边缘光三个效果的生成片段。
 */
describe('ToonMaterial 的 TSL 着色器', () =>
{
    const { vertex, fragment } = getToonShaderWGSL();

    it('顶点着色器保留 attributes 与 varying 的 location 约定', () =>
    {
        expect(vertex).toContain('@location(0) a_position: vec3<f32>');
        expect(vertex).toContain('@location(1) a_normal: vec3<f32>');
        expect(vertex).toContain('@location(3) a_uv: vec2<f32>');
        expect(vertex).toContain('@location(0) worldPosition: vec3<f32>');
        expect(vertex).toContain('@location(1) worldNormal: vec3<f32>');
        expect(vertex).toContain('@location(4) uv: vec2<f32>');
    });

    it('顶点着色器做 model → viewProjection 变换并用逆转置矩阵变换法线', () =>
    {
        expect(vertex).toContain('transform.u_modelMatrix * vec4<f32>(a_position, 1.0)');
        expect(vertex).toContain('cameraUniforms.u_viewProjection * worldPosition');
        expect(vertex).toContain('transform.u_ITModelMatrix * vec4<f32>(a_normal, 0.0)');
        expect(vertex).toContain('@builtin(position) position: vec4<f32>');
    });

    it('uniform 槽位与 engine 注入一致，且阶段 1 不引用阴影', () =>
    {
        expect(fragment.split('struct ToonUniforms').length - 1).toBe(1);
        expect(fragment).toContain('@group(0) @binding(3) var<uniform> material_uniforms: ToonUniforms;');
        expect(fragment).toContain('@group(0) @binding(4) var<uniform> lights: LightsUniform;');
        expect(fragment).toContain('@binding(0) @group(1) var s_diffuse_texture: texture_2d<f32>;');
        expect(fragment).toContain('@binding(1) @group(1) var s_diffuse: sampler;');
        // 阶段 1 不接收阴影：不声明 shadow uniform / 阴影贴图绑定
        expect(fragment).not.toContain('ShadowUniforms');
        expect(fragment).not.toContain('s_shadowMap');
    });

    it('漫反射按阈值累计台阶并除以 (bands - 1)', () =>
    {
        expect(fragment).toContain('step(material_uniforms.u_toonThreshold0, lambert)');
        expect(fragment).toContain('step(material_uniforms.u_toonThreshold1, lambert)');
        expect(fragment).toContain('step(material_uniforms.u_toonThreshold2, lambert)');
        expect(fragment).toContain('max(material_uniforms.u_toonBands - 1.0, 1.0)');
        expect(fragment).toContain('/ toonLevels)');
    });

    it('高光可关闭 / 二值化，边缘光按 N·V 叠加', () =>
    {
        expect(fragment).toContain('if (material_uniforms.u_specularMode > 0.5)');
        expect(fragment).toContain('step(material_uniforms.u_specularThreshold, rawSpecular)');
        expect(fragment).toContain('pow(1.0 - ndv, max(material_uniforms.u_rimPower, 0.0001))');
        expect(fragment).toContain('material_uniforms.u_rimColor.xyz * rim');
    });

    it('遍历方向光 / 点光 / 聚光灯（复用标准光照的 lights uniform）', () =>
    {
        expect(fragment).toContain('if (lights.u_directionalLight.intensity > 0.0)');
        expect(fragment).toContain('lights.u_pointLightCount');
        expect(fragment).toContain('lights.u_pointLights[i]');
        expect(fragment).toContain('if (lights.u_spotLight.intensity > 0.0)');
    });

    it('结果被缓存', () =>
    {
        expect(getToonShaderWGSL()).toBe(getToonShaderWGSL());
    });
});
