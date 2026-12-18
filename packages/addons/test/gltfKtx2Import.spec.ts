import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import './browser-stub';

import { loadGLTFFromBuffer, parseGLTF } from '../src/loaders/GLTFLoader';
import type { Texture } from '@feng3d/webgpu';

/**
 * KTX2/Basis 贴图 + 相机/灯光最小支持验收（Phase 1 通用场景导入）。
 *
 * 夹具 `fixtures/chronograph_dgg_basecolor.ktx2` 来自 Khronos glTF-Sample-Assets
 * `ChronographWatch/glTF-KTX-BasisU`（CC-BY-4.0），仅用于验证 Basis→RGBA8 转码链路。
 */
const FIXTURE = new URL('./fixtures/chronograph_dgg_basecolor.ktx2', import.meta.url);
const BASIS_DIR = new URL('../../feng3d/examples/resources/basis/', import.meta.url);

function makeKtx2Gltf(): string
{
    const ktx2 = readFileSync(FIXTURE);
    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const indices = new Uint16Array([0, 1, 2]);
    const geometryBytes = 42;
    const bufferBytes = new Uint8Array(geometryBytes + ktx2.length);

    bufferBytes.set(new Uint8Array(positions.buffer), 0);
    bufferBytes.set(new Uint8Array(indices.buffer), 36);
    bufferBytes.set(ktx2, geometryBytes);

    return JSON.stringify({
        asset: { version: '2.0' },
        extensionsUsed: ['KHR_texture_basisu', 'KHR_lights_punctual'],
        extensions: {
            KHR_lights_punctual: {
                lights: [{ name: 'Key', type: 'directional', color: [1, 0.5, 0.25], intensity: 2 }],
            },
        },
        buffers: [{ byteLength: bufferBytes.length, uri: `data:application/octet-stream;base64,${Buffer.from(bufferBytes).toString('base64')}` }],
        bufferViews: [
            { buffer: 0, byteOffset: 0, byteLength: 36 },
            { buffer: 0, byteOffset: 36, byteLength: 6 },
            { buffer: 0, byteOffset: geometryBytes, byteLength: ktx2.length },
        ],
        accessors: [
            { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' },
            { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' },
        ],
        images: [{ bufferView: 2, mimeType: 'image/ktx2', name: 'basecolor' }],
        textures: [{ extensions: { KHR_texture_basisu: { source: 0 } } }],
        materials: [{ name: 'KtxBase', pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }] }],
        nodes: [
            { name: 'MeshNode', mesh: 0, extensions: { KHR_lights_punctual: { light: 0 } } },
            { name: 'CamNode', camera: 0 },
        ],
        cameras: [{ name: 'Cam', type: 'perspective', perspective: { yfov: 0.8, znear: 0.1, zfar: 100 } }],
        scenes: [{ nodes: [0, 1] }],
    });
}

function localFetch(url: string): Promise<Response>
{
    const name = String(url).split('/').pop() as string;
    const bytes = readFileSync(new URL(name, BASIS_DIR));

    return Promise.resolve(new Response(bytes, { status: 200 }));
}

describe('GLTFLoader KTX2/Basis + 相机灯光（Phase 1）', () =>
{
    it('同步解析识别 KHR_texture_basisu source，并解析相机/灯光元数据', () =>
    {
        const result = parseGLTF(makeKtx2Gltf());

        expect(result.textures).toHaveLength(1);
        expect(result.textures[0].sourceIndex).toBe(0);
        expect(result.cameras).toHaveLength(1);
        expect(result.cameras[0]).toMatchObject({ type: 'perspective', nodeIndex: 1, nodeName: 'CamNode', yfov: 0.8 });
        expect(result.lights).toHaveLength(1);
        expect(result.lights[0]).toMatchObject({ type: 'directional', nodeIndex: 0, nodeName: 'MeshNode', intensity: 2 });
        expect(result.lights[0].color).toEqual([1, 0.5, 0.25]);
    });

    it('交错顶点缓冲（byteStride）按步长读取 POSITION/NORMAL，不把属性间填充当坐标', () =>
    {
        // 2 个顶点，交错布局：每顶点 32 B = pos(12) + normal(12) + pad(8)
        const stride = 32;
        const bin = new Uint8Array(stride * 2 + 12);
        const dv = new DataView(bin.buffer);
        const write3 = (offset: number, x: number, y: number, z: number): void =>
        {
            dv.setFloat32(offset, x, true);
            dv.setFloat32(offset + 4, y, true);
            dv.setFloat32(offset + 8, z, true);
        };

        write3(0, 1, 2, 3);
        write3(12, 0, 1, 0);
        write3(stride, 4, 5, 6);
        write3(stride + 12, 0, 0, 1);
        bin.set(new Uint16Array([0, 1, 0]).buffer, stride * 2);
        const json = JSON.stringify({
            asset: { version: '2.0' },
            buffers: [{ byteLength: bin.length, uri: `data:application/octet-stream;base64,${Buffer.from(bin).toString('base64')}` }],
            bufferViews: [
                { buffer: 0, byteOffset: 0, byteLength: stride * 2, byteStride: stride },
                { buffer: 0, byteOffset: stride * 2, byteLength: 6 },
            ],
            accessors: [
                { bufferView: 0, byteOffset: 0, componentType: 5126, count: 2, type: 'VEC3' },
                { bufferView: 0, byteOffset: 12, componentType: 5126, count: 2, type: 'VEC3' },
                { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' },
            ],
            meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2 }] }],
            nodes: [{ mesh: 0 }],
            scenes: [{ nodes: [0] }],
        });
        const result = parseGLTF(json);

        expect(result.primitives[0].geometry.positions).toEqual([1, 2, 3, 4, 5, 6]);
        expect(result.primitives[0].geometry.normals).toEqual([0, 1, 0, 0, 0, 1]);
    });

    it('未配置 ktx2 转码器时明确报错；配置后转码为运行期 Texture', async () =>
    {
        const buffer = new TextEncoder().encode(makeKtx2Gltf()).buffer;

        await expect(loadGLTFFromBuffer(buffer)).rejects.toThrow(/KTX2\/Basis/);

        const result = await loadGLTFFromBuffer(buffer, {
            ktx2: { jsUrl: 'basis_transcoder.js', wasmUrl: 'basis_transcoder.wasm', fetchImpl: localFetch as typeof fetch },
        });
        const texture = result.primitives[0].material.s_diffuse as Texture;

        expect(result.ktx2Textures).toHaveLength(1);
        expect(result.ktx2Textures[0]).toMatchObject({
            imageIndex: 0,
            textureIndexes: [0],
            width: 512,
            height: 256,
            sourceFormat: 'etc1s',
        });
        expect(texture.descriptor.size).toEqual([512, 256]);
        expect(texture.descriptor.format).toBe('rgba8unorm');
        expect(texture.sources?.[0]?.image).toBeDefined();
    });
});
