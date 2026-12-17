/**
 * 虚拟几何预览控制器测试（M2 #1062 Phase A）：在 Node 环境覆盖不依赖真实 WebGPU 的控制面
 * （默认参数/快照、轨道与视角预设、开关与参数合并、加载/回退/无 WebGPU 状态、帧循环空转、释放）。
 *
 * 真实 WebGPU 渲染路径由 `scripts/virtual-mesh-editor-verify.mjs` 的 headless Chrome 验收覆盖。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ticker } from 'feng3d';
import {
    createVirtualMeshAsset,
    createVirtualMeshRenderer,
    type VirtualMeshGpuStats,
    type VirtualMeshLoadStats,
    type VirtualMeshMemoryStats,
    type VirtualMeshStreamingStats,
} from '@feng3d/virtual-mesh';
import {
    createDefaultPreviewParams,
    createVirtualMeshPreviewController,
    resolvePreviewAssetUrl,
    type VirtualMeshPreviewSnapshot,
} from '../src/feng3d/virtualMeshPreview';

function createFakeCanvas(): HTMLCanvasElement
{
    return { width: 320, height: 180, clientWidth: 320, clientHeight: 180 } as unknown as HTMLCanvasElement;
}

const spies: Array<{ mockRestore: () => void }> = [];

afterEach(() =>
{
    while (spies.length > 0) spies.pop()!.mockRestore();
    vi.restoreAllMocks();
});

function captureTickerFrame(): { current: (() => void) | null }
{
    const holder: { current: (() => void) | null } = { current: null };
    const onframe = vi.spyOn(ticker, 'onframe').mockImplementation(((func: () => void) =>
    {
        holder.current = func;

        return 0;
    }) as never);
    const offframe = vi.spyOn(ticker, 'offframe').mockImplementation((() => undefined) as never);

    spies.push(onframe, offframe);

    return holder;
}

describe('虚拟几何预览控制器（#1062）', () =>
{
    it('默认参数与快照 / 轨道 / 视角预设 / 自动旋转 / 释放', () =>
    {
        captureTickerFrame();
        const snapshots: VirtualMeshPreviewSnapshot[] = [];
        const controller = createVirtualMeshPreviewController({
            canvas: createFakeCanvas(),
            onSnapshot: (s) => snapshots.push(s),
        });
        const defaults = createDefaultPreviewParams();

        expect(defaults.enabled).toBe(true);
        expect(defaults.errorThresholdPx).toBe(1);
        expect(defaults.debugMode).toBe('shaded');
        expect(defaults.streaming).toBe(false);
        expect(defaults.memoryBudgetMB).toBe(8);
        const initial = controller.getSnapshot();

        expect(initial.mode).toBe('idle');
        expect(initial.params).toMatchObject({ enabled: true, errorThresholdPx: 1, debugMode: 'shaded', feedbackMode: 'gpu' });
        expect(initial.assetUrl).toBe('');
        expect(initial.loadStats).toBeNull();
        expect(initial.gpuStats).toBeNull();
        expect(initial.memoryStats).toBeNull();
        expect(initial.streamingStats).toBeNull();
        expect(initial.diagnostics).toEqual({ validationErrors: [], lastReadbackError: null });
        expect(initial.canvasSize).toEqual([320, 180]);

        controller.setOrbit({ theta: 1.2, phi: -5, radius: -1, target: [1, 2, 3] });

        expect(controller.getSnapshot().orbit.theta).toBe(1.2);
        expect(controller.getSnapshot().orbit.phi).toBeCloseTo(0.12, 6);
        expect(controller.getSnapshot().orbit.radius).toBeCloseTo(0.05, 6);
        expect(controller.getSnapshot().orbit.target).toEqual([1, 2, 3]);
        controller.setOrbit({ phi: 9, radius: 5 });

        expect(controller.getSnapshot().orbit.phi).toBeCloseTo(Math.PI - 0.12, 6);
        expect(controller.getSnapshot().orbit.radius).toBe(5);
        for (const preset of ['near', 'mid', 'far', 'default'])
        {
            controller.setViewPreset(preset);
            expect(controller.getSnapshot().orbit.radius).toBeGreaterThan(0);
        }
        controller.setAutoRotate(true);
        expect(controller.getSnapshot().autoRotate).toBe(true);
        controller.setAutoRotate(false);
        controller.requestRender();
        expect(snapshots.length).toBeGreaterThan(0);
        expect(controller.getRuntime()).toBeNull();
        expect(controller.getWebGPU()).toBeNull();
        expect(typeof controller.waitForReady()).toBe('object');
        controller.dispose();
        // 重复释放不抛错
        controller.dispose();
    });

    it('模拟无 WebGPU：加载 / 参数合并 / 开关 / 组件加载 / 帧循环均进入明确状态且不崩溃', async () =>
    {
        const tickerFrame = captureTickerFrame();
        const snapshots: VirtualMeshPreviewSnapshot[] = [];
        const controller = createVirtualMeshPreviewController({
            canvas: createFakeCanvas(),
            simulateNoWebGpu: true,
            onSnapshot: (s) => snapshots.push(s),
        });

        // 空资产：立即回退（无 WebGPU → nowebgpu）
        const emptyReady = await controller.loadAsset('');
        const emptySnap = controller.getSnapshot();

        expect(emptyReady).toBe(false);
        expect(emptySnap.mode).toBe('nowebgpu');
        expect(emptySnap.status).toContain('WebGPU');
        expect(emptySnap.fallbackReason).toContain('资产地址为空');

        // 正常资产：模拟无 WebGPU → nowebgpu，状态含明确提示，渲染帧为 0
        const ready = await controller.loadAsset('virtual-mesh/citadel_128.vgm', { errorThresholdPx: 1.5, debugMode: 'lod' });
        const snap = controller.getSnapshot();

        expect(ready).toBe(false);
        expect(snap.mode).toBe('nowebgpu');
        expect(snap.assetUrl).toBe('virtual-mesh/citadel_128.vgm');
        expect(snap.params.errorThresholdPx).toBe(1.5);
        expect(snap.params.debugMode).toBe('lod');
        expect(snap.status).toContain('无 WebGPU');
        expect(snap.renderedFrames).toBe(0);

        // 非重载参数：只更新并 emit
        await controller.updateParams({ errorThresholdPx: 2.25, visibilityBuffer: true, occlusionCulling: false });

        expect(controller.getSnapshot().params.errorThresholdPx).toBe(2.25);
        expect(controller.getSnapshot().params.visibilityBuffer).toBe(true);
        expect(controller.getSnapshot().params.occlusionCulling).toBe(false);

        // 重载参数（streaming/预算/worker/feedback/enabled）：触发 loadInternal 再走无 WebGPU 分支
        await controller.updateParams({
            streaming: true,
            memoryBudgetMB: 16,
            workerCount: 2,
            feedbackMode: 'cpu',
            enabled: true,
        });

        expect(controller.getSnapshot().params).toMatchObject({
            streaming: true,
            memoryBudgetMB: 16,
            workerCount: 2,
            feedbackMode: 'cpu',
        });

        // 关闭虚拟几何：即便无 WebGPU 也记录关闭原因
        await controller.setEnabled(false);

        expect(controller.getSnapshot().params.enabled).toBe(false);
        expect(controller.getSnapshot().mode).toBe('nowebgpu');
        expect(controller.getSnapshot().fallbackReason).toContain('关闭');

        // 从组件数据加载（enabled=false 也可走）；回退几何/材质被记录但不刷屏
        const renderer = createVirtualMeshRenderer({
            asset: createVirtualMeshAsset({ assetUrl: 'virtual-mesh/citadel_128.vgc', format: 'vgc' }),
            enabled: true,
            errorThresholdPx: 3,
            modelScale: 10,
            debugMode: 'occlusion',
            streaming: true,
            memoryBudgetMB: 4,
            workerCount: 0,
            feedbackMode: 'gpu',
        });
        const rendererReady = await controller.loadRenderer(renderer);

        expect(rendererReady).toBe(false);
        expect(controller.getSnapshot()).toMatchObject({
            mode: 'nowebgpu',
            assetUrl: 'virtual-mesh/citadel_128.vgc',
            params: {
                enabled: true,
                errorThresholdPx: 3,
                modelScale: 10,
                debugMode: 'occlusion',
                streaming: true,
                memoryBudgetMB: 4,
                workerCount: 0,
                feedbackMode: 'gpu',
            },
        });

        // 手动驱动帧回调（无设备路径 + 节流 emit 分支）
        expect(tickerFrame.current).toBeTruthy();
        for (let i = 0; i < 20; i++) tickerFrame.current!();
        expect(controller.getSnapshot().frame).toBeGreaterThanOrEqual(20);
        expect(controller.getSnapshot().renderedFrames).toBe(0);

        // 流式等待：无运行时直接 false
        expect(await controller.waitForConverged(50)).toBe(false);
        expect(controller.getRuntime()).toBeNull();
        expect(snapshots.length).toBeGreaterThan(0);

        controller.dispose();
    });

    it('无 navigator.gpu 环境（未模拟）同样回退为 nowebgpu 状态', async () =>
    {
        captureTickerFrame();
        const controller = createVirtualMeshPreviewController({ canvas: createFakeCanvas() });
        const ready = await controller.loadAsset('virtual-mesh/any.vgm');

        expect(ready).toBe(false);
        expect(controller.getSnapshot().mode).toBe('nowebgpu');
        expect(controller.getSnapshot().status).toContain('无 WebGPU');
        controller.dispose();
    });

    it('resolvePreviewAssetUrl 处理空串/相对/绝对/blob', () =>
    {
        expect(resolvePreviewAssetUrl('')).toBe('');
        expect(resolvePreviewAssetUrl('  ')).toBe('');
        expect(resolvePreviewAssetUrl('/virtual-mesh/a.vgm')).toBe('/virtual-mesh/a.vgm');
        expect(resolvePreviewAssetUrl('blob:http://localhost/x')).toBe('blob:http://localhost/x');
        expect(resolvePreviewAssetUrl('https://example.com/a.vgm')).toBe('https://example.com/a.vgm');
        expect(resolvePreviewAssetUrl('virtual-mesh/a.vgm', 'http://localhost:3000/editor/index.html'))
            .toBe('http://localhost:3000/editor/virtual-mesh/a.vgm');
        expect(resolvePreviewAssetUrl('virtual-mesh/a.vgm', 'http://localhost:3000/editor/'))
            .toBe('http://localhost:3000/editor/virtual-mesh/a.vgm');
    });

    it('统计类型与快照结构可被面板消费（结构契约）', () =>
    {
        captureTickerFrame();
        const controller = createVirtualMeshPreviewController({
            canvas: createFakeCanvas(),
            simulateNoWebGpu: true,
            initialParams: { errorThresholdPx: 4, mode: 'static', materialCount: 2, frustumCulling: false },
            fallback: { geometry: { __type__: 'CubeGeometry' } },
        });
        const snap = controller.getSnapshot();

        expect(snap.params.mode).toBe('static');
        expect(snap.params.materialCount).toBe(2);
        expect(snap.params.frustumCulling).toBe(false);
        // 这些字段在真实运行时有值；无设备时为 null，类型上必须可空（面板按空态渲染）
        const nullStats: [VirtualMeshLoadStats | null, VirtualMeshGpuStats | null, VirtualMeshMemoryStats | null, VirtualMeshStreamingStats | null] = [
            snap.loadStats, snap.gpuStats, snap.memoryStats, snap.streamingStats,
        ];

        expect(nullStats.every((item) => item === null)).toBe(true);
        controller.dispose();
    });
});
