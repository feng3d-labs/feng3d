/**
 * 虚拟几何示例页视觉回归清单（M2 #1063 Phase A + Phase B 扩展）。
 *
 * 与 `e2e/examples.config.ts`（feng3d 示例主集）和 `e2e/webgpuExamples.config.ts`（webgpu 示例集）
 * 分开维护，原因：
 * - 虚拟几何页面使用 `citadel_128.vgm`（2.36 MiB，随仓库发布的轻量预览资产）/ `world_demo.vwp1`
 *   （92,480 B，随仓库发布的确定性 PBR 世界包）作为确定性输入，不需要 10M+ 大资产；独立清单便于
 *   精确控制预热/收敛流程与「真实 GPU 像素基线、无 GPU 严格行为层」两层判据。
 * - 画面由覆盖层（HUD/状态/诊断/控件）叠加，视觉基线统一隐藏覆盖层只比较 WebGPU 画布本身
 *   （`e2e/virtualMesh.spec.ts` 注入 `.panel { display: none }`，不修改示例源码）。
 * - 基线在**真实 GPU** 上生成（Windows 10 / Chrome 159 headless / NVIDIA RTX 3070 / 1440×840 DPR=1），
 *   软件渲染（SwiftShader / llvmpipe）环境下只跑行为层（无错误、非回退、画布有内容），
 *   不比对像素基线——与 R8 的「像素层不进无 GPU 的 CI，行为层进 CI」口径一致。
 *
 * 场景覆盖（Phase B 新增，不改变既有 3 页基线语义）：
 * - `VirtualMeshDemo`：默认全貌（Hi-Z + VisBuffer 默认开启）
 * - `VirtualMeshDemoVisBuffer`：Visibility Buffer 调试视图（遮挡/VisBuffer 路径）
 * - `VirtualMeshDemoOcclusion`：Hi-Z 两阶段遮挡调试视图（中景）
 * - `VirtualMeshMetricsDemo`：固定视角 A 全貌
 * - `VirtualMeshStreamingDemo`：流式近景 `near`（VGC1 Range + Worker + 页池收敛后）
 * - `VirtualMeshStreamingDemoFallback`：无 WebGPU 回退提示（行为层：明确回退提示、不白屏崩溃；不比较像素）
 * - `VirtualMeshWorldDemo`：多资产 PBR VWP1 世界包（默认视角）
 * - `VirtualMeshWorldDemoFallback`：世界包缺失时回退单资产静态 Lambert 路径（视觉基线 + 行为层）
 *
 * 新增页面时在 `VIRTUAL_MESH_PAGES` 追加，并重新生成基线：
 *   npm run test:e2e:virtual-mesh:update
 *   npm run golden:update   # 刷新 scripts/e2e-golden-baseline.json（禁止无声更新）
 */
export interface VirtualMeshPageSpec
{
    /** 页面名（同时作为快照名与测试名） */
    readonly name: string;
    /** dev server 上的相对路径（可带 query，用于回退/边界场景） */
    readonly url: string;
    /** 页面暴露的调试 API 名（挂在 `window.<api>` 上） */
    readonly api: string;
    /** 截图前应用的确定性视角（`api.setView(name)`；null 表示保持页面默认视角） */
    readonly view: string | null;
    /** `waitIdle`/收敛之后再等待的渲染帧数，确保异步上传/反馈稳定 */
    readonly settleFrames: number;
    /**
     * 像素容差（比例），默认口径 0.01（issue #72 收敛后的全局默认值）。
     * 同机真实 GPU 上重跑实测差异为 0 像素（见 docs/virtual-mesh-ci-matrix.md），
     * 保持默认 1% 用于吸收同型号 GPU 的驱动/光栅化细微差异；不得无声放宽。
     */
    readonly maxDiffPixelRatio: number;
    /** 画面亮像素（RGB 和 > 50）下限：防止黑屏/空画布被当成通过（1440×840 全图） */
    readonly minLitPixels: number;
    /** 画面描述（PR/报告与测试标题使用） */
    readonly description: string;
    /** 期望页面走回退路径（默认 false = 期望虚拟几何正常路径） */
    readonly expectFallback?: boolean;
    /** 期望页面 `isReady()===true`（默认 = !expectFallback；回退后仍渲染的场景为 true） */
    readonly expectReady?: boolean;
    /** 期望 `assetUrl` 包含的子串（默认 `citadel_128`） */
    readonly expectedAsset?: string;
    /** 调试视图模式（页面支持 `setDebugMode` 时应用；默认 `shaded`） */
    readonly debugMode?: string;
    /** 显式遮挡剔除开关（页面支持 `setOcclusion` 时应用） */
    readonly occlusion?: boolean;
    /** 显式 Visibility Buffer 开关（页面支持 `setVisibilityBuffer` 时应用） */
    readonly visibilityBuffer?: boolean;
    /** 是否比对真实 GPU 像素基线（默认 true；仅行为层的提示页设为 false） */
    readonly visualBaseline?: boolean;
}

export const VIRTUAL_MESH_PAGES: readonly VirtualMeshPageSpec[] = [
    {
        name: 'VirtualMeshDemo',
        url: '/src/renderer/VirtualMeshDemo.html',
        api: '__vm',
        view: 'default',
        settleFrames: 5,
        maxDiffPixelRatio: 0.01,
        minLitPixels: 20000,
        description: '运行时最小闭环（默认全貌视角，Hi-Z + Visibility Buffer 默认开启）',
    },
    {
        name: 'VirtualMeshDemoVisBuffer',
        url: '/src/renderer/VirtualMeshDemo.html',
        api: '__vm',
        view: 'mid',
        settleFrames: 5,
        maxDiffPixelRatio: 0.01,
        minLitPixels: 20000,
        debugMode: 'visbuffer',
        occlusion: true,
        visibilityBuffer: true,
        description: '运行时最小闭环（Visibility Buffer 调试视图，中景；遮挡/VisBuffer 路径）',
    },
    {
        name: 'VirtualMeshDemoOcclusion',
        url: '/src/renderer/VirtualMeshDemo.html',
        api: '__vm',
        view: 'mid',
        settleFrames: 5,
        maxDiffPixelRatio: 0.01,
        minLitPixels: 20000,
        debugMode: 'occlusion',
        occlusion: true,
        visibilityBuffer: true,
        description: '运行时最小闭环（Hi-Z 两阶段遮挡调试视图，中景）',
    },
    {
        name: 'VirtualMeshMetricsDemo',
        url: '/src/renderer/VirtualMeshMetricsDemo.html',
        api: '__vmMetrics',
        view: 'A',
        settleFrames: 5,
        maxDiffPixelRatio: 0.01,
        minLitPixels: 20000,
        description: '指标量化示例（固定视角 A 全貌）',
    },
    {
        name: 'VirtualMeshStreamingDemo',
        url: '/src/renderer/VirtualMeshStreamingDemo.html',
        api: '__vmStream',
        view: 'near',
        settleFrames: 5,
        maxDiffPixelRatio: 0.01,
        minLitPixels: 20000,
        description: '流式加载示例（近景视角 near，VGC1 Range + Worker 解码 + 页池收敛后）',
    },
    {
        name: 'VirtualMeshStreamingDemoFallback',
        url: '/src/renderer/VirtualMeshStreamingDemo.html?no-webgpu=1',
        api: '__vmStream',
        view: null,
        settleFrames: 1,
        maxDiffPixelRatio: 0.01,
        minLitPixels: 20000,
        expectFallback: true,
        expectReady: false,
        visualBaseline: false,
        description: '流式加载示例无 WebGPU 回退提示（行为层：明确提示/不白屏崩溃，不比较像素）',
    },
    {
        name: 'VirtualMeshWorldDemo',
        url: '/src/renderer/VirtualMeshWorldDemo.html',
        api: '__vmWorld',
        view: 'default',
        settleFrames: 5,
        maxDiffPixelRatio: 0.01,
        minLitPixels: 20000,
        expectedAsset: 'world_demo.vwp1',
        description: '多资产 PBR 世界包示例（VWP1 默认视角：3 资产 / 4 VTC1 贴图 / 3 实例）',
    },
    {
        name: 'VirtualMeshWorldDemoFallback',
        url: '/src/renderer/VirtualMeshWorldDemo.html?world=../../virtual-mesh/world/world_demo.missing.vwp1',
        api: '__vmWorld',
        view: null,
        settleFrames: 5,
        maxDiffPixelRatio: 0.01,
        minLitPixels: 20000,
        expectFallback: true,
        expectReady: true,
        description: '多资产 PBR 世界包回退路径（世界包缺失 → 单资产 citadel_128 静态 Lambert 渲染 + 回退提示）',
    },
];
