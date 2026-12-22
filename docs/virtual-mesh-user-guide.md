# 虚拟几何用户指南与文档索引（M2 Phase A + Phase B）

> 状态：**现行**（2026-12-22；M2 #1059 Phase A–F、#1060–#1065 与 #1107/#1108 增量均已在 master；对应 #1064「文档整合/发布」范围）。本文件是**使用者的唯一入口**：安装/接入、资产构建、运行示例与编辑器、流式与画质开关、回退与已知限制；**不重复**各专项细节，专项说明按文末[文档索引](#11-文档索引避免重复)指向对应文档。#1059 Phase F 跨变换实例共享已由 PR #1109 合并（`451db4a61`；剩余/边界见 [streaming.md](./virtual-mesh-streaming.md) §9.6 与 §10），#1059 仍 OPEN；**文档站已授权且 `pages.yml` 已接入 `/docs-site/`：PR 仅构建校验，合并 master 后自动部署；Phase C 合并前 `/docs-site/` 仍 404；合并后现已上线 200（2026-12-22）；旧站、`/preview/`、`/dev/` 不替换；npm 不发布、不推 tag**（2026-12-22 负责人授权部署，见 [docs-site.md](./virtual-mesh-docs-site.md) §7）；`@feng3d/virtual-mesh` npm 包仍保持**发布就绪、尚未发布 npm/未推 tag**（待另行授权，见 [release.md](./virtual-mesh-release.md)）。

- 包：`@feng3d/virtual-mesh`（[packages/virtual-mesh/README.md](../packages/virtual-mesh/README.md)，包内 API 示例与约束）
- 发布/站点/版本/许可文件现状：[`virtual-mesh-release.md`](./virtual-mesh-release.md)
- 迁移与回退：[`virtual-mesh-migration.md`](./virtual-mesh-migration.md)
- 变更记录：[`releases/virtual-mesh-changelog.md`](./releases/virtual-mesh-changelog.md)
- 全仓文档总导航：[`docs/README.md`](./README.md)

---

## 1. 当前能力边界（Phase A 已交付 vs 未交付）

| 维度 | M2 Phase A 已交付（可验） | 未交付 / Phase B（不要当成已完成） | 专项文档 |
|---|---|---|---|
| 资产格式 | `.vgm` v3（VMZ8 页）与 VGC1 `.vgc`（VGS1/rANS4，v1.1 元数据 VMR3 熵压缩）解码；magic 自动嗅探；错误输入明确拒绝；**VTC1 PBR 贴图容器（BC1/BC5/BC4x3/RAW）** 与 **VWP1 多资产世界包（内嵌 VGC1 + 贴图 + 材质/实例 + manifest）** 离线打包/校验/运行时加载/回退 | 真实 1K/2K PBR 素材与 AVIF/WTX1 互转、BC5/BC4 直传 GPU、资产互转；完整 PBR/阴影/后处理/延迟材质解析（#1061） | [codec.md](./virtual-mesh-codec.md)、[world.md](./virtual-mesh-world.md)、[offline-pipeline.md](./virtual-mesh-offline-pipeline.md) |
| 加载 | 整包静态加载 + VGC1 HTTP Range 206 流式引导/切片 + Worker 解码池 + GPU 页池/淘汰/feedback + 页级 DAG 驻留；支持回退整包静态；**VWP1 世界包前缀稀疏解析/资产引导 Range/slice 绝对 Range API、单资产静态回退、`VirtualMeshWorldDemo` 多资产 PBR 示例**；**#1059 Phase B**：`openVwp1StreamingWorld` 多资产并发 Range 流式（`VirtualMeshWorldDemo ?streaming=1`）、共享 4 KB 块页池逻辑层（分配/回收/引用计数/LRU）、ghost-ancestor bypass、feedback 回读降频（fixed/adaptive）、10M+ `citadel_1024` 浏览器实测（96 MB 收敛 / 32 MB 压力）、Pages `.vgc`/`.vwp1` Range 206 复核；**#1059 Phase C**：跨 runtime 统一 GPU 4 KB 页池（共享 GPUBuffer/块偏移/真实 GPU 回读 e2e/独立 arena 回退）、feedback ring 场景规模自适应/上限/截断检测/自动扩容、低预算准入/背压/可见集保护（32 MB churn 大幅抑制）、共享 Worker 解码池、世界贴图并行 Range；**#1059 Phase D**：Worker 内 fetch + 多段合并 Range（10M+ 96 MB Worker 约 156–163×206 / 合并多 slice span（精确值见 pinned report） / 0 回退）、预算感知 LOD 紧预算收敛（**32 MB 约 1.3–1.7 s 收敛 / 0 淘汰 / 64×206 / 7.92 MB；36 MB 约 1.3–1.7 s / 0 淘汰 / Worker 约 66–67×206 / wire 约 8.2–8.3 MB**；32 vs 96 MB 强差异约 2%；精确值见 pinned report）；**#1059 Phase E**：RTT 自适应 HTTP/2 gap planner（低延迟 gap≤64 B/192 KiB、中 8 KiB/320 KiB、高 24 KiB/384 KiB；显式 `rangeMergeGapBytes` 静态覆盖）、`world.fetchDecodePages` 世界级缺口规划/去重/优先级、桥接间隙缓存（已实现/单测覆盖，本场景 `bridgedSlices=0` 未命中）、同资产多实例共享流式资产（Range/解码页缓存/Worker 解码共享，`?shareAssets=0` 回退；共享收益以 `network/instanceShare` 口径为准，`worldStats` 仅主 streamingWorld、报告含 `extraWorldsStats/worldStatsReconciliation` 对账）；**#1059 Phase E2（Phase E2 历史快照，2026-12-18）**：浏览器世界运行时经 `world-page-scheduler` 接入 `world.fetchDecodePages`/`planWorldSliceSpans`（评估包 `worldPlanCalls=6 / worldPlannedSpans=16 / worldMergedSpans=10(55 slice)/worldDedupedPages=39`，A/B 省 6×206/422,257 B/17.88%；`?worldPlanner=0` 回退）、小世界资产引导合并（`world_demo` 3 资产→1 Range，8×206 省 5 次；`?bootstrapMerge=0` 回退）、跨资产 span 合并（低延迟评估包间隙含引导前缀未触发，单测显式覆盖）、同资产不同变换 GPU 解码流去重（indices/payload 共享块与上传，省 1,220,608 B/10.34%、真实 GPU 回读 0 mismatch、静态帧 0 px；`?dedupeDecoded=0` 回退；`vertexPos/vertexNormal` 仍独立）、真实 2K PBR 经 VWP1/world streaming 贴图 Range 评估（本地 DamagedHelmet CC-BY-4.0，VTC1，不入库；4×206/14,680,320 B；合并 #1105 后世界贴图默认 Worker 解码约 0.2–0.5 s 量级，逐次精确值见 pinned report）；10M+ 条件：96 MB 收敛但 evictions 约 9–15（pinned 精确值以 report 为准）；32 MB 仅 budgetLod on 收敛 64×206/7,917,191 B/0 淘汰（baseline 与 admission-only 不收敛）；36 MB 约 65–70×206/约 8.2–8.4 MB/0 淘汰；画质强差异比例 2.0424%/1.7425%（总差异 10.9472%/10.6565%）；**#1059 Phase F（当前，2026-12-22）**：着色器侧 `instanceTransform` + 四流（vertexPos/vertexNormal/indices/payload）跨变换实例 GPU 共享（usedBytes 省 3,937,280 B / 28.78%、uploadBytes 同样省 3,937,280 B / 28.81%，真实 GPU 回读 0 mismatch、去重开关 0 px、流式 vs 静态同相机强差异 0.2698%）；最终 clean head `--large-asset --eval-world` 浏览器验收 **78/78 PASS**（`evalRealWorld` 未运行少 3 项；含 10M+ 96/32/36 MB：96 MB 收敛 2,394.1 ms、32 MB 预算 LOD 2,815.5 ms / 0 淘汰 / 63×206 / 7.9 MB、36 MB 2,534.3 ms / 0 淘汰 / 68×206 / 8.23 MB，画质强差异 2.0424%/1.7425%；仅证明流式收敛、驱逐与资源节省回归通过，不外推整体渲染性能无回退）；内存释放口径：共享池自有资源已释放（`residentPages=0`/`owners=0`/`usedBytes=13,312 B` 仅剩哑页块），设备侧剩余约 25.5 MB 由引擎 View 管线/绑定组缓存持有，整机无泄漏未由本次单次快照证明 | 更深 GPU 虚拟地址/多级页表/显存回收查询、旋转/非均匀缩放实例变换、**Phase F-A 已交付请求级 opt-in 引导前缀桥接（默认关闭）；剩余为持久跨 span 缓存/大世界评估等未做**、AVIF 直存 VWP1/AVIF→BC（全通道 BC 直传世界贴图/Worker 贴图解码已由 #1105 合入）、真实 1K/2K 素材托管/AVIF 默认、跨 GPU/移动端矩阵（#1059/#1060 carry-over / #1061/#1062/#1063/#1064）；`vertexPos/vertexNormal` 跨变换实例共享已由 Phase F 四流共享闭合 | [streaming.md](./virtual-mesh-streaming.md)、[world.md](./virtual-mesh-world.md) |
| 渲染 | cluster DAG 选层/剔除（视锥/背面/父门）、4 桶 `drawIndexedIndirect`、TSL 最小材质；Hi-Z 两阶段遮挡剔除 + 二次补洞、`r32uint` Visibility Buffer + 8×8 tile 分类 + 延迟材质解析最小闭环；10 种调试视图 | 逐三角形剔除/间接 dispatch、与 feng3d 阴影/后处理/天空盒统一、完整 PBR 材质解析、Android 真机验证 | [runtime.md](./virtual-mesh-runtime.md)、[quality.md](./virtual-mesh-quality.md) |
| 编辑器 | `VirtualMeshAsset` / `VirtualMeshRenderer` 纯数据、导入/导出/校验 CLI、编辑器面板（加载/调参/挂载/状态）、预览与回退、场景保存/加载往返；**Phase B**：主视口虚拟几何 pass/等价相机变换/多组件/增删启禁/拾取与真实包围盒、面板「导入到项目」+ 引用解析 + 确定性缩略图、检查器专属 `OAVVirtualMeshAsset` 控件与分组、宿主 `/virtual-mesh/*` Range 206；主站只读预览 `/preview/editor/` | 主视口与现有网格/阴影/后处理的深度统一、多组件共享页池/资产缓存、资源浏览器完整缩略图网格/右键菜单、主视口 GPU 统计异步回读、独立预览设备统一（Phase C）；大资产基准归 #1063 | [editor.md](./virtual-mesh-editor.md) |
| 测试/工程化 | **60 个测试文件（56 通过 / 4 默认 skip 基准）/ 439 条通过 + 4 skip（#1060 Phase F-A + #1059 Phase F-A + #1059 Phase F-B Phase 1 + #1059 Phase F-B Phase 2 新增 2 文件/19 条 + #212 ORM Cb-null + PR #1117 Studio PBR + #1060 Phase F-B AVIF 直存 2026-12-22 实测，含 N1/N3 与 C-4/C-5 审核修复；全仓排除无关 gate spec 502 文件（498 passed + 4 skipped）/ 5,306 passed + 5 skipped（5,311），含该 spec 503 文件（499 passed + 4 skipped）/ 5,331 passed + 5 skipped（5,336）；旧口径 58 文件/420+4、57 文件/412+4、56 文件/404+4、55 文件/396+4、54 文件/386+4、53 文件/384+4、53 文件/380+4、52 文件/378+4 为本次/Phase F 历史快照；以 CI 为准）**；e2e 视觉基线 **8 场景 / 7 张真实 GPU 基线**（Phase B 新增 Demo VisBuffer/Occlusion、WorldDemo PBR/回退、Streaming 回退行为层；合并 #1093 后 WorldDemo 基线按新画面重生成）；CI 离线资产构建链路（`virtual-mesh-assets`，含世界包）→ artifact 交接 `virtual-mesh-e2e`（无 GPU 行为层 + 浏览器交接 2 用例）；M2 干净 head 权威基线（含合并 #1091/#1093 的最终代码线重采）+ 22 项阈值比较器（强制权威绑定）+ 软件适配器共享判据 6 条单测；**VTC1/VWP1/VMR3/fuzz 测试与 `fuzz-virtual-mesh-codec.mjs`、`verify-virtual-mesh-world-demo.mjs`、`verify-virtual-mesh-streaming-phaseb.mjs`（40/40）、`bench-virtual-mesh-streaming-phaseb.mjs`** | 自托管 GPU 像素/性能门禁、跨 GPU/浏览器/Android 全矩阵、10M+ 跨机权威基准、编辑器主视口像素基线、更大规模属性测试（Phase C） | [tests.md](./virtual-mesh-tests.md)、[world.md](./virtual-mesh-world.md)、[ci-matrix.md](./virtual-mesh-ci-matrix.md)、[benchmark-thresholds.md](./virtual-mesh-benchmark-thresholds.md) |
| 发布/文档 | 包内容/打包验证、版本策略、发布清单、用户指南/迁移回退/已知限制/站点链接核验（Phase A）；**docsify 文档站源 `docs-site/` + 单一来源构建/静态+headless 校验（Phase B）**：首页/导航覆盖/搜索/深色主题/分页/6 个公开示例链接 200；**Phase C（2026-12-22 负责人授权部署）：已授权且 `pages.yml` 已接入 `/docs-site/`（PR 仅构建校验，合并 master 后自动部署到 <https://feng3d-labs.github.io/feng3d/docs-site/>；Phase C 合并前 `/docs-site/` 仍 404；合并后现已上线 200（2026-12-22）），回滚/复验见 [docs-site.md](./virtual-mesh-docs-site.md) §7** | npm publish / 推 tag（发布就绪，2026-12-17 决定暂不发布，待另行授权）；文档站已接入 `pages.yml`（合并后部署；旧站与 `/preview/`/`/dev/` 不替换；Phase C 合并前 404；合并后现已上线 200（2026-12-22）） | [release.md](./virtual-mesh-release.md)、[docs-site.md](./virtual-mesh-docs-site.md) |

> 口径约定：所有性能/显存/画质数字都必须带环境、分辨率/DPR、测量方法与统计量；SwiftShader 软件渲染只做功能冒烟，**不得作为性能依据**；不把 webgpu-virtual-mesh（VM）公开数字当成本项目标或验收阈值（详见 [sprint-report.md](./virtual-mesh-sprint-report.md) §6 与 [same-asset.md](./virtual-mesh-same-asset.md)）。

---

## 2. 环境要求与兼容矩阵

| 环境 | 要求 / 现状 | 降级或说明 | 验证状态 |
|---|---|---|---|
| Node（开发/测试/构建） | Node 22（仓库 CI 与示例均为 22.x；本机实测 v22.24.0） | 离线构建器另需 Linux/WSL2 | 已验证（CI 与本地） |
| 浏览器（运行时） | 桌面 Chrome / Edge 稳定版且启用 WebGPU（实测 159.x headless） | 无 WebGPU / `requestAdapter()` 返回 null → 明确提示，不白屏（示例不渲染；引擎本身 WebGPU-only） | 已验证（Windows 10 + Chrome 159 headless，adapter 仅识别 nvidia/ampere） |
| GPU 可选特性 | 当前 `@feng3d/webgpu` 画布 usage 固定含 `STORAGE_BINDING`，需要适配器支持 `bgra8unorm-storage`；`timestamp-query` 为**可选**（仅开启 `enableTimestamp` 且支持时给出 GPU 耗时） | 不支持 `bgra8unorm-storage` → 示例明确提示回退，不产生 validation error；根治（按 format/feature 条件生成画布 usage）留 Phase B | 桌面已通过；移动端未真机验证 |
| 存储/带宽 | 流式需服务端支持 HTTP Range 206（或 `?r=` 查询模式；不支持时自动回退整包） | 不支持 Range / 非 VGC1 资产 → 整包静态加载（`fallbackToStatic` 默认 true） | GitHub Pages 实测 206（见 [release.md](./virtual-mesh-release.md) §5） |
| 软件渲染（SwiftShader） | 仅验证功能/行为层（加载就绪、非回退、0 error）；CI 托管 runner 上设备会被回收 | 像素基线/性能/流式收敛断言只在真实 GPU 执行 | [ci-matrix.md](./virtual-mesh-ci-matrix.md) §1–§2 |
| 其他浏览器/平台 | Firefox / Safari / 移动端 Android·iOS / AMD·Intel·集成 GPU / Linux 硬件 GPU / Vulkan 后端 | **未验证**（不虚报）；Phase B 已补自托管 GPU runner/移动端方案（[ci-matrix.md](./virtual-mesh-ci-matrix.md) §1.2），硬件矩阵留 **Phase C** | 未验证 |

---

## 3. 安装与接入

### 3.1 包形态

- 包名：`@feng3d/virtual-mesh`；当前仓库版本 `0.1.0`（M1 初始版本；M2 Phase A 变更未 bump，见 [release.md](./virtual-mesh-release.md) §3）。**尚未发布到 npm**，目前通过仓库 workspace 引用（`"@feng3d/virtual-mesh": "*"`）。
- **源码发布策略**（全仓一致，见 [AGENTS.md](../AGENTS.md) §14 与 [CI.md](./CI.md) §4）：`main`/`types`/`exports.import` 指向 `./src/index.ts`，tarball 只含 `src/` + `README.md` + `package.json`（`tsconfig.json` `noEmit: true`，不产出 `lib/`/`dist/`）。下游必须是能编译 `node_modules` 里 TS 源码的打包器（如 Vite）；纯 Node 直接 `import` 不可用。
- 许可：`license: MIT`；复用自 webgpu-virtual-mesh 的 `src/format/meshlet-decoder.ts` 带 Apache-2.0 修改声明。仓库根 [LICENSE](../LICENSE)、[LICENSE-APACHE-2.0](../LICENSE-APACHE-2.0)、[THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 保留；当前 tarball **未包含**这些根级文件（许可口径见 [release.md](./virtual-mesh-release.md) §2.4 与 §6）。
- 依赖：`feng3d`、`@feng3d/webgpu`、`@feng3d/tsl`、`@feng3d/math`、`@feng3d/reactivity`（均在仓库 workspace 内）。

### 3.2 最小运行时接入（示例页同款路径）

```ts
import { WebGPU } from '@feng3d/webgpu';
import { reactive, ticker, logic, type View } from 'feng3d';
import {
    createVirtualMeshScene,
    createVirtualMeshRuntime,
} from '@feng3d/virtual-mesh';

const webgpu = await new WebGPU().init();
const sceneData = createVirtualMeshScene({
    assetUrl: '/virtual-mesh/citadel_128.vgm', // .vgm 或 .vgc 均按 magic 自动嗅探；子路径部署用相对示例页的路径
    // 默认值：errorThresholdPx=1.0、modelScale=1、debugMode='shaded'、mode='virtual'、
    // frustumCulling=true、backfaceCulling=true、occlusionCulling=true、visibilityBuffer=false、materialCount=1
});

const view: View = {
    __type__: 'View',
    canvas: document.getElementById('webgpu') as HTMLCanvasElement,
    passes: ['VirtualMeshCull', 'main', 'VirtualMeshShade'],
    root: {
        __type__: 'Object3D',
        components: [{ __type__: 'Scene', background: { __type__: 'Color4', r: 0.03, g: 0.035, b: 0.048, a: 1 } }],
        children: [{
            __type__: 'Object3D', name: 'Main Camera',
            position: { x: 10, y: 10, z: 10 },
            components: [{ __type__: 'PerspectiveCamera' }],
        }],
    },
};
const viewLogic = logic(view);
const runtime = await createVirtualMeshRuntime({ webgpu, view, data: sceneData, enableTimestamp: true });
ticker.onframe(() => { webgpu.submit(viewLogic.submit); });
// 释放/重建：runtime.dispose()（重建时重新 createVirtualMeshRuntime）
```

要点（与 [runtime.md](./virtual-mesh-runtime.md) §3 一致）：

- `View.passes` 必须显式声明 `'VirtualMeshCull'`（beforeMain compute + 深度预通道/Hi-Z）+ `'main'` + `'VirtualMeshShade'`（afterMain 着色）；示例页是完整参考实现（`packages/feng3d/examples/src/renderer/VirtualMeshDemo.ts`）。
- 只使用注入的 `@feng3d/webgpu` 唯一 device；包内不自行创建设备/取画布上下文/直调 `queue.submit`；每渲染帧 1 个 Submit；静止相机不写响应式数据 → 不重复提交。
- 调试/校验 API：`runtime.readGpuStats()`、`runtime.verifyCpuReference()`、`runtime.readVisibilityBuffer()`、`runtime.readResolvedAttributes()`、`runtime.verifyVisibilityReference()`、`runtime.readHizPyramid()`、`runtime.getMobileCompatReport()`、`runtime.getMemoryStats()`、`runtime.getStreamingStats()`。
- API 只在 `packages/virtual-mesh/src/index.ts` 统一导出（当前 183 个导出：`.vgm`/VGC1 解析与解码、场景/资产/组件数据、CPU 参考、页池/流式、画质与调试、编辑器辅助）；源代码分组见 [codec.md](./virtual-mesh-codec.md) §7.2、[streaming.md](./virtual-mesh-streaming.md) §2、[quality.md](./virtual-mesh-quality.md) §2、[editor.md](./virtual-mesh-editor.md) §2。

### 3.3 作为场景组件接入（`VirtualMeshRenderer`）

```json
{
    "__type__": "VirtualMeshRenderer",
    "asset": { "__type__": "VirtualMeshAsset", "assetUrl": "virtual-mesh/citadel_128.vgm" }
}
```

- 导入 `@feng3d/virtual-mesh` 即完成 `registerLogic('VirtualMeshRenderer', ...)` 与 `registerComponentType('VirtualMeshRenderer', { baseTypes: ['Renderable'] })` 注册（模块顶层注册，遵循仓库既有组件模式）。
- 组件继承 `Renderable`：`geometry` / `material` 是**回退网格**（缺省 `CubeGeometry` + `StandardMaterial`，工厂会显式写入组件数据，兼顾引擎阴影收集读取 `material` 的假设）；`enabled: false` 时关闭虚拟几何并走回退网格渲染。
- 全部可选字段与默认值：`errorThresholdPx` 1.0、`modelScale` 1、`debugMode` `'shaded'`、`mode` `'virtual'`、`frustumCulling`/`backfaceCulling`/`occlusionCulling` 均 `true`、`visibilityBuffer` `false`、`materialCount` 1、`streaming` `false`、`memoryBudgetMB` 8、`workerCount` 省略（自动）、`feedbackMode` `'gpu'`；完整表见 [editor.md](./virtual-mesh-editor.md) §2.2。

---

## 4. 资产构建与放置

### 4.1 工具链（Linux / WSL2，Windows 侧无原生 g++）

- 构建器：`tools/vgm-builder/`（C++20 + OpenMP，5 个源文件）；`bash tools/vgm-offline/build-vgm-builder.sh` 编译（也可由 `build-asset.sh` 按需自动编译）。
- 一条命令生成 `.vgm`（自动计算 sha256 + 结构校验）：`bash tools/vgm-offline/build-asset.sh --preset citadel --res <N> --out <out.vgm>`；也支持 `--input model.obj` / `--vmesh2 model.vmesh2` 与额外参数 `--page-bytes <N>`、`--merge-disconnected`。
- `citadel` 预设：`--res N` 生成约 `12*N*N` 源三角形；`res 128` = 196,608 tri；`res 1024` = 12,582,912 tri（10M+）。

### 4.2 两档资产（大资产不入库）

| 资产 | 来源 / 命令 | 大小 / sha256 | 是否入库 | 用途 |
|---|---|---|---|---|
| `citadel_128.vgm` | `build-asset.sh --preset citadel --res 128 --out tools/vgm-offline/out/citadel_128.vgm` | 2,470,327 B（2.36 MiB）/ `7c937be174eb659449032be0dd930bdb63c210148eaf7f83332fc12395e12646`；196,608 源三角形 / 3,520 簇 / 10 LOD / 200 页 | **入库**（唯一 `.vgm` 例外）：`packages/feng3d/examples/resources/virtual-mesh/citadel_128.vgm` | 在线预览/CI/e2e 基线/干净 clone 可复现 |
| `citadel_1024.vgm` | `build-asset.sh --preset citadel --res 1024 --out tools/vgm-offline/out/citadel_1024.vgm` | 154,191,370 B（147.05 MiB）/ `a3c73822e15dce9cfe50b1545e038e4b7ba9b9c58dd76776cab2ab6d77ddd746`；12,582,912 源三角形 / 226,443 簇 / 16 LOD / 11,708 页 | 不入库（`.gitignore` 忽略） | 10M+ 本地验收/基准；放入 `packages/feng3d/examples/resources/virtual-mesh/` |

> 资产目录规则：`packages/feng3d/examples/resources/virtual-mesh/*.vgm` 默认忽略，仅 `citadel_128.vgm` 单文件例外；`resources/` 在 dev 下以站点根 `/virtual-mesh/*` 提供，build 时复制到产物（随 Pages `/preview/engine/` 发布）。`citadel_128.vgc` 由 Vite 插件在 dev 按需 / build 时自动编码并随产物发布（不单独入库）；`manifest.json` 由插件扫描生成。

### 4.3 压缩分片容器（.vgc，流式必需）

```sh
# 生成 .vgc + 确定性 manifest（可选 --stats 含编码耗时）
node tools/vgm-offline/pack-vgc1.mjs \
  --vgm tools/vgm-offline/out/citadel_128.vgm --id citadel_128 \
  --out tools/vgm-offline/out/citadel_128.vgc --pages-per-slice 4 \
  --verify --manifest tools/vgm-offline/out/citadel_128.manifest.json

# 独立结构/CRC/逐页解码回环校验（--vgm 时逐页比对重组 VMZ8 与源页字节）
node tools/vgm-offline/verify-vgc.mjs tools/vgm-offline/out/citadel_128.vgc \
  --vgm tools/vgm-offline/out/citadel_128.vgm --decode
```

- VGC1 v1.0 布局/错误处理/版本兼容策略/量化数据见 [codec.md](./virtual-mesh-codec.md)（§3 格式、§4 分片与 Range 契约、§6 错误与版本、§8 量化）；当前运行时精确支持 `1.0`，更高 minor / 未知必需位明确拒绝；破坏性变更递增 major（如 VGC2）。
- 小型确定性测试夹具（`cube.vgm`、`small_16.vgm` 等）与生成脚本见 [tests.md](./virtual-mesh-tests.md) §4。

---

## 5. 运行示例与调试

### 5.1 本地启动（Vite dev server，端口 3000）

```sh
npm ci
npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3000
# 打开：
# http://127.0.0.1:3000/src/renderer/VirtualMeshDemo.html
# http://127.0.0.1:3000/src/renderer/VirtualMeshMetricsDemo.html
# http://127.0.0.1:3000/src/renderer/VirtualMeshStreamingDemo.html
# http://127.0.0.1:3000/src/renderer/VirtualMeshWorldDemo.html   （#1060 Phase B 多资产 PBR 世界包示例）
```

> Vite dev/preview 中间件（`packages/feng3d/examples/vite.config.ts` 的 `virtualMeshStreamingPlugin`）对 `/virtual-mesh/*` 提供静态文件 + HTTP Range 206（`Range` 头或 `?r=start-end`）+ 按需 `.vgc` 编码 + `manifest.json`。独立 Range 服务器（手动调试）：`node tools/vgm-offline/range-server.mjs --root packages/feng3d/examples/resources --port 8087 [--range=off]`。

### 5.2 在线示例（GitHub Pages；合并到 master 后自动重建）

| 入口 | URL | 说明 |
|---|---|---|
| 验收入口 | <https://feng3d-labs.github.io/feng3d/preview/> | 显示本次部署 commit SHA 与三个子入口 |
| 引擎示例站 | <https://feng3d-labs.github.io/feng3d/preview/engine/> | 引擎/WebGPU 示例索引 |
| 运行时 / 画质调试 | <https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshDemo.html> | 默认开启 Hi-Z 遮挡剔除与 Visibility Buffer（`?vis=0` 关闭 vis；`?occlusion=0` 关闭遮挡） |
| 指标与调试 | <https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshMetricsDemo.html> | 固定视角书签/HUD/采样 API/`?asset=`/`?hud=0`/`?fov=` |
| 流式加载 | <https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshStreamingDemo.html> | 默认 `citadel_128.vgc`（Range + Worker + 页池）；`?streaming=0` 整包对照 |
| 多资产 PBR 世界包 | <https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshWorldDemo.html> | #1060 Phase B：VWP1 示例世界（3 资产 / 4 张 VTC1 PBR 贴图 / 3 实例）；`?world=`/`?fallback=`/`?no-webgpu=1`；合并到 master 后生效（PR 阶段按 `preview` 标签构建预览） |
| 编辑器只读预览 | <https://feng3d-labs.github.io/feng3d/preview/editor/> | 内置默认场景；无 Node 宿主（不可保存/导入项目，见 §6） |
| PR 预览站 | <https://feng3d-labs.github.io/feng3d-previews/> | `preview/pr-<号>/...`，按需（`preview` 标签）构建；保留期与历史证据见 [release.md](./virtual-mesh-release.md) §5 |
| 文档站（已授权并接入 `pages.yml`） | `docs-site/`（[docs-site.md](./virtual-mesh-docs-site.md)） | docsify 源与构建/校验脚本；**2026-12-22 已授权且 `pages.yml` 已接入：PR 仅构建校验，合并 master 后自动部署到 <https://feng3d-labs.github.io/feng3d/docs-site/>；Phase C 合并前 `/docs-site/` 仍 404；合并后现已上线 200（2026-12-22）**（不替换旧站、`/preview/`、`/dev/`）；本地 `node scripts/check-docs-site.mjs --serve --port 8080` 预览（`127.0.0.1` 仅本地验收，不是公开验收链接）；部署/回滚见 docs-site.md §7 |

> 线上资产实测（2026-12-17，见 [release.md](./virtual-mesh-release.md) §5）：`/preview/engine/virtual-mesh/citadel_128.vgm`（2,470,327 B）与 `citadel_128.vgc`（1,265,377 B）返回 200；带 `Range: bytes=0-255` 返回 **206** + `Content-Range: bytes 0-255/<total>` + `Accept-Ranges: bytes`；`?r=0-255` 查询模式在 GitHub Pages 返回 200 整包（按设计回退整包静态加载）。

### 5.3 示例页 URL 参数

| 页面 | 参数 | 默认 | 说明 |
|---|---|---|---|
| 通用 | `?no-webgpu=1` | 关 | 模拟 WebGPU 不可用：显示明确提示/回退，不崩溃 |
| `VirtualMeshDemo.html` | `?asset=<url>` | 资产清单/完整→轻量链 | 仅接受同源 http(s) 或相对示例页的路径；失败回退现有网格路径 |
| | `?threshold=<px>` | `1.0` | 屏幕误差阈值 τ |
| | `?occlusion=0` | 开启 | 关闭 Hi-Z 两阶段遮挡剔除（回 M1 cull/finalize/shade 基线） |
| | `?vis=0` | 开启（示例页） | 关闭 Visibility Buffer（`VirtualMeshScene` 默认 false，示例页默认开启） |
| | `?materials=<N>` | `1` | 延迟材质解析材质槽数（Phase A 占位：`clusterId % materialCount`） |
| `VirtualMeshMetricsDemo.html` | `?asset=<url>` / `?threshold=<px>` | 清单/默认链 / `1.0` | 同上；`?asset=` 跨源/非 http(s) 被拒绝并回默认链 |
| | `?fov=<度>` / `?hud=0` | `50` / 显示 | 垂直 FOV（与 VM Studio 对齐用 48）；隐藏所有覆盖层用于无覆盖层截图 |
| | `?assetCache=1` | 关 | 启用 Cache Storage 做冷/热缓存对照（#1056 口径） |
| `VirtualMeshStreamingDemo.html` | `?streaming=0` | 开启 | 关闭流式，走整包静态加载（静态基线对照） |
| | `?budget=<MB>` | `8` | 页池显存预算（MB；最小需容纳常驻根页，否则明确报错） |
| | `?workers=<N>` | 自动 `min(4, max(2, hc-1))` | `0` = 主线程解码 |
| | `?range=query` | `header` | 改用 `?r=start-end` 查询参数传递 Range |
| | `?feedback=cpu` | `gpu` | 关闭 GPU feedback pass，验证 CPU 参考选层需求路径 |
| | `?feedbackInterval=<帧>` | `2`（示例页） | feedback 回读间隔帧数（运行时 controller 默认 1） |
| | `?feedbackThrottle=adaptive` | 关（固定间隔） | #1059 Phase B 自适应回读降频（`min=feedbackInterval`、`max=max(interval,8)`、`targetReadMs=12`、idleBackoff） |
| | `?ghost=0` | 开启（仅统计） | #1059 Phase B ghost-ancestor bypass 统计开关（不改选层需求） |
| | `?ringSize=<槽>` | `min(2048,max(64,totalClusters))` | #1059 Phase B feedback ring 槽位数（大场景如 `citadel_1024` 需 `ringSize=32768`） |
| | `?view=default\|near\|mid\|far` | `default` | 视角预设 |
| `VirtualMeshWorldDemo.html` | `?streaming=1` | 关（整包静态） | #1059 Phase B VWP1 多资产并发 Range 流式（每实例 `streamingAsset + instanceTransform`；单资产失败隔离；流式不可用回退静态/单资产） |
| | `?budget=<MB>` / `?workers=<N>` | `8` / 自动 | 流式每实例页池预算 / Worker 数（`0`=主线程） |
| | `?feedbackInterval=<帧>` / `?feedbackThrottle=adaptive` | `2` / 关 | 流式 feedback 回读间隔 / 自适应降频 |
| | `?world=<url>` / `?fallback=<单资产>` | `../../virtual-mesh/world/world_demo.vwp1` / `citadel_128.vgm` | 世界包 / 单资产静态回退（传空禁用） |

### 5.4 调试视图（`VirtualMeshScene.debugMode`，示例页按钮同名）

| 数值 | 模式 | 内容 | 数值 | 模式 | 内容 |
|---|---|---|---|---|---|
| 0 | `shaded` | 最小 Lambert + 腔体调制 | 5 | `cavity` | 腔体灰度 |
| 1 | `cluster` | 簇 id 哈希色 | 6 | `occlusion` | 遮挡调试：阶段一可见冷蓝灰 / 补洞回选亮橙红 |
| 2 | `lod` | LOD 色相 | 7 | `hiz` | Hi-Z 热图（mip0 深度对比度增强） |
| 3 | `wireframe` | 重心边缘线框 | 8 | `visbuffer` | Visibility Buffer（visId 簇/三角形伪彩色） |
| 4 | `normal` | 世界法线色 | 9 | `tiles` | 8×8 tile 分类（空/部分/全覆盖/边界描边） |

- 页面调试 API：`VirtualMeshDemo` 为 `window.__vm`，`VirtualMeshMetricsDemo` 为 `window.__vmMetrics`，`VirtualMeshStreamingDemo` 为 `window.__vm`；具体方法见 [runtime.md](./virtual-mesh-runtime.md) §4、[quality.md](./virtual-mesh-quality.md) §5.2、[benchmarks.md](./virtual-mesh-benchmarks.md) §3、[streaming.md](./virtual-mesh-streaming.md) §7–§8。
- 阴影/后处理/天空盒在 Phase A **明确旁路**（虚拟几何 pass 不采样 feng3d 阴影贴图 / 后处理链；静态基线 `mode='static'` 才走 ForwardRenderer）；差异说明与 Phase B 方案见 [quality.md](./virtual-mesh-quality.md) §6。

---

## 6. 编辑器接入

| 步骤 | 命令 / 位置 |
|---|---|
| 启动宿主编辑器（可保存/加载项目） | `npm run build --workspace feng3d-editor` 后 `node packages/editor/bin/serve.mjs --port 3000 --new tmp/vm-editor-project`（或 `--project <已有项目>`）；打开 `http://127.0.0.1:3000/` |
| 启动 dev（流式 Range 206 生效） | `npm run dev --workspace feng3d-editor -- --port 3130` |
| 只读在线预览 | <https://feng3d-labs.github.io/feng3d/preview/editor/>（无 Node 宿主：不保存/加载项目、不导入导出、无宿主构建/AI 桥接；Phase B 主视口虚拟几何/面板/检查器内置资产选择仍可用，仅「导入到项目」/磁盘保存需本地宿主） |
| 打开面板 | 右侧/底部「虚拟几何」标签（选中含 `VirtualMeshRenderer` 的对象时自动打开）；面板可加载资产/调参/挂载组件/导入到项目/查看缩略图·项目资产·簇·LOD·显存·流式状态与主视口虚拟几何区块 |
| 导入资产（复制 `.vgm`、按需打包 `.vgc`、生成 `<name>.virtualmesh.json`） | `node tools/vgm-offline/virtual-mesh-import.mjs --src <a.vgm> --out-dir Assets/virtual-mesh --pack --json`；或在编辑器面板选本地 `.vgm/.vgc` 后点「导入到项目」（宿主打开项目时写资产 + 描述 + 缩略图） |
| 校验描述与资产（大小/sha256/格式/头计数） | `node tools/vgm-offline/virtual-mesh-import.mjs --verify Assets/virtual-mesh/<name>.virtualmesh.json --base-dir Assets/virtual-mesh --json` |
| 导出（复制资产 + 规范化引用） | `node tools/vgm-offline/virtual-mesh-import.mjs --export Assets/virtual-mesh/<name>.virtualmesh.json --out-dir tmp/vm-export --base-dir Assets/virtual-mesh --json` |

- 路径约定：描述 `<name>.virtualmesh.json`（类型后缀）；项目内资产 `Assets/virtual-mesh/<name>.vgm`（源）与可选 `.vgc`；运行期 URL `virtual-mesh/<name>.vgm|vgc`；Phase B 宿主静态服务把 `/virtual-mesh/*` 映射到项目 `Assets/virtual-mesh`（优先）或构建产物并支持 Range 206；引用支持 `virtual-mesh/`、`Assets/virtual-mesh/`、相对场景 `../Assets/...` 与 `.virtualmesh.json` 描述解析。
- 回退：`enabled=false` / 资产缺失或初始化失败 / 无 WebGPU（可用 `?vm-nowebgpu=1` 模拟）/ 流式不可用；行为表见 [editor.md](./virtual-mesh-editor.md) §5 与 [migration.md](./virtual-mesh-migration.md) §3。
- 已知限制（主视口 overlay 不与场景共享深度/阴影、多组件独立页池、资源浏览器完整缩略图网格待后续、预览自建设备回退等）见 [editor.md](./virtual-mesh-editor.md) §7；验收步骤与 Phase A 51 项 / Phase B 57 项数据见 §6。

---

## 7. 流式加载（VGC1 + HTTP Range）

- 服务端要求（CDN/对象存储需逐项验证）：`GET`/`HEAD` 单段 `Range: bytes=start-end` → `206` + `Content-Range: bytes start-end/total` + `Content-Length` + `Accept-Ranges: bytes`，`total` 必须等于真实文件长度；越界/非法 Range → `416`；5xx/408/429/网络错误/超时按指数退避重试（默认最多 2 次）；客户端**不依赖 `Accept-Ranges` 探测**——首个请求返回 200 或失败即回退整包；可选 `?r=start-end`（`rangeMode: 'query'`）。
- 运行时默认（`createVirtualMeshRuntime({ streaming: true | { ...options } })`；完整选项与类型见 `packages/virtual-mesh/src/data/VirtualMeshStreaming.ts`）：

| 选项 | 默认 | 说明 |
|---|---|---|
| `memoryBudgetMB` | `8` | 页池显存预算（MB）；容量 = `floor(budget×1 MiB / slotBytes)`；预算不足以容纳常驻根页 → 构造即抛明确错误 |
| `workerCount` | 自动 `min(4, max(2, hc-1))` | Worker 解码池大小；`0` = 主线程 |
| `rangeMode` | `'header'` | `header`（默认）或 `query`（`?r=start-end`） |
| `feedbackMode` | `'gpu'` | `gpu`（反馈着色器 + ring 回读，空时 CPU 兜底）或 `cpu` |
| `feedbackIntervalFrames` | `1` | feedback 回读间隔帧数（示例 URL 默认 2） |
| `maxConcurrentSlices` | `2` | 并发 slice 取回上限 |
| `sliceCacheBytes` / `decodedCacheBytes` | `4 MiB` / `8 MiB` | slice 字节 LRU 缓存 / 解码页载荷 LRU 缓存（`0` 禁用解码缓存） |
| `maxRetries` / `retryDelayMs` / `timeoutMs` | `2` / `100` / `0`（不超时） | Range 重试与超时 |
| `fallbackToStatic` | `true` | 流式不可用/失败时回退整包静态加载；`false` 时抛错 |
| `allowMainThreadDecodeFallback` | `true` | Worker 不可用/失败时是否允许降级主线程解码 |
| `feedbackRingSize` | 未提供时自适应（`?ringSize=` 可固定） | #1059 Phase C：缺省按场景规模自适应，初始 `nextPow2(totalClusters×0.125)` 夹在 `[minSize, maxSize]`（`citadel_1024` → 32,768），着色器容量 `min(maxSize, nextPow2(totalClusters))`（默认上限 65,536），`feedbackCount > 有效容量` 自动扩容/CPU 需求并集；显式数值保持固定模式；`feedbackRingAdaptive=false` 回退旧默认 `min(2048, max(64, totalClusters))`；相关选项 `feedbackRingMinSize`（默认 `min(2048, max(64, totalClusters))`）、`feedbackRingMaxSize`（默认 65,536，64 对齐）、`feedbackOverflowCpuBlend`（默认 true） |
| `admissionControl` | 未配置（关） | #1059 Phase C 低预算准入/背压/可见集保护：`{ enabled, maxRequestsPerPump?, protectDemand?=true, evictionCooldownFrames?=30, prioritize?='cluster-count'\|'page-id'\|'none' }`；`StreamingDemo` 在 16–48 MB（含 32 MB）默认开启（`?admission=1/0`、`?admissionCooldown=`、`?admissionMaxRequests=`），`WorldDemo ?streaming=1` 在 ≤48 MB 默认开启（`?admission=0/1`） |
| `sharedGpuPool` / `sharedGpuOwnerId` | 未提供（每 runtime 独立 arena） | #1059 Phase C：注入 `createSharedGpuPagePool({ device, webgpu?, memoryBudgetMB, maxPageBytes?, streamShares?, retainPayload? })` 后多 runtime/多资产共享统一 GPU 4 KB 缓冲区与预算；`recommendSharedGpuStreamShares(extents)` 按页数据推荐流比例；`VirtualMeshWorldDemo ?streaming=1` 默认开启（`?sharedGpu=0` 回退独立 arena）；`memory.sharedGpuArena/sharedGpuPoolBytes/sharedGpuUsedBytes/sharedGpuOwnerUsedBytes/sharedGpuPoolOwners` 给出显存分项；池适配器 `createSharedGpuPagePoolAdapter` 实现既有 `StreamingPagePool` 接口 |
| `feedbackThrottle` | 未配置（固定 `feedbackIntervalFrames`） | #1059 Phase B：`{ mode:'fixed'\|'adaptive', minIntervalFrames?, maxIntervalFrames?, targetReadMs?, growFactor?, idleBackoff? }` 回读降频 |
| `ghostAncestorBypass` | `false`（控制器选项；示例默认开启仅统计） | #1059 Phase B：页级 DAG ghost-ancestor 旁路状态/统计（缺失祖先不阻塞/不强制拉取/后代不被错误淘汰） |
| `streamingAsset`（`createVirtualMeshRuntime` 选项） | 未提供 | #1059 Phase B：预打开流式资产（VWP1 世界内嵌资产）直接进入流式装配，跳过探测/引导 |
| `instanceTransform` | 未提供 | #1059 Phase B 流式实例变换 `{ translation:[x,y,z], scale }`（平移+均匀缩放；簇球/误差在元数据侧变换，#1059 Phase F 起顶点流保持资产局部坐标、由着色器 `instanceTransform` uniform 按 `localPos * (modelScale * scale) + translation` 施加，多实例可各自独立且可共享四流 GPU 块） |

- 运行期统计/句柄：`runtime.streaming.waitForConverged()`、`runtime.streaming.pumpOnce()`、`runtime.getStreamingStats()`（Range 请求数/字节、Worker 模式、页池驻留/容量/淘汰/命中率、feedback/降频跳过/有效间隔、ghost 旁路统计、完整性 `pagesDecoded/pagesCrcVerified/slicesCrcVerified`、内存分项、回退原因）。
- **#1059 Phase C 流式增强**：世界级共享 Worker 解码池 `createSharedWorkerDecodePool({ workerCount?, createWorker?, allowMainThreadFallback? })` + `bindAsset(assetId)`（`openVwp1StreamingWorld` 缺省跨资产共享；`sharedWorkerPool` 可跨世界/重复实例复用；不可用时降级主线程）；贴图并行 Range `textureConcurrency`（默认 4；`1` 顺序兼容）；统一 GPU 4 KB 页池、自适应 ring、准入控制见上表；实测（2026-12-17：统一池 vs 独立 arena −66.75% 显存、10M+ 默认自适应 ring 96 MB 收敛、32 MB 准入淘汰大降）与验收脚本见 [streaming.md](./virtual-mesh-streaming.md) §9.2。
- **#1059 Phase D 流式增强**：`VirtualMeshStreamingOptions.budgetLod/workerFetch/workerFetchFallback/rangeMergeGapBytes/rangeMergeMaxSlices/rangeMergeMaxBytes`；`StreamingDemo ?budgetLod=1/0&budgetLodMaxScale=&workerFetch=0/1&merge=0/1`；预算感知 LOD 在准入开启且预算 ≤48 MB 默认启用（阈值倍率统计见 HUD）；10M+ 实测 32 MB 收敛约 1.3–1.7 s（阈值 3.485× / 淘汰 0 / Range 64 / wire 7.92 MB / 主线程解码 0 ms）、36 MB 约 1.3–1.7 s（0 淘汰 / Worker 约 66–67×206 / wire 约 8.2–8.3 MB）、96 MB 约 1.6–2.4 s 量级（Worker 内 fetch 约 156–163×206 / 合并多 slice span（精确值见 pinned report） / 0 回退）、32 vs 96 MB 静止帧强差异约 2%；逐次精确值见 pinned report，详情与边界见 [streaming.md](./virtual-mesh-streaming.md) §9.3。
- **#1059 Phase E 流式增强（历史基线）**：`openVwp1StreamingWorld({ rangeGapAdaptive?, rangeMergeGapBytes?, rangeMergeMaxSlices?, rangeMergeMaxBytes? })`、`openVgcStreamingAsset({ rangeGapAdaptive? })`、`VirtualMeshStreamingOptions.{rangeGapAdaptive, disposeAssetOnDispose}`；`WorldDemo ?rangeGap=0`（静态合并回退）、`?shareAssets=0`（同资产多实例每实例副本回退）；`resolveRangeGapPolicy`/`planWorldSliceSpans`/`world.fetchDecodePages` 统计字段见 [streaming.md](./virtual-mesh-streaming.md) §9.4；Phase E 旧评估包数据（40–45×206、20 span/94 slice、327 页等）为历史口径，已被 §9.5 的 Phase E2 新评估包取代。
- **#1059 Phase F 跨变换实例共享（2026-12-22）**：同一流式资产多实例共享四流 GPU 块与上传（`dedupeDecodedStreams` + `sharedGpuDecodedShareKey`；布局 `sharedVertices/sharedIndices/sharedPayload`，统计新增 `sharedStreamVertexBlocksSaved/sharedStreamVertexBytesSaved`；`?dedupeDecoded=0` 回退）；`instanceTransform` 由着色器 uniform 施加（不改变现有调用方式，静态/恒等路径公式兼容）；评估包 usedBytes 省 3,937,280 B / 28.78%、uploadBytes 同样省 3,937,280 B / 28.81%，真实 GPU 回读 0 mismatch，去重开关 0 px，流式（着色器变换）vs 静态（CPU 烘焙）同相机强差异 0.2698%；最终 clean head `--large-asset --eval-world` 浏览器验收 78/78 PASS（含 10M+ 96/32/36 MB；`evalRealWorld` 未运行少 3 项；仅证明流式收敛、驱逐与资源节省回归通过）；证据 pinned report gitHead=daf8164d8…（原最终 head 7626932de 相对仅 7 个 docs/benchmark 文件变化；本轮审核文档修复后新 head 同样 docs-only）；详见 [streaming.md](./virtual-mesh-streaming.md) §9.6。
- **#1059 Phase E2（世界运行时接入世界级 planner / 跨资产 span / 资产引导合并 / GPU 解码流去重）**：`createWorldPageFetchScheduler`/`VirtualMeshStreamingOptions.fetchDecodePages`/`OpenVwp1StreamingOptions.bootstrapMergeMaxBytes`/`SharedGpuPagePoolOptions.dedupeDecodedStreams`/`VirtualMeshStreamingOptions.sharedGpuDecodedShareKey`；WorldDemo `?worldPlanner=0`、`?bootstrapMerge=0`、`?dedupeDecoded=0` 回退；世界评估包（64 MB，新本地包 5,975,936 B / sha256 `b90f51ad…`）：4 runtime 收敛 / 网络 28×206 / 1,939,755 B（`?worldPlanner=0` 34×206 / 2,362,012 B → 省 6 次/422,257 B/17.88%）/ `worldPlanCalls=6`、`worldPlannedSpans=16`、`worldMergedSpans=10`（55 slice）、`worldDedupedPages=39`、`worldRequestedPages=151` / Worker 16×206 0 回退 / 主线程 0 ms / `bridgedSlices=0`；同资产多实例共享 vs 副本：28 vs 36×206、省 8 次/514,491 B/20.96%，画面强差异 0 px；GPU 解码流去重 vs `?dedupeDecoded=0`：used/upload 各省 1,220,608 B（10.34%），真实 GPU 回读 0 mismatch、静态帧 0 px；`world_demo` 资产引导合并 3 资产→1 Range（本 head 实测 8×206，省 5 次、`bootstrapSavedRequests=5`；13×206 为 Phase E 历史归档基线，非本 head 同轮 A/B）；真实 2K PBR 世界包贴图 4×206 / 14,680,320 B / `textureLoadMs` 合并 #1105 后世界贴图默认 Worker 解码约 0.2–0.5 s 量级（不同 run：合并前主线程路径 clean-head 529.2 ms / 合并后首次 clean-head 241.2 ms / 上一最终 head pinned 253.6 ms；本次最终 head 逐次精确值以 pinned report 为准）；详见 [streaming.md](./virtual-mesh-streaming.md) §9.5。
- **VWP1 世界包并发流式（#1059 Phase B）**：`openVwp1StreamingWorld({ url, assetIds?, workerCount?, maxConcurrentSlices?, isolateAssetErrors?, rangeMode? })` → `{ kind:'streaming', world }` 或 `{ kind:'fallback', reason:'range-unsupported'|'not-vwp1'|'world-invalid', fullBody? }`；`world.fetchDecodePages([{ assetId, pageIds }...])` 跨资产按 slice 并发取回/解码、单资产错误/取消隔离；`world.loadTexture/loadAllTextures()` 按 VTC1 表世界绝对偏移 Range 解码；`world.rangePlan()/rangeLog()/stats()` 审计世界偏移映射与 206 请求；`world.cancelAsset(id)/cancelAll()/dispose()`。示例见 `VirtualMeshWorldDemo ?streaming=1`；跨资产共享 4 KB 池/多实例 DAG/ghost/throttle 直接导出见 `@feng3d/virtual-mesh`（`createSharedPageArena`/`createSharedPagePool`/`createMultiAssetDagResidency`/`createFeedbackThrottle`）。
- 回退规则与验收证据见 [streaming.md](./virtual-mesh-streaming.md) §6–§10；GitHub Pages 实测 `.vgc`/`.vwp1` Range 206 见 [streaming.md](./virtual-mesh-streaming.md) §8 与 [release.md](./virtual-mesh-release.md) §5。
- 地址解析：示例页默认使用相对路径 `../../virtual-mesh/citadel_128.vgc` / `../../virtual-mesh/world/world_demo.vwp1`（子路径部署同样有效）。

---

## 8. 画质与性能开关速查

| 开关 | 默认 | 作用 | 关闭方式 |
|---|---|---|---|
| `occlusionCulling` | `true` | Hi-Z 两阶段遮挡剔除 + 二次补洞（depth prepass + 双 Hi-Z，不改绘制结果） | `occlusionCulling: false` / 示例 `?occlusion=0` |
| `visibilityBuffer` | `false`（`VirtualMeshScene`）/ 示例页 `VirtualMeshDemo` 默认开启 | `r32uint` Visibility Buffer + 8×8 tile 分类 + 延迟材质解析（额外 vis pass + classify/resolve compute） | `visibilityBuffer: false` / `VirtualMeshDemo?vis=0` |
| `frustumCulling` / `backfaceCulling` | `true` / `true` | 视锥 / 法线锥背面剔除 | 字段设 `false` |
| `mode` | `'virtual'` | `virtual` 虚拟几何 / `static` 同模型静态网格基线（ForwardRenderer） | `mode: 'static'`；流式模式下不提供静态基线（用 `?streaming=0` 整包对照） |
| `debugMode` | `'shaded'` | 10 种调试视图（§5.4） | — |
| `errorThresholdPx` / `modelScale` | `1.0` / `1` | 屏幕误差阈值 / 统一缩放 | — |
| `materialCount` | `1` | 延迟材质解析材质槽数（Phase A 占位） | — |
| `shadows` | `false`（PBR 路径） | #1061 Phase B 虚拟几何方向光自阴影（1024² depth32float 阴影贴图 + PCF 3×3 + 纹素归一化偏置；仅 PBR 材质路径生效） | `shadows: false` / 示例 `?shadows=0`（WorldDemo 默认开）；或关闭 PBR 回 Lambert 基线 |
| `postProcess` | `true`（PBR 路径） | #1061 Phase B HDR 后处理链（rgba16float 目标 + 曝光/ACES/Reinhard + sRGB + 混合）；关闭时片元内联同一公式直写画布 | `postProcess: false` / 示例 `?post=0` |
| `preserveBackground` | `false` | #1061 Phase B 保留主 pass 背景/天空盒（画布 `loadOp:'load'` + `src-alpha` 混合叠加） | 默认关闭；`?preservebg=1` 开启 |
| `triangleCulling` / `triCullMinPixels` | `false` / `0.25` | #1061 Phase B 逐三角形剔除（退化/背面/微三角）+ 可见三角形压缩 + GPU `DrawIndirect`；仅 PBR 路径生效 | `triangleCulling: false` / 示例 `?tricull=1`、`?tricullpx=0`（仅背面/退化，严格等价基线） |
| PBR 材质（运行时选项） | 无（Lambert 基线） | `createVirtualMeshRuntime({ pbrMaterial })` / `runtime.setPbrMaterial()`；示例 `?pbr=1` 加载 `world/pbr_*.vtc1` 四通道（`__vm.setPbr(true)`） | 不传/`setPbrMaterial(null)` 回退无贴图 Lambert；缺失通道 1×1 纯色回退 |
| `lighting`（运行时选项） | 顶部光 + 半球环境 | 方向光颜色/强度/方向、天空/地面环境色/强度、曝光、色调映射（aces/reinhard/linear）、阴影强度 | 传入 `lighting: {...}` 覆盖；WorldDemo 与示例已按场景同步 |
| `triCullCapacity`（运行时选项） | `min(DAG 三角形总数, 32M)` | 逐三角形剔除可见表容量（u32 条数；10M+ 默认上界 ~100 MB，可调小/溢出计 `triCull.overflow`） | 示例 `?tricullcap=2000000`；关闭 `triangleCulling` 不分配（仅 1 u32 占位） |
| `enableTimestamp` | `false` | 请求 `timestamp-query` 量 GPU Shade pass 耗时（可选特性） | 默认关闭 |
| VWP1 AVIF 直存（离线打包 opt-in） | 默认关闭（仍 VTC1+VTCM） | spec 贴图 `format:'avif'` / `pack-vwp1 --avif-direct` 时 VWP1 直接存 AVIF 原始字节（encoding=4、含 AVIF 时 Header minor=1、manifest `textures[i].avif` 摘要必填且与二进制一致；AVIF 与 `mipCache`/VTCM 互斥）；运行时浏览器解码为 RGBA8 上传（GPU 显存约 4.57× BC 直传；`mainThreadBlockMs=0` 仅 VTC1 mip Worker 指标、不代表 AVIF 解码零耗时，AVIF 解码耗时见 `textureAvifDirectDecodeMs`/`textureMainThreadDecodeMs`） | 不指定 `format:'avif'`/不加 `--avif-direct` 即回退默认 VTC1+VTCM；纯 VTC1 世界 minor=0 逐字节不变；详见 [world.md](./virtual-mesh-world.md) §16.7 |

- 数值口径与实测数据：M1 运行时 [runtime.md](./virtual-mesh-runtime.md) §5；#1056 指标 [benchmarks.md](./virtual-mesh-benchmarks.md) §5；同资产同相机 1:1 [same-asset.md](./virtual-mesh-same-asset.md)；#1063 轻量基准/22 项阈值 [benchmark-thresholds.md](./virtual-mesh-benchmark-thresholds.md)；画质验收 [quality.md](./virtual-mesh-quality.md) §10。
- 固定验证命令（干净 clone 可复现，详见 [ci-matrix.md](./virtual-mesh-ci-matrix.md) §6）：
  - `npx vitest run packages/virtual-mesh`（33 文件 / 236 条：234 passed + 2 skipped 基准 spec）
  - `PLAYWRIGHT_HEADLESS=1 npm run test:e2e:virtual-mesh`（真实 GPU：行为层 + 亮像素 ≥20000 + 像素基线；软件/无 GPU：仅严格行为层）
  - `node tools/vgm-offline/verify-test-fixtures.mjs`、`node scripts/vm-asset-pipeline.mjs --out tmp/vm-asset-pipeline --res 32`
  - `npm run bench:virtual-mesh:m2` + `node scripts/check-virtual-mesh-bench.mjs --measured ...`

---

## 9. 回退与已知限制（摘要）

- **不支持的设备/能力**：无 WebGPU、`requestAdapter()` 为 null、无 `bgra8unorm-storage` → 明确提示（示例/编辑器不会白屏崩溃）；引擎本身 WebGPU-only，无软件回退渲染。详见 [migration.md](./virtual-mesh-migration.md) §3。
- **资产缺失/损坏/初始化失败**：示例页回退现有网格路径（`CubeGeometry` + `ForwardRenderer`）+ 明确提示；编辑器面板切回退网格视图；组件 `enabled=false` 时组件本身以回退几何/材质渲染（`geometry`/`material`）。
- **流式不可用**：非 VGC1 资产 / 服务端忽略 Range（200）/ Range·解码错误 → 按 `fallbackToStatic` 回退整包静态加载（默认开启）；`fallbackToStatic: false` 时抛错。世界包流式：探测 200→`range-unsupported` 整包静态；非 VWP1→`not-vwp1`；单资产打开/取页失败默认隔离（`assetErrors`/`failedAssets`），`isolateAssetErrors:false` 抛错；`VirtualMeshWorldDemo ?streaming=1` 跳过失败资产实例继续渲染其余。
- **流式预算不足**：页池容量不足时只请求可容纳页并计 `deferred`/`rejected`、`converged=false`（不虚报收敛、不崩溃）；预算小于常驻根页时构造即抛明确错误。10M+ `citadel_1024` 实测（Phase D，2026-12-17）：96 MB（1,396 槽）收敛约 1.6–2.4 s 量级（Worker fetch 约 156–163×206 0 回退 / 主线程 0 ms）；32 MB（465 槽）预算感知 LOD 收敛约 1.3–1.7 s（阈值 3.485× / 需求约 290–300 / 驻留 448 / 淘汰 0 / 64×206 / 7.92 MB / 主线程 0 ms）；36 MB 约 1.3–1.7 s（0 淘汰 / Worker 约 66–67×206 / wire 约 8.2–8.3 MB）；`budgetLod=0` 准入-only 对照仍如实未收敛（淘汰约 40–45 / Range 约 150 / 约 11.5 MB，需求约 1,290 > 465 槽）；32 MB 无准入基线未收敛（逐次微变，以 pinned report 为准）；画质强差异约 2%；精确值以 pinned report 为准。
- **大场景 feedback ring**：Phase C 缺省按场景规模自适应（`citadel_1024` 初始 32,768/容量 65,536；`feedbackCount` 截断检测自动扩容 + 容量用尽 CPU 需求并集；显式 `feedbackRingSize` 固定模式保留）；旧默认 `min(2048,max(64,totalClusters))` 在 10M+ 默认视角每帧丢 88.86% 条目，可用 `feedbackRingAdaptive=false` 回退（不推荐）。
- **反馈降频**：`feedbackThrottle:{mode:'adaptive',minIntervalFrames,maxIntervalFrames,targetReadMs,growFactor,idleBackoff}` 或 `StreamingDemo ?feedbackThrottle=adaptive`；模拟 40 ms/次回读下 adaptive 省 84% 回读开销（12 次/480 ms vs fixed-2 75 次/3,000 ms），需求发现延迟 3 帧（50 ms；`notifyActivity` 可 0 延迟）；`waitForConverged` 强制回读不受降频影响。
- **VWP1 AVIF 直存（#1060 Phase F-B，opt-in）**：默认仍 VTC1+VTCM；启用后 AVIF 解码为 RGBA8 上传（1K 4 贴图完整 mip 约 22.37 MB vs BC 4.89 MB ≈ 4.57×），压缩直传统计 `gpuDirectChannels/gpuBytes` 不计入 RGBA8 fallback；回滚/关闭只需改用默认 VTC1+VTCM 规则（不生成 `format:'avif'`/不加 `--avif-direct`），旧 VTC1 与 VWP1 minor=0 世界保持逐字节不变；1K 同相机 A/B 像素差 mean 2.0049/p95 4/max 162、PSNR 30.088 dB（阈值内）；详见 [world.md](./virtual-mesh-world.md) §16.7 与 [avif-vwp1.md](./virtual-mesh-avif-vwp1.md) §6。
- **已知限制**：Phase C 统一 GPU 4 KB 页池按流（vertexPos+vertexNormal/indices/payload）分缓冲并固定流容量比例（受 M1 单 `vertBase` 绑定约束；用 `recommendSharedGpuStreamShares` 按真实页比例推荐，GPU 真实分缓冲 4 KB 取整使 citadel_128 容量收益为 138 页 vs 129 槽/+6.98%，低于 Phase B 逻辑合并池的 153 页/+18.6%），同资产不同 `instanceTransform` 的实例 GPU 上传由 Phase E2 的 indices/payload 跨实例共享扩展为 **Phase F 四流共享**（`dedupeDecodedStreams`，vertexPos/vertexNormal/indices/payload 全部复用块与上传，实例平移+均匀缩放由着色器 `instanceTransform` 施加；评估包 usedBytes 省 3,937,280 B/28.78%、uploadBytes 同样省 3,937,280 B/28.81%，真实 GPU 回读 0 mismatch，去重开关画面 0 px），流式（着色器变换）vs 静态（CPU 烘焙）同相机强差异 0.2698%；**内存释放口径**：共享池自有资源已释放（`residentPages=0`、`owners=0`、`usedBytes=13,312 B` 仅剩哑页块）；设备侧剩余约 25.5 MB 由引擎 View 管线/绑定组缓存持有；整机无泄漏未由本次单次快照证明；Worker 内 fetch/多段合并 Range/HTTP2 gap planner/资产级跨 slice 合并已由 Phase D/E 补齐，**Phase E2 已把浏览器世界运行时接入 `world.fetchDecodePages`/`planWorldSliceSpans`（§9.5，A/B 省 6×206/422,257 B）并补小世界资产引导合并与跨资产 span 合并路径（低延迟 VWP1 资产间间隙含引导前缀约 9.31 KiB（9,537 B，约 9.5 KB）> 64 B，评估包未触发跨资产 slice 合并，单测显式 gap 覆盖；桥接间隙缓存本场景 `bridgedSlices=0` 未命中）**；真实 2K PBR 经 VWP1 仍走 VTC1 通道；世界贴图默认 Worker 解码、全通道 BC 直传世界贴图已由 #1105 合入（`?texdec=main` 可回退主线程）；**Phase F-A §9.7 已交付请求级 opt-in 引导前缀桥接（默认关闭，`?bootstrapBridge=1`）；剩余为持久跨 span 缓存/大世界评估等未做**；剩余 AVIF 直存 VWP1/AVIF→BC 等；移动端/Android 未真机验证、`@feng3d/webgpu` 画布 usage 需 `bgra8unorm-storage`、10M+ 浏览器仅本机单次 headless Chrome 159.0.8154.60，WebGPU/WebGL adapter 仅识别为 nvidia/ampere，具体型号与 device 未暴露（非 CI 门禁/跨 GPU 矩阵）、编辑器主视口为回退网格占位、npm 包仍为源码发布、发布包未含根级许可文件（口径见发布文档）、旧站 packages/feng3d.com 为 2020 快照未替换；虚拟几何文档站已部署到 /docs-site/（<https://feng3d-labs.github.io/feng3d/docs-site/>）。**#1061 Phase B 已补齐最小统一**：PBR 材质/贴图（VTC1 四通道 + BRDF + mip/色彩空间 + 缺省回退）、虚拟几何自阴影（1024² 深度图 + PCF 3×3，独立于 ForwardRenderer 阴影图集）、HDR 后处理（rgba16float + ACES/Reinhard + sRGB）、保留主 pass 背景/半球环境光、逐三角形剔除 + DrawIndirect、移动端 15 项评估/画质档位；**仍留 Phase C**：共享 ForwardRenderer 阴影图集、feng3d `SkyBox` cubemap 真实 IBL、MSAA/FXAA 抗锯齿、间接 dispatch/可见表分块、Android 真机矩阵、10M+ 流式自动化门禁。完整清单（含 Phase C 归属）见 [streaming.md](./virtual-mesh-streaming.md) §10、[quality.md](./virtual-mesh-quality.md) §16–§21、[release.md](./virtual-mesh-release.md) §6 与 [migration.md](./virtual-mesh-migration.md) §5。

---

## 10. 常见问题（FAQ）

- **为什么 `npm i @feng3d/virtual-mesh` 现在装不到？** 尚未实际发布（发布就绪，待负责人授权）；当前从仓库 workspace 引用，发布步骤见 [release.md](./virtual-mesh-release.md) §4。
- **为什么 `VirtualMeshMetricsDemo` 默认显示 `citadel_128` 而不是 10M+？** 10M+ 大资产不入库；在线预览默认加载随仓库发布的 2.36 MiB 轻量资产（清单 `virtual-mesh/manifest.json` 驱动、零 404 探测）。本地放置 `citadel_1024.vgm` 后清单包含它，会优先加载；也可 `?asset=` 指定。基准数字（#1056）使用 `citadel_1024.vgm` 采集，不能用 `citadel_128` 复现。
- **打开示例页提示回退 / 无 WebGPU？** 确认浏览器为支持 WebGPU 的桌面 Chrome/Edge 且已启用；若提示 `bgra8unorm-storage` 不支持，属于已记录的 Phase A 回退路径（见 §9）。
- **流式页一直不收敛？** 查看 HUD 流式统计：`fallback.reason`、`controller.converged`、`pool.evictions/deferred`；若服务端不支持 Range 会回退整包（`active=false`）；低预算（如 2 MB）可能按设计不收敛（`deferred` 大、`converged=false`）——换较大 `?budget=` 或减少模型复杂度。
- **为什么编辑器主视口以前是立方体？现在呢？** Phase A 主视口/组件曾以回退网格占位；Phase B 起主视口直接以虚拟几何 pass 渲染 `VirtualMeshRenderer`（等价相机变换/多组件/拾取），运行时成功接管时隐藏回退网格，禁用/失败/无 WebGPU 时恢复回退网格（见 [editor.md](./virtual-mesh-editor.md) §4.4/§5）。

---

## 11. 文档索引（避免重复）

> 单一事实源说明：**本文件**负责使用入口与能力边界摘要；各专项事实以对应文档为准；`virtual-mesh-sprint-report.md` 与 `virtual-mesh-same-asset.md` 是阶段/对比记录；发布与兼容/回退汇总是 [`virtual-mesh-release.md`](./virtual-mesh-release.md) 与 [`virtual-mesh-migration.md`](./virtual-mesh-migration.md)。

| 文档 | 读者 | 内容 / 何时看 |
|---|---|---|
| [virtual-mesh-user-guide.md](./virtual-mesh-user-guide.md)（本文） | 使用者/接入者 | 安装/接入/资产构建/运行示例/编辑器/流式/调试开关/FAQ，全文索引入口 |
| [virtual-mesh-migration.md](./virtual-mesh-migration.md) | 迁移者/维护者 | 特性开关默认值与关闭方式、从传统网格迁移步骤、回退路径矩阵与验证记录、兼容矩阵、编辑器只读/宿主限制 |
| [virtual-mesh-release.md](./virtual-mesh-release.md) | 维护者/审核者 | 包内容与打包验证、版本策略与发布清单、示例/文档站点与链接可达性核对、Pages Range 206 实测、已知限制/Phase B/C 路线（发布就绪，未发布） |
| [virtual-mesh-docs-site.md](./virtual-mesh-docs-site.md) | 维护者/执行者/审核者 | docsify 文档站源 `docs-site/` 结构、与 `docs/` 单一来源同步/链接重写规则、构建/本地预览/静态+headless+示例链接校验命令与结果、CI 接入、Phase C 授权并接入 `pages.yml`（PR 仅构建校验，合并 master 后自动部署；Phase C 合并前 `/docs-site/` 仍 404；合并后现已上线 200（2026-12-22）；旧站、`/preview/`、`/dev/` 不替换；npm 不发布不推 tag）/回滚/AC 状态 |
| [releases/virtual-mesh-changelog.md](./releases/virtual-mesh-changelog.md) | 维护者/使用者 | M1 + M2 Phase A 变更记录（按 PR/commit）、版本策略、已知限制与 Phase B 计划 |
| [virtual-mesh-prototype.md](./virtual-mesh-prototype.md) | 决策者/执行者 | M1 规划：VM 复用清单/架构映射/里程碑/许可合规（§5，#1057） |
| [virtual-mesh-offline-pipeline.md](./virtual-mesh-offline-pipeline.md) | 执行者 | #1053 离线资产管线：`vgm-builder` 编译、10M+ 构建、VGS1/VMS1/WMT1/WTX1 最小打包、解析校验、VM 对照 |
| [virtual-mesh-webgpu-spike.md](./virtual-mesh-webgpu-spike.md) | 理解者/执行者 | #1054 `@feng3d/webgpu` 能力 spike：≤8 storage / indirect draw·dispatch / 单 submit / timestamp 约束 |
| [virtual-mesh-runtime.md](./virtual-mesh-runtime.md) | 执行者 | #1055 运行时最小闭环：缓冲布局、选层公式/父子互斥、示例与交互、AC-1..AC-6 实测、VM 口径对照 |
| [virtual-mesh-codec.md](./virtual-mesh-codec.md) | 执行者/审核者 | #1060 Phase A + Phase B v1.1 VMR3 元数据熵压缩：VGC1 格式规范、分片/Range 契约、错误与版本策略、编解码 API、压缩率/解码耗时量化 |
| [virtual-mesh-world.md](./virtual-mesh-world.md) | 执行者/审核者 | #1060 Phase B：VTC1 PBR 贴图容器、VWP1 多资产世界包（Range/回退/示例页 `VirtualMeshWorldDemo`）、VMR3 收益、量化基准与 VM WTX1/WMT1 对照、AC 闭合（Phase B 部分） |
| [virtual-mesh-streaming.md](./virtual-mesh-streaming.md) | 执行者/审核者 | #1059 Phase A + Phase B：Range 206 服务端要求、Worker 池、GPU 页池/LRU/feedback/DAG 驻留、回退；Phase B 多资产 VWP1 并发流式、共享 4 KB 块池、ghost bypass、feedback 降频、10M+ 浏览器实测（96 MB 收敛/32 MB 压力）、40 项验收与量化、Phase C 风险映射 |
| [virtual-mesh-quality.md](./virtual-mesh-quality.md) | 执行者/审核者 | #1061 Phase A：Hi-Z 两阶段+补洞、Visibility Buffer+8×8 tile、调试视图/数据、阴影/后处理旁路边界、小物体/移动端结论 |
| [virtual-mesh-editor.md](./virtual-mesh-editor.md) | 执行者/审核者 | #1062 Phase A + Phase B：`VirtualMeshAsset`/`VirtualMeshRenderer`、导入导出校验 CLI、编辑器面板与预览、序列化回退、Phase A 51 项验收；Phase B 主视口虚拟几何/变换/多组件/拾取、项目导入/引用/缩略图、检查器专属控件、宿主 Range 206、Pages Range 实测、57 项验收、Phase C 剩余 |
| [virtual-mesh-tests.md](./virtual-mesh-tests.md) | 执行者/审核者 | #1065 Phase A：测试清单/夹具/边界用例/覆盖缺口、离线 DAG 不变量校验器与命令 |
| [virtual-mesh-ci-matrix.md](./virtual-mesh-ci-matrix.md) | 执行者/审核者 | #1063 Phase A：跨 GPU/浏览器/Windows 验证矩阵、e2e 视觉基线、CI 资产链路、本地/CI 验收步骤、Phase B 映射 |
| [virtual-mesh-benchmark-thresholds.md](./virtual-mesh-benchmark-thresholds.md) | 执行者/审核者 | #1063 Phase A：M2 轻量基准协议、参考读数、22 项环境相关阈值与硬门禁、比较脚本 |
| [virtual-mesh-benchmarks.md](./virtual-mesh-benchmarks.md) | 执行者/审核者 | #1056：`VirtualMeshMetricsDemo`、`bench-virtual-mesh.mjs` 口径、加载/帧时/显存/簇与 LOD 数据表、VM 口径对照 |
| [virtual-mesh-same-asset.md](./virtual-mesh-same-asset.md) | 执行者/审核者 | #1075：同资产同相机 1:1 对比（VM 资产↔feng3d `.vgm`、并排截图、指标、复现）；§6.3 同材质同颜色对比（VM Studio PBR 公平对比模式，before/after/target 与逐像素指标） |
| [virtual-mesh-sprint-report.md](./virtual-mesh-sprint-report.md) | 决策者/审核者/执行者 | #1058 M1 阶段报告：①–⑥ 整合、自评/AC 闭合、VM 总体对照、风险与遗留→M2 映射 |
| [virtual-mesh-compliance.md](./virtual-mesh-compliance.md) | 决策者/审核者 | #1057 许可与合规说明：Apache-2.0 义务、逐文件归属映射、商标/路径/资产检查、复检步骤 |
| [CI.md](./CI.md) | 执行者 | CI 门禁全景、覆盖率、发布流程（`release.yml`）、Pages 部署、PR 预览、已知缺口 |
| [packages/virtual-mesh/README.md](../packages/virtual-mesh/README.md) | 使用者 | npm 包说明、最小 API 片段、在线示例链接、约束与许可 |
| [packages/feng3d/examples/README.md](../packages/feng3d/examples/README.md) | 使用者 | 示例站启动/构建、虚拟几何示例页与资产（在线轻量/本地 10M+）、`?asset=` 与采集脚本 |

---

## 12. 门禁与验证命令（摘要）

```sh
# 虚拟几何单测（干净 clone 可跑；本批合并 #1090 后实测 30 passed / 215 passed + 3 skipped bench（共 33 文件））
npx vitest run packages/virtual-mesh

# #1059 Phase B 浏览器验收（headless Chrome；无 --large-asset 则跳过 10M+）与基准
node scripts/verify-virtual-mesh-streaming-phaseb.mjs --out tmp/vm-streaming-phaseb \
     --report-json docs/benchmarks/1059b-streaming-phaseb-browser.json --large-asset <citadel_1024.vgc>
node scripts/bench-virtual-mesh-streaming-phaseb.mjs \
     --out docs/benchmarks/1059b-streaming-phaseb.json --csv docs/benchmarks/1059b-streaming-phaseb.csv \
     --browser-report docs/benchmarks/1059b-streaming-phaseb-browser.json

# #1059 Phase C 浏览器验收（42 项；共享 GPU 页池/自适应 ring/32MB 准入/共享解码池/贴图并行）与基准
node scripts/verify-virtual-mesh-streaming-phasec.mjs --out tmp/vm-streaming-phasec \
     --report-json docs/benchmarks/1059c-streaming-phasec-browser.json --large-asset <citadel_1024.vgc>
node scripts/bench-virtual-mesh-streaming-phasec.mjs \
     --out docs/benchmarks/1059c-streaming-phasec.json --csv docs/benchmarks/1059c-streaming-phasec.csv \
     --browser-report docs/benchmarks/1059c-streaming-phasec-browser.json

# 全仓门禁（CI 质量门禁同口径）
npm run lint:ci
npm run lint:examples
npm run types:packages
npm run test:coverage
node scripts/check-docs-links.mjs
node scripts/check-doc-refs-in-code.mjs
node scripts/check-license-compliance.mjs
node scripts/check-package-counts.mjs
npm run release:dry-run -- --force --no-build   # 不发布；打包校验
```

> 门禁说明：`check-docs-links` 只查仓库内相对链接（外链由发布/PR 核对表人工实测）；`release:dry-run` 以 npm registry 的 `latest` 为锚点分配版本，默认不发布（详见 [CI.md](./CI.md) §3–§4 与 [release.md](./virtual-mesh-release.md) §4）。

---

## 13. Phase C 贴图 / GPU 直传 / mip / AVIF·WTX1 速查（#1060 Phase C）

### 13.1 1K/2K 程序化 PBR 贴图与 VTC1 打包

```bash
# 生成并校验 1K/2K 程序化 PBR 贴图（baseColor/normal/ORM/emissive；大文件只写 tmp/，不入库）
node tools/vgm-offline/pack-textures.mjs --size 1024 --out tmp/pbr-1k --verify --stats tmp/pbr-1k/stats.json
node tools/vgm-offline/pack-textures.mjs --size 2048 --out tmp/pbr-2k --verify --stats tmp/pbr-2k/stats.json
```
- `pbr-procedural.mjs` 的 `generatePbrSet(size)` 在 size ≤ 128 时与 Phase B 逐字节一致；>128 启用分辨率自适应细节倍频。
- VTC1 4 通道在 1K/2K 下均为 RGBA8 的 **21.88%（4.57×）**：baseColor/emissive BC1（12.5%）、normal BC5（25%）、ORM BC4x3（37.5%）。
- **VWP1 AVIF 直存（#1060 Phase F-B 实现，显式 opt-in；默认仍 VTC1+VTCM）**：spec 贴图 `format:'avif'`/`avif`/`file` 或 `pack-vwp1 --avif-direct` 时，VWP1 直接存 AVIF 原始字节（encoding=4、Header minor=1、manifest `textures[i].avif` 摘要必填且与二进制一致；AVIF 与 mipCache 互斥；纯 VTC1 世界 minor=0/字节不变）；运行时按 Range 取回 AVIF → `createImageBitmap` + Canvas2D → RGBA8 上传（Node 可注入 `decodeAvif`，失败回退 1×1 占位 + 统计），不伪装内嵌 VTCM（pregen 0 命中）；代价是 GPU 显存为 RGBA8（1K 4 贴图约 22.37 MB vs BC 4.89 MB ≈ 4.57×）；详见 [world.md](./virtual-mesh-world.md) §16.7。

### 13.2 GPU 上传与 mip（runtime API）

```ts
import { uploadVtc1ToGpuTexture, resolveVtc1GpuFormat, generateVtc1MipChain, computeVtc1GpuByteLength } from '@feng3d/virtual-mesh';

// 纯函数：根据 VTC1 头与设备 BC 能力解析 GPU 格式（不创建纹理）
const fmt = resolveVtc1GpuFormat(header, { hasBcFeature: device.features.has('texture-compression-bc') });
// 上传（默认生成完整 mip 链；无 BC feature 自动回退 RGBA8 + CPU mip）
const tex = uploadVtc1ToGpuTexture(device, vtc1Bytes, { label: 'pbr_baseColor' });
// tex.format: bc1-rgba-unorm(-srgb) | bc5-rg-unorm | bc4-r-unorm(×3) | rgba8unorm(-srgb)
// tex.textures: BC1/BC5/RGBA8 为 [texture]；BC4x3 为 [R,G,B]（每张 bc4-r-unorm）
// tex.requiresNormalReconstructZ: BC5 + normal 语义 → 采样 .rg 后 nz = sqrt(max(0,1-nx*nx-ny*ny))
// tex.mipLevelCount / tex.mipGenerated / tex.baseGpuBytes / tex.gpuByteLength / tex.uploadMs / tex.mipMs
tex.dispose(); // BC4x3 销毁全部 3 张纹理
```
- 直传 BC 的 level 0 复用原始 payload（逐字节不变），level ≥1 在 CPU 按同一 encoding 重编码；`generateMipmaps:false` 或 `mipLevels:N` 可关闭/限制 mip 层数。
- 1K 4 张显存：直传 BC 完整 mip 4,893,448 B vs RGBA8 回退 22,369,616 B（4.57× 节省）；`createVtc1TextureData`（引擎 PBR 路径）仍走 RGBA8 + `generateMipmap`，BC 直传目前通过 `uploadVtc1ToGpuTexture` 消费（引擎 Texture 对象切换留后续）。
- 真实渲染/mip 验收：`node scripts/verify-virtual-mesh-textures-phasec.mjs --out tmp/vm-texture-evidence`（Chrome 159.0.8154.60 headless、1440×840 DPR=1、adapter nvidia/ampere、27/27 checks、0 validation error；报告含 gitHead/dirty/命令/环境字段并脱敏本机路径；输出报告与 3 张截图，不入库）。

### 13.3 AVIF / WTX1 互转与评估（可选外部工具链，不是仓库依赖）

```bash
# 可选：把 @jsquash/avif（libavif 1.0.1 WASM，Apache-2.0）装到临时目录，仅用于离线评估
npm install --prefix tmp/avif-toolchain @jsquash/avif@2.1.1
node tools/vgm-offline/avif-interop.mjs --probe
node tools/vgm-offline/avif-interop.mjs --vtc1-to-png tmp/pbr-1k/pbr_baseColor.vtc1 --out tmp/interop/baseColor.png
node tools/vgm-offline/avif-interop.mjs --vtc1-to-avif tmp/pbr-1k/pbr_baseColor.vtc1 --out tmp/interop/baseColor.avif --jsquash tmp/avif-toolchain/node_modules/@jsquash/avif
node tools/vgm-offline/avif-interop.mjs --avif-to-vtc1 tmp/interop/baseColor.avif --out tmp/interop/baseColor.vtc1 --encoding 1 --semantic 0 --color-space 0 --jsquash tmp/avif-toolchain/node_modules/@jsquash/avif
node tools/vgm-offline/avif-interop.mjs --pack-wtx1 <spec.json> --out tmp/interop/bundle.wtx1
node tools/vgm-offline/avif-interop.mjs --verify-wtx1 tmp/interop/bundle.wtx1
```
- 也可用系统 `avifenc/avifdec`（PATH 自动探测）。无工具链时仍可做 VTC1↔PNG、WTX1 打包/解包/校验与工具链评估（`--probe` 如实报告）。
- AVIF 4:4:4（jsquash `subsample: 3`）对 1K 程序化内容 53,709 B（约 VTC1 的 1/68.34）、2K 95,334 B（1/153.99）、PSNR 42–45 dB；VTC1 的定位是同步零依赖解码 + GPU BC 直传；AVIF 定位是离线/CDN 高压缩源（解码为 RGBA8 上传）。口径与 VM 对照见 [virtual-mesh-world.md](./virtual-mesh-world.md) §13.3。

### 13.4 VWP1 贴图去重与 VMR3 优化

- `buildVwp1` 默认按 sha256 去重相同贴图 blob（`dedupeTextures:false` 关闭）；运行时 `loadVirtualWorldAsset` 按 blob 偏移只解码一次并共享解码对象：
  `stats.textureUniqueCount` / `textureUniqueStoredBytes` / `textureDedupeSavedBytes`。1K 世界 7 条目→4 唯一，文件 −36.3%。
- `pack-vgc1.mjs --vmr3-block-size auto` / `encodeVgc1({ vmr3BlockSize: 'auto' })` 可选启用 VMR3 blockSize 自适应（在 8192/16384/24576 中取最小；默认 16384 字节兼容）；运行时 VMR3 解码已展开 4 路（canonical：`citadel_1024` 解码中位 31.517→23.851 ms / 1.32×；`citadel_128` 0.691→1.545 ms / 0.45× 非加速，56 KB 元数据受 JIT/调度双峰影响；见 `docs/benchmarks/1060c-assets-bench.json`）。
- Phase C canonical 基准：`node scripts/bench-virtual-mesh-textures-phasec.mjs --out docs/benchmarks/1060c-assets-bench.json --sizes 1024,2048 --jsquash tmp/avif-toolchain/node_modules/@jsquash/avif --browser-report tmp/vm-texture-evidence/report.json`（JSON/CSV 唯一口径见 `docs/benchmarks/1060c-assets-bench.{json,csv}`；fuzz 报告 `docs/benchmarks/1060c-fuzz-report.json`，2000 次 6 目标 accepted 516/0 failure）。

---

## 14. GPU 虚拟地址 / 多级页表 Phase 2 速查（#1059 Phase F-B，opt-in）

> 默认关闭；不改变现有共享 GPU 4 KB 页池默认流式渲染路径。设计/量化/证据/限制/回滚完整口径见 [virtual-mesh-virtual-memory.md](./virtual-mesh-virtual-memory.md) 与 [virtual-mesh-streaming.md](./virtual-mesh-streaming.md) §9.8。

- **启用方式**：
  - 浏览器示例：`VirtualMeshWorldDemo.html?streaming=1&bc=1&vm=1`（对照 `?streaming=1&bc=1`；`?vm=1` 为 opt-in，`?vm=0`/缺省关闭）。
  - 运行时 API：`import { createVirtualMemoryPoolBridge } from '@feng3d/virtual-mesh';` 创建桥接后作为 `createVirtualMeshRuntime({ streaming: { sharedGpuPool, virtualMemory: bridge } })` 传入（必须与 `sharedGpuPool` 为同一实例）；不传即走原默认路径。`bridge` 由调用方持有/释放（WorldDemo 在共享资源 dispose 时释放）。
- **核心导出**：`createGpuPageTable` / `decodeGpuPageTableLookup`（GPU 页表 storage buffer：Phase 1 8 B PTE/4 KB 页表页布局映射为 `array<u32>`，2 词/PTE，`maxTables` 默认 64=256 KiB，增量 `sync()`/`lookup()`/`readGpuBytes()`）、`runGpuPageTableLookup` / `packGpuLookupRequests` / `decodeGpuLookupResultAt`（真实 GPU compute 查表/回读/计时）、`buildVmPageTableLookupShader`（TSL 查表着色器：3 storage+1 uniform、4 级展开、越界保护）、`createVirtualMemoryPoolBridge`（page pool 页槽/LRU/ghost/feedback/generation/reconcile/降级）。
- **验收/复现**：
  ```sh
  node scripts/verify-virtual-mesh-virtual-memory-phase2.mjs --out tmp/vm-phase2-browser --port 3057
  npx vitest run packages/virtual-mesh
  ```
  浏览器报告：`window.__vmWorld.getVirtualMemoryStats()`、`getVirtualMemoryMapping(ownerId, pageId)`、`listVirtualMemoryMappings()`、`reconcileVirtualMemory()`、`verifyVirtualMemoryCpu()`、`verifyVirtualMemoryLookup({ benchQueries: 16384, repeats: 4 })`（真实 GPU compute 查表并回读对比 CPU；要求干净树（`git status --porcelain --untracked-files=all` 为空）/0 console/page/validation/requestFailed error；报告记录 `gitHead/workingTreeDirty`、截图 SHA256/逐像素差、设备显存、页表元数据/映射页/查表耗时/帧时间/workerJobs/mainThreadBlockMs）。
- **实测摘要（本机多次采集范围，逐次精确值以 pinned `pr-screenshots@1af4543/1059h/report.json` 为准）**：43/43 checks PASS（含 `zeroRequestFailures` 独立失败请求检查）；截图 0 像素差异（sha256 `c357f8a9…`）；设备 bufferMemory 差值 262,144 B（页表容量），共享页池 gpuBufferBytes 不变（8,383,488 B）；4 页表页/16,384 B 实际使用、5 映射页=5 驻留页、同步 5 次/写 8 页表页/32,768 B；GPU 查表回读 0 mismatch、8 查询 0 mismatch、generation 0 mismatch、编译 0 error；16,384×4 查表 GPU 2.5–4.5 ms（≈35–75 ns/query）vs CPU 5.0–11.0 ms（≈90–170 ns/query，约 1.2–4.0×）；稳态帧 p50 16.4–17.0 ms / p95 16.5–20.0 ms（off/on 一致噪声范围）；workerJobs 世界 4/贴图 mip 4、mainThreadBlockMs 全 0。
- **何时用/不用**：需要稀疏 48-bit VA 逻辑页目录、页表驱动间接查表/可见性缓冲→页索引、或页表元数据同步/generation 校验时可用（opt-in 接入 `sharedGpuPool`）；现有默认共享页池直接块偏移寻址无查表成本，本 Phase 2 未替换默认路径（额外 256 KiB 元数据 + 页表写入未带来稳态帧时间收益；WebGPU 无硬件 VA）；如无收益/出问题，不传 `virtualMemory` 或去掉 `?vm=1` 即回滚，或移除本批新增文件与可选接线。
- **限制/剩余**：空页表 `compact()` 回收/显存回收查询未做；页表缓冲固定容量（`maxTables=64` 默认 256 KiB）与 `maxPhysicalPages=4096` 护栏；逻辑物理页槽→共享页池布局侧表需宿主/着色器二次解析；渲染顶点/索引 fetch 未改为页表间接寻址；淘汰/重装/remap generation/stale 与上限降级由单测覆盖（浏览器场景 5 驻留页/0 淘汰）；单机 Chrome headless / NVIDIA Ampere（`adapterInfo` 仅 `nvidia / ampere /  / `，具体型号未由 report 采集）采集，非跨 GPU/移动端矩阵；合并后 Pages 验收页 <https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshWorldDemo.html?streaming=1&bc=1&vm=1>（PR 阶段 Pages 仅构建不部署，以 headless pinned 证据为准）；未 npm publish/未推 tag/未改许可/未改 ORM·AVIF·VWP1·PR #1120 TSL 文件。
