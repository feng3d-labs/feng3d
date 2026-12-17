# #1098 新 head `2b1139d1f` 线上预览复验证据（1059c/online，仅新增）

- 预览地址：<https://feng3d-labs.github.io/feng3d-previews/preview/pr-1098/>
- 新 head：`2b1139d1fad56cdbfa1d86acba8e05cf48967374`（docs-only：相对 `39382343d` 仅改 `docs/virtual-mesh-streaming.md`、`docs/virtual-mesh-user-guide.md`，无 packages/src/测试/脚本/运行时差异）
- 预览构建：PR preview workflow run `50079723960`（head `2b1139d1f`）success，gh-pages `aeb701f34`，`meta.json` `sha=2b1139d1fad56cdbfa1d86acba8e05cf48967374`、`builtAt=2026-12-17T14:47:48Z`；
- 预览 Pages 部署：`Deploy previews to Pages` run `50080025979`（head `aeb701f34`，14:47:58Z 启动）**14:54:08Z success**；部署后线上 `meta.json` 返回新 head（此前 14:49–14:53Z 仍为旧 head 缓存）。
- 线上复验（headless Chrome 159.0.8154.60，win32/x64，Node v22.24.0，WebGPU/WebGL adapter 仅识别为 nvidia/ampere，具体型号与 device 未暴露；2026-12-17T14:55Z 左右；`online-verify-2b1139d1f.json` **21/21 PASS**）：
  - `meta.json` 200 且 `sha=2b1139d1fad56cdbfa1d86acba8e05cf48967374`=新 head、`pr=1098`、`builtAt=2026-12-17T14:47:48Z`；预览入口/engine index/目标页 200；旧预览 `pr-1095`/`pr-1096` meta.json 仍 200；
  - 资产 Range 206：`/engine/virtual-mesh/citadel_128.vgc` → `206 bytes 0-255/1254817`；`/engine/virtual-mesh/world/world_demo.vwp1` → `206 bytes 0-255/92480`；
  - WorldDemo `?streaming=1&budget=8&feedbackInterval=2`：3 runtime 收敛 `[true,true,true]`、13/13 资产响应全 206、0 console/page/requestFailed/validation error；统一 GPU 4KB 页池 owners=3/gpuBufferBytes=8,383,488/usedBytes=176,128/resident=5/installs=5/evictions=0/budgetExhausted=0；3 owner 根页真实 GPU 回读逐字节 **0 mismatch**；共享 Worker 4/资产 3、贴图并发峰值 4（4 请求，单次结果仅量级参考）、ring 自适应 64/64、准入开启；
  - StreamingDemo `asset=../../virtual-mesh/citadel_128.vgc&streaming=1&budget=8&workers=4&feedbackInterval=2`：收敛 true、28/28 资产响应全 206、0 error；自适应 ring `2048/4096`、overflow 0、maxCount 1153；Worker 4 / 27 任务 / 主线程解码 0 ms。
- 截图（headless Playwright，1440×840 / 1280×720 DPR=1，不提交 master 仓库；旧文件未修改，本目录仅新增带新 head 后缀的证据）：
  - `screens/1059c-online-world-shared-gpu-2b1139d1f.png`（1440×840，非背景 17.46%，平均亮度 28.07）：线上 WorldDemo 共享 GPU 4KB 页池 + HUD。
  - `screens/1059c-online-streaming-demo-2b1139d1f.png`（1280×720，非背景 21.67%，平均亮度 26.67）：线上 StreamingDemo citadel_128 流式收敛。
