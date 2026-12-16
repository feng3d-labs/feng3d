# 虚拟几何原型：VM 复用清单、架构映射与 M1 里程碑

> 状态：**计划**（原型冲刺第 1 轮产出；M1 尚未实现）。本轮只完成设计与环境/离线工具验证，代码落在 `feat/virtual-mesh-prototype` 分支。

## 0. 背景与基线

- 目标：把 [ericflo/webgpu-virtual-mesh](https://github.com/ericflo/webgpu-virtual-mesh)（Apache-2.0，简称 VM）的虚拟几何能力（水密簇 DAG、VMZ8 压缩、GPU cull/Visibility Buffer/流式）**按 feng3d 的架构**做成可运行原型：WebGPU（`@feng3d/webgpu` 独占 device、单一 `submit()`、按需呈现）、纯数据 + `Logic` + `computed`、TSL 着色、`View.passes` 编排与 @feng3d/assets。
- feng3d 基线：`master` @ `4ddb05a3`（2026-12-11），仍是 **WebGPU-only**（见 [ARCHITECTURE_V2.md](./ARCHITECTURE_V2.md) §2.4），MIT。
- VM 基线：`main` @ `563e2b04`（2026-12-05），Apache-2.0（标准 `LICENSE`，无 NOTICE，源码无版权头）。
- **许可与来源说明**：本文档仅引用/描述 webgpu-virtual-mesh（Apache-2.0，锁定 commit `563e2b04`）的架构、格式与实测数据，**未拷贝其代码、着色器或工具**；后续实际复用/改写代码时的 Apache-2.0 义务见 §5（对应 #1057）。
- 评估前置报告（只读调研，非本仓）：`D:\orca\projects\ops\reports\webgpu-virtual-mesh-feng3d-eval.md`；完整方案（本文件的展开版）：`D:\orca\projects\ops\reports\feng3d-vm-prototype-plan.md`。
- 本轮实测：WSL2 Ubuntu 24.04 的 g++ 13.3 可在 9.9 s 内编译 VM 的 `tools/vgm-builder`；`--preset citadel --res 512`（3,145,728 源三角形）15.6 s 产出 36.85 MB `.vgm`（56,572 簇 / 14 级 LOD / 2,978 页）。本机详情与日志见 `D:\orca\projects\ops\reports\feng3d-vm-sprint-round1.md`。
- 10M+ 资产（#1053 证据）：`--preset citadel --res 1024`（12,582,912 源三角形）72.8 s 产出 147.05 MB `.vgm`（226,443 簇 / 16 级 LOD / 11,708 页 / 25,551 groups，峰值内存 1.40 GB / 591% CPU，两次构建 sha256 一致 `a3c73822…`）；公开 CC0 模型 Poly Haven `coastal_cliff_01`（461,824 源三角形）2.35 s 产出 6.15 MB `.vgm`（8,666 簇 / 12 级 LOD / 520 页）。

### 0.1 对应 issue（任务入口）

- **M1（milestone #10）**：#1052 文档/复用清单（本文档）、#1053 离线资产、#1054 @feng3d/webgpu 能力适配、#1055 运行时最小闭环、#1056 示例页与指标、#1057 许可与合规、#1058 冲刺验收与阶段报告。本轮（第 1 轮）环境/离线构建验证对应 **#1052 + #1053**，许可方案对应 **#1057**。
- **M2（milestone #11）**：#1059 流式加载与页缓存、#1060 编码/压缩优化、#1061 画质进阶（Hi-Z/Visibility Buffer/材质）、#1062 编辑器集成、#1063 工程化（测试/CI/跨平台/基准）、#1064 发布与文档。本文档中标为「M2」的条目归入对应 issue，不占 M1 范围。

## 1. VM → feng3d 复用清单

判定口径：**复用** = 基本原样（保留 Apache-2.0 声明与修改说明）；**改写** = 算法/思路保留、按 feng3d 架构（TSL/纯数据/统一 device）重写；**弃用** = 不进代码库，仅参考。

### 1.1 离线工具链

| VM 文件 | 决策 | 说明 |
|---|---|---|
| `tools/vgm-builder/`（`main.cpp`、`vgm_format.hpp`、`meshlet_partition.hpp`、`cluster_dag.hpp`、`mesh_gen.hpp`） | 复用 | C++20+OpenMP 切簇/DAG/QEM-FEM/VMZ8 编码；含 `--preset citadel/reliquary/small`、`--input OBJ`、`--vmesh2` |
| `tools/vgm-meta.mjs` | 复用 | `.vgm` → `VMT3` 元数据（group 去重、Hilbert 页映射、codebook） |
| `tools/pack-static.mjs` | 改写（M2） | 3D-Hilbert 页重排 + rANS4/Order-1 `VGS1`/`VMS1` + `WMT1`；去掉供应商部署耦合与 `/report/` |
| `tools/compress-textures.py` | 参考/改写（M2） | AVIF 4:4:4 PBR 贴图压缩；依赖 Python+Pillow+pillow-avif-plugin；feng3d 侧另行评估纹理管线 |
| `tools/fetch_*.py` | 参考 | ThreeDScans/Poly Haven CC0 素材抓取（网络慢，不进 CI） |
| `tools/static-server.mjs` | 参考（M2） | HTTP Range 206 静态服务器；M2 验证 Range 流式时参考 |
| `tools/deploy-static.mjs`、`src/world/*`、`src/demo/*`、`report/`、`bench/*` | 弃用/参考 | 供应商部署、VM 场景/UI/报告、基准套件；指标口径可借鉴 |

### 1.2 运行时引擎（`src/engine/`，29 文件 / 747 KB / 18,871 行）

| VM 文件 | 决策 | 说明 |
|---|---|---|
| `vgm-format.ts`、`meshlet-decoder.ts` | 复用 | 解析 `.vgm` v3、VMZ8 解码 |
| `vgs-codec.ts`、`static-range-source.ts`、`decode-pool.ts`、`decode-worker.ts`、`streaming-manager.ts`、`multi-stream.ts`、`dag-residency.ts`、`feedback.ts` | 改写（M2） | 流式/Worker/Range/反馈环/DAG 驻留；M1 不启用，M2 接入统一 device 与 feng3d 资产/响应式数据 |
| `gpu-pool.ts`、`shared-pool.ts` | 改写 | 4 KB 粒度页池/跨资产 arena；接受注入的 `GPUDevice`，纳入 `@feng3d/webgpu` 资源生命周期；M1 用单资产简化版 |
| `renderer.ts`（69.9 KB）、`scene-renderer.ts`（144.2 KB） | 弃用/重写（参考） | 自建 device/context/`queue.submit`/rAF 循环与整套 WGSL PBR/阴影/GTAO/后处理/天空/水体 — 与 feng3d 冲突；只参考 pass 顺序、Hi-Z 与计时口径 |
| `postprocess.ts`、`math.ts`、`world-lighting.ts`、`scene-types.ts` | 弃用/参考 | 后处理与数学改用 feng3d 后处理路线、`@feng3d/math`、feng3d Camera/Light；场景类型改为纯数据接口 |

### 1.3 WGSL（`src/engine/shaders`，9 文件 155 KB）

| WGSL | 决策 | 说明 |
|---|---|---|
| `virtual_mesh_scene.wgsl` 的 cull / vis 光栅 / tile 分类部分 | 改写 | 算法迁移到 TSL（M1 做 cull + 最小着色；M2 做 tile 延迟材质）；floor/sky/材质 hook 部分弃用（改用 feng3d 场景/材质/TSL） |
| `cull_select.wgsl`、`hiz_build.wgsl`、`vis_tri_cull.wgsl`、`vis_classify.wgsl` | 参考/改写 | 选层、Hi-Z、逐三角形剔除、tile 分类；M1 只做簇级选层/视锥/法线锥，其余 M2 |
| `render_mesh.wgsl`、`gtao.wgsl`、`volumetric_light.wgsl`、`postprocess.wgsl`、`default_scene_hooks.wgsl`、`src/world/shaders/*_hooks.wgsl` | 弃用 | VM 自带材质/后处理/编译期 WGSL 拼接 hook；feng3d 走 TSL + 材质体系 |

## 2. 架构映射（feng3d 的骨架）

| 维度 | VM | feng3d 约束 | 原型做法 |
|---|---|---|---|
| GPUDevice | 自建 adapter/device/canvas | `@feng3d/webgpu` 独占 device（`new WebGPU().init(options, descriptor)`） | VM 代码改为接收注入的 `GPUDevice`；新包内禁止 `requestDevice` / `getContext('webgpu')` |
| 提交 | 每帧自建 encoder + `queue.submit` | `WebGPU.submit(submit)` 唯一入口；`Submit.version` 按需呈现 | 每帧编码拆成 `ComputePass` / `RenderPass` 数据进入 `View.submit`；新包内禁止 `queue.submit` |
| 呈现 | 连续 rAF 循环 | `ticker.onframe(() => webgpu.submit(viewLogic.submit))`，数据不变不提交 | 响应式帧驱动（相机/动画/流式状态变化才递增） |
| 渲染编排 | `renderFrame` 内置 7 pass | `View.passes` 名序列 + `registerViewPassContributor({ name, stage, build }): PassEncoder[]`（可含 `ComputePass`） | 注册 `VirtualMeshCull`（beforeMain，compute）/ `VirtualMeshVisibility`（离屏 `r32uint`+`depth32float` RenderPass）/ `VirtualMeshShade`（afterMain，TSL 着色到 canvas 或离屏合成） |
| 数据模型 | TS 接口 + 类实例 | 纯 JSON + `__type__`、`logic()`、`computed`、数据只读 | 新包 `src/data` 纯数据接口（资产/实例/场景），`src/logic` 派生资源；相机/实例来自 feng3d 场景数据 |
| 材质/光照/阴影 | 自带 WGSL PBR/阴影/GTAO/后处理 + hooks | TSL 单源（[AGENTS.md](../AGENTS.md) §9）+ StandardMaterial 等 | M1 用 feng3d 材质/TSL 最小着色（虚拟几何只替换几何来源）；不复用 VM 材质/光照 WGSL |
| 着色器 | 手写 WGSL + `?raw` + 字符串 hooks | 新着色器 TSL；WGSL `?raw` 仅 webgpu 示例过渡 | 新 compute/渲染走 TSL；VM WGSL 只作算法参考，过渡期如直接使用必须带 Apache 声明并列为 M2 迁移项 |
| 资产/流式 | `static-assets/` + Range + 12 Worker | `@feng3d/assets` + 静态 loader | M1 整包 `fetch .vgm`；M2 把 `VGS1`/`WMT1` 包装为 Asset（或新包自管）并接入 Worker/Range 206 |
| 资源生命周期 | 自建 destroy | `@feng3d/webgpu` 身份缓存 + deferred release | 新包 GPU 资源由数据对象持有并随其释放；不建第二套缓存 |

### 2.1 包位置与依赖

- 新增 `packages/virtual-mesh`（`@feng3d/virtual-mesh`，Layer 4 领域模块，可选包）：依赖 `feng3d` / `@feng3d/webgpu` / `@feng3d/tsl` / `@feng3d/math`，**不修改 `feng3d` 核心渲染链**。
- 满足 [AGENTS.md](../AGENTS.md) §15：R1 依赖方向、R2 零模块级副作用（缓存 lazy-init）、R3 纯数据声明式、R6 strictNullChecks。
- 示例：在 `packages/feng3d/examples` 增加虚拟几何示例页（或新包自带示例），由示例注册 pass 贡献者并声明 `View.passes`。
- `@feng3d/webgpu` 允许一处向后兼容扩展：`ComputeObject` 支持**间接 dispatch**（M1 固定 `dispatchWorkgroups` 不需要；M2 两阶段 Hi-Z 需要）。

### 2.2 待验证技术点（M1 第 1 天）

1. 单 bind group **≤8 storage buffer**（WebGPU 1.0 Core 限制）与 `wgsl_reflect` 对 VM WGSL（`var<storage, read_write>`、storage texture `r32uint`、atomic、uniform 切片）的反射兼容性。
2. 自定义 `ViewPassContributor` 产出 `ComputePass` 与多附件离屏 `RenderPass`（`r32uint` + `depth32float`），经 `View.passes` 串联，0 validation error。
3. `DrawIndexedIndirect` 的动态参数 buffer 生命周期（compute 写入的 indirect buffer 不被 feng3d 的 pull 上传覆盖）。
4. `WebGPU.init(options, descriptor)` 透传 `requiredLimits`（`maxStorageBufferBindingSize` / `maxBufferSize` 取 `min(adapter, 512 MB)`）与可选 `timestamp-query`（`getGPUDevice` 会剔除不支持特性）。
5. 按需呈现：静止帧不重复提交；流式/反馈（M2）通过响应式数据触发提交；`WebGPU.readBuffer` 内部自建 encoder 并 `queue.submit`，M2 的 feedback 回读需专门设计。
6. 尺度常量（VM issue #9：100 m 世界调参破坏小尺寸物体）：M1 用 0.1×/1×/10× 尺度验证并记录。

## 3. M1 里程碑（离线资产 + 最小渲染闭环）

**时间盒**：本轮准备已完成；M1 预计 3–4 个工作日（总冲刺 5–10 天，余量给 M2 启动）。**不包含**：HTTP Range/Worker 流式、Hi-Z 二阶段、逐三角形剔除、GTAO/体积光/后处理、多资产世界、编辑器集成、完整 PBR/贴图。

| 步骤 | issue | 内容 | 产出/验收 |
|---|---|---|---|
| M1.1 骨架（0.5 天） | #1054 | `packages/virtual-mesh`（data/logic/format/pass/shaders-tsl/test + package.json + tsconfig strict）、示例入口 | 空壳示例页可打开，WebGPU 初始化成功 |
| M1.2 离线资产（0.5 天） | #1053 | vendor `vgm-builder` + 构建脚本；生成小测试资产（建议 `citadel --res 128`，约 196,608 源三角形）与 10M+ 源三角形资产（`citadel --res 1024`，12,582,912 源三角形） | 一条命令生成 `.vgm`（记录耗时/大小/峰值内存/sha256）；大资产脚本生成、不入库 |
| M1.3 格式/解码（0.5–1 天） | #1053 / #1055 | 移植 `vgm-format.ts` + `meshlet-decoder.ts`，vitest 单测（头字段、页数/簇数、全页解码顶点/三角形/包围盒） | 解码正确、无 NaN/越界、strict 通过 |
| M1.4 页池/GPU 资源（0.5 天） | #1054 / #1055 | 单资产 `GpuPagePool`（一次上传全部页）+ `pageTable` / `clusterMeta` / `instances` buffer；bit-packed 顶点布局 | 显存字节可统计并显示在 HUD |
| M1.5 compute 选层/剔除（1 天） | #1055 | 簇级：groupReady、屏幕误差阈值（父错误 > τ、自身错误 ≤ τ 或子组不可用）、视锥、法线锥背面剔除；原子计数写 4 个 `firstVertex` 桶（0/512/1024/1536，`firstInstance=0`）的 `DrawIndexedIndirect` 参数 | CPU 参考校验；HUD 显示总簇/选中簇/剔除率/桶计数 |
| M1.6 间接绘制 + 接入（0.5–1 天） | #1054 / #1055 | `VirtualMeshCull`（compute）+ `VirtualMeshShade`（间接绘制、按桶位解包顶点）+ feng3d 材质/TSL 最小着色；单 submit | Chrome/Edge 0 validation/console error；远近 LOD 切换无裂缝/跳变；静止帧不重复提交 |
| M1.7 示例/指标/文档（0.5 天） | #1056 / #1057 | 示例页（Orbit 相机、调试视图可选）、HUD（CPU/GPU 帧时、显存 MB、加载+解码 ms、簇/三角形数）、README 与许可声明 | 3 个固定视角数字留存；`types:packages` / 新包 vitest / `lint:ci` / `check-docs-links.mjs` 通过 |

**M1 验收**：示例页在目标 WebGPU 浏览器打开、0 validation/console error；单静态模型（≥196,608 源三角形）完整走通「`.vgm` 解码 → 页池上传 → compute 选层/剔除 → indirect draw → feng3d 材质/TSL 着色」；CPU 参考校验选层公式；记录加载/解码耗时、显存、3 视角 CPU/GPU 帧时与可见簇/三角形数；许可声明齐全（Apache-2.0 副本 + `THIRD_PARTY_NOTICES.md` + 修改文件头）；不改 `feng3d` 核心渲染链。

## 4. 后续里程碑（摘要）

- **M2（流式/遮挡剔除，约 3–5 天）**：`pack-static.mjs`（VGS1/WMT1/WTX1）+ Worker 解码池 + HTTP Range 206 + `StreamingManager`/DAG residency/feedback（#1059）；rANS/VMZ8 压缩与页打包优化（#1060）；Hi-Z 二阶段、逐三角形剔除/tile 分类与材质解析、阴影/后处理统一、小物体精度与移动端兼容（#1061）；多资产/实例；编辑器集成（#1062）；单测/e2e/CI/跨平台/基准（#1063）；发布与文档（#1064）。
- **M3（产品化预研，约 3–5 天）**：TSL 全量替换过渡 WGSL；材质/阴影/后处理接 feng3d；编辑器纯数据包装；跨浏览器/性能与回归测试；决定独立可选包还是进核心（并入 #1062–#1064）。

## 5. 许可与合规计划

- feng3d 为 MIT、VM 为 Apache-2.0（非 copyleft，可并入）：保留 Apache-2.0 许可证副本（VM 原 `LICENSE` 全文，11,357 B）；修改过的文件头加显著修改声明（含来源 URL、commit、修改日期与 `THIRD_PARTY_NOTICES.md` 指针）；保留署名与来源，记录 VM **无 NOTICE、源码无版权头**的事实。
- 根仓库新增 `THIRD_PARTY_NOTICES.md`（或先放在新包并同步根目录），汇总第三方组件、版本/commit、许可证、修改说明；沿用 VM 的商标自检口径（禁用 `nanite`/`unreal engine`/`ue5` 字样）。
- 如复用 Poly Haven（CC0 1.0）或 ThreeDScans（Public Domain/CC0）素材，保留 credits；M1 只用内置程序化预设或单个小型 CC0 模型并登记。
- 只在 `feat/virtual-mesh-prototype` 分支提交，不改 master、不 force push；是否推进 PR 按后续评审决定。
- 相关定位与优先级：[POSITIONING.md](./POSITIONING.md)、[ARCHITECTURE_V2.md](./ARCHITECTURE_V2.md)。
