# #1059 Phase B 验收截图与证据（1059b/）

- 生成命令（headless Playwright Chrome 159 / Windows / NVIDIA RTX 3070 级；无可见窗口/无弹窗）：
  `node scripts/verify-virtual-mesh-streaming-phaseb.mjs --out tmp/vm-streaming-phaseb --report-json docs/benchmarks/1059b-streaming-phaseb-browser.json --large-asset <citadel_1024.vgc>` → `RESULT: PASS (40/40)`。
- 大资产 `citadel_1024.vgc`（62,818,296 B，sha256 `d003add933b248654c49a90f4c02e98a3a14b2beda2afc3bf3576512c06c6e73`，12,582,912 源三角 / 11,708 页 / 2,927 slice，VGC1 v1.1 VMR3）仅验收时临时复制到 examples 资源目录（Vite dev Range 206 服务），测试结束删除、不入库；复现脚本见仓库 `scripts/verify-virtual-mesh-streaming-phaseb.mjs` / `docs/benchmarks/1059b-streaming-phaseb-browser.json`。
- 截图（Pillow/pngjs 统计：非背景像素占比 = RGB 和 > 50 的像素，尺寸见文件名右侧）：

| 文件 | 尺寸 | 非背景占比 | 平均亮度 | 用途 |
|---|---:|---:|---:|---|
| 1059b-world-streaming-default.png | 1440x840 | 14.2% | 22.70 | VWP1 多资产世界流式默认视角收敛（3 资产/4 贴图/3 实例 HUD：Range 13×206、Worker、页池、反馈、ghost） |
| 1059b-world-streaming-far.png | 1440x840 | 11.1% | 21.92 | 流式视角切换到 far 后收敛 |
| 1059b-world-streaming-render.png | 1440x840 | 11.7% | 17.71 | 流式隐藏 HUD 仅渲染（与静态渲染像素对照） |
| 1059b-world-static-render.png | 1440x840 | 11.6% | 17.62 | 静态整包 VWP1 隐藏 HUD 仅渲染（对照：强差异 0.266%，平均绝对差 0.399） |
| 1059b-world-streaming-error-isolation.png | 1440x840 | 13.8% | 22.16 | 注入第二资产区间 HTTP 500：仅该资产失败隔离，另两资产继续渲染（2 runtime，0 app error） |
| 1059b-large-streaming-converged-96mb.png | 1280x720 | 21.6% | 25.94 | 10M+ `citadel_1024` 流式 96 MB 预算 + ringSize=32768 收敛（1.86 s、482×206、wire 15.39 MB/24.5%、命中 93.0%、ghost 21,510 祖先） |
| 1059b-large-streaming-pressure-32mb.png | 1280x720 | 15.3% | 22.46 | 10M+ 32 MB 压力预算（465/465 槽、16,643 淘汰、13,500 deferred、如实未收敛、0 error） |

- 报告副本：`1059b-streaming-phaseb-browser-report.json`（已脱敏，无本机绝对路径）；Node 基准（共享 4 KB 池/ghost bypass/feedback 降频/多资产 DAG）见源码 `docs/benchmarks/1059b-streaming-phaseb.{json,csv}`。
- 说明：截图仅存 `pr-screenshots` 分支，不提交源码仓库（AGENTS.md §18.2）；本机原始副本位于会话工作树 `tmp/vm-streaming-phaseb/`。
