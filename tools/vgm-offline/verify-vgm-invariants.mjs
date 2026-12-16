#!/usr/bin/env node
/**
 * `.vgm` v3 簇 DAG 完整性 / 离线不变量校验（`#1065` Phase A）。
 *
 * 与 `verify-vgm.mjs`（结构布局 / 字节级字段校验）互补，本脚本聚焦「图与不变量」：
 *   - 簇上限：triCount ∈ [1,128]、vertCount ∈ [1,256]，叶子簇 triCount 覆盖源三角形；
 *   - 簇 DAG 引用：groupId / childGroupId / pageId / childPageId / 父组依赖全部合法，
 *     无悬空、无自环、无环；所有已用组与簇从根组向下可达，所有非根已用组至少被一个父簇引用；
 *   - 根覆盖：根组有簇、根组 = LOD maxLod、根簇 parentError = +1e30 哨兵；
 *   - LOD / 误差 / 包围体单调性：
 *       parentError >= ownError；父簇 ownError == 子簇 parentError 且严格大于子簇 ownError；
 *       子簇 parentSphere == 父簇 ownSphere；ownSphere / parentSphere 逐级包住 cullSphere 且
 *       非根簇 parentSphere 包住 ownSphere；父组 LOD = 子组 LOD + 1，叶簇 LOD = 0；
 *   - 页引用与组依赖一致：簇所属页与页目录簇区间一致；非根页 LOD == 该页簇 LOD；
 *       childPageId == 子组 pageId == 子组各簇 pageId；组的父组依赖集合 == 引用该组的父簇所在组集合；
 *   - 叶簇三角形合计 == sourceTriangleCount；全部簇三角形合计 == totalDagTriangles。
 *
 * 说明 / 已知边界：
 *   - 格式不保存「源三角形 → 叶簇」的逐三角形映射，因此「所有源三角形被覆盖」以
 *     `sum(leaf triCount) == sourceTriangleCount` 的计数守恒 + 叶簇拓扑/索引界校验表达
 *     （逐三角形身份无法仅凭 `.vgm` 断言）；
 *   - 确定性（同输入同输出）不针对单个文件，见 `build-test-fixtures.sh` 的双次构建逐字节比较
 *     与 `packages/virtual-mesh/test/fixtures/manifest.json` 的 sha256 清单；
 *   - 空资产（0 簇 / 0 源三角形）按无效资产报错（与 `verify-vgm.mjs` 口径一致）。
 *
 * 用法（纯 Node.js，零依赖）：
 *   node tools/vgm-offline/verify-vgm-invariants.mjs <asset.vgm> [more.vgm ...]
 * 退出码：0 = 全部通过（RESULT=OK），1 = 有失败（RESULT=FAIL），2 = 用法/读取错误。
 */
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const VGM_MAGIC = 0x334d4756;
export const VGM_VERSION = 3;
export const VMZ8_MAGIC = 0x385a4d56;
export const INVALID_PAGE = 0xffff;
export const INVALID_GROUP = 0xffffffff;
export const HEADER_BYTES = 128;
export const CLUSTER_META_BYTES = 80;
export const PAGE_DIR_BYTES = 32;
export const GROUP_DIR_BYTES = 16;
export const VMZ8_HEADER_BYTES = 92;
export const MAX_CLUSTER_TRIS = 128;
export const MAX_CLUSTER_VERTS = 256;
const MAX_DECODED_PAGE_BYTES = 16 * 1024 * 1024;

function readFileBytes(filePath)
{
    const buf = fs.readFileSync(filePath);

    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function sphereEncloses(outer, inner, epsScale = 1e-4)
{
    const dx = outer[0] - inner[0];
    const dy = outer[1] - inner[1];
    const dz = outer[2] - inner[2];
    const eps = epsScale * Math.max(1, outer[3], inner[3]);

    return Math.sqrt(dx * dx + dy * dy + dz * dz) + inner[3] <= outer[3] + eps;
}

function nearlyEqual(a, b, epsScale = 1e-5)
{
    return Math.abs(a - b) <= epsScale * Math.max(1, Math.abs(a), Math.abs(b));
}

/**
 * 校验一个 `.vgm` v3 缓冲的簇 DAG 完整性 / 离线不变量。
 *
 * @param {ArrayBuffer | Uint8Array} input `.vgm` 字节
 * @returns {{ ok: boolean, errors: string[], summary: Record<string, unknown> | null }}
 */
export function verifyVgmInvariants(input)
{
    /** @type {Uint8Array} */
    let bytes;

    if (input instanceof Uint8Array)
    {
        bytes = input;
    }
    else if (input instanceof ArrayBuffer)
    {
        bytes = new Uint8Array(input);
    }
    else
    {
        return { ok: false, errors: ['INPUT_TYPE: expected ArrayBuffer or Uint8Array'], summary: null };
    }

    const len = bytes.byteLength;
    const errors = [];
    let truncated = false;

    const fail = (code, msg) =>
    {
        if (errors.length < 200) errors.push(`${code}: ${msg}`);
    };

    if (len < HEADER_BYTES)
    {
        return { ok: false, errors: [`HEADER_SHORT: file shorter than 128-byte header (${len} B)`], summary: null };
    }

    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const u32 = (o) => dv.getUint32(o, true);
    const f32 = (o) => dv.getFloat32(o, true);
    const finite = (v) => typeof v === 'number' && Number.isFinite(v);

    const magic = u32(0);
    const version = u32(4);
    const flags = u32(8);
    const totalClusters = u32(12);
    const totalPages = u32(16);
    const rootPageCount = u32(20);
    const maxLodLevel = u32(24);
    const sourceTriangleCount = u32(28);
    const sourceVertexCount = u32(32);
    const totalDagTriangles = u32(36);
    const maxPageBytes = u32(40);
    const totalGroups = u32(44);
    const aabbMin = [f32(48), f32(52), f32(56)];
    const aabbMax = [f32(64), f32(68), f32(72)];
    const totalGroupDeps = u32(120);
    const rootGroupId = u32(124);

    if (magic !== VGM_MAGIC) fail('HEADER_MAGIC', `bad magic 0x${magic.toString(16)} (expected 0x334d4756)`);
    if (version !== VGM_VERSION) fail('HEADER_VERSION', `unsupported version ${version} (expected 3)`);
    if (aabbMin.some((v) => !finite(v)) || aabbMax.some((v) => !finite(v))) fail('HEADER_AABB', 'AABB contains NaN/Inf');
    else if (aabbMin.some((v, i) => v > aabbMax[i])) fail('HEADER_AABB', 'AABB min > max');
    if (maxPageBytes === 0) fail('HEADER_MAX_PAGE_BYTES', 'maxPageBytes=0');
    if (totalClusters === 0) fail('EMPTY_CLUSTERS', 'totalClusters=0');
    if (totalPages === 0) fail('EMPTY_PAGES', 'totalPages=0');
    if (totalGroups === 0) fail('EMPTY_GROUPS', 'totalGroups=0');
    if (sourceTriangleCount === 0) fail('EMPTY_SOURCE_TRIS', 'sourceTriangleCount=0');
    if (rootPageCount < 1 || rootPageCount > totalPages) fail('HEADER_ROOT_PAGES', `rootPageCount=${rootPageCount} out of [1, ${totalPages}]`);
    if (totalGroups === 0 || rootGroupId >= totalGroups) fail('HEADER_ROOT_GROUP', `rootGroupId=${rootGroupId} >= totalGroups=${totalGroups}`);

    // 64 位偏移：先按 BigInt 判越界，避免 Number 精度丢失导致越界漏判
    const readOffset = (o, name) =>
    {
        const big = dv.getBigUint64(o, true);

        if (big > BigInt(Number.MAX_SAFE_INTEGER))
        {
            fail('HEADER_OFFSET', `${name}=${big} exceeds MAX_SAFE_INTEGER`);

            return -1;
        }
        const v = Number(big);

        if (v > len)
        {
            fail('HEADER_OFFSET', `${name}=${v} > fileSize=${len}`);

            return -1;
        }

        return v;
    };
    const clusterMetaOff = readOffset(80, 'clusterMetaOffset');
    const pageTableOff = readOffset(88, 'pageTableOffset');
    const groupDirOff = readOffset(96, 'groupDirOffset');
    const groupDepsOff = readOffset(104, 'groupDepsOffset');
    const pageDataOff = readOffset(112, 'pageDataOffset');

    if (clusterMetaOff < 0 || pageTableOff < 0 || groupDirOff < 0 || groupDepsOff < 0 || pageDataOff < 0)
    {
        return { ok: false, errors, summary: null };
    }

    let tableOk = true;
    const checkTable = (name, off, count, itemBytes, code) =>
    {
        if (off > len || count > Math.floor((len - off) / itemBytes))
        {
            fail(code, `${name} table [${off}, +${count}*${itemBytes}) exceeds fileSize=${len}`);
            tableOk = false;
        }
    };

    if (totalClusters > 0) checkTable('clusterMeta', clusterMetaOff, totalClusters, CLUSTER_META_BYTES, 'TABLE_CLUSTER');
    if (totalPages > 0) checkTable('pageDir', pageTableOff, totalPages, PAGE_DIR_BYTES, 'TABLE_PAGE');
    if (totalGroups > 0) checkTable('groupDir', groupDirOff, totalGroups, GROUP_DIR_BYTES, 'TABLE_GROUP');
    if (totalGroupDeps > 0) checkTable('groupDeps', groupDepsOff, totalGroupDeps, 4, 'TABLE_GROUP_DEPS');
    if (!tableOk)
    {
        return {
            ok: false,
            errors,
            summary: {
                bytes: len,
                sha256: createHash('sha256').update(bytes).digest('hex'),
                totalClusters,
                totalPages,
                totalGroups,
                maxLodLevel,
                rootGroupId,
                sourceTriangles: sourceTriangleCount,
                sourceVertices: sourceVertexCount,
                totalDagTriangles,
            },
        };
    }

    // ---- 簇元数据 ----
    const cull = new Float32Array(totalClusters * 4);
    const own = new Float32Array(totalClusters * 4);
    const par = new Float32Array(totalClusters * 4);
    const ownErr = new Float32Array(totalClusters);
    const parErr = new Float32Array(totalClusters);
    const pageId = new Uint16Array(totalClusters);
    const childPageId = new Uint16Array(totalClusters);
    const childGroupId = new Uint32Array(totalClusters);
    const groupId = new Uint32Array(totalClusters);
    const clusterDataOff = new Uint32Array(totalClusters);
    const vertCount = new Uint16Array(totalClusters);
    const triCount = new Uint16Array(totalClusters);
    const lod = new Uint8Array(totalClusters);

    for (let c = 0; c < totalClusters; c++)
    {
        const o = clusterMetaOff + c * CLUSTER_META_BYTES;
        const cs = c * 4;
        const floats = [];
        const readSphere = (dst, base) =>
        {
            for (let k = 0; k < 4; k++)
            {
                const v = f32(base + k * 4);

                dst[cs + k] = v;
                floats.push(v);
            }
        };

        readSphere(cull, o);
        readSphere(own, o + 16);
        readSphere(par, o + 32);
        const oe = f32(o + 48);
        const pe = f32(o + 52);

        ownErr[c] = oe;
        parErr[c] = pe;
        floats.push(oe, pe);
        if (!floats.every(finite))
        {
            fail('CLUSTER_NAN', `cluster ${c}: NaN/Inf in sphere/error fields`);
        }
        const pcp = u32(o + 60);
        const vtc = u32(o + 72);
        const lg = u32(o + 76);

        pageId[c] = pcp & 0xffff;
        childPageId[c] = pcp >>> 16;
        childGroupId[c] = u32(o + 64);
        clusterDataOff[c] = u32(o + 68);
        vertCount[c] = vtc & 0xffff;
        triCount[c] = vtc >>> 16;
        lod[c] = lg & 0xff;
        groupId[c] = lg >>> 8;

        if (pageId[c] >= totalPages) fail('CLUSTER_PAGE', `cluster ${c}: pageId=${pageId[c]} >= totalPages=${totalPages}`);
        if (childPageId[c] !== INVALID_PAGE && childPageId[c] >= totalPages) fail('CLUSTER_CHILD_PAGE', `cluster ${c}: childPageId=${childPageId[c]} >= totalPages=${totalPages}`);
        if (groupId[c] >= totalGroups) fail('CLUSTER_GROUP', `cluster ${c}: groupId=${groupId[c]} >= totalGroups=${totalGroups}`);
        if (childGroupId[c] !== INVALID_GROUP && childGroupId[c] >= totalGroups) fail('CLUSTER_CHILD_GROUP', `cluster ${c}: childGroupId=${childGroupId[c]} >= totalGroups=${totalGroups}`);
        if (lod[c] > maxLodLevel) fail('CLUSTER_LOD', `cluster ${c}: lod=${lod[c]} > maxLodLevel=${maxLodLevel}`);
        if (triCount[c] === 0) fail('CLUSTER_TRIS', `cluster ${c}: triCount=0`);
        if (triCount[c] > MAX_CLUSTER_TRIS) fail('CLUSTER_TRIS', `cluster ${c}: triCount=${triCount[c]} > ${MAX_CLUSTER_TRIS}`);
        if (vertCount[c] === 0) fail('CLUSTER_VERTS', `cluster ${c}: vertCount=0`);
        if (vertCount[c] > MAX_CLUSTER_VERTS) fail('CLUSTER_VERTS', `cluster ${c}: vertCount=${vertCount[c]} > ${MAX_CLUSTER_VERTS}`);
        if (finite(oe) && (oe < -1 || oe > 1e30)) fail('CLUSTER_ERROR_RANGE', `cluster ${c}: ownError=${oe} out of [-1, 1e30]`);
        if (finite(pe) && (pe < 0 || pe > 1e31)) fail('CLUSTER_ERROR_RANGE', `cluster ${c}: parentError=${pe} out of [0, 1e31]`);
        if (finite(oe) && finite(pe) && pe < oe) fail('MONOTONIC_ERROR', `cluster ${c}: parentError=${pe} < ownError=${oe}`);
        if (clusterDataOff[c] >= maxPageBytes) fail('CLUSTER_DATA_OFFSET', `cluster ${c}: clusterDataOff=${clusterDataOff[c]} >= maxPageBytes=${maxPageBytes}`);
    }

    // ---- 页目录 + VMZ8 页头 ----
    const pages = [];
    const clusterPageOf = new Int32Array(totalClusters).fill(-1);
    let pageClusterSum = 0;
    let maxDecodedBytes = 0;
    let unusedPages = 0;

    for (let p = 0; p < totalPages; p++)
    {
        const o = pageTableOff + p * PAGE_DIR_BYTES;
        const byteOffsetBig = dv.getBigUint64(o, true);
        const byteSize = u32(o + 8);
        const decodedByteSize = u32(o + 12);
        const clusterStart = u32(o + 16);
        const clusterCount = u32(o + 20);
        const groupCount = u32(o + 24);
        const lodLevel = u32(o + 28);

        let byteOffset = -1;

        if (byteOffsetBig > BigInt(Number.MAX_SAFE_INTEGER))
        {
            fail('PAGE_RANGE', `page ${p}: byteOffset exceeds MAX_SAFE_INTEGER`);
        }
        else
        {
            byteOffset = Number(byteOffsetBig);
        }
        if (byteOffset >= 0 && (byteOffset > len || byteSize > len - byteOffset))
        {
            fail('PAGE_RANGE', `page ${p}: range [${byteOffset}, +${byteSize}) exceeds fileSize=${len}`);
        }
        if (byteSize < VMZ8_HEADER_BYTES) fail('PAGE_BLOB', `page ${p}: byteSize=${byteSize} < VMZ8 header ${VMZ8_HEADER_BYTES}`);
        if (decodedByteSize > maxPageBytes) fail('PAGE_DECODED_SIZE', `page ${p}: decodedByteSize=${decodedByteSize} > maxPageBytes=${maxPageBytes}`);
        if (decodedByteSize > MAX_DECODED_PAGE_BYTES) fail('PAGE_DECODED_SIZE', `page ${p}: decodedByteSize=${decodedByteSize} > safety cap ${MAX_DECODED_PAGE_BYTES}`);
        if ((decodedByteSize & 3) !== 0) fail('PAGE_DECODED_SIZE', `page ${p}: decodedByteSize=${decodedByteSize} not 4-byte aligned`);
        if (clusterCount === 0) fail('PAGE_CLUSTERS', `page ${p}: clusterCount=0`);
        if (groupCount === 0) unusedPages++;
        if (clusterStart > totalClusters || clusterCount > totalClusters - clusterStart) fail('PAGE_CLUSTER_RANGE', `page ${p}: cluster range [${clusterStart}, +${clusterCount}) exceeds totalClusters=${totalClusters}`);
        if (lodLevel > maxLodLevel) fail('PAGE_LOD', `page ${p}: lodLevel=${lodLevel} > maxLodLevel=${maxLodLevel}`);
        if (byteOffset >= 0 && byteOffset + byteSize <= len && byteSize >= VMZ8_HEADER_BYTES)
        {
            const pm = u32(byteOffset);
            const pDecoded = u32(byteOffset + 4);
            const pClusters = u32(byteOffset + 8);

            if (pm !== VMZ8_MAGIC) fail('PAGE_MAGIC', `page ${p}: bad VMZ8 magic 0x${pm.toString(16)}`);
            if (pDecoded !== decodedByteSize) fail('PAGE_BLOB', `page ${p}: VMZ8 decodedByteSize=${pDecoded} != pageDir ${decodedByteSize}`);
            if (pClusters !== clusterCount) fail('PAGE_BLOB', `page ${p}: VMZ8 clusterCount=${pClusters} != pageDir ${clusterCount}`);
            let streamTotal = 0;

            for (let s = 0; s < 19; s++) streamTotal += u32(byteOffset + 16 + s * 4);
            const expectBlob = VMZ8_HEADER_BYTES + pClusters * 2 + streamTotal;

            if (expectBlob !== byteSize) fail('PAGE_BLOB', `page ${p}: VMZ8 blob size ${expectBlob} != byteSize=${byteSize}`);
        }
        maxDecodedBytes = Math.max(maxDecodedBytes, decodedByteSize);
        pageClusterSum += clusterCount;
        for (let c = clusterStart; c < clusterStart + clusterCount && c < totalClusters; c++)
        {
            if (clusterPageOf[c] !== -1) fail('PAGE_CLUSTER_OVERLAP', `cluster ${c} appears in pages ${clusterPageOf[c]} and ${p}`);
            clusterPageOf[c] = p;
        }
        pages.push({ p, byteOffset, byteSize, decodedByteSize, clusterStart, clusterCount, groupCount, lodLevel });
    }
    if (pageClusterSum !== totalClusters) fail('PAGE_CLUSTER_SUM', `sum(page.clusterCount)=${pageClusterSum} != totalClusters=${totalClusters}`);
    if (pages.length > 0 && pages[0].lodLevel !== maxLodLevel) fail('PAGE_ROOT_LOD', `root page 0 lodLevel=${pages[0].lodLevel} != maxLodLevel=${maxLodLevel}`);
    for (let c = 0; c < totalClusters; c++)
    {
        const cp = clusterPageOf[c];

        if (cp === -1)
        {
            fail('PAGE_REF', `cluster ${c} not covered by any page range`);
            continue;
        }
        if (cp !== pageId[c]) fail('PAGE_REF', `cluster ${c}: pageId=${pageId[c]} != page range owner ${cp}`);
        if (cp > 0 && lod[c] !== pages[cp].lodLevel) fail('PAGE_LOD', `cluster ${c}: lod=${lod[c]} != non-root page ${cp} lodLevel=${pages[cp].lodLevel}`);
    }

    // ---- 组目录 + 父组依赖 ----
    const groups = [];

    for (let g = 0; g < totalGroups; g++)
    {
        const o = groupDirOff + g * GROUP_DIR_BYTES;
        const gPageId = u32(o);
        const parentGroupOffset = u32(o + 4);
        const parentGroupCount = u32(o + 8);
        const gLod = u32(o + 12);
        const parents = [];

        if (parentGroupOffset > totalGroupDeps || parentGroupCount > totalGroupDeps - parentGroupOffset)
        {
            fail('GROUP_PARENT_RANGE', `group ${g}: parent range [${parentGroupOffset}, +${parentGroupCount}) exceeds totalGroupDeps=${totalGroupDeps}`);
        }
        else
        {
            for (let k = 0; k < parentGroupCount; k++)
            {
                const pg = u32(groupDepsOff + (parentGroupOffset + k) * 4);

                if (pg >= totalGroups) fail('GROUP_PARENT_RANGE', `group ${g}: parent group id ${pg} >= totalGroups=${totalGroups}`);
                else if (pg === g) fail('DAG_CYCLE', `group ${g}: self parent reference`);
                parents.push(pg);
            }
        }
        if (gLod > maxLodLevel) fail('GROUP_LOD', `group ${g}: lodLevel=${gLod} > maxLodLevel=${maxLodLevel}`);
        groups.push({ g, pageId: gPageId, parents, lod: gLod });
    }

    const groupClusters = Array.from({ length: totalGroups }, () => []);
    const usedGroups = new Uint8Array(totalGroups);
    const referencingParentGroups = Array.from({ length: totalGroups }, () => new Set());

    for (let c = 0; c < totalClusters; c++)
    {
        if (groupId[c] < totalGroups)
        {
            usedGroups[groupId[c]] = 1;
            groupClusters[groupId[c]].push(c);
        }
        if (childGroupId[c] !== INVALID_GROUP && childGroupId[c] < totalGroups)
        {
            referencingParentGroups[childGroupId[c]].add(groupId[c]);
        }
    }

    let unusedTopGroups = 0;

    for (let g = 0; g < totalGroups; g++)
    {
        const grp = groups[g];
        const isRoot = g === rootGroupId;
        const isUnusedTop = !isRoot && grp.lod === maxLodLevel && grp.parents.length === 0 && groupClusters[g].length === 0 && grp.pageId === INVALID_PAGE;

        if (isUnusedTop)
        {
            unusedTopGroups++;
        }
        else
        {
            if (grp.pageId >= totalPages) fail('GROUP_PAGE', `group ${g}: pageId=${grp.pageId} >= totalPages=${totalPages}`);
            if (isRoot)
            {
                if (grp.parents.length !== 0) fail('GROUP_ROOT_PARENTS', `root group ${rootGroupId} has ${grp.parents.length} parent groups`);
                if (grp.pageId !== 0) fail('GROUP_ROOT_PAGE', `root group ${rootGroupId} pageId=${grp.pageId} != 0`);
                if (grp.lod !== maxLodLevel) fail('GROUP_ROOT_LOD', `root group ${rootGroupId} lod=${grp.lod} != maxLodLevel=${maxLodLevel}`);
            }
            else if (grp.lod < maxLodLevel && grp.parents.length === 0)
            {
                fail('GROUP_ORPHAN', `non-root group ${g} at lod ${grp.lod} has 0 parent groups`);
            }
            if (groupClusters[g].length === 0) fail('GROUP_EMPTY', `group ${g} (pageId=${grp.pageId}, lod=${grp.lod}) has no clusters`);
        }
        for (const pg of grp.parents)
        {
            if (pg >= totalGroups) continue;
            if (groups[pg].lod !== grp.lod + 1) fail('DAG_LOD', `group ${g} (lod ${grp.lod}) parent group ${pg} lod=${groups[pg].lod} (expected ${grp.lod + 1})`);
            if (!usedGroups[pg]) fail('DAG_DANGLING_PARENT', `group ${g} references unused/empty parent group ${pg}`);
        }
        // 组的父组依赖集合必须 == 引用该组的父簇所在组集合（页引用与组依赖一致）
        const declared = new Set(grp.parents);
        const referenced = referencingParentGroups[g];

        if (declared.size !== referenced.size || [...declared].some((x) => !referenced.has(x)))
        {
            fail('GROUP_DEPS_MISMATCH', `group ${g}: declared parents [${[...declared].sort((a, b) => a - b)}] != referencing parent groups [${[...referenced].sort((a, b) => a - b)}]`);
        }
    }
    if (groups.length > 0 && groups[rootGroupId].parents.length !== 0) fail('GROUP_ROOT_PARENTS', 'root group has parent group deps');

    // 父组图环检测（DFS 三色）
    const color = new Uint8Array(totalGroups);
    let cycleCount = 0;
    for (let start = 0; start < totalGroups; start++)
    {
        if (color[start] !== 0) continue;
        const stack = [[start, 0]];

        color[start] = 1;
        while (stack.length > 0)
        {
            const frame = stack[stack.length - 1];
            const g = frame[0];
            const parents = groups[g].parents;

            if (frame[1] < parents.length)
            {
                const pg = parents[frame[1]++];

                if (pg >= totalGroups) continue;
                if (color[pg] === 1)
                {
                    cycleCount++;
                    if (cycleCount <= 10) fail('DAG_CYCLE', `group parent chain revisits group ${pg} (from ${g})`);
                }
                else if (color[pg] === 0)
                {
                    color[pg] = 1;
                    stack.push([pg, 0]);
                }
            }
            else
            {
                color[g] = 2;
                stack.pop();
            }
        }
        if (cycleCount > 0) break;
    }

    // 根组向下可达：所有已用组与簇必须从根组经 childGroupId 可达
    const reachedGroups = new Uint8Array(totalGroups);
    const reachedClusters = new Uint8Array(totalClusters);
    let rootClusters = 0;

    if (rootGroupId < totalGroups)
    {
        const queue = [];
        const seenGroup = new Set();

        seenGroup.add(rootGroupId);
        reachedGroups[rootGroupId] = 1;
        for (const c of groupClusters[rootGroupId])
        {
            reachedClusters[c] = 1;
            rootClusters++;
            queue.push(c);
        }
        while (queue.length > 0)
        {
            const c = queue.pop();
            const cg = childGroupId[c];

            if (cg === INVALID_GROUP || cg >= totalGroups) continue;
            if (!seenGroup.has(cg))
            {
                seenGroup.add(cg);
                reachedGroups[cg] = 1;
                for (const ch of groupClusters[cg])
                {
                    reachedClusters[ch] = 1;
                    queue.push(ch);
                }
            }
        }
    }
    if (totalClusters > 0 && rootClusters === 0) fail('DAG_ROOT_EMPTY', `root group ${rootGroupId} has no clusters`);
    for (let c = 0; c < totalClusters; c++)
    {
        if (!reachedClusters[c]) fail('DAG_UNREACHABLE_CLUSTER', `cluster ${c} (group ${groupId[c]}, lod ${lod[c]}) not reachable from root group ${rootGroupId}`);
    }
    for (let g = 0; g < totalGroups; g++)
    {
        if (usedGroups[g] && !reachedGroups[g]) fail('DAG_UNREACHABLE_GROUP', `used group ${g} not reachable from root group ${rootGroupId}`);
        if (g !== rootGroupId && usedGroups[g] && referencingParentGroups[g].size === 0) fail('DAG_UNREFERENCED_GROUP', `used group ${g} has no referencing parent cluster`);
    }

    // 根簇 parentError 哨兵
    let rootParentErrCount = 0;

    // ---- 簇级不变量：叶覆盖 / 误差与包围体单调 / 父子页引用 ----
    let leafTriSum = 0;
    let leafClusterCount = 0;
    let leafVertSum = 0;
    let dagTriSum = 0;
    let maxClusterTris = 0;
    let maxClusterVerts = 0;
    const lodCounts = new Array(maxLodLevel + 1).fill(0);

    for (let c = 0; c < totalClusters; c++)
    {
        const cr = c * 4;
        const cullSphere = [cull[cr], cull[cr + 1], cull[cr + 2], cull[cr + 3]];
        const ownSphere = [own[cr], own[cr + 1], own[cr + 2], own[cr + 3]];
        const parSphere = [par[cr], par[cr + 1], par[cr + 2], par[cr + 3]];
        const clLod = lod[c];

        if (clLod <= maxLodLevel) lodCounts[clLod]++;
        maxClusterTris = Math.max(maxClusterTris, triCount[c]);
        maxClusterVerts = Math.max(maxClusterVerts, vertCount[c]);
        dagTriSum += triCount[c];

        if (ownSphere[3] < 0 || parSphere[3] < 0 || cullSphere[3] < 0) fail('BOUNDS_RADIUS', `cluster ${c}: negative sphere radius`);
        if (!sphereEncloses(ownSphere, cullSphere)) fail('MONOTONIC_BOUNDS', `cluster ${c}: ownSphere does not enclose cullSphere`);
        if (!sphereEncloses(parSphere, cullSphere)) fail('MONOTONIC_BOUNDS', `cluster ${c}: parentSphere does not enclose cullSphere`);
        if (clLod < maxLodLevel && !sphereEncloses(parSphere, ownSphere)) fail('MONOTONIC_BOUNDS', `cluster ${c}: parentSphere (lod ${clLod}) does not enclose ownSphere`);
        if (parErr[c] >= 1e29) rootParentErrCount++;
        if (clLod === maxLodLevel)
        {
            if (groupId[c] !== rootGroupId) fail('DAG_ROOT_GROUP', `cluster ${c}: maxLod cluster groupId=${groupId[c]} != rootGroupId=${rootGroupId}`);
            if (!nearlyEqual(parSphere[0], cullSphere[0], 1e-6) || !nearlyEqual(parSphere[1], cullSphere[1], 1e-6)
                || !nearlyEqual(parSphere[2], cullSphere[2], 1e-6) || !nearlyEqual(parSphere[3], cullSphere[3], 1e-6))
            {
                fail('ROOT_SPHERE', `cluster ${c}: root parentSphere != cullSphere`);
            }
        }

        if (childGroupId[c] === INVALID_GROUP)
        {
            if (clLod !== 0) fail('LOD_LEAF', `cluster ${c}: leaf cluster has lod=${clLod} (expected 0)`);
            if (childPageId[c] !== INVALID_PAGE) fail('PAGE_CHILD', `cluster ${c}: leaf childPageId=${childPageId[c]} (expected 0xffff)`);
            if (!nearlyEqual(ownErr[c], -1, 1e-6)) fail('ERROR_LEAF', `cluster ${c}: leaf ownError=${ownErr[c]} (expected -1)`);
            leafTriSum += triCount[c];
            leafVertSum += vertCount[c];
            leafClusterCount++;
        }
        else
        {
            if (clLod === 0) fail('LOD_NONLEAF', `cluster ${c}: LOD0 cluster has childGroupId=${childGroupId[c]}`);
            const cg = childGroupId[c];

            if (cg >= totalGroups || cg === rootGroupId) continue;
            const childGroup = groups[cg];

            if (childGroup.lod !== clLod - 1) fail('DAG_LOD', `cluster ${c} (lod ${clLod}) child group ${cg} lod=${childGroup.lod} (expected ${clLod - 1})`);
            if (childPageId[c] !== childGroup.pageId) fail('PAGE_CHILD', `cluster ${c}: childPageId=${childPageId[c]} != child group ${cg} pageId=${childGroup.pageId}`);
            const children = groupClusters[cg];

            if (children.length === 0)
            {
                fail('DAG_DANGLING_CHILD', `cluster ${c}: child group ${cg} has no clusters`);
                continue;
            }
            for (const ch of children)
            {
                const chs = ch * 4;
                const chOwnSphere = [own[chs], own[chs + 1], own[chs + 2], own[chs + 3]];
                const chParSphere = [par[chs], par[chs + 1], par[chs + 2], par[chs + 3]];

                if (pageId[ch] !== childPageId[c]) fail('PAGE_CHILD', `cluster ${c}: child cluster ${ch} pageId=${pageId[ch]} != childPageId=${childPageId[c]}`);
                if (!nearlyEqual(parErr[ch], ownErr[c], 1e-5)) fail('MONOTONIC_ERROR', `cluster ${c}: ownError=${ownErr[c]} != child ${ch} parentError=${parErr[ch]}`);
                if (!(ownErr[c] > ownErr[ch])) fail('MONOTONIC_ERROR', `cluster ${c}: ownError=${ownErr[c]} not > child ${ch} ownError=${ownErr[ch]}`);
                for (let k = 0; k < 4; k++)
                {
                    if (!nearlyEqual(chParSphere[k], ownSphere[k], 1e-5)) fail('MONOTONIC_SPHERE', `cluster ${c}: ownSphere[${k}] != child ${ch} parentSphere[${k}]`);
                }
                if (!sphereEncloses(ownSphere, chOwnSphere)) fail('MONOTONIC_BOUNDS', `cluster ${c}: ownSphere does not enclose child ${ch} ownSphere`);
            }
        }
    }

    if (leafTriSum !== sourceTriangleCount) fail('COVERAGE_LEAF_TRIS', `sum(leaf cluster tris)=${leafTriSum} != sourceTriangleCount=${sourceTriangleCount}`);
    if (dagTriSum !== totalDagTriangles) fail('COVERAGE_DAG_TRIS', `sum(all cluster tris)=${dagTriSum} != totalDagTriangles=${totalDagTriangles}`);
    if (totalClusters > 0 && rootParentErrCount === 0) fail('ROOT_ERROR_SENTINEL', 'no cluster has root parentError sentinel (~1e30)');

    const summary = {
        bytes: len,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        flags,
        totalClusters,
        totalPages,
        rootPageCount,
        maxLodLevel,
        lodLevels: maxLodLevel + 1,
        sourceTriangles: sourceTriangleCount,
        sourceVertices: sourceVertexCount,
        totalDagTriangles,
        totalGroups,
        totalGroupDeps: totalGroupDeps,
        rootGroupId,
        unusedTopGroups,
        leafClusters: leafClusterCount,
        leafTriangles: leafTriSum,
        leafVertices: leafVertSum,
        dagTriangles: dagTriSum,
        maxClusterTris,
        maxClusterVerts,
        maxDecodedBytes,
        lodCounts,
        rootClusters,
        aabbMin,
        aabbMax,
        checks: {
            clusterLimits: true,
            dagEdgesAndCycles: true,
            rootReachability: true,
            groupDepsConsistency: true,
            monotonicError: true,
            monotonicBounds: true,
            leafCoverage: true,
            pageReferences: true,
        },
    };

    return { ok: errors.length === 0, errors, summary };
}

function main()
{
    const files = process.argv.slice(2).filter((a) => !a.startsWith('--'));

    if (files.length === 0)
    {
        console.error('Usage: node tools/vgm-offline/verify-vgm-invariants.mjs <asset.vgm> [more.vgm ...]');
        process.exit(2);
    }
    let failed = 0;

    for (const f of files)
    {
        let result;

        try
        {
            result = verifyVgmInvariants(readFileBytes(f));
        }
        catch (err)
        {
            result = { ok: false, errors: [`EXCEPTION: ${err && err.message ? err.message : err}`], summary: null };
        }
        if (result.summary)
        {
            const s = result.summary;

            console.log(`file=${f} bytes=${s.bytes} sha256=${s.sha256}`);
            console.log(`clusters=${s.totalClusters} pages=${s.totalPages} groups=${s.totalGroups} deps=${s.totalGroupDeps} maxLod=${s.maxLodLevel} rootGroup=${s.rootGroupId} rootClusters=${s.rootClusters} unusedTopGroups=${s.unusedTopGroups}`);
            console.log(`sourceTris=${s.sourceTriangles} leafClusters=${s.leafClusters} leafTriSum=${s.leafTriangles} dagTriSum=${s.dagTriangles} maxTris=${s.maxClusterTris} maxVerts=${s.maxClusterVerts} maxDecodedBytes=${s.maxDecodedBytes} lodCounts=${JSON.stringify(s.lodCounts)}`);
        }
        else
        {
            console.log(`file=${f}`);
        }
        if (result.ok)
        {
            console.log('RESULT=OK');
        }
        else
        {
            failed++;
            for (const e of result.errors.slice(0, 40)) console.error(`ERROR: ${e}`);
            if (result.errors.length > 40) console.error(`ERROR: ... and ${result.errors.length - 40} more`);
            console.log('RESULT=FAIL');
        }
    }
    process.exit(failed === 0 ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
{
    main();
}
