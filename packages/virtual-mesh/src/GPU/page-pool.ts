/**
 * M1 单资产页池（简化版）：把 VMZ8 解码后的位打包页簇在 CPU 上解包为
 * 「全局顶点流 + 全局 u16 索引流 + 每簇 GPU 结构体」，一次性上传 GPU 页池缓冲。
 *
 * - 顶点位置：Float32Array，每顶点 4 float（x, y, z, cavity/1.0），16 B/顶点；
 * - 顶点法线：Uint32Array，每顶点 1 word（低 8 位 nxQ，次 8 位 nyQ，八面体编码原始量化值，
 *   由 TSL 顶点着色器 decodeOctNormal 还原）；4 B/顶点；
 * - 索引：Uint32Array，每 word 打包 2 个 u16 簇内顶点索引（3 索引/三角形，2032 字节对齐由
 *   每簇 indexBaseWord 保证）；
 * - 簇结构体（80 B/簇，对应 TSL `Cluster`）：cullSphere / ownSphere / parentSphere (vec4f)、
 *   geom (uvec4: vertBase, indexBaseWord, triCount, vertCount | lod<<8 | groupId<<12)、
 *   ownError / parentError (f32)、conePacked / childGroupId (u32)。
 *
 * 这是原型阶段的「一次性全量上传」简化页池；4 KB 共享 arena、LRU 淘汰与流式上传留 M2 #1059。
 */
import type { VgmClusterTable, VgmParsed } from '../format/vgm-format';

export const CLUSTER_GPU_FLOATS = 20; // 80 B / cluster = 20 × u32/f32
export const CLUSTER_GPU_BYTES = 80;

export interface DecodedClusterPayloads
{
    readonly payloads: readonly Uint8Array[];
}

export interface VmGeometryBuffers
{
    /** 顶点位置：4 float/顶点（x,y,z,cavity） */
    readonly vertexPos: Float32Array;
    /** 顶点法线：1 u32/顶点（nxQ | nyQ<<8，八面体量化） */
    readonly vertexNormal: Uint32Array;
    /** 索引：2×u16 / u32 word */
    readonly indices: Uint32Array;
    /** 簇 GPU 结构体：20 u32/簇（同一块内存的 u32 视图） */
    readonly clusterU32: Uint32Array;
    /** 计数与统计 */
    readonly stats: {
        readonly totalVertices: number;
        readonly totalTriangles: number;
        readonly totalIndexWords: number;
        readonly clusterCount: number;
        /** 解码后位置 AABB（校验用） */
        readonly decodedAabbMin: readonly [number, number, number];
        readonly decodedAabbMax: readonly [number, number, number];
        /** 越界 / 不一致计数（应为 0） */
        readonly mismatchCount: number;
    };
    /** 解包耗时（ms） */
    readonly unpackMs: number;
}

/**
 * 把解码后的 VMZ8 位打包页解包到全局顶点/索引/簇缓冲（CPU 侧）。
 */
export function buildGeometryBuffers(parsed: VgmParsed, payloads: readonly Uint8Array[]): VmGeometryBuffers
{
    const t0 = performance.now();
    const ct: VgmClusterTable = parsed.clusters;
    const N = ct.count;
    const aabbMin = parsed.header.aabbMin;
    const extent = parsed.header.aabbExtent;

    // 1) 统计总量与每簇偏移
    let totalVertices = 0;
    let totalTriangles = 0;
    let totalIndexWords = 0;
    const vertBaseOf = new Uint32Array(N);
    const indexBaseWordOf = new Uint32Array(N);

    for (let c = 0; c < N; c++)
    {
        vertBaseOf[c] = totalVertices;
        indexBaseWordOf[c] = totalIndexWords;
        totalVertices += ct.vertCount[c];
        totalTriangles += ct.triCount[c];
        totalIndexWords += Math.ceil((ct.triCount[c] * 3) / 2);
    }

    const vertexPos = new Float32Array(totalVertices * 4);
    const vertexNormal = new Uint32Array(totalVertices);
    const indices = new Uint32Array(totalIndexWords);
    const indicesU16 = new Uint16Array(indices.buffer, indices.byteOffset, totalIndexWords * 2);
    const clusterBuffer = new ArrayBuffer(N * CLUSTER_GPU_BYTES);
    const clusterU32 = new Uint32Array(clusterBuffer);
    const clusterF32 = new Float32Array(clusterBuffer);

    const pageU32: Uint32Array[] = new Array(payloads.length);

    for (let p = 0; p < payloads.length; p++)
    {
        const bytes = payloads[p];

        pageU32[p] = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >>> 2);
    }

    let mismatchCount = 0;
    let decodedMinX = Infinity;
    let decodedMinY = Infinity;
    let decodedMinZ = Infinity;
    let decodedMaxX = -Infinity;
    let decodedMaxY = -Infinity;
    let decodedMaxZ = -Infinity;

    for (let c = 0; c < N; c++)
    {
        const pageId = ct.pageId[c];
        const page = parsed.pages[pageId];
        const u32 = pageU32[pageId];
        const dataOff = ct.clusterDataOff[c];

        if (!u32 || dataOff + 3 > u32.length)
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
        const nv = ct.vertCount[c];
        const nt = ct.triCount[c];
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
        const readBits = (n: number): number =>
        {
            if (n === 0) return 0;
            const w = dataStart + (bitPos >>> 5);
            const off = bitPos & 31;
            let v = u32[w] >>> off;

            if (off + n > 32) v |= u32[w + 1] << (32 - off);
            bitPos += n;

            return v & ((1 << n) - 1);
        };

        const vBase = vertBaseOf[c];
        const posBase = vBase * 4;

        for (let i = 0; i < nv; i++)
        {
            const gx = readBits(bx) + minX;
            const gy = readBits(by) + minY;
            const gz = readBits(bz) + minZ;
            const nxQ = readBits(norBits);
            const nyQ = readBits(norBits);
            let cavity = 1.0;

            if (hasUvs)
            {
                // 跳过 UV 量化位（M1 最小着色不采样贴图；UV 完整解码留 M2 #1060/#1061）
                readBits(bu);
                readBits(bv);
            }
            else if (cavBits > 0)
            {
                cavity = readBits(cavBits) * cavScale;
            }

            const px = aabbMin[0] + gx * sx;
            const py = aabbMin[1] + gy * sy;
            const pz = aabbMin[2] + gz * sz;
            const pi = posBase + i * 4;

            vertexPos[pi] = px;
            vertexPos[pi + 1] = py;
            vertexPos[pi + 2] = pz;
            vertexPos[pi + 3] = cavity;
            vertexNormal[vBase + i] = (nxQ & 0xff) | ((nyQ & 0xff) << 8);

            if (px < decodedMinX) decodedMinX = px;
            if (py < decodedMinY) decodedMinY = py;
            if (pz < decodedMinZ) decodedMinZ = pz;
            if (px > decodedMaxX) decodedMaxX = px;
            if (py > decodedMaxY) decodedMaxY = py;
            if (pz > decodedMaxZ) decodedMaxZ = pz;
        }

        // 三角形：v0 = idxBits；v1 = v0 + d1；v2 = v0 + d2（与 VMZ8 位打包顺序一致）
        bitPos = triBitOff;
        const iBase3 = indexBaseWordOf[c] * 2; // 以 u16 单位计（每簇起始按偶数 u16 对齐）

        for (let t = 0; t < nt; t++)
        {
            const v0 = readBits(idxBits);
            const v1 = v0 + readBits(triDeltaBits);
            const v2 = v0 + readBits(triDeltaBits);
            const p = iBase3 + t * 3;

            if (v0 >= nv || v1 >= nv || v2 >= nv) mismatchCount++;

            indicesU16[p] = v0;
            indicesU16[p + 1] = v1;
            indicesU16[p + 2] = v2;
        }

        if (nt !== parsed.clusters.triCount[c]) mismatchCount++;

        // 2) 写簇 GPU 结构体（80 B）
        const f = c * CLUSTER_GPU_FLOATS;
        const cs = c * 4;

        for (let k = 0; k < 4; k++)
        {
            clusterF32[f + k] = ct.cullSphere[cs + k];
            clusterF32[f + 4 + k] = ct.ownSphere[cs + k];
            clusterF32[f + 8 + k] = ct.parentSphere[cs + k];
        }
        clusterU32[f + 12] = vBase;
        clusterU32[f + 13] = indexBaseWordOf[c];
        clusterU32[f + 14] = nt;
        clusterU32[f + 15] = ((nv & 0xff) | ((ct.lod[c] & 0xf) << 8) | ((ct.groupId[c] & 0x7fff) << 12)) >>> 0;
        clusterF32[f + 16] = ct.ownError[c];
        clusterF32[f + 17] = ct.parentError[c];
        clusterU32[f + 18] = ct.conePacked[c];
        clusterU32[f + 19] = ct.childGroupId[c];
    }

    return {
        vertexPos,
        vertexNormal,
        indices,
        clusterU32,
        stats: {
            totalVertices,
            totalTriangles,
            totalIndexWords,
            clusterCount: N,
            decodedAabbMin: [decodedMinX, decodedMinY, decodedMinZ],
            decodedAabbMax: [decodedMaxX, decodedMaxY, decodedMaxZ],
            mismatchCount,
        },
        unpackMs: performance.now() - t0,
    };
}
