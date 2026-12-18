/**
 * VMZ8 页解码入口（主线程同步解码，M1 原型；Worker 解码池留 M2 #1059）。
 *
 * 复用 Apache-2.0 的 VMZ8 解码器 `meshlet-decoder.ts`（见文件头修改声明与
 * THIRD_PARTY_NOTICES.md），按页目录把 `.vgm` 中的 VMZ8 wire blob 解码为 GPU 页布局。
 *
 * 健壮性边界（#1065 Phase A）：解码器本体假定页头与流长度合法（复用文件不引入 feng3d 校验逻辑），
 * 因此在调用前由本文件校验偏移/长度/魔数/VMZ8 头字段/流总长/解码尺寸安全上限，损坏或截断的
 * 页返回带页号的 `Error`，避免 DataView 越界读取、超大 `Uint8Array` 分配或解码器内部异常泄漏。
 */
import {
    VMZ8_HEADER_BYTES,
    VMZ8_MAGIC,
    type VgmPageInfo,
    type VgmParsed,
    type Vec3Tuple,
} from './vgm-format';
import { decodeVmz8SinglePage } from './meshlet-decoder';

/** 单页解码字节数安全上限（页大小可配置 16/32/64 KiB；上限远高于合法页，只拦恶意/损坏头部导致的大分配） */
export const MAX_DECODED_PAGE_BYTES = 16 * 1024 * 1024;

/** 解码结果：每页的位打包 GPU 页载荷（与页目录索引对应）。 */
export interface DecodedPages
{
    /** 与 `parsed.pages` 一一对应的解码后字节（位打包簇载荷，布局同 VM GPU pagePool） */
    readonly payloads: readonly Uint8Array[];
    /** 所有页解码字节总数 */
    readonly totalDecodedBytes: number;
    /** 解码耗时（毫秒，performance.now 口径） */
    readonly decodeMs: number;
}

function validateVmz8PageBlob(blob: Uint8Array, page: VgmPageInfo, pageIndex: number, maxPageBytes: number): void
{
    const len = blob.byteLength;

    if (len < VMZ8_HEADER_BYTES)
    {
        throw new Error(`页 ${pageIndex} VMZ8 头被截断：${len} B < ${VMZ8_HEADER_BYTES} B`);
    }
    if (page.clusterCount === 0)
    {
        throw new Error(`页 ${pageIndex} 不含簇（clusterCount=0）`);
    }
    if ((page.decodedByteSize & 3) !== 0)
    {
        throw new Error(`页 ${pageIndex} decodedByteSize 非 4 字节对齐：${page.decodedByteSize}`);
    }
    if (page.decodedByteSize > MAX_DECODED_PAGE_BYTES)
    {
        throw new Error(`页 ${pageIndex} decodedByteSize 超出安全上限：${page.decodedByteSize} > ${MAX_DECODED_PAGE_BYTES}`);
    }
    if (page.decodedByteSize > maxPageBytes)
    {
        throw new Error(`页 ${pageIndex} decodedByteSize 超出 maxPageBytes：${page.decodedByteSize} > ${maxPageBytes}`);
    }
    const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
    const magic = dv.getUint32(0, true);

    if (magic !== VMZ8_MAGIC)
    {
        throw new Error(`页 ${pageIndex} VMZ8 magic 不匹配：0x${magic.toString(16)}`);
    }
    const headerDecoded = dv.getUint32(4, true);
    const headerClusters = dv.getUint32(8, true);
    const flags = dv.getUint32(12, true);

    if (headerDecoded !== page.decodedByteSize)
    {
        throw new Error(`页 ${pageIndex} VMZ8 decodedByteSize 与页目录不一致：${headerDecoded} != ${page.decodedByteSize}`);
    }
    if (headerClusters !== page.clusterCount)
    {
        throw new Error(`页 ${pageIndex} VMZ8 clusterCount 与页目录不一致：${headerClusters} != ${page.clusterCount}`);
    }
    if ((flags & 16) === 0)
    {
        throw new Error(`页 ${pageIndex} VMZ8 flags 不匹配：0x${flags.toString(16)} 缺少 VMZ8 位（bit4）`);
    }
    let streamTotal = 0;

    for (let s = 0; s < 19; s++) streamTotal += dv.getUint32(16 + s * 4, true);
    const expectBlob = VMZ8_HEADER_BYTES + page.clusterCount * 2 + streamTotal;

    if (expectBlob !== len)
    {
        throw new Error(`页 ${pageIndex} VMZ8 blob 长度不一致：92+clHdr(${page.clusterCount * 2})+streams(${streamTotal})=${expectBlob} != byteSize=${len}`);
    }
}

/** 从 `.vgm` 整包中逐页解码全部 VMZ8 页。 */
export function decodeAllVmz8Pages(parsed: VgmParsed, fileBuffer: ArrayBuffer): DecodedPages
{
    const t0 = performance.now();
    const payloads: Uint8Array[] = new Array(parsed.pages.length);
    const extent: Vec3Tuple = parsed.header.aabbExtent;
    const fileLength = fileBuffer.byteLength;
    let totalDecodedBytes = 0;

    if (!extent.every(Number.isFinite) || extent.some((v) => !(v > 0)))
    {
        throw new Error(`.vgm AABB extent 非法：${[extent[0], extent[1], extent[2]].join(',')}`);
    }
    for (let p = 0; p < parsed.pages.length; p++)
    {
        const page: VgmPageInfo = parsed.pages[p];

        if (!Number.isSafeInteger(page.byteOffset) || page.byteOffset < 0 || page.byteOffset > fileLength
            || !Number.isSafeInteger(page.byteSize) || page.byteSize < 0 || page.byteSize > fileLength - page.byteOffset)
        {
            throw new Error(`页 ${p} 数据越界：[${page.byteOffset}, +${page.byteSize}) 超出 ${fileLength} B`);
        }
        const blob = new Uint8Array(fileBuffer, page.byteOffset, page.byteSize);

        validateVmz8PageBlob(blob, page, p, parsed.header.maxPageBytes);
        let decoded: Uint8Array;

        try
        {
            decoded = decodeVmz8SinglePage(blob, extent);
        }
        catch (err)
        {
            const message = err instanceof Error ? err.message : String(err);

            throw new Error(`页 ${p} VMZ8 解码失败：${message}`);
        }
        if (decoded.byteLength !== page.decodedByteSize)
        {
            throw new Error(`页 ${p} 解码字节数不匹配：${decoded.byteLength} != 目录 ${page.decodedByteSize}`);
        }
        payloads[p] = decoded;
        totalDecodedBytes += decoded.byteLength;
    }

    return { payloads, totalDecodedBytes, decodeMs: performance.now() - t0 };
}
