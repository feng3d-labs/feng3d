# #1062 Phase A 线上 PR 预览验收证据

- 日期：2026-12-17（CST）
- 验收对象：PR [#1085](https://github.com/feng3d-labs/feng3d/pull/1085) 编辑器只读预览（`feng3d-previews` Pages）
- 预览构建：PR preview run `49948418902`（head `94ead1e0a1671d0483c7646d681d886225dcb2c9`），部署 run `feng3d-previews#49948687472`
- meta：`https://feng3d-labs.github.io/feng3d-previews/preview/pr-1085/meta.json` → `sha=94ead1e0a1671d0483c7646d681d886225dcb2c9`、`apps=[engine, webgpu, editor]`、`builtAt=2026-12-17T01:13:38Z`
- 入口/目标页/资产（均 HTTP 200）：
  - 预览入口：`https://feng3d-labs.github.io/feng3d-previews/preview/pr-1085/`
  - 编辑器页：`https://feng3d-labs.github.io/feng3d-previews/preview/pr-1085/editor/`
  - 清单：`.../editor/virtual-mesh/manifest.json`（`{"version":1,"assets":["citadel_128.vgm"]}`）
  - 资产：`.../editor/virtual-mesh/citadel_128.vgm`（2,470,327 B，`application/octet-stream`）
- headless 实测（Chrome 159.0.8154.60，`headless:true`，1600×1000，Windows；`online-report.json` 为原始记录）：
  - 面板「虚拟几何」标签可见；`window.__vmEditor` 就绪 `ready=true`；`mode=virtual`、`status=虚拟几何就绪`、`fallbackReason=null`
  - 加载 `virtual-mesh/citadel_128.vgm`：簇 3,520 / 源三角形 196,608 / 页 200 / 最大 LOD 9 / 2,470,327 B；GPU 选中簇 485 / 可见三角形 51,863 / 剔除率 86.2%；设备显存 16,222,538 B；诊断 `validationErrors=[]`、`lastReadbackError=null`
  - 只读预览下内存挂载 `VirtualMeshRenderer` 成功（`VirtualMesh`）；选中组件后面板同步并重新加载预览（`mode=virtual`）
  - **0 pageerror / 0 console error / 0 失败请求**（全部请求 200；此前发现的站点根 `/favicon.ico` 404 已由 `94ead1e0a` 修复）
  - 截图 `1062-online-preview.png`：1600×1000，非背景像素占比 70.59%，平均亮度 41.05；画面为编辑器默认场景 + 右侧「虚拟几何」面板（`VIRTUAL 虚拟几何就绪`，citadel_128 预览模型渲染，层级 `/Untitled/VirtualMesh`，挂载提示），headless Playwright 生成
- 网络说明：本机到 GitHub Pages 下载 2.47 MB 资产约 12 s（首屏加载等待属网络带宽，不是运行时报错）；预览站静态服务不支持/不保证 HTTP Range 206，面板流式开关在预览站会回退整包静态加载并显示原因；Range 206 流式已在本地 Vite dev server 由验收脚本实测（见 `1062/` 证据）。
