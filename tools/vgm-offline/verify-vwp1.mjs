#!/usr/bin/env node
/**
 * 独立 VWP1 世界包校验器（feng3d 原创，MIT）。
 *
 * Usage: node tools/vgm-offline/verify-vwp1.mjs <world.vwp1> [--json] [--no-decode]
 *
 * 校验头/CRC/manifest/Asset/Texture/Material/Instance 表、内嵌 VGC1（结构/CRC/VGS1 回环）
 * 与 VTC1（结构/CRC/全量解码）；可选输出 JSON 摘要。
 */
import fs from 'node:fs';
import path from 'node:path';
import { verifyVwp1Structure } from './vwp1-codec.mjs';

const args = process.argv.slice(2);
const target = args.find((a) => !a.startsWith('--'));

if (!target)
{
    console.error('Usage: node tools/vgm-offline/verify-vwp1.mjs <world.vwp1> [--json] [--no-decode]');
    process.exit(2);
}
const worldPath = path.resolve(target);

if (!fs.existsSync(worldPath))
{
    console.error(`VWP1 file not found: ${worldPath}`);
    process.exit(2);
}
const buf = fs.readFileSync(worldPath);
const res = verifyVwp1Structure(buf, { decodeEmbedded: !args.includes('--no-decode') });

if (!res.ok)
{
    for (const e of res.errors) console.error(`ERROR: ${e}`);
    console.log('RESULT=FAIL');
    process.exit(1);
}
if (args.includes('--json'))
{
    console.log(JSON.stringify(res.summary, null, 2));
}
else
{
    console.log(`verify-vwp1: ${worldPath} bytes=${buf.length} worldId=${res.summary.worldId} assets=${res.summary.assetCount} (${res.summary.assetIds.join(',')}) textures=${res.summary.textureCount} materials=${res.summary.materialCount} instances=${res.summary.instanceCount}`);
}
console.log('RESULT=OK');
