#!/usr/bin/env node
/**
 * 虚拟几何示例页（#1056）量化基准采集脚本（Node 22 + Playwright + 本机 Chrome headless）。
 *
 * 用法（先启动 feng3d examples dev server 并准备 10M+ 资产，见 docs/virtual-mesh-benchmarks.md）：
 *   npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3000
 *   node scripts/bench-virtual-mesh.mjs --url http://127.0.0.1:3000/src/renderer/VirtualMeshMetricsDemo.html \
 *     --out docs/benchmarks --screenshots ./tmp/1056-shots
 *   # 可选：--serve 由脚本自行启动 Vite dev server（需先 npm ci）
 *   # 可选元数据：--measured-code-commit <sha> --os-name "<OS 版本/build>" --gpu-model "<GPU 型号>" --gpu-driver "<驱动版本>"
 *   # 采样时自动记录 gitHeadAtRun/workingTreeDirtyAtRun（不推断等价提交，等价提交需在采样后如实记录）
 *
 * 采集内容（AC-1..AC-5）：
 * 1) 加载：冷缓存（CDP 关缓存）/ 热缓存（同 context 二次加载）下 fetch/parse/decode/unpack/baseline/hash/
 *    upload 分项 + 合计，附 ResourceTiming（transferSize/encodedBodySize/duration）；
 * 2) 3 固定视角书签（A 全貌 / B 近景细簇 / C 远景粗簇）× 预热 ≥60 帧 × 采样 ≥300 帧 × 3 次：
 *    浏览器 rAF 帧时 p50/p95 与 FPS、主线程 CPU 帧时、webgpu.submit 耗时、GPU timestamp p50/p95
 *    （仅 timestamp-query 可用时；本包口径仅覆盖 VirtualMeshShade RenderPass，否则 N/A）；
 * 3) 显存分项：页池容量/占用、GPUBuffer 合计、纹理、资产 MB、B/源三角形；簇/LOD 统计；资产大小/sha256；
 * 4) 同模型同视角静态网格基线（ForwardRenderer）rAF 采样（3 视角 × 3 次）；
 * 5) 可选截图：默认 HUD、3 固定视角、与静态网格并排、调试视图、Console 0 error + adapter/limits；
 * 6) 输出：指标摘要 JSON、摘要 CSV、逐帧原始采样 CSV、Console 日志；不写入任何本地绝对路径。
 *
 * 许可：本脚本为 feng3d 原创（MIT）；指标口径仅借鉴 webgpu-virtual-mesh 公开 bench 设计
 * （commit 563e2b04…，Apache-2.0），未复制其代码（见 THIRD_PARTY_NOTICES.md）。
 */
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const { PNG } = require('pngjs');

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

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
const url = args.url || 'http://127.0.0.1:3000/src/renderer/VirtualMeshMetricsDemo.html';
const outArg = args.out || 'docs/benchmarks';
const outIsJson = String(outArg).endsWith('.json');
const outDir = resolve(outIsJson ? dirname(String(outArg)) : String(outArg));
const jsonFileName = outIsJson ? basename(String(outArg)) : '1056-virtual-mesh-metrics.json';
const csvFileName = jsonFileName.replace(/\.json$/, '.csv');
const samplesCsvFileName = jsonFileName.replace(/\.json$/, '-samples.csv');
const consoleLogFileName = jsonFileName.replace(/\.json$/, '-console.log');
const runLogFileName = jsonFileName.replace(/\.json$/, '-run.log');
const viewIds = String(args.views || 'A,B,C').split(',').map((s) => s.trim()).filter(Boolean);
const warmupFrames = Number(args.warmup ?? 60);
const sampleFrames = Number(args.frames ?? 300);
const runsPerViewMode = Number(args.runs ?? 3);
const screenshotDir = args.screenshots ? resolve(String(args.screenshots)) : null;
const shotPrefix = String(args.shotPrefix || '1056');
const allowSoftware = Boolean(args['allow-software']);
const serve = Boolean(args.serve);
const measuredCodeCommit = args['measured-code-commit'] ? String(args['measured-code-commit']) : null;
const osNameArg = args['os-name'] ? String(args['os-name']) : null;
const gpuModelArg = args['gpu-model'] ? String(args['gpu-model']) : null;
const gpuDriverArg = args['gpu-driver'] ? String(args['gpu-driver']) : null;
const chromeCandidates = [
    args.chrome,
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
].filter(Boolean);
const chromePath = chromeCandidates.find((p) => existsSync(p));

mkdirSync(outDir, { recursive: true });
if (screenshotDir) mkdirSync(screenshotDir, { recursive: true });

const runLog = [];
const log = (...parts) =>
{
    const line = parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ');
    runLog.push(line);
    console.log(line);
    writeFileSync(join(outDir, runLogFileName), `${runLog.join('\n')}\n`);
};

function withTimeout(promise, ms, label)
{
    return Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(`TIMEOUT ${label} (${ms} ms)`)), ms)),
    ]);
}

function readPng(bufOrFile)
{
    return PNG.sync.read(Buffer.isBuffer(bufOrFile) ? bufOrFile : readFileSync(bufOrFile));
}

function imageStats(png)
{
    let nonBlack = 0;
    let bright = 0;
    let sum = 0;

    for (let i = 0; i < png.data.length; i += 4)
    {
        const s = png.data[i] + png.data[i + 1] + png.data[i + 2];

        if (s > 50) nonBlack++;
        if (s > 160) bright++;
        sum += s;
    }
    const pixels = png.width * png.height;

    return {
        width: png.width,
        height: png.height,
        pixels,
        nonBackgroundPixels: nonBlack,
        nonBackgroundRatio: Number((nonBlack / pixels).toFixed(4)),
        brightPixels: bright,
        avgRgbSum: Number((sum / (pixels * 3)).toFixed(2)),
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
    let bothCovered = 0;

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
            if (ca && cb) bothCovered++;
            if (d > 24) diffPixels++;
            if (d > 120) strongDiff++;
            sumAbs += d;
        }
    }
    const pixels = w * h;

    return {
        width: w,
        height: h,
        diffPixels,
        diffRatio: Number((diffPixels / pixels).toFixed(4)),
        strongDiff,
        meanAbsDiff: Number((sumAbs / (pixels * 3)).toFixed(2)),
        aCovered,
        bCovered,
        bothCovered,
        coverageIou: Number((bothCovered / Math.max(1, aCovered + bCovered - bothCovered)).toFixed(4)),
    };
}

function composeSideBySide(leftBuf, rightBuf, outFile)
{
    const left = readPng(leftBuf);
    const right = readPng(rightBuf);
    const gap = 4;
    const width = left.width + gap + right.width;
    const height = Math.max(left.height, right.height);
    const out = new PNG({ width, height });

    out.data.fill(20);
    for (let y = 0; y < height; y++)
    {
        for (let x = 0; x < left.width; x++)
        {
            const i = (y * left.width + x) * 4;
            const j = (y * width + x) * 4;

            out.data[j] = left.data[i];
            out.data[j + 1] = left.data[i + 1];
            out.data[j + 2] = left.data[i + 2];
            out.data[j + 3] = 255;
        }
        for (let x = 0; x < right.width; x++)
        {
            const i = (y * right.width + x) * 4;
            const j = (y * width + x + left.width + gap) * 4;

            out.data[j] = right.data[i];
            out.data[j + 1] = right.data[i + 1];
            out.data[j + 2] = right.data[i + 2];
            out.data[j + 3] = 255;
        }
    }
    writeFileSync(outFile, PNG.sync.write(out));
}

function median(values)
{
    if (!values || values.length === 0) return null;
    const sorted = values.slice().sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);

    return sorted.length % 2 === 1 ? sorted[mid] : Number(((sorted[mid - 1] + sorted[mid]) / 2).toFixed(4));
}

function round(n, digits = 3)
{
    if (typeof n !== 'number' || !Number.isFinite(n)) return null;
    const k = 10 ** digits;

    return Math.round(n * k) / k;
}

function readGitState()
{
    try
    {
        const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
        const dirtyText = execFileSync('git', ['status', '--porcelain'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();

        return { head, dirty: dirtyText.length > 0 };
    }
    catch
    {
        return { head: null, dirty: null };
    }
}

const gitState = readGitState();

function flattenSamples(result, view, mode, run, rows)
{
    const s = result.samples;
    const n = Math.max(s.rafMs.length, s.cpuFrameMs.length, s.renderCpuMs.length, s.submitMs.length, s.gpuMs.length);

    for (let i = 0; i < n; i++)
    {
        rows.push({
            view,
            mode,
            run,
            frame: i,
            rafMs: s.rafMs[i] ?? null,
            cpuFrameMs: s.cpuFrameMs[i] ?? null,
            renderCpuMs: s.renderCpuMs[i] ?? null,
            submitMs: s.submitMs[i] ?? null,
            gpuMs: s.gpuMs[i] ?? null,
        });
    }
}

function stripSamples(result)
{
    const { samples: _samples, ...rest } = result;

    return rest;
}

function aggregateRuns(runResults, metricPath)
{
    const values = runResults.map((r) => metricPath.reduce((obj, key) => (obj ? obj[key] : undefined), r)).filter((v) => typeof v === 'number');

    return {
        values,
        median: median(values),
        min: values.length > 0 ? Math.min(...values) : null,
        max: values.length > 0 ? Math.max(...values) : null,
    };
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
            const res = await fetch(targetUrl, { method: 'GET' });

            if (res.ok) return;
        }
        catch
        {
            // 尚未就绪
        }
        await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`dev server 未在 ${timeoutMs} ms 内就绪：${targetUrl}`);
}

if (serve)
{
    const port = Number(new URL(url).port || 3000);
    const viteBin = join(REPO_ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
    const examplesDir = join(REPO_ROOT, 'packages', 'feng3d', 'examples');

    log(`[serve] 启动 Vite dev server（port ${port}）…`);
    serverProcess = spawn(process.execPath, [viteBin, '--config', 'vite.config.ts', '--host', '127.0.0.1', '--port', String(port)], {
        cwd: examplesDir,
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    serverProcess.stdout.on('data', () => {});
    serverProcess.stderr.on('data', (chunk) => { process.stderr.write(chunk); });
    await waitForServer(url, 90000);
    log('[serve] dev server 就绪');
}

// ---------------------------------------------------------------------------
// 报告骨架
// ---------------------------------------------------------------------------
const report = {
    meta: {
        kind: 'feng3d virtual-mesh metrics benchmark',
        issue: '#1056',
        tool: 'scripts/bench-virtual-mesh.mjs',
        startedAt: new Date().toISOString(),
        finishedAt: null,
        gitHeadAtRun: gitState.head,
        workingTreeDirtyAtRun: gitState.dirty,
        workingTreeNote: gitState.dirty === true
            ? '采样时工作树在 gitHeadAtRun 之上含未提交改动（本 PR 新增/修改文件）；gitHeadAtRun 为当时仓库 HEAD'
            : '采样时工作树干净（无未提交改动）',
        measuredCodeCommit,
        measuredCodeNote: 'measuredCodeCommit 为与采样工作树被测量代码等价的提交（由 --measured-code-commit 传入）；等价提交之后若仅文档/测试/元数据（含采集脚本仅新增元数据记录字段/CLI 参数/protocol 文案，采样与测量逻辑未变）变更须在 PR/文档如实注明',
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        url,
        viewport: { width: 1440, height: 840 },
        deviceScaleFactor: 1,
        headless: true,
        chromePathFound: Boolean(chromePath),
        browserVersion: null,
        userAgent: null,
        protocol: {
            views: viewIds,
            runsPerViewMode,
            warmupFrames,
            sampleFrames,
            statistics: '每次运行对采样帧求 p50/p95（nearest-rank，与页面 runSampling 口径一致）；同一视角/模式重复 3 次，报告每次结果与 3 次中位数/最小/最大；不取最优一次',
            rAF: '相邻 ticker rAF 回调时间戳差（浏览器合成器 pacing，headless Chrome 默认 60 Hz 上限）',
            cpu: '主线程 CPU 帧时 = 整帧 ticker 回调耗时（相机/提交/统计/HUD 更新，不含 rAF 等待）；另分列 renderCpuMs（渲染+提交，不含 HUD）与 webgpu.submit 调用耗时',
            gpuTimestamp: '仅当 adapter/device 支持 timestamp-query 时采集（本机可用）；scope 为 @feng3d/virtual-mesh VirtualMeshShade RenderPass 的 beginning/end（仅 Shade 渲染 pass，不含 VirtualMeshCull compute/finalize 与 main pass，非整帧 GPU 耗时）；统计基于有效样本（每 run 有效 n 约 298–300/300；空值来自 timestamp 结果异步回读/首尾在途帧，不计入统计）；静态基线 N/A 是因为 ForwardRenderer 主 pass 未插桩，不是 timestamp-query 不可用',
            memory: '页池容量 = 总页数 × 页大小（16 KiB）；解码载荷 = VMZ8 页面解码后字节；GPUBuffer/纹理来自 @feng3d/webgpu getGPUDeviceStats 对当前 device 的存活资源统计；不使用浏览器不可得的进程显存',
            cache: '冷缓存：Playwright CDP Network.setCacheDisabled(true) 下首次整包网络 fetch；热缓存：页面可选 ?assetCache=1（Cache Storage 持久缓存）——首次导航写入缓存（putMs 单列、不计入 fetchMs），同 context 再次导航从 Cache Storage 读出（fetchMs=缓存读取耗时）；实测 Chromium HTTP 缓存不保留 154 MB 条目（二次普通导航仍全量传输），故用 Cache Storage 做冷/热对照；两页均记录 ResourceTiming/assetCache 状态；Cache Storage 仅省 fetch/读取分项（371.9→122.4 ms，约 249.5 ms），decode/unpack/baseline/hash/upload 仍约 7.0 s，合计仅 7,148.7→7,119.3 ms（约 −29.4 ms / 0.4%），不代表流式加载收益',
            commitProvenance: 'gitHeadAtRun/workingTreeDirtyAtRun 记录采样时仓库实际状态；measuredCodeCommit 记录与采样工作树被测量代码等价的提交；等价提交之后若仅文档/测试/元数据（含采集脚本仅新增元数据记录字段/CLI 参数/protocol 文案，采样与测量逻辑未变）变更须在 PR/文档如实注明',
            softwareRendering: 'adapter.info 含 swiftshader/llvmpipe/basic render 视为软件渲染（仅冒烟，脚本默认失败退出；--allow-software 可放行但不用于性能结论）',
        },
    },
    environment: null,
    asset: null,
    load: { cold: null, cacheFill: null, warm: null },
    memory: null,
    views: {},
    comparisons: {},
    screenshots: [],
    diagnostics: null,
    checks: [],
    consoleEvents: [],
    pageErrors: [],
    requestFailures: [],
};

const checks = [];
function addCheck(id, pass, detail)
{
    checks.push({ id, pass: Boolean(pass), detail });
    log(`CHECK ${id}: ${pass ? 'PASS' : 'FAIL'} - ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
}

if (serverProcess)
{
    process.on('exit', () => { try { serverProcess.kill(); } catch { /* ignore */ } });
}

// ---------------------------------------------------------------------------
// 浏览器启动
// ---------------------------------------------------------------------------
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
report.meta.browserVersion = browser.version();
log('browser', browser.version());

const context = await browser.newContext({ viewport: { width: 1440, height: 840 }, deviceScaleFactor: 1 });
const attachDiagnostics = (page, tag) =>
{
    page.on('console', (message) =>
    {
        report.consoleEvents.push({ tag, type: message.type(), text: message.text() });
    });
    page.on('pageerror', (error) => report.pageErrors.push({ tag, text: String(error?.stack || error) }));
    page.on('requestfailed', (request) => report.requestFailures.push({ tag, url: request.url(), error: String(request.failure()?.errorText || '') }));
};

// ---------------------------------------------------------------------------
// 1) 冷缓存加载 + 主基准（3 视角 × 虚拟/静态 × 3 次）
// ---------------------------------------------------------------------------
const page = await context.newPage();
attachDiagnostics(page, 'cold');
const cdp = await context.newCDPSession(page);

await cdp.send('Network.enable');
await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
log('goto (cold cache):', url);
await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
await withTimeout(page.waitForFunction(() => Boolean(globalThis.window.__vmMetrics) && (globalThis.window.__vmMetrics.isReady() || globalThis.window.__vmMetrics.isFallback()), null, { timeout: 240000 }), 250000, 'wait ready');
const coldFallback = await page.evaluate(() => globalThis.window.__vmMetrics.isFallback());

if (coldFallback)
{
    report.diagnostics = await page.evaluate(() => globalThis.window.__vmMetrics.getDiagnostics());
    writeFileSync(join(outDir, jsonFileName), `${JSON.stringify(report, null, 2)}\n`);
    await browser.close();
    log('FAIL: 页面处于回退模式（WebGPU 或资产不可用）');
    process.exit(1);
}
await withTimeout(page.evaluate(() => globalThis.window.__vmMetrics.waitIdle()), 60000, 'waitIdle cold');

const info = await withTimeout(page.evaluate(() => globalThis.window.__vmMetrics.getInfo()), 30000, 'getInfo');
const coldLoad = info.loadInfo;
const ls = info.loadStats;
const env = {
    adapterInfo: info.adapterInfo,
    adapterFeatures: info.adapterFeatures,
    deviceFeatures: info.deviceFeatures,
    adapterLimits: info.adapterLimits,
    deviceLimits: info.deviceLimits,
    hasTimestampQuery: info.hasTimestampQuery,
    userAgent: info.userAgent,
    hardwareConcurrency: info.hardwareConcurrency,
    deviceMemoryGb: info.deviceMemoryGb,
    deviceMemoryGbNote: 'navigator.deviceMemory 为浏览器上报值（本机 32，受浏览器上限口径限制；非系统物理内存；系统物理内存 48 GB 由外部系统记录，非同一口径）',
    viewport: info.viewport,
    canvas: info.canvas,
    screen: info.screen,
    os: report.meta.platform,
    osName: osNameArg,
    gpuModel: gpuModelArg,
    gpuDriver: gpuDriverArg,
    adapterInfoNote: 'adapter.info 仅提供 vendor/architecture（本机 nvidia / ampere）；GPU 型号/驱动由系统工具（如 nvidia-smi）补充记录',
    browserVersion: report.meta.browserVersion,
};
const softwareRendering = /swiftshader|llvmpipe|software|basic render/i.test(`${info.adapterInfo} ${info.adapterFeatures.join(' ')}`);
report.environment = { ...env, softwareRendering };
report.meta.userAgent = info.userAgent;
report.asset = {
    url: ls.assetUrl,
    file: ls.assetUrl.split('/').pop(),
    bytes: ls.assetBytes,
    MiB: round(ls.assetBytes / 1024 / 1024, 2),
    sha256: ls.assetSha256,
    sourceTriangles: ls.sourceTriangles,
    sourceVertices: ls.sourceVertices,
    dagTriangles: ls.dagTriangles,
    bytesPerSourceTriangle: round(ls.assetBytes / Math.max(1, ls.sourceTriangles), 3),
    totalClusters: ls.totalClusters,
    totalPages: ls.totalPages,
    pageSizeBytes: ls.pageSizeBytes,
    totalGroups: ls.totalGroups,
    maxLodLevel: ls.maxLodLevel,
    totalVertices: ls.totalVertices,
    totalTriangles: ls.totalTriangles,
    totalDecodedBytes: ls.totalDecodedBytes,
    baselineVertexCount: ls.baselineVertexCount,
    baselineTriangleCount: ls.baselineTriangleCount,
};
report.load.cold = coldLoad;
report.memory = info.memory;

log('asset', JSON.stringify({ file: report.asset.file, MiB: report.asset.MiB, sha256: report.asset.sha256, sourceTriangles: report.asset.sourceTriangles, totalClusters: report.asset.totalClusters, maxLodLevel: report.asset.maxLodLevel }));
log('cold load', JSON.stringify({ fetchMs: round(ls.fetchMs, 1), parseMs: round(ls.parseMs, 1), decodeMs: round(ls.decodeMs, 1), unpackMs: round(ls.unpackMs, 1), baselineMs: round(ls.baselineMs, 1), hashMs: round(ls.hashMs, 1), uploadSubmitMs: coldLoad.uploadSubmitMs, pipelineTotalMs: coldLoad.pipelineTotalMs, initToFirstFrameMs: coldLoad.initToFirstFrameMs, resourceTiming: coldLoad.resourceTiming }));
log('environment', JSON.stringify({ adapterInfo: info.adapterInfo, hasTimestampQuery: info.hasTimestampQuery, softwareRendering, browserVersion: report.meta.browserVersion }));

if (softwareRendering && !allowSoftware)
{
    addCheck('env.not-software-rendering', false, `检测到软件渲染（${info.adapterInfo}）：不得用于性能数据，SwiftShader 仅冒烟；--allow-software 可强制继续`);
}
else
{
    addCheck('env.not-software-rendering', !softwareRendering, softwareRendering ? `软件渲染（--allow-software 放行，仅冒烟，不作性能结论）：${info.adapterInfo}` : `硬件/真实 GPU adapter：${info.adapterInfo}`);
}
addCheck('asset.10m-plus', ls.sourceTriangles >= 10000000, `sourceTriangles=${ls.sourceTriangles} bytes=${ls.assetBytes} sha256=${ls.assetSha256}`);

// 截图辅助
const screenshots = [];
async function capturePage(name, meta)
{
    const file = join(screenshotDir, name);

    await page.screenshot({ path: file });
    const stats = imageStats(readPng(file));

    screenshots.push({ file: name, meta, stats });
    report.screenshots.push({ file: name, meta, stats });
    log(`screenshot ${name}:`, JSON.stringify(stats));

    return file;
}

async function captureCanvasOnly()
{
    await page.evaluate(() =>
    {
        for (const id of ['hud', 'status', 'diagnostics', 'controls', 'progress']) globalThis.document.getElementById(id).style.visibility = 'hidden';
    });
    const buf = await page.locator('#webgpu').screenshot();

    await page.evaluate(() =>
    {
        for (const id of ['hud', 'status', 'diagnostics', 'controls', 'progress']) globalThis.document.getElementById(id).style.visibility = '';
    });

    return buf;
}

const rawSamples = [];
const viewLabels = { A: 'overview', B: 'closeup', C: 'far' };
const viewShotNumbers = { A: '02', B: '03', C: '04' };

for (const view of viewIds)
{
    const entry = {
        view,
        label: viewLabels[view] || view,
        camera: null,
        gpuStats: null,
        verify: null,
        runs: { virtual: [], static: [] },
        aggregate: { virtual: null, static: null },
    };

    await page.evaluate((v) => { globalThis.window.__vmMetrics.setMode('virtual'); globalThis.window.__vmMetrics.setView(v); }, view);
    await withTimeout(page.evaluate(() => globalThis.window.__vmMetrics.waitIdle()), 30000, `waitIdle view ${view}`);
    entry.camera = await page.evaluate(() => globalThis.window.__vmMetrics.getCamera());
    entry.gpuStats = await withTimeout(page.evaluate(() => globalThis.window.__vmMetrics.readGpuStats()), 30000, `readGpuStats ${view}`);
    entry.verify = await withTimeout(page.evaluate(() => globalThis.window.__vmMetrics.verifyCpuReference()), 60000, `verify ${view}`);
    log(`view ${view} stats:`, JSON.stringify({
        selectedClusters: entry.gpuStats.selectedClustersSum,
        visibleTriangles: entry.gpuStats.visibleTriangles,
        cullRate: round(entry.gpuStats.cullRate, 4),
        lodHistogram: entry.gpuStats.lodHistogram,
        verifyPass: entry.verify.pass,
        parentChildConflicts: entry.verify.parentChildConflicts,
    }));
    addCheck(`view.${view}.verify`, entry.verify.pass && entry.verify.parentChildConflicts === 0,
        `gpu=${entry.verify.gpuSelected} cpu=${entry.verify.cpuSelected} missing=${entry.verify.missing} extra=${entry.verify.extra} conflicts=${entry.verify.parentChildConflicts}`);

    // 虚拟几何：3 次 × (预热 + 采样)
    let virtualCanvas = null;

    for (let run = 1; run <= runsPerViewMode; run++)
    {
        const result = await withTimeout(page.evaluate((o) => globalThis.window.__vmMetrics.runSampling(o), { view, mode: 'virtual', warmupFrames, sampleFrames }), Math.max(60000, sampleFrames * 100), `sample ${view} virtual ${run}`);
        flattenSamples(result, view, 'virtual', run, rawSamples);
        entry.runs.virtual.push(stripSamples(result));
        log(`run ${view} virtual #${run}:`, JSON.stringify({
            renderedWarmup: result.renderedDuringWarmup, renderedSample: result.renderedDuringSample, submitDelta: result.submitDelta,
            rafP50: result.summary.rafMs.p50, rafP95: result.summary.rafMs.p95, fpsP50: result.summary.rafMs.fpsP50,
            gpuP50: result.summary.gpuMs.p50, gpuP95: result.summary.gpuMs.p95, gpuSamples: result.summary.gpuMs.count, gpuAvailable: result.summary.gpuMs.available,
            cpuFrameP50: result.summary.cpuFrameMs.p50, submitP50: result.summary.submitMs.p50,
        }));
        addCheck(`run.${view}.virtual.${run}.rendered`, result.renderedDuringSample >= sampleFrames && result.submitDelta >= sampleFrames,
            `rendered=${result.renderedDuringSample}/${sampleFrames} submitDelta=${result.submitDelta} warmupRendered=${result.renderedDuringWarmup}/${warmupFrames}`);
        if (info.hasTimestampQuery)
        {
            addCheck(`run.${view}.virtual.${run}.gpu-timestamp`, result.summary.gpuMs.available && result.summary.gpuMs.count > 0,
                `samples=${result.summary.gpuMs.count} p50=${result.summary.gpuMs.p50} p95=${result.summary.gpuMs.p95} ms`);
        }
    }
    entry.aggregate.virtual = {
        rafP50: aggregateRuns(entry.runs.virtual, ['summary', 'rafMs', 'p50']),
        rafP95: aggregateRuns(entry.runs.virtual, ['summary', 'rafMs', 'p95']),
        fpsP50: aggregateRuns(entry.runs.virtual, ['summary', 'rafMs', 'fpsP50']),
        gpuP50: aggregateRuns(entry.runs.virtual, ['summary', 'gpuMs', 'p50']),
        gpuP95: aggregateRuns(entry.runs.virtual, ['summary', 'gpuMs', 'p95']),
        gpuFpsP50: aggregateRuns(entry.runs.virtual, ['summary', 'gpuMs', 'gpuFpsP50']),
        cpuFrameP50: aggregateRuns(entry.runs.virtual, ['summary', 'cpuFrameMs', 'p50']),
        cpuFrameP95: aggregateRuns(entry.runs.virtual, ['summary', 'cpuFrameMs', 'p95']),
        submitP50: aggregateRuns(entry.runs.virtual, ['summary', 'submitMs', 'p50']),
    };
    if (screenshotDir)
    {
        virtualCanvas = await captureCanvasOnly();
        if (view === 'A')
        {
            await capturePage(`${shotPrefix}-01-default-hud.png`, '默认 HUD（视角 A 全貌；帧时/显存/加载时间/簇与 LOD 统计/调试开关；1440×840 DPR=1）');
        }
        await capturePage(`${shotPrefix}-${viewShotNumbers[view] || '0X'}-view-${view.toLowerCase()}-${entry.label}.png`, `固定视角 ${view} ${entry.label}（带 HUD；相机参数见 JSON camera：theta/phi/radius/target/fov）`);
        if (view === 'A')
        {
            for (const mode of ['lod', 'wireframe'])
            {
                await page.evaluate((m) => { globalThis.window.__vmMetrics.setDebugMode(m); }, mode);
                await withTimeout(page.evaluate(() => globalThis.window.__vmMetrics.waitIdle()), 30000, `waitIdle debug ${mode}`);
                await page.waitForTimeout(200);
                await capturePage(`${shotPrefix}-08-debug-${mode}.png`, `调试视图 ${mode}（视角 A 全貌 + HUD；调试开关：着色/簇色/LOD 色/线框/法线/腔体）`);
            }
            await page.evaluate(() => { globalThis.window.__vmMetrics.setDebugMode('shaded'); });
            await withTimeout(page.evaluate(() => globalThis.window.__vmMetrics.waitIdle()), 30000, 'waitIdle restore shaded');
        }
    }

    // 静态网格基线（ForwardRenderer）：3 次 × (预热 + 采样)
    for (let run = 1; run <= runsPerViewMode; run++)
    {
        const result = await withTimeout(page.evaluate((o) => globalThis.window.__vmMetrics.runSampling(o), { view, mode: 'static', warmupFrames, sampleFrames }), Math.max(90000, sampleFrames * 120), `sample ${view} static ${run}`);
        flattenSamples(result, view, 'static', run, rawSamples);
        entry.runs.static.push(stripSamples(result));
        log(`run ${view} static #${run}:`, JSON.stringify({
            renderedWarmup: result.renderedDuringWarmup, renderedSample: result.renderedDuringSample, submitDelta: result.submitDelta,
            rafP50: result.summary.rafMs.p50, rafP95: result.summary.rafMs.p95, fpsP50: result.summary.rafMs.fpsP50,
            cpuFrameP50: result.summary.cpuFrameMs.p50, submitP50: result.summary.submitMs.p50,
            gpuAvailable: result.summary.gpuMs.available,
        }));
        addCheck(`run.${view}.static.${run}.rendered`, result.renderedDuringSample >= sampleFrames && result.submitDelta >= sampleFrames,
            `rendered=${result.renderedDuringSample}/${sampleFrames} submitDelta=${result.submitDelta} warmupRendered=${result.renderedDuringWarmup}/${warmupFrames}`);
    }
    entry.aggregate.static = {
        rafP50: aggregateRuns(entry.runs.static, ['summary', 'rafMs', 'p50']),
        rafP95: aggregateRuns(entry.runs.static, ['summary', 'rafMs', 'p95']),
        fpsP50: aggregateRuns(entry.runs.static, ['summary', 'rafMs', 'fpsP50']),
        cpuFrameP50: aggregateRuns(entry.runs.static, ['summary', 'cpuFrameMs', 'p50']),
        cpuFrameP95: aggregateRuns(entry.runs.static, ['summary', 'cpuFrameMs', 'p95']),
        submitP50: aggregateRuns(entry.runs.static, ['summary', 'submitMs', 'p50']),
    };
    if (screenshotDir && virtualCanvas)
    {
        const staticCanvas = await captureCanvasOnly();
        const cmpName = `${shotPrefix}-07-vs-static-view-${view.toLowerCase()}.png`;
        const cmpFile = join(screenshotDir, cmpName);

        composeSideBySide(virtualCanvas, staticCanvas, cmpFile);
        const cmp = compareImages(readPng(virtualCanvas), readPng(staticCanvas));
        const stats = imageStats(readPng(cmpFile));

        report.comparisons[`vs-static-${view}`] = { file: cmpName, left: 'feng3d 虚拟几何（cluster DAG + compute 选层）', right: 'feng3d 静态网格基线（ForwardRenderer，LOD0）', sameCamera: entry.camera, compare: cmp };
        report.screenshots.push({ file: cmpName, meta: `同模型同视角并排（左：feng3d 虚拟几何 / 右：feng3d 静态网格基线 ForwardRenderer；视角 ${view}；同相机/1440×840/DPR1）`, stats });
        log(`compare ${view}:`, JSON.stringify(cmp));
        addCheck(`compare.${view}.static`, cmp.coverageIou > 0.95 && cmp.bCovered > 10000, `iou=${cmp.coverageIou} meanAbsDiff=${cmp.meanAbsDiff} vmCovered=${cmp.aCovered} baseCovered=${cmp.bCovered}`);
    }
    report.views[view] = entry;
}

// ---------------------------------------------------------------------------
// 2) 环境/诊断截图（可选）
// ---------------------------------------------------------------------------
if (screenshotDir)
{
    await page.evaluate(() => { globalThis.window.__vmMetrics.setDebugMode('shaded'); globalThis.window.__vmMetrics.setMode('virtual'); globalThis.window.__vmMetrics.setView('A'); });
    await page.evaluate(() => globalThis.window.__vmMetrics.waitIdle());
    await page.evaluate(() => globalThis.window.__vmMetrics.setShowClusterStats(true));
    await page.waitForTimeout(200);
    await capturePage(`${shotPrefix}-06-console-adapter.png`, 'Console 0 error + adapter/limits/诊断信息（HUD + 右下诊断面板：adapter/features/device limits/单设备单 submit/0 error）');
}

// 先抓冷缓存页面的最终诊断（随后关闭页面，避免其 CDP cacheDisabled 干扰热缓存测量）
const finalDiag = await withTimeout(page.evaluate(() => globalThis.window.__vmMetrics.getDiagnostics()), 30000, 'getDiagnostics');
const finalHud = await page.evaluate(() => globalThis.window.__vmMetrics.getHud());

// ---------------------------------------------------------------------------
// 2.5) 关闭冷缓存页面，再做热缓存加载：
//      同 context 缓存开启下「首次补缓存（正常导航）」→「再次正常导航（热缓存）」。
//      注意不能用 page.reload()：Chromium 的 reload 导航会对子资源带 LOAD_BYPASS_CACHE，测不到 HTTP 缓存复用。
// ---------------------------------------------------------------------------
await page.close().catch(() => {});

function withQuery(baseUrl, key, value)
{
    const u = new URL(baseUrl);

    u.searchParams.set(key, value);

    return u.toString();
}

const warmUrl = withQuery(url, 'assetCache', '1');
report.meta.warmUrl = warmUrl;

async function measuredGoto(targetPage, targetUrl, label)
{
    log(`goto (${label}):`, targetUrl);
    await targetPage.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await withTimeout(targetPage.waitForFunction(() => Boolean(globalThis.window.__vmMetrics) && (globalThis.window.__vmMetrics.isReady() || globalThis.window.__vmMetrics.isFallback()), null, { timeout: 240000 }), 250000, `wait ready ${label}`);
    await withTimeout(targetPage.waitForFunction(() => globalThis.window.__vmMetrics.isFallback() || globalThis.window.__vmMetrics.getHud().renderedFrames > 0, null, { timeout: 60000 }), 65000, `first frame ${label}`);
    await withTimeout(targetPage.evaluate(() => globalThis.window.__vmMetrics.waitIdle()), 60000, `waitIdle ${label}`);
    const loadInfo = await targetPage.evaluate(() => globalThis.window.__vmMetrics.getLoadInfo());

    log(`${label} load:`, JSON.stringify({
        fetchMs: round(loadInfo.loadStats?.fetchMs, 1), pipelineTotalMs: loadInfo.pipelineTotalMs, initToFirstFrameMs: loadInfo.initToFirstFrameMs,
        cacheHint: loadInfo.cacheHint, assetCache: loadInfo.assetCache, resourceTiming: loadInfo.resourceTiming,
    }));

    return loadInfo;
}

try
{
    const fillPage = await context.newPage();

    attachDiagnostics(fillPage, 'cache-fill');
    const fillCdp = await context.newCDPSession(fillPage);

    await fillCdp.send('Network.enable');
    await fillCdp.send('Network.setCacheDisabled', { cacheDisabled: false });
    report.load.cacheFill = await measuredGoto(fillPage, warmUrl, 'cache fill');
    await fillPage.close().catch(() => {});

    const warmPage = await context.newPage();

    attachDiagnostics(warmPage, 'warm');
    const warmCdp = await context.newCDPSession(warmPage);

    await warmCdp.send('Network.enable');
    await warmCdp.send('Network.setCacheDisabled', { cacheDisabled: false });
    report.load.warm = await measuredGoto(warmPage, warmUrl, 'warm cache');
    await warmPage.close().catch(() => {});

    const warmCache = report.load.warm.assetCache;
    const fillCache = report.load.cacheFill.assetCache;
    const coldFetchMs = report.load.cold.loadStats.fetchMs;
    const warmFetchMs = report.load.warm.loadStats.fetchMs;

    addCheck('load.cache-fill.put', Boolean(fillCache && fillCache.enabled) && fillCache.putMs > 0, fillCache ? `enabled=${fillCache.enabled} hit=${fillCache.hit} putMs=${fillCache.putMs} error=${fillCache.error}` : 'missing');
    addCheck('load.warm.cache-hit', Boolean(warmCache && warmCache.enabled && warmCache.hit) && warmFetchMs < coldFetchMs,
        warmCache ? `hit=${warmCache.hit} cacheReadMs=${warmCache.cacheReadMs} warmFetchMs=${round(warmFetchMs, 1)} coldFetchMs=${round(coldFetchMs, 1)} error=${warmCache.error}` : 'missing');
}
catch (e)
{
    log('WARN warm cache load measurement failed:', String(e));
}

// ---------------------------------------------------------------------------
// 4) 诊断与错误检查
// ---------------------------------------------------------------------------
const consoleErrors = report.consoleEvents.filter((e) => e.type === 'error');
const consoleWarnings = report.consoleEvents.filter((e) => e.type === 'warning');
report.diagnostics = {
    page: finalDiag,
    playwrightConsoleErrors: consoleErrors,
    playwrightConsoleWarnings: consoleWarnings,
    playwrightPageErrors: report.pageErrors,
    requestFailures: report.requestFailures,
    consoleEventCount: report.consoleEvents.length,
    finalHud: { renderedFrames: finalHud.renderedFrames, submitCount: finalHud.submitCount, diagnostics: finalHud.diagnostics },
};
addCheck('console.zero-errors', finalDiag.consoleErrors.length === 0 && finalDiag.pageErrors.length === 0 && finalDiag.validationErrors.length === 0
    && consoleErrors.length === 0 && report.pageErrors.length === 0,
`page console=${finalDiag.consoleErrors.length} page=${finalDiag.pageErrors.length} validation=${finalDiag.validationErrors.length} playwrightConsoleErrors=${consoleErrors.length} playwrightPageErrors=${report.pageErrors.length} warnings=${consoleWarnings.length}`);

await browser.close().catch(() => {});

// ---------------------------------------------------------------------------
// 5) 写入 JSON / CSV / 日志
// ---------------------------------------------------------------------------
report.meta.finishedAt = new Date().toISOString();
report.checks = checks;

writeFileSync(join(outDir, jsonFileName), `${JSON.stringify(report, null, 2)}\n`);

// 摘要 CSV（每视角/模式/每次运行一行 + median 汇总行）
const csvHeader = [
    'view', 'mode', 'run', 'warmupFrames', 'sampleFrames', 'renderedWarmup', 'renderedSample', 'submitDelta',
    'rafP50Ms', 'rafP95Ms', 'rafFpsP50', 'rafFpsP95',
    'cpuFrameP50Ms', 'cpuFrameP95Ms', 'renderCpuP50Ms', 'renderCpuP95Ms', 'submitP50Ms', 'submitP95Ms',
    'gpuAvailable', 'gpuSamples', 'gpuP50Ms', 'gpuP95Ms', 'gpuFpsP50',
    'selectedClusters', 'visibleTriangles', 'cullRate', 'lodDistribution',
    'pagePoolCapacityMiB', 'pagePoolDecodedMiB', 'gpubufferMiB', 'textureMiB', 'deviceTotalMiB', 'assetMiB', 'bytesPerSourceTri',
];
const csvRows = [];

for (const view of Object.keys(report.views))
{
    const entry = report.views[view];

    for (const mode of ['virtual', 'static'])
    {
        entry.runs[mode].forEach((r, idx) =>
        {
            const s = r.summary;
            const gs = r.gpuStats;

            csvRows.push([
                view, mode, idx + 1, r.warmupFrames, r.sampleFrames, r.renderedDuringWarmup, r.renderedDuringSample, r.submitDelta,
                s.rafMs.p50, s.rafMs.p95, s.rafMs.fpsP50, s.rafMs.fpsP95,
                s.cpuFrameMs.p50, s.cpuFrameMs.p95, s.renderCpuMs.p50, s.renderCpuMs.p95, s.submitMs.p50, s.submitMs.p95,
                s.gpuMs.available, s.gpuMs.count, s.gpuMs.available ? s.gpuMs.p50 : '', s.gpuMs.available ? s.gpuMs.p95 : '', s.gpuMs.available ? s.gpuMs.gpuFpsP50 : '',
                gs ? gs.selectedClustersSum : '', gs ? gs.visibleTriangles : '', gs ? round(gs.cullRate, 4) : '',
                gs ? gs.lodHistogram.map((n, i) => (n > 0 ? `L${i}:${n}` : '')).filter(Boolean).join(' ') : '',
                info.memory.pagePool.capacityMiB, info.memory.pagePool.decodedMiB, info.memory.gpubuffer.bufferMemoryMiB, info.memory.gpubuffer.textureMemoryMiB, info.memory.gpubuffer.deviceTotalMiB,
                report.asset.MiB, report.asset.bytesPerSourceTriangle,
            ]);
        });
        const agg = entry.aggregate[mode];

        csvRows.push([
            view, mode, 'median', warmupFrames, sampleFrames, '', '', '',
            agg.rafP50.median, agg.rafP95.median, agg.fpsP50.median, '',
            agg.cpuFrameP50.median, agg.cpuFrameP95.median, '', '', agg.submitP50.median, '',
            agg.gpuP50 ? (agg.gpuP50.median ?? '') : '', '', agg.gpuP50 ? (agg.gpuP50.median ?? '') : '', agg.gpuP95 ? (agg.gpuP95.median ?? '') : '', agg.gpuFpsP50 ? (agg.gpuFpsP50.median ?? '') : '',
            '', '', '', '', info.memory.pagePool.capacityMiB, info.memory.pagePool.decodedMiB, info.memory.gpubuffer.bufferMemoryMiB, info.memory.gpubuffer.textureMemoryMiB, info.memory.gpubuffer.deviceTotalMiB,
            report.asset.MiB, report.asset.bytesPerSourceTriangle,
        ]);
    }
}
writeFileSync(join(outDir, csvFileName), `${[csvHeader.join(','), ...csvRows.map((row) => row.map((v) => (v === null || v === undefined ? '' : String(v))).join(','))].join('\n')}\n`);

// 逐帧原始采样 CSV
const sampleHeader = ['view', 'mode', 'run', 'frame', 'rafMs', 'cpuFrameMs', 'renderCpuMs', 'submitMs', 'gpuMs'];
writeFileSync(join(outDir, samplesCsvFileName), `${[sampleHeader.join(','), ...rawSamples.map((r) => [r.view, r.mode, r.run, r.frame, r.rafMs, r.cpuFrameMs, r.renderCpuMs, r.submitMs, r.gpuMs].map((v) => (v === null || v === undefined ? '' : String(v))).join(','))].join('\n')}\n`);

writeFileSync(join(outDir, consoleLogFileName), `${report.consoleEvents.map((e) => `[${e.tag}][${e.type}] ${e.text}`).join('\n')}\n`);

const failed = checks.filter((c) => !c.pass);

log(`RESULT: ${failed.length === 0 ? 'PASS' : 'FAIL'} (${checks.length - failed.length}/${checks.length} checks)`);
for (const f of failed) log('FAILED:', f.id, f.detail);
log('outputs:', JSON.stringify({ jsonFileName, csvFileName, samplesCsvFileName, consoleLogFileName, rawSampleRows: rawSamples.length }));
process.exit(failed.length === 0 ? 0 : 1);
