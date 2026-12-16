#!/usr/bin/env node
/**
 * 独立 VGC1 结构/CRC/解码校验器（feng3d 原创，MIT）。
 *
 * Usage: node tools/vgm-offline/verify-vgc.mjs <asset.vgc> [--vgm <source.vgm>] [--decode]
 *
 * 默认校验：头 magic/版本/header CRC/fileBytes/各段 64B 对齐与边界/段 CRC32/pageDir/sliceDir/
 * physOrder/slice 头与记录覆盖。`--decode` 额外用离线 JS VGS1 解码器逐页重组 VMZ8 blob，
 * 若同时给 `--vgm` 则与源 `.vgm` 对应页逐字节比对（bit-exact）。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
    VMZ8_MAGIC, crc32, decodeVgs1RecordForVerify, parseVgsCodebooks, verifyVgc1Structure,
} from './vgc-codec.mjs';

const args = process.argv.slice(2);
const target = args.find((a) => !a.startsWith('--') && args[args.indexOf(a) - 1] !== '--vgm');

if (!target)
{
    console.error('Usage: node tools/vgm-offline/verify-vgc.mjs <asset.vgc> [--vgm <source.vgm>] [--decode]');
    process.exit(2);
}
const decode = args.includes('--decode');
const vgmIdx = args.indexOf('--vgm');
const vgmPath = vgmIdx >= 0 ? args[vgmIdx + 1] : null;
const vgcPath = path.resolve(target);

if (!fs.existsSync(vgcPath))
{
    console.error(`VGC1 file not found: ${vgcPath}`);
    process.exit(2);
}

const buf = fs.readFileSync(vgcPath);
const res = verifyVgc1Structure(buf);

if (!res.ok)
{
    for (const e of res.errors) console.error(`ERROR: ${e}`);
    console.log('RESULT=FAIL');
    process.exit(1);
}

let decodedPages = 0;

if (decode)
{
    const failure = verifyVgc1Decode(buf, vgmPath ? fs.readFileSync(path.resolve(vgmPath)) : null);

    if (failure)
    {
        console.error(`ERROR: ${failure}`);
        console.log('RESULT=FAIL');
        process.exit(1);
    }
    decodedPages = res.summary.nonRootPages;
}

console.log(`verify-vgc: ${vgcPath} bytes=${buf.length} pages=${res.summary.totalPages} (root=${res.summary.rootPages}) slices=${res.summary.sliceCount} pagesPerSlice=${res.summary.pagesPerSlice} codebooks=${res.summary.numCodebooks} metaCodec=${res.summary.metadataCodec}`);
if (decode) console.log(`  decode: ${decodedPages} non-root pages bit-exact${vgmPath ? ` vs ${vgmPath}` : ''}`);
console.log('RESULT=OK');

/** 逐页解码并重组 VMZ8 blob；返回错误信息或 null。 */
function verifyVgc1Decode(bytes, sourceVgm)
{
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const totalPages = dv.getUint32(16, true);
    const rootPages = dv.getUint32(20, true);
    const numCodebooks = dv.getUint32(56, true);
    const codebookOffset = Number(dv.getBigUint64(88, true));
    const codebookBlobBytes = dv.getUint32(96, true);
    const pageDirOffset = Number(dv.getBigUint64(112, true));
    const codebookBlob = bytes.subarray(codebookOffset, codebookOffset + codebookBlobBytes);
    const cbSet = parseVgsCodebooks(codebookBlob, numCodebooks);

    for (let p = 0; p < totalPages; p++)
    {
        const o = pageDirOffset + p * 32;
        const byteOffset = Number(dv.getBigUint64(o, true));
        const compressedBytes = dv.getUint32(o + 8, true);
        const pageFlags = dv.getUint16(o + 26, true);
        const clusterCount = dv.getUint32(o + 20, true);
        const rec = bytes.subarray(byteOffset, byteOffset + compressedBytes);

        if (crc32(rec) !== dv.getUint32(o + 28, true)) return `page ${p} CRC mismatch`;
        let blob;

        if (p < rootPages)
        {
            blob = rec;
        }
        else
        {
            const chunks = decodeVgs1RecordForVerify(rec, cbSet);
            let total = 92;

            for (const c of chunks) total += c.length;
            blob = Buffer.allocUnsafe(total);
            blob.writeUInt32LE(VMZ8_MAGIC, 0);
            blob.writeUInt32LE(dv.getUint32(o + 12, true), 4);
            blob.writeUInt32LE(clusterCount, 8);
            blob.writeUInt32LE(pageFlags, 12);
            for (let s = 0; s < 18; s++) blob.writeUInt32LE(chunks[1 + s].length, 16 + s * 4);
            blob.writeUInt32LE(chunks[19].length, 16 + 18 * 4);
            let off = 92;

            for (const c of chunks)
            {
                blob.set(c, off);
                off += c.length;
            }
        }
        if (sourceVgm)
        {
            // 源 .vgm 页目录同样按逻辑 pageId 顺序（与 VGC1 pageDir 对应）
            const vdv = new DataView(sourceVgm.buffer, sourceVgm.byteOffset, sourceVgm.byteLength);
            const vptOff = Number(vdv.getBigUint64(88, true));
            const vOff = Number(vdv.getBigUint64(vptOff + p * 32, true));
            const vSize = vdv.getUint32(vptOff + p * 32 + 8, true);
            const orig = sourceVgm.subarray(vOff, vOff + vSize);

            if (Buffer.compare(blob, orig) !== 0) return `page ${p} reconstructed VMZ8 differs from source .vgm`;
        }
    }

    return null;
}
