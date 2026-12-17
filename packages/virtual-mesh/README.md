# `@feng3d/virtual-mesh`

> 状态：**现行**（M1 原型 + M2 Phase A + Phase B + **Phase C 主体**：#1059 流式加载（含统一 GPU 4 KB 页池/自适应 ring/准入控制/共享解码池/贴图并行）、#1060 VGC1 编解码与贴图世界包、#1061 画质进阶、#1062 编辑器集成、#1063 工程化、#1065 单测；剩余项见各文档与 [虚拟几何发布与文档站点](../../docs/virtual-mesh-release.md) §6）。

入口导航（从哪读起）：

- 第一次使用 / 接入 / 资产构建 / 示例与编辑器 / 调试开关：[`docs/virtual-mesh-user-guide.md`](../../docs/virtual-mesh-user-guide.md)
- 从传统网格迁移、特性开关与回退路径：[`docs/virtual-mesh-migration.md`](../../docs/virtual-mesh-migration.md)
- npm 包内容、版本策略、发布清单与站点/链接核验：[`docs/virtual-mesh-release.md`](../../docs/virtual-mesh-release.md)
- 变更记录（M1 + M2 Phase A，按 PR/commit）：[`docs/releases/virtual-mesh-changelog.md`](../../docs/releases/virtual-mesh-changelog.md)
- 全套虚拟几何文档索引：[`docs/README.md`](../../docs/README.md) §四「virtual-mesh-*」条目

包本身：`@feng3d/virtual-mesh`（MIT，源码发布策略：入口 `./src/index.ts`，`files: ["src", "lib"]`，当前版本 `0.1.0`；完整打包验证与发布步骤见 [发布文档](../../docs/virtual-mesh-release.md) §2–§4，尚未实际发布到 npm，需维护者授权）。

虚拟几何（cluster DAG / micro-LOD）运行时最小闭环：加载 `.vgm` v3（#1053 离线管线产物）或 **VGC1 压缩分片容器**（`.vgc`，#1060 Phase A）→ VMZ8 页解码（VGC1 经 VGS1/rANS 解码还原）→ 单资产 GPU 页池 → compute 选层/剔除 + **Hi-Z 两阶段遮挡剔除/二次补洞**（#1061 Phase A）+ 4 桶压缩 → `drawIndexedIndirect`（baseVertex = 0/512/1024/1536）→ TSL 最小材质/调试视图 + **r32uint Visibility Buffer / 8×8 tile 分类 / 延迟材质解析最小闭环**（#1061 Phase A）；通过 feng3d `View.passes` 显式声明接入（`VirtualMeshCull` + `VirtualMeshShade`）。#1061 Phase A 为 `hi-Z/vis buffer` 新增 `@feng3d/tsl` 能力（统一语句块栈、fragment `outputType`、usampler2D `textureOnly`）与 `@feng3d/webgpu` `readPixels` 多字节格式回读修复，未改 feng3d 核心渲染链。

- 编辑器集成（#1062 Phase A：`VirtualMeshAsset`/`VirtualMeshRenderer` 纯数据与回退网格、导入导出校验 CLI、编辑器面板/预览/回退、场景保存加载、headless 验收）：[`docs/virtual-mesh-editor.md`](../../docs/virtual-mesh-editor.md)；资产与组件声明在 `src/data/VirtualMeshAsset.ts` / `src/data/VirtualMeshComponent.ts`（导入 `@feng3d/virtual-mesh` 即注册 `VirtualMeshRenderer` 组件），编辑器面板在 `packages/editor/src/vue-app/views/VirtualMeshView.{vue,ts}`
- 设计/缓冲布局/AC 实测/VM 对照/许可合规：[`docs/virtual-mesh-runtime.md`](../../docs/virtual-mesh-runtime.md)
- 画质进阶 Phase A + B（#1061：Hi-Z 两阶段+二次补洞 / Visibility Buffer+8×8 tile 延迟解析 / **Phase B：PBR 材质·贴图完整整合（VTC1 四通道 + Cook-Torrance BRDF + mip/采样/色彩空间）/ 方向光自阴影（深度贴图+PCF 3×3+纹素归一化偏置）/ HDR 后处理（rgba16float+ACES/Reinhard+sRGB）/ 保留主 pass 背景与半球环境光 / 逐三角形剔除+DrawIndirect / 移动端 15 项与 low·medium·high 档位 / 10M+ 验收** / 调试可视化与数据 / 小物体与移动端结论）：[`docs/virtual-mesh-quality.md`](../../docs/virtual-mesh-quality.md)（Phase B 见 §16–§21）
- 流式加载与页缓存（#1059 Phase A + Phase B + **Phase C**：HTTP Range 206 + Worker 解码 + GPU 页池/淘汰/feedback + DAG 驻留 + 回退；Phase B VWP1 多资产并发流式/共享 4 KB 池/ghost/降频/10M+ 实测；**Phase C 跨 runtime 统一 GPU 4 KB 页池/自适应 ring/32 MB 准入/共享 Worker 解码池/贴图并行 Range**）：[`docs/virtual-mesh-streaming.md`](../../docs/virtual-mesh-streaming.md)（含 Range 服务端要求/本地 Vite 中间件与 `tools/vgm-offline/range-server.mjs`、可重复 demo 与 28 项验收、Phase B 40 项、Phase C 42 项验收与量化数据 [`docs/benchmarks/1059c-streaming-phasec-browser.json`](../../docs/benchmarks/1059c-streaming-phasec-browser.json) / [`docs/benchmarks/1059c-streaming-phasec.json`](../../docs/benchmarks/1059c-streaming-phasec.json)）
- 压缩分片格式与编解码契约（#1060 Phase A + Phase B v1.1 VMR3 元数据熵压缩）：[`docs/virtual-mesh-codec.md`](../../docs/virtual-mesh-codec.md)（VGC1 格式/分片与 #1059 Range 契约/离线编码器 `tools/vgm-offline/pack-vgc1.mjs`/运行时解码 API/量化基准 [`docs/benchmarks/1060-codec-bench.json`](../../docs/benchmarks/1060-codec-bench.json)）
- PBR 贴图压缩与多资产世界包（#1060 Phase B + Phase C）：[`docs/virtual-mesh-world.md`](../../docs/virtual-mesh-world.md)（VTC1 贴图容器：`decodeVtc1`/`createVtc1TextureData`/`uploadVtc1ToGpuTexture`/`resolveVtc1GpuFormat`/`generateVtc1MipChain`——Phase C 支持 BC1/BC5/BC4x3 GPU 直传与完整 mip 链、无 BC 回退；VWP1 世界包：`parseVwp1`/`parseVwp1Prefix`/`resolveVwp1SliceRange`/`loadVirtualWorldAsset`/`loadVirtualWorldWithFallback` + Phase C 贴图去重/一次解码共享；运行时 `pbrMaterial`/`preloaded`/`shadeOverlay` 与 `VirtualMeshWorldDemo` 示例页；基准 [`docs/benchmarks/1060b-assets-bench.json`](../../docs/benchmarks/1060b-assets-bench.json)、Phase C [`docs/benchmarks/1060c-assets-bench.json`](../../docs/benchmarks/1060c-assets-bench.json)）
- 在线示例（GitHub Pages，合并到 master 后自动更新；PR 预览站按需构建）：
  - 验收入口：<https://feng3d-labs.github.io/feng3d/preview/>
  - 运行时 / 画质调试：<https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshDemo.html>
  - 指标与量化：<https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshMetricsDemo.html>
  - 流式加载：<https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshStreamingDemo.html>
  - 编辑器只读预览：<https://feng3d-labs.github.io/feng3d/preview/editor/>
- 示例页：`packages/feng3d/examples/src/renderer/VirtualMeshDemo.html`（默认按同源资产清单 `virtual-mesh/manifest.json` 选择：清单含完整 `citadel_1024.vgm` 时优先完整资产，否则/失败回退随仓库发布的轻量 `citadel_128.vgm`；资产路径相对示例页解析，支持 `/preview/...` 子路径部署；完整 10M+ 生成方式与放置路径见 `docs/virtual-mesh-runtime.md` §6，大资产不入库；`?asset=` 仍可指定同源地址或相对路径）
- 流式示例页（#1059 Phase A）：`packages/feng3d/examples/src/renderer/VirtualMeshStreamingDemo.html`（默认 `../../virtual-mesh/citadel_128.vgc`——相对示例页路径，dev 下即 `/virtual-mesh/citadel_128.vgc`，PR 预览/Pages 子路径下即 `<base>/virtual-mesh/citadel_128.vgc`；Vite dev/preview 中间件由 `citadel_128.vgm` 按需生成并支持 Range 206；参数 `?streaming=1|0`、`?budget=`、`?workers=`、`?range=header|query`、`?feedback=gpu|cpu`；自动化验收见 `scripts/virtual-mesh-streaming-demo.mjs`）
- 指标示例页（#1056/#1076，固定视角书签/调试开关/HUD/采样 API）：`packages/feng3d/examples/src/renderer/VirtualMeshMetricsDemo.html`（加载顺序 `?asset=` → 资产清单 `virtual-mesh/manifest.json`：在线预览只含预览轻量资产 `citadel_128.vgm` 时直接加载且零 404 探测，本地含完整 `citadel_1024.vgm` 时先用完整资产，清单不可用/完整资产 404 或失败时自动回退 `citadel_128.vgm`；完整 10M+ 放置方式与 `?asset=` 示例见 [`docs/virtual-mesh-benchmarks.md`](../../docs/virtual-mesh-benchmarks.md) §3.1 与 [`packages/feng3d/examples/README.md`](../feng3d/examples/README.md)）
- 基准记录、量化表、VM 口径对照与复现步骤：[`docs/virtual-mesh-benchmarks.md`](../../docs/virtual-mesh-benchmarks.md)；采集脚本 `scripts/bench-virtual-mesh.mjs`，落盘数据 `docs/benchmarks/`；编码/解码基准见 `scripts/bench-virtual-mesh-codec.mjs`（`1060-codec-bench.*`）；流式基准见 `scripts/virtual-mesh-streaming-demo.mjs`（`1059-streaming-bench.*`）
- 自动验证脚本：`packages/feng3d/examples/src/renderer/virtualMeshVerify.mjs`（#1055）；`packages/feng3d/examples/src/renderer/virtualMeshQualityVerify.mjs`（#1061 Phase A：50 项 headless 检查，默认仓库自带 `citadel_128.vgm`）；`packages/feng3d/examples/src/renderer/virtualMeshQualityPhaseBVerify.mjs`（#1061 Phase B：20 项 headless 检查 + `--big` 10M+ `citadel_1024.vgc` 五案例；PBR/阴影/后处理/逐三角形剔除/移动端/回退）；`scripts/virtual-mesh-streaming-demo.mjs`（#1059 流式 demo/验收，自动启动 Vite + headless Chrome）
- 自动测试：`npx vitest run packages/virtual-mesh`（或 `npm run test:virtual-mesh`；#1059 Phase C 后 **35 个测试文件通过/默认 skip 计数以 CI 为准**；Phase C 新增 `streamingPhaseC.spec.ts` 9 条 + 默认 skip `streamingPhaseCBench.spec.ts`；另 `vgc-codec-bench.spec.ts`、`assets-bench.spec.ts`、`streamingPhaseBBench.spec.ts` 仅在设置环境变量时运行、默认 skip；含 M1 15 条 + #1065 Phase A 41 条 + #1065 Phase B 5 文件 47 条（VGC1/流式/画质/资产/导入 CLI 边界）+ #1060 Phase A/Phase B 16 条 VGC1/VMR3 编解码与契约测试 + #1059 Phase A 36 条流式/Range/Worker/页池/反馈/DAG/解包测试 + #1061 Phase A 19 条画质 CPU 参考/不变量/边界分支 + #1061 Phase B `qualityPhaseB.spec.ts` 21 条（阴影相机/偏置、逐三角形剔除 CPU 参考、移动端 15 项与档位、PBR 材质/uniform、Phase B 着色器断言）+ #1062 Phase A 9 条编辑器资产/组件/往返/回退测试 + #1060 Phase B VTC1/VWP1/VMR3/PBR 16 条（含 `uploadVtc1ToGpuTexture` 直传/回退/对齐）+ #1060 Phase C `texturesPhaseC.spec.ts` 10 条（mip 链/BC 重编码/GPU 直传与回退/WTX1/PNG+AVIF 互转/VWP1 去重/VMR3 auto/1K·2K 程序化贴图）与 `pbr.spec.ts` 更新 4 条 + shaders.spec 反射模块扩至 27 个；测试清单、夹具与覆盖缺口见 [`docs/virtual-mesh-tests.md`](../../docs/virtual-mesh-tests.md)，VGC1 契约见 [`docs/virtual-mesh-codec.md`](../../docs/virtual-mesh-codec.md)，Phase B/C 贴图/世界包见 [`docs/virtual-mesh-world.md`](../../docs/virtual-mesh-world.md)，编辑器集成见 [`docs/virtual-mesh-editor.md`](../../docs/virtual-mesh-editor.md)）

```ts
import {
  createVirtualMeshRuntime, createVirtualMeshScene,
  parseVgc, parseVgcCodebooks, decodeAllVgcPages,
  decodeVgcRootPage, decodeVgcSliceRange,
} from '@feng3d/virtual-mesh';

// `.vgm` v3 或 VGC1 `.vgc` 均自动嗅探（loadVirtualMeshAsset 内部按 magic 分派）
// #1061 Phase A：occlusionCulling 默认 true，visibilityBuffer 默认 false（示例页默认开启，?occlusion=0/?vis=0 可关）
const sceneData = createVirtualMeshScene({ assetUrl: '/virtual-mesh/citadel_1024.vgm', occlusionCulling: true, visibilityBuffer: true });
const runtime = await createVirtualMeshRuntime({ webgpu, view, data: sceneData, enableTimestamp: true });
// View.passes = ['VirtualMeshCull', 'main', 'VirtualMeshShade']（由示例显式声明）
// 调试/校验 API：runtime.readGpuStats()（含 occlusion/overdraw/visibility/hiz）、verifyCpuReference()（遮挡开启时回读 Hi-Z 做两阶段校验）、
// readVisibilityBuffer() / readResolvedAttributes() / verifyVisibilityReference() / readHizPyramid() / getMobileCompatReport()

// #1059 流式模式（VGC1 自动启用 Range 引导/分片 + Worker 解码 + GPU 页池/淘汰/feedback + 回退）：
// const runtime = await createVirtualMeshRuntime({
//   webgpu, view, data: sceneData,
//   streaming: { memoryBudgetMB: 8, rangeMode: 'header', feedbackMode: 'gpu' },
// });
// await runtime.streaming?.waitForConverged();
// runtime.getStreamingStats(); // Range/Worker/页池/feedback/完整性/内存分项

// #1060 运行时解码器 API（流式 #1059 可按 slice 字节段独立解码）
// const vgc = parseVgc(vgcBuffer); const cb = parseVgcCodebooks(vgc);
// const pages = decodeVgcSliceRange(vgc, sliceIndex, sliceBytes, cb); // [{ pageId, payload }]
// const rootPayload = decodeVgcRootPage(vgc, rootDataBytes, 0);
```

## 约束（#1055 AC-4）

- 仅使用注入的 `@feng3d/webgpu` `WebGPU` 唯一 device；包内源码不自行创建设备、不直接获取画布上下文、不直接向队列提交命令（不直调浏览器 WebGPU 设备/上下文/提交 API）。
- 每渲染帧 1 个 `Submit`（1 个 `CommandEncoder`：基线 `reset/cull/finalize → 主 pass → Shade RenderPass`；#1061 Phase A 遮挡开启时在 beforeMain 追加 Hi-Z 构建/阶段一 cull/finalizeP1/depth prepass/当前帧 Hi-Z/phase2/updateState，afterMain 可选追加 vis/classify/resolve；流式模式在 beforeMain 追加 feedback compute pass，并把 feedback ring 清零并入 reset 阶段）。
- 静止相机不写响应式数据 → `Submit.version` 不变 → 不重复提交（流式模式仅在页驻留/淘汰变化时递增内部响应式 tick 触发重新提交；静止收敛后仍跳过提交）。
- 流式页上传用 `device.queue.writeBuffer` 写入既有缓冲（不经设备重建）；feedback ring 回读复用 `webgpu.readBuffer`（异步，不阻塞 rAF）；Worker 解码经 `new Worker(new URL('./streaming/decode-worker.ts', import.meta.url), { type: 'module' })` 打包。
- 统计回读经 `webgpu.readBuffer`（节流/显式调用，不改 `WebGPU.submitCount`）。

## 许可

包内 `src/format/meshlet-decoder.ts` 复用 webgpu-virtual-mesh（Apache-2.0，commit `563e2b04…`）的 VMZ8 解码器并附修改声明；其余为本仓原创（MIT）。详见根 [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md) 与 [`LICENSE-APACHE-2.0`](../../LICENSE-APACHE-2.0)。
