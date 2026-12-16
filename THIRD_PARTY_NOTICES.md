# Third-Party Notices / 第三方声明

feng3d 自身以 MIT 许可发布（见根 [LICENSE](./LICENSE)，原文未改动）。本文件按 Apache License 2.0 §4 的要求记录本仓库使用的第三方代码/着色器/工具、来源、许可证与修改说明，并注明上游无 NOTICE 的事实。

## webgpu-virtual-mesh（Apache-2.0）

- 项目：`webgpu-virtual-mesh`（虚拟几何 / micro-LOD 参考实现）
- 来源 URL：<https://github.com/ericflo/webgpu-virtual-mesh>
- 锁定 commit：`563e2b04bdfeeb52ebbcc7da6d061f2a433a4167`（2026-12-05）
- 许可证：Apache License 2.0
- 版权/署名：`ericflo/webgpu-virtual-mesh` contributors。上游源码（C++/TS/WGSL/脚本）中**没有版权头、没有 SPDX 标识**；上游仓库**没有 `NOTICE` 文件**（此事实据实记录，无额外 NOTICE 内容需要保留；实测根目录仅 `LICENSE`，11,357 B）。
- 许可证副本：仓库根目录 [`LICENSE-APACHE-2.0`](./LICENSE-APACHE-2.0) 为上游 `LICENSE` 全文原样副本，与上游 `LICENSE` 逐字节一致，11,357 B，sha256 `c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4`。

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
| `tools/vgm-offline/compress-textures.py` | `tools/compress-textures.py` | 改写：保留 BT.709 AVIF 4:4:4 与 Cb-nulling 编码逻辑；适配跨文件系统临时目录（临时 PNG/AVIF 放到 `cacheDir` 内，避免 `/tmp` 与 `/mnt/d` 之间 `os.replace` 报 `EXDEV`），文件头添加来源/修改声明 |
| `tools/vgm-offline/pack-static-min.mjs` | `tools/pack-static.mjs` | 改写为最小子集离线 CLI：保留 3D-Hilbert 页重排、VMT3/VMS1 元数据、VGS1（rANS4 + Order-1 Edgebreaker）页编码、WMT1/WTX1 打包核心；移除整站构建、5 个世界/贴图自动发现、`dist/`、`report/`、`_headers`、NeuralColumn 部署耦合；新增通用 CLI（任意目录单资产打包）、`manifest.json`（大小/sha256/统计）与可选贴图子集；文件头添加来源/修改声明 |

- 未复制/未引入的上游内容：`src/engine/**`（运行时 TS/WGSL）、`src/world/**`、`src/demo/**`、`bench/**`、`report/**`、`docs/**`、`public/**`、demo 静态资产与贴图、`tools/fetch_*.py`、`tools/static-server.mjs`、`tools/deploy-static.mjs`。
- 本仓新增的 `tools/vgm-offline/build-vgm-builder.sh`、`build-asset.sh`、`setup-wsl-deps.sh`、`verify-vgm.mjs`、`verify-pack.mjs`、`make-test-textures.py`、`docs/virtual-mesh-offline-pipeline.md` 为 feng3d 原创（MIT），不来自上游。
- `make-test-textures.py` 生成的三张 `test_*.jpg` 为纯合成测试夹具（非第三方素材），不随仓库提交；上游 demo 世界的 Poly Haven / ThreeDScans CC0 素材未被复用，因此 #1053 不引入额外素材 credits。

### 使用范围（#1054 @feng3d/webgpu 能力适配 spike）

本分支仅将以下两个 VM WGSL 文件原文用于 **wgsl_reflect 反射兼容性单元测试**（作为“VM 原始着色器口径”对照样本），未在运行时示例/spike 页面中加载或执行它们：

| 仓库内文件 | 上游文件 | 修改说明 | 日期 |
|---|---|---|---|
| `packages/webgpu/test/fixtures/vm/cull_select.wgsl` | `src/engine/shaders/cull_select.wgsl` | 仅在文件开头添加 Apache-2.0 修改声明注释行，正文未改动 | 2026-12-16 |
| `packages/webgpu/test/fixtures/vm/hiz_build.wgsl` | `src/engine/shaders/hiz_build.wgsl` | 仅在文件开头添加 Apache-2.0 修改声明注释行，正文未改动 | 2026-12-16 |

上述两个文件头部均包含「修改自 webgpu-virtual-mesh（Apache-2.0，…commit 563e2b04…）；由 feng3d 贡献者于 2026-12-16 修改」声明。

### 使用范围（#1055 虚拟几何运行时最小闭环）

| 本仓文件 | 上游来源 | 使用与修改说明 | 日期 |
|---|---|---|---|
| `packages/virtual-mesh/src/format/meshlet-decoder.ts` | `src/engine/meshlet-decoder.ts` | 复用（Apache-2.0）：解码算法与实现逐行一致，仅去除对 `./math.ts` 的类型 import（改为本地 `type Vec3 = readonly [number, number, number]`）；文件头含来源/commit/修改声明 | 2026-12-16 |

- 许可证副本：根 [`LICENSE-APACHE-2.0`](./LICENSE-APACHE-2.0) 与上游 `LICENSE` 逐字节一致（11,357 B，sha256 `c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4`）；上游无 `NOTICE`、源码无版权头（事实记录同上）。
- 本仓新增的 `packages/virtual-mesh/**`（除上表 `meshlet-decoder.ts`）、`packages/feng3d/examples/src/renderer/VirtualMeshDemo.*`、`virtualMeshVerify.mjs`、`docs/virtual-mesh-runtime.md` 为 feng3d 原创（MIT），未复制 webgpu-virtual-mesh 的运行时渲染器/页池/着色器文本。
- 仅借鉴思路/机制的要点（#1055）：阈值选层（`parentErrPx <= τ` 父门、`ownErrPx > τ` 细分）、法线锥球锥背面剔除、4 桶 ≤48/≤84/≤112/≤128 与 `firstVertex`/`baseVertex` 桶 0/512/1024/1536、`firstInstance = 0`、5×u32 间接绘制参数布局、八面体法线解码与 VMZ8 14-bit 位置量化语义（格式来自 #1053 `vgm_format.hpp` 第三方声明）。

### 仅借鉴思路、未复制代码的部分（#1054）

`packages/webgpu/src/data/DispatchIndirect.ts`（间接 compute dispatch 数据类型）、`packages/webgpu/src/internal/runComputeObject.ts` 的 `dispatchWorkgroupsIndirect` 分支、`packages/webgpu/examples/src/webgpu/virtualMeshCapabilitySpike/` 下的示例页/TSL 着色器/验证脚本，以及 `docs/virtual-mesh-webgpu-spike.md`：

- **未复制** webgpu-virtual-mesh 的源码或着色器文本；
- 仅借鉴其公开的架构约束与机制：每 bind group ≤8 个 storage buffer、`firstInstance = 0`、`requiredLimits` 请求 `maxStorageBufferBindingSize`/`maxBufferSize`、`timestamp-query` 可选、`dispatchWorkgroupsIndirect` / `drawIndexedIndirect` 用法、`GPUBufferUsage.INDIRECT` 间接参数由 compute 写入等（见 `ARCHITECTURE.md` §4 与 `src/engine/renderer.ts`）。

## 工具链依赖（非代码复用，仅 #1053 离线构建时需要）

- WSL2 Ubuntu 24.04.5、g++ 13.3.0（C++20 + OpenMP）
- Node.js 22.24.0（运行 `pack-static-min.mjs`、`verify-vgm.mjs`、`verify-pack.mjs`）
- Python 3.12.3 + Pillow 13.0.0 + pillow-avif-plugin 1.6.0 + numpy 2.5.5 + `avifenc` 1.0.4（`libavif-bin` 包，用于 AVIF 4:4:4 编码）

以上依赖均为独立安装的系统/运行时工具，不随本仓库再分发。

### 商标与命名

本仓库新增代码、注释、文档、示例与截图不包含受保护引擎/产品商标字样（沿用 VM `check:trademarks` 口径）；统一使用「虚拟几何 / micro-LOD / cluster DAG」等中性命名。
