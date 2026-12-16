/**
 * VMZ8 页解码入口（主线程同步解码，M1 原型；Worker 解码池留 M2 #1059）。
 *
 * 复用 Apache-2.0 的 VMZ8 解码器 `meshlet-decoder.ts`（见文件头修改声明与
 * THIRD_PARTY_NOTICES.md），按页目录把 `.vgm` 中的 VMZ8 wire blob 解码为 GPU 页布局。
 */
import type { VgmPageInfo, VgmParsed, Vec3Tuple } from './vgm-format';
import { decodeVmz8SinglePage } from './meshlet-decoder';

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

/** 从 `.vgm` 整包中逐页解码全部 VMZ8 页。 */
export function decodeAllVmz8Pages(parsed: VgmParsed, fileBuffer: ArrayBuffer): DecodedPages
{
    const t0 = performance.now();
    const payloads: Uint8Array[] = new Array(parsed.pages.length);
    const extent: Vec3Tuple = parsed.header.aabbExtent;
    let totalDecodedBytes = 0;

    for (let p = 0; p < parsed.pages.length; p++)
    {
        const page: VgmPageInfo = parsed.pages[p];
        const blob = new Uint8Array(fileBuffer, page.byteOffset, page.byteSize);
        const decoded = decodeVmz8SinglePage(blob, extent);

        if (decoded.byteLength !== page.decodedByteSize)
        {
            throw new Error(`页 ${p} 解码字节数不匹配：${decoded.byteLength} != 目录 ${page.decodedByteSize}`);
        }
        payloads[p] = decoded;
        totalDecodedBytes += decoded.byteLength;
    }

    return { payloads, totalDecodedBytes, decodeMs: performance.now() - t0 };
}
