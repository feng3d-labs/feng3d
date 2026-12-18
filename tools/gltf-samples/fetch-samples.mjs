#!/usr/bin/env node
/**
 * 下载 Khronos glTF-Sample-Assets 标准样例到示例资源缓存目录（不入库，.gitignore 忽略）。
 *
 * 默认下载 3 个覆盖 KTX2/Basis 的标准样例：DamagedHelmet（GLB PBR）、FlightHelmet（KTX2/Basis）、
 * ChronographWatch（KTX2/Basis）；`--include-sponza` 追加 Sponza（52 MB，Cryengine Limited License）。
 *
 * 缓存目录默认 `packages/feng3d/examples/resources/gltf-samples/`，Vite dev/Pages 构建会随
 * `resources/` 作为静态资源提供（本地验收用；上线样例仍可直接走公开 raw URL）。
 *
 * 用法：
 *   node tools/gltf-samples/fetch-samples.mjs [--out <dir>] [--samples DamagedHelmet,FlightHelmet,ChronographWatch]
 *        [--include-sponza] [--concurrency 6] [--json]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const REPO = 'KhronosGroup/glTF-Sample-Assets';
const BRANCH = 'main';
const RAW = `https://raw.githubusercontent.com/${REPO}/${BRANCH}/`;
// CDN 镜像（jsDelivr 支持 CORS，对国内/受限网络比 raw.githubusercontent 更稳）；失败时回退 raw
const CDN_BASES = [
    `https://cdn.jsdelivr.net/gh/${REPO}@${BRANCH}/`,
    `https://fastly.jsdelivr.net/gh/${REPO}@${BRANCH}/`,
    RAW,
];
const SAMPLES = {
    DamagedHelmet: {
        variant: 'glTF-Binary',
        prefix: 'Models/DamagedHelmet/glTF-Binary/',
        license: 'CC-BY-4.0（模型/贴图；README 另列 CC-BY-NC-4.0 可选）',
        author: 'The Guardian / Khronos glTF-Sample-Assets（详见 Models/DamagedHelmet/README.md）',
    },
    FlightHelmet: {
        variant: 'glTF-KTX-BasisU',
        prefix: 'Models/FlightHelmet/glTF-KTX-BasisU/',
        license: 'CC0-1.0（素材）/ CC-BY-4.0（元文档）',
        author: 'Microsoft / Khronos glTF-Sample-Assets',
    },
    ChronographWatch: {
        variant: 'glTF-KTX-BasisU',
        prefix: 'Models/ChronographWatch/glTF-KTX-BasisU/',
        license: 'CC-BY-4.0（含 Khronos/DGG 商标）',
        author: 'DGG / Khronos glTF-Sample-Assets',
    },
    Sponza: {
        variant: 'glTF',
        prefix: 'Models/Sponza/glTF/',
        license: 'Cryengine Limited License Agreement（元文档 CC-BY-4.0）',
        author: 'Crytek / Frank Meinl / Khronos glTF-Sample-Assets',
    },
};

function parseArgs(argv)
{
    const args = {};

    for (let i = 2; i < argv.length; i++)
    {
        const a = argv[i];

        if (a === '--json' || a === '--include-sponza' || a === '--help' || a === '-h')
        {
            args[a.replace(/^--?/, '').replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] = true;
            continue;
        }
        if (!a.startsWith('--')) throw new Error(`Unexpected positional argument: ${a}`);
        const key = a.slice(2).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        const val = argv[++i];

        if (val === undefined) throw new Error(`Missing value for ${a}`);
        args[key] = val;
    }

    return args;
}

async function fetchText(url)
{
    const res = await fetch(url);

    if (!res.ok) throw new Error(`GET ${url} → HTTP ${res.status}`);

    return res.text();
}

async function fetchBuffer(url)
{
    const res = await fetch(url, { signal: AbortSignal.timeout(60000) });

    if (!res.ok) throw new Error(`GET ${url} → HTTP ${res.status}`);

    return Buffer.from(await res.arrayBuffer());
}

async function fetchBufferWithMirrors(relPath)
{
    const encoded = relPath.split('/').map(encodeURIComponent).join('/');
    const errors = [];

    for (const base of CDN_BASES)
    {
        for (let attempt = 0; attempt < 2; attempt++)
        {
            try
            {
                return await fetchBuffer(base + encoded);
            }
            catch (err)
            {
                errors.push(`${base}: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
    }

    throw new Error(`下载 ${relPath} 失败（所有镜像均失败）：${errors.slice(0, 3).join(' | ')}`);
}

async function runPool(items, concurrency, worker)
{
    let next = 0;
    const results = new Array(items.length);
    const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () =>
    {
        while (true)
        {
            const i = next++;

            if (i >= items.length) return;
            results[i] = await worker(items[i], i);
        }
    });

    await Promise.all(workers);

    return results;
}

async function main()
{
    const args = parseArgs(process.argv);

    if (args.help || args.h)
    {
        console.log('Usage: node tools/gltf-samples/fetch-samples.mjs [--out <dir>] [--samples DamagedHelmet,FlightHelmet,ChronographWatch] [--include-sponza] [--concurrency 6] [--json]');
        return;
    }
    const outRoot = path.resolve(args.out || path.join(repoRoot, 'packages/feng3d/examples/resources/gltf-samples'));
    const selected = (args.samples ? String(args.samples).split(',').map((s) => s.trim()).filter(Boolean) : ['DamagedHelmet', 'FlightHelmet', 'ChronographWatch']);

    if (args.includeSponza && !selected.includes('Sponza')) selected.push('Sponza');
    for (const name of selected)
    {
        if (!SAMPLES[name]) throw new Error(`未知样例 ${name}（可选：${Object.keys(SAMPLES).join(', ')}）`);
    }

    const treeText = await fetchText(`https://api.github.com/repos/${REPO}/git/trees/${BRANCH}?recursive=1`);
    const tree = JSON.parse(treeText);

    if (!tree.tree) throw new Error(`GitHub tree API 返回异常：${treeText.slice(0, 200)}`);
    const t0 = performance.now();
    const attributionLines = [
        '# glTF Sample Assets 本地缓存（不入库）',
        '',
        '由 `tools/gltf-samples/fetch-samples.mjs` 下载自 Khronos glTF-Sample-Assets：',
        `<https://github.com/${REPO}>（main 分支）。`,
        '本目录被 `.gitignore` 忽略，仅用于本地演示/截图/性能验证；上线示例可直接通过公开 raw URL 加载。',
        '',
    ];
    let totalFiles = 0;
    let totalBytes = 0;

    for (const name of selected)
    {
        const sample = SAMPLES[name];
        const files = tree.tree
            .filter((entry) => entry.type === 'blob' && entry.path.startsWith(sample.prefix))
            .map((entry) => ({ path: entry.path, size: entry.size || 0 }));

        if (files.length === 0) throw new Error(`未在 GitHub tree 中找到 ${sample.prefix}`);
        const targetDir = path.join(outRoot, name, sample.variant);

        fs.mkdirSync(targetDir, { recursive: true });
        const started = performance.now();
        let bytes = 0;

        await runPool(files, Math.max(1, Number(args.concurrency || 6)), async (entry) =>
        {
            const rel = entry.path.slice(sample.prefix.length);
            const dest = path.join(targetDir, rel);
            const data = await fetchBufferWithMirrors(entry.path);

            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.writeFileSync(dest, data);
            bytes += data.length;
        });
        totalFiles += files.length;
        totalBytes += bytes;
        attributionLines.push(`## ${name} / ${sample.variant}`, '', `- 来源：<https://github.com/${REPO}/tree/${BRANCH}/${sample.prefix}>`, `- 文件：${files.length} 个 / ${(bytes / 1048576).toFixed(2)} MiB`, `- 许可：${sample.license}`, `- 署名：${sample.author}`, '');
        if (!args.json) console.log(`[gltf-samples] ${name}/${sample.variant}: ${files.length} files, ${(bytes / 1048576).toFixed(2)} MiB, ${Math.round(performance.now() - started)} ms → ${targetDir}`);
    }

    fs.writeFileSync(path.join(outRoot, 'ATTRIBUTION.md'), `${attributionLines.join('\n')}\n`);
    const summary = {
        outDir: outRoot,
        samples: selected,
        files: totalFiles,
        bytes: totalBytes,
        elapsedMs: Math.round(performance.now() - t0),
        attribution: path.join(outRoot, 'ATTRIBUTION.md'),
    };

    if (args.json) console.log(JSON.stringify(summary, null, 2));
    else console.log(`[gltf-samples] 完成：${totalFiles} 文件 / ${(totalBytes / 1048576).toFixed(2)} MiB / ${summary.elapsedMs} ms → ${outRoot}`);
}

main().catch((err) =>
{
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
});
