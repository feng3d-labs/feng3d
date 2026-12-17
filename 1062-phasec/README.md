# #1062 Phase C 编辑器集成无头验收证据

- 拍摄日期（UTC）：2026-12-17
- 源码 commit：`a0fa7b303ea5157d92ccc7d76831c9d69b1452de`（分支 `feat/virtual-mesh-m2p3-editor`，`worktreeDirty=false`）
- 运行环境：Windows + Chrome（headless Playwright，`--enable-unsafe-webgpu --use-angle=d3d11`，无可见窗口/无弹窗），Node 22
- 生成方式：
  - `npm run build --workspace feng3d-editor`
  - `node scripts/virtual-mesh-editor-phasec-verify.mjs --out tmp/vm-editor-phasec-evidence` → **48/48 PASS**，0 pageerror / 0 console error / 0 失败请求，`lastError=null`
  - `node scripts/virtual-mesh-editor-phaseb-verify.mjs --out tmp/vm-editor-phasec-regression` → **57/57 PASS**（Phase B 回归）
- 文件：
  - `report.json`：Phase C 结构化报告（检查项/数据/环境，已脱敏本机路径）
  - `run.log` / `editor-host.log`：Phase C 运行日志与本地宿主日志（临时项目自动创建，无本机绝对路径）
  - `regression/report.json`、`regression/run.log`：Phase B 57 项回归报告（同 commit；单组件 34 pass、双组件 68 pass、GPU 阴影/共享深度开启下 0 error）
  - `screens/*.png`：12 张 headless 截图（1600×1000 或 1081×546）

## 截图说明（非背景像素占比 = 亮度>28 或色度>22 的像素占比；平均亮度 0–255）

| 文件 | 尺寸 | 非背景像素占比 | 平均亮度 | 用途 / 画面描述 |
|---|---|---|---|---|
| `screens/phasec-main-before.png` | 1081×546 | 59.71% | 50.85 | 挂载前主视口（场景背景/网格基线） |
| `screens/phasec-main-depth-shadow.png` | 1081×546 | 71.49% | 83.04 | 单组件接管：PBR + 场景方向光 + 阴影（1024²）+ 共享场景深度 overlay（`overlayDepthShared=true`） |
| `screens/phasec-main-lighting-change.png` | 1081×546 | 71.49% | 82.66 | 旋转场景 DirectionalLight 后主视口光照同步变化（像素差异 2.24%） |
| `screens/phasec-main-dual-shared.png` | 1081×546 | 71.49% | 86.39 | 双组件共享同一资产实例缓存（同几何/GPU 缓冲，第二组件 reused/loadMs=0） |
| `screens/phasec-editor-panel-hud.png` | 1600×1000 | 72.44% | 51.77 | 编辑器全界面：虚拟几何面板 + Phase C 主视口 HUD（异步 GPU 统计/共享缓存/阴影/深度/解析状态） |
| `screens/phasec-editor-dual-shared.png` | 1600×1000 | 72.44% | 53.06 | 双组件共享缓存场景下的编辑器全界面 |
| `screens/phasec-browser-grid.png` | 1600×1000 | 66.16% | 52.12 | 资源浏览器：项目虚拟几何资产缩略图网格（SVG 缩略图/元数据/assetId） |
| `screens/phasec-browser-list.png` | 1600×1000 | 66.16% | 52.12 | 资源浏览器：列表模式 |
| `screens/phasec-browser-context-menu.png` | 1600×1000 | 65.59% | 52.21 | 资源浏览器：缩略图卡片右键菜单（导入虚拟几何资产/刷新/复制 assetId） |
| `screens/phasec-browser-import.png` | 1600×1000 | 65.48% | 52.22 | 资源浏览器：右键/菜单导入 `cube-import.vgm` 后网格出现新卡片（`.meta` 持久化 assetId） |
| `screens/phasec-editor-removed.png` | 1600×1000 | 62.19% | 40.26 | 删除全部虚拟几何组件后编辑器回退状态 |
| `screens/phasec-main-removed.png` | 1081×546 | 59.71% | 50.85 | 删除组件后主视口回到无虚拟几何基线（与 active 差异 29.51%） |

## 关键数据摘要

- 单组件：34 pass（ComputePass + 阴影/PBR shade/后处理 RenderPass）、`selectedClusters=570`、`visibleTriangles=67,869`、`gpuStatsReadbacks=2`、`frameMs≈17.9`、`sharedAsset={key:'virtual-mesh/citadel_128.vgm', reused:false, refCount:1, geometryBytes:8,144,896}`、共享纹理 4、场景阴影 mapSize=1024。
- 双组件共享缓存：`sharedAssetCache={entries:1, loads:1, hits:1, uniqueGeometryBytes:8,144,896, allocatedGeometryBytes:16,289,792, savedGeometryBytes:8,144,896}`、第二组件 `reused:true/loadMs:0`；禁用引用计数 2→1；重新启用 hits=2；全部释放 entries=0；重新启用 loads 1→2。
- 资源浏览器：网格/列表切换；右键菜单三项；导入 `cube-import.vgm` 写原始资产/描述/缩略图/`.meta`（guid 持久化 assetId）；卡片显示 SVG 缩略图与 `VGM · 12 tri · 1 簇 · id …`。
- assetId 间接引用：仅 assetId（assetUrl 为空）→ `resolvedVia='assetId'`、`resolvedAssetUrl='virtual-mesh/cube-import.vgm'`；保存/重载保持；缺失 assetId 回退 assetUrl 并 `warning`；仅缺失 id → `status='error'`、回退网格；恢复后 `lastError=null`。
- 预览设备统一：`deviceSource='editor'`（`snapSource='editor'`，共享主视口 WebGPU 设备，不额外创建设备）。

## 线上 PR 预览验收（只读静态 Pages）

- 预览地址：`https://feng3d-labs.github.io/feng3d-previews/preview/pr-1096/editor/`（`meta.json` sha=`a0fa7b303ea5157d92ccc7d76831c9d69b1452de`，builtAt=`2026-12-17T08:49:15Z`，部署 run `50013921359` success）
- HTTP 实测（2026-12-17T08:58:52Z）：预览入口 `/` 200（1,945 B，378 ms）；`/meta.json` 200（499 B，294 ms）；`/editor/` 200（2,390 B，309 ms，`<title>feng3d-editor` + `meta viewport`）；`/editor/virtual-mesh/manifest.json` 200（60 B，296 ms）；`/editor/virtual-mesh/citadel_128.vgm` 200（2,470,327 B，1,473 ms）；`citadel_128.vgc` Range `bytes=0-15` → **206**（`Content-Range: bytes 0-15/1254817`、`Accept-Ranges: bytes`、`Content-Length: 16`）。
- headless Chrome（`online-preview.json` + `screens/phasec-online-preview.png`，1600×1000，非背景像素占比 74.14%，平均亮度 52.01）：面板 `ready=true`、`mode=virtual`、`assetUrl=virtual-mesh/citadel_128.vgm`、`hostAvailable=false`（只读限制如实）；预览设备来源 `deviceSource='editor'`（复用主视口设备，`hasWebGPU=true`）；`mountToScene` 后主视口条目 active、`passCount=34`、`overlayDepthShared=true`、`shadows=true`、`renderedFrames=48`、`frameMs=17.71`、`gpuStatsReadbacks=3`、`gpuStats.shadow.enabled=true`/`mapSize=1024`、`gpuStats.material.pbr=true`/`postProcess=true`、`selectedClusters=551`/`visibleTriangles=65,408`、`sharedAsset={key:'virtual-mesh/citadel_128.vgm', reused:false, refCount:1, geometryBytes:8,144,896}`、`lastError=null`；`0 pageerror / 0 console error / 0 失败请求`。
- 只读资源浏览器：无宿主时项目虚拟几何缩略图网格为空（`vm-browser-grid` 不可见），导入文件输入存在但无宿主写入不可用（hostAvailable=false 如实）。
