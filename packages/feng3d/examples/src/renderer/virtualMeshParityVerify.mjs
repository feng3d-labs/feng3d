#!/usr/bin/env node
/* global process, console, URL, window, document, performance, setTimeout */
/**
 * 虚拟几何核心冲刺 A（渲染/素材/画质与 webgpu-virtual-mesh 齐平）自动验收脚本（Node 22 + Playwright + 本机 Chrome headless）。
 *
 * 覆盖：
 * - GTAO（半分辨率 AO + 双边去噪）开/关画质差异（diff/PSNR/SSIM/变暗像素）与性能（submit/rAF/GPU timestamp）；
 * - 阴影 2048² 默认 vs 1024² 回退（画质差异/显存/状态）；
 * - 真实照片级 2K PBR 素材（Khronos DamagedHelmet，CC-BY-4.0，本地放置不入库）：AVIF/PNG/VTC1 体积、加载耗时、
 *   解码耗时与渲染像素对比（AVIF vs PNG 为质量基准）、缺失回退程序化 VTC1；
 * - 示例切换 API（材质来源/格式/分辨率/阴影尺寸）与 0 console/page/validation error；
 * - 可选 10M+（本地 `citadel_1024.vgm/.vgc` 存在时）：加载/剔除/显存/帧时/画质差异；
 * - 证据：report.json + 纯画布截图 + HUD 截图（不入库；随 pr-screenshots 分支归档）。
 *
 * 用法（无可见窗口；先起 dev server）：
 *   npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3000
 *   node packages/feng3d/examples/src/renderer/virtualMeshParityVerify.mjs \
 *     --url http://127.0.0.1:3000/src/renderer/VirtualMeshDemo.html \
 *     --out ./tmp/vm-parity-evidence --screenshots ./tmp/vm-parity-evidence [--big]
 *
 * 许可：本脚本为 feng3d 原创（MIT）；真实素材来源/许可见 docs/virtual-mesh-parity-render.md。
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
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
const outDir = resolve(String(args.out || './tmp/vm-parity-evidence'));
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
const resourcesDir = resolve(__dirname, '../../resources/virtual-mesh');
const realAssetsPresent = existsSync(resolve(resourcesDir, 'real/2k/avif/baseColor.avif'))
    && existsSync(resolve(resourcesDir, 'real/2k/png/baseColor.png'))
    && existsSync(resolve(resourcesDir, 'real/2k/vtc1/baseColor.vtc1'));
// 核心冲刺 E2：离线预生成 VTCM mip sidecar（`<channel>.vtc1.mip`，本地生成、.gitignore 忽略不入库）
const mipCachePresent = realAssetsPresent
    && ['baseColor', 'normal', 'orm', 'emissive'].every((c) => existsSync(resolve(resourcesDir, `real/2k/vtc1/${c}.vtc1.mip`)));
const bigVgc = resolve(resourcesDir, 'citadel_1024.vgc');
const bigVgm = resolve(resourcesDir, 'citadel_1024.vgm');
const bigAssetRel = args.bigasset
    ? String(args.bigasset)
    : (existsSync(bigVgc) ? '../../virtual-mesh/citadel_1024.vgc' : (existsSync(bigVgm) ? '../../virtual-mesh/citadel_1024.vgm' : ''));
const bigAvailable = wantBig && bigAssetRel !== '';
const repoRoot = resolve(__dirname, '../../../../..');

function git(gitArgs)
{
    try { return execFileSync('git', gitArgs, { encoding: 'utf8', cwd: repoRoot }).trim(); }
    catch { return ''; }
}

function sha256Buffer(buf)
{
    return createHash('sha256').update(buf).digest('hex');
}

function sha256File(file)
{
    return sha256Buffer(readFileSync(file));
}

function listFilesRecursive(dir, base = dir)
{
    if (!existsSync(dir)) return [];
    const out = [];

    for (const name of readdirSync(dir).sort())
    {
        const p = join(dir, name);
        const st = statSync(p);

        if (st.isDirectory()) out.push(...listFilesRecursive(p, base));
        else out.push({ path: p.slice(base.length + 1).replace(/\\/g, '/'), bytes: st.size, sha256: sha256File(p) });
    }

    return out;
}

const commitArg = String(args.commit || process.env.VM_EVIDENCE_COMMIT || '');
const collectedAt = new Date().toISOString();
const gitHead = commitArg || git(['rev-parse', 'HEAD']);
const gitBranch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
const workingTreeStatus = git(['status', '--porcelain']);
const workingTreeDirty = workingTreeStatus.length > 0;
const requireClean = args['require-clean'] === true || args['require-clean'] === '1';
let canonicalSpec = null;

if (args.canonical)
{
    const canonicalPath = resolve(String(args.canonical));

    if (existsSync(canonicalPath)) canonicalSpec = JSON.parse(readFileSync(canonicalPath, 'utf8'));
}

if (requireClean && workingTreeDirty)
{
    console.error(`[parity-verify] 工作树不干净（--require-clean 拒绝采集）：\n${workingTreeStatus}`);

    process.exit(2);
}

const realFiles = listFilesRecursive(resolve(resourcesDir, 'real'));
const bigFileAbs = bigAvailable ? resolve(resourcesDir, bigAssetRel.replace(/^\.\.\/\.\.\/virtual-mesh\//, '')) : null;
const assetsSha256 = {
    citadel128: existsSync(resolve(resourcesDir, 'citadel_128.vgm'))
        ? { name: 'citadel_128.vgm', bytes: statSync(resolve(resourcesDir, 'citadel_128.vgm')).size, sha256: sha256File(resolve(resourcesDir, 'citadel_128.vgm')), inRepo: true }
        : null,
    big: bigFileAbs && existsSync(bigFileAbs)
        ? { name: bigFileAbs.split(/[\\/]/).pop(), bytes: statSync(bigFileAbs).size, sha256: sha256File(bigFileAbs), inRepo: false, ignoredByGit: true }
        : null,
    realPbr: realFiles,
};
const offlineMetricsPath = args['offline-metrics'] ? resolve(String(args['offline-metrics'])) : null;
const offlineRealAssets = offlineMetricsPath && existsSync(offlineMetricsPath)
    ? (() =>
    {
        const m = JSON.parse(readFileSync(offlineMetricsPath, 'utf8'));

        if (m.avifToolchain && m.avifToolchain.dir) delete m.avifToolchain.dir;

        return m;
    })()
    : null;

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

function withQuery(url, extra)
{
    const u = new URL(url);

    for (const [k, v] of Object.entries(extra)) u.searchParams.set(k, String(v));

    return u.toString();
}

function percentile(values, p)
{
    if (!values || values.length === 0) return 0;
    const sorted = values.slice().sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));

    return +sorted[idx].toFixed(3);
}

function statsOf(values)
{
    if (!values || values.length === 0) return { count: 0, p50: 0, p95: 0, mean: 0, min: 0, max: 0 };
    const sorted = values.slice().sort((a, b) => a - b);
    const sum = values.reduce((a, b) => a + b, 0);

    return {
        count: values.length,
        p50: percentile(values, 50),
        p95: percentile(values, 95),
        mean: +(sum / values.length).toFixed(3),
        min: +sorted[0].toFixed(3),
        max: +sorted[sorted.length - 1].toFixed(3),
    };
}

function readPng(buf)
{
    return PNG.sync.read(buf);
}

function isBgPixel(png, i)
{
    return Math.abs(png.data[i] - 8) + Math.abs(png.data[i + 1] - 9) + Math.abs(png.data[i + 2] - 12) <= 24;
}

function pngStats(buf)
{
    const png = readPng(buf);
    let nonBg = 0;
    let bright = 0;
    let sum = 0;

    for (let i = 0; i < png.data.length; i += 4)
    {
        const r = png.data[i];
        const g = png.data[i + 1];
        const b = png.data[i + 2];

        if (!isBgPixel(png, i)) nonBg++;
        if (r + g + b > 90) bright++;
        sum += r + g + b;
    }
    const px = png.width * png.height;

    return {
        width: png.width,
        height: png.height,
        pixels: px,
        nonBgPixels: nonBg,
        nonBgRatio: +(nonBg / px).toFixed(4),
        brightRatio: +(bright / px).toFixed(4),
        meanRgbSum: +(sum / px).toFixed(2),
    };
}

/** 逐像素差异 + PSNR/SSIM（SSIM 为 8×8 块亮度窗；统计限定在 a 的非背景前景掩码内，避免背景拉高指标） */
function comparePng(aBuf, bBuf, options = {})
{
    const a = readPng(aBuf);
    const b = readPng(bBuf);
    const n = Math.min(a.data.length, b.data.length);
    const px = n / 4;
    let diffPixels = 0;
    let strongDiffPixels = 0;
    let meanAbsDiff = 0;
    let maxDiff = 0;
    let darkened = 0;
    let brightened = 0;
    let mseSum = 0;
    let fgCount = 0;

    for (let i = 0; i < n; i += 4)
    {
        const dr = Math.abs(a.data[i] - b.data[i]);
        const dg = Math.abs(a.data[i + 1] - b.data[i + 1]);
        const db = Math.abs(a.data[i + 2] - b.data[i + 2]);
        const d = dr + dg + db;

        if (d > 0) diffPixels++;
        if (d > 24)
        {
            strongDiffPixels++;
            if (b.data[i] + b.data[i + 1] + b.data[i + 2] < a.data[i] + a.data[i + 1] + a.data[i + 2]) darkened++;
            else brightened++;
        }
        meanAbsDiff += d / 3;
        if (d > maxDiff) maxDiff = d;
        if (options.foregroundOnly ? !isBgPixel(a, i) : true)
        {
            fgCount++;
            mseSum += dr * dr + dg * dg + db * db;
        }
    }
    const denom = options.foregroundOnly ? Math.max(1, fgCount) : px;
    const mse = mseSum / (denom * 3);
    const psnrDb = mse < 1e-12 ? 99 : +(10 * Math.log10((255 * 255) / mse)).toFixed(2);
    // SSIM（8×8 亮度窗，仅统计非背景像素占比 ≥ 25% 的窗）
    const w = Math.min(a.width, b.width);
    const h = Math.min(a.height, b.height);
    const lumaA = new Float64Array(w * h);
    const lumaB = new Float64Array(w * h);
    const mask = new Uint8Array(w * h);

    for (let y = 0; y < h; y++)
    {
        for (let x = 0; x < w; x++)
        {
            const src = (y * a.width + x) * 4;
            const idx = y * w + x;

            lumaA[idx] = 0.299 * a.data[src] + 0.587 * a.data[src + 1] + 0.114 * a.data[src + 2];
            lumaB[idx] = 0.299 * b.data[src] + 0.587 * b.data[src + 1] + 0.114 * b.data[src + 2];
            mask[idx] = isBgPixel(a, src) ? 0 : 1;
        }
    }
    const C1 = 6.5025;
    const C2 = 58.5225;
    let ssimSum = 0;
    let ssimBlocks = 0;
    const win = 8;

    for (let by = 0; by + win <= h; by += win)
    {
        for (let bx = 0; bx + win <= w; bx += win)
        {
            let cnt = 0;
            let sa = 0;
            let sb = 0;

            for (let y = 0; y < win; y++)
            {
                for (let x = 0; x < win; x++)
                {
                    const idx = (by + y) * w + bx + x;

                    if (!mask[idx]) continue;
                    cnt++;
                    sa += lumaA[idx];
                    sb += lumaB[idx];
                }
            }
            if (cnt < 16) continue;
            const ma = sa / cnt;
            const mb = sb / cnt;
            let va = 0;
            let vb = 0;
            let cov = 0;

            for (let y = 0; y < win; y++)
            {
                for (let x = 0; x < win; x++)
                {
                    const idx = (by + y) * w + bx + x;

                    if (!mask[idx]) continue;
                    const da = lumaA[idx] - ma;
                    const db = lumaB[idx] - mb;

                    va += da * da;
                    vb += db * db;
                    cov += da * db;
                }
            }
            va /= cnt;
            vb /= cnt;
            cov /= cnt;
            ssimSum += ((2 * ma * mb + C1) * (2 * cov + C2)) / ((ma * ma + mb * mb + C1) * (va + vb + C2));
            ssimBlocks++;
        }
    }
    const ssim = ssimBlocks > 0 ? +(ssimSum / ssimBlocks).toFixed(5) : 1;

    return {
        width: a.width,
        height: a.height,
        pixels: px,
        diffPixels,
        diffRatio: +(diffPixels / px).toFixed(4),
        diffRatioPct: +(diffPixels / px * 100).toFixed(3),
        strongDiffPixels,
        strongDiffRatio: +(strongDiffPixels / px).toFixed(4),
        strongDiffRatioPct: +(strongDiffPixels / px * 100).toFixed(3),
        meanAbsDiff: +(meanAbsDiff / px).toFixed(3),
        maxDiff,
        darkenedPixels: darkened,
        brightenedPixels: brightened,
        psnrDb,
        ssim,
    };
}

const browser = await chromium.launch({
    executablePath: chromePath,
    headless: true,
    args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-angle=d3d11', '--no-sandbox'],
});
const chromeVersion = browser.version();

async function measurePerf(page)
{
    return await page.evaluate(async () =>
    {
        const vm = window.__vm;
        const runtime = vm.getRuntime();
        const race = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('waitFrames timeout')), ms))]);

        vm.setAutoRotate(true);
        vm.resetPerf();
        await race(vm.waitFrames(15), 15000);
        const gpuMs = [];
        const gpuDoneMs = [];
        const device = vm.getWebGPU?.()?.device;

        for (let i = 0; i < 90; i++)
        {
            await race(vm.waitFrames(1), 5000);
            const g = runtime?.getGpuTimeMs?.();

            if (typeof g === 'number' && Number.isFinite(g)) gpuMs.push(g);
            if (device && i < 60)
            {
                const t0 = performance.now();

                await device.queue.onSubmittedWorkDone();
                gpuDoneMs.push(performance.now() - t0);
            }
        }
        const win = vm.getPerfWindow();

        vm.setAutoRotate(false);
        // 恢复默认相机（保证后续纯画布截图与基线同相机可逐像素对比）
        vm.setView('default');
        await new Promise((r) => setTimeout(r, 220));

        return { frames: 90, frameDts: win.frameDts, submitDurations: win.submitDurations, gpuMs, gpuDoneMs };
    });
}

function summarizePerf(perf)
{
    if (!perf) return null;

    return {
        frames: perf.frames,
        submitMs: statsOf(perf.submitDurations),
        rafMs: statsOf(perf.frameDts),
        gpuTimestampMs: statsOf(perf.gpuMs),
        gpuDoneWaitMs: statsOf(perf.gpuDoneMs),
        gpuNote: 'GPU timestamp 仅覆盖带 timestampQuery 的 shade/post pass；gpuDoneWaitMs 为 CPU 等待 queue.onSubmittedWorkDone 的整帧 GPU+队列耗时（含 vsync/合成抖动，仅作同机相对趋势，不是 GPU 承诺）',
    };
}

async function openCase(name, query, options = {})
{
    const context = await browser.newContext({ viewport: { width: viewportW, height: viewportH }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    const errors = [];
    const consoleErrors = [];
    const pageErrors = [];

    page.setDefaultTimeout(60000);
    page.on('console', (m) =>
    {
        if (m.type() !== 'error' || /powerPreference/.test(m.text())) return;
        // 真实素材缺失回退场景：预期的 404 网络资源错误不计入应用错误（仍校验 0 page/validation error）
        if (options.abortReal && /Failed to load resource|ERR_FAILED|404/.test(m.text())) return;
        consoleErrors.push(m.text().slice(0, 300));
        errors.push(`console:${m.text().slice(0, 200)}`);
    });
    page.on('pageerror', (e) => { pageErrors.push(e.message.slice(0, 300)); errors.push(`page:${e.message.slice(0, 200)}`); });
    if (options.abortReal)
    {
        // 模拟真实素材缺失（404 响应，不产生网络中断噪声；验证示例自动回退程序化 VTC1）
        await page.route('**/virtual-mesh/real/**', (route) => route.fulfill({ status: 404, contentType: 'text/plain', body: 'missing real asset' }));
    }
    const url = withQuery(baseUrl, { asset: '../../virtual-mesh/citadel_128.vgm', vis: '0', baseline: '0', pbr: '1', shadows: '1', assetmat: 'procedural', ...query });
    const t0 = Date.now();

    await page.goto(url, { waitUntil: 'load', timeout: 120000 });
    await page.waitForFunction(() => window.__vm?.isReady?.() === true, null, { timeout: 90000 });
    const loadMs = Date.now() - t0;

    await page.waitForTimeout(600);
    let perf = null;

    if (options.perf)
    {
        perf = await measurePerf(page);
        await page.evaluate(async () =>
        {
            const vm = window.__vm;

            vm.requestRender();
            await new Promise((r) => setTimeout(r, 300));
        });
    }
    // 纯画布截图（隐藏 overlay）——先截图，再跑尺度/切换/统计（避免相机或材质状态影响像素对比）
    await page.evaluate(() =>
    {
        for (const id of ['hud', 'status', 'controls', 'diagnostics', 'progress', 'banner'])
        {
            const el = document.getElementById(id);

            if (el) el.style.display = 'none';
        }
    });
    await page.waitForTimeout(220);
    const shotBuf = await page.locator('#webgpu').screenshot();
    const shotFile = `${name}-canvas.png`;

    writeFileSync(join(shotDir, shotFile), shotBuf);
    const shotSha256 = sha256Buffer(shotBuf);
    // HUD 整页截图（保留面板；重新载入面板显示）
    let hudFile = null;
    let hudSha256 = null;

    if (options.hudShot)
    {
        await page.evaluate(() =>
        {
            for (const id of ['hud', 'status', 'controls', 'diagnostics'])
            {
                const el = document.getElementById(id);

                if (el) el.style.display = '';
            }
            window.__vm.requestRender();
        });
        await page.waitForTimeout(1600);
        hudFile = `${name}-hud.png`;
        const hudBuf = await page.screenshot();

        writeFileSync(join(shotDir, hudFile), hudBuf);
        hudSha256 = sha256Buffer(hudBuf);
    }
    const info = await page.evaluate(async () =>
    {
        const vm = window.__vm;
        const gs = await vm.readGpuStats();
        const hud = vm.getHud();

        return {
            materialInfo: vm.getMaterialInfo?.() ?? null,
            phaseC: vm.getPhaseCState(),
            shadow: gs.shadow,
            material: gs.material,
            occlusion: gs.occlusion,
            triCull: gs.triCull,
            indirectDispatch: gs.indirectDispatch,
            selectedClusters: gs.selectedClustersSum,
            visibleTriangles: gs.visibleTriangles,
            cullRate: gs.cullRate,
            bucketCounts: [...gs.bucketCounts],
            memory: hud.memoryStats,
            loadStats: hud.loadStats,
            diagnostics: vm.getDiagnostics(),
            camera: vm.getCameraState?.() ?? null,
            scaleRatios: null,
        };
    });
    if (options.scaleTest)
    {
        info.scaleRatios = await page.evaluate(async () =>
        {
            const vm = window.__vm;
            const out = {};

            for (const s of [0.1, 1, 10])
            {
                vm.setScale(s);
                vm.requestRender();
                await new Promise((r) => setTimeout(r, 220));
                const st = vm.getPhaseCState();
                const orbit = vm.getHud().orbit;

                out[String(s)] = { radiusWorld: st.gtao.radiusWorld, orbitRadius: orbit.radius, ratio: orbit.radius > 0 ? st.gtao.radiusWorld / orbit.radius : 0 };
            }
            vm.setScale(1);

            return out;
        });
    }
    if (options.switchTest)
    {
        const switched = await page.evaluate(async () =>
        {
            const vm = window.__vm;
            const out = [];

            out.push(await vm.setMaterialSource('real'));
            out.push(await vm.setTextureFormat('vtc1'));
            out.push(await vm.setTextureResolution('1k'));
            const shadow = vm.setShadowMapSize(1024);

            await new Promise((r) => setTimeout(r, 300));
            const gh = await vm.readGpuStats();

            out.push({ shadow1024: shadow, state: gh.shadow.mapSize, gtao: vm.getGtaoState() });
            await vm.setMaterialSource('procedural');
            vm.setShadowMapSize(2048);

            return out;
        });

        info.switchResult = switched;
    }
    await context.close();

    return {
        name,
        loadMs,
        errors,
        consoleErrors,
        pageErrors,
        zeroErrors: errors.length === 0 && info.diagnostics.consoleErrors.length === 0 && info.diagnostics.pageErrors.length === 0 && info.diagnostics.validationErrors.length === 0,
        info,
        perf: summarizePerf(perf),
        shotBuf,
        shotFile,
        hudFile,
        shotSha256,
        hudSha256,
        shotStats: pngStats(shotBuf),
        query,
    };
}

const report = {
    format: 'f3d-vm-parity-render/2',
    runId: `parity-${collectedAt}`,
    measuredAt: collectedAt,
    meta: {
        gitHead,
        gitBranch,
        collectedAt,
        workingTreeDirty,
        trackedDirty: git(['status', '--porcelain', '--untracked-files=no']).length > 0,
        workingTreeStatus,
        requireCleanRun: requireClean,
        cleanBindingNote: workingTreeDirty
            ? '本次采集工作树非干净（不可作为待审 head 的 clean 证据）'
            : '本次采集于 clean checkout（git status --porcelain 为空；本地真实素材/10M+ 资产由 .gitignore 忽略、不入库）',
        node: process.version,
        chrome: chromeVersion,
        viewport: [viewportW, viewportH],
        headless: true,
        adapter: null,
        cameraDefaults: { preset: 'default', fov: 50, near: 0.05, far: 2000, initialPosition: [6, 6, 9] },
        localAssets: { realPbr: realAssetsPresent, big: bigAvailable ? bigAssetRel : null, ignoredByGit: true },
        assetsSha256,
        canonicalCheck: null,
    },
    assets: {
        citadel128: assetsSha256.citadel128,
        big: assetsSha256.big,
        realPbr: {
            name: 'DamagedHelmet',
            source: 'https://github.com/KhronosGroup/glTF-Sample-Assets/tree/main/Models/DamagedHelmet',
            license: 'CC-BY-4.0',
            attribution: 'ctxwing / theblueturtle_ (Khronos glTF Sample Assets)',
            inRepo: false,
            resolution: ['2k (2048²)', '1k (1024²)'],
            channels: ['baseColor', 'normal', 'orm', 'emissive'],
            files: realFiles,
            note: '真实照片级 PBR 素材仅本地放置（tmp/ 与 resources/virtual-mesh/real/，.gitignore 忽略，验证后删除，不入库）',
        },
        offlineRealAssets,
    },
    checks,
    metrics: {},
    screenshots: [],
    logs: { runLogFile: 'run.log' },
};

async function main()
{
    const base = await openCase('parity-128-base', {}, { perf: true, hudShot: true });
    report.meta.adapter = base.info.diagnostics.adapterInfo;
    check('128 基线（PBR + 2048² 阴影，无 GTAO/AA/IBL）0 error 且 ready', base.zeroErrors && base.info.shadow.enabled === true && base.info.shadow.mapSize === 2048 && base.info.shadow.mode === 'self' && base.info.phaseC.gtao.enabled === false, { shadow: base.info.shadow, material: base.info.material, perf: base.perf });

    const gtao = await openCase('parity-128-gtao', { ssao: '1' }, { perf: true, hudShot: true, scaleTest: true });
    const gtaoDiff = comparePng(base.shotBuf, gtao.shotBuf, { foregroundOnly: true });
    const gtaoScale = gtao.info.scaleRatios;
    check('GTAO 2-Mip+LDS 开启（半分辨率 2-Mip 线性深度金字塔 + LDS 共享内存双边去噪）：状态/尺度归一化/0 error', gtao.zeroErrors && gtao.info.phaseC.gtao.enabled === true && gtao.info.phaseC.gtao.mode === 'gtao' && gtao.info.phaseC.gtao.technique === '2mip' && gtao.info.memory.qualityBytes.gtaoDepthPyramid > 0 && gtao.info.phaseC.gtao.radiusWorld > 0 && Math.abs((gtao.info.phaseC.gtao.radiusWorld / 0.19813895396052678) - 1) < 0.05 && !!gtaoScale && Math.abs(gtaoScale['1'].ratio - gtaoScale['10'].ratio) / gtaoScale['1'].ratio < 0.05 && Math.abs(gtaoScale['1'].ratio - gtaoScale['0.1'].ratio) / gtaoScale['1'].ratio < 0.05, { gtao: gtao.info.phaseC.gtao, scale: gtaoScale, qualityBytes: gtao.info.memory.qualityBytes, perf: gtao.perf });
    check('GTAO 画质：凹陷/接触区变暗（前景 meanAbsDiff 0.02..12 且变暗像素 ≥ 200，存在强差异）', gtaoDiff.meanAbsDiff >= 0.02 && gtaoDiff.meanAbsDiff <= 12 && gtaoDiff.darkenedPixels >= 200 && gtaoDiff.strongDiffPixels > 0, gtaoDiff);
    const gtaoLegacy = await openCase('parity-128-gtao-legacy', { ssao: '1', gtaomode: 'legacy' }, { perf: true });
    const gtao2mipVsLegacy = comparePng(gtaoLegacy.shotBuf, gtao.shotBuf, { foregroundOnly: true });
    check('GTAO 回退（gtaomode=legacy 单 mip 片段路径）：状态/显存分项为 0 error；2-Mip 与 legacy 画面同量级（强差异 < 8%）', gtaoLegacy.zeroErrors && gtaoLegacy.info.phaseC.gtao.technique === 'legacy' && gtaoLegacy.info.phaseC.gtao.enabled === true && gtaoLegacy.info.memory.qualityBytes.gtaoDepthPyramid === 0 && gtao.info.memory.qualityBytes.gtaoDepthPyramid > 0 && gtao2mipVsLegacy.strongDiffRatio < 0.08, { legacy: gtaoLegacy.info.phaseC.gtao, legacyQuality: gtaoLegacy.info.memory.qualityBytes, twoMipQuality: gtao.info.memory.qualityBytes, diff: gtao2mipVsLegacy, legacyPerf: gtaoLegacy.perf, twoMipPerf: gtao.perf });

    const shadow1024 = await openCase('parity-128-shadow1024', { shadowmap: '1024' }, { perf: true });
    const shadowDiff = comparePng(base.shotBuf, shadow1024.shotBuf, { foregroundOnly: true });
    check('阴影 2048² 默认 / 1024² 回退：状态、画面差异与显存（16 MiB vs 4 MiB）', shadow1024.zeroErrors && shadow1024.info.shadow.mapSize === 1024 && base.info.memory.qualityBytes.shadowMap === 2048 * 2048 * 4 && shadow1024.info.memory.qualityBytes.shadowMap === 1024 * 1024 * 4 && shadowDiff.diffPixels > 0, { shadowDiff, baseShadowBytes: base.info.memory.qualityBytes.shadowMap, fallbackShadowBytes: shadow1024.info.memory.qualityBytes.shadowMap, perf: shadow1024.perf });

    let realAvif = null;
    let realAvifMain = null;
    let realVtc1 = null;
    let realVtc1Sync = null;
    let realVtc1Pregen = null;
    let realVtc1Rgba = null;
    let realPng = null;
    let real1k = null;
    let realFallback = null;
    let realAuto1k = null;
    let realNoAvif = null;
    let avifVsPng = null;
    let avifVsVtc1 = null;
    let vtc1VsPng = null;
    let bcVsRgba = null;
    let resDiff = null;
    let workerVsSync = null;
    let workerVsPregen = null;
    let avifWorkerVsMain = null;
    let bcStats = null;
    let workerMip = null;
    let syncStats = null;
    let syncMip = null;
    let avifDecode = null;
    let avifMainDecode = null;
    let bigBaseCase = null;

    if (realAssetsPresent)
    {
        realAvif = await openCase('parity-real-2k-avif', { ssao: '1', assetmat: 'real', texfmt: 'auto', texres: '2k' }, { perf: true, hudShot: true });
        // 核心冲刺 E2：AVIF 解码走贴图 Worker（默认）；texdec=main 强制主线程解码对照（像素一致性/主线程解码耗时）
        // 统一 perf:true（同渲染帧序列）保证与默认路径截图逐像素可比
        realAvifMain = await openCase('parity-real-2k-avif-main', { ssao: '1', assetmat: 'real', texfmt: 'auto', texres: '2k', texdec: 'main' }, { perf: true });
        // 核心冲刺 C：VTC1 默认走 BC 直传（BC1/BC5/BC4x3 + mip 链）；核心冲刺 E2 默认 mip 由贴图 Worker 并发生成
        // bc=0 强制 RGBA8 回退对照；mip=sync 强制旧同步重编码对照；mip=pregen 走离线预生成 VTCM sidecar
        realVtc1 = await openCase('parity-real-2k-vtc1', { ssao: '1', assetmat: 'real', texfmt: 'vtc1', texres: '2k' }, { perf: true });
        realVtc1Sync = await openCase('parity-real-2k-vtc1-sync', { ssao: '1', assetmat: 'real', texfmt: 'vtc1', texres: '2k', mip: 'sync' }, { perf: true });
        if (mipCachePresent)
        {
            realVtc1Pregen = await openCase('parity-real-2k-vtc1-pregen', { ssao: '1', assetmat: 'real', texfmt: 'vtc1', texres: '2k', mip: 'pregen' }, { perf: true });
        }
        realVtc1Rgba = await openCase('parity-real-2k-vtc1-rgba8', { ssao: '1', assetmat: 'real', texfmt: 'vtc1', texres: '2k', bc: '0' }, {});
        realPng = await openCase('parity-real-2k-png', { ssao: '1', assetmat: 'real', texfmt: 'png', texres: '2k' }, { perf: true });
        real1k = await openCase('parity-real-1k-avif', { ssao: '1', assetmat: 'real', texfmt: 'auto', texres: '1k' }, { perf: true });
        avifVsPng = comparePng(realPng.shotBuf, realAvif.shotBuf, { foregroundOnly: true });
        avifVsVtc1 = comparePng(realVtc1.shotBuf, realAvif.shotBuf, { foregroundOnly: true });
        vtc1VsPng = comparePng(realPng.shotBuf, realVtc1.shotBuf, { foregroundOnly: true });
        bcVsRgba = comparePng(realVtc1Rgba.shotBuf, realVtc1.shotBuf, { foregroundOnly: true });
        resDiff = comparePng(realAvif.shotBuf, real1k.shotBuf, { foregroundOnly: true });
        workerVsSync = comparePng(realVtc1Sync.shotBuf, realVtc1.shotBuf, { foregroundOnly: true });
        if (realVtc1Pregen) workerVsPregen = comparePng(realVtc1Pregen.shotBuf, realVtc1.shotBuf, { foregroundOnly: true });
        avifWorkerVsMain = comparePng(realAvifMain.shotBuf, realAvif.shotBuf, { foregroundOnly: true });
        const s0 = realAvif.info.materialInfo?.real;

        check('真实照片级 2K PBR 素材（DamagedHelmet；normal AVIF BT.709 Cb-null 2 通道）：AVIF 运行时加载 4/4 通道 0 error', realAvif.zeroErrors && realAvif.info.materialInfo?.source === 'real' && s0?.format === 'avif' && s0?.loaded === 4 && s0?.bytes === 1117528 && s0?.channels.every((c) => c.width === 2048 && c.height === 2048), { stats: s0, perf: realAvif.perf });
        check('AVIF 体积 vs PNG/VTC1（2K 4 通道）与渲染一致性（AVIF vs PNG/VTC1 强差异 < 1%）', s0?.bytes < realPng.info.materialInfo.real.bytes / 10 && s0?.bytes < realVtc1.info.materialInfo.real.bytes / 8 && avifVsPng.strongDiffRatio < 0.01 && avifVsVtc1.strongDiffRatio < 0.01 && realVtc1.info.materialInfo?.real?.format === 'vtc1' && realPng.info.materialInfo?.real?.format === 'png', { bytes: { avif: s0?.bytes, vtc1: realVtc1.info.materialInfo?.real?.bytes, png: realPng.info.materialInfo?.real?.bytes }, avifVsPng, avifVsVtc1, vtc1VsPng, loadMs: { avif: s0?.loadMs, vtc1: realVtc1.info.materialInfo?.real?.loadMs, png: realPng.info.materialInfo?.real?.loadMs } });
        check('真实贴图 1K/2K 切换（1K AVIF 体积更小、分辨率 1024²、画面有差异）', real1k.zeroErrors && real1k.info.materialInfo?.real?.format === 'avif' && real1k.info.materialInfo?.real?.resolution === '1k' && real1k.info.materialInfo?.real?.channels.every((c) => c.width === 1024) && real1k.info.materialInfo?.real?.bytes === 335284 && resDiff.diffPixels > 0, { oneK: real1k.info.materialInfo?.real ? { bytes: real1k.info.materialInfo.real.bytes, loadMs: real1k.info.materialInfo.real.loadMs } : null, twoK: s0 ? { bytes: s0.bytes, loadMs: s0.loadMs } : null, resDiff });
        bcStats = realVtc1.info.materialInfo?.real;
        const rgbaStats = realVtc1Rgba.info.materialInfo?.real;

        check('核心冲刺 C：VTC1 BC 直传（BC1/BC5/BC4x3 + mip 链）vs RGBA8 回退：4/4 通道直传、<30% GPU 字节、纹理显存显著下降、画质强差异 < 1%', realVtc1.zeroErrors && realVtc1Rgba.zeroErrors && bcStats?.gpuDirectChannels === 4 && rgbaStats?.gpuDirectChannels === 0 && bcStats?.decodedRgbaBytes === 0 && rgbaStats?.decodedRgbaBytes === 67108864 && bcStats.gpuBytes < rgbaStats.gpuBytes * 0.3 && realVtc1.info.memory.textureMemory < realVtc1Rgba.info.memory.textureMemory * 0.55 && bcVsRgba.strongDiffRatio < 0.01, { bc: { gpuDirectChannels: bcStats?.gpuDirectChannels, gpuBytes: bcStats?.gpuBytes, decodedRgbaBytes: bcStats?.decodedRgbaBytes, loadMs: bcStats?.loadMs, textureMemory: Math.round(realVtc1.info.memory.textureMemory), deviceTotal: Math.round(realVtc1.info.memory.deviceTotalMemory), formats: bcStats?.channels.map((c) => ({ channel: c.channel, formats: c.gpu?.formats })) }, rgba: { gpuDirectChannels: rgbaStats?.gpuDirectChannels, gpuBytes: rgbaStats?.gpuBytes, decodedRgbaBytes: rgbaStats?.decodedRgbaBytes, loadMs: rgbaStats?.loadMs, textureMemory: Math.round(realVtc1Rgba.info.memory.textureMemory), deviceTotal: Math.round(realVtc1Rgba.info.memory.deviceTotalMemory) }, diff: bcVsRgba });
        // 核心冲刺 E2：BC mip Worker 路径（默认 auto）vs 旧同步（mip=sync）；像素逐字节一致、加载更快、主线程阻塞 0
        workerMip = bcStats?.mip;
        syncStats = realVtc1Sync.info.materialInfo?.real;
        syncMip = syncStats?.mip;

        check('核心冲刺 E2：VTC1 BC mip 重编码走贴图 Worker（默认 auto）：4/4 通道 Worker、主线程阻塞 0、加载快于同步、像素/显存与同步一致', realVtc1.zeroErrors && realVtc1Sync.zeroErrors && workerMip?.mode === 'auto' && workerMip?.workerJobs === 4 && workerMip?.syncFallbacks === 0 && workerMip?.mainThreadBlockMs === 0 && workerMip?.workerMs > 0 && syncMip?.syncFallbacks === 4 && syncMip?.workerJobs === 0 && syncMip?.mainThreadBlockMs > 0 && bcStats?.gpuDirectChannels === 4 && workerVsSync.strongDiffPixels === 0 && bcStats?.gpuBytes === syncStats?.gpuBytes && Math.round(realVtc1.info.memory.textureMemory) === Math.round(realVtc1Sync.info.memory.textureMemory) && bcStats.loadMs < syncStats.loadMs, { worker: { loadMs: bcStats?.loadMs, mip: workerMip, gpuBytes: bcStats?.gpuBytes, textureMemory: Math.round(realVtc1.info.memory.textureMemory) }, sync: { loadMs: syncStats?.loadMs, mip: syncMip, gpuBytes: syncStats?.gpuBytes, textureMemory: Math.round(realVtc1Sync.info.memory.textureMemory) }, diff: workerVsSync });
        // 核心冲刺 E2：离线预生成 VTCM 缓存（`<vtc1>.mip`，?mip=pregen）4/4 命中、不触发 Worker、主线程阻塞 0、像素/显存与 Worker/同步一致
        if (realVtc1Pregen)
        {
            const pregenStats = realVtc1Pregen.info.materialInfo?.real;
            const pregenMip = pregenStats?.mip;
            const pregenSidecarBytes = ['baseColor', 'normal', 'orm', 'emissive'].reduce((sum, c) => sum + statSync(resolve(resourcesDir, `real/2k/vtc1/${c}.vtc1.mip`)).size, 0);

            check('核心冲刺 E2：离线预生成 VTCM 缓存（?mip=pregen）：4/4 通道命中、Worker 任务 0、主线程阻塞 0、像素/显存与 Worker/同步一致', realVtc1Pregen.zeroErrors && pregenMip?.pregenHits === 4 && pregenMip?.pregenMisses === 0 && pregenMip?.pregenBytes === pregenSidecarBytes && pregenMip?.workerJobs === 0 && pregenMip?.mainThreadBlockMs === 0 && pregenStats?.gpuDirectChannels === 4 && pregenStats?.gpuBytes === bcStats?.gpuBytes && workerVsPregen.strongDiffPixels === 0 && Math.round(realVtc1Pregen.info.memory.textureMemory) === Math.round(realVtc1.info.memory.textureMemory) && pregenStats.loadMs < syncStats.loadMs, { pregen: { loadMs: pregenStats?.loadMs, mip: pregenMip, gpuBytes: pregenStats?.gpuBytes, textureMemory: Math.round(realVtc1Pregen.info.memory.textureMemory), sidecarBytes: pregenSidecarBytes }, syncLoadMs: syncStats?.loadMs, diff: workerVsPregen });
        }
        else
        {
            check('核心冲刺 E2：离线预生成 VTCM 缓存（跳过；本地未生成 `<channel>.vtc1.mip`：node tools/vgm-offline/vtc1-mip-cache.mjs --dir <res>/2k/vtc1）', true, { skipped: true, reason: 'real/2k/vtc1/*.vtc1.mip 不存在（缓存 sidecar 本地生成、不入库）' });
        }
        // 核心冲刺 E2：AVIF 2K 解码走贴图 Worker（默认）vs texdec=main 主线程解码：像素/显存一致、Worker 解码任务 4、主线程阻塞 0
        avifDecode = realAvif.info.materialInfo?.real?.decode;
        avifMainDecode = realAvifMain.info.materialInfo?.real?.decode;

        check('核心冲刺 E2：AVIF 2K 解码走贴图 Worker（默认）：4/4 通道 Worker 解码、主线程阻塞 0、与 texdec=main 像素强差异 0、显存一致', realAvif.zeroErrors && realAvifMain.zeroErrors && avifDecode?.workerJobs === 4 && avifDecode?.mainThreadBlockMs === 0 && avifDecode?.workerMs > 0 && avifMainDecode?.workerJobs === 0 && avifMainDecode?.mainJobs === 4 && avifMainDecode?.mainThreadBlockMs > 0 && avifWorkerVsMain.strongDiffPixels === 0 && Math.round(realAvif.info.memory.textureMemory) === Math.round(realAvifMain.info.memory.textureMemory), { worker: { decode: avifDecode, loadMs: realAvif.info.materialInfo?.real?.loadMs, textureMemory: Math.round(realAvif.info.memory.textureMemory) }, main: { decode: avifMainDecode, loadMs: realAvifMain.info.materialInfo?.real?.loadMs, textureMemory: Math.round(realAvifMain.info.memory.textureMemory) }, diff: avifWorkerVsMain });

        // 核心冲刺 C：示例默认 auto = 1K AVIF（随仓库小样）；无 AVIF 支持（noavif=1）回退本地 1K PNG（缺失则程序化）
        realAuto1k = await openCase('parity-real-auto-1k', { ssao: '1', assetmat: 'auto', texfmt: 'auto', texres: '1k' }, {});
        realNoAvif = await openCase('parity-real-auto-noavif', { ssao: '1', assetmat: 'auto', texfmt: 'auto', texres: '1k', noavif: '1' }, {});
        const autoStats = realAuto1k.info.materialInfo;
        const noAvifStats = realNoAvif.info.materialInfo;

        check('核心冲刺 C：auto 默认 1K AVIF（随仓库小样，335,284 B）加载 0 error；noavif=1 跳过 AVIF 回退 PNG（无 PNG/VTC1 时回退程序化）', realAuto1k.zeroErrors && realNoAvif.zeroErrors && autoStats?.source === 'real' && autoStats?.real?.format === 'avif' && autoStats?.real?.resolution === '1k' && autoStats?.real?.bytes === 335284 && autoStats?.real?.channels.every((c) => c.width === 1024) && (noAvifStats?.real?.format === 'png' || noAvifStats?.source === 'fallback-procedural') && noAvifStats?.real?.channels.every((c) => !c.failedCandidates.some((f) => f.startsWith('avif:'))), { auto: autoStats?.real ? { source: autoStats.source, format: autoStats.real.format, bytes: autoStats.real.bytes, resolution: autoStats.real.resolution, loadMs: autoStats.real.loadMs } : null, noavif: noAvifStats?.real ? { source: noAvifStats.source, format: noAvifStats.real.format, bytes: noAvifStats.real.bytes, loadMs: noAvifStats.real.loadMs } : { source: noAvifStats?.source, notice: noAvifStats?.notice } });

        // 真实素材缺失 → 自动回退程序化 VTC1（拦截 real/* 请求）
        realFallback = await openCase('parity-real-fallback', { ssao: '1', assetmat: 'real', texfmt: 'auto', texres: '2k' }, { abortReal: true });
        check('真实素材缺失回退：回退程序化 VTC1（fallback-procedural + HUD notice + 0 page/validation/应用 error；预期 404 网络日志不计）', realFallback.zeroErrors && realFallback.info.materialInfo?.source === 'fallback-procedural' && /回退/.test(realFallback.info.materialInfo?.notice ?? '') && realFallback.info.materialInfo?.textures?.loaded === 4 && realFallback.info.diagnostics.pageErrors.length === 0 && realFallback.info.diagnostics.validationErrors.length === 0 && realFallback.info.diagnostics.consoleErrors.length === 0, { materialInfo: realFallback.info.materialInfo, pageErrors: realFallback.info.diagnostics.pageErrors, validationErrors: realFallback.info.diagnostics.validationErrors, consoleErrors: realFallback.info.diagnostics.consoleErrors });
    }
    else
    {
        check('真实 PBR 素材本地存在性（跳过真实贴图验收；干净 clone 默认程序化 VTC1）', true, { skipped: true, reason: 'resources/virtual-mesh/real/ 不存在（大素材不入库）' });
    }

    // 运行时切换 API（材质来源/格式/分辨率/阴影贴图尺寸）
    const switchCase = await openCase('parity-128-switch', { ssao: '1' }, { switchTest: true });
    const sw = switchCase.info.switchResult?.[0];
    const swVtc1 = switchCase.info.switchResult?.[1];
    const sw1k = switchCase.info.switchResult?.[2];
    const swShadow = switchCase.info.switchResult?.[3];
    check('示例可切换：setMaterialSource / setTextureFormat / setTextureResolution / setShadowMapSize 生效且 0 error', switchCase.zeroErrors && !!sw && sw.materialSource === 'real' && (sw.real !== null || (sw.notice ?? '').length > 0) && !!swShadow && swShadow.shadow1024 === 1024 && swShadow.state === 1024 && switchCase.info.materialInfo?.materialSource === 'procedural' && switchCase.info.shadow.mapSize === 2048, { sw, swVtc1, sw1k, swShadow, finalMaterial: switchCase.info.materialInfo?.source, finalShadow: switchCase.info.shadow });

    // 10M+（本地资产存在时）
    let big = null;
    let bigMetrics = null;

    if (bigAvailable)
    {
        const bigQuery = {
            asset: bigAssetRel,
            pbr: '1',
            shadows: '1',
            ssao: '1',
            tricull: '1',
            tricullcap: '2000000',
            ibl: '1',
            aa: 'fxaa',
            sharedshadow: '1',
            assetmat: realAssetsPresent ? 'real' : 'procedural',
            texfmt: 'auto',
            texres: '2k',
        };
        const bigAll = await openCase('parity-10m-all', bigQuery, { perf: true, hudShot: true });
        const bigBase = await openCase('parity-10m-base', { asset: bigAssetRel, ibl: '0', aa: 'none' }, { perf: true });

        bigBaseCase = bigBase;

        big = bigAll;
        bigMetrics = {
            loadMs: bigAll.loadMs,
            baseLoadMs: bigBase.loadMs,
            sourceTriangles: bigAll.info.loadStats?.sourceTriangles ?? null,
            assetBytes: bigAll.info.loadStats?.assetBytes ?? null,
            selectedClusters: bigAll.info.selectedClusters,
            visibleTriangles: bigAll.info.visibleTriangles,
            cullRate: bigAll.info.cullRate,
            bucketCounts: bigAll.info.bucketCounts,
            occlusion: bigAll.info.occlusion,
            triCull: bigAll.info.triCull,
            shadow: bigAll.info.shadow,
            gtao: bigAll.info.phaseC.gtao,
            qualityBytes: bigAll.info.memory?.qualityBytes,
            deviceTotalMemory: bigAll.info.memory?.deviceTotalMemory,
            deviceBufferMemory: bigAll.info.memory?.deviceBufferMemory,
            textureMemory: bigAll.info.memory?.textureMemory,
            perf: bigAll.perf,
            basePerf: bigBase.perf,
            materialInfo: bigAll.info.materialInfo?.real ? { format: bigAll.info.materialInfo.real.format, bytes: bigAll.info.materialInfo.real.bytes, loadMs: bigAll.info.materialInfo.real.loadMs } : { source: bigAll.info.materialInfo?.source },
            diffVsBase: comparePng(bigBase.shotBuf, bigAll.shotBuf, { foregroundOnly: true }),
            shotFile: bigAll.shotFile,
            hudFile: bigAll.hudFile,
            zeroErrors: bigAll.zeroErrors && bigBase.zeroErrors,
        };
        check('10M+（本地 citadel_1024）全开：0 error、2048² 阴影、GTAO、逐三角形剔除 overflow=0', bigAll.zeroErrors && bigBase.zeroErrors && bigAll.info.shadow.enabled === true && bigAll.info.shadow.mapSize === 2048 && bigAll.info.phaseC.gtao.enabled === true && bigAll.info.triCull != null && bigAll.info.triCull.overflow === 0 && bigAll.info.shadow.mode === 'shared' && bigAll.info.triCull.visibleTriangles > 0 && bigAll.info.loadStats?.sourceTriangles === 12582912, { metrics: bigMetrics });
    }
    else
    {
        check('10M+ 本地资产（跳过；大资产不入库，按 docs 命令本地放置后 --big）', true, { skipped: true, reason: 'resources/virtual-mesh/citadel_1024.{vgc,vgm} 不存在或未传 --big' });
    }

    report.metrics = {
        standard: {
            base: { shadow: base.info.shadow, gtao: base.info.phaseC.gtao, material: base.info.material, qualityBytes: base.info.memory?.qualityBytes, deviceTotalMemory: base.info.memory?.deviceTotalMemory, perf: base.perf, shotFile: base.shotFile, hudFile: base.hudFile, shotStats: base.shotStats, zeroErrors: base.zeroErrors },
            gtao: { diffVsBase: gtaoDiff, gtao: gtao.info.phaseC.gtao, scale: gtaoScale, qualityBytes: gtao.info.memory?.qualityBytes, deviceTotalMemory: gtao.info.memory?.deviceTotalMemory, perf: gtao.perf, shotFile: gtao.shotFile, hudFile: gtao.hudFile, shotStats: gtao.shotStats, zeroErrors: gtao.zeroErrors },
            gtaoLegacy: { diffVs2mip: gtao2mipVsLegacy, gtao: gtaoLegacy.info.phaseC.gtao, qualityBytes: gtaoLegacy.info.memory?.qualityBytes, deviceTotalMemory: gtaoLegacy.info.memory?.deviceTotalMemory, perf: gtaoLegacy.perf, shotFile: gtaoLegacy.shotFile, shotStats: gtaoLegacy.shotStats, zeroErrors: gtaoLegacy.zeroErrors },
            shadow1024: { diffVsBase: shadowDiff, shadow: shadow1024.info.shadow, qualityBytes: shadow1024.info.memory?.qualityBytes, perf: shadow1024.perf, shotFile: shadow1024.shotFile, shotStats: shadow1024.shotStats, zeroErrors: shadow1024.zeroErrors },
            real: realAvif ? {
                avif2k: { stats: realAvif.info.materialInfo?.real, perf: realAvif.perf, qualityBytes: realAvif.info.memory?.qualityBytes, deviceTotalMemory: realAvif.info.memory?.deviceTotalMemory, textureMemory: realAvif.info.memory?.textureMemory, shotFile: realAvif.shotFile, hudFile: realAvif.hudFile, shotStats: realAvif.shotStats, zeroErrors: realAvif.zeroErrors },
                avif2kMain: { stats: realAvifMain.info.materialInfo?.real, textureMemory: realAvifMain.info.memory?.textureMemory, deviceTotalMemory: realAvifMain.info.memory?.deviceTotalMemory, shotFile: realAvifMain.shotFile, zeroErrors: realAvifMain.zeroErrors },
                vtc1: { stats: realVtc1.info.materialInfo?.real, perf: realVtc1.perf, textureMemory: realVtc1.info.memory?.textureMemory, deviceTotalMemory: realVtc1.info.memory?.deviceTotalMemory, shotFile: realVtc1.shotFile, zeroErrors: realVtc1.zeroErrors },
                vtc1Sync: { stats: realVtc1Sync.info.materialInfo?.real, textureMemory: realVtc1Sync.info.memory?.textureMemory, deviceTotalMemory: realVtc1Sync.info.memory?.deviceTotalMemory, shotFile: realVtc1Sync.shotFile, zeroErrors: realVtc1Sync.zeroErrors },
                vtc1Pregen: realVtc1Pregen ? { stats: realVtc1Pregen.info.materialInfo?.real, textureMemory: realVtc1Pregen.info.memory?.textureMemory, deviceTotalMemory: realVtc1Pregen.info.memory?.deviceTotalMemory, shotFile: realVtc1Pregen.shotFile, zeroErrors: realVtc1Pregen.zeroErrors } : null,
                vtc1Rgba: { stats: realVtc1Rgba.info.materialInfo?.real, textureMemory: realVtc1Rgba.info.memory?.textureMemory, deviceTotalMemory: realVtc1Rgba.info.memory?.deviceTotalMemory, shotFile: realVtc1Rgba.shotFile, zeroErrors: realVtc1Rgba.zeroErrors },
                png: { stats: realPng.info.materialInfo?.real, perf: realPng.perf, shotFile: realPng.shotFile, zeroErrors: realPng.zeroErrors },
                avif1k: { stats: real1k.info.materialInfo?.real, perf: real1k.perf, shotFile: real1k.shotFile, zeroErrors: real1k.zeroErrors },
                auto1k: { materialInfo: realAuto1k.info.materialInfo, textureMemory: realAuto1k.info.memory?.textureMemory, zeroErrors: realAuto1k.zeroErrors, shotFile: realAuto1k.shotFile },
                noAvif: { materialInfo: realNoAvif.info.materialInfo, zeroErrors: realNoAvif.zeroErrors, shotFile: realNoAvif.shotFile },
                fallback: { materialInfo: realFallback.info.materialInfo, zeroErrors: realFallback.zeroErrors, expectedNetwork404: true, pageErrors: realFallback.info.diagnostics.pageErrors, validationErrors: realFallback.info.diagnostics.validationErrors, consoleErrors: realFallback.info.diagnostics.consoleErrors },
                avifVsPng,
                avifVsVtc1,
                vtc1VsPng,
                bcVsRgba,
                res1kVs2k: resDiff,
                workerVsSync,
                workerVsPregen,
                avifWorkerVsMain,
            } : null,
            switch: { sw, swVtc1, sw1k, swShadow, zeroErrors: switchCase.zeroErrors },
        },
        big: bigMetrics,
        vmReference: {
            commit: '563e2b04',
            note: 'VM 数字仅参考、非同一资产同硬件/同口径不直接横比，未修改 VM 原始数据：单方向光 2048² + 5-tap rotated PCF；XeGTAO 半分辨率 2-Mip+LDS 双边去噪；真实素材 AVIF 4:4:4（compress-textures.py：42.92→20.95 MB、−51.2%、37.5–40 dB、法线 1.91°）；VM #1075 A2 同资产 citadel_1024 已记录（GPU 全帧 vs 本仓 shade/post 子集口径）',
        },
    };

    const allCases = [base, gtao, gtaoLegacy, shadow1024, realAvif, realAvifMain, realVtc1, realVtc1Sync, realVtc1Pregen, realVtc1Rgba, realPng, real1k, realAuto1k, realNoAvif, realFallback, switchCase, big, bigBaseCase].filter(Boolean);
    const cases128 = [base, gtao, gtaoLegacy, shadow1024, realAvif, realAvifMain, realVtc1, realVtc1Sync, realVtc1Pregen, realVtc1Rgba, realPng, real1k, realAuto1k, realNoAvif, realFallback, switchCase].filter(Boolean);
    const casesBig = [big, bigBaseCase].filter(Boolean);
    const cameraSha = (c) => (c.info.camera ? sha256Buffer(JSON.stringify(c.info.camera)) : null);
    const viewModelBase = {};
    const cameraBaseHash = cameraSha(base);
    const cameraBigHash = big ? cameraSha(big) : null;
    const cameraConsistent128 = cases128.every((c) => cameraSha(c) === cameraBaseHash);
    const cameraConsistentBig = !big || casesBig.every((c) => cameraSha(c) === cameraBigHash);

    for (const c of allCases)
    {
        viewModelBase[c.name] = { camera: c.info.camera, cameraSha256: cameraSha(c), loadMs: +c.loadMs.toFixed(1), zeroErrors: c.zeroErrors, query: c.query };
    }
    report.screenshots = allCases.map((c) => ({
        name: c.name,
        shotFile: c.shotFile,
        shotSha256: c.shotSha256,
        hudFile: c.hudFile,
        hudSha256: c.hudSha256,
        shotStats: c.shotStats,
        cameraSha256: cameraSha(c),
        width: viewportW,
        height: viewportH,
    }));
    report.cases = viewModelBase;
    report.checks = checks;
    report.summary = { total: checks.length, passed: checks.filter((c) => c.pass).length, failed: checks.filter((c) => !c.pass).length };

    const pickDiff = (d) => (d ? {
        width: d.width, height: d.height, pixels: d.pixels,
        diffPixels: d.diffPixels, diffRatio: d.diffRatio, diffRatioPct: d.diffRatioPct,
        strongDiffPixels: d.strongDiffPixels, strongDiffRatio: d.strongDiffRatio, strongDiffRatioPct: d.strongDiffRatioPct,
        meanAbsDiff: d.meanAbsDiff, maxDiff: d.maxDiff,
        darkenedPixels: d.darkenedPixels, brightenedPixels: d.brightenedPixels, psnrDb: d.psnrDb, ssim: d.ssim,
    } : null);
    const actualCanonical = {
        checks: { total: report.summary.total, passed: report.summary.passed, failed: report.summary.failed },
        cameraBaseHash,
        cameraBase: base.info.camera,
        cameraBigHash,
        cameraBig: big?.info.camera ?? null,
        cameraConsistent128,
        cameraConsistentBig,
        cameraConsistent: cameraConsistent128 && cameraConsistentBig,
        gtao: {
            enabled: gtao.info.phaseC.gtao.enabled,
            technique: gtao.info.phaseC.gtao.technique,
            radiusWorld1x: +gtao.info.phaseC.gtao.radiusWorld.toFixed(9),
            strength: +gtao.info.phaseC.gtao.strength.toFixed(6),
            scaleRatio: gtaoScale ? +gtaoScale['1'].ratio.toFixed(9) : null,
            diff: pickDiff(gtaoDiff),
            quality: {
                gtaoTargetsBytes: gtao.info.memory.qualityBytes.gtaoTargets,
                gtaoTargetsMiB: +(gtao.info.memory.qualityBytes.gtaoTargets / 1048576).toFixed(2),
                gtaoDepthPyramidBytes: gtao.info.memory.qualityBytes.gtaoDepthPyramid,
                baseTotalBytes: base.info.memory.qualityBytes.total,
                gtaoTotalBytes: gtao.info.memory.qualityBytes.total,
                deltaBytes: gtao.info.memory.qualityBytes.total - base.info.memory.qualityBytes.total,
            },
            deviceTotalBytes: { base: Math.round(base.info.memory.deviceTotalMemory), gtao: Math.round(gtao.info.memory.deviceTotalMemory) },
            legacy: {
                technique: gtaoLegacy.info.phaseC.gtao.technique,
                diffVs2mip: pickDiff(gtao2mipVsLegacy),
                quality: {
                    gtaoTargetsBytes: gtaoLegacy.info.memory.qualityBytes.gtaoTargets,
                    gtaoDepthPyramidBytes: gtaoLegacy.info.memory.qualityBytes.gtaoDepthPyramid,
                    totalBytes: gtaoLegacy.info.memory.qualityBytes.total,
                },
                deviceTotalBytes: Math.round(gtaoLegacy.info.memory.deviceTotalMemory),
            },
        },
        shadow: {
            defaultMapSize: base.info.shadow.mapSize,
            fallbackMapSize: shadow1024.info.shadow.mapSize,
            mapBytes2048: base.info.memory.qualityBytes.shadowMap,
            mapBytes1024: shadow1024.info.memory.qualityBytes.shadowMap,
            diff: pickDiff(shadowDiff),
        },
        real: realAvif ? {
            avif2kBytes: realAvif.info.materialInfo.real.bytes,
            vtc1Bytes: realVtc1.info.materialInfo.real.bytes,
            pngBytes: realPng.info.materialInfo.real.bytes,
            avif1kBytes: real1k.info.materialInfo.real.bytes,
            avif2kChannels: realAvif.info.materialInfo.real.channels.map((c) => ({ channel: c.channel, bytes: c.bytes, width: c.width, height: c.height })),
            avifVsPng: pickDiff(avifVsPng),
            avifVsVtc1: pickDiff(avifVsVtc1),
            vtc1VsPng: pickDiff(vtc1VsPng),
            res1kVs2k: pickDiff(resDiff),
            bc: {
                direct: {
                    gpuDirectChannels: realVtc1.info.materialInfo.real.gpuDirectChannels,
                    gpuBytes: realVtc1.info.materialInfo.real.gpuBytes,
                    decodedRgbaBytes: realVtc1.info.materialInfo.real.decodedRgbaBytes,
                    channels: realVtc1.info.materialInfo.real.channels.map((c) => ({ channel: c.channel, formats: c.gpu?.directCompressed ? c.gpu.formats : null })),
                    textureMemory: Math.round(realVtc1.info.memory.textureMemory),
                    deviceTotalBytes: Math.round(realVtc1.info.memory.deviceTotalMemory),
                },
                rgba8: {
                    gpuDirectChannels: realVtc1Rgba.info.materialInfo.real.gpuDirectChannels,
                    gpuBytes: realVtc1Rgba.info.materialInfo.real.gpuBytes,
                    decodedRgbaBytes: realVtc1Rgba.info.materialInfo.real.decodedRgbaBytes,
                    formats: realVtc1Rgba.info.materialInfo.real.channels.map((c) => ({ channel: c.channel, formats: c.gpu?.formats })),
                    textureMemory: Math.round(realVtc1Rgba.info.memory.textureMemory),
                    deviceTotalBytes: Math.round(realVtc1Rgba.info.memory.deviceTotalMemory),
                },
                diffVsRgba8: pickDiff(bcVsRgba),
                mipE2: {
                    worker: {
                        mode: workerMip?.mode ?? null,
                        workerJobs: workerMip?.workerJobs ?? null,
                        syncFallbacks: workerMip?.syncFallbacks ?? null,
                        workerMs: workerMip ? +workerMip.workerMs.toFixed(3) : null,
                        mainThreadBlockMs: workerMip?.mainThreadBlockMs ?? null,
                        gpuBytes: bcStats?.gpuBytes ?? null,
                        textureMemory: Math.round(realVtc1.info.memory.textureMemory),
                        channels: bcStats?.channels.map((c) => ({ channel: c.channel, mipSource: c.gpu?.mipSource ?? null })) ?? null,
                    },
                    sync: {
                        workerJobs: syncMip?.workerJobs ?? null,
                        syncFallbacks: syncMip?.syncFallbacks ?? null,
                        mainThreadBlockMs: syncMip ? +syncMip.mainThreadBlockMs.toFixed(3) : null,
                        gpuBytes: syncStats?.gpuBytes ?? null,
                        textureMemory: Math.round(realVtc1Sync.info.memory.textureMemory),
                    },
                    pregen: realVtc1Pregen ? {
                        pregenHits: realVtc1Pregen.info.materialInfo.real.mip.pregenHits,
                        pregenMisses: realVtc1Pregen.info.materialInfo.real.mip.pregenMisses,
                        pregenBytes: realVtc1Pregen.info.materialInfo.real.mip.pregenBytes,
                        workerJobs: realVtc1Pregen.info.materialInfo.real.mip.workerJobs,
                        mainThreadBlockMs: realVtc1Pregen.info.materialInfo.real.mip.mainThreadBlockMs,
                        gpuBytes: realVtc1Pregen.info.materialInfo.real.gpuBytes,
                        textureMemory: Math.round(realVtc1Pregen.info.memory.textureMemory),
                    } : null,
                    diffWorkerVsSync: pickDiff(workerVsSync),
                    diffWorkerVsPregen: pickDiff(workerVsPregen),
                },
                decodeWorkerE2: {
                    worker: {
                        workerJobs: avifDecode?.workerJobs ?? null,
                        mainJobs: avifDecode?.mainJobs ?? null,
                        workerMs: avifDecode ? +avifDecode.workerMs.toFixed(3) : null,
                        mainThreadBlockMs: avifDecode?.mainThreadBlockMs ?? null,
                        textureMemory: Math.round(realAvif.info.memory.textureMemory),
                    },
                    main: {
                        workerJobs: avifMainDecode?.workerJobs ?? null,
                        mainJobs: avifMainDecode?.mainJobs ?? null,
                        mainThreadBlockMs: avifMainDecode ? +avifMainDecode.mainThreadBlockMs.toFixed(3) : null,
                        textureMemory: Math.round(realAvifMain.info.memory.textureMemory),
                    },
                    diffWorkerVsMain: pickDiff(avifWorkerVsMain),
                },
            },
            auto1k: {
                source: realAuto1k.info.materialInfo.source,
                format: realAuto1k.info.materialInfo.real?.format ?? null,
                resolution: realAuto1k.info.materialInfo.real?.resolution ?? null,
                bytes: realAuto1k.info.materialInfo.real?.bytes ?? null,
                channels: realAuto1k.info.materialInfo.real?.channels.map((c) => ({ channel: c.channel, width: c.width, height: c.height, format: c.format })) ?? null,
                textureMemory: Math.round(realAuto1k.info.memory.textureMemory),
            },
            noAvif: {
                source: realNoAvif.info.materialInfo.source,
                format: realNoAvif.info.materialInfo.real?.format ?? null,
                bytes: realNoAvif.info.materialInfo.real?.bytes ?? null,
                avifCandidatesSkipped: realNoAvif.info.materialInfo.real
                    ? realNoAvif.info.materialInfo.real.channels.every((c) => !c.failedCandidates.some((f) => f.startsWith('avif:')))
                    : true,
            },
            fallbackSource: realFallback.info.materialInfo.source,
            fallbackLoaded: realFallback.info.materialInfo.textures.loaded,
            fallbackNoticeHasBack: /回退/.test(realFallback.info.materialInfo.notice ?? ''),
            deviceTotalBytesBase: Math.round(base.info.memory.deviceTotalMemory),
            deviceTotalBytesReal: Math.round(realAvif.info.memory.deviceTotalMemory),
            textureMemoryBytesReal: Math.round(realAvif.info.memory.textureMemory),
            offlineTotals: offlineRealAssets ? { '2k': offlineRealAssets.resolutions['2k'].totals, '1k': offlineRealAssets.resolutions['1k'].totals } : null,
        } : null,
        big: bigMetrics ? {
            sourceTriangles: bigMetrics.sourceTriangles,
            assetBytes: bigMetrics.assetBytes,
            selectedClusters: bigMetrics.selectedClusters,
            visibleTriangles: bigMetrics.visibleTriangles,
            cullRate: +bigMetrics.cullRate.toFixed(4),
            occlusion: {
                phase1Occluded: bigMetrics.occlusion.phase1Occluded,
                phase2Rescued: bigMetrics.occlusion.phase2Rescued,
                occlusionCulled: bigMetrics.occlusion.occlusionCulled,
            },
            triCull: {
                inputTriangles: bigMetrics.triCull.inputTriangles,
                visibleTriangles: bigMetrics.triCull.visibleTriangles,
                storedTriangles: bigMetrics.triCull.storedTriangles,
                overflow: bigMetrics.triCull.overflow,
                cullRate: +bigMetrics.triCull.cullRate.toFixed(4),
                drawArgs: bigMetrics.triCull.drawArgs,
            },
            shadowMapSize: bigMetrics.shadow.mapSize,
            shadowMode: bigMetrics.shadow.mode,
            gtaoEnabled: bigMetrics.gtao.enabled,
            qualityBytes: bigMetrics.qualityBytes,
            qualityTotalMiB: +(bigMetrics.qualityBytes.total / 1048576).toFixed(2),
            deviceTotalBytes: Math.round(bigMetrics.deviceTotalMemory),
            deviceTotalMiB: +(bigMetrics.deviceTotalMemory / 1048576).toFixed(1),
            deviceBufferBytes: Math.round(bigMetrics.deviceBufferMemory),
            textureMemoryBytes: Math.round(bigMetrics.textureMemory),
            diffVsBase: pickDiff(bigMetrics.diffVsBase),
            material: bigMetrics.materialInfo
                ? { format: bigMetrics.materialInfo.format ?? null, bytes: bigMetrics.materialInfo.bytes ?? null }
                : null,
        } : null,
        screenshots: report.screenshots.map((s) => ({ name: s.name, shotFile: s.shotFile, hudFile: s.hudFile, shotStats: s.shotStats })),
    };
    const timingActual = {
        loadMs: {
            // 贴图材质加载墙钟（4 通道并行；不含页面模块加载）；10M+ 为整页 goto→ready 墙钟
            avif2k: realAvif?.info.materialInfo?.real?.loadMs ?? null,
            avif2kMain: realAvifMain?.info.materialInfo?.real?.loadMs ?? null,
            vtc1: realVtc1?.info.materialInfo?.real?.loadMs ?? null,
            vtc1Sync: realVtc1Sync?.info.materialInfo?.real?.loadMs ?? null,
            vtc1Pregen: realVtc1Pregen?.info.materialInfo?.real?.loadMs ?? null,
            vtc1Rgba: realVtc1Rgba?.info.materialInfo?.real?.loadMs ?? null,
            png: realPng?.info.materialInfo?.real?.loadMs ?? null,
            avif1k: real1k?.info.materialInfo?.real?.loadMs ?? null,
            auto1k: realAuto1k?.info.materialInfo?.real?.loadMs ?? null,
            noAvif: realNoAvif?.info.materialInfo?.real?.loadMs ?? null,
            bigMaterial: bigMetrics?.materialInfo?.loadMs ?? null,
            big: big?.loadMs ?? null,
            bigBase: bigBaseCase?.loadMs ?? null,
        },
        perfMs: Object.fromEntries([
            ['base', base], ['gtao', gtao], ['gtaoLegacy', gtaoLegacy], ['shadow1024', shadow1024], ['real2kAvif', realAvif], ['big', big], ['bigBase', bigBaseCase],
        ].filter(([, c]) => !!c?.perf).map(([k, c]) => [k, {
            submitP50: c.perf.submitMs.p50,
            submitP95: c.perf.submitMs.p95,
            rafP50: c.perf.rafMs.p50,
            rafP95: c.perf.rafMs.p95,
            gpuDoneP50: c.perf.gpuDoneWaitMs.p50,
            gpuDoneP95: c.perf.gpuDoneWaitMs.p95,
        }])),
    };
    const deepCompare = (expected, actual, path, out) =>
    {
        if (expected === null || typeof expected !== 'object')
        {
            if (typeof expected === 'number' && typeof actual === 'number')
            {
                const tol = Math.max(1e-6, Math.abs(expected) * 1e-6);

                if (Math.abs(expected - actual) > tol) out.push(`${path}: expected ${expected}, actual ${actual}`);
            }
            else if (expected !== actual)
            {
                out.push(`${path}: expected ${JSON.stringify(expected)}, actual ${JSON.stringify(actual)}`);
            }

            return;
        }
        if (Array.isArray(expected))
        {
            if (!Array.isArray(actual) || actual.length !== expected.length)
            {
                out.push(`${path}: array length mismatch expected ${expected.length} actual ${Array.isArray(actual) ? actual.length : typeof actual}`);

                return;
            }
            expected.forEach((v, i) => deepCompare(v, actual[i], `${path}[${i}]`, out));

            return;
        }
        if (!actual || typeof actual !== 'object')
        {
            out.push(`${path}: expected object, actual ${JSON.stringify(actual)}`);

            return;
        }
        for (const k of Object.keys(expected))
        {
            if (!(k in actual))
            {
                out.push(`${path}.${k}: missing in actual`);
                continue;
            }
            deepCompare(expected[k], actual[k], `${path}.${k}`, out);
        }
    };
    const mismatches = [];
    const timingItems = [];

    if (canonicalSpec?.expected)
    {
        deepCompare(canonicalSpec.expected, actualCanonical, 'expected', mismatches);
    }
    if (canonicalSpec?.timingBounds)
    {
        const bounds = canonicalSpec.timingBounds;
        const checkBound = (scope, metric, actual, range) =>
        {
            const pass = typeof actual === 'number' && Number.isFinite(actual) && Array.isArray(range) && actual >= range[0] && actual <= range[1];

            timingItems.push({ scope, metric, actual: typeof actual === 'number' ? +actual.toFixed(3) : actual, bounds: range, pass });
        };

        for (const [key, range] of Object.entries(bounds.loadMs ?? {})) checkBound('loadMs', key, timingActual.loadMs[key], range);
        for (const [caseName, vals] of Object.entries(timingActual.perfMs))
        {
            for (const [metric, range] of Object.entries(bounds.perfMs ?? {})) checkBound(caseName, metric, vals[metric], range);
        }
    }
    const timingBoundsPass = timingItems.every((i) => i.pass);
    const expectedMatch = canonicalSpec?.expected ? mismatches.length === 0 : null;
    const canonicalCheck = {
        canonicalFile: args.canonical ? String(args.canonical).replace(/\\/g, '/') : null,
        canonicalPresent: !!canonicalSpec,
        expectedMatch,
        mismatches,
        timingBoundsPass: timingItems.length > 0 ? timingBoundsPass : null,
        timingItems,
    };
    const canonicalFail = !!canonicalSpec && (expectedMatch === false || (timingItems.length > 0 && !timingBoundsPass));

    report.canonicalActual = actualCanonical;
    report.timingActual = timingActual;
    report.meta.canonicalCheck = canonicalCheck;

    writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 2));
    writeFileSync(join(outDir, 'run.log'), `${runLog.join('\n')}\n`);
    log(`RESULT: ${report.summary.failed === 0 && !canonicalFail ? 'PASS' : 'FAIL'} (${report.summary.passed}/${report.summary.total} checks; gitHead=${gitHead}; dirty=${workingTreeDirty}; canonical=${canonicalSpec ? `expectedMatch=${expectedMatch},timingBoundsPass=${timingItems.length > 0 ? timingBoundsPass : 'n/a'}` : 'not-checked'})`);
    await browser.close();
    process.exitCode = report.summary.failed === 0 && !canonicalFail ? 0 : 1;
}

try
{
    await main();
}
catch (err)
{
    log(`FATAL: ${err instanceof Error ? err.stack || err.message : String(err)}`);
    await browser.close().catch(() => {});
    process.exitCode = 1;
}
