# 虚拟几何原型：VM 复用清单、架构映射与 M1 里程碑

> 状态：**计划**。对应 M1 issue [#1052](https://github.com/feng3d-labs/feng3d/issues/1052)（复用清单与架构映射；M1 里程碑 #10）；第 1 轮产出仅含设计与离线工具链验证，M1 运行时实现尚未开始，代码落在 `feat/virtual-mesh-prototype` 分支。

## 0. 背景与基线

- **目标**：把 [ericflo/webgpu-virtual-mesh](https://github.com/ericflo/webgpu-virtual-mesh)（Apache-2.0，简称 VM）的虚拟几何能力（水密簇 DAG、VMZ8 压缩、GPU cull / Visibility Buffer / 流式）**按 feng3d 的架构**做成可运行原型：WebGPU（`@feng3d/webgpu` 独占 device、单一 `submit()`、按需呈现）、纯数据 + `Logic` + `computed`、TSL 着色、`View.passes` 编排与 `@feng3d/assets`。
- **feng3d 基线**：`master` @ `4ddb05a3c234f8c50ef550ad77d35d74f108a8ef`（2026-12-11），仍是 **WebGPU-only**（见 [ARCHITECTURE_V2.md](./ARCHITECTURE_V2.md) §2.4），MIT；本仓 `package.json` 使用 npm workspaces，CI 使用 Node 22。
- **VM 基线（锁定参考）**：`main` @ `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167`（2026-12-05），Apache-2.0（标准 `LICENSE` 11,357 B，**无 NOTICE**，源码/WGSL/C++ 无版权头）。稀疏参考副本实测（`tools/ src/ bench/` + 根文件，共 78 文件 / 2,132,363 B / 61,354 行，不含 `.git`）：`src/engine/` **29 文件 / 747,106 B / 20,415 行**（TS 19 文件 / 587,966 B / 16,196 行；WGSL 10 文件 / 159,140 B / 4,219 行）；`tools/vgm-builder/` **5 文件 / 194,427 B / 4,321 行**；`tools/` 其余 8 脚本 137,624 B / 3,431 行；`src/world/` 10 文件 / 143,299 B / 3,305 行（5 场景 + 5 hook WGSL）；`src/demo/` 3 文件 / 80,698 B / 2,630 行；`bench/` 11 文件 / 663,336 B / 24,707 行；WGSL 合计 15 文件 / 194,486 B / 5,019 行；`report/`（25 文件 5.86 MB）与 `docs/` 图片未拉取。
- **许可与来源说明**：本文档仅引用/描述 webgpu-virtual-mesh（Apache-2.0，锁定 commit `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167`）的架构、格式、数据与实测结果，**未拷贝其代码、着色器或工具**；后续实际复用/改写代码时的 Apache-2.0 义务见 §5（对应 #1057）。
- **本轮实测**：WSL2 Ubuntu 24.04.5 的 g++ 13.3.0 在 9.9 s 内编译 VM `tools/vgm-builder`（0 warning）；`--preset citadel --res 512`（3,145,728 源三角形）15.61 s → 36.85 MB `.vgm`（56,572 簇 / 14 级 LOD / 2,978 页）；`--preset citadel --res 1024`（**12,582,912 源三角形**）72.76 s → 147.05 MB（226,443 簇 / 16 级 LOD / 11,708 页，峰值 RSS 1.40 GB，两次构建 sha256 一致 `a3c73822…`）；公开 CC0 模型 Poly Haven `coastal_cliff_01`（461,824 源三角形）2.35 s → 6.15 MB。本机详情与日志见 `D:\orca\projects\ops\reports\feng3d-vm-sprint-round1.md`。
- **参考文档**：展开版方案与证据见 `D:\orca\projects\ops\reports\feng3d-vm-prototype-plan.md`、`D:\orca\projects\ops\reports\feng3d-vm-sprint-round1.md`；验收规范见 `D:\orca\projects\ops\reports\feng3d-vm-acceptance-standard.md`；里程碑/issue 拆分见 `D:\orca\projects\ops\reports\feng3d-vm-github-milestones.md`。

### 0.1 对应 issue（任务入口）

- **M1（milestone #10）**：#1052 文档/复用清单（本文档）、#1053 离线资产、#1054 @feng3d/webgpu 能力适配、#1055 运行时最小闭环、#1056 示例页与指标、#1057 许可与合规、#1058 冲刺验收与阶段报告。
- **M2（milestone #11）**：#1059 流式加载与页缓存、#1060 编码/压缩优化、#1061 画质进阶（Hi-Z / Visibility Buffer / 材质）、#1062 编辑器集成、#1063 工程化（测试/CI/跨平台/基准）、#1064 发布与文档、**#1065 虚拟几何单元测试与边缘情况覆盖**（与 #1063 衔接）。
- 本文档中标为「M2」的条目均归入对应 M2 issue，不占 M1 范围；原型阶段暂不补齐单元测试/边缘情况覆盖，统一留 M2 #1065（不阻塞 M1 验收）。

---

## 1. VM → feng3d 复用清单（三类清单，逐项含 VM 源路径 / 锁定 commit / 许可处理方式）

**判定口径**（三类互斥，覆盖 VM 稀疏参考副本全部 78 个文件）：

| 类别 | 含义 | 许可处理方式（逐项统一口径） |
|---|---|---|
| **复用** | 代码/工具可直接 vendor 或仅改导入/类型 | **Apache-2.0 义务**（§4(a)–(d)）：拷贝 `LICENSE` 为 `LICENSE-APACHE-2.0`、保留来源与署名、逐文件加修改声明、在 `THIRD_PARTY_NOTICES.md` 登记（#1057）；源文件均在 VM commit `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` |
| **参考** | 仅借鉴思路/格式/口径/规范，不复制代码 | **仅借鉴/引用，未复制代码**：引用注明来源 URL、commit `563e2b04…` 与 Apache-2.0；素材（Poly Haven / ThreeDScans CC0）保留 credits；不触发源码拷贝义务 |
| **重写/弃用** | 按 feng3d 架构重写，或弃用仅作参考 | **仅借鉴思路，未复制代码**：重写产物为 feng3d 原创（MIT）；VM 原文件不进入仓库；引用的算法/格式说明注明来源 URL + commit `563e2b04…` + Apache-2.0 |

> 下表「VM 源路径」全部锁定 commit `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167`（2026-12-05，Apache-2.0），路径相对 VM 仓库根；`wc -l` 行数与字节数为本机稀疏参考副本实测。

### 1.1 复用（11 项 / 11 文件 / 330,247 B / 8,152 行）

| # | VM 源路径（`563e2b04`） | 规模（B / 行） | feng3d 落点与用途（issue） | 许可处理方式 |
|---|---|---|---|---|
| R1 | `tools/vgm-builder/main.cpp` | 5,592 / 114 | `packages/virtual-mesh/tools/vgm-builder/` CLI（#1053） | 复用（Apache-2.0）：`LICENSE-APACHE-2.0` 副本 + 修改声明 + `THIRD_PARTY_NOTICES.md` 登记（#1057） |
| R2 | `tools/vgm-builder/cluster_dag.hpp` | 128,601 / 2,731 | 簇 DAG / QEM-FEM / VMZ8 编码（#1053） | 同上（复用，Apache-2.0） |
| R3 | `tools/vgm-builder/meshlet_partition.hpp` | 20,731 / 523 | 空间切簇（≤128 tri/簇）（#1053） | 同上（复用，Apache-2.0） |
| R4 | `tools/vgm-builder/vgm_format.hpp` | 15,244 / 368 | `.vgm` v3 二进制布局（#1053） | 同上（复用，Apache-2.0） |
| R5 | `tools/vgm-builder/mesh_gen.hpp` | 24,259 / 585 | 程序化预设 + `--input OBJ` / `--vmesh2` 加载（#1053） | 同上（复用，Apache-2.0） |
| R6 | `tools/vgm-meta.mjs` | 20,474 / 544 | `packages/virtual-mesh/tools/`：`.vgm` → `VMT3` 元数据（#1053 / M2 #1060） | 同上（复用，Apache-2.0） |
| R7 | `src/engine/vgm-format.ts` | 15,310 / 488 | `packages/virtual-mesh/src/format/vgm-format.ts`：`.vgm` 头/簇/页/DAG 解析、`parseVgmMetaPrefix`（#1055） | 同上（复用，Apache-2.0） |
| R8 | `src/engine/meshlet-decoder.ts` | 63,956 / 1,711 | `packages/virtual-mesh/src/format/meshlet-decoder.ts`：VMZ8 解码（#1055） | 同上（复用，Apache-2.0） |
| R9 | `src/engine/vgs-codec.ts` | 16,586 / 506 | `packages/virtual-mesh/src/format/vgs-codec.ts`：VMS1/WMT1/VGS1 rANS4 解码（M2 #1059） | 同上（复用，Apache-2.0） |
| R10 | `src/engine/static-range-source.ts` | 15,235 / 454 | `packages/virtual-mesh/src/streaming/static-range-source.ts`：Range 206 规划/缓存（M2 #1059） | 同上（复用，Apache-2.0） |
| R11 | `tools/static-server.mjs` | 4,259 / 128 | 本地 Range 206 验证服务器参考/复用（M2 #1059） | 同上（复用，Apache-2.0） |

### 1.2 参考（8 组 / 40 文件 + `report/` 25 文件未拉取 / 1,124,354 B / 34,763 行）

| # | VM 源路径（`563e2b04`） | 规模（B / 行） | 参考内容与 feng3d 落点 | 许可处理方式 |
|---|---|---|---|---|
| F1 | `README.md`、`ARCHITECTURE.md`、`NORTH_STAR.md`、`EXPERIMENTS.md` | 4 文件 / 99,436 / 781 | 架构、格式、性能口径与 benchmark 说明（本文档 §7 引用） | 仅引用/描述，未复制代码；注明来源 URL + commit `563e2b04` + Apache-2.0 |
| F2 | `tools/fetch_canyon_sanctum.py`、`tools/fetch_new_worlds.py`、`tools/fetch_more_worlds.py` | 3 文件 / 62,929 / 1,372 | 素材下载/转换参考；M1 的 gltf→vmesh2 转换脚本为独立重写（仅借鉴其 glTF 解析思路）；素材 CC0 credits 保留 | 未复制代码；Poly Haven / ThreeDScans CC0 署名保留 |
| F3 | `bench/capture-worlds.mjs`、`bench/metrics.mjs`、`bench/run-bench.mjs`、`bench/run-perf-bench.mjs`、`bench/run-stream-bench.mjs`、`bench/results/*.json`（6 个） | 11 文件 / 663,336 / 24,707 | 指标口径（PSNR/流式收敛/性能/视口）参考；M1 #1056 重写计时与采集脚本 | 仅借鉴口径与思路，未复制代码 |
| F4 | `src/world/{amberwood,archipelago,canyon,cloister,fjord}-scene.ts`（5）、`src/world/shaders/{amberwood,archipelago,canyon,cloister,fjord}_hooks.wgsl`（5） | 10 文件 / 143,299 / 3,305 | 场景/相机书签/巡回/世界素材来源参考；**不采用** WGSL hooks 拼接机制（改用 feng3d 材质/TSL） | 未复制代码；素材 CC0 credits 保留（Poly Haven / ThreeDScans） |
| F5 | `src/demo/main.ts`、`src/demo/styles.css`、`src/demo/film-thumb.jpg` | 3 文件 / 80,698 / 2,630 | 交互/UI/演示参考 | 未复制代码 |
| F6 | `tools/deploy-static.mjs` | 1 文件 / 8,219 / 204 | 供应商部署脚本（NeuralColumn），参考后弃用 | 未复制代码 |
| F7 | `LICENSE`、`package.json`、`package-lock.json`、`.gitignore`、`index.html`、`tsconfig.json`、`vite.config.ts`、`src/vite-env.d.ts` | 8 文件 / 66,437 / 1,764 | 依赖/构建/许可文本参考；`LICENSE` 为 Apache-2.0 原件（实际复用代码时拷贝为 `LICENSE-APACHE-2.0`，#1057） | `LICENSE` 保留原件（#1057 拷贝）；其余未复制代码 |
| F8 | `report/app.js`、`report/data.js`、`report/index.html`、`report/styles.css`、`report/images/*.jpg`（21 个） | 25 文件 / 5.86 MB（**未拉取**） | 54-cycle 交互报告口径参考 | 未拉取、未复制代码 |

### 1.3 重写/弃用（19 组 / 27 文件 / 677,762 B / 18,439 行）

| # | VM 源路径（`563e2b04`） | 规模（B / 行） | feng3d 决策与落点（issue） | 许可处理方式 |
|---|---|---|---|---|
| W1 | `src/engine/renderer.ts` | 71,566 / 2,004 | **重写/弃用**：独立渲染器（自建 device/context/rAF/`queue.submit`）→ View pass contributor + 注入 device（M1 #1055 / #1054）；只参考 pass 顺序、Hi-Z 与计时口径 | 仅借鉴思路，未复制代码 |
| W2 | `src/engine/scene-renderer.ts` | 147,675 / 3,679 | **重写**：场景 pipeline/着色体系 → feng3d 材质 + TSL（M1 #1055、M2 #1061）；自带 PBR/阴影/GTAO/体积光/后处理/天空/水体弃用 | 仅借鉴思路，未复制代码 |
| W3 | `src/engine/postprocess.ts` | 11,589 / 331 | **重写/弃用**：HDR bloom + ACES 合成（M2 #1061；M1 直接输出或简单 tonemap） | 仅借鉴思路，未复制代码 |
| W4 | `src/engine/gpu-pool.ts`、`src/engine/shared-pool.ts` | 2 文件 / 105,136 / 2,865 | **重写**：单资产页池（M1 #1055）与 4 KB 跨资产 arena（M2 #1059）；必须接受注入的 `GPUDevice`、纳入 feng3d 资源生命周期 | 仅借鉴思路，未复制代码 |
| W5 | `src/engine/streaming-manager.ts`、`src/engine/multi-stream.ts`、`src/engine/dag-residency.ts`、`src/engine/feedback.ts` | 4 文件 / 99,780 / 2,915 | **重写**：流式/DAG 驻留/多资产/反馈环（M2 #1059）；接入 feng3d 资产与异步回读 | 仅借鉴思路，未复制代码 |
| W6 | `src/engine/decode-pool.ts`、`src/engine/decode-worker.ts` | 2 文件 / 17,281 / 542 | **重写**：12 Worker 解码池（M2 #1059；M1 主线程同步解码） | 仅借鉴思路，未复制代码 |
| W7 | `src/engine/math.ts`、`src/engine/world-lighting.ts`、`src/engine/scene-types.ts`、`src/engine/index.ts` | 4 文件 / 23,852 / 701 | **弃用/重写**：改用 `@feng3d/math`、feng3d Camera/Light；场景类型改纯数据接口；导出面改为 `@feng3d/virtual-mesh`（M1 #1055） | 仅借鉴思路，未复制代码 |
| W8 | `src/engine/shaders/virtual_mesh_scene.wgsl` | 77,424 / 2,000 | **重写**：cull / vis 光栅 / 8×8 tile 分类算法 → TSL（M1 #1055 cull、M2 #1061 延迟材质）；floor/sky/材质 hook 弃用（改用 feng3d 场景/材质/TSL） | 仅借鉴算法思路，未复制代码 |
| W9 | `src/engine/shaders/cull_select.wgsl` | 23,770 / 676 | **参考/重写**：独立渲染器 3 桶 cull + Hi-Z 二阶段思路，TSL 化时参考间接参数布局（M1 #1055 / M2 #1061） | 仅借鉴思路，未复制代码 |
| W10 | `src/engine/shaders/vis_tri_cull.wgsl` | 12,445 / 333 | **重写**：逐三角形（8×8 tile）剔除（M2 #1061；M1 仅簇级剔除） | 仅借鉴思路，未复制代码 |
| W11 | `src/engine/shaders/hiz_build.wgsl` | 4,449 / 109 | **重写**：4-mip LDS 保守 Hi-Z（M2 #1061；M1 不做遮挡剔除） | 仅借鉴思路，未复制代码 |
| W12 | `src/engine/shaders/vis_classify.wgsl` | 2,271 / 67 | **重写**：8×8 tile 分类（M2 #1061） | 仅借鉴思路，未复制代码 |
| W13 | `src/engine/shaders/render_mesh.wgsl` | 15,780 / 445 | **弃用**：独立渲染器网格/天空着色（改用 feng3d 材质/TSL） | 仅借鉴思路，未复制代码 |
| W14 | `src/engine/shaders/gtao.wgsl` | 10,300 / 247 | **弃用**：GTAO（M2 #1061 再评估） | 仅借鉴思路，未复制代码 |
| W15 | `src/engine/shaders/volumetric_light.wgsl` | 4,420 / 125 | **弃用**：体积光（M2 #1061 再评估） | 仅借鉴思路，未复制代码 |
| W16 | `src/engine/shaders/postprocess.wgsl` | 5,167 / 125 | **弃用/重写**：后处理着色（M2 #1061） | 仅借鉴思路，未复制代码 |
| W17 | `src/engine/shaders/default_scene_hooks.wgsl` | 3,114 / 92 | **弃用**：WGSL 编译期 hooks 机制不用（feng3d 用 TSL 材质） | 仅借鉴思路，未复制代码 |
| W18 | `tools/pack-static.mjs` | 35,572 / 1,016 | **重写**：3D-Hilbert 页重排 + VGS1/VMS1/WMT1 打包为 feng3d 资产布局（M2 #1060；`pack:static` 列入 #1053 收尾） | 仅借鉴算法思路，未复制代码 |
| W19 | `tools/compress-textures.py` | 6,171 / 167 | **参考/弃用**：AVIF 4:4:4 + Cb-null 思路；M2 #1060 评估 feng3d 纹理管线 | 仅借鉴思路，未复制代码 |

### 1.4 三类清单计数表（实测，覆盖稀疏参考副本 78/78 文件 = 100%）

| 类别 | 清单条目 | 覆盖 VM 文件数 | 字节数（B） | 行数（`wc -l`） | 覆盖内容 |
|---|---:|---:|---:|---:|---|
| 复用（Apache-2.0 义务） | 11 项 | 11 | 330,247 | 8,152 | `tools/vgm-builder`（5）+ `tools/vgm-meta.mjs` + `tools/static-server.mjs` + `src/engine/{vgm-format,meshlet-decoder,vgs-codec,static-range-source}.ts` |
| 参考（未复制代码） | 8 组 | 40（+`report/` 25 未拉取） | 1,124,354 | 34,763 | 文档 4、fetch 脚本 3、bench 11、world 10、demo 3、deploy 1、根/配置 8 |
| 重写/弃用（未复制代码） | 19 组 | 27 | 677,762 | 18,439 | `src/engine` 其余 25 文件（15 TS + 10 WGSL 逐文件见 §1.3）+ `pack-static.mjs` + `compress-textures.py` |
| **合计** | **38 组 / 项** | **78** | **2,132,363** | **61,354** | 稀疏参考副本全部文件（不含 `.git`；`report/` 25 文件 5.86 MB 另计） |

---

## 2. 架构映射：把 VM 能力装进 feng3d 的骨架

### 2.1 端到端数据流（对应 #1052 AC-2）

```mermaid
flowchart LR
  A["源网格<br/>内置预设 / .obj / .vmesh2"] --> B["离线构建器<br/>packages/virtual-mesh/tools/vgm-builder<br/>g++ -O3 -std=c++20 -fopenmp (#1053)"]
  B --> C["离线资产<br/>.vgm v3：128B 头 + 簇元数据 + 页目录 + VMZ8 页<br/>（M2：pack-static → VGS1/WMT1/WTX1）"]
  C --> D["运行时加载/解码<br/>src/format/vgm-format.ts<br/>src/format/meshlet-decoder.ts<br/>src/logic/VirtualMeshAsset.ts (#1055)"]
  D --> E["GPU 页池与元数据<br/>src/GPU/page-pool.ts<br/>pagePoolBuffer / pageTable / clusterMeta / instances / indirect (#1055)"]
  E --> F["Compute 选层/剔除<br/>src/shaders/tsl/cull.ts + src/pass/VirtualMeshCullPass.ts<br/>4 桶 DrawIndexedIndirect 参数 (#1055)"]
  F --> G["Indirect Draw<br/>src/pass/VirtualMeshVisibilityPass.ts / VirtualMeshShadePass.ts<br/>DrawIndexedIndirect（firstInstance=0）(#1054/#1055)"]
  G --> H["材质/TSL 着色<br/>src/shaders/tsl/virtual-mesh-material.ts + feng3d 材质/TSL<br/>→ canvas / 合成 (#1055)"]
```

| 阶段 | 输入 | 处理与接口约定（文件/函数落点） | 输出 | issue |
|---|---|---|---|---|
| ① 离线资产 | 源网格（内置 `--preset`、OBJ、`.vmesh2`） | `tools/vgm-builder/main.cpp`（`--res`/`--page-bytes`/`--input`/`--vmesh2`/`--out`）→ 切簇（≤128 tri/簇，255 顶点）→ G=8 分组 + 边界锁定 QEM/FEM → 法锥 → 16 KB 页（VMZ8）→ `.vgm` v3；`tools/vgm-meta.mjs` 生 `VMT3`（M2） | `.vgm`（128B 头、80B/簇、32B/页、16B/组依赖）；M2 追加 `VGS1`/`WMT1`/`WTX1` | #1053 |
| ② 加载/解码 | `.vgm` URL（M1 整包 `fetch`；M2 Range 206） | `src/logic/VirtualMeshAsset.ts` 加载 → `src/format/vgm-format.ts` 解析头/簇/页/组 → `src/format/meshlet-decoder.ts` 解码 VMZ8 页（`decodeVmz8SinglePage`/`decodeVmz8FromVgsStreamsInto`/`warmUpVmz8Decoder`，M1 主线程同步；M2 Worker 池） | CPU 端页数据 + 元数据数组（簇元数据、页目录、组依赖） | #1055（M2 #1059） |
| ③ GPU 页池 | 解码页 + 元数据 | `src/GPU/page-pool.ts`（M1 单资产、一次上传全部页）：`pagePoolBuffer`（bit-packed 顶点/索引/法线）、`pageTableBuffer`、`clusterMetaBuffer`、`instancesBuffer`、`indirectBuffer`（`INDIRECT|STORAGE|COPY_DST`，compute 写入） | 常驻 GPU 页与页表/簇元数据 | #1055（M2 #1059） |
| ④ Compute 选层/剔除 | 相机视图投影/视锥、实例缓冲、簇元数据、页表 | `src/shaders/tsl/cull.ts`（TSL `Compute`）+ `src/pass/VirtualMeshCullPass.ts`（注册 `registerViewPassContributor`，`name: 'VirtualMeshCull'`，`stage: 'beforeMain'`）：实例视锥预筛 → 簇级 `isGroupReady` + 屏幕误差阈值（`E(parentError)>τ` 且 `E(ownError)≤τ` 或子组不可用）+ 视锥 + 法线锥背面剔除 → 原子计数写 4 桶 `DrawIndexedIndirect` 参数（`firstVertex` 0/512/1024/1536、`firstInstance=0`）；M1 固定 `dispatchWorkgroups`（`ceil(totalClusters/64)`） | 4 桶间接绘制参数 + 可见簇列表（M1 单实例/单资产） | #1055（M2 #1061） |
| ⑤ Indirect Draw | 页池 + 间接参数 | `src/pass/VirtualMeshVisibilityPass.ts`（自定义 `RenderPass`，附件 `r32uint` 颜色 + `depth32float` 深度；`renderPassObjects` 使用 `DrawIndexedIndirect`）/`src/pass/VirtualMeshShadePass.ts`（M1 可直出 canvas 或离屏合成）；顶点按桶位解包 bit-packed 顶点（`firstVertex` 选择解码分支） | 可见三角形像素/属性缓冲或画布输出 | #1054 / #1055 |
| ⑥ 材质/TSL 着色 | 可见表面属性 + feng3d 材质/光照 | `src/shaders/tsl/virtual-mesh-material.ts`（TSL 最小 Lambert/简化 PBR + 法线可视化）+ feng3d `StandardMaterial`/TSL 着色链路；颜色/相机/实例数据来自 feng3d 场景纯数据 | canvas 帧（`View.submit` 单次提交） | #1055（M2 #1061） |

### 2.2 包与依赖规划（对应 #1052 AC-2）

```
packages/virtual-mesh/                     @feng3d/virtual-mesh（Layer 4 领域模块，可选包，不进入 feng3d 核心）
├── src/
│   ├── index.ts                           导出面（纯数据接口、Logic 工厂、registerVirtualMeshPasses、格式/解码工具）
│   ├── data/                              纯数据：VirtualMeshAsset / VirtualMeshInstance / VirtualMeshScene / VirtualMeshView（__type__ + readonly）
│   ├── logic/                             logic(data) 工厂：加载/解码/资源创建/每帧编码（只读数据 → computed；不导出 reactive 对象）
│   ├── format/                            vgm-format.ts、meshlet-decoder.ts（复用，R7/R8）；M2：vgs-codec.ts、static-range-source.ts
│   ├── GPU/                               page-pool.ts、indirect 参数、离屏纹理（M1 单资产；M2 共享 arena）
│   ├── pass/                              VirtualMeshCullPass.ts / VirtualMeshVisibilityPass.ts / VirtualMeshShadePass.ts（ViewPassContributor）
│   ├── shaders/tsl/                       cull.ts、virtual-mesh-material.ts 等 TSL 着色器
│   └── streaming/（M2）                   Worker 池、StreamingManager、feedback、static-range-source
├── tools/vgm-builder/（或根 tools/）      C++20+OpenMP 离线构建器（复用，R1–R5）+ vgm-meta.mjs（R6）
├── test/                                  M1 最小测试（格式/解码/页池/选层参考）；完整单测/边缘→ M2 #1065
├── README.md / LICENSE（MIT）/ 许可声明     Apache-2.0 副本与 THIRD_PARTY_NOTICES（#1057）
└── package.json（workspace 成员：packages/*）
```

- **依赖方向（遵循 [ARCHITECTURE_V2.md](./ARCHITECTURE_V2.md) §2.1 R1 只向下）**：`@feng3d/virtual-mesh`（Layer 4）→ `feng3d`（Layer 3）→ `@feng3d/tsl`（Layer 2）/`@feng3d/webgpu`（Layer 1）→ Layer 0（`@feng3d/math`、`@feng3d/reactivity` 等）。
- **不修改 `feng3d` 核心渲染链**；`@feng3d/webgpu` 仅允许一处向后兼容扩展（`ComputeObject` 间接 dispatch，M2 #1054/#1061 前落地，M1 固定 `dispatchWorkgroups` 不依赖）。
- **示例**：`packages/feng3d/examples/src/renderer/VirtualMeshPrototype.html`（或 `packages/virtual-mesh/examples/`）显式 `import` 并注册 pass 贡献者、声明 `view.passes`；不把虚拟几何塞进现有 `ForwardRenderer` 主 pass。

### 2.3 ③④ 接口约定与文件/函数落点（对应 #1052 AC-2）

**③ #1054（`@feng3d/webgpu` 能力适配 spike）接口约定**
- 复用现有数据类型与执行器（不另起一套 GPU 抽象）：`ComputePass`/`ComputeObject`/`ComputePipeline`/`Workgroups`（`packages/webgpu/src/data/`、`internal/runComputePass.ts`、`runComputeObject.ts`）、`DrawIndirect`/`DrawIndexedIndirect`（`data/`、`internal/renderobject/runDraw.ts`）、`BufferBinding.bufferView` 指定 storage 尺寸、`WebGPU.init(options, descriptor)` 透传 `requiredLimits`/`requiredFeatures`、`WebGPU.submit(submit)` 唯一提交入口、`WGPUBuffer`/`WGPUTexture` 身份缓存与 deferred release。
- 需新增（M1 #1054 验证可行性、M2 #1061 二阶段使用）：`WorkgroupsIndirect`/`DispatchIndirect` 数据类型 + `runComputeObject` 分支（`computeEncoder.dispatchWorkgroupsIndirect(buffer, offset)`）；`ComputePipeline` 可保留反射自动 layout（`WGPUPipelineLayout` + `wgsl_reflect`），若反射不支持某 WGSL 语法则改为显式 layout。
- 约定：虚拟几何新包**只接收注入的 `GPUDevice`**；新包内**禁止**出现 `navigator.gpu.requestDevice`、`canvas.getContext('webgpu')`、`queue.submit`（grep 验证 0 命中）；indirect buffer 常驻并标记 `INDIRECT|STORAGE|COPY_DST`，不进入 feng3d 的 TypedArray 自动上传路径（避免 compute 写入被覆盖）。
- 验证产物：#1054 spike 四类必测（动态 storage ≤8、`drawIndexedIndirect`、`dispatchWorkgroupsIndirect`、动态 indirect buffer 生命周期）+ T5 单 submit/独占 device + T6 mapAsync/timestamp；结论表（可行/需改动/不可行）+ 最小改动清单。

**④ #1055（运行时最小闭环）接口约定**
- 纯数据接口（`packages/virtual-mesh/src/data/`）：`VirtualMeshAsset`（`__type__: 'VirtualMeshAsset'`，`url`、`poolBudgetMB`、`albedoTint?`、`roughnessScale?`）、`VirtualMeshInstance`（`__type__: 'VirtualMeshInstance'`，`assetId`/`pos`/`rot`/`scale`）、`VirtualMeshScene`（`__type__: 'VirtualMeshScene'`，`assets`/`instances`/`camera?`/`lodThreshold?`）；字段全部 `readonly`；实例/相机/光照可复用 feng3d `Object3D`/`Camera`/`DirectionalLight` 数据或与之互转。
- Logic 工厂（`packages/virtual-mesh/src/logic/`）：`virtualMeshAssetLogic(asset)`（`computed` 派生：fetch → 解析 → 解码 → GPU 页池/元数据缓冲 → 释放）、`virtualMeshSceneLogic(scene)`（实例矩阵/法线矩阵缓冲 + 每帧帧驱动 `frame`）；缓存全部 lazy-init（R2 零模块级副作用），不导出 reactive 对象（R4），`new` 仅用于 GPU/缓存对象而非纯数据类（R3）。
- Pass 贡献者（`packages/virtual-mesh/src/pass/`）：`VirtualMeshCullPass`（`ViewPassContributor`：`name='VirtualMeshCull'`、`stage='beforeMain'`、`build(view, context): readonly PassEncoder[]` 返回 `ComputePass` 数据）、`VirtualMeshVisibilityPass`（`name='VirtualMeshVisibility'`，`RenderPass` 附件 `r32uint` + `depth32float` + `DrawIndexedIndirect`）、`VirtualMeshShadePass`（`name='VirtualMeshShade'`，TSL 着色/合成到 canvas）；示例中 `registerViewPassContributor(...)` + `view.passes = ['VirtualMeshCull', 'VirtualMeshVisibility', 'VirtualMeshShade']`（显式声明；默认序列不包含未声明的虚拟几何 pass）。
- 着色入口（`packages/virtual-mesh/src/shaders/tsl/`）：`createCullCompute()`（TSL `Compute('cull', [64], ...)` + `storageBuffer()` 读写）、`virtualMeshMaterialTSL`（TSL `vertex`/`fragment` 或 `StandardMaterial` 接入）。
- 回退（M1 最小）：数据加载失败/无 WebGPU 时保留静态网格/现有 `ForwardRenderer` 回退开关（`MeshRenderer` + `Geometry` 的源网格 mini 版，仅调试用）；不改变现有示例。
- 指标（HUD）：CPU/GPU 帧时（`timestamp-query` 可用时）、显存（页池 + 缓冲合计）、加载/解码耗时（ms）、簇总数/选中簇/剔除率/4 桶计数/绘制三角形数；3 个固定视角留存（#1056）。

### 2.4 约束冲突与取舍（对应 #1052 AC-3）

| feng3d 既有约束 | VM 现状（`563e2b04`） | 冲突点 | 原型取舍（可核对结论） | 验证点 |
|---|---|---|---|---|
| **独占 device** | `renderer.ts` 自建 `navigator.gpu.requestAdapter/requestDevice` 并 `canvas.getContext('webgpu').configure` | 两个渲染器各自建 device/context 会形成「两套设备/两套循环」 | **结论**：新包一切 GPU 资源基于注入的 `GPUDevice` 创建；禁止 `requestDevice` / `getContext('webgpu')`（新包 grep 0 命中）；画布格式/尺寸由 feng3d View/WebGPU 初始化决定 | V6 |
| **单一 `submit`** | 每帧 `device.createCommandEncoder()` 后自行 `queue.submit` | VM 自编码自提交，绕过 feng3d `WebGPU.submit(submit)` 的编码缓存/按需呈现 | **结论**：VM 每帧编码拆为 feng3d 数据对象（`ComputePass` / `RenderPass`）放入 `View.submit`，由 `webgpu.submit(viewLogic.submit)` 单次提交；新包禁止 `queue.submit`（grep 0 命中）；M2 feedback 回读用同 device `mapAsync` 或 `WebGPU.readBuffer` 单独处理 | V3 / V4 / V5 / V7 |
| **按需呈现** | 连续 rAF 循环每帧绘制 | feng3d `View.submit` 是 computed，`Submit.version` 不变则 `WebGPU.submit` 直接返回；流式/动画帧需要主动失效 | **结论**：新增响应式帧驱动（`VirtualMeshScene` 的帧计数/相机数据变化才失效）；静止且无流式请求时不提交（M1 可验证连续两帧版本号不变）；M2 流式/feedback 状态写回响应式数据触发下一帧 | V4 / V7 |
| **TSL 单源着色** | 手写 WGSL 字符串 + `?raw` 导入 + 编译期 WGSL hooks（`materialAndEnvWgsl`）拼接 | 与 AGENTS §9「着色器一律 TSL 编写」冲突 | **结论**：新增 compute/渲染着色全部用 TSL（`src/shaders/tsl/`）；VM WGSL 仅作算法参考（§1.3）；过渡期若直接运行 VM WGSL 须标注 Apache-2.0 来源与修改并列入 M2 迁移项，不作为最终形态 | V9 |
| **纯数据声明 / Logic / computed** | TS 类接口 + 类实例（`VirtualMeshSceneDefinition` 等），模块内有类字段/单例状态 | 违反 R3（纯数据禁 `new`）、R2（import 期零副作用）、响应式纪律（不导出/传参 reactive 对象） | **结论**：`src/data` 纯数据接口（`__type__` + readonly）+ `src/logic` logic 工厂（computed 派生、缓存 lazy-init）；GPU 句柄/缓存留在闭包内；示例显式注册 pass（无模块级副作用） | V9 |
| **资源生命周期** | 自建 `destroy`，无统一 release 语义；`mapAsync` 回读 | 与 `@feng3d/webgpu` 的 WGPU* 身份缓存 + deferred release 冲突 | **结论**：页池/元数据/indirect buffer 与离屏纹理由数据对象持有、随数据对象生命周期释放（不建第二套缓存）；显式 `destroy` 仅作 View 销毁兜底；M1 租用一次 `GPUDevice` 全生命周期 | V4 / V5 / V7 |

- **禁止 API 清单（新包内）**：`navigator.gpu.requestDevice`、`canvas.getContext('webgpu')`、`queue.submit`；允许 `navigator.gpu.requestAdapter` 仅用于 `@feng3d/webgpu` 初始化与能力探测（不属于新包）。**核对命令**：`grep -rnE "requestDevice|getContext\('webgpu'\)|\.queue\.submit" packages/virtual-mesh/src` 期望 0 命中（M1 建包后执行）。
- 其余 VM 与 feng3d 的逐项对照（资产/流式、场景/材质）见 §7 与 `D:\orca\projects\ops\reports\feng3d-vm-prototype-plan.md` §3.1。

### 2.5 待验证技术点 V1–V11（对应 #1052 AC-4）

| 编号 | 验证点 | 现状/依据 | 验证方式与通过标准（M1 第 1 天优先做 V1–V6） |
|---|---|---|---|
| **V1** | 单 bind group **≤8 storage buffer**（WebGPU 1.0 Core 限制） | VM `ARCHITECTURE.md` §4 声称所有 bind group ≤8 storage；本机 RTX 3070/Chrome 159 适配器 `maxStorageBuffersPerShaderStage=16`，但 Core 默认上限为 8 | 用移植的 TSL cull/vis 管线创建 `WGPUPipelineLayout`/`WGPUBindGroup` 并实际 dispatch/render：检查 shader 反射的每 bind group storage buffer 数 ≤8（>8 必须拆 bind group，feng3d 支持多 group）；本地与默认 limits 下均 0 validation error；记录 `device.limits.maxStorageBuffersPerShaderStage` |
| **V2** | `wgsl_reflect` 反射兼容性 | `@feng3d/webgpu` 依赖 `wgsl_reflect ^1.2.1`，经 `WGPUPipelineLayout.getGPUPipelineLayout` 从 WGSL 推导 layout | 对新包全部着色器（含 `var<storage, read_write>` 数组/结构体、storage texture `texture_storage_2d<r32uint, write>`、atomic、uniform 切片、`@builtin`）运行 `getWGSLReflectInfo` + `getGPUPipelineLayout`，与预期 binding/group/类型逐项对比；不支持的语法改用 TSL 生成时规避或显式 layout；反射失败项 = 0 |
| **V3** | 间接 compute dispatch 缺失 | `@feng3d/webgpu` 现有 `ComputeObject.workgroups` 仅接受 3 个数字，`runComputeObject` 只调用 `dispatchWorkgroups`；全仓无 `dispatchWorkgroupsIndirect` | M1 固定 `dispatchWorkgroups(ceil(totalClusters/64))` 不依赖；M1 #1054 spike 评估 `drawIndexedIndirect` 与（如需）新增 `WorkgroupsIndirect`/`DispatchIndirect` 数据 + `runComputeObject` 分支 + 单测；通过标准：spike 在 feng3d 单 submit 下 0 error 且结论表明确「可行/需改动/不可行」 |
| **V4** | 间接绘制 + 动态参数生命周期 | `DrawIndirect`/`DrawIndexedIndirect` 数据类型与 `runDraw.ts` 已实现，引擎核心无调用方；indirect buffer 由 compute 每帧写入 | 静态数据对象 + 常驻 `INDIRECT\|STORAGE\|COPY_DST` buffer 跑通 `drawIndexedIndirect`；确认 compute 写入的 4 桶参数不被 feng3d TypedArray pull-upload 覆盖；跨帧相机变化时 indirect 参数正确更新；0 validation error |
| **V5** | 多 pass 附件与格式 | View 主 pass 为 canvas 格式 + `depth24plus-stencil8`；Vis Buffer 需 `r32uint` + `depth32float` | 自定义 `ViewPassContributor` 创建离屏纹理（`RENDER_ATTACHMENT\|STORAGE_BINDING\|TEXTURE_BINDING`）并作为 `RenderPass` 附件；`view.passes` 串联 ComputePass → Vis RenderPass → Shade；在 Chrome 159 真机上 0 validation/console error，像素/调试输出非空 |
| **V6** | device limits / 特性透传 | `new WebGPU().init(options, descriptor)` 透传 `GPUDeviceDescriptor`；`getGPUDevice` 会剔除适配器不支持的 `requiredFeatures` 并 `console.error` | 原型 init 请求 `requiredLimits: { maxStorageBufferBindingSize: min(adapter, 512MB), maxBufferSize: min(adapter, 512MB) }`，`timestamp-query` 仅在 `adapter.features.has` 时请求；启动日志记录适配器 vendor/arch 与 limits；不因不支持的 feature 触发 console.error |
| **V7** | readback（M2） | `WebGPU.readBuffer` 内部自建 commandEncoder 并 `queue.submit`（`WebGPU.ts:405`）；`mapAsync` 异步 | M2 用同 device feedback ring `mapAsync` 或 `WebGPU.readBuffer` 封装；验证回读结果与 CPU 参考一致、不破坏单 submit/按需呈现（回读触发的 submit 独立于帧提交）；M1 仅需 `timestamp-query` 计时（可选） |
| **V8** | Vite / Worker / 资产路径 | examples vite 的 `feng3dSourceResolve` 仅解析 `packages/<name>/src/index.ts` 存在的 `@feng3d/*`；worker 插件只有 `shaderToString`；`?raw` WGSL 有支持 | 新包 `packages/virtual-mesh/src/index.ts` 被 examples 源码解析；`npm run dev --workspace feng3d-examples` 加载示例页 200；M2 验证 `new Worker(new URL('./decode-worker.ts', import.meta.url), {type:'module'})` 在 dev 与 build 均可用；`.vgm` 作为静态资源 fetch 路径正确（M1 整包） |
| **V9** | 纯数据 / computed 契合度 | R2 禁止模块级副作用（缓存 lazy-init）、R3 纯数据类禁 `new`、R4 响应式纪律、R6 strictNullChecks 25/25 | 新包按 `src/data` + `src/logic` 组织：`npm run lint:ci` 0 warning、`npm run types:packages` 通过、`check-module-side-effects.mjs --strict` / `check-imperative-construction.mjs` 无新增违规；静止帧不重复提交（按需呈现）；无 reactive 对象导出/传参 |
| **V10** | 缩放常量（VM issue #9：按 100 m 世界调参破坏小尺寸物体） | VM 多处常量按 100 m 场景调优 | M1 用同一模型 0.1× / 1× / 10× 三种尺度加载与同相机截图对比：不崩、LOD 切层距离按模型包围盒/阈值相对化（记录修复点与理由）；验收记录现象与处理结论 |
| **V11** | 引擎核心无回归 | 新包不修改 `feng3d` 源码；示例页新增不进现有 e2e 基线 | 跑 `npm run types:packages`、`npm run test:run`（或受影响子集）、`node scripts/check-docs-links.mjs`，确认现有 411 文件 / 4681 用例通过且 `git status` 无构建产物污染；如必须改 `@feng3d/webgpu`，改动最小且有单测 |

### 2.6 工具链依赖与风险（对应 #1052 AC-5）

- **Node**：CI `NODE_VERSION: '22'`，npm workspaces + `package-lock.json`（`npm ci`；本机默认 npm 官方源元数据慢，可用 `--registry=https://registry.npmmirror.com/ --replace-registry-host=always` 镜像，仅命令行覆盖，不改仓库 `.npmrc`）。
- **C++20 + OpenMP**：`g++ -O3 -std=c++20 -fopenmp -Wall -Wextra tools/vgm-builder/main.cpp -o vgm-builder`（WSL2 Ubuntu 24.04 g++ 13.3 实测 9.9 s、0 warning）；**Windows 侧无 g++/cl/cmake/python** → C++/Python 工具链放 WSL2（或 CI 容器，M2 #1063）。
- **Python**：`tools/compress-textures.py` / `fetch_*.py` 需 Python 3 + `Pillow` + `pillow-avif-plugin` + `numpy`（WSL 当前未装，本轮未跑 `pack:static`；M2 #1059–#1060 前补齐）；M1 gltf→vmesh2 转换脚本用 stdlib-only 重写。
- **网络/环境**：GitHub 直连 ~100 KB/s（克隆用 Gitee 镜像 + GitHub delta fetch）、Poly Haven ~115 KB/s；大资产（147 MB）不入库，由脚本按需生成。
- **上游风险**：VM 无 release/tag/npm 包、无测试/CI、3 天 68 次自动化提交 → 锁定 `563e2b04`，后续 vendor 保持修改隔离并登记（#1057）；VM 已知 issue #7（移动端渲染一半三角形）、#8（游戏场景/性能）、#9（100 m 尺度常量）→ M1 处理尺度（V10），跨端/场景留 M2（#1061/#1063）。

---

## 3. M1 里程碑（离线资产 + 最小渲染闭环）

**时间盒**：本轮准备已完成；M1 预计 3–4 个工作日（总冲刺 5–10 天，余量给 M2 启动）。**不包含**：HTTP Range/Worker 流式、Hi-Z 二阶段、逐三角形剔除、GTAO/体积光/后处理、多资产世界、编辑器集成、完整 PBR/贴图；单元测试与边缘情况覆盖留 M2 #1065。

| 步骤 | issue | 内容 | 产出/验收 |
|---|---|---|---|
| M1.1 骨架（0.5 天） | #1054 | `packages/virtual-mesh`（data/logic/format/pass/shaders-tsl/test + package.json + tsconfig strict）、示例入口 | 空壳示例页可打开，WebGPU 初始化成功 |
| M1.2 离线资产（0.5 天） | #1053 | vendor `vgm-builder` + 构建脚本；生成小测试资产（`citadel --res 128`，约 196,608 源三角形）与 10M+ 资产（`citadel --res 1024`，12,582,912 源三角形） | 一条命令生成 `.vgm`（记录耗时/大小/峰值内存/sha256）；大资产脚本生成、不入库 |
| M1.3 格式/解码（0.5–1 天） | #1053 / #1055 | 移植 `vgm-format.ts` + `meshlet-decoder.ts`，vitest 单测（头字段、页数/簇数、全页解码顶点/三角形/包围盒） | 解码正确、无 NaN/越界、strict 通过 |
| M1.4 页池/GPU 资源（0.5 天） | #1054 / #1055 | 单资产 `GpuPagePool`（一次上传全部页）+ `pageTable` / `clusterMeta` / `instances` buffer；bit-packed 顶点布局 | 显存字节可统计并显示在 HUD |
| M1.5 compute 选层/剔除（1 天） | #1055 | 簇级：groupReady、屏幕误差阈值（父错误 > τ、自身错误 ≤ τ 或子组不可用）、视锥、法线锥背面剔除；原子计数写 4 个 `firstVertex` 桶（0/512/1024/1536，`firstInstance=0`）的 `DrawIndexedIndirect` 参数 | CPU 参考校验；HUD 显示总簇/选中簇/剔除率/桶计数 |
| M1.6 间接绘制 + 接入（0.5–1 天） | #1054 / #1055 | `VirtualMeshCull`（compute）+ `VirtualMeshShade`（间接绘制、按桶位解包顶点）+ feng3d 材质/TSL 最小着色；单 submit | Chrome/Edge 0 validation/console error；远近 LOD 切换无裂缝/跳变；静止帧不重复提交 |
| M1.7 示例/指标/文档（0.5 天） | #1056 / #1057 | 示例页（Orbit 相机、调试视图可选）、HUD（CPU/GPU 帧时、显存 MB、加载+解码 ms、簇/三角形数）、README 与许可声明 | 3 个固定视角数字留存；`types:packages` / 新包 vitest / `lint:ci` / `check-docs-links.mjs` 通过 |

**M1 验收**：示例页在目标 WebGPU 浏览器打开、0 validation/console error；单静态模型（≥196,608 源三角形；含 10M+ 资产可选）完整走通「`.vgm` 解码 → 页池上传 → compute 选层/剔除 → indirect draw → feng3d 材质/TSL 着色」；CPU 参考校验选层公式；记录加载/解码耗时、显存、3 视角 CPU/GPU 帧时与可见簇/三角形数；许可声明齐全（Apache-2.0 副本 + `THIRD_PARTY_NOTICES.md` + 修改文件头）；不改 `feng3d` 核心渲染链。

---

## 4. 后续里程碑（M2/M3，映射 #1059–#1065）

- **M2（流式/遮挡剔除，约 3–5 天）**：`pack-static.mjs`（VGS1/WMT1/WTX1）+ Worker 解码池 + HTTP Range 206 + `StreamingManager`/DAG residency/feedback（**#1059**）；rANS/VMZ8 压缩与页打包优化（**#1060**）；Hi-Z 二阶段、逐三角形剔除/tile 分类与材质解析、阴影/后处理统一、小物体精度与移动端兼容（**#1061**）；多资产/实例；编辑器集成（**#1062**）；单测/e2e/CI/跨平台基准（**#1063**）；发布与文档（**#1064**）；**虚拟几何单元测试与边缘情况覆盖（#1065，与 #1063 衔接）**。
- **M3（产品化预研，约 3–5 天）**：TSL 全量替换过渡 WGSL；材质/阴影/后处理接 feng3d；编辑器纯数据包装；跨浏览器/性能与回归测试；决定独立可选包还是进核心（并入 #1062–#1064）。

---

## 5. 许可与合规计划（#1057）

- feng3d 为 MIT、VM 为 Apache-2.0（非 copyleft，可并入）：保留 Apache-2.0 许可证副本（VM 原 `LICENSE` 全文 11,357 B，拷贝为 `LICENSE-APACHE-2.0` 并核对 sha256）；修改过的文件头加显著修改声明（含来源 URL、commit、修改日期与 `THIRD_PARTY_NOTICES.md` 指针）；保留署名与来源，记录 VM **无 NOTICE、源码无版权头**的事实。
- 根仓库新增 `THIRD_PARTY_NOTICES.md`（或先放在新包并同步根目录），汇总第三方组件、版本/commit、许可证、修改说明；沿用 VM 的商标自检口径（仓库内避免出现受商标保护的引擎名称或缩写，检查命令见 #1057）。
- 如复用 Poly Haven（CC0 1.0）或 ThreeDScans（Public Domain/CC0）素材，保留 credits；M1 只用内置程序化预设或单个小型 CC0 模型并登记。
- 只在 `feat/virtual-mesh-prototype` 分支提交，不改 master、不 force push；是否推进 PR 按后续评审决定。
- 相关定位与优先级：[POSITIONING.md](./POSITIONING.md)、[ARCHITECTURE_V2.md](./ARCHITECTURE_V2.md)。

---

## 6. 本轮实测记录（第 1 轮，2026-12-16）

- 环境：feng-pc（Windows 10 19045，i7-10700F 8c16t，48 GB，RTX 3070）；WSL2 Ubuntu 24.04.5（g++ 13.3.0、Node 22.24.0、Python 3.12.3）；Windows Node 22.24.0（`D:\orca\workspaces\ci-tools\node22`）、npm 10.9.9。
- feng3d 构建/测试（Node 22）：`npm ci`（npmmirror 镜像）41.5 s / 511 包；`npm run types:packages` 107 s exit 0（24 包 + webgpu-examples + feng3d-examples）；`npm run test:run` 84.7 s exit 0（411 文件 / 4681 passed / 1 skipped）；`feng3d-examples` Vite dev 673 ms 就绪、`/` 与 `/src/base/Container3DTest.html` 200；Windows headless Chrome 159.0.8154.60 + RTX 3070 实测 `navigator.gpu` 可用（adapter `nvidia/ampere`，`maxStorageBuffersPerShaderStage=16`、`maxStorageBufferBindingSize=2,147,483,644`、`maxBufferSize=2,147,483,648`，含 `timestamp-query` 等），`Container3DTest` 渲染成功（无 pageerror；仅 favicon 404 与 `powerPreference` 提示）。
- 离线构建器（WSL g++ 13.3.0）：编译 9.9 s、0 warning、302,304 B；`citadel --res 512` 3,145,728 源三角形 → 15.61 s / 56,572 簇 / 14 LOD / 2,978 页 / 36.85 MB；`citadel --res 1024` 12,582,912 源三角形 → 72.76 s / 226,443 簇 / 16 LOD / 11,708 页 / 147.05 MB / 峰值 RSS 1.40 GB / 两次 sha256 一致 `a3c73822e15dce9cfe50b1545e038e4b7ba9b9c58dd76776cab2ab6d77ddd746` / VGM3 头解析 OK；公开 CC0 `coastal_cliff_01` 461,824 源三角形 → 2.35 s / 6.15 MB（`RESULT=OK`）。
- 文档门禁：`node scripts/check-docs-links.mjs docs/README.md docs/virtual-mesh-prototype.md` → 0 坏链；`docs/` 商标自检 grep 0 命中。

## 7. VM 对照与口径说明

- **逐文件/逐机制映射**：见 §1（复用 R1–R11、参考 F1–F8、重写/弃用 W1–W19）与 §2.4（VM 架构约束 vs feng3d 约束 × 原型策略）；VM 源文件统计见 §0 与 §1.4（锁定 commit `563e2b04`）。
- **口径差异（不要把 VM 宣传数字当本项验收目标）**：
  - VM 的 **107.48M / 253.2M 三角形**是 5 个场景的**有效三角形总数**（DAG 源三角形，非每帧绘制量；单世界每帧实际可见约 1–6.16M，约 1–6%）；
  - VM 的 **787 FPS** 是 **GPU 耗时换算值**（1.270 ms/帧，1440×840，6 视角稳态平均，AMD Radeon 8060S / RDNA 3.5 / Vulkan RADV），**不是浏览器 rAF 实测**；609.8 GPU-FPS 为 active-flight 口径；
  - VM 几何池预算 36–56 MB（4 KB page arena；代码默认 `memoryBudgetMB: 24`，压力档 16/32/36 MB）；~3.6 GB 未压缩为估算值；5 个 demo 世界、demo 静态包约 275 MB；无 release/tag/npm 包、无测试/CI；
  - 我方本任务（#1052）为文档映射，不产生运行时性能数字；M1 #1053 的离线指标为**单资产**（10M+ 源三角形），运行时 rAF / GPU timestamp / 显存分项 / 加载时延在 M1 #1055/#1056 按验收规范分列采集，不与 VM 数字直接混比。
- **M1 可做对照**：离线构建器同口径指标（`citadel --res 512` 与 VM README 基线一致、res1024 新档位、公开 CC0 模型）；VM 文件盘点与许可事实；约束对照表与 V1–V11；`src/engine/shaders` 10 个 WGSL 逐文件判定。
- **留到 M2 的对照**：流式/Range 206/Worker/页淘汰/feedback 实现级映射与加载时延（#1059）、rANS4/VGS1/WMT1/WTX1 压缩与带宽（#1060）、Hi-Z 两阶段/逐三角形剔除/Visibility Buffer/tile 材质/阴影后处理与同视角画质（#1061）、编辑器（#1062）、跨 GPU/浏览器性能基准（#1063）、发布文档（#1064）。
