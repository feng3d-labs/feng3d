# 虚拟几何原型冲刺阶段报告（M1 #1058）：①–⑥ 结果整合、验收自评与 webgpu-virtual-mesh 总体对照

> 状态：**现行**（阶段报告，2026-12-17；对应 M1 issue [#1058](https://github.com/feng3d-labs/feng3d/issues/1058)，里程碑 #10）。本报告整合 ①–⑥（#1052–#1057）产出，给出 demo 复现步骤、量化结果、冲刺目标逐项自评、独立「与 webgpu-virtual-mesh 对照」章节（含 **#1075 同资源同相机 1:1 对比**）、风险、遗留问题→M2 映射与阶段结论。**#1075 已合并入 master（PR #1079，mergeCommit `5191f695bf305838b464774b33007eb9f327610d`；#1075 已关闭；线上预览补验通过），本报告已回填 §6.4.3 的真实 1:1 结果**；完整 5 世界同场景（107.48M/253.2M）仍留 M2 #1059/#1060/#1061/#1063。

- 关联 issue：[#1058](https://github.com/feng3d-labs/feng3d/issues/1058)（M1 冲刺验收与阶段报告）；整合 #1052–#1057；并行补充项 [#1075](https://github.com/feng3d-labs/feng3d/issues/1075)（已合并）；M2 映射 #1059–#1065；预览修复 [#1076](https://github.com/feng3d-labs/feng3d/issues/1076)（PR #1078 已合并）。
- 基准分支 / 合并基线：`origin/master` = `5191f695bf305838b464774b33007eb9f327610d`（#1079 / #1075 合并后；本报告分支 `feat/virtual-mesh-sprint-report` 已合并该 master，见 §11.2）。
- 参考项目：[ericflo/webgpu-virtual-mesh](https://github.com/ericflo/webgpu-virtual-mesh)（Apache-2.0，锁定参考 commit `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167`，2026-12-05；简称 VM）；在线示例 <https://webgpu-virtual-mesh.neuralcolumn.com/>（#1056 截图日期 2026-12-16；#1075 A1 采集访问时间 2026-12-17 00:47:06 Asia/Shanghai）。
- 验收规范：外部标准《feng3d 虚拟几何原型（M1）任务验收规范与 PR 验收模板》（v1.0，2026-12-16）；相关计划：[virtual-mesh-prototype.md](./virtual-mesh-prototype.md)、[virtual-mesh-same-asset.md](./virtual-mesh-same-asset.md)（#1075 同资源同相机 1:1）。
- 阶段报告原始数据与截图：本报告 §3–§5；截图/数据证据在 `pr-screenshots` 分支 `1058/`（commit-pinned raw 链接见 §12.2）与 `1075/`（#1075 同资产 1:1 并排图/日志，commit `cdcdae2c…`）、`1079/`（线上预览补验证据，commit `df808f73…`）；①–⑥ 既有证据在 `pr-screenshots` 分支 `1052/`、`1054/`、`1055/`、`1056/`、`1057/`。

## 报告目录

1. [摘要与阶段结论](#1-摘要与阶段结论)
2. [①–⑥ 交付物汇总与可点击引用](#2-–-交付物汇总与可点击引用)
3. [冲刺目标逐项自评与验收闭合](#3-冲刺目标逐项自评与验收闭合)
4. [Demo 复现步骤（干净 clone 可照做）](#4-demo-复现步骤干净-clone-可照做)
5. [量化结果表（环境与口径）](#5-量化结果表环境与口径)
6. [与 webgpu-virtual-mesh 对照](#6-与-webgpu-virtual-mesh-对照)
7. [风险与已知限制](#7-风险与已知限制)
8. [遗留问题清单（→ M2 #1059–#1065）](#8-遗留问题清单-m2-10591065)
9. [阶段结论与下一步建议](#9-阶段结论与下一步建议)
10. [许可合规（引用 #1057 既有结果）](#10-许可合规引用-1057-既有结果)
11. [门禁与 CI 结果](#11-门禁与-ci-结果)
12. [截图与数据清单（#1058 必须附的证据）](#12-截图与数据清单1058-必须附的证据)

---

## 1. 摘要与阶段结论

**一句话结论**：M1 虚拟几何原型冲刺 ①–⑥ 全部交付并合并，#1058 的 AC-1..AC-6 全部达成；10M+ 单资产（12,582,912 源三角形）在 feng3d 的 WebGPU + TSL + 纯数据/Logic 架构下跑通「离线簇 DAG 资产 → 解码/页池 → compute 选层/剔除 → 4 桶 indirect draw → TSL 最小着色 → 示例页/量化指标」最小闭环，0 WebGPU validation / 0 console error；**阶段结论为「继续」——按负责人指示 M1 完成后继续 M2（#1059–#1065）**。

| 项 | 结果 |
|---|---|
| 冲刺范围 | ① #1052 复用清单/架构映射；② #1053 离线资产管线；③ #1054 `@feng3d/webgpu` 能力 spike；④ #1055 运行时最小闭环；⑤ #1056 示例页与量化指标；⑥ #1057 许可合规；#1069 预览按需触发（支撑）；#1058 本报告；#1075 同资源同相机 1:1（已合并，见 §6.4.3）；#1076 预览轻量资产修复（PR #1078 已合并，见 §7/§8 L20） |
| 关键实测（单资产 `citadel_1024.vgm`，12,582,912 tri / 226,443 簇 / 16 LOD / 11,708 页 / 154,191,370 B / sha256 `a3c73822…ddd746`） | 默认视角选中簇 21,106、绘制三角形 2,209,710、剔除率 90.68%；rAF p50 16.70 ms / p95 16.80–16.90 ms（headless 60 Hz vsync 上限）；VM Shade pass GPU timestamp p50 0.217–0.832 ms（仅 Shade pass，非整帧）；冷加载 7,148.7 ms（fetch 371.9 / decode 4,492.1 / unpack 1,249.2 / upload 271.2）；页池容量 182.94 MiB、GPU 页池几何缓冲 502.96 MiB；同模型静态基线并排 IoU 0.9993–1.0000 |
| 同资源同相机 1:1（#1075，PR #1079） | A1 `reliquary_1536.vgm` ↔ VM `obsidian_reliquary` 的 rawVgmBytes/簇/页/打包字节**完全一致**（42,727 簇 / 2,269 页 / 29,507,111 B）；`basalt_citadel` ↔ `citadel_512.vgm` 源 tris/verts/AABB/maxLod 一致，簇 −0.035%、字节 +0.035%、页 +15（+0.51%，略超 0.5% 名义目标，0.6% 容差判 PASS 并如实说明）；A2 `citadel_1024` 两侧同一 `.vgm`（VM 本地最小静态包 `memoryBudgetMB=64`）；官方 4+2 + A2 4 视角同相机 FOV=48/1440×840 DPR=1，VM eye 偏差 ≤5e-5、feng3d 0；A1 111/111、A2 73/73 检查 PASS；详见 §6.4.3 |
| 环境口径 | Windows 10 Pro 19045 / i7-10700F / 48 GB / NVIDIA RTX 3070（Ampere，driver 560.94）/ Chrome 159.0.8154.60 headless / 1440×840 DPR=1 / 非软件渲染 / Node 22.24.0 / Playwright 1.62.0 / Vite 6.4.5（详见 §5.0） |
| VM 口径（不可直接对比，分列） | VM 107.48M / 253.2M 是 5 个 demo 世界的场景有效三角形总数（单世界每帧可见约 1–6.16M）；787 FPS 是 AMD Radeon 8060S / RDNA 3.5 / Vulkan RADV / 1440×840 的 GPU 耗时换算（1.270 ms/帧，非 rAF）；几何池 36–56 MB；详见 §6.1 |
| 阶段结论 | **继续**（继续原型深化进入 M2）：M1 核心效果与验收闭合已成立，能力边界/差距已逐项映射 M2，无方向性阻断；#1057 按负责人口径「既有结果引用，暂不作为验收阻断项」。下一步优先 #1059 流式/页缓存、#1065 单测/边缘、#1063 工程化，随后 #1060/#1061/#1062/#1064（§9） |

## 2. ①–⑥ 交付物汇总与可点击引用

| 阶段 | issue | 交付物（仓内落点） | PR / 合并 | 结论 |
|---|---|---|---|---|
| ① 复用清单与架构映射 | [#1052](https://github.com/feng3d-labs/feng3d/issues/1052) | [virtual-mesh-prototype.md](./virtual-mesh-prototype.md)：78/78 文件三类清单（复用 11 / 参考 40 + `report/` 25 未拉取 / 重写·弃用 27）、端到端数据流、包与依赖规划、③④ 接口契约、约束冲突与取舍、V1–V11 | PR [#1066](https://github.com/feng3d-labs/feng3d/pull/1066)（MERGED，merge `7f9fa542d1ec4b8e976eac863ce5d5a2280f5b43`） | ✅ 达成 |
| ② 离线资产管线 | [#1053](https://github.com/feng3d-labs/feng3d/issues/1053) | [virtual-mesh-offline-pipeline.md](./virtual-mesh-offline-pipeline.md)；`tools/vgm-builder/`（5 个 C++ 源文件）、`tools/vgm-offline/`（`build-vgm-builder.sh`/`build-asset.sh`/`setup-wsl-deps.sh`/`verify-vgm.mjs`/`verify-pack.mjs`/`pack-static-min.mjs`/`vgm-meta.mjs`/`compress-textures.py`/`make-test-textures.py`） | PR [#1067](https://github.com/feng3d-labs/feng3d/pull/1067)（MERGED，merge `ff3de993fa2d689c0d900fe5b788aa884ccc41e4`） | ✅ 达成 |
| ③ `@feng3d/webgpu` 能力适配 | [#1054](https://github.com/feng3d-labs/feng3d/issues/1054) | [virtual-mesh-webgpu-spike.md](./virtual-mesh-webgpu-spike.md)；`packages/webgpu/examples/src/webgpu/virtualMeshCapabilitySpike/`（`index.html`/`index.ts`/`shaders.tsl.ts`/`verify-spike.mjs`）；`packages/webgpu/test/virtualMeshCapabilitySpike.spec.ts`（13 tests）；`DispatchIndirect` + `ComputeObject.workgroupsIndirect` + `WGPUTimestampQuery.noMutationCount` 最小改动；VM WGSL 反射 fixture 2 个 | PR [#1068](https://github.com/feng3d-labs/feng3d/pull/1068)（MERGED，merge `26509767d99df18bb2e9e69a83ec43f86c408158`） | ✅ 达成 |
| ④ 运行时最小闭环 | [#1055](https://github.com/feng3d-labs/feng3d/issues/1055) | [virtual-mesh-runtime.md](./virtual-mesh-runtime.md)；`packages/virtual-mesh/`（`.vgm` 解析/VMZ8 解码/CPU 解包页池/TSL compute 选层剔除/TSL 着色/CPU 参考/静态基线/运行时，`test/` 最小单测）；示例 `VirtualMeshDemo.*` + `virtualMeshVerify.mjs`（21/21） | PR [#1073](https://github.com/feng3d-labs/feng3d/pull/1073)（MERGED，merge `74bb1efa8f71b1b55e6f8f701a3729d9dfa131ed`） | ✅ 达成 |
| ⑤ 示例页与量化指标 | [#1056](https://github.com/feng3d-labs/feng3d/issues/1056) | [virtual-mesh-benchmarks.md](./virtual-mesh-benchmarks.md)；`VirtualMeshMetricsDemo.*`、`scripts/bench-virtual-mesh.mjs`；落盘数据 [1056-virtual-mesh-metrics.json](./benchmarks/1056-virtual-mesh-metrics.json)、[.csv](./benchmarks/1056-virtual-mesh-metrics.csv)、[-samples.csv](./benchmarks/1056-virtual-mesh-metrics-samples.csv)（5,400 行逐帧采样）、[benchmarks/README.md](./benchmarks/README.md) | PR [#1074](https://github.com/feng3d-labs/feng3d/pull/1074)（MERGED，merge `64350f8d29bfe59418414f26554e7b1ceffa48d5`） | ✅ 达成 |
| ⑥ 许可与合规 | [#1057](https://github.com/feng3d-labs/feng3d/issues/1057) | [virtual-mesh-compliance.md](./virtual-mesh-compliance.md)；根 [LICENSE-APACHE-2.0](../LICENSE-APACHE-2.0)、[THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)；`scripts/check-license-compliance.mjs`（进 `prelint:ci`，99 项判据 0 失败） | PR [#1071](https://github.com/feng3d-labs/feng3d/pull/1071)（MERGED，merge `4e54516e8a4026fe2d78bfe6bc5f954ef381cb54`） | ✅ 达成 |
| 支撑：预览按需触发 | [#1069](https://github.com/feng3d-labs/feng3d/issues/1069) | `.github/workflows/*` 预览按需触发 + 单示例最小构建（非 M1 编号 ①–⑥，但为示例验收服务） | PR [#1070](https://github.com/feng3d-labs/feng3d/pull/1070)（MERGED，merge `827dee9ec420ccbc46dc454d83b2cae981890d7e`） | ✅ 达成 |
| 收尾：冲刺验收与阶段报告 | [#1058](https://github.com/feng3d-labs/feng3d/issues/1058) | 本文件 `docs/virtual-mesh-sprint-report.md` + `docs/README.md` 索引行 + `pr-screenshots/1058/` 证据 | 本分支 `feat/virtual-mesh-sprint-report`（Draft PR，`Refs #1058`，见 §11） | ✅ 已落盘 |
| 并行补充：同资源同相机 1:1 | [#1075](https://github.com/feng3d-labs/feng3d/issues/1075) | [virtual-mesh-same-asset.md](./virtual-mesh-same-asset.md)；`scripts/bench-virtual-mesh-same-asset.mjs`；`docs/benchmarks/1075-same-asset*-metrics.{json,csv}`（A1 7,200 行 / A2 4,800 行逐帧采样）；`packages/feng3d/examples/README.md`；`pr-screenshots/1075/` 36 张 JPG + 4 份日志；`1079/` 预览证据 4 PNG + JSON | PR [#1079](https://github.com/feng3d-labs/feng3d/pull/1079)（MERGED，merge `5191f695bf305838b464774b33007eb9f327610d`；#1075 已关闭；线上预览补验通过） | ✅ 达成（1:1 结果见 §6.4.3；完整 5 世界同场景留 M2） |
| 支撑：预览轻量资产修复 | [#1076](https://github.com/feng3d-labs/feng3d/issues/1076) | `packages/feng3d/examples/resources/virtual-mesh/citadel_128.vgm`（2.36 MiB，入库的唯一 `.vgm`）+ 清单/`?asset=` 候选链；`packages/feng3d/examples/README.md`；[virtual-mesh-benchmarks.md](./virtual-mesh-benchmarks.md) §3.1 | PR [#1078](https://github.com/feng3d-labs/feng3d/pull/1078)（MERGED，merge `b0dab0250ab0ab70c476e5f6b18939e883a4b70d`；preview/pr-1079/1078/1074 均 200，默认虚拟几何非回退） | ✅ 达成（预览 404 根因修复并验证） |

**说明**：①–⑥ 与 #1075、#1076 全部已合并到 `origin/master`（当前基线 `5191f695b`）；本报告不修改上述既有文档/代码，只新增阶段报告、索引与证据。

## 3. 冲刺目标逐项自评与验收闭合

### 3.1 冲刺目标逐项自评

| # | 冲刺目标（#1058 范围） | 自评 | 证据 |
|---|---|---|---|
| G1 | 汇总 ①–⑥ 产出与链接：复用清单/架构映射、离线资产管线、能力验证、最小闭环与示例、量化指标、许可合规 | ✅ 达成 | §2；[prototype](./virtual-mesh-prototype.md) / [offline-pipeline](./virtual-mesh-offline-pipeline.md) / [webgpu-spike](./virtual-mesh-webgpu-spike.md) / [runtime](./virtual-mesh-runtime.md) / [benchmarks](./virtual-mesh-benchmarks.md) / [compliance](./virtual-mesh-compliance.md) |
| G2 | Demo 复现步骤：环境依赖、构建/资产命令、启动示例、预期结果与截图核对（干净 clone 可照做） | ✅ 达成 | §4；2026-12-17 冲刺分支复跑记录 §4.3；`pr-screenshots@1058` 图 4–9 |
| G3 | 量化结果表（含 #1055/#1056 关键数字与环境口径） | ✅ 达成 | §5 数据表 1a–1e；`docs/benchmarks/1056-virtual-mesh-metrics.json` / `.csv` / `-samples.csv` |
| G4 | 冲刺目标逐项自评（达成/部分/未达成 + 原因 + 证据链接），覆盖 #1052–#1057 所有 AC；独立「与 webgpu-virtual-mesh 对照」章节（口径/实测/同视角/差距→M2） | ✅ 达成 | §3.2–§3.3；§5；图 1–3 |
| G5 | 风险记录（性能口径、架构冲突、工具链依赖等） | ✅ 达成 | §7 |
| G6 | 遗留问题清单：每项优先级 + 影响 + 映射 M2（#1059–#1065），无口头遗留 | ✅ 达成 | §8 数据表 2；L1–L22 全量入表 |
| G7 | 阶段结论与下一步建议（继续/调整/暂停 + 理由） | ✅ 达成 | §9：**继续**（M1 后继续 M2） |
| G8 | 许可合规：既有结果引用 + 验收总表独立一行（按负责人 2026-12-16 口径不新增检查、不阻断） | ✅ 达成（引用既有结果） | §3.2 独立行；§10；[virtual-mesh-compliance.md](./virtual-mesh-compliance.md) |
| G9 | 并行补充：#1075 同资源同相机 1:1 对比 | ✅ 达成（#1075 已合并入 master，PR #1079 / merge `5191f695…`；#1075 已关闭；线上预览补验通过） | §6.4.3 已回填真实 A1/A2 结果、对齐表、相机校验、指标表与并排图；[virtual-mesh-same-asset.md](./virtual-mesh-same-asset.md)；`docs/benchmarks/1075-same-asset*-metrics.*`；`pr-screenshots/1075/`（commit `cdcdae2c…`） |

### 3.2 冲刺验收总表（含独立「许可合规」行）

| 验收项 | 结果 | 证据（链接 / 图号 / 数据） | 原因 / 后续 issue |
|---|---|---|---|
| **AC-1 阶段报告完整落盘** | ✅ 达成 | 本文件（①–⑥ 汇总 §2、demo 复现 §4、量化表 §5、风险 §7、遗留清单 §8、阶段结论 §9、许可 §10）；图 1（报告目录/总览，`1058-01`）、图 2（验收总表，`1058-02`） | — |
| **AC-2 demo 复现可跑通** | ✅ 达成 | §4 步骤从干净 clone 可照做；§4.3 2026-12-17 冲刺分支复跑记录（HUD 数值与 #1056 一致、0 error、verify PASS）；图 4–9（`1058-04`..`1058-09`） | — |
| **AC-3 冲刺目标逐项自评** | ✅ 达成 | §3.1 目标自评；§3.3 #1052–#1057 全部 AC 逐条结论与证据链接 + #1075 AC-1..AC-5 闭合表；图 2（`1058-02-v3`） | 无未解释的「部分/未达成」；#1075 已合并并回填 §6.4.3 |
| **AC-4 VM 总体对照章节** | ✅ 达成 | §6 独立章节：6.1 口径说明（单模型 10M+ vs VM 107.48M/253.2M、787 FPS GPU 换算、池 36–56 MB 等）；6.2 实测帧时/显存/加载表；6.3 功能/机制对照；6.4 同视角截图（6.4.1 同模型静态基线并排、6.4.2 与 VM 最接近视角并排（跨场景不可直接比较）、**6.4.3 #1075 同资源同相机 1:1 并排/指标/对齐表**）；6.6 差距→M2；图 3a/3b（`1058-03*`） | 已完成：#1075 同资源同相机 1:1（PR #1079 已合并入 master，merge `5191f695…`；#1075 已关闭；线上预览补验通过）；完整 5 世界同场景留 M2 #1059/#1060/#1061/#1063 |
| **AC-5 合规结果纳入** | ✅ 达成 | 本表「许可合规」独立行；§10 引用 #1057 结果与自检清单（`LICENSE-APACHE-2.0`、`THIRD_PARTY_NOTICES.md`、修改声明、商标 0 命中、CC0 credits/无第三方素材）；图 2 | 按负责人 2026-12-16（非商用）口径：**既有结果引用；负责人已决定暂不作为验收阻断项** |
| **AC-6 遗留完整映射 M2** | ✅ 达成 | §8 数据表 2（L1–L22，每项含优先级 + 影响 + 映射 M2 #1059–#1065）；§11 门禁：`check-docs-links` / `types:packages` / `lint:ci` 通过（`vitest` 可选、不阻塞） | 单元测试与边缘情况完整覆盖 → **#1065** |
| ① 复用清单与架构映射（#1052） | ✅ 达成 | §3.3 #1052 表（AC-1..5）；[prototype](./virtual-mesh-prototype.md)；PR #1066 | — |
| ② 离线资产管线（#1053） | ✅ 达成 | §3.3 #1053 表（AC-1..5）；§5.6；[offline-pipeline](./virtual-mesh-offline-pipeline.md)；PR #1067 | — |
| ③ webgpu 能力适配（#1054） | ✅ 达成 | §3.3 #1054 表（AC-1..5）；[webgpu-spike](./virtual-mesh-webgpu-spike.md)；PR #1068 | 剩余机制（Hi-Z/feedback 等）→ M2 |
| ④ 运行时最小闭环（#1055） | ✅ 达成 | §3.3 #1055 表（AC-1..6）；§5；[runtime](./virtual-mesh-runtime.md)；PR #1073 | 流式/压缩/画质/测试 → M2 #1059–#1065 |
| ⑤ 示例页与量化指标（#1056） | ✅ 达成 | §3.3 #1056 表（AC-1..5）；§5 数据表；[benchmarks](./virtual-mesh-benchmarks.md)；PR #1074 | 跨机/CI 基准 → M2 #1063 |
| ⑥ 许可与合规（#1057） | ✅ 达成 | §3.3 #1057 表（AC-1..5）；[compliance](./virtual-mesh-compliance.md)；PR #1071 | 发布侧自动许可检查/全依赖审计 → M2 #1063/#1064 |
| **许可合规（独立行）** | ✅ 达成（既有结果引用） | `LICENSE-APACHE-2.0` 11,357 B sha256 `c71d239d…0ab4` 与 VM 原件一致；根 MIT `LICENSE` 未改动；`THIRD_PARTY_NOTICES.md` 登记来源 URL/commit `563e2b04…`/署名/无 NOTICE 事实/使用范围/修改说明；复用/修改文件头声明 grep 缺少列表为空；商标检查 0 命中；仓库无第三方素材，Poly Haven `coastal_cliff_01`（CC0 1.0）仅本地冒烟不入库；`node scripts/check-license-compliance.mjs` 99 项 0 失败 | 按负责人口径「既有结果引用；负责人已决定暂不作为验收阻断项」；合规自动化清单同步项见遗留 L19（不阻断） |
| 并行补充：#1075 同资源同相机 1:1 | ✅ 达成（已合并入 master） | [virtual-mesh-same-asset.md](./virtual-mesh-same-asset.md)；PR [#1079](https://github.com/feng3d-labs/feng3d/pull/1079)（MERGED，merge `5191f695bf305838b464774b33007eb9f327610d`；#1075 已关闭）；`docs/benchmarks/1075-same-asset*-metrics.{json,csv}`；`pr-screenshots/1075/`（commit `cdcdae2c…`）；本报告 §6.4.3（A1 6 视角 + A2 4 视角同相机、对齐表、指标表、并排图）；A1 111/111、A2 73/73 检查 PASS | 剩余：完整 5 世界同场景（107.48M/253.2M，多资产/贴图/PBR/Hi-Z/流式）→ M2 #1059/#1060/#1061/#1063；跨机/自动化基准 → #1063 |
| 支撑：预览轻量资产修复（#1076） | ✅ 达成（已合并入 master） | PR [#1078](https://github.com/feng3d-labs/feng3d/pull/1078)（MERGED，merge `b0dab0250ab0ab70c476e5f6b18939e883a4b70d`）；`citadel_128.vgm`（2.36 MiB，入库预览资产）+ `virtual-mesh/manifest.json` + `?asset=` 候选链；`preview/pr-1079/`、`pr-1078/`、`pr-1074/` 入口均 HTTP 200/206，默认虚拟几何非回退（196,608 源三角形 / 3,520 簇 / 选中 1,169 / 绘制 136,493 / 0 error）；Pages 发布链路已恢复并加固（Actions artifact 部署；item 113 加固 `pages.yml` 后部署 run `49870020520` success；旧 legacy `status=errored` 为历史记录，item 110 已关闭） | 后续旧预览清理/artifact 体积优化 → M2 #1064/#1063 |

### 3.3 M1 各 issue AC 逐条结论与证据

#### #1052 复用清单与架构映射（PR #1066）

| AC | 结论 | 证据 |
|---|---|---|
| AC-1 三类清单完整（每项含 VM 源路径、锁定 commit、许可处理方式） | ✅ 达成 | [virtual-mesh-prototype.md](./virtual-mesh-prototype.md) §1.1–§1.5：复用 11 项/11 文件、参考 8 组/40 文件（`report/` 25 未拉取另计）、重写·弃用 19 组/27 文件；逐文件 78/78 覆盖，每行含路径、commit `563e2b04…` 与许可处理方式；计数表 §1.4 |
| AC-2 架构与数据流、③④ 接口约定与落点 | ✅ 达成 | 同文档 §2.1（7 阶段数据流）、§2.2（包与依赖规划、R1 只向下）、§2.3（③④ 接口/输入输出/生命周期/文件函数落点） |
| AC-3 约束冲突与取舍（独占 device/单 submit/按需呈现/TSL/纯数据逻辑/资源生命周期） | ✅ 达成 | 同文档 §2.4：6 项约束逐项冲突点 + 原型取舍结论 + 验证点（V3–V9）；后续 #1054/#1055 落地验证 |
| AC-4 V1–V11 可执行验证点 | ✅ 达成 | 同文档 §2.5：V1–V11 每项含验证方式/场景命令/可量化通过标准；其中 V1/V2/V5–V9/V11 由 #1054/#1055 实测闭合（见本报告 §3.3 #1054/#1055），V3/V4 由 #1054 T3/T4 与 #1055 indirect draw 闭合 |
| AC-5 可独立指导与文档门禁 | ✅ 达成 | 文档含工具链依赖与风险 §2.6；PR #1066 文档渲染截图 `pr-screenshots` `1052/`（commit `c32ffc69c98587cffc83192241514c38b7ff430`）；`node scripts/check-docs-links.mjs` 合并后全仓 0 坏链（CI 通过） |

#### #1053 离线资产管线（PR #1067）

| AC | 结论 | 证据 |
|---|---|---|
| AC-1 可重复的一条命令（重复构建 sha256 一致） | ✅ 达成 | [virtual-mesh-offline-pipeline.md](./virtual-mesh-offline-pipeline.md) §5（`build-asset.sh` 一条命令）；§7.1 `citadel --res 1024` 两次构建 sha256 一致 `a3c73822…ddd746` 且 `cmp` 逐字节一致；512/256/reliquary/coastal/cube 均实测 |
| AC-2 10M+ 规模量产与量化 | ✅ 达成 | §7.1：`citadel --res 1024` 源三角形 **12,582,912** → 226,443 簇 / 16 LOD / 11,708 页 / 25,551 组 / 154,191,370 B（147.05 MiB）/ 12.25 B/源三角；日志关键行 §7.1 |
| AC-3 量化性能/资源并与 VM 同口径对比 | ✅ 达成 | §7.1 构建 67.75 s / wall 67.96 s / 峰值 RSS 1,469,516 KB（1,435.1 MiB ≈ 1.40 GiB）；§8 与 VM `vgm-builder` 同参数 512/256/reliquary 指标一致（512：36.85 MiB / 56,572 簇 / 14 LOD / 2,978 页 / 15.55 s vs VM 15.6 s）；1024 为 VM 未公布的 10M+ 新档位 |
| AC-4 解析与完整性校验 | ✅ 达成 | §7.2 `verify-vgm.mjs` `RESULT=OK`（头/簇表/页目录/组 DAG/VMZ8 页头/无 NaN/跨表不变量，退出码 0）；§7.3 `--verify` 对 11,707/11,707 非根页 rANS 逐字节回环比对；`verify-pack.mjs` `RESULT=OK` |
| AC-5 仓库与载荷约束、已知限制 | ✅ 达成 | §2/§10：`.gitignore` 忽略生成物与大资产（仓库无 `.vgm`/可执行/构建日志）；§3 记录外部模型输入（OBJ/.vmesh2）、`.vmesh2` 冒烟素材 CC0 不入库；§10 已知限制 6 条；PR #1067 合并后 `git status` 仅预期文件 |

#### #1054 `@feng3d/webgpu` 能力适配 spike（PR #1068）

| AC | 结论 | 证据 |
|---|---|---|
| AC-1 四类能力可运行（T1–T4） | ✅ 达成 | [virtual-mesh-webgpu-spike.md](./virtual-mesh-webgpu-spike.md) §3：T1 动态 storage（group0 8 storage + group1 1，16→64 u32 扩容）可行；T2 `drawIndexedIndirect`（instances 12/4/0 → 亮点像素 80514/26838/0，`firstInstance=0`）可行；T3 `dispatchWorkgroupsIndirect` 需改动（已实现 `DispatchIndirect` + `workgroupsIndirect` + `runComputeObject` 分支，单测 4 条）；T4 连续 379 帧无跨帧残留/覆盖可行；证据图 `pr-screenshots/1054/`（commit `849502fc3fbe2c3d32c2726c88a5b34fbcc549c0`） |
| AC-2 接入形态与不变量（单 submit/独占 device/按需呈现，indirect 不被 pull 覆盖，与 VM 每帧循环冲突取舍） | ✅ 达成 | §3 T5/T4：静止 60 rAF `submits 439→439`、`skipped +60`、`version 1315→1315`；`webgpu.device===device`；`drawArgs=[6,12,0,0,0]`（初始 `[0,0,0,0,0]`）、`binding.value=undefined`/`writeBuffers=undefined` → 未被 pull 覆盖；§7.2 记录与 VM 自建 device/queue.submit 连续 rAF 的冲突取舍（View pass contributor，不需要旁路） |
| AC-3 限制与最小改动点 | ✅ 达成 | §3 结论总表 + §5 改动表（4 文件最小改动 + 1 处 timestamp 回写 `noMutationCount` 修复，均带单测/向后兼容）+ §6 约束清单（≤8 storage、`firstInstance=0`、100% WebGPU 1.0 Core、单 device/单 submit/按需呈现、间接参数生命周期、反射约束）；单测 13 passed；既有门禁通过 |
| AC-4 0 error 与可选能力（T6） | ✅ 达成 | §3 T6/§4.3：Chrome 159.0.8154.60 headless、adapter `nvidia/ampere` 22 features 含 `timestamp-query`；0 console/page/validation error（仅 2 条 `powerPreference` 忽略 warning）；`timestamp-query` 437 样本 0.037 ms（仅验证，不作性能口径）；`webgpu.readBuffer` 回读 `[1,439,440,12]` 3.2 ms；limits 透传一致（512 MiB + `maxStorageBuffersPerShaderStage=16`） |
| AC-5 门禁 | ✅ 达成 | §4.3：`types:packages` 通过（24 包 + 2 examples 当时基线）、`lint:ci` 通过（0 error/0 warning）、`check-docs-links` 通过；`vitest` 13 passed（可选）；PR #1068 CI 全绿 |

#### #1055 运行时最小闭环（PR #1073）

| AC | 结论 | 证据 |
|---|---|---|
| AC-1 10M+ 模型正确显示 | ✅ 达成 | [virtual-mesh-runtime.md](./virtual-mesh-runtime.md) §5.1–§5.2：加载 `citadel_1024.vgm`（12,582,912 源三角形 / 226,443 簇 / 16 LOD / 11,708 页），HUD 默认视角选中簇 21,106、绘制三角形 2,209,710、剔除率 90.68%；0 console/page/validation error；图 1 `1055-01-overview-hud.png`、图 7 `1055-07-diagnostics.png`（`pr-screenshots/1055/`，commit `9ec16a29e86f6f13ee54acce4bfc227bf3eaadf8`） |
| AC-2 同视角正确性对比（≥2 视角，旋转稳定） | ✅ 达成 | §5.2：近景/远景并排（左虚拟几何 / 右静态网格基线 ForwardRenderer）：`1055-02-compare-near.png`（平均绝对差 0.88/255，强差异 389）、`1055-03-compare-far.png`（覆盖率 IoU 0.9993，平均绝对差 0.18/255，强差异 710）；自动旋转 3 关键帧 `1055-05-rotate-a/b/c.png` 连续稳定（169 帧校验 PASS、0 error） |
| AC-3 compute 选层/剔除 + indirect draw | ✅ 达成 | §2.2/§5.2：每帧 `reset→cull→finalize`（固定 `dispatchWorkgroups(3539)`）+ 4×`DrawIndexedIndirect`；4 桶 0/512/1024/1536 计数 1155/844/11879/7228；indirect args `[144,1155,0,0,0] [252,844,0,512,0] [336,11879,0,1024,0] [384,7228,0,1536,0]`（`firstInstance=0`）；CPU 参考逐簇缺失/多余/冲突均 0；调试视图 `1055-04-cluster.png`/`lod.png`/`wireframe.png`；验证脚本 21/21 PASS |
| AC-4 不变量（单 device/单 submit/按需呈现/回退/0 error） | ✅ 达成 | §3/§5.2：`packages/virtual-mesh/src` 13 文件源码检索 `requestDevice|getContext('webgpu')|queue.submit|navigator.gpu` 0 命中；静止 60 rAF `submitCount 207→207`、`version 10892→10892`、`skipped +60`；0 validation/console/page error；回退 `?no-webgpu=1` 提示与资产缺失→现有网格路径均 0 error（图 8 `1055-08-fallback-nowebgpu.png`/`1055-08b-fallback-mesh.png`） |
| AC-5 尺度稳健（0.1×/1×/10×） | ✅ 达成 | §5.2：三尺度统计一致（选中 21,327 / 绘制三角形 2,226,958 / 剔除率 90.58% / 桶 `[1223,876,11944,7284]`），CPU 校验 PASS、冲突 0；无 100 m 常量（最小有效距离 1e-4）；图 6 `1055-06-scale-0_1/1/10.png` |
| AC-6 代码规范与门禁 | ✅ 达成 | §5/PR #1073：`types:packages` 25 包 + 2 examples 通过、`lint:ci` 0 error/0 warning、`check-docs-links` 通过、新包最小单测 12 passed（后续 #1056 增 3 项共 15）；未改 feng3d 核心渲染链/@feng3d/webgpu/@feng3d/tsl（#1054 已合入的最小扩展除外）；CI 全绿（run `49818235310` 质量门禁/编辑器 lint+类型/编辑器 e2e） |

#### #1056 示例页与量化指标（PR #1074）

| AC | 结论 | 证据 |
|---|---|---|
| AC-1 示例页可复现（相机控制/调试开关/干净 clone） | ✅ 达成 | [virtual-mesh-benchmarks.md](./virtual-mesh-benchmarks.md) §3/§7：`VirtualMeshMetricsDemo` 加载 10M+ 资产，Orbit + 3 固定书签 A/B/C、6 调试视图、簇/LOD 统计、视锥/背面剔除、τ、虚拟↔静态基线、连续渲染；回退路径；图 1–4（`1056-01`..`1056-04`）；复现步骤 §7；本报告 §4.3 复跑一致 |
| AC-2 量化表完整 | ✅ 达成 | §5 数据表 1a–1e：加载冷/热分项、3 视角×预热 ≥60 帧×采样 300 帧×3 次（rAF p50/p95、GPU timestamp p50/p95、CPU 帧时、submit）、页池容量/占用、GPU 页池几何缓冲分项、纹理、资产 MB/B per tri、簇/LOD/选中簇/绘制三角形/剔除率/LOD 分布、资产 sha256、同模型静态基线；脚本 38/38 检查通过；原始 JSON/CSV（5,400 行采样）落盘；图 5/6/7/8 |
| AC-3 VM 对照与口径说明（含不可直接对比标注） | ✅ 达成 | §6 数据表 2：VM 口径（107.48M/253.2M 场景有效三角形总数、可见约 1–6.16M、787 FPS=AMD 8060S/RDNA 3.5/RADV 1440×840 GPU 耗时换算 1.270 ms/帧非 rAF、池 36–56 MB、5 demo 世界、无 release）+ 我方实测表 + 同视角并排图（图 5 `1056-05-vs-vm-side-by-side-v2.png`）+ 同模型静态基线并排（图 7a/b/c）；明确标注同机但不同场景/资产、不可直接比较；`docs/benchmarks/*` 落盘 |
| AC-4 环境与波动记录 | ✅ 达成 | §2 环境（Chrome 159.0.8154.60 headless / Win10 Pro 19045 / RTX 3070 driver 560.94 / adapter `nvidia/ampere` / 1440×840 DPR=1 / 非软件渲染 / Node 22.24.0）与 §8 波动/限制（headless 60 Hz vsync、GPU timestamp 范围、有效样本、GPU 频率波动 0.217–2.140 ms、Cache Storage 仅省 fetch、decode/unpack 主线程 ~5.7 s、显存口径、SwiftShader 仅冒烟）；采样提交溯源 meta（`gitHeadAtRun=74bb1efa`、`workingTreeDirtyAtRun=true`、`measuredCodeCommit=ec2d00fe9`） |
| AC-5 结果落盘与门禁 | ✅ 达成 | 文档 + `docs/benchmarks/` 三份数据文件已入库并在 PR 链接；`types:packages`、`lint:ci`、`check-docs-links`、`lint:examples`、`check-license-compliance`、`check-doc-refs-in-code` 均通过（本地 + CI）；`vitest run packages/virtual-mesh/test` 3 files / 15 passed（可选）；CI run `49842714436` 全绿（质量门禁/编辑器 lint+类型/编辑器 e2e/版本号与部署门禁/组装站点） |

#### #1057 许可与合规基础（PR #1071）

| AC | 结论 | 证据 |
|---|---|---|
| AC-1 许可义务落地（LICENSE 副本/署名/NOTICES/仅借鉴记录） | ✅ 达成 | [virtual-mesh-compliance.md](./virtual-mesh-compliance.md) §2/§4：`LICENSE-APACHE-2.0` 11,357 B sha256 `c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4` 与 VM 原件一致；`THIRD_PARTY_NOTICES.md` 含项目名/来源 URL/commit `563e2b04…`/Apache-2.0/署名 `contributors`/无 NOTICE 事实/使用范围/修改说明与日期/未复用范围/CC0 说明；原创与仅借鉴清单齐备；图 `pr-screenshots/1057/1057-01-third-party-notices.png` |
| AC-2 修改声明覆盖 | ✅ 达成 | 10 个已入库复用/改写/原文 fixture 文件（#1053 八个 + #1054 两个）文件头均含「修改自 webgpu-virtual-mesh」+ 来源 URL + commit + 修改日期 + NOTICES 指针；`grep -rL` 缺少列表为空；门禁逐文件声明判据全 PASS；#1055 新增复用 `packages/virtual-mesh/src/format/meshlet-decoder.ts` 同样已带声明头并登记（见 §10 与遗留 L19） |
| AC-3 商标与命名规避（0 命中） | ✅ 达成 | `node scripts/check-license-compliance.mjs`：VM 相关范围扫描（#1057 时 517 文件；当前合并后 542 文件）禁用词 **0 命中**；统一称「虚拟几何 / micro-LOD / cluster DAG」；截图标题无禁用词 |
| AC-4 既有许可与素材 | ✅ 达成 | 根 `LICENSE`（MIT）未改动（sha256 `fe1e2df99cbb11f3c5fb9adb89f840dbfb8485360f96b170ea02a751a2c960ae`）；`@feng3d/webgpu` 与新增 `packages/virtual-mesh` 均声明 MIT（网格解码器复用见 NOTICES）；仓库无第三方素材文件；#1053 本地冒烟 Poly Haven `coastal_cliff_01`（CC0 1.0，<https://polyhaven.com/a/coastal_cliff_01>）不随仓库分发、credits 已登记；合成贴图夹具为原创 |
| AC-5 打包/文档门禁 | ✅ 达成 | `check-docs-links` 通过（合并后 0 坏链）；`release:dry-run -- --force --no-build` 通过（#1057 时 23 包预演；#1055 新包已随 CI 版本号与部署门禁验证）；无无关文件改动；PR #1071 附完整合规自检清单；证据 `pr-screenshots/1057/` |

#### #1075 同资源同相机 1:1 对比（PR #1079，MERGED，merge `5191f695bf305838b464774b33007eb9f327610d`；#1075 已关闭）

| AC | 结论 | 证据 |
|---|---|---|
| AC-1 VM demo 世界素材来源/许可/可获取性 + `__vgmBench` 访问日期/版本/替代方案 | ✅ 达成 | [virtual-mesh-same-asset.md](./virtual-mesh-same-asset.md) §2/§4；`docs/benchmarks/1075-same-asset-metrics.json` `vmProvenance`（在线 demo 访问 2026-12-17 00:47:06 Asia/Shanghai / `2026-12-16T16:47:06Z`；`catalog.json` sha256 `398ba8a4…`；前端 bundle `index-BmSHYBL8.js` sha256 `bef76f54…`；VM 仓库锁定 commit `563e2b04…`；本地 VM 最小静态包替代路径见文档 §8）；调研报告与 `docs/virtual-mesh-prototype.md` 素材清单 |
| AC-2 同一资源/同一场景在 feng3d 管线成功运行；转换步骤/sha256/对齐依据与差异 | ✅ 达成 | §6.4.3 对齐表；`1075-same-asset-metrics.json` `checks`：`asset.basalt_citadel.exact-source=PASS`、`asset.obsidian_reliquary.exact-source=PASS`、`asset.citadel_1024.local-same-source=PASS`；`reliquary_1536.vgm` 与 VM `obsidian_reliquary` rawVgmBytes/簇/页/打包字节完全一致（sha256 `78af6f43…`，29,507,111 B）；`citadel_512.vgm` sha256 `96b1792e…`；`citadel_1024.vgm` sha256 `a3c73822…` |
| AC-3 同机同条件 1:1 证据（并排截图 + 指标对比表 + 与 #1056 关系） | ✅ 达成 | [virtual-mesh-same-asset.md](./virtual-mesh-same-asset.md) §5–§7/§9；A1 脚本 `RESULT: PASS (111/111 checks)`、A2 `RESULT: PASS (73/73 checks)`（`docs/benchmarks/1075-same-asset-metrics.json` / `1075-same-asset-a2-metrics.json` + CSV + 7,200/4,800 行逐帧采样）；A1 6 组 + A2 4 组同相机并排图（`pr-screenshots/1075/`，commit `cdcdae2c…`）；本报告 §6.4.3 嵌入关键并排图与指标表 |
| AC-4 1:1 对比结论与限制，更新冲刺报告引用 | ✅ 达成 | §6.4.3 结论/口径差异/限制；`docs/virtual-mesh-same-asset.md` §9/§10；本报告 §6.4.3 采用「同资产 1:1 表（A1/A2）+ 跨场景展示表（#1056 图 5）」双表结构；两侧 console/page/validation error 0 |
| AC-5 门禁与 PR | ✅ 达成 | PR #1079 已合并（merge `5191f695…`）；`check-docs-links` 通过；A1/A2 脚本与示例改动通过 eslint/type 检查；CI 全绿（质量门禁/编辑器 lint+类型/编辑器 e2e/组装站点/版本号与部署门禁/预览构建与补齐）；线上预览 `preview/pr-1079/` 200 且默认虚拟几何非回退（`pr-screenshots/1079/`，commit `df808f73…`）；完整单测/边缘留 M2 #1065 |

## 4. Demo 复现步骤（干净 clone 可照做）

### 4.1 环境依赖

| 项 | 要求 / 本次实测 | 说明 |
|---|---|---|
| 宿主 / OS | Windows 10 Pro 10.0.19045（build 19045）/ Intel Core i7-10700F / 48 GB 内存；Linux 亦可（WSL2 用于离线构建器） | 实测环境；跨平台矩阵留 M2 #1063 |
| GPU / 浏览器 | 支持 WebGPU 的桌面 Chrome/Edge；本次 **Chrome 159.0.8154.60**（Playwright 1.62.0 驱动，headless，`--enable-unsafe-webgpu --enable-features=Vulkan,WebGPU --ignore-gpu-blocklist --no-sandbox --disable-dev-shm-usage`）；**NVIDIA RTX 3070（Ampere，驱动 560.94）**，adapter `nvidia / ampere`，22 features 含 `timestamp-query`/`bgra8unorm-storage`/`indirect-first-instance`，device limits `maxStorageBuffersPerShaderStage=16 / maxStorageBufferBindingSize=536870912 / maxBufferSize=536870912` | 非软件渲染；SwiftShader/llvmpipe 仅可做功能冒烟、不得用于性能数据（基准脚本检测到软件渲染默认失败退出） |
| 视口 / DPR | 1440×840 / DPR=1（全页截图 1440×840；并排图 2884×840 / 2884×918） | 固定口径 |
| Node / npm | **Node 22.24.0** + npm 10.9.9（CI `NODE_VERSION: '22'`） | 通过系统安装/本机 Node 22 工具链目录并在 PATH 中优先使用；npm 镜像可用 `--registry=https://registry.npmmirror.com --replace-registry-host=always` |
| 离线构建器 | WSL2 Ubuntu 24.04.5 + **g++ 13.3.0**（C++20 + OpenMP，`-O3 -std=c++20 -fopenmp -Wall -Wextra`）；Windows 原生无 g++，需在 WSL 执行（约 10 s 编译） | 仅生成资产需要；仓库不含 `.vgm` 大资产 |
| 资产 | 完整 10M+：`citadel_1024.vgm`（`--preset citadel --res 1024`，12,582,912 源三角形，154,191,370 B / 147.05 MiB，sha256 `a3c73822e15dce9cfe50b1545e038e4b7ba9b9c58dd76776cab2ab6d77ddd746`）；预览/冒烟轻量资产：`citadel_128.vgm`（2,470,327 B / 2.36 MiB，196,608 源三角形，sha256 `7c937be1…e12646`，已随仓库入库并由 #1078 作为在线预览默认资产） | 完整资产放 `packages/feng3d/examples/resources/virtual-mesh/citadel_1024.vgm`（已被 `.gitignore` 忽略，不入库）；同资产 1:1 另需 `citadel_512.vgm`（38,639,096 B）与 `reliquary_1536.vgm`（29,507,111 B），见 [virtual-mesh-same-asset.md](./virtual-mesh-same-asset.md) §8/§11 |
| 自动化（可选） | Node 22 + Playwright 1.62.0 + 本机 Chrome（headless，无弹窗） | 用于 `virtualMeshVerify.mjs` / `scripts/bench-virtual-mesh.mjs` |

### 4.2 步骤（从干净 clone 开始）

```sh
# 1) 获取代码与依赖（仓库根目录；Node 22）
git clone https://github.com/feng3d-labs/feng3d.git && cd feng3d
git checkout feat/virtual-mesh-sprint-report    # 或本 PR head commit；合并后可用 master（含 #1052–#1057）
npm ci                                          # 沙箱/受限环境可加 --ignore-scripts；加速可加
                                                # --registry=https://registry.npmmirror.com --replace-registry-host=always --no-audit --no-fund

# 2) 生成 10M+ 资产（WSL2 Ubuntu 24.04 + g++ 13.3；大资产不入库）
bash tools/vgm-offline/build-vgm-builder.sh     # 可选：build-asset.sh 会自动编译缺失的 vgm-builder
bash tools/vgm-offline/build-asset.sh --preset citadel --res 1024 \
  --out tools/vgm-offline/out/citadel_1024.vgm
cp tools/vgm-offline/out/citadel_1024.vgm packages/feng3d/examples/resources/virtual-mesh/citadel_1024.vgm
sha256sum packages/feng3d/examples/resources/virtual-mesh/citadel_1024.vgm
#   期望：a3c73822e15dce9cfe50b1545e038e4b7ba9b9c58dd76776cab2ab6d77ddd746（154,191,370 B）
#   期望构建日志：Source tris: 12582912 / DAG clusters: 226443 across 16 LOD levels /
#   Streaming pages: 11708 / File size: 147.05 MB (12.25 B/source tri) / Done in ~68 s；
#   峰值 RSS ~1.4 GiB，临时磁盘 ~154 MiB；大资产目录与日志由 .gitignore 忽略

# 3) 启动示例 dev server（Vite 6.4.5，端口 3000）
npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3000

# 4) 浏览器打开（建议桌面 Chrome/Edge 并启用 WebGPU；验收使用 headless 亦可）
#   主示例（示例页与量化指标，#1056；#1075 新增 fov/hud 参数）：
#     http://127.0.0.1:3000/src/renderer/VirtualMeshMetricsDemo.html
#     可选参数：?asset=<vgm 路径>、?threshold=<τ px>、?fov=48、?hud=0、?no-webgpu=1（模拟 WebGPU 不可用）、?assetCache=1（Cache Storage 冷/热缓存对照）
#   运行时验证页（#1055）：
#     http://127.0.0.1:3000/src/renderer/VirtualMeshDemo.html
#   回退检查：
#     http://127.0.0.1:3000/src/renderer/VirtualMeshMetricsDemo.html?no-webgpu=1
#     http://127.0.0.1:3000/src/renderer/VirtualMeshMetricsDemo.html?asset=/virtual-mesh/__missing__.vgm
#   在线预览（#1078 起，默认轻量预览资产 citadel_128.vgm + 清单，不 404/不回退；子路径部署用相对 ?asset=）：
#     https://feng3d-labs.github.io/feng3d-previews/preview/pr-1079/engine/src/renderer/VirtualMeshMetricsDemo.html
#     ...?asset=../../virtual-mesh/citadel_128.vgm&fov=48&hud=0
#     https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshMetricsDemo.html

# 5) 自动化验证（可选；另开终端，Node 22 + Playwright + 本机 Chrome headless，无弹窗）
node packages/feng3d/examples/src/renderer/virtualMeshVerify.mjs \
  --url http://127.0.0.1:3000/src/renderer/VirtualMeshDemo.html --out ./vm-evidence
#   期望 RESULT: PASS (21/21 checks)；截图/报告/日志写入 ./vm-evidence
node scripts/bench-virtual-mesh.mjs \
  --url http://127.0.0.1:3000/src/renderer/VirtualMeshMetricsDemo.html \
  --out docs/benchmarks --screenshots ./tmp/1056-shots
#   期望 RESULT: PASS (38/38 checks)；输出 JSON/CSV/console.log/run.log 与截图（耗时较长）
# 5b) 同资产同相机 1:1 采集（#1075；命令/资产/本地 VM 最小静态包步骤见 docs/virtual-mesh-same-asset.md §8/§11）
node scripts/bench-virtual-mesh-same-asset.mjs --target a1 --fg-url http://127.0.0.1:3000/src/renderer/VirtualMeshMetricsDemo.html --out docs/benchmarks/1075-same-asset-metrics.json
#   期望 RESULT: PASS (111/111 checks)；A2 需先按文档准备本地 VM 最小静态包并以 --target a2 --vm-local-dir tmp/vm-static --vm-budget-mb 64 运行（期望 73/73 checks）

# 6) 门禁（仓库根）
node scripts/check-docs-links.mjs
npm run types:packages
npm run lint:ci
node scripts/check-license-compliance.mjs     # 既有合规门禁（已挂 prelint:ci；本任务不新增合规检查）
npx vitest run packages/virtual-mesh          # 可选；不阻塞 M1 验收（完整单测/边缘留 M2 #1065）
```

> 说明：`npm ci` 在受限沙箱中若因 lifecycle 子进程受限失败，可用 `npm ci --ignore-scripts`（esbuild/tsc/vite 仍可用）；`--screenshots`/`--out` 临时目录与 `tools/vgm-offline/out/` 均被 `.gitignore` 忽略，不提交进仓库。离线构建器在 WSL2 中运行，Windows 侧可通过 `wsl -d Ubuntu-24.04 -- bash -lc '...'` 等价调用。

### 4.3 期望结果与截图核对

打开 `VirtualMeshMetricsDemo.html` 后等待加载完成（约 7–8 s；进度条消失、HUD 出现），应观察到：

| 检查点 | 期望值 | 对应证据 |
|---|---|---|
| 资产 | 本地完整 10M+：`citadel_1024.vgm` · 147.05 MiB · sha256 `a3c73822…ddd746`；在线预览/无完整资产时默认轻量预览资产 `citadel_128.vgm`（2.36 MiB，196,608 源三角形 / 3,520 簇 / 10 LOD / 200 页，清单 `virtual-mesh/manifest.json`；`?asset=` 可指定同源资产）；默认不 404/不回退时 `source=preview-fallback`、`isFallback=false`、HUD 显示提示 | HUD；图 4；#1078/`1076` 证据 |
| 规模 | 源三角形 **12,582,912** / 源顶点 6,291,458 / 簇 **226,443** / LOD **16** / 页 11,708 / 组 25,551 | HUD；图 4 |
| 视角 A 全貌（默认，τ=1.0 px，1×） | 选中簇 **21,106** / 绘制三角形 **2,209,710** / 剔除率 **90.68%** / 4 桶 1155·844·11879·7228 | 图 4、图 5；数据表 1c |
| 视角 B 近景（细簇） | 选中簇 14,628 / 绘制三角形 1,596,747 / 剔除率 93.54% / 4 桶 748·443·6129·7308 | 图 6；数据表 1c |
| 视角 C 远景（粗簇） | 选中簇 9,392 / 绘制三角形 965,639 / 剔除率 95.85% / 4 桶 655·463·5203·3071 | 图 7；数据表 1c |
| 显存 | 页池容量 **182.94 MiB** / GPU 页池几何缓冲 **502.96 MiB**（11 buffers）/ 纹理 9.23 MiB / 设备合计 512.19 MiB | HUD；数据表 1d |
| 加载 | 冷缓存分项合计约 **7,148.7 ms**（fetch 371.9 / parse 24.4 / decode 4,492.1 / unpack 1,249.2 / baseline 382.5 / hash 357.4 / upload 271.2），页面起到首帧约 7,408.1 ms（随机器/轮次波动） | HUD；数据表 1a |
| 控制台 / 校验 | Diagnostics **0 error**（console/page/validation error 0；仅可能出现 `powerPreference is ignored on Windows` warning）；点击「回读 GPU 统计」「CPU 参考校验（含父子互斥）」→ PASS（missing 0 / extra 0 / conflicts 0）；indirect args `firstInstance=0` | HUD/诊断面板；图 4 |
| 调试/切换 | 调试视图（着色/簇色/LOD 色/线框/法线/腔体）、视锥/背面剔除、τ 0.25–8 px、虚拟几何 ↔ 静态网格基线均正常；静态基线仅首次切换上传（设备 buffer 合计升至约 879.02 MiB / 17 buffers） | 图 8；§5.5 |
| 回退 | `?no-webgpu=1` 显示明确提示面板（不白屏、0 page/console error）；资产缺失路径回退现有网格路径（`console.warn`，非 error） | 图 9；`1055-08b-fallback-mesh.png` |
| 截图核对 | 与 `pr-screenshots/1058/` 图 4–9（本次复跑）以及 `pr-screenshots/1056/` 图 1–4（#1056 采样）对比：HUD 数值/画面应一致（数值允许加载耗时与帧时小幅波动） | §12 清单；图 4–9 |

### 4.4 2026-12-17 冲刺分支复跑记录（AC-2 证据）

在 `feat/virtual-mesh-sprint-report`（基于 `origin/master` `64350f8d2`）上按 §4.2 执行（资产从本机已构建的 `citadel_1024.vgm` 复制并核对 sha256；`npm ci --ignore-scripts` 安装依赖；Vite dev server 712 ms 就绪；Playwright + Chrome 159.0.8154.60 headless 打开 `VirtualMeshMetricsDemo.html`）：

```text
环境：Chrome 159.0.8154.60 headless / Windows 10 Pro 19045 / NVIDIA RTX 3070（adapter nvidia / ampere）/ 1440×840 DPR=1 / 非软件渲染 / timestamp-query 可用
资产：/virtual-mesh/citadel_1024.vgm · 154,191,370 B · sha256 a3c73822e15dce9cfe50b1545e038e4b7ba9b9c58dd76776cab2ab6d77ddd746
源三角形 12,582,912 / 簇 226,443 / maxLodLevel 15（16 LOD）/ 页 11,708
GPU 统计（视角 A）：选中簇 21,106 / 绘制三角形 2,209,710 / 剔除率 90.68% / 4 桶 [1155,844,11879,7228]
CPU 参考校验：PASS（gpuSelected=21106 / cpuSelected=21106 / missing=0 / extra=0 / bucketCountMismatch=0 / parentChildConflicts=0）
  LOD 直方图：L1:1237 L2:12119 L3:7747 L4:3；剔除分解：父门 181570 / 自身细分 22606 / 视锥 0 / 背面 1161
  indirect args：[144,1155,0,0,0] [252,844,0,512,0] [336,11879,0,1024,0] [384,7228,0,1536,0]（firstInstance=0）
回退检查（?no-webgpu=1）：bannerVisible=true；console error 0 / page error 0
console：0 error / 0 page error / 2 warning（powerPreference is ignored on Windows）
截图：1058-04-demo-overview-hud.png、1058-05-demo-view-a.png、1058-06-demo-view-b.png、1058-07-demo-view-c.png、
      1058-08-demo-static-view-a.png、1058-09-demo-fallback-nowebgpu.png（均 1440×840）
```

结论：示例页在当前分支可按 §4.2 复现，HUD 数值与 #1056 采样（`docs/benchmarks/1056-virtual-mesh-metrics.json`）完全一致（选中 21,106 / 绘制 2,209,710 / 剔除 90.68% / 桶 1155·844·11879·7228），console/validation 0 error；**AC-2 复现路径无过期命令/缺步**。本次复跑原始记录随证据存入 `pr-screenshots/1058/1058-demo-rerun.json` 与 `1058-demo-console.log`。

## 5. 量化结果表（环境与口径）

### 5.0 环境与数据溯源（#1056 采样，2026-12-16）

| 项 | 值 |
|---|---|
| OS / CPU / 内存 | Windows 10 专业版 10.0.19045（build 19045）· Intel Core i7-10700F · 系统物理内存 48 GB（JSON `environment.deviceMemoryGb=32` 为 `navigator.deviceMemory` 浏览器上报上限口径，非系统物理内存） |
| GPU / 驱动 / adapter | NVIDIA GeForce RTX 3070（Ampere）· 驱动 560.94（系统 `nvidia-smi` 记录）· `adapter.info = nvidia / ampere /  / `（仅返回 vendor/architecture）· 22 adapter features（含 `timestamp-query`、`bgra8unorm-storage`、`indirect-first-instance`） |
| device limits | `maxStorageBuffersPerShaderStage=16 · maxStorageBufferBindingSize=536870912（512 MiB）· maxBufferSize=536870912（512 MiB）`（adapter 上限 2 GiB 档，示例按 512 MiB 请求） |
| 浏览器 / 运行方式 | Chrome 159.0.8154.60 headless（Playwright 1.62.0，`--enable-unsafe-webgpu --enable-features=Vulkan,WebGPU --ignore-gpu-blocklist --no-sandbox --disable-dev-shm-usage`） |
| 视口 / DPR / 软件渲染 | 1440×840 · DPR=1 · **非软件渲染**（SwiftShader/llvmpipe 仅冒烟，脚本检测到默认失败退出） |
| Node / 工具 | Node 22.24.0 · npm 10.9.9 · Playwright 1.62.0 · Vite 6.4.5 |
| 资产 | `citadel_1024.vgm`（程序化 `--preset citadel --res 1024`，无第三方素材）· 154,191,370 B（147.05 MiB）· sha256 `a3c73822e15dce9cfe50b1545e038e4b7ba9b9c58dd76776cab2ab6d77ddd746` |
| 资产规模 | 源三角形 12,582,912 · 源顶点 6,291,458 · 簇 226,443 · LOD 16（maxLodLevel=15）· 页 11,708（16 KiB/页）· 组 25,551 · DAG 顶点 17,871,347 · DAG 三角形 25,139,295 · 12.254 B/源三角形 |
| 采样提交溯源 | `gitHeadAtRun=74bb1efa8f71b1b55e6f8f701a3729d9dfa131ed`（工作树含未提交改动 `workingTreeDirtyAtRun=true`）· 被测量代码等价提交 `measuredCodeCommit=ec2d00fe9f64033c9f03e5433f04e8d5ff6a9083`；`ec2d00fe9..1b58b37b0` 共 6 个文件（4 文档/测试 + JSON 元数据 + bench 脚本仅元数据/CLI/protocol 文案，采样与测量逻辑未变）；运行时/示例/采集测量逻辑未变；详见 [benchmarks/README.md](./benchmarks/README.md) 与 [virtual-mesh-benchmarks.md](./virtual-mesh-benchmarks.md) §2/§4 |
| 原始数据 | [1056-virtual-mesh-metrics.json](./benchmarks/1056-virtual-mesh-metrics.json)（~140 KB 摘要与口径）、[1056-virtual-mesh-metrics.csv](./benchmarks/1056-virtual-mesh-metrics.csv)（~4 KB 每视角/模式/每次运行 + median）、[1056-virtual-mesh-metrics-samples.csv](./benchmarks/1056-virtual-mesh-metrics-samples.csv)（~194 KB，**5,400 行逐帧采样**） |
| 本地服务 | `npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3000`（Vite dev，HTTP/1.1，`cache-control: no-cache`） |
| 数据来源标记 | 全部数值取自 `docs/benchmarks/1056-virtual-mesh-metrics.json`/`.csv`（3 次中位数与 min–max）；#1055 的 21/21 验证与早期单次数据见 [virtual-mesh-runtime.md](./virtual-mesh-runtime.md) |

> 同资产同相机 1:1 指标见 §6.4.3（#1075）；其中 A2 `citadel_1024` 在 2026-12-17 重复采样冷加载 6,854.5 ms / 首帧 7,057.3 ms（热 7,177.3 ms），与本节 #1056 的 7,148.7 / 7,408.1 ms 为同代码同协议重复采样（约 ±4% 轮次波动），互证一致；#1056 的 A/B/C 采样继续有效。A1 `citadel_512` / `reliquary_1536` 的加载 1,782.1 / 1,361.1 ms 与显存 134.72 / 104.04 MiB 见 §6.4.3。

### 5.1 数据表 1a：加载时延（fetch/解码/上传分项 + 合计，冷/热缓存）

| 分项 (ms) | 冷缓存（CDP 禁缓存，网络整包） | 缓存填充（`?assetCache=1` 首次） | 热缓存（Cache Storage 命中） |
|---|---:|---:|---:|
| fetch / 缓存读取 | **371.9** | 363.9 | **122.4** |
| parse | 24.4 | 18.8 | 22.6 |
| decode（主线程同步，VMZ8 页） | 4,492.1 | 4,468.5 | 4,547.7 |
| unpack（CPU 解包为 GPU 页池布局） | 1,249.2 | 1,199.0 | 1,373.0 |
| baseline（LOD0 静态基线构建） | 382.5 | 461.5 | 393.0 |
| sha256（WebCrypto） | 357.4 | 365.3 | 376.7 |
| upload（首帧提交，含 GPU 缓冲创建/上传） | 271.2 | 346.4 | 283.9 |
| **分项合计（pipelineTotalMs）** | **7,148.7** | 7,223.4 | **7,119.3** |
| 页面脚本起 → 首帧（initToFirstFrameMs，墙钟含 adapter/device 初始化） | **7,408.1** | 7,877.0 | 7,290.9 |
| 附：写入 Cache Storage（putMs，不计入 fetch） | — | 497.8 | — |
| 附：`ResourceTiming` | `transferSize=154,191,670 · encodedBodySize=154,191,370 · duration=305.3 ms` | `154,191,670 / 154,191,370 · 297.9 ms` | 无资源条目（Cache Storage 命中，`cacheReadMs=122.4`） |

说明：热缓存用 `?assetCache=1` 的 Cache Storage 持久缓存（实测 Chromium HTTP 缓存不保留 154 MB 大条目且 Vite dev 返回 `cache-control: no-cache`）；**Cache Storage 只省 fetch/读取部分**（371.9 → 122.4 ms，约 249.5 ms），decode+unpack 占主线程加载约 80%（冷 5,741 ms），合计仅 7,148.7 → 7,119.3 ms（约 −29.4 ms / 0.4%，受轮次波动影响），**不代表流式加载收益**（HTTP Range/Worker/页淘汰/feedback 留 M2 #1059）。

### 5.2 数据表 1b：帧时（3 固定视角 × 预热 60 渲染帧 × 采样 300 帧 × 3 次，中位数 [min–max]）

视野与相机：`PerspectiveCamera fov=50, near=0.05, far=2000`，target = 资产 AABB 中心 `(0.08186, 1.81572, -0.01682)`；书签 A 全貌（theta 0.650 / phi 1.180 / radius 14.00 → 位置 `(7.916, 7.149, 10.288)`）、B 近景（theta 0.650 / phi 1.240 / radius 3.78 → `(2.245, 3.043, 2.829)`）、C 远景（theta 0.650 / phi 1.080 / radius 32.90 → `(17.642, 17.322, 23.083)`）。GPU timestamp 仅覆盖 `VirtualMeshShade` RenderPass（**VM Shade pass GPU timestamp**，不含 cull/finalize/main pass，非整帧）；每 run 有效样本 n=298–300/300（9 次虚拟运行合计 2,695/2,700），空值来自异步回读/首尾在途帧、不计入统计；静态基线未插桩 → N/A（**不是 timestamp-query 不可用**，本机可用并已启用）。

| 指标（中位数 [min–max]） | 视角 A 全貌 | 视角 B 近景（细簇） | 视角 C 远景（粗簇） | 备注 |
|---|---|---|---|---|
| 浏览器 rAF 帧时 p50 (ms) | **16.700** [16.7–16.7] | **16.700** [16.7–16.7] | **16.700** [16.7–16.7] | headless Chrome 60 Hz vsync 上限（pacing） |
| 浏览器 rAF 帧时 p95 (ms) | **16.800** [16.8–16.8] | **16.900** [16.8–16.9] | **16.800** [16.8–16.8] | 18 次运行均无跳帧（p95≈16.8–16.9） |
| 浏览器 rAF FPS（由 p50 换算） | **59.88** | **59.88** | **59.88** | 受 vsync 上限约束，不能反映 GPU 余量 |
| **VM Shade pass GPU timestamp** 帧时 p50 (ms) | **0.832** [0.820–1.424] | **0.571** [0.570–1.838] | **0.217** [0.217–2.140] | 仅 `VirtualMeshShade` RenderPass；随 GPU 频率/功耗状态波动 |
| **VM Shade pass GPU timestamp** 帧时 p95 (ms) | **3.297** [3.198–3.407] | **2.946** [2.905–3.140] | **1.839** [1.622–2.816] | 受瞬时高频抖动影响 |
| GPU-FPS（1000 / 有效样本 GPU p50） | **1,201.9** [702.3–1,219.5] | **1,751.3** [544.1–1,754.4] | **4,608.3** [467.3–4,608.3] | GPU 耗时口径换算，非 rAF；仅同口径参考 |
| 主线程 CPU 帧时 p50 (ms) | **0.800** [0.8–0.8] | **0.700** [0.7–0.8] | **0.800** [0.8–0.8] | 整帧 ticker 回调（相机/提交/统计/HUD），不含 rAF 等待 |
| 主线程 CPU 帧时 p95 (ms) | **2.100** [2.0–2.1] | **2.000** [2.0–2.1] | **2.000** [2.0–2.2] | 含周期性 HUD/统计更新 |
| 渲染工作 CPU（renderCpuMs）p50 (ms) | 0.800 | 0.700 | 0.800 | 不含 HUD 更新 |
| `webgpu.submit` 调用 p50 / p95 (ms) | 0.600 / 0.9 | 0.600 / 0.7 | 0.600 / 0.8 | 单 Submit 编码+提交 CPU 口径 |
| **静态网格基线 rAF p50 / p95 (ms)** | **16.700 / 16.900** | **16.700 / 16.900** | **16.700 / 16.800** | 同模型 LOD0 单 draw ForwardRenderer |
| 静态网格基线主线程 CPU p50 / p95 (ms) | 0.600 / 2.0 | 0.500 / 1.8 | 0.500 / 1.7 | 虚拟几何多出约 0.2 ms CPU（compute 参数/多 RenderObject） |
| 静态网格基线 `webgpu.submit` p50 (ms) | 0.400 | 0.300 | 0.300 | 单 draw 提交更轻 |
| 静态网格基线 GPU timestamp | **N/A** | **N/A** | **N/A** | 静态基线走 ForwardRenderer 主 pass，本包未插桩 → N/A（非 timestamp-query 不可用） |

> 附：#1055 早期单次自动旋转采样（169 帧）rAF p50/p95 16.70/16.80 ms、`webgpu.submit` 0.60/0.90 ms、GPU timestamp 0.526 ms（24 samples，多次运行 0.53–1.84 ms 波动）；与 #1056 的 3 次中位数口径分列，均见各自文档，不混写成同一统计。

### 5.3 数据表 1c：簇 / LOD 统计（虚拟几何，τ=1.0 px，1× 尺度）

| 统计 | 视角 A 全貌 | 视角 B 近景（细簇） | 视角 C 远景（粗簇） |
|---|---:|---:|---:|
| 源三角形 / 簇总数 / LOD / 页 / 组 | 12,582,912 / 226,443 / 16 / 11,708 / 25,551 | 同左 | 同左 |
| 选中簇（GPU counter = 4 桶之和） | **21,106** | **14,628** | **9,392** |
| 绘制三角形 | **2,209,710** | **1,596,747** | **965,639** |
| 剔除率 | **90.68%** | **93.54%** | **95.85%** |
| 4 桶计数（firstVertex 0 / 512 / 1024 / 1536） | 1,155 / 844 / 11,879 / 7,228 | 748 / 443 / 6,129 / 7,308 | 655 / 463 / 5,203 / 3,071 |
| 剔除分解：父门 / 自身细分 / 视锥 / 背面 | 181,570 / 22,606 / 0 / 1,161 | 118,428 / 55,063 / 34,435 / 3,889 | 206,864 / 9,826 / 0 / 361 |
| LOD 分布 | L1:1,237 · L2:12,119 · L3:7,747 · L4:3 | L0:1,711 · L1:9,219 · L2:3,698 | L2:168 · L3:5,322 · L4:3,211 · L5:691 |
| indirect args 回读（4 桶 `[indexCount,instanceCount,firstIndex,baseVertex,firstInstance]`） | `[144,1155,0,0,0] [252,844,0,512,0] [336,11879,0,1024,0] [384,7228,0,1536,0]` | `[144,748,0,0,0] [252,443,0,512,0] [336,6129,0,1024,0] [384,7308,0,1536,0]` | `[144,655,0,0,0] [252,463,0,512,0] [336,5203,0,1024,0] [384,3071,0,1536,0]` |
| CPU 参考逐簇校验（missing/extra/父子冲突） | PASS 0/0/0 | PASS 0/0/0 | PASS 0/0/0 |

> #1055 运行时验证另测中景（radius=8.68）：选中 31,977 / 绘制三角形 3,382,511 / 剔除率 85.88% / 桶 1756·1194·16506·12521；0.1×/1×/10× 尺度统计一致（选中 21,327 / 三角形 2,226,958 / 剔除率 90.58%），详见 [virtual-mesh-runtime.md](./virtual-mesh-runtime.md) §5.2。

### 5.4 数据表 1d：显存分项

| 项 | 实测 | 说明 |
|---|---:|---|
| 页池容量（页数 × 页大小） | **182.94 MiB**（11,708 × 16 KiB = 191,823,872 B） | M1 无流式淘汰（全量常驻），页表槽位口径 |
| 页池解码载荷占用 | **151.10 MiB**（158,435,580 B） | VMZ8 页解码后载荷 |
| GPU 页池几何缓冲（虚拟几何，11 buffers） | **502.96 MiB**（527,392,500 B） | 顶点位置 272.70 + 法线 68.17 + 索引 143.95 + 簇 17.28 + selectedClusters 0.86 + 计数器/间接/统计 0.00（MiB） |
| 设备 `GPUBuffer` 合计（仅虚拟几何） | **502.96 MiB**（11 buffers） | `@feng3d/webgpu` `getGPUDeviceStats(device)` 存活资源统计 |
| 纹理合计 | **9.23 MiB**（9,676,800 B，2 个存活纹理） | 画布/深度等设备纹理（无贴图） |
| 设备显存合计（`bufferMemory + textureMemory`） | **512.19 MiB**（537,070,436 B） | 虚拟几何模式进入静态基线前 |
| 静态基线网格缓冲（LOD0） | **462.32 MiB**（8,344,663 顶点 / 12,582,912 三角形） | 仅首次切静态模式时上传；此后 GPUBuffer 869.79 MiB（17 buffers）/ 设备合计 879.02 MiB |
| 资产文件 | **147.05 MiB**（154,191,370 B） | 12.254 B/源三角形 |
| 纹理资源 | 仅画布/深度 2 个，无贴图 | M1 最小材质（Lambert + 腔体，无贴图/PBR） |

### 5.5 数据表 1e：同模型静态网格基线并排对比（同相机/同分辨率/DPR=1）

| 视角 | 并排图（`pr-screenshots/1056/`） | 覆盖率 IoU | 平均绝对差 (/255) | 差异像素 (>24/255 三通道和) | 强差异像素 (>120) | 结论 |
|---|---|---:|---:|---:|---:|---|
| A 全貌 | `1056-07-vs-static-view-a.png` | **0.9995** | 0.61 | 26,751 (2.21%) | 1,169 | 轮廓/覆盖一致；差异集中在 LOD 简化细节 |
| B 近景 | `1056-07-vs-static-view-b.png` | **1.0000** | 0.88 | 23,024 (1.90%) | 389 | 近景 LOD0/1 与基线几乎一致 |
| C 远景 | `1056-07-vs-static-view-c.png` | **0.9993** | 0.18 | 8,291 (0.69%) | 710 | 远景粗簇（LOD2–5）与 LOD0 轮廓一致，无缺块/裂缝 |

### 5.6 离线资产管线关键指标（#1053，供对照）

| 输入 | 源三角形 | 簇 / LOD / 页 / 组 | 产物大小 | B/源三角 | 构建耗时（wall） | 峰值 RSS | sha256 |
|---|---:|---|---:|---:|---:|---:|---|
| `citadel --res 1024`（M1 主资产） | **12,582,912** | 226,443 / 16 / 11,708 / 25,551 | **154,191,370 B（147.05 MiB）** | 12.25 | **67.75 s**（wall 67.96 s） | 1,469,516 KB（1,435.1 MiB ≈ 1.40 GiB） | `a3c73822…ddd746`（两次构建逐字节一致） |
| `citadel --res 512` | 3,145,728 | 56,572 / 14 / 2,978 / 6,365 | 38,639,096 B（36.85 MiB） | 12.28 | 15.55 s（wall 15.72 s） | 370,700 KB | `96b1792e…f4e2` |
| `citadel --res 256` | 786,432 | 14,115 / 12 / 767 / 1,593 | 9,727,599 B（9.28 MiB） | 12.37 | 3.78 s（wall 3.95 s） | 103,740 KB | `85731b4d…4c12` |
| `reliquary --res 512` | 262,144 | 4,706 / 10 / 270 / 524 | 3,371,737 B（3.22 MiB） | 12.86 | 1.35 s（wall 1.52 s） | 38,288 KB | `27a26954…03a` |
| `citadel --res 128`（小冒烟/贴图包） | 196,608 | 3,520 / 10 / 200 / 405 | 2,470,327 B（2.36 MiB） | 12.56 | 1.04 s（wall 1.21 s） | 29,808 KB | `7c937be1…2646` |
| `--vmesh2 coastal_cliff_01`（CC0 本地冒烟，不入库） | 461,824 | 8,666 / 12 / 520 / 1,272 | 6,443,911 B（6.15 MiB） | 13.95 | 2.37 s（wall 2.55 s） | 72,592 KB | `a4beef42…f4839` |
| `--input cube.obj`（12 tri 冒烟） | 12 | 1 / 1 / 1 / 1 | 439 B | 36.58 | 0.01 s（wall 0.26 s） | 4,444 KB | `76d8adbb…6841` |

- 结构校验：`verify-vgm.mjs` `RESULT=OK`（头/簇表/页目录/组 DAG/VMZ8 页头/无 NaN/跨表不变量，nanClusters=0）；最大簇 128 tri / 144 vert，全部 `maxDecodedBytes=16384`；LOD 分布（LOD0→15）：`[106941,58683,30186,15245,7652,3855,1928,970,486,242,128,64,30,15,10,8]`。
- 最小静态打包（`pack-static-min.mjs --verify`）：`citadel_1024` VGS1 59,628,731 B（56.87 MiB，38.7%）+ VMS1+gzip 2,470,388 B + WMT1+gzip 2,470,426 B；打包耗时 8.02 s（重复 7.78 s），全页 rANS 逐字节回环校验 `RESULT=OK`，重复打包逐字节一致；主载荷 VGS1+VMS1 62,099,119 B（59.22 MiB），相对 `.vgm` 40.3%，约 4.94 B/源三角（压缩比 2.48×）；`citadel_512` VGS1 16,307,144 B（42.2%）；贴图 WTX1 仅 3 张合成夹具冒烟（52,891 B → 2,347 B，不可当真实贴图压缩率），完整贴图管线 → M2 #1060。
- 来源与证据：#1053 文档 [virtual-mesh-offline-pipeline.md](./virtual-mesh-offline-pipeline.md) §7；证据日志/资产在工作区生成（不入库）。

## 6. 与 webgpu-virtual-mesh 对照

> VM 基线：仓库 [ericflo/webgpu-virtual-mesh](https://github.com/ericflo/webgpu-virtual-mesh)，锁定 commit `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167`（2026-12-05，Apache-2.0，无 NOTICE，无 release/tag/npm）；公开数字取自其 README 与 `bench/results/*.json`；在线 demo <https://webgpu-virtual-mesh.neuralcolumn.com/>（2026-12-16 截图）。**以下两侧数字分列，不可直接对比。** 本节为独立总体对照章节（AC-4）。

### 6.1 口径说明（必读）

| 项 | VM 公开值与口径 | 我方 M1 度量方式 | 对照原则 |
|---|---|---|---|
| 场景/模型三角形数 | **107.48M / 253.2M 是场景有效三角形总数（DAG 源三角形）**，不是每帧绘制量；单世界每帧实际可见约 **1–6.16M（约 1–6%）**；5 个 demo 世界：107.48M / 34.88M / 44.00M / 25.50M / 41.37M（合计 253.2M）；每个世界 10–15 个资产、48–69 次实例放置 | **单资产** `citadel_1024.vgm` 源三角形 **12,582,912**（10M+）；每视角选中簇 9,392–21,106、绘制三角形 **0.97M–2.21M**、剔除率 **90.68%–95.85%**；另报簇总数 226,443、LOD 16、LOD 分布 | **不可直接对比**：VM 是多资产实例化场景（World 1 单世界 107.48M），我方是单程序化模型；只作量级参考并注明 |
| 帧率/帧时 | **787.2 FPS = GPU 耗时换算**：**1.270 ms/帧** @1440×840、6 视角稳态平均、**AMD Radeon 8060S（RDNA 3.5 · Vulkan RADV）**；**不是浏览器 rAF 实测**；609.8 GPU-FPS 为 active-flight GPU 口径；rAF hitch 0/0、主线程 CPU p50 0.97 ms（p95 1.70 / max 5.3 ms）为该测试机数据 | ① 浏览器 rAF 帧时 p50 **16.70 ms** / p95 **16.80–16.90 ms**（FPS 59.88，受 headless 60 Hz vsync 上限约束）；② **VM Shade pass GPU timestamp** p50 **0.217–0.832 ms**（3 视角中位数）/ p95 **1.839–3.297 ms**（仅 `VirtualMeshShade` RenderPass，非整帧；有效样本每 run 298–300/300；GPU-FPS 换算 1,202–4,608）；③ 主线程 CPU 帧时 p50 **0.7–0.8 ms** / p95 2.0–2.1 ms；④ 剔除率 90.68%–95.85%；⑤ 静态网格基线 rAF p50 16.7 ms | **分列不混比**：VM 787 FPS 是 AMD 8060S 的公开数据层，我方是 RTX 3070 同机实测；硬件/场景/通道范围（仅 Shade pass vs 全帧）不同；**禁止把 787 FPS 当我方 rAF 目标** |
| 显存/几何池 | **36–56 MB** VRAM arena（4 KB 粒度共享页池，按需流式 + 淘汰；代码默认 `memoryBudgetMB: 24`，压力档 16/32/36 MB）；~3.6 GB 未压缩为**估算值**；每世界静态 pack 16–59 MB、demo 总静态包约 275 MB | 页池容量 **182.94 MiB**（11,708 × 16 KiB，全量常驻无淘汰）、解码载荷 **151.10 MiB**、GPU 页池几何缓冲 **502.96 MiB**（11 buffers）、纹理 9.23 MiB、设备合计 **512.19 MiB**、资产 **147.05 MiB**（12.254 B/源三角形）；静态基线缓冲另 462.32 MiB（按需上传） | **池预算口径同类但不可直接比**：VM 为按需流式的 36–56 MB 小池，我方 M1 为全量解码/上传无淘汰（→ M2 #1059）；不使用浏览器不可得的进程总显存冒充实测 |
| 加载时延 | 无统一公开数字；依赖 HTTP/2 Range 206 + 12 Worker 按需页加载（README 提及 live WAN load 2.75 s，为流式世界加载口径） | 整包 fetch：冷缓存 fetch **371.9 ms** + parse 24.4 + decode **4,492.1** + unpack 1,249.2 + baseline 382.5 + hash 357.4 + upload 271.2 = **7,148.7 ms**（页面脚本起到首帧 **7,408.1 ms**）；热缓存（Cache Storage）fetch/读取 **122.4 ms** + 其余 ≈ **7,119.3 ms** | **不可直接对比**：整包全量主线程解码 vs 流式按需 Range + Worker；M1 记录自测基线，M2 #1059 再做流式 |
| 功能/成熟度 | 5 个 demo 世界（62 个 CC0/PD 源资产 + 多资产实例化 + 1024²/2K PBR 贴图 + WGSL hooks + 天空/水面/体积光/阴影/GTAO + Hi-Z/VisBuffer/tri-cull + 12 Worker 流式）；WASM/TS 研究型原型；无测试/CI、无 release/tag/npm、`private: true`（开放 issue #7/#8/#9） | 单资产原型（`citadel` 程序化预设，无第三方素材）；单资产全量解码/上传；TSL 最小 Lambert+腔体材质 + 6 调试视图；无贴图/PBR、无 Hi-Z/Visibility Buffer/流式；示例页 1 个 + 调试开关；最小单测 15 条 + 21/21 验证脚本 + 38/38 基准检查 | **不可比**：场景与成熟度不同，仅作方向参考 |

### 6.2 实测帧时 / 显存 / 加载对照表（数据表 2，VM 与我方分列）

| 对比项 | VM 公开值 / 口径 | 我方 M1 实测值 / 口径 | 可对比性 / 说明 |
|---|---|---|---|
| 场景三角形规模 | 107.48M / 253.2M（5 世界场景有效三角形总数）；单世界每帧可见约 1–6.16M（约 1–6%） | 单资产 12,582,912 源三角形；绘制三角形 0.97M–2.21M；选中簇 9,392–21,106；剔除率 90.68%–95.85% | 不可直接对比（多资产场景 vs 单模型）；仅量级参考 |
| 帧率 / 帧时 | 787.2 FPS = 1.270 ms/帧 GPU 耗时换算（AMD 8060S / RDNA 3.5 / Vulkan RADV / 1440×840 / 6 视角稳态，非 rAF）；609.8 GPU-FPS active-flight；主线程 CPU p50 0.97 ms | 浏览器 rAF p50 16.70 ms / p95 16.80–16.90 ms（FPS 59.88，受 headless 60 Hz vsync 上限）；**VM Shade pass GPU timestamp** p50 0.217–0.832 ms / p95 1.839–3.297 ms（仅 Shade pass，非整帧；有效样本 2,695/2,700）；主线程 CPU 帧时 p50 0.7–0.8 ms / p95 2.0–2.1 ms；`webgpu.submit` p50 0.6 ms；静态网格基线 rAF p50 16.7 ms | 分列不混比：VM 787 是公开数据层（AMD 8060S）；我方同机 RTX 3070 实测；GPU timestamp 仅同类指标且通道范围不同；不把 787 作为我方目标 |
| 显存 / 几何池 | 36–56 MB VRAM arena（4 KB 粒度共享页池；默认 24 MB，压力档 16/32/36 MB）；~3.6 GB 未压缩为估算；每世界静态 pack 16–59 MB，总静态包约 275 MB | 页池容量 182.94 MiB；解码载荷 151.10 MiB；GPU 页池几何缓冲 502.96 MiB（11 buffers）；纹理 9.23 MiB；设备合计 512.19 MiB；资产 147.05 MiB（12.254 B/源三角）；静态基线缓冲另 462.32 MiB（按需上传；切换后设备合计 879.02 MiB） | 池预算同类但不可直接比（M1 全量常驻 vs VM 流式小池）；不使用进程总显存估算冒充 |
| 加载时延 | 无统一公开数字；HTTP/2 Range + 12 Worker 流式按需（README live WAN load 2.75 s，流式世界口径） | 冷缓存 fetch 371.9 + parse 24.4 + decode 4,492.1 + unpack 1,249.2 + baseline 382.5 + hash 357.4 + upload 271.2 = 7,148.7 ms（首帧 7,408.1 ms）；热缓存（Cache Storage）fetch 122.4 + 其余 = 7,119.3 ms | 不可直接对比（整包全量主线程解码 vs 流式 Range）；M2 #1059 再对比流式 |
| 离线资产同口径 | `vgm-builder`：citadel res512 3,145,728 tri → 56,572 簇 / 14 LOD / 2,978 页 / 36.85 MiB / 12.28 B per tri / 15.6 s；res256 786,432 → 14,115 / 12 / 767 / 9.28 MiB / 12.37 / 4.14 s；reliquary res512 262,144 → 4,706 / 10 / 270 / 3.22 MiB / 12.86 / 1.48 s；未公布 res1024 | 同工具链复现：res512 15.55 s、res256 3.78 s、reliquary res512 1.35 s，簇/LOD/页/大小/每三角字节完全一致；res1024 12,582,912 tri → 226,443 簇 / 16 LOD / 11,708 页 / 147.05 MiB / 12.25 B per tri / 67.75 s / 峰值 1,435.1 MiB | **直接可比**（同参数离线指标）；res1024 为 VM 未公布的新规模证据 |
| 画面/正确性 | 5 world 视觉；Vis Buffer + 8×8 tile 延迟 PBR + 阴影/GTAO/体积光/后处理；SSIM 0.9921 / 39.80 dB（5 有限视角） | 同模型同视角 vs 静态网格基线：IoU **0.9993–1.0000**，平均绝对差 **0.18–0.88/255**；与 VM 在线 demo 并排图（同机同分辨率但不同场景/资产/口径，仅并排展示、不可直接比较） | M1 仅做同模型基线正确性与并排参考；同世界/同相机/同光照与 VM 并排与画质指标留 M2 #1061/#1063；#1075 补充同资源同相机（§6.4.3） |
| 素材/许可 | 5 demo 世界 62 个源资产（Poly Haven CC0 + ThreeDScans 公共领域）+ 2 个 Studio 程序化资产（`mesh_gen.hpp` 生成）；Apache-2.0 代码、无 NOTICE、无版权头 | 单程序化 `citadel` 资产（同源 `mesh_gen.hpp`，Apache-2.0 已登记），无第三方素材入库；本地冒烟 CC0 `coastal_cliff_01` 不随仓库分发 | #1057 审计与 credits 见 [virtual-mesh-compliance.md](./virtual-mesh-compliance.md) |

### 6.3 功能 / 机制对照表（VM → feng3d 落点 → 复用/改写/弃用 → 证据）

| 能力项 | VM 机制 / 文件（commit `563e2b04…`） | feng3d 落点与取舍 | 证据 |
|---|---|---|---|
| 离线资产构建 | `tools/vgm-builder/`（5 个 C++ 文件，C++20+OpenMP） | vendor 到 `tools/vgm-builder/`（R1–R5，Apache-2.0，带声明头/登记） | #1053；[offline-pipeline](./virtual-mesh-offline-pipeline.md) §7 |
| 最小静态打包 / 贴图 | `tools/pack-static.mjs`（整站 5 世界 + `_headers`/`report/`）、`compress-textures.py` | 改写为 `tools/vgm-offline/pack-static-min.mjs`（单资产 CLI + 可选合成贴图子集）；整站打包/真实贴图 → M2 #1060/#1063 | #1053 §7.3–§7.4 |
| `.vgm` v3 解析 | `src/engine/vgm-format.ts`（R7） | 按 `vgm_format.hpp` 布局独立重写 `packages/virtual-mesh/src/format/vgm-format.ts`（MIT；仅借鉴布局） | #1055；[runtime](./virtual-mesh-runtime.md) §2.1 |
| VMZ8 页解码 | `src/engine/meshlet-decoder.ts`（R8） | **复用**到 `packages/virtual-mesh/src/format/meshlet-decoder.ts`（Apache-2.0，仅去除 `math.ts` 类型依赖；文件头声明 + NOTICES 登记） | #1055 §7；[compliance](./virtual-mesh-compliance.md) |
| 运行时设备/提交模型 | `src/engine/renderer.ts` 自建 `GPUDevice`/canvas/每帧 `queue.submit`/连续 rAF | 弃用独立渲染器：仅用 `new WebGPU().init()` 唯一 device，`View.passes` + `registerViewPassContributor` 产出 ComputePass/RenderPass，`webgpu.submit(viewLogic.submit)` 单 Submit；静止帧不提交（按需呈现） | #1054 T5/§7；#1055 §3；源码检索 0 命中 |
| 选层/剔除 | `cull_select.wgsl` + `virtual_mesh_scene.wgsl`：父门/自身误差、视锥、法线锥背面、4 桶 `firstVertex 0/512/1024/1536`、`firstInstance=0`；Hi-Z 两阶段 + 逐三角形剔除 + Vis Buffer | **TSL 重写** `src/shaders/tsl/cull.ts`（reset/cull/finalize，固定 `dispatchWorkgroups` + 4 桶压缩 + 原子计数）+ `VirtualMeshCpuReference` 校验；Hi-Z 两阶段/逐三角形剔除/VisBuffer → M2 #1061；间接 dispatch 已在 #1054 备好（`DispatchIndirect`） | #1055 §2.2/§5.2；#1054 T3 |
| 绘制路径 | 4 桶 `drawIndirect`（`firstVertex=0/512/1024/1536`、`firstInstance=0`） | `VirtualMeshShade` RenderPass 内 4 个 `RenderObject` 各 `DrawIndexedIndirect`（同 indirect buffer 对象身份），顶点着色器按桶位解包簇/索引/八面体法线；TSL 最小 Lambert+腔体 + 6 调试视图 | #1055 §2.2；#1056 §3 |
| GPU 页池 / 流式 | `gpu-pool.ts`/`shared-pool.ts` 4 KB 共享 arena + `streaming-manager.ts`/`dag-residency.ts`/`feedback.ts` + 12 Worker `decode-pool.ts`/`decode-worker.ts` + `static-range-source.ts`（Range 206） | 重写单资产页池 `src/GPU/page-pool.ts`（全量解码/上传、无淘汰、主线程同步）；流式/Worker/淘汰/feedback/4 KB arena → **M2 #1059**；rANS/VGS1/WMT1/WTX1 运行时解码 → **M2 #1060** | #1055 §2.1/§2.3；#1053 §6 |
| 材质/画质 | `scene-renderer.ts` 延迟 PBR + 阴影/GTAO/体积光/后处理/天空/水面 + WGSL hooks | TSL 最小 Lambert+腔体调制（无贴图/PBR/法线贴图/阴影/后处理）；画质进阶 → **M2 #1061** | #1055 §2.1；#1056 §5.4 |
| 示例页与指标 | `src/world` 5 世界 + `src/demo` + `bench/*` + `/report/` | `VirtualMeshDemo`（#1055 运行时验证）+ `VirtualMeshMetricsDemo`（#1056 指标页，Orbit/3 书签/调试开关/虚拟↔静态基线/HUD/诊断）+ `scripts/bench-virtual-mesh.mjs`（仅借鉴 VM 指标口径与 bench 设计，未复制代码，NOTICES 已登记） | #1055 §4；#1056 §3–§5 |
| 许可合规 | Apache-2.0 `LICENSE`（11,357 B）、无 NOTICE、源码无版权头、`check:trademarks` | 根 `LICENSE-APACHE-2.0` 副本（sha256 一致）+ `THIRD_PARTY_NOTICES.md`（来源/commit/署名/无 NOTICE 事实/使用范围/修改说明）+ 文件头修改声明 + `scripts/check-license-compliance.mjs` 门禁（99 项 0 失败）+ 商标 0 命中 | #1057；[compliance](./virtual-mesh-compliance.md) |
| 约束适配 | 每 bind group ≤8 storage、`firstInstance=0`、100% WebGPU 1.0 Core、单 device/单 submit、按需呈现、TSL、纯数据/Logic/computed | #1054 验证 T1–T6 并在 `@feng3d/webgpu` 做两处最小改动（`DispatchIndirect`/`workgroupIndirect`；`WGPUTimestampQuery` `noMutationCount`）；#1055 全部 ≤8 storage/单入口着色器/不变量通过 | #1054 §3/§5；#1055 §3 |

### 6.4 同视角截图对比

#### 6.4.1 同模型同视角：feng3d 虚拟几何 vs feng3d 静态网格基线

| 视角 | 并排图（`pr-screenshots/1056/`，commit-pinned） | 覆盖率 IoU | 平均绝对差 (/255) | 强差异像素 | 结论 |
|---|---|---:|---:|---:|---|
| A 全貌 | `1056-07-vs-static-view-a.png` | 0.9995 | 0.61 | 1,169 | 轮廓/覆盖一致；差异集中 LOD 简化细节 |
| B 近景（细簇） | `1056-07-vs-static-view-b.png` | 1.0000 | 0.88 | 389 | LOD0/1 与基线几乎一致 |
| C 远景（粗簇） | `1056-07-vs-static-view-c.png` | 0.9993 | 0.18 | 710 | 远景粗簇（LOD2–5）轮廓一致，无缺块/裂缝 |

图：同模型同视角并排（左：feng3d 虚拟几何 / 右：feng3d 静态网格基线 ForwardRenderer；视角 A，`citadel_1024.vgm`；Chrome 159.0.8154.60 headless / Windows 10 Pro 19045 / NVIDIA RTX 3070 / 2884×840 / DPR=1 / 2026-12-16）——[`1056-07-vs-static-view-a.png`](https://raw.githubusercontent.com/feng3d-labs/feng3d/a11ab7fa8e2a553cadb5de9f74a0e2aae650ccd4/1056/1056-07-vs-static-view-a.png)（B/C 同名替换 `b`/`c`；近/远景由 #1055 `1055-02-compare-near.png` / `1055-03-compare-far.png` 补充）。

![图：同模型同视角并排（左虚拟几何 / 右静态网格基线，视角 A）](https://raw.githubusercontent.com/feng3d-labs/feng3d/a11ab7fa8e2a553cadb5de9f74a0e2aae650ccd4/1056/1056-07-vs-static-view-a.png)

#### 6.4.2 与 VM 在线 demo 最接近视角并排

图：VM 在线 demo 默认世界「Sanctum of the Sun Canyon / Sunlit Sanctum」视角（左，2026-12-16 截取；HUD：场景有效三角形 107.48M、当前可见约 0.18M、GPU 帧时约 0.88 ms、池 56 MB 预算）vs feng3d `VirtualMeshMetricsDemo` 视角 A 全貌（右，`citadel_1024.vgm`，theta=0.65 / phi=1.18 / radius=14 / fov=50；选中簇 21,106 / 绘制三角形 2,209,710 / 剔除率 90.68%，VM Shade pass GPU timestamp p50 0.82 ms）。**两侧同机同浏览器/后端/分辨率（Chrome 159 headless / Windows 10 Pro 19045 / NVIDIA RTX 3070 Ampere driver 560.94 / 1440×840 DPR=1），但场景和资产不同，渲染口径/规模/通道范围不同，仅并排展示、不可直接比较**；VM 787 FPS（AMD Radeon 8060S）仅作为 §6.1/§6.2 公开数据层引用，不与本同机 RTX 3070 并排图混为硬件对照；并排图不暗示上游为 feng3d 背书——[`1056-05-vs-vm-side-by-side-v2.png`](https://raw.githubusercontent.com/feng3d-labs/feng3d/a11ab7fa8e2a553cadb5de9f74a0e2aae650ccd4/1056/1056-05-vs-vm-side-by-side-v2.png)（`pr-screenshots` commit `a11ab7fa8e2a553cadb5de9f74a0e2aae650ccd4`；v1 保留在同目录）。

![图：与 VM 在线 demo 最接近视角并排（左 VM 在线 demo Sanctum of the Sun Canyon / 右 feng3d 虚拟几何视角 A；同机同分辨率但不同场景/资产，不可直接比较）](https://raw.githubusercontent.com/feng3d-labs/feng3d/a11ab7fa8e2a553cadb5de9f74a0e2aae650ccd4/1056/1056-05-vs-vm-side-by-side-v2.png)

#### 6.4.3 #1075 同资源同相机 1:1 对照（已合并回填）

> 状态（2026-12-17 回填）：**已完成**——#1075 由 PR [#1079](https://github.com/feng3d-labs/feng3d/pull/1079) 合并入 master（mergeCommit `5191f695bf305838b464774b33007eb9f327610d`，mergedAt 2026-12-16T18:28:30Z；#1075 已关闭；线上预览补验通过）。完整文档见 [virtual-mesh-same-asset.md](./virtual-mesh-same-asset.md)，指标落盘 `docs/benchmarks/1075-same-asset-metrics.{json,csv}` + `-samples.csv`（A1，7,200 行逐帧）与 `1075-same-asset-a2-metrics.{json,csv}` + `-samples.csv`（A2，4,800 行逐帧），截图/日志证据在 `pr-screenshots/1075/`（commit `cdcdae2c8b6883ef6943f0c2025a272f847f3234`，36 张 JPEG q85 + 4 份日志），线上预览补验证据在 `pr-screenshots/1079/`（commit `df808f73a0e4ff901b47e55a15f6d3545ce9de79`，4 PNG + JSON）。A1 脚本 `RESULT: PASS (111/111 checks)`、A2 `RESULT: PASS (73/73 checks)`，两侧 console/page/WebGPU validation error 均 0。**#1056 图 5 仍为跨场景并排展示（不可直接比较）；同资源 1:1 以本节 A1/A2 为准**（双表结构：#1056 跨场景展示表 + 本节同资产 1:1 表）。

**1）同资产对齐数据（同一 `tools/vgm-builder/mesh_gen.hpp` 同 preset 同参数生成）**

| 字段 | `basalt_citadel`（VM 在线） | `citadel_512.vgm`（feng3d） | 差异 | `obsidian_reliquary`（VM 在线） | `reliquary_1536.vgm`（feng3d） | 差异 |
|---|---:|---:|---|---:|---:|---|
| sourceTriangleCount / sourceVertexCount | 3,145,728 / 1,572,866 | 3,145,728 / 1,572,866 | **一致** | 2,359,296 / 1,179,648 | 2,359,296 / 1,179,648 | **一致** |
| maxLodLevel / maxPageBytes | 13 / 16,384 | 13 / 16,384 | **一致** | 12 / 16,384 | 12 / 16,384 | **一致** |
| AABB min / max | `[-3.6034603,-2.0649431,-3.9354334]` / `[3.7666278,5.6963630,3.9002862]` | 同左 | **完全一致（误差 0）** | `[-4.2820520,-1.7231685,-4.6011815]` / `[4.7951860,1.7200464,4.6045065]` | 同左 | **完全一致（误差 0）** |
| totalDagTriangles | 6,284,243 | 6,284,216 | −27（−0.0004%） | 4,712,330 | 4,712,330 | **一致** |
| totalClusters | 56,592 | 56,572 | −20（−0.035%） | 42,727 | 42,727 | **一致** |
| totalPages | 2,963 | 2,978 | **+15（+0.51%，0.506%）** | 2,269 | 2,269 | **一致** |
| raw `.vgm` 字节 | 38,625,464 | 38,639,096 | +13,632 B（+0.035%） | 29,507,111 | 29,507,111 | **完全一致（0 B）** |
| 打包字节（vgs / meta） | 16,299,265 / 633,300 | 同源打包 16,307,144 / 633,341 | +7,879 / +41 B（+0.048% / +0.006%） | 13,139,483 / 452,591 | 同源打包 13,139,483 / 452,591 | **完全一致** |

- **如实说明**：`reliquary_1536.vgm` 与 VM `obsidian_reliquary` 在 rawVgmBytes（29,507,111 B）、簇、页、打包字节上**完全一致**（sha256 `78af6f43d86fb757f5d48531fe263cf3032ae81ae40bf9d79f9d195d78176be8`）；`basalt_citadel` ↔ `citadel_512.vgm` 源 tris/verts/AABB/maxLod 完全一致，簇 −0.035%、raw 字节 +0.035%，**页数差 +15（+0.51%，15/2,963=0.506%）略高于 ≤0.5% 名义目标**（跨机器/编译器运行同一 C++20+OpenMP builder 的浮点/线程调度非确定性边界；脚本以 **0.6% 容差**判 PASS 并在 detail 中保留实测百分比，未四舍五入为 ≤0.5%）；`citadel_512.vgm` sha256 `96b1792e87b0a7821750acc57299ccb4767e79d36b8528fb804bae3d5b11f4e2`。
- **A2（10M+ 同资产）**：`citadel_1024` 两侧为**同一 `.vgm`**（VM 本地最小静态包由该 `.vgm` 经 `pack-static-min` 打包，`memoryBudgetMB=64`），源三角形 12,582,912 / 顶点 6,291,458 / maxLod 15 / AABB `[-3.6041906,-2.0649869,-3.9354496]`–`[3.7679162,5.6964369,3.9018147]` / DAG 三角形 25,139,295 / 簇 226,443 / 页 11,708 / raw 154,191,370 B / sha256 `a3c73822e15dce9cfe50b1545e038e4b7ba9b9c58dd76776cab2ab6d77ddd746` 两侧**完全一致**；VM 打包 `citadel_1024.vgs` 59,628,731 B（`08cdef5c…`）+ `meta/citadel_1024.vmt3.gz` 2,470,388 B（`b7eed89b…`）。VM 默认 24 MB 预算在 overview 会触及页池上限（`fallbackClusters=3,780`）；A2 显式 `--vm-budget-mb 64` 后 4 pose 均 `fallback=0`（与 `run-bench.mjs` 的 `BENCH_BUDGET_MB` 同法）。

**2）相机与官方视角（4+2 + A2 4 视角；同相机 FOV=48 / 1440×840 DPR=1）**

- 映射：VM `OrbitPose{distance,azimuth,elevation,target}` ↔ feng3d Orbit：`theta=azimuth`、`phi=π/2−elevation`、`radius=distance`、`target` 相同、**`fov=48`**（#1075 为示例页新增 `?fov=`/`setFov()`、`?hud=0`/`setHudVisible()`、`runSampling({keepCamera:true})`，默认行为不变）。A1 6/6 + A2 4/4 相机校验通过：两侧 `fov=48`，VM `vmEyeDelta ≤ 0.00005`（4 位小数记录），feng3d `feng3dEyeDelta = 0`；全部两侧 canvas `1440×840`、`devicePixelRatio=1`。

| pose | distance | azimuth | elevation | target | feng3d `(theta, phi, radius)` | 校验 eye |
|---|---:|---:|---:|---|---|---|
| citadel_overview | 11.8 | 0.72 | 0.26 | `[0,1.45,0]` | `(0.72, 1.310796, 11.8)` | `[7.5192, 4.4836, 8.5731]` |
| citadel_spire_closeup | 4.5 | 0.58 | 0.22 | `[0,3.85,0]` | `(0.58, 1.350796, 4.5)` | `[2.4067, 4.8320, 3.6734]` |
| citadel_terrace_grazing | 6.2 | 2.15 | 0.16 | `[-0.6,1.4,0.4]` | `(2.15, 1.410796, 6.2)` | `[4.5225, 2.3878, -2.9503]` |
| citadel_micro_relief | 2.5 | -0.78 | 0.24 | `[-2.2,1.05,2.1]` | `(-0.78, 1.330796, 2.5)` | `[-3.9078, 1.6443, 3.8263]` |
| reliquary_overview | 10.6 | 0.65 | 0.50 | `[0,0,0]` | `(0.65, 1.070796, 10.6)` | `[5.6297, 5.0819, 7.4055]` |
| reliquary_archway_occlusion | 7.4 | 1.45 | 0.12 | `[0,0,0]` | `(1.45, 1.450796, 7.4)` | `[7.2932, 0.8859, 0.8853]` |
| A2：citadel1024_overview / spire_closeup / terrace_grazing / micro_relief | 同 4 个 citadel pose | 同上 | 同上 | 同上 | 同上 | 同上（两侧 eye 同校验，eye 偏差 ≤5e-5） |

**3）关键实测指标（同机同浏览器：Chrome 159.0.8154.60 headless / Windows 10 Pro 19045 / NVIDIA RTX 3070 / 1440×840 DPR=1；VM 单次 300 帧稳态，feng3d 3 次中位数）**

| A1 pose | VM 可见簇 / 可见三角形 | feng3d 选中簇 / 绘制三角形 / 剔除率 | rAF p50/p95 (ms) VM · feng3d | CPU p50/p95 (ms) VM · feng3d | GPU p50/p95 (ms) VM 全帧 · feng3d Shade pass |
|---|---|---|---|---|---|
| citadel_overview | 5,681 / 615,520 | 11,130 / 1,199,128 / 80.33% | 16.7/16.8 · 16.7/17.1 | 0.1/0.2 · 0.8/2.8 | 0.207/0.208 · 1.826/4.715 |
| citadel_spire_closeup | 1,810 / 206,274 | 6,992 / 808,709 / 87.64% | 16.7/16.9 · 16.7/17.0 | 0.1/0.1 · 0.7/2.4 | 0.141/0.143 · 1.807/3.742 |
| citadel_terrace_grazing | 2,020 / 237,958 | 9,564 / 1,098,093 / 83.09% | 16.7/16.8 · 16.7/17.2 | 0.1/0.1 · 0.7/2.5 | 0.159/0.161 · 1.984/4.273 |
| citadel_micro_relief | 3,755 / 443,813 | 12,165 / 1,400,738 / 78.50% | 16.7/16.9 · 16.7/17.5 | 0.1/0.1 · 1.8/5.4 | 0.206/0.209 · 1.984/4.804 |
| reliquary_overview | 6,947 / 771,689 | 12,090 / 1,339,560 / 71.70% | 16.7/16.9 · 16.7/17.3 | 0.1/0.1 · 1.9/7.2 | 0.265/0.268 · 1.455/4.328 |
| reliquary_archway_occlusion | 3,259 / 378,424 | 14,577 / 1,674,901 / 65.88% | 16.7/16.9 · 16.7/17.3 | 0.0/0.1 · 1.8/5.2 | 0.174/0.176 · 2.442/3.968 |

| A2 pose（`citadel_1024`，VM 本地最小静态包预算 64 MB） | VM 可见簇 / 可见三角形 | feng3d 选中簇 / 绘制三角形 / 剔除率 | VM GPU p50/p95（全帧） | feng3d GPU p50/p95（Shade pass） | VM 收敛 / 常驻页 / 几何 | feng3d rAF · CPU p50/p95 |
|---|---|---|---|---|---|---|
| citadel1024_overview | 12,929 / 1,360,028 | 25,591 / 2,689,652 / 88.70% | 0.397 / 0.398 | 3.371 / 4.569 | 0.88 s / 2,339 页 / 32.97 MiB | 16.7/17.2 · 1.9/5.6 |
| citadel1024_spire_closeup | 4,322 / 469,384 | 17,288 / 1,863,516 / 92.37% | 0.218 / 0.220 | 2.658 / 4.058 | 0.16 s / 2,654 页 / 37.17 MiB | 16.7/17.3 · 2.0/6.1 |
| citadel1024_terrace_grazing | 5,225 / 589,360 | 24,957 / 2,705,553 / 88.98% | 0.266 / 0.268 | 3.487 / 4.600 | 0.28 s / 3,259 页 / 45.29 MiB | 16.7/17.2 · 1.5/5.6 |
| citadel1024_micro_relief | 10,008 / 1,126,667 | 31,883 / 3,465,913 / 85.92% | 0.398 / 0.400 | 3.701 / 5.641 | 0.37 s / 4,096 页 / 56.71 MiB | 16.7/17.3 · 1.8/5.5 |

- **加载与显存**：`citadel_512.vgm`（38,639,096 B）feng3d 冷加载 fetch 86.5 / parse 6.5 / decode 1,121.3 / unpack 304.3 / baseline 97.8 / hash 86.2 / upload 79.5 = **1,782.1 ms**（首帧 1,943.7；热缓存 fetch 28.8 / 合计 1,697.0）；页池 46.53 MiB / 解码 39.26 / GPUBuffer 125.49（11 buffers）/ 纹理 9.23 / 设备合计 134.72 MiB。`reliquary_1536.vgm`（29,507,111 B）冷加载 **1,361.1 ms**（首帧 1,507.3；热 fetch 22.5 / 合计 1,410.2）；页池 35.45 / 解码 29.99 / GPUBuffer 94.81 / 纹理 9.23 / 设备合计 104.04 MiB。A2 `citadel_1024.vgm` 冷加载 331.5 / 21.7 / 4,360.1 / 1,189.1 / 359.7 / 345.2 / 247.2 = **6,854.5 ms**（首帧 7,057.3；热缓存 fetch 117.5 / 合计 7,177.3），页池 182.94 / 解码 151.10 / GPUBuffer 502.96 / 纹理 9.23 / 设备合计 512.19 MiB，与 #1056 的 7,148.7 / 7,119.3 ms、502.96 MiB 为同代码同协议重复采样（±4% 轮次波动，互证一致）。VM 在线为流式预算池（A1 默认 24 MB：常驻 660–865 页、几何 9.36–12.07 MiB；在线首次收敛 57.8–59.6 s 为本机慢网络 ~0.18 MB/s + 按需 Range 请求，非 VM 解码器/渲染器性能）；A2 本地 VM 预算 64 MB：常驻 2,339–4,096 页 / 32.97–56.71 MiB。
- **口径必须分列**：VM GPU `lastRawGpuTiming.totalGpuMs` 为**全帧 GPU**（cull + Hi-Z + render，本资产模式无阴影/体积光/后处理）；feng3d 为 `VirtualMeshShade` RenderPass 的 timestamp-query（**仅 Shade pass**，不含 cull/main pass，非整帧）→ 不可直接换算；VM 可见簇/三角形含 **Hi-Z 两阶段遮挡剔除**（如 overview 615,520 vs feng3d 1,199,128），feng3d M1 仅簇级父门/自身阈值+视锥/背面剔除；VM 流式预算池 vs feng3d 整包全量常驻；两侧 rAF 均受 headless Chrome 60 Hz pacing（p50≈16.7 ms）；VM 公开 787 FPS @ AMD 8060S 仅作为公开数据层引用，不与同机 RTX 3070 混比。
- **与 #1056 跨场景数据的关系**：#1056 图 5（VM 在线 Sanctum 107.48M vs feng3d citadel_1024 12.58M）仍为**跨场景并排展示、不可直接比较**，未删除/未重跑；#1056 的 `citadel_1024` A/B/C 采样与数据继续有效；A2 与 #1056 的 `citadel_1024` 数据互相印证（冷加载 ~6.85–7.15 s、显存 502.96 MiB、Shade pass GPU 1–4 ms 量级一致）。**M1 同资源 1:1 已达成的范围 = Studio 单资产（A1 3.15M/2.36M + A2 12.58M）；完整 5 世界同场景（107.48M/253.2M 多资产 + 贴图/PBR/hooks/流式）尚未达成，留 M2 #1059/#1060/#1061/#1063**。
- **同视角并排图（commit-pinned raw，全部在 `pr-screenshots/1075/` @ `cdcdae2c8b6883ef6943f0c2025a272f847f3234`；左 VM / 右 feng3d；JPEG q85 重编码自 1440×840 无损 PNG，并排图 2884×840）**：

![图：A1 同资产同相机 citadel_overview 并排（左 VM basalt_citadel / 右 feng3d citadel_512.vgm；1440×840 DPR=1 FOV=48 / Chrome 159 headless / Win10 Pro 19045 / RTX 3070 / 2026-12-17）](https://raw.githubusercontent.com/feng3d-labs/feng3d/cdcdae2c8b6883ef6943f0c2025a272f847f3234/1075/1075-citadel_overview-sbs.jpg)

![图：A1 同资产同相机 reliquary_overview 并排（左 VM obsidian_reliquary / 右 feng3d reliquary_1536.vgm；字节级对齐资产；同环境/2026-12-17）](https://raw.githubusercontent.com/feng3d-labs/feng3d/cdcdae2c8b6883ef6943f0c2025a272f847f3234/1075/1075-reliquary_overview-sbs.jpg)

![图：A2 10M+ 同资产同相机 citadel1024_overview 并排（左 VM 本地最小静态包 / 右 feng3d citadel_1024.vgm；12,582,912 源三角形；VM memoryBudgetMB=64；同环境/2026-12-17）](https://raw.githubusercontent.com/feng3d-labs/feng3d/cdcdae2c8b6883ef6943f0c2025a272f847f3234/1075/1075-a2-citadel1024_overview-sbs.jpg)

| pose | 并排图文件名（`pr-screenshots/1075/` @ `cdcdae2c…`） | 单侧 clean 非背景占比 VM · feng3d |
|---|---|---|
| A1 citadel_overview / citadel_spire_closeup / citadel_terrace_grazing / citadel_micro_relief | `1075-{citadel_overview,citadel_spire_closeup,citadel_terrace_grazing,citadel_micro_relief}-sbs.jpg` | 49.67/21.85 · 72.56/66.49 · 93.30/93.35 · 86.10/86.47 % |
| A1 reliquary_overview / reliquary_archway_occlusion | `1075-{reliquary_overview,reliquary_archway_occlusion}-sbs.jpg` | 51.17/31.49 · 67.67/61.34 % |
| A2 citadel1024_overview / spire_closeup / terrace_grazing / micro_relief | `1075-a2-citadel1024_{overview,spire_closeup,terrace_grazing,micro_relief}-sbs.jpg` | 49.67/21.85 · 72.60/66.58 · 93.30/93.37 · 86.14/86.44 % |

- 其余证据：HUD 全页 6 张（`1075-citadel_overview-{vm,feng3d}-hud.jpg`、`1075-reliquary_overview-{vm,feng3d}-hud.jpg`、`1075-a2-citadel1024_overview-{vm,feng3d}-hud.jpg`）、单侧 clean 原图 16 张、4 份日志（A1/A2 `run.log`/`console.log`）同在该目录（共 40 文件 11.03 MB）；raw 前缀 `https://raw.githubusercontent.com/feng3d-labs/feng3d/cdcdae2c8b6883ef6943f0c2025a272f847f3234/1075/`。
- **线上预览补验（#1079 合并前）**：`preview/pr-1079/`（入口、目标页、`meta.json`、`manifest.json`= `{"version":1,"assets":["citadel_128.vgm"]}`、`citadel_128.vgm` 2,470,327 B）均 HTTP 200；headless Chrome 默认 `isReady=true / isFallback=false`（虚拟几何非 Cube 回退；`source=preview-fallback`，轻量资产提示可见；HUD 196,608 源三角形 / 3,520 簇 / LOD 10 / 200 页 / 选中 1,169 / 绘制 136,493 / 剔除率 66.79%；CPU 参考校验 PASS，0 console/page/validation error、0 个 404）；`?asset=../../virtual-mesh/citadel_128.vgm&fov=48&hud=0` 走 `source=asset-param`；证据 `pr-screenshots/1079/` @ `df808f73a0e4ff901b47e55a15f6d3545ce9de79`（4 PNG + `1079-online-preview-evidence.json`）。
- **结论与限制**：同资产同相机下轮廓/构图/几何一致（并排图）；初版（#1075）两侧材质/光照不同，仅做几何/构图与 HUD 口径（同材质同颜色公平对比已由 2026-12-22 Studio PBR 公平对比模式补齐：After vs VM 线上 mean |ΔRGB| 0.0008–0.0106/255、p95 0、SSIM 0.99977–0.99999、ΔE76 ≤0.0056；旧高级模式 Before vs VM mean 14.70–44.19/255；详见 [virtual-mesh-same-asset.md](./virtual-mesh-same-asset.md) §6.3 与 `docs/benchmarks/210-same-material-metrics.json`，旧「不做跨引擎像素 SSIM/PSNR」口径仅适用于初版默认/高级模式）；VM 在线版本不固定（已记录访问日期/catalog/bundle sha256，本地替代路径见文档 §8）；`citadel_512.vgm` 页数 +0.51% 略超名义 0.5% 如实记录；A2 VM 需显式预算 64 MB 才无 fallback；完整 5 世界同场景对比留 M2 #1059/#1060/#1061/#1063；跨机/自动化基准/完整单测边缘留 M2 #1063/#1065。

### 6.5 离线资产同口径对比（#1053）

| 对比项 | VM 基线（口径/数值） | 我方结果（同口径/数值） | 可对比性 |
|---|---|---|---|
| `citadel --res 512` | 3,145,728 tri → 56,572 簇 / 14 LOD / 2,978 页 / 36.85 MiB / 12.28 B per tri / 15.6 s | 同参数：56,572 / 14 / 2,978 / 36.85 MiB / 12.28 / 15.55 s | **直接可比**（同工具链/命令，指标一致） |
| `citadel --res 256` | 786,432 → 14,115 / 12 / 767 / 9.28 MiB / 12.37 / 4.14 s | 同参数：14,115 / 12 / 767 / 9.28 MiB / 12.37 / 3.78 s | **直接可比** |
| `reliquary --res 512` | 262,144 → 4,706 / 10 / 270 / 3.22 MiB / 12.86 / 1.48 s | 同参数：4,706 / 10 / 270 / 3.22 MiB / 12.86 / 1.35 s | **直接可比**（耗时随主机负载小幅波动） |
| `citadel --res 1024`（10M+） | VM 未公布 | 12,582,912 → 226,443 / 16 / 11,708 / 147.05 MiB / 12.25 B per tri / 67.75 s / 峰值 1,435.1 MiB；两次构建 sha256 一致 | 新增 10M+ 规模证据；不伪造 VM 对照 |
| VGS1 压缩比 | VM README：5 个 demo 世界合计 579.5 MB `.vgm` → 234.95 MB `.vgs`（40.5%） | `citadel_1024`：147.05 → 56.87 MiB VGS1（38.7%）；`citadel_512`：42.2% | **仅量级参考**（资产组合不同：VM 多资产/世界 vs 我方单资产） |
| 贴图 WTX1 | VM README：42.92 MB JPEG → 20.95 MB AVIF 4:4:4（−51.2%，5 世界真实 PBR 贴图） | 合成夹具 52,891 B → 2,347 B（−95.6%，合成低熵图） | **不可直接比较**；仅证明 AVIF/WTX1 链跑通，完整贴图管线 → M2 #1060 |
| 打包器范围 | `pack-static.mjs`：整站 `dist/` + 5 世界 + `_headers`/`report/` | `pack-static-min.mjs`：单资产 CLI + 可选贴图子集 + `manifest.json` | 差距 → M2 #1060/#1063 |

### 6.6 差距 → M2 映射

| 差距（M1 未做/未达及原因） | 说明 | M2 issue |
|---|---|---|
| Hi-Z 两阶段遮挡剔除、逐三角形剔除 | M1 cull 为簇级（父门/自身细分/视锥/法线锥背面），固定 `dispatchWorkgroups`（#1054 的 `DispatchIndirect` 已备而未用）；复杂遮挡场景存在过剩绘制 | **#1061** |
| Visibility Buffer + 8×8 tile 延迟材质解析 | M1 单 pass 直接解码着色，无 `r32uint` Vis Buffer/延迟材质/材质分桶 | **#1061** |
| 阴影 / GTAO / 体积光 / 后处理 / 天空 / 水面 / WGSL hooks 统一 | M1 仅 TSL Lambert+腔体最小材质；VM 场景级画质未做 | **#1061** |
| 贴图/UV/PBR/法线贴图 | M1 解码跳过 UV 位（`hasUvs` 仅跳过位数），无纹理上传/PBR | **#1060 / #1061** |
| 小物体精度与移动端/Android 兼容 | M1 已去除 100 m 常量并通过 0.1×/1×/10× 尺度；移动端（VM issue #7）与跨端未验 | **#1061** |
| 流式 HTTP Range 206 / Worker 解码池 / GPU 页池淘汰 / feedback / 4 KB 共享 arena | M1 整包 fetch + 主线程同步 decode/unpack（~5.7 s）+ 全量常驻页池 502.96 MiB；VM 侧按需流式 36–56 MB 池 | **#1059** |
| 多资产 / TRS 实例 / 多世界场景（107.48M/253.2M） | M1 运行时数据模型仅单资产单缩放（`VirtualMeshScene`）；VM 5 世界为多资产实例化场景 | **#1059 / #1061 / #1063**（世界级同场景验证） |
| rANS/VGS1/WMT1/WTX1 运行时解码与压缩优化、页打包与带宽 | M1 运行时直接读 `.vgm` v3 的 VMZ8 页；`pack-static-min.mjs` 仅离线最小打包，运行时无 VGS1/WMT1/WTX1；贴图压缩仅合成夹具 | **#1060** |
| 编辑器集成（VirtualMeshAsset/组件、导入导出、面板） | M1 无编辑器集成 | **#1062** |
| 跨 GPU / 浏览器 / Windows D3D12 / Android 验证矩阵、CI 性能门禁、e2e 视觉基线、CI 资产构建/多模型批处理 | M1 仅单机（Win10/Chrome 159/RTX 3070）、单资产、手跑验证脚本与基准；无 CI 性能/视觉门禁 | **#1063** |
| 发布与文档（npm 包/版本、示例站点、迁移/回退说明、发布许可自动化、全依赖许可审计、上游许可变更跟踪） | M1 原型无发布；`feng3d-previews` Pages 已恢复并加固（Actions artifact 部署；item 113 加固 `pages.yml` 后部署 run `49870020520` success）；#1076 预览轻量资产修复已由 PR #1078 合并（merge `b0dab0250`），`preview/pr-1079`、`pr-1078`、`pr-1074` 均 HTTP 200，默认虚拟几何非回退（`citadel_128.vgm` + 清单 + `?asset=`）；旧预览清理/artifact 体积优化与正式发布侧许可检查留 M2 | **#1064**（许可自动化同时关联 **#1063**） |
| 完整单元测试与边缘情况覆盖 | M1 仅最小单测 15 条（+ 21/21 验证、38/38 基准、#1075 A1 111/111 与 A2 73/73 脚本检查）；异常资产/超大簇/非对齐页/多页边界/无 GPU 环境/示例 jsdom/引擎交互边缘未覆盖 | **#1065**（与 **#1063** 衔接） |
| 同资源同相机 1:1 的完整场景级对比 | M1 已完成 Studio 单资产同资源同相机 1:1（#1075 PR #1079 合并，merge `5191f695…`；A1 3.15M/2.36M + A2 12.58M；详见 §6.4.3）；完整 5 世界同场景（107.48M/253.2M 多资产 + 贴图/PBR/Hi-Z/流式）需 M2 运行时能力 | **#1059 / #1060 / #1061 / #1063**（完整 5 世界场景级对比）；**#1063**（跨机/自动化基准） |

### 6.7 M1 已做对照 vs 留到 M2

- **M1 已做**：口径说明表（§6.1）+ 我方实测表（§5/§6.2）+ 功能/机制对照表（§6.3）+ 同模型静态网格基线并排（§6.4.1，IoU 0.9993–1.0000）+ 与 VM 在线 demo 最接近视角并排（§6.4.2，标注同机但不同场景/资产/口径、不可直接比较）+ **同资源同相机 1:1（§6.4.3，#1075 A1 6 视角 + A2 4 视角，PR #1079 已合并）** + 离线资产同口径对比（§6.5）+ 差距→M2 映射（§6.6）。
- **留到 M2（不在 M1 宣称达成）**：完整 5 世界同场景/同硬件/同视角与 VM 直接性能对比（多资产 + 贴图/PBR/Hi-Z/流式场景级渲染）、PSNR/SSIM 画质指标、跨 GPU/浏览器/平台基准、自动化 e2e/CI 性能门禁、示例站点/发布文档 → 映射 **#1059–#1064**（单元/边缘覆盖 → **#1065**）。

## 7. 风险与已知限制

1. **性能口径风险（不得混比）**：VM 787 FPS 是 AMD Radeon 8060S / RDNA 3.5 / Vulkan RADV / 1440×840 的 GPU 耗时换算（1.270 ms/帧，6 视角稳态，非浏览器 rAF）；我方 rAF 16.70/16.80–16.90 ms 受 **headless Chrome 60 Hz vsync 上限**约束，不能反映 GPU 余量；GPU timestamp 仅覆盖 `VirtualMeshShade` RenderPass（非整帧，且 p50 在 0.217–2.140 ms 随 GPU 频率/功耗波动）；静态基线未插桩 → N/A。所有数字均按环境/方法/采样/统计量口径分列，不把 VM 数字当作我方验收目标。
2. **单机单资产局限**：性能/显存/加载数据来自单台机器（Win10 Pro 19045 / i7-10700F / 48 GB / RTX 3070 driver 560.94 / Chrome 159.0.8154.60 headless）、单资产（`citadel_1024.vgm`）；跨 GPU/浏览器/Windows D3D12/Android 未验证 → M2 **#1063**。
3. **加载与内存风险**：M1 整包 fetch + 主线程同步 decode（~4.5 s）+ unpack（~1.2–1.4 s），合计加载 7,148.7 ms（首帧 7,408.1 ms）；页池 502.96 MiB 全量常驻（+ 静态基线 462.32 MiB 按需上传后设备合计 879.02 MiB）；#1055 记录过并发全量测试/浏览器时本机系统提交内存吃紧（非代码断言失败）。Mapper → M2 **#1059**（Worker/流式/淘汰）、**#1060**（压缩）、**#1065**（内存/边缘测试）。
4. **热缓存口径**：Cache Storage 只省 fetch/读取部分（371.9 → 122.4 ms，约 249.5 ms），合计仅 7,148.7 → 7,119.3 ms（−29.4 ms / 0.4%），不代表流式收益；Chromium HTTP 缓存不保留 154 MB 条目且 Vite dev `cache-control: no-cache`；WAN 对比/流式页缓存留 **#1059**。
5. **架构约束/风险（未改核心或仅最小改动）**：
   - `WGPUCanvasContext` 画布 usage 硬编码 `STORAGE_BINDING`，BGRA8 画布需可选特性 `bgra8unorm-storage`；当前按适配器支持请求并在不支持时明确提示回退；建议 M2 最小修复（仅 Core usage 或按 format/feature 条件）+ 单测 → **#1063 / #1065**。
   - `WGPUShaderReflect` 按模块汇总全部 entry point 绑定（不按 entryPoint 过滤）：M1 约束为单入口着色器模块（TSL 天然分入口）；后续扩展反射需补测试 → **#1065**。
   - `getGPUDevice` 默认请求全部 adapter features、不支持的 requiredFeatures 只 `console.error`；`webgpu.readBuffer` 内部额外一次 `queue.submit`（不计入 `submitCount`，feedback 应走独立异步 staging）；`bindingResources` 不能整体传 reactive 代理（`incompatible receiver`）→ M2 **#1059 / #1063 / #1065**。
   - 单 device/单 Submit/按需呈现与 VM 每帧自建 device/`queue.submit`/连续 rAF 的冲突已通过 View pass contributor + `Submit.version=getMutationCount()` 解决；timestamp 回写已包 `noMutationCount`；M2 feedback 异步回写同样需保持该不变量 → **#1059 / #1065**。
6. **工具链依赖风险**：离线构建器需 WSL2/Linux g++ 13.3（C++20+OpenMP；Windows 原生无 g++），构建 10M+ 资产约 68 s、~1.4 GiB RSS、~154 MiB 磁盘；贴图子集需 Python 3.12 + Pillow + pillow-avif-plugin + numpy + `avifenc` 1.0.4（非必需，仅合成冒烟）；前端/基准需 Node 22 + Playwright + 本机 Chrome headless；大资产不入库需现场生成 → CI 资产构建/多模型批处理留 **#1063**。
7. **预览站现状与预览资产（2026-12-17 更新，已恢复正常并修复/加固）**：`feng3d-labs/feng3d-previews` 的 Pages **已恢复正常并加固**——改用 **Actions artifact 部署**（`Deploy previews to Pages` workflow + `github-pages` deployment）；item 113 在 `feng3d-previews` 的 `pages.yml` 增加等待 `github-pages` artifact 可见步骤（commit `e3ed4b60…`；规避 `deploy-pages@v4` 的 artifact 瞬时可见性竞态），加固后部署 run `49870020520` **success**（2026-12-16T18:22:16Z 部署成功）。此前 Pages API 的 `status=errored` / latest build `Page build failed.` 是 2026-12-10 迁移到 Actions 之前的 **旧 legacy 分支构建记录**，不代表当前发布状态（item 110 已关闭，未对 Pages 配置做写操作）。PR #1074 预览页回退的**真实原因**不是 Pages 故障，而是示例页默认加载的 `/virtual-mesh/citadel_1024.vgm` 10M+ 大资产按约定不入库、不在预览产物中（404；且绝对根路径在 Pages 子路径部署下也必然 404）；该问题已由 issue **#1076 的 PR #1078 修复并合并**（merge `b0dab0250ab0ab70c476e5f6b18939e883a4b70d`）：新增轻量预览资产 `citadel_128.vgm`（2,470,327 B / 2.36 MiB，唯一入库 `.vgm`）+ Vite 资产清单 `virtual-mesh/manifest.json` + `?asset=` 同源候选链；在线预览默认加载轻量资产（`source=preview-fallback`、`isFallback=false`，196,608 源三角形 / 3,520 簇 / 10 LOD / 选中 1,169 / 绘制 136,493 / 剔除率 66.79%，CPU 校验 PASS，0 error/404），`?asset=../../virtual-mesh/citadel_128.vgm&fov=48&hud=0` 走 `source=asset-param`（子路径部署使用相对形式）。线上预览 `preview/pr-1079/`、`preview/pr-1078/`、`preview/pr-1074/` 入口/目标页/meta 均 HTTP 200/206（本报告 Range 探测为 206；`pr-1079` 的 `manifest.json` 与 `citadel_128.vgm` 亦 200）；主站示例页 `https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshMetricsDemo.html` 及其 `virtual-mesh/manifest.json`/`citadel_128.vgm` 同样 200/206。预览验证证据 `pr-screenshots/1079/`（commit `df808f73…`，4 PNG + JSON）。本报告与证据均不依赖预览站作为性能验收依据，全部链接可达性核对见 §11.3。
   - **链接可达性要求（负责人 2026-12-17 要求）**：PR/文档/证据/预览中的所有链接必须实际可访问；本报告 §11.3 已按当前全部公开链接实测更新（0 坏链、外部/证据/预览链接 HTTP 200/206）。
8. **本地 Windows 门禁波动**：`npm run lint:ci` 的既有宿主门禁 `scripts/check-editor-project-build.mjs` 在本机 Windows 偶发计时波动（`npm run slow` 启动 >600 ms 时 `lines=0`，15/16），与本任务无关；完整 eslint 0 error/0 warning，GitHub CI 为权威结果（Linux 通过）→ 工程化稳定性留 **#1063**。
9. **许可合规口径**：按负责人 2026-12-16（非商用）口径，本轮**不新增许可检查、不扩写许可文件、不因许可阻断**；引用 #1057 既有结果。注意既有合规门禁清单/审计文本仍为「10 个复用文件」口径，未把 #1055 新增的 `meshlet-decoder.ts` 加入 `REUSED_FILES`（该文件实际已带修改声明并在 `THIRD_PARTY_NOTICES.md` 登记，义务已履行）；列入遗留 L19（低优先级、非阻断，→ #1063/#1064）。
10. **#1075 同资源 1:1 的范围边界（已完成回填）**：Studio 单资产同资源同相机 1:1（A1 3.15M/2.36M + A2 12.58M）已由 PR #1079 合并并在 §6.4.3 回填；完整 5 世界同场景（107.48M/253.2M、多资产 + 贴图/PBR/Hi-Z/流式）仍留 M2 #1059/#1060/#1061/#1063。VM 在线版不钉在 `563e2b04`（已记录访问日期/catalog/bundle sha256 与本地最小静态包替代路径）；VM 在线首收敛 57.8–59.6 s 受本机慢网络影响（非解码器性能）；`citadel_512.vgm` 页数 +0.51% 略超名义 0.5% 如实记录；跨引擎像素 SSIM/PSNR 不报告。

## 8. 遗留问题清单（→ M2 #1059–#1065）

> 数据表 2：每项含优先级（P0 阻断 M2 关键路径 / P1 重要 / P2 常规）、影响、映射 M2 issue；**无口头遗留**。M2 issue 名称：#1059 流式加载与页缓存、#1060 编码/压缩优化、#1061 画质进阶、#1062 编辑器集成、#1063 工程化、#1064 发布与文档、#1065 虚拟几何单元测试与边缘情况覆盖。

| ID | 遗留问题 | 优先级 | 影响 | 映射 M2 issue |
|---|---|---|---|---|
| L1 | 流式加载与页缓存：HTTP Range 206 分片、Worker 解码池、GPU 页池淘汰/4 KB 共享 arena、feedback ring、多资产实例 | **P0** | 整包加载 7,148.7 ms 且主线程同步 decode/unpack ~5.7 s；页池 502.96 MiB 全量常驻；无法承载 107M 级多资产世界 | **#1059** |
| L2 | 编码/压缩优化：VGS1/WMT1/WTX1 运行时解码、rANS/VMZ8 优化、页打包与带宽、真实 PBR 贴图压缩管线 | **P1** | `.vgm` 147.05 MiB（12.25 B/源三角）虽可离线打包到 56.87 MiB VGS1（38.7%），但 M1 运行时不消费；无贴图/PBR 资产管线 | **#1060** |
| L3 | Hi-Z 两阶段遮挡剔除、逐三角形剔除 | **P1** | 遮挡场景存在过剩绘制；与 VM 场景级 GPU 效率口径差距无法对比 | **#1061** |
| L4 | Visibility Buffer + 8×8 tile 延迟材质解析 | **P1** | 仅最小 Lambert+腔体，无法解析贴图/法线/多材质；画质与 VM 延迟 PBR 有差距 | **#1061** |
| L5 | 阴影 / GTAO / 体积光 / 后处理 / 天空 / 水面 / hooks 与 feng3d 材质统一 | **P1** | 画面表现与 VM 5 世界差距明显；M1 仅做功能/正确性并排，不做画质指标 | **#1061** |
| L6 | 小物体精度复核与移动端/Android 兼容（VM issue #7/#9） | **P2** | M1 已去 100 m 常量并通过 0.1×/1×/10× 尺度；移动端/小物体极端场景未验证 | **#1061** |
| L7 | 多资产 / TRS 实例 / 多世界场景（107.48M / 253.2M） | **P1** | M1 仅单资产单缩放；无法做 5 个 demo 世界的同场景对比 | **#1059 / #1061 / #1063** |
| L8 | 编辑器集成：VirtualMeshAsset/组件、导入导出、编辑器面板 | **P2** | 业务侧无法在编辑器中配置/预览虚拟几何资产 | **#1062** |
| L9 | 跨 GPU / 浏览器 / Windows D3D12 / Android 验证矩阵 | **P1** | 当前性能/显存/正确性结论仅单机（RTX 3070 / Chrome 159 headless） | **#1063** |
| L10 | CI 性能门禁、e2e 视觉基线、CI 资产构建/多模型批处理 | **P1** | 回归只能手跑 `bench-virtual-mesh.mjs` / `virtualMeshVerify.mjs`；无自动门禁防性能/画面回退 | **#1063** |
| L11 | 整站/5 世界打包（`pack-static` 全量）、示例站点发布流水线 | **P2** | 当前仅单资产最小打包与单个示例页；全量站点/预览发布未接通 | **#1060 / #1063 / #1064** |
| L12 | 发布与文档：npm 包/版本、发布自动许可检查、全依赖许可审计、上游许可/commit 变更跟踪、迁移/回退说明、用户文档 | **P1** | 原型阶段未发布；`@feng3d/virtual-mesh` 仍为原型包，缺少发布侧合规与文档 | **#1063 / #1064** |
| L13 | 完整单元测试与边缘情况覆盖（异常资产/超大簇/非对齐页/多页边界/无 GPU 环境/示例 jsdom/ShaderReflect entryPoint/bindingResources raw/canvas usage/核心回归） | **P1** | M1 仅最小单测 15 条 + 21/21 验证 + 38/38 基准；回归保护不足（M1 不阻塞） | **#1065**（与 **#1063** 衔接） |
| L14 | `WGPUCanvasContext` 画布 usage 固定带 `STORAGE_BINDING`，需 `bgra8unorm-storage` | **P2** | 不支持该可选特性的适配器上显式 descriptor 路径失败（当前规避+明确回退） | **#1063**（修复）/ **#1065**（单测） |
| L15 | `WGPUShaderReflect` 不按 entryPoint 过滤、`getGPUDevice` 默认请求全部 features/不支持的 requiredFeatures 只 `console.error`、`webgpu.readBuffer` 额外 submit、`bindingResources` 不能整体传 reactive 代理 | **P2** | 多入口模块可能违反 ≤8 storage；默认请求全特性/性能口径不透明；feedback 若误用 readBuffer 会多提交；绑定写法易踩坑 | **#1065**（测试/边缘）/ **#1063**（工程化策略） |
| L16 | 静态网格基线 GPU timestamp 未插桩（N/A 为未插桩，非 timestamp-query 不可用） | **P2** | 无法同口径对比虚拟几何 vs 静态基线的 GPU Shade 耗时 | **#1063 / #1065** |
| L17 | 性能口径局限：单机单资产、headless 60 Hz vsync 上限、GPU timestamp 仅 Shade pass 且随频率波动（0.217–2.140 ms）、热缓存仅 Cache Storage 省 fetch（0.4%）、主线程同步 decode/unpack | **P2** | 性能结论不可外推到其他 GPU/浏览器/资产；需按 M2 基准重测 | **#1063**（跨机/基准）/ **#1059**（Worker/流式） |
| L18 | 内存占用高（页池 502.96 MiB + 静态基线 462.32 MiB；并发时本机曾提交内存吃紧） | **P1** | 移动端/低显存设备不可用；影响多任务/并发稳定性 | **#1059 / #1060 / #1065** |
| L19 | 合规门禁清单/审计文档口径同步：`scripts/check-license-compliance.mjs` 的 `REUSED_FILES` 与 `docs/virtual-mesh-compliance.md` §3.1 仍列 10 个复用文件，未纳入 #1055 新增复用 `packages/virtual-mesh/src/format/meshlet-decoder.ts`（该文件已登记于 `THIRD_PARTY_NOTICES.md` 且带修改声明，实际 Apache-2.0 义务已履行）；按负责人 2026-12-16 口径本任务不新增/不扩写许可检查、不阻断 | **P2** | 门禁对未来 `meshlet-decoder.ts` 文件头/登记漂移缺少逐文件校验（当前内容实际合规）；不影响 M1 验收 | **#1063 / #1064** |
| L20 | ✅ 已关闭（2026-12-17）：预览轻量资产与 URL 可达性——`feng3d-previews` Pages 已恢复正常并加固（Actions artifact 部署；item 113 加固 `pages.yml` 后部署 run `49870020520` success；旧 API `status=errored` 为 2026-12-10 legacy 记录，item 110 已关闭）；PR #1074 预览页回退真实原因是大资产 `/virtual-mesh/citadel_1024.vgm` 不在预览产物（404），已由 **#1076 的 PR #1078 修复并合并**（merge `b0dab0250`）：`citadel_128.vgm`（2.36 MiB，入库）+ `virtual-mesh/manifest.json` + `?asset=` 候选链；`preview/pr-1079/`、`pr-1078/`、`pr-1074/` 与主站示例页均 200/206，默认虚拟几何非回退（196,608 源三角形 / 3,520 簇 / 选中 1,169 / 绘制 136,493 / CPU 校验 PASS / 0 error/404）；剩余：旧预览清理/artifact 体积（约 2.47 GB，超 1 GB 指导值）优化 | **P2**（剩余仅运维优化） | 原 404/回退已修复并线上验证；10M+ 完整资产仍不入预览产物（预览默认轻量资产，可通过本地 `?asset=` 使用完整资产）；预览 artifact 体积增长影响部署时长 | **#1064 / #1063**（旧预览清理/部署体积优化；原 #1076 已关闭） |
| L21 | 本地 Windows `npm run lint:ci` 的既有宿主门禁 `check-editor-project-build.mjs` 计时波动 | **P2** | 本机偶发失败需重跑/以 CI 为准；不影响 Linux CI | **#1063** |
| L22 | ✅ 已关闭（2026-12-17）：#1075 同资源同相机 1:1 对比已完成并合并（PR #1079，merge `5191f695bf305838b464774b33007eb9f327610d`；#1075 已关闭；线上预览补验通过）；A1/A2 结果已回填本报告 §6.4.3、§12 与 PR #1077；剩余完整 5 世界同场景（107.48M/253.2M 多资产 + 贴图/PBR/Hi-Z/流式）转 M2 | **P2**（剩余转 M2） | Studio 单资产 1:1（A1 3.15M/2.36M + A2 12.58M）已闭合；完整 5 世界同场景与跨机/自动化基准仍待 M2 | **#1059 / #1060 / #1061 / #1063**（完整 5 世界同场景与基准）；**#1065**（单测/边缘） |

## 9. 阶段结论与下一步建议

### 9.1 明确阶段结论：**继续**（继续原型深化，进入 M2）

**理由**：

1. **M1 核心效果与验收闭合已成立**：①–⑥ 全部交付并合并；#1058 AC-1..AC-6 全部达成；10M+ 单资产在 feng3d 既有架构（WebGPU 单 device/单 submit/按需呈现、TSL、纯数据+Logic）下跑通解码→页池→compute 选层剔除→4 桶 indirect draw→TSL 着色最小闭环；同模型静态基线并排 IoU 0.9993–1.0000、0 WebGPU validation/console/page error；demo 步骤在冲刺分支复跑通过（§4.4）；**#1075 同资源同相机 1:1 对比（A1 3.15M/2.36M + A2 12.58M；FOV=48/1440×840 DPR=1；A1 111/111、A2 73/73 检查 PASS）已合并（PR #1079 / merge `5191f695…`，#1075 已关闭）并回填 §6.4.3**。
2. **能力边界清晰、差距已量化并全部映射 M2**：流式/编码/画质/编辑器/工程化/发布/测试逐项列入 §8（L1–L22，无口头遗留；L20 预览资产 404 与 L22 #1075 已关闭/转 M2 剩余项）；VM 对照口径、实测表、同视角并排、同资源 1:1 与差距表齐备（§6），没有方向性阻断或需推翻路线的发现。
3. **与负责人指示一致**：按负责人要求「完成 M1 后继续 M2」；#1057 按 2026-12-16 非商用口径「既有结果引用，暂不作为验收阻断项」；#1075 已完成并合并；#1076/PR #1078 修复预览资产 404 并已合并验证。

**不建议调整或暂停**：核心效果、同资源 1:1 与架构可行性已实证，遗留项均属 M2 产品化范围且已有清晰 issue 映射；`feng3d-previews` Pages 已恢复正常并加固（Actions artifact 部署；item 113 run `49870020520` success；旧 `status=errored` 为 legacy 历史记录，item 110 已关闭），PR #1074 预览回退真实原因为大资产 404，已由 #1076/PR #1078 修复并合并（`preview/pr-1079/1078/1074` 均 200，默认虚拟几何非回退；L20 关闭）；不影响 M1 结论。

### 9.2 下一步建议（M2 路线）

1. **优先启动 #1059（流式/页缓存）**：HTTP Range 206 + Worker 解码池 + GPU 页池淘汰/feedback，直接解决 7,148.7 ms 主线程加载与 502.96 MiB 常驻（L1/L18）；同步把静态基线改为延迟按需构建/可释放，降低内存峰值。
2. **并行推进 #1065（单元测试与边缘覆盖）+ #1063 基础工程化**：补齐异常资产/超大簇/非对齐页/多页边界/无 GPU 环境/示例 jsdom/ShaderReflect entryPoint/bindingResources/canvas usage 单测与边缘（L13–L16），并建立 CI 资产构建/基准/视觉基线（L10），防止原型能力回退；最小修复 `WGPUCanvasContext` usage 与 `WGPUCanvasContext`/`getGPUDevice` 已知风险（L14/L15）。
3. **按依赖推进 #1060 → #1061**：#1060 接入 VGS1/WMT1/WTX1 运行时解码与页打包/带宽优化、贴图压缩管线（L2/L11）；#1061 实现 Hi-Z 两阶段/逐三角形剔除/Visibility Buffer/延迟材质、阴影/后处理/材质统一（L3–L5）；随后 #1062 编辑器（L8）与 #1064 发布文档（L12），并修复/复核 #1057 合规自动化清单同步（L19）与发布许可检查。
4. **#1075 已回填，后续转 M2 剩余项**：同资产同相机 1:1 结果已写入本报告 §6.4.3/§12 与 PR #1077 正文（PR #1079 已合并、#1075 已关闭、线上预览补验通过）；下一步把完整 5 世界同场景（107.48M/253.2M 多资产 + 贴图/PBR/Hi-Z/流式）与跨机/自动化基准纳入 M2（#1059/#1060/#1061/#1063），不要提前宣称；旧预览清理/artifact 体积优化纳入 #1064/#1063。
5. **验收节奏**：M2 沿用本验收规范（七要素 + AC 闭合表 + 证据截图 + VM 口径分列 + M1/M2 边界）；性能数字继续以口径五件套记录（硬件/分辨率/方法/采样/统计量），不把 VM 公开 AMD 8060S 787 FPS 当作目标。

## 10. 许可合规（引用 #1057 既有结果）

> **按负责人 2026-12-16 口径（非商用）：既有结果引用；负责人已决定暂不作为验收阻断项。本任务不新增许可检查、不扩写许可文件、不因许可阻断。** 完整审计见 [virtual-mesh-compliance.md](./virtual-mesh-compliance.md)（#1057 / PR #1071）；第三方声明见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)；许可证副本见 [LICENSE-APACHE-2.0](../LICENSE-APACHE-2.0)；根 [LICENSE](../LICENSE)（MIT）。

| 合规项 | #1057 既有结果（2026-12-16 审计，供引用） | 验证命令/证据 |
|---|---|---|
| `LICENSE-APACHE-2.0` 副本 | 根 `LICENSE-APACHE-2.0` 11,357 B，sha256 `c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4`，与 VM 原件（commit `563e2b04…`）逐字节一致 | `node scripts/check-license-compliance.mjs`（99 项判据 0 失败）；`sha256sum` |
| `THIRD_PARTY_NOTICES.md` 登记 | 项目名、来源 URL、锁定 commit `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167`、Apache-2.0、署名 `ericflo/webgpu-virtual-mesh contributors`、上游无 NOTICE/无版权头事实、使用范围、逐文件修改说明与日期、未复用范围、CC0 说明；#1053 8 文件 + #1054 2 个 WGSL fixture + #1055 `meshlet-decoder.ts` 均已登记 | 同上；`THIRD_PARTY_NOTICES.md` |
| 修改声明覆盖 | 已入库复用/改写/原文 fixture（#1057 时 10 文件；另 #1055 新增 `packages/virtual-mesh/src/format/meshlet-decoder.ts` 已带声明头）文件头含「修改自 webgpu-virtual-mesh」+ 来源 URL + commit + 修改日期 + NOTICES 指针；`grep -rL` 缺少列表为空 | `grep -rL "修改自 webgpu-virtual-mesh" <文件清单>`（期望空）；脚本逐文件校验（注：脚本 `REUSED_FILES` 清单尚未同步 #1055 新文件，见遗留 L19，不阻断） |
| 商标与命名规避 | VM 相关新增源码/着色器/文档/示例/注释/截图标题禁用词 **0 命中**（`check-license-compliance.mjs` 当前扫描 542 文件）；统一使用「虚拟几何 / micro-LOD / cluster DAG」 | `node scripts/check-license-compliance.mjs`（0 命中）；本报告标题/正文/截图均无禁用词 |
| 软/硬件素材与 CC0 credits | 仓库内**无第三方素材文件**；上游 5 demo 世界 CC0/PD 素材未复用；`make-test-textures.py` 3 张合成贴图为原创；#1053 本地 `.vmesh2` 冒烟使用 Poly Haven `coastal_cliff_01`（CC0 1.0，<https://polyhaven.com/a/coastal_cliff_01>）仅本地、不随仓库分发，credits 已登记 | [virtual-mesh-compliance.md](./virtual-mesh-compliance.md) §7；`THIRD_PARTY_NOTICES.md` |
| feng3d 自身 MIT 与包许可 | 根 `LICENSE`（MIT）未改动（sha256 `fe1e2df99cbb11f3c5fb9adb89f840dbfb8485360f96b170ea02a751a2c960ae`）；`@feng3d/webgpu` 与 `packages/virtual-mesh` 声明 MIT；VM 原文 fixture 仅在 `test/`，不进发布包 | `git diff --exit-code master -- LICENSE`；`check-license-compliance.mjs`；`release:dry-run` |
| 打包/文档门禁 | #1057：`check-docs-links` 通过、`release:dry-run -- --force --no-build` 通过（23 包预演）；#1055 新包由 CI 版本号与部署门禁校验 | #1057 文档 §8；本报告 §11 |

**报告自身合规**：本报告引用 VM 源码/数字/截图/素材均标注来源（commit `563e2b04…` / 在线 demo URL + 日期）与 Apache-2.0；全文/截图标题/示例无禁用商标字样；本任务**未新增复用/改写 VM 代码**（无需新增 `LICENSE-APACHE-2.0`/NOTICES/修改声明），仅引用既有结果与证据；不暗示上游为 feng3d 背书。

**PR 合规自检清单（#1058）**：

- [x] 阶段报告引用 #1057 合规结果与自检清单，并将「许可合规」作为独立行纳入冲刺验收总表（§3.2）
- [x] 报告列出复用/改写清单许可映射或链接到 #1057 结果（§10 + [compliance](./virtual-mesh-compliance.md) + [prototype](./virtual-mesh-prototype.md) §1）
- [x] 报告/截图/素材引用 VM 内容均标注来源与 commit/日期（§6/§12）
- [x] 报告/截图标题无禁用商标字样（`check-license-compliance.mjs` 0 命中；本报告未引入）
- [x] 本任务未新增复用/改写（无需新增许可文件/声明）；既有合规结果按负责人口径引用、不作为阻断项
- [x] `node scripts/check-docs-links.mjs` 通过（结果见 §11）

## 11. 门禁与 CI 结果

### 11.1 本地门禁（2026-12-17，冲刺分支 `feat/virtual-mesh-sprint-report`，Node 22.24.0）

```text
命令：node scripts/check-docs-links.mjs              结果：通过（98 个文件、739 条相对链接、坏链 0 条）
命令：npm run types:packages                          结果：通过（25 个包的 types 全部成功 + webgpu-examples + feng3d-examples tsc 0 error）
命令：npm run lint:ci                                 结果：通过（prelint:ci 全通过 + eslint 0 error / 0 warning；本机沙箱将 TEMP/TMP 指向工作区临时目录后 exit 0）
命令：node scripts/check-license-compliance.mjs       结果：通过（99 项判据、失败 0 项；既有门禁，未新增许可检查）
命令：node scripts/check-doc-refs-in-code.mjs         结果：通过（2762 个文件、241 处引用全部可解析；本地含临时目录，计数非 CI 权威口径）
命令：npx vitest run packages/virtual-mesh            结果：3 files / 15 tests passed（可选，不阻塞 M1；完整单测/边缘覆盖留 M2 #1065）
Demo 复跑（VirtualMeshMetricsDemo）：HUD 数值与 #1056 一致；verify PASS（0/0/0）；console 0 error / page 0 error / 2 warning；见 §4.4
```

- `node scripts/check-docs-links.mjs`：通过（98 个文件、739 条相对链接，坏链 0 条）。
- `npm run types:packages`：通过（25 个包的 types 全部成功 + webgpu-examples + feng3d-examples tsc 0 error）。
- `npm run lint:ci`：通过（prelint:ci 全通过 + eslint 0 error / 0 warning；本机沙箱需将 TEMP/TMP 指向工作区临时目录）。
- `node scripts/check-license-compliance.mjs`：既有门禁通过（99 项 0 失败；仅引用既有结果，未新增检查）。
- `node scripts/check-doc-refs-in-code.mjs`：通过（本地 2762 个文件、241 处引用；本地含临时目录，非 CI 权威口径）。
- `npx vitest run packages/virtual-mesh`：可选（不阻塞 M1），3 files / 15 tests passed。
- Demo 复跑：§4.4（verify PASS、0 error、HUD 数值与 #1056 一致）。

### 11.2 GitHub CI（Draft PR #1077）

- PR：[feng3d-labs/feng3d#1077](https://github.com/feng3d-labs/feng3d/pull/1077)（Draft，`Refs #1058`，不关闭 issue；`feat/virtual-mesh-sprint-report` → `master`；未合并 master、未 force push、未关闭 #1058）。
- 合并与回填：普通 merge 合入 `origin/master` `5191f695bf305838b464774b33007eb9f327610d`（#1079/#1075 合并后；同时含 #1078/#1076、Pages 加固等 master 文件），merge 提交 `662682c64`；解决唯一冲突 `docs/README.md`（保留本分支 `virtual-mesh-sprint-report.md` 行与 master `virtual-mesh-same-asset.md` 行）；随后回填 #1075 与本任务更新的报告提交（最终 head 见 PR #1077 正文）。
- CI 历史（均 `pull_request` 事件，Draft 下 PR 预览按 #1069 规则跳过）：run `49874409825`（head `00a8c10d6`，回填 #1075 后）**success**——质量门禁 pass（5m46s）、编辑器（lint + 类型检查）pass（35s）、编辑器（浏览器 e2e）pass（3m46s）；run `49853448653`（head `3ef301ae3`）**success**（4m49s / 45s / 3m35s）；run `49850905978`（head `6deba982b`）**success**（6m13s / 43s / 3m17s）；run `49849518595`（head `18180f559`）**success**（5m53s / 40s / 3m29s）。
- 本报告最后仅回填链接 200 实测措辞的文档提交会使 head 略前移并重新触发 CI；最终 head 与最新 CI run 以 PR #1077 正文/checks 为准（`gh pr checks 1077` 全绿）。

### 11.3 链接可达性核对（2026-12-17 最终更新，负责人「所有链接必须实际可访问」要求）

- **仓内相对链接**：`node scripts/check-docs-links.mjs` 通过（98 个文件、739 条相对链接、坏链 0）。
- **报告与 PR 正文外部链接**：用 Node `fetch` 对报告 + PR 正文全部外部 URL 逐一探测，**全部实测 HTTP 200（HEAD 实测 125/125 项成功，0 失败；Range 探测返回 206）**，核对时间 `2026-12-16T18:40:27Z`；包括 GitHub issue/PR/commit/tree/raw、`pr-screenshots/1075/`（40 文件）与 `1079/`（5 文件）证据、`1058/` 证据、VM 仓库/在线 demo、Poly Haven 等；完整清单、状态与时间见证据 [`1058-link-check-v2.txt`](https://raw.githubusercontent.com/feng3d-labs/feng3d/924c4bc58c7b812334f32a41259f6fcb9c29de04/1058/1058-link-check-v2.txt)（本文件与 v3 新图推送后已复核）。
- **`pr-screenshots/1058/` 证据链接**：既有 10 图 + `1058-demo-rerun.json` / `1058-demo-console.log` / `1058-gates.txt`（commit `6b136cc4…`）、`1058-03a-vm-comparison-tables-v2.png` / `1058-link-check.txt`（commit `200822060a…`）及本次新增 `1058-01-report-overview-v3.png` / `1058-02-sprint-acceptance-table-v3.png` / `1058-03a-vm-comparison-tables-v3.png` / `1058-link-check-v2.txt`（commit `924c4bc58c7b812334f32a41259f6fcb9c29de04`）均实测 HTTP 200（HEAD/Range 均为成功状态）。
- **预览站核对（2026-12-17 实测，Node fetch，全部 HTTP 200）**：`https://feng3d-labs.github.io/feng3d-previews/`、`preview/pr-1079/`（入口、目标页、`meta.json`、`manifest.json`、`citadel_128.vgm` 2,470,327 B）、`preview/pr-1078/`（入口、目标页、`meta.json`、`citadel_128.vgm`）、`preview/pr-1074/`（入口、目标页、`meta.json`）、旧目录 `preview/pr-1070|1071|1051|1049|1068/meta.json` 均 HTTP 200；主站示例页 `https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshMetricsDemo.html` 及其 `virtual-mesh/manifest.json`、`virtual-mesh/citadel_128.vgm` 均 200。`preview/pr-1079/` 默认打开已由 #1079 用 headless Chrome WebGPU 复验：`isReady=true / isFallback=false`（虚拟几何非 Cube 回退；`source=preview-fallback`，轻量资产 196,608 源三角形 / 3,520 簇 / 10 LOD / 选中 1,169 / 绘制 136,493 / 剔除率 66.79%；CPU 参考校验 PASS，0 console/page/validation error、0 个 ≥400 响应）；`?asset=../../virtual-mesh/citadel_128.vgm&fov=48&hud=0` 走 `source=asset-param`；证据 `pr-screenshots/1079/` @ `df808f73…`。Pages 发布链路已恢复并加固（Actions artifact 部署；item 113 加固 `pages.yml` 后部署 run `49870020520` success；旧 legacy `status=errored` 为历史记录，item 110 已关闭）。
- **已无待验证的公开链接**：#1075 已合并/关闭、其预览与 1075/ 证据均 HTTP 200；#1078 已合并、预览轻量资产 URL 均 200；后续仅旧预览清理/artifact 体积优化（不改变现有链接）。

## 12. 截图与数据清单（#1058 必须附的证据）

## 12. 截图与数据清单（#1058 必须附的证据）

### 12.1 数据与文本证据

| 编号 | 内容 | 位置 |
|---|---|---|
| 数据表 1 | 量化汇总表（加载 / rAF 帧时 / GPU timestamp / 显存页池 / 簇与 LOD / 资产大小 / 静态基线对照，含环境与口径） | 本报告 §5（数据表 1a–1e）+ `docs/benchmarks/1056-virtual-mesh-metrics.json` / `.csv` / `-samples.csv` |
| 数据表 2 | 遗留问题清单（问题 / 优先级 / 影响 / 映射 M2 #1059–#1065） | 本报告 §8（L1–L22） |
| 文本证据 | 最终门禁结果（类型/lint/docs links/license；vitest 可选不阻塞）；demo 复现步骤；阶段结论与理由；①–⑥ 产出链接清单；链接可达性核对 | §4、§2、§9、§11；`pr-screenshots/1058/1058-demo-rerun.json`、`1058-demo-console.log`、`1058-link-check-v2.txt` |
| 同资产 1:1 数据（#1075） | 同资产对齐表、相机校验、A1 6 pose + A2 4 pose 指标、加载/显存、并排图 | [virtual-mesh-same-asset.md](./virtual-mesh-same-asset.md)；[1075-same-asset-metrics.json](./benchmarks/1075-same-asset-metrics.json) / [.csv](./benchmarks/1075-same-asset-metrics.csv) / [-samples.csv](./benchmarks/1075-same-asset-metrics-samples.csv)；[1075-same-asset-a2-metrics.json](./benchmarks/1075-same-asset-a2-metrics.json) / [.csv](./benchmarks/1075-same-asset-a2-metrics.csv) / [-samples.csv](./benchmarks/1075-same-asset-a2-metrics-samples.csv)；`pr-screenshots/1075/`（commit `cdcdae2c…`）；本报告 §6.4.3 |
| ①–⑥ 产出链接 | #1052–#1057 文档/代码/PR/数据（另含 #1075/#1076 支撑） | §2、§3.3、§5.6；`docs/virtual-mesh-*.md`、`docs/benchmarks/*` |

### 12.2 截图清单（`pr-screenshots` 分支 `1058/`，commit-pinned raw 链接 + caption）

> 生成方式：文档渲染截图用 `markdown-it` 本地渲染本报告为 HTML，Chrome 159.0.8154.60 headless 截图（无 GPU，文档渲染）；demo 复跑截图用 Playwright 1.62.0 + Chrome 159.0.8154.60 headless（WebGPU，`--enable-unsafe-webgpu --enable-features=Vulkan,WebGPU --ignore-gpu-blocklist`）打开 `VirtualMeshMetricsDemo` 截取。所有截图均无弹窗/无可见窗口；像素统计背景判定：文档图背景 `#ffffff` 容差 8，demo 图背景 `#080a0d` 容差 10。截图不入源码仓库，仅存 `pr-screenshots` 分支 `1058/`。

| 图号 | 文件 | 内容 / caption | 尺寸 | 非背景像素占比 | 链接（commit-pinned raw） |
|---|---|---|---:|---:|---|
| 图 1（v3） | `1058-01-report-overview-v3.png` | 阶段报告渲染截图：报告标题/状态/目录（报告链接 `docs/virtual-mesh-sprint-report.md`）+ §2 ①–⑥/#1075/#1076 交付物汇总表 + §5.0–§5.3 量化结果表摘录 + §6.1 口径说明表 / §6.2 实测帧时·显存·加载表（2026-12-17 回填 #1075 后重生成）；文档渲染无 GPU / Chrome 159.0.8154.60 / Windows 10 Pro 19045 / 1440 宽 / 分支 feat/virtual-mesh-sprint-report（PR head 见 PR 正文） / 2026-12-17；v1/v2 保留在同目录作历史证据 | 1440×5325 | 29.69% | `https://raw.githubusercontent.com/feng3d-labs/feng3d/924c4bc58c7b812334f32a41259f6fcb9c29de04/1058/1058-01-report-overview-v3.png` |
| 图 2（v3） | `1058-02-sprint-acceptance-table-v3.png` | 冲刺验收总表与逐项自评（目标/AC | 达成/部分/未达成 | 证据链接/图号 | 原因/后续 issue）；含 AC-1..AC-6 闭合、G9 #1075 达成、并行补充 #1075 ✅ 达成、预览修复 #1076/#1078 ✅ 达成与「许可合规」独立行；同上文档渲染环境 / 分支 feat/virtual-mesh-sprint-report（PR head 见 PR 正文）；v1/v2 保留作历史证据 | 1440×1710 | 20.26% | `https://raw.githubusercontent.com/feng3d-labs/feng3d/924c4bc58c7b812334f32a41259f6fcb9c29de04/1058/1058-02-sprint-acceptance-table-v3.png` |
| 图 3a（v3） | `1058-03a-vm-comparison-tables-v3.png` | 「与 webgpu-virtual-mesh 对照」章节摘录：6.1 口径说明表 + 6.2 实测帧时/显存/加载表 + 6.6 差距→M2 映射表（2026-12-17 回填 #1075/更新基础设施与修复说明后重生成：#1075 已合并、#1076/PR #1078 已修复、完整 5 世界同场景留 M2）；同上文档渲染环境 / 分支 feat/virtual-mesh-sprint-report（PR head 见 PR 正文）；v1/v2 保留在同目录作历史证据 | 1440×2061 | 27.73% | `https://raw.githubusercontent.com/feng3d-labs/feng3d/924c4bc58c7b812334f32a41259f6fcb9c29de04/1058/1058-03a-vm-comparison-tables-v3.png` |
| 图 3b | `1058-03b-vm-side-by-side.png` | 同视角并排拼图：上=同模型同视角（虚拟几何 vs 静态网格基线，复用 `1056-07-vs-static-view-a.png`）；下=与 VM 在线 demo 最接近视角并排（复用 `1056-05-vs-vm-side-by-side-v2.png`，标注同机但不同场景/资产/口径、不可直接比较）；Chrome 159.0.8154.60 headless / Windows 10 Pro 19045 / NVIDIA RTX 3070 / 原始 1440×840 DPR=1 / 2026-12-16 采样，拼图 2026-12-17 / 分支 feat/virtual-mesh-sprint-report（PR head 见 PR 正文） | 2924×1977 | 92.17% | `https://raw.githubusercontent.com/feng3d-labs/feng3d/6b136cc462be6a080b3bc573b381f37e92b74a39/1058/1058-03b-vm-side-by-side.png` |
| 图 4 | `1058-04-demo-overview-hud.png` | 最终 demo 复跑：`VirtualMeshMetricsDemo` 视角 A 全貌 + HUD + 诊断面板（0 error；源三角形 12,582,912 / 选中簇 21,106 / 绘制三角形 2,209,710 / 剔除率 90.68%）；Chrome 159.0.8154.60 headless / Windows 10 Pro 19045 / NVIDIA RTX 3070（nvidia/ampere）/ 1440×840 DPR=1 / `citadel_1024.vgm` / 2026-12-17 / 分支 feat/virtual-mesh-sprint-report（PR head 见 PR 正文） | 1440×840 | 22.23% | `https://raw.githubusercontent.com/feng3d-labs/feng3d/6b136cc462be6a080b3bc573b381f37e92b74a39/1058/1058-04-demo-overview-hud.png` |
| 图 5 | `1058-05-demo-view-a.png` | 最终 demo 复跑：固定视角 A 全貌（带 HUD）；同上环境/分支 feat/virtual-mesh-sprint-report（PR head 见 PR 正文） | 1440×840 | 22.24% | `https://raw.githubusercontent.com/feng3d-labs/feng3d/6b136cc462be6a080b3bc573b381f37e92b74a39/1058/1058-05-demo-view-a.png` |
| 图 6 | `1058-06-demo-view-b.png` | 最终 demo 复跑：固定视角 B 近景（细簇，带 HUD）；同上环境/分支 feat/virtual-mesh-sprint-report（PR head 见 PR 正文） | 1440×840 | 84.72% | `https://raw.githubusercontent.com/feng3d-labs/feng3d/6b136cc462be6a080b3bc573b381f37e92b74a39/1058/1058-06-demo-view-b.png` |
| 图 7 | `1058-07-demo-view-c.png` | 最终 demo 复跑：固定视角 C 远景（粗簇，带 HUD）；同上环境/分支 feat/virtual-mesh-sprint-report（PR head 见 PR 正文） | 1440×840 | 11.14% | `https://raw.githubusercontent.com/feng3d-labs/feng3d/6b136cc462be6a080b3bc573b381f37e92b74a39/1058/1058-07-demo-view-c.png` |
| 图 8 | `1058-08-demo-static-view-a.png` | 最终 demo 复跑：同模型同视角静态网格基线（ForwardRenderer）模式 + HUD；同上环境/分支 feat/virtual-mesh-sprint-report（PR head 见 PR 正文） | 1440×840 | 22.24% | `https://raw.githubusercontent.com/feng3d-labs/feng3d/6b136cc462be6a080b3bc573b381f37e92b74a39/1058/1058-08-demo-static-view-a.png` |
| 图 9 | `1058-09-demo-fallback-nowebgpu.png` | 回退检查：`?no-webgpu=1` 明确提示面板（0 error）；同上环境/分支 feat/virtual-mesh-sprint-report（PR head 见 PR 正文） | 1440×840 | 1.03% | `https://raw.githubusercontent.com/feng3d-labs/feng3d/6b136cc462be6a080b3bc573b381f37e92b74a39/1058/1058-09-demo-fallback-nowebgpu.png` |
| 附加 | `1058-demo-rerun.json` / `1058-demo-console.log` / `1058-gates.txt` / `1058-link-check.txt` / `1058-link-check-v2.txt` | 本次 demo 复跑原始记录（环境/HUD/GPU 统计/CPU 参考校验/回退检查/console 事件/截图像素统计）、console 日志、本地门禁结果摘要、链接可达性核对记录（v1 基线 + v2 最终：报告/PR 外部链接、证据 raw、预览站页面/资产实测状态与时间） | — | — | `https://raw.githubusercontent.com/feng3d-labs/feng3d/6b136cc462be6a080b3bc573b381f37e92b74a39/1058/1058-demo-rerun.json`、`.../1058-demo-console.log`、`.../1058-gates.txt`；链接核对 v1：`https://raw.githubusercontent.com/feng3d-labs/feng3d/200822060a585a57aedc95126122a49fb5e8adb7/1058/1058-link-check.txt`；v2：`https://raw.githubusercontent.com/feng3d-labs/feng3d/924c4bc58c7b812334f32a41259f6fcb9c29de04/1058/1058-link-check-v2.txt` |
| 引用（#1075/#1079） | `pr-screenshots/1075/`（commit `cdcdae2c8b6883ef6943f0c2025a272f847f3234`）与 `1079/`（commit `df808f73a0e4ff901b47e55a15f6d3545ce9de79`） | #1075 同资产同相机 1:1 并排/HUD/单侧 clean 截图 36 张 + 4 份日志；#1079 线上预览补验 4 PNG + JSON；本报告 §6.4.3 内嵌关键并排图，raw 前缀 `https://raw.githubusercontent.com/feng3d-labs/feng3d/cdcdae2c8b6883ef6943f0c2025a272f847f3234/1075/` 与 `https://raw.githubusercontent.com/feng3d-labs/feng3d/df808f73a0e4ff901b47e55a15f6d3545ce9de79/1079/` | — | — | 同上 commit-pinned raw 前缀；#1075 文档见 `docs/virtual-mesh-same-asset.md` |
| 引用 | `pr-screenshots/1056/`、`1055/`、`1054/`、`1057/`、`1052/` | ①–⑥ 既有截图证据（#1052 `c32ffc69…`、#1054 `849502fc…`、#1055 `9ec16a29…`、#1056 `a11ab7fa…` 及 #1057 目录；不重复计入 `1058/`） | — | — | `https://github.com/feng3d-labs/feng3d/tree/a11ab7fa8e2a553cadb5de9f74a0e2aae650ccd4`（1056/1055/1054/1057 同分支历史提交） |

> 图 3b 复用 `pr-screenshots/1056/` 的 `1056-07-vs-static-view-a.png` 与 `1056-05-vs-vm-side-by-side-v2.png`（原始截图元数据见 [virtual-mesh-benchmarks.md](./virtual-mesh-benchmarks.md) §5.6）；图 1/2/3a（v3）为 2026-12-17 回填 #1075/更新基础设施与修复说明后重生成的报告渲染摘录（v1/v2 保留在同目录作历史证据）；同资产同相机 1:1 并排图直接引用 `pr-screenshots/1075/`（commit `cdcdae2c…`）并内嵌于 §6.4.3。

### 12.3 PR 正文与验收步骤映射

PR 正文（Draft，`Refs #1058`）按验收规范七要素模板组织，包含：目标 / 范围与非目标 / 验收标准（AC-1..AC-6 闭合表）/ 验收步骤（环境、构建、复现、期望现象、截图与数据清单）/ 与 webgpu-virtual-mesh 对照（含 #1075 同资源同相机 1:1）/ 许可合规自检 / 风险与遗留（映射 M2）/ 链接可达性核对 / 审查清单。本报告 §3.2 即 PR 的 AC 闭合表来源，§4 即 PR 的 Demo 复现步骤，§6.4.3 即 PR 的同资源 1:1 结果来源，§12.2 为 PR 内嵌截图清单；§11.3 为链接可达性核对记录。

> **#1075 回填记录（2026-12-17 完成，已无待补项）**：#1075 已合并入 master（PR #1079，merge `5191f695bf305838b464774b33007eb9f327610d`；#1075 已关闭；线上预览补验通过），本节与 §6.4.3 已回填 A1/A2 真实对齐表、相机校验、指标表、并排图与结论/限制；§3.1 G9、§3.2 并行补充行、§8 L22、§11.2/§11.3、§12.1/§12.2 均已同步更新；完整 5 世界同场景与跨机/自动化基准转 M2 #1059/#1060/#1061/#1063，旧预览清理/artifact 体积优化转 #1064/#1063。

---

**报告维护**：本文档为 M1 阶段报告（现行）。①–⑥、#1075 与 #1076 的细节以各自文档为准（如有差异以各文档最新版为准）；本报告数字取自已合并的 `docs/benchmarks/1056-virtual-mesh-metrics.json`/`.csv`、`docs/benchmarks/1075-same-asset*-metrics.*` 与 #1053/#1055/#1075 文档，未重跑原始性能采样（2026-12-17 仅按 §4.2 复跑 demo 并核对 HUD 数值与 0 error，见 §4.4）；#1075 同资产 1:1 数据按 `docs/virtual-mesh-same-asset.md` 与 `1075-same-asset*-metrics` 引用，不另行重算。`docs/README.md` 已登记本报告与 #1075 文档。
