#!/usr/bin/env node
/**
 * 离线 VGC1 打包 CLI（feng3d 原创，MIT）。
 *
 * Usage:
 *   node tools/vgm-offline/pack-vgc1.mjs --vgm <asset.vgm> --out <asset.vgc> [--id <assetId>]
 *        [--pages-per-slice 4] [--verify] [--manifest <path>] [--stats <path>]
 *
 * 输出：
 *   - `<out>`：VGC1 压缩分片容器；
 *   - `--manifest <path>`（可选）：确定性清单（无时间戳；大小/sha256/分项/比例）；
 *   - `--stats <path>`（可选）：含编码耗时（ms，非确定性）的基准统计 JSON；
 *   - 控制台摘要与 `--verify` 的逐页 bit-exact 回环结果。
 */
import fs from 'node:fs';
import path from 'node:path';
import { encodeVgc1, verifyVgc1Structure } from './vgc-codec.mjs';

function parseArgs(argv)
{
    const args = {};

    for (let i = 2; i < argv.length; i++)
    {
        const a = argv[i];

        if (a === '--verify')
        {
            args.verify = true;
            continue;
        }
        if (!a.startsWith('--')) throw new Error(`Unexpected positional argument: ${a}`);
        const key = a.slice(2).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        const val = argv[++i];

        if (val === undefined) throw new Error(`Missing value for --${a}`);
        args[key] = val;
    }

    return args;
}

const USAGE = 'Usage: node tools/vgm-offline/pack-vgc1.mjs --vgm <asset.vgm> --out <asset.vgc> ' +
    '[--id <assetId>] [--pages-per-slice 4] [--metadata-codec auto|vmt3|vmr3] [--verify] [--manifest <path>] [--stats <path>]';

async function main()
{
    const t0 = performance.now();
    const args = parseArgs(process.argv);

    if (!args.vgm || !args.out)
    {
        console.error(USAGE);
        process.exit(2);
    }
    const vgmPath = path.resolve(args.vgm);
    const outPath = path.resolve(args.out);

    if (!fs.existsSync(vgmPath)) throw new Error(`Input .vgm not found: ${vgmPath}`);
    const pagesPerSlice = args.pagesPerSlice ? Number(args.pagesPerSlice) : 4;
    const metadataCodec = args.metadataCodec || 'auto';
    // Phase C：可选 VMR3 blockSize（'auto' 或 64..1MiB 整数；不传保持 Phase B 默认 16384 逐字节兼容）
    const vmr3BlockSize = args.vmr3BlockSize === undefined ? undefined : (args.vmr3BlockSize === 'auto' ? 'auto' : Number(args.vmr3BlockSize));

    if (vmr3BlockSize !== undefined && vmr3BlockSize !== 'auto' && (!Number.isInteger(vmr3BlockSize) || vmr3BlockSize < 64 || vmr3BlockSize > (1 << 20)))
    {
        throw new Error(`非法 --vmr3-block-size：${args.vmr3BlockSize}`);
    }
    const input = fs.readFileSync(vgmPath);
    const { buffer, stats } = encodeVgc1(input, { pagesPerSlice, metadataCodec, vmr3BlockSize, verify: !!args.verify });
    const verification = verifyVgc1Structure(buffer);

    if (!verification.ok)
    {
        for (const e of verification.errors) console.error(`ERROR: ${e}`);
        throw new Error(`VGC1 结构校验失败（${verification.errors.length} 项）`);
    }

    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, buffer);

    const assetId = args.id || path.basename(outPath, path.extname(outPath));
    const manifest = {
        format: 'f3d-vgc1-manifest/1',
        asset: assetId,
        source: { file: path.basename(vgmPath), bytes: stats.input.bytes, sha256: stats.input.sha256 },
        output: {
            file: path.basename(outPath),
            bytes: stats.output.bytes,
            sha256: stats.output.sha256,
            minorVersion: stats.output.minorVersion,
            pagesPerSlice: stats.output.pagesPerSlice,
            sliceCount: stats.output.sliceCount,
            nonRootPages: stats.output.nonRootPages,
            rootPages: stats.output.rootPages,
            numCodebooks: stats.output.numCodebooks,
            metadataCodec: stats.output.metadataCodec,
vmr3BlockSize: vmr3BlockSize ?? null,
            metadataStoredBytes: stats.output.metadataStoredBytes,
            metadataVmt3Bytes: stats.output.metadataVmt3Bytes,
        },
        breakdown: stats.breakdown,
        ratios: stats.ratios,
        verify: stats.verify,
    };

    if (args.manifest)
    {
        fs.mkdirSync(path.dirname(path.resolve(args.manifest)), { recursive: true });
        fs.writeFileSync(path.resolve(args.manifest), JSON.stringify(manifest, null, 2) + '\n');
    }
    if (args.stats)
    {
        const os = await import('node:os');
        const mem = process.memoryUsage();
        const ru = process.resourceUsage();

        fs.mkdirSync(path.dirname(path.resolve(args.stats)), { recursive: true });
        fs.writeFileSync(path.resolve(args.stats), JSON.stringify({
            ...manifest,
            timingsMs: stats.timingsMs,
            env: {
                node: process.version,
                platform: process.platform,
                arch: process.arch,
                cpu: os.cpus()[0]?.model,
                cpuCount: os.cpus().length,
                totalMemMB: Math.round(os.totalmem() / 1048576),
                rssBytes: mem.rss,
                heapUsedBytes: mem.heapUsed,
                maxRssKb: ru.maxRSS,
            },
        }, null, 2) + '\n');
    }

    const wallMs = performance.now() - t0;

    console.log(`[pack-vgc1] ${assetId}: ${(stats.input.bytes / 1048576).toFixed(2)} MiB .vgm -> ${(stats.output.bytes / 1048576).toFixed(2)} MiB .vgc (${stats.ratios.totalPct.toFixed(1)}%)`);
    console.log(`  version=${stats.version} pages=${stats.output.nonRootPages} non-root + ${stats.output.rootPages} root, slices=${stats.output.sliceCount} (${pagesPerSlice} pages/slice), codebooks=${stats.output.numCodebooks}, meta=${stats.output.metadataCodec} (${stats.output.metadataVmt3Bytes > 0 ? `${stats.output.metadataStoredBytes} B / VMT3 ${stats.output.metadataVmt3Bytes} B = ${stats.ratios.metadataVsVmt3Pct.toFixed(1)}%` : `${stats.output.metadataStoredBytes} B`})`);
    console.log(`  breakdown: header=${stats.breakdown.header} codebooks=${stats.breakdown.codebooks} metadata=${stats.breakdown.metadata} pageDir=${stats.breakdown.pageDir} sliceDir=${stats.breakdown.sliceDir} physOrder=${stats.breakdown.physOrder} rootData=${stats.breakdown.rootData} sliceHeaders=${stats.breakdown.sliceHeaders} pageRecords=${stats.breakdown.pageRecords} padding=${stats.breakdown.alignmentPadding}`);
    console.log(`  encode: parse=${stats.timingsMs.parse.toFixed(1)}ms meta=${stats.timingsMs.metadata.toFixed(1)}ms codebook=${stats.timingsMs.codebooks.toFixed(1)}ms pages=${stats.timingsMs.encodePages.toFixed(1)}ms container=${stats.timingsMs.container.toFixed(1)}ms total=${stats.timingsMs.total.toFixed(1)}ms wall=${wallMs.toFixed(1)}ms`);
    if (stats.verify) console.log(`  verify: bit-exact ${stats.verify.pagesVerified}/${stats.output.nonRootPages} non-root + ${stats.verify.rootPagesVerified} root pages`);
    console.log(`  vgc1 structure: RESULT=OK (${verification.summary.sliceCount} slices, ${verification.summary.totalPages} pages)`);
    console.log(`  output: ${outPath} sha256=${stats.output.sha256}`);
}

main().catch((err) =>
{
    console.error(err);
    process.exit(1);
});
