# #1062 Phase A 复审新 head 线上 PR 预览验收证据（`1062-online-review/`）

- 日期：2026-12-17（CST；headless 实测 `checkedAt` 见 `online-report.json`）
- 验收对象：PR [#1085](https://github.com/feng3d-labs/feng3d/pull/1085) 编辑器只读预览（`feng3d-previews` Pages）
- 预览构建：PR preview run `49951515781`（head `d4de8d81c4da4446a2aaca563fdb7bfebda69529`），部署 run `feng3d-previews#49951747255`
- meta：`https://feng3d-labs.github.io/feng3d-previews/preview/pr-1085/meta.json` → `sha=d4de8d81c4da4446a2aaca563fdb7bfebda69529`、`apps=[engine, webgpu, editor]`、`builtAt=2026-12-17T01:34:12Z`、`metaShaMatches=true`
- 入口/目标页/资产/favicon（均 HTTP 200，`online-report.json` 记录 URL/字节/耗时）：
  - 预览入口：`https://feng3d-labs.github.io/feng3d-previews/preview/pr-1085/`（1990 B）
  - 编辑器页：`https://feng3d-labs.github.io/feng3d-previews/preview/pr-1085/editor/`（2390 B）
  - 清单：`.../editor/virtual-mesh/manifest.json`（`{"version":1,"assets":["citadel_128.vgm"]}`，60 B）
  - 资产：`.../editor/virtual-mesh/citadel_128.vgm`（2,470,327 B，`application/octet-stream`）
  - favicon：`.../editor/favicon.ico`（200，67,646 B）与 `.../editor/assets/favicon-CTET5hVg.ico`（200，67,646 B）
- headless 实测（Chrome 159.0.8154.60，`headless:true`，1600×1000，Windows；`online-report.json` 为原始记录）：
  - 面板「虚拟几何」标签可见；`window.__vmEditor` 就绪 `ready=true`；`mode=virtual`、`status=虚拟几何就绪`、`fallbackReason=null`
  - 加载 `virtual-mesh/citadel_128.vgm`：簇 3,520 / 源三角形 196,608 / 页 200 / 最大 LOD 9 / 2,470,327 B；GPU 选中簇 485 / 可见三角形 51,863 / 剔除率 86.2%；设备显存 16,222,538 B；诊断 `validationErrors=[]`、`lastReadbackError=null`
  - 只读预览下内存挂载 `VirtualMeshRenderer` 成功（`VirtualMesh`）；挂载并选中同步后 `afterMount` 重新加载为 `mode=virtual`、`status=虚拟几何就绪`、`fallbackReason=null`、选中簇 485、`renderedFrames=74`
  - **0 pageerror / 0 console error / 0 失败请求**（全部请求 200；favicon 404 已修复）
  - 截图 `1062-online-preview.png`：1600×1000，非背景像素占比 70.59%，平均亮度 41.04；画面为编辑器默认场景 + 右侧「虚拟几何」面板（`VIRTUAL 虚拟几何就绪`，citadel_128 预览模型渲染，层级 `/Untitled/VirtualMesh`，挂载提示），headless Playwright 生成
- 相对旧在线证据 `1062-online/`（head `94ead1e0a`）的 delta：新 head `d4de8d81c` 仅移除 5 个文件 BOM、验收脚本增加提交绑定字段、文档计数口径修正；线上画面/0 error 实测一致，本目录为新 head 重新构建部署后的实测证据。
- 网络说明：本机到 GitHub Pages 下载 2.47 MB 资产约 11 s（页面 headless 整体等待 37 s 属网络带宽与等待窗口，不是运行时报错）；预览站静态服务不保证 HTTP Range 206，流式开关在预览站回退整包静态加载并显示原因；Range 206 已在本地 Vite dev server 由验收脚本实测（见 `1062-review/`）。
