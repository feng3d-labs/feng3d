# 虚拟几何 M2 性能基准与回归阈值（#1063 Phase A）

> 现状：🔶 **Phase A 已落地**（2026-12-17）：新增轻量可重复基准脚本、基线 JSON/CSV、硬门禁 + 环境相关性能阈值比较脚本、9 条比较器单测与 CI 校验；完整跨机/跨 GPU 分环境阈值与 10M+ 资产吞吐基准留 **Phase B**。
>
> 关联 issue：[feng3d-labs/feng3d#1063](https://github.com/feng3d-labs/feng3d/issues/1063)（M2 里程碑 #11；Phase A 部分交付，issue 保持 OPEN）。既有输入：#1056 指标采集与数据（[virtual-mesh-benchmarks.md](./virtual-mesh-benchmarks.md)）、#1059 流式基准（[virtual-mesh-streaming.md](./virtual-mesh-streaming.md)）、#1060 编解码基准（[virtual-mesh-codec.md](./virtual-mesh-codec.md)）、#1061 画质验证（[virtual-mesh-quality.md](./virtual-mesh-quality.md)）、#1075 同资产对比（[virtual-mesh-same-asset.md](./virtual-mesh-same-asset.md)）、#1076 轻量预览资产。验证矩阵与 e2e 基线见 [virtual-mesh-ci-matrix.md](./virtual-mesh-ci-matrix.md)。

## 1. 范围与文件

| 文件 | 作用 |
|---|---|
| `scripts/bench-virtual-mesh-m2.mjs` | M2 轻量基准：`citadel_128.vgm` × 3 个示例页；输出 JSON（`feng3d-vm-bench-m2/1`）+ 摘要 CSV + 可选截图/日志；同脚本支持 `--browser chrome\|msedge`、`--adapter d3d12\|swiftshader`、`--allow-software`、`--serve` |
| `docs/benchmarks/1063-virtual-mesh-bench-baseline.json` | 基线：参考环境 + 参考读数 + 硬门禁常量 + 22 项性能阈值（约 9.5 KB，入库） |
| `docs/benchmarks/1063-virtual-mesh-bench.csv` | 本次参考运行指标摘要（约 1.1 KB，入库） |
| `scripts/check-virtual-mesh-bench.mjs` | `--check-baseline`（离线校验基线 schema/阈值/脱节）；`--measured <json>`（硬门禁 + 环境相关性能阈值比较）；导出纯函数供单测 |
| `scripts/test/virtualMeshBenchThresholds.spec.ts` | 9 条比较器单测：基线合法/阈值公式/同环境通过/性能回归可发现/流式整包回退可发现/软件环境跳过/跨环境跳过/软件环境硬门禁不放松/基线防漂移 |
| `packages/feng3d/examples/resources/virtual-mesh/citadel_128.vgm` | 唯一入库 `.vgm` 预览资产（2,470,327 B / sha256 `7c937be174eb659449032be0dd930bdb63c210148eaf7f83332fc12395e12646`）；大资产不入库 |

## 2. 基准协议（`scripts/bench-virtual-mesh-m2.mjs`）

- **环境**：Node 22 + Playwright 1.62 + 本机 Chrome/Edge headless；视口 1440×840、DPR=1；启动参数 `--enable-unsafe-webgpu --ignore-gpu-blocklist --enable-unsafe-swiftshader --no-sandbox --disable-dev-shm-usage`（可加 `--adapter` 强制 D3D12/SwiftShader）。
- **三个页面**（同 `citadel_128.vgm`，干净 clone 可直接运行）：
  1. `VirtualMeshDemo`：冷加载、CPU 参考校验（父簇互斥冲突=0）、GPU 回读 `visibleTriangles`、截图亮像素；
  2. `VirtualMeshMetricsDemo`：冷缓存加载分项（fetch/parse/decode/unpack/baseline/hash/upload、`initToFirstFrameMs`、`pipelineTotalMs`）、视角 A 虚拟几何采样（`--warmup 30 --frames 120 --runs 1`：rAF p50/p95、CPU 帧时 p50、`webgpu.submit` p50、GPU timestamp p50/p95（仅 `VirtualMeshShade` RenderPass，需 `timestamp-query`））、`readGpuStats`/`verifyCpuReference`、`?assetCache=1` Cache Storage 热缓存（fill → warm：`fillFetchMs`/`warmFetchMs`/`assetCache.hit`）；
  3. `VirtualMeshStreamingDemo`：VGC1 Range 206 + Worker 解码 + 页池/反馈收敛（`waitForConverged`）后的 `rangeRequestsTotal`/`rangeBytesFetched`/`workerMode`/`workerDecodeMs`/`sliceDecodeMs`/`decodedPages`/`integrity`（200 页 CRC 校验）、`fullResponses=0`、`fullFallbacks=0`、`unpackMismatchCount=0`、`verifyCpuReference`。
- **统计口径**：nearest-rank percentile（与 #1056/`scripts/bench-virtual-mesh.mjs` 一致）；输出中不含逐帧原始数组（保持 JSON 小型）。
- **硬门禁（29 项，始终执行）**：资产 sha256/字节、三页非回退且页面诊断与 Playwright 收集的 console/page/validation error 为 0（软件渲染下仅放行 device/gpu/instance dropped 环境噪声）、源三角形 196,608 / 簇 3,520 / 页 200、Metrics 采样帧数 120/120 与 CPU 参考校验通过、流式收敛/页 CRC/Worker/Range 206 无整包回退/解包 0 mismatch、画布亮像素（截图开启时）。任一项失败 → 基准脚本退出码 1、实测 `summary.result=FAIL`，比较器硬门禁失败。

## 3. 参考数据与基线溯源

| 项 | 值 |
|---|---|
| 采样时间 | 2026-12-17 |
| 采样代码 | `feat/virtual-mesh-m2-engineering`（base `origin/master=30b1aeb3d`；`referenceRun.gitHeadAtRun=30b1aeb3d`、`workingTreeDirtyAtRun=true` 已如实写入基线 JSON）——**Phase A 参考基线**：在 base 上运行、工作树含本批未提交改动，**不是干净 head 的权威基线**；权威基线留 Phase B 在干净 checkout head 重跑并更新 JSON（pr-screenshots 的 `1063-bench*.json` 与 `vm-asset-pipeline` report 的 `meta.gitHead=null` 同理为 Phase A 参考运行） |
| 环境 | Windows 10 Pro 19045 · Intel i7-10700F（16 线程）· 48 GB · Node v22.24.0 · Chrome 159.0.8154.60 headless · adapter `nvidia / ampere /  / `（RTX 3070，驱动 32.0.15.6094）· `software=false` · `timestamp-query` 可用 |
| 命令 | `node scripts/bench-virtual-mesh-m2.mjs --out tmp/vm-bench/bench.json --screenshots tmp/vm-1063-evidence/bench` |
| 结果 | `RESULT: PASS (29/29 checks)`；比较器硬门禁 15/15 + 性能阈值 **22/22 PASS** |

关键读数（与基线 JSON / CSV 一致；`docs/benchmarks/1063-virtual-mesh-bench.csv` 为精简长表）：

| 指标 | 硬件 Chrome（基线） | Edge 159（跨浏览器记录） | SwiftShader 软件（记录，不作性能证据） |
|---|---:|---:|---:|
| `VirtualMeshDemo.loadMs` | 1275 | 1635 | 1417 |
| `VirtualMeshMetricsDemo.loadMs` | 985 | 1056 | 1075 |
| `VirtualMeshMetricsDemo.pipelineTotalMs` | 191.1 | 194.1 | 227.7 |
| `VirtualMeshMetricsDemo.rafP50Ms` | 17.4 | 17.5 | 43 |
| `VirtualMeshMetricsDemo.gpuP50Ms`（Shade pass） | 0.127 | 0.036 | 12.179 |
| `VirtualMeshStreamingDemo.loadMs` | 1017 | 1164 | 1306 |
| `VirtualMeshStreamingDemo.firstConvergedMs` | 524.4 | 622.1 | 744.9 |
| `VirtualMeshStreamingDemo.rangeRequestsTotal` | 28 | 28 | 28 |
| `VirtualMeshStreamingDemo.rangeBytesFetched` | 707,129 | 707,129 | 707,129 |
| `VirtualMeshStreamingDemo.decodedPages`（CRC 校验通过） | 104 / 200 | 104 / 200 | 104 / 200 |
| `VirtualMeshStreamingDemo.workerDecodeMs`（4 workers） | 225.4 | 259.8 | 333.3 |
| 硬门禁 / 性能阈值判定 | 29/29；22/22 PASS | 29/29；22 项 `SKIP(cross-env)` | 29/29；22 项 `SKIP(software-renderer)` |

> 软件渲染的 `gpuP50=12.179 ms` / `rafP50=43 ms` 与硬件 `0.127 ms` / `17.4 ms` 相差两个数量级——这正是「软件 WebGPU 只做功能冒烟、不作性能证据」的实测依据，也是比较器在软件环境跳过性能阈值的原因。

## 4. 阈值口径

- **公式**：`limit = max(baseline × maxRatio, baseline + allowance)`；`baseline` 必须与 `referenceRun.metrics` 中同一指标的参考读数一致（`--check-baseline` 校验，防止阈值与读数脱节）。
- **判定条件**：
  1. 硬门禁始终执行（软件渲染/跨环境/真实 GPU 都一样）；
  2. 性能阈值仅在 `measured.environment.software === false` 且环境指纹（`platform` + `browser.name` + `browser.version` + `adapterInfo`）与参考环境一致时判定；
  3. 软件渲染 → 全部 `SKIP(software-renderer)`；跨机/跨浏览器/跨 GPU → 全部 `SKIP(cross-env(...))`；`--enforce-perf` 可强制按参考阈值比较（仅调试用，不作为跨机验收）。
- **为什么不把阈值收紧到窄容差**：加载/帧时/GPU timestamp 受 CPU 调度、驱动缓存、GPU 频率与功耗影响（#1056 记录 GPU timestamp p50 0.217–2.140 ms）；阈值用于拦截**数量级/结构性回归**（如流式整包回退、GPU 路径退化、重复解码），而非宣称跨机性能达标。
- **与 VM 数字的关系**：不采用 webgpu-virtual-mesh（VM）公开数字（5 world SSIM 0.9921 / PSNR 39.80 dB / 787 FPS）作为目标或阈值——场景（VM 5 world 107.48M/253.2M 多资产 vs 本仓单资产 196,608 源三角形）、资产、渲染管线与采集口径均不可比，仅作口径参考；同资产同相机 1:1 结果见 [virtual-mesh-same-asset.md](./virtual-mesh-same-asset.md)。

### 4.1 22 项性能阈值明细

| 指标 | baseline | maxRatio | allowance | limit | 口径/理由 |
|---|---:|---:|---:|---:|---|
| `VirtualMeshDemo.loadMs` | 1275 | 2.5 | 1500 | 3187.5 | 演示页冷加载墙钟（含 dev server 首次模块编译）；环境相关，允许 2.5 倍或 +1500 ms |
| `VirtualMeshMetricsDemo.loadMs` | 985 | 2.5 | 1500 | 2485 | 指标页冷加载墙钟；同机同浏览器口径，跨机跳过阈值 |
| `VirtualMeshMetricsDemo.pipelineTotalMs` | 191.1 | 3 | 600 | 791.1 | 页面内部 fetch+parse+decode+unpack+baseline+hash+upload 合计；抖动来自 CPU 调度 |
| `VirtualMeshMetricsDemo.coldFetchMs` | 9.3 | 4 | 300 | 309.3 | 冷缓存 fetch 耗时（2.36 MiB 本地 dev server）；含磁盘/缓存抖动，允许 +300 ms |
| `VirtualMeshMetricsDemo.initToFirstFrameMs` | 347.6 | 3 | 1000 | 1347.6 | 初始化到首帧墙钟；首帧着色器/管线编译受驱动缓存影响，允许 3 倍或 +1000 ms |
| `VirtualMeshMetricsDemo.rafP50Ms` | 17.4 | 2 | 8 | 34.8 | 视角 A 虚拟几何连续渲染 120 帧 rAF 帧时 p50；60 Hz vsync 上限 16.7 ms，允许 2 倍或 +8 ms |
| `VirtualMeshMetricsDemo.rafP95Ms` | 17.9 | 2 | 10 | 35.8 | rAF 帧时 p95；允许尾帧抖动 2 倍或 +10 ms |
| `VirtualMeshMetricsDemo.cpuFrameP50Ms` | 0.9 | 3 | 3 | 3.9 | 主线程 CPU 帧时 p50（ticker 回调）；亚毫秒级指标，允许 +3 ms 吸收调度噪声 |
| `VirtualMeshMetricsDemo.submitP50Ms` | 0.7 | 4 | 2 | 2.8 | webgpu.submit 调用耗时 p50；亚毫秒级指标，允许 +2 ms |
| `VirtualMeshMetricsDemo.gpuP50Ms` | 0.127 | 5 | 3 | 3.13 | GPU timestamp 仅 VirtualMeshShade RenderPass；#1056 实测 p50 0.217–2.140 ms 波动大，允许 +3 ms 且只做同机趋势 |
| `VirtualMeshMetricsDemo.gpuP95Ms` | 0.149 | 5 | 3 | 3.15 | GPU timestamp p95；同上，波动大，跨机不判定 |
| `VirtualMeshMetricsDemo.warmFetchMs` | 2.7 | 5 | 200 | 202.7 | Cache Storage 热缓存读取 fetch；基准 2.7 ms，允许 5 倍或 +200 ms |
| `VirtualMeshMetricsDemo.warmLoadMs` | 959 | 2.5 | 1500 | 2459 | 热缓存场景冷墙钟（?assetCache=1 命中后重新加载）；允许 2.5 倍或 +1500 ms |
| `VirtualMeshStreamingDemo.loadMs` | 1017 | 2.5 | 1500 | 2542.5 | 流式页冷加载墙钟（含引导/Worker/首帧/收敛）；允许 2.5 倍或 +1500 ms |
| `VirtualMeshStreamingDemo.loadElapsedMs` | 70.4 | 4 | 500 | 570.4 | 页面内部加载初始化耗时；允许 4 倍或 +500 ms |
| `VirtualMeshStreamingDemo.firstConvergedMs` | 524.4 | 3 | 1500 | 2024.4 | 流式首次收敛墙钟（含 GPU feedback 回读与 26 slice 解码安装）；允许 3 倍或 +1500 ms |
| `VirtualMeshStreamingDemo.bootstrapMs` | 10.1 | 5 | 300 | 310.1 | VGC1 引导前缀（Range 206）耗时；允许 5 倍或 +300 ms |
| `VirtualMeshStreamingDemo.rangeRequestsTotal` | 28 | 1.5 | 8 | 42 | 首次收敛 Range 请求数（基准 28）；需求应稳定，超过 1.5 倍或 +8 视为选择/缓存回归 |
| `VirtualMeshStreamingDemo.rangeBytesFetched` | 707129 | 1.5 | 150000 | 1060693.5 | 首次收敛 Range 传输字节（基准 707,129 B）；整包 VGC 为 1,265,377 B，阈值上限约 1.06 MB 可捕获整包回退 |
| `VirtualMeshStreamingDemo.workerDecodeMs` | 225.4 | 3 | 300 | 676.2 | Worker 解码耗时（4 workers 并发，基准约 225 ms）；CPU 相关，允许 3 倍或 +300 ms |
| `VirtualMeshStreamingDemo.sliceDecodeMs` | 225.4 | 3 | 300 | 676.2 | slice 解码/往返总耗时；与 workerDecodeMs 同源，允许 3 倍或 +300 ms |
| `VirtualMeshStreamingDemo.workerJobs` | 27 | 2 | 10 | 54 | Worker 解码任务数（基准 27）；允许 2 倍或 +10 捕获重复解码/缓存失效回归 |

### 4.2 硬门禁常量（`hardExpectations`，防基线被悄悄放宽）

`assetFile=packages/feng3d/examples/resources/virtual-mesh/citadel_128.vgm`、`assetBytes=2470327`、`assetSha256=7c937be1…e12646`、`metricsSourceTriangles=196608`、`metricsTotalClusters=3520`、`metricsTotalPages=200`、`streamingPages=200`、`streamingRangeFullResponses=0`、`streamingWorkerMode=worker`、`minLitPixels=20000`、`minChecks=29`。

比较器会重新从实测 JSON 校验这些常量（即使实测 `checks` 被伪造也过不了），并校验实测 `checks` 全部通过且数量 ≥29、`summary.result=PASS`；基线自身若被删除/阈值 `maxRatio<=1`/缺中文理由/指标键拼错/与参考读数不一致，`--check-baseline` 直接失败。

## 5. 命令

```bash
# 1) 采集（需先启动 dev server；或加 --serve；无 GPU 时加 --adapter swiftshader --allow-software）
npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3000 --strictPort
npm run bench:virtual-mesh:m2 -- --out tmp/vm-bench/bench.json --screenshots tmp/vm-1063-evidence/bench

# 2) 比较（硬门禁始终执行；同环境真实 GPU 判定 22 项性能阈值；软件/跨环境打印 SKIP 原因）
node scripts/check-virtual-mesh-bench.mjs --measured tmp/vm-bench/bench.json --json tmp/vm-bench/compare.json

# 3) 基线文件离线校验（CI virtual-mesh-assets job 执行）
npm run check:virtual-mesh-bench

# 4) 比较器单测（9 条；由全量 vitest 自动收集）
npx vitest run scripts/test/virtualMeshBenchThresholds.spec.ts

# 5) 跨浏览器/软件记录（可选；比较器默认跳过性能阈值）
node scripts/bench-virtual-mesh-m2.mjs --browser msedge --out tmp/vm-bench/bench-edge.json
node scripts/bench-virtual-mesh-m2.mjs --adapter swiftshader --allow-software --out tmp/vm-bench/bench-swiftshader.json
```

预期输出：`RESULT: PASS (29/29 checks)`；比较器打印硬门禁表（同参考环境 `15/15 PASS`）与性能阈值表（`PASS 22/22` 或 `SKIP 22: software-renderer / cross-env(...)`）。

## 6. 限制与 Phase B 映射

- **同机同浏览器才判定性能阈值**：跨 GPU/OS/浏览器版本默认跳过（Phase B 按环境分基线或引入自托管 GPU perf runner；阈值跨机稳定化）。
- **资产规模**：本基准使用 `citadel_128`（196,608 源三角形）保证入库小、耗时可控；10M+ `citadel_1024` 吞吐/显存/流式仍以 #1056/#1059 单机数据为参考，跨机自动化留 Phase B。
- **GPU timestamp 范围与波动**：仅 `VirtualMeshShade` RenderPass（非整帧），波动 0.217–2.140 ms 级；阈值宽容差且仅同机趋势；不将 VM 787 FPS 等不可比数字当目标。
- **软件渲染**：SwiftShader 仅用于 CI 功能/硬门禁冒烟，不参与性能阈值；本地强制 `--adapter swiftshader` 的耗时已实测与硬件差两个数量级。
- **#1063 保持 OPEN**：本文件与 #1056/#1059/#1060/#1061 既有数据共同构成 Phase A 性能基线；Phase B 剩余项见 [virtual-mesh-ci-matrix.md](./virtual-mesh-ci-matrix.md) §7。
