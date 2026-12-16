# Third-Party Notices / 第三方声明

feng3d 自身以 MIT 许可发布（见根 [LICENSE](./LICENSE)，原文未改动）。本文件记录离线虚拟几何资产管线所引入的第三方代码与素材，以及 Apache-2.0 义务的履行方式。

## 1. webgpu-virtual-mesh（Apache-2.0）

- 项目：`webgpu-virtual-mesh`（虚拟几何 / micro-LOD 参考实现）
- 来源：<https://github.com/ericflo/webgpu-virtual-mesh>
- 锁定 commit：`563e2b04bdfeeb52ebbcc7da6d061f2a433a4167`（2026-12-05）
- 许可：Apache License, Version 2.0
- 署名/版权：上游仓库贡献者（`ericflo/webgpu-virtual-mesh` contributors）。上游源码、C++/WGSL/脚本中**没有版权头、没有 SPDX 标识，也没有 `NOTICE` 文件**（实测根目录仅 `LICENSE`，11,357 B）。
- 许可证副本：根目录 [`LICENSE-APACHE-2.0`](./LICENSE-APACHE-2.0) 为上游 `LICENSE` 全文原样副本，11,357 B，sha256 `c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4`（与上游 `563e2b04` 的 `LICENSE` 一致）。
- 使用范围与修改说明（由 feng3d 贡献者于 2026-12-16 引入 / 修改）：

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
- `make-test-textures.py` 生成的三张 `test_*.jpg` 为纯合成测试夹具（非第三方素材），不随仓库提交；上游 demo 世界的 Poly Haven / ThreeDScans CC0 素材未被复用，因此本 PR 不引入额外素材 credits。
- 商标规避：复用范围内不保留/不引入上游引擎商标名称；文档与代码统一使用「虚拟几何 / micro-LOD / cluster DAG」。

## 2. 工具链依赖（非代码复用，仅构建时需要）

- WSL2 Ubuntu 24.04.5、g++ 13.3.0（C++20 + OpenMP）
- Node.js 22.24.0（运行 `pack-static-min.mjs`、`verify-vgm.mjs`、`verify-pack.mjs`）
- Python 3.12.3 + Pillow 13.0.0 + pillow-avif-plugin 1.6.0 + numpy 2.5.5 + `avifenc` 1.0.4（`libavif-bin` 包，用于 AVIF 4:4:4 编码）

以上依赖均为独立安装的系统/运行时工具，不随本仓库再分发。
