# #1076 / PR #1078 验收截图与证据元数据

- 关联 issue：https://github.com/feng3d-labs/feng3d/issues/1076
- 关联 PR：https://github.com/feng3d-labs/feng3d/pull/1078
- 源码 head commit：`1af8bd209ccdc7d0aa4fcea24fae4d1f7184828a`（分支 `fix/virtual-mesh-preview-asset`；修复提交 `457ce16e3` / 文档 `fe68d5e75` / 文档 CI 结果 `1af8bd209`）
- 拍摄日期：2026-12-16（UTC）/ 2026-12-17（UTC+8）
- 页面：`packages/feng3d/examples/src/renderer/VirtualMeshMetricsDemo.html`（dev server 默认页；模拟 PR 预览子路径页 `/feng3d-preview…` 见下表第 5 张，本地 `vite build` + `scripts/preview-site.mjs` 组装后以 `/feng3d-previews/preview/pr-1076/engine/...` 子路径静态服务验证）
- 运行环境：Windows 10 Pro 19045 · Node 22.24.0 · Playwright 1.62.0 · 本机 Chrome **159.0.8154.60 headless**（`--enable-unsafe-webgpu --enable-features=Vulkan,WebGPU --ignore-gpu-blocklist --no-sandbox --disable-dev-shm-usage`）· WebGPU adapter `nvidia / ampere`（RTX 3070，硬件渲染、非 SwiftShader）· 视口 **1440×840 / DPR=1** · headless 无可见窗口、无弹窗
- 资产：
  - 在线预览轻量资产 `citadel_128.vgm`（`--preset citadel --res 128`）：2,470,327 B（2.36 MiB），sha256 `7c937be174eb659449032be0dd930bdb63c210148eaf7f83332fc12395e12646`，196,608 源三角形 / 3,520 簇 / 10 LOD / 200 页 / 405 组 / 392,182 DAG 三角形
  - 完整 10M+ 资产 `citadel_1024.vgm`（仅第 6 张临时放置本地验证，测后删除、不入库）：154,191,370 B，sha256 `a3c73822e15dce9cfe50b1545e038e4b7ba9b9c58dd76776cab2ab6d77ddd746`，12,582,912 源三角形 / 226,443 簇 / 16 LOD / 11,708 页
- 渲染说明：所有截图均为 headless Chrome WebGPU **真实渲染**（非回退模式）；默认页/子路径预览页走虚拟几何路径（`isReady=true`、`isFallback=false`），仅第 4 张为刻意拦截全部 `.vgm`（模拟预览轻量资产也失败）以验证才回退 `CubeGeometry`，其 banner 明确提示回退。

## 截图清单

| 图 | 文件 | 尺寸 | 大小 | 非背景像素占比 | 场景与 caption |
|---|---|---|---:|---:|---|
| 1 | `1076-01-dev-default-fallback-hud.png` | 1440×840 | 395,567 B | 22.63% | dev 默认（无完整资产）：通过资产清单直接 200 加载 `citadel_128.vgm`（零 404），虚拟几何路径就绪非回退；HUD 源三角形 196,608 / 总簇 3,520 / LOD 10 / 页 200 / 组 405，GPU 选中簇 1,169 / 绘制三角形 136,493 / 剔除率 66.79%，提示「在线预览使用轻量资产；完整 10M+ 请放置 citadel_1024.vgm 或用 ?asset=」可见，Diagnostics 0 error |
| 2 | `1076-02-dev-debug-lod.png` | 1440×840 | 151,781 B | 22.65% | 预览轻量资产下调试视图 LOD 色（调试开关生效） |
| 3 | `1076-03-dev-debug-cluster.png` | 1440×840 | 374,030 B | 22.67% | 预览轻量资产下调试视图簇色（调试开关生效） |
| 4 | `1076-04-dev-fallback-cube-only-when-preview-fails.png` | 1440×840 | 39,394 B | 90.90% | 拦截全部 `.vgm`（模拟预览轻量资产也失败）时才回退 `CubeGeometry` 现有网格路径，并显示明确回退 banner（验证「仅当预览资产也失败/WebGPU 不可用时才回退」） |
| 5 | `1076-05-preview-subpath-default.png` | 1440×840 | 395,572 B | 22.64% | `vite build` + `scripts/preview-site.mjs` 模拟 PR 预览产物，在 `/feng3d-previews/preview/pr-1076/engine/src/renderer/VirtualMeshMetricsDemo.html` 子路径默认打开：仅 `manifest.json`（200）+ `citadel_128.vgm`（200），零 404；虚拟几何路径就绪非回退，HUD 统计与图 1 一致 |
| 6 | `1076-06-dev-full-asset-explicit.png` | 1440×840 | 461,240 B | 22.24% | 临时放置本地完整 `citadel_1024.vgm` 后通过 `?asset=../../virtual-mesh/citadel_1024.vgm` 加载完整 10M+ 资产：HUD 源三角形 12,582,912 / 选中簇 21,106 / 绘制三角形 2,209,710 / 剔除率 90.68%（与 #1056 §5 表一致），Diagnostics 0 error |

非背景像素占比口径：相对示例页背景 `rgb(8,10,13)` 的三通道绝对差之和 > 24 的像素占比；全部图为 1440×840。

## 关联验证记录（摘要）

- 默认 dev 与模拟 PR 预览子路径：`manifest.json` 200 + `citadel_128.vgm` 200，`notFoundResponses=[]`（零 404 探测）；`isReady=true / isFallback=false`；CPU 参考校验 PASS（missing=0 / extra=0 / parentChildConflicts=0）。
- `?asset=/virtual-mesh/citadel_128.vgm`：直接加载指定资产（`source=asset-param`）；`?asset=https://example.com/x.vgm`：跨源被拒绝且未发起跨源请求；`?asset=/virtual-mesh/__missing__.vgm` 或子路径下 `?asset=../../virtual-mesh/citadel_1024.vgm`：404 后回退预览资产，不回落 CubeGeometry。
- 本地完整资产路径：manifest 列出 `citadel_1024.vgm`，默认与 `?asset=` 均加载完整 10M+ 资产（sha256 `a3c73822…ddd746`），测试后已删除本地大文件。
- 详细验证与门禁/CI 结果见 PR #1078 正文；源码分支 head `1af8bd209` 的 CI 全绿（质量门禁 / 编辑器 lint+类型 / 编辑器浏览器 e2e / 版本号与部署门禁 / 组装站点 pass；PR 预览 skipped 符合 #1069）。
