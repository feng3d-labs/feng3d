/**
 * VTC1 纹理上传 WebGPU 辅助（feng3d 原创 MIT）。
 *
 * 两条路径：
 * - 直传压缩：encoding=BC1 且设备支持 `texture-compression-bc` feature 时，直接以
 *   `bc1-rgba-unorm`（或 `-srgb`）上传块数据，省去 CPU 解码与 RGBA8 显存放大；
 * - CPU 解码回退：其余情况（无 BC feature / BC5 / BC4x3 / RAW）解码为 canonical RGBA8，
 *   以 `rgba8unorm`（或 `-srgb`）上传，保证 GPU 格式兼容性不依赖可选 feature。
 *
 * 上传时行数据按 256 B 对齐拷贝（writeTexture/copy 兼容性），返回的纹理默认
 * `TEXTURE_BINDING | COPY_DST`，调用方用 `dispose()` 释放。
 */
import {
    VTC1_COLOR_SRGB,
    VTC1_ENC_BC1_RGB,
    decodeVtc1,
    parseVtc1Header,
    type Vtc1Header,
} from '../format/vtc1';

export interface Vtc1GpuTexture
{
    readonly texture: GPUTexture;
    readonly format: GPUTextureFormat;
    readonly width: number;
    readonly height: number;
    readonly header: Vtc1Header;
    /** true = 直接上传 GPU 压缩块（未做 CPU 解码）；false = CPU 解码为 RGBA8 上传 */
    readonly directCompressed: boolean;
    readonly uploadMs: number;
    readonly decodedRgbaBytes: number;
    readonly dispose: () => void;
}

export interface UploadVtc1Options
{
    readonly label?: string;
    /** 默认 true；设为 false 可强制走 CPU 解码 RGBA8 上传（便于对照） */
    readonly preferCompressedGpuFormat?: boolean;
    readonly usage?: GPUTextureUsageFlags;
}

function padRowsTo256(src: Uint8Array, rowBytes: number, rows: number): { data: Uint8Array; paddedRowBytes: number }
{
    const paddedRowBytes = Math.ceil(rowBytes / 256) * 256;

    if (paddedRowBytes === rowBytes && rows === 1)
    {
        return { data: src, paddedRowBytes };
    }
    if (paddedRowBytes === rowBytes)
    {
        return { data: src, paddedRowBytes };
    }
    const out = new Uint8Array(paddedRowBytes * rows);

    for (let y = 0; y < rows; y++) out.set(src.subarray(y * rowBytes, (y + 1) * rowBytes), y * paddedRowBytes);

    return { data: out, paddedRowBytes };
}

/**
 * 解码/上传 VTC1 纹理为 GPUTexture。
 *
 * @param device WebGPU 设备
 * @param bytes 完整 VTC1 字节
 * @param options 可选标签/直传开关/usage
 */
export function uploadVtc1ToGpuTexture(device: GPUDevice, bytes: Uint8Array, options: UploadVtc1Options = {}): Vtc1GpuTexture
{
    const t0 = performance.now();
    const header = parseVtc1Header(bytes);
    const preferCompressed = options.preferCompressedGpuFormat ?? true;
    const usage = options.usage ?? (GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST);
    const isSrgb = header.colorSpace === VTC1_COLOR_SRGB;
    const canDirectBc1 = header.encoding === VTC1_ENC_BC1_RGB && preferCompressed && device.features.has('texture-compression-bc');

    if (canDirectBc1)
    {
        const format: GPUTextureFormat = isSrgb ? 'bc1-rgba-unorm-srgb' : 'bc1-rgba-unorm';
        const texture = device.createTexture({
            label: options.label ?? 'Vtc1Texture',
            size: { width: header.width, height: header.height, depthOrArrayLayers: 1 },
            format,
            mipLevelCount: 1,
            usage,
        });
        const payload = bytes.subarray(64);
        const rowBytes = header.blocksX * 8;
        const { data, paddedRowBytes } = padRowsTo256(payload, rowBytes, header.blocksY);

        device.queue.writeTexture(
            { texture },
            data,
            { bytesPerRow: paddedRowBytes, rowsPerImage: header.blocksY },
            { width: header.width, height: header.height, depthOrArrayLayers: 1 },
        );

        return {
            texture,
            format,
            width: header.width,
            height: header.height,
            header,
            directCompressed: true,
            uploadMs: performance.now() - t0,
            decodedRgbaBytes: 0,
            dispose: () => texture.destroy(),
        };
    }

    const decoded = decodeVtc1(bytes);
    const format: GPUTextureFormat = isSrgb ? 'rgba8unorm-srgb' : 'rgba8unorm';
    const texture = device.createTexture({
        label: options.label ?? 'Vtc1Texture',
        size: { width: decoded.width, height: decoded.height, depthOrArrayLayers: 1 },
        format,
        mipLevelCount: 1,
        usage,
    });
    const rowBytes = decoded.width * 4;
    const { data, paddedRowBytes } = padRowsTo256(decoded.rgba, rowBytes, decoded.height);

    device.queue.writeTexture(
        { texture },
        data,
        { bytesPerRow: paddedRowBytes, rowsPerImage: decoded.height },
        { width: decoded.width, height: decoded.height, depthOrArrayLayers: 1 },
    );

    return {
        texture,
        format,
        width: decoded.width,
        height: decoded.height,
        header,
        directCompressed: false,
        uploadMs: performance.now() - t0,
        decodedRgbaBytes: decoded.rgba.byteLength,
        dispose: () => texture.destroy(),
    };
}
