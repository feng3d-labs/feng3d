# 虚拟几何 M2 工程化：跨 GPU / 浏览器 / Windows D3D12 验证矩阵与 CI 资产链路（#1063 Phase A + Phase B）

> 现状：🔶 **Phase A 已落地并合并**（PR #1086，mergeCommit `79c7c422f`，2026-12-17）+ **Phase B 已落地（审核修复后，最终代码线含合并 #1091 与 #1093）**（PR #1092，2026-12-17）：最终权威基线在**干净 head `68854b9b4`**（经 `5a3507077` 合并 origin/master `e3a642bc1`/#1091 与 `0c137b427` 合并 origin/master `8050f4afb`/#1093）上重采两次（均 29/29、硬门禁 15/15、性能阈值 22/22），历史采样 `adda5c001`（合并 #1091 后、#1093 前）与 `17f26db7b`（合并 #1091 前）仅作历史记录；e2e 视觉场景 8 场景 / 7 张真实 GPU 基线（合并 #1093 后 `VirtualMeshWorldDemo.png` 按新画面重新生成并刷新 golden；最终代码线 Chrome/Edge/D3D12/SwiftShader 均复验 8/8）；CI 资产构建 → artifact → 浏览器 e2e 交接（含确定性 VWP1 世界包，artifact 18 文件）；`isSoftwareAdapter` 收窄 + 单测；跨浏览器/Windows D3D12/软件验证记录更新；10M+ 方案说明；文档/计数口径勘误与证据脱敏（含审核 P1/P2/P3 修正）。**本分支已合并 origin/master `e3a642bc1`（#1091）与 `8050f4afb`（#1093），未 force、未合并 PR 到 master。**
>
> 仍未闭合（**Phase C**，见 §7）：AMD/Intel/其它 GPU、Linux 硬件 GPU、macOS/Safari、Firefox、Android/iOS 真机矩阵；自托管 GPU 像素/基准门禁；10M+ `citadel_1024` 跨机权威基准；按环境分基线；编辑器主视口像素基线。
>
> 关联 issue：[feng3d-labs/feng3d#1063](https://github.com/feng3d-labs/feng3d/issues/1063)（M2 里程碑 #11；**Phase B 部分/主体交付，issue 保持 OPEN**）；分工：#1065 负责单元/不变量/边缘测试（本批不重复）；#1059/#1060/#1061/#1072–#1076 的脚本、指标与资产作为输入。
>
> 相关文档：[virtual-mesh-benchmark-thresholds.md](./virtual-mesh-benchmark-thresholds.md)（基准/阈值口径与权威基线）、[virtual-mesh-tests.md](./virtual-mesh-tests.md)（单测清单与命令）、[virtual-mesh-benchmarks.md](./virtual-mesh-benchmarks.md)（#1056 指标口径）、[virtual-mesh-quality.md](./virtual-mesh-quality.md)（#1061 画质）、[virtual-mesh-streaming.md](./virtual-mesh-streaming.md)（#1059 流式）、[virtual-mesh-codec.md](./virtual-mesh-codec.md)（#1060 编解码）、[CI.md](./CI.md)（CI 全景）。

## 1. 验证矩阵（实测记录，未验证项如实列出）

| 环境 | 浏览器 / 版本 | WebGPU 适配器 / 后端证据 | 验证项与命令 | 结果 | 证据 |
|---|---|---|---|---|---|
| Windows 10 Pro 19045 · i7-10700F · 48 GB · NVIDIA RTX 3070（驱动 32.0.15.6094） | Chrome 159.0.8154.60 headless | `adapterInfo=nvidia / ampere /  / `；`isFallbackAdapter=false`；22 个 adapter features（含 `timestamp-query`、`bgra8unorm-storage`、`indirect-first-instance`、`chromium-experimental-multi-draw-indirect`）；CDP `SystemInfo`：设备 `NVIDIA GeForce RTX 3070` + `Microsoft Basic Render Driver`，`featureStatus.webgpu=enabled` | ① e2e 视觉基线 `npm run test:e2e:virtual-mesh`（**8 场景**：7 张真实 GPU 像素基线 + 1 个无 WebGPU 回退行为层，1440×840 DPR=1）<br>② M2 轻量基准 `npm run bench:virtual-mesh:m2` + `node scripts/check-virtual-mesh-bench.mjs --measured ...`（**最终代码线 `68854b9b4`（含合并 #1091 + #1093）**连续两次运行）<br>③ 既有 #1061 画质验收脚本 `virtualMeshQualityVerify.mjs`（`citadel_128.vgm`）<br>④ 比较器/适配器单测（10 + 5 + 6 条）<br>⑤ 资产交接本地预演：`verify-virtual-mesh-asset-handoff.mjs --prepare-e2e` + `e2e/virtualMeshHandoff.spec.ts`（CI 等价 artifact：`world_demo.vwp1` + `citadel_128.vgc`） | ① **8/8 PASS**（最终代码线 `68854b9b4` 复验 18.1 s；合并 #1093 后重新生成 `VirtualMeshWorldDemo.png` 并刷新 golden，其余 6 张基线逐字节未变）<br>② run1/run2 均 **29/29 PASS**，对比器硬门禁 **15/15** + 性能阈值 **22/22 PASS**（最终权威基线 `rangeBytesFetched=696,569`、`gpuP50=0.036 ms`、`Demo.loadMs=2572`、`Streaming.firstConvergedMs=737.9`、`bootstrapMs=192.4`、`workerDecodeMs=231.3`；历史采样见 thresholds §3.2）<br>③ Phase A 记录 **50/50 PASS**<br>④ 21/21 PASS（3 文件）<br>⑤ **2/2 PASS**（WorldDemo 加载 artifact 世界包、StreamingDemo 加载 artifact VGC1；dev server 返回字节 sha256 与 report 一致） | `.verify/virtualMesh.spec.ts/`（7 张基线）；`docs/benchmarks/1063-virtual-mesh-bench-baseline.json`；`pr-screenshots` 分支 `1063b/` 与 `1063b-v2/`（Phase B 证据）；本文件 §2–§6 |
| 同上（Windows 10 + RTX 3070） | Chrome 159 headless + **`--use-webgpu-adapter=d3d12`**（强制 Windows D3D12 路径） | `adapterInfo=nvidia / ampere /  / `；`hasGpu=true`；`isFallbackAdapter=false`；强制 flag 下适配器/特性与默认一致 | `VM_E2E_CHROME_ARGS="--use-webgpu-adapter=d3d12" npm run test:e2e:virtual-mesh` | **8/8 PASS**（最终代码线 `68854b9b4` 17.6 s；7 张基线像素与默认 Chrome 一致） | Phase A `1063/` e2e-d3d12 日志 + Phase B 最终代码线记录（本文件 §2.2） |
| 同上（Windows 10 + RTX 3070） | **Edge 159.0.4402.55** headless | `adapterInfo=nvidia / ampere /  / `；UA 含 `Edg/159.0.0.0`；`isFallbackAdapter=false` | ① `PLAYWRIGHT_CHANNEL=msedge npm run test:e2e:virtual-mesh`（与 Chrome 生成的 7 张基线比对）<br>② `node scripts/bench-virtual-mesh-m2.mjs --browser msedge` + 比较器（跨浏览器 → 性能阈值 SKIP） | ① **8/8 PASS**（最终代码线 `68854b9b4` 19.0 s；像素与 Chrome 基线一致）<br>② **29/29 硬门禁 PASS**（最终代码线 `68854b9b4` 重采）；比较器硬门禁 12/12（未开截图），性能阈值 22 项 `SKIP(cross-env: browser msedge≠chrome; browser.version ...)`；记录值：`Demo.loadMs=2858`、`Metrics.loadMs=1302`、`pipelineTotalMs=209.8`、`rafP50=17.9 ms`、`gpuP50=0.036 ms`、`Streaming.loadMs=1326`、`firstConvergedMs=778.4`、`bootstrapMs=191.2`、`rangeRequests=28 / bytes=696,569 / decodedPages=104`、`workerDecodeMs=228.2` | Phase A `1063/bench-edge.json`（参考）+ Phase B 最终代码线记录（`1063b-v2/bench-edge.json`；本文件 §1/§4） |
| 同上（Windows 10 + RTX 3070 的 CPU/软件渲染） | Chrome 159 headless + **`--use-webgpu-adapter=swiftshader`** | `adapterInfo=google / swiftshader /  / `（软件适配器；`isSoftwareAdapter` 新判据按 `swiftshader` 命中，不再依赖裸 `google`） | ① `VM_E2E_CHROME_ARGS="--use-webgpu-adapter=swiftshader" npm run test:e2e:virtual-mesh`<br>② `node scripts/bench-virtual-mesh-m2.mjs --adapter swiftshader --allow-software --warmup 10 --frames 30` + 比较器 | ① **8/8 PASS**（最终代码线 `68854b9b4` 18.3 s；仅行为层：就绪/非回退/资产 `citadel_128` 或 `world_demo`/0 error；回退场景校验 `#banner` 明确提示；画布亮像素仅 annotation，不作阈值/截图断言）<br>② **29/29 硬门禁 PASS**（最终代码线 `68854b9b4` 重采）；比较器硬门禁 12/12，性能阈值 22 项 `SKIP(software-renderer)`；`gpuP50=12.264 ms`、`rafP50=45.5 ms`（硬件 0.036 / 17.7 ms，差两个数量级，证明软件耗时不可作性能依据）；`rangeBytes=696,569`、`decodedPages=104` | Phase A `1063/bench-swiftshader.json` + Phase B 最终代码线记录（`1063b-v2/bench-swiftshader.json`；本文件 §1/§4） |
| WSL2 Ubuntu 24.04 · g++ 13.3.0 · Node v22.24.0（无浏览器/无 GPU） | —（纯离线链路） | — | ① Phase A：`node scripts/vm-asset-pipeline.mjs --out tmp/vm-asset-pipeline --res 32`（small 确定性/校验/打包/解码 + citadel_128 全量打包/解码）<br>② Phase B：世界包生成 `node tools/vgm-offline/make-world-demo.mjs --out <dir> --verify`（纯 Node，不需要 g++） | ① Phase A 记录：冷编译 **11/11 PASS / 11.26 s**，缓存复用 **10/10 PASS / 1.31 s**；`citadel_128.vgc` v1.1 `1,254,817 B` / sha256 `9dcca53a…f2750`，v1.0 兼容 `1,265,377 B` / sha256 `1841d6c9…dd9a8b`<br>② 世界包 `world_demo.vwp1` **92,480 B** / sha256 `57607832…d18e9`（3 资产 / 4 贴图 / 1 材质 / 3 实例，Node 生成约 **0.30 s** + verify-vwp1 约 **0.26 s**；`--verify` 全量解码 `RESULT=OK`） | 本文件 §3；Phase A `1063/vm-asset-pipeline.report.json` |
| GitHub Actions `ubuntu-latest`（CI） | 系统 Chrome + SwiftShader（无 GPU） | `virtual-mesh-e2e` 中由页面 `getInfo().adapterInfo/isFallbackAdapter` + 共享 `isSoftwareAdapter` 判定软件适配器 | ① `virtual-mesh-assets`：`vm-asset-pipeline.mjs`（新增世界包 + 干净 head/脱敏元数据）+ `check-virtual-mesh-bench --check-baseline` + 上传构建产物/世界包 artifact<br>② `virtual-mesh-e2e`（`needs: virtual-mesh-assets`）：下载同 run artifact → `verify-virtual-mesh-asset-handoff.mjs`（离线校验报告/字节/sha256/解码/脱敏/`gitHead=github.sha`/`workingTreeDirty=false`）→ `--prepare-e2e` → `npm run test:e2e:virtual-mesh`（8 场景软件行为层）→ `npx playwright test e2e/virtualMeshHandoff.spec.ts`（浏览器加载 CI 构建世界包与 VGC1） | Phase A：run 49948501462 / 49949505855 / 49952751691 / master 49985046875 全绿。**Phase B（历史/最终分列）**：<br>· 历史 run [49992194765](https://github.com/feng3d-labs/feng3d/actions/runs/49992194765)（head `5a3507077`，PR merge ref `866fc4958`）：资产 **16 s / 16/16**，artifact **18 文件 / 2,753,639 B**；e2e **2m27s**（离线 16/16、8 passed/28.4 s、交接 2 passed/1.1 m）。<br>· 已审 head `adda5c001` 最终 run [49994610386](https://github.com/feng3d-labs/feng3d/actions/runs/49994610386)（PR merge ref `082eb82e9c8562d531be43c61cfdf9da41799ee2`）：资产 **30 s / 16/16**，artifact **18 文件 / 2,753,629 B**；e2e **2m26s**（离线 16/16、8 passed/30.4 s、交接 2 passed/1.1 m，World 1.7 s + Streaming 1.0 m 软件收敛按口径 annotation）；质量门禁 5m04s（覆盖率 Branches **59.03%**，15688/26573）。<br>· **审核修复后新 head run**：见 PR #1092 正文/CI checks（要求 5 job 全绿，同样校验 18 文件 artifact/离线 16/16/交接 2/2）。 | 本文件 §3.2/§3.3/§5；CI run 日志与 artifact |
| **未验证（Phase C）** | Firefox / Safari / 移动端浏览器（Android/iOS） | AMD / Intel / 集成 GPU / 其他驱动；Linux 硬件 GPU；macOS；Vulkan 后端 | 跨 GPU/浏览器全矩阵、5 world 多资产场景、10M+ 资产跨机权威基准、自托管 GPU 像素/基准门禁 | **未验证**（不虚报；本机仅 NVIDIA RTX 3070 + Chrome/Edge 159） | 见 §1.2 方案与 §7 风险 → Phase C |

### 1.1 后端证据口径（不虚报）

- 浏览器 WebGPU API **不暴露 Dawn 后端名字符串**（`GPUAdapter.info` 只有 `vendor/architecture/device/description`；本轮进一步在示例页 `getInfo()` 中暴露 `isFallbackAdapter`，不伪造后端名）。因此：
  - Windows 上 Chrome/Edge 默认启动与 `--use-webgpu-adapter=d3d12` 强制启动都返回 `nvidia / ampere`，且强制 D3D12 下 e2e 8/8 通过——本文件记录为「**Windows 强制 D3D12 flag 路径实测通过**」；不把 `chrome://gpu` 或未验证的 Vulkan 路径写成已验证。
  - CDP `SystemInfo` 的 `glImplementationParts=(gl=egl-angle,angle=d3d11)` / `supportsDx12=false` 描述的是 **ANGLE GL 上下文能力**，不是 Dawn/WebGPU 后端，不能拿来冒充 WebGPU D3D12 证据；该输出仅作为系统 GPU 设备（RTX 3070 + Basic Render Driver）与 `webgpu=enabled` 的旁证。
  - 软件路径可用 `--use-webgpu-adapter=swiftshader` 明确切换，`adapterInfo` 变为 `google / swiftshader`，与硬件 `nvidia / ampere` 可区分；`--use-webgpu-adapter=vulkan` 在本机 `supportsVulkan=false` 环境下仍返回 `nvidia / ampere`，**无法确认实际后端**，不计入 Vulkan 已验证（Phase C 用 Chromium 日志/Dawn 调试开关或 Vulkan 硬件 runner 确认）。
- 采样协议：headless Chrome/Edge，视口 1440×840、DPR=1；rAF 60 Hz vsync 上限；GPU timestamp 仅覆盖 `@feng3d/virtual-mesh` 的 `VirtualMeshShade` RenderPass（非整帧，且受频率/功耗波动，见 [virtual-mesh-benchmark-thresholds.md](./virtual-mesh-benchmark-thresholds.md)）。

### 1.2 跨平台 / 跨 GPU / 移动端后续方案（Phase C，自托管 GPU runner）

本批无可用 AMD/Intel/Linux GPU/macOS/Android 硬件，**如实标未验证**；后续按以下最小可行方案落地（不把未跑的矩阵写成已验证）：

1. **自托管 GPU runner（桌面像素/基准门禁）**：
   - 标签约定：`self-hosted` + `gpu` + `os`（`windows`/`linux`/`macos`）+ `vendor`（`nvidia`/`amd`/`intel`）+ `tier`（`pixel`/`perf`）；
   - 新增独立 workflow（如 `virtual-mesh-gpu.yml`，`workflow_dispatch` + 标签/夜间触发）跑 `npm run test:e2e:virtual-mesh`（真实 GPU 像素基线）与 `bench-virtual-mesh-m2.mjs` + `check-virtual-mesh-bench.mjs --measured`；托管 `ubuntu-latest` 保持现有行为层 + 资产链路门禁（快速、稳定）；
   - **按环境分基线**：为每类 runner 生成独立的 `.verify/<spec>.<env>/*.png` 与独立 `baseline-<env>.json`（含 `environmentKey=vendor/arch/browser/browser.version`），比较器在该 env 内判定性能阈值；不同环境绝不强行共用像素/性能阈值（只做结构性硬门禁：非回退、页 CRC、Range 206 不整包回退、资产 sha256）。
   - 像素基线在首次上线时由人工确认生成并经 PR 评审（`golden:update` 显式刷新），不接受 CI 自动改写基线。
2. **Linux 硬件 GPU / AMD / Intel**：WSL2 或原生 Linux runner（Mesa RADV/ANV 或厂商驱动）+ Chrome `--enable-unsafe-webgpu --ignore-gpu-blocklist`；先按 1 的方案生成各后端独立基线/阈值，再决定是否纳入必过门禁。
3. **macOS / Safari / Firefox**：Playwright `webkit` / `firefox` 通道覆盖浏览器行为层；Safari 的 WebGPU 支持与 `bgra8unorm-storage` 能力需实测后决定是行为层还是降级提示断言（不能假定通过）；像素/性能基线留 macOS 硬件 runner。
4. **Android / iOS 真机**：USBSerial/adb 连接的 Chrome（`adb reverse tcp:3000 tcp:3000` + `--enable-unsafe-webgpu`）或 Playwright Android；先做行为层（加载就绪/非回退/0 error/回退提示）与移动端兼容报告（`getMobileCompatReport()`，见 [virtual-mesh-quality.md](./virtual-mesh-quality.md)），GPU 像素/性能基线与按环境阈值待硬件可用后评估；`docs/virtual-mesh-quality.md` 的移动端评估结论仅作 CPU/预算侧依据，不冒充实机证据。
5. **10M+ 跨机基准**：沿用 §4.3（基准文档）的临时生成与既有脚本；在 GPU runner 上固定 `citadel_1024.vgm` sha256 输入，按环境记录吞吐/内存/流式分项，取得多机数据后再决定是否入阈值。
6. **编辑器主视口像素基线**：编辑器 UI 含 Element Plus 字体/面板，跨平台像素易抖；先由 #1062 已有行为/集成验证脚本与 `editor-e2e` job 守行为层，像素基线待独立配置（编辑器 dev server + 固定字体）后再纳入 Phase C/后续。

### 1.3 软件渲染降级口径与适配器判定（Phase B 收窄）

- **共享判据**：`scripts/virtual-mesh-software-adapter.mjs` 被 e2e 与基准脚本共用，并暴露 `isSoftwareAdapter(adapterInfo, { isFallbackAdapter })` 与 `isSoftwarePageInfo(info)`：
  - 旧 Phase A `/swiftshader|llvmpipe|software|basic render|microsoft basic|google/i` 的**裸 `google` 已移除**（`google / 硬件架构` 不再误判降级）；
  - 新判据：文本/字段含 `swiftshader` / `llvmpipe` / `softpipe` / `lavapipe` / `software` / `basic render` / `microsoft basic` / 独立词 `warp`，或显式 `isFallbackAdapter === true`；
  - 示例页 `VirtualMeshDemo` / `VirtualMeshStreamingDemo` / `VirtualMeshWorldDemo` 的 `getInfo()` 增加 `isFallbackAdapter`（读取 `GPUAdapter.isFallbackAdapter`），e2e 与基准脚本优先结合此标志判定。
  - 单测：`scripts/test/virtualMeshSoftwareAdapter.spec.ts` **6 条**（硬件不误判 / SwiftShader·llvmpipe·Basic Render·WARP·Lavapipe 命中 / 裸 `google` 回归不命中 / `isFallbackAdapter=true` 优先 / 对象字段形式 / `isSoftwarePageInfo` 组合）。
- **降级口径（与 Phase A 一致并覆盖新场景）**：真实 GPU 上执行全部行为层 + 画布亮像素（`minLitPixels=20000`）+ 像素基线 + 流式收敛/页 CRC/Range；软件 WebGPU 上只严格校验行为层（就绪/回退状态符合预期、资产/世界包正确、`#banner` 回退提示、页面与 Playwright 的 console/page/validation error 为 0，仅放行 `device|gpu|instance dropped` 环境噪声），画布亮像素与像素基线仅记录 annotation、不作阈值/截图断言；流式收敛未在窗口内完成时跳过收敛/CRC/Range 断言并 annotation（行为层加载/就绪/非回退仍严格）。

## 2. e2e 视觉基线（核心交付）

### 2.1 接入方式

| 项 | 内容 |
|---|---|
| 清单 | `e2e/virtualMesh.config.ts`：**8 个场景**（`VirtualMeshDemo`、`VirtualMeshDemoVisBuffer`、`VirtualMeshDemoOcclusion`、`VirtualMeshMetricsDemo`、`VirtualMeshStreamingDemo`、`VirtualMeshStreamingDemoFallback`、`VirtualMeshWorldDemo`、`VirtualMeshWorldDemoFallback`），每项含 `url`（可带 query 触发回退）、页面调试 API 名、确定性视角、`maxDiffPixelRatio=0.01`、`minLitPixels=20000`、`expectFallback`/`expectReady`/`expectedAsset`/`debugMode`/`occlusion`/`visibilityBuffer`/`visualBaseline` |
| 用例 | `e2e/virtualMesh.spec.ts`：复用根 `playwright.config.ts`（dev server 3000、单 worker、`channel: chrome`、`.verify/{testFileName}/{arg}{ext}` 快照路径）；`e2e/virtualMeshHandoff.spec.ts`：CI 资产 artifact 浏览器交接（仅 `VM_E2E_HANDOFF_ARTIFACT_DIR` 设置且 `--prepare-e2e` 就位时运行，否则 skip） |
| 命令 | `npm run test:e2e:virtual-mesh`（校验 8 场景）；`npm run test:e2e:virtual-mesh:update`（真实 GPU 重新生成基线，之后必须 `npm run golden:update` 显式刷新 `scripts/e2e-golden-baseline.json`）；`npm run test:e2e:virtual-mesh:handoff`（交接验证，需先准备 artifact） |
| 基线位置 | `.verify/virtualMesh.spec.ts/*.png`（7 张真实 GPU 基线，沿用 `.verify/` 入库约定；`e2e-golden-baseline.json` 共 **205** 个基线 = 既有 201 + 新增 4） |
| 输入资产 | 仓库内轻量预览资产 `citadel_128.vgm`（2,470,327 B / sha256 `7c937be1…e12646`）与确定性世界包 `resources/virtual-mesh/world/world_demo.vwp1`（92,480 B / sha256 `57607832…d18e9`，3 资产 / 4 张 VTC1 贴图 / 3 实例）；大资产不入库 |
| 画面口径 | 1440×840 DPR=1；隐藏覆盖层（`.panel, #banner, #progress`）后只比较 WebGPU 画布；确定性视角/调试模式：Demo 默认全貌、DemoVisBuffer 中景 + `visbuffer` 调试视图（遮挡/VisBuffer 开启）、DemoOcclusion 中景 + `occlusion` 调试视图、Metrics 视角 A、Streaming `near`、World 默认视角、WorldFallback 回退单资产（世界包缺失 → 单资产 citadel_128 静态 Lambert）；`VirtualMeshStreamingDemoFallback` 为 `?no-webgpu=1` 行为层提示（不比较像素）；`toHaveScreenshot` 容差 `0.01`（未放宽，R8 例外 0/1） |
| 判定层次 | **行为层**（所有环境含无 GPU CI）：回退状态与预期一致、就绪（如需）、资产/世界包 URL 符合预期、回退场景 `#banner` 可见且含回退/不可用/失败原因、页面自身与 Playwright 收集的 console/page/validation error 为 0（软件渲染下仅放行 device/gpu/instance dropped 环境噪声；软件渲染下亮像素仅记录 annotation，**不作亮像素阈值/截图断言**）；**真实 GPU 追加**：画布亮像素 ≥ 20000（防黑屏）、流式收敛且解码页 CRC 校验数=解码页数、Range 请求 > 0、与像素基线比对；**像素层**（仅真实 GPU）：与基线比对 |
| CI 能力说明 | GitHub 托管 runner 无 GPU：实测其软件 WebGPU（SwiftShader）设备在数秒后被回收、画布截图为黑、流式收敛等待会卡在「提交帧」——与 `docs/CI.md` §2.3 对无 GPU runner 的记录一致。因此 `virtual-mesh-e2e` job 只严格校验行为层（8 场景全部执行；7 个视觉场景检测到软件适配器后跳过像素基线/画布黑屏，1 个回退提示场景校验提示与无错误；另跑 2 条资产交接浏览器用例），**不作亮像素阈值/截图断言**；**CI 托管 runner 的 SwiftShader 仅验证行为层；真实 GPU 像素基线由本地实测证据覆盖，自托管 GPU 像素门禁为 Phase C**；完整基准同样在真实 GPU 上运行（本地/自托管 GPU runner） |

### 2.2 基线记录（环境 / commit / 阈值 / 统计）

| 项 | 值 |
|---|---|
| 生成时间 | 2026-12-17 |
| 生成代码基线 | 分支 `feat/virtual-mesh-m2p2-engineering`（base `origin/master=9dbfe57fc`）工作树生成基线并提交于 commit `47edfae1e`；合并 #1091 后最终代码线 `adda5c001` 复核初次通过；**合并 #1093（`0c137b427`）后按新画面重新生成 `VirtualMeshWorldDemo.png` 并刷新 golden（`68854b9b4`），最终代码线 `68854b9b4` 复验 Chrome 8/8（18.1 s）、Edge 8/8（19.0 s）、强制 D3D12 8/8（17.6 s）、强制 SwiftShader 8/8（18.3 s），像素差异 0** |
| 环境 | Windows 10 Pro 19045 · Chrome 159.0.8154.60 headless · NVIDIA RTX 3070（驱动 32.0.15.6094）· adapter `nvidia / ampere` · Viewport 1440×840 DPR=1 · `PLAYWRIGHT_HEADLESS=1` |
| 资产 | `citadel_128.vgm` 2,470,327 B / sha256 `7c937be174eb659449032be0dd930bdb63c210148eaf7f83332fc12395e12646`；`world_demo.vwp1` 92,480 B / sha256 `576078323fd7b434660d67a95cae4dbe4b4f52a4fdd735c758b754be7ebd18e9` |
| 收敛/等待 | 页面 `waitIdle`/`waitForConverged` + 5 个 rAF + 隐藏面板后再等 2 个 rAF；无动画/随机（`setAutoRotate(false)`、`setContinuousRender(false)`、`setView` 固定视角、`setDebugMode` 固定调试视图） |
| 基线 PNG | **7 张**（明细见下表；`VirtualMeshStreamingDemoFallback` 为行为层场景无基线；合并 #1093 后仅 `VirtualMeshWorldDemo.png` 画面更新为 224,872 B / sha256 `b13064dd…23467b`，其余 6 张逐字节未变） |
| 稳定性 | 同机 Chrome 连续 3 次（生成 + 2 次校验）均 8/8 PASS（17.2–18.5 s，像素差异 0）；最终代码线 `68854b9b4` 复验 Chrome/Edge/D3D12/SwiftShader 均 8/8（18.1/19.0/17.6/18.3 s；SwiftShader 仅行为层） |
| 阈值 | `maxDiffPixelRatio=0.01`（与全局默认一致；`scripts/check-e2e-thresholds.mjs` 已纳入 `e2e/virtualMesh.config.ts` 扫描，放宽上限 1 项且须中文理由，当前 0/1） |
| 门禁联动 | `scripts/check-e2e-golden.mjs` 覆盖 `.verify/virtualMesh.spec.ts/*.png`（当前 **205** 个基线，未显式刷新清单即失败）；`npm run test:e2e` 也会执行 `virtualMesh.spec.ts`（交接 spec 无 artifact 时自动 skip） |
| 编辑器主视口/导入 UI | **本批未新增像素基线（如实说明）**：编辑器已有 #1062 Phase B 的主视口/导入集成验证脚本（`scripts/virtual-mesh-editor-phaseb-verify.mjs`）与 `editor-e2e` 行为层 job；编辑器 UI 字体/面板跨平台像素抖动大，像素基线需独立模式与固定字体配置，避免与并行任务冲突，列为 Phase C/后续扩展（见 §1.2 第 6 条） |

| 基线文件 | 场景/视角 | 尺寸 | 大小 | sha256 | 亮像素（RGB 和 > 50） | 亮像素占比 | 高亮像素（>160） | 平均 RGB 和 |
|---|---|---|---:|---|---:|---:|---:|---:|
| `.verify/virtualMesh.spec.ts/VirtualMeshDemo.png` | 默认全貌（Hi-Z + VisBuffer 默认开启） | 1440×840 | 251,250 B | `92e7aae3…f54f7c` | 161,703 | 13.37% | 106,831 | 55.15 |
| `.verify/virtualMesh.spec.ts/VirtualMeshDemoVisBuffer.png` | 中景 + Visibility Buffer 调试视图（遮挡/VisBuffer 开启） | 1440×840 | 347,419 B | `ea81fa81…e22509` | 475,633 | 39.32% | 475,633 | 199.68 |
| `.verify/virtualMesh.spec.ts/VirtualMeshDemoOcclusion.png` | 中景 + Hi-Z 遮挡调试视图 | 1440×840 | 460,379 B | `33dc3647…9881a5` | 475,633 | 39.32% | 475,633 | 140.76 |
| `.verify/virtualMesh.spec.ts/VirtualMeshMetricsDemo.png` | 固定视角 A 全貌 | 1440×840 | 251,250 B | `92e7aae3…f54f7c` | 161,703 | 13.37% | 106,831 | 55.15 |
| `.verify/virtualMesh.spec.ts/VirtualMeshStreamingDemo.png` | 流式收敛后近景 `near` | 1440×840 | 510,854 B | `16995f6b…658ae` | 1,209,600 | 100.00% | 784,459 | 222.95 |
| `.verify/virtualMesh.spec.ts/VirtualMeshWorldDemo.png` | VWP1 多资产 PBR 世界包默认视角（3 资产 / 4 贴图 / 3 实例；合并 #1093 后重生成） | 1440×840 | 224,872 B | `b13064dd…23467b` | 98,704 | 8.16% | 88,304 | 46.38 |
| `.verify/virtualMesh.spec.ts/VirtualMeshWorldDemoFallback.png` | 世界包缺失回退单资产 `citadel_128` 静态 Lambert | 1440×840 | 384,450 B | `d9bfcbdd…61bc05d` | 302,990 | 25.05% | 185,720 | 74.87 |

> 说明：Demo 与 Metrics 使用同一视角（默认全貌）且同资产同时刻，画面逐字节一致（sha256 相同，属确定性证据，不是漏测）；DemoVisBuffer/DemoOcclusion 调试模式与默认着色画面显著不同（亮像素 39.32% vs 13.37%，平均 RGB 199.68/140.76 vs 55.15）验证调试路径确实渲染；Streaming 用 `near` 近景覆盖不同 LOD/页集合路径；WorldDemo 为 PBR 砖墙世界包默认视角（合并 #1093 画质/阴影/后处理改进后重生成：224,872 B / 8.16% 亮像素 / avg 46.38，仍远超 `minLitPixels=20000`）；WorldDemoFallback 与 Demo/World 画面均不同，证明回退路径被真实渲染。

### 2.3 干净 clone 复核命令

```bash
npm ci
npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3000 --strictPort   # 或让 Playwright 自起
PLAYWRIGHT_HEADLESS=1 npm run test:e2e:virtual-mesh              # 真实 GPU：8 场景行为层 + 亮像素≥20000 + 7 张像素基线；软件/无 GPU：仅严格行为层（亮像素只记 annotation）
node scripts/check-e2e-thresholds.mjs && node scripts/check-e2e-golden.mjs
# 跨浏览器/软件冒烟（可选）：
PLAYWRIGHT_HEADLESS=1 PLAYWRIGHT_CHANNEL=msedge npm run test:e2e:virtual-mesh
PLAYWRIGHT_HEADLESS=1 VM_E2E_CHROME_ARGS="--use-webgpu-adapter=d3d12" npm run test:e2e:virtual-mesh
PLAYWRIGHT_HEADLESS=1 VM_E2E_CHROME_ARGS="--use-webgpu-adapter=swiftshader" npm run test:e2e:virtual-mesh
# 本机并行工作树避让 3000 端口（可选）：PLAYWRIGHT_DEV_PORT=3100 PLAYWRIGHT_BASE_URL=http://127.0.0.1:3100 ...
```

## 3. CI 离线资产构建链路（`virtual-mesh-assets` job）

### 3.1 链路与命令

`scripts/vm-asset-pipeline.mjs`（零 npm 依赖，只需 system g++ 与 Node 22）在 `ci.yml` 末尾的 `virtual-mesh-assets` job 中运行：

```bash
node scripts/vm-asset-pipeline.mjs --out tmp/vm-asset-pipeline --builder .ci-cache/vgm-builder --res 32
node scripts/check-virtual-mesh-bench.mjs --check-baseline
```

链路步骤（每步均有 PASS/FAIL 检查项与耗时记录，写入 `report.json` / `run.log`）：

1. **编译/复用 `vgm-builder`**（`tools/vgm-builder` C++20 + OpenMP）：`--builder .ci-cache/vgm-builder` 已存在（缓存命中）则跳过编译，否则 `g++ -O3 -std=c++20 -fopenmp -Wall -Wextra tools/vgm-builder/main.cpp -o <builder>`；
2. **小型确定性资产**：`--preset small --res 32` 连续构建两次到临时文件，断言逐字节一致（本次实测 `159,274 B` / sha256 `910aba48…ee4b476`，同参数双次构建一致；不跨编译器冻结 C++ 产物 sha256，避免 runner 升级误红）；
3. **结构/不变量校验**：`tools/vgm-offline/verify-vgm.mjs` + `verify-vgm-invariants.mjs`（`RESULT=OK`）；
4. **打包与解码校验**：`pack-vgc1.mjs --verify --manifest --stats --pages-per-slice 4` → 再打包一次比对 `.vgc` 确定性 → `verify-vgc.mjs --vgm <源> --decode`（逐页 VMZ8 重组与源 `.vgm` bit-exact）；
5. **仓库内预览资产 `citadel_128.vgm` 全量链路**：校验源 sha256= `7c937be1…e12646` → `verify-vgm-invariants` → `pack-vgc1 --verify` → 断言默认（#1060 Phase B v1.1/VMR3 元数据）`.vgc` 字节 `1,254,817 B` 与 sha256 `9dcca53a7cc0737feaca54aca6ba29d3321f79faa17faccf371211919f0f2750`，另以 `--metadata-codec vmt3` 断言 Phase A v1.0 字节 `1,265,377 B` / sha256 `1841d6c9d971c89f57e3f98e5248b9e8facc1f54279a57514a697317f8dd9a8b`（兼容回归）→ `verify-vgc --decode --vgm`（200 页结构/CRC/逐页解码）；
6. **确定性 VWP1 世界包（Phase B 新增）**：`node tools/vgm-offline/make-world-demo.mjs --out <out>/world --verify` → 断言 `world_demo.vwp1` 字节 `92,480 B` / sha256 `576078323fd7b434660d67a95cae4dbe4b4f52a4fdd735c758b754be7ebd18e9`、7 个文件（vwp1/manifest/build.json/4 张 `.vtc1`）齐全 → `verify-vwp1.mjs`（结构/CRC/内嵌 VGC1 + VTC1 全量解码 `RESULT=OK`）；世界包与仓库 `resources/virtual-mesh/world/` 逐字节一致；
7. **干净 head/脱敏元数据（Phase B 新增）**：`report.meta` 记录 `gitHead`、`workingTreeDirtyAtRun`、时间与命令；报告/日志中的仓库根、Windows 盘符与 POSIX 绝对路径统一脱敏为 `<repo>` / `<local-path>`（`sanitizeText`），供公开 artifact/证据使用；
8. **上传 artifact（供同 run e2e 交接）**：`vm-asset-pipeline-<run_id>-attempt<n>`（保留 14 天）包含 `report.json`、`run.log`、`assets/*.manifest.json`、`assets/*.stats.json`、`assets/*.vgm`、`assets/*.vgc`、`world/`。

### 3.2 缓存策略与耗时（实测）

| 场景 | 命令 | 耗时 | 结果 |
|---|---|---:|---|
| 冷缓存（编译 builder，Phase A 记录） | `node scripts/vm-asset-pipeline.mjs --out tmp/vm-asset-pipeline --res 32`（WSL Ubuntu 24.04 g++ 13.3 / Node 22.24.0） | 总 **11.26 s**（编译 9.98 s；两次 small 构建 0.35 s；verify 0.09 s；small pack 0.21 s + 解码校验 0.07 s；citadel pack 0.29 s + 解码校验 0.12 s） | 11/11 PASS |
| 命中缓存（复用 builder，Phase A 记录） | `--builder <已编译 builder>` | 总 **1.31 s** | 10/10 PASS |
| 世界包生成 + 全量解码校验（Phase B，本机纯 Node） | `make-world-demo.mjs --out tmp/world --verify` + `verify-vwp1.mjs world_demo.vwp1` | 生成 **约 0.30 s** + 校验 **约 0.26 s**（92,480 B / 4 张 VTC1 / 3 实例） | `RESULT=OK`（与仓库世界包 sha256 一致） |
| CI 实测（Phase A） | `virtual-mesh-assets` job | 首次冷缓存 job 墙钟 23 s（编译 7.54 s / pipeline 8.39 s）；缓存命中 job 墙钟 13–15 s | PASS（run 49948501462 / 49949505855） |
| CI 实测（历史 run 49992194765，head `5a3507077`，含世界包 + artifact 上传） | `virtual-mesh-assets` job | job 墙钟 **16 s**（06:28:10→06:28:26 UTC）；pipeline **1.53 s**（smallBuild 355.9 ms / smallPack 88.9 ms / citadelPack 237.4 ms / citadelVerify 87.9 ms / worldBuild **126.8 ms** / worldVerify **66.4 ms**）；builder 缓存命中（跳过编译） | **16/16 PASS**（缓存命中；冷编译会多 `builder.compiled` 共 17 项）；artifact **18 文件 / 2,753,639 B**（`report.json`、`run.log`、3 manifest、2 stats、`small_32.vgm` 159,282 B、3 `.vgc`（`citadel_128.vgc` 1,254,817 B / v1.0 1,265,377 B / `small_32.vgc` 89,814 B）、`world/` 7 文件）；`meta.gitHead=866fc4958…`（PR merge ref = `github.sha`）、`workingTreeDirtyAtRun=false` |
| CI 实测（历史已审 head `adda5c001` run 49994610386） | `virtual-mesh-assets` job | job 墙钟 **30 s**（06:44:54→06:45:24 UTC）；builder 缓存命中；pipeline 约 1.5 s | **16/16 PASS**；artifact **18 文件 / 2,753,629 B**；`meta.gitHead=082eb82e9c8562d531be43c61cfdf9da41799ee2`（PR merge ref = `github.sha`）、`workingTreeDirtyAtRun=false`（已下载 artifact 核对 18 文件/report meta）；历史记录，最终以审核修复后新 head run 为准（见 PR 正文/CI checks） |
| CI 实测（最终代码线 `68854b9b4` + 审核修复后新 head run） | `virtual-mesh-assets` job | 新 head run 见 PR #1092 正文/CI checks（含合并 #1091/#1093 后最终基线校验 `--check-baseline`） | 16/16 预期/已测；artifact **18 文件**（新 head 大小/meta 以新 head run 为准：历史 run 2,753,639 B / 2,753,629 B 分列见 §5.1 P2-2 行） |

- Actions 缓存：`actions/cache@v4` 缓存 `.ci-cache/vgm-builder`，key=`vgm-builder-${{ runner.os }}-${{ hashFiles('tools/vgm-builder/**') }}`，源码变更自动失效；命中时脚本直接复用（省 ~10 s 编译）；`.ci-cache/` 已加入 `.gitignore`（避免被 `git status --porcelain` 计为脏工作树，保证 `workingTreeDirtyAtRun=false`）。
- 大资产不入库：`tmp/vm-asset-pipeline/` 被 `.gitignore` 忽略；仓库唯一入库 `.vgm` 仍是 `citadel_128.vgm`（2.36 MiB，`.gitignore` 单文件例外，见 #1076），世界包 92,480 B 为确定性小资产（随仓库发布）。GitHub runner 自带 g++ 13.3 / Node 22，job 不执行 `npm ci`、不依赖 GPU。

### 3.3 资产构建 → 浏览器 e2e artifact 交接（Phase B 新增）

- **同 run 链路**：`virtual-mesh-e2e` 增加 `needs: virtual-mesh-assets`；下载同名 artifact 到 `tmp/vm-asset-artifact/`。
- **离线校验（`scripts/verify-virtual-mesh-asset-handoff.mjs`）**：
  - `--dir tmp/vm-asset-artifact --expect-head "${{ github.sha }}" --require-clean`：校验 `report.format`/`summary.result=PASS`/全部 `checks` 通过、`meta.gitHead===github.sha`、`meta.workingTreeDirtyAtRun===false`、`smallVgm`/`smallVgc`/`citadel128Vgc`/`world` 文件字节与 sha256 与 report 一致、`verify-vwp1` 全量解码 `RESULT=OK`、`verify-vgc --decode` 对仓库 `citadel_128.vgm` 逐页 bit-exact、证据文本无本机/runner 绝对路径、`run.log` 存在非空；
  - `--prepare-e2e`：把 artifact 的 `world/` 复制到 `packages/feng3d/examples/resources/virtual-mesh/ci-artifact-world/`、`assets/citadel_128.vgc` 复制到 `ci-artifact-citadel_128.vgc`（均临时、不入库；结束后 `--cleanup` 清理，`if: always()`）；
  - 本地预演：用仓库工具生成 `world_demo.vwp1` + `pack-vgc1` 生成 `citadel_128.vgc`（v1.1 sha256 `9dcca53a…f2750`）构造等价 artifact，`--prepare-e2e` 后真实 GPU 浏览器运行 `e2e/virtualMeshHandoff.spec.ts` **2/2 PASS**（7.0 s）。
- **浏览器交接用例（`e2e/virtualMeshHandoff.spec.ts`，仅 `VM_E2E_HANDOFF_ARTIFACT_DIR` 设置时运行）**：
  1. `WorldDemo` 加载 `ci-artifact-world/world_demo.vwp1`：`getInfo().assetUrl` 指向 artifact、`isReady=true` 非回退、世界 `worldId=feng3d_pbr_demo_world` / 3 资产 / 4 贴图 / 3 实例 / 3 runtime、0 诊断错误（软件噪声过滤），并请求 `/virtual-mesh/ci-artifact-world/world_demo.vwp1` 校验响应字节 sha256 与 report 一致；
  2. `StreamingDemo` 加载 `ci-artifact-citadel_128.vgc`：`assetUrl` 指向 artifact、`isReady=true` 非回退、`streamingEnabled=true`、请求 `/virtual-mesh/ci-artifact-citadel_128.vgc` 校验 sha256；真实 GPU 断言收敛 + 解码页>0 + 页 CRC=解码页数 + Range 请求>0；软件环境收敛未完成时按 Phase A 口径只严格校验行为层并 annotation。
- **CI 实测（历史 run 49992194765，head `5a3507077`）**：`virtual-mesh-e2e` 步骤 6 下载 artifact、步骤 7 离线校验（`--expect-head 866fc495… --require-clean`，输出 `RESULT: PASS (16/16 checks)`；本地对同一 artifact 复跑同样 16/16 PASS）、步骤 8 `--prepare-e2e`（`world=576078323fd7… vgc=9dcca53a7cc0…`）、步骤 9 dev server 就绪、步骤 10 `npm run test:e2e:virtual-mesh` **8 passed（28.4 s，软件行为层；各场景 0.97–6.8 s）**、步骤 11 `e2e/virtualMeshHandoff.spec.ts` **2 passed（1.1 m：WorldDemo 1.3 s + StreamingDemo 1.0 m）**、步骤 12 cleanup（清理 `ci-artifact-world/`、`ci-artifact-citadel_128.vgc`）/步骤 13 上传诊断均成功；job 墙钟 **2m27s**（含 `npm ci` + Playwright 安装约 44 s）。
- **CI 实测（已审 head `adda5c001` 最终 run 49994610386）**：`virtual-mesh-e2e` 离线校验 **16/16 PASS**（`--expect-head 082eb82e… --require-clean`；本地可对下载 artifact 复跑）、`--prepare-e2e` 成功、8 场景软件行为层 **8 passed（30.4 s）**、浏览器交接 **2 passed（1.1 m：WorldDemo 1.7 s + StreamingDemo 1.0 m，软件收敛等待按口径 annotation）**、cleanup 成功；job 墙钟 **2m26s**（06:45:27→06:47:53 UTC）。
- **CI 实测（最终代码线 `68854b9b4` + 审核修复后新 head run）**：见 PR #1092 正文/CI checks（要求 5 job 全绿：离线校验 16/16、8 场景 8/8、交接 2/2、cleanup 成功；artifact 18 文件、以新 head run 为准；本分支已合并 #1091 与 #1093）。

## 4. 基准与阈值门禁（概述）

完整口径、22 项性能阈值表、权威/参考基线区分、10M+ 说明与限制见 [virtual-mesh-benchmark-thresholds.md](./virtual-mesh-benchmark-thresholds.md)。要点：

- `scripts/bench-virtual-mesh-m2.mjs`：`citadel_128.vgm` × 三个示例页采集冷/热缓存加载、Metrics 视角 A 帧时（rAF/CPU/submit/GPU timestamp）、流式 Range 请求/字节/Worker 解码/页完整性/收敛，输出小型 JSON + CSV + 可选截图；软件适配器识别改用共享收窄判据（去掉裸 `google`）；
- **干净 head 权威基线（Phase B 核心，审核 P1-1 修复后重采于最终代码线）**：在**包含合并 #1091（origin/master `e3a642bc1`）与 #1093（origin/master `8050f4afb`，画质/阴影/后处理）的干净 head `68854b9b48808236b8692f06596ee77dc6316b51`**（`git status --porcelain` 为空、`workingTreeDirtyAtRun=false`）连续两次全新 dev server 运行，均 **29/29 PASS**；比较器硬门禁 15/15 + 性能阈值 22/22 PASS；更新 `docs/benchmarks/1063-virtual-mesh-bench-baseline.json`（`baselineKind=authoritative`、`referenceRun.gitHeadAtRun=68854b9b4…`、`workingTreeDirtyAtRun=false`、`validationRuns` 留档两份新读数、`history` 记录 adda5c001/17f26db7b/30b1aeb3d）与 CSV；采样后仅提交基线/CSV/文档/证据（`git diff 68854b9b4..<新head> --stat -- packages/virtual-mesh/src` 为空——运行时零差异；合并 #1093 后 `VirtualMeshWorldDemo.png` 基线与 golden 已在采样前同步提交）；历史采样 `adda5c001`、`17f26db7b` 仅作历史记录；Phase A 参考基线（`30b1aeb3d` / dirty）同为历史；
- `scripts/check-virtual-mesh-bench.mjs`：`--check-baseline` 离线校验并**强制权威绑定**（`baselineKind=authoritative`、40 位 `gitHeadAtRun`、`workingTreeDirtyAtRun=false`、有效 `measuredAt`），拒绝 Phase A 式脏工作树参考冒充；`--measured` 比较硬门禁始终执行，性能阈值仅在真实 GPU 且环境指纹一致时按 `max(baseline×maxRatio, baseline+allowance)` 判定，软件渲染/跨环境如实 `SKIP`；
- 比较器/适配器单测：`scripts/test/virtualMeshBenchThresholds.spec.ts` **10 条** + `virtualMeshBenchThresholdsEdge.spec.ts` 5 条 + `virtualMeshSoftwareAdapter.spec.ts` **6 条** = 21 条；
- 口径诚实：不把 VM 公开数字（5 world 0.9921 / 39.80 dB / 787 FPS）当阈值（场景/资产/口径不可比，仅口径参考）；软件耗时只记录；GPU timestamp 波动大，阈值允许宽容差且跨机不判定；10M+ 本批只补方案说明、未在本机运行/不虚报。

## 5. 门禁集成与文档同步

| 门禁/环节 | 衔接方式 |
|---|---|
| eslint（`lint:ci`） | 新增 `scripts/*.mjs`、`scripts/test/*.ts` 自动纳入既有 `scripts/**` 扫描（零警告）；本批修改的 7 个脚本/单测本地 eslint 0 error 0 warning；`e2e/` 按仓库既有约定不在 eslint 范围 |
| 单元测试 / 覆盖率 | 新增 `scripts/test/virtualMeshSoftwareAdapter.spec.ts`（6 条）+ 扩充 `virtualMeshBenchThresholds.spec.ts`（+1 条）共 +7 条；不改变 `packages/*/src` 覆盖率分母，覆盖率地板/阈值无需调整；`docs/CI.md` 计数与本文件同步（以 CI 为准） |
| R8 视觉阈值防漂移 | `scripts/check-e2e-thresholds.mjs` 扫描 `e2e/virtualMesh.config.ts`（存在且 ≥1 页面；放宽项上限 1、须中文理由；当前 0/1，新增 4 场景仍全部 `0.01` 未放宽） |
| golden 防无声更新 | `scripts/check-e2e-golden.mjs` 自动纳入 `.verify/virtualMesh.spec.ts/*.png`，清单 `scripts/e2e-golden-baseline.json` 刷新为 **205** 个（既有 201 + 新增 4） |
| 文档漂移 | `scripts/check-docs-links.mjs` / `check-doc-refs-in-code.mjs` 覆盖本文件与基准文档/脚本引用；**以 CI 读数为准**（本地工作树常含临时目录使文件计数略高；计数差属环境口径，不改判据） |
| 许可合规 | 新增脚本/文档/基准/世界包为 feng3d 原创 MIT；`node scripts/check-license-compliance.mjs` 99 项判据通过；不新增 / 不扩写许可检查（按负责人 2026-12-16 口径），不因许可阻断 |
| CI 执行 | `ci.yml` 末尾两个 job（追加在既有 job 之后，不改既有步骤行号）：`virtual-mesh-assets`（编译/复用 builder → small 确定性 → 校验/打包/解码 → citadel_128 全量 → **世界包生成/校验** → `--check-baseline` → 上传 report/产物/世界包 artifact）；`virtual-mesh-e2e`（**`needs: virtual-mesh-assets`** → 下载 artifact → **离线交接校验** → 准备临时产物 → 起 dev server → 8 场景行为层 e2e → **资产交接浏览器 2 用例** → 清理临时产物 → 上传诊断） |
| 本批实测（本地，最终代码线 `68854b9b4`，含 #1091 + #1093） | 全量 `vitest run` **461 passed files + 3 skipped（464）/ 5075 passed + 4 skipped（5079）**；相关单测 21/21 PASS；e2e 8/8（Chrome 18.1 s、Edge 19.0 s、D3D12 17.6 s、SwiftShader 18.3 s）；基准 29/29 ×2 + 比较器 15/15 + 22/22（最终代码线干净重采）；Edge/SwiftShader 基准 29/29（硬门禁 12/12、性能 22 SKIP）；`VirtualMeshWorldDemo.png` 按 #1093 新画面重生成（golden 205 刷新）；世界包生成/校验 OK |
| CI 实测（历史 run 49992194765，head `5a3507077`） | `virtual-mesh-assets` **16 s PASS（16/16；缓存命中，pipeline 1.53 s；artifact 18 文件/2,753,639 B）**；`virtual-mesh-e2e` **2m27s PASS（8/8 + 交接 2/2 + 离线校验 16/16）**；质量门禁 **6m39s PASS**（全量 460/5054+4 skip；覆盖率 68.35/**59.02（历史 run）**/62.51/69.37；虚高/地板/分表一致通过；文档链接 110/1077 坏链 0；doc-refs 2857/238；golden 205；R8 0/1；许可 99/0）；编辑器 43 s；编辑器 e2e 3m45s |
| CI 实测（历史已审 head `adda5c001` run 49994610386） | `virtual-mesh-assets` **30 s PASS（16/16；artifact 18 文件/2,753,629 B；meta 082eb82e…）**；`virtual-mesh-e2e` **2m26s PASS（8/8 / 30.4 s + 交接 2/2 / 1.1 m + 离线校验 16/16）**；质量门禁 **5m04s PASS**（全量 460/5054+4 skip；覆盖率 68.35/**59.03**/62.51/69.37；文档链接 110/1077 坏链 0；doc-refs 2857/238；golden 205；R8 0/1；许可 99/0）；编辑器 49 s；编辑器 e2e 3m30s；PR preview/Deploy pages success（未打 preview label → 构建 skipped） |
| CI 实测（最终代码线 `68854b9b4` + 审核修复后新 head run） | 新 head run 见 PR #1092 正文/CI checks（要求 5 job 全绿：权威基线 22 项/`--check-baseline`、golden 205、离线 16/16、handoff 2/2、链接 0 坏链、合并 #1091/#1093 后测试计数以该 run 为准） |

### 5.1 文档/计数口径勘误（Phase B）

| 项 | 旧口径（Phase A/前批遗留） | 修正后（本批） |
|---|---|---|
| `docs/CI.md` 当前测试基线（§1 与 §2.1 第 13 步） | 436 文件 / 4900 通过（+2 skip，合计 4902），已落后于 master | 更新为 **461 文件 / 5075 通过 + 4 skip（合计 5079）**（合并 master #1091 + #1093 后本机全量实测：461 passed files + 3 skipped（464）/ 5075 passed + 4 skipped；含本批 #1063 Phase B +1 文件 +7 条；历史合并 #1091 后、#1093 前为 460/5054+4 skip。CI 新 head 实测见 §5/PR 正文） |
| 本机 vs CI 测试计数 | 两处长期不同步（如 199 vs 200 passed 类差异） | 统一口径：**以 CI run 为准**；本机 Windows 全量并行时 `scripts/test/gateExitCodesRoster.spec.ts` 的临时目录清理偶发 `EBUSY`（环境抖动，单跑通过；Linux CI 不受影响），本机验证可用 `--exclude` 并在文档注明，不改测试或门禁 |
| `virtual-mesh` 包当前测试数（user-guide / tests.md） | 28 个常规测试文件 / 199 条通过 + 2 skip 基准 spec | 实测（合并 #1091 + #1093 后 `vitest run packages/virtual-mesh`）：**34 个测试文件（31 通过 / 3 默认 skip 基准）/ 236 条通过 + 3 skip（共 34 文件 / 239 条含 skip；含 #1093 `qualityPhaseB.spec.ts` 等 +21 条）**；`virtual-mesh-tests.md` 历史批次段落保留原文并加计数勘误说明 |
| 覆盖率取整差 | 文档表一位小数（如 68.3/59.0/62.5/69.4）与 `coverage-summary` 两位小数（CI master `e3a642bc1` 实测 68.34/59.02/62.51/69.36；历史 PR run 49992194765 实测 68.35/59.02/62.51/69.37；已审 head run 49994610386 实测 **68.35/59.03/62.51/69.37**，Branches 59.03% = 15688/26573；合并 #1093 后文档表 Branches 为 59.37% / 16066/27060）并存易被误读 | 明确：表内为一位小数显示口径，门禁以 `coverage-summary` 原始值与 `coverage-by-package --check` 为准（行容差 0.5），二者非门禁差异；**合并 #1093 后最终覆盖率以新 head CI run 为准（见 PR 正文）；59.03%/59.02% 保留时须标注历史 run（49994610386 / 49992194765）**；`docs/CI.md` §1/§1.3 注明 |
| `check-doc-refs-in-code` 文件/引用计数 | 本机 2804 文件/231 引用 vs CI 2784/231 混写 | **以 CI 为准**：master `e3a642bc1` CI 实测 **2853 文件 / 236 引用**，PR run 49992194765 与 49994610386 均为 **2857 文件 / 238 引用**（此前 master `9dbfe57fc` 为 2842/236）；合并 #1093 后新 head CI 读数见 PR 正文；本机含临时/未跟踪目录时计数更高，不再作为口径 |
| 参考基线 vs 权威基线（P1-1 修复） | Phase A 称 3 页基线/基准为「参考基线」但部分表述易与权威混同；审核前权威基线采样于合并 #1091 前的 `17f26db7b` | 基准 JSON 明确 `baselineKind=authoritative` + 干净 head 绑定；**审核修复后最终权威基线重采于 `68854b9b4`（包含合并 #1091 与 #1093 的最终代码线）**，`referenceRun.history` 保留 `adda5c001`（#1091 后/#1093 前）、`17f26db7b`（#1091 前）、`30b1aeb3d`（Phase A）；采样后仅基线/CSV/文档/证据提交，运行时零差异（`git diff 68854b9b4..<新head> --stat -- packages/virtual-mesh/src` 为空）；资产 report 新增 `workingTreeDirtyAtRun` 并由 CI 离线校验断言 `gitHead=github.sha`/`dirty=false` |
| 证据路径清洗 | Phase A pr-screenshots 的 `1063-bench-compare-windows.json` 等含本机绝对路径 | Phase B：`vm-asset-pipeline.mjs` 输出前 `sanitizeText` 脱敏；`verify-virtual-mesh-asset-handoff.mjs` 断言 artifact 报告/日志无 Windows/POSIX 绝对路径；pr-screenshots `1063b/` 与审核修复后新增 `1063b-v2/`（仅新增、不 force）证据入库前统一脱敏（仅保留 `<repo>`/`<local-path>` 占位），仓库文档/PR 正文 D 盘路径 0 |
| 证据日志编码（P3-2） | 旧 `1063b/logs/pw-*.log` 与 `bench-edge/swiftshader.log` 为 Windows PowerShell 重定向产生的 UTF-16LE，直接按 UTF-8 读取会出现 NUL/替换符 | 审核修复后新增证据 `1063b-v2/` 所有 JSON/日志均规范化 **UTF-8（无 BOM、无 NUL）** 并脱敏；旧 `1063b/` 保留不改并在 `1063b-v2/README.md` 标注为历史 UTF-16LE；`1063b-v2/legacy-logs-utf8/` 提供旧 `pw-*.log` 的 UTF-8 重编码副本 |
| 资产 artifact 文件数/大小（P2-2） | 误写为「15 文件」、未区分历史/最终 run | 实际 **18 文件**：历史 run 49992194765（head `5a3507077`）**2,753,639 B** / `meta.gitHead=866fc4958…`；已审 head `adda5c001` 最终 run 49994610386 **2,753,629 B** / `meta.gitHead=082eb82e9c8562d531be43c61cfdf9da41799ee2`；审核修复后新 head run 以新 head 实测为准（见 PR 正文） |
| `docs/virtual-mesh-benchmark-thresholds.md` 旧阈值与参考混写 | 阈值 baseline 为 Phase A 参考读数（含 v1.0 Range 字节 707,129、预热 dev server 口径），后更新为 17f26db7b / adda5c001 采样（均早于最终代码线合并） | 更新为**最终代码线 `68854b9b4`（含 #1091 + #1093）** 的权威基线读数（`Demo.loadMs=2572`、`bootstrapMs=192.4`、`gpuP50=0.036`、`workerDecodeMs=231.3`、v1.1 Range 696,569），保留 Phase A 与 adda5c001/17f26db7b 历史对照说明；采样后运行时零差异 |

## 6. 本地/CI 验收步骤（干净 clone）

```bash
# A. 纯 Node 离线门禁（无需浏览器/GPU）
node scripts/check-e2e-thresholds.mjs
node scripts/check-e2e-golden.mjs
node scripts/check-virtual-mesh-bench.mjs --check-baseline
npx vitest run scripts/test/virtualMeshBenchThresholds.spec.ts scripts/test/virtualMeshBenchThresholdsEdge.spec.ts scripts/test/virtualMeshSoftwareAdapter.spec.ts
node tools/vgm-offline/verify-test-fixtures.mjs

# B. 离线资产链路（Linux / WSL2，g++ C++20 + OpenMP + Node 22）
node scripts/vm-asset-pipeline.mjs --out tmp/vm-asset-pipeline --res 32
# 预期 RESULT: PASS（检查项含 world.vwp1.bytes/sha256/files/verify-vwp1；见 CI report）

# C. e2e 视觉基线（真实 GPU：8 场景行为层 + 亮像素≥20000 + 7 张像素基线；软件/无 GPU：仅严格行为层）
npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3000 --strictPort
PLAYWRIGHT_HEADLESS=1 npm run test:e2e:virtual-mesh     # 预期 8 passed（真实 GPU ~17–19 s）

# D. M2 轻量基准 + 阈值比较（真实 GPU 判定性能阈值；软件渲染需 --allow-software）
node scripts/bench-virtual-mesh-m2.mjs --out tmp/vm-bench/bench.json --screenshots tmp/vm-1063b-evidence/bench
node scripts/check-virtual-mesh-bench.mjs --measured tmp/vm-bench/bench.json
# 预期 RESULT: PASS (29/29) 且比较器硬门禁 15/15 + 性能阈值 22/22

# E. 资产构建 → 浏览器交接（本地预演；CI 由 artifact 自动完成）
node scripts/verify-virtual-mesh-asset-handoff.mjs --dir tmp/vm-asset-artifact --prepare-e2e
VM_E2E_HANDOFF_ARTIFACT_DIR=tmp/vm-asset-artifact PLAYWRIGHT_HEADLESS=1 npx playwright test e2e/virtualMeshHandoff.spec.ts
node scripts/verify-virtual-mesh-asset-handoff.mjs --cleanup
# 预期 2 passed
```

## 7. 风险与 Phase C 映射（不虚报）

| 项 | Phase A 现状 | Phase B 进展（本批） | 剩余风险/限制 → Phase C |
|---|---|---|---|
| 干净 head 权威基线 | Phase A 为参考运行（`30b1aeb3d` / dirty=true） | ✅ 已升级并经审核 P1-1 修复：**最终权威基线采样于 `68854b9b4`（已包含 `0c137b427` 合并 origin/master `8050f4afb`/#1093 与 `5a3507077` 合并 origin/master `e3a642bc1`/#1091 的最终代码线）** / `dirty=false`，run1/run2 均 29/29 + 15/15 + 22/22 PASS；`validateBaseline` 强制权威绑定；历史采样 `adda5c001`/`17f26db7b` 仅作历史记录；采样后仅基线/CSV/文档/证据提交（运行时零差异）；资产 artifact 离线校验绑定 `github.sha`/clean | 后续更新基线须走文档 §5 干净流程；不采用脏工作树读数 |
| e2e 视觉场景 | 3 页各 1 视角（3 张基线） | ✅ 扩展为 8 场景 / 7 张真实 GPU 基线（新增 Demo VisBuffer/Hi-Z 调试视图、WorldDemo PBR、WorldDemo 回退）+ Streaming 无 WebGPU 回退行为层；合并 #1093 后 `VirtualMeshWorldDemo.png` 按新画面重生成并刷新 golden（224,872 B / sha `b13064dd…23467b`）；最终代码线 `68854b9b4` 复验 Chrome/Edge/D3D12/SwiftShader 全部 8/8（18.1/19.0/17.6/18.3 s） | 编辑器主视口/导入 UI 像素基线（§1.2 第 6 条）、更多调试视图/多视角/5 world 多资产页面 |
| CI 资产链路与交接 | 资产 job 独立构建并上传 report/manifest；e2e job 独立运行（无资产交接） | ✅ 同 run artifact 交接：资产 job 新增世界包 + 上传产物/世界包 artifact（**18 文件**，历史 run 2,753,639 B / 已审 head 最终 run 2,753,629 B）；e2e job `needs` 下载 → 离线校验（sha256/解码/脱敏/干净 head）→ 准备临时产物 → 浏览器加载 CI 构建世界包与 VGC1 并校验字节 sha256 | 托管 runner 无真实 GPU，交接的流式收敛/像素断言仍只在真实 GPU 判；自托管 GPU 像素/基准门禁 |
| 跨 GPU/浏览器/Windows D3D12/移动端 | 仅本机 NVIDIA RTX 3070 + Chrome/Edge 159 + 强制 D3D12/SwiftShader + WSL 离线链路 | 补充最终代码线 `adda5c001` 下 Edge 8/8 + 基准 29/29（跨浏览器 SKIP）、D3D12 8/8、SwiftShader 8/8 行为层 + 基准 29/29（软件 SKIP）；适配器判定收窄 + 6 条单测；给出自托管 GPU runner/移动端方案（§1.2） | AMD/Intel/集成 GPU、其它驱动、Linux 硬件 GPU、macOS/Safari、Firefox、Android/iOS 真机、Vulkan 后端均**未验证**；需硬件 runner 与按环境分基线 |
| 性能基准与 10M+ | `citadel_128` 轻量基准 + 22 项同环境阈值；10M+ 未自动化 | ✅ 最终权威基线（`adda5c001` 含 #1091）+ 校验加固 + Edge/SwiftShader 同 head 重采；文档补 10M+ 临时生成/既有脚本/跨机方案（§4.3）；本轮未运行 10M+（不虚报） | 10M+ `citadel_1024` 跨机权威基准、按环境分基线/独立 perf runner、GPU timestamp 稳定化 |
| 软件适配器识别 | 正则含裸 `google` | ✅ 收窄为共享纯函数（去裸 google，结合 `isFallbackAdapter` + software 特征），3 个示例页暴露 `isFallbackAdapter`，e2e/基准共用 + 6 条单测 | 新适配器/浏览器命名变化需在单测补充；不把软件耗时当性能证据 |
| 文档/计数/证据口径 | 本机 vs CI 计数混写、参考/权威混同、证据含本机路径 | ✅ `docs/CI.md`/matrix/thresholds/user-guide/tests 计数与口径勘误（§5.1）；证据脱敏脚本 + CI 校验；链接可达性表（§8） | 文档计数随 CI run 同步；链接可达性在最终 head 复核 |
| CI 时长 | 资产 15–23 s、e2e 59–63 s、质量门禁 ~5–6 min | 新增世界包生成/校验（~0.6 s）+ e2e job 依赖资产 job（串行 +~20 s）+ 交接 2 用例（~10–20 s）+ 8 场景行为层（较 3 场景增加，见 §5 CI 实测）；总时长可控（<10 min） | 若引入自托管 GPU runner 需另行评估耗时/缓存 |
| 许可 | 仅原创新增文件；未复制 VM 代码/资产；不新增许可门禁 | 新增世界包/脚本/基线/截图均 feng3d 原创 MIT 或既有资产；许可 99 项判据通过 | 发布侧许可自动化归 #1064 |

## 8. 证据与链接

- **仓库内基线**：`.verify/virtualMesh.spec.ts/*.png`（7 张，随 PR 提交并由 golden 清单 205 守护）。
- **仓库内数据**：`docs/benchmarks/1063-virtual-mesh-bench-baseline.json`（权威基线，含 run1/run2 留档）、`docs/benchmarks/1063-virtual-mesh-bench.csv`、`docs/benchmarks/1060-codec-bench.json`（既有）、`docs/benchmarks/1056-virtual-mesh-metrics.json`（既有）。
- **权威基线绑定说明**：**最终权威基线 `referenceRun.gitHeadAtRun=68854b9b48808236b8692f06596ee77dc6316b51`（包含合并 #1091 与 #1093 的最终代码线）**、`workingTreeDirtyAtRun=false`、`baselineKind=authoritative`；历史采样 `adda5c001`（#1091 后/#1093 前）、`17f26db7b`（#1091 前）与 Phase A 参考 `30b1aeb3d` 记录在 `referenceRun.history` 与 thresholds §3.2。资产报告由 CI `virtual-mesh-assets` 在干净 checkout 上生成（`meta.gitHead=github.sha`：历史 run 49992194765 = `866fc4958…` / 已审 head run 49994610386 = `082eb82e9c8562d531be43c61cfdf9da41799ee2`、`workingTreeDirtyAtRun=false`），并由 `virtual-mesh-e2e` 离线校验断言；审核修复后新 head run 以新 head 的 `github.sha` 与 18 文件 artifact 为准（见 PR 正文）。
- **Phase B 证据（`pr-screenshots` 分支，commit-pinned raw；仅新增、不 force）**：
  - `1063b/`（旧证据，保留不改）：历史采样 `17f26db7b` 的基准 JSON/对比/日志、旧 CI artifact（run 49992194765，18 文件/2,753,639 B）、基线截图/HUD 截图等 40 文件；**注意其 `logs/pw-*.log` 与 `bench-edge/swiftshader.log` 为旧 PowerShell 重定向的 UTF-16LE**（见 `1063b-v2/README.md` 说明）。
  - `1063b-v2/`（审核修复后新增）：最终代码线 `68854b9b4` 两次干净重采基准（`bench1.json`/`bench2.json`、`compare1.json`/`compare2.json`、`run1.log`/`run2.log`）、同 head Edge/SwiftShader 重采记录、全部日志 **UTF-8（无 BOM、无 NUL）规范化**、旧 `pw-*.log` 的 UTF-8 重编码副本（`legacy-logs-utf8/`）、新 head CI artifact（18 文件）报告/日志、CI 日志、基线/HUD 截图与图片统计、`git-diff-zero-runtime.txt`（`git diff 68854b9b4..<新head> --stat -- packages/virtual-mesh/src` 为空证明）。
- **证据脱敏做法**：
  - `scripts/vm-asset-pipeline.mjs` 在写 `report.json`/`run.log` 前把 `<repo>`、驱动/临时绝对路径替换为占位符；
  - `scripts/verify-virtual-mesh-asset-handoff.mjs` 断言 artifact 报告/日志无 Windows 盘符或 POSIX 用户/临时目录绝对路径；
  - 上传到 pr-screenshots 的 `1063b/` 与 `1063b-v2/` 证据文件在提交前统一脱敏（本地端口/路径替换为 `<local-port>`/`<local-path>`，不保留 Windows 盘符或用户目录绝对路径）；`1063b-v2/` 文本证据额外统一 UTF-8 编码。
- **链接可达性核对表（URL / 状态 / 时间；审核修复后新 head/证据的最终核对结果见 PR #1092 正文，2026-12-17 14:36 CST 历史核对如下）**：

| 链接/资源 | URL | 状态 | 核对时间 |
|---|---|---|---|
| PR #1092（审核修复后转 Ready；保持 MERGEABLE/CLEAN） | https://github.com/feng3d-labs/feng3d/pull/1092 | OPEN / Ready / MERGEABLE（暂不合并，送审核员按新 head 复审） | 2026-12-17 新 head 复核（见 PR 正文） |
| Issue #1063 | https://github.com/feng3d-labs/feng3d/issues/1063 | OPEN（Phase B 部分/主体交付，剩余 Phase C；PR 仅 `Refs #1063` 不关闭） | 2026-12-17 新 head 复核 |
| CI run（历史，head `5a3507077`） | https://github.com/feng3d-labs/feng3d/actions/runs/49992194765 | completed / success（资产 16 s / e2e 2m27s / 质量 6m39s / 编辑器 43 s / 编辑器 e2e 3m45s） | 2026-12-17 14:36 CST |
| CI run（历史，head `4634e30c8`） | https://github.com/feng3d-labs/feng3d/actions/runs/49993527839 | completed / success（质量 6m33s、资产 32 s、e2e 2m52s、编辑器 49 s、编辑器 e2e 3m28s） | 2026-12-17 14:44 CST |
| CI run（已审 head `adda5c001`） | https://github.com/feng3d-labs/feng3d/actions/runs/49994610386 | completed / success（质量 5m04s、资产 30 s、e2e 2m26s、编辑器 49 s、编辑器 e2e 3m30s） | 2026-12-17 14:51 CST |
| CI run（审核修复新 head） | 见 PR #1092 正文/checks | completed / success（5 job 全绿；以新 head run 为准） | 2026-12-17 新 head 复核 |
| 证据目录历史 `1063b/` | https://github.com/feng3d-labs/feng3d/tree/877fa8f60591365d1eb5e0b50fff32bc1fea028d/1063b | 存在（40 文件；旧日志为 UTF-16LE 历史证据，不在原处修改） | 2026-12-17 14:36 CST |
| 证据目录新增 `1063b-v2/` | 见 PR #1092 正文（新 pr-screenshots commit-pinned raw） | 存在（仅新增、不 force；新基准/日志/CI artifact 等） | 2026-12-17 新 head 复核 |
| Pages 主站/示例（合并后） | https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshWorldDemo.html （以及既有 `VirtualMeshDemo.html` / `VirtualMeshMetricsDemo.html` / `VirtualMeshStreamingDemo.html`） | 审查修复批未打 `preview` label，PR 预览部署 skipped（N/A）；合并后由 master Pages 部署生效；本批示例改动仅新增调试 API（`getInfo().isFallbackAdapter`/`WorldDemo getInfo/waitIdle`），不改变既有默认渲染行为 | 2026-12-17 新 head 复核 |
