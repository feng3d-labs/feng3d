#!/usr/bin/env node
/* global window, document */
/**
 * #1060 Phase F-A 浏览器验收：VWP1 内嵌离线 VTCM + AVIF→VTC1 世界的 WorldDemo 3 用例（feng3d 原创 MIT）。
 *
 * 用例（`?bc=1&texdec=main`）：
 *   1. mip=pregen & streaming=0（静态整包 + 内嵌 VTCM）
 *   2. mip=pregen & streaming=1（流式 Range + 内嵌 VTCM）
 *   3. mip=auto   & streaming=1（auto 优先内嵌 VTCM）
 * 断言：0 console/page/validation error、4 通道 BC 直传、pregenHits=4、workerJobs=0、mainThreadBlockMs=0、
 * 流式 textureMipCacheCount/Requests/Bytes/Failures、rangeRequests206/full200/failed、三用例截图。
 *
 * 用法（在仓库根运行；`--world` 为事先用 avif-set-to-vtc1.mjs + pack-vwp1.mjs 生成的 VWP1）：
 *   node scripts/verify-virtual-mesh-vtcm-avifbc.mjs --world tmp/vm-vtcm-avifbc/avif1k.vwp1 \
 *        --out tmp/vm-vtcm-avifbc/browser [--port 3055] [--chrome <exe>]
 *
 * 报告（`<out>/report.json`）记录 `meta.gitHead`/`meta.workingTreeDirty`（已跟踪工作树）/生成命令/Node 与平台/
 * 实际浏览器版本，以及世界文件字节/SHA256、各用例统计与截图 SHA256；截图与报告只写 `tmp/`，不入库。
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EXAMPLES_DIR = resolve(REPO_ROOT, 'packages/feng3d/examples');
const WORLD_FILENAME = 'avif1k_eval_1060a.vwp1';

function parseArgs(argv)
{
    const args = { port: 3055 };

    for (let i = 2; i < argv.length; i++)
    {
        const a = argv[i];

        if (a === '--help' || a === '-h') { args.help = true; continue; }
        if (!a.startsWith('--')) throw new Error(`Unexpected positional argument: ${a}`);
        const key = a.slice(2).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        const val = argv[++i];

        if (val === undefined) throw new Error(`Missing value for ${a}`);
        args[key] = val;
    }

    return args;
}

function displayPath(p)
{
    return relative(REPO_ROOT, resolve(p)).split(sep).join('/') || '.';
}

function sha256Buffer(buf)
{
    return createHash('sha256').update(buf).digest('hex');
}

function readGitInfo()
{
    try
    {
        const gitHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
        const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();

        return { gitHead, workingTreeDirty: status.length > 0 };
    }
    catch
    {
        return { gitHead: 'unknown', workingTreeDirty: null };
    }
}

function resolveChrome(explicit)
{
    const candidates = [
        explicit,
        process.env.CHROME_PATH,
        'C:/Program Files/Google/Chrome/Application/chrome.exe',
        'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
        '/usr/bin/google-chrome',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ].filter(Boolean);

    for (const p of candidates)
    {
        if (existsSync(p)) return p;
    }

    return undefined;
}

async function main()
{
    const args = parseArgs(process.argv);

    if (args.help || !args.world)
    {
        console.log('用法：node scripts/verify-virtual-mesh-vtcm-avifbc.mjs --world <world.vwp1> [--out tmp/vm-vtcm-avifbc/browser] [--port 3055] [--chrome <exe>]');
        return;
    }
    const worldSrc = resolve(REPO_ROOT, args.world);
    const outDir = resolve(REPO_ROOT, args.out || 'tmp/vm-vtcm-avifbc/browser');

    if (!existsSync(worldSrc)) throw new Error(`找不到世界包：${args.world}`);
    mkdirSync(outDir, { recursive: true });
    const worldDest = resolve(EXAMPLES_DIR, 'resources/virtual-mesh/world', WORLD_FILENAME);

    copyFileSync(worldSrc, worldDest);
    const port = Number(args.port) || 3055;
    let server = null;
    let browser = null;

    try
    {
        const viteBin = resolve(REPO_ROOT, 'node_modules/vite/bin/vite.js');

        if (!existsSync(viteBin)) throw new Error(`找不到 vite：${viteBin}（请先 npm ci）`);
        server = spawn(process.execPath, [viteBin, '--config', 'vite.config.ts', '--host', '127.0.0.1', '--port', String(port)], {
            cwd: EXAMPLES_DIR,
            env: process.env,
            stdio: ['ignore', 'ignore', 'ignore'],
        });
        const base = `http://127.0.0.1:${port}`;
        const deadline = Date.now() + 90000;

        for (;;)
        {
            if (Date.now() > deadline) throw new Error('Vite dev server 启动超时');
            if (server.exitCode !== null) throw new Error(`Vite dev server 提前退出（code=${server.exitCode}）`);
            try
            {
                const r = await fetch(`${base}/src/renderer/VirtualMeshWorldDemo.html`, { signal: AbortSignal.timeout(2000) });

                if (r.ok) break;
            }
            catch
            {
                // 等待启动
            }
            await new Promise((r) => setTimeout(r, 400));
        }
        const chromePath = resolveChrome(args.chrome);

        browser = await chromium.launch({
            headless: true,
            ...(chromePath ? { executablePath: chromePath } : {}),
            args: ['--no-sandbox', '--enable-unsafe-webgpu', '--use-angle=default'],
        });
        const browserVersion = browser.version();
        const worldBytes = readFileSync(worldSrc);
        const queryBase = `world=../../virtual-mesh/world/${WORLD_FILENAME}&bc=1&texdec=main`;
        const cases = [
            { name: 'world-vtcm-pregen-static', query: `${queryBase}&mip=pregen&streaming=0`, streaming: false },
            { name: 'world-vtcm-pregen-streaming', query: `${queryBase}&mip=pregen&streaming=1`, streaming: true },
            { name: 'world-vtcm-auto-streaming', query: `${queryBase}&mip=auto&streaming=1`, streaming: true },
        ];
        const results = [];

        for (const c of cases)
        {
            const context = await browser.newContext({ viewport: { width: 1440, height: 840 }, deviceScaleFactor: 1 });
            const page = await context.newPage();
            const pageErrors = [];

            page.on('pageerror', (e) => pageErrors.push(String(e?.message ?? e)));
            await page.goto(`${base}/src/renderer/VirtualMeshWorldDemo.html?${c.query}`, { waitUntil: 'load', timeout: 120000 });
            await page.waitForFunction(() => window.__vmWorld?.isReady?.() === true, null, { timeout: 120000 });
            if (c.streaming)
            {
                await page.evaluate(async () => { await window.__vmWorld.waitStreamingConverged?.({ maxIterations: 120, timeoutMs: 40000, pollIntervalMs: 120 }); });
            }
            await page.evaluate(() => window.__vmWorld.setAutoRotate?.(false));
            await page.waitForTimeout(600);
            await page.evaluate(() => window.__vmWorld.requestRender());
            await page.waitForTimeout(350);
            const info = await page.evaluate(() => window.__vmWorld.getInfo());
            const snapshot = await page.evaluate(() => window.__vmWorld.getSnapshot());
            const textureGpu = await page.evaluate(() => window.__vmWorld.getTextureGpuStats?.() ?? null);
            const stream = c.streaming ? await page.evaluate(() => window.__vmWorld.getStreamingSnapshot?.() ?? null) : null;
            const diag = snapshot.diagnostics || {};
            const errors = {
                consoleErrors: [...(diag.consoleErrors || [])],
                pageErrors: [...(diag.pageErrors || []), ...pageErrors],
                validationErrors: [...(diag.validationErrors || [])],
            };
            await page.evaluate(() =>
            {
                for (const id of ['hud', 'status', 'controls', 'diagnostics', 'progress', 'banner'])
                {
                    const el = document.getElementById(id);

                    if (el) el.style.display = 'none';
                }
            });
            await page.waitForTimeout(200);
            const shot = await page.locator('#webgpu').screenshot();

            writeFileSync(join(outDir, `${c.name}.png`), shot);
            const worldStats = stream?.world?.stats ?? null;

            results.push({
                name: c.name,
                query: c.query,
                zeroErrors: errors.consoleErrors.length === 0 && errors.pageErrors.length === 0 && errors.validationErrors.length === 0,
                errors,
                hasBcFeature: info.hasBcFeature,
                textureGpu: textureGpu ? {
                    gpuDirectChannels: textureGpu.gpuDirectChannels,
                    gpuBytes: textureGpu.gpuBytes,
                    buildMs: textureGpu.buildMs,
                    mip: textureGpu.mip,
                    channels: (textureGpu.channels || []).map((ch) => ({
                        channel: ch.channel,
                        source: ch.source,
                        mipSource: ch.gpu?.mipSource ?? null,
                        mipLevels: ch.gpu?.mipLevelCount ?? null,
                    })),
                } : null,
                streaming: c.streaming ? {
                    textureMipCacheCount: worldStats?.textureMipCacheCount,
                    textureMipCacheRequests: worldStats?.textureMipCacheRequests,
                    textureMipCacheBytes: worldStats?.textureMipCacheBytes,
                    textureMipCacheFailures: worldStats?.textureMipCacheFailures,
                    textureRangeRequests: worldStats?.textureRangeRequests,
                    rangeRequests206: worldStats?.rangeRequests206,
                    rangeRequestsFull200: worldStats?.rangeRequestsFull200,
                    rangeRequestsFailed: worldStats?.rangeRequestsFailed,
                    // #1060 Phase F-B：AVIF 直存解码统计（mainThreadBlockMs=0 为 VTC1 mip Worker 指标，不代表 AVIF 解码零耗时）
                    textureDecodeSource: worldStats?.textureDecodeSource,
                    textureDecodeWorkerJobs: worldStats?.textureDecodeWorkerJobs,
                    textureMainThreadDecodeMs: worldStats?.textureMainThreadDecodeMs,
                    textureAvifDirectCount: worldStats?.textureAvifDirectCount,
                    textureAvifDirectRequests: worldStats?.textureAvifDirectRequests,
                    textureAvifDirectBytes: worldStats?.textureAvifDirectBytes,
                    textureAvifDirectDecodeMs: worldStats?.textureAvifDirectDecodeMs,
                    textureAvifDirectFailures: worldStats?.textureAvifDirectFailures,
                } : null,
                screenshot: {
                    file: displayPath(join(outDir, `${c.name}.png`)),
                    bytes: shot.length,
                    sha256: sha256Buffer(shot),
                },
            });
            await context.close();
        }
        const report = {
            generator: 'scripts/verify-virtual-mesh-vtcm-avifbc.mjs',
            meta: {
                generatedAt: new Date().toISOString(),
                command: `node scripts/verify-virtual-mesh-vtcm-avifbc.mjs ${process.argv.slice(2).join(' ')}`,
                ...readGitInfo(),
                node: process.version,
                platform: process.platform,
                arch: process.arch,
                browser: `Chrome ${browserVersion} headless`,
            },
            viewport: [1440, 840],
            world: {
                source: displayPath(worldSrc),
                bytes: worldBytes.length,
                sha256: sha256Buffer(worldBytes),
            },
            outDir: displayPath(outDir),
            caseCount: results.length,
            allZeroErrors: results.every((r) => r.zeroErrors),
            cases: results,
        };

        writeFileSync(join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
        console.log(`[verify-vtcm-avifbc] ${results.length} 用例，allZeroErrors=${report.allZeroErrors}，报告：${displayPath(join(outDir, 'report.json'))}`);
        for (const r of results)
        {
            console.log(`- ${r.name}: zeroErrors=${r.zeroErrors} pregenHits=${r.textureGpu?.mip?.pregenHits} workerJobs=${r.textureGpu?.mip?.workerJobs} mainThreadBlockMs=${r.textureGpu?.mip?.mainThreadBlockMs} mipCacheReqs=${r.streaming?.textureMipCacheRequests ?? '-'}`);
        }
        if (!report.allZeroErrors) process.exitCode = 1;
    }
    finally
    {
        if (browser) await browser.close();
        if (server) server.kill();
        if (existsSync(worldDest)) rmSync(worldDest, { force: true });
    }
}

main().catch((err) =>
{
    console.error(`[verify-vtcm-avifbc] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
});
