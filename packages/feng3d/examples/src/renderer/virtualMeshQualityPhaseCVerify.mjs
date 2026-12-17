#!/usr/bin/env node
/**
 * 虚拟几何画质进阶 Phase C（#1061）自动验收脚本（Node 22 + Playwright + 本机 Chrome headless）。
 *
 * 覆盖：
 * - 共享主场景阴影图（ForwardRenderer DirectionalLight.shadowDepthTexture + ShadowRenderer）：
 *   `?sharedshadow=1` 让虚拟几何接收并追加写入同一张 1024² 阴影图，与自阴影对照（显式阴影视锥 / 静态投影体 / 0 error）；
 * - SkyBox cubemap IBL：`?ibl=1` 采样程序化 32²×6 环境 cubemap（环境反射/环境漫反射），与解析半球对照；
 * - 抗锯齿：`?aa=fxaa`（HDR 后处理内 FXAA）与 `?aa=msaa4`（4× MSAA + resolve）边缘能量/画面对照/显存/耗时；
 * - 深度屏幕空间 AO：`?ssao=1`（12 方向深度邻域 AO）画面对照、尺度归一化（0.1×/1×/10×）与成本；
 * - 严格 compute dispatchWorkgroupsIndirect：GPU 写 DispatchIndirect 参数（簇 cull + 逐三角形 cull），
 *   回读与 CPU 期望逐项校验 + 可见三角形压缩 GPU==CPU/overflow 0；
 * - 画布 usage 条件生成：运行时/示例 0 error（不再固定请求 STORAGE_BINDING）；
 * - 移动端/Android 评估 20 项 + 画质档位（Phase C 新增 5 项）；
 * - 10M+ 大资产（citadel_1024.vgc，不入库；存在时自动验收并按阈值门禁，缺失则记录 skipped）；
 * - 全程 0 console error / 0 page error / 0 WebGPU validation error。
 *
 * 用法（无可见窗口；先启动 dev server）：
 *   npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3000
 *   node packages/feng3d/examples/src/renderer/virtualMeshQualityPhaseCVerify.mjs \
 *     --url http://127.0.0.1:3000/src/renderer/VirtualMeshDemo.html \
 *     --out ./tmp/vm-quality-phasec-evidence --screenshots ./tmp/vm-quality-phasec-evidence [--big]
 *
 * 许可：本脚本为 feng3d 原创（MIT）。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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

const __dirname = dirname(fileURLToPath(import.meta.url));
const args = parseArgs(process.argv.slice(2));
const baseUrl = String(args.url || 'http://127.0.0.1:3000/src/renderer/VirtualMeshDemo.html');
const outDir = resolve(String(args.out || './tmp/vm-quality-phasec-evidence'));
const shotDir = resolve(String(args.screenshots || outDir));
const viewportW = Number(args.width || 1440);
const viewportH = Number(args.height || 840);
const wantBig = args.big === true || args.big === '1';
const commit = String(args.commit || process.env.VM_EVIDENCE_COMMIT || '');
const chromeCandidates = [
    args.chrome,
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
].filter(Boolean);
const chromePath = chromeCandidates.find((p) => existsSync(p));
const bigAssetRel = String(args.bigasset || '../../virtual-mesh/citadel_1024.vgc');
const thresholdsPath = resolve(args.thresholds || fileURLToPath(new URL('../../../../../docs/benchmarks/1061c-quality-thresholds.json', import.meta.url)));
let thresholds = null;

if (existsSync(thresholdsPath))
{
    try { thresholds = JSON.parse(readFileSync(thresholdsPath, 'utf8')); }
    catch { thresholds = null; }
}
const std = thresholds?.standard ?? {};
const bigThresholds = thresholds?.big ?? {};

mkdirSync(outDir, { recursive: true });
mkdirSync(shotDir, { recursive: true });

const runLog = [];
const log = (...parts) =>
{
    const line = parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ');

    runLog.push(line);
    console.log(line);
    writeFileSync(join(outDir, 'run.log'), `${runLog.join('\n')}\n`);
};

const checks = [];
const consoleLogLines = [];
function check(name, pass, detail)
{
    checks.push({ name, pass: !!pass, detail: detail === undefined ? null : detail });
    log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? ` :: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
}

function withQuery(url, extra)
{
    const u = new URL(url);

    for (const [k, v] of Object.entries(extra)) u.searchParams.set(k, String(v));

    return u.toString();
}

function readPng(buf)
{
    return PNG.sync.read(buf);
}

function pngStats(buf)
{
    const png = readPng(buf);
    let bright = 0;
    let nonBg = 0;
    let sum = 0;

    for (let i = 0; i < png.data.length; i += 4)
    {
        const r = png.data[i];
        const g = png.data[i + 1];
        const b = png.data[i + 2];

        if (r + g + b > 90) bright++;
        if (Math.abs(r - 8) + Math.abs(g - 9) + Math.abs(b - 12) > 24) nonBg++;
        sum += r + g + b;
    }

    return {
        width: png.width,
        height: png.height,
        brightPixels: bright,
        brightRatio: +(bright / (png.width * png.height)).toFixed(4),
        nonBgPixels: nonBg,
        nonBgRatio: +(nonBg / (png.width * png.height)).toFixed(4),
        mean: +(sum / (png.width * png.height * 3)).toFixed(2),
    };
}

function diffPng(aBuf, bBuf)
{
    const a = readPng(aBuf);
    const b = readPng(bBuf);
    const n = Math.min(a.data.length, b.data.length);
    let diffPixels = 0;
    let strongDiffPixels = 0;
    let maxDiff = 0;
    let sum = 0;
    let darkenedPixels = 0;
    let brightenedPixels = 0;

    for (let i = 0; i < n; i += 4)
    {
        const d = Math.abs(a.data[i] - b.data[i]) + Math.abs(a.data[i + 1] - b.data[i + 1]) + Math.abs(a.data[i + 2] - b.data[i + 2]);

        if (d > 0) diffPixels++;
        if (d > 24) strongDiffPixels++;
        if (d > maxDiff) maxDiff = d;
        sum += d;
        const la = a.data[i] + a.data[i + 1] + a.data[i + 2];
        const lb = b.data[i] + b.data[i + 1] + b.data[i + 2];

        if (la - lb > 6) darkenedPixels++;
        else if (lb - la > 6) brightenedPixels++;
    }
    const pixels = a.width * a.height;

    return {
        pixels,
        diffPixels,
        diffRatio: +(diffPixels / pixels).toFixed(5),
        strongDiffPixels,
        strongDiffRatio: +(strongDiffPixels / pixels).toFixed(5),
        maxDiff,
        meanAbsDiff: +(sum / (pixels * 3)).toFixed(3),
        darkenedPixels,
        brightenedPixels,
    };
}

/** 图像边缘能量：相邻像素 luma 绝对差之和（归一化）；FXAA/MSAA 应降低锯齿边缘高频梯度 */
function edgeEnergy(buf)
{
    const png = readPng(buf);
    const w = png.width;
    const h = png.height;
    const luma = new Float64Array(w * h);

    for (let i = 0, p = 0; i < png.data.length; i += 4, p++)
    {
        luma[p] = 0.299 * png.data[i] + 0.587 * png.data[i + 1] + 0.114 * png.data[i + 2];
    }
    let sum = 0;
    let strongEdges = 0;
    let strongSum = 0;

    for (let y = 0; y < h; y++)
    {
        for (let x = 0; x < w; x++)
        {
            const idx = y * w + x;
            const c = luma[idx];
            const gx = x + 1 < w ? Math.abs(c - luma[idx + 1]) : 0;
            const gy = y + 1 < h ? Math.abs(c - luma[idx + w]) : 0;
            const g = gx + gy;

            sum += g;
            if (g > 24)
            {
                strongEdges++;
                strongSum += g;
            }
        }
    }

    return {
        total: +(sum / (w * h)).toFixed(4),
        strongEdgePixels: strongEdges,
        strongEdgeMean: strongEdges > 0 ? +(strongSum / strongEdges).toFixed(3) : 0,
    };
}

const browser = await chromium.launch({
    headless: true,
    ...(chromePath ? { executablePath: chromePath } : { channel: 'chrome' }),
    args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan,WebGPU', '--ignore-gpu-blocklist', '--disable-gpu-sandbox', '--js-flags=--max-old-space-size=8192'],
});
const browserVersion = browser.version();

const report = {
    meta: {
        url: baseUrl,
        node: process.version,
        chrome: browserVersion,
        chromePath: chromePath || '(channel chrome)',
        viewport: [viewportW, viewportH],
        startedAt: new Date().toISOString(),
        commit,
        big: wantBig,
        thresholds: thresholds ? thresholdsPath.replaceAll('\\', '/').split('/docs/')[1] : null,
    },
    thresholds: thresholds ? { standard: std, big: bigThresholds } : null,
    checks,
    cases: {},
    metrics: {},
};

async function openCase(name, query, options = {})
{
    const context = await browser.newContext({ viewport: { width: viewportW, height: viewportH } });
    const page = await context.newPage();
    const consoleErrors = [];
    const pageErrors = [];
    const validationErrors = [];
    const requestFailed = [];

    page.on('console', (msg) =>
    {
        consoleLogLines.push(`[${name}][console.${msg.type()}] ${msg.text()}`);
        if (msg.type() === 'error')
        {
            if (/WebGPU 未捕获错误|WGSL ERROR/.test(msg.text())) validationErrors.push(msg.text());
            else consoleErrors.push(msg.text());
        }
    });
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('requestfailed', (req) => requestFailed.push(`${req.url()} ${req.failure()?.errorText}`));
    const url = withQuery(baseUrl, query);
    const t0 = Date.now();

    await page.goto(url, { waitUntil: 'load', timeout: 120000 });
    await page.waitForFunction(() =>
        window.__vm?.getHud?.().renderedFrames > 0
        || document.getElementById('banner')?.style.display === 'block', { timeout: options.timeoutMs || 90000 });
    const firstFrameMs = Date.now() - t0;

    if (!options.skipFrames)
    {
        await page.evaluate(async () =>
        {
            for (let i = 0; i < (window.__vm.getHud().loadStats ? 2 : 0); i++)
            {
                window.__vm.requestRender();
                await window.__vm.waitFrames(1);
            }
            await window.__vm.waitIdle();
        });
    }
    await page.waitForTimeout(options.settleMs || 350);
    const info = await page.evaluate(async (needPerf) =>
    {
        const vm = window.__vm;
        const hud = vm.getHud();
        const diag = vm.getDiagnostics();

        if (!hud.loadStats || !vm.getRuntime())
        {
            return { noRuntime: true, loadStats: null, stats: null, memory: null, phaseC: null, pbr: vm.getPbrState(), triVerify: null, triError: '', mobile: null, profile: null, diagnostics: diag, renderedFrames: hud.renderedFrames, submitCount: hud.submitCount };
        }
        const stats = await vm.readGpuStats();
        let triVerify = null;
        let triError = '';

        if (hud.loadStats && vm.getRuntime() && stats?.triCull)
        {
            try { triVerify = await vm.verifyTriangleCulling(); }
            catch (err) { triError = err instanceof Error ? err.message : String(err); }
        }
        let reportData = null;

        try { reportData = vm.getMobileCompatReport(); }
        catch { /* ignore */ }
        let profile = null;

        try { profile = vm.getQualityProfile(); }
        catch { /* ignore */ }
        let perf = null;

        if (needPerf)
        {
            vm.setAutoRotate(true);
            const tStart = performance.now();

            await Promise.race([vm.waitFrames(24), new Promise((r) => setTimeout(r, 12000))]);
            vm.setAutoRotate(false);
            const h2 = vm.getHud();

            perf = {
                frames: 24,
                wallMs: +(performance.now() - tStart).toFixed(1),
                frameDtP50: h2.frameDtP50,
                submitP50: h2.submitP50,
                submitP95: h2.submitP95,
                gpuMs: vm.getRuntime()?.getGpuTimeMs?.() ?? null,
            };
            vm.setAutoRotate(false);
        }
        const phaseC = typeof vm.getPhaseCState === 'function' ? vm.getPhaseCState() : null;

        return {
            loadStats: hud.loadStats,
            stats,
            memory: hud.memoryStats,
            phaseC,
            pbr: vm.getPbrState(),
            triVerify,
            triError,
            mobile: reportData && { pass: reportData.pass, warn: reportData.warn, fail: reportData.fail, overall: reportData.overall, checks: reportData.checks },
            profile,
            perf,
            diagnostics: vm.getDiagnostics(),
            renderedFrames: hud.renderedFrames,
            submitCount: hud.submitCount,
            hudText: document.getElementById('hud')?.textContent?.slice(0, 400),
        };
    }, options.perf === true);
    let shotBuf = null;
    let hudShot = null;

    if (options.hudScreenshot === true)
    {
        // HUD 全页截图必须在隐藏面板之前（保留 HUD/Diagnostics/控件）
        hudShot = await page.screenshot();
        writeFileSync(join(shotDir, `${name}-hud.png`), hudShot);
    }
    if (options.screenshot !== false)
    {
        await page.addStyleTag({ content: '.panel{display:none !important}' });
        shotBuf = await page.locator('#webgpu').screenshot();
        writeFileSync(join(shotDir, `${name}.png`), shotBuf);
    }
    const passed = !info.diagnostics?.validationErrors?.length
        && !info.diagnostics?.pageErrors?.length
        && !info.diagnostics?.consoleErrors?.length
        && !consoleErrors.length
        && !pageErrors.length
        && !validationErrors.length;
    const entry = {
        url,
        firstFrameMs,
        ready: true,
        shotStats: options.screenshot === false ? null : pngStats(shotBuf),
        ...info,
        errors: {
            consoleErrors: [...consoleErrors, ...(info.diagnostics?.consoleErrors ?? [])],
            pageErrors: [...pageErrors, ...(info.diagnostics?.pageErrors ?? [])],
            validationErrors: [...validationErrors, ...(info.diagnostics?.validationErrors ?? [])],
            requestFailed,
        },
        zeroErrors: passed,
    };

    report.cases[name] = entry;

    return { context, page, entry, shotBuf, hudShot };
}

// ---------------------------------------------------------------------------
// 1) 128 资产：Phase C 基线（PBR+阴影）/ FXAA / MSAA4 / IBL / SSAO / 共享阴影 / 全链路
// ---------------------------------------------------------------------------
const baseQuery = { asset: '../../virtual-mesh/citadel_128.vgm', vis: '0', baseline: '0', pbr: '1', shadows: '1' };
const base = await openCase('phasec-128-base', baseQuery, { perf: true, hudScreenshot: true });
const baseOk = base.entry.zeroErrors
    && base.entry.loadStats?.sourceTriangles === 196608
    && base.entry.stats?.material?.pbr === true
    && base.entry.stats?.shadow?.enabled === true
    && base.entry.stats?.shadow?.mode === 'self'
    && base.entry.phaseC?.antiAliasing === 'none'
    && base.entry.phaseC?.ibl === false
    && base.entry.phaseC?.ssao?.enabled === false
    && base.entry.stats?.indirectDispatch?.cullDispatch?.pass === true;

check('128 Phase C 基线（PBR+阴影，默认无抗锯齿/无 IBL/无 SSAO/自阴影/间接分发）0 error', baseOk,
    { phaseC: base.entry.phaseC, shadow: base.entry.stats?.shadow, indirect: base.entry.stats?.indirectDispatch, perf: base.entry.perf, errors: base.entry.errors });
report.metrics.base = { shot: base.entry.shotStats, perf: base.entry.perf };

const fxaa = await openCase('phasec-128-fxaa', { ...baseQuery, aa: 'fxaa' }, { perf: true });
const fxaaDiff = diffPng(base.shotBuf, fxaa.shotBuf);
const fxaaEdgeBase = edgeEnergy(base.shotBuf);
const fxaaEdgeOut = edgeEnergy(fxaa.shotBuf);

check('FXAA：HDR 后处理链内启用 + 0 error + 覆盖一致', fxaa.entry.zeroErrors
    && fxaa.entry.phaseC?.fxaa === true
    && fxaa.entry.phaseC?.antiAliasing === 'fxaa'
    && Math.abs((fxaa.entry.shotStats?.nonBgPixels ?? 0) - (base.entry.shotStats?.nonBgPixels ?? 0)) <= (std.nonBgTolerancePx ?? 400),
{ diff: fxaaDiff, edgeBase: fxaaEdgeBase, edgeFxaa: fxaaEdgeOut, perf: fxaa.entry.perf });
check('FXAA 边缘质量：高频边缘能量降低且强差异比例受控（不改变非边缘区域）', fxaaEdgeOut.strongEdgeMean <= fxaaEdgeBase.strongEdgeMean * (std.fxaa?.maxEdgeMeanRatio ?? 0.995)
    && fxaaDiff.strongDiffRatio <= (std.fxaa?.maxStrongDiffRatio ?? 0.02)
    && fxaaDiff.diffRatio <= (std.fxaa?.maxDiffRatio ?? 0.35),
{ base: fxaaEdgeBase, fxaa: fxaaEdgeOut, diff: fxaaDiff });
report.metrics.fxaa = { diff: fxaaDiff, edgeBase: fxaaEdgeBase, edgeOut: fxaaEdgeOut, perf: fxaa.entry.perf };
await fxaa.context.close();

const msaa = await openCase('phasec-128-msaa4', { ...baseQuery, aa: 'msaa4' }, { perf: true });
const msaaDiff = diffPng(base.shotBuf, msaa.shotBuf);
const msaaEdgeOut = edgeEnergy(msaa.shotBuf);

check('MSAA 4×：4× 颜色/深度附件 + resolve + phaseC.msaa 生效 + 0 error', msaa.entry.zeroErrors
    && msaa.entry.phaseC?.msaa?.enabled === true
    && msaa.entry.phaseC?.msaa?.sampleCount === 4
    && msaa.entry.memory?.qualityBytes?.msaaColor === viewportW * viewportH * 8 * 4
    && msaa.entry.memory?.qualityBytes?.msaaDepth === viewportW * viewportH * 4 * 4,
{ phaseC: msaa.entry.phaseC, qualityBytes: msaa.entry.memory?.qualityBytes, diff: msaaDiff });
check('MSAA 4× 边缘质量：覆盖一致（±容差）且强差异比例受控', Math.abs((msaa.entry.shotStats?.nonBgPixels ?? 0) - (base.entry.shotStats?.nonBgPixels ?? 0)) <= (std.nonBgTolerancePx ?? 400)
    && msaaDiff.strongDiffRatio <= (std.msaa4?.maxStrongDiffRatio ?? 0.02)
    && msaaDiff.diffRatio <= (std.msaa4?.maxDiffRatio ?? 0.35)
    && msaaEdgeOut.strongEdgeMean <= fxaaEdgeBase.strongEdgeMean * (std.msaa4?.maxEdgeMeanRatio ?? 1.0),
{ base: fxaaEdgeBase, msaa: msaaEdgeOut, diff: msaaDiff });
report.metrics.msaa4 = { diff: msaaDiff, edgeOut: msaaEdgeOut, perf: msaa.entry.perf };
await msaa.context.close();

const ibl = await openCase('phasec-128-ibl', { ...baseQuery, ibl: '1' }, { perf: true });
const iblDiff = diffPng(base.shotBuf, ibl.shotBuf);

check('SkyBox cubemap IBL：程序化 32²×6 cubemap 采样 + 覆盖一致 + 0 error', ibl.entry.zeroErrors
    && ibl.entry.phaseC?.ibl === true
    && ibl.entry.phaseC?.environmentCube?.external === false
    && ibl.entry.phaseC?.environmentCube?.faceSize === 32
    && ibl.entry.memory?.qualityBytes?.environmentCube === 32 * 32 * 6 * 4
    && Math.abs((ibl.entry.shotStats?.nonBgPixels ?? 0) - (base.entry.shotStats?.nonBgPixels ?? 0)) <= (std.nonBgTolerancePx ?? 400),
{ phaseC: ibl.entry.phaseC, diff: iblDiff, qualityBytes: ibl.entry.memory?.qualityBytes });
check('IBL 画质：环境反射/漫反射与解析半球有可见差异（强差异 > 0.5%）', iblDiff.strongDiffRatio > (std.ibl?.minStrongDiffRatio ?? 0.005),
{ diff: iblDiff });
report.metrics.ibl = { diff: iblDiff, perf: ibl.entry.perf };
await ibl.context.close();

const ssao = await openCase('phasec-128-ssao', { ...baseQuery, ssao: '1' }, { perf: true });
const ssaoDiff = diffPng(base.shotBuf, ssao.shotBuf);

check('深度 SSAO：12 方向深度邻域 AO 启用 + 半径尺度归一化 + 0 error', ssao.entry.zeroErrors
    && ssao.entry.phaseC?.ssao?.enabled === true
    && ssao.entry.phaseC?.ssao?.radiusWorld > 0
    && Math.abs((ssao.entry.shotStats?.nonBgPixels ?? 0) - (base.entry.shotStats?.nonBgPixels ?? 0)) <= (std.nonBgTolerancePx ?? 400),
{ phaseC: ssao.entry.phaseC, diff: ssaoDiff, perf: ssao.entry.perf });
check('SSAO 画质：接触/凹陷区域变暗（meanAbsDiff/变暗像素阈值）', ssaoDiff.meanAbsDiff >= (std.ssao?.minMeanAbsDiff ?? 0.02)
    && ssaoDiff.meanAbsDiff <= (std.ssao?.maxMeanAbsDiff ?? 12)
    && ssaoDiff.darkenedPixels >= (std.ssao?.minDarkenedPixels ?? 200),
{ diff: ssaoDiff });
// 尺度归一化：0.1×/1×/10× 下 AO 世界半径按模型尺度缩放，投影像素半径保持恒定
const ssaoScale = await ssao.page.evaluate(async () =>
{
    const vm = window.__vm;
    const out = {};

    for (const scale of [0.1, 1, 10])
    {
        vm.setScale(scale);
        vm.requestRender();
        await vm.waitIdle();
        const s = vm.getPhaseCState();
        const orbit = vm.getOrbit();

        out[scale] = { radiusWorld: s.ssao.radiusWorld, radiusPxRatio: s.ssao.radiusWorld / orbit.radius };
    }
    vm.setScale(1);

    return out;
});

check('SSAO 尺度归一化：0.1×/1×/10× 世界半径随 modelScale 等比、/相机距离保持恒定', ssaoScale['0.1'].radiusWorld < ssaoScale['1'].radiusWorld
    && ssaoScale['1'].radiusWorld < ssaoScale['10'].radiusWorld
    && Math.abs(ssaoScale['1'].radiusWorld / ssaoScale['0.1'].radiusWorld - 10) < 0.05
    && Math.abs(ssaoScale['10'].radiusWorld / ssaoScale['1'].radiusWorld - 10) < 0.05
    && Math.abs(ssaoScale['1'].radiusPxRatio - ssaoScale['10'].radiusPxRatio) / ssaoScale['1'].radiusPxRatio < 0.02,
ssaoScale);
report.metrics.ssao = { diff: ssaoDiff, scale: ssaoScale, perf: ssao.entry.perf };
await ssao.context.close();

const shared = await openCase('phasec-128-shared-shadow', { ...baseQuery, sharedshadow: '1' }, { perf: true });
const sharedDiff = diffPng(base.shotBuf, shared.shotBuf);

check('共享主场景阴影图：外部 DirectionalLight.shadowDepthTexture 接收+追加写入（depthLoadOp:load）+ 0 error', shared.entry.zeroErrors
    && shared.entry.stats?.shadow?.enabled === true
    && shared.entry.stats?.shadow?.mode === 'shared'
    && shared.entry.phaseC?.sharedShadow?.active === true
    && shared.entry.phaseC?.sharedShadow?.mode === 'shared'
    && shared.entry.phaseC?.sharedShadow?.writeIntoSharedMap === true
    && shared.entry.phaseC?.sharedShadow?.mapSize?.[0] === 1024
    && shared.entry.phaseC?.sharedShadow?.mapSize?.[1] === 1024,
{ shadow: shared.entry.stats?.shadow, phaseC: shared.entry.phaseC, errors: shared.entry.errors });
check('共享阴影画质：与自有自阴影存在可见差异（静态投影体投到虚拟几何/共享图偏置）+ 覆盖一致', sharedDiff.diffPixels >= (std.sharedShadow?.minDiffPixels ?? 100)
    && Math.abs((shared.entry.shotStats?.nonBgPixels ?? 0) - (base.entry.shotStats?.nonBgPixels ?? 0)) <= (std.nonBgTolerancePx ?? 1200),
{ diff: sharedDiff, sharedShot: shared.entry.shotStats, baseShot: base.entry.shotStats });
report.metrics.sharedShadow = { diff: sharedDiff, perf: shared.entry.perf };
await shared.context.close();

const allOn = await openCase('phasec-128-all', {
    ...baseQuery,
    tricull: '1',
    tricullpx: '0.25',
    aa: 'fxaa',
    ibl: '1',
    ssao: '1',
    sharedshadow: '1',
}, { perf: true, hudScreenshot: true });
const tri = allOn.entry.stats?.triCull;
const triV = allOn.entry.triVerify;

check('Phase C 全链路（PBR+阴影+共享阴影+IBL+FXAA+SSAO+逐三角形剔除）0 error + 状态自洽', allOn.entry.zeroErrors
    && allOn.entry.stats?.material?.pbr === true
    && allOn.entry.stats?.shadow?.mode === 'shared'
    && allOn.entry.phaseC?.fxaa === true
    && allOn.entry.phaseC?.ibl === true
    && allOn.entry.phaseC?.ssao?.enabled === true
    && allOn.entry.stats?.triCull?.enabled === true,
{ phaseC: allOn.entry.phaseC, shadow: allOn.entry.stats?.shadow, errors: allOn.entry.errors });
check('严格 compute dispatchWorkgroupsIndirect：簇 cull + 逐三角形 cull GPU 写出参数与 CPU 期望一致', allOn.entry.stats?.indirectDispatch?.cullDispatch?.pass === true
    && allOn.entry.stats?.indirectDispatch?.triDispatch?.pass === true
    && allOn.entry.stats?.indirectDispatch?.triDispatch?.actual?.[0] === Math.ceil((allOn.entry.stats?.selectedClustersSum ?? 0) / 64)
    && allOn.entry.stats?.indirectDispatch?.triDispatch?.actual?.[1] === 1
    && allOn.entry.stats?.indirectDispatch?.triDispatch?.actual?.[2] === 1,
{ indirect: allOn.entry.stats?.indirectDispatch, selected: allOn.entry.stats?.selectedClustersSum });
check('严格可见三角形压缩：GPU==CPU 参考（计数+记录集合 0 差异）+ overflow 0 + DrawIndirect 参数', triV?.pass === true
    && triV?.countsMatch === true
    && triV?.recordsMatch === true
    && triV?.missingCount === 0
    && triV?.extraCount === 0
    && triV?.indirectDispatch?.pass === true
    && tri?.overflow === 0
    && tri?.drawArgs?.[0] === 3
    && tri?.drawArgs?.[1] === tri?.storedTriangles,
{ verify: triV, tri });
report.metrics.allOn = { perf: allOn.entry.perf, triCull: tri, triVerify: triV, indirect: allOn.entry.stats?.indirectDispatch };

const mobileChecks = allOn.entry.mobile?.checks ?? [];
const phaseCIds = ['canvas-usage-conditional', 'phase-c-antialiasing', 'phase-c-ssao', 'phase-c-shared-shadow-ibl', 'indirect-dispatch'];

check('移动端/Android 兼容评估：20 项（Phase A 9 + Phase B 6 + Phase C 5）0 fail + Phase C 5 项齐全', allOn.entry.mobile?.fail === 0
    && mobileChecks.length === 20
    && phaseCIds.every((id) => mobileChecks.some((c) => c.id === id))
    && mobileChecks.find((c) => c.id === 'canvas-bgra8unorm-storage')?.status === 'pass'
    && mobileChecks.find((c) => c.id === 'canvas-usage-conditional')?.status === 'pass'
    && mobileChecks.find((c) => c.id === 'phase-c-shared-shadow-ibl')?.status === 'pass',
{ summary: { pass: allOn.entry.mobile?.pass, warn: allOn.entry.mobile?.warn, fail: allOn.entry.mobile?.fail }, phaseC: mobileChecks.filter((c) => phaseCIds.includes(c.id)) });
check('推荐画质档位（全链路 + Phase C 字段）', allOn.entry.profile?.name === 'high'
    && allOn.entry.profile?.antiAliasing === 'fxaa'
    && allOn.entry.profile?.ssao === true
    && allOn.entry.profile?.ibl === true,
allOn.entry.profile);
await base.context.close();
await allOn.context.close();

// 性能阈值（提交耗时 CPU 口径；FXAA/MSAA/SSAO/IBL 相对基线不得爆炸）
const perfBudget = std.perf ?? {};
const perfOk = (caseName) =>
{
    const p = report.metrics[caseName]?.perf;

    if (!p || !(p.submitP50 >= 0)) return false;
    if (perfBudget.maxSubmitP95Ms !== undefined && p.submitP95 > perfBudget.maxSubmitP95Ms) return false;

    return true;
};

check('性能预算：FXAA/MSAA4/IBL/SSAO/共享阴影/全链路提交耗时在阈值内', ['base', 'fxaa', 'msaa4', 'ibl', 'ssao', 'sharedShadow', 'allOn'].every(perfOk),
    { budget: perfBudget, metrics: Object.fromEntries(['base', 'fxaa', 'msaa4', 'ibl', 'ssao', 'sharedShadow', 'allOn'].map((k) => [k, report.metrics[k]?.perf])) });

// 无 WebGPU 回退（仍 0 error）
const noWebgpu = await openCase('phasec-128-nowebgpu', { asset: '../../virtual-mesh/citadel_128.vgm', 'no-webgpu': '1' }, { screenshot: false, settleMs: 100, skipFrames: true });
const noWebgpuState = await noWebgpu.page.evaluate(() => ({ status: document.getElementById('status')?.textContent, banner: document.getElementById('banner')?.style.display }));

check('回退：?no-webgpu=1 明确提示且 0 error（画布设置前即回退）', noWebgpu.entry.zeroErrors && /WebGPU/.test(noWebgpuState.status ?? '') && noWebgpuState.banner === 'block', noWebgpuState);
await noWebgpu.context.close();

// ---------------------------------------------------------------------------
// 2) 10M+ 大资产（citadel_1024.vgc 不入库；存在时按阈值验收，缺失如实 skipped）
// ---------------------------------------------------------------------------
if (wantBig)
{
    const bigUrl = new URL(bigAssetRel, baseUrl).toString();
    let bigAvailable;

    try
    {
        const res = await fetch(bigUrl, { method: 'GET', headers: { Range: 'bytes=0-127' } });

        bigAvailable = res.status === 200 || res.status === 206;
    }
    catch
    {
        bigAvailable = false;
    }

    if (!bigAvailable)
    {
        report.bigSkipped = `10M+ 资产不可用（${bigAssetRel}）：不入库，需本地放置 tools/vgm-offline 生成的 citadel_1024.vgc；已跳过`;
        log(`SKIP 10M+：${report.bigSkipped}`);
    }
    else
    {
        const bigQuery = {
            asset: bigAssetRel,
            vis: '0',
            baseline: '0',
            pbr: '1',
            shadows: '1',
            tricull: '1',
            tricullcap: '2000000',
            aa: 'fxaa',
            ibl: '1',
            ssao: '1',
            sharedshadow: '1',
        };
        const bigCase = await openCase('phasec-10m-all', bigQuery, { timeoutMs: 300000, settleMs: 1200, perf: true });
        const bls = bigCase.entry.loadStats;
        const bStats = bigCase.entry.stats;
        const bTri = bStats?.triCull;
        const bVerify = bigCase.entry.triVerify;
        const bTol = bigThresholds.gpuCpuTolerance ?? 16;
        const bTolOk = bVerify && Math.abs((bVerify.gpu?.visibleTriangles ?? 0) - (bVerify.cpu?.visibleTriangles ?? 0)) <= bTol
            && (bVerify.missingCount ?? 0) + (bVerify.extraCount ?? 0) <= bTol
            && bVerify.cpu?.inputTriangles === bVerify.gpu?.inputTriangles;

        check('10M+ 全链路（PBR+共享阴影+IBL+FXAA+SSAO+逐三角形剔除）：资产/状态/0 error/加载与显存预算', bigCase.entry.zeroErrors
            && bls?.sourceTriangles === 12582912
            && bls?.totalClusters === (bigThresholds.totalClusters ?? 226443)
            && bigCase.entry.phaseC?.fxaa === true
            && bigCase.entry.phaseC?.ibl === true
            && bigCase.entry.phaseC?.ssao?.enabled === true
            && bStats?.shadow?.mode === 'shared'
            && bigCase.entry.firstFrameMs <= (bigThresholds.maxLoadMs ?? 90000)
            && (bigCase.entry.memory?.deviceTotalMemory ?? 0) <= (bigThresholds.maxDeviceTotalBytes ?? 800 * 1024 * 1024),
        { tri: bls?.sourceTriangles, clusters: bls?.totalClusters, pages: bls?.totalPages, firstFrameMs: bigCase.entry.firstFrameMs, deviceTotalMB: +((bigCase.entry.memory?.deviceTotalMemory ?? 0) / 1024 / 1024).toFixed(1), phaseC: bigCase.entry.phaseC, shadow: bStats?.shadow, errors: bigCase.entry.errors });
        check('10M+ 严格 dispatchWorkgroupsIndirect：簇 cull + 逐三角形 cull GPU 参数一致', bStats?.indirectDispatch?.cullDispatch?.pass === true
            && bStats?.indirectDispatch?.triDispatch?.pass === true
            && bStats?.indirectDispatch?.triDispatch?.actual?.[0] === Math.ceil((bStats?.selectedClustersSum ?? 0) / 64),
        { indirect: bStats?.indirectDispatch, selected: bStats?.selectedClustersSum });
        check('10M+ 可见三角形压缩：GPU≈CPU 容差 + overflow 0 + DrawIndirect 参数', bTolOk === true
            && bTri?.overflow === 0
            && bTri?.drawArgs?.[0] === 3
            && bTri?.drawArgs?.[1] === bTri?.storedTriangles,
        {
            verify: bVerify && { strictPass: bVerify.pass, countsMatch: bVerify.countsMatch, recordsMatch: bVerify.recordsMatch, indirect: bVerify.indirectDispatch, missing: bVerify.missingCount, extra: bVerify.extraCount, gpuVisible: bVerify.gpu?.visibleTriangles, cpuVisible: bVerify.cpu?.visibleTriangles, tolerance: bTol },
            tri: bTri && { input: bTri.inputTriangles, visible: bTri.visibleTriangles, backface: bTri.culledBackface, small: bTri.culledSmall, overflow: bTri.overflow, drawArgs: bTri.drawArgs },
        });
        report.metrics.big = {
            firstFrameMs: bigCase.entry.firstFrameMs,
            loadStats: bls && { sourceTriangles: bls.sourceTriangles, totalClusters: bls.totalClusters, pages: bls.totalPages, assetBytes: bls.assetBytes, decodeMs: bls.decodeMs, unpackMs: bls.unpackMs },
            shots: bigCase.entry.shotStats,
            perf: bigCase.entry.perf,
            memoryMB: bigCase.entry.memory && { deviceTotal: +((bigCase.entry.memory.deviceTotalMemory ?? 0) / 1024 / 1024).toFixed(1), qualityBytes: bigCase.entry.memory.qualityBytes },
            triCull: bTri && { input: bTri.inputTriangles, visible: bTri.visibleTriangles, backface: bTri.culledBackface, small: bTri.culledSmall, overflow: bTri.overflow, cullRate: +bTri.cullRate.toFixed(5), drawArgs: bTri.drawArgs },
            indirect: bStats?.indirectDispatch,
            phaseC: bigCase.entry.phaseC,
            shadow: bStats?.shadow,
        };
        await bigCase.context.close();
    }
}
else
{
    report.bigSkipped = '未传 --big：10M+ 大资产（citadel_1024.vgc 不入库）默认跳过，按需本地复测';
    log(`SKIP 10M+：${report.bigSkipped}`);
}

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------
const passed = checks.filter((c) => c.pass).length;
const failed = checks.length - passed;

report.summary = { passed, failed, total: checks.length, zeroErrors: Object.values(report.cases).every((c) => c.zeroErrors) };
report.meta.finishedAt = new Date().toISOString();
writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 2));
writeFileSync(join(outDir, 'console.log'), `${consoleLogLines.join('\n')}\n`);
log(`RESULT: ${failed === 0 ? 'PASS' : 'FAIL'} (${passed}/${checks.length} checks)`);
log(`evidence: ${outDir}`);
await browser.close();
process.exit(failed === 0 ? 0 : 1);
