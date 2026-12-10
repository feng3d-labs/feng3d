import { describe, expect, it } from 'vitest';
import { getWaterShaderWGSL } from './waterMaterial';

/**
 * WaterMaterial 的 TSL 着色器生成验收（离线，不需要 GPU）。
 *
 * 断言生成结果保留水面阶段 1 的全部结构约定：绑定槽位、顶点输入、波浪 / 菲涅耳 /
 * 深浅水色 / 高光数据流。像素级效果由示例页截图验收（本仓 CI 无 GPU）。
 */
describe('WaterMaterial 的 TSL 着色器', () =>
{
    const { vertex, fragment } = getWaterShaderWGSL();

    it('顶点着色器只读取 a_position，并写入 worldPosition varying', () =>
    {
        expect(vertex).toContain('@location(0) a_position: vec3<f32>');
        expect(vertex).toContain('@location(0) worldPosition: vec3<f32>');
        expect(vertex).not.toContain('a_normal');
    });

    it('顶点着色器声明同槽位的 transform / cameraUniforms', () =>
    {
        expect(vertex).toContain('@group(0) @binding(0) var<uniform> transform: TransformUniforms;');
        expect(vertex).toContain('@group(0) @binding(1) var<uniform> cameraUniforms: CameraUniforms;');
        expect(vertex).toContain('transform.u_modelMatrix * vec4<f32>(a_position, 1.0)');
        expect(vertex).toContain('cameraUniforms.u_viewProjection * worldPosition');
    });

    it('片元着色器声明全部水面 uniform（@binding(3)）', () =>
    {
        expect(fragment).toContain('struct WaterUniforms');
        expect(fragment).toContain('@group(0) @binding(3) var<uniform> material_uniforms: WaterUniforms;');

        for (const field of [
            'u_shallowColor', 'u_deepColor', 'u_horizonColor', 'u_skyColor', 'u_sunColor',
            'u_sunDirection', 'u_waveDirection', 'u_waveTime', 'u_waveSpeed', 'u_waveAmplitude',
            'u_waveLength', 'u_fresnelBias', 'u_fresnelPower', 'u_fadeDistance',
            'u_specularPower', 'u_specularIntensity',
        ])
        {
            expect(fragment).toContain(`${field}:`);
        }
    });

    it('三正弦叠加：三层相位与法线梯度都生成', () =>
    {
        expect(fragment).toContain('wavePhase1');
        expect(fragment).toContain('wavePhase2');
        expect(fragment).toContain('wavePhase3');
        expect(fragment).toContain('cos(wavePhase1)');
        expect(fragment).toContain('cos(wavePhase2)');
        expect(fragment).toContain('cos(wavePhase3)');
        expect(fragment).toContain('normalize(vec3<f32>(waveSlope.x * -1.0, 1.0, waveSlope.y * -1.0))');
    });

    it('波长 / 振幅 / 时间有除零与负值兜底', () =>
    {
        expect(fragment).toContain('max(material_uniforms.u_waveLength, 0.001)');
        expect(fragment).toContain('max(material_uniforms.u_waveAmplitude, 0.0)');
        expect(fragment).toContain('material_uniforms.u_waveTime');
    });

    it('菲涅耳、深浅水色、天空反射与太阳高光的数据流都在', () =>
    {
        expect(fragment).toContain('fresnel');
        expect(fragment).toContain('pow(');
        expect(fragment).toContain('depthT');
        expect(fragment).toContain('distance(cameraUniforms.u_cameraPos, input.worldPosition)');
        expect(fragment).toContain('mix(material_uniforms.u_deepColor.xyz, material_uniforms.u_shallowColor.xyz, shallowFactor)');
        expect(fragment).toContain('reflect(viewDir * -1.0, waterNormal)');
        expect(fragment).toContain('mix(material_uniforms.u_horizonColor.xyz, material_uniforms.u_skyColor.xyz, skyFactor)');
        expect(fragment).toContain('halfDir');
        expect(fragment).toContain('sunSpecular');
    });

    it('片元不采样任何纹理（阶段 1 没有真实反射 / 折射）', () =>
    {
        expect(fragment).not.toContain('textureSample');
        expect(fragment).not.toContain('sampler');
    });

    it('结果被缓存', () =>
    {
        expect(getWaterShaderWGSL()).toBe(getWaterShaderWGSL());
    });
});
