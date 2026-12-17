#!/usr/bin/env node
/* global window, document, requestAnimationFrame */
/**
 * 虚拟几何多资产 PBR 世界包示例（M2 #1060 Phase B）可重复验收脚本：
 * Node 22 + Playwright headless Chrome（无可见窗口/无弹窗），自动启动 examples Vite dev server。
 *
 * Usage:
 *   node scripts/verify-virtual-mesh-world-demo.mjs [--out tmp/vm-world-evidence] [--port 3021] [--url http://127.0.0.1:3000]
 *
 * 检查：VWP1 世界包加载（3 资产 / 4 VTC1 贴图 / 1 材质 / 3 实例 / 3 runtime）、PBR 渲染帧输出、
 * 截图非背景像素占比（默认与 near 视角差异）、世界包缺失时单资产静态回退、?no-webgpu=1 回退提示、
 * console/page/validation error 0；输出 report.json 与 PNG 截图（不入库，默认 tmp/）。
 */
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const { PNG } = require('pngjs');

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const examplesDir = resolve(repoRoot, 'packages/feng3d/examples');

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

const args = parseArgs(process.argv);
const outDir = resolve(args.out || join(repoRoot, 'tmp/vm-world-evidence'));
const port = Number(args.port || 3021);
let server = null;
let baseUrl = args.url || '';

const report = {
    format: 'f3d-vm-world-demo-verify/1',
    date: new Date().toISOString(),
    baseUrl: '',
    chromePath: null,
    checks: [],
    scenarios: {},
};

function log(msg)
{
    console.log(`[vm-world] ${msg}`);
}

function check(id, pass, detail)
{
    report.checks.push({ id, pass: Boolean(pass), detail: String(detail ?? '') });
    log(`${pass ? 'PASS' : 'FAIL'} ${id}${detail ? ` — ${detail}` : ''}`);
}

function chromeExecutable()
{
    const candidates = [
        process.env.CHROME_PATH,
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        '/usr/bin/google-chrome',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
    ].filter(Boolean);

    return candidates.find((p) => existsSync(p)) || null;
}

function pixelStats(png, bg = [8, 10, 13], tolerance = 12)
{
    const { width, height, data } = png;
    let nonBg = 0;
    const histogram = new Map();

    for (let i = 0; i < data.length; i += 4)
    {
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        const isBg = Math.abs(r - bg[0]) <= tolerance && Math.abs(g - bg[1]) <= tolerance && Math.abs(b - bg[2]) <= tolerance;

        if (!isBg)
        {
            nonBg++;
            const key = `${r >> 4},${g >> 4},${b >> 4}`;

            histogram.set(key, (histogram.get(key) || 0) + 1);
        }
    }

    return {
        width,
        height,
        pixels: width * height,
        nonBgPixels: nonBg,
        nonBgRatio: Number((nonBg / (width * height)).toFixed(4)),
        distinctColorBuckets: histogram.size,
    };
}

async function startViteDevServer()
{
    const viteBin = resolve(repoRoot, 'node_modules/vite/bin/vite.js');

    if (!existsSync(viteBin)) throw new Error(`找不到 vite：${viteBin}（请先 npm ci）`);
    const child = spawn(process.execPath, [viteBin, '--config', 'vite.config.ts', '--host', '127.0.0.1', '--port', String(port)], {
        cwd: examplesDir,
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';

    child.stdout.on('data', (c) => { output += c.toString(); });
    child.stderr.on('data', (c) => { output += c.toString(); });
    const url = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 90000;

    while (Date.now() < deadline)
    {
        if (child.exitCode !== null) throw new Error(`Vite dev server 提前退出（code=${child.exitCode}）：\n${output.slice(-2000)}`);
        try
        {
            const res = await fetch(`${url}/src/renderer/VirtualMeshWorldDemo.html`, { signal: AbortSignal.timeout(2000) });

            if (res.ok)
            {
                log(`Vite dev server 就绪：${url}`);

                return { child, url };
            }
        }
        catch
        {
            // 等待启动
        }
        await new Promise((r) => setTimeout(r, 400));
    }
    child.kill();
    throw new Error(`Vite dev server 启动超时：\n${output.slice(-2000)}`);
}

async function openPage(browser, query, name, viewport = { width: 1440, height: 840 })
{
    const context = await browser.newContext({ viewport, deviceScaleFactor: 1 });
    const page = await context.newPage();
    const errors = { console: [], page: [], requestFailed: [] };

    page.on('console', (m) =>
    {
        if (m.type() === 'error') errors.console.push(m.text());
    });
    page.on('pageerror', (e) => errors.page.push(String(e?.stack || e)));
    page.on('requestfailed', (r) => errors.requestFailed.push(`${r.url()} ${r.failure()?.errorText || ''}`));
    const url = `${baseUrl}/src/renderer/VirtualMeshWorldDemo.html${query ? `?${query}` : ''}`;

    log(`[${name}] goto ${url}`);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForFunction(() => Boolean(window.__vmWorld), null, { timeout: 30000 });

    return { page, context, errors };
}

async function waitReady(page, timeout = 45000)
{
    await page.waitForFunction(() => window.__vmWorld.isReady(), null, { timeout });
}

async function waitFrames(page, count = 8)
{
    await page.evaluate((n) => new Promise((resolve) =>
    {
        let left = n;
        const tick = () =>
        {
            if (--left <= 0) resolve(); else requestAnimationFrame(tick);
        };

        requestAnimationFrame(tick);
    }), count);
}

async function main()
{
    mkdirSync(outDir, { recursive: true });
    if (!baseUrl)
    {
        server = await startViteDevServer();
        baseUrl = server.url;
    }
    report.baseUrl = baseUrl;
    const chromePath = chromeExecutable();

    report.chromePath = chromePath;
    const browser = await chromium.launch({
        headless: true,
        executablePath: chromePath || undefined,
        args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan,WebGPU', '--ignore-gpu-blocklist', '--disable-gpu-sandbox', '--no-sandbox'],
    });

    try
    {
        // 场景 1：默认世界包（多资产 PBR）
        {
            const { page, context, errors } = await openPage(browser, '', 'world-default');

            await waitReady(page);
            await waitFrames(page, 12);
            const snap = await page.evaluate(() => window.__vmWorld.getSnapshot());

            report.scenarios.worldDefault = snap;
            check('world.ready', snap.ready === true, 'isReady');
            check('world.notFallback', snap.fallback === null && snap.world !== null, 'VWP1 世界包加载');
            check('world.assets3', snap.world?.assets?.length === 3, `assets=${snap.world?.assets?.length}`);
            check('world.textures4', snap.world?.textures?.length === 4, `textures=${snap.world?.textures?.length}`);
            check('world.instances3', snap.world?.instances?.length === 3, `instances=${snap.world?.instances?.length}`);
            check('world.runtimes3', snap.runtimes === 3, `runtimes=${snap.runtimes}`);
            check('world.renderedFrames', snap.renderedFrames > 0, `rendered=${snap.renderedFrames} skipped=${snap.skippedStaticFrames}`);
            const diag = snap.diagnostics || {};

            check('world.consoleErrors0', (diag.consoleErrors?.length ?? 0) === 0 && (diag.pageErrors?.length ?? 0) === 0, `console=${JSON.stringify(diag.consoleErrors)} page=${JSON.stringify(diag.pageErrors)}`);
            check('world.validationErrors0', (diag.validationErrors?.length ?? 0) === 0, `validation=${(diag.validationErrors ?? []).slice(0, 2).join(' | ')}`);
            check('world.noRequestFailed', errors.requestFailed.length === 0, errors.requestFailed.slice(0, 2).join(' | '));
            const pngDefault = await page.screenshot();

            writeFileSync(join(outDir, 'VirtualMeshWorldDemo-default.png'), pngDefault);
            const statsDefault = pixelStats(PNG.sync.read(pngDefault));

            report.scenarios.worldDefault.screenshot = { file: 'VirtualMeshWorldDemo-default.png', ...statsDefault };
            check('world.nonBackground', statsDefault.nonBgRatio > 0.02, `nonBg=${(statsDefault.nonBgRatio * 100).toFixed(2)}% buckets=${statsDefault.distinctColorBuckets}`);

            // 视角切换（near）
            await page.evaluate(() => window.__vmWorld.setView('close'));
            await waitFrames(page, 8);
            const pngClose = await page.screenshot();

            writeFileSync(join(outDir, 'VirtualMeshWorldDemo-close.png'), pngClose);
            const statsClose = pixelStats(PNG.sync.read(pngClose));

            report.scenarios.worldClose = { screenshot: { file: 'VirtualMeshWorldDemo-close.png', ...statsClose }, snapshot: await page.evaluate(() => window.__vmWorld.getSnapshot()) };
            check('close.nonBackground', statsClose.nonBgRatio > 0.02, `nonBg=${(statsClose.nonBgRatio * 100).toFixed(2)}% buckets=${statsClose.distinctColorBuckets}`);
            check('close.viewChanged', statsClose.nonBgPixels !== statsDefault.nonBgPixels || statsClose.distinctColorBuckets !== statsDefault.distinctColorBuckets, `default=${statsDefault.nonBgPixels} close=${statsClose.nonBgPixels}`);
            await context.close();
        }

        // 场景 2：世界包不可用 → 单资产静态回退
        {
            const { page, context, errors } = await openPage(browser, 'world=__missing_world__.vwp1', 'fallback');

            await waitReady(page);
            await waitFrames(page, 8);
            const snap = await page.evaluate(() => window.__vmWorld.getSnapshot());

            report.scenarios.fallback = { snapshot: snap, errors };
            check('fallback.isFallback', snap.fallback !== null, `reason=${String(snap.fallback?.reason || '').slice(0, 80)}`);
            check('fallback.ready', snap.ready === true, 'fallback 渲染就绪');
            const diag = snap.diagnostics || {};

            check('fallback.consoleErrors0', (diag.consoleErrors?.length ?? 0) === 0 && (diag.pageErrors?.length ?? 0) === 0, `console=${JSON.stringify(diag.consoleErrors)} page=${JSON.stringify(diag.pageErrors)}`);
            const png = await page.screenshot();

            writeFileSync(join(outDir, 'VirtualMeshWorldDemo-fallback.png'), png);
            const stats = pixelStats(PNG.sync.read(png));

            report.scenarios.fallback.screenshot = { file: 'VirtualMeshWorldDemo-fallback.png', ...stats };
            check('fallback.nonBackground', stats.nonBgRatio > 0.01, `nonBg=${(stats.nonBgRatio * 100).toFixed(2)}%`);
            await context.close();
        }

        // 场景 3：?no-webgpu=1 回退提示
        {
            const { page, context, errors } = await openPage(browser, 'no-webgpu=1', 'no-webgpu');

            await page.waitForFunction(() => document.getElementById('banner')?.style.display === 'block', null, { timeout: 15000 });
            const status = await page.textContent('#status');
            const banner = await page.textContent('#banner-detail');
            const snap = await page.evaluate(() => window.__vmWorld.getSnapshot());

            report.scenarios.noWebgpu = { status, banner, snapshot: snap, errors };
            check('noWebgpu.status', /回退/.test(status || ''), status || '');
            check('noWebgpu.banner', /WebGPU/.test(banner || ''), (banner || '').slice(0, 60));
            check('noWebgpu.noConsoleErrors', errors.console.length === 0 && errors.page.length === 0, `console=${JSON.stringify(errors.console)} page=${JSON.stringify(errors.page)}`);
            await context.close();
        }
    }
    finally
    {
        await browser.close();
        if (server) server.child.kill();
    }

    const failed = report.checks.filter((c) => !c.pass);

    report.summary = { total: report.checks.length, passed: report.checks.length - failed.length, failed: failed.length };
    writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 2) + '\n');
    log(`summary: ${report.summary.passed}/${report.summary.total} passed, ${report.summary.failed} failed; report=${join(outDir, 'report.json')}`);
    if (failed.length > 0)
    {
        for (const f of failed) log(`FAILED ${f.id}: ${f.detail}`);
        process.exit(1);
    }
}

main().catch((err) =>
{
    console.error(err);
    if (server) server.child.kill();
    process.exit(1);
});
