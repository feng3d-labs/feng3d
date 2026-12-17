# #1098 线上预览验收证据（1059c/online）

- 预览地址：<https://feng3d-labs.github.io/feng3d-previews/preview/pr-1098/>
- 预览构建：PR preview workflow 构建 head `39382343daab62e4181cce6a6f6ad3695cb761ad`（meta.json `sha` = PR head，`builtAt=2026-12-17T14:23:33Z`，targets：VirtualMeshStreamingDemo / VirtualMeshWorldDemo）。
- 预览 Pages 部署：`feng3d-previews` 的 `Deploy previews to Pages` run `50074948602`（head `86e405e56`，2026-12-17T14:23:36Z 启动，14:34:34Z **success**）；此前因部署队列超 10 分钟另触发全新 `pages.yml` run `50077093660`（gh-pages ref）。部署完成后 `preview/pr-1098/` 全部 200。
- 线上验收：headless Chrome 159.0.8154.60（`--enable-unsafe-webgpu --enable-features=Vulkan,WebGPU --ignore-gpu-blocklist --no-sandbox`）、Windows 11 x64、Node v22.24.0、NVIDIA ampere/RTX 3070 级；`online-verify.json` **21/21 PASS**：
  - meta.json 200 且 `sha=head=39382343d`；预览 index/engine index 200；
  - 资产 Range 206：`engine/virtual-mesh/citadel_128.vgc` → `206 bytes 0-255/1254817`、`engine/virtual-mesh/world/world_demo.vwp1` → `206 bytes 0-255/92480`；
  - 旧预览 `pr-1095`、`pr-1096` meta.json 仍 200；
  - WorldDemo `?streaming=1&budget=8&feedbackInterval=2`：3 runtime 收敛 `[true,true,true]`、13/13 资产响应全 206、0 console/page/requestFailed/validation error；统一 GPU 4 KB 页池 `owners=3 / gpuBufferBytes=8,383,488 / usedBytes=176,128 / resident=5 / installs=5 / evictions=0 / budgetExhausted=0`；3 owner 根页真实 GPU 回读逐字节 **0 mismatch**；共享 Worker 4/资产 3、贴图并发峰值 4、ring 自适应 64/64、准入开启；
  - StreamingDemo `asset=../../virtual-mesh/citadel_128.vgc&streaming=1&budget=8&workers=4`：收敛 true、28/28 资产响应全 206、0 error；自适应 ring `2048/4096`、overflow 0、maxCount 1153；Worker 4 / 27 任务 / 主线程解码 0 ms。
- 截图（headless Playwright，1440×840 / 1280×720 DPR=1，不提交 master 仓库）：
  - `1059c-online-world-shared-gpu.png`（1440×840，非背景 17.47%，平均亮度 28.07）：线上 WorldDemo 共享 GPU 页池 + HUD。
  - `1059c-online-streaming-demo.png`（1280×720，非背景 21.23%，平均亮度 26.65）：线上 StreamingDemo citadel_128 流式收敛。
