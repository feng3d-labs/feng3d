#!/usr/bin/env node
/**
 * 虚拟几何编辑器集成 Phase A（M2 #1062）无头验收脚本（Node 22 + Playwright + 本机 Chrome headless）。
 *
 * 覆盖：
 * 1. 编辑器面板接线（虚拟几何标签 → VirtualMeshView 挂载 → WebGPU 预览就绪）；
 * 2. 资产加载与面板数据（簇 / LOD / 页 / GPU 选中与绘制 / 显存 / 流式状态）；
 * 3. 参数与调试开关实时生效（阈值 / 缩放 / 调试视图 / 遮挡 / VisBuffer）与画布像素变化；
 * 4. 挂载 VirtualMeshRenderer 组件到场景（选中对象或新建 VirtualMesh 对象）；
 * 5. 场景保存 / 加载往返（`scene.save` → `editor.reloadScene` → 组件与参数恢复）；
 * 6. 回退：关闭虚拟几何 → 现有网格渲染路径（MeshRenderer + ForwardRenderer）；
 *    模拟无 WebGPU（`?vm-nowebgpu=1`）→ 明确提示不崩溃；
 * 7. 流式状态（可选 `--dev-url` 指向 vite dev server，走 `/virtual-mesh/*` HTTP Range 206）；
 * 8. 证据：截图（面板 / 调试视图 / 场景 / 回退 / 无 WebGPU / 流式）+ report.json + run.log。
 *
 * 用法：
 *   node scripts/virtual-mesh-editor-verify.mjs [--url <editor base>] [--dev-url <vite dev base>]
 *        [--out <evidence dir>] [--screenshots <dir>] [--project-dir <dir>] [--chrome <path>]
 *        [--port <port>] [--keep-host]
 *
 * 未给 `--url` 时自动启动编辑器 Node 宿主（`packages/editor/bin/serve.mjs --new` 建临时项目），
 * 需要已构建 `packages/editor/public`（`npm run build --workspace feng3d-editor`）。
 * 截图/证据只写入 `--out`/`--screenshots`（默认在 `tmp/` 下，不入库）。
 */
/* global window, document */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const { PNG } = require('pngjs');

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const PREFIX = '/__editor-bridge';

function readOption(name, fallback = '')
{
    const index = process.argv.indexOf(name);

    return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const args = {
    url: readOption('--url'),
    devUrl: readOption('--dev-url'),
    out: readOption('--out', 'tmp/vm-editor-evidence'),
    screenshots: readOption('--screenshots', ''),
    projectDir: readOption('--project-dir', ''),
    chrome: readOption('--chrome', ''),
    port: Number(readOption('--port', '3191')),
    keepHost: process.argv.includes('--keep-host'),
};

if (!args.screenshots) args.screenshots = args.out;

const outDir = resolve(ROOT, args.out);
const shotDir = resolve(ROOT, args.screenshots);

mkdirSync(outDir, { recursive: true });
mkdirSync(shotDir, { recursive: true });

const runLog = [];

function log(...parts)
{
    const line = parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ');
    runLog.push(line);
    console.log(line);
    writeFileSync(join(outDir, 'run.log'), `${runLog.join('\n')}\n`);
}

/** 证据绑定的仓库提交信息（review：证据必须能指认所验证的 head） */
function readGitInfo()
{
    try
    {
        const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
        const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
        const status = execFileSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' })
            .split(/\r?\n/).filter(Boolean);

        return { commit, branch, worktreeDirty: status.length > 0, dirtyFiles: status.map((line) => line.slice(3)) };
    }
    catch
    {
        return { commit: null, branch: null, worktreeDirty: null, dirtyFiles: [] };
    }
}

const gitInfo = readGitInfo();

const checks = [];
let failed = 0;
let skipped = 0;

function check(title, condition, detail = '')
{
    const ok = Boolean(condition);
    checks.push({ title, ok, detail: String(detail) });
    if (ok) log(`  PASS  ${title}${detail ? ` — ${detail}` : ''}`);
    else
    {
        failed++;
        log(`  FAIL  ${title}${detail ? ` — ${detail}` : ''}`);
    }

    return ok;
}

function skip(title, reason)
{
    skipped++;
    checks.push({ title, skipped: true, detail: reason });
    log(`  SKIP  ${title} — ${reason}`);
}

const chromeCandidates = [
    args.chrome,
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
].filter(Boolean);
const chromePath = chromeCandidates.find((p) => existsSync(p));

/** 像素统计：非背景占比（亮度/彩度阈值）、平均亮度 */
function analyzePng(buffer)
{
    const png = PNG.sync.read(buffer);
    let nonBg = 0;
    let sumLuma = 0;

    for (let i = 0; i < png.data.length; i += 4)
    {
        const r = png.data[i];
        const g = png.data[i + 1];
        const b = png.data[i + 2];
        const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        const chroma = Math.max(r, g, b) - Math.min(r, g, b);

        sumLuma += luma;
        if (luma > 28 || chroma > 22) nonBg++;
    }
    const pixels = png.width * png.height;

    return {
        width: png.width,
        height: png.height,
        bytes: buffer.length,
        nonBgPixels: nonBg,
        nonBgRatio: +(nonBg / pixels).toFixed(4),
        meanLuma: +(sumLuma / pixels).toFixed(2),
    };
}

/** 两张 PNG 的逐像素差异（>16 / 255 记为强差异） */
function diffPng(aBuffer, bBuffer)
{
    const a = PNG.sync.read(aBuffer);
    const b = PNG.sync.read(bBuffer);

    if (a.width !== b.width || a.height !== b.height)
    {
        return { widthMismatch: true, a: [a.width, a.height], b: [b.width, b.height] };
    }
    let diffPixels = 0;
    let sumAbs = 0;
    const pixels = a.width * a.height;

    for (let i = 0; i < a.data.length; i += 4)
    {
        let maxDiff = 0;

        for (let c = 0; c < 3; c++)
        {
            const d = Math.abs(a.data[i + c] - b.data[i + c]);

            sumAbs += d;
            if (d > maxDiff) maxDiff = d;
        }
        if (maxDiff > 16) diffPixels++;
    }

    return {
        pixels,
        diffPixels,
        diffRatio: +(diffPixels / pixels).toFixed(4),
        meanAbsDiff: +(sumAbs / (pixels * 3)).toFixed(4),
    };
}

function analyzeFile(filePath)
{
    return analyzePng(readFileSync(filePath));
}

/** 轮询等待 HTTP 可达 */
async function waitForHttp(url, timeoutMs = 60000)
{
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline)
    {
        try
        {
            const res = await fetch(url, { signal: AbortSignal.timeout(1500) });

            if (res.ok) return true;
        }
        catch
        {
            // 尚未就绪
        }
        await new Promise((r) => setTimeout(r, 300));
    }

    return false;
}

/** 启动编辑器 Node 宿主（静态构建 + 临时项目） */
async function startEditorHost(projectDir)
{
    const serve = resolve(ROOT, 'packages/editor/bin/serve.mjs');
    const publicIndex = resolve(ROOT, 'packages/editor/public/index.html');

    if (!existsSync(publicIndex))
    {
        log('未找到 packages/editor/public/index.html，先构建编辑器（npm run build --workspace feng3d-editor）…');
        const built = await new Promise((resolveBuild) =>
        {
            const child = spawn(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build', '--workspace', 'feng3d-editor'], {
                cwd: ROOT,
                shell: true,
                stdio: 'inherit',
            });

            child.on('exit', (code) => resolveBuild(code === 0));
        });

        if (!built) throw new Error('编辑器构建失败');
    }
    if (existsSync(projectDir)) rmSync(projectDir, { recursive: true, force: true });
    const hostLogPath = join(outDir, 'editor-host.log');
    const hostLog = [];

    const child = spawn(process.execPath, [serve, '--port', String(args.port), '--new', projectDir], {
        cwd: ROOT,
        env: { ...process.env, TEMP: resolve(ROOT, 'tmp'), TMP: resolve(ROOT, 'tmp') },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    const append = (chunk) =>
    {
        const text = String(chunk);

        hostLog.push(text);
        writeFileSync(hostLogPath, hostLog.join(''));
    };

    child.stdout.on('data', append);
    child.stderr.on('data', append);
    const base = `http://127.0.0.1:${args.port}`;

    if (!await waitForHttp(`${base}${PREFIX}/ping`, 30000))
    {
        try { child.kill(); } catch { /* ignore */ }
        throw new Error(`编辑器宿主未就绪（${base}）`);
    }

    return { child, base, stop: async () => { try { child.kill(); } catch { /* ignore */ } } };
}

/** 桥接调用（POST /call + 轮询 /result） */
async function bridgeCall(base, target, method, params = {}, timeoutMs = 30000)
{
    const res = await fetch(`${base}${PREFIX}/call`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ method, params, target }),
    });

    if (!res.ok) throw new Error(`bridge HTTP ${res.status}`);
    const { id } = await res.json();
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline)
    {
        const payload = await (await fetch(`${base}${PREFIX}/result?id=${encodeURIComponent(id)}`)).json();

        if (payload.pending)
        {
            await new Promise((r) => setTimeout(r, 150));
            continue;
        }
        if (payload.ok === false) throw new Error(`${method}: ${payload.error}`);

        return payload.result;
    }

    throw new Error(`bridge ${method} timeout`);
}

function attachDiagnostics(page)
{
    const consoleErrors = [];
    const pageErrors = [];
    const validationErrors = [];

    page.on('console', (msg) =>
    {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => pageErrors.push(String(err.message ?? err)));

    return { consoleErrors, pageErrors, validationErrors };
}

async function openEditorPage(browser, url, clientId, locale = 'zh-CN', extraQuery = '')
{
    const context = await browser.newContext({ locale, viewport: { width: 1600, height: 1000 } });
    const page = await context.newPage();
    const diag = attachDiagnostics(page);
    const query = `bridgeClient=${encodeURIComponent(clientId)}${extraQuery ? `&${extraQuery}` : ''}`;

    await page.goto(`${url}/?${query}`, { waitUntil: 'load', timeout: 90000 });
    // 等桥接注册（编辑器初始化完成）
    await page.waitForFunction(() => typeof window.__vmEditor !== 'undefined' || document.querySelector('.el-tabs__item') !== null, null, { timeout: 90000 });
    const deadline = Date.now() + 60000;
    let registered = false;

    while (Date.now() < deadline)
    {
        const ping = await fetch(`${url}${PREFIX}/ping`).then((r) => r.json()).catch(() => null);

        if (ping?.clients?.some((c) => c.clientId === clientId))
        {
            registered = true;
            break;
        }
        await new Promise((r) => setTimeout(r, 300));
    }
    if (!registered) throw new Error(`页面未在 60s 内注册到桥接（clientId=${clientId}）`);
    await page.waitForTimeout(1200);

    return { context, page, diag };
}

async function openVirtualMeshTab(page)
{
    const tab = page.getByRole('tab', { name: /虚拟几何|Virtual Mesh/ });

    await tab.first().waitFor({ state: 'visible', timeout: 60000 });
    await tab.first().click();
    await page.waitForFunction(() => typeof window.__vmEditor !== 'undefined', null, { timeout: 60000 });
}

async function getSnapshot(page)
{
    return await page.evaluate(() => window.__vmEditor.getSnapshot());
}

async function waitReady(page, timeoutMs = 60000)
{
    return await page.evaluate(async (timeout) =>
    {
        return await Promise.race([
            window.__vmEditor.ready(),
            new Promise((resolve) => setTimeout(() => resolve('timeout'), timeout)),
        ]);
    }, timeoutMs);
}

async function captureCanvas(page, fileName)
{
    const path = join(shotDir, fileName);
    const buffer = await page.locator('[data-testid="vm-canvas"]').screenshot({ path });

    return { path, buffer, stats: analyzePng(buffer) };
}

function compactSnapshot(snapshot)
{
    if (!snapshot) return null;

    return {
        mode: snapshot.mode,
        status: snapshot.status,
        error: snapshot.error,
        fallbackReason: snapshot.fallbackReason,
        assetUrl: snapshot.assetUrl,
        params: snapshot.params,
        frame: snapshot.frame,
        renderedFrames: snapshot.renderedFrames,
        submitCount: snapshot.submitCount,
        canvasSize: snapshot.canvasSize,
        orbit: snapshot.orbit,
        loadStats: snapshot.loadStats && {
            assetBytes: snapshot.loadStats.assetBytes,
            sourceTriangles: snapshot.loadStats.sourceTriangles,
            totalClusters: snapshot.loadStats.totalClusters,
            totalGroups: snapshot.loadStats.totalGroups,
            totalPages: snapshot.loadStats.totalPages,
            maxLodLevel: snapshot.loadStats.maxLodLevel,
            fetchMs: snapshot.loadStats.fetchMs,
            decodeMs: snapshot.loadStats.decodeMs,
            unpackMs: snapshot.loadStats.unpackMs,
        },
        gpuStats: snapshot.gpuStats && {
            selectedClusters: snapshot.gpuStats.selectedClusters,
            visibleTriangles: snapshot.gpuStats.visibleTriangles,
            cullRate: snapshot.gpuStats.cullRate,
            bucketCounts: snapshot.gpuStats.bucketCounts,
            lodHistogram: snapshot.gpuStats.lodHistogram,
            occlusion: snapshot.gpuStats.occlusion,
            visibility: snapshot.gpuStats.visibility,
            overdraw: snapshot.gpuStats.overdraw,
        },
        memoryStats: snapshot.memoryStats && {
            geometryBytes: snapshot.memoryStats.geometryBytes.total,
            baselineBytes: snapshot.memoryStats.baselineBytes,
            pagePoolCapacityBytes: snapshot.memoryStats.pagePoolCapacityBytes,
            pagePoolDecodedBytes: snapshot.memoryStats.pagePoolDecodedBytes,
            deviceBufferMemory: snapshot.memoryStats.deviceBufferMemory,
            textureMemory: snapshot.memoryStats.textureMemory,
            deviceTotalMemory: snapshot.memoryStats.deviceTotalMemory,
            qualityBytes: snapshot.memoryStats.qualityBytes,
        },
        streamingStats: snapshot.streamingStats && {
            active: snapshot.streamingStats.active,
            assetKind: snapshot.streamingStats.assetKind,
            budgetMB: snapshot.streamingStats.budgetMB,
            workerMode: snapshot.streamingStats.workerMode,
            workerCount: snapshot.streamingStats.workerCount,
            totalPages: snapshot.streamingStats.totalPages,
            bootstrapMs: snapshot.streamingStats.bootstrapMs,
            firstFeedbackMs: snapshot.streamingStats.firstFeedbackMs,
            firstConvergedMs: snapshot.streamingStats.firstConvergedMs,
            rangeRequestsTotal: snapshot.streamingStats.rangeRequestsTotal,
            rangeBytesFetched: snapshot.streamingStats.rangeBytesFetched,
            fallback: snapshot.streamingStats.fallback,
            pool: snapshot.streamingStats.pool && {
                capacitySlots: snapshot.streamingStats.pool.capacitySlots,
                residentSlots: snapshot.streamingStats.pool.residentSlots,
                slotBytes: snapshot.streamingStats.pool.slotBytes,
                evictions: snapshot.streamingStats.pool.evictions,
                hits: snapshot.streamingStats.pool.hits,
                misses: snapshot.streamingStats.pool.misses,
                hitRate: snapshot.streamingStats.pool.hitRate,
            },
            controller: snapshot.streamingStats.controller && {
                converged: snapshot.streamingStats.controller.converged,
                pumpCalls: snapshot.streamingStats.controller.pumpCalls,
                slicesCompleted: snapshot.streamingStats.controller.slicesCompleted,
                slicesRequested: snapshot.streamingStats.controller.slicesRequested,
            },
            integrity: snapshot.streamingStats.integrity && {
                version: snapshot.streamingStats.integrity.version,
                pages: snapshot.streamingStats.integrity.pages,
                pagesDecoded: snapshot.streamingStats.integrity.pagesDecoded,
            },
        },
        diagnostics: snapshot.diagnostics,
    };
}

async function main()
{
    let host = null;
    let base = args.url.replace(/\/+$/, '');
    let projectDir = args.projectDir ? resolve(ROOT, args.projectDir) : '';

    log(`证据绑定：commit=${gitInfo.commit ?? 'unknown'} branch=${gitInfo.branch ?? 'unknown'} worktreeDirty=${gitInfo.worktreeDirty}`);
    if (!base)
    {
        projectDir = projectDir || resolve(ROOT, 'tmp', 'vm-editor-verify-project');
        log(`启动编辑器宿主（port=${args.port}，项目=${projectDir}）…`);
        host = await startEditorHost(projectDir);
        base = host.base;
        log(`编辑器宿主就绪：${base}`);
    }
    const ping = await fetch(`${base}${PREFIX}/ping`).then((r) => r.json()).catch(() => null);
    const hasHost = ping?.host === true;

    const browser = await chromium.launch({
        headless: true,
        ...(chromePath ? { executablePath: chromePath } : { channel: 'chrome' }),
        args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan,WebGPU', '--ignore-gpu-blocklist', '--disable-gpu-sandbox', '--no-sandbox'],
    });
    log(`浏览器：${await browser.version()}（${chromePath || 'playwright channel:chrome'}，headless）`);

    const report = {
        startedAt: new Date().toISOString(),
        commit: gitInfo.commit,
        branch: gitInfo.branch,
        env: {
            node: process.version,
            browser: await browser.version(),
            chrome: chromePath || 'playwright channel:chrome',
            headless: true,
            base,
            hasHost,
            commit: gitInfo.commit,
            branch: gitInfo.branch,
            worktreeDirty: gitInfo.worktreeDirty,
            dirtyFiles: gitInfo.dirtyFiles,
            projectDir: projectDir ? projectDir.replace(ROOT, '<repo>').replace(/\\/g, '/') : null,
            viewport: [1600, 1000],
        },
        checks,
        data: {},
    };

    const clientId = 'vm-editor-verify';
    const opened = await openEditorPage(browser, base, clientId);
    const { page, diag } = opened;

    try
    {
        log('\n== 1. 面板接线与资产加载 ==');
        await openVirtualMeshTab(page);
        const ready = await waitReady(page);
        await page.waitForTimeout(800);
        let snap = await getSnapshot(page);
        report.data.initialSnapshot = compactSnapshot(snap);
        const panelState = await page.evaluate(() => window.__vmEditor.getPanelState());
        report.data.panelState = panelState;

        check('面板标签「虚拟几何」可见并已打开', await page.locator('[data-testid="vm-panel"]').count() === 1);
        check('预览控制器就绪（loadAsset 完成）', ready === true, `ready=${ready}`);
        check('虚拟几何预览模式为 virtual', snap?.mode === 'virtual', `mode=${snap?.mode} status=${snap?.status}`);
        check('资产为仓库自带 citadel_128.vgm', snap?.assetUrl === 'virtual-mesh/citadel_128.vgm', String(snap?.assetUrl));
        check('簇总数 3520（.vgm 头）', snap?.loadStats?.totalClusters === 3520, String(snap?.loadStats?.totalClusters));
        check('源三角形 196608', snap?.loadStats?.sourceTriangles === 196608, String(snap?.loadStats?.sourceTriangles));
        check('页总数 200 / 最大 LOD 9', snap?.loadStats?.totalPages === 200 && snap?.loadStats?.maxLodLevel === 9,
            `pages=${snap?.loadStats?.totalPages} maxLod=${snap?.loadStats?.maxLodLevel}`);
        check('GPU 统计已回读（选中簇 > 0 且可见三角形 > 0）',
            (snap?.gpuStats?.selectedClusters ?? 0) > 0 && (snap?.gpuStats?.visibleTriangles ?? 0) > 0,
            `selected=${snap?.gpuStats?.selectedClusters} visible=${snap?.gpuStats?.visibleTriangles}`);
        check('显存统计已回读（设备 buffer/tex 合计 > 0）',
            (snap?.memoryStats?.deviceTotalMemory ?? 0) > 0,
            `total=${snap?.memoryStats?.deviceTotalMemory}`);
        check('流式统计可读（静态路径 active=false）',
            snap?.streamingStats?.active === false && snap?.streamingStats?.assetKind === 'static-vgm',
            `active=${snap?.streamingStats?.active} kind=${snap?.streamingStats?.assetKind}`);
        check('预览渲染循环在出帧', (snap?.renderedFrames ?? 0) > 0, `renderedFrames=${snap?.renderedFrames}`);
        check('面板 DOM 显示簇/GPU/显存数值',
            (await page.locator('[data-testid="vm-total-clusters"]').textContent())?.includes('3,520')
            && (await page.locator('[data-testid="vm-selected-clusters"]').textContent())?.trim() !== ''
            && (await page.locator('[data-testid="vm-device-total"]').textContent())?.includes('MB'),
            `clusters=${await page.locator('[data-testid="vm-total-clusters"]').textContent()}`);

        await page.screenshot({ path: join(shotDir, 'vm-editor-panel.png') });
        // 滚动面板到统计区域截第二张
        await page.evaluate(() => {
            const el = document.querySelector('.virtual-mesh-view');
            if (el) el.scrollTop = el.scrollHeight;
        });
        await page.waitForTimeout(250);
        await page.screenshot({ path: join(shotDir, 'vm-editor-panel-stats.png') });
        await page.evaluate(() => {
            const el = document.querySelector('.virtual-mesh-view');
            if (el) el.scrollTop = 0;
        });

        const canvasShaded = await captureCanvas(page, 'vm-editor-canvas-shaded.png');
        report.data.shots = { canvasShaded: canvasShaded.stats };
        check('虚拟几何预览画布有非背景像素', canvasShaded.stats.nonBgRatio > 0.02,
            `nonBg=${canvasShaded.stats.nonBgRatio} meanLuma=${canvasShaded.stats.meanLuma}`);

        log('\n== 2. 参数 / 调试开关实时生效 ==');
        const frameBefore = snap?.frame ?? 0;
        await page.evaluate(async () => {
            await window.__vmEditor.setParams({
                errorThresholdPx: 2.5,
                modelScale: 0.1,
                debugMode: 'lod',
                occlusionCulling: false,
                visibilityBuffer: true,
                materialCount: 4,
            });
        });
        await page.waitForTimeout(1400);
        snap = await getSnapshot(page);
        report.data.afterParams = compactSnapshot(snap);
        check('阈值/缩放/调试视图/开关写入快照',
            snap?.params?.errorThresholdPx === 2.5 && snap?.params?.modelScale === 0.1 && snap?.params?.debugMode === 'lod'
            && snap?.params?.occlusionCulling === false && snap?.params?.visibilityBuffer === true && snap?.params?.materialCount === 4,
            JSON.stringify(snap?.params));
        check('参数变化驱动渲染提交（帧计数前进）', (snap?.frame ?? 0) > frameBefore, `${frameBefore} → ${snap?.frame}`);
        check('GPU 统计随参数更新（可见三角形数变化）',
            (snap?.gpuStats?.visibleTriangles ?? 0) !== (report.data.initialSnapshot?.gpuStats?.visibleTriangles ?? 0),
            `${report.data.initialSnapshot?.gpuStats?.visibleTriangles} → ${snap?.gpuStats?.visibleTriangles}`);

        const canvasLod = await captureCanvas(page, 'vm-editor-canvas-lod.png');
        const debugDiff = diffPng(canvasShaded.buffer, canvasLod.buffer);
        report.data.shots.canvasLod = canvasLod.stats;
        report.data.shots.debugDiff = debugDiff;
        check('调试视图/缩放变化使画布像素发生变化', (debugDiff.diffPixels ?? 0) > 1000,
            `diffPixels=${debugDiff.diffPixels} (${debugDiff.diffRatio})`);

        // 视角预设
        const orbitBefore = snap.orbit;
        await page.evaluate(() => window.__vmEditor.setView('near'));
        await page.waitForTimeout(300);
        await page.evaluate(() => window.__vmEditor.setView('default'));
        await page.waitForTimeout(300);
        snap = await getSnapshot(page);
        check('视角预设可切换（near → default）', snap?.orbit?.radius !== orbitBefore?.radius || snap?.frame !== report.data.afterParams?.frame,
            `radius=${snap?.orbit?.radius}`);

        // 恢复默认参数（保留一个自定义调试参数用于保存/加载验证）
        await page.evaluate(async () => {
            await window.__vmEditor.setParams({
                errorThresholdPx: 1.5,
                modelScale: 1,
                debugMode: 'cluster',
                occlusionCulling: true,
                visibilityBuffer: false,
                materialCount: 1,
            });
        });
        await page.waitForTimeout(900);
        await page.screenshot({ path: join(shotDir, 'vm-editor-panel-debug-lod.png') }).catch(() => {});
        await captureCanvas(page, 'vm-editor-canvas-cluster.png');

        log('\n== 3. 挂载 VirtualMeshRenderer 组件到场景 ==');
        const mounted = await page.evaluate(() => window.__vmEditor.mountToScene());
        report.data.mounted = mounted;
        await page.waitForTimeout(700);
        check('面板挂载返回对象与组件类型', mounted?.objectName === 'VirtualMesh' && mounted?.componentType === 'VirtualMeshRenderer', JSON.stringify(mounted));
        let found = await bridgeCall(base, clientId, 'scene.find', { nameContains: 'VirtualMesh' });
        const vmMatches = (found.matched ?? []).filter((m) => String(m.id).endsWith('/VirtualMesh'));

        check('场景树中存在新建对象 /Untitled/VirtualMesh', vmMatches.length === 1, JSON.stringify(found.matched?.map((m) => m.id)));
        let objectDetail = await bridgeCall(base, clientId, 'scene.get', { objectId: '/Untitled/VirtualMesh' });
        let vmComponents = (objectDetail.components ?? []).filter((c) => c.__type__ === 'VirtualMeshRenderer');

        report.data.mountedObject = {
            id: objectDetail.id,
            components: objectDetail.components,
            params: vmComponents[0]?.params,
        };
        check('对象上挂载了 VirtualMeshRenderer 组件', vmComponents.length === 1, JSON.stringify((objectDetail.components ?? []).map((c) => c.__type__)));
        check('组件参数与面板一致（assetUrl / threshold / debugMode）',
            vmComponents[0]?.params?.asset?.assetUrl === 'virtual-mesh/citadel_128.vgm'
            && vmComponents[0]?.params?.errorThresholdPx === 1.5
            && vmComponents[0]?.params?.debugMode === 'cluster',
            JSON.stringify(vmComponents[0]?.params));

        // 面板选中联动：挂载后选中了新对象，编辑面板应同步到该组件
        await page.waitForTimeout(600);
        const panelAfterMount = await page.evaluate(() => window.__vmEditor.getPanelState());
        report.data.panelAfterMount = panelAfterMount;
        check('挂载后面板同步选中组件', panelAfterMount?.selectedComponent?.__type__ === 'VirtualMeshRenderer',
            String(panelAfterMount?.selectedComponent?.__type__));
        // 编辑器主场景视图截图（含组件回退网格 Cube 占位渲染 + 层级树里的 VirtualMesh）
        await page.screenshot({ path: join(shotDir, 'vm-editor-mounted-scene.png') });

        // 更新已选组件：修改参数后再挂载，组件应被原地替换（不重复）
        await page.evaluate(async () => {
            await window.__vmEditor.setParams({ debugMode: 'lod', errorThresholdPx: 2.0, streaming: false });
        });
        await page.waitForTimeout(900);
        const mountedAgain = await page.evaluate(() => window.__vmEditor.mountToScene());
        await page.waitForTimeout(400);
        objectDetail = await bridgeCall(base, clientId, 'scene.get', { objectId: '/Untitled/VirtualMesh' });
        vmComponents = (objectDetail.components ?? []).filter((c) => c.__type__ === 'VirtualMeshRenderer');
        check('再次挂载更新已选组件（不重复添加）', vmComponents.length === 1 && String(mountedAgain?.objectName) === 'VirtualMesh',
            `count=${vmComponents.length}`);
        check('更新后的组件参数同步（debugMode=lod threshold=2）',
            vmComponents[0]?.params?.debugMode === 'lod' && vmComponents[0]?.params?.errorThresholdPx === 2,
            JSON.stringify({ debugMode: vmComponents[0]?.params?.debugMode, threshold: vmComponents[0]?.params?.errorThresholdPx }));

        log('\n== 4. 场景保存 / 加载往返 ==');
        if (hasHost)
        {
            const saved = await bridgeCall(base, clientId, 'scene.save', {});
            report.data.sceneSave = saved;
            check('scene.save 写回 scenes/default.scene.json', saved?.saved === 'scenes/default.scene.json', JSON.stringify(saved));

            if (projectDir)
            {
                const sceneFile = join(projectDir, 'scenes', 'default.scene.json');
                const sceneText = existsSync(sceneFile) ? readFileSync(sceneFile, 'utf8') : '';

                check('磁盘场景文件含 VirtualMeshRenderer + VirtualMeshAsset',
                    sceneText.includes('"__type__": "VirtualMeshRenderer"') && sceneText.includes('"__type__": "VirtualMeshAsset"')
                    && sceneText.includes('"assetUrl": "virtual-mesh/citadel_128.vgm"'),
                    `bytes=${sceneText.length}`);
                const sceneJson = JSON.parse(sceneText);
                const vmNode = (sceneJson.children ?? []).find((child) => child.name === 'VirtualMesh');
                const vmComp = vmNode?.components?.find((c) => c.__type__ === 'VirtualMeshRenderer');

                report.data.savedSceneComponent = vmComp ? {
                    assetUrl: vmComp.asset?.assetUrl,
                    debugMode: vmComp.debugMode,
                    errorThresholdPx: vmComp.errorThresholdPx,
                    enabled: vmComp.enabled,
                    geometry: vmComp.geometry,
                    material: vmComp.material,
                } : null;
                check('保存的组件保留资产引用/相对路径/参数/回退几何与材质',
                    vmComp?.asset?.assetUrl === 'virtual-mesh/citadel_128.vgm' && vmComp?.debugMode === 'lod'
                    && vmComp?.errorThresholdPx === 2 && vmComp?.enabled === true
                    && vmComp?.geometry?.__type__ === 'CubeGeometry' && vmComp?.material?.__type__ === 'StandardMaterial',
                    JSON.stringify(report.data.savedSceneComponent));
            }

            // 在内存里删掉组件，再用 reloadScene 从磁盘恢复（证明真的来自保存文件）
            await bridgeCall(base, clientId, 'selection.set', { objectIds: ['/Untitled/VirtualMesh'] });
            const deleted = await bridgeCall(base, clientId, 'scene.remove', { objectId: '/Untitled/VirtualMesh' }).catch((e) => ({ error: e.message }));
            report.data.sceneRemove = deleted;
            const afterRemove = await bridgeCall(base, clientId, 'scene.find', { nameContains: 'VirtualMesh' });

            check('内存场景移除 VirtualMesh 对象后找不到它', (afterRemove.matched ?? []).length === 0, JSON.stringify(afterRemove.matched?.map((m) => m.id)));

            const reloaded = await bridgeCall(base, clientId, 'editor.reloadScene', {});
            report.data.sceneReload = reloaded;
            await page.waitForTimeout(800);
            const afterReload = await bridgeCall(base, clientId, 'scene.find', { nameContains: 'VirtualMesh' });
            const reloadedDetail = await bridgeCall(base, clientId, 'scene.get', { objectId: '/Untitled/VirtualMesh' });
            const reloadedComp = (reloadedDetail.components ?? []).find((c) => c.__type__ === 'VirtualMeshRenderer');

            report.data.reloadedObject = { components: reloadedDetail.components, params: reloadedComp?.params };
            check('editor.reloadScene 从磁盘恢复 VirtualMesh 对象',
                (afterReload.matched ?? []).some((m) => m.id === '/Untitled/VirtualMesh'),
                JSON.stringify(afterReload.matched?.map((m) => m.id)));
            check('重载后的组件参数与保存前一致（assetUrl/debugMode/threshold/enabled）',
                reloadedComp?.params?.asset?.assetUrl === 'virtual-mesh/citadel_128.vgm'
                && reloadedComp?.params?.debugMode === 'lod'
                && reloadedComp?.params?.errorThresholdPx === 2
                && reloadedComp?.params?.enabled === true,
                JSON.stringify({ asset: reloadedComp?.params?.asset?.assetUrl, debugMode: reloadedComp?.params?.debugMode, threshold: reloadedComp?.params?.errorThresholdPx }));

            // 选中重载后的对象 → 面板自动同步组件参数
            await bridgeCall(base, clientId, 'selection.set', { objectIds: ['/Untitled/VirtualMesh'] });
            await page.waitForTimeout(1200);
            const panelReloaded = await page.evaluate(() => window.__vmEditor.getPanelState());
            const snapReloaded = await getSnapshot(page);
            report.data.panelReloaded = {
                selectedType: panelReloaded?.selectedComponent?.__type__,
                assetUrl: panelReloaded?.assetUrl,
                params: panelReloaded?.params,
                mode: snapReloaded?.mode,
            };
            check('重载后选中对象，面板同步组件参数并预览',
                panelReloaded?.selectedComponent?.__type__ === 'VirtualMeshRenderer'
                && panelReloaded?.params?.debugMode === 'lod'
                && panelReloaded?.params?.errorThresholdPx === 2
                && snapReloaded?.mode === 'virtual',
                JSON.stringify(report.data.panelReloaded));
            await page.screenshot({ path: join(shotDir, 'vm-editor-reloaded-selection.png') });
        }
        else
        {
            skip('场景保存 / 加载往返', '无宿主（--url 未提供宿主或未启动宿主），HostFS 不可写');
        }

        log('\n== 5. 回退：关闭虚拟几何 → 现有网格渲染 ==');
        await page.evaluate(async () => { await window.__vmEditor.setEnabled(false); });
        await page.waitForTimeout(1200);
        snap = await getSnapshot(page);
        report.data.fallback = compactSnapshot(snap);
        check('关闭虚拟几何后模式回退为 fallback', snap?.mode === 'fallback', `mode=${snap?.mode} reason=${snap?.fallbackReason}`);
        check('回退原因记录 enabled=false', String(snap?.fallbackReason ?? '').includes('关闭'), String(snap?.fallbackReason));
        check('回退后 loadStats/GPU 统计清空（不再持有 VM 运行时）', snap?.loadStats === null && snap?.gpuStats === null);
        const canvasFallback = await captureCanvas(page, 'vm-editor-canvas-fallback.png');

        report.data.shots.canvasFallback = canvasFallback.stats;
        check('回退视图用现有网格渲染出图（非背景像素 > 1%）', canvasFallback.stats.nonBgRatio > 0.01,
            `nonBg=${canvasFallback.stats.nonBgRatio} meanLuma=${canvasFallback.stats.meanLuma}`);
        check('回退后渲染循环继续出帧', (snap?.renderedFrames ?? 0) > 0, `renderedFrames=${snap?.renderedFrames}`);
        await page.screenshot({ path: join(shotDir, 'vm-editor-fallback.png') });

        // 恢复虚拟几何
        await page.evaluate(async () => { await window.__vmEditor.setEnabled(true); });
        await waitReady(page);
        await page.waitForTimeout(800);
        snap = await getSnapshot(page);
        check('重新开启虚拟几何恢复 virtual 模式', snap?.mode === 'virtual' && (snap?.loadStats?.totalClusters ?? 0) === 3520,
            `mode=${snap?.mode}`);

        log('\n== 6. 无 WebGPU 回退（?vm-nowebgpu=1） ==');
        const noGpu = await openEditorPage(browser, base, 'vm-editor-nogpu', 'zh-CN', 'vm-nowebgpu=1');
        try
        {
            await openVirtualMeshTab(noGpu.page);
            await waitReady(noGpu.page, 30000);
            await noGpu.page.waitForTimeout(600);
            const noGpuSnap = await getSnapshot(noGpu.page);

            report.data.noWebGpu = compactSnapshot(noGpuSnap);
            check('模拟无 WebGPU：模式为 nowebgpu', noGpuSnap?.mode === 'nowebgpu', `mode=${noGpuSnap?.mode} status=${noGpuSnap?.status}`);
            check('模拟无 WebGPU：给出明确状态提示', String(noGpuSnap?.status ?? '').includes('无 WebGPU'), String(noGpuSnap?.status));
            check('模拟无 WebGPU：不抛出页面/控制台错误',
                noGpu.diag.pageErrors.length === 0 && noGpu.diag.consoleErrors.length === 0,
                `pageErrors=${noGpu.diag.pageErrors.length} consoleErrors=${noGpu.diag.consoleErrors.length}`);
            await noGpu.page.screenshot({ path: join(shotDir, 'vm-editor-nowebgpu.png') });
        }
        finally
        {
            await noGpu.context.close();
        }

        log('\n== 7. 流式状态（vite dev server，HTTP Range 206 + Worker + 页池） ==');
        if (args.devUrl)
        {
            const devBase = args.devUrl.replace(/\/+$/, '');
            const devOpened = await openEditorPage(browser, devBase, 'vm-editor-dev');

            try
            {
                await openVirtualMeshTab(devOpened.page);
                await waitReady(devOpened.page, 30000);
                await devOpened.page.evaluate(async () => {
                    await window.__vmEditor.loadAsset('virtual-mesh/citadel_128.vgc', {
                        streaming: true,
                        memoryBudgetMB: 8,
                        workerCount: 2,
                        feedbackMode: 'gpu',
                        debugMode: 'shaded',
                        visibilityBuffer: false,
                        occlusionCulling: true,
                        enabled: true,
                        errorThresholdPx: 1.0,
                        modelScale: 1,
                        frustumCulling: true,
                        backfaceCulling: true,
                        materialCount: 1,
                    });
                });
                await waitReady(devOpened.page, 60000);
                const converged = await devOpened.page.evaluate(async () => await window.__vmEditor.waitForConverged());
                await devOpened.page.waitForTimeout(1500);
                const devSnap = await getSnapshot(devOpened.page);

                report.data.streaming = {
                    converged,
                    snapshot: compactSnapshot(devSnap),
                    diagnostics: devOpened.diag,
                };
                check('流式模式加载 VGC1 成功（virtual + vgc-streaming）',
                    devSnap?.mode === 'virtual' && devSnap?.streamingStats?.active === true && devSnap?.streamingStats?.assetKind === 'vgc-streaming',
                    `mode=${devSnap?.mode} active=${devSnap?.streamingStats?.active} kind=${devSnap?.streamingStats?.assetKind}`);
                check('流式页驻留收敛', converged === true && devSnap?.streamingStats?.controller?.converged === true,
                    `converged=${converged} controller=${devSnap?.streamingStats?.controller?.converged}`);
                check('Worker 解码池生效（workerMode=worker）', devSnap?.streamingStats?.workerMode === 'worker',
                    `workerMode=${devSnap?.streamingStats?.workerMode} workers=${devSnap?.streamingStats?.workerCount}`);
                check('HTTP Range 请求已发生（206 分片）', (devSnap?.streamingStats?.rangeRequestsTotal ?? 0) > 0,
                    `requests=${devSnap?.streamingStats?.rangeRequestsTotal} bytes=${devSnap?.streamingStats?.rangeBytesFetched}`);
                check('页池预算 8 MB 有驻留/容量数据',
                    (devSnap?.streamingStats?.pool?.capacitySlots ?? 0) > 0 && (devSnap?.streamingStats?.pool?.residentSlots ?? 0) > 0,
                    `resident=${devSnap?.streamingStats?.pool?.residentSlots}/${devSnap?.streamingStats?.pool?.capacitySlots}`);
                check('流式模式 GPU 统计回读', (devSnap?.gpuStats?.selectedClusters ?? 0) > 0, `selected=${devSnap?.gpuStats?.selectedClusters}`);
                check('流式页面无 console/page 错误',
                    devOpened.diag.pageErrors.length === 0 && devOpened.diag.consoleErrors.length === 0,
                    `pageErrors=${devOpened.diag.pageErrors.length} consoleErrors=${devOpened.diag.consoleErrors.length}`);
                await devOpened.page.screenshot({ path: join(shotDir, 'vm-editor-streaming.png') });
                await captureCanvas(devOpened.page, 'vm-editor-canvas-streaming.png');
            }
            finally
            {
                await devOpened.context.close();
            }
        }
        else
        {
            skip('流式状态面板联调（vite dev server）', '未提供 --dev-url');
        }

        log('\n== 8. 诊断 ==');
        report.data.diagnostics = {
            pageErrors: diag.pageErrors,
            consoleErrors: diag.consoleErrors,
            validationErrors: snap?.diagnostics?.validationErrors ?? [],
        };
        check('主页面 0 pageerror', diag.pageErrors.length === 0, diag.pageErrors.slice(0, 3).join(' | '));
        check('主页面 0 console error', diag.consoleErrors.length === 0, diag.consoleErrors.slice(0, 3).join(' | '));
        check('主页面 0 WebGPU validation error', (snap?.diagnostics?.validationErrors?.length ?? 0) === 0,
            String(snap?.diagnostics?.validationErrors?.length ?? 0));

        const shotFiles = readdirSync(shotDir).filter((name) => name.endsWith('.png')).sort();
        const shots = {};

        for (const file of shotFiles)
        {
            const p = join(shotDir, file);

            if (existsSync(p)) shots[file] = analyzeFile(p);
        }
        report.data.shots.files = shots;
    }
    finally
    {
        await opened.context.close();
        await browser.close();
        if (host && !args.keepHost) await host.stop();
    }

    report.finishedAt = new Date().toISOString();
    report.failed = failed;
    report.skipped = skipped;
    report.result = failed === 0 ? 'PASS' : 'FAIL';
    writeFileSync(join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
    log(`\nRESULT: ${failed === 0 ? 'PASS' : 'FAIL'} (${checks.filter((c) => c.ok).length}/${checks.filter((c) => !c.skipped).length} checks, skipped=${skipped})`);
    if (failed > 0)
    {
        const failedChecks = checks.filter((c) => !c.ok);

        for (const c of failedChecks) log(`  FAILED: ${c.title} — ${c.detail}`);
    }
    process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) =>
{
    log(`ERROR: ${err?.stack ?? err}`);
    process.exit(1);
});
