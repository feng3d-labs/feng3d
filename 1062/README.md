# #1062 Phase A（虚拟几何编辑器集成）验收证据

- 日期：2026-12-17（CST）
- 源码：`feng3d-labs/feng3d` 分支 `feat/virtual-mesh-m2-editor`，采集 commit `50325ac49`（base `origin/master = 30b1aeb3`）
- 采集方式：`node scripts/virtual-mesh-editor-verify.mjs --out tmp/vm-editor-evidence --screenshots tmp/vm-editor-evidence/screens --dev-url <local-dev-host>`（headless Playwright + 本机 Chrome 159.0.8154.60，`headless:true`，Windows，Node v22.24.0，视口 1600×1000；编辑器 Node 宿主 + 临时项目；流式段使用 Vite dev server 的 `/virtual-mesh/*` HTTP Range 206）
- 结果：**51/51 PASS**，0 skipped，0 pageerror / 0 console error / 0 WebGPU validation error
- 脱敏说明：`report.json` 与 `run.log` 中的仓库/项目/Chrome 本地绝对路径与本机回环地址已替换为 `<repo>` / `<temp-project>` / `<system-chrome>` / `<local-editor-host>` / `<local-dev-host>`；无 token/密钥/cookie。

## 截图清单（headless，1600×1000 或 262×218 画布裁剪）

| 文件 | 尺寸 | 非背景占比 | 平均亮度 | 用途 |
|---|---|---:|---:|---|
| `1062-01-panel.png` | 1600×1000 | 68.23% | 39.68 | 编辑器全界面：层级/场景视口 + 右侧「虚拟几何」面板（资产地址/加载/预览 citadel_128/参数） |
| `1062-02-panel-stats.png` | 1600×1000 | 70.99% | 40.02 | 面板滚动到统计区：资产/簇/LOD、GPU 选层与调试、显存、流式状态、诊断 |
| `1062-03-mounted-scene.png` | 1600×1000 | 68.28% | 40.43 | 挂载 `VirtualMeshRenderer` 后：层级出现 `/Untitled/VirtualMesh`（选中），场景视口回退网格立方体，面板 `cluster` 调试预览 |
| `1062-04-fallback.png` | 1600×1000 | 68.21% | 40.55 | 关闭虚拟几何：`FALLBACK` 状态 + 原因，预览切到现有网格渲染（回退立方体） |
| `1062-05-nowebgpu.png` | 1600×1000 | 67.73% | 39.41 | `?vm-nowebgpu=1`：`NOWEBGPU` 明确提示，不崩溃、0 error |
| `1062-06-streaming.png` | 1600×1000 | 69.67% | 39.97 | Vite dev 流式 VGC1：Range 206 / Worker 2 / 页池 56/129 / 收敛 647.6 ms 与预览 |
| `1062-07-panel-debug-lod.png` | 1600×1000 | 68.24% | 40.24 | 参数区（阈值/缩放/场景模式/剔除/VisBuffer/材质槽）+ `lod` 调试视图 |
| `1062-08-reloaded-selection.png` | 1600×1000 | 68.29% | 40.19 | `editor.reloadScene` 后选中重载对象，面板同步 `debugMode=lod, threshold=2` 并预览 |
| `1062-09-canvas-shaded.png` | 262×218 | 24.51% | 29.37 | 预览画布默认 `shaded` |
| `1062-10-canvas-lod.png` | 262×218 | 6.14% | 16.82 | 缩放 0.1 + `lod` 调试视图（与 shaded 差异 10,597/57,116 px = 18.55%） |
| `1062-11-canvas-cluster.png` | 262×218 | 24.52% | 44.79 | 挂载后 `cluster` 调试视图 |
| `1062-12-canvas-fallback.png` | 262×218 | 23.19% | 48.77 | 关闭虚拟几何后的回退网格画布 |
| `1062-13-canvas-streaming.png` | 262×218 | 25.37% | 30.75 | 流式 VGC1 收敛后预览画布 |

- `report.json`：完整检查项与数据快照（51/51 PASS、初始/参数后/流式/回退/无 WebGPU/保存加载组件数据）。
- `run.log`：验收脚本逐项输出。
