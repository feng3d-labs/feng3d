import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { bucketForTriCount, computeBucketLayout, parseVgm, BUCKET_MAX_INDICES, BUCKET_VERTEX_BASE, INVALID_GROUP } from '../src/format/vgm-format';
import { decodeAllVmz8Pages } from '../src/format/decode-pages';
import { buildGeometryBuffers } from '../src/GPU/page-pool';
import { buildStaticBaseline } from '../src/logic/StaticBaseline';
import { cullReference, extractFrustumPlanes, verifySelection } from '../src/logic/VirtualMeshCpuReference';

const fixturePath = fileURLToPath(new URL('./fixtures/cube.vgm', import.meta.url));

function readFixtureBuffer(): ArrayBuffer
{
    const nodeBuffer = readFileSync(fixturePath);
    const copy = new Uint8Array(nodeBuffer.byteLength);

    copy.set(nodeBuffer);

    return copy.buffer;
}

/** 构造简单透视相机（看向 -Z，位于 +Z 距离 4），返回 CPU 参考所需参数。 */
function makeCameraParams(distance = 4): {
    viewProj: Float32Array;
    camPos: [number, number, number];
    projScale: number;
    errorThresholdPx: number;
    modelScale: number;
    frustumEnabled: boolean;
    backfaceEnabled: boolean;
}
{
    const fov = 50 * Math.PI / 180;
    const aspect = 1;
    const near = 0.1;
    const far = 100;
    const f = 1 / Math.tan(fov / 2);
    const nf = 1 / (near - far);
    // 与 feng3d mat4SetPerspectiveFromFOV 相同的 WebGPU 列主序透视矩阵（相机在 +Z，看向 -Z）
    const proj = new Float32Array([
        f / aspect, 0, 0, 0,
        0, f, 0, 0,
        0, 0, far * nf, -1,
        0, 0, far * near * nf, 0,
    ]);
    // view: translate(0, 0, -distance)
    const view = new Float32Array([
        1, 0, 0, 0,
        0, 1, 0, 0,
        0, 0, 1, 0,
        0, 0, -distance, 1,
    ]);
    // viewProj = proj * view（列主序）
    const viewProj = new Float32Array(16);

    for (let col = 0; col < 4; col++)
    {
        for (let row = 0; row < 4; row++)
        {
            let sum = 0;

            for (let k = 0; k < 4; k++) sum += proj[k * 4 + row] * view[col * 4 + k];
            viewProj[col * 4 + row] = sum;
        }
    }

    return {
        viewProj,
        camPos: [0, 0, distance],
        projScale: 600,
        errorThresholdPx: 1.0,
        modelScale: 1,
        frustumEnabled: true,
        backfaceEnabled: false,
    };
}

describe('@feng3d/virtual-mesh 格式/解码/页池（M1 最小验证）', () =>
{
    it('解析 cube.vgm 头/页/簇元数据', () =>
    {
        const buffer = readFixtureBuffer();
        const parsed = parseVgm(buffer);

        expect(parsed.header.version).toBe(3);
        expect(parsed.header.sourceTriangleCount).toBe(12);
        expect(parsed.header.totalClusters).toBe(1);
        expect(parsed.header.totalPages).toBe(1);
        expect(parsed.header.rootPageCount).toBe(1);
        expect(parsed.header.aabbExtent.every((v) => v > 0)).toBe(true);
        expect(parsed.pages.length).toBe(1);
        expect(parsed.pages[0].clusterCount).toBe(1);
        expect(parsed.clusters.triCount[0]).toBe(12);
        expect(parsed.clusters.childGroupId[0]).toBe(INVALID_GROUP);
        expect(parsed.clusters.pageId[0]).toBe(0);
    });

    it('VMZ8 解码 + 页池解包：顶点/三角形计数与边界一致、无越界', () =>
    {
        const buffer = readFixtureBuffer();
        const parsed = parseVgm(buffer);
        const decoded = decodeAllVmz8Pages(parsed, buffer);

        expect(decoded.payloads.length).toBe(1);
        expect(decoded.totalDecodedBytes).toBe(parsed.pages[0].decodedByteSize);

        const geometry = buildGeometryBuffers(parsed, decoded.payloads);

        expect(geometry.stats.mismatchCount).toBe(0);
        expect(geometry.stats.totalTriangles).toBe(12);
        expect(geometry.stats.totalVertices).toBeGreaterThanOrEqual(8);
        expect(geometry.stats.totalVertices).toBeLessThanOrEqual(24);
        expect(geometry.indices.length).toBe(Math.ceil((12 * 3) / 2));

        // 解码位置落在资产 AABB 内（量化网格四舍五入误差内）
        for (let i = 0; i < geometry.stats.totalVertices; i++)
        {
            for (let a = 0; a < 3; a++)
            {
                const v = geometry.vertexPos[i * 4 + a];

                expect(v).toBeGreaterThanOrEqual(parsed.header.aabbMin[a] - 1e-4);
                expect(v).toBeLessThanOrEqual(parsed.header.aabbMax[a] + 1e-4);
            }
        }

        // 索引不越界
        const u16 = new Uint16Array(geometry.indices.buffer, geometry.indices.byteOffset, geometry.indices.length * 2);

        for (let i = 0; i < 36; i++) expect(u16[i]).toBeLessThan(geometry.stats.totalVertices);

        // 簇结构体 geom 字段（vertBase / indexBaseWord / triCount / vertCount）
        expect(geometry.clusterU32[14]).toBe(12);
        expect(geometry.clusterU32[12]).toBe(0);
        expect(geometry.clusterU32[13]).toBe(0);
    });

    it('静态基线重建：LOD0 叶簇 = 1 簇 12 三角形、顶点属性与索引一致', () =>
    {
        const buffer = readFixtureBuffer();
        const parsed = parseVgm(buffer);
        const decoded = decodeAllVmz8Pages(parsed, buffer);
        const geometry = buildGeometryBuffers(parsed, decoded.payloads);
        const baseline = buildStaticBaseline(parsed, geometry);

        expect(baseline.triangleCount).toBe(12);
        expect(baseline.vertexCount).toBe(geometry.stats.totalVertices);
        expect(baseline.positions.length).toBe(baseline.vertexCount * 3);
        expect(baseline.normals.length).toBe(baseline.vertexCount * 3);
        expect(baseline.colors.length).toBe(baseline.vertexCount * 4);
        expect(baseline.indices.length).toBe(36);
        for (const idx of baseline.indices) expect(idx).toBeLessThan(baseline.vertexCount);
    });

    it('4 桶布局与桶上限常量', () =>
    {
        expect(BUCKET_MAX_INDICES).toEqual([144, 252, 336, 384]);
        expect(BUCKET_VERTEX_BASE).toEqual([0, 512, 1024, 1536]);
        expect([12, 48, 49, 84, 85, 112, 113, 128].map(bucketForTriCount)).toEqual([0, 0, 1, 1, 2, 2, 3, 3]);

        const layout = computeBucketLayout(new Uint16Array([12, 60, 100, 128]));

        expect(layout.caps).toEqual([1, 1, 1, 1]);
        expect(layout.bases).toEqual([0, 1, 2, 3]);
        expect(layout.total).toBe(4);
    });

    it('CPU 参考选层：cube 单簇被选中；verifySelection 对同一集合通过、对父子冲突报错', () =>
    {
        const buffer = readFixtureBuffer();
        const parsed = parseVgm(buffer);
        const params = makeCameraParams(4);
        const planes = extractFrustumPlanes(params.viewProj);

        expect(planes.length).toBe(24);
        const cpu = cullReference(parsed.clusters, params);

        expect(cpu.selectedClusters).toBe(1);
        expect(cpu.bucketCounts[0]).toBe(1);
        expect(cpu.visibleTriangles).toBe(12);

        // 模拟 GPU 按桶起始偏移写回的布局
        const gpuList = new Uint32Array(parsed.header.totalClusters);

        gpuList[cpu.bucketBases[0]] = cpu.selected[0];
        const ok = verifySelection(cpu.bucketCounts, gpuList, cpu.bucketBases as unknown as [number, number, number, number], parsed.clusters, cpu);

        expect(ok.pass).toBe(true);
        expect(ok.parentChildConflicts).toBe(0);

        // 构造父子冲突：伪造一个簇的 childGroupId = 同组 groupId（同一簇同时算父子）应报冲突
        const fakeClusters = { ...parsed.clusters, childGroupId: new Uint32Array([parsed.clusters.groupId[0]]) };
        const conflict = verifySelection(cpu.bucketCounts, gpuList, cpu.bucketBases as unknown as [number, number, number, number], fakeClusters, cpu);

        expect(conflict.parentChildConflicts).toBe(1);
        expect(conflict.pass).toBe(false);
    });

    it('CPU 参考选层：相机拉远到视锥外时 cube 被剔除', () =>
    {
        const buffer = readFixtureBuffer();
        const parsed = parseVgm(buffer);
        // 相机位于 +Z 距离 4，但把立方体缩放到相机后方：用 flipped 相机（位于 -Z）或拉远超出 far
        const farParams = makeCameraParams(200);
        const cpuFar = cullReference(parsed.clusters, farParams);

        expect(cpuFar.selectedClusters).toBe(0);
        expect(cpuFar.bucketCounts).toEqual([0, 0, 0, 0]);
    });
});
