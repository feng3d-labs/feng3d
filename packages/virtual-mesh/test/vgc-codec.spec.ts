import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
    crc32,
    parseVgc,
    type VgcParsed,
} from '../src/format/vgc-format';
import {
    decodeAllVgcPages,
    decodeVgcPage,
    decodeVgcRootPage,
    decodeVgcSliceRange,
    parseVgcCodebooks,
} from '../src/format/vgc-decode';
import { parseVgs1Codebooks, decodeVgs1PageRecord } from '../src/format/vgs1-decoder';
import { decodeAllVmz8Pages } from '../src/format/decode-pages';
import { parseVgm, type VgmParsed } from '../src/format/vgm-format';
import { buildGeometryBuffers } from '../src/GPU/page-pool';
import { loadVirtualMeshAsset } from '../src/logic/VirtualMeshRuntime';
import { encodeVgc1, verifyVgc1Structure } from '../../../tools/vgm-offline/vgc-codec.mjs';

const cubePath = fileURLToPath(new URL('./fixtures/cube.vgm', import.meta.url));
const citadel128Path = fileURLToPath(new URL('../../feng3d/examples/resources/virtual-mesh/citadel_128.vgm', import.meta.url));

function readBytes(path: string): Buffer
{
    return readFileSync(path);
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer
{
    const copy = new Uint8Array(bytes.byteLength);

    copy.set(bytes);

    return copy.buffer;
}

function encode(bytes: Buffer, pagesPerSlice = 4, verify = false, metadataCodec?: 'auto' | 'vmt3' | 'vmr3'): { buffer: Buffer; stats: any }
{
    return encodeVgc1(bytes, { pagesPerSlice, verify, ...(metadataCodec ? { metadataCodec } : {}) });
}

/** 改写头字段后同步刷新 header CRC（测试特定判据）。 */
function fixHeaderCrc(buf: Buffer): void
{
    buf.writeUInt32LE(crc32(buf, 0, 248), 248);
}

function writeHeaderField(buf: Buffer, off: number, width: 4 | 8, value: number): void
{
    if (width === 4) buf.writeUInt32LE(value >>> 0, off);
    else buf.writeBigUInt64LE(BigInt(value), off);
}

function expectHeaderSemanticsEqual(a: VgmParsed['header'], b: VgmParsed['header']): void
{
    expect(b.version).toBe(a.version);
    expect(b.flags).toBe(a.flags);
    expect(b.totalClusters).toBe(a.totalClusters);
    expect(b.totalPages).toBe(a.totalPages);
    expect(b.rootPageCount).toBe(a.rootPageCount);
    expect(b.maxLodLevel).toBe(a.maxLodLevel);
    expect(b.sourceTriangleCount).toBe(a.sourceTriangleCount);
    expect(b.sourceVertexCount).toBe(a.sourceVertexCount);
    expect(b.totalDagTriangles).toBe(a.totalDagTriangles);
    expect(b.maxPageBytes).toBe(a.maxPageBytes);
    expect(b.totalGroups).toBe(a.totalGroups);
    expect(b.totalGroupDeps).toBe(a.totalGroupDeps);
    expect(b.rootGroupId).toBe(a.rootGroupId);
    for (let k = 0; k < 3; k++)
    {
        expect(b.aabbMin[k]).toBeCloseTo(a.aabbMin[k], 6);
        expect(b.aabbMax[k]).toBeCloseTo(a.aabbMax[k], 6);
        expect(b.aabbExtent[k]).toBeCloseTo(a.aabbExtent[k], 6);
    }
}

function expectArraysEqual(a: ArrayLike<number>, b: ArrayLike<number>): void
{
    expect(a.length).toBe(b.length);
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) throw new Error(`array mismatch at ${i}: ${a[i]} != ${b[i]}`);
}

function readU64(buf: Buffer, off: number): number
{
    return Number(buf.readBigUInt64LE(off));
}

/** 取 slice 的独立字节（模拟 #1059 的 HTTP Range 分片）。 */
function sliceRangeBytes(buf: Buffer, vgc: VgcParsed, sliceIndex: number): Uint8Array
{
    const s = vgc.sliceEntries[sliceIndex];
    const copy = new Uint8Array(s.byteLength);

    copy.set(buf.subarray(s.byteOffset, s.byteOffset + s.byteLength));

    return copy;
}

describe('@feng3d/virtual-mesh VGC1 编解码（#1060 Phase A）', () =>
{
    const cubeBytes = readBytes(cubePath);
    const citadelBytes = readBytes(citadel128Path);
    const cubeVgmParsed = parseVgm(toArrayBuffer(cubeBytes));
    const cubeVgmDecoded = decodeAllVmz8Pages(cubeVgmParsed, toArrayBuffer(cubeBytes));
    const citadelVgmParsed = parseVgm(toArrayBuffer(citadelBytes));
    const citadelVgmDecoded = decodeAllVmz8Pages(citadelVgmParsed, toArrayBuffer(citadelBytes));
    let citadelEncoded: { buffer: Buffer; stats: any } | null = null;

    function getCitadelEncoded(): { buffer: Buffer; stats: any }
    {
        if (!citadelEncoded) citadelEncoded = encode(citadelBytes, 4, true);

        return citadelEncoded;
    }

    describe('cube.vgm（仅根页，RAW_PREFIX 元数据 codec，无损）', () =>
    {
        it('结构校验与逐页 bit-exact 往返', () =>
        {
            const { buffer, stats } = encode(cubeBytes, 4, true);

            expect(stats.output.metadataCodec).toBe('RAW_PREFIX');
            expect(stats.output.nonRootPages).toBe(0);
            expect(stats.output.rootPages).toBe(1);
            expect(stats.output.sliceCount).toBe(0);
            expect(stats.verify.bitExact).toBe(true);
            expect(verifyVgc1Structure(buffer).ok).toBe(true);

            const vgc = parseVgc(toArrayBuffer(buffer));

            expect(vgc.header.metadataCodec).toBe(2);
            expect(vgc.header.totalPages).toBe(cubeVgmParsed.header.totalPages);
            expectHeaderSemanticsEqual(cubeVgmParsed.header, vgc.parsed.header);
            // RAW prefix 元数据无损：簇表/组表/页语义逐字段完全一致
            const ca = cubeVgmParsed.clusters;
            const cb = vgc.parsed.clusters;

            for (const key of ['cullSphere', 'ownSphere', 'parentSphere', 'ownError', 'parentError', 'conePacked', 'pageId', 'childPageId', 'childGroupId', 'clusterDataOff', 'vertCount', 'triCount', 'lod', 'groupId'] as const)
            {
                expectArraysEqual(ca[key] as ArrayLike<number>, cb[key] as ArrayLike<number>);
            }
            expect(vgc.parsed.groups).toEqual(cubeVgmParsed.groups);
            expect(vgc.parsed.pages.length).toBe(cubeVgmParsed.pages.length);
            for (let p = 0; p < vgc.parsed.pages.length; p++)
            {
                const a = cubeVgmParsed.pages[p];
                const b = vgc.parsed.pages[p];

                expect(b.decodedByteSize).toBe(a.decodedByteSize);
                expect(b.clusterStart).toBe(a.clusterStart);
                expect(b.clusterCount).toBe(a.clusterCount);
                expect(b.lodLevel).toBe(a.lodLevel);
                expect(b.pageFlags).toBe(a.pageFlags);
                expect(b.hasUvs).toBe(a.hasUvs);
                expect(b.isPos15).toBe(a.isPos15);
            }
            const decoded = decodeAllVgcPages(vgc, toArrayBuffer(buffer));

            expect(decoded.payloads.length).toBe(cubeVgmDecoded.payloads.length);
            for (let p = 0; p < decoded.payloads.length; p++)
            {
                expect(Buffer.compare(Buffer.from(decoded.payloads[p]), Buffer.from(cubeVgmDecoded.payloads[p]))).toBe(0);
            }
            // 独立根页 / 单页 API
            const rootData = buffer.subarray(vgc.header.rootDataOffset, vgc.header.rootDataOffset + vgc.header.rootDataBytes);

            expect(Buffer.compare(Buffer.from(decodeVgcRootPage(vgc, rootData, 0)), Buffer.from(cubeVgmDecoded.payloads[0]))).toBe(0);
            expect(Buffer.compare(Buffer.from(decodeVgcPage(vgc, toArrayBuffer(buffer), 0)), Buffer.from(cubeVgmDecoded.payloads[0]))).toBe(0);
        });
    });

    describe('citadel_128.vgm（199 非根页 + 1 根页，VMT3 + VMR3 元数据 codec，4 页/slice）', () =>
    {
        it('容器结构/分项统计/确定性/离线全页 bit-exact 回环', () =>
        {
            const e1 = getCitadelEncoded();
            const e2 = encode(citadelBytes, 4, true);

            expect(e1.stats.output.metadataCodec).toBe('VMR3');
            expect(e1.stats.version).toBe('1.1');
            expect(e1.stats.output.minorVersion).toBe(1);
            expect(e1.stats.output.metadataStoredBytes).toBeLessThan(e1.stats.output.metadataVmt3Bytes);
            expect(e1.stats.output.nonRootPages).toBe(199);
            expect(e1.stats.output.sliceCount).toBe(50);
            expect(e1.stats.verify.bitExact).toBe(true);
            expect(e1.stats.verify.pagesVerified).toBe(199);
            expect(Buffer.compare(e1.buffer, e2.buffer)).toBe(0);
            expect(e1.stats.output.sha256).toBe(e2.stats.output.sha256);
            const b = e1.stats.breakdown;

            expect(b.header + b.codebooks + b.metadata + b.pageDir + b.sliceDir + b.physOrder + b.rootData + b.sliceHeaders + b.pageRecords + b.alignmentPadding).toBe(b.total);
            expect(b.total).toBe(e1.buffer.length);
            expect(verifyVgc1Structure(e1.buffer).ok).toBe(true);
            const vgc = parseVgc(toArrayBuffer(e1.buffer));

            expect(vgc.header.metadataCodec).toBe(3);
            expect(vgc.header.minorVersion).toBe(1);
            expect(vgc.header.totalPages).toBe(citadelVgmParsed.header.totalPages);
            expect(vgc.header.fileBytes).toBe(e1.buffer.length);
            expectHeaderSemanticsEqual(citadelVgmParsed.header, vgc.parsed.header);
        });

        it('Phase B 兼容：metadataCodec=vmt3 仍输出 Phase A v1.0 逐字节一致（sha256 1841d6c9…）', () =>
        {
            const legacy = encode(citadelBytes, 4, false, 'vmt3');

            expect(legacy.stats.version).toBe('1.0');
            expect(legacy.stats.output.metadataCodec).toBe('VMT3');
            expect(legacy.stats.output.minorVersion).toBe(0);
            expect(legacy.stats.output.sha256).toBe('1841d6c9d971c89f57e3f98e5248b9e8facc1f54279a57514a697317f8dd9a8b');
            expect(verifyVgc1Structure(legacy.buffer).ok).toBe(true);
            const vgc = parseVgc(toArrayBuffer(legacy.buffer));

            expect(vgc.header.metadataCodec).toBe(1);
            expect(vgc.header.minorVersion).toBe(0);
            // 旧解码器（v1.0）会拒绝 minor=1；新解码器同时接受 1.0/1.1
            expect(vgc.parsed.clusters.count).toBe(citadelVgmParsed.clusters.count);
        });

        it('VMR3 与 VMT3 解码结果 bit-exact 等价（元数据表/页/组/簇全部一致）', () =>
        {
            const vmr3 = parseVgc(toArrayBuffer(getCitadelEncoded().buffer));
            const vmt3 = parseVgc(toArrayBuffer(encode(citadelBytes, 4, false, 'vmt3').buffer));

            for (const key of ['cullSphere', 'ownSphere', 'parentSphere', 'ownError', 'parentError', 'conePacked', 'pageId', 'childPageId', 'childGroupId', 'clusterDataOff', 'vertCount', 'triCount', 'lod', 'groupId'] as const)
            {
                expectArraysEqual(vmr3.parsed.clusters[key] as ArrayLike<number>, vmt3.parsed.clusters[key] as ArrayLike<number>);
            }
            expect(vmr3.parsed.groups).toEqual(vmt3.parsed.groups);
            expect(vmr3.parsed.pages.length).toBe(vmt3.parsed.pages.length);
            for (let p = 0; p < vmt3.parsed.pages.length; p++)
            {
                const a = vmt3.parsed.pages[p];
                const b = vmr3.parsed.pages[p];

                expect(b.decodedByteSize).toBe(a.decodedByteSize);
                expect(b.clusterStart).toBe(a.clusterStart);
                expect(b.clusterCount).toBe(a.clusterCount);
                expect(b.lodLevel).toBe(a.lodLevel);
                expect(b.pageFlags).toBe(a.pageFlags);
                expect(b.hasUvs).toBe(a.hasUvs);
                expect(b.isPos15).toBe(a.isPos15);
            }
            expectHeaderSemanticsEqual(vmt3.parsed.header, vmr3.parsed.header);
        });

        it('VMR3 元数据损坏/截断/版本不一致/尾随字节均抛 VGC1/VMR3 错误', () =>
        {
            const base = getCitadelEncoded().buffer;
            const vgcBase = parseVgc(toArrayBuffer(base));
            const h = vgcBase.header;

            // 1) 存储段单字节翻转（不更新段 CRC）→ 段 CRC 拒绝
            {
                const b = Buffer.from(base);

                b[h.metadataOffset + 20] ^= 0x55;
                expect(() => parseVgc(toArrayBuffer(b))).toThrow(/CRC/);
            }
            // 2) 同时更新段 CRC 与头 CRC → VMR3 头/块解码拒绝（不崩溃）
            {
                const b = Buffer.from(base);
                const bad = Buffer.from(base.subarray(h.metadataOffset, h.metadataOffset + h.metadataStoredBytes));

                bad[10] ^= 0x01; // rawCrc32/rawBytes 区域附近（头 CRC 也会失败）
                b.set(bad, h.metadataOffset);
                b.writeUInt32LE(crc32(b, h.metadataOffset, h.metadataOffset + h.metadataStoredBytes), 132);
                fixHeaderCrc(b);
                expect(() => parseVgc(toArrayBuffer(b))).toThrow(/VGC1 VMR3/);
            }
            // 3) 仅翻转压缩载荷中段并重算 wrapper? 段 CRC 一致但 VMR3 块/CRC 拒绝
            {
                const b = Buffer.from(base);
                const mid = h.metadataOffset + Math.floor(h.metadataStoredBytes / 2);

                b[mid] ^= 0x10;
                b.writeUInt32LE(crc32(b, h.metadataOffset, h.metadataOffset + h.metadataStoredBytes), 132);
                fixHeaderCrc(b);
                expect(() => parseVgc(toArrayBuffer(b))).toThrow(/VGC1 VMR3/);
            }
            // 4) codec=3 但 minor=0 → 版本一致性拒绝
            {
                const b = Buffer.from(base);

                b.writeUInt16LE(0, 6);
                fixHeaderCrc(b);
                expect(() => parseVgc(toArrayBuffer(b))).toThrow(/minorVersion/);
            }
            // 5) minor=2 → 不支持版本拒绝
            {
                const b = Buffer.from(base);

                b.writeUInt16LE(2, 6);
                fixHeaderCrc(b);
                expect(() => parseVgc(toArrayBuffer(b))).toThrow(/次版本/);
            }
            // 6) 元数据段声称更长（越界）→ 拒绝
            {
                const b = Buffer.from(base);

                b.writeUInt32LE(h.metadataStoredBytes + 64, 80);
                fixHeaderCrc(b);
                expect(() => parseVgc(toArrayBuffer(b))).toThrow(/VGC1/);
            }
        });

        it('还原的表语义：页/组/簇精确字段一致，簇包围球与误差按量化容差等价', () =>
        {
            const { buffer } = getCitadelEncoded();
            const vgc = parseVgc(toArrayBuffer(buffer));
            const a = citadelVgmParsed;
            const b = vgc.parsed;
            const N = a.clusters.count;

            expect(b.clusters.count).toBe(N);
            expect(b.pages.length).toBe(a.pages.length);
            for (let p = 0; p < a.pages.length; p++)
            {
                const pa = a.pages[p];
                const pb = b.pages[p];

                expect(pb.decodedByteSize).toBe(pa.decodedByteSize);
                expect(pb.clusterStart).toBe(pa.clusterStart);
                expect(pb.clusterCount).toBe(pa.clusterCount);
                expect(pb.lodLevel).toBe(pa.lodLevel);
                expect(pb.pageFlags).toBe(pa.pageFlags);
                expect(pb.hasUvs).toBe(pa.hasUvs);
                expect(pb.isPos15).toBe(pa.isPos15);
            }
            expect(b.groups.length).toBe(a.groups.length);
            for (let g = 0; g < a.groups.length; g++)
            {
                expect(b.groups[g].pageId).toBe(a.groups[g].pageId);
                expect(b.groups[g].parentGroupOffset).toBe(a.groups[g].parentGroupOffset);
                expect(b.groups[g].parentGroupCount).toBe(a.groups[g].parentGroupCount);
                expect(b.groups[g].lodLevel).toBe(a.groups[g].lodLevel);
            }
            // 精确字段
            expectArraysEqual(a.clusters.vertCount, b.clusters.vertCount);
            expectArraysEqual(a.clusters.triCount, b.clusters.triCount);
            expectArraysEqual(a.clusters.pageId, b.clusters.pageId);
            expectArraysEqual(a.clusters.childPageId, b.clusters.childPageId);
            expectArraysEqual(a.clusters.childGroupId, b.clusters.childGroupId);
            expectArraysEqual(a.clusters.clusterDataOff, b.clusters.clusterDataOff);
            expectArraysEqual(a.clusters.conePacked, b.clusters.conePacked);
            expectArraysEqual(a.clusters.lod, b.clusters.lod);
            expectArraysEqual(a.clusters.groupId, b.clusters.groupId);

            // 量化字段容差：组包围球 16-bit 量化（≤ ext/65535）、uf16 半径/误差（≤0.2%）、
            // cullSphere 相对组球 8-bit 量化（≤ sc/127），且 cullSphere 半径保守（不缩小）
            const h = a.header;
            const maxExt = Math.max(h.aabbExtent[0], h.aabbExtent[1], h.aabbExtent[2]);
            let maxGroupCenterErr = 0;
            let maxGroupRadiusRelErr = 0;
            let maxErrorRelErr = 0;
            let maxCullCenterErr = 0;
            let maxCullCenterExcess = -Infinity;
            let maxCullRadiusShortfall = 0;
            let maxCullRadiusOvershoot = 0;

            for (let c = 0; c < N; c++)
            {
                const f = c * 4;
                const isRoot = a.clusters.groupId[c] === h.rootGroupId;
                const sc = isRoot ? maxExt * 0.87 : a.clusters.parentSphere[f + 3] * 1.002 + maxExt / 65535 + 1e-4;
                const cullCenterBound = sc * (0.5 / 127) + maxExt / 65535 + 1e-4;

                // cullSphere 相对组球 8-bit 量化（根组相对 AABB 中心）
                for (let k = 0; k < 3; k++)
                {
                    const e = Math.abs(a.clusters.cullSphere[f + k] - b.clusters.cullSphere[f + k]);

                    maxCullCenterErr = Math.max(maxCullCenterErr, e);
                    maxCullCenterExcess = Math.max(maxCullCenterExcess, e - cullCenterBound);
                }
                const shortfall = a.clusters.cullSphere[f + 3] - b.clusters.cullSphere[f + 3];
                const overshoot = b.clusters.cullSphere[f + 3] - a.clusters.cullSphere[f + 3];

                maxCullRadiusShortfall = Math.max(maxCullRadiusShortfall, shortfall);
                maxCullRadiusOvershoot = Math.max(maxCullRadiusOvershoot, overshoot / Math.max(1e-6, sc));

                // 叶子簇 ownSphere=own cullSphere、ownError=-1；根组 parentSphere=own cullSphere
                if (a.clusters.childGroupId[c] === 0xffffffff)
                {
                    expect(b.clusters.ownError[c]).toBe(-1);
                    for (let k = 0; k < 4; k++) expect(b.clusters.ownSphere[f + k]).toBeCloseTo(b.clusters.cullSphere[f + k], 5);
                }
                else
                {
                    // 组包围球：16-bit 中心量化 + uf16 半径/误差
                    for (let k = 0; k < 3; k++)
                    {
                        maxGroupCenterErr = Math.max(maxGroupCenterErr, Math.abs(a.clusters.ownSphere[f + k] - b.clusters.ownSphere[f + k]));
                    }
                    const ownR = Math.abs(a.clusters.ownSphere[f + 3] - b.clusters.ownSphere[f + 3]) / Math.max(1e-6, a.clusters.ownSphere[f + 3]);

                    maxGroupRadiusRelErr = Math.max(maxGroupRadiusRelErr, ownR);
                    maxErrorRelErr = Math.max(maxErrorRelErr, Math.abs(a.clusters.ownError[c] - b.clusters.ownError[c]) / Math.max(1e-6, a.clusters.ownError[c]));
                }
                if (isRoot)
                {
                    for (let k = 0; k < 4; k++) expect(b.clusters.parentSphere[f + k]).toBeCloseTo(b.clusters.cullSphere[f + k], 5);
                    expect(b.clusters.parentError[c]).toBeGreaterThan(1e29);
                }
                else
                {
                    for (let k = 0; k < 3; k++)
                    {
                        maxGroupCenterErr = Math.max(maxGroupCenterErr, Math.abs(a.clusters.parentSphere[f + k] - b.clusters.parentSphere[f + k]));
                    }
                    const parR = Math.abs(a.clusters.parentSphere[f + 3] - b.clusters.parentSphere[f + 3]) / Math.max(1e-6, a.clusters.parentSphere[f + 3]);

                    maxGroupRadiusRelErr = Math.max(maxGroupRadiusRelErr, parR);
                    maxErrorRelErr = Math.max(maxErrorRelErr, Math.abs(a.clusters.parentError[c] - b.clusters.parentError[c]) / Math.max(1e-6, a.clusters.parentError[c]));
                }
            }
            expect(maxGroupCenterErr).toBeLessThanOrEqual(maxExt / 65535 / 2 + 1e-3);
            expect(maxGroupRadiusRelErr).toBeLessThanOrEqual(0.002);
            expect(maxErrorRelErr).toBeLessThanOrEqual(0.002);
            expect(maxCullCenterErr).toBeLessThanOrEqual(maxExt * 0.05);
            expect(maxCullCenterExcess).toBeLessThanOrEqual(0);
            expect(maxCullRadiusShortfall).toBeLessThanOrEqual(1e-4); // 保守量化：半径不缩小
            // 半径保守量化：中心 8-bit 量化误差（≤ √3/254·sc）+ 半径向上取整（< 1/255·sc）+ 浮点余量
            expect(maxCullRadiusOvershoot).toBeLessThanOrEqual(Math.sqrt(3) * 0.5 / 127 + 1 / 255 + 0.002);
        });

        it('运行时解码：全部 200 页解压载荷与 .vgm VMZ8 解码逐字节一致；几何缓冲等价', () =>
        {
            const { buffer } = getCitadelEncoded();
            const vgc = parseVgc(toArrayBuffer(buffer));
            const decoded = decodeAllVgcPages(vgc, toArrayBuffer(buffer));

            expect(decoded.payloads.length).toBe(citadelVgmDecoded.payloads.length);
            expect(decoded.totalDecodedBytes).toBe(citadelVgmDecoded.totalDecodedBytes);
            for (let p = 0; p < decoded.payloads.length; p++)
            {
                expect(Buffer.compare(Buffer.from(decoded.payloads[p]), Buffer.from(citadelVgmDecoded.payloads[p]))).toBe(0);
            }
            const geoA = buildGeometryBuffers(citadelVgmParsed, citadelVgmDecoded.payloads);
            const geoB = buildGeometryBuffers(vgc.parsed, decoded.payloads);

            expect(geoB.stats.mismatchCount).toBe(0);
            expect(geoB.stats.totalVertices).toBe(geoA.stats.totalVertices);
            expect(geoB.stats.totalTriangles).toBe(geoA.stats.totalTriangles);
            expect(geoB.stats.totalIndexWords).toBe(geoA.stats.totalIndexWords);
            expect(geoB.stats.clusterCount).toBe(geoA.stats.clusterCount);
            expectArraysEqual(geoA.vertexPos, geoB.vertexPos);
            expectArraysEqual(geoA.vertexNormal, geoB.vertexNormal);
            expectArraysEqual(geoA.indices, geoB.indices);
            // 簇 GPU 结构体的几何字段（12..15）精确一致
            for (let c = 0; c < geoA.stats.clusterCount; c++)
            {
                for (let k = 12; k < 16; k++)
                {
                    expect(geoB.clusterU32[c * 20 + k]).toBe(geoA.clusterU32[c * 20 + k]);
                }
            }
        });

        it('运行时 loadVirtualMeshAsset：嗅探 VGC1 并与 .vgm 路径同一管线', async () =>
        {
            const { buffer } = getCitadelEncoded();
            const loaded = await loadVirtualMeshAsset('/virtual-mesh/citadel_128.vgc', undefined, async () => ({
                arrayBuffer: toArrayBuffer(buffer),
                fetchMs: 1.25,
            }));

            expect(loaded.stats.fetchMs).toBe(1.25);
            expect(loaded.stats.sourceTriangles).toBe(citadelVgmParsed.header.sourceTriangleCount);
            expect(loaded.stats.totalClusters).toBe(citadelVgmParsed.header.totalClusters);
            expect(loaded.stats.totalPages).toBe(citadelVgmParsed.header.totalPages);
            expect(loaded.stats.baselineTriangleCount).toBe(citadelVgmParsed.header.sourceTriangleCount);
            expect(loaded.geometry.stats.mismatchCount).toBe(0);
            expect(loaded.geometry.stats.totalTriangles).toBe(citadelVgmParsed.header.totalDagTriangles);
            expect(loaded.stats.assetSha256).toMatch(/^[0-9a-f]{64}$/);
        });

        it('分片边界：pagesPerSlice = 1/3/4/200 的 slice 计数与独立 Range 解码', () =>
        {
            const baseline = citadelVgmDecoded.payloads;

            for (const pagesPerSlice of [1, 3, 4, 200])
            {
                const { buffer } = encode(citadelBytes, pagesPerSlice, false);
                const vgc = parseVgc(toArrayBuffer(buffer));

                expect(vgc.header.pagesPerSlice).toBe(pagesPerSlice);
                expect(vgc.header.sliceCount).toBe(Math.ceil(199 / pagesPerSlice));
                expect(vgc.sliceEntries.length).toBe(Math.ceil(199 / pagesPerSlice));
                for (let s = 0; s < vgc.sliceEntries.length; s++)
                {
                    const expectPages = Math.min(pagesPerSlice, 199 - s * pagesPerSlice);

                    expect(vgc.sliceEntries[s].pageCount).toBe(expectPages);
                    expect(vgc.sliceEntries[s].firstPhysRank).toBe(s * pagesPerSlice);
                }
                const cbSet = parseVgcCodebooks(vgc);
                const assembled: Uint8Array[] = new Array(baseline.length);

                // 每个 slice 独立字节（模拟 Range 响应）解码并拼装
                for (let s = 0; s < vgc.sliceEntries.length; s++)
                {
                    const sliceBytes = sliceRangeBytes(buffer, vgc, s);
                    const decodedSlice = decodeVgcSliceRange(vgc, s, sliceBytes, cbSet);

                    for (const { pageId, payload } of decodedSlice)
                    {
                        expect(Buffer.compare(Buffer.from(payload), Buffer.from(baseline[pageId]))).toBe(0);
                        assembled[pageId] = payload;
                    }
                }
                // 根页独立解码
                const rootData = buffer.subarray(vgc.header.rootDataOffset, vgc.header.rootDataOffset + vgc.header.rootDataBytes);

                assembled[0] = decodeVgcRootPage(vgc, rootData, 0);
                for (let p = 0; p < baseline.length; p++)
                {
                    expect(assembled[p]).toBeTruthy();
                    expect(Buffer.compare(Buffer.from(assembled[p]), Buffer.from(baseline[p]))).toBe(0);
                }
                // 单页 API 抽查（根页 + 首/中/末非根页）
                for (const pid of [0, vgc.header.rootPageCount, 100, baseline.length - 1])
                {
                    const page = decodeVgcPage(vgc, toArrayBuffer(buffer), pid, cbSet);

                    expect(Buffer.compare(Buffer.from(page), Buffer.from(baseline[pid]))).toBe(0);
                }
            }
        });
    });

    describe('错误/截断/损坏/非法输入健壮性', () =>
    {
        it('非 VGC1 / 空 / 过短缓冲区抛出明确错误', () =>
        {
            expect(() => parseVgc(new ArrayBuffer(0))).toThrow(/VGC1/);
            expect(() => parseVgc(new ArrayBuffer(64))).toThrow(/VGC1/);
            const notVgc = toArrayBuffer(cubeBytes);

            expect(() => parseVgc(notVgc)).toThrow(/magic/);
        });

        it('magic/版本/header CRC/flags 非法', () =>
        {
            const base = getCitadelEncoded().buffer;

            {
                const b = Buffer.from(base);

                b.writeUInt32LE(0x12345678, 0);
                expect(() => parseVgc(toArrayBuffer(b))).toThrow(/magic/);
            }
            {
                const b = Buffer.from(base);

                b.writeUInt16LE(2, 4);
                fixHeaderCrc(b);
                expect(() => parseVgc(toArrayBuffer(b))).toThrow(/主版本/);
            }
            {
                const b = Buffer.from(base);

                b.writeUInt16LE(2, 6);
                fixHeaderCrc(b);
                expect(() => parseVgc(toArrayBuffer(b))).toThrow(/次版本/);
            }
            {
                const b = Buffer.from(base);

                b[200] ^= 0x01;
                expect(() => parseVgc(toArrayBuffer(b))).toThrow(/CRC/);
            }
            {
                const b = Buffer.from(base);

                b.writeUInt32LE(0x80000000, 8);
                fixHeaderCrc(b);
                expect(() => parseVgc(toArrayBuffer(b))).toThrow(/flags/);
            }
            {
                const b = Buffer.from(base);

                b.writeUInt32LE(2, 152);
                fixHeaderCrc(b);
                expect(() => parseVgc(toArrayBuffer(b))).toThrow(/页记录格式/);
            }
            {
                const b = Buffer.from(base);

                b.writeUInt32LE(9, 156);
                fixHeaderCrc(b);
                expect(() => parseVgc(toArrayBuffer(b))).toThrow(/元数据编码/);
            }
        });

        it('截断到任意长度均抛出受控错误（不越界/不返回坏数据）', () =>
        {
            const base = getCitadelEncoded().buffer;
            const lengths = [0, 1, 4, 100, 255, 256, 257, 512, 1024, 4096, 30000, 60000, 400000, base.length - 1];

            for (const len of lengths)
            {
                const cut = Buffer.from(base.subarray(0, len));

                expect(() => parseVgc(toArrayBuffer(cut)), `truncate at ${len}`).toThrow();
            }
        });

        it('段偏移/对齐/重叠非法（重算 header CRC 后仍被拒）', () =>
        {
            const base = getCitadelEncoded().buffer;
            const cases: Array<[string, () => void]> = [
                ['fileBytes 不一致', () => { const b = Buffer.from(base); writeHeaderField(b, 64, 8, base.length + 64); fixHeaderCrc(b); return b; }],
                ['headerBytes 非法', () => { const b = Buffer.from(base); writeHeaderField(b, 224, 4, 128); fixHeaderCrc(b); return b; }],
                ['alignment 非 64', () => { const b = Buffer.from(base); writeHeaderField(b, 228, 4, 32); fixHeaderCrc(b); return b; }],
                ['metadata 偏移未对齐', () => { const b = Buffer.from(base); writeHeaderField(b, 72, 8, readU64(base, 72) + 1); fixHeaderCrc(b); return b; }],
                ['pageDir 与 metadata 重叠', () => { const b = Buffer.from(base); writeHeaderField(b, 112, 8, readU64(base, 72)); fixHeaderCrc(b); return b; }],
                ['sliceCount 不一致', () => { const b = Buffer.from(base); writeHeaderField(b, 100, 4, 49); fixHeaderCrc(b); return b; }],
                ['physOrderBytes 不一致', () => { const b = Buffer.from(base); writeHeaderField(b, 216, 4, 4); fixHeaderCrc(b); return b; }],
                ['rootPageCount 非法', () => { const b = Buffer.from(base); writeHeaderField(b, 20, 4, 0); fixHeaderCrc(b); return b; }],
                ['pagesPerSlice 非法', () => { const b = Buffer.from(base); writeHeaderField(b, 60, 4, 0); fixHeaderCrc(b); return b; }],
            ];

            for (const [name, mutate] of cases)
            {
                const b = mutate();

                expect(() => parseVgc(toArrayBuffer(b)), name).toThrow(/VGC1/);
            }
        });

        it('元数据/目录/顺序表 CRC 损坏与内容篡改', () =>
        {
            const base = getCitadelEncoded().buffer;
            const vgcBase = parseVgc(toArrayBuffer(base));
            const header = vgcBase.header;

            // 各段任一字节翻转 → 段 CRC 报错
            for (const [name, off] of [
                ['metadata', header.metadataOffset + 10],
                ['codebook', header.codebookOffset + 5],
                ['pageDir', header.pageDirOffset + 10],
                ['sliceDir', header.sliceDirOffset + 10],
                ['physOrder', header.physOrderOffset + 4],
                ['rootData', header.rootDataOffset + 10],
            ] as Array<[string, number]>)
            {
                const b = Buffer.from(base);

                b[off] ^= 0x10;
                expect(() => parseVgc(toArrayBuffer(b)), name).toThrow(/CRC/);
            }

            // 元数据内容篡改并同步 CRC → VMT3 解析应报错（magic/长度/头不一致）
            {
                const b = Buffer.from(base);

                b[header.metadataOffset] ^= 0xff;
                b.writeUInt32LE(crc32(b, header.metadataOffset, header.metadataOffset + header.metadataStoredBytes), 132);
                fixHeaderCrc(b);
                expect(() => parseVgc(toArrayBuffer(b))).toThrow(/VGC1/);
            }
            // 页目录 CRC 字段篡改并同步页目录/头 CRC → decode 时页记录 CRC 不匹配
            {
                const b = Buffer.from(base);
                const o = header.pageDirOffset + 3 * 32;

                b.writeUInt32LE(0xdeadbeef, o + 28);
                b.writeUInt32LE(crc32(b, header.pageDirOffset, header.pageDirOffset + header.totalPages * 32), 144);
                fixHeaderCrc(b);
                const vgc = parseVgc(toArrayBuffer(b));

                expect(() => decodeAllVgcPages(vgc, toArrayBuffer(b))).toThrow(/CRC/);
            }
        });

        it('切片载荷损坏/截断：解析索引通过，解码时按 CRC 拒绝；独立 Range 解码同样拒绝', () =>
        {
            const base = getCitadelEncoded().buffer;
            const vgc = parseVgc(toArrayBuffer(base));
            const slice = vgc.sliceEntries[2];

            // 损坏 slice 载荷（不更新 CRC）
            {
                const b = Buffer.from(base);

                b[slice.byteOffset + 32 + 8] ^= 0x5a;
                const parsed2 = parseVgc(toArrayBuffer(b));

                expect(() => decodeAllVgcPages(parsed2, toArrayBuffer(b))).toThrow(/CRC/);
                const sliceBytes = sliceRangeBytes(b, parsed2, 2);

                expect(() => decodeVgcSliceRange(parsed2, 2, sliceBytes)).toThrow(/CRC/);
            }
            // slice 字节被截断
            {
                const sliceBytes = sliceRangeBytes(base, vgc, 2);

                expect(() => decodeVgcSliceRange(vgc, 2, sliceBytes.subarray(0, sliceBytes.length - 1))).toThrow(/VGC1/);
                expect(() => decodeVgcSliceRange(vgc, 2, new Uint8Array(0))).toThrow(/VGC1/);
            }
            // slice 头 magic 篡改并同步刷新载荷/整 slice CRC 与目录 CRC、头 CRC → 头 magic 校验拒绝
            {
                const b = Buffer.from(base);
                const sb = slice.byteOffset;

                b[sb] ^= 0xff;
                b.writeUInt32LE(crc32(b, sb + 32, sb + slice.byteLength), sb + 24);
                b.writeUInt32LE(crc32(b, sb, sb + slice.byteLength), vgc.header.sliceDirOffset + 2 * 32 + 20);
                b.writeUInt32LE(crc32(b, vgc.header.sliceDirOffset, vgc.header.sliceDirOffset + vgc.header.sliceCount * 32), 140);
                fixHeaderCrc(b);
                // parseVgc 会校验 slice 头 magic/字段与目录一致（CRC 已同步刷新仍被 magic 判据拒绝）
                expect(() => parseVgc(toArrayBuffer(b))).toThrow(/magic/);
            }
        });

        it('VGS1 记录损坏/截断与码本非法输入', () =>
        {
            const { buffer } = getCitadelEncoded();
            const vgc = parseVgc(toArrayBuffer(buffer));
            const cbSet = parseVgcCodebooks(vgc);
            const entry = vgc.pageEntries[vgc.physOrder[0]];
            const record = buffer.subarray(entry.byteOffset, entry.byteOffset + entry.compressedBytes);

            // 正常解码
            expect(decodeVgs1PageRecord(buffer, entry.byteOffset, entry.compressedBytes, cbSet).chunks.length).toBe(20);
            // 记录截断
            for (const cut of [1, 4, 8, Math.floor(record.length / 2), record.length - 1])
            {
                expect(() => decodeVgs1PageRecord(record.subarray(0, cut), 0, cut, cbSet)).toThrow(/VGS1/);
            }
            // cbIdx 越界
            {
                const bad = Buffer.from(record);

                bad[0] = 250;
                expect(() => decodeVgs1PageRecord(bad, 0, bad.length, cbSet)).toThrow(/码本索引/);
            }
            // rANS 载荷翻转（rANS 终态/长度校验）
            {
                const bad = Buffer.from(record);

                bad[Math.min(bad.length - 1, 40)] ^= 0x01;
                expect(() => decodeVgs1PageRecord(bad, 0, bad.length, cbSet)).toThrow(/VGS1/);
            }
            // rawBits 是原样透传流：记录解码器不校验其内容（由容器页/slice CRC 守护）
            {
                const bad = Buffer.from(record);
                const last = bad.length - 1;

                bad[last] ^= 0x01;
                const chunks = decodeVgs1PageRecord(bad, 0, bad.length, cbSet).chunks;

                expect(chunks[19].length).toBeGreaterThan(0);
                expect(chunks[19][chunks[19].length - 1]).toBe(record[last] ^ 0x01);
            }
            // 码本非法：截断 / 频次和错误 / 数量非法 / 多余字节
            const blob = vgc.codebookBlob;

            expect(() => parseVgs1Codebooks(blob.subarray(0, blob.length - 1), vgc.numCodebooks)).toThrow(/VGS1/);
            expect(() => parseVgs1Codebooks(blob, vgc.numCodebooks + 1)).toThrow(/VGS1/);
            expect(() => parseVgs1Codebooks(blob, -1)).toThrow(/VGS1/);
            {
                const bad = Buffer.concat([Buffer.from(blob), Buffer.from([0])]);

                expect(() => parseVgs1Codebooks(bad, vgc.numCodebooks)).toThrow(/多余字节/);
            }
            {
                const bad = Buffer.from(blob);

                bad[3] = 0; // 篡改首个符号频次为 0（非法）
                expect(() => parseVgs1Codebooks(bad, vgc.numCodebooks)).toThrow(/VGS1/);
            }
        });
    });
});
