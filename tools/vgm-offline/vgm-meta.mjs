// 修改自 webgpu-virtual-mesh（Apache-2.0，https://github.com/ericflo/webgpu-virtual-mesh，commit 563e2b04bdfeeb52ebbcc7da6d061f2a433a4167）；
// 由 feng3d 贡献者于 2026-12-16 vendor 到 feng3d 离线资产管线（仅添加本来源/修改声明，算法与实现未改动）；详见 THIRD_PARTY_NOTICES.md。
/**
 * Offline `.vgm` v3 metadata packer (`VMT3`) and asset catalog discovery for `tools/pack-static.mjs`.
 * Pure build-time utility — zero runtime server required.
 */

import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const ASSETS_DIR = path.join(ROOT_DIR, 'assets');

const VGM_MAGIC = 0x334d4756; // "VGM3"
const VMT3_MAGIC = 0x33544d56; // "VMT3" watertight uf16 GroupBounds + group-rel 8-bit cullSpheres + varint + transpose
const INVALID_GROUP_U32 = 0xffffffff;

const ASSET_DISPLAY_NAMES = {
  sanctum_canyon: {
    title: 'Sanctum of the Sun Canyon — Desert Photogrammetry & Laser Scans',
    subtitle:
      '100% real CC0 red-rock canyon photogrammetry + multi-million-triangle museum laser scans · 2K UV PBR · GTAO · Virtualized Shadows · 3D Sunbeams',
    defaultCamera: { distance: 20.5, azimuth: 0.08, elevation: -0.08, target: [0.0, 4.9, -6.5] },
    featuredOrder: 0,
  },
  rimefrost_fjord: {
    title: 'Rimefrost Fjord Sanctuary — Arctic Basalt & Aurora',
    subtitle:
      '100% real CC0 dark coastal basalt sea-cliffs + multi-million-triangle museum laser scans (Neptune, Oceanus, Storm-Eagle) · Live Aurora Borealis · Glacial Mirror Water',
    defaultCamera: { distance: 29.0, azimuth: 0.11, elevation: -0.1, target: [0.0, 7.4, -18.0] },
    featuredOrder: 1,
  },
  emerald_cloister: {
    title: 'Emerald Canopy Cloister — Overgrown Angkor Rainforest',
    subtitle:
      '100% real CC0 moss-draped jungle boulders & giant trunks + real Khmer Angkor laser scans (Ta Prohm, Lolei, Prasat Krahom, Panther) · Flooded Jade Pool · Canopy God-Rays',
    defaultCamera: { distance: 38.0, azimuth: 0.05, elevation: -0.06, target: [0.0, 5.6, -24.0] },
    featuredOrder: 2,
  },
  spire_archipelago: {
    title: 'Aurelian Spire Archipelago — Aegean Sea-Spires & Sunset',
    subtitle:
      '100% real CC0 coastal limestone headlands, timber pier & cliff trees + museum laser scans (Athena, Triton, Griffin-Sphinx, Mercury) · Coral Sunset · Turquoise Reef Ocean',
    defaultCamera: { distance: 36.6, azimuth: -0.07, elevation: -0.07, target: [0.0, 6.8, -20.0] },
    featuredOrder: 3,
  },
  amberwood_forest: {
    title: 'Amberwood Alpine Cathedral — 3D-Needle Conifers & Granite Abbey',
    subtitle:
      '100% real CC0 solid 3D-needle alpine firs, lichen-granite cliffs & abbey portal + museum laser scans (St. Anna Retable, Pan, Centaur, Townley Greyhounds) · Autumn Leaf Floor · Alpine Sky',
    defaultCamera: { distance: 35.3, azimuth: 0.05, elevation: -0.06, target: [0.0, 5.6, -20.0] },
    featuredOrder: 4,
  },
  basalt_citadel: {
    title: 'Basalt Citadel & Carved Caldera',
    subtitle:
      '3.15M-triangle volcanic monolith with stepped terraces & micro-chiseled strata (Ground-Truth Studio Reference)',
    defaultCamera: { distance: 11.8, azimuth: 0.72, elevation: 0.26, target: [0, 1.45, 0] },
    featuredOrder: 5,
  },
  obsidian_reliquary: {
    title: 'Obsidian Carved Reliquary',
    subtitle:
      '2.36M-triangle genus-1 braided ceremonial ring with recessed diamond filigree (Ground-Truth Studio Reference)',
    defaultCamera: { distance: 10.6, azimuth: 0.65, elevation: 0.5, target: [0, 0.0, 0] },
    featuredOrder: 6,
  },
};

const _f32Scratch = new Float32Array(1);
const _u32Scratch = new Uint32Array(_f32Scratch.buffer);

function f32ToUf16(v, ceilMode) {
  if (v < 0) return 0xffff;
  if (v === 0) return 0;
  if (v > 2e9) return 0xfffe;
  _f32Scratch[0] = v;
  const u = _u32Scratch[0];
  let e = ((u >>> 23) & 0xff) - 127 + 31;
  let m = (u >>> 13) & 0x3ff;
  const rem = u & 0x1fff;
  if (e <= 0) return 1 << 10;
  if (ceilMode ? rem > 0 : rem >= 0x1000) {
    m++;
    if (m >= 1024) {
      m = 0;
      e++;
    }
  }
  if (e >= 63) return (62 << 10) | 0x3ff;
  return (e << 10) | m;
}

function uf16ToF32(h) {
  if (h === 0) return 0.0;
  if (h === 0xfffe) return 1e30;
  if (h === 0xffff) return -1.0;
  const e = ((h >>> 10) & 63) - 31 + 127;
  const m = (h & 0x3ff) << 13;
  _u32Scratch[0] = ((e << 23) | m) >>> 0;
  return _f32Scratch[0];
}

function encodeVarintZigzag(arr, len = arr.length) {
  const out = Buffer.allocUnsafe(len * 5);
  let pos = 0;
  for (let i = 0; i < len; i++) {
    const v = arr[i];
    let zz = ((v << 1) ^ (v >> 31)) >>> 0;
    while (zz >= 0x80) {
      out[pos++] = (zz & 0x7f) | 0x80;
      zz >>>= 7;
    }
    out[pos++] = zz;
  }
  return out.subarray(0, pos);
}

function transposeBytes(buf, stride) {
  const n = Math.floor(buf.length / stride);
  const out = Buffer.allocUnsafe(n * stride);
  for (let i = 0; i < n; i++) {
    const base = i * stride;
    for (let k = 0; k < stride; k++) {
      out[k * n + i] = buf[base + k];
    }
  }
  return out;
}

function deltaEncodeU16(arr) {
  const out = new Uint16Array(arr.length);
  let prev = 0;
  for (let i = 0; i < arr.length; i++) {
    out[i] = (arr[i] - prev) & 0xffff;
    prev = arr[i];
  }
  return out;
}

/**
 * Pack a raw `.vgm` v3 metadata prefix into compact watertight `VMT3` format:
 * - Watertight 16-bit GroupBounds (parent & child clusters read identical dequantized f32 -> 0 cracks)
 * - Group-relative 8-bit conservative cullSpheres (adds exact quantization error -> 0 false culls)
 * - Zigzag varint group/dep deltas + byte-transposed 16b/32b arrays + embedded VMZ8 root page(s)
 */
export function buildVmt3MetaBuffer(rawBuf) {
  const dv = new DataView(rawBuf.buffer, rawBuf.byteOffset, rawBuf.byteLength);
  if (rawBuf.length < 128 || dv.getUint32(0, true) !== VGM_MAGIC) {
    throw new Error('Invalid VGM3 buffer passed to buildVmt3MetaBuffer');
  }

  const N = dv.getUint32(12, true);
  const P = dv.getUint32(16, true);
  const rootPageCount = dv.getUint32(20, true);
  const G = dv.getUint32(44, true);
  const aMin = [dv.getFloat32(48, true), dv.getFloat32(52, true), dv.getFloat32(56, true)];
  const aMax = [dv.getFloat32(64, true), dv.getFloat32(68, true), dv.getFloat32(72, true)];
  const ext = [
    Math.max(aMax[0] - aMin[0], 1e-5),
    Math.max(aMax[1] - aMin[1], 1e-5),
    Math.max(aMax[2] - aMin[2], 1e-5),
  ];
  const maxExt = Math.max(ext[0], ext[1], ext[2]);
  const aabbCtr = [(aMin[0] + aMax[0]) * 0.5, (aMin[1] + aMax[1]) * 0.5, (aMin[2] + aMax[2]) * 0.5];

  const cmOff = Number(dv.getBigUint64(80, true));
  const ptOff = Number(dv.getBigUint64(88, true));
  const gdOff = Number(dv.getBigUint64(96, true));
  const depOff = Number(dv.getBigUint64(104, true));
  const pageDataOff = Number(dv.getBigUint64(112, true));
  const totalGroupDeps = dv.getUint32(120, true);
  const rootGroupId = dv.getUint32(124, true);

  const pageWireBytes = new Uint32Array(P);
  const pageDecWords = new Uint16Array(P);
  const pageClCount = new Uint16Array(P);
  const pageLod = new Uint8Array(P);
  const pageStartFlags = new Uint8Array(N);
  let curByteOff = pageDataOff;
  let curClStart = 0;
  for (let p = 0; p < P; p++) {
    const po = ptOff + p * 32;
    const bOff = Number(dv.getBigUint64(po, true));
    const bSz = dv.getUint32(po + 8, true);
    const dSz = dv.getUint32(po + 12, true);
    const cStart = dv.getUint32(po + 16, true);
    const cCnt = dv.getUint32(po + 20, true);
    const lod = dv.getUint32(po + 28, true);
    if (
      bOff !== curByteOff ||
      cStart !== curClStart ||
      (dSz & 3) !== 0 ||
      (dSz >>> 2) > 65535 ||
      cCnt > 65535 ||
      lod > 255
    ) {
      throw new Error(`VMT3 invariant failed on page ${p}`);
    }
    pageWireBytes[p] = bSz;
    pageDecWords[p] = dSz >>> 2;
    pageClCount[p] = cCnt;
    pageLod[p] = lod;
    if (cStart < N) pageStartFlags[cStart] = 1;
    curByteOff += bSz;
    curClStart += cCnt;
  }
  if (curClStart !== N) throw new Error('VMT3 cluster count mismatch');

  const grpPageDelta = new Int32Array(G);
  const grpDepCount = new Uint8Array(G);
  const grpLod = new Uint8Array(G);
  let prevGrpPage = 0;
  let curDepOff = 0;
  for (let g = 0; g < G; g++) {
    const go = gdOff + g * 16;
    const pid = dv.getUint32(go, true);
    const dOff = dv.getUint32(go + 4, true);
    const dCnt = dv.getUint32(go + 8, true);
    const lod = dv.getUint32(go + 12, true);
    if (dOff !== curDepOff || dCnt > 255 || lod > 255) {
      throw new Error(`VMT3 group invariant failed on group ${g}`);
    }
    grpPageDelta[g] = pid - prevGrpPage;
    prevGrpPage = pid;
    grpDepCount[g] = dCnt;
    grpLod[g] = lod;
    curDepOff += dCnt;
  }
  if (curDepOff !== totalGroupDeps) throw new Error('VMT3 group dep count mismatch');

  const flatDepsDelta = new Int32Array(totalGroupDeps);
  let prevDep = 0;
  for (let k = 0; k < totalGroupDeps; k++) {
    const dep = dv.getUint32(depOff + k * 4, true);
    flatDepsDelta[k] = dep - prevDep;
    prevDep = dep;
  }

  const qx = new Uint16Array(G);
  const qy = new Uint16Array(G);
  const qz = new Uint16Array(G);
  const qr = new Uint16Array(G);
  const qe = new Uint16Array(G);
  const dqX = new Float32Array(G);
  const dqY = new Float32Array(G);
  const dqZ = new Float32Array(G);
  const dqR = new Float32Array(G);
  const rawG0 = new Uint32Array(G);
  const rawG1 = new Uint32Array(G);
  const rawG2 = new Uint32Array(G);
  const rawG3 = new Uint32Array(G);
  const rawGe = new Uint32Array(G);
  const gSeen = new Uint8Array(G);

  const putGroup = (g, o, base, errOff) => {
    const p0 = dv.getUint32(o + base, true);
    const p1 = dv.getUint32(o + base + 4, true);
    const p2 = dv.getUint32(o + base + 8, true);
    const p3 = dv.getUint32(o + base + 12, true);
    const pe = dv.getUint32(o + errOff, true);
    if (!gSeen[g]) {
      rawG0[g] = p0; rawG1[g] = p1; rawG2[g] = p2; rawG3[g] = p3; rawGe[g] = pe;
      gSeen[g] = 1;
      const fx = dv.getFloat32(o + base, true);
      const fy = dv.getFloat32(o + base + 4, true);
      const fz = dv.getFloat32(o + base + 8, true);
      const fr = dv.getFloat32(o + base + 12, true);
      const fe = dv.getFloat32(o + errOff, true);
      const qxv = Math.round(((fx - aMin[0]) / ext[0]) * 65535);
      const qyv = Math.round(((fy - aMin[1]) / ext[1]) * 65535);
      const qzv = Math.round(((fz - aMin[2]) / ext[2]) * 65535);
      if (qxv < 0 || qxv > 65535 || qyv < 0 || qyv > 65535 || qzv < 0 || qzv > 65535) return false;
      qx[g] = qxv; qy[g] = qyv; qz[g] = qzv;
      dqX[g] = aMin[0] + (qxv / 65535) * ext[0];
      dqY[g] = aMin[1] + (qyv / 65535) * ext[1];
      dqZ[g] = aMin[2] + (qzv / 65535) * ext[2];
      const cErr = Math.hypot(fx - dqX[g], fy - dqY[g], fz - dqZ[g]);
      qr[g] = f32ToUf16(fr + cErr, true);
      dqR[g] = uf16ToF32(qr[g]);
      qe[g] = f32ToUf16(fe, false);
    } else if (rawG0[g] !== p0 || rawG1[g] !== p1 || rawG2[g] !== p2 || rawG3[g] !== p3 || rawGe[g] !== pe) {
      return false;
    }
    return true;
  };

  for (let c = 0; c < N; c++) {
    const o = cmOff + c * 80;
    const ownG = dv.getUint32(o + 76, true) >>> 8;
    const chG = dv.getUint32(o + 64, true);
    if (ownG >= G) throw new Error(`VMT3 invalid ownG on cluster ${c}`);
    if (ownG !== rootGroupId && !putGroup(ownG, o, 32, 52)) {
      throw new Error(`VMT3 own group bounds mismatch on cluster ${c}`);
    }
    if (chG !== INVALID_GROUP_U32) {
      if (chG >= G || !putGroup(chG, o, 16, 48)) {
        throw new Error(`VMT3 child group bounds mismatch on cluster ${c}`);
      }
    }
  }

  const c8x = new Int8Array(N);
  const c8y = new Int8Array(N);
  const c8z = new Int8Array(N);
  const c8r = new Uint8Array(N);
  const coneX = new Uint8Array(N);
  const coneY = new Uint8Array(N);
  const coneZ = new Uint8Array(N);
  const coneC = new Uint8Array(N);
  const offDelta = new Uint16Array(N);
  const nv = new Uint8Array(N);
  const nt = new Uint8Array(N);
  const ownGDelta = new Int32Array(N);
  const chHas = new Uint8Array((N + 7) >>> 3);
  const chReal = new Int32Array(N);
  let chRealCount = 0;

  let prevOff = 0;
  let prevOwnG = 0;
  let prevChG = 0;
  for (let c = 0; c < N; c++) {
    const o = cmOff + c * 80;
    const cx = dv.getFloat32(o + 0, true);
    const cy = dv.getFloat32(o + 4, true);
    const cz = dv.getFloat32(o + 8, true);
    const cr = dv.getFloat32(o + 12, true);
    const cone = dv.getUint32(o + 56, true);
    const chG = dv.getUint32(o + 64, true);
    const dOff = dv.getUint32(o + 68, true);
    const vtc = dv.getUint32(o + 72, true);
    const ownG = dv.getUint32(o + 76, true) >>> 8;

    const isRoot = ownG === rootGroupId;
    const refX = isRoot ? aabbCtr[0] : dqX[ownG];
    const refY = isRoot ? aabbCtr[1] : dqY[ownG];
    const refZ = isRoot ? aabbCtr[2] : dqZ[ownG];
    const sc = Math.max(isRoot ? maxExt * 0.87 : dqR[ownG], 1e-5);

    const dx = Math.round(((cx - refX) / sc) * 127);
    const dy = Math.round(((cy - refY) / sc) * 127);
    const dz = Math.round(((cz - refZ) / sc) * 127);
    if (dx < -127 || dx > 127 || dy < -127 || dy > 127 || dz < -127 || dz > 127) {
      throw new Error(`VMT3 cullSphere center out of range on cluster ${c}`);
    }
    const rcx = refX + (dx / 127) * sc;
    const rcy = refY + (dy / 127) * sc;
    const rcz = refZ + (dz / 127) * sc;
    const errC = Math.hypot(cx - rcx, cy - rcy, cz - rcz);
    const qcr = Math.ceil(((cr + errC) / sc) * 255);
    if (qcr < 0 || qcr > 255) {
      throw new Error(`VMT3 cullSphere radius out of range on cluster ${c}`);
    }
    c8x[c] = dx; c8y[c] = dy; c8z[c] = dz; c8r[c] = Math.max(1, qcr);
    coneX[c] = cone & 0xff;
    coneY[c] = (cone >>> 8) & 0xff;
    coneZ[c] = (cone >>> 16) & 0xff;
    coneC[c] = (cone >>> 24) & 0xff;

    if (pageStartFlags[c]) prevOff = 0;
    const dd = dOff - prevOff;
    if (dd < 0 || dd > 65535) throw new Error(`VMT3 dataOff delta overflow on cluster ${c}`);
    offDelta[c] = dd;
    prevOff = dOff;

    const vc = vtc & 0xffff;
    const tc = vtc >>> 16;
    if (vc > 255 || tc > 255) throw new Error(`VMT3 vert/tri count overflow on cluster ${c}`);
    nv[c] = vc;
    nt[c] = tc;

    ownGDelta[c] = ownG - prevOwnG;
    prevOwnG = ownG;
    if (chG !== INVALID_GROUP_U32) {
      chHas[c >>> 3] |= 1 << (c & 7);
      chReal[chRealCount++] = chG - prevChG;
      prevChG = chG;
    }
  }

  let rootTotalBytes = 0;
  for (let r = 0; r < rootPageCount; r++) rootTotalBytes += pageWireBytes[r];
  const rootSlice = rawBuf.subarray(pageDataOff, pageDataOff + rootTotalBytes);
  if (rootSlice.length !== rootTotalBytes) throw new Error('VMT3 truncated root page(s)');

  const vmtHdr = Buffer.alloc(16);
  vmtHdr.writeUInt32LE(VMT3_MAGIC, 0);
  vmtHdr.writeUInt32LE(rootTotalBytes, 4);
  vmtHdr.writeUInt32LE(chRealCount, 8);
  vmtHdr.writeUInt32LE(0, 12);

  return Buffer.concat([
    vmtHdr,
    rawBuf.subarray(0, 128),
    transposeBytes(Buffer.from(pageWireBytes.buffer), 4),
    transposeBytes(Buffer.from(deltaEncodeU16(qx).buffer), 2),
    transposeBytes(Buffer.from(deltaEncodeU16(qy).buffer), 2),
    transposeBytes(Buffer.from(deltaEncodeU16(qz).buffer), 2),
    transposeBytes(Buffer.from(deltaEncodeU16(qr).buffer), 2),
    transposeBytes(Buffer.from(deltaEncodeU16(qe).buffer), 2),
    transposeBytes(Buffer.from(pageDecWords.buffer), 2),
    transposeBytes(Buffer.from(pageClCount.buffer), 2),
    transposeBytes(Buffer.from(offDelta.buffer), 2),
    Buffer.from(c8x.buffer),
    Buffer.from(c8y.buffer),
    Buffer.from(c8z.buffer),
    Buffer.from(c8r.buffer),
    Buffer.from(pageLod.buffer),
    Buffer.from(grpDepCount.buffer),
    Buffer.from(grpLod.buffer),
    Buffer.from(coneX.buffer),
    Buffer.from(coneY.buffer),
    Buffer.from(coneZ.buffer),
    Buffer.from(coneC.buffer),
    Buffer.from(nv.buffer),
    Buffer.from(nt.buffer),
    Buffer.from(chHas.buffer),
    encodeVarintZigzag(grpPageDelta, G),
    encodeVarintZigzag(flatDepsDelta, totalGroupDeps),
    encodeVarintZigzag(ownGDelta, N),
    encodeVarintZigzag(chReal, chRealCount),
    rootSlice,
  ]);
}

async function readVgmSummary(assetId) {
  const filePath = path.join(ASSETS_DIR, `${assetId}.vgm`);
  const stat = await fsp.stat(filePath);
  const fh = await fsp.open(filePath, 'r');
  try {
    const hdrBuf = Buffer.alloc(128);
    await fh.read(hdrBuf, 0, 128, 0);
    const dv = new DataView(hdrBuf.buffer, hdrBuf.byteOffset, hdrBuf.byteLength);
    if (dv.getUint32(0, true) !== VGM_MAGIC) throw new Error(`Invalid VGM3 magic in ${assetId}.vgm`);
    return {
      id: assetId,
      size: stat.size,
      totalClusters: dv.getUint32(12, true),
      totalPages: dv.getUint32(16, true),
      maxLodLevel: dv.getUint32(24, true),
      sourceTriangleCount: dv.getUint32(28, true),
      sourceVertexCount: dv.getUint32(32, true),
      totalDagTriangles: dv.getUint32(36, true),
      maxPageBytes: dv.getUint32(40, true),
      aabbMin: [dv.getFloat32(48, true), dv.getFloat32(52, true), dv.getFloat32(56, true)],
      aabbMax: [dv.getFloat32(64, true), dv.getFloat32(68, true), dv.getFloat32(72, true)],
      pageDataOffset: Number(dv.getBigUint64(112, true)),
    };
  } finally {
    await fh.close();
  }
}

export async function listAssets() {
  let files = [];
  try {
    files = await fsp.readdir(ASSETS_DIR);
  } catch {
    return [];
  }
  const results = [];
  const packs = {
    cs_: { id: 'sanctum_canyon', marker: 'cs_statue_zenobia', fileBytes: 0, totalPages: 0, totalClusters: 0, found: false, aabbMin: [-160, -8, -270], aabbMax: [160, 95, 40] },
    rf_: { id: 'rimefrost_fjord', marker: 'rf_statue_neptune', fileBytes: 0, totalPages: 0, totalClusters: 0, found: false, aabbMin: [-140, -5, -240], aabbMax: [140, 85, 60] },
    ec_: { id: 'emerald_cloister', marker: 'ec_ta_prohm', fileBytes: 0, totalPages: 0, totalClusters: 0, found: false, aabbMin: [-120, -4, -180], aabbMax: [120, 75, 50] },
    sa_: { id: 'spire_archipelago', marker: 'sa_statue_athena', fileBytes: 0, totalPages: 0, totalClusters: 0, found: false, aabbMin: [-150, -5, -250], aabbMax: [150, 85, 60] },
    af_: { id: 'amberwood_forest', marker: 'af_statue_retable', fileBytes: 0, totalPages: 0, totalClusters: 0, found: false, aabbMin: [-120, -4, -180], aabbMax: [120, 75, 50] },
  };

  for (const f of files.sort()) {
    if (!f.endsWith('.vgm')) continue;
    const id = f.slice(0, -4);
    if (id.startsWith('ph_') || id === 'big_sur_pch' || id === 'solaris_circuit') continue;
    const prefix = id.slice(0, 3);
    if (packs[prefix]) {
      const pk = packs[prefix];
      try {
        const s = await readVgmSummary(id);
        pk.fileBytes += s.size;
        pk.totalPages += s.totalPages;
        pk.totalClusters += s.totalClusters;
        if (id === pk.marker) pk.found = true;
      } catch {
        // ignore partial
      }
      continue;
    }
    try {
      const s = await readVgmSummary(id);
      const dm = ASSET_DISPLAY_NAMES[id] ?? {
        title: id,
        subtitle: `${(s.sourceTriangleCount / 1e6).toFixed(2)}M-triangle virtualized mesh`,
        defaultCamera: { distance: 8.0, azimuth: 0.7, elevation: 0.4, target: [0, 0, 0] },
      };
      results.push({
        id,
        title: dm.title,
        subtitle: dm.subtitle,
        defaultCamera: dm.defaultCamera,
        fileSizeBytes: s.size,
        sourceTriangleCount: s.sourceTriangleCount,
        sourceVertexCount: s.sourceVertexCount,
        totalDagTriangles: s.totalDagTriangles,
        totalClusters: s.totalClusters,
        totalPages: s.totalPages,
        maxLodLevel: s.maxLodLevel,
        maxPageBytes: s.maxPageBytes,
        aabbMin: s.aabbMin,
        aabbMax: s.aabbMax,
        metaPrefixBytes: s.pageDataOffset,
      });
    } catch (err) {
      console.warn(`[vgm-meta] Skipping invalid asset ${f}:`, err.message);
    }
  }
  for (const pk of Object.values(packs)) {
    if (!pk.found) continue;
    const dm = ASSET_DISPLAY_NAMES[pk.id];
    results.push({
      id: pk.id,
      title: dm.title,
      subtitle: dm.subtitle,
      defaultCamera: dm.defaultCamera,
      fileSizeBytes: pk.fileBytes,
      sourceTriangleCount: 0,
      sourceVertexCount: 0,
      totalDagTriangles: 0,
      totalClusters: pk.totalClusters,
      totalPages: pk.totalPages,
      maxLodLevel: 13,
      maxPageBytes: 65536,
      aabbMin: pk.aabbMin,
      aabbMax: pk.aabbMax,
      metaPrefixBytes: 0,
    });
  }
  results.sort((a, b) => {
    const oa = ASSET_DISPLAY_NAMES[a.id]?.featuredOrder ?? 99;
    const ob = ASSET_DISPLAY_NAMES[b.id]?.featuredOrder ?? 99;
    if (oa !== ob) return oa - ob;
    return a.id.localeCompare(b.id);
  });
  return results;
}
