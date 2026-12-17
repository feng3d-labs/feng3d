#!/usr/bin/env node
/**
 * 虚拟几何编辑器集成 Phase B（M2 #1062）无头验收脚本（Node 22 + Playwright + 本机 Chrome headless）。
 *
 * 覆盖：
 * 1. 宿主 `/virtual-mesh/*` HTTP Range 206（Range 头 / ?r= / 416 / HEAD）与清单合并；
 * 2. 编辑器主视口虚拟几何渲染：pass 收集、overlay 叠加、像素变化、变换（等价相机）、多组件实例、
 *    禁用/启用、删除、保存/加载/重载生命周期；
 * 3. 拾取：`scene.get includeScreen` 投影 → 点击主视口 → 选中 `VirtualMeshRenderer` 对象；
 * 4. 检查器专属控件：资产专属控件（缩略图/引用解析/应用）、streaming/遮挡/VisBuffer/资产切换；
 * 5. 项目资源导入 UI：本地 `.vgm` → `Assets/virtual-mesh`（资产 + 描述 + 缩略图）→ 宿主 Range 206 →
 *    清单合并 → 检查器引用解析并加载；
 * 6. 证据：截图 + report.json + run.log（仅写入 `tmp/`，不入库）。
 *
 * 用法：node scripts/virtual-mesh-editor-phaseb-verify.mjs [--out <dir>] [--port <port>] [--chrome <path>]
 */
/* global window, document */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
    out: readOption('--out', 'tmp/vm-editor-phaseb-evidence'),
    port: Number(readOption('--port', '3193')),
    chrome: readOption('--chrome', ''),
    projectDir: readOption('--project-dir', 'tmp/vm-editor-phaseb-project'),
    keepHost: process.argv.includes('--keep-host'),
};

const outDir = resolve(ROOT, args.out);
const shotDir = join(outDir, 'screens');
const projectDir = resolve(ROOT, args.projectDir);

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

function readGitInfo()
{
    try
    {
        return {
            commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(),
            branch: execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(),
            worktreeDirty: execFileSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' }).split(/\r?\n/).filter(Boolean).length > 0,
        };
    }
    catch
    {
        return { commit: null, branch: null, worktreeDirty: null };
    }
}

const gitInfo = readGitInfo();
const checks = [];
let failed = 0;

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

const chromeCandidates = [
    args.chrome,
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
].filter(Boolean);
const chromePath = chromeCandidates.find((p) => existsSync(p));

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
        void r; void g; void b;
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

async function startEditorHost(dir)
{
    const serve = resolve(ROOT, 'packages/editor/bin/serve.mjs');
    const publicIndex = resolve(ROOT, 'packages/editor/public/index.html');

    if (!existsSync(publicIndex)) throw new Error('未找到 packages/editor/public/index.html，请先 npm run build --workspace feng3d-editor');
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    const hostLogPath = join(outDir, 'editor-host.log');
    const hostLog = [];
    const child = spawn(process.execPath, [serve, '--port', String(args.port), '--new', dir], {
        cwd: ROOT,
        env: { ...process.env, TEMP: resolve(ROOT, 'tmp'), TMP: resolve(ROOT, 'tmp') },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    const append = (chunk) =>
    {
        hostLog.push(String(chunk));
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
    const failedRequests = [];

    page.on('console', (msg) =>
    {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => pageErrors.push(String(err.message ?? err)));
    page.on('requestfailed', (req) => failedRequests.push(`${req.method()} ${req.url()} ${req.failure()?.errorText ?? ''}`));

    return { consoleErrors, pageErrors, failedRequests };
}

async function openEditorPage(browser, url, clientId)
{
    const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1600, height: 1000 } });
    const page = await context.newPage();
    const diag = attachDiagnostics(page);
    const query = `bridgeClient=${encodeURIComponent(clientId)}`;

    await page.goto(`${url}/?${query}`, { waitUntil: 'load', timeout: 90000 });
    await page.waitForFunction(() => document.querySelector('.el-tabs__item') !== null, null, { timeout: 90000 });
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

async function waitReady(page, timeoutMs = 60000)
{
    return await page.evaluate(async (timeout) => await Promise.race([
        window.__vmEditor.ready(),
        new Promise((resolve_) => setTimeout(() => resolve_('timeout'), timeout)),
    ]), timeoutMs);
}

async function getViewportSnapshot(page)
{
    return await page.evaluate(() => window.__vmEditor.getViewportSnapshot());
}

async function waitViewport(page, predicate, timeout = 90000)
{
    try
    {
        await page.waitForFunction(predicate, null, { timeout });

        return true;
    }
    catch
    {
        return false;
    }
}

async function captureMainView(page, base, clientId, fileName)
{
    const shot = await bridgeCall(base, clientId, 'view.screenshot', { width: 0 });
    const buffer = Buffer.from(shot.base64, 'base64');
    const path = join(shotDir, fileName);

    writeFileSync(path, buffer);

    return { path, stats: analyzePng(buffer), buffer, width: shot.width, height: shot.height };
}

const host = await startEditorHost(projectDir);
const browser = await chromium.launch({
    headless: true,
    ...(chromePath ? { executablePath: chromePath } : { channel: 'chrome' }),
    args: ['--enable-unsafe-webgpu', '--use-angle=d3d11', '--enable-features=Vulkan', '--disable-gpu-sandbox', '--no-sandbox'],
});
const report = {
    title: 'feng3d 虚拟几何编辑器集成 Phase B 无头验收（#1062）',
    generatedAt: new Date().toISOString(),
    git: gitInfo,
    env: { ...gitInfo, node: process.version, chrome: chromePath || 'playwright channel:chrome', headless: true },
    checks,
    data: {},
};
const base = host.base;
let activeContext = null;

try
{
    log('== 1. 宿主 HTTP Range 206 与 `/virtual-mesh/*` ==');
    {
        const range = await fetch(new URL('virtual-mesh/citadel_128.vgc', base), { headers: { Range: 'bytes=0-15' } });

        check('宿主返回 206 Partial Content', range.status === 206, `status=${range.status}`);
        check('Accept-Ranges: bytes', range.headers.get('accept-ranges') === 'bytes', String(range.headers.get('accept-ranges')));
        check('Content-Range 指向 total 长度', /^bytes 0-15\/\d+$/.test(range.headers.get('content-range') ?? ''), String(range.headers.get('content-range')));
        const partial = new Uint8Array(await range.arrayBuffer());

        check('Range 响应体为 16 字节', partial.byteLength === 16, `bytes=${partial.byteLength}`);

        const suffix = await fetch(new URL('virtual-mesh/citadel_128.vgc?r=100-199', base));
        const suffixBytes = new Uint8Array(await suffix.arrayBuffer());

        check('?r=start-end 返回 206 + 100 字节', suffix.status === 206 && suffixBytes.byteLength === 100, `status=${suffix.status} bytes=${suffixBytes.byteLength}`);

        const invalid = await fetch(new URL('virtual-mesh/citadel_128.vgc', base), { headers: { Range: 'bytes=999999999-' } });

        check('越界 Range 返回 416 + bytes */total', invalid.status === 416 && /^bytes \*\/\d+$/.test(invalid.headers.get('content-range') ?? ''), `status=${invalid.status} ${invalid.headers.get('content-range')}`);

        const head = await fetch(new URL('virtual-mesh/citadel_128.vgc', base), { method: 'HEAD', headers: { Range: 'bytes=0-3' } });

        check('HEAD + Range 返回 206 且 Content-Length=4', head.status === 206 && head.headers.get('content-length') === '4', `status=${head.status} len=${head.headers.get('content-length')}`);

        const manifest = await (await fetch(new URL('virtual-mesh/manifest.json', base))).json();

        check('manifest.json 列出内置 citadel_128.vgm', Array.isArray(manifest.assets) && manifest.assets.includes('citadel_128.vgm'), JSON.stringify(manifest.assets));
        const missing = await fetch(new URL('virtual-mesh/not-exist.vgm', base));

        check('缺失虚拟几何资产返回 404（不回落 index.html）', missing.status === 404, `status=${missing.status}`);
        report.data.hostRange = { partialBytes: partial.byteLength, contentRange: range.headers.get('content-range'), manifest: manifest.assets };
    }

    log('\n== 2. 打开编辑器并打开虚拟几何面板 ==');
    const clientId = 'vm-editor-phaseb';
    const opened = await openEditorPage(browser, base, clientId);
    const { page, diag, context } = opened;

    activeContext = context;

    await openVirtualMeshTab(page);
    const ready = await waitReady(page, 60000);
    const panelState0 = await page.evaluate(() => window.__vmEditor.getPanelState());

    check('虚拟几何面板加载默认资产完成', ready === true && panelState0?.assetUrl === 'virtual-mesh/citadel_128.vgm', `ready=${ready} asset=${panelState0?.assetUrl}`);
    check('面板识别宿主项目（可导入到项目）', panelState0?.hostAvailable === true, `host=${panelState0?.hostAvailable}`);
    await page.screenshot({ path: join(shotDir, 'phaseb-editor-panel.png') });

    const before = await captureMainView(page, base, clientId, 'phaseb-main-before.png');
    const probeBefore = await bridgeCall(base, clientId, 'view.probe', { grid: 0, colors: 5 });

    report.data.mainBefore = { shot: before.stats, probe: { uniqueColors: probeBefore.uniqueColors, meanLuminance: probeBefore.meanLuminance, width: probeBefore.width, height: probeBefore.height } };

    log('\n== 3. 主视口虚拟几何渲染 / 变换 / 多组件 / 禁用启用 / 删除 ==');
    await page.evaluate(async () => { await window.__vmEditor.setParams({ debugMode: 'shaded', errorThresholdPx: 1.0, streaming: false }); });
    const mounted = await page.evaluate(() => window.__vmEditor.mountToScene());

    check('面板挂载 VirtualMeshRenderer', mounted?.objectName === 'VirtualMesh' && mounted?.componentType === 'VirtualMeshRenderer', JSON.stringify(mounted));
    const active1 = await waitViewport(page, () =>
    {
        const s = window.__vmEditor.getViewportSnapshot();

        return Boolean(s && s.entries?.some((e) => e.status === 'active' && e.passCount > 0 && e.renderedFrames > 0));
    }, 120000);

    check('主视口虚拟几何条目进入 active（有 pass + 渲染帧）', active1, JSON.stringify((await getViewportSnapshot(page))?.entries?.map((e) => ({ status: e.status, passCount: e.passCount, frames: e.renderedFrames, error: e.error }))));
    const vp1 = await getViewportSnapshot(page);

    report.data.viewportActive = {
        active: vp1?.active,
        passCount: vp1?.passCount,
        passTypes: vp1?.passTypes,
        entries: vp1?.entries?.map((e) => ({
            name: e.entityName, status: e.status, assetUrl: e.assetUrl, resolved: e.resolvedAssetUrl,
            passCount: e.passCount, frames: e.renderedFrames, error: e.error,
            loadStats: e.loadStats ? { sourceTriangles: e.loadStats.sourceTriangles, totalClusters: e.loadStats.totalClusters, totalPages: e.loadStats.totalPages, maxLodLevel: e.loadStats.maxLodLevel, aabbMin: e.loadStats.aabbMin, aabbMax: e.loadStats.aabbMax } : null,
            memoryTotal: e.memoryStats?.deviceTotalMemory ?? null,
        })),
    };
    check('主视口 passTypes 含 ComputePass 与 RenderPass', Array.isArray(vp1?.passTypes) && vp1.passTypes.includes('ComputePass') && vp1.passTypes.includes('RenderPass'), JSON.stringify(vp1?.passTypes));
    check('主视口条目 loaded citadel_128（196,608 tri / 3,520 簇 / LOD 9）',
        vp1?.entries?.[0]?.loadStats?.sourceTriangles === 196608
        && vp1?.entries?.[0]?.loadStats?.totalClusters === 3520
        && vp1?.entries?.[0]?.loadStats?.maxLodLevel === 9,
        JSON.stringify(vp1?.entries?.[0]?.loadStats));
    check('主视口条目读取显存统计 > 0', (vp1?.entries?.[0]?.memoryStats?.deviceTotalMemory ?? 0) > 0, String(vp1?.entries?.[0]?.memoryStats?.deviceTotalMemory));
    check('主视口条目无错误', vp1?.entries?.[0]?.error === null, String(vp1?.entries?.[0]?.error));

    await page.waitForTimeout(800);
    const probeActive = await bridgeCall(base, clientId, 'view.probe', { grid: 0, colors: 5 });
    const active = await captureMainView(page, base, clientId, 'phaseb-main-active.png');
    const diffActive = diffPng(before.buffer, active.buffer);

    report.data.mainActive = { shot: active.stats, probe: { uniqueColors: probeActive.uniqueColors, meanLuminance: probeActive.meanLuminance }, diffVsBefore: diffActive };
    check('主视口画面在虚拟几何接管后发生变化（像素差异 > 1%）', diffActive.diffRatio > 0.01, JSON.stringify(diffActive));
    await page.screenshot({ path: join(shotDir, 'phaseb-editor-main-viewport.png') });

    // 变换：等价相机随组件变换更新主视口画面 / 包围盒
    const objectId = '/Untitled/VirtualMesh';
    const boundsBefore = await bridgeCall(base, clientId, 'scene.bounds', { objectId });
    const setResult = await bridgeCall(base, clientId, 'scene.setFields', { objectId, fields: { 'position.x': 2, 'position.y': 0.5 } });

    check('scene.setFields 移动 VirtualMesh 对象', setResult?.ok !== false, JSON.stringify(setResult).slice(0, 200));
    await page.waitForTimeout(1200);
    const probeTransformed = await bridgeCall(base, clientId, 'view.probe', { grid: 0, colors: 5 });
    const transformed = await captureMainView(page, base, clientId, 'phaseb-main-transformed.png');
    const diffTransform = diffPng(active.buffer, transformed.buffer);
    const boundsAfter = await bridgeCall(base, clientId, 'scene.bounds', { objectId });
    const vpAfterTransform = await getViewportSnapshot(page);

    const boundsBeforeBox = boundsBefore?.bounds ?? boundsBefore;
    const boundsAfterBox = boundsAfter?.bounds ?? boundsAfter;

    report.data.transform = {
        boundsBefore, boundsAfter, diff: diffTransform,
        probe: { uniqueColors: probeTransformed.uniqueColors, meanLuminance: probeTransformed.meanLuminance },
        viewportEntry: vpAfterTransform?.entries?.[0] ? { status: vpAfterTransform.entries[0].status, frames: vpAfterTransform.entries[0].renderedFrames } : null,
    };
    check('组件变换后主视口画面变化（等价相机同步）', diffTransform.diffRatio > 0.01, JSON.stringify(diffTransform));
    check('场景包围盒随对象移动（真实资产 AABB 注入）',
        Number.isFinite(boundsBeforeBox?.min?.x)
        && Math.abs((boundsAfterBox?.min?.x ?? 0) - (boundsBeforeBox?.min?.x ?? 0) - 2) < 0.05
        && Math.abs((boundsAfterBox?.min?.y ?? 0) - (boundsBeforeBox?.min?.y ?? 0) - 0.5) < 0.05,
        JSON.stringify({ before: boundsBeforeBox, after: boundsAfterBox }));
    check('变换后主视口条目仍 active', vpAfterTransform?.entries?.[0]?.status === 'active', String(vpAfterTransform?.entries?.[0]?.status));

    // 多组件实例：duplicate 第二个对象 → 两个条目 active
    const dup = await bridgeCall(base, clientId, 'scene.duplicate', { objectId, count: 1 });
    const foundAfterDup = await bridgeCall(base, clientId, 'scene.find', { type: 'VirtualMeshRenderer' });
    const vmIds = (foundAfterDup.matched ?? []).map((m) => m.id);
    const dupId = vmIds.find((id) => id !== objectId) ?? null;

    check('scene.duplicate 生成第二个 VirtualMeshRenderer 对象', vmIds.length === 2 && Boolean(dupId), JSON.stringify(vmIds));
    const active2 = await waitViewport(page, () =>
    {
        const s = window.__vmEditor.getViewportSnapshot();

        // 共享资产缓存命中时第二组件加载极快：需等到两个条目都至少提交过一帧（pass 收集完成）再断言 pass 数
        return Boolean(s && s.entries?.length === 2 && s.entries.every((e) => e.status === 'active' && e.renderedFrames > 0));
    }, 120000);

    check('主视口同时渲染两个虚拟几何组件（多组件实例）', active2, JSON.stringify((await getViewportSnapshot(page))?.entries?.map((e) => ({ name: e.entityName, status: e.status }))));
    const vp2 = await getViewportSnapshot(page);

    report.data.multiComponent = {
        duplicate: dup,
        entryNames: vp2?.entries?.map((e) => e.entityName),
        passCount: vp2?.passCount,
        singlePassCount: vp1?.passCount,
        bothActive: vp2?.entries?.every((e) => e.status === 'active'),
    };
    check('多组件时追加 pass 数大于单组件', (vp2?.passCount ?? 0) > (vp1?.passCount ?? 0), `${vp1?.passCount} → ${vp2?.passCount}`);
    // 把第二个对象移到镜头内左侧，验证两个实例同时出现在主视口画面
    await bridgeCall(base, clientId, 'scene.setFields', { objectId: dupId, fields: { 'position.x': -4, 'position.y': 0.5, 'position.z': 0 } });
    await page.waitForTimeout(1000);
    const multiShot = await captureMainView(page, base, clientId, 'phaseb-main-multi.png');
    const diffMulti = diffPng(transformed.buffer, multiShot.buffer);

    report.data.multiComponent.shot = multiShot.stats;
    report.data.multiComponent.diffVsSingle = diffMulti;
    check('多组件时主视口画面与单组件不同（第二个实例可见）', diffMulti.diffRatio > 0.005, JSON.stringify(diffMulti));
    await page.screenshot({ path: join(shotDir, 'phaseb-editor-multi.png') });

    // 禁用/启用第二个组件
    await bridgeCall(base, clientId, 'scene.set', { objectId: dupId, path: 'components[0].enabled', value: false });
    const disabledOk = await waitViewport(page, () =>
    {
        const s = window.__vmEditor.getViewportSnapshot();

        return Boolean(s && s.entries?.length === 2 && s.entries.filter((e) => e.status === 'active').length === 1);
    }, 15000);

    check('禁用第二个组件 → 主视口只保留一个 active 条目', disabledOk, JSON.stringify((await getViewportSnapshot(page))?.entries?.map((e) => ({ name: e.entityName, status: e.status }))));
    await bridgeCall(base, clientId, 'scene.set', { objectId: dupId, path: 'components[0].enabled', value: true });
    const reEnabled = await waitViewport(page, () =>
    {
        const s = window.__vmEditor.getViewportSnapshot();

        return Boolean(s && s.entries?.length === 2 && s.entries.every((e) => e.status === 'active'));
    }, 60000);

    check('重新启用第二个组件 → 两个条目恢复 active', reEnabled, JSON.stringify((await getViewportSnapshot(page))?.entries?.map((e) => ({ name: e.entityName, status: e.status }))));

    // 删除第二个对象 → 条目释放
    await bridgeCall(base, clientId, 'scene.remove', { objectId: dupId });
    const removedOk = await waitViewport(page, () =>
    {
        const s = window.__vmEditor.getViewportSnapshot();

        return Boolean(s && s.entries?.length === 1);
    }, 15000);

    check('删除第二个对象 → 主视口释放对应运行时（条目数回到 1）', removedOk, JSON.stringify((await getViewportSnapshot(page))?.entries?.map((e) => e.entityName)));

    log('\n== 4. 保存 / 加载 / 重载生命周期 ==');
    await bridgeCall(base, clientId, 'scene.set', { objectId, path: 'components[0].debugMode', value: 'lod' });
    await bridgeCall(base, clientId, 'scene.set', { objectId, path: 'components[0].errorThresholdPx', value: 2.5 });
    await page.waitForTimeout(800);
    const vpBeforeSave = await getViewportSnapshot(page);

    check('修改组件参数实时反映到主视口条目（debugMode=lod）', vpBeforeSave?.entries?.[0]?.debugMode === 'lod', JSON.stringify({ debugMode: vpBeforeSave?.entries?.[0]?.debugMode }));
    const saved = await bridgeCall(base, clientId, 'scene.save', {});

    check('scene.save 写入 scenes/default.scene.json', saved?.saved === 'scenes/default.scene.json', JSON.stringify(saved));
    const sceneFile = join(projectDir, 'scenes', 'default.scene.json');
    const sceneText = existsSync(sceneFile) ? readFileSync(sceneFile, 'utf8') : '';

    check('磁盘场景含 VirtualMeshRenderer / VirtualMeshAsset / 参数', sceneText.includes('VirtualMeshRenderer') && sceneText.includes('VirtualMeshAsset') && sceneText.includes('"debugMode": "lod"') && sceneText.includes('"errorThresholdPx": 2.5'), `bytes=${sceneText.length}`);

    const reloaded = await bridgeCall(base, clientId, 'editor.reloadScene', {});

    check('editor.reloadScene 成功', reloaded?.reloaded !== false, JSON.stringify(reloaded).slice(0, 200));
    await page.waitForTimeout(700);
    const reloadActive = await waitViewport(page, () =>
    {
        const s = window.__vmEditor.getViewportSnapshot();

        return Boolean(s && s.entries?.length === 1 && s.entries[0].status === 'active' && s.entries[0].renderedFrames > 0 && s.entries[0].debugMode === 'lod');
    }, 120000);
    const vpAfterReload = await getViewportSnapshot(page);

    check('重载后主视口重新加载虚拟几何且无重复实例', reloadActive && vpAfterReload?.entries?.[0]?.status === 'active', JSON.stringify(vpAfterReload?.entries?.map((e) => ({ name: e.entityName, status: e.status, debugMode: e.debugMode }))));
    await bridgeCall(base, clientId, 'editor.reloadScene', {});
    await page.waitForTimeout(700);
    const reloadTwiceActive = await waitViewport(page, () =>
    {
        const s = window.__vmEditor.getViewportSnapshot();

        return Boolean(s && s.entries?.length === 1 && s.entries[0].status === 'active' && s.entries[0].renderedFrames > 0);
    }, 120000);
    const vpReloadTwice = await getViewportSnapshot(page);

    check('连续重载两次后仍只有 1 个主视口条目（生命周期稳定）', reloadTwiceActive && vpReloadTwice?.entries?.length === 1, JSON.stringify(vpReloadTwice?.entries?.map((e) => ({ name: e.entityName, status: e.status }))));

    // 禁用状态保存/加载往返
    await bridgeCall(base, clientId, 'scene.set', { objectId, path: 'components[0].enabled', value: false });
    await waitViewport(page, () =>
    {
        const s = window.__vmEditor.getViewportSnapshot();

        return Boolean(s && s.entries?.length === 1 && s.entries[0].status === 'fallback');
    }, 15000);
    await bridgeCall(base, clientId, 'scene.save', {});
    await bridgeCall(base, clientId, 'editor.reloadScene', {});
    await page.waitForTimeout(1500);
    const vpDisabledReload = await getViewportSnapshot(page);
    const detailDisabled = await bridgeCall(base, clientId, 'scene.get', { objectId });
    const compDisabled = (detailDisabled.components ?? []).find((c) => c.__type__ === 'VirtualMeshRenderer');

    check('保存/加载后禁用状态保持（组件 enabled=false、主视口回退状态）', compDisabled?.params?.enabled === false && vpDisabledReload?.entries?.[0]?.status === 'fallback', JSON.stringify({ enabled: compDisabled?.params?.enabled, status: vpDisabledReload?.entries?.[0]?.status }));
    await bridgeCall(base, clientId, 'scene.set', { objectId, path: 'components[0].enabled', value: true });
    const reenabledAfterReload = await waitViewport(page, () =>
    {
        const s = window.__vmEditor.getViewportSnapshot();

        return Boolean(s && s.entries?.length === 1 && s.entries[0].status === 'active');
    }, 60000);

    check('重新启用后主视口恢复 active', reenabledAfterReload, JSON.stringify((await getViewportSnapshot(page))?.entries?.map((e) => ({ status: e.status }))));
    await page.screenshot({ path: join(shotDir, 'phaseb-editor-reloaded.png') });

    log('\n== 5. 拾取（真实资产包围盒） ==');
    await bridgeCall(base, clientId, 'camera.setView', { preset: 'iso', objectId });
    await page.waitForTimeout(1000);
    await bridgeCall(base, clientId, 'selection.set', { objectIds: [] });
    const detailForPick = await bridgeCall(base, clientId, 'scene.get', { objectId, includeScreen: true });
    const screenPoint = detailForPick?.view?.screen ?? detailForPick?.screen ?? null;

    report.data.pick = { screenPoint, detailView: detailForPick?.view ?? null };
    if (screenPoint)
    {
        const box = await page.locator('#scene-canvas').boundingBox();

        if (box)
        {
            await page.mouse.click(box.x + screenPoint.x, box.y + screenPoint.y);
            await page.waitForTimeout(700);
            const selection = await bridgeCall(base, clientId, 'selection.get', {});
            const selectedIds = (selection.objects ?? []).map((o) => o.id);

            report.data.pick.selection = { count: selection.count, objects: selection.objects?.map((o) => ({ id: o.id, name: o.name, types: o.types })) };
            check('点击主视口命中 VirtualMesh 对象（包围盒拾取）', selectedIds.includes(objectId), JSON.stringify(selectedIds));
        }
    }
    else
    {
        check('点击主视口命中 VirtualMesh 对象（包围盒拾取）', false, '未取得屏幕投影');
    }
    await page.screenshot({ path: join(shotDir, 'phaseb-editor-picked.png') });

    log('\n== 6. 检查器专属控件（资产/流式/调试开关） ==');
    // 确保选中 VirtualMesh 对象（拾取若未选中也可继续验证检查器）
    await bridgeCall(base, clientId, 'selection.set', { objectIds: [objectId] });
    const inspectorTab = page.getByRole('tab', { name: /检查器|Inspector/ });

    await inspectorTab.first().click({ force: true });
    await page.waitForFunction(() => document.querySelector('[data-testid="oav-vm-asset"]') !== null, null, { timeout: 30000 });
    const expandTitles = await page.locator('.obv-title').allTextContents();
    await page.waitForTimeout(600);
    const inspectorText = await page.locator('.component-view').first().innerText();
    const thumb = page.locator('[data-testid="oav-vm-thumb"]').first();
    const assetInput = page.locator('[data-testid="oav-vm-asset-input"]').first();
    const inspectorAssetValue = await assetInput.inputValue().catch(() => '');
    const streamingRow = page.locator('.oav-row').filter({ hasText: '流式加载' }).filter({ has: page.locator('.el-switch') }).first();
    const occlusionRow = page.locator('.oav-row').filter({ hasText: '遮挡剔除' }).filter({ has: page.locator('.el-switch') }).first();
    const visibilityRow = page.locator('.oav-row').filter({ hasText: 'Visibility Buffer' }).filter({ has: page.locator('.el-switch') }).first();
    const inspectorChecks = {
        hasAssetControl: inspectorText.includes('虚拟几何资产'),
        hasRenderBlock: inspectorText.includes('虚拟几何渲染'),
        hasDebugBlock: inspectorText.includes('剔除与调试'),
        hasStreamingBlock: inspectorText.includes('流式加载'),
        hasThumb: await thumb.count() > 0,
        hasStreamingField: await page.locator('.oav-row').filter({ hasText: '流式加载' }).filter({ has: page.locator('.el-switch') }).count() > 0,
        hasOcclusionField: await page.locator('.oav-row').filter({ hasText: '遮挡剔除' }).filter({ has: page.locator('.el-switch') }).count() > 0,
        hasVisibilityField: await page.locator('.oav-row').filter({ hasText: 'Visibility Buffer' }).filter({ has: page.locator('.el-switch') }).count() > 0,
        assetInputValue: inspectorAssetValue,
    };

    report.data.inspector = inspectorChecks;
    check('检查器显示 VirtualMeshRenderer 专属分组（资产/渲染/剔除/流式）', inspectorChecks.hasAssetControl && inspectorChecks.hasRenderBlock && inspectorChecks.hasDebugBlock && inspectorChecks.hasStreamingBlock, JSON.stringify(expandTitles));
    check('检查器专属控件含缩略图/streaming/occlusionCulling/visibilityBuffer', inspectorChecks.hasThumb && inspectorChecks.hasStreamingField && inspectorChecks.hasOcclusionField && inspectorChecks.hasVisibilityField, JSON.stringify(inspectorChecks));
    check('检查器资产控件显示当前资产引用', inspectorChecks.assetInputValue === 'virtual-mesh/citadel_128.vgm', inspectorChecks.assetInputValue);

    // 通过检查器 DOM 切换 streaming / occlusionCulling / visibilityBuffer
    for (const row of [streamingRow, occlusionRow, visibilityRow])
    {
        await row.scrollIntoViewIfNeeded();
        await row.locator('.el-switch').first().click({ force: true });
        await page.waitForTimeout(500);
    }
    await page.waitForTimeout(1200);
    const detailAfterInspector = await bridgeCall(base, clientId, 'scene.get', { objectId });
    const compAfterInspector = (detailAfterInspector.components ?? []).find((c) => c.__type__ === 'VirtualMeshRenderer');

    report.data.inspectorAfterToggle = {
        streaming: compAfterInspector?.params?.streaming,
        occlusionCulling: compAfterInspector?.params?.occlusionCulling,
        visibilityBuffer: compAfterInspector?.params?.visibilityBuffer,
    };
    check('检查器开关写入组件（streaming/occlusionCulling/visibilityBuffer 已切换）',
        compAfterInspector?.params?.streaming === true
        && compAfterInspector?.params?.occlusionCulling === false
        && compAfterInspector?.params?.visibilityBuffer === true,
        JSON.stringify(report.data.inspectorAfterToggle));
    await waitViewport(page, () =>
    {
        const s = window.__vmEditor.getViewportSnapshot();

        return Boolean(s && s.entries?.[0]?.status === 'active' && s.entries[0].streaming === true && s.entries[0].visibilityBuffer === true);
    }, 90000);
    const vpAfterStreaming = await getViewportSnapshot(page);

    report.data.inspectorViewport = vpAfterStreaming?.entries?.map((e) => ({ status: e.status, streaming: e.streaming, occlusionCulling: e.occlusionCulling, visibilityBuffer: e.visibilityBuffer, assetUrl: e.assetUrl })) ?? [];
    check('主视口条目同步检查器开关（streaming/occlusionCulling/visibilityBuffer）',
        vpAfterStreaming?.entries?.[0]?.streaming === true
        && vpAfterStreaming?.entries?.[0]?.occlusionCulling === false
        && vpAfterStreaming?.entries?.[0]?.visibilityBuffer === true,
        JSON.stringify(report.data.inspectorViewport));
    await page.screenshot({ path: join(shotDir, 'phaseb-editor-inspector.png') });

    log('\n== 7. 项目资源导入 UI / 引用解析 / 缩略图 ==');
    await page.getByRole('tab', { name: /虚拟几何|Virtual Mesh/ }).first().click();
    await page.waitForTimeout(600);
    const cubePath = resolve(ROOT, 'packages/virtual-mesh/test/fixtures/cube.vgm');

    await page.locator('[data-testid="vm-file-input"]').setInputFiles(cubePath);
    await page.waitForFunction(() => window.__vmEditor.getPanelState()?.importedFileName === 'cube.vgm', null, { timeout: 30000 });
    const panelAfterSelect = await page.evaluate(() => window.__vmEditor.getPanelState());

    check('面板读取本地 .vgm 文件（缩略图占位生成）', String(panelAfterSelect?.thumbnailDataUrl ?? '').startsWith('data:image/svg+xml') && panelAfterSelect?.importedFileName === 'cube.vgm', `thumb=${String(panelAfterSelect?.thumbnailDataUrl).slice(0, 32)}`);
    await page.locator('[data-testid="vm-import-project"]').click();
    await page.waitForFunction(() => document.querySelector('[data-testid="vm-feedback-msg"]')?.textContent?.includes('已导入到项目'), null, { timeout: 30000 });
    await page.waitForTimeout(1200);
    const panelAfterImport = await page.evaluate(() => window.__vmEditor.getPanelState());
    const importedAssetPath = join(projectDir, 'Assets', 'virtual-mesh', 'cube.vgm');
    const importedDescriptorPath = join(projectDir, 'Assets', 'virtual-mesh', 'cube.virtualmesh.json');
    const importedThumbPath = join(projectDir, 'Assets', 'virtual-mesh', 'cube.virtualmesh.thumb.svg');
    const importedDescriptor = existsSync(importedDescriptorPath) ? JSON.parse(readFileSync(importedDescriptorPath, 'utf8')) : null;
    const importedThumbText = existsSync(importedThumbPath) ? readFileSync(importedThumbPath, 'utf8') : '';

    report.data.import = {
        panel: {
            assetUrl: panelAfterImport?.assetUrl,
            resolvedReference: panelAfterImport?.resolvedReference,
            thumbnailPrefix: String(panelAfterImport?.thumbnailDataUrl ?? '').slice(0, 40),
            projectAssets: panelAfterImport?.projectAssets,
        },
        files: {
            asset: existsSync(importedAssetPath) ? readFileSync(importedAssetPath).length : null,
            descriptor: importedDescriptor,
            thumbSvgLength: importedThumbText.length,
        },
    };
    check('导入写入 Assets/virtual-mesh 资产/描述/缩略图三件套',
        existsSync(importedAssetPath) && readFileSync(importedAssetPath).length === readFileSync(cubePath).length
        && existsSync(importedThumbPath) && importedThumbText.trimStart().startsWith('<svg')
        && importedDescriptor?.__type__ === 'VirtualMeshAsset' && importedDescriptor?.assetUrl === 'virtual-mesh/cube.vgm',
        JSON.stringify({ assetBytes: report.data.import.files.asset, descriptor: importedDescriptor?.assetUrl, thumbLen: importedThumbText.length }));
    check('导入描述含头元数据 / sha256 / 缩略图引用',
        importedDescriptor?.sourceTriangles > 0 && importedDescriptor?.totalClusters > 0
        && /^[0-9a-f]{64}$/.test(importedDescriptor?.sha256 ?? '')
        && importedDescriptor?.thumbnail === 'cube.virtualmesh.thumb.svg',
        JSON.stringify({ tri: importedDescriptor?.sourceTriangles, clusters: importedDescriptor?.totalClusters, sha: String(importedDescriptor?.sha256).slice(0, 12), thumbnail: importedDescriptor?.thumbnail }));
    check('面板列出导入的项目资产并显示缩略图/解析引用',
        (panelAfterImport?.projectAssets ?? []).some((a) => a.descriptorPath === 'Assets/virtual-mesh/cube.virtualmesh.json')
        && String(panelAfterImport?.resolvedReference ?? '').includes('/virtual-mesh/cube.vgm')
        && String(panelAfterImport?.thumbnailDataUrl ?? '').startsWith('data:image/svg+xml'),
        JSON.stringify(panelAfterImport?.projectAssets));

    // 宿主按项目资产提供 Range 206 + manifest 合并
    const hostImported = await fetch(new URL('virtual-mesh/cube.vgm', base), { headers: { Range: 'bytes=0-15' } });
    const hostImportedBytes = new Uint8Array(await hostImported.arrayBuffer());
    const manifestAfterImport = await (await fetch(new URL('virtual-mesh/manifest.json', base))).json();

    check('宿主从项目 Assets/virtual-mesh 提供 Range 206', hostImported.status === 206 && hostImportedBytes.byteLength === 16 && hostImported.headers.get('content-range') === `bytes 0-15/${readFileSync(cubePath).length}`, `status=${hostImported.status} range=${hostImported.headers.get('content-range')}`);
    check('manifest.json 合并项目导入资产 cube.vgm', manifestAfterImport.assets.includes('cube.vgm'), JSON.stringify(manifestAfterImport.assets));
    await page.screenshot({ path: join(shotDir, 'phaseb-editor-import-ui.png') });

    // 检查器引用解析 + 应用项目资产（virtual-mesh/cube.vgm）→ 主视口切换资产
    await page.getByRole('tab', { name: /检查器|Inspector/ }).first().click({ force: true });
    await page.waitForFunction(() => document.querySelector('[data-testid="oav-vm-asset-input"]') !== null, null, { timeout: 30000 });
    await page.waitForTimeout(400);
    const assetInput2 = page.locator('[data-testid="oav-vm-asset-input"]').first();

    await assetInput2.fill('virtual-mesh/cube.vgm');
    await page.locator('[data-testid="oav-vm-asset-apply"]').first().click();
    await page.waitForTimeout(1200);
    const detailAfterAsset = await bridgeCall(base, clientId, 'scene.get', { objectId });
    const compAfterAsset = (detailAfterAsset.components ?? []).find((c) => c.__type__ === 'VirtualMeshRenderer');
    const assetSwitchOk = await waitViewport(page, () =>
    {
        const s = window.__vmEditor.getViewportSnapshot();

        return Boolean(s && s.entries?.length === 1 && s.entries[0].status === 'active' && s.entries[0].assetUrl === 'virtual-mesh/cube.vgm');
    }, 60000);

    check('检查器应用项目资产写入组件并让主视口切换到 cube.vgm', compAfterAsset?.params?.asset?.assetUrl === 'virtual-mesh/cube.vgm' && assetSwitchOk, JSON.stringify({ asset: compAfterAsset?.params?.asset?.assetUrl, entries: (await getViewportSnapshot(page))?.entries?.map((e) => ({ url: e.assetUrl, status: e.status })) }));
    const vpCube = await getViewportSnapshot(page);

    check('主视口条目解析到项目资产（runtime URL 指向 virtual-mesh/cube.vgm）', String(vpCube?.entries?.[0]?.resolvedAssetUrl ?? '').includes('virtual-mesh/cube.vgm') && (vpCube?.entries?.[0]?.loadStats?.totalClusters ?? 0) > 0, JSON.stringify({ resolved: vpCube?.entries?.[0]?.resolvedAssetUrl, clusters: vpCube?.entries?.[0]?.loadStats?.totalClusters }));
    await page.waitForTimeout(800);
    const cubeShot = await captureMainView(page, base, clientId, 'phaseb-main-cube.png');

    report.data.cubeAsset = { viewport: vpCube?.entries?.map((e) => ({ assetUrl: e.assetUrl, resolved: e.resolvedAssetUrl, stats: e.loadStats ? { clusters: e.loadStats.totalClusters, tri: e.loadStats.sourceTriangles } : null, error: e.error })), shot: cubeShot.stats };
    await page.screenshot({ path: join(shotDir, 'phaseb-editor-inspector-project-asset.png') });

    // 保存/重载后项目引用保持
    await bridgeCall(base, clientId, 'scene.save', {});
    await bridgeCall(base, clientId, 'editor.reloadScene', {});
    await page.waitForTimeout(700);
    const reloadCube = await waitViewport(page, () =>
    {
        const s = window.__vmEditor.getViewportSnapshot();

        return Boolean(s && s.entries?.length === 1 && s.entries[0].status === 'active' && s.entries[0].renderedFrames > 0 && s.entries[0].assetUrl === 'virtual-mesh/cube.vgm');
    }, 120000);

    check('项目资产引用经保存/重载后仍可加载（生命周期 + 引用解析）', reloadCube, JSON.stringify((await getViewportSnapshot(page))?.entries?.map((e) => ({ url: e.assetUrl, status: e.status, error: e.error }))));

    log('\n== 8. 删除全部虚拟几何组件 / 回退与诊断 ==');
    await bridgeCall(base, clientId, 'scene.remove', { objectId });
    const cleared = await waitViewport(page, () =>
    {
        const s = window.__vmEditor.getViewportSnapshot();

        return Boolean(s && s.entries?.length === 0 && !s.active);
    }, 15000);

    check('删除全部虚拟几何组件后主视口条目清空/非 active', cleared, JSON.stringify((await getViewportSnapshot(page))?.entries));
    await page.waitForTimeout(800);
    const finalShot = await captureMainView(page, base, clientId, 'phaseb-main-removed.png');
    const diffRemoved = diffPng(active.buffer, finalShot.buffer);

    report.data.removed = { shot: finalShot.stats, diffVsActive: diffRemoved };
    check('删除组件后主视口画面回到无虚拟几何状态（与 active 差异 > 1%）', diffRemoved.diffRatio > 0.01, JSON.stringify(diffRemoved));
    await page.screenshot({ path: join(shotDir, 'phaseb-editor-removed.png') });

    log('\n== 9. 错误与诊断 ==');
    const diagSummary = {
        pageErrors: diag.pageErrors,
        consoleErrors: diag.consoleErrors,
        failedRequests: diag.failedRequests,
        viewport: await getViewportSnapshot(page),
    };

    report.data.diagnostics = diagSummary;
    check('浏览器 0 pageerror / 0 console error', diag.pageErrors.length === 0 && diag.consoleErrors.length === 0, `pageErrors=${diag.pageErrors.length} consoleErrors=${diag.consoleErrors.length}`);
    check('无失败网络请求', diag.failedRequests.length === 0, JSON.stringify(diag.failedRequests.slice(0, 5)));
    check('主视口最终 lastError 为空', (diagSummary.viewport?.lastError ?? null) === null, String(diagSummary.viewport?.lastError));

    report.screens = [];
    const screens = [
        'phaseb-editor-panel.png', 'phaseb-editor-main-viewport.png', 'phaseb-main-active.png', 'phaseb-main-transformed.png',
        'phaseb-main-multi.png', 'phaseb-editor-multi.png', 'phaseb-editor-reloaded.png', 'phaseb-editor-picked.png',
        'phaseb-editor-inspector.png', 'phaseb-editor-import-ui.png', 'phaseb-main-before.png', 'phaseb-main-cube.png',
        'phaseb-editor-inspector-project-asset.png', 'phaseb-main-removed.png', 'phaseb-editor-removed.png',
    ];

    for (const file of screens)
    {
        const p = join(shotDir, file);

        if (existsSync(p))
        {
            const stats = analyzePng(readFileSync(p));

            report.screens.push({ file, ...stats });
        }
    }
}
catch (error)
{
    failed++;
    log(`FATAL ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    report.fatal = error instanceof Error ? error.message : String(error);
}
finally
{
    await activeContext?.close().catch(() => undefined);
    await browser.close().catch(() => undefined);
    if (!args.keepHost) await host.stop();
}

report.failed = failed;
report.total = checks.length;
report.passed = checks.filter((c) => c.ok).length;
report.result = failed === 0 ? 'PASS' : 'FAIL';
report.runLog = runLog;
writeFileSync(join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
log(`\nRESULT: ${report.result} (${report.passed}/${report.total})`);
process.exit(failed === 0 ? 0 : 1);
