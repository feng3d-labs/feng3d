/**
 * VWP1（Virtual World Package v1）世界包格式解析（feng3d 原创 MIT）。
 *
 * 单文件自包含：多个 VGC1 虚拟几何资产 + 多个 VTC1 PBR 贴图 + 材质/实例 + 确定性 JSON manifest；
 * 内嵌 `.vgc` 保持原始字节（内部 SliceDir/页边界/CRC 不变）并按 64 B 对齐存放，世界级绝对
 * Range 偏移 = `asset.offset + slice.byteOffset`，与 #1059 的 HTTP Range/slice 契约兼容。
 * 二进制布局与离线打包器 `tools/vgm-offline/vwp1-codec.mjs` 逐字节对应（见 docs/virtual-mesh-world.md）。
 *
 * 错误处理：任意截断/损坏/非法 magic/版本/flags/CRC/越界/表不一致均抛带 `VWP1` 前缀的 Error，
 * 不崩溃/不越界；完整缓冲解析会校验内嵌资产/贴图 CRC 与 magic，稀疏前缀解析只校验头/表并
 * 保留绝对字节偏移供 Range 按需拉取。
 */
import { crc32 } from '../format/vgc-format';
import {
    VGC1_HEADER_BYTES,
    VGC1_MAGIC,
    getVgcBootstrapEnd,
    parseVgcBootstrapHeader,
    parseVgcStreaming,
    type VgcHeader,
} from '../format/vgc-format';
import { VTC1_MAGIC } from '../format/vtc1';

export const VWP1_MAGIC = 0x31505756; // "VWP1"
export const VWP1_MAJOR = 1;
export const VWP1_MINOR = 0;
/** #1060 Phase F-B：含 AVIF 直存条目（encoding=4）时允许的次版本上限（纯 VTC1 世界仍写 0）。 */
export const VWP1_MINOR_AVIF = 1;
/** #1060 Phase F-B：TextureTable encoding=4 = blob 区原始 AVIF 文件（与 mipCache 互斥）。 */
export const VWP1_TEXTURE_ENCODING_AVIF = 4;
export const VWP1_HEADER_BYTES = 256;
export const VWP1_ALIGNMENT = 64;
export const VWP1_MANIFEST_FORMAT = 'f3d-vwp1-manifest/1';
export const VWP1_NO_TEXTURE = 0xffff;

/** VWP1 头字段（解析/校验后）。 */
export interface Vwp1Header
{
    readonly magic: number;
    readonly major: number;
    readonly minor: number;
    readonly flags: number;
    readonly assetCount: number;
    readonly textureCount: number;
    readonly materialCount: number;
    readonly instanceCount: number;
    readonly manifestOffset: number;
    readonly manifestBytes: number;
    readonly manifestCrc32: number;
    readonly assetTableOffset: number;
    readonly assetTableBytes: number;
    readonly assetTableCrc32: number;
    readonly textureTableOffset: number;
    readonly textureTableBytes: number;
    readonly textureTableCrc32: number;
    readonly materialTableOffset: number;
    readonly materialTableBytes: number;
    readonly materialTableCrc32: number;
    readonly instanceTableOffset: number;
    readonly instanceTableBytes: number;
    readonly instanceTableCrc32: number;
    readonly blobRegionOffset: number;
    readonly blobRegionBytes: number;
    readonly headerBytes: number;
    readonly alignment: number;
    readonly totalAssetBytes: number;
    readonly totalTextureBytes: number;
    readonly fileBytes: number;
    readonly headerCrc32: number;
}

/** 资产表条目（内嵌 `.vgc` 的绝对字节偏移与摘要）。 */
export interface Vwp1AssetEntry
{
    readonly id: string;
    readonly offset: number;
    readonly length: number;
    readonly crc32: number;
    readonly sha256: string;
    readonly sourceTriangles: number;
    readonly totalPages: number;
    readonly rootPageCount: number;
    readonly sliceCount: number;
    readonly pagesPerSlice: number;
}

/** VWP1 可选内嵌 VTCM（离线预生成 VTC1 mip 缓存）sidecar 元数据（manifest 扩展字段，二进制表不变）。 */
export interface Vwp1TextureMipCache
{
    readonly offset: number;
    readonly length: number;
    readonly crc32: number;
    readonly sha256: string;
}

/** 贴图表条目（内嵌 `.vtc1` 的绝对字节偏移与格式摘要）。 */
export interface Vwp1TextureEntry
{
    readonly id: string;
    readonly offset: number;
    readonly length: number;
    readonly crc32: number;
    readonly sha256: string;
    readonly width: number;
    readonly height: number;
    readonly encoding: number;
    readonly semantic: number;
    readonly colorSpace: number;
    readonly flags: number;
    readonly rawBytes: number;
    readonly payloadBytes: number;
    /** #1060-A：可选内嵌离线 VTCM 缓存（manifest texture.mipCache；缺省 = 无内嵌缓存，旧包兼容） */
    readonly mipCache?: Vwp1TextureMipCache;
    /** #1060 Phase F-B：AVIF 直存摘要（encoding=4 时 manifest texture.avif 必填且与二进制条目一致）。 */
    readonly avif?: Vwp1TextureAvif;
}

/** #1060 Phase F-B：manifest.textures[i].avif 摘要（冗余校验，二进制条目为权威）。 */
export interface Vwp1TextureAvif
{
    readonly offset: number;
    readonly length: number;
    readonly width: number;
    readonly height: number;
    readonly crc32: number;
    readonly sha256: string;
    readonly colorSpace: number;
    readonly semantic: number;
    readonly hasAlpha?: boolean;
    readonly av1Profile?: number;
}

/** 材质条目（贴图引用已解析为 id 或 null）。 */
export interface Vwp1Material
{
    readonly id: string;
    readonly baseColorTexture: string | null;
    readonly normalTexture: string | null;
    readonly ormTexture: string | null;
    readonly emissiveTexture: string | null;
    readonly baseColorFactor: readonly [number, number, number, number];
    readonly metallicFactor: number;
    readonly roughnessFactor: number;
    readonly emissiveStrength: number;
    readonly doubleSided: boolean;
}

/** 实例条目（资产/材质引用已解析为 id 或 null）。 */
export interface Vwp1Instance
{
    readonly name: string;
    readonly assetId: string;
    readonly materialId: string | null;
    readonly translation: readonly [number, number, number];
    readonly rotation: readonly [number, number, number, number];
    readonly scale: readonly [number, number, number];
}

/** 内嵌 JSON manifest（离线 packer 生成；确定性字段）。 */
export interface Vwp1Manifest
{
    readonly format: string;
    readonly worldId: string;
    readonly title: string;
    readonly description: string;
    readonly generator: string;
    readonly pagesPerSlice: number;
    readonly assets: readonly unknown[];
    readonly textures: readonly unknown[];
    readonly materials: readonly unknown[];
    readonly instances: readonly unknown[];
    readonly fallback: unknown;
    readonly blobRegionOffset?: number;
    readonly fileBytes?: number;
    readonly [key: string]: unknown;
}

/** 解析后的 VWP1 世界包。 */
export interface Vwp1Parsed
{
    readonly header: Vwp1Header;
    readonly manifest: Vwp1Manifest;
    readonly assets: readonly Vwp1AssetEntry[];
    readonly textures: readonly Vwp1TextureEntry[];
    readonly materials: readonly Vwp1Material[];
    readonly instances: readonly Vwp1Instance[];
    readonly assetMap: ReadonlyMap<string, Vwp1AssetEntry>;
    readonly textureMap: ReadonlyMap<string, Vwp1TextureEntry>;
    readonly materialMap: ReadonlyMap<string, Vwp1Material>;
    /** 完整缓冲模式下返回内嵌资产 `.vgc` 字节视图（稀疏前缀模式抛错，提示先按 Range 取回） */
    readonly getAssetBytes: (assetId: string) => Uint8Array;
    /** 完整缓冲模式下返回内嵌贴图 `.vtc1` 字节视图 */
    readonly getTextureBytes: (textureId: string) => Uint8Array;
    /** 内嵌离线 VTCM（mip 缓存）字节视图；无内嵌缓存返回 null；稀疏模式不提供字节（返回 null） */
    readonly getTextureMipCacheBytes: (textureId: string) => Uint8Array | null;
}

/** 世界级 slice Range 字节段（绝对世界文件偏移，可直接用于 HTTP Range）。 */
export interface Vwp1SliceRange
{
    readonly assetId: string;
    readonly sliceIndex: number;
    readonly worldByteOffset: number;
    readonly byteLength: number;
    readonly sliceCount: number;
    readonly pagesPerSlice: number;
}

/** 内嵌资产引导前缀的 Range 字节段（Header+码本+元数据+PageDir/SliceDir/PhysOrder+RootData）。 */
export interface Vwp1AssetBootstrapRange
{
    readonly assetId: string;
    readonly worldByteOffset: number;
    readonly byteLength: number;
    readonly header: VgcHeader;
}

function readU16(bytes: Uint8Array, off: number): number
{
    return bytes[off] | (bytes[off + 1] << 8);
}

function readU32(bytes: Uint8Array, off: number): number
{
    return (bytes[off] | (bytes[off + 1] << 8) | (bytes[off + 2] << 16) | (bytes[off + 3] << 24)) >>> 0;
}

function readU64(bytes: Uint8Array, off: number): number
{
    const lo = readU32(bytes, off);
    const hi = readU32(bytes, off + 4);
    const v = hi * 4294967296 + lo;

    if (!Number.isSafeInteger(v)) throw new Error(`VWP1 u64 超出安全整数范围：off=${off}`);

    return v;
}

function readF32(bytes: Uint8Array, off: number): number
{
    const dv = new DataView(bytes.buffer, bytes.byteOffset + off, 4);

    return dv.getFloat32(0, true);
}

function requireBounds(len: number, off: number, size: number, what: string): void
{
    if (!Number.isSafeInteger(off) || !Number.isSafeInteger(size) || off < 0 || size < 0 || off + size > len)
    {
        throw new Error(`VWP1 ${what}越界：offset=${off} size=${size} 文件/前缀长=${len}`);
    }
}

function decodeUtf8(bytes: Uint8Array, start: number, length: number, what: string): string
{
    try
    {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(start, start + length));
    }
    catch
    {
        throw new Error(`VWP1 ${what} 不是合法 UTF-8`);
    }
}

let idPattern: RegExp | null = null;

function checkId(id: string, what: string): void
{
    if (!idPattern) idPattern = /^[A-Za-z0-9_.-]+$/;
    if (!idPattern.test(id)) throw new Error(`VWP1 ${what} id 非法：${JSON.stringify(id)}`);
}

function parseHeader(bytes: Uint8Array, expectedFileBytes: number, sparse: boolean, headerOnly = false): Vwp1Header
{
    if (bytes.byteLength < VWP1_HEADER_BYTES) throw new Error(`VWP1 文件过短：${bytes.byteLength} B（至少 ${VWP1_HEADER_BYTES} B）`);
    const magic = readU32(bytes, 0);

    if (magic !== VWP1_MAGIC) throw new Error(`VWP1 magic 不匹配：0x${magic.toString(16)}`);
    const major = readU16(bytes, 4);
    const minor = readU16(bytes, 6);

    if (major !== VWP1_MAJOR) throw new Error(`VWP1 主版本不支持：${major}`);
    if (minor > VWP1_MINOR_AVIF) throw new Error(`VWP1 次版本不支持：${minor}`);
    const flags = readU32(bytes, 8);

    if (flags !== 0) throw new Error(`VWP1 含不支持的 flags：0x${flags.toString(16)}`);
    const storedHeaderCrc = readU32(bytes, 248);
    const calcHeaderCrc = crc32(bytes, 0, 248);

    if (storedHeaderCrc !== calcHeaderCrc) throw new Error(`VWP1 头 CRC 不匹配：存储 0x${storedHeaderCrc.toString(16)} 计算 0x${calcHeaderCrc.toString(16)}`);
    const headerBytes = readU32(bytes, 124);
    const alignment = readU32(bytes, 128);

    if (headerBytes !== VWP1_HEADER_BYTES) throw new Error(`VWP1 headerBytes=${headerBytes}（期望 ${VWP1_HEADER_BYTES}）`);
    if (alignment !== VWP1_ALIGNMENT) throw new Error(`VWP1 alignment=${alignment}（期望 ${VWP1_ALIGNMENT}）`);
    const fileBytes = readU64(bytes, 148);

    if (!Number.isSafeInteger(expectedFileBytes) || expectedFileBytes <= 0) throw new Error(`VWP1 期望文件字节数非法：${expectedFileBytes}`);
    if (fileBytes !== expectedFileBytes) throw new Error(`VWP1 文件字节数不匹配：头声明 ${fileBytes}，实际 ${expectedFileBytes}（可能截断或有多余尾部）`);
    const header: Vwp1Header = {
        magic,
        major,
        minor,
        flags,
        assetCount: readU32(bytes, 12),
        textureCount: readU32(bytes, 16),
        materialCount: readU32(bytes, 20),
        instanceCount: readU32(bytes, 24),
        manifestOffset: readU64(bytes, 28),
        manifestBytes: readU32(bytes, 36),
        manifestCrc32: readU32(bytes, 40),
        assetTableOffset: readU64(bytes, 44),
        assetTableBytes: readU32(bytes, 52),
        assetTableCrc32: readU32(bytes, 56),
        textureTableOffset: readU64(bytes, 60),
        textureTableBytes: readU32(bytes, 68),
        textureTableCrc32: readU32(bytes, 72),
        materialTableOffset: readU64(bytes, 76),
        materialTableBytes: readU32(bytes, 84),
        materialTableCrc32: readU32(bytes, 88),
        instanceTableOffset: readU64(bytes, 92),
        instanceTableBytes: readU32(bytes, 100),
        instanceTableCrc32: readU32(bytes, 104),
        blobRegionOffset: readU64(bytes, 108),
        blobRegionBytes: readU64(bytes, 116),
        headerBytes,
        alignment,
        totalAssetBytes: readU64(bytes, 132),
        totalTextureBytes: readU64(bytes, 140),
        fileBytes,
        headerCrc32: storedHeaderCrc,
    };

    if (header.assetCount > 0xffff || header.textureCount > 0xffff || header.materialCount > 0xfffe || header.instanceCount > 0xffff)
    {
        throw new Error('VWP1 计数超出索引范围');
    }
    const sections: Array<{ name: string; off: number; size: number; crc: number }> = [
        { name: 'manifest', off: header.manifestOffset, size: header.manifestBytes, crc: header.manifestCrc32 },
        { name: 'assetTable', off: header.assetTableOffset, size: header.assetTableBytes, crc: header.assetTableCrc32 },
        { name: 'textureTable', off: header.textureTableOffset, size: header.textureTableBytes, crc: header.textureTableCrc32 },
        { name: 'materialTable', off: header.materialTableOffset, size: header.materialTableBytes, crc: header.materialTableCrc32 },
        { name: 'instanceTable', off: header.instanceTableOffset, size: header.instanceTableBytes, crc: header.instanceTableCrc32 },
    ];
    let prevEnd = VWP1_HEADER_BYTES;

    for (const sec of sections)
    {
        if (sec.off % VWP1_ALIGNMENT !== 0) throw new Error(`VWP1 ${sec.name} 段偏移 ${sec.off} 未按 ${VWP1_ALIGNMENT} B 对齐`);
        if (sec.off < prevEnd) throw new Error(`VWP1 ${sec.name} 段与上一段重叠或乱序（off=${sec.off} < prevEnd=${prevEnd}）`);
        if (sec.name === 'manifest' && sec.size === 0) throw new Error('VWP1 manifest 为空');
        requireBounds(sparse ? expectedFileBytes : bytes.byteLength, sec.off, sec.size, `${sec.name} 段`);
        prevEnd = sec.off + sec.size;
    }
    if (header.blobRegionOffset % VWP1_ALIGNMENT !== 0) throw new Error(`VWP1 blobRegionOffset=${header.blobRegionOffset} 未对齐`);
    if (header.blobRegionOffset < prevEnd) throw new Error('VWP1 blobRegionOffset 与表段重叠或乱序');
    requireBounds(expectedFileBytes, header.blobRegionOffset, header.blobRegionBytes, 'blob 区域');
    if (header.blobRegionOffset + header.blobRegionBytes !== header.fileBytes) throw new Error('VWP1 blobRegion 末尾与 fileBytes 不一致');

    // 前缀模式：确保前缀覆盖头+manifest+所有表（RANGE bootstrap），但不要求覆盖 blob 区
    if (sparse && !headerOnly)
    {
        const needed = Math.max(header.manifestOffset + header.manifestBytes, header.assetTableOffset + header.assetTableBytes, header.textureTableOffset + header.textureTableBytes, header.materialTableOffset + header.materialTableBytes, header.instanceTableOffset + header.instanceTableBytes);

        if (bytes.byteLength < needed) throw new Error(`VWP1 引导前缀过短：需要 ${needed} B，实际 ${bytes.byteLength} B`);
    }
    if (!headerOnly)
    {
        for (const sec of sections)
        {
            const calc = crc32(bytes, sec.off, sec.off + sec.size);

            if (calc !== sec.crc) throw new Error(`VWP1 ${sec.name} 段 CRC 不匹配：存储 0x${sec.crc.toString(16)} 计算 0x${calc.toString(16)}`);
        }
    }

    return header;
}

function parseCore(bytes: Uint8Array, expectedFileBytes: number, sparse: boolean): Vwp1Parsed
{
    const header = parseHeader(bytes, expectedFileBytes, sparse);

    // manifest
    let manifest: Vwp1Manifest;

    try
    {
        manifest = JSON.parse(decodeUtf8(bytes, header.manifestOffset, header.manifestBytes, 'manifest')) as Vwp1Manifest;
    }
    catch (err)
    {
        if (err instanceof Error && err.message.startsWith('VWP1')) throw err;

        throw new Error(`VWP1 manifest JSON 解析失败：${err instanceof Error ? err.message : String(err)}`);
    }
    if (!manifest || typeof manifest !== 'object' || manifest.format !== VWP1_MANIFEST_FORMAT)
    {
        throw new Error('VWP1 manifest format 不匹配');
    }
    if (!Array.isArray(manifest.assets) || manifest.assets.length !== header.assetCount
        || !Array.isArray(manifest.textures) || manifest.textures.length !== header.textureCount
        || !Array.isArray(manifest.materials) || manifest.materials.length !== header.materialCount
        || !Array.isArray(manifest.instances) || manifest.instances.length !== header.instanceCount)
    {
        throw new Error('VWP1 manifest 计数与表计数不一致');
    }

    // AssetTable
    const assets: Vwp1AssetEntry[] = [];
    const assetMap = new Map<string, Vwp1AssetEntry>();
    let cur = 0;

    for (let i = 0; i < header.assetCount; i++)
    {
        requireBounds(header.assetTableBytes, cur, 2, `assetTable 条目 ${i}`);
        const idLen = readU16(bytes, header.assetTableOffset + cur);

        cur += 2;
        requireBounds(header.assetTableBytes, cur, idLen + 68, `assetTable 条目 ${i}`);
        const base = header.assetTableOffset + cur - 2;
        const id = decodeUtf8(bytes, base + 2, idLen, `asset ${i}`);

        checkId(id, '资产');
        if (assetMap.has(id)) throw new Error(`VWP1 重复资产 id：${id}`);
        const f = header.assetTableOffset + cur + idLen;
        const entry: Vwp1AssetEntry = {
            id,
            offset: readU64(bytes, f),
            length: readU32(bytes, f + 8),
            crc32: readU32(bytes, f + 12),
            sha256: Array.from(bytes.subarray(f + 16, f + 48), (b) => b.toString(16).padStart(2, '0')).join(''),
            sourceTriangles: readU32(bytes, f + 48),
            totalPages: readU32(bytes, f + 52),
            rootPageCount: readU32(bytes, f + 56),
            sliceCount: readU32(bytes, f + 60),
            pagesPerSlice: readU32(bytes, f + 64),
        };

        cur += idLen + 68;
        if (entry.offset % VWP1_ALIGNMENT !== 0 || entry.offset < header.blobRegionOffset || entry.offset + entry.length > header.fileBytes)
        {
            throw new Error(`VWP1 资产 ${id} 字节范围非法：[${entry.offset}, +${entry.length})`);
        }
        if (entry.length < VGC1_HEADER_BYTES) throw new Error(`VWP1 资产 ${id} 长度 ${entry.length} 过短`);
        if (!sparse)
        {
            const ab = bytes.subarray(entry.offset, entry.offset + entry.length);

            if (crc32(ab) !== entry.crc32) throw new Error(`VWP1 资产 ${id} CRC 不匹配`);
            if (readU32(ab, 0) !== VGC1_MAGIC) throw new Error(`VWP1 资产 ${id} 缺少 VGC1 magic`);
        }
        assets.push(entry);
        assetMap.set(id, entry);
    }
    if (cur !== header.assetTableBytes) throw new Error(`VWP1 assetTable 尾随字节：${header.assetTableBytes - cur}`);

    // TextureTable
    const textures: Vwp1TextureEntry[] = [];
    const textureMap = new Map<string, Vwp1TextureEntry>();

    cur = 0;
    let hasAvifTexture = false;

    for (let i = 0; i < header.textureCount; i++)
    {
        requireBounds(header.textureTableBytes, cur, 2, `textureTable 条目 ${i}`);
        const idLen = readU16(bytes, header.textureTableOffset + cur);

        cur += 2;
        requireBounds(header.textureTableBytes, cur, idLen + 68, `textureTable 条目 ${i}`);
        const base = header.textureTableOffset + cur - 2;
        const id = decodeUtf8(bytes, base + 2, idLen, `texture ${i}`);

        checkId(id, '贴图');
        if (textureMap.has(id)) throw new Error(`VWP1 重复贴图 id：${id}`);
        const f = header.textureTableOffset + cur + idLen;
        const entry: Vwp1TextureEntry = {
            id,
            offset: readU64(bytes, f),
            length: readU32(bytes, f + 8),
            crc32: readU32(bytes, f + 12),
            sha256: Array.from(bytes.subarray(f + 16, f + 48), (b) => b.toString(16).padStart(2, '0')).join(''),
            width: readU32(bytes, f + 48),
            height: readU32(bytes, f + 52),
            rawBytes: readU32(bytes, f + 56),
            payloadBytes: readU32(bytes, f + 60),
            encoding: bytes[f + 64],
            semantic: bytes[f + 65],
            colorSpace: bytes[f + 66],
            flags: bytes[f + 67],
        };

        cur += idLen + 68;
        if (entry.offset % VWP1_ALIGNMENT !== 0 || entry.offset < header.blobRegionOffset || entry.offset + entry.length > header.fileBytes)
        {
            throw new Error(`VWP1 贴图 ${id} 字节范围非法：[${entry.offset}, +${entry.length})`);
        }
        if (entry.length < 64) throw new Error(`VWP1 贴图 ${id} 长度 ${entry.length} 过短`);
        const tb = !sparse ? bytes.subarray(entry.offset, entry.offset + entry.length) : null;

        if (tb)
        {
            if (crc32(tb) !== entry.crc32) throw new Error(`VWP1 贴图 ${id} CRC 不匹配`);
            if (entry.encoding === VWP1_TEXTURE_ENCODING_AVIF)
            {
                if (tb.byteLength < 12 || tb[4] !== 0x66 || tb[5] !== 0x74 || tb[6] !== 0x79 || tb[7] !== 0x70)
                {
                    throw new Error(`VWP1 贴图 ${id} 缺少 AVIF ftyp 容器头`);
                }
                let brandOk = false;

                for (let b = 8; b + 4 <= Math.min(tb.byteLength, 64); b += 4)
                {
                    const brand = String.fromCharCode(tb[b], tb[b + 1], tb[b + 2], tb[b + 3]);

                    if (brand === 'avif' || brand === 'avis')
                    {
                        brandOk = true;
                        break;
                    }
                }
                if (!brandOk) throw new Error(`VWP1 贴图 ${id} AVIF 品牌非法`);
            }
            else if (readU32(tb, 0) !== VTC1_MAGIC)
            {
                throw new Error(`VWP1 贴图 ${id} 缺少 VTC1 magic`);
            }
        }
        // #1060-A：manifest.textures[i].mipCache 可选扩展（旧包无此字段，不影响现有解析）。
        // 硬化边界（N2）：manifest 的 textures[i].id/sha256 与二进制 TextureTable 的一致性由离线 packer 保证，
        // 运行时未逐项重校验（历史/fuzz 旧包兼容；不改变现有解析契约）；mipCache 范围/对齐/CRC/magic 在本层校验，
        // 与源 VTC1 的绑定由 parseVtc1MipCache 在使用时校验。后续若要硬化 id/sha256 需同步 fuzz 语料与旧包兼容策略。
        const manifestTexture = Array.isArray(manifest.textures)
            ? manifest.textures[i] as { id?: unknown; mipCache?: unknown; avif?: unknown }
            : null;
        let avifSummary: Vwp1TextureAvif | undefined;

        if (entry.encoding === VWP1_TEXTURE_ENCODING_AVIF)
        {
            hasAvifTexture = true;
            const av = manifestTexture && typeof manifestTexture === 'object' ? manifestTexture.avif : null;

            if (!av || typeof av !== 'object')
            {
                throw new Error(`VWP1 贴图 ${id} 缺少 manifest AVIF 摘要（encoding=4 必填）`);
            }
            const a = av as Record<string, unknown>;
            const aOffset = a.offset;
            const aLength = a.length;
            const aWidth = a.width;
            const aHeight = a.height;
            const aCrc = a.crc32;
            const aSha = a.sha256;
            const aColorSpace = a.colorSpace;
            const aSemantic = a.semantic;

            if (aOffset !== entry.offset || aLength !== entry.length || aWidth !== entry.width || aHeight !== entry.height
                || (aCrc as number) >>> 0 !== entry.crc32 || aSha !== entry.sha256 || aColorSpace !== entry.colorSpace || aSemantic !== entry.semantic)
            {
                throw new Error(`VWP1 贴图 ${id} manifest AVIF 摘要与二进制条目不一致`);
            }
            if (manifestTexture && manifestTexture.mipCache)
            {
                throw new Error(`VWP1 贴图 ${id} AVIF 与 mipCache 互斥`);
            }
            if (a.hasAlpha !== undefined && typeof a.hasAlpha !== 'boolean') throw new Error(`VWP1 贴图 ${id} AVIF hasAlpha 非法`);
            if (a.av1Profile !== undefined && (!Number.isInteger(a.av1Profile) || (a.av1Profile as number) < 0 || (a.av1Profile as number) > 7))
            {
                throw new Error(`VWP1 贴图 ${id} AVIF av1Profile 非法`);
            }
            avifSummary = {
                offset: entry.offset,
                length: entry.length,
                width: entry.width,
                height: entry.height,
                crc32: entry.crc32,
                sha256: entry.sha256,
                colorSpace: entry.colorSpace,
                semantic: entry.semantic,
                ...(a.hasAlpha !== undefined ? { hasAlpha: a.hasAlpha as boolean } : {}),
                ...(a.av1Profile !== undefined ? { av1Profile: a.av1Profile as number } : {}),
            };
        }
        else if (manifestTexture && manifestTexture.avif !== undefined)
        {
            throw new Error(`VWP1 贴图 ${id} 非 AVIF 贴图不应带 manifest AVIF 摘要`);
        }
        const mc = manifestTexture && typeof manifestTexture === 'object' && manifestTexture.mipCache && typeof manifestTexture.mipCache === 'object'
            ? manifestTexture.mipCache as { offset?: unknown; length?: unknown; crc32?: unknown; sha256?: unknown }
            : null;
        let mipCache: Vwp1TextureMipCache | undefined;

        if (mc)
        {
            const mOffset = mc.offset;
            const mLength = mc.length;
            const mCrc = mc.crc32;
            const mSha = mc.sha256;

            if (!Number.isInteger(mOffset) || !Number.isInteger(mLength) || (mOffset as number) < 0 || (mLength as number) < 40)
            {
                throw new Error(`VWP1 贴图 ${id} mipCache 偏移/长度非法`);
            }
            if (!Number.isInteger(mCrc) || typeof mSha !== 'string' || !/^[0-9a-f]{64}$/.test(mSha))
            {
                throw new Error(`VWP1 贴图 ${id} mipCache crc32/sha256 非法`);
            }
            const mipOffset = mOffset as number;
            const mipLength = mLength as number;

            if (mipOffset % VWP1_ALIGNMENT !== 0 || mipOffset < header.blobRegionOffset || mipOffset + mipLength > header.fileBytes)
            {
                throw new Error(`VWP1 贴图 ${id} mipCache 字节范围非法：[${mipOffset}, +${mipLength})`);
            }
            if (!sparse)
            {
                const cb = bytes.subarray(mipOffset, mipOffset + mipLength);

                if (crc32(cb) !== ((mCrc as number) >>> 0)) throw new Error(`VWP1 贴图 ${id} mipCache CRC 不匹配`);
                if (readU32(cb, 0) !== 0x4d435456) throw new Error(`VWP1 贴图 ${id} mipCache 缺少 VTCM magic`);
            }
            mipCache = { offset: mipOffset, length: mipLength, crc32: (mCrc as number) >>> 0, sha256: mSha };
        }
        const fullEntry: Vwp1TextureEntry = {
            ...entry,
            ...(mipCache ? { mipCache } : {}),
            ...(avifSummary ? { avif: avifSummary } : {}),
        };

        textures.push(fullEntry);
        textureMap.set(id, fullEntry);
    }
    if (cur !== header.textureTableBytes) throw new Error(`VWP1 textureTable 尾随字节：${header.textureTableBytes - cur}`);
    if (header.minor !== (hasAvifTexture ? 1 : 0))
    {
        throw new Error(`VWP1 次版本 ${header.minor} 与 AVIF 条目存在性（${hasAvifTexture}）不一致`);
    }

    // MaterialTable
    const materials: Vwp1Material[] = [];
    const materialMap = new Map<string, Vwp1Material>();

    cur = 0;
    for (let i = 0; i < header.materialCount; i++)
    {
        requireBounds(header.materialTableBytes, cur, 2, `materialTable 条目 ${i}`);
        const idLen = readU16(bytes, header.materialTableOffset + cur);

        cur += 2;
        requireBounds(header.materialTableBytes, cur, idLen + 40, `materialTable 条目 ${i}`);
        const base = header.materialTableOffset + cur - 2;
        const id = decodeUtf8(bytes, base + 2, idLen, `material ${i}`);

        checkId(id, '材质');
        if (materialMap.has(id)) throw new Error(`VWP1 重复材质 id：${id}`);
        const f = base + 2 + idLen;
        const texIdx = [readU16(bytes, f), readU16(bytes, f + 2), readU16(bytes, f + 4), readU16(bytes, f + 6)];
        const texId = (idx: number): string | null =>
        {
            if (idx === VWP1_NO_TEXTURE) return null;
            if (idx >= textures.length) throw new Error(`VWP1 材质 ${id} 贴图索引 ${idx} 越界`);

            return textures[idx].id;
        };
        const entry: Vwp1Material = {
            id,
            baseColorTexture: texId(texIdx[0]),
            normalTexture: texId(texIdx[1]),
            ormTexture: texId(texIdx[2]),
            emissiveTexture: texId(texIdx[3]),
            baseColorFactor: [readF32(bytes, f + 8), readF32(bytes, f + 12), readF32(bytes, f + 16), readF32(bytes, f + 20)],
            metallicFactor: readF32(bytes, f + 24),
            roughnessFactor: readF32(bytes, f + 28),
            emissiveStrength: readF32(bytes, f + 32),
            doubleSided: (readU32(bytes, f + 36) & 1) !== 0,
        };

        cur += idLen + 40;
        materials.push(entry);
        materialMap.set(id, entry);
    }
    if (cur !== header.materialTableBytes) throw new Error(`VWP1 materialTable 尾随字节：${header.materialTableBytes - cur}`);

    // InstanceTable
    const instances: Vwp1Instance[] = [];

    cur = 0;
    for (let i = 0; i < header.instanceCount; i++)
    {
        requireBounds(header.instanceTableBytes, cur, 2, `instanceTable 条目 ${i}`);
        const nameLen = readU16(bytes, header.instanceTableOffset + cur);

        cur += 2;
        requireBounds(header.instanceTableBytes, cur, nameLen + 44, `instanceTable 条目 ${i}`);
        const base = header.instanceTableOffset + cur - 2;
        const name = decodeUtf8(bytes, base + 2, nameLen, `instance ${i}`);
        const f = base + 2 + nameLen;
        const assetIdx = readU16(bytes, f);
        const matIdx = readU16(bytes, f + 2);

        if (assetIdx >= assets.length) throw new Error(`VWP1 实例 ${name} 资产索引 ${assetIdx} 越界`);
        if (matIdx !== VWP1_NO_TEXTURE && matIdx >= materials.length) throw new Error(`VWP1 实例 ${name} 材质索引 ${matIdx} 越界`);
        const entry: Vwp1Instance = {
            name,
            assetId: assets[assetIdx].id,
            materialId: matIdx === VWP1_NO_TEXTURE ? null : materials[matIdx].id,
            translation: [readF32(bytes, f + 4), readF32(bytes, f + 8), readF32(bytes, f + 12)],
            rotation: [readF32(bytes, f + 16), readF32(bytes, f + 20), readF32(bytes, f + 24), readF32(bytes, f + 28)],
            scale: [readF32(bytes, f + 32), readF32(bytes, f + 36), readF32(bytes, f + 40)],
        };

        cur += nameLen + 44;
        instances.push(entry);
    }
    if (cur !== header.instanceTableBytes) throw new Error(`VWP1 instanceTable 尾随字节：${header.instanceTableBytes - cur}`);

    const getAssetBytes = (assetId: string): Uint8Array =>
    {
        const e = assetMap.get(assetId);

        if (!e) throw new Error(`VWP1 未知资产：${assetId}`);
        if (sparse) throw new Error(`VWP1 稀疏解析未包含资产 ${assetId} 字节；请按 offset=${e.offset} length=${e.length} 取回 Range`);

        return bytes.subarray(e.offset, e.offset + e.length);
    };
    const getTextureBytes = (textureId: string): Uint8Array =>
    {
        const e = textureMap.get(textureId);

        if (!e) throw new Error(`VWP1 未知贴图：${textureId}`);
        if (sparse) throw new Error(`VWP1 稀疏解析未包含贴图 ${textureId} 字节；请按 offset=${e.offset} length=${e.length} 取回 Range`);

        return bytes.subarray(e.offset, e.offset + e.length);
    };
    const getTextureMipCacheBytes = (textureId: string): Uint8Array | null =>
    {
        const e = textureMap.get(textureId);

        if (!e) throw new Error(`VWP1 未知贴图：${textureId}`);
        if (!e.mipCache || sparse) return null;

        return bytes.subarray(e.mipCache.offset, e.mipCache.offset + e.mipCache.length);
    };

    return {
        header,
        manifest,
        assets,
        textures,
        materials,
        instances,
        assetMap,
        textureMap,
        materialMap,
        getAssetBytes,
        getTextureBytes,
        getTextureMipCacheBytes,
    };
}

/**
 * 仅解析 VWP1 前 256 B Header（校验 magic/版本/flags/头 CRC/文件总字节/段边界；不读取/不校验各表 CRC）。
 * 供 #1059 Phase B 世界级 Range 引导：先取 256 B 得到表段终点，再第二次 Range 取回连续前缀。
 */
export function parseVwp1Header(headerBytes: Uint8Array, expectedFileBytes: number): Vwp1Header
{
    return parseHeader(headerBytes, expectedFileBytes, true, true);
}

/**
 * 解析完整 VWP1 世界包（校验头/表 CRC、manifest、内嵌资产/贴图 CRC 与 magic；不在此阶段解码全部页/贴图）。
 *
 * @param buffer 完整世界包字节（ArrayBuffer 或 Uint8Array）
 */
export function parseVwp1(buffer: ArrayBuffer | Uint8Array): Vwp1Parsed
{
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);

    return parseCore(bytes, bytes.byteLength, false);
}

/**
 * 稀疏引导前缀解析（Range 模式）：只要求前缀覆盖 Header+Manifest+Asset/Texture/Material/Instance 表；
 * 校验头/表 CRC；内嵌资产/贴图偏移保持绝对世界偏移，随后可按 `worldByteOffset` 发 HTTP Range。
 *
 * @param prefixBytes 连续前缀字节
 * @param fileBytes 世界包总字节数（来自 Content-Range total / Content-Length）
 */
export function parseVwp1Prefix(prefixBytes: Uint8Array, fileBytes: number): Vwp1Parsed
{
    return parseCore(prefixBytes, fileBytes, true);
}

/**
 * 内嵌资产引导前缀的 Range 字节段：输入资产前 256 B（从世界文件 `asset.offset` 起读），
 * 返回 Header+码本+元数据+目录+RootData 的绝对世界字节段（可一次 HTTP Range 取回）。
 */
export function getVwp1AssetBootstrapRange(parsed: Vwp1Parsed, assetId: string, assetHeaderBytes: Uint8Array): Vwp1AssetBootstrapRange
{
    const entry = parsed.assetMap.get(assetId);

    if (!entry) throw new Error(`VWP1 未知资产：${assetId}`);
    const header = parseVgcBootstrapHeader(assetHeaderBytes, entry.length);

    return {
        assetId,
        worldByteOffset: entry.offset,
        byteLength: getVgcBootstrapEnd(header),
        header,
    };
}

/**
 * 由内嵌资产的引导前缀解析其 SliceDir 并返回指定 slice 的**世界级绝对字节段**（Range 可用）。
 * `assetBootstrapBytes` 长度需 >= 该资产 `getVgcBootstrapEnd(header)`。
 */
export function resolveVwp1SliceRange(parsed: Vwp1Parsed, assetId: string, sliceIndex: number, assetBootstrapBytes: Uint8Array): Vwp1SliceRange
{
    const entry = parsed.assetMap.get(assetId);

    if (!entry) throw new Error(`VWP1 未知资产：${assetId}`);
    const vgc = parseVgcStreaming(assetBootstrapBytes, entry.length);

    if (!Number.isInteger(sliceIndex) || sliceIndex < 0 || sliceIndex >= vgc.sliceEntries.length)
    {
        throw new Error(`VWP1 资产 ${assetId} sliceIndex=${sliceIndex} 越界（sliceCount=${vgc.sliceEntries.length}）`);
    }
    const slice = vgc.sliceEntries[sliceIndex];

    return {
        assetId,
        sliceIndex,
        worldByteOffset: entry.offset + slice.byteOffset,
        byteLength: slice.byteLength,
        sliceCount: vgc.sliceEntries.length,
        pagesPerSlice: vgc.header.pagesPerSlice,
    };
}

/**
 * 便捷入口：世界已完整载入内存时，直接从内嵌资产字节解析并返回指定 slice 的绝对字节段。
 */
export function resolveVwp1SliceRangeFromParsed(parsed: Vwp1Parsed, assetId: string, sliceIndex: number): Vwp1SliceRange
{
    const entry = parsed.assetMap.get(assetId);

    if (!entry) throw new Error(`VWP1 未知资产：${assetId}`);
    const bytes = parsed.getAssetBytes(assetId);
    const header = parseVgcBootstrapHeader(bytes.subarray(0, Math.min(bytes.byteLength, VGC1_HEADER_BYTES)), entry.length);
    const bootstrapEnd = getVgcBootstrapEnd(header);

    return resolveVwp1SliceRange(parsed, assetId, sliceIndex, bytes.subarray(0, bootstrapEnd));
}
