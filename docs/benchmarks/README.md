# 虚拟几何指标数据文件说明（元数据）

本目录为 issue #1056、#1075、#1060（Phase A + Phase B）与 #1059 基准采集落盘数据（2026-12-16 / 2026-12-17 实测）。#1056 完整口径、数据表与复现步骤见 [../virtual-mesh-benchmarks.md](../virtual-mesh-benchmarks.md)；#1075 同资产同相机 1:1 见 [../virtual-mesh-same-asset.md](../virtual-mesh-same-asset.md)；#1060 Phase A 编解码（Node 22/CPU）见 [../virtual-mesh-codec.md](../virtual-mesh-codec.md)；#1060 Phase B 贴图/世界包/元数据熵压缩见 [../virtual-mesh-world.md](../virtual-mesh-world.md)；#1059 流式加载（Range/Worker/页池/淘汰/反馈）见 [../virtual-mesh-streaming.md](../virtual-mesh-streaming.md)（#1056/#1075/#1059 浏览器环境为 Chrome 159 headless / Windows / NVIDIA RTX 3070；#1059 视口 1280×720 DPR=1）。

## #1059 虚拟几何流式加载基准（2026-12-17 实测，Chrome 159 headless）

- `1059-streaming-bench.json`：环境（Node v22.24.0 / Windows / Chrome 159.0.8154.60 headless / 适配器 nvidia ampere / 1280×720 DPR=1 / 单次运行）、命令（`node scripts/virtual-mesh-streaming-demo.mjs --out tmp/vm-streaming-evidence --report-json docs/benchmarks/1059-streaming-bench.json`）、资产（`citadel_128.vgc` 1,265,377 B / 200 页 / 3,520 簇）、三类场景指标（默认 8 MB 逻辑闭环 / 6 MB 视角切换淘汰 / 2 MB 预算不足）、加载时延对照、像素对照、截图统计与 28 项检查结果。
- `1059-streaming-bench.csv`：指标长表（section / metric / value / unit / note）。
- 易误读点：单资产 `citadel_128`（2.36 MiB VGM → 1.21 MiB VGC）小资产在本机静态整包同步解码 125.5 ms **快于**流式首次收敛 550 ms（含引导/Worker 初始化/3–4 次 feedback 回读/26 个 slice 解码安装），本批流式收益是「主线程零解码阻塞 + 有界显存预算/淘汰 + 按需加载」而非小资产绝对时延；rAF 帧时 p50 17.5 ms 为自动旋转连续 150 帧渲染循环，不是 GPU timestamp；`converged=false` 的 2 MB 场景为预算不足的如实记录，不作为失败掩藏。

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

## #1060 Phase C 贴图/GPU/资产管线基准（2026-12-17 实测，Node 22 / CPU + Chrome 159 headless WebGPU）

- `1060c-assets-bench.json`：1K/2K 程序化 PBR 贴图集（4 通道 VTC1 体积/占比/PSNR/法线角/编解码耗时/GPU base 与完整 mip 显存/PNG；AVIF 4:4:4 体积/PSNR/法线角/编解码耗时与 VTC1 对比；AVIF→VTC1 1K baseColor 闭环）；WTX1 1K 8 条目打包/解析/校验；VWP1 1K 世界去重前后体积/打包/校验/运行时 parse；VMR3 `citadel_128`/`citadel_1024` VMT3 vs VMR3 vs `blockSize:auto` 体积/编码、Phase B 循环 vs Phase C 展开解码耗时、运行时 `parseVgc`；`browser` 节合并 headless Chrome WebGPU 27/27 checks（直传/回退格式/显存/上传耗时/渲染 PSNR/mip 对照/3 图统计）。
- `1060c-assets-bench.csv`：贴图/世界包/VMR3 单行汇总（可脚本读取）。
- 采集脚本：`scripts/bench-virtual-mesh-textures-phasec.mjs`（大资产 1K/2K 与 `citadel_1024.vgm` 只写 `tmp/` 或从本地工作区传入，不入库；AVIF 工具链缺失时 `avifToolchain.available=false` 如实记录，不虚构 AVIF 数字）；GPU 证据由 `scripts/verify-virtual-mesh-textures-phasec.mjs --out tmp/vm-texture-evidence` 采集后通过 `--browser-report` 合并。
- 易误读点：
  - AVIF 评估使用临时安装的 `@jsquash/avif@2.1.1`（libavif 1.0.1 WASM，Apache-2.0；**不是仓库依赖**）单线程 `speed:6`、BT.709 4:4:4（`subsample:3`）、quality 62/66/58/62；VM `compress-textures.py` 用 `avifenc -j2 -s4` 与真实照片素材（42.92→20.95 MB、−51.2%、37.5–40 dB、法线 1.91°），**素材/编码器/分辨率不同不可直接横比**；本批 1K 程序化内容 AVIF 53,709 B（68.3× 小于 VTC1）与 VTC1 42–45 dB 同量级为平滑内容结果，不代表照片级素材比例；
  - VTC1 的定位是同步零依赖解码 + GPU BC 直传（1K 4 张完整 mip 4,893,448 B，4.57× 少于 RGBA8 回退 22,369,616 B），AVIF 为 CPU 解码后 RGBA8 上传（GPU 无 BC 直传格式）；直传 BC mip 需 CPU 重编码（4 张 1K 合计 287.8 ms），回退 RGBA8 mip 下采样 106.7 ms；
  - `citadel_128` VMR3 解码仅 56 KB 元数据（<1 ms/次），计时受调度抖动影响，不用于宣称加速；`citadel_1024` 解码 31.02→23.96 ms（1.29×，预热后 9 次中位；独立 5 次对比 34.80→24.07 ms / 1.45×）；`parseVgc` 额外 ~23–25 ms 与 Phase B 同量级；
  - VMR3 `blockSize:auto` 为 opt-in（默认 16384 字节兼容），`citadel_1024` 仅省 3,214 B（−0.13%）元数据；`citadel_128` 省 1,098 B（−2.40%）；
  - GPU 上传/渲染为单机 RTX 3070 / Chrome 159 headless 口径，非跨 GPU 矩阵（归 #1063）；`mip` 能量指标为信息性，质量判据以「mip vs CPU box 参考 33.31 dB > no-mip 23.15 dB」为准。
- 截图与报告证据随 `pr-screenshots` 分支 `1060c/` 存 `mosaicDirect.png`（512×512，nonBg 100%/159 色桶）、`mosaicFallback.png`（512×512，100%/131 色桶）、`mipComparison.png`（512×256，100%/21 色桶）与 `report.json`（27/27 checks）；本地无常驻副本（tmp）。
