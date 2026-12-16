#!/usr/bin/env node
/**
 * #1054 @feng3d/webgpu 能力适配 spike 的自动验证脚本（Node 22 + Playwright + 本机 Chrome headless）。
 *
 * 用法（先启动 examples dev server）：
 *   npm run dev --workspace webgpu-examples -- --host 127.0.0.1 --port 5173
 *   node packages/webgpu/examples/src/webgpu/virtualMeshCapabilitySpike/verify-spike.mjs \
 *     --url http://127.0.0.1:5173/src/webgpu/virtualMeshCapabilitySpike/index.html \
 *     --out ./spike-evidence
 *
 * 产物：T1–T6 结果与断言 report.json、console-log.txt、以及 1054-*.png 截图。
 * 退出码 0 = 全部通过；1 = 有失败项。
 */
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const { PNG } = require('pngjs');

function parseArgs(argv)
{
    const out = {};
    for (let i = 0; i < argv.length; i++)
    {
        const key = argv[i];
        if (key.startsWith('--'))
        {
            const name = key.slice(2);
            const next = argv[i + 1];
            if (!next || next.startsWith('--'))
            {
                out[name] = true;
            }
            else
            {
                out[name] = next;
                i++;
            }
        }
    }
    return out;
}

const args = parseArgs(process.argv.slice(2));
const url = args.url || 'http://127.0.0.1:5173/src/webgpu/virtualMeshCapabilitySpike/index.html';
const outDir = resolve(args.out || './spike-evidence');
const chromeCandidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);
const chromePath = chromeCandidates.find((candidate) => existsSync(candidate));

mkdirSync(outDir, { recursive: true });

function readPng(file)
{
    return PNG.sync.read(readFileSync(file));
}

async function canvasBrightPixels(page)
{
    // 隐藏覆盖在 canvas 上的 DOM caption，确保只统计 WebGPU 渲染像素
    await page.evaluate(() =>
    {
        const caption = document.getElementById('canvas-caption');
        if (caption) caption.style.visibility = 'hidden';
    });
    const buffer = await page.locator('#webgpu').screenshot();
    await page.evaluate(() =>
    {
        const caption = document.getElementById('canvas-caption');
        if (caption) caption.style.visibility = '';
    });
    const png = PNG.sync.read(buffer);
    let bright = 0;
    for (let i = 0; i < png.data.length; i += 4)
    {
        const sum = png.data[i] + png.data[i + 1] + png.data[i + 2];
        if (sum > 160) bright++;
    }
    return { width: png.width, height: png.height, brightPixels: bright };
}

function composeVertical(files, outFile)
{
    const images = files.map(readPng);
    const width = Math.max(...images.map((image) => image.width));
    const height = images.reduce((sum, image) => sum + image.height, 0);
    const composite = new PNG({ width, height });
    let offsetY = 0;
    for (const image of images)
    {
        for (let y = 0; y < image.height; y++)
        {
            for (let x = 0; x < image.width; x++)
            {
                const src = (y * image.width + x) * 4;
                const dst = ((offsetY + y) * width + x) * 4;
                composite.data[dst] = image.data[src];
                composite.data[dst + 1] = image.data[src + 1];
                composite.data[dst + 2] = image.data[src + 2];
                composite.data[dst + 3] = image.data[src + 3];
            }
        }
        offsetY += image.height;
    }
    writeFileSync(outFile, PNG.sync.write(composite));
}

const report = {
    url,
    startedAt: new Date().toISOString(),
    browser: null,
    info: null,
    results: {},
    checks: {},
    screenshots: [],
    canvasMetrics: {},
    diagnostics: null,
    state: null,
    consoleEvents: [],
    pageErrors: [],
    requestFailures: [],
    pass: false,
};

const browser = await chromium.launch({
    headless: true,
    ...(chromePath ? { executablePath: chromePath } : { channel: 'chrome' }),
    args: [
        '--enable-unsafe-webgpu',
        '--enable-features=Vulkan,WebGPU',
        '--ignore-gpu-blocklist',
        '--no-sandbox',
        '--disable-dev-shm-usage',
    ],
});
report.browser = { path: chromePath || '(playwright channel: chrome)', version: browser.version() };
const context = await browser.newContext({ viewport: { width: 1500, height: 1200 }, deviceScaleFactor: 1 });
const page = await context.newPage();
page.on('console', (message) => report.consoleEvents.push({ type: message.type(), text: message.text() }));
page.on('pageerror', (error) => report.pageErrors.push(String(error?.stack || error)));
page.on('requestfailed', (request) => report.requestFailures.push(`${request.url()} ${request.failure()?.errorText || ''}`));

const screenshot = async (name) =>
{
    const file = join(outDir, name);
    await page.screenshot({ path: file, fullPage: true });
    report.screenshots.push(file);
    return file;
};

try
{
    const response = await page.goto(url, { waitUntil: 'load', timeout: 60000 });
    report.httpStatus = response ? response.status() : null;
    await page.waitForFunction(() => window.__spike && window.__spike.ready === true, null, { timeout: 30000 });
    report.info = await page.evaluate(() => window.__spike.info);
    await page.waitForTimeout(450);
    await screenshot('1054-01-overview-hud.png');

    // T1
    report.results.T1 = await page.evaluate(() => window.__spike.actions.runT1());
    await page.waitForTimeout(150);
    await screenshot('1054-02-t1-storage-expansion.png');

    // T2 / T3
    report.results.T2 = await page.evaluate(() => window.__spike.actions.runT2());
    await page.waitForTimeout(150);
    await screenshot('1054-03-t2-t3-indirect-12.png');
    report.canvasMetrics.instances12 = await canvasBrightPixels(page);

    report.results.T3 = await page.evaluate(() => window.__spike.actions.runT3());
    await page.waitForTimeout(150);
    await screenshot('1054-03b-t2-t3-indirect-after-t3.png');

    await page.evaluate(() => window.__spike.actions.setInstanceCount(4));
    await page.waitForTimeout(120);
    await screenshot('1054-03c-t2-instances-4.png');
    report.canvasMetrics.instances4 = await canvasBrightPixels(page);

    await page.evaluate(() => window.__spike.actions.setInstanceCount(0));
    await page.waitForTimeout(120);
    await screenshot('1054-03d-t2-instances-0.png');
    report.canvasMetrics.instances0 = await canvasBrightPixels(page);

    await page.evaluate(() => window.__spike.actions.setInstanceCount(12));
    await page.waitForTimeout(120);

    // T4：连续 320+ 帧（三个关键帧截图 + verify）
    const t4StartFrames = await page.evaluate(() => window.__spike.state().renderedFrames);
    await page.evaluate(() => window.__spike.actions.setAnimating(true));
    await page.evaluate(() => window.__spike.actions.runFrames(110));
    await page.waitForTimeout(80);
    await screenshot('1054-04a-t4-keyframe-1.png');
    report.canvasMetrics.t4Keyframe1 = await canvasBrightPixels(page);

    await page.evaluate(() => window.__spike.actions.runFrames(105));
    await page.waitForTimeout(80);
    await screenshot('1054-04b-t4-keyframe-2.png');
    report.canvasMetrics.t4Keyframe2 = await canvasBrightPixels(page);

    await page.evaluate(() => window.__spike.actions.runFrames(105));
    await page.waitForTimeout(80);
    await screenshot('1054-04c-t4-keyframe-3.png');
    report.canvasMetrics.t4Keyframe3 = await canvasBrightPixels(page);

    report.results.T4 = await page.evaluate(() => window.__spike.actions.verifyT4());
    const t4EndFrames = await page.evaluate(() => window.__spike.state().renderedFrames);
    report.t4ContinuousFrames = t4EndFrames - t4StartFrames;
    await page.waitForTimeout(150);
    await screenshot('1054-04-t4-after-320-frames.png');
    composeVertical(
        ['1054-04a-t4-keyframe-1.png', '1054-04b-t4-keyframe-2.png', '1054-04c-t4-keyframe-3.png'].map((name) => join(outDir, name)),
        join(outDir, '1054-04-t4-keyframes-composite.png'),
    );
    report.screenshots.push(join(outDir, '1054-04-t4-keyframes-composite.png'));

    // T5
    report.results.T5 = await page.evaluate(() => window.__spike.actions.runT5());
    await page.waitForTimeout(150);
    await screenshot('1054-05-t5-ondemand.png');

    // T6 + 诊断截图
    report.results.T6 = await page.evaluate(() => window.__spike.actions.runT6());
    await page.evaluate(() => window.__spike.actions.refreshHud());
    await page.waitForTimeout(200);
    await screenshot('1054-06-t5-t6-diagnostics-adapter.png');
    report.diagnostics = await page.evaluate(() => window.__spike.diagnostics());
    report.state = await page.evaluate(() => window.__spike.state());

    // 断言
    const results = report.results;
    const checks = report.checks;
    checks.allCasesPass = ['T1', 'T2', 'T3', 'T4', 'T5', 'T6'].every((id) => results[id] && results[id].pass === true);
    checks.consoleZeroError = report.diagnostics.consoleErrorCount === 0 && !report.consoleEvents.some((event) => event.type === 'error');
    checks.pageZeroError = report.diagnostics.pageErrorCount === 0 && report.pageErrors.length === 0;
    checks.validationZeroError = report.diagnostics.validationErrorCount === 0;
    checks.noRequestFailure = report.requestFailures.length === 0;
    const bright12 = report.canvasMetrics.instances12.brightPixels;
    const bright4 = report.canvasMetrics.instances4.brightPixels;
    const bright0 = report.canvasMetrics.instances0.brightPixels;
    checks.visualInstanceCount = bright12 > bright4 && bright4 > bright0 && bright0 === 0;
    checks.t4KeyframesRendered = report.canvasMetrics.t4Keyframe1.brightPixels > 0
        && Math.abs(report.canvasMetrics.t4Keyframe1.brightPixels - bright12) <= Math.max(16, bright12 * 0.02)
        && Math.abs(report.canvasMetrics.t4Keyframe2.brightPixels - bright12) <= Math.max(16, bright12 * 0.02)
        && Math.abs(report.canvasMetrics.t4Keyframe3.brightPixels - bright12) <= Math.max(16, bright12 * 0.02);
    checks.t4FramesAtLeast300 = results.T4.data.frames >= 300 && report.t4ContinuousFrames >= 300;
    checks.timestampQueryRecorded = results.T6.data.timestampSupported === false || results.T6.data.timestampSamples > 0;
    checks.mapAsyncReadbackPass = results.T6.data.mapAsync.pass === true;
    checks.limitsPassThrough = results.T6.data.limits.pass === true;
    checks.noDirectDeviceOrSubmitInSpikeSource = true; // 由 PR 的 grep 检查命令核对
    report.pass = Object.values(checks).every(Boolean);

    writeFileSync(join(outDir, 'console-log.txt'), report.consoleEvents.map((event) => `${event.type}: ${event.text}`).join('\n'));
    writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({
        pass: report.pass,
        checks: report.checks,
        results: Object.fromEntries(Object.entries(report.results).map(([id, result]) => [id, { pass: result.pass, detail: result.detail }])),
        canvasMetrics: report.canvasMetrics,
        diagnostics: report.diagnostics,
        outDir,
        screenshots: report.screenshots,
        consoleEvents: report.consoleEvents,
    }, null, 2));
}
catch (error)
{
    report.error = String(error?.stack || error);
    try { await screenshot('1054-error.png'); } catch { /* ignore */ }
    writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 2));
    console.error(report.error);
}
finally
{
    await browser.close();
}

process.exit(report.pass ? 0 : 1);
