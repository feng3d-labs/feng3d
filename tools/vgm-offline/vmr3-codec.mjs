/**
 * VMR3：VGC1 元数据（VMT3 payload）分块静态 rANS4 熵压缩（feng3d 原创，MIT）。
 *
 * 容器（little-endian）：
 *   Header 32 B:
 *     0  u32 magic = 'VMR3' (0x33524d56)
 *     4  u16 version = 1
 *     6  u16 headerBytes = 32
 *     8  u32 rawBytes          原始 VMT3 payload 字节
 *     12 u32 rawCrc32          CRC-32/ISO-HDLC(raw payload)
 *     16 u32 blockSize         编码块大小（默认 16384）
 *     20 u32 blockCount        块数
 *     24 u32 storedBytes       整个 VMR3 缓冲区字节
 *     28 u32 headerCrc32       CRC32(Header[0..28))
 *   随后 blockCount 个块：
 *     u32 rawLen -> u32 storedLen（16 + payloadLen）-> u16 symCount
 *     symCount × [u8 symbol, uvarint freq (1..2048)]
 *     u32 state[4] -> payload[payloadLen]
 *
 * 每块独立静态频次表（归一化到 M=2048）+ 4 路交错 rANS4（RANS4_BITS=11 / RANS4_L=2^20），
 * 与 VGS1 页记录使用同一套 rANS4 编码约定；解码逐块恢复原始字节（bit-exact），带完整
 * magic/长度/CRC/频次和/终态/尾随字节校验。
 */
let crcTable = null;

/** CRC-32/ISO-HDLC（与 vgc-codec.mjs 相同口径；本地实现避免循环 import）。 */
export function vmr3Crc32(bytes, start = 0, end = bytes.length)
{
    if (!crcTable)
    {
        crcTable = new Uint32Array(256);
        for (let i = 0; i < 256; i++)
        {
            let c = i;
            for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
            crcTable[i] = c >>> 0;
        }
    }
    let crc = 0xffffffff;
    for (let i = start; i < end; i++) crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);

    return (crc ^ 0xffffffff) >>> 0;
}

const crc32 = vmr3Crc32;

export const VMR3_MAGIC = 0x33524d56; // "VMR3"
export const VMR3_HEADER_BYTES = 32;
export const VMR3_DEFAULT_BLOCK_SIZE = 16384;
const RANS4_BITS = 11;
const RANS4_M = 1 << RANS4_BITS;
const RANS4_L = 1 << 20;
const SHIFT_LIM4 = (RANS4_L >>> RANS4_BITS) << 8;

function writeU32(buf, off, v)
{
    buf[off] = v & 0xff;
    buf[off + 1] = (v >>> 8) & 0xff;
    buf[off + 2] = (v >>> 16) & 0xff;
    buf[off + 3] = (v >>> 24) & 0xff;
}

function readU32(buf, off)
{
    return (buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16) | (buf[off + 3] << 24)) >>> 0;
}

function writeU16(buf, off, v)
{
    buf[off] = v & 0xff;
    buf[off + 1] = (v >>> 8) & 0xff;
}

function readU16(buf, off)
{
    return buf[off] | (buf[off + 1] << 8);
}

function pushUvarint(arr, v)
{
    while (v >= 0x80)
    {
        arr.push((v & 0x7f) | 0x80);
        v >>>= 7;
    }
    arr.push(v & 0x7f);
}

function normalizeFreqs(counts, total)
{
    const freqs = new Uint16Array(256);

    if (total === 0)
    {
        freqs[0] = RANS4_M;

        return freqs;
    }
    let sum = 0;
    let maxS = 0;
    const scale = RANS4_M / total;

    for (let s = 0; s < 256; s++)
    {
        const c = counts[s];

        if (c > 0)
        {
            let f = (c * scale + 0.5) | 0;

            if (f < 1) f = 1;
            freqs[s] = f;
            sum += f;
            if (f > freqs[maxS]) maxS = s;
        }
    }
    while (sum > RANS4_M)
    {
        let best = maxS;
        let bestScore = 1e30;

        for (let s = 0; s < 256; s++)
        {
            const f = freqs[s];

            if (f > 1)
            {
                const sc = counts[s] / (f * (f - 1));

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
    while (sum < RANS4_M)
    {
        let best = maxS;
        let bestScore = -1;

        for (let s = 0; s < 256; s++)
        {
            const f = freqs[s];

            if (f > 0)
            {
                const sc = counts[s] / (f * (f + 1));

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

function createBlockScratch(maxBlockBytes)
{
    return {
        counts: new Uint32Array(256),
        cum: new Uint16Array(256),
        invF: new Float64Array(256),
        lim: new Uint32Array(256),
        scratch: new Uint8Array(maxBlockBytes * 2 + 256),
    };
}

function encodeBlock(block, ctx)
{
    const { counts, cum, invF, lim, scratch } = ctx;

    counts.fill(0);
    for (let i = 0; i < block.length; i++) counts[block[i]]++;
    const freqs = normalizeFreqs(counts, block.length);

    let acc = 0;
    let symCount = 0;

    for (let s = 0; s < 256; s++)
    {
        const f = freqs[s];

        cum[s] = acc;
        acc += f;
        if (f > 0)
        {
            symCount++;
            invF[s] = 1.0 / f;
            lim[s] = SHIFT_LIM4 * f;
        }
        else
        {
            lim[s] = 0;
        }
    }

    let wPos = scratch.length;
    let x0 = RANS4_L;
    let x1 = RANS4_L;
    let x2 = RANS4_L;
    let x3 = RANS4_L;

    for (let gIdx = block.length - 1; gIdx >= 0; gIdx--)
    {
        const sym = block[gIdx];
        const f = freqs[sym];
        const c = cum[sym];
        const l = lim[sym];
        const iv = invF[sym];
        const lane = gIdx & 3;
        let x = lane === 0 ? x0 : lane === 1 ? x1 : lane === 2 ? x2 : x3;

        while (x >= l)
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
    }

    const payload = scratch.subarray(wPos);
    const tableBytes = [symCount & 0xff, (symCount >>> 8) & 0xff];

    for (let s = 0; s < 256; s++)
    {
        const f = freqs[s];

        if (f > 0)
        {
            tableBytes.push(s);
            pushUvarint(tableBytes, f);
        }
    }

    const storedLen = 16 + tableBytes.length + payload.length;
    const out = Buffer.allocUnsafe(8 + tableBytes.length + 16 + payload.length);
    let p = 0;

    writeU32(out, p, block.length); p += 4;
    writeU32(out, p, storedLen); p += 4;
    out.set(tableBytes, p);
    p += tableBytes.length;
    writeU32(out, p, x0 >>> 0); p += 4;
    writeU32(out, p, x1 >>> 0); p += 4;
    writeU32(out, p, x2 >>> 0); p += 4;
    writeU32(out, p, x3 >>> 0); p += 4;
    out.set(payload, p);

    return out;
}

/**
 * 编码 VMT3 payload 为 VMR3 容器。
 * @param {Uint8Array|Buffer} raw
 * @param {{ blockSize?: number }} [options]
 */
/**
 * auto block-size 候选（Phase C：按元数据规模自适应；显式传数字 blockSize 时逐字节保持 Phase B 默认口径）。
 * 8312/16384/24576 实测对 citadel_128 / 512 / 1024 元数据分别取到更小输出（见 docs/virtual-mesh-codec.md §13）。
 */
export const VMR3_AUTO_BLOCK_SIZES = [8192, 16384, 24576];

function encodeVmr3WithBlockSize(rawBuf, blockSize)
{
    if (!Number.isInteger(blockSize) || blockSize < 64 || blockSize > (1 << 20)) throw new Error(`VMR3 非法 blockSize: ${blockSize}`);
    const rawBytes = rawBuf.length;
    const blockCount = rawBytes === 0 ? 0 : Math.ceil(rawBytes / blockSize);
    const parts = [];
    const ctx = createBlockScratch(Math.min(blockSize, Math.max(1, rawBytes)));
    let total = VMR3_HEADER_BYTES;

    for (let b = 0; b < blockCount; b++)
    {
        const start = b * blockSize;
        const block = rawBuf.subarray(start, Math.min(rawBytes, start + blockSize));
        const enc = encodeBlock(block, ctx);

        parts.push(enc);
        total += enc.length;
    }

    const out = Buffer.allocUnsafe(total);
    const hdr = out.subarray(0, VMR3_HEADER_BYTES);

    writeU32(hdr, 0, VMR3_MAGIC);
    writeU16(hdr, 4, 1);
    writeU16(hdr, 6, VMR3_HEADER_BYTES);
    writeU32(hdr, 8, rawBytes);
    writeU32(hdr, 12, crc32(rawBuf));
    writeU32(hdr, 16, blockSize);
    writeU32(hdr, 20, blockCount);
    writeU32(hdr, 24, total);
    writeU32(hdr, 28, crc32(hdr, 0, 28));
    let off = VMR3_HEADER_BYTES;

    for (const part of parts)
    {
        out.set(part, off);
        off += part.length;
    }

    return {
        buffer: out,
        stats: {
            rawBytes,
            storedBytes: total,
            blockSize,
            blockCount,
            ratio: rawBytes > 0 ? total / rawBytes : 0,
        },
    };
}

export function encodeVmr3(raw, options = {})
{
    const rawBuf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    const requested = options.blockSize ?? VMR3_DEFAULT_BLOCK_SIZE;

    if (requested === 'auto')
    {
        const candidates = (options.autoBlockSizes ?? VMR3_AUTO_BLOCK_SIZES).filter((v) => Number.isInteger(v) && v >= 64 && v <= (1 << 20));

        if (candidates.length === 0) throw new Error('VMR3 auto blockSize 候选为空');
        let best = null;
        const tried = [];

        for (const bs of candidates)
        {
            const r = encodeVmr3WithBlockSize(rawBuf, bs);

            tried.push({ blockSize: bs, storedBytes: r.buffer.length });
            if (!best || r.buffer.length < best.buffer.length) best = r;
        }
        best.stats.auto = true;
        best.stats.autoTried = tried;

        return best;
    }

    return encodeVmr3WithBlockSize(rawBuf, requested);
}

/**
 * 解码 VMR3 容器（离线校验/测试）。
 * @param {Uint8Array|Buffer} input
 */
export function decodeVmr3(input)
{
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);

    if (buf.length < VMR3_HEADER_BYTES) throw new Error(`VMR3 容器过短：${buf.length} B`);
    if (readU32(buf, 0) !== VMR3_MAGIC) throw new Error('VMR3 magic 不匹配');
    if (readU16(buf, 4) !== 1) throw new Error('VMR3 版本不支持');
    if (readU16(buf, 6) !== VMR3_HEADER_BYTES) throw new Error('VMR3 headerBytes 非法');
    const rawBytes = readU32(buf, 8);
    const rawCrc = readU32(buf, 12);
    const blockSize = readU32(buf, 16);
    const blockCount = readU32(buf, 20);
    const storedBytes = readU32(buf, 24);
    const headerCrc = readU32(buf, 28);

    if (crc32(buf, 0, 28) !== headerCrc) throw new Error('VMR3 头 CRC 不匹配');
    if (storedBytes !== buf.length) throw new Error(`VMR3 长度不一致：头声明 ${storedBytes}，实际 ${buf.length}`);
    if (blockSize < 64 || blockSize > (1 << 20)) throw new Error(`VMR3 blockSize 非法：${blockSize}`);
    if (rawBytes > 128 * 1024 * 1024 || rawBytes > Math.max(1024 * 1024, (buf.length - VMR3_HEADER_BYTES) * 64)) throw new Error(`VMR3 rawBytes=${rawBytes} 超出合理上限（压缩比/安全上限）`);
    const expectBlocks = rawBytes === 0 ? 0 : Math.ceil(rawBytes / blockSize);

    if (expectBlocks > Math.floor((buf.length - VMR3_HEADER_BYTES) / 18) + 1) throw new Error(`VMR3 blockCount=${expectBlocks} 超出容器可容纳块数`);

    if (blockCount !== expectBlocks) throw new Error(`VMR3 blockCount=${blockCount}（期望 ${expectBlocks}）`);
    const out = Buffer.allocUnsafe(rawBytes);
    let p = VMR3_HEADER_BYTES;
    let outPos = 0;

    for (let b = 0; b < blockCount; b++)
    {
        if (p + 8 > buf.length) throw new Error(`VMR3 块 ${b} 头截断`);
        const rawLen = readU32(buf, p); p += 4;
        const storedLen = readU32(buf, p); p += 4;

        if (rawLen < 1 || rawLen > blockSize || outPos + rawLen > rawBytes) throw new Error(`VMR3 块 ${b} rawLen=${rawLen} 非法`);
        if (storedLen < 16 || p + storedLen > buf.length) throw new Error(`VMR3 块 ${b} storedLen=${storedLen} 越界`);
        const blockEnd = p + storedLen;
        if (p + 2 > blockEnd) throw new Error(`VMR3 块 ${b} 频次表截断`);
        const symCount = readU16(buf, p); p += 2;

        if (symCount < 1 || symCount > 256) throw new Error(`VMR3 块 ${b} symCount=${symCount} 非法`);
        const lut = new Uint32Array(RANS4_M);
        const seen = new Uint8Array(256);
        let acc = 0;

        for (let k = 0; k < symCount; k++)
        {
            if (p >= blockEnd) throw new Error(`VMR3 块 ${b} 频次表截断`);
            const sym = buf[p++];
            let f = 0;
            let sh = 0;
            let byte;

            do
            {
                if (p >= blockEnd) throw new Error(`VMR3 块 ${b} 频次表截断`);
                byte = buf[p++];
                f |= (byte & 0x7f) << sh;
                sh += 7;
                if (sh > 21) throw new Error(`VMR3 块 ${b} 频次 varint 过长`);
            } while (byte & 0x80);
            if (seen[sym]) throw new Error(`VMR3 块 ${b} 重复符号 ${sym}`);
            seen[sym] = 1;
            if (f < 1 || acc + f > RANS4_M) throw new Error(`VMR3 块 ${b} 符号 ${sym} 频次越界`);
            const base = sym | (f << 8);

            for (let j = 0; j < f; j++) lut[acc + j] = base | (j << 20);
            acc += f;
        }
        if (acc !== RANS4_M) throw new Error(`VMR3 块 ${b} 频次和 ${acc} != ${RANS4_M}`);
        if (p + 16 > blockEnd) throw new Error(`VMR3 块 ${b} 状态截断`);
        let x0 = readU32(buf, p); p += 4;
        let x1 = readU32(buf, p); p += 4;
        let x2 = readU32(buf, p); p += 4;
        let x3 = readU32(buf, p); p += 4;
        const payEnd = blockEnd;

        for (let i = 0; i < rawLen; i++)
        {
            const lane = i & 3;
            let x = lane === 0 ? x0 : lane === 1 ? x1 : lane === 2 ? x2 : x3;
            const e = lut[x & 2047];

            out[outPos++] = e & 0xff;
            x = (Math.imul((e >>> 8) & 0xfff, x >>> RANS4_BITS) + (e >>> 20)) | 0;
            if (x < RANS4_L)
            {
                if (p >= payEnd) throw new Error(`VMR3 块 ${b} 载荷截断`);
                x = ((x << 8) | buf[p++]) >>> 0;
                if (x < RANS4_L)
                {
                    if (p >= payEnd) throw new Error(`VMR3 块 ${b} 载荷截断`);
                    x = ((x << 8) | buf[p++]) >>> 0;
                }
            }
            if (lane === 0) x0 = x;
            else if (lane === 1) x1 = x;
            else if (lane === 2) x2 = x;
            else x3 = x;
        }
        if (p !== payEnd || x0 !== RANS4_L || x1 !== RANS4_L || x2 !== RANS4_L || x3 !== RANS4_L)
        {
            throw new Error(`VMR3 块 ${b} rANS4 终态/载荷长度不匹配：p=${p}/${payEnd}`);
        }
    }
    if (p !== buf.length) throw new Error(`VMR3 尾随字节：${buf.length - p}`);
    if (outPos !== rawBytes) throw new Error(`VMR3 解码字节 ${outPos} != rawBytes ${rawBytes}`);
    if (crc32(out) !== rawCrc) throw new Error('VMR3 原始载荷 CRC 不匹配');

    return { raw: out, stats: { rawBytes, storedBytes, blockSize, blockCount } };
}

/** 独立结构校验：头部/块表/CRC/回环解码。 */
export function verifyVmr3Structure(input)
{
    const errors = [];

    try
    {
        const buf = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);

        if (buf.length < VMR3_HEADER_BYTES) throw new Error(`容器过短：${buf.length} B`);
        if (readU32(buf, 0) !== VMR3_MAGIC) throw new Error('magic 不匹配');
        if (readU32(buf, 24) !== buf.length) throw new Error('storedBytes 与长度不一致');
        decodeVmr3(buf);
    }
    catch (err)
    {
        errors.push(err instanceof Error ? err.message : String(err));
    }

    return { ok: errors.length === 0, errors };
}
