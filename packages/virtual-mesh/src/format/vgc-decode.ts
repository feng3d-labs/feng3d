/**
 * VGC1 运行时页解码：VGS1 页记录 → 重组 VMZ8 blob → 复用 Apache-2.0 VMZ8 解码器得到
 * GPU 页载荷；根页直接解码 RootData 中的原始 VMZ8 blob。
 *
 * 与 `.vgm` 路径（`decodeAllVmz8Pages`）使用同一个 `decodeVmz8SinglePage`，因此单个页载荷
 * 与 `.vgm` 解码逐字节一致（bit-exact）；差异仅来自容器/元数据（簇包围球为量化值，见文档）。
 *
 * 为 #1059 流式 Range 预留的独立解码入口：
 * - `decodeVgcRootPage(vgc, rootDataBytes, pageId)`：仅用 RootData 段字节解根页；
 * - `decodeVgcSliceRange(vgc, sliceIndex, sliceBytes, cbSet?)`：仅用单个 slice 的 Range 字节解码该
 *   slice 全部页（不依赖整包缓冲区）；`decodeVgcPage` 为整包缓冲区的便捷单页入口。
 */
import type { DecodedPages } from './decode-pages';
import { decodeVmz8SinglePage } from './meshlet-decoder';
import {
    VGL_SLICE_HEADER_BYTES,
    VSL1_MAGIC,
    crc32,
    type VgcPageEntry,
    type VgcParsed,
    type VgcSliceEntry,
} from './vgc-format';
import { decodeVgs1PageRecord, parseVgs1Codebooks, type Vgs1CodebookSet } from './vgs1-decoder';

const VMZ8_MAGIC_VALUE = 0x385a4d56; // "VMZ8"

/** 解析 VGC1 静态码本为解码 LUT 集合。 */
export function parseVgcCodebooks(vgc: VgcParsed): Vgs1CodebookSet
{
    return parseVgs1Codebooks(vgc.codebookBlob, vgc.numCodebooks);
}

function writeU32(buf: Uint8Array, off: number, v: number): void
{
    buf[off] = v & 0xff;
    buf[off + 1] = (v >>> 8) & 0xff;
    buf[off + 2] = (v >>> 16) & 0xff;
    buf[off + 3] = (v >>> 24) & 0xff;
}

/** 把一页 VGS1 解码出的 20 条流重组为 VMZ8 wire blob（与 `.vgm` 原始页字节格式一致）。 */
function rebuildVmz8Blob(entry: VgcPageEntry, chunks: readonly Uint8Array[]): Uint8Array
{
    if (chunks.length !== 20) throw new Error(`VGC1 页 ${entry.pageId} VGS1 chunk 数 ${chunks.length} != 20`);

    if (chunks[0].byteLength !== entry.clusterCount * 2)
    {
        throw new Error(`VGC1 页 ${entry.pageId} 簇头长度 ${chunks[0].byteLength} != clusterCount*2=${entry.clusterCount * 2}`);
    }
    let total = 92;

    for (let i = 0; i < 20; i++) total += chunks[i].byteLength;
    const blob = new Uint8Array(total);

    writeU32(blob, 0, VMZ8_MAGIC_VALUE);
    writeU32(blob, 4, entry.decodedByteSize);
    writeU32(blob, 8, entry.clusterCount);
    writeU32(blob, 12, entry.pageFlags);
    for (let s = 0; s < 18; s++) writeU32(blob, 16 + s * 4, chunks[1 + s].byteLength);
    writeU32(blob, 16 + 18 * 4, chunks[19].byteLength);
    let off = 92;

    for (let i = 0; i < 20; i++)
    {
        blob.set(chunks[i], off);
        off += chunks[i].byteLength;
    }

    return blob;
}

function decodeRootRecord(vgc: VgcParsed, entry: VgcPageEntry, record: Uint8Array): Uint8Array
{
    if (crc32(record) !== entry.crc32) throw new Error(`VGC1 根页 ${entry.pageId} CRC 不匹配`);
    const payload = decodeVmz8SinglePage(record, vgc.parsed.header.aabbExtent);

    if (payload.byteLength !== entry.decodedByteSize)
    {
        throw new Error(`VGC1 根页 ${entry.pageId} 解码字节数 ${payload.byteLength} != 目录 ${entry.decodedByteSize}`);
    }

    return payload;
}

function decodeNonRootRecord(
    vgc: VgcParsed,
    entry: VgcPageEntry,
    sliceBytes: Uint8Array,
    recordOffsetInSlice: number,
    cbSet: Vgs1CodebookSet,
): Uint8Array
{
    if (recordOffsetInSlice < VGL_SLICE_HEADER_BYTES || recordOffsetInSlice + entry.compressedBytes > sliceBytes.byteLength)
    {
        throw new Error(`VGC1 页 ${entry.pageId} 记录超出 slice 范围`);
    }
    const record = sliceBytes.subarray(recordOffsetInSlice, recordOffsetInSlice + entry.compressedBytes);

    if (crc32(record) !== entry.crc32) throw new Error(`VGC1 页 ${entry.pageId} 记录 CRC 不匹配`);
    const streams = decodeVgs1PageRecord(sliceBytes, recordOffsetInSlice, entry.compressedBytes, cbSet);
    const blob = rebuildVmz8Blob(entry, streams.chunks);
    const payload = decodeVmz8SinglePage(blob, vgc.parsed.header.aabbExtent);

    if (payload.byteLength !== entry.decodedByteSize)
    {
        throw new Error(`VGC1 页 ${entry.pageId} 解码字节数 ${payload.byteLength} != 目录 ${entry.decodedByteSize}`);
    }

    return payload;
}

/** 校验单个 slice 字节段（32 B 头 + 载荷）并返回目录项；用于整包与 Range 独立解码。 */
function verifySliceBytes(vgc: VgcParsed, sliceIndex: number, sliceBytes: Uint8Array): VgcSliceEntry
{
    const slice = vgc.sliceEntries[sliceIndex];

    if (!slice) throw new Error(`VGC1 slice ${sliceIndex} 不存在`);

    if (sliceIndex !== slice.sliceIndex) throw new Error(`VGC1 slice ${sliceIndex} 目录索引不一致`);

    if (sliceBytes.byteLength !== slice.byteLength)
    {
        throw new Error(`VGC1 slice ${sliceIndex} 字节数 ${sliceBytes.byteLength} != 目录 ${slice.byteLength}`);
    }
    const dv = new DataView(sliceBytes.buffer, sliceBytes.byteOffset, sliceBytes.byteLength);

    if (dv.getUint32(0, true) !== VSL1_MAGIC) throw new Error(`VGC1 slice ${sliceIndex} magic 不匹配`);

    if (dv.getUint16(4, true) !== 1 || dv.getUint16(6, true) !== VGL_SLICE_HEADER_BYTES)
    {
        throw new Error(`VGC1 slice ${sliceIndex} 头字段非法`);
    }
    if (dv.getUint32(8, true) !== sliceIndex || dv.getUint32(12, true) !== slice.firstPhysRank ||
        dv.getUint16(16, true) !== slice.pageCount || dv.getUint32(20, true) !== slice.byteLength - VGL_SLICE_HEADER_BYTES)
    {
        throw new Error(`VGC1 slice ${sliceIndex} 头与目录不一致`);
    }
    if (crc32(sliceBytes) !== slice.crc32) throw new Error(`VGC1 slice ${sliceIndex} CRC 不匹配`);
    const payload = sliceBytes.subarray(VGL_SLICE_HEADER_BYTES, sliceBytes.byteLength);

    if (crc32(payload) !== dv.getUint32(24, true)) throw new Error(`VGC1 slice ${sliceIndex} 载荷 CRC 不匹配`);

    return slice;
}

/** 仅用 RootData 段字节（长度 = header.rootDataBytes）解码根页；用于流式引导阶段。 */
export function decodeVgcRootPage(vgc: VgcParsed, rootDataBytes: Uint8Array, pageId: number): Uint8Array
{
    if (!Number.isInteger(pageId) || pageId < 0 || pageId >= vgc.header.rootPageCount)
    {
        throw new Error(`VGC1 根页 pageId=${pageId} 越界（rootPageCount=${vgc.header.rootPageCount}）`);
    }
    if (rootDataBytes.byteLength !== vgc.header.rootDataBytes)
    {
        throw new Error(`VGC1 RootData 字节数 ${rootDataBytes.byteLength} != 头声明 ${vgc.header.rootDataBytes}`);
    }
    const entry = vgc.pageEntries[pageId];
    const rel = entry.byteOffset - vgc.header.rootDataOffset;
    const record = rootDataBytes.subarray(rel, rel + entry.compressedBytes);

    return decodeRootRecord(vgc, entry, record);
}

/** 仅用单个 slice 的 Range 字节（长度 = sliceEntry.byteLength）独立解码该 slice 的全部页（物理顺序）。 */
export function decodeVgcSliceRange(
    vgc: VgcParsed,
    sliceIndex: number,
    sliceBytes: Uint8Array,
    cbSet?: Vgs1CodebookSet,
): Array<{ readonly pageId: number; readonly payload: Uint8Array }>
{
    const slice = verifySliceBytes(vgc, sliceIndex, sliceBytes);
    const codebooks = cbSet ?? parseVgcCodebooks(vgc);
    const out: Array<{ pageId: number; payload: Uint8Array }> = [];

    for (let i = 0; i < slice.pageCount; i++)
    {
        const pid = vgc.physOrder[slice.firstPhysRank + i];
        const entry = vgc.pageEntries[pid];
        const recordOffsetInSlice = entry.byteOffset - slice.byteOffset;
        const payload = decodeNonRootRecord(vgc, entry, sliceBytes, recordOffsetInSlice, codebooks);

        out.push({ pageId: pid, payload });
    }

    return out;
}

/** 解码单个逻辑页（独立校验 slice/页 CRC；在整包缓冲区上按需解码一页）。 */
export function decodeVgcPage(
    vgc: VgcParsed,
    buffer: ArrayBuffer,
    pageId: number,
    cbSet?: Vgs1CodebookSet,
): Uint8Array
{
    if (!Number.isInteger(pageId) || pageId < 0 || pageId >= vgc.pageEntries.length) throw new Error(`VGC1 pageId=${pageId} 越界`);
    const entry = vgc.pageEntries[pageId];
    const bytes = new Uint8Array(buffer);

    if (entry.isRoot)
    {
        const rootData = bytes.subarray(vgc.header.rootDataOffset, vgc.header.rootDataOffset + vgc.header.rootDataBytes);

        return decodeVgcRootPage(vgc, rootData, pageId);
    }
    const rank = vgc.pidToPhysRank[pageId];
    const sliceIndex = Math.floor(rank / vgc.header.pagesPerSlice);
    const slice = vgc.sliceEntries[sliceIndex];

    if (!slice) throw new Error(`VGC1 页 ${pageId} 所在 slice ${sliceIndex} 不存在`);

    if (slice.byteOffset + slice.byteLength > bytes.byteLength) throw new Error(`VGC1 slice ${sliceIndex} 越界`);
    const sliceBytes = bytes.subarray(slice.byteOffset, slice.byteOffset + slice.byteLength);

    verifySliceBytes(vgc, sliceIndex, sliceBytes);
    const codebooks = cbSet ?? parseVgcCodebooks(vgc);

    return decodeNonRootRecord(vgc, entry, sliceBytes, entry.byteOffset - slice.byteOffset, codebooks);
}

/** 解码单个切片的全部页（整包缓冲区便捷入口）。 */
export function decodeVgcSlice(
    vgc: VgcParsed,
    buffer: ArrayBuffer,
    sliceIndex: number,
    cbSet?: Vgs1CodebookSet,
): Array<{ readonly pageId: number; readonly payload: Uint8Array }>
{
    if (!Number.isInteger(sliceIndex) || sliceIndex < 0 || sliceIndex >= vgc.sliceEntries.length)
    {
        throw new Error(`VGC1 sliceIndex=${sliceIndex} 越界`);
    }
    const slice = vgc.sliceEntries[sliceIndex];
    const bytes = new Uint8Array(buffer);

    if (slice.byteOffset + slice.byteLength > bytes.byteLength) throw new Error(`VGC1 slice ${sliceIndex} 越界`);
    const sliceBytes = bytes.subarray(slice.byteOffset, slice.byteOffset + slice.byteLength);

    return decodeVgcSliceRange(vgc, sliceIndex, sliceBytes, cbSet);
}

/** 从 VGC1 整包中按物理切片顺序逐页解码全部页（校验所有 slice/页 CRC），结果按逻辑 pageId 排列。 */
export function decodeAllVgcPages(vgc: VgcParsed, fileBuffer: ArrayBuffer): DecodedPages
{
    const t0 = performance.now();
    const payloads: Uint8Array[] = new Array(vgc.pageEntries.length);
    const bytes = new Uint8Array(fileBuffer);
    const codebooks = parseVgcCodebooks(vgc);
    let totalDecodedBytes = 0;
    const rootData = bytes.subarray(vgc.header.rootDataOffset, vgc.header.rootDataOffset + vgc.header.rootDataBytes);

    for (let p = 0; p < vgc.header.rootPageCount; p++)
    {
        const entry = vgc.pageEntries[p];
        const rel = entry.byteOffset - vgc.header.rootDataOffset;
        const payload = decodeRootRecord(vgc, entry, rootData.subarray(rel, rel + entry.compressedBytes));

        payloads[p] = payload;
        totalDecodedBytes += payload.byteLength;
    }
    for (let s = 0; s < vgc.sliceEntries.length; s++)
    {
        const slice = vgc.sliceEntries[s];

        if (slice.byteOffset + slice.byteLength > bytes.byteLength) throw new Error(`VGC1 slice ${s} 越界`);
        const sliceBytes = bytes.subarray(slice.byteOffset, slice.byteOffset + slice.byteLength);

        verifySliceBytes(vgc, s, sliceBytes);
        for (let i = 0; i < slice.pageCount; i++)
        {
            const pid = vgc.physOrder[slice.firstPhysRank + i];
            const entry = vgc.pageEntries[pid];
            const payload = decodeNonRootRecord(vgc, entry, sliceBytes, entry.byteOffset - slice.byteOffset, codebooks);

            payloads[pid] = payload;
            totalDecodedBytes += payload.byteLength;
        }
    }
    for (let p = 0; p < payloads.length; p++)
    {
        if (!payloads[p]) throw new Error(`VGC1 页 ${p} 未被任何切片解码`);
    }

    return { payloads, totalDecodedBytes, decodeMs: performance.now() - t0 };
}
