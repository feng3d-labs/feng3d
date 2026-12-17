# #1063 Phase A 工程化证据（虚拟几何 M2）

- 采集日期：2026-12-17（CST）
- 源码分支：`feat/virtual-mesh-m2-engineering`（base `origin/master=30b1aeb3d`，PR 见 feng3d-labs/feng3d）
- 环境：Windows 10 Pro 19045 · Intel i7-10700F（16 线程）· 48 GB · Node v22.24.0 · Chrome 159.0.8154.60 headless · Edge 159.0.4402.55 headless · NVIDIA RTX 3070（驱动 32.0.15.6094，adapter `nvidia / ampere`）；离线资产链路在 WSL2 Ubuntu 24.04 / g++ 13.3.0 / Node v22.24.0 实测
- 输入资产：`packages/feng3d/examples/resources/virtual-mesh/citadel_128.vgm`（2,470,327 B / sha256 `7c937be174eb659449032be0dd930bdb63c210148eaf7f83332fc12395e12646`）
- 视口：1440×840 DPR=1（所有截图）；截图均为 headless Playwright/Chrome/Edge，无可见窗口

## 文件清单

| 文件 | 用途 | 尺寸/字节 | 像素统计（lit=RGB和>50 / bright=>160 / avg） |
|---|---|---:|---|
| `1063-baseline-VirtualMeshDemo.png` | e2e 视觉基线（默认全貌，隐藏覆盖层） | 1440×840 / 251,250 B | lit 161,703（13.37%）· bright 106,831（8.83%）· avg 55.15 |
| `1063-baseline-VirtualMeshMetricsDemo.png` | e2e 视觉基线（固定视角 A） | 1440×840 / 251,250 B | lit 161,703（13.37%）· bright 106,831（8.83%）· avg 55.15 |
| `1063-baseline-VirtualMeshStreamingDemo.png` | e2e 视觉基线（流式收敛后 `near`） | 1440×840 / 510,854 B | lit 1,209,600（100.00%）· bright 784,459（64.85%）· avg 222.95 |
| `1063-hud-VirtualMeshDemo.png` | 基准采集现场（HUD 全页） | 1440×840 / 370,933 B | lit 275,090（22.74%）· bright 174,481（14.42%）· avg 84.93 |
| `1063-hud-VirtualMeshMetricsDemo.png` | 基准采集现场（Metrics HUD） | 1440×840 / 399,684 B | lit 276,425（22.85%）· bright 198,856（16.44%）· avg 92.34 |
| `1063-hud-VirtualMeshStreamingDemo.png` | 基准采集现场（Streaming HUD） | 1440×840 / 345,472 B | lit 246,005（20.34%）· bright 155,137（12.83%）· avg 78.74 |
| `1063-quality-overview-hud.png` | 既有 #1061 画质验收脚本（50/50 PASS）默认 HUD 截图 | 1440×840 / 368,091 B | lit 273,937（22.65%）· bright 173,922（14.38%）· avg 84.47 |
| `1063-bench.json` / `.csv` / `-run.log` / `-stdout.log` | M2 轻量基准硬件 Chrome 复跑（29/29 PASS） | — | — |
| `1063-bench-compare-windows.json` | 比较器结果（硬门禁 15/15 + 性能阈值 22/22 PASS） | — | — |
| `1063-bench-edge.json` / `.csv` / `-run.log` / `-stdout.log` | Edge 159 跨浏览器基准（29/29 硬门禁 PASS；22 项性能阈值 SKIP(cross-env)） | — | — |
| `1063-bench-swiftshader.json` / `.csv` / `-run.log` / `-stdout.log` | 强制 SwiftShader 软件 WebGPU 冒烟（29/29 硬门禁 PASS；22 项性能阈值 SKIP(software-renderer)；gpuP50 12.179ms 仅记录不作性能证据） | — | — |
| `1063-vm-e2e-{chrome,edge,d3d12,swiftshader}.log` | e2e 3 页面 × 4 环境（Chrome/Edge/强制 D3D12/SwiftShader）日志，均 3 passed | — | — |
| `1063-asset-pipeline-report.json` / `-run.log` / `-cached-report.json` | WSL Ubuntu g++ 13.3 离线资产链路（冷编译 11/11 PASS / 缓存命中 10/10 PASS） | — | — |
| `1063-quality-verify-report.json` / `1063-quality-verify.log` | 既有 #1061 验收脚本 50/50 PASS 报告与日志 | — | — |

说明：仓库内 `.verify/virtualMesh.spec.ts/*.png` 是 e2e 基线（随源码 PR 提交，由 golden 清单守护）；本目录是 PR 证据副本与运行日志（不提交源码仓库）。基线环境/commit/阈值/口径见 `docs/virtual-mesh-ci-matrix.md` 与 `docs/virtual-mesh-benchmark-thresholds.md`。
