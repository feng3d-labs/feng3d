# 虚拟几何示例页与量化指标（M1 #1056）：`VirtualMeshMetricsDemo` + 基准记录 + VM 口径对照

> 状态：**现行**。本文档记录虚拟几何示例页 `VirtualMeshMetricsDemo` 的能力与调试开关、在线预览轻量资产与 `?asset=` 加载规则（#1076）、`scripts/bench-virtual-mesh.mjs` 的量化采集口径、2026-12-16 实测数据表（加载/帧时/显存/簇与 LOD/静态网格基线）、与 webgpu-virtual-mesh（VM）公开数字的口径对照、截图与数据文件清单、干净 clone 复现步骤、已知波动与限制、门禁结果、许可合规与 M2 映射。

- 关联 issue：[feng3d-labs/feng3d#1056](https://github.com/feng3d-labs/feng3d/issues/1056)（M1 milestone #10；指标口径与实测数据）、[feng3d-labs/feng3d#1076](https://github.com/feng3d-labs/feng3d/issues/1076)（PR 预览示例页资产 404 修复：轻量预览资产 + `?asset=` + 回退规则）；验收规范见工作区 `feng3d-vm-acceptance-standard.md`
- 前置：#1053 离线资产管线（[virtual-mesh-offline-pipeline.md](./virtual-mesh-offline-pipeline.md)）、#1054 `@feng3d/webgpu` spike（[virtual-mesh-webgpu-spike.md](./virtual-mesh-webgpu-spike.md)）、#1055 运行时最小闭环（[virtual-mesh-runtime.md](./virtual-mesh-runtime.md)，已合入 master：PR #1073 / mergeCommit `74bb1efa`）
- 示例页：`packages/feng3d/examples/src/renderer/VirtualMeshMetricsDemo.html` + `VirtualMeshMetricsDemo.ts`
- 采集脚本：`scripts/bench-virtual-mesh.mjs`
- 在线预览轻量资产（#1076）：`packages/feng3d/examples/resources/virtual-mesh/citadel_128.vgm`（2,470,327 B / 2.36 MiB，sha256 `7c937be174eb659449032be0dd930bdb63c210148eaf7f83332fc12395e12646`，`--preset citadel --res 128`；随示例静态构建发布，详见 §3.1）
- 落盘数据：`docs/benchmarks/1056-virtual-mesh-metrics.json`（摘要与口径）、`1056-virtual-mesh-metrics.csv`（每视角/模式/每次运行 + 3 次中位数）、`1056-virtual-mesh-metrics-samples.csv`（5400 行逐帧原始采样）；脚本同时生成的 `*-console.log` / `*-run.log` 因 `.gitignore` 忽略 `*.log` 不入源码分支，证据副本随 `pr-screenshots` 分支 `1056/` 提交
- 截图：`pr-screenshots` 分支 `1056/` 目录（初始证据 commit `eb6a1a53b357f19d954ec5910f66b39ff47165c1`；2026-12-16 审核修复新增并排图 v2 与修正 JSON 元数据副本 commit `a11ab7fa8e2a553cadb5de9f74a0e2aae650ccd4`；commit-pinned raw 链接见 PR 正文；大截图不入库）

## 1. 目标、范围与非目标

**目标**：提供可复现的 feng3d 示例页展示 10M+ 源三角形模型的虚拟几何渲染，并产出可复现的量化指标（加载分项/帧时/显存/簇与 LOD/静态网格基线），与 VM 公开口径分列对照，支撑 M1 冲刺验收。

**范围**：
- 示例页 `VirtualMeshMetricsDemo`：复用 #1055 已合并的 `@feng3d/virtual-mesh` 运行时（不重做渲染器）；Orbit 相机 + 3 个固定视角书签（A/B/C，参数可记录）；调试开关（簇/LOD 统计显示、调试视图 着色/簇色/LOD 色/线框/法线/腔体、视锥/背面剔除、误差阈值 τ、虚拟几何 ↔ 静态网格基线 ForwardRenderer、连续渲染）；HUD 显示帧时、显存、加载时间、簇/LOD 统计与调试开关状态；诊断面板显示 adapter/limits/0 error。
- 指标采集：`scripts/bench-virtual-mesh.mjs`（Node 22 + Playwright + 本机 Chrome headless）驱动 `window.__vmMetrics` 采样并落盘 JSON/CSV；冷/热缓存加载分项；3 视角 × 预热 ≥60 帧 × 采样 ≥300 帧 × 3 次 rAF p50/p95 与 FPS；GPU timestamp p50/p95（仅 `timestamp-query` 可用时；否则 N/A 并说明）；主线程 CPU 帧时；显存分项；簇/LOD 统计；资产大小/sha256；同模型静态网格基线。
- 运行时小改动（为指标服务，不重做渲染器）：`VirtualMeshLoadStats` 增加 `hashMs/sourceVertices/dagTriangles/pageSizeBytes`；`VirtualMeshMemoryStats` 增加页池容量/解码载荷/纹理/资产与 B/源三角形；`VirtualMeshScene.revision` 被 uniform computed 读取以支持「不改变相机/阈值」的基准连续渲染；`createVirtualMeshRuntime`/`loadVirtualMeshAsset` 增加可选 `fetchAsset` 注入以做 Cache Storage 冷/热缓存对照。
- 文档/数据/PR：本基准记录、`THIRD_PARTY_NOTICES.md` 的 #1056「仅借鉴口径/未复制代码」说明、PR 正文按验收规范七要素与 AC 闭合表。
- **在线预览资产修复（#1076）**：仓库内新增随示例构建发布的轻量预览资产 `citadel_128.vgm`（2.36 MiB / 196,608 源三角形，`.gitignore` 单文件例外）；Vite 插件生成资产清单 `virtual-mesh/manifest.json`（扫描 `resources/virtual-mesh/*.vgm`）；`VirtualMeshMetricsDemo` 支持同源校验的 `?asset=`，加载顺序 `?asset=` → 资产清单（在线预览只含 `citadel_128.vgm` 时直接加载、零 404；本地有 `citadel_1024.vgm` 时先用完整资产）→ 清单不可用/完整资产 404/失败自动回退 `citadel_128.vgm`（状态/HUD 提示「在线预览使用轻量资产；完整 10M+ 请放置 citadel_1024.vgm 或用 ?asset=」），**不再直接回退 CubeGeometry/现有网格**（仅当预览轻量资产也失败/WebGPU 不可用时才回退）；不改运行时/渲染器核心逻辑、不含完整 10M+ 资产入库、不重跑 #1056 指标数据（详见 §3.1）。
- **采样提交溯源（单一口径）**：采样时仓库 `HEAD` = `gitHeadAtRun` `74bb1efa8f71b1b55e6f8f701a3729d9dfa131ed`（工作树含本 PR 未提交改动，`workingTreeDirtyAtRun=true`）；**被测量代码等价提交** = `measuredCodeCommit` `ec2d00fe9f64033c9f03e5433f04e8d5ff6a9083`（采样工作树内容与该提交一致）；`ec2d00fe9..1b58b37b0` 共 **6 个文件**：4 个文档/测试文件（`packages/virtual-mesh/test/runtimeLoad.spec.ts`、`packages/virtual-mesh/README.md`、`docs/virtual-mesh-benchmarks.md`、`docs/CI.md`）+ `docs/benchmarks/1056-virtual-mesh-metrics.json`（元数据）+ `scripts/bench-virtual-mesh.mjs`（仅新增元数据记录字段/CLI 参数/protocol 文案，**采样与测量逻辑未变**）；运行时/示例/采集测量逻辑未变；2026-12-16 审核修复（B-1/B-2/B-3 及本轮措辞/元数据修正）仅更新文档/JSON 元数据/并排图标签/脚本元数据字段，**采样数据未重跑**（`docs/benchmarks/1056-virtual-mesh-metrics.json` 的 `meta`/`environment`/`protocol` 同口径，原始采样 CSV 未变）。

**非目标（留到 M2）**：跨 GPU/浏览器/平台性能矩阵与 CI 性能门禁（**#1063**）；Hi-Z 两阶段遮挡剔除、逐三角形剔除、Visibility Buffer/延迟材质、阴影/后处理统一（**#1061**）；流式 HTTP Range/Worker 解码池/GPU 页池淘汰与 feedback（**#1059**）；压缩编码/带宽优化（**#1060**）；编辑器集成（**#1062**）；示例站点/文档站发布（**#1064**）；完整单元测试与边缘情况覆盖（**#1065**，M1 不阻塞）。M1 只做整包 fetch 加载 + 单资产原型。

## 2. 环境（本次实测，2026-12-16）

| 项 | 值 |
|---|---|
| OS / CPU / 内存 | Windows 10 专业版 10.0.19045（Windows 10 Pro，build 19045）· Intel Core i7-10700F · 系统物理内存 48 GB（JSON `environment.deviceMemoryGb=32` 为 `navigator.deviceMemory` 浏览器上报上限口径，非系统物理内存） |
| GPU / 驱动 / 后端 | NVIDIA GeForce RTX 3070（Ampere）· 驱动 560.94（系统 `nvidia-smi` 记录）· adapter.info = `nvidia / ampere /  / `（adapter.info 仅返回 vendor/architecture，GPU 型号/驱动由系统工具补充记录）· 22 个 adapter features（含 `timestamp-query`、`bgra8unorm-storage`、`indirect-first-instance`） |
| device limits | `maxStorageBuffersPerShaderStage=16 · maxStorageBufferBindingSize=536870912（512 MiB）· maxBufferSize=536870912（512 MiB）`（adapter 上限为 2 GiB 档，示例按 512 MiB 请求） |
| 浏览器 / 运行方式 | Chrome **159.0.8154.60** headless（Playwright 1.62.0 启动本机 Chrome，`--enable-unsafe-webgpu --enable-features=Vulkan,WebGPU --ignore-gpu-blocklist --no-sandbox --disable-dev-shm-usage`） |
| 视口 / DPR | **1440×840** · DPR=1（全页截图 1440×840；并排对比图 2884×840 / 2884×918） |
| 软件渲染 | **否**（`adapter.info` 为 `nvidia / ampere`，无 swiftshader/llvmpipe；脚本检测到软件渲染默认失败退出，SwiftShader 仅冒烟不用于性能数据） |
| Node / 工具 | Node 22.24.0 · npm 10.9.9 · Playwright 1.62.0 · Vite 6.4.5 |
| 分支 / 采样提交溯源 | 分支 `feat/virtual-mesh-demo-acceptance`；采样时 `gitHeadAtRun=74bb1efa8f71b1b55e6f8f701a3729d9dfa131ed`（工作树含未提交改动 `workingTreeDirtyAtRun=true`）· 被测量代码等价提交 `measuredCodeCommit=ec2d00fe9f64033c9f03e5433f04e8d5ff6a9083`（`ec2d00fe9..1b58b37b0` 共 6 个文件：4 个文档/测试文件 + `docs/benchmarks/1056-virtual-mesh-metrics.json`（元数据）+ `scripts/bench-virtual-mesh.mjs`（仅新增元数据记录字段/CLI 参数/protocol 文案，采样与测量逻辑未变）；运行时/示例/采集测量逻辑未变；PR head 见 PR 正文） |
| 资产（指标采集用完整 10M+） | `citadel_1024.vgm`（`--preset citadel --res 1024` 程序化预设，无第三方素材）· 154,191,370 B（147.05 MiB）· sha256 `a3c73822e15dce9cfe50b1545e038e4b7ba9b9c58dd76776cab2ab6d77ddd746`（本地放置、不入库） |
| 资产规模（完整 10M+） | 源三角形 **12,582,912** · 源顶点 6,291,458 · 簇 **226,443** · LOD 16（maxLodLevel=15）· 页 11,708（16 KiB/页）· 组 25,551 · DAG 顶点 17,871,347 · DAG 三角形 25,139,295 · 12.254 B/源三角形 |
| 在线预览轻量资产（#1076） | `citadel_128.vgm`（`--preset citadel --res 128` 程序化预设，无第三方素材）· **2,470,327 B（2.36 MiB）**· sha256 `7c937be174eb659449032be0dd930bdb63c210148eaf7f83332fc12395e12646`（仓库追踪，随 `resources/` 构建发布）；源三角形 196,608 · 源顶点 98,306 · 簇 3,520 · LOD 10（maxLodLevel=9）· 页 200（16 KiB/页）· 组 405 · DAG 三角形 392,182 |
| 本地服务 | `npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3000`（Vite dev，HTTP/1.1；`cache-control: no-cache`） |

## 3. 示例页 `VirtualMeshMetricsDemo`

打开：`http://127.0.0.1:3000/src/renderer/VirtualMeshMetricsDemo.html`（自动进入示例站 `files.json` 示例清单与 `/preview/engine/` 构建入口；`?asset=<url>` 指定同源资产，`?threshold=<px>` 初始 τ，`?no-webgpu=1` 模拟回退，`?assetCache=1` 开启 Cache Storage 冷/热缓存对照）。在线预览/静态部署（如 PR 预览 `.../engine/src/renderer/VirtualMeshMetricsDemo.html`）通过资产清单直接加载随仓库发布的轻量预览资产 `citadel_128.vgm`（**默认零 404 探测**），不再因 `/virtual-mesh/citadel_1024.vgm` 404 而回退现有网格路径。

### 3.1 资产加载、在线预览轻量资产与 `?asset=`（#1076）

**加载顺序（候选链，逐级回退）**：

1. **`?asset=<url>`（若提供）**：按示例页 URL 解析并校验**同源 http(s)**（拒绝跨源、非 `http:`/`https:` 协议、带凭据 URL；空值按无效参数处理）。校验失败时在状态面板/HUD 给出「`?asset=` 参数无效…已忽略并使用默认加载顺序」提示且**不请求**该地址，继续默认链；校验通过但资产加载失败（404/网络错误/响应不是 VGM3）时继续回退预览资产，提示中带失败原因。
2. **资产清单 `/virtual-mesh/manifest.json`**（由 `packages/feng3d/examples/vite.config.ts` 的 `virtual-mesh-asset-manifest` 插件生成：扫描 `resources/virtual-mesh/*.vgm`；dev 下每次请求实时扫描，build 时写入产物；示例页相对页面解析为 `../../virtual-mesh/manifest.json`，子路径部署同样有效）：
   - 清单只含 `citadel_128.vgm`（在线预览/Pages/无完整资产的本地环境）→ **直接加载预览轻量资产，不发起 `citadel_1024.vgm` 请求（零 404）**。
   - 清单含 `citadel_1024.vgm`（本地已放置完整资产）→ 先加载完整资产。
   - 清单缺失/无法解析（老构建或宿主不支持）→ 回退到第 3 步的「探测完整资产 → 404/失败回退预览资产」保守链。
3. **默认完整资产 `/virtual-mesh/citadel_1024.vgm` → 回退预览轻量资产 `/virtual-mesh/citadel_128.vgm`**：完整资产是 10M+ 原始资产（12,582,912 源三角形；不入库），相对示例页解析为 `../../virtual-mesh/citadel_1024.vgm`（dev 下即 `/virtual-mesh/citadel_1024.vgm`，`/preview/engine/` 等子路径部署下即 `<base>/virtual-mesh/citadel_1024.vgm`，避免绝对根路径在 Pages 子路径下必然 404）。完整资产缺失/404/不是 VGM3 时自动回退到预览轻量资产（仓库内 `packages/feng3d/examples/resources/virtual-mesh/citadel_128.vgm`，2.36 MiB）。加载成功后虚拟几何路径继续运行（非回退），并在状态面板/HUD/`#notice` 明确提示：**「在线预览使用轻量资产；完整 10M+ 请放置 citadel_1024.vgm 或用 ?asset=」**（附带当前离线页加载文件与前置候选失败原因）。
4. **仅当预览轻量资产也失败（404/解析/初始化失败）或 WebGPU 不可用时**，才回退现有网格渲染路径（`MeshRenderer` + `CubeGeometry` + `ForwardRenderer`）并显示明确 banner；默认与 `?asset=` 路径**不会直接回退到 CubeGeometry**。

> 说明：本地 Vite dev 对缺失的 `/virtual-mesh/citadel_1024.vgm` 会返回 SPA 回退 HTML（HTTP 200 但不是 VGM3），因此候选校验同时检查 VGM3 magic/version，把非 VGM3 响应视为该候选失败并继续回退；静态站点上对应的是 HTTP 404。默认在线预览因清单只列 `citadel_128.vgm` 而**不发起**完整资产探测（零 404）；仅在清单不可用、或用户显式 `?asset=` 指向缺失文件时才可能出现一次 404 探测并自动回退，页面不显示「资产加载失败」错误 banner、也不回退 CubeGeometry。

**随仓库发布的轻量预览资产**（仓库内唯一入库的 `.vgm`，`.gitignore` 单文件例外）：

| 项 | 值 |
|---|---|
| 文件 | `packages/feng3d/examples/resources/virtual-mesh/citadel_128.vgm`（`publicDir: resources` → 构建复制到 `public/virtual-mesh/citadel_128.vgm`，随 `engine/` 子站发布） |
| 大小 / sha256 | **2,470,327 B（2.36 MiB）** / `7c937be174eb659449032be0dd930bdb63c210148eaf7f83332fc12395e12646` |
| 规模 | 196,608 源三角形 / 98,306 源顶点 / 3,520 簇 / 10 LOD（maxLodLevel=9）/ 200 页（16 KiB/页）/ 405 组 / 392,182 DAG 三角形 |
| 生成方式 | 与 #1053 离线管线同命令：`bash tools/vgm-offline/build-asset.sh --preset citadel --res 128 --out tools/vgm-offline/out/citadel_128.vgm`（程序化预设，无第三方素材；与 [virtual-mesh-offline-pipeline.md](./virtual-mesh-offline-pipeline.md) 的 `citadel --res 128` 构建结果同参数，sha256 一致） |
| 入库边界 | 仅此 1 个 2.36 MiB 预览资产入库（合计不超过约 5 MB / 1–2M 源三角形上限）；完整 10M+ `citadel_1024.vgm`（147.05 MiB）继续被 `.gitignore` 忽略、不入库；见 §10 许可/门禁说明 |

**`?asset=` 用法示例**（本地完整资产；相对路径按示例页 URL 解析，仅同源）：

```text
http://127.0.0.1:3000/src/renderer/VirtualMeshMetricsDemo.html?asset=/virtual-mesh/citadel_1024.vgm
http://127.0.0.1:3000/src/renderer/VirtualMeshMetricsDemo.html?asset=../../virtual-mesh/citadel_1024.vgm
http://127.0.0.1:3000/src/renderer/VirtualMeshMetricsDemo.html?asset=http://127.0.0.1:3000/virtual-mesh/citadel_1024.vgm
# 预览轻量资产（也可显式指定）：?asset=../../virtual-mesh/citadel_128.vgm
# 跨源/非 http(s) 的 ?asset= 会被拒绝（不发起请求，提示参数无效并走默认链）
```

本地完整资产放置（按 §7 第 2 步生成后复制到 `packages/feng3d/examples/resources/virtual-mesh/citadel_1024.vgm`）后，
dev server 的资产清单实时扫描会列出 `citadel_1024.vgm`（`/virtual-mesh/manifest.json`）；默认地址（不带 `?asset=`）
即可加载完整 10M+ 资产，HUD 资产行显示 `citadel_1024.vgm` / `147.05 MiB` / sha256 `a3c73822…` 且无轻量资产提示。
`?asset=` / 清单选择 / 候选链、尝试结果与提示可通过 `window.__vmMetrics.getAssetSelection()` /
`getInfo().assetSelection`（字段：`requestedAssetParam` / `invalidParamNotice` / `assetUrl` / `source` / `sourceLabel` /
`previewFallback` / `notice` / `attempts` / `candidates` / `manifest`）读取。

**指标数据仍用完整资产采集**：§5 的 #1056 实测数据由完整 10M+ `citadel_1024.vgm`（sha256 `a3c73822…`）采集，
本次 #1076 未重跑、未改动采集口径；`citadel_128.vgm` 仅用于在线预览/功能演示与 HUD/簇统计/调试开关可用性验证，
**不可**用于复现 §5 的基准数字（其规模/帧时/显存显著更小）。

**相机与固定视角书签**（target = 资产 AABB 中心 `(0.08186, 1.81572, -0.01682)`，透视相机 `fov=50, near=0.05, far=2000`，模型尺度 1×；左键拖动 Orbit / 滚轮缩放 / 右键或 Shift+左键平移）：

| 书签 | 说明 | theta | phi | radius | 实测相机位置 (x, y, z) |
|---|---|---:|---:|---:|---|
| **A** 全貌（默认） | 默认视角（模型全貌） | 0.650 | 1.180 | 14.00 | (7.916, 7.149, 10.288) |
| **B** 近景（细簇） | 0.27× 半径，细簇/高 LOD | 0.650 | 1.240 | 3.78 | (2.245, 3.043, 2.829) |
| **C** 远景（粗簇） | 2.35× 半径，粗簇/低 LOD | 0.650 | 1.080 | 32.90 | (17.642, 17.322, 23.083) |

**调试开关**：视角书签 A/B/C、自动旋转；调试视图（着色 / 簇色 / LOD 色 / 线框 / 法线 / 腔体）；调试开关（**显示簇/LOD 统计**、视锥剔除、法线锥背面剔除、连续渲染（基准））；模式（虚拟几何 ↔ 静态网格基线 ForwardRenderer）；误差阈值 τ 0.25–8 px；采样按钮（预热 60 + 采样 300 rAF）、回读 GPU 统计、CPU 参考校验（含父子互斥）。

**HUD 内容**：资产名/大小/sha256、模式/调试视图/视角书签/τ/连续渲染、调试开关状态；几何/簇与 LOD 统计（源三角形/顶点/总簇/LOD/页/组、DAG 顶点/三角形、选中簇、绘制三角形、剔除率、4 桶 firstVertex 0/512/1024/1536、4 桶 indirect args 回读、剔除分解、LOD 分布）；帧时（滚动窗口 rAF p50/p95/FPS、主线程 CPU 帧时 p50/p95、渲染工作 p50、`webgpu.submit` p50/p95；最近采样 rAF/GPU timestamp/CPU/submit）；显存（页池容量/占用、GPU 页池几何分项、GPUBuffer 合计/纹理/设备合计/静态基线、资产 MB 与 B/源三角形）；加载分项（fetch/parse/decode/unpack/baseline/hash/upload/合计、初始化到首帧、ResourceTiming）；Diagnostics 0 error。

**诊断面板**（右下，截图 图 6）：adapter info、adapter features、device limits、adapter limits、单 device / submit 入口 `webgpu.submit(viewLogic.submit)`、timestamp-query 状态、相机/视口参数、console/page/validation error 计数、CPU 参考校验结果。

**自动化接口**：`window.__vmMetrics`（`ready/isReady/isFallback/assetUrl/getAssetSelection/getInfo/getHud/getDiagnostics/getLoadInfo/getMemoryBreakdown/getCamera/viewBookmarks/setView/setOrbit/setTarget/setDebugMode/setMode/setThreshold/setCulling/setShowClusterStats/setContinuousRender/setAutoRotate/waitFrames/waitRafFrames/waitIdle/runSampling/getLastSample/readGpuStats/verifyCpuReference`）。

**回退**：无 `navigator.gpu` / 无 adapter / 不支持 `bgra8unorm-storage` / `?no-webgpu=1` → 明确提示面板；资产链顺序为 `?asset=` → 完整 `citadel_1024.vgm` → 轻量预览 `citadel_128.vgm`，仅当预览资产也失败（404/解析/初始化失败）时才回退现有网格路径（`MeshRenderer` + `CubeGeometry` + `ForwardRenderer`）并提示。

## 4. 指标采集口径（`scripts/bench-virtual-mesh.mjs`）

```sh
# 先启动 dev server（或加 --serve 由脚本启动 Vite dev server）
npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3000
node scripts/bench-virtual-mesh.mjs \
  --url http://127.0.0.1:3000/src/renderer/VirtualMeshMetricsDemo.html \
  --out docs/benchmarks --screenshots ./tmp/1056-shots
# 参数：--views A,B,C  --warmup 60  --frames 300  --runs 3  --out <目录|json 文件>
#       --screenshots <目录>  --shotPrefix 1056  --serve  --chrome <路径>  --allow-software
```

- **冷缓存加载**：独立 browser context（1440×840 DPR=1）+ CDP `Network.setCacheDisabled(true)` 首次打开页面；页面内 `performance.now()` 分项记录 fetch（含读 body）/parse/decode/unpack/baseline/hash/upload（首帧提交，含 GPU 缓冲创建与上传）/合计，以及 `performance.now()` 页面脚本起到首帧的墙钟；`ResourceTiming` 记录 `transferSize=154191670 / encodedBodySize=154191370 / duration`。
- **热缓存加载**：关闭冷缓存页面后，同 context 缓存开启下用 `?assetCache=1` 正常导航两次：第一次为 **cache fill**（网络 fetch + 写入 Cache Storage，`putMs` 单列、不计入 fetchMs），第二次为 **warm**（从 Cache Storage 读出，`fetchMs` = 缓存读取耗时）。**说明**：实测 Chromium HTTP 缓存不保留 154 MB 大条目（且 Vite dev 对静态资源回 `cache-control: no-cache`；同 context 二次普通导航仍全量传输 154 MB，`transferSize` 不变），因此热缓存对照改用 Cache Storage，属 M1 原型示例层的整包缓存对照，不等于 VM 的 HTTP/2 Range + 页缓存。**Cache Storage 只省 fetch/读取部分**（371.9 → 122.4 ms，约 249.5 ms）；parse/decode/unpack/baseline/hash/upload 仍约 7.0 s，合计仅 7,148.7 → 7,119.3 ms（约 −29.4 ms / 0.4%，受 decode/unpack/hash 轮次波动影响），不代表流式加载收益。
- **帧时采样**：每个视角 × 模式：设置视角/模式 → `waitIdle` → 预热 **≥60 个实际渲染提交帧**（按 `renderedFrames` 计数）→ 连续采样 **≥300 帧**（由示例 ticker 每帧采集，强制逐帧提交：`continuousRender=true` 时递增 `scene.revision`（运行时 uniform computed 依赖）并刷新相机对象，**不改变相机/画面**；关闭连续渲染后仍保持「静止不重复提交」不变量）。每视角虚拟/静态各重复 **3 次**，报告每次结果与 3 次中位数/最小/最大，不取最优一次。
  - `rAF 帧时` = 相邻 ticker rAF 回调时间戳差；`FPS = 1000 / 帧时`（p50 与 p95 分别换算）。
  - `主线程 CPU 帧时` = 整帧 ticker 回调耗时（相机/提交/统计/HUD 更新，不含 rAF 等待）；另列 `renderCpuMs`（相机+提交，不含 HUD）与 `webgpu.submit` 调用耗时（编码+提交 CPU）。
  - 统计量：nearest-rank percentile（排序后取 `ceil(p/100*n)-1`，与 #1055 验证脚本及 VM `bench/metrics.mjs` 的 percentile 定义同口径）；原始逐帧值全部落盘到 `1056-virtual-mesh-metrics-samples.csv`。
- **GPU timestamp**：仅当 adapter/device 支持并启用 `timestamp-query` 时采集（本环境可用）；scope 为 `@feng3d/virtual-mesh` 的 `VirtualMeshShade` RenderPass beginning/end 时间戳（**仅 Shade 渲染 pass / VM Shade pass GPU timestamp**，不含 `VirtualMeshCull` compute / finalize 与 main pass，也非整帧 GPU 耗时），逐帧采样 p50/p95 与 `GPU-FPS = 1000 / ms`。统计**基于有效样本**：9 次虚拟运行每 run 有效样本 n=298–300/300（合计 2,695/2,700 帧）；空值来自 timestamp 查询结果异步回读/首尾在途帧，**不计入统计**（不是 0 ms）。静态基线（ForwardRenderer 主 pass）**N/A 是因为本包未在该 pass 插桩，而不是 timestamp-query 不可用**（本机 `timestamp-query` 可用，已启用）；`samples=0` 时输出 N/A 并说明。若 adapter 不支持 `timestamp-query` 则输出 `N/A：adapter/device 不支持 timestamp-query`。
- **显存分项**：页池容量 = 总页数 × 页大小（11,708 × 16 KiB = 182.94 MiB）；解码载荷 = VMZ8 页解码后字节（151.10 MiB）；GPU 页池几何缓冲分项来自运行时页池缓冲区；`GPUBuffer`/纹理/设备合计来自 `@feng3d/webgpu` `getGPUDeviceStats(device)` 对当前 device 的存活资源统计；资产 MB 与 B/源三角形由文件大小与源三角形数计算。**不使用**浏览器不可得的进程总显存冒充实测。
- **簇/LOD 统计**：每视角采样前读取 GPU 回读统计（4 桶计数、选中簇、绘制三角形、剔除率、剔除分解、LOD 直方图、indirect args），并用 CPU 参考逐簇校验（`verifyCpuReference`，含父子互斥冲突数）。
- **静态网格基线**：同模型 LOD0 叶簇重建的 `VirtualMeshBaselineGeometry` + `MeshRenderer` + `ColorMaterial` + ForwardRenderer（#1055 既有实现），同相机/同分辨率/同预热采样协议，虚拟/静态画布并排图 + 像素对比。
- **软件渲染**：`adapter.info`/features 命中 swiftshader/llvmpipe/software/basic render 视为软件渲染，脚本默认失败退出（`--allow-software` 仅冒烟放行）。

## 5. 实测结果（2026-12-16，环境见 §2）

> 全部数值取自 `docs/benchmarks/1056-virtual-mesh-metrics.json` / `.csv`；脚本 38/38 项检查通过（`RESULT: PASS (38/38 checks)`），页面与 Playwright 侧 console error/page error/WebGPU validation error 均为 **0**（仅 6 条 `powerPreference is ignored on Windows` warning，来自 3 次页面加载 ×2）。

### 5.1 数据表 1a：加载时延（fetch/解码/上传分项 + 合计，冷/热缓存）

| 分项 (ms) | 冷缓存（CDP 禁缓存，网络整包） | 缓存填充（`?assetCache=1` 首次） | 热缓存（Cache Storage 命中） |
|---|---:|---:|---:|
| fetch / 缓存读取 | **371.9** | 363.9 | **122.4** |
| parse | 24.4 | 18.8 | 22.6 |
| decode（主线程同步，VMZ8 页） | 4,492.1 | 4,468.5 | 4,547.7 |
| unpack（CPU 解包为 GPU 页池布局） | 1,249.2 | 1,199.0 | 1,373.0 |
| baseline（LOD0 静态基线构建） | 382.5 | 461.5 | 393.0 |
| sha256（WebCrypto） | 357.4 | 365.3 | 376.7 |
| upload（首帧提交，含 GPU 缓冲创建/上传） | 271.2 | 346.4 | 283.9 |
| **分项合计（pipelineTotalMs）** | **7,148.7** | 7,223.4 | 7,119.3 |
| 页面脚本起 → 首帧（initToFirstFrameMs，墙钟含 adapter/device 初始化） | **7,408.1** | 7,877.0 | 7,290.9 |
| 附：写入 Cache Storage（putMs，不计入 fetch） | — | 497.8 | — |
| 附：`ResourceTiming` | `transferSize=154,191,670 · encodedBodySize=154,191,370 · duration=305.3 ms`（full body/network） | `154,191,670 / 154,191,370 · 297.9 ms` | 无资源条目（Cache Storage 命中，`cacheReadMs=122.4`） |

说明：冷/热缓存只在 fetch/读取分项上相差约 **249.5 ms**（371.9 → 122.4 ms）；**Cache Storage 只覆盖 fetch/读取部分**，decode+unpack 占主线程加载的 ~80%（冷 5,741 ms），是 M1 整包加载的主要开销，故合计仅 **7,148.7 → 7,119.3 ms（−29.4 ms，约 0.4%）**（decode/unpack/hash 轮次波动），不代表流式加载收益（Worker 池/流式留 M2 #1059）。

### 5.2 数据表 1b：帧时（3 固定视角 × 预热 60 帧 × 采样 300 帧 × 3 次；1440×840 / DPR=1）

下表为 3 次运行的中位数（括号内为 3 次最小–最大；逐次值与原始采样见 CSV/JSON）。GPU timestamp 列仅覆盖 `VirtualMeshShade` Rendering pass（**VM Shade pass GPU timestamp**），非整帧；每 run 有效样本 n=298–300/300（合计 2,695/2,700），统计基于有效样本、空值不计入；静态基线未插桩为 N/A（非 timestamp-query 不可用）。

| 指标（中位数 [min–max]） | 视角 A 全貌 | 视角 B 近景（细簇） | 视角 C 远景（粗簇） | 备注 |
|---|---|---|---|---|
| 浏览器 rAF 帧时 p50 (ms) | **16.700** [16.7–16.7] | **16.700** [16.7–16.7] | **16.700** [16.7–16.7] | headless Chrome 默认受 60 Hz vsync 上限约束（pacing） |
| 浏览器 rAF 帧时 p95 (ms) | **16.800** [16.8–16.8] | **16.900** [16.8–16.9] | **16.800** [16.8–16.8] | 本次 18 次运行均无跳帧（p95≈16.8–16.9） |
| 浏览器 rAF FPS（由 p50 换算） | **59.88** | **59.88** | **59.88** | 受浏览器 vsync 上限约束，不能反映 GPU 余量 |
| **VM Shade pass GPU timestamp** 帧时 p50 (ms) | **0.832** [0.820–1.424] | **0.571** [0.570–1.838] | **0.217** [0.217–2.140] | 仅 `VirtualMeshShade` RenderPass（非整帧）；每 run 有效样本 n=298–300/300；随 GPU 频率/功耗状态波动（见 §8） |
| **VM Shade pass GPU timestamp** 帧时 p95 (ms) | **3.297** [3.198–3.407] | **2.946** [2.905–3.140] | **1.839** [1.622–2.816] | 同上；p50 与 p95 基于有效样本（空值不计入）；受瞬时高频抖动影响 |
| GPU-FPS（1000 / 有效样本 GPU p50） | **1,201.9** [702.3–1,219.5] | **1,751.3** [544.1–1,754.4] | **4,608.3** [467.3–4,608.3] | GPU 耗时口径换算，非 rAF；仅同口径参考 |
| 主线程 CPU 帧时 p50 (ms) | **0.800** [0.8–0.8] | **0.700** [0.7–0.8] | **0.800** [0.8–0.8] | 整帧 ticker 回调（相机/提交/统计/HUD），不含 rAF 等待 |
| 主线程 CPU 帧时 p95 (ms) | **2.100** [2.0–2.1] | **2.000** [2.0–2.1] | **2.000** [2.0–2.2] | 含周期性 HUD/统计更新 |
| 渲染工作 CPU（renderCpuMs）p50 (ms) | 0.800 | 0.700 | 0.800 | 不含 HUD 更新 |
| `webgpu.submit` 调用 p50 / p95 (ms) | 0.600 / 0.9 | 0.600 / 0.7 | 0.600 / 0.8 | 单 Submit 编码+提交 CPU 口径 |
| **静态网格基线 rAF p50 / p95 (ms)** | **16.700 / 16.900** | **16.700 / 16.900** | **16.700 / 16.800** | 同模型 LOD0 单 draw ForwardRenderer |
| 静态网格基线主线程 CPU p50 / p95 (ms) | 0.600 / 2.0 | 0.500 / 1.8 | 0.500 / 1.7 | 虚拟几何多出 ~0.2 ms CPU（compute 参数/多 RenderObject） |
| 静态网格基线 `webgpu.submit` p50 (ms) | 0.400 | 0.300 | 0.300 | 单 draw 提交更轻 |
| 静态网格基线 GPU timestamp（未插桩） | **N/A** | **N/A** | **N/A** | 静态基线走 ForwardRenderer 主 pass，本包未插桩 → N/A（**非 timestamp-query 不可用**；本机 timestamp-query 可用，虚拟几何路径已启用） |

逐次运行摘要（rAF p50/p95 ms；GPU p50/p95 ms）：

| 视角/模式 | Run 1 | Run 2 | Run 3 |
|---|---|---|---|
| A 虚拟几何 | 16.7/16.8 · GPU 1.424/3.297 | 16.7/16.8 · GPU 0.832/3.407 | 16.7/16.8 · GPU 0.820/3.198 |
| A 静态基线 | 16.7/16.9 | 16.7/16.9 | 16.7/16.9 |
| B 虚拟几何 | 16.7/16.8 · GPU 1.838/3.140 | 16.7/16.9 · GPU 0.570/2.946 | 16.7/16.9 · GPU 0.571/2.905 |
| B 静态基线 | 16.7/16.9 | 16.7/16.9 | 16.7/17.1 |
| C 虚拟几何 | 16.7/16.8 · GPU 2.140/2.816 | 16.7/16.8 · GPU 0.217/1.622 | 16.7/16.8 · GPU 0.217/1.839 |
| C 静态基线 | 16.7/16.8 | 16.7/16.8 | 16.7/16.8 |

### 5.3 数据表 1c：簇 / LOD 统计（虚拟几何，τ=1.0 px，1× 尺度）

| 统计 | 视角 A 全貌 | 视角 B 近景（细簇） | 视角 C 远景（粗簇） |
|---|---:|---:|---:|
| 源三角形 / 簇总数 / LOD / 页 / 组 | 12,582,912 / 226,443 / 16 / 11,708 / 25,551 | 同左 | 同左 |
| 选中簇（GPU counter = 4 桶之和） | **21,106** | **14,628** | **9,392** |
| 绘制三角形 | **2,209,710** | **1,596,747** | **965,639** |
| 剔除率 | **90.68%** | **93.54%** | **95.85%** |
| 4 桶计数（firstVertex 0 / 512 / 1024 / 1536） | 1,155 / 844 / 11,879 / 7,228 | 748 / 443 / 6,129 / 7,308 | 655 / 463 / 5,203 / 3,071 |
| 剔除分解：父门 / 自身细分 / 视锥 / 背面 | 181,570 / 22,606 / 0 / 1,161 | 118,428 / 55,063 / 34,435 / 3,889 | 206,864 / 9,826 / 0 / 361 |
| LOD 分布 | L1:1,237 · L2:12,119 · L3:7,747 · L4:3 | L0:1,711 · L1:9,219 · L2:3,698 | L2:168 · L3:5,322 · L4:3,211 · L5:691 |
| indirect args 回读（4 桶 `[indexCount,instanceCount,firstIndex,baseVertex,firstInstance]`） | `[144,1155,0,0,0] [252,844,0,512,0] [336,11879,0,1024,0] [384,7228,0,1536,0]` | `[144,748,0,0,0] [252,443,0,512,0] [336,6129,0,1024,0] [384,7308,0,1536,0]` | `[144,655,0,0,0] [252,463,0,512,0] [336,5203,0,1024,0] [384,3071,0,1536,0]` |
| CPU 参考逐簇校验（missing/extra/父子冲突） | PASS 0/0/0 | PASS 0/0/0 | PASS 0/0/0 |

### 5.4 数据表 1d：显存分项

| 项 | 实测 | 说明 |
|---|---:|---|
| 页池容量（页数 × 页大小） | **182.94 MiB**（11,708 × 16 KiB = 191,823,872 B） | M1 无流式淘汰（全量常驻），页表槽位口径 |
| 页池解码载荷占用 | **151.10 MiB**（158,435,580 B） | VMZ8 页解码后载荷 |
| GPU 页池几何缓冲（虚拟几何，11 buffers） | **502.96 MiB**（527,392,500 B） | 顶点位置 272.70 + 法线 68.17 + 索引 143.95 + 簇 17.28 + selectedClusters 0.86 + 计数器/间接/统计 0.00 |
| 设备 `GPUBuffer` 合计（仅虚拟几何） | **502.96 MiB**（11 buffers） | `getGPUDeviceStats(device)` 存活 buffer 统计 |
| 纹理合计 | **9.23 MiB**（9,676,800 B，2 个存活纹理） | 画布/深度等设备纹理 |
| 设备显存合计（`bufferMemory + textureMemory`） | **512.19 MiB**（537,070,436 B） | 虚拟几何模式进入静态基线前 |
| 静态基线网格缓冲（LOD0） | **462.32 MiB**（8,344,663 顶点 / 12,582,912 三角形） | 仅首次切静态模式时上传；此后 GPUBuffer 869.79 MiB（17 buffers）/ 设备合计 879.02 MiB |
| 资产文件 | **147.05 MiB**（154,191,370 B） | 12.254 B/源三角形 |
| 纹理资源 | 仅画布/深度 2 个，无贴图 | M1 最小材质（Lambert+腔体，无贴图/PBR） |

### 5.5 数据表 1e：同模型静态网格基线并排对比（同相机/同分辨率/DPR=1）

| 视角 | 并排图 | 覆盖率 IoU | 平均绝对差 (/255) | 差异像素 (>24/255 三通道和) | 强差异像素 (>120) | 结论 |
|---|---|---:|---:|---:|---:|---|
| A 全貌 | `1056-07-vs-static-view-a.png` | **0.9995** | 0.61 | 26,751 (2.21%) | 1,169 | 轮廓/覆盖一致；差异集中在 LOD 简化细节 |
| B 近景 | `1056-07-vs-static-view-b.png` | **1.0000** | 0.88 | 23,024 (1.90%) | 389 | 近景 LOD0/1 与基线几乎一致 |
| C 远景 | `1056-07-vs-static-view-c.png` | **0.9993** | 0.18 | 8,291 (0.69%) | 710 | 远景粗簇（LOD2–5）与 LOD0 轮廓一致，无缺块/裂缝 |

### 5.6 数据文件与截图清单

落盘数据（随分支提交，`docs/benchmarks/`，均为小文本文件，无大资产/截图；目录级元数据与易误读点说明见 [benchmarks/README.md](./benchmarks/README.md)）：

| 文件 | 大小 | 内容 |
|---|---:|---|
| [`1056-virtual-mesh-metrics.json`](./benchmarks/1056-virtual-mesh-metrics.json) | ~140 KB | 摘要：meta（gitHeadAtRun/workingTreeDirtyAtRun/measuredCodeCommit 溯源）/环境/资产/冷热加载/显存/3 视角 × 虚拟+静态 × 3 次统计/GPU 统计/CPU 校验/图像对比/截图元数据/38 项检查/诊断 |
| [`1056-virtual-mesh-metrics.csv`](./benchmarks/1056-virtual-mesh-metrics.csv) | ~4 KB | 每视角 × 模式 × 每次运行 + `median` 汇总行的扁平表 |
| [`1056-virtual-mesh-metrics-samples.csv`](./benchmarks/1056-virtual-mesh-metrics-samples.csv) | ~194 KB | **5,400 行逐帧原始采样**（view,mode,run,frame,rafMs,cpuFrameMs,renderCpuMs,submitMs,gpuMs） |
| `1056-virtual-mesh-metrics-console.log`（脚本输出，不入源码分支；证据存 `pr-screenshots/1056/`） | ~1.7 KB | 浏览器 console 全部事件（0 error；仅 powerPreference warning） |
| `1056-virtual-mesh-metrics-run.log`（脚本输出，不入源码分支；证据存 `pr-screenshots/1056/`） | ~11 KB | 脚本运行日志（每项检查、每次运行摘要、加载分项） |

截图（存 `pr-screenshots` 分支 `1056/`，不随源码分支提交；初始证据 commit `eb6a1a53b357f19d954ec5910f66b39ff47165c1`，2026-12-16 审核修复追加并排图 v2 与修正 JSON 元数据副本 commit `a11ab7fa8e2a553cadb5de9f74a0e2aae650ccd4`；PR 正文以 commit-pinned raw 链接嵌入并带 caption）：

| 图 | 文件 | 内容 | 尺寸 | 非背景像素占比 |
|---|---|---|---|---:|
| 图 1 | `1056-01-default-hud.png` | 示例页默认 HUD（视角 A 全貌；帧时/显存/加载时间/簇与 LOD 统计/调试开关/诊断） | 1440×840 | 22.66% |
| 图 2 | `1056-02-view-a-overview.png` | 固定视角 A 全貌（带 HUD） | 1440×840 | 22.66% |
| 图 3 | `1056-03-view-b-closeup.png` | 固定视角 B 近景（细簇，带 HUD） | 1440×840 | 96.05% |
| 图 4 | `1056-04-view-c-far.png` | 固定视角 C 远景（粗簇，带 HUD） | 1440×840 | 11.55% |
| 图 5 | `1056-05-vs-vm-side-by-side-v2.png` | 并排对比 v2：左 VM 在线 demo（Sanctum of the Sun Canyon / Sunlit Sanctum，2026-12-16）/ 右 feng3d 虚拟几何视角 A；**同机同浏览器/后端/分辨率**（Chrome 159 headless / Windows 10 Pro 19045 / NVIDIA RTX 3070 / 1440×840 DPR=1），**不同场景与资产**，渲染口径/规模/通道范围不同，仅并排展示、**不可直接比较**；标注来源/日期/相机参数 | 2884×932 | 50.69% |
| 图 6 | `1056-06-console-adapter.png` | Console 0 error + adapter features/device limits/adapter limits/诊断面板（HUD + 右下诊断） | 1440×840 | 22.66% |
| 附加 | `1056-07-vs-static-view-{a,b,c}.png` | 同模型同视角并排：左虚拟几何 / 右静态网格基线 ForwardRenderer | 2884×840 | 0.1357 / 1.0000 / 0.0248 |
| 附加 | `1056-08-debug-lod.png` | 调试视图：LOD 色（视角 A；LOD1 紫 / LOD2 橙红 / LOD3 蓝） | 1440×840 | 22.67% |
| 附加 | `1056-08-debug-wireframe.png` | 调试视图：线框（视角 A） | 1440×840 | 18.44% |

> 图 5 v2 仅修正并排图内标签（明确同机同浏览器/后端/分辨率、不同场景/资产/口径；修正 Windows 版本与 GPU 型号标注为 Windows 10 Pro 19045 / RTX 3070），底层两张原始截图未变、未重跑采样；原 v1 文件 `1056-05-vs-vm-side-by-side.png` 保留在 `pr-screenshots/1056/`（历史证据只增不改）。

## 6. VM 口径对照（数据表 2）

> VM 来源：[ericflo/webgpu-virtual-mesh](https://github.com/ericflo/webgpu-virtual-mesh)，锁定 commit `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167`（2026-12-05，Apache-2.0，无 release/tag/npm，`private: true`）；公开数字取自其 README 与 `bench/results/*.json`；在线 demo <https://webgpu-virtual-mesh.neuralcolumn.com/>（2026-12-16 截图）。**以下两侧数字分列，不可直接对比。**

| 对比项 | VM 公开值 / 口径 | 我方 #1056 实测值 / 口径 | 可对比性 / 说明 |
|---|---|---|---|
| 场景三角形规模 | **107.48M / 253.2M 是 5 个 demo 世界的场景有效三角形总数（DAG 源三角形，非每帧绘制量）**；单世界每帧实际可见约 **1–6.16M**（约 1–6%）；5 个世界：107.48M / 34.88M / 44.00M / 25.50M / 41.37M | 单资产 12,582,912 源三角形（≥10M）；每视角选中簇 9,392–21,106、绘制三角形 **0.97M–2.21M**、剔除率 **90.68%–95.85%** | **不可直接对比**：VM 为多资产场景、我方为单模型；仅作量级参考；我方另报簇/选中簇/绘制三角形/LOD 分布 |
| 帧率 / 帧时 | **787.2 FPS = GPU 耗时换算**：**1.270 ms/帧** @1440×840、6 视角稳态平均、**AMD Radeon 8060S（RDNA 3.5 · Vulkan RADV）**；**非浏览器 rAF 实测**；609.8 GPU-FPS 为 active-flight GPU 口径；rAF hitch 0/0；主线程 CPU p50 0.97 ms（p95 1.70 / max 5.3 ms）为该测试机数据（**公开数据层，仅表 2 分列**） | ① 浏览器 rAF 帧时 p50 **16.70 ms / p95 16.80–16.90 ms**（FPS 59.88，受 headless 60 Hz vsync 上限约束）；② **VM Shade pass GPU timestamp** p50 **0.217–0.832 ms**（3 视角中位数）/ p95 **1.839–3.297 ms**（仅 `VirtualMeshShade` RenderPass，非整帧；有效样本每 run 298–300/300；GPU-FPS 换算 1,202–4,608）；③ 主线程 CPU 帧时 p50 **0.7–0.8 ms** / p95 2.0–2.1 ms；④ 剔除率 90.68%–95.85%；⑤ 静态网格基线 rAF p50 16.7 ms | **分列不混比**：表 2 为公开数据层（VM 787@AMD 8060S vs 我方同机 RTX 3070 实测，仅分列；**不与图 5 同机并排图混为硬件对照**）；硬件/场景/通道范围（仅 Shade pass vs 全 7 pass 帧）不同；**禁止**把 787 FPS 当我方 rAF 目标；GPU 频率波动见 §8 |
| 显存 / 几何池 | **36–56 MB** VRAM arena（4 KB 粒度共享页池；代码默认 `memoryBudgetMB: 24`，压力档 16/32/36 MB）；~3.6 GB 未压缩为**估算值**；每世界静态 pack 16–59 MB、demo 总静态包约 275 MB | 页池容量 **182.94 MiB**（11,708 × 16 KiB）、解码载荷 **151.10 MiB**、GPU 页池几何缓冲 **502.96 MiB**（全量常驻单资产，11 buffers）、纹理 9.23 MiB、设备合计 **512.19 MiB**、资产 **147.05 MiB**（12.254 B/源三角形）；静态基线缓冲另 462.32 MiB（按需上传） | **池预算口径同类但不可直接比**：VM 为按需流式 + 淘汰的小池，我方 M1 为全量解码/上传无淘汰（留 #1059）；不使用浏览器不可得的进程总显存对比 |
| 加载时延 | 无统一公开数字；依赖 HTTP/2 Range 206 + 12 Worker 按需页加载（README 提及 live WAN load 2.75 s，口径为流式世界加载） | 整包 fetch：冷缓存 fetch **371.9 ms** + parse 24.4 + decode **4,492.1** + unpack 1,249.2 + baseline 382.5 + hash 357.4 + upload 271.2 = **7,148.7 ms**（页面脚本起到首帧 7,408.1 ms）；热缓存（Cache Storage）fetch/读取 **122.4 ms** + 其余 ≈ **7,119.3 ms** | **不可直接对比**：整包全量解码 vs 流式按需 Range；M1 记录自测基线，M2 #1059 再做流式 |
| 场景/成熟度 | 仅 5 个自带 demo 世界；无 release/tag/npm 包；无第三方场景/跨 GPU 公开数据（open issue #7/#8/#9）；WASM/TS 研究型原型 | 单资产原型（`citadel` 程序化预设，无第三方素材）；示例页 1 个 + 多种调试视图/开关；跨平台留 M2 | **不可比**：场景与成熟度不同，仅作方向参考 |
| 画面/正确性 | 5 world 视觉；Vis Buffer + 8×8 tile 延迟 PBR + 阴影/GTAO/体积光/后处理；SSIM 0.9921 / 39.80 dB（5 有限视角） | 同模型同视角 vs 静态网格基线：IoU **0.9993–1.0000**、平均绝对差 **0.18–0.88/255**；与 VM 在线 demo 并排图（**同机同浏览器/后端/分辨率，不同场景/资产/渲染口径/规模/通道范围，仅并排展示、不可直接比较**） | **M1 仅做同模型基线正确性与并排参考**；同世界/同相机/同光照与 VM 直接对比留 M2 #1061/#1063 |
| 离线资产构建 | C++20+OpenMP；128 tri/簇、G=8、16 KiB 页、VMZ8；citadel res512 实测 36.85 MB / 56,572 簇 / 14 LOD / 2,978 页 / 15.6 s | `tools/vgm-offline` 同口径资产：citadel res1024 154.19 MB / 226,443 簇 / 16 LOD / 11,708 页 / 12.254 B/源三角形（#1053 实测，见离线管线文档） | **可对比**（离线指标在 #1053 文档，本任务仅记录资产大小/sha256 与 B/源三角形） |

**并排截图（图 5，v2）说明**：左图为 `webgpu-virtual-mesh` 在线 demo 默认世界「Sanctum of the Sun Canyon / Sunlit Sanctum」视角（2026-12-16 截取；Chrome 159 headless / Windows 10 Pro 19045 / NVIDIA Ampere（RTX 3070，driver 560.94）/ 1440×840 DPR=1；HUD 显示场景有效三角形 107.48M、当前可见 ~0.18M、GPU 帧时 ~0.88 ms、池 56 MB 预算），右图为 feng3d `VirtualMeshMetricsDemo` 视角 A 全貌（`citadel_1024.vgm`，theta=0.65 / phi=1.18 / radius=14 / target=资产 AABB 中心 / fov=50；选中簇 21,106 / 绘制三角形 2,209,710 / 剔除率 90.68%，VM Shade pass GPU timestamp p50 0.82 ms；Chrome 159 headless / Windows 10 Pro 19045 / NVIDIA RTX 3070（Ampere，driver 560.94）/ 1440×840 DPR=1）。**两侧为同机同浏览器/后端/分辨率截图（Chrome 159 headless、Windows 10 Pro 19045、NVIDIA Ampere/RTX 3070、1440×840 DPR=1），但场景和资产不同**（VM 在线 demo 默认世界 Sanctum of the Sun Canyon vs feng3d `citadel_1024.vgm`），渲染口径/规模/渲染通道范围不同，**不可直接比较**；VM 787 FPS（AMD Radeon 8060S）仅作为**表 2 公开数据层**引用，不与本同机 RTX 3070 并排图混为硬件对照；并排图仅用于展示双方画面与 HUD 口径差异，不暗示上游为 feng3d 背书。

**M1 已做对比**：口径差异表（本节）+ 我方实测表（§5）+ 同模型静态网格基线对照（§5.5）+ 与 VM 在线 demo 并排图（图 5）+ VM 对照总表。
**留到 M2 的对比（映射）**：同硬件/同场景/同视角与 VM 直接对比、Hi-Z/Visibility Buffer 画质与性能（**#1061**）、流式加载/页缓存/淘汰时延（**#1059**）、跨 GPU/浏览器/平台基准与自动化 e2e 视觉基线/CI 性能门禁（**#1063**）、压缩编码率（**#1060**）。

> **2026-12-17 #1075 补充（同资产同相机 1:1）**：本文档图 5 / 表 2 仍为**跨场景展示（不同资产/场景/口径，不可直接比较）**。同资产同相机的 1:1 对比（A1：VM Studio `basalt_citadel`/`obsidian_reliquary` ↔ feng3d `citadel_512.vgm`/`reliquary_1536.vgm`，官方 4+2 Studio 视角；A2：`citadel_1024` 12.58M 本地 VM 最小静态包 ↔ feng3d `citadel_1024.vgm`；1440×840 DPR=1、FOV=48、同相机截图/并排图与指标 JSON/CSV）见 [virtual-mesh-same-asset.md](./virtual-mesh-same-asset.md)；本 PR 不重跑/不删除 §5 既有 #1056 采样与图 5。`VirtualMeshMetricsDemo` 新增可选 `?fov=<度>`/`setFov()`、`?hud=0`/`setHudVisible()` 与 `runSampling({ keepCamera:true })`（默认行为不变）。

## 7. 复现步骤（干净 clone 可照做）

```sh
# 1) 依赖（Node 22；本机走 npmmirror 镜像）
git clone https://github.com/feng3d-labs/feng3d.git && cd feng3d
git checkout feat/virtual-mesh-demo-acceptance    # 或 PR head commit
npm ci --ignore-scripts                              # 沙箱外可直接 npm ci；本机沙箱需忽略 lifecycle
#   （可选加速：--registry=https://registry.npmmirror.com/ --replace-registry-host=always --no-audit --no-fund）

# 2) 准备 10M+ 资产（大资产不入库；使用 #1053 离线管线，WSL2 Ubuntu 24.04 + g++ 13.3）
bash tools/vgm-offline/build-asset.sh --preset citadel --res 1024 --out tools/vgm-offline/out/citadel_1024.vgm
cp tools/vgm-offline/out/citadel_1024.vgm packages/feng3d/examples/resources/virtual-mesh/citadel_1024.vgm
sha256sum packages/feng3d/examples/resources/virtual-mesh/citadel_1024.vgm
#   期望 a3c73822e15dce9cfe50b1545e038e4b7ba9b9c58dd76776cab2ab6d77ddd746（154,191,370 B）
#  资源目录规则见 .gitignore（resources/virtual-mesh/*.vgm 不入库，仅 citadel_128.vgm 单文件例外入库）
#  注：仅做在线预览/功能验收可跳过第 2 步——仓库自带 citadel_128.vgm 轻量预览资产（2.36 MiB），
#      VirtualMeshMetricsDemo 在资产清单只含 citadel_128.vgm 时直接加载预览资产并提示（零 404 探测）；
#      但量化指标（第 4 步）仍必须放置完整 10M+ 资产（#1056 数据口径不变、未重跑）。

# 3) 启动示例 dev server
npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3000
# 浏览器打开：http://127.0.0.1:3000/src/renderer/VirtualMeshMetricsDemo.html
#   默认（已放置完整资产）等加载完成（HUD 显示源三角形 12,582,912 / 选中簇 / 绘制三角形 / 帧时 / 显存 / 加载分项 / Diagnostics 0 error）；
#   未放置完整资产时自动回退 citadel_128.vgm（HUD 源三角形 196,608，提示「在线预览使用轻量资产；完整 10M+ 请放置 citadel_1024.vgm 或用 ?asset=」）；
#   也可用 ?asset=/virtual-mesh/citadel_1024.vgm 或 ?asset=../../virtual-mesh/citadel_1024.vgm 显式指定同源资产（见 §3.1）；
#   切换视角书签 A/B/C、调试视图（着色/簇色/LOD 色/线框/法线/腔体）、调试开关（显示簇/LOD 统计、视锥/背面剔除）、
#   虚拟几何 ↔ 静态网格基线；点击「采样当前视角/模式（预热 60 + 采样 300 rAF）」查看 p50/p95。

# 4) 量化采集（另开终端；Node 22 + Playwright + 本机 Chrome；无头不弹窗）
node scripts/bench-virtual-mesh.mjs \
  --url http://127.0.0.1:3000/src/renderer/VirtualMeshMetricsDemo.html \
  --out docs/benchmarks --screenshots ./tmp/1056-shots
#   可选：--serve 由脚本自行启动 Vite dev server；--views A,B,C --warmup 60 --frames 300 --runs 3
#   期望 RESULT: PASS (38/38 checks)；输出 JSON/CSV/console.log/run.log 与截图 1056-*.png
#   注意：页面与脚本均需在浏览器/Node 启动时允许本机 Chrome 以 headless + WebGPU 运行（无软件渲染）

# 5) 门禁
npm run types:packages
npm run lint:ci
node scripts/check-docs-links.mjs
node scripts/check-license-compliance.mjs
npx vitest run packages/virtual-mesh/test    # 可选：3 files / 15 tests；不阻塞 M1 验收（完整单测/边缘覆盖留 M2 #1065）
```

> 注：仓库沙箱内 `npm ci` 若因 lifecycle spawn 受限失败，可用 `npm ci --ignore-scripts`（esbuild/tsc/vite 仍可运行）；`--screenshots` 目录为临时产物，不提交进源码分支。

## 8. 已知波动与限制

- **headless 60 Hz vsync 上限**：浏览器 rAF 帧时 p50≈16.7 ms、p95≈16.8–16.9 ms 是 Chrome headless 的合成器 pacing，不能反映 GPU 余量；真正能区分视角/实现的帧时口径是 GPU timestamp 与主线程 CPU 帧时，两者分列不混称。
- **GPU timestamp 范围**：runtime 的 `TimestampQuery` 仅挂在 `VirtualMeshShade` RenderPass（**VM Shade pass GPU timestamp**；不含 `VirtualMeshCull` reset/cull/finalize 调度与 main pass）；因此本报告的 GPU timestamp 是「Shade 渲染 pass 耗时」而非整帧 GPU 耗时；统计基于有效样本（每 run n=298–300/300，9 次虚拟运行合计 2,695/2,700；空值来自异步回读/首尾在途帧，不计入统计，不是 0 ms）。静态基线走 ForwardRenderer 主 pass，本包未插桩 → 输出 **N/A**（**不是 timestamp-query 不可用**；本机 `timestamp-query` 可用并已在虚拟几何路径启用）。`timestamp-query` 不可用的 adapter 上该列输出 `N/A：adapter/device 不支持 timestamp-query`。
- **GPU 频率/功耗波动**：同一份代码在同一台 RTX 3070 上，连续运行的 GPU timestamp p50 可在 **0.217–2.140 ms** 间变化（headless 下 GPU 处于低功耗/低 SM 频率状态时 ~2–3 ms，较高频时 ~0.2–0.8 ms；同一视角 3 次运行内也会变化，如视角 B run1 1.84 ms vs run2/3 0.57 ms）；p95 同样在 1.6–3.4 ms 波动。故报告 3 次中位数与 min–max，不取最优一次；跨机/跨次对比只看量级。GPU 温度/负载/驱动 560.94 均影响该值。
- **rAF 跳帧抖动**：`@feng3d` 的 `ticker` 按 `Date.now()` 间隔门控；在系统繁忙时偶发跳帧会使相邻 ticker 时间差出现 ~33 ms（p95 抖动）。本报告最终一次采集 18 次运行均无跳帧（p95 16.8–16.9）；采集过程中曾观测到系统负载下的 33 ms 级 p95，属环境波动，已保留原始采样 CSV 供复核。预热按实际渲染帧计数（≥60 帧）以减小该抖动影响。
- **热缓存口径**：Chromium HTTP 缓存不保留 154 MB 大条目且 Vite dev 返回 `cache-control: no-cache`，二次普通导航仍全量传输；因此热缓存用页面可选 `?assetCache=1` 的 Cache Storage 持久缓存（首次网络 fetch + `putMs`，再次加载缓存读取 `fetchMs`）。**Cache Storage 只省 fetch/读取部分**（371.9 → 122.4 ms，约 249.5 ms）；decode+unpack 等仍约 7.0 s，合计仅 7,148.7 → 7,119.3 ms（约 −29.4 ms / 0.4%），不代表流式加载收益。这是示例层整包缓存对照，不代表 HTTP/2 Range 流式缓存；流式页缓存/淘汰留 M2 #1059。
- **加载主线程开销**：decode（~4.5 s）+ unpack（~1.2–1.4 s）在主线程同步完成（M1 原型）；`initToFirstFrameMs` ≈ 7.3–7.4 s，仅在 HUD/数据中如实记录，不在性能结论中掩盖；Worker 池留 #1059。
- **显存口径**：`GPUBuffer`/纹理来自 `@feng3d/webgpu` 对当前 device 的存活资源统计（不含驱动/浏览器进程开销，也不虚报进程总显存）；M1 全量常驻页池（502.96 MiB）远大于 VM 按需池（36–56 MiB），二者不可直接对比。进入静态基线后其 462.32 MiB 缓冲按需上传并常驻（设备合计 879.02 MiB）；`report.memory` 快照取自虚拟几何模式（11 buffers / 512.19 MiB）。
- **软件渲染**：SwiftShader/llvmpipe 仅可用于功能冒烟，不得用于性能数据；本次采集 `adapter.info = nvidia / ampere`，`softwareRendering=false`，脚本对软件渲染默认失败退出。
- **环境范围**：仅 1 台机器（Windows 10 Pro 10.0.19045 build 19045 / i7-10700F / 48 GB / NVIDIA RTX 3070 Ampere driver 560.94 / Chrome 159.0.8154.60 headless / 1440×840 DPR=1）、单资产、单实现路径；`adapter.info` 仅返回 `nvidia / ampere`（不含型号/驱动），型号/驱动由系统 `nvidia-smi` 补充记录；跨 GPU/浏览器/Windows D3D12/Android 与 CI 性能基准留 M2 #1063。
- **M1 能力边界**：无 Hi-Z 两阶段遮挡剔除、逐三角形剔除、Visibility Buffer/延迟材质、阴影/后处理（#1061）；无 rANS/VMZ8 压缩加载优化（#1060）；无编辑器集成（#1062）；无完整单测/边缘覆盖（#1065，不阻塞 M1）；无示例站点发布（#1064）。

## 9. 门禁结果

（本 PR 提交前实测，命令均在仓库根运行；完整输出见 PR 正文。）

```text
GitHub CI run 49839032698（提交 1b58b37b0，审核修复后）结果：质量门禁 pass（4m31s）/ 编辑器 lint+类型 pass（34s）/ 编辑器 e2e pass（8m43s）/ 版本号与部署门禁 pass（24s）/ 组装站点 pass（55s）/ PR 预览 skipped（Draft 无 preview 标签，符合 #1069）；全量测试 417 files / 4768 passed / 1 skipped；docs 链接 94 文件 / 652 相对链接 / 坏链 0；代码文档路径 2711 文件 / 212 引用；virtual-mesh 行覆盖 66.2（12/13 文件、语句 62.1 / 分支 38.9 / 函数 63.0）
GitHub CI run 49831762249（提交 99ff33aaf，审核修复前）结果：质量门禁 pass（4m9s）/ 编辑器 lint+类型 pass / 编辑器 e2e pass / 版本号与部署门禁 pass / 组装站点 pass / PR 预览 skipped；全量测试 417 files / 4768 passed / 1 skipped；docs 链接 94/652/0；代码文档路径 2711 文件 / 210 引用；全局 coverage-summary 语句 64.72% / 分支 54.41% / 函数 59.71% / 行 65.76%（run 49839032698 复测分支 54.43%、行 65.77%，±0.1pp 摆动；汇总取一位小数均为 64.7 / 54.4 / 59.7 / 65.8）
命令：npm run types:packages                     结果：通过（25 个包 types 全部成功 + webgpu-examples + feng3d-examples tsc 0 error；CI run 49839032698 同通过）
命令：npm run lint:ci                            结果：本地 Windows 下 prelint:ci 的既有宿主门禁 check-editor-project-build.mjs 计时波动失败（15/16：npm run slow 启动 >600 ms 时 lines=0，与本次改动无关）；完整 eslint 命令直接运行 0 error / 0 warning；CI run 49839032698 质量门禁（含 lint/类型/全量测试覆盖率/文档引用/许可等）通过
命令：npm run lint:examples                      结果：通过（prelint:examples 242 页面/242 入口通过；eslint --max-warnings 0 0 error）
命令：node scripts/check-docs-links.mjs          结果：通过（CI run 49839032698 / 49831762249：94 个文件、652 条相对链接、坏链 0）
命令：node scripts/check-license-compliance.mjs  结果：通过（99 项判据失败 0；商标禁用词 0 命中；本地绝对路径 0 命中；无二进制/大资产；CI run 49839032698 同通过）
命令：node scripts/check-doc-refs-in-code.mjs    结果：通过（CI 权威口径：run 49831762249 为 2711 个文件 / 210 处引用、run 49839032698 为 2711 个文件 / 212 处引用，全部可解析；本地工作树含临时目录计数略高（本次复核 2734/218，随临时文件变动），非权威、不混写）
命令：npx vitest run packages/virtual-mesh/test  结果：3 files / 15 tests passed（含 #1056 运行时加载统计/fetchAsset 注入 3 项；可选；不阻塞 M1；完整单测/边缘覆盖留 M2 #1065）
命令：node scripts/bench-virtual-mesh.mjs …      结果：RESULT: PASS (38/38 checks)
浏览器 Console / WebGPU validation errors：0 / 0（仅 powerPreference ignored warning ×6）

#1076 预览资产修复本地验证（提交前；Node 22.24.0 / Chrome 159.0.8154.60 headless / WebGPU nvidia ampere / 1440×840 DPR=1）：
命令：npm run lint:ci                            结果：通过（exit 0；prelint:ci 全部通过 + eslint 0 error / 0 warning；含 check-license 99 项失败 0。注：本会话 Windows 沙箱下 esbuild 子进程写系统 TEMP 被拒，需将 TEMP/TMP 指向工作区 tmp 后运行；CI Linux 无此限制）
命令：npm run types:packages                     结果：通过（25 个包 types 全部成功 + webgpu-examples + feng3d-examples tsc 0 error）
命令：npm run lint:examples                      结果：通过（prelint:examples 242 页面/242 入口通过；eslint --max-warnings 0 0 error）
命令：node scripts/check-docs-links.mjs          结果：通过（96 个文件、661 条相对链接、坏链 0）
命令：npm run check:license                      结果：通过（99 项判据失败 0；商标 0 命中；本地绝对路径 0 命中；VM 资产扫描 30 文件 0 二进制/大资产；示例预览资产 citadel_128.vgm 2.36 MiB 不在 ASSET_SCAN_PATHS 内，不触发 512KB/二进制门禁，门禁规则未放宽）
命令：node scripts/check-doc-refs-in-code.mjs    结果：通过（本地工作树含 tmp/public 临时文件时为 3255 文件 / 214 处引用；CI 干净口径以 PR 检查为准）
命令：npx vitest run packages/virtual-mesh/test scripts/test/previewSite.spec.ts 结果：4 files / 29 tests passed
命令：vite build（packages/feng3d/examples）+ node scripts/preview-site.mjs  结果：通过（public/virtual-mesh/citadel_128.vgm 2,470,327 B sha256 7c937be1…e12646；public/virtual-mesh/manifest.json = {"version":1,"assets":["citadel_128.vgm"]}；模拟 preview/pr-1076/engine/src/renderer/VirtualMeshMetricsDemo.html 目标产物存在）
headless Chrome 场景验证（dev 3017 + 模拟预览子路径 3018）：
  - 默认（无完整资产，dev 与模拟 PR 预览子路径均测）：资产清单只含 citadel_128.vgm → 直接 200 加载 citadel_128.vgm（manifest.json + citadel_128.vgm 两次 200，零 404 响应）；isReady=true / isFallback=false；HUD 源三角形 196,608 / 总簇 3,520 / LOD 10 / 页 200 / 组 405；GPU 选中簇 1,169 / 绘制三角形 136,493 / 剔除率 66.79%；CPU 参考校验 PASS（missing=0 extra=0 parentChildConflicts=0）；调试视图 LOD/簇色与簇/LOD 统计开关切换正常；console/page/validation error 均 0；提示「在线预览使用轻量资产；完整 10M+ 请放置 citadel_1024.vgm 或用 ?asset=」可见
  - 清单不可用回退：拦截 manifest 请求 → 探测 citadel_1024.vgm（404）→ 自动回退 citadel_128.vgm（200），isReady=true / isFallback=false（非 Cube 回退）
  - ?asset=/virtual-mesh/citadel_128.vgm：直接加载指定资产，source=asset-param，不请求默认完整资产
  - ?asset=https://example.com/x.vgm：跨源拒绝且未发起跨源请求，提示参数无效并以默认链加载预览资产
  - ?asset=/virtual-mesh/__missing__.vgm（dev）与 ?asset=../../virtual-mesh/citadel_1024.vgm（模拟预览子路径）：404 后回退预览资产（非 Cube 回退），提示含失败原因与轻量资产说明
  - 拦截全部 .vgm（模拟预览轻量资产也失败）：isFallback=true，回退 CubeGeometry 现有网格路径并显示明确 banner；?no-webgpu=1 走 WebGPU 不可用提示回退
  - 本地临时放置完整 citadel_1024.vgm（测后删除）：manifest 列出 citadel_1024.vgm + citadel_128.vgm；默认与 ?asset=../../virtual-mesh/citadel_1024.vgm 均加载完整资产（154,191,370 B，sha256 a3c73822…ddd746，源三角形 12,582,912，选中簇 21,106，绘制三角形 2,209,710，剔除率 90.68%，CPU 校验 PASS，console/page/validation error 0）
PR #1078 CI（提交 fe68d5e75）：质量门禁 pass（4m26s）/ 编辑器 lint+类型 pass（47s）/ 编辑器浏览器 e2e pass（3m47s）/ 版本号与部署门禁 pass（35s）/ 组装站点 pass（50s）/ PR 预览 skipped（Draft 且无 preview 标签，符合 #1069）
```

## 10. 许可合规与 M2 映射

- **未复用 VM 代码/脚本/着色器/UI**：`VirtualMeshMetricsDemo.*`、`scripts/bench-virtual-mesh.mjs`、`packages/virtual-mesh/test/runtimeLoad.spec.ts`、本文件与 `docs/benchmarks/**` 均为 feng3d 原创（MIT）。仅借鉴 VM 公开指标口径与 bench 设计（nearest-rank percentile、预热+连续 rAF 采样+GPU timestamp+CPU 帧时+池占用；上游 commit `563e2b04…`），未复制代码；已在 `THIRD_PARTY_NOTICES.md`「仅借鉴口径、未复制代码的部分（#1056）」登记。
- **引用 VM 数字与截图**：§6 与图 5 均标注来源（VM 仓库 commit `563e2b04…` / 在线 demo URL / 截图日期 2026-12-16）与口径差异，不暗示上游为 feng3d 背书；未搬运 VM 的 5 个 world 素材/贴图（无 CC0 素材入库）。
- **商标与二进制**：示例页/脚本/文档/截图标题统一「虚拟几何 / micro-LOD / cluster DAG」，无禁用商标字样（`node scripts/check-license-compliance.mjs` 0 命中）；大资产（154 MB `.vgm`）与截图不入库（资产放被 `.gitignore` 的资源目录、截图放 `pr-screenshots` 分支）；`docs/benchmarks/` 仅小文本 JSON/CSV/日志。**#1076 预览轻量资产例外**：`packages/feng3d/examples/resources/virtual-mesh/citadel_128.vgm`（2,470,327 B / 2.36 MiB，sha256 `7c937be174eb659449032be0dd930bdb63c210148eaf7f83332fc12395e12646`，本仓 `#1053` 程序化预设 `citadel --res 128` 生成、非第三方素材）作为示例静态资源随构建发布，在 `.gitignore` 中为单文件显式 `!` 例外（其余 `resources/virtual-mesh/*.vgm` 继续忽略）；许可门禁 `scripts/check-license-compliance.mjs` 的 `ASSET_SCAN_PATHS` 仅覆盖 VM 工具/文档/webgpu spike 目录，不含 `packages/feng3d/examples/resources`，因此该示例预览资产不触发二进制/512 KB 扫描失败（门禁脚本无需放宽规则，`npm run check:license` 仍通过）；文案中不出现本地绝对路径。
- **M2 映射**：流式/HTTP Range/Worker/页淘汰/feedback → **#1059**；压缩与带宽 → **#1060**；Hi-Z/逐三角形剔除/Vis Buffer/延迟材质/阴影/后处理/移动端 → **#1061**；编辑器 → **#1062**；跨 GPU/浏览器/平台与 CI 性能/视觉基线/工程化 → **#1063**；发布与文档站 → **#1064**；完整单元测试与边缘情况覆盖 → **#1065**。
- **2026-12-16 审核修复（B-1/B-2/B-3 + 第 2 轮措辞/元数据修正 + 非阻断建议）**：仅统一图 5 并排口径（同机同浏览器/后端/分辨率，不同场景/资产/口径，不可直接比较；并排图 v2 修正图内标签）、按「保留现有采样并修正元数据」更新指标 JSON `meta`/`environment`/`protocol`（`gitHeadAtRun=74bb1efa`、`workingTreeDirtyAtRun=true`、`measuredCodeCommit=ec2d00fe9`；如实记录 `ec2d00fe9..1b58b37b0` 共 6 个文件=4 文档/测试 + JSON 元数据 + bench 脚本仅元数据/CLI/protocol 文案，采样与测量逻辑未变；`deviceMemoryGb=32` 注明为 `navigator.deviceMemory` 浏览器上限口径，系统物理内存 48 GB）、补全 GPU timestamp（VM Shade pass、有效样本 n=298–300/300、空值原因、静态 N/A 为未插桩非 timestamp-query 不可用）、环境 OS build/GPU 型号（adapter.info 限制）、Cache Storage 仅省 fetch 部分说明，并按 CI run 49831762249 / 49839032698 修正文档引用数字（652 链接 / 2711 文件 / 210→212 引用 / 417 files / 4768 passed / 1 skipped；分支 54.41% 引用 run 49831762249，新 head 复测 54.43%、±0.1pp 摆动、汇总 54.4）；**未重跑采样、未改运行时/示例/采集测量逻辑**。
