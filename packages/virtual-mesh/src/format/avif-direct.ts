/**
 * VWP1 AVIF 直存运行时解码辅助（#1060 Phase F-B）。
 *
 * AVIF 条目（encoding=4）直接读 blob 区 AVIF 字节，浏览器走现有
 * `createImageBitmap` + Canvas2D → RGBA8 路径，Node 单测可注入 `decodeAvif`；
 * 输出既有的 `Vtc1DecodedTexture` 形状（encoding=RAW_RGBA8）以复用材质/GPU 上传。
 */
import { decodeImagePixelsWithBitmap } from './image-decode';
import { VTC1_ENC_RAW_RGBA8, VTC1_MAGIC, VTC1_MAJOR, VTC1_MINOR } from './vtc1';
import type { Vtc1DecodedTexture } from './vtc1';

/** AVIF 解码元数据（来自 VWP1 TextureTable/manifest）。 */
export interface AvifDecodeMeta
{
    readonly width: number;
    readonly height: number;
    readonly semantic: number;
    readonly colorSpace: number;
}

/** 注入式 AVIF 解码函数（Node 测试/宿主自定义解码器）。 */
export type AvifDecodeFn = (bytes: Uint8Array, meta: AvifDecodeMeta) => Promise<{
    readonly width: number;
    readonly height: number;
    readonly rgba: Uint8Array;
}>;

/** 将 AVIF 解码结果包装为既有 `Vtc1DecodedTexture`（RAW_RGBA8 语义）。 */
export function createSyntheticDecodedTexture(
    meta: AvifDecodeMeta,
    width: number,
    height: number,
    rgba: Uint8Array,
    decodeMs: number,
): Vtc1DecodedTexture
{
    return {
        header: {
            magic: VTC1_MAGIC,
            major: VTC1_MAJOR,
            minor: VTC1_MINOR,
            width,
            height,
            encoding: VTC1_ENC_RAW_RGBA8,
            semantic: meta.semantic,
            colorSpace: meta.colorSpace,
            flags: 0,
            blocksX: Math.ceil(width / 4),
            blocksY: Math.ceil(height / 4),
            payloadBytes: rgba.byteLength,
            rawBytes: rgba.byteLength,
            payloadCrc32: 0,
            rawCrc32: 0,
            headerCrc32: 0,
        },
        width,
        height,
        encoding: VTC1_ENC_RAW_RGBA8,
        semantic: meta.semantic,
        colorSpace: meta.colorSpace,
        rgba,
        decodeMs,
    };
}

/** 失败占位（1×1 品红；不崩溃，统计 failures 由调用方累加）。 */
export function createFallbackAvifDecodedTexture(meta: AvifDecodeMeta): Vtc1DecodedTexture
{
    return createSyntheticDecodedTexture(meta, 1, 1, new Uint8Array([255, 0, 255, 255]), 0);
}

/**
 * 解码 VWP1 AVIF 直存贴图。
 *
 * @param bytes 原始 AVIF 字节
 * @param meta 宽高/语义/色彩空间（宽高必须与解码结果一致）
 * @param options 可注入 `decodeAvif`（Node 单测）；缺省使用浏览器 createImageBitmap 路径
 */
export async function decodeAvifTexture(
    bytes: Uint8Array,
    meta: AvifDecodeMeta,
    options: { readonly decodeAvif?: AvifDecodeFn } = {},
): Promise<Vtc1DecodedTexture>
{
    const t0 = performance.now();
    let decoded: { readonly width: number; readonly height: number; readonly rgba: Uint8Array };

    if (options.decodeAvif)
    {
        decoded = await options.decodeAvif(bytes, meta);
    }
    else
    {
        const pixels = await decodeImagePixelsWithBitmap(bytes, 'image/avif', meta.colorSpace === 0 ? 'srgb' : 'linear');

        decoded = { width: pixels.width, height: pixels.height, rgba: pixels.rgba };
    }
    if (decoded.width !== meta.width || decoded.height !== meta.height)
    {
        throw new Error(`AVIF 解码尺寸 ${decoded.width}x${decoded.height} 与条目 ${meta.width}x${meta.height} 不一致`);
    }
    if (decoded.rgba.byteLength !== meta.width * meta.height * 4)
    {
        throw new Error(`AVIF 解码 RGBA 字节数 ${decoded.rgba.byteLength} 与 ${meta.width}x${meta.height} 不一致`);
    }

    return createSyntheticDecodedTexture(meta, decoded.width, decoded.height, decoded.rgba, performance.now() - t0);
}
