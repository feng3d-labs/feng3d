#!/usr/bin/env node
/**
 * Independent container/manifest validator for the output of pack-static-min.mjs.
 *
 * Pure Node.js (>=20; tested Node v22.24.0), zero dependencies, cross-platform.
 * Checks (in addition to the encoder's own per-page bit-exact verification):
 *   - manifest.json: every listed output exists, byte size and sha256 match
 *   - VMS1+gzip (`meta/<id>.vmt3.gz`): gzip -> VMS1 header magic/fields, VMT3 inner magic,
 *     expected total length = 32 + vmt3Len + nonRootPages*8 + codebookBytes + inlineVgsBytes
 *   - VGS1 (`vgs/<id>.vgs`, when not inline): file size equals packed.vgsBytes
 *   - WMT1+gzip (`meta/world_<id>.wmeta.gz`, optional): gzip -> WMT1 asset table and embedded
 *     VMS1 entry byte-identical to the standalone VMS1
 *   - WTX1 (`tex/world_<id>.wtex`, optional): asset table with AVIF/JPEG data slices
 *
 * Usage: node tools/vgm-offline/verify-pack.mjs <packDirOrManifest.json>
 * Exit code: 0 = RESULT=OK, 1 = RESULT=FAIL, 2 = usage/read error.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';

const VMS1_MAGIC = 0x31534d56;
const VMT3_MAGIC = 0x33544d56;
const WMT1_MAGIC = 0x31544d57;
const WTX1_MAGIC = 0x31585457;

const target = process.argv[2];
if (!target) {
  console.error('Usage: node tools/vgm-offline/verify-pack.mjs <packDirOrManifest.json>');
  process.exit(2);
}
const manifestPath = path.resolve(fs.existsSync(target) && fs.statSync(target).isDirectory() ? path.join(target, 'manifest.json') : target);
const dir = path.dirname(manifestPath);
if (!fs.existsSync(manifestPath)) {
  console.error(`manifest not found: ${manifestPath}`);
  process.exit(2);
}

const errors = [];
const check = (cond, msg) => {
  if (!cond) errors.push(msg);
  return cond;
};
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
check(manifest.format === 'f3d-vgm-pack-manifest/1', `unexpected manifest format ${manifest.format}`);
check(typeof manifest.asset === 'string' && manifest.asset.length > 0, 'manifest.asset missing');
check(manifest.outputs && Array.isArray(manifest.outputs), 'manifest.outputs missing');
check(manifest.vgmHeader && manifest.packed, 'manifest vgmHeader/packed missing');

// 1. Verify every listed output file (size + sha256).
const outputsByKind = new Map();
for (const o of manifest.outputs || []) {
  outputsByKind.set(o.kind, o);
  if (o.file) {
    const p = path.join(dir, o.file);
    if (check(fs.existsSync(p), `missing output file: ${o.file}`)) {
      const b = fs.readFileSync(p);
      check(b.length === o.bytes, `${o.file}: size ${b.length} != manifest ${o.bytes}`);
      check(sha256(b) === o.sha256, `${o.file}: sha256 mismatch`);
    }
  }
}

// 2. VMS1 + VMT3.
let metaRaw = null;
{
  const meta = outputsByKind.get('VMS1+gzip');
  if (check(meta && meta.file, 'no VMS1+gzip output listed')) {
    const gz = fs.readFileSync(path.join(dir, meta.file));
    metaRaw = zlib.gunzipSync(gz);
    check(metaRaw.length >= 32, 'VMS1 shorter than 32-byte header');
    if (metaRaw.length >= 32) {
      const magic = metaRaw.readUInt32LE(0);
      const vmt3Len = metaRaw.readUInt32LE(4);
      const vgsFlags = metaRaw.readUInt32LE(8);
      const totalPages = metaRaw.readUInt32LE(12);
      const rootPages = metaRaw.readUInt32LE(16);
      const numCodebooks = metaRaw.readUInt32LE(20);
      const inlineVgsLen = metaRaw.readUInt32LE(24);
      const cbBlobLen = metaRaw.readUInt32LE(28);
      check(metaRaw.subarray(0, 4).toString('ascii') === 'VMS1' && magic === VMS1_MAGIC, `bad VMS1 magic 0x${magic.toString(16)}`);
      check(totalPages === manifest.vgmHeader.totalPages, `VMS1 totalPages=${totalPages} != vgm header ${manifest.vgmHeader.totalPages}`);
      check(rootPages === manifest.vgmHeader.rootPages, `VMS1 rootPages=${rootPages} != vgm header ${manifest.vgmHeader.rootPages}`);
      check(numCodebooks >= 1, `VMS1 numCodebooks=${numCodebooks}`);
      check((vgsFlags & 16) === 16, `VMS1 vgsFlags=0x${vgsFlags.toString(16)} missing VMZ8 bit`);
      check(vmt3Len >= 16 && 32 + vmt3Len <= metaRaw.length, `VMS1 vmt3Len=${vmt3Len} out of range`);
      if (32 + vmt3Len <= metaRaw.length) {
        check(metaRaw.readUInt32LE(32) === VMT3_MAGIC, `VMT3 inner magic missing at ${32}`);
        const rootTotalBytes = metaRaw.readUInt32LE(36);
        check(rootTotalBytes > 0 && 32 + vmt3Len >= 48 + rootTotalBytes, `VMT3 rootTotalBytes=${rootTotalBytes} inconsistent with vmt3Len=${vmt3Len}`);
      }
      const nonRoot = totalPages - rootPages;
      const expectLen = 32 + vmt3Len + nonRoot * 4 + nonRoot * 4 + cbBlobLen + inlineVgsLen;
      check(expectLen === metaRaw.length, `VMS1 length=${metaRaw.length} != expected 32+vmt3Len(${vmt3Len})+2*nonRoot*4(${nonRoot * 8})+cbBlob(${cbBlobLen})+inlineVgs(${inlineVgsLen})=${expectLen}`);
      check(nonRoot === manifest.packed.nonRootPages, `VMS1 nonRootPages=${nonRoot} != manifest ${manifest.packed.nonRootPages}`);
      check(inlineVgsLen === (manifest.packed.inlinedInMeta ? manifest.packed.vgsBytes : 0), `VMS1 inlineVgsLen=${inlineVgsLen} inconsistent with manifest inlined=${manifest.packed.inlinedInMeta} vgsBytes=${manifest.packed.vgsBytes}`);
      if (!manifest.packed.inlinedInMeta) {
        const vgs = outputsByKind.get('VGS1');
        check(vgs && vgs.file && vgs.bytes === manifest.packed.vgsBytes, `VGS1 output missing or bytes != packed.vgsBytes (${manifest.packed.vgsBytes})`);
      }
    }
  }
}

// 3. WMT1 (optional).
{
  const wmt = outputsByKind.get('WMT1+gzip');
  if (wmt && wmt.file) {
    const raw = zlib.gunzipSync(fs.readFileSync(path.join(dir, wmt.file)));
    check(raw.length >= 8, 'WMT1 shorter than 8-byte header');
    if (raw.length >= 8) {
      check(raw.readUInt32LE(0) === WMT1_MAGIC, `bad WMT1 magic 0x${raw.readUInt32LE(0).toString(16)}`);
      const count = raw.readUInt32LE(4);
      check(count === 1, `WMT1 assetCount=${count} (minimal packer emits 1)`);
      let p = 8;
      for (let i = 0; i < count; i++) {
        if (!check(p + 4 <= raw.length, 'WMT1 truncated entry header')) break;
        const idLen = raw.readUInt16LE(p);
        const idPad = (idLen + 3) & ~3;
        if (!check(p + 4 + idPad + 4 <= raw.length, 'WMT1 truncated entry id')) break;
        const id = raw.subarray(p + 4, p + 4 + idLen).toString('utf8');
        const vms1Len = raw.readUInt32LE(p + 4 + idPad);
        p += 4 + idPad + 4;
        if (!check(p + vms1Len <= raw.length, `WMT1 entry ${id} truncated`)) break;
        const vms1 = raw.subarray(p, p + vms1Len);
        check(id === manifest.asset, `WMT1 asset id=${id} != manifest asset ${manifest.asset}`);
        check(vms1.readUInt32LE(0) === VMS1_MAGIC, 'WMT1 embedded VMS1 magic missing');
        if (metaRaw) check(Buffer.compare(vms1, metaRaw) === 0, 'WMT1 embedded VMS1 differs from standalone VMS1');
        check(vms1Len === manifest.packed.worldWmetaRawBytes - 8 - (4 + idPad + 4) - ((4 - (vms1Len & 3)) & 3), 'WMT1 vms1Len inconsistent with worldWmetaRawBytes');
        p += vms1Len;
        const vPad = (4 - (vms1Len & 3)) & 3;
        p += vPad;
      }
      check(p === raw.length, `WMT1 parsed ${p} bytes != raw ${raw.length}`);
    }
  }
}

// 4. WTX1 (optional).
{
  const wtx = outputsByKind.get('WTX1');
  if (wtx && wtx.file) {
    const raw = fs.readFileSync(path.join(dir, wtx.file));
    check(raw.length >= 12, 'WTX1 shorter than 12-byte header');
    if (raw.length >= 12) {
      check(raw.readUInt32LE(0) === WTX1_MAGIC, `bad WTX1 magic 0x${raw.readUInt32LE(0).toString(16)}`);
      const count = raw.readUInt32LE(4);
      check(count === (manifest.textures || []).length, `WTX1 textureCount=${count} != manifest ${(manifest.textures || []).length}`);
      let p = 12;
      for (let i = 0; i < count; i++) {
        if (!check(p + 8 <= raw.length, 'WTX1 truncated entry header')) break;
        const urlLen = raw.readUInt16LE(p);
        const mimeCode = raw.readUInt16LE(p + 2);
        const dataLen = raw.readUInt32LE(p + 4);
        p += 8;
        if (!check(p + urlLen + dataLen <= raw.length, 'WTX1 truncated entry body')) break;
        const url = raw.subarray(p, p + urlLen).toString('utf8');
        p += urlLen;
        const data = raw.subarray(p, p + dataLen);
        p += dataLen;
        check(url.startsWith('/assets/'), `WTX1 url ${url} does not start with /assets/`);
        if (mimeCode === 0) check(dataLen >= 12 && data.subarray(4, 8).toString('ascii') === 'ftyp', `WTX1 ${url}: mimeCode=0 but no AVIF ftyp signature`);
        else if (mimeCode === 2) check(dataLen >= 2 && data[0] === 0xff && data[1] === 0xd8, `WTX1 ${url}: mimeCode=2 but no JPEG SOI signature`);
        else errors.push(`WTX1 ${url}: unexpected mimeCode=${mimeCode}`);
        if (i < (manifest.textures || []).length) {
          const mt = manifest.textures[i];
          check(url === `/assets/${mt.file}`, `WTX1 url=${url} != manifest texture order ${mt.file}`);
          check(dataLen === mt.outBytes, `WTX1 ${url}: dataLen=${dataLen} != manifest outBytes=${mt.outBytes}`);
        }
      }
      check(p === raw.length, `WTX1 parsed ${p} bytes != raw ${raw.length}`);
    }
  }
}

if (errors.length === 0) {
  console.log(`verify-pack: asset=${manifest.asset} manifest=${manifestPath}`);
  for (const o of manifest.outputs) {
    console.log(`  ${o.kind.padEnd(12)} ${(o.file || '(inline)').padEnd(40)} ${String(o.bytes).padStart(12)} B  sha256=${o.sha256 || '-'}`);
  }
  if ((manifest.textures || []).length) {
    for (const t of manifest.textures) console.log(`  texture      ${t.file} (${t.kind}): ${t.origBytes} -> ${t.outBytes} B, mimeCode=${t.mimeCode}, psnr=${t.psnrDb}dB${t.angMeanDeg !== null ? `, ang=${t.angMeanDeg}deg` : ''}`);
  }
  console.log('RESULT=OK');
  process.exit(0);
}
for (const e of errors) console.error(`ERROR: ${e}`);
console.log('RESULT=FAIL');
process.exit(1);
