import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { encodeVtc1, vtc1Crc32 } from '../../../tools/vgm-offline/vtc1.mjs';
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

    it('pack-vwp1 CLI：--metalness 仅作用于 Cb-null/BC5_RG 缺省材质；RGB ORM 默认仍 1；显式覆盖优先；非法值拒绝', () =>
    {
        const packScript = fileURLToPath(new URL('../../../tools/vgm-offline/pack-vwp1.mjs', import.meta.url));
        const cubePath = `${fixturesDir}cube.vgm`;
        const dir = mkdtempSync(join(tmpdir(), 'vm-orm-pack-cli-'));

        try
        {
            const baseColor = makeVtc1(120, 120, 120, VTC1_ENC_BC1_RGB, VTC1_SEM_BASE_COLOR, VTC1_COLOR_SRGB);
            const ormCb = makeVtc1(200, 120, 50, VTC1_ENC_BC5_RG, VTC1_SEM_ORM, VTC1_COLOR_LINEAR);
            const ormRgb = makeVtc1(200, 120, 50, VTC1_ENC_BC4X3_RGB, VTC1_SEM_ORM, VTC1_COLOR_LINEAR);

            writeFileSync(join(dir, 'bc.vtc1'), baseColor);
            writeFileSync(join(dir, 'orm_cb.vtc1'), ormCb);
            writeFileSync(join(dir, 'orm_rgb.vtc1'), ormRgb);
            const spec = {
                worldId: 'pack_cli_orm',
                assets: [{ id: 'cube', vgm: cubePath }],
                textures: [
                    { id: 'bc', vtc1: 'bc.vtc1' },
                    { id: 'orm_cb', vtc1: 'orm_cb.vtc1', ormCbNull: true },
                    { id: 'orm_rgb', vtc1: 'orm_rgb.vtc1' },
                ],
                materials: [
                    { id: 'm_cb_default', baseColorTexture: 'bc', ormTexture: 'orm_cb' },
                    { id: 'm_cb_explicit', ormTexture: 'orm_cb', metallicFactor: 0.65 },
                    { id: 'm_rgb_default', baseColorTexture: 'bc', ormTexture: 'orm_rgb' },
                ],
                instances: [{ name: 'cube', asset: 'cube', material: 'm_cb_default' }],
            };
            const specPath = join(dir, 'world.spec.json');
            const outPath = join(dir, 'world.vwp1');
            const manifestPath = join(dir, 'manifest.json');

            writeFileSync(specPath, JSON.stringify(spec, null, 2), 'utf8');
            execFileSync(process.execPath, [packScript, '--spec', specPath, '--out', outPath, '--verify', '--manifest', manifestPath, '--metalness', '0.42'], { encoding: 'utf8' });
            const manMetal = JSON.parse(readFileSync(manifestPath, 'utf8')).materials as { id: string; metallicFactor: number }[];

            expect(manMetal.find((m) => m.id === 'm_cb_default')!.metallicFactor).toBe(0.42);
            expect(manMetal.find((m) => m.id === 'm_cb_explicit')!.metallicFactor).toBe(0.65);
            expect(manMetal.find((m) => m.id === 'm_rgb_default')!.metallicFactor).toBe(1);
            // 不带 --metalness：Cb-null 默认 0；RGB 默认仍 1
            execFileSync(process.execPath, [packScript, '--spec', specPath, '--out', outPath, '--verify', '--manifest', manifestPath], { encoding: 'utf8' });
            const manDefault = JSON.parse(readFileSync(manifestPath, 'utf8')).materials as { id: string; metallicFactor: number }[];

            expect(manDefault.find((m) => m.id === 'm_cb_default')!.metallicFactor).toBe(0);
            expect(manDefault.find((m) => m.id === 'm_cb_explicit')!.metallicFactor).toBe(0.65);
            expect(manDefault.find((m) => m.id === 'm_rgb_default')!.metallicFactor).toBe(1);
            // 非法 --metalness：CLI 明确拒绝
            expect(() => execFileSync(process.execPath, [packScript, '--spec', specPath, '--out', outPath, '--metalness', '1.5'], { encoding: 'utf8', stdio: 'pipe' })).toThrow();
        }
        finally
        {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('verifyVwp1Structure 负向：篡改二进制 ORM encoding / metallicFactor / 材质贴图引用后拒绝（校验真正执行）', () =>
    {
        const cube = encodeVgc1(readFileSync(`${fixturesDir}cube.vgm`), { pagesPerSlice: 4 }).buffer;
        const baseColor = makeVtc1(120, 120, 120, VTC1_ENC_BC1_RGB, VTC1_SEM_BASE_COLOR, VTC1_COLOR_SRGB);
        const ormCb = makeVtc1(200, 120, 50, VTC1_ENC_BC5_RG, VTC1_SEM_ORM, VTC1_COLOR_LINEAR);
        const built = buildVwp1({
            worldId: 'tamper_test',
            assets: [{ id: 'cube', bytes: cube }],
            textures: [{ id: 'bc', bytes: baseColor }, { id: 'orm_cb', bytes: ormCb, ormCbNull: true }],
            materials: [{ id: 'm_default', baseColorTexture: 'bc', ormTexture: 'orm_cb' }],
            instances: [{ name: 'cube', asset: 'cube', material: 'm_default' }],
        });

        expect(verifyVwp1Structure(built.buffer).ok).toBe(true);
        const fixHeaderCrc = (buf: Buffer): void =>
        {
            buf.writeUInt32LE(vtc1Crc32(buf, 0, 248), 248);
        };
        const findMaterial = (buf: Buffer, targetId: string): { entryOffset: number; fieldBase: number } | null =>
        {
            const matOffset = Number(buf.readBigUInt64LE(76));
            const matLen = buf.readUInt32LE(84);
            let cur = 0;

            while (cur < matLen)
            {
                const base = matOffset + cur;
                const idLen = buf.readUInt16LE(base);
                const id = buf.subarray(base + 2, base + 2 + idLen).toString('utf8');

                if (id === targetId) return { entryOffset: base, fieldBase: base + 2 + idLen };
                cur += 2 + idLen + 40;
            }

            return null;
        };

        // 1) 篡改二进制贴图 encoding=BC4X3_RGB(3)（semantic 仍 ORM）→ manifest ormCbNull=true 与二进制不一致
        {
            const buf = Buffer.from(built.buffer);
            const ttOff = Number(buf.readBigUInt64LE(60));
            const ttLen = buf.readUInt32LE(68);
            let cur = 0;
            let found = false;

            while (cur < ttLen)
            {
                const base = ttOff + cur;
                const idLen = buf.readUInt16LE(base);
                const id = buf.subarray(base + 2, base + 2 + idLen).toString('utf8');
                const f = base + 2 + idLen;

                if (id === 'orm_cb')
                {
                    buf[f + 64] = VTC1_ENC_BC4X3_RGB;
                    found = true;
                    break;
                }
                cur += 2 + idLen + 68;
            }
            expect(found).toBe(true);
            buf.writeUInt32LE(vtc1Crc32(buf, ttOff, ttOff + ttLen), 72);
            fixHeaderCrc(buf);
            const vr = verifyVwp1Structure(buf);

            expect(vr.ok).toBe(false);
            expect(vr.errors.join('\n')).toContain('ormCbNull');
        }
        // 2) 篡改二进制材质 metallicFactor（0→0.5）→ manifest metallicFactor 与 MaterialTable 不一致
        {
            const buf = Buffer.from(built.buffer);
            const mat = findMaterial(buf, 'm_default')!;
            const matOff = Number(buf.readBigUInt64LE(76));
            const matLen = buf.readUInt32LE(84);

            buf.writeFloatLE(0.5, mat.fieldBase + 24);
            buf.writeUInt32LE(vtc1Crc32(buf, matOff, matOff + matLen), 88);
            fixHeaderCrc(buf);
            const vr = verifyVwp1Structure(buf);

            expect(vr.ok).toBe(false);
            expect(vr.errors.join('\n')).toContain('metallicFactor 与 MaterialTable 不一致');
        }
        // 3) 篡改二进制材质 ormTexture 引用为 NO_TEXTURE → manifest 引用不一致拒绝
        {
            const buf = Buffer.from(built.buffer);
            const mat = findMaterial(buf, 'm_default')!;
            const matOff = Number(buf.readBigUInt64LE(76));
            const matLen = buf.readUInt32LE(84);

            buf.writeUInt16LE(0xffff, mat.fieldBase + 4);
            buf.writeUInt32LE(vtc1Crc32(buf, matOff, matOff + matLen), 88);
            fixHeaderCrc(buf);
            const vr = verifyVwp1Structure(buf);

            expect(vr.ok).toBe(false);
            expect(vr.errors.join('\n')).toContain('与 MaterialTable=65535 不一致');
        }
    });

    it('avif-set RGB 重转清除残留 ormCbNull（先 Cb-null 后 RGB）', () =>
    {
        const baseSpec = {
            worldId: 'w',
            textures: [{ id: 'pbr_orm' }],
            materials: [{ id: 'm', baseColorTexture: 'pbr_baseColor', ormTexture: 'pbr_orm' }],
        };
        const cb = applyConvertedTexturesToSpec(structuredClone(baseSpec), [
            { id: 'pbr_orm', name: 'orm', key: 'orm', ormCbNull: true, outVtc1: '/out/orm-cb.vtc1' },
        ], '/out/world-cb.spec.json', { metalness: 0 });

        expect(cb.textures[0].ormCbNull).toBe(true);
        const rgb = applyConvertedTexturesToSpec(cb, [
            { id: 'pbr_orm', name: 'orm', key: 'orm', outVtc1: '/out/orm-rgb.vtc1' },
        ], '/out/world-rgb.spec.json', {});

        expect(rgb.textures[0].vtc1).toBe('orm-rgb.vtc1');
        expect('ormCbNull' in rgb.textures[0]).toBe(false);
    });
});
