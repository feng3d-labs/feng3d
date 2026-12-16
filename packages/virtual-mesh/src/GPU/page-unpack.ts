/**
 * 单页 VMZ8 GPU 载荷解包（#1059 流式页粒度）：从 `VgmParsed` 元数据与单页解码载荷
 * （与 `.vgm`/VGC1 整包解码 bit-exact 的 16 KiB 页载荷）还原该页的：
 * - 顶点位置（Float32Array，4 float/顶点：xyz + cavity）；
 * - 顶点法线（Uint32Array，1 word/顶点：nxQ | nyQ<<8 八面体量化）；
 * - 索引（Uint32Array，每 word 2×u16 簇内索引）；
 * - 页内局部顶点/索引基址（与 `buildGeometryBuffers` 的全局基址减去页前缀一致）。
 *
 * 与 `page-pool.ts` 的 `buildGeometryBuffers` 使用同一 VMZ8 位打包解码公式（同一 `meshlet-decoder`
 * 输出布局），但只解一页 → 可放入页池 slot（页面级流式上传/淘汰）；`streamingUnpack.spec.ts`
 * 断言逐页解包拼装结果与整包 `buildGeometryBuffers` 逐字节一致。
 */
import type { VgmParsed } from '../format/vgm-format';

export interface PageUnpackLayout
{
    readonly pageId: number;
    readonly clusterStart: number;
    readonly clusterCount: number;
    readonly vertexCount: number;
    readonly indexWordCount: number;
    /** 每簇页内局部顶点基址（顶点单位，长度 = clusterCount） */
    readonly clusterLocalVertBase: Uint32Array;
    /** 每簇页内局部索引基址（u32 word 单位，长度 = clusterCount） */
    readonly clusterLocalIndexBase: Uint32Array;
}

export interface UnpackedPage extends PageUnpackLayout
{
    readonly vertexPos: Float32Array;
    readonly vertexNormal: Uint32Array;
    readonly indices: Uint32Array;
    readonly mismatchCount: number;
    readonly unpackMs: number;
}

/** 计算单页解包布局（顶点/索引计数与簇局部基址）；用于页池 slot 尺寸统计与解包。 */
export function computePageUnpackLayout(parsed: VgmParsed, pageId: number): PageUnpackLayout
{
    const pages = parsed.pages;

    if (!Number.isInteger(pageId) || pageId < 0 || pageId >= pages.length)
    {
        throw new Error(`页 ${pageId} 越界（totalPages=${pages.length}）`);
    }
    const page = pages[pageId];
    const ct = parsed.clusters;
    const clusterStart = page.clusterStart;
    const clusterCount = page.clusterCount;
    const clusterLocalVertBase = new Uint32Array(clusterCount);
    const clusterLocalIndexBase = new Uint32Array(clusterCount);
    let vertexCount = 0;
    let indexWordCount = 0;

    for (let i = 0; i < clusterCount; i++)
    {
        const c = clusterStart + i;

        if (c >= ct.count)
        {
            throw new Error(`页 ${pageId} 簇 ${c} 越界（totalClusters=${ct.count}）`);
        }
        clusterLocalVertBase[i] = vertexCount;
        clusterLocalIndexBase[i] = indexWordCount;
        vertexCount += ct.vertCount[c];
        indexWordCount += Math.ceil((ct.triCount[c] * 3) / 2);
    }

    return { pageId, clusterStart, clusterCount, vertexCount, indexWordCount, clusterLocalVertBase, clusterLocalIndexBase };
}

/**
 * 解包单页载荷到独立数组（布局见文件头）。损坏/短载荷不崩溃：越界簇按 `buildGeometryBuffers`
 * 同口径计入 `mismatchCount` 并跳过，输出数组仍按元数据尺寸分配。
 */
export function unpackPagePayload(parsed: VgmParsed, pageId: number, payload: Uint8Array): UnpackedPage
{
    const t0 = performance.now();
    const layout = computePageUnpackLayout(parsed, pageId);
    const page = parsed.pages[pageId];
    const ct = parsed.clusters;
    const header = parsed.header;
    const aabbMin = header.aabbMin;
    const extent = header.aabbExtent;

    if (!(payload instanceof Uint8Array))
    {
        throw new Error(`页 ${pageId} 载荷非 Uint8Array`);
    }
    const u32 = new Uint32Array(payload.buffer, payload.byteOffset, payload.byteLength >>> 2);
    const vertexPos = new Float32Array(layout.vertexCount * 4);
    const vertexNormal = new Uint32Array(layout.vertexCount);
    const indices = new Uint32Array(layout.indexWordCount);
    const indicesU16 = new Uint16Array(indices.buffer, 0, layout.indexWordCount * 2);
    let mismatchCount = 0;

    for (let i = 0; i < layout.clusterCount; i++)
    {
        const c = layout.clusterStart + i;
        const dataOff = ct.clusterDataOff[c];
        const nv = ct.vertCount[c];
        const nt = ct.triCount[c];
        const vBase = layout.clusterLocalVertBase[i];
        const indexWordBase = layout.clusterLocalIndexBase[i];

        if (dataOff + 3 > u32.length)
        {
            mismatchCount++;

            continue;
        }
        const h0 = u32[dataOff];
        const h1 = u32[dataOff + 1];
        const h2 = u32[dataOff + 2];
        const minX = h0 & 0xffff;
        const minY = (h0 >>> 16) & 0xffff;
        const minZ = h1 & 0xffff;
        const bx = (h1 >>> 16) & 31;
        const by = (h1 >>> 21) & 31;
        const bz = (h1 >>> 26) & 31;
        const isPos15 = (h1 & 0x80000000) !== 0;
        const idxBits = h2 & 15;
        const triDeltaBits = (h2 >>> 4) & 15;
        const norBits = (h2 >>> 8) & 15;
        const cavBits = (h2 >>> 12) & 15;
        const triBitOff = h2 >>> 16;
        const hasUvs = page.hasUvs;
        const hdrWords = hasUvs ? 5 : 3;
        const dataStart = dataOff + hdrWords;
        const bu = hasUvs ? (u32[dataOff + 4] & 31) : 0;
        const bv = hasUvs ? ((u32[dataOff + 4] >>> 5) & 31) : 0;
        const posMax = isPos15 ? 32767.0 : 16383.0;
        const invMax = 1.0 / posMax;
        const sx = extent[0] * invMax;
        const sy = extent[1] * invMax;
        const sz = extent[2] * invMax;
        const cavScale = cavBits === 6 ? 1 / 63 : (cavBits > 0 ? 1 / ((1 << cavBits) - 1) : 0);

        let bitPos = 0;
        let outOfRange = false;
        const readBits = (n: number): number =>
        {
            if (n === 0) return 0;
            const w = dataStart + (bitPos >>> 5);

            if (w >= u32.length)
            {
                outOfRange = true;
                bitPos += n;

                return 0;
            }
            const off = bitPos & 31;
            let v = u32[w] >>> off;

            if (off + n > 32)
            {
                v |= (w + 1 < u32.length ? u32[w + 1] : 0) << (32 - off);
            }
            bitPos += n;

            return v & ((1 << n) - 1);
        };

        const posBase = vBase * 4;

        for (let v = 0; v < nv; v++)
        {
            const gx = readBits(bx) + minX;
            const gy = readBits(by) + minY;
            const gz = readBits(bz) + minZ;
            const nxQ = readBits(norBits);
            const nyQ = readBits(norBits);
            let cavity = 1.0;

            if (hasUvs)
            {
                readBits(bu);
                readBits(bv);
            }
            else if (cavBits > 0)
            {
                cavity = readBits(cavBits) * cavScale;
            }
            const pi = posBase + v * 4;

            vertexPos[pi] = aabbMin[0] + gx * sx;
            vertexPos[pi + 1] = aabbMin[1] + gy * sy;
            vertexPos[pi + 2] = aabbMin[2] + gz * sz;
            vertexPos[pi + 3] = cavity;
            vertexNormal[vBase + v] = (nxQ & 0xff) | ((nyQ & 0xff) << 8);
        }

        bitPos = triBitOff;
        const iBase3 = indexWordBase * 2;

        for (let t = 0; t < nt; t++)
        {
            const v0 = readBits(idxBits);
            const v1 = v0 + readBits(triDeltaBits);
            const v2 = v0 + readBits(triDeltaBits);

            if (v0 >= nv || v1 >= nv || v2 >= nv) mismatchCount++;
            const p = iBase3 + t * 3;

            if (p + 2 < indicesU16.length)
            {
                indicesU16[p] = v0;
                indicesU16[p + 1] = v1;
                indicesU16[p + 2] = v2;
            }
            else
            {
                mismatchCount++;
            }
        }
        if (outOfRange) mismatchCount++;
    }

    return {
        ...layout,
        vertexPos,
        vertexNormal,
        indices,
        mismatchCount,
        unpackMs: performance.now() - t0,
    };
}
