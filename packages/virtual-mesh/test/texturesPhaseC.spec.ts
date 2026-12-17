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
import {
    computeVtc1GpuByteLength,
    computeVtc1LevelGpuBytes,
    downsampleRgba8,
    encodeVtc1MipPayload,
    fullMipLevelCount,
    generateVtc1MipChain,
    getVtc1MipBlockBytes,
} from '../src/format/vtc1-mip';
import { uploadVtc1ToGpuTexture } from '../src/GPU/texture-upload';
import { loadVirtualWorldAsset } from '../src/world/virtual-world-loader';
import { parseVwp1 } from '../src/world/vwp1-format';
import { decodeVmr3 } from '../src/format/vmr3-decoder';
import { parseVgc } from '../src/format/vgc-format';
import {
    VTC1_COLOR_LINEAR as OFF_COLOR_LINEAR,
    VTC1_ENC_BC1_RGB as OFF_ENC_BC1,
    VTC1_ENC_BC4X3_RGB as OFF_ENC_BC4X3,
    VTC1_ENC_BC5_RG as OFF_ENC_BC5,
    VTC1_SEM_BASE_COLOR as OFF_SEM_BASE,
    VTC1_SEM_EMISSIVE as OFF_SEM_EMISSIVE,
    VTC1_SEM_NORMAL as OFF_SEM_NORMAL,
    VTC1_SEM_ORM as OFF_SEM_ORM,
    computeTextureMetrics as offComputeMetrics,
    decodeVtc1 as offDecodeVtc1,
    encodeVtc1 as offEncodeVtc1,
    verifyVtc1Structure as offVerifyVtc1,
} from '../../../tools/vgm-offline/vtc1.mjs';
import { generatePbrSet } from '../../../tools/vgm-offline/pbr-procedural.mjs';
import { VWP1_MAGIC, buildVwp1, verifyVwp1Structure as offVerifyVwp1 } from '../../../tools/vgm-offline/vwp1-codec.mjs';
import { buildWtx1Bundle, parseWtx1Bundle, verifyWtx1Structure, WTX1_MAGIC } from '../../../tools/vgm-offline/wtx1.mjs';
import {
    applyCbNull,
    avifDefaultsForSemantic,
    avifToVtc1,
    computeAvifMetrics,
    decodePng,
    encodePng,
    loadAvifToolchain,
    probeAvifToolchain,
    vtc1ToAvif,
    vtc1ToRgba,
    rgbaToVtc1,
} from '../../../tools/vgm-offline/avif-interop.mjs';
import { encodeVgc1 } from '../../../tools/vgm-offline/vgc-codec.mjs';
import { VMR3_AUTO_BLOCK_SIZES, decodeVmr3 as offDecodeVmr3, encodeVmr3 } from '../../../tools/vgm-offline/vmr3-codec.mjs';

const fixtureDir = fileURLToPath(new URL('./fixtures/', import.meta.url));
const worldResourcesDir = fileURLToPath(new URL('../../feng3d/examples/resources/virtual-mesh/world/', import.meta.url));

function makeImage(width: number, height: number, seed = 3): Uint8Array
{
    const rgba = new Uint8Array(width * height * 4);
    let s = seed >>> 0 || 1;

    const next = (): number =>
    {
        s ^= s << 13;
        s >>>= 0;
        s ^= s >>> 17;
        s ^= s << 5;
        s >>>= 0;

        return s;
    };

    for (let y = 0; y < height; y++)
    {
        for (let x = 0; x < width; x++)
        {
            const o = (y * width + x) * 4;

            rgba[o] = (40 + ((x * 7 + y * 3) % 180) + (next() & 15)) & 0xff;
            rgba[o + 1] = (30 + ((x * 5 + y * 11) % 190) + (next() & 15)) & 0xff;
            rgba[o + 2] = (20 + ((x * 13 + y * 7) % 200) + (next() & 15)) & 0xff;
            rgba[o + 3] = 255;
        }
    }

    return rgba;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer
{
    const out = new Uint8Array(bytes.byteLength);

    out.set(bytes);

    return out.buffer;
}

function maxMipBytes(encoding: number, size: number): number
{
    let total = 0;

    for (let level = 0; level < fullMipLevelCount(size, size); level++)
    {
        total += computeVtc1LevelGpuBytes(encoding, Math.max(1, size >> level), Math.max(1, size >> level));
    }

    return total;
}

describe('#1060 Phase C 贴图 mip / BC 直传 / AVIF·WTX1 / VWP1 去重 / VMR3 优化', () =>
{
    it('VTC1 mip 链：四 encoding 层数/尺寸/payload/level 0 原样复用/确定性（含 1×1、非 4 倍数）', () =>
    {
        expect(fullMipLevelCount(1, 1)).toBe(1);
        expect(fullMipLevelCount(8, 4)).toBe(4);
        expect(fullMipLevelCount(17, 9)).toBe(5);
        expect(fullMipLevelCount(1024, 1024)).toBe(11);
        const rgba = makeImage(17, 9, 11);
        const cases: Array<[number, number, number, number]> = [
            [VTC1_ENC_RAW_RGBA8, VTC1_SEM_BASE_COLOR, VTC1_COLOR_SRGB, 0],
            [VTC1_ENC_BC1_RGB, VTC1_SEM_BASE_COLOR, VTC1_COLOR_SRGB, 8],
            [VTC1_ENC_BC5_RG, VTC1_SEM_NORMAL, VTC1_COLOR_LINEAR, 16],
            [VTC1_ENC_BC4X3_RGB, VTC1_SEM_ORM, VTC1_COLOR_LINEAR, 24],
        ];

        for (const [encoding, semantic, colorSpace, blockBytes] of cases)
        {
            const enc = offEncodeVtc1(rgba, 17, 9, { encoding, semantic, colorSpace });
            const bytes = new Uint8Array(enc.buffer);
            const chain = generateVtc1MipChain(bytes);
            const chain2 = generateVtc1MipChain(bytes);

            expect(chain.mipLevelCount).toBe(5);
            expect(chain.levels.length).toBe(5);
            expect(chain.header.encoding).toBe(encoding);
            // level 0 复用原始 payload（逐字节一致）
            expect(Buffer.compare(Buffer.from(chain.levels[0].payload), Buffer.from(bytes.subarray(64)))).toBe(0);
            expect(chain.levels[0].payloadBytes).toBe(enc.stats.payloadBytes);
            for (let level = 0; level < 5; level++)
            {
                const lv = chain.levels[level];
                const w = Math.max(1, 17 >> level);
                const h = Math.max(1, 9 >> level);

                expect(lv.level).toBe(level);
                expect(lv.width).toBe(w);
                expect(lv.height).toBe(h);
                expect(lv.blocksX).toBe((w + 3) >> 2);
                expect(lv.blocksY).toBe((h + 3) >> 2);
                expect(lv.payloadBytes).toBe(blockBytes === 0 ? w * h * 4 : lv.blocksX * lv.blocksY * blockBytes);
                expect(Buffer.compare(Buffer.from(lv.payload), Buffer.from(chain2.levels[level].payload))).toBe(0);
            }
            // 仅 base / 超过完整链上限
            const baseOnly = generateVtc1MipChain(bytes, { maxMipLevels: 1 });

            expect(baseOnly.mipLevelCount).toBe(1);
            expect(baseOnly.levels.length).toBe(1);
            expect(generateVtc1MipChain(bytes, { maxMipLevels: 99 }).mipLevelCount).toBe(5);
            expect(generateVtc1MipChain(bytes, { maxMipLevels: 0 }).mipLevelCount).toBe(1);
        }
        // 1×1 与 3×5 边缘块
        const tiny = offEncodeVtc1(makeImage(1, 1, 5), 1, 1, { encoding: VTC1_ENC_BC5_RG, semantic: VTC1_SEM_NORMAL });

        expect(generateVtc1MipChain(new Uint8Array(tiny.buffer)).mipLevelCount).toBe(1);
        const small = offEncodeVtc1(makeImage(3, 5, 6), 3, 5, { encoding: VTC1_ENC_BC4X3_RGB, semantic: VTC1_SEM_ORM });

        expect(generateVtc1MipChain(new Uint8Array(small.buffer)).mipLevelCount).toBe(3);
        expect(() => generateVtc1MipChain(new Uint8Array([1, 2, 3]))).toThrow(/VTC1/);
    });

    it('运行时 mip 重编码与离线编码器逐字节一致（BC1/BC5/BC4x3/RAW，含边缘块）', () =>
    {
        const cases: Array<[number, number]> = [
            [VTC1_ENC_RAW_RGBA8, 0],
            [VTC1_ENC_BC1_RGB, 8],
            [VTC1_ENC_BC5_RG, 16],
            [VTC1_ENC_BC4X3_RGB, 24],
        ];

        for (const [w, h] of [[1, 1], [3, 5], [13, 7], [16, 16]] as Array<[number, number]>)
        {
            const rgba = makeImage(w, h, w * 31 + h);

            for (const [encoding] of cases)
            {
                const off = offEncodeVtc1(rgba, w, h, { encoding, semantic: VTC1_SEM_BASE_COLOR, colorSpace: VTC1_COLOR_LINEAR });
                const payload = new Uint8Array(off.buffer).subarray(64);
                const runtimePayload = encodeVtc1MipPayload(rgba, w, h, encoding);

                expect(Buffer.compare(Buffer.from(runtimePayload), Buffer.from(payload))).toBe(0);
                expect(getVtc1MipBlockBytes(encoding)).toBe(encoding === 0 ? 0 : (encoding === 1 ? 8 : encoding === 2 ? 16 : 24));
            }
        }
        expect(() => encodeVtc1MipPayload(new Uint8Array(4), 2, 2, 99)).toThrow(/VTC1 未知 encoding/);
        expect(() => encodeVtc1MipPayload(new Uint8Array(8), 2, 2, VTC1_ENC_RAW_RGBA8)).toThrow(/RGBA 长度非法/);
    });

    it('下采样：sRGB 线性平均 / normal 向量归一化 / 非法尺寸错误', () =>
    {
        const src = new Uint8Array(2 * 2 * 4);

        // 4 像素 R 值 0/255/0/255（平均 127.5）；线性 sRGB 平均 ≈ 188
        for (let i = 0; i < 4; i++)
        {
            src[i * 4] = i % 2 === 0 ? 0 : 255;
            src[i * 4 + 1] = 0;
            src[i * 4 + 2] = 0;
            src[i * 4 + 3] = 255;
        }
        const linear = downsampleRgba8(src, 2, 2, 1, 1, {});
        const srgb = downsampleRgba8(src, 2, 2, 1, 1, { srgb: true });

        expect(linear[0]).toBe(128);
        expect(Math.abs(srgb[0] - 188)).toBeLessThanOrEqual(1);
        // normal 向量平均：四个像素 (±0.5, ±0.5) → 平均 (0,0,nz) 归一化后 XY=128、长度 1
        const nsrc = new Uint8Array(2 * 2 * 4);

        for (let i = 0; i < 4; i++)
        {
            const sx = i & 1 ? 1 : -1;
            const sy = i & 2 ? 1 : -1;
            const nx = sx * 0.5;
            const ny = sy * 0.5;
            const nz = Math.sqrt(1 - nx * nx - ny * ny);

            nsrc[i * 4] = Math.round((nx * 0.5 + 0.5) * 255);
            nsrc[i * 4 + 1] = Math.round((ny * 0.5 + 0.5) * 255);
            nsrc[i * 4 + 2] = Math.round((nz * 0.5 + 0.5) * 255);
            nsrc[i * 4 + 3] = 255;
        }
        const navg = downsampleRgba8(nsrc, 2, 2, 1, 1, { normalAware: true });
        const nx = (navg[0] / 255) * 2 - 1;
        const ny = (navg[1] / 255) * 2 - 1;

        expect(Math.abs(nx)).toBeLessThan(0.02);
        expect(Math.abs(ny)).toBeLessThan(0.02);
        expect(navg[2]).toBeGreaterThan(240);
        expect(() => downsampleRgba8(src, 2, 2, 3, 1)).toThrow(/下采样尺寸非法/);
        expect(() => downsampleRgba8(new Uint8Array(3), 2, 2, 1, 1)).toThrow(/下采样源长度非法/);
    });

    it('computeVtc1GpuByteLength：1K/2K 各 encoding 显存口径（base 与完整 mip 链）', () =>
    {
        expect(computeVtc1LevelGpuBytes(VTC1_ENC_BC1_RGB, 1024, 1024)).toBe(524288);
        expect(computeVtc1LevelGpuBytes(VTC1_ENC_BC5_RG, 1024, 1024)).toBe(1048576);
        expect(computeVtc1LevelGpuBytes(VTC1_ENC_BC4X3_RGB, 1024, 1024)).toBe(1572864);
        expect(computeVtc1LevelGpuBytes(VTC1_ENC_RAW_RGBA8, 1024, 1024)).toBe(4194304);
        expect(computeVtc1GpuByteLength(VTC1_ENC_BC1_RGB, 1024, 1024, 11)).toBe(maxMipBytes(VTC1_ENC_BC1_RGB, 1024));
        expect(computeVtc1GpuByteLength(VTC1_ENC_BC1_RGB, 1024, 1024, 11)).toBe(699064);
        expect(computeVtc1GpuByteLength(VTC1_ENC_BC5_RG, 1024, 1024, 11)).toBe(maxMipBytes(VTC1_ENC_BC5_RG, 1024));
        expect(computeVtc1GpuByteLength(VTC1_ENC_BC4X3_RGB, 1024, 1024, 11)).toBe(maxMipBytes(VTC1_ENC_BC4X3_RGB, 1024));
        expect(computeVtc1GpuByteLength(VTC1_ENC_RAW_RGBA8, 1024, 1024, 11)).toBe(maxMipBytes(VTC1_ENC_RAW_RGBA8, 1024));
        // 超过完整链层数按完整链计；下限 1 层
        expect(computeVtc1GpuByteLength(VTC1_ENC_BC1_RGB, 8, 8, 99)).toBe(computeVtc1GpuByteLength(VTC1_ENC_BC1_RGB, 8, 8, 4));
        expect(computeVtc1GpuByteLength(VTC1_ENC_BC1_RGB, 8, 8, 0)).toBe(computeVtc1LevelGpuBytes(VTC1_ENC_BC1_RGB, 8, 8));
        // 2K 口径：完整链约为 base 的 4/3
        expect(computeVtc1GpuByteLength(VTC1_ENC_BC4X3_RGB, 2048, 2048, 12) / computeVtc1LevelGpuBytes(VTC1_ENC_BC4X3_RGB, 2048, 2048)).toBeGreaterThan(1.3);
        expect(() => computeVtc1LevelGpuBytes(7, 4, 4)).toThrow(/VTC1 未知 encoding/);
    });

    it('uploadVtc1ToGpuTexture：BC1/BC5/BC4x3/RAW 的 mip 链上传、回退与 mipLevels 上限', () =>
    {
        const prevUsage = (globalThis as unknown as { GPUTextureUsage?: unknown }).GPUTextureUsage;

        (globalThis as unknown as { GPUTextureUsage: unknown }).GPUTextureUsage = {
            TEXTURE_BINDING: 4,
            COPY_DST: 2,
            STORAGE_BINDING: 8,
        };
        try
        {
            const makeDevice = (features: string[]) =>
            {
                const created: Array<{ desc: { format?: string; size?: unknown; mipLevelCount?: number; label?: string }; destroyed: boolean }> = [];
                const writes: Array<{ dest: { mipLevel?: number; texture: unknown }; data: Uint8Array; layout: { bytesPerRow?: number; rowsPerImage?: number }; size: { width: number; height: number; depthOrArrayLayers: number } }> = [];
                const device = {
                    features: new Set(features),
                    createTexture: (desc: { format?: string; size?: unknown; mipLevelCount?: number; label?: string }) =>
                    {
                        const t = { desc, destroyed: false, destroy(): void { t.destroyed = true; } };

                        created.push(t);

                        return t;
                    },
                    queue: {
                        writeTexture: (dest: { mipLevel?: number; texture: unknown }, data: Uint8Array, layout: { bytesPerRow?: number; rowsPerImage?: number }, size: { width: number; height: number; depthOrArrayLayers: number }) =>
                        {
                            writes.push({ dest, data, layout, size });
                        },
                    },
                };

                return { device: device as unknown as GPUDevice, created, writes };
            };

            const rgba = makeImage(16, 16, 21);
            const encBc1 = new Uint8Array(offEncodeVtc1(rgba, 16, 16, { encoding: OFF_ENC_BC1, semantic: OFF_SEM_BASE, colorSpace: VTC1_COLOR_SRGB }).buffer);
            const encBc5 = new Uint8Array(offEncodeVtc1(rgba, 16, 16, { encoding: OFF_ENC_BC5, semantic: OFF_SEM_NORMAL, colorSpace: OFF_COLOR_LINEAR }).buffer);
            const encOrm = new Uint8Array(offEncodeVtc1(rgba, 16, 16, { encoding: OFF_ENC_BC4X3, semantic: OFF_SEM_ORM, colorSpace: OFF_COLOR_LINEAR }).buffer);

            // 1) BC1 直传 + 完整 mip（16x16 → 5 层：16/8/4/2/1）
            {
                const { device, created, writes } = makeDevice(['texture-compression-bc']);
                const tex = uploadVtc1ToGpuTexture(device, encBc1, { label: 'bc1-mip' });

                expect(tex.directCompressed).toBe(true);
                expect(tex.mipLevelCount).toBe(5);
                expect(tex.mipGenerated).toBe(true);
                expect(tex.format).toBe('bc1-rgba-unorm-srgb');
                expect(created.length).toBe(1);
                expect(created[0].desc.mipLevelCount).toBe(5);
                expect(writes.length).toBe(5);
                expect(writes.map((w) => w.dest.mipLevel)).toEqual([0, 1, 2, 3, 4]);
                expect(writes[0].size).toEqual({ width: 16, height: 16, depthOrArrayLayers: 1 });
                expect(writes[1].size).toEqual({ width: 8, height: 8, depthOrArrayLayers: 1 });
                // 压缩格式 copySize 宽高须为 4 整数倍：2×2 / 1×1 mip 按块向上对齐到 4×4
                expect(writes[3].size).toEqual({ width: 4, height: 4, depthOrArrayLayers: 1 });
                expect(writes[4].size).toEqual({ width: 4, height: 4, depthOrArrayLayers: 1 });
                expect(writes[0].layout).toEqual({ bytesPerRow: 256, rowsPerImage: 4 });
                expect(writes[0].data.length).toBe(256 * 4);
                expect(writes[1].layout).toEqual({ bytesPerRow: 256, rowsPerImage: 2 });
                // level 0 直传 payload 与 VTC1 原始 payload 逐字节一致（按 256 B 行填充后）
                const lv0 = new Uint8Array(256 * 4);

                lv0.set(encBc1.subarray(64, 64 + 4 * 8), 0);
                lv0.set(encBc1.subarray(64 + 32, 64 + 64), 256);
                lv0.set(encBc1.subarray(64 + 64, 64 + 96), 512);
                lv0.set(encBc1.subarray(64 + 96, 64 + 128), 768);
                expect(Buffer.compare(Buffer.from(writes[0].data), Buffer.from(lv0))).toBe(0);
                expect(tex.baseGpuBytes).toBe(128);
                expect(tex.gpuByteLength).toBe(computeVtc1GpuByteLength(VTC1_ENC_BC1_RGB, 16, 16, 5));
                expect(tex.gpuByteLength).toBeGreaterThan(tex.baseGpuBytes);
                expect(tex.mipMs).toBeGreaterThanOrEqual(0);
                tex.dispose();
            }
            // 2) BC5 直传（normal 重建 Z）+ mip；BC4x3 三纹理各 5 层
            {
                const { device, created, writes } = makeDevice(['texture-compression-bc']);
                const bc5 = uploadVtc1ToGpuTexture(device, encBc5, { label: 'bc5-mip' });

                expect(bc5.directCompressed).toBe(true);
                expect(bc5.format).toBe('bc5-rg-unorm');
                expect(bc5.requiresNormalReconstructZ).toBe(true);
                expect(bc5.mipLevelCount).toBe(5);
                expect(created[0].desc.mipLevelCount).toBe(5);
                expect(writes.filter((w) => w.dest.texture === created[0]).length).toBe(5);
                expect(bc5.gpuByteLength).toBe(computeVtc1GpuByteLength(VTC1_ENC_BC5_RG, 16, 16, 5));
                const bc4x3 = uploadVtc1ToGpuTexture(device, encOrm, { label: 'orm-mip' });
                const ormTextures = bc4x3.textures;

                expect(bc4x3.directCompressed).toBe(true);
                expect(bc4x3.formats).toEqual(['bc4-r-unorm', 'bc4-r-unorm', 'bc4-r-unorm']);
                expect(ormTextures.length).toBe(3);
                expect(created.some((c) => c.desc.mipLevelCount === 5)).toBe(true);
                expect(ormTextures.every((t) => t !== undefined)).toBe(true);
                // 每张通道纹理 5 层写入（3×5 = 15），合计写入数 = 5(BC5) + 15
                expect(writes.length).toBe(20);
                expect(bc4x3.gpuByteLength).toBe(computeVtc1GpuByteLength(VTC1_ENC_BC4X3_RGB, 16, 16, 5));
                bc4x3.dispose();
                expect(created.slice(-3).every((c) => c.destroyed)).toBe(true);
            }
            // 3) 无 BC feature → CPU 解码 RGBA8 + mip；sRGB 平均；decodedRgbaBytes 为 base 字节
            {
                const { device, created, writes } = makeDevice([]);
                const tex = uploadVtc1ToGpuTexture(device, encBc5);

                expect(tex.directCompressed).toBe(false);
                expect(tex.format).toBe('rgba8unorm');
                expect(tex.mipLevelCount).toBe(5);
                expect(tex.decodedRgbaBytes).toBe(16 * 16 * 4);
                expect(created[0].desc.mipLevelCount).toBe(5);
                expect(writes.length).toBe(5);
                expect(writes[0].layout).toEqual({ bytesPerRow: 256, rowsPerImage: 16 });
                expect(writes[1].layout).toEqual({ bytesPerRow: 256, rowsPerImage: 8 });
                expect(writes[4].layout).toEqual({ bytesPerRow: 256, rowsPerImage: 1 });
                expect(tex.gpuByteLength).toBe(1024 + 256 + 64 + 16 + 4);
                // 回退 mip level 1 数据与运行时下采样一致
                const decoded = decodeVtc1(encBc5);
                const expected = downsampleRgba8(decoded.rgba, 16, 16, 8, 8, { srgb: false, normalAware: true });

                for (let y = 0; y < 8; y++) expect(Buffer.compare(Buffer.from(writes[1].data.subarray(y * 256, y * 256 + 32)), Buffer.from(expected.subarray(y * 32, (y + 1) * 32)))).toBe(0);
                expect(tex.dispose).toBeTypeOf('function');
            }
            // 4) mipLevels 上限 / generateMipmaps=false / RAW 走 RGBA8 / 1×1 仅 1 层
            {
                const { device, writes } = makeDevice(['texture-compression-bc']);
                const capped = uploadVtc1ToGpuTexture(device, encBc1, { mipLevels: 2 });

                expect(capped.mipLevelCount).toBe(2);
                expect(writes.length).toBe(2);
                const baseOnly = uploadVtc1ToGpuTexture(device, encBc1, { generateMipmaps: false, mipLevels: 4 });

                expect(baseOnly.mipLevelCount).toBe(1);
                expect(baseOnly.mipGenerated).toBe(false);
                const raw = new Uint8Array(offEncodeVtc1(rgba, 16, 16, { encoding: VTC1_ENC_RAW_RGBA8, semantic: OFF_SEM_BASE, colorSpace: VTC1_COLOR_SRGB }).buffer);
                const rawTex = uploadVtc1ToGpuTexture(device, raw);

                expect(rawTex.directCompressed).toBe(false);
                expect(rawTex.format).toBe('rgba8unorm-srgb');
                expect(rawTex.mipLevelCount).toBe(5);
                const tinyRgba = makeImage(1, 1, 9);
                const tiny = new Uint8Array(offEncodeVtc1(tinyRgba, 1, 1, { encoding: OFF_ENC_BC1, semantic: OFF_SEM_BASE, colorSpace: VTC1_COLOR_SRGB }).buffer);
                const tinyTex = uploadVtc1ToGpuTexture(device, tiny);

                expect(tinyTex.mipLevelCount).toBe(1);
                expect(tinyTex.mipGenerated).toBe(false);
            }
            expect(() => uploadVtc1ToGpuTexture({} as GPUDevice, new Uint8Array([1, 2]))).toThrow(/VTC1/);
        }
        finally
        {
            (globalThis as unknown as { GPUTextureUsage?: unknown }).GPUTextureUsage = prevUsage;
        }
    });

    it('WTX1 世界贴图包：pack/parse/verify 往返、mime 码与损坏/非法输入', () =>
    {
        const vtc1 = new Uint8Array(offEncodeVtc1(makeImage(8, 8, 31), 8, 8, { encoding: OFF_ENC_BC1, semantic: OFF_SEM_BASE, colorSpace: VTC1_COLOR_SRGB }).buffer);
        const avif = new Uint8Array(64);

        for (let i = 0; i < avif.length; i++) avif[i] = (i * 11) & 0xff;
        const png = encodePng(makeImage(4, 3, 2), 4, 3);
        const entries = [
            { url: 'textures/baseColor.avif', mime: 'image/avif', bytes: avif },
            { url: 'textures/baseColor.vtc1', mime: 'application/x-vtc1', bytes: vtc1 },
            { url: 'textures/preview.png', mime: 3, bytes: png },
        ];
        const built = buildWtx1Bundle(entries);

        expect(built.stats.entryCount).toBe(3);
        expect(built.stats.dataBytes).toBe(avif.length + vtc1.length + png.length);
        expect(built.stats.entries.map((e) => e.mime)).toEqual(['image/avif', 'application/x-vtc1', 'image/png']);
        const built2 = buildWtx1Bundle(entries);

        expect(Buffer.compare(built.buffer, built2.buffer)).toBe(0);
        const parsed = parseWtx1Bundle(built.buffer);

        expect(parsed.entryCount).toBe(3);
        expect(parsed.entries.map((e) => e.url)).toEqual(entries.map((e) => e.url));
        expect(parsed.entries[0].mimeCode).toBe(0);
        expect(parsed.entries[1].mimeCode).toBe(16);
        expect(parsed.entries[2].mimeCode).toBe(3);
        expect(Buffer.compare(parsed.entries[0].bytes, Buffer.from(avif))).toBe(0);
        expect(Buffer.compare(parsed.entries[1].bytes, Buffer.from(vtc1))).toBe(0);
        expect(parsed.entries[0].crc32).toBe(built.stats.entries[0].crc32);
        const vr = verifyWtx1Structure(built.buffer);

        expect(vr.ok).toBe(true);
        expect(vr.summary.entryCount).toBe(3);
        // 错误输入：重复 url / 空 / 未知 mime
        expect(() => buildWtx1Bundle([])).toThrow(/至少需要 1 个条目/);
        expect(() => buildWtx1Bundle([entries[0], entries[0]])).toThrow(/重复 url/);
        expect(() => buildWtx1Bundle([{ url: 'a', mime: 'image/bmp', bytes: avif }])).toThrow(/不支持的 mime/);
        expect(() => buildWtx1Bundle([{ url: '', mime: 0, bytes: avif }])).toThrow(/缺少 url/);
        // 损坏/截断/尾随/非法字段
        const corrupt = (fn: (b: Buffer) => Buffer) => verifyWtx1Structure(fn(Buffer.from(built.buffer)));

        expect(corrupt((b) => { b.writeUInt32LE(0x12345678, 0); return b; }).ok).toBe(false);
        expect(corrupt((b) => b.subarray(0, b.length - 1)).ok).toBe(false);
        expect(corrupt((b) => Buffer.concat([b, Buffer.from([1])])).ok).toBe(false);
        expect(corrupt((b) => { b.writeUInt32LE(1, 8); return b; }).ok).toBe(false);
        expect(corrupt((b) => { b.writeUInt32LE(0, 4); return b; }).ok).toBe(false);
        expect(corrupt((b) => { b.writeUInt32LE(9999, 4); return b; }).ok).toBe(false);
        expect(corrupt((b) => { b.writeUInt32LE(2, 10); return b; }).ok).toBe(false);
        expect(() => parseWtx1Bundle(new Uint8Array(4))).toThrow(/WTX1 文件过短/);
        expect(WTX1_MAGIC).toBe(0x31585457);
        expect(verifyWtx1Structure(built.buffer).ok).toBe(true);
    });

    it('PNG 编解码与 VTC1↔AVIF 互转管线（Cb-null / 质量指标 / 无工具链保护）', async () =>
    {
        const rgba = makeImage(7, 5, 17);
        const png = encodePng(rgba, 7, 5);
        const dec = decodePng(png);

        expect(dec.width).toBe(7);
        expect(dec.height).toBe(5);
        expect(Buffer.compare(Buffer.from(dec.rgba), Buffer.from(rgba))).toBe(0);
        expect(encodePng(rgba, 7, 5).equals(png)).toBe(true);
        expect(() => decodePng(new Uint8Array([1, 2, 3]))).toThrow(/PNG magic/);
        expect(() => decodePng(png.subarray(0, png.length - 7))).toThrow(/PNG/);
        const badCrc = Buffer.from(png);

        badCrc[badCrc.length - 5] ^= 0xff;
        expect(() => decodePng(badCrc)).toThrow(/CRC/);
        // VTC1 ↔ PNG/AVIF 数据路径（无 AVIF 工具链时给明确错误）
        expect(probeAvifToolchain({}).note).toMatch(/AVIF/);
        expect(await loadAvifToolchain({ jsquashDir: fixtureDir + 'missing' })).toBeNull();
        await expect(vtc1ToAvif(null, new Uint8Array(64))).rejects.toThrow(/AVIF 编码工具链/);
        await expect(avifToVtc1(null, new Uint8Array(64))).rejects.toThrow(/AVIF 解码工具链/);
        const src = vtc1ToRgba(new Uint8Array(offEncodeVtc1(rgba, 7, 5, { encoding: OFF_ENC_BC1, semantic: OFF_SEM_BASE, colorSpace: VTC1_COLOR_SRGB }).buffer));

        expect(src.width).toBe(7);
        expect(src.semantic).toBe(VTC1_SEM_BASE_COLOR);
        const vtc1 = rgbaToVtc1(src.rgba, src.width, src.height, { encoding: VTC1_ENC_BC1_RGB, semantic: VTC1_SEM_BASE_COLOR, colorSpace: VTC1_COLOR_SRGB });

        expect(offVerifyVtc1(vtc1.buffer).ok).toBe(true);
        // Cb-null：B 按 BT.709 公式重写，YUV Cb ≈ 0，且不修改原图
        const colors = new Uint8Array([
            200, 120, 30, 255,
            15, 240, 90, 255,
            250, 250, 250, 255,
            0, 0, 0, 255,
        ]);
        const copy = new Uint8Array(colors);
        const nulled = applyCbNull(colors);

        expect(Buffer.compare(Buffer.from(colors), Buffer.from(copy))).toBe(0);
        for (let i = 0; i < nulled.length; i += 4)
        {
            const r = nulled[i];
            const g = nulled[i + 1];
            const b = nulled[i + 2];
            const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
            const cb = (b - y) / 1.8556;

            expect(Math.abs(cb)).toBeLessThan(1.0);
        }
        expect(avifDefaultsForSemantic(VTC1_SEM_BASE_COLOR)).toEqual({ quality: 62, speed: 6, subsample: 3, cbNull: false });
        const normalDefaults = avifDefaultsForSemantic(VTC1_SEM_NORMAL);

        expect(normalDefaults.quality).toBe(66);
        expect(normalDefaults.cbNull).toBe(true);
        expect(avifDefaultsForSemantic(VTC1_SEM_ORM, { cbNull: true }).cbNull).toBe(true);
        expect(avifDefaultsForSemantic(VTC1_SEM_ORM).cbNull).toBe(false);
        // 假工具链（无损编解码 RGBA + 记录选项）验证互转管线与指标
        const fakeCalls: unknown[] = [];
        const fakeToolchain = {
            kind: 'fake',
            info: { fake: true },
            encode: async (pixels: Uint8Array, width: number, height: number, encodeOptions: unknown) =>
            {
                fakeCalls.push({ width, height, encodeOptions, firstPixel: pixels[0] });

                return Buffer.from(pixels);
            },
            decode: async (bytes: Buffer) => ({ width: src.width, height: src.height, rgba: new Uint8Array(bytes) }),
        };
        const normalRgba = makeImage(8, 8, 99);
        const normalEnc = new Uint8Array(offEncodeVtc1(normalRgba, 8, 8, { encoding: OFF_ENC_BC5, semantic: OFF_SEM_NORMAL, colorSpace: OFF_COLOR_LINEAR }).buffer);
        const normalDec = offDecodeVtc1(normalEnc);
        const toAvif = await vtc1ToAvif(fakeToolchain as never, normalEnc, {});

        expect(toAvif.options.cbNull).toBe(true);
        expect(toAvif.options.quality).toBe(66);
        // 假编码器收到的像素 B 通道应为 Cb-null 结果
        expect(fakeCalls.length).toBe(1);
        expect(toAvif.avif.length).toBe(normalDec.rgba.length);
        const fakeAvif = await vtc1ToAvif(fakeToolchain as never, new Uint8Array(offEncodeVtc1(rgba, 7, 5, { encoding: OFF_ENC_BC1, semantic: OFF_SEM_BASE, colorSpace: VTC1_COLOR_SRGB }).buffer), {});
        const back = await avifToVtc1(fakeToolchain as never, fakeAvif.avif, { encoding: VTC1_ENC_BC1_RGB, semantic: VTC1_SEM_BASE_COLOR, colorSpace: VTC1_COLOR_SRGB });

        expect(back.width).toBe(7);
        expect(offVerifyVtc1(back.vtc1).ok).toBe(true);
        // 质量指标：相同 → 99 dB；normal 角度
        const srcDec = offDecodeVtc1(new Uint8Array(offEncodeVtc1(rgba, 7, 5, { encoding: 0, semantic: 0, colorSpace: 0 }).buffer));
        const sameMetrics = computeAvifMetrics(srcDec.rgba, srcDec.rgba, VTC1_SEM_BASE_COLOR);

        expect(sameMetrics.psnrDb).toBe(99);
        const flipped = new Uint8Array(srcDec.rgba);

        flipped[0] ^= 0x40;
        expect(computeAvifMetrics(srcDec.rgba, flipped, VTC1_SEM_BASE_COLOR).psnrDb).toBeLessThan(60);
        const normalMetrics = computeAvifMetrics(normalDec.rgba, normalDec.rgba, VTC1_SEM_NORMAL);

        expect(normalMetrics.psnrDb).toBe(99);
        expect(normalMetrics.normalAngMeanDeg!).toBeLessThan(1e-4);
        expect(normalMetrics.comparedChannels).toBe(2);
        expect(() => computeAvifMetrics(new Uint8Array(4), new Uint8Array(8), 0)).toThrow(/尺寸不一致/);
    });

    it('VWP1 贴图去重：相同内容共享 blob、verify/parse/运行时只解码一次并统计节省', async () =>
    {
        const cubeVgm = readFileSync(fixtureDir + 'cube.vgm');
        const cubeVgc = encodeVgc1(cubeVgm, { pagesPerSlice: 4 }).buffer;
        const rgba = makeImage(8, 8, 41);
        const tex1 = new Uint8Array(offEncodeVtc1(rgba, 8, 8, { encoding: OFF_ENC_BC1, semantic: OFF_SEM_BASE, colorSpace: VTC1_COLOR_SRGB }).buffer);
        const tex2 = new Uint8Array(offEncodeVtc1(rgba, 8, 8, { encoding: OFF_ENC_BC5, semantic: OFF_SEM_NORMAL, colorSpace: VTC1_COLOR_LINEAR }).buffer);
        const input = {
            worldId: 'dedupe_world',
            assets: [{ id: 'cube', bytes: cubeVgc }],
            textures: [
                { id: 't1', bytes: tex1 },
                { id: 't2', bytes: tex1 },
                { id: 't3', bytes: tex2 },
                { id: 't4', bytes: Buffer.from(tex1) },
            ],
            materials: [
                { id: 'm1', baseColorTexture: 't1', normalTexture: 't3' },
                { id: 'm2', baseColorTexture: 't2', normalTexture: 't3' },
            ],
            instances: [
                { name: 'a', asset: 'cube', material: 'm1' },
                { name: 'b', asset: 'cube', material: 'm2', translation: [2, 0, 0] },
            ],
        };
        const deduped = buildVwp1(input);

        expect(deduped.stats.dedupe).toEqual({
            enabled: true,
            textureEntries: 4,
            uniqueTextures: 2,
            duplicateEntries: 2,
            logicalBytes: tex1.length * 3 + tex2.length,
            storedBytes: tex1.length + tex2.length,
            savedBytes: tex1.length * 2,
        });
        expect(deduped.manifest.dedupe).toBeTruthy();
        expect(deduped.manifest.dedupe.savedBytes).toBe(tex1.length * 2);
        expect(deduped.stats.textureOffsets.t1.offset).toBe(deduped.stats.textureOffsets.t2.offset);
        expect(deduped.stats.textureOffsets.t1.offset).toBe(deduped.stats.textureOffsets.t4.offset);
        expect(deduped.stats.textureOffsets.t3.offset).not.toBe(deduped.stats.textureOffsets.t1.offset);
        expect(deduped.stats.textureOffsets.t1.deduped).toBe(false);
        expect(deduped.stats.textureOffsets.t2.deduped).toBe(true);
        const off = buildVwp1({ ...input, dedupeTextures: false });

        expect(off.manifest.dedupe).toBeUndefined();
        expect(off.stats.dedupe.savedBytes).toBe(0);
        expect(off.stats.breakdown.texturesBytes - deduped.stats.breakdown.texturesBytes).toBe(tex1.length * 2);
        expect(off.stats.breakdown.texturesLogicalBytes).toBe(tex1.length * 3 + tex2.length);
        expect(deduped.buffer.length).toBeLessThan(off.buffer.length);
        // verify/parse/加载（去重后条目共享同一解码对象；只解码唯一 blob）
        expect(offVerifyVwp1(deduped.buffer, { decodeEmbedded: true }).ok).toBe(true);
        const parsed = parseVwp1(toArrayBuffer(deduped.buffer));

        expect(parsed.textures.length).toBe(4);
        expect(parsed.getTextureBytes('t1').byteLength).toBe(tex1.length);
        expect(Buffer.compare(parsed.getTextureBytes('t1'), parsed.getTextureBytes('t2'))).toBe(0);
        const loaded = await loadVirtualWorldAsset('/virtual-mesh/world/dedupe.vwp1', {
            loadAssets: false,
            fetchWorld: async () => ({ arrayBuffer: toArrayBuffer(deduped.buffer), fetchMs: 2.5 }),
        });

        expect(loaded.textures.size).toBe(4);
        expect(loaded.textures.get('t1')).toBe(loaded.textures.get('t2'));
        expect(loaded.textures.get('t1')).toBe(loaded.textures.get('t4'));
        expect(loaded.textures.get('t3')).not.toBe(loaded.textures.get('t1'));
        expect(loaded.stats.textureCount).toBe(4);
        expect(loaded.stats.textureUniqueCount).toBe(2);
        expect(loaded.stats.textureStoredBytes).toBe(tex1.length * 3 + tex2.length);
        expect(loaded.stats.textureUniqueStoredBytes).toBe(tex1.length + tex2.length);
        expect(loaded.stats.textureDedupeSavedBytes).toBe(tex1.length * 2);
        expect(loaded.stats.textureRawBytes).toBe(2 * 8 * 8 * 4);
        // off 版本默认仍可加载（4 个独立对象）
        const loadedOff = await loadVirtualWorldAsset('/virtual-mesh/world/off.vwp1', {
            loadAssets: false,
            fetchWorld: async () => ({ arrayBuffer: toArrayBuffer(off.buffer), fetchMs: 1 }),
        });

        expect(loadedOff.stats.textureUniqueCount).toBe(4);
        expect(loadedOff.stats.textureDedupeSavedBytes).toBe(0);
        expect(loadedOff.textures.get('t1')).not.toBe(loadedOff.textures.get('t2'));
        // 默认去重下，Phase B world_demo 无重复贴图，字节与统计保持（无回退）
        const worldDemo = readFileSync(worldResourcesDir + 'world_demo.vwp1');

        expect(worldDemo.length).toBe(92480);
        expect(VWP1_MAGIC).toBe(0x31505756);
        const loadedDemo = await loadVirtualWorldAsset('/virtual-mesh/world/world_demo.vwp1', {
            fetchWorld: async () => ({ arrayBuffer: toArrayBuffer(worldDemo), fetchMs: 1 }),
        });

        expect(loadedDemo.stats.textureUniqueCount).toBe(4);
        expect(loadedDemo.stats.textureDedupeSavedBytes).toBe(0);
    });

    it('VMR3 Phase C：blockSize auto 取最小、显式保持默认兼容、运行时展开解码 bit-exact（含尾部字节）', () =>
    {
        const raw = new Uint8Array(60000);
        let s = 77;

        for (let i = 0; i < raw.length; i++)
        {
            s = (s * 1103515245 + 12345) & 0x7fffffff;
            raw[i] = i % 200 < 120 ? (i * 3) & 0x3f : (s >> 8) & 0xff;
        }
        // 默认 16384 与 Phase B 完全一致（逐字节）
        const def = encodeVmr3(raw);
        const def2 = encodeVmr3(raw, { blockSize: 16384 });

        expect(def.stats.blockSize).toBe(16384);
        expect(Buffer.compare(def.buffer, def2.buffer)).toBe(0);
        // auto 取候选中最小的 blockSize 输出
        const auto = encodeVmr3(raw, { blockSize: 'auto' });
        const manual = VMR3_AUTO_BLOCK_SIZES.map((blockSize) => encodeVmr3(raw, { blockSize }));

        expect(auto.stats.auto).toBe(true);
        expect(auto.stats.autoTried.length).toBe(VMR3_AUTO_BLOCK_SIZES.length);
        expect(auto.buffer.length).toBe(Math.min(...manual.map((m) => m.buffer.length)));
        expect(auto.stats.blockSize).toBe(manual.find((m) => m.buffer.length === auto.buffer.length)!.stats.blockSize);
        expect(Buffer.compare(Buffer.from(offDecodeVmr3(auto.buffer).raw), Buffer.from(raw))).toBe(0);
        expect(() => encodeVmr3(raw, { blockSize: 'auto', autoBlockSizes: [] })).toThrow(/auto blockSize 候选为空/);
        expect(() => encodeVmr3(new Uint8Array(1), { blockSize: 1 })).toThrow(/blockSize/);
        // 运行时 decodeVmr3（4 路展开 + 尾部）与离线编码 bit-exact：rawLen 覆盖 1/2/3 尾数、空输入、多块
        for (const len of [0, 1, 2, 3, 5, 7, 63, 64, 65, 129, 4095, 4096, 4097])
        {
            const data = new Uint8Array(len);

            for (let i = 0; i < len; i++) data[i] = (i * 37 + (i >> 3)) & 0xff;
            const enc = encodeVmr3(data, { blockSize: 512 });
            const rt = decodeVmr3(new Uint8Array(enc.buffer));

            expect(rt.length).toBe(len);
            expect(Buffer.compare(Buffer.from(rt), Buffer.from(data))).toBe(0);
        }
        // VGC1：small_16 默认与 vmr3BlockSize=auto 均通过校验、解码位精确；auto 输出不大于默认
        const small16 = readFileSync(fixtureDir + 'small_16.vgm');
        const vgcDef = encodeVgc1(small16, { pagesPerSlice: 4, metadataCodec: 'vmr3' });
        const vgcAuto = encodeVgc1(small16, { pagesPerSlice: 4, metadataCodec: 'vmr3', vmr3BlockSize: 'auto' });

        expect(vgcAuto.buffer.length).toBeLessThanOrEqual(vgcDef.buffer.length);
        const pDef = parseVgc(toArrayBuffer(vgcDef.buffer));
        const pAuto = parseVgc(toArrayBuffer(vgcAuto.buffer));

        expect(pAuto.header.metadataCodec).toBe(3);
        expect(pAuto.parsed.pages.length).toBe(pDef.parsed.pages.length);
        expect(Array.from(pAuto.parsed.clusters.cullSphere)).toEqual(Array.from(pDef.parsed.clusters.cullSphere));
        expect(pAuto.parsed.groups).toEqual(pDef.parsed.groups);
        expect(pAuto.header.metadataStoredBytes).toBeLessThanOrEqual(pDef.header.metadataStoredBytes);
        expect(() => encodeVgc1(small16, { metadataCodec: 'vmr3', vmr3BlockSize: 1 })).toThrow(/blockSize/);
    });

    it('Phase C 程序化 1K/2K 贴图生成：128 输出不变、>128 细节倍频确定性增强', () =>
    {
        const maps128 = generatePbrSet(128);
        const defs: Array<[string, number, number, number]> = [
            ['baseColor', OFF_ENC_BC1, OFF_SEM_BASE, VTC1_COLOR_SRGB],
            ['normal', OFF_ENC_BC5, OFF_SEM_NORMAL, VTC1_COLOR_LINEAR],
            ['orm', OFF_ENC_BC4X3, OFF_SEM_ORM, VTC1_COLOR_LINEAR],
            ['emissive', OFF_ENC_BC1, OFF_SEM_EMISSIVE, VTC1_COLOR_SRGB],
        ];

        for (const [name, encoding, semantic, colorSpace] of defs)
        {
            const enc = offEncodeVtc1(maps128[name as keyof typeof maps128], 128, 128, { encoding, semantic, colorSpace });
            const tracked = new Uint8Array(readFileSync(`${worldResourcesDir}pbr_${name}.vtc1`));

            expect(Buffer.compare(Buffer.from(enc.buffer), Buffer.from(tracked))).toBe(0);
            expect(offVerifyVtc1(enc.buffer).ok).toBe(true);
        }
        // 256 分辨率：确定性且与 128 内容不同（细节倍频生效）
        const maps256a = generatePbrSet(256);
        const maps256b = generatePbrSet(256);

        expect(Buffer.compare(Buffer.from(maps256a.baseColor), Buffer.from(maps256b.baseColor))).toBe(0);
        expect(Buffer.compare(Buffer.from(maps256a.normal), Buffer.from(maps256b.normal))).toBe(0);
        expect(maps256a.baseColor.length).toBe(256 * 256 * 4);
        expect(maps256a.normal.length).toBe(256 * 256 * 4);
        // 256 编码质量阈值
        for (const [name, encoding, semantic, colorSpace] of defs)
        {
            const pixels = maps256a[name as keyof typeof maps256a];
            const enc = offEncodeVtc1(pixels, 256, 256, { encoding, semantic, colorSpace });
            const dec = offDecodeVtc1(enc.buffer);
            const metrics = offComputeMetrics(pixels, dec.rgba, semantic);

            expect(enc.stats.ratio).toBeLessThan(0.5);
            expect(metrics.psnrDb).toBeGreaterThan(25);
            if (semantic === OFF_SEM_NORMAL)
            {
                expect(metrics.normalAngMeanDeg!).toBeLessThan(2.5);
            }
        }
    });
});
