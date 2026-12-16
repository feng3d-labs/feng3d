#!/usr/bin/env node
/**
 * 虚拟几何运行时最小闭环（#1055）自动验证脚本（Node 22 + Playwright + 本机 Chrome headless）。
 *
 * 用法（先启动 feng3d examples dev server 并准备 10M+ 资产）：
 *   npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3000
 *   node packages/feng3d/examples/src/renderer/virtualMeshVerify.mjs \
 *     --url http://127.0.0.1:3000/src/renderer/VirtualMeshDemo.html --out ./vm-evidence
 *
 * 产物：report.json、console-log.txt、run.log、截图 1055-*.png（含并排对照图与回退图）。
 * 退出码 0 = 全部断言通过；1 = 有失败项。
 *
 * 覆盖 AC：
 * - AC-1：10M+ 资产加载/显示、HUD 源三角形/选中簇/绘制三角形、0 validation/console error；
 * - AC-2：近景/远景同视角「虚拟几何 vs 静态网格基线（ForwardRenderer）」并排图 + 像素差异统计；
 * - AC-3：4 桶 firstVertex(0/512/1024/1536) 计数、indirect 参数回读、CPU 参考逐簇一致、
 *         父子簇互斥冲突=0、调试视图（簇色/LOD 色/线框）、自动旋转关键帧 + rAF/GPU 帧时；
 * - AC-4：静止 60 rAF 零提交（submitCount/version 不变）、源码无自建 device/context/submit、
 *         0 error、无 WebGPU 回退提示、资产缺失回退现有网格路径；
 * - AC-5：0.1× / 1× / 10× 尺度统计 + CPU 校验 + 截图。
 */
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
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

        if (!key.startsWith('--')) continue;
        const name = key.slice(2);
        const next = argv[i + 1];

        if (!next || next.startsWith('--')) out[name] = true;
        else { out[name] = next; i++; }
    }

    return out;
}

const args = parseArgs(process.argv.slice(2));
const baseUrl = args.url || 'http://127.0.0.1:3000/src/renderer/VirtualMeshDemo.html';
const outDir = resolve(args.out || './vm-evidence');
const repoRoot = resolve(new URL('../../../../..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const chromeCandidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
].filter(Boolean);
const chromePath = chromeCandidates.find((p) => existsSync(p));

mkdirSync(outDir, { recursive: true });

const runLog = [];
const log = (...parts) =>
{
    const line = parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ');
    runLog.push(line);
    console.log(line);
    writeFileSync(join(outDir, 'run.log'), `${runLog.join('\n')}\n`);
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

    return { width: png.width, height: png.height, nonBlack, bright, avg: Number((sum / (png.width * png.height * 3)).toFixed(2)) };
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

function listFilesRecursive(dir, filter)
{
    const out = [];

    if (!existsSync(dir)) return out;
    for (const entry of readdirSync(dir, { withFileTypes: true }))
    {
        const full = join(dir, entry.name);

        if (entry.isDirectory())
        {
            if (entry.name === 'node_modules' || entry.name === 'lib' || entry.name === 'dist') continue;
            out.push(...listFilesRecursive(full, filter));
        }
        else if (filter(full)) out.push(full);
    }

    return out;
}

const report = {
    meta: {
        startedAt: new Date().toISOString(),
        url: baseUrl,
        outDir,
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        chromePath: chromePath || '(playwright channel: chrome)',
    },
    screenshots: [],
    consoleEvents: [],
    pageErrors: [],
    requestFailures: [],
    checks: [],
    steps: {},
};

function addCheck(id, pass, detail)
{
    report.checks.push({ id, pass: Boolean(pass), detail });
    log(`CHECK ${id}: ${pass ? 'PASS' : 'FAIL'} - ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
}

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
const page = await context.newPage();
page.on('console', (message) =>
{
    report.consoleEvents.push({ type: message.type(), text: message.text() });
});
page.on('pageerror', (error) => report.pageErrors.push(String(error?.stack || error)));
page.on('requestfailed', (request) => report.requestFailures.push(`${request.url()} ${request.failure()?.errorText || ''}`));

const shot = async (name, opts = {}) =>
{
    const file = join(outDir, name);
    const buffer = opts.canvasOnly ? null : await page.screenshot({ path: file });

    if (!opts.canvasOnly) report.screenshots.push({ name, meta: opts.meta || '' });

    return buffer;
};
const captureCanvas = async () =>
{
    // 隐藏覆盖在 canvas 上的 DOM 面板，仅截取 WebGPU 画布区域
    await page.evaluate(() =>
    {
        for (const id of ['hud', 'status', 'diagnostics', 'controls', 'progress']) document.getElementById(id).style.visibility = 'hidden';
    });
    const buf = await page.locator('#webgpu').screenshot();
    await page.evaluate(() =>
    {
        for (const id of ['hud', 'status', 'diagnostics', 'controls', 'progress']) document.getElementById(id).style.visibility = '';
    });

    return buf;
};
const screenshots = [];

/**
 * 触发一次响应式状态修改并等待随之产生的渲染提交（避免固定「先 set 再 waitFrames(1)」在
 * 帧已经于两次 evaluate 往返之间渲染完成时永久等待）。
 */
async function renderAndWait(action, label)
{
    const before = await page.evaluate(() => window.__vm.getHud().renderedFrames);

    await action();
    await withTimeout(page.waitForFunction((b) => window.__vm.getHud().renderedFrames > b, before, { timeout: 30000, polling: 30 }), 35000, label);
    await withTimeout(page.evaluate(() => window.__vm.waitIdle()), 20000, `${label} idle`);
}

// ---------------------------------------------------------------------------
// 1) 主页面：加载 10M+ 资产
// ---------------------------------------------------------------------------
log('goto main page:', baseUrl);
await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
await withTimeout(page.waitForFunction(() => window.__vm && window.__vm.isReady(), { timeout: 180000 }), 200000, 'wait ready');
await withTimeout(page.evaluate(() => window.__vm.waitIdle()), 30000, 'waitIdle after load');
await page.waitForTimeout(400);

const info = await withTimeout(page.evaluate(() => window.__vm.getInfo()), 15000, 'getInfo');
const hud0 = await withTimeout(page.evaluate(() => window.__vm.getHud()), 15000, 'getHud');
report.steps.environment = {
    adapterInfo: info.adapterInfo,
    adapterFeatures: info.adapterFeatures,
    deviceFeatures: info.deviceFeatures,
    adapterLimits: info.adapterLimits,
    deviceLimits: info.deviceLimits,
    canvas: info.canvas,
    hasTimestampQuery: info.hasTimestampQuery,
    loadStats: info.loadStats,
    memoryStats: hud0.memoryStats,
    uploadSubmitMs: hud0.loadStats ? undefined : undefined,
};

const ls = info.loadStats;

log('loadStats', JSON.stringify({
    assetBytes: ls.assetBytes, sha256: ls.assetSha256, sourceTriangles: ls.sourceTriangles, totalClusters: ls.totalClusters,
    totalPages: ls.totalPages, maxLodLevel: ls.maxLodLevel, totalVertices: ls.totalVertices, totalTriangles: ls.totalTriangles,
    decodeMs: Math.round(ls.decodeMs), unpackMs: Math.round(ls.unpackMs), baselineMs: Math.round(ls.baselineMs), fetchMs: Math.round(ls.fetchMs),
}));

addCheck('AC-1.asset-10m', ls.sourceTriangles >= 10000000, `sourceTriangles=${ls.sourceTriangles} assetBytes=${ls.assetBytes} sha256=${ls.assetSha256}`);

// 默认视角：统计 + CPU 参考 + 截图 图 1
const gpuDefault = await withTimeout(page.evaluate(() => window.__vm.readGpuStats()), 15000, 'readGpuStats default');
const verifyDefault = await withTimeout(page.evaluate(() => window.__vm.verifyCpuReference()), 30000, 'verify default');
await page.evaluate(() => window.__vm.waitIdle());
await page.waitForTimeout(300);
await shot('1055-01-overview-hud.png', { meta: '默认视角 + HUD（源三角形/总簇/选中簇/绘制三角形/桶/帧时/显存/加载耗时）' });

report.steps.default = { gpu: gpuDefault, verify: verifyDefault, hud: await page.evaluate(() => window.__vm.getHud()) };

addCheck('AC-1.selected>0', gpuDefault.selectedClustersSum > 0 && gpuDefault.visibleTriangles > 0,
    `selectedClusters=${gpuDefault.selectedClustersSum} visibleTriangles=${gpuDefault.visibleTriangles}`);
addCheck('AC-1.buckets-consistent', gpuDefault.selectedClusters === gpuDefault.selectedClustersSum
    && [0, 1, 2, 3].every((b) => gpuDefault.indirectArgs[b * 5 + 1] === gpuDefault.bucketCounts[b]
        && gpuDefault.indirectArgs[b * 5 + 0] === [144, 252, 336, 384][b]
        && gpuDefault.indirectArgs[b * 5 + 2] === 0
        && gpuDefault.indirectArgs[b * 5 + 3] === [0, 512, 1024, 1536][b]
        && gpuDefault.indirectArgs[b * 5 + 4] === 0),
`indirectArgs=${JSON.stringify(gpuDefault.indirectArgs)} buckets=${JSON.stringify(gpuDefault.bucketCounts)}`);
addCheck('AC-3.cpu-reference-default', verifyDefault.pass,
    `gpu=${verifyDefault.gpuSelected} cpu=${verifyDefault.cpuSelected} missing=${verifyDefault.missing} extra=${verifyDefault.extra} bucketMismatch=${verifyDefault.bucketCountMismatch} parentChildConflicts=${verifyDefault.parentChildConflicts}`);
addCheck('AC-3.parent-child-exclusive-default', verifyDefault.parentChildConflicts === 0,
    `conflicts=${verifyDefault.parentChildConflicts} selectedGroups=${verifyDefault.selectedGroupCount} samples=${JSON.stringify(verifyDefault.conflictSamples)}`);

// ---------------------------------------------------------------------------
// 2) AC-2：近景 / 远景 同视角对比（虚拟几何 vs 静态网格基线 ForwardRenderer）
// ---------------------------------------------------------------------------
const views = [
    { name: 'near', label: '近景（细簇 LOD0/1）', shot: '1055-02', shotFile: '1055-02-compare-near.png' },
    { name: 'far', label: '远景（粗簇 LOD）', shot: '1055-03', shotFile: '1055-03-compare-far.png' },
];

for (const v of views)
{
    await renderAndWait(() => page.evaluate((name) => window.__vm.setView(name), v.name), `render ${v.name}`);
    const gpuVm = await withTimeout(page.evaluate(() => window.__vm.readGpuStats()), 15000, `stats ${v.name}`);
    const verifyVm = await withTimeout(page.evaluate(() => window.__vm.verifyCpuReference()), 30000, `verify ${v.name}`);
    await page.waitForTimeout(250);
    const vmFull = await shot(`1055-${v.name === 'near' ? '02a' : '03a'}-vm-${v.name}-hud.png`, { meta: `虚拟几何 ${v.label} 全页 + HUD` });
    const vmCanvas = await captureCanvas();

    // 静态网格基线（ForwardRenderer）
    await renderAndWait(() => page.evaluate(() => window.__vm.setMode('static')), `render static ${v.name}`);
    await page.waitForTimeout(250);
    await shot(`1055-${v.name === 'near' ? '02b' : '03b'}-baseline-${v.name}-hud.png`, { meta: `静态网格基线（ForwardRenderer）${v.label} 全页 + HUD` });
    const baseCanvas = await captureCanvas();

    // 回到虚拟几何
    await renderAndWait(() => page.evaluate(() => window.__vm.setMode('virtual')), `render back ${v.name}`);

    composeSideBySide(vmCanvas, baseCanvas, join(outDir, v.shotFile));
    report.screenshots.push({ name: v.shotFile, meta: `左：feng3d 虚拟几何 / 右：feng3d 静态网格基线（ForwardRenderer），同一相机/分辨率 1440x840/DPR1` });
    const cmp = compareImages(readPng(vmCanvas), readPng(baseCanvas));
    const statsVm = { gpu: gpuVm, verify: verifyVm };

    if (!report.steps.views) report.steps.views = {};
    report.steps.views[v.name] = { ...statsVm, compare: cmp };

    log(`view ${v.name}:`, JSON.stringify({
        buckets: gpuVm.bucketCounts, tris: gpuVm.visibleTriangles, lod: gpuVm.lodHistogram,
        verifyPass: verifyVm.pass, conflicts: verifyVm.parentChildConflicts, compare: cmp,
    }));
    addCheck(`AC-2.${v.name}.baseline-rendered`, cmp.bCovered > 10000 && cmp.aCovered > 10000,
        `vmCovered=${cmp.aCovered} baselineCovered=${cmp.bCovered} coverageIou=${cmp.coverageIou} meanAbsDiff=${cmp.meanAbsDiff}`);
    addCheck(`AC-2.${v.name}.vm-correct`, verifyVm.pass && verifyVm.parentChildConflicts === 0,
        `gpu=${verifyVm.gpuSelected} cpu=${verifyVm.cpuSelected} conflicts=${verifyVm.parentChildConflicts}`);
    addCheck(`AC-3.${v.name}.lod-buckets`, gpuVm.selectedClustersSum > 0 && gpuVm.visibleTriangles > 0,
        `selected=${gpuVm.selectedClustersSum} tris=${gpuVm.visibleTriangles} lod=${JSON.stringify(gpuVm.lodHistogram)}`);
}

// ---------------------------------------------------------------------------
// 3) AC-3：调试视图（簇色 / LOD 色 / 线框），默认视角或中景
// ---------------------------------------------------------------------------
await renderAndWait(() => page.evaluate(() => window.__vm.setView('mid')), 'render mid');
for (const mode of ['cluster', 'lod', 'wireframe'])
{
    await renderAndWait(() => page.evaluate((m) => window.__vm.setDebugMode(m), mode), `render debug ${mode}`);
    await page.waitForTimeout(200);
    await shot(`1055-04-${mode}.png`, { meta: `调试视图 ${mode}（中景 + HUD：选中簇/桶/LOD/CPU 校验入口）` });
}
const verifyMid = await withTimeout(page.evaluate(() => window.__vm.verifyCpuReference()), 30000, 'verify mid');
addCheck('AC-3.debug-views', verifyMid.pass && verifyMid.parentChildConflicts === 0,
    `mid: gpu=${verifyMid.gpuSelected} cpu=${verifyMid.cpuSelected} conflicts=${verifyMid.parentChildConflicts} buckets=${JSON.stringify(verifyMid.gpu.bucketCounts)}`);
await renderAndWait(() => page.evaluate(() => window.__vm.setDebugMode('shaded')), 'render shaded');

// ---------------------------------------------------------------------------
// 4) AC-3 / 性能：自动旋转（连续提交）关键帧 + 帧时（虚拟几何）
// ---------------------------------------------------------------------------
await renderAndWait(() => page.evaluate(() => window.__vm.setView('default')), 'render default view');
await page.evaluate(() => window.__vm.setAutoRotate(true));
await withTimeout(page.evaluate(() => window.__vm.waitFrames(30)), 30000, 'rotate 30 frames');
await page.waitForTimeout(120);
await shot('1055-05-rotate-a.png', { meta: '自动旋转关键帧 A（连续提交，LOD 随视角变化）' });
await withTimeout(page.evaluate(() => window.__vm.waitFrames(40)), 30000, 'rotate +40 frames');
await page.waitForTimeout(100);
await shot('1055-05-rotate-b.png', { meta: '自动旋转关键帧 B' });
const verifyRot = await withTimeout(page.evaluate(() => window.__vm.verifyCpuReference()), 30000, 'verify rotate');
await withTimeout(page.evaluate(() => window.__vm.waitFrames(40)), 30000, 'rotate +40 frames');
await page.waitForTimeout(100);
await shot('1055-05-rotate-c.png', { meta: '自动旋转关键帧 C' });
await page.evaluate(() => window.__vm.waitIdle());
const hudRotateVm = await page.evaluate(() => window.__vm.getHud());
const gpuRotateVm = await withTimeout(page.evaluate(() => window.__vm.readGpuStats()), 15000, 'stats rotate');
await page.evaluate(() => window.__vm.setAutoRotate(false));
await page.evaluate(() => window.__vm.waitIdle());
const vmPerf = {
    frames: hudRotateVm.renderedFrames,
    rafP50: hudRotateVm.frameDtP50,
    rafP95: hudRotateVm.frameDtP95,
    submitP50: hudRotateVm.submitP50,
    submitP95: hudRotateVm.submitP95,
    gpuMs: hudRotateVm.lastGpuMs,
    gpuSamples: hudRotateVm.gpuTimeSamples,
    submitCount: hudRotateVm.submitCount,
    gpuStats: gpuRotateVm,
};

log('virtual perf:', JSON.stringify(vmPerf));
addCheck('AC-3.rotate-verify', verifyRot.pass && verifyRot.parentChildConflicts === 0,
    `rotate frames=${hudRotateVm.renderedFrames} verify=${verifyRot.pass} conflicts=${verifyRot.parentChildConflicts} rafP50=${vmPerf.rafP50}ms rafP95=${vmPerf.rafP95}ms gpuMs=${vmPerf.gpuMs}`);

// 静态基线连续帧时（rAF 口径；GPU timestamp 仅挂在本包 Shade pass，静态基线无 GPU timestamp → N/A）
await renderAndWait(() => page.evaluate(() => window.__vm.setMode('static')), 'render static for perf');
await page.evaluate(() => window.__vm.setAutoRotate(true));
await withTimeout(page.evaluate(() => window.__vm.waitFrames(30)), 60000, 'baseline rotate 30 frames');
await page.evaluate(() => window.__vm.waitIdle());
const hudRotateBaseline = await page.evaluate(() => window.__vm.getHud());
await page.evaluate(() => window.__vm.setAutoRotate(false));
await page.evaluate(() => window.__vm.waitIdle());
const baselinePerf = {
    frames: hudRotateBaseline.renderedFrames,
    rafP50: hudRotateBaseline.frameDtP50,
    rafP95: hudRotateBaseline.frameDtP95,
    submitP50: hudRotateBaseline.submitP50,
    submitP95: hudRotateBaseline.submitP95,
    gpuMs: null,
    note: '静态基线（ForwardRenderer 单 draw 12,582,912 tri）无本包 Shade pass timestamp；GPU timestamp N/A',
};
log('baseline perf:', JSON.stringify(baselinePerf));
report.steps.performance = { virtual: vmPerf, baselineSpan: baselinePerf };
await renderAndWait(() => page.evaluate(() => window.__vm.setMode('virtual')), 'render virtual after perf');

// ---------------------------------------------------------------------------
// 5) AC-5：0.1× / 1× / 10× 尺度稳健
// ---------------------------------------------------------------------------
report.steps.scales = {};
for (const scale of [0.1, 1, 10])
{
    await renderAndWait(() => page.evaluate((s) => window.__vm.setScale(s), scale), `render scale ${scale}`);
    const gpuScale = await withTimeout(page.evaluate(() => window.__vm.readGpuStats()), 15000, `stats scale ${scale}`);
    const verifyScale = await withTimeout(page.evaluate(() => window.__vm.verifyCpuReference()), 30000, `verify scale ${scale}`);
    await page.waitForTimeout(200);
    await shot(`1055-06-scale-${String(scale).replace('.', '_')}.png`, { meta: `尺度 ${scale}×（归一化视角：相机距离/目标随尺度缩放；HUD 显示统计）` });
    report.steps.scales[String(scale)] = { gpu: gpuScale, verify: verifyScale, orbit: await page.evaluate(() => window.__vm.getOrbit()) };
    log(`scale ${scale}×:`, JSON.stringify({
        buckets: gpuScale.bucketCounts, tris: gpuScale.visibleTriangles, cullRate: gpuScale.cullRate,
        verifyPass: verifyScale.pass, conflicts: verifyScale.parentChildConflicts, missing: verifyScale.missing, extra: verifyScale.extra,
    }));
    addCheck(`AC-5.scale-${scale}`, verifyScale.pass && verifyScale.parentChildConflicts === 0 && gpuScale.selectedClustersSum > 0,
        `selected=${gpuScale.selectedClustersSum} tris=${gpuScale.visibleTriangles} verify=${verifyScale.pass} conflicts=${verifyScale.parentChildConflicts}`);
}
await renderAndWait(() => page.evaluate(() =>
{
    window.__vm.setScale(1);
    window.__vm.setView('default');
}), 'render reset scale/view');

// ---------------------------------------------------------------------------
// 6) AC-4：静止 60 rAF 零提交 + 源码检索 + 0 error
// ---------------------------------------------------------------------------
const staticTest = await withTimeout(page.evaluate(() => window.__vm.staticSubmitTest(60)), 30000, 'staticSubmitTest');
log('static submit test:', JSON.stringify(staticTest));
report.steps.staticSubmitTest = staticTest;
addCheck('AC-4.static-no-resubmit', staticTest.pass,
    `submits ${staticTest.submitBefore}→${staticTest.submitAfter}, version ${staticTest.versionBefore}→${staticTest.versionAfter}, skipped +${staticTest.skippedAfter - staticTest.skippedBefore} / ${staticTest.frames} rAF`);

const pkgSrcDir = join(repoRoot, 'packages', 'virtual-mesh', 'src');
const srcFiles = listFilesRecursive(pkgSrcDir, (f) => f.endsWith('.ts'));
const forbiddenPattern = /requestDevice|getContext\(['"]webgpu['"]\)|queue\.submit|navigator\.gpu/;
const forbiddenHits = [];

for (const file of srcFiles)
{
    const text = readFileSync(file, 'utf8');
    const lines = text.split(/\r?\n/);

    lines.forEach((line, idx) =>
    {
        if (forbiddenPattern.test(line)) forbiddenHits.push(`${file}:${idx + 1}: ${line.trim()}`);
    });
}
log('forbidden API grep:', forbiddenHits.length, 'hits in', srcFiles.length, 'files');
report.steps.forbiddenApiGrep = { files: srcFiles.length, hits: forbiddenHits };
addCheck('AC-4.source-no-device-context-submit', forbiddenHits.length === 0, `${forbiddenHits.length} hits in ${srcFiles.length} files`);

const finalHud = await page.evaluate(() => window.__vm.getHud());
const diag = finalHud.diagnostics;
const consoleErrorEvents = report.consoleEvents.filter((e) => e.type === 'error');
const consoleWarningEvents = report.consoleEvents.filter((e) => e.type === 'warning');
report.steps.diagnostics = {
    pageDiagnostics: diag,
    playwrightConsoleErrors: consoleErrorEvents,
    playwrightConsoleWarnings: consoleWarningEvents,
    playwrightPageErrors: report.pageErrors,
    requestFailures: report.requestFailures,
};
log('diagnostics:', JSON.stringify({
    consoleErrors: diag.consoleErrors.length, pageErrors: diag.pageErrors.length, validationErrors: diag.validationErrors.length,
    playwrightConsoleErrors: consoleErrorEvents.length, playwrightPageErrors: report.pageErrors.length,
    warnings: consoleWarningEvents.map((e) => e.text.slice(0, 120)),
}));
await shot('1055-07-diagnostics.png', { meta: 'Console / WebGPU validation 0 error + adapter info + device limits + 静止提交测试 + CPU 校验' });
addCheck('AC-4.zero-errors', diag.consoleErrors.length === 0 && diag.pageErrors.length === 0 && diag.validationErrors.length === 0
    && consoleErrorEvents.length === 0 && report.pageErrors.length === 0,
`console=${diag.consoleErrors.length} page=${diag.pageErrors.length} validation=${diag.validationErrors.length} playwrightConsoleErrors=${consoleErrorEvents.length}`);

report.steps.finalHud = finalHud;

await page.close();

// ---------------------------------------------------------------------------
// 7) 回退路径：WebGPU 不可用 / 资产缺失
// ---------------------------------------------------------------------------
{
    const fbPage = await context.newPage();
    const fbErrors = [];
    const fbConsoleErrors = [];

    fbPage.on('pageerror', (e) => fbErrors.push(String(e)));
    fbPage.on('console', (m) => { if (m.type() === 'error') fbConsoleErrors.push(m.text()); });
    await fbPage.goto(`${baseUrl}?no-webgpu=1`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await fbPage.waitForFunction(() => window.__vm && window.__vm.isFallback(), { timeout: 30000 });
    await fbPage.waitForTimeout(300);
    const banner = await fbPage.locator('#banner-detail').textContent();

    await fbPage.screenshot({ path: join(outDir, '1055-08-fallback-nowebgpu.png') });
    report.screenshots.push({ name: '1055-08-fallback-nowebgpu.png', meta: 'WebGPU 不可用回退：明确提示（不白屏崩溃）' });
    addCheck('AC-4.fallback-no-webgpu', Boolean(banner && banner.length > 10) && fbErrors.length === 0 && fbConsoleErrors.length === 0,
        `banner="${String(banner).slice(0, 60)}…" pageErrors=${fbErrors.length} consoleErrors=${fbConsoleErrors.length}`);
    await fbPage.close();

    const fb2 = await context.newPage();
    const fb2Errors = [];
    const fb2ConsoleErrors = [];

    fb2.on('pageerror', (e) => fb2Errors.push(String(e)));
    fb2.on('console', (m) => { if (m.type() === 'error') fb2ConsoleErrors.push(m.text()); });
    await fb2.goto(`${baseUrl}?asset=/virtual-mesh/__missing__.vgm`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await fb2.waitForFunction(() => window.__vm && window.__vm.isFallback(), { timeout: 30000 });
    await fb2.waitForTimeout(1200);
    const banner2 = await fb2.locator('#banner-detail').textContent();

    await fb2.screenshot({ path: join(outDir, '1055-08b-fallback-mesh.png') });
    report.screenshots.push({ name: '1055-08b-fallback-mesh.png', meta: '资产缺失回退：现有网格渲染路径（CubeGeometry + ForwardRenderer）+ 明确提示' });
    addCheck('AC-4.fallback-mesh-path', Boolean(banner2 && banner2.includes('回退')) && fb2Errors.length === 0 && fb2ConsoleErrors.length === 0,
        `banner="${String(banner2).slice(0, 80)}…" pageErrors=${fb2Errors.length} consoleErrors=${fb2ConsoleErrors.length}`);
    await fb2.close();
}

// ---------------------------------------------------------------------------
// 8) 汇总
// ---------------------------------------------------------------------------
await browser.close();
report.meta.finishedAt = new Date().toISOString();
report.meta.screenshotsOnDisk = readdirSync(outDir).filter((f) => f.endsWith('.png'));
writeFileSync(join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
writeFileSync(join(outDir, 'console-log.txt'), report.consoleEvents.map((e) => `[${e.type}] ${e.text}`).join('\n'));

const failed = report.checks.filter((c) => !c.pass);

log(`RESULT: ${failed.length === 0 ? 'PASS' : 'FAIL'} (${report.checks.length - failed.length}/${report.checks.length} checks)`);
if (failed.length > 0)
{
    for (const f of failed) log('FAILED:', f.id, f.detail);
}
process.exit(failed.length === 0 ? 0 : 1);
