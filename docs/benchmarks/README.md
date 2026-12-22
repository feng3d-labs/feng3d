# 虚拟几何指标数据文件说明（元数据）

本目录为 issue #1056、#1075、#1060（Phase A + Phase B + Phase C）、#1059 与同材质同颜色对比（item210，2026-12-22）采集落盘数据（2026-12-16 / 2026-12-17 / 2026-12-22 实测）。#1056 完整口径、数据表与复现步骤见 [../virtual-mesh-benchmarks.md](../virtual-mesh-benchmarks.md)；#1075 同资产同相机 1:1 见 [../virtual-mesh-same-asset.md](../virtual-mesh-same-asset.md)；#1060 Phase A 编解码（Node 22/CPU）见 [../virtual-mesh-codec.md](../virtual-mesh-codec.md)；#1060 Phase B 贴图/世界包/元数据熵压缩见 [../virtual-mesh-world.md](../virtual-mesh-world.md)；#1059 流式加载（Range/Worker/页池/淘汰/反馈）见 [../virtual-mesh-streaming.md](../virtual-mesh-streaming.md)（#1056/#1075/#1059 历史浏览器环境为 Chrome 159 headless / Windows / NVIDIA RTX 3070；#1059 视口 1280×720 DPR=1。注：该历史句仅对应 #1056/#1075/#1059 历史条目；#1060 Phase C canonical GPU 报告仅暴露 adapter vendor `nvidia`/architecture `ampere`（`device` 未暴露），故 Phase C 仅写 `nvidia/ampere`、不写具体 GPU 型号）。

## #1061 核心冲刺 A 渲染/素材/画质齐平基准（2026-12-18 实测）

- `1061d-parity-metrics.json`：**唯一入库口径**（`format=f3d-vm-1061d-parity-metrics/2`；环境 Node v22.24.0 / Windows 10 Pro 19045 / Intel i7-10700F / 48 GB / Chrome 159.0.8154.60 headless / 1440×840 DPR=1 / adapter `nvidia / ampere /  /`，不写具体 GPU 型号）；含
  - `expected`：确定性指标（pinned clean-head `report.json` 的 `canonicalActual` 同构字段：128 场景 GTAO 开/关与阴影 2048² vs 1024² 回退的 diff/PSNR/SSIM、真实 2K/1K AVIF/VTC1/PNG 体积/渲染对比、缺失回退、显存/计数、10M+ 本地 `citadel_1024.vgm` 全开指标、截图统计、相机哈希/参数）；verify 脚本 `--canonical` 逐项校验一致；
  - `timingBounds`：耗时/帧时验收区间（材质加载/整页加载 submit/rAF/gpuDoneWait 等；逐次原始值见 pinned `report.json` 并校验落入区间）；
  - `assets` / `offlineRealAssets`：真实照片级 PBR 素材（Khronos glTF Sample Assets `Models/DamagedHelmet`，CC-BY-4.0，作者 ctxwing / theblueturtle_）2K/1K × PNG / AVIF 4:4:4（`@jsquash/avif@2.1.1`/libavif 1.0.1，仅临时离线工具链）/ VTC1（BC1/BC5/BC4x3/BC1）逐通道体积/PSNR/法线角/sha256；citadel_128/1024 资产哈希；素材与生成产物不入库（`.gitignore` 忽略本地 `resources/virtual-mesh/real/` 与 `*.vgm`）；
  - `verification` / `vmReference`：10/10 headless、新增 16 条单测、25 包类型、99 项许可；VM commit `563e2b04` 参考口径声明（未修改 VM 数字；非同一资产/硬件不直接横比）。
- 脚本：`packages/feng3d/examples/src/renderer/virtualMeshParityVerify.mjs`（`--require-clean --canonical ... --big --offline-metrics ...`；report meta 含 `gitHead`/`workingTreeDirty`/`collectedAt`/资产与截图 sha256/相机参数与哈希/`canonicalCheck`；截图/报告随 `pr-screenshots` 分支 `1061-parity/`，不入库）；离线贴图基准 `tools/vgm-offline/build-real-pbr-bench.mjs`；文档 [`../virtual-mesh-parity-render.md`](../virtual-mesh-parity-render.md)。
- 易误读点：真实素材与 10M+ 资产仅本地临时放置（`.gitignore` 忽略，不入库）；AVIF 离线编解码耗时为 `@jsquash/avif` WASM Node 口径（随 pinned 离线指标归档，正文不引用），浏览器运行时用 Chrome 原生 `createImageBitmap` 解码；`gpuTimestampMs` 仅覆盖 shade/post pass，`gpuDoneWaitMs` 含 vsync/合成抖动，均非跨机性能承诺；Phase C 历史 `1061c-quality-thresholds.json`（10M+ 质量分项 ≤40 MiB）早于 2048² 阴影 + GTAO，本文件为冲刺 A 新口径（10M+ 质量分项 48.43 MiB），历史文件保持不改；Phase A/B/C 历史回归为历史归档/作者本地自述，非本轮独立验证。

## #1059 虚拟几何流式加载基准（2026-12-17 实测，Chrome 159 headless）

- `1059-streaming-bench.json`：环境（Node v22.24.0 / Windows / Chrome 159.0.8154.60 headless / 适配器 nvidia ampere / 1280×720 DPR=1 / 单次运行）、命令（`node scripts/virtual-mesh-streaming-demo.mjs --out tmp/vm-streaming-evidence --report-json docs/benchmarks/1059-streaming-bench.json`）、资产（`citadel_128.vgc` 1,265,377 B / 200 页 / 3,520 簇）、三类场景指标（默认 8 MB 逻辑闭环 / 6 MB 视角切换淘汰 / 2 MB 预算不足）、加载时延对照、像素对照、截图统计与 28 项检查结果。
- `1059-streaming-bench.csv`：指标长表（section / metric / value / unit / note）。
- 易误读点：单资产 `citadel_128`（2.36 MiB VGM → 1.21 MiB VGC）小资产在本机静态整包同步解码 125.5 ms **快于**流式首次收敛 550 ms（含引导/Worker 初始化/3–4 次 feedback 回读/26 个 slice 解码安装），本批流式收益是「主线程零解码阻塞 + 有界显存预算/淘汰 + 按需加载」而非小资产绝对时延；rAF 帧时 p50 17.5 ms 为自动旋转连续 150 帧渲染循环，不是 GPU timestamp；`converged=false` 的 2 MB 场景为预算不足的如实记录，不作为失败掩藏。

## #1059 Phase D 流式紧预算 / Worker 内 fetch / 合并 Range 基准（2026-12-17 实测，Chrome 159 headless）

- `1059d-streaming-phased-browser.json`：**稳定字段摘要**（`format=f3d-vm-streaming-phased-summary/1`，跨运行稳定指标 + 63/63 检查摘要；逐次耗时/像素/相机哈希见 pinned 完整 report）。完整逐项 report（含 `meta.gitHead=最终 head`、`workingTreeDirty=false`、相机 `viewProjection`/哈希、15 张 PNG 统计）由 `scripts/verify-virtual-mesh-streaming-phasec.mjs --out tmp/vm-streaming-phased --large-asset <citadel_1024.vgc> --report-json tmp/vm-streaming-phased/report.json` 在最终 head 干净 checkout 采集，上传 `pr-screenshots` 分支 `1059d/report.json`（commit-pinned raw 见 PR 正文）；含世界回归 + 10M+ `citadel_1024`（62,818,296 B / sha256 `d003add9…`）96/32/36 MB 对照（32 MB 无准入基线 / 准入-only 对照 / 预算感知 LOD 收敛 / 36 MB LOD 收敛）与同相机静止帧画质对比（隐藏 HUD/诊断/状态浮层、viewProjection 哈希一致，强差异约 2%）。
- `1059d-streaming-phased.csv`：上述跨运行稳定指标长表（section / metric / value / unit / note；无 `undefined`；逐次耗时/像素见 pinned 完整 report）。
- 口径：单机单次 headless Chrome 159.0.8154.60 / 1280×720 DPR=1 / adapter nvidia·ampere（不写具体型号）/ 4 Worker / 自适应 ring 32768·65536；VM 数字仅参考不直接横比；大资产不入库、测后删除；截图在 `pr-screenshots` 分支 `1059d/`（15 张 PNG + report.json + run.log，commit-pinned raw 见 PR 正文，run.log 已脱敏 Chrome 路径为 `chrome.exe`）。合并 master #1102 渲染冲刺 A（GTAO/2048² 阴影/真实 PBR+AVIF，见上节）后，本 Phase D 流式增量与 A 的渲染/素材增量均保留；合并后全仓 489 文件（485 passed + 4 skipped）/ 5,237 passed + 5 skipped，`virtual-mesh` 48 文件（44 passed + 4 skipped）/ 356 passed + 4 skipped。

## #1061 核心冲刺 C：GTAO 2-Mip+LDS / BC 直传 mip / 真实素材与 AVIF 默认策略（2026-12-18 实测，Chrome 159.0.8154.60 headless / Node v22.24.0）

- `1061e-parity-metrics.json`：**唯一入库 canonical 口径**（`format=f3d-vm-1061e-parity-metrics/2`）：`expected` 为确定性指标（GTAO 2mip/legacy 画质与显存、阴影、AVIF/PNG/VTC1 体积与渲染差异、BC 直传 vs RGBA8 显存/画质、auto 1K AVIF/noavif 回退、相机哈希、截图统计）与 `timingBounds` 验收区间；环境 Windows 10 Pro 19045 / i7-10700F / 48 GB / Node v22.24.0 / Chrome 159.0.8154.60 / 1440×840 DPR=1 / adapter `nvidia / ampere /  /`（不写具体 GPU 型号）。
- 采集命令（clean checkout，本地真实 2K 与 PNG/VTC1 不入库、1K AVIF 小样随仓库）：
  `node packages/feng3d/examples/src/renderer/virtualMeshParityVerify.mjs --url http://127.0.0.1:3000/src/renderer/VirtualMeshDemo.html --out tmp/vm-parity-evidence --screenshots tmp/vm-parity-evidence --require-clean --offline-metrics tmp/real-assets/out/metrics.json --canonical docs/benchmarks/1061e-parity-metrics.json`
  → 13/13 checks；完整逐项 report（含 `meta.gitHead=最终待审 head`、`workingTreeDirty=false`、相机/截图 sha256、`canonicalCheck`）随 `pr-screenshots` 分支 `1061e/` 归档（commit-pinned raw 链接见 PR 正文；本地 `tmp/` 不入库）。
- 关键确定性数值：GTAO 2mip vs 基线 diff 161,392 px（13.343%，强差异 135,359 / 11.190%，全变暗）、PSNR 22.27 dB / SSIM 0.90538；2mip vs legacy 强差异 59,603（4.927%）、PSNR 28.61 dB；金字塔 1,512,000 B、GTAO 质量分项 43,379,024 B；2K AVIF 1,117,528 B（Cb-null normal 103,764 B）/ VTC1 14,680,320 / PNG 20,358,519，AVIF vs PNG 强差异 1 px / PSNR 53.28 dB / SSIM 0.99987；1K AVIF 335,284 B；BC 直传 2K 4 通道 GPU 字节 19,573,512 B vs RGBA8 89,478,480 B（−78.13%）、纹理显存 59,660,104 vs 129,565,081 B（−53.96%）、画质强差异 6,367 px（0.526%）、PSNR 34.20 dB / SSIM 0.98988。
- 口径/易误读：耗时/帧时随运行波动（`timingBounds` 验收区间；逐次原始值见 pinned report）；`gpuTimestampMs` 仅覆盖 shade/post（GTAO/BC 上传不在内）；BC 直传 2K VTC1 额外 CPU mip 重编码约 +0.7–0.9 s（验收区间与 pinned report 原始值为准）；10M+ 本批未重跑（无本地大资产，沿用冲刺 A/B 数据）；VM 数字仅参考、未修改、不直接横比。

## #1061/#1060 核心冲刺 E2：BC mip Worker / 离线 VTCM 缓存 / 贴图 Worker 解码 / 世界贴图全通道 BC 直传（2026-12-18 实测，Chrome 159.0.8154.60 headless / Node v22.24.0）

- `1061e2-parity-upload.json`：**唯一入库 canonical 口径**（`format=f3d-vm-1061e2-parity-upload/1`）：`expected` 沿用 `1061e-parity-metrics.json` 的确定性指标（GTAO/阴影/AVIF/PNG/VTC1/BC 直传/auto/noavif/相机哈希/截图统计，本次重跑与原 expected 0 差异）并新增 E2 字段：`real.bc.mipE2`（Worker 4/4、主线程阻塞 0、同步 4/4、pregen 4/4 命中 4,893,608 B、GPU 字节/纹理显存、Worker vs 同步与 Worker vs pregen `diffPixels=0`）与 `real.bc.decodeWorkerE2`（AVIF Worker 4/4 vs 主线程 4/4、`diffPixels=0`、纹理显存一致）；`timingBounds` 更新加载验收区间（`vtc1` Worker 0.2–1.5 s、`vtc1Sync` 0.7–3.5 s、`vtc1Pregen` 0.04–0.7 s、`avif2k` 0.12–1.0 s、`avif2kMain` 0.1–0.9 s 等）。
- 采集命令（clean checkout；本地真实 2K 与 PNG/VTC1、VTCM sidecar 不入库，1K AVIF 小样随仓库）：
  `node tools/vgm-offline/vtc1-mip-cache.mjs --dir packages/feng3d/examples/resources/virtual-mesh/real/2k/vtc1`（可选预生成）
  `node packages/feng3d/examples/src/renderer/virtualMeshParityVerify.mjs --url http://127.0.0.1:3000/src/renderer/VirtualMeshDemo.html --out tmp/vm-parity-evidence --screenshots tmp/vm-parity-evidence --require-clean --offline-metrics tmp/real-assets/out/metrics.json --canonical docs/benchmarks/1061e2-parity-upload.json`
  → 16/16 checks；完整逐项 report（`meta.gitHead=最终 head`、`workingTreeDirty=false`、相机/截图 sha256、`canonicalCheck`）随 `pr-screenshots` 分支 `1061f/` 归档。
- 关键确定性数值：Demo 2K VTC1 BC 直传 4 通道 Worker mip（`workerJobs=4`、`syncFallbacks=0`、主线程 mip 阻塞 0）vs 同步（`syncFallbacks=4`、主线程阻塞非 0）vs 离线 VTCM（`pregenHits=4`、sidecar 4,893,608 B、`workerJobs=0`），三路渲染像素 `diffPixels=0`、GPU 字节 19,573,512 B 与纹理显存 59,660,104 B 一致；AVIF Worker 解码 4/4（主线程解码调用 0 ms）vs `?texdec=main` 4/4 主线程（调用非 0），`diffPixels=0`、纹理显存 129,565,081 B 一致。耗时验收区间见 canonical `timingBounds`（Worker 0.2–1.5 s / 预生成 0.04–0.7 s / 同步 0.7–3.5 s），逐次 pinned 原始值见证据 report。
- 世界贴图验收：`scripts/verify-virtual-mesh-upload-phasee2.mjs --url http://127.0.0.1:3000 --out tmp/vm-upload-phasee2 --require-clean --real-world packages/feng3d/examples/resources/virtual-mesh/real/world_real_eval.vwp1` → 8/8 checks（本地 `world_real_eval.vwp1` 15,963,904 B 不入库）；report 绑定同最终干净 head，归档 `pr-screenshots` `1061f-world/`。
- 易误读点：`timingBounds` 为同机验收区间，逐次原始值以 pinned report 为准；Worker 路径 mip 与同步/离线 VTCM 逐字节一致（像素 `diffPixels=0`）；世界贴图无 VTCM sidecar 仅 Worker/同步 mip；AVIF 仍 RGBA8 上传、ORM 仍保留 metalness B（未做 Cb-null）；VM 数字仅参考、未修改、不直接横比。

## #1059 Phase E 世界 HTTP/2 gap planner / 资产级跨 slice 合并 + `world.fetchDecodePages` 世界级规划 API / 同资产多实例 / 真实 2K PBR 世界包（2026-12-18 实测，Chrome 159 headless）

- `1059e-streaming-phasee-browser.json`：**稳定字段摘要**（`format=f3d-vm-streaming-phasee-summary/1`，跨运行稳定指标 + 75/75 检查摘要；检查净增 12 项 = evalWorld 8 + realWorld 4（63→75，无删除/替换）；逐次耗时/请求计数/像素/相机哈希见 pinned 完整 report）。完整逐项 report 由 `scripts/verify-virtual-mesh-streaming-phasec.mjs --out tmp/vm-streaming-phasee --large-asset <citadel_1024.vgc> --eval-world <world_eval.vwp1> --eval-real-world <world_real_eval.vwp1> --report-json tmp/vm-streaming-phasee/report.json` 在最终 head 干净 checkout 采集，上传 `pr-screenshots` 分支 `1059e/`（`report.json` + `run.log` + 6 张新增 Phase E PNG 核心 pinned 文件逐项核验；作者清单合计 23 文件（约 7.7 MB；report.json/run.log 逐次字节变化，精确字节数以 PR 正文/证据 commit 为准）= 6 张新增 Phase E PNG + 15 张 Phase C/D 回归 PNG + report.json + run.log，回归 PNG 为更早提交沿用/按次更新；commit-pinned raw 见 PR 正文）；含世界多 slice 评估包（3 资产/4 实例，64 MB：4 runtime 收敛、网络约 40–45×206、资产级合并约 20 span / 90–96 slice（Phase E 时浏览器世界运行时仍走 `asset.fetchDecodePages`、世界级规划计数为 0，20/94 非世界级规划计数，已由 Phase E2 接入；`bridgedSlices=0` 桥接间隙缓存本场景未命中）、Worker 约 27–33×206/0 回退、主线程 0 ms）、同资产多实例 A/B（共享 vs 每实例副本：Range 约 44–48→40–45 次 / 节省约 1–8 次、约 92.7 KB / 约 −2.9%～−3.0%、画质强差异 0 px；共享收益以 `network/instanceShare` 口径为准，`worldStats` 仅主 streamingWorld、报告含 `extraWorldsStats`/`worldStatsReconciliation` 对账）、真实 2K PBR 世界包（DamagedHelmet CC-BY-4.0 本地 VTC1：贴图 4×206 / 14,680,320 B / `textureLoadMs` 约 0.5 s 量级、主线程几何解码 0 ms）与 10M+ 条件限定对照（96 MB 收敛但 evictions≈9–15（wire 约 15.3–15.5 MB）；32 MB 仅 budgetLod on 收敛 64×206/7,917,191 B/0 淘汰，baseline 与 admission-only 不收敛；36 MB 约 65–70×206/约 8.2–8.4 MB/0 淘汰；画质强差异比例 2.0424%/1.7425%，总差异 10.9472%/10.6565%）。
- 口径：单机单次 headless Chrome 159.0.8154.60 / 世界评估 1440×840 DPR=1 / 10M+ 1280×720 DPR=1 / adapter nvidia·ampere（不写具体型号）/ 4 Worker；本地评估世界包 `world_eval.vwp1`（5,976,512 B / sha256 `3216698a…`）与 `world_real_eval.vwp1`（15,963,968 B / sha256 `b825362b…`）临时复制、测后删除、不入库；真实素材 DamagedHelmet CC-BY-4.0（作者 ctxwing / theblueturtle_）仅本地离线评估；VM 数字仅参考不直接横比；docs §9.4.2 与本 JSON 采用一致的跨运行区间口径（覆盖 pinned 精确值），逐次耗时/请求/像素精确值以 pinned report 为准（PR 正文引用 pinned 精确值）；

## #1059 Phase E2 世界运行时接入世界级 planner / 跨资产 span / 资产引导合并 / GPU 解码流去重（2026-12-18 实测，Chrome 159 headless）

- `1059f-streaming-world-planner-browser.json`：**稳定字段摘要**（`format=f3d-vm-streaming-e2-summary/1`，跨运行稳定指标 + 81/81 检查摘要；Phase E 75→81 净增 6 项无删除/替换：`worldShared.worldPlannerRuntime`、`worldShared.assetBootstrapMerge`、`evalWorld.worldPlannerRuntime`、`evalWorld.worldPlannerFallback`、`evalWorld.worldPlannerRuntimeCompare`、`evalWorld.gpuDecodedDedupe`；大场景用区间口径，逐次精确值/耗时/像素/相机哈希见 pinned 完整 `report.json`）。采集命令：`node scripts/verify-virtual-mesh-streaming-phasec.mjs --out tmp/vm-streaming-phasee2 --large-asset <citadel_1024.vgc> --eval-world <world_eval.vwp1> --eval-real-world <world_real_eval.vwp1> --report-json tmp/vm-streaming-phasee2/report.json`（最终 clean head；本地评估包与真实素材不入库、测后删除）。
- 口径/易误读：世界评估包 `world_eval.vwp1`（5,975,936 B / sha256 `b90f51ad…`，与 Phase E 同组成：citadel_128×2 + citadel_256 + small_16 + 4×128² VTC1，本地重建，manifest 命名致 -576 B）与 `world_real_eval.vwp1`（15,963,520 B / sha256 `4c994539…`，DamagedHelmet CC-BY-4.0 2K VTC1 14,680,320 B）均仅本地；Phase E2 同条件 A/B：世界运行时 planner 默认 28×206/1,939,755 B vs `?worldPlanner=0` 34×206/2,362,012 B（省 6 次/422,257 B/17.88%，`worldPlanCalls=6/plannedSpans=16/mergedSpans=10(55 slice)/dedupedPages=39/requestedPages=151`，4/4 收敛、0 error、主线程 0 ms）；同资产多实例共享 vs 副本 28 vs 36×206（省 8 次/514,491 B/20.96%）；GPU 解码流去重 vs `?dedupeDecoded=0`：used/upload 各省 1,220,608 B（10.34%），40 共享流页/298 块，真实 GPU 回读 0 mismatch，静态帧均同像素 sha `4bf7dac6fb0a…`（0 px 强差异）；`world_demo` 本 head 实测 8×206（资产引导合并 3 资产→1 Range 省 5 次，`bootstrapSavedRequests=5`；13×206 为 Phase E 历史归档基线，非本 head 同轮 A/B）；真实 2K 贴图 4×206/14,680,320 B / `textureLoadMs` 合并 #1105 后世界贴图默认 Worker 解码约 0.2–0.5 s 量级（不同 run：合并前主线程路径 clean-head 529.2 ms / 合并后首次 clean-head 241.2 ms / 上一最终 head pinned 253.6 ms；本次最终 head 逐次精确值以 pinned report 为准）；10M+ 96 MB 161–163×206/约 15.47–15.55 MB/evictions 约 9–15，32/36 MB LOD 同 Phase E2 口径（64×206/7,917,191 B、约 68–70×206/约 8.23–8.27 MB、0 淘汰）；VM 参考仅思路不横比。
- Phase E 历史摘要 `1059e-streaming-phasee-browser.json`（75/75）为 Phase E 基线（当时浏览器世界运行时未接入世界级 planner），其本地包/评估数字与 Phase E2 新包不可逐项混用；`1059f` 与 `docs/virtual-mesh-streaming.md` §9.5 为 Phase E2 历史快照；**当前口径以 `1059g` 与 `docs/virtual-mesh-streaming.md` §9.6 Phase F（78/78 PASS）为准**。

## #1059 Phase F 跨变换实例共享（着色器侧实例变换 + 四流 GPU 共享，2026-12-22 实测，Chrome 159 headless）

- `1059g-streaming-cross-transform-browser.json`：**稳定字段摘要**（`format=f3d-vm-streaming-phasef-summary/1`，跨运行稳定指标 + 78/78 检查摘要（`--large-asset --eval-world` 口径；本批未重建真实 2K PBR 评估包，`evalRealWorld` 3 项如实跳过；`--eval-world` 单独运行为 33/33）；新增 `evalWorld.shaderTransformMatchesStatic` 并加强 `evalWorld.gpuDecodedDedupe`；10M+ 96 MB 收敛 2,394.1 ms、32/36 MB 预算 LOD 收敛 2,815.5/2,534.3 ms（0 淘汰）、32/36 vs 96 MB 强差异 2.0424%/1.7425%）。采集命令：`node scripts/verify-virtual-mesh-streaming-phasec.mjs --out tmp/vm-streaming-phasef --large-asset <citadel_1024.vgc> --eval-world <world_eval.vwp1> --report-json tmp/vm-streaming-phasef/report.json`（最终 clean head；本地评估包与大资产不入库、测后删除）。
- 口径/易误读：评估包 `world_eval.vwp1`（5,976,448 B / sha256 `3c142f16…`，本批本地重建：`citadel_128`×2 不同变换实例 + `citadel_256` + `small_16` + 4×128² VTC1，3 资产/4 实例/4 贴图，64 MB，不入库）；四流共享 vs `?dedupeDecoded=0`：**usedBytes 口径** 9,741,312 vs 13,678,592（省 **3,937,280 B / 28.78%**）；**uploadBytes 口径** 9,728,000 vs 13,665,280（同样省 **3,937,280 B / 28.81%**；idx+payload 470 块 1,925,120 B + 顶点流 393 块 2,012,160 B），`citadel_128#0/#1` 根页四流共用块（`vertexBlockStart=1/vertBase=256/indexBlockStart=1/payloadBlockStart=1`，第二实例 `byteSize=0`），真实 GPU 回读 0 mismatch，去重开关静态帧强差异 0 px；流式（着色器实例变换+四流共享）vs 静态整包（CPU 烘焙）同相机 `afcd4dd7…` 强差异 3,264 px / 0.2698%（meanAbsDiff 0.3986，阈值 ≤ 0.5%）；评估包网络 29×206/2,042,750 B、`worldPlanCalls=7`、`worldMergedSpans=11（57 slice）`、`worldDedupedPages=62`、Worker 17×206/0 回退/主线程 0 ms；`world_demo` 基础场景 8×206、3 runtime、GPU 内容逐字节 0 mismatch、共享 vs 独立 arena 0 px；pinned report `meta.gitHead=daf8164d8…`、`workingTreeDirty=false`，原最终 head `7626932de…` 相对仅 7 个 docs/benchmark 文件变化、本轮文档修复后新 head 相对 `daf8164d8` 同样仅 docs/benchmark 变化（运行时/测试树一致）；10M+ 回归仅证明流式收敛、驱逐与资源节省回归通过，不外推整体渲染性能无回退；内存释放口径：共享池自有资源已释放（`residentPages=0`、`owners=0`、`usedBytes=13,312 B` 仅剩哑页块），设备侧剩余约 25.5 MB 由引擎 View 管线/绑定组缓存持有，整机无泄漏未由本次单次快照证明；VM 参考仅思路不横比；逐次精确值/耗时/像素哈希以 pinned report 为准。

## #1059 Phase F-B Phase 2 GPU 虚拟地址/多级页表（opt-in，2026-12-22 实测，Chrome headless 真实 WebGPU）

- `1059h-virtual-memory-phase2-summary.json`：**稳定字段摘要**（`format=f3d-vm-virtual-memory-phase2-summary/1`：GPU 页表布局常量、同世界包 `world_demo.vwp1` A/B（`?streaming=1&bc=1` vs `?streaming=1&bc=1&vm=1`）43/43 检查摘要、截图 0 像素差异/297,471 B/sha256 `c357f8a9…`、设备 bufferMemory 差值 262,144 B=页表容量、共享页池 `gpuBufferBytes` 8,383,488 B 不变、4 页表页/16,384 B 实际使用、5 映射页=5 驻留页、GPU 查表回读/查表/generation 0 mismatch、16,384×4 查表耗时约 GPU 2.5–4.5 ms（≈35–75 ns/query）vs CPU 5.0–11.0 ms（≈90–170 ns/query，约 1.2–4.0×）、稳态帧 p50/p95 无回退、workerJobs/mainThreadBlockMs、释放口径与阈值；易抖动字段为多次本机采集范围（单机 headless Chrome / adapterInfo=nvidia / ampere，具体 GPU 型号未由 report 采集），逐次精确值以 pinned `pr-screenshots@1af4543/1059h/report.json` 为准）。采集命令：`node scripts/verify-virtual-mesh-virtual-memory-phase2.mjs --out tmp/vm-phase2-browser --port 3057`（最终 clean head；截图/报告仅写 `tmp/` 不入库，上传 `pr-screenshots` 分支 `1059h/`：report.json、vm-off.png、vm-on.png、README.md、manifest.json）。
- 口径/结论：opt-in，默认共享页池路径不替换；GPU 查表 microbench 约 1.2–4.0× CPU translate（单机多次采集范围，逐次精确值见 pinned report），但额外 256 KiB 页表缓冲 + 每页安装/淘汰页表写入未带来稳态帧时间收益、WebGPU 物理绑定未解除；渲染 fetch 未改页表间接寻址，`compact()`/显存回收查询/跨 GPU·移动端矩阵留后续；详见 [../virtual-mesh-streaming.md](../virtual-mesh-streaming.md) §9.8 与 [../virtual-mesh-virtual-memory.md](../virtual-mesh-virtual-memory.md)。

## #1060 Phase B 资产管线基准（2026-12-17 实测，Node 22 / CPU）

- `1060b-assets-bench.json`：VGC1 v1.0（VMT3）vs v1.1（VMR3 元数据熵压缩）逐资产总包/元数据/编码耗时/运行时 parse/decode 与逐页 bit-exact；VTC1 4 通道 PBR 贴图（128×128 程序化：RGBA8/PNG/VTC1 体积、PSNR、法线角误差、编解码耗时、上传显存口径）；VWP1 示例世界包分项/打包/校验/运行时加载分项；Phase A 参考与 M1 `VGS1+VMS1(gzip)` 偏差。详见 [../virtual-mesh-world.md](../virtual-mesh-world.md) §2.3/§6 与 [../virtual-mesh-codec.md](../virtual-mesh-codec.md) §12。
- `1060b-assets-bench.csv`：逐项单行汇总（可脚本读取）。
- `1060b-assets-bench.svg`：VTC1 贴图体积对比 + VGC1 元数据（VMT3→VMR3）与 parse/decode 对比图。
- 采集脚本：`scripts/bench-virtual-mesh-assets.mjs`（运行时部分由 `packages/virtual-mesh/test/assets-bench.spec.ts` 在独立 vitest 进程采集；大资产不入库，缺失自动跳过）。

## #1060 VGC1 编解码基准（2026-12-17 实测，Node 22 / CPU）

- `1060-codec-bench.json`：环境（Node v22.24.0 / Windows 10 19045 / i7-10700F 16 线程 / 48 GB）、方法口径、逐资产压缩率/分项、编码耗时与内存、解析/解码耗时与吞吐（`.vgm` VMZ8 基线 vs VGC1）、12 个抽样 slice 独立 Range 解码延迟、`loadVirtualMeshAsset` 端到端加载与内存、逐页 bit-exact 校验结果。
- `1060-codec-bench.csv`：逐资产汇总单行（压缩率、编码/解码/加载耗时、吞吐、slice 延迟、内存字节数）。
- `1060-codec-bench.svg`：压缩率堆叠条 / 编码耗时 / 解码耗时 / 解码吞吐四联图（由脚本从 JSON 生成）。
- 脚本：`scripts/bench-virtual-mesh-codec.mjs`（离线 `pack-vgc1.mjs` 编码 + 每资产独立 `vitest run` 采集运行时解码/加载；大资产不入库，按 `docs/virtual-mesh-offline-pipeline.md` 生成到 `tools/vgm-offline/out/`）。
- 易误读点：本基准为 Node/CPU 口径（无浏览器/GPU/Worker）；`.vgc` 解码耗时含索引/页/slice CRC 校验与 VMZ8 重组，比 `.vgm` 高约 29–31%；共享主机负载会放大耗时（文档 §8 已记录低负载与高负载差异）；`processMaxRssKb` 为独立进程峰值（含 vitest/输入缓冲/几何与基线），不是纯解码器堆占用。

## #1075 同资产同相机 1:1（2026-12-17 实测）

- `1075-same-asset-metrics.json`：A1（VM 在线 `basalt_citadel`/`obsidian_reliquary` ↔ feng3d `citadel_512.vgm`/`reliquary_1536.vgm`，官方 4+2 Studio 视角）摘要与全量元数据（meta / environment / poses / vmProvenance / assets 对齐 / vm / feng3d / pairs / screenshots / checks / diagnostics；`measuredCodeCommit=ad0ea423b`，工作树干净）。
- `1075-same-asset-metrics.csv`：A1 每 pose × 引擎汇总行 + `LOAD_COLD`/`LOAD_WARM`/`LOAD_STREAM` 加载行。
- `1075-same-asset-metrics-samples.csv`：A1 **7,200 行**逐帧原始采样（VM 6 pose × 300 稳态帧 + feng3d 6 pose × 3 runs × 300 帧；`engine/asset/pose/run/frame/.../gpuScope`）。
- `1075-same-asset-a2-metrics.json` / `.csv` / `-samples.csv`：A2（本地 VM 最小静态包 `citadel_1024` 12,582,912 tri ↔ feng3d `citadel_1024.vgm`，4 个 Studio 视角，`memoryBudgetMB=64`）摘要、汇总与 **4,800 行**逐帧采样。
- 脚本：`scripts/bench-virtual-mesh-same-asset.mjs`（A1 实测 `RESULT: PASS (111/111 checks)`；A2 `RESULT: PASS (73/73 checks)`）。
- 脚本运行生成的 `1075-*-console.log` / `1075-*-run.log` 被 `.gitignore` 忽略（`*.log`），证据副本随 `pr-screenshots` 分支 `1075/` 提交（与截图、并排图一起；该分支存 JPEG quality 85 重编码，证据 commit `cdcdae2c8b6883ef6943f0c2025a272f847f3234`；无损 PNG 仅保留采集本地 `tmp/` 不入库，JSON 中截图统计按 JPEG 解码重算）。
- 口径更新（2026-12-22）：#1075 初版「不报告跨引擎像素 SSIM/PSNR（只比较几何）」口径已作废；同材质同颜色公平对比（Studio PBR 公平对比模式）见 `210-same-material-metrics.json` 与 [../virtual-mesh-same-asset.md](../virtual-mesh-same-asset.md) §6.3，本目录 1075 数据继续作为几何/性能专项保留。

## 同场景同材质同颜色对比（item210，2026-12-22 实测）

- `210-same-material-metrics.json`：目标 webgpu-virtual-mesh 线上单资产 `basalt_citadel` 管线查明（bundle/HTML/catalog sha256、`vm-ref@563e2b04` `render_mesh.wgsl` 的 `shadeStudioPbr`/`fs_sky` 常量与公式、无贴图/无阴影/GTAO/IBL/后处理、ACES×1.15+γ2.2 直写、单资产相机默认值）、feng3d `studioPbr` 对齐实现与 4 个官方视角 before/after/target 逐像素指标（mean/p95 RGB 差、ΔE76、SSIM 前景/全帧、直方图交集、3×3 区域采样、前景掩膜 IoU（严格阈值 ≥0.99994，四视角 1.000000/1.000000/1.000000/0.999997）、相机对齐）、`virtualMeshStudioPbrVerify.mjs` 66/66 检查（live VM 线上；`--vm-images` 53/53）；证据采集在最终 head 干净树运行（pinned JSON 写准确 `gitHead`/`workingTreeDirty=false`/`generatedAt`）。
- 证据：`pr-screenshots` 分支 `same-material/`（pinned commit、逐文件 bytes/SHA256 与 HTTP 200 清单见 PR #1117 正文；含 **12 张原始 1440×840 PNG**、`verify-report.json`、`metrics.json`、`capture-results.json`、`live-fingerprints.json`、contact sheet + 4 张 compare + 12 张单侧 JPEG + README/无本机绝对路径）。
- 脚本：`packages/feng3d/examples/src/renderer/virtualMeshStudioPbrVerify.mjs`（`RESULT: PASS (66/66 checks，live VM 线上；--vm-images 53/53)`）；复跑见 [../virtual-mesh-same-asset.md](../virtual-mesh-same-asset.md) §6.3.3。
- 易误读点：VM GPU 为全帧 `lastRawGpuTiming.totalGpuMs`，feng3d GPU 仅 `VirtualMeshShade` RenderPass（`gpuScope` 列区分，不可换算）；VM 在线收敛耗时含慢网络流式 Range 传输（非解码器性能）；`basalt_citadel` 页数差 +15（+0.51%）略超 0.5% 名义目标，已在文档与 JSON 如实记录。

## #1056 虚拟几何指标数据文件说明（元数据）

本目录为 issue #1056 基准采集落盘数据（2026-12-16 实测，`citadel_1024.vgm` 12,582,912 源三角形）。

## 文件

- `1056-virtual-mesh-metrics.json`：摘要（meta / environment / protocol / asset / load / memory / views / comparisons / screenshots / checks / diagnostics）。
- `1056-virtual-mesh-metrics.csv`：每视角 × 模式 × 每次运行 + `median` 汇总行。
- `1056-virtual-mesh-metrics-samples.csv`：5,400 行逐帧原始采样（view,mode,run,frame,rafMs,cpuFrameMs,renderCpuMs,submitMs,gpuMs）。

脚本运行会另外生成 `*-console.log` / `*-run.log`（被 `.gitignore` 忽略 `*.log`，证据副本随 `pr-screenshots` 分支 `1056/` 提交）。

## 采样提交溯源（单一口径）

- 采样时仓库 `HEAD` = `gitHeadAtRun` `74bb1efa8f71b1b55e6f8f701a3729d9dfa131ed`（工作树含本 PR 未提交改动，`workingTreeDirtyAtRun=true`）。
- 被测量代码等价提交 = `measuredCodeCommit` `ec2d00fe9f64033c9f03e5433f04e8d5ff6a9083`（采样工作树内容与该提交一致）。
- `ec2d00fe9..1b58b37b0` 共 **6 个文件**：4 个文档/测试文件（`packages/virtual-mesh/test/runtimeLoad.spec.ts`、`packages/virtual-mesh/README.md`、`docs/virtual-mesh-benchmarks.md`、`docs/CI.md`）+ `docs/benchmarks/1056-virtual-mesh-metrics.json`（元数据）+ `scripts/bench-virtual-mesh.mjs`（仅新增元数据记录字段/CLI 参数/protocol 文案，**采样与测量逻辑未变**）；运行时/示例/采集测量逻辑未变。
- 2026-12-16 审核修复（B-1/B-2/B-3 及第 2 轮措辞/元数据修正）仅更新文档/JSON 元数据/并排图标签/脚本元数据字段（并新增本说明文件），**采样数据未重跑**；`docs/benchmarks/1056-virtual-mesh-metrics.json` 中实测数值与 `1056-virtual-mesh-metrics-samples.csv` 未变。

## 元数据易误读点说明

- `environment.deviceMemoryGb=32` 为 `navigator.deviceMemory` 浏览器上报值/上限口径，**不是**系统物理内存（系统物理内存 48 GB 见环境记录）。
- `GPU timestamp` 仅覆盖 `@feng3d/virtual-mesh` 的 `VirtualMeshShade` RenderPass（**VM Shade pass GPU timestamp**，非整帧 GPU 耗时）；统计基于有效样本（每 run n=298–300/300，9 次虚拟运行合计 2,695/2,700，空值来自 timestamp 结果异步回读/首尾在途帧，不计入统计）；静态基线走 ForwardRenderer 主 pass，本包未插桩 → N/A（**不是 timestamp-query 不可用**；本机可用并已启用）。
- 热缓存用 `?assetCache=1` 的 Cache Storage 持久缓存（Chromium HTTP 缓存不保留 154 MB 条目、Vite dev `cache-control: no-cache`）；**Cache Storage 只省 fetch/读取部分**（371.9→122.4 ms，约 249.5 ms），decode/unpack 等仍约 7.0 s，合计仅 7,148.7→7,119.3 ms（约 −29.4 ms / 0.4%），不代表流式加载收益。
- CI 引用数字：测试/覆盖/文档链接取 CI run 49831762249 / 49839032698 实测（417 files / 4768 passed / 1 skipped；94 文件 / 652 链接 / 坏链 0；代码文档路径 2711 文件，run 49831762249 为 210 引用、run 49839032698 为 212 引用；分支 54.41% 引用 run 49831762249，新 head run 49839032698 为 54.43%，±0.1pp 摆动，汇总 54.4）；本地工作树含临时目录，计数非权威（本次复核 2734/218，随临时文件变动），不混写。

## #1060 Phase C 贴图/GPU/资产管线基准（2026-12-17 实测，canonical；Node v22.24.0 / CPU + Chrome 159.0.8154.60 headless WebGPU）

- **canonical 绑定（唯一入库口径；PR 正文与所有文档均引用本 JSON/CSV）**：`1060c-assets-bench.json`（`format=f3d-vm-1060c-assets-bench/2`、`runId=1060c-2026-12-17T09:10:35.879Z`、`measuredAt=2026-12-17T09:10:35.879Z`、`measuredCodeCommit=gitHead=dac0a92a5a5ea8d8ff743edd2f3f68cf1498af93`、`workingTreeDirtyAtRun=false`、`dirtyCheckExcludedPaths=[docs/benchmarks/1060c-assets-bench.json, docs/benchmarks/1060c-assets-bench.csv]`；环境 Node v22.24.0 / Windows 10 Pro（Windows_NT 10.0.19045）/ x64 / Intel i7-10700F 16 线程 / 49,066 MB；`command` 已脱敏，`--citadel1024` 显示为 `<local-path>`；JSON/CSV 内无本机绝对路径）。其后仅文档/基准落盘提交，代码未变。
- `1060c-assets-bench.json`：1K/2K 程序化 PBR 贴图集（4 通道 VTC1 体积/占比/PSNR/法线角/编解码耗时/PNG/GPU base 与完整 mip 显存/AVIF 4:4:4 体积/PSNR/法线角/编解码耗时与 VTC1 对比）；`prototypeComparison` 给出相对原型格式对照（VGC1 vs `.vgm` / M1 `VGS1+VMS1(gzip)`；VTC1 vs RGBA8/PNG/AVIF；GPU direct vs RGBA8 fallback）与口径分级（可直接对比/仅量级参考/不可比）；WTX1 1K 8 条目打包/解析/校验；VWP1 1K 世界去重前后体积/打包/校验/运行时 parse；VMR3 `citadel_128`/`citadel_1024` VMT3 vs VMR3 vs `blockSize:auto` 体积/编码、Phase B 循环 vs Phase C 展开解码中位与 9 次原始数组、运行时 `parseVgc`；`browser` 节合并 headless Chrome WebGPU 27/27 checks（报告含 `runId=1060c-gpu-2026-12-17T09:10:25.824Z`、`gitHead=dac0a92a5`、dirty=false、Node/OS/Chrome 159.0.8154.60/UA、adapter info、viewport 1440×840 DPR=1、直传/回退格式/显存/上传耗时/渲染 PSNR/mip 对照/3 图统计，无本机绝对路径）。
- `1060c-assets-bench.csv`：贴图/世界包/VMR3 单行汇总（与 canonical JSON 同源可读）；`1060c-fuzz-report.json`：fuzz canonical 报告（`f3d-vm-codec-fuzz/2`、`gitHead=dac0a92a5`、dirty=false、seed 1060、2000 次、分目标 accepted/rejected；见下）。
- 采集脚本：`scripts/bench-virtual-mesh-textures-phasec.mjs`（大资产 1K/2K 与 `citadel_1024.vgm` 只写 `tmp/` 或从本地工作区传入，不入库；AVIF 工具链缺失时 `avifToolchain.available=false` 如实记录，不虚构 AVIF 数字）；GPU 证据由 `scripts/verify-virtual-mesh-textures-phasec.mjs --out tmp/vm-texture-evidence` 采集后通过 `--browser-report` 合并；fuzz 由 `scripts/fuzz-virtual-mesh-codec.mjs --iterations 2000 --seed 1060 --json docs/benchmarks/1060c-fuzz-report.json` 生成。
- canonical 关键数值（与 JSON 一一对应）：
  - 1K（1024²）：生成 854.287 ms；VTC1 3,670,272 B（21.88%、4.57×；编码 451.794 ms / 解码 134.877 ms）；PNG 2,048,665 B；AVIF 53,709 B（68.34×、编码 6,199.308 ms / 解码 393.087 ms，AVIF 解码为 VTC1 的 2.91×）；GPU 直传完整 mip 4,893,448 B vs RGBA8 回退 22,369,616 B（4.57×，省 17,476,168 B）。
  - 2K（2048²）：生成 6,521.618 ms；VTC1 14,680,320 B（21.88%、4.57×；编码 1,503.529 ms / 解码 539.329 ms）；PNG 5,296,309 B；AVIF 95,334 B（153.99×、编码 30,327.594 ms / 解码 1,160.097 ms，AVIF 解码为 VTC1 的 2.15×）；GPU 直传完整 mip 19,573,512 B vs RGBA8 回退 89,478,480 B（4.57×）。
  - WTX1 1K（4 VTC1 + 4 AVIF = 8 条目）：3,724,237 B；pack 19.135 ms / parse 8.505 ms / verify 8.446 ms；AVIF→VTC1 1K baseColor 闭环 11,156 B → 524,352 B（decode 79.919 ms + encode 65.744 ms = 148.029 ms，verify true，PSNR 42.48 dB）。
  - VWP1 1K 世界（7 贴图条目 = 4 唯一 + 3 重复，2 材质/2 实例）：去重 3,676,992 B vs 不去重 5,774,144 B（−2,097,152 B / −36.3%；dedupeStats logical 5,767,616 → stored 3,670,272 → saved 2,097,344）；打包 447.958 ms（不去重 463.645 ms）、verify 21.570 ms、runtime parse 13.319 ms、唯一 blob 偏移 4。
  - VMR3：`citadel_1024` 解码中位 **31.517 → 23.851 ms（1.32×，9 次原始数组见 JSON）**；`citadel_128` **0.691 → 1.545 ms（0.45×，非加速，元数据仅 56,295 B 受 JIT/调度双峰影响）**；parseVgc 中位 `citadel_1024` VMT3 42.822 / VMR3 63.839（额外 21.018 ms）/ auto 65.596 ms；`blockSize:auto` 仅 opt-in：128 元数据 45,758→44,660 B（8192，−1,098 B；总包 1,254,817→1,253,729 B）、1024 元数据 2,445,359→2,442,145 B（24576，−3,214 B；总包 62,818,296→62,815,096 B）。
  - GPU（canonical report）：Chrome 159.0.8154.60 headless（UA HeadlessChrome/159.0.0.0）、viewport 1440×840 DPR=1、adapter vendor nvidia / architecture ampere（报告未暴露具体型号，不写具体 GPU 型号）；直传上传合计 298.6 ms（mip 285.1 ms）/ 回退 251.8 ms（mip 114.4 ms）；渲染 PSNR baseColor 35.17 / normal 51.32 / ORM 43.69 / PBR-lite 36.11 dB（mosaic 40.89 dB）；mip 33.31 dB vs no-mip 23.15 dB（+10.16 dB；psnrMipVsNoMip 22.77 dB）。
  - fuzz（`1060c-fuzz-report.json`，2000 次 seed 1060，6 目标均加入合法语料变体）：accepted 516 / rejected 1484 / validVariantIters 285 / failures 0；分目标 accepted/total：VGC1 76/334、VMR3 49/334、VTC1 96/333、VWP1 49/333、WTX1 151/333、PNG 95/333。
- 易误读点：
  - AVIF 评估使用临时安装的 `@jsquash/avif@2.1.1`（libavif 1.0.1 WASM，Apache-2.0；**不是仓库依赖**）单线程 `speed:6`、BT.709 4:4:4（`subsample:3`，实测 0/1/2 为色度下采样、3 才是 4:4:4）、quality 62/66/58/62；VM `compress-textures.py` 用 `avifenc -j2 -s4` 与真实照片素材（42.92→20.95 MB、−51.2%、37.5–40 dB、法线 1.91°），**素材/编码器/分辨率不同不可直接横比**（口径分级见 JSON `prototypeComparison.levels`）；本批 1K 程序化内容 AVIF 53,709 B（68.34× 小于 VTC1）与 VTC1 42–45 dB 同量级为平滑内容结果，不代表照片级素材比例；
  - VTC1 的定位是同步零依赖解码 + GPU BC 直传（1K 4 张完整 mip 4,893,448 B，4.57× 少于 RGBA8 回退 22,369,616 B），AVIF 为 CPU 解码后 RGBA8 上传（GPU 无 BC 直传格式）；直传 BC mip 需 CPU 重编码（4 张 1K 合计 285.1 ms），回退 RGBA8 mip 下采样 114.4 ms；
  - `citadel_128` VMR3 解码仅 56 KB 元数据（<1 ms/次），计时受调度/JIT 双峰影响（0.45× 反而慢），不用于宣称加速；`citadel_1024` 仅保留 canonical **1.32×**（不引用未入库数字）；
  - VMR3 `blockSize:auto` 为 opt-in（默认 16384 字节兼容），`citadel_1024` 仅省 3,214 B（−0.13%）元数据；`citadel_128` 省 1,098 B（−2.40%）；
  - GPU 上传/渲染为单机 Chrome 159.0.8154.60 headless（1440×840 DPR=1，adapter nvidia/ampere）口径，非跨 GPU 矩阵（归 #1063）；`mip` 能量指标为信息性，质量判据以「mip vs CPU box 参考 33.31 dB > no-mip 23.15 dB」为准；
  - 证据一致性：原入库 JSON 与正文曾因不同轮次混用（审核 P1-1/P2-1/P2-2/P2-3）；现以本次 canonical run（`runId=1060c-2026-12-17T09:10:35.879Z`、`gitHead=dac0a92a5`、dirty=false）为唯一口径，PR 正文/文档/证据均引用本文件与 `1060c-fuzz-report.json`。
- 证据绑定（审核 P3-4）：`measuredCodeCommit=dac0a92a5` 之后到 `fbf0ff1af` 仅 9 个 docs/bench 文件变化；再加本 docs-only head 的 `docs/CI.md` 同步共 10 个 docs/bench 文件，**无 src/test/脚本变化**；所以 canonical bench/GPU/fuzz 报告测得的代码即当前 head 代码；`dirtyCheckExcludedPaths` 仅排除生成的 bench JSON/CSV（`docs/benchmarks/1060c-assets-bench.{json,csv}`），不排除任何源码。
- 截图与报告证据随 `pr-screenshots` 分支 `1060c/` 存 `mosaicDirect.png`（512×512，298,531 B，nonBg 100%/159 色桶）、`mosaicFallback.png`（512×512，336,732 B，100%/131 色桶）、`mipComparison.png`（512×256，4,704 B，100%/21 色桶）与 `report.json`（27/27 checks，含 gitHead/dirty/命令/环境字段）；本地无常驻副本（tmp）。
