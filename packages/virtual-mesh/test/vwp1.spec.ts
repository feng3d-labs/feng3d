import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
    parseVwp1,
    parseVwp1Prefix,
    getVwp1AssetBootstrapRange,
    resolveVwp1SliceRange,
    resolveVwp1SliceRangeFromParsed,
    VWP1_MAGIC,
} from '../src/world/vwp1-format';
import {
    buildWorldAssetUrl,
    parseWorldAssetId,
    createWorldAssetFetcher,
    loadVirtualWorldAsset,
    loadVirtualWorldWithFallback,
} from '../src/world/virtual-world-loader';
import { parseVgc, crc32 } from '../src/format/vgc-format';
import {
    parseVgcCodebooks, decodeVgcSliceRange, decodeAllVgcPages,
} from '../src/format/vgc-decode';
import { decodeVtc1 } from '../src/format/vtc1';
import { encodeVgc1, verifyVgc1Structure } from '../../../tools/vgm-offline/vgc-codec.mjs';
import { decodeVtc1 as decodeVtc1Offline, encodeVtc1 as encodeVtc1Offline } from '../../../tools/vgm-offline/vtc1.mjs';
import { verifyVwp1Structure } from '../../../tools/vgm-offline/vwp1-codec.mjs';

const fixturesDir = fileURLToPath(new URL('../test/fixtures/', import.meta.url));
const resourcesDir = fileURLToPath(new URL('../../feng3d/examples/resources/virtual-mesh/', import.meta.url));
const worldPath = `${resourcesDir}world/world_demo.vwp1`;

function copyBytes(bytes: Uint8Array): Uint8Array
{
    const out = new Uint8Array(bytes.byteLength);

    out.set(bytes);

    return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer
{
    const copy = copyBytes(bytes);

    return copy.buffer;
}

function readWorld(): Buffer
{
    return readFileSync(worldPath);
}

describe('VWP1 多资产世界包（#1060 Phase B）', () =>
{
    it('解析示例世界：manifest/资产/贴图/材质/实例与内嵌 VGC1/VTC1 字节保真', () =>
    {
        const worldBytes = readWorld();
        const world = parseVwp1(new Uint8Array(worldBytes));

        expect(world.header.magic).toBe(VWP1_MAGIC);
        expect(world.header.fileBytes).toBe(worldBytes.length);
        expect(world.manifest.format).toBe('f3d-vwp1-manifest/1');
        expect(world.manifest.worldId).toBe('feng3d_pbr_demo_world');
        expect(world.manifest.pagesPerSlice).toBe(4);
        expect(world.assets.map((a) => a.id)).toEqual(['cube', 'two_components', 'small_16']);
        expect(world.textures.map((t) => t.id)).toEqual(['pbr_baseColor', 'pbr_normal', 'pbr_orm', 'pbr_emissive']);
        expect(world.materials.length).toBe(1);
        expect(world.materials[0].id).toBe('stone_pbr');
        expect(world.materials[0].baseColorTexture).toBe('pbr_baseColor');
        expect(world.materials[0].normalTexture).toBe('pbr_normal');
        expect(world.materials[0].ormTexture).toBe('pbr_orm');
        expect(world.materials[0].emissiveTexture).toBe('pbr_emissive');
        expect(world.materials[0].doubleSided).toBe(false);
        expect(world.instances.map((i) => i.assetId)).toEqual(['small_16', 'cube', 'two_components']);
        expect(world.instances.every((i) => i.materialId === 'stone_pbr')).toBe(true);
        // 实例变换可解析（translation/rotation/scale）
        expect(world.instances[0].translation).toEqual([0, 0, 0]);
        expect(world.instances[0].rotation).toEqual([0, 0, 0, 1]);
        expect(world.instances[0].scale).toEqual([1, 1, 1]);
        // 内嵌资产与独立 VGC1 编码逐字节一致
        for (const [id, file] of [['cube', 'cube.vgm'], ['two_components', 'two_components.vgm'], ['small_16', 'small_16.vgm']] as Array<[string, string]>)
        {
            const vgm = readFileSync(fixturesDir + file);
            const expected = encodeVgc1(vgm, { pagesPerSlice: 4 }).buffer;
            const embedded = world.getAssetBytes(id);

            expect(Buffer.compare(Buffer.from(embedded), expected)).toBe(0);
            expect(parseVgc(toArrayBuffer(embedded)).header.totalPages).toBeGreaterThan(0);
        }
        // 内嵌贴图与独立 VTC1 文件一致，并可解码
        const embeddedTex = world.getTextureBytes('pbr_baseColor');
        const standaloneTex = readFileSync(`${resourcesDir}world/pbr_baseColor.vtc1`);

        expect(Buffer.compare(Buffer.from(embeddedTex), standaloneTex)).toBe(0);
        const decoded = decodeVtc1(embeddedTex);
        const decodedOffline = decodeVtc1Offline(standaloneTex);

        expect(decoded.width).toBe(128);
        expect(decoded.rgba.length).toBe(128 * 128 * 4);
        expect(Buffer.compare(Buffer.from(decoded.rgba), Buffer.from(decodedOffline.rgba))).toBe(0);
        expect(verifyVwp1Structure(readWorld()).ok).toBe(true);
        // 未知 id 报错
        expect(() => world.getAssetBytes('missing')).toThrow(/VWP1 未知资产/);
        expect(() => world.getTextureBytes('missing')).toThrow(/VWP1 未知贴图/);
    });

    it('运行时加载：多资产解码/几何/贴图/材质/实例统计完整，mismatchCount=0', async () =>
    {
        const worldBytes = readWorld();
        const loaded = await loadVirtualWorldAsset('/virtual-mesh/world/world_demo.vwp1', {
            fetchWorld: async () => ({ arrayBuffer: toArrayBuffer(worldBytes), fetchMs: 1.5 }),
        });

        expect(loaded.stats.fetchMs).toBe(1.5);
        expect(loaded.stats.assetCount).toBe(3);
        expect(loaded.stats.loadedAssetCount).toBe(3);
        expect(loaded.stats.textureCount).toBe(4);
        expect(loaded.stats.materialCount).toBe(1);
        expect(loaded.stats.instanceCount).toBe(3);
        expect(loaded.stats.textureRawBytes).toBe(4 * 128 * 128 * 4);
        expect(loaded.stats.textureStoredBytes).toBe(8256 + 16448 + 24640 + 8256);
        expect(loaded.textures.size).toBe(4);
        expect(loaded.assets.size).toBe(3);

        let totalTriangles = 0;

        for (const [id, entry] of loaded.assets)
        {
            expect(entry.id).toBe(id);
            expect(entry.loaded.geometry.stats.mismatchCount).toBe(0);
            expect(entry.loaded.stats.sourceTriangles).toBeGreaterThan(0);
            totalTriangles += entry.loaded.stats.sourceTriangles;
        }
        expect(totalTriangles).toBe(12 + 576 + 3072);
        expect(loaded.stats.sourceTriangles).toBe(totalTriangles);
        expect(loaded.stats.totalPages).toBeGreaterThan(0);
        const mat = loaded.materials.get('stone_pbr');

        expect(mat).toBeTruthy();
        expect(loaded.textures.get(mat!.normalTexture!)).toBeTruthy();
        // 虚拟资产 URL 与 fetchAsset 映射
        expect(buildWorldAssetUrl('/x/world.vwp1', 'cube')).toBe('/x/world.vwp1#cube');
        expect(parseWorldAssetId('/x/world.vwp1#cube')).toBe('cube');
        expect(parseWorldAssetId('/x/world.vwp1')).toBe(null);
        const fetcher = createWorldAssetFetcher(loaded.world);
        const fetched = await fetcher('/x/world.vwp1#cube');

        expect(fetched.arrayBuffer.byteLength).toBe(loaded.world.assetMap.get('cube')!.length);
        await expect(fetcher('/x/world.vwp1')).rejects.toThrow(/VWP1/);
    });

    it('Range 契约：稀疏前缀解析 + 内嵌资产引导 Range + slice 绝对字节段独立解码与整包一致', () =>
    {
        const worldBytes = readWorld();
        const full = parseVwp1(new Uint8Array(worldBytes));
        const prefix = new Uint8Array(worldBytes.subarray(0, full.header.blobRegionOffset));
        const sparse = parseVwp1Prefix(prefix, worldBytes.length);

        expect(sparse.assets.length).toBe(3);
        expect(sparse.textures.length).toBe(4);
        expect(() => sparse.getAssetBytes('small_16')).toThrow(/稀疏解析/);
        expect(() => sparse.getTextureBytes('pbr_baseColor')).toThrow(/稀疏解析/);

        // 取 small_16 内嵌资产：前 256 B → 引导前缀 Range → slice 绝对字节段 → 独立解码
        const entry = full.assetMap.get('small_16')!;
        const header256 = new Uint8Array(worldBytes.subarray(entry.offset, entry.offset + 256));
        const bootRange = getVwp1AssetBootstrapRange(sparse, 'small_16', header256);

        expect(bootRange.worldByteOffset).toBe(entry.offset);
        expect(bootRange.byteLength).toBeGreaterThan(256);
        expect(bootRange.byteLength).toBeLessThan(entry.length);
        const bootBytes = new Uint8Array(worldBytes.subarray(bootRange.worldByteOffset, bootRange.worldByteOffset + bootRange.byteLength));
        const sliceRange = resolveVwp1SliceRange(sparse, 'small_16', 0, bootBytes);

        expect(sliceRange.assetId).toBe('small_16');
        expect(sliceRange.sliceIndex).toBe(0);
        expect(sliceRange.sliceCount).toBe(entry.sliceCount);
        expect(sliceRange.pagesPerSlice).toBe(4);
        expect(sliceRange.worldByteOffset).toBeGreaterThanOrEqual(entry.offset + bootRange.byteLength);
        expect(sliceRange.worldByteOffset + sliceRange.byteLength).toBeLessThanOrEqual(entry.offset + entry.length);
        expect(resolveVwp1SliceRangeFromParsed(full, 'small_16', 0).worldByteOffset).toBe(sliceRange.worldByteOffset);
        expect(() => resolveVwp1SliceRange(sparse, 'small_16', 999, bootBytes)).toThrow(/VWP1/);
        expect(() => resolveVwp1SliceRange(sparse, 'missing', 0, bootBytes)).toThrow(/VWP1/);

        // 用整包资产解析 VGC1 并解码该 slice，与整包 decodeAllVgcPages 逐页 bit-exact
        const assetCopy = copyBytes(full.getAssetBytes('small_16'));
        const assetAbs = assetCopy.buffer as ArrayBuffer;
        const vgc = parseVgc(assetAbs);
        const cbSet = parseVgcCodebooks(vgc);
        const sliceBytes = new Uint8Array(worldBytes.subarray(sliceRange.worldByteOffset, sliceRange.worldByteOffset + sliceRange.byteLength));
        const decodedSlice = decodeVgcSliceRange(vgc, 0, sliceBytes, cbSet);
        const all = decodeAllVgcPages(vgc, assetAbs);

        expect(decodedSlice.length).toBe(vgc.sliceEntries[0].pageCount);
        for (const { pageId, payload } of decodedSlice)
        {
            expect(Buffer.compare(Buffer.from(payload), Buffer.from(all.payloads[pageId]))).toBe(0);
        }
        // 前缀不足时报错
        expect(() => parseVwp1Prefix(prefix.subarray(0, 64), worldBytes.length)).toThrow(/VWP1/);
        expect(() => parseVwp1Prefix(prefix, worldBytes.length + 1)).toThrow(/VWP1/);
    });

    it('静态回退：世界包损坏时显式回退单资产 .vgc，并保留原始原因', async () =>
    {
        const cubeVgm = readFileSync(fixturesDir + 'cube.vgm');
        const cubeVgc = encodeVgc1(cubeVgm, { pagesPerSlice: 4 }).buffer;

        expect(verifyVgc1Structure(cubeVgc).ok).toBe(true);
        const result = await loadVirtualWorldWithFallback('/broken/world.vwp1', {
            fetchWorld: async () => ({ arrayBuffer: toArrayBuffer(readWorld().subarray(0, 300)), fetchMs: 0.5 }),
            fallbackAssetUrl: '/fallback/cube.vgc',
            fetchAsset: async () => ({ arrayBuffer: toArrayBuffer(cubeVgc), fetchMs: 0.25 }),
        });

        expect(result.kind).toBe('single-asset-fallback');
        if (result.kind === 'single-asset-fallback')
        {
            expect(result.reason).toMatch(/VWP1/);
            expect(result.assetUrl).toBe('/fallback/cube.vgc');
            expect(result.loaded.stats.sourceTriangles).toBe(12);
            expect(result.loaded.geometry.stats.mismatchCount).toBe(0);
        }
        await expect(loadVirtualWorldWithFallback('/broken/world.vwp1', {
            fetchWorld: async () => ({ arrayBuffer: toArrayBuffer(readWorld().subarray(0, 300)), fetchMs: 0.5 }),
        })).rejects.toThrow(/VWP1/);
        // 回退也失败时抛组合错误
        await expect(loadVirtualWorldWithFallback('/broken/world.vwp1', {
            fetchWorld: async () => ({ arrayBuffer: toArrayBuffer(readWorld().subarray(0, 300)), fetchMs: 0.5 }),
            fallbackAssetUrl: '/fallback/bad.vgc',
            fetchAsset: async () => ({ arrayBuffer: toArrayBuffer(new Uint8Array(300)), fetchMs: 0 }),
        })).rejects.toThrow(/世界包加载失败.*回退.*也失败/);
    });

    it('损坏/截断/非法输入均抛 VWP1 错误（头/表/manifest/内嵌块）', () =>
    {
        const base = readWorld();
        const parsed = parseVwp1(new Uint8Array(base));

        for (const len of [0, 1, 64, 255, 256, 300, 2000, base.length - 1])
        {
            expect(() => parseVwp1(new Uint8Array(base.subarray(0, len))), `truncate ${len}`).toThrow(/VWP1/);
        }
        {
            const b = Buffer.from(base);

            b.writeUInt32LE(0x12345678, 0);
            expect(() => parseVwp1(new Uint8Array(b))).toThrow(/magic/);
        }
        const fixHeader = (b: Buffer): void =>
        {
            b.writeUInt32LE(crc32(b, 0, 248), 248);
        };

        {
            const b = Buffer.from(base);

            b.writeUInt16LE(2, 4);
            fixHeader(b);
            expect(() => parseVwp1(new Uint8Array(b))).toThrow(/主版本/);
        }
        {
            const b = Buffer.from(base);

            b.writeUInt16LE(1, 6);
            fixHeader(b);
            expect(() => parseVwp1(new Uint8Array(b))).toThrow(/次版本/);
        }
        {
            const b = Buffer.from(base);

            b.writeUInt32LE(1, 8);
            fixHeader(b);
            expect(() => parseVwp1(new Uint8Array(b))).toThrow(/flags/);
        }
        {
            const b = Buffer.from(base);

            b.writeUInt32LE(999999, 148);
            fixHeader(b);
            expect(() => parseVwp1(new Uint8Array(b))).toThrow(/文件字节数/);
        }
        // 段 CRC 损坏（各段任一字节）
        for (const offset of [
            parsed.header.manifestOffset + 4,
            parsed.header.assetTableOffset + 4,
            parsed.header.textureTableOffset + 4,
            parsed.header.materialTableOffset + 4,
            parsed.header.instanceTableOffset + 4,
        ])
        {
            const b = Buffer.from(base);

            b[offset] ^= 0x40;
            expect(() => parseVwp1(new Uint8Array(b))).toThrow(/CRC/);
        }
        // 内嵌资产 / 贴图载荷损坏（段/表 CRC 不动 → 内嵌 CRC 拒绝）
        {
            const b = Buffer.from(base);
            const a = parsed.assetMap.get('cube')!;

            b[a.offset + 100] ^= 0xff;
            expect(() => parseVwp1(new Uint8Array(b))).toThrow(/CRC/);
        }
        {
            const b = Buffer.from(base);
            const t = parsed.textureMap.get('pbr_orm')!;

            b[t.offset + 80] ^= 0xff;
            expect(() => parseVwp1(new Uint8Array(b))).toThrow(/CRC/);
        }
        // 非法输入（构造最小世界参数的 offline build）
        expect(() => encodeVtc1Offline(new Uint8Array(4), 1, 1, { encoding: 9 })).toThrow(/encoding/);
        // header CRC 修复后偏移未对齐拒绝
        {
            const b = Buffer.from(base);

            b.writeBigUInt64LE(BigInt(parsed.header.assetTableOffset + 1), 44);
            fixHeader(b);
            expect(() => parseVwp1(new Uint8Array(b))).toThrow(/对齐|重叠|CRC/);
        }
        // 头部计数与 manifest 不一致
        {
            const b = Buffer.from(base);

            b.writeUInt32LE(parsed.header.assetCount + 1, 12);
            fixHeader(b);
            expect(() => parseVwp1(new Uint8Array(b))).toThrow(/VWP1/);
        }
    });
});
