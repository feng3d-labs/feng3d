# #1059 / PR #1083 线上 PR 预览验收截图与证据（追加，2026-12-17）

- 关联 issue：https://github.com/feng3d-labs/feng3d/issues/1059（Phase A 部分交付，**issue 保持 OPEN**）
- 关联 PR：https://github.com/feng3d-labs/feng3d/pull/1083（Ready for review，`Refs #1059`，不自动关闭 issue）
- 被构建源码 head commit：`56678b954fc04cf20ea96eaa46c4dc33403925b2`（分支 `feat/virtual-mesh-m2-streaming`；此前的 `7c3f664f1`→`6fbfb165c`→`56678b954` 修复见下）
- 被构建 PR 预览：run `49912876291`（gate `153830566551`、构建发布 `153830646501`，pass 1m6s）；`feng3d-previews` gh-pages Pages 部署 run `49913095602` success；线上 `meta.json`：`sha=56678b954fc04cf20ea96eaa46c4dc33403925b2`、`builtAt=2026-12-16T21:47:44Z`、`targets=[{app:'engine', entry:'src/renderer/VirtualMeshStreamingDemo.html'}]`
- 预览入口：https://feng3d-labs.github.io/feng3d-previews/preview/pr-1083/
- 流式示例目标页：https://feng3d-labs.github.io/feng3d-previews/preview/pr-1083/engine/src/renderer/VirtualMeshStreamingDemo.html
- 资产：`engine/virtual-mesh/citadel_128.vgc`（1,265,377 B，构建 emit）/ `citadel_128.vgm`（2,470,327 B）/ `manifest.json` / `files.json`
- 验收批次：2026-12-17（CST；UTC 2026-12-16T21:47Z 部署完成后）；环境 Windows · Node v22.24.0 · Playwright 1.62.0 · Chrome **159.0.8154.60 headless**（`--enable-unsafe-webgpu --enable-features=Vulkan,WebGPU --ignore-gpu-blocklist --no-sandbox --disable-dev-shm-usage`）· WebGPU adapter `nvidia / ampere` · 视口 1280×720 DPR=1 · 无可见窗口/无弹窗
- 本目录既有 7 张本地 dev 验收图与 `README.md`/`1059-streaming-report.json`/`1059-streaming-bench.json`（提交 `e4dca05e8`）保持不变；本批只新增线上预览文件（6 PNG + `1059-online-preview-report.json` + `1059-online-preview-meta.json` + 本说明）。
- 说明：线上截图均为 GitHub Pages 公网预览页的真实 headless Chrome WebGPU 渲染；`1059-online-*.png` 含 HUD/面板（除 `*-render.png` 隐藏所有 `.panel` 仅保留渲染画面）。本目录 JSON 已脱敏，不含本地绝对路径。

## 线上截图清单

| # | 文件 | 尺寸 | 大小 | 非背景像素占比 | 平均亮度 | 场景与 caption |
|---:|---|---|---:|---:|---:|---|
| O1 | `1059-online-default.png` | 1280×720 | 269,139 B | 21.4% | 26.49 | 线上预览最终 head（`56678b954`）默认流式（8 MB / 129 槽）收敛后 HUD 全页：`assetKind=vgc-streaming`、`active=true`、`isFallback=false`；Pages 对 Range 头返回 206（28 次全部 206、0 次 200 整包、wire 707,129 B；`Content-Range: bytes 0-255/1265377` 等）；Worker 4 个 / 27 任务 / 主线程阻塞解码 0 ms；页池 129 槽驻留 81（含 pinned 根页）、命中率 66.7%；GPU feedback 3 帧 / CPU 兜底 0；完整性 104/200 页 / sliceCRC 26/50；Diagnostics 0 error |
| O2 | `1059-online-render.png` | 1280×720 | 193,850 B | 12.9% | 18.07 | 线上默认流式视角**仅渲染画面**（隐藏 HUD/面板）：用于与 O6 线上静态整包仅渲染画面做像素对比；强差异 0 / 921,600、平均绝对差 0（两图字节相同） |
| O3 | `1059-online-fallback-vgm.png` | 1280×720 | 235,966 B | 18.8% | 24.41 | 线上非 VGC1 `.vgm` 回退场景（`?streaming=1&asset=../../virtual-mesh/citadel_128.vgm`）：`active=false`、`assetKind=static-vgm`、fallback reason `asset-not-vgc`、`isFallback=false`、`isReady=true`；Pages 对 `.vgm` 的 Range 探测返回 206（仅 256 B）后，整包静态加载经 `cache:'no-store'` 取到完整 2,470,327 B（`staticLoadMs≈12,029 ms`，冷 Pages gzip 传输）；Diagnostics 0 error |
| O4 | `1059-online-range-query-static-fallback.png` | 1280×720 | 235,656 B | 18.9% | 24.41 | 线上 `?range=query` 场景：GitHub Pages 不支持 `?r=start-end` 查询参数，响应 200 整包 → 运行时按设计回退 `static-vgc`（`reason=range-unsupported`、`fullBodyUsed=true`、`staticLoadMs≈163 ms`、`isFallback=false`、`isReady=true`）；Diagnostics 0 error。Header Range 206 模式（O1）在 Pages 正常工作；本地 Vite dev/preview 的 `?r=` 模式仍为 206（见既有本地验证） |
| O5 | `1059-online-static-default.png` | 1280×720 | 230,443 B | 18.4% | 23.78 | 线上 `?streaming=0` 静态整包加载对照（HUD；`static-vgc`、`active=false`、`fetchMs≈10,002 ms` 冷 Pages gzip 传输、decode≈120 ms、0 error） |
| O6 | `1059-online-static-render.png` | 1280×720 | 193,850 B | 12.9% | 18.07 | 线上 `?streaming=0` 静态整包**仅渲染画面**（隐藏 HUD/面板）：与 O2 线上流式收敛仅渲染画面像素级一致（强差异 0 / 921,600、平均绝对差 0） |

非背景像素占比口径：三通道绝对差之和 > 50 的像素占比（`scripts/virtual-mesh-streaming-demo.mjs` 的 `imageStats`）；全部图 1280×720 DPR=1。

## 线上验证摘要（最终 head `56678b954`）

- **默认流式**：`isReady=true / isFallback=false / active=true / assetKind=vgc-streaming`；`converged=true`、`lastDemandSource=gpu-feedback`；Range 28 次全 206（0 次 200，707,129 B / 1,265,377 B）；Worker 27 任务 / 主线程解码 0 ms；页池 129 槽 / 驻留 81 / 命中 66.7% / 淘汰 0；完整性 104/200 页 + 26/50 slice CRC；CPU 参考 1153=1153、冲突 0；Diagnostics 0 error。
- **页码/静态回退**：`fallback-vgm` → `static-vgm`（0 error，O3）；`range=query` → `range-unsupported` 静态 `static-vgc` 整包（0 error，O4）；`streaming=0` → `static-vgc`（0 error，O5/O6）；`feedback=cpu` → `cpu-fallback` 收敛、Range 28 次全 206、0 error；`no-webgpu=1` → 明确提示 banner、`isFallback=true`、0 error；缺失资产 → 回退 MeshRenderer 网格路径 + banner、Diagnostics console/page/validation error 均为 0（期间预期 404 网络响应 2 次，仅为缺失资产场景的浏览器资源日志）。
- **线上仅渲染画面像素对照**：`1059-online-render.png` vs `1059-online-static-render.png`：强差异 0 / 921,600、平均绝对差 0、覆盖占比均 12.89%。
- **Pages Range 能力（实测）**：对 `engine/virtual-mesh/citadel_128.vgc` 的 `Range: bytes=0-255` / `bytes=256-1023` / `bytes=1265000-1265376` 均返回 **206** + `Content-Range` + `Accept-Ranges: bytes`；支持 header Range；不支持 `?r=start-end` 查询模式（返回 200 整包，按设计回退静态）。
- **两处线上暴露的问题与修复（均含于最终 head `56678b954`）**：
  1. `6fbfb165c`：示例页默认资产由绝对根路径 `/virtual-mesh/citadel_128.vgc` 改为相对 `../../virtual-mesh/citadel_128.vgc`（Pages 预览子路径 `/feng3d-previews/preview/pr-1083/engine/` 下绝对根路径会 404 并回退网格）；验收脚本资产 URL 匹配与 fallback/missing 场景同步相对路径。
  2. `56678b954`：GitHub Pages 上流式探测对非 VGC1 `.vgm` 发 Range 206 后，浏览器缓存把 256 B 部分响应用于后续整包 `fetch`（响应 200 但 body 截断），导致 `.vgm` 静态回退解析报「簇元数据表越界」；`loadVirtualMeshAsset` 默认整包 fetch 改为 `{ cache: 'no-store' }` 并加单测断言，线上 `fallback-vgm` 复验通过（O3）。
- **旧预览回归核对**：`pr-1079/`、`pr-1078/`、`pr-1074/` 入口均 HTTP 200（另 `pr-1079/meta.json` 等仍可访问）。
