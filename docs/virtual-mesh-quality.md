# 虚拟几何画质进阶 Phase A + Phase B（M2 #1061）：Hi-Z 两阶段遮挡剔除 / Visibility Buffer / PBR 材质·阴影·后处理·天空盒最小统一 / 逐三角形剔除+间接绘制 / 移动端·Android 与 10M+ 画质验收

> 本文档 §1–§15 为 **Phase A**（PR #1084，合并 `30b1aeb3`）记录；**Phase B**（PR 详见仓库 PR 列表，Refs #1061）实现与验收数据见 **§16 起**。Phase B 在 Phase A 基础上补齐：PBR 材质/贴图完整整合（VTC1 四通道 + 金属度粗糙度 BRDF + mip/采样/色彩空间 + 光照/环境参数）、虚拟几何方向光自阴影（深度贴图 + PCF 3×3 + 纹素归一化偏置）、HDR 后处理链（rgba16float + ACES/Reinhard + sRGB + 混合叠加）、保留主 pass 背景/天空盒 + 半球环境光/解析 IBL 最小统一、逐三角形剔除 + DrawIndirect 间接绘制、移动端低/中/高档位评估与 10M+（`citadel_1024.vgc`）画质/遮挡/PBR/阴影对比验收。

- 日期：2026-12-17（CST）
- 任务：feng3d M2 #1061 Phase A（#1059/#1060 已合并入 base `b218d7ee8` 后继续）
- 工作分支：`feat/virtual-mesh-m2-quality`（base `origin/master = b218d7ee8`）
- 关联 issue：Refs #1061（本 PR 为 Phase A，**不关闭** #1061；完整阴影/后处理统一、移动端真机验证等留 Phase B）
- 关联文档：[`virtual-mesh-runtime.md`](./virtual-mesh-runtime.md)（M1 #1055 运行时闭环）、[`virtual-mesh-codec.md`](./virtual-mesh-codec.md)（M2 #1060 VGC1/VGS1 编解码）、[`virtual-mesh-streaming.md`](./virtual-mesh-streaming.md)（M2 #1059 Range 流式/页池）、[`virtual-mesh-tests.md`](./virtual-mesh-tests.md)（单测清单）
- 参考：webgpu-virtual-mesh（commit `563e2b04`，Apache-2.0；**仅借鉴公开算法思路/阈值语义**——Hi-Z 最大深度金字塔、r32uint visibility buffer、8×8 tile 延迟解析、VM #9 小物体尺度风险、VM #7 移动端现象；**未复制其 WGSL/TS 代码**，全部 TSL/TS 为 feng3d 原创，见 [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md)）
- 自动验收脚本：`packages/feng3d/examples/src/renderer/virtualMeshQualityVerify.mjs`（Node 22 + Playwright + 本机 Chrome headless；50 项检查）
- 截图/数据清单：见 §11（PR 正文嵌入 `pr-screenshots` 分支 commit-pinned raw 链接；仓库不入库截图）
- **历史环境字段说明**：§8.2/§10/§11/§13/§17/§21 等 Phase A/B 历史记录中保留的 `RTX 3070` 等具体 GPU 型号/驱动为当时作者自述，未在本 PR 复核，不作为当前 Phase C 证据口径；Phase C 仅使用可证字段 `adapter=nvidia / ampere /  /`、Chrome 159.0.8154.60 headless、1440×840、Node v22.24.0（见 §23）。

---

## 1. 结论摘要

1. **Hi-Z 两阶段遮挡剔除 + 二次补洞（核心）已实现并 GPU 实测**：
   - 每帧流程：`reset → Hi-Z(上一帧)构建 → 阶段一 cull（上一帧相机 + 上一帧 Hi-Z 粗测，被遮挡写 occludedCandidates）→ finalizeP1 → 深度预通道（depth prepass，只渲阶段一可见簇）→ Hi-Z(当前帧)构建 → 阶段二 phase2（当前帧相机 + 当前帧 Hi-Z 复测候选：仍遮挡计入最终剔除；否则补洞回选并置高 bit）→ updateOcclusionState（记录本帧相机/view-proj 与维度有效位）→ finalize（4 桶间接参数 + 统计快照）→ streaming feedback（#1059 保持）`；
   - 双金字塔 **上一帧 / 当前帧**（storage buffer `array<f32>`，头部 64 float 元数据 + 各级 `ceil` 半缩 maxDepth；避免非 2 次幂 mip 视图别名问题）；
   - **二次补洞正确性保证**：最终选中集合 = 基础可见簇中「未被当前帧 Hi-Z 保守遮挡」的全部簇；阶段一使用过期/错误 Hi-Z 只会影响性能与阶段一计数，**不会漏画**；
   - **GPU 回读 vs CPU 参考逐簇一致**（同输入：回读 GPU Hi-Z、相机、参数）：`default / near / mid / far` 四个视角 0 missing / 0 extra / 0 bucket mismatch / 0 parent-child conflicts，阶段一/补洞/最终剔除计数完全一致（见 §10 数据表）；
   - **漏画/画质无差异**：同视角遮挡开/关，visibility buffer **逐像素差异 0**（475,633 covered 像素完全一致）；画布截图逐像素差异 **0**（1,209,600 像素 `diffPixels=0, maxDiff=0`）；最终选中簇 695（开）vs 1365（关），差 670 = 最终遮挡剔除 670；
   - **关闭开关回退基线**：`VirtualMeshScene.occlusionCulling=false` 走 M1 基线 pass 列表（reset→cull→finalize→updateState→feedback）与 clear-depth shade 管线，CPU 基线校验通过、无 occlusion 载荷，画布与开启时逐像素一致。
2. **可视化调试模式与量化数据已实现**：
   - 调试模式扩展为 10 种：既有 6 种（着色/簇色/LOD/线框/法线/腔体）+ `occlusion`（阶段一可见=冷蓝灰 / 阶段二补洞回选=亮橙红，离散大视角跳变帧 `phase1Occluded=848, phase2Rescued=784, final=64`，截图可见橙色补洞区域）、`hiz`（Hi-Z mip0 深度热图）、`visbuffer`（r32uint visId 簇/三角形伪彩色）、`tiles`（8×8 tile 分类：空/部分/全覆盖 + 边界红描边 + 网格线）；
   - HUD 新增遮挡剔除（开/关、阶段一剔除、补洞回选、最终剔除、Hi-Z 预热提示、Hi-Z 尺寸/mip 数）、Visibility Buffer/tile 分类（非空/部分/全覆盖/空/边界/covered/padded 尺寸）、overdraw proxy（vis pass 片元调用/像素、/covered）、CPU 参考校验两阶段明细、Hi-Z 单调性校验、移动端评估结论；
   - 调试 API `window.__vm` 新增 `setOcclusion` / `setVisibilityBuffer` / `requestRender` / `verifyVisibilityReference` / `verifyHizConsistency` / `getMobileCompatReport`，runtime 新增 `readVisibilityBuffer` / `readResolvedAttributes` / `verifyVisibilityReference` / `readHizPyramid` / `readHizRawData` / `getMobileCompatReport`。
3. **Visibility Buffer / 材质解析最小闭环已打通**：
   - `r32uint` Visibility Buffer 写入（`visId = ((clusterId+1) << 7) | triIndex`，高 bit 补洞标记在渲染侧掩码）与 `readPixels` 读回（顺带修复 `@feng3d/webgpu` `readPixels` 对 r32float/r32uint 等多字节格式的 TypedArray 拷贝越界 bug）；
   - 8×8 tile 分类（GPU 每线程 tile 64 texel 循环 → `tileWords`；空/部分/全覆盖 + 边界标志 + covered/valid 像素计数）与 CPU 对 GPU 回读 visBuffer 的分类 **逐字一致（0 差异）**；
   - 延迟材质解析（GPU 8×8 工作组按 tile 逐像素解码：三角形 id、重心坐标、NDC 深度、法线、腔体、派生切空间 UV、材质槽索引 `clusterId % materialCount`、属性；输出 3×vec4/像素到 8×8 对齐 padded 缓冲；空 tile/越界像素显式清零）；
   - CPU 参考（对 GPU 回读 visBuffer 逐像素解析）vs GPU resolve 全屏逐像素对比：`475,633 covered` 像素 **0 差异**（容差 5e-3，实测最大绝对差 1.90e-3，f32 vs f64 舍入）；边界视口 `1430×830`（padded `1432×832`, 282 边界 tile）`zeroMismatchPixels=0, mismatchPixels=0`；空场景全 0；超 1 万条 GPU/CPU 测试断言见 `quality.spec.ts`；
   - Phase A 明确占位：材质槽用 `clusterId % materialCount`、UV 用切空间派生坐标（无贴图数据依赖）；真实 PBR 贴图/多材质槽留 #1060 Phase B / #1061 Phase B。
4. **小物体精度与移动端给出结论 + 最小修复**：
   - **最小修复（已落地 + 单测）**：投影误差最小有效距离由绝对 `1e-4` 改为相对模型尺度 `0.0001 * max(modelScale, 1e-9)`（GPU cull 与 CPU 参考同步），消除 0.1×/极小尺度下近距投影误差被固定下限压小的风险；Hi-Z 深度偏置改为 NDC 相对量 `1e-5 + 5e-4*(1-maxDepth)` + 0.5 px 屏幕保护带（与模型尺度无关）；`quality/scale-constants.ts` 集中审计表；
   - **尺度实测**：`0.1× / 1× / 10×` 归一化视角下 1× 与 10× 选中簇/三角形/4 桶 **完全一致**（764 / 88,855 / [63,10,34,657]），0.1× 差 1 个阈值边界簇（763 / 88,727；f32 舍入，见 §7），三个尺度 GPU 均与 CPU 参考逐簇一致；
   - **移动端/Android 结论**（纯函数评估 `quality/mobile-compat.ts` + 文档 §8）：本机无 Android 设备无法真实机实测；给出 WebGPU 1.0 Core 约束检查（storage buffer/绑定上限、可选特性 `bgra8unorm-storage` 是现有 `@feng3d/webgpu` 画布 usage 依赖、`timestamp-query` 可选、大资产 128 MiB 绑定上限需流式/分页、整包解码内存峰值、r32float/r32uint/depth32float 格式均为 Core 必需；VM #7「Android 半数三角形不渲染」在本仓实现下无逐三角形剔除/indirect-first-instance 依赖，已把 4 桶 indirect 参数不变量与 CPU/GPU 回读校验固定；真机验证留 Phase B / #1063）。桌面实测评估：`pass=7, warn=2, fail=0`。
5. **与 feng3d 阴影/后处理/天空盒统一**：Phase A **明确旁路边界**（§4）并给出 Phase B 兼容方案；虚拟几何 pass 仍在 `main` 之后独立渲染，不参与 ForwardRenderer 的阴影贴图/GTAO/后处理/天空盒采样；小物体/移动端相关的 5 个 feng3d 管线常量逐项登记在 `VM_SCALE_CONSTANT_AUDIT` 与 §7。
6. **兼容与门禁**：静态/流式（VGC1 Range + Worker + 页池 feedback）路径保持兼容（feedback pass 在两阶段之后运行，读取最终 4 桶选中簇）；无 WebGPU / 缺资产回退与 M1 一致；现有示例不回归；静止 60 rAF 按需提交测试通过（`submitCount 47→47, version 7129→7129`）；验收脚本 **50/50 PASS、0 console/page/validation error**；单测见 §9。

---

## 2. 实现结构与文件落点

| 文件 | 内容 |
|---|---|
| `packages/virtual-mesh/src/data/VirtualMeshScene.ts` | `VirtualMeshScene` 新增 `occlusionCulling`（默认 true）、`visibilityBuffer`（默认 false）、`materialCount`；`VirtualMeshDebugMode` 扩展 `occlusion / hiz / visbuffer / tiles`（共 10 种，`debugModeToNumber` 0..9） |
| `packages/virtual-mesh/src/quality/hiz.ts` | CPU Hi-Z 参考：`buildHizPyramid`（`ceil` 半缩保守最大深度，非 2 次幂末级 1×1）、`hizMipCount` / `hizMipSize`、`nearPlaneFromProjection`、`testSphereOccludedByHiz`（保守切线球投影 + 屏幕矩形保护带 + NDC 相对偏置 + 1px mip 选择）、`HIZ_DEPTH_BIAS_BASE/REL`、`HIZ_SCREEN_GUARD_PX` |
| `packages/virtual-mesh/src/quality/occlusion-culling.ts` | CPU 两阶段参考：`cullReferenceTwoPhase`（基础选层 → 阶段一 prev 相机+Hi-Z 粗测写候选 → 阶段二 cur 相机+Hi-Z 复测/补洞回选，补洞条目置 `RESCUED_CLUSTER_FLAG=0x80000000`）、`verifyTwoPhaseSelection`（掩码高 bit 的逐簇/桶/父子/阶段计数一致性校验）、`maskClusterId` / `isRescuedClusterEntry` |
| `packages/virtual-mesh/src/quality/visibility.ts` | CPU 参考：`classifyVisibilityTiles`（8×8 tile word 打包/空·部分·全覆盖/边界/covered·valid）、`resolveVisibilityReference`（padded 缓冲延迟解析 12 float/像素）、`rasterizeVisibilityReference`（软光栅参考）、`compareResolvedAttributes`（逐像素容差 + 空/边界清零精确 0 检查）、`decodeOctNormal` |
| `packages/virtual-mesh/src/quality/visibility-codec.ts` | r32uint visId 编解码（20 bit 簇 id + 7 bit 三角序号，0 空，高位保留必须 0；越界输入返回 0） |
| `packages/virtual-mesh/src/quality/scale-constants.ts` | 尺度常量集中表 `VM_SCALE_CONSTANT_AUDIT`（含 VM #9 5 常量逐项）、`VM_MIN_PROJECT_DISTANCE`、`vmMinProjectDistance(modelScale)`、`suggestedModelScaleForRealSize` |
| `packages/virtual-mesh/src/quality/mobile-compat.ts` | 移动端/Android 兼容纯函数评估 `assessMobileCompatibility`（features/limits/资产规模/流式/开关 → pass/warn/fail 逐项 + 结论） |
| `packages/virtual-mesh/src/shaders/tsl/hiz.ts` | TSL：Hi-Z `mip0`（depth32float 附件 → storage buffer mip0）、`reduce`（2×2 最大 → 下一级）、`emitHizSphereOcclusion`（cull/phase2 共用保守球体遮挡测试，读金字塔头部元数据） |
| `packages/virtual-mesh/src/shaders/tsl/cull.ts` | TSL：`cull`（扩展阶段一 Hi-Z + occludedCandidates 写回 + 尺度相对最小距离）、`finalizeP1`（阶段一间接参数）、`phase2`（当前帧 Hi-Z 复测 + 补洞回选高 bit + 计数）、`updateOcclusionState`（有效位/尺寸/cameraHistory 列） |
| `packages/virtual-mesh/src/shaders/tsl/visibility.ts` | TSL：`vertex`/`fragment`（r32uint visId 输出 + overdraw 片元计数）、`depthVertex`（深度预通道，无 fragment）、`resetStats`、`classify`（8×8 tile）、`resolve`（8×8 工作组 tile 延迟材质解析 + 空/越界清零）、`debugVertex`/`debugFragment`（Hi-Z 热图 / VisBuffer 伪彩 / Tile 分类图） |
| `packages/virtual-mesh/src/shaders/tsl/material.ts` | shade 顶点掩码补洞高 bit 并输出 flat `vmPhase`；片元新增调试模式 6（阶段一冷蓝灰 / 补洞回选亮橙红），腔体条件收窄为 4.5..5.5 |
| `packages/virtual-mesh/src/logic/VirtualMeshRuntime.ts` | 运行时：Hi-Z 双缓冲（`hizPrevF32`/`hizCurF32`）、occlusionState/cameraHistory/occludedCandidates/indirectP1 缓冲、pass 列表切换（基线/两阶段）、depth prepass、vis pass/classify/resolve/debug 全屏 pass、`readGpuStats` 扩展（occlusion/overdraw/visibility/hiz）、`readHizPyramid`/`readHizRawData`/`readVisibilityBuffer`/`readResolvedAttributes`/`verifyVisibilityReference`/`verifyCpuReference`（遮挡开启时回读 Hi-Z 做两阶段校验）/`getMobileCompatReport`、显存分项 `qualityBytes` |
| `packages/tsl/src/core/blockStack.ts` + `if_` / `for_` / `while_` / `switch_` / `let` / `var` / `assign` / `atomicOps` / `statement` / `return` / `discard` / `continue` / `barrier` / `textureStore` | TSL 统一语句块栈：修复 `for`/`if` 嵌套时 `let_`/`assign`/`if_` 挂错容器导致声明落到循环外/引用未声明变量的核心缺陷（#1061 Hi-Z/解析 shader 需要）；保留旧 ifStack/forStack 导出与既有行为 |
| `packages/tsl/src/shader/fragment.ts` | `FragmentOptions.outputType?: string`（缺省 `vec4<f32>`；r32uint 用 `'u32'` 生成 `@location(0) u32`） |
| `packages/tsl/src/glsl/sampler/usampler2D.ts` | `usampler2D(uniform, { textureOnly })` 支持纯 `texture_2d<u32>` 声明（配合 `texelFetch`） |
| `packages/webgpu/src/utils/readPixels.ts` | 修复多字节格式（r32float/r32uint 等）回读时 `bufferData.set(Uint8Array)` 越界 bug（改为按目标 TypedArray 字节视图逐行拷贝）——Visibility Buffer/Hi-Z 回读必需 |
| `packages/webgpu/test/readPixels.spec.ts`（新） | readPixels 多字节格式回读回归（6 条，最小 GPUDevice 替身驱动真实 `readPixels()`）：r32uint 5×3 / r32float 7×2 / rgba32float 3×2 / rg16uint 5×2 / rgba8unorm 5×2 + r8unorm 65×2（行 256B 对齐、`0xa5` padding 哨兵）逐字节/元素精确断言 + 不支持格式报错；并断言 TypedArray 类型、buffer size/usage、`copyTextureToBuffer` `bytesPerRow`/size/format、提交 1 次、`buffer.destroy()` |
| `packages/feng3d/examples/src/renderer/VirtualMeshDemo.*` | 示例页：默认开启遮挡 + vis buffer（URL `?occlusion=0` / `?vis=0` 可关）、新增 4 个调试按钮、2 个开关、`VisBuffer/Tile/解析校验` / `移动端兼容评估` 按钮、HUD 遮挡/vis/tile/overdraw 数据、`__vm` 新 API；**线上预览修复 `f9488b661`**：默认资产相对示例页（`../../virtual-mesh/`）+ 同源 `manifest.json` 选择完整/轻量资产与回退（显式 `?asset=` 同源校验，失败仍回退现有网格路径），HUD 显示资产来源；`?asset=../../virtual-mesh/citadel_128.vgm` 在 `/preview/...` 子路径同样有效，省略参数由清单自动选择 |
| `packages/feng3d/examples/src/renderer/virtualMeshQualityVerify.mjs` | 自动验收脚本（headless、50 项检查、证据 JSON/截图/日志） |
| `packages/virtual-mesh/test/quality.spec.ts` | 19 条新单测：Hi-Z 金字塔/保守遮挡（近平面/相机后方/偏置/尺度）/边界分支（非有限投影、侧向切线负 Z、离屏、远平面外）、两阶段补洞/随机性质（30 组随机场景 0 漏画）/基础剔除各分支（父门/自身细分/视锥/背面）/校验器正负例、visId/tile 分类/软光栅+解析/空场景/法线/退化与边界分支（材质槽 >1、越界三角、相机后方、共线、零 visId、深度越界、遮挡顺序）、尺度常量与 visId 非法输入/移动端评估 |
| `packages/virtual-mesh/test/qualityEdge.spec.ts`（#1065 Phase B 新增） | 7 条边界单测：Hi-Z 金字塔 0/负尺寸钳制/短深度缓冲按空深度/NaN/Inf；无效金字塔/大半径/0 与 NaN/负半径/相机后方/远平面外/偏置与保护带/非有限投影；两阶段 4 桶边界（1/48/49/84/85/112/113/128）连续布局/守恒/补洞高 bit 掩码/阶段组合/空簇表；`compareResolvedAttributes` 长度不一致/零像素约束/容差边界/最大绝对差；软光栅空场景/非法 visId/相机后方/共线/0 尺寸与空解析；移动端评估 fail/warn/pass 汇总/超 `maxBufferSize`。CI 仅运行 CPU 参考/纯函数最小集合；真实 GPU 回读与画面对比由 `virtualMeshQualityVerify.mjs`（headless Chrome）承担，不在 vitest/CI 单测内 |
| `packages/virtual-mesh/test/shaders.spec.ts` | 新增 Phase A 着色器生成断言 + 全部 17 个模块 WGSL 反射与 storage ≤8 约束（新增模块含 cull=7 / phase2=5 / hiz=1 / resolve=6 / debug.fragment=2） |
| `packages/tsl/test/qualityShaderSupport.spec.ts` | 5 条 TSL 回归：fragment u32 输出、缺省 vec4 不回归、`for` 内 `if` / `if` 内 `for` 的 `let_` 作用域、`usampler2D textureOnly` |

---

## 3. Hi-Z 两阶段遮挡剔除 + 二次补洞

### 3.1 每帧 pass 序列（`VirtualMeshCull` beforeMain，单 Submit/单 CommandEncoder）

遮挡开启（`occlusionCulling=true`）：

```
reset(ComputePass: counters=0, visStats=0[, feedback clear])
  → hizPrev mip0..mipN-1（逐级 ComputePass：depth32float 附件 → hizPrevF32 storage buffer）
  → cull（阶段一：基础选层/视锥/法线锥 + 上一帧相机（cameraHistory）+ 上一帧 Hi-Z 保守球体测试 → 被遮挡写 occludedCandidates）
  → finalizeP1（阶段一 4 桶 => indirectP1）
  → depth prepass（RenderPass：仅 depthView，无颜色附件；4×DrawIndexedIndirect 阶段一可见簇；depth-only vertex shader）
  → hizCur mip0..mipN-1（当前帧 depthView → hizCurF32）
  → phase2（当前帧相机 + 当前帧 Hi-Z 复测候选：仍遮挡→PHASE2_OCCLUDED；否则补洞回选→追加到 4 桶 selectedClusters 并置高 bit 0x80000000，计数 VISIBLE_* / LOD 直方图）
  → updateOcclusionState（写 occlusionState[valid,lastW,lastH,frame]，记录 cameraHistory = 当前 view/proj 列，HIZ_APPLIED 计数）
  → finalize（最终 4 桶 indirect + stats[64] 快照）
  → feedback（#1059 流式页需求环，读取最终选中簇，高 bit 已在下游掩码）
```

`VirtualMeshShade`（afterMain）：

- 遮挡开启：`[visPass(可选), classifyPass(可选), resolvePass(可选), shadePassOcclusion]`；
  - `shadePassOcclusion`：`depthLoadOp='load'`（复用深度预通道结果）、`depthCompare='less-equal'`、`depthWriteEnabled=false`（补洞回选的簇按真实深度测试）；
- 遮挡关闭（基线）：`shadePassBaseline`：`depthLoadOp='clear'`、`depthCompare='less'`、`depthWriteEnabled=true`，不运行 Hi-Z/预通道/phase2，与 M1 行为一致（`updateState` 仍运行以保持 `cameraHistory` 连续并置 `state.valid=0`，1 线程可忽略）；
- 全屏调试（`hiz/visbuffer/tiles`）：`shadePass` 替换为全屏三角形 `debugPass`（读取 `hizCurF32` / `visTexture` / `tileWords`）。

### 3.2 双金字塔与 Ping-Pong 语义

- 两个独立 pyramids **上一帧 (`prev`) / 当前帧 (`cur`)**：
  - `hizPrevF32` 每帧在 depth prepass **之前**由上一帧 `depthView` 重建（上一帧相机深度），供阶段一；
  - `hizCurF32` 在 depth prepass 之后由当前帧 depthView 构建，供阶段二（以及 `hiz` 调试可视化/校验）；
  - 下一帧的 prev 由本帧最终 depth（shade 后保留在 depthView，load 语义）重建；即「当前帧金字塔」在下一帧被重建为「上一帧金字塔」，双槽角色按帧推进（与 VM 的 ping-pong 目的等价；本实现不依赖帧奇偶索引，因此无需 CPU 帧计数器uniform，可在静止相机跳过提交时保持状态一致）。
- 金字塔存储（`array<f32>` storage buffer）：
  - 头部 64 个 float：`[0]=mipCount`，第 m 级元数据 `[1+3m]=width, [2+3m]=height, [3+3m]=offset`；
  - 数据区从 offset 64 开始，各级 `maxDepth` 连续存放；
  - mip 尺寸采用 **`ceil(prev/2)`**：每级输出 texel 恰好覆盖最多 2×2 源 texel（非 2 次幂不会出现 3×3 采样遗漏，也不需要 PoT 纹理填充）；GPU `reduce` 与 CPU `buildHizPyramid` 完全同公式（单测逐级逐 texel 比对）。
- 为什么不用 mip 纹理：WebGPU 对同一纹理在同一 dispatch 内读写不同 mip 视图的别名/子资源校验严格，非 PoT 纹理 mip 尺寸也天然向下取整；改用 storage buffer 后：
  - 无纹理视图别名问题（所有构建 pass 顺序 compute pass）；
  - GPU 回读一次 `readBuffer`（不需要逐 mip `readPixels`）；
  - 文件/资源更少（无 22 张 mip 纹理），显存 ~12.9 MB（1440×840，双金字塔，含头部），可预测。

### 3.3 保守性保证

1. **球体投影保守**：沿用「视空间切线张角」求屏幕矩形（x/z 与 y/z 平面分别求左右/上下切线，近平面相交直接不剔除；相机后方/离屏不剔除）；
2. **Hi-Z 最大深度保守**：金字塔每级取覆盖区域最大深度（空/清屏 = 1），只有「球体最近点 NDC 深度 > 矩形内最大深度 + 偏置」才判定遮挡；矩形向外扩 0.5 px 保护带；
3. **偏置相对 NDC**：`bias = 1e-5 + 5e-4 * max(1 - maxDepth, 0)`，不使用世界尺度绝对偏置；mip 选择 `floor(log2(maxRect/3))` 偏粗（保守，max 只会更大）；
4. **阶段二兜底**：阶段一候选必须用**当前帧** Hi-Z（由当前帧深度预通道构建）复测，未被遮挡一律回选；因此阶段一用过期 Hi-Z/错误相机也只影响性能与阶段一计数，不会漏画；
5. **实测**：`near` 视角几何覆盖全屏 1,209,600 像素（depth 接近 0.97）下 Hi-Z 金字塔 12 级单调性通过；随机 30 组 CPU 性质测试全部 0 漏画；GPU 四视角 CPU 参考 0 missing/0 extra；遮挡开/关 visibility buffer 与画布逐像素 0 差异。

### 3.4 与运行时 cluster 选层/4 桶/streaming 协同

- 阶段一在基础选层（父门/自身细分/视锥/法线锥）之后、4 桶压缩之前运行；被遮挡簇不占桶、不增加可见三角形/LOD 直方图；
- 阶段二补洞回选使用与阶段一相同的 `bucket = triCount<49?0: <85?1: <113?2:3`、`bucketBase/bucketCaps`，高 bit 仅用于调试着色与验证掩码；4 桶容量按全部簇统计，不会溢出；
- indirect args 由 `finalize` 统一写 `[indexCount=bucketMax, instanceCount=bucketCount, firstIndex=0, baseVertex=b*512, firstInstance=0]`，阶段一/二共用 selectedClusters 连续桶区；CPU/GPU 不变量测试覆盖；
- streaming（#1059）：`feedbackPass` 排在 `finalize` 之后读取最终 4 桶选中簇请求页；`occludedCandidates`/`state`/`cameraHistory` 为运行时额外缓冲（`totalClusters` / 20 / 4 / 32 words），与页池 arena 独立；
- 可选降级/开关：`occlusionCulling=false` 完全跳过 Hi-Z/预通道/phase2（只保留 1 线程 updateState 维护状态连续），可选降级；`visibilityBuffer=false`（默认）跳过 vis/classify/resolve 全部 pass 与 58 MB resolve 缓冲。

---

## 4. Visibility Buffer / 8×8 tile 分类 / 延迟材质解析

### 4.1 数据契约

- **Visibility Buffer**：`r32uint` 全屏纹理（`RENDER_ATTACHMENT|TEXTURE_BINDING|COPY_SRC`），每像素：
  `visId = (((clusterId + 1) & 0xFFFFF) << 7) | (triIndex & 0x7F)`；0 = 空；簇 id 0..0xFFFFE、三角序号 0..127；高位 27..31 保留必须为 0（非法输入 `decodeVisId` 返回 null / `encodeVisId` 返回 0）；
- **渲染**：独立 visibility RenderPass（颜色 `r32uint` clear 0 + 自有 depth32float clear 1），与 shade 同一 `indirectBuffer` 4×DrawIndexedIndirect、同一选中簇解码（补洞高 bit 在此掩码）；fragment 输出 `@location(0) u32` 并在 `visStats[0]` 原子累加片元调用数（overdraw proxy）；顶点/片元为 TSL（`fragment(..., { outputType: 'u32' })` 新能力）；
- **8×8 tile 分类**：`tileWord = classCode | (boundary ? 4 : 0) | (coveredPixels << 8) | (validPixels << 16)`；class：0 空 / 1 部分 / 2 全覆盖（`covered == valid > 0`）；`boundary = tile 超出视口宽/高`；GPU `classify` 每线程一个 tile 读 8×8 vis texel 写出；CPU `classifyVisibilityTiles` 同打包格式；
- **延迟解析**：8×8 工作组 = 一个 tile（dispatch workgroups = `ceil(w/8) × ceil(h/8)`）：
  - 对 8×8 对齐 padded 缓冲（`paddedW = ceil(w/8)*8`、`paddedH = ceil(h/8)*8`）逐像素输出 `3×vec4` = 12 float：
    `[baryX, baryY, depthNdc, cavity, nx, ny, nz, materialIndex, uvX, uvY, triIndex, clusterId]`；
  - 空 tile（class=EMPTY）、视口外（边界 tile padding 像素）、`visId=0`、三角形越界、clip.w 异常或退化三角形 → **显式写 0**；
  - 三角形解码：复用了簇 `geom`（vertBase/indexBase/triCount/vertCount|lod|groupId），索引 u16 打包每 word 两个，位置 `vertexPos.xyz * modelScale` + cavity，法线八面体 8-bit×2 解码；
  - 重心/深度：重投影三顶点到屏幕像素（`px=(ndc.x*0.5+0.5)*w`，`py=(0.5-ndc.y*0.5)*h`），像素中心 `(x+0.5, y+0.5)` 边函数求 `b0,b1,b2`；`depth = Σ bary_i * ndcZ_i`；法线/腔体按重心插值归一化；
  - UV：切空间派生（`e1=normalize(p1-p0)`、`gn=normalize(cross(e1,p2-p0))`、`e2=normalize(cross(gn,e1))`、`uv=(dot(wp-p0,e1), dot(wp-p0,e2))`），CPU/GPU 同公式；
  - 材质索引：Phase A 占位 `materialIndex = clusterId % materialCount`（`materialCount` 场景字段，默认 1 → 0；测试用 3 验证多材质槽）；
  - 边界 tile 清零实例：视口 `1430×830` → tiles `179×104`, padded `1432×832`；282 边界 tile；GPU 解析逐像素对比 CPU `zeroMismatchPixels=0, mismatchPixels=0`。

### 4.2 与 CPU 参考对比（1440×840，`mid` 视角）

- `coveredPixels=475,633`；非空 tile 7,649（部分 436 / 全覆盖 7,213）；空 tile 11,251；边界 tile 0；
- tile 分类：GPU `tileWords` vs CPU（对 GPU 回读 visBuffer 重算）**逐字一致**（`tileWordMismatches=0`）；
- 解析属性：全 padded 缓冲逐像素比对（容差 5e-3，实测 `maxAbsDiffOverall=1.90e-3`，主要来自重心/切线基 f32 vs f64），`mismatchPixels=0, zeroMismatchPixels=0`；
- overdraw proxy：vis pass 片元调用 676,507 / 像素 1,209,600 = 0.559；/covered = 1.422（说明平均每个可见像素约 1.42 次片元着色，属 `depth prepass-less` 的 vis pass 过绘近似，仅作调试量化）；
- 显存分项（1440×840）：Hi-Z 双金字塔 12.9 MB、visibility 纹理（r32uint+r32float depth）9.7 MB、visibility 缓冲（tileWords 75.6 KB + resolvedAttrs 58.15 MB + 状态/候选 0.9 MB）55.5 MiB；合计 80.7 MB（`resolvedAttrs` 为最小闭环全属性缓冲，Phase B 可改为稀疏/压缩/tile 级输出）。

---

## 5. 调试可视化与数据

### 5.1 调试模式（`VirtualMeshScene.debugMode`，示例页按钮同名）

| 数值 | 模式 | 内容 |
|---|---|---|
| 0 | `shaded` | 最小 Lambert + 腔体调制（基线着色） |
| 1 | `cluster` | 簇 id 哈希色 |
| 2 | `lod` | LOD 色相 |
| 3 | `wireframe` | 重心边缘线框 |
| 4 | `normal` | 世界法线色 |
| 5 | `cavity` | 腔体灰度 |
| 6 | `occlusion` | **遮挡调试**：阶段一可见 = 冷蓝灰；阶段二补洞回选 = 亮橙红（补洞高 bit 区分） |
| 7 | `hiz` | **Hi-Z 热图**：mip0 深度（近/遮挡物亮暖色，远/空深蓝；对比度增强 sqrt(1-d)*18） |
| 8 | `visbuffer` | **Visibility Buffer**：visId 的簇/三角形伪彩色（0 为空深色） |
| 9 | `tiles` | **8×8 tile 分类**：空深蓝 / 部分黄 / 全覆盖绿 + 8×8 网格线 + 边界 tile 红色描边 |

`occlusion` 调试截图使用「离散大视角跳变帧」：`near` 视角预热 2 帧（上一帧 Hi-Z = near 深度），再跳到 `far` 视角渲染 1 帧 → 阶段一按 near Hi-Z 剔除 848 簇，阶段二用 far 深度 Hi-Z 复测补洞回选 784 簇，最终仍遮挡 64 簇；截图中 `far` 可见几何周边橙色区域即补洞回选簇（若不做二次补洞会漏画这些区域）。

### 5.2 HUD / 诊断 / `window.__vm` API

- HUD 新增段：`遮挡剔除（Hi-Z 两阶段 + 二次补洞）`（开/关 · 阶段一剔除 · 补洞回选 · 最终剔除 · 等待第 2 帧预热提示）、`Hi-Z 金字塔 w×h / mips`、`Visibility Buffer / 8×8 tile`（非空/部分/全覆盖/空/边界/covered/padded）、`过绘 proxy`（片元调用/像素/covered）；
- Diagnostics 新增：`CPU reference` 两阶段明细、`VisBuffer/Tile/解析校验`、`Hi-Z 一致性`、`移动端/Android 兼容`；
- 页面控件：开关 `Hi-Z 两阶段遮挡剔除`、`Visibility Buffer/延迟解析`；按钮 `VisBuffer/Tile/解析校验`、`移动端兼容评估`；URL 参数 `?occlusion=0` / `?vis=0` / `?materials=N`；
- `window.__vm` 新增：`setOcclusion`, `setVisibilityBuffer`, `requestRender`, `verifyVisibilityReference`, `verifyHizConsistency`, `getMobileCompatReport`, `getLastVisVerification`, `getLastHizVerification`；
- runtime API 新增：`readVisibilityBuffer()`, `readResolvedAttributes(byteOffset?, byteLength?)`, `verifyVisibilityReference()`, `readHizPyramid('prev'|'cur')`, `readHizRawData('prev'|'cur')`, `getMobileCompatReport()`；`getMemoryStats().qualityBytes`。

---

## 6. 与 feng3d 阴影 / 后处理 / 天空盒统一：Phase A 旁路边界与 Phase B 方案

**Phase A 现状（明确旁路，不做虚假统一）**：

- 虚拟几何渲染全部发生在 `View.passes = ['VirtualMeshCull', 'main', 'VirtualMeshShade']`：
  - `VirtualMeshCull`（beforeMain）只做 compute 与自有 `depthView`（depth32float）的深度预通道，**不写** View 主 pass 的 `depth24plus-stencil8` 附件、不参与 feng3d 方向光阴影贴图（`shadowMap` / `shadowDepthTexture`）渲染；
  - `VirtualMeshShade`（afterMain）用自有 TSL 最小 Lambert 材质（单一光照方向常量 `(0,1,0)` + 腔体 AO 近似）画到画布，**不采样** feng3d 阴影贴图、GTAO/后处理链、天空盒（画布由 View main pass 清屏 + 天空盒；shade pass 再 `loadOp:'clear'` 覆盖为统一背景色 `[0.03,0.035,0.048,1]`，与 `main` 清屏色一致，因此视觉上天空盒不叠加虚拟几何）；
  - Visibility Buffer 的延迟解析只产出内存属性缓冲（`resolvedAttrs`），**未接入** feng3d 光照/阴影/后处理材质管线；当前仅用于调试可视化与 CPU 参考校验；
- **旁路兼容结论**：在虚拟几何示例中，`Scene` 不使用阴影/后处理/GTAO 组件；静态网格基线模式（`mode:'static'`）走 ForwardRenderer 时才有 feng3d 标准阴影/材质；两种模式切换通过清屏与 `VirtualMeshScene.mode` 响应式切换，互不污染（静态基线 Canvas 对比见 §10：强差异 0.32%、平均绝对差 0.306/255，来自最小 Lambert 与 feng3d 标准材质的着色公式差异，非几何/深度错位）。

**Phase B 兼容方案（留 #1061 Phase B，按优先级）**：

1. **阴影**：`VirtualMeshShade` 增加可选 shadow 变体——复用 feng3d 方向光 `shadowMap`，顶点着色器输出世界位置/法线，片元接入 `shadowBias` 采样；虚拟几何深度预通道写入的 depth 可复用为虚拟几何自身的阴影深度（需与 feng3d shadow pass 坐标/深度约定对齐）；小物体需按模型包围球/贴图纹素归一化 bias；
2. **后处理/GTAO**：Visibility Buffer 延迟解析输出改为 G-Buffer（normal/depth/albedo/materialID），与 feng3d 后处理链共用全屏 pass；GTAO radius 按视空间深度/包围盒尺度推导；
3. **天空盒**：虚拟几何 pass 背景改为 `loadOp:'load'` 复用主 pass 天空盒颜色，或输出深度供天空盒深度测试；
4. **材质**：Phase A 的 `materialCount`/派生 UV 占位替换为真实材质槽与贴图（随 #1060 Phase B PBR/WTX1/UV 通道）；8×8 tile 分类的 tileList 可直接作为按材质/资产 DrawIndirect 输入（VM 思路）。

---

## 7. 小物体精度：尺度常量排查与最小修复

### 7.1 VM #9「按 100 m 世界调参的 5 个常量」审计（`quality/scale-constants.ts` 的 `VM_SCALE_CONSTANT_AUDIT`）

| 常量/位置 | 100 m 世界口径 / 本仓原值 | 尺度风险 | Phase A 处置 |
|---|---|---|---|
| 投影误差最小有效距离（`cull.ts` / `VirtualMeshCpuReference.ts`） | VM `0.02`；本仓 M1 绝对值 `1e-4` | 极小模型/0.1× 近距观察时固定下限相对模型尺寸过大 → 投影误差被压小 → 选过粗 LOD | **已修**：`0.0001 * max(modelScale, 1e-9)`（GPU/CPU 同公式；单测 1e-4 极小尺度与 0.1/1/10 一致） |
| Hi-Z 深度偏置 / 屏幕保护带（本次新增） | VM `0.00003` 绝对 NDC 偏置 | 固定 NDC 偏置在近平面/不同深度精度下过松或过紧 | **已修**：`1e-5 + 5e-4*(1-maxDepth)` 相对偏置 + 0.5 px 屏幕保护带（NDC 深度空间，与模型尺度无关；保守性单测） |
| feng3d 阴影 lookup offset（VM #9: `N*0.14 + sunDir*0.10`） | 世界单位偏移 | 0.25 m 模型偏移远大于模型尺寸 → 阴影脱离/漏光 | 登记 `documented-phase-b`：Phase A 虚拟几何示例不走阴影；Phase B 统一阴影时按包围球/纹素归一化 |
| feng3d GTAO radius / normal guard | 世界空间半径/阈值 | 小物体 AO 吃掉细节、normal guard 丢轮廓 | 登记 `documented-phase-b`：Phase A 无 GTAO；Phase B 后处理统一时按视空间深度归一化 |
| 贴图上限 1024 px / UV 网格 1/2048 | 固定贴图分辨率/UV 量化 | 小物体近看贴图糊/UV 阶梯 | 登记 `documented-phase-b`：Phase A 无贴图（切空间 UV 占位）；随 #1060 Phase B 接入 |

### 7.2 实测（示例页 `setScale(0.1/1/10)` + 归一化 `default` 视角，1440×840，citadel_128.vgm）

| 尺度 | 选中簇 | 绘制三角形 | 4 桶 `[b0,b1,b2,b3]` | 遮挡剔除 | CPU 参考 |
|---|---|---|---|---|---|
| 0.1× | 763 | 88,727 | [63,10,34,656] | 406 | PASS（0 missing/extra） |
| 1× | 764 | 88,855 | [63,10,34,657] | 405 | PASS |
| 10× | 764 | 88,855 | [63,10,34,657] | 405 | PASS |

结论：**1× 与 10× 完全一致**；0.1× 与 1× 差 1 个阈值边界簇（0.13%，三角形差 0.14%）——该簇像素误差位于 τ=1.0 px 切换边界，由 `modelScale` 乘 float32 存储的球心/半径/误差带来的 1 ulp 舍入决定；三个尺度 GPU 均与 CPU 参考逐簇一致（说明不是 GPU/CPU 不一致，而是真实边界抖动）。若业务要求 0.1× 严格逐簇一致，可在 Phase B 用 f64 球心/误差或增大阈值边界 epsilon（当前保持在保守侧：选更细 LOD，不产生漏画）。

---

## 8. 移动端 / Android 兼容：评估、结论与最小修复

### 8.1 本机可验证项与限制

- **本机无 Android 设备/浏览器**，无法实测真机渲染；以下结论基于 WebGPU 1.0 Core 规范、`assessMobileCompatibility()` 纯函数评估（桌面适配器实测 + 移动默认 limit/feature 模拟单测）与代码审计，如实标注哪些需 Phase B 真机验证。

### 8.2 评估结果（`getMobileCompatReport()`，桌面 RTX 3070/Chrome 159）

| 检查项 | 桌面实测 | 移动端默认假设 | 结论/建议 |
|---|---|---|---|
| `bgra8unorm-storage`（画布上下文 STORAGE 用法依赖） | pass（支持） | **warn（Android/Dawn 常见不支持）**：`@feng3d/webgpu` 画布 usage 固定含 `STORAGE_BINDING` | 示例已有明确回退提示（无白屏/无 validation error）；根治由 #1063/#1065 按 format/feature 条件生成画布 usage |
| `timestamp-query` 可选 | pass | warn（不请求该特性，HUD 显示 N/A） | 性能以 CPU 帧时/回读计数为主口径 |
| 每 stage storage buffer 上限（本仓峰值 cull=7 / vis=5 / resolve=6 / debug=2） | pass（max 16） | pass（默认 8 ≥ 7） | 满足 WebGPU 1.0 Core 默认 8 约束 |
| `maxStorageBufferBindingSize`（10M+ 几何 ~500 MiB） | pass（申请 512 MiB） | fail（默认 128 MiB；启用 #1059 流式后降为 warn） | 移动端必须申请更高 limit（可能被拒）或启用流式页池/分页 |
| 主线程整包解码内存峰值 | pass（196K tri 小资产） | 10M+ 非流式为 warn（实测 ~2.1 GiB RSS） | 移动端建议流式 + 降低页池预算 |
| Hi-Z/VisBuffer 格式（r32float 存储/r32uint 渲染附件/depth32float） | pass | pass（均为 WebGPU 1.0 Core 必需格式；无 float32-filterable/bgra8unorm-storage 依赖；裸纹理 textureLoad） | 若真机驱动兼容问题，可用已有开关 `occlusionCulling:false` / `visibilityBuffer:false` 完全旁路 |
| 精度约定 | pass | pass | NDC 相对偏置、八面体 8-bit 同公式、visId 27-bit 整数（不经过浮点）、r32uint；小视口 8×8 边界清零有 CPU 单测 |
| Android VM #7「半数三角形不渲染」 | warn（无法实测） | warn | 本仓与 VM 实现不同：无逐三角形剔除、无 indirect-first-instance 依赖、4 桶 baseVertex 固定 0/512/1024/1536；已由 CPU/GPU 不变量测试与回读校验固定；真机复现时优先查 baseVertex/u16 索引/storage 绑定；留 #1063 跨平台矩阵/Phase B |
| 阴影/后处理/天空盒统一 | warn | warn | Phase A 旁路边界见 §6；完整性留 #1061 Phase B |

### 8.3 结论

- **阻塞项（需降级/切换）**：移动端默认 `maxStorageBufferBindingSize=128 MiB` 下不能整包上传 10M+ 资产 → 必须 #1059 流式/页池或申请提高 limit；`bgra8unorm-storage` 不存在时需要画布 usage 条件生成（当前仅提示回退，不崩溃）。
- **本仓 Phase A 代码可移植性**：新增着色器均满足 storage ≤8/单 group/无额外 feature 依赖（`shaders.spec.ts` 机器校验）；无 f16/f32-filterable 依赖；GPU/CPU 校验接口均为显式回读，便于真机自动化。
- **最小修复**：本次新增代码无移动端专属硬编码；`readPixels` 多字节格式修复与 TSL 块栈/fragment u32 输出是跨平台基础设施修复；开关可完全旁路新通路回到 M1 基线。
- **桌面实测 2 条 warn 的处置**：`android-vm-issue-7`（本机无 Android 真机，无法实测；留 #1063/Phase B 真机矩阵）与 `pipeline-bypass`（Phase A 明确旁路阴影/后处理/天空盒；Phase B 统一）是 `assessMobileCompatibility()` 在桌面实测仅有的 2 条 warn；`bgra8unorm-storage` 桌面 pass，不支持设备上示例给出明确回退提示且无 validation error（画布 usage 条件生成留 #1063/#1065）。线上/本地 headless console 出现的 `The powerPreference option is currently ignored when calling requestAdapter() on Windows. See https://crbug.com/369219127` 是 **Chromium Windows/headless 平台提示**（不是 mobile-compat 的 warn，不影响渲染/校验结果，0 error；移除 `powerPreference` 会改变设备请求策略，故保留并如实记录在线上证据 `consoleWarnings` 中）。

---

## 9. 集成、兼容与测试

- **与 M1/#1059 路径兼容**：
  - 静态 `.vgm`（VMZ8）、压缩静态 `.vgc`（VGC1 全量解码）、流式 `.vgc`（Range + Worker + 页池 + feedback）共用同一 cull/shade；feedback 读取最终 4 桶（高 bit 已掩码）；
  - 无 WebGPU（`?no-webgpu=1`）、缺资产（`?asset=/virtual-mesh/__missing__.vgm`）回退路径验收通过（0 console/page error）；
  - 回到基线：`occlusionCulling=false` 与 `visibilityBuffer=false` 可不运行新增 pass；`mode='static'` 切 ForwardRenderer 与 M1 一致；
  - 静止 60 rAF 按需提交保持（新增 pass 不写响应式数据；`renderedFrames` 仅在提交帧递增）。
- **新增单测**（`quality.spec.ts` 19 条 + `shaders.spec.ts` +1 条断言 + `qualityShaderSupport.spec.ts` 5 条；`virtual-mesh` 共 18 文件 / 125 条 + 1 skip 基准 spec）：
  - Hi-Z 金字塔维度/非 2 次幂/NaN 空像素/逐级保守性；遮挡测试（近平面、相机后方、偏置保护带、0.1×/1×/10× 与 0.25 m 小物体尺度不变）；
  - 两阶段：阶段一命中→阶段二补洞 0 漏画、仍遮挡最终剔除、阶段一无效退化基线、**30 组随机场景性质（最终选中 = 基础可见 − 当前帧 Hi-Z 遮挡）**、校验器正例/缺失/计数不一致负例；
  - Visibility：visId 编解码往返/非法输入、8×8 tile 空/部分/全覆盖/边界 tile、CPU 软光栅 + 解析属性逐通道断言、空场景全 0、padding 清零、对比器正例/容差/清零差异、八面体法线往返；
  - 尺度常量不变量（含极小 1e-4 钳制）、5 常量审计表、移动端评估（桌面/移动/流式降级/每 stage storage 上限 fail）；
  - 边界分支补充：Hi-Z 无效金字塔/非有限投影/侧向切线负 Z/离屏/远平面外；两阶段基础剔除（父门/自身细分/视锥/背面）与阶段二 hiz 无效全补洞、lod 越界直方图；`verify` 缺失/多余/桶错位/阶段计数/父子冲突/冲突样本上限；Visibility 负 Z 八面体法线、材质槽 >1/0/undefined、越界 triIndex、相机后方、共线退化、零 visId、NDC 深度越界、遮挡顺序与极端退化基兜底；
  - TSL：fragment u32 输出/缺省 vec4、块栈嵌套（for→if、if→for 声明位置与缩进）、usampler2D textureOnly。
  - **webgpu readPixels 针对性回归**（`packages/webgpu/test/readPixels.spec.ts` 6 条，新增）：真实 `readPixels()` 路径 + 最小 GPUDevice 替身，覆盖 r32uint/r32float/rgba32float/rg16uint 多字节格式与 rgba8unorm/r8unorm 单字节路径、256B 行对齐去 padding、TypedArray 类型/元素值精确、buffer size/usage、`copyTextureToBuffer` 参数、提交次数与 `destroy()`；不支持/压缩格式仍报 `Unsupported texture format`。本地/CI 门禁均包含该 spec。
- **覆盖率**：`virtual-mesh` 实测 行 78.73 / 语句 75.78 / 分支 67.14 / 函数 84.06（文件 36/40），通过既有按包地板门槛（78.68 / 74.93 / 66.85 / 81.91），未下调地板基线；`tsl` 文件 96/113、行 75.0；`webgpu` 因新增 `readPixels.spec.ts` 6 条从文件 68/139 → **69/139**、语句 46.5 → **47.4** / 分支 39.6 → **40.1** / 函数 51.2 → **51.3** / 行 46.3 → **47.2**；`check-coverage-inflation` 通过（基线 5 个 function-count-only 不变）；`docs/CI.md` §1.3 表已按实测同步（本机排除 Windows 临时目录 EBUSY 的无关 `gateExitCodesRoster.spec.ts` 后采集，该 spec 23 条单跑通过；CI Linux 全量；读数与说明见 `docs/CI.md`）。
- **TSL 统一块栈修复**：原 `if_` 优先 forStack、`let_`/`assign` 优先 ifStack，导致 `for { if { let_ ... } }` 声明被挂到外层 if/循环外（引用未声明变量/顺序错误）；新 `core/blockStack.ts` 以单一嵌套栈按词法顺序挂载，`for/if/while/switch/let/var/assign/return/statement/atomic/barrier/textureStore` 全部迁移；既有 TSL 测试 394 条全通过（含 parity 基线不受影响）。
- **自动验收**：`virtualMeshQualityVerify.mjs` **50/50 PASS**（见 §11）；全程 0 console/page/validation error。

---

## 10. 验收数据（2026-12-17，RTX 3070 / nvidia ampere / Chrome 159 headless / 1440×840 / Node v22.24.0 / `citadel_128.vgm` 2.36 MB / 196,608 源三角形 / 3,520 簇 / 200 页）

> 10M+ 资产 `citadel_1024.vgm`（154 MB，sha256 `a3c73822…`）不入库；本机仅在需要时按 `tools/vgm-offline` 生成。Phase A 验收使用仓库自带 `citadel_128.vgm` 保证干净 clone 可复现；大资产复测命令见 §12（预期数据口径相同，耗时随规模增长）。

### 10.1 四视角两阶段遮挡 + CPU 参考（GPU 回读 Hi-Z vs CPU 参考）

| 视角 | 选中簇 | 绘制三角形 | 4 桶 | 剔除率 | 阶段一剔除 | 补洞回选 | 最终剔除 | CPU 参考（GPU==CPU） | Hi-Z 级数 | 非空 tile / 总 tile | covered px | overdraw(片元/像素) |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| default | 763 | 88,727 | [63,10,34,656] | 78.32% | 406 | 0 | 406 | 0/0/0/0 PASS | 12 | 2,649 / 18,900 | 161,703 | 0.193 |
| near | 49 | 5,760 | [4,0,1,44] | 98.61% | 443 | 0 | 443 | PASS | 12 | 18,900 / 18,900 | 1,209,600 | 1.146 |
| mid | 695 | 81,839 | [58,6,2,629] | 80.26% | 670 | 0 | 670 | PASS | 12 | 7,649 / 18,900 | 475,633 | 0.559 |
| far | 754 | 84,734 | [75,10,87,582] | 78.58% | 236 | 0 | 236 | PASS | 12 | 490 / 18,900 | 28,232 | 0.034 |

（上表「0/0/0/0」= missing/extra/bucketMismatch/parentChildConflicts；`near` 全屏覆盖下 Hi-Z 金字塔单调性通过。）

### 10.2 遮挡开 vs 关（同视角 `mid`）

| 指标 | 遮挡开 | 遮挡关（基线） | 差异 |
|---|---|---|---|
| 选中簇 | 695 | 1,365 | −670（=最终遮挡剔除 670，无多剔除） |
| visibility buffer 非空格像素 | 475,633 | 475,633 | **0 像素差异**（漏画=0） |
| 画布截图逐像素（1440×840=1,209,600 像素） | — | — | **diffPixels=0, maxDiff=0, meanAbsDiff=0** |
| CPU 参考 | 两阶段校验 PASS | M1 基线校验 PASS（无 occlusion 载荷） | — |

### 10.3 Visibility Buffer / tile / 解析（1440×840 `mid` 与边界视口）

| 项目 | 1440×840 | 1430×830（边界 tile） |
|---|---|---|
| tiles / padded | 180×105 / 1440×840 | 179×104 / 1432×832 |
| 非空/部分/全覆盖/空/边界 tile | 7,649 / 436 / 7,213 / 11,251 / 0 | 7,464 / 412 / 7,052 / 11,152 / 282 |
| covered 像素 | 475,633 | 464,388 |
| GPU tileWords vs CPU 分类 | 逐字一致（0 差异） | 逐字一致（0 差异） |
| GPU resolve vs CPU 参考 | 475,633 像素 0 差异（maxAbsDiff 1.90e-3，容差 5e-3） | 0 差异；零像素差异 0 |
| 空/边界清零 | 空 tile/空像素全 0 | 边界 padding 与空像素全 0 |

### 10.4 调试模式与画质对比截图

| 图 | 内容 | 画布非背景像素占比 | 说明 |
|---|---|---|---|
| `1061-debug-shaded.png` | 着色（默认视角 + HUD 量化数据） | 13.37%（161,703 px） | 遮挡/VisBuffer/Tile/overdraw/帧时数据 |
| `1061-debug-occlusion.png` | 遮挡调试（near→far 跳变帧） | 2.33%（28,232 px） | 阶段一剔除 848 / 补洞回选 784 / 最终 64；蓝=阶段一可见，橙=二次补洞回选 |
| `1061-debug-hiz.png` | Hi-Z mip0 深度热图 | 100%（全屏热图，几何区 13.37%） | 近/遮挡物亮暖色、远/空深蓝 |
| `1061-debug-visbuffer.png` | Visibility Buffer 簇/三角形伪彩 | 13.37% | 每簇/三角不同颜色 |
| `1061-debug-tiles.png` | 8×8 tile 分类 | 14.02% | 绿=全覆盖 / 黄=部分 / 网格线 / 边界红描边 |
| `1061-canvas-occlusion-on.png` / `-off.png` | 遮挡开/关纯画布 | 均 13.37% | 逐像素 diff 0 |
| `1061-canvas-virtual-shaded.png` / `-static-baseline.png` | 虚拟几何 vs 静态 ForwardRenderer 基线 | 均 13.37% | 强差异(>16/255) 3,818 px = 0.32%，平均绝对差 0.306/255，最大 72/255；来自着色公式差异（最小 Lambert vs feng3d 材质），几何轮廓一致 |
| `1061-scale-0_1.png` / `-1.png` / `-10.png` | 0.1× / 1× / 10× 全页（HUD 数据） | — | 选中簇 763/764/764，1×=10× 完全一致 |
| `1061-overview-hud.png` | 概览 HUD | — | 完整量化面板 |
| `1061-fallback-nowebgpu.png` / `-missing-asset.png` | 回退提示 / 静态网格回退 | 90.34% | 0 console/page error |
| `1061-canvas-*.png` 其余 | 各调试模式纯画布 | — | 供对照 |

> 截图存放于 `pr-screenshots` 分支 `1061-phase-a/` 目录（commit-pinned raw 链接见 PR 正文）；仓库内不入库截图（AGENTS.md §18）。

**虚拟/静态画质对比口径、原因与边界（对应 AC-2）**：

- 对比条件：同资产 `citadel_128.vgm`、同默认视角与相机、1440×840（1,209,600 像素）、Chrome 159 headless / RTX 3070；虚拟几何 = TSL 最小 Lambert（逐像素）+ 腔体 AO 近似 + 常量光照/环境；静态基线 = feng3d `ForwardRenderer` + `MeshRenderer`（`vmRuntime.baseline` 烘焙顶点色几何）+ `ColorMaterial`（顶点色按同 Lambert/腔体公式预烘焙，走 feng3d 材质/光照/色彩空间管线）；两者均未启用阴影/后处理/天空盒。
- 指标：非背景像素 161,703（虚拟）vs 161,709（静态），轮廓/覆盖一致（无漏画/错位/深度异常）；强差异（任一通道 >16/255）**3,818 px / 0.32%**；**平均绝对差 0.305643/255**（99.68% 像素任一通道差 ≤16/255）；**最大差 72/255**，出现在高对比着色过渡/轮廓边缘（逐像素着色公式 vs 逐顶点烘焙 + 材质/色彩空间细节差异），非几何或深度错误。
- 边界/说明：该对比只说明 Phase A 最小 Lambert 与 feng3d 标准材质路径的差异量级与轮廓一致性，**不表示已统一阴影/后处理/天空盒/PBR 材质**（旁路边界见 §6，Phase B 统一后再做同管线像素级对比）；强差异阈值 >16/255 为约定口径（对 ±1~3/255 的插值/量化差异不敏感）；画布截图对比时隐藏 HTML overlay（仅 WebGPU canvas 像素）。

### 10.5 资源/显存（1440×840，遮挡+vis 开启）

- Hi-Z 双金字塔（storage buffer）12.90 MB；Visibility Buffer 纹理 9.68 MB（r32uint 4.84 + depth 4.84）；Visibility 缓冲 58.15 MB（resolvedAttrs 57.66 + tileWords 0.076 + 状态/候选 0.41）；合计 **80.73 MB**；
- 设备总显存读数（含几何缓冲/静态基线/纹理）：deviceBufferMemory 226.17 MB + textureMemory 19.35 MB = **245.52 MB**（`getMemoryStats()`）。

---

## 11. 验收步骤（干净 clone 可照做）

环境：Windows 10/11 + Chrome（WebGPU/Vulkan 可用）+ Node 22（`node -v` v22.24.0）+ npm；本机无可见窗口/弹窗（headless）。

```bash
# 1) 依赖（Node 22；本机用 npmmirror 镜像；如遇 postinstall 子进程权限问题可加 --ignore-scripts）
npm ci
npm run build --workspace eslint-plugin-feng3d

# 2) 单测（CPU 参考/着色器/TSL）
npx vitest run packages/virtual-mesh packages/tsl packages/webgpu/test

# 3) 类型检查与门禁（等价本地 CI）
npm run types:packages
npm run lint:ci
npm run lint:examples
node scripts/check-docs-links.mjs
node scripts/check-doc-refs-in-code.mjs
node scripts/check-doc-status-labels.mjs
node scripts/check-module-side-effects.mjs --strict
node scripts/check-toplevel-new.mjs
node scripts/check-readonly-array-fields.mjs
node scripts/check-pure-modules.mjs
node scripts/check-register-logic-factory.mjs

# 4) 启动示例 dev server（另一终端；无可见窗口）
npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3000
# 浏览器验收：http://127.0.0.1:3000/src/renderer/VirtualMeshDemo.html
#   （无 ?asset= 时按资产清单选择：无完整资产则加载 citadel_128.vgm；?asset=/virtual-mesh/citadel_128.vgm 本地亦支持）
#   期望：HUD 显示遮挡剔除/Visibility Buffer 统计；调试按钮新增 遮挡剔除/Hi-Z/VisBuffer/8×8 Tile；
#   点击「CPU 参考校验」「VisBuffer/Tile/解析校验」「移动端兼容评估」均为 PASS；Diagnostics 0 error。

# 5) 自动验收（headless，默认仓库自带 citadel_128.vgm；输出报告/截图/日志到指定目录）
node packages/feng3d/examples/src/renderer/virtualMeshQualityVerify.mjs \
  --url http://127.0.0.1:3000/src/renderer/VirtualMeshDemo.html \
  --out ./vm-quality-evidence --screenshots ./vm-quality-evidence
#   期望 RESULT: PASS (50/50 checks)；0 console/page/validation error

# 6) 大资产复测（可选；10M+ 资产不入库，按 tools/vgm-offline 生成 citadel_1024.vgm 放到
#    packages/feng3d/examples/public/virtual-mesh/ 后传 --asset /virtual-mesh/citadel_1024.vgm）
# 7) 回退检查
#   http://127.0.0.1:3000/src/renderer/VirtualMeshDemo.html?asset=/virtual-mesh/citadel_128.vgm&no-webgpu=1
#   http://127.0.0.1:3000/src/renderer/VirtualMeshDemo.html?asset=/virtual-mesh/__missing__.vgm
#   http://127.0.0.1:3000/src/renderer/VirtualMeshDemo.html?asset=/virtual-mesh/citadel_128.vgm&occlusion=0&vis=0
```

### 11.1 截图与数据清单（PR 正文 commit-pinned raw 嵌入）

| 文件 | 用途 | 尺寸 | 非背景像素/占比 |
|---|---|---|---|
| `pr-screenshots/1061-phase-a/1061-debug-shaded.png` | 着色 + HUD 全量数据 | 1440×840 | bright 156,104 / 12.91%；nonBg 161,703 / 13.37% |
| `pr-screenshots/1061-phase-a/1061-debug-occlusion.png` | 遮挡调试（补洞回选橙 vs 阶段一蓝） | 1440×840 | bright 97,069 / 8.02%；nonBg 139,333 / 11.52% |
| `pr-screenshots/1061-phase-a/1061-debug-hiz.png` | Hi-Z mip0 热图 | 1440×840 | bright 161,703 / 13.37%；nonBg 1,209,600 / 100% |
| `pr-screenshots/1061-phase-a/1061-debug-visbuffer.png` | VisBuffer 簇/三角伪彩 | 1440×840 | bright 161,703 / 13.37% |
| `pr-screenshots/1061-phase-a/1061-debug-tiles.png` | 8×8 tile 分类图 | 1440×840 | bright 169,536 / 14.02% |
| `pr-screenshots/1061-phase-a/1061-canvas-occlusion-on.png` / `-off.png` | 遮挡开/关纯画布对比 | 1440×840 | 均 13.37%；diff 0 |
| `pr-screenshots/1061-phase-a/1061-canvas-virtual-shaded.png` / `1061-canvas-static-baseline.png` | 虚拟几何 vs 静态基线 | 1440×840 | 均 13.37%；强差异 0.32% |
| `pr-screenshots/1061-phase-a/1061-scale-0_1.png` / `-1.png` / `-10.png` | 小物体尺度 0.1/1/10× | 1440×840 | HUD 数据 |
| `pr-screenshots/1061-phase-a/1061-overview-hud.png` | 概览 | 1440×840 | HUD |
| `pr-screenshots/1061-phase-a/1061-fallback-nowebgpu.png` / `-missing-asset.png` | 回退 | 1440×840 | 缺资产回退 nonBg 90.34% |

（GitHub Pages 正式地址（合并后生效）：`https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshDemo.html`；PR #1084 线上预览：`https://feng3d-labs.github.io/feng3d-previews/preview/pr-1084/engine/src/renderer/VirtualMeshDemo.html`。默认资产选择：示例页读取同目录相对资产清单 `../../virtual-mesh/manifest.json`——在线预览/Pages 清单只含轻量资产 `citadel_128.vgm` 时直接加载（零 404 探测）；本地放入完整 `citadel_1024.vgm` 时优先完整资产、失败回退 `citadel_128.vgm`；资产路径相对示例页解析，`/preview/...` 子路径部署可用。线上验收请省略 `?asset=`（由清单自动选择）或使用相对路径 `?asset=../../virtual-mesh/citadel_128.vgm`；`/preview/...` 子路径下绝对 `/virtual-mesh/...` 会 404（仅本地 dev 根路径可用）。详见 §11.2 线上预览验收与链接核对。时间：2026-12-17。）

**截图/证据采集 commit 口径（P1-4）**：离线自动验收（`virtualMeshQualityVerify.mjs` 50/50、`report.json`、`run.log`、19 张 `1061-phase-a/` 截图）的实际采集状态为提交 **`556b43b8f`**（示例页/自动验收脚本/测试整理完成时；运行时代码为 `5089d4ac3`）。证明运行时未变：

```text
$ git diff --stat 5089d4ac3..556b43b8f -- packages/virtual-mesh/src packages/tsl/src packages/webgpu/src
（无输出 = 0 文件变化）
$ git diff --name-status 5089d4ac3..556b43b8f -- packages/virtual-mesh/src packages/tsl/src packages/webgpu/src
（无输出 = 0 文件变化）
```

进一步对 `5089d4ac3..f9488b661` 同一路径集合执行 `--stat` / `--name-status` 亦为空（此后 `6d5932318`/`475e9d3bf` 仅测试、`4ee465249` 文档、`f9488b661` 仅示例页资产加载 + 文档；`f9488b661` 后本地 `virtualMeshQualityVerify.mjs` 回归仍 **50/50 PASS**）。线上 `1061-online/` 截图与 `online-report.json` 采集于 **`f9488b661`**。**不再使用「后续仅 tests/docs」旧表述**；运行时代码自 `5089d4ac3` 起未再变化，离线验收证据对最终 head 仍有效，未重新生成 `report.json`/`run.log`（P3 可选卫生见 §14）。

### 11.2 线上预览验收与链接可达性核对（与 PR #1084 正文同步）

**线上预览（PR #1084 新构建，非 master 旧 #1055 页面）**

- Ready + label `preview:VirtualMeshDemo`；`scripts/preview-plan.mjs` 解析最小单目标 `engine:src/renderer/VirtualMeshDemo.html`（未改 preview-plan/workflow/源码配置）。
- 首轮线上（head `4ee465249`，preview run 49931098735 / Pages 部署 49931300479）暴露默认资产绝对根路径 `/virtual-mesh/citadel_1024.vgm` 404 回退问题；修复 `f9488b661`（仅 `VirtualMeshDemo.ts` 相对示例页 `../../virtual-mesh/` + 同源 `manifest.json` 选择轻量 `citadel_128.vgm`、零 404 探测 + 4 份文档；运行时/TSL 未改）后重建。
- 新构建预览：PR preview run **49932637281** pass（gate job 153899932381 5s / 构建并发布 job 153900001455 1m0s）；`feng3d-previews` Pages 部署 run **49932832918** success（job 153900594391）；meta.json 实测 `pr=1084, sha=f9488b661b5110521d2ea6b5dd98116d490efdd1, builtAt=2026-12-16T23:34:11Z, apps=["engine"], targets=[engine:src/renderer/VirtualMeshDemo.html]`。
- 线上默认页 headless Chrome 159 WebGPU（1440×840，RTX 3070，2026-12-16T23:39:22Z~23:39:51Z）：`ready=true / fallback=false`、`assetSource=preview-fallback`、`assetUrl=/feng3d-previews/preview/pr-1084/engine/virtual-mesh/citadel_128.vgm`（2,470,327 B / sha256 `7c937be1…e12646` / 196,608 源三角形 / 3,520 簇 / 200 页）；遮挡剔除与 Visibility Buffer 默认开关均 ON；Diagnostics console/page/validation error = **0/0/0**，无 >=400 响应/失败请求；线上网络请求仅 5 条（页面 + 2 JS + `manifest.json` + `citadel_128.vgm`）全部 200，**无 404、无 `citadel_1024.vgm` 探测**；仅 2 条 Chromium Windows `powerPreference` 已知提示。
- 首帧按需提交说明：默认静止首帧仅提交 1 帧（`hizApplied=false`，HUD 显示「Hi-Z 等待第 2 帧预热」）；`__vm.requestRender()` 第 2 帧后 `hizApplied=true`：默认视角选中 **763 簇 / 88,727 tri / 4 桶 [63,10,34,656]**、阶段一剔除 406 / 补洞 0 / 最终 406；CPU 参考 pass（GPU=763/CPU=763，0 missing/extra，阶段一 406/406，阶段二 406/406）；Hi-Z 一致性 pass（12 级）；VisBuffer/tile/解析校验 pass（tileWordMismatches=0，mismatch=0，zeroMismatch=0，compared=161,703，maxAbsDiff=0.00292 < 5e-3）。
- 线上遮挡开/关（中景）：选中 **695（开）vs 1,365（关）**；visibility buffer 逐像素 diff **0**（covered 475,633 一致）；纯画布逐像素 diff **0**（1,209,600 px，maxDiff=0，meanAbsDiff=0）；两侧 CPU 参考 pass，关闭后无 occlusion 载荷。
- 线上遮挡调试跳变帧（near→far）：阶段一剔除 849、补洞回选 788、最终剔除 61、`hizApplied=true`；`occlusion/hiz/visbuffer/tiles` 线上均渲染有效；最终 diagnostics 0/0/0。
- 线上截图证据：`pr-screenshots@573c55f217811d78dde7f3faaf0cd3aa2b375a65:1061-online/`（11 PNG + `README-online-preview.md` + `online-report.json` + `meta.json`；只新增、未 force；14 文件 raw SHA-256 与本地一致）。
- 线上 URL 实测（2026-12-16T23:51:45Z = 2026-12-17 07:51:45 CST）：`preview/pr-1084/` 200；`preview/pr-1084/meta.json` 200；目标页 `engine/src/renderer/VirtualMeshDemo.html` 200；`engine/index.html` 200；`engine/virtual-mesh/manifest.json` 200；`engine/virtual-mesh/citadel_128.vgm` 200 且 `Range: bytes=0-255` → **206**（`Content-Range: bytes 0-255/2470327`，`Accept-Ranges: bytes`）；旧预览 `preview/pr-1083/`、`pr-1079/`、`pr-1079/meta.json`、`pr-1074/` 均仍 200。

**链接可达性核对摘要**（实测 2026-12-16T23:51:45Z / 2026-12-17 07:51:45 CST；全量 **76 条全部 HTTP 200**，含全部 commit-pinned 截图/证据文件、CI/preview/Pages 各 job、历史 run、旧预览、外部参考；线上 14 文件 SHA-256 匹配；Range 206；逐条 URL/状态/时间/说明见 PR #1084 正文「链接可达性核对」表）

| 类别 | URL / 对象 | HTTP | 检查时间（CST） | 说明 |
|---|---|---:|---|---|
| PR / issue | PR #1084、issue #1061 | 200 | 2026-12-17 07:51:45 | 设计文档 commit-pinned blob/raw 与完整 76 行表见 PR 正文 |
| CI / 部署门禁 | run 49932637225（质量门禁、编辑器 lint+类型、编辑器 e2e）；Deploy pages run 49932637270（版本号、组装站点） | 200 | 2026-12-17 07:51:45 | 全绿（部署 Pages skipped） |
| PR 预览构建 | PR preview run 49932637281（gate 153899932381 / build 153900001455）；`feng3d-previews` Pages 部署 run 49932832918（job 153900594391） | 200 | 2026-12-17 07:51:45 | pass / success |
| 线上预览 | `preview/pr-1084/`、`meta.json`、`engine/src/renderer/VirtualMeshDemo.html`、`engine/index.html`、`engine/virtual-mesh/manifest.json`、`citadel_128.vgm` | 200（资产 Range 206） | 2026-12-17 07:51:45 | meta sha=f9488b661…；默认页 headless 实测就绪 0 error |
| 旧预览 | `preview/pr-1083/`、`pr-1079/`、`pr-1079/meta.json`、`pr-1074/` | 200 | 2026-12-17 07:51:45 | 仍可达 |
| 离线证据 | `pr-screenshots@f8ae75e3:1061-phase-a/`（19 PNG + README.md/report.json/run.log/console.log） | 200 | 2026-12-17 07:51:45 | 14 内嵌 + 5 其余 PNG；采集 commit 556b43b8f；SHA/日志见 PR 正文表 |
| 线上证据 | `pr-screenshots@573c55f2:1061-online/`（11 PNG + README-online-preview.md/online-report.json/meta.json） | 200 | 2026-12-17 07:51:45 | 6 内嵌 + 5 其余 PNG；14 文件 SHA-256 与本地一致 |
| 外部参考 | <https://github.com/ericflo/webgpu-virtual-mesh>（Apache-2.0，commit `563e2b04`） | 200 | 2026-12-17 07:51:45 | 仅借鉴算法思路/阈值语义，未复制 WGSL/TS 代码 |

> 本表为 `f9488b661` 线上构建/正文更新时的实测摘要；随后仅新增 docs 与 `readPixels` 单测（运行时代码未变，见 §11.1 diff 证明），新 head 的 CI/预览重建/最终 `meta.json` sha 与全量链接表见 PR #1084 正文。

---

## 12. AC 达成状态（对应 #1061 验收标准）

| AC | 要求 | 状态 | 证据 |
|---|---|---|---|
| AC-1 | 遮挡剔除在测试场景下正确（无明显漏画/过绘），有可视化调试模式与数据 | **Phase A 达成**（10M+ 大资产与更多场景可在 Phase B/#1063 扩充） | §3/§10.1/§10.2：四视角 GPU vs CPU 参考逐簇一致（0 missing/extra/conflicts）；遮挡开/关 visBuffer 逐像素 0 差异、画布 diff 0；开/关选中簇差=遮挡剔除数；随机 30 组 CPU 性质 0 漏画；调试模式 6/7/8/9 + HUD/API 数据 + 截图 |
| AC-2 | 材质/阴影/后处理与 feng3d 现有表现一致或有明确差异说明；小物体与移动端兼容问题有结论与修复 | **部分达成（Phase A）**：差异说明/旁路边界、小物体最小修复与实测、移动端结论与评估已给出；完整阴影/后处理/天空盒统一、真机 Android 验证留 Phase B | §4/§6：虚拟几何 vs 静态基线强差异 0.32%、平均绝对差 0.306/255，差异来自最小 Lambert 材质；§6 明确旁路边界与 Phase B 方案；§7 尺度常量审计 + 投影最小距离相对尺度修复 + 0.1/1/10 数据；§8 移动端 9 项评估（桌面 pass=7/warn=2/fail=0），本机无 Android 真机如实标注 |
| AC-3 | 画质对比截图/指标归档 | **达成** | §10/§11：pr-screenshots commit-pinned 截图 + JSON/CSV 指标（report.json 含 poses/遮挡对比/vis 校验/边界 tile/尺度/调试帧/画质对比/内存/移动端） |

---

## 13. 与 webgpu-virtual-mesh（commit 563e2b04）对照及口径差异

| VM 机制/文件 | feng3d 落点（本 PR） | 复用/改写/弃用 |
|---|---|---|
| `hiz_build.wgsl`（PoT 保守 max 深度、4-mip LDS 归约） | `shaders/tsl/hiz.ts`（storage buffer 金字塔，ceil 半缩每级 2×2 归约，逐级 compute pass） | **改写**（未复制 WGSL；非 2 次幂无 3×3 采样问题；无 PoT 纹理尺寸限制） |
| `cull_select.wgsl` 两阶段 Hi-Z（`cullView/prevHiz`、`OccludedCandidate`、phase2 rescue/`skipPhase2`、per-group 驻留裁剪） | `cull.ts` + `phase2` + `updateState`（阶段一/二、cameraHistory、occlusionState 有效位/尺寸、补洞高 bit） | **借鉴阈值/两阶段语义，独立实现**；无流式 group 驻留裁剪（feng3d #1059 另有页池/feedback）；固定 `dispatchWorkgroups`（未用间接 dispatch） |
| `vis_tri_cull.wgsl`（每簇逐三角形剔除 + LDS 顶点复用 + 可见三角形压缩） | **未实现**（Phase A 不按三角形剔除；簇内 u16 索引直接由 indirect 4 桶绘制） | 弃用/留 Phase B（VM 参考中逐三角形剔除依赖 LDS 与可见三角形压缩，本仓 Phase A 时间盒优先核心闭环） |
| `virtual_mesh_scene.wgsl` r32uint Visibility Buffer + 8×8 tile resolve + 材质 hooks | `visibility.ts`（TSL vi pass + classify + resolve；8×8 tile 延迟解析；12 float 属性） | **改写**（无材质贴图/G-Buffer 压缩；材质槽与切空间 UV 占位；r32uint 输出由 TSL `outputType:'u32'` 支持） |
| `vis_classify.wgsl`（16×16 tile + per-asset mask） | `visibility.ts` classify（**8×8 tile**，covered/partial/full/boundary 打包字，逐字对齐 CPU） | **改写**（按 #1061 范围要求 8×8 tile；不含 multi-asset monotonic 指令） |
| VM #9 小物体 5 常量 | `quality/scale-constants.ts` 审计表 + 相对尺度最小距离/相对偏置修复 | **借鉴风险清单，独立修复**（阴影/GTAO/贴图常量登记 Phase B） |
| VM #7 移动端/Android | `quality/mobile-compat.ts` 评估函数 + 文档 §8 | **借鉴现象，独立评估**（本机无真机，如实标注） |

**VM 公开数字与口径声明（仅参考，不作目标/阈值）**：上游 webgpu-virtual-mesh（commit `563e2b04`，2026-12-05 README / 在线 demo，**5 个 demo world** 口径）公开的 **SSIM 0.9921 / 39.80 dB / 787 FPS**（另含 107.48M/253.2M 场景有效三角形、1.270 ms GPU 耗时换算、609.8 GPU-FPS、几何池 36–56 MB、无 release/tag/npm）**仅作口径参考**。原因：①**场景不同**（VM 5 个 demo world / 多资产场景 vs 本 PR 单资产 `citadel_128.vgm` 196,608 源三角形 / 3,520 簇 / 200 页）；②**硬件/浏览器不同**（VM 作者机器与在线 demo vs 本机 NVIDIA RTX 3070 + Chrome 159 headless）；③**统计口径不同**（VM 在线 demo 帧率/图像质量对照数字 vs 本 PR 自有指标：选中簇/绘制三角形/4 桶、阶段一/补洞/最终剔除计数、CPU 参考逐簇一致、visBuffer/tile/延迟解析、overdraw proxy、显存分项 80.73 MB、50/50 headless 验收）。因此 **SSIM 0.9921 / 39.80 dB / 787 FPS 不作为本 PR 的验收目标、阈值、回归门禁或性能承诺**；本 PR 不宣称达到/超过上述数字。**本 PR 自身指标与静态/虚拟对照口径**：虚拟几何（TSL 最小 Lambert + 腔体 + 常量环境光）vs 静态 feng3d `ForwardRenderer`（同资产/同相机/同 1440×840，`ColorMaterial` + 烘焙顶点色）：非背景像素 161,703 vs 161,709；强差异（任一通道 >16/255）3,818 px = 0.32%；平均绝对差 0.305643/255（99.68% 像素 ≤16/255）；最大差 72/255；原因/边界见 §10.4 与 §6（材质/色彩空间/逐像素 vs 逐顶点烘焙差异，非几何或深度错误；无阴影/后处理/天空盒）。

**与 #1059/#1060 分工**：本 PR 不改 VGC1/VGS1 格式与流式页池/Worker 协议，仅在既有 pass 序列中插入 Hi-Z/vis/调试 pass 并在 feedback 前后保持正确性；`visibilityBuffer` 默认关闭以免影响既有示例数据口径。**与 #1063/#1065**：本 PR 提供 CPU/GPU 校验钩子与 50 项 headless 验收；e2e 视觉基线/跨 GPU/Android 真机矩阵/覆盖率边缘清单留给 #1063/#1065 Phase B/C。

---

## 14. 风险、已知限制与 Phase B 映射

| 风险/限制 | 影响 | 缓解/后续 |
|---|---|---|
| 无逐三角形剔除/可见三角形压缩 | 簇内被遮挡三角形仍进片元（vis pass 过绘 proxy ~1.4×covered；本包最小闭环可接受） | #1061 Phase B 可加入 VM 式逐三角形剔除（需 LDS/间接 dispatch） |
| 深度预通道额外顶点开销（阶段一可见簇画两遍） | 静/动态场景 GPU 顶点开销约 +阶段一几何；实测 HUD GPU timestamp 0.03–0.33 ms（仅 shade pass 口径） | 可选开关关闭遮挡即回 M1；Phase B 可合并阴影/深度预通道 |
| `resolvedAttrs` 全屏 12 float/像素缓冲（58 MB@1440×840） | 显存占用偏高；移动端不可忽视 | Phase B 改为 tile 稀疏/压缩输出（rgba8/rgba16 或 tileList 驱动材质 pass） |
| 占位材质槽/派生 UV（非真实贴图） | 仅为最小闭环与验证；不是最终 PBR 表现 | #1060 Phase B PBR/贴图 + #1061 Phase B 材质统一 |
| 非 2 次幂 / 动态视口 | 已用 ceil 半缩 + storage buffer 解决；视口变化重建资源（测试 1430×830 通过） | 继续保留 CPU/GPU 边界 tile 校验 |
| 遮挡剔除 CPU 参考依赖 GPU 回读 Hi-Z | `verifyCpuReference` 需 `readHizPyramid`（一次 `readBuffer` ~几 ms；只在显式调用时执行） | 调试/HUD 每 160 ms 仅读统计，不读 Hi-Z |
| 相机移动时的阶段一有效性 | 用上一帧相机+上一帧 Hi-Z 粗测，阶段二当前帧兜底（实测跳变补洞 784 簇） | 静止相机稳态阶段二恒 0 补洞；高速运动场景仍正确（阶段二保证 0 漏画，代价是更多阶段二回选/绘制） |
| 移动端/Android 真机未验证 | 无法确认驱动/格式/性能；`bgra8unorm-storage` 依赖现行 canvas usage | 开关可按需关闭；#1063 跨平台矩阵 + #1065 测试；画布 usage 条件生成 |
| 完整阴影/后处理/天空盒未统一 | 虚拟几何 pass 仍旁路 feng3d 管线 | Phase B（§6 方案） |
| 大资产 10M+ 本 PR 未在 1024 资产跑自动验收 | 仅 128 资产实测（干净 clone 可复现）；大资产耗时/内存口径见 M1 文档 | 按 §11 step 6 复测；#1063 基准阈值 |
| `@feng3d/webgpu` readPixels 修复影响面 | 修复多字节格式回读（r32float/r32uint 等），Uint8 格式路径不变 | 按目标 TypedArray 字节视图逐行拷贝（`packages/webgpu/src/utils/readPixels.ts`，+5/-6）；**新增针对性单测** `packages/webgpu/test/readPixels.spec.ts` 6 条（真实 `readPixels()` + 最小 GPUDevice 替身：r32uint 5×3、r32float 7×2、rgba32float 3×2、rg16uint 5×2、rgba8unorm 5×2、r8unorm 65×2；断言 256B 行对齐去 padding、TypedArray 类型/元素逐项、buffer size/usage、`copyTextureToBuffer` 参数、提交 1 次、`destroy()`；不支持格式报错）；验收脚本 `verifyVisibilityReference()` 进一步覆盖 r32uint visBuffer 回读 |
| TSL 共享底层改动（~18 文件） | 统一块栈修复嵌套 if/for 声明挂载；`fragment` `outputType:'u32'`；`usampler2D({textureOnly})`；`textureStore` 迁移；可能影响既有手写 TSL 的声明顺序风格 | 共 **18 文件**（17 src：`core/blockStack.ts` 新 + control/variables/glsl 16 迁移/选项；+ `qualityShaderSupport.spec.ts` 1）；另 `packages/webgpu/src/utils/readPixels.ts` 1 src（合计 19 文件）。回归：`qualityShaderSupport.spec.ts` 5 条、`packages/tsl` 394 条（含 parity 基线）、golden 198 项、CI e2e pass；既有生成结果无变化；不拆分（除非审核员要求） |
| `occlusionCulling ?? true` 默认开启 | `VirtualMeshScene` 默认 `occlusionCulling: options.occlusionCulling ?? true`，runtime 以 `r_scene.occlusionCulling !== false` 判定；所有 `createVirtualMeshScene` 调用者（含既有 Metrics/Streaming 示例）默认走 Hi-Z 两阶段路径（`visibilityBuffer` 默认 false，不增 vis/resolve 缓冲） | **如何关**：场景字段 `occlusionCulling:false`（或示例 URL `?occlusion=0`）→ 回 M1 `[reset,cull,finalize,updateState(+feedback)]` + clear-depth shade，CPU/vis 基线校验通过、开关画质 diff=0。**影响**：默认多一次 depth prepass 与双 Hi-Z 构建（仅显式校验才回读）；`f9488b661` 仅在示例页做资产路径修复，未改 runtime。**回归依据**：50/50 headless 验收覆盖默认/关闭/回退/静止提交；既有 MetricsDemo 与 StreamingDemo 默认（occlusion 开启）本地 headless smoke 均 `ready=true / fallback=false / 0 console/page error / 0 404`（StreamingDemo 28 Range 请求、vgc-streaming 收敛）；`virtual-mesh` 18 文件 125 条 + `quality.spec.ts` 19 条（含两阶段/回退） |
| 移动端 2 条 warn（桌面实测） | `assessMobileCompatibility()` 桌面 pass=7 / warn=2 / fail=0；warn 为 `android-vm-issue-7`（无 Android 真机）与 `pipeline-bypass`（Phase A 旁路阴影/后处理/天空盒） | 见 §8.3：真机矩阵留 #1063/Phase B；阴影/后处理统一留 #1061 Phase B；`bgra8unorm-storage` 桌面 pass、不支持设备有明确回退（画布 usage 条件生成留 #1063/#1065）；Chromium Windows `powerPreference ignored` 为平台提示（非 mobile-compat warn，0 error，已记录线上 consoleWarnings） |
| 离线证据采集 commit 口径 / 证据卫生（P3 可选） | 离线截图/report/run.log 采集于 `556b43b8f`（运行时 `5089d4ac3`；`5089d4ac3..556b43b8f` 及 `..f9488b661` 的运行时目录 diff 为空，见 §11.1）；线上证据采集于 `f9488b661` | 运行时未变故未重生成 `report.json`/`run.log`；`report.json` 中 `meta.chrome` 为本机 Chrome 路径、`console.log`/`run.log` 为 UTF-8 无 BOM（P3 可选清洗留待下次重归档；不阻断验收） |
| 示例页新增 pass 对静态提交测试 | 已通过（submit 47→47, version 7129→7129） | 保持按需提交；新增 pass 不写响应式数据 |

**Phase B（#1061 保持 OPEN）剩余范围**：#1061 完整阴影/后处理/天空盒统一与材质解析、逐三角形剔除/间接 dispatch、移动端真机验证与画布 usage 条件生成、更多小物体/材质项；#1063 e2e 视觉基线/跨平台矩阵/性能阈值；#1065 边缘与覆盖率收口；#1064 文档/发布。

---

## 15. 许可合规

- 本次新增/修改代码（TS/TSL/Spec/脚本/文档）均为 feng3d 原创（MIT）；
- 参考 webgpu-virtual-mesh（Apache-2.0，commit `563e2b04`）仅借鉴公开算法与问题清单（Hi-Z max 金字塔、r32uint vis buffer、8×8 tile、VM #9/#7 风险），**未复制其 WGSL/TS 代码**；`THIRD_PARTY_NOTICES.md` 既有声明保持；`node scripts/check-license-compliance.mjs` 通过（见 PR 门禁结果）；
- 截图仅上传 `pr-screenshots` 分支，仓库不含二进制/临时文件（`git status` 仅源码/测试/文档）。

---

# Phase B（#1061）：PBR 完整整合 / 阴影·后处理·天空盒最小统一 / 逐三角形剔除+间接绘制 / 移动端档位 / 10M+ 画质验收

> 日期：2026-12-17（CST）；分支 `feat/virtual-mesh-m2p2-quality`（base `origin/master=9dbfe57fc`）；**#1061 保持 OPEN**（Phase C 收口：完整共享 feng3d ForwardRenderer 阴影图集/cubemap IBL、抗锯齿 MSAA/FXAA、Android 真机矩阵、10M+ 自动化性能阈值）。Phase B 自动验收脚本：`packages/feng3d/examples/src/renderer/virtualMeshQualityPhaseBVerify.mjs`（Node 22 + Playwright + 本机 Chrome 159 headless；20 项检查 + 10M+ 可选 5 案例）。

## 16. Phase B 能力、开关与边界

| 能力 | 开关（`VirtualMeshScene` / 运行时选项 / 示例 URL） | 实现落点 | 一致性/边界 |
|---|---|---|---|
| **PBR 材质/贴图完整整合** | `createVirtualMeshRuntime({ pbrMaterial })` + `runtime.setPbrMaterial()`；示例 `?pbr=1`（`__vm.setPbr`）；无贴图回退 = 不传 `pbrMaterial`（Lambert 基线）或 1×1 纯色通道 | `shaders/tsl/pbr.ts`（GGX NDF + Smith-Schlick G + Schlick F + 漫反射/环境/解析 IBL 近似 + 法线 triplanar + alphaCutoff + occlusionStrength）、`logic/VirtualMeshPbr.ts`（`createVtc1TextureData` mip 链默认开、`createPbrMaterialFromTextures`、`resolveVirtualMeshLighting`、`buildPbrUniformValues`）、`logic/VirtualMeshRuntime.ts`（材质 uniform/绑定/采样器/光照选项/动态切换） | baseColor/emissive 用 `rgba8unorm-srgb` 硬件 sRGB 解码；normal/orm 用 `rgba8unorm` 线性；采样器 linear/linear/linear mipmap + repeat + maxAnisotropy 4（不依赖 float32-filterable）；VTC1 4 通道 `generateMipmap: true` 在 `@feng3d/webgpu` 生成 mip；世界空间 triplanar（VGM 页面顶点未上传 UV，保持无 UV 依赖）；材质槽仍为单运行时单材质（VWP1 场景按实例 `materialId` 选材质；多材质混合同一簇内未做 → Phase C）；完整 glTF/IBL 环境贴图未接入 |
| **阴影（方向光自阴影）** | `scene.shadows = true`（示例 `?shadows=1` / WorldDemo 默认开、`?shadows=0` 关）；仅 PBR 路径生效 | `quality/shadow.ts`（簇包围球 AABB → 光空间正交相机、纹素归一化偏置、`buildShadowUniformValues`）、`shaders/tsl/shadow.ts`（深度顶点着色器，4 桶 DrawIndexedIndirect）、`shaders/tsl/pbr.ts`（`sampler_comparison` + `textureSampleCompare` 3×3 PCF + 法线偏移）、runtime shadow pass（`VirtualMeshShadow`，1024² depth32float，4 MiB） | 纹素归一化偏置 `depthBias = texelWorldSize*1.5/depthRange`、法线偏移 `texelWorldSize*2.5*(1-N·L)`（0.1×/1×/10× 不变，修复 VM #9 世界绝对偏移）；**边界**：虚拟几何写自有阴影贴图并自阴影，不写/不读 feng3d ForwardRenderer 阴影图集（跨管线接收/共享留 Phase C）；多运行时各自独立阴影贴图（不互相投影） |
| **后处理链** | `scene.postProcess = true`（默认；PBR 路径 `rgba16float` HDR 目标 + 全屏后处理）/ `false`（片元内联同一 ACES+sRGB 直写画布，用于对比/旁路）；另含 `preserveBackground` | `shaders/tsl/postprocess.ts`（全屏三角形 + 曝光 + ACES/Reinhard/linear + gamma2.2 + `src-alpha` 混合）、`shaders/tsl/tonemap.ts`（PBR 内联与后处理共用公式）、runtime `VirtualMeshPostProcess` pass + `hdrTexture`（rgba16float，8 B/像素） | 开/关画面逐像素一致（maxDiff ≤ 2/255，强差异 0）；`preserveBackground=true` 或 `shadeOverlay` 时画布 `loadOp:'load'` + `src-alpha` 混合，透明区域保留主 pass 背景/天空盒；**边界**：抗锯齿（MSAA/FXAA/TAA）未实现，留 Phase C；不接入 feng3d 现有后处理链（仓库核心无通用后处理组件） |
| **天空盒/环境光/最小 IBL** | `lighting`（`ambientSkyColor/Intensity`、`ambientGroundColor/Intensity`、`lightDirection/Color/Intensity`、`exposure`、`toneMap`、`shadowStrength`）；`scene.preserveBackground` 保留主 pass 天空盒 | `shaders/tsl/pbr.ts`（半球环境漫反射 + 反射方向环境高光近似 + Fresnel 粗糙度衰减）、`logic/VirtualMeshPbr.ts`（默认/解析光照配置，示例从 Scene ambient/方向光同步） | **最小统一**：半球环境光 + 解析环境高光近似 + 可保留主 pass 背景/天空盒；**边界**：未采样 feng3d `SkyBox` cubemap 做真实 IBL（`samplerCube` 环境预过滤留 Phase C） |
| **逐三角形剔除 + 间接绘制** | `scene.triangleCulling = true`（示例 `?tricull=1`）+ `triCullMinPixels`（默认 0.25 px²，`?tricullpx=0` 仅背面/退化）；`CreateVirtualMeshRuntimeOptions.triCullCapacity`（默认 `min(DAG 三角形总数, 32M)`，示例 `?tricullcap=`） | `shaders/tsl/triCull.ts`（reset / cull / finalize compute；7 storage ≤ 8）、`quality/tri-cull.ts`（CPU 参考 `cullTrianglesReference`、`parseTriCullStats`、`compareTriCullResults`、`buildTriCullUniformValues`）、`shaders/tsl/pbr.ts` `pbrTri`（`DrawIndirect`：3 顶点 × 可见三角形数，顶点从 `visibleTris` 解包 clusterId/triIndex）、runtime 资源/统计/`verifyTriangleCulling` | 剔除：退化（NDC 面积≈0）+ 可选背面（NDC CCW 面积 <0，与光栅化 `frontFace:'ccw'+cullFace:'back'` 一致）+ 微三角形（投影像素面积 < 阈值）；近平面/相机后方/非有限投影**保守保留**；原子压缩写 `visibleTris`，`finalize` 写 `DrawIndirect [3, min(visible,capacity), 0, 0]`；**边界**：仅作用于 PBR shade 路径（visibility buffer/depth prepass 仍按簇绘制；二者同时开启时 vis 仍为簇粒度）；无间接 dispatch（cull 仍固定 workgroups = ceil(totalClusters/64)，间接绘制参数已 GPU-driven；`dispatchWorkgroupsIndirect` 评估见 §19） |
| **移动端/Android 兼容** | `runtime.getMobileCompatReport()`（15 项）、`runtime.getQualityProfile()` / `recommendQualityProfile(input)`（low/medium/high 档位） | `quality/mobile-compat.ts`（新增 6 项检查 + `recommendQualityProfile` + `selectTextureUploadPath`） | 无 Android 真机：桌面实测 13 pass / 2 warn / 0 fail；模拟移动默认限制单测覆盖 low/medium/high；真机矩阵与画布 usage 条件生成留 #1063/Phase C |
| **示例接入** | `VirtualMeshDemo`：`?pbr=1`（加载 4 张 VTC1 57,600 B）、`?shadows=1`、`?tricull=1`、`?tricullpx=`、`?post=0`、`?preservebg=1`、`?baseline=0`（10M+ 跳过静态基线构建）、`?asset=../../virtual-mesh/citadel_1024.vgc`；`__vm.setPbr/setShadows/setPostProcess/setPreserveBackground/setTriangleCulling/verifyTriangleCulling/getQualityProfile/getPbrState/getTriangleCullingState`。`VirtualMeshWorldDemo`：PBR+阴影默认开（`?shadows=0` 可关），按 VWP1 实例 `materialId` 解析各自材质/贴图；静态与 `?streaming=1` 流式分支共用 `WORLD_SCENE_OPTIONS`（`shadows/postProcess/triangleCulling`），`?streaming=1&shadows=1&tricull=1` 流式下同样生效；`getSnapshot()` 暴露实际 `scenes`/`requested`，`getRuntimeStates()` 回读 GPU 阴影/剔除统计（流式 `verifyTriangleCulling()` CPU 参考边界见 `virtual-mesh-world.md` §5.3/§12） | `packages/feng3d/examples/src/renderer/VirtualMeshDemo.ts`、`VirtualMeshWorldDemo.ts` | 默认参数保持 Phase A 基线（PBR/阴影/逐三角形剔除默认关；WorldDemo 为 PBR 示例阴影默认开）；既有 Phase A 50/50 验收与 WorldDemo 20/20 验收回归通过；`verify-virtual-mesh-streaming-phaseb.mjs` 新增 A2 流式+画质开关场景（本地无 10M+ 资产 35/35 PASS）；无 WebGPU/缺资产回退保持 |

## 17. Phase B 量化数据（1440×840 / Chrome 159 headless / RTX 3070 / Node v22.24.0）

### 17.1 `citadel_128.vgm`（196,608 源三角形 / 3,520 簇 / 200 页）画质对比

| 对比 | 指标 | 数据 |
|---|---|---|
| Lambert 无贴图基线 vs PBR 贴图 | 几何覆盖 | 非背景像素均 **161,703 px（13.37%）**（轮廓/深度一致） |
| | 画质差异 | 强差异（>16/255）161,670 px = **13.37%**；平均绝对差 **4.917/255**；最大 578/255（纹理/BRDF/环境光全面替换着色公式） |
| | PBR 贴图加载 | 4/4 VTC1 通道 57,600 B（128² BC1/BC5/BC4x3）→ RGBA8 256 KiB 解码 + mip 链 |
| 后处理开 vs 关（PBR） | 逐像素 | maxDiff **2/255**、强差异 **0**、平均 0.002/255（仅 rgba16float 量化；两条路径共用 ACES+sRGB 公式） |
| 阴影开 vs 关（PBR） | 逐像素 | 差异 36,089 px = **2.98%**（强差异 20,239 = 1.67%，平均 0.567/255，最大 467）；非背景像素不变（无漏画/无几何变化） |
| | 阴影贴图 | 1024² depth32float 4 MiB；`texelWorldSize=0.010227`、`depthRange=10.54`、`depthBias=0.001455`；lightDir (0,1,0) |
| 逐三角形剔除（0.25 px²） | 统计 | 输入 88,727 → 可见 **49,371**（背面 37,530 / 退化 0 / 微三角 1,826 / 近平面保留 0 / overflow 0）；剔除率 **44.36%**；DrawIndirect `[3, 49371, 0, 0]` |
| | GPU vs CPU 参考 | 计数全等 + 可见记录集合全等（missing 0 / extra 0 / 0 mismatch） |
| | 画布差异 | 23 px（**0.0019%**，仅亚像素微三角；平均 0.002/255） |
| 逐三角形剔除（阈值 0，仅背面/退化） | 统计/画质 | 可见 51,197（背面 37,530 / 退化 0）；画布与基线逐像素 **0 差异**（maxDiff 0；光栅化背面语义完全一致） |
| 逐三角形剔除显存 | 128 资产 | 可见表容量 392,182 u32（1.57 MB）+ 统计/间接参数 48 B = **1,568,776 B** |
| 显存分项（1440×840） | PBR | 质量资源 22.67 MB（Hi-Z 12.90 + HDR 9.68 + occlusion 状态 0.09） |
| | PBR+阴影 | 26.86 MB（+shadowMap 4.19 MB） |
| | PBR+逐三角形剔除 | 24.24 MB（+triCull 1.57 MB） |
| 移动端评估（全链路开启） | 15 项 | **pass 13 / warn 2 / fail 0**（warn：`android-vm-issue-7` 无真机、`texture-compression-bc` 设备未请求 BC 特性走 CPU 解码回退）；建议档位 **high** |

### 17.2 10M+ 大资产 `citadel_1024.vgc`（不入库；本地 `tools/vgm-offline` 生成/放置）

> 资产：`citadel_1024.vgc` 62,818,296 B（VGC1 v1.1 VMR3，来源 `citadel_1024.vgm` 154,191,370 B 的 40.74%）；**12,582,912 源三角形 / 226,443 簇 / 11,708 页 / 25,139,295 DAG 三角形 / 17,871,347 DAG 顶点**；仓库 `.gitignore` 排除（仅本地测试，不入库）。加载 `?asset=../../virtual-mesh/citadel_1024.vgc&vis=0&baseline=0`：首页就绪 **8.46–9.15 s**（fetch 146–224 ms / decode 5.67–5.83 s / unpack 1.19–1.25 s / 基线 0.36–0.39 s）；全程 0 console/page/validation error。

| 案例 | 选中簇 / 绘制三角形 | 画质/阴影/剔除数据 | 显存（device buffer+texture） |
|---|---|---|---|
| Lambert 基线 | 9,785 簇 / 1,017,816 tri；4 桶 `[567,420,5534,3264]`；剔除率 95.68% | 非背景 162,613 px（13.44%）；画布均值 17.54 | 541.2 MB + 9.7 MB = 550.9 MB；质量资源 13.89 MB |
| PBR 贴图 | 同上（几何覆盖完全一致 162,613 px） | 强差异 162,564 px = **13.44%**；平均 5.111/255；画布均值 20.19 | 541.2 MB + 23.9 MB = 565.1 MB；质量资源 23.56 MB（+HDR 9.68 MB） |
| PBR + 阴影 | 同上 | 阴影开/关差异 33,983 px = **2.81%**（强差异 18,330 = 1.52%，平均 0.521/255）；`texelWorldSize=0.010757`、`depthRange=10.53`、`depthBias=0.001532` | 565.1 MB + 4.19 MB = 569.3 MB；质量资源 27.76 MB |
| PBR 遮挡关（`occlusion=0`） | **21,108 簇 / 2,209,923 tri** | 遮挡开（9,785）比关少 **11,323 簇 = 最终遮挡剔除 11,323**（阶段一 11,323 / 补洞 0）；画布逐像素差异 **1 px（<0.001%，平均 0.000，f32 深度预通道 less-equal 与无预通道 less 的共面 tie-break）**，无漏画 | 558.6 MB |
| PBR + 逐三角形剔除（cap 2,000,000） | 输入 1,017,816 → 可见 **421,616**（背面 349,853 / 退化 3 / 微三角 246,344 / overflow 0）；剔除率 **58.58%**；DrawIndirect `[3, 421616, 0, 0]` | GPU vs CPU 参考：1,017,816 三角形中阈值边界个位数舍入差（GPU 背面 349,853 vs CPU 349,845、退化 3 vs 11、微三角 246,344 vs 246,346、可见 421,616 vs 421,614；缺失 1 / 多余 3 = 0.0008%）；画布差异 6,746 px = **0.56%**（0.25 px² 微三角剔除，非几何错误） | 573.1 MB；triCull 缓冲 8.00 MB（可见表 2,000,000 u32） |

- 与 #1061 Phase A 数据关系：Phase A 的单资产 `citadel_128` 四视角 Hi-Z 两阶段正确性（0 漏画/开画布 diff 0）在本 Phase B 10M+ 上延续为「开/关选中簇差=最终遮挡剔除（11,323），画布 1 px tie-break 差异」；10M+ 资产 12.58M 源三角形为 Phase A 文档 §12「10M+ 可复测」的实机数据补齐。
- 口径说明：DAG 三角形总数 25.14M 是默认 triCull 容量安全上界（约 100 MB）；10M+ 验收以 `?tricullcap=2000000`（8 MB）覆盖当前视口可见 421,616 tri（overflow 0），通用容量策略见 §14/§21。

## 18. Phase B 逐三角形剔除/间接 dispatch 评估与最小实现

- **已实现（最小闭环）**：`reset → cull → finalize` 三个 compute（每帧）；`cull` 对 4 桶选中簇逐三角形（每线程一簇，簇内 ≤128 三角形）做 f32 投影面积分类；通过者 `atomicAdd(&triStats[0],1)` 取槽写入 `visibleTris[slot] = (clusterId<<7)|triIndex`；`finalize` 写 `DrawIndirect` 参数 `[3, min(visible,capacity), 0, 0]`；shade 使用 `pbrTri` 顶点着色器（`gl_InstanceID` 索引可见表、`gl_VertexID` 为角点 0..2）与 `DrawIndirect`（非索引 3 顶点 × 可见三角形数），片元与簇路径共用同一 `pbr` 片元。
- **收益（实测）**：128 资产可见三角形 88,727 → 49,371（−44.36%），其中背面剔除 37,530（42.3%）、微三角 1,826；10M+ 资产 1,017,816 → 421,616（−58.58%），背面 349,853、微三角 246,344；顶点着色与图元装配量按可见三角形数线性下降（compute 自身为 O(选中簇内三角形)，10M+ 单帧耗时未单独打 timestamp，HUD CPU 提交耗时口径见 report.json）。
- **正确性**：阈值 0（仅背面/退化）画布与基线逐像素 0 差异（背面剔除方向/边界与光栅化完全一致）；0.25 px² 阈值仅影响亚像素微三角（128: 23 px / 0.0019%；10M+: 0.56%），并给出 GPU vs CPU 参考计数/记录校验；近平面/相机后方保守保留（不漏画）。10M+ 上 GPU f32 vs CPU f64 在阈值边界有 8/1,017,816（0.0008%）分类差，属数值舍入（与 Phase A 0.1× 边界簇同类）。
- **间接 dispatch 评估**：当前 cull triCull 仍用 CPU 已知的 `ceil(totalClusters/64)` 固定 workgroups，**未**改为 `dispatchWorkgroupsIndirect`（需要 GPU 侧写 dispatch 参数 + 二级 dispatch 读取前一 pass 计数，收益主要在超大簇数/动态可见簇极少时；当前 10M+ 总簇 226,443 → 3,539 workgroup 固定 dispatch 开销可忽略）；DrawIndirect 参数已完全 GPU 驱动。后续若要逐三角形完全 GPU-driven（簇选择后二次压缩），可在 Phase C 增加「GPU 写 dispatch 参数 + 间接 dispatch triCull」并补 GPU timestamp 对比。
- **边界/未做**：可见表容量安全上界 = DAG 三角形总数（25.14M→~100 MB，10M+ 需显式 `triCullCapacity` 或按页池上界）；visibility buffer/depth prepass 仍按簇绘制（未接入逐三角形可见表）；微三角阈值会引入亚像素空洞（默认 0.25 px² 为画质/性能折中，可用 `?tricullpx=0` 严格等价基线）。

## 19. Phase B 移动端/Android 兼容评估结论

- **本机无 Android 设备**，真机未实测（如实标注）；Phase B 新增 6 项纯函数评估 + `recommendQualityProfile()` 档位策略，全部有单测（`qualityPhaseB.spec.ts`）。
- 桌面实测（全链路 PBR+阴影+后处理+逐三角形剔除）：**15 项 pass 13 / warn 2 / fail 0**；warn 为 `android-vm-issue-7`（无真机）与 `texture-compression-bc`（设备未请求 BC 特性 → VTC1 走 CPU 解码 RGBA8 回退 57,600 B → 256 KiB，功能完整无 feature 依赖）。桌面建议档位 **high**。
- 降级矩阵（`recommendQualityProfile` 单测覆盖）：

| 设备/场景 | 档位 | 遮挡剔除 | 可见性缓冲 | PBR 贴图 / mipmap | 阴影 | 后处理 | 逐三角形剔除 | 流式/页池 |
|---|---|---|---|---|---|---|---|---|
| 移动默认（无 `bgra8unorm-storage`、storage 8、binding 128 MiB、10M+ 未流式） | **low** | 开 | 关 | compressed-fallback / 无 mip | 关（512² 预留） | 关 | 开（storage≥7）0.5 px² | 建议流式 / 16 MB |
| 中端/10M+ 流式（binding < 512 MiB 或 10M+ 流式） | **medium** | 开 | 关 | full / mip | 开 1024² | 开 | 开 0.25 px² | 按需流式 / 24 MB |
| 桌面高端（`bgra8unorm-storage` + ≥512 MiB） | **high** | 开 | 关 | full / mip | 开 1024² | 开 | 开 0.25 px² | 非流式可 / 48 MB |

- 具体降级项：无 BC 特性 → BC1 不走直传、全部 CPU 解码 RGBA8（`selectTextureUploadPath` 判定，回退逻辑已实现）；低端关闭阴影/后处理/mipmap（`shadowMap` 512²/close、`postProcess` off、`createVtc1TextureData({generateMipmap:false})` 由调用方按档位选择）；`maxStorageBufferBindingSize ≤ 128 MiB` + 10M+ 必须流式（#1059 已合并）；`bgra8unorm-storage` 缺失仍依赖 `@feng3d/webgpu` 画布 usage 条件生成（留 #1063/#1065）。
- **Android 真机后续**：在 Android Chrome/SwiftShader 跑 `virtualMeshQualityPhaseBVerify.mjs`（含 PBR/阴影/逐三角形剔除）与截图对比；若 VM #7 类现象复现，优先排查 baseVertex、u16 索引打包、storage 绑定与 `bgra8unorm-storage` 画布 usage。

## 20. Phase B 测试、验收与交付

- **新增/更新单测**：`packages/virtual-mesh/test/qualityPhaseB.spec.ts` **21 条**（阴影相机/偏置尺度不变/退化回退、逐三角形剔除分类/近平面保守/容量溢出/多簇边界、移动端 15 项与 low/medium/high 档位、PBR 材质/贴图数据对象与回退、uniform/统计纯函数、分支边界补充、`transformLoadedVirtualMeshAsset` 每实例变换、世界包默认 fetch 错误分支、Phase B 着色器生成断言）；`shaders.spec.ts` 反射存储计数扩至全部 27 个着色器模块（新增 pbr/pbrTri/shadow/post/triCull 共 10 项均 ≤8 storage）；`quality.spec.ts` 移动端默认检查数 9→15。`virtual-mesh` 包（合并 #1059 Phase B 后）**34 文件 / 239 条（236 passed + 3 skipped 基准 spec）**；本包覆盖率实测 **文件 57/60、语句 80.6 / 分支 74.7 / 函数 87.6 / 行 83.0**（≥ 既有按包地板 80.34/74.64/87.38/82.96 减 0.2 容差，未下调基线）。
- **自动验收**：`node packages/feng3d/examples/src/renderer/virtualMeshQualityPhaseBVerify.mjs --url http://127.0.0.1:3000/src/renderer/VirtualMeshDemo.html --out <dir> --screenshots <dir> --big` → **RESULT: PASS (20/20 checks)**（本批未带 `--big` 时 15/15，10M+ 资产不入库默认 skipped）；证据 `pr-screenshots` 分支 `1061-phase-b/`（12 PNG + report.json + run.log + console.log；commit-pinned raw 链接见 PR 正文）；Phase A 既有 `virtualMeshQualityVerify.mjs` **50/50 PASS**、WorldDemo `verify-virtual-mesh-world-demo.mjs` **20/20 PASS** 回归通过。**流式画质开关（#1061/#1059 后续修复）**：`scripts/verify-virtual-mesh-streaming-phaseb.mjs` 新增场景 A2（`?streaming=1&shadows=1&tricull=1`）：`getSnapshot()` 实际场景参数、`getRuntimeStates()` GPU 统计（3 runtime `shadow.enabled=true/mapSize=1024`、`triCull.enabled=true` 且 `inputTriangles>visibleTriangles>0`、`drawArgs=[3,visible,0,0]`、`overflow=0`）、流式阴影开/关画面强差异 0.735%、与静态同参数强差异 0.266%、流式收敛 `[true,true,true]`、0 error；本地无 10M+ 资产 **35/35 PASS**（含 10M+ 场景 52/52）；同批回归 Phase A 50/50、WorldDemo 20/20、Phase B 15/15（未传 `--big`，10M+ 资产不入库默认 skipped）。**边界**：流式 `verifyTriangleCulling()` 的 CPU 参考（CPU 侧 arena 镜像）未维护，流式以 GPU 统计+画面对照为准，留 Phase C。
- **证据截图清单（1440×840 纯画布/含 HUD，均 headless Chrome 159 + RTX 3070）**：

| 文件 | 用途 | 非背景像素/占比 | 说明 |
|---|---|---|---|
| `phaseb-128-lambert.png` | 128 Lambert 基线 | 161,703 / 13.37% | 均值 18.38 |
| `phaseb-128-pbr.png` | 128 PBR 贴图 + HDR 后处理 | 161,703 / 13.37% | 强差异 13.37%（vs Lambert），均值 20.33 |
| `phaseb-128-pbr-postoff.png` | 128 PBR 后处理关闭（内联 ACES+sRGB） | 161,703 / 13.37% | 与 postOn maxDiff 2/255、强差异 0 |
| `phaseb-128-pbr-shadow.png` | 128 PBR + 自阴影 PCF | 161,703 / 13.37% | 阴影差异 2.98%、强差异 1.67% |
| `phaseb-128-pbr-tricull.png` | 128 逐三角形剔除 0.25 px² | 161,680 / 13.37% | 差异 23 px（0.0019%） |
| `phaseb-128-pbr-tricull-px0.png` | 128 逐三角形剔除仅背面/退化 | 161,703 / 13.37% | 画布与基线 0 差异 |
| `phaseb-128-pbr-shadow-tricull.png` | 组合全链路（PBR+阴影+后处理+剔除） | 161,703 / 13.37% | 0 error，统计自洽 |
| `phaseb-10m-lambert.png` | 10M+ Lambert 基线 | 162,613 / 13.44% | 9,785 簇 / 1,017,816 tri |
| `phaseb-10m-pbr.png` | 10M+ PBR | 162,613 / 13.44% | 强差异 13.44%（vs Lambert） |
| `phaseb-10m-pbr-shadow.png` | 10M+ PBR + 阴影 | 162,613 / 13.44% | 阴影差异 2.81% |
| `phaseb-10m-pbr-noocclusion.png` | 10M+ 遮挡关闭 | 162,613 / 13.44% | 21,108 簇；与遮挡开 1 px tie-break 差 |
| `phaseb-10m-pbr-tricull.png` | 10M+ 逐三角形剔除（cap 2M） | 155,867 / 12.89% | 421,616 可见 / 剔除 58.58%；画布差异 0.56%（微三角） |

- **复现命令（干净 clone）**：`npm ci` → `npm run build --workspace eslint-plugin-feng3d` → `npx vitest run packages/virtual-mesh`（34 文件 / 239 条）→ `npm run types:packages` / `npm run lint:ci` / `npm run lint:examples` → dev server `npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3000` → 运行 `virtualMeshQualityPhaseBVerify.mjs`（无 `--big` 为 128 干净复现；放 `citadel_1024.vgc` 到 `packages/feng3d/examples/resources/virtual-mesh/` 后加 `--big` 复测 10M+，资产不入库）。
- **AC 状态（#1061 Phase B 部分）**：

| AC | Phase B 状态 | 证据 |
|---|---|---|
| AC-1 遮挡剔除正确 + 调试模式与数据 | **Phase A 达成 + Phase B 10M+ 扩展验证** | §17.2 10M+ 遮挡开/关选中簇差=最终剔除 11,323、画布 1 px tie-break（<0.001%）；128 Phase A 50/50 回归保持；调试模式 10 种 |
| AC-2 材质/阴影/后处理与 feng3d 一致或明确差异 + 小物体与移动端结论与修复 | **Phase B 主体达成（最小统一 + 明确边界）；Android 真机留 Phase C** | §16 能力/边界表 + §17 数据 + §19 移动端 15 项/档位/降级矩阵；差异与边界如实列明（未共享 ForwardRenderer 阴影图集/cubemap IBL、无 MSAA/FXAA、无 Android 真机） |
| AC-3 画质对比截图/指标归档 | **达成** | `pr-screenshots` `1061-phase-b/` 12 PNG + report.json（20/20 checks + 10M+ 5 案例）+ PR 正文 commit-pinned 内嵌；仓库未入库截图/大资产 |

## 21. Phase B 风险、限制与 Phase C / 后续映射

| 风险/限制 | 影响 | 缓解/后续 |
|---|---|---|
| 阴影仅虚拟几何自阴影（自有 1024² 深度图 + PCF 3×3） | 不与 feng3d ForwardRenderer 阴影图集共享；虚拟几何不投射到 feng3d 传统网格、也不接收传统网格投影；多运行时各自独立阴影图 | Phase C：由 View 统一 shadow pass/共享图集或输出深度到主 pass；当前开关 `shadows=false` 可完全旁路 |
| 环境光/IBL 为解析半球 + 反射近似 | 非真实 cubemap IBL，金属反射细节有限 | Phase C：接入 feng3d `SkyBox` cubemap（samplerCube 预过滤/BRDF LUT）并与 `preserveBackground` 统一；当前可经 `lighting` 调整环境色 |
| 后处理无 MSAA/FXAA/TAA | 轮廓锯齿与 Phase A 相同（未新增抗锯齿） | Phase C：4× MSAA（WebGPU 支持 multisample resolve）或 FXAA 全屏 pass；`postProcess` 链已就绪 |
| 逐三角形剔除仅作用 PBR shade 路径 | 与 visibilityBuffer/depth prepass 同时开启时 vis 仍簇粒度；容量安全上界 25M tri ~100 MB | 10M+ 用 `triCullCapacity`（验收 cap 2M=8 MB、overflow 0）或按页池上界；Phase C：可见表分块/按页池驻留分配 + vis/depth 也走逐三角形 + 间接 dispatch |
| 微三角阈值 0.25 px² 引入亚像素空洞 | 画布差异：128 23 px（0.0019%）、10M+ 0.56% | 默认阈值可按画质配置；`triCullMinPixels=0` 严格与基线逐像素一致 |
| 10M+ 上 GPU f32 vs CPU f64 阈值边界舍入 | 1,017,816 三角形中 8 个分类差（0.0008%）、画布 1 px tie-break | 已在验收脚本按容差记录并如实报告；如需逐位一致可 CPU 参考改用 f32 或加 epsilon |
| 无 Android 真机 | 真机驱动/性能未实测；`bgra8unorm-storage` 依赖现有画布 usage | 档位策略/单测已覆盖；真机矩阵 #1063/Phase C；`bgra8unorm-storage` 条件 usage 留 #1063/#1065 |
| 流式模式无 CPU 参考逐记录校验 | `verifyTriangleCulling()` 依赖 CPU 侧 arena 镜像（仅静态路径维护）；流式下 CPU 参考不可用 | 流式以 `getRuntimeStates()` GPU 统计（`triCull.inputTriangles/visibleTriangles/drawArgs`）与画面对照验收；CPU 镜像/逐记录校验留 Phase C |
| 无贴图/缺资产回退 | 保留 Lambert 基线（不传 `pbrMaterial`）；VTC1 缺失通道 1×1 纯色回退；WebGPU 缺失提示 | 已由 Phase A 50/50 + WorldDemo 20/20 回归验证 |
| 10M+ 资产不入库 | 干净 clone 仅 128 资产；10M+ 需本地生成/放置 | 文档/脚本 `--big` 自动探测、缺失记 skipped；资产 sha256/生成命令见 §17.2 与 docs/virtual-mesh-offline-pipeline.md |
| 资产/基准许可 | 全部代码为 feng3d 原创 MIT；VTC1 贴图为程序化生成（tools/vgm-offline/pbr-procedural.mjs）；无第三方素材 | `node scripts/check-license-compliance.mjs` 通过；未引入 VM 代码 |

**关闭口径**：#1061 保持 OPEN（Phase A + Phase B 已交付，Phase C 剩余：完整 feng3d 管线共享/IBL/抗锯齿/间接 dispatch/Android 真机矩阵）；PR 使用 `Refs #1061` 不自动关闭。

---

# Phase C（#1061）：共享主场景阴影 / cubemap IBL / MSAA·FXAA / 深度 SSAO / 严格间接分发 / 画布条件 usage / 10M+ 自动门禁

> 日期：2026-12-17（CST）；分支 `feat/virtual-mesh-m2p5-quality`（base `origin/master=774830ed`，已含 Phase B #1093/#1094、#1060C #1095、#1062C #1096、#1059C #1098）；**pinned 证据采集于提交 `174733855`（运行时代码 `27c749dea`）**，其后仅 docs/metadata/边界测试/非有限 sun 参数兜底、schema 重新生成、CI 接线及合并 master #1099，**未在最终 head 重采 GPU 证据**（证据摘要保留 `measuredAt=2026-12-17T16:09:52.533Z`、`commit=174733855`，不伪绑新 head）。
> 关联 issue：Refs #1061（**#1061 保持 OPEN**，Phase C 为部分/主体交付）；条目 #135 合并后关闭。
> 自动验收脚本：`packages/feng3d/examples/src/renderer/virtualMeshQualityPhaseCVerify.mjs`（Node 22 + Playwright headless Chrome，128 标准 19 项 + 10M+ 3 项 = 22 项）；本地/CI 门禁：`docs/benchmarks/1061c-quality-thresholds.json` + `docs/benchmarks/1061c-quality-summary.json` + `qualityThresholds.spec.ts` + `node scripts/check-virtual-mesh-quality-thresholds.mjs`。
> 与 Phase B 关系：Phase C 默认开关全部关闭（`antiAliasing:'none'`、`ibl:false`、`ssao:false`、无共享阴影源）。**pinned 证据仅 Phase C 22/22**（`docs/benchmarks/1061c-quality-summary.json` `verify`）；Phase A/B 未在本 PR 提供 pinned 复跑证据（作者自述/待回归），不作为当前验收依据。

## 22. Phase C 能力、开关与实现落点

| 能力 | 开关（`VirtualMeshScene` / 运行时选项 / 示例 URL） | 实现落点 | 一致性 / 边界 |
|---|---|---|---|
| **共享主场景阴影图（最小统一）** | runtime 选项 `sharedShadowSource?: VirtualMeshSharedShadowSource` / `runtime.setSharedShadowSource(source \| null)`；辅助 `createSharedShadowSourceFromLight(light, { writeIntoSharedMap, viewProj })`；示例 `?sharedshadow=1`（`__vm.setSharedShadow(bool)`） | `quality/shared-shadow.ts`（源解析/矩阵与尺寸归一化/共享 uniform `params2=[1/mapW,1/mapH,1,0]`）、`shaders/tsl/pbr.ts`（纹素偏移改由 `vmShadowUniforms.params2` 提供，支持任意阴影图尺寸）、`logic/VirtualMeshRuntime.ts`（共享源时跳过自有 1024² 阴影 pass；`writeIntoSharedMap=true` 以 `depthLoadOp:'load'/depthStoreOp:'store'` 把虚拟几何深度追加写入外部阴影图；PBR 绑定外部 `shadowMap_texture`）、`VirtualMeshDemo`（`?sharedshadow=1`：View `passes=['Shadow','VirtualMeshCull','main','VirtualMeshShade']`、场景 `DirectionalLight.shadowType=1` + 显式阴影视锥 + 静态立方体投影体） | **已实测**：同一张 `DirectionalLight.shadowDepthTexture`（1024²）被 ForwardRenderer `ShadowRenderer` 写入静态投影体后，虚拟几何在其上追加深度并 PCF 采样（`shadow.mode='shared'`、`writeIntoSharedMap=true`、0 error、与自阴影差异 3.61% 像素 / 强差异 1.89%）。**边界**：① feng3d `ShadowRenderer` 为**每光源独立阴影贴图**（无多光源 atlas 打包），本 API 共享其中一张（首个方向光）；② 外部光源 viewProj 为世界空间，要求虚拟几何世界坐标与 `modelScale` 一致（示例/单资产场景满足）；组件带旋转/任意世界变换时需由调用方把 `viewProj × componentWorld` 预乘或等世界坐标接入；③ 共享图由外部渲染器创建/清理，运行时只 load/store 追加，不销毁外部纹理；④ 外部深度图纹素世界尺寸未知，缺省 NDC 深度偏置 `0.0015` 可经 `source.depthBias` 覆盖；⑤ 编辑器 #1062C 主视口仍用运行时自有 1024² 自阴影（组件局部空间叠加视图），共享 API 已就绪，跨空间统一留后续 |
| **SkyBox / cubemap IBL** | `scene.ibl = true`（示例 `?ibl=1`）；运行时 `environmentCube?: Texture` 可传外部 cubemap（如 SkyBox 同源贴图）；缺省按光照生成程序化 cubemap | `quality/environment.ts`（`createProceduralEnvironmentCube`：32×32×6 `rgba8unorm-srgb` 确定性 6 面，约 24 KiB；`environmentFaceDirection`/`sampleProceduralEnvironment` 纯函数 CPU 参考）、`shaders/tsl/pbr.ts`（`samplerCube environmentCube` 槽 20/21：`texture(envCube, Np)` 环境漫反射 + `texture(envCube, R)` 环境镜面，`params3.w` 与解析半球混合）、`logic/VirtualMeshPbr.ts`（`params3/params4`） | **已实测**：IBL 开/关覆盖一致，强差异 10.12%、平均绝对差 2.179/255（环境反射/漫反射真实替换解析半球）；程序化 cubemap 显存 24,576 B。**边界**：未做预过滤 mip 链/BRDF LUT（不采样 LOD，粗糙度用衰减近似）；`preserveBackground=true`（`loadOp:'load'` + `src-alpha` 混合）保持 Phase B 行为，示例默认主 pass 无 feng3d SkyBox 组件（可后续直接绑定 `SkyBox.s_skyboxTexture` 为 `environmentCube`）；**保留背景/主 pass 深度**：虚拟几何 pass 使用自有深度/或 `overlayDepth` 共享深度，`loadOp:'load'` 不覆盖主 pass 天空盒背景（Phase B 已验证，本批未改变语义） |
| **抗锯齿：FXAA / MSAA 4×** | `scene.antiAliasing = 'none' \| 'fxaa' \| 'msaa4'`（默认 `'none'` 保持 Phase A/B 像素基线；示例 `?aa=fxaa|msaa4`） | `quality/antialiasing.ts`（模式解析/常量/luma）、`shaders/tsl/postprocess.ts`（FXAA：luma 边缘检测 + 方向搜索 + 4 次加权 HDR 采样，共 8 次额外 `textureSample`，**无额外 pass/纹理**）、`logic/VirtualMeshRuntime.ts`（MSAA 4×：`RenderPassDescriptor.sampleCount=4` + `@feng3d/webgpu` 自动多重采样颜色附件 resolve 到 HDR/画布 + 自有 4× `depth32float` 深度附件；`postProcess` 开启时先 resolve 到 `rgba16float` 再走 HDR 后处理链） | **已实测**：FXAA 强边缘均值 45.31→37.16（−17.99%）、强差异 2.18%（仅边缘）、GPU timestamp 0.038→0.147 ms；MSAA 4× 强边缘均值 45.31→43.41（−4.18%）、强差异 0.46%、显存 +58.06 MB（`38707200+19353600` B，需注意移动端带宽/显存）。**边界**：① MSAA 4× 与 SSAO 互斥（多重采样深度不参与后处理 depth 采样，AO 自动关闭）；② `postProcess=false` 且需保留主 pass 背景（`preserveBackground`/overlay）时 MSAA 自动回退关闭（resolve 会覆盖整目标）；③ 无 TAA/时间性抗锯齿；④ 默认关闭，`recommendQualityProfile` 中 medium/high 推荐 `fxaa` |
| **深度屏幕空间 AO / 接触遮蔽** | `scene.ssao = true`（示例 `?ssao=1`）；`ssaoIntensity`（默认 0.75）、`ssaoRadius`（模型世界对角比例，默认 0.015） | `quality/ssao.ts`（AO 常量/尺度归一化半径/深度线性化/投影矩阵 near·far 提取/CPU 启发式参考）、`shaders/tsl/postprocess.ts`（后处理片元绑定 `depthTexture`（`depthSampler`/`textureLoad`）做 12 方向黄金角螺旋邻域比较，乘到 HDR 线性颜色后色调映射） | **已实测**：SSAO 开/关平均绝对差 0.655/255、变暗像素 108,995、强差异 2.66%、GPU timestamp 0.038→0.319 ms；0.1×/1×/10× 世界半径 0.01981/0.19814/1.98139 等比，/相机距离保持 0.01415 恒定（尺度不变）。**边界（如实）**：这是**深度-only 屏幕空间 AO/接触遮蔽最小实现，不是完整 GTAO**（无 G-Buffer 法线、无 horizon 积分/多步搜索/去噪）；固定 12 采样无随机纹理；MSAA 4× 或 `overlayDepth` 时自动关闭（仅自有 `depth32float` 可读）；可经开关关闭回 Phase B 基线 |
| **材质参数归一化（剩余项）** | `VirtualMeshPbrMaterial.uvScale`（triplanar 重复尺度，默认 0.85）、`uvOffset`（`[x,y]`，默认 `[0,0]`）；既有 `metallicFactor/roughnessFactor/normalScale/occlusionStrength/alphaCutoff/baseColorFactor/emissiveStrength`、`lighting` 环境/方向光/曝光/色调映射 | `logic/VirtualMeshPbr.ts`（`params3/params4` uniform：`[uvScale, uvOffsetX, uvOffsetY, iblEnabled]`、`[envIntensity, envMaxLod,0,0]`；`buildPostUniformValues` 扩展 FXAA/SSAO/相机参数）、`shaders/tsl/pbr.ts`（shader 内不再硬编码 triplanar 0.85 / 阴影 1/1024，全部由 uniform 提供）、`quality/scale-constants.ts` + 文档 §7 审计表 | 与 VM 对照口径：VM #9 的 5 个尺度常量在本仓均已有归一化处置（Phase A 投影最小距离/Hi-Z 相对偏置、Phase B 阴影纹素归一化/贴图 mipmap、Phase C AO 半径随模型对角归一化与 cubemap IBL）；世界空间 triplanar 仍是 3 平面重复采样（非资产 UV），UV 变换由 `uvScale/uvOffset` 控制，与 VM 的 UV 网格/量化口径不同（不可直接数值横比） |
| **严格 compute dispatchWorkgroupsIndirect + 可见三角形压缩** | 默认启用（簇 cull 始终间接分发；逐三角形剔除需 `scene.triangleCulling=true` + PBR） | `shaders/tsl/cull.ts` `buildVmClusterDispatchArgsShader`（GPU 读 `vmCullUniforms.flags.z=totalClusters` 写 `cullDispatch=[ceil(total/64),1,1,0]`）、`shaders/tsl/triCull.ts` `buildVmTriCullDispatchArgsShader`（GPU 读 4 桶选中簇计数写 `triDispatchArgs=[ceil(selected/64),1,1,0]`）、`logic/VirtualMeshRuntime.ts`（新增 `cullDispatch`/`triDispatchArgs` 缓冲；`cull` 与 `triCull.cull` ComputeObject 改用 `workgroupsIndirect: { __type__:'DispatchIndirect' }`；可见三角形由原子 `visibleTris` 压缩表 + `finalize` 写 `DrawIndirect`）、`quality/tri-cull.ts`（`computeClusterCullDispatchArgs`/`computeTriCullDispatchArgs`/`verifyIndirectDispatchArgs`/`computePhaseCMemoryBytes`；`readGpuStats`/`verifyTriangleCulling` 回读校验） | **已实测**：128 资产 `cull=[55,1,1]`（3520 簇）、`tri=[12,1,1]`（763 选中簇）；10M+ `cull=[3539,1,1]`（226,443 簇）、`tri=[153,1,1]`（9,785 选中簇），GPU 写出与 CPU 期望逐项一致；128 全链路 GPU==CPU 计数/记录 0 差异、overflow 0、DrawIndirect `[3,49371,0,0]`；10M+ GPU≈CPU 可见差 2 / missing+extra=4（阈值 ≤16，与 Phase B 相同的 f32/f64 阈值边界舍入）。**边界**：① 逐三角形压缩表用原子追加，记录顺序非确定性（集合/计数确定；`pbrTri` 按记录索引绘制，结果像素一致）；② 阶段二 `phase2` 与 Hi-Z/vis 仍用固定/簇粒度 dispatch，visibility/depth prepass 未接入逐三角形可见表（Phase B 边界延续）；③ GPU 写出 DispatchIndirect 参数仅实际作用于 cull 与 triCull，其他 compute（Hi-Z/vis/resolve）仍用 CPU 已知维度；④ 可见表容量仍为 `triCullCapacity`（10M+ 验收用 2,000,000 覆盖 421,616 可见三角形，overflow 0） |
| **画布 usage 条件生成** | 自动生效（`@feng3d/webgpu` `WGPUCanvasContext`） | `packages/webgpu/src/utils/canvasUsage.ts`（`resolveCanvasUsage` / `canCanvasFormatStorage`）：基础 `COPY_SRC|COPY_DST|TEXTURE_BINDING|RENDER_ATTACHMENT`；`STORAGE_BINDING` 仅在显式在 `configuration.usage` 请求且 `rgba8unorm` 或 `bgra8unorm`+`bgra8unorm-storage` 时加入；显式请求但不支持时剔除并 warning（不抛错） | **已实测**：桌面仍支持 `bgra8unorm-storage`；移动模拟（无该特性）画布检查由 warn 改为 pass，`configure` 不再因固定 STORAGE_BINDING 失败；`mobile-compat` 新增 `canvas-usage-conditional` 检查；不再因缺少该特性把设备直接判 low（`recommendQualityProfile` low/medium/high 由 storage 上限/规模/流式决定）。**边界**：仅改 usage 生成规则，不改变默认画布格式（`getPreferredCanvasFormat()`）；Android 真机仍未实测 |
| **移动端 / Android 评估更新** | `runtime.getMobileCompatReport()`（**20 项** = Phase A 9 + Phase B 6 + Phase C 5）；`getQualityProfile()` 新增 `antiAliasing/ssao/ibl` 字段 | `quality/mobile-compat.ts`（新增 5 项检查 + 档位字段；缺少 `bgra8unorm-storage` 不再独自强制 low） | 桌面全链路实测：**pass 18 / warn 2 / fail 0**（warn：`android-vm-issue-7` 无真机、`texture-compression-bc` 未请求 BC 特性）；全链路档位 high（`fxaa`/`ssao`/`ibl`），10M+ 非流式 medium。**无 Android 真机**：Android Chrome/SwiftShader 验证仍待 #1063/后续；降级策略：低端 `antiAliasing:none/ssao:false/ibl:false`、可关逐三角形剔除但簇 cull 间接分发保留 |
| **10M+ 自动门禁 / 阈值** | `node packages/feng3d/examples/src/renderer/virtualMeshQualityPhaseCVerify.mjs --big`（本地放置临时 `citadel_1024.vgc`，不入库）；`node scripts/check-virtual-mesh-quality-thresholds.mjs`；vitest `qualityThresholds.spec.ts`（CI 无 GPU 校验阈值/摘要） | `docs/benchmarks/1061c-quality-thresholds.json`（标准/10M+ 预算与画质阈值）、`docs/benchmarks/1061c-quality-summary.json`（实测摘要+commit+环境，无本机路径）、`packages/virtual-mesh/src/quality/thresholds.ts`（`validatePhaseCThresholds`/`validatePhaseCSummary`/`evaluatePhaseCStandardThresholds`/`evaluatePhaseCBigThresholds`/`evaluatePhaseCEvidence` 纯函数）、`scripts/check-virtual-mesh-quality-thresholds.mjs` | 阈值口径（实测留余量，**不引用 VM 公开数字**）：128 非背景容差 1200 px；FXAA edgeMeanRatio ≤0.995 / strong≤0.03 / diff≤0.15；MSAA strong≤0.02 / diff≤0.15 / edgeMeanRatio≤1.0；IBL strong≥0.005；SSAO mean 0.02..12 / darkened≥200；共享阴影 diffPixels≥100；submitP95≤120 ms；移动端 20 项 0 fail；10M+ firstFrame≤90 s、质量显存≤40 MB、device total≤800 MiB、GPU≈CPU 容差≤16、overflow=0、Phase C 开关全开且共享阴影。CI 门禁可直接跑 `qualityThresholds.spec.ts` + `scripts/check-virtual-mesh-quality-thresholds.mjs` |

### 22.1 新增/改动文件清单（Phase C）

- 运行时/纯函数：`packages/virtual-mesh/src/quality/{shared-shadow,environment,antialiasing,ssao,thresholds}.ts`（新）、`quality/{shadow,tri-cull,mobile-compat,scale-constants}.ts`（改）、`logic/{VirtualMeshPbr,VirtualMeshRuntime}.ts`、`data/VirtualMeshScene.ts`、`index.ts`
- 着色器（TSL 单源）：`shaders/tsl/{pbr,postprocess,shadow,cull,triCull,index}.ts`；`packages/tsl/src/glsl/texture/textureLod.ts`（新增 SamplerCube 重载，供 cubemap 采样；当前 PBR 使用无 LOD 采样）
- WebGPU：`packages/webgpu/src/utils/canvasUsage.ts`（新）、`caches/WGPUCanvasContext.ts`、`index.ts`、`test/canvasUsage.spec.ts`
- 单测：`packages/virtual-mesh/test/qualityPhaseC.spec.ts`（29 条）、`qualityThresholds.spec.ts`（6 条）、`shaders.spec.ts`（新增 `clusterDispatchArgs`/`triCull.dispatchArgs` 反射+存储约束）、`quality.spec.ts`/`qualityPhaseB.spec.ts`（移动端 20 项与画布条件 usage 同步）
- 示例/验收：`packages/feng3d/examples/src/renderer/VirtualMeshDemo.{html,ts}`（Phase C 控件/URL/API/HUD/共享阴影显式视锥+静态投影体）、`virtualMeshQualityPhaseCVerify.mjs`（新，22 检查）、`virtualMeshQualityPhaseBVerify.mjs`（移动端检查数 15→20）
- 基准/门禁：`docs/benchmarks/1061c-quality-thresholds.json`、`docs/benchmarks/1061c-quality-summary.json`、`scripts/check-virtual-mesh-quality-thresholds.mjs`、根 `package.json` 新增 `check:virtual-mesh-quality-thresholds`
- 文档：本节（保留 Phase A/B 原文，未改写历史数据）；[`virtual-mesh-benchmark-thresholds.md`](./virtual-mesh-benchmark-thresholds.md) §7 同步 Phase C 阈值与读数

## 23. Phase C 量化数据（1440×840 / Chrome 159.0.8154.60 headless / Node v22.24.0 / `citadel_128.vgm`）

环境（仅可证字段）：`adapter=nvidia / ampere /  /` · Chrome 159.0.8154.60 headless · Node v22.24.0 · 视口 1440×840。证据采集 commit `174733855`（运行时代码 `27c749dea`），未在最终 head 重采 GPU 证据。
基线场景：`?asset=../../virtual-mesh/citadel_128.vgm&vis=0&baseline=0&pbr=1&shadows=1`（PBR + 自有阴影，无 AA/IBL/SSAO/共享阴影）。
完整 JSON/PNG：`pr-screenshots` 分支 `1061-phase-c/`（commit-pinned raw 链接见 PR 正文；仓库不入库截图/大资产）。

### 23.1 标准资产画质对照（vs 基线；像素口径 `diff = |Δr|+|Δg|+|Δb|`，强差异 >24）

| 变体 | 覆盖（非背景像素） | 差异像素（占比） | 强差异（占比） | 平均绝对差 | 最大差 | 边缘强梯度均值（基线 45.309） | 关键量化/显存 | GPU timestamp（shade+post） | submit p95 |
|---|---:|---:|---:|---:|---:|---:|---|---:|---:|
| 基线（PBR+自阴影） | 166,337 | — | — | — | — | 45.309（强边 51,292） | shadow 1024² 4 MiB；质量显存 26.86 MB（26,864,912 B） | 0.0379 ms | 1.90 ms |
| **FXAA**（`?aa=fxaa`） | 166,335（−2） | 100,840（8.34%） | 26,354（2.18%） | 0.551 | 378 | **37.158（−17.99%）**；强边 34,046 | 无额外显存 | 0.1597 ms | 1.80 ms |
| **MSAA 4×**（`?aa=msaa4`） | 166,706（+369，MSAA 边缘覆盖采样差异，≤1200 容差） | 70,809（5.85%） | 5,556（0.46%） | 0.169 | 322 | **43.414（−4.18%）**；强边 50,632 | msaa color 38.71 MB + depth 19.35 MB = **+58.06 MB**（质量显存 84,925,712 B） | 0.2908 ms | 1.70 ms |
| **cubemap IBL**（`?ibl=1`） | 166,337（±0） | 165,981（13.72%） | 122,353（10.12%） | 2.179 | 219 | — | 程序化 cubemap 32²×6 = 24,576 B（质量显存 26,889,488 B） | 0.0379 ms（采样波动，见下注） | 1.80 ms |
| **深度 SSAO**（`?ssao=1`） | 166,337（±0） | 156,456（12.93%） | 32,153（2.66%） | 0.655（**仅变暗 108,995 px，变亮 0**） | 101 | — | 无额外显存 | 0.3697 ms | 1.70 ms |
| **共享主场景阴影图**（`?sharedshadow=1`） | 166,337（±0） | 43,633（3.61%） | 22,883（1.89%） | 0.634 | 509 | — | 共享 1024²（无自有贴图；质量显存 26.86 MB 中 shadowMap 仍按自有预留统计口径） | 0.0379 ms（采样波动，见下注） | 1.70 ms |
| **全链路**（PBR+共享阴影+IBL+FXAA+SSAO+逐三角形剔除） | 166,307（−30 px，微三角阈值 0.25 px²） | — | — | — | — | — | triCull 输入 88,727 → 可见 49,371（背面 37,530 / 微三角 1,826 / 退化 0）；overflow 0；DrawIndirect `[3,49371,0,0]`；`cullDispatch=[55,1,1]`、`triDispatch=[12,1,1]`；质量显存 28,458,280 B | 0.2570 ms | 2.20 ms |

- **SSAO 尺度归一化**：`modelScale=0.1/1/10` 时 `radiusWorld=0.01981/0.19814/1.98139`（严格 10×/1× 等比），`radiusWorld / 相机距离=0.014153` 三者一致（投影像素半径恒定）。
- **间接分发校验**：`readGpuStats().indirectDispatch` 与 `verifyTriangleCulling().indirectDispatch` 回读验证：簇 cull `[55,1,1]` == `ceil(3520/64)`；逐三角形 cull `[12,1,1]` == `ceil(763/64)`；GPU==CPU 计数/记录 0 差异、overflow 0。
- **移动端评估（全链路）**：20 项 **pass 18 / warn 2 / fail 0**（warn：`android-vm-issue-7` 无真机、`texture-compression-bc` 未请求 BC 特性走 CPU 解码回退）；档位 high（`antiAliasing=fxaa`、`ssao=true`、`ibl=true`、`shadowMapSize=1024`、`triCullMinPixels=0.25`、`memoryBudgetMB=48`）。
- **10M+（本地 `citadel_1024.vgc` 62,818,296 B / sha256 `d003add9…`；不入库）**：最终摘要首帧就绪 **10,036 ms**（parse 116.6 / decode 6,894.0 / unpack 1,207.7 / baseline 373.2 ms；**pinned 摘要仅 10,036 ms**；8,477 / 8,938 ms 仅见本批文档/worker 叙述，未独立验证），0 error；选中簇 9,785 / 绘制三角形 1,017,816；`shadow.mode='shared'` + IBL + FXAA + SSAO 全开；`cullDispatch=[3539,1,1]`（`ceil(226443/64)`）、`triDispatch=[153,1,1]`（`ceil(9785/64)`）；逐三角形剔除输入 1,017,816 → 可见 421,616（背面 349,853 / 退化 3 / 微三角 246,344 / overflow 0）；GPU vs CPU 可见 421,616 vs 421,614（差 2）/ missing+extra=4（≤16 容差，f32/f64 阈值边界）；质量显存 35.78 MB；device total **550.6 MB**（≤800 MiB 预算）；submit p95 1.20 ms；移动端报告 20 项 0 fail（10M+ 非流式推荐 medium）。
- **性能口径说明**：`submitP95` 为示例页 CPU 提交耗时（主线程编码+提交，p95 均在 1.7–2.2 ms / 10M+ 1.2 ms，预算 120 ms；多次运行 0.8–2.2 ms），GPU timestamp 仅覆盖带 timestampQuery 的 pass（shade/post，单次样本 0.04–0.49 ms 波动明显，不含全部 compute/HDR 复制，故仅作相对趋势参考，不作跨机性能承诺）。最终数值以 `docs/benchmarks/1061c-quality-summary.json` 与 `pr-screenshots/1061-phase-c/report.json` 为准。
- 与 Phase B 回归关系（**作者自述/待回归，未在本 PR 提供 pinned 复跑证据，不作为当前验收依据**）：Phase B 自动化脚本 128 项口径设计保持（移动端检查数 15→20 已同步）；Phase C 默认开关关闭时 128 基线 `shadow.mode=self`、`antiAliasing=none`、`ibl/ssao=false`，PBR 着色与原 Phase B 基线一致（仅新增空样本/分支）；可见三角形 49,371 / 背面 37,530 / 微三角 1,826 与 Phase B 记录相同。

## 24. Phase C 测试、验收与交付

- **新增单测**：`qualityPhaseC.spec.ts` **29 条**（共享阴影源解析/矩阵/尺寸/光源提取/共享 uniform + getter 函数/异常/缺省分支；环境 cubemap 6 面方向/天空地面太阳/确定性/尺寸钳制/sRGB 线性段；抗锯齿解析/别名/luma；SSAO 尺度归一化/参数/深度线性化/投影矩阵 near·far/CPU 参考 + 非法输入；材质/后处理 uniform（FXAA/SSAO/MSAA 互斥/相机）；间接分发 args/校验/Phase C 显存分项；着色器生成断言（环境 cubemap、动态纹素、FXAA/SSAO/depth textureLoad、间接分发 shader）；场景默认值/移动端 20 项/档位；阈值校验/评测失败分支与错误结构）；`qualityThresholds.spec.ts` **6 条**（阈值/摘要结构、负例、标准/10M+ 评测、合并门禁）；`packages/webgpu/test/canvasUsage.spec.ts` **5 条**（条件 usage/特性/格式/warning）；`shaders.spec.ts` 新增 2 个 shader 模块反射与 ≤8 storage 断言（33 模块）。
- **自动验收**：`virtualMeshQualityPhaseCVerify.mjs --big` → **RESULT: PASS (22/22 checks)**（标准 19 + 10M+ 3；pinned 证据仅此 Phase C 22/22）；全程 0 console/page/validation error；**Phase A/B 未在本 PR 提供 pinned 复跑证据（作者自述/待回归），不作为当前验收依据**。
- **完整复现（干净 clone）**：
  ```bash
  npm ci --ignore-scripts --registry=https://registry.npmmirror.com --replace-registry-host=always
  npm run build --workspace eslint-plugin-feng3d
  npx vitest run packages/virtual-mesh packages/webgpu/test packages/tsl
  node scripts/check-virtual-mesh-quality-thresholds.mjs
  npm run types:packages && npm run lint:ci && npm run lint:examples
  # 启动 dev server（另一终端；headless 验收）
  npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3000
  node packages/feng3d/examples/src/renderer/virtualMeshQualityPhaseCVerify.mjs \
    --url http://127.0.0.1:3000/src/renderer/VirtualMeshDemo.html \
    --out tmp/vm-quality-phasec-evidence --screenshots tmp/vm-quality-phasec-evidence
  # 10M+ 本地复测：临时复制 citadel_1024.vgc 到 packages/feng3d/examples/resources/virtual-mesh/ 后加 --big，跑完删除（不入库）
  ```
- **截图/证据**：`pr-screenshots` 分支 `1061-phase-c/`：`phasec-128-base.png`、`phasec-128-base-hud.png`、`phasec-128-fxaa.png`、`phasec-128-msaa4.png`、`phasec-128-ibl.png`、`phasec-128-ssao.png`、`phasec-128-shared-shadow.png`、`phasec-128-all.png`、`phasec-128-all-hud.png`、`phasec-10m-all.png` + `report.json` / `run.log` / `console.log`（10 PNG + 3 日志/数据，commit-pinned raw 链接见 PR 正文；仓库不入库）。

## 25. Phase C AC 状态（#1061 保持 OPEN；AC-1/2/3 闭合口径）

| AC / Phase C 要求 | 状态 | 证据 / 剩余 |
|---|---|---|
| **AC-1** 遮挡剔除正确（无明显漏画/过绘）+ 可视化调试模式与数据 | **Phase C 部分交付**（Phase A/B 历史记录；本 PR pinned 证据仅 Phase C 22/22，Phase A/B 未在本 PR 提供 pinned 复跑证据，不作为当前验收依据） | Phase C 未改 Hi-Z/vis 逻辑；10M+ 全链路选中簇 9,785、遮挡/剔除统计与 Phase B 记录相同；间接分发/可见三角形压缩 GPU==CPU 校验通过；调试模式保持 10 种 |
| **AC-2** 材质/阴影/后处理与 feng3d 一致或明确差异 + 小物体与移动端结论/修复 | **Phase B 主体 + Phase C 部分达成（共享阴影最小统一 + cubemap IBL + FXAA/MSAA + SSAO + 条件画布 usage；差异/边界明确）** | §22 能力/边界表 + §23 量化；共享主场景阴影图实测接收+追加写入（与自阴影差异 3.61%）；cubemap IBL 10.12% 画质变化；FXAA 边缘 −17.99% / MSAA −4.18%；SSAO 尺度不变；画布 usage 条件生成使无 `bgra8unorm-storage` 设备不再配置失败；**未闭合**：Android 真机矩阵、完整多光源阴影 atlas、编辑器主视口跨空间共享、预过滤 IBL/BRDF LUT、完整 GTAO/TAA、流式路径 CPU 记录校验 |
| **AC-3** 画质对比截图/指标归档 | **达成（Phase C 部分）** | `docs/benchmarks/1061c-quality-summary.json` + `thresholds.json` + `pr-screenshots/1061-phase-c/` 10 PNG + report/run/console log（commit-pinned）；10M+ 资产不入库 |
| **Phase C 重点工作项** | 逐项状态见下 | |
| 1) 共享阴影/IBL/天空盒统一 | **最小统一达成（明确边界）** | 共享 API/示例/实测（§22/§23）；天空盒 `loadOp:'load'` 保留背景沿用 Phase B；编辑器接入/外部 SkyBox 自动绑定留后续 |
| 2) MSAA/FXAA | **达成（默认回退 none）** | FXAA 后处理内 + MSAA 4× 颜色/深度 resolve；边缘能量/差异/显存/耗时量化；无 TAA |
| 3) GTAO/常量归一化/材质参数 | **部分达成**：深度 SSAO/接触遮蔽最小实现 + AO 半径尺度归一化 + 材质 uvScale/uvOffset/金属度粗糙度法线强度等参数归一化；**未做完整 GTAO** | §22/§23；GTAO 法线 G-Buffer/horizon 积分/去噪留后续 |
| 4) 严格 indirect dispatch/可见三角形压缩 | **达成（最小可行+校验）**：GPU 写 DispatchIndirect（簇 cull + triCull）实际 `dispatchWorkgroupsIndirect`；GPU 写 DrawIndirect；GPU==CPU/overflow 0 回读校验 | 128 与 10M+ 实测；原子压缩顺序非确定、vis/depth prepass/phase2 dispatch 仍簇粒度（边界） |
| 5) 画布 usage 条件生成/移动端/Android/10M+ 门禁 | **画布条件 usage 达成；移动端评估更新（20 项/档位）；10M+ 自动门禁/阈值达成；Android 真机未测** | `canvasUsage.ts`+单测；移动端桌面 pass18/warn2/fail0；阈值/摘要/单测/脚本；10M+ pinned 实测 10,036 ms / 550.6 MB / overflow 0（8.5 s 档仅文档/worker 叙述未独立验证）；无 Android 真机（留 #1063/后续） |
| 6) 测试/文档/证据/PR/CI | 见交付报告/PR | 新单测 40 条（29+6+5）+ 2 shader 模块；headless 22/22；docs/benchmarks/PR/报告；CI 以最终 PR 状态为准 |

**关闭口径**：#1061 保持 **OPEN**（Phase A/B/C 主体交付；剩余：Android 真机/跨 GPU 矩阵、多光源阴影图集、编辑器跨空间共享阴影、预过滤 cubemap IBL/BRDF LUT、完整 GTAO/TAA、流式路径 CPU 逐记录校验等）；条目 #135 合并后关闭。PR 使用 `Refs #1061`（不关闭 issue）。

## 26. Phase C 风险、限制与后续映射

| 风险/限制 | 影响 | 缓解 / 后续 |
|---|---|---|
| 共享阴影仅首个方向光、世界空间 viewProj | 多光源/组件旋转缩放场景需调用方换算或无法直接共享 | API `viewProj` 支持 getter/预乘矩阵；多光源 atlas/编辑器跨空间共享后续；`setSharedShadowSource(null)` 回退自阴影 |
| MSAA 4× 显存/带宽 +58 MB（1440×840） | 移动端高分辨率下带宽压力大 | 默认 `antiAliasing:'none'`；低端档位 none/fxaa；MSAA 与 SSAO 互斥否则需 G-Buffer 多采样解析 |
| 深度 SSAO 为屏幕空间启发式（无 GTAO 法线/horizon） | 边缘可能过/欠遮蔽，远景/细几何效果有限 | 12 方向固定采样、无随机噪声、尺度归一化；可关开关；完整 GTAO 留后续（需 G-Buffer 法线/深度） |
| cubemap IBL 无预过滤 mip/BRDF LUT | 粗糙金属反射近似有限；仅程序化/外部 cubemap | 与解析半球混合可关闭；`environmentCube` 支持外部贴图；预过滤/BRDF LUT 留后续 |
| 共享阴影外部偏置缺省 0.0015（纹素世界尺寸未知） | 外部深度图尺寸/场景尺度差异可能导致轻微漏光/过暗 | `source.depthBias/normalBiasWorld` 可覆盖；示例显式视锥 + 静态投影体实测 0 error；编辑器/多光源后续细化 |
| 逐三角形压缩表原子追加顺序非确定 | 记录顺序不稳定（集合/计数/像素一致）；极端容量耗尽 overflow>0 | `triCullCapacity` 可配；校验 overflow 0/GPU==CPU；按页池/视口上界分块留后续 |
| 10M+ GPU f32 vs CPU f64 阈值边界舍入 | 可见三角形 2 个差、missing+extra=4（0.0004%） | 阈值容差 ≤16 + 如实记录；可 CPU 参考改 f32/加 epsilon；本批未改以保证 Phase B 口径一致 |
| 10M+ 资产不入库 | 干净 clone 只能验证 128；10M+ 需本地放置 | 阈值/摘要 JSON 入库（commit-pinned 数据），`--big` 自动探测缺失则 skipped；复现命令见 §24 |
| 无 Android 真机/跨 GPU 矩阵 | 真机驱动/格式/性能未实测；WebGPU Core 默认 limits 下 10M+ 仍需流式 | 移动端 20 项评估/档位/降级策略单测；画布 usage 条件生成已解耦 `bgra8unorm-storage`；真机矩阵留 #1063/后续 |
| 编辑器 #1062C 主视口使用自有 1024² 自阴影 | 未直接复用主场景阴影图（局部空间叠加视图） | 共享阴影 API/参数已统一（`createSharedShadowSourceFromLight`/`setSharedShadowSource`）；编辑器接入留后续 |
| 性能阈值仅同机 CPU 提交口径 + 部分 pass GPU timestamp | 不构成跨机 GPU 性能承诺 | 阈值宽松防结构性回归；不引用 VM 数字；跨机权威基准留 #1063 |
| 许可 | 新增代码/着色器/脚本/文档均为 feng3d 原创 MIT；未复制 VM 代码/素材 | `node scripts/check-license-compliance.mjs` 99/99 PASS；无本机绝对路径；无大资产入库 |


---

## 27. 核心冲刺 A（#1061）：渲染 / 素材 / 画质对齐 webgpu-virtual-mesh（2026-12-18）

> 状态：**现行（2026-12-18）**。Phase A/B/C 历史记录（§1–§26、`1061c-quality-summary.json` / `1061c-quality-thresholds.json`）保留不改，
> 其中的历史数字/回归为历史归档或作者本地自述、未在本 PR 以 pinned 复跑（非本轮独立验证）；本批为负责人「尽快与 VM 齐平」的核心冲刺 A，
> 详细数据/开关/复跑/证据清单见 [`virtual-mesh-parity-render.md`](./virtual-mesh-parity-render.md)，
> 唯一入库量化数据 [`benchmarks/1061d-parity-metrics.json`](./benchmarks/1061d-parity-metrics.json)（v2：`expected` 确定性指标 + `timingBounds` 验收区间 + 资产/相机哈希）。
> 证据绑定：clean checkout 采集的 pinned `report.json` 须满足 `meta.gitHead`=最终待审 head、`meta.workingTreeDirty=false`、
> `canonicalCheck.expectedMatch=true` 且 `timingBoundsPass=true`；截图/报告在 `pr-screenshots` 分支 `1061-parity/`（15 张 PNG + report/run.log/离线基准，commit-pinned 链接见 PR 正文）。

- **GTAO 替代深度 SSAO**：`scene.ssao=true`（`?ssao=1`）升级为 2-pass 半分辨率 GTAO（法线重建 + 6 方向×4 步 horizon + 5×5 双边深度去噪）；128 场景开/关前景 diff **161,578 px（13.358%）**、强差异 130,131 px（10.758%，全部变暗）、meanAbsDiff **2.190/255**、PSNR 22.22 dB / SSIM 0.92525；尺度 0.1×/1×/10× 屏幕像素半径恒定（ratio 0.014152782）；2 张半分辨率 rgba8unorm 显存 **2,419,200 B**（质量分项 39,447,824→41,867,024 B）；关闭开关 / MSAA 4× / overlay 自动回 Phase B/C 基线。
- **阴影默认 2048²（可回退 1024²）**：`VM_SHADOW_MAP_SIZE=2048`、`scene.shadowMapSize`（缺省 2048，合法 256..4096）、示例共享主场景 `DirectionalLight.shadowMapSize=2048`、`?shadowmap=1024` 与面板回退；2048 vs 1024 强差异 804 px（0.066%）、PSNR 45.28 dB / SSIM 0.99753，阴影显存 16,777,216 vs 4,194,304 B；PCF 保持 3×3（9 tap）；`recommendQualityProfile` high/medium/low = 2048/1024/512。
- **真实照片级 PBR 素材 + AVIF 运行时/默认/回退**：Khronos DamagedHelmet（CC-BY-4.0，作者 ctxwing / theblueturtle_；2K/1K，本地 `.gitignore` 忽略不入库）4 通道；运行时 `VirtualMeshTextureLoader` 用浏览器 `createImageBitmap` 解码 AVIF/PNG（无额外依赖）+ VTC1 同步解码，默认 `auto = AVIF → PNG → VTC1`，示例 `?assetmat=real|procedural`（默认 procedural）/ `?texfmt=auto|avif|png|vtc1` / `?texres=1k|2k`，缺失/失败回退程序化 VTC1 并 HUD 提示。2K 4 通道体积：AVIF **1,127,042 B**（PNG 20,358,519 的 5.54%、VTC1 14,680,320 的 7.68%）；材质加载验收区间 AVIF 2K 150–500 ms / VTC1 350–900 ms / PNG 200–600 ms / 1K AVIF 30–150 ms（pinned 原始值见 report）；渲染 AVIF vs PNG 强差异 **3 px（0%）**、平均绝对差 0.034、PSNR **53.46 dB** / SSIM **0.99988**；1K AVIF 338,333 B；真实 2K 贴图使设备总显存 58,795,973 → 149,134,613 B（纹理 128,053,077 B）。
- **10M+（本地 `citadel_1024.vgm` 154,191,370 B / 12,582,912 源三角，不入库）**：全开（真实 2K AVIF + 共享 2048² 阴影 + GTAO + IBL + FXAA + 逐三角形剔除 + 共享主场景阴影）整页加载 **6.5–9.0 s 区间**、选中簇 9,700 / 绘制三角形 1,009,043（剔除率 95.72%）、Hi-Z 最终剔除 11,406、逐三角形剔除 1,009,043→可见 **419,796（58.40%，overflow 0）**、质量显存分项 **50,783,356 B（48.43 MiB）**、设备总显存 **694,040,893 B（661.9 MiB，含 2K 贴图 mip 纹理 144,830,293 B）**、submit p50/p95 0.4–1.2 / 0.5–6 ms、rAF p50/p95 15–21 / 16–22 ms（验收区间，pinned 原始值见 report）、0 error。
- **验证**：`virtualMeshParityVerify.mjs --big --require-clean --canonical ...` **10/10 PASS**（0 console/page/validation error；真实缺失回退仅预期 404 网络日志；canonicalCheck expectedMatch/timingBoundsPass 通过）；新增单测 **16 条**（`qualityParity.spec.ts` 8 + `textureLoaderParity.spec.ts` 8），`vitest run packages/virtual-mesh` 43 files passed + 4 skipped / 351 passed + 4 skipped；`types:packages` 25 包通过；许可门禁 99 项 0 失败。
- **更新后的 VM 对比（要点）**：环境遮蔽从「无 G-Buffer 深度 SSAO」→ 半分辨率 GTAO（逼近 VM XeGTAO，仍差 2-Mip 线性深度/LDS 去噪的带宽优化）；阴影从 1024² → **2048² + 3×3 PCF**（对齐 VM 2048²/5-tap rotated 的量级）；真实素材/AVIF 从「程序化 128² + 离线评估」→ **真实 2K/1K PBR + AVIF 运行时加载/默认/回退 + 体积/加载/渲染对比**（仍差 Cb-null 2 通道/BC 直传/素材入库托管）；10M+ 仍为单资产本地验收（跨机/同条件对比留 #1063）。VM 数字（commit `563e2b04`）未修改、仅参考、不直接横比。
- **剩余/后续**：真实素材入库/托管与 AVIF 默认策略（#1060 决策）、Cb-null/BC5/BC4x3 GPU 直传与 mip、GTAO 2-Mip/LDS 优化、Phase C 10M+ 历史阈值（≤40 MiB，早于 2048²+GTAO）迁移（#1063）、多光源阴影/图集、预过滤 cubemap IBL/BRDF LUT、完整 TAA、跨机/自托管 GPU 基准（#1063）、编辑器跨空间共享阴影（按负责人决定暂不排期）。#1061 保持 OPEN。

## 28. 核心冲刺 C（#1061 / #1060）：GTAO 2-Mip+LDS、BC 直传/mip、真实素材与 AVIF 默认策略收尾（2026-12-18）

> 状态：**现行（2026-12-18）**。详细数据/开关/复跑/证据清单见 [`virtual-mesh-parity-render.md`](./virtual-mesh-parity-render.md) §8，
> 唯一入库量化数据 [`benchmarks/1061e-parity-metrics.json`](./benchmarks/1061e-parity-metrics.json)（expected 确定性 + timingBounds 验收区间；clean head 采集）。
> §1–§27 为历史记录（保留不改；10M+ 本批未重跑）。

- **GTAO 2-Mip 线性深度 + LDS 共享内存去噪（默认）**：`scene.gtaoMode` 缺省 `'2mip'`，`'legacy'` 保留片段回退（`?gtaomode=` / `__vm.setGtaoMode`）。
  深度金字塔 mip0 720×420 + mip1 360×210（rgba8unorm 16-bit sqrt 打包视深）共 **1,512,000 B**；AO 近步读 mip0、远步读 mip1（循环内无全分辨率深度读/逆投影除法）；
  去噪为 8×8 工作组 compute + 12×12 瓦片 LDS（1,152 B 共享内存，预载约 2.25 texel/像素 + 1 次写，替代旧片段 25 次读）。
  128 场景：2mip vs 基线前景 diff **161,392 px（13.343%）**、强差异 135,359 px（11.190%，全变暗）、meanAbsDiff 2.203、PSNR **22.27 dB**、SSIM 0.90538；
  2mip vs legacy 强差异 59,603 px（4.927%）、PSNR 28.61 dB、SSIM 0.9352；GTAO 质量分项 43,379,024 B（legacy 41,867,024 B，+1,512,000 B），
  设备总显存 61,517,753 vs 60,005,657 B；尺度比恒 0.014152782。
- **真实素材 + AVIF 默认策略 + Cb-null normal**：DamagedHelmet 1K AVIF 小样入库（4 文件 **335,284 B**）+ `LICENSE.md`/`metadata.json`/`ATTRIBUTION.md`
  （上游许可同时列 CC-BY-4.0 与 CC-BY-NC-4.0）；2K 与 PNG/VTC1 本地不入库。示例默认 `assetmat=auto` 优先 1K AVIF，`?noavif=1` 回退 PNG/VTC1，
  缺失回退程序化 VTC1。normal 离线 BT.709 Cb-null 2 通道 + 运行时 XY 重建 Z：2K AVIF 4 通道 **1,117,528 B**（PNG 5.49%、VTC1 7.61%，normal 103,764 B）；
  AVIF vs PNG 强差异 1 px（0%）、PSNR 53.28 dB、SSIM 0.99987；1K AVIF vs 2K AVIF 强差异 5 px、PSNR 50.89 dB；离线 normal PSNR 44.57 dB / 法线角 0.62°。
- **BC 直传/mip 补齐**：`createVtc1GpuTextureData` + 引擎压缩纹理写入（显式 `bytesPerRow`/`rowsPerImage` 256 B 对齐、mip 逐层 writeTexture、压缩格式 usage/显存精确计）；
  VTC1 默认 BC 直传（BC1/BC5/BC4x3 + CPU mip 链，ORM 拆 3×`bc4-r-unorm`），无 BC 特性/`?bc=0` 回退 RGBA8。
  2K 4 通道：GPU 纹理字节 **19,573,512 B** vs RGBA8 **89,478,480 B（−78.13%）**；纹理显存 129,565,081 → **59,660,104 B（−53.96%）**；
  设备总显存 150,646,713 → **80,741,736 B**；BC vs RGBA8 画质强差异 0.526%、PSNR 34.20 dB、SSIM 0.98988；加载墙钟 2K VTC1 验收区间 700–3000 ms
  （trial 1,638 ms；RGBA8 回退 350–1400 ms，trial 769 ms；CPU mip 重编码代价约 +0.9 s）。
- **验证**：`virtualMeshParityVerify.mjs` 13/13 checks（GTAO 2mip/legacy、阴影、AVIF、BC 直传/回退、auto/noavif、缺失回退、切换；0 page/validation/console 应用错误）；
  新增单测 7 条（`qualityParity` +1、`textureLoaderParity` +2、`packages/webgpu/test/compressedTextureUpload.spec.ts` +4）；
  `vitest run packages/virtual-mesh` 44 passed + 4 skipped（48）/ 359 passed + 4 skipped（363）。
- **VM 对比更新要点**：GTAO 从「单 mip 片段」→ 2-Mip 线性深度 + LDS 共享内存去噪（对齐 VM 思路；VM 为 r32float + 可分离 H/V 两 dispatch，本仓为 rgba8 打包 + 单 dispatch 5×5）；
  素材从「仅本地真实 AVIF」→ 1K AVIF 小样入库 + auto 默认 + 无 AVIF/缺失回退 + normal Cb-null 2 通道（ORM 保留 RGB 以保金属度 B，VM ARM 只用 RG）；
  BC 从「仅上传辅助」→ 引擎 PBR 路径真实接入 BC1/BC5/BC4x3 直传 + mip（显存/画质/加载量化）；VM 仅参考、未改其数字。
- **剩余**：BC CPU mip 重编码加载代价（Worker/离线预生成 mip）、AVIF→GPU 压缩路径、ORM Cb-null、10M+ 本批未重跑、AO pass timestamp/跨机矩阵（#1063）、
  多光源阴影/预过滤 IBL/TAA（VM 非必须）与编辑器跨空间共享阴影（暂不排期）。#1061/#1060 保持 OPEN。
