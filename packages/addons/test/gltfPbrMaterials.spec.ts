// 必须最先：feng3d barrel 会拉起 @feng3d/webgpu，先 stub 全局（与 gltfLoaderMaterials.spec.ts 同模式）
import './browser-stub';

import { describe, expect, it } from 'vitest';
import { parseGLTF } from '../src/loaders/GLTFLoader';
import type { StandardMaterial, TextureResource } from 'feng3d';

/**
 * issue #96 材质阶段：glTF PBR 基础通道、sampler 与法线切线。
 *
 * 这里用最小自包含 glTF 锁定数据契约；标准 Khronos 资产的端到端覆盖在
 * gltfPbrKhronosAsset.spec.ts 中。
 */
const BUFFER_BYTES = 66;

function makeBin(): Uint8Array
{
    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const indices = new Uint16Array([0, 1, 2]);
    const uvs = new Float32Array([0, 0, 1, 0, 0, 1]);
    const bin = new Uint8Array(BUFFER_BYTES);

    bin.set(new Uint8Array(positions.buffer), 0);
    bin.set(new Uint8Array(indices.buffer), 36);
    bin.set(new Uint8Array(uvs.buffer), 42);

    return bin;
}

function makePbrGltf(): string
{
    const uri = `data:application/octet-stream;base64,${Buffer.from(makeBin()).toString('base64')}`;
    const image = (name: string) => ({ uri: `data:image/png;base64,${Buffer.from(name).toString('base64')}` });

    return JSON.stringify({
        asset: { version: '2.0' },
        buffers: [{ byteLength: BUFFER_BYTES, uri }],
        bufferViews: [
            { buffer: 0, byteOffset: 0, byteLength: 36 },
            { buffer: 0, byteOffset: 36, byteLength: 6 },
            { buffer: 0, byteOffset: 42, byteLength: 24 },
        ],
        accessors: [
            { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
            { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' },
            { bufferView: 2, componentType: 5126, count: 3, type: 'VEC2' },
        ],
        samplers: [
            { name: 'sampler-0', wrapS: 33648, wrapT: 33071, magFilter: 9728, minFilter: 9985 },
            { name: 'sampler-invalid', wrapS: 1, wrapT: 2, magFilter: 3, minFilter: 4 },
        ],
        images: [image('base'), image('metal-rough'), image('normal'), image('emissive')],
        textures: [
            { source: 0, sampler: 0 },
            { source: 1, sampler: 0 },
            { source: 2, sampler: 0 },
            { source: 3, sampler: 99 },
            { source: 0, sampler: 1 },
        ],
        materials: [
            {
                name: 'PBR',
                pbrMetallicRoughness: {
                    baseColorFactor: [0.2, 0.4, 0.6, 0.8],
                    metallicFactor: 0.25,
                    roughnessFactor: 0.6,
                    baseColorTexture: { index: 0 },
                    metallicRoughnessTexture: { index: 1 },
                },
                normalTexture: { index: 2, scale: 0.75 },
                emissiveFactor: [0.1, 0.2, 0.3],
                emissiveTexture: { index: 3 },
            },
            {
                name: 'PBR defaults',
                normalTexture: { index: 99 },
                emissiveTexture: { index: 99 },
            },
        ],
        meshes: [
            {
                primitives: [
                    { attributes: { POSITION: 0, TEXCOORD_0: 2 }, indices: 1, material: 0 },
                    { attributes: { POSITION: 0, TEXCOORD_0: 2 }, indices: 1, material: 1 },
                ],
            },
        ],
        nodes: [{ mesh: 0 }],
        scenes: [{ nodes: [0] }],
    });
}

function resourceUrl(value: StandardMaterial['s_diffuse']): string
{
    expect(value).toBeDefined();
    expect((value as TextureResource).__type__).toBe('Texture');

    return (value as TextureResource).url;
}

describe('GLTFLoader PBR 材质与纹理（issue #96）', () =>
{
    const result = parseGLTF(makePbrGltf());
    const [pbr, defaults] = result.primitives;
    const material = pbr.material;

    it('baseColor / metallic / roughness / emissive 因子进入 PBR uniform', () =>
    {
        expect(material.linearLighting).toBe(true);
        expect(material.pbr).toBe(true);
        expect(material.uniforms?.u_diffuse).toEqual({ __type__: 'Color4', r: 0.2, g: 0.4, b: 0.6, a: 0.8 });
        expect(material.uniforms?.u_metallic).toBe(0.25);
        expect(material.uniforms?.u_roughness).toBe(0.6);
        expect(material.uniforms?.u_emissive).toEqual({ __type__: 'Color4', r: 0.1, g: 0.2, b: 0.3, a: 1 });
        expect(material.uniforms?.u_normalScale).toBe(0.75);
    });

    it('四个基础通道都生成可加载的纹理引用', () =>
    {
        expect(resourceUrl(material.s_diffuse)).toBe(`data:image/png;base64,${Buffer.from('base').toString('base64')}`);
        expect(resourceUrl(material.s_metallicRoughness)).toBe(`data:image/png;base64,${Buffer.from('metal-rough').toString('base64')}`);
        expect(resourceUrl(material.s_normal)).toBe(`data:image/png;base64,${Buffer.from('normal').toString('base64')}`);
        expect(resourceUrl(material.s_emissive)).toBe(`data:image/png;base64,${Buffer.from('emissive').toString('base64')}`);
    });

    it('glTF sampler 映射为 WebGPU 采样描述并挂到对应材质槽位', () =>
    {
        const expected = {
            label: 'sampler-0',
            addressModeU: 'mirror-repeat',
            addressModeV: 'clamp-to-edge',
            magFilter: 'nearest',
            minFilter: 'linear',
            mipmapFilter: 'nearest',
            maxAnisotropy: 1,
        };

        expect(result.textures[0].sampler).toEqual(expected);
        expect(material.samplers?.s_diffuse).toEqual(expected);
        expect(material.samplers?.s_metallicRoughness).toEqual(expected);
        expect(material.samplers?.s_normal).toEqual(expected);
    });

    it('缺省 PBR 因子按规范补 1 / 1 / 黑；越界纹理不生成引用也不抛错', () =>
    {
        expect(defaults.material.uniforms?.u_metallic).toBe(1);
        expect(defaults.material.uniforms?.u_roughness).toBe(1);
        expect(defaults.material.uniforms?.u_emissive).toEqual({ __type__: 'Color4', r: 0, g: 0, b: 0, a: 1 });
        expect(defaults.material.s_normal).toBeUndefined();
        expect(defaults.material.s_emissive).toBeUndefined();
    });

    it('sampler 下标越界时保留原始枚举供排错，但不生成 WebGPU sampler', () =>
    {
        expect(result.textures[3].samplerIndex).toBe(99);
        expect(result.textures[3].sampler).toBeUndefined();
        expect(material.samplers?.s_emissive).toBeUndefined();
    });

    it('未知 sampler 数字枚举不抛错，回落到 repeat + linear 并保留原值', () =>
    {
        const info = result.textures[4];

        expect(info.wrapS).toBe(1);
        expect(info.wrapT).toBe(2);
        expect(info.magFilter).toBe(3);
        expect(info.minFilter).toBe(4);
        expect(info.sampler).toEqual({
            label: 'sampler-invalid',
            addressModeU: 'repeat',
            addressModeV: 'repeat',
            magFilter: 'linear',
            minFilter: 'linear',
            lodMaxClamp: 0,
            maxAnisotropy: 1,
        });
    });

    it('normalTexture 需要切线：加载器为带 UV 的 primitive 生成非零切线', () =>
    {
        expect(pbr.geometry.tangents).toHaveLength(9);
        expect(Array.from(pbr.geometry.tangents!).some((value) => Math.abs(value) > 0.5)).toBe(true);
    });
});
