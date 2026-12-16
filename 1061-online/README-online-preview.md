# #1061 Phase A 线上预览验收证据（pr-screenshots 分支，仅证据、不入库主分支）

- 任务：feng3d M2 #1061 Phase A（Hi-Z 两阶段遮挡剔除 + 二次补洞 / r32uint Visibility Buffer + 8×8 tile 延迟解析 / 调试可视化与数据 / 小物体与移动端结论）
- 被验 PR：#1084（Ready，label `preview:VirtualMeshDemo`），最终 head `f9488b661b5110521d2ea6b5dd98116d490efdd1`（`fix(virtual-mesh): 修复示例页相对资产加载与预览回退`；前置 head `4ee465249`）
- 线上目标页：https://feng3d-labs.github.io/feng3d-previews/preview/pr-1084/engine/src/renderer/VirtualMeshDemo.html
- 采集时间：2026-12-16T23:39:22.593Z ~ 2026-12-16T23:39:50.931Z（UTC；2026-12-17 CST）；meta.json builtAt=2026-12-16T23:34:11Z、sha=f9488b661b5110521d2ea6b5dd98116d490efdd1、pr=1084
- 环境：headless Playwright（`headless:true`，无可见窗口）+ Chrome 159.0.8154.60 + Node v22.24.0；Windows + NVIDIA Ampere（RTX 3070）；1440×840 @1x
- 资产：平台按同源 `../../virtual-mesh/manifest.json` 选择轻量预览资产 `citadel_128.vgm`（2,470,327 B / sha256 `7c937be174eb659449032be0dd930bdb63c210148eaf7f83332fc12395e12646` / 196,608 源三角形 / 3,520 簇 / 200 页）；未探测/未 404 完整 `citadel_1024.vgm`

## 线上实测结论

- 默认打开（无参数）：`ready=true`、`fallback=false`、`assetSource=preview-fallback`、遮挡开关=true、VisBuffer 开关=true、状态「状态：就绪（虚拟几何最小闭环）」；Diagnostics console/page/validation error = 0/0/0；无 >=400 响应、无失败请求；仅请求页面/2 个 JS/`manifest.json`/`citadel_128.vgm` 共 5 条，全部 200。
- 线上预热（按需提交设计下默认静态首帧仅 1 帧，HUD 提示 Hi-Z 等待第 2 帧；显式 `__vm.requestRender()` 第 2 帧后）：选中 763 簇 / 88727 tri / 4 桶 [63,10,34,656]；阶段一剔除 406 / 补洞回选 0 / 最终剔除 406 / hizApplied=true；CPU 参考 pass=true（GPU=763/CPU=763，missing=0，extra=0，阶段一 406/406，阶段二 406/406）；Hi-Z 一致性 pass=true；VisBuffer/tile/解析 pass=true（tileWordMismatches=0，mismatch=0，zeroMismatch=0，compared=161703，maxAbsDiff=0.0029216259717941284）。
- 线上遮挡开/关（中景视角）：选中 695 vs 1365；visibility buffer 逐像素差异 0（covered 475633 vs 475633）；画布逐像素 diffPixels=0 / maxDiff=0 / meanAbsDiff=0；开/关两侧 CPU 参考均 pass=true，关闭后无 occlusion 载荷（hasOcclusionPayload=false）。
- 线上遮挡调试跳变帧（near→far）：阶段一剔除 849、补洞回选 788、最终剔除 61；hizApplied=true。
- 线上调试模式截图：occlusion / hiz / visbuffer / tiles 全部渲染有效；最终 diagnostics console/page/validation = 0/0/0（adapter: nvidia / ampere /  / ）。

## 线上暴露并修复的问题（记录）

- 首轮线上（head `4ee465249`，preview run `49931098735` / deploy `49931300479`）默认打开时示例页请求绝对根路径 `/virtual-mesh/citadel_1024.vgm` → HTTP 404 → 回退现有网格路径（未就绪）；`?asset=/virtual-mesh/citadel_128.vgm` 绝对根路径同样 404。
- 修复提交 `f9488b661`：`VirtualMeshDemo` 默认资产改为相对示例页解析（`../../virtual-mesh/`）+ 读取同源 `virtual-mesh/manifest.json`（在线预览只含轻量资产时直接加载 `citadel_128.vgm`，零 404 探测；本地有完整资产优先完整、失败回退轻量；`?asset=` 保持同源校验与显式失败回退网格语义）；无运行时/TSL 改动。
- 新 head 重建预览（preview run `49932637281` / deploy `49932832918`）后线上默认页就绪、0 404、0 error，本目录为复测证据。

## 截图清单（1440×840）

| 文件 | 用途/画面描述 | 尺寸 | 字节 | 非背景像素 | 非背景占比 | 亮像素(>90) | 亮像素占比 | 均值 |
|---|---|---|---:|---:|---:|---:|---:|---:|
| `1061-online/1061-online-default-full.png` | 线上默认页（head f9488b661）：就绪非回退，HUD 显示资产来源/遮挡/VisBuffer/overdraw；默认遮挡+VisBuffer 开关开启 | 1440×840 | 371358 | 273230 | 22.59% | 224216 | 18.54% | 28.31 |
| `1061-online/1061-online-default-canvas.png` | 线上默认页纯画布（默认视角；遮挡+VisBuffer 开启） | 1440×840 | 251250 | 161703 | 13.37% | 156104 | 12.91% | 18.38 |
| `1061-online/1061-online-warm-full.png` | 线上默认页预热第 2 帧后全页：HUD 显示阶段一剔除 406 / 最终剔除 406 / hizApplied=true | 1440×840 | 371047 | 272939 | 22.56% | 223761 | 18.50% | 28.24 |
| `1061-online/1061-online-overview-hud.png` | 线上默认视角概览 HUD（遮挡/Hi-Z/VisBuffer/Tile/overdraw/帧时/显存分项） | 1440×840 | 371469 | 273223 | 22.59% | 223952 | 18.51% | 28.26 |
| `1061-online/1061-online-occlusion-on.png` | 线上中景：遮挡剔除开启纯画布（选中 695 簇） | 1440×840 | 539347 | 475633 | 39.32% | 467248 | 38.63% | 35.55 |
| `1061-online/1061-online-occlusion-off.png` | 线上中景：遮挡剔除关闭基线纯画布（同视角 1365 簇；与开启图像逐像素 diff=0） | 1440×840 | 539347 | 475633 | 39.32% | 467248 | 38.63% | 35.55 |
| `1061-online/1061-online-debug-occlusion.png` | 线上遮挡调试（near→far 跳变帧：阶段一剔除 849 / 补洞回选 788 / 最终 61；蓝=阶段一可见，橙=二次补洞回选） | 1440×840 | 178133 | 140007 | 11.57% | 96682 | 7.99% | 22.24 |
| `1061-online/1061-online-debug-occlusion-canvas.png` | 线上遮挡调试纯画布 | 1440×840 | 60366 | 28232 | 2.33% | 28232 | 2.33% | 12.33 |
| `1061-online/1061-online-debug-hiz.png` | 线上 Hi-Z mip0 深度热图 | 1440×840 | 124876 | 823966 | 68.12% | 229541 | 18.98% | 54.88 |
| `1061-online/1061-online-debug-visbuffer.png` | 线上 Visibility Buffer r32uint 簇/三角形伪彩 | 1440×840 | 337736 | 273522 | 22.61% | 230154 | 19.03% | 39.47 |
| `1061-online/1061-online-debug-tiles.png` | 线上 8×8 tile 分类（全覆盖绿/部分黄/空深蓝/网格/边界红） | 1440×840 | 149532 | 280901 | 23.22% | 237639 | 19.65% | 32.52 |

- 机器记录：`1061-online/online-report.json`（含 initial/warm/occlusionCompare/occlusionDebugFrame/finalDiagnostics/requestLog/screenshots 像素统计）与 `1061-online/meta.json`（预览站 meta，sha=f9488b661b5110521d2ea6b5dd98116d490efdd1）。
- 截图仅作为验收证据托管于 pr-screenshots 分支，不进入 feng3d 主分支仓库（AGENTS.md §18）；采集全程 headless、无可见窗口/弹窗。
