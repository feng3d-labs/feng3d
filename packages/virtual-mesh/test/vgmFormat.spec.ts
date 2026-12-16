import { describe, expect, it } from 'vitest';
import {
    BUCKET_MAX_INDICES,
    BUCKET_TRI_LIMITS,
    BUCKET_VERTEX_BASE,
    BUCKET_VERTEX_STRIDE,
    MAX_CLUSTER_TRIS,
    MAX_CLUSTER_VERTS,
    VGM_MAGIC,
    VGM_VERSION,
    bucketForTriCount,
    computeBucketLayout,
    parseVgm,
    parseVgmHeader,
} from '../src/format/vgm-format';
import { computeCpuBucketLayout, buildIndirectDrawArgs } from '../src/logic/VirtualMeshCpuReference';
import { getVirtualMeshShaders } from '../src/shaders/tsl/index';
import {
    HEADER_BYTES,
    cloneBuffer,
    patchAscii,
    patchF32,
    patchU32,
    patchU64,
    readFixture,
    readRawVgm,
    truncatedBuffer,
    writeRawVgm,
    type RawVgm,
} from './helpers/vgmRaw';

describe('@feng3d/virtual-mesh .vgm v3 格式往返与健壮错误（#1065 Phase A）', () =>
{
    it('解析 cube.vgm / small_16.vgm：头、簇、页、组字段与原始布局逐项一致', () =>
    {
        for (const name of ['cube.vgm', 'small_16.vgm'])
        {
            const buffer = readFixture(name);
            const raw = readRawVgm(buffer);
            const parsed = parseVgm(buffer);
            const h = parsed.header;

            expect(h.magic).toBe(VGM_MAGIC);
            expect(h.version).toBe(VGM_VERSION);
            expect(h.flags).toBe(raw.header.flags);
            expect(h.totalClusters).toBe(raw.clusters.length);
            expect(h.totalPages).toBe(raw.pages.length);
            expect(h.totalGroups).toBe(raw.groups.length);
            expect(h.sourceTriangleCount).toBe(raw.header.sourceTriangleCount);
            expect(h.sourceVertexCount).toBe(raw.header.sourceVertexCount);
            expect(h.totalDagTriangles).toBe(raw.header.totalDagTriangles);
            expect(h.maxPageBytes).toBe(raw.header.maxPageBytes);
            expect(h.maxLodLevel).toBe(raw.header.maxLodLevel);
            expect(h.rootPageCount).toBe(raw.header.rootPageCount);
            expect(h.rootGroupId).toBe(raw.header.rootGroupId);
            expect(h.totalGroupDeps).toBe(raw.groupDeps.length);
            expect([h.aabbMin[0], h.aabbMin[1], h.aabbMin[2]]).toEqual(raw.header.aabbMin.slice(0, 3));
            expect([h.aabbMax[0], h.aabbMax[1], h.aabbMax[2]]).toEqual(raw.header.aabbMax.slice(0, 3));
            expect(h.aabbExtent[0]).toBeCloseTo(Math.max(Math.fround(raw.header.aabbMax[0] - raw.header.aabbMin[0]), 1e-5), 5);
            expect(h.clusterMetaOffset).toBe(raw.header.clusterMetaOffset);
            expect(h.pageTableOffset).toBe(raw.header.pageTableOffset);
            expect(h.groupDirOffset).toBe(raw.header.groupDirOffset);
            expect(h.groupDepsOffset).toBe(raw.header.groupDepsOffset);
            expect(h.pageDataOffset).toBe(raw.header.pageDataOffset);

            const ct = parsed.clusters;

            expect(ct.count).toBe(raw.clusters.length);
            expect(parsed.pages.length).toBe(raw.pages.length);
            expect(parsed.groups.length).toBe(raw.groups.length);
            for (let c = 0; c < raw.clusters.length; c++)
            {
                const rc = raw.clusters[c];

                expect(Array.from(ct.cullSphere.subarray(c * 4, c * 4 + 4))).toEqual(rc.cullSphere);
                expect(Array.from(ct.ownSphere.subarray(c * 4, c * 4 + 4))).toEqual(rc.ownSphere);
                expect(Array.from(ct.parentSphere.subarray(c * 4, c * 4 + 4))).toEqual(rc.parentSphere);
                expect(ct.ownError[c]).toBe(rc.ownError);
                expect(ct.parentError[c]).toBe(rc.parentError);
                expect(ct.conePacked[c]).toBe(rc.conePacked);
                expect(ct.pageId[c]).toBe(rc.pageId);
                expect(ct.childPageId[c]).toBe(rc.childPageId);
                expect(ct.childGroupId[c]).toBe(rc.childGroupId);
                expect(ct.clusterDataOff[c]).toBe(rc.clusterDataOff);
                expect(ct.vertCount[c]).toBe(rc.vertCount);
                expect(ct.triCount[c]).toBe(rc.triCount);
                expect(ct.lod[c]).toBe(rc.lod);
                expect(ct.groupId[c]).toBe(rc.groupId);
            }
            for (let p = 0; p < raw.pages.length; p++)
            {
                const rp = raw.pages[p];
                const pg = parsed.pages[p];
                const blobView = new DataView(rp.blob.buffer, rp.blob.byteOffset, rp.blob.byteLength);
                const flags = blobView.getUint32(12, true);

                expect(pg.pageId).toBe(p);
                expect(pg.byteOffset).toBe(rp.byteOffset);
                expect(pg.byteSize).toBe(rp.blob.byteLength);
                expect(pg.decodedByteSize).toBe(rp.decodedByteSize);
                expect(pg.clusterStart).toBe(rp.clusterStart);
                expect(pg.clusterCount).toBe(rp.clusterCount);
                expect(pg.lodLevel).toBe(rp.lodLevel);
                expect(pg.pageFlags).toBe(flags);
                expect(pg.hasUvs).toBe((flags & 1) !== 0);
                expect(pg.isPos15).toBe((flags & 2) !== 0);
                expect(new Uint8Array(buffer, rp.byteOffset, rp.blob.byteLength)).toEqual(rp.blob);
            }
            for (let g = 0; g < raw.groups.length; g++)
            {
                expect(parsed.groups[g]).toEqual({
                    groupId: g,
                    pageId: raw.groups[g].pageId,
                    parentGroupOffset: raw.groups[g].parentOffset,
                    parentGroupCount: raw.groups[g].parentCount,
                    lodLevel: raw.groups[g].lodLevel,
                });
            }
        }
    });

    it('序列化往返：writeRawVgm(readRawVgm(fixture)) 与原始文件逐字节一致', () =>
    {
        for (const name of ['cube.vgm', 'small_16.vgm', 'nonwatertight_plane.vgm', 'two_components.vgm'])
        {
            const original = readFixture(name);
            const raw = readRawVgm(original);
            const reserialized = writeRawVgm(raw);

            expect(reserialized.byteLength).toBe(original.byteLength);
            expect(new Uint8Array(reserialized)).toEqual(new Uint8Array(original));
            // 二次往返：解析结果逐字段一致
            const before = parseVgm(original);
            const after = parseVgm(reserialized);

            expect(after.header).toEqual(before.header);
            expect(Array.from(after.clusters.cullSphere)).toEqual(Array.from(before.clusters.cullSphere));
            expect(Array.from(after.clusters.ownError)).toEqual(Array.from(before.clusters.ownError));
            expect(Array.from(after.clusters.groupId)).toEqual(Array.from(before.clusters.groupId));
            expect(after.pages).toEqual(before.pages);
            expect(after.groups).toEqual(before.groups);
        }
    });

    it('簇字段位打包边界：24 位 groupId、16 位 page/childPage、lod、tri/vert 计数往返', () =>
    {
        const raw = readRawVgm(readFixture('small_16.vgm'));
        const G = raw.groups.length;
        const P = raw.pages.length;
        const rootCluster = findClusterIndexOfRaw(raw, (c) => c.lod === raw.header.maxLodLevel);

        // 写端 24 位 groupId + 8 位 lod 打包（0x00abcdef 不满足 groupId < totalGroups，仅验证字节布局）
        raw.clusters[rootCluster].groupId = 0x00abcdef;
        raw.clusters[rootCluster].lod = 0xab;
        const packedBuf = writeRawVgm(raw);
        const packedWord = new DataView(packedBuf).getUint32(raw.header.clusterMetaOffset + rootCluster * 80 + 76, true);

        expect(packedWord).toBe(((0x00abcdef << 8) | 0xab) >>> 0);

        // 合法范围内的边界值经 parseVgm 往返
        raw.clusters[rootCluster].groupId = G - 1;
        raw.clusters[rootCluster].pageId = P - 1;
        raw.clusters[rootCluster].childPageId = 0xffff;
        raw.clusters[rootCluster].childGroupId = 0xffffffff;
        raw.clusters[rootCluster].clusterDataOff = 0x12345678;
        raw.clusters[rootCluster].vertCount = 255;
        raw.clusters[rootCluster].triCount = 128;
        raw.clusters[rootCluster].lod = raw.header.maxLodLevel;
        const buffer = writeRawVgm(raw);
        const parsed = parseVgm(buffer);

        expect(parsed.clusters.groupId[rootCluster]).toBe(G - 1);
        expect(parsed.clusters.pageId[rootCluster]).toBe(P - 1);
        expect(parsed.clusters.childPageId[rootCluster]).toBe(0xffff);
        expect(parsed.clusters.childGroupId[rootCluster]).toBe(0xffffffff);
        expect(parsed.clusters.clusterDataOff[rootCluster]).toBe(0x12345678);
        expect(parsed.clusters.vertCount[rootCluster]).toBe(255);
        expect(parsed.clusters.triCount[rootCluster]).toBe(128);
        expect(parsed.clusters.lod[rootCluster]).toBe(raw.header.maxLodLevel);
    });

    it('parseVgmHeader 错误：过短 / 非法 magic / 不支持版本 / 非法 AABB', () =>
    {
        const cube = readFixture('cube.vgm');

        expect(() => parseVgmHeader(new ArrayBuffer(0))).toThrow(/文件过短/);
        expect(() => parseVgmHeader(truncatedBuffer(cube, 127))).toThrow(/文件过短/);

        const badMagic = cloneBuffer(cube);

        patchAscii(badMagic, 0, 'XXXX');
        expect(() => parseVgmHeader(badMagic)).toThrow(/magic 不匹配/);

        for (const version of [2, 4, 0])
        {
            const b = cloneBuffer(cube);

            patchU32(b, 4, version);
            expect(() => parseVgmHeader(b)).toThrow(/不支持的 \.vgm 版本/);
        }

        const nanAabb = cloneBuffer(cube);

        patchF32(nanAabb, 48, Number.NaN);
        expect(() => parseVgmHeader(nanAabb)).toThrow(/AABB/);

        const infAabb = cloneBuffer(cube);

        patchF32(infAabb, 68, Number.POSITIVE_INFINITY);
        expect(() => parseVgmHeader(infAabb)).toThrow(/AABB/);

        const invertedAabb = cloneBuffer(cube);

        patchF32(invertedAabb, 48, 10);
        expect(() => parseVgmHeader(invertedAabb)).toThrow(/AABB/);

        // 零厚度 AABB：extent 钳制到 1e-5（量化公式不除零）
        const flatAabb = cloneBuffer(cube);

        for (let k = 0; k < 3; k++) patchF32(flatAabb, 64 + k * 4, new DataView(flatAabb).getFloat32(48 + k * 4, true));
        expect(parseVgmHeader(flatAabb).aabbExtent).toEqual([1e-5, 1e-5, 1e-5]);
    });

    it('parseVgm 表越界 / 截断：簇表、页目录、组目录、组依赖、页数据均抛可预期 Error', () =>
    {
        const cube = readFixture('cube.vgm');
        const small = readFixture('small_16.vgm');

        expect(() => parseVgm(truncatedBuffer(cube, HEADER_BYTES))).toThrow(/簇元数据表越界/);
        expect(() => parseVgm(truncatedBuffer(cube, HEADER_BYTES + 40))).toThrow(/簇元数据表越界/);

        const hugeClusters = cloneBuffer(cube);

        patchU32(hugeClusters, 12, 0xffffffff);
        expect(() => parseVgm(hugeClusters)).toThrow(/簇元数据表越界/);

        const badPageTableOff = cloneBuffer(cube);

        patchU64(badPageTableOff, 88, 1e12);
        expect(() => parseVgm(badPageTableOff)).toThrow(/页目录表越界/);

        const hugePages = cloneBuffer(cube);

        patchU32(hugePages, 16, 0xffffffff);
        expect(() => parseVgm(hugePages)).toThrow(/页目录表越界/);

        const badGroupDirOff = cloneBuffer(small);

        patchU64(badGroupDirOff, 96, 1e12);
        expect(() => parseVgm(badGroupDirOff)).toThrow(/组目录表越界/);

        const badGroupDepsOff = cloneBuffer(small);

        patchU64(badGroupDepsOff, 104, 1e12);
        expect(() => parseVgm(badGroupDepsOff)).toThrow(/组依赖表越界/);

        const badPageDataOff = cloneBuffer(small);

        patchU64(badPageDataOff, 112, 1e12);
        expect(() => parseVgm(badPageDataOff)).toThrow(/页.*数据越界|页数据/);

        const badPageByteOffset = cloneBuffer(small);

        patchU64(badPageByteOffset, readRawVgm(small).header.pageTableOffset, 1e12);
        expect(() => parseVgm(badPageByteOffset)).toThrow(/页 0 数据越界/);

        const badPageByteSize = cloneBuffer(small);

        patchU32(badPageByteSize, readRawVgm(small).header.pageTableOffset + 8, 0xffffffff);
        expect(() => parseVgm(badPageByteSize)).toThrow(/页 0 数据越界/);

        expect(() => parseVgm(truncatedBuffer(small, small.byteLength - 16))).toThrow(/页 .*数据越界/);
    });

    it('parseVgm 页结构错误：VMZ8 magic / 头过短 / decodedByteSize / clusterCount / flags / 越界 / 空页', () =>
    {
        const raw = readRawVgm(readFixture('small_16.vgm'));
        const small = readFixture('small_16.vgm');
        const page0 = raw.pages[0];
        const page0Dir = raw.header.pageTableOffset;

        const badMagic = cloneBuffer(small);

        patchAscii(badMagic, page0.byteOffset, 'XXXX');
        expect(() => parseVgm(badMagic)).toThrow(/VMZ8 magic 不匹配/);

        const shortBlob = cloneBuffer(small);

        patchU32(shortBlob, page0Dir + 8, 10);
        expect(() => parseVgm(shortBlob)).toThrow(/VMZ8 头过短/);

        const decodedMismatch = cloneBuffer(small);

        patchU32(decodedMismatch, page0.byteOffset + 4, page0.decodedByteSize + 4);
        expect(() => parseVgm(decodedMismatch)).toThrow(/decodedByteSize 与页目录不一致/);

        const clusterMismatch = cloneBuffer(small);

        patchU32(clusterMismatch, page0.byteOffset + 8, page0.clusterCount + 1);
        expect(() => parseVgm(clusterMismatch)).toThrow(/clusterCount 与页目录不一致/);

        const badFlags = cloneBuffer(small);

        patchU32(badFlags, page0.byteOffset + 12, 0);
        expect(() => parseVgm(badFlags)).toThrow(/flags 不匹配/);

        const badRange = cloneBuffer(small);

        patchU32(badRange, page0Dir + 16, raw.header.totalClusters);
        expect(() => parseVgm(badRange)).toThrow(/簇范围越界/);

        const emptyPage = cloneBuffer(small);

        patchU32(emptyPage, page0Dir + 20, 0);
        expect(() => parseVgm(emptyPage)).toThrow(/页 0 不含簇/);

        const tooLargeDecoded = cloneBuffer(small);

        patchU32(tooLargeDecoded, page0Dir + 12, raw.header.maxPageBytes + 4);
        patchU32(tooLargeDecoded, page0.byteOffset + 4, raw.header.maxPageBytes + 4);
        expect(() => parseVgm(tooLargeDecoded)).toThrow(/超出 maxPageBytes/);
    });

    it('parseVgm 簇字段越界 / 非法值：pageId/childPageId/groupId/childGroupId/lod/计数/NaN', () =>
    {
        const raw = readRawVgm(readFixture('cube.vgm'));
        const cm = raw.header.clusterMetaOffset;
        const cube = readFixture('cube.vgm');

        const patchAndExpect = (offset: number, value: number, pattern: RegExp, u64 = false) =>
        {
            const b = cloneBuffer(cube);

            if (u64) patchU64(b, offset, value);
            else patchU32(b, offset, value);
            expect(() => parseVgm(b), `offset ${offset}`).toThrow(pattern);
        };

        // pageId 低 16 位（offset +60）
        patchAndExpect(cm + 60, 0x00000005, /pageId 越界/);
        // childPageId 高 16 位（同时保留 pageId=0）
        patchAndExpect(cm + 60, (5 << 16) | 0, /childPageId 越界/);
        // groupId 高 24 位（同时保留 lod）
        patchAndExpect(cm + 76, (5 << 8) | 0, /groupId 越界/);
        // childGroupId 全 32 位
        patchAndExpect(cm + 64, 5, /childGroupId 越界/);
        // triCount 高 16 位 = 200
        patchAndExpect(cm + 72, (200 << 16) | raw.clusters[0].vertCount, /triCount/);
        // triCount = 0
        patchAndExpect(cm + 72, raw.clusters[0].vertCount, /triCount=0/);
        // vertCount 低 16 位 = 300
        patchAndExpect(cm + 72, (raw.clusters[0].triCount << 16) | 300, /vertCount/);
        // lod = 5 > maxLodLevel 0
        patchAndExpect(cm + 76, (raw.clusters[0].groupId << 8) | 5, /lod/);

        const nanOwnError = cloneBuffer(cube);

        patchF32(nanOwnError, cm + 48, Number.NaN);
        expect(() => parseVgm(nanOwnError)).toThrow(/含 NaN\/Inf/);

        const infSphere = cloneBuffer(cube);

        patchF32(infSphere, cm + 32, Number.POSITIVE_INFINITY);
        expect(() => parseVgm(infSphere)).toThrow(/含 NaN\/Inf/);
    });

    it('parseVgm 组目录 / 父组依赖越界错误', () =>
    {
        const small = readFixture('small_16.vgm');
        const raw = readRawVgm(small);
        const gd = raw.header.groupDirOffset;

        const badParentRange = cloneBuffer(small);

        patchU32(badParentRange, gd + 8, 100);
        expect(() => parseVgm(badParentRange)).toThrow(/父组依赖越界/);

        const badParentId = cloneBuffer(small);
        const groupWithParents = raw.groups.findIndex((g) => g.parentCount > 0);

        patchU32(badParentId, raw.header.groupDepsOffset + raw.groups[groupWithParents].parentOffset * 4, raw.groups.length);
        expect(() => parseVgm(badParentId)).toThrow(/父组 id 越界/);

        const badLod = cloneBuffer(small);

        patchU32(badLod, gd + 12, raw.header.maxLodLevel + 3);
        expect(() => parseVgm(badLod)).toThrow(/组 0 lodLevel/);
    });

    it('空资产（header-only / 构建器空 OBJ 夹具 / totalClusters=0）抛可预期错误而非崩溃', () =>
    {
        const cubeRaw = readRawVgm(readFixture('cube.vgm'));
        const headerOnly = writeRawVgm({ header: cubeRaw.header, clusters: [], pages: [], groups: [], groupDeps: [] });

        expect(() => parseVgm(headerOnly)).toThrow(/不含任何簇|空资产/);

        // 构建器对空 OBJ 产出的 empty.vgm（0 簇 / 1 页 / 1 组）同样按无效资产拒绝
        expect(() => parseVgm(readFixture('empty.vgm'))).toThrow(/不含任何簇|空资产/);

        const zeroClusters = cloneBuffer(readFixture('cube.vgm'));

        patchU32(zeroClusters, 12, 0);
        expect(() => parseVgm(zeroClusters)).toThrow(/不含任何簇|空资产/);

        const zeroPages = cloneBuffer(readFixture('cube.vgm'));

        patchU32(zeroPages, 16, 0);
        patchU32(zeroPages, 20, 0);
        expect(() => parseVgm(zeroPages)).toThrow(/不含任何页|空资产/);

        const zeroGroups = cloneBuffer(readFixture('cube.vgm'));

        patchU32(zeroGroups, 44, 0);
        expect(() => parseVgm(zeroGroups)).toThrow(/不含任何组|空资产/);

        // 解析失败均为 Error 实例（DataView RangeError 也应被前置校验替换为带上下文的 Error）
        try
        {
            parseVgm(readFixture('empty.vgm'));
            expect.unreachable('should throw');
        }
        catch (err)
        {
            expect(err).toBeInstanceOf(Error);
            expect(String((err as Error).message)).not.toMatch(/RangeError|offset is outside/i);
        }
    });

    it('桶映射 / 4 桶布局常量与边界：≤48 / ≤84 / ≤112 / ≤128，bases 连续且 caps 求和', () =>
    {
        expect(BUCKET_TRI_LIMITS).toEqual([48, 84, 112, 128]);
        expect(BUCKET_VERTEX_BASE).toEqual([0, 512, 1024, 1536]);
        expect(BUCKET_MAX_INDICES).toEqual([144, 252, 336, 384]);
        expect(BUCKET_VERTEX_STRIDE).toBe(512);
        expect(MAX_CLUSTER_TRIS).toBe(128);
        expect(MAX_CLUSTER_VERTS).toBe(256);
        for (let b = 0; b < 4; b++)
        {
            expect(BUCKET_VERTEX_BASE[b]).toBe(b * BUCKET_VERTEX_STRIDE);
            expect(BUCKET_MAX_INDICES[b]).toBe(BUCKET_TRI_LIMITS[b] * 3);
        }

        const counts = [-1, 0, 1, 48, 49, 84, 85, 112, 113, 127, 128, 129, 255, 65535];
        const expected = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 3, 3, 3, 3];

        expect(counts.map(bucketForTriCount)).toEqual(expected);

        const empty = computeBucketLayout(new Uint16Array([]));

        expect(empty).toEqual({ bases: [0, 0, 0, 0], caps: [0, 0, 0, 0], total: 0 });

        const single = [12, 60, 100, 128];

        for (let b = 0; b < 4; b++)
        {
            const layout = computeBucketLayout(new Uint16Array([single[b]]));

            expect(layout.caps).toEqual([b === 0 ? 1 : 0, b === 1 ? 1 : 0, b === 2 ? 1 : 0, b === 3 ? 1 : 0]);
            expect(layout.bases).toEqual([
                0,
                b === 0 ? 1 : 0,
                b <= 1 ? 1 : 0,
                b <= 2 ? 1 : 0,
            ]);
            expect(layout.total).toBe(1);
        }

        const mixedTri = new Uint16Array([12, 60, 100, 128, 0, 49, 84, 85, 112, 113]);
        const layout = computeBucketLayout(mixedTri);
        const cpuLayout = computeCpuBucketLayout(mixedTri);

        expect(layout.bases).toEqual(cpuLayout.bases);
        expect(layout.caps).toEqual(cpuLayout.caps);
        expect(layout.caps).toEqual([2, 3, 3, 2]);
        expect(layout.bases).toEqual([0, 2, 5, 8]);
        expect(layout.total).toBe(mixedTri.length);
        for (let b = 1; b < 4; b++) expect(layout.bases[b]).toBe(layout.bases[b - 1] + layout.caps[b - 1]);
        expect(layout.bases[3] + layout.caps[3]).toBe(layout.total);
    });

    it('buildIndirectDrawArgs：4 桶 [indexCount, instanceCount, firstIndex=0, baseVertex=0/512/1024/1536, firstInstance=0]', () =>
    {
        const counts = [3, 0, 7, 2] as const;
        const args = buildIndirectDrawArgs(counts);

        expect(args.length).toBe(20);
        for (let b = 0; b < 4; b++)
        {
            const base = b * 5;

            expect(args[base]).toBe(BUCKET_MAX_INDICES[b]);
            expect(args[base + 1]).toBe(counts[b]);
            expect(args[base + 2]).toBe(0);
            expect(args[base + 3]).toBe(BUCKET_VERTEX_BASE[b]);
            expect(args[base + 4]).toBe(0);
        }
        expect(args[0]).toBe(144);
        expect(args[5]).toBe(252);
        expect(args[10]).toBe(336);
        expect(args[15]).toBe(384);
        expect(args[8]).toBe(512);
        expect(args[13]).toBe(1024);
        expect(args[18]).toBe(1536);
        // 20 个参数中 firstIndex(2) + firstInstance(4) 共 8 个为 0
        let zeroCount = 0;

        for (let i = 0; i < args.length; i++) if (args[i] === 0) zeroCount++;
        expect(zeroCount).toBeGreaterThanOrEqual(8);

        // 与 finalize compute 着色器常量一致（TSL 生成文本；同时验证 WGSL 缓存复用）
        const shaders = getVirtualMeshShaders();
        const finalize = shaders.finalize;

        expect(getVirtualMeshShaders().finalize).toBe(finalize);
        expect(getVirtualMeshShaders()).toBe(shaders);

        for (let b = 0; b < 4; b++)
        {
            expect(finalize).toContain(`indirect[${b * 5}] = ${BUCKET_MAX_INDICES[b]}u;`);
            expect(finalize).toContain(`indirect[${b * 5 + 2}] = 0u;`);
            expect(finalize).toContain(`indirect[${b * 5 + 3}] = ${BUCKET_VERTEX_BASE[b]}u;`);
            expect(finalize).toContain(`indirect[${b * 5 + 4}] = 0u;`);
        }
        // 负值 / 超界计数按 u32 位模式保留（不崩溃；实例数为 0 时不绘制）
        const wrapped = buildIndirectDrawArgs([-1, 0x100000001, 0, 0]);

        expect(wrapped[1]).toBe(0xffffffff);
        expect(wrapped[6]).toBe(1);
    });
});

function findClusterIndexOfRaw(raw: RawVgm, predicate: (c: RawVgm['clusters'][number]) => boolean): number
{
    for (let c = 0; c < raw.clusters.length; c++) if (predicate(raw.clusters[c])) return c;

    return -1;
}
