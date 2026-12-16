import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { fixturePath, readFixture, readFixtureBytes } from './helpers/vgmRaw';
import { loadVirtualMeshAsset } from '../src/logic/VirtualMeshRuntime';
import { computeBucketLayout, parseVgm } from '../src/format/vgm-format';
import { decodeAllVmz8Pages } from '../src/format/decode-pages';
import { buildGeometryBuffers } from '../src/GPU/page-pool';
import { buildStaticBaseline } from '../src/logic/StaticBaseline';
import { verifyTestFixtures } from '../../../tools/vgm-offline/verify-test-fixtures.mjs';

interface FixtureEntry
{
    file: string;
    bytes: number;
    sha256: string;
    expectValid: boolean;
    sourceTriangles: number;
    totalClusters: number;
    totalPages: number;
    totalGroups: number;
    maxLodLevel: number;
}

const manifest = JSON.parse(readFileSync(fixturePath('manifest.json'), 'utf8')) as { fixtures: FixtureEntry[] };
const validFixtures = manifest.fixtures.filter((f) => f.expectValid);
const invalidFixtures = manifest.fixtures.filter((f) => !f.expectValid);

function bytesOf(view: ArrayBufferView): Uint8Array
{
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}

function expectBytesEqual(a: ArrayBufferView, b: ArrayBufferView, label: string): void
{
    const ba = bytesOf(a);
    const bb = bytesOf(b);

    expect(ba.byteLength, `${label} length`).toBe(bb.byteLength);
    let mismatch = -1;

    for (let i = 0; i < ba.byteLength; i++)
    {
        if (ba[i] !== bb[i])
        {
            mismatch = i;
            break;
        }
    }
    expect(mismatch, `${label} first mismatch at ${mismatch}`).toBe(-1);
}

function leafVertexCount(parsed: ReturnType<typeof parseVgm>): number
{
    const ct = parsed.clusters;
    let sum = 0;

    for (let c = 0; c < ct.count; c++) if (ct.lod[c] === 0) sum += ct.vertCount[c];

    return sum;
}

describe('@feng3d/virtual-mesh 确定性测试资产与构建器输出不变量（#1065 Phase A）', () =>
{
    it('夹具 manifest 与 DAG 不变量全部通过（verify-test-fixtures）', () =>
    {
        const r = verifyTestFixtures();

        expect(r.ok, r.errors.join('\n')).toBe(true);
        expect(r.fixtures.length).toBe(manifest.fixtures.length);
        expect(validFixtures.length).toBe(9);
        expect(invalidFixtures.map((f) => f.file)).toEqual(['empty.vgm']);
        for (const f of manifest.fixtures) expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
        // 多组件与 --merge-disconnected 在当前 576-tri 夹具上逐字节一致（记录已知边界）
        expect(Array.from(readFixtureBytes('two_components.vgm'))).toEqual(Array.from(readFixtureBytes('two_components_merge.vgm')));
    });

    it('每个有效夹具：加载统计 / 解码 / 页池 / 基线计数守恒且无越界', async () =>
    {
        for (const entry of validFixtures)
        {
            const buffer = readFixture(entry.file);
            const stages: string[] = [];
            const loaded = await loadVirtualMeshAsset(`/fixtures/${entry.file}`, (stage) => stages.push(stage), async () => ({
                arrayBuffer: buffer.slice(0),
                fetchMs: 1,
            }));
            const { parsed, geometry, baseline, stats } = loaded;

            expect(stages, entry.file).toEqual(['fetch', 'parse', 'decode', 'unpack', 'baseline', 'hash']);

            expect(stats.assetBytes, entry.file).toBe(entry.bytes);
            expect(stats.assetSha256, entry.file).toBe(entry.sha256);
            expect(stats.sourceTriangles, entry.file).toBe(entry.sourceTriangles);
            expect(stats.totalClusters, entry.file).toBe(entry.totalClusters);
            expect(stats.totalPages, entry.file).toBe(entry.totalPages);
            expect(stats.totalGroups, entry.file).toBe(entry.totalGroups);
            expect(stats.maxLodLevel, entry.file).toBe(entry.maxLodLevel);
            expect(stats.dagTriangles, entry.file).toBe(parsed.header.totalDagTriangles);
            expect(geometry.stats.mismatchCount, entry.file).toBe(0);
            expect(geometry.stats.clusterCount, entry.file).toBe(entry.totalClusters);
            expect(stats.baselineTriangleCount, entry.file).toBe(entry.sourceTriangles);
            expect(stats.baselineVertexCount, entry.file).toBe(leafVertexCount(parsed));
            expect(baseline.triangleCount, entry.file).toBe(entry.sourceTriangles);
            expect(baseline.vertexCount, entry.file).toBe(stats.baselineVertexCount);

            const layout = computeBucketLayout(parsed.clusters.triCount);

            expect(stats.bucketBases, entry.file).toEqual(layout.bases);
            expect(stats.bucketCaps, entry.file).toEqual(layout.caps);
            expect(layout.total, entry.file).toBe(entry.totalClusters);
            expect(layout.bases[3] + layout.caps[3], entry.file).toBe(entry.totalClusters);
            expect(stats.pageSizeBytes, entry.file).toBe(parsed.header.maxPageBytes);
            expect(stats.totalDecodedBytes, entry.file).toBe(parsed.pages.reduce((s, pg) => s + pg.decodedByteSize, 0));

            // 索引不越界、顶点有限
            for (let i = 0; i < baseline.indices.length; i++) expect(baseline.indices[i], entry.file).toBeLessThan(baseline.vertexCount);
            for (let i = 0; i < geometry.stats.totalVertices; i++)
            {
                for (let a = 0; a < 3; a++) expect(Number.isFinite(geometry.vertexPos[i * 4 + a]), entry.file).toBe(true);
            }
            // 解码后 AABB 落在资产 AABB 内（量化容差按 extent 相对缩放，覆盖 1e-4 / 1e6 尺度）
            for (let a = 0; a < 3; a++)
            {
                const tol = parsed.header.aabbExtent[a] * 1e-3 + 1e-6;

                expect(geometry.stats.decodedAabbMin[a], `${entry.file} min[${a}]`).toBeGreaterThanOrEqual(parsed.header.aabbMin[a] - tol);
                expect(geometry.stats.decodedAabbMax[a], `${entry.file} max[${a}]`).toBeLessThanOrEqual(parsed.header.aabbMax[a] + tol);
            }
        }
    });

    it('极端尺度夹具（1e-4 / 1e6）：AABB 有限、解码位置在量化容差内', () =>
    {
        for (const name of ['tiny_scale.vgm', 'huge_scale.vgm'])
        {
            const buffer = readFixture(name);
            const parsed = parseVgm(buffer);
            const decoded = decodeAllVmz8Pages(parsed, buffer);
            const geometry = buildGeometryBuffers(parsed, decoded.payloads);

            expect(geometry.stats.mismatchCount).toBe(0);
            expect(parsed.header.aabbExtent.every((e) => e > 0 && Number.isFinite(e))).toBe(true);
            for (let a = 0; a < 3; a++)
            {
                expect(geometry.stats.decodedAabbMax[a] - geometry.stats.decodedAabbMin[a]).toBeGreaterThan(0);
                expect(Number.isFinite(geometry.stats.decodedAabbMin[a])).toBe(true);
                expect(Number.isFinite(geometry.stats.decodedAabbMax[a])).toBe(true);
            }
        }
    });

    it('确定性：同夹具两次解码/页池/基线逐字节一致（与构建器同输入同输出互证）', () =>
    {
        for (const name of ['cube.vgm', 'small_16.vgm', 'two_components.vgm'])
        {
            const buffer = readFixture(name);
            const run = () =>
            {
                const parsed = parseVgm(buffer);
                const decoded = decodeAllVmz8Pages(parsed, buffer);
                const geometry = buildGeometryBuffers(parsed, decoded.payloads);
                const baseline = buildStaticBaseline(parsed, geometry);

                return { decoded, geometry, baseline };
            };
            const a = run();
            const b = run();

            expectBytesEqual(a.geometry.vertexPos, b.geometry.vertexPos, `${name} vertexPos`);
            expectBytesEqual(a.geometry.vertexNormal, b.geometry.vertexNormal, `${name} vertexNormal`);
            expectBytesEqual(a.geometry.indices, b.geometry.indices, `${name} indices`);
            expectBytesEqual(a.geometry.clusterU32, b.geometry.clusterU32, `${name} clusterU32`);
            expectBytesEqual(a.baseline.positions, b.baseline.positions, `${name} baseline positions`);
            expectBytesEqual(a.baseline.normals, b.baseline.normals, `${name} baseline normals`);
            expectBytesEqual(a.baseline.indices, b.baseline.indices, `${name} baseline indices`);
            for (let p = 0; p < a.decoded.payloads.length; p++) expectBytesEqual(a.decoded.payloads[p], b.decoded.payloads[p], `${name} payload ${p}`);
        }
    });

    it('空资产 fixture（empty.vgm）经 loadVirtualMeshAsset 返回可预期错误（不崩溃）', async () =>
    {
        const buffer = readFixture('empty.vgm');

        await expect(loadVirtualMeshAsset('/fixtures/empty.vgm', undefined, async () => ({ arrayBuffer: buffer.slice(0), fetchMs: 1 }))).rejects.toThrow(/不含任何簇|空资产/);
        expect(() => parseVgm(buffer)).toThrow(/不含任何簇|空资产/);
    });

    it('fetchAsset 自定义注入抛错原样传播（失败路径）', async () =>
    {
        await expect(loadVirtualMeshAsset('/fixtures/cube.vgm', undefined, async () =>
        {
            throw new Error('injected fetch failure');
        })).rejects.toThrow(/injected fetch failure/);
    });
});
