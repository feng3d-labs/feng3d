#!/usr/bin/env node
/**
 * Structural parser / validator for `.vgm` v3 offline virtual-mesh assets.
 *
 * Pure Node.js (>=20; tested Node v22.24.0), zero dependencies, cross-platform (Windows/Linux/WSL).
 * Validates the binary layout written by tools/vgm-builder (vendored from webgpu-virtual-mesh):
 *   - 128 B FileHeader: magic "VGM3", version 3, field sanity, AABB finiteness
 *   - 80 B/cluster ClusterMeta table: finite errors/spheres, no NaN/Inf, LOD/group/page/vertex/tri bounds
 *   - 32 B/page PageDirEntry table: offsets inside file, contiguous page data, cluster ranges,
 *     and each page's VMZ8 blob header (magic, decoded size, cluster count, stream-length sum)
 *   - 16 B/group GroupDirEntry table + u32 group dependency list bounds
 *   - cross-table invariants: leaf cluster tris == source tris, total DAG tris, cluster->page mapping
 *
 * Usage: node tools/vgm-offline/verify-vgm.mjs <asset.vgm> [more.vgm ...]
 * Exit code: 0 = all checks passed (RESULT=OK), 1 = any check failed, 2 = usage/read error.
 */
import fs from 'node:fs';
import path from 'node:path';

const VGM_MAGIC = 0x334d4756;
const VGM_VERSION = 3;
const VMZ8_MAGIC = 0x385a4d56;
const INVALID_PAGE = 0xffff;
const INVALID_GROUP = 0xffffffff;
const HEADER_BYTES = 128;
const CLUSTER_META_BYTES = 80;
const PAGE_DIR_BYTES = 32;
const GROUP_DIR_BYTES = 16;
const VMZ8_HEADER_BYTES = 92;

function verifyOne(filePath) {
  const errors = [];
  const check = (cond, msg) => {
    if (!cond) errors.push(msg);
    return cond;
  };
  const finite = (v) => typeof v === 'number' && Number.isFinite(v);

  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) {
    return { file: abs, ok: false, errors: [`file not found: ${abs}`], summary: null };
  }
  const fileSize = fs.statSync(abs).size;
  const buf = fs.readFileSync(abs);
  check(buf.length === fileSize, `read size ${buf.length} != stat size ${fileSize}`);
  if (buf.length < HEADER_BYTES) return { file: abs, ok: false, errors: ['file shorter than 128-byte header'], summary: null };

  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const u32 = (o) => dv.getUint32(o, true);
  const f32 = (o) => dv.getFloat32(o, true);
  const u64 = (o) => Number(dv.getBigUint64(o, true));

  // ---- FileHeader (128 B) ----
  const magic = u32(0);
  const version = u32(4);
  const flags = u32(8);
  const totalClusters = u32(12);
  const totalPages = u32(16);
  const rootPages = u32(20);
  const maxLodLevel = u32(24);
  const sourceTris = u32(28);
  const sourceVerts = u32(32);
  const totalDagTris = u32(36);
  const maxPageBytes = u32(40);
  const totalGroups = u32(44);
  const aabbMin = [f32(48), f32(52), f32(56), f32(60)];
  const aabbMax = [f32(64), f32(68), f32(72), f32(76)];
  const clusterMetaOff = u64(80);
  const pageTableOff = u64(88);
  const groupDirOff = u64(96);
  const groupDepsOff = u64(104);
  const pageDataOff = u64(112);
  const totalGroupDeps = u32(120);
  const rootGroupId = u32(124);

  check(buf.subarray(0, 4).toString('ascii') === 'VGM3' && magic === VGM_MAGIC, `bad magic 0x${magic.toString(16)} (expected VGM3=0x334d4756)`);
  check(version === VGM_VERSION, `unsupported version ${version} (expected 3)`);
  check(totalClusters > 0, `totalClusters=${totalClusters}`);
  check(totalPages > 0, `totalPages=${totalPages}`);
  check(rootPages >= 1 && rootPages <= totalPages, `rootPages=${rootPages} out of [1, ${totalPages}]`);
  check(sourceTris > 0, `sourceTriangleCount=${sourceTris}`);
  check(sourceVerts > 0, `sourceVertexCount=${sourceVerts}`);
  check(totalDagTris >= sourceTris, `totalDagTriangles=${totalDagTris} < sourceTris=${sourceTris}`);
  check(maxPageBytes > 0, `maxPageBytes=${maxPageBytes}`);
  check(totalGroups > 0 && rootGroupId < totalGroups, `rootGroupId=${rootGroupId} vs totalGroups=${totalGroups}`);
  check(totalGroupDeps >= 0 && groupDepsOff + totalGroupDeps * 4 <= pageDataOff, `groupDeps range [${groupDepsOff}, +${totalGroupDeps * 4}) exceeds pageDataOffset=${pageDataOff}`);
  check(aabbMin.slice(0, 3).every(finite) && aabbMax.slice(0, 3).every(finite), 'AABB contains NaN/Inf');
  check(aabbMin.slice(0, 3).every((v, i) => v <= aabbMax[i]), 'AABB min > max');

  // Expected contiguous metadata layout written by vgm-builder.
  const expectClusterEnd = HEADER_BYTES + totalClusters * CLUSTER_META_BYTES;
  const expectPageEnd = expectClusterEnd + totalPages * PAGE_DIR_BYTES;
  const expectGroupDirEnd = expectPageEnd + totalGroups * GROUP_DIR_BYTES;
  const expectPageDataRaw = expectGroupDirEnd + totalGroupDeps * 4;
  const expectPageData = (expectPageDataRaw + 15) & ~15;
  check(clusterMetaOff === HEADER_BYTES, `clusterMetaOffset=${clusterMetaOff} != ${HEADER_BYTES}`);
  check(pageTableOff === expectClusterEnd, `pageTableOffset=${pageTableOff} != ${expectClusterEnd}`);
  check(groupDirOff === expectPageEnd, `groupDirOffset=${groupDirOff} != ${expectPageEnd}`);
  check(groupDepsOff === expectGroupDirEnd, `groupDepsOffset=${groupDepsOff} != ${expectGroupDirEnd}`);
  check(pageDataOff === expectPageData, `pageDataOffset=${pageDataOff} != ${expectPageData} (16B aligned)`);
  check(pageDataOff <= fileSize, `pageDataOffset=${pageDataOff} > fileSize=${fileSize}`);

  const layoutOk =
    clusterMetaOff + totalClusters * CLUSTER_META_BYTES <= fileSize &&
    pageTableOff + totalPages * PAGE_DIR_BYTES <= fileSize &&
    groupDirOff + totalGroups * GROUP_DIR_BYTES <= fileSize &&
    groupDepsOff + totalGroupDeps * 4 <= fileSize;
  if (!layoutOk) {
    return { file: abs, ok: false, errors: errors.concat(['metadata tables exceed file size; cannot parse further']), summary: null };
  }

  // ---- ClusterMeta table (80 B each) ----
  const lodCounts = new Array(maxLodLevel + 1).fill(0);
  let leafTriSum = 0;
  let leafVertSum = 0;
  let dagTriSum = 0;
  let maxClusterTris = 0;
  let maxClusterVerts = 0;
  let nanClusters = 0;
  let clusterPageMismatch = 0;
  let childPageMismatch = 0;
  let ownErrMin = Infinity;
  let ownErrMax = -Infinity;
  let rootParentErrOk = 0;
  let clusterDataOffOverflow = 0;
  const usedGroups = new Uint8Array(totalGroups);
  for (let c = 0; c < totalClusters; c++) {
    const o = clusterMetaOff + c * CLUSTER_META_BYTES;
    const floats = [];
    for (let i = 0; i < 4; i++) floats.push(f32(o + i * 4));       // cullSphere
    for (let i = 0; i < 4; i++) floats.push(f32(o + 16 + i * 4));  // ownSphere
    for (let i = 0; i < 4; i++) floats.push(f32(o + 32 + i * 4));  // parentSphere
    const ownError = f32(o + 48);
    const parentError = f32(o + 52);
    floats.push(ownError, parentError);
    if (!floats.every(finite)) {
      nanClusters++;
      if (nanClusters <= 5) errors.push(`cluster ${c}: NaN/Inf in sphere/error fields`);
      continue;
    }
    const pageAndChildPage = u32(o + 60);
    const pageId = pageAndChildPage & 0xffff;
    const childPageId = pageAndChildPage >>> 16;
    const childGroupId = u32(o + 64);
    const clusterDataOff = u32(o + 68);
    const vtc = u32(o + 72);
    const vertCount = vtc & 0xffff;
    const triCount = vtc >>> 16;
    const lodAndGroup = u32(o + 76);
    const lod = lodAndGroup & 0xff;
    const groupId = lodAndGroup >>> 8;

    if (pageId >= totalPages) { clusterPageMismatch++; if (clusterPageMismatch <= 5) errors.push(`cluster ${c}: pageId=${pageId} >= totalPages=${totalPages}`); }
    if (childPageId !== INVALID_PAGE && childPageId >= totalPages) { childPageMismatch++; if (childPageMismatch <= 5) errors.push(`cluster ${c}: childPageId=${childPageId} out of range`); }
    if (childGroupId !== INVALID_GROUP && childGroupId >= totalGroups) errors.push(`cluster ${c}: childGroupId=${childGroupId} >= totalGroups=${totalGroups}`);
    if (groupId >= totalGroups) errors.push(`cluster ${c}: groupId=${groupId} >= totalGroups=${totalGroups}`);
    if (groupId < totalGroups) usedGroups[groupId] = 1;
    if (childGroupId !== INVALID_GROUP && childGroupId < totalGroups) usedGroups[childGroupId] = 1;
    if (lod > maxLodLevel) errors.push(`cluster ${c}: lod=${lod} > maxLodLevel=${maxLodLevel}`);
    else lodCounts[lod]++;
    if (vertCount > 256) errors.push(`cluster ${c}: vertCount=${vertCount} > 256`);
    if (triCount > 128) errors.push(`cluster ${c}: triCount=${triCount} > 128`);
    if (triCount === 0) errors.push(`cluster ${c}: triCount=0`);
    if (clusterDataOff >= maxPageBytes) clusterDataOffOverflow++;
    if (ownError < -1 || ownError > 1e30) errors.push(`cluster ${c}: ownError=${ownError} out of [-1, 1e30]`);
    if (parentError < 0 || parentError > 1e31) errors.push(`cluster ${c}: parentError=${parentError} out of [0, 1e30]`);
    if (ownError >= -1 && ownError <= 1e30) { ownErrMin = Math.min(ownErrMin, ownError); ownErrMax = Math.max(ownErrMax, ownError); }
    if (parentError >= 1e29 && parentError <= 1e31) rootParentErrOk++;
    if (triCount > maxClusterTris) maxClusterTris = triCount;
    if (vertCount > maxClusterVerts) maxClusterVerts = vertCount;
    if (lod === 0 && childGroupId === INVALID_GROUP) {
      leafTriSum += triCount;
      leafVertSum += vertCount;
    }
    dagTriSum += triCount;
  }
  if (nanClusters > 0) errors.push(`clusters with NaN/Inf: ${nanClusters}/${totalClusters}`);
  if (clusterDataOffOverflow > 0) errors.push(`clusters with clusterDataOff >= maxPageBytes (${maxPageBytes}): ${clusterDataOffOverflow}`);
  check(leafTriSum === sourceTris, `sum(leaf LOD0 cluster tris)=${leafTriSum} != sourceTriangleCount=${sourceTris}`);
  check(dagTriSum === totalDagTris, `sum(all cluster tris)=${dagTriSum} != totalDagTriangles=${totalDagTris}`);
  check(rootParentErrOk >= 1, `no cluster with root parentError (~1e30); count=${rootParentErrOk}`);

  // ---- PageDirEntry table (32 B each) + VMZ8 page headers ----
  let pageCursor = pageDataOff;
  let totalPageClusters = 0;
  let maxWireBytes = 0;
  let maxDecodedBytes = 0;
  let pageMagicErrors = 0;
  let pageSizeErrors = 0;
  const clusterPageOf = new Int32Array(totalClusters).fill(-1);
  for (let p = 0; p < totalPages; p++) {
    const o = pageTableOff + p * PAGE_DIR_BYTES;
    const byteOffset = u64(o);
    const byteSize = u32(o + 8);
    const decodedByteSize = u32(o + 12);
    const clusterStart = u32(o + 16);
    const clusterCount = u32(o + 20);
    const groupCount = u32(o + 24);
    const lodLevel = u32(o + 28);

    if (byteOffset !== pageCursor) errors.push(`page ${p}: byteOffset=${byteOffset} != expected contiguous cursor=${pageCursor}`);
    if (byteSize === 0) errors.push(`page ${p}: byteSize=0`);
    if (byteOffset + byteSize > fileSize) errors.push(`page ${p}: range [${byteOffset}, +${byteSize}) exceeds fileSize=${fileSize}`);
    if (decodedByteSize > maxPageBytes) errors.push(`page ${p}: decodedByteSize=${decodedByteSize} > maxPageBytes=${maxPageBytes}`);
    if (clusterStart + clusterCount > totalClusters) errors.push(`page ${p}: cluster range [${clusterStart}, +${clusterCount}) exceeds totalClusters=${totalClusters}`);
    if (lodLevel > maxLodLevel) errors.push(`page ${p}: lodLevel=${lodLevel} > maxLodLevel=${maxLodLevel}`);
    if (clusterCount === 0) errors.push(`page ${p}: clusterCount=0`);
    if (groupCount === 0) errors.push(`page ${p}: groupCount=0`);
    totalPageClusters += clusterCount;
    maxWireBytes = Math.max(maxWireBytes, byteSize);
    maxDecodedBytes = Math.max(maxDecodedBytes, decodedByteSize);
    for (let c = clusterStart; c < clusterStart + clusterCount && c < totalClusters; c++) clusterPageOf[c] = p;

    if (byteOffset + VMZ8_HEADER_BYTES <= fileSize && byteSize >= VMZ8_HEADER_BYTES) {
      const pm = u32(byteOffset);
      const pDecoded = u32(byteOffset + 4);
      const pClusters = u32(byteOffset + 8);
      const pFlags = u32(byteOffset + 12);
      if (pm !== VMZ8_MAGIC || buf.subarray(byteOffset, byteOffset + 4).toString('ascii') !== 'VMZ8') {
        pageMagicErrors++;
        if (pageMagicErrors <= 5) errors.push(`page ${p}: bad VMZ8 magic 0x${pm.toString(16)}`);
      }
      if (pDecoded !== decodedByteSize) errors.push(`page ${p}: VMZ8 decodedByteSize=${pDecoded} != pageDir.decodedByteSize=${decodedByteSize}`);
      if (pClusters !== clusterCount) errors.push(`page ${p}: VMZ8 clusterCount=${pClusters} != pageDir.clusterCount=${clusterCount}`);
      let streamTotal = 0;
      for (let s = 0; s < 19; s++) streamTotal += u32(byteOffset + 16 + s * 4);
      const expectBlob = VMZ8_HEADER_BYTES + clusterCount * 2 + streamTotal;
      if (expectBlob !== byteSize) {
        pageSizeErrors++;
        if (pageSizeErrors <= 5) errors.push(`page ${p}: VMZ8 header(92)+clHdr(${clusterCount * 2})+streams(${streamTotal})=${expectBlob} != byteSize=${byteSize}`);
      }
      const expectFlags = ((flags & 8) !== 0 ? 1 : 0) | (((flags >>> 8) & 31) === 15 ? 2 : 0) | 16;
      if (pFlags !== expectFlags) errors.push(`page ${p}: VMZ8 flags=${pFlags} != expected ${expectFlags} from header flags=${flags}`);
    } else {
      errors.push(`page ${p}: blob too short for VMZ8 header`);
    }
    pageCursor = byteOffset + byteSize;
  }
  if (pageCursor !== fileSize) errors.push(`page data ends at ${pageCursor} != fileSize=${fileSize} (trailing bytes)`);
  if (totalPageClusters !== totalClusters) errors.push(`sum(page.clusterCount)=${totalPageClusters} != totalClusters=${totalClusters}`);

  // cluster.clusterPage must point to the page whose range contains it; non-root page LOD must match cluster LOD
  // (root page 0 intentionally packs several coarse LOD levels top-down, so it is exempt from the equality check).
  let pageMismatch = 0;
  let lodMismatch = 0;
  for (let c = 0; c < totalClusters; c++) {
    const o = clusterMetaOff + c * CLUSTER_META_BYTES;
    const pageId = u32(o + 60) & 0xffff;
    const lod = u32(o + 76) & 0xff;
    if (clusterPageOf[c] >= 0 && pageId !== clusterPageOf[c]) pageMismatch++;
    if (clusterPageOf[c] > 0) {
      const plod = u32(pageTableOff + clusterPageOf[c] * PAGE_DIR_BYTES + 28);
      if (lod !== plod) lodMismatch++;
    }
  }
  check(pageMismatch === 0, `clusters whose pageId != page containing them: ${pageMismatch}`);
  check(lodMismatch === 0, `clusters whose lod != owning non-root page lod: ${lodMismatch}`);

  // ---- GroupDirEntry table (16 B each) + group dependency list ----
  // VM builder emits an entry per group, including unused top-level (maxLod) slots with pageId=INVALID_PAGE and
  // zero parents; those must never be referenced by any cluster. Root group has pageId 0 and 0 parents.
  let unusedTopGroups = 0;
  for (let g = 0; g < totalGroups; g++) {
    const o = groupDirOff + g * GROUP_DIR_BYTES;
    const pageId = u32(o);
    const parentOff = u32(o + 4);
    const parentCount = u32(o + 8);
    const lod = u32(o + 12);
    const isUnusedTop = g !== rootGroupId && lod === maxLodLevel && parentCount === 0 && !usedGroups[g] && pageId === INVALID_PAGE;
    if (isUnusedTop) { unusedTopGroups++; }
    else {
      if (pageId >= totalPages) errors.push(`group ${g}: pageId=${pageId} >= totalPages=${totalPages}`);
      if (g !== rootGroupId && lod < maxLodLevel && parentCount === 0) errors.push(`group ${g}: non-root group at lod ${lod} has 0 parent groups`);
    }
    if (parentOff + parentCount > totalGroupDeps) errors.push(`group ${g}: parent range [${parentOff}, +${parentCount}) exceeds totalGroupDeps=${totalGroupDeps}`);
    if (lod > maxLodLevel) errors.push(`group ${g}: lod=${lod} > maxLodLevel=${maxLodLevel}`);
  }
  for (let d = 0; d < totalGroupDeps; d++) {
    const dep = u32(groupDepsOff + d * 4);
    if (dep >= totalGroups) { errors.push(`groupDeps[${d}]=${dep} >= totalGroups=${totalGroups}`); break; }
  }

  const summary = {
    file: abs,
    bytes: fileSize,
    mb: +(fileSize / 1048576).toFixed(2),
    sourceTris,
    sourceVerts,
    totalDagTris,
    totalClusters,
    totalPages,
    rootPages,
    maxLodLevel,
    lodLevels: maxLodLevel + 1,
    totalGroups,
    totalGroupDeps,
    rootGroupId,
    unusedTopGroups,
    maxPageBytes,
    maxWireBytes,
    maxDecodedBytes,
    lodCounts,
    leafTriSum,
    leafVertSum,
    maxClusterTris,
    maxClusterVerts,
    nanClusters,
    aabbMin: aabbMin.slice(0, 3),
    aabbMax: aabbMax.slice(0, 3),
    bytesPerSourceTri: +(fileSize / sourceTris).toFixed(2),
  };
  return { file: abs, ok: errors.length === 0, errors, summary };
}

const files = process.argv.slice(2).filter((a) => !a.startsWith('--'));
if (files.length === 0) {
  console.error('Usage: node tools/vgm-offline/verify-vgm.mjs <asset.vgm> [more.vgm ...]');
  process.exit(2);
}
let failed = 0;
for (const f of files) {
  let r;
  try {
    r = verifyOne(f);
  } catch (err) {
    r = { file: f, ok: false, errors: [`exception: ${err && err.stack ? err.stack : err}`], summary: null };
  }
  if (r.summary) {
    const s = r.summary;
    console.log(`file=${s.file} bytes=${s.bytes} (${s.mb} MB, ${s.bytesPerSourceTri} B/source tri)`);
    console.log(`magic=VGM3 version=3 sourceTris=${s.sourceTris} sourceVerts=${s.sourceVerts} totalDagTris=${s.totalDagTris} totalClusters=${s.totalClusters} totalPages=${s.totalPages} rootPages=${s.rootPages} lodLevels=${s.lodLevels} (maxLod=${s.maxLodLevel}) totalGroups=${s.totalGroups} totalGroupDeps=${s.totalGroupDeps} rootGroupId=${s.rootGroupId} unusedTopGroups=${s.unusedTopGroups}`);
    console.log(`pages: maxPageBytes=${s.maxPageBytes} maxWireBytes=${s.maxWireBytes} maxDecodedBytes=${s.maxDecodedBytes} | clusters: maxTris=${s.maxClusterTris} maxVerts=${s.maxClusterVerts} leafTriSum=${s.leafTriSum} leafVertSum=${s.leafVertSum}`);
    console.log(`lodCounts=${JSON.stringify(s.lodCounts)}`);
    console.log(`aabbMin=${JSON.stringify(s.aabbMin)} aabbMax=${JSON.stringify(s.aabbMax)} nanClusters=${s.nanClusters}`);
  } else {
    console.log(`file=${r.file}`);
  }
  if (r.ok) {
    console.log('RESULT=OK');
  } else {
    failed++;
    for (const e of r.errors.slice(0, 40)) console.error(`ERROR: ${e}`);
    if (r.errors.length > 40) console.error(`ERROR: ... and ${r.errors.length - 40} more`);
    console.log('RESULT=FAIL');
  }
}
process.exit(failed === 0 ? 0 : 1);
