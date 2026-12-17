# #1059 Phase C 浏览器验收证据（1059c）

- 生成方式：headless Playwright Chrome 159.0.8154.60（`--enable-unsafe-webgpu --enable-features=Vulkan,WebGPU --ignore-gpu-blocklist --no-sandbox`），无可见窗口/无弹窗；Windows 11 x64、Node v22.24.0、GPU adapter nvidia / ampere。
- 代码提交：`38a64fc131a7de746a47540696bcc998839aad9c`（`workingTreeDirty=false`，报告 meta 见 `report.json`）。
- 命令：`node scripts/verify-virtual-mesh-streaming-phasec.mjs --out tmp/vm-streaming-phasec-final --report-json tmp/phasec-browser-final.json --large-asset <citadel_1024.vgc>`
- 结果：**42/42 PASS**（含 10M+ `citadel_1024` 96 MB 默认自适应 ring 收敛与 32 MB 准入/基线对照）。
- 大资产 `citadel_1024.vgc`（62,818,296 B，sha256 `d003add933b248654c49a90f4c02e98a3a14b2beda2afc3bf3576512c06c6e73`）仅本地临时复制到 examples 资源目录、测后删除，不提交仓库。

| 截图 | 用途 | 尺寸 | 非背景像素占比 | 平均亮度 |
|---|---|---:|---:|---:|
| `1059c-world-shared-gpu.png` | WorldDemo `?streaming=1` 统一 GPU 4 KB 页池 + HUD（池/owner/共享 Worker/贴图并发/ring/准入） | 1440×840 | 17.46% | 28.05 |
| `1059c-world-shared-gpu-render.png` | 共享 GPU 页池仅渲染画面（与独立 arena 对照） | 1440×840 | 13.98% | 22.11 |
| `1059c-world-independent-hud.png` | `?sharedGpu=0` 每 runtime 独立 arena 回退 + HUD | 1440×840 | 17.15% | 27.47 |
| `1059c-world-independent-render.png` | 独立 arena 仅渲染画面 | 1440×840 | 13.98% | 22.11 |
| `1059c-world-textures-sequential.png` | `?texConcurrency=1` 世界贴图顺序 Range 回退对照 | 1440×840 | 17.46% | 28.05 |
| `1059c-large-streaming-converged-96mb-adaptive-ring.png` | 10M+ `citadel_1024` 96 MB 默认自适应 ring（不传 ringSize）收敛 | 1280×720 | 21.56% | 25.98 |
| `1059c-large-streaming-pressure-32mb-admission-off.png` | 10M+ 32 MB 压力 admission=0 基线（如实未收敛） | 1280×720 | 15.76% | 22.57 |
| `1059c-large-streaming-pressure-32mb-admission-on.png` | 10M+ 32 MB 压力 admission=1 准入/背压/可见集保护（churn 显著下降，仍如实未收敛） | 1280×720 | 15.92% | 23.20 |

> 注：共享 GPU 页池与独立 arena 渲染画面隐藏 HUD 后逐像素对照 strongDiffPixels=0 / diffPixels=0。截图仅存于 `pr-screenshots` 分支（不进入 master 仓库；AGENTS.md §18.2）。
