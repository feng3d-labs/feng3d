/**
 * VMZ8 页解码器（VMZ8 页格式 / Edgebreaker + 预测残差 + 位打包 GPU 页布局）。
 *
 * 修改自 webgpu-virtual-mesh（Apache-2.0，commit 563e2b04bdfeeb52ebbcc7da6d061f2a433a4167，
 * https://github.com/ericflo/webgpu-virtual-mesh），源文件 src/engine/meshlet-decoder.ts。
 * 由 feng3d 贡献者于 2026-12-16 修改：去除对 math.ts 的类型依赖（改为本地 Vec3 元组类型），
 * 其余解码逻辑保持逐行一致；修改声明与来源登记见根目录 THIRD_PARTY_NOTICES.md 与 LICENSE-APACHE-2.0。
 */
type Vec3 = readonly [number, number, number];

export const VMZ8_MAGIC = 0x385a4d56; // "VMZ8" seam-zippered Edgebreaker + multi-parallelogram + Wiener-lift predictive meshlet page

export interface DecodedVgmPage {
  pageId: number;
  payload: Uint8Array;
}

interface StreamCursor {
  bytes: Uint8Array;
  pos: number;
}

interface RawBitReader {
  bytes: Uint8Array;
  pos: number;
  bitAcc: number;
  bitCnt: number;
}

function ceilLog2(n: number): number {
  if (n <= 1) return 0;
  return 32 - Math.clz32(n - 1);
}

// Per-thread reusable zero-GC scratch arrays (thread-local in each Web Worker too!)
const scGx = new Int32Array(256);
const scGy = new Int32Array(256);
const scGz = new Int32Array(256);
const scCav = new Int32Array(256);
const scU16 = new Int32Array(256);
const scV16 = new Int32Array(256);
const scIdx = new Uint8Array(384);
const scRotIdx = new Uint8Array(384);
const scEbU = new Uint8Array(512);
const scEbV = new Uint8Array(512);
const scEbPrev = new Int16Array(512);
const scEbNext = new Int16Array(512);
const scHeOpp = new Int16Array(65536).fill(-1);
const scIsBnd = new Uint8Array(256);
const scParCnt = new Uint8Array(256);
const scParA = new Uint8Array(256 * 4);
const scParB = new Uint8Array(256 * 4);
const scParC = new Uint8Array(256 * 4);
const scAdjCnt = new Uint8Array(256);
const scAdjV = new Uint8Array(256 * 8);
const scDnx = new Int32Array(256);
const scDny = new Int32Array(256);

// Thread-local VMZ8 stream & cluster bounds state (eliminates monolithic register spills)
let stEbPos = 0;
let stExPos = 0;
let stZipPos = 0;
let stSeamAttrPos = 0;
let stSeamNorPos = 0;
let stDxPPos = 0;
let stDyPPos = 0;
let stDzPPos = 0;
let stDxOPos = 0;
let stDyOPos = 0;
let stDzOPos = 0;
let stNxIntPos = 0;
let stNyIntPos = 0;
let stNxBndPos = 0;
let stNyBndPos = 0;
let stCavPos = 0;
let stUvUPos = 0;
let stUvVPos = 0;
let stRbBytes: Uint8Array = new Uint8Array(0);
let stRbPos = 0;
let stRbAcc = 0;
let stRbCnt = 0;
let stMinX = 0;
let stMaxX = 0;
let stMinY = 0;
let stMaxY = 0;
let stMinZ = 0;
let stMaxZ = 0;
let stMinU = 0;
let stMaxU = 0;
let stMinV = 0;
let stMaxV = 0;

function roundDivExact(num: number, den: number): number {
  const half = den >> 1;
  return ((num >= 0 ? num + half : num - half) / den) | 0;
}

// Cold escape path (<2% of residuals): keeps RawBitReader state out of hot Pass 1 register sets!
function vmz8ReadExp192Slow(sym: number): number {
  const adj = sym - 192;
  const ex = (adj >>> 2) + 2;
  let acc = stRbAcc;
  let cnt = stRbCnt;
  let pos = stRbPos;
  const bytes = stRbBytes;
  while (cnt < ex) {
    acc |= bytes[pos++] << cnt;
    cnt += 8;
  }
  const u = (((4 | (adj & 3)) << ex) | (acc & ((1 << ex) - 1))) + 176;
  stRbAcc = acc >>> ex;
  stRbCnt = cnt - ex;
  stRbPos = pos;
  return u;
}

// Phase 1: Active-Frontier Edgebreaker triangle decode + pre-rotated CCW tris
function vmz8DecodeEdgebreaker(ebBytes: Uint8Array, exBytes: Uint8Array, nt: number): number {
  const idxArr = scIdx;
  const rotArr = scRotIdx;
  const ebU = scEbU;
  const ebV = scEbV;
  const ebPrev = scEbPrev;
  const ebNext = scEbNext;
  let ebPos = stEbPos;
  let exPos = stExPos;
  let hwm = 0;
  let outT = 0;
  let maxTriDelta = 1;

  while (outT < nt) {
    let na: number;
    let nb: number;
    let nc: number;
    if (outT === 0) {
      na = 0; nb = 1; nc = 2; hwm = 3;
    } else {
      const d0 = exBytes[exPos++];
      na = d0 === 0 ? hwm++ : hwm - d0;
      const d1 = exBytes[exPos++];
      nb = d1 === 0 ? hwm++ : hwm - d1;
      const d2 = exBytes[exPos++];
      nc = d2 === 0 ? hwm++ : hwm - d2;
    }
    {
      const t3 = outT * 3;
      idxArr[t3] = na; idxArr[t3 + 1] = nb; idxArr[t3 + 2] = nc;
      outT++;
      let v0 = na, v1 = nb, v2 = nc;
      if (nb < v0 && nb <= nc) { v0 = nb; v1 = nc; v2 = na; }
      else if (nc < v0 && nc < nb) { v0 = nc; v1 = na; v2 = nb; }
      rotArr[t3] = v0; rotArr[t3 + 1] = v1; rotArr[t3 + 2] = v2;
      const d1 = v1 - v0, d2 = v2 - v0;
      if (d1 > maxTriDelta) maxTriDelta = d1;
      if (d2 > maxTriDelta) maxTriDelta = d2;
    }
    if (outT === nt) break;

    let edgeCount = 3;
    ebU[0] = na; ebV[0] = nb; ebPrev[0] = 2; ebNext[0] = 1;
    ebU[1] = nb; ebV[1] = nc; ebPrev[1] = 0; ebNext[1] = 2;
    ebU[2] = nc; ebV[2] = na; ebPrev[2] = 1; ebNext[2] = 0;
    let g = 1;
    let ringLive = 3;

    while (ringLive > 0 && outT < nt) {
      const code = ebBytes[ebPos++];
      const u = ebU[g];
      const v = ebV[g];
      const ep = ebPrev[g];
      const en = ebNext[g];

      if (code === 5) {
        ringLive--;
        ebNext[ep] = en;
        ebPrev[en] = ep;
        g = en;
        continue;
      }

      let nw: number;
      if (code === 0) {
        nw = hwm++;
        const eL = edgeCount++;
        const eR = edgeCount++;
        ebU[eL] = u; ebV[eL] = nw;
        ebU[eR] = nw; ebV[eR] = v;
        ringLive += 1;
        if (ringLive === 2) {
          ebPrev[eL] = eR; ebNext[eL] = eR;
          ebPrev[eR] = eL; ebNext[eR] = eL;
        } else {
          ebPrev[eL] = ep; ebNext[ep] = eL;
          ebNext[eL] = eR; ebPrev[eR] = eL;
          ebNext[eR] = en; ebPrev[en] = eR;
        }
        g = eR;
      } else if (code === 2) {
        nw = ebV[en];
        const eL = edgeCount++;
        ebU[eL] = u; ebV[eL] = nw;
        ringLive -= 1;
        if (ringLive === 1) {
          ebPrev[eL] = eL; ebNext[eL] = eL;
        } else {
          const nn = ebNext[en];
          ebPrev[eL] = ep; ebNext[ep] = eL;
          ebNext[eL] = nn; ebPrev[nn] = eL;
        }
        g = eL;
      } else if (code === 1) {
        nw = ebU[ep];
        const eR = edgeCount++;
        ebU[eR] = nw; ebV[eR] = v;
        ringLive -= 1;
        if (ringLive === 1) {
          ebPrev[eR] = eR; ebNext[eR] = eR;
        } else {
          const pp = ebPrev[ep];
          ebPrev[eR] = pp; ebNext[pp] = eR;
          ebNext[eR] = en; ebPrev[en] = eR;
        }
        g = eR;
      } else if (code === 3) {
        nw = ebU[ep];
        ringLive -= 3;
        if (ringLive > 0) {
          const pp = ebPrev[ep];
          const nn = ebNext[en];
          ebNext[pp] = nn;
          ebPrev[nn] = pp;
          g = nn;
        }
      } else {
        nw = hwm - exBytes[exPos++];
        const eL = edgeCount++;
        const eR = edgeCount++;
        ebU[eL] = u; ebV[eL] = nw;
        ebU[eR] = nw; ebV[eR] = v;
        ringLive += 1;
        if (ringLive === 2) {
          ebPrev[eL] = eR; ebNext[eL] = eR;
          ebPrev[eR] = eL; ebNext[eR] = eL;
        } else {
          ebPrev[eL] = ep; ebNext[ep] = eL;
          ebNext[eL] = eR; ebPrev[eR] = eL;
          ebNext[eR] = en; ebPrev[en] = eR;
        }
        g = eR;
      }

      const t3 = outT * 3;
      idxArr[t3] = v; idxArr[t3 + 1] = u; idxArr[t3 + 2] = nw;
      outT++;
      let v0 = v, v1 = u, v2 = nw;
      if (u < v0 && u <= nw) { v0 = u; v1 = nw; v2 = v; }
      else if (nw < v0 && nw < u) { v0 = nw; v1 = v; v2 = u; }
      rotArr[t3] = v0; rotArr[t3 + 1] = v1; rotArr[t3 + 2] = v2;
      const d1 = v1 - v0, d2 = v2 - v0;
      if (d1 > maxTriDelta) maxTriDelta = d1;
      if (d2 > maxTriDelta) maxTriDelta = d2;
    }
  }

  stEbPos = ebPos;
  stExPos = exPos;
  return maxTriDelta;
}


// =================================================================================================
// VMZ8: Inter-Cluster Seam-Edge Zippering + Seam Attribute Copy + Page-Wide 360-deg GeoN Decoder
// Zero-GC flat typed-array arena + generation-stamped 8192-bucket L1-friendly hash table!
// =================================================================================================
const V8_HT_MASK = 8191;
const v8HtHead = new Int32Array(8192);
const v8HtGen = new Int32Array(8192);
let v8CurGen = 1;
let v8NumSv = 0;
let v8SvCap = 4096;
let v8SvNext = new Int32Array(v8SvCap);
let v8SvKeyLo = new Int32Array(v8SvCap);
let v8SvKeyHi = new Int32Array(v8SvCap);
let v8SvGx = new Int32Array(v8SvCap);
let v8SvGy = new Int32Array(v8SvCap);
let v8SvGz = new Int32Array(v8SvCap);
let v8SvCav = new Uint8Array(v8SvCap);
let v8SvHasAttr = new Uint8Array(v8SvCap);
let v8SvNx = new Uint8Array(v8SvCap);
let v8SvNy = new Uint8Array(v8SvCap);
let v8SvHasNor = new Uint8Array(v8SvCap);
let v8SvU = new Uint16Array(v8SvCap);
let v8SvV = new Uint16Array(v8SvCap);
let v8SvGeoCnt = new Uint16Array(v8SvCap);
let v8SvGeoX = new Float64Array(v8SvCap);
let v8SvGeoY = new Float64Array(v8SvCap);
let v8SvGeoZ = new Float64Array(v8SvCap);
let v8SvRevNextCnt = new Uint8Array(v8SvCap);
let v8SvRevPrevCnt = new Uint8Array(v8SvCap);
let v8SvRevNext = new Int32Array(v8SvCap * 4);
let v8SvRevPrev = new Int32Array(v8SvCap * 4);

let v8ClCap = 128;
let v8ClNv = new Int32Array(v8ClCap);
let v8ClNt = new Int32Array(v8ClCap);
let v8ClMaxTriDelta = new Int32Array(v8ClCap);
let v8ClVOff = new Int32Array(v8ClCap);
let v8ClTOff = new Int32Array(v8ClCap);
let v8ClMinX = new Int32Array(v8ClCap);
let v8ClMaxX = new Int32Array(v8ClCap);
let v8ClMinY = new Int32Array(v8ClCap);
let v8ClMaxY = new Int32Array(v8ClCap);
let v8ClMinZ = new Int32Array(v8ClCap);
let v8ClMaxZ = new Int32Array(v8ClCap);
let v8ClMinU = new Int32Array(v8ClCap);
let v8ClMaxU = new Int32Array(v8ClCap);
let v8ClMinV = new Int32Array(v8ClCap);
let v8ClMaxV = new Int32Array(v8ClCap);

let v8VCap = 4096;
let v8Gx = new Int32Array(v8VCap);
let v8Gy = new Int32Array(v8VCap);
let v8Gz = new Int32Array(v8VCap);
let v8SeamId = new Int32Array(v8VCap);
let v8Cav = new Uint8Array(v8VCap);
let v8IsBnd = new Uint8Array(v8VCap);
let v8AdjCnt = new Uint8Array(v8VCap);
let v8AdjV = new Uint8Array(v8VCap * 8);
let v8U16 = new Uint16Array(v8VCap);
let v8V16 = new Uint16Array(v8VCap);
let v8Gnx = new Float64Array(v8VCap);
let v8Gny = new Float64Array(v8VCap);
let v8Gnz = new Float64Array(v8VCap);

let v8TCap = 6144;
let v8RotIdx = new Uint8Array(v8TCap * 3);

const v8BndFromCnt = new Uint8Array(256);
const v8BndToCnt = new Uint8Array(256);
const v8BndFrom = new Uint8Array(256 * 4);
const v8BndTo = new Uint8Array(256 * 4);
const v8BndEdgeU = new Uint8Array(384);
const v8BndEdgeV = new Uint8Array(384);
const v8ClSeamTmp = new Int32Array(256);
const v8CandTmp = new Int32Array(4);
let v8BndEdgeCnt = 0;

function ensureVmz8PageCaps(clCount: number, totalV: number, totalT: number): void {
  if (clCount > v8ClCap) {
    while (v8ClCap < clCount) v8ClCap <<= 1;
    v8ClNv = new Int32Array(v8ClCap);
    v8ClNt = new Int32Array(v8ClCap);
    v8ClMaxTriDelta = new Int32Array(v8ClCap);
    v8ClVOff = new Int32Array(v8ClCap);
    v8ClTOff = new Int32Array(v8ClCap);
    v8ClMinX = new Int32Array(v8ClCap); v8ClMaxX = new Int32Array(v8ClCap);
    v8ClMinY = new Int32Array(v8ClCap); v8ClMaxY = new Int32Array(v8ClCap);
    v8ClMinZ = new Int32Array(v8ClCap); v8ClMaxZ = new Int32Array(v8ClCap);
    v8ClMinU = new Int32Array(v8ClCap); v8ClMaxU = new Int32Array(v8ClCap);
    v8ClMinV = new Int32Array(v8ClCap); v8ClMaxV = new Int32Array(v8ClCap);
  }
  if (totalV > v8VCap) {
    while (v8VCap < totalV) v8VCap <<= 1;
    v8Gx = new Int32Array(v8VCap); v8Gy = new Int32Array(v8VCap); v8Gz = new Int32Array(v8VCap);
    v8SeamId = new Int32Array(v8VCap);
    v8Cav = new Uint8Array(v8VCap); v8IsBnd = new Uint8Array(v8VCap);
    v8AdjCnt = new Uint8Array(v8VCap); v8AdjV = new Uint8Array(v8VCap * 8);
    v8U16 = new Uint16Array(v8VCap); v8V16 = new Uint16Array(v8VCap);
    v8Gnx = new Float64Array(v8VCap); v8Gny = new Float64Array(v8VCap); v8Gnz = new Float64Array(v8VCap);
  }
  if (totalV > v8SvCap) {
    while (v8SvCap < totalV) v8SvCap <<= 1;
    v8SvNext = new Int32Array(v8SvCap);
    v8SvKeyLo = new Int32Array(v8SvCap); v8SvKeyHi = new Int32Array(v8SvCap);
    v8SvGx = new Int32Array(v8SvCap); v8SvGy = new Int32Array(v8SvCap); v8SvGz = new Int32Array(v8SvCap);
    v8SvCav = new Uint8Array(v8SvCap); v8SvHasAttr = new Uint8Array(v8SvCap);
    v8SvNx = new Uint8Array(v8SvCap); v8SvNy = new Uint8Array(v8SvCap); v8SvHasNor = new Uint8Array(v8SvCap);
    v8SvU = new Uint16Array(v8SvCap); v8SvV = new Uint16Array(v8SvCap); v8SvGeoCnt = new Uint16Array(v8SvCap);
    v8SvGeoX = new Float64Array(v8SvCap); v8SvGeoY = new Float64Array(v8SvCap); v8SvGeoZ = new Float64Array(v8SvCap);
    v8SvRevNextCnt = new Uint8Array(v8SvCap); v8SvRevPrevCnt = new Uint8Array(v8SvCap);
    v8SvRevNext = new Int32Array(v8SvCap * 4); v8SvRevPrev = new Int32Array(v8SvCap * 4);
  }
  if (totalT > v8TCap) {
    while (v8TCap < totalT) v8TCap <<= 1;
    v8RotIdx = new Uint8Array(v8TCap * 3);
  }
}

function v8FindOrInsertSeamVert(x: number, y: number, z: number): number {
  const h = (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) & V8_HT_MASK;
  const kLo = (x & 0x7fff) | ((y & 0x7fff) << 15);
  const kHi = z & 0x7fff;
  const curGen = v8CurGen;
  let head = -1;
  if (v8HtGen[h] === curGen) {
    head = v8HtHead[h];
    for (let id = head; id >= 0; id = v8SvNext[id]) {
      if (v8SvKeyLo[id] === kLo && v8SvKeyHi[id] === kHi) return id;
    }
  }
  const id = v8NumSv++;
  v8SvNext[id] = head;
  v8HtHead[h] = id;
  v8HtGen[h] = curGen;
  v8SvKeyLo[id] = kLo;
  v8SvKeyHi[id] = kHi;
  v8SvGx[id] = x;
  v8SvGy[id] = y;
  v8SvGz[id] = z;
  v8SvHasAttr[id] = 0;
  v8SvHasNor[id] = 0;
  v8SvGeoCnt[id] = 0;
  v8SvGeoX[id] = 0;
  v8SvGeoY[id] = 0;
  v8SvGeoZ[id] = 0;
  v8SvRevNextCnt[id] = 0;
  v8SvRevPrevCnt[id] = 0;
  return id;
}

function vmz8BuildTopology(nv: number, nt: number): void {
  const idxArr = scIdx;
  const heOpp = scHeOpp;
  const isBnd = scIsBnd;
  const parCnt = scParCnt;
  const parA = scParA;
  const parB = scParB;
  const parC = scParC;
  const adjCnt = scAdjCnt;
  const adjV = scAdjV;
  const bfCnt = v8BndFromCnt;
  const btCnt = v8BndToCnt;
  const bf = v8BndFrom;
  const bt = v8BndTo;
  const beU = v8BndEdgeU;
  const beV = v8BndEdgeV;
  const nt3 = nt * 3;

  for (let t3 = 0; t3 < nt3; t3 += 3) {
    const a = idxArr[t3], b = idxArr[t3 + 1], c0 = idxArr[t3 + 2];
    const ab = a * nv + b, bc = b * nv + c0, ca = c0 * nv + a;
    if (heOpp[ab] < 0) heOpp[ab] = c0;
    if (heOpp[bc] < 0) heOpp[bc] = a;
    if (heOpp[ca] < 0) heOpp[ca] = b;
  }
  isBnd.fill(0, 0, nv);
  parCnt.fill(0, 0, nv);
  adjCnt.fill(0, 0, nv);
  bfCnt.fill(0, 0, nv);
  btCnt.fill(0, 0, nv);
  let ec = 0;

  for (let t3 = 0; t3 < nt3; t3 += 3) {
    const a = idxArr[t3], b = idxArr[t3 + 1], c0 = idxArr[t3 + 2];

    // Edge 0: a -> b, w = c0
    let opp = heOpp[b * nv + a];
    if (opp < 0) {
      isBnd[a] = 1; isBnd[b] = 1;
      beU[ec] = a; beV[ec] = b; ec++;
      if (a < b) { const k = bfCnt[b]; if (k < 4) { bfCnt[b] = k + 1; bf[(b << 2) + k] = a; } }
      else if (b < a) { const k = btCnt[a]; if (k < 4) { btCnt[a] = k + 1; bt[(a << 2) + k] = b; } }
    } else if (a < c0 && b < c0 && opp < c0) {
      const cnt = parCnt[c0];
      if (cnt < 4) { const slot = (c0 << 2) + cnt; parCnt[c0] = cnt + 1; parA[slot] = a; parB[slot] = b; parC[slot] = opp; }
    }
    if (a < b) { const cnt = adjCnt[b]; if (cnt < 8) { adjCnt[b] = cnt + 1; adjV[(b << 3) + cnt] = a; } }
    else if (b < a) { const cnt = adjCnt[a]; if (cnt < 8) { adjCnt[a] = cnt + 1; adjV[(a << 3) + cnt] = b; } }

    // Edge 1: b -> c0, w = a
    opp = heOpp[c0 * nv + b];
    if (opp < 0) {
      isBnd[b] = 1; isBnd[c0] = 1;
      beU[ec] = b; beV[ec] = c0; ec++;
      if (b < c0) { const k = bfCnt[c0]; if (k < 4) { bfCnt[c0] = k + 1; bf[(c0 << 2) + k] = b; } }
      else if (c0 < b) { const k = btCnt[b]; if (k < 4) { btCnt[b] = k + 1; bt[(b << 2) + k] = c0; } }
    } else if (b < a && c0 < a && opp < a) {
      const cnt = parCnt[a];
      if (cnt < 4) { const slot = (a << 2) + cnt; parCnt[a] = cnt + 1; parA[slot] = b; parB[slot] = c0; parC[slot] = opp; }
    }
    if (b < c0) { const cnt = adjCnt[c0]; if (cnt < 8) { adjCnt[c0] = cnt + 1; adjV[(c0 << 3) + cnt] = b; } }
    else if (c0 < b) { const cnt = adjCnt[b]; if (cnt < 8) { adjCnt[b] = cnt + 1; adjV[(b << 3) + cnt] = c0; } }

    // Edge 2: c0 -> a, w = b
    opp = heOpp[a * nv + c0];
    if (opp < 0) {
      isBnd[c0] = 1; isBnd[a] = 1;
      beU[ec] = c0; beV[ec] = a; ec++;
      if (c0 < a) { const k = bfCnt[a]; if (k < 4) { bfCnt[a] = k + 1; bf[(a << 2) + k] = c0; } }
      else if (a < c0) { const k = btCnt[c0]; if (k < 4) { btCnt[c0] = k + 1; bt[(c0 << 2) + k] = a; } }
    } else if (c0 < b && a < b && opp < b) {
      const cnt = parCnt[b];
      if (cnt < 4) { const slot = (b << 2) + cnt; parCnt[b] = cnt + 1; parA[slot] = c0; parB[slot] = a; parC[slot] = opp; }
    }
    if (c0 < a) { const cnt = adjCnt[a]; if (cnt < 8) { adjCnt[a] = cnt + 1; adjV[(a << 3) + cnt] = c0; } }
    else if (a < c0) { const cnt = adjCnt[c0]; if (cnt < 8) { adjCnt[c0] = cnt + 1; adjV[(c0 << 3) + cnt] = a; } }
  }
  for (let t3 = 0; t3 < nt3; t3 += 3) {
    const a = idxArr[t3], b = idxArr[t3 + 1], c0 = idxArr[t3 + 2];
    heOpp[a * nv + b] = -1;
    heOpp[b * nv + c0] = -1;
    heOpp[c0 * nv + a] = -1;
  }
  v8BndEdgeCnt = ec;
}

function vmz8GatherZipCands(i: number): number {
  const cands = v8CandTmp;
  const seamTmp = v8ClSeamTmp;
  const revNextCnt = v8SvRevNextCnt;
  const revNext = v8SvRevNext;
  const revPrevCnt = v8SvRevPrevCnt;
  const revPrev = v8SvRevPrev;
  let cnt = 0;
  const fc = v8BndFromCnt[i];
  const fBase = i << 2;
  for (let k = 0; k < fc && cnt < 3; k++) {
    const uSid = seamTmp[v8BndFrom[fBase + k]];
    if (uSid < 0) continue;
    const rc = revNextCnt[uSid];
    const rBase = uSid << 2;
    for (let r = 0; r < rc && cnt < 3; r++) {
      const tSid = revNext[rBase + r];
      if ((cnt === 0) || (cnt === 1 && cands[0] !== tSid) || (cnt === 2 && cands[0] !== tSid && cands[1] !== tSid)) {
        cands[cnt++] = tSid;
      }
    }
  }
  const tc = v8BndToCnt[i];
  for (let k = 0; k < tc && cnt < 3; k++) {
    const uSid = seamTmp[v8BndTo[fBase + k]];
    if (uSid < 0) continue;
    const rc = revPrevCnt[uSid];
    const rBase = uSid << 2;
    for (let r = 0; r < rc && cnt < 3; r++) {
      const tSid = revPrev[rBase + r];
      if ((cnt === 0) || (cnt === 1 && cands[0] !== tSid) || (cnt === 2 && cands[0] !== tSid && cands[1] !== tSid)) {
        cands[cnt++] = tSid;
      }
    }
  }
  return cnt;
}

function vmz8InsertClusterBoundaryEdges(): void {
  const seamTmp = v8ClSeamTmp;
  const revNextCnt = v8SvRevNextCnt;
  const revNext = v8SvRevNext;
  const revPrevCnt = v8SvRevPrevCnt;
  const revPrev = v8SvRevPrev;
  const beU = v8BndEdgeU;
  const beV = v8BndEdgeV;
  const ec = v8BndEdgeCnt;
  for (let e = 0; e < ec; e++) {
    const sidA = seamTmp[beU[e]];
    const sidB = seamTmp[beV[e]];
    if (sidA < 0 || sidB < 0) continue;
    const nCnt = revNextCnt[sidB];
    if (nCnt < 4) {
      const b = sidB << 2;
      let dup = false;
      for (let k = 0; k < nCnt; k++) if (revNext[b + k] === sidA) { dup = true; break; }
      if (!dup) { revNext[b + nCnt] = sidA; revNextCnt[sidB] = nCnt + 1; }
    }
    const pCnt = revPrevCnt[sidA];
    if (pCnt < 4) {
      const b = sidA << 2;
      let dup = false;
      for (let k = 0; k < pCnt; k++) if (revPrev[b + k] === sidB) { dup = true; break; }
      if (!dup) { revPrev[b + pCnt] = sidB; revPrevCnt[sidA] = pCnt + 1; }
    }
  }
}

function vmz8Pass1NoUv(
  nv: number,
  posMax: number,
  hasPriorSeams: boolean,
  prevClX0: number,
  prevClY0: number,
  prevClZ0: number,
  zipBytes: Uint8Array,
  seamAttrBytes: Uint8Array,
  dxPBytes: Uint8Array,
  dyPBytes: Uint8Array,
  dzPBytes: Uint8Array,
  dxOBytes: Uint8Array,
  dyOBytes: Uint8Array,
  dzOBytes: Uint8Array,
  cavBytes: Uint8Array
): void {
  const isBnd = scIsBnd;
  const parCnt = scParCnt;
  const parA = scParA;
  const parB = scParB;
  const parC = scParC;
  const adjCnt = scAdjCnt;
  const adjV = scAdjV;
  const gxArr = scGx;
  const gyArr = scGy;
  const gzArr = scGz;
  const cavArr = scCav;
  const seamTmp = v8ClSeamTmp;
  const bfCnt = v8BndFromCnt;
  const btCnt = v8BndToCnt;
  const svGx = v8SvGx, svGy = v8SvGy, svGz = v8SvGz;
  const svCav = v8SvCav, svHasAttr = v8SvHasAttr;

  let zipPos = stZipPos, saPos = stSeamAttrPos;
  let dxPPos = stDxPPos, dyPPos = stDyPPos, dzPPos = stDzPPos;
  let dxOPos = stDxOPos, dyOPos = stDyOPos, dzOPos = stDzOPos;
  let cavPos = stCavPos;
  let minX = posMax, minY = posMax, minZ = posMax;
  let maxX = 0, maxY = 0, maxZ = 0;

  for (let i = 0; i < nv; i++) {
    const bnd = isBnd[i];
    const nPar = parCnt[i];
    let gx = 0, gy = 0, gz = 0;
    let zipped = false;
    let hitSid = -1;

    if (hasPriorSeams && (bfCnt[i] | btCnt[i]) !== 0) {
      const cCnt = vmz8GatherZipCands(i);
      if (cCnt > 0) {
        const z = zipBytes[zipPos++];
        if (z > 0) {
          hitSid = v8CandTmp[z - 1];
          gx = svGx[hitSid]; gy = svGy[hitSid]; gz = svGz[hitSid];
          zipped = true;
        }
      }
    }

    if (!zipped) {
      let px = prevClX0, py = prevClY0, pz = prevClZ0;
      let dx: number, dy: number, dz: number;
      if (nPar > 0) {
        const base = i << 2;
        const refA = parA[base], refB = parB[base], refC = parC[base];
        if (nPar === 1) {
          px = gxArr[refA] + gxArr[refB] - gxArr[refC];
          py = gyArr[refA] + gyArr[refB] - gyArr[refC];
          pz = gzArr[refA] + gzArr[refB] - gzArr[refC];
        } else if (nPar === 2) {
          const a1 = parA[base + 1], b1 = parB[base + 1], c1 = parC[base + 1];
          const sx2 = gxArr[refA] + gxArr[refB] - gxArr[refC] + gxArr[a1] + gxArr[b1] - gxArr[c1];
          const sy2 = gyArr[refA] + gyArr[refB] - gyArr[refC] + gyArr[a1] + gyArr[b1] - gyArr[c1];
          const sz2 = gzArr[refA] + gzArr[refB] - gzArr[refC] + gzArr[a1] + gzArr[b1] - gzArr[c1];
          px = sx2 >= 0 ? (sx2 + 1) >> 1 : -((1 - sx2) >> 1);
          py = sy2 >= 0 ? (sy2 + 1) >> 1 : -((1 - sy2) >> 1);
          pz = sz2 >= 0 ? (sz2 + 1) >> 1 : -((1 - sz2) >> 1);
        } else {
          let sumX = 0, sumY = 0, sumZ = 0;
          for (let k = 0; k < nPar; k++) {
            const a = parA[base + k], b = parB[base + k], c0 = parC[base + k];
            sumX += gxArr[a] + gxArr[b] - gxArr[c0];
            sumY += gyArr[a] + gyArr[b] - gyArr[c0];
            sumZ += gzArr[a] + gzArr[b] - gzArr[c0];
          }
          px = roundDivExact(sumX, nPar);
          py = roundDivExact(sumY, nPar);
          pz = roundDivExact(sumZ, nPar);
        }
        let s = dxPBytes[dxPPos++]; let u = s < 192 ? s : vmz8ReadExp192Slow(s);
        const ldx = (u >>> 1) ^ -(u & 1);
        s = dyPBytes[dyPPos++]; u = s < 192 ? s : vmz8ReadExp192Slow(s);
        const ldy = (u >>> 1) ^ -(u & 1);
        s = dzPBytes[dzPPos++]; u = s < 192 ? s : vmz8ReadExp192Slow(s);
        const ldz = (u >>> 1) ^ -(u & 1);

        const e1x = gxArr[refA] - gxArr[refC], e1y = gyArr[refA] - gyArr[refC], e1z = gzArr[refA] - gzArr[refC];
        const e2x = gxArr[refB] - gxArr[refC], e2y = gyArr[refB] - gyArr[refC], e2z = gzArr[refB] - gzArr[refC];
        const nxT = e1y * e2z - e1z * e2y;
        const nyT = e1z * e2x - e1x * e2z;
        const nzT = e1x * e2y - e1y * e2x;
        const ax = nxT < 0 ? -nxT : nxT, ay = nyT < 0 ? -nyT : nyT, az = nzT < 0 ? -nzT : nzT;
        if (az >= ax && az >= ay && az > 0) {
          dx = ldx; dy = ldy;
          const num = nxT * dx + nyT * dy;
          dz = num !== 0 ? ldz + (((-3 * num) / (4 * nzT)) | 0) : ldz;
        } else if (ay >= ax && ay > 0) {
          dx = ldx; dz = ldz;
          const num = nxT * dx + nzT * dz;
          dy = num !== 0 ? ldy + (((-3 * num) / (4 * nyT)) | 0) : ldy;
        } else if (ax > 0) {
          dy = ldy; dz = ldz;
          const num = nyT * dy + nzT * dz;
          dx = num !== 0 ? ldx + (((-3 * num) / (4 * nxT)) | 0) : ldx;
        } else {
          dx = ldx; dy = ldy; dz = ldz;
        }
      } else {
        const kCnt = adjCnt[i];
        if (kCnt === 1) {
          const u0 = adjV[i << 3];
          px = gxArr[u0]; py = gyArr[u0]; pz = gzArr[u0];
        } else if (kCnt > 1) {
          let sumX = 0, sumY = 0, sumZ = 0;
          const base = i << 3;
          for (let k = 0; k < kCnt; k++) {
            const u0 = adjV[base + k];
            sumX += gxArr[u0]; sumY += gyArr[u0]; sumZ += gzArr[u0];
          }
          px = roundDivExact(sumX, kCnt);
          py = roundDivExact(sumY, kCnt);
          pz = roundDivExact(sumZ, kCnt);
        } else if (i > 0) {
          px = gxArr[i - 1]; py = gyArr[i - 1]; pz = gzArr[i - 1];
        }
        let s = dxOBytes[dxOPos++]; let u = s < 192 ? s : vmz8ReadExp192Slow(s);
        dx = (u >>> 1) ^ -(u & 1);
        s = dyOBytes[dyOPos++]; u = s < 192 ? s : vmz8ReadExp192Slow(s);
        dy = (u >>> 1) ^ -(u & 1);
        s = dzOBytes[dzOPos++]; u = s < 192 ? s : vmz8ReadExp192Slow(s);
        dz = (u >>> 1) ^ -(u & 1);
      }
      gx = px + dx; gy = py + dy; gz = pz + dz;
    }

    gxArr[i] = gx; gyArr[i] = gy; gzArr[i] = gz;
    if (gx < minX) minX = gx;
    if (gx > maxX) maxX = gx;
    if (gy < minY) minY = gy;
    if (gy > maxY) maxY = gy;
    if (gz < minZ) minZ = gz;
    if (gz > maxZ) maxZ = gz;

    const sid = bnd !== 0 ? (zipped ? hitSid : v8FindOrInsertSeamVert(gx, gy, gz)) : -1;
    seamTmp[i] = sid;

    if (sid >= 0 && svHasAttr[sid] !== 0) {
      if (seamAttrBytes[saPos++] === 0) {
        cavArr[i] = svCav[sid];
      } else {
        const cs = cavBytes[cavPos++];
        cavArr[i] = (svCav[sid] + ((cs >>> 1) ^ -(cs & 1))) & 0x3f;
      }
    } else {
      let pcav = 32;
      if (nPar === 1) {
        const base = i << 2;
        pcav = (cavArr[parA[base]] + cavArr[parB[base]] + 1) >> 1;
      } else if (nPar > 1) {
        let sumCav = 0;
        const base = i << 2;
        for (let k = 0; k < nPar; k++) sumCav += cavArr[parA[base + k]] + cavArr[parB[base + k]];
        pcav = ((sumCav + nPar) / (nPar << 1)) | 0;
      } else {
        const kCnt = adjCnt[i];
        if (kCnt === 1) pcav = cavArr[adjV[i << 3]];
        else if (kCnt > 1) {
          let sumCav = 0;
          const base = i << 3;
          for (let k = 0; k < kCnt; k++) sumCav += cavArr[adjV[base + k]];
          pcav = roundDivExact(sumCav, kCnt);
        } else if (i > 0) pcav = cavArr[i - 1];
      }
      const cs = cavBytes[cavPos++];
      const cv = (pcav + ((cs >>> 1) ^ -(cs & 1))) & 0x3f;
      cavArr[i] = cv;
      if (sid >= 0) { svCav[sid] = cv; svHasAttr[sid] = 1; }
    }
  }

  stZipPos = zipPos; stSeamAttrPos = saPos;
  stDxPPos = dxPPos; stDyPPos = dyPPos; stDzPPos = dzPPos;
  stDxOPos = dxOPos; stDyOPos = dyOPos; stDzOPos = dzOPos;
  stCavPos = cavPos;
  stMinX = minX; stMaxX = maxX; stMinY = minY; stMaxY = maxY; stMinZ = minZ; stMaxZ = maxZ;
}

function vmz8Pass1Uv(
  nv: number,
  posMax: number,
  hasPriorSeams: boolean,
  prevClX0: number,
  prevClY0: number,
  prevClZ0: number,
  prevClU0: number,
  prevClV0: number,
  zipBytes: Uint8Array,
  seamAttrBytes: Uint8Array,
  dxPBytes: Uint8Array,
  dyPBytes: Uint8Array,
  dzPBytes: Uint8Array,
  dxOBytes: Uint8Array,
  dyOBytes: Uint8Array,
  dzOBytes: Uint8Array,
  uvUBytes: Uint8Array,
  uvVBytes: Uint8Array
): void {
  const isBnd = scIsBnd;
  const parCnt = scParCnt;
  const parA = scParA;
  const parB = scParB;
  const parC = scParC;
  const adjCnt = scAdjCnt;
  const adjV = scAdjV;
  const gxArr = scGx;
  const gyArr = scGy;
  const gzArr = scGz;
  const u16Arr = scU16;
  const v16Arr = scV16;
  const seamTmp = v8ClSeamTmp;
  const bfCnt = v8BndFromCnt;
  const btCnt = v8BndToCnt;
  const svGx = v8SvGx, svGy = v8SvGy, svGz = v8SvGz;
  const svU = v8SvU, svV = v8SvV, svHasAttr = v8SvHasAttr;

  let zipPos = stZipPos, saPos = stSeamAttrPos;
  let dxPPos = stDxPPos, dyPPos = stDyPPos, dzPPos = stDzPPos;
  let dxOPos = stDxOPos, dyOPos = stDyOPos, dzOPos = stDzOPos;
  let uvUPos = stUvUPos, uvVPos = stUvVPos;
  let minX = posMax, minY = posMax, minZ = posMax;
  let maxX = 0, maxY = 0, maxZ = 0;
  let minU = 65535, maxU = 0, minV = 65535, maxV = 0;

  for (let i = 0; i < nv; i++) {
    const bnd = isBnd[i];
    const nPar = parCnt[i];
    const basePar = i << 2;
    const refA = nPar > 0 ? parA[basePar] : -1;
    const refB = nPar > 0 ? parB[basePar] : -1;
    const refC = nPar > 0 ? parC[basePar] : -1;
    let gx = 0, gy = 0, gz = 0;
    let zipped = false;
    let hitSid = -1;
    let e1x = 0, e1y = 0, e1z = 0, e2x = 0, e2y = 0, e2z = 0;
    let hasEdges = false;

    if (hasPriorSeams && (bfCnt[i] | btCnt[i]) !== 0) {
      const cCnt = vmz8GatherZipCands(i);
      if (cCnt > 0) {
        const z = zipBytes[zipPos++];
        if (z > 0) {
          hitSid = v8CandTmp[z - 1];
          gx = svGx[hitSid]; gy = svGy[hitSid]; gz = svGz[hitSid];
          zipped = true;
        }
      }
    }

    if (!zipped) {
      let px = prevClX0, py = prevClY0, pz = prevClZ0;
      let dx: number, dy: number, dz: number;
      if (nPar > 0) {
        const gAx = gxArr[refA], gAy = gyArr[refA], gAz = gzArr[refA];
        const gBx = gxArr[refB], gBy = gyArr[refB], gBz = gzArr[refB];
        const gCx = gxArr[refC], gCy = gyArr[refC], gCz = gzArr[refC];
        if (nPar === 1) {
          px = gAx + gBx - gCx;
          py = gAy + gBy - gCy;
          pz = gAz + gBz - gCz;
        } else if (nPar === 2) {
          const a1 = parA[basePar + 1], b1 = parB[basePar + 1], c1 = parC[basePar + 1];
          const sx2 = gAx + gBx - gCx + gxArr[a1] + gxArr[b1] - gxArr[c1];
          const sy2 = gAy + gBy - gCy + gyArr[a1] + gyArr[b1] - gyArr[c1];
          const sz2 = gAz + gBz - gCz + gzArr[a1] + gzArr[b1] - gzArr[c1];
          px = sx2 >= 0 ? (sx2 + 1) >> 1 : -((1 - sx2) >> 1);
          py = sy2 >= 0 ? (sy2 + 1) >> 1 : -((1 - sy2) >> 1);
          pz = sz2 >= 0 ? (sz2 + 1) >> 1 : -((1 - sz2) >> 1);
        } else {
          let sumX = gAx + gBx - gCx, sumY = gAy + gBy - gCy, sumZ = gAz + gBz - gCz;
          for (let k = 1; k < nPar; k++) {
            const a = parA[basePar + k], b = parB[basePar + k], c0 = parC[basePar + k];
            sumX += gxArr[a] + gxArr[b] - gxArr[c0];
            sumY += gyArr[a] + gyArr[b] - gyArr[c0];
            sumZ += gzArr[a] + gzArr[b] - gzArr[c0];
          }
          px = roundDivExact(sumX, nPar);
          py = roundDivExact(sumY, nPar);
          pz = roundDivExact(sumZ, nPar);
        }
        let s = dxPBytes[dxPPos++]; let u = s < 192 ? s : vmz8ReadExp192Slow(s);
        const ldx = (u >>> 1) ^ -(u & 1);
        s = dyPBytes[dyPPos++]; u = s < 192 ? s : vmz8ReadExp192Slow(s);
        const ldy = (u >>> 1) ^ -(u & 1);
        s = dzPBytes[dzPPos++]; u = s < 192 ? s : vmz8ReadExp192Slow(s);
        const ldz = (u >>> 1) ^ -(u & 1);

        e1x = gAx - gCx; e1y = gAy - gCy; e1z = gAz - gCz;
        e2x = gBx - gCx; e2y = gBy - gCy; e2z = gBz - gCz;
        hasEdges = true;
        const nxT = e1y * e2z - e1z * e2y;
        const nyT = e1z * e2x - e1x * e2z;
        const nzT = e1x * e2y - e1y * e2x;
        const ax = nxT < 0 ? -nxT : nxT, ay = nyT < 0 ? -nyT : nyT, az = nzT < 0 ? -nzT : nzT;
        if (az >= ax && az >= ay && az > 0) {
          dx = ldx; dy = ldy;
          const num = nxT * dx + nyT * dy;
          dz = num !== 0 ? ldz + (((-3 * num) / (4 * nzT)) | 0) : ldz;
        } else if (ay >= ax && ay > 0) {
          dx = ldx; dz = ldz;
          const num = nxT * dx + nzT * dz;
          dy = num !== 0 ? ldy + (((-3 * num) / (4 * nyT)) | 0) : ldy;
        } else if (ax > 0) {
          dy = ldy; dz = ldz;
          const num = nyT * dy + nzT * dz;
          dx = num !== 0 ? ldx + (((-3 * num) / (4 * nxT)) | 0) : ldx;
        } else {
          dx = ldx; dy = ldy; dz = ldz;
        }
      } else {
        const kCnt = adjCnt[i];
        if (kCnt === 1) {
          const u0 = adjV[i << 3];
          px = gxArr[u0]; py = gyArr[u0]; pz = gzArr[u0];
        } else if (kCnt > 1) {
          let sumX = 0, sumY = 0, sumZ = 0;
          const base = i << 3;
          for (let k = 0; k < kCnt; k++) {
            const u0 = adjV[base + k];
            sumX += gxArr[u0]; sumY += gyArr[u0]; sumZ += gzArr[u0];
          }
          px = roundDivExact(sumX, kCnt);
          py = roundDivExact(sumY, kCnt);
          pz = roundDivExact(sumZ, kCnt);
        } else if (i > 0) {
          px = gxArr[i - 1]; py = gyArr[i - 1]; pz = gzArr[i - 1];
        }
        let s = dxOBytes[dxOPos++]; let u = s < 192 ? s : vmz8ReadExp192Slow(s);
        dx = (u >>> 1) ^ -(u & 1);
        s = dyOBytes[dyOPos++]; u = s < 192 ? s : vmz8ReadExp192Slow(s);
        dy = (u >>> 1) ^ -(u & 1);
        s = dzOBytes[dzOPos++]; u = s < 192 ? s : vmz8ReadExp192Slow(s);
        dz = (u >>> 1) ^ -(u & 1);
      }
      gx = px + dx; gy = py + dy; gz = pz + dz;
    }

    gxArr[i] = gx; gyArr[i] = gy; gzArr[i] = gz;
    if (gx < minX) minX = gx;
    if (gx > maxX) maxX = gx;
    if (gy < minY) minY = gy;
    if (gy > maxY) maxY = gy;
    if (gz < minZ) minZ = gz;
    if (gz > maxZ) maxZ = gz;

    const sid = bnd !== 0 ? (zipped ? hitSid : v8FindOrInsertSeamVert(gx, gy, gz)) : -1;
    seamTmp[i] = sid;

    let qu: number, qv: number;
    if (sid >= 0 && svHasAttr[sid] !== 0 && seamAttrBytes[saPos++] === 0) {
      qu = svU[sid]; qv = svV[sid];
    } else {
      let pu = prevClU0, pv = prevClV0;
      if (nPar > 0) {
        if (!hasEdges) {
          e1x = gxArr[refA] - gxArr[refC]; e1y = gyArr[refA] - gyArr[refC]; e1z = gzArr[refA] - gzArr[refC];
          e2x = gxArr[refB] - gxArr[refC]; e2y = gyArr[refB] - gyArr[refC]; e2z = gzArr[refB] - gzArr[refC];
        }
        const dpx = gx - gxArr[refC], dpy = gy - gyArr[refC], dpz = gz - gzArr[refC];
        const m =
          (e1x < 0 ? -e1x : e1x) | (e1y < 0 ? -e1y : e1y) | (e1z < 0 ? -e1z : e1z) |
          (e2x < 0 ? -e2x : e2x) | (e2y < 0 ? -e2y : e2y) | (e2z < 0 ? -e2z : e2z) |
          (dpx < 0 ? -dpx : dpx) | (dpy < 0 ? -dpy : dpy) | (dpz < 0 ? -dpz : dpz);
        const sh = m > 255 ? 24 - Math.clz32(m) : 0;
        const a1x = e1x >> sh, a1y = e1y >> sh, a1z = e1z >> sh;
        const a2x = e2x >> sh, a2y = e2y >> sh, a2z = e2z >> sh;
        const bpx = dpx >> sh, bpy = dpy >> sh, bpz = dpz >> sh;
        const d11 = a1x * a1x + a1y * a1y + a1z * a1z;
        const d12 = a1x * a2x + a1y * a2y + a1z * a2z;
        const d22 = a2x * a2x + a2y * a2y + a2z * a2z;
        const det = d11 * d22 - d12 * d12;
        let baryOk = false;
        if (det > 0) {
          const r1 = bpx * a1x + bpy * a1y + bpz * a1z;
          const r2 = bpx * a2x + bpy * a2y + bpz * a2z;
          const alQ = (((r1 * d22 - r2 * d12) * 256) / det) | 0;
          const beQ2 = (((d11 * r2 - d12 * r1) * 256) / det) | 0;
          if (alQ > -1024 && alQ < 1024 && beQ2 > -1024 && beQ2 < 1024) {
            const uC = u16Arr[refC], vC = v16Arr[refC];
            const duA = ((u16Arr[refA] - uC + 32768) & 0xffff) - 32768;
            const duB = ((u16Arr[refB] - uC + 32768) & 0xffff) - 32768;
            const dvA = ((v16Arr[refA] - vC + 32768) & 0xffff) - 32768;
            const dvB = ((v16Arr[refB] - vC + 32768) & 0xffff) - 32768;
            const su = alQ * duA + beQ2 * duB;
            const sv = alQ * dvA + beQ2 * dvB;
            pu = (uC + (su >= 0 ? su >> 8 : -((-su) >> 8))) & 0xffff;
            pv = (vC + (sv >= 0 ? sv >> 8 : -((-sv) >> 8))) & 0xffff;
            baryOk = true;
          }
        }
        if (!baryOk) {
          if (nPar === 1) {
            pu = u16Arr[refA] + u16Arr[refB] - u16Arr[refC];
            pv = v16Arr[refA] + v16Arr[refB] - v16Arr[refC];
          } else if (nPar === 2) {
            const a1 = parA[basePar + 1], b1 = parB[basePar + 1], c1 = parC[basePar + 1];
            const su2 = u16Arr[refA] + u16Arr[refB] - u16Arr[refC] + u16Arr[a1] + u16Arr[b1] - u16Arr[c1];
            const sv2 = v16Arr[refA] + v16Arr[refB] - v16Arr[refC] + v16Arr[a1] + v16Arr[b1] - v16Arr[c1];
            pu = su2 >= 0 ? (su2 + 1) >> 1 : -((1 - su2) >> 1);
            pv = sv2 >= 0 ? (sv2 + 1) >> 1 : -((1 - sv2) >> 1);
          } else {
            let sumU = 0, sumV = 0;
            for (let k = 0; k < nPar; k++) {
              const a = parA[basePar + k], b = parB[basePar + k], c0 = parC[basePar + k];
              sumU += u16Arr[a] + u16Arr[b] - u16Arr[c0];
              sumV += v16Arr[a] + v16Arr[b] - v16Arr[c0];
            }
            pu = roundDivExact(sumU, nPar);
            pv = roundDivExact(sumV, nPar);
          }
        }
      } else {
        const kCnt = adjCnt[i];
        if (kCnt === 1) {
          const u0 = adjV[i << 3]; pu = u16Arr[u0]; pv = v16Arr[u0];
        } else if (kCnt > 1) {
          let sumU = 0, sumV = 0;
          const base = i << 3;
          for (let k = 0; k < kCnt; k++) { const u0 = adjV[base + k]; sumU += u16Arr[u0]; sumV += v16Arr[u0]; }
          pu = roundDivExact(sumU, kCnt); pv = roundDivExact(sumV, kCnt);
        } else if (i > 0) { pu = u16Arr[i - 1]; pv = v16Arr[i - 1]; }
      }
      let s = uvUBytes[uvUPos++]; let u = s < 192 ? s : vmz8ReadExp192Slow(s);
      qu = (pu + ((u >>> 1) ^ -(u & 1))) & 0xffff;
      s = uvVBytes[uvVPos++]; u = s < 192 ? s : vmz8ReadExp192Slow(s);
      qv = (pv + ((u >>> 1) ^ -(u & 1))) & 0xffff;
      if (sid >= 0 && svHasAttr[sid] === 0) { svU[sid] = qu; svV[sid] = qv; svHasAttr[sid] = 1; }
    }

    u16Arr[i] = qu; v16Arr[i] = qv;
    if (qu < minU) minU = qu;
    if (qu > maxU) maxU = qu;
    if (qv < minV) minV = qv;
    if (qv > maxV) maxV = qv;
  }

  stZipPos = zipPos; stSeamAttrPos = saPos;
  stDxPPos = dxPPos; stDyPPos = dyPPos; stDzPPos = dzPPos;
  stDxOPos = dxOPos; stDyOPos = dyOPos; stDzOPos = dzOPos;
  stUvUPos = uvUPos; stUvVPos = uvVPos;
  stMinX = minX; stMaxX = maxX; stMinY = minY; stMaxY = maxY; stMinZ = minZ; stMaxZ = maxZ;
  stMinU = minU; stMaxU = maxU; stMinV = minV; stMaxV = maxV;
}

function vmz8Pass2PackNoUv(
  outU32: Uint32Array,
  wStart: number,
  vOff: number,
  tOff: number,
  nv: number,
  nt: number,
  bx: number,
  by: number,
  bz: number,
  idxBits: number,
  triDeltaBits: number,
  triBits: number,
  minX: number,
  minY: number,
  minZ: number,
  seamNorBytes: Uint8Array,
  nxIntBytes: Uint8Array,
  nyIntBytes: Uint8Array,
  nxBndBytes: Uint8Array,
  nyBndBytes: Uint8Array
): void {
  const gxArr = v8Gx, gyArr = v8Gy, gzArr = v8Gz;
  const cavArr = v8Cav, isBnd = v8IsBnd, seamId = v8SeamId;
  const adjCnt = v8AdjCnt, adjV = v8AdjV;
  const gnxArr = v8Gnx, gnyArr = v8Gny, gnzArr = v8Gnz;
  const svGeoX = v8SvGeoX, svGeoY = v8SvGeoY, svGeoZ = v8SvGeoZ, svGeoCnt = v8SvGeoCnt;
  const svNx = v8SvNx, svNy = v8SvNy, svHasNor = v8SvHasNor;
  const dnxArr = scDnx, dnyArr = scDny;
  const rotArr = v8RotIdx;

  let snPos = stSeamNorPos;
  let nxIntPos = stNxIntPos, nyIntPos = stNyIntPos;
  let nxBndPos = stNxBndPos, nyBndPos = stNyBndPos;
  let wPos = wStart, wAcc = 0, wBits = 0;
  const bxMask = (1 << bx) - 1, byMask = (1 << by) - 1, bzMask = (1 << bz) - 1;
  const bxy = bx + by, bxyz = bxy + bz;
  const fusePos = bxyz <= 31;
  const idxMask = (1 << idxBits) - 1, dMask = (1 << triDeltaBits) - 1;

  for (let i = 0; i < nv; i++) {
    const vi = vOff + i;
    let nx: number, ny: number;
    const bnd = isBnd[vi];
    let needOct = true;
    let gnx = 0, gny = 0, gnz = 0;
    let sid = -1;
    if (bnd === 0) {
      gnx = gnxArr[vi]; gny = gnyArr[vi]; gnz = gnzArr[vi];
    } else {
      sid = seamId[vi];
      if (svHasNor[sid] !== 0) {
        needOct = false;
        if (seamNorBytes[snPos++] === 0) {
          nx = svNx[sid]; ny = svNy[sid];
        } else {
          const sNx = nxBndBytes[nxBndPos++], sNy = nyBndBytes[nyBndPos++];
          nx = (svNx[sid] + ((sNx >>> 1) ^ -(sNx & 1))) & 0xff;
          ny = (svNy[sid] + ((sNy >>> 1) ^ -(sNy & 1))) & 0xff;
        }
        dnxArr[i] = 0; dnyArr[i] = 0;
      } else {
        gnx = svGeoX[sid]; gny = svGeoY[sid]; gnz = svGeoZ[sid];
      }
    }
    if (needOct) {
      const nLen = Math.sqrt(gnx * gnx + gny * gny + gnz * gnz);
      if (nLen > 1e-12) { gnx /= nLen; gny /= nLen; gnz /= nLen; }
      else { gnx = 0; gny = 1; gnz = 0; }
      const l1 = Math.abs(gnx) + Math.abs(gny) + Math.abs(gnz);
      let ox = l1 > 1e-12 ? gnx / l1 : 0, oy = l1 > 1e-12 ? gny / l1 : 0;
      if (gnz < 0) { const tx = (1 - Math.abs(oy)) * (ox >= 0 ? 1 : -1); oy = (1 - Math.abs(ox)) * (oy >= 0 ? 1 : -1); ox = tx; }
      let ix = Math.floor(ox * 127 + 0.5); if (ix < -127) ix = -127; else if (ix > 127) ix = 127;
      let iy = Math.floor(oy * 127 + 0.5); if (iy < -127) iy = -127; else if (iy > 127) iy = 127;
      let dnx: number, dny: number;
      if (bnd === 0 || svGeoCnt[sid] >= 2) {
        const sNx = nxIntBytes[nxIntPos++], sNy = nyIntBytes[nyIntPos++];
        dnx = (sNx >>> 1) ^ -(sNx & 1);
        dny = (sNy >>> 1) ^ -(sNy & 1);
      } else {
        let sxR = 0, syR = 0, kR = 0;
        const kCnt = adjCnt[vi];
        const base = vi << 3;
        for (let k = 0; k < kCnt; k++) {
          const u0 = adjV[base + k];
          if (isBnd[vOff + u0] !== 0) { sxR += dnxArr[u0]; syR += dnyArr[u0]; kR++; }
        }
        const pRx = kR > 0 ? ((sxR / (kR << 1)) | 0) : 0;
        const pRy = kR > 0 ? ((syR / (kR << 1)) | 0) : 0;
        const sNx = nxBndBytes[nxBndPos++], sNy = nyBndBytes[nyBndPos++];
        dnx = (pRx + ((sNx >>> 1) ^ -(sNx & 1))) & 0xff; if (dnx >= 128) dnx -= 256;
        dny = (pRy + ((sNy >>> 1) ^ -(sNy & 1))) & 0xff; if (dny >= 128) dny -= 256;
      }
      dnxArr[i] = dnx; dnyArr[i] = dny;
      nx = (((ix + 128) & 0xff) + dnx) & 0xff;
      ny = (((iy + 128) & 0xff) + dny) & 0xff;
      if (bnd !== 0) { svNx[sid] = nx; svNy[sid] = ny; svHasNor[sid] = 1; }
    }

    if (fusePos) {
      if (bxyz > 0) {
        const v = ((gxArr[vi] - minX) & bxMask) | (((gyArr[vi] - minY) & byMask) << bx) | (((gzArr[vi] - minZ) & bzMask) << bxy);
        wAcc |= v << wBits; wBits += bxyz;
        if (wBits >= 32) { outU32[wPos++] = wAcc >>> 0; wBits -= 32; wAcc = wBits > 0 ? (v >>> (bxyz - wBits)) : 0; }
      }
    } else {
      if (bx > 0) {
        const v = (gxArr[vi] - minX) & bxMask;
        wAcc |= v << wBits; wBits += bx;
        if (wBits >= 32) { outU32[wPos++] = wAcc >>> 0; wBits -= 32; wAcc = wBits > 0 ? (v >>> (bx - wBits)) : 0; }
      }
      if (by > 0) {
        const v = (gyArr[vi] - minY) & byMask;
        wAcc |= v << wBits; wBits += by;
        if (wBits >= 32) { outU32[wPos++] = wAcc >>> 0; wBits -= 32; wAcc = wBits > 0 ? (v >>> (by - wBits)) : 0; }
      }
      if (bz > 0) {
        const v = (gzArr[vi] - minZ) & bzMask;
        wAcc |= v << wBits; wBits += bz;
        if (wBits >= 32) { outU32[wPos++] = wAcc >>> 0; wBits -= 32; wAcc = wBits > 0 ? (v >>> (bz - wBits)) : 0; }
      }
    }
    {
      const v = nx! | (ny! << 8) | ((cavArr[vi] & 0x3f) << 16);
      wAcc |= v << wBits; wBits += 22;
      if (wBits >= 32) { outU32[wPos++] = wAcc >>> 0; wBits -= 32; wAcc = wBits > 0 ? (v >>> (22 - wBits)) : 0; }
    }
  }

  const d2Shift = idxBits + triDeltaBits;
  for (let t3 = tOff * 3, end3 = (tOff + nt) * 3; t3 < end3; t3 += 3) {
    const v0 = rotArr[t3], v1 = rotArr[t3 + 1], v2 = rotArr[t3 + 2];
    const packedTri = (v0 & idxMask) | (((v1 - v0) & dMask) << idxBits) | (((v2 - v0) & dMask) << d2Shift);
    wAcc |= packedTri << wBits; wBits += triBits;
    if (wBits >= 32) { outU32[wPos++] = wAcc >>> 0; wBits -= 32; wAcc = wBits > 0 ? (packedTri >>> (triBits - wBits)) : 0; }
  }
  if (wBits > 0) outU32[wPos] = wAcc >>> 0;

  stSeamNorPos = snPos;
  stNxIntPos = nxIntPos; stNyIntPos = nyIntPos;
  stNxBndPos = nxBndPos; stNyBndPos = nyBndPos;
}

function vmz8Pass2PackUv(
  outU32: Uint32Array,
  wStart: number,
  vOff: number,
  tOff: number,
  nv: number,
  nt: number,
  bx: number,
  by: number,
  bz: number,
  bu: number,
  bv: number,
  idxBits: number,
  triDeltaBits: number,
  triBits: number,
  minX: number,
  minY: number,
  minZ: number,
  minU: number,
  minV: number,
  seamNorBytes: Uint8Array,
  nxIntBytes: Uint8Array,
  nyIntBytes: Uint8Array,
  nxBndBytes: Uint8Array,
  nyBndBytes: Uint8Array
): void {
  const gxArr = v8Gx, gyArr = v8Gy, gzArr = v8Gz;
  const u16Arr = v8U16, v16Arr = v8V16;
  const isBnd = v8IsBnd, seamId = v8SeamId;
  const adjCnt = v8AdjCnt, adjV = v8AdjV;
  const gnxArr = v8Gnx, gnyArr = v8Gny, gnzArr = v8Gnz;
  const svGeoX = v8SvGeoX, svGeoY = v8SvGeoY, svGeoZ = v8SvGeoZ, svGeoCnt = v8SvGeoCnt;
  const svNx = v8SvNx, svNy = v8SvNy, svHasNor = v8SvHasNor;
  const dnxArr = scDnx, dnyArr = scDny;
  const rotArr = v8RotIdx;

  let snPos = stSeamNorPos;
  let nxIntPos = stNxIntPos, nyIntPos = stNyIntPos;
  let nxBndPos = stNxBndPos, nyBndPos = stNyBndPos;
  let wPos = wStart, wAcc = 0, wBits = 0;
  const bxMask = (1 << bx) - 1, byMask = (1 << by) - 1, bzMask = (1 << bz) - 1;
  const buMask = (1 << bu) - 1, bvMask = (1 << bv) - 1;
  const bxy = bx + by, bxyz = bxy + bz;
  const fusePos = bxyz <= 31;
  const buv = bu + bv;
  const fuseUv = buv <= 31;
  const idxMask = (1 << idxBits) - 1, dMask = (1 << triDeltaBits) - 1;

  for (let i = 0; i < nv; i++) {
    const vi = vOff + i;
    let nx: number, ny: number;
    const bnd = isBnd[vi];
    let needOct = true;
    let gnx = 0, gny = 0, gnz = 0;
    let sid = -1;
    if (bnd === 0) {
      gnx = gnxArr[vi]; gny = gnyArr[vi]; gnz = gnzArr[vi];
    } else {
      sid = seamId[vi];
      if (svHasNor[sid] !== 0) {
        needOct = false;
        if (seamNorBytes[snPos++] === 0) {
          nx = svNx[sid]; ny = svNy[sid];
        } else {
          const sNx = nxBndBytes[nxBndPos++], sNy = nyBndBytes[nyBndPos++];
          nx = (svNx[sid] + ((sNx >>> 1) ^ -(sNx & 1))) & 0xff;
          ny = (svNy[sid] + ((sNy >>> 1) ^ -(sNy & 1))) & 0xff;
        }
        dnxArr[i] = 0; dnyArr[i] = 0;
      } else {
        gnx = svGeoX[sid]; gny = svGeoY[sid]; gnz = svGeoZ[sid];
      }
    }
    if (needOct) {
      const nLen = Math.sqrt(gnx * gnx + gny * gny + gnz * gnz);
      if (nLen > 1e-12) { gnx /= nLen; gny /= nLen; gnz /= nLen; }
      else { gnx = 0; gny = 1; gnz = 0; }
      const l1 = Math.abs(gnx) + Math.abs(gny) + Math.abs(gnz);
      let ox = l1 > 1e-12 ? gnx / l1 : 0, oy = l1 > 1e-12 ? gny / l1 : 0;
      if (gnz < 0) { const tx = (1 - Math.abs(oy)) * (ox >= 0 ? 1 : -1); oy = (1 - Math.abs(ox)) * (oy >= 0 ? 1 : -1); ox = tx; }
      let ix = Math.floor(ox * 127 + 0.5); if (ix < -127) ix = -127; else if (ix > 127) ix = 127;
      let iy = Math.floor(oy * 127 + 0.5); if (iy < -127) iy = -127; else if (iy > 127) iy = 127;
      let dnx: number, dny: number;
      if (bnd === 0 || svGeoCnt[sid] >= 2) {
        const sNx = nxIntBytes[nxIntPos++], sNy = nyIntBytes[nyIntPos++];
        dnx = (sNx >>> 1) ^ -(sNx & 1);
        dny = (sNy >>> 1) ^ -(sNy & 1);
      } else {
        let sxR = 0, syR = 0, kR = 0;
        const kCnt = adjCnt[vi];
        const base = vi << 3;
        for (let k = 0; k < kCnt; k++) {
          const u0 = adjV[base + k];
          if (isBnd[vOff + u0] !== 0) { sxR += dnxArr[u0]; syR += dnyArr[u0]; kR++; }
        }
        const pRx = kR > 0 ? ((sxR / (kR << 1)) | 0) : 0;
        const pRy = kR > 0 ? ((syR / (kR << 1)) | 0) : 0;
        const sNx = nxBndBytes[nxBndPos++], sNy = nyBndBytes[nyBndPos++];
        dnx = (pRx + ((sNx >>> 1) ^ -(sNx & 1))) & 0xff; if (dnx >= 128) dnx -= 256;
        dny = (pRy + ((sNy >>> 1) ^ -(sNy & 1))) & 0xff; if (dny >= 128) dny -= 256;
      }
      dnxArr[i] = dnx; dnyArr[i] = dny;
      nx = (((ix + 128) & 0xff) + dnx) & 0xff;
      ny = (((iy + 128) & 0xff) + dny) & 0xff;
      if (bnd !== 0) { svNx[sid] = nx; svNy[sid] = ny; svHasNor[sid] = 1; }
    }

    if (fusePos) {
      if (bxyz > 0) {
        const v = ((gxArr[vi] - minX) & bxMask) | (((gyArr[vi] - minY) & byMask) << bx) | (((gzArr[vi] - minZ) & bzMask) << bxy);
        wAcc |= v << wBits; wBits += bxyz;
        if (wBits >= 32) { outU32[wPos++] = wAcc >>> 0; wBits -= 32; wAcc = wBits > 0 ? (v >>> (bxyz - wBits)) : 0; }
      }
    } else {
      if (bx > 0) {
        const v = (gxArr[vi] - minX) & bxMask;
        wAcc |= v << wBits; wBits += bx;
        if (wBits >= 32) { outU32[wPos++] = wAcc >>> 0; wBits -= 32; wAcc = wBits > 0 ? (v >>> (bx - wBits)) : 0; }
      }
      if (by > 0) {
        const v = (gyArr[vi] - minY) & byMask;
        wAcc |= v << wBits; wBits += by;
        if (wBits >= 32) { outU32[wPos++] = wAcc >>> 0; wBits -= 32; wAcc = wBits > 0 ? (v >>> (by - wBits)) : 0; }
      }
      if (bz > 0) {
        const v = (gzArr[vi] - minZ) & bzMask;
        wAcc |= v << wBits; wBits += bz;
        if (wBits >= 32) { outU32[wPos++] = wAcc >>> 0; wBits -= 32; wAcc = wBits > 0 ? (v >>> (bz - wBits)) : 0; }
      }
    }
    {
      const v = nx! | (ny! << 8);
      wAcc |= v << wBits; wBits += 16;
      if (wBits >= 32) { outU32[wPos++] = wAcc >>> 0; wBits -= 32; wAcc = wBits > 0 ? (v >>> (16 - wBits)) : 0; }
    }
    if (fuseUv) {
      if (buv > 0) {
        const v = ((u16Arr[vi] - minU) & buMask) | (((v16Arr[vi] - minV) & bvMask) << bu);
        wAcc |= v << wBits; wBits += buv;
        if (wBits >= 32) { outU32[wPos++] = wAcc >>> 0; wBits -= 32; wAcc = wBits > 0 ? (v >>> (buv - wBits)) : 0; }
      }
    } else {
      if (bu > 0) {
        const v = (u16Arr[vi] - minU) & buMask;
        wAcc |= v << wBits; wBits += bu;
        if (wBits >= 32) { outU32[wPos++] = wAcc >>> 0; wBits -= 32; wAcc = wBits > 0 ? (v >>> (bu - wBits)) : 0; }
      }
      if (bv > 0) {
        const v = (v16Arr[vi] - minV) & bvMask;
        wAcc |= v << wBits; wBits += bv;
        if (wBits >= 32) { outU32[wPos++] = wAcc >>> 0; wBits -= 32; wAcc = wBits > 0 ? (v >>> (bv - wBits)) : 0; }
      }
    }
  }

  const d2Shift = idxBits + triDeltaBits;
  for (let t3 = tOff * 3, end3 = (tOff + nt) * 3; t3 < end3; t3 += 3) {
    const v0 = rotArr[t3], v1 = rotArr[t3 + 1], v2 = rotArr[t3 + 2];
    const packedTri = (v0 & idxMask) | (((v1 - v0) & dMask) << idxBits) | (((v2 - v0) & dMask) << d2Shift);
    wAcc |= packedTri << wBits; wBits += triBits;
    if (wBits >= 32) { outU32[wPos++] = wAcc >>> 0; wBits -= 32; wAcc = wBits > 0 ? (packedTri >>> (triBits - wBits)) : 0; }
  }
  if (wBits > 0) outU32[wPos] = wAcc >>> 0;

  stSeamNorPos = snPos;
  stNxIntPos = nxIntPos; stNyIntPos = nyIntPos;
  stNxBndPos = nxBndPos; stNyBndPos = nyBndPos;
}

function vmz8CommitClusterAndGeoN(
  vOff: number,
  tOff: number,
  nv: number,
  nt: number,
  hasUvs: boolean,
  sx: number,
  sy: number,
  sz: number
): void {
  const gnxA = v8Gnx, gnyA = v8Gny, gnzA = v8Gnz;
  const gxA = v8Gx, gyA = v8Gy, gzA = v8Gz;
  const bndA = v8IsBnd, sidA = v8SeamId, adjCA = v8AdjCnt, adjVA = v8AdjV;
  for (let i = 0; i < nv; i++) {
    const vi = vOff + i;
    gxA[vi] = scGx[i]; gyA[vi] = scGy[i]; gzA[vi] = scGz[i];
    gnxA[vi] = 0; gnyA[vi] = 0; gnzA[vi] = 0;
    const bnd = scIsBnd[i];
    bndA[vi] = bnd;
    sidA[vi] = v8ClSeamTmp[i];
    if (bnd !== 0) {
      const kCnt = scAdjCnt[i];
      adjCA[vi] = kCnt;
      const dstB = vi << 3;
      const srcB = i << 3;
      for (let k = 0; k < kCnt; k++) adjVA[dstB + k] = scAdjV[srcB + k];
    }
  }
  if (!hasUvs) {
    for (let i = 0; i < nv; i++) v8Cav[vOff + i] = scCav[i];
  } else {
    for (let i = 0; i < nv; i++) { v8U16[vOff + i] = scU16[i]; v8V16[vOff + i] = scV16[i]; }
  }
  const idxA = scIdx, rotSrc = scRotIdx, rotDst = v8RotIdx;
  const nt3 = nt * 3;
  const tOff3 = tOff * 3;
  for (let t3 = 0; t3 < nt3; t3 += 3) {
    const n0 = idxA[t3], n1 = idxA[t3 + 1], n2 = idxA[t3 + 2];
    const e1x = (scGx[n1] - scGx[n0]) * sx;
    const e1y = (scGy[n1] - scGy[n0]) * sy;
    const e1z = (scGz[n1] - scGz[n0]) * sz;
    const e2x = (scGx[n2] - scGx[n0]) * sx;
    const e2y = (scGy[n2] - scGy[n0]) * sy;
    const e2z = (scGz[n2] - scGz[n0]) * sz;
    const cx = e1y * e2z - e1z * e2y;
    const cy = e1z * e2x - e1x * e2z;
    const cz = e1x * e2y - e1y * e2x;
    const v0 = vOff + n0, v1 = vOff + n1, v2 = vOff + n2;
    gnxA[v0] += cx; gnyA[v0] += cy; gnzA[v0] += cz;
    gnxA[v1] += cx; gnyA[v1] += cy; gnzA[v1] += cz;
    gnxA[v2] += cx; gnyA[v2] += cy; gnzA[v2] += cz;
    rotDst[tOff3 + t3] = rotSrc[t3];
    rotDst[tOff3 + t3 + 1] = rotSrc[t3 + 1];
    rotDst[tOff3 + t3 + 2] = rotSrc[t3 + 2];
  }
  for (let i = 0; i < nv; i++) {
    const sid = v8ClSeamTmp[i];
    if (sid >= 0) {
      const vi = vOff + i;
      v8SvGeoX[sid] += gnxA[vi];
      v8SvGeoY[sid] += gnyA[vi];
      v8SvGeoZ[sid] += gnzA[vi];
      v8SvGeoCnt[sid]++;
    }
  }
}

function decodeVmz8ClustersIntoGpuBitPack(
  clHdrBytes: Uint8Array,
  clHdrBase: number,
  clStartIdx: number,
  clCount: number,
  decodedByteSize: number,
  hasUvs: boolean,
  isPos15: boolean,
  sx: number,
  sy: number,
  sz: number,
  cursors: StreamCursor[], // 18 streams: [0:Eb, 1:EbEx, 2:Zip, 3:SeamAttr, 4:SeamNor, 5..7:Dx/y/zP, 8..10:Dx/y/zO, 11..12:Nx/yI, 13..14:Nx/yB, 15:Cav, 16..17:UvU/V]
  rb: RawBitReader,
  targetBuf?: ArrayBuffer,
  targetByteOffset = 0
): Uint8Array {
  const payload = targetBuf
    ? new Uint8Array(targetBuf, targetByteOffset, decodedByteSize)
    : new Uint8Array(decodedByteSize);
  const outU32 = new Uint32Array(payload.buffer, payload.byteOffset, decodedByteSize >>> 2);

  // Measure total verts & tris in this page for zero-GC arena sizing
  let totV = 0, totT = 0;
  for (let c = 0; c < clCount; c++) {
    const hOff = clHdrBase + (clStartIdx + c) * 2;
    totV += clHdrBytes[hOff];
    totT += clHdrBytes[hOff + 1];
  }
  ensureVmz8PageCaps(clCount, totV, totT);

  // Reset per-page seam hash table in O(1) via monotonic generation stamp!
  if (++v8CurGen >= 0x7fffffff) {
    v8HtGen.fill(0);
    v8CurGen = 1;
  }
  v8NumSv = 0;

  const norBits = 8;
  const cavBits = hasUvs ? 0 : 6;
  const hdrWords = hasUvs ? 5 : 3;
  const pos15Flag = isPos15 ? 0x80000000 : 0;
  const posMax = isPos15 ? 32767 : 16383;

  const ebBytes = cursors[0].bytes;
  const exBytes = cursors[1].bytes;
  const zipBytes = cursors[2].bytes;
  const saBytes = cursors[3].bytes;
  const snBytes = cursors[4].bytes;
  const dxPBytes = cursors[5].bytes, dyPBytes = cursors[6].bytes, dzPBytes = cursors[7].bytes;
  const dxOBytes = cursors[8].bytes, dyOBytes = cursors[9].bytes, dzOBytes = cursors[10].bytes;
  const nxIBytes = cursors[11].bytes, nyIBytes = cursors[12].bytes;
  const nxBBytes = cursors[13].bytes, nyBBytes = cursors[14].bytes;
  const cavBytes = cursors[15].bytes;
  const uvUBytes = cursors[16].bytes, uvVBytes = cursors[17].bytes;

  stEbPos = cursors[0].pos; stExPos = cursors[1].pos;
  stZipPos = cursors[2].pos; stSeamAttrPos = cursors[3].pos; stSeamNorPos = cursors[4].pos;
  stDxPPos = cursors[5].pos; stDyPPos = cursors[6].pos; stDzPPos = cursors[7].pos;
  stDxOPos = cursors[8].pos; stDyOPos = cursors[9].pos; stDzOPos = cursors[10].pos;
  stNxIntPos = cursors[11].pos; stNyIntPos = cursors[12].pos;
  stNxBndPos = cursors[13].pos; stNyBndPos = cursors[14].pos;
  stCavPos = cursors[15].pos; stUvUPos = cursors[16].pos; stUvVPos = cursors[17].pos;
  stRbBytes = rb.bytes; stRbPos = rb.pos; stRbAcc = rb.bitAcc; stRbCnt = rb.bitCnt;

  let prevClX0 = 0, prevClY0 = 0, prevClZ0 = 0;
  let prevClU0 = 32768, prevClV0 = 32768;
  let vCursor = 0, tCursor = 0;

  // Page Pass 1: Edgebreaker + Topology + Seam-Edge Zippering + Seam Attr Copy + Page-Wide GeoN Accumulation
  for (let c = 0; c < clCount; c++) {
    const hOff = clHdrBase + (clStartIdx + c) * 2;
    const nv = clHdrBytes[hOff];
    const nt = clHdrBytes[hOff + 1];

    const maxTriDelta = vmz8DecodeEdgebreaker(ebBytes, exBytes, nt);
    vmz8BuildTopology(nv, nt);

    const hasPriorSeams = v8NumSv > 0;
    if (!hasUvs) {
      vmz8Pass1NoUv(nv, posMax, hasPriorSeams, prevClX0, prevClY0, prevClZ0, zipBytes, saBytes, dxPBytes, dyPBytes, dzPBytes, dxOBytes, dyOBytes, dzOBytes, cavBytes);
    } else {
      vmz8Pass1Uv(nv, posMax, hasPriorSeams, prevClX0, prevClY0, prevClZ0, prevClU0, prevClV0, zipBytes, saBytes, dxPBytes, dyPBytes, dzPBytes, dxOBytes, dyOBytes, dzOBytes, uvUBytes, uvVBytes);
    }
    if (nv > 0) {
      prevClX0 = scGx[0]; prevClY0 = scGy[0]; prevClZ0 = scGz[0];
      if (hasUvs) { prevClU0 = scU16[0]; prevClV0 = scV16[0]; }
    }

    // Compute area-weighted geoN directly into page arena & commit Pass-1 vertex data with zero subarray allocs!
    const vOff = vCursor;
    const tOff = tCursor;
    v8ClNv[c] = nv; v8ClNt[c] = nt; v8ClMaxTriDelta[c] = maxTriDelta;
    v8ClVOff[c] = vOff; v8ClTOff[c] = tOff;
    v8ClMinX[c] = stMinX; v8ClMaxX[c] = stMaxX;
    v8ClMinY[c] = stMinY; v8ClMaxY[c] = stMaxY;
    v8ClMinZ[c] = stMinZ; v8ClMaxZ[c] = stMaxZ;
    if (hasUvs) {
      v8ClMinU[c] = stMinU; v8ClMaxU[c] = stMaxU;
      v8ClMinV[c] = stMinV; v8ClMaxV[c] = stMaxV;
    }

    vmz8CommitClusterAndGeoN(vOff, tOff, nv, nt, hasUvs, sx, sy, sz);
    vmz8InsertClusterBoundaryEdges();
    vCursor += nv;
    tCursor += nt;
  }

  // Page Pass 2: Page-Wide 360-deg GeoN + Seam Normal Copy + GPU Bit-Pack!
  let wordCursor = 0;
  for (let c = 0; c < clCount; c++) {
    const nv = v8ClNv[c], nt = v8ClNt[c];
    const minX = v8ClMinX[c], minY = v8ClMinY[c], minZ = v8ClMinZ[c];
    const bx = ceilLog2(v8ClMaxX[c] - minX + 1);
    const by = ceilLog2(v8ClMaxY[c] - minY + 1);
    const bz = ceilLog2(v8ClMaxZ[c] - minZ + 1);
    const bu = hasUvs ? ceilLog2(v8ClMaxU[c] - v8ClMinU[c] + 1) : 0;
    const bv = hasUvs ? ceilLog2(v8ClMaxV[c] - v8ClMinV[c] + 1) : 0;
    const idxBits = Math.max(1, ceilLog2(nv));
    const triDeltaBits = Math.max(1, ceilLog2(v8ClMaxTriDelta[c] + 1));
    const vertBits = bx + by + bz + 2 * norBits + cavBits + bu + bv;
    const triBitOff = nv * vertBits;
    const triBits = idxBits + 2 * triDeltaBits;
    const dataWords = (triBitOff + nt * triBits + 31) >>> 5;

    const dataOff = wordCursor;
    wordCursor += hdrWords + dataWords;
    outU32[dataOff + 0] = ((minX & 0xffff) | ((minY & 0xffff) << 16)) >>> 0;
    outU32[dataOff + 1] = ((minZ & 0xffff) | ((bx & 31) << 16) | ((by & 31) << 21) | ((bz & 31) << 26) | pos15Flag) >>> 0;
    outU32[dataOff + 2] =
      ((idxBits & 15) | ((triDeltaBits & 15) << 4) | ((norBits & 15) << 8) | ((cavBits & 15) << 12) | ((triBitOff & 0xffff) << 16)) >>> 0;

    if (!hasUvs) {
      vmz8Pass2PackNoUv(
        outU32, dataOff + 3, v8ClVOff[c], v8ClTOff[c], nv, nt, bx, by, bz, idxBits, triDeltaBits, triBits,
        minX, minY, minZ, snBytes, nxIBytes, nyIBytes, nxBBytes, nyBBytes
      );
    } else {
      const minU = v8ClMinU[c], minV = v8ClMinV[c];
      outU32[dataOff + 3] = ((minU & 0xffff) | ((minV & 0xffff) << 16)) >>> 0;
      outU32[dataOff + 4] = ((bu & 31) | ((bv & 31) << 5)) >>> 0;
      vmz8Pass2PackUv(
        outU32, dataOff + 5, v8ClVOff[c], v8ClTOff[c], nv, nt, bx, by, bz, bu, bv, idxBits, triDeltaBits, triBits,
        minX, minY, minZ, minU, minV, snBytes, nxIBytes, nyIBytes, nxBBytes, nyBBytes
      );
    }
  }

  cursors[0].pos = stEbPos; cursors[1].pos = stExPos;
  cursors[2].pos = stZipPos; cursors[3].pos = stSeamAttrPos; cursors[4].pos = stSeamNorPos;
  cursors[5].pos = stDxPPos; cursors[6].pos = stDyPPos; cursors[7].pos = stDzPPos;
  cursors[8].pos = stDxOPos; cursors[9].pos = stDyOPos; cursors[10].pos = stDzOPos;
  cursors[11].pos = stNxIntPos; cursors[12].pos = stNyIntPos;
  cursors[13].pos = stNxBndPos; cursors[14].pos = stNyBndPos;
  cursors[15].pos = stCavPos; cursors[16].pos = stUvUPos; cursors[17].pos = stUvVPos;
  rb.pos = stRbPos;
  rb.bitAcc = 0;
  rb.bitCnt = 0;

  return payload;
}


/**
 * Decode a single self-contained `VMZ8` page blob (used for embedded root pages in `VMT3`).
 */
export function decodeVmz8SinglePage(bytes: Uint8Array, aabbExtent: Vec3): Uint8Array {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = dv.getUint32(0, true);
  if (magic !== VMZ8_MAGIC) {
    throw new Error(`Invalid VMZ8 root page magic: 0x${magic.toString(16)}`);
  }
  const decodedByteSize = dv.getUint32(4, true);
  const clCount = dv.getUint32(8, true);
  const flags = dv.getUint32(12, true);
  const hasUvs = (flags & 1) !== 0;
  const isPos15 = (flags & 2) !== 0;
  const posMax = isPos15 ? 32767.0 : 16383.0;
  const sx = Math.fround(aabbExtent[0]) / posMax;
  const sy = Math.fround(aabbExtent[1]) / posMax;
  const sz = Math.fround(aabbExtent[2]) / posMax;
  const clHdrBase = 92;
  let streamOff = clHdrBase + clCount * 2;
  const cursors: StreamCursor[] = new Array(18);
  for (let s = 0; s < 18; s++) {
    const len = dv.getUint32(16 + s * 4, true);
    cursors[s] = { bytes, pos: streamOff };
    streamOff += len;
  }
  const rb: RawBitReader = { bytes, pos: streamOff, bitAcc: 0, bitCnt: 0 };
  return decodeVmz8ClustersIntoGpuBitPack(
    bytes,
    clHdrBase,
    0,
    clCount,
    decodedByteSize,
    hasUvs,
    isPos15,
    sx,
    sy,
    sz,
    cursors,
    rb
  );
}

/**
 * Decode a single `VMZ8` page directly from pre-decoded `VGS1` stream cursors (zero LUT rebuild, zero allocation!).
 */
export function decodeVmz8FromVgsStreamsInto(
  clHdr: Uint8Array,
  clCount: number,
  decodedBytes: number,
  vgsFlags: number,
  aabbExtent: Vec3,
  cursors: Array<{ bytes: Uint8Array; pos: number }>,
  rb: { bytes: Uint8Array; pos: number; bitAcc: number; bitCnt: number },
  targetBuf: ArrayBuffer,
  targetByteOffset: number
): void {
  const hasUvs = (vgsFlags & 1) !== 0;
  const isPos15 = (vgsFlags & 2) !== 0;
  const invPosQ = isPos15 ? 1.0 / 32767.0 : 1.0 / 65535.0;
  decodeVmz8ClustersIntoGpuBitPack(
    clHdr,
    0,
    0,
    clCount,
    decodedBytes,
    hasUvs,
    isPos15,
    aabbExtent[0] * invPosQ,
    aabbExtent[1] * invPosQ,
    aabbExtent[2] * invPosQ,
    cursors as StreamCursor[],
    rb as RawBitReader,
    targetBuf,
    targetByteOffset
  );
}

let vmz8WarmedUp = false;

/**
 * Eagerly compile Edgebreaker, topology, and VMZ8 Pass 1/2 (NoUV + UV) into V8 TurboFan on worker startup
 * (~4 ms off-thread in parallel with WebGPU pipeline init), eliminating cold-JIT stalls on Wave 1!
 */
export function warmUpVmz8Decoder(): void {
  if (vmz8WarmedUp) return;
  vmz8WarmedUp = true;

  const clCount = 3;
  const clHdr = new Uint8Array(clCount * 2);
  for (let c = 0; c < clCount; c++) {
    clHdr[c * 2] = 10;
    clHdr[c * 2 + 1] = 9;
  }
  const ebPat = [0, 0, 2, 1, 3, 5, 0, 0];
  const ebBuf = new Uint8Array(ebPat.length * clCount);
  for (let c = 0; c < clCount; c++) {
    for (let k = 0; k < ebPat.length; k++) ebBuf[c * ebPat.length + k] = ebPat[k];
  }
  const exBuf = new Uint8Array(32);
  const zipBuf = new Uint8Array(256);
  const saBuf = new Uint8Array(256);
  const snBuf = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    zipBuf[i] = (i & 1) === 0 ? 1 : 0;
    saBuf[i] = (i & 3) === 0 ? 1 : 0;
    snBuf[i] = (i & 3) === 0 ? 1 : 0;
  }
  const dBufX = new Uint8Array(256);
  const dBufY = new Uint8Array(256);
  const dBufZ = new Uint8Array(256);
  const nBuf = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    dBufX[i] = (i % 9) * 2 + (i === 5 ? 192 : 4);
    dBufY[i] = ((i + 3) % 9) * 2 + 2;
    dBufZ[i] = ((i + 6) % 9) * 2 + 1;
    nBuf[i] = i & 7;
  }
  const rbBytes = new Uint8Array(256);
  const targetAb = new ArrayBuffer(16384);
  const cursors: StreamCursor[] = [
    { bytes: ebBuf, pos: 0 }, { bytes: exBuf, pos: 0 },
    { bytes: zipBuf, pos: 0 }, { bytes: saBuf, pos: 0 }, { bytes: snBuf, pos: 0 },
    { bytes: dBufX, pos: 0 }, { bytes: dBufY, pos: 0 }, { bytes: dBufZ, pos: 0 },
    { bytes: dBufX, pos: 0 }, { bytes: dBufY, pos: 0 }, { bytes: dBufZ, pos: 0 },
    { bytes: nBuf, pos: 0 }, { bytes: nBuf, pos: 0 },
    { bytes: nBuf, pos: 0 }, { bytes: nBuf, pos: 0 },
    { bytes: nBuf, pos: 0 }, { bytes: dBufX, pos: 0 }, { bytes: dBufY, pos: 0 },
  ];
  const rb: RawBitReader = { bytes: rbBytes, pos: 0, bitAcc: 0, bitCnt: 0 };

  for (let iter = 0; iter < 140; iter++) {
    for (let k = 0; k < 18; k++) cursors[k].pos = 0;
    rb.pos = 0; rb.bitAcc = 0; rb.bitCnt = 0;
    decodeVmz8ClustersIntoGpuBitPack(clHdr, 0, 0, clCount, 4096, false, true, 0.001, 0.001, 0.001, cursors, rb, targetAb, 0);
    for (let k = 0; k < 18; k++) cursors[k].pos = 0;
    rb.pos = 0; rb.bitAcc = 0; rb.bitCnt = 0;
    decodeVmz8ClustersIntoGpuBitPack(clHdr, 0, 0, clCount, 4096, true, false, 0.001, 0.001, 0.001, cursors, rb, targetAb, 0);
  }
}

