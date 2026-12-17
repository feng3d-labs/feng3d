/**
 * #1065 Phase B —— Hi-Z / 两阶段遮挡剔除 / Visibility Buffer / 移动端评估边界（#1061 Phase A 已合并对象）：
 * 补充 `quality.spec.ts` 之外的参数边界与未覆盖分支：
 * - Hi-Z 金字塔尺寸/短深度缓冲/NaN 半径/远平面外/偏置选项/空金字塔；
 * - 两阶段 4 桶参数布局边界（48/84/112/128）与补洞高 bit 掩码、空簇表/阶段缺失组合；
 * - Visibility 参考对比长度不一致/零像素约束/容差边界/软光栅 visId=0 跳过/空场景；
 * - 移动端兼容评估 fail/pass 汇总分支。
 *
 * 说明：真实 GPU 回读（compute/遮挡/vis buffer 的 r32uint 回读与画面对比）不在 Node/vitest
 * 覆盖范围，由 `packages/feng3d/examples/src/renderer/virtualMeshQualityVerify.mjs`（headless Chrome
 * + Playwright）承担，CI 仅运行本文件与 `quality.spec.ts` 的 CPU 参考/纯函数最小集合。
 */
import { describe, expect, it } from 'vitest';
import { INVALID_GROUP } from '../src/format/vgm-format';
import {
    buildHizPyramid,
    hizMipCount,
    hizMipSize,
    testSphereOccludedByHiz,
    type HizCamera,
} from '../src/quality/hiz';
import {
    cullReferenceTwoPhase,
    isRescuedClusterEntry,
    maskClusterId,
    RESCUED_CLUSTER_FLAG,
    type VmOcclusionStage,
} from '../src/quality/occlusion-culling';
import {
    classifyVisibilityTiles,
    compareResolvedAttributes,
    encodeVisId,
    rasterizeVisibilityReference,
    resolveVisibilityReference,
    VIS_RESOLVED_FLOATS_PER_PIXEL,
    type VisReferenceScene,
    type VisResolveGeometry,
} from '../src/quality/visibility';
import { assessMobileCompatibility } from '../src/quality/mobile-compat';
import { cullReference } from '../src/logic/VirtualMeshCpuReference';
import { makeCameraMatrices, makeCameraParams, makeClusterTable } from './helpers/cpuFixtures';

function fillDepth(width: number, height: number, value: number): Float32Array
{
    return new Float32Array(width * height).fill(value);
}

function makeSingleClusters(spheres: readonly (readonly [number, number, number, number])[], triCounts?: readonly number[])
{
    return makeClusterTable(spheres.map((s, i) => ({
        cullSphere: s,
        ownSphere: s,
        parentSphere: s,
        ownError: -1,
        parentError: 1e30,
        triCount: triCounts ? triCounts[i] : 12,
        lod: 0,
        groupId: 0,
        childGroupId: INVALID_GROUP,
    })));
}

describe('@feng3d/virtual-mesh Hi-Z 边界（#1065 Phase B）', () =>
{
    const cam = makeCameraMatrices(4);
    const hc: HizCamera = { view: cam.view, proj: cam.proj };

    it('金字塔尺寸钳制/短深度缓冲按空深度处理/空金字塔', () =>
    {
        expect(hizMipCount(0, 0)).toBe(1);
        expect(hizMipCount(-3, -5)).toBe(1);
        expect(hizMipCount(1, 1)).toBe(1);
        expect(hizMipCount(3, 5)).toBe(4);
        expect(hizMipSize(0, 0, 0)).toEqual({ width: 1, height: 1 });
        expect(hizMipSize(4, 4, 99)).toEqual({ width: 1, height: 1 });
        expect(hizMipSize(5, 3, 1)).toEqual({ width: 3, height: 2 });
        // 深度缓冲比 w*h 短：缺失/NaN/Inf 视为空深度 emptyDepth
        const short = buildHizPyramid(new Float32Array([0.25, Number.NaN, Number.POSITIVE_INFINITY]), 2, 2, 0.75);

        expect(short.width).toBe(2);
        expect(short.height).toBe(2);
        expect(Array.from(short.levels[0].maxDepth)).toEqual([0.25, 0.75, 0.75, 0.75]);
        expect(short.levels[short.levels.length - 1].maxDepth[0]).toBe(0.75);
        // 深度值钳制到 [0,1]
        const clamped = buildHizPyramid(new Float32Array([-5, 2]), 2, 1);

        expect(Array.from(clamped.levels[0].maxDepth)).toEqual([0, 1]);
        // 0 尺寸宽高被钳制为 1×1（不崩溃）
        const unit = buildHizPyramid(new Float32Array([0.5]), 0, 0);

        expect(unit.levels.length).toBe(1);
        expect(unit.levels[0].width).toBe(1);
        expect(unit.levels[0].height).toBe(1);
    });

    it('球体遮挡测试：无效金字塔/半径边界/远平面外/相机后方/NaN 半径/偏置选项', () =>
    {
        const hiz = buildHizPyramid(fillDepth(8, 8, 0), 8, 8);
        const center: [number, number, number, number] = [0, 0, 0, 0.2];

        // 无效金字塔：null / 空 levels / 0 宽高
        expect(testSphereOccludedByHiz(center, hc, null)).toMatchObject({ occluded: false, reason: 'invalid-hiz' });
        expect(testSphereOccludedByHiz(center, hc, { width: 8, height: 8, levels: [] })).toMatchObject({ occluded: false, reason: 'invalid-hiz' });
        expect(testSphereOccludedByHiz(center, hc, { width: 0, height: 8, levels: hiz.levels })).toMatchObject({ occluded: false, reason: 'invalid-hiz' });
        // 屏幕中心大半径球（覆盖光轴）与半径为 0
        const bigSphere: [number, number, number, number] = [0, 0, 0, 3];
        const bigResult = testSphereOccludedByHiz(bigSphere, hc, hiz);

        expect(bigResult.reason === 'occluded' || bigResult.reason === 'near-plane').toBe(true);
        expect(bigResult.reason).toBe('occluded');
        const pointResult = testSphereOccludedByHiz([0, 0, 0, 0], hc, hiz);

        expect(pointResult.occluded).toBe(false);
        expect(pointResult.mip).toBeGreaterThanOrEqual(0);
        // NaN/负半径：不崩溃、不判遮挡
        expect(testSphereOccludedByHiz([0, 0, 0, Number.NaN], hc, hiz).occluded).toBe(false);
        expect(testSphereOccludedByHiz([0, 0, 0, -1], hc, hiz).occluded).toBe(false);
        // 相机后方
        expect(testSphereOccludedByHiz([0, 0, 10, 0.2], hc, hiz)).toMatchObject({ occluded: false, reason: 'near-plane' });
        // 远平面外（minDepth > 1）
        const farHiz = buildHizPyramid(fillDepth(8, 8, 0), 8, 8);
        const farSphere: [number, number, number, number] = [0, 0, -500, 0.5];
        const farResult = testSphereOccludedByHiz(farSphere, hc, farHiz);

        expect(farResult.occluded).toBe(false);
        expect(farResult.reason).toBe('too-near');
        // 偏置/保护带选项放大后不再遮挡（保守）
        const occluder = buildHizPyramid(fillDepth(8, 8, 0.9), 8, 8);
        const base = testSphereOccludedByHiz([0, 0, 0, 0.2], hc, occluder);

        expect(base.occluded).toBe(true);
        const guarded = testSphereOccludedByHiz([0, 0, 0, 0.2], hc, occluder, { screenGuardPx: 64, depthBiasBase: 1, depthBiasRel: 1 });

        expect(guarded.occluded).toBe(false);
        // 非有限投影矩阵：近平面回退 + 不崩溃
        const weirdCamera: HizCamera = {
            view: hc.view,
            proj: new Float32Array([Number.NaN, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, Number.POSITIVE_INFINITY, 0]),
        };

        expect(() => testSphereOccludedByHiz(center, weirdCamera, hiz)).not.toThrow();
    });
});

describe('@feng3d/virtual-mesh 两阶段遮挡剔除与 4 桶参数布局边界（#1065 Phase B）', () =>
{
    const cam = makeCameraMatrices(4);
    const hc: HizCamera = { view: cam.view, proj: cam.proj };
    const params = makeCameraParams(4, { frustumEnabled: false, backfaceEnabled: false, errorThresholdPx: 1, projScale: 600 });

    it('4 桶边界（48/84/112/128）连续布局、桶计数与可见三角形守恒', () =>
    {
        const triCounts = [1, 48, 49, 84, 85, 112, 113, 128];
        const clusters = makeSingleClusters(triCounts.map(() => [0, 0, 0, 0.2] as const), triCounts);
        const base = cullReference(clusters, params);
        const res = cullReferenceTwoPhase(clusters, params, { phase1: null, phase2: null });

        expect(res.bucketCounts).toEqual([2, 2, 2, 2]);
        expect(res.bucketBases).toEqual([0, 2, 4, 6]);
        expect(res.selectedClusters).toBe(8);
        expect(res.visibleTriangles).toBe(triCounts.reduce((a, b) => a + b, 0));
        expect(Array.from(res.selected)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
        expect(res.selected).toEqual(base.selected);
        expect(res.bucketCounts).toEqual(base.bucketCounts);
        expect(res.lodHistogram[0]).toBe(8);
        // 桶容量按簇数分配且 bases 连续
        expect(res.bucketCaps[0] + res.bucketCaps[1] + res.bucketCaps[2] + res.bucketCaps[3]).toBe(8);
    });

    it('二次补洞条目高 bit 掩码/阶段缺失组合/空簇表', () =>
    {
        const triCounts = [48, 84, 112, 128];
        const clusters = makeSingleClusters(triCounts.map(() => [0, 0, 0, 0.2] as const), triCounts);
        const solid = buildHizPyramid(fillDepth(16, 16, 0), 16, 16);
        const phase1: VmOcclusionStage = { camera: hc, hiz: solid, valid: true };
        // 阶段一全部命中、阶段二 hiz=null（无效）→ 全部补洞并置高 bit
        const rescued = cullReferenceTwoPhase(clusters, params, {
            phase1,
            phase2: { camera: hc, hiz: null, valid: true },
        });

        expect(rescued.phase1Occluded).toBe(4);
        expect(rescued.phase2Occluded).toBe(0);
        expect(rescued.phase2Rescued).toBe(4);
        expect(rescued.occlusionCulled).toBe(0);
        expect(rescued.bucketCounts).toEqual([1, 1, 1, 1]);
        const entries = Array.from(rescued.selected);

        expect(entries).toHaveLength(4);
        expect(entries.every((e) => isRescuedClusterEntry(e))).toBe(true);
        expect(entries.every((e) => (e & RESCUED_CLUSTER_FLAG) !== 0)).toBe(true);
        expect(entries.map(maskClusterId)).toEqual([0, 1, 2, 3]);
        expect(maskClusterId(RESCUED_CLUSTER_FLAG | 7)).toBe(7);
        expect(maskClusterId(0x7fffffff)).toBe(0x7fffffff);
        expect(isRescuedClusterEntry(0)).toBe(false);
        expect(isRescuedClusterEntry(0x7fffffff)).toBe(false);
        // 阶段一命中 + 阶段二 null → 直接剔除（无补洞）
        const dropped = cullReferenceTwoPhase(clusters, params, { phase1, phase2: null });

        expect(dropped.selectedClusters).toBe(0);
        expect(dropped.phase2Rescued).toBe(0);
        expect(dropped.occlusionCulled).toBe(4);
        // 阶段一无效 → 与基线一致
        const invalid = cullReferenceTwoPhase(clusters, params, {
            phase1: { camera: hc, hiz: solid, valid: false },
            phase2: { camera: hc, hiz: solid, valid: true },
        });
        const base = cullReference(clusters, params);

        expect(invalid.phase1Tested).toBe(0);
        expect(Array.from(invalid.selected)).toEqual(Array.from(base.selected));
        // 空簇表
        const empty = cullReferenceTwoPhase(makeClusterTable([]), params, { phase1, phase2: null });

        expect(empty.selectedClusters).toBe(0);
        expect(empty.bucketCounts).toEqual([0, 0, 0, 0]);
        expect(empty.visibleTriangles).toBe(0);
        expect(empty.lodHistogram.every((n) => n === 0)).toBe(true);
    });
});

describe('@feng3d/virtual-mesh Visibility Buffer / 材质解析参考边界（#1065 Phase B）', () =>
{
    const cam = makeCameraMatrices(4);
    const channels = VIS_RESOLVED_FLOATS_PER_PIXEL;

    it('compareResolvedAttributes：长度不一致/零像素约束/容差边界/最大绝对差', () =>
    {
        expect(() => compareResolvedAttributes(new Float32Array(channels), new Float32Array(channels - 1), 1, 1)).toThrow(/长度不一致/);
        // 空像素（CPU 全 0）GPU 非 0 → zeroMismatchPixels 判失败
        const zeroCpu = new Float32Array(channels);
        const zeroGpu = new Float32Array(channels);

        zeroGpu[3] = 1;
        const zeroRes = compareResolvedAttributes(zeroCpu, zeroGpu, 1, 1);

        expect(zeroRes.pass).toBe(false);
        expect(zeroRes.zeroMismatchPixels).toBe(1);
        expect(zeroRes.comparedPixels).toBe(0);
        // 非空像素：容差内通过、超容差失败；maxAbsDiff 逐通道与总体
        const cpu = new Float32Array(channels * 2);
        const gpu = new Float32Array(channels * 2);

        cpu[0] = 1;
        gpu[0] = 1.005;
        cpu[channels + 2] = 2;
        gpu[channels + 2] = 2.02;
        const fail = compareResolvedAttributes(cpu, gpu, 2, 1, 0.01);

        expect(fail.comparedPixels).toBe(2);
        expect(fail.mismatchPixels).toBe(1);
        expect(fail.zeroMismatchPixels).toBe(0);
        expect(fail.maxAbsDiff[0]).toBeCloseTo(0.005, 6);
        expect(fail.maxAbsDiff[2]).toBeCloseTo(0.02, 6);
        expect(fail.maxAbsDiffOverall).toBeCloseTo(0.02, 6);
        expect(fail.pass).toBe(false);
        const pass = compareResolvedAttributes(cpu, gpu, 2, 1, 0.05);

        expect(pass.pass).toBe(true);
        expect(pass.mismatchPixels).toBe(0);
        // 一像素全 0（边界/空像素）与 GPU 完全一致 → 不计入 comparedPixels
        const mixedCpu = new Float32Array(channels * 2);
        const mixedGpu = new Float32Array(channels * 2);

        mixedCpu[0] = 3;
        mixedGpu[0] = 3;
        const mixed = compareResolvedAttributes(mixedCpu, mixedGpu, 2, 1, 1e-4);

        expect(mixed.pass).toBe(true);
        expect(mixed.comparedPixels).toBe(1);
    });

    it('rasterizeVisibilityReference：空场景/visId=0 跳过/越界深度与相机后方跳过；resolve 空 vis 缓冲', () =>
    {
        const baseScene: VisReferenceScene = {
            positions: new Float32Array([-0.5, -0.5, 0, 0.5, -0.5, 0, 0, 0.5, 0]),
            normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
            cavities: new Float32Array([0, 0, 0]),
            indices: new Uint32Array([0, 1, 2]),
            triangleClusterIds: new Uint32Array([1]),
            triangleTriIndices: new Uint32Array([2]),
        };
        // 空场景
        const empty = rasterizeVisibilityReference({ ...baseScene, indices: new Uint32Array(0) }, 8, 8, cam.viewProj);

        expect(empty.every((v) => v === 0)).toBe(true);
        // 空三角形仍输出 r32uint 缓冲且 tile 全空
        const clsEmpty = classifyVisibilityTiles(empty, 8, 8);

        expect(clsEmpty.tileWords.length).toBe(1);
        expect(clsEmpty.emptyTiles).toBe(1);
        expect(clsEmpty.nonEmptyTiles).toBe(0);
        expect(clsEmpty.coveredPixels).toBe(0);
        expect(clsEmpty.emptyPixels).toBe(64);
        const geo = { vertexPos: new Float32Array(0), vertexNormal: new Uint32Array(0), indices: new Uint32Array(0), clusterWords: new Uint32Array(0) } as unknown as VisResolveGeometry;
        const resolvedEmpty = resolveVisibilityReference(empty, clsEmpty.tileWords, clsEmpty, geo);

        expect(resolvedEmpty.every((v) => v === 0)).toBe(true);
        // 正常三角形：命中像素写 encodeVisId(1,2)
        const vis = rasterizeVisibilityReference(baseScene, 16, 16, cam.viewProj);
        const expected = encodeVisId(1, 2);

        expect(expected).not.toBe(0);
        expect(vis.some((v) => v === expected)).toBe(true);
        // visId=0（非法 clusterId 回绕为 0）按规范跳过 → 全 0
        expect(encodeVisId(0xfffff, 0)).toBe(0);
        const zeroVisId = rasterizeVisibilityReference(
            { ...baseScene, triangleClusterIds: new Uint32Array([0xfffff]), triangleTriIndices: new Uint32Array([0]) },
            16,
            16,
            cam.viewProj,
        );

        expect(zeroVisId.every((v) => v === 0)).toBe(true);
        // 相机后方/退化三角形跳过
        const behind = rasterizeVisibilityReference(
            {
                ...baseScene,
                positions: new Float32Array([-0.5, -0.5, 10, 0.5, -0.5, 10, 0, 0.5, 10]),
            },
            8,
            8,
            cam.viewProj,
        );

        expect(behind.every((v) => v === 0)).toBe(true);
        const collinear = rasterizeVisibilityReference(
            {
                ...baseScene,
                positions: new Float32Array([0, 0, 0, 0, 0, -1, 0, 0, -2]),
            },
            8,
            8,
            cam.viewProj,
        );

        expect(collinear.every((v) => v === 0)).toBe(true);
        // 非法尺寸钳制为 1×1（不崩溃）
        const tiny = rasterizeVisibilityReference(baseScene, 0, 0, cam.viewProj);

        expect(tiny.length).toBe(1);
    });
});

describe('@feng3d/virtual-mesh 移动端兼容评估汇总边界（#1065 Phase B）', () =>
{
    it('reduced storage 上限判 fail；支持特性/高上限时主要检查为 pass（Android 仍 warn）', () =>
    {
        const lowStorage = assessMobileCompatibility({ limits: { maxStorageBuffersPerShaderStage: 2, maxStorageBufferBindingSize: 16 } });

        expect(lowStorage.fail).toBeGreaterThanOrEqual(1);
        expect(lowStorage.overall).toBe('fail');
        expect(lowStorage.checks.find((c) => c.id === 'storage-buffers-per-stage')?.status).toBe('fail');
        const best = assessMobileCompatibility({
            features: ['bgra8unorm-storage', 'timestamp-query'],
            limits: { maxStorageBuffersPerShaderStage: 8, maxStorageBufferBindingSize: 512 * 1024 * 1024, maxBufferSize: 512 * 1024 * 1024 },
            sourceTriangles: 1000,
            geometryBytes: 1024,
            streaming: true,
            occlusionCulling: true,
            visibilityBuffer: true,
        });

        expect(best.fail).toBe(0);
        expect(best.overall).toBe('warn');
        expect(best.checks.find((c) => c.id === 'canvas-bgra8unorm-storage')?.status).toBe('pass');
        expect(best.checks.find((c) => c.id === 'timestamp-query-optional')?.status).toBe('pass');
        expect(best.checks.find((c) => c.id === 'storage-binding-size')?.status).toBe('pass');
        // 几何缓冲超 maxBufferSize 但未超 binding 上限 → warn
        const overBuffer = assessMobileCompatibility({
            limits: { maxStorageBuffersPerShaderStage: 8, maxStorageBufferBindingSize: 2 * 1024 * 1024, maxBufferSize: 1024 * 1024 },
            geometryBytes: 1.5 * 1024 * 1024,
        });

        expect(overBuffer.fail).toBe(0);
        expect(overBuffer.checks.find((c) => c.id === 'storage-binding-size')?.status).toBe('warn');
        // 10M+ 且非流式 → 内存风险 warn
        const huge = assessMobileCompatibility({ sourceTriangles: 10_000_000, streaming: false });

        expect(huge.checks.find((c) => c.id === 'cpu-decode-memory')?.status).toBe('warn');
    });
});
