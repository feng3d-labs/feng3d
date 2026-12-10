/**
 * packages/webgpu/examples 的视觉回归清单（issue #712）。
 *
 * 背景：`packages/webgpu/examples` 下的示例原先**没有任何画面判据**——
 * 根 `e2e/examples.config.ts` 的 171 条里没有 webgpu 分类，所以 issue #712
 * （把 examples 的 71 个 `.wgsl` 改用 TSL）此前只能靠离线断言保证"代码对应"，
 * 不能保证"渲染不变"。本清单就是补上这一课。
 *
 * 每条给出：示例在 dev server 上的路径、预热与定格帧数。
 * 画面通过 `e2e/freeze.ts` 的 FREEZE_SCRIPT 定格（与 feng3d 的 examples 同一套机制）。
 */
export interface WebgpuExampleSpec
{
    /** 示例名（同时作为快照名与测试名） */
    name: string;
    /** dev server 上的相对路径 */
    url: string;
    /** 预热帧数（等异步资源就绪） */
    warmupFrames: number;
    /** 定格帧数 */
    freezeFrames: number;
    /**
     * 像素容差（比例），默认 0.01（issue #72 收敛口径）。
     *
     * **为什么默认仍是 1% 而不是 0**：实测这些示例即使在同一份代码（master）上连跑三次，
     * 差异也在 49~723 像素之间跳动（800×600 画布，即 0.01%~0.15%）——画面本身不是
     * 逐位可复现的（冻结脚本能定格 rAF，但仍有非 rAF 驱动的异步更新）。
     * 1% 相对实测上界仍有约 6 倍余量，足以拦住"着色器写错导致画面大变"。
     *
     * 只有 `worker` 一项超出 1%（见下方理由），它是本套件唯一的受控例外。
     */
    maxDiffPixelRatio: number;
}

/**
 * 纳入画面判据的示例。
 *
 * 目前只收**已把着色器改成 TSL 生成**的示例（#744 那批），
 * 这样清单的用途就是"证明 TSL 化没有改变渲染"。
 * 后续迁移更多示例时同步往里加。
 *
 * **不收**的示例（附理由）：
 * - `bitonicSort`：画面由 compute 驱动，实测同一份代码的抖动在 0.30~0.73 之间（远超容差），
 *   当前定格机制压不住它；它的 render 部分（fullscreen quad）已改用 TSL，但判据不适用。
 * - `videoUploading` / `videoUploading` 等：依赖 `texture_external`，着色器尚不可迁。
 */
export const WEBGPU_EXAMPLES: WebgpuExampleSpec[] = [
    { name: 'rotatingCube', url: '/src/webgpu/rotatingCube/index.html', warmupFrames: 60, freezeFrames: 30, maxDiffPixelRatio: 0.01 },
    { name: 'twoCubes', url: '/src/webgpu/twoCubes/index.html', warmupFrames: 60, freezeFrames: 30, maxDiffPixelRatio: 0.01 },
    { name: 'instancedCube', url: '/src/webgpu/instancedCube/index.html', warmupFrames: 60, freezeFrames: 30, maxDiffPixelRatio: 0.01 },
    { name: 'timestampQuery', url: '/src/webgpu/timestampQuery/index.html', warmupFrames: 60, freezeFrames: 30, maxDiffPixelRatio: 0.01 },
    { name: 'transparentCanvas', url: '/src/webgpu/transparentCanvas/index.html', warmupFrames: 60, freezeFrames: 30, maxDiffPixelRatio: 0.01 },
    { name: 'texturedCube', url: '/src/webgpu/texturedCube/index.html', warmupFrames: 60, freezeFrames: 30, maxDiffPixelRatio: 0.01 },
    { name: 'imageBlur', url: '/src/webgpu/imageBlur/index.html', warmupFrames: 60, freezeFrames: 30, maxDiffPixelRatio: 0.01 },
    // ---- 内联 WGSL 改 TSL 的那批（#712 第三批）----
    { name: 'helloTriangle', url: '/src/webgpu/helloTriangle/index.html', warmupFrames: 60, freezeFrames: 30, maxDiffPixelRatio: 0.01 },
    { name: 'helloTriangleMSAA', url: '/src/webgpu/helloTriangleMSAA/index.html', warmupFrames: 60, freezeFrames: 30, maxDiffPixelRatio: 0.01 },
    { name: 'resizeCanvas', url: '/src/webgpu/resizeCanvas/index.html', warmupFrames: 60, freezeFrames: 30, maxDiffPixelRatio: 0.01 },
    { name: 'multipleCanvases', url: '/src/webgpu/multipleCanvases/index.html', warmupFrames: 60, freezeFrames: 30, maxDiffPixelRatio: 0.01 },
    { name: 'RenderObjectChanges', url: '/src/webgpu/RenderObjectChanges/index.html', warmupFrames: 60, freezeFrames: 30, maxDiffPixelRatio: 0.01 },
    // worker 是唯一无法定格到 1% 内的示例：画面由 Web Worker 里的 OffscreenCanvas 驱动，
    // `e2e/freeze.ts` 的 rAF / 虚拟时钟补丁只作用于主线程页面，进不了 Worker，
    // 因此截图时刻的旋转相位不可控。实测抖动 0.04~0.07、偶发超过 0.08，
    // 容差只能放宽到 0.1（issue #72 / #712 受控例外）。
    { name: 'worker', url: '/src/webgpu/worker/index.html', warmupFrames: 60, freezeFrames: 30, maxDiffPixelRatio: 0.1 },
];
