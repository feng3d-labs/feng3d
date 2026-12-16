# #1061 Phase A 验收截图与数据（pr-screenshots 分支，仅证据、不入库主分支）

- 任务：feng3d M2 #1061 Phase A（Hi-Z 两阶段遮挡剔除 + 二次补洞 / Visibility Buffer + 8×8 tile 延迟解析 / 调试可视化与量化数据 / 小物体与移动端结论）
- 工作分支：`feat/virtual-mesh-m2-quality`，base `origin/master = b218d7ee8`
- 采集时间：2026-12-17（CST）；headless Playwright + Chrome 159.0.8154.60（`headless:true`，无可见窗口）、Node v22.24.0、Windows、NVIDIA Ampere（RTX 3070）、1440×840 @1x
- 资产：`/virtual-mesh/citadel_128.vgm`（2.36 MB，196,608 源三角形 / 3,520 簇 / 200 页，仓库自带，干净 clone 可复现）
- 页面：`packages/feng3d/examples/src/renderer/VirtualMeshDemo.html?asset=/virtual-mesh/citadel_128.vgm`（遮挡剔除/Visibility Buffer 默认开启）
- 自动验收：`node packages/feng3d/examples/src/renderer/virtualMeshQualityVerify.mjs --url http://127.0.0.1:<port>/src/renderer/VirtualMeshDemo.html --out <evidence> --screenshots <shots>` → **50/50 PASS**，0 console/page/WebGPU validation error
- 指标数据：`1061-phase-a/report.json`（poses/遮挡对比/vis 校验/边界 tile/尺度/调试帧/画质对比/内存/移动端），`1061-phase-a/run.log`、`1061-phase-a/console.log`；对应仓库文档 [`docs/virtual-mesh-quality.md`](https://github.com/feng3d-labs/feng3d/blob/feat/virtual-mesh-m2-quality/docs/virtual-mesh-quality.md)（合并后 master）。

## 截图清单

| 文件 | 用途/画面描述 | 尺寸 | 字节 | 非背景像素 | 非背景占比 | 亮像素(>90) | 亮像素占比 |
|---|---|---|---:|---:|---:|---:|---:|
| `1061-phase-a/1061-debug-shaded.png` | 着色（默认视角 + HUD 全量量化数据） | 1440×840 | 369641 | 272381 | 22.52% | 224208 | 18.54% |
| `1061-phase-a/1061-debug-occlusion.png` | 遮挡调试（near→far 跳变帧：阶段一可见冷蓝灰 / 二次补洞回选亮橙红；阶段一剔除 848、补洞 784、最终 64） | 1440×840 | 176540 | 139319 | 11.52% | 97089 | 8.03% |
| `1061-phase-a/1061-debug-hiz.png` | Hi-Z mip0 深度热图（近/遮挡物亮暖色、远/空深蓝） | 1440×840 | 151552 | 823242 | 68.06% | 229896 | 19.01% |
| `1061-phase-a/1061-debug-visbuffer.png` | Visibility Buffer r32uint 簇/三角形伪彩色 | 1440×840 | 336367 | 272760 | 22.55% | 230524 | 19.06% |
| `1061-phase-a/1061-debug-tiles.png` | 8×8 tile 分类（全覆盖绿 / 部分黄 / 空深蓝 + 网格线 + 边界红描边） | 1440×840 | 147763 | 280237 | 23.17% | 238064 | 19.68% |
| `1061-phase-a/1061-canvas-occlusion-on.png` | 纯画布：遮挡剔除开启（中景，筛选 695 簇） | 1440×840 | 539347 | 475633 | 39.32% | 467248 | 38.63% |
| `1061-phase-a/1061-canvas-occlusion-off.png` | 纯画布：遮挡剔除关闭基线（同视角 1365 簇；与开启图像逐像素 diff=0） | 1440×840 | 539347 | 475633 | 39.32% | 467248 | 38.63% |
| `1061-phase-a/1061-canvas-virtual-shaded.png` | 纯画布：虚拟几何着色（最小 Lambert） | 1440×840 | 251250 | 161703 | 13.37% | 156104 | 12.91% |
| `1061-phase-a/1061-canvas-static-baseline.png` | 纯画布：静态网格 ForwardRenderer 基线（同视角；强差异 0.32%） | 1440×840 | 247606 | 161709 | 13.37% | 156831 | 12.97% |
| `1061-phase-a/1061-canvas-occlusion-debug.png` | 纯画布：遮挡调试（阶段一/补洞回选） | 1440×840 | 60320 | 28232 | 2.33% | 28232 | 2.33% |
| `1061-phase-a/1061-canvas-hiz.png` | 纯画布：Hi-Z 热图 | 1440×840 | 36615 | 1209600 | 100.00% | 161703 | 13.37% |
| `1061-phase-a/1061-canvas-visbuffer.png` | 纯画布：Visibility Buffer 伪彩 | 1440×840 | 213787 | 161703 | 13.37% | 161703 | 13.37% |
| `1061-phase-a/1061-canvas-tiles.png` | 纯画布：8×8 tile 分类 | 1440×840 | 11463 | 169536 | 14.02% | 169536 | 14.02% |
| `1061-phase-a/1061-scale-0_1.png` | 小物体 0.1× 尺度（全页 + HUD：选中 763 簇 / 88,727 tri / 与 CPU 参考一致） | 1440×840 | 369663 | 272366 | 22.52% | 224392 | 18.55% |
| `1061-phase-a/1061-scale-1.png` | 小物体 1× 尺度（全页 + HUD：选中 764 簇 / 88,855 tri） | 1440×840 | 369875 | 272328 | 22.51% | 224155 | 18.53% |
| `1061-phase-a/1061-scale-10.png` | 小物体 10× 尺度（全页 + HUD：选中 764 簇 / 88,855 tri，与 1× 完全一致） | 1440×840 | 369742 | 272381 | 22.52% | 224269 | 18.54% |
| `1061-phase-a/1061-overview-hud.png` | 概览 HUD（遮挡/Hi-Z/VisBuffer/Tile/overdraw/帧时/内存分项） | 1440×840 | 370214 | 272535 | 22.53% | 224365 | 18.55% |
| `1061-phase-a/1061-fallback-nowebgpu.png` | 回退：?no-webgpu=1 明确提示（0 console/page error） | 1440×840 | 15012 | 12147 | 1.00% | 11508 | 0.95% |
| `1061-phase-a/1061-fallback-missing-asset.png` | 回退：缺资产自动回退静态网格渲染路径（0 console/page error） | 1440×840 | 36787 | 1092721 | 90.34% | 221883 | 18.34% |

## 关键量化数据（详见 report.json）

- 四视角两阶段遮挡 + GPU vs CPU 参考：default: 选中 763 簇 / 88727 tri / 阶段一剔除 406 / 补洞回选 0 / 最终剔除 406 / CPU 参考 PASS；near: 选中 49 簇 / 5760 tri / 阶段一剔除 443 / 补洞回选 0 / 最终剔除 443 / CPU 参考 PASS；mid: 选中 695 簇 / 81839 tri / 阶段一剔除 670 / 补洞回选 0 / 最终剔除 670 / CPU 参考 PASS；far: 选中 754 簇 / 84734 tri / 阶段一剔除 236 / 补洞回选 0 / 最终剔除 236 / CPU 参考 PASS
- 遮挡开/关（中景）：选中 695 vs 1365（差 670 = 最终遮挡剔除 670）；visibility buffer 逐像素差异 0（covered 475633 vs 475633）；画布截图 diffPixels 0 / maxDiff 0
- VisBuffer/tile/解析：tile 分类逐字一致（tileWordMismatches 0）；解析 475633 像素 0 mismatch / 0 zeroMismatch（maxAbsDiff 0.00189971923828125，容差 5e-3）
- 边界 tile 1430×830（padded 1432×832）：boundaryTiles 282，zeroMismatchPixels 0，mismatchPixels 0，classificationMatch true
- 小物体尺度：0.1× 763 簇 / 1× 764 簇 / 10× 764 簇（1×=10× 完全一致；0.1× 差 1 个阈值边界簇，三尺度均 GPU==CPU）
- 遮挡调试跳变帧：near→far 阶段一剔除 848、补洞回选 784、最终剔除 64
- 虚拟几何 vs 静态基线画布：强差异(>16/255) 3818 px（0.32%），平均绝对差 0.305643/255，最大 72/255（来自最小 Lambert 与 feng3d 标准材质差异，几何轮廓一致）
- 移动端评估：pass 7 / warn 2 / fail 0（warn: bgra8unorm-storage、Android VM#7 未真机实测、管线旁路）
- 静止 60 rAF 提交测试：submit 47→47，version 7129→7129
- 显存分项：qualityBytes total 80731344（Hi-Z 双金字塔 12903904 + 纹理 9676800 + 缓冲 58150640）；设备总显存 245520796
- 全程 error：console 0 / page 0 / validation 0

> 采集环境无可见窗口/弹窗（headless Playwright）；截图仅作为验收证据托管于本分支，不进入 feng3d 主分支仓库（AGENTS.md §18）。
