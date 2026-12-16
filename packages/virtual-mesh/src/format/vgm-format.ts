/**
 * `.vgm` v3 资产格式解析（虚拟几何簇 DAG 离线产物，由 tools/vgm-builder 生成，见
 * docs/virtual-mesh-offline-pipeline.md）。
 *
 * 本文件为 feng3d 原创实现：按 `tools/vgm-builder/vgm_format.hpp` 的二进制布局逐字段解析
 * 头 / 簇元数据表 / 页目录表 / 组目录与父组依赖表，不拷贝 webgpu-virtual-mesh 代码；
 * 字段语义参考其公开格式说明（Apache-2.0，commit 563e2b04，见 THIRD_PARTY_NOTICES.md）。
 */

export const VGM_MAGIC = 0x334d4756; // "VGM3"
export const VGM_VERSION = 3;
export const VMZ8_MAGIC = 0x385a4d56; // "VMZ8"
export const INVALID_PAGE = 0xffff;
export const INVALID_GROUP = 0xffffffff;
export const HEADER_BYTES = 128;
export const CLUSTER_META_BYTES = 80;
export const PAGE_DIR_BYTES = 32;
export const GROUP_DIR_BYTES = 16;
export const VMZ8_HEADER_BYTES = 92;
export const MAX_CLUSTER_TRIS = 128;
export const MAX_CLUSTER_VERTS = 256;

/** 4 个 firstVertex 桶（0 / 512 / 1024 / 1536）的三角形数上限：≤48 / ≤84 / ≤112 / ≤128 */
export const BUCKET_TRI_LIMITS: readonly number[] = [48, 84, 112, 128];
/** 每个桶对应的顶点槽宽度（512）：`baseVertex = bucket * 512`（即 firstVertex 桶 0/512/1024/1536） */
export const BUCKET_VERTEX_STRIDE = 512;
export const BUCKET_VERTEX_BASE: readonly number[] = [0, 512, 1024, 1536];
/** 每个桶的 `indexCount` 上限（桶最大三角形数 × 3） */
export const BUCKET_MAX_INDICES: readonly number[] = [144, 252, 336, 384];

export type Vec3Tuple = readonly [number, number, number];

export interface VgmHeader
{
    readonly magic: number;
    readonly version: number;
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
    readonly aabbMin: Vec3Tuple;
    readonly aabbMax: Vec3Tuple;
    readonly aabbExtent: Vec3Tuple;
    readonly clusterMetaOffset: number;
    readonly pageTableOffset: number;
    readonly groupDirOffset: number;
    readonly groupDepsOffset: number;
    readonly pageDataOffset: number;
    readonly totalGroupDeps: number;
    readonly rootGroupId: number;
}

export interface VgmPageInfo
{
    readonly pageId: number;
    readonly byteOffset: number;
    readonly byteSize: number;
    readonly decodedByteSize: number;
    readonly clusterStart: number;
    readonly clusterCount: number;
    readonly lodLevel: number;
    /** VMZ8 页头 flags：bit0 hasUVs，bit1 posBits==15，bit4 VMZ8 */
    readonly pageFlags: number;
    readonly hasUvs: boolean;
    readonly isPos15: boolean;
}

export interface VgmGroupInfo
{
    readonly groupId: number;
    readonly pageId: number;
    readonly parentGroupOffset: number;
    readonly parentGroupCount: number;
    readonly lodLevel: number;
}

/**
 * 簇元数据表（按列拆成 typed array，便于 CPU 参考与直接上传 GPU 结构体）。
 * 字段与 `.vgm` 80 B `ClusterMeta` 一一对应。
 */
export interface VgmClusterTable
{
    readonly count: number;
    /** xyz center + w radius（4 floats / 簇） */
    readonly cullSphere: Float32Array;
    /** xyz center + w radius（单调 own error 球） */
    readonly ownSphere: Float32Array;
    /** xyz center + w radius（单调 parent error 球） */
    readonly parentSphere: Float32Array;
    readonly ownError: Float32Array;
    readonly parentError: Float32Array;
    /** snorm8 x/y/z + cutoff（byte3） */
    readonly conePacked: Uint32Array;
    readonly pageId: Uint16Array;
    readonly childPageId: Uint16Array;
    readonly childGroupId: Uint32Array;
    readonly clusterDataOff: Uint32Array;
    readonly vertCount: Uint16Array;
    readonly triCount: Uint16Array;
    readonly lod: Uint8Array;
    readonly groupId: Uint32Array;
}

export interface VgmParsed
{
    readonly header: VgmHeader;
    readonly clusters: VgmClusterTable;
    readonly pages: readonly VgmPageInfo[];
    readonly groups: readonly VgmGroupInfo[];
}

function readVec3(dv: DataView, offset: number): [number, number, number]
{
    return [dv.getFloat32(offset, true), dv.getFloat32(offset + 4, true), dv.getFloat32(offset + 8, true)];
}

/** 解析 `.vgm` v3 文件头。 */
export function parseVgmHeader(buffer: ArrayBuffer): VgmHeader
{
    if (buffer.byteLength < HEADER_BYTES) throw new Error(`.vgm 文件过短：${buffer.byteLength} B`);
    const dv = new DataView(buffer);
    const magic = dv.getUint32(0, true);

    if (magic !== VGM_MAGIC) throw new Error(`.vgm magic 不匹配：0x${magic.toString(16)}（期望 VGM3=0x334d4756）`);
    const version = dv.getUint32(4, true);

    if (version !== VGM_VERSION) throw new Error(`不支持的 .vgm 版本 ${version}（期望 ${VGM_VERSION}）`);

    const aabbMin = readVec3(dv, 48);
    const aabbMax = readVec3(dv, 64);

    if (!aabbMin.every(Number.isFinite) || !aabbMax.every(Number.isFinite))
    {
        throw new Error(`.vgm AABB 含 NaN/Inf：min=${aabbMin.join(',')} max=${aabbMax.join(',')}`);
    }
    if (aabbMin.some((v, i) => v > aabbMax[i]))
    {
        throw new Error(`.vgm AABB min > max：min=${aabbMin.join(',')} max=${aabbMax.join(',')}`);
    }
    const aabbExtent: [number, number, number] = [
        Math.max(Math.fround(aabbMax[0] - aabbMin[0]), 1e-5),
        Math.max(Math.fround(aabbMax[1] - aabbMin[1]), 1e-5),
        Math.max(Math.fround(aabbMax[2] - aabbMin[2]), 1e-5),
    ];

    return {
        magic,
        version,
        flags: dv.getUint32(8, true),
        totalClusters: dv.getUint32(12, true),
        totalPages: dv.getUint32(16, true),
        rootPageCount: dv.getUint32(20, true),
        maxLodLevel: dv.getUint32(24, true),
        sourceTriangleCount: dv.getUint32(28, true),
        sourceVertexCount: dv.getUint32(32, true),
        totalDagTriangles: dv.getUint32(36, true),
        maxPageBytes: dv.getUint32(40, true),
        totalGroups: dv.getUint32(44, true),
        aabbMin,
        aabbMax,
        aabbExtent,
        clusterMetaOffset: Number(dv.getBigUint64(80, true)),
        pageTableOffset: Number(dv.getBigUint64(88, true)),
        groupDirOffset: Number(dv.getBigUint64(96, true)),
        groupDepsOffset: Number(dv.getBigUint64(104, true)),
        pageDataOffset: Number(dv.getBigUint64(112, true)),
        totalGroupDeps: dv.getUint32(120, true),
        rootGroupId: dv.getUint32(124, true),
    };
}

/**
 * 解析 `.vgm` v3 全部元数据表（头、簇元数据、页目录、组目录）。
 *
 * 注意：不解析页数据（VMZ8 blob 由调用方按页目录偏移传给解码器）。
 */
export function parseVgm(buffer: ArrayBuffer): VgmParsed
{
    const header = parseVgmHeader(buffer);
    const dv = new DataView(buffer);
    const bufferLength = buffer.byteLength;
    const { totalClusters: N, totalPages: P, totalGroups: G } = header;

    // 空资产（0 簇 / 0 页 / 0 组）不是合法 `.vgm` v3（与 tools/vgm-offline/verify-vgm.mjs 口径一致）
    if (N === 0) throw new Error('.vgm 不含任何簇（空资产无效）');
    if (P === 0) throw new Error('.vgm 不含任何页（空资产无效）');
    if (G === 0) throw new Error('.vgm 不含任何组（空资产无效）');
    if (header.maxPageBytes === 0) throw new Error(`.vgm maxPageBytes 非法：${header.maxPageBytes}`);

    const tableInRange = (offset: number, count: number, itemBytes: number) =>
        offset <= bufferLength && count <= Math.floor((bufferLength - offset) / itemBytes);

    if (!tableInRange(header.clusterMetaOffset, N, CLUSTER_META_BYTES)) throw new Error('簇元数据表越界');
    if (!tableInRange(header.pageTableOffset, P, PAGE_DIR_BYTES)) throw new Error('页目录表越界');
    if (!tableInRange(header.groupDirOffset, G, GROUP_DIR_BYTES)) throw new Error('组目录表越界');
    if (header.totalGroupDeps > 0 && !tableInRange(header.groupDepsOffset, header.totalGroupDeps, 4)) throw new Error('组依赖表越界');
    if (header.pageDataOffset > bufferLength) throw new Error('页数据偏移越界');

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

    const cmBase = header.clusterMetaOffset;

    for (let c = 0; c < N; c++)
    {
        const o = cmBase + c * CLUSTER_META_BYTES;
        const f = c * 4;
        let finite = true;

        for (let k = 0; k < 4; k++)
        {
            const cv = dv.getFloat32(o + k * 4, true);
            const ov = dv.getFloat32(o + 16 + k * 4, true);
            const pv = dv.getFloat32(o + 32 + k * 4, true);

            cullSphere[f + k] = cv;
            ownSphere[f + k] = ov;
            parentSphere[f + k] = pv;
            if (!Number.isFinite(cv) || !Number.isFinite(ov) || !Number.isFinite(pv)) finite = false;
        }
        ownError[c] = dv.getFloat32(o + 48, true);
        parentError[c] = dv.getFloat32(o + 52, true);
        if (!Number.isFinite(ownError[c]) || !Number.isFinite(parentError[c])) finite = false;
        if (!finite) throw new Error(`簇 ${c} 含 NaN/Inf`);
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

        if (pageId[c] >= P) throw new Error(`簇 ${c} pageId 越界：${pageId[c]} >= ${P}`);
        if (childPageId[c] !== INVALID_PAGE && childPageId[c] >= P) throw new Error(`簇 ${c} childPageId 越界：${childPageId[c]} >= ${P}`);
        if (groupId[c] >= G) throw new Error(`簇 ${c} groupId 越界：${groupId[c]} >= ${G}`);
        if (childGroupId[c] !== INVALID_GROUP && childGroupId[c] >= G) throw new Error(`簇 ${c} childGroupId 越界：${childGroupId[c]} >= ${G}`);
        if (lod[c] > header.maxLodLevel) throw new Error(`簇 ${c} lod 越界：${lod[c]} > ${header.maxLodLevel}`);
        if (triCount[c] === 0) throw new Error(`簇 ${c} triCount=0`);
        if (triCount[c] > MAX_CLUSTER_TRIS) throw new Error(`簇 ${c} triCount 越界：${triCount[c]} > ${MAX_CLUSTER_TRIS}`);
        if (vertCount[c] === 0) throw new Error(`簇 ${c} vertCount=0`);
        if (vertCount[c] > MAX_CLUSTER_VERTS) throw new Error(`簇 ${c} vertCount 越界：${vertCount[c]} > ${MAX_CLUSTER_VERTS}`);
    }

    const pages: VgmPageInfo[] = [];
    let totalPageClusters = 0;
    const expectedPageFlags = ((header.flags & 8) !== 0 ? 1 : 0) | (((header.flags >>> 8) & 31) === 15 ? 2 : 0) | 16;

    for (let p = 0; p < P; p++)
    {
        const o = header.pageTableOffset + p * PAGE_DIR_BYTES;
        const byteOffsetBig = dv.getBigUint64(o, true);

        if (byteOffsetBig > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`页 ${p} 数据越界：byteOffset 超过 MAX_SAFE_INTEGER`);
        const byteOffset = Number(byteOffsetBig);
        const byteSize = dv.getUint32(o + 8, true);
        const decodedByteSize = dv.getUint32(o + 12, true);
        const clusterStart = dv.getUint32(o + 16, true);
        const clusterCount = dv.getUint32(o + 20, true);
        const lodLevel = dv.getUint32(o + 28, true);

        if (byteOffset > bufferLength || byteSize > bufferLength - byteOffset) throw new Error(`页 ${p} 数据越界：[${byteOffset}, +${byteSize}) 超出 ${bufferLength} B`);
        if (byteSize < VMZ8_HEADER_BYTES) throw new Error(`页 ${p} VMZ8 头过短：${byteSize} B < ${VMZ8_HEADER_BYTES} B`);
        if (clusterCount === 0) throw new Error(`页 ${p} 不含簇`);
        if (clusterStart > N || clusterCount > N - clusterStart) throw new Error(`页 ${p} 簇范围越界：[${clusterStart}, +${clusterCount}) 超出 totalClusters=${N}`);
        if (decodedByteSize > header.maxPageBytes) throw new Error(`页 ${p} decodedByteSize 超出 maxPageBytes：${decodedByteSize} > ${header.maxPageBytes}`);
        if (dv.getUint32(byteOffset, true) !== VMZ8_MAGIC) throw new Error(`页 ${p} VMZ8 magic 不匹配`);
        const vmzDecoded = dv.getUint32(byteOffset + 4, true);
        const vmzClusters = dv.getUint32(byteOffset + 8, true);
        const pageFlags = dv.getUint32(byteOffset + 12, true);

        if (vmzDecoded !== decodedByteSize) throw new Error(`页 ${p} VMZ8 decodedByteSize 与页目录不一致：${vmzDecoded} != ${decodedByteSize}`);
        if (vmzClusters !== clusterCount) throw new Error(`页 ${p} VMZ8 clusterCount 与页目录不一致：${vmzClusters} != ${clusterCount}`);
        if (pageFlags !== expectedPageFlags) throw new Error(`页 ${p} VMZ8 flags 不匹配：${pageFlags} != ${expectedPageFlags}`);
        totalPageClusters += clusterCount;
        pages.push({
            pageId: p,
            byteOffset,
            byteSize,
            decodedByteSize,
            clusterStart,
            clusterCount,
            lodLevel,
            pageFlags,
            hasUvs: (pageFlags & 1) !== 0,
            isPos15: (pageFlags & 2) !== 0,
        });
    }
    if (totalPageClusters !== N) throw new Error(`页目录簇总数越界：${totalPageClusters} != totalClusters=${N}`);

    const groups: VgmGroupInfo[] = [];

    for (let g = 0; g < G; g++)
    {
        const o = header.groupDirOffset + g * GROUP_DIR_BYTES;
        const pageGroupId = dv.getUint32(o, true);
        const parentGroupOffset = dv.getUint32(o + 4, true);
        const parentGroupCount = dv.getUint32(o + 8, true);
        const lodLevel = dv.getUint32(o + 12, true);

        if (pageGroupId !== INVALID_PAGE && pageGroupId >= P) throw new Error(`组 ${g} pageId 越界：${pageGroupId} >= ${P}`);
        if (parentGroupOffset > header.totalGroupDeps || parentGroupCount > header.totalGroupDeps - parentGroupOffset)
        {
            throw new Error(`组 ${g} 父组依赖越界：[${parentGroupOffset}, +${parentGroupCount}) 超出 totalGroupDeps=${header.totalGroupDeps}`);
        }
        for (let k = 0; k < parentGroupCount; k++)
        {
            const parentId = dv.getUint32(header.groupDepsOffset + (parentGroupOffset + k) * 4, true);

            if (parentId >= G) throw new Error(`组 ${g} 父组 id 越界：${parentId} >= ${G}`);
        }
        if (lodLevel > header.maxLodLevel) throw new Error(`组 ${g} lodLevel 越界：${lodLevel} > ${header.maxLodLevel}`);
        groups.push({
            groupId: g,
            pageId: pageGroupId,
            parentGroupOffset,
            parentGroupCount,
            lodLevel,
        });
    }

    return {
        header,
        clusters: {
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
        },
        pages,
        groups,
    };
}

/** 三角形数 → 桶号（0..3；≤48 / ≤84 / ≤112 / ≤128）。 */
export function bucketForTriCount(triCnt: number): number
{
    if (triCnt <= 48) return 0;
    if (triCnt <= 84) return 1;
    if (triCnt <= 112) return 2;

    return 3;
}

/** 统计每个桶的簇容量与分桶起始偏移（顺序：桶 0..3 连续拼接）。 */
export function computeBucketLayout(triCounts: Uint16Array): { bases: [number, number, number, number]; caps: [number, number, number, number]; total: number }
{
    const caps: [number, number, number, number] = [0, 0, 0, 0];

    for (let c = 0; c < triCounts.length; c++) caps[bucketForTriCount(triCounts[c])]++;

    const bases: [number, number, number, number] = [0, caps[0], caps[0] + caps[1], caps[0] + caps[1] + caps[2]];

    return { bases, caps, total: caps[0] + caps[1] + caps[2] + caps[3] };
}

