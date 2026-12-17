#!/usr/bin/env node
/**
 * 虚拟几何画质进阶 Phase B（#1061）自动验收脚本（Node 22 + Playwright + 本机 Chrome headless）。
 *
 * 覆盖：
 * - PBR 材质/贴图完整整合（#1060B VTC1 4 通道 → VTC1 解码 → 采样器 linear/mipmap + sRGB/linear）
 *   与默认 Lambert 基线对比（覆盖一致、画质差异指标）；
 * - 阴影贴图（1024² depth32float + PCF3×3 + 纹素归一化偏置）开/关画布差异与 0 error；
 * - HDR 后处理链（rgba16float → ACES/曝光/sRGB + 混合）：开/关画布逐像素一致（≤2/255 容差 0 强差异）；
 * - 逐三角形剔除 + DrawIndirect：GPU 统计 vs CPU 参考逐计数/逐记录一致；背面/退化剔除（阈值 0）画布 0 差异；
 *   微三角形阈值 0.25 px² 的画布差异比例；GPU 写出的 DrawIndirect 参数；
 * - 移动端/Android 兼容 15 项检查（含 BC 直传/回退、PBR、阴影、后处理、逐三角形剔除、画质档位）；
 * - 10M+ 大资产（citadel_1024.vgc，不入库；存在时自动验收，缺失则跳过并记录）：
 *   静态加载、遮挡开/关、PBR、阴影、逐三角形剔除对比与截图/指标；
 * - 全程 0 console error / 0 page error / 0 WebGPU validation error。
 *
 * 用法（无可见窗口；先启动 dev server）：
 *   npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3000
 *   node packages/feng3d/examples/src/renderer/virtualMeshQualityPhaseBVerify.mjs \
 *     --url http://127.0.0.1:3000/src/renderer/VirtualMeshDemo.html \
 *     --out ./vm-quality-phaseb-evidence --screenshots ./vm-quality-phaseb-evidence [--big]
 *
 * 默认资产：仓库自带 `citadel_128.vgm`（196,608 源三角形）；10M+ `citadel_1024.vgc`（62,818,296 B /
 * 12,582,912 源三角形，不入库）需本地放置于 `packages/feng3d/examples/resources/virtual-mesh/` 或由
 * `tools/vgm-offline` 生成；`--big` 时自动探测，不存在则记录 skipped 不失败。
 * 许可：本脚本为 feng3d 原创（MIT）。
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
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
const baseUrl = String(args.url || 'http://127.0.0.1:3000/src/renderer/VirtualMeshDemo.html');
const outDir = resolve(String(args.out || './vm-quality-phaseb-evidence'));
const shotDir = resolve(String(args.screenshots || outDir));
const viewportW = Number(args.width || 1440);
const viewportH = Number(args.height || 840);
const wantBig = args.big === true || args.big === '1';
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

function pngStats(buf)
{
    const png = PNG.sync.read(buf);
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
    const a = PNG.sync.read(aBuf);
    const b = PNG.sync.read(bBuf);
    const n = Math.min(a.data.length, b.data.length);
    let diffPixels = 0;
    let strongDiffPixels = 0;
    let maxDiff = 0;
    let sum = 0;

    for (let i = 0; i < n; i += 4)
    {
        const d = Math.abs(a.data[i] - b.data[i]) + Math.abs(a.data[i + 1] - b.data[i + 1]) + Math.abs(a.data[i + 2] - b.data[i + 2]);

        if (d > 0) diffPixels++;
        if (d > 24) strongDiffPixels++;
        if (d > maxDiff) maxDiff = d;
        sum += d;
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
        big: wantBig,
    },
    checks,
    cases: {},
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

    await page.goto(url, { waitUntil: 'load', timeout: 90000 });
    await page.waitForFunction(() =>
        window.__vm?.getHud?.().renderedFrames > 0
        || document.getElementById('banner')?.style.display === 'block', { timeout: options.timeoutMs || 60000 });
    const firstFrameMs = Date.now() - t0;
    if (!options.skipFrames)
    {
        await page.evaluate(async () =>
        {
            window.__vm.requestRender();
            await window.__vm.waitFrames(1);
            window.__vm.requestRender();
            await window.__vm.waitFrames(1);
            await window.__vm.waitIdle();
        });
    }
    await page.waitForTimeout(options.settleMs || 350);
    const info = await page.evaluate(async () =>
    {
        const vm = window.__vm;
        const hud = vm.getHud();
        const diag = vm.getDiagnostics();

        if (!hud.loadStats || !vm.getRuntime())
        {
            return {
                noRuntime: true,
                loadStats: null,
                stats: null,
                memory: null,
                pbr: vm.getPbrState(),
                triVerify: null,
                triError: '',
                mobile: null,
                profile: null,
                diagnostics: diag,
                renderedFrames: hud.renderedFrames,
                submitCount: hud.submitCount,
            };
        }
        const stats = await vm.readGpuStats();
        let triVerify = null;
        let triError = '';

        try
        {
            triVerify = await vm.verifyTriangleCulling();
        }
        catch (err)
        {
            triError = err instanceof Error ? err.message : String(err);
        }
        let reportData = null;

        try { reportData = vm.getMobileCompatReport(); }
        catch { /* ignore */ }
        let profile = null;

        try { profile = vm.getQualityProfile(); }
        catch { /* ignore */ }

        return {
            loadStats: hud.loadStats,
            stats,
            memory: hud.memoryStats,
            pbr: vm.getPbrState(),
            triVerify,
            triError,
            mobile: reportData && { pass: reportData.pass, warn: reportData.warn, fail: reportData.fail, overall: reportData.overall, checks: reportData.checks },
            profile,
            diagnostics: vm.getDiagnostics(),
            renderedFrames: hud.renderedFrames,
            submitCount: hud.submitCount,
        };
    });
    let shotBuf = null;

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
        shotStats: shotBuf ? pngStats(shotBuf) : null,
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

    return { context, page, entry, shotBuf };
}

// ---------------------------------------------------------------------------
// 1) 128 资产：基线 / PBR / 后处理 / 阴影 / 逐三角形剔除
// ---------------------------------------------------------------------------
const baseQuery = { asset: '../../virtual-mesh/citadel_128.vgm', vis: '0' };
const lambert = await openCase('phaseb-128-lambert', baseQuery);

check('128 基线（Lambert 无贴图）就绪且 0 error', lambert.entry.zeroErrors && lambert.entry.loadStats?.sourceTriangles === 196608,
    { tri: lambert.entry.loadStats?.sourceTriangles, errors: lambert.entry.errors });
await lambert.context.close();

const pbr = await openCase('phaseb-128-pbr', { ...baseQuery, pbr: '1' });

check('PBR 材质/贴图：4/4 VTC1 通道加载 + 材质参数 + 0 error', pbr.entry.zeroErrors
    && pbr.entry.pbr?.enabled === true
    && pbr.entry.pbr?.textures?.loaded === 4
    && pbr.entry.pbr?.textures?.bytes === 57600
    && pbr.entry.stats?.material?.pbr === true,
{ pbr: pbr.entry.pbr, material: pbr.entry.stats?.material, errors: pbr.entry.errors });
check('PBR 后处理链：HDR 目标 rgba16float + ACES 启用', pbr.entry.stats?.material?.postProcess === true
    && pbr.entry.stats?.material?.hdrTarget === true
    && pbr.entry.memory?.qualityBytes?.hdrTarget === viewportW * viewportH * 8,
{ material: pbr.entry.stats?.material, qualityBytes: pbr.entry.memory?.qualityBytes });
const pbrVsLambert = diffPng(lambert.shotBuf, pbr.shotBuf);

check('PBR vs Lambert：几何覆盖一致（nonBg 相同）且画质显著变化（强差异 > 1%）', pbr.entry.shotStats.nonBgPixels === lambert.entry.shotStats.nonBgPixels
    && pbrVsLambert.strongDiffRatio > 0.01,
{ lambert: lambert.entry.shotStats, pbr: pbr.entry.shotStats, diff: pbrVsLambert });

const pbrPostOff = await openCase('phaseb-128-pbr-postoff', { ...baseQuery, pbr: '1', post: '0' });

check('后处理开/关逐像素一致（maxDiff ≤ 2/255、强差异 0；rgba16float 量化）', pbrPostOff.entry.zeroErrors
    && diffPng(pbr.shotBuf, pbrPostOff.shotBuf).maxDiff <= 2
    && diffPng(pbr.shotBuf, pbrPostOff.shotBuf).strongDiffPixels === 0,
{ diff: diffPng(pbr.shotBuf, pbrPostOff.shotBuf) });
await pbrPostOff.context.close();

const shadow = await openCase('phaseb-128-pbr-shadow', { ...baseQuery, pbr: '1', shadows: '1' });
const shadowDiff = diffPng(pbr.shotBuf, shadow.shotBuf);

check('阴影贴图：1024² depth32float + PCF 启用 + 纹素归一化偏置 + 4 MiB 显存', shadow.entry.zeroErrors
    && shadow.entry.stats?.shadow?.enabled === true
    && shadow.entry.stats?.shadow?.mapSize === 1024
    && shadow.entry.stats?.shadow?.depthBias > 0
    && shadow.entry.stats?.shadow?.texelWorldSize > 0
    && shadow.entry.memory?.qualityBytes?.shadowMap === 1024 * 1024 * 4,
{ shadow: shadow.entry.stats?.shadow, qualityBytes: shadow.entry.memory?.qualityBytes });
check('阴影开/关画布差异可见（自阴影生效且几何覆盖不变）', shadowDiff.strongDiffPixels > 1000
    && shadow.entry.shotStats.nonBgPixels === pbr.entry.shotStats.nonBgPixels,
{ diff: shadowDiff, shadow: shadow.entry.shotStats, base: pbr.entry.shotStats });
await shadow.context.close();

const triCull = await openCase('phaseb-128-pbr-tricull', { ...baseQuery, pbr: '1', tricull: '1' });

check('逐三角形剔除：GPU 统计 vs CPU 参考计数一致 + 可见记录集合一致', triCull.entry.zeroErrors
    && triCull.entry.triVerify?.pass === true
    && triCull.entry.triVerify?.countsMatch === true
    && triCull.entry.triVerify?.recordsMatch === true
    && triCull.entry.triVerify?.missingCount === 0
    && triCull.entry.triVerify?.extraCount === 0,
{ verify: triCull.entry.triVerify, error: triCull.entry.triError });
const tri = triCull.entry.stats?.triCull;

check('逐三角形剔除统计：输入/背面/微三角/溢出 0 + DrawIndirect 参数 [3, visible, 0, 0]', tri
    && tri.inputTriangles === 88727
    && tri.culledBackface > 0
    && tri.culledSmall > 0
    && tri.visibleTriangles === tri.inputTriangles - tri.culledBackface - tri.culledDegenerate - tri.culledSmall - tri.keptNearClip
    && tri.overflow === 0
    && tri.drawArgs[0] === 3
    && tri.drawArgs[1] === tri.storedTriangles
    && tri.drawArgs[2] === 0
    && tri.drawArgs[3] === 0,
{ tri, qualityBytes: triCull.entry.memory?.qualityBytes });
const triDiff = diffPng(pbr.shotBuf, triCull.shotBuf);

check('逐三角形剔除（0.25 px² 微三角阈值）画布差异 < 0.1%（仅亚像素微三角）', triDiff.diffRatio < 0.001,
{ diff: triDiff, triCull: triCull.entry.shotStats, base: pbr.entry.shotStats });
await triCull.context.close();

const triCull0 = await openCase('phaseb-128-pbr-tricull-px0', { ...baseQuery, pbr: '1', tricull: '1', tricullpx: '0' });
const tri0Diff = diffPng(pbr.shotBuf, triCull0.shotBuf);

check('逐三角形剔除（阈值 0：仅背面/退化）画布与基线逐像素 0 差异（光栅化语义一致）', triCull0.entry.zeroErrors
    && triCull0.entry.triVerify?.pass === true
    && triCull0.entry.triVerify?.cpu?.culledSmall === 0
    && tri0Diff.diffPixels === 0,
{ diff: tri0Diff, cpu: triCull0.entry.triVerify?.cpu });
await triCull0.context.close();

// 组合场景：PBR + 阴影 + 后处理 + 逐三角形剔除全开（验收最小统一全链路 0 error + 移动端报告口径）
const allOn = await openCase('phaseb-128-pbr-shadow-tricull', { ...baseQuery, pbr: '1', shadows: '1', tricull: '1', tricullpx: '0' }, { screenshot: true });

check('组合场景（PBR + 阴影 + 后处理 + 逐三角形剔除）0 error + 阴影/剔除统计自洽', allOn.entry.zeroErrors
    && allOn.entry.stats?.material?.pbr === true
    && allOn.entry.stats?.shadow?.enabled === true
    && allOn.entry.stats?.triCull?.enabled === true
    && allOn.entry.triVerify?.pass === true,
{ shadow: allOn.entry.stats?.shadow, tri: allOn.entry.stats?.triCull, errors: allOn.entry.errors });
await allOn.context.close();

// 移动端/Android 兼容评估（桌面实测 20 项 = Phase A 9 + Phase B 6 + Phase C 5；使用全链路开启场景）
const mobileChecks = allOn.entry.mobile?.checks ?? [];
const phaseBIds = ['texture-compression-bc', 'pbr-texture-pipeline', 'shadow-map', 'postprocess-hdr', 'triangle-culling', 'mobile-quality-profile'];

check('移动端/Android 兼容评估：20 项（Phase A 9 + Phase B 6 + Phase C 5），0 fail，Phase B 6 项齐全', allOn.entry.mobile?.fail === 0
    && mobileChecks.length === 20
    && phaseBIds.every((id) => mobileChecks.some((c) => c.id === id))
    && mobileChecks.find((c) => c.id === 'pipeline-bypass')?.status === 'pass'
    && mobileChecks.find((c) => c.id === 'shadow-map')?.detail?.includes('已启用')
    && mobileChecks.find((c) => c.id === 'triangle-culling')?.detail?.includes('已启用'),
{ summary: { pass: allOn.entry.mobile?.pass, warn: allOn.entry.mobile?.warn, fail: allOn.entry.mobile?.fail }, checks: mobileChecks });
check('推荐画质档位（桌面实测 PBR+阴影+后处理+逐三角形剔除全开）', allOn.entry.profile?.name === 'high', allOn.entry.profile);
await pbr.context.close();

// 无 WebGPU 回退仍无错误
const noWebgpu = await openCase('phaseb-128-nowebgpu', { ...baseQuery, 'no-webgpu': '1' }, { screenshot: false, settleMs: 100, skipFrames: true });
const noWebgpuState = await noWebgpu.page.evaluate(() => ({
    status: document.getElementById('status')?.textContent,
    banner: document.getElementById('banner')?.style.display,
}));

check('回退：?no-webgpu=1 明确提示且 0 error', noWebgpu.entry.zeroErrors && /WebGPU/.test(noWebgpuState.status ?? '') && noWebgpuState.banner === 'block', noWebgpuState);
await noWebgpu.context.close();

// ---------------------------------------------------------------------------
// 2) 10M+ 大资产（citadel_1024.vgc 不入库；存在时验收，缺失如实 skipped）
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
        report.bigSkipped = `10M+ 资产不可用（${bigUrl}）：不入库，需本地按 tools/vgm-offline 生成/放置；已跳过`;
        log(`SKIP 10M+：${report.bigSkipped}`);
    }
    else
    {
        const bigQuery = { asset: bigAssetRel, vis: '0', baseline: '0' };
        const bigLambert = await openCase('phaseb-10m-lambert', bigQuery, { timeoutMs: 240000, settleMs: 700 });
        const bigLs = bigLambert.entry.loadStats;

        check('10M+ 资产就绪：12,582,912 源三角形 / 226,443 簇 / 11,708 页 / 0 error', bigLambert.entry.zeroErrors
            && bigLs?.sourceTriangles === 12582912
            && bigLs?.totalClusters === 226443
            && bigLs?.totalPages === 11708,
        { tri: bigLs?.sourceTriangles, clusters: bigLs?.totalClusters, pages: bigLs?.totalPages, assetBytes: bigLs?.assetBytes, firstFrameMs: bigLambert.entry.firstFrameMs, errors: bigLambert.entry.errors });
        await bigLambert.context.close();

        const bigPbr = await openCase('phaseb-10m-pbr', { ...bigQuery, pbr: '1' }, { timeoutMs: 240000, settleMs: 700 });
        const bigPbrDiff = diffPng(bigLambert.shotBuf, bigPbr.shotBuf);

        check('10M+ PBR：加载 4/4 贴图 + 几何覆盖一致 + 画质变化 + 0 error', bigPbr.entry.zeroErrors
            && bigPbr.entry.pbr?.textures?.loaded === 4
            && bigPbr.entry.shotStats.nonBgPixels === bigLambert.entry.shotStats.nonBgPixels
            && bigPbrDiff.strongDiffRatio > 0.01,
        { pbr: bigPbr.entry.pbr, lambert: bigLambert.entry.shotStats, pbrShot: bigPbr.entry.shotStats, diff: bigPbrDiff });
        await bigPbr.context.close();

        const bigShadow = await openCase('phaseb-10m-pbr-shadow', { ...bigQuery, pbr: '1', shadows: '1' }, { timeoutMs: 240000, settleMs: 700 });
        const bigShadowDiff = diffPng(bigPbr.shotBuf, bigShadow.shotBuf);

        check('10M+ 阴影：1024² 阴影贴图开 + 画布差异可见 + 0 error', bigShadow.entry.zeroErrors
            && bigShadow.entry.stats?.shadow?.enabled === true
            && bigShadowDiff.strongDiffPixels > 1000,
        { shadow: bigShadow.entry.stats?.shadow, diff: bigShadowDiff });
        await bigShadow.context.close();

        const bigNoOcc = await openCase('phaseb-10m-pbr-noocclusion', { ...bigQuery, pbr: '1', occlusion: '0' }, { timeoutMs: 240000, settleMs: 700 });
        const bigOccDiff = diffPng(bigPbr.shotBuf, bigNoOcc.shotBuf);

        // 10M+ 资产上 f32 深度预通道(less-equal)与无预通道(less)的共面/边缘深度相等片元允许 ≤4 px 舍入/tie-break 差异
        check('10M+ 遮挡剔除（Hi-Z 两阶段）开/关：选中簇减少且画布无漏画（差异 ≤4 px / <0.001%）+ 0 error', bigNoOcc.entry.zeroErrors
            && bigPbr.entry.stats?.occlusion?.occlusionCulled > 0
            && bigNoOcc.entry.stats?.selectedClustersSum === bigPbr.entry.stats?.selectedClustersSum + bigPbr.entry.stats?.occlusion?.occlusionCulled
            && bigOccDiff.diffPixels <= 4
            && bigOccDiff.diffRatio <= 0.00001
            && bigOccDiff.meanAbsDiff < 0.01,
        {
            on: { selected: bigPbr.entry.stats?.selectedClustersSum, visibleTriangles: bigPbr.entry.stats?.visibleTriangles, occlusion: bigPbr.entry.stats?.occlusion },
            off: { selected: bigNoOcc.entry.stats?.selectedClustersSum, visibleTriangles: bigNoOcc.entry.stats?.visibleTriangles },
            diff: bigOccDiff,
        });
        await bigNoOcc.context.close();

        const bigTri = await openCase('phaseb-10m-pbr-tricull', { ...bigQuery, pbr: '1', tricull: '1', tricullcap: '2000000' }, { timeoutMs: 240000, settleMs: 700 });
        const bigTriDiff = diffPng(bigPbr.shotBuf, bigTri.shotBuf);
        const bt = bigTri.entry.stats?.triCull;

        // 10M+（1,017,816 三角形）上 GPU f32 vs CPU f64 在背面面积≈0 / 像素面积≈0.25 阈值边界存在个位数分类差；
        // 允许可见三角形差 ≤16（<0.002%）且记录对称差 ≤16；128 资产上保持严格 0 差异检查
        const tv = bigTri.entry.triVerify;
        const toleranceOk = tv && Math.abs((tv.gpu?.visibleTriangles ?? 0) - (tv.cpu?.visibleTriangles ?? 0)) <= 16
            && (tv.missingCount ?? 0) + (tv.extraCount ?? 0) <= 16
            && (tv.cpu?.inputTriangles === tv.gpu?.inputTriangles);

        check('10M+ 逐三角形剔除：GPU≈CPU 参考（阈值边界个位数舍入差 ≤16）+ overflow 0 + DrawIndirect 参数 + 画布差异记录', bigTri.entry.zeroErrors
            && toleranceOk
            && bt?.overflow === 0
            && bt?.drawArgs?.[0] === 3
            && bt?.drawArgs?.[1] === bt?.storedTriangles,
        {
            verify: tv && {
                strictPass: tv.pass,
                gpu: { visible: tv.gpu?.visibleTriangles, backface: tv.gpu?.culledBackface, degenerate: tv.gpu?.culledDegenerate, small: tv.gpu?.culledSmall },
                cpu: { visible: tv.cpu?.visibleTriangles, backface: tv.cpu?.culledBackface, degenerate: tv.cpu?.culledDegenerate, small: tv.cpu?.culledSmall },
                missing: tv.missingCount,
                extra: tv.extraCount,
                toleranceOk,
            },
            tri: bt,
            diff: bigTriDiff,
        });
        await bigTri.context.close();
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
