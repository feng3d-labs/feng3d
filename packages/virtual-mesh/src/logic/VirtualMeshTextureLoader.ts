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
    readonly pixels: VirtualMeshTexturePixels;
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
    }[];
}

/** 解析格式尝试顺序（纯函数；未知偏好按 auto；显式格式优先但始终保留回退链） */
export function resolvePbrTextureFormatOrder(preference: unknown): readonly VirtualMeshPbrTextureFormat[]
{
    const text = typeof preference === 'string' ? preference.trim().toLowerCase() : '';

    if (text === 'avif' || text === 'png' || text === 'vtc1') return [text, ...(['avif', 'png', 'vtc1'] as const).filter((f) => f !== text)];

    return ['avif', 'png', 'vtc1'];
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

/** 加载单个 PBR 通道（按候选格式顺序；任一候选成功即返回，全部失败返回 null 并记录失败原因） */
export async function loadPbrTextureChannel(options: {
    readonly baseUrl: string;
    readonly resolution: string;
    readonly preference: unknown;
    readonly channel: VirtualMeshPbrChannel;
    readonly fetchImpl?: typeof fetch;
    readonly decodeImage?: (bytes: Uint8Array, mime: string, colorSpace: 'srgb' | 'linear') => Promise<VirtualMeshTexturePixels>;
}): Promise<{ readonly result: VirtualMeshPbrChannelLoad | null; readonly failed: readonly string[] }>
{
    const fetchImpl = options.fetchImpl ?? (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
    const decodeImage = options.decodeImage ?? decodeImagePixelsWithBitmap;
    const colorSpace = CHANNEL_COLOR_SPACE[options.channel];
    const order = resolvePbrTextureFormatOrder(options.preference);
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
}): Promise<{ readonly material: VirtualMeshPbrMaterial; readonly stats: VirtualMeshPbrTextureLoadStats }>
{
    const startedAt = performance.now();
    const resolution = parsePbrTextureResolution(options.resolution);
    const preference = parsePbrTexturePreference(options.format);
    const channels = options.channels ?? VM_PBR_CHANNELS;
    const pixels: Partial<Record<VirtualMeshPbrChannel, VirtualMeshTexturePixels>> = {};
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
        });

        return { channel, result, failed };
    }));

    for (const { channel, result, failed } of results)
    {
        if (result)
        {
            pixels[channel] = result.pixels;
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
            });
        }
    }
    if (!pixels.baseColor)
    {
        const baseColorFailed = statsChannels.find((c) => c.channel === 'baseColor')?.failedCandidates.join(' / ') ?? '';

        throw new Error(`真实 PBR 贴图加载失败（baseColor 无可用候选：${baseColorFailed}）`);
    }
    const formats = new Set(statsChannels.filter((c) => c.format != null).map((c) => c.format as VirtualMeshPbrTextureFormat));
    const format: VirtualMeshPbrTextureLoadStats['format'] = formats.size === 0
        ? 'fallback'
        : (formats.size === 1 ? [...formats][0] : 'mixed');

    return {
        material: createPbrMaterialFromPixels(pixels),
        stats: {
            format,
            resolution,
            requestedPreference: preference,
            loaded,
            fallback,
            bytes: bytesTotal,
            loadMs: performance.now() - startedAt,
            channels: statsChannels,
        },
    };
}
