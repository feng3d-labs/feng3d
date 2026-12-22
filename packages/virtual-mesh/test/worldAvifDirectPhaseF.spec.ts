import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseVwp1, parseVwp1Prefix, VWP1_MINOR, VWP1_TEXTURE_ENCODING_AVIF } from '../src/world/vwp1-format';
import { loadVirtualWorldAsset } from '../src/world/virtual-world-loader';
import { openVwp1StreamingWorld } from '../src/streaming/world-streaming';
import { decodeAvifTexture, createFallbackAvifDecodedTexture } from '../src/format/avif-direct';
import { VTC1_ENC_RAW_RGBA8 } from '../src/format/vtc1';
import { createPbrMaterialFromVtc1Bytes } from '../src/logic/VirtualMeshTextureLoader';
import { buildVwp1, verifyVwp1Structure } from '../../../tools/vgm-offline/vwp1-codec.mjs';
import { encodeVgc1 } from '../../../tools/vgm-offline/vgc-codec.mjs';
import { parseAvifContainer } from '../../../tools/vgm-offline/avif-vwp1-meta.mjs';
import { startRangeServer } from '../../../tools/vgm-offline/range-server.mjs';

const fixturesDir = fileURLToPath(new URL('../test/fixtures/', import.meta.url));
const resourcesDir = fileURLToPath(new URL('../../feng3d/examples/resources/virtual-mesh/', import.meta.url));
const avifFile = `${resourcesDir}real/1k/avif/emissive.avif`;
const avifBytes = readFileSync(avifFile);
const baseColorFile = `${resourcesDir}world/pbr_baseColor.vtc1`;

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer
{
    const copy = new Uint8Array(bytes.byteLength);

    copy.set(bytes);

    return copy.buffer;
}

function makeAvifWorld(): { bytes: Buffer; world: ReturnType<typeof buildVwp1> }
{
    const cube = encodeVgc1(readFileSync(`${fixturesDir}cube.vgm`), { pagesPerSlice: 4 }).buffer;
    const baseColor = readFileSync(baseColorFile);
    const world = buildVwp1({
        worldId: 'avif_direct_test',
        pagesPerSlice: 4,
        assets: [{ id: 'cube', bytes: cube }],
        textures: [
            { id: 'pbr_baseColor', bytes: baseColor },
            { id: 'pbr_emissive', bytes: avifBytes, format: 'avif', semantic: 3, colorSpace: 0 },
        ],
        materials: [{ id: 'm', baseColorTexture: 'pbr_baseColor', emissiveTexture: 'pbr_emissive' }],
        instances: [{ name: 'cube', asset: 'cube', material: 'm' }],
    });

    return { bytes: world.buffer, world };
}

function decodeSolid(meta: { width: number; height: number }, rgba = [255, 64, 0, 255])
{
    return async (_bytes: Uint8Array, m: typeof meta) =>
    {
        const data = new Uint8Array(m.width * m.height * 4);

        for (let i = 0; i < data.length; i += 4)
        {
            data[i] = rgba[0];
            data[i + 1] = rgba[1];
            data[i + 2] = rgba[2];
            data[i + 3] = rgba[3];
        }

        return { width: m.width, height: m.height, rgba: data };
    };
}

describe('@feng3d/virtual-mesh #1060 Phase F-B VWP1 AVIF 直存（encoding=4/minor=1）', () =>
{
    it('AVIF 容器元数据解析：ftyp 品牌/ispe 宽高/av1C，非法输入拒绝', () =>
    {
        const info = parseAvifContainer(avifBytes);

        expect(info.width).toBe(1024);
        expect(info.height).toBe(1024);
        expect(info.majorBrand).toBe('avif');
        expect(info.compatibleBrands).toContain('mif1');
        expect(info.av1Profile).toBe(1);
        expect(() => parseAvifContainer(new Uint8Array([1, 2, 3]))).toThrow('AVIF');
        const badBrand = Uint8Array.from(avifBytes);

        badBrand.set(Buffer.from('heic'), 8);
        badBrand.fill(0, 16, Math.min(badBrand.length, 48));
        expect(() => parseAvifContainer(badBrand)).toThrow('AVIF 品牌非法');
    });

    it('buildVwp1/verifyVwp1Structure：AVIF encoding=4/manifest avif 摘要/minor=1，纯 VTC1 世界仍 minor=0 且旧布局不变', () =>
    {
        const { bytes, world } = makeAvifWorld();
        const vr = verifyVwp1Structure(bytes, { decodeEmbedded: false });

        expect(vr.ok).toBe(true);
        expect(bytes.readUInt16LE(4)).toBe(1);
        expect(bytes.readUInt16LE(6)).toBe(1);
        expect(world.stats.version).toBe('1.1');
        const avifEntry = world.manifest.textures.find((t) => t.id === 'pbr_emissive');

        expect(avifEntry).toMatchObject({ encoding: 4, semantic: 3, colorSpace: 0, width: 1024, height: 1024 });
        expect(avifEntry.avif).toMatchObject({ width: 1024, height: 1024, semantic: 3, colorSpace: 0, length: avifBytes.byteLength });
        expect(avifEntry.avif.offset).toBe(avifEntry.offset);
        expect(avifEntry.avif.crc32).toBe(avifEntry.crc32);
        expect(avifEntry.avif.sha256).toBe(avifEntry.sha256);
        // 纯 VTC1 世界（对照）：minor=0、无 avif 摘要
        const cube = encodeVgc1(readFileSync(`${fixturesDir}cube.vgm`), { pagesPerSlice: 4 }).buffer;
        const vtcOnly = buildVwp1({
            worldId: 'vtc_only',
            pagesPerSlice: 4,
            assets: [{ id: 'cube', bytes: cube }],
            textures: [{ id: 'pbr_baseColor', bytes: readFileSync(baseColorFile) }],
            materials: [{ id: 'm', baseColorTexture: 'pbr_baseColor' }],
            instances: [{ name: 'cube', asset: 'cube', material: 'm' }],
        });

        expect(vtcOnly.buffer.readUInt16LE(6)).toBe(VWP1_MINOR);
        expect(vtcOnly.manifest.textures[0].avif).toBeUndefined();
        expect(verifyVwp1Structure(vtcOnly.buffer, { decodeEmbedded: false }).ok).toBe(true);
        // AVIF 与 mipCache 互斥
        expect(() => buildVwp1({
            worldId: 'bad',
            assets: [{ id: 'cube', bytes: cube }],
            textures: [{ id: 'em', bytes: avifBytes, format: 'avif', semantic: 3, colorSpace: 0, mipCache: { offset: 0, length: 40 } }],
            materials: [],
            instances: [],
        })).toThrow('互斥');
    });

    it('parseVwp1/parseVwp1Prefix：暴露 encoding=4 与 avif 摘要；稀疏前缀不读取 blob 仍可校验摘要一致性', () =>
    {
        const { bytes, world } = makeAvifWorld();
        const parsed = parseVwp1(new Uint8Array(bytes));
        const em = parsed.textureMap.get('pbr_emissive')!;

        expect(em.encoding).toBe(VWP1_TEXTURE_ENCODING_AVIF);
        expect(em.avif?.sha256).toBe(em.sha256);
        expect(parsed.manifest.textures.find((t) => t.id === 'pbr_emissive')?.avif?.av1Profile).toBe(1);
        // 稀疏前缀：只含 Header+Manifest+表（不含 blob 区）
        const prefix = new Uint8Array(bytes.subarray(0, Number(bytes.readBigUInt64LE(108))));
        const partial = parseVwp1Prefix(prefix, bytes.byteLength);
        const emPrefix = partial.textureMap.get('pbr_emissive')!;

        expect(emPrefix.encoding).toBe(4);
        expect(emPrefix.avif?.length).toBe(avifBytes.byteLength);
        expect(() => partial.getTextureBytes('pbr_emissive')).toThrow('稀疏解析');
    });

    it('decodeAvifTexture：注入解码 RGBA8 包装为 RAW_RGBA8 合成 decoded；尺寸不一致/失败占位', async () =>
    {
        const meta = { width: 1024, height: 1024, semantic: 3, colorSpace: 0 };
        const decoded = await decodeAvifTexture(new Uint8Array(avifBytes), meta, { decodeAvif: decodeSolid(meta) });

        expect(decoded.encoding).toBe(VTC1_ENC_RAW_RGBA8);
        expect(decoded.width).toBe(1024);
        expect(decoded.height).toBe(1024);
        expect(decoded.semantic).toBe(3);
        expect(decoded.colorSpace).toBe(0);
        expect(decoded.rgba.byteLength).toBe(1024 * 1024 * 4);
        expect(Array.from(decoded.rgba.subarray(0, 4))).toEqual([255, 64, 0, 255]);
        expect(decoded.header.encoding).toBe(VTC1_ENC_RAW_RGBA8);
        const wrongSize = await decodeAvifTexture(new Uint8Array(avifBytes), meta, {
            decodeAvif: async () => ({ width: 1, height: 1, rgba: new Uint8Array(4) }),
        }).catch((err) => err);

        expect(String(wrongSize)).toContain('尺寸');
        const fallback = createFallbackAvifDecodedTexture(meta);

        expect(fallback.width).toBe(1);
        expect(fallback.rgba.byteLength).toBe(4);
        await expect(decodeAvifTexture(new Uint8Array(avifBytes), meta)).rejects.toThrow('createImageBitmap');
    });

    it('loadVirtualWorldAsset：AVIF 世界注入 decodeAvif 解码并统计，失败回退占位不抛错', async () =>
    {
        const { bytes } = makeAvifWorld();
        const loaded = await loadVirtualWorldAsset('test://avif', {
            fetchWorld: async () => ({ arrayBuffer: toArrayBuffer(new Uint8Array(bytes)), fetchMs: 0 }),
            loadAssets: false,
            decodeAvif: decodeSolid({ width: 1024, height: 1024 }),
        });

        expect(loaded.textures.size).toBe(2);
        const em = loaded.textures.get('pbr_emissive')!;

        expect(em.width).toBe(1024);
        expect(em.encoding).toBe(VTC1_ENC_RAW_RGBA8);
        expect(em.semantic).toBe(3);
        expect(Array.from(em.rgba.subarray(0, 4))).toEqual([255, 64, 0, 255]);
        expect(loaded.textureBytes.get('pbr_emissive')?.byteLength).toBe(avifBytes.byteLength);
        expect(loaded.stats.textureAvifDirectCount).toBe(1);
        expect(loaded.stats.textureAvifDirectRequests).toBe(1);
        expect(loaded.stats.textureAvifDirectBytes).toBe(avifBytes.byteLength);
        expect(loaded.stats.textureAvifDirectFailures).toBe(0);
        // 失败：不抛错，回退 1x1 占位并累加 failures
        const failed = await loadVirtualWorldAsset('test://avif-fail', {
            fetchWorld: async () => ({ arrayBuffer: toArrayBuffer(new Uint8Array(bytes)), fetchMs: 0 }),
            loadAssets: false,
            decodeAvif: async () => { throw new Error('decode boom'); },
        });

        expect(failed.stats.textureAvifDirectFailures).toBe(1);
        expect(failed.textures.get('pbr_emissive')?.width).toBe(1);
        expect(failed.textures.get('pbr_emissive')?.rgba.byteLength).toBe(4);
    });

    it('world-streaming：AVIF 贴图按 Range 取回并解码（注入/失败占位/统计），材质路径回退 decoded RGBA8', async () =>
    {
        const { bytes } = makeAvifWorld();
        const dir = mkdtempSync(join(tmpdir(), 'vm-avif-direct-'));
        let server: { close: () => Promise<void> } | null = null;
        let opened: Awaited<ReturnType<typeof openVwp1StreamingWorld>> | null = null;

        try
        {
            writeFileSync(join(dir, 'avif.vwp1'), bytes);
            const started = await startRangeServer({ root: dir, enableRange: true });

            server = started;
            opened = await openVwp1StreamingWorld({
                url: `${started.url}/avif.vwp1`,
                assetIds: ['cube'],
                decodeAvif: decodeSolid({ width: 1024, height: 1024 }),
            });
            if (opened.kind !== 'streaming') throw new Error(`expected streaming, got ${opened.kind}`);
            const sw = opened.world;
            const em = await sw.loadTexture('pbr_emissive');

            expect(em.width).toBe(1024);
            expect(em.encoding).toBe(VTC1_ENC_RAW_RGBA8);
            expect(Array.from(em.rgba.subarray(0, 4))).toEqual([255, 64, 0, 255]);
            const stats = sw.stats();

            expect(stats.textureAvifDirectCount).toBe(1);
            expect(stats.textureAvifDirectRequests).toBe(1);
            expect(stats.textureAvifDirectBytes).toBe(avifBytes.byteLength);
            expect(stats.textureAvifDirectFailures).toBe(0);
            expect(sw.rangePlan().textures.some((t) => t.textureId === 'pbr_emissive' && t.entry.length === avifBytes.byteLength)).toBe(true);
            // 材质创建：AVIF 字节不能按 VTC1 解析 → 自动回退到 decodedTextures RGBA8
            const built = await createPbrMaterialFromVtc1Bytes({
                material: { baseColorTexture: 'pbr_baseColor', emissiveTexture: 'pbr_emissive' },
                textureBytes: sw.textureBytes,
                decodedTextures: sw.textures,
                hasBcFeature: true,
                preferCompressedGpuFormat: true,
                mipMode: 'sync',
            });
            const emissiveChannel = built.stats.channels.find((c) => c.channel === 'emissive');

            expect(emissiveChannel?.source).toBe('decoded');
            expect(built.material.textures.emissive).toBeTruthy();
        }
        finally
        {
            opened?.kind === 'streaming' ? opened.world.dispose() : null;
            await server?.close();
            rmSync(dir, { recursive: true, force: true });
        }
        // 失败路径：回退 1×1 占位 + failures=1，不抛错
        const dir2 = mkdtempSync(join(tmpdir(), 'vm-avif-direct-fail-'));
        let server2: { close: () => Promise<void> } | null = null;
        let opened2: Awaited<ReturnType<typeof openVwp1StreamingWorld>> | null = null;

        try
        {
            writeFileSync(join(dir2, 'avif.vwp1'), bytes);
            const started = await startRangeServer({ root: dir2, enableRange: true });

            server2 = started;
            opened2 = await openVwp1StreamingWorld({
                url: `${started.url}/avif.vwp1`,
                assetIds: ['cube'],
                decodeAvif: async () => { throw new Error('fail'); },
            });
            if (opened2.kind !== 'streaming') throw new Error('expected streaming');
            const em2 = await opened2.world.loadTexture('pbr_emissive');

            expect(em2.width).toBe(1);
            expect(opened2.world.stats().textureAvifDirectFailures).toBe(1);
            expect(opened2.world.stats().textureAvifDirectCount).toBe(0);
        }
        finally
        {
            opened2?.kind === 'streaming' ? opened2.world.dispose() : null;
            await server2?.close();
            rmSync(dir2, { recursive: true, force: true });
        }
    });
});
