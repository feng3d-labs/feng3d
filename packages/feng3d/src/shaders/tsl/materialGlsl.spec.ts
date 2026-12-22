import { describe, expect, it } from 'vitest';
import { getColorShaderSet } from './colorMaterial';
import { getPointShaderSet } from './pointMaterial';
import { getSegmentShaderSet } from './segmentMaterial';
import { getStandardFragmentGLSL, getStandardFragmentWGSL } from './standardFragment';
import { getStandardMaterialShaderSet } from './standardMaterialShader';
import { getStandardMorphVertexWGSL, getStandardSkinnedVertexWGSL, getStandardVertexGLSL } from './standardVertex';
import { getShadowShaderLayoutHint, getShadowVertexShaderGLSL, getShadowVertexShaderWGSL } from './shadow';
import {
    buildMaterialGlslVariants,
    COLOR_MATERIAL_RENDER_STATE,
    describeMaterialRenderState,
    getMaterialGlslSource,
    SEGMENT_MATERIAL_RENDER_STATE,
    setMaterialGlslSource,
    STANDARD_MATERIAL_RENDER_STATE,
} from './materialGlslPolicy';

/**
 * 统一 TSL 多目标产物 + 材质 GLSL 开关验收。
 */
describe('TSL 统一着色器（WGSL / GLSL ES3.00 / GLSL ES1.00）与材质接入', () =>
{
    it('Color / Point / Segment 同一套 TSL 定义生成三目标 + 统一布局', () =>
    {
        const color = getColorShaderSet();
        expect(color.glsl.es3?.vertex).toContain('#version 300 es');
        expect(color.glsl.es3?.fragment).toContain('layout(std140, column_major) uniform;');
        expect(color.glsl.es1?.vertex).not.toContain('#version');
        expect(color.glsl.es1?.fragment).toContain('gl_FragColor');
        expect(color.errors.es3).toBeUndefined();
        expect(color.errors.es1).toBeUndefined();
        expect(color.layout.attributes.map(a => `${a.name}@${a.location}`)).toEqual(['a_position@0', 'a_color@1']);
        expect(color.layout.samplers).toEqual([]);

        const point = getPointShaderSet();
        expect(point.glsl.es3?.vertex).toContain('material_uniforms.u_PointSize');
        expect(point.glsl.es1?.vertex).not.toContain('layout(');
        expect(point.layout.attributes.map(a => `${a.name}@${a.location}`).sort()).toEqual(['a_color@1', 'a_position@0', 'a_uv@2']);

        const segment = getSegmentShaderSet();
        expect(segment.glsl.es3?.fragment).toContain('u_segmentColor');
        expect(segment.glsl.es1?.fragment).toContain('u_segmentColor');
    });

    it('StandardMaterial（Phong / PBR / 线性光照）生成 WebGL2 完整 GLSL 与 WebGL1 子集 GLSL', () =>
    {
        const standard = getStandardMaterialShaderSet(false, false);
        expect(standard.glsl.es3?.vertex).toContain('out vec3 v_worldPosition;');
        expect(standard.glsl.es3?.fragment).toContain('uniform sampler2DShadow s_shadowMap;');
        expect(standard.glsl.es3?.fragment).toContain('LightsUniform');
        expect(standard.glsl.es1?.vertex).not.toContain('#version');
        expect(standard.glsl.es1?.fragment).not.toContain('sampler2DShadow');
        expect(standard.glsl.es1?.fragment).not.toContain('for (uint');
        expect(standard.glsl.es1?.fragment).not.toContain('s_envMap');
        expect(standard.glsl.es1?.fragment).toContain('uniform StandardUniforms material_uniforms;');
        expect(standard.degradations.webgl1).toEqual(['shadowMap', 'pointLights', 'spotLights', 'envMap']);
        expect(standard.errors.es3).toBeUndefined();
        expect(standard.errors.es1).toBeUndefined();

        const pbr = getStandardMaterialShaderSet(false, true);
        expect(pbr.glsl.es3?.fragment).toContain('calculatePbrDirect');
        expect(pbr.glsl.es1?.fragment).toContain('calculatePbrDirect');
        expect(pbr.glsl.es3?.fragment).toContain('s_metallicRoughness');

        const linear = getStandardMaterialShaderSet(true, false);
        expect(linear.glsl.es3?.fragment).toContain('pow');
        expect(linear.glsl.es1?.fragment).toContain('pow');
    });

    it('标准材质单目标导出与 WGSL 一致（统一入口）', () =>
    {
        expect(getStandardVertexGLSL(2)).toContain('#version 300 es');
        expect(getStandardVertexGLSL(1)).not.toContain('#version');
        expect(getStandardFragmentGLSL(false, false, 2)).toContain('sampler2DShadow');
        expect(getStandardFragmentGLSL(false, false, 1)).not.toContain('sampler2DShadow');
        // 同一 WGSL 生成入口保持可用（Phong / PBR / 线性 / 线性 PBR 缓存分支）
        expect(getStandardFragmentWGSL()).toContain('@fragment');
        expect(getStandardFragmentWGSL(false, true)).toContain('@fragment');
        expect(getStandardFragmentWGSL(true, false)).toContain('@fragment');
        expect(getStandardFragmentWGSL(true, true)).toContain('@fragment');
        expect(getStandardSkinnedVertexWGSL()).toContain('@vertex');
        expect(getStandardMorphVertexWGSL()).toContain('@vertex');
        expect(getStandardVertexGLSL(2, true, false)).toContain('#version 300 es');
        // morph 顶点变体使用 storage buffer（WebGPU-only），GLSL 目标显式报错而非静默生成非法代码
        expect(() => getStandardVertexGLSL(2, false, true)).toThrow(/storageBuffer/);
        expect(getStandardFragmentGLSL(false, true, 2)).toContain('calculatePbrDirect');
        expect(getStandardFragmentGLSL(true, true, 1)).toContain('calculatePbrDirect');
    });

    it('阴影 Pass 顶点着色器三目标与 UBO 布局提示', () =>
    {
        expect(getShadowVertexShaderWGSL()).toContain('@vertex');
        expect(getShadowVertexShaderGLSL(2)).toContain('#version 300 es');
        expect(getShadowVertexShaderGLSL(1)).not.toContain('#version');
        expect(getShadowVertexShaderGLSL(2)).toContain('ShadowCameraUniforms');
        expect(getShadowShaderLayoutHint().uniforms.map(u => `${u.name}:${u.structName}`)).toEqual([
            'transform:TransformUniforms',
            'cameraUniforms:ShadowCameraUniforms',
        ]);
    });

    it('材质 GLSL 来源开关：默认 legacy（opt-in），显式 tsl 才启用并保留回滚', () =>
    {
        try
        {
            setMaterialGlslSource(undefined);
            expect(getMaterialGlslSource()).toBe('legacy');
            const defaultLegacy = buildMaterialGlslVariants('TSL_V3', 'TSL_V1', 'LEGACY');
            expect(defaultLegacy).toEqual({ glsl: 'LEGACY', glslLegacy: 'LEGACY' });
            expect(defaultLegacy.glsl1).toBeUndefined();

            // 显式 opt-in：TSL 三目标与手写回退字段同时保留
            setMaterialGlslSource('tsl');
            expect(getMaterialGlslSource()).toBe('tsl');
            const tsl = buildMaterialGlslVariants('TSL_V3', 'TSL_V1', 'LEGACY');
            expect(tsl).toEqual({ glsl: 'TSL_V3', glsl1: 'TSL_V1', glslLegacy: 'LEGACY' });

            // 显式回滚 legacy
            setMaterialGlslSource('legacy');
            expect(getMaterialGlslSource()).toBe('legacy');
            const rollback = buildMaterialGlslVariants('TSL_V3', 'TSL_V1', 'LEGACY');
            expect(rollback).toEqual({ glsl: 'LEGACY', glslLegacy: 'LEGACY' });

            // opt-in 下 TSL 生成失败（undefined）时自动落到手写 GLSL
            setMaterialGlslSource('tsl');
            const fallback = buildMaterialGlslVariants(undefined, undefined, 'LEGACY');
            expect(fallback.glsl).toBe('LEGACY');
            expect(fallback.glsl1).toBeUndefined();
        }
        finally
        {
            setMaterialGlslSource(undefined);
        }
    });

    it('统一布局包含精度声明、默认渲染状态与三目标管线变体映射', () =>
    {
        const color = getColorShaderSet();
        expect(color.layout.precisions).toEqual(expect.arrayContaining([
            { stage: 'vertex', type: 'float', precision: 'highp', source: 'builtin' },
            { stage: 'fragment', type: 'float', precision: 'highp', source: 'default' },
        ]));
        expect(color.layout.state).toEqual(COLOR_MATERIAL_RENDER_STATE);
        expect(color.layout.variants.wgsl).toMatchObject({
            target: 'webgpu', language: 'wgsl', shaderKey: 'wgsl',
            vertexEntryPoint: 'main', fragmentEntryPoint: 'main',
            vertexSourceAvailable: true, fragmentSourceAvailable: true,
        });
        expect(color.layout.variants.glslEs3).toMatchObject({
            target: 'webgl2', language: 'glsl-es3', shaderKey: 'es3',
            vertexSourceAvailable: true, fragmentSourceAvailable: true,
        });
        expect(color.layout.variants.glslEs1).toMatchObject({
            target: 'webgl1', language: 'glsl-es1', shaderKey: 'es1',
            vertexSourceAvailable: true, fragmentSourceAvailable: true,
        });

        const standard = getStandardMaterialShaderSet(false, false);
        // Phong 标准片段的阴影比较采样器默认精度 + 统一渲染状态
        expect(standard.layout.precisions).toEqual(expect.arrayContaining([
            { stage: 'fragment', type: 'sampler2DShadow', precision: 'highp', source: 'default' },
        ]));
        expect(standard.layout.state).toEqual(STANDARD_MATERIAL_RENDER_STATE);
        expect(standard.layout.variants.glslEs1.vertexSourceAvailable).toBe(true);

        const segment = getSegmentShaderSet();
        expect(segment.layout.state).toEqual(SEGMENT_MATERIAL_RENDER_STATE);
        expect(segment.layout.state?.blend).toBe(true);
        expect(segment.layout.state?.topology).toBe('line-list');

        // RenderPipeline → 统一渲染状态映射
        expect(describeMaterialRenderState({
            primitive: { topology: 'line-list', cullFace: 'none', frontFace: 'ccw' },
            depthStencil: { depthWriteEnabled: false, depthCompare: 'less' },
            fragment: { targets: [{ blend: { color: {} } }] },
        })).toEqual({
            topology: 'line-list',
            cullFace: 'none',
            frontFace: 'ccw',
            depthWriteEnabled: false,
            depthCompare: 'less',
            blend: true,
            colorTargetCount: 1,
        });
    });
});
