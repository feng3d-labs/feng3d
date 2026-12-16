#!/usr/bin/env node
// 修改自 webgpu-virtual-mesh（Apache-2.0，https://github.com/ericflo/webgpu-virtual-mesh，commit 563e2b04bdfeeb52ebbcc7da6d061f2a433a4167）；
// 由 feng3d 贡献者于 2026-12-16 改写为最小子集离线打包 CLI（保留 VGS1/VMS1/WMT1/WTX1 编码核心，去掉整站/5 世界部署耦合，支持任意目录单资产打包）；详见 THIRD_PARTY_NOTICES.md。
/**
 * Offline static packer (minimal subset) for the feng3d virtual-mesh offline pipeline.
 *
 * Adapted from webgpu-virtual-mesh tools/pack-static.mjs (Apache-2.0, locked commit 563e2b04).
 * Keeps the 3D-Hilbert page reorder + VMT3/VMS1 metadata + VGS1 (rANS4 + Order-1 Edgebreaker)
 * encoder and the WMT1/WTX1 bundlers; removes the full-site / 5-world deployment coupling so a
 * single .vgm asset from any directory can be packed, with an optional tiny texture subset.
 *
 * Usage (one asset; run from repo root, WSL/Linux or Windows Node 22):
 *   node tools/vgm-offline/pack-static-min.mjs \
 *     --vgm tools/vgm-offline/out/citadel_128.vgm --id citadel_128 \
 *     --out tools/vgm-offline/out/pack-citadel_128 [--world citadel_demo] [--verify] \
 *     [--texture-dir <dir> --textures diff.jpg:diff,nor.jpg:nor_xy,arm.jpg:arm_xy] \
 *     [--python /opt/ci/vgm-py/bin/python]
 *
 * Outputs: <out>/vgs/<id>.vgs, <out>/meta/<id>.vmt3.gz (VMS1+gzip),
 *          [<out>/meta/world_<wid>.wmeta.gz (WMT1+gzip)],
 *          [<out>/tex/world_<wid>.wtex (WTX1)],
 *          <out>/manifest.json (sizes + sha256 + stats; deterministic, no timestamps).
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildVmt3MetaBuffer } from './vgm-meta.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Configured in main() from CLI arguments (kept as let so the vendored encoder core needs no path plumbing). */
let ASSETS_DIR = '';
let OUT_DIR = '';
let META_DIR = '';
let VGS_DIR = '';
let TEX_DIR = '';
let TEX_CACHE_DIR = '';

const VMS1_MAGIC = 0x31534d56; // "VMS1"
const WMT1_MAGIC = 0x31544d57; // "WMT1"
const WTX1_MAGIC = 0x31585457; // "WTX1"
const VMZ8_MAGIC = 0x385a4d56; // "VMZ8"

const RANS4_BITS = 11;
const RANS4_M = 1 << RANS4_BITS; // 2048
const RANS4_L = 1 << 20;         // 1048576
const RANS1_BITS = 8;
const RANS1_M = 1 << RANS1_BITS; // 256
const RANS1_L = 1 << 20;         // 1048576
const RANS1_ALPHA = 6;
const R4_CHUNKS = [0, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18];
const INLINE_VGS_THRESHOLD = 64 * 1024; // inline entire .vgs inside VMS1 if <= 64 KB!

const VERIFY_ALL = process.argv.includes('--verify');

let _encScratch = new Uint8Array(2 * 1024 * 1024);
function ensureEncScratch(n) {
  if (_encScratch.length < n) _encScratch = new Uint8Array(n * 2);
  return _encScratch;
}

function hilbert3D(x, y, z, bits = 8) {
  const X = [x, y, z];
  const M = 1 << (bits - 1);
  for (let Q = M; Q > 1; Q >>= 1) {
    const P = Q - 1;
    for (let i = 0; i < 3; i++) {
      if (X[i] & Q) {
        X[0] ^= P;
      } else {
        const t = (X[0] ^ X[i]) & P;
        X[0] ^= t;
        X[i] ^= t;
      }
    }
  }
  for (let i = 1; i < 3; i++) X[i] ^= X[i - 1];
  let t = 0;
  for (let Q = M; Q > 1; Q >>= 1) {
    if (X[2] & Q) t ^= Q - 1;
  }
  for (let i = 0; i < 3; i++) X[i] ^= t;
  let idx = 0;
  for (let b = bits - 1; b >= 0; b--) {
    idx = (idx << 3) | (((X[0] >> b) & 1) << 2) | (((X[1] >> b) & 1) << 1) | ((X[2] >> b) & 1);
  }
  return idx;
}

function normalizeFreqs(counts, countOff, alpha, total, M) {
  const freqs = new Uint16Array(alpha);
  if (total === 0) {
    freqs[0] = M;
    return freqs;
  }
  let sum = 0;
  let maxS = 0;
  const scale = M / total;
  for (let s = 0; s < alpha; s++) {
    const c = counts[countOff + s];
    if (c > 0) {
      let f = (c * scale + 0.5) | 0;
      if (f < 1) f = 1;
      freqs[s] = f;
      sum += f;
      if (f > freqs[maxS]) maxS = s;
    }
  }
  while (sum > M) {
    let best = maxS;
    let bestScore = 1e30;
    for (let s = 0; s < alpha; s++) {
      const f = freqs[s];
      if (f > 1) {
        const sc = counts[countOff + s] / (f * (f - 1));
        if (sc < bestScore) {
          bestScore = sc;
          best = s;
        }
      }
    }
    freqs[best]--;
    sum--;
  }
  while (sum < M) {
    let best = maxS;
    let bestScore = -1;
    for (let s = 0; s < alpha; s++) {
      const f = freqs[s];
      if (f > 0) {
        const sc = counts[countOff + s] / (f * (f + 1));
        if (sc > bestScore) {
          bestScore = sc;
          best = s;
        }
      }
    }
    freqs[best]++;
    sum++;
  }
  return freqs;
}

function buildCodebook(pagesSubset) {
  const shiftLim4 = (RANS4_L >>> RANS4_BITS) << 8;
  const shiftLim1 = (RANS1_L >>> RANS1_BITS) << 8;

  const r4Freqs = new Array(19).fill(null);
  const r4Cum = new Array(19).fill(null);
  const r4InvF = new Array(19).fill(null);
  const r4Lim = new Array(19).fill(null);
  const r4Costs = new Array(19).fill(null);

  for (const k of R4_CHUNKS) {
    const counts = new Uint32Array(256);
    let total = 0;
    for (const pg of pagesSubset) {
      const ch = pg.chunks[k];
      for (let i = 0; i < ch.length; i++) {
        counts[ch[i]]++;
        total++;
      }
    }
    if (total === 0) continue;
    const freqs = normalizeFreqs(counts, 0, 256, total, RANS4_M);
    const cum = new Uint16Array(256);
    const invF = new Float64Array(256);
    const lim = new Uint32Array(256);
    const costs = new Float64Array(256);
    let acc = 0;
    for (let s = 0; s < 256; s++) {
      const f = freqs[s];
      cum[s] = acc;
      acc += f;
      if (f > 0) {
        invF[s] = 1.0 / f;
        lim[s] = shiftLim4 * f;
        costs[s] = Math.log2(RANS4_M / f);
      } else {
        costs[s] = 1e9;
      }
    }
    r4Freqs[k] = freqs;
    r4Cum[k] = cum;
    r4InvF[k] = invF;
    r4Lim[k] = lim;
    r4Costs[k] = costs;
  }

  const c1 = new Uint32Array(36);
  const tot = new Uint32Array(6);
  for (const pg of pagesSubset) {
    const ch = pg.chunks[1];
    let prev = 0;
    for (let i = 0; i < ch.length; i++) {
      const s = ch[i];
      c1[prev * 6 + s]++;
      tot[prev]++;
      prev = s;
    }
  }
  const r1Freqs = new Uint16Array(36);
  const r1Cum = new Uint16Array(36);
  const r1InvF = new Float64Array(36);
  const r1Lim = new Uint32Array(36);
  const r1Costs = new Float64Array(36);
  for (let c = 0; c < 6; c++) {
    const fArr = normalizeFreqs(c1, c * 6, 6, tot[c], RANS1_M);
    let acc = 0;
    for (let s = 0; s < 6; s++) {
      const idx = c * 6 + s;
      const f = fArr[s];
      r1Freqs[idx] = f;
      r1Cum[idx] = acc;
      acc += f;
      if (f > 0) {
        r1InvF[idx] = 1.0 / f;
        r1Lim[idx] = shiftLim1 * f;
        r1Costs[idx] = Math.log2(RANS1_M / f);
      } else {
        r1Costs[idx] = 1e9;
      }
    }
  }

  return { r4Freqs, r4Cum, r4InvF, r4Lim, r4Costs, r1Freqs, r1Cum, r1InvF, r1Lim, r1Costs };
}

function estimatePageCost(pg, cb) {
  let r4Bits = 0;
  for (const k of R4_CHUNKS) {
    const ch = pg.chunks[k];
    if (ch.length === 0) continue;
    const costs = cb.r4Costs[k];
    if (!costs) return 1e15;
    for (let i = 0; i < ch.length; i++) {
      const c = costs[ch[i]];
      if (c > 1e8) return 1e15;
      r4Bits += c;
    }
  }
  let r1Bits = 0;
  const eb = pg.chunks[1];
  let prev = 0;
  for (let i = 0; i < eb.length; i++) {
    const s = eb[i];
    const c = cb.r1Costs[prev * 6 + s];
    if (c > 1e8) return 1e15;
    r1Bits += c;
    prev = s;
  }
  return r4Bits + r1Bits;
}

function serializeCodebooks(cbs) {
  const bytes = [];
  for (const cb of cbs) {
    for (const k of R4_CHUNKS) {
      const freqs = cb.r4Freqs[k];
      if (!freqs) {
        bytes.push(0);
        continue;
      }
      let nSym = 0;
      for (let s = 0; s < 256; s++) if (freqs[s] > 0) nSym++;
      bytes.push(1, nSym - 1);
      for (let s = 0; s < 256; s++) {
        const f = freqs[s];
        if (f > 0) {
          bytes.push(s);
          if (f < 128) bytes.push(f);
          else bytes.push((f & 0x7f) | 0x80, f >>> 7);
        }
      }
    }
    for (let c = 0; c < 6; c++) {
      let mask = 0;
      for (let s = 0; s < 6; s++) if (cb.r1Freqs[c * 6 + s] > 0) mask |= 1 << s;
      bytes.push(mask);
      for (let s = 0; s < 6; s++) {
        const f = cb.r1Freqs[c * 6 + s];
        if (f > 0) bytes.push(f - 1);
      }
    }
  }
  return Buffer.from(bytes);
}

function writeUvarint(arr, v) {
  while (v >= 0x80) {
    arr.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  arr.push(v & 0x7f);
}

function encodeVgs1Page(pg, cbIdx, cb) {
  // 1. Interleaved 4-way rANS4 across all R4_CHUNKS in REVERSE order!
  let r4TotalSyms = 0;
  for (const k of R4_CHUNKS) r4TotalSyms += pg.chunks[k].length;

  let r4StateBuf = null;
  let r4PaySlice = null;
  if (r4TotalSyms > 0) {
    const scratch = ensureEncScratch(r4TotalSyms * 2 + 256);
    let wPos = scratch.length;
    let x0 = RANS4_L, x1 = RANS4_L, x2 = RANS4_L, x3 = RANS4_L;
    let gIdx = r4TotalSyms - 1;

    for (let ci = R4_CHUNKS.length - 1; ci >= 0; ci--) {
      const k = R4_CHUNKS[ci];
      const ch = pg.chunks[k];
      if (ch.length === 0) continue;
      const freqs = cb.r4Freqs[k];
      const cum = cb.r4Cum[k];
      const invF = cb.r4InvF[k];
      const limArr = cb.r4Lim[k];

      for (let j = ch.length - 1; j >= 0; j--) {
        const sym = ch[j];
        const f = freqs[sym];
        const c = cum[sym];
        const lim = limArr[sym];
        const iv = invF[sym];
        const lane = gIdx & 3;
        let x = lane === 0 ? x0 : lane === 1 ? x1 : lane === 2 ? x2 : x3;
        while (x >= lim) {
          scratch[--wPos] = x & 0xff;
          x >>>= 8;
        }
        let q = (x * iv) | 0;
        let r = x - Math.imul(q, f);
        if (r >= f) {
          q++;
          r -= f;
        }
        x = (q << RANS4_BITS) + r + c;
        if (lane === 0) x0 = x;
        else if (lane === 1) x1 = x;
        else if (lane === 2) x2 = x;
        else x3 = x;
        gIdx--;
      }
    }

    r4StateBuf = Buffer.allocUnsafe(16);
    r4StateBuf.writeUInt32LE(x0 >>> 0, 0);
    r4StateBuf.writeUInt32LE(x1 >>> 0, 4);
    r4StateBuf.writeUInt32LE(x2 >>> 0, 8);
    r4StateBuf.writeUInt32LE(x3 >>> 0, 12);
    r4PaySlice = Buffer.from(scratch.subarray(wPos));
  }

  // 2. Order-1 rANS for chunk 1 (sEb) in REVERSE order!
  const eb = pg.chunks[1];
  let r1StateBuf = null;
  let r1PaySlice = null;
  if (eb.length > 0) {
    const scratch = ensureEncScratch(eb.length * 2 + 256);
    let wPos = scratch.length;
    let x = RANS1_L;
    for (let i = eb.length - 1; i >= 0; i--) {
      const ctx = i === 0 ? 0 : eb[i - 1];
      const sym = eb[i];
      const idx = ctx * 6 + sym;
      const f = cb.r1Freqs[idx];
      const lim = cb.r1Lim[idx];
      while (x >= lim) {
        scratch[--wPos] = x & 0xff;
        x >>>= 8;
      }
      let q = (x * cb.r1InvF[idx]) | 0;
      let r = x - Math.imul(q, f);
      if (r >= f) {
        q++;
        r -= f;
      }
      x = (q << RANS1_BITS) + r + cb.r1Cum[idx];
    }
    r1StateBuf = Buffer.allocUnsafe(4);
    r1StateBuf.writeUInt32LE(x >>> 0, 0);
    r1PaySlice = Buffer.from(scratch.subarray(wPos));
  }

  // 3. Assemble compact VGS1 page record!
  const hdr = [cbIdx];
  for (let k = 0; k < 20; k++) writeUvarint(hdr, pg.chunks[k].length);
  writeUvarint(hdr, r4PaySlice ? r4PaySlice.length : 0);
  writeUvarint(hdr, r1PaySlice ? r1PaySlice.length : 0);

  const parts = [Buffer.from(hdr)];
  if (r4StateBuf) parts.push(r4StateBuf, r4PaySlice);
  if (r1StateBuf) parts.push(r1StateBuf, r1PaySlice);
  if (pg.chunks[19].length > 0) parts.push(pg.chunks[19]);
  return Buffer.concat(parts);
}

// Self-verifying exact decoder check matching `src/engine/vgs-codec.ts` byte-for-byte!
function verifyEncodedPage(record, pg, cb) {
  let p = 0;
  p++; // cbIdx
  const lens = new Uint32Array(20);
  let r4Total = 0;
  for (let k = 0; k < 20; k++) {
    let v = 0, sh = 0, b;
    do { b = record[p++]; v |= (b & 0x7f) << sh; sh += 7; } while (b & 0x80);
    lens[k] = v;
    if (v !== pg.chunks[k].length) throw new Error(`Len mismatch stream ${k}`);
    if (k !== 1 && k !== 19) r4Total += v;
  }
  let r4PayLen = 0, sh = 0, b;
  do { b = record[p++]; r4PayLen |= (b & 0x7f) << sh; sh += 7; } while (b & 0x80);
  let r1PayLen = 0; sh = 0;
  do { b = record[p++]; r1PayLen |= (b & 0x7f) << sh; sh += 7; } while (b & 0x80);

  // Build quick LUTs on cb if not cached
  if (!cb._vLuts) {
    cb._vLuts = new Array(19).fill(null);
    for (const k of R4_CHUNKS) {
      if (!cb.r4Freqs[k]) continue;
      const lut = new Uint32Array(RANS4_M);
      let acc = 0;
      for (let s = 0; s < 256; s++) {
        const f = cb.r4Freqs[k][s];
        for (let j = 0; j < f; j++) lut[acc + j] = s | (f << 8) | (j << 20);
        acc += f;
      }
      cb._vLuts[k] = lut;
    }
    const r1 = new Uint32Array(6 * 256);
    for (let c = 0; c < 6; c++) {
      let acc = 0;
      for (let s = 0; s < 6; s++) {
        const f = cb.r1Freqs[c * 6 + s];
        for (let j = 0; j < f; j++) r1[(c << 8) + acc + j] = s | (f << 4) | (j << 16);
        acc += f;
      }
    }
    cb._vR1 = r1;
  }

  if (r4Total > 0) {
    let x0 = record.readUInt32LE(p);
    let x1 = record.readUInt32LE(p + 4);
    let x2 = record.readUInt32LE(p + 8);
    let x3 = record.readUInt32LE(p + 12);
    p += 16;
    const r4End = p + r4PayLen;
    let gIdx = 0;
    for (const k of R4_CHUNKS) {
      const ch = pg.chunks[k];
      if (ch.length === 0) continue;
      const lut = cb._vLuts[k];
      for (let j = 0; j < ch.length; j++) {
        const lane = gIdx & 3;
        let x = lane === 0 ? x0 : lane === 1 ? x1 : lane === 2 ? x2 : x3;
        const e = lut[x & 2047];
        const sym = e & 0xff;
        if (sym !== ch[j]) throw new Error(`rANS4 byte mismatch stream=${k} j=${j}: got ${sym} expected ${ch[j]}`);
        x = (Math.imul((e >>> 8) & 0xfff, x >>> 11) + (e >>> 20)) | 0;
        if (x < RANS4_L) {
          x = (x << 8) | record[p++];
          if (x < RANS4_L) x = (x << 8) | record[p++];
        }
        if (lane === 0) x0 = x; else if (lane === 1) x1 = x; else if (lane === 2) x2 = x; else x3 = x;
        gIdx++;
      }
    }
    if (p !== r4End || x0 !== RANS4_L || x1 !== RANS4_L || x2 !== RANS4_L || x3 !== RANS4_L) {
      throw new Error(`rANS4 end-state mismatch: p=${p}/${r4End} x=[${x0},${x1},${x2},${x3}]`);
    }
  }

  const eb = pg.chunks[1];
  if (eb.length > 0) {
    let x = record.readUInt32LE(p);
    p += 4;
    const r1End = p + r1PayLen;
    let ctx = 0;
    for (let i = 0; i < eb.length; i++) {
      const e = cb._vR1[(ctx << 8) | (x & 0xff)];
      const sym = e & 0xf;
      if (sym !== eb[i]) throw new Error(`rANS1 byte mismatch i=${i}`);
      ctx = sym;
      x = (Math.imul((e >>> 4) & 0x1ff, x >>> 8) + (e >>> 16)) | 0;
      if (x < RANS1_L) {
        x = (x << 8) | record[p++];
        if (x < RANS1_L) x = (x << 8) | record[p++];
      }
    }
    if (p !== r1End || x !== RANS1_L) throw new Error(`rANS1 end-state mismatch: p=${p}/${r1End} x=${x}`);
  }
  const rb = pg.chunks[19];
  for (let i = 0; i < rb.length; i++) {
    if (record[p + i] !== rb[i]) throw new Error(`RawBits mismatch at ${i}`);
  }
}

function packSingleAsset(assetId, writeStandaloneMeta = false, vgmFile = null) {
  const vgmPath = vgmFile || path.join(ASSETS_DIR, `${assetId}.vgm`);
  const buf = fs.readFileSync(vgmPath);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  const flags = dv.getUint32(8, true);
  const totalPages = dv.getUint32(16, true);
  const rootPages = dv.getUint32(20, true);
  const cmOff = Number(dv.getBigUint64(80, true));
  const ptOff = Number(dv.getBigUint64(88, true));

  const hasUvs = (flags & 8) !== 0;
  const posBits = (flags >>> 8) & 31;
  const vgsFlags = (hasUvs ? 1 : 0) | (posBits === 15 ? 2 : 0) | 16; // 16 = VMZ8

  // 1. Build VMT3 metadata prefix + root pages
  const lastRootOff = Number(dv.getBigUint64(ptOff + (rootPages - 1) * 32, true));
  const lastRootSz = dv.getUint32(ptOff + (rootPages - 1) * 32 + 8, true);
  const vmt3Buf = buildVmt3MetaBuffer(buf.subarray(0, lastRootOff + lastRootSz));

  // 2. Parse all non-root VMZ8 pages + compute centroids for 3D-Hilbert layout!
  const nonRoot = [];
  let minX = 1e9, minY = 1e9, minZ = 1e9, maxX = -1e9, maxY = -1e9, maxZ = -1e9;
  for (let p = rootPages; p < totalPages; p++) {
    const po = ptOff + p * 32;
    const byteOff = Number(dv.getBigUint64(po, true));
    const byteSize = dv.getUint32(po + 8, true);
    const cStart = dv.getUint32(po + 16, true);
    const cCnt = dv.getUint32(po + 20, true);
    const lod = dv.getUint32(po + 28, true);
    const blob = buf.subarray(byteOff, byteOff + byteSize);
    if (blob.readUInt32LE(0) !== VMZ8_MAGIC) {
      throw new Error(`Expected VMZ8 in ${assetId} page ${p}`);
    }
    const chunks = new Array(20);
    const clHdrLen = cCnt * 2;
    chunks[0] = blob.subarray(92, 92 + clHdrLen);
    let off = 92 + clHdrLen;
    for (let s = 0; s < 19; s++) {
      const slen = blob.readUInt32LE(16 + s * 4);
      chunks[1 + s] = blob.subarray(off, off + slen);
      off += slen;
    }
    let sx = 0, sy = 0, sz = 0;
    for (let c = cStart; c < cStart + cCnt; c++) {
      const o = cmOff + c * 80;
      sx += dv.getFloat32(o, true);
      sy += dv.getFloat32(o + 4, true);
      sz += dv.getFloat32(o + 8, true);
    }
    const cx = sx / Math.max(1, cCnt);
    const cy = sy / Math.max(1, cCnt);
    const cz = sz / Math.max(1, cCnt);
    if (cx < minX) minX = cx; if (cx > maxX) maxX = cx;
    if (cy < minY) minY = cy; if (cy > maxY) maxY = cy;
    if (cz < minZ) minZ = cz; if (cz > maxZ) maxZ = cz;
    nonRoot.push({ pid: p, lod, cx, cy, cz, chunks });
  }

  // 3. Compute 3D-Hilbert physical ordering: (LOD descending, Hilbert3D(centroid) ascending)!
  const extX = Math.max(1e-5, maxX - minX);
  const extY = Math.max(1e-5, maxY - minY);
  const extZ = Math.max(1e-5, maxZ - minZ);
  for (const pg of nonRoot) {
    const ix = Math.min(255, Math.max(0, Math.floor(((pg.cx - minX) / extX) * 255)));
    const iy = Math.min(255, Math.max(0, Math.floor(((pg.cy - minY) / extY) * 255)));
    const iz = Math.min(255, Math.max(0, Math.floor(((pg.cz - minZ) / extZ) * 255)));
    pg.hilbert = hilbert3D(ix, iy, iz, 8);
  }
  nonRoot.sort((a, b) => (b.lod - a.lod) || (a.hilbert - b.hilbert) || (a.pid - b.pid));

  // 4. Train K = 1..5 EM-refined static codebooks (codebook 0 = global fallback covering 100% alphabet!)
  const cbs = [];
  if (nonRoot.length > 0) {
    const cbGlobal = buildCodebook(nonRoot);
    cbs.push(cbGlobal);
    if (nonRoot.length >= 64) {
      const seeds = [
        nonRoot.filter((p) => p.lod === 0),
        nonRoot.filter((p) => p.lod === 1),
        nonRoot.filter((p) => p.lod >= 2 && p.lod <= 3),
        nonRoot.filter((p) => p.lod >= 4),
      ];
      for (const s of seeds) {
        if (s.length >= 8) cbs.push(buildCodebook(s));
      }
      // 2 iterations of EM refinement on specialized codebooks 1..K-1
      for (let iter = 0; iter < 2; iter++) {
        const groups = cbs.map(() => []);
        for (const pg of nonRoot) {
          let best = 0;
          let bestC = 1e18;
          for (let c = 0; c < cbs.length; c++) {
            const cst = estimatePageCost(pg, cbs[c]);
            if (cst < bestC) {
              bestC = cst;
              best = c;
            }
          }
          groups[best].push(pg);
        }
        for (let c = 1; c < cbs.length; c++) {
          if (groups[c].length >= 8) cbs[c] = buildCodebook(groups[c]);
        }
      }
    }
  } else {
    cbs.push(buildCodebook([]));
  }

  // 5. Encode every non-root page in physical 3D-Hilbert order into `.vgs`!
  const physRecords = new Array(nonRoot.length);
  const physToPid = new Uint32Array(nonRoot.length);
  const physBytes = new Uint32Array(nonRoot.length);
  let totalVgsBytes = 0;
  for (let i = 0; i < nonRoot.length; i++) {
    const pg = nonRoot[i];
    let bestC = 0;
    let bestCost = 1e18;
    for (let c = 0; c < cbs.length; c++) {
      const cst = estimatePageCost(pg, cbs[c]);
      if (cst < bestCost) {
        bestCost = cst;
        bestC = c;
      }
    }
    const rec = encodeVgs1Page(pg, bestC, cbs[bestC]);
    if (VERIFY_ALL || i === 0 || i === nonRoot.length - 1 || i % 37 === 0) {
      verifyEncodedPage(rec, pg, cbs[bestC]);
    }
    physRecords[i] = rec;
    physToPid[i] = pg.pid;
    physBytes[i] = rec.length;
    totalVgsBytes += rec.length;
  }

  const vgsBuf = Buffer.concat(physRecords);
  const cbBlob = serializeCodebooks(cbs);
  const shouldInline = vgsBuf.length <= INLINE_VGS_THRESHOLD;

  // 6. Build VMS1 container: Header(32B) + VMT3 + physToPid + physBytes + cbBlob + [optional inlineVgs]
  const hdr = Buffer.allocUnsafe(32);
  hdr.writeUInt32LE(VMS1_MAGIC, 0);
  hdr.writeUInt32LE(vmt3Buf.length, 4);
  hdr.writeUInt32LE(vgsFlags, 8);
  hdr.writeUInt32LE(totalPages, 12);
  hdr.writeUInt32LE(rootPages, 16);
  hdr.writeUInt32LE(cbs.length, 20);
  hdr.writeUInt32LE(shouldInline ? vgsBuf.length : 0, 24);
  hdr.writeUInt32LE(cbBlob.length, 28);

  const vmsParts = [
    hdr,
    vmt3Buf,
    Buffer.from(physToPid.buffer, physToPid.byteOffset, physToPid.byteLength),
    Buffer.from(physBytes.buffer, physBytes.byteOffset, physBytes.byteLength),
    cbBlob,
  ];
  if (shouldInline) vmsParts.push(vgsBuf);
  const vms1Buf = Buffer.concat(vmsParts);
  const vms1Gz = writeStandaloneMeta ? zlib.gzipSync(vms1Buf, { level: 9 }) : null;

  if (vms1Gz) {
    fs.writeFileSync(path.join(META_DIR, `${assetId}.vmt3.gz`), vms1Gz);
  }
  if (!shouldInline) {
    fs.writeFileSync(path.join(VGS_DIR, `${assetId}.vgs`), vgsBuf);
  }

  return {
    assetId,
    rawVgmBytes: buf.length,
    vgsBytes: vgsBuf.length,
    inlined: shouldInline,
    metaGzBytes: vms1Gz ? vms1Gz.length : 0,
    vms1Buf,
    numCodebooks: cbs.length,
    pages: nonRoot.length,
  };
}


function buildWmt1Bundle(worldId, assetIds, vmsMap) {
  const parts = [];
  const top = Buffer.allocUnsafe(8);
  top.writeUInt32LE(WMT1_MAGIC, 0);
  top.writeUInt32LE(assetIds.length, 4);
  parts.push(top);

  for (const id of assetIds) {
    const vms1Buf = vmsMap.get(id);
    if (!vms1Buf) throw new Error(`Missing VMS1 for ${id} in world ${worldId}`);
    const idBuf = Buffer.from(id, 'utf8');
    const idPad = (idBuf.length + 3) & ~3;
    const eh = Buffer.alloc(4 + idPad + 4);
    eh.writeUInt16LE(idBuf.length, 0);
    idBuf.copy(eh, 4);
    eh.writeUInt32LE(vms1Buf.length, 4 + idPad);
    parts.push(eh, vms1Buf);
    const vPad = (4 - (vms1Buf.length & 3)) & 3;
    if (vPad > 0) parts.push(Buffer.alloc(vPad));
  }
  const raw = Buffer.concat(parts);
  const gz = zlib.gzipSync(raw, { level: 9 });
  const outPath = path.join(META_DIR, `world_${worldId}.wmeta.gz`);
  fs.writeFileSync(outPath, gz);
  return { path: outPath, bytes: gz.length, rawBytes: raw.length };
}

function buildWtx1Bundle(worldId, urls, compressedMap) {
  const parts = [];
  const hdr = Buffer.alloc(12);
  hdr.writeUInt32LE(WTX1_MAGIC, 0);
  hdr.writeUInt32LE(urls.length, 4);
  hdr.writeUInt32LE(0, 8);
  parts.push(hdr);
  for (const url of urls) {
    const fname = path.basename(url);
    const info = compressedMap[fname];
    if (!info) throw new Error(`Missing compressed texture for ${url} in world ${worldId}`);
    const urlBuf = Buffer.from(url, 'utf8');
    const dataBuf = fs.readFileSync(info.outPath);
    const eh = Buffer.alloc(8);
    eh.writeUInt16LE(urlBuf.length, 0);
    eh.writeUInt16LE(info.mimeCode, 2);
    eh.writeUInt32LE(dataBuf.length, 4);
    parts.push(eh, urlBuf, dataBuf);
  }
  const buf = Buffer.concat(parts);
  const outPath = path.join(TEX_DIR, `world_${worldId}.wtex`);
  fs.writeFileSync(outPath, buf);
  return { path: outPath, bytes: buf.length };
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function describeOutput(filePath, kind) {
  return {
    kind,
    file: path.relative(OUT_DIR, filePath).split(path.sep).join('/'),
    bytes: fs.statSync(filePath).size,
    sha256: sha256File(filePath),
  };
}

function readVgmHeaderSummary(vgmPath) {
  const head = Buffer.alloc(128);
  const fd = fs.openSync(vgmPath, 'r');
  try {
    fs.readSync(fd, head, 0, 128, 0);
  } finally {
    fs.closeSync(fd);
  }
  const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
  if (head.subarray(0, 4).toString('ascii') !== 'VGM3') throw new Error(`Not a VGM3 file: ${vgmPath}`);
  return {
    version: dv.getUint32(4, true),
    flags: dv.getUint32(8, true),
    totalClusters: dv.getUint32(12, true),
    totalPages: dv.getUint32(16, true),
    rootPages: dv.getUint32(20, true),
    maxLodLevel: dv.getUint32(24, true),
    sourceTriangleCount: dv.getUint32(28, true),
    sourceVertexCount: dv.getUint32(32, true),
    totalDagTriangles: dv.getUint32(36, true),
    maxPageBytes: dv.getUint32(40, true),
    totalGroups: dv.getUint32(44, true),
    totalGroupDeps: dv.getUint32(120, true),
  };
}

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--verify') {
      args.verify = true;
      continue;
    }
    if (!a.startsWith('--')) throw new Error(`Unexpected positional argument: ${a}`);
    const key = a.slice(2).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
    const val = argv[++i];
    if (val === undefined) throw new Error(`Missing value for --${key}`);
    args[key] = val;
  }
  return args;
}

const USAGE =
  'Usage: node tools/vgm-offline/pack-static-min.mjs --vgm <asset.vgm> --id <assetId> --out <dir> ' +
  '[--world <worldId>] [--verify] [--texture-dir <dir> --textures <file:kind,...>] [--python <pythonBin>]';

async function main() {
  const t0 = Date.now();
  const args = parseArgs(process.argv);
  if (!args.vgm || !args.id || !args.out) {
    console.error(USAGE);
    process.exit(2);
  }
  const vgmPath = path.resolve(args.vgm);
  if (!fs.existsSync(vgmPath)) throw new Error(`Input .vgm not found: ${vgmPath}`);
  if (!/^[a-zA-Z0-9_.-]+$/.test(args.id)) throw new Error(`Invalid --id: ${args.id}`);

  ASSETS_DIR = path.dirname(vgmPath);
  OUT_DIR = path.resolve(args.out);
  META_DIR = path.join(OUT_DIR, 'meta');
  VGS_DIR = path.join(OUT_DIR, 'vgs');
  TEX_DIR = path.join(OUT_DIR, 'tex');
  TEX_CACHE_DIR = path.join(OUT_DIR, '.cache-tex-avif');

  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  fs.mkdirSync(META_DIR, { recursive: true });
  fs.mkdirSync(VGS_DIR, { recursive: true });
  fs.mkdirSync(TEX_DIR, { recursive: true });

  const header = readVgmHeaderSummary(vgmPath);
  const inputBytes = fs.statSync(vgmPath).size;
  const inputSha = sha256File(vgmPath);

  console.log(`[pack-static-min] packing ${args.id} (${(inputBytes / 1048576).toFixed(2)} MB, ${header.sourceTriangleCount} source tris, ${header.totalPages} pages)`);
  const res = packSingleAsset(args.id, true, vgmPath);

  const outputs = [];
  const vgsPath = path.join(VGS_DIR, `${args.id}.vgs`);
  if (fs.existsSync(vgsPath)) outputs.push(describeOutput(vgsPath, 'VGS1'));
  else outputs.push({ kind: 'VGS1', inlined: true, file: null, bytes: 0, sha256: null, note: 'inline in VMS1 (<64 KiB)' });
  const metaPath = path.join(META_DIR, `${args.id}.vmt3.gz`);
  outputs.push(describeOutput(metaPath, 'VMS1+gzip'));

  let world = null;
  if (args.world) {
    const vmsMap = new Map([[args.id, res.vms1Buf]]);
    const wr = buildWmt1Bundle(args.world, [args.id], vmsMap);
    world = { id: args.world, rawBytes: wr.rawBytes };
    outputs.push(describeOutput(wr.path, 'WMT1+gzip'));
  }

  const textures = [];
  if (args.textures) {
    if (!args.textureDir) throw new Error('--textures requires --texture-dir');
    const texDir = path.resolve(args.textureDir);
    const specs = args.textures.split(',').filter(Boolean).map((s) => {
      const [file, kind = 'diff'] = s.split(':');
      return { file, kind };
    });
    const pythonBin = args.python || process.env.VGM_PYTHON || 'python3';
    const compJson = execFileSync(pythonBin, [path.join(__dirname, 'compress-textures.py')], {
      input: JSON.stringify({ assetsDir: texDir, cacheDir: TEX_CACHE_DIR, items: specs }),
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    const compressedMap = JSON.parse(compJson);
    const wid = args.world || args.id;
    const urls = specs.map((s) => `/assets/${s.file}`);
    const wtx = buildWtx1Bundle(wid, urls, compressedMap);
    outputs.push(describeOutput(wtx.path, 'WTX1'));
    for (const s of specs) {
      const info = compressedMap[s.file];
      textures.push({
        file: s.file,
        kind: s.kind,
        origBytes: info.origBytes,
        outBytes: info.outBytes,
        mimeCode: info.mimeCode,
        psnrDb: info.psnrDb,
        angMeanDeg: info.angMeanDeg,
        cached: !!info.cached,
      });
    }
  }

  const manifest = {
    format: 'f3d-vgm-pack-manifest/1',
    asset: args.id,
    input: { file: path.basename(vgmPath), bytes: inputBytes, sha256: inputSha },
    vgmHeader: header,
    packed: {
      nonRootPages: res.pages,
      numCodebooks: res.numCodebooks,
      vgsBytes: res.vgsBytes,
      inlinedInMeta: res.inlined,
      metaGzBytes: res.metaGzBytes,
      verifyMode: VERIFY_ALL ? 'all-pages-bit-exact' : 'sampled-pages-bit-exact',
      world: world ? world.id : null,
      worldWmetaRawBytes: world ? world.rawBytes : null,
    },
    outputs,
    textures,
  };
  const manifestPath = path.join(OUT_DIR, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');

  const sec = ((Date.now() - t0) / 1000).toFixed(2);
  console.log(`[pack-static-min] Done in ${sec}s (${VERIFY_ALL ? 'all pages bit-exact verified' : 'sampled pages bit-exact verified'})`);
  console.log(`  Source .vgm : ${(inputBytes / 1048576).toFixed(2)} MB, ${res.pages} non-root pages, ${res.numCodebooks} codebook(s)`);
  for (const o of outputs) {
    console.log(`  ${o.kind.padEnd(12)} ${o.file || '(inline)'} : ${(o.bytes / 1024).toFixed(1)} KiB${o.sha256 ? ' sha256=' + o.sha256 : ''}`);
  }
  if (textures.length) {
    const orig = textures.reduce((s, t) => s + t.origBytes, 0);
    const out = textures.reduce((s, t) => s + t.outBytes, 0);
    console.log(`  Textures : ${textures.length} files, ${(orig / 1048576).toFixed(2)} MB -> ${(out / 1048576).toFixed(2)} MB (-${((1 - out / orig) * 100).toFixed(1)}%)`);
  }
  console.log(`  Manifest : ${manifestPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
