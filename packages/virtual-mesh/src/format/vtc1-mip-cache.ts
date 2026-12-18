/**
 * VTC1 mip 缓存容器 VTCM（feng3d 原创 MIT；核心冲刺 E2）。
 *
 * 离线预生成 BC1/BC5/BC4x3 level ≥1 mip 载荷（与运行时 `generateVtc1MipChain` 逐字节一致），
 * 运行时按需作为 sidecar（`<url>.mip`）拉取并校验后直接上传，免去主线程/Worker CPU 重编码。
 * 布局（小端）：
 * - 0: magic `VTCM`（0x4d435456）
 * - 4: version u16 (=1) + mipLevelCount u16（含 level 0 的完整链层数）
 * - 8: sourceBytes u32 + sourceCrc32 u32（对应 VTC1 源整文件长度/CRC32，防缓存与源不匹配）
 * - 16: width u32 + height u32
 * - 24: encoding u8 + semantic u8 + colorSpace u8 + reserved u8 (0)
 * - 28: headerCrc32 u32（bytes[0..28) 的 CRC32）
 * - 32: payloadBytes u32 + payloadCrc32 u32（payload 区 bytes[40..) 的 CRC32）
 * - 40: 依次 level 1..mipLevelCount-1 各自 `payloadBytes` 字节（无填充；level 0 复用 VTC1 原 payload）
 *
 * 任意损坏/版本不符/与源 VTC1 不匹配/尾随字节均抛带 `VTCM` 前缀的 Error，不回退到半成品。
 */
import { VTC1_HEADER_BYTES, parseVtc1Header } from './vtc1';
import {
    computeVtc1LevelGpuBytes,
    fullMipLevelCount,
    generateVtc1MipChain,
    type GenerateVtc1MipChainOptions,
    type Vtc1MipChain,
    type Vtc1MipLevel,
} from './vtc1-mip';

export const VTC1_MIP_CACHE_MAGIC = 0x4d435456; // "VTCM"
export const VTC1_MIP_CACHE_VERSION = 1;
export const VTC1_MIP_CACHE_HEADER_BYTES = 40;

/** VTCM 头/载荷摘要（统计/测试口径）。 */
export interface Vtc1MipCacheInfo
{
    readonly version: number;
    readonly mipLevelCount: number;
    readonly sourceBytes: number;
    readonly sourceCrc32: number;
    readonly width: number;
    readonly height: number;
    readonly encoding: number;
    readonly semantic: number;
    readonly colorSpace: number;
    readonly payloadBytes: number;
    readonly payloadCrc32: number;
    readonly headerCrc32: number;
    readonly cacheBytes: number;
}

/** 从 VTCM 还原的 VTC1 mip 链（level 0 为源 VTC1 payload 视图）。 */
export interface Vtc1MipCacheChain extends Vtc1MipChain
{
    readonly cacheInfo: Vtc1MipCacheInfo;
    readonly cacheMs: number;
}

let crcTable: Uint32Array | null = null;

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number
{
    if (!crcTable)
    {
        crcTable = new Uint32Array(256);
        for (let i = 0; i < 256; i++)
        {
            let c = i;

            for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
            crcTable[i] = c >>> 0;
        }
    }
    let crc = 0xffffffff;

    for (let i = start; i < end; i++) crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);

    return (crc ^ 0xffffffff) >>> 0;
}

function writeU16(out: Uint8Array, off: number, v: number): void
{
    out[off] = v & 0xff;
    out[off + 1] = (v >>> 8) & 0xff;
}

function writeU32(out: Uint8Array, off: number, v: number): void
{
    out[off] = v & 0xff;
    out[off + 1] = (v >>> 8) & 0xff;
    out[off + 2] = (v >>> 16) & 0xff;
    out[off + 3] = (v >>> 24) & 0xff;
}

function readU16(bytes: Uint8Array, off: number): number
{
    return bytes[off] | (bytes[off + 1] << 8);
}

function readU32(bytes: Uint8Array, off: number): number
{
    return (bytes[off] | (bytes[off + 1] << 8) | (bytes[off + 2] << 16) | (bytes[off + 3] << 24)) >>> 0;
}

/**
 * 生成 VTCM 缓存字节（完整 mip 链；level 0 不重复存储）。
 *
 * @param vtc1Bytes 源 VTC1 完整字节
 * @param options 可选：`maxMipLevels`（默认完整链）与 `normalAware`；也可直接传 `mipChain` 复用
 */
export function buildVtc1MipCache(
    vtc1Bytes: Uint8Array,
    options: GenerateVtc1MipChainOptions & { readonly mipChain?: Vtc1MipChain } = {},
): Uint8Array
{
    const header = parseVtc1Header(vtc1Bytes);
    const chain = options.mipChain ?? generateVtc1MipChain(vtc1Bytes, options);
    const count = chain.mipLevelCount;

    if (count !== chain.levels.length) throw new Error(`VTCM 生成失败：mipLevelCount=${count} 与 levels=${chain.levels.length} 不一致`);
    if (chain.levels[0].width !== header.width || chain.levels[0].height !== header.height)
    {
        throw new Error(`VTCM 生成失败：mip chain 尺寸与 VTC1 头不一致（${chain.levels[0].width}x${chain.levels[0].height} vs ${header.width}x${header.height}）`);
    }
    let payloadBytes = 0;

    for (let level = 1; level < count; level++) payloadBytes += chain.levels[level].payload.byteLength;
    const out = new Uint8Array(VTC1_MIP_CACHE_HEADER_BYTES + payloadBytes);

    writeU32(out, 0, VTC1_MIP_CACHE_MAGIC);
    writeU16(out, 4, VTC1_MIP_CACHE_VERSION);
    writeU16(out, 6, count);
    writeU32(out, 8, vtc1Bytes.byteLength);
    writeU32(out, 12, crc32(vtc1Bytes));
    writeU32(out, 16, header.width);
    writeU32(out, 20, header.height);
    out[24] = header.encoding & 0xff;
    out[25] = header.semantic & 0xff;
    out[26] = header.colorSpace & 0xff;
    out[27] = 0;
    writeU32(out, 28, crc32(out, 0, 28));
    writeU32(out, 32, payloadBytes);
    let off = VTC1_MIP_CACHE_HEADER_BYTES;

    for (let level = 1; level < count; level++)
    {
        const payload = chain.levels[level].payload;

        out.set(payload, off);
        off += payload.byteLength;
    }
    writeU32(out, 36, crc32(out, VTC1_MIP_CACHE_HEADER_BYTES, out.byteLength));

    return out;
}

/**
 * 解析并校验 VTCM 缓存（必须与源 VTC1 字节匹配），还原完整 mip 链。
 *
 * @param cacheBytes VTCM 字节
 * @param sourceBytes 对应的源 VTC1 完整字节
 * @throws 任意结构/CRC/兼容性错误均抛 `VTCM` 前缀 Error
 */
export function parseVtc1MipCache(cacheBytes: Uint8Array, sourceBytes: Uint8Array): Vtc1MipCacheChain
{
    const t0 = performance.now();

    if (cacheBytes.byteLength < VTC1_MIP_CACHE_HEADER_BYTES) throw new Error(`VTCM 长度不足：${cacheBytes.byteLength} B`);
    if (readU32(cacheBytes, 0) !== VTC1_MIP_CACHE_MAGIC) throw new Error('VTCM magic 不匹配（应为 VTCM）');
    const version = readU16(cacheBytes, 4);

    if (version !== VTC1_MIP_CACHE_VERSION) throw new Error(`VTCM 版本不支持：${version}`);
    const mipLevelCount = readU16(cacheBytes, 6);
    const sourceBytesLen = readU32(cacheBytes, 8);
    const sourceCrc32 = readU32(cacheBytes, 12);
    const width = readU32(cacheBytes, 16);
    const height = readU32(cacheBytes, 20);
    const encoding = cacheBytes[24];
    const semantic = cacheBytes[25];
    const colorSpace = cacheBytes[26];
    const reserved = cacheBytes[27];
    const headerCrc32 = readU32(cacheBytes, 28);
    const payloadBytes = readU32(cacheBytes, 32);
    const payloadCrc32 = readU32(cacheBytes, 36);

    if (reserved !== 0) throw new Error(`VTCM 保留字节非零：${reserved}`);
    if (crc32(cacheBytes, 0, 28) !== headerCrc32) throw new Error('VTCM 头 CRC 不匹配');
    if (cacheBytes.byteLength !== VTC1_MIP_CACHE_HEADER_BYTES + payloadBytes)
    {
        throw new Error(`VTCM 长度不匹配：${cacheBytes.byteLength} != ${VTC1_MIP_CACHE_HEADER_BYTES + payloadBytes}`);
    }
    if (crc32(cacheBytes, VTC1_MIP_CACHE_HEADER_BYTES, cacheBytes.byteLength) !== payloadCrc32) throw new Error('VTCM 载荷 CRC 不匹配');

    const header = parseVtc1Header(sourceBytes);
    const full = fullMipLevelCount(header.width, header.height);

    if (sourceBytesLen !== sourceBytes.byteLength) throw new Error(`VTCM 源长度不匹配：${sourceBytesLen} != ${sourceBytes.byteLength}`);
    if (sourceCrc32 !== crc32(sourceBytes)) throw new Error('VTCM 源 VTC1 CRC 不匹配（缓存与贴图不匹配或已过期）');
    if (width !== header.width || height !== header.height) throw new Error(`VTCM 尺寸不匹配：${width}x${height} != ${header.width}x${header.height}`);
    if (encoding !== header.encoding || semantic !== header.semantic || colorSpace !== header.colorSpace)
    {
        throw new Error(`VTCM 格式摘要不匹配：enc=${encoding}/sem=${semantic}/cs=${colorSpace} vs ${header.encoding}/${header.semantic}/${header.colorSpace}`);
    }
    if (mipLevelCount !== full) throw new Error(`VTCM mip 层数不匹配：${mipLevelCount} != ${full}`);
    if (mipLevelCount < 1) throw new Error('VTCM mip 层数非法');
    const basePayload = sourceBytes.subarray(VTC1_HEADER_BYTES);
    const levels: Vtc1MipLevel[] = [{
        level: 0,
        width: header.width,
        height: header.height,
        blocksX: header.blocksX,
        blocksY: header.blocksY,
        payload: basePayload,
        payloadBytes: basePayload.byteLength,
    }];
    let off = VTC1_MIP_CACHE_HEADER_BYTES;

    for (let level = 1; level < mipLevelCount; level++)
    {
        const w = Math.max(1, header.width >> level);
        const h = Math.max(1, header.height >> level);
        const expected = computeVtc1LevelGpuBytes(header.encoding, w, h);

        if (off + expected > cacheBytes.byteLength) throw new Error(`VTCM 第 ${level} 层载荷截断（需要 ${expected} B）`);
        const payload = cacheBytes.subarray(off, off + expected);

        off += expected;
        if (payload.byteLength !== expected) throw new Error(`VTCM 第 ${level} 层长度非法：${payload.byteLength} != ${expected}`);
        levels.push({
            level,
            width: w,
            height: h,
            blocksX: (w + 3) >> 2,
            blocksY: (h + 3) >> 2,
            payload,
            payloadBytes: payload.byteLength,
        });
    }
    if (off !== cacheBytes.byteLength) throw new Error(`VTCM 尾随字节：${cacheBytes.byteLength - off}`);

    return {
        header,
        mipLevelCount,
        levels,
        reencodeMs: 0,
        cacheMs: performance.now() - t0,
        cacheInfo: {
            version,
            mipLevelCount,
            sourceBytes: sourceBytesLen,
            sourceCrc32,
            width,
            height,
            encoding,
            semantic,
            colorSpace,
            payloadBytes,
            payloadCrc32,
            headerCrc32,
            cacheBytes: cacheBytes.byteLength,
        },
    };
}
