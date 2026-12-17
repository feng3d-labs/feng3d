# #1062 Phase C PR #1096 Ready/最终 head 线上预览验收（ready-final）

- 验收时间（UTC）：2026-12-17T09:09:50Z–09:11:05Z
- PR / head：https://github.com/feng3d-labs/feng3d/pull/1096 · `a0fa7b303ea5157d92ccc7d76831c9d69b1452de`（分支 `feat/virtual-mesh-m2p3-editor`；`isDraft=false`、`mergeable=MERGEABLE`、`mergeStateStatus=CLEAN`、`state=OPEN`，暂不合并）
- 标签：`preview`（仓库未创建 `preview:editor` / `preview:VirtualMeshEditor` 标签；`preview-plan.mjs` 按改动路径推断本次为 `full`：子站 `engine editor` 整站构建，覆盖编辑器主视口与 Phase C 目标页；实际规则为 `preview` / `preview:editor` / `preview:engine` / `preview:webgpu` / `preview:all` / `preview:<示例名>` / `preview:vm`）
- 预览构建/部署：
  - PR preview run `50016107347`（head `a0fa7b303`，trigger=ready_for_review）**success**：`判断是否需要构建预览` pass（5s）、`构建并发布 PR 预览` pass（1m25s），构建模式 `full`、子站 `engine editor`、目标整站；
  - `meta.json`：`sha=a0fa7b303ea5157d92ccc7d76831c9d69b1452de`、`builtAt=2026-12-17T09:03:41Z`、`apps=['engine','editor']`、`targets=[]` → **sha 与最终 head 一致**；
  - `Deploy previews to Pages` run `50016395460` **success**（gh-pages 部署完成）。
- CI run `50012786229`（同 head）：全部 pass（质量门禁 4m41s、编辑器 lint+类型 37s、编辑器 e2e 3m39s、VM 示例 e2e 2m29s、VM 离线资产链路 13s）；Deploy pages `50012786465` 版本号与部署门禁 + 组装站点 pass。

## 线上 HTTP 实测（2026-12-17T09:10:49Z，GET 实测；预览地址 `https://feng3d-labs.github.io/feng3d-previews/preview/pr-1096/`）

| URL | 状态 | 大小/字节 | 备注 |
|---|---|---|---|
| `/` | 200 | 1,945 B | 预览入口页 |
| `/meta.json` | 200 | 499 B | `sha=a0fa7b303…`、`builtAt=2026-12-17T09:03:41Z`、`apps=['engine','editor']` |
| `/editor/` | 200 | 2,390 B | 编辑器只读预览（`<title>feng3d-editor`、`meta viewport`；headless `ready=true`/`mode=virtual`/0 error） |
| `/engine/` | 200 | 5,709 B | 引擎示例入口（本次 `preview` 自动规划一并重建） |
| `/editor/virtual-mesh/manifest.json` | 200 | 60 B | `citadel_128.vgm` |
| `/editor/virtual-mesh/citadel_128.vgm` | 200 | 2,470,327 B | 编辑器内置虚拟几何资产 |
| `/editor/virtual-mesh/citadel_128.vgc`（`Range: bytes=0-15`） | **206** | 16 B | `Content-Range: bytes 0-15/1254817`、`Accept-Ranges: bytes` |
| `/engine/virtual-mesh/world/world_demo.vwp1` | 200 | 92,480 B | 世界包（engine 目标页） |
| `/engine/virtual-mesh/world/world_demo.manifest.json` | 200 | 4,704 B | 世界包清单 |
| `/engine/src/renderer/VirtualMeshWorldDemo.html` | 200 | 5,407 B | 世界包目标页 |
| `/engine/src/renderer/VirtualMeshDemo.html` | 200 | 6,316 B | VM 示例目标页 |
| `https://feng3d-labs.github.io/feng3d-previews/preview/pr-1095/` | 200 | 1,836 B | 旧预览仍可达 |
| `https://feng3d-labs.github.io/feng3d-previews/preview/pr-1094/` | 200 | 1,821 B | 旧预览仍可达 |
| `https://feng3d-labs.github.io/feng3d-previews/preview/pr-1090/` | 200 | 1,882 B | Phase B 旧预览仍可达 |

> 注：编辑器预览站点只包含 `citadel_128.vgm/.vgc/manifest.json`（无 world 包目录），world 包实测位于 engine 子站（`/engine/virtual-mesh/world/world_demo.vwp1` 200）。

## 线上 headless 实测（`online-preview-final.json`，Chrome headless WebGPU，1600×1000）

- 面板：`ready=true`、`mode=virtual`、`assetUrl=virtual-mesh/citadel_128.vgm`、`hostAvailable=false`（静态 Pages 只读限制如实）、`projectAssets=0`；预览设备 `deviceSource='editor'`（`snapSource='editor'`，共享主视口设备，`hasWebGPU=true`）。
- 单组件：`mountToScene` → 主视口条目 active、`passCount=34`、`overlayDepthShared=true`、`shadows=true`、`gpuStats.shadow.enabled=true`/`mapSize=1024`、`gpuStats.material.pbr=true`/`postProcess=true`、`selectedClusters=551`/`visibleTriangles=65,408`、异步 GPU 统计已回读（`gpuStatsReadbacks=2`）、`sharedAsset={key:'virtual-mesh/citadel_128.vgm', reused:false, refCount:1, geometryBytes:8,144,896, loadMs≈222 ms}`、`lastError=null`。
- 多组件共享缓存：在层级树选中场景根后二次 `mountToScene` → 2 个 active 条目（`VirtualMesh` 与 `Untitled`）、总 `passCount=68`（各 34）、`sharedAssetCache={entries:1, loads:1, hits:1, uniqueGeometryBytes:8,144,896, allocatedGeometryBytes:16,289,792, savedGeometryBytes:8,144,896}`、两条目 `refCount=2`（第一 `reused=false`、第二 `reused=true`）、两条目均 `overlayDepthShared=true`/`shadows=true`、异步 GPU 统计均完成。
- 资源浏览器只读限制如实：无宿主（`hostAvailable=false`）时项目虚拟几何缩略图网格不可见（`vm-browser-grid=false`），工具栏「导入虚拟几何」按钮/隐藏文件输入/网格-列表切换控件存在但无宿主不可写入；缩略图网格/右键导入/assetId 解析/缺失回退/保存重载已在本地宿主 Phase C headless 48/48（`1062-phasec/report.json`）与 25 条单测覆盖；线上只读预览不验证磁盘导入与 assetId 项目解析。
- 诊断：**0 pageerror / 0 console error / 0 失败请求**。

## 截图（headless，commit-pinned raw；非背景像素占比/平均亮度）

| 文件 | 尺寸 | 非背景像素占比 | 平均亮度 | 说明 |
|---|---|---|---|---|
| `screens/phasec-online-ready-single.png` | 1600×1000 | 74.14% | 52.00 | 线上最终 head：单组件主视口（共享深度/场景阴影/PBR/异步 GPU 统计 HUD） |
| `screens/phasec-online-ready-dual.png` | 1600×1000 | 74.14% | 51.89 | 线上最终 head：多组件共享资产实例缓存（层级根二次挂载，2 active 条目复用同缓存） |
| `screens/phasec-online-ready-browser-readonly.png` | 1600×1000 | 74.14% | 51.90 | 线上最终 head：资源浏览器只读限制（无宿主 → 缩略图网格为空，导入控件存在但不可写入） |
