#!/usr/bin/env node
/**
 * 虚拟几何流式加载（#1059 Phase A）可重复 demo / 自动化验收与量化脚本（Node 22 + Playwright headless Chrome）。
 *
 * 用法：
 *   node scripts/virtual-mesh-streaming-demo.mjs [--out tmp/vm-streaming-evidence]
 *        [--url http://127.0.0.1:3000] [--port 3017] [--report-json docs/benchmarks/1059-streaming-bench.json]
 *   - 未传 `--url` 时脚本自动启动 `packages/feng3d/examples` Vite dev server（含 Range 206 中间件与
 *     `citadel_128.vgc` 按需生成），退出时关闭；
 *   - 截图/日志/report.json 输出到 `--out`（默认 `tmp/vm-streaming-evidence`，不提交仓库）；
 *   - 退出码 0 = 全部检查通过；1 = 有失败项。
 *
 * 覆盖（Phase A 最小闭环）：
 * 1. 流式默认场景：Range 206 引导/分片请求数/字节、Worker 解码耗时与主线程零解码、页池占用/命中率、
 *    GPU feedback ring 回读驱动、加载/收敛时延、CPU 参考校验、0 console/page/validation error、截图；
 * 2. 视角切换（near ↔ far）：触发 LRU 淘汰、解码缓存直装、各视角收敛与请求/字节变化；
 * 3. 预算不足（2 MB < 默认视角需求）：预算/容量约束下 deferred/淘汰/命中率记录（不崩溃、不虚报收敛）；
 * 4. 静态整包对照（?streaming=0）：与流式收敛画面并排对比（像素差异/非背景占比）与加载时延对照；
 * 5. 降级/回退：`?asset=citadel_128.vgm`（非 VGC1 → 整包静态回退）、CPU 兜底反馈
 *    （`?feedback=cpu`）、确定性 `?r=start-end` Range（`?range=query`）、无 WebGPU 提示、资产缺失回退网格；
 * 6. 自动旋转连续帧的主线程 rAF 帧时 / 提交耗时（流式稳态）。
 */
/* global window, document */
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const { PNG } = require('pngjs');

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const examplesDir = resolve(repoRoot, 'packages', 'feng3d', 'examples');

function parseArgs(argv)
{
    const out = {};

    for (let i = 0; i < argv.length; i++)
    {
        const key = argv[i];
        if (!key.startsWith('--')) continue;
        const name = key.slice(2);
        const next = argv[i + 1];
        if (!next || next.startsWith('--')) out[name] = true;
        else { out[name] = next; i++; }
    }

    return out;
}

const args = parseArgs(process.argv.slice(2));
const outDir = resolve(args.out || join(repoRoot, 'tmp', 'vm-streaming-evidence'));
const reportJsonPath = args['report-json'] ? resolve(args['report-json']) : null;
const port = Number(args.port || 3017);
mkdirSync(outDir, { recursive: true });

const runLog = [];
const log = (...parts) =>
{
    const line = parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ');

    runLog.push(line);
    console.log(line);
    writeFileSync(join(outDir, 'run.log'), `${runLog.join('\n')}\n`);
};

const report = {
    meta: {
        startedAt: new Date().toISOString(),
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        outDir,
        url: null,
        browserVersion: null,
        chromePath: null,
    },
    checks: [],
    scenarios: {},
    screenshots: [],
};

function addCheck(id, pass, detail)
{
    report.checks.push({ id, pass: Boolean(pass), detail });
    log(`CHECK ${id}: ${pass ? 'PASS' : 'FAIL'} - ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
}

function readPng(bufOrFile)
{
    return PNG.sync.read(Buffer.isBuffer(bufOrFile) ? bufOrFile : readFileSync(bufOrFile));
}

function imageStats(png)
{
    let nonBackground = 0;
    let bright = 0;
    let sum = 0;

    for (let i = 0; i < png.data.length; i += 4)
    {
        const s = png.data[i] + png.data[i + 1] + png.data[i + 2];

        if (s > 50) nonBackground++;
        if (s > 160) bright++;
        sum += s;
    }
    const pixels = png.width * png.height;

    return {
        width: png.width,
        height: png.height,
        nonBackground,
        nonBackgroundRatio: Number((nonBackground / pixels).toFixed(4)),
        bright,
        avg: Number((sum / (pixels * 3)).toFixed(2)),
    };
}

function compareImages(a, b)
{
    const w = Math.min(a.width, b.width);
    const h = Math.min(a.height, b.height);
    let diffPixels = 0;
    let strongDiff = 0;
    let sumAbs = 0;
    let aCovered = 0;
    let bCovered = 0;

    for (let y = 0; y < h; y++)
    {
        for (let x = 0; x < w; x++)
        {
            const i = (y * a.width + x) * 4;
            const j = (y * b.width + x) * 4;
            const dr = Math.abs(a.data[i] - b.data[j]);
            const dg = Math.abs(a.data[i + 1] - b.data[j + 1]);
            const db = Math.abs(a.data[i + 2] - b.data[j + 2]);
            const d = dr + dg + db;
            const ca = a.data[i] + a.data[i + 1] + a.data[i + 2] > 50;
            const cb = b.data[j] + b.data[j + 1] + b.data[j + 2] > 50;

            if (ca) aCovered++;
            if (cb) bCovered++;
            if (d > 24) diffPixels++;
            if (d > 120) strongDiff++;
            sumAbs += d;
        }
    }
    const pixels = w * h;

    return {
        width: w,
        height: h,
        pixels,
        diffPixels,
        diffRatio: Number((diffPixels / pixels).toFixed(5)),
        strongDiff,
        strongDiffRatio: Number((strongDiff / pixels).toFixed(5)),
        aCoveredRatio: Number((aCovered / pixels).toFixed(4)),
        bCoveredRatio: Number((bCovered / pixels).toFixed(4)),
        meanAbsDiff: Number((sumAbs / (pixels * 3)).toFixed(3)),
    };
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

async function startViteDevServer()
{
    const viteBin = resolve(repoRoot, 'node_modules', 'vite', 'bin', 'vite.js');

    if (!existsSync(viteBin))
    {
        throw new Error(`找不到 vite 可执行文件：${viteBin}（请先 npm ci）`);
    }
    const child = spawn(process.execPath, [viteBin, '--config', 'vite.config.ts', '--host', '127.0.0.1', '--port', String(port)], {
        cwd: examplesDir,
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';

    child.stdout.on('data', (chunk) => { output += chunk.toString(); });
    child.stderr.on('data', (chunk) => { output += chunk.toString(); });
    const url = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 60000;

    while (Date.now() < deadline)
    {
        if (child.exitCode !== null)
        {
            throw new Error(`Vite dev server 提前退出（code=${child.exitCode}）：\n${output.slice(-2000)}`);
        }
        try
        {
            const res = await fetch(`${url}/src/renderer/VirtualMeshStreamingDemo.html`, { signal: AbortSignal.timeout(2000) });

            if (res.ok)
            {
                log(`Vite dev server 就绪：${url}`);

                return { child, url, getOutput: () => output };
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

async function openScenario(browser, baseUrl, query, name)
{
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    const consoleErrors = [];
    const pageErrors = [];
    const requestFailures = [];
    const vgcResponses = [];
    const networkRequests = [];

    page.on('console', (message) =>
    {
        if (message.type() === 'error') consoleErrors.push(message.text());
    });
    page.on('pageerror', (error) => pageErrors.push(String(error?.stack || error)));
    page.on('requestfailed', (request) => requestFailures.push(`${request.url()} ${request.failure()?.errorText || ''}`));
    const isAssetUrl = (rawUrl) =>
    {
        try
        {
            const pathname = new URL(rawUrl).pathname;
            const index = pathname.lastIndexOf('/virtual-mesh/');

            if (index < 0) return false;
            const prefix = pathname.slice(0, index);

            // 排除 Vite 源码模块路径（/@fs/.../packages/virtual-mesh/src/...），只匹配资产目录
            return !prefix.includes('/@fs/') && !prefix.includes('/packages/');
        }
        catch
        {
            return false;
        }
    };

    page.on('request', (request) =>
    {
        if (isAssetUrl(request.url()))
        {
            networkRequests.push({
                url: request.url(),
                method: request.method(),
                range: request.headers().range || null,
            });
        }
    });
    page.on('response', (response) =>
    {
        if (isAssetUrl(response.url()))
        {
            vgcResponses.push({
                url: response.url(),
                status: response.status(),
                contentRange: response.headers()['content-range'] || null,
                acceptRanges: response.headers()['accept-ranges'] || null,
                contentLength: response.headers()['content-length'] || null,
            });
        }
    });
    const target = `${baseUrl}/src/renderer/VirtualMeshStreamingDemo.html?${query}`;

    log(`[${name}] goto ${target}`);
    await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForFunction(() => Boolean(window.__vmStream), null, { timeout: 20000 });
    await page.evaluate(async () =>
    {
        await Promise.race([
            window.__vmStream.ready,
            new Promise((_, reject) => setTimeout(() => reject(new Error('ready timeout')), 20000)),
        ]);
    });

    return { context, page, consoleErrors, pageErrors, requestFailures, vgcResponses, networkRequests, target };
}

function simplifyStreamingStats(stats)
{
    if (!stats) return null;

    return {
        active: stats.active,
        fallback: stats.fallback,
        assetKind: stats.assetKind,
        budgetMB: stats.budgetMB,
        totalPages: stats.totalPages,
        totalAssetBytes: stats.totalAssetBytes,
        workerMode: stats.workerMode,
        workerCount: stats.workerCount,
        bootstrapMs: stats.bootstrapMs,
        bootstrapBytes: stats.bootstrapBytes,
        bootstrapRangeRequests: stats.bootstrapRangeRequests,
        rangeRequestsTotal: stats.rangeRequestsTotal,
        rangeBytesFetched: stats.rangeBytesFetched,
        decodedPagesTotal: stats.decodedPagesTotal,
        feedbackRingSize: stats.feedbackRingSize,
        feedbackPassEnabled: stats.feedbackPassEnabled,
        feedbackReadbackMs: stats.feedbackReadbackMs,
        feedbackReadbackCount: stats.feedbackReadbackCount,
        unpackMsTotal: stats.unpackMsTotal,
        arenaUploadBytes: stats.arenaUploadBytes,
        firstFeedbackMs: stats.firstFeedbackMs,
        firstPageInstallMs: stats.firstPageInstallMs,
        firstConvergedMs: stats.firstConvergedMs,
        elapsedMs: stats.elapsedMs,
        integrity: stats.integrity,
        memory: stats.memory,
        pool: stats.pool,
        controller: stats.controller,
        asset: stats.asset ? {
            range: stats.asset.range,
            slices: stats.asset.slices,
            worker: stats.asset.worker,
            cache: stats.asset.cache,
            decodedPages: stats.asset.decodedPages,
            decodedSliceRequests: stats.asset.decodedSliceRequests,
            cacheDecodedHits: stats.asset.cacheDecodedHits,
            sliceDecodeMs: stats.asset.sliceDecodeMs,
            sliceRoundTripMs: stats.asset.sliceRoundTripMs,
            mainThreadDecodeMs: stats.asset.mainThreadDecodeMs,
        } : null,
    };
}

async function teardownScenario(scenario)
{
    await scenario.context.close();
}

async function main()
{
    let vite = null;
    let browser = null;

    try
    {
        const providedUrl = typeof args.url === 'string' ? args.url.replace(/\/+$/, '') : null;

        if (providedUrl)
        {
            report.meta.url = providedUrl;
            log(`使用已启动服务：${providedUrl}`);
        }
        else
        {
            vite = await startViteDevServer();
            report.meta.url = vite.url;
        }
        const baseUrl = report.meta.url;
        const chromePath = chromeExecutable();

        report.meta.chromePath = chromePath;
        browser = await chromium.launch({
            headless: true,
            timeout: 60000,
            ...(chromePath ? { executablePath: chromePath } : { channel: 'chrome' }),
            args: [
                '--enable-unsafe-webgpu',
                '--enable-features=Vulkan,WebGPU',
                '--ignore-gpu-blocklist',
                '--no-sandbox',
                '--disable-dev-shm-usage',
            ],
        });
        report.meta.browserVersion = browser.version();
        log(`browser ${report.meta.browserVersion} (${chromePath || 'channel:chrome'})`);

        const shot = async (page, name, meta) =>
        {
            const buffer = await page.screenshot({ path: join(outDir, name) });
            const png = readPng(buffer);
            const stats = imageStats(png);
            const entry = { name, path: join(outDir, name), ...stats, meta };

            report.screenshots.push(entry);
            log(`screenshot ${name}: ${stats.width}x${stats.height} nonBg=${(stats.nonBackgroundRatio * 100).toFixed(1)}% avg=${stats.avg}`);

            return { entry, png };
        };

        // ------------------------------------------------------------------
        // 场景 1：流式默认场景（8 MB 预算，GPU feedback ring）
        // ------------------------------------------------------------------
        const s1 = await openScenario(browser, baseUrl, 'streaming=1&budget=8&threshold=1&view=default', 'streaming-default');
        const info1 = await s1.page.evaluate(() => window.__vmStream.getInfo());

        log(`[streaming-default] loadElapsedMs=${info1.loadElapsedMs.toFixed(1)}`);
        const conv1 = await s1.page.evaluate(async () =>
        {
            const ok = await Promise.race([
                window.__vmStream.waitForConverged({ maxIterations: 150, timeoutMs: 25000 }),
                new Promise((resolve) => setTimeout(() => resolve('TIMEOUT'), 30000)),
            ]);
            const stats = window.__vmStream.getStreamingStats();
            const hud = window.__vmStream.getHud();
            const gpuStats = await window.__vmStream.readGpuStats();
            const verification = await window.__vmStream.verifyCpuReference();
            const diagnostics = window.__vmStream.getHud().diagnostics;

            return { ok, stats, hudSummary: {
                renderedFrames: hud.renderedFrames,
                skippedStaticFrames: hud.skippedStaticFrames,
                loadElapsedMs: hud.loadElapsedMs,
                convergedElapsedMs: hud.convergedElapsedMs,
                frameDtP50: hud.frameDtP50,
                frameDtP95: hud.frameDtP95,
                submitP50: hud.submitP50,
                submitP95: hud.submitP95,
                memoryStats: hud.memoryStats,
            }, gpuStats, verification: {
                pass: verification.pass,
                gpuSelected: verification.gpuSelected,
                cpuSelected: verification.cpuSelected,
                parentChildConflicts: verification.parentChildConflicts,
                missing: verification.missing,
                extra: verification.extra,
                bucketCountMismatch: verification.bucketCountMismatch,
            }, diagnostics };
        });
        const stats1 = conv1.stats;
        const rangeLog1 = await s1.page.evaluate(() => window.__vmStream.getRangeLog());
        const shot1 = await shot(s1.page, '1059-streaming-default.png', 'streaming=1 budget=8 默认视角收敛后（1280x720）');

        // 自动旋转稳态帧时（流式收敛后连续渲染，不采样加载/首次编译帧）
        await s1.page.evaluate(async () =>
        {
            window.__vmStream.setAutoRotate(true);
            await window.__vmStream.waitFrames(20);
            window.__vmStream.setAutoRotate(false);
            window.__vmStream.setAutoRotate(true);
            await window.__vmStream.waitFrames(150);
            window.__vmStream.setAutoRotate(false);
        });
        const steady1 = await s1.page.evaluate(() => {
            const hud = window.__vmStream.getHud();

            return {
                frameDtP50: hud.frameDtP50,
                frameDtP95: hud.frameDtP95,
                submitP50: hud.submitP50,
                submitP95: hud.submitP95,
                renderedFrames: hud.renderedFrames,
            };
        });
        const diagnostics1 = await s1.page.evaluate(() => window.__vmStream.getHud().diagnostics);

        report.scenarios['streaming-default'] = {
            info: { loadElapsedMs: info1.loadElapsedMs, adapterInfo: info1.adapterInfo, hasTimestampQuery: info1.hasTimestampQuery, canvas: info1.canvas },
            converged: conv1.ok,
            streaming: simplifyStreamingStats(stats1),
            hud: conv1.hudSummary,
            gpuStats: conv1.gpuStats,
            verification: conv1.verification,
            steadyRotate: steady1,
            diagnostics: diagnostics1,
            consoleErrors: s1.consoleErrors,
            pageErrors: s1.pageErrors,
            requestFailures: s1.requestFailures,
            rangeLog: rangeLog1.slice(0, 200),
            rangeLogCount: rangeLog1.length,
            vgcResponses: s1.vgcResponses.slice(0, 60),
            vgcResponseStatuses: [...new Set(s1.vgcResponses.map((r) => r.status))],
            screenshot: shot1.entry,
        };

        addCheck('streaming.default.converged', conv1.ok === true, `converged=${conv1.ok}`);
        addCheck('streaming.default.worker-decoded', stats1.workerMode === 'worker' && stats1.asset.worker.workerJobs > 0 && stats1.asset.worker.mainThreadDecodeMs === 0,
            `mode=${stats1.workerMode} workerJobs=${stats1.asset.worker.workerJobs} mainThreadDecodeMs=${stats1.asset.worker.mainThreadDecodeMs.toFixed(3)}`);
        const non206 = s1.vgcResponses.filter((r) => r.status !== 206 || !r.contentRange || !String(r.contentRange).startsWith('bytes '));

        const total206 = stats1.asset.range.rangeRequests + (stats1.asset.workerFetch206 ?? 0);

        addCheck('streaming.default.range-206', total206 >= 3 && stats1.asset.range.fullResponses === 0
            && (stats1.asset.workerFetchFullResponses ?? 0) === 0 && (stats1.asset.workerFetchFallbacks ?? 0) === 0
            && s1.vgcResponses.length >= 3 && non206.length === 0,
            `206(total)=${total206} (main=${stats1.asset.range.rangeRequests}, worker=${stats1.asset.workerFetchRequests ?? 0}) full200=${stats1.asset.range.fullResponses} bytes=${stats1.asset.rangeBytesFetched ?? stats1.asset.range.bytesFetched} responses=${s1.vgcResponses.length} non206=${JSON.stringify(non206.slice(0, 3))}`);
        addCheck('streaming.default.feedback-gpu', stats1.feedbackPassEnabled === true && stats1.controller.gpuFeedbackFrames > 0
            && stats1.controller.cpuFallbackDemandFrames === 0 && stats1.controller.lastDemandSource === 'gpu-feedback',
            `ring=${stats1.feedbackRingSize} gpuFrames=${stats1.controller.gpuFeedbackFrames} cpuFallback=${stats1.controller.cpuFallbackDemandFrames} source=${stats1.controller.lastDemandSource} reads=${stats1.feedbackReadbackCount} readbackMs=${stats1.feedbackReadbackMs.toFixed(1)}`);
        addCheck('streaming.default.pool-budget', stats1.pool.residentSlots <= stats1.pool.capacitySlots && stats1.pool.capacitySlots === 129
            && stats1.pool.pinnedSlots === 1 && stats1.pool.hitRate >= 0 && stats1.pool.installs >= 80,
            `capacity=${stats1.pool.capacitySlots} resident=${stats1.pool.residentSlots} installs=${stats1.pool.installs} evictions=${stats1.pool.evictions} hitRate=${stats1.pool.hitRate.toFixed(3)}`);
        addCheck('streaming.default.integrity', stats1.integrity.format === 'VGC1' && stats1.integrity.pagesDecoded >= 80
            && stats1.integrity.pagesCrcVerified >= 80 && stats1.integrity.slicesCrcVerified >= 20,
            `pagesDecoded=${stats1.integrity.pagesDecoded}/${stats1.integrity.pages} slicesCrc=${stats1.integrity.slicesCrcVerified}/${stats1.integrity.slices}`);
        addCheck('streaming.default.cpu-reference', conv1.verification.pass === true && conv1.verification.parentChildConflicts === 0,
            `pass=${conv1.verification.pass} gpuSelected=${conv1.verification.gpuSelected} cpuSelected=${conv1.verification.cpuSelected} conflicts=${conv1.verification.parentChildConflicts}`);
        addCheck('streaming.default.no-errors', diagnostics1.consoleErrors.length === 0 && diagnostics1.pageErrors.length === 0
            && diagnostics1.validationErrors.length === 0 && s1.consoleErrors.length === 0 && s1.pageErrors.length === 0,
            `console=${diagnostics1.consoleErrors.length} page=${diagnostics1.pageErrors.length} validation=${diagnostics1.validationErrors.length}`);
        addCheck('streaming.default.steady-raf', steady1.renderedFrames >= 150 && steady1.frameDtP50 > 0 && steady1.frameDtP95 > 0,
            `p50=${steady1.frameDtP50.toFixed(2)}ms p95=${steady1.frameDtP95.toFixed(2)}ms frames=${steady1.renderedFrames}`);
        addCheck('streaming.default.screenshot-nonempty', shot1.entry.nonBackgroundRatio > 0.05,
            `nonBg=${(shot1.entry.nonBackgroundRatio * 100).toFixed(1)}% avg=${shot1.entry.avg}`);
        // 仅渲染画面（隐藏 HUD/控制面板）用于与静态整包同视角像素对比
        await s1.page.evaluate(async () =>
        {
            window.__vmStream.setView('default');
            window.__vmStream.requestRender();
            await window.__vmStream.waitFrames(1);
            window.__vmStream.requestRender();
            await window.__vmStream.waitFrames(1);
        });
        await s1.page.addStyleTag({ content: '#hud,#controls,#diagnostics,#status,#progress,#banner{display:none!important}' });
        const shot1Render = await shot(s1.page, '1059-streaming-render.png', 'streaming=1 budget=8 默认视角仅渲染画面（隐藏 HUD，同视角像素对比用）');
        await teardownScenario(s1);

        // ------------------------------------------------------------------
        // 场景 2：视角切换 near ↔ far（6 MB 预算：默认/近/远视角各自可收敛，切换时触发 LRU 淘汰 + 解码缓存直装）
        // ------------------------------------------------------------------
        const s2 = await openScenario(browser, baseUrl, 'streaming=1&budget=6&threshold=1&view=default', 'view-switch');
        const init2 = await s2.page.evaluate(async () =>
        {
            const ok = await window.__vmStream.waitForConverged({ maxIterations: 120, timeoutMs: 20000 });
            const stats = window.__vmStream.getStreamingStats();

            return { ok, stats };
        });
        const nearRes = await s2.page.evaluate(async () =>
        {
            window.__vmStream.setView('near');
            const ok = await window.__vmStream.waitForConverged({ maxIterations: 120, timeoutMs: 15000 });
            const s = window.__vmStream.getStreamingStats();

            return { ok, stats: s };
        });
        const shotNear = await shot(s2.page, '1059-streaming-near.png', 'near 视角（流式收敛）');
        const farRes = await s2.page.evaluate(async () =>
        {
            window.__vmStream.setView('far');
            const ok = await window.__vmStream.waitForConverged({ maxIterations: 120, timeoutMs: 15000 });
            const s = window.__vmStream.getStreamingStats();

            return { ok, stats: s };
        });
        const shotFar = await shot(s2.page, '1059-streaming-far.png', 'far 视角（流式收敛）');
        const backRes = await s2.page.evaluate(async () =>
        {
            window.__vmStream.setView('default');
            const ok = await window.__vmStream.waitForConverged({ maxIterations: 120, timeoutMs: 15000 });
            const s = window.__vmStream.getStreamingStats();

            return { ok, stats: s };
        });
        const diag2 = await s2.page.evaluate(() => window.__vmStream.getHud().diagnostics);

        report.scenarios['view-switch'] = {
            initial: { converged: init2.ok, streaming: simplifyStreamingStats(init2.stats) },
            near: { converged: nearRes.ok, streaming: simplifyStreamingStats(nearRes.stats) },
            far: { converged: farRes.ok, streaming: simplifyStreamingStats(farRes.stats) },
            backToDefault: { converged: backRes.ok, streaming: simplifyStreamingStats(backRes.stats) },
            screenshots: [shotNear.entry, shotFar.entry],
            diagnostics: diag2,
        };

        addCheck('viewswitch.initial-converged', init2.ok === true && init2.stats.pool.capacitySlots === 97,
            `converged=${init2.ok} capacity=${init2.stats.pool.capacitySlots} resident=${init2.stats.pool.residentSlots}`);
        addCheck('viewswitch.near-converged', nearRes.ok === true && nearRes.stats.controller.converged === true,
            `converged=${nearRes.ok} demand=${nearRes.stats.controller.lastDemandPages} resident=${nearRes.stats.pool.residentSlots}`);
        addCheck('viewswitch.far-converged', farRes.ok === true && farRes.stats.controller.converged === true,
            `converged=${farRes.ok} demand=${farRes.stats.controller.lastDemandPages} resident=${farRes.stats.pool.residentSlots}`);
        addCheck('viewswitch.eviction-driven-by-lru', farRes.stats.pool.evictions > 0 && farRes.stats.controller.pagesEvicted > 0,
            `evictions=${farRes.stats.pool.evictions} reasons=${JSON.stringify(farRes.stats.pool.evictionReasons)} pagesEvicted=${farRes.stats.controller.pagesEvicted}`);
        addCheck('viewswitch.reload-cache-or-range', backRes.ok === true && backRes.stats.controller.cacheFastInstalls + backRes.stats.controller.pagesInstalled > 0,
            `cacheFastInstalls=${backRes.stats.controller.cacheFastInstalls} installs=${backRes.stats.controller.pagesInstalled} hits=${backRes.stats.asset.cache.hits}`);
        addCheck('viewswitch.no-errors', diag2.consoleErrors.length === 0 && diag2.pageErrors.length === 0 && diag2.validationErrors.length === 0,
            `console=${diag2.consoleErrors.length} page=${diag2.pageErrors.length} validation=${diag2.validationErrors.length}`);
        await teardownScenario(s2);

        // ------------------------------------------------------------------
        // 场景 3：2 MB 预算不足场景（记录约束/淘汰/未收敛，不崩溃）
        // ------------------------------------------------------------------
        const s3 = await openScenario(browser, baseUrl, 'streaming=1&budget=2&threshold=1&view=default', 'budget-2mb');
        const budgetRes = await s3.page.evaluate(async () =>
        {
            const ok = await Promise.race([
                window.__vmStream.waitForConverged({ maxIterations: 12, timeoutMs: 4000, pollIntervalMs: 10 }),
                new Promise((resolve) => setTimeout(() => resolve('TIMEOUT'), 15000)),
            ]);
            const stats = window.__vmStream.getStreamingStats();

            return { ok, stats, diagnostics: window.__vmStream.getHud().diagnostics };
        });
        const shotBudget = await shot(s3.page, '1059-streaming-budget-2mb.png', '2 MB 预算（默认视角需求 80 页 > 容量 32 槽）');

        report.scenarios['budget-2mb'] = {
            converged: budgetRes.ok,
            streaming: simplifyStreamingStats(budgetRes.stats),
            diagnostics: budgetRes.diagnostics,
            consoleErrors: s3.consoleErrors,
            pageErrors: s3.pageErrors,
            vgcResponseStatuses: [...new Set(s3.vgcResponses.map((r) => r.status))],
            screenshot: shotBudget.entry,
        };
        addCheck('budget2.bounded', budgetRes.stats.pool.residentSlots <= budgetRes.stats.pool.capacitySlots
            && budgetRes.stats.memory.budgetBytes === 2 * 1024 * 1024 && budgetRes.stats.pool.capacitySlots === 32,
            `capacity=${budgetRes.stats.pool.capacitySlots} resident=${budgetRes.stats.pool.residentSlots} budget=${budgetRes.stats.memory.budgetBytes}`);
        addCheck('budget2.eviction-and-deferred-recorded', budgetRes.stats.pool.evictions > 0 && budgetRes.stats.controller.deferredRequests > 0,
            `evictions=${budgetRes.stats.pool.evictions} deferred=${budgetRes.stats.controller.deferredRequests} unresolved=${budgetRes.stats.controller.lastUnresolvedPages} converged=${budgetRes.stats.controller.converged}`);
        addCheck('budget2.no-errors', budgetRes.diagnostics.consoleErrors.length === 0 && budgetRes.diagnostics.pageErrors.length === 0
            && budgetRes.diagnostics.validationErrors.length === 0,
            `console=${budgetRes.diagnostics.consoleErrors.length} page=${budgetRes.diagnostics.pageErrors.length} validation=${budgetRes.diagnostics.validationErrors.length}`);
        await teardownScenario(s3);

        // ------------------------------------------------------------------
        // 场景 4：静态整包对照（?streaming=0）与画面像素对比
        // ------------------------------------------------------------------
        const s4 = await openScenario(browser, baseUrl, 'streaming=0&threshold=1&view=default', 'static-full');
        const staticRes = await s4.page.evaluate(async () =>
        {
            // 静态相机下 submit 会被跳过：强制提交一帧并等待渲染，确保首帧上传与渲染完成
            window.__vmStream.requestRender();
            await window.__vmStream.waitFrames(1);
            const info = window.__vmStream.getInfo();
            const stats = window.__vmStream.getStreamingStats();
            const hud = window.__vmStream.getHud();
            const gpuStats = await window.__vmStream.readGpuStats();

            return { info, stats, gpuStats, orbit: hud.orbit, threshold: window.__vmStream.getInfo().assetUrl, hud: { renderedFrames: hud.renderedFrames, loadElapsedMs: hud.loadElapsedMs, frameDtP50: hud.frameDtP50, frameDtP95: hud.frameDtP95 }, diagnostics: hud.diagnostics };
        });
        const shotStatic = await shot(s4.page, '1059-static-default.png', 'streaming=0 整包静态加载（同视角对照）');
        await s4.page.addStyleTag({ content: '#hud,#controls,#diagnostics,#status,#progress,#banner{display:none!important}' });
        const shotStaticRender = await shot(s4.page, '1059-static-render.png', 'streaming=0 仅渲染画面（隐藏 HUD，同视角像素对比用）');
        const compare = compareImages(shot1Render.png, shotStaticRender.png);
        const staticDiag = await s4.page.evaluate(() => window.__vmStream.getHud().diagnostics);

        report.scenarios['static-full'] = {
            loadElapsedMs: staticRes.info.loadElapsedMs,
            streamingStats: simplifyStreamingStats(staticRes.stats),
            loadStats: staticRes.info.loadStats,
            gpuStats: staticRes.gpuStats,
            orbit: staticRes.orbit,
            hud: staticRes.hud,
            diagnostics: staticRes.diagnostics,
            screenshot: shotStatic.entry,
            renderScreenshot: shotStaticRender.entry,
            pixelCompare: compare,
            pixelCompareAgainst: { streaming: shot1Render.entry.name, static: shotStaticRender.entry.name },
            consoleErrors: s4.consoleErrors,
            pageErrors: s4.pageErrors,
        };

        addCheck('static.contrast', staticRes.info.loadElapsedMs > 0 && staticRes.info.loadStats.decodeMs > 0 && staticRes.info.loadStats.unpackMs > 0,
            `loadElapsedMs=${staticRes.info.loadElapsedMs.toFixed(1)} decodeMs=${staticRes.info.loadStats.decodeMs.toFixed(1)} unpackMs=${staticRes.info.loadStats.unpackMs.toFixed(1)} fetchMs=${staticRes.info.loadStats.fetchMs.toFixed(1)}`);
        addCheck('static.no-errors', staticDiag.consoleErrors.length === 0 && staticDiag.pageErrors.length === 0 && staticDiag.validationErrors.length === 0,
            `console=${staticDiag.consoleErrors.length} page=${staticDiag.pageErrors.length} validation=${staticDiag.validationErrors.length}`);
        addCheck('pixel.streaming-vs-static', compare.strongDiffRatio < 0.01 && compare.aCoveredRatio > 0.05 && compare.bCoveredRatio > 0.05,
            `diffRatio=${compare.diffRatio} strongDiffRatio=${compare.strongDiffRatio} meanAbsDiff=${compare.meanAbsDiff} covered(stream/static)=${compare.aCoveredRatio}/${compare.bCoveredRatio}`);
        const latencyCompare = {
            streaming: {
                loadMs: info1.loadElapsedMs,
                bootstrapMs: stats1.bootstrapMs,
                firstFeedbackMs: stats1.firstFeedbackMs,
                firstPageInstallMs: stats1.firstPageInstallMs,
                firstConvergedMs: stats1.firstConvergedMs,
                convergedElapsedMs: conv1.hudSummary.convergedElapsedMs,
                mainThreadDecodeMs: stats1.asset.worker.mainThreadDecodeMs,
                mainThreadBlockingNote: 'Worker 解码在主线程外；主线程仅做解包/上传',
            },
            staticFull: {
                loadMs: staticRes.info.loadElapsedMs,
                fetchMs: staticRes.info.loadStats.fetchMs,
                parseMs: staticRes.info.loadStats.parseMs,
                decodeMs: staticRes.info.loadStats.decodeMs,
                unpackMs: staticRes.info.loadStats.unpackMs,
                mainThreadDecodeMs: staticRes.info.loadStats.decodeMs,
            },
        };

        report.latencyCompare = latencyCompare;
        log('latencyCompare', JSON.stringify(latencyCompare));
        await teardownScenario(s4);

        // ------------------------------------------------------------------
        // 场景 5：降级/回退与模式开关
        // ------------------------------------------------------------------
        const s5 = await openScenario(browser, baseUrl, 'streaming=1&asset=../../virtual-mesh/citadel_128.vgm', 'fallback-vgm');
        const fallbackRes = await s5.page.evaluate(async () =>
        {
            window.__vmStream.requestRender();
            await window.__vmStream.waitFrames(1);
            const stats = window.__vmStream.getStreamingStats();
            const hud = window.__vmStream.getHud();

            return { stats, diagnostics: hud.diagnostics, info: window.__vmStream.getInfo() };
        });

        report.scenarios['fallback-vgm'] = {
            streaming: simplifyStreamingStats(fallbackRes.stats),
            loadStats: fallbackRes.info.loadStats,
            diagnostics: fallbackRes.diagnostics,
            consoleErrors: s5.consoleErrors,
            pageErrors: s5.pageErrors,
        };
        addCheck('fallback.vgm-static', fallbackRes.stats.active === false && fallbackRes.stats.assetKind === 'static-vgm'
            && /asset-not-vgc/.test(fallbackRes.stats.fallback.reason || '') && fallbackRes.stats.fallback.attempted === true
            && fallbackRes.stats.fallback.staticLoadMs > 0,
            `active=${fallbackRes.stats.active} kind=${fallbackRes.stats.assetKind} reason=${fallbackRes.stats.fallback.reason}`);
        addCheck('fallback.vgm-no-errors', fallbackRes.diagnostics.consoleErrors.length === 0 && fallbackRes.diagnostics.pageErrors.length === 0
            && fallbackRes.diagnostics.validationErrors.length === 0 && s5.consoleErrors.length === 0,
            `console=${fallbackRes.diagnostics.consoleErrors.length} page=${fallbackRes.diagnostics.pageErrors.length} validation=${fallbackRes.diagnostics.validationErrors.length}`);
        await teardownScenario(s5);

        const s6 = await openScenario(browser, baseUrl, 'streaming=1&budget=8&feedback=cpu&view=default', 'feedback-cpu');
        const cpuRes = await s6.page.evaluate(async () =>
        {
            const ok = await window.__vmStream.waitForConverged({ maxIterations: 120, timeoutMs: 20000 });
            const stats = window.__vmStream.getStreamingStats();
            const diag = window.__vmStream.getHud().diagnostics;

            return { ok, stats, diagnostics: diag };
        });

        report.scenarios['feedback-cpu'] = {
            converged: cpuRes.ok,
            streaming: simplifyStreamingStats(cpuRes.stats),
            diagnostics: cpuRes.diagnostics,
            consoleErrors: s6.consoleErrors,
            pageErrors: s6.pageErrors,
        };
        addCheck('feedback.cpu-fallback', cpuRes.ok === true && cpuRes.stats.feedbackPassEnabled === false
            && cpuRes.stats.controller.lastDemandSource === 'cpu-fallback' && cpuRes.stats.controller.gpuFeedbackFrames === 0
            && cpuRes.stats.controller.cpuFallbackDemandFrames > 0,
            `converged=${cpuRes.ok} pass=${cpuRes.stats.feedbackPassEnabled} source=${cpuRes.stats.controller.lastDemandSource} cpuFrames=${cpuRes.stats.controller.cpuFallbackDemandFrames}`);
        await teardownScenario(s6);

        const s7 = await openScenario(browser, baseUrl, 'streaming=1&budget=8&range=query&view=default', 'range-query');
        const queryRes = await s7.page.evaluate(async () =>
        {
            const ok = await window.__vmStream.waitForConverged({ maxIterations: 120, timeoutMs: 20000 });
            const stats = window.__vmStream.getStreamingStats();
            const rangeLog = window.__vmStream.getRangeLog();
            const diag = window.__vmStream.getHud().diagnostics;

            return { ok, stats, rangeLog: rangeLog.slice(0, 120), rangeLogCount: rangeLog.length, diagnostics: diag };
        });

        report.scenarios['range-query'] = {
            converged: queryRes.ok,
            streaming: simplifyStreamingStats(queryRes.stats),
            rangeLogCount: queryRes.rangeLogCount,
            rangeLogSample: queryRes.rangeLog.slice(0, 8),
            diagnostics: queryRes.diagnostics,
            vgcResponseStatuses: [...new Set(s7.vgcResponses.map((r) => r.status))],
        };
        addCheck('range.query-mode', queryRes.ok === true && queryRes.rangeLog.length > 0
            && queryRes.rangeLog.every((e) => e.mode === 'query' && e.url.includes('?r='))
            && s7.vgcResponses.every((r) => r.status === 206),
            `requests=${queryRes.rangeLogCount} statuses=${[...new Set(s7.vgcResponses.map((r) => r.status))].join(',')} sample=${queryRes.rangeLog[0]?.url || '-'}`);
        await teardownScenario(s7);

        const s8 = await openScenario(browser, baseUrl, 'no-webgpu=1', 'no-webgpu');
        const noGpuRes = await s8.page.evaluate(() => ({
            isFallback: window.__vmStream.isFallback(),
            isReady: window.__vmStream.isReady(),
            banner: document.getElementById('banner').style.display,
            bannerTitle: document.getElementById('banner-title').textContent,
        }));

        report.scenarios['no-webgpu'] = noGpuRes;
        addCheck('no-webgpu.fallback-prompt', noGpuRes.isFallback === true && noGpuRes.banner === 'block'
            && /WebGPU 不可用/.test(noGpuRes.bannerTitle || '') && s8.consoleErrors.length === 0,
            JSON.stringify(noGpuRes));
        await teardownScenario(s8);

        const s9 = await openScenario(browser, baseUrl, 'streaming=1&asset=../../virtual-mesh/__missing__.vgm', 'missing-asset');
        const missingRes = await s9.page.evaluate(() => ({
            isFallback: window.__vmStream.isFallback(),
            banner: document.getElementById('banner').style.display,
            bannerTitle: document.getElementById('banner-title').textContent,
            diagnostics: window.__vmStream.getHud().diagnostics,
        }));

        report.scenarios['missing-asset'] = { ...missingRes, consoleErrors: s9.consoleErrors, pageErrors: s9.pageErrors };
        addCheck('missing-asset.mesh-fallback', missingRes.isFallback === true && missingRes.banner === 'block'
            && /回退/.test(missingRes.bannerTitle || '') && missingRes.diagnostics.consoleErrors.length === 0,
            `isFallback=${missingRes.isFallback} title=${missingRes.bannerTitle}`);
        await teardownScenario(s9);

        // ------------------------------------------------------------------
        // 汇总：通过率 + 报告落盘
        // ------------------------------------------------------------------
        const failed = report.checks.filter((c) => !c.pass);
        const summaryMetrics = {
            streamingDefault: {
                loadElapsedMs: info1.loadElapsedMs,
                convergedElapsedMs: conv1.hudSummary.convergedElapsedMs,
                firstConvergedMs: stats1.firstConvergedMs,
                firstFeedbackMs: stats1.firstFeedbackMs,
                firstPageInstallMs: stats1.firstPageInstallMs,
                rangeRequests: stats1.asset.range.requests,
                range206: stats1.asset.range.rangeRequests,
                rangeBytesFetched: stats1.asset.range.bytesFetched,
                bootstrapBytes: stats1.bootstrapBytes,
                totalAssetBytes: stats1.totalAssetBytes,
                decodePages: stats1.decodedPagesTotal,
                workerJobs: stats1.asset.worker.workerJobs,
                workerDecodeMsTotal: stats1.asset.worker.workerDecodeMs,
                workerDecodeMsAvg: stats1.asset.worker.averageWorkerDecodeMs,
                workerRoundTripMsAvg: stats1.asset.worker.averageRoundTripMs,
                mainThreadDecodeMs: stats1.asset.worker.mainThreadDecodeMs,
                mainThreadUnpackMs: stats1.unpackMsTotal,
                poolCapacitySlots: stats1.pool.capacitySlots,
                poolResidentSlots: stats1.pool.residentSlots,
                poolBudgetBytes: stats1.pool.budgetBytes,
                poolUsedBytes: stats1.pool.usedBytes,
                poolHitRate: stats1.pool.hitRate,
                poolHits: stats1.pool.hits,
                poolMisses: stats1.pool.misses,
                poolEvictions: stats1.pool.evictions,
                feedbackTouches: stats1.controller.feedbackTouches,
                gpuFeedbackFrames: stats1.controller.gpuFeedbackFrames,
                feedbackReadbackMs: stats1.feedbackReadbackMs,
                steadyFrameDtP50: steady1.frameDtP50,
                steadyFrameDtP95: steady1.frameDtP95,
                staticLoadMs: staticRes.info.loadElapsedMs,
                staticDecodeMs: staticRes.info.loadStats.decodeMs,
                staticUnpackMs: staticRes.info.loadStats.unpackMs,
                pixelStrongDiffRatio: compare.strongDiffRatio,
                pixelMeanAbsDiff: compare.meanAbsDiff,
                pixelCompareScreenshots: { streaming: shot1Render.entry.name, static: shotStaticRender.entry.name },
                screenshot: shot1.entry.name,
            },
            viewSwitch: {
                nearPages: nearRes.stats.controller.lastDemandPages,
                nearResident: nearRes.stats.pool.residentSlots,
                farPages: farRes.stats.controller.lastDemandPages,
                farResident: farRes.stats.pool.residentSlots,
                totalEvictionsAfterFar: farRes.stats.pool.evictions,
                evictionReasonsAfterFar: farRes.stats.pool.evictionReasons,
                cacheFastInstallsAfterBack: backRes.stats.controller.cacheFastInstalls,
                decodeCacheHitsAfterBack: backRes.stats.asset.cache.hits,
            },
            budget2mb: {
                capacitySlots: budgetRes.stats.pool.capacitySlots,
                residentSlots: budgetRes.stats.pool.residentSlots,
                evictions: budgetRes.stats.pool.evictions,
                deferredRequests: budgetRes.stats.controller.deferredRequests,
                lastUnresolved: budgetRes.stats.controller.lastUnresolvedPages,
                converged: budgetRes.stats.controller.converged,
                hitRate: budgetRes.stats.pool.hitRate,
            },
        };

        report.metrics = summaryMetrics;
        report.summary = {
            totalChecks: report.checks.length,
            passed: report.checks.length - failed.length,
            failed: failed.length,
            result: failed.length === 0 ? 'PASS' : 'FAIL',
        };
        report.meta.finishedAt = new Date().toISOString();
        writeFileSync(join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
        if (reportJsonPath)
        {
            mkdirSync(dirname(reportJsonPath), { recursive: true });
            writeFileSync(reportJsonPath, `${JSON.stringify(report.metrics, null, 2)}\n`);
        }
        log(`RESULT: ${report.summary.result} (${report.summary.passed}/${report.summary.totalChecks})`);
        log('metrics', JSON.stringify(summaryMetrics));
    }
    finally
    {
        if (browser) await browser.close().catch(() => {});
        if (vite) vite.child.kill();
    }
    if (report.summary?.failed > 0) process.exit(1);
}

main().catch((err) =>
{
    console.error(err);
    process.exit(1);
});
