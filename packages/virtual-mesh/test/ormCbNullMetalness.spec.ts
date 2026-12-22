import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
    VTC1_COLOR_LINEAR,
    VTC1_COLOR_SRGB,
    VTC1_ENC_BC1_RGB,
    VTC1_ENC_BC4X3_RGB,
    VTC1_ENC_BC5_RG,
    VTC1_ENC_RAW_RGBA8,
    VTC1_SEM_BASE_COLOR,
    VTC1_SEM_NORMAL,
    VTC1_SEM_ORM,
    decodeVtc1,
} from '../src/format/vtc1';
import { applyConvertedTexturesToSpec, inferAvifTextureDef, parseMetalnessValue } from '../../../tools/vgm-offline/avif-set-to-vtc1.mjs';
import { buildVwp1, verifyVwp1Structure } from '../../../tools/vgm-offline/vwp1-codec.mjs';
import { encodeVtc1 } from '../../../tools/vgm-offline/vtc1.mjs';
import { encodeVgc1 } from '../../../tools/vgm-offline/vgc-codec.mjs';
import { parseVwp1 } from '../src/world/vwp1-format';
import { createPbrMaterialFromVtc1Bytes } from '../src/logic/VirtualMeshTextureLoader';
import {
    buildPbrUniformValues,
    createPbrMaterialFromTextures,
    resolveVirtualMeshLighting,
} from '../src/logic/VirtualMeshPbr';

const fixturesDir = fileURLToPath(new URL('../test/fixtures/', import.meta.url));

function makeImage(width: number, height: number, r: number, g: number, b: number): Uint8Array
{
    const rgba = new Uint8Array(width * height * 4);

    for (let i = 0; i < width * height; i++)
    {
        rgba[i * 4] = r;
        rgba[i * 4 + 1] = g;
        rgba[i * 4 + 2] = b;
        rgba[i * 4 + 3] = 255;
    }

    return rgba;
}

function makeVtc1(r: number, g: number, b: number, encoding: number, semantic: number, colorSpace: number): Uint8Array
{
    const width = 16;
    const height = 16;
    const enc = encodeVtc1(makeImage(width, height, r, g, b), width, height, { encoding, semantic, colorSpace });

    return new Uint8Array(enc.buffer, enc.byteOffset, enc.byteLength);
}

describe('@feng3d/virtual-mesh #212 ORM Cb-null 固定金属度（opt-in，默认 RGB 不变）', () =>
{
    it('avif-set 工具：ORM Cb-null 使用 BC5_RG 两通道、spec 写 ormCbNull + 材质 metallicFactor 默认/覆盖，非法输入拒绝', () =>
    {
        expect(inferAvifTextureDef('orm.avif')).toMatchObject({ key: 'orm', semantic: VTC1_SEM_ORM, encoding: VTC1_ENC_BC4X3_RGB });
        expect(inferAvifTextureDef('orm.avif').ormCbNull).toBeUndefined();
        expect(inferAvifTextureDef('orm.avif', { ormCbNull: true })).toMatchObject({
            key: 'orm', semantic: VTC1_SEM_ORM, encoding: VTC1_ENC_BC5_RG, ormCbNull: true,
        });
        // 只影响 ORM；baseColor 等不变
        expect(inferAvifTextureDef('baseColor.avif', { ormCbNull: true })).toMatchObject({ key: 'baseColor', encoding: VTC1_ENC_BC1_RGB });
        expect(inferAvifTextureDef('baseColor.avif', { ormCbNull: true }).ormCbNull).toBeUndefined();

        expect(parseMetalnessValue(0)).toBe(0);
        expect(parseMetalnessValue('0.25')).toBe(0.25);
        expect(() => parseMetalnessValue(-0.1)).toThrow('0..1');
        expect(() => parseMetalnessValue(1.1)).toThrow('0..1');
        expect(() => parseMetalnessValue('abc')).toThrow('0..1');

        const converted = [
            { id: 'pbr_orm', name: 'orm', key: 'orm', ormCbNull: true, outVtc1: '/out/orm.vtc1' },
            { id: 'pbr_baseColor', name: 'baseColor', key: 'baseColor', outVtc1: '/out/baseColor.vtc1' },
        ];
        const baseSpec = {
            worldId: 'w',
            textures: [{ id: 'pbr_orm' }, { id: 'pbr_baseColor' }],
            materials: [
                { id: 'm_default', baseColorTexture: 'pbr_baseColor', ormTexture: 'pbr_orm' },
                { id: 'm_override', ormTexture: 'pbr_orm', metallicFactor: 0.65 },
                { id: 'm_other', baseColorTexture: 'pbr_baseColor' },
            ],
        };
        const specDefault = applyConvertedTexturesToSpec(baseSpec, converted, '/out/world.spec.json', { metalness: 0 });
        const ormEntry = specDefault.textures.find((t: { id: string }) => t.id === 'pbr_orm');

        expect(ormEntry).toMatchObject({ vtc1: 'orm.vtc1', ormCbNull: true });
        expect(specDefault.textures.find((t: { id: string }) => t.id === 'pbr_baseColor').ormCbNull).toBeUndefined();
        expect(specDefault.materials.find((m: { id: string }) => m.id === 'm_default').metallicFactor).toBe(0);
        expect(specDefault.materials.find((m: { id: string }) => m.id === 'm_override').metallicFactor).toBe(0.65);
        expect(specDefault.materials.find((m: { id: string }) => m.id === 'm_other').metallicFactor).toBeUndefined();

        const specMetal = applyConvertedTexturesToSpec(baseSpec, converted, '/out/world.spec.json', { metalness: 0.42 });

        expect(specMetal.materials.find((m: { id: string }) => m.id === 'm_default').metallicFactor).toBe(0.42);
        expect(specMetal.materials.find((m: { id: string }) => m.id === 'm_override').metallicFactor).toBe(0.65);
        expect(() => applyConvertedTexturesToSpec(baseSpec, converted, '/out/world.spec.json', { metalness: 2 })).toThrow('metalness');
        const badOverride = structuredClone(baseSpec);

        badOverride.materials[1].metallicFactor = 1.5;
        expect(() => applyConvertedTexturesToSpec(badOverride, converted, '/out/world.spec.json', {})).toThrow('metallicFactor');
    });

    it('VTC1 ORM Cb-null：BC5_RG 两通道保留 AO/roughness，B（metalness）为 0', () =>
    {
        const bytes = makeVtc1(200, 120, 50, VTC1_ENC_BC5_RG, VTC1_SEM_ORM, VTC1_COLOR_LINEAR);
        const dec = decodeVtc1(bytes);

        expect(dec.width).toBe(16);
        expect(dec.height).toBe(16);
        expect(dec.encoding).toBe(VTC1_ENC_BC5_RG);
        expect(dec.semantic).toBe(VTC1_SEM_ORM);
        expect(Math.abs(dec.rgba[0] - 200)).toBeLessThanOrEqual(4);
        expect(Math.abs(dec.rgba[1] - 120)).toBeLessThanOrEqual(4);
        expect(dec.rgba[2]).toBe(0); // 无逐像素 metalness
        expect(dec.rgba[3]).toBe(255);
    });

    it('buildVwp1/verifyVwp1Structure：Cb-null ORM 默认 metallicFactor=0、每材质覆盖写入/解析一致，manifest ormCbNull 标记；RGB 默认仍 1 且无标记', () =>
    {
        const cube = encodeVgc1(readFileSync(`${fixturesDir}cube.vgm`), { pagesPerSlice: 4 }).buffer;
        const baseColor = makeVtc1(120, 120, 120, VTC1_ENC_BC1_RGB, VTC1_SEM_BASE_COLOR, VTC1_COLOR_SRGB);
        const normal = makeVtc1(128, 128, 255, VTC1_ENC_BC5_RG, VTC1_SEM_NORMAL, VTC1_COLOR_LINEAR);
        const ormCb = makeVtc1(200, 120, 50, VTC1_ENC_BC5_RG, VTC1_SEM_ORM, VTC1_COLOR_LINEAR);
        const ormRgb = makeVtc1(200, 120, 50, VTC1_ENC_BC4X3_RGB, VTC1_SEM_ORM, VTC1_COLOR_LINEAR);
        const built = buildVwp1({
            worldId: 'orm_cbnull_test',
            pagesPerSlice: 4,
            assets: [{ id: 'cube', bytes: cube }],
            textures: [
                { id: 'bc', bytes: baseColor },
                { id: 'n', bytes: normal },
                { id: 'orm_cb', bytes: ormCb, ormCbNull: true },
                { id: 'orm_rgb', bytes: ormRgb },
            ],
            materials: [
                { id: 'm_default', baseColorTexture: 'bc', normalTexture: 'n', ormTexture: 'orm_cb' },
                { id: 'm_override', ormTexture: 'orm_cb', metallicFactor: 0.65 },
                { id: 'm_rgb', ormTexture: 'orm_rgb' },
            ],
            instances: [{ name: 'cube', asset: 'cube', material: 'm_default' }],
        });
        const vr = verifyVwp1Structure(built.buffer, { decodeEmbedded: true });

        expect(vr.ok).toBe(true);
        const man = built.manifest as {
            textures: { id: string; ormCbNull?: boolean }[];
            materials: { id: string; metallicFactor?: number }[];
        };

        expect(man.textures.find((t) => t.id === 'orm_cb')!.ormCbNull).toBe(true);
        expect(man.textures.find((t) => t.id === 'orm_rgb')!.ormCbNull).toBeUndefined();
        expect(man.materials.find((m) => m.id === 'm_default')!.metallicFactor).toBe(0);
        expect(man.materials.find((m) => m.id === 'm_override')!.metallicFactor).toBe(0.65);
        expect(man.materials.find((m) => m.id === 'm_rgb')!.metallicFactor).toBe(1);

        const parsed = parseVwp1(new Uint8Array(built.buffer));

        expect(parsed.materialMap.get('m_default')!.metallicFactor).toBe(0);
        expect(parsed.materialMap.get('m_override')!.metallicFactor).toBeCloseTo(0.65, 6);
        expect(parsed.materialMap.get('m_rgb')!.metallicFactor).toBe(1);
    });

    it('buildVwp1 校验拒绝：ormCbNull 标记不一致 / metallicFactor 越界 / ORM 非法 encoding', () =>
    {
        const cube = encodeVgc1(readFileSync(`${fixturesDir}cube.vgm`), { pagesPerSlice: 4 }).buffer;
        const baseColor = makeVtc1(120, 120, 120, VTC1_ENC_BC1_RGB, VTC1_SEM_BASE_COLOR, VTC1_COLOR_SRGB);
        const ormCb = makeVtc1(200, 120, 50, VTC1_ENC_BC5_RG, VTC1_SEM_ORM, VTC1_COLOR_LINEAR);
        const ormRaw = makeVtc1(200, 120, 50, VTC1_ENC_RAW_RGBA8, VTC1_SEM_ORM, VTC1_COLOR_LINEAR);
        const common = { worldId: 'w', assets: [{ id: 'cube', bytes: cube }], instances: [{ name: 'cube', asset: 'cube' }] };

        expect(() => buildVwp1({
            ...common,
            textures: [{ id: 'orm', bytes: ormCb, ormCbNull: false }],
            materials: [],
        })).toThrow('ormCbNull');
        expect(() => buildVwp1({
            ...common,
            textures: [{ id: 'orm', bytes: ormCb }],
            materials: [{ id: 'm', ormTexture: 'orm', metallicFactor: 1.2 }],
        })).toThrow('metallicFactor');
        expect(() => buildVwp1({
            ...common,
            textures: [{ id: 'orm', bytes: ormCb }],
            materials: [{ id: 'm', ormTexture: 'orm', metallicFactor: -0.1 }],
        })).toThrow('metallicFactor');
        expect(() => buildVwp1({
            ...common,
            textures: [{ id: 'orm', bytes: ormRaw }],
            materials: [{ id: 'm', ormTexture: 'orm' }],
        })).toThrow('ORM 语义仅支持');
        // 合法对照：Cb-null + 材质默认 0
        const ok = buildVwp1({
            ...common,
            textures: [{ id: 'bc', bytes: baseColor }, { id: 'orm', bytes: ormCb }],
            materials: [{ id: 'm', baseColorTexture: 'bc', ormTexture: 'orm' }],
        });

        expect(verifyVwp1Structure(ok.buffer).ok).toBe(true);
    });

    it('运行时材质：ORM Cb-null 检测为固定金属度（默认 0 / 覆盖生效 / params4.z flag），RGB ORM 旧行为不变，GPU 字节更小', async () =>
    {
        const baseColorBytes = makeVtc1(120, 120, 120, VTC1_ENC_BC1_RGB, VTC1_SEM_BASE_COLOR, VTC1_COLOR_SRGB);
        const normalBytes = makeVtc1(128, 128, 255, VTC1_ENC_BC5_RG, VTC1_SEM_NORMAL, VTC1_COLOR_LINEAR);
        const ormCbBytes = makeVtc1(200, 120, 50, VTC1_ENC_BC5_RG, VTC1_SEM_ORM, VTC1_COLOR_LINEAR);
        const ormRgbBytes = makeVtc1(200, 120, 50, VTC1_ENC_BC4X3_RGB, VTC1_SEM_ORM, VTC1_COLOR_LINEAR);

        // 1) decoded 路径（createPbrMaterialFromTextures）
        const decodedCb = new Map([
            ['bc', decodeVtc1(baseColorBytes)],
            ['normal', decodeVtc1(normalBytes)],
            ['orm', decodeVtc1(ormCbBytes)],
        ]);
        const matCb = createPbrMaterialFromTextures({ baseColorTexture: 'bc', normalTexture: 'normal', ormTexture: 'orm' }, decodedCb);

        expect(matCb.ormFixedMetalness).toBe(true);
        expect(matCb.metallicFactor).toBe(0);
        const matCbOverride = createPbrMaterialFromTextures({ ormTexture: 'orm', metallicFactor: 0.8 }, decodedCb);

        expect(matCbOverride.ormFixedMetalness).toBe(true);
        expect(matCbOverride.metallicFactor).toBe(0.8);
        const matClamp = createPbrMaterialFromTextures({ ormTexture: 'orm', metallicFactor: 2 }, decodedCb);

        expect(matClamp.metallicFactor).toBe(1);
        const decodedRgb = new Map(decodedCb);

        decodedRgb.set('orm', decodeVtc1(ormRgbBytes));
        const matRgb = createPbrMaterialFromTextures({ ormTexture: 'orm' }, decodedRgb);

        expect(matRgb.ormFixedMetalness).toBeUndefined();
        expect(matRgb.metallicFactor).toBe(1);
        const lighting = resolveVirtualMeshLighting();
        const uniCb = buildPbrUniformValues(matCbOverride, false, false, lighting);
        const uniRgb = buildPbrUniformValues(matRgb, false, false, lighting);

        expect(Array.from(uniCb.params4)).toEqual([1, 0, 1, 0]);
        expect(uniCb.params[0]).toBeCloseTo(0.8, 6);
        expect(Array.from(uniRgb.params4)).toEqual([1, 0, 0, 0]);
        expect(uniRgb.params[0]).toBe(1);

        // 2) VTC1 bytes 世界路径（createPbrMaterialFromVtc1Bytes）：默认 0 / 覆盖 / GPU 字节
        const textureBytes = new Map<string, Uint8Array>([
            ['bc', baseColorBytes], ['normal', normalBytes], ['orm', ormCbBytes],
        ]);
        const builtCb = await createPbrMaterialFromVtc1Bytes({
            material: { baseColorTexture: 'bc', normalTexture: 'normal', ormTexture: 'orm' },
            textureBytes,
            hasBcFeature: true,
            preferCompressedGpuFormat: true,
            mipMode: 'sync',
        });

        expect(builtCb.material.ormFixedMetalness).toBe(true);
        expect(builtCb.material.metallicFactor).toBe(0);
        const builtOverride = await createPbrMaterialFromVtc1Bytes({
            material: { ormTexture: 'orm', metallicFactor: 0.35 },
            textureBytes,
            hasBcFeature: true,
            preferCompressedGpuFormat: true,
            mipMode: 'sync',
        });

        expect(builtOverride.material.ormFixedMetalness).toBe(true);
        expect(builtOverride.material.metallicFactor).toBe(0.35);
        const textureBytesRgb = new Map(textureBytes);

        textureBytesRgb.set('orm', ormRgbBytes);
        const builtRgb = await createPbrMaterialFromVtc1Bytes({
            material: { baseColorTexture: 'bc', normalTexture: 'normal', ormTexture: 'orm' },
            textureBytes: textureBytesRgb,
            hasBcFeature: true,
            preferCompressedGpuFormat: true,
            mipMode: 'sync',
        });

        expect(builtRgb.material.ormFixedMetalness).toBeUndefined();
        expect(builtRgb.material.metallicFactor).toBe(1);
        // BC5_RG 两通道比 BC4x3_RGB 少约 1/3 ORM GPU 字节
        expect(builtCb.stats.gpuBytes).toBeLessThan(builtRgb.stats.gpuBytes);
        expect(builtCb.stats.gpuDirectChannels).toBe(3);
        expect(builtRgb.stats.gpuDirectChannels).toBe(3);
    });
});
