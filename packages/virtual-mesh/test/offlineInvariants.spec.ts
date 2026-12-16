import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { verifyVgmInvariants } from '../../../tools/vgm-offline/verify-vgm-invariants.mjs';
import { INVALID_GROUP } from '../src/format/vgm-format';
import { fixturePath, readFixture, readRawVgm, writeRawVgm, type RawVgm } from './helpers/vgmRaw';

const verifyVgmCli = fileURLToPath(new URL('../../../tools/vgm-offline/verify-vgm.mjs', import.meta.url));
const verifyInvariantsCli = fileURLToPath(new URL('../../../tools/vgm-offline/verify-vgm-invariants.mjs', import.meta.url));

function runCli(script: string, args: string[]): { status: number | null; stdout: string; stderr: string }
{
    const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 20000 });

    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function checkErrors(buffer: ArrayBuffer, expectedCode: string): string[]
{
    const r = verifyVgmInvariants(buffer);

    expect(r.ok, `expected invalid (${expectedCode})`).toBe(false);
    expect(r.errors.some((e: string) => e.startsWith(`${expectedCode}:`)), `expected ${expectedCode}, got:\n${r.errors.slice(0, 12).join('\n')}`).toBe(true);

    return r.errors;
}

function rawSmall16(): RawVgm
{
    return readRawVgm(readFixture('small_16.vgm'));
}

function findParentCluster(raw: RawVgm): number
{
    for (let c = 0; c < raw.clusters.length; c++)
    {
        if (raw.clusters[c].childGroupId !== INVALID_GROUP) return c;
    }

    return -1;
}

function findLeafCluster(raw: RawVgm): number
{
    for (let c = 0; c < raw.clusters.length; c++)
    {
        if (raw.clusters[c].childGroupId === INVALID_GROUP) return c;
    }

    return -1;
}

function findRootCluster(raw: RawVgm): number
{
    for (let c = 0; c < raw.clusters.length; c++)
    {
        if (raw.clusters[c].lod === raw.header.maxLodLevel) return c;
    }

    return -1;
}

function findGroupWithParent(raw: RawVgm): number
{
    for (let g = 0; g < raw.groups.length; g++)
    {
        if (raw.groups[g].parents.length > 0) return g;
    }

    return -1;
}

describe('@feng3d/virtual-mesh 离线 DAG 不变量校验器与变异测试（#1065 Phase A）', () =>
{
    it('所有有效夹具通过 verify-vgm-invariants（含与 verify-vgm.mjs 双校验）', () =>
    {
        const names = ['cube.vgm', 'small_16.vgm', 'degenerate.vgm', 'all_degenerate.vgm', 'nonwatertight_plane.vgm', 'two_components.vgm', 'two_components_merge.vgm', 'tiny_scale.vgm', 'huge_scale.vgm'];

        for (const name of names)
        {
            const buffer = readFixture(name);
            const r = verifyVgmInvariants(buffer);

            expect(r.ok, `${name}: ${r.errors.slice(0, 8).join('; ')}`).toBe(true);
            expect(r.summary.maxClusterTris).toBeLessThanOrEqual(128);
            expect(r.summary.maxClusterVerts).toBeLessThanOrEqual(256);
            expect(r.summary.leafTriangles).toBe(r.summary.sourceTriangles);
            expect(r.summary.dagTriangles).toBe(r.summary.totalDagTriangles);
            expect(r.summary.sha256).toMatch(/^[0-9a-f]{64}$/);
            // 既有 verify-vgm.mjs 也判定 OK
            const cli = runCli(verifyVgmCli, [fixturePath(name)]);

            expect(cli.status, `${name} verify-vgm stderr=${cli.stderr}`).toBe(0);
            expect(cli.stdout).toContain('RESULT=OK');
        }

        const small = verifyVgmInvariants(readFixture('small_16.vgm')).summary;

        expect(small.totalClusters).toBe(49);
        expect(small.totalPages).toBe(4);
        expect(small.totalGroups).toBe(7);
        expect(small.totalGroupDeps).toBe(9);
        expect(small.maxLodLevel).toBe(3);
        expect(small.lodLevels).toBe(4);
        expect(small.leafClusters).toBe(26);
        expect(small.leafTriangles).toBe(3072);
        expect(small.dagTriangles).toBe(5502);
        expect(small.lodCounts).toEqual([26, 15, 7, 1]);
        expect(small.rootClusters).toBe(1);
        expect(small.unusedTopGroups).toBe(0);
    });

    it('空资产 fixture 与随机/截断字节：返回结构化失败（不抛异常）', () =>
    {
        const empty = verifyVgmInvariants(readFixture('empty.vgm'));

        expect(empty.ok).toBe(false);
        for (const code of ['EMPTY_CLUSTERS', 'EMPTY_SOURCE_TRIS', 'PAGE_CLUSTERS', 'GROUP_EMPTY'])
        {
            expect(empty.errors.some((e: string) => e.startsWith(`${code}:`)), code).toBe(true);
        }

        expect(verifyVgmInvariants(new Uint8Array(0)).errors[0]).toMatch(/^HEADER_SHORT:/);
        expect(verifyVgmInvariants(new Uint8Array(64)).errors[0]).toMatch(/^HEADER_SHORT:/);
        expect(verifyVgmInvariants(new Uint8Array(128)).ok).toBe(false);
        // 确定性伪随机字节（不含外部随机源）
        const rand = new Uint8Array(512);
        let x = 0x12345678;

        for (let i = 0; i < rand.length; i++)
        {
            x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
            rand[i] = x & 0xff;
        }
        let result: ReturnType<typeof verifyVgmInvariants> | null = null;

        expect(() =>
        {
            result = verifyVgmInvariants(rand);
        }).not.toThrow();
        expect(result!.ok).toBe(false);
        const cliEmpty = runCli(verifyVgmCli, [fixturePath('empty.vgm')]);

        expect(cliEmpty.status).toBe(1);
        expect(cliEmpty.stdout).toContain('RESULT=FAIL');
        const cliInv = runCli(verifyInvariantsCli, [fixturePath('cube.vgm')]);

        expect(cliInv.status).toBe(0);
        expect(cliInv.stdout).toContain('RESULT=OK');
        const cliInvEmpty = runCli(verifyInvariantsCli, [fixturePath('empty.vgm')]);

        expect(cliInvEmpty.status).toBe(1);
        expect(cliInvEmpty.stdout).toContain('RESULT=FAIL');
    });

    it('组 DAG 变异：环 / 自环 / 悬空父组 / 组依赖不一致均被捕获', () =>
    {
        // 2 节点环
        const cyclic = rawSmall16();

        cyclic.groups[0].parents = [1];
        cyclic.groups[1].parents = [0];
        checkErrors(writeRawVgm(cyclic), 'DAG_CYCLE');

        // 自环
        const selfLoop = rawSmall16();

        selfLoop.groups[1].parents = [1];
        checkErrors(writeRawVgm(selfLoop), 'DAG_CYCLE');

        // 悬空父组 id
        const dangling = rawSmall16();

        dangling.groups[0].parents = [999];
        checkErrors(writeRawVgm(dangling), 'GROUP_PARENT_RANGE');

        // 声明父组与“引用该组的父簇所在组”集合不一致
        const depMismatch = rawSmall16();
        const g = findGroupWithParent(depMismatch);

        depMismatch.groups[g].parents = [];
        const errs = checkErrors(writeRawVgm(depMismatch), 'GROUP_DEPS_MISMATCH');

        expect(errs.length).toBeGreaterThan(0);
        // 根组带父组
        const rootParents = rawSmall16();

        rootParents.groups[rootParents.header.rootGroupId].parents = [0];
        checkErrors(writeRawVgm(rootParents), 'GROUP_ROOT_PARENTS');
        // 根组 LOD 非 maxLod
        const rootLod = rawSmall16();

        rootLod.groups[rootLod.header.rootGroupId].lodLevel = 0;
        checkErrors(writeRawVgm(rootLod), 'GROUP_ROOT_LOD');
    });

    it('根覆盖变异：根簇断开子组 / 叶簇改非叶 / 非叶改 LOD0 均被捕获', () =>
    {
        const rooted = rawSmall16();
        const rootCluster = findRootCluster(rooted);

        expect(rootCluster).toBeGreaterThanOrEqual(0);
        rooted.clusters[rootCluster].childGroupId = INVALID_GROUP;
        const errs = checkErrors(writeRawVgm(rooted), 'DAG_UNREACHABLE_CLUSTER');

        expect(errs.some((e) => e.startsWith('DAG_UNREACHABLE_GROUP:'))).toBe(true);

        const leafLod = rawSmall16();
        const leaf = findLeafCluster(leafLod);

        leafLod.clusters[leaf].lod = 1;
        checkErrors(writeRawVgm(leafLod), 'LOD_LEAF');

        const nonLeafLod0 = rawSmall16();
        const parentCluster = findParentCluster(nonLeafLod0);

        nonLeafLod0.clusters[parentCluster].lod = 0;
        checkErrors(writeRawVgm(nonLeafLod0), 'LOD_NONLEAF');
    });

    it('误差 / 包围体单调性变异：parentError < ownError、误差不一致、球不包含、球不相等', () =>
    {
        const raw1 = rawSmall16();
        const leaf1 = findLeafCluster(raw1);

        raw1.clusters[leaf1].parentError = -2;
        checkErrors(writeRawVgm(raw1), 'MONOTONIC_ERROR');

        // 父簇 ownError 改动 → 与子簇 parentError 不一致
        const raw2 = rawSmall16();
        const parent2 = findParentCluster(raw2);

        raw2.clusters[parent2].ownError = -0.5;
        checkErrors(writeRawVgm(raw2), 'MONOTONIC_ERROR');

        // ownSphere 半径缩到 0 → 不包含 cullSphere
        const raw3 = rawSmall16();
        const leaf3 = findLeafCluster(raw3);

        raw3.clusters[leaf3].ownSphere[3] = 0;
        checkErrors(writeRawVgm(raw3), 'MONOTONIC_BOUNDS');

        // 子簇 parentSphere 与父簇 ownSphere 不一致
        const raw4 = rawSmall16();
        const parent4 = findParentCluster(raw4);
        const childGroup = raw4.clusters[parent4].childGroupId;
        const child4 = raw4.clusters.findIndex((c) => c.groupId === childGroup);

        expect(child4).toBeGreaterThanOrEqual(0);
        raw4.clusters[child4].parentSphere[3] += 1;
        checkErrors(writeRawVgm(raw4), 'MONOTONIC_SPHERE');

        // 根簇 parentError 不再处于根哨兵范围
        const raw5 = rawSmall16();
        const root5 = findRootCluster(raw5);

        raw5.clusters[root5].parentError = 10;
        checkErrors(writeRawVgm(raw5), 'ROOT_ERROR_SENTINEL');

        // 根簇 parentSphere != cullSphere
        const raw6 = rawSmall16();
        const root6 = findRootCluster(raw6);

        raw6.clusters[root6].parentSphere[3] += 1;
        checkErrors(writeRawVgm(raw6), 'ROOT_SPHERE');
    });

    it('簇上限 / 叶覆盖 / 页引用 / 组引用变异均被捕获', () =>
    {
        // 叶三角形计数改小 → 源三角形覆盖与 DAG 合计同时失败
        const raw1 = rawSmall16();
        const leaf1 = raw1.clusters.findIndex((c, i) => c.childGroupId === INVALID_GROUP && raw1.clusters[i].triCount > 1);

        expect(leaf1).toBeGreaterThanOrEqual(0);
        raw1.clusters[leaf1].triCount -= 1;
        const errs1 = checkErrors(writeRawVgm(raw1), 'COVERAGE_LEAF_TRIS');

        expect(errs1.some((e) => e.startsWith('COVERAGE_DAG_TRIS:'))).toBe(true);

        // triCount > 128 / vertCount > 256
        const raw2 = rawSmall16();
        const leaf2 = findLeafCluster(raw2);

        raw2.clusters[leaf2].triCount = 200;
        checkErrors(writeRawVgm(raw2), 'CLUSTER_TRIS');

        const raw3 = rawSmall16();
        const leaf3 = findLeafCluster(raw3);

        raw3.clusters[leaf3].vertCount = 300;
        checkErrors(writeRawVgm(raw3), 'CLUSTER_VERTS');

        // 簇 pageId 指向错误页
        const raw4 = rawSmall16();
        const leaf4 = findLeafCluster(raw4);

        raw4.clusters[leaf4].pageId = (raw4.clusters[leaf4].pageId + 1) % raw4.pages.length;
        checkErrors(writeRawVgm(raw4), 'PAGE_REF');

        // 父簇 childPageId 不等于子组 pageId
        const raw5 = rawSmall16();
        const parent5 = findParentCluster(raw5);

        raw5.clusters[parent5].childPageId = (raw5.clusters[parent5].childPageId + 1) % raw5.pages.length;
        checkErrors(writeRawVgm(raw5), 'PAGE_CHILD');

        // 簇 childGroupId 指向不存在的组
        const raw6 = rawSmall16();
        const parent6 = findParentCluster(raw6);

        raw6.clusters[parent6].childGroupId = 999;
        checkErrors(writeRawVgm(raw6), 'CLUSTER_CHILD_GROUP');

        // 页目录簇区间与簇所属页不一致
        const raw7 = rawSmall16();

        raw7.pages[1].clusterStart += 1;
        raw7.pages[1].clusterCount -= 1;
        const errs7 = checkErrors(writeRawVgm(raw7), 'PAGE_REF');

        expect(errs7.length).toBeGreaterThan(0);
    });
});
