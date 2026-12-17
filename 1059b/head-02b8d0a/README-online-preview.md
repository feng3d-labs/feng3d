# #1091 线上预览验收证据（head 02b8d0a37；追加目录 1059b/head-02b8d0a/）

- 新 head：02b8d0a37a1fffe2bb56c59a811cba30a1551456（合并 master #1090 后；Ready + preview:VirtualMeshWorldDemo + preview:VirtualMeshStreamingDemo）。
- 预览构建/部署：PR preview run 49986232643（gate 154078850680 pass；build 154078915010 pass）；feng3d-previews Pages deploy run 49986447661（deploy 154079543765 pass）。meta.json（2026-12-17T05:52Z 实测）：sha=02b8d0a37a1fffe2bb56c59a811cba30a1551456、builtAt=2026-12-17T05:46:57Z、targets=StreamingDemo+WorldDemo。
- headless Chrome 159 / WebGPU 线上实测：2026-12-17T05:52:45Z–05:52:55Z，17/17 PASS（见 `1059b-online-preview-report.json`）：
  - WorldDemo 默认（静态）：ready、3 资产/4 贴图/3 runtime、0 error；截图 `1059b-online-world-default.png`（1440×840，非背景 13.49%，平均 20.89）。
  - WorldDemo `?streaming=1&budget=8&feedbackInterval=2`：3 资产/3 runtime 收敛 `[true,true,true]`；VWP1 Range 13×206（wire 92,303B，0 次 200/失败）；绝对偏移 slice Range `bytes 20864-34820/92480` 真实消费 206；Worker 4 任务/主线程 0ms；页池驻留 3/151、1/504、1/278；GPU feedback 3 帧/runtime；ghost small_16 3 祖先；0 error；与静态渲染强差异 0.266%（3,220/1,209,600）、平均绝对差 0.399。截图 `1059b-online-world-streaming.png`（1440×840，非背景 14.23%，平均 22.72）、`1059b-online-world-streaming-render.png`（1440×840，非背景 11.65%，平均 17.71）；静态对照 `1059b-online-world-static-render.png`（1440×840，非背景 11.61%，平均 17.62）。
  - StreamingDemo `?streaming=1&budget=8`（citadel_128）：收敛（firstConvergedMs 1992ms）；Range 28×206、0 次 200/失败、wire 696,569B；Worker 27 任务/主线程 0ms；页池 129 槽驻留 81（命中 134/未命中 80，命中率 62.6%）；GPU feedback 3 帧；rAF p50 17.6ms / p95 18.4ms；0 error；截图 `1059b-online-streaming-demo.png`（1280×720，非背景 21.31%，平均 26.49）。
- 说明：本目录为 head 02b8d0a37 重新构建后的线上实测截图/报告（仅新增，不改 1059b/ 下既有文件、不 force、不入源码仓库）；前一轮 head 0841ca3d0 的证据保留在 `1059b/` 与 commit 09752fa3e。
