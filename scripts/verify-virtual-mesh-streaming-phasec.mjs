#!/usr/bin/env node
/**
 * 虚拟几何流式加载 Phase C（#1059）浏览器验收脚本（Node 22 + Playwright headless Chrome）：
 *  A) WorldDemo `?streaming=1`：跨 runtime 统一 GPU 4 KB 页池（真实 GPU 缓冲/块偏移/内容回读校验/
 *     双模式显存对照/多 runtime 收敛/0 error）、共享 Worker 解码池、世界贴图并行 Range、自适应 feedback ring、
 *     准入控制默认开启；GPU 页释放/无泄漏（池统计 + 设备缓冲统计）。
 *  B) WorldDemo `?streaming=1&sharedGpu=0`：回退每 runtime 独立 arena 保守路径，渲染画面与共享模式对照。
 *  C) WorldDemo `?streaming=1&texConcurrency=1`：贴图顺序回退对照（峰值并发 1、请求数与字节一致）。
 *  D) 可选 10M+ 大资产（`--large-asset <citadel_1024.vgc 路径>`，临时复制到 examples 资源目录、测后删除、不入库）：
 *     D1 默认自适应 ring（不传 ringSize）96 MB 收敛/无截断；D2 32 MB admission=0 基线；D3 32 MB admission=1
 *     准入/可见集保护 churn 对照（如实记录未收敛边界）。
 *
 * 用法：
 *   node scripts/verify-virtual-mesh-streaming-phasec.mjs [--out tmp/vm-streaming-phasec]
 *        [--port 3026] [--url http://127.0.0.1:3000] [--large-asset <path>]
 *        [--report-json docs/benchmarks/1059c-streaming-phasec-browser.json]
 */
/* global window, document */
import { createRequire } from 'node:module';
import { spawn, spawnSync } from 'node:child_process';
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
const outDir = resolve(args.out || join(repoRoot, 'tmp', 'vm-streaming-phasec'));
const port = Number(args.port || 3026);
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

function gitInfo()
{
    try
    {
        const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' });

        if (head.status !== 0) return { gitHead: null, workingTreeDirty: null };
        const status = spawnSync('git', ['status', '--porcelain'], { cwd: repoRoot, encoding: 'utf8' });

        return {
            gitHead: head.stdout.trim() || null,
            workingTreeDirty: status.status === 0 ? status.stdout.trim().length > 0 : null,
        };
    }
    catch
    {
        return { gitHead: null, workingTreeDirty: null };
    }
}

const git = gitInfo();
const report = {
    format: 'f3d-vm-streaming-phasec-verify/1',
    meta: {
        startedAt: new Date().toISOString(),
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        gitHead: git.gitHead,
        workingTreeDirty: git.workingTreeDirty,
        command: 'node scripts/verify-virtual-mesh-streaming-phasec.mjs'
            + (args.out ? ` --out ${String(args.out)}` : '')
            + (args.port ? ` --port ${String(args.port)}` : '')
            + (args['report-json'] ? ` --report-json ${String(args['report-json'])}` : '')
            + (args.url ? ` --url ${String(args.url)}` : '')
            + (args['large-asset'] ? ' --large-asset <large-asset.vgc>' : '')
            + (args['eval-world'] ? ' --eval-world <eval-world.vwp1>' : '')
            + (args['eval-real-world'] ? ' --eval-real-world <eval-real-world.vwp1>' : ''),
        url: null,
        browserVersion: null,
        chromePath: null,
        adapter: null,
        largeAsset: null,
        evalWorld: null,
        evalRealWorld: null,
        timing: null,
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

function compareImages(pngA, pngB)
{
    const w = Math.min(pngA.width, pngB.width);
    const h = Math.min(pngA.height, pngB.height);
    let strongDiff = 0;
    let diffPixels = 0;
    let sumAbs = 0;
    const pixels = w * h;

    for (let y = 0; y < h; y++)
    {
        for (let x = 0; x < w; x++)
        {
            const i = (y * pngA.width + x) * 4;
            const j = (y * pngB.width + x) * 4;
            const d = Math.abs(pngA.data[i] - pngB.data[j])
                + Math.abs(pngA.data[i + 1] - pngB.data[j + 1])
                + Math.abs(pngA.data[i + 2] - pngB.data[j + 2]);

            sumAbs += d;
            if (d > 0) diffPixels++;
            if (d > 48) strongDiff++;
        }
    }

    return {
        width: w,
        height: h,
        pixels,
        strongDiffPixels: strongDiff,
        strongDiffRatio: Number((strongDiff / pixels).toFixed(6)),
        diffPixels,
        diffRatio: Number((diffPixels / pixels).toFixed(6)),
        meanAbsDiff: Number((sumAbs / (pixels * 3)).toFixed(4)),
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
const tempWorldCopies = [];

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

async function openWorldPage(query, name)
{
    const context = await browser.newContext({ viewport: { width: 1440, height: 840 }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    const state = { name, url: '', consoleErrors: [], pageErrors: [], requestFailures: [], worldRequests: [], worldResponses: [] };

    page.on('console', (message) => { if (message.type() === 'error') state.consoleErrors.push(message.text()); });
    page.on('pageerror', (error) => state.pageErrors.push(String(error)));
    page.on('requestfailed', (req) => state.requestFailures.push(`${req.method()} ${req.url()} ${req.failure()?.errorText ?? ''}`));
    page.on('request', (req) =>
    {
        if (/\.vwp1(\?|$)/.test(req.url())) state.worldRequests.push({ url: req.url(), headers: req.headers() });
    });
    page.on('response', async (res) =>
    {
        if (!/\.vwp1(\?|$)/.test(res.url())) return;
        state.worldResponses.push({
            url: res.url(),
            status: res.status(),
            contentRange: res.headers()['content-range'] ?? null,
            contentLength: res.headers()['content-length'] ?? null,
        });
    });
    state.url = `${report.meta.url}/src/renderer/VirtualMeshWorldDemo.html?${query}`;
    await page.goto(state.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForFunction(() => !!window.__vmWorld, null, { timeout: 60000 });
    await page.waitForFunction(() => window.__vmWorld.getSnapshot().ready === true, null, { timeout: 60000 });

    return { page, context, state };
}

async function openStreamingPage(query, name)
{
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    const state = { name, url: '', consoleErrors: [], pageErrors: [], requestFailures: [], assetRequests: [], assetResponses: [] };

    page.on('console', (message) => { if (message.type() === 'error') state.consoleErrors.push(message.text()); });
    page.on('pageerror', (error) => state.pageErrors.push(String(error)));
    page.on('requestfailed', (req) => state.requestFailures.push(`${req.method()} ${req.url()} ${req.failure()?.errorText ?? ''}`));
    page.on('request', (req) =>
    {
        if (/\.(vgc|vwp1)(\?|$)/.test(req.url())) state.assetRequests.push({ url: req.url(), headers: req.headers() });
    });
    page.on('response', (res) =>
    {
        if (!/\.(vgc|vwp1)(\?|$)/.test(res.url())) return;
        state.assetResponses.push({ url: res.url(), status: res.status(), contentRange: res.headers()['content-range'] ?? null });
    });
    state.url = `${report.meta.url}/src/renderer/VirtualMeshStreamingDemo.html?${query}`;
    await page.goto(state.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForFunction(() => !!window.__vmStream, null, { timeout: 60000 });
    await page.waitForFunction(() => window.__vmStream.isReady(), null, { timeout: 60000 });

    return { page, context, state };
}

async function shot(page, name, meta)
{
    const buffer = await page.screenshot({ path: join(outDir, name) });
    const png = readPng(buffer);
    const stats = imageStats(png);
    const pixelHash = createHash('sha256').update(Buffer.from(png.data)).digest('hex');
    const entry = { name, file: name, ...stats, pixelSha256: pixelHash, meta };

    report.screenshots.push(entry);
    log(`screenshot ${name}: ${stats.width}x${stats.height} nonBg=${(stats.nonBackgroundRatio * 100).toFixed(1)}% avg=${stats.avg} pixelSha256=${pixelHash.slice(0, 12)}`);

    return entry;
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
        sharedGpuOwnerId: s.sharedGpuOwnerId ?? null,
        feedbackRingSize: s.feedbackRingSize,
        feedbackRingCapacity: s.feedbackRingCapacity,
        feedbackRingAdaptive: s.feedbackRingAdaptive,
        memory: s.memory,
        pool: s.pool,
        controller: s.controller,
        pageFetcher: s.pageFetcher ?? null,
        worldPlanner: s.worldPlanner ?? null,
        assetBootstrap: s.assetBootstrap ?? null,
        worker: s.asset?.worker ?? null,
        range: s.asset?.range ?? null,
        fallback: s.fallback,
    };
}

async function collectSharedLayouts(page)
{
    return page.evaluate(() =>
    {
        const st = window.__vmWorld.getStreamingSnapshot();
        const runtimes = st.runtimes.filter((r) => r.active && r.sharedGpuOwnerId);
        const layouts = [];
        const totalPagesById = new Map();

        for (const r of runtimes)
        {
            const owner = r.sharedGpuOwnerId;
            const assetId = owner.split('#')[0];
            const info = window.__vmWorld.getSnapshot().world?.assets?.find((a) => a.id === assetId);
            const totalPages = r.totalPages ?? info?.totalPages ?? 0;

            totalPagesById.set(owner, totalPages);
            for (let p = 0; p < Math.min(totalPages, 64); p++)
            {
                const layout = window.__vmWorld.getSharedGpuPageLayout(owner, p);

                if (layout) layouts.push({ owner, pageId: p, layout });
            }
        }
        // 校验：块基址与字节偏移关系；全局各流块区间不重叠（除块 0 哑页）；不越界
        const pools = window.__vmWorld.getSharedGpuPoolStats();
        let relationOk = true;
        const ranges = { vertexPos: [], vertexNormal: [], indices: [], payload: [] };

        for (const { owner, pageId, layout: l } of layouts)
        {
            if (l.vertBase * 16 !== l.vertexPosByteOffset) relationOk = false;
            if (l.vertBase * 4 !== l.vertexNormalByteOffset) relationOk = false;
            if (l.indexBaseWord * 4 !== l.indicesByteOffset) relationOk = false;
            if (l.payloadByteOffset !== l.payloadBlockStart * 4096) relationOk = false;
            if (l.vertexBlockCount > 0) ranges.vertexPos.push({ owner, pageId, start: l.vertexBlockStart, count: l.vertexBlockCount });
            if (l.indexBlockCount > 0) ranges.indices.push({ owner, pageId, start: l.indexBlockStart, count: l.indexBlockCount });
            if (l.payloadBlockCount > 0) ranges.payload.push({ owner, pageId, start: l.payloadBlockStart, count: l.payloadBlockCount });
        }
        const overlapCheck = (list, capacityBlocks) =>
        {
            const sorted = list.slice().sort((a, b) => a.start - b.start);
            let prevEnd = 0; // 块 0 = 哑页，不参与页分配

            for (const r of sorted)
            {
                if (r.start < 1 || r.start < prevEnd || r.start + r.count > capacityBlocks) return false;
                prevEnd = r.start + r.count;
            }

            return true;
        };
        const disjoint = overlapCheck(ranges.vertexPos, pools.vertex.totalBlocks)
            && overlapCheck(ranges.indices, pools.indices.totalBlocks)
            && overlapCheck(ranges.payload, pools.payload.totalBlocks);

        return { layouts, relationOk, disjoint, counts: { resident: pools.residentPages, owners: pools.owners }, runtimeOwners: runtimes.map((r) => r.sharedGpuOwnerId) };
    });
}

function summarizeWorldNetwork(responses)
{
    let bytes = 0;
    let r206 = 0;
    let rFull = 0;
    let rOther = 0;

    for (const r of responses)
    {
        if (r.status === 206) r206++;
        else if (r.status === 200) rFull++;
        else rOther++;
        const m = typeof r.contentRange === 'string' ? /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(r.contentRange) : null;

        if (m) bytes += Number(m[2]) - Number(m[1]) + 1;
        else if (r.contentLength) bytes += Number(r.contentLength);
    }

    return { requests: responses.length, r206, rFull, rOther, bytes };
}

function cameraWithHash(cam)
{
    if (!cam) return null;

    return {
        ...cam,
        viewProjectionSha256: cam.viewProjection
            ? createHash('sha256').update(Buffer.from(new Float32Array(cam.viewProjection).buffer)).digest('hex')
            : null,
    };
}

async function main()
{
    report.meta.url = typeof args.url === 'string' ? args.url.replace(/\/+$/, '') : `http://127.0.0.1:${port}`;
    const largeAssetArg = typeof args['large-asset'] === 'string' ? resolve(args['large-asset']) : null;

    if (largeAssetArg)
    {
        if (!existsSync(largeAssetArg)) throw new Error(`--large-asset 文件不存在：${largeAssetArg}`);
        const baseName = largeAssetArg.split(/[\\/]/).pop();
        const target = join(resourcesAssetsDir, baseName);

        if (!existsSync(target))
        {
            copyFileSync(largeAssetArg, target);
            tempLargeCopy = target;
            log(`[large-asset] 临时复制到 resources/virtual-mesh/${baseName}（测试结束删除）`);
        }
        report.meta.largeAsset = { fileName: baseName, bytes: statSync(target).size, sha256: sha256File(target), urlPath: `virtual-mesh/${baseName}` };
    }
    for (const [argName, metaKey] of [['eval-world', 'evalWorld'], ['eval-real-world', 'evalRealWorld']])
    {
        const raw = typeof args[argName] === 'string' ? resolve(args[argName]) : null;

        if (!raw) continue;
        if (!existsSync(raw)) throw new Error(`--${argName} 文件不存在：${raw}`);
        const baseName = raw.split(/[\\/]/).pop();
        const target = join(resourcesAssetsDir, 'world', baseName);

        copyFileSync(raw, target);
        tempWorldCopies.push(target);
        report.meta[metaKey] = { fileName: baseName, bytes: statSync(target).size, sha256: sha256File(target), urlPath: `virtual-mesh/world/${baseName}` };
        log(`[${argName}] 临时复制到 resources/virtual-mesh/world/${baseName}（测试结束删除）`);
    }
    if (!args.url) vite = await startViteDevServer(report.meta.url);
    const chromePath = chromeExecutable();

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
    log(`browser ${report.meta.browserVersion} (${report.meta.chromePath})`);

    // ------------------------------------------------------------------
    // 场景 A：WorldDemo 流式共享 GPU 4 KB 页池（默认）
    // ------------------------------------------------------------------
    const expectedWorldBytes = statSync(join(resourcesAssetsDir, 'world', 'world_demo.vwp1')).size;
    let sharedRenderShot = null;
    let sharedSnapshot = null;
    const sharedScenario = await (async () =>
    {
        const s = await openWorldPage('streaming=1&budget=8&feedbackInterval=2', 'world-streaming-shared-gpu');
        const conv = await s.page.evaluate(async () => window.__vmWorld.waitStreamingConverged({ maxIterations: 15, timeoutMs: 4000 }));
        const snap = await s.page.evaluate(() => ({ world: window.__vmWorld.getSnapshot(), streaming: window.__vmWorld.getStreamingSnapshot() }));
        const st = snap.streaming;
        const worldSt = st.world?.stats ?? null;
        const pool = st.sharedGpuPool;
        const runtimes = st.runtimes ?? [];
        const active = runtimes.filter((r) => r.active);
        const adapter = await s.page.evaluate(() => window.__vmWorld.getSnapshot()?.adapterInfo ?? null);

        report.meta.adapter = adapter || null;
        const layoutsInfo = await collectSharedLayouts(s.page);
        // 真实 GPU 内容回读校验：每个 active owner 的根页
        const contentChecks = [];
        for (const owner of layoutsInfo.runtimeOwners)
        {
            const check = await s.page.evaluate(async (o) => window.__vmWorld.verifySharedGpuPageContent(o, 0), owner);

            contentChecks.push({ owner, ...check });
        }
        const hudShot = await shot(s.page, '1059c-world-shared-gpu.png', { scenario: 'world-streaming-shared-gpu', converged: conv, owners: pool?.owners ?? 0 });

        await s.page.evaluate(() => window.__vmWorld.setHudVisible(false));
        sharedRenderShot = await shot(s.page, '1059c-world-shared-gpu-render.png', { scenario: 'world-streaming-shared-gpu-render' });
        const deviceBefore = await s.page.evaluate(() => window.__vmWorld.getDeviceBufferStats());
        // 释放/无泄漏：dispose 后池统计归零（仅保留哑页块）、owner 清空
        await s.page.evaluate(() => window.__vmWorld.dispose());
        await new Promise((r) => setTimeout(r, 250));
        const after = await s.page.evaluate(() => ({
            pool: window.__vmWorld.getLastDisposedSharedGpuPoolStats(),
            device: window.__vmWorld.getDeviceBufferStats(),
            decodePool: window.__vmWorld.getSharedDecodePoolStats(),
        }));
        sharedSnapshot = snap;

        const all206 = s.state.worldResponses.length > 0 && s.state.worldResponses.every((r) => r.status === 206 && r.contentRange?.startsWith('bytes ') && r.contentRange.endsWith(`/${expectedWorldBytes}`));
        const errors = s.state.consoleErrors.length === 0 && s.state.pageErrors.length === 0 && s.state.requestFailures.length === 0 && snap.world.diagnostics.validationErrors.length === 0;
        const contentOk = contentChecks.length === active.length && contentChecks.every((c) => c.ok && Object.values(c.diffs ?? {}).every((d) => d.mismatches === 0));
        const memOk = active.length === 3 && active.every((r) => r.memory?.sharedGpuArena === true
            && r.memory?.sharedGpuPoolBytes === pool?.gpuBufferBytes
            && (r.memory?.sharedGpuOwnerUsedBytes ?? 0) > 0
            && r.memory?.sharedGpuPoolOwners === 3
            && r.sharedGpuOwnerId);
        const ringOk = active.every((r) => r.feedbackRingAdaptive === true && r.feedbackRingCapacity >= r.feedbackRingSize && r.feedbackRingSize > 0);
        const workerSharedOk = worldSt?.decodePoolShared === true && worldSt?.decodePoolWorkerCount === 4
            && worldSt?.decodePoolAssetCount === 3
            && active.every((r) => r.workerMode === 'worker' && (r.worker?.mainThreadDecodeMs ?? -1) === 0 && (r.worker?.workerJobs ?? 0) > 0);
        const textureOk = worldSt?.textureConcurrency === 4 && worldSt?.texturePeakConcurrent >= 2 && worldSt?.texturePeakConcurrent <= 4
            && worldSt?.textureRangeRequests === 4 && worldSt?.textureLoadMs > 0;
        const admissionOn = active.every((r) => r.controller?.admissionEnabled === true);
        const poolOk = !!pool && pool.owners === 3 && pool.gpuBufferBytes > 0 && pool.gpuBufferBytes <= pool.budgetBytes
            && pool.gpuBufferBytes >= pool.budgetBytes * 0.95 && pool.usedBytes > 0 && pool.usedBytes <= pool.budgetBytes
            && pool.budgetExhausted === 0 && pool.residentPages === layoutsInfo.counts.resident;
        const leakOk = !!after.pool && after.pool.residentPages === 0 && after.pool.owners === 0
            && after.pool.vertex.usedBlocks === 1 && after.pool.indices.usedBlocks === 1 && after.pool.payload.usedBlocks === 1;

        addCheck('worldShared.readyAndConverged', snap.world.ready === true && conv.every((v) => v === true) && active.length === 3, JSON.stringify({ ready: snap.world.ready, conv, active: active.length }));
        addCheck('worldShared.errors0', errors, JSON.stringify({ console: s.state.consoleErrors.slice(0, 3), page: s.state.pageErrors.slice(0, 2), reqFailed: s.state.requestFailures.slice(0, 2), validation: snap.world.diagnostics.validationErrors.slice(0, 2) }));
        addCheck('worldShared.rangeAll206', all206 && worldSt?.rangeRequestsFailed === 0 && worldSt?.rangeRequestsFull200 === 0, JSON.stringify({ responses: s.state.worldResponses.length, range206: worldSt?.rangeRequests206, failed: worldSt?.rangeRequestsFailed, full200: worldSt?.rangeRequestsFull200 }));
        addCheck('worldShared.poolStats', poolOk, JSON.stringify(pool ? { owners: pool.owners, gpuBufferBytes: pool.gpuBufferBytes, usedBytes: pool.usedBytes, budgetBytes: pool.budgetBytes, residentPages: pool.residentPages, installs: pool.installs, evictions: pool.evictions, budgetExhausted: pool.budgetExhausted, gpuBuffers: pool.gpuBuffers } : null));
        addCheck('worldShared.memoryBreakdown', memOk, JSON.stringify(active.map((r) => ({ owner: r.sharedGpuOwnerId, mem: r.memory }))));
        addCheck('worldShared.layoutMappingDisjoint', layoutsInfo.relationOk && layoutsInfo.disjoint && layoutsInfo.layouts.length >= 3, JSON.stringify({ relationOk: layoutsInfo.relationOk, disjoint: layoutsInfo.disjoint, layouts: layoutsInfo.layouts.length, pageLayouts: layoutsInfo.layouts.slice(0, 6) }));
        addCheck('worldShared.gpuContentExact', contentOk, JSON.stringify(contentChecks));
        addCheck('worldShared.sharedDecodePool', workerSharedOk, JSON.stringify({ poolShared: worldSt?.decodePoolShared, workers: worldSt?.decodePoolWorkerCount, assets: worldSt?.decodePoolAssetCount, jobs: worldSt?.workerJobs, runtimes: active.map((r) => ({ mode: r.workerMode, workerCount: r.workerCount, jobs: r.worker?.workerJobs, mainMs: r.worker?.mainThreadDecodeMs })) }));
        addCheck('worldShared.textureParallelRange', textureOk, JSON.stringify({ concurrency: worldSt?.textureConcurrency, peak: worldSt?.texturePeakConcurrent, requests: worldSt?.textureRangeRequests, bytes: worldSt?.textureRangeBytes, loadMs: worldSt?.textureLoadMs }));
        addCheck('worldShared.adaptiveRing', ringOk, JSON.stringify(active.map((r) => ({ owner: r.sharedGpuOwnerId, size: r.feedbackRingSize, cap: r.feedbackRingCapacity, adaptive: r.feedbackRingAdaptive, overflow: r.controller?.feedbackRingOverflowFrames, expansions: r.controller?.feedbackRingExpansions }))));
        addCheck('worldShared.admissionDefaultOn', admissionOn, JSON.stringify(active.map((r) => ({ owner: r.sharedGpuOwnerId, admission: r.controller?.admissionEnabled, admitted: r.controller?.admissionAdmitted, deferred: r.controller?.admissionDeferred, coverage: r.controller?.lastDemandCoverage }))));
        addCheck('worldShared.leakRelease', leakOk, JSON.stringify({ poolAfterDispose: after.pool ? { residentPages: after.pool.residentPages, owners: after.pool.owners, vertexUsed: after.pool.vertex.usedBlocks, indicesUsed: after.pool.indices.usedBlocks, payloadUsed: after.pool.payload.usedBlocks, usedBytes: after.pool.usedBytes } : null, deviceBefore: { bufferMemory: deviceBefore?.bufferMemory, bufferCount: deviceBefore?.buffer?.count }, deviceAfter: { bufferMemory: after.device?.bufferMemory, bufferCount: after.device?.buffer?.count }, deviceBoundary: '共享池释放自身持有并回收全部页块；device bufferMemory 剩余部分由 feng3d View 管线/绑定组缓存持有到后续重建/GC' }));
        addCheck('worldShared.screenshotNonBg', hudShot.nonBackgroundRatio > 0.02, `nonBg=${(hudShot.nonBackgroundRatio * 100).toFixed(2)}%`);
        addCheck('worldShared.worldPlannerRuntime', worldSt?.worldPlanCalls > 0 && worldSt?.worldPlannedSpans > 0 && worldSt?.worldRequestedPages > 0
            && active.length === 3 && active.every((r) => r.pageFetcher === 'world'),
            JSON.stringify({ worldPlanCalls: worldSt?.worldPlanCalls, worldPlannedSpans: worldSt?.worldPlannedSpans, worldMergedSpans: worldSt?.worldMergedSpans, worldMergedSlices: worldSt?.worldMergedSlices, worldCrossAssetSpans: worldSt?.worldCrossAssetSpans, worldDedupedPages: worldSt?.worldDedupedPages, worldRequestedPages: worldSt?.worldRequestedPages, worldRequestedSlices: worldSt?.worldRequestedSlices, pageFetchers: active.map((r) => r.pageFetcher), note: 'world_demo 小资产多为根页，世界级合并/去重收益在 evalWorld 场景量化（本场景断言运行时已走 world.fetchDecodePages/planWorldSliceSpans）' }));
        addCheck('worldShared.assetBootstrapMerge', worldSt?.assetBootstrapMergedAssets === 3 && worldSt?.assetBootstrapMergedRangeRequests === 1 && (worldSt?.assetBootstrapMergeSavedRequests ?? 0) >= 3,
            JSON.stringify({ mergedAssets: worldSt?.assetBootstrapMergedAssets, mergedRangeRequests: worldSt?.assetBootstrapMergedRangeRequests, mergedBytes: worldSt?.assetBootstrapMergedBytes, savedRequests: worldSt?.assetBootstrapMergeSavedRequests, rangeRequestsTotal: worldSt?.rangeRequestsTotal }));

        const scenario = {
            converged: conv,
            worldStats: worldSt,
            sharedGpuPool: pool,
            contentChecks,
            layouts: layoutsInfo,
            runtimeSummaries: runtimes.map(simplifyRuntime),
            rangePlan: st.world?.rangePlan ?? null,
            worldPlan: {
                worldPlanCalls: worldSt?.worldPlanCalls,
                worldPlannedSpans: worldSt?.worldPlannedSpans,
                worldMergedSpans: worldSt?.worldMergedSpans,
                worldMergedSlices: worldSt?.worldMergedSlices,
                worldCrossAssetSpans: worldSt?.worldCrossAssetSpans,
                worldCrossAssetSlices: worldSt?.worldCrossAssetSlices,
                worldDedupedPages: worldSt?.worldDedupedPages,
                worldRequestedPages: worldSt?.worldRequestedPages,
                worldRequestedSlices: worldSt?.worldRequestedSlices,
                assetBootstrapMergedAssets: worldSt?.assetBootstrapMergedAssets,
                assetBootstrapMergedRangeRequests: worldSt?.assetBootstrapMergedRangeRequests,
                assetBootstrapMergedBytes: worldSt?.assetBootstrapMergedBytes,
                assetBootstrapMergeSavedRequests: worldSt?.assetBootstrapMergeSavedRequests,
            },
            dispose: { poolAfter: after.pool, deviceBefore: { bufferMemory: deviceBefore?.bufferMemory, buffercount: deviceBefore?.buffer?.count }, deviceAfter: { bufferMemory: after.device?.bufferMemory, bufferCount: after.device?.buffer?.count } },
            network: { requests: s.state.worldRequests.length, responses: s.state.worldResponses.slice(0, 40) },
        };

        await s.context.close();

        return scenario;
    })();
    report.scenarios.worldStreamingSharedGpu = sharedScenario;

    // ------------------------------------------------------------------
    // 场景 B：WorldDemo 独立 arena 回退路径 + 渲染对照 + 显存节省量化
    // ------------------------------------------------------------------
    {
        const s = await openWorldPage('streaming=1&budget=8&sharedGpu=0&feedbackInterval=2', 'world-streaming-independent');
        const conv = await s.page.evaluate(async () => window.__vmWorld.waitStreamingConverged({ maxIterations: 15, timeoutMs: 4000 }));
        const snap = await s.page.evaluate(() => ({ world: window.__vmWorld.getSnapshot(), streaming: window.__vmWorld.getStreamingSnapshot() }));
        const st = snap.streaming;
        const active = (st.runtimes ?? []).filter((r) => r.active);
        const independentBytes = active.reduce((n, r) => n + (r.memory?.payloadArenaBytes ?? 0) + (r.memory?.renderArenaBytes ?? 0), 0);
        const sharedBytes = sharedScenario.sharedGpuPool?.gpuBufferBytes ?? 0;
        const clusterBytes = active.reduce((n, r) => n + (r.memory?.clusterMetadataBytes ?? 0), 0);
        await shot(s.page, '1059c-world-independent-hud.png', { scenario: 'world-streaming-independent', converged: conv });
        await s.page.evaluate(() => window.__vmWorld.setHudVisible(false));
        const renderShot = await shot(s.page, '1059c-world-independent-render.png', { scenario: 'world-streaming-independent-render' });
        const cmp = sharedRenderShot ? compareImages(readPng(join(outDir, sharedRenderShot.file)), readPng(join(outDir, renderShot.file))) : null;
        const errors = s.state.consoleErrors.length === 0 && s.state.pageErrors.length === 0 && s.state.requestFailures.length === 0 && snap.world.diagnostics.validationErrors.length === 0;
        const fallbackOk = active.length === 3 && active.every((r) => r.memory?.sharedGpuArena === false && (r.memory?.payloadArenaBytes ?? 0) > 0 && (r.memory?.renderArenaBytes ?? 0) > 0)
            && st.sharedGpuPool === null;

        addCheck('worldIndependent.convergedAndErrors', conv.every((v) => v === true) && errors, JSON.stringify({ conv, console: s.state.consoleErrors.slice(0, 2), validation: snap.world.diagnostics.validationErrors.slice(0, 2) }));
        addCheck('worldIndependent.fallbackArenas', fallbackOk, JSON.stringify(active.map((r) => ({ owner: r.sharedGpuOwnerId, mem: r.memory }))));
        addCheck('worldIndependent.savedVsShared', independentBytes > sharedBytes && sharedBytes > 0, JSON.stringify({ independentArenaBytes: independentBytes, sharedGpuBufferBytes: sharedBytes, savedBytes: independentBytes - sharedBytes, savedPercent: independentBytes > 0 ? Number(((independentBytes - sharedBytes) / independentBytes * 100).toFixed(2)) : null, clusterMetadataBytes: clusterBytes, sharedBudgetBytes: sharedScenario.sharedGpuPool?.budgetBytes ?? null, perRuntimeBudgetAssumption: '3 runtime × 8 MB = 24 MB 独立预算 vs 统一 8 MB 池（另加各 runtime 簇元数据/反馈 ring）' }));
        addCheck('worldIndependent.renderMatchesShared', !!cmp && cmp.strongDiffRatio <= 0.005, JSON.stringify(cmp));

        report.scenarios.worldStreamingIndependent = {
            converged: conv,
            worldStats: st.world?.stats ?? null,
            runtimeSummaries: (st.runtimes ?? []).map(simplifyRuntime),
            memoryCompare: {
                sharedGpuBufferBytes: sharedBytes,
                independentRenderPayloadArenaBytes: independentBytes,
                savedBytes: independentBytes - sharedBytes,
                savedPercent: independentBytes > 0 ? Number(((independentBytes - sharedBytes) / independentBytes * 100).toFixed(2)) : null,
                clusterMetadataBytesTotal: clusterBytes,
                sharedPoolBudgetBytes: sharedScenario.sharedGpuPool?.budgetBytes ?? null,
            },
            renderCompare: cmp,
        };
        await s.context.close();
    }

    // ------------------------------------------------------------------
    // 场景 C：世界贴图顺序 Range 回退对照（texConcurrency=1）
    // ------------------------------------------------------------------
    {
        const s = await openWorldPage('streaming=1&budget=8&texConcurrency=1', 'world-streaming-textures-sequential');
        const conv = await s.page.evaluate(async () => window.__vmWorld.waitStreamingConverged({ maxIterations: 15, timeoutMs: 4000 }));
        const snap = await s.page.evaluate(() => window.__vmWorld.getStreamingSnapshot());
        const worldSt = snap.world?.stats ?? null;
        const sharedSt = sharedSnapshot.streaming.world?.stats ?? null;
        const errors = s.state.consoleErrors.length === 0 && s.state.pageErrors.length === 0 && s.state.requestFailures.length === 0;
        await shot(s.page, '1059c-world-textures-sequential.png', { scenario: 'world-streaming-textures-sequential' });

        addCheck('worldTextures.sequentialFallback', conv.every((v) => v === true) && errors && worldSt?.textureConcurrency === 1 && worldSt?.texturePeakConcurrent === 1
            && worldSt?.textureRangeRequests === 4 && worldSt?.textureRangeBytes === sharedSt?.textureRangeBytes, JSON.stringify({ conv, errors, sequential: { concurrency: worldSt?.textureConcurrency, peak: worldSt?.texturePeakConcurrent, requests: worldSt?.textureRangeRequests, bytes: worldSt?.textureRangeBytes, loadMs: worldSt?.textureLoadMs }, parallel: { concurrency: sharedSt?.textureConcurrency, peak: sharedSt?.texturePeakConcurrent, requests: sharedSt?.textureRangeRequests, bytes: sharedSt?.textureRangeBytes, loadMs: sharedSt?.textureLoadMs }, note: '本地 dev server 贴图字节很小，loadMs 仅作量级参考' }));

        report.scenarios.worldTexturesCompare = {
            parallel: { concurrency: sharedSt?.textureConcurrency, peak: sharedSt?.texturePeakConcurrent, requests: sharedSt?.textureRangeRequests, bytes: sharedSt?.textureRangeBytes, loadMs: sharedSt?.textureLoadMs },
            sequential: { concurrency: worldSt?.textureConcurrency, peak: worldSt?.texturePeakConcurrent, requests: worldSt?.textureRangeRequests, bytes: worldSt?.textureRangeBytes, loadMs: worldSt?.textureLoadMs },
        };
        await s.context.close();
    }

    // ------------------------------------------------------------------
    // 场景 E：#1059 Phase E 世界级 HTTP/2 gap planner / 跨 slice 合并 / 同资产多实例共享（本地评估世界包）
    // ------------------------------------------------------------------
    report.scenarios.worldEval = { skipped: true, reason: '未提供 --eval-world' };
    if (report.meta.evalWorld)
    {
        const evalWorldFile = report.meta.evalWorld.fileName;
        const runEvalWorld = async (name, extraQuery, shots) =>
        {
            const s = await openWorldPage(`world=../../virtual-mesh/world/${evalWorldFile}&streaming=1&budget=64&feedbackInterval=2${extraQuery}`, name);
            const conv = await s.page.evaluate(async () => window.__vmWorld.waitStreamingConverged({ maxIterations: 80, timeoutMs: 20000 }));

            await s.page.waitForTimeout(600);
            const snap = await s.page.evaluate(() => ({
                world: window.__vmWorld.getSnapshot(),
                streaming: window.__vmWorld.getStreamingSnapshot(),
                camera: window.__vmWorld.getCameraState ? window.__vmWorld.getCameraState() : null,
                diagnostics: window.__vmWorld.getDiagnostics ? window.__vmWorld.getDiagnostics() : null,
            }));
            const camera = cameraWithHash(snap.camera);
            const hudShot = await shot(s.page, shots.hud, { scenario: name, converged: conv });

            await s.page.evaluate(() => window.__vmWorld.setHudVisible(false));
            await s.page.evaluate(async () => { await window.__vmWorld.waitIdle(); });
            const staticShot = await shot(s.page, shots.static, { scenario: name, converged: conv, cameraViewProjectionSha256: camera?.viewProjectionSha256 ?? null, cameraOrbit: camera?.orbit ?? null });
            const sharedDedupe = !extraQuery.includes('dedupeDecoded=0')
                ? await s.page.evaluate(async () =>
                {
                    const owners = ['citadel_128#0', 'citadel_128#1'];
                    const layouts = {};

                    for (const o of owners) layouts[o] = window.__vmWorld.getSharedGpuPageLayout(o, 0);
                    const content = [];

                    for (const o of owners) content.push({ owner: o, ...(await window.__vmWorld.verifySharedGpuPageContent(o, 0)) });

                    return {
                        owners,
                        layouts,
                        content,
                        pool: window.__vmWorld.getSharedGpuPoolStats(),
                    };
                })
                : null;
            const network = summarizeWorldNetwork(s.state.worldResponses);
            const active = (snap.streaming.runtimes ?? []).filter((r) => r.active);
            const errors = s.state.consoleErrors.length === 0 && s.state.pageErrors.length === 0 && s.state.requestFailures.length === 0 && snap.world.diagnostics.validationErrors.length === 0;
            const state = { consoleErrors: s.state.consoleErrors, pageErrors: s.state.pageErrors, requestFailures: s.state.requestFailures, worldRequests: s.state.worldRequests.length };
            const extraWorldsRaw = snap.streaming.extraWorlds ?? [];
            const extraWorldsStats = extraWorldsRaw.map((w) => ({
                rangeRequestsTotal: w.stats?.rangeRequestsTotal ?? 0,
                rangeRequests206: w.stats?.rangeRequests206 ?? 0,
                rangeRequestsFull200: w.stats?.rangeRequestsFull200 ?? 0,
                rangeRequestsFailed: w.stats?.rangeRequestsFailed ?? 0,
                rangeBytesFetched: w.stats?.rangeBytesFetched ?? 0,
                workerFetchRequests: w.stats?.workerFetchRequests ?? 0,
                workerFetchBytes: w.stats?.workerFetchBytes ?? 0,
                workerFetchFallbacks: w.stats?.workerFetchFallbacks ?? 0,
                decodedPages: w.stats?.decodedPages ?? 0,
                workerJobs: w.stats?.workerJobs ?? 0,
            }));
            const extraSum = extraWorldsStats.reduce((acc, x) => ({
                requests: acc.requests + x.rangeRequestsTotal,
                bytes: acc.bytes + x.rangeBytesFetched,
                workerFetchRequests: acc.workerFetchRequests + x.workerFetchRequests,
                workerFetchBytes: acc.workerFetchBytes + x.workerFetchBytes,
                decodedPages: acc.decodedPages + x.decodedPages,
                workerJobs: acc.workerJobs + x.workerJobs,
            }), { requests: 0, bytes: 0, workerFetchRequests: 0, workerFetchBytes: 0, decodedPages: 0, workerJobs: 0 });
            const primarySt = snap.streaming.world?.stats ?? null;
            const worldStatsReconciliation = {
                scope: snap.streaming.worldStatsScope ?? 'primaryStreamingWorldOnly',
                scopeNote: 'worldStats 仅汇总主 streamingWorld（3 资产）；同资产多实例回退（?shareAssets=0）时额外打开的 extraStreamingWorlds 单独列出，主+额外合计应与浏览器 network(.vwp1 实际请求/字节) 一致',
                primary: { requests: primarySt?.rangeRequestsTotal ?? 0, bytes: primarySt?.rangeBytesFetched ?? 0, workerFetchRequests: primarySt?.workerFetchRequests ?? 0, workerFetchBytes: primarySt?.workerFetchBytes ?? 0 },
                extraWorlds: { count: extraWorldsStats.length, totals: extraSum, items: extraWorldsStats },
                combined: {
                    requests: (primarySt?.rangeRequestsTotal ?? 0) + extraSum.requests,
                    bytes: (primarySt?.rangeBytesFetched ?? 0) + extraSum.bytes,
                    workerFetchRequests: (primarySt?.workerFetchRequests ?? 0) + extraSum.workerFetchRequests,
                    workerFetchBytes: (primarySt?.workerFetchBytes ?? 0) + extraSum.workerFetchBytes,
                },
                network: { requests: network.requests, bytes: network.bytes },
                matchesNetwork: ((primarySt?.rangeRequestsTotal ?? 0) + extraSum.requests === network.requests) && ((primarySt?.rangeBytesFetched ?? 0) + extraSum.bytes === network.bytes),
            };

            await s.context.close();

            return { conv, snap, camera, hudShot, staticShot, sharedDedupe, network, active, errors, state, extraWorldsStats, worldStatsReconciliation };
        };
        const shared = await runEvalWorld('eval-world-shared-instances', '', { hud: '1059e-world-eval-shared-hud.png', static: '1059e-world-eval-shared-static.png' });
        const sharedSt = shared.snap.streaming.world?.stats ?? null;
        const sharedPool = shared.snap.streaming.sharedGpuPool ?? null;
        const sharedRuntimes = shared.snap.streaming.runtimes ?? [];

        addCheck('evalWorld.convergedAndErrors', shared.conv.every((v) => v === true) && shared.active.length === 4 && shared.errors,
            JSON.stringify({ conv: shared.conv, active: shared.active.length, console: shared.state.consoleErrors.slice(0, 2), page: shared.state.pageErrors.slice(0, 2), reqFailed: shared.state.requestFailures.slice(0, 2), validation: shared.snap.world.diagnostics.validationErrors.slice(0, 2) }));
        addCheck('evalWorld.rangeAll206', shared.network.r206 > 0 && shared.network.rFull === 0 && shared.network.rOther === 0 && sharedSt?.rangeRequestsFailed === 0 && sharedSt?.rangeRequestsFull200 === 0,
            JSON.stringify({ network: shared.network, world: { requests206: sharedSt?.rangeRequests206, total: sharedSt?.rangeRequestsTotal, failed: sharedSt?.rangeRequestsFailed, full200: sharedSt?.rangeRequestsFull200, bytes: sharedSt?.rangeBytesFetched } }));
        addCheck('evalWorld.gapPlannerMerged', sharedSt?.rangeGapAdaptive === true && (sharedSt?.rangeGapMode === 'h2-parallel' || sharedSt?.rangeGapMode === 'merge') && (sharedSt?.rangeMaxGapBytes ?? 0) > 0 && (sharedSt?.mergedRangeRequests ?? 0) > 0 && (sharedSt?.mergedSlices ?? 0) > 0,
            JSON.stringify({ adaptive: sharedSt?.rangeGapAdaptive, mode: sharedSt?.rangeGapMode, tier: sharedSt?.rangeGapRttTier, rttMs: sharedSt?.rangeRttMs, maxGapBytes: sharedSt?.rangeMaxGapBytes, maxBytes: sharedSt?.rangeMaxBytes, spans: sharedSt?.rangeSpansRequested, mergedRangeRequests: sharedSt?.mergedRangeRequests, mergedSlices: sharedSt?.mergedSlices, bridgedSlices: sharedSt?.bridgedSlices, bridgedCacheHits: sharedSt?.bridgedCacheHits, gapBytesFetched: sharedSt?.gapBytesFetched }));
        addCheck('evalWorld.workerFetchMain0', sharedSt?.workerFetchRequests > 0 && sharedSt?.workerFetch206 > 0 && sharedSt?.workerFetchFallbacks === 0 && sharedSt?.mainThreadDecodeMs === 0 && sharedSt?.decodePoolWorkerCount === 4
            && sharedRuntimes.every((r) => r.active && r.workerMode === 'worker' && (r.worker?.mainThreadDecodeMs ?? -1) === 0 && (r.worker?.workerJobs ?? 0) > 0),
            JSON.stringify({ workerFetch: { requests: sharedSt?.workerFetchRequests, status206: sharedSt?.workerFetch206, fallbacks: sharedSt?.workerFetchFallbacks, bytes: sharedSt?.workerFetchBytes }, mainThreadDecodeMs: sharedSt?.mainThreadDecodeMs, workers: sharedSt?.decodePoolWorkerCount, runtimes: sharedRuntimes.map((r) => ({ mode: r.workerMode, jobs: r.worker?.workerJobs, mainMs: r.worker?.mainThreadDecodeMs })) }));
        addCheck('evalWorld.sharedGpuPool', !!sharedPool && sharedPool.owners === 4 && sharedPool.gpuBufferBytes > 0 && sharedPool.gpuBufferBytes <= sharedPool.budgetBytes && sharedPool.usedBytes > 0 && sharedPool.residentPages > 0,
            JSON.stringify(sharedPool ? { owners: sharedPool.owners, gpuBufferBytes: sharedPool.gpuBufferBytes, budgetBytes: sharedPool.budgetBytes, usedBytes: sharedPool.usedBytes, residentPages: sharedPool.residentPages, installs: sharedPool.installs, evictions: sharedPool.evictions } : null));
        addCheck('evalWorld.screenshotNonBg', shared.hudShot.nonBackgroundRatio > 0.02 && shared.staticShot.nonBackgroundRatio > 0.02,
            JSON.stringify({ hud: { px: shared.hudShot.nonBackground, ratio: shared.hudShot.nonBackgroundRatio }, static: { px: shared.staticShot.nonBackground, ratio: shared.staticShot.nonBackgroundRatio } }));
        addCheck('evalWorld.worldPlannerRuntime', sharedSt?.worldPlanCalls > 0 && sharedSt?.worldPlannedSpans > 0 && sharedSt?.worldMergedSpans > 0 && sharedSt?.worldRequestedPages > 0 && (sharedSt?.worldDedupedPages ?? 0) > 0
            && sharedRuntimes.filter((r) => r.active).length === 4 && sharedRuntimes.filter((r) => r.active).every((r) => r.pageFetcher === 'world'),
            JSON.stringify({ worldPlanCalls: sharedSt?.worldPlanCalls, worldPlannedSpans: sharedSt?.worldPlannedSpans, worldMergedSpans: sharedSt?.worldMergedSpans, worldMergedSlices: sharedSt?.worldMergedSlices, worldCrossAssetSpans: sharedSt?.worldCrossAssetSpans, worldCrossAssetSlices: sharedSt?.worldCrossAssetSlices, worldDedupedPages: sharedSt?.worldDedupedPages, worldRequestedPages: sharedSt?.worldRequestedPages, worldRequestedSlices: sharedSt?.worldRequestedSlices, plannerStats: shared.snap.streaming.worldPageScheduler ?? null, pageFetchers: sharedRuntimes.filter((r) => r.active).map((r) => r.pageFetcher) }));

        // E2：同资产多实例回退为每实例独立流式资产副本（?shareAssets=0）—— 对照 Range/字节/Worker 去重与画面一致
        const unshared = await runEvalWorld('eval-world-unshared-instances', '&shareAssets=0', { hud: '1059e-world-eval-unshared-hud.png', static: '1059e-world-eval-unshared-static.png' });
        const unsharedSt = unshared.snap.streaming.world?.stats ?? null;
        const unsharedPool = unshared.snap.streaming.sharedGpuPool ?? null;
        const sharedStatic = readPng(join(outDir, shared.staticShot.file));
        const unsharedStatic = readPng(join(outDir, unshared.staticShot.file));
        const instanceDiff = compareImages(sharedStatic, unsharedStatic);
        const savedRequests = unshared.network.requests - shared.network.requests;
        const savedBytes = unshared.network.bytes - shared.network.bytes;

        addCheck('evalWorld.instanceShareDedup', unshared.errors && savedRequests > 0 && savedBytes > 0 && shared.worldStatsReconciliation.matchesNetwork && unshared.worldStatsReconciliation.matchesNetwork,
            JSON.stringify({ authoritativeScope: 'network/instanceShare（浏览器 .vwp1 实际请求/字节）', shared: { networkRequests: shared.network.requests, networkBytes: shared.network.bytes, worldStatsPrimaryRequests: sharedSt?.rangeRequestsTotal, worldStatsPrimaryBytes: sharedSt?.rangeBytesFetched, reconciliation: shared.worldStatsReconciliation }, unshared: { networkRequests: unshared.network.requests, networkBytes: unshared.network.bytes, worldStatsPrimaryRequests: unsharedSt?.rangeRequestsTotal, worldStatsPrimaryBytes: unsharedSt?.rangeBytesFetched, reconciliation: unshared.worldStatsReconciliation }, savedRequests, savedBytes, savedPercent: unshared.network.bytes > 0 ? Number((savedBytes / unshared.network.bytes * 100).toFixed(2)) : null, sameCameraViewProjection: shared.camera?.viewProjectionSha256 === unshared.camera?.viewProjectionSha256 }));
        addCheck('evalWorld.instanceShareRenderUnchanged', instanceDiff.strongDiffRatio <= 0.001,
            JSON.stringify({ compare: instanceDiff, sharedGpu: sharedPool ? { gpuBufferBytes: sharedPool.gpuBufferBytes, usedBytes: sharedPool.usedBytes, residentPages: sharedPool.residentPages } : null, unsharedGpu: unsharedPool ? { gpuBufferBytes: unsharedPool.gpuBufferBytes, usedBytes: unsharedPool.usedBytes, residentPages: unsharedPool.residentPages } : null, boundary: '同资产多实例共享流式资产（Range/slice/解码页缓存与 Worker 解码共享）；#1059 跨变换实例共享已对 vertexPos/vertexNormal/indices/payload 四流做 GPU 解码流去重（同 assetId#pageId 复用块与上传，实例平移+均匀缩放由着色器 instanceTransform 施加）' }));

        // E3：世界级 planner 回退对照（?worldPlanner=0 → 控制器直调 asset.fetchDecodePages）
        const plannerOff = await runEvalWorld('eval-world-world-planner-off', '&worldPlanner=0', { hud: '1059f-world-eval-planner-off-hud.png', static: '1059f-world-eval-planner-off-static.png' });
        const plannerOffSt = plannerOff.snap.streaming.world?.stats ?? null;
        const plannerOffActive = (plannerOff.snap.streaming.runtimes ?? []).filter((r) => r.active);
        const plannerOffNetwork = plannerOff.network;
        const plannerSavedRequests = plannerOffNetwork.requests - shared.network.requests;
        const plannerSavedBytes = plannerOffNetwork.bytes - shared.network.bytes;

        addCheck('evalWorld.worldPlannerFallback', plannerOff.errors && plannerOff.conv.every((v) => v === true) && plannerOffActive.length === 4
            && plannerOffSt?.worldPlanCalls === 0 && plannerOffActive.every((r) => r.pageFetcher === 'asset')
            && plannerOff.worldStatsReconciliation.matchesNetwork,
            JSON.stringify({ conv: plannerOff.conv, active: plannerOffActive.length, worldPlanCalls: plannerOffSt?.worldPlanCalls, pageFetchers: plannerOffActive.map((r) => r.pageFetcher), network: plannerOffNetwork, reconciliation: plannerOff.worldStatsReconciliation }));
        addCheck('evalWorld.worldPlannerRuntimeCompare', plannerOff.errors && shared.errors && plannerOff.conv.every((v) => v === true) && shared.conv.every((v) => v === true)
            && sharedSt?.worldPlanCalls > 0 && (sharedSt?.worldDedupedPages ?? 0) > 0 && plannerSavedRequests >= 0 && plannerSavedBytes >= 0
            && shared.worldStatsReconciliation.matchesNetwork,
            JSON.stringify({ authoritativeScope: 'network/plannerA-B（同一评估世界与相机，worldPlanner 默认 vs ?worldPlanner=0）', worldPlannerOn: { networkRequests: shared.network.requests, networkBytes: shared.network.bytes, worldPlanCalls: sharedSt?.worldPlanCalls, worldPlannedSpans: sharedSt?.worldPlannedSpans, worldMergedSpans: sharedSt?.worldMergedSpans, worldDedupedPages: sharedSt?.worldDedupedPages, worldRequestedPages: sharedSt?.worldRequestedPages, planner: shared.snap.streaming.worldPageScheduler ?? null }, worldPlannerOff: { networkRequests: plannerOffNetwork.requests, networkBytes: plannerOffNetwork.bytes, worldPlanCalls: plannerOffSt?.worldPlanCalls, planner: plannerOff.snap.streaming.worldPageScheduler ?? null }, savedRequests: plannerSavedRequests, savedBytes: plannerSavedBytes, savedPercent: plannerOffNetwork.bytes > 0 ? Number((plannerSavedBytes / plannerOffNetwork.bytes * 100).toFixed(2)) : null, sameCameraViewProjection: shared.camera?.viewProjectionSha256 === plannerOff.camera?.viewProjectionSha256 }));

        // E4：同资产不同变换实例 GPU 解码流去重（?dedupeDecoded=0 对照）
        const dedupeOff = await runEvalWorld('eval-world-dedupe-off', '&dedupeDecoded=0', { hud: '1059f-world-eval-dedupe-off-hud.png', static: '1059f-world-eval-dedupe-off-static.png' });
        const dedupeOffPool = dedupeOff.snap.streaming.sharedGpuPool ?? null;
        const dedupeLayouts = shared.sharedDedupe?.layouts ?? {};
        const dedupeContent = shared.sharedDedupe?.content ?? [];
        const dedupeL0 = dedupeLayouts['citadel_128#0'];
        const dedupeL1 = dedupeLayouts['citadel_128#1'];
        const dedupeContentOk = dedupeContent.length === 2 && dedupeContent.every((c) => c.ok && c.storedAssetLocal === true && Object.values(c.diffs ?? {}).every((d) => d.mismatches === 0));
        const dedupeLayoutOk = !!dedupeL0 && !!dedupeL1
            && dedupeL0.vertexBlockStart === dedupeL1.vertexBlockStart
            && dedupeL0.vertBase === dedupeL1.vertBase
            && dedupeL0.vertexPosByteOffset === dedupeL1.vertexPosByteOffset
            && dedupeL0.vertexNormalByteOffset === dedupeL1.vertexNormalByteOffset
            && dedupeL0.indexBlockStart === dedupeL1.indexBlockStart
            && dedupeL0.payloadBlockStart === dedupeL1.payloadBlockStart
            && (dedupeL0.sharedVertices === true || dedupeL1.sharedVertices === true)
            && (dedupeL0.sharedIndices === true || dedupeL1.sharedIndices === true)
            && (dedupeL0.sharedPayload === true || dedupeL1.sharedPayload === true);
        const dedupeSavedBytes = (dedupeOffPool?.usedBytes ?? 0) - (sharedPool?.usedBytes ?? 0);
        const dedupeUploadSaved = (dedupeOffPool?.uploadBytes ?? 0) - (sharedPool?.uploadBytes ?? 0);
        const dedupeRenderDiff = dedupeOff.staticShot && shared.staticShot
            ? compareImages(readPng(join(outDir, shared.staticShot.file)), readPng(join(outDir, dedupeOff.staticShot.file)))
            : null;

        addCheck('evalWorld.gpuDecodedDedupe', shared.errors && dedupeOff.errors && shared.conv.every((v) => v === true) && dedupeOff.conv.every((v) => v === true)
            && (sharedPool?.sharedStreamHits ?? 0) > 0 && (sharedPool?.sharedStreamBlocksSaved ?? 0) > 0 && (sharedPool?.sharedStreamBytesSaved ?? 0) > 0
            && (sharedPool?.sharedStreamVertexBlocksSaved ?? 0) > 0 && (sharedPool?.sharedStreamVertexBytesSaved ?? 0) > 0
            && dedupeLayoutOk && dedupeContentOk && dedupeSavedBytes > 0 && dedupeUploadSaved > 0
            && dedupeRenderDiff !== null && dedupeRenderDiff.strongDiffRatio <= 0.001
            && (dedupeOffPool?.sharedStreamPages ?? 0) === 0,
            JSON.stringify({ authoritativeScope: '浏览器真实共享 GPU 池（同一评估世界与相机，默认 vs ?dedupeDecoded=0；四流共享 + 着色器实例变换）', dedupeOn: sharedPool ? { usedBytes: sharedPool.usedBytes, uploadBytes: sharedPool.uploadBytes, installs: sharedPool.installs, residentPages: sharedPool.residentPages, sharedStreamPages: sharedPool.sharedStreamPages, sharedStreamHits: sharedPool.sharedStreamHits, sharedStreamBlocksSaved: sharedPool.sharedStreamBlocksSaved, sharedStreamBytesSaved: sharedPool.sharedStreamBytesSaved, sharedStreamVertexBlocksSaved: sharedPool.sharedStreamVertexBlocksSaved, sharedStreamVertexBytesSaved: sharedPool.sharedStreamVertexBytesSaved, sharedStreamActiveKeys: sharedPool.sharedStreamActiveKeys } : null, dedupeOff: dedupeOffPool ? { usedBytes: dedupeOffPool.usedBytes, uploadBytes: dedupeOffPool.uploadBytes, installs: dedupeOffPool.installs, residentPages: dedupeOffPool.residentPages, sharedStreamPages: dedupeOffPool.sharedStreamPages } : null, savedBytes: dedupeSavedBytes, uploadBytesSaved: dedupeUploadSaved, layouts: { owner0: dedupeL0, owner1: dedupeL1 }, content: dedupeContent.map((c) => ({ owner: c.owner, ok: c.ok, storedAssetLocal: c.storedAssetLocal, instanceTransform: c.instanceTransform, diffs: c.diffs })), renderCompare: dedupeRenderDiff }));

        // E5：流式（着色器实例变换 + 四流共享）vs 静态整包（CPU 烘焙实例变换）同相机画面对照
        const staticEval = await openWorldPage(`world=../../virtual-mesh/world/${evalWorldFile}`, 'eval-world-static');
        const staticConv = await staticEval.page.evaluate(async () => window.__vmWorld.waitIdle ? window.__vmWorld.waitIdle() : null);
        void staticConv;
        await staticEval.page.waitForTimeout(900);
        const staticCamera = cameraWithHash(await staticEval.page.evaluate(() => window.__vmWorld.getCameraState ? window.__vmWorld.getCameraState() : null));
        await staticEval.page.evaluate(() => window.__vmWorld.setHudVisible(false));
        await staticEval.page.evaluate(async () => { await window.__vmWorld.waitIdle(); });
        const staticEvalShot = await shot(staticEval.page, '1059g-world-eval-static.png', { scenario: 'eval-world-static', cameraViewProjectionSha256: staticCamera?.viewProjectionSha256 ?? null });
        const staticEvalErrors = staticEval.state.consoleErrors.length === 0 && staticEval.state.pageErrors.length === 0 && staticEval.state.requestFailures.length === 0;
        const staticVsStreamDiff = compareImages(readPng(join(outDir, shared.staticShot.file)), readPng(join(outDir, staticEvalShot.file)));

        await staticEval.context.close();
        addCheck('evalWorld.shaderTransformMatchesStatic', staticEvalErrors && shared.errors
            && shared.camera?.viewProjectionSha256 === staticCamera?.viewProjectionSha256
            && staticVsStreamDiff.strongDiffRatio <= 0.005,
            JSON.stringify({ authoritativeScope: '同一评估世界与相机：流式（着色器 instanceTransform + 四流共享）vs 静态整包（CPU 烘焙实例变换）', streamingStaticShot: shared.staticShot, staticShot: staticEvalShot, cameraSame: shared.camera?.viewProjectionSha256 === staticCamera?.viewProjectionSha256, cameraViewProjectionSha256: shared.camera?.viewProjectionSha256 ?? null, compare: staticVsStreamDiff, staticErrors: { console: staticEval.state.consoleErrors.slice(0, 2), page: staticEval.state.pageErrors.slice(0, 2), requestFailures: staticEval.state.requestFailures.slice(0, 2) } }));

        report.scenarios.worldEval = {
            worldFile: report.meta.evalWorld,
            shared: { converged: shared.conv, worldStats: sharedSt, worldStatsScope: 'primaryStreamingWorldOnly', worldPlanner: shared.snap.streaming.worldPlanner ?? null, worldPageScheduler: shared.snap.streaming.worldPageScheduler ?? null, extraWorldsStats: shared.extraWorldsStats, worldStatsReconciliation: shared.worldStatsReconciliation, sharedGpuPool: sharedPool, runtimeSummaries: sharedRuntimes.map(simplifyRuntime), camera: shared.camera, network: shared.network, screenshots: { hud: shared.hudShot, static: shared.staticShot }, rangeLogSample: shared.snap.streaming.world?.rangeLog?.slice(-20) ?? [] },
            unshared: { converged: unshared.conv, worldStats: unsharedSt, worldStatsScope: 'primaryStreamingWorldOnly', extraWorldsStats: unshared.extraWorldsStats, worldStatsReconciliation: unshared.worldStatsReconciliation, sharedGpuPool: unsharedPool, runtimeSummaries: (unshared.snap.streaming.runtimes ?? []).map(simplifyRuntime), camera: unshared.camera, network: unshared.network, screenshots: { hud: unshared.hudShot, static: unshared.staticShot } },
            plannerOff: { converged: plannerOff.conv, worldStats: plannerOffSt, worldPageScheduler: plannerOff.snap.streaming.worldPageScheduler ?? null, runtimeSummaries: plannerOffActive.map(simplifyRuntime), camera: plannerOff.camera, network: plannerOffNetwork, worldStatsReconciliation: plannerOff.worldStatsReconciliation, screenshots: { hud: plannerOff.hudShot, static: plannerOff.staticShot } },
            dedupeOff: { converged: dedupeOff.conv, sharedGpuPool: dedupeOffPool, runtimeSummaries: (dedupeOff.snap.streaming.runtimes ?? []).filter((r) => r.active).map(simplifyRuntime), camera: dedupeOff.camera, network: dedupeOff.network, screenshots: { hud: dedupeOff.hudShot, static: dedupeOff.staticShot } },
            gpuDecodedDedupe: { dedupeOn: sharedPool, dedupeOff: dedupeOffPool, layouts: { owner0: dedupeL0, owner1: dedupeL1 }, content: dedupeContent.map((c) => ({ owner: c.owner, ok: c.ok, storedAssetLocal: c.storedAssetLocal, instanceTransform: c.instanceTransform, diffs: c.diffs })), savedBytes: dedupeSavedBytes, uploadBytesSaved: dedupeUploadSaved, renderCompare: dedupeRenderDiff },
            shaderTransformStaticCompare: { cameraSame: shared.camera?.viewProjectionSha256 === staticCamera?.viewProjectionSha256, cameraViewProjectionSha256: shared.camera?.viewProjectionSha256 ?? null, compare: staticVsStreamDiff, screenshots: { streaming: shared.staticShot, static: staticEvalShot } },
            worldPlannerCompare: { authoritativeScope: 'network/plannerA-B（同一评估世界与相机，worldPlanner 默认 vs ?worldPlanner=0）', on: { networkRequests: shared.network.requests, networkBytes: shared.network.bytes, worldPlanCalls: sharedSt?.worldPlanCalls, worldPlannedSpans: sharedSt?.worldPlannedSpans, worldMergedSpans: sharedSt?.worldMergedSpans, worldDedupedPages: sharedSt?.worldDedupedPages, worldRequestedPages: sharedSt?.worldRequestedPages }, off: { networkRequests: plannerOffNetwork.requests, networkBytes: plannerOffNetwork.bytes, worldPlanCalls: plannerOffSt?.worldPlanCalls }, savedRequests: plannerSavedRequests, savedBytes: plannerSavedBytes, savedPercent: plannerOffNetwork.bytes > 0 ? Number((plannerSavedBytes / plannerOffNetwork.bytes * 100).toFixed(2)) : null, sameCameraViewProjection: shared.camera?.viewProjectionSha256 === plannerOff.camera?.viewProjectionSha256 },
            instanceShare: { authoritativeScope: 'network/instanceShare（浏览器 .vwp1 实际请求/字节；worldStats 仅主 streamingWorld，不含 extraStreamingWorlds）', savedRequests, savedBytes, savedPercent: unshared.network.bytes > 0 ? Number((savedBytes / unshared.network.bytes * 100).toFixed(2)) : null, renderCompare: instanceDiff, sameCameraViewProjection: shared.camera?.viewProjectionSha256 === unshared.camera?.viewProjectionSha256, worldStatsReconciliation: { shared: shared.worldStatsReconciliation, unshared: unshared.worldStatsReconciliation } },
        };
    }
    report.scenarios.worldRealEval = { skipped: true, reason: '未提供 --eval-real-world' };
    if (report.meta.evalRealWorld)
    {
        const realFile = report.meta.evalRealWorld.fileName;
        const s = await openWorldPage(`world=../../virtual-mesh/world/${realFile}&streaming=1&budget=64&feedbackInterval=2`, 'eval-real-world');
        const conv = await s.page.evaluate(async () => window.__vmWorld.waitStreamingConverged({ maxIterations: 80, timeoutMs: 30000 }));

        await s.page.waitForTimeout(800);
        const snap = await s.page.evaluate(() => ({
            world: window.__vmWorld.getSnapshot(),
            streaming: window.__vmWorld.getStreamingSnapshot(),
            camera: window.__vmWorld.getCameraState ? window.__vmWorld.getCameraState() : null,
            diagnostics: window.__vmWorld.getDiagnostics ? window.__vmWorld.getDiagnostics() : null,
        }));
        const camera = cameraWithHash(snap.camera);
        const hudShot = await shot(s.page, '1059e-world-real-2k-hud.png', { scenario: 'eval-real-world', converged: conv });

        await s.page.evaluate(() => window.__vmWorld.setHudVisible(false));
        await s.page.evaluate(async () => { await window.__vmWorld.waitIdle(); });
        const staticShot = await shot(s.page, '1059e-world-real-2k-static.png', { scenario: 'eval-real-world', converged: conv, cameraViewProjectionSha256: camera?.viewProjectionSha256 ?? null, cameraOrbit: camera?.orbit ?? null });
        const network = summarizeWorldNetwork(s.state.worldResponses);
        const active = (snap.streaming.runtimes ?? []).filter((r) => r.active);
        const errors = s.state.consoleErrors.length === 0 && s.state.pageErrors.length === 0 && s.state.requestFailures.length === 0 && snap.world.diagnostics.validationErrors.length === 0;
        const worldSt = snap.streaming.world?.stats ?? null;
        const realTexCount = snap.world.world?.textures?.length ?? 0;

        addCheck('realWorld.convergedAndErrors', conv.every((v) => v === true) && active.length === 2 && errors,
            JSON.stringify({ conv, active: active.length, console: s.state.consoleErrors.slice(0, 2), page: s.state.pageErrors.slice(0, 2), validation: snap.world.diagnostics.validationErrors.slice(0, 2) }));
        addCheck('realWorld.textureStreamingRange206', worldSt?.texturesLoaded === 4 && realTexCount === 4 && worldSt?.textureRangeRequests === 4 && (worldSt?.textureRangeBytes ?? 0) > 10 * 1024 * 1024 && worldSt?.textureLoadMs > 0 && network.r206 > 0 && network.rFull === 0 && network.rOther === 0 && worldSt?.rangeRequestsFailed === 0 && worldSt?.rangeRequestsFull200 === 0,
            JSON.stringify({ texturesLoaded: worldSt?.texturesLoaded, textureRangeRequests: worldSt?.textureRangeRequests, textureRangeBytes: worldSt?.textureRangeBytes, textureLoadMs: worldSt?.textureLoadMs, texturePeakConcurrent: worldSt?.texturePeakConcurrent, network, world: { requests206: worldSt?.rangeRequests206, failed: worldSt?.rangeRequestsFailed, full200: worldSt?.rangeRequestsFull200 } }));
        addCheck('realWorld.workerFetchMain0', worldSt?.workerFetchRequests > 0 && worldSt?.mainThreadDecodeMs === 0 && worldSt?.decodePoolWorkerCount === 4
            && active.every((r) => r.workerMode === 'worker' && (r.worker?.mainThreadDecodeMs ?? -1) === 0),
            JSON.stringify({ workerFetchRequests: worldSt?.workerFetchRequests, workerFetch206: worldSt?.workerFetch206, mainThreadDecodeMs: worldSt?.mainThreadDecodeMs, workers: worldSt?.decodePoolWorkerCount, runtimes: active.map((r) => ({ mode: r.workerMode, jobs: r.worker?.workerJobs, mainMs: r.worker?.mainThreadDecodeMs })) }));
        addCheck('realWorld.screenshotNonBg', hudShot.nonBackgroundRatio > 0.02 && staticShot.nonBackgroundRatio > 0.02,
            JSON.stringify({ hud: { px: hudShot.nonBackground, ratio: hudShot.nonBackgroundRatio }, static: { px: staticShot.nonBackground, ratio: staticShot.nonBackgroundRatio } }));

        report.scenarios.worldRealEval = {
            worldFile: report.meta.evalRealWorld,
            license: 'Khronos DamagedHelmet（CC-BY-4.0，作者 ctxwing / theblueturtle_，本地离线转 VTC1 2K，不入库不随仓库分发）',
            converged: conv,
            worldStats: worldSt,
            runtimeSummaries: (snap.streaming.runtimes ?? []).map(simplifyRuntime),
            camera,
            network,
            screenshots: { hud: hudShot, static: staticShot },
            boundary: 'VWP1 贴图容器为 VTC1（真实 2K PBR 四通道由 AVIF/PNG 离线转换）；已完成：世界贴图默认 Worker 解码（textureDecodeSource=worker、4 jobs、主线程解码调用 0 ms；?texdec=main 可回退主线程）与全通道 BC 直传世界贴图（#1105 合入）；仍剩余：AVIF 直存 VWP1 / AVIF→BC 等（#1059/#1060 后续）',
        };
        await s.context.close();
    }

    // ------------------------------------------------------------------
    // 场景 D：可选 10M+ 大资产（自适应 ring & 32 MB 准入 churn 对照）
    // ------------------------------------------------------------------
    if (report.meta.largeAsset)
    {
        const largeFile = report.meta.largeAsset.fileName;
        const runLarge = async ({ budgetMB, view, framesToWait, convergeTimeoutMs, convergeMaxIterations, prefix, name, expectConverged, admissionParam, ringParam, budgetLodParam }) =>
        {
            const extra = `&admission=${admissionParam}`
                + (ringParam ? `&ringSize=${ringParam}` : '')
                + (budgetLodParam !== undefined ? `&budgetLod=${budgetLodParam}` : '');
            const s = await openStreamingPage(
                `asset=../../virtual-mesh/${largeFile}&streaming=1&budget=${budgetMB}&workers=4&feedbackInterval=4&feedbackThrottle=adaptive&ghost=1&view=${view}${extra}`,
                name,
            );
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
                    ringSize: st0?.feedbackRingSize,
                    ringCapacity: st0?.feedbackRingCapacity,
                    ringAdaptive: st0?.feedbackRingAdaptive,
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
            // 压力/未收敛场景：固定观察窗口内持续渲染闭环（按需渲染 + 等帧），收集稳定后的统计
            await s.page.evaluate(async () =>
            {
                window.__vmStream.requestRender();
                await new Promise((resolve) => setTimeout(resolve, 1200));
            });
            // 稳定后、自动旋转前抓同一相机角度截图（跨预算口径对照用：默认视角静止帧；隐藏 HUD/诊断/状态浮层避免运行时数字进入画面对照）
            const cameraRaw = await s.page.evaluate(async () =>
            {
                for (const id of ['hud', 'diagnostics', 'status'])
                {
                    const el = document.getElementById(id);

                    if (el) el.style.visibility = 'hidden';
                }
                window.__vmStream.requestRender();
                await Promise.race([
                    window.__vmStream.waitFrames(1),
                    new Promise((resolve) => setTimeout(resolve, 1500)),
                ]);
                const gpu = window.__vmStream.getWebGPU?.();

                if (gpu?.device?.queue?.onSubmittedWorkDone)
                {
                    await Promise.race([
                        gpu.device.queue.onSubmittedWorkDone(),
                        new Promise((resolve) => setTimeout(resolve, 1500)),
                    ]);
                }
                const cam = window.__vmStream.getCameraState?.() ?? null;

                return cam;
            });
            const camera = cameraRaw ? {
                ...cameraRaw,
                viewProjectionSha256: cameraRaw.viewProjection
                    ? createHash('sha256').update(Buffer.from(new Float32Array(cameraRaw.viewProjection).buffer)).digest('hex')
                    : null,
            } : null;
            const staticShot = await shot(s.page, `1059c-${name}-static.png`, {
                scenario: name,
                asset: largeFile,
                budgetMB,
                view,
                stage: 'converged-default-view-static',
                cameraViewProjectionSha256: camera?.viewProjectionSha256 ?? null,
                cameraOrbit: camera?.orbit ?? null,
            });
            await s.page.evaluate(() =>
            {
                for (const id of ['hud', 'diagnostics', 'status'])
                {
                    const el = document.getElementById(id);

                    if (el) el.style.visibility = '';
                }
            });
            const frames = await s.page.evaluate(async (count) =>
            {
                window.__vmStream.setAutoRotate(true);
                await window.__vmStream.waitFrames(count);
                const hud = window.__vmStream.getHud();

                window.__vmStream.setAutoRotate(false);

                return { frameDtP50: hud.frameDtP50, frameDtP95: hud.frameDtP95, submitP50: hud.submitP50, submitP95: hud.submitP95, renderedFrames: hud.renderedFrames };
            }, framesToWait);
            if (expectConverged)
            {
                // 自动旋转后相机/需求已变化：等待闭环收敛到稳定态再快照（避免旋转末帧新缺页导致检查抖动）
                await s.page.evaluate(async () => { await window.__vmStream.waitForConverged({ maxIterations: 40, timeoutMs: 6000 }); });
            }
            const snap = await s.page.evaluate(() =>
            {
                const st = window.__vmStream.getStreamingStats();
                const hud = window.__vmStream.getHud();
                const rangeLog = window.__vmStream.getRangeLog();
                const mem = performance.memory ? { usedJSHeapSize: performance.memory.usedJSHeapSize, totalJSHeapSize: performance.memory.totalJSHeapSize } : null;

                return { stats: st, loadStats: window.__vmStream.getInfo().loadStats, hud: { memoryStats: hud.memoryStats, gpuStats: hud.gpuStats, verification: hud.verification }, rangeLog, mem, diagnostics: hud.diagnostics };
            });
            await shot(s.page, `1059c-${name}.png`, { scenario: name, asset: largeFile, budgetMB, view, converged: conv, admission: admissionParam });
            const st = snap.stats;
            const c = st?.controller ?? null;
            const pool = st?.pool ?? null;
            const rangeLog = snap.rangeLog ?? [];
            const range206 = rangeLog.filter((e) => e.status === 206).length;
            const rangeFull = rangeLog.filter((e) => e.kind === 'full').length;
            const rangeErr = rangeLog.filter((e) => e.kind === 'error').length;

            log(`[${name}] conv=${conv} ring=${st?.feedbackRingSize}/${st?.feedbackRingCapacity} resident=${pool?.residentSlots}/${pool?.capacitySlots} installs=${pool?.installs} evictions=${pool?.evictions} deferred=${c?.deferredRequests} admission=${c?.admissionAdmitted}/${c?.admissionDeferred}/coal=${c?.admissionCooldownSkipped} coverage=${c?.lastDemandCoverage} budgetLod=${c?.budgetLodEnabled}/${c?.budgetLodScale}/${c?.budgetLodUpgrades}/est=${c?.budgetLodEstimatedPages} reqs=${st?.rangeRequestsTotal} bytes=${st?.rangeBytesFetched} wf=${st?.workerFetch?.requests}/${st?.workerFetch?.bytes}/fb=${st?.workerFetch?.fallbacks} merged=${st?.mergedRangeRequests}/${st?.mergedSlices}/${st?.rangeSpansRequested}`);
            addCheck(`${prefix}.active`, st?.active === true && st?.assetKind === 'vgc-streaming' && (st?.totalPages ?? 0) >= 1000, JSON.stringify({ active: st?.active, kind: st?.assetKind, pages: st?.totalPages, bytes: st?.totalAssetBytes }));
            addCheck(`${prefix}.rangeAll206`, rangeLog.length > 0 && range206 > 0 && rangeFull === 0 && rangeErr === 0, JSON.stringify({ rangeLog: rangeLog.length, r206: range206, full: rangeFull, err: rangeErr, totalRequests: st?.rangeRequestsTotal, bytes: st?.rangeBytesFetched }));
            addCheck(`${prefix}.worker`, st?.workerMode === 'worker' && (st?.workerCount ?? 0) > 0 && (st?.asset?.worker?.workerJobs ?? 0) > 0 && (st?.asset?.mainThreadDecodeMs ?? -1) === 0, JSON.stringify({ mode: st?.workerMode, workers: st?.workerCount, jobs: st?.asset?.worker?.workerJobs, mainMs: st?.asset?.mainThreadDecodeMs }));
            addCheck(`${prefix}.budgetBounded`, !!pool && pool.residentSlots <= pool.capacitySlots && pool.budgetBytes === budgetMB * 1024 * 1024 && (c?.pagesInstalled ?? 0) > 0, JSON.stringify({ budget: pool?.budgetBytes, capacity: pool?.capacitySlots, resident: pool?.residentSlots, peak: pool?.peakResidentSlots, installed: c?.pagesInstalled, evictions: pool?.evictions, deferred: c?.deferredRequests, rejected: c?.pagesRejectedBudget }));
            addCheck(`${prefix}.ringAdaptiveNoTruncation`, st?.feedbackRingAdaptive === true && (st?.feedbackRingCapacity ?? 0) >= (st?.feedbackRingSize ?? 0) && (st?.feedbackRingSize ?? 0) >= 32768 && (c?.feedbackRingOverflowFrames ?? 0) === 0, JSON.stringify({ size: st?.feedbackRingSize, capacity: st?.feedbackRingCapacity, adaptive: st?.feedbackRingAdaptive, overflow: c?.feedbackRingOverflowFrames, expansions: c?.feedbackRingExpansions, maxCount: c?.feedbackMaxFeedbackCount, reads: c?.feedbackReads, skipped: c?.feedbackSkippedReads }));
            addCheck(`${prefix}.noErrors`, s.state.consoleErrors.length === 0 && s.state.pageErrors.length === 0 && s.state.requestFailures.length === 0 && (snap.diagnostics?.validationErrors?.length ?? 0) === 0, JSON.stringify({ console: s.state.consoleErrors.slice(0, 3), page: s.state.pageErrors.slice(0, 2), reqFailed: s.state.requestFailures.slice(0, 2), validation: (snap.diagnostics?.validationErrors ?? []).slice(0, 2) }));
            addCheck(`${prefix}.screenshotNonBg`, report.screenshots[report.screenshots.length - 1].nonBackgroundRatio > 0.01, `nonBg=${(report.screenshots[report.screenshots.length - 1].nonBackgroundRatio * 100).toFixed(2)}%`);
            if (expectConverged) addCheck(`${prefix}.converged`, conv === true && c?.converged === true, JSON.stringify({ conv, converged: c?.converged, unresolved: c?.lastUnresolvedPages, firstConvergedMs: st?.firstConvergedMs, demand: c?.lastDemandPages, resident: pool?.residentSlots, cap: pool?.capacitySlots }));

            const scenario = {
                asset: report.meta.largeAsset,
                budgetMB,
                view,
                admissionParam,
                ringParam: ringParam ?? null,
                budgetLodParam: budgetLodParam ?? null,
                expectConverged,
                converged: conv === true,
                convergeResult: conv,
                initial,
                frames,
                staticShot,
                camera,
                stats: st,
                sourceTriangles: snap.loadStats?.sourceTriangles ?? null,
                runtimeSummary: simplifyRuntime(st),
                rangeLogSummary: { total: rangeLog.length, status206: range206, full200: rangeFull, errors: rangeErr, bytes: rangeLog.reduce((n, e) => n + (e.bytes || 0), 0) },
                memory: { jsHeap: snap.mem, engine: snap.hud.memoryStats, gpu: snap.hud.gpuStats },
                verification: snap.hud.verification,
                network: { requests: s.state.assetRequests.length, responses: s.state.assetResponses.length, all206: s.state.assetResponses.length > 0 && s.state.assetResponses.every((r) => r.status === 206) },
                diagnostics: snap.diagnostics,
            };

            await s.context.close();

            return scenario;
        };

        // D1：96 MB 默认自适应 ring（不传 ringSize）收敛/无截断
        report.scenarios.largeStreaming = await runLarge({
            budgetMB: 96,
            view: 'default',
            framesToWait: 120,
            convergeTimeoutMs: 30000,
            convergeMaxIterations: 150,
            prefix: 'large',
            name: 'large-streaming-converged-96mb-adaptive-ring',
            expectConverged: true,
            admissionParam: 1,
            ringParam: null,
        });
        // D2：32 MB 压力预算（admission=0 基线，保持 Phase B/C 口径）
        report.scenarios.largeStreamingPressureBaseline = await runLarge({
            budgetMB: 32,
            view: 'default',
            framesToWait: 60,
            convergeTimeoutMs: 8000,
            convergeMaxIterations: 30,
            prefix: 'largePressureBaseline',
            name: 'large-streaming-pressure-32mb-admission-off',
            expectConverged: false,
            admissionParam: 0,
            ringParam: null,
            budgetLodParam: 0,
        });
        // D3：32 MB 压力预算（admission=1 准入/背压/可见集保护，budgetLod 关闭 = Phase C 对照）
        report.scenarios.largeStreamingPressureAdmission = await runLarge({
            budgetMB: 32,
            view: 'default',
            framesToWait: 60,
            convergeTimeoutMs: 8000,
            convergeMaxIterations: 30,
            prefix: 'largePressureAdmission',
            name: 'large-streaming-pressure-32mb-admission-on',
            expectConverged: false,
            admissionParam: 1,
            ringParam: null,
            budgetLodParam: 0,
        });
        // D4：32 MB 压力预算（admission=1 + 预算感知 LOD/阈值降级 = Phase D 收敛路径）
        report.scenarios.largeStreamingPressureBudgetLod = await runLarge({
            budgetMB: 32,
            view: 'default',
            framesToWait: 60,
            convergeTimeoutMs: 20000,
            convergeMaxIterations: 150,
            prefix: 'largePressureBudgetLod',
            name: 'large-streaming-pressure-32mb-budget-lod-on',
            expectConverged: true,
            admissionParam: 1,
            ringParam: null,
            budgetLodParam: 1,
        });
        // D5：36 MB 紧预算（admission=1 + 预算感知 LOD）
        report.scenarios.largeStreamingTight36BudgetLod = await runLarge({
            budgetMB: 36,
            view: 'default',
            framesToWait: 60,
            convergeTimeoutMs: 20000,
            convergeMaxIterations: 150,
            prefix: 'largeTight36BudgetLod',
            name: 'large-streaming-tight-36mb-budget-lod-on',
            expectConverged: true,
            admissionParam: 1,
            ringParam: null,
            budgetLodParam: 1,
        });
        const base = report.scenarios.largeStreamingPressureBaseline?.stats;
        const adm = report.scenarios.largeStreamingPressureAdmission?.stats;
        const lod = report.scenarios.largeStreamingPressureBudgetLod?.stats;
        const lod36 = report.scenarios.largeStreamingTight36BudgetLod?.stats;
        const baseEv = base?.pool?.evictions ?? 0;
        const admEv = adm?.pool?.evictions ?? 0;
        const baseReq = base?.rangeRequestsTotal ?? 0;
        const admReq = adm?.rangeRequestsTotal ?? 0;

        addCheck('largePressureAdmission.churnReduced', baseEv > 0 && adm?.controller?.admissionEnabled === true && admEv < baseEv && admReq < baseReq,
            JSON.stringify({ baseline: { evictions: baseEv, installs: base?.pool?.installs, rangeRequests: baseReq, rangeBytes: base?.rangeBytesFetched, deferred: base?.controller?.deferredRequests, coverage: base?.controller?.lastDemandCoverage }, admission: { evictions: admEv, installs: adm?.pool?.installs, rangeRequests: admReq, rangeBytes: adm?.rangeBytesFetched, deferred: adm?.controller?.deferredRequests, admitted: adm?.controller?.admissionAdmitted, cooldownSkipped: adm?.controller?.admissionCooldownSkipped, coverage: adm?.controller?.lastDemandCoverage }, evictionReductionPercent: baseEv > 0 ? Number(((baseEv - admEv) / baseEv * 100).toFixed(2)) : null, rangeReductionPercent: baseReq > 0 ? Number(((baseReq - admReq) / baseReq * 100).toFixed(2)) : null }));
        addCheck('largePressureAdmission.honestNotConverged', base?.controller?.converged === false && adm?.controller?.converged === false && (adm?.controller?.lastDemandResidentPages ?? 0) > 0,
            JSON.stringify({ baselineConverged: base?.controller?.converged, admissionConverged: adm?.controller?.converged, demand: adm?.controller?.lastDemandPages, residentDemand: adm?.controller?.lastDemandResidentPages, capacitySlots: adm?.pool?.capacitySlots, note: 'budgetLod=0 对照：需求 > 32 MB 容量时准入抑制 churn 但如实不虚报收敛' }));
        addCheck('largePressureBudgetLod.converged', lod?.controller?.converged === true && lod?.controller?.budgetLodEnabled === true && (lod?.controller?.budgetLodScale ?? 1) > 1 && (lod?.controller?.lastDemandPages ?? 0) > 0 && (lod?.controller?.lastUnresolvedPages ?? 1) === 0 && (lod?.pool?.residentSlots ?? 0) <= (lod?.pool?.capacitySlots ?? 0),
            JSON.stringify({ converged: lod?.controller?.converged, budgetLodEnabled: lod?.controller?.budgetLodEnabled, scale: lod?.controller?.budgetLodScale, upgrades: lod?.controller?.budgetLodUpgrades, estimated: lod?.controller?.budgetLodEstimatedPages, target: lod?.controller?.budgetLodTargetPages, demand: lod?.controller?.lastDemandPages, unresolved: lod?.controller?.lastUnresolvedPages, capacitySlots: lod?.pool?.capacitySlots, resident: lod?.pool?.residentSlots, evictions: lod?.pool?.evictions, rangeRequests: lod?.rangeRequestsTotal, rangeBytes: lod?.rangeBytesFetched, workerFetch: lod?.workerFetch, mergedRangeRequests: lod?.mergedRangeRequests, mergedSlices: lod?.mergedSlices, firstConvergedMs: lod?.firstConvergedMs, mainThreadDecodeMs: lod?.asset?.mainThreadDecodeMs }));
        addCheck('largePressureBudgetLod.reducedVsAdmissionOnly', lod?.controller?.budgetLodEnabled === true && (lod?.pool?.evictions ?? 0) <= admEv && (lod?.controller?.lastDemandPages ?? 0) <= (lod?.pool?.capacitySlots ?? 0),
            JSON.stringify({ admissionOnly: { evictions: admEv, demand: adm?.controller?.lastDemandPages, rangeRequests: admReq, rangeBytes: adm?.rangeBytesFetched, converged: adm?.controller?.converged }, budgetLod: { evictions: lod?.pool?.evictions, demand: lod?.controller?.lastDemandPages, rangeRequests: lod?.rangeRequestsTotal, rangeBytes: lod?.rangeBytesFetched, converged: lod?.controller?.converged } }));
        addCheck('largeTight36BudgetLod.converged', lod36?.controller?.converged === true && lod36?.controller?.budgetLodEnabled === true && (lod36?.controller?.lastUnresolvedPages ?? 1) === 0 && (lod36?.pool?.residentSlots ?? 0) <= (lod36?.pool?.capacitySlots ?? 0),
            JSON.stringify({ converged: lod36?.controller?.converged, scale: lod36?.controller?.budgetLodScale, demand: lod36?.controller?.lastDemandPages, capacitySlots: lod36?.pool?.capacitySlots, resident: lod36?.pool?.residentSlots, evictions: lod36?.pool?.evictions, rangeRequests: lod36?.rangeRequestsTotal, rangeBytes: lod36?.rangeBytesFetched, firstConvergedMs: lod36?.firstConvergedMs, workerFetch: lod36?.workerFetch, mergedRangeRequests: lod36?.mergedRangeRequests }));
        const large96 = report.scenarios.largeStreaming?.stats;

        addCheck('largeWorkerFetch.active', large96?.workerFetch?.enabled === true && (large96?.workerFetch?.requests ?? 0) > 0 && (large96?.workerFetch?.status206 ?? 0) > 0 && (lod?.workerFetch?.requests ?? 0) > 0,
            JSON.stringify({ budget96: large96?.workerFetch, budget32: lod?.workerFetch, budget36: lod36?.workerFetch, merged96: { requests: large96?.mergedRangeRequests, slices: large96?.mergedSlices, spans: large96?.rangeSpansRequested }, merged32: { requests: lod?.mergedRangeRequests, slices: lod?.mergedSlices, spans: lod?.rangeSpansRequested } }));

        // 画质对照：32/36 MB 预算感知 LOD 静止帧 vs 96 MB 参考（默认视角、同相机；粗 LOD 画质回退量化）
        const shotFile = (name) => report.screenshots.find((x) => x.name === name)?.file ?? null;
        const refShotFile = shotFile('1059c-large-streaming-converged-96mb-adaptive-ring-static.png');
        const lod32ShotFile = shotFile('1059c-large-streaming-pressure-32mb-budget-lod-on-static.png');
        const lod36ShotFile = shotFile('1059c-large-streaming-tight-36mb-budget-lod-on-static.png');
        const cmp32vs96 = refShotFile && lod32ShotFile ? compareImages(readPng(join(outDir, refShotFile)), readPng(join(outDir, lod32ShotFile))) : null;
        const cmp36vs96 = refShotFile && lod36ShotFile ? compareImages(readPng(join(outDir, refShotFile)), readPng(join(outDir, lod36ShotFile))) : null;

        report.scenarios.largeQualityCompare = {
            ref96: refShotFile,
            budgetLod32: lod32ShotFile,
            budgetLod36: lod36ShotFile,
            budgetLod32Vs96: cmp32vs96,
            budgetLod36Vs96: cmp36vs96,
            camera: {
                ref96: report.scenarios.largeStreaming?.camera ?? null,
                budgetLod32: report.scenarios.largeStreamingPressureBudgetLod?.camera ?? null,
                budgetLod36: report.scenarios.largeStreamingTight36BudgetLod?.camera ?? null,
                sameViewProjection: !!report.scenarios.largeStreaming?.camera?.viewProjectionSha256
                    && report.scenarios.largeStreaming.camera.viewProjectionSha256 === report.scenarios.largeStreamingPressureBudgetLod?.camera?.viewProjectionSha256
                    && report.scenarios.largeStreaming.camera.viewProjectionSha256 === report.scenarios.largeStreamingTight36BudgetLod?.camera?.viewProjectionSha256,
            },
            note: '默认视角静态帧（隐藏 HUD/诊断/状态浮层，同相机 viewProjection 哈希一致）；32/36 MB 预算感知 LOD 阈值倍率约 3.1–3.5×，几何更粗但保留完整可见集/无错误',
        };
        const sameCamera = report.scenarios.largeQualityCompare.camera.sameViewProjection;

        addCheck('largePressureBudgetLod.qualityAcceptable', !!cmp32vs96 && cmp32vs96.strongDiffRatio < 0.25 && sameCamera && lod32ShotFile && report.screenshots.find((x) => x.name === lod32ShotFile).nonBackgroundRatio > 0.1,
            JSON.stringify({ compare32Vs96: cmp32vs96, compare36Vs96: cmp36vs96, sameCamera, cameraHashes: { ref96: report.scenarios.largeStreaming?.camera?.viewProjectionSha256 ?? null, budgetLod32: report.scenarios.largeStreamingPressureBudgetLod?.camera?.viewProjectionSha256 ?? null, budgetLod36: report.scenarios.largeStreamingTight36BudgetLod?.camera?.viewProjectionSha256 ?? null }, nonBg32: lod32ShotFile ? report.screenshots.find((x) => x.name === lod32ShotFile).nonBackgroundRatio : null, nonBg96: refShotFile ? report.screenshots.find((x) => x.name === refShotFile).nonBackgroundRatio : null }));
    }
    else
    {
        log('[large-streaming] 未提供 --large-asset，跳过 10M+ 实测（报告如实标注）');
        report.scenarios.largeStreaming = { skipped: true, reason: '未提供 --large-asset' };
        report.scenarios.largeStreamingPressureBaseline = { skipped: true, reason: '未提供 --large-asset' };
        report.scenarios.largeStreamingPressureAdmission = { skipped: true, reason: '未提供 --large-asset' };
    }

    report.meta.timing = { finishedAt: new Date().toISOString(), durationMs: Date.now() - Date.parse(report.meta.startedAt) };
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
    }
    if (failed.length > 0) process.exitCode = 1;
}

try
{
    await main();
}
catch (err)
{
    console.error(err);
    report.summary = { result: 'ERROR', error: String(err instanceof Error ? err.stack || err.message : err) };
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
        log(`[large-asset] 已清理临时复制`);
    }
    for (const target of tempWorldCopies)
    {
        if (existsSync(target))
        {
            rmSync(target, { force: true });
            log(`[eval-world] 已清理临时复制：${target.split(/[\\/]/).pop()}`);
        }
    }
}
