import { describe, expect, it } from 'vitest';
import { createVirtualMeshScene } from '../src/data/VirtualMeshScene';
import {
    buildVmStudioShaders,
    buildVmStudioSkyShaders,
    getVirtualMeshShaders,
    VM_STUDIO_PBR_CONSTANTS,
    VM_STUDIO_SKY_CONSTANTS,
} from '../src/shaders/tsl/index';
import { WGPUShaderReflect } from '../../webgpu/src/caches/WGPUShaderReflect';
import { WGPUPipelineLayout } from '../../webgpu/src/caches/WGPUPipelineLayout';

function countStorage(code: string): number
{
    return (code.match(/@(?:binding\(\d+\) )?@group\(\d+\) var<storage/g) ?? []).length;
}

describe('VM Studio PBR 公平对比材质 + 屏幕天空', () =>
{
    it('常量与 webgpu-virtual-mesh 单资产 Studio PBR/天空源码逐值一致', () =>
    {
        // 来源：VM 线上 assets/index-BmSHYBL8.js（sha256 bef76f54…）shadeStudioPbr / fs_sky
        expect(VM_STUDIO_PBR_CONSTANTS.albedo.obsidianCrevice).toEqual([0.024, 0.028, 0.038]);
        expect(VM_STUDIO_PBR_CONSTANTS.albedo.volcanicBasalt).toEqual([0.095, 0.105, 0.125]);
        expect(VM_STUDIO_PBR_CONSTANTS.albedo.warmSandstone).toEqual([0.34, 0.25, 0.17]);
        expect(VM_STUDIO_PBR_CONSTANTS.albedo.gildedBronze).toEqual([0.72, 0.54, 0.30]);
        expect(VM_STUDIO_PBR_CONSTANTS.lights.map((l) => l.direction)).toEqual([
            [0.74342767, 0.56259391, 0.36166751],
            [-0.78074206, 0.36034249, -0.51048520],
            [-0.18050613, -0.62174333, 0.76213700],
        ]);
        expect(VM_STUDIO_PBR_CONSTANTS.lights.map((l) => l.color)).toEqual([
            [3.35, 2.72, 2.02],
            [0.52, 0.88, 1.48],
            [0.48, 0.32, 0.24],
        ]);
        expect(VM_STUDIO_PBR_CONSTANTS.hemiGround).toEqual([0.035, 0.042, 0.058]);
        expect(VM_STUDIO_PBR_CONSTANTS.hemiSky).toEqual([0.14, 0.22, 0.36]);
        expect(VM_STUDIO_PBR_CONSTANTS.rimColor).toEqual([0.38, 0.72, 1.05]);
        expect(VM_STUDIO_PBR_CONSTANTS.exposure).toBe(1.15);
        expect(VM_STUDIO_PBR_CONSTANTS.gamma).toBe(2.2);
        expect(VM_STUDIO_PBR_CONSTANTS.aces).toEqual({ a: 2.51, b: 0.03, c: 2.43, d: 0.59, e: 0.14 });
        expect(VM_STUDIO_PBR_CONSTANTS.clearColor).toEqual([0.02, 0.025, 0.038, 0.0]);
        expect(VM_STUDIO_SKY_CONSTANTS.center).toEqual([0.48, 0.45]);
        expect(VM_STUDIO_SKY_CONSTANTS.radialScale).toEqual([1.25, 1.0]);
        expect(VM_STUDIO_SKY_CONSTANTS.warmHorizon).toEqual([0.085, 0.058, 0.042]);
    });

    it('Studio 着色器：复用 PBR 簇顶点拉取；片元含目标全部公式/常量且不含贴图/阴影/环境绑定', () =>
    {
        const shaders = getVirtualMeshShaders();
        const studio = shaders.studio;

        expect(buildVmStudioShaders().fragment).toBe(studio.fragment);
        expect(studio.vertex).toContain('@vertex');
        expect(studio.fragment).toContain('@fragment');
        expect(countStorage(studio.vertex)).toBe(5);
        expect(countStorage(studio.fragment)).toBe(0);
        // 仅使用 render uniform（含 aabbMin/aabbExtent）作为片元绑定；无任何贴图/阴影/环境/后处理采样
        expect(studio.fragment).toContain('vmRenderUniforms.aabbMin.y');
        expect(studio.fragment).toContain('vmRenderUniforms.aabbExtent.y');
        expect(studio.fragment).not.toContain('textureSample');
        expect(studio.fragment).not.toContain('baseColorTexture');
        expect(studio.fragment).not.toContain('shadowMap');
        expect(studio.fragment).not.toContain('environmentCube');
        // 目标公式关键项
        expect(studio.fragment).toContain('pow(studioCavityClamped, 1.35)');
        expect(studio.fragment).toContain('smoothstep(0.12, 0.58');
        expect(studio.fragment).toContain('smoothstep(0.66, 0.94');
        expect(studio.fragment).toContain('clamp(0.62 - 0.36 * smoothstep(0.4, 0.92');
        expect(studio.fragment).toContain('dpdx(');
        expect(studio.fragment).toContain('dpdy(');
        expect(studio.fragment).toContain('vec3<f32>(0.74342767, 0.56259391, 0.36166751)');
        expect(studio.fragment).toContain('vec3<f32>(3.35, 2.72, 2.02)');
        expect(studio.fragment).toContain('mix(vec3<f32>(0.035, 0.042, 0.058), vec3<f32>(0.14, 0.22, 0.36)');
        expect(studio.fragment).toContain('pow(studioOneMinusNdotV, 3.2)');
        expect(studio.fragment).toContain('studioColor * 1.15');
        expect(studio.fragment).toContain('studioExposed * (studioExposed * 2.51 + 0.03)');
        expect(studio.fragment).toContain('studioExposed * (studioExposed * 2.43 + 0.59) + 0.14');
        expect(studio.fragment).toContain('pow(studioAces, vec3<f32>(0.45454545454545453');
        expect(studio.vertex).toContain('vmRenderUniforms.viewProj');
    });

    it('Studio 着色器反射/管线布局：仅 1 个 bind group（uniform + 5 storage），无纹理/采样器', () =>
    {
        const studio = getVirtualMeshShaders().studio;
        const rv = WGPUShaderReflect.getWGSLReflectInfo(studio.vertex);
        const rf = WGPUShaderReflect.getWGSLReflectInfo(studio.fragment);

        expect(rv.entry.vertex.length).toBe(1);
        expect(rf.entry.fragment.length).toBe(1);
        const layout = WGPUPipelineLayout.getPipelineLayout({ vertex: studio.vertex, fragment: studio.fragment });

        expect(layout.bindGroupLayouts.length).toBe(1);
        const entries = layout.bindGroupLayouts[0].entries as readonly { binding: number }[];

        expect(entries.map((e) => e.binding).sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5]);
    });

    it('屏幕空间天空着色器：全屏三角形（vertex_index）+ 目标渐变色/暖色地平线公式；无任何绑定', () =>
    {
        const sky = getVirtualMeshShaders().studioSky;

        expect(buildVmStudioSkyShaders().vertex).toBe(sky.vertex);
        expect(sky.vertex).toContain('@vertex');
        expect(sky.fragment).toContain('@fragment');
        expect(countStorage(sky.vertex)).toBe(0);
        expect(countStorage(sky.fragment)).toBe(0);
        expect(sky.vertex).toContain('vertexIndex');
        expect(sky.vertex).toContain('<< 1u');
        expect(sky.vertex).toContain('& 2u');
        expect(sky.fragment).toContain('vec2<f32>(0.48, 0.45)');
        expect(sky.fragment).toContain('vec2<f32>(1.25, 1.0)');
        expect(sky.fragment).toContain('vec3<f32>(0.015, 0.022, 0.038)');
        expect(sky.fragment).toContain('vec3<f32>(0.068, 0.088, 0.132)');
        expect(sky.fragment).toContain('vec3<f32>(0.085, 0.058, 0.042)');
        expect(sky.fragment).toContain('exp(-pow(studioSkyHorizonY, 2.0))');
        expect(sky.fragment).toContain('* 0.55');
        const layout = WGPUPipelineLayout.getPipelineLayout({ vertex: sky.vertex, fragment: sky.fragment });

        expect(layout.bindGroupLayouts.length).toBe(0);
    });

    it('Studio 集成：顶点复用 PBR 簇路径；uniform 含 instanceTransform/aabbMin/aabbExtent 顺序且绑定一致', () =>
    {
        const shaders = getVirtualMeshShaders();

        // 集成断言：Studio 与 PBR 共用同一簇顶点拉取（含 #1059 instanceTransform 变换）
        expect(shaders.studio.vertex).toBe(shaders.pbr.vertex);
        for (const code of [shaders.studio.vertex, shaders.studio.fragment])
        {
            expect(code).toContain('var<uniform> vmRenderUniforms');
            expect(code).toMatch(/instanceTransform\s*:\s*vec4<f32>/);
            expect(code).toMatch(/aabbMin\s*:\s*vec4<f32>/);
            expect(code).toMatch(/aabbExtent\s*:\s*vec4<f32>/);
            const iTransform = code.indexOf('instanceTransform');
            const iAabbMin = code.indexOf('aabbMin');
            const iAabbExtent = code.indexOf('aabbExtent');

            // 末尾追加 aabbMin/aabbExtent，保留既有 instanceTransform 字段顺序（176 B 布局）
            expect(iTransform).toBeGreaterThan(-1);
            expect(iAabbMin).toBeGreaterThan(iTransform);
            expect(iAabbExtent).toBeGreaterThan(iAabbMin);
        }
        expect(shaders.studio.fragment).toContain('vmRenderUniforms.aabbMin.y');
        expect(shaders.studio.fragment).toContain('vmRenderUniforms.aabbExtent.y');
        // 顶点着色器使用 PBR 簇路径的 instanceTransform + 世界坐标输出
        expect(shaders.studio.vertex).toContain('instanceTransform.w');
        expect(shaders.studio.vertex).toContain('vmRenderUniforms.viewProj');
    });

    it('场景工厂：studioPbr 默认 false，可显式开启；其余默认行为不变', () =>
    {
        const base = createVirtualMeshScene({ assetUrl: 'a.vgm' });
        const studio = createVirtualMeshScene({ assetUrl: 'a.vgm', studioPbr: true });

        expect(base.studioPbr).toBe(false);
        expect(studio.studioPbr).toBe(true);
        expect(base.postProcess).toBe(true);
        expect(base.shadows).toBe(false);
        expect(studio.__type__).toBe('VirtualMeshScene');
    });
});
