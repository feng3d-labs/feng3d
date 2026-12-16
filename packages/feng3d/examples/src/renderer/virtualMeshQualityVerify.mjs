#!/usr/bin/env node
/**
 * 虚拟几何画质进阶 Phase A（#1061）自动验收脚本（Node 22 + Playwright + 本机 Chrome headless）。
 *
 * 覆盖：Hi-Z 两阶段遮挡剔除 + 二次补洞（GPU 回读 vs CPU 参考，多视角一致性）、关闭遮挡剔除回退与
 * 漏画/画质对比（visibility buffer 逐像素 & 画布像素 diff）、Visibility Buffer r32uint 写入/读回、
 * 8×8 tile 分类与延迟材质解析（CPU 参考逐像素对比、空/边界 tile 清零）、调试模式截图与量化数据
 * （culled/overdraw/tile/Hi-Z mip）、小物体尺度 0.1×/1×/10×、移动端兼容评估、静止 60 rAF 提交测试、
 * 无 WebGPU/缺资产回退。
 *
 * 用法（先启动 feng3d examples dev server，无可见窗口）：
 *   npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3000
 *   node packages/feng3d/examples/src/renderer/virtualMeshQualityVerify.mjs \
 *     --url http://127.0.0.1:3000/src/renderer/VirtualMeshDemo.html \
 *     --out ./vm-quality-evidence --screenshots ./vm-quality-evidence
 *
 * 默认资产使用仓库自带 `/virtual-mesh/citadel_128.vgm`（196,608 tri / 3,520 簇），干净 clone 可直接复现；
 * 10M+ 资产（`citadel_1024.vgm`，154 MB）不入库，可用 `--asset /virtual-mesh/citadel_1024.vgm` 复测。
 *
 * 许可：本脚本为 feng3d 原创（MIT）。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const { PNG } = require('pngjs');

const __dirname = dirname(fileURLToPath(import.meta.url));
void __dirname;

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
const outDir = resolve(String(args.out || './vm-quality-evidence'));
const shotDir = resolve(String(args.screenshots || outDir));
const asset = String(args.asset || '/virtual-mesh/citadel_128.vgm');
const viewportW = Number(args.width || 1440);
const viewportH = Number(args.height || 840);
const chromeCandidates = [
    args.chrome,
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
].filter(Boolean);
import { existsSync } from 'node:fs';
const chromePath = chromeCandidates.find((p) => existsSync(p));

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
function check(name, pass, detail)
{
    checks.push({ name, pass: !!pass, detail: detail === undefined ? null : detail });
    log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? ` :: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
}

function expectedHizMips(w, h)
{
    let count = 1;

    while (w > 1 || h > 1)
    {
        w = Math.ceil(w / 2);
        h = Math.ceil(h / 2);
        count++;
    }

    return count;
}

function withQuery(url, extra)
{
    const u = new URL(url);

    for (const [k, v] of Object.entries(extra)) u.searchParams.set(k, String(v));

    return u.toString();
}

function canvasStats(buf)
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
        mean: +(sum / (png.data.length / 4) / 3).toFixed(2),
    };
}

function imageDiff(bufA, bufB)
{
    const a = PNG.sync.read(bufA);
    const b = PNG.sync.read(bufB);

    if (a.width !== b.width || a.height !== b.height) return { error: 'size-mismatch', a: [a.width, a.height], b: [b.width, b.height] };
    let diffPixels = 0;
    let strongDiffPixels = 0;
    let maxDiff = 0;
    let sumDiff = 0;
    const channels = 3;

    for (let i = 0; i < a.data.length; i += 4)
    {
        let d = 0;

        for (let c = 0; c < channels; c++)
        {
            const v = Math.abs(a.data[i + c] - b.data[i + c]);

            if (v > d) d = v;
            sumDiff += v;
        }
        if (d > 0) diffPixels++;
        if (d > 16) strongDiffPixels++;
        if (d > maxDiff) maxDiff = d;
    }
    const pixels = a.width * a.height;

    return {
        pixels,
        diffPixels,
        diffRatio: +(diffPixels / pixels).toFixed(4),
        strongDiffPixels,
        strongDiffRatio: +(strongDiffPixels / pixels).toFixed(4),
        maxDiff,
        meanAbsDiff: +(sumDiff / (pixels * channels)).toFixed(6),
    };
}

async function renderFrame(page)
{
    await page.evaluate(async () =>
    {
        window.__vm.requestRender();
        await window.__vm.waitFrames(1);
    });
    await page.evaluate(() => window.__vm.waitIdle());
}

async function renderFrames(page, count)
{
    for (let i = 0; i < count; i++) await renderFrame(page);
}

/** 截取纯画布（隐藏 HUD/控制面板等 HTML overlay，仅保留 WebGPU canvas 像素）。 */
async function captureCanvas(page, file)
{
    await page.evaluate(() =>
    {
        window.__vmQualityHidden = [];

        document.querySelectorAll('.panel').forEach((el) =>
        {
            window.__vmQualityHidden.push([el, el.style.visibility]);
            el.style.visibility = 'hidden';
        });
    });
    const shot = await page.locator('#webgpu').screenshot(file ? { path: file } : {});
    await page.evaluate(() =>
    {
        for (const [el, vis] of window.__vmQualityHidden) el.style.visibility = vis;
        delete window.__vmQualityHidden;
    });

    return shot;
}

const browser = await chromium.launch({
    headless: true,
    ...(chromePath ? { executablePath: chromePath } : { channel: 'chrome' }),
    args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan,WebGPU', '--ignore-gpu-blocklist', '--disable-gpu-sandbox'],
});
const context = await browser.newContext({ viewport: { width: viewportW, height: viewportH } });
const page = await context.newPage();
const consoleErrors = [];
const pageErrors = [];
const consoleWarnings = [];

page.on('console', (msg) =>
{
    if (msg.type() === 'error') consoleErrors.push(msg.text());
    else if (msg.type() === 'warning') consoleWarnings.push(msg.text());
});
page.on('pageerror', (err) => pageErrors.push(String(err)));

const report = {
    meta: {
        issue: '#1061 Phase A',
        asset,
        url: withQuery(baseUrl, { asset }),
        viewport: [viewportW, viewportH],
        browserVersion: browser.version(),
        chrome: chromePath || 'playwright-channel:chrome',
        node: process.version,
        startedAt: new Date().toISOString(),
        headless: true,
    },
    checks,
    data: {},
};

try
{
    const url = withQuery(baseUrl, { asset });
    log('[step] 打开示例页', url);
    await page.goto(url, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__vm && window.__vm.isReady && window.__vm.isReady(), null, { timeout: 120000 });
    await page.evaluate(() => window.__vm.waitIdle());

    const info = await page.evaluate(() => {
        const vm = window.__vm;
        const r = vm.getRuntime();

        return {
            info: vm.getInfo(),
            diag: vm.getDiagnostics(),
            loadStats: vm.getHud().loadStats,
            gpuStats: vm.getHud().gpuStats,
            memory: vm.getHud().memoryStats,
        };
    });

    report.meta.adapter = info.info.adapterInfo;
    report.meta.adapterFeatures = info.info.adapterFeatures;
    report.meta.deviceFeatures = info.info.deviceFeatures;
    report.meta.deviceLimits = info.info.deviceLimits;
    report.meta.canvas = info.info.canvas;
    report.meta.loadStats = info.loadStats;
    log('[info] adapter=', info.info.adapterInfo, 'canvas=', JSON.stringify(info.info.canvas));

    check('页面就绪（虚拟几何运行时初始化成功、非回退）', await page.evaluate(() => window.__vm.isReady() && !window.__vm.isFallback()));
    check('初始 console/page/validation error 均为 0', info.diag.consoleErrors.length === 0 && info.diag.pageErrors.length === 0 && info.diag.validationErrors.length === 0, info.diag.validationErrors.slice(0, 3));

    // ------------------------------------------------------------------
    // 1) 多视角：Hi-Z 两阶段遮挡剔除 + CPU 参考（回读 Hi-Z 与计数一致）
    // ------------------------------------------------------------------
    const poses = [
        { id: 'default', view: 'default' },
        { id: 'near', view: 'near' },
        { id: 'mid', view: 'mid' },
        { id: 'far', view: 'far' },
    ];
    const poseRows = [];

    for (const pose of poses)
    {
        await page.evaluate(async (view) =>
        {
            window.__vm.setView(view);
            await window.__vm.waitFrames(1);
            window.__vm.requestRender();
            await window.__vm.waitFrames(1);
            await window.__vm.waitIdle();
        }, pose.view);
        await renderFrame(page);
        const stats = await page.evaluate(async () => await window.__vm.readGpuStats());
        const verify = await page.evaluate(async () => await window.__vm.verifyCpuReference());

        report.data[`verify-${pose.id}`] = verify;
        poseRows.push({
            pose: pose.id,
            selectedClusters: stats.selectedClustersSum,
            visibleTriangles: stats.visibleTriangles,
            bucketCounts: stats.bucketCounts,
            cullRate: stats.cullRate,
            phase1Occluded: stats.occlusion.phase1Occluded,
            phase2Rescued: stats.occlusion.phase2Rescued,
            occlusionCulled: stats.occlusion.occlusionCulled,
            hizApplied: stats.occlusion.hizApplied,
            hiz: stats.hiz,
            visibility: stats.visibility,
            overdraw: stats.overdraw,
            cpuVerifyPass: verify.pass,
        });
        const occ = verify.occlusion;

        check(`[${pose.id}] CPU 参考（两阶段遮挡）与 GPU 回读完全一致`, verify.pass && verify.missing === 0 && verify.extra === 0 && verify.bucketCountMismatch === 0 && verify.parentChildConflicts === 0,
            occ ? `gpu=${verify.gpuSelected} cpu=${verify.cpuSelected} 阶段一 ${occ.phase1.cpuOccluded}/${occ.phase1.gpuOccluded} 补洞 ${occ.phase2.cpuRescued}/${occ.phase2.gpuRescued} 最终剔除 ${occ.phase2.cpuOccluded}/${occ.phase2.gpuOccluded}` : 'no occlusion payload');
        check(`[${pose.id}] 两阶段计数与父/子/视锥/背面剔除自洽`, occ && stats.occlusion.phase1Occluded === occ.phase1.gpuOccluded && stats.occlusion.phase2Occluded === occ.phase2.gpuOccluded && stats.occlusion.phase2Rescued === occ.phase2.gpuRescued && stats.occlusion.phase1Occluded === stats.occlusion.phase2Occluded + stats.occlusion.phase2Rescued,
            `phase1=${stats.occlusion.phase1Occluded}, rescued=${stats.occlusion.phase2Rescued}, final=${stats.occlusion.occlusionCulled}`);
        check(`[${pose.id}] Hi-Z 金字塔已构建（尺寸/级数）`, stats.hiz && stats.hiz.width === viewportW && stats.hiz.height === viewportH && stats.hiz.mipCount === expectedHizMips(viewportW, viewportH), stats.hiz);
        check(`[${pose.id}] Visibility Buffer / 8×8 tile 数据有效`, stats.visibility && stats.visibility.enabled && stats.visibility.coveredPixels > 0 && stats.visibility.tilesX === Math.ceil(viewportW / 8) && stats.visibility.tilesY === Math.ceil(viewportH / 8),
            stats.visibility ? `tiles ${stats.visibility.nonEmptyTiles}/${stats.visibility.tilesX * stats.visibility.tilesY}, covered ${stats.visibility.coveredPixels}` : null);
        const hizCheck = await page.evaluate(async () => await window.__vm.verifyHizConsistency());

        check(`[${pose.id}] Hi-Z 金字塔单调性（父级 ≥ 子级，prev/cur 一致）`, hizCheck.pass, hizCheck.curHiz);
    }
    report.data.poses = poseRows;
    log('[table] poses', JSON.stringify(poseRows.map((r) => ({ pose: r.pose, sel: r.selectedClusters, tri: r.visibleTriangles, p1: r.phase1Occluded, rescued: r.phase2Rescued, culled: r.occlusionCulled, hizApplied: r.hizApplied }))));

    // 第 2 个视角帧确认 hizApplied = true（预热后）
    check('遮挡剔除预热后阶段一实际应用（hizApplied=true）', poseRows.some((r) => r.hizApplied), poseRows.map((r) => [r.pose, r.hizApplied]));

    // ------------------------------------------------------------------
    // 2) 遮挡剔除 on/off 画质对比与漏画检查（同视角、visibility buffer 逐像素 + 画布截图）
    // ------------------------------------------------------------------
    await page.evaluate(async () =>
    {
        window.__vm.setView('mid');
        window.__vm.waitFrames(1);
        window.__vm.requestRender();
        await window.__vm.waitFrames(1);
        await window.__vm.waitIdle();
    });
    await renderFrames(page, 2);
    await page.evaluate(() => window.__vm.setDebugMode('shaded'));
    await renderFrame(page);
    const onCanvas = await captureCanvas(page, join(shotDir, '1061-canvas-occlusion-on.png'));
    const visOn = await page.evaluate(async () =>
    {
        const r = await window.__vm.getRuntime().readVisibilityBuffer();
        const s = await window.__vm.readGpuStats();

        return { vis: Array.from(r.visBuffer), stats: s };
    });
    const verifyOn = await page.evaluate(async () => await window.__vm.verifyCpuReference());

    await page.evaluate(async () =>
    {
        window.__vm.setOcclusion(false);
        window.__vm.requestRender();
        await window.__vm.waitFrames(1);
        await window.__vm.waitIdle();
    });
    const offCanvas = await captureCanvas(page, join(shotDir, '1061-canvas-occlusion-off.png'));
    const visOff = await page.evaluate(async () =>
    {
        const r = await window.__vm.getRuntime().readVisibilityBuffer();
        const s = await window.__vm.readGpuStats();

        return { vis: Array.from(r.visBuffer), stats: s };
    });
    const verifyOff = await page.evaluate(async () => await window.__vm.verifyCpuReference());
    let visDiff = 0;
    let onCovered = 0;
    let offCovered = 0;

    for (let i = 0; i < visOn.vis.length; i++)
    {
        if (visOn.vis[i] !== visOff.vis[i]) visDiff++;
        if (visOn.vis[i] !== 0) onCovered++;
        if (visOff.vis[i] !== 0) offCovered++;
    }
    const canvasDiff = imageDiff(onCanvas, offCanvas);

    report.data.occlusionCompare = {
        on: { stats: visOn.stats, canvas: canvasStats(onCanvas), verifyPass: verifyOn.pass },
        off: { stats: visOff.stats, canvas: canvasStats(offCanvas), verifyPass: verifyOff.pass },
        visibilityBufferDiffPixels: visDiff,
        onCoveredPixels: onCovered,
        offCoveredPixels: offCovered,
        canvasDiff,
        selectedOn: visOn.stats.selectedClustersSum,
        selectedOff: visOff.stats.selectedClustersSum,
        occlusionCulled: visOn.stats.occlusion.occlusionCulled,
    };
    check('关闭遮挡剔除后行为与基线一致（CPU 参考基线校验通过、无 occlusion 载荷）', verifyOff.pass && !verifyOff.occlusion && verifyOff.missing === 0 && verifyOff.extra === 0, `gpu=${verifyOff.gpuSelected}, cpu=${verifyOff.cpuSelected}`);
    check('遮挡剔除开启/关闭：visibility buffer 逐像素一致（漏画=0、过绘差异=0）', visDiff === 0 && onCovered === offCovered && onCovered > 0, { visDiff, onCovered, offCovered });
    check('遮挡剔除开启/关闭：画布截图逐像素一致（画质无差异）', canvasDiff.diffPixels === 0 && canvasDiff.maxDiff === 0, canvasDiff);
    check('遮挡剔除开启：最终选中簇数减少 = 最终遮挡剔除簇数（无多剔除/漏选）', visOn.stats.selectedClustersSum === visOff.stats.selectedClustersSum - visOn.stats.occlusion.occlusionCulled && visOn.stats.occlusion.occlusionCulled >= 0,
        `on=${visOn.stats.selectedClustersSum}, off=${visOff.stats.selectedClustersSum}, culled=${visOn.stats.occlusion.occlusionCulled}`);

    // 恢复开启
    await page.evaluate(async () =>
    {
        window.__vm.setOcclusion(true);
        window.__vm.requestRender();
        await window.__vm.waitFrames(1);
        window.__vm.requestRender();
        await window.__vm.waitFrames(1);
        await window.__vm.waitIdle();
    });

    // ------------------------------------------------------------------
    // 3) Visibility Buffer / tile 分类 / 延迟解析 CPU-GPU 校验
    // ------------------------------------------------------------------
    await renderFrame(page);
    const visVerify = await page.evaluate(async () => await window.__vm.verifyVisibilityReference());

    report.data.visibilityVerify = visVerify;
    check('VisBuffer/tile 分类/延迟解析校验通过（分类逐字一致 + 解析逐像素容差内 + 清零像素全 0）', visVerify.pass && visVerify.classificationMatch && visVerify.tileWordMismatches === 0 && visVerify.resolved.mismatchPixels === 0 && visVerify.resolved.zeroMismatchPixels === 0 && visVerify.resolved.comparedPixels > 0,
        { cls: visVerify.classificationMatch, twm: visVerify.tileWordMismatches, compared: visVerify.resolved.comparedPixels, mismatch: visVerify.resolved.mismatchPixels, zeroMismatch: visVerify.resolved.zeroMismatchPixels, maxAbsDiff: visVerify.resolved.maxAbsDiffOverall });
    const statsMid = await page.evaluate(async () => await window.__vm.readGpuStats());

    check('Visibility Buffer tile 统计：存在空 tile / 部分 / 全覆盖且 covered + empty = 像素总数', statsMid.visibility && statsMid.visibility.emptyTiles > 0 && statsMid.visibility.partialTiles > 0 && statsMid.visibility.fullTiles > 0
        && statsMid.visibility.coveredPixels > 0 && statsMid.visibility.coveredPixels + statsMid.visibility.emptyPixels === viewportW * viewportH, statsMid.visibility);
    check('Overdraw 统计：vis pass 片元调用数 ≥ covered 像素（overdrawOfCovered ≥ 1）', statsMid.overdraw.fragmentInvocations >= statsMid.overdraw.coveredPixels && statsMid.overdraw.overdrawOfCovered >= 1, statsMid.overdraw);

    // 边界 tile 清零（视口非 8 倍数：1430×830 → padded 1432×832）
    await page.setViewportSize({ width: 1430, height: 830 });
    await page.evaluate(async () =>
    {
        window.__vm.requestRender();
        await window.__vm.waitFrames(1);
        window.__vm.requestRender();
        await window.__vm.waitFrames(1);
        await window.__vm.waitIdle();
    });
    const boundary = await page.evaluate(async () =>
    {
        const stats = await window.__vm.readGpuStats();
        const verify = await window.__vm.verifyVisibilityReference();
        const cpu = await window.__vm.verifyCpuReference();

        return { stats, verify, cpu };
    });

    report.data.boundaryTiles = {
        visibility: boundary.stats.visibility,
        verify: { pass: boundary.verify.pass, zeroMismatchPixels: boundary.verify.resolved.zeroMismatchPixels, mismatchPixels: boundary.verify.resolved.mismatchPixels, classificationMatch: boundary.verify.classificationMatch },
    };
    check('边界 tile（1430×830 非 8 倍数）：padded 1432×832、boundaryTiles>0 且空/边界像素清零', boundary.stats.visibility && boundary.stats.visibility.boundaryTiles > 0 && boundary.stats.visibility.paddedWidth === 1432 && boundary.stats.visibility.paddedHeight === 832
        && boundary.verify.pass && boundary.verify.resolved.zeroMismatchPixels === 0 && boundary.verify.resolved.mismatchPixels === 0, report.data.boundaryTiles);
    check('视口尺寸变化后 Hi-Z 与两阶段遮挡仍与 CPU 参考一致', boundary.cpu.pass && boundary.cpu.occlusion && boundary.cpu.occlusion.pass, `gpu=${boundary.cpu.gpuSelected}, cpu=${boundary.cpu.cpuSelected}`);
    await page.setViewportSize({ width: viewportW, height: viewportH });
    await page.evaluate(async () =>
    {
        window.__vm.requestRender();
        await window.__vm.waitFrames(1);
        window.__vm.requestRender();
        await window.__vm.waitFrames(1);
        await window.__vm.waitIdle();
    });

    // ------------------------------------------------------------------
    // 4) 小物体尺度 0.1× / 1× / 10×（归一化视角，结果应完全一致）
    // ------------------------------------------------------------------
    const scaleRows = [];

    for (const scale of [0.1, 1, 10])
    {
        await page.evaluate(async (s) =>
        {
            window.__vm.setScale(s);
            window.__vm.setView('default');
            await window.__vm.waitFrames(1);
            window.__vm.requestRender();
            await window.__vm.waitFrames(1);
            window.__vm.requestRender();
            await window.__vm.waitFrames(1);
            await window.__vm.waitIdle();
        }, scale);
        const stats = await page.evaluate(async () => await window.__vm.readGpuStats());
        const verify = await page.evaluate(async () => await window.__vm.verifyCpuReference());
        const shot = await page.screenshot({ path: join(shotDir, `1061-scale-${String(scale).replace('.', '_')}.png`) });

        scaleRows.push({
            scale,
            selectedClusters: stats.selectedClustersSum,
            visibleTriangles: stats.visibleTriangles,
            bucketCounts: stats.bucketCounts,
            occlusionCulled: stats.occlusion.occlusionCulled,
            phase1Occluded: stats.occlusion.phase1Occluded,
            verifyPass: verify.pass,
            canvas: canvasStats(shot),
        });
        check(`小物体尺度 ${scale}×：两阶段遮挡 CPU 参考一致`, verify.pass && verify.missing === 0 && verify.extra === 0, `gpu=${verify.gpuSelected}, cpu=${verify.cpuSelected}`);
    }
    report.data.scales = scaleRows;
    const baseRow = scaleRows.find((r) => r.scale === 1);

    // 尺度不变量：同一归一化视角下选择应一致（f32 在阈值边界 ±1 簇舍入差允许 ≤2 簇 / ≤1%）
    // 同时每个尺度都要求 GPU 结果与 CPU 参考逐簇一致（上面已断言）。
    check('小物体尺度 0.1×/1×/10×：选中簇/绘制三角形/4 桶一致（阈值边界 f32 舍入容忍 ≤2 簇/≤1%）',
        scaleRows.every((r) => Math.abs(r.selectedClusters - baseRow.selectedClusters) <= 2
            && Math.abs(r.visibleTriangles - baseRow.visibleTriangles) <= Math.max(10, baseRow.visibleTriangles * 0.01)
            && r.bucketCounts.every((c, i) => Math.abs(c - baseRow.bucketCounts[i]) <= 2)),
        scaleRows.map((r) => ({ scale: r.scale, sel: r.selectedClusters, tri: r.visibleTriangles, buckets: r.bucketCounts })));
    check('小物体尺度 1× 与 10×：选中簇/绘制三角形/4 桶完全一致（归一化投影严格尺度不变）',
        scaleRows.filter((r) => r.scale === 1 || r.scale === 10).every((r) => r.selectedClusters === baseRow.selectedClusters
            && r.visibleTriangles === baseRow.visibleTriangles && JSON.stringify(r.bucketCounts) === JSON.stringify(baseRow.bucketCounts)),
        scaleRows.filter((r) => r.scale === 1 || r.scale === 10).map((r) => ({ scale: r.scale, sel: r.selectedClusters, buckets: r.bucketCounts })));

    // ------------------------------------------------------------------
    // 5) 调试模式与截图（遮挡着色/补洞回选、Hi-Z、VisBuffer、Tile、对照静态基线）
    // ------------------------------------------------------------------
    await page.evaluate(async () =>
    {
        window.__vm.setScale(1);
        window.__vm.setView('default');
        await window.__vm.waitFrames(1);
        window.__vm.requestRender();
        await window.__vm.waitFrames(1);
        await window.__vm.waitIdle();
    });
    const shots = [];

    for (const mode of ['shaded', 'hiz', 'visbuffer', 'tiles'])
    {
        await page.evaluate(async (m) =>
        {
            window.__vm.setDebugMode(m);
            window.__vm.requestRender();
            await window.__vm.waitFrames(1);
            await window.__vm.waitIdle();
        }, mode);
        const file = `1061-debug-${mode}.png`;
        const full = await page.screenshot({ path: join(shotDir, file) });
        const canvasShot = await captureCanvas(page, join(shotDir, `1061-canvas-${mode}.png`));
        const st = canvasStats(canvasShot);

        shots.push({ mode, file, canvas: st });
        check(`调试模式 ${mode} 渲染有效（画布非背景像素 > 1%）`, mode === 'hiz' ? st.nonBgRatio > 0.01 : st.brightRatio > 0.01, st);
    }

    // 遮挡剔除调试着色：离散大视角跳变帧 → 阶段一按上一帧 Hi-Z 剔除、阶段二补洞回选（橙色可见）
    await page.evaluate(async () =>
    {
        window.__vm.setDebugMode('occlusion');
        window.__vm.setView('near');
        await window.__vm.waitFrames(1);
        window.__vm.requestRender();
        await window.__vm.waitFrames(1);
        await window.__vm.waitIdle();
    });
    await page.evaluate(async () =>
    {
        window.__vm.setView('far');
        window.__vm.requestRender();
        await window.__vm.waitFrames(1);
        await window.__vm.waitIdle();
    });
    const occJumpStats = await page.evaluate(async () => await window.__vm.readGpuStats());
    const occFull = await page.screenshot({ path: join(shotDir, '1061-debug-occlusion.png') });
    const occCanvas = await captureCanvas(page, join(shotDir, '1061-canvas-occlusion-debug.png'));

    report.data.occlusionDebugFrame = { occlusion: occJumpStats.occlusion, canvas: canvasStats(occCanvas), full: canvasStats(occFull) };
    check('遮挡剔除调试帧：视角跳变触发阶段一剔除 + 二次补洞回选（rescue>0）', occJumpStats.occlusion.hizApplied && occJumpStats.occlusion.phase1Occluded > 0 && occJumpStats.occlusion.phase2Rescued > 0,
        occJumpStats.occlusion);
    check('遮挡剔除调试视图渲染有效（画布非背景像素 > 1%）', canvasStats(occCanvas).nonBgRatio > 0.01, canvasStats(occCanvas));

    // 恢复 shaded + 默认视角；虚拟几何 vs 静态网格基线同视角画布对比
    await page.evaluate(async () =>
    {
        window.__vm.setDebugMode('shaded');
        window.__vm.setView('default');
        await window.__vm.waitFrames(1);
        window.__vm.requestRender();
        await window.__vm.waitFrames(1);
        await window.__vm.waitIdle();
    });
    const virtualCanvas = await captureCanvas(page, join(shotDir, '1061-canvas-virtual-shaded.png'));
    const fullHud = await page.screenshot({ path: join(shotDir, '1061-overview-hud.png') });
    await page.evaluate(async () =>
    {
        window.__vm.setMode('static');
        window.__vm.waitFrames(1);
        window.__vm.requestRender();
        await window.__vm.waitFrames(1);
        await window.__vm.waitIdle();
    });
    const staticCanvas = await captureCanvas(page, join(shotDir, '1061-canvas-static-baseline.png'));
    const staticDiff = imageDiff(virtualCanvas, staticCanvas);

    report.data.qualityCompare = {
        virtualCanvas: canvasStats(virtualCanvas),
        staticBaselineCanvas: canvasStats(staticCanvas),
        diff: staticDiff,
        hud: canvasStats(fullHud),
    };
    check('虚拟几何着色与静态网格基线同视角画布均有效（非背景像素 > 1%）', canvasStats(virtualCanvas).brightRatio > 0.01 && canvasStats(staticCanvas).brightRatio > 0.01,
        { virtual: canvasStats(virtualCanvas), static: canvasStats(staticCanvas) });
    // 虚拟几何最小 Lambert 材质 vs feng3d ForwardRenderer 静态基线的画质差异（M1 同口径：强差异 >16/255 像素占比 < 5%，平均绝对差 < 2/255）
    check('虚拟几何 vs 静态网格基线画质差异已归档（强差异像素 < 5%、平均绝对差 < 2/255）', staticDiff.strongDiffRatio < 0.05 && staticDiff.meanAbsDiff < 2, staticDiff);
    await page.evaluate(async () =>
    {
        window.__vm.setMode('virtual');
        window.__vm.waitFrames(1);
        window.__vm.requestRender();
        await window.__vm.waitFrames(1);
        await window.__vm.waitIdle();
    });

    // ------------------------------------------------------------------
    // 6) 移动端兼容评估
    // ------------------------------------------------------------------
    const mobile = await page.evaluate(() => window.__vm.getMobileCompatReport());

    report.data.mobileCompat = mobile;
    check('移动端/Android 兼容评估：无 fail 项、记录 warn 结论（bgra8unorm-storage/Android VM#7/管线旁路）', mobile.fail === 0 && mobile.checks.some((c) => c.id === 'android-vm-issue-7' && c.status === 'warn') && mobile.checks.some((c) => c.id === 'pipeline-bypass'),
        { pass: mobile.pass, warn: mobile.warn, fail: mobile.fail });

    // ------------------------------------------------------------------
    // 7) 静止 60 rAF 提交测试（新增 compute pass 不破坏按需提交）
    // ------------------------------------------------------------------
    const staticTest = await page.evaluate(async () => await window.__vm.staticSubmitTest(60));

    report.data.staticSubmitTest = staticTest;
    check('静止 60 rAF：submitCount/version 不变（按需提交保持）', staticTest.pass, staticTest);

    // ------------------------------------------------------------------
    // 8) 回退路径（无 WebGPU / 缺资产）与最终诊断
    // ------------------------------------------------------------------
    const noWebGpuPage = await context.newPage();
    const noWebGpuErrors = [];
    noWebGpuPage.on('console', (m) => { if (m.type() === 'error') noWebGpuErrors.push(m.text()); });
    noWebGpuPage.on('pageerror', (e) => noWebGpuErrors.push(String(e)));
    await noWebGpuPage.goto(withQuery(baseUrl, { asset, 'no-webgpu': '1' }), { waitUntil: 'load' });
    await noWebGpuPage.waitForFunction(() => window.__vm && window.__vm.isFallback && window.__vm.isFallback(), null, { timeout: 30000 });
    const noWebGpuShot = await noWebGpuPage.screenshot({ path: join(shotDir, '1061-fallback-nowebgpu.png') });

    report.data.fallbackNoWebGpu = { canvas: canvasStats(noWebGpuShot), consoleErrors: noWebGpuErrors };
    check('回退：?no-webgpu=1 明确提示且无 console/page error', noWebGpuErrors.length === 0, noWebGpuErrors.slice(0, 3));
    await noWebGpuPage.close();

    const missingAssetPage = await context.newPage();
    const missingErrors = [];
    missingAssetPage.on('console', (m) => { if (m.type() === 'error') missingErrors.push(m.text()); });
    missingAssetPage.on('pageerror', (e) => missingErrors.push(String(e)));
    await missingAssetPage.goto(withQuery(baseUrl, { asset: '/virtual-mesh/__missing__.vgm' }), { waitUntil: 'load' });
    await missingAssetPage.waitForFunction(() => window.__vm && window.__vm.isFallback && window.__vm.isFallback(), null, { timeout: 60000 });
    await missingAssetPage.waitForTimeout(600);
    const missingShot = await missingAssetPage.screenshot({ path: join(shotDir, '1061-fallback-missing-asset.png') });

    report.data.fallbackMissingAsset = { canvas: canvasStats(missingShot), consoleErrors: missingErrors };
    check('回退：缺资产回退到现有网格渲染路径（0 console/page error）', missingErrors.length === 0 && canvasStats(missingShot).nonBgRatio > 0.001, { canvas: canvasStats(missingShot), errors: missingErrors.slice(0, 3) });
    await missingAssetPage.close();

    const finalDiag = await page.evaluate(() => window.__vm.getDiagnostics());

    report.data.finalDiagnostics = finalDiag;
    report.data.memory = await page.evaluate(() => window.__vm.getHud().memoryStats);
    report.data.screenshots = shots;
    report.meta.finishedAt = new Date().toISOString();
    check('全程 0 console error / 0 page error / 0 WebGPU validation error',
        finalDiag.consoleErrors.length === 0 && finalDiag.pageErrors.length === 0 && finalDiag.validationErrors.length === 0 && consoleErrors.length === 0 && pageErrors.length === 0,
        { console: finalDiag.consoleErrors.slice(0, 3), page: finalDiag.pageErrors.slice(0, 3), validation: finalDiag.validationErrors.slice(0, 3), playwrightConsoleErrors: consoleErrors.slice(0, 3), playwrightPageErrors: pageErrors.slice(0, 3) });
}
catch (err)
{
    log('[error]', String(err && err.stack ? err.stack : err));
    check('脚本执行未抛异常', false, String(err && err.message ? err.message : err));
}

report.meta.consoleWarnings = consoleWarnings.slice(0, 20);
const passed = checks.filter((c) => c.pass).length;

report.summary = { total: checks.length, passed, failed: checks.length - passed };
writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 2));
writeFileSync(join(outDir, 'console.log'), JSON.stringify({ consoleErrors, pageErrors, consoleWarnings }, null, 2));
await browser.close();
log(`RESULT: ${passed === checks.length ? 'PASS' : 'FAIL'} (${passed}/${checks.length} checks)`);
process.exit(passed === checks.length ? 0 : 1);
