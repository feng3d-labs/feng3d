/**
 * 测试专用 `.vgm` v3 原始布局读写辅助（独立于生产解析器 `vgm-format.ts`）。
 *
 * 用途：
 * - 往返测试：按 `tools/vgm-builder/vgm_format.hpp` 的连续布局把原始元数据重新序列化为字节，
 *   断言 `writeRawVgm(readRawVgm(buf))` 与原始文件逐字节一致；
 * - 变异测试：读取夹具 → 修改簇/页/组字段 → 重新序列化，喂给不变量校验 / 解析器 / 解码器，
 *   验证损坏输入返回可预期错误；
 * - 不含生产代码逻辑，不参与运行时。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const HEADER_BYTES = 128;
export const CLUSTER_META_BYTES = 80;
export const PAGE_DIR_BYTES = 32;
export const GROUP_DIR_BYTES = 16;
export const VMZ8_HEADER_BYTES = 92;

export function fixturePath(name: string): string
{
    return fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
}

export function readFixtureBytes(name: string): Uint8Array
{
    const nodeBuffer = readFileSync(fixturePath(name));
    const copy = new Uint8Array(nodeBuffer.byteLength);

    copy.set(nodeBuffer);

    return copy;
}

export function readFixture(name: string): ArrayBuffer
{
    return readFixtureBytes(name).buffer;
}

export function cloneBuffer(buffer: ArrayBuffer | Uint8Array): ArrayBuffer
{
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    const copy = new Uint8Array(bytes.byteLength);

    copy.set(bytes);

    return copy.buffer;
}

export interface RawVgmHeader
{
    magic: number;
    version: number;
    flags: number;
    totalClusters: number;
    totalPages: number;
    rootPageCount: number;
    maxLodLevel: number;
    sourceTriangleCount: number;
    sourceVertexCount: number;
    totalDagTriangles: number;
    maxPageBytes: number;
    totalGroups: number;
    aabbMin: [number, number, number, number];
    aabbMax: [number, number, number, number];
    clusterMetaOffset: number;
    pageTableOffset: number;
    groupDirOffset: number;
    groupDepsOffset: number;
    pageDataOffset: number;
    totalGroupDeps: number;
    rootGroupId: number;
}

export interface RawVgmCluster
{
    cullSphere: [number, number, number, number];
    ownSphere: [number, number, number, number];
    parentSphere: [number, number, number, number];
    ownError: number;
    parentError: number;
    conePacked: number;
    pageId: number;
    childPageId: number;
    childGroupId: number;
    clusterDataOff: number;
    vertCount: number;
    triCount: number;
    lod: number;
    groupId: number;
}

export interface RawVgmPage
{
    byteOffset: number;
    byteSize: number;
    decodedByteSize: number;
    clusterStart: number;
    clusterCount: number;
    groupCount: number;
    lodLevel: number;
    blob: Uint8Array;
}

export interface RawVgmGroup
{
    pageId: number;
    parentOffset: number;
    parentCount: number;
    lodLevel: number;
    parents: number[];
}

export interface RawVgm
{
    header: RawVgmHeader;
    clusters: RawVgmCluster[];
    pages: RawVgmPage[];
    groups: RawVgmGroup[];
    groupDeps: number[];
}

/** 按 `vgm_format.hpp` 布局读取原始 `.vgm`（不校验不变量，供往返/变异测试使用）。 */
export function readRawVgm(input: ArrayBuffer | Uint8Array): RawVgm
{
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const u32 = (o: number) => dv.getUint32(o, true);
    const f32 = (o: number) => dv.getFloat32(o, true);
    const u64 = (o: number) => Number(dv.getBigUint64(o, true));

    if (bytes.byteLength < HEADER_BYTES) throw new Error('raw .vgm shorter than 128-byte header');
    const header: RawVgmHeader = {
        magic: u32(0),
        version: u32(4),
        flags: u32(8),
        totalClusters: u32(12),
        totalPages: u32(16),
        rootPageCount: u32(20),
        maxLodLevel: u32(24),
        sourceTriangleCount: u32(28),
        sourceVertexCount: u32(32),
        totalDagTriangles: u32(36),
        maxPageBytes: u32(40),
        totalGroups: u32(44),
        aabbMin: [f32(48), f32(52), f32(56), f32(60)],
        aabbMax: [f32(64), f32(68), f32(72), f32(76)],
        clusterMetaOffset: u64(80),
        pageTableOffset: u64(88),
        groupDirOffset: u64(96),
        groupDepsOffset: u64(104),
        pageDataOffset: u64(112),
        totalGroupDeps: u32(120),
        rootGroupId: u32(124),
    };
    const clusters: RawVgmCluster[] = [];

    for (let c = 0; c < header.totalClusters; c++)
    {
        const o = header.clusterMetaOffset + c * CLUSTER_META_BYTES;
        const sphere = (base: number): [number, number, number, number] => [f32(base), f32(base + 4), f32(base + 8), f32(base + 12)];
        const pcp = u32(o + 60);
        const vtc = u32(o + 72);
        const lg = u32(o + 76);

        clusters.push({
            cullSphere: sphere(o),
            ownSphere: sphere(o + 16),
            parentSphere: sphere(o + 32),
            ownError: f32(o + 48),
            parentError: f32(o + 52),
            conePacked: u32(o + 56),
            pageId: pcp & 0xffff,
            childPageId: pcp >>> 16,
            childGroupId: u32(o + 64),
            clusterDataOff: u32(o + 68),
            vertCount: vtc & 0xffff,
            triCount: vtc >>> 16,
            lod: lg & 0xff,
            groupId: lg >>> 8,
        });
    }
    const pageDir: { byteOffset: number; byteSize: number; decodedByteSize: number; clusterStart: number; clusterCount: number; groupCount: number; lodLevel: number }[] = [];

    for (let p = 0; p < header.totalPages; p++)
    {
        const o = header.pageTableOffset + p * PAGE_DIR_BYTES;

        pageDir.push({
            byteOffset: u64(o),
            byteSize: u32(o + 8),
            decodedByteSize: u32(o + 12),
            clusterStart: u32(o + 16),
            clusterCount: u32(o + 20),
            groupCount: u32(o + 24),
            lodLevel: u32(o + 28),
        });
    }
    const groupDeps: number[] = [];

    for (let d = 0; d < header.totalGroupDeps; d++) groupDeps.push(u32(header.groupDepsOffset + d * 4));
    const pages: RawVgmPage[] = pageDir.map((pd) => ({
        ...pd,
        blob: bytes.slice(pd.byteOffset, pd.byteOffset + pd.byteSize),
    }));
    const groups: RawVgmGroup[] = [];

    for (let g = 0; g < header.totalGroups; g++)
    {
        const o = header.groupDirOffset + g * GROUP_DIR_BYTES;
        const parentOffset = u32(o + 4);
        const parentCount = u32(o + 8);

        groups.push({
            pageId: u32(o),
            parentOffset,
            parentCount,
            lodLevel: u32(o + 12),
            parents: groupDeps.slice(parentOffset, parentOffset + parentCount),
        });
    }

    return { header, clusters, pages, groups, groupDeps };
}

function align16(n: number): number
{
    return (n + 15) & ~15;
}

/**
 * 按与 `vgm-builder` 相同的连续布局序列化原始 `.vgm`。
 * 表的偏移 / 计数 / 父组偏移由数据重新计算；其余头字段沿用 `raw.header`。
 */
export function writeRawVgm(raw: RawVgm): ArrayBuffer
{
    const N = raw.clusters.length;
    const P = raw.pages.length;
    const G = raw.groups.length;
    const groupDeps: number[] = [];
    const groupParentOffsets: number[] = [];

    for (const g of raw.groups)
    {
        groupParentOffsets.push(groupDeps.length);
        groupDeps.push(...g.parents);
    }
    const clusterMetaOffset = HEADER_BYTES;
    const pageTableOffset = clusterMetaOffset + N * CLUSTER_META_BYTES;
    const groupDirOffset = pageTableOffset + P * PAGE_DIR_BYTES;
    const groupDepsOffset = groupDirOffset + G * GROUP_DIR_BYTES;
    const pageDataOffset = align16(groupDepsOffset + groupDeps.length * 4);
    const pageOffsets: number[] = [];
    let cursor = pageDataOffset;

    for (const page of raw.pages)
    {
        pageOffsets.push(cursor);
        cursor += page.blob.byteLength;
    }
    const totalBytes = cursor;
    const buffer = new ArrayBuffer(totalBytes);
    const out = new Uint8Array(buffer);
    const dv = new DataView(buffer);
    const h = raw.header;

    dv.setUint32(0, h.magic, true);
    dv.setUint32(4, h.version, true);
    dv.setUint32(8, h.flags, true);
    dv.setUint32(12, N, true);
    dv.setUint32(16, P, true);
    dv.setUint32(20, h.rootPageCount, true);
    dv.setUint32(24, h.maxLodLevel, true);
    dv.setUint32(28, h.sourceTriangleCount, true);
    dv.setUint32(32, h.sourceVertexCount, true);
    dv.setUint32(36, h.totalDagTriangles, true);
    dv.setUint32(40, h.maxPageBytes, true);
    dv.setUint32(44, G, true);
    for (let k = 0; k < 4; k++)
    {
        dv.setFloat32(48 + k * 4, h.aabbMin[k], true);
        dv.setFloat32(64 + k * 4, h.aabbMax[k], true);
    }
    dv.setBigUint64(80, BigInt(clusterMetaOffset), true);
    dv.setBigUint64(88, BigInt(pageTableOffset), true);
    dv.setBigUint64(96, BigInt(groupDirOffset), true);
    dv.setBigUint64(104, BigInt(groupDepsOffset), true);
    dv.setBigUint64(112, BigInt(pageDataOffset), true);
    dv.setUint32(120, groupDeps.length, true);
    dv.setUint32(124, h.rootGroupId, true);

    for (let c = 0; c < N; c++)
    {
        const cl = raw.clusters[c];
        const o = clusterMetaOffset + c * CLUSTER_META_BYTES;
        const sphere = (base: number, s: [number, number, number, number]) =>
        {
            for (let k = 0; k < 4; k++) dv.setFloat32(base + k * 4, s[k], true);
        };

        sphere(o, cl.cullSphere);
        sphere(o + 16, cl.ownSphere);
        sphere(o + 32, cl.parentSphere);
        dv.setFloat32(o + 48, cl.ownError, true);
        dv.setFloat32(o + 52, cl.parentError, true);
        dv.setUint32(o + 56, cl.conePacked, true);
        dv.setUint32(o + 60, ((cl.pageId & 0xffff) | ((cl.childPageId & 0xffff) << 16)) >>> 0, true);
        dv.setUint32(o + 64, cl.childGroupId >>> 0, true);
        dv.setUint32(o + 68, cl.clusterDataOff >>> 0, true);
        dv.setUint32(o + 72, ((cl.vertCount & 0xffff) | ((cl.triCount & 0xffff) << 16)) >>> 0, true);
        dv.setUint32(o + 76, ((cl.lod & 0xff) | ((cl.groupId & 0xffffff) << 8)) >>> 0, true);
    }
    for (let p = 0; p < P; p++)
    {
        const pg = raw.pages[p];
        const o = pageTableOffset + p * PAGE_DIR_BYTES;

        dv.setBigUint64(o, BigInt(pageOffsets[p]), true);
        dv.setUint32(o + 8, pg.blob.byteLength, true);
        dv.setUint32(o + 12, pg.decodedByteSize, true);
        dv.setUint32(o + 16, pg.clusterStart, true);
        dv.setUint32(o + 20, pg.clusterCount, true);
        dv.setUint32(o + 24, pg.groupCount, true);
        dv.setUint32(o + 28, pg.lodLevel, true);
        out.set(pg.blob, pageOffsets[p]);
    }
    for (let g = 0; g < G; g++)
    {
        const grp = raw.groups[g];
        const o = groupDirOffset + g * GROUP_DIR_BYTES;

        dv.setUint32(o, grp.pageId, true);
        dv.setUint32(o + 4, groupParentOffsets[g], true);
        dv.setUint32(o + 8, grp.parents.length, true);
        dv.setUint32(o + 12, grp.lodLevel, true);
    }
    for (let d = 0; d < groupDeps.length; d++) dv.setUint32(groupDepsOffset + d * 4, groupDeps[d], true);

    return buffer;
}

export function patchU32(buffer: ArrayBuffer, byteOffset: number, value: number): void
{
    new DataView(buffer).setUint32(byteOffset, value >>> 0, true);
}

export function patchU64(buffer: ArrayBuffer, byteOffset: number, value: number): void
{
    new DataView(buffer).setBigUint64(byteOffset, BigInt(value), true);
}

export function patchF32(buffer: ArrayBuffer, byteOffset: number, value: number): void
{
    new DataView(buffer).setFloat32(byteOffset, value, true);
}

export function patchAscii(buffer: ArrayBuffer, byteOffset: number, text: string): void
{
    const bytes = new Uint8Array(buffer);

    for (let i = 0; i < text.length; i++) bytes[byteOffset + i] = text.charCodeAt(i);
}

export function truncatedBuffer(buffer: ArrayBuffer, byteLength: number): ArrayBuffer
{
    return buffer.slice(0, byteLength);
}

/** 取夹具文件字节范围（用于定位页数据/簇元数据偏移）。 */
export function readU32At(buffer: ArrayBuffer, byteOffset: number): number
{
    return new DataView(buffer).getUint32(byteOffset, true);
}
