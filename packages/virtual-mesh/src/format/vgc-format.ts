/**
 * VGC1（Virtual Geometry Compressed container v1）压缩分片容器格式解析（feng3d 原创，MIT）。
 *
 * 格式规范见 docs/virtual-mesh-codec.md。本文件只解析容器索引/元数据并还原出与
 * `parseVgm` 结构一致的 `VgmParsed`（供 #1055 运行时、CPU 参考与静态基线直接消费）；
 * 页数据的解码（VGS1 记录 → VMZ8 流）在 `vgs1-decoder.ts` / `vgc-decode.ts`。
 *
 * 支持三种元数据编码：
 * - codec 1 = VMT3（从 VMT3 反量化还原簇/组/页表，量化误差边界见文档）；
 * - codec 2 = 原始 `.vgm` 元数据前缀（无损；用于 VMT3 无法表示的极小/仅根页资产）；
 * - codec 3 = VMR3（VGC1 v1.1 新增：VMT3 payload 的分块静态 rANS4 熵压缩，解压 bit-exact 后走 codec 1 还原）。
 */
import {
    INVALID_GROUP,
    INVALID_PAGE,
    VGM_MAGIC,
    VGM_VERSION,
    VMZ8_MAGIC,
    parseVgmHeader,
    type Vec3Tuple,
    type VgmClusterTable,
    type VgmGroupInfo,
    type VgmHeader,
    type VgmPageInfo,
    type VgmParsed,
} from './vgm-format';
import { decodeVmr3 } from './vmr3-decoder';

export const VGC1_MAGIC = 0x31434756; // "VGC1"
export const VGC1_MAJOR = 1;
/** 解码器支持的最高次版本：1.0（Phase A）/ 1.1（新增 metadataCodec=3 VMR3 元数据熵压缩）。 */
export const VGC1_MINOR = 1;
export const VGC1_HEADER_BYTES = 256;
export const VGC1_ALIGNMENT = 64;
export const VGC1_PAGE_RECORD_VGS1 = 1;
export const VGC1_META_VMT3 = 1;
export const VGC1_META_RAW_PREFIX = 2;
export const VGC1_META_VMT3_RANS = 3;
export const VSL1_MAGIC = 0x314c5356; // "VSL1"
export const VMT3_MAGIC = 0x33544d56; // "VMT3"
export const VGL_SLICE_HEADER_BYTES = 32;
export const VGC1_PAGE_ENTRY_BYTES = 32;
export const VGC1_SLICE_ENTRY_BYTES = 32;

const VGM_HEADER_BYTES = 128;
const CLUSTER_META_BYTES = 80;
const PAGE_DIR_BYTES = 32;
const GROUP_DIR_BYTES = 16;
const VMT3_HEADER_BYTES = 16;
const VGC1_KNOWN_FLAGS_MASK = 0x1f13; // bit0 HAS_UVS | bit1 POS15 | bit4 VMZ8 | bits8..12 posBits

/** VGC1 文件头（256 B，little-endian）。 */
export interface VgcHeader
{
    readonly magic: number;
    readonly majorVersion: number;
    readonly minorVersion: number;
    readonly flags: number;
    readonly totalClusters: number;
    readonly totalPages: number;
    readonly rootPageCount: number;
    readonly maxLodLevel: number;
    readonly sourceTriangleCount: number;
    readonly sourceVertexCount: number;
    readonly totalDagTriangles: number;
    readonly maxPageBytes: number;
    readonly totalGroups: number;
    readonly totalGroupDeps: number;
    readonly rootGroupId: number;
    readonly numCodebooks: number;
    readonly pagesPerSlice: number;
    readonly fileBytes: number;
    readonly metadataOffset: number;
    readonly metadataStoredBytes: number;
    readonly metadataRawBytes: number;
    readonly codebookOffset: number;
    readonly codebookBlobBytes: number;
    readonly sliceCount: number;
    readonly sliceDirOffset: number;
    readonly pageDirOffset: number;
    readonly rootDataOffset: number;
    readonly rootDataBytes: number;
    readonly metadataCrc32: number;
    readonly codebookCrc32: number;
    readonly sliceDirCrc32: number;
    readonly pageDirCrc32: number;
    readonly rootDataCrc32: number;
    readonly pageRecordFormat: number;
    readonly metadataCodec: number;
    readonly aabbMin: Vec3Tuple;
    readonly aabbMax: Vec3Tuple;
    readonly totalCompressedPageBytes: number;
    readonly totalDecodedBytes: number;
    readonly physOrderOffset: number;
    readonly physOrderBytes: number;
    readonly physOrderCrc32: number;
    readonly headerBytes: number;
    readonly alignment: number;
    readonly headerCrc32: number;
}

/** 逻辑 pageId 对应的页目录项（VGC1 PageDir，32 B）。 */
export interface VgcPageEntry
{
    readonly pageId: number;
    /** 绝对文件偏移：根页指向 RootData 中的 VMZ8 blob；非根页指向 slice 内的 VGS1 记录 */
    readonly byteOffset: number;
    /** 存储字节数：根页 = VMZ8 wire 字节；非根页 = VGS1 记录字节 */
    readonly compressedBytes: number;
    /** 解码后 GPU 页载荷字节数（与 `.vgm` 页目录 decodedByteSize 一致） */
    readonly decodedByteSize: number;
    readonly clusterStart: number;
    readonly clusterCount: number;
    readonly lodLevel: number;
    /** VMZ8 页头 flags（bit0 hasUVs / bit1 pos15 / bit4 VMZ8） */
    readonly pageFlags: number;
    /** 存储字节的 CRC32（根页 = VMZ8 blob；非根页 = VGS1 记录） */
    readonly crc32: number;
    readonly isRoot: boolean;
}

/** 切片目录项（VGC1 SliceDir，32 B）。 */
export interface VgcSliceEntry
{
    readonly sliceIndex: number;
    readonly byteOffset: number;
    readonly byteLength: number;
    readonly firstPhysRank: number;
    readonly pageCount: number;
    readonly lodLevel: number;
    /** 整个 slice（32 B 头 + 载荷）的 CRC32 */
    readonly crc32: number;
}

/** VGC1 解析结果：容器目录 + 还原出的 `.vgm` 语义表。 */
export interface VgcParsed
{
    readonly header: VgcHeader;
    /** 与 `parseVgm` 同结构的还原表（pages[].byteOffset/byteSize 指向 VGC1 存储记录） */
    readonly parsed: VgmParsed;
    readonly pageEntries: readonly VgcPageEntry[];
    readonly sliceEntries: readonly VgcSliceEntry[];
    /** 物理 rank → 逻辑 pageId（仅非根页；长度 = totalPages - rootPageCount） */
    readonly physOrder: Uint32Array;
    /** 逻辑 pageId → 物理 rank（根页与未映射页为 -1） */
    readonly pidToPhysRank: Int32Array;
    readonly codebookBlob: Uint8Array;
    readonly numCodebooks: number;
    readonly vgsFlags: number;
    /** 元数据段原始字节（VMT3 或 RAW prefix，不含根页数据） */
    readonly metadata: Uint8Array;
}

// ---------------------------------------------------------------------------
// CRC32（lazy table，零模块级副作用）
// ---------------------------------------------------------------------------

let _crc32Table: Uint32Array | null = null;

function getCrc32Table(): Uint32Array
{
    if (_crc32Table) return _crc32Table;
    const t = new Uint32Array(256);

    for (let n = 0; n < 256; n++)
    {
        let c = n;

        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        t[n] = c >>> 0;
    }
    _crc32Table = t;

    return t;
}

/** CRC-32/ISO-HDLC（与离线编码器 `vgc-codec.mjs` 一致）。 */
export function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number
{
    const table = getCrc32Table();
    let c = 0xffffffff;

    for (let i = start; i < end; i++) c = table[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);

    return (c ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------------------
// 头/目录解析与校验
// ---------------------------------------------------------------------------

function readU32(dv: DataView, off: number): number
{
    return dv.getUint32(off, true);
}

function readU64(dv: DataView, off: number): number
{
    return Number(dv.getBigUint64(off, true));
}

function requireBounds(len: number, off: number, size: number, what: string): void
{
    if (!Number.isFinite(off) || !Number.isFinite(size) || off < 0 || size < 0 || off + size > len)
    {
        throw new Error(`VGC1 ${what}越界：offset=${off} size=${size} 文件/段长=${len}`);
    }
}

function parseVgcHeaderBytes(bytes: Uint8Array, expectedFileBytes: number): VgcHeader
{
    const len = bytes.byteLength;

    if (len < VGC1_HEADER_BYTES) throw new Error(`VGC1 文件过短：${len} B（至少 ${VGC1_HEADER_BYTES} B）`);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const magic = readU32(dv, 0);

    if (magic !== VGC1_MAGIC) throw new Error(`VGC1 magic 不匹配：0x${magic.toString(16)}（期望 VGC1=0x${VGC1_MAGIC.toString(16)}）`);
    const majorVersion = dv.getUint16(4, true);
    const minorVersion = dv.getUint16(6, true);

    if (majorVersion !== VGC1_MAJOR) throw new Error(`VGC1 主版本不支持：${majorVersion}（本解码器支持 ${VGC1_MAJOR}.x）`);

    if (minorVersion > VGC1_MINOR) throw new Error(`VGC1 次版本 ${minorVersion} 高于解码器支持的 ${VGC1_MINOR}，请更新解码器`);
    const storedHeaderCrc = readU32(dv, 248);
    const calcHeaderCrc = crc32(bytes, 0, 248);

    if (storedHeaderCrc !== calcHeaderCrc)
    {
        throw new Error(`VGC1 文件头 CRC 不匹配：存储 0x${storedHeaderCrc.toString(16)} 计算 0x${calcHeaderCrc.toString(16)}`);
    }
    const headerBytes = readU32(dv, 224);
    const alignment = readU32(dv, 228);

    if (headerBytes !== VGC1_HEADER_BYTES) throw new Error(`VGC1 headerBytes=${headerBytes}（期望 ${VGC1_HEADER_BYTES}）`);

    if (alignment !== VGC1_ALIGNMENT) throw new Error(`VGC1 alignment=${alignment}（期望 ${VGC1_ALIGNMENT}）`);
    const fileBytes = readU64(dv, 64);

    if (!Number.isSafeInteger(expectedFileBytes) || expectedFileBytes <= 0)
    {
        throw new Error(`VGC1 期望文件字节数非法：${expectedFileBytes}`);
    }
    if (fileBytes !== expectedFileBytes) throw new Error(`VGC1 文件字节数不匹配：头声明 ${fileBytes}，实际 ${expectedFileBytes}（可能截断或有多余尾部）`);
    const flags = readU32(dv, 8);

    if ((flags & ~VGC1_KNOWN_FLAGS_MASK) !== 0) throw new Error(`VGC1 含不支持的 flags 位：0x${flags.toString(16)}`);

    if ((flags & 16) === 0) throw new Error('VGC1 flags 缺少 VMZ8（bit4）标记');
    const pageRecordFormat = readU32(dv, 152);
    const metadataCodec = readU32(dv, 156);

    if (pageRecordFormat !== VGC1_PAGE_RECORD_VGS1) throw new Error(`VGC1 不支持的页记录格式：${pageRecordFormat}`);

    if (metadataCodec !== VGC1_META_VMT3 && metadataCodec !== VGC1_META_RAW_PREFIX && metadataCodec !== VGC1_META_VMT3_RANS) throw new Error(`VGC1 不支持的元数据编码：${metadataCodec}`);

    if (metadataCodec === VGC1_META_VMT3_RANS && minorVersion < 1) throw new Error(`VGC1 metadataCodec=3（VMR3）要求 minorVersion >= 1（实际 ${minorVersion}）`);
    const pagesPerSlice = readU32(dv, 60);

    if (pagesPerSlice < 1 || pagesPerSlice > 0xffff) throw new Error(`VGC1 pagesPerSlice 非法：${pagesPerSlice}`);

    return {
        magic,
        majorVersion,
        minorVersion,
        flags,
        totalClusters: readU32(dv, 12),
        totalPages: readU32(dv, 16),
        rootPageCount: readU32(dv, 20),
        maxLodLevel: readU32(dv, 24),
        sourceTriangleCount: readU32(dv, 28),
        sourceVertexCount: readU32(dv, 32),
        totalDagTriangles: readU32(dv, 36),
        maxPageBytes: readU32(dv, 40),
        totalGroups: readU32(dv, 44),
        totalGroupDeps: readU32(dv, 48),
        rootGroupId: readU32(dv, 52),
        numCodebooks: readU32(dv, 56),
        pagesPerSlice,
        fileBytes,
        metadataOffset: readU64(dv, 72),
        metadataStoredBytes: readU32(dv, 80),
        metadataRawBytes: readU32(dv, 84),
        codebookOffset: readU64(dv, 88),
        codebookBlobBytes: readU32(dv, 96),
        sliceCount: readU32(dv, 100),
        sliceDirOffset: readU64(dv, 104),
        pageDirOffset: readU64(dv, 112),
        rootDataOffset: readU64(dv, 120),
        rootDataBytes: readU32(dv, 128),
        metadataCrc32: readU32(dv, 132),
        codebookCrc32: readU32(dv, 136),
        sliceDirCrc32: readU32(dv, 140),
        pageDirCrc32: readU32(dv, 144),
        rootDataCrc32: readU32(dv, 148),
        pageRecordFormat,
        metadataCodec,
        aabbMin: [dv.getFloat32(160, true), dv.getFloat32(164, true), dv.getFloat32(168, true)],
        aabbMax: [dv.getFloat32(176, true), dv.getFloat32(180, true), dv.getFloat32(184, true)],
        totalCompressedPageBytes: readU64(dv, 192),
        totalDecodedBytes: readU64(dv, 200),
        physOrderOffset: readU64(dv, 208),
        physOrderBytes: readU32(dv, 216),
        physOrderCrc32: readU32(dv, 220),
        headerBytes,
        alignment,
        headerCrc32: storedHeaderCrc,
    };
}

/**
 * 仅解析/校验 VGC1 文件头（256 B）并核对声明的总字节数（#1059 流式引导第一步：探测头）。
 *
 * @param headerBytes 至少 256 B 的头字节（可为前缀缓冲区的起始切片）
 * @param fileBytes 资产总字节数（来自 HTTP Content-Range 的 total / Content-Length）
 */
export function parseVgcBootstrapHeader(headerBytes: Uint8Array, fileBytes: number): VgcHeader
{
    return parseVgcHeaderBytes(headerBytes, fileBytes);
}

/** 引导前缀终点（= RootData 段末尾；所有索引/码本/元数据/根页字节均位于 [0, indexEnd)）。 */
export function getVgcBootstrapEnd(header: VgcHeader): number
{
    return header.rootDataOffset + header.rootDataBytes;
}

/**
 * 解析 VGC1 容器索引与元数据（不读取/校验 slice 载荷；切片载荷在解码对应页时校验）。
 *
 * 截断/非法 magic/未知版本/CRC 不匹配/目录越界/切片重叠等均抛出带 `VGC1` 前缀的错误。
 */
export function parseVgc(buffer: ArrayBuffer): VgcParsed
{
    return parseVgcCore(new Uint8Array(buffer), buffer.byteLength, false);
}

/**
 * #1059 流式引导入口：用连续引导前缀（`[0, getVgcBootstrapEnd(header))`，即 Header + 码本 +
 * 元数据 + PageDir/SliceDir/PhysOrder + RootData）解析 VGC1 索引，不读取任何 slice 载荷/头。
 *
 * 与 `parseVgc` 的差异（v1 格式契约不变，仅引导阶段放宽）：
 * - 文件长度以 `fileBytes`（HTTP 总长/Content-Range total）校验，而非前缀长度；
 * - 段/页/切片目录的越界与重叠校验仍针对完整文件长度执行；索引段 CRC 仍全部校验；
 * - 各 slice 的 `VSL1` 头字段/整体 CRC/载荷 CRC/页记录 CRC 延后到按需解码该 slice 时由
 *   `decodeVgcSliceRange` / `verifySliceBytes` 校验（不静默跳过：损坏 slice 解码时仍抛 `VGC1` 错误）。
 */
export function parseVgcStreaming(prefixBytes: Uint8Array, fileBytes: number): VgcParsed
{
    return parseVgcCore(prefixBytes, fileBytes, true);
}

/** `parseVgc` / `parseVgcStreaming` 共用实现。sparse=true 时 bytes 只需覆盖引导前缀。 */
function parseVgcCore(bytes: Uint8Array, expectedFileBytes: number, sparse: boolean): VgcParsed
{
    const header = parseVgcHeaderBytes(bytes, expectedFileBytes);

    if (sparse)
    {
        const bootstrapEnd = getVgcBootstrapEnd(header);

        if (bootstrapEnd > bytes.byteLength)
        {
            throw new Error(`VGC1 流式引导前缀过短：需要 ${bootstrapEnd} B（Header+索引+元数据+RootData），实际 ${bytes.byteLength} B`);
        }
    }
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const {
        totalClusters: N, totalPages: P, rootPageCount: R,
        numCodebooks, pagesPerSlice, sliceCount, metadataStoredBytes, codebookBlobBytes,
    } = header;

    if (P === 0) throw new Error('VGC1 totalPages=0 非法');

    if (R < 1 || R > P) throw new Error(`VGC1 rootPageCount=${R} 非法（totalPages=${P}）`);
    const nonRoot = P - R;
    const expectSlices = nonRoot === 0 ? 0 : Math.ceil(nonRoot / pagesPerSlice);

    if (sliceCount !== expectSlices) throw new Error(`VGC1 sliceCount=${sliceCount} 与 nonRoot=${nonRoot}/pagesPerSlice=${pagesPerSlice} 不一致`);
    const pageDirBytes = P * VGC1_PAGE_ENTRY_BYTES;
    const sliceDirBytes = sliceCount * VGC1_SLICE_ENTRY_BYTES;
    const nonRootPhysBytes = nonRoot * 4;

    if (header.physOrderBytes !== nonRootPhysBytes) throw new Error(`VGC1 physOrderBytes=${header.physOrderBytes}（期望 ${nonRootPhysBytes}）`);

    if (numCodebooks === 0 ? codebookBlobBytes !== 0 : codebookBlobBytes === 0)
    {
        throw new Error(`VGC1 numCodebooks=${numCodebooks} 与 codebookBlobBytes=${codebookBlobBytes} 不一致`);
    }
    // 段边界/对齐/单调布局
    const sections: Array<{ name: string; off: number; size: number }> = [
        { name: 'codebook', off: header.codebookOffset, size: codebookBlobBytes },
        { name: 'metadata', off: header.metadataOffset, size: metadataStoredBytes },
        { name: 'pageDir', off: header.pageDirOffset, size: pageDirBytes },
        { name: 'sliceDir', off: header.sliceDirOffset, size: sliceDirBytes },
        { name: 'physOrder', off: header.physOrderOffset, size: nonRootPhysBytes },
        { name: 'rootData', off: header.rootDataOffset, size: header.rootDataBytes },
    ];
    let prevEnd = VGC1_HEADER_BYTES;

    for (const sec of sections)
    {
        if (sec.off % VGC1_ALIGNMENT !== 0) throw new Error(`VGC1 ${sec.name} 段偏移 ${sec.off} 未按 ${VGC1_ALIGNMENT} B 对齐`);

        if (sec.off < prevEnd) throw new Error(`VGC1 ${sec.name} 段与上一段重叠（off=${sec.off} < prevEnd=${prevEnd}）`);
        requireBounds(expectedFileBytes, sec.off, sec.size, `${sec.name} 段`);
        prevEnd = sec.off + sec.size;
    }
    // 段 CRC
    const checkCrc = (name: string, off: number, size: number, stored: number): void =>
    {
        const calc = crc32(bytes, off, off + size);

        if (calc !== stored) throw new Error(`VGC1 ${name} 段 CRC 不匹配：存储 0x${stored.toString(16)} 计算 0x${calc.toString(16)}`);
    };

    checkCrc('codebook', header.codebookOffset, codebookBlobBytes, header.codebookCrc32);
    checkCrc('metadata', header.metadataOffset, metadataStoredBytes, header.metadataCrc32);
    checkCrc('pageDir', header.pageDirOffset, pageDirBytes, header.pageDirCrc32);
    checkCrc('sliceDir', header.sliceDirOffset, sliceDirBytes, header.sliceDirCrc32);
    checkCrc('physOrder', header.physOrderOffset, nonRootPhysBytes, header.physOrderCrc32);
    checkCrc('rootData', header.rootDataOffset, header.rootDataBytes, header.rootDataCrc32);

    // physOrder：rank -> logical pageId
    const physOrder = new Uint32Array(nonRoot);
    const pidToPhysRank = new Int32Array(P).fill(-1);
    const seenPid = new Uint8Array(P);

    for (let r = 0; r < nonRoot; r++)
    {
        const pid = readU32(dv, header.physOrderOffset + r * 4);

        if (pid < R || pid >= P) throw new Error(`VGC1 physOrder[${r}]=${pid} 超出非根页范围 [${R}, ${P})`);

        if (seenPid[pid]) throw new Error(`VGC1 physOrder 重复 pageId=${pid}`);
        seenPid[pid] = 1;
        physOrder[r] = pid;
        pidToPhysRank[pid] = r;
    }

    // PageDir
    const pageEntries: VgcPageEntry[] = new Array(P);
    const hasUvs = (header.flags & 1) !== 0;
    const pos15 = (header.flags & 2) !== 0;
    let clusterCursor = 0;
    let decodedSum = 0;
    let compressedSum = 0;
    let rootCursor = 0;

    for (let p = 0; p < P; p++)
    {
        const o = header.pageDirOffset + p * VGC1_PAGE_ENTRY_BYTES;
        const byteOffset = readU64(dv, o);
        const compressedBytes = readU32(dv, o + 8);
        const decodedByteSize = readU32(dv, o + 12);
        const clusterStart = readU32(dv, o + 16);
        const clusterCount = readU32(dv, o + 20);
        const lodLevel = dv.getUint16(o + 24, true);
        const pageFlags = dv.getUint16(o + 26, true);
        const pageCrc = readU32(dv, o + 28);
        const isRoot = p < R;

        if (clusterStart !== clusterCursor) throw new Error(`VGC1 页 ${p} clusterStart=${clusterStart} 与连续累计 ${clusterCursor} 不一致`);
        clusterCursor += clusterCount;
        if (decodedByteSize > header.maxPageBytes || (decodedByteSize & 3) !== 0)
        {
            throw new Error(`VGC1 页 ${p} decodedByteSize=${decodedByteSize} 非法（maxPageBytes=${header.maxPageBytes}）`);
        }
        decodedSum += decodedByteSize;
        if ((pageFlags & 1) !== (hasUvs ? 1 : 0) || ((pageFlags & 2) !== 0) !== pos15)
        {
            throw new Error(`VGC1 页 ${p} pageFlags=0x${pageFlags.toString(16)} 与文件头 flags=0x${header.flags.toString(16)} 不一致`);
        }
        if (isRoot)
        {
            if (byteOffset !== header.rootDataOffset + rootCursor)
            {
                throw new Error(`VGC1 根页 ${p} 偏移 ${byteOffset} 与连续 RootData 偏移 ${header.rootDataOffset + rootCursor} 不一致`);
            }
            requireBounds(expectedFileBytes, byteOffset, compressedBytes, `根页 ${p}`);
            if (compressedBytes < 92 || readU32(dv, byteOffset) !== VMZ8_MAGIC) throw new Error(`VGC1 根页 ${p} 缺少 VMZ8 magic`);
            // 根页字节 CRC 在解码时校验（RootData 段 CRC 已在索引解析阶段校验）
            rootCursor += compressedBytes;
        }
        else
        {
            requireBounds(expectedFileBytes, byteOffset, compressedBytes, `页 ${p} VGS1 记录`);
            // 非根页记录 CRC 在解码对应页/slice 时校验（流式场景避免引导阶段读取全部页载荷）
            compressedSum += compressedBytes;
        }
        pageEntries[p] = {
            pageId: p,
            byteOffset,
            compressedBytes,
            decodedByteSize,
            clusterStart,
            clusterCount,
            lodLevel,
            pageFlags,
            crc32: pageCrc,
            isRoot,
        };
    }
    if (clusterCursor !== N) throw new Error(`VGC1 页簇数合计 ${clusterCursor} != totalClusters ${N}`);

    if (rootCursor !== header.rootDataBytes) throw new Error(`VGC1 根页字节合计 ${rootCursor} != rootDataBytes ${header.rootDataBytes}`);

    if (compressedSum !== header.totalCompressedPageBytes) throw new Error(`VGC1 非根页压缩字节合计 ${compressedSum} != 头声明 ${header.totalCompressedPageBytes}`);

    if (decodedSum !== header.totalDecodedBytes) throw new Error(`VGC1 解码字节合计 ${decodedSum} != 头声明 ${header.totalDecodedBytes}`);

    // SliceDir：校验条目 CRC 与头字段（不读取载荷；载荷 CRC 在解码切片时校验）
    const sliceEntries: VgcSliceEntry[] = new Array(sliceCount);
    let prevSliceEnd = header.rootDataOffset + header.rootDataBytes;

    for (let s = 0; s < sliceCount; s++)
    {
        const o = header.sliceDirOffset + s * VGC1_SLICE_ENTRY_BYTES;
        const byteOffset = readU64(dv, o);
        const byteLength = readU32(dv, o + 8);
        const firstPhysRank = readU32(dv, o + 12);
        const pageCount = dv.getUint16(o + 16, true);
        const lodLevel = dv.getUint16(o + 18, true);
        const sliceCrc = readU32(dv, o + 20);

        if (byteOffset % VGC1_ALIGNMENT !== 0) throw new Error(`VGC1 slice ${s} 偏移 ${byteOffset} 未对齐`);

        if (byteOffset < prevSliceEnd) throw new Error(`VGC1 slice ${s} 与前一 slice 重叠或位于 RootData 之前`);

        if (byteLength < VGL_SLICE_HEADER_BYTES) throw new Error(`VGC1 slice ${s} byteLength=${byteLength} 过短`);
        requireBounds(expectedFileBytes, byteOffset, byteLength, `slice ${s}`);
        if (firstPhysRank !== s * pagesPerSlice) throw new Error(`VGC1 slice ${s} firstPhysRank=${firstPhysRank}（期望 ${s * pagesPerSlice}）`);
        const expectCount = Math.min(pagesPerSlice, nonRoot - firstPhysRank);

        if (pageCount !== expectCount) throw new Error(`VGC1 slice ${s} pageCount=${pageCount}（期望 ${expectCount}）`);
        // 流式引导前缀不含 slice 区域：slice 头字段延后到 decodeVgcSliceRange 的 verifySliceBytes 校验；
        // 目录/记录游标/长度一致性仍在引导阶段校验（见下方）。
        if (!sparse)
        {
            if (readU32(dv, byteOffset) !== VSL1_MAGIC) throw new Error(`VGC1 slice ${s} 缺少 VSL1 magic`);

            if (dv.getUint16(byteOffset + 4, true) !== 1) throw new Error(`VGC1 slice ${s} 版本不支持`);
            if (dv.getUint16(byteOffset + 6, true) !== VGL_SLICE_HEADER_BYTES) throw new Error(`VGC1 slice ${s} headerBytes 非法`);
            if (readU32(dv, byteOffset + 8) !== s) throw new Error(`VGC1 slice ${s} 头内 sliceIndex 不一致`);
            if (readU32(dv, byteOffset + 12) !== firstPhysRank) throw new Error(`VGC1 slice ${s} 头内 firstPhysRank 不一致`);
            if (dv.getUint16(byteOffset + 16, true) !== pageCount) throw new Error(`VGC1 slice ${s} 头内 pageCount 不一致`);
            if (readU32(dv, byteOffset + 20) !== byteLength - VGL_SLICE_HEADER_BYTES) throw new Error(`VGC1 slice ${s} 头内 payloadBytes 不一致`);
        }

        // 记录布局与 PageDir/physOrder 对齐校验
        let recCursor = byteOffset + VGL_SLICE_HEADER_BYTES;

        for (let i = 0; i < pageCount; i++)
        {
            const rank = firstPhysRank + i;
            const pid = physOrder[rank];
            const entry = pageEntries[pid];

            if (entry.byteOffset !== recCursor)
            {
                throw new Error(`VGC1 slice ${s} rank ${rank} 页 ${pid} 偏移 ${entry.byteOffset} 与记录游标 ${recCursor} 不一致`);
            }
            recCursor += entry.compressedBytes;
        }
        if (recCursor !== byteOffset + byteLength) throw new Error(`VGC1 slice ${s} 记录总长与 slice 长度不一致`);
        sliceEntries[s] = { sliceIndex: s, byteOffset, byteLength, firstPhysRank, pageCount, lodLevel, crc32: sliceCrc };
        prevSliceEnd = byteOffset + byteLength;
    }

    // 元数据解析：还原 VgmParsed（codec 3 先经 VMR3 熵解压为 VMT3 payload，校验 CRC/长度/终态）
    const metadata = bytes.subarray(header.metadataOffset, header.metadataOffset + metadataStoredBytes);
    let parsed: VgmParsed;

    if (header.metadataCodec === VGC1_META_VMT3_RANS)
    {
        const vmt3Payload = decodeVmr3(metadata);

        parsed = reconstructFromVmt3(vmt3Payload, header, pageEntries);
    }
    else if (header.metadataCodec === VGC1_META_VMT3)
    {
        parsed = reconstructFromVmt3(metadata, header, pageEntries);
    }
    else
    {
        parsed = reconstructFromRawPrefix(metadata, header, pageEntries);
    }

    const codebookBlob = bytes.subarray(header.codebookOffset, header.codebookOffset + codebookBlobBytes);

    return {
        header,
        parsed,
        pageEntries,
        sliceEntries,
        physOrder,
        pidToPhysRank,
        codebookBlob,
        numCodebooks,
        vgsFlags: header.flags,
        metadata,
    };
}

// ---------------------------------------------------------------------------
// 元数据还原：RAW prefix（无损）
// ---------------------------------------------------------------------------

function headerFromRawBytes(rawHeaderBytes: Uint8Array): VgmHeader
{
    const copy = new ArrayBuffer(VGM_HEADER_BYTES);

    new Uint8Array(copy).set(rawHeaderBytes);
    const header = parseVgmHeader(copy);

    if (header.magic !== VGM_MAGIC) throw new Error('VGC1 原始元数据头 magic 非 VGM3');

    if (header.version !== VGM_VERSION) throw new Error(`VGC1 原始元数据头版本 ${header.version} != ${VGM_VERSION}`);

    return header;
}

function validateHeaderConsistency(header: VgcHeader, raw: VgmHeader): void
{
    const checks: Array<[string, number, number]> = [
        ['totalClusters', raw.totalClusters, header.totalClusters],
        ['totalPages', raw.totalPages, header.totalPages],
        ['rootPageCount', raw.rootPageCount, header.rootPageCount],
        ['maxLodLevel', raw.maxLodLevel, header.maxLodLevel],
        ['sourceTriangleCount', raw.sourceTriangleCount, header.sourceTriangleCount],
        ['sourceVertexCount', raw.sourceVertexCount, header.sourceVertexCount],
        ['totalDagTriangles', raw.totalDagTriangles, header.totalDagTriangles],
        ['maxPageBytes', raw.maxPageBytes, header.maxPageBytes],
        ['totalGroups', raw.totalGroups, header.totalGroups],
        ['totalGroupDeps', raw.totalGroupDeps, header.totalGroupDeps],
        ['rootGroupId', raw.rootGroupId, header.rootGroupId],
    ];

    for (const [name, a, b] of checks)
    {
        if (a !== b) throw new Error(`VGC1 元数据 Header.${name}=${a} 与容器头 ${b} 不一致`);
    }
    for (let k = 0; k < 3; k++)
    {
        if (!Object.is(raw.aabbMin[k], header.aabbMin[k]) || !Object.is(raw.aabbMax[k], header.aabbMax[k]))
        {
            throw new Error('VGC1 元数据 AABB 与容器头不一致');
        }
    }
}

function buildPagesFromEntries(pageEntries: readonly VgcPageEntry[]): VgmPageInfo[]
{
    const pages: VgmPageInfo[] = new Array(pageEntries.length);

    for (let p = 0; p < pageEntries.length; p++)
    {
        const e = pageEntries[p];

        pages[p] = {
            pageId: p,
            byteOffset: e.byteOffset,
            byteSize: e.compressedBytes,
            decodedByteSize: e.decodedByteSize,
            clusterStart: e.clusterStart,
            clusterCount: e.clusterCount,
            lodLevel: e.lodLevel,
            pageFlags: e.pageFlags,
            hasUvs: (e.pageFlags & 1) !== 0,
            isPos15: (e.pageFlags & 2) !== 0,
        };
    }

    return pages;
}

function reconstructFromRawPrefix(meta: Uint8Array, header: VgcHeader, pageEntries: readonly VgcPageEntry[]): VgmParsed
{
    if (meta.byteLength < VGM_HEADER_BYTES) throw new Error(`VGC1 RAW 元数据过短：${meta.byteLength} B`);
    const rawHeaderBytes = meta.subarray(0, VGM_HEADER_BYTES);

    if (readU32(new DataView(meta.buffer, meta.byteOffset, meta.byteLength), 0) !== VGM_MAGIC) throw new Error('VGC1 RAW 元数据 magic 非 VGM3');
    const raw = headerFromRawBytes(rawHeaderBytes);

    validateHeaderConsistency(header, raw);
    const dv = new DataView(meta.buffer, meta.byteOffset, meta.byteLength);
    const N = raw.totalClusters;
    const P = raw.totalPages;
    const G = raw.totalGroups;
    const deps = raw.totalGroupDeps;

    requireBounds(meta.byteLength, raw.clusterMetaOffset, N * CLUSTER_META_BYTES, 'RAW 簇元数据表');
    requireBounds(meta.byteLength, raw.pageTableOffset, P * PAGE_DIR_BYTES, 'RAW 页目录表');
    requireBounds(meta.byteLength, raw.groupDirOffset, G * GROUP_DIR_BYTES, 'RAW 组目录表');
    requireBounds(meta.byteLength, raw.groupDepsOffset, deps * 4, 'RAW 组依赖表');

    const cullSphere = new Float32Array(N * 4);
    const ownSphere = new Float32Array(N * 4);
    const parentSphere = new Float32Array(N * 4);
    const ownError = new Float32Array(N);
    const parentError = new Float32Array(N);
    const conePacked = new Uint32Array(N);
    const pageId = new Uint16Array(N);
    const childPageId = new Uint16Array(N);
    const childGroupId = new Uint32Array(N);
    const clusterDataOff = new Uint32Array(N);
    const vertCount = new Uint16Array(N);
    const triCount = new Uint16Array(N);
    const lod = new Uint8Array(N);
    const groupId = new Uint32Array(N);

    for (let c = 0; c < N; c++)
    {
        const o = raw.clusterMetaOffset + c * CLUSTER_META_BYTES;
        const f = c * 4;

        for (let k = 0; k < 4; k++)
        {
            cullSphere[f + k] = dv.getFloat32(o + k * 4, true);
            ownSphere[f + k] = dv.getFloat32(o + 16 + k * 4, true);
            parentSphere[f + k] = dv.getFloat32(o + 32 + k * 4, true);
        }
        ownError[c] = dv.getFloat32(o + 48, true);
        parentError[c] = dv.getFloat32(o + 52, true);
        conePacked[c] = dv.getUint32(o + 56, true);
        const pcp = dv.getUint32(o + 60, true);

        pageId[c] = pcp & 0xffff;
        childPageId[c] = pcp >>> 16;
        childGroupId[c] = dv.getUint32(o + 64, true);
        clusterDataOff[c] = dv.getUint32(o + 68, true);
        const vtc = dv.getUint32(o + 72, true);

        vertCount[c] = vtc & 0xffff;
        triCount[c] = vtc >>> 16;
        const lg = dv.getUint32(o + 76, true);

        lod[c] = lg & 0xff;
        groupId[c] = lg >>> 8;
    }

    // 原始页表与 VGC1 PageDir 一致性（语义字段；wire byteSize 已被压缩记录替换）
    for (let p = 0; p < P; p++)
    {
        const o = raw.pageTableOffset + p * PAGE_DIR_BYTES;
        const decodedByteSize = dv.getUint32(o + 12, true);
        const clusterStart = dv.getUint32(o + 16, true);
        const clusterCount = dv.getUint32(o + 20, true);
        const lodLevel = dv.getUint32(o + 28, true);
        const e = pageEntries[p];

        if (decodedByteSize !== e.decodedByteSize || clusterStart !== e.clusterStart || clusterCount !== e.clusterCount || lodLevel !== e.lodLevel)
        {
            throw new Error(`VGC1 RAW 元数据页 ${p} 与 PageDir 不一致`);
        }
    }

    const groups: VgmGroupInfo[] = new Array(G);

    for (let g = 0; g < G; g++)
    {
        const o = raw.groupDirOffset + g * GROUP_DIR_BYTES;
        const gPageId = dv.getUint32(o, true);
        const parentGroupOffset = dv.getUint32(o + 4, true);
        const parentGroupCount = dv.getUint32(o + 8, true);
        const lodLevel = dv.getUint32(o + 12, true);

        if (parentGroupOffset + parentGroupCount > deps) throw new Error(`VGC1 RAW 组 ${g} 依赖越界`);

        if (gPageId >= P && gPageId !== INVALID_PAGE) throw new Error(`VGC1 RAW 组 ${g} pageId=${gPageId} 越界`);
        groups[g] = { groupId: g, pageId: gPageId, parentGroupOffset, parentGroupCount, lodLevel };
    }

    const clusters: VgmClusterTable = {
        count: N,
        cullSphere,
        ownSphere,
        parentSphere,
        ownError,
        parentError,
        conePacked,
        pageId,
        childPageId,
        childGroupId,
        clusterDataOff,
        vertCount,
        triCount,
        lod,
        groupId,
    };

    return {
        header: raw,
        clusters,
        pages: buildPagesFromEntries(pageEntries),
        groups,
    };
}

// ---------------------------------------------------------------------------
// 元数据还原：VMT3（列式量化；反量化公式与 tools/vgm-offline/vgm-meta.mjs 对齐）
// ---------------------------------------------------------------------------

function readTransposedU16(meta: Uint8Array, pos: number, count: number, delta: boolean, what: string): Uint16Array
{
    requireBounds(meta.byteLength, pos, count * 2, what);
    const out = new Uint16Array(count);
    let prev = 0;

    for (let i = 0; i < count; i++)
    {
        const v = meta[pos + i] | (meta[pos + count + i] << 8);
        const cur = delta ? ((prev + v) & 0xffff) : v;

        out[i] = cur;
        prev = cur;
    }

    return out;
}

function readTransposedU32(meta: Uint8Array, pos: number, count: number, what: string): Uint32Array
{
    requireBounds(meta.byteLength, pos, count * 4, what);
    const out = new Uint32Array(count);

    for (let i = 0; i < count; i++)
    {
        out[i] = (meta[pos + i] | (meta[pos + count + i] << 8) | (meta[pos + 2 * count + i] << 16) | (meta[pos + 3 * count + i] << 24)) >>> 0;
    }

    return out;
}

function readVarintZigzag(meta: Uint8Array, cursor: { p: number }, what: string): number
{
    let v = 0;
    let sh = 0;

    for (let k = 0; k < 5; k++)
    {
        if (cursor.p >= meta.byteLength) throw new Error(`VGC1 VMT3 截断：${what}`);
        const b = meta[cursor.p++];

        v |= (b & 0x7f) << sh;
        sh += 7;
        if ((b & 0x80) === 0) return ((v >>> 1) ^ -(v & 1)) | 0;
    }

    throw new Error(`VGC1 VMT3 varint 过长：${what}`);
}

function reconstructFromVmt3(meta: Uint8Array, header: VgcHeader, pageEntries: readonly VgcPageEntry[]): VgmParsed
{
    requireBounds(meta.byteLength, 0, VMT3_HEADER_BYTES, 'VMT3 头');
    const mdv = new DataView(meta.buffer, meta.byteOffset, meta.byteLength);

    if (readU32(mdv, 0) !== VMT3_MAGIC) throw new Error('VGC1 VMT3 magic 不匹配');
    const rootTotalBytes = readU32(mdv, 4);
    const chRealCount = readU32(mdv, 8);

    if (rootTotalBytes !== header.rootDataBytes) throw new Error(`VGC1 VMT3 rootTotalBytes=${rootTotalBytes} 与 RootData=${header.rootDataBytes} 不一致`);

    const rawHeaderBytes = meta.subarray(VMT3_HEADER_BYTES, VMT3_HEADER_BYTES + VGM_HEADER_BYTES);

    requireBounds(meta.byteLength, VMT3_HEADER_BYTES, VGM_HEADER_BYTES, 'VMT3 原始头');
    const raw = headerFromRawBytes(rawHeaderBytes);

    validateHeaderConsistency(header, raw);
    const N = header.totalClusters;
    const P = header.totalPages;
    const R = header.rootPageCount;
    const G = header.totalGroups;
    const deps = header.totalGroupDeps;

    if (chRealCount > N) throw new Error(`VGC1 VMT3 chRealCount=${chRealCount} > totalClusters=${N}`);
    let p = VMT3_HEADER_BYTES + VGM_HEADER_BYTES;

    // 1) 固定列（顺序与 vgm-meta.mjs 完全一致）
    const pageWireBytes = readTransposedU32(meta, p, P, 'VMT3 pageWireBytes');
    p += P * 4;
    const qx = readTransposedU16(meta, p, G, true, 'VMT3 qx');
    p += G * 2;
    const qy = readTransposedU16(meta, p, G, true, 'VMT3 qy');
    p += G * 2;
    const qz = readTransposedU16(meta, p, G, true, 'VMT3 qz');
    p += G * 2;
    const qr = readTransposedU16(meta, p, G, true, 'VMT3 qr');
    p += G * 2;
    const qe = readTransposedU16(meta, p, G, true, 'VMT3 qe');
    p += G * 2;
    const pageDecWords = readTransposedU16(meta, p, P, false, 'VMT3 pageDecWords');
    p += P * 2;
    const pageClCount = readTransposedU16(meta, p, P, false, 'VMT3 pageClCount');
    p += P * 2;
    const offDelta = readTransposedU16(meta, p, N, false, 'VMT3 offDelta');
    p += N * 2;
    requireBounds(meta.byteLength, p, N * 4, 'VMT3 c8 cullSphere');
    const c8x = new Int8Array(meta.buffer, meta.byteOffset + p, N);
    p += N;
    const c8y = new Int8Array(meta.buffer, meta.byteOffset + p, N);
    p += N;
    const c8z = new Int8Array(meta.buffer, meta.byteOffset + p, N);
    p += N;
    const c8r = new Uint8Array(meta.buffer, meta.byteOffset + p, N);
    p += N;
    requireBounds(meta.byteLength, p, P, 'VMT3 pageLod');
    const pageLod = new Uint8Array(meta.buffer, meta.byteOffset + p, P);
    p += P;
    requireBounds(meta.byteLength, p, G * 2, 'VMT3 group arrays');
    const grpDepCount = new Uint8Array(meta.buffer, meta.byteOffset + p, G);
    p += G;
    const grpLod = new Uint8Array(meta.buffer, meta.byteOffset + p, G);
    p += G;
    requireBounds(meta.byteLength, p, N * 4, 'VMT3 cone arrays');
    const coneX = new Uint8Array(meta.buffer, meta.byteOffset + p, N);
    p += N;
    const coneY = new Uint8Array(meta.buffer, meta.byteOffset + p, N);
    p += N;
    const coneZ = new Uint8Array(meta.buffer, meta.byteOffset + p, N);
    p += N;
    const coneC = new Uint8Array(meta.buffer, meta.byteOffset + p, N);
    p += N;
    requireBounds(meta.byteLength, p, N * 2, 'VMT3 nv/nt');
    const nv = new Uint8Array(meta.buffer, meta.byteOffset + p, N);
    p += N;
    const nt = new Uint8Array(meta.buffer, meta.byteOffset + p, N);
    p += N;
    const chHasBytes = (N + 7) >>> 3;

    requireBounds(meta.byteLength, p, chHasBytes, 'VMT3 chHas');
    const chHas = new Uint8Array(meta.buffer, meta.byteOffset + p, chHasBytes);
    p += chHasBytes;

    // 2) varint 列
    const cursor = { p };
    const grpPage = new Uint32Array(G);
    let prevGrpPage = 0;

    for (let g = 0; g < G; g++)
    {
        prevGrpPage += readVarintZigzag(meta, cursor, `grpPageDelta[${g}]`);
        if (prevGrpPage < 0 || prevGrpPage > 0xffff) throw new Error(`VGC1 VMT3 组 ${g} pageId=${prevGrpPage} 越界`);
        grpPage[g] = prevGrpPage;
    }
    const flatDeps = new Uint32Array(deps);
    let prevDep = 0;

    for (let k = 0; k < deps; k++)
    {
        prevDep += readVarintZigzag(meta, cursor, `flatDepsDelta[${k}]`);
        if (prevDep < 0 || prevDep >= G) throw new Error(`VGC1 VMT3 依赖 ${k}=${prevDep} 越界`);
        flatDeps[k] = prevDep;
    }
    const ownGOf = new Uint32Array(N);
    let prevOwnG = 0;

    for (let c = 0; c < N; c++)
    {
        prevOwnG += readVarintZigzag(meta, cursor, `ownGDelta[${c}]`);
        if (prevOwnG < 0 || prevOwnG >= G) throw new Error(`VGC1 VMT3 簇 ${c} groupId=${prevOwnG} 越界`);
        ownGOf[c] = prevOwnG;
    }
    const chReal = new Uint32Array(chRealCount);
    let prevChG = 0;

    for (let k = 0; k < chRealCount; k++)
    {
        prevChG += readVarintZigzag(meta, cursor, `chReal[${k}]`);
        if (prevChG < 0 || prevChG >= G) throw new Error(`VGC1 VMT3 子组 ${k}=${prevChG} 越界`);
        chReal[k] = prevChG;
    }
    if (cursor.p !== meta.byteLength) throw new Error(`VGC1 VMT3 尾部有多余字节：${meta.byteLength - cursor.p}`);

    // 3) 页表（来自 VMT3 + VGC1 PageDir flags）与一致性
    if (P !== pageEntries.length) throw new Error('VGC1 VMT3 页数与 PageDir 不一致');
    let clusterCursor = 0;

    for (let pIdx = 0; pIdx < P; pIdx++)
    {
        const e = pageEntries[pIdx];
        const decodedByteSize = pageDecWords[pIdx] * 4;
        const clusterStart = clusterCursor;
        const clusterCount = pageClCount[pIdx];

        clusterCursor += clusterCount;
        if (decodedByteSize !== e.decodedByteSize || clusterStart !== e.clusterStart || clusterCount !== e.clusterCount || pageLod[pIdx] !== e.lodLevel)
        {
            throw new Error(`VGC1 VMT3 页 ${pIdx} 与 PageDir 不一致`);
        }
    }
    if (clusterCursor !== N) throw new Error(`VGC1 VMT3 页簇数合计 ${clusterCursor} != totalClusters ${N}`);
    let wireSum = 0;

    for (let pIdx = 0; pIdx < P; pIdx++) wireSum += pageWireBytes[pIdx];
    if (wireSum === 0) throw new Error('VGC1 VMT3 pageWireBytes 全为 0');
    let rootWireSum = 0;

    for (let pIdx = 0; pIdx < R; pIdx++) rootWireSum += pageWireBytes[pIdx];
    if (rootWireSum !== rootTotalBytes) throw new Error(`VGC1 VMT3 根页 wire 合计 ${rootWireSum} != rootTotalBytes ${rootTotalBytes}`);

    // 4) 组目录
    const groups: VgmGroupInfo[] = new Array(G);
    let depCursor = 0;

    for (let g = 0; g < G; g++)
    {
        const parentGroupOffset = depCursor;
        const parentGroupCount = grpDepCount[g];

        if (depCursor + parentGroupCount > deps) throw new Error(`VGC1 VMT3 组 ${g} 依赖越界`);
        for (let k = 0; k < parentGroupCount; k++)
        {
            const dep = flatDeps[depCursor + k];

            if (dep >= G) throw new Error(`VGC1 VMT3 组 ${g} 父组 ${dep} 越界`);
        }
        depCursor += parentGroupCount;
        groups[g] = { groupId: g, pageId: grpPage[g], parentGroupOffset, parentGroupCount, lodLevel: grpLod[g] };
    }
    if (depCursor !== deps) throw new Error(`VGC1 VMT3 组依赖合计 ${depCursor} != totalGroupDeps ${deps}`);

    // 5) 反量化簇表（公式与 vgm-meta.mjs 编码侧严格对应）
    const aMin = raw.aabbMin;
    const aMax = raw.aabbMax;
    const ext: [number, number, number] = [
        Math.max(aMax[0] - aMin[0], 1e-5),
        Math.max(aMax[1] - aMin[1], 1e-5),
        Math.max(aMax[2] - aMin[2], 1e-5),
    ];
    const maxExt = Math.max(ext[0], ext[1], ext[2]);
    const aabbCtr: [number, number, number] = [(aMin[0] + aMax[0]) * 0.5, (aMin[1] + aMax[1]) * 0.5, (aMin[2] + aMax[2]) * 0.5];
    const dqX = new Float64Array(G);
    const dqY = new Float64Array(G);
    const dqZ = new Float64Array(G);
    const dqR = new Float64Array(G);
    const dqE = new Float64Array(G);
    const f32ScratchU = new Uint32Array(1);
    const f32ScratchF = new Float32Array(f32ScratchU.buffer);
    const uf16ToF32 = (h: number): number =>
    {
        if (h === 0) return 0.0;
        if (h === 0xfffe) return 1e30;
        if (h === 0xffff) return -1.0;
        const e = ((h >>> 10) & 63) - 31 + 127;
        const m = (h & 0x3ff) << 13;

        f32ScratchU[0] = ((e << 23) | m) >>> 0;

        return f32ScratchF[0];
    };

    for (let g = 0; g < G; g++)
    {
        dqX[g] = aMin[0] + (qx[g] / 65535) * ext[0];
        dqY[g] = aMin[1] + (qy[g] / 65535) * ext[1];
        dqZ[g] = aMin[2] + (qz[g] / 65535) * ext[2];
        dqR[g] = uf16ToF32(qr[g]);
        dqE[g] = uf16ToF32(qe[g]);
    }

    const cullSphere = new Float32Array(N * 4);
    const ownSphere = new Float32Array(N * 4);
    const parentSphere = new Float32Array(N * 4);
    const ownError = new Float32Array(N);
    const parentError = new Float32Array(N);
    const conePacked = new Uint32Array(N);
    const pageId = new Uint16Array(N);
    const childPageId = new Uint16Array(N);
    const childGroupId = new Uint32Array(N);
    const clusterDataOff = new Uint32Array(N);
    const vertCount = new Uint16Array(N);
    const triCount = new Uint16Array(N);
    const lod = new Uint8Array(N);
    const groupId = new Uint32Array(N);
    const pageStartFlags = new Uint8Array(N);

    for (let pIdx = 0; pIdx < P; pIdx++)
    {
        const start = pageEntries[pIdx].clusterStart;

        if (start < N) pageStartFlags[start] = 1;
    }

    let prevOff = 0;
    let chRealCursor = 0;

    for (let c = 0; c < N; c++)
    {
        const ownG = ownGOf[c];
        const hasChild = ((chHas[c >>> 3] >>> (c & 7)) & 1) !== 0;
        const chG = hasChild ? chReal[chRealCursor++] : INVALID_GROUP;
        const isRootGroup = ownG === header.rootGroupId;
        const refX = isRootGroup ? aabbCtr[0] : dqX[ownG];
        const refY = isRootGroup ? aabbCtr[1] : dqY[ownG];
        const refZ = isRootGroup ? aabbCtr[2] : dqZ[ownG];
        const sc = Math.max(isRootGroup ? maxExt * 0.87 : dqR[ownG], 1e-5);
        const cx = refX + (c8x[c] / 127) * sc;
        const cy = refY + (c8y[c] / 127) * sc;
        const cz = refZ + (c8z[c] / 127) * sc;
        const cr = (c8r[c] / 255) * sc;
        const f = c * 4;

        cullSphere[f] = cx;
        cullSphere[f + 1] = cy;
        cullSphere[f + 2] = cz;
        cullSphere[f + 3] = cr;

        if (chG !== INVALID_GROUP)
        {
            ownSphere[f] = dqX[chG];
            ownSphere[f + 1] = dqY[chG];
            ownSphere[f + 2] = dqZ[chG];
            ownSphere[f + 3] = dqR[chG];
            ownError[c] = dqE[chG];
        }
        else
        {
            ownSphere[f] = cx;
            ownSphere[f + 1] = cy;
            ownSphere[f + 2] = cz;
            ownSphere[f + 3] = cr;
            ownError[c] = -1.0;
        }

        if (isRootGroup)
        {
            parentSphere[f] = cx;
            parentSphere[f + 1] = cy;
            parentSphere[f + 2] = cz;
            parentSphere[f + 3] = cr;
            parentError[c] = 1e30;
        }
        else
        {
            parentSphere[f] = dqX[ownG];
            parentSphere[f + 1] = dqY[ownG];
            parentSphere[f + 2] = dqZ[ownG];
            parentSphere[f + 3] = dqR[ownG];
            parentError[c] = dqE[ownG];
        }

        conePacked[c] = (coneX[c] | (coneY[c] << 8) | (coneZ[c] << 16) | (coneC[c] << 24)) >>> 0;
        childGroupId[c] = chG;
        const childPid = chG === INVALID_GROUP ? INVALID_PAGE : grpPage[chG];

        childPageId[c] = childPid & 0xffff;
        if (pageStartFlags[c]) prevOff = 0;
        prevOff += offDelta[c];
        clusterDataOff[c] = prevOff;
        vertCount[c] = nv[c];
        triCount[c] = nt[c];
        groupId[c] = ownG;
        const gLod = grpLod[ownG];

        if (gLod > header.maxLodLevel) throw new Error(`VGC1 VMT3 簇 ${c} lod=${gLod} > maxLodLevel=${header.maxLodLevel}`);
        lod[c] = gLod;
    }
    if (chRealCursor !== chRealCount) throw new Error(`VGC1 VMT3 chReal 使用数 ${chRealCursor} != ${chRealCount}`);
    // 簇 → 页映射与页目录 clusterStart/clusterCount 对齐
    let c = 0;

    for (let pIdx = 0; pIdx < P; pIdx++)
    {
        const e = pageEntries[pIdx];

        for (let k = 0; k < e.clusterCount; k++, c++)
        {
            pageId[c] = pIdx;
        }
    }

    const clusters: VgmClusterTable = {
        count: N,
        cullSphere,
        ownSphere,
        parentSphere,
        ownError,
        parentError,
        conePacked,
        pageId,
        childPageId,
        childGroupId,
        clusterDataOff,
        vertCount,
        triCount,
        lod,
        groupId,
    };

    return {
        header: raw,
        clusters,
        pages: buildPagesFromEntries(pageEntries),
        groups,
    };
}
