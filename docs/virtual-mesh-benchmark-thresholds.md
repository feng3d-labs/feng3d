# 虚拟几何 M2 性能基准与回归阈值（#1063 Phase A + Phase B 权威基线）

> 现状：🔶 **Phase A 已落地 + Phase B 干净 head 权威基线完成（审核修复后于包含合并 #1091 的代码线重采）**（2026-12-17）：
> - Phase A：轻量可重复基准脚本、参考基线 JSON/CSV、硬门禁 + 环境相关性能阈值比较脚本、比较器单测与 CI 离线校验。
> - Phase B（本批，**审核修复后**）：最终验收权威基线采样于**干净 head `68854b9b48808236b8692f06596ee77dc6316b51`**（`workingTreeDirtyAtRun=false`）——该 commit **已包含 `0c137b427` 合并 origin/master `8050f4afb`（#1093 画质/阴影/后处理/移动端）与 `5a3507077` 合并 origin/master `e3a642bc1`（#1091 流式/多资产等）**，即当前完整最终代码线；连续两次重跑基准（均 29/29 PASS、比较器硬门禁 15/15 + 性能阈值 22/22 PASS），并在同 head 补采 Edge/SwiftShader 记录。基线为 `baselineKind=authoritative`，校验器强制绑定 40 位 `gitHeadAtRun` 与 `workingTreeDirtyAtRun=false`。**历史说明**：`adda5c001`（合并 #1091 后、合并 #1093 前）与 `17f26db7b`（合并 #1091 前，审核 P1-1 指出的旧采样）均仅作历史记录（`referenceRun.history`），不再作为阈值来源；采样后仅提交基线/CSV/文档/证据，不修改运行时（`git diff 68854b9b4..<新head> --stat -- packages/virtual-mesh/src` 为空）。
> - 仍未闭合（Phase C）：AMD/Intel/Linux GPU/macOS/Safari/Firefox/Android 多机硬件矩阵、自托管 GPU 性能门禁、10M+ `citadel_1024` 跨机权威基准、按环境分基线。
>
> 关联 issue：[feng3d-labs/feng3d#1063](https://github.com/feng3d-labs/feng3d/issues/1063)（M2 里程碑 #11；**issue 保持 OPEN**）。既有输入：#1056 指标采集与数据（[virtual-mesh-benchmarks.md](./virtual-mesh-benchmarks.md)）、#1059 流式基准（[virtual-mesh-streaming.md](./virtual-mesh-streaming.md)）、#1060 编解码基准（[virtual-mesh-codec.md](./virtual-mesh-codec.md)）、#1061 画质验证（[virtual-mesh-quality.md](./virtual-mesh-quality.md)）、#1075 同资产对比（[virtual-mesh-same-asset.md](./virtual-mesh-same-asset.md)）、#1076 轻量预览资产。验证矩阵与 e2e 基线见 [virtual-mesh-ci-matrix.md](./virtual-mesh-ci-matrix.md)。

## 1. 范围与文件

| 文件 | 作用 |
|---|---|
| `scripts/bench-virtual-mesh-m2.mjs` | M2 轻量基准：`citadel_128.vgm` × 3 个示例页；输出 JSON（`feng3d-vm-bench-m2/1`，含 `meta.gitHeadAtRun` / `workingTreeDirtyAtRun`）+ 摘要 CSV + 可选截图/日志；支持 `--browser chrome\|msedge`、`--adapter d3d12\|swiftshader`、`--allow-software`、`--serve`、`--url-base`；软件适配器识别复用 `scripts/virtual-mesh-software-adapter.mjs`（#1063 Phase B 收窄裸 `google`，结合 `isFallbackAdapter`） |
| `docs/benchmarks/1063-virtual-mesh-bench-baseline.json` | **权威基线**（Phase B，约 12 KB，入库）：`baselineKind=authoritative`、干净 head 溯源、参考环境、run1/run2 两份读数留档、硬门禁常量 + 22 项性能阈值 |
| `docs/benchmarks/1063-virtual-mesh-bench.csv` | 权威运行（run2）指标摘要（约 1.1 KB，入库） |
| `scripts/check-virtual-mesh-bench.mjs` | `--check-baseline`（离线校验基线 schema/权威绑定/阈值/脱节）；`--measured <json>`（硬门禁 + 环境相关性能阈值比较）；导出纯函数供单测 |
| `scripts/test/virtualMeshBenchThresholds.spec.ts` | 10 条比较器单测：基线合法/阈值公式/同环境通过/性能回归可发现/流式整包回退可发现/软件环境跳过/跨环境跳过/软件环境硬门禁不放松/基线防漂移/**权威基线绑定（拒绝脏工作树、非 40 位 head、非 authoritative 类型、非法时间）** |
| `scripts/test/virtualMeshBenchThresholdsEdge.spec.ts` | #1065 Phase B 的 5 条边界/CLI 回归（使用仓库基线文件，随权威基线更新保持通过） |
| `scripts/virtual-mesh-software-adapter.mjs` + `scripts/test/virtualMeshSoftwareAdapter.spec.ts` | 软件/回退适配器识别共享纯函数 + 6 条单测（去掉裸 `google`，结合 `isFallbackAdapter`、`swiftshader`/`llvmpipe`/`basic render`/`warp`/`lavapipe`） |
| `packages/feng3d/examples/resources/virtual-mesh/citadel_128.vgm` | 唯一入库 `.vgm` 预览资产（2,470,327 B / sha256 `7c937be174eb659449032be0dd930bdb63c210148eaf7f83332fc12395e12646`）；大资产不入库 |

## 2. 基准协议（`scripts/bench-virtual-mesh-m2.mjs`）

- **环境**：Node 22 + Playwright 1.62 + 本机 Chrome/Edge headless；视口 1440×840、DPR=1；启动参数 `--enable-unsafe-webgpu --ignore-gpu-blocklist --enable-unsafe-swiftshader --no-sandbox --disable-dev-shm-usage`（可加 `--adapter` 强制 D3D12/SwiftShader）。
- **三个页面**（同 `citadel_128.vgm`，干净 clone 可直接运行）：
  1. `VirtualMeshDemo`：冷加载、CPU 参考校验（父簇互斥冲突=0）、GPU 回读 `visibleTriangles`、截图亮像素；
  2. `VirtualMeshMetricsDemo`：冷缓存加载分项（fetch/parse/decode/unpack/baseline/hash/upload、`initToFirstFrameMs`、`pipelineTotalMs`）、视角 A 虚拟几何采样（`--warmup 30 --frames 120 --runs 1`：rAF p50/p95、CPU 帧时 p50、`webgpu.submit` p50、GPU timestamp p50/p95（仅 `VirtualMeshShade` RenderPass，需 `timestamp-query`））、`readGpuStats`/`verifyCpuReference`、`?assetCache=1` Cache Storage 热缓存（fill → warm：`fillFetchMs`/`warmFetchMs`/`assetCache.hit`）；
  3. `VirtualMeshStreamingDemo`：VGC1 Range 206 + Worker 解码 + 页池/反馈收敛（`waitForConverged`）后的 `rangeRequestsTotal`/`rangeBytesFetched`/`workerMode`/`workerDecodeMs`/`sliceDecodeMs`/`decodedPages`/`integrity`（200 页 CRC 校验）、`fullResponses=0`、`fullFallbacks=0`、`unpackMismatchCount=0`、`verifyCpuReference`。
- **冷 dev server 口径（Phase B 如实标注）**：权威运行每次都在干净工作树上启动**全新 dev server**（Vite 首次按需编译示例模块、并在首次 Range 请求时按需编码 VGC1）：
  - 因此 `VirtualMeshDemo.loadMs` 约 2.3–2.6 s（Phase A 参考运行复用了已预热 dev server，约 1.3 s）；`VirtualMeshStreamingDemo.bootstrapMs` 约 192 ms（Phase A 预热后约 10 ms）。二者均已写入阈值口径与 note，并与预热口径分列说明，不混写。
  - VGC1 默认元数据编码在 #1060 Phase B 已升级为 v1.1/VMR3：`citadel_128.vgc` 整包字节 `1,254,817 B`（Phase A v1.0/vmt3 为 `1,265,377 B`），因此流式首次收敛传输字节由 Phase A 参考的 `707,129 B` 变为 `696,569 B`；阈值 `rangeBytesFetched` 上限 `1,044,853.5 B` 仍显著低于整包 `1,254,817 B`，可捕获整包回退。
- **统计口径**：nearest-rank percentile（与 #1056/`scripts/bench-virtual-mesh.mjs` 一致）；输出中不含逐帧原始数组（保持 JSON 小型）。
- **硬门禁（29 项，始终执行）**：资产 sha256/字节、三页非回退且页面诊断与 Playwright 收集的 console/page/validation error 为 0（软件渲染下仅放行 device/gpu/instance dropped 环境噪声）、源三角形 196,608 / 簇 3,520 / 页 200、Metrics 采样帧数 120/120 与 CPU 参考校验通过、流式收敛/页 CRC/Worker/Range 206 无整包回退/解包 0 mismatch、画布亮像素（截图开启时）。任一项失败 → 基准脚本退出码 1、实测 `summary.result=FAIL`，比较器硬门禁失败。

## 3. 数据与基线溯源

### 3.1 权威基线（Phase B，当前阈值来源）

| 项 | 值 |
|---|---|
| 基线类型 | **权威基线**（`baselineKind=authoritative`；干净 head + 干净工作树） |
| 采样代码（实际超时绑定） | `feat/virtual-mesh-m2p2-engineering`。**基线数据取自 commit `68854b9b48808236b8692f06596ee77dc6316b51`**：`referenceRun.gitHeadAtRun=68854b9b48808236b8692f06596ee77dc6316b51`、`workingTreeDirtyAtRun=false`（运行前后 `git status --porcelain` 均为空）。该 commit **包含 `0c137b427` 合并 origin/master `8050f4afb`（#1093）与 `5a3507077` 合并 origin/master `e3a642bc1`（#1091）**；采样后仅提交基线 JSON/CSV/文档/证据，不修改 `packages/virtual-mesh/src`（运行时零差异，`git diff 68854b9b4..<新head> --stat -- packages/virtual-mesh/src` 为空）。历史采样 `adda5c001`（合并 #1091 后、#1093 前）与 `17f26db7b`（合并 #1091 前）均仅作历史记录（见 §3.2）。 |
| 采样时间 | 2026-12-17（UTC 07:21 / 07:23 两次独立运行；本机 CST 15:21 / 15:23） |
| 环境 | Windows 10 Pro 19045 · Intel i7-10700F（16 线程）· 48 GB · Node v22.24.0 · Chrome 159.0.8154.60 headless · adapter `nvidia / ampere /  / `（RTX 3070，驱动 32.0.15.6094）· `software=false` · `timestamp-query` 可用 |
| 命令 | `node scripts/bench-virtual-mesh-m2.mjs --url-base http://127.0.0.1:3100 --out tmp/authoritative-final/bench2.json --screenshots tmp/authoritative-final/shots2`（端口 3100 为本机并行工作树避让 3000；协议与默认端口 3000 相同） |
| 结果 | run1、run2 均 `RESULT: PASS (29/29 checks)`；比较器硬门禁 **15/15**（含 3 项截图亮像素）+ 性能阈值 **22/22 PASS**；`--check-baseline` 离线校验通过 |
| 稳定性对照 | run1 / run2（同 head 两次全新 dev server 运行）关键读数：`Demo.loadMs` 2444 / 2572；`Metrics.loadMs` 1041 / 1106；`pipelineTotalMs` 194.6 / 192.7；`rafP50Ms` 17.5 / 17.7；`gpuP50Ms` 0.13 / 0.036；`Streaming.loadMs` 1332 / 1240；`firstConvergedMs` 743.1 / 737.9；`bootstrapMs` 200.4 / 192.4；`rangeBytesFetched` 696,569 / 696,569；`decodedPages` 104 / 104；`workerDecodeMs` 246.6 / 231.3。两套读数均满足权威基线阈值（run1 用 22/22 复核通过）；完整两份 metrics 留档在基线 JSON `referenceRun.validationRuns` |
| 存储 | 基线 JSON `referenceRun.metrics` 取 run2；`baselineKind=authoritative`；`updatedAt=2026-12-17`；历史采样摘要保留在 `referenceRun.history`（adda5c001 / 17f26db7b / 30b1aeb3d） |

关键读数（最终权威基线 vs 同 head run1 vs 跨浏览器/软件记录 vs 历史参考）：

| 指标 | 权威基线（clean `68854b9b4` Chrome，run2） | 同 head run1 对照 | Edge 159（同 head 跨浏览器记录） | SwiftShader 软件（同 head 记录，不作性能证据） | Phase A 参考（`30b1aeb3d` dirty，历史） |
|---|---:|---:|---:|---:|---:|
| `VirtualMeshDemo.loadMs` | 2572 | 2444 | 2858 | 1415 | 1275 |
| `VirtualMeshMetricsDemo.loadMs` | 1106 | 1041 | 1302 | 1055 | 985 |
| `VirtualMeshMetricsDemo.pipelineTotalMs` | 192.7 | 194.6 | 209.8 | 195.5 | 191.1 |
| `VirtualMeshMetricsDemo.rafP50Ms` | 17.7 | 17.5 | 17.9 | 45.5 | 17.4 |
| `VirtualMeshMetricsDemo.gpuP50Ms`（Shade pass） | 0.036 | 0.13 | 0.036 | 12.264 | 0.127 |
| `VirtualMeshStreamingDemo.loadMs` | 1240 | 1332 | 1326 | 1412 | 1017 |
| `VirtualMeshStreamingDemo.firstConvergedMs` | 737.9 | 743.1 | 778.4 | 802.7 | 524.4 |
| `VirtualMeshStreamingDemo.bootstrapMs` | 192.4 | 200.4 | 191.2 | 13.8（同服务复用，已预热） | 10.1 |
| `VirtualMeshStreamingDemo.rangeRequestsTotal` | 28 | 28 | 28 | 28 | 28 |
| `VirtualMeshStreamingDemo.rangeBytesFetched` | 696,569 | 696,569 | 696,569 | 696,569 | 707,129 |
| `VirtualMeshStreamingDemo.decodedPages`（CRC 校验通过） | 104 / 200 | 104 / 200 | 104 / 200 | 104 / 200 | 104 / 200 |
| `VirtualMeshStreamingDemo.workerDecodeMs`（4 workers） | 231.3 | 246.6 | 228.2 | 323.6 | 225.4 |
| 硬门禁 / 性能阈值判定 | 29/29；15/15 + 22/22 PASS | 29/29；22/22 PASS | 29/29；硬门禁 12/12（未开截图）；22 项 `SKIP(cross-env)` | 29/29；硬门禁 12/12；22 项 `SKIP(software-renderer)` | 29/29；15/15 + 22/22 PASS |

> 软件渲染的 `gpuP50=12.264 ms` / `rafP50=45.5 ms` 与硬件 `0.036 ms` / `17.7 ms` 相差两个数量级——这正是「软件 WebGPU 只做功能冒烟、不作性能证据」的实测依据，也是比较器在软件环境跳过性能阈值的原因。
> Edge/SwiftShader 基准记录未传 `--screenshots`，因此比较器硬门禁为 12/12（无 3 项截图亮像素检查）；硬件权威运行开启截图，硬门禁 15/15。Edge 记录由独立全新 dev server 采集（`Demo.loadMs=2858`、`bootstrapMs=191.2`）；SwiftShader 记录复用了同一已预热 dev server（`Demo.loadMs=1415`、`bootstrapMs=13.8`），均不作性能阈值证据。

### 3.2 历史采样（仅历史记录，不再作为当前阈值来源）

- **合并 #1093 前采样（已被替代）**：`adda5c00182ed1c289f9bc8fcbc10bf2d9860c92`（合并 #1091 后、#1093 前）run1/run2：`Demo.loadMs` 2314 / 2281；`Metrics.loadMs` 1096 / 1024；`pipelineTotalMs` 199.6 / 201.2；`rafP50` 17.7 / 17.8；`gpuP50` 0.126 / 0.126；`Streaming.loadMs` 1307 / 1385；`firstConvergedMs` 737.7 / 751.2；`rangeBytesFetched` 696,569；`decodedPages` 104；`workerDecodeMs` 246.3 / 220.1。仅作历史记录；完整旧读数见 git 历史与 pr-screenshots `1063b-v2/bench-v2-*`（旧 `1063b/` 为更早 17f26db7b 采样）。
- **合并 #1091 前采样（已被替代）**：`17f26db7bd5279a2b918578d42fab9b60658c304` 上 run1/run2（UTC 06:07 / 06:10，`workingTreeDirtyAtRun=false`）读数：`Demo.loadMs` 2411 / 2300；`Metrics.loadMs` 1038 / 1064；`pipelineTotalMs` 198.5 / 205.6；`rafP50` 17.6 / 17.9；`gpuP50` 0.036 / 0.036；`Streaming.loadMs` 1245 / 1331；`firstConvergedMs` 737.4 / 836.1；`bootstrapMs` 196.3 / 193.2；`rangeBytesFetched` 696,569 / 696,569；`decodedPages` 104 / 104；`workerDecodeMs` 238.7 / 315。该采样发生在 `5a3507077` 合并 origin/master `e3a642bc1`（#1091 运行时/流式 34 文件）**之前**，未覆盖最终代码线，**仅作历史记录**；完整旧读数见 git 历史（commit `d8f753eef`）与 pr-screenshots `1063b/bench.json`/`bench2.json`。
- **Phase A 参考基线**：在 `30b1aeb3d` 上运行、工作树含未提交改动（`gitHeadAtRun=30b1aeb3d`、`workingTreeDirtyAtRun=true`），且 `vm-asset-pipeline` report 的 `meta.gitHead=null`（WSL 内未取到 git 头）；pr-screenshots `1063/` 的 `1063-bench*.json` 与 `1063-asset-pipeline-report.json` 同为该参考运行。其样本为 `citadel_128.vgc` v1.0（707,129 B Range）、预热 dev server，与当前权威基线口径不同，仅作历史对照。
- 旧读数不再被 `validateBaseline` 接受（`baselineKind`/`workingTreeDirtyAtRun`/40 位 head 校验会拒绝）；**当前 `docs/benchmarks/1063-virtual-mesh-bench-baseline.json` 的 `referenceRun` 只指向最终权威采样 `68854b9b4`**，历史采样仅以摘要记于 `referenceRun.history` 与本节。

## 4. 阈值口径

- **公式**：`limit = max(baseline × maxRatio, baseline + allowance)`；`baseline` 必须与 `referenceRun.metrics` 中同一指标的参考读数一致（`--check-baseline` 校验，防止阈值与读数脱节）。
- **权威基线绑定（Phase B 加固）**：`validateBaseline` 强制：
  1. `baselineKind === 'authoritative'`；
  2. `referenceRun.gitHeadAtRun` 为 40 位小写 commit sha；
  3. `referenceRun.workingTreeDirtyAtRun === false`（必须是干净工作树跑出的读数）；
  4. `referenceRun.measuredAt` 为有效 ISO 时间；
  5. 原 Phase A 既有判据不变：`environment.software=false`、硬门禁常量固定（资产 sha256/字节、源三角形/簇/页等）、`maxRatio>1`、`allowance>=0`、中文理由、阈值键合法且与参考读数一致。
- **判定条件**：
  1. 硬门禁始终执行（软件渲染/跨环境/真实 GPU 都一样）；
  2. 性能阈值仅在 `measured.environment.software === false` 且环境指纹（`platform` + `browser.name` + `browser.version` + `adapterInfo`）与参考环境一致时判定；
  3. 软件渲染 → 全部 `SKIP(software-renderer)`；跨机/跨浏览器/跨 GPU → 全部 `SKIP(cross-env(...))`；`--enforce-perf` 可强制按参考阈值比较（仅调试用，不作为跨机验收）。
- **为什么阈值不收紧到窄容差**：加载/帧时/GPU timestamp 受 CPU 调度、驱动缓存、GPU 频率与功耗影响（#1056 记录 GPU timestamp p50 0.217–2.140 ms；本批最终采样 `gpuP50` 0.036 ms，run1 为 0.13 ms）；阈值用于拦截**数量级/结构性回归**（流式整包回退、GPU 路径退化、重复解码），而非宣称跨机性能达标。Phase B 把基线读数与阈值 baseline 同步到最终权威运行值（如 `rangeBytesFetched` 696,569、`bootstrapMs` 192.4），未放宽 `maxRatio`/`allowance` 策略。
- **与 VM 数字的关系**：不采用 webgpu-virtual-mesh（VM）公开数字（5 world SSIM 0.9921 / PSNR 39.80 dB / 787 FPS）作为目标或阈值——场景、资产、管线与口径均不可比，仅作口径参考；同资产同相机 1:1 结果见 [virtual-mesh-same-asset.md](./virtual-mesh-same-asset.md)。

### 4.1 22 项性能阈值明细（权威基线）

| 指标 | baseline | maxRatio | allowance | limit | 口径/理由 |
|---|---:|---:|---:|---:|---|
| `VirtualMeshDemo.loadMs` | 2572 | 2.5 | 1500 | 6430 | 演示页冷加载墙钟（含全新 dev server 首次模块编译，实测 2.3–2.6 s；Phase A 复用已预热 server 时约 1.3 s）；环境相关，允许 2.5 倍或 +1500 ms |
| `VirtualMeshMetricsDemo.loadMs` | 1106 | 2.5 | 1500 | 2765 | 指标页冷加载墙钟；同机同浏览器口径，跨机跳过阈值 |
| `VirtualMeshMetricsDemo.pipelineTotalMs` | 192.7 | 3 | 600 | 792.7 | 页面内部 fetch+parse+decode+unpack+baseline+hash+upload 合计；抖动来自 CPU 调度 |
| `VirtualMeshMetricsDemo.coldFetchMs` | 10.3 | 4 | 300 | 310.3 | 冷缓存 fetch 耗时（2.36 MiB 本地 dev server）；含磁盘/缓存抖动，允许 +300 ms |
| `VirtualMeshMetricsDemo.initToFirstFrameMs` | 356 | 3 | 1000 | 1356 | 初始化到首帧墙钟；首帧着色器/管线编译受驱动缓存影响，允许 3 倍或 +1000 ms |
| `VirtualMeshMetricsDemo.rafP50Ms` | 17.7 | 2 | 8 | 35.4 | 视角 A 虚拟几何连续渲染 120 帧 rAF 帧时 p50；60 Hz vsync 上限 16.7 ms，允许 2 倍或 +8 ms |
| `VirtualMeshMetricsDemo.rafP95Ms` | 18.4 | 2 | 10 | 36.8 | rAF 帧时 p95；允许尾帧抖动 2 倍或 +10 ms |
| `VirtualMeshMetricsDemo.cpuFrameP50Ms` | 1 | 3 | 3 | 4 | 主线程 CPU 帧时 p50（ticker 回调）；亚毫秒级指标，允许 +3 ms 吸收调度噪声 |
| `VirtualMeshMetricsDemo.submitP50Ms` | 0.7 | 4 | 2 | 2.8 | webgpu.submit 调用耗时 p50；亚毫秒级指标，允许 +2 ms |
| `VirtualMeshMetricsDemo.gpuP50Ms` | 0.036 | 5 | 3 | 3.036 | GPU timestamp 仅 VirtualMeshShade RenderPass；#1056 实测 p50 0.217–2.140 ms 波动大，允许 +3 ms 且只做同机趋势 |
| `VirtualMeshMetricsDemo.gpuP95Ms` | 0.149 | 5 | 3 | 3.149 | GPU timestamp p95；同上，波动大，跨机不判定 |
| `VirtualMeshMetricsDemo.warmFetchMs` | 2.5 | 5 | 200 | 202.5 | Cache Storage 热缓存读取 fetch；基准 2.5 ms，允许 5 倍或 +200 ms |
| `VirtualMeshMetricsDemo.warmLoadMs` | 989 | 2.5 | 1500 | 2489 | 热缓存场景冷墙钟（?assetCache=1 命中后重新加载）；允许 2.5 倍或 +1500 ms |
| `VirtualMeshStreamingDemo.loadMs` | 1240 | 2.5 | 1500 | 3100 | 流式页冷加载墙钟（含引导/Worker/首帧/收敛）；允许 2.5 倍或 +1500 ms |
| `VirtualMeshStreamingDemo.loadElapsedMs` | 261.3 | 4 | 500 | 1045.2 | 页面内部加载初始化耗时；允许 4 倍或 +500 ms |
| `VirtualMeshStreamingDemo.firstConvergedMs` | 737.9 | 3 | 1500 | 2237.9 | 流式首次收敛墙钟（含 GPU feedback 回读与 26 slice 解码安装）；允许 3 倍或 +1500 ms |
| `VirtualMeshStreamingDemo.bootstrapMs` | 192.4 | 5 | 300 | 962 | VGC1 引导前缀（Range 206）耗时；全新 dev server 首次按需编码 VGC1 时约 192 ms（Phase A 预热后约 10 ms）；允许 5 倍或 +300 ms |
| `VirtualMeshStreamingDemo.rangeRequestsTotal` | 28 | 1.5 | 8 | 42 | 首次收敛 Range 请求数（基准 28）；需求应稳定，超过 1.5 倍或 +8 视为选择/缓存回归 |
| `VirtualMeshStreamingDemo.rangeBytesFetched` | 696569 | 1.5 | 150000 | 1044853.5 | 首次收敛 Range 传输字节（基准 696,569 B；VGC1 v1.1/VMR3 整包 1,254,817 B）；阈值上限约 1.04 MB 可捕获整包回退 |
| `VirtualMeshStreamingDemo.workerDecodeMs` | 231.3 | 3 | 300 | 693.9 | Worker 解码耗时（4 workers 并发，基准约 231 ms）；CPU 相关，允许 3 倍或 +300 ms |
| `VirtualMeshStreamingDemo.sliceDecodeMs` | 231.3 | 3 | 300 | 693.9 | slice 解码/往返总耗时；与 workerDecodeMs 同源，允许 3 倍或 +300 ms |
| `VirtualMeshStreamingDemo.workerJobs` | 27 | 2 | 10 | 54 | Worker 解码任务数（基准 27）；允许 2 倍或 +10 捕获重复解码/缓存失效回归 |

### 4.2 硬门禁常量（`hardExpectations`，防基线被悄悄放宽）

`assetFile=packages/feng3d/examples/resources/virtual-mesh/citadel_128.vgm`、`assetBytes=2470327`、`assetSha256=7c937be1…e12646`、`metricsSourceTriangles=196608`、`metricsTotalClusters=3520`、`metricsTotalPages=200`、`streamingPages=200`、`streamingRangeFullResponses=0`、`streamingWorkerMode=worker`、`minLitPixels=20000`、`minChecks=29`。

比较器会重新从实测 JSON 校验这些常量（即使实测 `checks` 被伪造也过不了），并校验实测 `checks` 全部通过且数量 ≥29、`summary.result=PASS`；基线自身若被删除/阈值 `maxRatio<=1`/缺中文理由/指标键拼错/与参考读数不一致/非权威绑定，`--check-baseline` 直接失败。

### 4.3 10M+ 与大资产跨机基准说明（Phase B 记录，Phase C 执行）

- **不重复造基准**：10M+ 资产 `citadel_1024.vgm`（`vgm-builder --preset citadel --res 1024`，程序化预设、无第三方素材，154,191,370 B / 147.05 MiB / sha256 `a3c73822…d746`，源三角形 12,582,912、簇 226,443、页 11,708）**不入库**，生成方式与既有 #1056/#1059/#1060/#1075 数据见对应文档。
- **本机/临时生成步骤（不入库）**：
  ```bash
  # 1) 生成（Linux/WSL2 g++ + OpenMP；输出到被 .gitignore 忽略的 tools/vgm-offline/out/）
  bash tools/vgm-offline/build-asset.sh --preset citadel --res 1024 --out tools/vgm-offline/out/citadel_1024.vgm
  # 2) 离线编解码/资产体积基准（#1060/#1060 Phase B 脚本，已支持 10M+ 输入参数）
  node scripts/bench-virtual-mesh-codec.mjs --asset citadel_1024=tools/vgm-offline/out/citadel_1024.vgm
  node scripts/bench-virtual-mesh-assets.mjs --citadel-1024 tools/vgm-offline/out/citadel_1024.vgm
  # 3) 运行时/流式（示例页按 manifest 自动选择本地 10M+ 资产，或显式 ?asset=）
  #    http://127.0.0.1:3000/src/renderer/VirtualMeshMetricsDemo.html?asset=/virtual-mesh/citadel_1024.vgm
  ```
- **跨机口径方案（Phase C）**：权威基线基础设施（`bench-virtual-mesh-m2` + 比较器 + 干净 head 校验 + artifact 交接）已可复用；Phase C 在自托管 GPU runner 上为每类环境（Windows NVIDIA/AMD/Intel、Linux 硬件 GPU、macOS/Safari、Firefox、Android 真机）建立**按环境分基线**（新增 `environmentKey` 与独立 baseline JSON，避免把不可比机器塞进同一容差），10M+ 吞吐/内存/流式指标沿用 #1056/#1059 采集协议并固定 `citadel_1024` sha256 输入；本轮未在本机生成/运行 10M+（本机无可用 g++/WSL，且 10M+ 生成/采集超出本轮时间盒与入库约束），因此**不虚报 10M+ 权威读数**。

## 5. 命令

```bash
# 1) 采集（干净工作树；先启动 dev server 或用 --serve；端口可显式指定避免并行工作树冲突）
npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3000 --strictPort
npm run bench:virtual-mesh:m2 -- --out tmp/vm-bench/bench.json --screenshots tmp/vm-1063b-evidence/bench

# 2) 比较（硬门禁始终执行；同环境真实 GPU 判定 22 项性能阈值；软件/跨环境打印 SKIP 原因）
node scripts/check-virtual-mesh-bench.mjs --measured tmp/vm-bench/bench.json --json tmp/vm-bench/compare.json

# 3) 基线文件离线校验（CI virtual-mesh-assets job 执行；强制权威绑定）
npm run check:virtual-mesh-bench

# 4) 比较器/适配器单测（10 + 5 + 6 条；由全量 vitest 自动收集）
npx vitest run scripts/test/virtualMeshBenchThresholds.spec.ts scripts/test/virtualMeshBenchThresholdsEdge.spec.ts scripts/test/virtualMeshSoftwareAdapter.spec.ts

# 5) 跨浏览器/软件记录（可选；比较器默认跳过性能阈值）
node scripts/bench-virtual-mesh-m2.mjs --browser msedge --out tmp/vm-bench/bench-edge.json
node scripts/bench-virtual-mesh-m2.mjs --adapter swiftshader --allow-software --warmup 10 --frames 30 --out tmp/vm-bench/bench-swiftshader.json
```

预期输出：干净 head 真实 GPU `RESULT: PASS (29/29 checks)`；比较器打印硬门禁表（同参考环境 `15/15 PASS`，未开截图 `12/12`）与性能阈值表（`PASS 22/22` 或 `SKIP 22: software-renderer / cross-env(...)`）；`--check-baseline` 输出 `虚拟几何性能基线合法`（22 项性能阈值）。

## 6. 限制与 Phase C 映射

- **同机同浏览器才判定性能阈值**：跨 GPU/OS/浏览器版本默认跳过；按环境分基线与自托管 GPU perf runner 留 Phase C。
- **资产规模**：本基准使用 `citadel_128`（196,608 源三角形）保证入库小、耗时可控；10M+ 说明见 §4.3，跨机权威执行留 Phase C。
- **GPU timestamp 范围与波动**：仅 `VirtualMeshShade` RenderPass（非整帧），波动大；阈值宽容差且仅同机趋势；不将 VM 787 FPS 等不可比数字当目标。
- **软件渲染**：SwiftShader 仅用于 CI 功能/硬门禁冒烟，不参与性能阈值；本地强制 `--adapter swiftshader` 的耗时已实测与硬件差两个数量级。
- **权威基线绑定**：`validateBaseline` 拒绝非干净 head / 脏工作树 / 非 authoritative 基线；更新基线必须先在干净 head 上按 §5 采集，再提交本 JSON/CSV 与文档。
- **#1063 保持 OPEN**：本文件与 #1056/#1059/#1060/#1061 既有数据共同构成 Phase A + Phase B 性能基线；Phase C 剩余项见 [virtual-mesh-ci-matrix.md](./virtual-mesh-ci-matrix.md) §7。

## 7. Phase C 画质/10M+ 自动门禁与阈值（#1061 Phase C 增量）

> 本节只新增 Phase C 的画质/10M+ 阈值与本地实测摘要；§1–§6 的 #1063 Phase A/B 性能基线（`docs/benchmarks/1063-virtual-mesh-bench-baseline.json`、22 项性能阈值、29 项硬门禁）**保持不变**（未改 / 未重采 #1063 权威基线，跨机矩阵/按环境分基线仍留 #1063）。

- **文件与命令**：
  - `docs/benchmarks/1061c-quality-thresholds.json`：`format=f3d-vm-1061c-quality-thresholds/1`，标准资产（`citadel_128.vgm`）与 10M+ 阈值；
  - `docs/benchmarks/1061c-quality-summary.json`：`format=f3d-vm-1061c-quality-summary/1`，实测摘要（commit/环境/各项画质/性能/10M+ 指标；无本机盘符绝对路径/localhost；大资产标记 `inRepo=false`）；
  - 门禁：`npx vitest run packages/virtual-mesh/test/qualityThresholds.spec.ts`（CI 无 GPU 即可跑：阈值/摘要结构 + 逐项数值评测 + 负例）与 `node scripts/check-virtual-mesh-quality-thresholds.mjs`（或 `npm run check:virtual-mesh-quality-thresholds`）；
  - 真实 GPU 采集：`node packages/feng3d/examples/src/renderer/virtualMeshQualityPhaseCVerify.mjs --big`（`--big` 自动探测本地临时 `citadel_1024.vgc`，缺失则 skipped；大资产不入库）。
- **标准资产阈值（`citadel_128.vgm`，1440×840，基线 PBR+自阴影）**：

| 项 | 阈值 | 实测（摘要） |
|---|---|---|
| 非背景覆盖容差（各画质变体 vs 基线） | ≤1200 px | 0 px（全链路 30 px，微三角阈值） |
| FXAA 边缘强梯度均值比（vs 基线 45.309） | ≤0.995 | 0.8201（37.158） |
| FXAA 强差异比例 / 差异像素比例 | ≤0.03 / ≤0.15 | 0.02179 / 0.08337 |
| MSAA 4× 强差异比例 / 差异像素比例 | ≤0.02 / ≤0.15 | 0.00459 / 0.05854 |
| MSAA 4× 边缘强梯度均值比 | ≤1.0 | 0.9582（43.414） |
| MSAA 4× 额外显存 | 精确 1440×840×(8+4)×4 = 58,060,800 B | 58,060,800 B |
| cubemap IBL 强差异比例 | ≥0.005 | 0.10115（平均绝对差 2.179/255） |
| 深度 SSAO 平均绝对差 / 变暗像素 | 0.02..12 / ≥200 | 0.655 / 108,995（变亮 0） |
| 共享主场景阴影图差异像素 / 强差异比例 | ≥100 / <0.1 | 43,633 / 0.01892 |
| GPU 写 DispatchIndirect 参数 | 簇 `[ceil(totalClusters/64),1,1]`；逐三角形 `[ceil(selected/64),1,1]`，GPU==CPU | `[55,1,1]`（3520 簇）/ `[12,1,1]`（763 选中簇） |
| 可见三角形压缩 GPU==CPU / overflow | missing=extra=0 / overflow=0 | 0 / 0（输入 88,727 → 可见 49,371） |
| 提交耗时 p95（基线 / 全链路） | ≤120 ms | 1.90 / 2.20 ms（CPU 提交口径；多次运行 0.8–2.2 ms） |
| 移动端评估（桌面全链路） | 20 项，0 fail | pass 18 / warn 2（android 无真机、BC 特性未请求）/ fail 0 |

- **10M+ 阈值（`citadel_1024.vgc` 不入库；12,582,912 源三角形 / 226,443 簇）**：

| 项 | 阈值 | 实测（摘要） |
|---|---|---|
| 资产/簇 | 12,582,912 / 226,443 | 一致（62,818,296 B，sha256 `d003add9…`，11,708 页） |
| 首帧就绪 | ≤90,000 ms | 10,036 ms（decode 6,894.0 / unpack 1,207.7 ms；本批三次 8,477 / 8,938 / 10,036 ms） |
| 质量资源显存 | ≤40 MiB（41,943,040 B） | 35,781,244 B（含 triCull 8.00 MB + HDR 9.68 MB + Hi-Z 12.90 MB + shadow 4.19 MB + cubemap 24 KB） |
| 设备总显存 | ≤800 MiB（838,860,800 B） | 550.6 MB |
| 簇 cull / 逐三角形 cull DispatchIndirect | `[3539,1,1]` / `[153,1,1]`（GPU==CPU） | 一致（9,785 选中簇） |
| 逐三角形剔除 | 输入 1,017,816 → 可见 421,616；overflow=0；GPU≈CPU 容差≤16 | 可见 421,616 vs CPU 421,614（差 2），missing+extra=4；overflow 0；DrawIndirect `[3,421616,0,0]` |
| 统一态 | 共享阴影（`mode=shared`）+ FXAA + IBL + SSAO 全开、0 error | 满足（submit p95 1.20 ms，GPU timestamp 0.210 ms） |
| 移动端评估（10M+ 非流式） | 20 项 0 fail，推荐档位 medium | pass 17 / warn 3 / fail 0；medium（流式建议 24 MB） |

- **口径声明**：以上阈值来自本仓同机实测留余量（不引用 webgpu-virtual-mesh 公开数字：5 world SSIM 0.9921 / 39.80 dB / 787 FPS 与单资产/单管线口径不可比）；10M+ 摘要为本地单次实测（非跨机权威基线），仅用于防止画质/分发/显存/加载结构性回归；跨机/Android 真机矩阵与按环境分基线仍留 #1063/后续。
