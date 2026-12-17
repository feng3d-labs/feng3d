/**
 * 浏览器图像解码辅助（feng3d 原创 MIT；核心冲刺 E2）。
 *
 * 从 `VirtualMeshTextureLoader.ts` 拆出以便主线程与贴图 Worker 共用：
 * `createImageBitmap(blob, { colorSpaceConversion: 'none' })` + Canvas2D `getImageData` → RGBA8。
 * 不依赖 DOM 类型（Worker 内使用 OffscreenCanvas；主线程二者皆可）。
 */

/** 解码后的 RGBA8 贴图像素（sRGB/linear 标记决定上传纹理格式） */
export interface ImagePixels
{
    readonly width: number;
    readonly height: number;
    readonly rgba: Uint8Array;
    readonly colorSpace: 'srgb' | 'linear';
}

/** 浏览器默认图像解码器：Blob → createImageBitmap（`colorSpaceConversion:'none'` 保持原始字节）→ RGBA8 */
export async function decodeImagePixelsWithBitmap(
    bytes: Uint8Array,
    mime: string,
    colorSpace: 'srgb' | 'linear',
): Promise<ImagePixels>
{
    const createBitmap = (globalThis as unknown as {
        createImageBitmap?: (source: Blob, options?: { colorSpaceConversion?: string }) => Promise<ImageBitmap>;
    }).createImageBitmap;

    if (typeof createBitmap !== 'function') throw new Error('当前环境无 createImageBitmap，无法解码 AVIF/PNG 贴图');
    const blob = new Blob([bytes as unknown as BlobPart], { type: mime });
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
