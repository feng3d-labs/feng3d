import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test, expect } from 'playwright/test';
// @ts-expect-error 纯 JS 共享判据无类型声明（e2e 由 Playwright 转译，仓库 scripts 门禁的既有模式）
import { isSoftwarePageInfo } from '../scripts/virtual-mesh-software-adapter.mjs';

/**
 * 虚拟几何 CI「资产构建 → artifact → 浏览器 e2e」交接验证（M2 #1063 Phase B）。
 *
 * 仅当 `VM_E2E_HANDOFF_ARTIFACT_DIR` 指向 virtual-mesh-assets job 上传并下载解压的 artifact
 * （含 report.json + assets/ + world/）且已执行 `verify-virtual-mesh-asset-handoff.mjs --prepare-e2e`
 * 时运行；本地/常规 e2e 自动 skip。验证：
 * 1. WorldDemo 从 CI 构建的世界包（ci-artifact-world/world_demo.vwp1）加载成功、非回退、3 资产/4 贴图/
 *    3 实例、0 诊断错误，且 dev server 返回字节的 sha256 与 artifact report 一致；
 * 2. StreamingDemo 从 CI 构建的 VGC1（ci-artifact-citadel_128.vgc）流式加载成功、非回退、0 诊断错误，
 *    Range 源返回字节 sha256 与 artifact report 一致；真实 GPU 上收敛并校验页 CRC/解码页数，软件环境
 *    与 virtualMesh.spec.ts 同口径（严格行为层，收敛/CRC 仅在收敛完成时判定并记录 annotation）。
 */
test.use({ viewport: { width: 1440, height: 840 } });

const artifactDir = process.env.VM_E2E_HANDOFF_ARTIFACT_DIR ? resolve(process.cwd(), process.env.VM_E2E_HANDOFF_ARTIFACT_DIR) : '';
const reportPath = artifactDir ? join(artifactDir, 'report.json') : '';
const report = reportPath && existsSync(reportPath) ? JSON.parse(readFileSync(reportPath, 'utf8')) : null;

function sha256Buffer(buf: Buffer): string
{
    return createHash('sha256').update(buf).digest('hex');
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined>
{
    let timer: ReturnType<typeof setTimeout> | undefined;
    try
    {
        return await Promise.race([
            promise,
            new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); }),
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

test.describe('virtual-mesh / CI 资产构建 → 浏览器 e2e 交接', () =>
{
    test.beforeEach(() =>
    {
        test.skip(!report, '未设置 VM_E2E_HANDOFF_ARTIFACT_DIR 或缺少 report.json（仅 CI virtual-mesh-e2e 交接步骤运行）');
    });

    test('WorldDemo 加载 CI 构建的 VWP1 世界包（artifact → 浏览器）', async ({ page }) =>
    {
        test.setTimeout(150000);
        const world = report.artifacts.world;
        const errors: string[] = [];
        page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
        page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));

        const res = await page.request.get('/virtual-mesh/ci-artifact-world/world_demo.vwp1');
        expect(res.status(), 'CI 构建世界包应由 dev server 提供').toBe(200);
        const served = await res.body();
        expect(sha256Buffer(served), 'dev server 提供的世界包字节应与 artifact report sha256 一致').toBe(world.sha256);

        await page.goto('/src/renderer/VirtualMeshWorldDemo.html?world=../../virtual-mesh/ci-artifact-world/world_demo.vwp1', { waitUntil: 'domcontentloaded', timeout: 60000 });
        await page.waitForFunction(() => globalThis.__vmWorld?.isReady?.() === true || globalThis.__vmWorld?.isFallback?.() === true, undefined, { timeout: 120000 });

        const snapshot = await page.evaluate(() =>
        {
            const a = globalThis.__vmWorld;
            const info = a.getInfo?.() ?? {};
            const snap = a.getSnapshot?.() ?? {};
            const diag = a.getDiagnostics?.() ?? { consoleErrors: [], pageErrors: [], validationErrors: [] };

            return {
                ready: a.isReady?.() === true,
                fallback: a.isFallback?.() === true,
                assetUrl: info.assetUrl ?? '',
                adapterInfo: info.adapterInfo ?? '',
                isFallbackAdapter: info.isFallbackAdapter === true,
                worldId: snap.world?.worldId ?? null,
                assetCount: snap.world?.assets?.length ?? 0,
                textureCount: snap.world?.textures?.length ?? 0,
                instanceCount: snap.world?.instances?.length ?? 0,
                runtimeCount: snap.runtimes ?? 0,
                instanceRows: snap.instances ?? [],
                diagnostics: diag,
            };
        });

        expect(snapshot.fallback, `WorldDemo 不应回退（adapterInfo=${snapshot.adapterInfo}）`).toBe(false);
        expect(snapshot.ready, 'WorldDemo 应加载 CI 构建的世界包并就绪').toBe(true);
        expect(snapshot.assetUrl).toContain('ci-artifact-world/world_demo.vwp1');
        expect(snapshot.worldId).toBe('feng3d_pbr_demo_world');
        expect(snapshot.assetCount).toBe(3);
        expect(snapshot.textureCount).toBe(4);
        expect(snapshot.instanceCount).toBe(3);
        expect(snapshot.runtimeCount).toBe(3);
        expect(snapshot.instanceRows.length).toBe(3);

        const software = isSoftwarePageInfo({ adapterInfo: snapshot.adapterInfo, isFallbackAdapter: snapshot.isFallbackAdapter });
        const noise = software ? /device|gpu|instance dropped/i : /$^/;
        const clean = (lines: string[]) => lines.filter((line) => !noise.test(line));
        expect(clean(snapshot.diagnostics.consoleErrors)).toEqual([]);
        expect(clean(snapshot.diagnostics.pageErrors)).toEqual([]);
        expect(clean(snapshot.diagnostics.validationErrors)).toEqual([]);
        expect(clean(errors)).toEqual([]);
        test.info().annotations.push({
            type: 'asset-handoff',
            description: `WorldDemo ← artifact world_demo.vwp1 sha256=${world.sha256.slice(0, 16)}… adapterInfo=${snapshot.adapterInfo || 'N/A'}${software ? '（软件渲染：仅行为层）' : ''}`,
        });
    });

    test('StreamingDemo 加载 CI 构建的 VGC1（artifact → 浏览器 Range 流式）', async ({ page }) =>
    {
        test.setTimeout(150000);
        const vgc = report.artifacts.citadel128Vgc;
        const errors: string[] = [];
        page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
        page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));

        const res = await page.request.get('/virtual-mesh/ci-artifact-citadel_128.vgc');
        expect(res.status(), 'CI 构建 VGC1 应由 dev server 提供').toBe(200);
        const served = await res.body();
        expect(sha256Buffer(served), 'dev server 提供的 VGC1 字节应与 artifact report sha256 一致').toBe(vgc.sha256);

        await page.goto('/src/renderer/VirtualMeshStreamingDemo.html?asset=/virtual-mesh/ci-artifact-citadel_128.vgc', { waitUntil: 'domcontentloaded', timeout: 60000 });
        await page.waitForFunction(() => globalThis.__vmStream?.isReady?.() === true || globalThis.__vmStream?.isFallback?.() === true, undefined, { timeout: 120000 });

        const initial = await page.evaluate(() =>
        {
            const a = globalThis.__vmStream;
            const info = a.getInfo?.() ?? {};

            return {
                ready: a.isReady?.() === true,
                fallback: a.isFallback?.() === true,
                assetUrl: info.assetUrl ?? '',
                adapterInfo: info.adapterInfo ?? '',
                isFallbackAdapter: info.isFallbackAdapter === true,
                streamingEnabled: info.streamingEnabled === true,
            };
        });

        expect(initial.fallback, `StreamingDemo 不应回退（adapterInfo=${initial.adapterInfo}）`).toBe(false);
        expect(initial.ready, 'StreamingDemo 应加载 CI 构建的 VGC1 并就绪').toBe(true);
        expect(initial.assetUrl).toContain('ci-artifact-citadel_128.vgc');
        expect(initial.streamingEnabled).toBe(true);

        const software = isSoftwarePageInfo({ adapterInfo: initial.adapterInfo, isFallbackAdapter: initial.isFallbackAdapter });

        let converged: boolean | undefined;
        if (software)
        {
            converged = await withTimeout(page.evaluate(async () => globalThis.__vmStream.waitForConverged({ timeoutMs: 45000 }).catch(() => false)), 60000);
        }
        else
        {
            converged = await page.evaluate(async () => globalThis.__vmStream.waitForConverged({ timeoutMs: 60000 }).catch(() => false));
        }

        const snapshot = await page.evaluate(() =>
        {
            const a = globalThis.__vmStream;
            const info = a.getInfo?.() ?? {};
            const hud = a.getHud?.() ?? {};
            const diag = a.getDiagnostics?.() ?? { consoleErrors: [], pageErrors: [], validationErrors: [] };

            return {
                streaming: hud.streaming
                    ? {
                        converged: hud.streaming.controller?.converged === true,
                        integrity: hud.streaming.integrity,
                        rangeRequestsTotal: hud.streaming.rangeRequestsTotal,
                        rangeBytesFetched: hud.streaming.rangeBytesFetched,
                        fallback: hud.streaming.fallback,
                    }
                    : null,
                diagnostics: diag,
                adapterInfo: info.adapterInfo ?? '',
            };
        });

        const noise = software ? /device|gpu|instance dropped/i : /$^/;
        const clean = (lines: string[]) => lines.filter((line) => !noise.test(line));
        expect(clean(snapshot.diagnostics.consoleErrors)).toEqual([]);
        expect(clean(snapshot.diagnostics.pageErrors)).toEqual([]);
        expect(clean(snapshot.diagnostics.validationErrors)).toEqual([]);
        expect(clean(errors)).toEqual([]);
        expect(snapshot.streaming, 'StreamingDemo 应暴露流式统计').not.toBeNull();

        const isConverged = converged === true || snapshot.streaming?.converged === true;
        if (!software)
        {
            expect(isConverged, `真实 GPU 上流式应收敛（fallback=${snapshot.streaming?.fallback?.reason ?? ''}）`).toBe(true);
        }
        if (isConverged)
        {
            expect(snapshot.streaming!.integrity?.pagesDecoded ?? 0, '流式解码页数应 > 0').toBeGreaterThan(0);
            expect(snapshot.streaming!.integrity?.pagesCrcVerified ?? 0, '流式页 CRC 校验数应等于解码页数').toBe(snapshot.streaming!.integrity?.pagesDecoded ?? -1);
            expect(snapshot.streaming!.rangeRequestsTotal ?? 0, '流式应发生 Range 请求').toBeGreaterThan(0);
        }
        else
        {
            test.info().annotations.push({
                type: 'software-renderer',
                description: `StreamingDemo 交接：软件 WebGPU（${initial.adapterInfo || 'N/A'}）下收敛未在等待窗口完成，按 Phase A 口径仅严格校验行为层（加载/就绪/非回退/资产字节 sha256/0 error）`,
            });
        }
        test.info().annotations.push({
            type: 'asset-handoff',
            description: `StreamingDemo ← artifact ci-artifact-citadel_128.vgc sha256=${vgc.sha256.slice(0, 16)}… converged=${isConverged} rangeRequests=${snapshot.streaming?.rangeRequestsTotal ?? 'N/A'} adapterInfo=${snapshot.adapterInfo || initial.adapterInfo || 'N/A'}`,
        });
    });
});
