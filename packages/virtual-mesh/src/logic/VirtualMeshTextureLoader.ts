/**
 * 真实/照片级 PBR 贴图加载与 AVIF 运行时路径（M2 #1061 核心冲刺 A；feng3d 原创 MIT）。
 *
 * 对齐 VM：浏览器端用 `createImageBitmap(blob, { colorSpaceConversion: 'none' })` 解码 AVIF/PNG/JPEG
 * （Chrome/Safari/Firefox 均内置 AVIF 解码，无需额外 WASM/依赖）；VTC1 走同步 CPU 解码（`decodeVtc1`）。
 * 默认策略：`auto` = AVIF（体积最小）→ PNG（兼容回退）→ VTC1（零依赖/可 BC 直传回退）；
 * 显式指定 `avif`/`png`/`vtc1` 时优先该格式，失败仍按后续候选回退（示例可切换、默认合理、缺失回退）。
 *
 * 本模块的 URL/格式解析与材质装配为纯函数（Node 可单测）；`createImageBitmap` 仅在浏览器解码路径使用，
 * 可通过 `decodeImage` 注入替身便于单测。
 */
import type { Texture } from '@feng3d/webgpu';
import { decodeVtc1, VTC1_COLOR_SRGB, type Vtc1DecodedTexture } from '../format/vtc1';
import { fullMipLevelCount } from '../format/vtc1-mip';
import { createVtc1GpuTextureData, type Vtc1GpuTextureData } from '../GPU/texture-upload';
import { createSolidPbrTextureData, PBR_FALLBACK_COLORS, type VirtualMeshPbrMaterial } from './VirtualMeshPbr';

/** PBR 贴图通道 */
export type VirtualMeshPbrChannel = 'baseColor' | 'normal' | 'orm' | 'emissive';

/** 运行时支持的贴图格式（对齐 VM AVIF 4:4:4 + PNG + VTC1 回退） */
export type VirtualMeshPbrTextureFormat = 'avif' | 'png' | 'vtc1';

/** 示例/运行时格式偏好（`auto` = AVIF → PNG → VTC1） */
export type VirtualMeshPbrTexturePreference = 'auto' | VirtualMeshPbrTextureFormat;

export const VM_PBR_CHANNELS: readonly VirtualMeshPbrChannel[] = ['baseColor', 'normal', 'orm', 'emissive'];

/** 格式 → 文件扩展名 */
export const VM_PBR_TEXTURE_EXT: Readonly<Record<VirtualMeshPbrTextureFormat, string>> = {
    avif: 'avif',
    png: 'png',
    vtc1: 'vtc1',
};

/** 格式 → MIME（VTC1 用 application/x-vtc1 以便走同步解码） */
export const VM_PBR_TEXTURE_MIME: Readonly<Record<VirtualMeshPbrTextureFormat, string>> = {
    avif: 'image/avif',
    png: 'image/png',
    vtc1: 'application/x-vtc1',
};

/** 解码后的 RGBA8 贴图像素（sRGB/linear 标记决定上传纹理格式） */
export interface VirtualMeshTexturePixels
{
    readonly width: number;
    readonly height: number;
    readonly rgba: Uint8Array;
    readonly colorSpace: 'srgb' | 'linear';
}

/** 单通道 GPU 纹理信息（核心冲刺 C：BC 直传/回退对比口径） */
export interface VirtualMeshPbrChannelGpuInfo
{
    /** true = 直接上传 BC 压缩块（未保留/上传 RGBA8 中间纹理）；false = RGBA8 纹理 */
    readonly directCompressed: boolean;
    /** GPU 纹理格式（BC4x3 = 3 项 bc4-r-unorm；其余 1 项） */
    readonly formats: readonly string[];
    readonly mipLevelCount: number;
    /** 完整 mip 链 GPU 字节（压缩按 BC 块精确计；RGBA8 按各层像素计） */
    readonly gpuByteLength: number;
    readonly baseGpuBytes: number;
    readonly mipMs: number;
    /** 该通道 CPU 侧 RGBA8 解码字节（直传路径 = 0，表示无 RGBA8 中间纹理保留） */
    readonly decodedRgbaBytes: number;
}

/** 单通道加载结果 */
export interface VirtualMeshPbrChannelLoad
{
    readonly channel: VirtualMeshPbrChannel;
    readonly format: VirtualMeshPbrTextureFormat;
    readonly url: string;
    readonly bytes: number;
    readonly width: number;
    readonly height: number;
    readonly fetchMs: number;
    readonly decodeMs: number;
    readonly fallbackTried: readonly string[];
    /** RGBA8 解码像素（图像格式/无 BC 回退/VTC1 RGBA8 回退）；BC 直传路径为 null */
    readonly pixels: VirtualMeshTexturePixels | null;
    /** VTC1 GPU 直传数据对象（仅 vtc1 且 BC 直传成功时非空） */
    readonly gpuTextureData: Vtc1GpuTextureData | null;
    readonly gpu: VirtualMeshPbrChannelGpuInfo;
}

/** 贴图加载统计（HUD/验收证据口径） */
export interface VirtualMeshPbrTextureLoadStats
{
    /** 实际命中的格式（各通道一致时为该格式；混合为 `mixed`；全部回退为 `fallback`） */
    readonly format: VirtualMeshPbrTextureFormat | 'mixed' | 'fallback';
    readonly resolution: string;
    readonly requestedPreference: VirtualMeshPbrTexturePreference;
    readonly loaded: number;
    readonly fallback: number;
    /** 实际下载的贴图字节合计（含尝试失败前的成功响应） */
    readonly bytes: number;
    /** 从开始加载到材质就绪的墙钟耗时（ms） */
    readonly loadMs: number;
    /** 核心冲刺 C：BC 直传通道数（0..4） */
    readonly gpuDirectChannels: number;
    /** 核心冲刺 C：全部通道 GPU mip 链字节合计（BC 按块精确计；RGBA8 按层计） */
    readonly gpuBytes: number;
    /** 核心冲刺 C：BC 直传路径保留的 RGBA8 中间字节合计（直传通道计 0） */
    readonly decodedRgbaBytes: number;
    readonly channels: readonly {
        readonly channel: VirtualMeshPbrChannel;
        readonly format: VirtualMeshPbrTextureFormat | null;
        readonly url: string | null;
        readonly bytes: number;
        readonly width: number;
        readonly height: number;
        readonly fetchMs: number;
        readonly decodeMs: number;
        readonly failedCandidates: readonly string[];
        readonly gpu: VirtualMeshPbrChannelGpuInfo | null;
    }[];
}

/**
 * 解析格式尝试顺序（纯函数；未知偏好按 auto；显式格式优先但始终保留回退链）。
 *
 * `disableAvif` 用于模拟/强制无 AVIF 支持环境：跳过 AVIF 候选（仍保留 PNG → VTC1 回退链）。
 */
export function resolvePbrTextureFormatOrder(
    preference: unknown,
    options: { readonly disableAvif?: boolean } = {},
): readonly VirtualMeshPbrTextureFormat[]
{
    const text = typeof preference === 'string' ? preference.trim().toLowerCase() : '';
    const explicit = text === 'avif' || text === 'png' || text === 'vtc1' ? text : null;
    const order: VirtualMeshPbrTextureFormat[] = explicit
        ? [explicit as VirtualMeshPbrTextureFormat, ...(['avif', 'png', 'vtc1'] as const).filter((f) => f !== explicit)]
        : ['avif', 'png', 'vtc1'];
    const filtered = options.disableAvif === true ? order.filter((f) => f !== 'avif') : order;

    return filtered.length > 0 ? filtered : ['png', 'vtc1'];
}

/** 归一化格式偏好（示例 URL/UI/API 共用） */
export function parsePbrTexturePreference(value: unknown): VirtualMeshPbrTexturePreference
{
    const text = typeof value === 'string' ? value.trim().toLowerCase() : '';

    return text === 'avif' || text === 'png' || text === 'vtc1' ? text : 'auto';
}

/** 归一化分辨率标签（`1k` / `2k`；非法/空回退 `2k`） */
export function parsePbrTextureResolution(value: unknown): string
{
    const text = typeof value === 'string' ? value.trim().toLowerCase() : '';

    return text === '1k' || text === '2k' ? text : '2k';
}

/** 拼接 PBR 贴图 URL（`<base><res>/<format>/<channel>.<ext>`；base 自动补 `/`） */
export function buildPbrTextureUrl(
    baseUrl: string,
    resolution: string,
    format: VirtualMeshPbrTextureFormat,
    channel: VirtualMeshPbrChannel,
): string
{
    const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
    const res = parsePbrTextureResolution(resolution);

    return `${base}${res}/${format}/${channel}.${VM_PBR_TEXTURE_EXT[format]}`;
}

/** 构建各通道候选 URL 列表（按格式偏好顺序；纯函数） */
export function buildPbrTextureCandidateUrls(
    baseUrl: string,
    resolution: string,
    preference: unknown,
): Record<VirtualMeshPbrChannel, readonly string[]>
{
    const order = resolvePbrTextureFormatOrder(preference);
    const out = {} as Record<VirtualMeshPbrChannel, readonly string[]>;

    for (const channel of VM_PBR_CHANNELS)
    {
        out[channel] = order.map((fmt) => buildPbrTextureUrl(baseUrl, resolution, fmt, channel));
    }

    return out;
}

/** RGBA8 像素 → @feng3d/webgpu Texture 数据对象（sRGB/linear + mipmap 默认开） */
export function createPixelsTextureData(
    pixels: VirtualMeshTexturePixels,
    label?: string,
    options: { readonly generateMipmap?: boolean } = {},
): Texture
{
    const width = pixels.width;
    const height = pixels.height;
    const format = pixels.colorSpace === 'srgb' ? 'rgba8unorm-srgb' : 'rgba8unorm';
    const data = new Uint8Array(pixels.rgba.byteLength);

    data.set(pixels.rgba);

    return {
        descriptor: {
            label: label ?? `PbrImageTexture_${width}x${height}`,
            size: [width, height, 1],
            format,
            generateMipmap: options.generateMipmap ?? true,
        },
        sources: [{
            __type__: 'TextureDataSource',
            data,
            dataLayout: { width, height },
            size: [width, height, 1],
        }],
    };
}

/** 浏览器默认图像解码器：Blob → createImageBitmap（`colorSpaceConversion:'none'` 保持原始字节）→ RGBA8 */
export async function decodeImagePixelsWithBitmap(
    bytes: Uint8Array,
    mime: string,
    colorSpace: 'srgb' | 'linear',
): Promise<VirtualMeshTexturePixels>
{
    const createBitmap = (globalThis as unknown as {
        createImageBitmap?: (source: Blob, options?: { colorSpaceConversion?: string }) => Promise<ImageBitmap>;
    }).createImageBitmap;

    if (typeof createBitmap !== 'function') throw new Error('当前环境无 createImageBitmap，无法解码 AVIF/PNG 贴图');
    const blob = new Blob([bytes.subarray().buffer as ArrayBuffer], { type: mime });
    const bitmap = await createBitmap(blob, { colorSpaceConversion: 'none' });
    const width = bitmap.width;
    const height = bitmap.height;
    let rgba: Uint8Array;

    if (typeof OffscreenCanvas !== 'undefined')
    {
        const canvas = new OffscreenCanvas(width, height);
        const ctx = canvas.getContext('2d') as OffscreenCanvasRenderingContext2D | null;

        if (!ctx) throw new Error('OffscreenCanvas 2D 上下文不可用');
        ctx.drawImage(bitmap, 0, 0);
        const imageData = ctx.getImageData(0, 0, width, height);

        rgba = new Uint8Array(imageData.data.buffer, imageData.data.byteOffset, imageData.data.byteLength);
    }
    else
    {
        const canvas = document.createElement('canvas');

        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');

        if (!ctx) throw new Error('Canvas 2D 上下文不可用');
        ctx.drawImage(bitmap, 0, 0);
        const imageData = ctx.getImageData(0, 0, width, height);

        rgba = new Uint8Array(imageData.data.buffer, imageData.data.byteOffset, imageData.data.byteLength);
    }
    if (typeof (bitmap as { close?: () => void }).close === 'function') (bitmap as { close: () => void }).close();

    return { width, height, rgba, colorSpace };
}

/** VTC1 解码结果 → 通用像素形状 */
export function vtc1DecodedToPixels(decoded: Vtc1DecodedTexture): VirtualMeshTexturePixels
{
    return {
        width: decoded.width,
        height: decoded.height,
        rgba: decoded.rgba,
        colorSpace: decoded.colorSpace === VTC1_COLOR_SRGB ? 'srgb' : 'linear',
    };
}

const CHANNEL_COLOR_SPACE: Readonly<Record<VirtualMeshPbrChannel, 'srgb' | 'linear'>> = {
    baseColor: 'srgb',
    normal: 'linear',
    orm: 'linear',
    emissive: 'srgb',
};

/** RGBA8 纹理的 GPU 口径信息（含 mip 链；与引擎 rgba8unorm + generateMipmap 的色数一致） */
function rgbaGpuInfo(width: number, height: number, srgb: boolean, mipLevels?: number): VirtualMeshPbrChannelGpuInfo
{
    const full = fullMipLevelCount(width, height);
    const levels = Math.max(1, Math.min(mipLevels ?? full, full));
    let gpuByteLength = 0;

    for (let level = 0; level < levels; level++)
    {
        gpuByteLength += Math.max(1, width >> level) * Math.max(1, height >> level) * 4;
    }

    return {
        directCompressed: false,
        formats: [srgb ? 'rgba8unorm-srgb' : 'rgba8unorm'],
        mipLevelCount: levels,
        gpuByteLength,
        baseGpuBytes: width * height * 4,
        mipMs: 0,
        decodedRgbaBytes: width * height * 4,
    };
}

/** 加载单个 PBR 通道（按候选格式顺序；任一候选成功即返回，全部失败返回 null 并记录失败原因） */
export async function loadPbrTextureChannel(options: {
    readonly baseUrl: string;
    readonly resolution: string;
    readonly preference: unknown;
    readonly channel: VirtualMeshPbrChannel;
    readonly fetchImpl?: typeof fetch;
    readonly decodeImage?: (bytes: Uint8Array, mime: string, colorSpace: 'srgb' | 'linear') => Promise<VirtualMeshTexturePixels>;
    /** 默认 true：VTC1 且设备支持 BC 时直传 BC 块 + mip 链（不经 RGBA8 GPU 纹理） */
    readonly preferCompressedGpuFormat?: boolean;
    /** 设备是否支持 `texture-compression-bc`（默认 false → VTC1 走 RGBA8 回退） */
    readonly hasBcFeature?: boolean;
    /** 模拟/强制无 AVIF 支持（跳过 AVIF 候选，仍走 PNG→VTC1 回退） */
    readonly disableAvif?: boolean;
}): Promise<{ readonly result: VirtualMeshPbrChannelLoad | null; readonly failed: readonly string[] }>
{
    const fetchImpl = options.fetchImpl ?? (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
    const decodeImage = options.decodeImage ?? decodeImagePixelsWithBitmap;
    const colorSpace = CHANNEL_COLOR_SPACE[options.channel];
    const order = resolvePbrTextureFormatOrder(options.preference, { disableAvif: options.disableAvif === true });
    const failed: string[] = [];

    if (!fetchImpl) throw new Error('当前环境无 fetch，无法加载 PBR 贴图');
    for (const format of order)
    {
        const url = buildPbrTextureUrl(options.baseUrl, options.resolution, format, options.channel);
        const t0 = performance.now();

        try
        {
            const response = await fetchImpl(url, { cache: 'no-store' });

            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const bytes = new Uint8Array(await response.arrayBuffer());
            const tFetch = performance.now();

            if (bytes.byteLength === 0) throw new Error('空响应');
            if (format === 'vtc1' && options.preferCompressedGpuFormat !== false && options.hasBcFeature === true)
            {
                const gpuData = createVtc1GpuTextureData(bytes, `${options.channel}_vtc1`, {
                    preferCompressedGpuFormat: true,
                    hasBcFeature: true,
                    generateMipmaps: true,
                });

                if (gpuData.directCompressed)
                {
                    return {
                        failed,
                        result: {
                            channel: options.channel,
                            format,
                            url,
                            bytes: bytes.byteLength,
                            width: gpuData.width,
                            height: gpuData.height,
                            fetchMs: tFetch - t0,
                            decodeMs: performance.now() - tFetch,
                            fallbackTried: failed.slice(),
                            pixels: null,
                            gpuTextureData: gpuData,
                            gpu: {
                                directCompressed: true,
                                formats: gpuData.formats,
                                mipLevelCount: gpuData.mipLevelCount,
                                gpuByteLength: gpuData.gpuByteLength,
                                baseGpuBytes: gpuData.baseGpuBytes,
                                mipMs: gpuData.mipMs,
                                decodedRgbaBytes: gpuData.decodedRgbaBytes,
                            },
                        },
                    };
                }
            }
            let pixels: VirtualMeshTexturePixels;
            let decodeMs = 0;

            if (format === 'vtc1')
            {
                const decoded = decodeVtc1(bytes);

                pixels = vtc1DecodedToPixels(decoded);
                decodeMs = performance.now() - tFetch;
            }
            else
            {
                pixels = await decodeImage(bytes, VM_PBR_TEXTURE_MIME[format], colorSpace);
                decodeMs = performance.now() - tFetch;
            }
            if (!(pixels.width > 0 && pixels.height > 0) || pixels.rgba.byteLength !== pixels.width * pixels.height * 4)
            {
                throw new Error(`解码像素尺寸非法（${pixels.width}x${pixels.height} / ${pixels.rgba.byteLength} B）`);
            }

            return {
                failed,
                result: {
                    channel: options.channel,
                    format,
                    url,
                    bytes: bytes.byteLength,
                    width: pixels.width,
                    height: pixels.height,
                    fetchMs: tFetch - t0,
                    decodeMs,
                    fallbackTried: failed.slice(),
                    pixels,
                    gpuTextureData: null,
                    gpu: rgbaGpuInfo(pixels.width, pixels.height, pixels.colorSpace === 'srgb'),
                },
            };
        }
        catch (err)
        {
            failed.push(`${format}:${err instanceof Error ? err.message : String(err)}`);
        }
    }

    return { result: null, failed };
}

/** 由各通道像素构建 PBR 材质（缺失通道回退 1×1 纯色；与 createPbrMaterialFromTextures 同默认参数） */
export function createPbrMaterialFromPixels(
    pixels: Partial<Record<VirtualMeshPbrChannel, VirtualMeshTexturePixels | null | undefined>>,
    options: { readonly generateMipmap?: boolean } = {},
): VirtualMeshPbrMaterial
{
    const build = (channel: VirtualMeshPbrChannel, fallback: readonly [number, number, number, number]): Texture =>
    {
        const px = pixels[channel];

        if (px) return createPixelsTextureData(px, `PBR_${channel}`, options);

        return createSolidPbrTextureData(fallback[0], fallback[1], fallback[2], fallback[3], `PBR_${channel}_fallback`);
    };

    return {
        textures: {
            baseColor: build('baseColor', PBR_FALLBACK_COLORS.baseColor),
            normal: build('normal', PBR_FALLBACK_COLORS.normal),
            orm: build('orm', PBR_FALLBACK_COLORS.orm),
            emissive: build('emissive', PBR_FALLBACK_COLORS.emissive),
        },
        baseColorFactor: [1, 1, 1, 1],
        metallicFactor: 1,
        roughnessFactor: 1,
        emissiveStrength: 0.8,
        normalScale: 1,
        occlusionStrength: 1,
        alphaCutoff: 0,
        doubleSided: false,
    };
}

/**
 * 从 URL 根目录加载真实 PBR 材质（AVIF/PNG/VTC1 候选回退）。
 *
 * @throws 当 baseColor 所有候选均失败时抛错（调用方回退程序化 VTC1 材质）
 */
export async function loadPbrMaterialFromUrls(options: {
    readonly baseUrl: string;
    readonly resolution?: string;
    readonly format?: VirtualMeshPbrTexturePreference | string;
    readonly fetchImpl?: typeof fetch;
    readonly decodeImage?: (bytes: Uint8Array, mime: string, colorSpace: 'srgb' | 'linear') => Promise<VirtualMeshTexturePixels>;
    readonly channels?: readonly VirtualMeshPbrChannel[];
    /** 默认 true：VTC1 且 hasBcFeature=true 时直传 BC 块 + CPU mip 链 */
    readonly preferCompressedGpuFormat?: boolean;
    /** 设备是否支持 `texture-compression-bc`（默认 false → VTC1 全走 RGBA8 + 引擎 mipmap） */
    readonly hasBcFeature?: boolean;
    /** 模拟/强制无 AVIF 支持（跳过 AVIF 候选，验证 PNG/VTC1 回退） */
    readonly disableAvif?: boolean;
}): Promise<{ readonly material: VirtualMeshPbrMaterial; readonly stats: VirtualMeshPbrTextureLoadStats }>
{
    const startedAt = performance.now();
    const resolution = parsePbrTextureResolution(options.resolution);
    const preference = parsePbrTexturePreference(options.format);
    const channels = options.channels ?? VM_PBR_CHANNELS;
    const statsChannels: {
        channel: VirtualMeshPbrChannel;
        format: VirtualMeshPbrTextureFormat | null;
        url: string | null;
        bytes: number;
        width: number;
        height: number;
        fetchMs: number;
        decodeMs: number;
        failedCandidates: string[];
        gpu: VirtualMeshPbrChannelGpuInfo | null;
    }[] = [];
    let loaded = 0;
    let fallback = 0;
    let bytesTotal = 0;

    const results = await Promise.all(channels.map(async (channel) =>
    {
        const { result, failed } = await loadPbrTextureChannel({
            baseUrl: options.baseUrl,
            resolution,
            preference,
            channel,
            fetchImpl: options.fetchImpl,
            decodeImage: options.decodeImage,
            preferCompressedGpuFormat: options.preferCompressedGpuFormat,
            hasBcFeature: options.hasBcFeature,
            disableAvif: options.disableAvif,
        });

        return { channel, result, failed };
    }));
    const byChannel = new Map<VirtualMeshPbrChannel, VirtualMeshPbrChannelLoad>();

    for (const { channel, result, failed } of results)
    {
        if (result)
        {
            byChannel.set(channel, result);
            loaded++;
            bytesTotal += result.bytes;
            statsChannels.push({
                channel,
                format: result.format,
                url: result.url,
                bytes: result.bytes,
                width: result.width,
                height: result.height,
                fetchMs: result.fetchMs,
                decodeMs: result.decodeMs,
                failedCandidates: [...failed],
                gpu: result.gpu,
            });
        }
        else
        {
            fallback++;
            statsChannels.push({
                channel,
                format: null,
                url: null,
                bytes: 0,
                width: 0,
                height: 0,
                fetchMs: 0,
                decodeMs: 0,
                failedCandidates: [...failed],
                gpu: null,
            });
        }
    }
    if (!byChannel.get('baseColor'))
    {
        const baseColorFailed = statsChannels.find((c) => c.channel === 'baseColor')?.failedCandidates.join(' / ') ?? '';

        throw new Error(`真实 PBR 贴图加载失败（baseColor 无可用候选：${baseColorFailed}）`);
    }
    const formats = new Set(statsChannels.filter((c) => c.format != null).map((c) => c.format as VirtualMeshPbrTextureFormat));
    const format: VirtualMeshPbrTextureLoadStats['format'] = formats.size === 0
        ? 'fallback'
        : (formats.size === 1 ? [...formats][0] : 'mixed');
    const buildTexture = (channel: VirtualMeshPbrChannel, fallbackColor: readonly [number, number, number, number]): Texture =>
    {
        const r = byChannel.get(channel);

        if (r?.gpuTextureData?.directCompressed) return r.gpuTextureData.main;
        if (r?.pixels) return createPixelsTextureData(r.pixels, `PBR_${channel}`, { generateMipmap: true });

        return createSolidPbrTextureData(fallbackColor[0], fallbackColor[1], fallbackColor[2], fallbackColor[3], `PBR_${channel}_fallback`);
    };
    const ormGpu = byChannel.get('orm')?.gpuTextureData ?? null;
    const ormSplit = ormGpu?.ormSeparateChannels && ormGpu.textures.length === 3
        ? { g: ormGpu.textures[1], b: ormGpu.textures[2] }
        : undefined;
    const material: VirtualMeshPbrMaterial = {
        textures: {
            baseColor: buildTexture('baseColor', PBR_FALLBACK_COLORS.baseColor),
            normal: buildTexture('normal', PBR_FALLBACK_COLORS.normal),
            orm: buildTexture('orm', PBR_FALLBACK_COLORS.orm),
            emissive: buildTexture('emissive', PBR_FALLBACK_COLORS.emissive),
        },
        ...(ormSplit ? { ormSplit } : {}),
        baseColorFactor: [1, 1, 1, 1],
        metallicFactor: 1,
        roughnessFactor: 1,
        emissiveStrength: 0.8,
        normalScale: 1,
        occlusionStrength: 1,
        alphaCutoff: 0,
        doubleSided: false,
    };
    const gpuInfos = statsChannels.map((c) => c.gpu).filter((g): g is VirtualMeshPbrChannelGpuInfo => g != null);
    const gpuDirectChannels = gpuInfos.filter((g) => g.directCompressed).length;
    const gpuBytes = gpuInfos.reduce((sum, g) => sum + g.gpuByteLength, 0);
    const decodedRgbaBytes = gpuInfos.reduce((sum, g) => sum + g.decodedRgbaBytes, 0);

    return {
        material,
        stats: {
            format,
            resolution,
            requestedPreference: preference,
            loaded,
            fallback,
            bytes: bytesTotal,
            loadMs: performance.now() - startedAt,
            gpuDirectChannels,
            gpuBytes,
            decodedRgbaBytes,
            channels: statsChannels,
        },
    };
}
