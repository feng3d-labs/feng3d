#!/usr/bin/env node
/**
 * 虚拟几何编解码确定性 fuzz / 边缘输入脚本（M2 #1060 Phase B；小型、确定性、无外部依赖）。
 *
 * 覆盖离线解码/校验入口：
 *   - VGC1（verifyVgc1Structure，含 VMT3/VMR3/VGS1/目录/slice 校验）
 *   - VMR3（decodeVmr3 / verifyVmr3Structure）
 *   - VTC1（decodeVtc1 / verifyVtc1Structure）
 *   - VWP1（verifyVwp1Structure，含内嵌 VGC1/VTC1 校验）
 * 运行时 TS 解码器的同口径 fuzz 在 `packages/virtual-mesh/test/vmr3-edge.spec.ts`（Vitest）中执行。
 *
 * Usage: node scripts/fuzz-virtual-mesh-codec.mjs [--iterations 300] [--seed 1060] [--json <path>]
 *
 * 判据：每个变异输入要么被正常接受（永不崩溃/挂起），要么抛出可预期 Error（消息带对应格式前缀），
 * 不允许非 Error 抛出或未命中格式前缀的异常；脚本确定性（同 seed 同结果），失败即 exit 1。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { encodeVgc1, verifyVgc1Structure } from '../tools/vgm-offline/vgc-codec.mjs';
import { encodeVmr3, decodeVmr3, verifyVmr3Structure, vmr3Crc32 } from '../tools/vgm-offline/vmr3-codec.mjs';
import { encodeVtc1, decodeVtc1, verifyVtc1Structure, vtc1Crc32 } from '../tools/vgm-offline/vtc1.mjs';
import { buildVwp1, verifyVwp1Structure } from '../tools/vgm-offline/vwp1-codec.mjs';
import { buildWtx1Bundle, verifyWtx1Structure } from '../tools/vgm-offline/wtx1.mjs';
import { decodePng, encodePng } from '../tools/vgm-offline/avif-interop.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function parseArgs(argv)
{
    const args = {};

    for (let i = 2; i < argv.length; i++)
    {
        const a = argv[i];

        if (!a.startsWith('--')) throw new Error(`Unexpected positional argument: ${a}`);
        const key = a.slice(2).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        const val = argv[++i];

        if (val === undefined) throw new Error(`Missing value for ${a}`);
        args[key] = val;
    }

    return args;
}

function prng(seed)
{
    let s = seed >>> 0 || 1;

    return () =>
    {
        s ^= s << 13;
        s >>>= 0;
        s ^= s >>> 17;
        s ^= s << 5;
        s >>>= 0;

        return s;
    };
}

const args = parseArgs(process.argv);
const iterations = args.iterations ? Number(args.iterations) : 300;
const seed = args.seed ? Number(args.seed) : 0x1060;
const next = prng(seed);
const failures = [];
const stats = { total: 0, accepted: 0, rejected: 0, validVariantIterations: 0, byTarget: {} };

function sanitizeText(text)
{
    let s = String(text);

    s = s.split(repoRoot).join('<repo>');
    s = s.replace(/(?<![A-Za-z])[A-Za-z]:[\\/][^\s"'`,;)]*/g, '<local-path>');

    return s;
}

function gitBinding()
{
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' });
    const status = spawnSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: repoRoot, encoding: 'utf8' });
    const gitHead = head.status === 0 ? head.stdout.trim() : null;
    const dirtyEntries = status.status === 0 ? status.stdout.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => l.slice(3).trim()) : [];

    return { gitHead, workingTreeDirtyAtRun: dirtyEntries.length > 0, dirtyEntries };
}

function buildSeeds()
{
    const cubeVgm = fs.readFileSync(path.join(repoRoot, 'packages/virtual-mesh/test/fixtures/cube.vgm'));
    const cubeVgc = encodeVgc1(cubeVgm, { pagesPerSlice: 4 }).buffer;
    const meta = Buffer.alloc(1500);

    for (let i = 0; i < meta.length; i++) meta[i] = (i % 89 < 60 ? (i * 7) & 0x3f : next() & 0xff);
    const vmr3 = encodeVmr3(meta, { blockSize: 512 }).buffer;
    const rgba = new Uint8Array(11 * 9 * 4);

    for (let i = 0; i < rgba.length; i++) rgba[i] = (i * 17 + (next() & 7)) & 0xff;
    for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
    const vtc1 = encodeVtc1(rgba, 11, 9, { encoding: 1, semantic: 0, colorSpace: 0 }).buffer;
    const vwp1 = buildVwp1({
        worldId: 'fuzz_world',
        assets: [{ id: 'cube', bytes: cubeVgc }],
        textures: [{ id: 'tex', bytes: vtc1 }],
        materials: [{ id: 'mat', baseColorTexture: 'tex' }],
        instances: [{ name: 'inst', asset: 'cube', material: 'mat' }],
    }).buffer;
    const png = encodePng(rgba, 11, 9);
    const wtx1 = buildWtx1Bundle([
        { url: 'tex/base.vtc1', mime: 'application/x-vtc1', bytes: vtc1 },
        { url: 'tex/base.png', mime: 'image/png', bytes: png },
    ]).buffer;

    // Phase C 修复（审核 P2-3）：每目标构造多个合法变体（语料/种子），让 accepted 覆盖所有格式而不只靠损坏变异；
    // VMR3/VTC1/VWP1 原先 2000 次中 accepted=0，加入合法变体 + 良性保留字节变异后可稳定产生 accepted 样本。
    const makeRgba = (w, h, s2) =>
    {
        const out = new Uint8Array(w * h * 4);

        for (let i = 0; i < out.length; i++) out[i] = (i * 17 + (s2 & 0xff)) & 0xff;
        for (let i = 3; i < out.length; i += 4) out[i] = 255;

        return out;
    };
    const vgcVariants = [];

    for (const pagesPerSlice of [4, 1, 2]) vgcVariants.push(encodeVgc1(cubeVgm, { pagesPerSlice, metadataCodec: 'auto' }).buffer);
    const small16Vgm = fs.readFileSync(path.join(repoRoot, 'packages/virtual-mesh/test/fixtures/small_16.vgm'));

    for (const [pagesPerSlice, metadataCodec] of [[4, 'auto'], [2, 'auto'], [4, 'vmt3'], [4, 'vmr3'], [2, 'vmr3']])
    {
        vgcVariants.push(encodeVgc1(small16Vgm, { pagesPerSlice, metadataCodec }).buffer);
    }
    const vmr3Variants = [];

    for (const [len, blockSize, s2] of [[1500, 512, 11], [1, 64, 12], [333, 128, 13], [2048, 1024, 14], [777, 256, 15]])
    {
        const buf = Buffer.alloc(len);

        for (let i = 0; i < len; i++) buf[i] = i % 89 < 60 ? (i * 7 + s2) & 0x3f : (s2 + i * 13) & 0xff;
        vmr3Variants.push(encodeVmr3(buf, { blockSize }).buffer);
    }
    const vtc1Variants = [];

    for (const [w, h, encoding, semantic, colorSpace, s2] of [[11, 9, 1, 0, 0, 1], [8, 8, 0, 0, 0, 2], [13, 7, 2, 1, 1, 3], [9, 10, 3, 2, 1, 4], [5, 3, 1, 3, 0, 5], [16, 16, 3, 4, 1, 6]])
    {
        vtc1Variants.push(encodeVtc1(makeRgba(w, h, s2), w, h, { encoding, semantic, colorSpace }).buffer);
    }
    const vwp1Variants = [];

    for (const [dedupeTextures, textureCount, matCount, instCount] of [[true, 1, 1, 1], [true, 2, 2, 2], [false, 2, 1, 1], [true, 3, 2, 3]])
    {
        const textures = [];

        for (let i = 0; i < textureCount; i++) textures.push({ id: `tex${i}`, bytes: vtc1Variants[i % vtc1Variants.length] });
        const materials = [];

        for (let i = 0; i < matCount; i++) materials.push({ id: `mat${i}`, baseColorTexture: `tex${i % textureCount}`, normalTexture: null });
        const instances = [];

        for (let i = 0; i < instCount; i++) instances.push({ name: `inst${i}`, asset: 'cube', material: `mat${i % matCount}`, translation: [i, 0, 0] });
        vwp1Variants.push(buildVwp1({ worldId: `fuzz_world_${textureCount}_${dedupeTextures}_${matCount}_${instCount}`, dedupeTextures, assets: [{ id: 'cube', bytes: cubeVgc }], textures, materials, instances }).buffer);
    }
    const wtx1Variants = [];

    for (let k = 1; k <= 4; k++)
    {
        const entries = [];

        for (let i = 0; i < k; i++) entries.push({ url: `tex/e${i}.vtc1`, mime: 'application/x-vtc1', bytes: vtc1Variants[i % vtc1Variants.length] });
        if (k % 2 === 0) entries.push({ url: `tex/e.png`, mime: 'image/png', bytes: encodePng(makeRgba(4 + k, 3, k), 4 + k, 3) });
        wtx1Variants.push(buildWtx1Bundle(entries).buffer);
    }
    const pngVariants = [];

    for (const [w, h, s2] of [[11, 9, 1], [1, 1, 2], [5, 3, 3], [17, 16, 4], [8, 8, 5]]) pngVariants.push(encodePng(makeRgba(w, h, s2), w, h));

    return [
        {
            name: 'VGC1',
            buffer: cubeVgc,
            variants: vgcVariants,
            prefix: /VGC1|VMR3|VMT3|VGS1/,
            run: (b) => verifyVgc1Structure(b),
            isRejected: (result) => result && result.ok === false,
            fixHeader: (b) => b.writeUInt32LE(crc32(b, 0, 248), 248),
            headerOffset: (b) => b.readUInt32LE(0) === 0x31434756,
        },
        {
            name: 'VMR3',
            buffer: vmr3,
            variants: vmr3Variants,
            prefix: /VMR3/,
            run: (b) =>
            {
                const r = verifyVmr3Structure(b);
                const d = decodeVmr3(b);

                return { ok: r.ok && d.raw.length >= 0, errors: r.errors };
            },
            isRejected: (result) => result.ok === false,
            fixHeader: (b) => b.writeUInt32LE(vmr3Crc32(b, 0, 28), 28),
        },
        {
            name: 'VTC1',
            buffer: vtc1,
            variants: vtc1Variants,
            prefix: /VTC1/,
            run: (b) =>
            {
                const r = verifyVtc1Structure(b);
                const d = decodeVtc1(b);

                return { ok: r.ok && d.rgba.length > 0, errors: r.errors };
            },
            isRejected: (result) => result.ok === false,
            fixHeader: (b) => b.writeUInt32LE(vtc1Crc32(b, 0, 60), 60),
        },
        {
            name: 'VWP1',
            buffer: vwp1,
            variants: vwp1Variants,
            prefix: /VWP1|VGC1|VTC1/,
            run: (b) => verifyVwp1Structure(b, { decodeEmbedded: false }),
            isRejected: (result) => result && result.ok === false,
            fixHeader: (b) => b.writeUInt32LE(crc32(b, 0, 248), 248),
        },
        {
            // Phase C：WTX1 世界贴图包（无文件 CRC；结构/边界/UTF-8/重复 url 校验）
            name: 'WTX1',
            buffer: wtx1,
            variants: wtx1Variants,
            prefix: /WTX1/,
            run: (b) => verifyWtx1Structure(b),
            isRejected: (result) => result && result.ok === false,
            fixHeader: () => {},
        },
        {
            // Phase C：PNG 互转编解码（magic/chunk 截断/CRC/IHDR/IDAT 解压/filter）
            name: 'PNG',
            buffer: png,
            variants: pngVariants,
            prefix: /PNG/,
            run: (b) =>
            {
                try
                {
                    const d = decodePng(b);

                    return { ok: d.width > 0 && d.height > 0 && d.rgba.length === d.width * d.height * 4 };
                }
                catch (err)
                {
                    return { ok: false, errors: [err instanceof Error ? err.message : String(err)] };
                }
            },
            isRejected: (result) => result.ok === false,
            fixHeader: () => {},
        },
    ];
}

function crc32(bytes, start = 0, end = bytes.length)
{
    let table = crcTable;

    if (!table)
    {
        table = new Uint32Array(256);
        for (let i = 0; i < 256; i++)
        {
            let c = i;
            for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
            table[i] = c >>> 0;
        }
        crcTable = table;
    }
    let crc = 0xffffffff;
    for (let i = start; i < end; i++) crc = table[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);

    return (crc ^ 0xffffffff) >>> 0;
}

let crcTable = null;

function mutate(target, iter)
{
    const b = Buffer.from(target.buffer);
    const mode = iter % 7;

    if (mode === 6)
    {
        // 合法语料变体（accepted 覆盖所有格式；确定性按 seed/iter 选取）
        const variants = target.variants || [target.buffer];

        return Buffer.from(variants[iter % variants.length]);
    }
    if (mode === 0)
    {
        // VTC1 保留区（offset 40..59）翻转 + 重算头 CRC：合法接受路径
        if (target.name === 'VTC1')
        {
            b[40 + (iter % 20)] ^= 1 << (iter % 8);
            target.fixHeader(b);

            return b;
        }
        const flips = 1 + (next() % 5);

        for (let k = 0; k < flips; k++) b[next() % b.length] ^= 1 << (next() % 8);
    }
    else if (mode === 1)
    {
        return b.subarray(0, next() % b.length);
    }
    else if (mode === 2)
    {
        const start = next() % b.length;
        const len = Math.min(b.length - start, 1 + (next() % 24));

        for (let i = start; i < start + len; i++) b[i] = next() & 0xff;
    }
    else if (mode === 3)
    {
        // 头字段篡改后同步头 CRC（走更深校验路径）
        if (target.name === 'VWP1')
        {
            const off = [12, 16, 20, 24, 36, 52, 68, 84, 100][next() % 9];

            b.writeUInt32LE(next() & 0x7fffffff, off);
            target.fixHeader(b);
        }
        else if (target.name === 'VTC1')
        {
            b.writeUInt32LE(next() & 0x7fffffff, 8 + (next() % 4) * 4);
            target.fixHeader(b);
        }
        else if (target.name === 'WTX1')
        {
            // 头 count/reserved 或首个条目头字段（urlLen/mimeCode/dataLen）
            const off = [4, 8, 12, 14, 16][next() % 5];

            if (off + 4 <= b.length) b.writeUInt32LE(next() & 0x7fffffff, off);
        }
        else if (target.name === 'PNG')
        {
            // 篡改 IHDR 宽度/高度/位深或 IDAT 长度（绕过/触发 CRC 失败）
            const off = [16, 20, 24, 25][next() % 4];

            b[off] ^= 1 << (next() % 8);
        }
        else if (target.name === 'VMR3')
        {
            b.writeUInt32LE(next() & 0x7fffffff, 8 + (next() % 4) * 4);
            target.fixHeader(b);
        }
        else
        {
            const off = [8, 12, 16, 20, 24, 56, 60, 152, 156][next() % 9];

            b.writeUInt32LE(next() & 0x7fffffff, off);
            target.fixHeader(b);
        }
    }
    else if (mode === 4)
    {
        // 极端长度/尺寸字段（不重算 CRC → 头 CRC 先拦截；偶尔重算走到深路径）
        b.writeUInt32LE(next(), next() % Math.min(32, b.length - 4));
        if ((next() & 1) === 1) target.fixHeader(b);
    }
    else
    {
        // 拼接/尾部注入
        const extra = Buffer.alloc(1 + (next() % 16));

        for (let i = 0; i < extra.length; i++) extra[i] = next() & 0xff;
        return Buffer.concat([b, extra]);
    }

    return b;
}

const seeds = buildSeeds();

// 种子自检：未变异必须通过（含全部合法变体）
for (const t of seeds)
{
    for (const [vi, variant] of [t.buffer, ...(t.variants || [])].entries())
    {
        const r = t.run(Buffer.from(variant));

        if (!r || !r.ok) failures.push({ iter: -1, target: t.name, reason: `seed ${t.name} variant#${vi} 自检失败：${(r?.errors || []).slice(0, 3).join('; ')}` });
    }
}

for (let iter = 0; iter < iterations; iter++)
{
    const target = seeds[iter % seeds.length];
    const mutated = mutate(target, iter);
    const isVariantIteration = iter % 7 === 6;

    stats.total++;
    if (isVariantIteration) stats.validVariantIterations++;
    stats.byTarget[target.name] = stats.byTarget[target.name] || { total: 0, accepted: 0, rejected: 0 };
    stats.byTarget[target.name].total++;
    try
    {
        const result = target.run(mutated);
        const rejected = target.isRejected(result);

        if (rejected)
        {
            const msg = String((result.errors || []).join('; ') || 'rejected');

            if (!/VGC1|VMR3|VTC1|VWP1|VGS1|VMT3|WTX1|PNG|magic|CRC|crc|截断|越界|非法|不支持|不一致|过短|长度|频次|尾随|duplicate|bad |out of|invalid|range|table|truncated|mismatch|missing|hash|fileBytes|actual|counts|trailing|expected|difference|IEND|IHDR|IDAT|filter|chunk|unsupported|metadataCodec|page cluster|cluster sum/.test(msg))
            {
                failures.push({ iter, target: target.name, reason: `拒绝原因未命中可预期格式：${msg.slice(0, 160)}` });
            }
            else
            {
                stats.rejected++;
                stats.byTarget[target.name].rejected++;
            }
        }
        else
        {
            stats.accepted++;
            stats.byTarget[target.name].accepted++;
        }
    }
    catch (err)
    {
        const msg = err instanceof Error ? err.message : String(err);

        if (!(err instanceof Error))
        {
            failures.push({ iter, target: target.name, reason: `抛出非 Error：${msg.slice(0, 160)}` });
        }
        else if (!/VGC1|VMR3|VTC1|VWP1|VGS1|VMT3|WTX1|PNG|magic|CRC|crc|截断|越界|非法|不支持|不一致|过短|长度|频次|尾随|duplicate|bad |out of|invalid|range|table|truncated|mismatch|missing|hash|fileBytes|actual|counts|trailing|expected|difference|IEND|IHDR|IDAT|filter|chunk|unsupported|metadataCodec|page cluster|cluster sum/.test(msg))
        {
            failures.push({ iter, target: target.name, reason: `异常信息未命中可预期格式：${msg.slice(0, 160)}` });
        }
        else
        {
            // run() 内部吞掉异常转成 errors 时一般走不到这里；此处统一计为 rejected
            stats.rejected++;
            stats.byTarget[target.name].rejected++;
        }
    }
}

const gitInfo = gitBinding();
const report = {
    format: 'f3d-vm-codec-fuzz/2',
    runId: `1060c-fuzz-${new Date().toISOString()}`,
    measuredAt: new Date().toISOString(),
    measuredCodeCommit: gitInfo.gitHead,
    gitHead: gitInfo.gitHead,
    workingTreeDirtyAtRun: gitInfo.workingTreeDirtyAtRun,
    command: sanitizeText(`node scripts/fuzz-virtual-mesh-codec.mjs ${process.argv.slice(2).join(' ')}`.trim()),
    env: { node: process.version, platform: process.platform, arch: process.arch, osRelease: `${os.type()} ${os.release()}` },
    seed,
    iterations,
    deterministic: true,
    targets: seeds.map((t) => ({ name: t.name, bytes: t.buffer.length, validVariants: (t.variants || []).length })),
    stats,
    failures,
};

if (args.json)
{
    const jsonPath = path.resolve(args.json);

    fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
    fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2) + '\n');
}
console.log(`[fuzz] targets=${seeds.map((t) => `${t.name}(${t.buffer.length}B,variants=${(t.variants || []).length})`).join(', ')} iterations=${iterations} seed=${seed} accepted=${stats.accepted} rejected=${stats.rejected} validVariantIters=${stats.validVariantIterations} failures=${failures.length}`);
console.log(`[fuzz] byTarget=${Object.entries(stats.byTarget).map(([k, v]) => `${k}:${v.accepted}/${v.total} accepted`).join(', ')}`);
for (const f of failures.slice(0, 10)) console.error(`FAIL iter=${f.iter} target=${f.target}: ${f.reason}`);
if (failures.length > 0) process.exit(1);
console.log('RESULT=OK');
