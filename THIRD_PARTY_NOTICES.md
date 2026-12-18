# Third-Party Notices / 第三方声明

feng3d 自身以 MIT 许可发布（见根 [LICENSE](./LICENSE)，原文未改动）。本文件按 Apache License 2.0 §4 的要求记录本仓库使用的第三方代码/着色器/工具、来源、许可证与修改说明，并注明上游无 NOTICE 的事实。完整的仓库内审计结论、文件归属与复检步骤见 [docs/virtual-mesh-compliance.md](./docs/virtual-mesh-compliance.md)（#1057）。

## webgpu-virtual-mesh（Apache-2.0）

- 项目：`webgpu-virtual-mesh`（虚拟几何 / micro-LOD 参考实现）
- 来源 URL：<https://github.com/ericflo/webgpu-virtual-mesh>
- 锁定 commit：`563e2b04bdfeeb52ebbcc7da6d061f2a433a4167`（2026-12-05）
- 许可证：Apache License 2.0
- 版权/署名：`ericflo/webgpu-virtual-mesh` contributors。上游源码（C++/TS/WGSL/脚本）中**没有版权头、没有 SPDX 标识**；上游仓库**没有 `NOTICE` 文件**（此事实据实记录，无额外 NOTICE 内容需要保留；实测根目录仅 `LICENSE`，11,357 B）。
- 许可证副本：仓库根目录 [`LICENSE-APACHE-2.0`](./LICENSE-APACHE-2.0) 为上游 `LICENSE` 全文原样副本，与上游 `LICENSE` 逐字节一致，11,357 B，sha256 `c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4`。
- 上游商标自检口径：上游 `package.json` 有 `check:trademarks` 脚本（排除受保护引擎/产品名称）；本仓对应可重复门禁为 `node scripts/check-license-compliance.mjs`（禁用词口径写在脚本内，范围与结果见 [docs/virtual-mesh-compliance.md](./docs/virtual-mesh-compliance.md)）。

### 使用范围（#1053 离线资产管线）

使用范围与修改说明（由 feng3d 贡献者于 2026-12-16 引入 / 修改）：

| 本仓文件 | 上游来源 | 使用与修改说明 |
|---|---|---|
| `tools/vgm-builder/main.cpp` | `tools/vgm-builder/main.cpp` | 原样 vendor；仅在文件头添加 Apache-2.0 来源/修改声明注释，算法与实现未改动 |
| `tools/vgm-builder/cluster_dag.hpp` | `tools/vgm-builder/cluster_dag.hpp` | 同上（原样 vendor + 来源声明注释） |
| `tools/vgm-builder/meshlet_partition.hpp` | `tools/vgm-builder/meshlet_partition.hpp` | 同上（原样 vendor + 来源声明注释） |
| `tools/vgm-builder/vgm_format.hpp` | `tools/vgm-builder/vgm_format.hpp` | 同上（原样 vendor + 来源声明注释） |
| `tools/vgm-builder/mesh_gen.hpp` | `tools/vgm-builder/mesh_gen.hpp` | 同上（原样 vendor + 来源声明注释） |
| `tools/vgm-offline/vgm-meta.mjs` | `tools/vgm-meta.mjs` | 原样 vendor（仅添加来源/修改声明注释），由 `pack-static-min.mjs` 调用其 `buildVmt3MetaBuffer` |
| `tools/vgm-offline/compress-textures.py` | `tools/compress-textures.py` | 改写：保留 BT.709 AVIF 4:4:4 与 Cb-nulling 编码逻辑；适配跨文件系统临时目录（临时 PNG/AVIF 放到 `cacheDir` 内，避免系统临时目录与仓库目录位于不同挂载点时 `os.replace` 报 `EXDEV`），文件头添加来源/修改声明 |
| `tools/vgm-offline/pack-static-min.mjs` | `tools/pack-static.mjs` | 改写为最小子集离线 CLI：保留 3D-Hilbert 页重排、VMT3/VMS1 元数据、VGS1（rANS4 + Order-1 Edgebreaker）页编码、WMT1/WTX1 打包核心；移除整站构建、5 个世界/贴图自动发现、`dist/`、`report/`、`_headers`、NeuralColumn 部署耦合；新增通用 CLI（任意目录单资产打包）、`manifest.json`（大小/sha256/统计）与可选贴图子集；文件头添加来源/修改声明 |

- 未复制/未引入的上游内容：`src/engine/**`（运行时 TS/WGSL）、`src/world/**`、`src/demo/**`、`bench/**`、`report/**`、`docs/**`、`public/**`、demo 静态资产与贴图、`tools/fetch_*.py`、`tools/static-server.mjs`、`tools/deploy-static.mjs`。
- 本仓新增的 `tools/vgm-offline/build-vgm-builder.sh`、`build-asset.sh`、`setup-wsl-deps.sh`、`verify-vgm.mjs`、`verify-pack.mjs`、`make-test-textures.py`、`docs/virtual-mesh-offline-pipeline.md` 以及本任务新增的 `docs/virtual-mesh-compliance.md`、`scripts/check-license-compliance.mjs` 为 feng3d 原创（MIT），不来自上游。
- 第三方素材与 CC0 credits（#1053 口径）：仓库内**无 VM 上游素材文件**；`make-test-textures.py` 生成的三张 `test_*.jpg` 为纯合成测试夹具（非第三方素材），不随仓库提交。上游 demo 世界的 Poly Haven / ThreeDScans CC0 素材未被复用。另：#1053 的 `.vmesh2` 冒烟在本地另行下载并转换了 Poly Haven `coastal_cliff_01`（CC0 1.0，<https://polyhaven.com/a/coastal_cliff_01>），**仅用于本地验证、不随仓库分发**；如后续把该素材或其它 CC0 素材纳入示例/发布，须按 CC0 要求保留来源与署名。
- 第三方真实 PBR 小样（核心冲刺 C，#1060/#1061）：`packages/feng3d/examples/resources/virtual-mesh/real/1k/avif/` 下 4 个 AVIF 1K 文件（baseColor/normal/orm/emissive，合计 335,284 B）来自 Khronos glTF Sample Assets `Models/DamagedHelmet`（<https://github.com/KhronosGroup/glTF-Sample-Assets/tree/main/Models/DamagedHelmet>），上游 `LICENSE.md` 同时列出 **CC-BY-4.0**（模型本体，作者 ctxwing / theblueturtle_）与早期版本 **CC-BY-NC-4.0**；署名/许可文本/元数据随小样保存于同目录 `ATTRIBUTION.md` / `LICENSE.md` / `metadata.json`。2K 与 PNG/VTC1 本地生成/放置、不入库（`.gitignore` 忽略）。如不接受上游条款可移除该小样，示例 `assetmat=auto` 会自动回退随仓库的 MIT 程序化 VTC1 材质。

### 使用范围（#1054 @feng3d/webgpu 能力适配 spike）

本仓仅将以下两个 VM WGSL 文件原文用于 **wgsl_reflect 反射兼容性单元测试**（作为“VM 原始着色器口径”对照样本），未在运行时示例/spike 页面中加载或执行它们：

| 仓库内文件 | 上游文件 | 修改说明 | 日期 |
|---|---|---|---|
| `packages/webgpu/test/fixtures/vm/cull_select.wgsl` | `src/engine/shaders/cull_select.wgsl` | 仅在文件开头添加 Apache-2.0 修改声明注释行，正文未改动 | 2026-12-16 |
| `packages/webgpu/test/fixtures/vm/hiz_build.wgsl` | `src/engine/shaders/hiz_build.wgsl` | 仅在文件开头添加 Apache-2.0 修改声明注释行，正文未改动 | 2026-12-16 |

上述两个文件头部均包含「修改自 webgpu-virtual-mesh（Apache-2.0，…commit 563e2b04…）；由 feng3d 贡献者于 2026-12-16 修改」声明。

### 本仓原创/独立编写（#1054，MIT，未复制上游代码）

以下内容为 feng3d 贡献者独立编写或对既有 MIT 文件的原创修改，**未复制** webgpu-virtual-mesh 的源码或着色器文本：

| 本仓文件 | 归属 / 说明 |
|---|---|
| `packages/webgpu/src/data/DispatchIndirect.ts` | 新增类型（间接 compute dispatch 参数），feng3d 原创 |
| `packages/webgpu/src/data/ComputeObject.ts` | 既有文件，新增 `workgroupsIndirect?` 字段（feng3d 原创修改） |
| `packages/webgpu/src/internal/runComputeObject.ts` | 既有文件，新增 `dispatchWorkgroupsIndirect` 分支（feng3d 原创修改） |
| `packages/webgpu/src/caches/WGPUTimestampQuery.ts` | 既有文件，时间戳回读用 `noMutationCount` 包裹（feng3d 原创修改） |
| `packages/webgpu/src/index.ts` | 既有文件，导出 `DispatchIndirect`（feng3d 原创修改） |
| `packages/webgpu/examples/src/webgpu/virtualMeshCapabilitySpike/`（`index.html`、`index.ts`、`shaders.tsl.ts`、`verify-spike.mjs`） | 示例页 / TSL 着色器 / 验证脚本，feng3d 原创 |
| `packages/webgpu/test/virtualMeshCapabilitySpike.spec.ts` | 单元测试，feng3d 原创（仅读取上述两个 VM fixture 做反射对照） |
| `docs/virtual-mesh-webgpu-spike.md` | 结论文档，feng3d 原创 |

### 使用范围（#1055 虚拟几何运行时最小闭环）

| 本仓文件 | 上游来源 | 使用与修改说明 | 日期 |
|---|---|---|---|
| `packages/virtual-mesh/src/format/meshlet-decoder.ts` | `src/engine/meshlet-decoder.ts` | 复用（Apache-2.0）：解码算法与实现逐行一致，仅去除对 `./math.ts` 的类型 import（改为本地 `type Vec3 = readonly [number, number, number]`）；文件头含来源/commit/修改声明 | 2026-12-16 |

- 许可证副本：根 [`LICENSE-APACHE-2.0`](./LICENSE-APACHE-2.0) 与上游 `LICENSE` 逐字节一致（11,357 B，sha256 `c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4`）；上游无 `NOTICE`、源码无版权头（事实记录同上）。
- 本仓新增的 `packages/virtual-mesh/**`（除上表 `meshlet-decoder.ts`）、`packages/feng3d/examples/src/renderer/VirtualMeshDemo.*`、`virtualMeshVerify.mjs`、`docs/virtual-mesh-runtime.md` 为 feng3d 原创（MIT），未复制 webgpu-virtual-mesh 的运行时渲染器/页池/着色器文本。
- 仅借鉴思路/机制的要点（#1055）：阈值选层（`parentErrPx <= τ` 父门、`ownErrPx > τ` 细分）、法线锥球锥背面剔除、4 桶 ≤48/≤84/≤112/≤128 与 `firstVertex`/`baseVertex` 桶 0/512/1024/1536、`firstInstance = 0`、5×u32 间接绘制参数布局、八面体法线解码与 VMZ8 14-bit 位置量化语义（格式来自 #1053 `vgm_format.hpp` 第三方声明）。

### 仅借鉴思路、未复制代码的部分（#1054）

- 仅借鉴其公开的架构约束与机制：每 bind group ≤8 个 storage buffer、`firstInstance = 0`、`requiredLimits` 请求 `maxStorageBufferBindingSize`/`maxBufferSize`、`timestamp-query` 可选、`dispatchWorkgroupsIndirect` / `drawIndexedIndirect` 用法、`GPUBufferUsage.INDIRECT` 间接参数由 compute 写入等（见 `ARCHITECTURE.md` §4 与 `src/engine/renderer.ts`）。
- 未在运行时示例 / spike 页面中加载或执行上述两个 VM fixture；它们仅用于测试反射兼容性对照。

### 仅借鉴口径、未复制代码的部分（#1056 示例页与量化指标）

- **未复用/改写任何 webgpu-virtual-mesh 代码、脚本、着色器或 UI 文本**：`packages/feng3d/examples/src/renderer/VirtualMeshMetricsDemo.*`、`scripts/bench-virtual-mesh.mjs`、`docs/virtual-mesh-benchmarks.md` 与 `docs/benchmarks/**` 均为 feng3d 原创（MIT）。
- **仅借鉴公开指标口径与 bench 设计**：`bench/metrics.mjs` 的 nearest-rank percentile 定义，以及 `bench/run-perf-bench.mjs` 的「预热 + 连续 rAF 采样 + GPU timestamp p50/p95 + 主线程 CPU 帧时 + 池占用」测量口径（上游 `webgpu-virtual-mesh`，Apache-2.0，commit `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167`）；未复制其代码，脚本与指标采集均为独立实现。
- **引用公开数字与在线 demo 截图**：`docs/virtual-mesh-benchmarks.md` 与 PR 引用的 VM 公开数字（107.48M/253.2M 场景有效三角形、787 FPS = 1.270 ms GPU 耗时换算、609.8 GPU-FPS、几何池 36–56 MB、5 个 demo 世界、无 release/tag/npm）来自上游 README（commit `563e2b04…`，2026-12-05）；并排对比图左半部分截图取自在线 demo <https://webgpu-virtual-mesh.neuralcolumn.com/>（2026-12-16，默认世界「Sanctum of the Sun Canyon / Sunlit Sanctum」，Chrome 159 headless / Windows / NVIDIA Ampere / 1440×840），仅作口径与画面并排参考，不暗示上游为 feng3d 背书；未搬运其 5 个 world 素材/贴图，无 CC0 素材入库。

## 通用场景导入（Phase 1）：Basis Universal transcoder 与 glTF 样例

- **Basis Universal transcoder**（Apache-2.0）
  - 文件：`packages/feng3d/examples/resources/basis/basis_transcoder.js`（62,337 B，sha256 `48a0ef319a28bf0224ee88ded34f74eaf97c175bba9eb18b47fb9720510ad6c4`）、`basis_transcoder.wasm`（499,935 B，sha256 `79ae97d781e10a566659c689b7bb1de91726453f55f9f5e3bcc07a4e3904070f`）
  - 来源：Basis Universal（<https://github.com/BinomialLLC/basis_universal>，Apache-2.0），经 three.js r160 `examples/jsm/libs/basis/` 分发（<https://github.com/mrdoob/three.js/tree/r160/examples/jsm/libs/basis>）
  - 用途：仅在示例页 `VirtualMeshImportDemo` 中作为 KTX2/Basis→RGBA8 转码器；许可证副本见根 `LICENSE-APACHE-2.0`。文件未修改。
  - 来源/哈希说明同时记录在 `packages/feng3d/examples/resources/basis/README.md`。
- **Khronos glTF-Sample-Assets 样例（不随仓库提交）**
  - `tools/gltf-samples/fetch-samples.mjs` 下载缓存到 `packages/feng3d/examples/resources/gltf-samples/`（`.gitignore` 忽略，不入库）：DamagedHelmet（`glTF-Binary`，CC-BY-4.0，另列 CC-BY-NC-4.0）、FlightHelmet（`glTF-KTX-BasisU`，CC0-1.0/CC-BY-4.0）、ChronographWatch（`glTF-KTX-BasisU`，CC-BY-4.0，含 Khronos/DGG 商标）、可选 Sponza（`glTF`，Cryengine Limited License Agreement）。来源：<https://github.com/KhronosGroup/glTF-Sample-Assets>。
  - 示例页快捷样例按钮使用同一公开仓库的 jsDelivr CDN 地址（`https://cdn.jsdelivr.net/gh/KhronosGroup/glTF-Sample-Assets@main/...`）；需要联网，不随仓库分发素材。
- **测试夹具**：`packages/addons/test/fixtures/chronograph_dgg_basecolor.ktx2`（8,890 B）来自上述 ChronographWatch `glTF-KTX-BasisU`（CC-BY-4.0），仅用于验证 Basis→RGBA8 单测转码链路，随仓库提交时保留本署名。
- **程序化大样例**：`tools/vgm-offline/make-large-gltf.mjs` 生成的地形 GLB 与 `gltf-to-vm.mjs` 生成的 `.vgm/.vgc` 为 feng3d 原创程序化内容（MIT），输出到忽略/临时目录，不入库。

## 合规审计与复检（#1057）

- **2026-12-16 审计结论**：当前仓库实际入库的 VM 复用/改写/原文文件共 **10 个**（#1053 八文件 + #1054 两个 WGSL 测试 fixture），均已登记于本文件并带修改声明；`LICENSE-APACHE-2.0` 与上游原件逐字节一致（11,357 B / sha256 见上）；根 `LICENSE`（MIT）未改动；VM 相关新增内容商标禁用词 0 命中、无本地绝对路径残留、无二进制/大资产入库。详见 [docs/virtual-mesh-compliance.md](./docs/virtual-mesh-compliance.md)。
- **计划但尚未入库的复用项**：#1052 复用清单中的 R7–R11（`vgm-format.ts` / `meshlet-decoder.ts` / `vgs-codec.ts` / `static-range-source.ts` / `static-server.mjs`）在 #1055/#1056/M2 #1059 落地时若实际复用，须按同一流程补文件头声明、本文件登记与检查脚本清单；本任务不提前登记、不虚构已复制。
- **可重复检查**：`node scripts/check-license-compliance.mjs`（已挂根 `package.json` 的 `prelint:ci`，随 `npm run lint:ci` 进 CI；不依赖 git/网络/第三方包）；辅以 `node scripts/check-docs-links.mjs` 与 `npm run release:dry-run -- --force --no-build`。

## 工具链依赖（非代码复用，仅 #1053 离线构建时需要）

- WSL2 Ubuntu 24.04.5、g++ 13.3.0（C++20 + OpenMP）
- Node.js 22.24.0（运行 `pack-static-min.mjs`、`verify-vgm.mjs`、`verify-pack.mjs`）
- Python 3.12.3 + Pillow 13.0.0 + pillow-avif-plugin 1.6.0 + numpy 2.5.5 + `avifenc` 1.0.4（`libavif-bin` 包，用于 AVIF 4:4:4 编码）

以上依赖均为独立安装的系统/运行时工具，不随本仓库再分发。

## 商标与命名

本仓库 VM 相关新增代码、注释、文档、示例与截图不包含受保护引擎/产品商标字样（沿用 VM `check:trademarks` 口径）；统一使用「虚拟几何 / micro-LOD / cluster DAG」等中性命名。可重复检查：`node scripts/check-license-compliance.mjs`（商标禁用词 0 命中；范围与命令输出见 [docs/virtual-mesh-compliance.md](./docs/virtual-mesh-compliance.md)）。
