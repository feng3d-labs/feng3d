# #1091 线上预览验收证据（1059b/，追加）

- 预览站点（PR #1091，Ready；preview:VirtualMeshWorldDemo + preview:VirtualMeshStreamingDemo）：
  - 入口：https://feng3d-labs.github.io/feng3d-previews/preview/pr-1091/
  - meta：https://feng3d-labs.github.io/feng3d-previews/preview/pr-1091/meta.json（sha=0841ca3d05f0a50f109ac58d65f83045c9a4cdf1，builtAt=2026-12-17T05:31:14Z，targets=VirtualMeshStreamingDemo + VirtualMeshWorldDemo）
  - PR preview run 49984109639（gate 154071993336 6s；build 154072043849 1m12s）；feng3d-previews Pages deploy run 49984328724（deploy 154072671963 4m53s，success）
- 线上 Range（Node fetch 2026-12-17T05:36:49Z）：world_demo.vwp1（92,480B）、citadel_128.vgc（1,254,817B）、world/pbr_baseColor.vtc1（8,256B）`Range: bytes=0-255` 均 206 + Content-Range + Accept-Ranges: bytes。
- headless Chrome 159 / WebGPU（Playwright，无可见窗口/无弹窗）线上实测 17/17 PASS（`1059b-online-preview-report.json`）：
  - 默认 WorldDemo（静态）：ready、3 资产/4 贴图/3 runtime、0 error；截图 `1059b-online-world-default.png`（1440×840，非背景 13.48%，平均亮度 20.89）。
  - `VirtualMeshWorldDemo.html?streaming=1&budget=8&feedbackInterval=2`：流式 active、3 资产全部打开、3 runtime 收敛 `[true,true,true]`、VWP1 Range 13×206（wire 92,303B，0 次 200/失败）、绝对偏移 slice Range 真实消费 `bytes 20864-34820/92480` → 206；Worker 4 任务/主线程解码 0ms；页池驻留 3/151、1/504、1/278 槽；GPU feedback 3 帧/runtime；ghost small_16 3 祖先；0 console/page/validation/requestFailed error；与静态渲染隐藏 HUD 强差异 0.266%（3,220/1,209,600）、平均绝对差 0.399。截图 `1059b-online-world-streaming.png`（1440×840，非背景 14.23%，平均 22.72）与 `1059b-online-world-streaming-render.png`（1440×840，非背景 11.65%，平均 17.71）；静态对照 `1059b-online-world-static-render.png`（1440×840，非背景 11.61%，平均 17.62）。
  - `VirtualMeshStreamingDemo.html?streaming=1&budget=8`（citadel_128）：流式收敛（firstConvergedMs 888.3ms）、Range 28×206、0 次 200/失败、wire 696,569B；Worker 27 任务/主线程解码 0ms；页池 129 槽驻留 81（命中 201/未命中 80，命中率 71.5%）；GPU feedback 4 帧；rAF p50 17.7ms / p95 40ms；0 error；截图 `1059b-online-streaming-demo.png`（1280×720，非背景 21.32%，平均 26.48）。
- 说明：这些截图为线上公开预览 URL 的 headless 实测截图（仅追加到 pr-screenshots `1059b/`，不改旧文件、不 force、不入源码仓库）；本机原始输出位于会话工作树 `tmp/vm-streaming-phaseb-online/`。
