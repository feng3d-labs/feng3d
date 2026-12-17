/**
 * VTC1 纹理上传 WebGPU 辅助（feng3d 原创 MIT；#1060 Phase B 基础，Phase C 扩展 BC5/BC4x3 直传与 mip 链）。
 *
 * 两条路径：
 * - 直传压缩：设备支持 `texture-compression-bc` feature 且 `preferCompressedGpuFormat !== false` 时：
 *   - `BC1_RGB` → `bc1-rgba-unorm(-srgb)`（1 张纹理，level 0 原始块直传）；
 *   - `BC5_RG` → `bc5-rg-unorm`（1 张纹理，采样 `.rg`；normal 语义时由着色器重建 Z，`requiresNormalReconstructZ=true`）；
 *   - `BC4X3_RGB` → 3 张 `bc4-r-unorm`（R/G/B 各一张，`textures.length=3`，`texture` 为主通道 R）；
 *   - `RAW_RGBA8` 不做块压缩，走 RGBA8 上传（无 CPU 解码重编码，仅 CRC 校验）。
 * - CPU 解码回退：无 BC feature / 关闭直传 / RAW 时解码为 canonical RGBA8，以 `rgba8unorm(-srgb)` 上传。
 *
 * mip 链：默认 `generateMipmaps: true` 生成完整 mip 链（`floor(log2(max(w,h)))+1` 层）并逐层上传：
 * - 直传 BC：level 0 复用原始 VTC1 payload（逐字节不变），level ≥1 在 CPU 侧按同一 encoding 重新块编码；
 * - RGBA8 回退：CPU box-filter 下采样后上传（sRGB 线性平均 / normal 向量平均）。
 * WebGPU 不能对 BC 纹理执行 compute mipmap 生成，因此统一在 CPU 侧准备各层数据后逐层 `writeTexture`。
 *
 * 上传时每层行数据按 256 B 对齐（writeTexture 对压缩格式/多行要求多行 256 B 对齐），返回的纹理默认
 * `TEXTURE_BINDING | COPY_DST`，调用方用 `dispose()` 释放（BC4x3 会销毁全部 3 张纹理）。
 */
import {
    VTC1_COLOR_SRGB,
    VTC1_ENC_BC1_RGB,
    VTC1_ENC_BC4X3_RGB,
    VTC1_ENC_BC5_RG,
    VTC1_HEADER_BYTES,
    VTC1_SEM_NORMAL,
    decodeVtc1,
    parseVtc1Header,
    type Vtc1Header,
} from '../format/vtc1';
import {
    computeVtc1GpuByteLength,
    computeVtc1LevelGpuBytes,
    downsampleRgba8,
    fullMipLevelCount,
    generateVtc1MipChain,
} from '../format/vtc1-mip';

/** GPU 上传格式解析结果（纯函数，不依赖 WebGPU 全局）。 */
export interface Vtc1GpuFormatResolution
{
    /** true = 直传 GPU 压缩块（未做 CPU 解码）；false = CPU 解码 RGBA8 或 RAW 直传 */
    readonly directCompressed: boolean;
    /** 主纹理格式（= channelFormats[0]） */
    readonly format: GPUTextureFormat;
    /** 每个通道纹理的格式（BC4x3 = 3×bc4-r-unorm；其余 1 项） */
    readonly channelFormats: readonly GPUTextureFormat[];
    /** 逻辑通道数：BC1/RAW=4，BC5=2，BC4x3=3 */
    readonly channelCount: number;
    /** BC5 直传且 semantic=normal 时需要着色器按 `nz=sqrt(1-nx²-ny²)` 重建 Z */
    readonly requiresNormalReconstructZ: boolean;
    /** 是否使用硬件 BC 压缩格式 */
    readonly compressed: boolean;
}

export interface Vtc1GpuFormatOptions
{
    /** 默认 true；false 强制 RGBA8（便于对照/无 BC 兼容） */
    readonly preferCompressedGpuFormat?: boolean;
    /** 设备是否支持 `texture-compression-bc`（默认 false） */
    readonly hasBcFeature?: boolean;
}

/**
 * 解析 VTC1 在 GPU 上的上传格式（纯函数；不创建纹理）。
 *
 * @param header 已解析 VTC1 头
 * @param options 直传开关与设备 BC 支持
 */
export function resolveVtc1GpuFormat(header: Vtc1Header, options: Vtc1GpuFormatOptions = {}): Vtc1GpuFormatResolution
{
    const preferCompressed = options.preferCompressedGpuFormat ?? true;
    const hasBc = options.hasBcFeature === true;
    const isSrgb = header.colorSpace === VTC1_COLOR_SRGB;
    const rgbaFormat: GPUTextureFormat = isSrgb ? 'rgba8unorm-srgb' : 'rgba8unorm';

    if (preferCompressed && hasBc)
    {
        if (header.encoding === VTC1_ENC_BC1_RGB)
        {
            const format: GPUTextureFormat = isSrgb ? 'bc1-rgba-unorm-srgb' : 'bc1-rgba-unorm';

            return {
                directCompressed: true,
                format,
                channelFormats: [format],
                channelCount: 4,
                requiresNormalReconstructZ: false,
                compressed: true,
            };
        }
        if (header.encoding === VTC1_ENC_BC5_RG)
        {
            return {
                directCompressed: true,
                format: 'bc5-rg-unorm',
                channelFormats: ['bc5-rg-unorm'],
                channelCount: 2,
                requiresNormalReconstructZ: header.semantic === VTC1_SEM_NORMAL,
                compressed: true,
            };
        }
        if (header.encoding === VTC1_ENC_BC4X3_RGB)
        {
            return {
                directCompressed: true,
                format: 'bc4-r-unorm',
                channelFormats: ['bc4-r-unorm', 'bc4-r-unorm', 'bc4-r-unorm'],
                channelCount: 3,
                requiresNormalReconstructZ: false,
                compressed: true,
            };
        }
        // RAW_RGBA8：无需块压缩，直接以 RGBA8 上传（仍走校验与 mip 生成）
        return {
            directCompressed: false,
            format: rgbaFormat,
            channelFormats: [rgbaFormat],
            channelCount: 4,
            requiresNormalReconstructZ: false,
            compressed: false,
        };
    }

    return {
        directCompressed: false,
        format: rgbaFormat,
        channelFormats: [rgbaFormat],
        channelCount: 4,
        requiresNormalReconstructZ: false,
        compressed: false,
    };
}

/** 可选的 mip 链上限（1..完整链；默认完整链）。 */
export const VTC1_GPU_MAX_MIP_LEVELS = 16;

export interface Vtc1GpuTexture
{
    /** 主纹理（BC4x3 时为 R 通道纹理；其余为唯一纹理） */
    readonly texture: GPUTexture;
    /** 全部创建的纹理（BC4x3 = [R,G,B]；BC1/BC5/RGBA8 = [texture]） */
    readonly textures: readonly GPUTexture[];
    readonly format: GPUTextureFormat;
    readonly formats: readonly GPUTextureFormat[];
    readonly width: number;
    readonly height: number;
    readonly header: Vtc1Header;
    /** true = 直接上传 GPU 压缩块（未做 CPU 解码）；false = CPU 解码为 RGBA8（或 RAW 直传） */
    readonly directCompressed: boolean;
    /** 直传 BC5 且 semantic=normal：采样 `.rg` 后需按公式重建 Z */
    readonly requiresNormalReconstructZ: boolean;
    readonly mipLevelCount: number;
    /** 是否生成了 mip 链（mipLevelCount > 1） */
    readonly mipGenerated: boolean;
    /** level 0 显存字节（按 GPU 格式计） */
    readonly baseGpuBytes: number;
    /** 完整 mip 链显存字节（直传按 BC 块计；回退按 RGBA8 计） */
    readonly gpuByteLength: number;
    readonly uploadMs: number;
    /** CPU 侧 mip 生成/重编码耗时（ms） */
    readonly mipMs: number;
    /** CPU 回退路径解码后的 base RGBA8 字节数（直传为 0） */
    readonly decodedRgbaBytes: number;
    readonly dispose: () => void;
}

export interface UploadVtc1Options
{
    readonly label?: string;
    /** 默认 true；设为 false 可强制走 CPU 解码 RGBA8 上传（便于对照） */
    readonly preferCompressedGpuFormat?: boolean;
    readonly usage?: GPUTextureUsageFlags;
    /** 默认 true：生成并上传完整 mip 链；false 仅 level 0 */
    readonly generateMipmaps?: boolean;
    /** 可选 mip 层数上限（1..full；与 generateMipmaps=false 同时出现时以 1 为准） */
    readonly mipLevels?: number;
}

function padRowsTo256(src: Uint8Array, rowBytes: number, rows: number): { data: Uint8Array; paddedRowBytes: number }
{
    const paddedRowBytes = Math.ceil(rowBytes / 256) * 256;

    if (paddedRowBytes === rowBytes)
    {
        return { data: src, paddedRowBytes };
    }
    const out = new Uint8Array(paddedRowBytes * rows);

    for (let y = 0; y < rows; y++) out.set(src.subarray(y * rowBytes, (y + 1) * rowBytes), y * paddedRowBytes);

    return { data: out, paddedRowBytes };
}

function uploadCompressedLevel(
    device: GPUDevice,
    texture: GPUTexture,
    mipLevel: number,
    width: number,
    height: number,
    blocksX: number,
    blocksY: number,
    blockBytes: number,
    payload: Uint8Array,
): void
{
    const rowBytes = blocksX * blockBytes;
    const { data, paddedRowBytes } = padRowsTo256(payload, rowBytes, blocksY);
    // WebGPU 压缩格式 writeTexture 要求 copySize 宽高为块尺寸（4）整数倍；小于 4 的 mip 按块向上对齐
    const alignedWidth = Math.ceil(width / 4) * 4;
    const alignedHeight = Math.ceil(height / 4) * 4;

    device.queue.writeTexture(
        { texture, mipLevel },
        data,
        { bytesPerRow: paddedRowBytes, rowsPerImage: blocksY },
        { width: alignedWidth, height: alignedHeight, depthOrArrayLayers: 1 },
    );
}

function uploadRgba8Level(
    device: GPUDevice,
    texture: GPUTexture,
    mipLevel: number,
    width: number,
    height: number,
    rgba: Uint8Array,
): void
{
    const rowBytes = width * 4;
    const { data, paddedRowBytes } = padRowsTo256(rgba, rowBytes, height);

    device.queue.writeTexture(
        { texture, mipLevel },
        data,
        { bytesPerRow: paddedRowBytes, rowsPerImage: height },
        { width, height, depthOrArrayLayers: 1 },
    );
}

/**
 * 解码/上传 VTC1 纹理为 GPUTexture（支持 BC1/BC5/BC4x3 直传、mip 链与无 BC 回退）。
 *
 * @param device WebGPU 设备
 * @param bytes 完整 VTC1 字节
 * @param options 可选标签/直传开关/usage/mip 开关
 */
export function uploadVtc1ToGpuTexture(device: GPUDevice, bytes: Uint8Array, options: UploadVtc1Options = {}): Vtc1GpuTexture
{
    const t0 = performance.now();
    const header = parseVtc1Header(bytes);
    const preferCompressed = options.preferCompressedGpuFormat ?? true;
    const usage = options.usage ?? (GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST);
    const hasBc = typeof device.features?.has === 'function' && device.features.has('texture-compression-bc');
    const resolution = resolveVtc1GpuFormat(header, { preferCompressedGpuFormat: preferCompressed, hasBcFeature: hasBc });
    const fullMips = fullMipLevelCount(header.width, header.height);
    const requestedMips = options.generateMipmaps === false ? 1 : Math.min(options.mipLevels ?? fullMips, fullMips, VTC1_GPU_MAX_MIP_LEVELS);
    const mipCount = Math.max(1, requestedMips);
    const label = options.label ?? 'Vtc1Texture';

    if (resolution.directCompressed)
    {
        const tMip = performance.now();
        const chain = mipCount > 1 ? generateVtc1MipChain(bytes, { maxMipLevels: mipCount }) : null;
        const mipMs = performance.now() - tMip;
        const textures: GPUTexture[] = [];
        const channelFormats = resolution.channelFormats;

        for (let c = 0; c < channelFormats.length; c++)
        {
            textures.push(device.createTexture({
                label: channelFormats.length > 1 ? `${label}_${c}` : label,
                size: { width: header.width, height: header.height, depthOrArrayLayers: 1 },
                format: channelFormats[c],
                mipLevelCount: mipCount,
                usage,
            }));
        }
        const blockBytes = header.encoding === VTC1_ENC_BC1_RGB ? 8 : header.encoding === VTC1_ENC_BC5_RG ? 16 : 24;

        for (let level = 0; level < mipCount; level++)
        {
            const mip = chain ? chain.levels[level] : {
                level: 0,
                width: header.width,
                height: header.height,
                blocksX: header.blocksX,
                blocksY: header.blocksY,
                payload: bytes.subarray(VTC1_HEADER_BYTES),
                payloadBytes: header.payloadBytes,
            };

            if (resolution.channelFormats.length === 1)
            {
                uploadCompressedLevel(device, textures[0], level, mip.width, mip.height, mip.blocksX, mip.blocksY, blockBytes, mip.payload);
            }
            else
            {
                // BC4X3：每块 24 B = 3 个 8 B BC4 块（R/G/B）；按通道拆分到 3 张 bc4-r-unorm 的对应 mip
                const blocks = mip.blocksX * mip.blocksY;

                for (let c = 0; c < 3; c++)
                {
                    const out = new Uint8Array(blocks * 8);

                    for (let b = 0; b < blocks; b++) out.set(mip.payload.subarray(b * 24 + c * 8, b * 24 + c * 8 + 8), b * 8);
                    uploadCompressedLevel(device, textures[c], level, mip.width, mip.height, mip.blocksX, mip.blocksY, 8, out);
                }
            }
        }
        const baseGpuBytes = computeVtc1LevelGpuBytes(header.encoding, header.width, header.height);

        return {
            texture: textures[0],
            textures,
            format: resolution.format,
            formats: channelFormats,
            width: header.width,
            height: header.height,
            header,
            directCompressed: true,
            requiresNormalReconstructZ: resolution.requiresNormalReconstructZ,
            mipLevelCount: mipCount,
            mipGenerated: mipCount > 1,
            baseGpuBytes,
            gpuByteLength: computeVtc1GpuByteLength(header.encoding, header.width, header.height, mipCount),
            uploadMs: performance.now() - t0,
            mipMs,
            decodedRgbaBytes: 0,
            dispose: () => { for (const t of textures) t.destroy(); },
        };
    }

    // CPU 解码回退（RGBA8；RAW 也走此路径以校验 payload CRC 并生成 mip）
    const decoded = decodeVtc1(bytes);
    const tMip = performance.now();
    const mipData: Array<{ width: number; height: number; rgba: Uint8Array }> = [{ width: decoded.width, height: decoded.height, rgba: decoded.rgba }];
    const srgb = decoded.colorSpace === VTC1_COLOR_SRGB;
    const normalAware = decoded.semantic === VTC1_SEM_NORMAL;

    for (let level = 1; level < mipCount; level++)
    {
        const prev = mipData[level - 1];
        const nextWidth = Math.max(1, prev.width >> 1);
        const nextHeight = Math.max(1, prev.height >> 1);

        mipData.push({
            width: nextWidth,
            height: nextHeight,
            rgba: downsampleRgba8(prev.rgba, prev.width, prev.height, nextWidth, nextHeight, { srgb, normalAware }),
        });
    }
    const mipMs = performance.now() - tMip;
    const texture = device.createTexture({
        label,
        size: { width: decoded.width, height: decoded.height, depthOrArrayLayers: 1 },
        format: resolution.format,
        mipLevelCount: mipCount,
        usage,
    });

    for (let level = 0; level < mipCount; level++)
    {
        const m = mipData[level];

        uploadRgba8Level(device, texture, level, m.width, m.height, m.rgba);
    }
    const baseGpuBytes = decoded.width * decoded.height * 4;
    const gpuByteLength = mipData.reduce((sum, m) => sum + m.width * m.height * 4, 0);

    return {
        texture,
        textures: [texture],
        format: resolution.format,
        formats: [resolution.format],
        width: decoded.width,
        height: decoded.height,
        header,
        directCompressed: false,
        requiresNormalReconstructZ: false,
        mipLevelCount: mipCount,
        mipGenerated: mipCount > 1,
        baseGpuBytes,
        gpuByteLength,
        uploadMs: performance.now() - t0,
        mipMs,
        decodedRgbaBytes: decoded.rgba.byteLength,
        dispose: () => texture.destroy(),
    };
}
