# #1062 Phase C PR #1096 审核修复后最终 head 线上验收（review-fix-6fabd89）

- 验收时间（UTC）：2026-12-17T09:30:45Z（HTTP 与 headless 同批；CI 于 09:28Z 完成、预览部署于 09:28Z 完成）
- PR / 新 head：https://github.com/feng3d-labs/feng3d/pull/1096 · **`6fabd89f0f86091d7a24f3e7ae97afb0d6a8d043`**
  - 分支 `feat/virtual-mesh-m2p3-editor`，base `master=8aa96d820`；PR Ready（`isDraft=false`）/ OPEN / `MERGEABLE` / `CLEAN`；保留 `preview` 标签；**暂不合并**、不关 #1062
  - **docs-only diff 证明**：`git diff a0fa7b303..6fabd89f0 --stat` → `docs/CI.md | 2 +-`、`docs/README.md | 2 +-`、`docs/virtual-mesh-editor.md | 28 +++++++++++++++++++---------`，3 files changed, 21 insertions(+), 11 deletions(-)；无代码/测试/脚本改动（旧本地 headless 48/48 与 Phase B 57/57 绑定功能代码 `a0fa7b303` 仍有效；线上最终 head 已重新绑定）
- **本次审核修复（P1/P2/P3）**：
  - P1-1 关闭条目：`docs/virtual-mesh-editor.md` §9 改为本轮 **条目 #131 合并后关闭**（#125 属 #1090 Phase B）；复核正文/文档：**#1062 保持 OPEN**、`Refs #1062`、无 `Closes`。
  - P1-2 右键导入 GUID：绑定 `1062-phasec/report.json`/`run.log` 实测为 **`A474D8E7-4205-477A-BC21-A62CE9636A80`**；文档 §6.5 与 PR 正文均改为该值，旧 GUID 在正文/文档/证据包残留 0 处（证据包 grep 0）。
  - P2-1 loadMs/frameMs：按绑定证据分开列——本地 `1062-phasec/report.json`：`loadMs=497.9 ms`、`frameMs=18.28`（单组件）；线上旧 Ready head `a0fa7b303`：`loadMs=341.5 ms`、`frameMs=17.99`；新 head `6fabd89` 线上本次：`loadMs=197.3 ms`、`frameMs=17.67`；删除不可追溯的 266/267 与 17.9。
  - P2-2 单测数：`docs/README.md`、`docs/virtual-mesh-editor.md` 统一为 **25 条**（6 文件 4+4+4+5+5+3），无 24 条残留。
  - P2-3 AC 口径：PR 正文与 `docs/virtual-mesh-editor.md` §6.5 顶部明确 **AC-1 部分达成/未闭合**（剩余：场景阴影图完全共享/多光源/IBL #1061C、流式 VGC1 跨运行时 GPU 页池/DAG 驻留 #1059C、`timestamp-query`/`gpuTimeMs`、大资产/跨 GPU/Android/缩略图离屏缓存 #1063/#1064/#1061C）；AC-2/AC-3 在最小闭环/门禁范围内满足；分项「主体达成/达成」已注明仅指 Phase C 编辑器侧分项、不表示 AC-1 闭合。
  - P3 环境/数值口径：`docs/virtual-mesh-editor.md` §6.1/§6.5 与 `docs/CI.md` Phase C 注补 CI 数值口径（本机 466 passed+3 skipped(469)/5,075 passed+4 skipped(5,079)，排除 Windows 临时目录 EBUSY 的 `scripts/test/gateExitCodesRoster.spec.ts` 25 条；CI Linux 467 passed+3 skipped(470)/5,100 passed+4 skipped(5,104)，差异即该 1 文件 25 条）；本 README 补 OS/GPU/浏览器/Node/环境口径。

## 环境口径（本机路径已脱敏）

| 项 | 值 |
|---|---|
| OS | Microsoft Windows 10 专业版 10.0.19045（build 19045） |
| GPU | NVIDIA GeForce RTX 3070，驱动 32.0.15.6094 |
| 浏览器 | Chrome 159.0.8154.60（headless Playwright；`--enable-unsafe-webgpu --use-angle=d3d11 --enable-features=Vulkan --disable-gpu-sandbox --no-sandbox`，无可见窗口/无弹窗） |
| Node / npm | Node v22.24.0 / npm 10.9.9（Node 22 工具链，本机路径脱敏） |
| 构建/本地证据 | `npm run build --workspace feng3d-editor`；`node scripts/virtual-mesh-editor-phasec-verify.mjs` 48/48、`phaseb-verify.mjs` 57/57（绑定源码 `a0fa7b303`，`worktreeDirty=false`，证据 `1062-phasec/report.json`） |
| 线上预览 | GitHub Pages 公开地址（headless 在线复验，见下）；编辑器只读预览（无宿主，`hostAvailable=false`） |

## 新 head CI / 预览构建 / 部署

- **CI run `50019785007`**（head `6fabd89f0f86091d7a24f3e7ae97afb0d6a8d043`）：**success**——质量门禁 5m19s（Test Files `467 passed | 3 skipped (470)`、Tests `5100 passed | 4 skipped (5104)`；覆盖率 Statements 68.59% / Branches 59.40% / Functions 62.77% / Lines 69.62%，阈值 52/42/45/52 与按包地板/inflation 通过）、编辑器 lint+类型 48s、编辑器浏览器 e2e 3m26s、VM 示例 e2e 2m15s、VM 离线资产链路 22s；Deploy pages `50019784925` 版本号与部署门禁 pass + 组装站点 pass（51s）。
- **PR preview run `50019784917`**（head `6fabd89f0f86091d7a24f3e7ae97afb0d6a8d043`，label `preview`）：**success**——`判断是否需要构建预览` pass 5s、`构建并发布 PR 预览` pass 1m14s；预览规划 `full`：子站 `engine editor` 整站；`builtAt=2026-12-17T09:24:10Z`。
- **Deploy previews to Pages run `50020060613`**：**success**；`meta.json` 实测 `sha=6fabd89f0f86091d7a24f3e7ae97afb0d6a8d043`（**=新 head**）、`builtAt=2026-12-17T09:24:10Z`、`apps=['engine','editor']`、`targets=[]`。

## 新 head 线上 HTTP 重验（2026-12-17T09:30:45Z，GET 实测；预览地址 `https://feng3d-labs.github.io/feng3d-previews/preview/pr-1096/`）

| URL | 状态 | 大小 | 耗时 | 备注 |
|---|---|---|---|---|
| `/` | 200 | 1,945 B | 388 ms | 预览入口 |
| `/meta.json` | 200 | 499 B | 296 ms | `sha=6fabd89f0f86091d7a24f3e7ae97afb0d6a8d043`、`builtAt=2026-12-17T09:24:10Z` |
| `/editor/` | 200 | 2,390 B | 277 ms | 编辑器只读预览（`<title>feng3d-editor`、`meta viewport`；headless ready/virtual/0 error） |
| `/engine/` | 200 | 5,709 B | 275 ms | 引擎示例入口 |
| `/editor/virtual-mesh/manifest.json` | 200 | 60 B | 283 ms | `citadel_128.vgm` |
| `/editor/virtual-mesh/citadel_128.vgm` | 200 | 2,470,327 B | 629 ms | 编辑器资产 |
| `/editor/virtual-mesh/citadel_128.vgc`（`Range: bytes=0-15`） | **206** | 16 B | 597 ms | `Content-Range: bytes 0-15/1254817`、`Accept-Ranges: bytes` |
| `/engine/virtual-mesh/world/world_demo.vwp1` | 200 | 92,480 B | 344 ms | 世界包 |
| `/engine/virtual-mesh/world/world_demo.manifest.json` | 200 | 4,704 B | 294 ms | 世界包清单 |
| `/engine/src/renderer/VirtualMeshWorldDemo.html` | 200 | 5,407 B | 286 ms | 世界包目标页 |
| `/engine/src/renderer/VirtualMeshDemo.html` | 200 | 6,316 B | 280 ms | VM 示例目标页 |
| `https://feng3d-labs.github.io/feng3d-previews/preview/pr-1095/` | 200 | 1,836 B | 274 ms | 旧预览仍可达 |
| `https://feng3d-labs.github.io/feng3d-previews/preview/pr-1094/` | 200 | 1,821 B | 279 ms | 旧预览仍可达 |
| `https://feng3d-labs.github.io/feng3d-previews/preview/pr-1090/` | 200 | 1,882 B | 276 ms | Phase B 旧预览仍可达 |

## 新 head 线上 headless 实测（`online-preview-final.json`，1600×1000）

- 面板：`ready=true`、`mode=virtual`、`assetUrl=virtual-mesh/citadel_128.vgm`、`hostAvailable=false`（只读限制如实）；预览 `deviceSource='editor'`（`snapSource='editor'`，共享主视口设备，`hasWebGPU=true`）。
- 单组件：`mountToScene` → 条目 active、`passCount=34`、`overlayDepthShared=true`、`shadows=true`、`gpuStats.shadow.enabled=true`/`mapSize=1024`、`gpuStats.material.pbr=true`/`postProcess=true`、`selectedClusters=551`/`visibleTriangles=65,408`、`gpuStatsReadbacks=2`、`sharedAsset={key:'virtual-mesh/citadel_128.vgm', reused:false, refCount:1, geometryBytes:8,144,896, loadMs=197.3 ms}`、`frameMs=17.67`、`lastError=null`。
- 多组件共享缓存：层级树选中场景根后二次 `mountToScene` → 2 个 active 条目（`VirtualMesh`、`Untitled`）、总 `passCount=68`（各 34）、`sharedAssetCache={entries:1, loads:1, hits:1, uniqueGeometryBytes:8,144,896, allocatedGeometryBytes:16,289,792, savedGeometryBytes:8,144,896}`、两条目 `refCount=2`（第二 `reused=true`）、两条目均 `overlayDepthShared=true`/`shadows=true`、异步 GPU 统计完成。
- 只读限制如实：无宿主时资源浏览器虚拟几何缩略图网格为空（`vm-browser-grid=false`），导入按钮/隐藏文件输入/网格-列表切换控件存在但无宿主不可写入；宿主侧缩略图网格/右键导入/assetId 解析/缺失回退/保存重载由本地 `1062-phasec/report.json` 48/48 与 25 条单测覆盖。
- 诊断：**0 pageerror / 0 console error / 0 失败请求**。

## 截图（新 head 线上 headless，commit-pinned raw；非背景像素占比/平均亮度）

| 文件 | 尺寸 | 非背景像素占比 | 平均亮度 | 说明 |
|---|---|---|---|---|
| `screens/phasec-online-6fabd89-single.png` | 1600×1000 | 74.14% | 52.00 | 新 head 单组件主视口（共享深度/场景阴影/PBR/异步 GPU 统计 HUD） |
| `screens/phasec-online-6fabd89-dual.png` | 1600×1000 | 74.14% | 51.89 | 新 head 多组件共享资产实例缓存（2 active 条目/68 pass/`hits=1`/`savedGeometryBytes=8,144,896`） |
| `screens/phasec-online-6fabd89-browser-readonly.png` | 1600×1000 | 74.14% | 51.90 | 新 head 资源浏览器只读限制（无宿主 → 缩略图网格为空，导入控件存在但不可写入） |
