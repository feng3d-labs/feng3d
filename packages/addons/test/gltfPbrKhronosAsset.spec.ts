import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// 必须最先：feng3d barrel 会拉起 @feng3d/webgpu，先 stub 全局（与 gltfLoaderMaterials.spec.ts 同模式）
import './browser-stub';

import { parseGLB } from '../src/loaders/GLTFLoader';

/**
 * Khronos TextureSettingsTest.glb（42,840 bytes）的离线回归。
 *
 * 该资产本身给出了 REPEAT / CLAMP_TO_EDGE / MIRRORED_REPEAT 的五组 sampler
 * 与单双面材质；用真实 glTF 验证“图片 → textures → material”整条链，而不是只看合成值。
 */
describe('GLTFLoader Khronos TextureSettingsTest.glb', () =>
{
    const path = new URL('../../../packages/feng3d/examples/resources/TextureSettingsTest.glb', import.meta.url);
    const buffer = readFileSync(path);
    const result = parseGLB(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength));
    const repeatRepeat = {
        label: 'DefaultSampler',
        addressModeU: 'repeat',
        addressModeV: 'repeat',
        magFilter: 'linear',
        minFilter: 'nearest',
        mipmapFilter: 'linear',
        maxAnisotropy: 1,
    };

    it('五组 glTF sampler 正确映射，且同一图片可按纹理使用不同采样方式', () =>
    {
        expect(result.textures).toHaveLength(9);
        expect(result.textures[0].sampler).toEqual({
            ...repeatRepeat,
            label: 'RepeatSMirrorTSampler',
            addressModeV: 'mirror-repeat',
        });
        expect(result.textures[1].sampler).toEqual({
            ...repeatRepeat,
            label: 'RepeatTMirrorSSampler',
            addressModeU: 'mirror-repeat',
        });
        expect(result.textures[2].sampler).toEqual({
            ...repeatRepeat,
            label: 'RepeatTClampSSampler',
            addressModeU: 'clamp-to-edge',
        });
        expect(result.textures[3].sampler).toEqual({
            ...repeatRepeat,
            label: 'RepeatSClampTSampler',
            addressModeV: 'clamp-to-edge',
        });
        expect(result.textures[6].sampler).toEqual(repeatRepeat);
    });

    it('材质 baseColor 使用其 texture 对应 sampler，而不是全局默认 sampler', () =>
    {
        expect(result.primitives.length).toBe(10);
        let texturedPrimitiveCount = 0;

        for (const primitive of result.primitives)
        {
            const usage = primitive.textures.find((item) => item.slot === 'baseColorTexture');
            if (!usage) continue;

            texturedPrimitiveCount++;
            expect(primitive.material.samplers?.s_diffuse).toEqual(usage!.texture.sampler);
            expect((primitive.material.s_diffuse as { __type__?: string }).__type__).toBe('Texture');
            expect((primitive.material.s_diffuse as { url?: string }).url?.startsWith('data:image/png;base64,')).toBe(true);
        }

        // BackgroundMaterial 是唯一无 baseColorTexture 的材质。
        expect(texturedPrimitiveCount).toBe(9);
    });

    it('GLB bufferView 图片已转成可加载 data URL，PBR 材质启用线性光照', () =>
    {
        for (const texture of result.textures)
        {
            expect(texture.uri).toBeUndefined();
            expect(texture.bufferView).toBeDefined();
            expect(texture.mimeType).toBe('image/png');
        }

        for (const primitive of result.primitives)
        {
            if (primitive.material.s_diffuse)
            {
                expect((primitive.material.s_diffuse as { url?: string }).url?.startsWith('data:image/png;base64,')).toBe(true);
            }
            expect(primitive.material.linearLighting).toBe(true);
            expect(primitive.material.pbr).toBe(true);
            expect(primitive.material.uniforms?.u_metallic).toBe(0);
            expect(primitive.material.uniforms?.u_roughness).toBe(0.9);
        }
    });

    it('真实资产的所有几何都生成有限、归一化的切线', () =>
    {
        for (const primitive of result.primitives)
        {
            const tangents = primitive.geometry.tangents!;
            expect(tangents).toHaveLength(primitive.vertexCount * 3);
            expect(tangents.every((value) => Number.isFinite(value))).toBe(true);

            for (let i = 0; i < tangents.length; i += 3)
            {
                const length = Math.hypot(tangents[i], tangents[i + 1], tangents[i + 2]);
                expect(length).toBeCloseTo(1, 5);
            }
        }
    });

    it('doubleSided 仍落到 cullFace', () =>
    {
        const doubleSided = result.primitives.find((primitive) => primitive.material.name === 'DoubleSidedMaterial');
        const singleSided = result.primitives.find((primitive) => primitive.material.name === 'SingleSidedMaterial');

        expect(doubleSided?.material.cullFace).toBe('none');
        expect(singleSided?.material.cullFace).toBe('back');
    });
});

describe('GLTFLoader Khronos CompareMetallic.glb', () =>
{
    const path = new URL('../../../packages/feng3d/examples/resources/CompareMetallic.glb', import.meta.url);
    const buffer = readFileSync(path);
    const result = parseGLB(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength));

    it('金属材质把 metallicRoughnessTexture 接到 PBR 纹理槽位', () =>
    {
        const metallic = result.primitives.find((primitive) => primitive.material.name === 'glTF Logo Metallic');

        expect(metallic).toBeDefined();
        expect(metallic!.material.pbr).toBe(true);
        expect(metallic!.material.linearLighting).toBe(true);
        expect(metallic!.material.uniforms?.u_metallic).toBe(1);
        expect(metallic!.material.uniforms?.u_roughness).toBe(0.1);
        expect(metallic!.textures.map((texture) => texture.slot)).toEqual([
            'baseColorTexture', 'metallicRoughnessTexture',
        ]);
        expect((metallic!.material.s_metallicRoughness as { url?: string }).url?.startsWith('data:image/')).toBe(true);
    });

    it('非金属对照材质保持 metallicFactor=0，便于视觉比较', () =>
    {
        const dielectric = result.primitives.find((primitive) => primitive.material.name === 'glTF Logo');

        expect(dielectric).toBeDefined();
        expect(dielectric!.material.uniforms?.u_metallic).toBe(0);
        expect(dielectric!.material.s_metallicRoughness).toBeUndefined();
    });
});
