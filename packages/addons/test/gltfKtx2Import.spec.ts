import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import './browser-stub';

import { loadGLTFFromBuffer, parseGLTF } from '../src/loaders/GLTFLoader';
import { isKTX2Bytes, loadKTX2Transcoder, type BasisTranscoderFactory } from '../src/loaders/ktx2/KTX2Transcoder';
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

interface FakeBasisOptions
{
    readonly valid?: boolean;
    readonly uastc?: boolean;
    readonly width?: number;
    readonly height?: number;
    readonly levels?: number;
    readonly hasAlpha?: boolean;
    readonly startOk?: boolean;
    readonly transcodeOk?: boolean;
    readonly size?: number;
    readonly closed?: boolean;
    readonly deleted?: boolean;
}

/** 构造不依赖 WASM 的 BASIS 工厂（用于覆盖转码器错误分支与注入配置） */
function makeBasisFactory(options: FakeBasisOptions = {}): BasisTranscoderFactory
{
    return (module: Record<string, unknown>) =>
    {
        module.initializeBasis = () =>
        { /* no-op */ };
        module.KTX2File = class
        {
            isValid(): boolean
            {
                return options.valid !== false;
            }
            isUASTC(): boolean
            {
                return options.uastc === true;
            }
            getWidth(): number
            {
                return options.width ?? 2;
            }
            getHeight(): number
            {
                return options.height ?? 2;
            }
            getLevels(): number
            {
                return options.levels ?? 1;
            }
            getLayers(): number
            {
                return 1;
            }
            getFaces(): number
            {
                return 1;
            }
            getHasAlpha(): boolean
            {
                return options.hasAlpha === true;
            }
            startTranscoding(): boolean
            {
                return options.startOk !== false;
            }
            getImageTranscodedSizeInBytes(): number
            {
                return options.size ?? 16;
            }
            transcodeImage(dst: Uint8Array): boolean
            {
                if (options.transcodeOk === false) return false;
                dst.fill(200);

                return true;
            }
            close(): void
            {
                options.closed = true;
            }
            delete(): void
            {
                options.deleted = true;
            }
        };
        (module.onRuntimeInitialized as (() => void) | undefined)?.();

        return Promise.resolve(module);
    };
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

    it('正交相机 / 聚光灯元数据与必需 Draco 扩展报错', async () =>
    {
        const gltf = JSON.parse(makeKtx2Gltf());

        gltf.cameras = [{ name: 'Ortho', type: 'orthographic', orthographic: { xmag: 2, ymag: 3, znear: 0.2, zfar: 50 } }];
        gltf.extensions.KHR_lights_punctual.lights = [{ name: 'Spot', type: 'spot', spot: { innerConeAngle: 0.2 } }];
        const ortho = parseGLTF(JSON.stringify(gltf));

        expect(ortho.cameras[0]).toMatchObject({ type: 'orthographic', xmag: 2, ymag: 3, znear: 0.2, zfar: 50 });
        expect(ortho.lights[0].spot).toEqual({ innerConeAngle: 0.2, outerConeAngle: Math.PI / 4 });
        expect(ortho.lights[0].color).toEqual([1, 1, 1]);
        expect(ortho.lights[0].intensity).toBe(1);

        const withDraco = JSON.parse(makeKtx2Gltf());

        withDraco.extensionsRequired = ['KHR_draco_mesh_compression'];
        await expect(loadGLTFFromBuffer(new TextEncoder().encode(JSON.stringify(withDraco)).buffer as ArrayBuffer))
            .rejects.toThrow(/Draco/);
    });

    it('外部 .ktx2 贴图经 fetchImpl 取回并转码；HTTP 失败明确报错', async () =>
    {
        const gltf = JSON.parse(makeKtx2Gltf());
        const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
        const indices = new Uint16Array([0, 1, 2]);
        const bin = new Uint8Array(42);

        bin.set(new Uint8Array(positions.buffer), 0);
        bin.set(new Uint8Array(indices.buffer), 36);
        gltf.buffers = [{ byteLength: 42, uri: `data:application/octet-stream;base64,${Buffer.from(bin).toString('base64')}` }];
        gltf.bufferViews = [
            { buffer: 0, byteOffset: 0, byteLength: 36 },
            { buffer: 0, byteOffset: 36, byteLength: 6 },
        ];
        gltf.accessors = [
            { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' },
            { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' },
        ];
        gltf.images = [{ uri: 'tex.ktx2' }];
        const buffer = new TextEncoder().encode(JSON.stringify(gltf)).buffer as ArrayBuffer;
        const ktx2 = { basisFactory: makeBasisFactory(), wasmBinary: new Uint8Array([0]) };
        const fetched: string[] = [];
        const result = await loadGLTFFromBuffer(buffer, {
            baseUri: 'https://host/models/scene.gltf',
            ktx2,
            fetchImpl: (async (url: string | URL | Request) =>
            {
                fetched.push(String(url));

                return new Response(readFileSync(FIXTURE), { status: 200 });
            }) as typeof fetch,
        });

        expect(fetched).toEqual(['https://host/models/tex.ktx2']);
        expect(result.ktx2Textures).toHaveLength(1);

        await expect(loadGLTFFromBuffer(buffer, {
            baseUri: 'https://host/models/scene.gltf',
            ktx2,
            fetchImpl: (async () => new Response('', { status: 404, statusText: 'Not Found' })) as typeof fetch,
        })).rejects.toThrow(/HTTP 404/);
    });

    it('KTX2Transcoder：配置缺失、加载失败、注入工厂与转码错误分支', async () =>
    {
        expect(isKTX2Bytes(new Uint8Array(4))).toBe(false);
        expect(isKTX2Bytes(new Uint8Array([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);

        await expect(loadKTX2Transcoder({ wasmBinary: new Uint8Array([0]) })).rejects.toThrow(/jsUrl/);
        await expect(loadKTX2Transcoder({ basisFactory: makeBasisFactory() })).rejects.toThrow(/wasmUrl/);
        await expect(loadKTX2Transcoder({
            jsUrl: 'missing.js',
            wasmUrl: 'x.wasm',
            fetchImpl: (async () => new Response('', { status: 404 })) as typeof fetch,
        })).rejects.toThrow(/HTTP 404/);
        await expect(loadKTX2Transcoder({
            jsUrl: 'bad.js',
            wasmUrl: 'x.wasm',
            fetchImpl: (async () => new Response('var notAFactory = 1;', { status: 200 })) as typeof fetch,
        })).rejects.toThrow(/未导出 BASIS/);
        await expect(loadKTX2Transcoder({
            jsUrl: 'fake.js',
            wasmUrl: 'x.wasm',
            fetchImpl: (async (input: string | URL | Request) =>
            {
                if (String(input).endsWith('.js'))
                {
                    return new Response('module.exports = function(m) { if (m.onRuntimeInitialized) m.onRuntimeInitialized(); };', { status: 200 });
                }

                return new Response('', { status: 500 });
            }) as typeof fetch,
        })).rejects.toThrow(/HTTP 500/);

        const options: FakeBasisOptions = {};
        const transcoder = await loadKTX2Transcoder({ basisFactory: makeBasisFactory(options), wasmBinary: new Uint8Array([0]) });
        const decoded = transcoder.transcode(new Uint8Array(12));

        expect(decoded).toMatchObject({ width: 2, height: 2, hasAlpha: false, sourceFormat: 'etc1s' });
        expect(decoded.rgba).toHaveLength(16);
        expect(decoded.rgba[0]).toBe(200);
        expect(options.closed).toBe(true);
        expect(options.deleted).toBe(true);

        const uastc = await loadKTX2Transcoder({
            basisFactory: makeBasisFactory({ uastc: true, hasAlpha: true, width: 4, height: 4, size: 64 }),
            wasmBinary: new Uint8Array([0]),
        });

        expect(uastc.transcode(new Uint8Array(12))).toMatchObject({ width: 4, height: 4, hasAlpha: true, sourceFormat: 'uastc' });

        const invalid = await loadKTX2Transcoder({ basisFactory: makeBasisFactory({ valid: false }), wasmBinary: new Uint8Array([0]) });

        expect(() => invalid.transcode(new Uint8Array(12))).toThrow(/无效/);

        const zeroSize = await loadKTX2Transcoder({ basisFactory: makeBasisFactory({ width: 0, height: 0 }), wasmBinary: new Uint8Array([0]) });

        expect(() => zeroSize.transcode(new Uint8Array(12))).toThrow(/尺寸/);

        const badStart = await loadKTX2Transcoder({ basisFactory: makeBasisFactory({ startOk: false }), wasmBinary: new Uint8Array([0]) });

        expect(() => badStart.transcode(new Uint8Array(12))).toThrow(/startTranscoding/);

        const badTranscode = await loadKTX2Transcoder({ basisFactory: makeBasisFactory({ transcodeOk: false }), wasmBinary: new Uint8Array([0]) });

        expect(() => badTranscode.transcode(new Uint8Array(12))).toThrow(/transcodeImage/);
    });
});
