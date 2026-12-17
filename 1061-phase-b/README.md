# #1061 Phase B 验收证据（pr-screenshots/1061-phase-b）

- 生成时间：2026-12-17T06:23:02.507Z
- 环境：Node v22.24.0 / Chrome 159.0.8154.60 / viewport 1440x840 / RTX 3070 (nvidia ampere) headless Playwright
- 自动验收：`packages/feng3d/examples/src/renderer/virtualMeshQualityPhaseBVerify.mjs` — **20/20 PASS**（0 console/page/validation error）
- 报告：`report.json`（含 checks 20 项、cases 10 个含 128 资产 7 案例与 10M+ 5 案例、mobileCompat 15 项、shadow/triCull/stats/memory/diagnostics）；`run.log`、`console.log`

| 截图 | 尺寸 | 非背景像素/占比 | 说明 |
|---|---|---|---|
| `phaseb-128-lambert.png` | 1440×840（251250 B） | 161703 / 13.37% | 128 资产 Lambert 基线（无贴图，默认 PBR 关）；平均亮度 18.38；errors 0 |
| `phaseb-128-pbr.png` | 1440×840（369611 B） | 161703 / 13.37% | 128 资产 PBR 贴图（VTC1 4 通道）+ HDR 后处理（ACES/sRGB）；平均亮度 20.33；errors 0 |
| `phaseb-128-pbr-postoff.png` | 1440×840（369594 B） | 161703 / 13.37% | 128 资产 PBR 后处理关闭（片元内联 ACES+sRGB 直写画布；与 postOn maxDiff ≤2/255）；平均亮度 20.33；errors 0 |
| `phaseb-128-pbr-shadow.png` | 1440×840（361645 B） | 161703 / 13.37% | 128 资产 PBR + 方向光自阴影（1024² depth32float + PCF 3×3，纹素归一化偏置）；平均亮度 19.76；errors 0 |
| `phaseb-128-pbr-tricull.png` | 1440×840（369683 B） | 161680 / 13.37% | 128 资产 PBR + 逐三角形剔除（0.25 px² 微三角阈值；差异 23 px=0.0019%）；平均亮度 20.33；errors 0 |
| `phaseb-128-pbr-tricull-px0.png` | 1440×840（369611 B） | 161703 / 13.37% | 128 资产 PBR + 逐三角形剔除（阈值 0 仅背面/退化；与基线逐像素 0 差异）；平均亮度 20.33；errors 0 |
| `phaseb-128-pbr-shadow-tricull.png` | 1440×840（361645 B） | 161703 / 13.37% | 128 资产组合全链路（PBR + 阴影 + 后处理 + 逐三角形剔除阈值 0）；平均亮度 19.76；errors 0 |
| `phaseb-10m-lambert.png` | 1440×840（328100 B） | 162613 / 13.44% | 10M+（citadel_1024.vgc 12,582,912 源三角形）Lambert 基线；平均亮度 17.54；errors 0 |
| `phaseb-10m-pbr.png` | 1440×840（398354 B） | 162613 / 13.44% | 10M+ PBR 贴图（几何覆盖一致，强差异 13.44%）；平均亮度 20.19；errors 0 |
| `phaseb-10m-pbr-shadow.png` | 1440×840（389682 B） | 162613 / 13.44% | 10M+ PBR + 阴影（差异 2.81%）；平均亮度 19.67；errors 0 |
| `phaseb-10m-pbr-noocclusion.png` | 1440×840（398352 B） | 162613 / 13.44% | 10M+ 遮挡剔除关闭（21,108 簇 vs 开 9,785；画布 1 px tie-break）；平均亮度 20.19；errors 0 |
| `phaseb-10m-pbr-tricull.png` | 1440×840（411902 B） | 155867 / 12.89% | 10M+ 逐三角形剔除（cap 2,000,000；1,017,816→421,616 可见，剔除 58.58%）；平均亮度 19.72；errors 0 |

## 关键指标（来自 report.json）

- 128 资产：Lambert vs PBR 强差异 13.37%（161,670/1,209,600 px）、平均 4.917/255；post 开/关 maxDiff ≤2/255、强差异 0；阴影开/关 36,089 px（2.98%）、强差异 20,239（1.67%）；逐三角形剔除 GPU==CPU（输入 88,727→可见 49,371，背面 37,530/微三角 1,826，overflow 0），阈值 0 画布 0 差异，0.25 px² 差异 23 px（0.0019%）。
- 10M+：`citadel_1024.vgc` 62,818,296 B / 12,582,912 源三角形 / 226,443 簇 / 11,708 页（不入库）；Lambert vs PBR 强差异 13.44%；阴影开/关 33,983 px（2.81%）；遮挡开/关选中 9,785 vs 21,108（差 = 最终剔除 11,323），画布 1 px tie-break（<0.001%）；逐三角形剔除 1,017,816→421,616（58.58%，背面 349,853/微三角 246,344，overflow 0），GPU vs CPU 阈值边界 8 个舍入差（0.0008%）；全程 0 error。
- 移动端/Android：15 项评估 pass 13 / warn 2 / fail 0（warn：无 Android 真机、无 BC 特性走 CPU 解码回退）；桌面建议画质档位 `high`。

> 截图仅存 `pr-screenshots` 分支，不进入主仓库（AGENTS.md §18）；10M+ 资产 `citadel_1024.vgc` 不入库，生成/放置命令见仓库 docs/virtual-mesh-quality.md §17.2/§20。
