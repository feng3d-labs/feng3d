# #1062 Phase A 复审新 head 本地验收证据（`1062-review/`）

- 日期：2026-12-17（CST，验收开始 2026-12-17T01:33:06Z）
- 源码：`feng3d-labs/feng3d` 分支 `feat/virtual-mesh-m2-editor`，**验收绑定 commit `d4de8d81c4da4446a2aaca563fdb7bfebda69529`**（base `origin/master = 30b1aeb3`）
- 相对旧证据 `1062/`（绑定 `50325ac49`）的 delta：`+4a287f48e` 移除 5 个文件 BOM、`+aae79a40e` 验收脚本记录 commit 绑定、`+d4de8d81c` 文档计数口径修正；以及此前 `+94ead1e0a` favicon 修复（已含在旧在线证据 `1062-online/`）。功能代码与截图画面一致，本次为新 head 重新构建并重跑。
- 采集方式：`node scripts/virtual-mesh-editor-verify.mjs --out tmp/vm-editor-evidence-review --screenshots tmp/vm-editor-evidence-review/screens --dev-url <local-dev-host>`（headless Playwright + 本机 Chrome 159.0.8154.60，`headless:true`，Windows，Node v22.24.0，视口 1600×1000；编辑器 Node 宿主 + 临时项目；流式段使用 Vite dev server 的 `/virtual-mesh/*` HTTP Range 206）
- 结果：**51/51 PASS**，0 skipped，0 pageerror / 0 console error / 0 WebGPU validation error
- 提交绑定：`report.json` 顶层 `commit=d4de8d81c4da4446a2aaca563fdb7bfebda69529`、`branch=feat/virtual-mesh-m2-editor`；`env.commit` 同值、`env.branch` 同值、`env.worktreeDirty=false`、`env.dirtyFiles=[]`；`run.log` 首行打印同一「证据绑定」行。
- 脱敏说明：`report.json` 与 `run.log` 中的仓库/项目/Chrome 本地绝对路径与本机回环地址已替换为 `<repo>` / `<temp-project>` / `<system-chrome>` / `<local-editor-host>` / `<local-dev-host>`；无 token/密钥/cookie。

## 截图清单（headless，1600×1000 或 262×218 画布裁剪）

| 文件 | 尺寸 | 非背景占比 | 平均亮度 | 用途 |
|---|---|---:|---:|---|
| `1062-review-01-panel.png` | 1600×1000 | 68.23% | 39.68 | 编辑器全界面：层级/场景视口 + 右侧「虚拟几何」面板（资产地址/加载/预览 citadel_128/参数） |
| `1062-review-02-panel-stats.png` | 1600×1000 | 70.99% | 40.02 | 面板统计区：资产/簇/LOD、GPU 选层与调试、显存、流式状态、诊断 |
| `1062-review-03-mounted-scene.png` | 1600×1000 | 68.28% | 40.43 | 挂载 `VirtualMeshRenderer`：层级 `/Untitled/VirtualMesh`（选中）、场景视口回退网格立方体、`cluster` 调试预览 |
| `1062-review-04-fallback.png` | 1600×1000 | 68.21% | 40.55 | 关闭虚拟几何：`FALLBACK` 状态 + 原因，预览切到现有网格渲染（回退立方体） |
| `1062-review-05-nowebgpu.png` | 1600×1000 | 67.73% | 39.41 | `?vm-nowebgpu=1`：`NOWEBGPU` 明确提示，不崩溃、0 error |
| `1062-review-06-streaming.png` | 1600×1000 | 69.67% | 39.97 | Vite dev 流式 VGC1：Range 206 / Worker 2 / 页池 56/129 / 收敛 648.2 ms 与预览 |
| `1062-review-07-panel-debug-lod.png` | 1600×1000 | 68.24% | 40.25 | 参数区（阈值/缩放/场景模式/剔除/VisBuffer/材质槽）+ `lod` 调试视图 |
| `1062-review-08-reloaded-selection.png` | 1600×1000 | 68.29% | 40.19 | `editor.reloadScene` 后选中重载对象，面板同步 `debugMode=lod, threshold=2` 并预览 |
| `1062-review-09-canvas-shaded.png` | 262×218 | 24.51% | 29.37 | 预览画布默认 `shaded` |
| `1062-review-10-canvas-lod.png` | 262×218 | 6.14% | 16.82 | 缩放 0.1 + `lod` 调试视图（与 shaded 差异 10,597/57,116 px = 18.55%） |
| `1062-review-11-canvas-cluster.png` | 262×218 | 24.52% | 44.79 | 挂载后 `cluster` 调试视图 |
| `1062-review-12-canvas-fallback.png` | 262×218 | 23.19% | 48.77 | 关闭虚拟几何后的回退网格画布 |
| `1062-review-13-canvas-streaming.png` | 262×218 | 25.37% | 30.75 | 流式 VGC1 收敛后预览画布 |

- `report.json`：完整检查项与数据快照（51/51 PASS，绑定 commit `d4de8d81c`、`worktreeDirty=false`）。
- `run.log`：验收脚本逐项输出（首行为证据绑定提交/分支/工作区状态）。
- 关键读数（本次）：簇 3,520 / 源三角形 196,608 / 组 405 / 最大 LOD 9 / 页 200 / 资产 2,470,327 B；fetch 257.0 ms / decode 103.2 ms / unpack 30.7 ms；GPU 选中簇 485 / 可见 51,863 / 剔除 86.2%；设备显存 11,704,824 B；参数变更后选中簇 24 / 可见 2,438、帧 87→211、画布差异 10,597/57,116（18.55%）；场景保存 6,714 B、`editor.reloadScene` 恢复参数一致；回退 `enabled=false` 非背景 23.19%/meanLuma 48.77；流式 VGC1 Worker 2 / Range 25 次 680,782 B / 页池 56/129 / 收敛 648.2 ms / GPU 选中簇 489 / 0 error。
