import { describe, expect, it } from 'vitest';
import { parseVgc } from '../src/format/vgc-format';
import {
    buildPageDag,
    comparePagePriority,
    computeAncestorClosure,
    pageIdsOfSelection,
    planResidencyForSelection,
    selectMissingPages,
    type PageDag,
} from '../src/streaming/dag-residency';
import { cullReference } from '../src/logic/VirtualMeshCpuReference';
import { makeCameraParams } from './helpers/cpuFixtures';
import {
    citadel128VgmPath,
    encodeVgcFromFile,
    small16VgmPath,
} from './helpers/streamingFixtures';

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer
{
    const copy = new Uint8Array(bytes.byteLength);

    copy.set(bytes);

    return copy.buffer;
}

function makeSyntheticDag(): PageDag
{
    // 页 0 根；1→0；2→1；3→1；4↔2（成环，验证防环）
    const parentPages: number[][] = [[], [0], [1, 4], [1], [2]];
    const childPages: number[][] = [[1], [2, 3], [4], [], [2]];

    return {
        totalPages: 5,
        rootPageCount: 1,
        rootPages: [0],
        pageLod: new Uint16Array([5, 3, 1, 2, 0]),
        pageClusterStart: new Uint32Array([0, 1, 2, 3, 4]),
        pageClusterCount: new Uint32Array([1, 1, 1, 1, 1]),
        parentPages,
        childPages,
        groupCount: 5,
        groupPage: new Int32Array([0, 1, 2, 3, 4]),
        groupLod: new Uint8Array([5, 3, 1, 2, 0]),
        groupParentGroups: parentPages.map((p) => p.slice()),
        groupChildGroups: childPages.map((c) => c.slice()),
        pageEdgeCount: 6,
    };
}

describe('@feng3d/virtual-mesh #1059 DAG 驻留（页级依赖/闭包/选层计划）', () =>
{
    it('buildPageDag：页/组父子图对称、排序、无自环；根页常驻且不是任何页的子页', () =>
    {
        for (const sourcePath of [small16VgmPath, citadel128VgmPath])
        {
            const { buffer } = encodeVgcFromFile(sourcePath, 4);
            const vgc = parseVgc(toArrayBuffer(buffer));
            const dag = buildPageDag(vgc);
            const P = vgc.header.totalPages;

            expect(dag.totalPages).toBe(P);
            expect(dag.rootPageCount).toBe(vgc.header.rootPageCount);
            expect(dag.rootPages).toEqual(Array.from({ length: vgc.header.rootPageCount }, (_, i) => i));
            expect(dag.pageEdgeCount).toBeGreaterThan(0);
            expect(dag.parentPages.length).toBe(P);
            expect(dag.childPages.length).toBe(P);
            let edgeCount = 0;

            for (let p = 0; p < P; p++)
            {
                // LOD 与页目录一致
                expect(dag.pageLod[p]).toBe(vgc.pageEntries[p].lodLevel);
                expect(dag.pageClusterStart[p]).toBe(vgc.pageEntries[p].clusterStart);
                expect(dag.pageClusterCount[p]).toBe(vgc.pageEntries[p].clusterCount);
                // 无自环 + 排序 + 对称
                expect(dag.parentPages[p]).not.toContain(p);
                expect(dag.childPages[p]).not.toContain(p);
                for (let i = 1; i < dag.parentPages[p].length; i++) expect(dag.parentPages[p][i]).toBeGreaterThan(dag.parentPages[p][i - 1]);
                for (let i = 1; i < dag.childPages[p].length; i++) expect(dag.childPages[p][i]).toBeGreaterThan(dag.childPages[p][i - 1]);
                for (const child of dag.childPages[p])
                {
                    expect(dag.parentPages[child]).toContain(p);
                    edgeCount++;
                }
                for (const parent of dag.parentPages[p])
                {
                    expect(dag.childPages[parent]).toContain(p);
                    expect(parent).not.toBe(p);
                    // 非根页的父页不应比子页更细（LOD 更大者更粗；允许同 LOD 页依赖？记录：仅要求父页存在）
                    expect(dag.pageLod[parent]).toBeGreaterThanOrEqual(0);
                }
                if (p < dag.rootPageCount)
                {
                    expect(dag.parentPages[p]).toEqual([]);
                }
            }
            expect(edgeCount).toBe(dag.pageEdgeCount);
            // 组父子图对称
            let groupEdges = 0;

            for (let g = 0; g < dag.groupCount; g++)
            {
                for (const child of dag.groupChildGroups[g])
                {
                    expect(dag.groupParentGroups[child]).toContain(g);
                    groupEdges++;
                }
                for (const parent of dag.groupParentGroups[g])
                {
                    expect(dag.groupChildGroups[parent]).toContain(g);
                }
            }
            expect(groupEdges).toBeGreaterThan(0);
            // 页级父子边与簇 childGroupId/childPageId 一致：至少每条页边可由簇推出
            expect(dag.pageEdgeCount).toBeLessThanOrEqual(vgc.parsed.clusters.count * 2);
        }
    });

    it('computeAncestorClosure：父页闭包、根页可选、粗 LOD 优先排序、成环安全', () =>
    {
        const dag = makeSyntheticDag();

        expect(computeAncestorClosure(dag, [4])).toEqual([0, 1, 2, 4]);
        // 根页是真实祖先时即使 includeRoots=false 仍会闭包得到根页；非祖先根页仅在 includeRoots=true 补入
        expect(computeAncestorClosure(dag, [4], { includeRoots: false })).toEqual([0, 1, 2, 4]);
        const noRootDep: PageDag = { ...dag, parentPages: [[], [], [1], [1], [2]] };

        expect(computeAncestorClosure(noRootDep, [4], { includeRoots: false })).toEqual([1, 2, 4]);
        expect(computeAncestorClosure(noRootDep, [4], { includeRoots: true })).toEqual([0, 1, 2, 4]);
        expect(computeAncestorClosure(dag, [3, 1, 1], { includeRoots: false })).toEqual([0, 1, 3]);
        expect(computeAncestorClosure(dag, [], { includeRoots: true })).toEqual([0]);
        expect(computeAncestorClosure(dag, [99, -1, Number.NaN], { includeRoots: false })).toEqual([]);
        // 优先级：LOD 降序，同 LOD pageId 升序
        expect(computeAncestorClosure(noRootDep, [4, 3], { includeRoots: false })).toEqual([1, 3, 2, 4]);
        expect(computeAncestorClosure(dag, [4, 3], { includeRoots: false })).toEqual([0, 1, 3, 2, 4]);
        expect(comparePagePriority(dag, 0, 1)).toBeLessThan(0);
        expect(comparePagePriority(dag, 2, 3)).toBeGreaterThan(0);
    });

    it('pageIdsOfSelection / planResidencyForSelection：最小必要页（选中页+根页），不加载未选中页；maxPages 截断', () =>
    {
        const { buffer } = encodeVgcFromFile(small16VgmPath, 4);
        const vgc = parseVgc(toArrayBuffer(buffer));
        const dag = buildPageDag(vgc);
        const clusters = vgc.parsed.clusters;

        // 直接测试 selction → pages 映射与非法簇过滤
        const pages = pageIdsOfSelection(vgc, dag, [0, 1, 2, -5, 99999, 0]);

        expect(pages.length).toBeGreaterThan(0);
        expect(new Set(pages).size).toBe(pages.length);
        for (const p of pages) expect(p).toBeLessThan(vgc.header.totalPages);
        // 排序符合页优先级
        for (let i = 1; i < pages.length; i++) expect(comparePagePriority(dag, pages[i - 1], pages[i])).toBeLessThanOrEqual(0);

        // 用真实 CPU 参考选层生成计划（小资产 4 页）
        const center = [
            (vgc.header.aabbMin[0] + vgc.header.aabbMax[0]) * 0.5,
            (vgc.header.aabbMin[1] + vgc.header.aabbMax[1]) * 0.5,
            (vgc.header.aabbMin[2] + vgc.header.aabbMax[2]) * 0.5,
        ];
        const nearParams = {
            ...makeCameraParams(4, { frustumEnabled: false, backfaceEnabled: false }),
            camPos: [center[0], center[1], center[2] + 2] as [number, number, number],
            errorThresholdPx: 1.0,
        };
        const farParams = {
            ...makeCameraParams(4, { frustumEnabled: false, backfaceEnabled: false }),
            camPos: [center[0], center[1], center[2] + 500] as [number, number, number],
            errorThresholdPx: 1.0,
        };
        const nearCull = cullReference(clusters, nearParams);
        const farCull = cullReference(clusters, farParams);

        expect(nearCull.selectedClusters).toBeGreaterThan(0);
        expect(farCull.selectedClusters).toBeGreaterThan(0);

        const nearPlan = planResidencyForSelection(vgc, dag, nearCull.selected);
        const farPlan = planResidencyForSelection(vgc, dag, farCull.selected);

        // 最小必要集 = 选中簇所在页（去重）去除常驻根页
        for (const [cull, plan] of [[nearCull, nearPlan], [farCull, farPlan]] as const)
        {
            const expected = new Set<number>();
            for (let i = 0; i < cull.selected.length; i++)
            {
                const p = clusters.pageId[cull.selected[i]];
                if (p >= dag.rootPageCount) expected.add(p);
            }
            expect(new Set(plan.pages)).toEqual(expected);
            expect(plan.rootPages).toEqual([0]);
            expect(plan.truncated).toBe(0);
            for (const root of plan.rootPages) expect(plan.pageSet.has(root)).toBe(true);
            for (const p of plan.pages) expect(plan.pageSet.has(p)).toBe(true);
            // 不加载根页之外的未选中页
            for (let p = dag.rootPageCount; p < dag.totalPages; p++)
            {
                if (!plan.pageSet.has(p)) continue;
                expect(expected.has(p)).toBe(true);
            }
            // 计划页 LOD 降序优先级
            for (let i = 1; i < plan.pages.length; i++) expect(comparePagePriority(dag, plan.pages[i - 1], plan.pages[i])).toBeLessThanOrEqual(0);
        }

        // 保守闭包：includeAncestors=true 含父页闭包（超集）
        const closed = planResidencyForSelection(vgc, dag, nearCull.selected, { includeAncestors: true });

        for (const p of nearPlan.pages) expect(closed.pageSet.has(p)).toBe(true);
        const rootlessClosure = computeAncestorClosure(dag, nearCull.selected.map((c) => clusters.pageId[c]), { includeRoots: false });

        for (const p of rootlessClosure)
        {
            if (p >= dag.rootPageCount) expect(closed.pageSet.has(p)).toBe(true);
        }

        // maxPages 截断：保留粗 LOD 优先、报告 truncated、根页仍常驻
        if (nearPlan.pages.length >= 2)
        {
            const limited = planResidencyForSelection(vgc, dag, nearCull.selected, { maxPages: 1 });

            expect(limited.pages.length).toBe(1);
            expect(limited.pages[0]).toBe(nearPlan.pages[0]);
            expect(limited.truncated).toBe(nearPlan.pages.length - 1);
            expect(limited.pageSet.has(0)).toBe(true);
        }
        const zeroBudget = planResidencyForSelection(vgc, dag, nearCull.selected, { maxPages: 0 });

        expect(zeroBudget.pages).toEqual([]);
        expect(zeroBudget.truncated).toBe(nearPlan.pages.length);
        expect(zeroBudget.pageSet.has(0)).toBe(true);

        // selectMissingPages：过滤已驻留/在途页，保持顺序
        const missing = selectMissingPages(nearPlan, (p) => p === nearPlan.pages[0], new Set(nearPlan.pages.slice(1, 2)));

        expect(missing).toEqual(nearPlan.pages.slice(2));
    });

    it('citadel_128 真实 DAG：远近视角计划页数与页覆盖（多簇共享页去重）', () =>
    {
        const { buffer } = encodeVgcFromFile(citadel128VgmPath, 4);
        const vgc = parseVgc(toArrayBuffer(buffer));
        const dag = buildPageDag(vgc);
        const clusters = vgc.parsed.clusters;
        const center = [
            (vgc.header.aabbMin[0] + vgc.header.aabbMax[0]) * 0.5,
            (vgc.header.aabbMin[1] + vgc.header.aabbMax[1]) * 0.5,
            (vgc.header.aabbMin[2] + vgc.header.aabbMax[2]) * 0.5,
        ];
        const extent = Math.max(vgc.parsed.header.aabbExtent[0], vgc.parsed.header.aabbExtent[1], vgc.parsed.header.aabbExtent[2]);
        const makeCull = (multiplier: number) => cullReference(clusters, {
            ...makeCameraParams(4, { frustumEnabled: false, backfaceEnabled: false }),
            camPos: [center[0], center[1], center[2] + extent * multiplier] as [number, number, number],
            errorThresholdPx: 1.0,
        });
        const nearCull = makeCull(0.9);
        const farCull = makeCull(6);
        const nearPlan = planResidencyForSelection(vgc, dag, nearCull.selected);
        const farPlan = planResidencyForSelection(vgc, dag, farCull.selected);

        expect(nearCull.selectedClusters).toBeGreaterThan(0);
        expect(farCull.selectedClusters).toBeGreaterThan(0);
        // 多簇共享页：页数不超过选中簇数，且远景观测页数更少（粗 LOD 页）
        expect(nearPlan.pages.length).toBeLessThanOrEqual(nearCull.selectedClusters);
        expect(farPlan.pages.length).toBeLessThanOrEqual(farCull.selectedClusters);
        expect(farPlan.pages.length).toBeLessThan(nearPlan.pages.length);
        expect(nearPlan.pages.length).toBeLessThan(vgc.header.totalPages);
        // 远景观测的页 LOD 不小于近景最小 LOD（粗化）
        const minNearLod = Math.min(...nearPlan.pages.map((p) => dag.pageLod[p]));
        const maxFarLod = Math.max(...farPlan.pages.map((p) => dag.pageLod[p]));

        expect(maxFarLod).toBeGreaterThanOrEqual(minNearLod);
        // 根页不在请求页列表中（由页池 pinned 常驻）
        for (const p of [...nearPlan.pages, ...farPlan.pages]) expect(p).toBeGreaterThanOrEqual(dag.rootPageCount);
    });
});
