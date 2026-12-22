# 文档中心

> 状态：**现行**。全仓文档的**唯一导航与清单**——根 [README](../README.md) 只保留入口指针，不重复列。

## 一、目录按「生命周期」组织，不按「读者」

读者是**任务的属性**，不是文档的属性：本文档同一份 [ARCHITECTURE_V2.md](./ARCHITECTURE_V2.md) 就横跨三类读者
（决策者看 §1 战略、理解者看 §2 分层、执行者看 §3.1 规范表）。而**生命周期决定一致性机制**——谁能腐、
谁需要门禁、谁能归档——所以按它分：

| 位置 | 性质 | 一致性靠什么 |
|---|---|---|
| `docs/`（顶层） | **现行**：定位 / 架构 / 规范 / 流程 | 人工维护；可机械核对的断言配门禁 |
| [`docs/releases/`](./releases/) | **版本**：包的变更记录（发布时更新） | 与发布版本/commit 对齐；相对链接由 `check-docs-links.mjs` 守 |
| [`docs/migrations/`](./migrations/) | **过程**：迁移方案的执行记录，完成即归档 | 标注现状；完成后移入 `archive/` |
| [`docs/adr/`](./adr/) | **决策**：只增不改 | 天然稳定（决策不随代码变） |
| [`docs/archive/`](./archive/) | **废弃**：不再作为执行依据 | — |
| `packages/*/docs/`、`packages/*/README.md` | **包专属**：就近维护 | 同规则，按包自管 |

## 二、我是谁 → 读哪几份

### 我要评估「要不要用它 / 往哪走」

- [POSITIONING.md](./POSITIONING.md) — 为谁做、凭什么赢、**不做什么**（§5 是"不服务谁"，只读前半句等于没有定位）
- [ARCHITECTURE_V2.md](./ARCHITECTURE_V2.md) §1 — 三个必须赢的战场 + 三个主动放弃的
- [POSITIONING.md](./POSITIONING.md) §6 — 已排序的发展优先级
- [FRAMEWORK_DESIGN.md](../FRAMEWORK_DESIGN.md) — 目标架构（**注意它写的是目标态**，每章带现状标签）
- [PHYSICS_ENGINE_SELECTION.md](./PHYSICS_ENGINE_SELECTION.md) — 物理引擎选型的论据
- [DATA_STRUCTURE_SELECTION.md](./DATA_STRUCTURE_SELECTION.md) — 数据结构库选型（原生优先、例外条件、可重跑基准）
- [RESEARCH_VOXEL_PATHTRACING.md](./RESEARCH_VOXEL_PATHTRACING.md) — 体素 / 路径追踪预研与路线选择（issue #121）
- [BENCHMARK_BASELINE.md](./BENCHMARK_BASELINE.md) — 静态场景性能基线（三档规模）

### 我要读懂系统怎么运作

- [ARCHITECTURE_V2.md](./ARCHITECTURE_V2.md) §2.1 — 分层蓝图与依赖方向铁律
- [FRAMEWORK_DESIGN.md](../FRAMEWORK_DESIGN.md) — 纯数据驱动 + 响应式管线怎么运作
- [CODE_TAXONOMY.md](./CODE_TAXONOMY.md) — 三类模块的划分口径（纯函数层 / 逻辑层 / 数据→UI 层）
- [../packages/editor/docs/ARCHITECTURE.md](../packages/editor/docs/ARCHITECTURE.md) — 编辑器分层、插件三端与决策 D1–D16
- [../packages/editor/docs/PLUGINS.md](../packages/editor/docs/PLUGINS.md) — 插件清单与插槽
- [../packages/editor/docs/PLUGIN_TRIPLE_HALF.md](../packages/editor/docs/PLUGIN_TRIPLE_HALF.md) — 插件的三端形态与 cordis 硬约束
- [SKINNING.md](./SKINNING.md) — 蒙皮
- [ANIMATION_BLENDING.md](./ANIMATION_BLENDING.md) — 动画混合（多 clip 加权 / 遮罩 / nlerp 近似与欠账，issue #96 阶段 4）
- [FLOATING_ORIGIN.md](./FLOATING_ORIGIN.md) — 大坐标场景的精度方案（eye-relative / floating origin / F64 取舍与已知限制）
- [render-batching.md](./render-batching.md) — 渲染合批阶段 3：材质参数容差、候选集排序、统计与阶段 4 欠账（issue #128）
- [FOG_OF_WAR.md](./FOG_OF_WAR.md) — 战争迷雾核心（网格三态 / 射线可见性 / 阵营隔离，issue #119）
- [BEHAVIOR_TREE.md](./BEHAVIOR_TREE.md) — 行为树核心（节点类型 / 三态语义 / 断点续跑 / JSON 构建与编辑器预留，issue #49）
- [WATER_EFFECT.md](./WATER_EFFECT.md) — 水面效果（issue #47）：参数、波浪公式、阶段 1 限制与阶段 2 规划
- [GPU_VERTEX_PICKING.md](./GPU_VERTEX_PICKING.md) — 蒙皮 / 粒子等 GPU 顶点处理对象的拾取（issue #59 阶段 1）

### 我要改代码 / 跑门禁

- [../AGENTS.md](../AGENTS.md) — **开发规范的唯一权威**（改任何代码前先看它）
- [../packages/editor/AGENTS.md](../packages/editor/AGENTS.md) — 编辑器子包规范（含"改完跑哪个脚本"速查表）
- [docs/EDITOR_GATES.md](../packages/editor/docs/EDITOR_GATES.md) — 编辑器 39 条门禁/自检脚本全表
- [CI.md](./CI.md) — CI 门禁清单、每条的判据与已知缺口、发布流程
- [CODE_REVIEW.md](./CODE_REVIEW.md) — 两轴审查标准 + 坏味道基线（补 §15 元规则留下的主观判断区）
- [ISSUE_PRIORITY.md](./ISSUE_PRIORITY.md) — issue 定级的四档判据与流程
- [EDITOR_AI_BRIDGE.md](./EDITOR_AI_BRIDGE.md) — 编辑器 AI 桥接协议、方法表、AI 工作流建议
- [../packages/editor/docs/NODE_HOST.md](../packages/editor/docs/NODE_HOST.md) — 宿主进程通道
- [../packages/editor/docs/OBJECT_VIEW_CONFIG.md](../packages/editor/docs/OBJECT_VIEW_CONFIG.md) — 属性面板控件配置
- [EFFECT_INVENTORY.md](../EFFECT_INVENTORY.md) — effect 使用点盘点（**由 `check-effect-inventory.mjs` 校验**，标为 `[G]`）

### 我要了解某次迁移怎么做完的

见 [`docs/migrations/`](./migrations/)——这些是**执行记录**，完成后归档，不作为现行依据。

## 三、为什么有些文档不在 `docs/`

**位置本身就是功能**，移走会破坏东西（逐条实测过）：

| 文件 | 必须留在原地的理由 |
|---|---|
| `README.md` | GitHub 仓库入口约定；也是全仓文档索引的源头 |
| `AGENTS.md`（根 + `packages/editor/`） | **工具自动加载约定**——根 `AGENTS.md` 第 3 行写着"DSH 会自动加载本文件作为项目指令"。移走 = 规范不再自动生效 |
| `EFFECT_INVENTORY.md` | **是门禁的输入**：`scripts/check-effect-inventory.mjs:37` 硬编码读它，且文件内有生成标记块（`<!-- EFFECT_INVENTORY:START/END -->`） |
| `FRAMEWORK_DESIGN.md` | 被 20+ 处引用（含 `scripts/check-doc-status-labels.mjs:18` 的硬编码路径），移动成本 > 收益 |
| `packages/*/README.md` | npm 发布随包；GitHub 浏览包目录时展示 |
| `packages/*/docs/` | 包专属，就近维护（改这个包的人在包内工作） |

**所以"集中"是逻辑上的**：清单与导航集中在本文件；物理位置按**就近**与**功能**原则。

## 四、全仓共享文档清单

> 包专属文档（`packages/*/README.md`、`packages/*/docs/*.md`）**不在此逐个列**——
> 它们随包的增删而变（写了就会腐），且**就近可发现**：进包目录即见。

| 文档 | 读者 | 内容 |
|---|---|---|
| [../README.md](../README.md) | 决策者 | 项目入口：核心特性、架构图、包职责表、快速开始 |
| [../AGENTS.md](../AGENTS.md) | 执行者 | **开发规范唯一权威**：17 章，含 R1–R13 架构执行规范 |
| [../FRAMEWORK_DESIGN.md](../FRAMEWORK_DESIGN.md) | 理解者 | 目标架构设计（**每章带现状标签**，勿当作已完成） |
| [POSITIONING.md](./POSITIONING.md) | 决策者 | 定位、目标场景、竞争优势、非目标 |
| [ARCHITECTURE_V2.md](./ARCHITECTURE_V2.md) | 全部 | 分层蓝图；**§3.1 是 R1–R13 现状的唯一权威** |
| [CI.md](./CI.md) | 执行者 | CI 门禁、覆盖率、发布、已知缺口 |
| [CODE_REVIEW.md](./CODE_REVIEW.md) | 执行者 | 两轴审查 + 坏味道基线（主观判断区） |
| [CODE_TAXONOMY.md](./CODE_TAXONOMY.md) | 理解者/执行者 | 三类模块划分口径 + R13 清单 |
| [EVENT_HIERARCHY.md](./EVENT_HIERARCHY.md) | 理解者/执行者 | 对象树事件冒泡 / 广播：钩子注册表、现状绑定、语义与边界 |
| [ISSUE_PRIORITY.md](./ISSUE_PRIORITY.md) | 执行者 | issue 四档判据、定级流程、维护规则 |
| [EDITOR_AI_BRIDGE.md](./EDITOR_AI_BRIDGE.md) | 执行者 | 桥接协议、方法表、§13 AI 工作流建议 |
| [FENG3D_VIEWER.md](./FENG3D_VIEWER.md) | 执行者 | `<feng3d-viewer>` Web Component 用法、属性 / 事件表、`src` 来源与边界（issue #125） |
| [UNMIGRATED_FROM_SRC.md](./UNMIGRATED_FROM_SRC.md) | 执行者 | 已删除的根 `src/` 中「新架构无等价物」的能力：逐项现状、替代 / 追踪 issue、核对命令、重实现起点（issue #595） |
| [TASK_SCHEDULER.md](./TASK_SCHEDULER.md) | 执行者 | 分帧多任务调度：两种任务形态、预算语义、与 `View` 每帧更新对接、限制（issue #57 阶段 1） |
| [SKINNING.md](./SKINNING.md) | 理解者 | 蒙皮 |
| [ANIMATION_BLENDING.md](./ANIMATION_BLENDING.md) | 理解者/执行者 | 动画混合：API、可测语义、遮罩、nlerp 近似与阶段 5 欠账（issue #96 阶段 4） |
| [TOON_SHADING.md](./TOON_SHADING.md) | 理解者/执行者 | 卡通渲染用法、参数表、色阶算法与阶段 1 限制 |
| [TREE_GENERATOR.md](./TREE_GENERATOR.md) | 理解者/执行者 | 程序化树生成：参数、确定性、复杂度与阶段 2 边界 |
| [GPU_VERTEX_PICKING.md](./GPU_VERTEX_PICKING.md) | 理解者/执行者 | GPU 顶点处理对象（蒙皮 / 粒子）的拾取：API、方案比较、精度限制与阶段 2 |
| [PHYSICS_ENGINE_SELECTION.md](./PHYSICS_ENGINE_SELECTION.md) | 决策者 | 物理引擎选型 |
| [DATA_STRUCTURE_SELECTION.md](./DATA_STRUCTURE_SELECTION.md) | 决策者/执行者 | 数据结构库选型：各场景的硬需求、候选实测、不引入的默认立场与例外条件（issue #45） |
| [RESEARCH_VOXEL_PATHTRACING.md](./RESEARCH_VOXEL_PATHTRACING.md) | 决策者/执行者 | 体素 / 路径追踪预研：现状盘点、两条路线评估、推荐顺序与 CPU DDA 验证 |
| [BENCHMARK_BASELINE.md](./BENCHMARK_BASELINE.md) | 决策者 | 性能基线 |
| [virtual-mesh-prototype.md](./virtual-mesh-prototype.md) | 决策者/执行者 | 虚拟几何原型：VM 复用清单、架构映射、M1 里程碑与验收、许可与合规（§5，#1057 已落地） |
| [virtual-mesh-offline-pipeline.md](./virtual-mesh-offline-pipeline.md) | 执行者 | 虚拟几何离线资产管线（#1053）：vgm-builder 编译与 10M+ 构建、VGS1/VMS1/WMT1/WTX1 最小打包、解析校验、VM 同口径对照与许可合规 |
| [virtual-mesh-codec.md](./virtual-mesh-codec.md) | 执行者/审核者 | 虚拟几何 VGC1 压缩分片容器与编解码契约（#1060 Phase A + Phase B v1.1 VMR3 元数据熵压缩）：格式规范/对齐/校验/版本/错误处理、VGS1+rANS 页记录与 VMT3/RAW/VMR3 元数据、与 #1059 的 Range/页缓存分片契约、离线编码器/运行时解码 API、压缩率与解码耗时量化、AC 闭合与 M2 后续拆分 |
| [virtual-mesh-world.md](./virtual-mesh-world.md) | 执行者/审核者 | 虚拟几何 PBR 贴图压缩与多资产世界包（#1060 Phase B）：VTC1 贴图容器（BC1/BC5/BC4x3/RAW + CPU 解码/BC1 直传）、VWP1 世界包（内嵌 VGC1 + VTC1 + 材质/实例/manifest + Range/静态回退）、`VirtualMeshWorldDemo` 示例页与 headless 验收、VMR3 元数据收益、量化基准、VM WTX1/WMT1 对照与 AC 闭合（Phase B 部分） |
| [virtual-mesh-streaming.md](./virtual-mesh-streaming.md) | 执行者/审核者 | 虚拟几何流式加载与页缓存（#1059 Phase A）：HTTP Range 206 分片引导/切片与服务端要求、Worker 解码池、GPU 页池/LRU 淘汰/feedback ring 反馈、页级 DAG 驻留、静态回退、可重复 demo/28 项验收与量化数据、AC 闭合、VM 参考对照与 Phase B 映射 |
| [virtual-mesh-parity-render.md](./virtual-mesh-parity-render.md) | 执行者/审核者/决策者 | 虚拟几何核心冲刺 A（#1061）：GTAO（2-pass 半分辨率 AO + 双边去噪）、阴影 2048² 默认/1024² 回退、真实照片级 PBR 素材（CC-BY-4.0）与 AVIF 运行时加载/默认/回退、128 与 10M+ 量化数据、更新后的 VM 对比表、验收入口与剩余项映射 |
| [virtual-mesh-webgpu-spike.md](./virtual-mesh-webgpu-spike.md) | 理解者/执行者 | #1054 @feng3d/webgpu 能力适配 spike：动态 storage ≤8 / indirect draw / indirect compute / 生命周期 / 单 submit / timestamp 结论与 #1055 约束 |
| [virtual-mesh-compliance.md](./virtual-mesh-compliance.md) | 决策者/执行者/审核者 | #1057 许可与合规说明：Apache-2.0 义务履行、逐文件归属与许可映射、商标/本地路径/资产检查、审计缺口修复与复检步骤 |
| [virtual-mesh-runtime.md](./virtual-mesh-runtime.md) | 执行者 | 虚拟几何运行时最小闭环（#1055）：`@feng3d/virtual-mesh` 结构/缓冲布局/选层公式与父子互斥/AC-1..AC-6 实测数据/VM 对照与许可合规 |
| [virtual-mesh-editor.md](./virtual-mesh-editor.md) | 执行者/审核者 | 虚拟几何编辑器集成（#1062 Phase A + Phase B + Phase C）：`VirtualMeshAsset`/`VirtualMeshRenderer` 纯数据与回退网格、导入导出校验 CLI、编辑器面板与预览控制器、场景保存加载往返、回退语义、Phase A 51 项验收；Phase B 主视口虚拟几何 pass/等价相机变换/多组件/拾取、项目导入 UI/引用解析/缩略图、检查器专属资产控件、宿主 `/virtual-mesh/*` Range 206、Pages Range 实测、57 项 headless 验收与截图数据；Phase C 主视口共享场景深度/场景光照/阴影统一、多组件共享资产实例缓存与引用计数、资源浏览器缩略图网格/右键导入/assetId 间接引用、主视口异步 GPU 统计回读与 HUD、预览设备统一、25 条新单测与 48 项 headless 验收/截图数据、剩余项与关闭口径 |
| [virtual-mesh-benchmarks.md](./virtual-mesh-benchmarks.md) | 执行者/审核者 | 虚拟几何示例页与量化指标（#1056）：`VirtualMeshMetricsDemo` 能力、`scripts/bench-virtual-mesh.mjs` 采集口径、加载/帧时/显存/簇与 LOD 数据表、VM 口径对照与复现步骤 |
| [virtual-mesh-tests.md](./virtual-mesh-tests.md) | 执行者/审核者 | 虚拟几何单元测试与边缘覆盖（#1065 Phase A + 合并 #1060 Phase A VGC1 13 条 + #1059 Phase A 流式 8 文件 36 条）：17 个常规测试文件 / 105 条用例（另 1 个默认 skip 基准 spec）清单、确定性夹具与 manifest、离线 DAG 不变量校验器与变异测试、流式/Range/Worker/页池/反馈/DAG/解包测试、边界用例与覆盖缺口、CI 接入与 #1063 分工 |
| [virtual-mesh-sprint-report.md](./virtual-mesh-sprint-report.md) | 决策者/审核者/执行者 | 虚拟几何原型冲刺阶段报告（#1058）：①–⑥ 结果整合、demo 复现步骤、量化结果、冲刺目标自评/AC 闭合、独立 VM 总体对照（含 #1075 同资源同相机 1:1）、风险、遗留→M2 映射与「继续」阶段结论 |
| [virtual-mesh-same-asset.md](./virtual-mesh-same-asset.md) | 执行者/审核者 | 虚拟几何同资产同相机 1:1 对比（#1075）：VM Studio `basalt_citadel`/`obsidian_reliquary` ↔ feng3d `citadel_512`/`reliquary_1536` + A2 `citadel_1024` 本地最小静态包；官方 4+2 Studio 视角、资产对齐、并排截图、指标 JSON/CSV、复现与 #1056 口径关系；**§6.3 同材质同颜色对比（VM Studio PBR 公平对比模式，旧「只比较几何/不比较颜色」口径已作废）** |
| [virtual-mesh-ci-matrix.md](./virtual-mesh-ci-matrix.md) | 执行者/审核者 | 虚拟几何 M2 工程化（#1063 Phase A）：跨 GPU/浏览器/Windows D3D12 验证矩阵、e2e 视觉基线（3 页 + 阈值/golden 门禁）、CI 离线资产构建/打包/验证链路、基准/阈值门禁衔接与 Phase B 映射 |
| [virtual-mesh-benchmark-thresholds.md](./virtual-mesh-benchmark-thresholds.md) | 执行者/审核者 | 虚拟几何 M2 轻量性能基准（`bench-virtual-mesh-m2.mjs`）协议、参考读数、22 项环境相关回归阈值与硬门禁、比较脚本与口径限制（不把 VM 数字当阈值） |
| [virtual-mesh-user-guide.md](./virtual-mesh-user-guide.md) | 使用者/接入者 | 虚拟几何用户指南与文档索引（#1064 Phase A）：安装/接入/资产构建/运行示例与编辑器/流式/画质调试开关/FAQ；全部 `virtual-mesh-*` 文档入口与单一事实源说明 |
| [virtual-mesh-migration.md](./virtual-mesh-migration.md) | 迁移者/维护者 | 虚拟几何迁移与回退说明（#1064 Phase A）：特性开关默认值与关闭方式、从传统网格/旧示例迁移、回退路径矩阵、本批复跑+历史验收证据、编辑器只读/宿主限制、兼容矩阵 |
| [virtual-mesh-release.md](./virtual-mesh-release.md) | 维护者/审核者 | 虚拟几何发布与文档站点（#1064 Phase A + Phase B 文档站就绪，发布就绪、未实际发布）：包内容/打包安装验证与版本策略/发布清单、示例与文档站点核验+Pages Range 206 实测+链接表、已知限制与 Phase B/C 路线、AC 状态与证据 |
| [virtual-mesh-docs-site.md](./virtual-mesh-docs-site.md) | 维护者/审核者/执行者 | 虚拟几何文档站（#1064 Phase B）：docsify 源 `docs-site/` 结构、与 `docs/` 单一来源同步与链接重写规则、构建/本地预览/静态+headless+示例链接校验命令与结果、截图/示例链接核对表、CI 接入（不部署/不发布）与授权后发布/部署步骤 |
| [gltf-import.md](./gltf-import.md) | 使用者/执行者/决策者 | 通用场景导入 Phase 1（#1059/#1060）：glTF/GLB + KTX2/Basis 直渲、glTF→VM 转换工具、16/32/64 KiB 页大小、示例页 `VirtualMeshImportDemo`、能力/限制、实测证据与后续 3D Tiles/3DGS/点云/USD 路线图 |
| [releases/virtual-mesh-changelog.md](./releases/virtual-mesh-changelog.md) | 维护者/使用者 | 虚拟几何变更记录：M1 0.1.0（未发布）+ M2 Phase A 未发布变更（按 PR/commit/特性/已知限制/Phase B 计划） |
| [../EFFECT_INVENTORY.md](../EFFECT_INVENTORY.md) | 执行者 | effect 盘点（**半生成**，见 §三） |
| [../packages/editor/AGENTS.md](../packages/editor/AGENTS.md) | 执行者 | 编辑器子包规范 |
| [../packages/editor/docs/](../packages/editor/docs/) | 理解者/执行者 | 编辑器专属：架构、插件、宿主、门禁全表 |

## 五、新增文档时

1. **先判断它属于哪一层**（见 §一）——现行 / 过程 / 决策 / 废弃，决定它放哪、以及一致性靠什么；
2. **头部写状态行**：`> 状态：**现行**。…`（本仓惯例，已有先例：本文档、POSITIONING、ISSUE_PRIORITY）；
3. **登记进 §四**（如果它是全仓共享文档）；
4. **说得出它的一致性机制**：能生成就别手写；能机检就配门禁；会过期的细节只写指针。
   ——说不出机制的，按根 `AGENTS.md` §15 只算建议，不算规范。

## 依据

- 文档分层与一致性机制：根 [AGENTS.md](../AGENTS.md) §15 元规则（每条规范必须有机器执行者）+ §15.1（主观判断区）
- 文档链接与 workflow 行号引用由门禁守：`scripts/check-docs-links.mjs`、`scripts/check-doc-workflow-refs.mjs`
