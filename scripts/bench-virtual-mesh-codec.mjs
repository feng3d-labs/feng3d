#!/usr/bin/env node
/**
 * #1060 Phase A 量化基准（VGC1 编解码）：离线编码 + 运行时解码/加载 + 压缩率/吞吐/内存。
 *
 * 复测命令（仓库根目录，Node 22 + 已 npm ci）：
 *   node scripts/bench-virtual-mesh-codec.mjs \
 *     --asset citadel_128=packages/feng3d/examples/resources/virtual-mesh/citadel_128.vgm \
 *     --asset citadel_512=tools/vgm-offline/out/citadel_512.vgm \
 *     --asset citadel_1024=tools/vgm-offline/out/citadel_1024.vgm \
 *     --out docs/benchmarks/1060-codec-bench.json --iterations 3
 *
 * 说明：大资产（citadel_512/1024）不入库，按 docs/virtual-mesh-offline-pipeline.md 现场生成到
 * tools/vgm-offline/out/（已 .gitignore）；本脚本只输出相对仓库路径/文件名与 sha256，不写本机绝对路径。
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE = process.execPath;
const PACK_CLI = path.join(ROOT, 'tools', 'vgm-offline', 'pack-vgc1.mjs');
const VITEST_BIN = path.join(ROOT, 'node_modules', 'vitest', 'vitest.mjs');

function parseArgs(argv)
{
    const args = { assets: [], iterations: 3, pagesPerSlice: 4, out: 'docs/benchmarks/1060-codec-bench.json', workDir: 'tmp/codec-bench' };

    for (let i = 2; i < argv.length; i++)
    {
        const a = argv[i];
        const val = argv[i + 1];

        if (a === '--asset')
        {
            if (!val || !val.includes('=')) throw new Error('--asset 需要 name=path');
            args.assets.push(val);
            i++;
        }
        else if (a === '--iterations') { args.iterations = Number(val); i++; }
        else if (a === '--pages-per-slice') { args.pagesPerSlice = Number(val); i++; }
        else if (a === '--out') { args.out = val; i++; }
        else if (a === '--work-dir') { args.workDir = val; i++; }
        else throw new Error(`未知参数：${a}`);
    }
    if (args.assets.length === 0)
    {
        args.assets.push('citadel_128=packages/feng3d/examples/resources/virtual-mesh/citadel_128.vgm');
    }

    return args;
}

function sha256File(p)
{
    return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function relPath(p)
{
    return path.relative(ROOT, path.resolve(ROOT, p)).split(path.sep).join('/');
}

function xmlEscape(s)
{
    return String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
}

function fmt(n, digits = 2)
{
    return Number.isFinite(n) ? n.toFixed(digits) : '-';
}

/** 生成 SVG 图表（纯文本、无外部依赖；GitHub 可直接渲染）。 */
function buildSvg(result)
{
    const assets = result.assets;
    const W = 1080;
    const rowH = 26;
    const left = 150;
    const barW = 330;
    const panels = [
        { key: 'ratio', title: '压缩率（占 .vgm 原始体积 %，堆叠：页记录 / 元数据 / 索引目录 / 其他）' },
        { key: 'encode', title: '离线编码耗时（ms）' },
        { key: 'decode', title: '运行时解码耗时（ms，全页：.vgm VMZ8 vs .vgc VGC1）' },
        { key: 'throughput', title: '运行时解码吞吐（解码后载荷 MB/s，越高越好）' },
    ];
    const panelH = assets.length * rowH + 34;
    const H = 44 + panels.length * panelH + 24;
    const out = [];

    out.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="VGC1 codec benchmark">`);
    out.push('<rect width="100%" height="100%" fill="#ffffff"/>');
    out.push('<style>text{font-family:Segoe UI,Arial,sans-serif;font-size:12px;fill:#1f2328}.t{font-size:15px;font-weight:600}.s{fill:#57606a}.v{fill:#24292f;font-weight:600}</style>');
    out.push(`<text class="t" x="16" y="26">feng3d VGC1 codec benchmark (#1060 Phase A) — ${xmlEscape(result.env.cpu || '')} / Node ${xmlEscape(result.env.node)}</text>`);

    let y0 = 44;

    for (const panel of panels)
    {
        out.push(`<text class="t" x="16" y="${y0 + 4}">${xmlEscape(panel.title)}</text>`);
        const baseY = y0 + 16;
        const maxVal = { ratio: 100, encode: 1, decode: 1, throughput: 1 };

        if (panel.key === 'encode') for (const a of assets) maxVal.encode = Math.max(maxVal.encode, a.encode.timingsMs.total);
        if (panel.key === 'decode') for (const a of assets) maxVal.decode = Math.max(maxVal.decode, a.decode.vgmMsMedian, a.decode.vgcMsMedian);
        if (panel.key === 'throughput') for (const a of assets) maxVal.throughput = Math.max(maxVal.throughput, a.decode.vgmThroughputDecodedMBs, a.decode.vgcThroughputDecodedMBs);

        assets.forEach((a, idx) =>
        {
            const y = baseY + idx * rowH;
            const label = `${a.name} (${fmt(a.source.bytes / 1048576, 2)} MiB)`;

            out.push(`<text x="8" y="${y + 15}">${xmlEscape(label)}</text>`);
            if (panel.key === 'ratio')
            {
                const b = a.encode.breakdown;
                const total = a.vgc.bytes;
                const segs = [
                    { v: b.pageRecords / total, c: '#2563eb', n: '页记录' },
                    { v: b.metadata / total, c: '#16a34a', n: '元数据' },
                    { v: (b.codebooks + b.pageDir + b.sliceDir + b.physOrder + b.sliceHeaders + b.rootData + b.header) / total, c: '#f59e0b', n: '索引/码本/头' },
                    { v: b.alignmentPadding / total, c: '#9ca3af', n: '对齐填充' },
                ];
                let x = left;

                for (const seg of segs)
                {
                    const w = Math.max(0, seg.v * barW);

                    out.push(`<rect x="${x.toFixed(1)}" y="${y + 4}" width="${w.toFixed(1)}" height="16" fill="${seg.c}"/>`);
                    x += w;
                }
                out.push(`<text class="v" x="${(left + barW + 8).toFixed(1)}" y="${y + 16}">${fmt(a.encode.ratios.totalPct, 2)}% (${fmt(a.source.bytes / a.vgc.bytes, 2)}×)</text>`);
            }
            else if (panel.key === 'encode')
            {
                const w = (a.encode.timingsMs.total / maxVal.encode) * barW;

                out.push(`<rect x="${left}" y="${y + 4}" width="${w.toFixed(1)}" height="16" fill="#7c3aed"/>`);
                out.push(`<text class="v" x="${(left + w + 8).toFixed(1)}" y="${y + 16}">${fmt(a.encode.timingsMs.total, 1)} ms（页编码 ${fmt(a.encode.timingsMs.encodePages, 1)} + 码本 ${fmt(a.encode.timingsMs.codebooks, 1)} + 容器 ${fmt(a.encode.timingsMs.container, 1)}）</text>`);
            }
            else if (panel.key === 'decode')
            {
                const wVgm = (a.decode.vgmMsMedian / maxVal.decode) * barW;
                const wVgc = (a.decode.vgcMsMedian / maxVal.decode) * barW;

                out.push(`<rect x="${left}" y="${y + 1}" width="${wVgm.toFixed(1)}" height="10" fill="#ef4444"/>`);
                out.push(`<rect x="${left}" y="${y + 13}" width="${wVgc.toFixed(1)}" height="10" fill="#0ea5e9"/>`);
                out.push(`<text class="v" x="${(left + Math.max(wVgm, wVgc) + 8).toFixed(1)}" y="${y + 16}">.vgm ${fmt(a.decode.vgmMsMedian, 1)} ms / .vgc ${fmt(a.decode.vgcMsMedian, 1)} ms</text>`);
            }
            else
            {
                const wVgm = (a.decode.vgmThroughputDecodedMBs / maxVal.throughput) * barW;
                const wVgc = (a.decode.vgcThroughputDecodedMBs / maxVal.throughput) * barW;

                out.push(`<rect x="${left}" y="${y + 1}" width="${wVgm.toFixed(1)}" height="10" fill="#ef4444"/>`);
                out.push(`<rect x="${left}" y="${y + 13}" width="${wVgc.toFixed(1)}" height="10" fill="#22c55e"/>`);
                out.push(`<text class="v" x="${(left + Math.max(wVgm, wVgc) + 8).toFixed(1)}" y="${y + 16}">.vgm ${fmt(a.decode.vgmThroughputDecodedMBs, 1)} / .vgc ${fmt(a.decode.vgcThroughputDecodedMBs, 1)} MB/s</text>`);
            }
        });

        // legend
        const ly = baseY + assets.length * rowH + 12;
        const legend = panel.key === 'ratio'
            ? [['页记录', '#2563eb'], ['元数据', '#16a34a'], ['索引/码本/头', '#f59e0b'], ['对齐填充', '#9ca3af']]
            : [['.vgm (VMZ8)', '#ef4444'], ['.vgc (VGC1)', panel.key === 'throughput' ? '#22c55e' : panel.key === 'encode' ? '#7c3aed' : '#0ea5e9']];

        legend.forEach(([name, color], k) =>
        {
            const lx = left + k * 150;

            out.push(`<rect x="${lx}" y="${ly - 8}" width="12" height="10" fill="${color}"/>`);
            out.push(`<text class="s" x="${lx + 16}" y="${ly + 1}">${xmlEscape(name)}</text>`);
        });
        y0 += panelH;
    }
    out.push('</svg>');

    return out.join('\n') + '\n';
}

function main()
{
    const args = parseArgs(process.argv);
    const outPath = path.resolve(ROOT, args.out);
    const outDir = path.dirname(outPath);
    const workDir = path.resolve(ROOT, args.workDir);

    fs.mkdirSync(outDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    if (!fs.existsSync(VITEST_BIN)) throw new Error('未找到 vitest（请先在仓库根目录 npm ci）');

    const benchAssets = [];
    const encodeByAsset = new Map();

    for (const spec of args.assets)
    {
        const eq = spec.indexOf('=');
        const name = spec.slice(0, eq);
        const vgmRel = relPath(spec.slice(eq + 1));
        const vgmAbs = path.resolve(ROOT, vgmRel);
        const vgcAbs = path.join(workDir, `${name}.vgc`);
        const manifestAbs = path.join(workDir, `${name}.manifest.json`);
        const statsAbs = path.join(workDir, `${name}.stats.json`);

        if (!fs.existsSync(vgmAbs)) throw new Error(`找不到资产：${vgmRel}（大资产先按 offline-pipeline 文档生成到 tools/vgm-offline/out/）`);

        console.log(`[bench] encoding ${name} -> ${relPath(vgcAbs)} ...`);
        execFileSync(NODE, [
            PACK_CLI,
            '--vgm', vgmRel,
            '--id', name,
            '--out', vgcAbs,
            '--pages-per-slice', String(args.pagesPerSlice),
            '--manifest', manifestAbs,
            '--stats', statsAbs,
        ], { cwd: ROOT, stdio: 'inherit' });

        const stats = JSON.parse(fs.readFileSync(statsAbs, 'utf8'));
        const manifest = JSON.parse(fs.readFileSync(manifestAbs, 'utf8'));

        encodeByAsset.set(name, { stats, manifest });
        benchAssets.push({ name, vgmRel, vgcRel: relPath(vgcAbs) });
    }

    const decodeAssets = [];

    // 每个资产单独起一个 vitest 进程：隔离 RSS 观测（避免上一资产载荷/几何缓冲污染内存增量）
    for (const benchAsset of benchAssets)
    {
        const inputJson = path.join(workDir, `decode-bench-input-${benchAsset.name}.json`);
        const decodeOutJson = path.join(workDir, `decode-bench-output-${benchAsset.name}.json`);

        fs.writeFileSync(inputJson, JSON.stringify({
            iterations: args.iterations,
            assets: [{ name: benchAsset.name, vgmPath: benchAsset.vgmRel, vgcPath: benchAsset.vgcRel }],
        }, null, 2));

        console.log(`[bench] running runtime decode benchmark via vitest for ${benchAsset.name} (${args.iterations} iterations)...`);
        execFileSync(NODE, [VITEST_BIN, 'run', 'packages/virtual-mesh/test/vgc-codec-bench.spec.ts', '--reporter=dot'], {
            cwd: ROOT,
            stdio: 'inherit',
            env: {
                ...process.env,
                NODE_OPTIONS: `${process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : ''}--expose-gc`,
                VM_CODEC_BENCH_INPUT: relPath(inputJson),
                VM_CODEC_BENCH_OUT: relPath(decodeOutJson),
            },
        });
        const one = JSON.parse(fs.readFileSync(decodeOutJson, 'utf8'));

        decodeAssets.push(one.assets[0]);
    }

    const cpus = os.cpus();
    const assets = decodeAssets.map((dec) =>
    {
        const enc = encodeByAsset.get(dec.name);
        const vgcAbs = path.resolve(ROOT, benchAssets.find((a) => a.name === dec.name).vgcRel);

        return {
            name: dec.name,
            source: {
                file: path.basename(benchAssets.find((a) => a.name === dec.name).vgmRel),
                bytes: enc.stats.source.bytes,
                sha256: enc.stats.source.sha256,
            },
            vgc: {
                file: `${dec.name}.vgc`,
                bytes: enc.stats.output.bytes,
                sha256: sha256File(vgcAbs),
                pagesPerSlice: enc.stats.output.pagesPerSlice,
                sliceCount: enc.stats.output.sliceCount,
                rootPages: enc.stats.output.rootPages,
                nonRootPages: enc.stats.output.nonRootPages,
                numCodebooks: enc.stats.output.numCodebooks,
                metadataCodec: enc.stats.output.metadataCodec,
                bytesPerSourceTriangle: enc.stats.ratios.bytesPerSourceTriangle,
            },
            encode: {
                breakdown: enc.stats.breakdown,
                ratios: enc.stats.ratios,
                timingsMs: enc.stats.timingsMs,
                encoderMemory: enc.stats.env ? {
                    node: enc.stats.env.node,
                    platform: enc.stats.env.platform,
                    arch: enc.stats.env.arch,
                    cpu: enc.stats.env.cpu,
                    cpuCount: enc.stats.env.cpuCount,
                    totalMemMB: enc.stats.env.totalMemMB,
                    rssBytes: enc.stats.env.rssBytes,
                    heapUsedBytes: enc.stats.env.heapUsedBytes,
                    maxRssKb: enc.stats.env.maxRssKb,
                } : null,
                command: `node tools/vgm-offline/pack-vgc1.mjs --vgm ${benchAssets.find((a) => a.name === dec.name).vgmRel} --id ${dec.name} --out <out>/${dec.name}.vgc --pages-per-slice ${args.pagesPerSlice}`,
            },
            pages: dec.bytes,
            parse: dec.parse,
            decode: dec.decode,
            sliceRange: dec.sliceRange,
            runtimeLoad: dec.runtimeLoad,
            memory: dec.memory,
            iterations: dec.iterations,
        };
    });

    const result = {
        format: 'f3d-vgc1-bench/1',
        issue: '#1060 Phase A',
        measuredAt: new Date().toISOString(),
        env: {
            node: process.version,
            platform: process.platform,
            arch: process.arch,
            os: `${os.type()} ${os.release()}`,
            cpu: cpus[0]?.model ?? 'unknown',
            cpuCount: cpus.length,
            totalMemMB: Math.round(os.totalmem() / 1048576),
            note: 'Node/CPU 口径（无浏览器/GPU）；解码耗时含 index/页/slice CRC32 校验，.vgm 基线为其现有 decodeAllVmz8Pages 路径',
        },
        method: {
            encoder: 'node tools/vgm-offline/pack-vgc1.mjs（无 --verify，计时为编码器 phases 加总）',
            decoder: 'run with vitest + --expose-gc: parseVgc + decodeAllVgcPages / parseVgm + decodeAllVmz8Pages（各 warmup 1 次，每次计时迭代前主动 GC，采样 iterations 次取中位数）',
            throughputDefinition: '解码后 GPU 页载荷总字节 / 解码耗时（10^6 B/s）；bit-exact 逐页比对 .vgm 的 VMZ8 解码结果',
            memoryDefinition: 'Encoder：子进程 resourceUsage.maxRSS（KB）；Decoder/Runtime：每个资产独立 vitest 进程中 process.resourceUsage().maxRSS 峰值（含 vitest 自身/输入缓冲/几何与基线），并给出确定性字节数（payload/geometry/baseline）',
            sliceRange: '抽 12 个均匀分布 slice，用独立字节段调用 decodeVgcSliceRange（模拟 #1059 HTTP Range 分片）',
        },
        assets,
    };

    fs.writeFileSync(outPath, JSON.stringify(result, null, 2) + '\n');

    // CSV 汇总
    const csvHeader = ['asset', 'sourceBytes', 'vgcBytes', 'ratioPct', 'compressionRatio', 'metadataBytes', 'pageRecordsBytes', 'slices', 'encodeTotalMs', 'encodeCodebookMs', 'encodePagesMs', 'encodeContainerMs', 'vgmParseMs', 'vgcParseMs', 'vgmDecodeMs', 'vgcDecodeMs', 'decodeTimeRatioVgcOverVgm', 'vgmDecodeMBps', 'vgcDecodeMBps', 'vgcCompressedMBps', 'sliceMedianMs', 'runtimeLoadWallMs', 'runtimeUnpackMs', 'runtimeBaselineMs', 'encoderMaxRssKb', 'payloadBytes', 'geometryBytes', 'decoderProcessMaxRssKb', 'bitExactPayloads'];
    const csvRows = assets.map((a) => [
        a.name, a.source.bytes, a.vgc.bytes, fmt(a.encode.ratios.totalPct, 2), fmt(a.source.bytes / a.vgc.bytes, 3),
        a.encode.breakdown.metadata, a.encode.breakdown.pageRecords, a.vgc.sliceCount,
        fmt(a.encode.timingsMs.total, 2), fmt(a.encode.timingsMs.codebooks, 2), fmt(a.encode.timingsMs.encodePages, 2), fmt(a.encode.timingsMs.container, 2),
        fmt(a.parse.vgmMsMedian, 2), fmt(a.parse.vgcMsMedian, 2),
        fmt(a.decode.vgmMsMedian, 2), fmt(a.decode.vgcMsMedian, 2), a.decode.decodeTimeRatioVgcOverVgm,
        fmt(a.decode.vgmThroughputDecodedMBs, 2), fmt(a.decode.vgcThroughputDecodedMBs, 2), fmt(a.decode.vgcThroughputCompressedMBs, 2),
        fmt(a.sliceRange.medianMs, 3), fmt(a.runtimeLoad.wallMs, 2), fmt(a.runtimeLoad.unpackMs, 2), fmt(a.runtimeLoad.baselineMs, 2),
        a.encode.encoderMemory?.maxRssKb ?? '', a.memory.payloadBytes, a.memory.geometryBytes, a.memory.processMaxRssKb, a.decode.bitExactPayloads,
    ]);
    const csvPath = outPath.replace(/\.json$/, '.csv');

    fs.writeFileSync(csvPath, [csvHeader.join(','), ...csvRows.map((r) => r.join(','))].join('\n') + '\n');

    // SVG 图表
    const svgPath = outPath.replace(/\.json$/, '.svg');

    fs.writeFileSync(svgPath, buildSvg(result));

    console.log('\n[bench] summary:');
    for (const a of assets)
    {
        console.log(`  ${a.name}: ${fmt(a.source.bytes / 1048576, 2)} MiB -> ${fmt(a.vgc.bytes / 1048576, 2)} MiB (${fmt(a.encode.ratios.totalPct, 1)}%, ${fmt(a.source.bytes / a.vgc.bytes, 2)}x); encode ${fmt(a.encode.timingsMs.total, 1)} ms; decode .vgm ${fmt(a.decode.vgmMsMedian, 1)} ms / .vgc ${fmt(a.decode.vgcMsMedian, 1)} ms (${fmt(a.decode.vgcThroughputDecodedMBs, 1)} MB/s decoded, bit-exact=${a.decode.bitExactPayloads})`);
    }
    console.log(`  JSON: ${relPath(outPath)}`);
    console.log(`  CSV : ${relPath(csvPath)}`);
    console.log(`  SVG : ${relPath(svgPath)}`);
}

main();
