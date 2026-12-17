/**
 * WTX1 世界贴图包容器（feng3d 原创 MIT；与 VM `world_<id>.wtex` 的 WTX1 布局兼容）。
 *
 * 布局（little-endian，与 webgpu-virtual-mesh `static-range-source.ts` 的 `parseWtx1Bundle` 一致）：
 *   Header 12 B: u32 magic 'WTX1' (0x31585457) + u32 entryCount + u32 reserved(0)
 *   Entries[entryCount]:
 *     u16 urlBytesLen, u16 mimeCode, u32 dataBytesLen, urlUtf8, rawBytes[dataBytesLen]
 * mimeCode：0 = image/avif，1 = image/webp，2 = image/jpeg，3 = image/png；
 * 扩展 16 = application/x-vtc1（feng3d VTC1 贴图，供离线互转/对照；VM 读取端把未知码回退为 image/avif，
 * 因此 VTC1 条目仅用于我方容器/测试，不与 VM 运行时混用）。
 *
 * 只做 1 请求多贴图聚合与结构校验（文件自身无 CRC；由调用方/上层世界包提供完整性校验）。
 */
export const WTX1_MAGIC = 0x31585457; // "WTX1"
export const WTX1_HEADER_BYTES = 12;
export const WTX1_MIME_BY_CODE = {
    0: 'image/avif',
    1: 'image/webp',
    2: 'image/jpeg',
    3: 'image/png',
    16: 'application/x-vtc1',
};
export const WTX1_CODE_BY_MIME = {
    'image/avif': 0,
    'image/webp': 1,
    'image/jpeg': 2,
    'image/png': 3,
    'application/x-vtc1': 16,
};

function writeU16(buf, off, v)
{
    buf[off] = v & 0xff;
    buf[off + 1] = (v >>> 8) & 0xff;
}

function writeU32(buf, off, v)
{
    buf[off] = v & 0xff;
    buf[off + 1] = (v >>> 8) & 0xff;
    buf[off + 2] = (v >>> 16) & 0xff;
    buf[off + 3] = (v >>> 24) & 0xff;
}

function readU16(buf, off)
{
    return buf[off] | (buf[off + 1] << 8);
}

function readU32(buf, off)
{
    return (buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16) | (buf[off + 3] << 24)) >>> 0;
}

let crcTable = null;

function crc32(bytes)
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

    for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);

    return (crc ^ 0xffffffff) >>> 0;
}

/**
 * 解析 mime 类型或 mimeCode。
 * @param {string|number} mime
 * @returns {number}
 */
function resolveMimeCode(mime)
{
    if (typeof mime === 'number')
    {
        if (WTX1_MIME_BY_CODE[mime] === undefined) throw new Error(`WTX1 未知 mimeCode：${mime}`);

        return mime;
    }
    const code = WTX1_CODE_BY_MIME[mime];

    if (code === undefined) throw new Error(`WTX1 不支持的 mime：${mime}`);

    return code;
}

/**
 * 打包 WTX1 世界贴图包。
 * @param {Array<{ url: string, mime: string|number, bytes: Uint8Array|Buffer }>} entries
 * @returns {{ buffer: Buffer, stats: object }}
 */
export function buildWtx1Bundle(entries)
{
    if (!Array.isArray(entries) || entries.length === 0) throw new Error('WTX1 至少需要 1 个条目');
    if (entries.length > 0xffffffff) throw new Error('WTX1 条目数超出 u32');
    const seen = new Set();
    const parts = [];
    const header = Buffer.alloc(WTX1_HEADER_BYTES);
    let totalBytes = 0;
    const statsEntries = [];

    writeU32(header, 0, WTX1_MAGIC);
    writeU32(header, 4, entries.length);
    writeU32(header, 8, 0);
    parts.push(header);
    for (const e of entries)
    {
        if (typeof e.url !== 'string' || e.url.length === 0) throw new Error('WTX1 条目缺少 url');
        if (seen.has(e.url)) throw new Error(`WTX1 重复 url：${e.url}`);
        seen.add(e.url);
        const urlBuf = Buffer.from(e.url, 'utf8');

        if (urlBuf.length > 0xffff) throw new Error(`WTX1 url 过长：${e.url.slice(0, 32)}…`);
        const mimeCode = resolveMimeCode(e.mime);
        const data = Buffer.isBuffer(e.bytes) ? e.bytes : Buffer.from(e.bytes.buffer, e.bytes.byteOffset, e.bytes.byteLength);
        const eh = Buffer.alloc(8);

        writeU16(eh, 0, urlBuf.length);
        writeU16(eh, 2, mimeCode);
        writeU32(eh, 4, data.length);
        parts.push(eh, urlBuf, data);
        totalBytes += data.length;
        statsEntries.push({
            url: e.url,
            mime: WTX1_MIME_BY_CODE[mimeCode],
            mimeCode,
            bytes: data.length,
            crc32: crc32(data),
        });
    }
    const buffer = Buffer.concat(parts);

    return {
        buffer,
        stats: {
            format: 'WTX1',
            entryCount: entries.length,
            fileBytes: buffer.length,
            dataBytes: totalBytes,
            entries: statsEntries,
            crc32: crc32(buffer),
        },
    };
}

/**
 * 解析并严格校验 WTX1 包（magic/计数/边界/UTF-8/重复 url/尾随字节）。
 * @param {Uint8Array|Buffer} input
 * @returns {{ entryCount: number, entries: Array<{ url: string, mime: string, mimeCode: number, bytes: Buffer, offset: number, length: number, crc32: number }>, reserved: number }}
 */
export function parseWtx1Bundle(input)
{
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);

    if (buf.length < WTX1_HEADER_BYTES) throw new Error(`WTX1 文件过短：${buf.length} B`);
    const magic = readU32(buf, 0);

    if (magic !== WTX1_MAGIC) throw new Error('WTX1 magic 不匹配');
    const entryCount = readU32(buf, 4);
    const reserved = readU32(buf, 8);

    if (reserved !== 0) throw new Error(`WTX1 reserved 非 0：${reserved}`);
    if (entryCount === 0) throw new Error('WTX1 entryCount 为 0');
    if (entryCount > Math.floor((buf.length - WTX1_HEADER_BYTES) / 8) + 1) throw new Error(`WTX1 entryCount=${entryCount} 超出文件可容纳条目数`);
    let off = WTX1_HEADER_BYTES;
    const seen = new Set();
    const entries = [];

    for (let i = 0; i < entryCount; i++)
    {
        if (off + 8 > buf.length) throw new Error(`WTX1 条目 ${i} 头截断`);
        const urlLen = readU16(buf, off);
        const mimeCode = readU16(buf, off + 2);
        const dataLen = readU32(buf, off + 4);

        off += 8;
        if (urlLen === 0 || off + urlLen + dataLen > buf.length) throw new Error(`WTX1 条目 ${i} 长度越界/截断`);
        const url = buf.subarray(off, off + urlLen).toString('utf8');

        off += urlLen;
        if (seen.has(url)) throw new Error(`WTX1 重复 url：${url}`);
        seen.add(url);
        const bytes = buf.subarray(off, off + dataLen);

        off += dataLen;
        if (WTX1_MIME_BY_CODE[mimeCode] === undefined) throw new Error(`WTX1 条目 ${i} 未知 mimeCode：${mimeCode}`);
        entries.push({
            url,
            mime: WTX1_MIME_BY_CODE[mimeCode],
            mimeCode,
            bytes,
            offset: off - dataLen,
            length: dataLen,
            crc32: crc32(bytes),
        });
    }
    if (off !== buf.length) throw new Error(`WTX1 尾随字节：${buf.length - off}`);

    return { entryCount, entries, reserved };
}

/** 独立校验 WTX1 结构/CRC（返回错误列表，不抛错）。 */
export function verifyWtx1Structure(input)
{
    try
    {
        const parsed = parseWtx1Bundle(input);

        return { ok: true, errors: [], summary: { entryCount: parsed.entryCount, entries: parsed.entries.map((e) => ({ url: e.url, mime: e.mime, bytes: e.length, crc32: e.crc32 })) } };
    }
    catch (err)
    {
        return { ok: false, errors: [err instanceof Error ? err.message : String(err)] };
    }
}

export default { buildWtx1Bundle, parseWtx1Bundle, verifyWtx1Structure };
