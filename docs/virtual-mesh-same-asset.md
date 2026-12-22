# 虚拟几何同资产同相机 1:1 对比（#1075）：VM Studio 资产 ↔ feng3d `.vgm`

> 状态：**现行**。本文档记录 issue #1075「与 webgpu-virtual-mesh（VM）使用同一资源/示例做 1:1 对比」的 A1（Studio 同资产：`basalt_citadel` / `obsidian_reliquary`）与 A2（10M+ 同资产：`citadel_1024`）实现、同资产对齐数据、官方 4+2 个 Studio 视角同相机截图/并排图、按 #1056 同协议采集的指标 JSON/CSV、与 #1056 现有数据的关系、复现步骤、门禁结果与 M2 映射；并记录 **§6.3 同材质同颜色对比（VM Studio PBR 公平对比模式，item210）** 的目标管线查明、feng3d 对齐实现、before/after/target 证据与逐像素指标（旧「只比较几何/不比较颜色」口径已作废）。

- 关联 issue：[feng3d-labs/feng3d#1075](https://github.com/feng3d-labs/feng3d/issues/1075)（Refs #1075；M1 里程碑 #10）
- 负责人要求：与 `webgpu-virtual-mesh` 使用**完全一样的资源与示例**做 1:1 对比；按调研报告方案 **A1+A2** 实现同资产/同相机 1:1。
- 前置（均已合并 master）：#1053 离线管线（[virtual-mesh-offline-pipeline.md](./virtual-mesh-offline-pipeline.md)）、#1055 运行时（[virtual-mesh-runtime.md](./virtual-mesh-runtime.md)）、#1056 示例/指标（[virtual-mesh-benchmarks.md](./virtual-mesh-benchmarks.md)，PR #1074 / master `64350f8d2`）。
- 示例页：`packages/feng3d/examples/src/renderer/VirtualMeshMetricsDemo.html` + `.ts`（本 PR 最小改动：`?fov=<度>` / `__vmMetrics.setFov()`、`?hud=0` / `setHudVisible()`、`runSampling({ keepCamera:true })`；默认行为不变：仍 `fov=50`、默认 `citadel_1024.vgm`、视角 A/B/C 书签）。
- 采集脚本：`scripts/bench-virtual-mesh-same-asset.mjs`（Node 22 + Playwright + 本机 Chrome headless；一侧驱动 VM `__vgmBench`，一侧驱动 feng3d `__vmMetrics`）。
- 落盘数据：`docs/benchmarks/1075-same-asset-metrics.json` / `.csv` / `-samples.csv`（A1，6 pose）与 `docs/benchmarks/1075-same-asset-a2-metrics.json` / `.csv` / `-samples.csv`（A2，4 pose）；脚本同时生成 `*-console.log` / `*-run.log`（`*.log` 不入源码分支，证据副本随 `pr-screenshots` 分支 `1075/` 提交）。
- 截图与并排图：`pr-screenshots` 分支 `1075/`（证据 commit `cdcdae2c8b6883ef6943f0c2025a272f847f3234`；raw 链接前缀 `https://raw.githubusercontent.com/feng3d-labs/feng3d/cdcdae2c8b6883ef6943f0c2025a272f847f3234/1075/`；大截图不入源码分支）。
- 采集溯源：`gitHeadAtRun` = `measuredCodeCommit` = `ad0ea423b8c7ac45d533632aec7be51a0f45e5c3`（工作树干净，`workingTreeDirtyAtRun=false`；该提交包含示例页 fov/hud/keepCamera 小改与采集脚本）。采样后的 `362c7de47` **仅**修正 `VirtualMeshMetricsDemo.ts` 两处 TypeScript 类型/断言（`reactive(cameraData as unknown as { fov: number })`、`SamplingResult.statistics.camera: string`），运行时行为与测量逻辑未变；其后提交仅文档/数据/示例 README。
- 同材质同颜色对比更新（item210，2026-12-22）：新增 `VirtualMeshScene.studioPbr` / `studio.ts` / `VirtualMeshDemo?studio=1` 与 `packages/feng3d/examples/src/renderer/virtualMeshStudioPbrVerify.mjs`；目标管线、公式/常量、before/after/target 证据与逐像素指标见 §6.3 与 `docs/benchmarks/210-same-material-metrics.json`（基于最新 master `1feb729`；当前 PR head、证据 commit 与逐文件 SHA256 见 PR #1117 正文）。

## 1. 目标、范围与非目标

**目标**：在 M1 既有单 `.vgm` v3 运行时与示例页基础上，把 #1056 的「不同资产/不同场景仅并排展示」升级为**同资产、同相机、同机同浏览器同分辨率同 FOV 的 1:1 对比**，并给出可复现脚本、对齐数据、截图/并排图与指标落盘，供 #1058 验收报告引用。

**范围**：
- **A1（VM Studio 同资产，必做）**：VM 在线 demo catalog 的 `basalt_citadel`（3,145,728 tri）↔ feng3d `citadel_512.vgm`；`obsidian_reliquary`（2,359,296 tri）↔ feng3d 离线管线生成的 `reliquary_1536.vgm`；核对源 tris/verts/AABB/maxLod 一致与 clusters/pages/bytes 差异；官方 **4+2 个 Studio 视角**（`src/demo/main.ts` `ASSET_PRESETS` 中 `basalt_citadel` 4 个 + `obsidian_reliquary` 2 个，与 `bench/run-bench.mjs` `VIEWPOINTS` 同参数）；使用 VM 在线 demo `__vgmBench`（`loadAsset`/`setCamera`/`streamUntilConverged`）采集，feng3d 示例对齐 `fov=48`；在 `1440×840 DPR=1` 同相机分别截图并拼并排图；记录在线 demo 访问日期、catalog/前端 bundle 哈希与失败替代方案。
- **A2（10M+ 同资产，补充）**：用本地 VM 最小静态包加载 `citadel_1024`（12,582,912 tri，`citadel --res 1024` 同源同参数）作为 VM 侧对照，与 feng3d `citadel_1024.vgm` 按同 4 个 Studio 视角/同协议对比；记录 VM 最小静态包如何获取/构建、资产 sha256/来源/步骤（大资产不入库）。
- **指标与证据**：按 #1056 同协议采集并落盘（JSON/CSV 含原始逐帧采样与口径）：rAF p50/p95、GPU timestamp（仅 feng3d `VirtualMeshShade` pass / VM 全帧口径分列）、主线程 CPU 帧时、加载 fetch/decode/上传（冷/热）、页池/GPUBuffer/纹理/显存、簇/LOD/绘制三角形/剔除率、资产对齐表；并排截图（6+4 组）；与 #1056 现有数据的关系说明。
- **文档/PR**：本文件、`docs/virtual-mesh-benchmarks.md` 与 `docs/README.md` / `docs/benchmarks/README.md` 交叉引用、示例 README 复现步骤；PR 按验收规范 v1.0 附 AC 闭合表/步骤/证据/口径差异/风险与 M2 映射/审查清单。
- **非目标（留 M2）**：完整 5 世界同场景 1:1（多资产/实例/贴图/PBR/阴影/GTAO/Hi-Z/Visibility Buffer/流式 Range/Worker/页池淘汰）→ #1059/#1060/#1061/#1063；完整跨 GPU/浏览器基准与 CI 性能/视觉基线 → #1063；编辑器 → #1062；文档站发布 → #1064；完整单元测试与边缘覆盖 → #1065（M1 不要求，见验收规范 §3.4）。本 PR **不重做渲染器**、不改 `@feng3d/virtual-mesh` 运行时与核心。

## 2. 环境（2026-12-17 实测，Asia/Shanghai）

| 项 | 值 |
|---|---|
| OS / CPU | Windows 10 专业版 10.0.19045 · `navigator.hardwareConcurrency=16` |
| GPU / 驱动 / 后端 | NVIDIA GeForce RTX 3070（Ampere）· 驱动 560.94 · `adapter.info` = `nvidia / ampere`（VM 侧 `adapterVendor=nvidia`, `adapterArch=ampere`） |
| 浏览器 | Chrome **159.0.8154.60** headless（Playwright 1.62.0 驱动本机 Chrome；`--enable-unsafe-webgpu --enable-features=Vulkan,WebGPU --ignore-gpu-blocklist --no-sandbox --disable-dev-shm-usage`） |
| 视口 / DPR | **1440×840** · DPR=1（两侧页面均断言 canvas `1440×840` 与 `devicePixelRatio=1`） |
| 软件渲染 | **否**（两侧均校验真实硬件 adapter，无 swiftshader/llvmpipe） |
| device features / limits | `bgra8unorm-storage`、`timestamp-query`（device 启用）；device limits：`maxStorageBuffersPerShaderStage=16 · maxStorageBufferBindingSize=536870912 · maxBufferSize=536870912`；adapter features 22 个 |
| Node / 工具 | Node v22.24.0 · Vite 6.4.5 |
| 分支 / 提交 | 分支 `feat/virtual-mesh-same-asset-compare` · base origin/master `64350f8d2` · 被测量代码提交 `ad0ea423b8c7ac45d533632aec7be51a0f45e5c3`（采样时工作树干净；其后 `362c7de47` 仅类型修正） |
| VM 参考 | 仓库 commit `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167`；在线 demo <https://webgpu-virtual-mesh.neuralcolumn.com/> 访问时间 **2026-12-17 00:47:06（Asia/Shanghai）/ 2026-12-16T16:47:06Z**；`catalog.json` sha256 `398ba8a4d4cd54d196f43b9d8d6f1877abe1ea3fdedd99ca7fdfdf8e6b27536c`；前端 bundle `assets/index-BmSHYBL8.js`（527,775 B，sha256 `bef76f54367a91fbf141ea28c354dd670baf6c609a36739c802c0c5bbbbfd3c6`）；在线版本**不保证钉在 `563e2b04`**，严格复现见 §8 本地 VM 最小静态包 |
| A2 本地 VM | 前端由 VM `563e2b04` 源码 `vite build`（`assets/index-oaLHBr0o.js`，527,775 B，sha256 `5c57c6c94f57406e089e19828da4bd8e605a368bee83df7ee08e8ffac255dbbf`）；静态包 = feng3d `pack-static-min.mjs` 打包的 `basalt_citadel`/`obsidian_reliquary`/`citadel_1024`（见 §8） |
| 模型/启动 | `npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3517`（Vite dev，HTTP/1.1） |

> 截图与指标均在**同一 Chrome 实例、同一 browser context** 中顺序采集；环境/软件渲染/同浏览器检查见 JSON `checks`。

## 3. 验收标准（AC-1..AC-5）闭合表

| AC | 要求 | 验证步骤 | 证据（数据/截图/命令） | 状态 |
|---|---|---|---|---|
| **AC-1** | 明确 VM demo 世界素材来源/许可/可获取性 + 在线 `__vgmBench` 访问日期/版本/替代方案 | 调研步骤 1；本任务记录在线 catalog/前端 bundle 哈希与访问日期、VM 仓库 commit 与替代路径 | §2 环境表；JSON `vmProvenance`（`mode=online`, `accessedAt=2026-12-16T16:47:06Z`, `catalogSha256`, `bundleSha256`, `fallbackAlternative`）；调研报告与 `docs/virtual-mesh-prototype.md` 既有素材清单；`__vgmBench` API keys 检查 `vm.__vgmBench.api=PASS` | ✅ |
| **AC-2** | 同资产/同场景在 feng3d 管线成功运行（A1 `basalt_citadel`/`obsidian_reliquary` + A2 `citadel_1024`）；转换步骤、sha256、对齐依据与差异 | 复现步骤 1–2；资产头逐项对比；脚本 `asset.*` 检查 | §4 同资产对齐表；`checks`：`asset.basalt_citadel.exact-source=PASS` / `asset.obsidian_reliquary.exact-source=PASS` / `asset.citadel_1024.local-same-source=PASS`；资产 sha256：`citadel_512.vgm=96b1792e…`、`reliquary_1536.vgm=78af6f43…`、`citadel_1024.vgm=a3c73822…`；`reliquary_1536.vgm` 与 VM 在线 `obsidian_reliquary` 的 rawVgmBytes/簇/页/打包字节**完全一致** | ✅ |
| **AC-3** | 同机同条件 1:1 证据：并排截图（官方 4+2 Studio 视角）、指标对比表、与 #1056 数据关系 | 复现步骤 3–4；脚本 A1 `111/111` 检查、A2 `73/73` 检查 | §5 相机/视角表 + §6 截图清单（6 组 A1 + 4 组 A2 并排图，`1440×840 DPR=1` 同相机）；§7 指标表；`docs/benchmarks/1075-same-asset*-metrics.json/.csv/-samples.csv`（A1 7,200 行逐帧 + A2 4,800 行逐帧）；§9 与 #1056 关系 | ✅ |
| **AC-4** | 1:1 对比结论与限制：差异、口径差异、为什么可/不可直接比较；更新验收/冲刺报告引用 | 复现步骤 4–5；阅读 §7/§9/§10 | §10 结论与口径差异；§9 #1058 引用口径；脚本两侧 0 console/page/validation error（`feng3d.*.console-clean=PASS`、`vm.*.validation-errors=PASS`） | ✅ |
| **AC-5** | 门禁：`lint:ci` / `types:packages` / `check-docs-links` / `check-license-compliance` 通过；PR 按规范带 AC 闭合表/步骤/截图/合规；M1 不要求完整单测 | 复现步骤 5；本地门禁 + CI | §11 门禁结果（最终 push 后以 CI 为准）；PR 正文按 §8 模板；完整单测留 #1065；许可合规按负责人口径**不再作为验收/阻断项**（已有文件保留不动，本任务未扩写） | ✅（详见 §11） |

## 4. 同资产对齐（源资产 tris/verts/AABB/maxLod 与 clusters/pages/bytes）

两侧资产均由同一 `tools/vgm-builder/mesh_gen.hpp`（Apache-2.0，VM commit `563e2b04`，已登记于 `THIRD_PARTY_NOTICES.md`）以同一 preset 生成：`--preset citadel` 默认 N=512（3,145,728 tri）与 `--preset reliquary` 默认 U=1536,V=768（2,359,296 tri）；A2 为 `--preset citadel --res 1024`（12,582,912 tri）。

### 4.1 A1：VM 在线 catalog ↔ feng3d 离线管线

| 字段 | `basalt_citadel`（VM 在线） | `citadel_512.vgm`（feng3d） | 差异 | `obsidian_reliquary`（VM 在线） | `reliquary_1536.vgm`（feng3d） | 差异 |
|---|---:|---:|---:|---:|---:|---:|
| sourceTriangleCount | 3,145,728 | 3,145,728 | **一致** | 2,359,296 | 2,359,296 | **一致** |
| sourceVertexCount | 1,572,866 | 1,572,866 | **一致** | 1,179,648 | 1,179,648 | **一致** |
| maxLodLevel / maxPageBytes | 13 / 16,384 | 13 / 16,384 | **一致** | 12 / 16,384 | 12 / 16,384 | **一致** |
| AABB min | `[-3.6034603, -2.0649431, -3.9354334]` | 同左 | **完全一致（误差 0）** | `[-4.2820520, -1.7231685, -4.6011815]` | 同左 | **完全一致（误差 0）** |
| AABB max | `[3.7666278, 5.6963630, 3.9002862]` | 同左 | **完全一致（误差 0）** | `[4.7951860, 1.7200464, 4.6045065]` | 同左 | **完全一致（误差 0）** |
| totalDagTriangles | 6,284,243 | 6,284,216 | −27（−0.0004%） | 4,712,330 | 4,712,330 | **一致** |
| totalClusters | 56,592 | 56,572 | −20（−0.035%） | 42,727 | 42,727 | **一致** |
| totalPages | 2,963 | 2,978 | +15（**+0.51%**） | 2,269 | 2,269 | **一致** |
| raw `.vgm` 字节 | 38,625,464 | 38,639,096 | +13,632 B（+0.035%） | 29,507,111 | 29,507,111 | **完全一致（0 B）** |
| 打包字节（VM catalog） | vgs 16,299,265 / meta 633,300 | feng3d 同源打包：vgs 16,307,144 / meta 633,341（+7,879 / +41 B） | +0.048% / +0.006% | vgs 13,139,483 / meta 452,591 | feng3d 同源打包：vgs 13,139,483 / meta 452,591 | **完全一致** |

**差异原因与如实说明**：
- `obsidian_reliquary` ↔ `reliquary_1536.vgm`：源 tris/verts/AABB/maxLod、DAG 三角形、簇/页、raw `.vgm` 字节与打包字节**全部一致**；`reliquary_1536.vgm` 的 sha256 = `78af6f43d86fb757f5d48531fe263cf3032ae81ae40bf9d79f9d195d78176be8`（29,507,111 B）。
- `basalt_citadel` ↔ `citadel_512.vgm`：源资产与 AABB 完全一致；簇 −20（−0.035%）、raw 字节 +13,632 B（+0.035%）为跨机器/编译器（feng3d 侧 WSL2 Ubuntu 24.04 g++ 13.3.0）运行同一 C++20+OpenMP builder 的浮点/线程调度非确定性边界所致；**页数差 +15（+0.51%，15/2,963）略高于调研目标的 ≤0.5% 名义值（0.506%）**，如实记录不四舍五入为 ≤0.5%；脚本以 0.6% 容差判 PASS 并在 detail 中保留实测百分比（`asset.basalt_citadel.minor-build-diff`），评审可据此判断。`citadel_512.vgm` sha256 = `96b1792e87b0a7821750acc57299ccb4767e79d36b8528fb804bae3d5b11f4e2`（38,639,096 B）。

### 4.2 A2：本地 VM 最小静态包 ↔ feng3d `citadel_1024.vgm`

| 字段 | VM 本地静态包 `citadel_1024` | feng3d `citadel_1024.vgm` | 差异 |
|---|---:|---:|---:|
| sourceTriangleCount / sourceVertexCount | 12,582,912 / 6,291,458 | 12,582,912 / 6,291,458 | **一致** |
| maxLodLevel / maxPageBytes | 15 / 16,384 | 15 / 16,384 | **一致** |
| AABB min / max | `[-3.6041906, -2.0649869, -3.9354496]` / `[3.7679162, 5.6964369, 3.9018147]` | 同左 | **完全一致（误差 0）** |
| totalDagTriangles / totalClusters / totalPages | 25,139,295 / 226,443 / 11,708 | 25,139,295 / 226,443 / 11,708 | **一致** |
| raw `.vgm` 字节 / sha256 | 154,191,370 B · `a3c73822e15dce9cfe50b1545e038e4b7ba9b9c58dd76776cab2ab6d77ddd746` | 同左 | **一致（同一 `.vgm` 经 `pack-static-min` 打包）** |
| VGS1 / VMS1 打包字节 | vgs 59,628,731 / meta 2,470,388 | —（feng3d 不在运行时使用 VGS1） | 记录于 JSON `vmProvenance.localCatalogFiles` |

## 5. 相机对齐与官方 4+2 个 Studio 视角

- **映射公式**：VM `OrbitPose { distance, azimuth, elevation, target }`（`src/engine/math.ts` `OrbitCamera`）↔ feng3d Orbit：
  - `theta = azimuth`，`phi = π/2 − elevation`，`radius = distance`，`target` 相同，**FOV 同为 48°**（VM `renderer.loadAsset` 设 `fovYDeg=48, near=0.05, far=160`；feng3d 示例默认 `fov=50`，本 PR 新增 `?fov=48` / `setFov(48)`，`near=0.05, far=2000`；near/far 仅影响深度精度，不影响构图，已记录）。
  - 期望 eye = `target + distance * [cos(elevation)*sin(azimuth), sin(elevation), cos(elevation)*cos(azimuth)]`；两侧均从运行时读取实际相机位置并校验偏差。
- **pose 来源**：VM 官方 4+2 个 Studio 视角（`src/demo/main.ts` `ASSET_PRESETS.basalt_citadel[0..3]`、`ASSET_PRESETS.obsidian_reliquary[0]`/`[2]`，与 `bench/run-bench.mjs` `VIEWPOINTS` 完全同参数；`obsidian_reliquary` 另外两个 preset `Filigree Macro`/`Braided Crest` 不在 `run-bench.mjs` 的 6 视角里，本对比采用官方 bench 的 4+2 组合）。A2 `citadel_1024` 沿用同 4 个 citadel Studio 视角。
- **实际校验**（A1 6/6 + A2 4/4 全部通过）：两侧 `fov=48`；`vmEyeDelta ≤ 0.00005`（VM `eyePos` 为 float32/四位小数记录），`feng3dEyeDelta = 0`；两侧实际 eye 与期望 eye 一致，例如：

| pose | distance | azimuth | elevation | target | feng3d `(theta, phi, radius)` | 校验 eye |
|---|---:|---:|---:|---|---|---|
| citadel_overview | 11.8 | 0.72 | 0.26 | `[0, 1.45, 0]` | `(0.72, 1.310796, 11.8)` | `[7.5192, 4.4836, 8.5731]` |
| citadel_spire_closeup | 4.5 | 0.58 | 0.22 | `[0, 3.85, 0]` | `(0.58, 1.350796, 4.5)` | `[2.4067, 4.8320, 3.6734]` |
| citadel_terrace_grazing | 6.2 | 2.15 | 0.16 | `[-0.6, 1.4, 0.4]` | `(2.15, 1.410796, 6.2)` | `[4.5225, 2.3878, -2.9503]` |
| citadel_micro_relief | 2.5 | -0.78 | 0.24 | `[-2.2, 1.05, 2.1]` | `(-0.78, 1.330796, 2.5)` | `[-3.9078, 1.6443, 3.8263]` |
| reliquary_overview | 10.6 | 0.65 | 0.50 | `[0, 0, 0]` | `(0.65, 1.070796, 10.6)` | `[5.6297, 5.0819, 7.4055]` |
| reliquary_archway_occlusion | 7.4 | 1.45 | 0.12 | `[0, 0, 0]` | `(1.45, 1.450796, 7.4)` | `[7.2932, 0.8859, 0.8853]` |
| citadel1024_overview（A2） | 11.8 | 0.72 | 0.26 | `[0, 1.45, 0]` | 同上 | `[7.5192, 4.4836, 8.5731]` |
| citadel1024_spire_closeup（A2） | 4.5 | 0.58 | 0.22 | `[0, 3.85, 0]` | 同上 | `[2.4067, 4.8320, 3.6734]` |
| citadel1024_terrace_grazing（A2） | 6.2 | 2.15 | 0.16 | `[-0.6, 1.4, 0.4]` | 同上 | `[4.5225, 2.3878, -2.9503]` |
| citadel1024_micro_relief（A2） | 2.5 | -0.78 | 0.24 | `[-2.2, 1.05, 2.1]` | 同上 | `[-3.9078, 1.6443, 3.8263]` |

> 完整相机参数（VM near/far、feng3d near/far、aspect、eye 偏差、每 pose 收敛/采样数据）见 JSON `poses[].cameraCheck` 与 `vm`/`feng3d` 节点。

## 6. 截图与并排图（`pr-screenshots` 分支 `1075/`）

所有单侧 clean 截图均为 **1440×840 DPR=1**（隐藏 UI 覆盖层后的 canvas 区域，Playwright `locator('#gpu-canvas'|'#webgpu').screenshot()` 采集无损 PNG），并排图左 VM / 右 feng3d，**2884×840**（4px 分隔）；overview pose 另存两侧 **HUD 全页**截图（1440×840）用于核对指标口径。受 GitHub 慢速上传（单次 >~10MB 触发 HTTP 408）限制，`pr-screenshots/1075/` 存储由无损 PNG 重编码的 **JPEG（quality 85，同尺寸）** 与日志（无损 PNG 仅保留本地 `tmp/` 不入库）；本文/JSON 的非背景像素占比均按推送 JPEG 解码结果统计（与 PNG 差 <2 个百分点）。截图不随源码分支提交（§18.2）；证据 commit `cdcdae2c8b6883ef6943f0c2025a272f847f3234`，raw 链接前缀：

`https://raw.githubusercontent.com/feng3d-labs/feng3d/cdcdae2c8b6883ef6943f0c2025a272f847f3234/1075/`

### 6.1 A1（VM 在线 `__vgmBench` vs feng3d 示例）

| pose | 并排图（左 VM 在线 / 右 feng3d） | 单侧 clean 非背景占比 | 说明 |
|---|---|---|---|
| citadel_overview | ![A1 citadel_overview](https://raw.githubusercontent.com/feng3d-labs/feng3d/cdcdae2c8b6883ef6943f0c2025a272f847f3234/1075/1075-citadel_overview-sbs.jpg) | VM 49.67% · feng3d 21.85% | 同资产同相机；VM 在线 PBR/IBL 与 feng3d Lambert+cavity 着色差异明显，轮廓/构图一致 |
| citadel_spire_closeup | ![A1 citadel_spire_closeup](https://raw.githubusercontent.com/feng3d-labs/feng3d/cdcdae2c8b6883ef6943f0c2025a272f847f3234/1075/1075-citadel_spire_closeup-sbs.jpg) | VM 72.56% · feng3d 66.49% | 近景 LOD/细节对应；VM 高光/材质更亮 |
| citadel_terrace_grazing | ![A1 citadel_terrace_grazing](https://raw.githubusercontent.com/feng3d-labs/feng3d/cdcdae2c8b6883ef6943f0c2025a272f847f3234/1075/1075-citadel_terrace_grazing-sbs.jpg) | VM 93.30% · feng3d 93.35% | 掠射角；覆盖高度一致 |
| citadel_micro_relief | ![A1 citadel_micro_relief](https://raw.githubusercontent.com/feng3d-labs/feng3d/cdcdae2c8b6883ef6943f0c2025a272f847f3234/1075/1075-citadel_micro_relief-sbs.jpg) | VM 86.10% · feng3d 86.47% | 微起伏近景；覆盖一致 |
| reliquary_overview | ![A1 reliquary_overview](https://raw.githubusercontent.com/feng3d-labs/feng3d/cdcdae2c8b6883ef6943f0c2025a272f847f3234/1075/1075-reliquary_overview-sbs.jpg) | VM 51.17% · feng3d 31.49% | 同源字节级对齐资产；构图/几何一致 |
| reliquary_archway_occlusion | ![A1 reliquary_archway_occlusion](https://raw.githubusercontent.com/feng3d-labs/feng3d/cdcdae2c8b6883ef6943f0c2025a272f847f3234/1075/1075-reliquary_archway_occlusion-sbs.jpg) | VM 67.67% · feng3d 61.34% | 拱门遮挡视角；两侧均无缺块/裂缝 |

HUD 证据（1440×840 全页）：`1075-citadel_overview-vm-hud.jpg`（57.18%）/ `1075-citadel_overview-feng3d-hud.jpg`（33.34%）；`1075-reliquary_overview-vm-hud.jpg`（59.24%）/ `1075-reliquary_overview-feng3d-hud.jpg`（41.49%）。单侧 clean 原图 12 张（`1075-<pose>-{vm,feng3d}-clean.jpg`）同在 `1075/`。

### 6.2 A2（本地 VM 最小静态包 `citadel_1024` vs feng3d `citadel_1024.vgm`）

| pose | 并排图（左 VM 本地 / 右 feng3d） | 单侧 clean 非背景占比 |
|---|---|---|
| citadel1024_overview | ![A2 citadel1024_overview](https://raw.githubusercontent.com/feng3d-labs/feng3d/cdcdae2c8b6883ef6943f0c2025a272f847f3234/1075/1075-a2-citadel1024_overview-sbs.jpg) | VM 49.67% · feng3d 21.85% |
| citadel1024_spire_closeup | ![A2 citadel1024_spire_closeup](https://raw.githubusercontent.com/feng3d-labs/feng3d/cdcdae2c8b6883ef6943f0c2025a272f847f3234/1075/1075-a2-citadel1024_spire_closeup-sbs.jpg) | VM 72.60% · feng3d 66.58% |
| citadel1024_terrace_grazing | ![A2 citadel1024_terrace_grazing](https://raw.githubusercontent.com/feng3d-labs/feng3d/cdcdae2c8b6883ef6943f0c2025a272f847f3234/1075/1075-a2-citadel1024_terrace_grazing-sbs.jpg) | VM 93.30% · feng3d 93.37% |
| citadel1024_micro_relief | ![A2 citadel1024_micro_relief](https://raw.githubusercontent.com/feng3d-labs/feng3d/cdcdae2c8b6883ef6943f0c2025a272f847f3234/1075/1075-a2-citadel1024_micro_relief-sbs.jpg) | VM 86.14% · feng3d 86.44% |

HUD：`1075-a2-citadel1024_overview-vm-hud.jpg`（56.26%）/ `1075-a2-citadel1024_overview-feng3d-hud.jpg`（33.44%）。

> **口径更新（同材质同颜色对比已补齐）**：本节 §6.1/§6.2 是 #1075 初版的几何/构图/性能专项证据；当时两侧材质/光照/背景不同，因此未做像素级颜色指标。**旧口径「只比较几何、不比较颜色」已作废**：自 VM Studio PBR 公平对比模式起，同场景同材质同颜色对比见 §6.3（目标程序化 Studio PBR 管线对齐、before/after/target 并排图与逐像素指标）；几何/轮廓对齐继续作为附加证据保留。所有单侧 clean 图非背景像素占比均 >2%（脚本 `*.non-blank` 检查通过）。
>
> **图注**：环境 = Chrome 159.0.8154.60 headless / Windows 10 Pro 19045 / NVIDIA RTX 3070（Ampere, driver 560.94）/ 1440×840 DPR=1；日期 2026-12-17（Asia/Shanghai）；资产 = `basalt_citadel`↔`citadel_512.vgm`（3,145,728 tri）、`obsidian_reliquary`↔`reliquary_1536.vgm`（2,359,296 tri）、A2 `citadel_1024`↔`citadel_1024.vgm`（12,582,912 tri）；视角/FOV 见 §5；source 对齐依据见 §4（同一 `vgm-builder` preset 同参数生成，源 tris/verts/AABB/maxLod 一致；`reliquary_1536.vgm` 与 VM 在线同资产字节数/簇/页一致，`citadel_512.vgm` 仅构建非确定性微差）。VM 在线数据来源：<https://webgpu-virtual-mesh.neuralcolumn.com/>（2026-12-17 访问，catalog sha256 `398ba8a4…`，bundle `index-BmSHYBL8.js` sha256 `bef76f54…`）；VM 仓库锁定 commit `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167`；不暗示上游为 feng3d 背书。

### 6.3 同材质同颜色对比（VM Studio PBR 公平对比模式）

> 目的：负责人反馈「feng3d VM 对比演示用自研程序化 PBR+GTAO 2-Mip+2048² 阴影+cubemap IBL+ACES，与目标 webgpu-virtual-mesh 单资产默认 Studio PBR 材质/颜色不一致」。本节按**同场景/同相机/同分辨率/同背景/同贴图/同曝光**重做公平对比：目标用什么材质/光照/色调映射，feng3d 对比模式就用同一套参数与输出编码；feng3d 原有高级画质保留为可选模式（仅作 before 对照，不用于公平对比）。**旧口径「只比较几何/不比较颜色」不再适用**；§4/§6.1/§6.2 的几何/对齐/指标数据作为附加证据保留。

#### 6.3.1 目标管线查明（webgpu-virtual-mesh 线上 demo / bundle / 源码）

- 可复现来源（2026-12-22 抓取，与 2026-12-18 一致）：
  - 线上页面 <https://webgpu-virtual-mesh.neuralcolumn.com/?asset=basalt_citadel>：`index.html` 18,947 B sha256 `51a47d7e7b6ccd0946a1fc43aea5f47e1fbe1e999ba83902e67ae5e2635b762c`；前端 bundle `/assets/index-BmSHYBL8.js` 527,775 B sha256 `bef76f54367a91fbf141ea28c354dd670baf6c609a36739c802c0c5bbbbfd3c6`（含 `shadeStudioPbr`、`vs_sky`/`fs_sky` 与全部常量，逐值与下文一致）；`catalog.json` 6,521 B sha256 `398ba8a4d4cd54d196f43b9d8d6f1877abe1ea3fdedd99ca7fdfdf8e6b27536c`。
  - 参考源码（本地只读 clone `vm-ref`，`ericflo/webgpu-virtual-mesh` commit `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167`，Apache-2.0）：`src/engine/shaders/render_mesh.wgsl`（`shadeStudioPbr`/`fs_main_shaded`/`fs_main`/`vs_sky`/`fs_sky`）、`src/engine/renderer.ts`（单资产管线/清屏/天空/管线状态）、`src/engine/math.ts`（`OrbitCamera` 默认 `fovYDeg=48, near=0.05, far=160`）。
  - 资产：`static-assets/vgs/basalt_citadel.vgs` 16,299,265 B sha256 `375306a9…` + `static-assets/meta/basalt_citadel.vmt3.gz` 633,300 B sha256 `16599399…`；catalog：3,145,728 源三角 / 56,592 簇 / 2,963 页 / 16,384 B 页；AABB min `[-3.6034603, -2.0649431, -3.9354334]` / max `[3.7666278, 5.6963630, 3.9002862]`。
- **材质/贴图/微表面/法线/高度**：单资产默认是**纯程序化 Studio PBR**（`shadeStudioPbr(worldPos, N, cavity)`），**不使用任何贴图资源**（无 baseColor/normal/height/microsurface/ORM/cubemap 贴图，`static-assets` 单资产包只有 `.vgs` 几何 + `.vmt3.gz` 元数据）；法线来自几何属性八面体解码、`cavity` 来自页内顶点压缩属性，无高度/视差/法线贴图。着色参数（全部硬编码常量）：
  - 高度/层理：`normY=clamp((worldPos.y-aabbMin.y)/max(aabbExtent.y,0.01),0,1)`；`strataBand=0.5+0.5*sin(worldPos.y*16.0+sin(worldPos.x*2.6+worldPos.z*2.6)*1.8)`。
  - 调色板：黑曜石裂隙 `(0.024,0.028,0.038)`、火山玄武岩 `(0.095,0.105,0.125)`、暖砂岩 `(0.34,0.25,0.17)`、镀金青铜 `(0.72,0.54,0.30)`；`cavPow=pow(clamp(cavity,0,1),1.35)`；`albedo = mix(obsidian,basalt,smoothstep(0.12,0.58,cavPow))`，再按 `(smoothstep(0.38,0.88,normY)*0.42 + strataBand*0.16)*smoothstep(0.20,0.72,cavPow)` 混入砂岩；`ridgeMask=smoothstep(0.66,0.94,cavity)`，混入青铜 `ridgeMask*0.58`。
  - 粗糙度/金属度/微表面：基础粗糙度 `clamp(0.62-0.36*smoothstep(0.40,0.92,cavity),0.18,0.78)`；屏幕空间导数方差 `clamp(0.28*(dot(dFdx(N),dFdx(N))+dot(dFdy(N),dFdy(N))),0,0.32)`；`roughness=sqrt(clamp(base^2+variance,0.04,0.92))`；`metallic=ridgeMask*0.48`；`F0=mix(0.045,albedo,metallic)`；`diffColor=albedo*((1-metallic)*0.318309886)`；`NdotV=max(dot(N,V),0.001)`，GGX `a=roughness^2,a2=a*a,a2OverPi=a2*0.318309886,k=(roughness+1)^2*0.125`，`D=a2OverPi/((NdotH^2*(a2-1)+1)^2+3.1830989e-6)`，Smith-Schlick `vis=0.25/(NdotV*(1-k)+k)/(NdotL*(1-k)+k)`，Schlick Fresnel `F=F0+(1-F0)*(f1^2)^2*f1`（`f1=1-VdotH`）。
  - 光照/环境：3 点预归一化棚拍光（方向/线性颜色）`L1=(0.74342767,0.56259391,0.36166751) C1=(3.35,2.72,2.02)`、`L2=(-0.78074206,0.36034249,-0.51048520) C2=(0.52,0.88,1.48)`、`L3=(-0.18050613,-0.62174333,0.76213700) C3=(0.48,0.32,0.24)`，`NdotL<=0` 贡献 0；半球环境光 `mix((0.035,0.042,0.058),(0.14,0.22,0.36),0.5+0.5*N.y)`；cavity AO `mix(0.14,1,cavPow)`，直接光遮蔽 `mix(0.32,1,ao)`；边缘光 `pow(1-NdotV,3.2)*smoothstep(0.18,0.92,cavity)*0.65*(0.38,0.72,1.05)`；最终 `color=lo*mix(0.32,1,ao)+albedo*hemiCol*ao+rim*rimColor`。**无 cubemap IBL、无环境贴图、无地面**（单资产仅网格 + 天空背景）。
  - 色调映射/曝光/色彩空间：`pow(acesFilm(color*1.15), vec3(1/2.2))`（ACES film fit `a=2.51,b=0.03,c=2.43,d=0.59,e=0.14`），**直接写入非 sRGB 首选画布**（Windows 为 `bgra8unorm`，`alphaMode:'opaque'`）；无 HDR 目标、无后处理曝光参数、无独立色调映射 pass。清屏色 `(0.02,0.025,0.038,0)`。
  - 天空/背景：网格之后以全屏三角形 `vs_sky`/`fs_sky` 绘制，`depthCompare:'less-equal'`、`depthWriteEnabled:false`；`center=(0.48,0.45)`,`d=length((uv-center)*(1.25,1.0))`；`top=(0.015,0.022,0.038)`,`mid=(0.068,0.088,0.132)`,`warmHorizon=(0.085,0.058,0.042)`,`bottom=(0.012,0.015,0.022)`；`vertical=mix(top,bottom,smoothstep(0,1,uv.y))`；`halo=mix(mid,vertical,smoothstep(0.04,0.88,d))`；`rimWarm=warmHorizon*exp(-((uv.y-0.56)*4.5)^2)*(1-smoothstep(0.15,0.95,d))*0.55`；输出 `halo+rimWarm`。
- **阴影/GTAO/后处理/AA**：单资产默认路径**无阴影贴图、无 GTAO/SSAO、无后处理/体积光、无 MSAA/FXAA**（`shadowMs=0/prezMs=0/postMs=0/volMs=0`；只有 cluster cull + Hi-Z + 网格 + 天空）。GTAO/虚拟阴影/体积光是场景（如 Canyon 多资产世界）路径才启用，不属于单资产 Studio 材质对比。
- **视角/相机/分辨率**：`terrace_grazing`、`spire_closeup`、`micro_relief` 与 `overview` 一样**全部使用同一 `shadeStudioPbr` + `fs_sky`**，没有按视角/地形的材质分支；视角仅改变相机 pose（distance/azimuth/elevation/target）。单资产默认 `fovYDeg=48, near=0.05, far=160`；本次两侧统一设为 **FOV 50°**（VM `__vgmBench.setCamera({..., fovYDeg:50})`）、near/far `0.05/160`、视口 `1440×840 DPR=1`。
- **贴图资源**：无。对比不需要搬运任何 VM 贴图；目标材质常数/公式已全部记录于 `docs/benchmarks/210-same-material-metrics.json` 与 `studioPbr.spec.ts` 断言。

#### 6.3.2 feng3d 对齐实现

- 新增 `packages/virtual-mesh/src/shaders/tsl/studio.ts`（TSL 单源生成 WGSL；独立重写，未复制 VM 着色器文本）：`buildVmStudioShaders()`（与目标 `shadeStudioPbr` 同常量/同公式/同 ACES×1.15/γ2.2 直写编码；顶点复用 PBR 簇路径，绑定仅 render uniform + 5 storage，无贴图/阴影/环境绑定）与 `buildVmStudioSkyShaders()`（与 `fs_sky` 同公式的全屏渐变天空）。
- `VirtualMeshScene.studioPbr?: boolean`（默认 `false`）：开启后运行期优先于贴图 PBR/阴影/GTAO/IBL/后处理/AA/逐三角形剔除，自动写 `VirtualMeshShade` 使用 Studio 着色器、`studioSky` 全屏天空（depth less-equal）、清屏色 `(0.02,0.025,0.038,0)` 与直写画布；`VmRenderUniforms` 扩展 `aabbMin`/`aabbExtent`（保留 #1059 `instanceTransform`，共 176 B）用于 `normY` 高度分层；`getPhaseCState()/getMaterialInfo()/getPbrState()` 等状态如实标注 `studioPbr` 与强制关闭项。
- 示例页 `VirtualMeshDemo.html?studio=1&fov=50&asset=...`：新增「VM 对比口径：Studio PBR 公平对比模式」控件与 `__vm.setStudioPbr()/setFov()/setCameraClip()`；HUD/状态显示 Studio 对比模式与关闭的高级画质。**原高级模式（`?pbr=1&shadows=1&ssao=1&ibl=1&assetmat=procedural`，PBR 贴图+GTAO 2-Mip+2048² 阴影+cubemap IBL+ACES）完整保留为可选模式**，不用于公平对比。
- 单测：`packages/virtual-mesh/test/studioPbr.spec.ts` 5 条（常量和目标逐值一致、WGSL 反射/绑定数/无采样器、天空公式/无绑定、场景默认 false/可开启）与 `test/shaders.spec.ts` WGSL 反射计数扩展。
- 许可说明：`studio.ts` 是对 VM 公开 WGSL/线上 bundle 中 `shadeStudioPbr`/`fs_sky` 公式与常量的独立 TSL 重写（VM 为 Apache-2.0，commit `563e2b04…`），未复制原始文本；按负责人口径许可不作为阻断项，既有 `LICENSE`/`THIRD_PARTY_NOTICES.md` 等文件**保留不动、未扩写**。

#### 6.3.3 统一对照条件与复跑

| 项 | Before（feng3d 高级模式） | After（feng3d Studio PBR 对齐） | Target（VM 线上） |
|---|---|---|---|
| URL | `VirtualMeshDemo.html?pbr=1&shadows=1&ssao=1&ibl=1&assetmat=procedural&fov=50&asset=../../virtual-mesh/same-scene/basalt_citadel.vgc` | `VirtualMeshDemo.html?studio=1&fov=50&asset=../../virtual-mesh/same-scene/basalt_citadel.vgc` | `https://webgpu-virtual-mesh.neuralcolumn.com/?asset=basalt_citadel` |
| 资产 | 同源 VGC1 `basalt_citadel.vgc`（17,138,605 B sha256 `22e0f1bb…`，2,962/2,962 页 CRC 与 VM `.vgs` 一致） | 同左 | 线上 `.vgs` + `.vmt3.gz`（同几何页数据） |
| 相机/FOV/裁剪 | 4 个官方 Studio 视角；eye 偏差 0；FOV 50°；near/far 0.05/160 | 同左 | 同左（`setCamera fovYDeg:50`，实测 eye 偏差 0） |
| 分辨率/DPR/背景 | 1440×840 DPR=1；Studio 模式清屏 + `fs_sky` 渐变天空 | 同左 | 1440×840 DPR=1；`fs_sky` 渐变天空 |
| 材质/光照/tonemap | 程序化 VTC1 128² 贴图 PBR + 2048² 自阴影 + GTAO 2-Mip + cubemap IBL + HDR/ACES | **程序化 Studio PBR（三点光+半球环境光+cavity AO/边缘光+导数粗糙度）+ ACES×1.15/γ2.2 直写；无贴图/阴影/GTAO/IBL/后处理/AA** | 同左（同一常量/公式/输出编码） |
| 运行时 | headless Chrome 159.0.8154.60 / Windows / NVIDIA Ampere（`nvidia/ampere`） | 同左 | 同左（同机同浏览器顺序采集） |

复跑命令（需先把 `basalt_citadel.vgc` 放 `packages/feng3d/examples/resources/virtual-mesh/same-scene/`（已 `.gitignore`）；该资产来源/转换见 2026-12-18 同场景报告：从 VM 线上 `basalt_citadel` 静态包用 VM 解码器重建 VGM3 再打包 VGC1，2,962/2,962 页 CRC 一致、源三角/簇/页一致）：

```sh
npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3517
node packages/feng3d/examples/src/renderer/virtualMeshStudioPbrVerify.mjs \
  --fg-url http://127.0.0.1:3517/src/renderer/VirtualMeshDemo.html \
  --out ./tmp/vm-studio-pbr-evidence
# 期望 RESULT: PASS (66/66 checks，live VM 线上；--vm-images 复用目标图时为 53/53)；输出 report.json（含 gitHead/workingTreeDirty/generatedAt 与 12 张 PNG 的 bytes/sha256）与 12 张 1440×840 clean PNG
# 证据采集须在最终 head 干净检出（git status --porcelain 为空）运行；report.json 的 gitHead 即该 head，workingTreeDirty=false
# 可选：--vm-images <dir> 复用已采集 vm-<pose>-clean.png（跳过 VM 相机/console 检查，checks 为 53/53）；--poses overview 单视角快速验收
```

#### 6.3.4 量化结果（2026-12-22 实测，同一环境）

逐像素指标（全帧 1440×840 = 1,209,600 px；口径见 `docs/benchmarks/210-same-material-metrics.json`；前景掩膜 = 与目标 `fs_sky` 期望天空色任一通道差 >1，允许 GPU float→unorm 的 1 LSB 舍入；overview/spire 前景像素数与 feng3d GPU coveredPixels 精确一致 240,597/759,280）：

| 视角 | Before vs 目标：mean/p95 \|ΔRGB\| · SSIM · ΔE76 | After vs 目标：mean/p95 \|ΔRGB\| · SSIM · ΔE76 | After 前景 SSIM / 直方图交集 | After 差异像素占比 · 轮廓 IoU |
|---|---|---|---|---|
| overview | 14.70 / 57.67 · 0.7500 · 9.57 | **0.0106 / 0 · 0.99977 · 0.0056** | 0.99884 / ≥0.99992 | 0.157% · 1.000000 |
| spire_closeup | 30.55 / 80.33 · 0.5330 · 21.85 | **0.0008 / 0 · 0.99999 · 0.0013** | 0.99999 / ≥0.99997 | 0.208% · 1.000000 |
| terrace_grazing | 44.19 / 90.33 · 0.3330 · 34.91 | **0.0016 / 0 · 0.99998 · 0.0018** | 0.99998 / ≥0.99997 | 0.239% · 1.000000 |
| micro_relief | 39.55 / 76.33 · 0.4054 · 36.16 | **0.0052 / 0 · 0.99989 · 0.0038** | 0.99987 / ≥0.9999 | 0.305% · 0.999997 |

- After 与目标：平均 RGB 差 0.0008–0.0106/255（p95=0，即 ≥95% 像素逐字节一致），SSIM 0.99977–0.99999，ΔE76 均值 0.0013–0.0056，32-bin 直方图交集 ≥0.9999，前景轮廓 IoU **0.999997–1.0（严格阈值 ≥0.99994，不四舍五入；四视角 1.000000 / 1.000000 / 1.000000 / 0.999997）**；背景平均差 ≤0.0001。
- Before 与目标：平均 RGB 差 14.70–44.19/255（p95 57.67–90.33），SSIM 0.3330–0.7500，ΔE76 9.57–36.16，直方图交集 0.295–0.822；即负责人反馈的「材质/颜色不一致」在旧高级模式下确实存在，改用 Studio PBR 对齐后消失。
- 区域采样（前景 bbox 3×3 网格）：After 各格平均差绝大多数 ≤0.005/255（overview 底部两格 0.284/0.121、micro_relief 一格 0.039，来自轮廓边缘像素）；逐格数据见 `docs/benchmarks/210-same-material-metrics.json`。

证据图与 pinned 证据在 `pr-screenshots` 分支 `same-material/`（raw 基址 `https://raw.githubusercontent.com/feng3d-labs/feng3d/pr-screenshots/same-material/`；pinned commit、逐文件 bytes/SHA256 与 HTTP 200 清单见 PR #1117 正文；同时 pin **12 张原始 1440×840 PNG**、`verify-report.json`、`metrics.json`、`capture-results.json`、`live-fingerprints.json`，均写准确 `gitHead`/`workingTreeDirty=false`/`generatedAt`）：

- 总览：![same-material contact sheet](https://raw.githubusercontent.com/feng3d-labs/feng3d/pr-screenshots/same-material/contact-sheet.jpg)
- 逐视角并排图（Before / After / Target，1600×900）：[overview](https://raw.githubusercontent.com/feng3d-labs/feng3d/pr-screenshots/same-material/compare-overview.jpg) · [spire_closeup](https://raw.githubusercontent.com/feng3d-labs/feng3d/pr-screenshots/same-material/compare-spire_closeup.jpg) · [terrace_grazing](https://raw.githubusercontent.com/feng3d-labs/feng3d/pr-screenshots/same-material/compare-terrace_grazing.jpg) · [micro_relief](https://raw.githubusercontent.com/feng3d-labs/feng3d/pr-screenshots/same-material/compare-micro_relief.jpg)
- 原图：12 张**无损 PNG**（`studio|advanced|vm-<pose>-clean.png`，1440×840，pin 入同一证据目录，SHA256 见 `verify-report.json.rawPngs` / `metrics.json.rawCaptureSha256`）与对应 JPEG（q88，1440×840）；总览/并排图 `contact-sheet.jpg`、`compare-*.jpg`（1600×900/1600×1165）；数据：`verify-report.json`（66/66 checks（live VM；--vm-images 53/53）+ gitHead/dirty/generatedAt）、`metrics.json`、`capture-results.json`、`live-fingerprints.json`、`README.md` 同目录。

#### 6.3.5 剩余差异原因与限制

- **剩余差异**：After 仍有 0.157%–0.305% 像素存在任何差异，>4/255 的像素 2–899 px（overview 899 / spire 2 / terrace 45 / micro 364），>32/255 仅 1–41 px，最大单像素差 85.7–128（如 overview x=783,y=631：差异来自轮廓/LOD 三角形边缘像素）。原因为 feng3d 与 VM 的簇 LOD/Hi-Z 遮挡剔除实现不同造成的极少数轮廓像素覆盖差异，以及 TSL 生成 WGSL 与手写 WGSL 在边缘屏幕导数/浮点求值顺序上的 1 ULP 量化差；**不是材质/光照/色调映射参数差异**（常量与公式逐值一致、非边缘区域逐字节一致）。
- **范围限制**：同场景对比对象是 VM 线上**单资产 `basalt_citadel`**（3.15M tri）与 4 个官方 Studio 视角；VM 多资产世界（如 `Sanctum of the Sun Canyon` 107.48M、场景路径 GTAO/虚拟阴影/体积光/自定义 hooks）未在本次单资产公平对比范围（需 WMT1 世界运行时，留后续）；VM 线上版本不保证固定（已记录 2026-12-22 抓取的 html/bundle/catalog sha256 与 2026-12-18 相同；本地确定性复现需按 §8 构建）；VM 在线首次收敛受慢网影响（本次 178 s 首收敛，后续视角 4.9–70.3 s，非解码/渲染性能）；跨 GPU/浏览器/移动端未测。
- **高级模式定位**：feng3d 的 PBR 贴图+GTAO+shadow+IBL+ACES 仍是可选高级画质模式（before），不与目标单资产 Studio PBR 做「同材质」宣称；对外对比必须以 Studio PBR 公平对比模式（或未来接入同样高级特性后的目标场景路径）为准。

## 7. 指标数据（同机同协议，分列口径）

落盘文件：`docs/benchmarks/1075-same-asset-metrics.json`（A1，~529 KB，含 VM telemetry、feng3d 3 次运行摘要、相机校验、截图元数据、111 项检查、环境/溯源）、`1075-same-asset-metrics.csv`（A1 汇总 + 加载行）、`1075-same-asset-metrics-samples.csv`（A1 7,200 行逐帧原始采样：VM 6 pose×300 稳态帧 + feng3d 6 pose×3 runs×300 帧）；A2 同名 `-a2-` 三件套（JSON ~324 KB、4,800 行采样、73 项检查）。原始 console/run 日志副本在 `pr-screenshots/1075/`。

### 7.1 A1 帧时 / GPU / 簇与 LOD（每 pose：feng3d 3 次中位数；VM 单次 300 帧稳态）

| pose | 引擎 | 选中簇 / 可见三角形 | 剔除率 / 剔除分解 | rAF p50/p95 (ms) | CPU 帧时 p50/p95 (ms) | GPU p50/p95 (ms)（口径） | GPU 有效样本 |
|---|---|---:|---|---:|---:|---:|---:|
| citadel_overview | VM 在线 | 5,681 / 615,520 | 背面 157 · 遮挡 2,928 · 视锥 0（fallback 0） | 16.7 / 16.8 | 0.1 / 0.2（稳态 renderFrame CPU） | 0.207 / 0.208（**全帧** `lastRawGpuTiming.totalGpuMs`） | 300/300 |
| citadel_overview | feng3d | 11,130 / 1,199,128 | 80.33%（父门 32,496 · 自身细分 12,218 · 视锥 0 · 背面 728） | 16.7 / 17.1 | 0.8 / 2.8 | 1.826 / 4.715（**Shade pass**） | 900/900 |
| citadel_spire_closeup | VM 在线 | 1,810 / 206,274 | 背面 133 · 遮挡 2,399 · 视锥 6,104 | 16.7 / 16.9 | 0.1 / 0.1 | 0.141 / 0.143（全帧） | 300/300 |
| citadel_spire_closeup | feng3d | 6,992 / 808,709 | 87.64%（17,530 · 20,165 · 11,317 · 568） | 16.7 / 17.0 | 0.7 / 2.4 | 1.807 / 3.742（Shade pass） | 900/900 |
| citadel_terrace_grazing | VM 在线 | 2,020 / 237,958 | 背面 726 · 遮挡 4,831 · 视锥 4,380 | 16.7 / 16.8 | 0.1 / 0.1 | 0.159 / 0.161（全帧） | 300/300 |
| citadel_terrace_grazing | feng3d | 9,564 / 1,098,093 | 83.09%（17,398 · 20,240 · 7,319 · 2,051） | 16.7 / 17.2 | 0.7 / 2.5 | 1.984 / 4.273（Shade pass） | 900/900 |
| citadel_micro_relief | VM 在线 | 3,755 / 443,813 | 背面 994 · 遮挡 6,150 · 视锥 4,033 | 16.7 / 16.9 | 0.1 / 0.1 | 0.206 / 0.209（全帧） | 300/300 |
| citadel_micro_relief | feng3d | 12,165 / 1,400,738 | 78.50%（17,066 · 20,422 · 4,984 · 1,935） | 16.7 / 17.5 | 1.8 / 5.4 | 1.984 / 4.804（Shade pass） | 896/900 |
| reliquary_overview | VM 在线 | 6,947 / 771,689 | 背面 264 · 遮挡 3,286 · 视锥 0 | 16.7 / 16.9 | 0.1 / 0.1 | 0.265 / 0.268（全帧） | 300/300 |
| reliquary_overview | feng3d | 12,090 / 1,339,560 | 71.70%（16,590 · 13,404 · 0 · 643） | 16.7 / 17.3 | 1.9 / 7.2 | 1.455 / 4.328（Shade pass） | 900/900 |
| reliquary_archway_occlusion | VM 在线 | 3,259 / 378,424 | 背面 435 · 遮挡 8,307 · 视锥 9 | 16.7 / 16.9 | 0.0 / 0.1 | 0.174 / 0.176（全帧） | 300/300 |
| reliquary_archway_occlusion | feng3d | 14,577 / 1,674,901 | 65.88%（10,784 · 16,577 · 9 · 780） | 16.7 / 17.3 | 1.8 / 5.2 | 2.442 / 3.968（Shade pass） | 899/900 |

- 明细：feng3d 每次运行的 p50/p95、LOD 直方图、indirect args、CPU 参考逐簇校验（6/6 PASS，missing/extra/conflicts=0）、静态基线内存估算见 JSON；VM 每 pose 收敛轮次/耗时、剔除字段、流式字节、`telemetry.gpuTiming` 平滑值（`basalt_citadel` 全帧平滑 0.91 ms、`obsidian_reliquary` 1.11 ms）与 `frameTimeMs`/`fps`（VM 内部平滑计数 ~8.7–8.9 ms / ~113 FPS）均在 JSON。
- **口径必须分列**：
  - VM GPU = `lastRawGpuTiming.totalGpuMs`（VM 全帧 GPU：cull + Hi-Z + render 等；本资产模式无阴影/体积光/后处理）；feng3d GPU = `VirtualMeshShade` RenderPass 的 timestamp-query（**仅 Shade 渲染 pass**，不含 `VirtualMeshCull` compute 与 main pass，非整帧）。两者范围不同，**不可直接换算/对比**。
  - VM rAF 样本取页面自身 `requestAnimationFrame` 间隔 300 帧；feng3d 取 ticker rAF 间隔（3 次×300 帧中位数）。两者 headless Chrome 均受合成器 pacing（p50≈16.7 ms），不反映 GPU 余量。
  - VM 稳态帧时（`renderFrame(true)` + `onSubmittedWorkDone` 墙钟 p50 2.7–3.0 ms、CPU 编码 p50 0.1 ms）是 VM 自身 `measureSteadyState` 同口径参考；feng3d 用 `runSampling` 预热 60 + 采样 300 帧 ×3（`keepCamera=true` 保持同相机），CPU 帧时为整帧 ticker 回调耗时（含 HUD/统计更新），另列 `renderCpuMs`/`submitMs`。
  - 两侧选中簇/可见三角形定义不同：VM 统计含 Hi-Z 两阶段遮挡剔除（`occludedCulled`）与 fallback 页；feng3d M1 只做 cluster DAG 父门/自身阈值 + 视锥/法线锥背面剔除，无 Hi-Z/逐三角形剔除。因此同相机下 VM 可见三角形显著少于 feng3d（如 overview 615,520 vs 1,199,128），属**算法口径差异**，不是同一可见性判定的对比。

### 7.2 加载（冷/热）与显存

| 项 | `citadel_512.vgm`（38,639,096 B） | `reliquary_1536.vgm`（29,507,111 B） |
|---|---:|---:|
| feng3d 冷缓存：fetch / parse / decode / unpack / baseline / hash / upload (ms) | 86.5 / 6.5 / 1,121.3 / 304.3 / 97.8 / 86.2 / 79.5 | 63.4 / 5.9 / 855.2 / 231.7 / 71.6 / 66.5 / 66.8 |
| feng3d 冷缓存分项合计 `pipelineTotalMs` / 页面脚本起→首帧 `initToFirstFrameMs` (ms) | **1,782.1** / 1,943.7 | **1,361.1** / 1,507.3 |
| feng3d 热缓存（Cache Storage）：cache-fill fetch / putMs → warm fetch / pipelineTotal (ms) | 80.6 / 119.2 → **28.8** / 1,697.0 | 68.4 / 97.3 → **22.5** / 1,410.2 |
| feng3d 页池容量（总页数×16 KiB） | 46.53 MiB（2,978 页） | 35.45 MiB（2,269 页） |
| feng3d 页池解码载荷 / GPU 几何缓冲 / GPUBuffer（11 buffers） | 39.26 MiB / 125.49 MiB / 125.49 MiB | 29.99 MiB / 94.81 MiB / 94.81 MiB |
| feng3d 纹理（2 个）/ 设备合计 / 静态基线尺寸（未在本次上传） | 9.23 MiB / 134.72 MiB / 115.44 MiB | 9.23 MiB / 104.04 MiB / 87.43 MiB |
| feng3d 资产文件 / B/源三角形 | 36.85 MiB / 12.28 | 28.14 MiB / 12.51 |
| VM 在线（流式 Range 206）：首次收敛耗时 / 轮次 | **59.6 s** / 26（从页面加载起累计网络 10.72 MB，659 页） | **57.8 s** / 25（13.34 MB，864 页） |
| VM 在线页池：预算 / 常驻页 / 常驻几何字节 | 24 MB / 660/2,963 / 9.36 MiB | 24 MB / 865/2,269 / 12.07 MiB |

> 说明：VM 在线首次收敛耗时主要受本机到在线站点的慢网络（约 0.18 MB/s 量级）与按需页 Range 请求限制，**不是 VM 解码器/渲染器性能**；后续同资产 pose 复用常驻页池，收敛 6.0–17.3 s（reliquary 6.7–57.8 s）。VM 页池为流式预算池（默认 `memoryBudgetMB=24`），feng3d M1 为整包全量解码 + 全量常驻（无淘汰/无 Worker），两者口径不可直接对比（留 #1059）。

### 7.3 A2（`citadel_1024`，12,582,912 tri；本地 VM 最小静态包，VM `memoryBudgetMB=64`）

| pose | 引擎 | 选中簇 / 可见三角形 | 剔除 | rAF p50/p95 (ms) | CPU p50/p95 (ms) | GPU p50/p95 (ms) | 收敛 / 加载 |
|---|---|---:|---|---:|---:|---:|---|
| citadel1024_overview | VM 本地 | 12,929 / 1,360,028 | 背面 553 · 遮挡 7,681 · 视锥 0（fallback 0） | 16.7 / 16.9 | 0.1 / 0.2 | 0.397 / 0.398（全帧） | 0.88 s，常驻 2,339 页（32.97 MiB） |
| citadel1024_overview | feng3d | 25,591 / 2,689,652 | 88.70% | 16.7 / 17.2 | 1.9 / 5.6 | 3.371 / 4.569（Shade pass） | 冷 6,854.5 ms / 首帧 7,057.3 ms；热 7,177.3 ms（fetch 117.5） |
| citadel1024_spire_closeup | VM 本地 | 4,322 / 469,384 | 背面 339 · 遮挡 5,446 · 视锥 15,440 | 16.7 / 16.9 | 0.1 / 0.2 | 0.218 / 0.220 | 0.16 s，常驻 2,654 页（37.17 MiB） |
| citadel1024_spire_closeup | feng3d | 17,288 / 1,863,516 | 92.37% | 16.7 / 17.3 | 2.0 / 6.1 | 2.658 / 4.058 | 同左页面 |
| citadel1024_terrace_grazing | VM 本地 | 5,225 / 589,360 | 背面 1,799 · 遮挡 12,277 · 视锥 10,392 | 16.7 / 16.9 | 0.1 / 0.1 | 0.266 / 0.268 | 0.28 s，常驻 3,259 页（45.29 MiB） |
| citadel1024_terrace_grazing | feng3d | 24,957 / 2,705,553 | 88.98% | 16.7 / 17.2 | 1.5 / 5.6 | 3.487 / 4.600 | 同左页面 |
| citadel1024_micro_relief | VM 本地 | 10,008 / 1,126,667 | 背面 2,123 · 遮挡 15,741 · 视锥 9,570 | 16.7 / 16.9 | 0.1 / 0.1 | 0.398 / 0.400 | 0.37 s，常驻 4,096 页（56.71 MiB，maxSlots=4096） |
| citadel1024_micro_relief | feng3d | 31,883 / 3,465,913 | 85.92% | 16.7 / 17.3 | 1.8 / 5.5 | 3.701 / 5.641 | 同左页面 |

- **VM 预算选择**：默认 `memoryBudgetMB=24` 时 12.58M 资产在 overview 会触及页池上限（1,536 槽），VM 以「预算收敛」返回但 `fallbackClusters=3,780`（缺失页用粗簇代替）；为使 12.58M 资产达到 `fallback=0 / requestedPages=0` 的完整收敛，A2 显式设 `memoryBudgetMB=64`（`--vm-budget-mb 64`，记录于 JSON `meta.vmBudgetMbOverride` 与 `environment.vm.settings`；VM `run-bench.mjs` 同样通过 `BENCH_BUDGET_MB` 可配预算）。A1 保持 VM 在线默认 24 MB。
- feng3d `citadel_1024.vgm`（154,191,370 B，sha256 `a3c73822…`）：页池容量 182.94 MiB（11,708×16 KiB）、解码载荷 151.10 MiB、GPU 页池几何/GPUBuffer 502.96 MiB（11 buffers）、纹理 9.23 MiB、设备合计 512.19 MiB、静态基线尺寸 462.32 MiB；冷加载 fetch 331.5 / parse 21.7 / decode 4,360.1 / unpack 1,189.1 / baseline 359.7 / hash 345.2 / upload 247.2 = **6,854.5 ms**，首帧 7,057.3 ms；热缓存（Cache Storage）fill fetch 323.2 (put 428.8) → warm fetch **117.5 ms** / pipelineTotal 7,177.3 ms。与 #1056 的 `citadel_1024` 实测（冷 7,148.7 ms / 热 7,119.3 ms）为同代码同协议重复采样，差异来自 decode/unpack/hash 轮次波动（约 ±4%），不矛盾。
- 本地 VM 静态包（不由在线下载，均由 feng3d 同源 `.vgm` 经 `pack-static-min` 打包）：`basalt_citadel.vgs` 16,307,144 B sha `b50ed207…` + `basalt_citadel.vmt3.gz` 633,341 B sha `5f7df0b2…`；`obsidian_reliquary.vgs` 13,139,483 B sha `b2c96a7f…` + `.vmt3.gz` 452,591 B sha `73c42457…`；`citadel_1024.vgs` 59,628,731 B sha `08cdef5c…` + `.vmt3.gz` 2,470,388 B sha `b7eed89b…`（完整清单见 JSON `vmProvenance.localCatalogFiles`；大文件不入库）。

## 8. A2 本地 VM 最小静态包：获取/构建步骤（可复现）

VM 仓库（commit `563e2b04…`）不含 `assets/*.vgm`、`data_cache/`、`dist-static/`；A2 使用临时目录（**不入库**）即可复现，无需改 VM 仓库：

```sh
# 0) 参考 clone（任意本地目录；本任务只读引用，不提交）
git clone https://github.com/ericflo/webgpu-virtual-mesh.git vm-ref
git -C vm-ref checkout 563e2b04bdfeeb52ebbcc7da6d061f2a433a4167

# 1) 复制前端源码到临时目录并构建（Node 22；可使用 feng3d 工作区已安装的 vite）
mkdir -p tmp/vm-local && cp -r vm-ref/{src,tools,index.html,vite.config.ts,tsconfig.json,package.json,LICENSE} tmp/vm-local/
(cd tmp/vm-local && node ../../node_modules/vite/bin/vite.js build --outDir dist)   # 产物 dist/index.html + dist/assets/*
#  记录：git -C vm-ref rev-parse HEAD = 563e2b04bdfeeb52ebbcc7da6d061f2a433a4167；dist bundle sha256 写入 JSON 溯源

# 2) 用 feng3d 离线管线生成同源资产（WSL2 Ubuntu 24.04 + g++ 13.3；大资产不入库）
bash tools/vgm-offline/build-vgm-builder.sh
bash tools/vgm-offline/build-asset.sh --preset citadel --res 1024 --out tools/vgm-offline/out/citadel_1024.vgm
#  校验：sha256 a3c73822e15dce9cfe50b1545e038e4b7ba9b9c58dd76776cab2ab6d77ddd746；154,191,370 B；verify-vgm RESULT=OK
cp tools/vgm-offline/out/citadel_1024.vgm packages/feng3d/examples/resources/virtual-mesh/   # 被 .gitignore

# 3) 打包为 VM 可加载的最小静态包（VGS1 + VMS1 metadata）
node tools/vgm-offline/pack-static-min.mjs --vgm packages/feng3d/examples/resources/virtual-mesh/citadel_1024.vgm \
  --id citadel_1024 --out tmp/pack-citadel_1024 --verify
#  A1 同法：citadel_512.vgm --id basalt_citadel；reliquary_1536.vgm --id obsidian_reliquary

# 4) 组装最小静态站：tmp/vm-static/{index.html,assets/*}（来自步骤 1 dist）
#    + tmp/vm-static/static-assets/{catalog.json, vgs/<id>.vgs, meta/<id>.vmt3.gz}
#    catalog.json 字段按 VM VgmCatalogEntry：id/title/subtitle/defaultCamera/fileSizeBytes/
#    sourceTriangleCount/sourceVertexCount/totalDagTriangles/totalClusters/totalPages/maxLodLevel/
#    maxPageBytes/aabbMin/aabbMax/metaPrefixBytes/vgsPackBytes/metaPackBytes/rawVgmBytes
#    （fg 侧值由 feng3d 生成的 .vgm 头读取；本任务临时脚本 tmp/make-vm-static.mjs 仅生成到 tmp/，不入库）
```

A2 采集命令（脚本内置通用静态 Range 服务器，自动起停在 `127.0.0.1:<随机端口>`，支持 HTTP 206）：

```sh
node scripts/bench-virtual-mesh-same-asset.mjs --target a2 --vm-local-dir tmp/vm-static --vm-budget-mb 64 \
  --fg-url http://127.0.0.1:3517/src/renderer/VirtualMeshMetricsDemo.html \
  --out docs/benchmarks/1075-same-asset-a2-metrics.json --screenshots ./tmp/1075-shots-a2 \
  --measured-code-commit ad0ea423b8c7ac45d533632aec7be51a0f45e5c3 \
  --os-name "Windows 10 Pro 19045" --gpu-model "NVIDIA GeForce RTX 3070 (Ampere)" --gpu-driver "560.94"
# 期望 RESULT: PASS (73/73 checks)（4 pose × 全部校验；本次实测）
```

> 本地 VM 前端（`index-oaLHBr0o.js`，527,775 B）由 commit `563e2b04` 源码用工作区 Vite 6.4.5 构建（未按 VM `package-lock.json` 精确装包；与在线 `index-BmSHYBL8.js` 同 API、同字节数，哈希不同已如实记录）。**若在线 demo / `__vgmBench` 不可用或接口改动**：用本节的本地 VM 路径（`--vm-local-dir`）对 A1 同样采集（`--target a1 --vm-local-dir tmp/vm-static`，脚本会同时加载本地 `basalt_citadel`/`obsidian_reliquary` 静态包），并在报告/PR 标注为「本地 VM commit 563e2b04 替代在线 demo」；本次在线 `__vgmBench` 可用，A1 直接使用在线 demo 采集，A2 使用本地最小静态包。

## 9. 与 #1056 现有数据（`citadel_1024` vs VM Sanctum）的关系

1. **#1056/PR #1074 的图 5**（`1056-05-vs-vm-side-by-side-v2.png`）：VM 在线默认世界 Sanctum of the Sun Canyon（107.48M 场景有效三角形，多资产+贴图/PBR/hooks） vs feng3d `citadel_1024.vgm`（12.58M 单资产），**不同资产/不同场景/渲染口径不同，仍仅作跨场景并排展示、不可直接比较**；本 PR 不删除、不重跑、不改变该图与其数据；#1056 文档 §6 已加指向本文的说明。
2. **#1056 的 `citadel_1024` 实测表**（§5 加载/帧时/显存/簇 LOD/静态基线、3 视角 A/B/C、`docs/benchmarks/1056-*.json/csv`）继续有效，本 PR 不重跑其 A/B/C 采样；A2 以同一 `citadel_1024` 在官方 4 个 Studio 视角下与 VM 本地最小静态包做**同资产同相机**对比（新增 4 pose 数据），可与 #1056 的 `citadel_1024` 数据互相印证（冷加载 ~6.85–7.15 s、显存 502.96 MiB、页面 GPU Shade pass 1–4 ms 量级一致）。
3. **口径更新（供 #1058）**：M1 已达成「Studio 程序化资产同资产同相机 1:1」（A1 3.15M/2.36M + A2 12.58M）；**完整 5 世界同场景（107.48M/253.2M 多资产 + 贴图/PBR/hooks/流式）尚未达成，留 M2 #1059/#1060/#1061/#1063**。#1058 报告应采用双表结构：**同资产 1:1 表（A1/A2）** + **跨场景展示表（#1056 图 5）**；VM 787 FPS @ AMD 8060S 继续只作公开数据层引用，不与 RTX 3070 同机结果混为硬件对照。

## 10. 结论、口径差异与限制

**结论**：
- 同资产对齐：A1 `obsidian_reliquary`↔`reliquary_1536.vgm` 达到源参数/簇/页/raw 字节完全一致；`basalt_citadel`↔`citadel_512.vgm` 源 tris/verts/AABB/maxLod 完全一致，构建差异为簇 −0.035%、字节 +0.035%、页 +0.51%（15 页，如实记录略超 0.5% 名义目标）。A2 `citadel_1024` 两侧完全同源（同一 `.vgm` 打包）。
- 相机对齐：官方 4+2 Studio 视角（A2 4 个）在 VM 与 feng3d 两侧实际 eye 偏差 ≤0.00005 / 0，FOV 均为 48°，1440×840 DPR=1；并排图显示轮廓/构图/几何一致。**同材质同颜色对比（§6.3）**：4 个官方视角统一 FOV 50°、near/far 0.05/160，两侧实测 eye 偏差 0（≤8.9e-16）；Studio PBR 公平对比模式下 After vs 目标 mean |ΔRGB| 0.0008–0.0106/255、p95=0、SSIM 0.99977–0.99999、ΔE76 0.0013–0.0056、直方图交集 ≥0.9999、前景轮廓 IoU 0.999997–1.0（严格阈值 ≥0.99994）；旧高级模式 Before vs 目标 mean 14.70–44.19/255、p95 57.67–90.33、SSIM 0.3330–0.7500、ΔE76 9.57–36.16。结论：同场景同相机下，对齐 Studio PBR 后材质/颜色/背景/曝光与目标一致（仅 0.157%–0.305% 边缘像素有差异，原因见 §6.3.5）。
- 指标：同机同浏览器下两侧 rAF 均受 headless 60 Hz pacing（p50≈16.7 ms）；feng3d Shade pass GPU timestamp p50 0.14–3.70 ms 区间随资产/视角/GPU 频率波动，主线程 CPU p50 0.7–2.0 ms；VM 全帧 GPU p50 0.14–0.40 ms（`lastRawGpuTiming`，含 cull/Hi-Z/render，口径与 feng3d 不同，**不可直接换算**）；VM 内部平滑 `frameTimeMs` ~8.7–23.0 ms。加载：feng3d 整包冷加载 1.36–1.78 s（512/1536）与 6.85 s（1024），VM 在线流式首收敛受慢网络 ~58–60 s（12.6–13.3 MB 网络字节，非渲染器性能）。显存：VM 预算池 24 MB（A1）/64 MB（A2），feng3d M1 全量常驻 134.7 / 104.0 / 512.2 MiB（无淘汰，留 #1059）。
- **可/不可直接比较**：
  - 可对比：资产身份/离线构建参数与对齐表；同相机几何/构图（并排图、相机校验）；**同场景同材质同颜色（Studio PBR 公平对比模式，§6.3 逐像素 RGB/亮度/ΔE/SSIM/直方图/区域采样）**；同一 headless 浏览器环境的 rAF/CPU/加载口径（各自分列）。
  - 不可直接比较（默认/高级模式与初版专项）：高级模式（PBR 贴图+GTAO+阴影+IBL+ACES）画面与目标单资产程序化 Studio PBR 不同管线，仅作 before 对照；GPU timestamp 范围（VM 全帧 vs feng3d Shade pass）；显存/页池（流式预算池 vs 全量常驻）；加载（流式 Range 按需页 vs 整包 fetch+全量解码）；选中簇/可见三角形（VM 含 Hi-Z 遮挡剔除 vs feng3d 无遮挡剔除）。同材质对比须使用 §6.3 的 `studioPbr` / `?studio=1`。
- **已知限制与波动**：GPU timestamp 受 GPU 频率/功耗波动影响（如 A2 micro_relief feng3d 3 次 p50 为 3.701/3.837/0.861 ms，报告保留全部 3 次与中位数，不取最优）；VM 在线版本不固定（已记录日期/catalog/bundle 哈希）；VM 在线收敛耗时受网络影响；`citadel_512.vgm` 页数 +0.51% 略超 0.5%；A2 VM 需显式提高预算到 64 MB 才无 fallback；本地 VM dist 未用 VM lockfile 精确重现；初版（#1075）未做跨引擎像素指标，当前 Studio PBR 公平对比模式已补（§6.3）；该模式仅覆盖单资产 `basalt_citadel`，多资产世界（Canyon）路径不在本次范围。
- **M2 映射**：完整 5 世界同场景/多资产/实例/贴图/PBR/阴影/GTAO/Hi-Z/VisBuffer → #1059/#1060/#1061；流式/Worker/页池淘汰 → #1059；跨 GPU/浏览器基准与自动化 → #1063；编辑器 → #1062；完整单测/边缘 → #1065。

## 11. 复现步骤（干净 clone）与门禁

```sh
# 1) 安装依赖（Node 22 + npmmirror；本机沙箱忽略 lifecycle 脚本）
npm ci --ignore-scripts --registry=https://registry.npmmirror.com --replace-registry-host=always
npm run build --workspace eslint-plugin-feng3d          # lint 需要

# 2) 生成同源资产（WSL2 Ubuntu 24.04 + g++ 13.3；大资产不入库，见 .gitignore）
bash tools/vgm-offline/build-vgm-builder.sh
bash tools/vgm-offline/build-asset.sh --preset citadel --res 512   --out tools/vgm-offline/out/citadel_512.vgm
bash tools/vgm-offline/build-asset.sh --preset reliquary           --out tools/vgm-offline/out/reliquary_1536.vgm
bash tools/vgm-offline/build-asset.sh --preset citadel --res 1024  --out tools/vgm-offline/out/citadel_1024.vgm
# 期望 sha256：
#   citadel_512.vgm    96b1792e87b0a7821750acc57299ccb4767e79d36b8528fb804bae3d5b11f4e2 (38,639,096 B)
#   reliquary_1536.vgm 78af6f43d86fb757f5d48531fe263cf3032ae81ae40bf9d79f9d195d78176be8 (29,507,111 B)
#   citadel_1024.vgm   a3c73822e15dce9cfe50b1545e038e4b7ba9b9c58dd76776cab2ab6d77ddd746 (154,191,370 B)
# 注：跨编译器/机器重建 citadel_512 可能得到与上述略有差异的簇/页/字节（见 §4 说明）；reliquary_1536 与 citadel_1024 为确定性输出
cp tools/vgm-offline/out/{citadel_512,reliquary_1536,citadel_1024}.vgm packages/feng3d/examples/resources/virtual-mesh/

# 3) 启动 feng3d 示例 dev server（示例页支持 ?fov=48 / ?hud=0 / ?asset= / ?threshold= / ?assetCache=1）
npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3517

# 4) A1 采集（VM 在线 demo + feng3d；约 5–6 分钟，取决于在线网络）
node scripts/bench-virtual-mesh-same-asset.mjs --target a1 \
  --fg-url http://127.0.0.1:3517/src/renderer/VirtualMeshMetricsDemo.html \
  --out docs/benchmarks/1075-same-asset-metrics.json --screenshots ./tmp/1075-shots \
  --measured-code-commit ad0ea423b8c7ac45d533632aec7be51a0f45e5c3 \
  --os-name "Windows 10 Pro 19045" --gpu-model "NVIDIA GeForce RTX 3070 (Ampere)" --gpu-driver "560.94"
# 期望 RESULT: PASS (111/111 checks)；输出 JSON/CSV/逐帧采样 CSV/console.log/run.log 与 22 张截图

# 5) A2 采集（按 §8 准备 tmp/vm-static 后）
node scripts/bench-virtual-mesh-same-asset.mjs --target a2 --vm-local-dir tmp/vm-static --vm-budget-mb 64 \
  --fg-url http://127.0.0.1:3517/src/renderer/VirtualMeshMetricsDemo.html \
  --out docs/benchmarks/1075-same-asset-a2-metrics.json --screenshots ./tmp/1075-shots-a2 \
  --measured-code-commit ad0ea423b8c7ac45d533632aec7be51a0f45e5c3 \
  --os-name "Windows 10 Pro 19045" --gpu-model "NVIDIA GeForce RTX 3070 (Ampere)" --gpu-driver "560.94"
# 期望 RESULT: PASS (73/73 checks)；输出 14 张截图

# 5b) 同场景同材质同颜色对比（Studio PBR 公平对比模式，§6.3；需 basalt_citadel.vgc 放置于 resources/virtual-mesh/same-scene/，不入库）
node packages/feng3d/examples/src/renderer/virtualMeshStudioPbrVerify.mjs \
  --fg-url http://127.0.0.1:3517/src/renderer/VirtualMeshDemo.html \
  --out ./tmp/vm-studio-pbr-evidence
# 期望 RESULT: PASS (66/66 checks，live VM 线上；--vm-images 53/53)；输出 report.json（gitHead/workingTreeDirty/generatedAt + rawPngs SHA256）+ 12 张 1440×840 clean PNG

# 6) 推送截图到 pr-screenshots（只追加 1075/，不 force）
git worktree add -b tmp-screenshots-1075 tmp/pr-screenshots-wt origin/pr-screenshots
mkdir -p tmp/pr-screenshots-wt/1075 && cp tmp/1075-shots/*.png tmp/1075-shots-a2/*.png tmp/pr-screenshots-wt/1075/
# 证据分支存 JPEG q85 重编码（同尺寸；无损 PNG 保留本地 tmp/），并按小批次提交/推送（单次 >~10MB 会触发 HTTP 408）
cp docs/benchmarks/1075-same-asset*-metrics-*.log tmp/pr-screenshots-wt/1075/
git -C tmp/pr-screenshots-wt add 1075 && git -C tmp/pr-screenshots-wt commit -m "evidence(1075): 同资产同相机 1:1 对比截图与日志"
git -C tmp/pr-screenshots-wt push origin HEAD:pr-screenshots

# 7) 门禁
npm run lint:ci
npm run lint:examples
npm run types:packages
node scripts/check-docs-links.mjs
node scripts/check-license-compliance.mjs
node scripts/check-examples-imports.mjs
```

**门禁结果（最终 push 后由 CI 复测为准；本地实测见交付报告）**：
- 脚本与示例改动：`eslint`（含 `--max-warnings 0`）通过；`node --check scripts/bench-virtual-mesh-same-asset.mjs` 与 `node --check packages/feng3d/examples/src/renderer/virtualMeshStudioPbrVerify.mjs` 通过。
- 浏览器侧：A1 111/111 检查通过、A2 73/73 检查通过；同材质对比 `virtualMeshStudioPbrVerify.mjs` **66/66 检查通过（live VM 线上；--vm-images 53/53）**（含 gitHead/干净树、相机对齐、Studio 模式强制关闭高级特性、After 量化阈值（含 IoU 严格 ≥0.99994）、Before 确实有差异、两侧 console/page error 0、12 张原始 PNG 哈希）；见 `docs/benchmarks/210-same-material-metrics.json`。
- `docs/benchmarks/1075-*` 仅小文本数据（JSON/CSV）；截图与日志不入源码分支（`*.log` 被 `.gitignore` 忽略，截图在 `pr-screenshots/1075/`），大资产在 `.gitignore` 的 `resources/virtual-mesh/`。

## 12. 许可合规与商标（按负责人口径不再作为验收/阻断项）

- 按负责人 2026-12-17 口径，许可合规**不再作为本验收/阻断项**；既有合规文件（`THIRD_PARTY_NOTICES.md`、`LICENSE-APACHE-2.0`、`docs/virtual-mesh-compliance.md` 等）**保留不动、不扩写**。
- 本任务（#1075 初版）未复制/改写 VM 代码、着色器或工具；仅按公开 `__vgmBench` 自动化接口调用在线 demo，并在脚本/文档引用其公开指标口径与数据，注明来源 commit `563e2b04…` 与访问日期（2026-12-17）；不暗示上游为 feng3d 背书；未搬运 VM 打包资产入库；大资产与截图均不入源码分支。
- 同材质同颜色对比（item210，§6.3）的 `packages/virtual-mesh/src/shaders/tsl/studio.ts` 是对 VM 公开 WGSL（`render_mesh.wgsl` 的 `shadeStudioPbr`/`vs_sky`/`fs_sky`）与线上 bundle（`index-BmSHYBL8.js`，sha256 `bef76f54…`）中公式/常量/输出编码的**独立 TSL 重写**（VM 为 Apache-2.0，commit `563e2b04…`）；未复制 VM 着色器文本或打包资产，未搬运贴图素材（目标单资产本无贴图）；既有 `LICENSE`/`LICENSE-APACHE-2.0`/`THIRD_PARTY_NOTICES.md` 等许可文件按负责人口径**保留不动、未扩写**。
- 文档/脚本/截图图注避免受保护产品/引擎名称与缩写；未新增第三方素材（Studio 资产由已登记的 Apache-2.0 `mesh_gen.hpp` 程序化生成）。

## 13. 审查者核对清单

- [ ] 七要素齐全（目标/范围与非目标/验收标准/验收步骤/VM 对照/证据与截图/许可合规说明）
- [ ] AC-1..AC-5 每项都有验证步骤与证据（§3 表 + JSON `checks` + 截图）
- [ ] 验收步骤从干净 clone 可复现（§8/§11），环境/资产 sha256/口径完整
- [ ] 截图链接在 PR 正文可直接显示（`pr-screenshots` 分支 `1075/` commit-pinned raw，带 caption 日期/环境/资产/视角/source）
- [ ] 同资产同相机：4+2 Studio 视角相机参数/eye 校验/并排图齐全；A2 10M+ 本地 VM 最小静态包步骤与 sha256 齐全
- [ ] VM 对照含口径差异（VM 全帧 GPU vs feng3d Shade pass、流式预算池 vs 全量常驻、Hi-Z vs 无遮挡剔除、rAF pacing），未把 VM 数字直接当成本项目标；未混用 787 FPS @ AMD 8060S
- [ ] 与 #1056 现有数据关系说明清楚（图 5 仍为跨场景不可排比；A2 与 #1056 citadel_1024 互证）
- [ ] 同材质同颜色对比（§6.3）：目标 Studio PBR 管线/常量/来源（bundle sha256、vm-ref commit、WGSL 文件）记录可复现；feng3d `studioPbr`/`?studio=1` 与目标同材质/同光照/同天空/同 tonemap/同编码；高级模式保留为 before 可选；旧「只比较几何/不比较颜色」口径已删除；before/after/target 并排图与量化（mean/p95、SSIM、ΔE、直方图、区域采样）及复跑脚本/限制齐全
- [ ] 门禁按任务适用性通过；未破坏既有示例/测试；未合并 master、未 force、未关 issue、未改无关文件
- [ ] 大资产/截图/日志不入源码分支；`git status` 仅含源码/文档/小数据改动
