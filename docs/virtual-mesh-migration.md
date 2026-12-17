# 虚拟几何迁移与回退说明（M2 Phase A + Phase B/C 同步）

> 状态：**现行**（2026-12-17；对应 M2 issue [#1064](https://github.com/feng3d-labs/feng3d/issues/1064) 的「迁移/回退说明」范围；已合并的 Phase B/C 能力同步见 §2/§3/§7，§5.1–§5.3 保留 Phase A 当时的历史复跑记录，当前测试计数以 [tests.md](./virtual-mesh-tests.md)/[用户指南](./virtual-mesh-user-guide.md) 为准）。本文回答三件事：**特性开关默认值与关闭方式**、**从传统网格/旧示例迁移到 `VirtualMesh`**、**设备不支持/资产缺失/流式不可用时的回退路径与验证证据**。使用入门见 [用户指南](./virtual-mesh-user-guide.md)，Phase C 剩余项见 [发布文档](./virtual-mesh-release.md) §6 与 [文档站说明](./virtual-mesh-docs-site.md)。

- 适用范围：`@feng3d/virtual-mesh`（M1 原型 + M2 Phase A：#1059/#1060/#1061/#1062/#1063/#1065），`packages/feng3d/examples` 示例页与 `packages/editor` 编辑器面板/组件。
- 结论口径：Phase A 的回退路径**已有单测 + 浏览器验收 + 本次复跑证据**（见 §5）；**无 WebGPU / 无 `bgra8unorm-storage` 时引擎本身无法渲染**（feng3d 为 WebGPU-only），只能"明确提示不崩溃"，不存在 WebGL/Canvas2D 渲染回退；「回退传统网格」指的是回退到 feng3d 现有 WebGPU 网格渲染链（`MeshRenderer`/ForwardRenderer + `CubeGeometry`/组件自带回退 `geometry`/`material`）。

---

## 1. 迁移总览

| 场景 | 迁移前 | 迁移后 / 做法 | 是否影响现有代码 |
|---|---|---|---|
| 大型静态模型（簇/页/多 LOD） | `MeshRenderer` + 大 `Geometry`（整包顶点/索引） | 离线生成 `.vgm`/`.vgc` → 挂 `VirtualMeshRenderer`（或运行时 `createVirtualMeshRuntime` + `VirtualMeshScene`） | 否；仅新增组件类型注册与资产数据 |
| 旧示例（`VirtualMeshDemo` / `MetricsDemo` / `StreamingDemo`） | 已直接使用 `createVirtualMeshScene`/`createVirtualMeshRuntime` | 保持现状即可；子路径部署用相对资产路径 + `manifest.json`；大资产不入库 | 否；M2 未改 M1 公开 API（新增可选字段/开关） |
| 编辑器项目 | 场景仅含 `MeshRenderer` 等 | 资源菜单创建 `VirtualMeshAsset`（`.virtualmesh.json`）或 CLI 导入 → 挂 `VirtualMeshRenderer` → 面板调参/预览 | 否；既有组件/场景序列化不变 |
| 回退到传统网格 | — | `VirtualMeshRenderer.enabled=false` 或设 `mode='static'`（示例页基线）；组件/示例页自带回退几何+材质与提示 | 否；回退几何/材质显式写入组件数据 |

---

## 2. 特性开关与默认值（怎么关、关了之后是什么）

### 2.1 `VirtualMeshScene`（运行时纯数据，`createVirtualMeshScene`）

| 字段 | 默认 | 作用 | 关闭 / 修改方式 | 关闭后的行为 |
|---|---|---|---|---|
| `mode` | `'virtual'` | `virtual` 虚拟几何 / `static` 静态网格基线 | `mode: 'static'` | 虚拟几何 pass 返回空 pass，切 ForwardRenderer 静态基线（示例页同时禁用基线 `MeshRenderer`） |
| `frustumCulling` | `true` | 视锥剔除 | `false` | 不做视锥剔除（仍选层/剔除父门/背面） |
| `backfaceCulling` | `true` | 法线锥背面剔除 | `false` | 不做背面剔除 |
| `occlusionCulling` | `true` | Hi-Z 两阶段遮挡剔除 + 二次补洞（#1061 Phase A） | `false` / 示例 `?occlusion=0` | 回 M1 基线 `reset/cull/finalize/updateState(+feedback)` 路径（不建 Hi-Z/depth prepass）；画质差异 0（见 [quality.md](./virtual-mesh-quality.md) §14） |
| `visibilityBuffer` | `false` | `r32uint` Visibility Buffer + 8×8 tile 分类 + 延迟材质解析（#1061 Phase A） | 默认即关；示例 `VirtualMeshDemo` 默认开启，`?vis=0` 关闭 | 不运行 vis/classify/resolve pass；`VirtualMeshScene` 默认不开以避免额外显存（全屏 12 float/像素缓冲约 58 MB@1440×840） |
| `materialCount` | `1` | 延迟材质解析材质槽数（Phase A 占位 `clusterId % materialCount`） | 改数值 | 仅影响 vis 解析属性输出，不影响基础着色 |
| `debugMode` | `'shaded'` | 10 种调试视图（见 [用户指南](./virtual-mesh-user-guide.md) §5.4） | 改模式名 | — |
| `errorThresholdPx` | `1.0` | 屏幕误差阈值 τ（像素） | 改数值 | 越大越早切粗 LOD |
| `modelScale` | `1` | 统一缩放（0.1×/1×/10× 已验证） | 改数值 | 选层/误差随缩放，尺度常量无 100 m 世界假设（Phase A 最小修复见 [quality.md](./virtual-mesh-quality.md) §7） |

### 2.2 `VirtualMeshRenderer`（场景组件，`createVirtualMeshRenderer`）

| 字段 | 默认 | 作用 | 关闭 / 回退 |
|---|---|---|---|
| `enabled` | `true` | 虚拟几何总开关 | `false` → `fallbackActive=true`，组件以回退 `geometry`/`material` 走现有 `RenderableLogic`/ForwardRenderer |
| `asset` | 空 `VirtualMeshAsset` | `.vgm`/`.vgc` 地址 + 可选元数据 | 空地址/缺失/损坏 → 预览/示例回退回退网格（见 §4） |
| `geometry` / `material` | `CubeGeometry` / `StandardMaterial`（蓝灰） | **回退网格**（显式写入组件数据；阴影收集读取 `renderable.material`，缺省会抛错） | 关闭虚拟几何时直接使用 |
| `errorThresholdPx` / `modelScale` / `debugMode` / `mode` | `1.0` / `1` / `'shaded'` / `'virtual'` | 同 `VirtualMeshScene` | 同表 §2.1 |
| `frustumCulling` / `backfaceCulling` / `occlusionCulling` | `true` / `true` / `true` | 同上 | `false` 关闭对应开关 |
| `visibilityBuffer` / `materialCount` | `false` / `1` | 同上 | `false` 关闭 vis buffer |
| `streaming` | `false` | 启用 VGC1 Range + Worker + 页池 | `false` 走整包静态加载 |
| `memoryBudgetMB` / `workerCount` / `feedbackMode` | `8` / 自动 / `'gpu'` | 流式参数（见 [用户指南](./virtual-mesh-user-guide.md) §7） | `memoryBudgetMB` 过小（<常驻根页）构造报错；Worker 不可用降级主线程；`feedbackMode:'cpu'` 走 CPU 参考需求 |

### 2.3 流式选项（`VirtualMeshStreamingOptions`，`createVirtualMeshRuntime({ streaming: { ... } })`）

| 选项 | 默认 | 关闭 / 回退语义 |
|---|---|---|
| `fallbackToStatic` | `true` | 流式不可用/失败时回退整包静态加载；设 `false` → 抛错（不允许静默回退） |
| `allowMainThreadDecodeFallback` | `true` | Worker 不可用/失败时降级主线程解码；设 `false` → 初始化失败直接抛错 |
| `workerCount` | 自动 `min(4, max(2, hc-1))` | `0` = 强制主线程解码（`workerMode='main'`） |
| `feedbackMode` | `'gpu'` | `'cpu'` = 仅 CPU 参考选层需求（关闭 feedback compute pass，便于验证/降级） |
| `rangeMode` | `'header'` | `'query'` = `?r=start-end`（服务端不支持 Range 头时可试） |
| `memoryBudgetMB` | `8` | 预算不足容纳常驻根页 → 构造抛明确错误；运行期预算不足 → `deferred`/`rejected`、`converged=false`（不虚报） |
| 其他（`maxRetries`/`retryDelayMs`/`timeoutMs`/`sliceCacheBytes`/`decodedCacheBytes`/`feedbackIntervalFrames`/`maxConcurrentSlices`/`feedbackRingSize`） | `2`/`100`/`0`/`4 MiB`/`8 MiB`/`1`/`2`/`min(2048, max(64, totalClusters))` | 见 [用户指南](./virtual-mesh-user-guide.md) §7 完整表 |

### 2.4 示例页 URL 开关

- 通配：`?no-webgpu=1`（模拟无 WebGPU 回退提示）、`?asset=<同源/相对路径>`。
- `VirtualMeshDemo`：`?occlusion=0`、`?vis=0`、`?materials=N`、`?threshold=<px>`。
- `VirtualMeshStreamingDemo`：`?streaming=0`（整包静态对照）、`?budget=<MB>`、`?workers=<N>`、`?range=query`、`?feedback=cpu`、`?feedbackInterval=<帧>`、`?view=default|near|mid|far`。
- `VirtualMeshMetricsDemo`：`?threshold=<px>`、`?fov=<度>`、`?hud=0`、`?assetCache=1`。
- 编辑器：`?vmAsset=<url>`、`?vm-nowebgpu=1`。

---

## 3. 从传统网格迁移到 VirtualMesh（步骤）

1. **准备资产**（Linux/WSL2，g++ C++20+OpenMP）：按 [用户指南](./virtual-mesh-user-guide.md) §4 用 `tools/vgm-offline/build-asset.sh --preset citadel --res <N> --out <asset.vgm>`（或 `--input model.obj`）生成 `.vgm` 并做结构校验；需要流式时再用 `tools/vgm-offline/pack-vgc1.mjs` 生成 `.vgc`（`--verify` 逐页回环）。
2. **放置与引用**：示例/站点把资产放到 `packages/feng3d/examples/resources/virtual-mesh/`（文件名约定与 manifest 见 [examples/README.md](../packages/feng3d/examples/README.md)）；编辑器项目用 CLI `tools/vgm-offline/virtual-mesh-import.mjs --src <a.vgm> --out-dir Assets/virtual-mesh --pack --json` 导入并生成 `<name>.virtualmesh.json`。
3. **挂组件（保留回退）**：在场景对象上挂 `VirtualMeshRenderer`，写出 `asset`，并保留/指定 `geometry`/`material` 回退网格（缺省由工厂补 `CubeGeometry`+`StandardMaterial`）；其余参数按需覆盖默认值（见 §2.2）。
4. **接入渲染**：编辑器主视口已接入 `VirtualMeshRenderer` 的虚拟几何 pass（#1062 Phase B/C：等价相机变换、多组件、拾取、共享场景深度/光照/阴影统一、共享资产缓存；失败/禁用/无 WebGPU 恢复回退网格，见 [editor.md](./virtual-mesh-editor.md) §4）；独立运行时用 `View.passes = ['VirtualMeshCull','main','VirtualMeshShade']` + `createVirtualMeshRuntime`，见 [用户指南](./virtual-mesh-user-guide.md) §3.2。
5. **验证回退**：至少验证 `enabled=false`、资产缺失/损坏、`?no-webgpu=1`/`?vm-nowebgpu=1`、流式 `streaming=0` 或非 VGC 资产回退（§4/§5 给出了命令与期望）。
6. **性能/体积检查**：10M+ 用流式页池（`memoryBudgetMB` 按设备 `maxStorageBufferBindingSize`/显存选择；移动端默认 128 MiB 绑定上限不能整包装 10M+）；基准/阈值按 [benchmark-thresholds.md](./virtual-mesh-benchmark-thresholds.md) 在真实 GPU 上跑，不要拿 SwiftShader 数字当性能依据。
7. **回归**：`npx vitest run packages/virtual-mesh`、`npm run types:packages`、`npm run lint:ci`、`node scripts/check-docs-links.mjs`；示例/e2e 按 [ci-matrix.md](./virtual-mesh-ci-matrix.md) §6。

> 兼容性：M2 Phase A 未修改 `VirtualMeshScene` 既有字段语义与 M1 公开 API；新增字段均可选并有默认值；`@feng3d/tsl` 统一块栈与 `@feng3d/webgpu` `readPixels` 多字节格式修复已在 M2 Phase A 合并（属于缺陷修复，见 [quality.md](./virtual-mesh-quality.md) §9）。

---

## 4. 回退路径矩阵（触发条件 → 行为 → 证据）

| 触发条件 | 实际行为 | 是否报错 / 提示 | 证据（文档/测试/验收） |
|---|---|---|---|
| 无 WebGPU（`navigator.gpu` 不存在）或 `requestAdapter()` 返回 null，或 `?no-webgpu=1` / `?vm-nowebgpu=1` | 示例页显示「回退：无可用 WebGPU」+ banner 说明，不创建设备、不渲染；编辑器面板显示 `NOWEBGPU` 提示；**不白屏崩溃** | 明确提示；0 pageerror / 0 validation error | 单测/验收：[editor.md](./virtual-mesh-editor.md) §5；浏览器实测（本次复跑见 §5.2，3 个示例页 `?no-webgpu=1`） |
| 适配器不支持 `bgra8unorm-storage`（当前 `@feng3d/webgpu` 画布 usage 固定含 `STORAGE_BINDING`） | 示例页明确提示并回退（不产生 WebGPU validation error） | 明确提示；0 validation error | [quality.md](./virtual-mesh-quality.md) §8.2；`VirtualMeshDemo.ts` / 示例回退逻辑；根治留 Phase B |
| 资产缺失 / 404 / 内容不是 VGM3（SPA 200 HTML）/ 解析或解码失败 / 运行时初始化失败 | `VirtualMeshDemo`/`MetricsDemo`/`StreamingDemo` 捕获错误 → 回退现有网格渲染路径（`CubeGeometry` + `ForwardRenderer`）+ banner；编辑器面板切回退网格视图并记录 `fallbackReason` | 明确提示；缺资产会产生一次预期的浏览器网络 404 控制台记录（页面无未捕获异常） | [runtime.md](./virtual-mesh-runtime.md) §5.2 AC-4；[streaming.md](./virtual-mesh-streaming.md) §6；[editor.md](./virtual-mesh-editor.md) §5；本次复跑 `?asset=/virtual-mesh/__missing__.vgm` 见 §5.2；单测 `runtimeLoad.spec.ts`（fetch/404）、`editorAsset.spec.ts` |
| 资产清单 `virtual-mesh/manifest.json` 不可用，或在线预览只有 `citadel_128.vgm` | 在线只含轻量资产时直接加载 `citadel_128`（零 404 探测）；清单缺失时走保守探测链：先试 `citadel_1024.vgm`，404/失败回退 `citadel_128.vgm`；**虚拟几何路径继续运行**（不回退 CubeGeometry） | 状态栏/HUD 提示「在线预览使用轻量资产」 | [benchmarks.md](./virtual-mesh-benchmarks.md) §3.1；[examples/README.md](../packages/feng3d/examples/README.md) |
| 仅当预览轻量资产也失败/初始化失败 | 才回退现有网格路径（CubeGeometry + ForwardRenderer） | 明确提示 | 同上；本次复跑缺失资产 |
| `streaming=1` 但资产是非 VGC1（如 `.vgm`） | 引导探测后回退**整包静态加载**：`fallback.reason` 含 `asset-not-vgc`、`active=false`、`assetKind='static-vgm'`，静态加载耗时记录 | 示例 HUD 显示「回退原因：asset-not-vgc」 | [streaming.md](./virtual-mesh-streaming.md) §6；本次复跑见 §5.2；单测 `streamingRange.spec.ts`、`streamingController.spec.ts` |
| 服务端忽略 Range 返回 200 整包 | 引导探测保留整包字节 → 回退整包静态加载（不二次请求，`range-unsupported`） | `fallback.reason` 含 `range-unsupported` | 单测 `streamingRange.spec.ts`（真实 range-server `--range=off` + 集成）、`streamingSliceSource.spec.ts`（200 整包切 slice `fullFallbacks`） |
| 流式 Range/解码错误（404/416/截断/CRC/超时） | 408/429/5xx/网络错误/超时指数退避重试（默认 2 次）；404/416/Content-Range 不一致不重试；`fallbackToStatic` 默认 true 时捕获错误 → 丢弃流式上下文 → 整包静态加载；`false` 时抛错；运行期循环内失败记 `slicesFailed/lastError` 不崩溃 | 明确记录原因 | [streaming.md](./virtual-mesh-streaming.md) §6；单测 `streamingRange.spec.ts`（206 校验/重试/超时/取消/200 回退/416/404）、`streamingController.spec.ts`（503 重试/永久失败/取消/fallback） |
| Worker 不可用 / 初始化失败 / 崩溃 | `workerCount=0` 或 `Worker` 不存在 → 主线程解码（`workerMode='main'`，记录 `fallbackReason`）；初始化/重建失败且允许降级（默认）→ 全池降级主线程；`allowMainThreadDecodeFallback:false` → 抛错 | 统计/HUD 显示 `workerMode` 与 `fallbackReason` | [streaming.md](./virtual-mesh-streaming.md) §4；单测 `streamingWorkerPool.spec.ts`（6 条：主线程降级/禁止降级/崩溃恢复） |
| 页池预算小于常驻根页 | 构造即抛明确错误（不静默降级） | 抛出错误 | 单测 `streamingPagePool.spec.ts`（预算/槽位/参数校验与根页预算不足错误） |
| 页池预算不足（运行时） | 只发起可容纳页请求并计 `deferred`，安装失败计 `rejected`，`converged` 保持 `false`（不虚报收敛、不崩溃）；淘汰后同一页可重新请求 | HUD/统计如实显示 | [streaming.md](./virtual-mesh-streaming.md) §5.2、§8；单测 `streamingPagePool.spec.ts`、`streamingController.spec.ts`；2 MB 实测（2.36 MiB 资产） |
| `VirtualMeshRenderer.enabled=false`（或面板关闭虚拟几何） | 组件以回退 `geometry`/`material` 走现有网格渲染（`fallbackActive=true`；Phase B 修正：主视口释放虚拟几何运行时并恢复回退网格可见）；编辑器面板预览切回退网格视图 + 状态 `FALLBACK` + 原因；`enabled` 改回 `true` 恢复 | 明确提示 | [editor.md](./virtual-mesh-editor.md) §5；单测 `editorAsset.spec.ts` / `phaseBComponent.spec.ts`（回退几何/材质、`fallbackActive`、回退抑制、序列化往返）；headless 验收 #1062 Phase A（51/51）/ Phase B（57/57，含 `phaseb-editor-removed.png`） |
| `mode='static'` | 同模型静态网格基线（`ForwardRenderer`）；虚拟几何 pass 返回空 pass；示例页通过 `Enabled=false/true` 切换基线 `MeshRenderer` | 无错误；HUD 显示模式 | [runtime.md](./virtual-mesh-runtime.md) §4；本次复跑 `StreamingDemo?streaming=0` 为静态整包（§5.2）；单测/示例 `virtualMeshVerify.mjs` |
| `occlusionCulling=false` | 回 M1 基线 cull/finalize/shade 路径（不建 Hi-Z/深度预通道）；CPU 参考/画质 diff=0 | 无错误 | [quality.md](./virtual-mesh-quality.md) §14；单测 `quality.spec.ts`（阶段一无效退化为基线、两阶段/回退分支）；50/50 headless 验收覆盖默认/关闭 |
| `visibilityBuffer=false` | 不运行 vis/classify/resolve pass（`VirtualMeshScene` 默认） | 无错误 | [quality.md](./virtual-mesh-quality.md) §14；单测 `quality.spec.ts` |
| 编辑器只读预览（`/preview/editor/`） | 无 Node 宿主：可浏览默认场景/面板与内存挂载预览；不可项目保存/加载、导入导出、宿主构建、AI 桥接；刷新恢复内置场景 | 页面跳过宿主探测/桥接请求，不把正常降级显示成 4xx | [editor.md](./virtual-mesh-editor.md) §4.1、§5；[feng3d.com/README.md](../packages/feng3d.com/README.md) §编辑器只读预览 |
| 编辑器 Node 宿主静态服务（非 dev/preview） | **Phase B 已支持 HTTP Range 206**（`/virtual-mesh/*` 优先项目 `Assets/virtual-mesh` 或构建产物，`Range`/`?r=`/HEAD/416、manifest 合并）；仍保留不支持 Range 的静态托管整包回退（`fallback.reason`） | 统计显示 `fallback.reason`（如遇 200 整包） | [editor.md](./virtual-mesh-editor.md) §2.4/§6.3；`scripts/test/editorHostRange.spec.ts`；GitHub Pages 实测 206 见 §6.4 |
| `timestamp-query` 不可用 / 未启用 `enableTimestamp` | 不量 GPU timestamp（HUD N/A），不影响渲染 | — | [quality.md](./virtual-mesh-quality.md) §8.2；[runtime.md](./virtual-mesh-runtime.md) §3 |

---

## 5. 回退路径验证记录（2026-12-17，本次复跑）

### 5.1 单元/集成测试（Phase A 历史复跑：本机 Node v22.24.0；当前计数见 tests.md/用户指南）

```sh
npx vitest run packages/virtual-mesh
# Phase A 时（2026-12-17 早期）实测：Test Files 19 passed | 1 skipped (20)
#                 Tests 134 passed | 1 skipped (135)   Duration 11.08s
# 当前（合并 #1059B/#1060C/#1061B/#1062B/C 等后，2026-12-17 实测）：
#   Test Files 33 passed | 3 skipped (36)
#   Tests 251 passed | 3 skipped (254)
# （3 个默认 skip 为基准 spec，需设置对应环境变量才运行；以 CI 为准）
```

与回退/兼容直接相关的用例（均在本次通过）：

| 测试文件 | 条数 | 覆盖的回退/兼容行为 |
|---|---:|---|
| `test/streamingRange.spec.ts` | 7 | 206 校验、200 整包回退、`range-unsupported`、非 VGC 资产 `asset-not-vgc` 回退、416/404、5xx 重试、取消/超时、query 模式、真实 Range server `--range=off` |
| `test/streamingSliceSource.spec.ts` | 2 | 服务端 200 整包时从整包切 slice（`fullFallbacks`）、404 失败计数不写缓存 |
| `test/streamingWorkerPool.spec.ts` | 6 | `workerCount=0` 主线程降级、`createWorker` 抛错降级、`allowMainThreadDecodeFallback:false` 报错、Worker 崩溃恢复、取消重建 |
| `test/streamingController.spec.ts` | 5 | 503 重试后成功、Range 不可用/非 VGC/404 回退结果、永久失败记录不抛、取消、CPU feedback 降级、主线程降级 |
| `test/streamingPagePool.spec.ts` | 6 | 预算不足/根页预算不足报错、`deferred`/`rejected`、LRU 淘汰、`pinned` 保护、feedback 闭环 |
| `test/editorAsset.spec.ts` | 9 | 回退网格几何/材质显式补齐、`enabled=false` → `fallbackActive`、响应式写入恢复、缺字段旧数据补默认、场景保存/加载往返 |
| `test/runtimeLoad.spec.ts` | 3 | `loadVirtualMeshAsset` 默认 fetch / 注入 / 404 错误传播 |
| `test/quality.spec.ts` | 19 | 两阶段遮挡阶段一无效退化基线、Hi-Z 无效全补洞（不漏画）、关闭开关/边界、移动端降级评估 |
| `test/builderFixtures.spec.ts` / `test/decodeRobustness.spec.ts` / `test/vgmFormat.spec.ts` / `test/vgc-codec.spec.ts` 等 | — | 空/截断/损坏/非法输入返回可预期错误；`loadVirtualMeshAsset` 自动嗅探 `.vgm`/`.vgc` 并保留 `.vgm` 路径 |

### 5.2 浏览器回退实测（headless Chrome 159 / 本机 Windows，目标为 master `79c7c422f` 已部署的 GitHub Pages 站点）

> 说明：本 PR 不改运行时逻辑；以下对已部署主站页面（`https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/...`）用 Playwright headless（`channel: chrome`、`--enable-unsafe-webgpu --enable-features=Vulkan,WebGPU --ignore-gpu-blocklist`、视口 1280×720）复跑，采集页面状态/HUD/banner/console 与 pageerror。执行日期 2026-12-17（CST）。

| 场景（URL 参数） | 结果（实测） | 页面状态 | 错误计数 |
|---|---|---|---|
| `VirtualMeshDemo.html?no-webgpu=1` | 回退提示生效（`__vm.isFallback()=true`、`isReady()=false`） | `状态：回退：无可用 WebGPU`；banner 说明原因与浏览器要求 | console error 0 / pageerror 0 / warning 0 |
| `VirtualMeshMetricsDemo.html?no-webgpu=1` | 回退提示生效（`__vmMetrics.isFallback()=true`） | `状态：回退：无可用 WebGPU`；banner 明确提示未白屏崩溃 | console error 0 / pageerror 0 |
| `VirtualMeshStreamingDemo.html?no-webgpu=1` | 回退提示生效 | `状态：回退：无可用 WebGPU`；HUD「回退模式：WebGPU 不可用（无渲染输出，仅提示）」 | console error 0 / pageerror 0 |
| `VirtualMeshDemo.html?asset=/virtual-mesh/__missing__.vgm` | 回退现有网格渲染路径（`__vm.isFallback()=true`） | `状态：回退：现有网格渲染路径（CubeGeometry）`；banner 说明 `资产加载失败（候选均不可用：...（HTTP 404））`，回退 `MeshRenderer + CubeGeometry + ForwardRenderer` | pageerror 0 / validation error 0；console 仅 **1 条预期的资源 404 记录**（`Failed to load resource: 404`，来自故意探测的缺失资产） |
| `VirtualMeshStreamingDemo.html?streaming=0` | 静态整包模式（非流式） | `状态：就绪（静态整包）`；HUD `模式：静态整包（?streaming=0）`、资产 `citadel_128.vgc`（1.21 MB，200 页）、`流式成功：否`、`workerMode=none` | console error 0 / pageerror 0 |
| `VirtualMeshStreamingDemo.html?streaming=1&asset=../../virtual-mesh/citadel_128.vgm` | 非 VGC1 资产回退整包静态加载 | `状态：就绪（已回退整包静态加载）`；HUD `模式：回退静态整包`、`回退原因：asset-not-vgc（非 VGC1 资产，回退整包静态加载）`、GPU 选中簇 1153 / 可见三角形 134,501，诊断 `console error=0，page error=0，validation error=0` | console error 0 / pageerror 0 / validation error 0（Range 探测请求 1 条） |

> 环境噪声说明：上述带 WebGPU 实跑的场景里，Chromium Windows 会打印 `The powerPreference option is currently ignored when calling requestAdapter() on Windows`（平台 warning，不是错误，0 error；见 [quality.md](./virtual-mesh-quality.md) §8.3）。`?asset=` 缺资产场景的 1 条 404 控制台记录是浏览器对缺失资源的固有记录，页面已按预期捕获并回退；不把它说成「0 console error」，如实记录。

### 5.3 历史浏览器验收（各 Phase A 已合并 PR 的既有证据，本轮未重跑）

| 验收 | 结果 | 覆盖的回退项 | 文档/证据 |
|---|---|---|---|
| M1 `virtualMeshVerify.mjs`（#1055） | 21/21 PASS（RTX 3070 / Chrome 159 headless） | `?no-webgpu=1` 明确提示、`?asset=/virtual-mesh/__missing__.vgm` 回退现有网格（截图 `1055-08-fallback-nowebgpu.png` / `1055-08b-fallback-mesh.png`，0 pageerror/0 console error） | [runtime.md](./virtual-mesh-runtime.md) §5.2、§5.4 |
| #1059 `virtual-mesh-streaming-demo.mjs` | 28/28 PASS | Range 206/query、200 整包回退、非 VGC 回退、`missing-asset`、`no-webgpu=1`、2 MB 低预算 `converged=false` 不崩溃、`?streaming=0` 静态对照 | [streaming.md](./virtual-mesh-streaming.md) §8 |
| #1061 `virtualMeshQualityVerify.mjs` | 50/50 PASS | Hi-Z 开启/关闭、VisBuffer 开/关、无 WebGPU/缺资产回退、静止 60 rAF 提交、静态基线 | [quality.md](./virtual-mesh-quality.md) §10–§11 |
| #1062 编辑器 headless 验收 | Phase A 51/51 + Phase B 57/57 PASS | Phase A：`enabled=false` → 回退网格（`FALLBACK`）、`?vm-nowebgpu=1` → `NOWEBGPU`、流式 VGC1 收敛、场景保存/加载往返；Phase B：宿主 Range 206、主视口虚拟几何 pass/变换/多组件/拾取、检查器专属控件、项目导入/引用解析/缩略图、保存/重载/删除生命周期与 0 error | [editor.md](./virtual-mesh-editor.md) §6.2/§6.3 |

---

## 6. 兼容矩阵与降级行为（摘要）

完整矩阵与环境证据见 [virtual-mesh-ci-matrix.md](./virtual-mesh-ci-matrix.md) §1；浏览器要求见 [用户指南](./virtual-mesh-user-guide.md) §2。要点：

- **已验证（Phase A）**：Windows 10 + NVIDIA RTX 3070 + Chrome 159 / Edge 159 headless（含强制 D3D12 flag 路径）、SwiftShader 仅行为层（无 GPU CI 托管 runner）、WSL2 Ubuntu 24.04 g++ 13.3 离线管线、GitHub Pages Range 206（本次实测）。
- **未验证（Phase B）**：AMD/Intel/集成 GPU 与其他驱动、Linux 硬件 GPU、macOS/Safari、Firefox、Android/iOS 真机、Vulkan 后端；不把未验证项写成支持。
- **降级层次**：① 正常虚拟几何（`.vgm` 静态 / `.vgc` 静态 / `.vgc` 流式）→ ② 流式回退整包静态（`fallbackToStatic`）→ ③ 回退现有网格路径（CubeGeometry + ForwardRenderer，示例/编辑器预览）→ ④ 无 WebGPU：明确提示（无渲染，不崩溃）。`mode='static'` 是**显式基线切换**而非故障降级；`occlusionCulling=false` / `visibilityBuffer=false` 可完全旁路 #1061 新通路回 M1 基线。

---

## 7. 编辑器只读预览与宿主限制（迁移注意）

- **只读预览 `/preview/editor/`**（<https://feng3d-labs.github.io/feng3d/preview/editor/>）：仅内置默认场景；不能保存/加载项目、导入导出、宿主构建、本地 patch、AI 桥接；按钮开关只在当前会话生效，刷新回到内置场景。虚拟几何面板的资产加载/内存挂载/预览可用（只读预览无宿主，场景磁盘保存/加载需本地宿主）。
- **本地宿主**：`node packages/editor/bin/serve.mjs --port 3000 --new tmp/vm-editor-project` 可保存/加载场景；**Phase B 起宿主 `/virtual-mesh/*` 支持 HTTP Range 206**（优先项目 `Assets/virtual-mesh` 或构建产物，支持 `Range`/`?r=`/HEAD/416/manifest 合并，见 [editor.md](./virtual-mesh-editor.md) §2.4/§6.3）；非 dev/非预览的静态托管不支持 Range 时按 `fallbackToStatic` 回退整包静态加载并显示原因；需要流式 206 时也可用 `npm run dev --workspace feng3d-editor -- --port 3130`（dev 中间件支持 Range）。
- **主视口**：Phase B 起编辑器主视口直接以虚拟几何 pass 渲染 `VirtualMeshRenderer`（等价相机变换/多组件/增删启禁/拾取与真实包围盒；Phase C 统一共享场景深度/光照/阴影并引入多组件共享资产缓存），运行时成功接管时隐藏回退网格；禁用/失败/无 WebGPU 时恢复回退网格（`CubeGeometry`+`StandardMaterial`）。仍留 Phase C：流式 VGC1 路径每运行时独立 GPU 页池/arena（跨运行时共享 → #1059 Phase C）、大资产编辑器基准/Android、几何缩略图离屏缓存。
- **导入写入项目**：Phase B 起面板「导入到项目」+ 资源浏览器右键导入可用（宿主打开项目时写资产 + 描述 + 缩略图 + `.meta` 登记 assetId，支持 assetId 间接引用）；只读预览无宿主时不可写盘，仍可用 CLI `virtual-mesh-import.mjs`（生成 `.virtualmesh.json` + `Assets/virtual-mesh/<name>.vgm|vgc`）。
- **默认布局**：面板位于右侧窄栏（约 270 px），统计区需滚动或拖拽 Splitter 加宽；资源浏览器支持网格/列表切换与缩略图网格（Phase C）。

---

## 8. 风险与已知限制（回退/迁移相关）

| 限制 | 影响 | 缓解 / 后续 |
|---|---|---|
| 无 WebGPU 时引擎无法渲染（无 WebGL 回退） | 老浏览器/关闭 WebGPU 的用户只能看到明确提示 | 这是 feng3d WebGPU-only 的既有边界；文档与示例 banner 明确说明；不宣称兼容所有浏览器 |
| `bgra8unorm-storage` 依赖（画布 usage 硬编码） | Android/Dawn 等不支持该可选特性的设备无法进入虚拟几何/示例渲染 | 示例明确提示回退、0 validation error；根治（按 format/feature 条件生成画布 usage）→ #1063/#1065 Phase B |
| 移动端默认 `maxStorageBufferBindingSize=128 MiB` | 10M+ 整包资产上传会被拒；需流式页池或提高 limit | 文档要求移动端用流式 + 降低页池预算；真机验证 → #1063 Phase B |
| 流式依赖 Range 206 | 静态托管不支持 Range 时退化为整包加载（失去按需带宽优势，功能仍可用） | `fallbackToStatic` 默认回退并显示原因；`?r=` 查询模式可用；见 [streaming.md](./virtual-mesh-streaming.md) §3 |
| 低预算页池可能不收敛（`deferred`/`rejected`） | 画面仅加载部分页，HUD 明确 `converged=false` | 不虚报收敛；调整 `?budget=`；准入/降频优化 → #1059 Phase B |
| 编辑器流式 VGC1 路径 GPU 页池共享 | 多组件流式仍每运行时独立 GPU 页池/arena（静态资产已共享实例缓存） | 跨运行时共享 GPU 4 KB 缓冲区/页池 → #1059 Phase C；大资产编辑器基准/Android/几何缩略图离屏缓存 → #1063/#1062 Phase C |
| 发布包未包含根级许可/声明文件（按当前 files 与负责人非商用口径未新增） | npm 消费者在 tarball 内看不到 LICENSE/THIRD_PARTY_NOTICES | 如实记录于 [release.md](./virtual-mesh-release.md) §2.4/§6；发布前是否纳入由维护者决定 |

---

## 9. 相关文档

- 使用入门与文档索引：[virtual-mesh-user-guide.md](./virtual-mesh-user-guide.md)
- 专题细节：[runtime.md](./virtual-mesh-runtime.md)（运行时不变量/示例）、[streaming.md](./virtual-mesh-streaming.md) §6（流式回退）、[quality.md](./virtual-mesh-quality.md) §14（开关影响）、[editor.md](./virtual-mesh-editor.md) §5/§7（编辑器回退与限制）、[ci-matrix.md](./virtual-mesh-ci-matrix.md) §1（兼容矩阵）
- 发布与 Phase B/C 路线：[virtual-mesh-release.md](./virtual-mesh-release.md) §6；文档站（docsify 源，本地预览/校验、未对外部署）：[virtual-mesh-docs-site.md](./virtual-mesh-docs-site.md)；变更记录：[releases/virtual-mesh-changelog.md](./releases/virtual-mesh-changelog.md)
