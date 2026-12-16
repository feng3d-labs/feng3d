# 虚拟几何原型：VM 复用清单、架构映射与 M1 里程碑

> 状态：**计划**。对应 M1 issue [#1052](https://github.com/feng3d-labs/feng3d/issues/1052)（复用清单与架构映射；M1 里程碑 #10）。**当前分支/PR 仅包含方案文档**（`docs/virtual-mesh-prototype.md` 本文件与 `docs/README.md` 索引行），**不含任何运行时代码**；M1 运行时实现尚未开始，后续实现将在独立实现分支/PR 中落地（按 #1053–#1058，不修改 `feng3d` 核心渲染链）。

## 0. 背景与基线

- **目标**：把 [ericflo/webgpu-virtual-mesh](https://github.com/ericflo/webgpu-virtual-mesh)（Apache-2.0，简称 VM）的虚拟几何能力（水密簇 DAG、VMZ8 压缩、GPU cull / Visibility Buffer / 流式）**按 feng3d 的架构**做成可运行原型：WebGPU（`@feng3d/webgpu` 独占 device、单一 `submit()`、按需呈现）、纯数据 + `Logic` + `computed`、TSL 着色、`View.passes` 编排与 `@feng3d/assets`。
- **feng3d 基线**：`master` @ `4ddb05a3c234f8c50ef550ad77d35d74f108a8ef`（2026-12-11），仍是 **WebGPU-only**（见 [ARCHITECTURE_V2.md](./ARCHITECTURE_V2.md) §2.4），MIT；根 `package.json` 使用 npm workspaces，CI 使用 Node 22。
- **VM 基线（锁定参考）**：`main` @ `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167`（2026-12-05），Apache-2.0（标准 `LICENSE` 11,357 B，**无 NOTICE**，源码/WGSL/C++ 无版权头）。本机稀疏参考副本（`tools/ src/ bench/` + 根文件，**78 文件 / 2,132,363 B / 61,354 行**，不含 `.git`）实测：
  - `src/engine/` **29 文件 / 747,106 B / 20,415 行** = **TS 19 文件 / 587,966 B / 16,196 行**（含 `src/engine/index.ts`；其中复用 4 + 重写 15）+ **WGSL 10 文件 / 159,140 B / 4,219 行**（全部列入重写，见 §1.3 W8–W17）；
  - `tools/vgm-builder/` **5 文件 / 194,427 B / 4,321 行**；`tools/` 其余 8 脚本 137,624 B / 3,431 行；
  - `src/world/` **10 文件 / 143,299 B / 3,305 行**（5 场景 TS + 5 hook WGSL）；`src/demo/` **3 文件 / 80,698 B / 2,630 行**；`bench/` **11 文件 / 663,336 B / 24,707 行**（5 个 `.mjs` + 6 个 `results/*.json`）；
  - WGSL 合计 **15 文件 / 194,486 B / 5,019 行**（engine 10 + world hooks 5）；`report/`（25 文件 5.86 MB）与 `docs/images` 未拉取（逐文件见 §1.5）。
- **许可与来源说明**：本文档仅引用/描述 webgpu-virtual-mesh（Apache-2.0，锁定 commit `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167`）的架构、格式、数据与实测结果，**未拷贝其代码、着色器或工具**；后续实际复用/改写代码时的 Apache-2.0 义务见 §5（对应 #1057）。
- **第 1 轮实测摘要**（复现命令与完整数据见 §6；不依赖仓库外路径）：WSL2 Ubuntu 24.04.5 的 g++ 13.3.0 在 9.9 s 内编译 VM `tools/vgm-builder`（0 warning）；`--preset citadel --res 512`（3,145,728 源三角形）15.61 s → 36.85 MB `.vgm`（56,572 簇 / 14 级 LOD / 2,978 页）；`--preset citadel --res 1024`（**12,582,912 源三角形**）72.76 s → 147.05 MB（226,443 簇 / 16 级 LOD / 11,708 页，峰值 RSS 1.40 GB，两次构建 sha256 一致 `a3c73822…`）；公开 CC0 模型 Poly Haven `coastal_cliff_01`（461,824 源三角形）2.35 s → 6.15 MB。

### 0.1 对应 issue（任务入口）

- **M1（milestone #10）**：#1052 文档/复用清单（本文档）、#1053 离线资产、#1054 @feng3d/webgpu 能力适配、#1055 运行时最小闭环、#1056 示例页与指标、#1057 许可与合规、#1058 冲刺验收与阶段报告。
- **M2（milestone #11，**#1059–#1065**）**：#1059 流式加载与页缓存、#1060 编码/压缩优化、#1061 画质进阶（Hi-Z / Visibility Buffer / 材质）、#1062 编辑器集成、#1063 工程化（测试/CI/跨平台/基准）、#1064 发布与文档、**#1065 虚拟几何单元测试与边缘情况覆盖**（与 #1063 衔接）。
- 本文档中标为「M2」的条目均归入对应 M2 issue（#1059–#1065），不占 M1 范围；原型阶段暂不补齐单元测试/边缘情况覆盖，统一留 M2 #1065（不阻塞 M1 验收）。

---

## 1. VM → feng3d 复用清单（三类清单：逐行含 VM 源路径 / 锁定 commit / 许可处理方式）

**判定口径**（三类互斥，覆盖 VM 稀疏参考副本全部 78 个文件 = 100%；`report/` 25 文件未拉取另计）：

| 类别 | 含义 | 许可处理方式（逐行统一口径） |
|---|---|---|
| **复用** | 代码/工具可直接 vendor 或仅改导入/类型 | **Apache-2.0 义务**（§4(a)–(d)）：拷贝 `LICENSE` 为 `LICENSE-APACHE-2.0`、保留来源与署名、逐文件加修改声明、在 `THIRD_PARTY_NOTICES.md` 登记（#1057）；全部锁定 VM commit `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` |
| **参考** | 仅借鉴思路/格式/口径/规范，不复制代码 | **仅借鉴/引用，未复制代码**：引用注明来源 URL、commit `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` 与 Apache-2.0；素材（Poly Haven / ThreeDScans CC0）保留 credits；不触发源码拷贝义务 |
| **重写/弃用** | 按 feng3d 架构重写，或弃用仅作参考 | **仅借鉴思路，未复制代码**：重写产物为 feng3d 原创（MIT）；VM 原文件不进入仓库；引用的算法/格式说明注明来源 URL + commit `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` + Apache-2.0 |

> 每一行均以 VM 锁定 commit **`563e2b04bdfeeb52ebbcc7da6d061f2a433a4167`** 为准；**逐文件**核对表（78 个稀疏文件 + `report/` 25 文件，每行含完整 commit 与许可处理方式）见 **§1.5**。表中「规模」为 `wc -lc` 实测（字节 / 行）。

### 1.1 复用（11 项 / 11 文件 / 330,247 B / 8,152 行）

| # | VM 源路径（`563e2b04bdfeeb52ebbcc7da6d061f2a433a4167`） | 规模（B / 行） | feng3d 落点与用途（issue） | 许可处理方式 |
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

> `src/world/*`（10）、`src/demo/*`（3）、`bench/*`（11）、`report/*`（25）的**逐文件**清单与规模见 §1.5 B/D；此处为分组索引。

| # | VM 源路径（`563e2b04bdfeeb52ebbcc7da6d061f2a433a4167`） | 规模（B / 行） | 参考内容与 feng3d 落点 | 许可处理方式 |
|---|---|---|---|---|
| F1 | `README.md`、`ARCHITECTURE.md`、`NORTH_STAR.md`、`EXPERIMENTS.md` | 4 文件 / 99,436 / 781 | 架构、格式、性能口径与 benchmark 说明（本文档 §7 引用） | 仅引用/描述，未复制代码；注明来源 URL + commit `563e2b04…` + Apache-2.0 |
| F2 | `tools/fetch_canyon_sanctum.py`、`tools/fetch_new_worlds.py`、`tools/fetch_more_worlds.py` | 3 文件 / 62,929 / 1,372 | 素材下载/转换参考；M1 的 gltf→vmesh2 转换脚本为独立重写（仅借鉴其 glTF 解析思路） | 未复制代码；Poly Haven / ThreeDScans CC0 署名保留 |
| F3 | `bench/capture-worlds.mjs`、`bench/metrics.mjs`、`bench/run-bench.mjs`、`bench/run-perf-bench.mjs`、`bench/run-stream-bench.mjs`、`bench/results/*.json`（6 个） | 11 文件 / 663,336 / 24,707 | 指标口径（PSNR/流式收敛/性能/视口）参考；M1 #1056 重写计时与采集脚本（逐文件见 §1.5 B） | 仅借鉴口径与思路，未复制代码 |
| F4 | `src/world/{amberwood,archipelago,canyon,cloister,fjord}-scene.ts`（5 个）；`src/world/shaders/{amberwood,archipelago,canyon,cloister,fjord}_hooks.wgsl`（5 个） | 10 文件 / 143,299 / 3,305 | 场景/相机书签/巡回/世界素材来源参考；**不采用** WGSL hooks 拼接机制（改用 feng3d 材质/TSL）（逐文件见 §1.5 B） | 未复制代码；素材 CC0 credits 保留（Poly Haven / ThreeDScans） |
| F5 | `src/demo/main.ts`、`src/demo/styles.css`、`src/demo/film-thumb.jpg` | 3 文件 / 80,698 / 2,630 | 交互/UI/演示参考（逐文件见 §1.5 B） | 未复制代码 |
| F6 | `tools/deploy-static.mjs` | 1 文件 / 8,219 / 204 | 供应商部署脚本，参考后弃用 | 未复制代码 |
| F7 | `LICENSE`、`package.json`、`package-lock.json`、`.gitignore`、`index.html`、`tsconfig.json`、`vite.config.ts`、`src/vite-env.d.ts` | 8 文件 / 66,437 / 1,764 | 依赖/构建/许可文本参考；`LICENSE` 为 Apache-2.0 原件（实际复用代码时拷贝为 `LICENSE-APACHE-2.0`，#1057）（逐文件见 §1.5 B） | `LICENSE` 保留原件（#1057 拷贝）；其余未复制代码 |
| F8 | `report/app.js`、`report/data.js`、`report/index.html`、`report/styles.css`、`report/images/*.jpg`（21 个，共 25 文件） | 25 文件 / 5.86 MB（**未拉取**） | 54-cycle 交互报告口径参考（逐文件见 §1.5 D） | 未拉取、未复制代码 |

### 1.3 重写/弃用（19 组 / 27 文件 / 677,762 B / 18,439 行）

> 覆盖 `src/engine/` 其余 **25 文件 = TS 15 文件（含 `src/engine/index.ts`，W1–W7）+ WGSL 10 文件（159,140 B / 4,219 行，W8–W17 逐文件）** + `tools/pack-static.mjs`（W18）+ `tools/compress-textures.py`（W19）。逐文件核对见 §1.5 C。

| # | VM 源路径（`563e2b04bdfeeb52ebbcc7da6d061f2a433a4167`） | 规模（B / 行） | feng3d 决策与落点（issue） | 许可处理方式 |
|---|---|---|---|---|
| W1 | `src/engine/renderer.ts` | 71,566 / 2,004 | **重写/弃用**：独立渲染器（自建 device/context/rAF/`queue.submit`）→ View pass contributor + 注入 device（M1 #1055 / #1054）；只参考 pass 顺序、Hi-Z 与计时口径 | 仅借鉴思路，未复制代码 |
| W2 | `src/engine/scene-renderer.ts` | 147,675 / 3,679 | **重写**：场景 pipeline/着色体系 → feng3d 材质 + TSL（M1 #1055、M2 #1061）；自带 PBR/阴影/GTAO/体积光/后处理/天空/水体弃用 | 仅借鉴思路，未复制代码 |
| W3 | `src/engine/postprocess.ts` | 11,589 / 331 | **重写/弃用**：HDR bloom + ACES 合成（M2 #1061；M1 直接输出或简单 tonemap） | 仅借鉴思路，未复制代码 |
| W4 | `src/engine/gpu-pool.ts`、`src/engine/shared-pool.ts` | 2 文件 / 105,136 / 2,865 | **重写**：单资产页池（M1 #1055）与 4 KB 跨资产 arena（M2 #1059）；必须接受注入的 `GPUDevice`、纳入 feng3d 资源生命周期 | 仅借鉴思路，未复制代码 |
| W5 | `src/engine/streaming-manager.ts`、`src/engine/multi-stream.ts`、`src/engine/dag-residency.ts`、`src/engine/feedback.ts` | 4 文件 / 99,780 / 2,915 | **重写**：流式/DAG 驻留/多资产/反馈环（M2 #1059）；接入 feng3d 资产与异步回读 | 仅借鉴思路，未复制代码 |
| W6 | `src/engine/decode-pool.ts`、`src/engine/decode-worker.ts` | 2 文件 / 17,281 / 542 | **重写**：12 Worker 解码池（M2 #1059；M1 主线程同步解码） | 仅借鉴思路，未复制代码 |
| W7 | `src/engine/math.ts`、`src/engine/world-lighting.ts`、`src/engine/scene-types.ts`、`src/engine/index.ts` | 4 文件 / 23,852 / 701 | **弃用/重写**：改用 `@feng3d/math`、feng3d Camera/Light；场景类型改纯数据接口；导出面改为 `@feng3d/virtual-mesh`（M1 #1055）（`index.ts` 逐文件见 §1.5 C） | 仅借鉴思路，未复制代码 |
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
| 复用（Apache-2.0 义务） | 11 项（R1–R11） | 11 | 330,247 | 8,152 | `tools/vgm-builder`（5）+ `tools/vgm-meta.mjs` + `tools/static-server.mjs` + `src/engine/{vgm-format,meshlet-decoder,vgs-codec,static-range-source}.ts` |
| 参考（未复制代码） | 8 组（F1–F8） | 40（+`report/` 25 未拉取） | 1,124,354 | 34,763 | 文档 4、fetch 脚本 3、bench 11、world 10、demo 3、deploy 1、根/配置 8（`report/` 25 未拉取） |
| 重写/弃用（未复制代码） | 19 组（W1–W19） | 27 | 677,762 | 18,439 | `src/engine` 其余 25 文件（15 TS 含 `index.ts` + 10 WGSL 逐文件见 §1.5 C）+ `pack-static.mjs` + `compress-textures.py` |
| **合计** | **38 组/项** | **78** | **2,132,363** | **61,354** | 稀疏参考副本全部文件（不含 `.git`；`report/` 25 文件 5.86 MB 另计） |

- **引擎文件核对**：`src/engine/` 29 文件 = TS 19（复用 4：R7–R10；重写 15：W1–W7，**含 `src/engine/index.ts`**）+ WGSL 10（W8–W17 逐文件，159,140 B / 4,219 行）。
- **命令来源（可复现）**：
  ```sh
  # VM 参考副本锁定 commit；文件集合来自 git ls-tree；字节/行数由 wc -lc 逐文件统计后按类别求和
  git -C <vm-ref> rev-parse HEAD                       # 563e2b04bdfeeb52ebbcc7da6d061f2a433a4167
  git -C <vm-ref> ls-tree -r --name-only HEAD > files.txt
  find . -type f -not -path './.git/*' -print0 | xargs -0 wc -lc > wc-all.txt
  # 分类：复用/参考/重写清单见 §1.1–§1.3；逐文件数据见 §1.5；求和即上表（本机实测 78 文件 / 2,132,363 B / 61,354 行）
  # 单文件存在性核对示例：
  git -C <vm-ref> cat-file -e 563e2b04bdfeeb52ebbcc7da6d061f2a433a4167:src/engine/index.ts && echo ok
  ```
  （`<vm-ref>` 为按 commit `563e2b04…` 稀疏检出的 VM 参考副本，路径按实际环境替换；`report/` 未拉取，其 25 文件字节数来自该 commit 的 GitHub tree。）

### 1.5 逐文件核对表（78 个稀疏文件 + `report/` 25 文件；每行含完整 commit 与许可处理方式）

#### A. 复用（11 文件，R1–R11）

| # | VM 源路径（commit `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167`） | 锁定 commit | 字节 | 行 | 类别 | 许可处理方式 |
|---|---|---|---:|---:|---|---|
| R1 | `tools/vgm-builder/main.cpp` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 5,592 | 114 | 复用 | 复用（Apache-2.0）：`LICENSE-APACHE-2.0` 副本 + 修改声明 + `THIRD_PARTY_NOTICES.md` 登记（#1057） |
| R2 | `tools/vgm-builder/cluster_dag.hpp` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 128,601 | 2,731 | 复用 | 复用（Apache-2.0）：`LICENSE-APACHE-2.0` 副本 + 修改声明 + `THIRD_PARTY_NOTICES.md` 登记（#1057） |
| R3 | `tools/vgm-builder/meshlet_partition.hpp` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 20,731 | 523 | 复用 | 复用（Apache-2.0）：`LICENSE-APACHE-2.0` 副本 + 修改声明 + `THIRD_PARTY_NOTICES.md` 登记（#1057） |
| R4 | `tools/vgm-builder/vgm_format.hpp` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 15,244 | 368 | 复用 | 复用（Apache-2.0）：`LICENSE-APACHE-2.0` 副本 + 修改声明 + `THIRD_PARTY_NOTICES.md` 登记（#1057） |
| R5 | `tools/vgm-builder/mesh_gen.hpp` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 24,259 | 585 | 复用 | 复用（Apache-2.0）：`LICENSE-APACHE-2.0` 副本 + 修改声明 + `THIRD_PARTY_NOTICES.md` 登记（#1057） |
| R6 | `tools/vgm-meta.mjs` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 20,474 | 544 | 复用 | 复用（Apache-2.0）：`LICENSE-APACHE-2.0` 副本 + 修改声明 + `THIRD_PARTY_NOTICES.md` 登记（#1057） |
| R7 | `src/engine/vgm-format.ts` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 15,310 | 488 | 复用 | 复用（Apache-2.0）：`LICENSE-APACHE-2.0` 副本 + 修改声明 + `THIRD_PARTY_NOTICES.md` 登记（#1057） |
| R8 | `src/engine/meshlet-decoder.ts` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 63,956 | 1,711 | 复用 | 复用（Apache-2.0）：`LICENSE-APACHE-2.0` 副本 + 修改声明 + `THIRD_PARTY_NOTICES.md` 登记（#1057） |
| R9 | `src/engine/vgs-codec.ts` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 16,586 | 506 | 复用 | 复用（Apache-2.0）：`LICENSE-APACHE-2.0` 副本 + 修改声明 + `THIRD_PARTY_NOTICES.md` 登记（#1057） |
| R10 | `src/engine/static-range-source.ts` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 15,235 | 454 | 复用 | 复用（Apache-2.0）：`LICENSE-APACHE-2.0` 副本 + 修改声明 + `THIRD_PARTY_NOTICES.md` 登记（#1057） |
| R11 | `tools/static-server.mjs` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 4,259 | 128 | 复用 | 复用（Apache-2.0）：`LICENSE-APACHE-2.0` 副本 + 修改声明 + `THIRD_PARTY_NOTICES.md` 登记（#1057） |

#### B. 参考（40 文件，F1–F7；另有 `report/` 25 文件见 D）

| # | VM 源路径（commit `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167`） | 锁定 commit | 字节 | 行 | 类别 | 许可处理方式 |
|---|---|---|---:|---:|---|---|
| F1 | `ARCHITECTURE.md` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 18,450 | 173 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F1 | `EXPERIMENTS.md` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 46,497 | 190 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F1 | `NORTH_STAR.md` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 6,192 | 56 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F1 | `README.md` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 28,297 | 362 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F2 | `tools/fetch_canyon_sanctum.py` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 19,341 | 426 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F2 | `tools/fetch_more_worlds.py` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 23,946 | 498 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F2 | `tools/fetch_new_worlds.py` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 19,642 | 448 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F3 | `bench/capture-worlds.mjs` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 5,391 | 142 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F3 | `bench/metrics.mjs` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 7,694 | 240 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F3 | `bench/results/history.json` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 90,257 | 3,373 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F3 | `bench/results/latest.json` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 8,395 | 319 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F3 | `bench/results/perf_history.json` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 52,453 | 2,072 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F3 | `bench/results/perf_latest.json` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 4,355 | 195 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F3 | `bench/results/stream_history.json` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 425,015 | 16,618 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F3 | `bench/results/stream_latest.json` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 4,994 | 208 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F3 | `bench/run-bench.mjs` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 16,367 | 408 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F3 | `bench/run-perf-bench.mjs` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 15,435 | 371 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F3 | `bench/run-stream-bench.mjs` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 32,980 | 761 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F4 | `src/world/amberwood-scene.ts` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 20,891 | 488 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F4 | `src/world/archipelago-scene.ts` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 21,108 | 486 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F4 | `src/world/canyon-scene.ts` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 28,451 | 645 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F4 | `src/world/cloister-scene.ts` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 20,708 | 483 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F4 | `src/world/fjord-scene.ts` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 16,795 | 403 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F4 | `src/world/shaders/amberwood_hooks.wgsl` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 6,707 | 148 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F4 | `src/world/shaders/archipelago_hooks.wgsl` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 7,934 | 178 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F4 | `src/world/shaders/canyon_hooks.wgsl` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 5,242 | 129 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F4 | `src/world/shaders/cloister_hooks.wgsl` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 6,940 | 157 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F4 | `src/world/shaders/fjord_hooks.wgsl` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 8,523 | 188 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F5 | `src/demo/film-thumb.jpg` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 3,167 | 0 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F5 | `src/demo/main.ts` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 46,553 | 1,161 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F5 | `src/demo/styles.css` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 30,978 | 1,469 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F6 | `tools/deploy-static.mjs` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 8,219 | 204 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F7 | `.gitignore` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 206 | 15 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F7 | `LICENSE` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 11,357 | 201 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F7 | `index.html` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 14,688 | 273 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F7 | `package-lock.json` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 37,010 | 1,206 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F7 | `package.json` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 2,327 | 33 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F7 | `src/vite-env.d.ts` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 38 | 1 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F7 | `tsconfig.json` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 474 | 18 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |
| F7 | `vite.config.ts` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 337 | 17 | 参考 | 参考（未复制代码）：仅借鉴/引用，注明来源 URL + 锁定 commit + Apache-2.0；素材 CC0 credits |

#### C. 重写/弃用（27 文件，W1–W19；含 `src/engine/index.ts` 与 10 个 WGSL 逐文件）

| # | VM 源路径（commit `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167`） | 锁定 commit | 字节 | 行 | 类别 | 许可处理方式 |
|---|---|---|---:|---:|---|---|
| W1 | `src/engine/renderer.ts` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 71,566 | 2,004 | 重写/弃用 | 重写/弃用（仅借鉴思路，未复制代码）：重写产物为 feng3d 原创 MIT |
| W2 | `src/engine/scene-renderer.ts` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 147,675 | 3,679 | 重写/弃用 | 重写/弃用（仅借鉴思路，未复制代码）：重写产物为 feng3d 原创 MIT |
| W3 | `src/engine/postprocess.ts` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 11,589 | 331 | 重写/弃用 | 重写/弃用（仅借鉴思路，未复制代码）：重写产物为 feng3d 原创 MIT |
| W4 | `src/engine/gpu-pool.ts` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 33,394 | 858 | 重写/弃用 | 重写/弃用（仅借鉴思路，未复制代码）：重写产物为 feng3d 原创 MIT |
| W4 | `src/engine/shared-pool.ts` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 71,742 | 2,007 | 重写/弃用 | 重写/弃用（仅借鉴思路，未复制代码）：重写产物为 feng3d 原创 MIT |
| W5 | `src/engine/dag-residency.ts` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 23,915 | 737 | 重写/弃用 | 重写/弃用（仅借鉴思路，未复制代码）：重写产物为 feng3d 原创 MIT |
| W5 | `src/engine/feedback.ts` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 12,084 | 402 | 重写/弃用 | 重写/弃用（仅借鉴思路，未复制代码）：重写产物为 feng3d 原创 MIT |
| W5 | `src/engine/multi-stream.ts` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 10,259 | 310 | 重写/弃用 | 重写/弃用（仅借鉴思路，未复制代码）：重写产物为 feng3d 原创 MIT |
| W5 | `src/engine/streaming-manager.ts` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 53,522 | 1,466 | 重写/弃用 | 重写/弃用（仅借鉴思路，未复制代码）：重写产物为 feng3d 原创 MIT |
| W6 | `src/engine/decode-pool.ts` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 9,931 | 309 | 重写/弃用 | 重写/弃用（仅借鉴思路，未复制代码）：重写产物为 feng3d 原创 MIT |
| W6 | `src/engine/decode-worker.ts` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 7,350 | 233 | 重写/弃用 | 重写/弃用（仅借鉴思路，未复制代码）：重写产物为 feng3d 原创 MIT |
| W7 | `src/engine/index.ts` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 1,886 | 64 | 重写/弃用 | 重写/弃用（仅借鉴思路，未复制代码）：重写产物为 feng3d 原创 MIT |
| W7 | `src/engine/math.ts` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 12,685 | 358 | 重写/弃用 | 重写/弃用（仅借鉴思路，未复制代码）：重写产物为 feng3d 原创 MIT |
| W7 | `src/engine/scene-types.ts` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 6,811 | 206 | 重写/弃用 | 重写/弃用（仅借鉴思路，未复制代码）：重写产物为 feng3d 原创 MIT |
| W7 | `src/engine/world-lighting.ts` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 2,470 | 73 | 重写/弃用 | 重写/弃用（仅借鉴思路，未复制代码）：重写产物为 feng3d 原创 MIT |
| W8 | `src/engine/shaders/virtual_mesh_scene.wgsl` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 77,424 | 2,000 | 重写/弃用 | 重写/弃用（仅借鉴思路，未复制代码）：重写产物为 feng3d 原创 MIT |
| W9 | `src/engine/shaders/cull_select.wgsl` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 23,770 | 676 | 重写/弃用 | 重写/弃用（仅借鉴思路，未复制代码）：重写产物为 feng3d 原创 MIT |
| W10 | `src/engine/shaders/vis_tri_cull.wgsl` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 12,445 | 333 | 重写/弃用 | 重写/弃用（仅借鉴思路，未复制代码）：重写产物为 feng3d 原创 MIT |
| W11 | `src/engine/shaders/hiz_build.wgsl` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 4,449 | 109 | 重写/弃用 | 重写/弃用（仅借鉴思路，未复制代码）：重写产物为 feng3d 原创 MIT |
| W12 | `src/engine/shaders/vis_classify.wgsl` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 2,271 | 67 | 重写/弃用 | 重写/弃用（仅借鉴思路，未复制代码）：重写产物为 feng3d 原创 MIT |
| W13 | `src/engine/shaders/render_mesh.wgsl` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 15,780 | 445 | 重写/弃用 | 重写/弃用（仅借鉴思路，未复制代码）：重写产物为 feng3d 原创 MIT |
| W14 | `src/engine/shaders/gtao.wgsl` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 10,300 | 247 | 重写/弃用 | 重写/弃用（仅借鉴思路，未复制代码）：重写产物为 feng3d 原创 MIT |
| W15 | `src/engine/shaders/volumetric_light.wgsl` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 4,420 | 125 | 重写/弃用 | 重写/弃用（仅借鉴思路，未复制代码）：重写产物为 feng3d 原创 MIT |
| W16 | `src/engine/shaders/postprocess.wgsl` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 5,167 | 125 | 重写/弃用 | 重写/弃用（仅借鉴思路，未复制代码）：重写产物为 feng3d 原创 MIT |
| W17 | `src/engine/shaders/default_scene_hooks.wgsl` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 3,114 | 92 | 重写/弃用 | 重写/弃用（仅借鉴思路，未复制代码）：重写产物为 feng3d 原创 MIT |
| W18 | `tools/pack-static.mjs` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 35,572 | 1,016 | 重写/弃用 | 重写/弃用（仅借鉴思路，未复制代码）：重写产物为 feng3d 原创 MIT |
| W19 | `tools/compress-textures.py` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 6,171 | 167 | 重写/弃用 | 重写/弃用（仅借鉴思路，未复制代码）：重写产物为 feng3d 原创 MIT |

#### D. `report/`（25 文件，F8；稀疏参考副本未拉取，字节来自 GitHub tree `563e2b04`）

| # | VM 源路径（commit `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167`） | 锁定 commit | 字节 | 行 | 类别 | 许可处理方式 |
|---|---|---|---:|---:|---|---|
| F8 | `report/app.js` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 77,756 | —（未拉取） | 参考 | 参考（未拉取/未复制代码）：仅引用报告口径，注明来源 URL + 锁定 commit + Apache-2.0 |
| F8 | `report/data.js` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 97,000 | —（未拉取） | 参考 | 参考（未拉取/未复制代码）：仅引用报告口径，注明来源 URL + 锁定 commit + Apache-2.0 |
| F8 | `report/images/amberwood_aerial.jpg` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 418,644 | —（未拉取） | 参考 | 参考（未拉取/未复制代码）：仅引用报告口径，注明来源 URL + 锁定 commit + Apache-2.0 |
| F8 | `report/images/amberwood_hero.jpg` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 380,912 | —（未拉取） | 参考 | 参考（未拉取/未复制代码）：仅引用报告口径，注明来源 URL + 锁定 commit + Apache-2.0 |
| F8 | `report/images/amberwood_retable.jpg` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 365,715 | —（未拉取） | 参考 | 参考（未拉取/未复制代码）：仅引用报告口径，注明来源 URL + 锁定 commit + Apache-2.0 |
| F8 | `report/images/archipelago_aerial.jpg` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 254,713 | —（未拉取） | 参考 | 参考（未拉取/未复制代码）：仅引用报告口径，注明来源 URL + 锁定 commit + Apache-2.0 |
| F8 | `report/images/archipelago_athena.jpg` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 278,633 | —（未拉取） | 参考 | 参考（未拉取/未复制代码）：仅引用报告口径，注明来源 URL + 锁定 commit + Apache-2.0 |
| F8 | `report/images/archipelago_hero.jpg` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 224,607 | —（未拉取） | 参考 | 参考（未拉取/未复制代码）：仅引用报告口径，注明来源 URL + 锁定 commit + Apache-2.0 |
| F8 | `report/images/canyon_aerial.jpg` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 288,307 | —（未拉取） | 参考 | 参考（未拉取/未复制代码）：仅引用报告口径，注明来源 URL + 锁定 commit + Apache-2.0 |
| F8 | `report/images/canyon_frustum.jpg` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 276,445 | —（未拉取） | 参考 | 参考（未拉取/未复制代码）：仅引用报告口径，注明来源 URL + 锁定 commit + Apache-2.0 |
| F8 | `report/images/canyon_hero.jpg` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 266,966 | —（未拉取） | 参考 | 参考（未拉取/未复制代码）：仅引用报告口径，注明来源 URL + 锁定 commit + Apache-2.0 |
| F8 | `report/images/canyon_meshlets.jpg` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 312,365 | —（未拉取） | 参考 | 参考（未拉取/未复制代码）：仅引用报告口径，注明来源 URL + 锁定 commit + Apache-2.0 |
| F8 | `report/images/canyon_statue.jpg` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 278,879 | —（未拉取） | 参考 | 参考（未拉取/未复制代码）：仅引用报告口径，注明来源 URL + 锁定 commit + Apache-2.0 |
| F8 | `report/images/canyon_wireframe.jpg` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 608,356 | —（未拉取） | 参考 | 参考（未拉取/未复制代码）：仅引用报告口径，注明来源 URL + 锁定 commit + Apache-2.0 |
| F8 | `report/images/cloister_archway.jpg` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 177,895 | —（未拉取） | 参考 | 参考（未拉取/未复制代码）：仅引用报告口径，注明来源 URL + 锁定 commit + Apache-2.0 |
| F8 | `report/images/cloister_hero.jpg` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 206,629 | —（未拉取） | 参考 | 参考（未拉取/未复制代码）：仅引用报告口径，注明来源 URL + 锁定 commit + Apache-2.0 |
| F8 | `report/images/cloister_ta_prohm.jpg` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 335,542 | —（未拉取） | 参考 | 参考（未拉取/未复制代码）：仅引用报告口径，注明来源 URL + 锁定 commit + Apache-2.0 |
| F8 | `report/images/fjord_aerial.jpg` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 245,136 | —（未拉取） | 参考 | 参考（未拉取/未复制代码）：仅引用报告口径，注明来源 URL + 锁定 commit + Apache-2.0 |
| F8 | `report/images/fjord_hero.jpg` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 219,899 | —（未拉取） | 参考 | 参考（未拉取/未复制代码）：仅引用报告口径，注明来源 URL + 锁定 commit + Apache-2.0 |
| F8 | `report/images/fjord_neptune.jpg` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 194,488 | —（未拉取） | 参考 | 参考（未拉取/未复制代码）：仅引用报告口径，注明来源 URL + 锁定 commit + Apache-2.0 |
| F8 | `report/images/studio_citadel.jpg` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 155,102 | —（未拉取） | 参考 | 参考（未拉取/未复制代码）：仅引用报告口径，注明来源 URL + 锁定 commit + Apache-2.0 |
| F8 | `report/images/studio_reliquary.jpg` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 192,029 | —（未拉取） | 参考 | 参考（未拉取/未复制代码）：仅引用报告口径，注明来源 URL + 锁定 commit + Apache-2.0 |
| F8 | `report/images/studio_split.jpg` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 234,818 | —（未拉取） | 参考 | 参考（未拉取/未复制代码）：仅引用报告口径，注明来源 URL + 锁定 commit + Apache-2.0 |
| F8 | `report/index.html` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 35,015 | —（未拉取） | 参考 | 参考（未拉取/未复制代码）：仅引用报告口径，注明来源 URL + 锁定 commit + Apache-2.0 |
| F8 | `report/styles.css` | `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` | 18,967 | —（未拉取） | 参考 | 参考（未拉取/未复制代码）：仅引用报告口径，注明来源 URL + 锁定 commit + Apache-2.0 |

---

## 2. 架构映射：把 VM 能力装进 feng3d 的骨架

### 2.1 端到端数据流（7 阶段，对应 #1052 AC-2）

```mermaid
flowchart LR
  S1["① 源网格<br/>内置预设 / .obj / .vmesh2"] --> S2["② 离线资产<br/>tools/vgm-builder (C++20+OpenMP)<br/>切簇→簇 DAG→16KB VMZ8 页→.vgm v3<br/>#1053"]
  S2 --> S3["③ 运行时加载/解码<br/>src/format/vgm-format.ts<br/>src/format/meshlet-decoder.ts<br/>src/logic/VirtualMeshAsset.ts<br/>#1055"]
  S3 --> S4["④ GPU 页池<br/>src/GPU/page-pool.ts<br/>pagePoolBuffer/pageTable/clusterMeta/instances/indirect<br/>#1055"]
  S4 --> S5["⑤ compute 选层/剔除<br/>src/shaders/tsl/cull.ts<br/>src/pass/VirtualMeshCullPass.ts<br/>4 桶 indirect 参数 (#1055)"]
  S5 --> S6["⑥ indirect draw<br/>VirtualMeshVisibilityPass / VirtualMeshShadePass<br/>DrawIndexedIndirect, firstInstance=0<br/>#1054/#1055"]
  S6 --> S7["⑦ 材质/TSL 着色<br/>src/shaders/tsl/virtual-mesh-material.ts<br/>+ feng3d 材质/TSL → canvas<br/>#1055"]
```

| 阶段 | 输入 | 处理与接口（文件/函数落点约定） | 输出 | issue |
|---|---|---|---|---|
| **① 源网格** | 内置预设 / Wavefront OBJ / `.vmesh2` | 离线 CLI `tools/vgm-builder/main.cpp`（`--preset citadel|reliquary|small`、`--input`、`--vmesh2`、`--res`、`--page-bytes`、`--merge-disconnected`、`--out`）；`mesh_gen.hpp` 生成/加载 `SourceMesh`（positions/normals/uvs/indices） | 内存源网格（#1053 实测：预设 res1024 = 12,582,912 三角形；公开 CC0 `coastal_cliff_01` = 461,824 三角形） | #1053 |
| **② 离线资产** | 源网格 | 切簇（≤128 tri / 255 vert，`meshlet_partition.hpp`）→ G=8 分组 + 边界锁定 QEM/FEM 简化 + 法锥 + 16 KB 页（`cluster_dag.hpp`）→ 编码 `.vgm` v3（`vgm_format.hpp`：128 B 头 / 80 B/簇 / 32 B/页 / 16 B/组依赖 / VMZ8 页）；M2：`tools/vgm-meta.mjs` + `pack-static.mjs` 产出 `VGS1`/`WMT1`/`WTX1` | `.vgm` v3 文件（M1 整包；M2 分片 VGS1） | #1053（M2 #1060） |
| **③ 运行时加载/解码** | `.vgm` URL/字节流（M1 `fetch` 整包；M2 HTTP Range 206 + Worker） | `packages/virtual-mesh/src/logic/VirtualMeshAsset.ts`（逻辑入口：fetch → 解析 → 解码 → 创建 GPU 资源）→ `src/format/vgm-format.ts`（`parseVgmMetaPrefix` 解析头/簇元数据/页目录/组 DAG）→ `src/format/meshlet-decoder.ts`（`decodeVmz8SinglePage` / `decodeVmz8FromVgsStreamsInto` / `warmUpVmz8Decoder`） | CPU 页数据（bit-packed 顶点/索引/法线）+ 元数据数组（`clusterMeta`/`pageTable`/`groupDeps`） | #1055（M2 #1059） |
| **④ GPU 页池** | 解码页 + 元数据数组 | `packages/virtual-mesh/src/GPU/page-pool.ts`（M1 单资产一次性上传全部页）：`pagePoolBuffer`（页内 bit-packed 顶点/索引/法线，4 KB 对齐）、`pageTableBuffer`、`clusterMetaBuffer`、`instancesBuffer`、`indirectBuffer`（`INDIRECT|STORAGE|COPY_DST`）；M2：`shared-pool.ts` 4 KB 跨资产 arena + LRU 淘汰（#1059） | 常驻 GPU 缓冲与页表；生命周期由 `VirtualMeshAsset`/`VirtualMeshScene` 逻辑闭包持有（随数据对象/View 释放） | #1055（M2 #1059） |
| **⑤ compute 选层/剔除** | 相机视图投影/视锥、实例缓冲、簇元数据、页表、间接缓冲 | `src/shaders/tsl/cull.ts`（TSL `Compute('cull', [64], ...)` + `storageBuffer()` 读写）+ `src/pass/VirtualMeshCullPass.ts`（`ViewPassContributor`：`name='VirtualMeshCull'`、`stage='beforeMain'`、`build(view, context): readonly PassEncoder[]` 返回 `ComputePass` 数据）；算法：实例视锥预筛 → 簇级 `isGroupReady` + 屏幕误差阈值（`E(parentError)>τ` 且 `E(ownError)≤τ` 或子组不可用）+ 视锥 + 法线锥背面剔除 → 原子计数写 4 桶 `DrawIndexedIndirect` 参数（`firstVertex` 0/512/1024/1536、`firstInstance=0`）；M1 固定 `dispatchWorkgroups(ceil(totalClusters/64))`（M2 两阶段 Hi-Z + 间接 dispatch，见 #1061） | 4 桶间接绘制参数 + 可见簇列表（M1 单实例/单资产） | #1055（M2 #1061） |
| **⑥ indirect draw** | 页池 + 4 桶间接参数 + 可见簇列表 | `src/pass/VirtualMeshVisibilityPass.ts`（自定义 `RenderPass`：颜色附件 `r32uint` + 深度 `depth32float`，`renderPassObjects` 使用 `DrawIndexedIndirect`；经 `registerViewPassContributor` 注册，`view.passes` 显式声明顺序）→ `VirtualMeshShadePass`（按 `firstVertex` 桶位选择解码分支、位解包拉取顶点）；M1 可先单 pass 直出 canvas，M2 再做 Vis Buffer + 8×8 tile 延迟材质（#1061） | 可见三角形光栅结果 / 画布输出 | #1054 / #1055 |
| **⑦ 材质/TSL 着色** | 可见表面属性（位置/法线/UV/腔体）+ feng3d 相机/光照数据 | `src/shaders/tsl/virtual-mesh-material.ts`（TSL `vertex`/`fragment` 最小 Lambert/简化 PBR + 法线可视化）+ feng3d `StandardMaterial`/TSL 着色链路（`packages/feng3d/src/materials/StandardMaterial.ts`、`packages/tsl/src/shader/vertex.ts`、`fragment.ts`）；颜色/相机/实例数据来自 feng3d 场景纯数据（`Scene`/`PerspectiveCamera`/`DirectionalLight`）；`View.submit` 单次提交 → canvas | canvas 帧 / 可选离屏 HDR 合成 | #1055（M2 #1061） |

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
│   └── streaming/（M2 #1059）             Worker 池、StreamingManager、feedback、static-range-source
├── tools/vgm-builder/（或根 tools/）      C++20+OpenMP 离线构建器（复用，R1–R5）+ vgm-meta.mjs（R6）
├── test/                                  M1 最小测试（格式/解码/页池/选层参考）；完整单测/边缘→ M2 #1065
├── README.md / LICENSE（MIT）/ 许可声明     Apache-2.0 副本与 THIRD_PARTY_NOTICES（#1057）
└── package.json（workspace 成员：packages/*）
```

- **依赖方向（遵循 [ARCHITECTURE_V2.md](./ARCHITECTURE_V2.md) §2.1 R1 只向下）**：`@feng3d/virtual-mesh`（Layer 4）→ `feng3d`（Layer 3）→ `@feng3d/tsl`（Layer 2）/`@feng3d/webgpu`（Layer 1）→ Layer 0（`@feng3d/math`、`@feng3d/reactivity` 等）。
- **不修改 `feng3d` 核心渲染链**；`@feng3d/webgpu` 仅允许一处向后兼容扩展（`ComputeObject` 间接 dispatch：`WorkgroupsIndirect`/`DispatchIndirect` 数据 + `runComputeObject` 分支，M2 #1061 前落地；M1 固定 `dispatchWorkgroups` 不依赖）。
- **示例**：`packages/feng3d/examples/src/renderer/VirtualMeshPrototype.html`（或 `packages/virtual-mesh/examples/`）显式 `import` 并注册 pass 贡献者、声明 `view.passes`；不把虚拟几何塞进现有 `ForwardRenderer` 主 pass。

### 2.3 ③④ 接口契约（输入/输出结构、生命周期/所有权、feng3d 文件/函数落点）

#### ③ #1054：`@feng3d/webgpu` 能力适配接口契约

| 接口 | 输入结构 | 输出结构 | 生命周期 / 所有权 | feng3d 文件 / 函数落点 |
|---|---|---|---|---|
| 设备初始化与 limits/特性 | `GPURequestAdapterOptions`（`powerPreference:'high-performance'`）、`GPUDeviceDescriptor`（`requiredFeatures` 可选 `timestamp-query`、`requiredLimits:{maxStorageBufferBindingSize:min(adapter,512MB), maxBufferSize:min(adapter,512MB)}`） | 绑定 `GPUDevice` 的 `WebGPU` 实例（`this.device` / `this._canvasContext`） | `@feng3d/webgpu` 独占 device 与 canvas context；生命周期 = `WebGPU` 实例（`destroy()` 结束）；新包只读注入的 device，不调用 `requestDevice`/`getContext('webgpu')` | `packages/webgpu/src/WebGPU.ts`：`init(options?, descriptor?)`、`bindDevice(device, options?, descriptor?)`、`destroy()`；`packages/webgpu/src/utils/getGPUDevice.ts`：`getGPUDevice(options?, descriptor?)`（自动剔除不支持的 requiredFeatures） |
| 单一提交 | `Submit { commandEncoders: CommandEncoder[]; version?: number }`；`CommandEncoder.passEncoders: PassEncoder[]`（含 `ComputePass`/`RenderPass`/`CopyBufferToBuffer`/`CopyTextureToTexture`） | `device.queue.submit([commandEncoder.finish()])` 一次；`version` 与上次相同直接返回（按需呈现） | `Submit` 由 `ViewLogic.submit` computed 持有；编码缓存/资源释放由 `@feng3d/webgpu` 统一管理；新包禁止 `queue.submit` | `packages/webgpu/src/WebGPU.ts`：`submit(submit: Submit)`；`packages/webgpu/src/data/Submit.ts`、`data/CommandEncoder.ts`；`packages/webgpu/src/internal/runSubmit.ts`：`runSubmit(device, submit, canvasContext?)` → `internal/runCommandEncoder.ts`：`runCommandEncoder(device, commandEncoder, canvasContext?)` |
| 计算通道（固定 dispatch） | `ComputePass { __type__:'ComputePass'; descriptor?; computeObjects: ComputeObject[] }`；`ComputeObject { pipeline: ComputePipeline; bindingResources?; workgroups?: Workgroups{workgroupCountX,Y,Z} }`；`ComputePipeline { compute:{code,entryPoint?,constants?} }` | 每 object `setPipeline` + 按反射 layout 逐 group `setBindGroup` + `dispatchWorkgroups(x,y,z)` | `ComputePass` 数据对象由 pass contributor 产出并进入 `View.submit`；`WGPUComputePipeline` 以 `(device, computePipeline)` 身份缓存；layout 由 `wgsl_reflect` 反射生成；缓存/销毁由 `@feng3d/webgpu` 负责 | `packages/webgpu/src/data/ComputePass.ts`、`data/ComputeObject.ts`、`data/ComputePipeline.ts`、`data/Workgroups.ts`、`data/ComputeStage.ts`；`packages/webgpu/src/internal/runComputePass.ts`：`runComputePass(device, commandEncoder, computePass)`、`internal/runComputeObject.ts`：`runComputeObject(computeObject, device, commandEncoder)`；`caches/WGPUComputePipeline.ts`：`getInstance`；`caches/WGPUPipelineLayout.ts` |
| storage buffer 绑定 | `BufferBinding { value?: TypedArray/结构; bufferView?: TypedArray }`；`BindingResources` 按 shader 反射 binding 名映射 | `GPUBindGroup`（`WGPUBindGroup`），storage buffer 尺寸按 `bufferView` 或数组长度 | buffer 数据对象 → `WGPUBuffer` 实例以 `(device, buffer, TypeInfo)` 身份缓存；引用计数 + deferred release（等 `queue.submit` 后销毁）；新包页池/间接缓冲以数据对象持有并随其释放 | `packages/webgpu/src/data/Buffer.ts`、`data/BufferBinding.ts`、`data/BindingResources.ts`、`internal/BufferBindingInfo.ts`；`caches/WGPUBuffer.ts`、`caches/WGPUBindGroup.ts`；`utils/GpuResourceReleaser.ts`（deferred release）、`utils/ResourcePool.ts`（可选） |
| 间接绘制 | `DrawIndexedIndirect { __type__:'DrawIndexedIndirect'; buffer: Buffer; offset?: number }` 或 `DrawIndirect { __type__:'DrawIndirect'; buffer; offset? }`；buffer 含 5×u32（indexCount/instanceCount/firstIndex/baseVertex/firstInstance） | `passEncoder.drawIndexedIndirect(gpuBuffer, offset)` / `drawIndirect(gpuBuffer, offset)` | indirect buffer 常驻（`INDIRECT|STORAGE|COPY_DST`），由 compute 每帧写入；**不进入** TypedArray 自动上传路径（避免覆盖）；所有权归 `VirtualMeshScene` 逻辑闭包；`firstInstance=0` | `packages/webgpu/src/data/DrawIndexedIndirect.ts`、`data/DrawIndirect.ts`；`packages/webgpu/src/internal/renderobject/runDraw.ts`：`runDraw(renderObject, passEncoder)`（含 `drawIndexedIndirect`/`drawIndirect` 分支） |
| 间接 compute dispatch（**当前缺失**） | 规划中的 `WorkgroupsIndirect`/`DispatchIndirect { buffer: Buffer; offset?: number }`（`buffer` 含 3×u32：x,y,z） | 规划中的 `computeEncoder.dispatchWorkgroupsIndirect(buffer, offset)` | 与间接绘制相同的常驻 buffer 生命周期；M1 不依赖（固定 workgroups）；M2 #1061 两阶段 Hi-Z 使用 | 需在 `@feng3d/webgpu` 扩展：`packages/webgpu/src/data/Workgroups.ts` 或新增 `data/DispatchIndirect.ts`、`internal/runComputeObject.ts`（新增间接分支）；`internal/runComputePass.ts`；单测 `packages/webgpu/test/runComputeObject.indirect.spec.ts`（#1054 spike 产出） |
| 回读（M2） | `WebGPU.readBuffer(buffer: TypedArray, byteOffset?, byteLength?)` 或同 device `GPUBuffer.mapAsync` | `Promise<TypedArray>`（回读数据）；`readBuffer` 内部自建 commandEncoder 并 `queue.submit` | 回读缓冲临时分配、`mapAsync` 后释放；不得阻塞帧提交；feedback ring 槽位归 `streaming/feedback`（M2 #1059） | `packages/webgpu/src/WebGPU.ts`：`readBuffer(buffer, byteOffset?, byteLength?)`、`readPixels(gpuReadPixels)`；`packages/webgpu/src/utils/readPixels.ts` |
| 资源释放 | `WebGPU.destroy()` / 数据对象移除 | 设备与缓存清理、deferred release flush | `@feng3d/webgpu` 统一缓存/释放；新包不自行 `destroy` device；仅在数据对象移除时释放自有数据对象引用 | `packages/webgpu/src/WebGPU.ts`：`destroy()`；`utils/GpuResourceReleaser.ts`；`internal/runSubmit.ts` 末尾 `flushDeferredReleases` |

#### ④ #1055：运行时最小闭环接口契约

| 接口 / 数据 | 输入结构 | 输出结构 | 生命周期 / 所有权 | 文件 / 函数落点（约定） |
|---|---|---|---|---|
| `VirtualMeshAsset`（纯数据） | `{ __type__:'VirtualMeshAsset'; url: string; poolBudgetMB?: number; albedoTint?: [r,g,b]; roughnessScale?: number }`（全部 `readonly`，JSON 可序列化） | logic 派生：解析后的 `.vgm` 元数据、CPU 解码页、GPU 页缓冲句柄（内部不导出 reactive 对象） | 数据对象归场景 JSON 所有；GPU 资源由 `virtualMeshAssetLogic` 闭包持有，随数据对象/View 释放；缓存 lazy-init（R2） | `packages/virtual-mesh/src/data/VirtualMeshAsset.ts`（`__type__` 接口）；`src/logic/VirtualMeshAsset.ts`（`virtualMeshAssetLogic(asset)`，经 `registerLogic('VirtualMeshAsset', ...)` 注册——遵循 `feng3d` 的 `logic(data)` 工厂约定） |
| `VirtualMeshInstance` / `VirtualMeshScene`（纯数据） | `VirtualMeshInstance { __type__; assetId; pos:[x,y,z]; rot:[x,y,z]; scale:[x,y,z] }`；`VirtualMeshScene { __type__; assets:[...]; instances:[...]; lodThreshold?: number; frame?: number }` | logic 派生：实例矩阵/法线矩阵缓冲、LOD 阈值、帧驱动信号；`VirtualMeshScene` 提供 `computed` 失效来源 | 实例/场景数据归 View 的 `root` JSON 所有；实例缓冲/indirect 参数由场景 logic 闭包持有；修改只通过 reactive 写入 | `packages/virtual-mesh/src/data/VirtualMeshInstance.ts`、`VirtualMeshScene.ts`；`src/logic/VirtualMeshScene.ts`（`virtualMeshSceneLogic(scene)`） |
| `VirtualMeshCullPass`（compute pass contributor） | `build(view: View, context: ViewRenderContext)`：`context = { scene, camera, viewport: Computed<[w,h]>, canvas }`；读取 `VirtualMeshScene`/`VirtualMeshAsset` 派生资源与相机矩阵/视锥 | `readonly PassEncoder[]` → `ComputePass` 数据（含 `computeObjects: [{ pipeline, bindingResources, workgroups }]`） | contributor 注册于示例入口（`registerViewPassContributor({ name:'VirtualMeshCull', stage:'beforeMain', build })`）；`ComputePass` 数据进入 `View.submit`；buffer 归场景 logic 所有；每帧仅相机/数据变化时重算（按需） | `packages/virtual-mesh/src/pass/VirtualMeshCullPass.ts`；注册/序列：`packages/feng3d/src/render/renderer/ViewSequence.ts`（`ViewPassContributor`、`registerViewPassContributor`、`resolveViewPassSequence`）与 `packages/feng3d/src/core/View.ts`（`View.passes`、`viewLogic(view)`、`ViewPassContext`）；compute 数据见 `@feng3d/webgpu` 上表 |
| `VirtualMeshVisibilityPass`（自定义 RenderPass） | 页池缓冲/页表/簇元数据 + 4 桶 indirect 参数 + 视口尺寸；`context.viewport` 驱动附件尺寸 | `RenderPass` 数据：`descriptor.colorAttachments[0].view` = `r32uint` 离屏纹理视图，`descriptor.depthStencilAttachment.view` = `depth32float` 深度视图；`renderPassObjects` 使用 `DrawIndexedIndirect` | 离屏纹理/视图由 pass 按名字缓存（避免每帧重建导致资源重建）；纹理数据对象由 `@feng3d/webgpu` 的 `WGPUTexture` 缓存/释放；pass 对象归 View 提交链所有 | `packages/virtual-mesh/src/pass/VirtualMeshVisibilityPass.ts`；`packages/webgpu/src/data/RenderPass.ts`、`data/Texture.ts`、`data/TextureView.ts`、`data/RenderObject.ts`、`data/DrawIndexedIndirect.ts`；`packages/webgpu/src/internal/runRenderPass.ts` |
| `VirtualMeshShadePass`（TSL 着色 pass） | `r32uint` Vis 缓冲（或 M1 直出顶点属性）+ 解码属性 + 相机/光照数据 | `RenderPass` 数据（M1 直出 canvas 或离屏 `rgba8unorm`/`rgba16float` + 合成）；像素输出非空 | 材质/管线数据对象由 pass 持有并缓存；输出附件归 View/canvas；`View.submit` 单次提交 | `packages/virtual-mesh/src/pass/VirtualMeshShadePass.ts`；`src/shaders/tsl/virtual-mesh-material.ts`；`packages/tsl/src/shader/vertex.ts`（`vertex`）、`shader/fragment.ts`（`fragment`）、`variables/storageBuffer.ts`（`storageBuffer`） |
| TSL cull compute 着色入口 | 输入 storage buffer（`clusterMeta`、`pageTable`、`instances`、`indirect`、`visibleClusters`）+ uniform（相机 view/proj/视锥/阈值/视口） | 写 `indirect` 4 桶参数与 `visibleClusters` 列表；TSL `Compute` → WGSL 管线 | TSL 着色器定义（`Compute('cull',[64],...)`）随模块缓存；GPU 管线由 `@feng3d/webgpu` 按数据对象身份缓存/释放 | `packages/virtual-mesh/src/shaders/tsl/cull.ts`；`packages/tsl/src/shader/compute.ts`（`Compute`/`compute`）、`variables/storageBuffer.ts`（`storageBuffer`，`access:'read'|'read_write'`）、`variables/uniform.ts`（`uniform`） |
| View 编排与按需呈现 | `View { __type__:'View'; canvas; root; passes?: readonly string[] }`；示例设置 `passes: ['VirtualMeshCull','VirtualMeshVisibility','VirtualMeshShade']` | `ViewLogic.submit`（computed `Submit`）；`WebGPU.submit(viewLogic.submit)` 仅在 `version` 变化时编码/提交 | `View` 持有 canvas/场景/相机数据与 `Submit`；`ViewLogic` 生命周期 = View；静止帧（相机/实例/阈值/帧计数不变）不重算不提交；M2 流式/反馈写回响应式数据触发 | `packages/feng3d/src/core/View.ts`（`viewLogic`、`View.passes`、`submit` computed）；`packages/feng3d/src/render/renderer/ViewSequence.ts`（`resolveViewPassSequence`）；示例入口显式 `registerViewPassContributor(...)`（无模块级副作用，R2） |
| 回退开关（M1 最小） | 加载失败/无 WebGPU/调试开关 | 使用现有静态网格路径（feng3d `MeshRenderer`/`Geometry` 或现有示例数据）渲染同一模型降级版本；不影响既有示例 | 回退数据归场景 JSON；不改变 `ForwardRenderer`/`View` 核心 | 示例页内 `VirtualMeshPrototype.html` 的 fallback 分支；复用 `feng3d` 现有 `MeshRenderer`/`ForwardRenderer`（核心零改动） |

### 2.4 约束冲突与取舍（对应 #1052 AC-3）

| feng3d 既有约束 | VM 现状（`563e2b04`） | 冲突点 | 原型取舍（可核对结论） | 验证点 |
|---|---|---|---|---|
| **独占 device** | `renderer.ts` 自建 `navigator.gpu.requestAdapter/requestDevice` 并 `canvas.getContext('webgpu').configure` | 两个渲染器各自建 device/context 会形成「两套设备/两套循环」 | **结论**：新包一切 GPU 资源基于注入的 `GPUDevice` 创建；禁止 `requestDevice` / `getContext('webgpu')`（新包 grep 0 命中）；画布格式/尺寸由 feng3d `View`/`WebGPU` 初始化决定 | V6 |
| **单一 `submit`** | 每帧 `device.createCommandEncoder()` 后自行 `queue.submit` | VM 自编码自提交，绕过 feng3d `WebGPU.submit(submit)` 的编码缓存/按需呈现 | **结论**：VM 每帧编码拆为 feng3d 数据对象（`ComputePass` / `RenderPass`）放入 `View.submit`，由 `webgpu.submit(viewLogic.submit)` 单次提交；新包禁止 `queue.submit`（grep 0 命中）；M2 feedback 回读用同 device `mapAsync` 或 `WebGPU.readBuffer` 单独处理 | V3 / V4 / V5 / V7 |
| **按需呈现** | 连续 rAF 循环每帧绘制 | feng3d `View.submit` 是 computed，`Submit.version` 不变则 `WebGPU.submit` 直接返回；流式/动画帧需要主动失效 | **结论**：新增响应式帧驱动（`VirtualMeshScene` 的帧计数/相机数据变化才失效）；静止且无流式请求时不提交（连续两帧版本号不变）；M2 流式/feedback 状态写回响应式数据触发下一帧 | V4 / V7 |
| **TSL 单源着色** | 手写 WGSL 字符串 + `?raw` 导入 + 编译期 WGSL hooks（`materialAndEnvWgsl`）拼接 | 与 AGENTS §9「着色器一律 TSL 编写」冲突 | **结论**：新增 compute/渲染着色全部用 TSL（`src/shaders/tsl/`）；VM WGSL 仅作算法参考（§1.3）；过渡期若直接运行 VM WGSL 须标注 Apache-2.0 来源与修改并列入 M2 迁移项，不作为最终形态 | V9 |
| **纯数据声明 / Logic / computed** | TS 类接口 + 类实例（`VirtualMeshSceneDefinition` 等），模块内有类字段/单例状态 | 违反 R3（纯数据禁 `new`）、R2（import 期零副作用）、响应式纪律（不导出/传参 reactive 对象） | **结论**：`src/data` 纯数据接口（`__type__` + readonly）+ `src/logic` logic 工厂（computed 派生、缓存 lazy-init）；GPU 句柄/缓存留在闭包内；示例显式注册 pass（无模块级副作用） | V9 |
| **资源生命周期** | 自建 `destroy`，无统一 release 语义；`mapAsync` 回读 | 与 `@feng3d/webgpu` 的 WGPU* 身份缓存 + deferred release 冲突 | **结论**：页池/元数据/indirect buffer 与离屏纹理由数据对象持有、随数据对象生命周期释放（不建第二套缓存）；显式 `destroy` 仅作 View 销毁兜底；M1 租用一次 `GPUDevice` 全生命周期 | V4 / V5 / V7 |

- **禁止 API 清单（新包内）**：`navigator.gpu.requestDevice`、`canvas.getContext('webgpu')`、`queue.submit`；**核对命令**：`grep -rnE "requestDevice|getContext\('webgpu'\)|\.queue\.submit" packages/virtual-mesh/src` 期望 0 命中（M1 建包后执行，见 V9）。

### 2.5 V1–V11 验证矩阵（对应 #1052 AC-4）

> 每项给出**验证方式**、**测试场景/命令**、**可量化通过标准**；M1 第 1 天优先执行 V1–V6。本机第 1 轮参考：Chrome 159 + RTX 3070 适配器 `maxStorageBuffersPerShaderStage=16`、`maxStorageBufferBindingSize=2,147,483,644`、`maxBufferSize=2,147,483,648`，features 含 `timestamp-query`、`depth32float-stencil8`、`indirect-first-instance` 等（按 WebGPU 1.0 Core 默认 8 个 storage buffer 设计，保证可移植）。

| 编号 | 验证点 | 现状 / 依据 | 验证方式 | 测试场景 / 命令 | 可量化通过标准 |
|---|---|---|---|---|---|
| **V1** | 单 bind group **≤8 storage buffer**（WebGPU 1.0 Core 限制） | VM `ARCHITECTURE.md` §4 声称所有 bind group ≤8 storage；本机适配器上限 16，Core 默认 8 | 反射 cull/vis 管线 bind group layout 并实际创建/执行；统计每 bind group storage buffer 数；>8 时拆分 bind group | M1 新建 `packages/virtual-mesh/test/cull.spec.ts` + 示例页运行；`npx vitest run packages/virtual-mesh/test/cull.spec.ts`；Chrome DevTools 记录 `device.limits` | 每 bind group storage buffer 数 **≤8**；`maxStorageBuffersPerShaderStage` 已记录；dispatch/render 0 validation error |
| **V2** | `wgsl_reflect` 反射兼容性 | `@feng3d/webgpu` 依赖 `wgsl_reflect ^1.2.1`，`WGPUPipelineLayout.getGPUPipelineLayout` 从 WGSL 推导 layout | 对新包全部 WGSL（TSL 生成物/过渡 WGSL）跑反射 + layout 生成，与 `BindingResources` 逐 binding/group 对比 | `packages/virtual-mesh/test/reflect.spec.ts`（调用 `WGPUShaderReflect.getWGSLReflectInfo`、`WGPUPipelineLayout.getGPUPipelineLayout`）；`npx vitest run packages/virtual-mesh/test/reflect.spec.ts` | 全部着色器（含 `var<storage, read_write>` 数组/结构体、`texture_storage_2d<r32uint, write>`、atomic、uniform 切片、`@builtin`）反射成功；binding/group 不匹配数 **0**；不支持语法项 = 0（或改为显式 layout 且有记录） |
| **V3** | 间接 compute dispatch **缺失** | `@feng3d/webgpu` 现有 `ComputeObject.workgroups` 仅 3 个数字，`runComputeObject` 只调用 `dispatchWorkgroups`；全仓无 `dispatchWorkgroupsIndirect` | M1 不依赖（固定 `dispatchWorkgroups`）；#1054 spike 评估新增 `WorkgroupsIndirect`/`DispatchIndirect` 数据 + `runComputeObject` 间接分支 | #1054 spike 示例 + 单测 `packages/webgpu/test/runComputeObject.indirect.spec.ts`（#1054 新建）；M1 示例页无间接 dispatch 依赖 | spike 在单 submit 下 0 validation error；结论表明确「可行/需改动/不可行」与最小改动清单；M1 cull 用固定 workgroups 通过且不依赖该扩展 |
| **V4** | 间接绘制 + **动态 indirect buffer 生命周期** | `DrawIndirect`/`DrawIndexedIndirect` 数据类型与 `runDraw.ts` 已实现，引擎核心无调用方；indirect buffer 由 compute 每帧写入 | 静态数据对象 + 常驻 `INDIRECT|STORAGE|COPY_DST` buffer；跨帧改相机验证 4 桶参数更新且不被 pull-upload 覆盖 | 示例页（3 个固定视角切换）+ `packages/virtual-mesh/test/indirect.spec.ts`；`npx vitest run packages/virtual-mesh/test/indirect.spec.ts`；`grep -rn "queue.submit" packages/virtual-mesh/src` | `drawIndexedIndirect` 实际绘制；4 桶（`firstVertex` 0/512/1024/1536、`firstInstance=0`）参数每帧正确更新；跨帧回读/绘制结果与 CPU 参考一致（差异 0）；indirect buffer 被 pull-upload 覆盖次数 **0**；validation error 0 |
| **V5** | 多 pass 附件与格式（`r32uint` + `depth32float`） | View 主 pass 为 canvas 格式 + `depth24plus-stencil8`；Vis Buffer 需 `r32uint` + `depth32float` | 自定义 `ViewPassContributor` 创建离屏纹理（`RENDER_ATTACHMENT|STORAGE_BINDING|TEXTURE_BINDING`），`View.passes` 串联 ComputePass → Vis RenderPass → Shade | 示例页 `view.passes=['VirtualMeshCull','VirtualMeshVisibility','VirtualMeshShade']` + `packages/virtual-mesh/test/passes.spec.ts`；Chrome 159 打开示例页 | 3 类 pass 按序执行；Vis 纹理非空（采样/回读像素非 0）；canvas 输出非空；console / WebGPU validation error **0** |
| **V6** | limits / 特性透传 | `new WebGPU().init(options, descriptor)` 透传 `GPUDeviceDescriptor`；`getGPUDevice` 会剔除适配器不支持的 `requiredFeatures` 并 `console.error` | init 请求 `requiredLimits`（`maxStorageBufferBindingSize`/`maxBufferSize` 取 `min(adapter, 512MB)`），`timestamp-query` 仅在 `adapter.features.has` 时请求；日志记录适配器信息 | 示例页启动 + 日志断言；`packages/virtual-mesh/test/device.spec.ts` | 日志含 adapter vendor/arch 与 `device.limits`；不支持的 feature 不被请求；由 `getGPUDevice` 触发的 `console.error` 次数 **0**；validation error 0 |
| **V7** | readback（M2） | `WebGPU.readBuffer` 内部自建 commandEncoder 并 `queue.submit`（`WebGPU.ts` `readBuffer`）；`mapAsync` 异步 | M1 可选 `timestamp-query` 计时；M2 用同 device feedback ring `mapAsync` 或 `WebGPU.readBuffer`，对比 CPU 参考 | M1：示例页开启 `timestamp-query`（可用时）显示 GPU 帧时；M2：`packages/virtual-mesh/test/feedback.spec.ts`（#1059 新建） | 回读值与 CPU 参考一致（逐字节/容差 0）；feedback 回读不改变帧提交次数（按需呈现版本号不变时不重提）；异常路径（未映射/越界）有测试且不崩 |
| **V8** | Vite / Worker / 资产路径 | examples vite 的 `feng3dSourceResolve` 仅解析 `packages/<name>/src/index.ts` 存在的 `@feng3d/*`；worker 插件含 `shaderToString`；`?raw` WGSL 有支持 | M1 验证新包源码解析、示例页 200、`.vgm` fetch；M2 验证 `new Worker(new URL('./decode-worker.ts', import.meta.url), {type:'module'})` 在 dev/build 可用 | `npm run dev --workspace feng3d-examples` + 浏览器打开 `VirtualMeshPrototype.html`；`npm run build --workspace feng3d-examples`；M2 Worker 页 | dev 与 build 均 200；`.vgm` fetch 成功（字节数/头 magic `VGM3` 校验一致）；M2 Worker 构建产物存在且解码结果与主线程参考一致；console error 0 |
| **V9** | 纯数据 / computed 契合度 | R2 禁止模块级副作用（缓存 lazy-init）、R3 纯数据类禁 `new`、R4 响应式纪律、R6 strictNullChecks 25/25 | 新包按 `src/data` + `src/logic` 组织，接入仓库既有门禁；验证静止帧不重复提交 | `npm run lint:ci`；`npm run types:packages`；`node scripts/check-module-side-effects.mjs --strict`；`node scripts/check-imperative-construction.mjs`；示例页静止 2 s 观察 `WebGPU.submit` 次数 | lint 0 error / 0 warning；`types:packages` exit 0；新包在 side-effect/imperative-construction 基线中**新增违规 0**；无 reactive 对象导出/传参；静止帧 `Submit.version` 不变（不重复提交） |
| **V10** | 缩放常量（VM issue #9：按 100 m 世界调参破坏小尺寸物体） | VM 多处常量按 100 m 场景调优 | 同一模型 0.1× / 1× / 10× 三种尺度加载与同相机截图对比；检查 LOD 阈值按包围盒相对化 | 示例页尺度开关（0.1/1/10）× 3 视角截图；记录每尺度可见簇/三角形数；`packages/virtual-mesh/test/lod-scale.spec.ts` | 三尺度不崩、无 validation error；LOD 切层距离随包围盒相对化（0.1× 与 10× 均不出现全粗/全细或空洞）；3 尺度统计表齐全 |
| **V11** | 引擎核心无回归 | 新包不修改 `feng3d` 源码；示例页新增不进现有 e2e 基线；如必须改 `@feng3d/webgpu` 则最小化且有单测 | 运行既有仓库门禁与文档门禁；检查 git 状态无构建产物污染 | `npm run types:packages`；`npm run test:run`；`node scripts/check-docs-links.mjs`；`git status --porcelain` | `types:packages` exit 0；`test:run` 通过（第 1 轮基线：411 文件 / 4681 passed / 1 skipped，新增后只增不减）；docs 0 坏链；`git status` 无未跟踪构建产物/截图；`@feng3d/webgpu` 若改动含单测 |

### 2.6 工具链依赖与风险（对应 #1052 AC-5）

- **Node**：CI `NODE_VERSION: '22'`，npm workspaces + `package-lock.json`（`npm ci`；本机网络下官方源元数据慢，可用 `--registry=https://registry.npmmirror.com/ --replace-registry-host=always` 命令行镜像，不改仓库 `.npmrc`）。
- **C++20 + OpenMP**：`g++ -O3 -std=c++20 -fopenmp -Wall -Wextra tools/vgm-builder/main.cpp -o vgm-builder`（WSL2 Ubuntu 24.04 g++ 13.3 实测 9.9 s、0 warning）；**Windows 侧无 g++/cl/cmake/python** → C++/Python 工具链放 WSL2（或 CI 容器，M2 #1063）。
- **Python**：`tools/compress-textures.py` / `fetch_*.py` 需 Python 3 + `Pillow` + `pillow-avif-plugin` + `numpy`（WSL 当前未装，第 1 轮未跑 `pack:static`；M1 #1053 收尾 / M2 #1059–#1060 前补齐）；M1 gltf→vmesh2 转换脚本用 stdlib-only 重写。
- **网络/环境**：GitHub 直连 ~100 KB/s（克隆用 Gitee 镜像 + GitHub delta fetch）、Poly Haven ~115 KB/s；大资产（147 MB）不入库，由脚本按需生成。
- **上游风险**：VM 无 release/tag/npm 包、无测试/CI、3 天 68 次自动化提交 → 锁定 `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167`，后续 vendor 保持修改隔离并登记（#1057）；VM 已知 issue #7（移动端渲染一半三角形）、#8（游戏场景/性能）、#9（100 m 尺度常量）→ M1 处理尺度（V10），跨端/场景留 M2（#1061/#1063）。

---

## 3. M1 里程碑（离线资产 + 最小渲染闭环）

**时间盒**：第 1 轮准备已完成；M1 预计 3–4 个工作日（总冲刺 5–10 天，余量给 M2 启动）。**不包含**：HTTP Range/Worker 流式、Hi-Z 二阶段、逐三角形剔除、GTAO/体积光/后处理、多资产世界、编辑器集成、完整 PBR/贴图；单元测试与边缘情况覆盖留 M2 #1065。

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

## 5. 许可与合规（#1057，已落地）

> 本节由 #1057 更新为**已落地**状态；完整审计结论、文件归属映射与复检步骤见 [virtual-mesh-compliance.md](./virtual-mesh-compliance.md)，第三方声明见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。

- **许可基础**：feng3d 为 MIT、VM 为 Apache-2.0（非 copyleft，可并入）。仓库根已保留 [`LICENSE-APACHE-2.0`](../LICENSE-APACHE-2.0)（上游 `LICENSE` 全文，11,357 B，sha256 `c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4`）；根 [`LICENSE`](../LICENSE)（MIT）未改动。
- **第三方声明**：根 [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md) 已登记 `webgpu-virtual-mesh`（Apache-2.0）、来源 URL、锁定 commit `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167`、`ericflo/webgpu-virtual-mesh` contributors 署名、上游**无 NOTICE、源码无版权头**的事实、逐文件使用范围与修改说明、未复用范围、CC0 素材说明与工具链依赖。
- **已入库复用范围（10 文件）**：#1053 的 `tools/vgm-builder/` 5 个 C++ 源文件、`tools/vgm-offline/vgm-meta.mjs`（原样 vendor + 声明头）、`tools/vgm-offline/compress-textures.py` 与 `pack-static-min.mjs`（改写 + 声明头）；#1054 的 `packages/webgpu/test/fixtures/vm/cull_select.wgsl`、`hiz_build.wgsl`（原文测试 fixture + 声明头）。所有复用/改写/原文文件头均含来源 URL、commit、修改日期与 `THIRD_PARTY_NOTICES.md` 指针。
- **与本 §1 计划清单的差异**：R1–R6 已落地于仓库级 `tools/`（非 `packages/virtual-mesh/tools/`）；#1054 将 W9/W11 两份 WGSL 原文作为测试 fixture 入库（已按复用登记，不影响未来 TSL 重写）；R7–R11 尚未入库（归 #1055/#1056/M2 #1059），实际复用落地时按同一流程补登记，本任务不提前登记、不虚构已复制。
- **商标与命名规避**：VM 相关新增内容（源码/着色器/文档/示例/注释/截图标题）禁用词 0 命中，统一使用「虚拟几何 / micro-LOD / cluster DAG」等中性命名；可重复门禁为 `node scripts/check-license-compliance.mjs`（已挂 `prelint:ci`）。
- **素材**：仓库内无第三方素材文件；上游 demo 世界 CC0 素材未复用；#1053 本地冒烟所用的 Poly Haven `coastal_cliff_01`（CC0 1.0，<https://polyhaven.com/a/coastal_cliff_01>）不随仓库分发，credits 已记录在 `THIRD_PARTY_NOTICES.md` 与本文件对应说明。
- **复检命令**：`node scripts/check-license-compliance.mjs`、`node scripts/check-docs-links.mjs`、`npm run lint:ci`、`npm run release:dry-run -- --force --no-build`（期望输出与干净 clone 步骤见 [virtual-mesh-compliance.md](./virtual-mesh-compliance.md) §8）。
- **M2 遗留**：npm 发布包自动许可检查、全依赖许可清单化与发布前合规审计、上游 VM 许可/commit 变更跟踪 → **#1063**、**#1064**；完整单元测试/边缘覆盖 → **#1065**。
- 相关定位与优先级：[POSITIONING.md](./POSITIONING.md)、[ARCHITECTURE_V2.md](./ARCHITECTURE_V2.md)。

---

## 6. 第 1 轮实测记录（2026-12-16，可复现命令）

- **环境**：Windows 10 19045（i7-10700F 8c16t，48 GB，RTX 3070）；Windows Node 22.24.0 / npm 10.9.9；WSL2 Ubuntu 24.04.5（g++ 13.3.0、Node 22.24.0、Python 3.12.3）；Google Chrome 159.0.8154.60（headless）。
- **feng3d 构建/测试**：`npm ci`（npmmirror 镜像）41.5 s / 511 包；`npm run types:packages` 107 s exit 0（24 包 + webgpu-examples + feng3d-examples）；`npm run test:run` 84.7 s exit 0（411 文件 / 4681 passed / 1 skipped）；`npm run dev --workspace feng3d-examples -- --host 127.0.0.1` 673 ms 就绪，`/` 与 `/src/base/Container3DTest.html` 200；headless Chrome 159 + RTX 3070 实测 `navigator.gpu` 可用（adapter `nvidia/ampere`，limits 见 §2.5），`Container3DTest` 渲染成功（无 pageerror；仅 `/favicon.ico` 404 与 `powerPreference` ignored 提示）。
- **离线构建器**（WSL2 g++ 13.3.0）：编译 `g++ -O3 -std=c++20 -fopenmp -Wall -Wextra main.cpp -o vgm-builder` → 9.9 s / 0 warning / 302,304 B；生成实测：

| 输入 | 源三角形 | 耗时 | 簇 / LOD / 页 | 产物大小（B/源三角） | 备注 |
|---|---|---|---|---|---|
| `--preset small --res 64` | 49,152 | 0.38 s | 866 / 8 / 56 | 630,954 B（12.84） | 冒烟 |
| `--preset citadel --res 256` | 786,432 | 4.14 s | 14,115 / 12 / 767 | 9,727,599 B（9.28 MB，12.37） | — |
| `--preset citadel --res 512` | 3,145,728 | 15.61 s | 56,572 / 14 / 2,978 | 38,639,096 B（36.85 MB，12.28） | 与 VM README 基线一致 |
| `--preset citadel --res 1024` | **12,582,912**（6,291,458 顶点） | **72.76 s**（wall 72.97 s；重复 81.1 s） | 226,443 / **16 LOD** / 11,708（25,551 groups，25,139,295 DAG 三角形） | **154,191,370 B（147.05 MB，12.25）** | `/usr/bin/time -v`：User 427.72 s、System 2.91 s、CPU 591%、**峰值 RSS 1,469,536 KB ≈ 1.40 GB**；sha256 `a3c73822e15dce9cfe50b1545e038e4b7ba9b9c58dd76776cab2ab6d77ddd746`，两次逐字节一致；`VGM3/version 3` 头解析 `OK` |
| `--preset reliquary --res 512` | 262,144 | 1.48 s | 4,706 / 10 / 270 | 3,371,737 B（3.22 MB，12.86） | — |
| 公开 CC0：Poly Haven `coastal_cliff_01` → `.vmesh2` → `--vmesh2` | 461,824（238,686 顶点） | 下载 115.8 s + 转换 0.89 s + **vgm 2.35 s** | 8,666 / 12 / 520 | 6,443,911 B（**6.15 MB**，13.95） | 素材 CC0 1.0（未入库）；头解析 `OK` |

- **文档门禁**：`node scripts/check-docs-links.mjs` → 全仓 0 坏链；`node scripts/check-doc-status-labels.mjs` → 通过；`docs/` 商标自检 grep 0 命中。
- **仓库命令对照**（文档引用命令均与仓库实际脚本一致）：`npm run types:packages`、`npm run lint:ci`、`npm run test:run`、`npm run build:packages`、`npm run release:dry-run -- --force --no-build`、`node scripts/check-docs-links.mjs`、`node scripts/check-doc-status-labels.mjs`。

## 7. VM 对照与口径说明

- **逐文件/逐机制映射**：见 §1（复用 R1–R11、参考 F1–F8、重写/弃用 W1–W19；逐文件 §1.5，每行含完整 commit `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167` 与许可处理方式）与 §2.4（VM 架构约束 vs feng3d 约束 × 原型策略）、§2.5（V1–V11 验证矩阵）。
- **口径差异（不要把 VM 宣传数字当本项验收目标）**：
  - VM 的 **107.48M / 253.2M 三角形**是 5 个场景的**有效三角形总数**（DAG 源三角形，非每帧绘制量；单世界每帧实际可见约 1–6.16M，约 1–6%）；
  - VM 的 **787 FPS** 是 **GPU 耗时换算值**（1.270 ms/帧，1440×840，6 视角稳态平均，AMD Radeon 8060S / RDNA 3.5 / Vulkan RADV），**不是浏览器 rAF 实测**；609.8 GPU-FPS 为 active-flight 口径；
  - VM 几何池预算 36–56 MB（4 KB page arena；代码默认 `memoryBudgetMB: 24`，压力档 16/32/36 MB）；~3.6 GB 未压缩为估算值；5 个 demo 世界、demo 静态包约 275 MB；无 release/tag/npm 包、无测试/CI；
  - 我方本任务（#1052）为文档映射，不产生运行时性能数字；M1 #1053 的离线指标为**单资产**（10M+ 源三角形）；运行时 rAF / GPU timestamp / 显存分项 / 加载时延在 M1 #1055/#1056 按验收规范分列采集，不与 VM 数字直接混比。
- **M1 可做对照**：离线构建器同口径指标（`citadel --res 512` 与 VM README 基线一致、res1024 新档位、公开 CC0 模型）；VM 文件盘点/字节/行数与三类清单覆盖（78/78 文件，§1.4/§1.5）；许可事实；约束对照表与 V1–V11；`src/engine/shaders` **10 个 WGSL** 逐文件判定（W8–W17）。
- **留到 M2 的对照**：流式/Range 206/Worker/页淘汰/feedback 实现级映射与加载时延（#1059）、rANS4/VGS1/WMT1/WTX1 压缩与带宽（#1060）、Hi-Z 两阶段/逐三角形剔除/Visibility Buffer/tile 材质/阴影后处理与同视角画质（#1061）、编辑器（#1062）、跨 GPU/浏览器性能基准（#1063）、发布文档（#1064）、单元测试与边缘情况覆盖（#1065）。
