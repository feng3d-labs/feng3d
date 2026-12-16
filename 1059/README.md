# #1059 / PR #1083 流式加载 Phase A 验收截图与证据元数据

- 关联 issue：https://github.com/feng3d-labs/feng3d/issues/1059（Phase A 部分交付，**issue 保持 OPEN**）
- 关联 PR：https://github.com/feng3d-labs/feng3d/pull/1083（Draft，`Refs #1059`，不自动关闭 issue）
- 源码 head commit：`7c3f664f1b4038ba647d7367b62d49cd22a847de`（分支 `feat/virtual-mesh-m2-streaming`）
- 拍摄日期：2026-12-17（CST；运行开始 UTC 2026-12-16T20:49:54Z）
- 页面：`packages/feng3d/examples/src/renderer/VirtualMeshStreamingDemo.html`（Vite dev server，`http://127.0.0.1:<port>`；生产 `vite build` + `vite preview` 复核同样 28/28 PASS，截图见本地复验记录，不入本目录）
- 运行环境：Windows · Node v22.24.0 · Playwright 1.62.0 · 本机 Chrome **159.0.8154.60 headless**（`--enable-unsafe-webgpu --enable-features=Vulkan,WebGPU --ignore-gpu-blocklist --no-sandbox --disable-dev-shm-usage`）· WebGPU adapter `nvidia / ampere`（RTX 3070 级，硬件渲染）· 视口 **1280×720 / DPR=1** · headless 无可见窗口、无弹窗
- 资产：`citadel_128.vgc`（由入库预览资产 `citadel_128.vgm` 2,470,327 B 按需编码，1,265,377 B / sha256 `1841d6c9d971c89f57e3f98e5248b9e8facc1f54279a57514a697317f8dd9a8b`；200 页 / 1 根页 / 50 slice / 4 页每 slice / 3,520 簇 / 405 组 / 9 LOD / 196,608 源三角）
- 生成命令：`node scripts/virtual-mesh-streaming-demo.mjs --out tmp/vm-streaming-evidence`（`RESULT: PASS (28/28)`；输出 `report.json`、`run.log`、7 张截图；本目录存放 7 PNG + 脱敏 `1059-streaming-report.json` + `1059-streaming-bench.json`（与源码仓库 `docs/benchmarks/1059-streaming-bench.json` 内容一致，screenshots 字段里的 7 个文件名与本目录一致））
- 说明：本目录所有截图均为 headless Chrome WebGPU 真实渲染（非回退模式），virtual 模式；`1059-streaming-default.png`/`1059-static-default.png` 含 HUD 与控制面板，`*-render.png` 为隐藏 HUD 后的纯渲染画面（用于同视角像素对比）。本目录及 JSON 已去除本地绝对路径/用户名；原始 `run.log` 因含本机 Chrome 可执行路径未入库。

## 截图清单

| # | 文件 | 尺寸 | 大小 | 非背景像素占比 | 平均亮度 | 场景与 caption |
|---:|---|---|---:|---:|---:|---|
| 1 | `1059-streaming-default.png` | 1280×720 | 268,740 B | 21.3% | 26.46 | 流式默认视角（8 MB 预算 / 129 槽）收敛后 HUD 全页：Mode=流式（Range + Worker + GPU 页池/淘汰/反馈），VGC1 v1.0 完整性 104/200 页 / sliceCRC 26/50；Range 28 次（206=28，0 次 200 整包，wire 707,129 B / 资产 1,265,377 B）；Worker 4 个 / 27 任务 / 主线程阻塞解码 0.00 ms；页池 129 槽 × 64,528 B、驻留 81 槽（pinned 1）、命中 160 / 未命中 80 / 命中率 66.7% / 淘汰 0；feedback ring 2048 槽、3 次非空回读（回读合计 149 ms）、CPU 兜底 0；加载初始化 230 ms、首帧反馈 443 ms、收敛 550 ms；rAF p50/p95 17.5/18.1 ms；GPU 选中簇 1,153 / 可见三角形 134,501 / 剔除率 67.2%；Diagnostics 0 error |
| 2 | `1059-streaming-render.png` | 1280×720 | 193,850 B | 12.9% | 18.07 | 流式默认视角**仅渲染画面**（隐藏 HUD/控制面板，8 MB 预算收敛后）：用于与 `1059-static-render.png` 同视角像素对比；强差异像素 0 / 921,600、平均绝对差 0（两图 byte 相同） |
| 3 | `1059-streaming-near.png` | 1280×720 | 403,193 B | 96.4% | 48.49 | near 视角（细簇）流式收敛（6 MB 预算 / 97 槽）：需求 50 页 / 驻留 92 槽，8 槽可用；near/far 切换触发 LRU/预算淘汰与缓存重载闭环 |
| 4 | `1059-streaming-far.png` | 1280×720 | 135,875 B | 10.7% | 20.66 | far 视角（粗簇）流式收敛（6 MB 预算 / 97 槽）：需求 75 页 / 驻留 97 槽（满载），near→far 累计 `budget` 淘汰 28 页；之后回默认视角解码缓存直装 40 页（`cacheFastInstalls=40`） |
| 5 | `1059-streaming-budget-2mb.png` | 1280×720 | 179,839 B | 13.7% | 21.95 | 2 MB 预算不足场景（容量 32 槽，默认视角需求 80 页）：驻留 32/32（不超预算）、累计淘汰 481 页、deferred 303、未解决 49、命中率 36–37%、`converged=false`（如实记录预算不足，不虚报收敛），Diagnostics 0 error |
| 6 | `1059-static-default.png` | 1280×720 | 229,940 B | 18.4% | 23.75 | `?streaming=0` 静态整包加载对照（默认视角 HUD）：加载 180.6 ms（fetch 6.4 / parse 5.6 / 主线程同步 decode 125.5 / unpack 25.0 ms），GPU 选中簇 1,153 / 可见三角形 134,501，Diagnostics 0 error |
| 7 | `1059-static-render.png` | 1280×720 | 193,850 B | 12.9% | 18.07 | `?streaming=0` 静态整包**仅渲染画面**（隐藏 HUD/控制面板）：与 `1059-streaming-render.png` 同视角像素级一致（强差异 0、平均绝对差 0），验证流式收敛路径与原型最小闭环无缝切换 |

非背景像素占比口径：与示例页背景 `rgb(8,10,13)` 的三通道绝对差之和 > 50（脚本 `imageStats`）的像素占比；全部图为 1280×720 DPR=1。

## 关联验证记录（摘要）

- 验收脚本 28/28 检查 PASS（默认流式 ×10、视角切换 ×6、2 MB 预算 ×3、静态整包对照 ×3、降级/回退 ×6）；生产 `vite build` + `vite preview` 同脚本 `--url` 亦 28/28 PASS（`virtual-mesh/citadel_128.vgc` 1,265,377 B 与 `decode-worker-*.js` 34.6 kB 可构建；preview Range 返回 206 + `Content-Range: bytes 0-255/1265377`）。
- 本目录 `1059-streaming-report.json` 为脚本 `report.json` 脱敏副本（meta.outDir/chromePath 与截图本地路径已 redacted，本地 URL 端口已脱敏，不含本地绝对路径）；`1059-streaming-bench.json` 为 `docs/benchmarks/1059-streaming-bench.json` 的副本（metrics/screenshots/checks/环境），screenshots 字段的 7 个文件名与本目录文件一一对应；源码仓库 bench JSON 无需改动（文件名一致，PR 正文说明托管位置）。
- 源码仓库 PR 正文以本目录 commit-pinned raw 链接嵌入 7 张截图；完整量化表、AC 闭合表、与 VM/#1075 对照及 Phase B 剩余见 `docs/virtual-mesh-streaming.md`（源码 commit `7c3f664f1`）。
