/**
 * VMR3 元数据熵解码器（VGC1 `metadataCodec = 3`，v1.1 新增；feng3d 原创 MIT）。
 *
 * 容器与离线编码器 `tools/vgm-offline/vmr3-codec.mjs` 逐字节对应（见 docs/virtual-mesh-codec.md §3.4）：
 * Header 32 B（magic `VMR3` / version=1 / headerBytes=32 / rawBytes / rawCrc32 / blockSize /
 * blockCount / storedBytes / headerCrc32）+ blockCount 个独立静态频次表 rANS4 块。
 * 解码为 VMT3 payload（bit-exact，校验头/块/频次/终态/原始 CRC/尾随字节），不依赖任何外部库。
 */
export const VMR3_MAGIC = 0x33524d56; // "VMR3"
export const VMR3_HEADER_BYTES = 32;
const RANS4_BITS = 11;
const RANS4_M = 1 << RANS4_BITS;
const RANS4_L = 1 << 20;

let crcTable: Uint32Array | null = null;

/** CRC-32/ISO-HDLC（与 vgc-format.ts / vmr3-codec.mjs 相同口径；本地实现避免跨模块循环依赖）。 */
function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number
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

function readU32(bytes: Uint8Array, off: number): number
{
    return (bytes[off] | (bytes[off + 1] << 8) | (bytes[off + 2] << 16) | (bytes[off + 3] << 24)) >>> 0;
}

function readU16(bytes: Uint8Array, off: number): number
{
    return bytes[off] | (bytes[off + 1] << 8);
}

/**
 * 解压 VMR3 容器为原始 VMT3 payload（bit-exact）。
 *
 * @param wrapper 元数据段存储字节（`header.metadataStoredBytes`）
 * @param expectedRawBytes 可选的期望解压字节数（通常来自 VMR3 头自身；用于上层一致性校验）
 * @returns 解压后的 VMT3 payload 字节
 */
export function decodeVmr3(wrapper: Uint8Array): Uint8Array
{
    const len = wrapper.byteLength;

    if (len < VMR3_HEADER_BYTES) throw new Error(`VGC1 VMR3 容器过短：${len} B`);
    const dv = new DataView(wrapper.buffer, wrapper.byteOffset, wrapper.byteLength);

    if (dv.getUint32(0, true) !== VMR3_MAGIC) throw new Error('VGC1 VMR3 magic 不匹配');
    const version = dv.getUint16(4, true);
    const headerBytes = dv.getUint16(6, true);

    if (version !== 1) throw new Error(`VGC1 VMR3 版本不支持：${version}`);
    if (headerBytes !== VMR3_HEADER_BYTES) throw new Error(`VGC1 VMR3 headerBytes=${headerBytes}（期望 ${VMR3_HEADER_BYTES}）`);
    const rawBytes = dv.getUint32(8, true);
    const rawCrc = dv.getUint32(12, true);
    const blockSize = dv.getUint32(16, true);
    const blockCount = dv.getUint32(20, true);
    const storedBytes = dv.getUint32(24, true);
    const headerCrc = dv.getUint32(28, true);

    if (crc32(wrapper, 0, 28) !== headerCrc) throw new Error('VGC1 VMR3 头 CRC 不匹配');
    if (storedBytes !== len) throw new Error(`VGC1 VMR3 长度不一致：头声明 ${storedBytes}，实际 ${len}（截断/尾随字节）`);
    if (blockSize < 64 || blockSize > (1 << 20)) throw new Error(`VGC1 VMR3 blockSize 非法：${blockSize}`);
    const expectBlocks = rawBytes === 0 ? 0 : Math.ceil(rawBytes / blockSize);

    if (rawBytes > 128 * 1024 * 1024 || rawBytes > Math.max(1024 * 1024, (len - VMR3_HEADER_BYTES) * 64)) throw new Error(`VGC1 VMR3 rawBytes=${rawBytes} 超出合理上限（压缩比/安全上限）`);
    if (blockCount !== expectBlocks) throw new Error(`VGC1 VMR3 blockCount=${blockCount}（期望 ${expectBlocks}）`);
    if (expectBlocks > Math.floor((len - VMR3_HEADER_BYTES) / 18) + 1) throw new Error(`VGC1 VMR3 blockCount=${expectBlocks} 超出容器可容纳块数`);

    const out = new Uint8Array(rawBytes);
    const lut = new Uint32Array(RANS4_M);
    const seen = new Uint8Array(256);
    let p = VMR3_HEADER_BYTES;
    let outPos = 0;

    for (let b = 0; b < blockCount; b++)
    {
        if (p + 8 > len) throw new Error(`VGC1 VMR3 块 ${b} 头截断`);
        const rawLen = readU32(wrapper, p);
        const storedLen = readU32(wrapper, p + 4);

        p += 8;
        if (rawLen < 1 || rawLen > blockSize || outPos + rawLen > rawBytes) throw new Error(`VGC1 VMR3 块 ${b} rawLen=${rawLen} 非法`);
        if (storedLen < 16 || p + storedLen > len) throw new Error(`VGC1 VMR3 块 ${b} storedLen=${storedLen} 越界`);
        const blockEnd = p + storedLen;

        if (p + 2 > blockEnd) throw new Error(`VGC1 VMR3 块 ${b} 频次表截断`);
        const symCount = readU16(wrapper, p);

        p += 2;
        if (symCount < 1 || symCount > 256) throw new Error(`VGC1 VMR3 块 ${b} symCount=${symCount} 非法`);
        seen.fill(0);
        let acc = 0;

        for (let k = 0; k < symCount; k++)
        {
            if (p >= blockEnd) throw new Error(`VGC1 VMR3 块 ${b} 频次表截断`);
            const sym = wrapper[p++];
            let f = 0;
            let sh = 0;
            let byte: number;

            do
            {
                if (p >= blockEnd) throw new Error(`VGC1 VMR3 块 ${b} 频次表截断`);
                byte = wrapper[p++];
                f |= (byte & 0x7f) << sh;
                sh += 7;
                if (sh > 21) throw new Error(`VGC1 VMR3 块 ${b} 频次 varint 过长`);
            } while (byte & 0x80);
            if (seen[sym]) throw new Error(`VGC1 VMR3 块 ${b} 重复符号 ${sym}`);
            seen[sym] = 1;
            if (f < 1 || acc + f > RANS4_M) throw new Error(`VGC1 VMR3 块 ${b} 符号 ${sym} 频次越界`);
            const base = sym | (f << 8);

            for (let j = 0; j < f; j++) lut[acc + j] = base | (j << 20);
            acc += f;
        }
        if (acc !== RANS4_M) throw new Error(`VGC1 VMR3 块 ${b} 频次和 ${acc} != ${RANS4_M}`);
        if (p + 16 > blockEnd) throw new Error(`VGC1 VMR3 块 ${b} 状态截断`);
        let x0 = readU32(wrapper, p);
        let x1 = readU32(wrapper, p + 4);
        let x2 = readU32(wrapper, p + 8);
        let x3 = readU32(wrapper, p + 12);

        p += 16;
        const payEnd = blockEnd;

        // Phase C：4 路通道展开（每 4 个符号一次循环，保持 i&3 顺序与字节消费顺序不变），
        // 消除逐字节 lane 分支与状态回写；尾部（rawLen%4）仍按 lane 顺序处理。
        const rawLen4 = rawLen & ~3;

        let i = 0;

        for (; i < rawLen4; i += 4)
        {
            let e = lut[x0 & 2047];

            out[outPos++] = e & 0xff;
            x0 = (Math.imul((e >>> 8) & 0xfff, x0 >>> RANS4_BITS) + (e >>> 20)) | 0;
            if (x0 < RANS4_L)
            {
                if (p >= payEnd) throw new Error(`VGC1 VMR3 块 ${b} 载荷截断`);
                x0 = ((x0 << 8) | wrapper[p++]) >>> 0;
                if (x0 < RANS4_L)
                {
                    if (p >= payEnd) throw new Error(`VGC1 VMR3 块 ${b} 载荷截断`);
                    x0 = ((x0 << 8) | wrapper[p++]) >>> 0;
                }
            }
            e = lut[x1 & 2047];
            out[outPos++] = e & 0xff;
            x1 = (Math.imul((e >>> 8) & 0xfff, x1 >>> RANS4_BITS) + (e >>> 20)) | 0;
            if (x1 < RANS4_L)
            {
                if (p >= payEnd) throw new Error(`VGC1 VMR3 块 ${b} 载荷截断`);
                x1 = ((x1 << 8) | wrapper[p++]) >>> 0;
                if (x1 < RANS4_L)
                {
                    if (p >= payEnd) throw new Error(`VGC1 VMR3 块 ${b} 载荷截断`);
                    x1 = ((x1 << 8) | wrapper[p++]) >>> 0;
                }
            }
            e = lut[x2 & 2047];
            out[outPos++] = e & 0xff;
            x2 = (Math.imul((e >>> 8) & 0xfff, x2 >>> RANS4_BITS) + (e >>> 20)) | 0;
            if (x2 < RANS4_L)
            {
                if (p >= payEnd) throw new Error(`VGC1 VMR3 块 ${b} 载荷截断`);
                x2 = ((x2 << 8) | wrapper[p++]) >>> 0;
                if (x2 < RANS4_L)
                {
                    if (p >= payEnd) throw new Error(`VGC1 VMR3 块 ${b} 载荷截断`);
                    x2 = ((x2 << 8) | wrapper[p++]) >>> 0;
                }
            }
            e = lut[x3 & 2047];
            out[outPos++] = e & 0xff;
            x3 = (Math.imul((e >>> 8) & 0xfff, x3 >>> RANS4_BITS) + (e >>> 20)) | 0;
            if (x3 < RANS4_L)
            {
                if (p >= payEnd) throw new Error(`VGC1 VMR3 块 ${b} 载荷截断`);
                x3 = ((x3 << 8) | wrapper[p++]) >>> 0;
                if (x3 < RANS4_L)
                {
                    if (p >= payEnd) throw new Error(`VGC1 VMR3 块 ${b} 载荷截断`);
                    x3 = ((x3 << 8) | wrapper[p++]) >>> 0;
                }
            }
        }
        for (; i < rawLen; i++)
        {
            const lane = i & 3;
            let x = lane === 0 ? x0 : lane === 1 ? x1 : lane === 2 ? x2 : x3;
            const e = lut[x & 2047];

            out[outPos++] = e & 0xff;
            x = (Math.imul((e >>> 8) & 0xfff, x >>> RANS4_BITS) + (e >>> 20)) | 0;
            if (x < RANS4_L)
            {
                if (p >= payEnd) throw new Error(`VGC1 VMR3 块 ${b} 载荷截断`);
                x = ((x << 8) | wrapper[p++]) >>> 0;
                if (x < RANS4_L)
                {
                    if (p >= payEnd) throw new Error(`VGC1 VMR3 块 ${b} 载荷截断`);
                    x = ((x << 8) | wrapper[p++]) >>> 0;
                }
            }
            if (lane === 0) x0 = x;
            else if (lane === 1) x1 = x;
            else if (lane === 2) x2 = x;
            else x3 = x;
        }
        if (p !== payEnd || x0 !== RANS4_L || x1 !== RANS4_L || x2 !== RANS4_L || x3 !== RANS4_L)
        {
            throw new Error(`VGC1 VMR3 块 ${b} rANS4 终态/载荷长度不匹配：p=${p}/${payEnd}`);
        }
    }
    if (p !== len) throw new Error(`VGC1 VMR3 尾随字节：${len - p}`);
    if (outPos !== rawBytes) throw new Error(`VGC1 VMR3 解码字节 ${outPos} != rawBytes ${rawBytes}`);
    if (crc32(out) !== rawCrc) throw new Error('VGC1 VMR3 原始载荷 CRC 不匹配');

    return out;
}
