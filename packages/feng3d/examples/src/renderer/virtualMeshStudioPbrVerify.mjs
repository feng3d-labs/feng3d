#!/usr/bin/env node
/* global process, console, URL, window, document, navigator, setTimeout */
/**
 * 同场景同材质同颜色对比自动验收脚本（VM Studio PBR 公平对比模式）。
 *
 * 对比对象：
 * - Before：feng3d 高级模式（PBR 贴图 + GTAO 2-Mip + 2048² 阴影 + cubemap IBL + ACES）；
 * - After：feng3d Studio PBR 公平对比模式（`VirtualMeshDemo?studio=1`，与 VM 单资产默认同着色/同光照/同天空/同输出编码）；
 * - Target：webgpu-virtual-mesh 线上单资产默认 Studio PBR（`?asset=basalt_citadel`）。
 *
 * 脚本在同机同 headless Chrome / 1440×840 DPR=1 / 同相机 / 同资产页数据条件下采集，
 * 计算逐像素 RGB/亮度/CIELAB ΔE76/SSIM/直方图/3×3 区域采样/前景掩膜指标，输出 report.json 与干净截图。
 * 详细口径与证据见 docs/virtual-mesh-same-asset.md（「同材质同颜色对比」节）。
 *
 * 用法（先起 dev server；资产 `basalt_citadel.vgc` 按 docs 放置于 resources/virtual-mesh/same-scene/，不入库）：
 *   npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3517
 *   node packages/feng3d/examples/src/renderer/virtualMeshStudioPbrVerify.mjs \
 *     --fg-url http://127.0.0.1:3517/src/renderer/VirtualMeshDemo.html \
 *     --out ./tmp/vm-studio-pbr-evidence
 * 可选：`--poses overview,spire_closeup,terrace_grazing,micro_relief`、`--skip-vm`（仅 feng3d）、
 *       `--vm-images <dir>`（复用本地已采集的 vm-<pose>-clean.png 目标图，不访问线上）、`--asset <相对路径>`。
 *
 * 许可：本脚本为 feng3d 原创（MIT）；Studio PBR 对齐公式来源与边界见 docs/virtual-mesh-same-asset.md。
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const { PNG } = require('pngjs');
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '../../../../..');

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
const FOV = 50;
const VIEW_W = 1440;
const VIEW_H = 840;
const POSES = {
    overview: { distance: 11.8, azimuth: 0.72, elevation: 0.26, target: [0, 1.45, 0] },
    spire_closeup: { distance: 4.5, azimuth: 0.58, elevation: 0.22, target: [0, 3.85, 0] },
    terrace_grazing: { distance: 6.2, azimuth: 2.15, elevation: 0.16, target: [-0.6, 1.4, 0.4] },
    micro_relief: { distance: 2.5, azimuth: -0.78, elevation: 0.24, target: [-2.2, 1.05, 2.1] },
};
const poseIds = String(args.poses || Object.keys(POSES).join(',')).split(',').filter((p) => POSES[p]);
const fgUrl = String(args['fg-url'] || 'http://127.0.0.1:3517/src/renderer/VirtualMeshDemo.html');
const asset = String(args.asset || '../../virtual-mesh/same-scene/basalt_citadel.vgc');
const vmUrl = String(args['vm-url'] || 'https://webgpu-virtual-mesh.neuralcolumn.com/?asset=basalt_citadel');
const outDir = resolve(String(args.out || './tmp/vm-studio-pbr-evidence'));
const vmImagesDir = args['vm-images'] ? resolve(String(args['vm-images'])) : null;
const skipVm = args['skip-vm'] === true || args['skip-vm'] === '1' || vmImagesDir !== null;
const chromeCandidates = [
    args.chrome,
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
].filter(Boolean);
const chromePath = chromeCandidates.find((p) => existsSync(p));
if (!chromePath) throw new Error('未找到 Chrome（可用 --chrome 或 CHROME_PATH 指定）');
if (poseIds.length === 0) throw new Error('未匹配到有效 pose；可选 ' + Object.keys(POSES).join(', '));
mkdirSync(outDir, { recursive: true });

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const f2 = (v, d = 2) => Number(v).toFixed(d);
/** 读取当前仓库提交与工作树清洁状态（证据绑定 final head 用；不写入本机绝对路径）。 */
function readGitMeta()
{
    try
    {
        const gitHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
        const status = execFileSync('git', ['status', '--porcelain'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
        const lines = status ? status.split(/\r?\n/).filter(Boolean) : [];

        return { gitHead, workingTreeDirty: lines.length > 0, workingTreeStatus: lines.slice(0, 20) };
    }
    catch (e)
    {
        return { gitHead: null, workingTreeDirty: null, gitError: String(e && e.message || e).slice(0, 300) };
    }
}
const STARTED_AT = new Date().toISOString();
const GIT_META = readGitMeta();
/** 证据中不写入本机绝对路径（--out/--vm-images/--chrome 等替换为占位符）。 */
function sanitizeCommand(argv)
{
    const script = basename(argv[1] || 'virtualMeshStudioPbrVerify.mjs');
    const args = argv.slice(2).map((a) =>
    {
        if (a === outDir) return '<out>';
        if (a === vmImagesDir) return '<vm-images>';
        if (a === chromePath) return '<chrome>';
        if (/^[A-Za-z]:[\\/]/.test(a) || a.startsWith('/') || a.startsWith('\\\\')) return '<local-path>';
        return a;
    });

    return [script, ...args].join(' ');
}
const clamp01 = (v) => Math.max(0, Math.min(1, v));
const smooth = (a, b, t) => { const c = clamp01((t - a) / (b - a)); return c * c * (3 - 2 * c); };
const mixv = (a, b, t) => a + (b - a) * t;

function lum(r, g, b) { return 0.2126 * r + 0.7152 * g + 0.0722 * b; }
function srgbToLin(v) { const c = v / 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }
function rgbToLab(r, g, b)
{
    const R = srgbToLin(r), G = srgbToLin(g), B = srgbToLin(b);
    const X = (0.4124564 * R + 0.3575761 * G + 0.1804375 * B) / 0.95047;
    const Y = (0.2126729 * R + 0.7151522 * G + 0.0721750 * B);
    const Z = (0.0193339 * R + 0.1191920 * G + 0.9503041 * B) / 1.08883;
    const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
    const fx = f(X), fy = f(Y), fz = f(Z);
    return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}
function percentile(sorted, p)
{
    if (!sorted.length) return 0;
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return sorted[idx];
}
function skyPixel(x, y, w, h)
{
    const u = (x + 0.5) / w, v = (y + 0.5) / h;
    const d = Math.hypot((u - 0.48) * 1.25, (v - 0.45) * 1.0);
    const top = [0.015, 0.022, 0.038], mid = [0.068, 0.088, 0.132], bot = [0.012, 0.015, 0.022], warm = [0.085, 0.058, 0.042];
    const st = smooth(0, 1, v), sd = smooth(0.04, 0.88, d);
    const rimWarmMask = Math.exp(-Math.pow((v - 0.56) * 4.5, 2));
    const rimWarmW = (1 - smooth(0.15, 0.95, d)) * 0.55;
    return [0, 1, 2].map((c) => Math.round(255 * clamp01(mixv(mid[c], mixv(top[c], bot[c], st), sd) + warm[c] * rimWarmMask * rimWarmW)));
}
function expectedEye(p)
{
    const ce = Math.cos(p.elevation), se = Math.sin(p.elevation);
    return [p.target[0] + p.distance * ce * Math.sin(p.azimuth), p.target[1] + p.distance * se, p.target[2] + p.distance * ce * Math.cos(p.azimuth)];
}
function dist3(a, b) { return a && b ? Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) : null; }

function analyze(a, b, w, h)
{
    const n = w * h;
    const absDiff = new Float64Array(n), lumDiff = new Float64Array(n), de = new Float64Array(n);
    const aLum = new Float64Array(n), bLum = new Float64Array(n);
    const mask = new Uint8Array(n), maskA = new Uint8Array(n), maskB = new Uint8Array(n);
    const histA = [new Float64Array(32), new Float64Array(32), new Float64Array(32)];
    const histB = [new Float64Array(32), new Float64Array(32), new Float64Array(32)];
    const lumHistA = new Float64Array(32), lumHistB = new Float64Array(32);
    const sumRgbA = [0, 0, 0], sumRgbB = [0, 0, 0];
    let sumAbs = 0, sumLum = 0, sumDe = 0, sumSq = 0, maskCount = 0, bgCount = 0, bgAbsSum = 0;
    let nonzero = 0, gt1 = 0, gt4 = 0, gt32 = 0;
    let minX = w, minY = h, maxX = -1, maxY = -1;
    let maxPixel = { x: -1, y: -1, abs: -1, a: null, b: null };

    for (let y = 0; y < h; y++)
    {
        for (let x = 0; x < w; x++)
        {
            const i = (y * w + x) * 4;
            const ar = a.data[i], ag = a.data[i + 1], ab = a.data[i + 2];
            const br = b.data[i], bg = b.data[i + 1], bb = b.data[i + 2];
            const dR = Math.abs(ar - br), dG = Math.abs(ag - bg), dB = Math.abs(ab - bb);
            const dAvg = (dR + dG + dB) / 3;
            const k = y * w + x;
            absDiff[k] = dAvg;
            if (dAvg > 0) nonzero++;
            if (dAvg > 1) gt1++;
            if (dAvg > 4) gt4++;
            if (dAvg > 32) gt32++;
            if (dAvg > maxPixel.abs) maxPixel = { x, y, abs: +dAvg.toFixed(3), a: [ar, ag, ab], b: [br, bg, bb] };
            sumAbs += dAvg;
            sumSq += dR * dR + dG * dG + dB * dB;
            const la = lum(ar, ag, ab), lb = lum(br, bg, bb);
            aLum[k] = la; bLum[k] = lb;
            const dL = Math.abs(la - lb);
            lumDiff[k] = dL;
            sumLum += dL;
            const labA = rgbToLab(ar, ag, ab), labB = rgbToLab(br, bg, bb);
            const dE = Math.hypot(labA[0] - labB[0], labA[1] - labB[1], labA[2] - labB[2]);
            de[k] = dE;
            sumDe += dE;
            sumRgbA[0] += ar; sumRgbA[1] += ag; sumRgbA[2] += ab;
            sumRgbB[0] += br; sumRgbB[1] += bg; sumRgbB[2] += bb;
            histA[0][Math.min(31, ar >> 3)]++; histA[1][Math.min(31, ag >> 3)]++; histA[2][Math.min(31, ab >> 3)]++;
            histB[0][Math.min(31, br >> 3)]++; histB[1][Math.min(31, bg >> 3)]++; histB[2][Math.min(31, bb >> 3)]++;
            lumHistA[Math.min(31, Math.floor(la / 8))]++; lumHistB[Math.min(31, Math.floor(lb / 8))]++;
            const sky = skyPixel(x, y, w, h);
            // 前景掩膜：与 fs_sky 期望天空色任一通道差 > 1（允许 GPU float→unorm 的 1 LSB 舍入；
            // overview/spire 前景像素数与 feng3d GPU coveredPixels 精确一致）
            const fgB = Math.abs(br - sky[0]) > 1 || Math.abs(bg - sky[1]) > 1 || Math.abs(bb - sky[2]) > 1;
            if (fgB)
            {
                maskB[k] = 1; maskCount++;
                if (x < minX) minX = x; if (x > maxX) maxX = x;
                if (y < minY) minY = y; if (y > maxY) maxY = y;
            }
            else { bgCount++; bgAbsSum += dAvg; }
            const fgA = Math.abs(ar - sky[0]) > 1 || Math.abs(ag - sky[1]) > 1 || Math.abs(ab - sky[2]) > 1;
            if (fgA) maskA[k] = 1;
            mask[k] = fgA || fgB ? 1 : 0;
        }
    }
    const sortedDiff = Array.from(absDiff).sort((x, y) => x - y);
    const sortedLum = Array.from(lumDiff).sort((x, y) => x - y);
    const sortedDe = Array.from(de).sort((x, y) => x - y);
    const mse = sumSq / (3 * n);
    const ssimBlocks = (useMask) =>
    {
        const bs = 8, C1 = Math.pow(0.01 * 255, 2), C2 = Math.pow(0.03 * 255, 2);
        let total = 0, count = 0;
        for (let by = 0; by + bs <= h; by += bs)
        {
            for (let bx = 0; bx + bs <= w; bx += bs)
            {
                let ma = 0, mb = 0, m = 0;
                for (let y = by; y < by + bs; y++) for (let x = bx; x < bx + bs; x++) { const k = y * w + x; ma += aLum[k]; mb += bLum[k]; if (mask[k]) m++; }
                if (useMask && m < bs * bs * 0.5) continue;
                ma /= bs * bs; mb /= bs * bs;
                let va = 0, vb = 0, cov = 0;
                for (let y = by; y < by + bs; y++) for (let x = bx; x < bx + bs; x++) { const k = y * w + x; const da = aLum[k] - ma, db = bLum[k] - mb; va += da * da; vb += db * db; cov += da * db; }
                va /= bs * bs - 1; vb /= bs * bs - 1; cov /= bs * bs - 1;
                total += ((2 * ma * mb + C1) * (2 * cov + C2)) / ((ma * ma + mb * mb + C1) * (va + vb + C2));
                count++;
            }
        }
        return count ? total / count : 0;
    };
    const histIntersection = (ha, hb) =>
    {
        const ta = ha.reduce((p, c) => p + c, 0), tb = hb.reduce((p, c) => p + c, 0);
        let s = 0;
        for (let i = 0; i < ha.length; i++) s += Math.min(ha[i] / ta, hb[i] / tb);
        return s;
    };
    const regions = [];
    if (maskCount > 0)
    {
        const bw = maxX - minX + 1, bh = maxY - minY + 1;
        for (let gy = 0; gy < 3; gy++)
        {
            for (let gx = 0; gx < 3; gx++)
            {
                const x0 = minX + Math.floor(bw * gx / 3), x1 = minX + Math.floor(bw * (gx + 1) / 3);
                const y0 = minY + Math.floor(bh * gy / 3), y1 = minY + Math.floor(bh * (gy + 1) / 3);
                let cnt = 0, sa = 0;
                for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const k = y * w + x; if (!mask[k]) continue; cnt++; sa += absDiff[k]; }
                regions.push({ row: gy, col: gx, pixels: cnt, meanAbsDiff: +(cnt ? sa / cnt : 0).toFixed(4) });
            }
        }
    }
    let inter = 0, uni = 0, fgACount = 0, fgBCount = 0;
    for (let k = 0; k < n; k++)
    {
        const fgA = maskA[k] === 1;
        const fgB = maskB[k] === 1;
        if (fgA) fgACount++;
        if (fgB) fgBCount++;
        if (fgA && fgB) inter++;
        if (fgA || fgB) uni++;
    }
    const maskIoURaw = uni > 0 ? inter / uni : 0;
    return {
        diff: {
            meanAbsRgb: +(sumAbs / n).toFixed(4),
            p50AbsRgb: +percentile(sortedDiff, 50).toFixed(4),
            p95AbsRgb: +percentile(sortedDiff, 95).toFixed(4),
            p99AbsRgb: +percentile(sortedDiff, 99).toFixed(4),
            maxAbsRgb: +percentile(sortedDiff, 100).toFixed(4),
            meanAbsLum: +(sumLum / n).toFixed(4),
            p95AbsLum: +percentile(sortedLum, 95).toFixed(4),
            meanDeltaE76: +(sumDe / n).toFixed(4),
            p95DeltaE76: +percentile(sortedDe, 95).toFixed(4),
            psnrDb: +(mse === 0 ? 99 : 10 * Math.log10((255 * 255) / mse)).toFixed(3),
            ssim: +ssimBlocks(false).toFixed(6),
            ssimForeground: +ssimBlocks(true).toFixed(6),
            histIntersection: {
                r: +histIntersection(histA[0], histB[0]).toFixed(6),
                g: +histIntersection(histA[1], histB[1]).toFixed(6),
                b: +histIntersection(histA[2], histB[2]).toFixed(6),
                lum: +histIntersection(lumHistA, lumHistB).toFixed(6),
            },
            meanRgbA: sumRgbA.map((v) => +(v / n).toFixed(3)),
            meanRgbB: sumRgbB.map((v) => +(v / n).toFixed(3)),
            backgroundMeanAbsDiff: bgCount ? +(bgAbsSum / bgCount).toFixed(4) : null,
            pixelsNonzero: nonzero,
            pixelsNonzeroRatio: +(nonzero / n).toFixed(6),
            pixelsGt1: gt1,
            pixelsGt4: gt4,
            pixelsGt32: gt32,
            maxPixel,
        },
        foreground: {
            maskDefinition: 'expected fs_sky channel diff > 1 (1 LSB GPU rounding tolerance)',
            targetPixels: fgBCount,
            targetRatio: +(fgBCount / n).toFixed(6),
            studioMaskPixels: fgACount,
            studioRatio: +(fgACount / n).toFixed(6),
            intersectionPixels: inter,
            unionPixels: uni,
            maskIoU: +maskIoURaw.toFixed(6),
            maskIoUFull: maskIoURaw,
            maskIoUThreshold: 0.99994,
            maskIoUOk: maskIoURaw >= 0.99994,
            bbox: maskCount ? [minX, minY, maxX, maxY] : null,
        },
        regionGrid3x3: regions,
    };
}

function readPng(path) { return PNG.sync.read(readFileSync(path)); }
async function launch(chromium)
{
    return chromium.launch({
        headless: true,
        timeout: 60000,
        executablePath: chromePath,
        args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan,WebGPU', '--ignore-gpu-blocklist', '--no-sandbox', '--disable-dev-shm-usage', `--window-size=${VIEW_W},${VIEW_H}`],
    });
}
function attachErrors(page)
{
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push('console:' + m.text().slice(0, 400)); });
    page.on('pageerror', (e) => errors.push('pageerror:' + String(e).slice(0, 400)));
    return errors;
}

async function captureF3d(browser, mode)
{
    const url = `${fgUrl}?${mode === 'studio' ? 'studio=1&' : 'pbr=1&shadows=1&ssao=1&ibl=1&assetmat=procedural&'}fov=${FOV}&asset=${asset}`;
    const ctx = await browser.newContext({ viewport: { width: VIEW_W, height: VIEW_H }, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    const errors = attachErrors(page);
    const rec = { url, poses: {}, errors };
    const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 120000 });
    rec.status = resp ? resp.status() : null;
    await page.waitForFunction(() => window.__vm && typeof window.__vm.isReady === 'function' && (window.__vm.isReady() || window.__vm.isFallback()), null, { timeout: 180000 });
    await page.waitForTimeout(1200);
    await page.evaluate(({ fov, studio }) =>
    {
        if (window.__vm.setFov) window.__vm.setFov(fov);
        if (window.__vm.setCameraClip) window.__vm.setCameraClip(0.05, 160);
        if (studio && window.__vm.setStudioPbr) window.__vm.setStudioPbr(true);
    }, { fov: FOV, studio: mode === 'studio' });
    await page.waitForTimeout(600);
    rec.pageInfo = await page.evaluate(() => ({
        ua: navigator.userAgent,
        dpr: window.devicePixelRatio,
        canvas: (() => { const c = document.getElementById('webgpu'); return c ? [c.width, c.height] : null; })(),
    }));
    rec.adapter = await page.evaluate(async () =>
    {
        const a = await navigator.gpu.requestAdapter();
        return a ? { info: a.info || null } : null;
    }).catch(() => null);
    rec.material = await page.evaluate(() => (window.__vm.getMaterialInfo ? window.__vm.getMaterialInfo() : null));
    rec.phaseC = await page.evaluate(() => (window.__vm.getPhaseCState ? window.__vm.getPhaseCState() : null));
    for (const pid of poseIds)
    {
        const p = POSES[pid];
        await page.evaluate(({ theta, phi, radius, target }) =>
        {
            window.__vm.setTarget(target[0], target[1], target[2]);
            window.__vm.setOrbit(theta, phi, radius);
            window.__vm.requestRender && window.__vm.requestRender();
        }, { theta: p.azimuth, phi: Math.PI / 2 - p.elevation, radius: p.distance, target: p.target });
        await page.waitForTimeout(1200);
        await page.evaluate(() => { window.__vm.requestRender && window.__vm.requestRender(); }).catch(() => {});
        await page.waitForTimeout(500);
        const cam = await page.evaluate(() => window.__vm.getCameraState());
        const gpuStats = await page.evaluate(() => window.__vm.readGpuStats());
        await page.evaluate(() => { for (const id of ['hud', 'controls', 'status', 'diagnostics', 'progress', 'banner']) { const el = document.getElementById(id); if (el) el.style.display = 'none'; } });
        await page.waitForTimeout(250);
        const cleanFile = `${mode}-${pid}-clean.png`;
        await page.locator('#webgpu').screenshot({ path: join(outDir, cleanFile) });
        rec.poses[pid] = { camera: cam, gpuStats, file: cleanFile };
        console.log(`${mode} ${pid} ready`);
    }
    await ctx.close();
    return rec;
}

async function captureVm(browser)
{
    const ctx = await browser.newContext({ viewport: { width: VIEW_W, height: VIEW_H }, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    const errors = attachErrors(page);
    const rec = { url: vmUrl, poses: {}, errors };
    const resp = await page.goto(vmUrl, { waitUntil: 'domcontentloaded', timeout: 120000 });
    rec.status = resp ? resp.status() : null;
    await page.waitForFunction(() => window.__vgmBench && window.__vgmBench.renderer && window.__vgmBench.catalog && window.__vgmBench.catalog.length > 0, null, { timeout: 120000 });
    for (let i = 0; i < 180; i++)
    {
        const st = await page.evaluate(() =>
        {
            const r = window.__vgmBench.renderer;
            return { meta: r.meta ? r.meta.assetId : null, streaming: !!r.streaming, pool: !!r.pool };
        });
        if (st.meta === 'basalt_citadel' && st.streaming && st.pool) break;
        await page.waitForTimeout(1000);
    }
    rec.pageInfo = await page.evaluate(() => ({
        ua: navigator.userAgent,
        dpr: window.devicePixelRatio,
        canvas: (() => { const c = document.getElementById('gpu-canvas'); return c ? [c.width, c.height] : null; })(),
        bundle: [...document.scripts].map((s) => s.src).filter(Boolean),
    }));
    rec.adapter = await page.evaluate(async () =>
    {
        const a = await navigator.gpu.requestAdapter();
        return a ? { info: a.info || null } : null;
    }).catch(() => null);
    const waitConv = async (maxMs) =>
    {
        const t0 = Date.now();
        while (Date.now() - t0 < maxMs)
        {
            const st = await page.evaluate(() =>
            {
                const r = window.__vgmBench.renderer;
                try { window.__vgmBench.stepFrame(); } catch { /* ignore */ }
                const fb = r.feedback ? r.feedback.getLatest() : null;
                return { frameIndex: r.frameIndex, streaming: r.streaming ? r.streaming.getStats() : null, fb: fb ? fb.stats : null };
            });
            if (st.streaming && st.streaming.isConverged && st.fb && st.fb.fallbackClusters === 0 && st.fb.requestedPages === 0 && st.frameIndex > 8)
            {
                await page.waitForTimeout(2000);
                return true;
            }
            await page.waitForTimeout(1200);
        }
        return false;
    };
    rec.initialConverged = await waitConv(420000);
    await page.keyboard.press('h');
    await page.waitForTimeout(600);
    await page.evaluate(() => { for (const id of ['m-btn-restore', 'mobile-top-bar', 'mobile-bottom-dock', 'control-panel', 'hud-top-left', 'hud-bottom-left', 'film-card']) { const el = document.getElementById(id); if (el) el.style.display = 'none'; } });
    for (const pid of poseIds)
    {
        const p = POSES[pid];
        await page.evaluate((pose) => window.__vgmBench.setCamera({ ...pose, fovYDeg: 50 }), p);
        await page.waitForTimeout(500);
        const converged = await waitConv(300000);
        await page.waitForTimeout(800);
        await page.evaluate(() => { try { window.__vgmBench.stepFrame(); } catch { /* ignore */ } });
        await page.waitForTimeout(300);
        const camera = await page.evaluate(() =>
        {
            const c = window.__vgmBench.renderer.camera;
            return { distance: c.distance, azimuth: c.azimuth, elevation: c.elevation, target: [...c.target], fovYDeg: c.fovYDeg, near: c.near, far: c.far, eye: c.eyePos ? [...c.eyePos] : null };
        });
        const cleanFile = `vm-${pid}-clean.png`;
        await page.screenshot({ path: join(outDir, cleanFile), clip: { x: 0, y: 0, width: VIEW_W, height: VIEW_H } });
        rec.poses[pid] = { camera, converged, file: cleanFile };
        console.log(`vm ${pid} converged=${converged}`);
    }
    await ctx.close();
    return rec;
}

const checks = [];
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail: String(detail) }); };

const browser = await launch(chromium);
const report = {
    startedAt: STARTED_AT,
    gitHead: GIT_META.gitHead,
    workingTreeDirty: GIT_META.workingTreeDirty,
    gitStatus: GIT_META.workingTreeStatus || [],
    gitError: GIT_META.gitError || null,
    command: sanitizeCommand(process.argv),
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    vmSource: vmImagesDir ? 'provided-dir' : (skipVm ? 'none' : 'live'),
    environment: {
        platform: process.platform,
        node: process.version,
        chrome: browser.version(),
        viewport: [VIEW_W, VIEW_H],
        dpr: 1,
        poses: poseIds,
        fov: FOV,
        method: 'PNG 8-bit; mean/p95 为逐像素 RGB 平均绝对差（0-255）；ΔE76 为 CIELAB D65；SSIM 为 8×8 亮度块均值；前景掩膜=与 VM fs_sky 期望天空色任一通道差>1（1 LSB 舍入容差）；区域采样=前景 bbox 3×3 均值',
    },
    captures: {},
    metrics: {},
};
try
{
    const studio = await captureF3d(browser, 'studio');
    const advanced = await captureF3d(browser, 'advanced');
    report.captures.studio = studio;
    report.captures.advanced = advanced;
    let vm = null;

    if (!skipVm)
    {
        vm = await captureVm(browser);
        report.captures.vm = vm;
    }

    for (const pose of poseIds)
    {
        const studioPng = readPng(join(outDir, `studio-${pose}-clean.png`));
        const advPng = readPng(join(outDir, `advanced-${pose}-clean.png`));
        let vmPngPath;
        if (vm)
        {
            vmPngPath = join(outDir, `vm-${pose}-clean.png`);
        }
        else if (vmImagesDir)
        {
            vmPngPath = join(vmImagesDir, `vm-${pose}-clean.png`);
        }
        else break;
        const vmPng = readPng(vmPngPath);
        check(`size.${pose}.studio`, studioPng.width === VIEW_W && studioPng.height === VIEW_H, `${studioPng.width}x${studioPng.height}`);
        check(`size.${pose}.vm`, vmPng.width === VIEW_W && vmPng.height === VIEW_H, `${vmPng.width}x${vmPng.height}`);
        const after = analyze(studioPng, vmPng, VIEW_W, VIEW_H);
        const before = analyze(advPng, vmPng, VIEW_W, VIEW_H);
        const changed = analyze(advPng, studioPng, VIEW_W, VIEW_H);
        report.metrics[pose] = { afterStudioVsTarget: after, beforeAdvancedVsTarget: before, beforeAdvancedVsAfterStudio: changed };
        const p = POSES[pose];
        const exp = expectedEye(p);
        const sCam = studio.poses[pose].camera;
        const sPos = sCam.cameraPosition ? [sCam.cameraPosition.x, sCam.cameraPosition.y, sCam.cameraPosition.z] : null;
        const aCam = advanced.poses[pose].camera;
        const aPos = aCam.cameraPosition ? [aCam.cameraPosition.x, aCam.cameraPosition.y, aCam.cameraPosition.z] : null;
        check(`camera.${pose}.studioEyeDelta`, (dist3(sPos, exp) ?? 1) < 1e-6, f2(dist3(sPos, exp) ?? 1, 12));
        check(`camera.${pose}.advancedEyeDelta`, (dist3(aPos, exp) ?? 1) < 1e-6, f2(dist3(aPos, exp) ?? 1, 12));
        check(`camera.${pose}.fov`, sCam.fov === FOV && aCam.fov === FOV, `${sCam.fov}/${aCam.fov}`);
        if (vm)
        {
            const vCam = vm.poses[pose].camera;
            check(`camera.${pose}.vmEyeDelta`, (dist3(vCam.eye, exp) ?? 1) < 1e-6, f2(dist3(vCam.eye, exp) ?? 1, 12));
            check(`camera.${pose}.vmFov`, vCam.fovYDeg === FOV, vCam.fovYDeg);
            check(`camera.${pose}.vmNearFar`, vCam.near === 0.05 && vCam.far === 160, `${vCam.near}/${vCam.far}`);
        }
        check(`metrics.${pose}.afterMeanAbsRgb`, after.diff.meanAbsRgb <= 0.05, after.diff.meanAbsRgb);
        check(`metrics.${pose}.afterP95AbsRgb`, after.diff.p95AbsRgb <= 1, after.diff.p95AbsRgb);
        check(`metrics.${pose}.afterSsim`, after.diff.ssim >= 0.999, after.diff.ssim);
        check(`metrics.${pose}.afterDeltaE`, after.diff.meanDeltaE76 <= 0.05, after.diff.meanDeltaE76);
        check(`metrics.${pose}.maskIoU`, after.foreground.maskIoUOk === true && after.foreground.maskIoUFull >= 0.99994, `${after.foreground.maskIoUFull.toFixed(8)} (>=0.99994)`);
        check(`metrics.${pose}.beforeDiffers`, before.diff.meanAbsRgb >= 5, before.diff.meanAbsRgb);
        console.log(`metrics ${pose}: before mean=${before.diff.meanAbsRgb} p95=${before.diff.p95AbsRgb} ssim=${before.diff.ssim}; after mean=${after.diff.meanAbsRgb} p95=${after.diff.p95AbsRgb} ssim=${after.diff.ssim} ΔE=${after.diff.meanDeltaE76}`);
    }
    check('console.studio', studio.errors.length === 0, studio.errors.length);
    check('console.advanced', advanced.errors.length === 0, advanced.errors.length);
    if (vm) check('console.vm', vm.errors.length === 0, vm.errors.length);
    check('material.studioPbr', studio.material?.studioPbr === true, JSON.stringify({ studioPbr: studio.material?.studioPbr }));
    const pc = studio.phaseC || {};
    check('studio.phaseC.disabled', pc.studioPbr === true && pc.antiAliasing === 'none' && pc.fxaa === false && pc.msaa?.enabled === false && pc.ibl === false && pc.gtao?.enabled !== true && pc.sharedShadow?.mode !== 'shared', JSON.stringify({ aa: pc.antiAliasing, fxaa: pc.fxaa, msaa: pc.msaa?.enabled, ibl: pc.ibl, gtao: pc.gtao?.enabled, shadow: pc.sharedShadow?.mode }));
    const pcm = studio.poses[poseIds[0]].gpuStats?.material;
    check('material.studio.flags', pcm?.studioPbr === true && pcm?.pbr === false && pcm?.postProcess === false, JSON.stringify(pcm));
    check('material.advanced.flags', advanced.poses[poseIds[0]].gpuStats?.material?.pbr === true, JSON.stringify(advanced.poses[poseIds[0]].gpuStats?.material));
}
catch (e)
{
    report.fatal = String(e && e.stack || e);
    check('fatal', false, report.fatal.slice(0, 500));
}
finally
{
    await browser.close();
}
const rawPngs = [];
for (const mode of ['studio', 'advanced', 'vm'])
{
    for (const pose of poseIds)
    {
        const file = `${mode}-${pose}-clean.png`;
        const candidate = mode === 'vm' && !report.captures.vm && vmImagesDir
            ? join(vmImagesDir, file)
            : join(outDir, file);
        if (!existsSync(candidate)) continue;
        const buf = readFileSync(candidate);
        rawPngs.push({ file, mode, pose, bytes: buf.length, sha256: sha256(buf) });
    }
}
report.rawPngs = rawPngs;
report.rawCaptureSha256 = Object.fromEntries(rawPngs.map((x) => [x.file, x.sha256]));
check('meta.gitHead', !!GIT_META.gitHead, GIT_META.gitHead || GIT_META.gitError || 'missing');
check('meta.workingTreeClean', GIT_META.workingTreeDirty === false, JSON.stringify({ workingTreeDirty: GIT_META.workingTreeDirty, status: GIT_META.workingTreeStatus || [], error: GIT_META.gitError || null }));
check('rawPngs.count', rawPngs.length === poseIds.length * 3, `${rawPngs.length}/${poseIds.length * 3}`);
report.finishedAt = new Date().toISOString();
report.generatedAt = report.finishedAt;
report.checks = checks;
report.passed = checks.filter((c) => c.pass).length;
report.failed = checks.filter((c) => !c.pass).length;
report.result = report.failed === 0 ? 'PASS' : 'FAIL';
writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 2));
console.log(`RESULT: ${report.result} (${report.passed}/${checks.length} checks) -> ${join(outDir, 'report.json')}`);
if (report.failed > 0) process.exitCode = 1;
