#!/usr/bin/env node
/**
 * 虚拟几何编辑器集成 Phase C（M2 #1062）无头验收脚本（Node 22 + Playwright + 本机 Chrome headless）。
 *
 * 覆盖：
 * 1. 主视口 overlay 与场景深度/光照/阴影统一：共享场景深度附件、场景方向光/环境色/阴影参数、
 *    默认共享 PBR 材质、场景光照变化同步、0 WebGPU 校验错误；
 * 2. 多组件共享资产实例缓存：同资产重复组件命中缓存（加载次数不增 / reused / refCount 2 /
 *    节省几何字节），禁用/启用/删除后引用计数与缓存条目释放/重建；
 * 3. 主视口异步 GPU 统计回读：簇/LOD/遮挡/阴影/逐三角形剔除/材质与帧时写入快照与面板 HUD；
 * 4. 资源浏览器完整缩略图网格/列表、右键导入、assetId 间接引用（命中/保存重载/缺失回退）；
 * 5. 预览设备统一（deviceSource=editor）；错误与诊断（0 pageerror / 0 console error）。
 * 6. 证据：截图 + report.json + run.log（仅写入 `tmp/`，不入库）。
 *
 * 用法：node scripts/virtual-mesh-editor-phasec-verify.mjs [--out <dir>] [--port <port>] [--chrome <path>]
 */
/* global window, document */
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
    out: readOption('--out', 'tmp/vm-editor-phasec-evidence'),
    port: Number(readOption('--port', '3194')),
    chrome: readOption('--chrome', ''),
    projectDir: readOption('--project-dir', 'tmp/vm-editor-phasec-project'),
};

const outDir = resolve(ROOT, args.out);
const shotDir = join(outDir, 'screens');
const projectDir = resolve(ROOT, args.projectDir);
const fixtureDir = resolve(ROOT, 'tmp/vm-editor-phasec-fixture');

mkdirSync(outDir, { recursive: true });
mkdirSync(shotDir, { recursive: true });
mkdirSync(fixtureDir, { recursive: true });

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

async function getPanelState(page)
{
    return await page.evaluate(() => window.__vmEditor.getPanelState());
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
    title: 'feng3d 虚拟几何编辑器集成 Phase C 无头验收（#1062）',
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
    log('== 1. 打开编辑器 / 虚拟几何面板 / 预览设备统一 ==');
    const clientId = 'vm-editor-phasec';
    const opened = await openEditorPage(browser, base, clientId);
    const { page, diag, context } = opened;

    activeContext = context;
    await openVirtualMeshTab(page);
    const ready = await waitReady(page, 60000);
    const panel0 = await getPanelState(page);

    check('虚拟几何面板加载默认资产完成', ready === true && panel0?.assetUrl === 'virtual-mesh/citadel_128.vgm', `ready=${ready} asset=${panel0?.assetUrl}`);
    const deviceInfo = await page.evaluate(() =>
    {
        const snap = window.__vmEditor.getSnapshot();
        const wg = window.__vmEditor.getWebGPU();

        return { deviceSource: window.__vmEditor.getDeviceSource(), snapSource: snap?.deviceSource ?? null, hasWebGPU: Boolean(wg?.device), mode: snap?.mode };
    });

    report.data.device = deviceInfo;
    check('预览控制器复用主视口设备（deviceSource=editor）', deviceInfo.deviceSource === 'editor' && deviceInfo.snapSource === 'editor' && deviceInfo.hasWebGPU, JSON.stringify(deviceInfo));
    await page.screenshot({ path: join(shotDir, 'phasec-editor-panel-hud.png') });

    const before = await captureMainView(page, base, clientId, 'phasec-main-before.png');

    report.data.mainBefore = { shot: before.stats };

    log('\n== 2. 主视口 overlay 深度/光照/阴影统一 + 异步 GPU 统计 ==');
    await page.evaluate(async () => { await window.__vmEditor.setParams({ debugMode: 'shaded', errorThresholdPx: 1.0, streaming: false }); });
    const mounted = await page.evaluate(() => window.__vmEditor.mountToScene());

    check('面板挂载 VirtualMeshRenderer', mounted?.objectName === 'VirtualMesh' && mounted?.componentType === 'VirtualMeshRenderer', JSON.stringify(mounted));
    let found = await bridgeCall(base, clientId, 'scene.find', { type: 'VirtualMeshRenderer' });
    const objectId = (found.matched ?? [])[0]?.id ?? '/Untitled/VirtualMesh';

    const active1 = await waitViewport(page, () =>
    {
        const s = window.__vmEditor.getViewportSnapshot();

        return Boolean(s && s.entries?.some((e) => e.status === 'active' && e.passCount > 0 && e.renderedFrames > 0));
    }, 120000);

    check('主视口虚拟几何条目进入 active（有独立 pass 数 + 渲染帧）', active1, JSON.stringify((await getViewportSnapshot(page))?.entries?.map((e) => ({ status: e.status, passCount: e.passCount, frames: e.renderedFrames, error: e.error }))));
    const gpuDone = await waitViewport(page, () =>
    {
        const s = window.__vmEditor.getViewportSnapshot();
        const e = s?.entries?.[0];

        return Boolean(e && e.status === 'active' && e.gpuStats && e.gpuStatsAt !== null && e.gpuStatsPending === false);
    }, 90000);

    check('主视口异步 GPU 统计回读完成（gpuStats + 时间戳 + 非 pending）', gpuDone, JSON.stringify((await getViewportSnapshot(page))?.entries?.[0]?.gpuStats ?? null).slice(0, 220));
    await page.waitForTimeout(700);
    const vp1 = await getViewportSnapshot(page);
    const e1 = vp1?.entries?.[0] ?? null;

    report.data.viewportSingle = {
        passCount: vp1?.passCount,
        entryPassCount: e1?.passCount,
        passTypes: vp1?.passTypes,
        overlayDepthShared: e1?.overlayDepthShared,
        shadows: e1?.shadows,
        sharedAsset: e1?.sharedAsset,
        sharedAssetCache: vp1?.sharedAssetCache,
        sceneLighting: vp1?.sceneLighting,
        gpuStats: e1?.gpuStats ? {
            selectedClusters: e1.gpuStats.selectedClusters,
            visibleTriangles: e1.gpuStats.visibleTriangles,
            cullRate: e1.gpuStats.cullRate,
            lodHistogram: e1.gpuStats.lodHistogram,
            shadow: e1.gpuStats.shadow,
            material: e1.gpuStats.material,
            triCull: e1.gpuStats.triCull ? { visibleTriangles: e1.gpuStats.triCull.visibleTriangles } : null,
        } : null,
        gpuStatsAt: e1?.gpuStatsAt,
        gpuTimeMs: e1?.gpuTimeMs,
        frameMs: e1?.frameMs,
        gpuStatsReadbacks: vp1?.gpuStatsReadbacks,
        sharedTextureCount: vp1?.sharedTextureCount,
        memoryTotal: e1?.memoryStats?.deviceTotalMemory ?? null,
    };
    check('主视口条目标注与主场景共享深度（overlayDepthShared=true）', e1?.overlayDepthShared === true, String(e1?.overlayDepthShared));
    check('主视口条目启用阴影接收（shadows=true 且 GPU 阴影统计 mapSize=1024）',
        e1?.shadows === true && e1?.gpuStats?.shadow?.enabled === true && e1?.gpuStats?.shadow?.mapSize === 1024,
        JSON.stringify({ shadows: e1?.shadows, shadow: e1?.gpuStats?.shadow }));
    check('场景光照提取：方向光/环境色/阴影开启',
        vp1?.sceneLighting?.hasDirectionalLight === true && vp1?.sceneLighting?.shadowsEnabled === true
        && Array.isArray(vp1?.sceneLighting?.lightColor) && Array.isArray(vp1?.sceneLighting?.ambientColor),
        JSON.stringify(vp1?.sceneLighting));
    check('默认共享 PBR 材质纹理数 4（纹理缓存）且 GPU 材质统计 pbr/postProcess=true',
        vp1?.sharedTextureCount === 4 && e1?.gpuStats?.material?.pbr === true && e1?.gpuStats?.material?.postProcess === true,
        JSON.stringify({ sharedTextureCount: vp1?.sharedTextureCount, material: e1?.gpuStats?.material }));
    check('异步 GPU 统计含簇/三角/LOD/剔除率与回读计数',
        (e1?.gpuStats?.selectedClusters ?? -1) >= 0
        && (e1?.gpuStats?.visibleTriangles ?? -1) >= 0
        && Array.isArray(e1?.gpuStats?.lodHistogram) && e1.gpuStats.lodHistogram.length === 16
        && typeof e1?.gpuStats?.cullRate === 'number'
        && (vp1?.gpuStatsReadbacks ?? 0) >= 1,
        JSON.stringify({ clusters: e1?.gpuStats?.selectedClusters, tri: e1?.gpuStats?.visibleTriangles, readbacks: vp1?.gpuStatsReadbacks }));
    check('主视口帧时/条目 pass 数已统计（frameMs 数值、entryPassCount>0）',
        typeof e1?.frameMs === 'number' && e1.frameMs >= 0 && (e1?.passCount ?? 0) > 0,
        JSON.stringify({ frameMs: e1?.frameMs, entryPassCount: e1?.passCount }));
    check('主视口条目启用共享资产缓存（sharedAsset refCount=1 / reused=false）',
        e1?.sharedAsset?.refCount === 1 && e1?.sharedAsset?.reused === false && (e1?.sharedAsset?.geometryBytes ?? 0) > 0,
        JSON.stringify(e1?.sharedAsset));
    const activeShot = await captureMainView(page, base, clientId, 'phasec-main-depth-shadow.png');
    const diffActive = diffPng(before.buffer, activeShot.buffer);

    report.data.mainActive = { shot: activeShot.stats, diffVsBefore: diffActive };
    check('主视口虚拟几何接管后画面变化（> 1%）', diffActive.diffRatio > 0.01, JSON.stringify(diffActive));
    await page.screenshot({ path: join(shotDir, 'phasec-editor-panel-hud.png') });

    log('\n== 3. 场景光照变化同步（方向光旋转 → 主视口变化，运行时 setLighting） ==');
    const lightFound = await bridgeCall(base, clientId, 'scene.find', { type: 'DirectionalLight' });
    const lightId = (lightFound.matched ?? [])[0]?.id ?? null;

    check('场景存在 DirectionalLight（用于光照统一）', Boolean(lightId), JSON.stringify(lightFound).slice(0, 160));
    let lightDiff = null;
    if (lightId)
    {
        const beforeLightShot = activeShot;
        const lightDetail = await bridgeCall(base, clientId, 'scene.get', { objectId: lightId });
        const rot = lightDetail?.transform?.rotation ?? lightDetail?.rotation ?? { x: 0.87, y: -0.52, z: 0 };

        await bridgeCall(base, clientId, 'scene.setFields', { objectId: lightId, fields: { 'rotation.x': (rot.x ?? 0.87) + 0.55, 'rotation.z': (rot.z ?? 0) + 0.35 } });
        await page.waitForTimeout(1200);
        const afterLightShot = await captureMainView(page, base, clientId, 'phasec-main-lighting-change.png');
        const afterLightSnap = await getViewportSnapshot(page);

        lightDiff = diffPng(beforeLightShot.buffer, afterLightShot.buffer);
        report.data.lighting = {
            before: vp1?.sceneLighting,
            after: afterLightSnap?.sceneLighting,
            diff: lightDiff,
            shot: afterLightShot.stats,
        };
        check('方向光旋转后场景光照快照方向变化', JSON.stringify(vp1?.sceneLighting?.lightDirectionWorld) !== JSON.stringify(afterLightSnap?.sceneLighting?.lightDirectionWorld), JSON.stringify({ before: vp1?.sceneLighting?.lightDirectionWorld, after: afterLightSnap?.sceneLighting?.lightDirectionWorld }));
        check('方向光变化同步到主视口画面（像素差异 > 0.1%）', lightDiff.diffRatio > 0.001, JSON.stringify(lightDiff));
        // 恢复光照方向
        await bridgeCall(base, clientId, 'scene.setFields', { objectId: lightId, fields: { 'rotation.x': rot.x ?? 0.87, 'rotation.z': rot.z ?? 0 } });
        await page.waitForTimeout(700);
    }

    log('\n== 4. 多组件共享资产实例缓存与引用计数 ==');
    const vpBeforeDup = await getViewportSnapshot(page);
    await bridgeCall(base, clientId, 'scene.duplicate', { objectId, count: 1 });
    const foundAfterDup = await bridgeCall(base, clientId, 'scene.find', { type: 'VirtualMeshRenderer' });
    const vmIds = (foundAfterDup.matched ?? []).map((m) => m.id);
    const dupId = vmIds.find((id) => id !== objectId) ?? null;

    check('scene.duplicate 生成第二个 VirtualMeshRenderer 对象', vmIds.length === 2 && Boolean(dupId), JSON.stringify(vmIds));
    const active2 = await waitViewport(page, () =>
    {
        const s = window.__vmEditor.getViewportSnapshot();

        return Boolean(s && s.entries?.length === 2 && s.entries.every((e) => e.status === 'active' && e.sharedAsset));
    }, 120000);

    check('主视口同时渲染两个虚拟几何组件', active2, JSON.stringify((await getViewportSnapshot(page))?.entries?.map((e) => ({ name: e.entityName, status: e.status }))));
    await page.waitForTimeout(1200);
    const vp2 = await getViewportSnapshot(page);
    const sharedEntries = (vp2?.entries ?? []).map((e) => e.sharedAsset);
    const cacheBefore = vpBeforeDup?.sharedAssetCache ?? null;
    const cacheAfter = vp2?.sharedAssetCache ?? null;

    report.data.sharedCache = {
        single: cacheBefore,
        dual: cacheAfter,
        entries: sharedEntries,
        singlePassCount: vp1?.passCount,
        dualPassCount: vp2?.passCount,
    };
    check('共享资产缓存：相同资产两组件只加载一次（loads 不增、hits 增加）',
        cacheBefore?.loads === 1 && cacheAfter?.loads === 1 && (cacheAfter?.hits ?? 0) >= (cacheBefore?.hits ?? 0) + 1 && cacheAfter?.entries === 1,
        JSON.stringify({ before: cacheBefore, after: cacheAfter }));
    check('共享资产缓存：两组件引用同一缓存键且引用计数=2（第二个 reused）',
        sharedEntries[0]?.key === sharedEntries[1]?.key && sharedEntries[0]?.refCount === 2 && sharedEntries[1]?.refCount === 2
        && sharedEntries[0]?.reused === false && sharedEntries[1]?.reused === true
        && sharedEntries[1]?.loadMs === 0,
        JSON.stringify(sharedEntries));
    check('共享资产缓存量化收益：uniqueGeometryBytes > 0 且 savedGeometryBytes > 0',
        (cacheAfter?.uniqueGeometryBytes ?? 0) > 0 && (cacheAfter?.savedGeometryBytes ?? 0) > 0,
        JSON.stringify({ unique: cacheAfter?.uniqueGeometryBytes, saved: cacheAfter?.savedGeometryBytes }));
    check('多组件时追加 pass 数大于单组件', (vp2?.passCount ?? 0) > (vp1?.passCount ?? 0), `${vp1?.passCount} → ${vp2?.passCount}`);

    await bridgeCall(base, clientId, 'scene.setFields', { objectId: dupId, fields: { 'position.x': -4, 'position.y': 0.5, 'position.z': 0 } });
    await page.waitForTimeout(1000);
    const multiShot = await captureMainView(page, base, clientId, 'phasec-main-dual-shared.png');
    const diffMulti = diffPng(activeShot.buffer, multiShot.buffer);

    report.data.multiShot = { shot: multiShot.stats, diffVsSingle: diffMulti };
    check('多组件主视口画面与单组件不同（第二个实例可见）', diffMulti.diffRatio > 0.005, JSON.stringify(diffMulti));
    await page.screenshot({ path: join(shotDir, 'phasec-editor-dual-shared.png') });

    // 禁用/启用 → 引用计数与缓存条目生命周期
    await bridgeCall(base, clientId, 'scene.set', { objectId: dupId, path: 'components[0].enabled', value: false });
    const disabledOk = await waitViewport(page, () =>
    {
        const s = window.__vmEditor.getViewportSnapshot();

        return Boolean(s && s.entries?.length === 2 && s.entries.filter((e) => e.status === 'active').length === 1 && s.entries.some((e) => e.sharedAsset?.refCount === 1));
    }, 20000);

    check('禁用第二个组件 → 共享缓存引用计数回到 1', disabledOk, JSON.stringify((await getViewportSnapshot(page))?.entries?.map((e) => ({ status: e.status, ref: e.sharedAsset?.refCount ?? null }))));
    await bridgeCall(base, clientId, 'scene.set', { objectId: dupId, path: 'components[0].enabled', value: true });
    const reEnabled = await waitViewport(page, () =>
    {
        const s = window.__vmEditor.getViewportSnapshot();

        return Boolean(s && s.entries?.length === 2 && s.entries.every((e) => e.status === 'active') && s.sharedAssetCache?.entries === 1);
    }, 60000);

    check('重新启用第二个组件 → 两组件复用缓存（entries=1，未重复加载）', reEnabled, JSON.stringify((await getViewportSnapshot(page))?.sharedAssetCache));
    await bridgeCall(base, clientId, 'scene.remove', { objectId: dupId });
    const removedDup = await waitViewport(page, () =>
    {
        const s = window.__vmEditor.getViewportSnapshot();

        return Boolean(s && s.entries?.length === 1);
    }, 20000);

    check('删除第二个对象 → 主视口释放对应运行时（条目数回到 1）', removedDup, JSON.stringify((await getViewportSnapshot(page))?.entries?.map((e) => e.entityName)));
    const vpBeforeRelease = await getViewportSnapshot(page);

    await bridgeCall(base, clientId, 'scene.set', { objectId, path: 'components[0].enabled', value: false });
    const released = await waitViewport(page, () =>
    {
        const s = window.__vmEditor.getViewportSnapshot();

        return Boolean(s && s.entries?.length === 1 && s.entries[0].status === 'fallback' && s.sharedAssetCache?.entries === 0);
    }, 20000);

    check('禁用唯一组件 → 运行时释放、共享缓存条目归零（引用计数正确）', released, JSON.stringify((await getViewportSnapshot(page))?.sharedAssetCache));
    await bridgeCall(base, clientId, 'scene.set', { objectId, path: 'components[0].enabled', value: true });
    const expectedLoads = (vpBeforeRelease?.sharedAssetCache?.loads ?? 0) + 1;
    const reloadedRuntime = await waitViewport(page, `(() => {
        const s = window.__vmEditor.getViewportSnapshot();
        return Boolean(s && s.entries?.[0]?.status === 'active' && s.sharedAssetCache?.entries === 1 && s.sharedAssetCache?.loads === ${expectedLoads} && s.entries[0].sharedAsset?.refCount === 1);
    })()`, 90000);

    check('重新启用 → 缓存重建并重新加载（loads+1）', reloadedRuntime, JSON.stringify((await getViewportSnapshot(page))?.sharedAssetCache));

    log('\n== 5. 资源浏览器缩略图网格 / 右键导入 / assetId 间接引用 ==');
    await openVirtualMeshTab(page);
    const cubePath = resolve(ROOT, 'packages/virtual-mesh/test/fixtures/cube.vgm');

    await page.locator('[data-testid="vm-file-input"]').setInputFiles(cubePath);
    await page.waitForFunction(() => window.__vmEditor.getPanelState()?.importedFileName === 'cube.vgm', null, { timeout: 30000 });
    await page.locator('[data-testid="vm-import-project"]').click();
    await page.waitForFunction(() => document.querySelector('[data-testid="vm-feedback-msg"]')?.textContent?.includes('已导入到项目'), null, { timeout: 30000 });
    await page.waitForTimeout(1000);
    const panelImported = await getPanelState(page);
    const importedDescriptorPath = join(projectDir, 'Assets', 'virtual-mesh', 'cube.virtualmesh.json');
    const importedDescriptor = existsSync(importedDescriptorPath) ? JSON.parse(readFileSync(importedDescriptorPath, 'utf8')) : null;

    check('面板导入写入确定性 assetId 到描述文件', Boolean(importedDescriptor?.assetId) && /^vm[0-9a-f]+$/.test(importedDescriptor?.assetId ?? ''), JSON.stringify({ assetId: importedDescriptor?.assetId }));
    check('面板项目资产列表带 assetId', (panelImported?.projectAssets ?? []).some((a) => a.descriptorPath === 'Assets/virtual-mesh/cube.virtualmesh.json' && a.assetId === importedDescriptor?.assetId), JSON.stringify(panelImported?.projectAssets));

    // 打开资源管理器面板（面板 i18n 标签为「项目」/ Project）
    const projectTab = page.locator('.el-tabs__item').filter({ hasText: /^(项目|Project)$/ }).first();

    await projectTab.waitFor({ state: 'visible', timeout: 30000 });
    await projectTab.click({ force: true });
    await page.waitForFunction(() => document.querySelector('[data-testid="vm-browser-grid"]') !== null, null, { timeout: 30000 });
    await page.waitForTimeout(800);
    const browserState = await page.evaluate(() =>
    {
        const grid = document.querySelector('[data-testid="vm-browser-grid"]');
        const cards = Array.from(document.querySelectorAll('[data-testid="vm-browser-card"]'));

        return {
            gridVisible: Boolean(grid),
            cardCount: cards.length,
            cards: cards.map((c) => ({
                descriptor: c.getAttribute('data-descriptor'),
                assetId: c.getAttribute('data-asset-id'),
                imgSrc: c.querySelector('img')?.getAttribute('src')?.slice(0, 40) ?? null,
                name: c.querySelector('.vm-grid-name')?.textContent ?? '',
                meta: c.querySelector('.vm-grid-meta')?.textContent ?? '',
            })),
            gridImgCount: document.querySelectorAll('[data-testid="vm-browser-card"] img').length,
            gridToggle: Boolean(document.querySelector('[data-testid="project-view-grid"]')),
            listToggle: Boolean(document.querySelector('[data-testid="project-view-list"]')),
            importButton: Boolean(document.querySelector('[data-testid="project-view-vm-import"]')),
            importInput: Boolean(document.querySelector('[data-testid="project-view-vm-import-input"]')),
        };
    });

    report.data.browser = browserState;
    check('资源浏览器显示虚拟几何缩略图网格（卡片 + 确定性 SVG 缩略图 + 元数据）',
        browserState.gridVisible && browserState.cardCount >= 1 && browserState.gridImgCount >= browserState.cardCount
        && browserState.cards.every((c) => String(c.imgSrc ?? '').startsWith('data:image/svg+xml'))
        && browserState.cards.some((c) => String(c.meta).includes('tri') || String(c.meta).includes('簇')),
        JSON.stringify(browserState.cards));
    check('资源浏览器网格卡片带项目 assetId / 描述路径', browserState.cards.some((c) => c.descriptor === 'Assets/virtual-mesh/cube.virtualmesh.json' && c.assetId === importedDescriptor?.assetId), JSON.stringify(browserState.cards.map((c) => ({ d: c.descriptor, id: c.assetId }))));

    // 网格/列表切换
    await page.locator('[data-testid="project-view-list"]').click();
    await page.waitForTimeout(300);
    const listMode = await page.evaluate(() => Boolean(document.querySelector('.project-view-filelist.file-list-mode-list')));
    const listShot = await page.screenshot({ path: join(shotDir, 'phasec-browser-list.png') });

    await page.locator('[data-testid="project-view-grid"]').click();
    await page.waitForTimeout(300);
    const gridMode = await page.evaluate(() => Boolean(document.querySelector('.project-view-filelist.file-list-mode-grid')));
    check('资源浏览器网格/列表模式可切换', listMode && gridMode, JSON.stringify({ listMode, gridMode, listShotBytes: listShot.length }));
    await page.screenshot({ path: join(shotDir, 'phasec-browser-grid.png') });

    // 右键菜单：导入/刷新/复制 assetId
    await page.locator('[data-testid="vm-browser-card"]').first().click({ button: 'right' });
    await page.waitForTimeout(400);
    const menuTexts = await page.evaluate(() => Array.from(document.querySelectorAll('body *')).filter((el) => {
        const t = el.textContent?.trim() ?? '';

        return (t === '导入虚拟几何资产 (.vgm/.vgc)...' || t === '刷新虚拟几何资产' || t === '复制 assetId') && el.children.length === 0;
    }).map((el) => el.textContent.trim()));
    const menuShot = await page.screenshot({ path: join(shotDir, 'phasec-browser-context-menu.png') });

    report.data.browserMenu = { menuTexts, shotBytes: menuShot.length };
    check('资源浏览器右键菜单含导入/刷新/复制 assetId', menuTexts.includes('导入虚拟几何资产 (.vgm/.vgc)...') && menuTexts.includes('刷新虚拟几何资产') && menuTexts.includes('复制 assetId'), JSON.stringify(menuTexts));

    // 右键菜单 → 导入虚拟几何资产：先关闭卡片菜单，再验证网格空白右键菜单，然后经同一隐藏文件输入导入
    const importFixture = join(fixtureDir, 'cube-import.vgm');

    copyFileSync(cubePath, importFixture);
    await page.locator('.menu-mask').click({ position: { x: 4, y: 4 } });
    await page.waitForTimeout(250);
    await page.locator('[data-testid="vm-browser-grid"]').click({ button: 'right', position: { x: 4, y: 4 } });
    await page.waitForTimeout(400);
    const gridMenuOk = await page.evaluate(() => Array.from(document.querySelectorAll('.menu-item-label')).some((el) => el.textContent?.trim() === '导入虚拟几何资产 (.vgm/.vgc)...'));

    check('右键菜单触发导入入口（网格空白右键）', gridMenuOk);
    await page.locator('.menu-mask').click({ position: { x: 4, y: 4 } });
    await page.waitForTimeout(250);
    await page.locator('[data-testid="project-view-vm-import-input"]').setInputFiles(importFixture);
    const importCard = await waitViewport(page, () => Boolean(document.querySelector('[data-testid="vm-browser-card"][data-descriptor="Assets/virtual-mesh/cube-import.virtualmesh.json"]')), 30000);
    const importAssetPath = join(projectDir, 'Assets', 'virtual-mesh', 'cube-import.vgm');
    const importDescriptorPath = join(projectDir, 'Assets', 'virtual-mesh', 'cube-import.virtualmesh.json');
    const importMetaPath = `${importDescriptorPath}.meta`;
    const importThumbPath = join(projectDir, 'Assets', 'virtual-mesh', 'cube-import.virtualmesh.thumb.svg');
    const importDescriptor = existsSync(importDescriptorPath) ? JSON.parse(readFileSync(importDescriptorPath, 'utf8')) : null;
    const importMeta = existsSync(importMetaPath) ? JSON.parse(readFileSync(importMetaPath, 'utf8')) : null;
    await page.waitForTimeout(900);
    const importCardState = await page.evaluate(() =>
    {
        const card = document.querySelector('[data-testid="vm-browser-card"][data-descriptor="Assets/virtual-mesh/cube-import.virtualmesh.json"]');

        return card ? { assetId: card.getAttribute('data-asset-id'), imgSrc: card.querySelector('img')?.getAttribute('src')?.slice(0, 40) ?? null } : null;
    });

    report.data.browserImport = {
        card: importCardState,
        assetBytes: existsSync(importAssetPath) ? readFileSync(importAssetPath).length : null,
        descriptor: importDescriptor ? { assetUrl: importDescriptor.assetUrl, assetId: importDescriptor.assetId ?? null } : null,
        meta: importMeta,
        thumbSvg: existsSync(importThumbPath) ? readFileSync(importThumbPath, 'utf8').trimStart().startsWith('<svg') : false,
    };
    check('右键/菜单导入写入原始资产 + 描述 + 缩略图', importCard && existsSync(importAssetPath) && readFileSync(importAssetPath).length === readFileSync(cubePath).length && importDescriptor?.assetUrl === 'virtual-mesh/cube-import.vgm' && report.data.browserImport.thumbSvg, JSON.stringify(report.data.browserImport));
    check('资源树登记描述（.meta 持久化 assetId）且网格卡片显示 meta assetId',
        Boolean(importMeta?.guid) && importCardState?.assetId === importMeta?.guid && String(importCardState?.imgSrc ?? '').startsWith('data:image/svg+xml'),
        JSON.stringify({ guid: importMeta?.guid, card: importCardState }));
    await page.screenshot({ path: join(shotDir, 'phasec-browser-import.png') });

    // assetId 间接引用：组件仅引用 assetId（assetUrl 为空）→ 主视口按 assetId 解析；保存/重载保持
    const importedAssetId = importMeta?.guid ?? importDescriptor?.assetId ?? null;

    await bridgeCall(base, clientId, 'scene.set', { objectId, path: 'components[0].asset', value: { __type__: 'VirtualMeshAsset', assetId: importedAssetId, assetUrl: '' } });
    const byIdActive = await waitViewport(page, () =>
    {
        const s = window.__vmEditor.getViewportSnapshot();
        const e = s?.entries?.[0];

        return Boolean(e && e.status === 'active' && e.resolvedVia === 'assetId');
    }, 90000);
    const vpByIdFinal = await getViewportSnapshot(page);

    report.data.assetIdRef = {
        byIdActive,
        entry: vpByIdFinal?.entries?.[0] ? {
            status: vpByIdFinal.entries[0].status,
            assetUrl: vpByIdFinal.entries[0].assetUrl,
            assetId: vpByIdFinal.entries[0].assetId,
            resolvedAssetUrl: vpByIdFinal.entries[0].resolvedAssetUrl,
            resolvedVia: vpByIdFinal.entries[0].resolvedVia,
            warning: vpByIdFinal.entries[0].resolutionWarning,
        } : null,
    };
    check('组件仅引用 assetId（assetUrl 为空）→ 主视口按 assetId 解析并加载',
        byIdActive && vpByIdFinal?.entries?.[0]?.status === 'active' && vpByIdFinal.entries[0].resolvedVia === 'assetId'
        && vpByIdFinal.entries[0].assetId === importedAssetId && String(vpByIdFinal.entries[0].resolvedAssetUrl).includes('cube-import.vgm'),
        JSON.stringify(report.data.assetIdRef.entry));

    await bridgeCall(base, clientId, 'scene.save', {});
    const savedText = readFileSync(join(projectDir, 'scenes', 'default.scene.json'), 'utf8');

    check('场景保存写入 assetId 间接引用', savedText.includes(importedAssetId) && savedText.includes('VirtualMeshAsset'), `assetId=${importedAssetId}`);
    await bridgeCall(base, clientId, 'editor.reloadScene', {});
    const reloadedById = await waitViewport(page, () =>
    {
        const s = window.__vmEditor.getViewportSnapshot();
        const e = s?.entries?.[0];

        return Boolean(e && e.status === 'active' && e.resolvedVia === 'assetId' && e.renderedFrames > 0);
    }, 120000);

    check('保存/重载后 assetId 引用仍解析到项目资产', reloadedById, JSON.stringify((await getViewportSnapshot(page))?.entries?.[0] ? { status: (await getViewportSnapshot(page)).entries[0].status, via: (await getViewportSnapshot(page)).entries[0].resolvedVia, resolved: (await getViewportSnapshot(page)).entries[0].resolvedAssetUrl } : null));

    // 缺失 assetId 回退 assetUrl + 告警
    await bridgeCall(base, clientId, 'scene.set', { objectId, path: 'components[0].asset', value: { __type__: 'VirtualMeshAsset', assetId: 'missing-asset-id', assetUrl: 'virtual-mesh/cube.vgm' } });
    const fallbackActive = await waitViewport(page, () =>
    {
        const s = window.__vmEditor.getViewportSnapshot();
        const e = s?.entries?.[0];

        return Boolean(e && e.status === 'active' && e.resolvedVia === 'url' && String(e.resolutionWarning ?? '').includes('missing-asset-id'));
    }, 90000);
    const vpFallback = await getViewportSnapshot(page);

    report.data.assetIdFallback = vpFallback?.entries?.[0] ? { status: vpFallback.entries[0].status, assetId: vpFallback.entries[0].assetId, resolvedVia: vpFallback.entries[0].resolvedVia, resolvedAssetUrl: vpFallback.entries[0].resolvedAssetUrl, warning: vpFallback.entries[0].resolutionWarning } : null;
    check('assetId 缺失回退 assetUrl（记录警告并继续加载）', fallbackActive && report.data.assetIdFallback?.resolvedAssetUrl === 'virtual-mesh/cube.vgm', JSON.stringify(report.data.assetIdFallback));

    // 缺失且无回退 → 错误状态 + 回退网格
    await bridgeCall(base, clientId, 'scene.set', { objectId, path: 'components[0].asset', value: { __type__: 'VirtualMeshAsset', assetId: 'missing-only-id', assetUrl: '' } });
    const missingError = await waitViewport(page, () =>
    {
        const s = window.__vmEditor.getViewportSnapshot();
        const e = s?.entries?.[0];

        return Boolean(e && e.status === 'error' && String(e.error ?? '').includes('missing-only-id'));
    }, 30000);
    const vpMissing = await getViewportSnapshot(page);

    report.data.assetIdMissing = vpMissing?.entries?.[0] ? { status: vpMissing.entries[0].status, error: vpMissing.entries[0].error, assetId: vpMissing.entries[0].assetId, resolvedVia: vpMissing.entries[0].resolvedVia } : null;
    check('assetId 缺失且无回退路径 → error 状态（不崩溃，回退网格路径）', missingError && !vpMissing?.active, JSON.stringify(report.data.assetIdMissing));

    // 恢复内置资产
    await bridgeCall(base, clientId, 'scene.set', { objectId, path: 'components[0].asset', value: { __type__: 'VirtualMeshAsset', assetUrl: 'virtual-mesh/citadel_128.vgm' } });
    const restored = await waitViewport(page, () =>
    {
        const s = window.__vmEditor.getViewportSnapshot();

        return Boolean(s && s.entries?.[0]?.status === 'active' && s.entries[0].assetUrl === 'virtual-mesh/citadel_128.vgm');
    }, 120000);

    check('恢复内置资产后主视口重新 active', restored, JSON.stringify((await getViewportSnapshot(page))?.entries?.map((e) => ({ url: e.assetUrl, status: e.status }))));

    log('\n== 6. 删除组件 / 回退与诊断 ==');
    await bridgeCall(base, clientId, 'scene.remove', { objectId });
    const cleared = await waitViewport(page, () =>
    {
        const s = window.__vmEditor.getViewportSnapshot();

        return Boolean(s && s.entries?.length === 0 && !s.active);
    }, 20000);

    check('删除全部虚拟几何组件后主视口条目清空/非 active', cleared, JSON.stringify((await getViewportSnapshot(page))?.entries));
    await page.waitForTimeout(700);
    const finalShot = await captureMainView(page, base, clientId, 'phasec-main-removed.png');
    const diffRemoved = diffPng(activeShot.buffer, finalShot.buffer);

    report.data.removed = { shot: finalShot.stats, diffVsActive: diffRemoved };
    check('删除组件后主视口画面回到无虚拟几何状态（与 active 差异 > 1%）', diffRemoved.diffRatio > 0.01, JSON.stringify(diffRemoved));
    await page.screenshot({ path: join(shotDir, 'phasec-editor-removed.png') });

    const diagSummary = {
        pageErrors: diag.pageErrors,
        consoleErrors: diag.consoleErrors,
        failedRequests: diag.failedRequests,
        viewport: await getViewportSnapshot(page),
    };

    report.data.diagnostics = diagSummary;
    check('浏览器 0 pageerror / 0 console error', diag.pageErrors.length === 0 && diag.consoleErrors.length === 0, `pageErrors=${diag.pageErrors.length} consoleErrors=${diag.consoleErrors.length}${diag.consoleErrors[0] ? ` first=${diag.consoleErrors[0]}` : ''}`);
    check('无失败网络请求', diag.failedRequests.length === 0, JSON.stringify(diag.failedRequests.slice(0, 5)));
    check('主视口最终 lastError 为空', diagSummary.viewport?.lastError === null, String(diagSummary.viewport?.lastError));
}
catch (err)
{
    log(`EXCEPTION: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    failed++;
}
finally
{
    report.generatedAtEnd = new Date().toISOString();
    report.failed = failed;
    report.total = checks.length;
    report.pass = checks.filter((c) => c.ok).length;
    report.result = failed === 0 ? 'PASS' : 'FAIL';
    writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 2));
    try { await activeContext?.close(); } catch { /* ignore */ }
    try { await browser.close(); } catch { /* ignore */ }
    await host.stop();
}

log(`\nRESULT: ${report.result} (${report.pass}/${report.total})`);
process.exit(failed === 0 ? 0 : 1);
