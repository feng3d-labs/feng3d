import { describe, expect, it } from 'vitest';
import { createVirtualMeshScene, debugModeToNumber, VIRTUAL_MESH_DEBUG_MODES } from '../src/data/VirtualMeshScene';
import {
    buildIndirectDrawArgs,
    computeCpuBucketLayout,
    cullReference,
    extractFrustumPlanes,
    verifySelection,
    type VmCpuCullResult,
} from '../src/logic/VirtualMeshCpuReference';
import { makeCameraParams, makeChainTable, makeClusterTable, packCone } from './helpers/cpuFixtures';

function verifyCpuSelectionAgainstGpu(cpu: VmCpuCullResult, clusters: Parameters<typeof verifySelection>[3])
{
    const gpuSelected = new Uint32Array(clusters.count);
    let cursor = 0;

    for (let b = 0; b < 4; b++)
    {
        for (let i = 0; i < cpu.bucketCounts[b]; i++)
        {
            gpuSelected[cpu.bucketBases[b] + i] = cpu.selected[cursor++];
        }
    }

    return verifySelection(cpu.bucketCounts, gpuSelected, cpu.bucketBases, clusters, cpu);
}

describe('@feng3d/virtual-mesh CPU 参考选层/剔除/indirect 不变量（#1065 Phase A）', () =>
{
    it('阈值链（3 层 DAG）：近细远粗且任一距离/阈值下父子恰选一层', () =>
    {
        const table = makeChainTable();
        const cases: { distance: number; threshold: number; expectCluster: number; expectLod: number; expectTriangles: number; expectBucket: [number, number, number, number] }[] = [
            { distance: 5, threshold: 1, expectCluster: 0, expectLod: 0, expectTriangles: 12, expectBucket: [1, 0, 0, 0] },
            { distance: 100, threshold: 1, expectCluster: 1, expectLod: 1, expectTriangles: 60, expectBucket: [0, 1, 0, 0] },
            { distance: 400, threshold: 1, expectCluster: 2, expectLod: 2, expectTriangles: 100, expectBucket: [0, 0, 1, 0] },
            // 阈值切换点：px(E0)≈12.500000007、px(E1)≈63.82978739（d=5，球半径以 float32 存储，
            // 取 12.4/12.6、63.8/64 避免二进制浮点边界歧义）；<= 判定为父门剔除（切换更粗层）
            { distance: 5, threshold: 12.4, expectCluster: 0, expectLod: 0, expectTriangles: 12, expectBucket: [1, 0, 0, 0] },
            { distance: 5, threshold: 12.6, expectCluster: 1, expectLod: 1, expectTriangles: 60, expectBucket: [0, 1, 0, 0] },
            { distance: 5, threshold: 63.8, expectCluster: 1, expectLod: 1, expectTriangles: 60, expectBucket: [0, 1, 0, 0] },
            { distance: 5, threshold: 64, expectCluster: 2, expectLod: 2, expectTriangles: 100, expectBucket: [0, 0, 1, 0] },
            { distance: 5, threshold: 1e9, expectCluster: 2, expectLod: 2, expectTriangles: 100, expectBucket: [0, 0, 1, 0] },
        ];

        for (const tc of cases)
        {
            const params = makeCameraParams(tc.distance, { errorThresholdPx: tc.threshold, frustumEnabled: false });
            const cpu = cullReference(table, params);

            expect(cpu.selectedClusters, `d=${tc.distance} τ=${tc.threshold}`).toBe(1);
            expect(cpu.selected[0], `d=${tc.distance} τ=${tc.threshold}`).toBe(tc.expectCluster);
            expect(cpu.bucketCounts).toEqual(tc.expectBucket);
            expect(cpu.visibleTriangles).toBe(tc.expectTriangles);
            expect(cpu.lodHistogram[tc.expectLod]).toBe(1);
            expect(cpu.bucketBases).toEqual(computeCpuBucketLayout(table.triCount).bases);
            const verification = verifyCpuSelectionAgainstGpu(cpu, table);

            expect(verification.pass, `d=${tc.distance} τ=${tc.threshold}`).toBe(true);
            expect(verification.parentChildConflicts).toBe(0);
        }

        // 阈值增大 → 选中 LOD 非递减（细 → 粗）
        const thresholds = [0.1, 1, 12.4, 12.6, 20, 63.8, 64, 100, 1e6];
        let lastLod = -Infinity;

        for (const threshold of thresholds)
        {
            const cpu = cullReference(table, makeCameraParams(5, { errorThresholdPx: threshold, frustumEnabled: false }));

            expect(cpu.selectedClusters).toBe(1);
            const selectedLod = table.lod[cpu.selected[0]];

            expect(selectedLod).toBeGreaterThanOrEqual(lastLod);
            lastLod = selectedLod;
        }
        expect(lastLod).toBe(2);

        // 距离增大（投影误差减小）→ 选中 LOD 非递减（近细远粗）
        const distances = [5, 30, 60.2, 60.5, 61, 150, 300.2, 301, 400, 800];
        let prevLod = -Infinity;

        for (const distance of distances)
        {
            const cpu = cullReference(table, makeCameraParams(distance, { errorThresholdPx: 1, frustumEnabled: false }));

            expect(cpu.selectedClusters, `d=${distance}`).toBe(1);
            const lod = table.lod[cpu.selected[0]];

            expect(lod, `d=${distance}`).toBeGreaterThanOrEqual(prevLod);
            prevLod = lod;
            expect(verifyCpuSelectionAgainstGpu(cpu, table).pass).toBe(true);
        }
        expect(prevLod).toBe(2);
    });

    it('剔除计数分解：父门剔除 / 自身细分剔除 / 视锥 / 背面分别累加且不重复选中', () =>
    {
        const table = makeChainTable();

        // 近景：叶被选中，中/根各因“自身误差 > 阈值且存在子组”被剔
        const near = cullReference(table, makeCameraParams(5, { errorThresholdPx: 1, frustumEnabled: false }));

        expect(near.parentGateCulled).toBe(0);
        expect(near.ownFinerCulled).toBe(2);
        expect(near.frustumCulled).toBe(0);
        expect(near.backfaceCulled).toBe(0);
        expect(near.selectedClusters + near.parentGateCulled + near.ownFinerCulled + near.frustumCulled + near.backfaceCulled).toBe(table.count);

        // 中景：叶被父门剔除，根被自身细分剔除，中选中
        const mid = cullReference(table, makeCameraParams(100, { errorThresholdPx: 1, frustumEnabled: false }));

        expect(mid.parentGateCulled).toBe(1);
        expect(mid.ownFinerCulled).toBe(1);
        expect(mid.selected).toEqual(new Uint32Array([1]));

        // 远景：叶与中均被父门剔除，根选中
        const far = cullReference(table, makeCameraParams(400, { errorThresholdPx: 1, frustumEnabled: false }));

        expect(far.parentGateCulled).toBe(2);
        expect(far.ownFinerCulled).toBe(0);
        expect(far.selected).toEqual(new Uint32Array([2]));
    });

    it('视锥剔除：球心在视锥外/远平面外被剔除；部分相交不剔除；关闭视锥后不被剔除', () =>
    {
        const makeSingle = (center: [number, number, number], radius: number) => makeClusterTable([{
            cullSphere: [center[0], center[1], center[2], radius],
            ownSphere: [center[0], center[1], center[2], radius],
            parentSphere: [center[0], center[1], center[2], radius],
            ownError: -1,
            parentError: 1e30,
            triCount: 12,
            lod: 0,
            groupId: 0,
        }]);

        // 视锥平面单位法线
        const params = makeCameraParams(4);
        const planes = extractFrustumPlanes(params.viewProj);

        expect(planes.length).toBe(24);
        for (let i = 0; i < 6; i++)
        {
            const len = Math.hypot(planes[i * 4], planes[i * 4 + 1], planes[i * 4 + 2]);

            expect(len).toBeGreaterThan(0.999);
            expect(len).toBeLessThan(1.001);
        }

        // 侧向远离视锥
        const outside = cullReference(makeSingle([100, 0, 0], 0.5), params);

        expect(outside.frustumCulled).toBe(1);
        expect(outside.selectedClusters).toBe(0);

        // 球体足够大与视锥相交 → 保守不剔除
        const intersect = cullReference(makeSingle([10, 0, 0], 12), params);

        expect(intersect.frustumCulled).toBe(0);
        expect(intersect.selectedClusters).toBe(1);

        // 关闭视锥剔除 → 即使远离视锥也选中
        const disabled = cullReference(makeSingle([100, 0, 0], 0.5), makeCameraParams(4, { frustumEnabled: false }));

        expect(disabled.frustumCulled).toBe(0);
        expect(disabled.selectedClusters).toBe(1);

        // 超出远平面（far=100，相机 z=4，看向 -Z → far 平面 z=-96）
        const beyondFar = cullReference(makeSingle([0, 0, -200], 0.5), params);

        expect(beyondFar.frustumCulled).toBe(1);
        expect(beyondFar.selectedClusters).toBe(0);

        // 相机后方
        const behind = cullReference(makeSingle([0, 0, 10], 0.5), params);

        expect(behind.frustumCulled).toBe(1);
        expect(behind.selectedClusters).toBe(0);
    });

    it('法线锥背面剔除：朝向背面的锥被剔除；cutoff=127 禁用；半径包住相机不剔除；开关可关闭', () =>
    {
        const makeCone = (conePacked: number, radius = 0.2) => makeClusterTable([{
            cullSphere: [0, 0, 0, radius],
            ownSphere: [0, 0, 0, radius],
            parentSphere: [0, 0, 0, radius],
            ownError: -1,
            parentError: 1e30,
            conePacked,
            triCount: 12,
            lod: 0,
            groupId: 0,
        }]);

        // 锥轴指向 -Z（背离相机 +Z），半角 0.2 → 剔除
        const awayCone = packCone([0, 0, -1], 0.2);
        const base = makeCameraParams(4, { frustumEnabled: false, backfaceEnabled: true });
        const culled = cullReference(makeCone(awayCone), base);

        expect(culled.backfaceCulled).toBe(1);
        expect(culled.selectedClusters).toBe(0);

        // 关闭背面剔除
        const off = cullReference(makeCone(awayCone), makeCameraParams(4, { frustumEnabled: false, backfaceEnabled: false }));

        expect(off.backfaceCulled).toBe(0);
        expect(off.selectedClusters).toBe(1);

        // cutoff=1.0（snorm8 127 → unpack 1.0 >= 0.99）禁用背面剔除
        const disabledCone = packCone([0, 0, -1], 1.0);

        expect((disabledCone >>> 24) & 0xff).toBe(127);
        expect(cullReference(makeCone(disabledCone), base).backfaceCulled).toBe(0);
        expect(cullReference(makeCone(disabledCone), base).selectedClusters).toBe(1);

        // 锥轴指向 +Z（朝向相机）→ 不剔除
        const towardCone = packCone([0, 0, 1], 0.2);

        expect(cullReference(makeCone(towardCone), base).backfaceCulled).toBe(0);
        expect(cullReference(makeCone(towardCone), base).selectedClusters).toBe(1);

        // 半径足够大包住相机位置 → 保守不剔除
        const big = cullReference(makeCone(awayCone, 10), base);

        expect(big.backfaceCulled).toBe(0);
        expect(big.selectedClusters).toBe(1);

        // 高 cutoff（半角接近 90°，但 < 0.99）更保守：验证不崩溃且计数守恒
        const wide = cullReference(makeCone(packCone([0, 0, -1], 0.9)), base);

        expect(wide.selectedClusters + wide.backfaceCulled).toBe(1);
    });

    it('模型尺度 0.1× / 1× / 10×：归一化相机距离下选层结果完全一致', () =>
    {
        const table = makeChainTable();
        const scales = [0.1, 1, 10];
        const distances = [5, 100, 400];

        for (const distance of distances)
        {
            let referenceSelected: number[] | null = null;
            let referenceBucket: readonly number[] | null = null;

            for (const scale of scales)
            {
                const params = makeCameraParams(distance * scale, { modelScale: scale, errorThresholdPx: 1, frustumEnabled: false });
                const cpu = cullReference(table, params);

                expect(cpu.selectedClusters, `d=${distance} scale=${scale}`).toBe(1);
                if (referenceSelected === null)
                {
                    referenceSelected = Array.from(cpu.selected);
                    referenceBucket = cpu.bucketCounts;
                }
                else
                {
                    expect(Array.from(cpu.selected), `d=${distance} scale=${scale}`).toEqual(referenceSelected);
                    expect(cpu.bucketCounts, `d=${distance} scale=${scale}`).toEqual(referenceBucket);
                }
            }
        }
        // 尺度不影响阈值切换点：d=5*scale 选叶、100*scale 选中、400*scale 选根
        for (const scale of scales)
        {
            expect(cullReference(table, makeCameraParams(5 * scale, { modelScale: scale, errorThresholdPx: 1, frustumEnabled: false })).selected[0]).toBe(0);
            expect(cullReference(table, makeCameraParams(100 * scale, { modelScale: scale, errorThresholdPx: 1, frustumEnabled: false })).selected[0]).toBe(1);
            expect(cullReference(table, makeCameraParams(400 * scale, { modelScale: scale, errorThresholdPx: 1, frustumEnabled: false })).selected[0]).toBe(2);
        }
    });

    it('非法/极端输入：负阈值、modelScale=0/负、projScale=0、NaN 阈值、极端坐标不崩溃', () =>
    {
        const table = makeChainTable();
        // 负阈值：所有 parent gate 阈值判定不成立（<= 负数），仅叶子可被选中
        const negThreshold = cullReference(table, makeCameraParams(5, { errorThresholdPx: -1, frustumEnabled: false }));

        expect(negThreshold.selectedClusters).toBe(1);
        expect(negThreshold.selected[0]).toBe(0);
        expect(negThreshold.parentGateCulled).toBe(0);
        expect(negThreshold.ownFinerCulled).toBe(2);

        // modelScale=0：投影误差为 0 <= 阈值 → 全部父门剔除
        const zeroScale = cullReference(table, makeCameraParams(5, { modelScale: 0, frustumEnabled: false }));

        expect(zeroScale.selectedClusters).toBe(0);
        expect(zeroScale.parentGateCulled).toBe(table.count);

        // modelScale<0：err 被 max(err,0) 钳制为 0，同样全部父门剔除，不崩
        const negScale = cullReference(table, makeCameraParams(5, { modelScale: -1, frustumEnabled: false }));

        expect(negScale.selectedClusters).toBe(0);
        expect(negScale.parentGateCulled).toBe(table.count);

        // projScale=0：误差投影为 0
        const zeroProj = cullReference(table, makeCameraParams(5, { projScale: 0, frustumEnabled: false }));

        expect(zeroProj.selectedClusters).toBe(0);

        // NaN 阈值：比较全为 false → 不抛异常；计数与选中集合守恒（文档：公式不 sanitize 非法参数）
        let nanRes: VmCpuCullResult | null = null;

        expect(() =>
        {
            nanRes = cullReference(table, makeCameraParams(5, { errorThresholdPx: Number.NaN, frustumEnabled: false }));
        }).not.toThrow();
        expect(nanRes!.selectedClusters).toBe(nanRes!.selected.length);
        expect(nanRes!.bucketCounts.reduce((a, b) => a + b, 0)).toBe(nanRes!.selectedClusters);
        expect(nanRes!.selectedClusters).toBeLessThanOrEqual(table.count);

        // 极端坐标（极小 / 极大 / 零半径）：有限结果且不抛
        for (const center of [[1e-30, 0, 0], [1e30, 0, 0], [0, 0, 0]] as [number, number, number][])
        {
            const extreme = makeClusterTable([{
                cullSphere: [center[0], center[1], center[2], 0],
                ownSphere: [center[0], center[1], center[2], 0],
                parentSphere: [center[0], center[1], center[2], 0],
                ownError: -1,
                parentError: 1e30,
                triCount: 12,
                lod: 0,
                groupId: 0,
            }]);
            const res = cullReference(extreme, makeCameraParams(4, { frustumEnabled: false }));

            expect(res.selectedClusters).toBeGreaterThanOrEqual(0);
            expect(res.selectedClusters).toBeLessThanOrEqual(1);
            expect(Number.isFinite(res.visibleTriangles)).toBe(true);
        }
    });

    it('verifySelection：集合一致通过；missing/extra/bucketCountMismatch/父子冲突分别可复现', () =>
    {
        const table = makeChainTable();
        const cpuNear = cullReference(table, makeCameraParams(5, { errorThresholdPx: 1, frustumEnabled: false }));
        const bases = cpuNear.bucketBases;
        const gpuBuf = new Uint32Array(table.count);

        gpuBuf[bases[0]] = cpuNear.selected[0];
        const ok = verifySelection(cpuNear.bucketCounts, gpuBuf, bases, table, cpuNear);

        expect(ok.pass).toBe(true);
        expect(ok.missing).toBe(0);
        expect(ok.extra).toBe(0);
        expect(ok.bucketCountMismatch).toBe(0);
        expect(ok.parentChildConflicts).toBe(0);
        expect(ok.gpuSelected).toBe(1);
        expect(ok.cpuSelected).toBe(1);

        // missing + extra：GPU 选了另一个簇
        const wrongBuf = new Uint32Array(table.count);

        wrongBuf[bases[0]] = 1;
        const wrong = verifySelection(cpuNear.bucketCounts, wrongBuf, bases, table, cpuNear);

        expect(wrong.pass).toBe(false);
        expect(wrong.missing).toBe(1);
        expect(wrong.extra).toBe(1);

        // GPU 桶计数为 0（gpuTotal != cpuSelected，桶计数不匹配）
        const empty = verifySelection([0, 0, 0, 0], new Uint32Array(table.count), bases, table, cpuNear);

        expect(empty.pass).toBe(false);
        expect(empty.missing).toBe(1);
        expect(empty.gpuSelected).toBe(0);
        expect(empty.bucketCountMismatch).toBeGreaterThanOrEqual(1);

        // 集合相同但桶位不同 → bucketCountMismatch（2 个桶不一致）
        const moved = new Uint32Array(table.count);

        moved[bases[1]] = cpuNear.selected[0];
        const movedRes = verifySelection([0, 1, 0, 0], moved, bases, table, cpuNear);

        expect(movedRes.missing).toBe(0);
        expect(movedRes.extra).toBe(0);
        expect(movedRes.bucketCountMismatch).toBe(2);
        expect(movedRes.pass).toBe(false);

        // 父子同时选中 → parentChildConflicts > 0（构造 CPU/GPU 都包含 mid(1) 与 leaf(0)）
        const cpuConflict = {
            ...cpuNear,
            bucketCounts: [1, 1, 0, 0] as [number, number, number, number],
            selectedClusters: 2,
            selected: new Uint32Array([0, 1]),
            bucketBases: [0, 1, 2, 3] as [number, number, number, number],
            bucketCaps: [1, 1, 1, 0] as [number, number, number, number],
        } as VmCpuCullResult;
        const conflictBuf = new Uint32Array(table.count);

        conflictBuf[0] = 0;
        conflictBuf[1] = 1;
        const conflict = verifySelection([1, 1, 0, 0], conflictBuf, [0, 1, 2, 3], table, cpuConflict);

        expect(conflict.pass).toBe(false);
        expect(conflict.parentChildConflicts).toBe(1);
        expect(conflict.conflictSamples.length).toBe(1);
        expect(conflict.conflictSamples[0]).toContain('cluster 1');
        expect(conflict.missing).toBe(0);
        expect(conflict.extra).toBe(0);
    });

    it('空表与多簇分桶布局：cullReference 选中顺序按桶连续、每桶不超 cap', () =>
    {
        const table = makeClusterTable([
            { ownSphere: [0, 0, 0, 1], parentSphere: [0, 0, 0, 1], ownError: -1, parentError: 1e30, triCount: 12, lod: 0, groupId: 0 },
            { ownSphere: [0, 0, 0, 1], parentSphere: [0, 0, 0, 1], ownError: -1, parentError: 1e30, triCount: 60, lod: 0, groupId: 1 },
            { ownSphere: [0, 0, 0, 1], parentSphere: [0, 0, 0, 1], ownError: -1, parentError: 1e30, triCount: 100, lod: 0, groupId: 2 },
            { ownSphere: [0, 0, 0, 1], parentSphere: [0, 0, 0, 1], ownError: -1, parentError: 1e30, triCount: 128, lod: 0, groupId: 3 },
            { ownSphere: [0, 0, 0, 1], parentSphere: [0, 0, 0, 1], ownError: -1, parentError: 1e30, triCount: 49, lod: 0, groupId: 4 },
        ]);
        const cpu = cullReference(table, makeCameraParams(4));

        expect(cpu.bucketCounts).toEqual([1, 2, 1, 1]);
        expect(cpu.bucketCaps).toEqual([1, 2, 1, 1]);
        expect(cpu.bucketBases).toEqual([0, 1, 3, 4]);
        expect(Array.from(cpu.selected)).toEqual([0, 1, 4, 2, 3]);
        expect(cpu.selectedClusters).toBe(5);
        expect(cpu.visibleTriangles).toBe(12 + 60 + 100 + 128 + 49);
        expect(cpu.lodHistogram[0]).toBe(5);
        expect(verifyCpuSelectionAgainstGpu(cpu, table).pass).toBe(true);

        // 空表
        const emptyTable = makeClusterTable([]);
        const empty = cullReference(emptyTable, makeCameraParams(4));

        expect(empty.selectedClusters).toBe(0);
        expect(empty.bucketCounts).toEqual([0, 0, 0, 0]);
        expect(empty.selected.length).toBe(0);

        // LOD 超出直方图 16 桶（边界保护：不写入越界索引）
        const highLodTable = makeClusterTable([
            { ownSphere: [0, 0, 0, 1], parentSphere: [0, 0, 0, 1], ownError: -1, parentError: 1e30, triCount: 12, lod: 20, groupId: 0 },
        ]);
        const highLod = cullReference(highLodTable, makeCameraParams(4));

        expect(highLod.selectedClusters).toBe(1);
        expect(highLod.lodHistogram.length).toBe(16);
        expect(highLod.lodHistogram.every((n) => n === 0)).toBe(true);

        // 校验辅助：间接参数与桶布局一致（每桶 instanceCount == 桶计数）
        const args = buildIndirectDrawArgs(cpu.bucketCounts);

        for (let b = 0; b < 4; b++) expect(args[b * 5 + 1]).toBe(cpu.bucketCounts[b]);
    });

    it('场景纯数据默认值与调试模式映射（空/非法输入边界）', () =>
    {
        const scene = createVirtualMeshScene({ assetUrl: '/a.vgm' });

        expect(scene.__type__).toBe('VirtualMeshScene');
        expect(scene.errorThresholdPx).toBe(1);
        expect(scene.modelScale).toBe(1);
        expect(scene.debugMode).toBe('shaded');
        expect(scene.mode).toBe('virtual');
        expect(scene.frustumCulling).toBe(true);
        expect(scene.backfaceCulling).toBe(true);
        expect(scene.revision).toBe(0);

        const custom = createVirtualMeshScene({
            assetUrl: '/b.vgm',
            errorThresholdPx: 0.25,
            modelScale: 10,
            debugMode: 'wireframe',
            mode: 'static',
            frustumCulling: false,
            backfaceCulling: false,
            revision: 7,
        });

        expect(custom.errorThresholdPx).toBe(0.25);
        expect(custom.modelScale).toBe(10);
        expect(custom.mode).toBe('static');
        expect(custom.revision).toBe(7);

        expect(VIRTUAL_MESH_DEBUG_MODES.length).toBe(10);
        VIRTUAL_MESH_DEBUG_MODES.forEach((mode, i) => expect(debugModeToNumber(mode)).toBe(i));
        expect(debugModeToNumber('unknown' as never)).toBe(0);
        // #1061 Phase A 新增开关默认值
        expect(scene.occlusionCulling).toBe(true);
        expect(scene.visibilityBuffer).toBe(false);
        expect(scene.materialCount).toBe(1);
        expect(debugModeToNumber('occlusion')).toBe(6);
        expect(debugModeToNumber('hiz')).toBe(7);
        expect(debugModeToNumber('visbuffer')).toBe(8);
        expect(debugModeToNumber('tiles')).toBe(9);
    });
});
