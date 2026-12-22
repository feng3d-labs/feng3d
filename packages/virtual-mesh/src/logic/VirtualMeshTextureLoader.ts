/**
 * 真实/照片级 PBR 贴图加载与 AVIF 运行时路径（M2 #1061 核心冲刺 A；核心冲刺 E2 Worker/预生成 mip）。
 *
 * 对齐 VM：浏览器端用 `createImageBitmap(blob, { colorSpaceConversion: 'none' })` 解码 AVIF/PNG/JPEG
 * （Chrome/Safari/Firefox 均内置 AVIF 解码，无需额外 WASM/依赖）；VTC1 走 CPU 解码（`decodeVtc1`）。
 * 默认策略：`auto` = AVIF（体积最小）→ PNG（兼容回退）→ VTC1（零依赖/可 BC 直传回退）；
 * 显式指定 `avif`/`png`/`vtc1` 时优先该格式，失败仍按后续候选回退（示例可切换、默认合理、缺失回退）。
 *
 * 核心冲刺 E2：
 * - VTC1 BC 直传的 mip 重编码默认走贴图 Worker 池（`mipMode: 'auto'|'worker'`，4 通道并行、主线程不阻塞），
 *   或 `mipMode: 'pregen'` 拉取离线预生成的 VTCM sidecar（`<url>.mip`），或 `mipMode: 'sync'` 保留旧同步路径；
 *   Worker/缓存失败自动回退同步重编码，结果逐字节一致（同一 `generateVtc1MipChain`）；
 * - AVIF/PNG 解码可走 Worker 池（`decodeWorkerPool`/默认共享池），VTC1 RGBA8 回退解码同样可走 Worker；
 * - 世界贴图（VWP1 内嵌 VTC1 原始字节）可用 `createPbrMaterialFromVtc1Bytes` 全通道 BC 直传（含 ORM 拆分）。
 *
 * 本模块的 URL/格式解析与材质装配为纯函数（Node 可单测）；`createImageBitmap` 仅在浏览器解码路径使用，
 * 可通过 `decodeImage` 注入替身便于单测。
 */
import type { Texture } from '@feng3d/webgpu';
import {
    VTC1_COLOR_SRGB,
    VTC1_ENC_BC5_RG,
    VTC1_SEM_NORMAL,
    VTC1_SEM_ORM,
    decodeVtc1,
    parseVtc1Header,
    type Vtc1DecodedTexture,
} from '../format/vtc1';
import { decodeImagePixelsWithBitmap, type ImagePixels } from '../format/image-decode';
import {
    fullMipLevelCount,
    generateVtc1MipChain,
    type Vtc1MipChain,
} from '../format/vtc1-mip';
import { parseVtc1MipCache } from '../format/vtc1-mip-cache';
import {
    createVtc1GpuTextureData,
    resolveVtc1GpuFormat,
    type Vtc1GpuTextureData,
    type Vtc1MipSource,
} from '../GPU/texture-upload';
import {
    getSharedTextureWorkerPool,
    type TextureWorkerPool,
} from '../GPU/texture-worker-pool';
import {
    createSolidPbrTextureData,
    createVtc1TextureData,
    PBR_FALLBACK_COLORS,
    type VirtualMeshPbrMaterial,
} from './VirtualMeshPbr';

/** PBR 贴图通道 */
export type VirtualMeshPbrChannel = 'baseColor' | 'normal' | 'orm' | 'emissive';

/** 运行时支持的贴图格式（对齐 VM AVIF 4:4:4 + PNG + VTC1 回退） */
export type VirtualMeshPbrTextureFormat = 'avif' | 'png' | 'vtc1';

/** 示例/运行时格式偏好（`auto` = AVIF → PNG → VTC1） */
export type VirtualMeshPbrTexturePreference = 'auto' | VirtualMeshPbrTextureFormat;

/** 核心冲刺 E2：VTC1 BC mip 准备模式（`auto`/`worker` 走 Worker 池并自动回退同步；`sync` 保留旧路径；`pregen` 先拉离线 VTCM 缓存） */
export type VirtualMeshTextureMipMode = 'auto' | 'worker' | 'sync' | 'pregen';

/** 核心冲刺 E2：单通道 mip 来源 */
export type VirtualMeshTextureMipSource = Vtc1MipSource;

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
export type VirtualMeshTexturePixels = ImagePixels;

export { decodeImagePixelsWithBitmap };

/** 核心冲刺 E2：单通道使用的贴图 Worker/缓存准备明细 */
export interface VirtualMeshPbrChannelMipInfo
{
    readonly mipSource: VirtualMeshTextureMipSource;
    readonly mipMs: number;
    /** 预生成 VTCM sidecar 命中字节（未命中为 0） */
    readonly pregenBytes: number;
    /** 预生成 sidecar 尝试但不可用/校验失败/404 */
    readonly pregenMiss: boolean;
    /** Worker 内 mip 重编码耗时（ms，worker 来源时有效） */
    readonly mipWorkerMs: number;
    /** 派发→返回往返耗时（ms，worker 来源时有效） */
    readonly mipRoundTripMs: number;
    /** 主线程同步重编码阻塞耗时（ms，sync/主线程回退时有效） */
    readonly mipMainThreadMs: number;
    /** 同步回退次数（Worker/缓存不可用或失败时记 1） */
    readonly syncFallback: boolean;
    readonly decodeSource: 'worker' | 'main' | 'none';
    readonly decodeWorkerMs: number;
    readonly decodeMainThreadMs: number;
}

/** 单通道 GPU 纹理信息（核心冲刺 C 起；E2 增补 mipSource/mipMs） */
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
    /** 核心冲刺 E2：mip 来源（worker/pregen/sync/engine/none） */
    readonly mipSource: VirtualMeshTextureMipSource;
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
    /** 核心冲刺 E2：mip/解码来源明细 */
    readonly mipInfo: VirtualMeshPbrChannelMipInfo;
    /** #212：VTC1 头部 encoding/semantic（仅 VTC1 通道；用于识别 ORM Cb-null 2 通道固定金属度） */
    readonly vtc1Encoding?: number;
    readonly vtc1Semantic?: number;
}

/** 核心冲刺 E2：贴图加载 mip 汇总统计 */
export interface VirtualMeshTextureMipStats
{
    readonly mode: VirtualMeshTextureMipMode;
    /** Worker 完成的 mip 重编码任务数（通道数） */
    readonly workerJobs: number;
    readonly pregenHits: number;
    readonly pregenBytes: number;
    readonly pregenMisses: number;
    /** 同步重编码回退次数（含显式 sync 模式） */
    readonly syncFallbacks: number;
    /** Worker 内 mip 重编码累计耗时（ms） */
    readonly workerMs: number;
    /** 主线程被 mip 重编码阻塞累计耗时（ms；worker/pregen 命中时为 0） */
    readonly mainThreadBlockMs: number;
    readonly perChannel: readonly {
        readonly channel: VirtualMeshPbrChannel;
        readonly mipSource: VirtualMeshTextureMipSource;
        readonly mipMs: number;
        readonly pregenBytes: number;
        readonly pregenMiss: boolean;
    }[];
}

/** 核心冲刺 E2：贴图解码 Worker 汇总统计 */
export interface VirtualMeshTextureDecodeStats
{
    readonly workerJobs: number;
    readonly mainJobs: number;
    readonly workerMs: number;
    readonly mainThreadBlockMs: number;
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
    /** 核心冲刺 E2：mip 准备汇总（Worker/离线缓存/同步） */
    readonly mip: VirtualMeshTextureMipStats;
    /** 核心冲刺 E2：解码 Worker 汇总 */
    readonly decode: VirtualMeshTextureDecodeStats;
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
        readonly mipInfo: VirtualMeshPbrChannelMipInfo | null;
    }[];
}

/**
 * 解析 mip 模式参数（纯函数；未知/空回退 `auto`）。
 *
 * `auto`/`worker` 走 Worker 池（无 Worker 环境自动同步）；`sync` 强制同步；`pregen` 先拉 `<url>.mip` VTCM 缓存。
 */
export function parsePbrTextureMipMode(value: unknown): VirtualMeshTextureMipMode
{
    const text = typeof value === 'string' ? value.trim().toLowerCase() : '';

    return text === 'worker' || text === 'sync' || text === 'pregen' ? text : 'auto';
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
    options: { readonly generateMipmap?: boolean; readonly reuseBuffer?: boolean } = {},
): Texture
{
    const width = pixels.width;
    const height = pixels.height;
    const format = pixels.colorSpace === 'srgb' ? 'rgba8unorm-srgb' : 'rgba8unorm';
    let data: Uint8Array;

    if (options.reuseBuffer === true)
    {
        // 调用方保证 pixels.rgba 为独占缓冲（例如 Worker Transferable 返回/刚解码的结果），避免 2K 通道再拷贝 16 MiB
        data = pixels.rgba;
    }
    else
    {
        data = new Uint8Array(pixels.rgba.byteLength);
        data.set(pixels.rgba);
    }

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
        mipSource: levels > 1 ? 'engine' : 'none',
        decodedRgbaBytes: width * height * 4,
    };
}

/** 核心冲刺 E2：VTC1 贴图准备选项（URL 加载/世界贴图共用） */
export interface PrepareVtc1TextureOptions
{
    /** 默认 true：设备支持 BC 时直传 BC 块 + mip 链（不经 RGBA8 GPU 纹理） */
    readonly preferCompressedGpuFormat?: boolean;
    /** 设备是否支持 `texture-compression-bc`（默认 false → VTC1 走 RGBA8 回退） */
    readonly hasBcFeature?: boolean;
    /** mip 准备模式（默认 auto） */
    readonly mipMode?: VirtualMeshTextureMipMode;
    /** 显式贴图 Worker 池（测试注入/共享）；给定 `null` 强制主线程；缺省用懒加载共享池（环境有 Worker 时） */
    readonly mipWorkerPool?: TextureWorkerPool | null;
    /** pregen 模式的 VTCM sidecar URL（缺省 `<vtc1Url>.mip`；无 vtc1Url 时不尝试） */
    readonly mipCacheUrl?: string | null;
    /** #1060-A：pregen 模式的内嵌 VTCM 字节（VWP1 世界贴图内嵌 mip 缓存；优先于 URL，校验失败回退） */
    readonly mipCacheBytes?: Uint8Array | null;
    /** pregen sidecar fetch 注入（测试用；缺省全局 fetch） */
    readonly mipCacheFetch?: typeof fetch;
    /** 解码 Worker 池（图像 AVIF/PNG 与 VTC1 RGBA8 回退解码）；缺省共享池 */
    readonly decodeWorkerPool?: TextureWorkerPool | null;
    /** 默认 true：无自定义 decodeImage 时允许用贴图 Worker 解码图像/VTC1 */
    readonly useDecodeWorker?: boolean;
    readonly label?: string;
    /** 单通道覆盖：normal 语义按向量平均（缺省按 VTC1 semantic） */
}

/** 核心冲刺 E2：VTC1 贴图异步准备结果（BC 直传或 RGBA8 回退） */
export interface PreparedVtc1Texture
{
    readonly gpuTextureData: Vtc1GpuTextureData | null;
    readonly pixels: VirtualMeshTexturePixels | null;
    readonly gpu: VirtualMeshPbrChannelGpuInfo;
    readonly mipInfo: VirtualMeshPbrChannelMipInfo;
    readonly decodeMs: number;
}

function resolveMipWorkerPool(
    explicit: TextureWorkerPool | null | undefined,
    mode: VirtualMeshTextureMipMode,
): TextureWorkerPool | null
{
    if (explicit !== undefined) return explicit;
    if (mode === 'sync') return null;
    if (typeof Worker === 'undefined') return null;

    return getSharedTextureWorkerPool();
}

function resolveDecodeWorkerPool(
    explicit: TextureWorkerPool | null | undefined,
    useDecodeWorker: boolean,
): TextureWorkerPool | null
{
    if (explicit !== undefined) return explicit;
    if (!useDecodeWorker) return null;
    if (typeof Worker === 'undefined') return null;

    return getSharedTextureWorkerPool();
}

/**
 * 核心冲刺 E2：带 Worker 回退的 VTC1 解码（世界/流式贴图共用）。
 *
 * 有可用 Worker 池时在 Worker 内解码并 Transferable 返回 RGBA8；否则/失败回退主线程 `decodeVtc1`。
 */
export async function decodeVtc1WithWorkerPool(
    bytes: Uint8Array,
    options: { readonly decodeWorkerPool?: TextureWorkerPool | null; readonly useDecodeWorker?: boolean } = {},
): Promise<{
    readonly decoded: Vtc1DecodedTexture;
    readonly source: 'worker' | 'main';
    readonly workerMs: number;
    readonly mainThreadMs: number;
}>
{
    const pool = resolveDecodeWorkerPool(options.decodeWorkerPool, options.useDecodeWorker !== false);

    if (pool)
    {
        try
        {
            const res = await pool.decodeVtc1(bytes);

            return {
                decoded: res.decoded,
                source: res.source,
                workerMs: res.source === 'worker' ? res.workerMs : 0,
                mainThreadMs: res.source === 'main' ? res.roundTripMs : 0,
            };
        }
        catch
        {
            // 回退主线程
        }
    }
    const t0 = performance.now();
    const decoded = decodeVtc1(bytes);

    return { decoded, source: 'main', workerMs: 0, mainThreadMs: performance.now() - t0 };
}

async function tryFetchPregenChain(
    sourceBytes: Uint8Array,
    cacheUrl: string,
    fetchImpl: typeof fetch,
): Promise<{ chain: Vtc1MipChain; bytes: number } | null>
{
    try
    {
        const response = await fetchImpl(cacheUrl, { cache: 'no-store' });

        if (!response.ok) return null;
        const cacheBytes = new Uint8Array(await response.arrayBuffer());

        if (cacheBytes.byteLength === 0) return null;

        return { chain: parseVtc1MipCache(cacheBytes, sourceBytes), bytes: cacheBytes.byteLength };
    }
    catch
    {
        return null;
    }
}

/**
 * 核心冲刺 E2：异步准备 VTC1 贴图为 GPU 数据对象（BC 直传 + Worker/预生成 mip；无 BC 回退 RGBA8）。
 *
 * 同一实现被 `loadPbrTextureChannel`（真实素材 URL 路径）与 `createPbrMaterialFromVtc1Bytes`（VWP1 世界贴图）复用。
 * 保证：Worker/pregen/sync 三种 mip 生成结果逐字节一致（同一 `generateVtc1MipChain`）；失败自动回退同步/解码。
 */
export async function prepareVtc1Texture(
    bytes: Uint8Array,
    options: PrepareVtc1TextureOptions = {},
): Promise<PreparedVtc1Texture>
{
    const label = options.label ?? 'Vtc1Texture';
    const header = parseVtc1Header(bytes);
    const preferCompressed = options.preferCompressedGpuFormat ?? true;
    const resolution = resolveVtc1GpuFormat(header, { preferCompressedGpuFormat: preferCompressed, hasBcFeature: options.hasBcFeature === true });
    const fullMips = fullMipLevelCount(header.width, header.height);
    const mipMode = options.mipMode ?? 'auto';

    if (resolution.directCompressed)
    {
        let chain: Vtc1MipChain | null = null;
        let mipSource: Vtc1MipSource = 'none';
        let pregenBytes = 0;
        let pregenMiss = false;
        let mipWorkerMs = 0;
        let mipRoundTripMs = 0;
        let mipMainThreadMs = 0;
        let syncFallback = false;

        if (fullMips > 1)
        {
            if (mipMode === 'pregen' || (mipMode === 'auto' && options.mipCacheBytes && options.mipCacheBytes.byteLength > 0))
            {
                // #1060-A：优先使用 VWP1 内嵌 VTCM 字节（不经网络；与源 VTC1 校验绑定）
                if (options.mipCacheBytes && options.mipCacheBytes.byteLength > 0)
                {
                    try
                    {
                        chain = parseVtc1MipCache(options.mipCacheBytes, bytes);
                        mipSource = 'pregen';
                        pregenBytes = options.mipCacheBytes.byteLength;
                    }
                    catch
                    {
                        chain = null;
                    }
                }
                if (!chain && mipMode === 'pregen' && options.mipCacheUrl)
                {
                    const fetchImpl = options.mipCacheFetch ?? (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
                    const fetched = fetchImpl ? await tryFetchPregenChain(bytes, options.mipCacheUrl, fetchImpl) : null;

                    if (fetched)
                    {
                        chain = fetched.chain;
                        mipSource = 'pregen';
                        pregenBytes = fetched.bytes;
                    }
                }
                if (!chain && mipMode === 'pregen') pregenMiss = true;
            }
            if (!chain && mipMode !== 'sync')
            {
                const pool = resolveMipWorkerPool(options.mipWorkerPool, mipMode);

                if (pool)
                {
                    try
                    {
                        const result = await pool.mipChain(bytes, {
                            maxMipLevels: fullMips,
                            normalAware: header.semantic === VTC1_SEM_NORMAL,
                        });

                        chain = result.chain;
                        if (result.source === 'worker')
                        {
                            mipSource = 'worker';
                            mipWorkerMs = result.workerMs;
                            mipRoundTripMs = result.roundTripMs;
                        }
                        else
                        {
                            mipSource = 'sync';
                            mipMainThreadMs = result.workerMs;
                            syncFallback = true;
                        }
                    }
                    catch
                    {
                        chain = null;
                    }
                }
            }
            if (!chain)
            {
                const t0 = performance.now();

                chain = generateVtc1MipChain(bytes, { maxMipLevels: fullMips, normalAware: header.semantic === VTC1_SEM_NORMAL });
                mipMainThreadMs = performance.now() - t0;
                mipSource = 'sync';
                if (mipMode !== 'sync') syncFallback = true;
            }
        }
        const gpuTextureData = createVtc1GpuTextureData(bytes, label, {
            preferCompressedGpuFormat: true,
            hasBcFeature: true,
            generateMipmaps: true,
            ...(chain ? { mipChain: chain, mipSource } : {}),
        });
        const gpu: VirtualMeshPbrChannelGpuInfo = {
            directCompressed: gpuTextureData.directCompressed,
            formats: gpuTextureData.formats,
            mipLevelCount: gpuTextureData.mipLevelCount,
            gpuByteLength: gpuTextureData.gpuByteLength,
            baseGpuBytes: gpuTextureData.baseGpuBytes,
            mipMs: gpuTextureData.mipMs,
            mipSource: gpuTextureData.mipSource,
            decodedRgbaBytes: gpuTextureData.decodedRgbaBytes,
        };

        return {
            gpuTextureData,
            pixels: null,
            gpu,
            decodeMs: 0,
            mipInfo: {
                mipSource: gpuTextureData.mipSource,
                mipMs: gpuTextureData.mipMs,
                pregenBytes,
                pregenMiss,
                mipWorkerMs,
                mipRoundTripMs,
                mipMainThreadMs,
                syncFallback,
                decodeSource: 'none',
                decodeWorkerMs: 0,
                decodeMainThreadMs: 0,
            },
        };
    }

    // 无 BC 特性 / 强制回退 / RAW_RGBA8：解码为 canonical RGBA8（可走 Worker）
    let decoded: Vtc1DecodedTexture | null = null;
    let decodeSource: 'worker' | 'main' = 'main';
    let decodeWorkerMs = 0;
    let decodeMainThreadMs = 0;
    const pool = resolveDecodeWorkerPool(options.decodeWorkerPool, options.useDecodeWorker !== false);

    if (pool)
    {
        try
        {
            const res = await pool.decodeVtc1(bytes);

            decoded = res.decoded;
            decodeSource = res.source;
            if (res.source === 'worker') decodeWorkerMs = res.workerMs;
            else decodeMainThreadMs = res.roundTripMs;
        }
        catch
        {
            decoded = null;
        }
    }
    if (!decoded)
    {
        const t0 = performance.now();

        decoded = decodeVtc1(bytes);
        decodeMainThreadMs = performance.now() - t0;
        decodeSource = 'main';
    }
    const pixels = vtc1DecodedToPixels(decoded);
    const gpu = rgbaGpuInfo(pixels.width, pixels.height, pixels.colorSpace === 'srgb');

    return {
        gpuTextureData: null,
        pixels,
        gpu,
        decodeMs: decoded.decodeMs,
        mipInfo: {
            mipSource: gpu.mipSource,
            mipMs: 0,
            pregenBytes: 0,
            pregenMiss: false,
            mipWorkerMs: 0,
            mipRoundTripMs: 0,
            mipMainThreadMs: 0,
            syncFallback: false,
            decodeSource,
            decodeWorkerMs,
            decodeMainThreadMs,
        },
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
    /** 核心冲刺 E2：mip 模式（默认 auto；pregen 时尝试 `<url>.mip`） */
    readonly mipMode?: VirtualMeshTextureMipMode;
    readonly mipWorkerPool?: TextureWorkerPool | null;
    readonly mipCacheFetch?: typeof fetch;
    readonly decodeWorkerPool?: TextureWorkerPool | null;
    readonly useDecodeWorker?: boolean;
}): Promise<{ readonly result: VirtualMeshPbrChannelLoad | null; readonly failed: readonly string[] }>
{
    const fetchImpl = options.fetchImpl ?? (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
    const colorSpace = CHANNEL_COLOR_SPACE[options.channel];
    const order = resolvePbrTextureFormatOrder(options.preference, { disableAvif: options.disableAvif === true });
    const mipMode = options.mipMode ?? 'auto';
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
            if (format === 'vtc1')
            {
                const directAttempt = options.preferCompressedGpuFormat !== false && options.hasBcFeature === true;
                const vtc1Header = parseVtc1Header(bytes);
                const prepared = await prepareVtc1Texture(bytes, {
                    preferCompressedGpuFormat: directAttempt,
                    hasBcFeature: options.hasBcFeature === true,
                    mipMode,
                    mipWorkerPool: options.mipWorkerPool,
                    mipCacheUrl: mipMode === 'pregen' ? `${url}.mip` : null,
                    mipCacheFetch: options.mipCacheFetch ?? options.fetchImpl,
                    decodeWorkerPool: options.decodeWorkerPool,
                    useDecodeWorker: options.useDecodeWorker,
                    label: `${options.channel}_vtc1`,
                });
                if (prepared.gpuTextureData?.directCompressed)
                {
                    return {
                        failed,
                        result: {
                            channel: options.channel,
                            format,
                            url,
                            bytes: bytes.byteLength,
                            width: prepared.gpuTextureData.width,
                            height: prepared.gpuTextureData.height,
                            fetchMs: tFetch - t0,
                            decodeMs: performance.now() - tFetch,
                            fallbackTried: failed.slice(),
                            pixels: null,
                            gpuTextureData: prepared.gpuTextureData,
                            gpu: prepared.gpu,
                            mipInfo: prepared.mipInfo,
                            vtc1Encoding: vtc1Header.encoding,
                            vtc1Semantic: vtc1Header.semantic,
                        },
                    };
                }
                if (!prepared.pixels) throw new Error('VTC1 回退解码结果为空');
                const pixels = prepared.pixels;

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
                        decodeMs: prepared.decodeMs,
                        fallbackTried: failed.slice(),
                        pixels,
                        gpuTextureData: null,
                        gpu: prepared.gpu,
                        mipInfo: prepared.mipInfo,
                        vtc1Encoding: vtc1Header.encoding,
                        vtc1Semantic: vtc1Header.semantic,
                    },
                };
            }
            let pixels: VirtualMeshTexturePixels | null = null;
            let decodeSource: 'worker' | 'main' = 'main';
            let decodeWorkerMs = 0;
            let decodeMainThreadMs = 0;

            if (options.decodeImage)
            {
                pixels = await options.decodeImage(bytes, VM_PBR_TEXTURE_MIME[format], colorSpace);
            }
            else
            {
                const pool = resolveDecodeWorkerPool(options.decodeWorkerPool, options.useDecodeWorker !== false);

                if (pool)
                {
                    try
                    {
                        const res = await pool.decodeImage(bytes, VM_PBR_TEXTURE_MIME[format], colorSpace);

                        pixels = res.pixels;
                        decodeSource = res.source;
                        if (res.source === 'worker') decodeWorkerMs = res.workerMs;
                        else decodeMainThreadMs = res.roundTripMs;
                    }
                    catch
                    {
                        pixels = null;
                    }
                }
                if (!pixels)
                {
                    const tDecode = performance.now();

                    pixels = await decodeImagePixelsWithBitmap(bytes, VM_PBR_TEXTURE_MIME[format], colorSpace);
                    decodeMainThreadMs = performance.now() - tDecode;
                    decodeSource = 'main';
                }
            }
            const decodeMs = performance.now() - tFetch;

            if (!(pixels.width > 0 && pixels.height > 0) || pixels.rgba.byteLength !== pixels.width * pixels.height * 4)
            {
                throw new Error(`解码像素尺寸非法（${pixels.width}x${pixels.height} / ${pixels.rgba.byteLength} B）`);
            }
            const gpu = rgbaGpuInfo(pixels.width, pixels.height, pixels.colorSpace === 'srgb');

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
                    gpu,
                    mipInfo: {
                        mipSource: gpu.mipSource,
                        mipMs: 0,
                        pregenBytes: 0,
                        pregenMiss: false,
                        mipWorkerMs: 0,
                        mipRoundTripMs: 0,
                        mipMainThreadMs: 0,
                        syncFallback: false,
                        decodeSource,
                        decodeWorkerMs,
                        decodeMainThreadMs,
                    },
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

function summarizeMipStats(mipMode: VirtualMeshTextureMipMode, channels: readonly {
    readonly channel: VirtualMeshPbrChannel;
    readonly mipInfo: VirtualMeshPbrChannelMipInfo | null;
}[]): { mip: VirtualMeshTextureMipStats; decode: VirtualMeshTextureDecodeStats }
{
    const perChannel = channels.filter((c) => c.mipInfo != null).map((c) => ({
        channel: c.channel,
        mipSource: c.mipInfo!.mipSource,
        mipMs: c.mipInfo!.mipMs,
        pregenBytes: c.mipInfo!.pregenBytes,
        pregenMiss: c.mipInfo!.pregenMiss,
    }));
    const infos = channels.map((c) => c.mipInfo).filter((m): m is VirtualMeshPbrChannelMipInfo => m != null);
    const mip: VirtualMeshTextureMipStats = {
        mode: mipMode,
        workerJobs: infos.filter((m) => m.mipSource === 'worker').length,
        pregenHits: infos.filter((m) => m.mipSource === 'pregen').length,
        pregenBytes: infos.reduce((s, m) => s + m.pregenBytes, 0),
        pregenMisses: infos.filter((m) => m.pregenMiss).length,
        syncFallbacks: infos.filter((m) => m.mipSource === 'sync').length,
        workerMs: infos.reduce((s, m) => s + m.mipWorkerMs, 0),
        mainThreadBlockMs: infos.reduce((s, m) => s + m.mipMainThreadMs, 0),
        perChannel,
    };
    const decode: VirtualMeshTextureDecodeStats = {
        workerJobs: infos.filter((m) => m.decodeSource === 'worker').length,
        mainJobs: infos.filter((m) => m.decodeSource === 'main').length,
        workerMs: infos.reduce((s, m) => s + m.decodeWorkerMs, 0),
        mainThreadBlockMs: infos.reduce((s, m) => s + m.decodeMainThreadMs, 0),
    };

    return { mip, decode };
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
    /** 默认 true：VTC1 且 hasBcFeature=true 时直传 BC 块 + mip 链 */
    readonly preferCompressedGpuFormat?: boolean;
    /** 设备是否支持 `texture-compression-bc`（默认 false → VTC1 全走 RGBA8 + 引擎 mipmap） */
    readonly hasBcFeature?: boolean;
    /** 模拟/强制无 AVIF 支持（跳过 AVIF 候选，验证 PNG/VTC1 回退） */
    readonly disableAvif?: boolean;
    /** 核心冲刺 E2：mip 模式（auto/worker/sync/pregen） */
    readonly mipMode?: VirtualMeshTextureMipMode;
    readonly mipWorkerPool?: TextureWorkerPool | null;
    readonly mipCacheFetch?: typeof fetch;
    readonly decodeWorkerPool?: TextureWorkerPool | null;
    readonly useDecodeWorker?: boolean;
}): Promise<{ readonly material: VirtualMeshPbrMaterial; readonly stats: VirtualMeshPbrTextureLoadStats }>
{
    const startedAt = performance.now();
    const resolution = parsePbrTextureResolution(options.resolution);
    const preference = parsePbrTexturePreference(options.format);
    const channels = options.channels ?? VM_PBR_CHANNELS;
    const mipMode = options.mipMode ?? 'auto';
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
        mipInfo: VirtualMeshPbrChannelMipInfo | null;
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
            mipMode,
            mipWorkerPool: options.mipWorkerPool,
            mipCacheFetch: options.mipCacheFetch,
            decodeWorkerPool: options.decodeWorkerPool,
            useDecodeWorker: options.useDecodeWorker,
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
                mipInfo: result.mipInfo,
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
                mipInfo: null,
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
        if (r?.pixels) return createPixelsTextureData(r.pixels, `PBR_${channel}`, { generateMipmap: true, reuseBuffer: true });

        return createSolidPbrTextureData(fallbackColor[0], fallbackColor[1], fallbackColor[2], fallbackColor[3], `PBR_${channel}_fallback`);
    };
    const ormLoad = byChannel.get('orm');
    const ormGpu = ormLoad?.gpuTextureData ?? null;
    const ormSplit = ormGpu?.ormSeparateChannels && ormGpu.textures.length === 3
        ? { g: ormGpu.textures[1], b: ormGpu.textures[2] }
        : undefined;
    const ormFixedMetalness = ormLoad?.vtc1Semantic === VTC1_SEM_ORM && ormLoad?.vtc1Encoding === VTC1_ENC_BC5_RG;
    const material: VirtualMeshPbrMaterial = {
        textures: {
            baseColor: buildTexture('baseColor', PBR_FALLBACK_COLORS.baseColor),
            normal: buildTexture('normal', PBR_FALLBACK_COLORS.normal),
            orm: buildTexture('orm', PBR_FALLBACK_COLORS.orm),
            emissive: buildTexture('emissive', PBR_FALLBACK_COLORS.emissive),
        },
        ...(ormSplit ? { ormSplit } : {}),
        ...(ormFixedMetalness ? { ormFixedMetalness: true } : {}),
        baseColorFactor: [1, 1, 1, 1],
        metallicFactor: ormFixedMetalness ? 0 : 1,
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
    const { mip, decode } = summarizeMipStats(mipMode, statsChannels);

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
            mip,
            decode,
            channels: statsChannels,
        },
    };
}

/** 核心冲刺 E2：世界贴图（VWP1 内嵌 VTC1 原始字节）全通道 BC 直传材质统计 */
export interface VirtualMeshWorldTextureGpuStats
{
    readonly gpuDirectChannels: number;
    readonly gpuBytes: number;
    readonly decodedRgbaBytes: number;
    readonly mip: VirtualMeshTextureMipStats;
    readonly decode: VirtualMeshTextureDecodeStats;
    readonly channels: readonly {
        readonly channel: VirtualMeshPbrChannel;
        readonly textureId: string | null;
        readonly source: 'vtc1-bytes' | 'decoded' | 'fallback';
        readonly gpu: VirtualMeshPbrChannelGpuInfo | null;
        readonly mipInfo: VirtualMeshPbrChannelMipInfo | null;
    }[];
}

/**
 * 核心冲刺 E2：由 VWP1 材质的贴图引用 + 原始 VTC1 字节构建 PBR 材质（全通道 BC 直传：BC1/BC5/BC4x3 + ORM 拆分）。
 *
 * 与 `createPbrMaterialFromTextures` 的差异：直接使用原始 VTC1 字节走 `prepareVtc1Texture`
 * （设备支持 BC 时上传压缩块，不经 RGBA8 解码/上传；mip 走 Worker/预生成/同步回退）；无原始字节或
 * `preferCompressedGpuFormat=false` 时回退已解码纹理/纯色（保留 PNG/VTC1/无 BC 回退）。
 */
export async function createPbrMaterialFromVtc1Bytes(options: {
    readonly material: {
        readonly baseColorTexture?: string | null;
        readonly normalTexture?: string | null;
        readonly ormTexture?: string | null;
        readonly emissiveTexture?: string | null;
        readonly baseColorFactor?: readonly [number, number, number, number];
        readonly metallicFactor?: number;
        readonly roughnessFactor?: number;
        readonly emissiveStrength?: number;
        readonly flags?: number;
        readonly doubleSided?: boolean;
    } | null | undefined;
    readonly textureBytes: ReadonlyMap<string, Uint8Array>;
    /** 回退：已解码贴图（无原始字节/无 BC/`preferCompressedGpuFormat=false` 时使用） */
    readonly decodedTextures?: ReadonlyMap<string, Vtc1DecodedTexture>;
    readonly hasBcFeature?: boolean;
    readonly preferCompressedGpuFormat?: boolean;
    readonly mipMode?: VirtualMeshTextureMipMode;
    readonly mipWorkerPool?: TextureWorkerPool | null;
    readonly decodeWorkerPool?: TextureWorkerPool | null;
    readonly useDecodeWorker?: boolean;
    readonly labelPrefix?: string;
    /** #1060-A：VWP1 内嵌离线 VTCM（按贴图 id；pregen 模式直接校验上传，免 CPU 重编码/免网络 sidecar） */
    readonly mipCacheBytes?: ReadonlyMap<string, Uint8Array>;
}): Promise<{ readonly material: VirtualMeshPbrMaterial; readonly stats: VirtualMeshWorldTextureGpuStats }>
{
    const materialDef = options.material;
    const mipMode = options.mipMode ?? 'auto';
    const labelPrefix = options.labelPrefix ?? 'PBR';
    const channelTextureIds: Record<VirtualMeshPbrChannel, string | null> = {
        baseColor: materialDef?.baseColorTexture ?? null,
        normal: materialDef?.normalTexture ?? null,
        orm: materialDef?.ormTexture ?? null,
        emissive: materialDef?.emissiveTexture ?? null,
    };
    const entries = await Promise.all(VM_PBR_CHANNELS.map(async (channel) =>
    {
        const textureId = channelTextureIds[channel];
        const bytes = textureId ? options.textureBytes.get(textureId) ?? null : null;
        const decodedFallback = textureId ? options.decodedTextures?.get(textureId) ?? null : null;

        if (bytes)
        {
            try
            {
                const prepared = await prepareVtc1Texture(bytes, {
                    preferCompressedGpuFormat: options.preferCompressedGpuFormat ?? true,
                    hasBcFeature: options.hasBcFeature === true,
                    mipMode,
                    mipWorkerPool: options.mipWorkerPool,
                    mipCacheBytes: textureId ? options.mipCacheBytes?.get(textureId) ?? null : null,
                    decodeWorkerPool: options.decodeWorkerPool,
                    useDecodeWorker: options.useDecodeWorker,
                    label: `${labelPrefix}_${channel}_${textureId}`,
                });

                return { channel, textureId, source: 'vtc1-bytes' as const, prepared, decodedFallback };
            }
            catch
            {
                return { channel, textureId, source: decodedFallback ? 'decoded' as const : 'fallback' as const, prepared: null, decodedFallback };
            }
        }

        return { channel, textureId, source: decodedFallback ? 'decoded' as const : 'fallback' as const, prepared: null, decodedFallback };
    }));
    const byChannel = new Map<VirtualMeshPbrChannel, typeof entries[number]>();

    for (const entry of entries) byChannel.set(entry.channel, entry);

    const buildTexture = (channel: VirtualMeshPbrChannel, fallback: readonly [number, number, number, number]): Texture =>
    {
        const entry = byChannel.get(channel);
        const prepared = entry?.prepared;

        if (prepared?.gpuTextureData?.directCompressed) return prepared.gpuTextureData.main;
        if (prepared?.pixels) return createPixelsTextureData(prepared.pixels, `${labelPrefix}_${channel}`, { generateMipmap: true, reuseBuffer: true });
        if (entry?.decodedFallback) return createVtc1TextureData(entry.decodedFallback, `${labelPrefix}_${channel}`, { generateMipmap: true });

        return createSolidPbrTextureData(fallback[0], fallback[1], fallback[2], fallback[3], `${labelPrefix}_${channel}_fallback`);
    };
    const ormEntry = byChannel.get('orm');
    const ormGpu = ormEntry?.prepared?.gpuTextureData ?? null;
    const ormSplit = ormGpu?.ormSeparateChannels && ormGpu.textures.length === 3
        ? { g: ormGpu.textures[1], b: ormGpu.textures[2] }
        : undefined;
    // #212 ORM Cb-null 固定金属度：以 ORM VTC1 条目（二进制语义+编码）判定，BC5_RG+ORM = 2 通道无逐像素金属度
    let ormFixedMetalness = false;
    const ormTextureId = materialDef?.ormTexture ?? null;
    const ormMetaBytes = ormTextureId ? options.textureBytes.get(ormTextureId) ?? null : null;

    if (ormMetaBytes)
    {
        try
        {
            const ormHeader = parseVtc1Header(ormMetaBytes);

            ormFixedMetalness = ormHeader.semantic === VTC1_SEM_ORM && ormHeader.encoding === VTC1_ENC_BC5_RG;
        }
        catch
        {
            ormFixedMetalness = false;
        }
    }
    else if (ormTextureId)
    {
        const ormDecoded = options.decodedTextures?.get(ormTextureId) ?? null;

        ormFixedMetalness = !!ormDecoded && ormDecoded.semantic === VTC1_SEM_ORM && ormDecoded.encoding === VTC1_ENC_BC5_RG;
    }
    const metallicRaw = materialDef?.metallicFactor;
    const metallicFactor = Number.isFinite(metallicRaw)
        ? Math.min(1, Math.max(0, metallicRaw as number))
        : (ormFixedMetalness ? 0 : 1);
    const material: VirtualMeshPbrMaterial = {
        textures: {
            baseColor: buildTexture('baseColor', PBR_FALLBACK_COLORS.baseColor),
            normal: buildTexture('normal', PBR_FALLBACK_COLORS.normal),
            orm: buildTexture('orm', PBR_FALLBACK_COLORS.orm),
            emissive: buildTexture('emissive', PBR_FALLBACK_COLORS.emissive),
        },
        ...(ormSplit ? { ormSplit } : {}),
        ...(ormFixedMetalness ? { ormFixedMetalness: true } : {}),
        baseColorFactor: materialDef?.baseColorFactor ?? [1, 1, 1, 1],
        metallicFactor,
        roughnessFactor: materialDef?.roughnessFactor ?? 1,
        emissiveStrength: materialDef?.emissiveStrength ?? 0.8,
        normalScale: 1,
        occlusionStrength: 1,
        alphaCutoff: 0,
        doubleSided: materialDef?.doubleSided ?? (((materialDef?.flags ?? 0) & 1) !== 0),
    };
    const channels = VM_PBR_CHANNELS.map((channel) =>
    {
        const entry = byChannel.get(channel)!;
        const prepared = entry.prepared;

        return {
            channel,
            textureId: entry.textureId,
            source: entry.source,
            gpu: prepared ? prepared.gpu : null,
            mipInfo: prepared ? prepared.mipInfo : null,
        };
    });
    const gpuInfos = channels.map((c) => c.gpu).filter((g): g is VirtualMeshPbrChannelGpuInfo => g != null);
    const { mip, decode } = summarizeMipStats(mipMode, channels);

    return {
        material,
        stats: {
            gpuDirectChannels: gpuInfos.filter((g) => g.directCompressed).length,
            gpuBytes: gpuInfos.reduce((s, g) => s + g.gpuByteLength, 0),
            decodedRgbaBytes: gpuInfos.reduce((s, g) => s + g.decodedRgbaBytes, 0),
            mip,
            decode,
            channels,
        },
    };
}
