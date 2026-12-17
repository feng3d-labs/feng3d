/**
 * VGC1（Virtual Geometry Compressed container v1）离线编码器（feng3d 原创，MIT）。
 *
 * 把现有 `.vgm` v3 资产编码为「自包含、可分片、带校验、可随机访问」的压缩容器：
 *   - 元数据：优先复用 VMT3（`vgm-meta.mjs` 生成的无根页部分）；VMT3 无法表示时回退为原始
 *     `.vgm` 元数据前缀（RAW prefix），两套 codec 都由运行时 `vgc-format.ts` 解析；
 *   - 页数据：根页保留原始 VMZ8（常驻、启动即需）；非根页按 (LOD 降序, 3D-Hilbert 质心升序)
 *     物理重排，逐页编码为 VGS1 记录（静态码本 4 路 rANS4 11-bit + 6 上下文 Order-1 rANS），
 *     每 `pagesPerSlice`（默认 4）页组成一个独立可解码 slice；
 *   - 容器：256 B 头 + 64 B 对齐索引/元数据/根页/slice 载荷，CRC32 校验（头/各段/页/slice）。
 *
 * 格式字段布局以 docs/virtual-mesh-codec.md 为准。
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import { buildVmt3MetaBuffer } from './vgm-meta.mjs';
import { encodeVmr3, decodeVmr3 } from './vmr3-codec.mjs';

export const VGC1_MAGIC = 0x31434756; // "VGC1"
export const VGC1_MAJOR = 1;
/** 解码器支持的最高次版本：1.0 = Phase A；1.1 = 新增元数据 codec 3（VMT3 + VMR3 熵压缩）。 */
export const VGC1_MINOR = 1;
export const VGC1_HEADER_BYTES = 256;
export const VGC1_ALIGNMENT = 64;
export const VGC1_PAGE_RECORD_VGS1 = 1;
export const VGC1_META_VMT3 = 1;
export const VGC1_META_RAW_PREFIX = 2;
export const VGC1_META_VMT3_RANS = 3;

export const VGM_MAGIC = 0x334d4756; // "VGM3"
export const VMZ8_MAGIC = 0x385a4d56; // "VMZ8"
export const VSL1_MAGIC = 0x314c5356; // "VSL1"
export const VMT3_MAGIC = 0x33544d56; // "VMT3"

const VGM_HEADER_BYTES = 128;
const CLUSTER_META_BYTES = 80;
const PAGE_DIR_BYTES = 32;
const VMT3_HEADER_BYTES = 16;

const PAGE_ENTRY_BYTES = 32;
const SLICE_ENTRY_BYTES = 32;
const SLICE_HEADER_BYTES = 32;

const RANS4_BITS = 11;
const RANS4_M = 1 << RANS4_BITS;
const RANS4_L = 1 << 20;
const RANS1_BITS = 8;
const RANS1_M = 1 << RANS1_BITS;
const RANS1_L = 1 << 20;
const RANS1_ALPHA = 6;
export const VGS1_R4_CHUNKS = [0, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18];

const CRC_TABLE = (() =>
{
    const t = new Uint32Array(256);

    for (let n = 0; n < 256; n++)
    {
        let c = n;

        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        t[n] = c >>> 0;
    }

    return t;
})();

/**
 * CRC-32/ISO-HDLC（IEEE 802.3，poly 0xEDB88320，init 0xFFFFFFFF，xorout 0xFFFFFFFF）。
 * @param {Uint8Array} bytes
 * @param {number} [start]
 * @param {number} [end]
 * @returns {number}
 */
export function crc32(bytes, start = 0, end = bytes.length)
{
    let c = 0xffffffff;

    for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);

    return (c ^ 0xffffffff) >>> 0;
}

function alignUp(v, a)
{
    return (v + a - 1) & ~(a - 1);
}

function sha256Hex(bytes)
{
    return crypto.createHash('sha256').update(bytes).digest('hex');
}

function readU32(dv, off)
{
    return dv.getUint32(off, true);
}

function readU64(dv, off)
{
    return Number(dv.getBigUint64(off, true));
}

function writeU32(buf, off, v)
{
    buf.writeUInt32LE(v >>> 0, off);
}

function writeU64(buf, off, v)
{
    buf.writeBigUInt64LE(BigInt(v), off);
}

// ---------------------------------------------------------------------------
// 3D-Hilbert（bits=8，空间曲线页码重排；公开的标准 Skilling 迭代算法独立实现）
// ---------------------------------------------------------------------------

/**
 * @param {number} x
 * @param {number} y
 * @param {number} z
 * @param {number} [bits]
 */
function hilbert3D(x, y, z, bits = 8)
{
    const X = [x, y, z];
    const M = 1 << (bits - 1);

    for (let Q = M; Q > 1; Q >>= 1)
    {
        const P = Q - 1;

        for (let i = 0; i < 3; i++)
        {
            if (X[i] & Q)
            {
                X[0] ^= P;
            }
            else
            {
                const t = (X[0] ^ X[i]) & P;

                X[0] ^= t;
                X[i] ^= t;
            }
        }
    }
    for (let i = 1; i < 3; i++) X[i] ^= X[i - 1];
    let t = 0;

    for (let Q = M; Q > 1; Q >>= 1)
    {
        if (X[2] & Q) t ^= Q - 1;
    }
    for (let i = 0; i < 3; i++) X[i] ^= t;
    let idx = 0;

    for (let b = bits - 1; b >= 0; b--)
    {
        idx = (idx << 3) | (((X[0] >> b) & 1) << 2) | (((X[1] >> b) & 1) << 1) | ((X[2] >> b) & 1);
    }

    return idx;
}

// ---------------------------------------------------------------------------
// 静态 rANS 码本：频次归一化 / 训练 / 序列化 / 反序列化（与运行时 vgs1-decoder.ts 对齐）
// ---------------------------------------------------------------------------

function normalizeFreqs(counts, countOff, alpha, total, M)
{
    const freqs = new Uint16Array(alpha);

    if (total === 0)
    {
        freqs[0] = M;

        return freqs;
    }
    let sum = 0;
    let maxS = 0;
    const scale = M / total;

    for (let s = 0; s < alpha; s++)
    {
        const c = counts[countOff + s];

        if (c > 0)
        {
            let f = (c * scale + 0.5) | 0;

            if (f < 1) f = 1;
            freqs[s] = f;
            sum += f;
            if (f > freqs[maxS]) maxS = s;
        }
    }
    while (sum > M)
    {
        let best = maxS;
        let bestScore = 1e30;

        for (let s = 0; s < alpha; s++)
        {
            const f = freqs[s];

            if (f > 1)
            {
                const sc = counts[countOff + s] / (f * (f - 1));

                if (sc < bestScore)
                {
                    bestScore = sc;
                    best = s;
                }
            }
        }
        freqs[best]--;
        sum--;
    }
    while (sum < M)
    {
        let best = maxS;
        let bestScore = -1;

        for (let s = 0; s < alpha; s++)
        {
            const f = freqs[s];

            if (f > 0)
            {
                const sc = counts[countOff + s] / (f * (f + 1));

                if (sc > bestScore)
                {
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

function buildCodebook(pagesSubset)
{
    const shiftLim4 = (RANS4_L >>> RANS4_BITS) << 8;
    const shiftLim1 = (RANS1_L >>> RANS1_BITS) << 8;
    const r4Freqs = new Array(19).fill(null);
    const r4Cum = new Array(19).fill(null);
    const r4InvF = new Array(19).fill(null);
    const r4Lim = new Array(19).fill(null);
    const r4Costs = new Array(19).fill(null);

    for (const k of VGS1_R4_CHUNKS)
    {
        const counts = new Uint32Array(256);
        let total = 0;

        for (const pg of pagesSubset)
        {
            const ch = pg.chunks[k];

            for (let i = 0; i < ch.length; i++)
            {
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

        for (let s = 0; s < 256; s++)
        {
            const f = freqs[s];

            cum[s] = acc;
            acc += f;
            if (f > 0)
            {
                invF[s] = 1.0 / f;
                lim[s] = shiftLim4 * f;
                costs[s] = Math.log2(RANS4_M / f);
            }
            else
            {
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

    for (const pg of pagesSubset)
    {
        const ch = pg.chunks[1];
        let prev = 0;

        for (let i = 0; i < ch.length; i++)
        {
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

    for (let c = 0; c < 6; c++)
    {
        const fArr = normalizeFreqs(c1, c * 6, 6, tot[c], RANS1_M);
        let acc = 0;

        for (let s = 0; s < 6; s++)
        {
            const idx = c * 6 + s;
            const f = fArr[s];

            r1Freqs[idx] = f;
            r1Cum[idx] = acc;
            acc += f;
            if (f > 0)
            {
                r1InvF[idx] = 1.0 / f;
                r1Lim[idx] = shiftLim1 * f;
                r1Costs[idx] = Math.log2(RANS1_M / f);
            }
            else
            {
                r1Costs[idx] = 1e9;
            }
        }
    }

    return { r4Freqs, r4Cum, r4InvF, r4Lim, r4Costs, r1Freqs, r1Cum, r1InvF, r1Lim, r1Costs };
}

function estimatePageCost(pg, cb)
{
    let r4Bits = 0;

    for (const k of VGS1_R4_CHUNKS)
    {
        const ch = pg.chunks[k];

        if (ch.length === 0) continue;
        const costs = cb.r4Costs[k];

        if (!costs) return 1e15;
        for (let i = 0; i < ch.length; i++)
        {
            const c = costs[ch[i]];

            if (c > 1e8) return 1e15;
            r4Bits += c;
        }
    }
    let r1Bits = 0;
    const eb = pg.chunks[1];
    let prev = 0;

    for (let i = 0; i < eb.length; i++)
    {
        const s = eb[i];
        const c = cb.r1Costs[prev * 6 + s];

        if (c > 1e8) return 1e15;
        r1Bits += c;
        prev = s;
    }

    return r4Bits + r1Bits;
}

function serializeCodebooks(cbs)
{
    const out = [];

    for (const cb of cbs)
    {
        for (const k of VGS1_R4_CHUNKS)
        {
            const freqs = cb.r4Freqs[k];

            if (!freqs)
            {
                out.push(0);
                continue;
            }
            let nSym = 0;

            for (let s = 0; s < 256; s++) if (freqs[s] > 0) nSym++;
            out.push(1, nSym - 1);
            for (let s = 0; s < 256; s++)
            {
                const f = freqs[s];

                if (f > 0)
                {
                    out.push(s);
                    if (f < 128) out.push(f);
                    else out.push((f & 0x7f) | 0x80, f >>> 7);
                }
            }
        }
        for (let c = 0; c < 6; c++)
        {
            let mask = 0;

            for (let s = 0; s < 6; s++) if (cb.r1Freqs[c * 6 + s] > 0) mask |= 1 << s;
            out.push(mask);
            for (let s = 0; s < 6; s++)
            {
                const f = cb.r1Freqs[c * 6 + s];

                if (f > 0) out.push(f - 1);
            }
        }
    }

    return Uint8Array.from(out);
}

export function parseVgsCodebooks(cbBlob, numCodebooks)
{
    let p = 0;

    function readU8(what)
    {
        if (p >= cbBlob.length) throw new Error(`VGS1 码本截断：${what}`);
        const v = cbBlob[p++];

        return v;
    }

    const codebooks = [];

    for (let cbi = 0; cbi < numCodebooks; cbi++)
    {
        const r4Luts = new Array(19).fill(null);

        for (const k of VGS1_R4_CHUNKS)
        {
            const tag = readU8(`codebook ${cbi} stream ${k} tag`);

            if (tag === 0) continue;
            const nSym = tag === 1 ? readU8(`codebook ${cbi} stream ${k} nSym`) + 1 : tag;
            const lut = new Uint32Array(RANS4_M);
            let acc = 0;

            for (let m = 0; m < nSym; m++)
            {
                const s = readU8(`codebook ${cbi} symbol`);
                let f = readU8(`codebook ${cbi} freq`);

                if ((f & 0x80) !== 0) f = (f & 0x7f) | (readU8(`codebook ${cbi} freq hi`) << 7);
                if (f <= 0 || acc + f > RANS4_M) throw new Error(`VGS1 码本 codebook ${cbi} stream ${k} 频次越界`);
                const base = s | (f << 8);

                for (let j = 0; j < f; j++) lut[acc + j] = base | (j << 20);
                acc += f;
            }
            if (acc !== RANS4_M) throw new Error(`VGS1 码本 codebook ${cbi} stream ${k} 频次和 ${acc} != ${RANS4_M}`);
            r4Luts[k] = lut;
        }

        const r1Lut = new Uint32Array(RANS1_ALPHA * RANS1_M);

        for (let ctx = 0; ctx < RANS1_ALPHA; ctx++)
        {
            const mask = readU8(`codebook ${cbi} r1 mask`);
            const cBase = ctx << RANS1_BITS;
            let acc = 0;

            for (let s = 0; s < RANS1_ALPHA; s++)
            {
                if ((mask & (1 << s)) !== 0)
                {
                    const f = readU8(`codebook ${cbi} r1 freq`) + 1;
                    const entryBase = s | (f << 4);

                    if (acc + f > RANS1_M) throw new Error(`VGS1 码本 codebook ${cbi} r1 ctx ${ctx} 频次越界`);
                    for (let j = 0; j < f; j++) r1Lut[cBase + acc + j] = entryBase | (j << 16);
                    acc += f;
                }
            }
            if (acc !== RANS1_M) throw new Error(`VGS1 码本 codebook ${cbi} r1 ctx ${ctx} 频次和 ${acc} != ${RANS1_M}`);
        }
        codebooks.push({ r4Luts, r1Lut });
    }
    if (p !== cbBlob.length) throw new Error(`VGS1 码本有多余字节：已解析 ${p} / 共 ${cbBlob.length}`);

    return { numCodebooks, codebooks };
}

function writeUvarint(arr, v)
{
    while (v >= 0x80)
    {
        arr.push((v & 0x7f) | 0x80);
        v >>>= 7;
    }
    arr.push(v & 0x7f);
}

function encodeVgs1Page(pg, cbIdx, cb)
{
    let r4TotalSyms = 0;

    for (const k of VGS1_R4_CHUNKS) r4TotalSyms += pg.chunks[k].length;

    let r4StateBuf = null;
    let r4PaySlice = null;

    if (r4TotalSyms > 0)
    {
        const scratch = new Uint8Array(r4TotalSyms * 2 + 256);
        let wPos = scratch.length;
        let x0 = RANS4_L;
        let x1 = RANS4_L;
        let x2 = RANS4_L;
        let x3 = RANS4_L;
        let gIdx = r4TotalSyms - 1;

        for (let ci = VGS1_R4_CHUNKS.length - 1; ci >= 0; ci--)
        {
            const k = VGS1_R4_CHUNKS[ci];
            const ch = pg.chunks[k];

            if (ch.length === 0) continue;
            const freqs = cb.r4Freqs[k];
            const cum = cb.r4Cum[k];
            const invF = cb.r4InvF[k];
            const limArr = cb.r4Lim[k];

            if (!freqs) throw new Error(`VGS1 编码：流 ${k} 在码本中为空`);
            for (let j = ch.length - 1; j >= 0; j--)
            {
                const sym = ch[j];
                const f = freqs[sym];

                if (!(f > 0)) throw new Error(`VGS1 编码：码本缺符号 stream=${k} sym=${sym}`);
                const c = cum[sym];
                const lim = limArr[sym];
                const iv = invF[sym];
                const lane = gIdx & 3;
                let x = lane === 0 ? x0 : lane === 1 ? x1 : lane === 2 ? x2 : x3;

                while (x >= lim)
                {
                    scratch[--wPos] = x & 0xff;
                    x >>>= 8;
                }
                let q = (x * iv) | 0;
                let r = x - Math.imul(q, f);

                if (r >= f)
                {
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

    const eb = pg.chunks[1];
    let r1StateBuf = null;
    let r1PaySlice = null;

    if (eb.length > 0)
    {
        const scratch = new Uint8Array(eb.length * 2 + 256);
        let wPos = scratch.length;
        let x = RANS1_L;

        for (let i = eb.length - 1; i >= 0; i--)
        {
            const ctx = i === 0 ? 0 : eb[i - 1];
            const sym = eb[i];
            const idx = ctx * 6 + sym;
            const f = cb.r1Freqs[idx];
            const lim = cb.r1Lim[idx];
            const iv = cb.r1InvF[idx];

            if (!(f > 0)) throw new Error(`VGS1 编码：Order-1 码本缺符号 ctx=${ctx} sym=${sym}`);
            while (x >= lim)
            {
                scratch[--wPos] = x & 0xff;
                x >>>= 8;
            }
            let q = (x * iv) | 0;
            let r = x - Math.imul(q, f);

            if (r >= f)
            {
                q++;
                r -= f;
            }
            x = (q << RANS1_BITS) + r + cb.r1Cum[idx];
        }
        r1StateBuf = Buffer.allocUnsafe(4);
        r1StateBuf.writeUInt32LE(x >>> 0, 0);
        r1PaySlice = Buffer.from(scratch.subarray(wPos));
    }

    const hdr = [cbIdx];

    for (let k = 0; k < 20; k++) writeUvarint(hdr, pg.chunks[k].length);
    writeUvarint(hdr, r4PaySlice ? r4PaySlice.length : 0);
    writeUvarint(hdr, r1PaySlice ? r1PaySlice.length : 0);

    const parts = [Buffer.from(hdr)];

    if (r4StateBuf)
    {
        parts.push(r4StateBuf, r4PaySlice);
    }
    if (r1StateBuf)
    {
        parts.push(r1StateBuf, r1PaySlice);
    }
    if (pg.chunks[19].length > 0) parts.push(Buffer.from(pg.chunks[19]));

    return Buffer.concat(parts);
}

/**
 * 离线校验用的 VGS1 页记录解码（仅用于编码器自检；运行时解码在
 * packages/virtual-mesh/src/format/vgs1-decoder.ts）。
 * @param {Uint8Array|Buffer} record
 * @param {{ codebooks: Array<{ r4Luts: Array<Uint32Array|null>, r1Lut: Uint32Array }> }} cbSet
 * @returns {Uint8Array[]} 20 个 chunk
 */
export function decodeVgs1RecordForVerify(record, cbSet)
{
    let p = 0;
    const recordLen = record.length;

    function readU8(what)
    {
        if (p >= recordLen) throw new Error(`VGS1 记录截断：${what}`);

        return record[p++];
    }
    function readUvarint(what)
    {
        let v = 0;
        let sh = 0;
        let b;

        do
        {
            b = readU8(what);
            v |= (b & 0x7f) << sh;
            sh += 7;
            if (sh > 35) throw new Error(`VGS1 uvarint 过长：${what}`);
        } while (b & 0x80);

        return v >>> 0;
    }

    const cbIdx = readU8('cbIdx');

    if (!cbSet.codebooks[cbIdx]) throw new Error(`VGS1 码本索引越界：${cbIdx}`);
    const cb = cbSet.codebooks[cbIdx];
    const lens = new Uint32Array(20);
    let r4Total = 0;

    for (let k = 0; k < 20; k++)
    {
        lens[k] = readUvarint(`lens[${k}]`);
        if (k !== 1 && k !== 19) r4Total += lens[k];
    }
    const r4PayLen = readUvarint('r4PayLen');
    const r1PayLen = readUvarint('r1PayLen');
    const chunks = new Array(20);

    if (r4Total > 0)
    {
        if (p + 16 + r4PayLen > recordLen) throw new Error('VGS1 rANS4 载荷越界');
        let x0 = record[p] | (record[p + 1] << 8) | (record[p + 2] << 16) | (record[p + 3] << 24);
        let x1 = record[p + 4] | (record[p + 5] << 8) | (record[p + 6] << 16) | (record[p + 7] << 24);
        let x2 = record[p + 8] | (record[p + 9] << 8) | (record[p + 10] << 16) | (record[p + 11] << 24);
        let x3 = record[p + 12] | (record[p + 13] << 8) | (record[p + 14] << 16) | (record[p + 15] << 24);

        p += 16;
        const r4End = p + r4PayLen;
        let gIdx = 0;

        for (const k of VGS1_R4_CHUNKS)
        {
            const len = lens[k];

            if (len === 0)
            {
                chunks[k] = new Uint8Array(0);
                continue;
            }
            const out = new Uint8Array(len);
            const lut = cb.r4Luts[k];

            if (!lut) throw new Error(`VGS1 码本缺流 ${k}`);
            for (let j = 0; j < len; j++)
            {
                const lane = gIdx & 3;
                let x = lane === 0 ? x0 : lane === 1 ? x1 : lane === 2 ? x2 : x3;
                const e = lut[x & 2047];

                out[j] = e & 0xff;
                x = (Math.imul((e >>> 8) & 0xfff, x >>> RANS4_BITS) + (e >>> 20)) | 0;
                if (x < RANS4_L)
                {
                    if (p >= r4End) throw new Error('VGS1 rANS4 载荷截断');
                    x = (x << 8) | record[p++];
                    if (x < RANS4_L)
                    {
                        if (p >= r4End) throw new Error('VGS1 rANS4 载荷截断');
                        x = (x << 8) | record[p++];
                    }
                }
                if (lane === 0) x0 = x;
                else if (lane === 1) x1 = x;
                else if (lane === 2) x2 = x;
                else x3 = x;
                gIdx++;
            }
            chunks[k] = out;
        }
        if (p !== r4End || x0 !== RANS4_L || x1 !== RANS4_L || x2 !== RANS4_L || x3 !== RANS4_L)
        {
            throw new Error(`VGS1 rANS4 终态不匹配：p=${p}/${r4End} x=[${x0},${x1},${x2},${x3}]`);
        }
    }
    else
    {
        if (r4PayLen !== 0) throw new Error('VGS1 rANS4 空符号流但载荷非空');
        for (const k of VGS1_R4_CHUNKS) chunks[k] = new Uint8Array(0);
    }

    const ebLen = lens[1];

    if (ebLen > 0)
    {
        if (p + 4 + r1PayLen > recordLen) throw new Error('VGS1 rANS1 载荷越界');
        const out = new Uint8Array(ebLen);
        let x = record[p] | (record[p + 1] << 8) | (record[p + 2] << 16) | (record[p + 3] << 24);

        p += 4;
        const r1End = p + r1PayLen;
        let ctx = 0;

        for (let i = 0; i < ebLen; i++)
        {
            const e = cb.r1Lut[(ctx << RANS1_BITS) | (x & 0xff)];
            const sym = e & 0xf;

            out[i] = sym;
            ctx = sym;
            x = (Math.imul((e >>> 4) & 0x1ff, x >>> RANS1_BITS) + (e >>> 16)) | 0;
            if (x < RANS1_L)
            {
                if (p >= r1End) throw new Error('VGS1 rANS1 载荷截断');
                x = (x << 8) | record[p++];
                if (x < RANS1_L)
                {
                    if (p >= r1End) throw new Error('VGS1 rANS1 载荷截断');
                    x = (x << 8) | record[p++];
                }
            }
        }
        if (p !== r1End || x !== RANS1_L) throw new Error(`VGS1 rANS1 终态不匹配：p=${p}/${r1End} x=${x}`);
        chunks[1] = out;
    }
    else
    {
        if (r1PayLen !== 0) throw new Error('VGS1 rANS1 空符号流但载荷非空');
        chunks[1] = new Uint8Array(0);
    }

    chunks[19] = record.subarray(p, p + lens[19]);
    if (p + lens[19] !== recordLen) throw new Error(`VGS1 rawBits 长度不匹配：剩余 ${recordLen - p} != ${lens[19]}`);

    return chunks;
}

// ---------------------------------------------------------------------------
// .vgm 解析与 VGC1 组装
// ---------------------------------------------------------------------------

function parseVgmInput(buf)
{
    if (buf.length < VGM_HEADER_BYTES) throw new Error(`.vgm 文件过短：${buf.length} B`);
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const magic = readU32(dv, 0);

    if (magic !== VGM_MAGIC) throw new Error(`.vgm magic 不匹配：0x${magic.toString(16)}`);
    const version = readU32(dv, 4);

    if (version !== 3) throw new Error(`不支持的 .vgm 版本 ${version}`);
    const flags = readU32(dv, 8);
    const totalClusters = readU32(dv, 12);
    const totalPages = readU32(dv, 16);
    const rootPageCount = readU32(dv, 20);
    const maxLodLevel = readU32(dv, 24);
    const sourceTriangleCount = readU32(dv, 28);
    const sourceVertexCount = readU32(dv, 32);
    const totalDagTriangles = readU32(dv, 36);
    const maxPageBytes = readU32(dv, 40);
    const totalGroups = readU32(dv, 44);
    const aabbMin = [dv.getFloat32(48, true), dv.getFloat32(52, true), dv.getFloat32(56, true)];
    const aabbMax = [dv.getFloat32(64, true), dv.getFloat32(68, true), dv.getFloat32(72, true)];
    const clusterMetaOffset = readU64(dv, 80);
    const pageTableOffset = readU64(dv, 88);
    const groupDirOffset = readU64(dv, 96);
    const groupDepsOffset = readU64(dv, 104);
    const pageDataOffset = readU64(dv, 112);
    const totalGroupDeps = readU32(dv, 120);
    const rootGroupId = readU32(dv, 124);

    if (rootPageCount > totalPages || totalPages === 0) throw new Error(`.vgm 页数非法：root=${rootPageCount} total=${totalPages}`);
    if (clusterMetaOffset + totalClusters * CLUSTER_META_BYTES > buf.length) throw new Error('.vgm 簇元数据表越界');
    if (pageTableOffset + totalPages * PAGE_DIR_BYTES > buf.length) throw new Error('.vgm 页目录表越界');
    if (pageDataOffset > buf.length) throw new Error('.vgm 页数据偏移越界');
    if (groupDirOffset + totalGroups * 16 > buf.length) throw new Error('.vgm 组目录表越界');
    if (groupDepsOffset + totalGroupDeps * 4 > buf.length) throw new Error('.vgm 组依赖表越界');

    const pages = [];

    for (let p = 0; p < totalPages; p++)
    {
        const o = pageTableOffset + p * PAGE_DIR_BYTES;
        const byteOffset = readU64(dv, o);
        const byteSize = readU32(dv, o + 8);
        const decodedByteSize = readU32(dv, o + 12);
        const clusterStart = readU32(dv, o + 16);
        const clusterCount = readU32(dv, o + 20);
        const lodLevel = readU32(dv, o + 28);

        if (byteOffset + byteSize > buf.length) throw new Error(`.vgm 页 ${p} 数据越界`);
        if (byteSize < 92) throw new Error(`.vgm 页 ${p} 过短`);
        const blob = buf.subarray(byteOffset, byteOffset + byteSize);

        if (readU32(dv, byteOffset) !== VMZ8_MAGIC) throw new Error(`.vgm 页 ${p} VMZ8 magic 不匹配`);
        const pageFlags = readU32(dv, byteOffset + 12);
        const hdrClusterCount = readU32(dv, byteOffset + 8);
        const hdrDecodedByteSize = readU32(dv, byteOffset + 4);

        if (hdrClusterCount !== clusterCount) throw new Error(`.vgm 页 ${p} 簇数不一致`);
        if (hdrDecodedByteSize !== decodedByteSize) throw new Error(`.vgm 页 ${p} 解码字节数不一致`);
        pages.push({ pid: p, byteOffset, byteSize, decodedByteSize, clusterStart, clusterCount, lodLevel, pageFlags, blob });
    }

    return {
        flags, totalClusters, totalPages, rootPageCount, maxLodLevel, sourceTriangleCount,
        sourceVertexCount, totalDagTriangles, maxPageBytes, totalGroups, totalGroupDeps, rootGroupId,
        aabbMin, aabbMax, clusterMetaOffset, pageDataOffset, pages,
    };
}

function splitVmz8Page(blob, expectedClusterCount)
{
    const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
    const clHdrLen = expectedClusterCount * 2;

    if (92 + clHdrLen > blob.length) throw new Error('VMZ8 页簇头越界');
    const chunks = new Array(20);

    chunks[0] = blob.subarray(92, 92 + clHdrLen);
    let off = 92 + clHdrLen;

    for (let s = 0; s < 19; s++)
    {
        const slen = readU32(dv, 16 + s * 4);

        if (off + slen > blob.length) throw new Error(`VMZ8 页流 ${s} 越界`);
        chunks[1 + s] = blob.subarray(off, off + slen);
        off += slen;
    }
    if (off !== blob.length) throw new Error(`VMZ8 页长度不一致：${off} != ${blob.length}`);

    return chunks;
}

function rebuildVmz8Blob(pageInfo, chunks)
{
    const total = 92 + chunks.reduce((s, c) => s + c.length, 0);
    const out = Buffer.allocUnsafe(total);

    writeU32(out, 0, VMZ8_MAGIC);
    writeU32(out, 4, pageInfo.decodedByteSize);
    writeU32(out, 8, pageInfo.clusterCount);
    writeU32(out, 12, pageInfo.pageFlags);
    for (let s = 0; s < 18; s++) writeU32(out, 16 + s * 4, chunks[1 + s].length);
    writeU32(out, 16 + 18 * 4, chunks[19].length);
    let off = 92;

    for (let k = 0; k < 20; k++)
    {
        out.set(chunks[k], off);
        off += chunks[k].length;
    }

    return out;
}

/**
 * 把 `.vgm` v3 资产编码为 VGC1 容器。
 *
 * @param {Uint8Array|Buffer} input `.vgm` 文件字节
 * @param {{ pagesPerSlice?: number, codebookMax?: number, verify?: boolean, onProgress?: (stage: string) => void }} [options]
 */
export function encodeVgc1(input, options = {})
{
    const tStart = performance.now();
    const pagesPerSlice = options.pagesPerSlice ?? 4;

    if (!Number.isInteger(pagesPerSlice) || pagesPerSlice < 1 || pagesPerSlice > 65535) throw new Error(`非法 pagesPerSlice: ${pagesPerSlice}`);
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    const onProgress = options.onProgress;

    onProgress?.('parse');
    const tParse = performance.now();
    const vgm = parseVgmInput(buf);
    const N = vgm.totalClusters;
    const P = vgm.totalPages;
    const R = vgm.rootPageCount;
    const nonRoot = P - R;
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const vgmPrefix = buf.subarray(0, vgm.pageDataOffset);
    const parseMs = performance.now() - tParse;

    // 1. 元数据：优先 VMT3（去掉尾部的根页 rawSlice，根页另存 RootData section）；失败时回退 RAW prefix。
    //    Phase B（v1.1）：默认再用 VMR3 对 VMT3 payload 做分块静态 rANS4 熵压缩（metadataCodec=3；
    //    压缩后不小于原文时保留 VMT3 codec=1，输出仍为 v1.0 兼容）。可传 metadataCodec:'vmt3' 强制旧口径。
    onProgress?.('metadata');
    const tMeta = performance.now();
    const requestedMetaCodec = options.metadataCodec ?? 'auto';

    if (!['auto', 'vmt3', 'vmr3'].includes(requestedMetaCodec)) throw new Error(`非法 metadataCodec 选项：${requestedMetaCodec}`);
    let metadataPayload;
    let metadataCodec;
    let metadataVmt3Bytes = 0;
    let metadataMinorVersion = 0;
    let metadataVmr3BlockSize = null;

    try
    {
        const expectedRootBytes = vgm.pages.slice(0, R).reduce((s, p) => s + p.byteSize, 0);
        const prefixWithRoot = buf.subarray(0, vgm.pageDataOffset + expectedRootBytes);
        const vmt3Full = buildVmt3MetaBuffer(prefixWithRoot);
        const rootTotalBytes = vmt3Full.readUInt32LE(4);

        if (vmt3Full.length < VMT3_HEADER_BYTES + rootTotalBytes || rootTotalBytes !== expectedRootBytes || vmt3Full.readUInt32LE(0) !== VMT3_MAGIC)
        {
            throw new Error(`VMT3 根页区不一致：${rootTotalBytes} != ${expectedRootBytes}`);
        }
        const vmt3Payload = vmt3Full.subarray(0, vmt3Full.length - rootTotalBytes);

        metadataVmt3Bytes = vmt3Payload.length;
        if (requestedMetaCodec === 'vmt3')
        {
            metadataPayload = vmt3Payload;
            metadataCodec = VGC1_META_VMT3;
        }
        else
        {
            const vmr3BlockSize = options.vmr3BlockSize;
            const vmr3 = encodeVmr3(vmt3Payload, vmr3BlockSize !== undefined ? { blockSize: vmr3BlockSize } : undefined);

            if (requestedMetaCodec === 'vmr3' || vmr3.buffer.length < vmt3Payload.length)
            {
                metadataPayload = vmr3.buffer;
                metadataCodec = VGC1_META_VMT3_RANS;
                metadataMinorVersion = 1;
                metadataVmr3BlockSize = vmr3.stats.blockSize;
            }
            else
            {
                metadataPayload = vmt3Payload;
                metadataCodec = VGC1_META_VMT3;
            }
        }
    }
    catch (err)
    {
        if (requestedMetaCodec === 'vmr3') throw err;
        // VMT3 对极小/仅根页资产（如 cube.vgm 的根组球超出 0.87*maxExt 量化范围）无法表示：
        // 无损回退为原始 `.vgm` 元数据前缀，运行时解析器同时支持 codec 1/2/3。
        metadataPayload = vgmPrefix;
        metadataCodec = VGC1_META_RAW_PREFIX;
    }
    const metadataMs = performance.now() - tMeta;

    // 2. 根页 raw VMZ8 数据区
    const rootBlobs = [];

    for (let p = 0; p < R; p++) rootBlobs.push(Buffer.from(vgm.pages[p].blob));
    const rootDataBytes = rootBlobs.reduce((s, b) => s + b.length, 0);

    // 3. 非根页：chunks 解析 + 质心 + (LOD 降序, 3D-Hilbert) 物理顺序
    onProgress?.('reorder');
    const nonRootPages = [];
    let minX = 1e9;
    let minY = 1e9;
    let minZ = 1e9;
    let maxX = -1e9;
    let maxY = -1e9;
    let maxZ = -1e9;

    for (let p = R; p < P; p++)
    {
        const page = vgm.pages[p];

        if (page.clusterCount <= 0) throw new Error(`非根页 ${p} clusterCount=${page.clusterCount}`);
        const chunks = splitVmz8Page(page.blob, page.clusterCount);
        let sx = 0;
        let sy = 0;
        let sz = 0;

        for (let c = page.clusterStart; c < page.clusterStart + page.clusterCount; c++)
        {
            const o = vgm.clusterMetaOffset + c * CLUSTER_META_BYTES;

            sx += dv.getFloat32(o, true);
            sy += dv.getFloat32(o + 4, true);
            sz += dv.getFloat32(o + 8, true);
        }
        const cx = sx / page.clusterCount;
        const cy = sy / page.clusterCount;
        const cz = sz / page.clusterCount;

        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;
        if (cz < minZ) minZ = cz;
        if (cz > maxZ) maxZ = cz;
        nonRootPages.push({ ...page, chunks, chunksMs: 0, cx, cy, cz, hilbert: 0 });
    }
    const extX = Math.max(1e-5, maxX - minX);
    const extY = Math.max(1e-5, maxY - minY);
    const extZ = Math.max(1e-5, maxZ - minZ);

    for (const pg of nonRootPages)
    {
        const ix = Math.min(255, Math.max(0, Math.floor(((pg.cx - minX) / extX) * 255)));
        const iy = Math.min(255, Math.max(0, Math.floor(((pg.cy - minY) / extY) * 255)));
        const iz = Math.min(255, Math.max(0, Math.floor(((pg.cz - minZ) / extZ) * 255)));

        pg.hilbert = hilbert3D(ix, iy, iz, 8);
    }
    nonRootPages.sort((a, b) => (b.lodLevel - a.lodLevel) || (a.hilbert - b.hilbert) || (a.pid - b.pid));

    // 4. 静态码本训练（K = 1..5；与 VGS1 码本序列化格式一致）
    const tCodebook = performance.now();
    const cbs = [];

    if (nonRootPages.length > 0)
    {
        cbs.push(buildCodebook(nonRootPages));
        if (nonRootPages.length >= 64)
        {
            const seeds = [
                nonRootPages.filter((p) => p.lodLevel === 0),
                nonRootPages.filter((p) => p.lodLevel === 1),
                nonRootPages.filter((p) => p.lodLevel >= 2 && p.lodLevel <= 3),
                nonRootPages.filter((p) => p.lodLevel >= 4),
            ];

            for (const s of seeds)
            {
                if (s.length >= 8) cbs.push(buildCodebook(s));
            }
            for (let iter = 0; iter < 2; iter++)
            {
                const groups = cbs.map(() => []);

                for (const pg of nonRootPages)
                {
                    let best = 0;
                    let bestC = 1e18;

                    for (let c = 0; c < cbs.length; c++)
                    {
                        const cst = estimatePageCost(pg, cbs[c]);

                        if (cst < bestC)
                        {
                            bestC = cst;
                            best = c;
                        }
                    }
                    groups[best].push(pg);
                }
                for (let c = 1; c < cbs.length; c++)
                {
                    if (groups[c].length >= 8) cbs[c] = buildCodebook(groups[c]);
                }
            }
        }
    }
    const codebookBlob = serializeCodebooks(cbs);
    const codebookMs = performance.now() - tCodebook;

    // 5. 逐页编码为 VGS1 记录（物理顺序）
    onProgress?.('encode');
    const tEncode = performance.now();
    const physOrder = new Uint32Array(nonRoot);
    const physRecords = new Array(nonRoot);
    let totalCompressedPageBytes = 0;
    let verifyPages = 0;

    if (options.verify)
    {
        // 延迟到记录构建后统一用 JS 解码器校验
    }
    for (let r = 0; r < nonRoot; r++)
    {
        const pg = nonRootPages[r];
        let bestC = 0;
        let bestCost = 1e18;

        for (let c = 0; c < cbs.length; c++)
        {
            const cst = estimatePageCost(pg, cbs[c]);

            if (cst < bestCost)
            {
                bestCost = cst;
                bestC = c;
            }
        }
        const rec = encodeVgs1Page(pg, bestC, cbs[bestC]);

        physRecords[r] = rec;
        physOrder[r] = pg.pid;
        totalCompressedPageBytes += rec.length;
    }
    const encodeMs = performance.now() - tEncode;

    // 6. 切片（每 slice ≤ pagesPerSlice 个物理连续页，64B 对齐）
    onProgress?.('container');
    const tContainer = performance.now();
    const sliceCount = nonRoot === 0 ? 0 : Math.ceil(nonRoot / pagesPerSlice);
    const sliceMeta = [];

    for (let s = 0; s < sliceCount; s++)
    {
        const firstRank = s * pagesPerSlice;
        const lastRank = Math.min(nonRoot, firstRank + pagesPerSlice);
        const count = lastRank - firstRank;
        let payloadBytes = 0;

        for (let r = firstRank; r < lastRank; r++) payloadBytes += physRecords[r].length;
        const header = Buffer.alloc(SLICE_HEADER_BYTES);

        writeU32(header, 0, VSL1_MAGIC);
        header.writeUInt16LE(1, 4);
        header.writeUInt16LE(SLICE_HEADER_BYTES, 6);
        writeU32(header, 8, s);
        writeU32(header, 12, firstRank);
        header.writeUInt16LE(count, 16);
        header.writeUInt16LE(0, 18);
        writeU32(header, 20, payloadBytes);
        const payloadParts = [];
        const payloadBuf = Buffer.allocUnsafe(payloadBytes);
        let po = 0;

        for (let r = firstRank; r < lastRank; r++)
        {
            payloadBuf.set(physRecords[r], po);
            po += physRecords[r].length;
            payloadParts.push(physRecords[r]);
        }
        writeU32(header, 24, crc32(payloadBuf));
        writeU32(header, 28, 0);
        sliceMeta.push({ header, payloadBuf, payloadBytes, firstRank, count, byteLength: SLICE_HEADER_BYTES + payloadBytes });
    }

    // 7. 计算 64B 对齐布局
    const codebookOffset = VGC1_HEADER_BYTES;
    const metadataOffset = alignUp(codebookOffset + codebookBlob.length, VGC1_ALIGNMENT);
    const pageDirOffset = alignUp(metadataOffset + metadataPayload.length, VGC1_ALIGNMENT);
    const sliceDirOffset = alignUp(pageDirOffset + P * PAGE_ENTRY_BYTES, VGC1_ALIGNMENT);
    const physOrderOffset = alignUp(sliceDirOffset + sliceCount * SLICE_ENTRY_BYTES, VGC1_ALIGNMENT);
    const rootDataOffset = alignUp(physOrderOffset + nonRoot * 4, VGC1_ALIGNMENT);
    let cursor = alignUp(rootDataOffset + rootDataBytes, VGC1_ALIGNMENT);
    const sliceOffsets = [];

    for (let s = 0; s < sliceCount; s++)
    {
        sliceOffsets.push(cursor);
        cursor = alignUp(cursor + sliceMeta[s].byteLength, VGC1_ALIGNMENT);
    }
    const fileBytes = sliceCount > 0 ? sliceOffsets[sliceCount - 1] + sliceMeta[sliceCount - 1].byteLength : cursor;
    // 保留 64B 对齐的尾部填充（最后一 slice 之后无额外填充；fileBytes 即最后 slice 末端）

    // 8. 构建 PageDir（逻辑 pageId 顺序）
    const pageDir = Buffer.alloc(P * PAGE_ENTRY_BYTES);
    const pidToRank = new Map();

    for (let r = 0; r < nonRoot; r++) pidToRank.set(physOrder[r], r);
    let rootCursor = 0;

    for (let p = 0; p < P; p++)
    {
        const page = vgm.pages[p];
        const o = p * PAGE_ENTRY_BYTES;

        if (p < R)
        {
            const blob = rootBlobs[p];

            writeU64(pageDir, o, rootDataOffset + rootCursor);
            writeU32(pageDir, o + 8, blob.length);
            writeU32(pageDir, o + 12, page.decodedByteSize);
            writeU32(pageDir, o + 16, page.clusterStart);
            writeU32(pageDir, o + 20, page.clusterCount);
            pageDir.writeUInt16LE(page.lodLevel & 0xffff, o + 24);
            pageDir.writeUInt16LE(page.pageFlags & 0xffff, o + 26);
            writeU32(pageDir, o + 28, crc32(blob));
            rootCursor += blob.length;
        }
        else
        {
            const r = pidToRank.get(p);
            const rec = physRecords[r];
            const s = Math.floor(r / pagesPerSlice);
            let within = 0;

            for (let k = s * pagesPerSlice; k < r; k++) within += physRecords[k].length;
            writeU64(pageDir, o, sliceOffsets[s] + SLICE_HEADER_BYTES + within);
            writeU32(pageDir, o + 8, rec.length);
            writeU32(pageDir, o + 12, page.decodedByteSize);
            writeU32(pageDir, o + 16, page.clusterStart);
            writeU32(pageDir, o + 20, page.clusterCount);
            pageDir.writeUInt16LE(page.lodLevel & 0xffff, o + 24);
            pageDir.writeUInt16LE(page.pageFlags & 0xffff, o + 26);
            writeU32(pageDir, o + 28, crc32(rec));
        }
    }

    // 9. 构建 SliceDir（CRC32 覆盖整个 slice 字节）
    const sliceDir = Buffer.alloc(sliceCount * SLICE_ENTRY_BYTES);

    for (let s = 0; s < sliceCount; s++)
    {
        const sm = sliceMeta[s];
        const o = s * SLICE_ENTRY_BYTES;
        const whole = Buffer.concat([sm.header, sm.payloadBuf]);

        writeU64(sliceDir, o, sliceOffsets[s]);
        writeU32(sliceDir, o + 8, sm.byteLength);
        writeU32(sliceDir, o + 12, sm.firstRank);
        sliceDir.writeUInt16LE(sm.count, o + 16);
        sliceDir.writeUInt16LE(vgm.pages[physOrder[sm.firstRank]].lodLevel & 0xffff, o + 18);
        writeU32(sliceDir, o + 20, crc32(whole));
        writeU32(sliceDir, o + 24, 0);
        writeU32(sliceDir, o + 28, 0);
    }

    // 10. physOrder 表（rank → logical pageId）
    const physOrderBuf = Buffer.alloc(nonRoot * 4);

    for (let r = 0; r < nonRoot; r++) writeU32(physOrderBuf, r * 4, physOrder[r]);

    // 11. 容器组装
    const out = Buffer.alloc(fileBytes);
    let totalDecodedBytes = 0;

    for (const page of vgm.pages) totalDecodedBytes += page.decodedByteSize;

    out.set(codebookBlob, codebookOffset);
    out.set(metadataPayload, metadataOffset);
    out.set(pageDir, pageDirOffset);
    out.set(sliceDir, sliceDirOffset);
    out.set(physOrderBuf, physOrderOffset);
    let ro = rootDataOffset;

    for (const blob of rootBlobs)
    {
        out.set(blob, ro);
        ro += blob.length;
    }
    for (let s = 0; s < sliceCount; s++)
    {
        const sm = sliceMeta[s];

        out.set(sm.header, sliceOffsets[s]);
        out.set(sm.payloadBuf, sliceOffsets[s] + SLICE_HEADER_BYTES);
    }

    // 12. 头（先写字段，再算 header CRC 写入 248）
    const h = out.subarray(0, VGC1_HEADER_BYTES);
    const vgsFlags = ((vgm.flags & 8) !== 0 ? 1 : 0) | (((vgm.flags >>> 8) & 31) === 15 ? 2 : 0) | 16;

    writeU32(h, 0, VGC1_MAGIC);
    h.writeUInt16LE(VGC1_MAJOR, 4);
    h.writeUInt16LE(metadataMinorVersion, 6);
    writeU32(h, 8, vgsFlags | (vgm.flags & 0x1f00));
    writeU32(h, 12, N);
    writeU32(h, 16, P);
    writeU32(h, 20, R);
    writeU32(h, 24, vgm.maxLodLevel);
    writeU32(h, 28, vgm.sourceTriangleCount);
    writeU32(h, 32, vgm.sourceVertexCount);
    writeU32(h, 36, vgm.totalDagTriangles);
    writeU32(h, 40, vgm.maxPageBytes);
    writeU32(h, 44, vgm.totalGroups);
    writeU32(h, 48, vgm.totalGroupDeps);
    writeU32(h, 52, vgm.rootGroupId);
    writeU32(h, 56, cbs.length);
    writeU32(h, 60, pagesPerSlice);
    writeU64(h, 64, fileBytes);
    writeU64(h, 72, metadataOffset);
    writeU32(h, 80, metadataPayload.length);
    writeU32(h, 84, vgm.pageDataOffset);
    writeU64(h, 88, codebookOffset);
    writeU32(h, 96, codebookBlob.length);
    writeU32(h, 100, sliceCount);
    writeU64(h, 104, sliceDirOffset);
    writeU64(h, 112, pageDirOffset);
    writeU64(h, 120, rootDataOffset);
    writeU32(h, 128, rootDataBytes);
    writeU32(h, 132, crc32(metadataPayload));
    writeU32(h, 136, crc32(codebookBlob));
    writeU32(h, 140, crc32(sliceDir));
    writeU32(h, 144, crc32(pageDir));
    const rootData = out.subarray(rootDataOffset, rootDataOffset + rootDataBytes);

    writeU32(h, 148, crc32(rootData));
    writeU32(h, 152, VGC1_PAGE_RECORD_VGS1);
    writeU32(h, 156, metadataCodec);
    h.writeFloatLE(vgm.aabbMin[0], 160);
    h.writeFloatLE(vgm.aabbMin[1], 164);
    h.writeFloatLE(vgm.aabbMin[2], 168);
    h.writeFloatLE(0, 172);
    h.writeFloatLE(vgm.aabbMax[0], 176);
    h.writeFloatLE(vgm.aabbMax[1], 180);
    h.writeFloatLE(vgm.aabbMax[2], 184);
    h.writeFloatLE(0, 188);
    writeU64(h, 192, totalCompressedPageBytes);
    writeU64(h, 200, totalDecodedBytes);
    writeU64(h, 208, physOrderOffset);
    writeU32(h, 216, nonRoot * 4);
    writeU32(h, 220, crc32(physOrderBuf));
    writeU32(h, 224, VGC1_HEADER_BYTES);
    writeU32(h, 228, VGC1_ALIGNMENT);
    writeU64(h, 232, 0);
    writeU64(h, 240, 0);
    writeU32(h, 248, crc32(h, 0, 248));
    writeU32(h, 252, 0);

    const containerMs = performance.now() - tContainer;

    // 13. 可选逐页校验：VGS1 解码 → 重组 VMZ8 blob 与原始页逐字节比对
    let verifyResult = null;
    const tVerify = performance.now();

    if (options.verify)
    {
        const cbSet = parseVgsCodebooks(codebookBlob, cbs.length);

        for (let r = 0; r < nonRoot; r++)
        {
            const pg = nonRootPages[r];
            const chunks = decodeVgs1RecordForVerify(physRecords[r], cbSet);

            if (chunks.length !== 20) throw new Error('VGS1 校验：chunk 数错误');
            for (let k = 0; k < 20; k++)
            {
                if (chunks[k].length !== pg.chunks[k].length) throw new Error(`VGS1 校验：流 ${k} 长度不一致`);
                for (let i = 0; i < chunks[k].length; i++)
                {
                    if (chunks[k][i] !== pg.chunks[k][i]) throw new Error(`VGS1 校验：流 ${k}[${i}] 不一致`);
                }
            }
            const rebuilt = rebuildVmz8Blob(pg, chunks);

            if (Buffer.compare(rebuilt, pg.blob) !== 0) throw new Error(`VGS1 校验：页 ${pg.pid} 重组 VMZ8 与原始页不一致`);
            verifyPages++;
        }
        for (let p = 0; p < R; p++)
        {
            if (Buffer.compare(rootBlobs[p], vgm.pages[p].blob) !== 0) throw new Error(`VGC1 校验：根页 ${p} 不一致`);
        }
        verifyResult = { pagesVerified: verifyPages, rootPagesVerified: R, bitExact: true };
    }

    const verifyMs = performance.now() - tVerify;
    const totalMs = performance.now() - tStart;

    // 14. 分项统计
    const alignmentPadding = fileBytes - (VGC1_HEADER_BYTES + codebookBlob.length + metadataPayload.length +
        P * PAGE_ENTRY_BYTES + sliceCount * SLICE_ENTRY_BYTES + nonRoot * 4 + rootDataBytes +
        sliceCount * SLICE_HEADER_BYTES + sliceMeta.reduce((s, m) => s + m.payloadBytes, 0));

    const breakdown = {
        header: VGC1_HEADER_BYTES,
        codebooks: codebookBlob.length,
        metadata: metadataPayload.length,
        pageDir: P * PAGE_ENTRY_BYTES,
        sliceDir: sliceCount * SLICE_ENTRY_BYTES,
        physOrder: nonRoot * 4,
        rootData: rootDataBytes,
        sliceHeaders: sliceCount * SLICE_HEADER_BYTES,
        pageRecords: totalCompressedPageBytes,
        alignmentPadding,
        total: fileBytes,
    };
    const vgmRawNonRootPageBytes = vgm.pages.slice(R).reduce((s, p) => s + p.byteSize, 0);

    const stats = {
        format: 'VGC1',
        version: `${VGC1_MAJOR}.${metadataMinorVersion}`,
        input: {
            bytes: buf.length,
            sha256: sha256Hex(buf),
            metadataPrefixBytes: vgm.pageDataOffset,
            clusterMetaBytes: N * CLUSTER_META_BYTES,
            nonRootPageWireBytes: vgmRawNonRootPageBytes,
            rootPageWireBytes: rootDataBytes,
        },
        output: {
            bytes: fileBytes,
            sha256: sha256Hex(out),
            minorVersion: metadataMinorVersion,
            pagesPerSlice,
            sliceCount,
            nonRootPages: nonRoot,
            rootPages: R,
            numCodebooks: cbs.length,
            metadataCodec: metadataCodec === VGC1_META_VMT3 ? 'VMT3' : metadataCodec === VGC1_META_VMT3_RANS ? 'VMR3' : 'RAW_PREFIX',
            metadataStoredBytes: metadataPayload.length,
            metadataVmt3Bytes,
            metadataVmr3BlockSize,
            metadataCrc32: crc32(metadataPayload),
            codebookBlobBytes: codebookBlob.length,
            totalCompressedPageBytes,
            totalDecodedBytes,
        },
        breakdown,
        ratios: {
            totalVsVgm: fileBytes / buf.length,
            totalPct: (fileBytes / buf.length) * 100,
            pageRecordsVsRawNonRootPages: totalCompressedPageBytes / vgmRawNonRootPageBytes,
            pageRecordsPct: (totalCompressedPageBytes / vgmRawNonRootPageBytes) * 100,
            metadataVsRawPrefix: metadataPayload.length / vgm.pageDataOffset,
            metadataVsVmt3Pct: metadataVmt3Bytes > 0 ? (metadataPayload.length / metadataVmt3Bytes) * 100 : 0,
            bytesPerSourceTriangle: fileBytes / Math.max(1, vgm.sourceTriangleCount),
        },
        firstPageCompressedBytes: nonRoot > 0 ? physRecords[0].length : 0,
        timingsMs: {
            parse: parseMs,
            metadata: metadataMs,
            codebooks: codebookMs,
            encodePages: encodeMs,
            container: containerMs,
            verify: verifyMs,
            total: totalMs,
        },
        verify: verifyResult,
    };

    return { buffer: out, stats };
}

/**
 * 独立结构/校验器（不依赖运行时 TS 解码器）：解析头、各段 CRC、目录/切片边界与不变量。
 * @param {Uint8Array|Buffer} input
 */
export function verifyVgc1Structure(input)
{
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    const errors = [];
    const check = (cond, msg) =>
    {
        if (!cond) errors.push(msg);

        return cond;
    };

    if (!check(buf.length >= VGC1_HEADER_BYTES, `文件过短：${buf.length} B < 256`)) return { ok: false, errors };
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const hdrOff = 0;
    const magic = readU32(dv, hdrOff);

    check(magic === VGC1_MAGIC, `bad magic 0x${magic.toString(16)}`);
    check(dv.getUint16(4, true) === VGC1_MAJOR, `bad major version ${dv.getUint16(4, true)}`);
    const minorVersion = dv.getUint16(6, true);

    check(minorVersion <= VGC1_MINOR, `bad minor version ${minorVersion}`);
    const storedHeaderCrc = readU32(dv, 248);
    const calcHeaderCrc = crc32(buf, 0, 248);

    if (!check(storedHeaderCrc === calcHeaderCrc, `header crc mismatch stored=0x${storedHeaderCrc.toString(16)} calc=0x${calcHeaderCrc.toString(16)}`)) return { ok: false, errors };
    const fileBytes = readU64(dv, 64);

    if (!check(fileBytes === buf.length, `fileBytes ${fileBytes} != actual ${buf.length}`)) return { ok: false, errors };
    const N = readU32(dv, 12);
    const P = readU32(dv, 16);
    const R = readU32(dv, 20);
    const G = readU32(dv, 44);
    const deps = readU32(dv, 48);
    const pagesPerSlice = readU32(dv, 60);
    const metadataOffset = readU64(dv, 72);
    const metadataStoredBytes = readU32(dv, 80);
    const codebookOffset = readU64(dv, 88);
    const codebookBlobBytes = readU32(dv, 96);
    const numCodebooks = readU32(dv, 56);
    const sliceCount = readU32(dv, 100);
    const sliceDirOffset = readU64(dv, 104);
    const pageDirOffset = readU64(dv, 112);
    const rootDataOffset = readU64(dv, 120);
    const rootDataBytes = readU32(dv, 128);
    const metadataCodec = readU32(dv, 156);
    const physOrderOffset = readU64(dv, 208);
    const physOrderBytes = readU32(dv, 216);
    const headerBytes = readU32(dv, 224);
    const alignment = readU32(dv, 228);
    const nonRoot = P - R;

    check(headerBytes === VGC1_HEADER_BYTES, `headerBytes=${headerBytes}`);
    check(alignment === VGC1_ALIGNMENT, `alignment=${alignment}`);
    check(R <= P && P > 0, `rootPages ${R} / totalPages ${P}`);
    // 计数与文件大小上限（防损坏头/伪造计数导致巨量循环或越界；正常资产页/簇远小于此）
    check(P <= Math.floor(buf.length / PAGE_ENTRY_BYTES) && P <= 0x1000000, `totalPages ${P} out of range`);
    check(N <= buf.length && R <= P, `totalClusters/rootPages out of range (N=${N}, R=${R})`);
    check(sliceCount <= Math.floor(buf.length / SLICE_ENTRY_BYTES) && pagesPerSlice >= 1 && pagesPerSlice <= 0xffff, `sliceCount/pagesPerSlice out of range`);
    if (errors.length > 0) return { ok: false, errors };
    check([codebookOffset, metadataOffset, pageDirOffset, sliceDirOffset, physOrderOffset, rootDataOffset].every((o) => o % VGC1_ALIGNMENT === 0), 'section offset not 64B aligned');
    check(codebookOffset + codebookBlobBytes <= buf.length, 'codebook section out of range');
    check(metadataOffset + metadataStoredBytes <= buf.length, 'metadata section out of range');
    check(pageDirOffset + P * PAGE_ENTRY_BYTES <= buf.length, 'pageDir out of range');
    check(sliceDirOffset + sliceCount * SLICE_ENTRY_BYTES <= buf.length, 'sliceDir out of range');
    check(physOrderOffset + physOrderBytes <= buf.length, 'physOrder out of range');
    check(rootDataOffset + rootDataBytes <= buf.length, 'rootData out of range');
    check(physOrderBytes === nonRoot * 4, `physOrderBytes ${physOrderBytes} != ${nonRoot * 4}`);
    check(sliceCount === (nonRoot === 0 ? 0 : Math.ceil(nonRoot / pagesPerSlice)), `sliceCount ${sliceCount} inconsistent`);
    check(numCodebooks === 0 ? codebookBlobBytes === 0 : codebookBlobBytes > 0, 'codebook count/blob mismatch');
    check(metadataCodec === VGC1_META_VMT3 || metadataCodec === VGC1_META_RAW_PREFIX || metadataCodec === VGC1_META_VMT3_RANS, `metadataCodec ${metadataCodec}`);
    check(metadataCodec !== VGC1_META_VMT3_RANS || minorVersion >= 1, `metadataCodec 3 requires minor >= 1 (got ${minorVersion})`);
    if (errors.length > 0) return { ok: false, errors };

    const secCrc = (label, off, len, stored) =>
    {
        const calc = crc32(buf, off, off + len);

        check(calc === stored, `${label} crc mismatch stored=0x${stored.toString(16)} calc=0x${calc.toString(16)}`);
    };

    secCrc('codebook', codebookOffset, codebookBlobBytes, readU32(dv, 136));
    secCrc('metadata', metadataOffset, metadataStoredBytes, readU32(dv, 132));
    secCrc('sliceDir', sliceDirOffset, sliceCount * SLICE_ENTRY_BYTES, readU32(dv, 140));
    secCrc('pageDir', pageDirOffset, P * PAGE_ENTRY_BYTES, readU32(dv, 144));
    secCrc('rootData', rootDataOffset, rootDataBytes, readU32(dv, 148));
    secCrc('physOrder', physOrderOffset, physOrderBytes, readU32(dv, 220));
    if (errors.length > 0) return { ok: false, errors };

    // physOrder 唯一性
    const seenPid = new Set();
    let physSum = 0;

    for (let r = 0; r < nonRoot; r++)
    {
        const pid = readU32(dv, physOrderOffset + r * 4);

        check(pid >= R && pid < P, `physOrder[${r}]=${pid} out of non-root range`);
        check(!seenPid.has(pid), `physOrder duplicate pid ${pid}`);
        seenPid.add(pid);
    }

    // pageDir
    let clusterCursor = 0;
    let rootCursor = 0;
    let decodedSum = 0;
    let compressedSum = 0;

    for (let p = 0; p < P; p++)
    {
        const o = pageDirOffset + p * PAGE_ENTRY_BYTES;
        const byteOffset = readU64(dv, o);
        const compressedBytes = readU32(dv, o + 8);
        const decodedByteSize = readU32(dv, o + 12);
        const clusterStart = readU32(dv, o + 16);
        const clusterCount = readU32(dv, o + 20);
        const crc = readU32(dv, o + 28);

        check(clusterStart === clusterCursor, `page ${p} clusterStart ${clusterStart} != ${clusterCursor}`);
        clusterCursor += clusterCount;
        decodedSum += decodedByteSize;
        check(decodedByteSize <= readU32(dv, 40) && (decodedByteSize & 3) === 0, `page ${p} decodedByteSize ${decodedByteSize}`);
        if (p < R)
        {
            check(byteOffset === rootDataOffset + rootCursor, `root page ${p} offset inconsistent`);
            rootCursor += compressedBytes;
            check(byteOffset + compressedBytes <= buf.length, `root page ${p} out of range`);
            check(compressedBytes >= 92 && byteOffset + 4 <= buf.length && readU32(dv, byteOffset) === VMZ8_MAGIC, `root page ${p} VMZ8 magic missing`);
        }
        else
        {
            compressedSum += compressedBytes;
            check(byteOffset + compressedBytes <= buf.length, `page ${p} record out of range`);
            check(crc32(buf, byteOffset, byteOffset + compressedBytes) === crc, `page ${p} crc mismatch`);
        }
    }
    check(clusterCursor === N, `page cluster sum ${clusterCursor} != ${N}`);
    check(rootCursor === rootDataBytes, `root pages sum ${rootCursor} != rootDataBytes ${rootDataBytes}`);
    check(compressedSum === readU64(dv, 192), `compressed page sum ${compressedSum} != header ${readU64(dv, 192)}`);
    check(decodedSum === readU64(dv, 200), `decoded page sum ${decodedSum} != header ${readU64(dv, 200)}`);
    if (errors.length > 0) return { ok: false, errors };

    // sliceDir + slice headers + payload 覆盖
    const covered = new Array(nonRoot).fill(false);

    for (let s = 0; s < sliceCount; s++)
    {
        const o = sliceDirOffset + s * SLICE_ENTRY_BYTES;
        const byteOffset = readU64(dv, o);
        const byteLength = readU32(dv, o + 8);
        const firstPhysRank = readU32(dv, o + 12);
        const pageCount = dv.getUint16(o + 16, true);
        const crc = readU32(dv, o + 20);

        check(byteOffset % VGC1_ALIGNMENT === 0, `slice ${s} offset not aligned`);
        check(byteOffset + byteLength <= buf.length, `slice ${s} out of range`);
        if (byteOffset + byteLength > buf.length || byteLength < SLICE_HEADER_BYTES) continue;
        check(crc32(buf, byteOffset, byteOffset + byteLength) === crc, `slice ${s} crc mismatch`);
        check(readU32(dv, byteOffset) === VSL1_MAGIC, `slice ${s} VSL1 magic missing`);
        check(readU32(dv, byteOffset + 8) === s, `slice ${s} header index mismatch`);
        check(readU32(dv, byteOffset + 12) === firstPhysRank, `slice ${s} header firstPhysRank mismatch`);
        check(dv.getUint16(byteOffset + 16, true) === pageCount, `slice ${s} header pageCount mismatch`);
        const payloadBytes = readU32(dv, byteOffset + 20);

        check(payloadBytes === byteLength - SLICE_HEADER_BYTES, `slice ${s} payloadBytes mismatch`);
        check(crc32(buf, byteOffset + SLICE_HEADER_BYTES, byteOffset + byteLength) === readU32(dv, byteOffset + 24), `slice ${s} payload crc mismatch`);
        check(firstPhysRank === s * pagesPerSlice, `slice ${s} firstPhysRank ${firstPhysRank}`);
        check(pageCount === Math.min(pagesPerSlice, nonRoot - firstPhysRank), `slice ${s} pageCount ${pageCount}`);
        let recCursor = byteOffset + SLICE_HEADER_BYTES;

        for (let i = 0; i < pageCount; i++)
        {
            const rank = firstPhysRank + i;

            covered[rank] = true;
            const pid = readU32(dv, physOrderOffset + rank * 4);
            const po = pageDirOffset + pid * PAGE_ENTRY_BYTES;

            check(readU64(dv, po) === recCursor, `slice ${s} rank ${rank} page ${pid} offset mismatch`);
            recCursor += readU32(dv, po + 8);
        }
        check(recCursor === byteOffset + byteLength, `slice ${s} records do not fill slice`);
    }
    check(covered.every(Boolean), 'some non-root physical rank not covered by slices');

    // metadata codec 头检查
    if (metadataCodec === VGC1_META_VMT3)
    {
        check(metadataStoredBytes >= VMT3_HEADER_BYTES && readU32(dv, metadataOffset) === VMT3_MAGIC, 'VMT3 magic missing');
        if (metadataStoredBytes >= VMT3_HEADER_BYTES)
        {
            check(readU32(dv, metadataOffset + 4) === rootDataBytes, `VMT3 rootTotalBytes ${readU32(dv, metadataOffset + 4)} != rootDataBytes ${rootDataBytes}`);
        }
    }
    else if (metadataCodec === VGC1_META_RAW_PREFIX)
    {
        check(metadataStoredBytes >= VGM_HEADER_BYTES && readU32(dv, metadataOffset) === VGM_MAGIC, 'RAW prefix VGM3 magic missing');
    }
    else if (metadataCodec === VGC1_META_VMT3_RANS)
    {
        try
        {
            const stored = buf.subarray(metadataOffset, metadataOffset + metadataStoredBytes);
            const { raw } = decodeVmr3(stored);

            check(raw.length >= VMT3_HEADER_BYTES && raw.readUInt32LE(0) === VMT3_MAGIC, 'VMR3 解开后 VMT3 magic missing');
            if (raw.length >= VMT3_HEADER_BYTES)
            {
                check(raw.readUInt32LE(4) === rootDataBytes, `VMR3 解开后 VMT3 rootTotalBytes ${raw.readUInt32LE(4)} != rootDataBytes ${rootDataBytes}`);
            }
        }
        catch (err)
        {
            check(false, `VMR3 decode failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    if (errors.length === 0) return { ok: true, errors: [], summary: { bytes: buf.length, totalPages: P, rootPages: R, nonRootPages: nonRoot, sliceCount, pagesPerSlice, numCodebooks, metadataCodec } };

    return { ok: false, errors };
}

export default { encodeVgc1, verifyVgc1Structure, crc32 };
