import { describe, expect, it } from 'vitest';
import {
    buildPbrTextureCandidateUrls,
    buildPbrTextureUrl,
    createPbrMaterialFromPixels,
    createPixelsTextureData,
    decodeImagePixelsWithBitmap,
    loadPbrMaterialFromUrls,
    loadPbrTextureChannel,
    parsePbrTexturePreference,
    parsePbrTextureResolution,
    resolvePbrTextureFormatOrder,
    VM_PBR_CHANNELS,
    VM_PBR_TEXTURE_EXT,
    VM_PBR_TEXTURE_MIME,
    vtc1DecodedToPixels,
    type VirtualMeshPbrChannel,
    type VirtualMeshTexturePixels,
} from '../src/logic/VirtualMeshTextureLoader';
import { encodeVtc1 } from '../../../tools/vgm-offline/vtc1.mjs';

function makeVtc1Bytes(width: number, height: number, colorSpace = 0, encoding = 0, semantic = 0): Uint8Array
{
    const rgba = new Uint8Array(width * height * 4);

    for (let i = 0; i < rgba.length; i++) rgba[i] = (i * 37 + 11) & 0xff;

    return encodeVtc1(rgba, width, height, { encoding, semantic, colorSpace }).buffer as unknown as Uint8Array;
}

function makePixels(w: number, h: number, fill = 128): VirtualMeshTexturePixels
{
    const rgba = new Uint8Array(w * h * 4);

    rgba.fill(fill);

    return { width: w, height: h, rgba, colorSpace: 'srgb' };
}

function res(status: number, bytes: Uint8Array): Response
{
    return {
        ok: status >= 200 && status < 300,
        status,
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    } as unknown as Response;
}

describe('#1061 核心冲刺 A：真实 PBR 贴图 + AVIF 运行时加载器', () =>
{
    it('格式偏好/解析/扩展名/MIME 与候选 URL 顺序（auto=AVIF→PNG→VTC1）', () =>
    {
        expect(resolvePbrTextureFormatOrder('auto')).toEqual(['avif', 'png', 'vtc1']);
        expect(resolvePbrTextureFormatOrder(undefined)).toEqual(['avif', 'png', 'vtc1']);
        expect(resolvePbrTextureFormatOrder('AVIF')).toEqual(['avif', 'png', 'vtc1']);
        expect(resolvePbrTextureFormatOrder('png')).toEqual(['png', 'avif', 'vtc1']);
        expect(resolvePbrTextureFormatOrder('vtc1')).toEqual(['vtc1', 'avif', 'png']);
        expect(resolvePbrTextureFormatOrder(123)).toEqual(['avif', 'png', 'vtc1']);
        expect(parsePbrTexturePreference('avif')).toBe('avif');
        expect(parsePbrTexturePreference('PNG')).toBe('png');
        expect(parsePbrTexturePreference('vtc1')).toBe('vtc1');
        expect(parsePbrTexturePreference('xyz')).toBe('auto');
        expect(parsePbrTexturePreference(null)).toBe('auto');
        expect(parsePbrTextureResolution('1k')).toBe('1k');
        expect(parsePbrTextureResolution('2K')).toBe('2k');
        expect(parsePbrTextureResolution('4k')).toBe('2k');
        expect(parsePbrTextureResolution(undefined)).toBe('2k');
        expect(VM_PBR_TEXTURE_EXT).toEqual({ avif: 'avif', png: 'png', vtc1: 'vtc1' });
        expect(VM_PBR_TEXTURE_MIME.avif).toBe('image/avif');
        expect(VM_PBR_TEXTURE_MIME.vtc1).toBe('application/x-vtc1');
        expect(buildPbrTextureUrl('./real', '2k', 'avif', 'baseColor')).toBe('./real/2k/avif/baseColor.avif');
        expect(buildPbrTextureUrl('./real/', '1k', 'vtc1', 'normal')).toBe('./real/1k/vtc1/normal.vtc1');
        const candidates = buildPbrTextureCandidateUrls('./real/', '2k', 'png');

        expect(VM_PBR_CHANNELS).toEqual(['baseColor', 'normal', 'orm', 'emissive']);
        for (const channel of VM_PBR_CHANNELS)
        {
            expect(candidates[channel]).toEqual([
                `./real/2k/png/${channel}.png`,
                `./real/2k/avif/${channel}.avif`,
                `./real/2k/vtc1/${channel}.vtc1`,
            ]);
        }
    });

    it('createPixelsTextureData：sRGB/linear 格式、mipmap 开关与拷贝隔离', () =>
    {
        const pixels = makePixels(2, 2, 200);
        const srgb = createPixelsTextureData(pixels, 'test-srgb');

        expect(srgb.descriptor.format).toBe('rgba8unorm-srgb');
        expect(srgb.descriptor.generateMipmap).toBe(true);
        expect(srgb.descriptor.size).toEqual([2, 2, 1]);
        expect(srgb.descriptor.label).toBe('test-srgb');
        expect((srgb.sources![0] as unknown as { data: Uint8Array }).data).not.toBe(pixels.rgba);
        expect((srgb.sources![0] as unknown as { data: Uint8Array }).data[0]).toBe(200);
        const linear = createPixelsTextureData({ ...pixels, colorSpace: 'linear' }, undefined, { generateMipmap: false });

        expect(linear.descriptor.format).toBe('rgba8unorm');
        expect(linear.descriptor.generateMipmap).toBe(false);
        expect(linear.descriptor.label).toBe('PbrImageTexture_2x2');
    });

    it('createPbrMaterialFromPixels：四通道装配与缺失通道回退 1×1 纯色', () =>
    {
        const mat = createPbrMaterialFromPixels({
            baseColor: makePixels(4, 4, 10),
            normal: { ...makePixels(4, 4, 128), colorSpace: 'linear' },
        });

        expect(mat.textures.baseColor.descriptor.size).toEqual([4, 4, 1]);
        expect(mat.textures.normal.descriptor.format).toBe('rgba8unorm');
        expect(mat.textures.orm.descriptor.size).toEqual([1, 1, 1]);
        expect(mat.textures.orm.descriptor.label).toBe('PBR_orm_fallback');
        expect(mat.textures.emissive.descriptor.label).toBe('PBR_emissive_fallback');
        expect(mat.metallicFactor).toBe(1);
        expect(mat.emissiveStrength).toBeCloseTo(0.8, 6);
        const empty = createPbrMaterialFromPixels({});

        expect(empty.textures.baseColor.descriptor.label).toBe('PBR_baseColor_fallback');
        const fromLinear = createPbrMaterialFromPixels({ orm: { ...makePixels(2, 2, 99), colorSpace: 'linear' } });

        expect(fromLinear.textures.orm.descriptor.format).toBe('rgba8unorm');
    });

    it('vtc1DecodedToPixels 保持 sRGB/linear 色彩空间与像素尺寸', () =>
    {
        const srgb = vtc1DecodedToPixels({
            width: 2, height: 2, rgba: new Uint8Array(16), colorSpace: 0, header: {}, encoding: 0, semantic: 0, decodeMs: 1,
        } as never);
        const linear = vtc1DecodedToPixels({
            width: 2, height: 2, rgba: new Uint8Array(16), colorSpace: 1, header: {}, encoding: 0, semantic: 1, decodeMs: 1,
        } as never);

        expect(srgb.colorSpace).toBe('srgb');
        expect(linear.colorSpace).toBe('linear');
        expect(linear.width).toBe(2);
        expect(linear.height).toBe(2);
    });

    it('decodeImagePixelsWithBitmap：无 createImageBitmap 时给出明确错误（Node 环境）', async () =>
    {
        const original = (globalThis as { createImageBitmap?: unknown }).createImageBitmap;

        (globalThis as { createImageBitmap?: unknown }).createImageBitmap = undefined;
        try
        {
            await expect(decodeImagePixelsWithBitmap(new Uint8Array([1, 2, 3]), 'image/avif', 'srgb'))
                .rejects.toThrow(/createImageBitmap/);
        }
        finally
        {
            (globalThis as { createImageBitmap?: unknown }).createImageBitmap = original;
        }
    });

    it('loadPbrTextureChannel：VTC1 成功 / AVIF 缺失回退 PNG / 图像解码失败回退 VTC1 / 全部失败', async () =>
    {
        const vtc = makeVtc1Bytes(4, 4, 0);
        const requests: string[] = [];
        const fetchVtcSuccess: typeof fetch = (async (url: string | URL | Request) =>
        {
            const u = String(url);

            requests.push(u);
            if (u.endsWith('baseColor.avif')) return res(404, new Uint8Array(0));
            if (u.endsWith('baseColor.png')) return res(404, new Uint8Array(0));
            if (u.endsWith('baseColor.vtc1')) return res(200, vtc);
            if (u.endsWith('normal.png')) return res(200, new Uint8Array([1, 2, 3]));

            return res(404, new Uint8Array(0));
        }) as unknown as typeof fetch;
        const decodeMock = async (bytes: Uint8Array, mime: string, colorSpace: 'srgb' | 'linear'): Promise<VirtualMeshTexturePixels> =>
        {
            if (bytes.byteLength !== 4) throw new Error('decode fail');
            if (mime !== 'image/png') throw new Error('unexpected mime');
            void colorSpace;

            return makePixels(1, 1, bytes[0]);
        };
        const ch = await loadPbrTextureChannel({
            baseUrl: './real',
            resolution: '2k',
            preference: 'auto',
            channel: 'baseColor',
            fetchImpl: fetchVtcSuccess,
            decodeImage: decodeMock,
        });

        expect(ch.result?.format).toBe('vtc1');
        expect(ch.result?.width).toBe(4);
        expect(ch.result?.fallbackTried.length).toBe(2);
        expect(ch.failed).toEqual(['avif:HTTP 404', 'png:HTTP 404']);
        expect(requests.length).toBe(3);
        // PNG 解码失败 → 回退 VTC1
        const normal = await loadPbrTextureChannel({
            baseUrl: './real',
            resolution: '2k',
            preference: 'auto',
            channel: 'normal',
            fetchImpl: (async (url: string | URL | Request) =>
            {
                const u = String(url);

                if (u.endsWith('normal.avif')) return res(404, new Uint8Array(0));
                if (u.endsWith('normal.png')) return res(200, new Uint8Array([9, 9, 9]));

                return res(200, vtc);
            }) as unknown as typeof fetch,
            decodeImage: decodeMock,
        });

        expect(normal.result?.format).toBe('vtc1');
        expect(normal.failed[0]).toContain('avif:HTTP 404');
        expect(normal.failed[1]).toContain('png:decode fail');
        // 图像格式成功路径（PNG）
        const png = await loadPbrTextureChannel({
            baseUrl: './real',
            resolution: '2k',
            preference: 'png',
            channel: 'emissive',
            fetchImpl: (async () => res(200, new Uint8Array([7, 7, 7, 7]))) as unknown as typeof fetch,
            decodeImage: decodeMock,
        });

        expect(png.result?.format).toBe('png');
        expect(png.result?.pixels?.rgba[0]).toBe(7);
        // 空响应 / 非法像素尺寸 / 全部 404
        const empty = await loadPbrTextureChannel({
            baseUrl: './real',
            resolution: '2k',
            preference: 'vtc1',
            channel: 'orm',
            fetchImpl: (async () => res(200, new Uint8Array(0))) as unknown as typeof fetch,
            decodeImage: decodeMock,
        });

        expect(empty.result).toBeNull();
        expect(empty.failed.join('|')).toContain('空响应');
        const badPixels = await loadPbrTextureChannel({
            baseUrl: './real',
            resolution: '2k',
            preference: 'png',
            channel: 'orm',
            fetchImpl: (async () => res(200, new Uint8Array([1]))) as unknown as typeof fetch,
            decodeImage: async () => ({ width: 2, height: 2, rgba: new Uint8Array(3), colorSpace: 'linear' as const }),
        });

        expect(badPixels.result).toBeNull();
        expect(badPixels.failed.join('|')).toContain('解码像素尺寸非法');
        const all404 = await loadPbrTextureChannel({
            baseUrl: './real',
            resolution: '2k',
            preference: 'auto',
            channel: 'orm',
            fetchImpl: (async () => res(500, new Uint8Array(0))) as unknown as typeof fetch,
            decodeImage: decodeMock,
        });

        expect(all404.result).toBeNull();
        expect(all404.failed.length).toBe(3);
    });

    it('loadPbrTextureChannel：无 fetch 环境明确抛错', async () => {
        const original = globalThis.fetch;

        (globalThis as { fetch?: unknown }).fetch = undefined;
        try
        {
            await expect(loadPbrTextureChannel({ baseUrl: './real', resolution: '2k', preference: 'auto', channel: 'baseColor' }))
                .rejects.toThrow(/无 fetch/);
        }
        finally
        {
            globalThis.fetch = original;
        }
    });

    it('loadPbrMaterialFromUrls：auto 成功（AVIF）/ 缺通道回退 / mixed 统计 / baseColor 全失败抛错', async () =>
    {
        const vtc = makeVtc1Bytes(4, 4, 0);
        const fetchAllVtc: typeof fetch = (async (url: string | URL | Request) =>
        {
            if (String(url).endsWith('.vtc1')) return res(200, vtc);

            return res(404, new Uint8Array(0));
        }) as unknown as typeof fetch;
        const decodeFailAvif = async () => { throw new Error('avif unsupported'); };
        const loaded = await loadPbrMaterialFromUrls({
            baseUrl: './real',
            resolution: '2k',
            format: 'auto',
            fetchImpl: fetchAllVtc,
            decodeImage: decodeFailAvif,
        });

        expect(loaded.stats.format).toBe('vtc1');
        expect(loaded.stats.loaded).toBe(4);
        expect(loaded.stats.fallback).toBe(0);
        expect(loaded.stats.bytes).toBe(vtc.byteLength * 4);
        expect(loaded.stats.requestedPreference).toBe('auto');
        expect(loaded.stats.resolution).toBe('2k');
        expect(loaded.stats.loadMs).toBeGreaterThanOrEqual(0);
        expect(loaded.stats.channels.length).toBe(4);
        expect(loaded.stats.channels[0].failedCandidates.length).toBe(2);
        expect(loaded.material.textures.baseColor.descriptor.format).toBe('rgba8unorm-srgb');
        // 仅 baseColor 成功（VTC1），其余通道 404 → fallback=3 + 统计格式
        const partial = await loadPbrMaterialFromUrls({
            baseUrl: './real',
            resolution: '1k',
            format: 'vtc1',
            fetchImpl: (async (url: string | URL | Request) =>
            {
                if (String(url).endsWith('/baseColor.vtc1')) return res(200, vtc);

                return res(404, new Uint8Array(0));
            }) as unknown as typeof fetch,
            decodeImage: decodeFailAvif,
            channels: ['baseColor', 'normal'] as readonly VirtualMeshPbrChannel[],
        });

        expect(partial.stats.loaded).toBe(1);
        expect(partial.stats.fallback).toBe(1);
        expect(partial.stats.channels[1].format).toBeNull();
        expect(partial.material.textures.normal.descriptor.size).toEqual([1, 1, 1]);
        // mixed：baseColor=PNG 图像、normal=VTC1
        const mixed = await loadPbrMaterialFromUrls({
            baseUrl: './real',
            resolution: '2k',
            format: 'png',
            fetchImpl: (async (url: string | URL | Request) =>
            {
                const u = String(url);

                if (u.endsWith('baseColor.png')) return res(200, new Uint8Array([1, 2, 3, 4]));
                if (u.endsWith('normal.vtc1')) return res(200, vtc);

                return res(404, new Uint8Array(0));
            }) as unknown as typeof fetch,
            decodeImage: async () => makePixels(1, 1, 55),
            channels: ['baseColor', 'normal'] as readonly VirtualMeshPbrChannel[],
        });

        expect(mixed.stats.format).toBe('mixed');
        expect(mixed.stats.loaded).toBe(2);
        // baseColor 全部失败 → 抛错（调用方回退程序化材质）
        await expect(loadPbrMaterialFromUrls({
            baseUrl: './real',
            resolution: '2k',
            format: 'auto',
            fetchImpl: (async () => res(404, new Uint8Array(0))) as unknown as typeof fetch,
            decodeImage: decodeFailAvif,
            channels: ['baseColor'] as readonly VirtualMeshPbrChannel[],
        })).rejects.toThrow(/真实 PBR 贴图加载失败/);
    });

    it('核心冲刺 C：disableAvif 跳过 AVIF 并保留 PNG→VTC1 回退链', async () =>
    {
        expect(resolvePbrTextureFormatOrder('auto', { disableAvif: true })).toEqual(['png', 'vtc1']);
        expect(resolvePbrTextureFormatOrder('avif', { disableAvif: true })).toEqual(['png', 'vtc1']);
        expect(resolvePbrTextureFormatOrder('vtc1', { disableAvif: true })).toEqual(['vtc1', 'png']);
        const seen: string[] = [];
        const vtc = makeVtc1Bytes(4, 4, 0);

        const out = await loadPbrTextureChannel({
            baseUrl: './real',
            resolution: '1k',
            preference: 'auto',
            channel: 'baseColor',
            disableAvif: true,
            hasBcFeature: false,
            fetchImpl: (async (url: string | URL | Request) =>
            {
                const u = String(url);

                seen.push(u);
                if (u.endsWith('.png')) return res(404, new Uint8Array(0));
                if (u.endsWith('.vtc1')) return res(200, vtc);

                return res(404, new Uint8Array(0));
            }) as unknown as typeof fetch,
            decodeImage: async () => { throw new Error('should not decode image'); },
        });

        expect(out.result?.format).toBe('vtc1');
        expect(seen.some((u) => u.endsWith('.avif'))).toBe(false);
        expect(seen.length).toBe(2);
    });

    it('核心冲刺 C：BC 直传（BC1/BC5/BC4x3 + mip 数据源 + ORM 拆分）与无 BC 特性 RGBA8 回退', async () =>
    {
        const bc1 = makeVtc1Bytes(16, 16, 0, 1, 0);
        const bc5 = makeVtc1Bytes(16, 16, 1, 2, 1);
        const bc4x3 = makeVtc1Bytes(16, 16, 1, 3, 2);
        const fetchVtc: typeof fetch = (async (url: string | URL | Request) =>
        {
            const u = String(url);

            if (u.endsWith('baseColor.vtc1')) return res(200, bc1);
            if (u.endsWith('normal.vtc1')) return res(200, bc5);
            if (u.endsWith('orm.vtc1')) return res(200, bc4x3);
            if (u.endsWith('emissive.vtc1')) return res(200, bc1);

            return res(404, new Uint8Array(0));
        }) as unknown as typeof fetch;
        const loaded = await loadPbrMaterialFromUrls({
            baseUrl: './real',
            resolution: '2k',
            format: 'vtc1',
            fetchImpl: fetchVtc,
            decodeImage: async () => { throw new Error('不应走图像解码'); },
            hasBcFeature: true,
            preferCompressedGpuFormat: true,
        });

        expect(loaded.stats.format).toBe('vtc1');
        expect(loaded.stats.loaded).toBe(4);
        expect(loaded.stats.gpuDirectChannels).toBe(4);
        expect(loaded.stats.decodedRgbaBytes).toBe(0);
        expect(loaded.stats.gpuBytes).toBeGreaterThan(0);
        expect(loaded.material.textures.baseColor.descriptor.format).toBe('bc1-rgba-unorm-srgb');
        expect(loaded.material.textures.normal.descriptor.format).toBe('bc5-rg-unorm');
        expect(loaded.material.textures.emissive.descriptor.format).toBe('bc1-rgba-unorm-srgb');
        expect(loaded.material.textures.baseColor.descriptor.mipLevelCount).toBe(5);
        expect(loaded.material.textures.baseColor.sources?.length).toBe(5);
        const mip0 = loaded.material.textures.baseColor.sources?.[0] as unknown as { dataLayout: { bytesPerRow: number; rowsPerImage: number }; mipLevel: number };

        expect(mip0.dataLayout.bytesPerRow % 256).toBe(0);
        expect(mip0.dataLayout.rowsPerImage).toBe(4);
        expect(mip0.mipLevel).toBe(0);
        // BC4x3：orm R 主纹理 + ormSplit.g/b 三张 bc4-r-unorm
        expect(loaded.material.textures.orm.descriptor.format).toBe('bc4-r-unorm');
        expect(loaded.material.ormSplit?.g.descriptor.format).toBe('bc4-r-unorm');
        expect(loaded.material.ormSplit?.b.descriptor.format).toBe('bc4-r-unorm');
        expect(loaded.material.ormSplit?.g.descriptor.label).toBe('orm_vtc1_1');
        expect(loaded.material.ormSplit?.b.descriptor.label).toBe('orm_vtc1_2');
        // 各通道 gpu 统计
        const ormStat = loaded.stats.channels.find((c) => c.channel === 'orm');

        expect(ormStat?.gpu?.directCompressed).toBe(true);
        expect(ormStat?.gpu?.formats).toEqual(['bc4-r-unorm', 'bc4-r-unorm', 'bc4-r-unorm']);
        expect(ormStat?.gpu?.mipLevelCount).toBe(5);
        // 无 BC 特性 → RGBA8 回退（不生成压缩格式纹理）
        const fallback = await loadPbrMaterialFromUrls({
            baseUrl: './real',
            resolution: '2k',
            format: 'vtc1',
            fetchImpl: fetchVtc,
            decodeImage: async () => { throw new Error('不应走图像解码'); },
            hasBcFeature: false,
        });

        expect(fallback.stats.gpuDirectChannels).toBe(0);
        expect(fallback.material.textures.baseColor.descriptor.format).toBe('rgba8unorm-srgb');
        expect(fallback.material.textures.normal.descriptor.format).toBe('rgba8unorm');
        expect(fallback.material.ormSplit).toBeUndefined();
        expect(fallback.material.textures.orm.descriptor.format).toBe('rgba8unorm');
        expect(fallback.stats.decodedRgbaBytes).toBe(16 * 16 * 4 * 4);
        // preferCompressedGpuFormat=false 即使支持 BC 也强制回退
        const forced = await loadPbrMaterialFromUrls({
            baseUrl: './real',
            resolution: '2k',
            format: 'vtc1',
            fetchImpl: fetchVtc,
            decodeImage: async () => { throw new Error('不应走图像解码'); },
            hasBcFeature: true,
            preferCompressedGpuFormat: false,
        });

        expect(forced.stats.gpuDirectChannels).toBe(0);
        expect(forced.material.textures.baseColor.descriptor.format).toBe('rgba8unorm-srgb');
    });
});
