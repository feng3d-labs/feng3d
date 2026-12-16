import { describe, expect, it } from 'vitest';
import { decodeAllVmz8Pages } from '../src/format/decode-pages';
import { parseVgm, parseVgmHeader, type VgmParsed } from '../src/format/vgm-format';
import { buildGeometryBuffers } from '../src/GPU/page-pool';
import { buildStaticBaseline, createBaselineGeometry, registerVirtualMeshBaselineGeometry, virtualMeshBaselineGeometryLogic } from '../src/logic/StaticBaseline';
import { cullReference } from '../src/logic/VirtualMeshCpuReference';
import { makeCameraParams } from './helpers/cpuFixtures';
import { readFixture, readFixtureBytes, readRawVgm, patchU32, patchAscii, cloneBuffer, VMZ8_HEADER_BYTES } from './helpers/vgmRaw';

describe('@feng3d/virtual-mesh 解码/页池/基线健壮性与边界（#1065 Phase A）', () =>
{
    it('decodeAllVmz8Pages：small_16 多页解码字节数与页目录一致、重复解码确定', () =>
    {
        const buffer = readFixture('small_16.vgm');
        const parsed = parseVgm(buffer);
        const d1 = decodeAllVmz8Pages(parsed, buffer);
        const d2 = decodeAllVmz8Pages(parsed, buffer);

        expect(d1.payloads.length).toBe(parsed.pages.length);
        let total = 0;

        for (let p = 0; p < parsed.pages.length; p++)
        {
            expect(d1.payloads[p].byteLength).toBe(parsed.pages[p].decodedByteSize);
            expect(Array.from(d1.payloads[p])).toEqual(Array.from(d2.payloads[p]));
            total += d1.payloads[p].byteLength;
        }
        expect(d1.totalDecodedBytes).toBe(total);
        expect(d1.totalDecodedBytes).toBe(parsed.pages.reduce((s, pg) => s + pg.decodedByteSize, 0));
    });

    it('decodeAllVmz8Pages：页数据越界 / 头截断 / 非 VMZ8 magic 抛可预期 Error', () =>
    {
        const buffer = readFixture('small_16.vgm');
        const parsed = parseVgm(buffer);
        const page0 = parsed.pages[0];

        // 页数据越界（偏移 / 长度）在建立视图前校验
        const offsetParsed: VgmParsed = { ...parsed, pages: [{ ...page0, byteOffset: 1e12 }, ...parsed.pages.slice(1)] };

        expect(() => decodeAllVmz8Pages(offsetParsed, buffer)).toThrow(/页 0 数据越界/);

        const sizeParsed: VgmParsed = { ...parsed, pages: [{ ...page0, byteSize: 0xffffffff }, ...parsed.pages.slice(1)] };

        expect(() => decodeAllVmz8Pages(sizeParsed, buffer)).toThrow(/页 0 数据越界/);

        // VMZ8 头截断
        const shortParsed: VgmParsed = { ...parsed, pages: [{ ...page0, byteSize: 16 }, ...parsed.pages.slice(1)] };

        expect(() => decodeAllVmz8Pages(shortParsed, buffer)).toThrow(/VMZ8 头被截断/);

        // 解析后篡改页数据 magic（parseVgm 已通过，decode 侧仍需兜住）
        const badMagic = cloneBuffer(buffer);

        patchAscii(badMagic, page0.byteOffset, 'XXXX');
        expect(() => decodeAllVmz8Pages(parsed, badMagic)).toThrow(/VMZ8 magic 不匹配/);
    });

    it('decodeAllVmz8Pages：VMZ8 头 decodedByteSize / clusterCount / flags / 流长度 / 安全上限 / 对齐校验', () =>
    {
        const buffer = readFixture('small_16.vgm');
        const parsed = parseVgm(buffer);
        const page0 = parsed.pages[0];
        const patchHeader = (offset: number, value: number) =>
        {
            const b = cloneBuffer(buffer);

            patchU32(b, page0.byteOffset + offset, value);

            return b;
        };

        // 头 decodedByteSize 与页目录不一致
        expect(() => decodeAllVmz8Pages(parsed, patchHeader(4, page0.decodedByteSize + 4))).toThrow(/decodedByteSize.*不一致/);

        // 头 clusterCount 与页目录不一致
        expect(() => decodeAllVmz8Pages(parsed, patchHeader(8, page0.clusterCount + 1))).toThrow(/clusterCount.*不一致/);

        // VMZ8 标志位缺失（bit4）
        const raw = readRawVgm(buffer);
        const originalFlags = new DataView(raw.pages[0].blob.buffer, raw.pages[0].blob.byteOffset, raw.pages[0].blob.byteLength).getUint32(12, true);

        expect(() => decodeAllVmz8Pages(parsed, patchHeader(12, originalFlags & ~16))).toThrow(/flags/);

        // 第 19 条流长度被篡改为极大值 → 总长不匹配
        expect(() => decodeAllVmz8Pages(parsed, patchHeader(16 + 18 * 4, 0xffffffff))).toThrow(/blob 长度不一致/);

        // 页目录 decodedByteSize 非 4 字节对齐：头字段同步改为 93，触发对齐校验
        const unalignedParsed: VgmParsed = { ...parsed, pages: [{ ...page0, decodedByteSize: 93 }, ...parsed.pages.slice(1)] };

        expect(() => decodeAllVmz8Pages(unalignedParsed, patchHeader(4, 93))).toThrow(/4 字节对齐/);

        // 超出 maxPageBytes / 安全上限：页目录与头同步改为 2 MiB（> 16 KiB 页大小，且超过安全上限前先触发 maxPageBytes）
        const big = 2 * 1024 * 1024;
        const oversizedParsed: VgmParsed = { ...parsed, pages: [{ ...page0, decodedByteSize: big }, ...parsed.pages.slice(1)] };

        expect(() => decodeAllVmz8Pages(oversizedParsed, patchHeader(4, big))).toThrow(/decodedByteSize/);

        // 超过 16 MiB 安全上限（同时把 maxPageBytes 调大，模拟恶意头部）
        const huge = 32 * 1024 * 1024;
        const hugeParsed: VgmParsed = {
            ...parsed,
            header: { ...parsed.header, maxPageBytes: huge },
            pages: [{ ...page0, decodedByteSize: huge }, ...parsed.pages.slice(1)],
        };

        expect(() => decodeAllVmz8Pages(hugeParsed, patchHeader(4, huge))).toThrow(/安全上限/);

        // 零簇页
        expect(() => decodeAllVmz8Pages({ ...parsed, pages: [{ ...page0, clusterCount: 0 }, ...parsed.pages.slice(1)] }, patchHeader(8, 0))).toThrow(/clusterCount=0|不含簇/);

        // 非法 AABB（直接构造 parsed 绕过 parseVgm）
        const nanExtent: VgmParsed = { ...parsed, header: { ...parsed.header, aabbExtent: [Number.NaN, 1, 1] } };

        expect(() => decodeAllVmz8Pages(nanExtent, buffer)).toThrow(/AABB/);
    });

    it('损坏流数据（结构头合法）：不崩溃，返回预期长度或抛 Error', () =>
    {
        for (const name of ['cube.vgm', 'small_16.vgm'])
        {
            const original = readFixture(name);
            const parsed = parseVgm(original);
            const raw = readRawVgm(original);

            for (let k = 0; k < 4; k++)
            {
                const b = cloneBuffer(original);
                const bytes = new Uint8Array(b);
                const rp = raw.pages[k % raw.pages.length];
                const streamStart = rp.byteOffset + VMZ8_HEADER_BYTES + rp.clusterCount * 2;
                const streamEnd = rp.byteOffset + rp.blob.byteLength;
                const pos = Math.min(streamEnd - 1, streamStart + 7 + k * 13);

                bytes[pos] ^= 0x5a;

                let result: ReturnType<typeof decodeAllVmz8Pages> | null = null;
                let error: unknown = null;

                try
                {
                    result = decodeAllVmz8Pages(parsed, b);
                }
                catch (err)
                {
                    error = err;
                }
                expect(error === null || error instanceof Error, `${name} corrupt #${k}`).toBe(true);
                if (result)
                {
                    expect(result.payloads.length).toBe(parsed.pages.length);
                    for (let p = 0; p < parsed.pages.length; p++) expect(result.payloads[p].byteLength).toBe(parsed.pages[p].decodedByteSize);
                }
            }
        }
    });

    it('buildGeometryBuffers：small_16 簇结构体/顶点/索引不变量与 no-out-of-range', () =>
    {
        const buffer = readFixture('small_16.vgm');
        const parsed = parseVgm(buffer);
        const decoded = decodeAllVmz8Pages(parsed, buffer);
        const geometry = buildGeometryBuffers(parsed, decoded.payloads);
        const ct = parsed.clusters;
        const N = ct.count;

        expect(geometry.stats.mismatchCount).toBe(0);
        expect(geometry.stats.clusterCount).toBe(N);
        expect(geometry.clusterU32.length).toBe(N * 20);
        expect(geometry.stats.totalTriangles).toBe(parsed.header.totalDagTriangles);
        let expectVerts = 0;
        let expectIndexWords = 0;

        for (let c = 0; c < N; c++)
        {
            expectVerts += ct.vertCount[c];
            expectIndexWords += Math.ceil((ct.triCount[c] * 3) / 2);
        }
        expect(geometry.stats.totalVertices).toBe(expectVerts);
        expect(geometry.stats.totalIndexWords).toBe(expectIndexWords);
        expect(geometry.vertexPos.length).toBe(expectVerts * 4);
        expect(geometry.vertexNormal.length).toBe(expectVerts);
        expect(geometry.indices.length).toBe(expectIndexWords);

        const clusterF32 = new Float32Array(geometry.clusterU32.buffer, geometry.clusterU32.byteOffset, geometry.clusterU32.length);
        const indicesU16 = new Uint16Array(geometry.indices.buffer, geometry.indices.byteOffset, geometry.indices.length * 2);
        let vertCursor = 0;
        let indexWordCursor = 0;

        for (let c = 0; c < N; c++)
        {
            const g = c * 20;
            const cs = c * 4;

            expect(geometry.clusterU32[g + 12]).toBe(vertCursor);
            expect(geometry.clusterU32[g + 13]).toBe(indexWordCursor);
            expect(geometry.clusterU32[g + 14]).toBe(ct.triCount[c]);
            expect(geometry.clusterU32[g + 15] & 0xff).toBe(ct.vertCount[c]);
            expect((geometry.clusterU32[g + 15] >>> 8) & 0xf).toBe(ct.lod[c]);
            expect(geometry.clusterU32[g + 15] >>> 12).toBe(ct.groupId[c] & 0x7fff);
            expect(geometry.clusterU32[g + 18]).toBe(ct.conePacked[c]);
            expect(geometry.clusterU32[g + 19]).toBe(ct.childGroupId[c]);
            for (let k = 0; k < 12; k++)
            {
                const src = k < 4 ? ct.cullSphere[cs + k] : (k < 8 ? ct.ownSphere[cs + k - 4] : ct.parentSphere[cs + k - 8]);

                expect(clusterF32[g + k]).toBe(src);
            }
            expect(clusterF32[g + 16]).toBe(ct.ownError[c]);
            expect(clusterF32[g + 17]).toBe(ct.parentError[c]);

            // 簇内 u16 索引必须 < 簇 vertCount，且顶点数据有限
            const base3 = indexWordCursor * 2;

            for (let t = 0; t < ct.triCount[c]; t++)
            {
                for (let corner = 0; corner < 3; corner++)
                {
                    const v = indicesU16[base3 + t * 3 + corner];

                    expect(v).toBeLessThan(ct.vertCount[c]);
                }
            }
            for (let i = 0; i < ct.vertCount[c]; i++)
            {
                const pi = (vertCursor + i) * 4;

                for (let a = 0; a < 3; a++) expect(Number.isFinite(geometry.vertexPos[pi + a])).toBe(true);
                expect(Number.isFinite(geometry.vertexPos[pi + 3])).toBe(true);
            }
            vertCursor += ct.vertCount[c];
            indexWordCursor += Math.ceil((ct.triCount[c] * 3) / 2);
        }

        // 解码后 AABB 落在资产 AABB 内（量化容差内）
        const tol = parsed.header.aabbExtent.map((e) => e * 1e-3 + 1e-5);

        for (let a = 0; a < 3; a++)
        {
            expect(geometry.stats.decodedAabbMin[a]).toBeGreaterThanOrEqual(parsed.header.aabbMin[a] - tol[a]);
            expect(geometry.stats.decodedAabbMax[a]).toBeLessThanOrEqual(parsed.header.aabbMax[a] + tol[a]);
        }
    });

    it('buildGeometryBuffers：空 pods / 短载荷返回 mismatchCount 计数而非崩溃/越界', () =>
    {
        const buffer = readFixture('small_16.vgm');
        const parsed = parseVgm(buffer);
        const N = parsed.header.totalClusters;
        const noPayloads = buildGeometryBuffers(parsed, []);

        expect(noPayloads.stats.mismatchCount).toBe(N);
        expect(noPayloads.stats.totalVertices).toBeGreaterThan(0);
        expect(noPayloads.stats.totalTriangles).toBe(parsed.header.totalDagTriangles);
        expect(noPayloads.vertexPos.length).toBe(noPayloads.stats.totalVertices * 4);
        expect(noPayloads.vertexPos.every((v) => v === 0)).toBe(true);
        expect(noPayloads.clusterU32.every((v) => v === 0)).toBe(true);

        const shortPayloads = parsed.pages.map(() => new Uint8Array(8));
        const shortRes = buildGeometryBuffers(parsed, shortPayloads);

        expect(shortRes.stats.mismatchCount).toBe(N);
        expect(shortRes.vertexPos.every((v) => v === 0)).toBe(true);

        // 页数少于页目录（缺最后一页）时只有引用该页的簇计为 mismatch
        const missingLast = buildGeometryBuffers(parsed, parsed.pages.slice(0, -1).map((pg) => new Uint8Array(pg.decodedByteSize)));
        const lastPageClusters = parsed.clusters.pageId.filter((p) => p === parsed.pages.length - 1).length;

        expect(missingLast.stats.mismatchCount).toBe(lastPageClusters);
    });

    it('空簇表（0 簇 / 0 页）的页池、基线、CPU 参考与几何 logic 均返回空结果而非崩溃', () =>
    {
        const header = parseVgmHeader(readFixture('cube.vgm'));
        const emptyParsed: VgmParsed = {
            header: { ...header, totalClusters: 0, totalPages: 0, totalGroups: 0, sourceTriangleCount: 0, sourceVertexCount: 0, totalDagTriangles: 0, maxLodLevel: 0, rootGroupId: 0, totalGroupDeps: 0 },
            clusters: {
                count: 0,
                cullSphere: new Float32Array(0),
                ownSphere: new Float32Array(0),
                parentSphere: new Float32Array(0),
                ownError: new Float32Array(0),
                parentError: new Float32Array(0),
                conePacked: new Uint32Array(0),
                pageId: new Uint16Array(0),
                childPageId: new Uint16Array(0),
                childGroupId: new Uint32Array(0),
                clusterDataOff: new Uint32Array(0),
                vertCount: new Uint16Array(0),
                triCount: new Uint16Array(0),
                lod: new Uint8Array(0),
                groupId: new Uint32Array(0),
            },
            pages: [],
            groups: [],
        };
        const geometry = buildGeometryBuffers(emptyParsed, []);

        expect(geometry.stats.clusterCount).toBe(0);
        expect(geometry.stats.mismatchCount).toBe(0);
        expect(geometry.stats.totalVertices).toBe(0);
        expect(geometry.stats.totalTriangles).toBe(0);
        expect(geometry.stats.totalIndexWords).toBe(0);
        expect(geometry.clusterU32.length).toBe(0);
        expect(geometry.indices.length).toBe(0);

        const baseline = buildStaticBaseline(emptyParsed, geometry);

        expect(baseline.vertexCount).toBe(0);
        expect(baseline.triangleCount).toBe(0);
        expect(baseline.indices.length).toBe(0);
        expect(baseline.positions.length).toBe(0);

        const cpu = cullReference(emptyParsed.clusters, makeCameraParams(4));

        expect(cpu.selectedClusters).toBe(0);
        expect(cpu.bucketCounts).toEqual([0, 0, 0, 0]);
        expect(cpu.bucketBases).toEqual([0, 0, 0, 0]);
        expect(cpu.bucketCaps).toEqual([0, 0, 0, 0]);
        expect(cpu.selected.length).toBe(0);
        expect(cpu.lodHistogram.every((n) => n === 0)).toBe(true);

        const baselineGeometry = createBaselineGeometry(baseline, header.aabbMin, header.aabbMax);
        const logic = virtualMeshBaselineGeometryLogic(baselineGeometry);

        expect(logic.draw.indexCount).toBe(0);
        expect(logic.indices.length).toBe(0);
        expect(logic.bounding.min).toEqual({ x: header.aabbMin[0], y: header.aabbMin[1], z: header.aabbMin[2] });
        expect(logic.raycast()).toBe(0);
        const renderObject: { vertices?: unknown; indices?: unknown; draw?: unknown } = {};

        logic.beforeRender(renderObject);
        expect(renderObject.indices).toBe(baseline.indices);
        expect(renderObject.draw).toBe(logic.draw);
        expect(renderObject.vertices).toBe(logic.vertices);
    });

    it('buildStaticBaseline：small_16 重建 LOD0 网格（三角形/顶点/索引/法线/颜色与包围盒）', () =>
    {
        const buffer = readFixture('small_16.vgm');
        const parsed = parseVgm(buffer);
        const decoded = decodeAllVmz8Pages(parsed, buffer);
        const geometry = buildGeometryBuffers(parsed, decoded.payloads);
        const baseline = buildStaticBaseline(parsed, geometry);
        const ct = parsed.clusters;
        let leafVerts = 0;
        let leafTris = 0;

        for (let c = 0; c < ct.count; c++)
        {
            if (ct.lod[c] !== 0) continue;
            leafVerts += ct.vertCount[c];
            leafTris += ct.triCount[c];
        }
        expect(baseline.vertexCount).toBe(leafVerts);
        expect(baseline.triangleCount).toBe(leafTris);
        expect(baseline.triangleCount).toBe(parsed.header.sourceTriangleCount);
        expect(baseline.positions.length).toBe(leafVerts * 3);
        expect(baseline.normals.length).toBe(leafVerts * 3);
        expect(baseline.colors.length).toBe(leafVerts * 4);
        expect(baseline.indices.length).toBe(leafTris * 3);
        for (const idx of baseline.indices) expect(idx).toBeLessThan(leafVerts);
        for (let i = 0; i < leafVerts; i++)
        {
            const nx = baseline.normals[i * 3];
            const ny = baseline.normals[i * 3 + 1];
            const nz = baseline.normals[i * 3 + 2];
            const len = Math.hypot(nx, ny, nz);

            expect(Number.isFinite(len)).toBe(true);
            expect(Math.abs(len - 1)).toBeLessThan(1e-3);
            expect(baseline.colors[i * 4 + 3]).toBe(1);
            for (let k = 0; k < 4; k++) expect(Number.isFinite(baseline.colors[i * 4 + k])).toBe(true);
        }

        const geometryBase = createBaselineGeometry(baseline, parsed.header.aabbMin, parsed.header.aabbMax);
        const logic = virtualMeshBaselineGeometryLogic(geometryBase);

        expect(logic.draw.indexCount).toBe(leafTris * 3);
        expect(Object.keys(logic.vertices).sort()).toEqual(['a_color', 'a_position']);
        expect(logic.indices).toBe(baseline.indices);
        expect(logic.raycast()).toBe(0);
        // 注册基线几何 logic 工厂（模块 import 期零副作用，显式调用注册；可重复调用）
        expect(() => registerVirtualMeshBaselineGeometry()).not.toThrow();
    });

    it('退化网格夹具（全零面积/重复顶点）：解码、页池与基线仍为有限值且计数守恒', () =>
    {
        for (const name of ['degenerate.vgm', 'all_degenerate.vgm'])
        {
            const buffer = readFixtureBytes(name).buffer;
            const parsed = parseVgm(buffer);
            const decoded = decodeAllVmz8Pages(parsed, buffer);
            const geometry = buildGeometryBuffers(parsed, decoded.payloads);

            expect(geometry.stats.mismatchCount).toBe(0);
            expect(geometry.stats.totalTriangles).toBe(parsed.header.sourceTriangleCount);
            const baseline = buildStaticBaseline(parsed, geometry);

            expect(baseline.triangleCount).toBe(parsed.header.sourceTriangleCount);
            expect(baseline.vertexCount).toBe(geometry.stats.totalVertices);
            for (let i = 0; i < baseline.indices.length; i++) expect(baseline.indices[i]).toBeLessThan(baseline.vertexCount);
            for (let i = 0; i < baseline.positions.length; i++) expect(Number.isFinite(baseline.positions[i])).toBe(true);
            for (let i = 0; i < baseline.normals.length; i++) expect(Number.isFinite(baseline.normals[i])).toBe(true);
        }
    });
});
