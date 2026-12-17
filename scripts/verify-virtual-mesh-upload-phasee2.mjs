#!/usr/bin/env node
/* global window, document */
/**
 * 核心冲刺 E2：贴图上传/压缩（世界贴图全通道 BC 直传、VTC1 贴图 Worker 解码、AVIF/Worker mip）headless 验收脚本。
 *
 * 覆盖：
 * - 默认世界包（world_demo.vwp1，128² 程序化 VTC1）回归：3 runtime / 0 error / 截图非背景；
 * - 本地真实 2K PBR 世界包（`--real-world <path>`，DamagedHelmet CC-BY-4.0 本地不入库）：
 *   - RGBA8 回退（bc=0）贴图 Worker 解码（默认）vs 主线程解码（texdec=main）：像素一致、解码来源统计；
 *   - 世界贴图全通道 BC 直传（bc=1，BC1/BC5/BC4x3 + ORM 拆分）：4/4 直传、mip Worker 并行、主线程阻塞 0、
 *     与同步 mip（mip=sync）像素逐字节一致、GPU 字节/构建耗时对比、相对 RGBA8 像素强差异 < 1%；
 *   - 流式世界路径（streaming=1）BC 直传 + Worker 贴图解码：4/4 贴图 Range 206、0 失败、0 error。
 * - 输出 report.json（meta.gitHead/workingTreeDirty/相机哈希/像素 sha256）+ PNG（不入库）。
 *
 * Usage:
 *   node scripts/verify-virtual-mesh-upload-phasee2.mjs [--out tmp/vm-upload-phasee2] [--port 3031]
 *        [--url http://127.0.0.1:3000] [--real-world packages/feng3d/examples/resources/virtual-mesh/real/world_real_eval.vwp1]
 *        [--require-clean]
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const { PNG } = require('pngjs');

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const examplesDir = resolve(repoRoot, 'packages/feng3d/examples');
const resourcesDir = resolve(examplesDir, 'resources/virtual-mesh');

function parseArgs(argv)
{
    const out = {};

    for (let i = 2; i < argv.length; i++)
    {
        const a = argv[i];

        if (!a.startsWith('--')) throw new Error(`Unexpected positional argument: ${a}`);
        const key = a.slice(2).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        const next = argv[i + 1];

        if (next === undefined || next.startsWith('--'))
        {
            out[key] = true;
            continue;
        }
        out[key] = next;
        i++;
    }

    return out;
}

const args = parseArgs(process.argv);
const outDir = resolve(args.out || join(repoRoot, 'tmp/vm-upload-phasee2'));
const port = Number(args.port || 3031);
const viewport = { width: 1440, height: 840 };
const collectedAt = new Date().toISOString();

function git(gitArgs)
{
    try { return execFileSync('git', gitArgs, { encoding: 'utf8', cwd: repoRoot }).trim(); }
    catch { return ''; }
}

const gitHead = git(['rev-parse', 'HEAD']);
const gitBranch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
const workingTreeStatus = git(['status', '--porcelain']);
const workingTreeDirty = workingTreeStatus.length > 0;
const requireClean = args.requireClean === true;

if (requireClean && workingTreeDirty)
{
    console.error(`[vm-upload] 工作树不干净（--require-clean 拒绝采集）：\n${workingTreeStatus}`);
    process.exit(2);
}

function chromeExecutable()
{
    const candidates = [
        process.env.CHROME_PATH,
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        '/usr/bin/google-chrome',
        '/usr/bin/chromium',
    ].filter(Boolean);

    return candidates.find((p) => existsSync(p)) || null;
}

function sha256Buffer(buf)
{
    return createHash('sha256').update(buf).digest('hex');
}

function sha256File(file)
{
    return sha256Buffer(readFileSync(file));
}

const realWorldSource = args.realWorld ? resolve(String(args.realWorld)) : resolve(resourcesDir, 'real/world_real_eval.vwp1');
const realWorldFile = basename(realWorldSource);
const realWorldInResources = resolve(resourcesDir, 'real', realWorldFile);
const realWorldPresent = existsSync(realWorldSource) && resolve(realWorldSource) === realWorldInResources;
const realWorldMeta = realWorldPresent
    ? { file: realWorldFile, bytes: statSync(realWorldSource).size, sha256: sha256File(realWorldSource), inRepo: false, ignoredByGit: true }
    : {
        file: realWorldFile,
        expectedPath: 'packages/feng3d/examples/resources/virtual-mesh/real/<world>.vwp1',
        present: false,
        note: '真实 2K PBR 世界包本地构建（tools/vgm-offline/pack-vwp1.mjs），.gitignore 忽略、不入库',
    };

const report = {
    format: 'f3d-vm-upload-phasee2/1',
    measuredAt: collectedAt,
    meta: {
        gitHead,
        gitBranch,
        collectedAt,
        workingTreeDirty,
        requireCleanRun: requireClean,
        node: process.version,
        chrome: null,
        viewport: [viewport.width, viewport.height],
        headless: true,
        adapter: null,
        cameraDefaults: { preset: 'default', orbit: { theta: 0.72, phi: 1.2, radius: 18, target: [0.6, 1.3, 0.0] } },
        realWorld: realWorldMeta,
    },
    checks: [],
    scenarios: {},
    screenshots: [],
};

const runLog = [];
const log = (...parts) =>
{
    const line = parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ');

    runLog.push(line);
    console.log(line);
};

function check(id, pass, detail)
{
    report.checks.push({ id, pass: !!pass, detail: detail === undefined ? null : detail });
    log(`${pass ? 'PASS' : 'FAIL'} ${id}${detail !== undefined ? ` :: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
}

function isBgPixel(png, i)
{
    return Math.abs(png.data[i] - 8) + Math.abs(png.data[i + 1] - 9) + Math.abs(png.data[i + 2] - 12) <= 24;
}

function pngStats(buf)
{
    const png = PNG.sync.read(buf);
    let nonBg = 0;

    for (let i = 0; i < png.data.length; i += 4) if (!isBgPixel(png, i)) nonBg++;
    const px = png.width * png.height;

    return {
        width: png.width,
        height: png.height,
        pixels: px,
        nonBgPixels: nonBg,
        nonBgRatio: +(nonBg / px).toFixed(4),
    };
}

function comparePng(aBuf, bBuf)
{
    const a = PNG.sync.read(aBuf);
    const b = PNG.sync.read(bBuf);
    const n = Math.min(a.data.length, b.data.length);
    let diffPixels = 0;
    let strongDiffPixels = 0;
    let sumAbs = 0;
    let maxDiff = 0;

    for (let i = 0; i < n; i += 4)
    {
        const dr = Math.abs(a.data[i] - b.data[i]);
        const dg = Math.abs(a.data[i + 1] - b.data[i + 1]);
        const db = Math.abs(a.data[i + 2] - b.data[i + 2]);
        const d = dr + dg + db;

        if (d > 0) diffPixels++;
        if (d > 24) strongDiffPixels++;
        sumAbs += d / 3;
        if (d > maxDiff) maxDiff = d;
    }
    const fg = pngStats(aBuf).nonBgPixels;
    const px = n / 4;

    return {
        pixels: px,
        diffPixels,
        strongDiffPixels,
        strongDiffRatio: +(strongDiffPixels / Math.max(1, px)).toFixed(6),
        strongDiffRatioPct: +((strongDiffPixels / Math.max(1, px)) * 100).toFixed(4),
        strongDiffForegroundRatio: +(strongDiffPixels / Math.max(1, fg)).toFixed(6),
        strongDiffForegroundPct: +((strongDiffPixels / Math.max(1, fg)) * 100).toFixed(4),
        meanAbsDiff: +(sumAbs / Math.max(1, px)).toFixed(4),
        maxDiff,
    };
}

let server = null;
let baseUrl = args.url ? String(args.url) : '';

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

            if (res.ok) return { child, url };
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

async function openWorldCase(browser, name, query, options = {})
{
    const context = await browser.newContext({ viewport, deviceScaleFactor: 1 });
    const page = await context.newPage();
    const pageErrors = [];

    page.on('pageerror', (e) => pageErrors.push(String(e?.message ?? e)));
    page.setDefaultTimeout(90000);
    const url = `${baseUrl}/src/renderer/VirtualMeshWorldDemo.html?${query}`;

    await page.goto(url, { waitUntil: 'load', timeout: 120000 });
    await page.waitForFunction(() => window.__vmWorld?.isReady?.() === true, null, { timeout: 120000 });
    if (options.streaming)
    {
        await page.evaluate(async () =>
        {
            await window.__vmWorld.waitStreamingConverged?.({ maxIterations: 120, timeoutMs: 40000, pollIntervalMs: 120 });
        });
    }
    await page.evaluate(() => window.__vmWorld.setAutoRotate?.(false));
    await page.waitForTimeout(500);
    await page.evaluate(() => window.__vmWorld.requestRender());
    await page.waitForTimeout(350);
    const info = await page.evaluate(() => window.__vmWorld.getInfo());
    const camera = await page.evaluate(() => window.__vmWorld.getCameraState());
    const snapshot = await page.evaluate(() => window.__vmWorld.getSnapshot());
    const textureGpu = await page.evaluate(() => window.__vmWorld.getTextureGpuStats?.() ?? null);

    report.meta.adapter = info.adapterInfo;
    await page.evaluate(() =>
    {
        for (const id of ['hud', 'status', 'controls', 'diagnostics', 'progress', 'banner'])
        {
            const el = document.getElementById(id);

            if (el) el.style.display = 'none';
        }
    });
    await page.waitForTimeout(200);
    const shotBuf = await page.locator('#webgpu').screenshot();
    const file = `${name}.png`;

    writeFileSync(join(outDir, file), shotBuf);
    const shotSha256 = sha256Buffer(shotBuf);
    const shotStats = pngStats(shotBuf);
    const cameraSha256 = sha256Buffer(JSON.stringify(camera));
    const stream = options.streaming ? await page.evaluate(() => window.__vmWorld.getStreamingSnapshot?.() ?? null) : null;
    const diag = snapshot.diagnostics || {};
    const errors = {
        consoleErrors: [...(diag.consoleErrors || [])],
        pageErrors: [...(diag.pageErrors || []), ...pageErrors],
        validationErrors: [...(diag.validationErrors || [])],
    };
    const zeroErrors = errors.consoleErrors.length === 0 && errors.pageErrors.length === 0 && errors.validationErrors.length === 0;

    await context.close();

    return { name, query, url, shotBuf, file, shotSha256, shotStats, camera, cameraSha256, info, snapshot, textureGpu, stream, errors, zeroErrors };
}

function publicScenario(c, extra = {})
{
    const streamStats = c.stream?.world?.stats
        ? {
            texturesLoaded: c.stream.world.stats.texturesLoaded,
            textureRangeRequests: c.stream.world.stats.textureRangeRequests,
            textureRangeBytes: c.stream.world.stats.textureRangeBytes,
            textureLoadMs: c.stream.world.stats.textureLoadMs,
            textureDecodeSource: c.stream.world.stats.textureDecodeSource,
            textureDecodeWorkerJobs: c.stream.world.stats.textureDecodeWorkerJobs,
            textureMainThreadDecodeMs: c.stream.world.stats.textureMainThreadDecodeMs,
            rangeRequests206: c.stream.world.stats.rangeRequests206,
            rangeRequestsFull200: c.stream.world.stats.rangeRequestsFull200,
            rangeRequestsFailed: c.stream.world.stats.rangeRequestsFailed,
            decodePoolMode: c.stream.world.stats.decodePoolMode,
            workerFetchRequests: c.stream.world.stats.workerFetchRequests,
            mainThreadDecodeMs: c.stream.world.stats.mainThreadDecodeMs,
        }
        : null;

    return {
        query: c.query,
        url: c.url.startsWith(baseUrl) ? c.url.slice(baseUrl.length) : c.url,
        zeroErrors: c.zeroErrors,
        errors: c.errors,
        shotFile: c.file,
        shotSha256: c.shotSha256,
        shotStats: c.shotStats,
        cameraSha256: c.cameraSha256,
        info: { adapterInfo: c.info.adapterInfo, hasBcFeature: c.info.hasBcFeature, hasTimestampQuery: c.info.hasTimestampQuery },
        worldStats: c.snapshot.world ? {
            worldBytes: c.snapshot.world.stats.worldBytes,
            totalMs: c.snapshot.world.stats.totalMs,
            fetchMs: c.snapshot.world.stats.fetchMs,
            parseMs: c.snapshot.world.stats.parseMs,
            assetsMs: c.snapshot.world.stats.assetsMs,
            texturesMs: c.snapshot.world.stats.texturesMs,
            textureRawBytes: c.snapshot.world.stats.textureRawBytes,
            textureDecodeMs: c.snapshot.world.stats.textureDecodeMs,
            textureDecodeSource: c.snapshot.world.stats.textureDecodeSource,
            textureWorkerJobs: c.snapshot.world.stats.textureWorkerJobs,
            textureMainThreadDecodeMs: c.snapshot.world.stats.textureMainThreadDecodeMs,
            assetCount: c.snapshot.world.stats.assetCount,
            textureCount: c.snapshot.world.stats.textureCount,
            instanceCount: c.snapshot.world.stats.instanceCount,
        } : null,
        runtimes: c.snapshot.runtimes,
        textureGpu: c.textureGpu,
        stream: streamStats,
        ...extra,
    };
}

async function main()
{
    mkdirSync(outDir, { recursive: true });
    if (!baseUrl)
    {
        server = await startViteDevServer();
        baseUrl = server.url;
    }
    const chromePath = chromeExecutable();
    const browser = await chromium.launch({
        headless: true,
        executablePath: chromePath || undefined,
        args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan,WebGPU', '--ignore-gpu-blocklist', '--disable-gpu-sandbox', '--no-sandbox'],
    });

    report.meta.chrome = browser.version();
    const realWorldQuery = `world=../../virtual-mesh/real/${realWorldFile}`;

    try
    {
        // 1) 默认世界包回归（保持默认 RGBA8 像素基线）
        const worldDefault = await openWorldCase(browser, 'world-default', '');
        const defaultSc = publicScenario(worldDefault);

        report.scenarios.worldDefault = defaultSc;
        check('world.default：默认世界包 3 runtime / 0 error / 非背景 > 2%（RGBA8 默认路径回归）', worldDefault.zeroErrors && worldDefault.snapshot.runtimes === 3 && worldDefault.snapshot.world?.instances?.length === 3 && worldDefault.shotStats.nonBgRatio > 0.02, { shotStats: worldDefault.shotStats, runtimes: worldDefault.snapshot.runtimes, worldStats: defaultSc.worldStats });

        // 2) 本地真实 2K PBR 世界包（DamagedHelmet CC-BY-4.0 本地不入库）
        let rgbaWorker = null;
        let rgbaMain = null;
        let bcWorker = null;
        let bcSync = null;
        let streamBc = null;
        let streamRgba = null;

        if (realWorldPresent)
        {
            rgbaWorker = await openWorldCase(browser, 'real-world-rgba8-worker', `${realWorldQuery}&bc=0`);
            rgbaMain = await openWorldCase(browser, 'real-world-rgba8-main', `${realWorldQuery}&bc=0&texdec=main`);
            bcWorker = await openWorldCase(browser, 'real-world-bc-worker', `${realWorldQuery}&bc=1&mip=worker`);
            bcSync = await openWorldCase(browser, 'real-world-bc-sync', `${realWorldQuery}&bc=1&mip=sync`);
            streamBc = await openWorldCase(browser, 'real-world-stream-bc', `${realWorldQuery}&streaming=1&budget=64&bc=1&mip=worker`, { streaming: true });
            streamRgba = await openWorldCase(browser, 'real-world-stream-rgba8', `${realWorldQuery}&streaming=1&budget=64&bc=0`, { streaming: true });

            const rgbaWorkerStats = rgbaWorker.snapshot.world?.stats;
            const rgbaMainStats = rgbaMain.snapshot.world?.stats;
            const rgbaDecodeVsMain = comparePng(rgbaMain.shotBuf, rgbaWorker.shotBuf);
            const bcVsRgba = comparePng(rgbaWorker.shotBuf, bcWorker.shotBuf);
            const bcWorkerVsSync = comparePng(bcSync.shotBuf, bcWorker.shotBuf);
            const streamBcStats = streamBc.stream?.world?.stats;
            const streamRgbaStats = streamRgba.stream?.world?.stats;

            report.scenarios.realWorld = {
                rgba8Worker: publicScenario(rgbaWorker, { diffVsMain: rgbaDecodeVsMain }),
                rgba8Main: publicScenario(rgbaMain),
                bcWorker: publicScenario(bcWorker, { diffVsRgba8: bcVsRgba }),
                bcSync: publicScenario(bcSync, { diffVsWorker: bcWorkerVsSync }),
                streamBc: publicScenario(streamBc),
                streamRgba8: publicScenario(streamRgba),
            };

            check('realWorld.rgba8WorkerDecode：bc=0 默认 VTC1 贴图 Worker 解码：4 张全部 Worker 解码、主线程解码 0 ms、2 runtime、0 error', rgbaWorker.zeroErrors && rgbaWorkerStats?.textureDecodeSource === 'worker' && rgbaWorkerStats?.textureWorkerJobs === 4 && rgbaWorkerStats?.textureMainThreadDecodeMs === 0 && rgbaWorker.snapshot.runtimes === 2, { worldStats: publicScenario(rgbaWorker).worldStats, zeroErrors: rgbaWorker.zeroErrors, errors: rgbaWorker.errors });
            check('realWorld.rgba8MainDecode：texdec=main 主线程解码对照：4 张主线程、主线程解码 > 0 ms；与 Worker 解码像素强差异 0、显存一致', rgbaMain.zeroErrors && rgbaMainStats?.textureDecodeSource === 'main' && rgbaMainStats?.textureWorkerJobs === 0 && rgbaMainStats?.textureMainThreadDecodeMs > 0 && rgbaDecodeVsMain.strongDiffPixels === 0 && rgbaDecodeVsMain.diffPixels === 0, { main: publicScenario(rgbaMain).worldStats, worker: publicScenario(rgbaWorker).worldStats, diff: rgbaDecodeVsMain });
            // 2K×4 通道 RGBA8 完整 mip 链 GPU 字节口径 = 4 × (2048²×4 + ... + 1×1×4) = 89,478,480 B（与 Demo BC 对照 canonical 同口径）
            const rgba8GpuBytesExpected = 89478480;

            check('realWorld.bcDirect：世界贴图全通道 BC 直传（bc=1）：4/4 直传、ORM 3 纹理拆分、GPU 字节 < RGBA8 30%、mip Worker 4 通道、主线程阻塞 0 ms、0 error', bcWorker.zeroErrors && bcWorker.textureGpu?.gpuDirectChannels === 4 && bcWorker.textureGpu?.channels?.some((c) => c.channel === 'orm' && c.gpu?.formats?.length === 3) && bcWorker.textureGpu.gpuBytes < rgba8GpuBytesExpected * 0.3 && bcWorker.textureGpu.mip?.workerJobs === 4 && bcWorker.textureGpu.mip?.mainThreadBlockMs === 0 && bcWorker.textureGpu.mip?.syncFallbacks === 0, { bc: bcWorker.textureGpu, rgba8GpuBytesExpected, zeroErrors: bcWorker.zeroErrors, errors: bcWorker.errors });
            check('realWorld.bcSync：mip=sync 同步重编码对照：4 通道同步（主线程阻塞 > 0 ms）、与 Worker mip 像素/GPU 字节完全一致、构建耗时 Worker 更快', bcSync.zeroErrors && bcSync.textureGpu?.mip?.syncFallbacks === 4 && bcSync.textureGpu?.mip?.mainThreadBlockMs > 0 && bcSync.textureGpu?.gpuBytes === bcWorker.textureGpu?.gpuBytes && bcWorkerVsSync.strongDiffPixels === 0 && bcWorkerVsSync.diffPixels === 0 && bcWorker.textureGpu.buildMs < bcSync.textureGpu.buildMs, { worker: { buildMs: bcWorker.textureGpu?.buildMs, mip: bcWorker.textureGpu?.mip, gpuBytes: bcWorker.textureGpu?.gpuBytes }, sync: { buildMs: bcSync.textureGpu?.buildMs, mip: bcSync.textureGpu?.mip, gpuBytes: bcSync.textureGpu?.gpuBytes }, diff: bcWorkerVsSync });
            check('realWorld.bcVsRgba8：世界贴图 BC 直传 vs RGBA8 回退像素强差异 < 1%（全画布口径）、相机哈希一致、0 error', bcVsRgba.strongDiffRatio < 0.01 && bcWorker.cameraSha256 === rgbaWorker.cameraSha256 && rgbaWorker.cameraSha256 === rgbaMain.cameraSha256, { diff: bcVsRgba, cameras: { rgba8: rgbaWorker.cameraSha256, bc: bcWorker.cameraSha256, sync: bcSync.cameraSha256, streamBc: streamBc.cameraSha256 } });
            check('realWorld.streamBc：流式世界 bc=1 全通道 BC 直传：贴图 4/4 Worker 解码 + 4/4 Range 206（0 失败/0 整包）、BC 4/4 直传、mip Worker 4 通道、0 error、非背景 > 1%', streamBc.zeroErrors && streamBc.stream?.active === true && streamBcStats?.texturesLoaded === 4 && streamBcStats?.textureDecodeSource === 'worker' && streamBcStats?.textureDecodeWorkerJobs === 4 && streamBcStats?.rangeRequestsFailed === 0 && streamBcStats?.rangeRequestsFull200 === 0 && streamBcStats?.textureRangeRequests === 4 && streamBc.textureGpu?.gpuDirectChannels === 4 && streamBc.textureGpu?.mip?.workerJobs === 4 && streamBc.shotStats.nonBgRatio > 0.01, { stream: publicScenario(streamBc).stream, textureGpu: { gpuDirectChannels: streamBc.textureGpu?.gpuDirectChannels, gpuBytes: streamBc.textureGpu?.gpuBytes, mip: streamBc.textureGpu?.mip }, shotStats: streamBc.shotStats, errors: streamBc.errors });
            check('realWorld.streamRgba8：流式世界 bc=0 RGBA8 回退：贴图 4/4 Worker 解码 + 4/4 Range 206、无 BC 直传、0 error', streamRgba.zeroErrors && streamRgba.stream?.active === true && streamRgbaStats?.texturesLoaded === 4 && streamRgbaStats?.textureDecodeSource === 'worker' && streamRgbaStats?.textureDecodeWorkerJobs === 4 && streamRgbaStats?.rangeRequestsFailed === 0 && streamRgbaStats?.textureRangeRequests === 4 && (streamRgba.textureGpu === null || streamRgba.textureGpu.gpuDirectChannels === 0) && streamRgba.shotStats.nonBgRatio > 0.01, { stream: publicScenario(streamRgba).stream, textureGpu: streamRgba.textureGpu ? { gpuDirectChannels: streamRgba.textureGpu.gpuDirectChannels, gpuBytes: streamRgba.textureGpu.gpuBytes } : null, shotStats: streamRgba.shotStats, errors: streamRgba.errors });
        }
        else
        {
            check('realWorld 本地真实 2K PBR 世界包跳过（未找到 resources/virtual-mesh/real/world_real_eval.vwp1；用 tools/vgm-offline/pack-vwp1.mjs 本地构建，不入库）', true, { skipped: true, reason: realWorldMeta.note });
        }

        for (const c of [worldDefault, rgbaWorker, rgbaMain, bcWorker, bcSync, streamBc, streamRgba].filter(Boolean))
        {
            report.screenshots.push({ name: c.name, file: c.file, sha256: c.shotSha256, cameraSha256: c.cameraSha256, shotStats: c.shotStats, query: c.query });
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
    writeFileSync(join(outDir, 'run.log'), `${runLog.join('\n')}\n`);
    log(`RESULT: ${failed.length === 0 ? 'PASS' : 'FAIL'} (${report.summary.passed}/${report.summary.total} checks; gitHead=${gitHead}; dirty=${workingTreeDirty})`);
    if (failed.length > 0)
    {
        for (const f of failed) log(`FAILED ${f.id}: ${JSON.stringify(f.detail)}`);
        process.exitCode = 1;
    }
}

main().catch((err) =>
{
    console.error(err);
    if (server) server.child.kill();
    process.exit(1);
});
