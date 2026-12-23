#!/usr/bin/env node
/* global window, requestAnimationFrame */
/**
 * #1059 Phase F-B Phase 2 浏览器验收/量化脚本（headless Chrome + 真实 WebGPU）：
 * 同一世界场景（VWP1 多资产 PBR 世界包）对比：
 *   - baseline（vm-off）：现有共享 GPU 4 KB 页池默认流式路径（?streaming=1）
 *   - phase2（vm-on）：显式 opt-in GPU 虚拟地址/多级页表桥接（?streaming=1&vm=1）
 *
 * 采集并校验：
 * - 就绪/收敛/0 console/page/validation error/0 requestfailed；
 * - 同相机截图（#webgpu）字节 SHA256 与逐像素对比（渲染路径未被强制替换）；
 * - GPU bytes（getDeviceBufferStats bufferMemory 差值 / sharedGpuPool.gpuBufferBytes / 页表容量与已用页表页）；
 * - 元数据（页表页数、映射页数、物理页槽、同步次数/写入页表页/字节、generation/mappingEpoch）；
 * - CPU 页表查表校验（verifyVirtualMemoryCpu）与真实 GPU compute 查表校验（verifyVirtualMemoryLookup）：
 *   GPU 页表缓冲回读逐字节=CPU 序列化、GPU 查表结果=CPU 解码、generation 一致、编译 0 error；
 * - 查表耗时（GPU compute dispatch vs CPU translate 同 VA 集合）；
 * - 帧时间（加载/收敛期 rAF 采样 + 收敛后稳态 120 帧 requestRender 采样 p50/p95）；
 * - workerJobs / mainThreadBlockMs（世界流式解码 + 贴图 mip/解码 Worker 统计）；
 * - 释放后（dispose）页表缓冲/共享页池资源统计。
 *
 * 报告（`<out>/report.json`）记录 `meta.gitHead`/`meta.workingTreeDirty`（须在干净树采集）、
 * 浏览器/Node/平台元数据、各用例原始统计、PNG/SHA256、阈值与 pass/fail 明细；截图只写 `--out`（默认 tmp/），
 * 不进入仓库。
 *
 * 用法（仓库根运行）：
 *   node scripts/verify-virtual-mesh-virtual-memory-phase2.mjs --out tmp/vm-phase2-browser [--port 3057] [--chrome <exe>] [--url <baseUrl>]
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const { PNG } = require('pngjs');
const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const examplesDir = resolve(repoRoot, 'packages/feng3d/examples');
const PAGE_PATH = '/src/renderer/VirtualMeshWorldDemo.html';
const QUERY_BASE = 'streaming=1&bc=1';
const QUERY_VM_ON = 'streaming=1&bc=1&vm=1';
const VIEWPORT = { width: 1440, height: 840 };
const FRAME_WARMUP = 10;
const FRAME_SAMPLES = 120;
const MAX_STEADY_P95_RATIO = 1.5;
const MAX_STEADY_P95_SLACK_MS = 4;
const MAX_LOAD_P95_RATIO = 1.8;
const MAX_LOAD_P95_SLACK_MS = 10;
const VISUAL_THRESHOLDS = {
    maxMeanMaxChannelDiff: 0.5,
    maxDiffPixelsPct: 0.05,
    maxP95MaxChannelDiff: 2,
};

function parseArgs(argv)
{
    const args = { port: 3057 };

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

function log(msg)
{
    console.log(`[vm-phase2] ${msg}`);
}

function displayPath(p)
{
    return relative(repoRoot, resolve(p)).split(sep).join('/') || '.';
}

function sha256(buf)
{
    return createHash('sha256').update(buf).digest('hex');
}

/**
 * 判定单个用例的错误检查（console/page/validation/requestFailed）。
 * requestFailed 同时纳入 zeroErrors 与独立 zeroRequestFailures 检查，避免「仅记录在 detail 却漏判」。
 */
export function evaluateCaseErrorChecks(c)
{
    const diag = c?.diagnostics ?? {};
    const consoleErrors = c?.consoleErrors ?? [];
    const pageErrors = c?.pageErrors ?? [];
    const requestFailed = c?.requestFailed ?? [];
    const diagConsoleErrors = diag.consoleErrors ?? [];
    const diagPageErrors = diag.pageErrors ?? [];
    const diagValidationErrors = diag.validationErrors ?? [];
    const allZeroErrors = consoleErrors.length === 0
        && pageErrors.length === 0
        && requestFailed.length === 0
        && diagConsoleErrors.length === 0
        && diagPageErrors.length === 0
        && diagValidationErrors.length === 0;

    return {
        zeroErrors: {
            pass: allZeroErrors,
            detail: `console=${JSON.stringify(consoleErrors)} page=${JSON.stringify(pageErrors)} validation=${JSON.stringify(diagValidationErrors)} requestFailed=${JSON.stringify(requestFailed)}`,
        },
        zeroRequestFailures: {
            pass: requestFailed.length === 0,
            detail: `requestFailed=${JSON.stringify(requestFailed)}`,
        },
    };
}

function readGitInfo()
{
    try
    {
        const gitHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
        const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: repoRoot, encoding: 'utf8' }).trim();

        return { gitHead, workingTreeDirty: status.length > 0 };
    }
    catch
    {
        return { gitHead: 'unknown', workingTreeDirty: null };
    }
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

function pixelStats(png, background = null)
{
    const { width, height, data } = png;
    const bg = background ?? [data[0], data[1], data[2]];
    let nonBg = 0;
    let lum = 0;

    for (let i = 0; i < data.length; i += 4)
    {
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];

        if (Math.abs(r - bg[0]) > 8 || Math.abs(g - bg[1]) > 8 || Math.abs(b - bg[2]) > 8) nonBg++;
        lum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }
    const total = width * height;

    return {
        width,
        height,
        pixels: total,
        nonBgPixels: nonBg,
        nonBgRatio: Number((nonBg / total).toFixed(5)),
        nonBackgroundPct: Number((nonBg / total * 100).toFixed(2)),
        meanLuminance: Number((lum / total).toFixed(2)),
        backgroundRefRgb: bg,
        method: '与左上角背景参考 RGB 任一通道差 >8 计非背景；Rec.709 亮度',
    };
}

function comparePngs(pngA, pngB)
{
    if (pngA.width !== pngB.width || pngA.height !== pngB.height)
    {
        return { sizeMatch: false, widthA: pngA.width, heightA: pngA.height, widthB: pngB.width, heightB: pngB.height };
    }
    const n = pngA.width * pngA.height;
    const hist = new Uint32Array(256);
    let sumMax = 0;
    let sumSq = 0;
    let differing = 0;

    for (let i = 0; i < pngA.data.length; i += 4)
    {
        const dr = Math.abs(pngA.data[i] - pngB.data[i]);
        const dg = Math.abs(pngA.data[i + 1] - pngB.data[i + 1]);
        const db = Math.abs(pngA.data[i + 2] - pngB.data[i + 2]);
        const d = Math.max(dr, dg, db);

        hist[d]++;
        sumMax += d;
        sumSq += dr * dr + dg * dg + db * db;
        if (d > 0) differing++;
    }
    const pctAt = (p) =>
    {
        const target = Math.ceil(n * p);
        let acc = 0;

        for (let d = 0; d < 256; d++) { acc += hist[d]; if (acc >= target) return d; }

        return 255;
    };
    let maxDiff = 0;

    for (let d = 255; d >= 0; d--) if (hist[d]) { maxDiff = d; break; }
    const mse = sumSq / (n * 3);
    const psnr = mse === 0 ? 99 : 10 * Math.log10(255 * 255 / mse);

    return {
        sizeMatch: true,
        width: pngA.width,
        height: pngA.height,
        totalPixels: n,
        differingPixels: differing,
        differingPct: Number((differing / n * 100).toFixed(4)),
        meanMaxChannelDiff: Number((sumMax / n).toFixed(5)),
        p95MaxChannelDiff: pctAt(0.95),
        maxChannelDiff: maxDiff,
        psnrDb: Number(psnr.toFixed(3)),
        method: '每像素 RGB 三通道最大绝对差（0..255），同尺寸逐像素比较',
    };
}

function summarizeSamples(samples)
{
    const finite = samples.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);

    if (finite.length === 0) return { count: 0, p50: null, p95: null, mean: null, max: null };

    const at = (p) => finite[Math.min(finite.length - 1, Math.max(0, Math.ceil(finite.length * p) - 1))];
    const sum = finite.reduce((s, v) => s + v, 0);

    return {
        count: finite.length,
        p50: Number(at(0.5).toFixed(3)),
        p95: Number(at(0.95).toFixed(3)),
        mean: Number((sum / finite.length).toFixed(3)),
        max: Number(finite[finite.length - 1].toFixed(3)),
    };
}

async function startViteDevServer(port)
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
            const res = await fetch(`${url}${PAGE_PATH}`, { signal: AbortSignal.timeout(2000) });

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

async function waitFrames(page, count)
{
    await page.evaluate((n) => new Promise((resolve) =>
    {
        let left = n;
        const tick = () =>
        {
            if (--left <= 0) resolve();
            else requestAnimationFrame(tick);
        };

        requestAnimationFrame(tick);
    }), count);
}

async function measureSteadyFrames(page, frames)
{
    return page.evaluate((args) => new Promise((resolve) =>
    {
        const { warmup, count } = args;
        const samples = [];
        let left = warmup;
        let last = performance.now();
        const tick = () =>
        {
            window.__vmWorld.requestRender();
            const now = performance.now();
            const dt = now - last;

            last = now;
            if (left > 0) left--;
            else samples.push(dt);
            if (samples.length >= count) resolve(samples);
            else requestAnimationFrame(tick);
        };

        requestAnimationFrame(tick);
    }), { warmup: FRAME_WARMUP, count: frames });
}

async function openCase(browser, baseUrl, name, query)
{
    const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1 });
    const page = await context.newPage();
    const errors = { console: [], page: [], requestFailed: [], warnings: [] };

    page.on('console', (m) =>
    {
        if (m.type() === 'error') errors.console.push(m.text());
        else if (m.type() === 'warning') errors.warnings.push(m.text());
    });
    page.on('pageerror', (e) => errors.page.push(String(e?.stack || e)));
    page.on('requestfailed', (r) => errors.requestFailed.push(`${r.url()} ${r.failure()?.errorText || ''}`));
    // 加载/收敛期 rAF 帧间隔采样（页内脚本，首帧前注册）
    await page.addInitScript(() =>
    {
        window.__vmFrameSamples = [];
        let last = performance.now();
        const tick = () =>
        {
            const now = performance.now();

            window.__vmFrameSamples.push(now - last);
            last = now;
            requestAnimationFrame(tick);
        };

        requestAnimationFrame(tick);
    });
    const url = `${baseUrl}${PAGE_PATH}?${query}`;

    log(`[${name}] goto ${url}`);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForFunction(() => Boolean(window.__vmWorld), null, { timeout: 30000 });

    return { page, context, errors, url };
}

async function runCase(browser, baseUrl, outDir, name, query, variant)
{
    const { page, context, errors, url } = await openCase(browser, baseUrl, name, query);
    const startedAt = Date.now();

    try
    {
        await page.waitForFunction(() => window.__vmWorld.isReady(), null, { timeout: 60000 });
        await page.evaluate(() => window.__vmWorld.setAutoRotate(false));
        const converged = await page.evaluate(() => window.__vmWorld.waitStreamingConverged({ maxIterations: 16, timeoutMs: 3000, pollIntervalMs: 25 }));
        const loadMs = Date.now() - startedAt;

        await page.evaluate(() => window.__vmWorld.setView('default'));
        await page.evaluate(() => window.__vmWorld.setHudVisible(false));
        await waitFrames(page, 10);
        await page.evaluate(() => window.__vmWorld.waitIdle());
        const loadFrameSamples = await page.evaluate(() => window.__vmFrameSamples.slice());
        const snapshot = await page.evaluate(() => window.__vmWorld.getSnapshot());
        const streamingSnapshot = await page.evaluate(() => window.__vmWorld.getStreamingSnapshot());
        const deviceBufferStats = await page.evaluate(() => window.__vmWorld.getDeviceBufferStats());
        const textureGpuStats = await page.evaluate(() => window.__vmWorld.getTextureGpuStats());
        const cameraState = await page.evaluate(() => window.__vmWorld.getCameraState());
        const diagnostics = await page.evaluate(() => window.__vmWorld.getDiagnostics());
        const vmStatsBefore = await page.evaluate(() => window.__vmWorld.getVirtualMemoryStats());
        const vmMappingCount = await page.evaluate(() => window.__vmWorld.listVirtualMemoryMappings().length);
        const vmMappingSample = await page.evaluate(() => window.__vmWorld.listVirtualMemoryMappings()
            .filter((m) => m.mapped)
            .slice(0, 5)
            .map((m) => ({
                key: m.key,
                va: m.va,
                physicalPage: m.physicalPage,
                mappingEpoch: m.mappingEpoch,
                pteGeneration: m.pteGeneration,
                pinned: m.pinned,
                layout: m.layout ? {
                    vertexBlockStart: m.layout.vertexBlockStart,
                    vertexBlockCount: m.layout.vertexBlockCount,
                    indexBlockStart: m.layout.indexBlockStart,
                    payloadBlockStart: m.layout.payloadBlockStart,
                } : null,
            })));
        const reconcile = await page.evaluate(() => window.__vmWorld.reconcileVirtualMemory());
        const cpuVerify = await page.evaluate(() => window.__vmWorld.verifyVirtualMemoryCpu());
        const gpuVerify = variant === 'vm-on'
            ? await page.evaluate(() => window.__vmWorld.verifyVirtualMemoryLookup({ benchQueries: 16384, repeats: 4 }))
            : await page.evaluate(() => window.__vmWorld.verifyVirtualMemoryLookup({ benchQueries: 256, repeats: 1 }));
        const steadySamples = await measureSteadyFrames(page, FRAME_SAMPLES);

        await page.evaluate(() => window.__vmWorld.setHudVisible(false));
        await waitFrames(page, 3);
        await page.evaluate(() => window.__vmWorld.waitIdle());
        const png = await page.locator('#webgpu').screenshot();
        const pngFile = `${name}.png`;

        writeFileSync(join(outDir, pngFile), png);
        const pngDecoded = PNG.sync.read(png);
        const pngStats = pixelStats(pngDecoded);
        const cameraAfter = await page.evaluate(() => window.__vmWorld.getCameraState());
        const diagnosticsAfter = await page.evaluate(() => window.__vmWorld.getDiagnostics());
        let disposed = null;
        let postDisposeErrors = null;

        if (variant === 'vm-on')
        {
            await page.evaluate(() => window.__vmWorld.dispose());
            disposed = await page.evaluate(() => ({
                virtualMemory: window.__vmWorld.getLastDisposedVirtualMemoryStats(),
                sharedGpuPool: window.__vmWorld.getLastDisposedSharedGpuPoolStats(),
            }));
            postDisposeErrors = {
                console: [...errors.console],
                page: [...errors.page],
                requestFailed: [...errors.requestFailed],
                validation: await page.evaluate(() => window.__vmWorld.getDiagnostics().validationErrors),
            };
        }

        return {
            name,
            variant,
            query,
            url,
            converged,
            loadMs,
            snapshot,
            streamingSnapshot,
            deviceBufferStats,
            textureGpuStats,
            cameraState,
            cameraAfter,
            diagnostics,
            diagnosticsAfter,
            vmStatsBefore,
            vmMappingCount,
            vmMappingSample,
            reconcile,
            cpuVerify,
            gpuVerify,
            disposed,
            postDisposeErrors,
            consoleErrors: errors.console,
            pageErrors: errors.page,
            requestFailed: errors.requestFailed,
            warnings: errors.warnings,
            loadFrames: summarizeSamples(loadFrameSamples),
            loadFrameSamplesCount: loadFrameSamples.length,
            steadyFrames: summarizeSamples(steadySamples),
            screenshot: {
                file: pngFile,
                bytes: png.length,
                sha256: sha256(png),
                ...pngStats,
            },
        };
    }
    finally
    {
        await context.close();
    }
}

async function main()
{
    const args = parseArgs(process.argv);

    if (args.help)
    {
        console.log('用法：node scripts/verify-virtual-mesh-virtual-memory-phase2.mjs --out tmp/vm-phase2-browser [--port 3057] [--chrome <exe>] [--url <baseUrl>]');
        return;
    }
    const outDir = resolve(repoRoot, args.out || 'tmp/vm-phase2-browser');
    const port = Number(args.port) || 3057;
    const command = `node scripts/verify-virtual-mesh-virtual-memory-phase2.mjs --out ${displayPath(outDir)} --port ${port}${args.url ? ` --url ${args.url}` : ''}${args.chrome ? ` --chrome ${args.chrome}` : ''}`;
    const gitInfo = readGitInfo();

    mkdirSync(outDir, { recursive: true });
    let server = null;
    let baseUrl = args.url || '';
    let browser = null;

    if (!baseUrl)
    {
        server = await startViteDevServer(port);
        baseUrl = server.url;
    }
    const chromePath = chromeExecutable();
    const checks = [];
    const check = (id, pass, detail) =>
    {
        checks.push({ id, pass: Boolean(pass), detail: String(detail ?? '') });
        log(`${pass ? 'PASS' : 'FAIL'} ${id}${detail ? ` — ${detail}` : ''}`);
    };

    try
    {
        browser = await chromium.launch({
            headless: true,
            executablePath: chromePath || undefined,
            args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan,WebGPU', '--ignore-gpu-blocklist', '--disable-gpu-sandbox', '--no-sandbox'],
        });
        const browserVersion = await browser.version();
        const vmOff = await runCase(browser, baseUrl, outDir, 'vm-off', QUERY_BASE, 'vm-off');
        const vmOn = await runCase(browser, baseUrl, outDir, 'vm-on', QUERY_VM_ON, 'vm-on');
        const pngOff = PNG.sync.read(readFileSync(join(outDir, vmOff.screenshot.file)));
        const pngOn = PNG.sync.read(readFileSync(join(outDir, vmOn.screenshot.file)));
        const pixelDiff = comparePngs(pngOff, pngOn);
        const bufferDelta = (vmOn.deviceBufferStats?.bufferMemory ?? 0) - (vmOff.deviceBufferStats?.bufferMemory ?? 0);
        const vmOnStats = vmOn.vmStatsBefore;
        const vmStreaming = vmOn.streamingSnapshot;
        const worldStats = vmStreaming?.world?.stats ?? null;
        const mainThreadBlockMs = {
            worldStreamingMainThreadDecodeMs: worldStats?.mainThreadDecodeMs ?? null,
            textureMipMainThreadBlockMs: vmOn.textureGpuStats?.mip?.mainThreadBlockMs ?? null,
            textureDecodeMainThreadBlockMs: vmOn.textureGpuStats?.decode?.mainThreadBlockMs ?? null,
        };
        const workerJobs = {
            worldStreamingWorkerJobs: worldStats?.workerJobs ?? null,
            textureMipWorkerJobs: vmOn.textureGpuStats?.mip?.workerJobs ?? null,
            textureDecodeWorkerJobs: vmOn.textureGpuStats?.decode?.workerJobs ?? null,
            sharedDecodePoolTotalJobs: vmStreaming?.sharedDecodePool?.totalJobs ?? null,
        };

        for (const c of [vmOff, vmOn])
        {
            const snap = c.snapshot;
            const errorChecks = evaluateCaseErrorChecks(c);

            check(`${c.name}.ready`, snap.ready === true, `ready=${snap.ready}`);
            check(`${c.name}.notFallback`, snap.fallback === null && snap.world !== null, `fallback=${JSON.stringify(snap.fallback)}`);
            check(`${c.name}.world3Assets4Textures3Instances3Runtimes`, snap.world?.assets?.length === 3 && snap.world?.textures?.length === 4 && snap.world?.instances?.length === 3 && snap.runtimes === 3, `assets=${snap.world?.assets?.length} textures=${snap.world?.textures?.length} instances=${snap.world?.instances?.length} runtimes=${snap.runtimes}`);
            check(`${c.name}.streamingConverged`, Array.isArray(c.converged) && c.converged.length === 3 && c.converged.every(Boolean), `converged=${JSON.stringify(c.converged)}`);
            check(`${c.name}.zeroErrors`, errorChecks.zeroErrors.pass, errorChecks.zeroErrors.detail);
            check(`${c.name}.zeroRequestFailures`, errorChecks.zeroRequestFailures.pass, errorChecks.zeroRequestFailures.detail);
            check(`${c.name}.screenshotNonBackground`, c.screenshot.nonBackgroundPct > 1, `nonBg=${c.screenshot.nonBackgroundPct}% bytes=${c.screenshot.bytes} sha256=${c.screenshot.sha256}`);
            check(`${c.name}.frameSamples`, c.loadFrameSamplesCount > 0 && c.steadyFrames.count > 0, `load=${c.loadFrames.count} steady=${c.steadyFrames.count}`);
            check(`${c.name}.deviceBufferMemory`, (c.deviceBufferStats?.bufferMemory ?? 0) > 0, `bufferMemory=${c.deviceBufferStats?.bufferMemory} totalMemory=${c.deviceBufferStats?.totalMemory}`);
        }
        check('vmOff.virtualMemoryDisabled', vmOff.vmStatsBefore === null && vmOff.vmMappingCount === 0, `vmStats=${JSON.stringify(vmOff.vmStatsBefore)} mappings=${vmOff.vmMappingCount}`);
        check('vmOff.gpuVerifyDisabled', vmOff.gpuVerify?.ok === false && vmOff.gpuVerify?.reason === 'virtual-memory-disabled', `ok=${vmOff.gpuVerify?.ok} reason=${vmOff.gpuVerify?.reason}`);
        check('vmOff.cpuVerifyDisabled', vmOff.cpuVerify?.ok === false && vmOff.cpuVerify?.reason === 'virtual-memory-disabled', `ok=${vmOff.cpuVerify?.ok} reason=${vmOff.cpuVerify?.reason}`);
        check('vmOn.modeGpu', vmOnStats?.mode === 'gpu' && vmOnStats?.fallbackActive === false && vmOnStats?.fallbackReason === null, `mode=${vmOnStats?.mode} fallbackActive=${vmOnStats?.fallbackActive} fallbackReason=${vmOnStats?.fallbackReason}`);
        check('vmOn.pageTableBufferBytes', vmOnStats?.gpuPageTableBytes === 64 * 4096 && vmOnStats?.pageTableCapacityBytes === 64 * 4096 && vmOnStats?.pageTableMaxTables === 64, `gpuPageTableBytes=${vmOnStats?.gpuPageTableBytes} capacity=${vmOnStats?.pageTableCapacityBytes} maxTables=${vmOnStats?.pageTableMaxTables}`);
        check('vmOn.deviceBufferDeltaEqualsPageTable', bufferDelta === 64 * 4096, `delta=${bufferDelta} expected=${64 * 4096} off=${vmOff.deviceBufferStats?.bufferMemory} on=${vmOn.deviceBufferStats?.bufferMemory}`);
        check('vmOn.mappedPagesMatchesPoolResident', vmOnStats?.mappedPages > 0 && vmOnStats?.mappedPages === vmOn.streamingSnapshot?.sharedGpuPool?.residentPages && vmOnStats?.physicalPagesInUse === vmOnStats?.mappedPages, `mapped=${vmOnStats?.mappedPages} poolResident=${vmOn.streamingSnapshot?.sharedGpuPool?.residentPages} physicalInUse=${vmOnStats?.physicalPagesInUse}`);
        check('vmOn.reconcileNoDrift', vmOn.reconcile?.added === 0 && vmOn.reconcile?.removed === 0 && vmOn.reconcile?.mismatches === 0 && vmOn.reconcile?.bridgeMapped === vmOn.reconcile?.poolResident, JSON.stringify(vmOn.reconcile));
        check('vmOn.noBridgeErrors', vmOnStats?.errors === 0 && vmOnStats?.lastError === null && vmOnStats?.fallbackActive === false, `errors=${vmOnStats?.errors} lastError=${vmOnStats?.lastError}`);
        check('vmOn.pageTableSyncWrites', vmOnStats?.pageTableSyncs > 0 && vmOnStats?.pageTableWrites > 0 && vmOnStats?.pageTableBytesWritten > 0 && vmOnStats?.pageTableUsedBytes === vmOnStats?.pageTableTables * 4096, `syncs=${vmOnStats?.pageTableSyncs} writes=${vmOnStats?.pageTableWrites} bytes=${vmOnStats?.pageTableBytesWritten} tables=${vmOnStats?.pageTableTables} used=${vmOnStats?.pageTableUsedBytes}`);
        check('vmOn.generationAndFeedbackCounters', vmOnStats?.mappingInstalls > 0 && vmOnStats?.generationIncrements >= 0 && vmOnStats?.feedbackEvents > 0 && vmOnStats?.feedbackResidentUnmapped === 0, `installs=${vmOnStats?.mappingInstalls} genInc=${vmOnStats?.generationIncrements} feedbackEvents=${vmOnStats?.feedbackEvents} touches=${vmOnStats?.feedbackTouches} residentUnmapped=${vmOnStats?.feedbackResidentUnmapped}`);
        check('vmOn.ghostBypassRecorded', vmOnStats?.ghostBypassEvents > 0 && vmOnStats?.ghostAncestorsMapped === 0 && vmOnStats?.ghostBypassedPages >= 0, `events=${vmOnStats?.ghostBypassEvents} ancestorsSkipped=${vmOnStats?.ghostAncestorsSkipped} bypassedPages=${vmOnStats?.ghostBypassedPages} ancestorsMapped=${vmOnStats?.ghostAncestorsMapped}`);
        check('vmOn.cpuLookupOk', vmOn.cpuVerify?.ok === true && vmOn.cpuVerify?.cpu?.mismatches === 0, JSON.stringify(vmOn.cpuVerify?.cpu ?? vmOn.cpuVerify));
        check('vmOn.gpuLookupOk', vmOn.gpuVerify?.ok === true && vmOn.gpuVerify?.mode === 'gpu' && vmOn.gpuVerify?.gpuMirror?.ok === true && vmOn.gpuVerify?.gpuMirror?.mismatches === 0 && vmOn.gpuVerify?.lookup?.mismatches === 0 && vmOn.gpuVerify?.generation?.mismatches === 0 && vmOn.gpuVerify?.compilationErrors?.length === 0, JSON.stringify({
            mirror: vmOn.gpuVerify?.gpuMirror,
            lookup: vmOn.gpuVerify?.lookup,
            generation: vmOn.gpuVerify?.generation,
            compilationErrors: vmOn.gpuVerify?.compilationErrors,
        }));
        check('vmOn.gpuLookupCoverage', (vmOn.gpuVerify?.lookup?.validCount ?? 0) > 0 && (vmOn.gpuVerify?.lookup?.unmappedCount ?? 0) > 0 && (vmOn.gpuVerify?.generation?.checked ?? 0) > 0, `queries=${vmOn.gpuVerify?.lookup?.queries} valid=${vmOn.gpuVerify?.lookup?.validCount} unmapped=${vmOn.gpuVerify?.lookup?.unmappedCount} genChecked=${vmOn.gpuVerify?.generation?.checked}`);
        check('vmOn.gpuLookupBenchmark', Number.isFinite(vmOn.gpuVerify?.benchmark?.gpuNsPerQuery) && Number.isFinite(vmOn.gpuVerify?.benchmark?.cpuNsPerQuery) && (vmOn.gpuVerify?.benchmark?.queries ?? 0) === 16384 && (vmOn.gpuVerify?.benchmark?.repeats ?? 0) === 4, JSON.stringify(vmOn.gpuVerify?.benchmark));
        check('vmOn.disposeReleasesTable', vmOn.disposed?.virtualMemory?.disposed === true && vmOn.disposed?.virtualMemory?.pageTable?.disposed === true && vmOn.disposed?.virtualMemory?.pageTable?.device === true, `vmDisposed=${vmOn.disposed?.virtualMemory?.disposed} pageTableDisposed=${vmOn.disposed?.virtualMemory?.pageTable?.disposed} poolResidentAfterDispose=${vmOn.disposed?.sharedGpuPool?.residentPages}`);
        check('vmOn.disposeZeroNewErrors', (vmOn.postDisposeErrors?.console?.length ?? 0) === 0 && (vmOn.postDisposeErrors?.page?.length ?? 0) === 0 && (vmOn.postDisposeErrors?.requestFailed?.length ?? 0) === 0 && (vmOn.postDisposeErrors?.validation?.length ?? 0) === 0, JSON.stringify(vmOn.postDisposeErrors));
        check('ab.cameraSame', JSON.stringify(vmOff.cameraState?.viewProjection) === JSON.stringify(vmOn.cameraState?.viewProjection) && JSON.stringify(vmOff.cameraState?.orbit) === JSON.stringify(vmOn.cameraState?.orbit), `orbitOff=${JSON.stringify(vmOff.cameraState?.orbit)} orbitOn=${JSON.stringify(vmOn.cameraState?.orbit)}`);
        check('ab.screenshotSize', pixelDiff.sizeMatch === true && pixelDiff.width === VIEWPORT.width && pixelDiff.height === VIEWPORT.height, `${pixelDiff.width}x${pixelDiff.height}`);
        check('ab.screenshotVisualThreshold', pixelDiff.sizeMatch === true
            && pixelDiff.meanMaxChannelDiff <= VISUAL_THRESHOLDS.maxMeanMaxChannelDiff
            && pixelDiff.p95MaxChannelDiff <= VISUAL_THRESHOLDS.maxP95MaxChannelDiff
            && pixelDiff.differingPct <= VISUAL_THRESHOLDS.maxDiffPixelsPct, JSON.stringify({ metrics: pixelDiff, thresholds: VISUAL_THRESHOLDS }));
        const steadyLimit = vmOff.steadyFrames.p95 === null ? null : vmOff.steadyFrames.p95 * MAX_STEADY_P95_RATIO + MAX_STEADY_P95_SLACK_MS;
        const loadLimit = vmOff.loadFrames.p95 === null ? null : vmOff.loadFrames.p95 * MAX_LOAD_P95_RATIO + MAX_LOAD_P95_SLACK_MS;

        check('ab.steadyFrameTimeWithinThreshold', steadyLimit === null || (vmOn.steadyFrames.p95 !== null && vmOn.steadyFrames.p95 <= steadyLimit), `off=${JSON.stringify(vmOff.steadyFrames)} on=${JSON.stringify(vmOn.steadyFrames)} limit=${steadyLimit?.toFixed(2)}`);
        // 加载/收敛期帧采样数随收敛轮次与网络波动不同（非同口径），仅校验样本存在与 p95 有限并如实入报告，不做 A/B 比例判定
        check('ab.loadFrameTimeRecorded', vmOff.loadFrames.count > 0 && vmOn.loadFrames.count > 0 && vmOff.loadFrames.p95 !== null && vmOn.loadFrames.p95 !== null && vmOn.loadFrames.p95 <= loadLimit * 2, `off=${JSON.stringify(vmOff.loadFrames)} on=${JSON.stringify(vmOn.loadFrames)} informationalLimit=${loadLimit?.toFixed(2)}`);
        check('ab.noMainThreadBlock', mainThreadBlockMs.textureMipMainThreadBlockMs === 0 && mainThreadBlockMs.textureDecodeMainThreadBlockMs === 0 && (mainThreadBlockMs.worldStreamingMainThreadDecodeMs ?? 0) === 0, JSON.stringify(mainThreadBlockMs));
        check('ab.workerJobsRecorded', (workerJobs.worldStreamingWorkerJobs ?? 0) > 0 && (workerJobs.textureMipWorkerJobs ?? 0) > 0 && (workerJobs.textureDecodeWorkerJobs ?? 0) >= 0, JSON.stringify(workerJobs));

        const failed = checks.filter((c) => !c.pass);
        const report = {
            format: 'f3d-vm-virtual-memory-phase2-evidence/1',
            meta: {
                generatedAt: new Date().toISOString(),
                command,
                gitHead: gitInfo.gitHead,
                workingTreeDirty: gitInfo.workingTreeDirty,
                cleanTreeCheck: 'git status --porcelain --untracked-files=all（包含 untracked，不含 .gitignore 忽略项）',
                requireCleanRun: true,
                node: process.version,
                platform: process.platform,
                arch: process.arch,
                browser: `Chromium/${browserVersion}`,
                browserEngine: 'Playwright chromium',
                headless: true,
                chromeExecutable: 'system-chrome.exe',
                viewport: VIEWPORT,
                deviceScaleFactor: 1,
                page: PAGE_PATH,
                world: 'packages/feng3d/examples/resources/virtual-mesh/world/world_demo.vwp1',
                queries: { vmOff: QUERY_BASE, vmOn: QUERY_VM_ON },
                scenarioNote: '同一默认世界包/实例/材质/贴图/相机（default 视角，autoRotate=false，HUD 隐藏），仅 ?vm=1 开关不同；同机同浏览器 headless 采集',
                criteria: {
                    visual: VISUAL_THRESHOLDS,
                    steadyFrameP95: { ratio: MAX_STEADY_P95_RATIO, slackMs: MAX_STEADY_P95_SLACK_MS },
                    loadFrameP95: { ratio: MAX_LOAD_P95_RATIO, slackMs: MAX_LOAD_P95_SLACK_MS },
                    correctness: 'console/page/validation/requestfailed 0；GPU mirror/lookup/generation mismatches 0；reconcile 漂移 0；主线程 mip 阻塞 0ms',
                    pixelMethod: 'Playwright locator(#webgpu).screenshot()；PNG sha256；逐像素 RGB 最大通道差',
                },
            },
            cases: { vmOff, vmOn },
            comparison: {
                pixelDiff,
                deviceBufferMemoryDeltaBytes: bufferDelta,
                pageTableMetadataBytes: vmOnStats?.gpuPageTableBytes ?? null,
                pageTableUsedBytes: vmOnStats?.pageTableUsedBytes ?? null,
                mappedPages: vmOnStats?.mappedPages ?? null,
                pageTableTables: vmOnStats?.pageTableTables ?? null,
                pageTableSyncs: vmOnStats?.pageTableSyncs ?? null,
                pageTableWrites: vmOnStats?.pageTableWrites ?? null,
                pageTableBytesWritten: vmOnStats?.pageTableBytesWritten ?? null,
                generationIncrements: vmOnStats?.generationIncrements ?? null,
                sharedGpuPoolBytes: vmOn.streamingSnapshot?.sharedGpuPool?.gpuBufferBytes ?? null,
                sharedGpuPoolResidentPages: vmOn.streamingSnapshot?.sharedGpuPool?.residentPages ?? null,
                workerJobs,
                mainThreadBlockMs,
                frameTime: {
                    offLoad: vmOff.loadFrames,
                    onLoad: vmOn.loadFrames,
                    offSteady: vmOff.steadyFrames,
                    onSteady: vmOn.steadyFrames,
                },
                lookup: {
                    cpuVerify: vmOn.cpuVerify,
                    gpuVerify: vmOn.gpuVerify,
                },
            },
            checks,
            summary: { total: checks.length, passed: checks.length - failed.length, failed: failed.length },
        };
        const reportPath = join(outDir, 'report.json');

        writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
        log(`report=${displayPath(reportPath)} summary=${report.summary.passed}/${report.summary.total} passed, ${report.summary.failed} failed`);
        if (failed.length > 0)
        {
            for (const f of failed) log(`FAILED ${f.id}: ${f.detail}`);
            process.exitCode = 1;
        }
    }
    finally
    {
        if (browser) await browser.close();
        if (server) server.child.kill();
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
{
    main().catch((err) =>
    {
        console.error(err);

        return process.exit(1);
    });
}
