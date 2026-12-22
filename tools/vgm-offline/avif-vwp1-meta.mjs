/**
 * AVIF 容器最小解析（纯 Node，无外部依赖；#1060 Phase F-B VWP1 AVIF 直存离线元数据）。
 *
 * 仅解析打包/校验需要的字段：ftyp 品牌（avif/avis）、meta/iprp/ipco/ispe 宽高、av1C profile/位深标记。
 * 不替代浏览器 AVIF 解码；运行时解码仍由 ImageDecoder/createImageBitmap 或离线 @jsquash/avif 负责。
 */

import { Buffer } from 'node:buffer';

const AVIF_BRANDS = new Set(['avif', 'avis']);

/** 读取 32-bit big-endian。 */
function u32(buf, off)
{
    return ((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>> 0;
}

/** 读取 ISOBMFF box 列表（支持 size=0 到末尾、size=1 的 64-bit largesize）。 */
function readBoxes(buf, start, end)
{
    const boxes = [];
    let cur = start;

    while (cur + 8 <= end)
    {
        let size = u32(buf, cur);
        const type = buf.subarray(cur + 4, cur + 8).toString('latin1');
        let header = 8;

        if (size === 1)
        {
            if (cur + 16 > end) throw new Error('AVIF box largesize 截断');
            const hi = u32(buf, cur + 8);
            const lo = u32(buf, cur + 12);

            size = hi * 0x100000000 + lo;
            header = 16;
        }
        else if (size === 0)
        {
            size = end - cur;
        }
        if (size < header || cur + size > end) throw new Error(`AVIF box ${type} 长度非法（${size}）`);
        boxes.push({ type, start: cur + header, end: cur + size, header });
        cur += size;
    }
    if (cur !== end) throw new Error('AVIF box 尾部字节不完整');

    return boxes;
}

/** 递归查找第一个指定类型 box（可穿透容器）。 */
function findBox(buf, start, end, type)
{
    for (const b of readBoxes(buf, start, end))
    {
        if (b.type === type) return b;
    }

    return null;
}

/**
 * 解析 AVIF 容器元数据（宽高/品牌/AV1 信息）。
 *
 * @param {Uint8Array|Buffer} input AVIF 字节
 * @returns {{width:number,height:number,majorBrand:string,compatibleBrands:string[],hasAlpha:boolean,av1Profile:number|null,av1Level:number|null,bitDepth:number|null}}
 */
export function parseAvifContainer(input)
{
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);

    if (buf.length < 16) throw new Error('AVIF 文件过短');
    const top = readBoxes(buf, 0, buf.length);
    const ftyp = top.find((b) => b.type === 'ftyp');

    if (!ftyp) throw new Error('AVIF 缺少 ftyp box');
    if (ftyp.end - ftyp.start < 8) throw new Error('AVIF ftyp 截断');
    const majorBrand = buf.subarray(ftyp.start, ftyp.start + 4).toString('latin1');
    const compatibleBrands = [];

    for (let off = ftyp.start + 8; off + 4 <= ftyp.end; off += 4)
    {
        compatibleBrands.push(buf.subarray(off, off + 4).toString('latin1'));
    }
    if (!AVIF_BRANDS.has(majorBrand) && !compatibleBrands.some((b) => AVIF_BRANDS.has(b)))
    {
        throw new Error(`AVIF 品牌非法：major=${majorBrand}`);
    }

    const meta = findBox(buf, 0, buf.length, 'meta');

    if (!meta) throw new Error('AVIF 缺少 meta box');
    // meta 是 FullBox：4 字节 version/flags
    const metaChildren = readBoxes(buf, meta.start + 4, meta.end);
    const iprp = metaChildren.find((b) => b.type === 'iprp');

    if (!iprp) throw new Error('AVIF 缺少 iprp box');
    const iprpChildren = readBoxes(buf, iprp.start, iprp.end);
    const ipco = iprpChildren.find((b) => b.type === 'ipco');

    if (!ipco) throw new Error('AVIF 缺少 ipco box');
    const ipcoChildren = readBoxes(buf, ipco.start, ipco.end);
    const ispe = ipcoChildren.find((b) => b.type === 'ispe');

    if (!ispe || ispe.end - ispe.start < 12) throw new Error('AVIF 缺少 ispe 宽高');
    // ispe FullBox：version/flags(4) + width u32 + height u32
    const width = u32(buf, ispe.start + 4);
    const height = u32(buf, ispe.start + 8);

    if (!(width > 0 && height > 0 && width <= 16384 && height <= 16384)) throw new Error(`AVIF 尺寸非法：${width}x${height}`);
    const av1C = ipcoChildren.find((b) => b.type === 'av1C');
    let av1Profile = null;
    let av1Level = null;
    let bitDepth = null;

    if (av1C && av1C.end - av1C.start >= 4)
    {
        // av1C: marker/version(1) + seq_profile/seq_level_idx_0(1) + ... + 第 3 字节 high_bitdepth/twelve_bit
        const b1 = buf[av1C.start + 1];
        const b3 = buf[av1C.start + 3];

        av1Profile = (b1 >> 5) & 0x7;
        av1Level = b1 & 0x1f;
        const highBitDepth = (b3 >> 6) & 1;
        const twelveBit = (b3 >> 5) & 1;

        bitDepth = twelveBit ? 12 : highBitDepth ? 10 : 8;
    }
    const hasAlpha = ipcoChildren.some((b) => b.type === 'auxC');

    return { width, height, majorBrand, compatibleBrands, hasAlpha, av1Profile, av1Level, bitDepth };
}

export default { parseAvifContainer };
