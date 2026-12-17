#!/usr/bin/env node
/**
 * 虚拟几何 M2 轻量基准（#1063 Phase A）：Node 22 + Playwright + 本机 Chrome/Edge headless。
 *
 * 与 #1056 的 `scripts/bench-virtual-mesh.mjs`（10M+ 完整资产 × 3 视角 × 3 次 × 300 帧）分工：
 * 本脚本面向**可入库、可重复、耗时可控（~15~30 s）**的工程化基准，使用仓库内轻量预览资产
 * `citadel_128.vgm`（2.36 MiB / 196,608 源三角形 / 3,520 簇 / 200 页）覆盖三个示例页：
 *   1. VirtualMeshDemo（运行时最小闭环：Hi-Z + Visibility Buffer 默认路径）；
 *   2. VirtualMeshMetricsDemo（冷/热缓存加载分项、视角 A 虚拟几何 rAF/CPU/submit/GPU timestamp 采样、CPU 参考校验）；
 *   3. VirtualMeshStreamingDemo（VGC1 Range 206 + Worker 解码 + 页池/淘汰/feedback 收敛后的 Range/命中/页完整性统计）。
 * 输出小 JSON + 摘要 CSV + 可选截图；阈值比较见 `scripts/check-virtual-mesh-bench.mjs`。
 *
 * 用法（先启动 dev server，或加 `--serve`）：
 *   npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3000
 *   node scripts/bench-virtual-mesh-m2.mjs --out docs/benchmarks/1063-virtual-mesh-bench.json
 *   node scripts/bench-virtual-mesh-m2.mjs --out tmp/vm-bench/bench.json --adapter swiftshader --allow-software
 * 参数：--url-base <http://127.0.0.1:3000>  --browser chrome|msedge  --adapter d3d12|swiftshader
 *       --extra-arg <flag>（可重复）  --allow-software  --serve  --chrome <路径>
 *       --warmup 30  --frames 120  --runs 1  --screenshots <目录>  --shot-prefix 1063
 *
 * 口径诚实说明：
 * - 软件 WebGPU（SwiftShader / llvmpipe）只做功能冒烟与硬门禁（0 error/非回退/资产/不变量），
 *   其耗时/帧时/GPU timestamp 不作为性能证据（JSON `environment.software=true`，比较脚本跳过性能阈值）。
 * - GPU timestamp 仅覆盖 `@feng3d/virtual-mesh` 的 `VirtualMeshShade` RenderPass，且受频率/功耗波动
 *   （#1056 记录 p50 0.217–2.140 ms），阈值只允许宽容差且跨机不判定。
 * - 不把 webgpu-virtual-mesh（VM）公开数字（5 world 0.9921 / 39.80 dB / 787 FPS）当阈值——
 *   场景/资产/口径不可比，仅作口径参考（见 docs/virtual-mesh-benchmark-thresholds.md）。
 *
 * 许可：feng3d 原创（MIT）；指标口径沿用 #1056，不复制 VM 代码。
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isSoftwareAdapter as isSoftwareAdapterShared } from './virtual-mesh-software-adapter.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const { PNG } = require('pngjs');

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ASSET_REL = 'packages/feng3d/examples/resources/virtual-mesh/citadel_128.vgm';
const ASSET_SHA256 = '7c937be174eb659449032be0dd930bdb63c210148eaf7f83332fc12395e12646';
const EXPECTED_ASSET_BYTES = 2470327;

function parseArgs(argv)
{
    const out = { extraArgs: [] };

    for (let i = 0; i < argv.length; i++)
    {
        const key = argv[i];

        if (!key.startsWith('--')) continue;
        const name = key.slice(2);
        const next = argv[i + 1];

        if (name === 'extra-arg')
        {
            if (next) out.extraArgs.push(next);
            i++;
        }
        else if (next === undefined || next.startsWith('--'))
        {
            out[name] = true;
        }
        else
        {
            out[name] = next;
            i++;
        }
    }

    return out;
}

const args = parseArgs(process.argv.slice(2));
const urlBase = String(args['url-base'] || 'http://127.0.0.1:3000').replace(/\/$/, '');
const outArg = String(args.out || 'tmp/vm-bench/1063-virtual-mesh-bench.json');
const outIsJson = outArg.endsWith('.json');
const outDir = resolve(outIsJson ? dirname(outArg) : outArg);
const jsonPath = resolve(outIsJson ? outArg : join(outArg, '1063-virtual-mesh-bench.json'));
const csvPath = jsonPath.replace(/\.json$/, '.csv');
const screenshotDir = args.screenshots ? resolve(String(args.screenshots)) : null;
const shotPrefix = String(args['shot-prefix'] || '1063');
const browserChoice = String(args.browser || 'chrome');
const adapter = args.adapter ? String(args.adapter) : null;
const allowSoftware = Boolean(args['allow-software']);
const serve = Boolean(args.serve);
const warmupFrames = Number(args.warmup ?? 30);
const sampleFrames = Number(args.frames ?? 120);
const runs = Number(args.runs ?? 1);

mkdirSync(outDir, { recursive: true });
if (screenshotDir) mkdirSync(screenshotDir, { recursive: true });

const logLines = [];
function log(...parts)
{
    const line = parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ');

    logLines.push(line);
    console.log(line);
}

function withTimeout(promise, ms, label)
{
    return Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(`TIMEOUT ${label} (${ms} ms)`)), ms)),
    ]);
}

function round(n, digits = 2)
{
    return Number.isFinite(n) ? Number(n.toFixed(digits)) : null;
}

function imageStats(png)
{
    let lit = 0;
    let bright = 0;
    let sum = 0;
    const total = png.width * png.height;

    for (let i = 0; i < png.data.length; i += 4)
    {
        const s = png.data[i] + png.data[i + 1] + png.data[i + 2];

        if (s > 50) lit++;
        if (s > 160) bright++;
        sum += s;
    }

    return {
        width: png.width,
        height: png.height,
        litPixels: lit,
        litRatio: round(lit / total, 4),
        brightPixels: bright,
        avgRgbSum: round(sum / total, 2),
    };
}

const browserPathCandidates = browserChoice === 'msedge'
    ? [
        args.chrome,
        process.env.MSEDGE_PATH,
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        '/usr/bin/microsoft-edge',
        '/usr/bin/microsoft-edge-stable',
    ]
    : [
        args.chrome,
        process.env.CHROME_PATH,
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        '/usr/bin/google-chrome',
        '/usr/bin/google-chrome-stable',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
    ];
const browserPath = browserPathCandidates.filter(Boolean).find((p) => existsSync(p));
if (!browserPath) throw new Error(`找不到浏览器可执行文件（browser=${browserChoice}）；可用 --chrome <path> 或环境变量指定`);

const extraArgs = args.extraArgs.slice();
if (adapter === 'swiftshader') extraArgs.push('--use-webgpu-adapter=swiftshader');
else if (adapter === 'd3d12') extraArgs.push('--use-webgpu-adapter=d3d12');

const launchArgs = [
    '--enable-unsafe-webgpu',
    '--ignore-gpu-blocklist',
    '--enable-unsafe-swiftshader',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    ...extraArgs,
];

function isSoftwareAdapter(adapterInfo, isFallbackAdapter = false)
{
    // #1063 Phase B：与 e2e 共用收窄后的判据（去掉裸 `google`，结合 isFallbackAdapter）
    return isSoftwareAdapterShared(adapterInfo, { isFallbackAdapter: isFallbackAdapter === true });
}

function gitInfo()
{
    try
    {
        const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
        const status = execFileSync('git', ['status', '--porcelain'], { cwd: REPO_ROOT, encoding: 'utf8' });
        const dirty = status.trim().length > 0;

        return { gitHeadAtRun: head, workingTreeDirtyAtRun: dirty };
    }
    catch
    {
        return { gitHeadAtRun: null, workingTreeDirtyAtRun: null };
    }
}

// ---------------------------------------------------------------------------
// 可选：脚本内启动 Vite dev server
// ---------------------------------------------------------------------------
let serverProcess = null;

async function waitForServer(targetUrl, timeoutMs = 60000)
{
    const t0 = Date.now();

    while (Date.now() - t0 < timeoutMs)
    {
        try
        {
            const res = await fetch(targetUrl);

            if (res.ok) return;
        }
        catch
        {
            // server 尚未就绪
        }
        await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`dev server 未在 ${timeoutMs} ms 内就绪：${targetUrl}`);
}

if (serve)
{
    serverProcess = spawn('npm', ['run', 'dev', '--workspace', 'feng3d-examples', '--', '--host', '127.0.0.1', '--port', '3000', '--strictPort'], {
        cwd: REPO_ROOT,
        shell: true,
        stdio: 'ignore',
    });
    await waitForServer(`${urlBase}/index.html`);
}

const report = {
    format: 'feng3d-vm-bench-m2/1',
    issue: '#1063',
    meta: {
        script: 'scripts/bench-virtual-mesh-m2.mjs',
        startedAt: new Date().toISOString(),
        command: `node scripts/bench-virtual-mesh-m2.mjs ${process.argv.slice(2).join(' ')}`.trim(),
        ...gitInfo(),
    },
    environment: {
        node: process.version,
        platform: process.platform,
        release: os.release(),
        arch: process.arch,
        cpu: os.cpus()[0]?.model ?? null,
        cpuCount: os.cpus().length,
        totalMemMb: Math.round(os.totalmem() / 1048576),
        browser: null,
        viewport: { width: 1440, height: 840, dpr: 1 },
        adapterInfo: null,
        software: null,
        hasTimestampQuery: null,
        launchArgs,
    },
    asset: null,
    protocol: {
        warmupFrames,
        sampleFrames,
        runs,
        view: 'A',
        mode: 'virtual',
        note: '帧时采样口径同 #1056（nearest-rank percentile；GPU timestamp 仅 VirtualMeshShade RenderPass）',
    },
    pages: {},
    metrics: {},
    checks: [],
};

const checks = [];
function addCheck(name, pass, detail)
{
    checks.push({ name, pass: Boolean(pass), detail: detail === undefined ? null : detail });
    log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? ` :: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
}

// 资产元数据（硬门禁：仓库内预览资产字节/sha256 固定）
const assetBytes = readFileSync(resolve(REPO_ROOT, ASSET_REL));
const assetSha256 = createHash('sha256').update(assetBytes).digest('hex');

report.asset = {
    file: ASSET_REL,
    bytes: assetBytes.length,
    sha256: assetSha256,
    expectedSha256: ASSET_SHA256,
    expectedBytes: EXPECTED_ASSET_BYTES,
    matches: assetSha256 === ASSET_SHA256 && assetBytes.length === EXPECTED_ASSET_BYTES,
};
addCheck('asset.citadel128.sha256', report.asset.matches, `sha256=${assetSha256} bytes=${assetBytes.length}`);

const browser = await chromium.launch({ headless: true, executablePath: browserPath, args: launchArgs });
report.environment.browser = { name: browserChoice, version: browser.version(), executablePath: basename(browserPath) };

const NOISE_SOFTWARE = /device|gpu|instance dropped/i;

function cleanErrorLines(lines, software)
{
    if (!software) return lines.slice();

    return lines.filter((line) => !NOISE_SOFTWARE.test(line));
}

/** 新建带错误监听的 page */
async function newTrackedPage(context)
{
    const page = await context.newPage();
    const errors = { pageErrors: [], consoleErrors: [] };

    page.on('pageerror', (e) => errors.pageErrors.push(`pageerror: ${e.message}`));
    page.on('console', (m) =>
    {
        if (m.type() === 'error') errors.consoleErrors.push(`console: ${m.text()}`);
    });

    return { page, errors };
}

/** 打开页面并等待就绪/首帧/收敛，返回墙钟与页面快照 */
async function loadPage(page, api, url)
{
    const t0 = Date.now();

    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await withTimeout(page.waitForFunction((name) =>
    {
        const a = globalThis[name];

        return Boolean(a) && (a.isReady?.() === true || a.isFallback?.() === true);
    }, api, { timeout: 120000 }), 130000, `ready ${api}`);

    const fallback = await page.evaluate((name) => Boolean(globalThis[name].isFallback?.()), api);

    if (!fallback)
    {
        await withTimeout(page.waitForFunction((name) =>
        {
            const a = globalThis[name];
            const hud = a.getHud?.();

            return !hud || !hud.renderedFrames || hud.renderedFrames > 0;
        }, api, { timeout: 60000 }), 65000, `first frame ${api}`);

        await page.evaluate(async (name) =>
        {
            const a = globalThis[name];

            if (typeof a.waitForConverged === 'function') await a.waitForConverged({ timeoutMs: 60000 }).catch(() => false);
            if (typeof a.waitIdle === 'function') await a.waitIdle().catch(() => {});
        }, api);
    }
    const wallMs = Date.now() - t0;

    await page.evaluate(() =>
    {
        if (!globalThis.document.getElementById('__vm_bench_hide_panels'))
        {
            const style = globalThis.document.createElement('style');

            style.id = '__vm_bench_hide_panels';
            style.textContent = '.panel, #banner, #progress { display: none !important; }';
            globalThis.document.head.appendChild(style);
        }
    }).catch(() => {});
    await page.evaluate(() => new Promise((resolve) => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(() => resolve())))).catch(() => {});

    return { wallMs, fallback };
}

async function captureShots(page, name)
{
    if (!screenshotDir) return { canvas: null, hud: null };

    // 隐藏面板后的画布截图（与 e2e 基线同口径）
    const canvasBuf = await page.screenshot({ type: 'png', animations: 'disabled' });
    const canvasFile = `${shotPrefix}-${name}-canvas.png`;
    writeFileSync(join(screenshotDir, canvasFile), canvasBuf);
    const canvasStats = imageStats(PNG.sync.read(canvasBuf));

    // HUD 可见的全页截图：移除隐藏样式后再截
    await page.evaluate(() =>
    {
        globalThis.document.getElementById('__vm_bench_hide_panels')?.remove();
    });
    await page.waitForTimeout(150);
    const hudBuf = await page.screenshot({ type: 'png', animations: 'disabled' });
    const hudFile = `${shotPrefix}-${name}-hud.png`;
    writeFileSync(join(screenshotDir, hudFile), hudBuf);
    const hudStats = imageStats(PNG.sync.read(hudBuf));

    return { canvas: { file: canvasFile, ...canvasStats }, hud: { file: hudFile, ...hudStats } };
}

function summarizeDiagnostics(snapshot)
{
    return {
        consoleErrors: snapshot.consoleErrors ?? [],
        pageErrors: snapshot.pageErrors ?? [],
        validationErrors: snapshot.validationErrors ?? [],
    };
}

function errorsClean(diag, software)
{
    return cleanErrorLines(diag.consoleErrors ?? [], software).length === 0
        && cleanErrorLines(diag.pageErrors ?? [], software).length === 0
        && cleanErrorLines(diag.validationErrors ?? [], software).length === 0;
}

// ---------------------------------------------------------------------------
// 1) 冷缓存加载：三个示例页（独立 context + CDP 禁用缓存）
// ---------------------------------------------------------------------------
let adapterInfo = null;
let software;

async function coldContext()
{
    const context = await browser.newContext({ viewport: { width: 1440, height: 840 }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);

    await cdp.send('Network.enable');
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });

    return context;
}

// 1.1 VirtualMeshDemo
{
    const context = await coldContext();
    const { page, errors } = await newTrackedPage(context);
    const { wallMs, fallback } = await loadPage(page, '__vm', `${urlBase}/src/renderer/VirtualMeshDemo.html`);
    const snap = await page.evaluate(async () =>
    {
        const a = globalThis.__vm;
        const info = a.getInfo?.() ?? {};
        const diag = a.getDiagnostics?.() ?? { consoleErrors: [], pageErrors: [], validationErrors: [] };
        const gpuStats = await a.readGpuStats().catch((e) => ({ error: String(e) }));
        const verify = await a.verifyCpuReference().catch((e) => ({ error: String(e), pass: false }));
        const hud = a.getHud?.() ?? {};

        return {
            info,
            diag,
            gpuStats,
            verify,
            hud: { renderedFrames: hud.renderedFrames ?? null, submitCount: hud.submitCount ?? null },
            assetUrl: info.assetUrl,
            adapterInfo: info.adapterInfo,
        };
    });
    const shots = await captureShots(page, 'VirtualMeshDemo');
    adapterInfo = snap.adapterInfo ?? adapterInfo;
    software = isSoftwareAdapter(adapterInfo);
    const diag = summarizeDiagnostics({ ...snap.diag, consoleErrors: [...(snap.diag.consoleErrors ?? []), ...errors.consoleErrors], pageErrors: [...(snap.diag.pageErrors ?? []), ...errors.pageErrors] });

    report.pages.VirtualMeshDemo = {
        url: '/src/renderer/VirtualMeshDemo.html',
        coldLoadWallMs: wallMs,
        ready: snap.info ? true : false,
        fallback,
        assetUrl: snap.assetUrl,
        adapterInfo: snap.adapterInfo,
        renderedFrames: snap.hud.renderedFrames,
        submitCount: snap.hud.submitCount,
        gpuStats: snap.gpuStats,
        verify: snap.verify,
        diagnostics: diag,
        screenshots: shots,
    };
    report.metrics['VirtualMeshDemo.loadMs'] = round(wallMs, 1);
    report.metrics['VirtualMeshDemo.submitCount'] = snap.hud.submitCount;

    addCheck('demo.ready', !fallback, `wall=${wallMs}ms`);
    addCheck('demo.errors', errorsClean(diag, software), `console=${diag.consoleErrors.length} page=${diag.pageErrors.length} validation=${diag.validationErrors.length}`);
    addCheck('demo.verify', snap.verify?.pass === true && snap.verify?.parentChildConflicts === 0,
        snap.verify?.error ?? `gpu=${snap.verify?.gpuSelected} cpu=${snap.verify?.cpuSelected} conflicts=${snap.verify?.parentChildConflicts}`);
    addCheck('demo.visible-triangles', (snap.gpuStats?.visibleTriangles ?? 0) > 0, `visibleTriangles=${snap.gpuStats?.visibleTriangles}`);
    addCheck('demo.screenshot-lit', !shots.canvas || shots.canvas.litPixels >= 20000, shots.canvas ? `lit=${shots.canvas.litPixels}` : 'screenshots off');
    await context.close().catch(() => {});
    log(`demo cold load: ${wallMs} ms, visibleTriangles=${snap.gpuStats?.visibleTriangles}, adapterInfo=${adapterInfo}`);
}

// 1.2 VirtualMeshMetricsDemo（冷加载 + 采样 + 预热/热缓存）
{
    const context = await coldContext();
    const { page, errors } = await newTrackedPage(context);
    const { wallMs, fallback } = await loadPage(page, '__vmMetrics', `${urlBase}/src/renderer/VirtualMeshMetricsDemo.html`);
    const snap = await page.evaluate(async () =>
    {
        const a = globalThis.__vmMetrics;
        const info = a.getInfo?.() ?? {};
        const diag = a.getDiagnostics?.() ?? { consoleErrors: [], pageErrors: [], validationErrors: [] };
        const loadInfo = a.getLoadInfo?.() ?? null;

        a.setMode('virtual');
        a.setView('A');
        a.setDebugMode('shaded');
        a.setAutoRotate(false);
        a.setContinuousRender(false);
        await a.waitIdle();
        const gpuStats = await a.readGpuStats();
        const verify = await a.verifyCpuReference();

        return {
            info,
            diag,
            loadInfo,
            gpuStats,
            verify,
            assetUrl: info.assetUrl,
            adapterInfo: info.adapterInfo,
            hasTimestampQuery: info.hasTimestampQuery === true,
        };
    });

    const sampling = await withTimeout(page.evaluate(async (o) =>
    {
        const a = globalThis.__vmMetrics;
        const result = await a.runSampling(o);

        return { ...result, samples: undefined };
    }, { view: 'A', mode: 'virtual', warmupFrames, sampleFrames }), Math.max(90000, sampleFrames * 200), 'sampling metrics');

    const shots = await captureShots(page, 'VirtualMeshMetricsDemo');
    adapterInfo = adapterInfo ?? snap.adapterInfo;
    software = software ?? isSoftwareAdapter(adapterInfo);
    const diag = summarizeDiagnostics({ ...snap.diag, consoleErrors: [...(snap.diag.consoleErrors ?? []), ...errors.consoleErrors], pageErrors: [...(snap.diag.pageErrors ?? []), ...errors.pageErrors] });

    report.environment.adapterInfo = adapterInfo;
    report.environment.software = software;
    report.environment.hasTimestampQuery = snap.hasTimestampQuery;
    if (software && !allowSoftware)
    {
        addCheck('environment.hardware-gpu', false, `检测到软件 WebGPU 适配器（adapterInfo=${adapterInfo}）；性能基准需真实 GPU，或加 --allow-software 仅做功能冒烟`);
    }

    // 采样摘要（去掉逐帧原始数组，JSON 保持小型）
    const summary = sampling.summary ?? {};
    report.pages.VirtualMeshMetricsDemo = {
        url: '/src/renderer/VirtualMeshMetricsDemo.html',
        coldLoadWallMs: wallMs,
        fallback,
        assetUrl: snap.assetUrl,
        adapterInfo: snap.adapterInfo,
        hasTimestampQuery: snap.hasTimestampQuery,
        loadInfo: snap.loadInfo,
        gpuStats: snap.gpuStats,
        verify: snap.verify,
        sampling: {
            view: sampling.view,
            mode: sampling.mode,
            warmupFrames: sampling.warmupFrames,
            sampleFrames: sampling.sampleFrames,
            renderedDuringWarmup: sampling.renderedDuringWarmup,
            renderedDuringSample: sampling.renderedDuringSample,
            submitDelta: sampling.submitDelta,
            summary,
        },
        diagnostics: diag,
        screenshots: shots,
    };

    const ls = snap.loadInfo?.loadStats ?? {};
    report.metrics['VirtualMeshMetricsDemo.loadMs'] = round(wallMs, 1);
    report.metrics['VirtualMeshMetricsDemo.pipelineTotalMs'] = round(snap.loadInfo?.pipelineTotalMs ?? 0, 1);
    report.metrics['VirtualMeshMetricsDemo.coldFetchMs'] = round(ls.fetchMs ?? 0, 1);
    report.metrics['VirtualMeshMetricsDemo.initToFirstFrameMs'] = round(snap.loadInfo?.initToFirstFrameMs ?? 0, 1);
    report.metrics['VirtualMeshMetricsDemo.rafP50Ms'] = round(summary.rafMs?.p50 ?? 0, 2);
    report.metrics['VirtualMeshMetricsDemo.rafP95Ms'] = round(summary.rafMs?.p95 ?? 0, 2);
    report.metrics['VirtualMeshMetricsDemo.fpsP50'] = round(summary.rafMs?.fpsP50 ?? 0, 1);
    report.metrics['VirtualMeshMetricsDemo.cpuFrameP50Ms'] = round(summary.cpuFrameMs?.p50 ?? 0, 2);
    report.metrics['VirtualMeshMetricsDemo.submitP50Ms'] = round(summary.submitMs?.p50 ?? 0, 2);
    report.metrics['VirtualMeshMetricsDemo.gpuP50Ms'] = summary.gpuMs?.available ? round(summary.gpuMs.p50 ?? 0, 3) : null;
    report.metrics['VirtualMeshMetricsDemo.gpuP95Ms'] = summary.gpuMs?.available ? round(summary.gpuMs.p95 ?? 0, 3) : null;

    addCheck('metrics.ready', !fallback, `wall=${wallMs}ms`);
    addCheck('metrics.errors', errorsClean(diag, software), `console=${diag.consoleErrors.length} page=${diag.pageErrors.length} validation=${diag.validationErrors.length}`);
    addCheck('metrics.asset-source-triangles', ls.sourceTriangles === 196608, `sourceTriangles=${ls.sourceTriangles} clusters=${ls.totalClusters} pages=${ls.totalPages}`);
    addCheck('metrics.asset-clusters', ls.totalClusters === 3520, `totalClusters=${ls.totalClusters}`);
    addCheck('metrics.asset-pages', ls.totalPages === 200, `totalPages=${ls.totalPages}`);
    addCheck('metrics.verify', snap.verify?.pass === true && snap.verify?.parentChildConflicts === 0,
        `gpu=${snap.verify?.gpuSelected} cpu=${snap.verify?.cpuSelected} missing=${snap.verify?.missing} extra=${snap.verify?.extra} conflicts=${snap.verify?.parentChildConflicts}`);
    addCheck('metrics.gpu-visible-triangles', (snap.gpuStats?.visibleTriangles ?? 0) > 0, `visibleTriangles=${snap.gpuStats?.visibleTriangles}`);
    addCheck('metrics.sample-rendered', sampling.renderedDuringSample >= sampleFrames && sampling.submitDelta >= sampleFrames,
        `rendered=${sampling.renderedDuringSample}/${sampleFrames} submitDelta=${sampling.submitDelta}`);
    if (snap.hasTimestampQuery)
    {
        addCheck('metrics.gpu-timestamp', summary.gpuMs?.available === true && (summary.gpuMs?.count ?? 0) > 0,
            `samples=${summary.gpuMs?.count ?? 0} p50=${summary.gpuMs?.p50 ?? 'N/A'}`);
    }
    addCheck('metrics.screenshot-lit', !shots.canvas || shots.canvas.litPixels >= 20000, shots.canvas ? `lit=${shots.canvas.litPixels}` : 'screenshots off');
    await context.close().catch(() => {});
    log(`metrics cold load: ${wallMs} ms, pipeline=${snap.loadInfo?.pipelineTotalMs} ms, rafP50=${summary.rafMs?.p50} ms, gpuP50=${summary.gpuMs?.available ? summary.gpuMs?.p50 : 'N/A'}`);
}

// 1.3 VirtualMeshStreamingDemo（Range + Worker + 页池/反馈收敛后统计）
{
    const context = await coldContext();
    const { page, errors } = await newTrackedPage(context);
    const { wallMs, fallback } = await loadPage(page, '__vmStream', `${urlBase}/src/renderer/VirtualMeshStreamingDemo.html`);
    const snap = await page.evaluate(async () =>
    {
        const a = globalThis.__vmStream;
        const info = a.getInfo?.() ?? {};
        const hud = a.getHud?.() ?? {};
        const streaming = a.getStreamingStats?.() ?? null;
        const rangeLog = a.getRangeLog?.() ?? [];
        const verify = await a.verifyCpuReference().catch((e) => ({ error: String(e), pass: false }));

        return {
            info,
            streaming,
            rangeLogCount: rangeLog.length,
            verify,
            diagnostics: hud.diagnostics ?? { consoleErrors: [], pageErrors: [], validationErrors: [] },
            assetUrl: info.assetUrl,
            adapterInfo: info.adapterInfo,
            renderedFrames: hud.renderedFrames ?? null,
            submitCount: hud.submitCount ?? null,
        };
    });
    const shots = await captureShots(page, 'VirtualMeshStreamingDemo');
    adapterInfo = adapterInfo ?? snap.adapterInfo;
    software = software ?? isSoftwareAdapter(adapterInfo);
    const diag = summarizeDiagnostics({ ...snap.diagnostics, consoleErrors: [...(snap.diagnostics.consoleErrors ?? []), ...errors.consoleErrors], pageErrors: [...(snap.diagnostics.pageErrors ?? []), ...errors.pageErrors] });
    const s = snap.streaming;

    report.pages.VirtualMeshStreamingDemo = {
        url: '/src/renderer/VirtualMeshStreamingDemo.html',
        coldLoadWallMs: wallMs,
        fallback,
        assetUrl: snap.assetUrl,
        adapterInfo: snap.adapterInfo,
        loadElapsedMs: snap.info.loadElapsedMs ?? null,
        firstConvergedMs: s?.firstConvergedMs ?? null,
        rangeLogCount: snap.rangeLogCount,
        renderedFrames: snap.renderedFrames,
        submitCount: snap.submitCount,
        streaming: s,
        verify: snap.verify,
        diagnostics: diag,
        screenshots: shots,
    };

    report.metrics['VirtualMeshStreamingDemo.loadMs'] = round(wallMs, 1);
    report.metrics['VirtualMeshStreamingDemo.loadElapsedMs'] = round(snap.info.loadElapsedMs ?? 0, 1);
    report.metrics['VirtualMeshStreamingDemo.firstConvergedMs'] = round(s?.firstConvergedMs ?? 0, 1);
    report.metrics['VirtualMeshStreamingDemo.bootstrapMs'] = round(s?.bootstrapMs ?? 0, 1);
    report.metrics['VirtualMeshStreamingDemo.rangeRequestsTotal'] = s?.rangeRequestsTotal ?? null;
    report.metrics['VirtualMeshStreamingDemo.rangeBytesFetched'] = s?.rangeBytesFetched ?? null;
    report.metrics['VirtualMeshStreamingDemo.workerDecodeMs'] = round(s?.asset?.worker?.workerDecodeMs ?? 0, 1);
    report.metrics['VirtualMeshStreamingDemo.sliceDecodeMs'] = round(s?.asset?.sliceDecodeMs ?? 0, 1);
    report.metrics['VirtualMeshStreamingDemo.decodedPages'] = s?.integrity?.pagesDecoded ?? null;
    report.metrics['VirtualMeshStreamingDemo.workerJobs'] = s?.asset?.worker?.totalJobs ?? null;

    addCheck('streaming.ready', !fallback, `wall=${wallMs}ms`);
    addCheck('streaming.errors', errorsClean(diag, software), `console=${diag.consoleErrors.length} page=${diag.pageErrors.length} validation=${diag.validationErrors.length}`);
    addCheck('streaming.active-and-kind', s?.active === true && s?.assetKind === 'vgc-streaming', `active=${s?.active} kind=${s?.assetKind} fallback=${s?.fallback?.reason ?? ''}`);
    addCheck('streaming.converged', s?.controller?.converged === true, `converged=${s?.controller?.converged} unresolved=${s?.controller?.lastUnresolvedPages} source=${s?.controller?.lastDemandSource}`);
    addCheck('streaming.integrity-pages', s?.integrity?.pages === 200 && (s?.integrity?.pagesDecoded ?? 0) > 0 && s?.integrity?.pagesCrcVerified === s?.integrity?.pagesDecoded,
        `pages=${s?.integrity?.pages} decoded=${s?.integrity?.pagesDecoded} crc=${s?.integrity?.pagesCrcVerified} slicesCrc=${s?.integrity?.slicesCrcVerified}/${s?.integrity?.slices}`);
    addCheck('streaming.range-206', s?.asset?.range?.fullResponses === 0 && (s?.rangeRequestsTotal ?? 0) >= 3 && (s?.rangeBytesFetched ?? 0) > 0,
        `requests=${s?.rangeRequestsTotal} bytes=${s?.rangeBytesFetched} fullResponses=${s?.asset?.range?.fullResponses}`);
    addCheck('streaming.slice-no-full-fallback', s?.asset?.slices?.fullFallbacks === 0, `fullFallbacks=${s?.asset?.slices?.fullFallbacks} sliceRequests=${s?.asset?.slices?.sliceRequests}`);
    addCheck('streaming.worker-mode', s?.workerMode === 'worker' && s?.asset?.worker?.mode === 'worker', `workerMode=${s?.workerMode} assetWorkerMode=${s?.asset?.worker?.mode} workers=${s?.workerCount}`);
    addCheck('streaming.unpack-mismatch', s?.unpackMismatchCount === 0, `unpackMismatchCount=${s?.unpackMismatchCount}`);
    addCheck('streaming.verify', snap.verify?.pass === true && snap.verify?.parentChildConflicts === 0,
        snap.verify?.error ?? `gpu=${snap.verify?.gpuSelected} cpu=${snap.verify?.cpuSelected} conflicts=${snap.verify?.parentChildConflicts}`);
    addCheck('streaming.screenshot-lit', !shots.canvas || shots.canvas.litPixels >= 20000, shots.canvas ? `lit=${shots.canvas.litPixels}` : 'screenshots off');
    await context.close().catch(() => {});
    log(`streaming cold load: ${wallMs} ms, loadElapsed=${snap.info.loadElapsedMs} ms, converged=${s?.controller?.converged}, rangeRequests=${s?.rangeRequestsTotal}, bytes=${s?.rangeBytesFetched}, decodedPages=${s?.integrity?.pagesDecoded}`);
}

// ---------------------------------------------------------------------------
// 2) 热缓存加载（VirtualMeshMetricsDemo ?assetCache=1：Cache Storage fill → warm）
// ---------------------------------------------------------------------------
try
{
    const warmContext = await browser.newContext({ viewport: { width: 1440, height: 840 }, deviceScaleFactor: 1 });
    const warmUrl = `${urlBase}/src/renderer/VirtualMeshMetricsDemo.html?assetCache=1`;

    const { page: fillPage } = await newTrackedPage(warmContext);
    await loadPage(fillPage, '__vmMetrics', warmUrl);
    const fill = await fillPage.evaluate(() => globalThis.__vmMetrics.getLoadInfo());
    await fillPage.close().catch(() => {});

    const { page: warmPage } = await newTrackedPage(warmContext);
    const warmReload = await loadPage(warmPage, '__vmMetrics', warmUrl);
    const warm = await warmPage.evaluate(() => globalThis.__vmMetrics.getLoadInfo());
    await warmPage.close().catch(() => {});
    await warmContext.close().catch(() => {});

    report.pages.VirtualMeshMetricsDemo.warmCache = {
        url: '/src/renderer/VirtualMeshMetricsDemo.html?assetCache=1',
        cacheFill: {
            wallMs: null,
            fetchMs: round(fill.loadStats?.fetchMs ?? 0, 1),
            assetCache: fill.assetCache,
        },
        warm: {
            wallMs: warmReload.wallMs,
            fetchMs: round(warm.loadStats?.fetchMs ?? 0, 1),
            assetCache: warm.assetCache,
        },
    };
    report.metrics['VirtualMeshMetricsDemo.cacheFillFetchMs'] = round(fill.loadStats?.fetchMs ?? 0, 1);
    report.metrics['VirtualMeshMetricsDemo.warmFetchMs'] = round(warm.loadStats?.fetchMs ?? 0, 1);
    report.metrics['VirtualMeshMetricsDemo.warmLoadMs'] = round(warmReload.wallMs, 1);

    addCheck('warmcache.put', fill.assetCache?.enabled === true && fill.assetCache?.putMs > 0,
        `enabled=${fill.assetCache?.enabled} putMs=${fill.assetCache?.putMs} error=${fill.assetCache?.error}`);
    addCheck('warmcache.hit', warm.assetCache?.enabled === true && warm.assetCache?.hit === true,
        `hit=${warm.assetCache?.hit} cacheReadMs=${warm.assetCache?.cacheReadMs} warmFetchMs=${round(warm.loadStats?.fetchMs ?? 0, 1)} fillFetchMs=${round(fill.loadStats?.fetchMs ?? 0, 1)}`);
    log(`warm cache: fillFetch=${round(fill.loadStats?.fetchMs ?? 0, 1)} ms -> warmFetch=${round(warm.loadStats?.fetchMs ?? 0, 1)} ms, hit=${warm.assetCache?.hit}, warmWall=${warmReload.wallMs} ms`);
}
catch (e)
{
    addCheck('warmcache.measure', false, String(e));
    log('WARN warm cache measurement failed:', String(e));
}

await browser.close().catch(() => {});
if (serverProcess) serverProcess.kill();

// ---------------------------------------------------------------------------
// 3) 汇总与写盘
// ---------------------------------------------------------------------------
report.meta.finishedAt = new Date().toISOString();
report.checks = checks;
const failed = checks.filter((c) => !c.pass);

report.summary = {
    passed: checks.length - failed.length,
    total: checks.length,
    result: failed.length === 0 ? 'PASS' : 'FAIL',
    software: software === true,
    perfComparable: software !== true,
};

writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`);

const csvRows = [];
for (const [key, value] of Object.entries(report.metrics))
{
    const [scope, metric] = key.split('.');
    csvRows.push([scope, metric, value === null || value === undefined ? '' : value, '']);
}
writeFileSync(csvPath, `${['scope,metric,value,note', ...csvRows.map((r) => r.join(','))].join('\n')}\n`);

writeFileSync(jsonPath.replace(/\.json$/, '-run.log'), `${logLines.join('\n')}\n`);

log(`RESULT: ${report.summary.result} (${report.summary.passed}/${report.summary.total} checks), json=${jsonPath}`);
process.exitCode = failed.length === 0 ? 0 : 1;
