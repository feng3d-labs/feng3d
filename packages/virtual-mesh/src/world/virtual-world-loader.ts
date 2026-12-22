/**
 * VWP1 世界包运行时加载器（feng3d 原创 MIT）。
 *
 * 消费离线 `pack-vwp1.mjs` 产出的 `.vwp1`：解析世界索引/manifest，逐资产复用现有
 * `loadVirtualMeshAsset`（VGC1 自动嗅探）完成 parse/decode/unpack/baseline，并解码 VTC1
 * PBR 贴图为 canonical RGBA8；提供静态整包加载（默认/回退）与单资产回退入口。
 *
 * Range/流式兼容：#1059 可按 `parseVwp1Prefix` + `getVwp1AssetBootstrapRange` +
 * `resolveVwp1SliceRange` 在引导后按 slice 字节段取回并交给 `decodeVgcSliceRange`；
 * 无法 Range/加载失败时可显式回退为整包静态加载或 `fallbackAssetUrl` 单资产路径。
 */
import {
    loadVirtualMeshAsset,
    type VirtualMeshAssetFetcher,
    type VirtualMeshAssetFetchResult,
} from '../logic/VirtualMeshRuntime';
import type { Vtc1DecodedTexture } from '../format/vtc1';
import { decodeVtc1WithWorkerPool } from '../logic/VirtualMeshTextureLoader';
import { createFallbackAvifDecodedTexture, decodeAvifTexture, type AvifDecodeFn } from '../format/avif-direct';
import { VWP1_TEXTURE_ENCODING_AVIF } from './vwp1-format';
import type { TextureWorkerPool } from '../GPU/texture-worker-pool';
import {
    parseVwp1,
    type Vwp1AssetEntry,
    type Vwp1Instance,
    type Vwp1Manifest,
    type Vwp1Material,
    type Vwp1Parsed,
} from './vwp1-format';

export type VirtualMeshLoadedAsset = Awaited<ReturnType<typeof loadVirtualMeshAsset>>;

export interface LoadedWorldAsset
{
    readonly id: string;
    readonly entry: Vwp1AssetEntry;
    readonly loaded: VirtualMeshLoadedAsset;
}

export interface VirtualWorldLoadStats
{
    readonly url: string;
    readonly worldBytes: number;
    readonly fetchMs: number;
    readonly parseMs: number;
    readonly assetsMs: number;
    readonly texturesMs: number;
    readonly totalMs: number;
    readonly assetCount: number;
    readonly loadedAssetCount: number;
    readonly textureCount: number;
    /** 去重后唯一贴图 blob 数（Phase C；无重复时 == textureCount） */
    readonly textureUniqueCount: number;
    readonly materialCount: number;
    readonly instanceCount: number;
    /** 逻辑贴图条目存储字节合计（含重复条目；Phase B 口径） */
    readonly textureStoredBytes: number;
    /** 唯一贴图 blob 存储字节合计（去重后实际占用；无重复时 == textureStoredBytes） */
    readonly textureUniqueStoredBytes: number;
    /** 去重节省字节 = textureStoredBytes - textureUniqueStoredBytes */
    readonly textureDedupeSavedBytes: number;
    /** 唯一贴图解码后 RGBA8 字节合计（实际内存口径） */
    readonly textureRawBytes: number;
    readonly textureDecodeMs: number;
    /** 核心冲刺 E2：贴图解码来源（worker=Worker 内 decodeVtc1；main=主线程 VTC1/AVIF 解码；none=未解码贴图） */
    readonly textureDecodeSource: 'worker' | 'main' | 'none';
    /** 核心冲刺 E2：Worker 内 VTC1 解码任务数（按唯一贴图 blob 计） */
    readonly textureWorkerJobs: number;
    /** 核心冲刺 E2 + #1060 F-B：主线程解码耗时（VTC1 同步解码 + AVIF 直存解码，ms；材质统计 `mainThreadBlockMs=0` 仅 VTC1 mip Worker 指标，不代表 AVIF 解码零耗时） */
    readonly textureMainThreadDecodeMs: number;
    /** #1060-A：内嵌离线 VTCM 缓存条目数/字节（无内嵌缓存时为 0） */
    readonly textureMipCacheCount?: number;
    readonly textureMipCacheBytes?: number;
    /** #1060 Phase F-B：AVIF 直存解码条目数/请求数/字节/耗时/失败数（encoding=4） */
    readonly textureAvifDirectCount?: number;
    readonly textureAvifDirectRequests?: number;
    readonly textureAvifDirectBytes?: number;
    readonly textureAvifDirectDecodeMs?: number;
    readonly textureAvifDirectFailures?: number;
    readonly sourceTriangles: number;
    readonly totalPages: number;
    readonly totalClusters: number;
}

export interface LoadedVirtualWorld
{
    readonly url: string;
    readonly world: Vwp1Parsed;
    readonly manifest: Vwp1Manifest;
    readonly assets: ReadonlyMap<string, LoadedWorldAsset>;
    readonly textures: ReadonlyMap<string, Vtc1DecodedTexture>;
    /** 核心冲刺 E2：原始 VTC1 字节（按贴图 id；BC 直传世界贴图用；与 decoded 同偏移去重） */
    readonly textureBytes: ReadonlyMap<string, Uint8Array>;
    /** #1060-A：内嵌离线 VTCM（预生成 mip 缓存）字节（按贴图 id；无内嵌缓存的贴图不出现） */
    readonly textureMipCaches: ReadonlyMap<string, Uint8Array>;
    readonly materials: ReadonlyMap<string, Vwp1Material>;
    readonly instances: readonly Vwp1Instance[];
    readonly stats: VirtualWorldLoadStats;
}

export interface LoadVirtualWorldOptions
{
    readonly onProgress?: (stage: string) => void;
    /** 自定义世界整包获取（默认 fetch(url, { cache: 'no-store' })；测试/宿主注入） */
    readonly fetchWorld?: (url: string) => Promise<{ arrayBuffer: ArrayBuffer; fetchMs: number }>;
    /** 单资产静态回退时使用的 fetchAsset（透传 loadVirtualMeshAsset） */
    readonly fetchAsset?: VirtualMeshAssetFetcher;
    /** 默认 true；false 时只解析世界 manifest/索引（用于只展示元数据/规划 Range） */
    readonly loadAssets?: boolean;
    /** 默认 true；false 时跳过 VTC1 贴图解码 */
    readonly loadTextures?: boolean;
    /** 核心冲刺 E2：默认 true（有 Worker 时）用贴图 Worker 池解码 VTC1；false 强制主线程 */
    readonly useTextureWorker?: boolean;
    /** 核心冲刺 E2：显式贴图 Worker 池（null = 强制主线程；缺省懒加载共享池） */
    readonly textureWorkerPool?: TextureWorkerPool | null;
    /** #1060 Phase F-B：AVIF 直存解码注入（Node 测试/宿主自定义解码器；缺省走浏览器 createImageBitmap） */
    readonly decodeAvif?: AvifDecodeFn;
}

async function defaultFetchWorld(url: string): Promise<{ arrayBuffer: ArrayBuffer; fetchMs: number }>
{
    const t0 = performance.now();
    const response = await fetch(url, { cache: 'no-store' });

    if (!response.ok) throw new Error(`VWP1 世界包加载失败：${url}（HTTP ${response.status}）`);
    const arrayBuffer = await response.arrayBuffer();

    return { arrayBuffer, fetchMs: performance.now() - t0 };
}

function copyToArrayBuffer(bytes: Uint8Array): ArrayBuffer
{
    const out = new Uint8Array(bytes.byteLength);

    out.set(bytes);

    return out.buffer;
}

/** 虚拟资产 URL：`<worldUrl>#<assetId>`。 */
export function buildWorldAssetUrl(worldUrl: string, assetId: string): string
{
    const base = worldUrl.split('#')[0];

    return `${base}#${assetId}`;
}

/** 从虚拟资产 URL（`...#<assetId>`）提取资产 id。 */
export function parseWorldAssetId(assetUrl: string): string | null
{
    const idx = assetUrl.lastIndexOf('#');

    if (idx < 0 || idx === assetUrl.length - 1) return null;

    return assetUrl.slice(idx + 1);
}

/**
 * 构造供 `VirtualMeshRuntime` 注入的资产 fetch（从世界包内嵌 `.vgc` 字节返回，可选虚拟 URL `#assetId`）。
 */
export function createWorldAssetFetcher(parsed: Vwp1Parsed): VirtualMeshAssetFetcher
{
    return async (assetUrl: string): Promise<VirtualMeshAssetFetchResult> =>
    {
        const t0 = performance.now();
        const assetId = parseWorldAssetId(assetUrl);

        if (!assetId) throw new Error(`VWP1 世界资产 URL 缺少 #assetId：${assetUrl}`);
        const bytes = parsed.getAssetBytes(assetId);

        return { arrayBuffer: copyToArrayBuffer(bytes), fetchMs: performance.now() - t0 };
    };
}

/**
 * 加载完整 VWP1 世界包：解析 + 逐资产加载 + 贴图解码。
 *
 * @param url 世界包 URL（或虚拟标识；配合 `fetchWorld` 注入）
 * @param options 可选进度/注入/加载开关
 */
export async function loadVirtualWorldAsset(url: string, options: LoadVirtualWorldOptions = {}): Promise<LoadedVirtualWorld>
{
    const tStart = performance.now();
    const onProgress = options.onProgress;

    onProgress?.('world-fetch');
    const fetched = options.fetchWorld ? await options.fetchWorld(url) : await defaultFetchWorld(url);
    const fetchMs = fetched.fetchMs;
    const worldBytes = fetched.arrayBuffer.byteLength;

    onProgress?.('world-parse');
    const tParse = performance.now();
    const world = parseVwp1(fetched.arrayBuffer);
    const parseMs = performance.now() - tParse;

    const assets = new Map<string, LoadedWorldAsset>();
    let assetsMs = 0;
    let sourceTriangles = 0;
    let totalPages = 0;
    let totalClusters = 0;

    if (options.loadAssets !== false)
    {
        onProgress?.('world-assets');
        const tAssets = performance.now();
        const embeddedFetcher: VirtualMeshAssetFetcher = async (assetUrl) =>
        {
            const t0 = performance.now();
            const assetId = parseWorldAssetId(assetUrl);

            if (!assetId) throw new Error(`VWP1 世界资产 URL 缺少 #assetId：${assetUrl}`);
            const bytes = world.getAssetBytes(assetId);

            return { arrayBuffer: copyToArrayBuffer(bytes), fetchMs: performance.now() - t0 };
        };

        for (const entry of world.assets)
        {
            onProgress?.(`world-asset:${entry.id}`);
            try
            {
                const loaded = await loadVirtualMeshAsset(buildWorldAssetUrl(url, entry.id), onProgress, embeddedFetcher);

                assets.set(entry.id, { id: entry.id, entry, loaded });
                sourceTriangles += loaded.stats.sourceTriangles;
                totalPages += loaded.stats.totalPages;
                totalClusters += loaded.stats.totalClusters;
            }
            catch (err)
            {
                throw new Error(`VWP1 资产 ${entry.id} 加载失败：${err instanceof Error ? err.message : String(err)}`);
            }
        }
        assetsMs = performance.now() - tAssets;
    }

    const textures = new Map<string, Vtc1DecodedTexture>();
    const textureBytes = new Map<string, Uint8Array>();
    const textureMipCaches = new Map<string, Uint8Array>();
    let textureMipCacheBytes = 0;

    // #1060-A：内嵌离线 VTCM（预生成 mip 缓存）；同一 blob 偏移共享字节视图
    const mipCacheByOffset = new Map<number, Uint8Array>();

    for (const entry of world.textures)
    {
        if (!entry.mipCache) continue;
        let cacheBytes = mipCacheByOffset.get(entry.mipCache.offset);

        if (!cacheBytes)
        {
            const raw = world.getTextureMipCacheBytes(entry.id);

            if (!raw) continue;
            cacheBytes = raw;
            mipCacheByOffset.set(entry.mipCache.offset, cacheBytes);
            textureMipCacheBytes += raw.byteLength;
        }
        textureMipCaches.set(entry.id, cacheBytes);
    }
    let texturesMs = 0;
    let textureDecodeMs = 0;
    let textureRawBytes = 0;
    let textureStoredBytes = 0;
    let textureUniqueCount = 0;
    let textureUniqueStoredBytes = 0;
    let textureDecodeSource: 'worker' | 'main' | 'none' = 'none';
    let textureWorkerJobs = 0;
    let textureMainThreadDecodeMs = 0;
    let textureAvifDirectCount = 0;
    let textureAvifDirectRequests = 0;
    let textureAvifDirectBytes = 0;
    let textureAvifDirectDecodeMs = 0;
    let textureAvifDirectFailures = 0;

    for (const entry of world.textures) textureStoredBytes += entry.length;

    if (options.loadTextures !== false)
    {
        onProgress?.('world-textures');
        const tTex = performance.now();
        const decodedByOffset = new Map<number, Vtc1DecodedTexture>();
        const uniqueOffsets = new Set<number>();

        for (const entry of world.textures)
        {
            const rawBytes = world.getTextureBytes(entry.id);

            textureBytes.set(entry.id, rawBytes);
            if (entry.encoding === VWP1_TEXTURE_ENCODING_AVIF)
            {
                const avifMeta = { width: entry.width, height: entry.height, semantic: entry.semantic, colorSpace: entry.colorSpace };

                textureAvifDirectRequests++;
                textureAvifDirectBytes += rawBytes.byteLength;
                const tAvif = performance.now();
                try
                {
                    let decoded = decodedByOffset.get(entry.offset);

                    if (!decoded)
                    {
                        decoded = await decodeAvifTexture(rawBytes, avifMeta, { decodeAvif: options.decodeAvif });
                        decodedByOffset.set(entry.offset, decoded);
                        uniqueOffsets.add(entry.offset);
                        textureRawBytes += decoded.rgba.byteLength;
                    }
                    textureAvifDirectCount++;
                    textureAvifDirectDecodeMs += decoded.decodeMs;
                    textureDecodeMs += decoded.decodeMs;
                    textureMainThreadDecodeMs += decoded.decodeMs;
                    textureDecodeSource = 'main';
                    textures.set(entry.id, decoded);
                }
                catch
                {
                    textureAvifDirectFailures++;
                    textureMainThreadDecodeMs += performance.now() - tAvif;
                    textureDecodeSource = 'main';
                    const fallback = createFallbackAvifDecodedTexture(avifMeta);

                    if (!decodedByOffset.has(entry.offset))
                    {
                        decodedByOffset.set(entry.offset, fallback);
                        uniqueOffsets.add(entry.offset);
                        textureRawBytes += fallback.rgba.byteLength;
                    }
                    textures.set(entry.id, fallback);
                }
                continue;
            }
            try
            {
                let decoded = decodedByOffset.get(entry.offset);

                if (!decoded)
                {
                    const res = await decodeVtc1WithWorkerPool(rawBytes, {
                        decodeWorkerPool: options.textureWorkerPool,
                        useDecodeWorker: options.useTextureWorker,
                    });

                    decoded = res.decoded;
                    decodedByOffset.set(entry.offset, decoded);
                    uniqueOffsets.add(entry.offset);
                    textureRawBytes += decoded.rgba.byteLength;
                    textureDecodeMs += decoded.decodeMs;
                    if (res.source === 'worker')
                    {
                        textureWorkerJobs++;
                        textureDecodeSource = 'worker';
                    }
                    else
                    {
                        textureDecodeSource = 'main';
                        textureMainThreadDecodeMs += res.mainThreadMs;
                    }
                }
                textures.set(entry.id, decoded);
            }
            catch (err)
            {
                throw new Error(`VWP1 贴图 ${entry.id} 解码失败：${err instanceof Error ? err.message : String(err)}`);
            }
        }
        textureUniqueCount = uniqueOffsets.size;
        for (const entry of world.textures)
        {
            if (uniqueOffsets.has(entry.offset))
            {
                textureUniqueStoredBytes += entry.length;
                uniqueOffsets.delete(entry.offset);
            }
        }
        texturesMs = performance.now() - tTex;
    }

    const materials = new Map<string, Vwp1Material>();

    for (const m of world.materials) materials.set(m.id, m);

    const stats: VirtualWorldLoadStats = {
        url,
        worldBytes,
        fetchMs,
        parseMs,
        assetsMs,
        texturesMs,
        totalMs: performance.now() - tStart,
        assetCount: world.assets.length,
        loadedAssetCount: assets.size,
        textureCount: world.textures.length,
        textureUniqueCount,
        materialCount: world.materials.length,
        instanceCount: world.instances.length,
        textureStoredBytes,
        textureUniqueStoredBytes,
        textureDedupeSavedBytes: textureStoredBytes - textureUniqueStoredBytes,
        textureRawBytes,
        textureDecodeMs,
        textureDecodeSource,
        textureWorkerJobs,
        textureMainThreadDecodeMs,
        textureMipCacheCount: textureMipCaches.size,
        textureMipCacheBytes,
        textureAvifDirectCount,
        textureAvifDirectRequests,
        textureAvifDirectBytes,
        textureAvifDirectDecodeMs,
        textureAvifDirectFailures,
        sourceTriangles,
        totalPages,
        totalClusters,
    };

    return {
        url,
        world,
        manifest: world.manifest,
        assets,
        textures,
        textureBytes,
        textureMipCaches,
        materials,
        instances: world.instances,
        stats,
    };
}

/** 实例变换（最小演示：只支持平移 + 均匀缩放；旋转/非均匀缩放留后续）。 */
export interface VirtualMeshInstanceTransform
{
    readonly translation: readonly [number, number, number];
    readonly scale: number;
}

/**
 * 对已加载资产做 CPU 侧实例变换（平移 + 均匀缩放）：同步变换几何顶点、簇包围球/误差、
 * `parsed.clusters` 表与静态基线位置，使 cull / CPU 参考 / 着色器保持一致（modelScale 保持 1）。
 *
 * 注意：**原地修改**已加载资产的 typed array（同一资产多实例时请先各自独立加载）。
 */
export function transformLoadedVirtualMeshAsset(loaded: VirtualMeshLoadedAsset, transform: VirtualMeshInstanceTransform): VirtualMeshLoadedAsset
{
    const s = transform.scale;
    const tx = transform.translation[0];
    const ty = transform.translation[1];
    const tz = transform.translation[2];
    const { geometry, parsed, baseline } = loaded;
    const vp = geometry.vertexPos;

    for (let i = 0; i < vp.length; i += 4)
    {
        vp[i] = vp[i] * s + tx;
        vp[i + 1] = vp[i + 1] * s + ty;
        vp[i + 2] = vp[i + 2] * s + tz;
    }
    const clusterF32 = new Float32Array(geometry.clusterU32.buffer, geometry.clusterU32.byteOffset, geometry.clusterU32.byteLength / 4);

    for (let c = 0; c < geometry.stats.clusterCount; c++)
    {
        const f = c * 20;

        for (const off of [0, 4, 8])
        {
            clusterF32[f + off] = clusterF32[f + off] * s + tx;
            clusterF32[f + off + 1] = clusterF32[f + off + 1] * s + ty;
            clusterF32[f + off + 2] = clusterF32[f + off + 2] * s + tz;
            clusterF32[f + off + 3] *= s;
        }
        clusterF32[f + 16] *= s;
        clusterF32[f + 17] *= s;
    }
    const ct = parsed.clusters;

    for (let c = 0; c < ct.count; c++)
    {
        const f = c * 4;

        for (const arr of [ct.cullSphere, ct.ownSphere, ct.parentSphere])
        {
            arr[f] = arr[f] * s + tx;
            arr[f + 1] = arr[f + 1] * s + ty;
            arr[f + 2] = arr[f + 2] * s + tz;
            arr[f + 3] *= s;
        }
        ct.ownError[c] *= s;
        ct.parentError[c] *= s;
    }
    const pos = baseline.positions;

    for (let i = 0; i < pos.length; i += 3)
    {
        pos[i] = pos[i] * s + tx;
        pos[i + 1] = pos[i + 1] * s + ty;
        pos[i + 2] = pos[i + 2] * s + tz;
    }

    return loaded;
}

/** 世界包加载结果（含显式单资产静态回退分支）。 */
export type VirtualWorldLoadResult =
    | { readonly kind: 'world'; readonly world: LoadedVirtualWorld }
    | {
        readonly kind: 'single-asset-fallback';
        readonly reason: string;
        readonly assetUrl: string;
        readonly loaded: VirtualMeshLoadedAsset;
    };

/**
 * 加载世界包并在失败时显式回退为单资产 `.vgc`/`.vgm` 静态加载（`fallbackAssetUrl`）。
 * 无回退 URL 时直接抛出原始 `VWP1` 错误；回退也失败时抛组合错误。
 */
export async function loadVirtualWorldWithFallback(
    url: string,
    options: LoadVirtualWorldOptions & { readonly fallbackAssetUrl?: string } = {},
): Promise<VirtualWorldLoadResult>
{
    try
    {
        const world = await loadVirtualWorldAsset(url, options);

        return { kind: 'world', world };
    }
    catch (err)
    {
        const reason = err instanceof Error ? err.message : String(err);

        if (!options.fallbackAssetUrl) throw err;
        try
        {
            const loaded = await loadVirtualMeshAsset(options.fallbackAssetUrl, options.onProgress, options.fetchAsset);

            return { kind: 'single-asset-fallback', reason, assetUrl: options.fallbackAssetUrl, loaded };
        }
        catch (fallbackErr)
        {
            throw new Error(`VWP1 世界包加载失败（${reason}），单资产回退（${options.fallbackAssetUrl}）也失败：${fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)}`);
        }
    }
}
