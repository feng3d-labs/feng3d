/**
 * VGS1 页记录解码器（静态码本 + 4 路交错 rANS4 11-bit + 6 上下文 Order-1 rANS）。
 *
 * 记录格式与离线打包器 `tools/vgm-offline/pack-static-min.mjs` / `vgc-codec.mjs` 一致：
 *   cbIdx(u8) + lens[20](uvarint) + r4PayLen(uvarint) + r1PayLen(uvarint)
 *   + [r4 state 4×u32 + r4 载荷] + [r1 state u32 + r1 载荷] + rawBits(chunk 19)
 * 其中 chunk 0 = 簇头、chunk 1 = Edgebreaker 符号（Order-1 rANS）、chunks 2..18 = 预测流
 * （rANS4）、chunk 19 = 位打包 rawBits（原样透传）。
 *
 * 本文件为 feng3d 原创实现（MIT），只依赖记录格式规范，不拷贝上游 VM 代码。
 */

export const VGS1_RANS4_BITS = 11;
export const VGS1_RANS4_M = 1 << VGS1_RANS4_BITS; // 2048
export const VGS1_RANS4_L = 1 << 20; // 1048576
export const VGS1_RANS1_BITS = 8;
export const VGS1_RANS1_M = 1 << VGS1_RANS1_BITS; // 256
export const VGS1_RANS1_L = 1 << 20; // 1048576
export const VGS1_RANS1_ALPHA = 6;
export const VGS1_R4_CHUNKS: readonly number[] = [0, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18];

/** 单个静态码本的解码 LUT（r4: 19 项，2048-entry；r1: 6×256-entry）。 */
export interface Vgs1Codebook
{
    readonly r4Luts: ReadonlyArray<Uint32Array | null>;
    readonly r1Lut: Uint32Array;
}

export interface Vgs1CodebookSet
{
    readonly numCodebooks: number;
    readonly codebooks: readonly Vgs1Codebook[];
}

/** 一页解码出的 20 条字节流（与 VGS1 记录的 chunk 一一对应）。 */
export interface Vgs1PageStreams
{
    readonly chunks: readonly Uint8Array[];
}

/** 解析序列化静态码本（与离线 `serializeCodebooks` 对称）；非法/截断输入抛出带 `VGS1` 前缀的错误。 */
export function parseVgs1Codebooks(codebookBlob: Uint8Array, numCodebooks: number): Vgs1CodebookSet
{
    if (!Number.isInteger(numCodebooks) || numCodebooks < 0) throw new Error(`VGS1 numCodebooks 非法：${numCodebooks}`);
    if (numCodebooks === 0)
    {
        if (codebookBlob.byteLength !== 0) throw new Error('VGS1 码本段为空资产却含多余字节');

        return { numCodebooks: 0, codebooks: [] };
    }
    let p = 0;
    const len = codebookBlob.byteLength;

    const readU8 = (what: string): number =>
    {
        if (p >= len) throw new Error(`VGS1 码本截断：${what}`);

        return codebookBlob[p++];
    };
    const codebooks: Vgs1Codebook[] = [];

    for (let cbi = 0; cbi < numCodebooks; cbi++)
    {
        const r4Luts: Array<Uint32Array | null> = new Array(19).fill(null);

        for (const k of VGS1_R4_CHUNKS)
        {
            const tag = readU8(`codebook ${cbi} stream ${k} tag`);

            if (tag === 0) continue;
            const nSym = tag === 1 ? readU8(`codebook ${cbi} stream ${k} nSym`) + 1 : tag;

            if (nSym < 1 || nSym > 256) throw new Error(`VGS1 码本 codebook ${cbi} stream ${k} nSym=${nSym} 非法`);
            const lut = new Uint32Array(VGS1_RANS4_M);
            let acc = 0;

            for (let m = 0; m < nSym; m++)
            {
                const s = readU8(`codebook ${cbi} symbol`);
                let f = readU8(`codebook ${cbi} freq`);

                if ((f & 0x80) !== 0) f = (f & 0x7f) | (readU8(`codebook ${cbi} freq hi`) << 7);
                if (f <= 0 || acc + f > VGS1_RANS4_M) throw new Error(`VGS1 码本 codebook ${cbi} stream ${k} 频次越界`);
                const base = s | (f << 8);

                for (let j = 0; j < f; j++) lut[acc + j] = base | (j << 20);
                acc += f;
            }
            if (acc !== VGS1_RANS4_M) throw new Error(`VGS1 码本 codebook ${cbi} stream ${k} 频次和 ${acc} != ${VGS1_RANS4_M}`);
            r4Luts[k] = lut;
        }

        const r1Lut = new Uint32Array(VGS1_RANS1_ALPHA * VGS1_RANS1_M);

        for (let ctx = 0; ctx < VGS1_RANS1_ALPHA; ctx++)
        {
            const mask = readU8(`codebook ${cbi} r1 mask`);
            const cBase = ctx << VGS1_RANS1_BITS;
            let acc = 0;

            for (let s = 0; s < VGS1_RANS1_ALPHA; s++)
            {
                if ((mask & (1 << s)) !== 0)
                {
                    const f = readU8(`codebook ${cbi} r1 freq`) + 1;
                    const entryBase = s | (f << 4);

                    if (acc + f > VGS1_RANS1_M) throw new Error(`VGS1 码本 codebook ${cbi} r1 ctx ${ctx} 频次越界`);
                    for (let j = 0; j < f; j++) r1Lut[cBase + acc + j] = entryBase | (j << 16);
                    acc += f;
                }
            }
            if (acc !== VGS1_RANS1_M) throw new Error(`VGS1 码本 codebook ${cbi} r1 ctx ${ctx} 频次和 ${acc} != ${VGS1_RANS1_M}`);
        }
        codebooks.push({ r4Luts, r1Lut });
    }
    if (p !== len) throw new Error(`VGS1 码本有多余字节：已解析 ${p} / 共 ${len}`);

    return { numCodebooks, codebooks };
}

/**
 * 解码一条 VGS1 页记录为 20 条字节流（严格边界/终态校验；失败抛出带 `VGS1` 前缀的错误）。
 *
 * @param src 容器/记录缓冲区
 * @param offset 记录起始字节偏移
 * @param length 记录字节长度
 * @param cbSet 已构建 LUT 的静态码本集合
 */
export function decodeVgs1PageRecord(src: Uint8Array, offset: number, length: number, cbSet: Vgs1CodebookSet): Vgs1PageStreams
{
    if (offset < 0 || length < 0 || offset + length > src.byteLength) throw new Error(`VGS1 记录越界：offset=${offset} length=${length} 缓冲=${src.byteLength}`);
    let p = offset;
    const end = offset + length;

    const readU8 = (what: string): number =>
    {
        if (p >= end) throw new Error(`VGS1 记录截断：${what}`);

        return src[p++];
    };
    const readU32 = (what: string): number =>
    {
        if (p + 4 > end) throw new Error(`VGS1 记录截断：${what}`);
        const v = (src[p] | (src[p + 1] << 8) | (src[p + 2] << 16) | (src[p + 3] << 24)) | 0;

        p += 4;

        return v;
    };
    const readUvarint = (what: string): number =>
    {
        let v = 0;
        let sh = 0;

        for (let k = 0; k < 5; k++)
        {
            const b = readU8(what);

            v |= (b & 0x7f) << sh;
            sh += 7;
            if ((b & 0x80) === 0) return v >>> 0;
        }

        throw new Error(`VGS1 uvarint 过长：${what}`);
    };

    const cbIdx = readU8('cbIdx');

    if (cbIdx >= cbSet.numCodebooks) throw new Error(`VGS1 码本索引越界：${cbIdx} >= ${cbSet.numCodebooks}`);
    const cb = cbSet.codebooks[cbIdx];
    const lens = new Uint32Array(20);
    let totalRaw = 0;
    let r4TotalSyms = 0;

    for (let k = 0; k < 20; k++)
    {
        lens[k] = readUvarint(`lens[${k}]`);
        totalRaw += lens[k];
        if (k !== 1 && k !== 19) r4TotalSyms += lens[k];
    }
    // 防伪造超大 lengths 导致 OOM：合法页面原始流总和约等于 VMZ8 wire 大小（≤ 数十 KB）
    const maxRaw = Math.min(16 * 1024 * 1024, Math.max(65536, length * 64));

    if (totalRaw > maxRaw) throw new Error(`VGS1 页流总长异常：${totalRaw} > 上限 ${maxRaw}`);
    const r4PayLen = readUvarint('r4PayLen');
    const r1PayLen = readUvarint('r1PayLen');
    const chunks: Uint8Array[] = new Array(20);

    // 1) 4 路交错 rANS4（chunks 0,2..18）
    if (r4TotalSyms > 0)
    {
        if (r4PayLen > end - p - 16) throw new Error('VGS1 rANS4 载荷越界');
        let x0 = readU32('r4 state0');
        let x1 = readU32('r4 state1');
        let x2 = readU32('r4 state2');
        let x3 = readU32('r4 state3');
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
            const lut = cb.r4Luts[k];

            if (!lut) throw new Error(`VGS1 码本缺少流 ${k} 的频次表`);
            const out = new Uint8Array(len);
            let j = 0;

            // 对齐到 4-lane 边界
            while (j < len && (gIdx & 3) !== 0)
            {
                const lane = gIdx & 3;

                if (lane === 0)
                {
                    let x = x0;
                    const e = lut[x & (VGS1_RANS4_M - 1)];

                    out[j] = e & 0xff;
                    x = (Math.imul((e >>> 8) & 0xfff, x >>> VGS1_RANS4_BITS) + (e >>> 20)) | 0;
                    if (x < VGS1_RANS4_L)
                    {
                        if (p >= r4End) throw new Error('VGS1 rANS4 载荷截断');
                        x = (x << 8) | src[p++];
                        if (x < VGS1_RANS4_L)
                        {
                            if (p >= r4End) throw new Error('VGS1 rANS4 载荷截断');
                            x = (x << 8) | src[p++];
                        }
                    }
                    x0 = x;
                }
                else if (lane === 1)
                {
                    let x = x1;
                    const e = lut[x & (VGS1_RANS4_M - 1)];

                    out[j] = e & 0xff;
                    x = (Math.imul((e >>> 8) & 0xfff, x >>> VGS1_RANS4_BITS) + (e >>> 20)) | 0;
                    if (x < VGS1_RANS4_L)
                    {
                        if (p >= r4End) throw new Error('VGS1 rANS4 载荷截断');
                        x = (x << 8) | src[p++];
                        if (x < VGS1_RANS4_L)
                        {
                            if (p >= r4End) throw new Error('VGS1 rANS4 载荷截断');
                            x = (x << 8) | src[p++];
                        }
                    }
                    x1 = x;
                }
                else if (lane === 2)
                {
                    let x = x2;
                    const e = lut[x & (VGS1_RANS4_M - 1)];

                    out[j] = e & 0xff;
                    x = (Math.imul((e >>> 8) & 0xfff, x >>> VGS1_RANS4_BITS) + (e >>> 20)) | 0;
                    if (x < VGS1_RANS4_L)
                    {
                        if (p >= r4End) throw new Error('VGS1 rANS4 载荷截断');
                        x = (x << 8) | src[p++];
                        if (x < VGS1_RANS4_L)
                        {
                            if (p >= r4End) throw new Error('VGS1 rANS4 载荷截断');
                            x = (x << 8) | src[p++];
                        }
                    }
                    x2 = x;
                }
                else
                {
                    let x = x3;
                    const e = lut[x & (VGS1_RANS4_M - 1)];

                    out[j] = e & 0xff;
                    x = (Math.imul((e >>> 8) & 0xfff, x >>> VGS1_RANS4_BITS) + (e >>> 20)) | 0;
                    if (x < VGS1_RANS4_L)
                    {
                        if (p >= r4End) throw new Error('VGS1 rANS4 载荷截断');
                        x = (x << 8) | src[p++];
                        if (x < VGS1_RANS4_L)
                        {
                            if (p >= r4End) throw new Error('VGS1 rANS4 载荷截断');
                            x = (x << 8) | src[p++];
                        }
                    }
                    x3 = x;
                }
                j++;
                gIdx++;
            }

            // 4 路展开主体（gIdx % 4 === 0）
            for (; j + 3 < len; j += 4)
            {
                let e = lut[x0 & (VGS1_RANS4_M - 1)];

                out[j] = e & 0xff;
                x0 = (Math.imul((e >>> 8) & 0xfff, x0 >>> VGS1_RANS4_BITS) + (e >>> 20)) | 0;
                if (x0 < VGS1_RANS4_L)
                {
                    if (p >= r4End) throw new Error('VGS1 rANS4 载荷截断');
                    x0 = (x0 << 8) | src[p++];
                    if (x0 < VGS1_RANS4_L)
                    {
                        if (p >= r4End) throw new Error('VGS1 rANS4 载荷截断');
                        x0 = (x0 << 8) | src[p++];
                    }
                }
                e = lut[x1 & (VGS1_RANS4_M - 1)];
                out[j + 1] = e & 0xff;
                x1 = (Math.imul((e >>> 8) & 0xfff, x1 >>> VGS1_RANS4_BITS) + (e >>> 20)) | 0;
                if (x1 < VGS1_RANS4_L)
                {
                    if (p >= r4End) throw new Error('VGS1 rANS4 载荷截断');
                    x1 = (x1 << 8) | src[p++];
                    if (x1 < VGS1_RANS4_L)
                    {
                        if (p >= r4End) throw new Error('VGS1 rANS4 载荷截断');
                        x1 = (x1 << 8) | src[p++];
                    }
                }
                e = lut[x2 & (VGS1_RANS4_M - 1)];
                out[j + 2] = e & 0xff;
                x2 = (Math.imul((e >>> 8) & 0xfff, x2 >>> VGS1_RANS4_BITS) + (e >>> 20)) | 0;
                if (x2 < VGS1_RANS4_L)
                {
                    if (p >= r4End) throw new Error('VGS1 rANS4 载荷截断');
                    x2 = (x2 << 8) | src[p++];
                    if (x2 < VGS1_RANS4_L)
                    {
                        if (p >= r4End) throw new Error('VGS1 rANS4 载荷截断');
                        x2 = (x2 << 8) | src[p++];
                    }
                }
                e = lut[x3 & (VGS1_RANS4_M - 1)];
                out[j + 3] = e & 0xff;
                x3 = (Math.imul((e >>> 8) & 0xfff, x3 >>> VGS1_RANS4_BITS) + (e >>> 20)) | 0;
                if (x3 < VGS1_RANS4_L)
                {
                    if (p >= r4End) throw new Error('VGS1 rANS4 载荷截断');
                    x3 = (x3 << 8) | src[p++];
                    if (x3 < VGS1_RANS4_L)
                    {
                        if (p >= r4End) throw new Error('VGS1 rANS4 载荷截断');
                        x3 = (x3 << 8) | src[p++];
                    }
                }
                gIdx += 4;
            }

            // 尾部 0..3 个符号
            while (j < len)
            {
                const lane = gIdx & 3;

                if (lane === 0)
                {
                    const e = lut[x0 & (VGS1_RANS4_M - 1)];

                    out[j] = e & 0xff;
                    x0 = (Math.imul((e >>> 8) & 0xfff, x0 >>> VGS1_RANS4_BITS) + (e >>> 20)) | 0;
                    if (x0 < VGS1_RANS4_L)
                    {
                        if (p >= r4End) throw new Error('VGS1 rANS4 载荷截断');
                        x0 = (x0 << 8) | src[p++];
                        if (x0 < VGS1_RANS4_L)
                        {
                            if (p >= r4End) throw new Error('VGS1 rANS4 载荷截断');
                            x0 = (x0 << 8) | src[p++];
                        }
                    }
                }
                else if (lane === 1)
                {
                    const e = lut[x1 & (VGS1_RANS4_M - 1)];

                    out[j] = e & 0xff;
                    x1 = (Math.imul((e >>> 8) & 0xfff, x1 >>> VGS1_RANS4_BITS) + (e >>> 20)) | 0;
                    if (x1 < VGS1_RANS4_L)
                    {
                        if (p >= r4End) throw new Error('VGS1 rANS4 载荷截断');
                        x1 = (x1 << 8) | src[p++];
                        if (x1 < VGS1_RANS4_L)
                        {
                            if (p >= r4End) throw new Error('VGS1 rANS4 载荷截断');
                            x1 = (x1 << 8) | src[p++];
                        }
                    }
                }
                else if (lane === 2)
                {
                    const e = lut[x2 & (VGS1_RANS4_M - 1)];

                    out[j] = e & 0xff;
                    x2 = (Math.imul((e >>> 8) & 0xfff, x2 >>> VGS1_RANS4_BITS) + (e >>> 20)) | 0;
                    if (x2 < VGS1_RANS4_L)
                    {
                        if (p >= r4End) throw new Error('VGS1 rANS4 载荷截断');
                        x2 = (x2 << 8) | src[p++];
                        if (x2 < VGS1_RANS4_L)
                        {
                            if (p >= r4End) throw new Error('VGS1 rANS4 载荷截断');
                            x2 = (x2 << 8) | src[p++];
                        }
                    }
                }
                else
                {
                    const e = lut[x3 & (VGS1_RANS4_M - 1)];

                    out[j] = e & 0xff;
                    x3 = (Math.imul((e >>> 8) & 0xfff, x3 >>> VGS1_RANS4_BITS) + (e >>> 20)) | 0;
                    if (x3 < VGS1_RANS4_L)
                    {
                        if (p >= r4End) throw new Error('VGS1 rANS4 载荷截断');
                        x3 = (x3 << 8) | src[p++];
                        if (x3 < VGS1_RANS4_L)
                        {
                            if (p >= r4End) throw new Error('VGS1 rANS4 载荷截断');
                            x3 = (x3 << 8) | src[p++];
                        }
                    }
                }
                j++;
                gIdx++;
            }
            chunks[k] = out;
        }
        if (p !== r4End || x0 !== VGS1_RANS4_L || x1 !== VGS1_RANS4_L || x2 !== VGS1_RANS4_L || x3 !== VGS1_RANS4_L)
        {
            throw new Error(`VGS1 rANS4 终态不匹配：p=${p}/${r4End} x=[${x0},${x1},${x2},${x3}]`);
        }
    }
    else
    {
        if (r4PayLen !== 0) throw new Error('VGS1 rANS4 空符号流但载荷长度非 0');
        for (const k of VGS1_R4_CHUNKS) chunks[k] = new Uint8Array(0);
    }

    // 2) Order-1 rANS（chunk 1 = Edgebreaker 符号）
    const ebLen = lens[1];

    if (ebLen > 0)
    {
        if (r1PayLen > end - p - 4) throw new Error('VGS1 rANS1 载荷越界');
        let x = readU32('r1 state');
        const r1End = p + r1PayLen;
        const out = new Uint8Array(ebLen);
        const lut = cb.r1Lut;
        let ctx = 0;

        for (let i = 0; i < ebLen; i++)
        {
            const e = lut[(ctx << VGS1_RANS1_BITS) | (x & 0xff)];
            const sym = e & 0xf;

            out[i] = sym;
            ctx = sym;
            x = (Math.imul((e >>> 4) & 0x1ff, x >>> VGS1_RANS1_BITS) + (e >>> 16)) | 0;
            if (x < VGS1_RANS1_L)
            {
                if (p >= r1End) throw new Error('VGS1 rANS1 载荷截断');
                x = (x << 8) | src[p++];
                if (x < VGS1_RANS1_L)
                {
                    if (p >= r1End) throw new Error('VGS1 rANS1 载荷截断');
                    x = (x << 8) | src[p++];
                }
            }
        }
        if (p !== r1End || x !== VGS1_RANS1_L) throw new Error(`VGS1 rANS1 终态不匹配：p=${p}/${r1End} x=${x}`);
        chunks[1] = out;
    }
    else
    {
        if (r1PayLen !== 0) throw new Error('VGS1 rANS1 空符号流但载荷长度非 0');
        chunks[1] = new Uint8Array(0);
    }

    // 3) rawBits（chunk 19）原样透传
    const rawLen = lens[19];

    if (rawLen !== end - p) throw new Error(`VGS1 rawBits 长度不匹配：剩余 ${end - p} != ${rawLen}`);
    chunks[19] = src.subarray(p, p + rawLen);

    return { chunks };
}
