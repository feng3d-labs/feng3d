#!/usr/bin/env node
/**
 * 虚拟几何流式加载 Phase B（#1059）可重复浏览器验收脚本（Node 22 + Playwright headless Chrome）：
 *  1) VWP1 多资产并发 Range 流式（VirtualMeshWorldDemo `?streaming=1`）：世界前缀/资产引导/slice/贴图
 *     全部世界绝对偏移 Range 206 + Content-Range；Worker 解码、页池驻留/反馈/ghost 旁路；与静态渲染对照；
 *  1b) 流式画质开关（`?streaming=1&shadows=1&tricull=1`，修复流式分支参数静默丢失）：场景参数应用、
 *     GPU 统计（阴影/逐三角形剔除实际生效）、开/关画面差异、与静态同参数对照、0 error；
 *  2) 单资产 Range 失败错误隔离（拦截单个资产区间返回 500）→ 其余资产继续渲染、不崩、0 error；
 *  3) 流式回退（世界缺失 + fallback 单资产静态加载）；
 *  4) 可选 10M+ 大资产浏览器实测（`--large-asset <citadel_1024.vgc 路径>`，临时复制到 examples 资源目录、
 *     测试结束删除，不入库）：流式加载/预算/页命中/首屏/帧时/Range/内存（预算内不收敛则如实记录）；
 *  5) 截图/报告输出到 `--out`（默认 tmp/，不提交仓库）。
 *
 * 用法：
 *   node scripts/verify-virtual-mesh-streaming-phaseb.mjs [--out tmp/vm-streaming-phaseb]
 *        [--port 3025] [--url http://127.0.0.1:3000] [--large-asset <path>]
 *        [--report-json docs/benchmarks/1059b-streaming-phaseb-browser.json]
 */
/* global window */
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const { PNG } = require('pngjs');

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const examplesDir = resolve(repoRoot, 'packages', 'feng3d', 'examples');
const resourcesAssetsDir = resolve(examplesDir, 'resources', 'virtual-mesh');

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
const outDir = resolve(args.out || join(repoRoot, 'tmp', 'vm-streaming-phaseb'));
const port = Number(args.port || 3025);
const reportJsonPath = args['report-json'] ? resolve(args['report-json']) : null;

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
    format: 'f3d-vm-streaming-phaseb-verify/1',
    meta: {
        startedAt: new Date().toISOString(),
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        url: null,
        browserVersion: null,
        chromePath: null,
        largeAsset: null,
    },
    checks: [],
    scenarios: {},
    screenshots: [],
    summary: null,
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
    let sum = 0;

    for (let i = 0; i < png.data.length; i += 4)
    {
        const s = png.data[i] + png.data[i + 1] + png.data[i + 2];

        if (s > 50) nonBackground++;
        sum += s;
    }
    const pixels = png.width * png.height;

    return {
        width: png.width,
        height: png.height,
        nonBackground,
        nonBackgroundRatio: Number((nonBackground / pixels).toFixed(4)),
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

            if (d > 24) diffPixels++;
            if (d > 72) strongDiff++;
            sumAbs += d;
        }
    }
    const pixels = w * h;

    return {
        diffPixels,
        diffRatio: Number((diffPixels / pixels).toFixed(5)),
        strongDiff,
        strongDiffRatio: Number((strongDiff / pixels).toFixed(5)),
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

function sha256File(path)
{
    const hash = createHash('sha256');

    hash.update(readFileSync(path));

    return hash.digest('hex');
}

let vite = null;
let browser = null;
let tempLargeCopy = null;

async function startViteDevServer(baseUrl)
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
    const deadline = Date.now() + 60000;

    while (Date.now() < deadline)
    {
        if (child.exitCode !== null) throw new Error(`Vite dev server 提前退出（code=${child.exitCode}）：\n${output.slice(-2000)}`);
        try
        {
            const res = await fetch(`${baseUrl}/src/renderer/VirtualMeshWorldDemo.html`, { signal: AbortSignal.timeout(2000) });

            if (res.ok)
            {
                log(`Vite dev server 就绪：${baseUrl}`);

                return child;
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

async function openWorldPage(query, name, routeHandler)
{
    const context = await browser.newContext({ viewport: { width: 1440, height: 840 }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    const state = {
        name,
        url: '',
        consoleErrors: [],
        pageErrors: [],
        requestFailures: [],
        worldRequests: [],
        worldResponses: [],
        validationErrors: [],
    };

    page.on('console', (message) =>
    {
        if (message.type() === 'error') state.consoleErrors.push(message.text());
    });
    page.on('pageerror', (error) => state.pageErrors.push(String(error?.stack || error)));
    page.on('requestfailed', (request) => state.requestFailures.push(`${request.url()} ${request.failure()?.errorText || ''}`));
    if (routeHandler) await page.route('**/*.vwp1', routeHandler);
    page.on('request', (request) =>
    {
        if (request.url().includes('.vwp1'))
        {
            state.worldRequests.push({ url: request.url(), range: request.headers().range || null });
        }
    });
    page.on('response', (response) =>
    {
        if (response.url().includes('.vwp1'))
        {
            state.worldResponses.push({
                url: response.url(),
                status: response.status(),
                contentRange: response.headers()['content-range'] || null,
                acceptRanges: response.headers()['accept-ranges'] || null,
                contentLength: response.headers()['content-length'] || null,
            });
        }
    });
    state.url = `${report.meta.url}/src/renderer/VirtualMeshWorldDemo.html?${query}`;
    log(`[${name}] goto ${state.url}`);
    await page.goto(state.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForFunction(() => Boolean(window.__vmWorld), null, { timeout: 30000 });
    await page.evaluate(async () =>
    {
        await Promise.race([
            (async () =>
            {
                while (!window.__vmWorld.isReady()) await new Promise((resolve) => setTimeout(resolve, 100));
            })(),
            new Promise((_, reject) => setTimeout(() => reject(new Error('world ready timeout')), 60000)),
        ]);
    });

    return { context, page, state };
}

async function openStreamingPage(query, name)
{
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    const state = {
        name,
        url: '',
        consoleErrors: [],
        pageErrors: [],
        requestFailures: [],
        assetRequests: [],
        assetResponses: [],
    };

    page.on('console', (message) =>
    {
        if (message.type() === 'error') state.consoleErrors.push(message.text());
    });
    page.on('pageerror', (error) => state.pageErrors.push(String(error?.stack || error)));
    page.on('requestfailed', (request) => state.requestFailures.push(`${request.url()} ${request.failure()?.errorText || ''}`));
    page.on('request', (request) =>
    {
        const pathname = new URL(request.url()).pathname;

        if (pathname.includes('/virtual-mesh/') && !pathname.includes('/@fs/') && !pathname.includes('/packages/'))
        {
            state.assetRequests.push({ url: request.url(), range: request.headers().range || null });
        }
    });
    page.on('response', (response) =>
    {
        const pathname = new URL(response.url()).pathname;

        if (pathname.includes('/virtual-mesh/') && !pathname.includes('/@fs/') && !pathname.includes('/packages/'))
        {
            state.assetResponses.push({
                url: response.url(),
                status: response.status(),
                contentRange: response.headers()['content-range'] || null,
                acceptRanges: response.headers()['accept-ranges'] || null,
                contentLength: response.headers()['content-length'] || null,
            });
        }
    });
    state.url = `${report.meta.url}/src/renderer/VirtualMeshStreamingDemo.html?${query}`;
    log(`[${name}] goto ${state.url}`);
    await page.goto(state.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForFunction(() => Boolean(window.__vmStream), null, { timeout: 30000 });
    await page.evaluate(async () =>
    {
        await Promise.race([
            window.__vmStream.ready,
            new Promise((_, reject) => setTimeout(() => reject(new Error('streaming ready timeout')), 120000)),
        ]);
    });

    return { context, page, state };
}

function simplifyRuntime(s)
{
    if (!s) return null;

    return {
        active: s.active,
        assetUrl: s.assetUrl,
        assetKind: s.assetKind,
        budgetMB: s.budgetMB,
        totalPages: s.totalPages,
        workerMode: s.workerMode,
        workerCount: s.workerCount,
        bootstrapMs: s.bootstrapMs,
        bootstrapBytes: s.bootstrapBytes,
        bootstrapRangeRequests: s.bootstrapRangeRequests,
        rangeRequestsTotal: s.rangeRequestsTotal,
        rangeBytesFetched: s.rangeBytesFetched,
        decodedPagesTotal: s.decodedPagesTotal,
        feedbackReadbackMs: s.feedbackReadbackMs,
        feedbackReadbackCount: s.feedbackReadbackCount,
        firstFeedbackMs: s.firstFeedbackMs,
        firstPageInstallMs: s.firstPageInstallMs,
        firstConvergedMs: s.firstConvergedMs,
        pool: s.pool,
        controller: s.controller,
        memory: s.memory,
        integrity: s.integrity,
        worker: s.worker,
        range: s.range,
        fallback: s.fallback,
    };
}

async function shot(page, name, meta)
{
    const buffer = await page.screenshot({ path: join(outDir, name) });
    const png = readPng(buffer);
    const stats = imageStats(png);
    const entry = { name, file: name, ...stats, meta };

    report.screenshots.push(entry);
    log(`screenshot ${name}: ${stats.width}x${stats.height} nonBg=${(stats.nonBackgroundRatio * 100).toFixed(1)}% avg=${stats.avg}`);

    return { entry, png };
}

async function main()
{
    let baseUrl = typeof args.url === 'string' ? args.url.replace(/\/+$/, '') : `http://127.0.0.1:${port}`;

    // 可选 10M+ 大资产：临时复制到 examples 资源目录（不提交；结束删除）
    const largeAssetArg = typeof args['large-asset'] === 'string' ? resolve(args['large-asset']) : null;

    if (largeAssetArg)
    {
        if (!existsSync(largeAssetArg))
        {
            throw new Error(`--large-asset 文件不存在：${largeAssetArg}`);
        }
        const baseName = largeAssetArg.split(/[\\/]/).pop();
        const target = join(resourcesAssetsDir, baseName);

        if (!existsSync(target))
        {
            log(`[large-asset] 临时复制 ${largeAssetArg} → resources/virtual-mesh/${baseName}（测试结束删除）`);
            copyFileSync(largeAssetArg, target);
            tempLargeCopy = target;
        }
        if (!existsSync(target))
        {
            log(`[large-asset] 未找到可服务的 ${baseName}`);
        }
        else
        {
            report.meta.largeAsset = {
                fileName: baseName,
                bytes: statSync(target).size,
                sha256: sha256File(target),
                urlPath: `virtual-mesh/${baseName}`,
            };
        }
    }

    if (!args.url) vite = await startViteDevServer(baseUrl);
    report.meta.url = baseUrl;
    const chromePath = chromeExecutable();

    // 仅记录可执行文件名（不写入本机绝对路径，避免证据 JSON 泄露本地路径）
    report.meta.chromePath = chromePath ? chromePath.split(/[\\/]/).pop() : 'channel:chrome';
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
            '--js-flags=--expose-gc',
        ],
    });
    report.meta.browserVersion = browser.version();
    log(`browser ${report.meta.browserVersion} (${chromePath || 'channel:chrome'})`);

    // ------------------------------------------------------------------
    // 场景 A：VWP1 多资产并发 Range 流式（默认静态对比）
    // ------------------------------------------------------------------
    const expectedWorldBytes = statSync(join(resourcesAssetsDir, 'world', 'world_demo.vwp1')).size;
    {
        const s = await openWorldPage('streaming=1&budget=8&feedbackInterval=2', 'world-streaming-default');

        await s.page.evaluate(() => window.__vmWorld.setHudVisible(true));
        const conv = await s.page.evaluate(async () => window.__vmWorld.waitStreamingConverged({ maxIterations: 15, timeoutMs: 4000 }));
        const snap = await s.page.evaluate(() => ({ world: window.__vmWorld.getSnapshot(), streaming: window.__vmWorld.getStreamingSnapshot() }));
        const st = snap.streaming;
        const worldSt = st.world?.stats ?? null;

        log(`[world-streaming-default] converged=${JSON.stringify(conv)} active=${st.active} assets=${worldSt?.openedAssetCount ?? 0} range206=${worldSt?.rangeRequests206 ?? 0} bytes=${worldSt?.rangeBytesFetched ?? 0}`);
        await shot(s.page, '1059b-world-streaming-default.png', { scenario: 'world-streaming-default', converged: conv, range206: worldSt?.rangeRequests206 ?? 0 });

        const runtimes = st.runtimes ?? [];
        const activeRuntimes = runtimes.filter((r) => r.active);
        const all206 = s.state.worldResponses.length > 0 && s.state.worldResponses.every((r) => r.status === 206 && r.contentRange?.startsWith('bytes ') && r.contentRange.endsWith(`/${expectedWorldBytes}`));
        const rangeLog = st.world?.rangeLog ?? [];
        const rangeLog206 = rangeLog.length > 0 && rangeLog.every((e) => e.status === 206 && e.kind === 'partial' && e.contentRange?.startsWith('bytes ') && e.contentRange.endsWith(`/${expectedWorldBytes}`));
        const plan = st.world?.rangePlan ?? null;
        // 世界绝对偏移映射核对：bootstrap/rootData/slice/texture 区间均位于世界文件内且与 rangeLog 对应
        const inFile = (seg) => !!seg && seg.worldByteOffset >= 0 && seg.endInclusive < worldSt.fileBytes && seg.byteLength === seg.endInclusive - seg.worldByteOffset + 1;
        const mappedRange = (seg) =>
        {
            if (!seg) return false;
            const sorted = rangeLog
                .filter((e) => e.rangeEnd >= seg.worldByteOffset && e.rangeStart <= seg.endInclusive)
                .sort((a, b) => a.rangeStart - b.rangeStart);
            let cursor = seg.worldByteOffset;

            for (const e of sorted)
            {
                if (e.rangeStart > cursor) break;
                if (e.rangeEnd + 1 > cursor) cursor = e.rangeEnd + 1;
                if (cursor > seg.endInclusive) return true;
            }

            return false;
        };
        const mappingOk = !!plan
            && inFile(plan.worldHeader) && inFile(plan.worldPrefix)
            && plan.assets.every((a) => inFile(a.bootstrap) && inFile(a.rootData) && a.slices.every(inFile))
            && plan.textures.every((t) => inFile(t.range) && t.entry.offset === t.range.worldByteOffset && t.entry.length === t.range.byteLength);
        // 资产引导为 2 次 Range（Header 256 B + 其余前缀）；RootData 位于引导前缀内 → 用区间覆盖判定
        const bootstrapInLog = !!plan && plan.assets.every((a) => mappedRange(a.bootstrap));
        const rootDataInLog = !!plan && plan.assets.every((a) => mappedRange(a.rootData));
        const textureInLog = !!plan && plan.textures.every((t) => mappedRange(t.range));
        // Phase D：Worker 内 fetch 可能把相邻/近邻 slice 合并为一个 Range span，按区间覆盖判定
        const sliceLogs = rangeLog.filter((e) => !!plan && plan.assets.some((a) => a.slices.some((sl) => e.rangeStart <= sl.worldByteOffset && e.rangeEnd >= sl.endInclusive && e.status === 206)));

        addCheck('world.ready', snap.world.ready === true, 'isReady');
        addCheck('world.streamingActive', st.active === true && worldSt?.openedAssetCount === 3 && worldSt?.failedAssetCount === 0, JSON.stringify({ active: st.active, opened: worldSt?.openedAssetCount, failed: worldSt?.failedAssetCount }));
        addCheck('world.rangeAll206', all206 && rangeLog206 && worldSt.fileBytes === expectedWorldBytes && worldSt.rangeRequestsFull200 === 0 && worldSt.rangeRequestsFailed === 0, JSON.stringify({ responses: s.state.worldResponses.length, rangeLog: rangeLog.length, status206: worldSt.rangeRequests206, full200: worldSt.rangeRequestsFull200, failed: worldSt.rangeRequestsFailed, fileBytes: worldSt.fileBytes }));
        addCheck('world.rangeMapping', mappingOk && bootstrapInLog && rootDataInLog && textureInLog && sliceLogs.length > 0, JSON.stringify({ mappingOk, bootstrapInLog, rootDataInLog, textureInLog, sliceLogs: sliceLogs.length, planAssets: plan?.assets?.length, textures: plan?.textures?.length }));
        addCheck('world.runtimes3Active', runtimes.length === 3 && activeRuntimes.length === 3 && activeRuntimes.every((r) => r.assetKind === 'vgc-streaming' && r.workerMode === 'worker' && (r.range?.rangeRequests ?? 0) > 0), JSON.stringify(runtimes.map((r) => ({ url: r.assetUrl, active: r.active, kind: r.assetKind, worker: r.workerMode, range: r.range?.rangeRequests }))));
        addCheck('world.workerMainZero', activeRuntimes.every((r) => (r.worker?.mainThreadDecodeMs ?? -1) === 0 && (r.worker?.workerJobs ?? 0) > 0), JSON.stringify(activeRuntimes.map((r) => ({ jobs: r.worker?.workerJobs, main: r.worker?.mainThreadDecodeMs }))));
        addCheck('world.poolConverged', conv.every((v) => v === true) && activeRuntimes.every((r) => (r.pool?.residentSlots ?? 0) > 0 && r.pool?.residentSlots <= r.pool?.capacitySlots && (r.pool?.evictions ?? 0) >= 0), JSON.stringify(activeRuntimes.map((r) => ({ res: r.pool?.residentSlots, cap: r.pool?.capacitySlots, hits: r.pool?.hits, misses: r.pool?.misses, ev: r.pool?.evictions, gpuFb: r.controller?.gpuFeedbackFrames, skip: r.controller?.feedbackSkippedReads, ghost: r.controller?.ghostAncestorsSkipped }))));
        addCheck('world.feedbackActive', activeRuntimes.reduce((n, r) => n + (r.controller?.gpuFeedbackFrames ?? 0), 0) > 0, JSON.stringify(activeRuntimes.map((r) => ({ gpuFeedbackFrames: r.controller?.gpuFeedbackFrames, cpuFallback: r.controller?.cpuFallbackDemandFrames, readMs: r.feedbackReadbackMs, reads: r.feedbackReadbackCount }))));
        addCheck('world.rendered', snap.world.renderedFrames > 0 && snap.world.runtimes === 3, `rendered=${snap.world.renderedFrames} runtimes=${snap.world.runtimes}`);
        addCheck('world.errors0', s.state.consoleErrors.length === 0 && s.state.pageErrors.length === 0 && s.state.requestFailures.length === 0 && snap.world.diagnostics.validationErrors.length === 0, JSON.stringify({ console: s.state.consoleErrors.slice(0, 3), page: s.state.pageErrors.slice(0, 3), reqFailed: s.state.requestFailures.slice(0, 3), validation: snap.world.diagnostics.validationErrors.slice(0, 2) }));
        addCheck('world.screenshotNonBg', report.screenshots[report.screenshots.length - 1].nonBackgroundRatio > 0.02, `nonBg=${(report.screenshots[report.screenshots.length - 1].nonBackgroundRatio * 100).toFixed(2)}%`);

        report.scenarios.worldStreamingDefault = {
            converged: conv,
            worldStats: worldSt,
            rangePlan: plan,
            runtimeSummaries: runtimes.map(simplifyRuntime),
            network: { requests: s.state.worldRequests.length, responses: s.state.worldResponses.slice(0, 40) },
            snapshot: { world: snap.world, streaming: { ...st, world: st.world ? { stats: worldSt, assetErrors: st.world.assetErrors } : null } },
        };

        // 视角切换（far → default）流式收敛/调度
        const farConv = await s.page.evaluate(async () =>
        {
            window.__vmWorld.setView('far');
            await new Promise((resolve) => setTimeout(resolve, 100));
            const r = await window.__vmWorld.waitStreamingConverged({ maxIterations: 12, timeoutMs: 4000 });

            return { conv: r, snap: window.__vmWorld.getStreamingSnapshot() };
        });

        await shot(s.page, '1059b-world-streaming-far.png', { scenario: 'world-streaming-far', converged: farConv.conv });
        addCheck('world.viewFarConverged', farConv.conv.every((v) => v === true), JSON.stringify(farConv.conv));

        const defaultConv = await s.page.evaluate(async () =>
        {
            window.__vmWorld.setView('default');
            await new Promise((resolve) => setTimeout(resolve, 100));
            const r = await window.__vmWorld.waitStreamingConverged({ maxIterations: 12, timeoutMs: 4000 });

            return { conv: r, snap: window.__vmWorld.getStreamingSnapshot() };
        });

        addCheck('world.viewDefaultReconverged', defaultConv.conv.every((v) => v === true), JSON.stringify(defaultConv.conv));
        report.scenarios.worldStreamingViews = {
            far: { converged: farConv.conv, runtimes: farConv.snap.runtimes.map(simplifyRuntime) },
            backToDefault: {
                converged: defaultConv.conv,
                runtimes: defaultConv.snap.runtimes.map(simplifyRuntime),
                worldStats: defaultConv.snap.world?.stats ?? null,
            },
        };

        // 与静态整包渲染对照（隐藏 HUD 仅渲染画面）
        await s.page.evaluate(() => window.__vmWorld.setHudVisible(false));

        const streamRender = await shot(s.page, '1059b-world-streaming-render.png', { scenario: 'world-streaming-render' });

        await s.context.close();

        // 静态对照页（HUD 隐藏）
        const stat = await openWorldPage('streaming=0', 'world-static-default');

        await stat.page.evaluate(() => window.__vmWorld.setHudVisible(false));
        await stat.page.waitForTimeout(600);
        const staticRender = await shot(stat.page, '1059b-world-static-render.png', { scenario: 'world-static-render' });
        const cmp = compareImages(streamRender.png, staticRender.png);

        addCheck('world.staticCompare', cmp.strongDiffRatio < 0.02, JSON.stringify(cmp));
        addCheck('static.errors0', stat.state.consoleErrors.length === 0 && stat.state.pageErrors.length === 0 && stat.state.requestFailures.length === 0, JSON.stringify({ console: stat.state.consoleErrors.slice(0, 2), page: stat.state.pageErrors.slice(0, 2) }));
        report.scenarios.worldStaticCompare = { diff: cmp, stream: streamRender.entry, static: staticRender.entry };
        await stat.context.close();
    }

    // ------------------------------------------------------------------
    // 场景 A2：流式 + 画质开关（shadows=1&tricull=1，修复流式分支参数静默丢失；
    // 验证参数应用、GPU 统计（阴影/逐三角形剔除实际生效）、画面差异与 0 error）
    // ------------------------------------------------------------------
    {
        const on = await openWorldPage('streaming=1&shadows=1&tricull=1&budget=8&feedbackInterval=2', 'world-streaming-flags-on');
        const conv = await on.page.evaluate(async () => window.__vmWorld.waitStreamingConverged({ maxIterations: 15, timeoutMs: 4000 }));

        await on.page.evaluate(() => window.__vmWorld.setHudVisible(false));
        await on.page.evaluate(() => window.__vmWorld.requestRender());
        await on.page.waitForTimeout(200);
        const onShot = await shot(on.page, '1061c-world-streaming-flags-on.png', { scenario: 'world-streaming-flags-on', converged: conv });
        const onSnap = await on.page.evaluate(async () =>
        {
            const states = await window.__vmWorld.getRuntimeStates();

            return {
                world: window.__vmWorld.getSnapshot(),
                streaming: window.__vmWorld.getStreamingSnapshot(),
                states,
            };
        });
        const onStates = onSnap.states ?? [];
        const sceneApplied = onSnap.world.scenes?.length === 3
            && onSnap.world.scenes.every((s) => s.shadows === true && s.postProcess === true && s.triangleCulling === true)
            && onSnap.world.shadows === true && onSnap.world.triangleCulling === true
            && onSnap.world.requested?.shadows === true && onSnap.world.requested?.triangleCulling === true;

        addCheck('flags.converged', conv.length === 3 && conv.every((v) => v === true), JSON.stringify(conv));
        addCheck('flags.streamingActive', onSnap.streaming.active === true && onSnap.streaming.runtimes.filter((r) => r.active).length === 3, JSON.stringify({ active: onSnap.streaming.active, runtimes: onSnap.streaming.runtimes.length }));
        addCheck('flags.sceneApplied', sceneApplied, JSON.stringify({ requested: onSnap.world.requested, shadows: onSnap.world.shadows, triangleCulling: onSnap.world.triangleCulling, scenes: onSnap.world.scenes }));
        addCheck('flags.pbrShadowGpu', onStates.length === 3 && onStates.every((s) => s.streaming === true && s.scene.shadows === true && s.scene.postProcess === true && s.scene.triangleCulling === true && s.material?.pbr === true && s.material?.postProcess === true && s.material?.hdrTarget === true && s.shadow?.enabled === true && s.shadow?.mapSize === 1024), JSON.stringify(onStates.map((s) => ({ streaming: s.streaming, scene: s.scene, shadow: s.shadow?.enabled, map: s.shadow?.mapSize, material: s.material }))));
        addCheck('flags.triCullGpu', onStates.length === 3 && onStates.every((s) => s.triCull?.enabled === true && s.triCull.inputTriangles > 0 && s.triCull.visibleTriangles > 0 && s.triCull.overflow === 0 && s.triCull.drawArgs?.[0] === 3 && s.triCull.drawArgs?.[1] === s.triCull.visibleTriangles) && onStates.some((s) => s.triCull.cullRate > 0), JSON.stringify(onStates.map((s) => ({ triCull: s.triCull }))));
        addCheck('flags.errors0', on.state.consoleErrors.length === 0 && on.state.pageErrors.length === 0 && on.state.requestFailures.length === 0 && onSnap.world.diagnostics.validationErrors.length === 0, JSON.stringify({ console: on.state.consoleErrors.slice(0, 3), page: on.state.pageErrors.slice(0, 3), reqFailed: on.state.requestFailures.slice(0, 3), validation: onSnap.world.diagnostics.validationErrors.slice(0, 2) }));

        // 流式关闭画质开关对照：确认为参数真实生效（不是恒定开启）且阴影带来可见画面差异
        const off = await openWorldPage('streaming=1&shadows=0&tricull=0&budget=8&feedbackInterval=2', 'world-streaming-flags-off');

        await off.page.evaluate(async () => window.__vmWorld.waitStreamingConverged({ maxIterations: 15, timeoutMs: 4000 }));
        await off.page.evaluate(() => window.__vmWorld.setHudVisible(false));
        await off.page.evaluate(() => window.__vmWorld.requestRender());
        await off.page.waitForTimeout(200);
        const offShot = await shot(off.page, '1061c-world-streaming-flags-off.png', { scenario: 'world-streaming-flags-off' });
        const offSnap = await off.page.evaluate(async () =>
        {
            const states = await window.__vmWorld.getRuntimeStates();

            return { world: window.__vmWorld.getSnapshot(), states };
        });
        const offStates = offSnap.states ?? [];
        const flagsDiff = compareImages(onShot.png, offShot.png);

        addCheck('flags.offApplied', offSnap.world.shadows === false && offSnap.world.triangleCulling === false && offStates.length === 3 && offStates.every((s) => s.shadow?.enabled === false && s.triCull === null), JSON.stringify({ world: { shadows: offSnap.world.shadows, triangleCulling: offSnap.world.triangleCulling }, states: offStates.map((s) => ({ shadow: s.shadow?.enabled, triCull: s.triCull })) }));
        addCheck('flags.screenshotNonBg', onShot.entry.nonBackgroundRatio > 0.02, `nonBg=${(onShot.entry.nonBackgroundRatio * 100).toFixed(2)}%`);
        addCheck('flags.shadowVisualDiff', flagsDiff.strongDiffRatio > 0.002, JSON.stringify(flagsDiff));
        addCheck('flags.offErrors0', off.state.consoleErrors.length === 0 && off.state.pageErrors.length === 0 && off.state.requestFailures.length === 0 && offSnap.world.diagnostics.validationErrors.length === 0, JSON.stringify({ console: off.state.consoleErrors.slice(0, 3), page: off.state.pageErrors.slice(0, 3), reqFailed: off.state.requestFailures.slice(0, 3) }));

        // 静态同参数对照（流式与静态参数一致生效）
        const stat = await openWorldPage('streaming=0&shadows=1&tricull=1', 'world-static-flags-on');

        await stat.page.evaluate(() => window.__vmWorld.setHudVisible(false));
        await stat.page.waitForTimeout(600);
        const statShot = await shot(stat.page, '1061c-world-static-flags-on.png', { scenario: 'world-static-flags-on' });
        const parityDiff = compareImages(onShot.png, statShot.png);

        addCheck('flags.staticParity', parityDiff.strongDiffRatio < 0.02, JSON.stringify(parityDiff));
        addCheck('flags.staticErrors0', stat.state.consoleErrors.length === 0 && stat.state.pageErrors.length === 0 && stat.state.requestFailures.length === 0, JSON.stringify({ console: stat.state.consoleErrors.slice(0, 3), page: stat.state.pageErrors.slice(0, 3), reqFailed: stat.state.requestFailures.slice(0, 3) }));

        report.scenarios.worldStreamingFlags = {
            converged: conv,
            on: { snapshot: { requested: onSnap.world.requested, shadows: onSnap.world.shadows, triangleCulling: onSnap.world.triangleCulling, scenes: onSnap.world.scenes }, states: onStates, screenshot: onShot.entry },
            off: { snapshot: { shadows: offSnap.world.shadows, triangleCulling: offSnap.world.triangleCulling }, states: offStates, screenshot: offShot.entry },
            diffOnOff: flagsDiff,
            staticParity: parityDiff,
        };
        await on.context.close();
        await off.context.close();
        await stat.context.close();
    }

    // ------------------------------------------------------------------
    // 场景 B：单资产失败错误隔离（拦截第二个资产区间返回 500）
    // ------------------------------------------------------------------
    const defaultRangePlan = report.scenarios.worldStreamingDefault?.rangePlan;

    if (defaultRangePlan?.assets?.length >= 2)
    {
        const plan = defaultRangePlan;
        const failAsset = plan.assets[1];
        const s = await openWorldPage('streaming=1&budget=8', 'world-streaming-error-isolation', async (route) =>
        {
            const range = route.request().headers().range || '';
            const m = /bytes=(\d+)-(\d+)/.exec(range);

            if (m)
            {
                const start = Number(m[1]);

                if (start >= failAsset.entry.offset && start < failAsset.entry.offset + failAsset.entry.length)
                {
                    await route.fulfill({ status: 500, contentType: 'text/plain', body: 'injected asset failure' });

                    return;
                }
            }
            await route.continue();
        });

        const conv = await s.page.evaluate(async () => window.__vmWorld.waitStreamingConverged({ maxIterations: 12, timeoutMs: 4000 }));
        const snap = await s.page.evaluate(() => ({ world: window.__vmWorld.getSnapshot(), streaming: window.__vmWorld.getStreamingSnapshot() }));
        const st = snap.streaming;
        const worldSt = st.world?.stats ?? null;

        await shot(s.page, '1059b-world-streaming-error-isolation.png', { scenario: 'world-streaming-error-isolation', converged: conv });
        const activeRuntimes = st.runtimes.filter((r) => r.active);

        addCheck('isolation.ready', snap.world.ready === true && st.active === true, JSON.stringify({ ready: snap.world.ready, active: st.active }));
        addCheck('isolation.oneAssetFailed', worldSt?.failedAssetCount === 1 && worldSt?.openedAssetCount === 2 && (st.world?.assetErrors?.length ?? 0) === 1, JSON.stringify(st.world?.assetErrors ?? []));
        addCheck('isolation.otherAssetsContinue', activeRuntimes.length === 2 && activeRuntimes.every((r) => r.active && r.workerMode === 'worker' && (r.pool?.residentSlots ?? 0) > 0) && conv.filter(Boolean).length === 2, JSON.stringify({ runtimes: st.runtimes.length, active: activeRuntimes.length, conv }));
        // 注入的 500 响应会由浏览器自身产生一条 "Failed to load resource ... 500" 控制台记录（预期）；
        // 断言应用级 console/page/validation 错误为 0，并把注入导致的预期资源错误单独记录。
        const injectedResourceErrors = s.state.consoleErrors.filter((e) => /status of 500/.test(e));
        const appConsoleErrors = s.state.consoleErrors.filter((e) => !/status of 500/.test(e));

        addCheck('isolation.errors0', appConsoleErrors.length === 0 && s.state.pageErrors.length === 0 && snap.world.diagnostics.validationErrors.length === 0, JSON.stringify({ appConsole: appConsoleErrors.slice(0, 3), injectedResourceErrors: injectedResourceErrors.length, page: s.state.pageErrors.slice(0, 3), validation: snap.world.diagnostics.validationErrors.slice(0, 2) }));
        report.scenarios.worldStreamingErrorIsolation = {
            converged: conv,
            worldStats: worldSt,
            assetErrors: st.world?.assetErrors ?? [],
            injectedResourceErrors: injectedResourceErrors.length,
            runtimeSummaries: st.runtimes.map(simplifyRuntime),
        };
        await s.context.close();
    }

    // ------------------------------------------------------------------
    // 场景 C：流式回退（世界缺失 → 单资产静态回退）
    // ------------------------------------------------------------------
    {
        const s = await openWorldPage('streaming=1&world=../../virtual-mesh/world/does-not-exist.vwp1&fallback=../../virtual-mesh/citadel_128.vgm', 'world-streaming-fallback');
        const snap = await s.page.evaluate(() => ({ world: window.__vmWorld.getSnapshot(), streaming: window.__vmWorld.getStreamingSnapshot() }));

        addCheck('fallback.ready', snap.world.ready === true && snap.world.fallback !== null, JSON.stringify({ ready: snap.world.ready, fallback: snap.world.fallback?.reason }));
        addCheck('fallback.streamingInactive', snap.streaming.requested === true && snap.streaming.active === false && typeof snap.streaming.fallbackReason === 'string' && snap.streaming.fallbackReason.length > 0, JSON.stringify({ active: snap.streaming.active, reason: snap.streaming.fallbackReason }));
        addCheck('fallback.singleAssetRendered', snap.world.runtimes === 1 && snap.world.fallback?.assetUrl?.includes('citadel_128'), JSON.stringify(snap.world.fallback));
        addCheck('fallback.errors0', s.state.consoleErrors.length === 0 && s.state.pageErrors.length === 0 && snap.world.diagnostics.validationErrors.length === 0, JSON.stringify({ console: s.state.consoleErrors.slice(0, 3), page: s.state.pageErrors.slice(0, 3), validation: snap.world.diagnostics.validationErrors.slice(0, 2) }));
        report.scenarios.worldStreamingFallback = {
            fallback: snap.world.fallback,
            streaming: { requested: snap.streaming.requested, active: snap.streaming.active, fallbackReason: snap.streaming.fallbackReason },
        };
        await s.context.close();
    }

    // ------------------------------------------------------------------
    // 场景 D：10M+ 大资产浏览器实测（--large-asset，citadel_1024.vgc）
    //  D1 收敛配置（预算 48 MB，能容纳默认视角需求）与 D2 压力预算（24 MB，需求 > 容量，如实记录 churn/未收敛）
    // ------------------------------------------------------------------
    if (report.meta.largeAsset)
    {
        const largeFile = report.meta.largeAsset.fileName;
        const runLarge = async ({ budgetMB, view, framesToWait, convergeTimeoutMs, convergeMaxIterations, prefix, name, expectConverged }) =>
        {
            const s = await openStreamingPage(
                `asset=../../virtual-mesh/${largeFile}&streaming=1&budget=${budgetMB}&workers=4&feedbackInterval=4&feedbackThrottle=adaptive&ghost=1&ringSize=32768&view=${view}`,
                name,
            );
            // 等待首屏页驻留/反馈：保持渲染循环提交（requestRender）以形成真实 feedback 闭环
            const initial = await s.page.evaluate(async () =>
            {
                const deadline = performance.now() + 20000;

                while (performance.now() < deadline)
                {
                    window.__vmStream.requestRender();
                    await new Promise((resolve) => setTimeout(resolve, 100));
                    const st = window.__vmStream.getStreamingStats();

                    if (st && st.active && (st.controller?.pagesInstalled ?? 0) > 0 && (st.controller?.feedbackReads ?? 0) > 0) break;
                }
                const st0 = window.__vmStream.getStreamingStats();

                return {
                    firstFeedbackMs: st0?.firstFeedbackMs ?? 0,
                    firstPageInstallMs: st0?.firstPageInstallMs ?? 0,
                    feedbackReads: st0?.controller?.feedbackReads ?? 0,
                    pagesInstalled: st0?.controller?.pagesInstalled ?? 0,
                };
            });
            const conv = await s.page.evaluate(async ({ timeoutMs, maxIterations }) =>
            {
                const ok = await Promise.race([
                    window.__vmStream.waitForConverged({ maxIterations, timeoutMs }),
                    new Promise((resolve) => setTimeout(() => resolve('TIMEOUT'), timeoutMs + 6000)),
                ]);

                return ok;
            }, { timeoutMs: convergeTimeoutMs, maxIterations: convergeMaxIterations });
            const frames = await s.page.evaluate(async (count) =>
            {
                window.__vmStream.setAutoRotate(true);
                await window.__vmStream.waitFrames(count);
                const hud = window.__vmStream.getHud();

                window.__vmStream.setAutoRotate(false);

                return { frameDtP50: hud.frameDtP50, frameDtP95: hud.frameDtP95, submitP50: hud.submitP50, submitP95: hud.submitP95, renderedFrames: hud.renderedFrames };
            }, framesToWait);
            const snap = await s.page.evaluate(() =>
            {
                const st = window.__vmStream.getStreamingStats();
                const hud = window.__vmStream.getHud();
                const rangeLog = window.__vmStream.getRangeLog();
                const mem = performance.memory ? { usedJSHeapSize: performance.memory.usedJSHeapSize, totalJSHeapSize: performance.memory.totalJSHeapSize } : null;

                return { stats: st, loadStats: window.__vmStream.getInfo().loadStats, hud: { memoryStats: hud.memoryStats, gpuStats: hud.gpuStats, verification: hud.verification }, rangeLog, mem, diagnostics: hud.diagnostics };
            });

            await shot(s.page, `1059b-${name}.png`, { scenario: name, asset: largeFile, budgetMB, view, converged: conv });

            const st = snap.stats;
            const c = st?.controller ?? null;
            const pool = st?.pool ?? null;
            const rangeLog = snap.rangeLog ?? [];
            const range206 = rangeLog.filter((e) => e.status === 206).length;
            const rangeFull = rangeLog.filter((e) => e.kind === 'full').length;
            const rangeErr = rangeLog.filter((e) => e.kind === 'error').length;

            log(`[${name}] asset=${largeFile} pages=${st?.totalPages} budget=${st?.budgetMB}MB view=${view} conv=${conv} resident=${pool?.residentSlots}/${pool?.capacitySlots} evictions=${pool?.evictions} hit=${pool && pool.hitRate !== undefined ? (pool.hitRate * 100).toFixed(1) + '%' : '?'} range206=${range206} reqs=${st?.rangeRequestsTotal} bytes=${st?.rangeBytesFetched}`);
            addCheck(`${prefix}.streamingActive`, st?.active === true && st?.assetKind === 'vgc-streaming' && (st?.totalPages ?? 0) >= 1000, JSON.stringify({ active: st?.active, kind: st?.assetKind, pages: st?.totalPages, bytes: st?.totalAssetBytes }));
            addCheck(`${prefix}.rangeAll206`, rangeLog.length > 0 && range206 > 0 && rangeFull === 0 && rangeErr === 0, JSON.stringify({ rangeLog: rangeLog.length, r206: range206, full: rangeFull, err: rangeErr, totalRequests: st?.rangeRequestsTotal, bytes: st?.rangeBytesFetched }));
            addCheck(`${prefix}.worker`, st?.workerMode === 'worker' && (st?.workerCount ?? 0) > 0 && (st?.asset?.worker?.workerJobs ?? 0) > 0 && (st?.asset?.mainThreadDecodeMs ?? -1) === 0, JSON.stringify({ mode: st?.workerMode, workers: st?.workerCount, jobs: st?.asset?.worker?.workerJobs, mainMs: st?.asset?.mainThreadDecodeMs }));
            addCheck(`${prefix}.budgetBounded`, !!pool && pool.residentSlots <= pool.capacitySlots && pool.budgetBytes === budgetMB * 1024 * 1024 && (st?.controller?.pagesInstalled ?? 0) > 0, JSON.stringify({ budget: pool?.budgetBytes, capacity: pool?.capacitySlots, resident: pool?.residentSlots, peak: pool?.peakResidentSlots, installed: st?.controller?.pagesInstalled, evictions: pool?.evictions, deferred: st?.controller?.deferredRequests, rejected: st?.controller?.pagesRejectedBudget }));
            addCheck(`${prefix}.firstPageInstalled`, (st?.firstPageInstallMs ?? 0) > 0 && (st?.firstFeedbackMs ?? 0) > 0, JSON.stringify({ firstFeedbackMs: st?.firstFeedbackMs, firstPageInstallMs: st?.firstPageInstallMs, firstConvergedMs: st?.firstConvergedMs, readings: initial }));
            addCheck(`${prefix}.throttleAndGhostStats`, c?.feedbackThrottleMode === 'adaptive' && (c?.feedbackSkippedReads ?? 0) >= 0 && typeof c?.ghostBypassEnabled === 'boolean', JSON.stringify({ throttle: c?.feedbackThrottleMode, skipped: c?.feedbackSkippedReads, idleSkips: c?.feedbackIdleSkips, reads: c?.feedbackReads, effectiveInterval: c?.feedbackEffectiveIntervalFrames, adaptiveInc: c?.feedbackAdaptiveIncreases, ghostEnabled: c?.ghostBypassEnabled, ghostAncestors: c?.ghostAncestorsSkipped, ghostEdges: c?.ghostBypassedEdges }));
            addCheck(`${prefix}.noErrors`, s.state.consoleErrors.length === 0 && s.state.pageErrors.length === 0 && s.state.requestFailures.length === 0 && (snap.diagnostics?.validationErrors?.length ?? 0) === 0, JSON.stringify({ console: s.state.consoleErrors.slice(0, 3), page: s.state.pageErrors.slice(0, 2), reqFailed: s.state.requestFailures.slice(0, 2), validation: (snap.diagnostics?.validationErrors ?? []).slice(0, 2) }));
            addCheck(`${prefix}.screenshotNonBg`, report.screenshots[report.screenshots.length - 1].nonBackgroundRatio > 0.01, `nonBg=${(report.screenshots[report.screenshots.length - 1].nonBackgroundRatio * 100).toFixed(2)}%`);
            if (expectConverged)
            {
                // 收敛后自动旋转 120 帧会改变相机需求（后续帧新增少量页属正常），
                // 因此以 waitForConverged 返回值 + controller.converged 为准，记录快照时未解决页数供核对。
                addCheck(`${prefix}.converged`, conv === true && c?.converged === true, JSON.stringify({ conv, converged: c?.converged, unresolvedAtSnapshot: c?.lastUnresolvedPages, firstConvergedMs: st?.firstConvergedMs, demand: c?.lastDemandPages, resident: pool?.residentSlots, cap: pool?.capacitySlots }));
            }

            const scenario = {
                asset: report.meta.largeAsset,
                budgetMB,
                view,
                expectConverged,
                converged: conv === true,
                convergeResult: conv,
                initial,
                frames,
                stats: st,
                sourceTriangles: snap.loadStats?.sourceTriangles ?? null,
                runtimeSummary: simplifyRuntime(st),
                rangeLogSummary: {
                    total: rangeLog.length,
                    logCapNote: 'DEMO rangeLog 上限 6000；统计以 stats.rangeRequestsTotal 为准',
                    status206: range206,
                    full200: rangeFull,
                    errors: rangeErr,
                    bytes: rangeLog.reduce((n, e) => n + (e.bytes || 0), 0),
                    sample: rangeLog.slice(0, 12),
                },
                memory: { jsHeap: snap.mem, engine: snap.hud.memoryStats, gpu: snap.hud.gpuStats },
                verification: snap.hud.verification,
                network: { requests: s.state.assetRequests.length, responses: s.state.assetResponses.length, all206: s.state.assetResponses.length > 0 && s.state.assetResponses.every((r) => r.status === 206) },
                diagnostics: snap.diagnostics,
            };

            await s.context.close();

            return scenario;
        };

        // D1：收敛配置（96 MB 预算；ringSize=32768 完整反馈下默认视角需求 ~1,141 页，容量 1,396 槽可容纳）
        report.scenarios.largeStreaming = await runLarge({
            budgetMB: 96,
            view: 'default',
            framesToWait: 120,
            convergeTimeoutMs: 30000,
            convergeMaxIterations: 150,
            prefix: 'large',
            name: 'large-streaming-converged-96mb',
            expectConverged: true,
        });
        // D2：压力预算（32 MB；容量 465 槽 < 默认视角需求 1,141 页，验证预算约束/淘汰/延迟不崩溃，如实记录未收敛）
        report.scenarios.largeStreamingPressure = await runLarge({
            budgetMB: 32,
            view: 'default',
            framesToWait: 60,
            convergeTimeoutMs: 8000,
            convergeMaxIterations: 30,
            prefix: 'largePressure',
            name: 'large-streaming-pressure-32mb',
            expectConverged: false,
        });
    }
    else
    {
        log('[large-streaming] 未提供 --large-asset，跳过 10M+ 实测（报告如实标注）');
        report.scenarios.largeStreaming = { skipped: true, reason: '未提供 --large-asset' };
    }

    const failed = report.checks.filter((c) => !c.pass);

    report.summary = {
        finishedAt: new Date().toISOString(),
        totalChecks: report.checks.length,
        passed: report.checks.length - failed.length,
        failed: failed.length,
        result: failed.length === 0 ? 'PASS' : 'FAIL',
        failedChecks: failed.map((c) => ({ id: c.id, detail: c.detail })),
    };
    log(`RESULT: ${report.summary.result} (${report.summary.passed}/${report.summary.totalChecks})`);
    writeFileSync(join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
    if (reportJsonPath)
    {
        mkdirSync(dirname(reportJsonPath), { recursive: true });
        writeFileSync(reportJsonPath, `${JSON.stringify(report, null, 2)}\n`);
        log(`report-json → ${reportJsonPath}`);
    }
    writeFileSync(join(outDir, 'run.log'), `${runLog.join('\n')}\n`);
    if (failed.length > 0) process.exitCode = 1;
}

try
{
    await main();
}
catch (err)
{
    log(`FATAL: ${err instanceof Error ? err.stack || err.message : String(err)}`);
    report.summary = { result: 'ERROR', error: String(err instanceof Error ? err.message : err) };
    writeFileSync(join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
    process.exitCode = 1;
}
finally
{
    if (browser) await browser.close().catch(() => {});
    if (vite) vite.kill();
    if (tempLargeCopy && existsSync(tempLargeCopy))
    {
        rmSync(tempLargeCopy, { force: true });
        log(`[large-asset] 已清理临时复制 ${tempLargeCopy}`);
    }
}
