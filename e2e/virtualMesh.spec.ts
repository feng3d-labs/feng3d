import { createRequire } from 'node:module';
import { test, expect, type Page } from 'playwright/test';
import { VIRTUAL_MESH_PAGES, type VirtualMeshPageSpec } from './virtualMesh.config';

const require = createRequire(import.meta.url);
const { PNG } = require('pngjs') as { PNG: { sync: { read(buf: Buffer): { width: number; height: number; data: Uint8Array } } } };

/**
 * 虚拟几何示例页视觉回归（M2 #1063 Phase A）。
 *
 * 两层判据：
 * 1. **行为层（所有环境，含无 GPU 的 CI SwiftShader）**：页面加载就绪且不回退、资产为
 *    仓库内轻量预览资产 `citadel_128`、页面自身诊断 0 console/page/validation error；
 *    真实 GPU 上再加：WebGPU 画布有足够亮像素（非黑屏）、流式示例收敛且页 CRC 校验通过。
 * 2. **像素层（仅真实 GPU）**：隐藏覆盖层后与 `.verify/virtualMesh.spec.ts/<name>.png` 基线比对。
 *
 * 软件渲染（SwiftShader / llvmpipe / basic render）降级口径：与 R8 现有口径一致——像素基线不与
 * 软件光栅化比较；GitHub 托管 runner 的软件 WebGPU 在数秒后会被回收（device lost，见 docs/CI.md
 * §2.3），因此画布亮像素/流式收敛在软件条件下只记录 annotation、不作为失败判据。真实 GPU 上
 * 上述判据全部严格执行。
 *
 * 运行：
 *   npm run test:e2e:virtual-mesh            # 真实 GPU：行为层 + 像素基线；无 GPU：行为层降级
 *   npm run test:e2e:virtual-mesh:update     # 重新生成基线（真实 GPU）
 *   PLAYWRIGHT_CHANNEL=msedge npm run test:e2e:virtual-mesh            # 用 Edge 跑同一套判据
 *   VM_E2E_CHROME_ARGS="--use-webgpu-adapter=swiftshader" npm run test:e2e:virtual-mesh  # 强制软件渲染
 */
test.use({ viewport: { width: 1440, height: 840 } });

/** 识别软件 WebGPU 适配器（`adapterInfo` 文本由示例页的 `getInfo()` 给出） */
function isSoftwareAdapter(adapterInfo: string): boolean
{
    return /swiftshader|llvmpipe|software|basic render|microsoft basic|google/i.test(adapterInfo);
}

/** Node 侧超时保护：软件 WebGPU 设备被回收后页面内等待（waitIdle/waitForConverged/rAF）可能永不 resolve */
async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T | undefined>
{
    let timer: ReturnType<typeof setTimeout> | undefined;
    try
    {
        return await Promise.race([
            promise,
            new Promise<undefined>((resolve) =>
            {
                timer = setTimeout(() => resolve(undefined), ms);
            }),
        ]);
    }
    catch
    {
        return undefined;
    }
    finally
    {
        if (timer) clearTimeout(timer);
    }
}

/** 统计截图中亮像素数量（与示例验证脚本同口径：RGB 和 > 50 视为有内容） */
function countLitPixels(png: { width: number; height: number; data: Uint8Array }): number
{
    let lit = 0;
    for (let i = 0; i < png.data.length; i += 4)
    {
        if (png.data[i] + png.data[i + 1] + png.data[i + 2] > 50) lit++;
    }
    return lit;
}

interface PageSnapshot
{
    info: {
        assetUrl?: string;
        adapterInfo?: string;
        hasTimestampQuery?: boolean;
        loadElapsedMs?: number;
        streamingEnabled?: boolean;
    };
    ready: boolean;
    fallback: boolean;
    software: boolean;
    diagnostics: { consoleErrors: string[]; pageErrors: string[]; validationErrors: string[] } | null;
    hud: {
        renderedFrames?: number;
        submitCount?: number;
        diagnostics?: { consoleErrors: string[]; pageErrors: string[]; validationErrors: string[] };
    } | null;
    streaming: null | {
        converged?: boolean;
        workerMode?: string;
        fallback?: { reason?: string | null };
        integrity?: { pages?: number; pagesDecoded?: number; pagesCrcVerified?: number } | null;
        controller?: { converged?: boolean } | null;
        rangeRequestsTotal?: number;
        rangeBytesFetched?: number;
    };
}

/** 打开页面、等待就绪/收敛并应用确定性视角；返回页面快照 */
async function openVirtualMeshPage(page: Page, spec: VirtualMeshPageSpec): Promise<PageSnapshot>
{
    await page.goto(spec.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForFunction(
        (api) =>
        {
            const a = (globalThis as Record<string, unknown>)[api] as { isReady?: () => boolean; isFallback?: () => boolean } | undefined;
            return Boolean(a) && (a.isReady?.() === true || a.isFallback?.() === true);
        },
        spec.api,
        { timeout: 120000 },
    );

    const fallback = await page.evaluate((api) => Boolean((globalThis as Record<string, any>)[api].isFallback?.()), spec.api);
    if (fallback)
    {
        // 回退路径不要继续等收敛/渲染，让断言直接给出明确原因
        return { info: {}, ready: false, fallback: true, software: false, diagnostics: null, hud: null, streaming: null };
    }

    // 尽早识别软件适配器：GitHub 托管 runner 的软件 WebGPU（SwiftShader）在数秒后会被回收，
    // 其后 rAF/提交/收敛等待可能永不 resolve——软件环境只在 Node 侧做有界等待。
    const initial = await page.evaluate((api) =>
    {
        const a = (globalThis as Record<string, any>)[api];
        const info = a.getInfo?.() ?? {};

        return { assetUrl: info.assetUrl, adapterInfo: info.adapterInfo };
    }, spec.api);
    const software = isSoftwareAdapter(initial.adapterInfo ?? '');

    // 等首帧提交（软件环境有界等待，超时不视为失败）
    const firstFrame = page.waitForFunction(
        (api) =>
        {
            const a = (globalThis as Record<string, any>)[api];
            const hud = a.getHud?.();
            return !hud || !hud.renderedFrames || hud.renderedFrames > 0;
        },
        spec.api,
        { timeout: software ? 15000 : 60000 },
    );
    if (software) await withTimeout(firstFrame, 20000, 'first frame');
    else await firstFrame;

    // 应用确定性视角/状态（不修改示例源码，只走页面公开的调试 API）
    await withTimeout(page.evaluate(({ api, view }) =>
    {
        const a = (globalThis as Record<string, any>)[api];
        a.setDebugMode?.('shaded');
        a.setMode?.('virtual');
        a.setAutoRotate?.(false);
        a.setContinuousRender?.(false);
        if (view) a.setView?.(view);
        // 按需渲染页面：显式请求一帧，确保视角/调试状态改动被提交（Metrics 由 applyCamera 触发）
        a.requestRender?.();
    }, { api: spec.api, view: spec.view }), software ? 8000 : 60000, 'apply view');

    if (!software)
    {
        // 真实 GPU：等待流式收敛/固定 settle 帧 + GPU 提交完成（严格）
        await page.evaluate(async (api) =>
        {
            const a = (globalThis as Record<string, any>)[api];
            if (typeof a.waitForConverged === 'function')
            {
                await a.waitForConverged({ timeoutMs: 60000 }).catch(() => false);
            }
            else if (typeof a.requestRender === 'function')
            {
                // 非流式按需渲染页面：再请求一帧，确保 setView/requestRender 的改动已提交
                a.requestRender();
            }
            if (typeof a.waitIdle === 'function') await a.waitIdle().catch(() => {});
        }, spec.api);

        // 等待固定 settleFrames 个 rAF + 一次 GPU 提交完成（不依赖 renderedFrames 递增：
        // 静止相机下按需渲染会跳过重复提交，等待 renderedFrames+N 会一直阻塞）
        await page.evaluate(async ({ api, settleFrames }) =>
        {
            const a = (globalThis as Record<string, any>)[api];
            if (typeof a.requestRender === 'function' && typeof a.waitForConverged !== 'function') a.requestRender();
            for (let i = 0; i < settleFrames; i++)
            {
                await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
            }
            if (typeof a.waitIdle === 'function') await a.waitIdle().catch(() => {});
        }, { api: spec.api, settleFrames: spec.settleFrames });
    }
    else
    {
        // 软件渲染：只做很短的有界等待，让页面把加载期错误暴露出来；不做收敛/黑屏失败判据
        await withTimeout(page.evaluate(async ({ api, settleFrames }) =>
        {
            const a = (globalThis as Record<string, any>)[api];
            for (let i = 0; i < settleFrames; i++)
            {
                await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
            }
            if (typeof a.waitIdle === 'function') await a.waitIdle().catch(() => {});
        }, { api: spec.api, settleFrames: Math.min(spec.settleFrames, 2) }), 8000, 'software settle');
        await page.waitForTimeout(300);
    }

    const snapshot = await page.evaluate((api) =>
    {
        const a = (globalThis as Record<string, any>)[api];
        const info = a.getInfo?.() ?? {};
        const hud = a.getHud?.() ?? null;
        const diagnostics = typeof a.getDiagnostics === 'function'
            ? a.getDiagnostics()
            : (hud?.diagnostics ?? null);
        return {
            info: {
                assetUrl: info.assetUrl,
                adapterInfo: info.adapterInfo,
                hasTimestampQuery: info.hasTimestampQuery,
                loadElapsedMs: info.loadElapsedMs,
                streamingEnabled: info.streamingEnabled,
            },
            ready: a.isReady?.() === true,
            fallback: a.isFallback?.() === true,
            software: false,
            diagnostics,
            hud: hud ? { renderedFrames: hud.renderedFrames, submitCount: hud.submitCount, diagnostics: hud.diagnostics } : null,
            streaming: hud?.streaming
                ? {
                    converged: hud.streaming.controller?.converged === true,
                    workerMode: hud.streaming.workerMode,
                    fallback: hud.streaming.fallback,
                    integrity: hud.streaming.integrity,
                    controller: hud.streaming.controller,
                    rangeRequestsTotal: hud.streaming.rangeRequestsTotal,
                    rangeBytesFetched: hud.streaming.rangeBytesFetched,
                }
                : null,
        } as PageSnapshot;
    }, spec.api);
    snapshot.software = software;
    if (!snapshot.info.adapterInfo) snapshot.info.adapterInfo = initial.adapterInfo;
    if (!snapshot.info.assetUrl) snapshot.info.assetUrl = initial.assetUrl;

    // 隐藏覆盖层（HUD / 状态 / 诊断 / 控件 / 提示）——视觉基线只比较 WebGPU 画布本身
    await withTimeout(page.addStyleTag({ content: '.panel, #banner, #progress { display: none !important; }' }), 8000, 'hide panels');
    // 等两帧让隐藏覆盖层后的画面完成呈现（软件环境有界等待）
    await withTimeout(page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))), software ? 4000 : 20000, 'settle after hide');
    return snapshot;
}

for (const spec of VIRTUAL_MESH_PAGES)
{
    test.describe(`virtual-mesh / ${spec.name}`, () =>
    {
        test(`画面基线与行为 (${spec.name})`, async ({ page }) =>
        {
            test.setTimeout(150000);
            const pageErrors: string[] = [];
            const consoleErrors: string[] = [];
            page.on('pageerror', (e) => pageErrors.push('pageerror: ' + e.message));
            page.on('console', (m) =>
            {
                if (m.type() === 'error') consoleErrors.push('console: ' + m.text());
            });

            const snapshot = await openVirtualMeshPage(page, spec);
            const adapterInfo = snapshot.info.adapterInfo ?? '';
            const software = snapshot.software || isSoftwareAdapter(adapterInfo);

            // ---- 行为层：所有环境（含无 GPU 的 CI 软件渲染） ----
            expect(snapshot.fallback, `${spec.name} 回退到了非虚拟几何路径（adapterInfo=${adapterInfo || 'N/A'}）`).toBe(false);
            expect(snapshot.ready, `${spec.name} 虚拟几何运行时未就绪`).toBe(true);
            expect(snapshot.info.assetUrl ?? '', `${spec.name} 未加载仓库内轻量资产 citadel_128`).toContain('citadel_128');

            const pageDiag = snapshot.diagnostics ?? snapshot.hud?.diagnostics ?? { consoleErrors: [], pageErrors: [], validationErrors: [] };
            // 软件渲染下设备丢失/回收属已知环境噪声（与 particlesystem e2e 口径一致），真实 GPU 上不放行
            const noise = software ? /device|gpu|instance dropped/i : /$^/;
            const clean = (lines: string[]) => lines.filter((line) => !noise.test(line));
            expect(clean(pageDiag.consoleErrors), `${spec.name} 页面 consoleErrors：${pageDiag.consoleErrors.join(' | ')}`).toEqual([]);
            expect(clean(pageDiag.pageErrors), `${spec.name} 页面 pageErrors：${pageDiag.pageErrors.join(' | ')}`).toEqual([]);
            expect(clean(pageDiag.validationErrors), `${spec.name} WebGPU validationErrors：${pageDiag.validationErrors.join(' | ')}`).toEqual([]);
            expect(clean(consoleErrors), `${spec.name} Playwright console error：${consoleErrors.join(' | ')}`).toEqual([]);
            expect(clean(pageErrors), `${spec.name} Playwright pageerror：${pageErrors.join(' | ')}`).toEqual([]);

            if (snapshot.streaming)
            {
                if (!software || snapshot.streaming.converged)
                {
                    expect(snapshot.streaming.converged, `${spec.name} 流式加载未收敛（fallback=${snapshot.streaming.fallback?.reason ?? ''}）`).toBe(true);
                    expect(snapshot.streaming.integrity?.pagesDecoded ?? 0, `${spec.name} 流式解码页数为 0`).toBeGreaterThan(0);
                    expect(snapshot.streaming.integrity?.pagesCrcVerified ?? 0, `${spec.name} 流式页 CRC 校验数与解码页数不一致`).toBe(snapshot.streaming.integrity?.pagesDecoded ?? -1);
                    expect(snapshot.streaming.rangeRequestsTotal ?? 0, `${spec.name} 流式未发生 Range 请求`).toBeGreaterThan(0);
                }
                else
                {
                    test.info().annotations.push({
                        type: 'software-renderer',
                        description: `${spec.name}：软件 WebGPU 下流式收敛未在等待窗口内完成（设备可能已被回收），跳过收敛/页 CRC/Range 断言（行为层加载/就绪/无错误仍严格校验）`,
                    });
                }
            }

            // ---- 画布内容层：真实 GPU 防止黑屏 / 空画布 ----
            const shot = await page.screenshot({ type: 'png' });
            const png = PNG.sync.read(shot);
            expect([png.width, png.height], `${spec.name} 截图尺寸应为 1440×840`).toEqual([1440, 840]);
            const lit = countLitPixels(png);

            // ---- 像素层：仅真实 GPU 环境比对基线 ----
            if (software)
            {
                test.info().annotations.push({
                    type: 'software-renderer',
                    description: `adapterInfo=${adapterInfo || 'N/A'}；软件 WebGPU：跳过像素基线比对与画布黑屏断言（基线为真实 GPU 生成；recorded lit=${lit}；行为层已严格校验）`,
                });
                return;
            }

            expect(lit, `${spec.name} 画布亮像素过少（${lit} < ${spec.minLitPixels}），疑似黑屏/未渲染`).toBeGreaterThanOrEqual(spec.minLitPixels);
            await expect(page).toHaveScreenshot(`${spec.name}.png`, {
                maxDiffPixelRatio: spec.maxDiffPixelRatio,
            });
        });
    });
}
