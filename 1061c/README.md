# 1061c 流式世界包画质参数修复证据（PR #1094）

> 对应 PR：https://github.com/feng3d-labs/feng3d/pull/1094 （head `a3d572e3c8a6cc756cd7798d2c3fc3343e0660b1`，Refs #1061 / #1059）
> 生成方式：Node v22.24.0 + Playwright headless Chrome 159（`--enable-unsafe-webgpu --enable-features=Vulkan,WebGPU --ignore-gpu-blocklist --disable-gpu-sandbox --no-sandbox`）；无可见窗口/无弹窗。
> 截图全部 headless Chrome WebGPU，1440×840；本目录只新增证据文件，不修改既有 `1061-phase-b/` 等目录。

## 文件清单（SHA-256 / 尺寸 / 用途）

| 文件 | 字节 | SHA-256 | 画面/用途 |
|---|---:|---|---|
| `1061c-world-streaming-flags-on.png` | 296830 | `ab78a5be78a5b1b9c73bd03fafdddc24f617888a0aa1cd3cfbf476e462983b5f` | 流式+PBR+阴影+逐三角形剔除（`?streaming=1&shadows=1&tricull=1`）纯画布；三实例世界；修复后阴影/剔除实际生效（on 图，1440×840）（1440×840，非背景 169046 px（13.98%），avg 22.11） |
| `1061c-world-streaming-flags-off.png` | 301172 | `64a9945a030f19fc46877e5e93328b29fc773543675b543b1a78ebd44f4eee48` | 流式关闭对照（`?streaming=1&shadows=0&tricull=0`）；与 on 图 diff 14,454 px（1.195%）、强差异 8,885 px（0.735%）（1440×840，非背景 169046 px（13.98%），avg 22.53） |
| `1061c-world-static-flags-on.png` | 295993 | `3a4418d729188b71b4ac97fca1257eca462e3f8da13d7c577626b330b4f7e99a` | 静态同参数对照（`?streaming=0&shadows=1&tricull=1`）；与流式 on 图强差异 3,220 px（0.266%）（1440×840，非背景 168493 px（13.93%），avg 22.02） |
| `preview-default.png` | 334836 | `db87a321c1b4e4cd75fab6b14060540cff86ff4f745149f707ac8b46be839e84` | 线上预览 `preview/pr-1094` 默认页 headless 截图（ready=true，shadows=true，0 error）（1440×840，非背景 191246 px（15.81%），avg 25.27） |
| `preview-streaming.png` | 350553 | `4a6d532ba7b012c9857799eacdb65ef03cf4b202ec37df94c6d38bfd6a470a4f` | 线上预览 `preview/pr-1094?streaming=1&budget=8&feedbackInterval=2`（3 runtime 收敛 `[true,true,true]`，0 error）（1440×840，非背景 203366 px（16.81%），avg 26.90） |
| `preview-streaming-flags.png` | 350525 | `a1ae6bce6959c1692bb0479940b5cc11f66e8d064de56799925719b75489a549` | 线上预览 `preview/pr-1094?streaming=1&shadows=1&tricull=1`（3 scene 全开，triCull 2688→1128 / 12→8 / 127→127，0 error）（1440×840，非背景 203293 px（16.81%），avg 26.89） |
| `report-streaming-phaseb.json` | 121186 | `2c69f024bb2fa4048b065b8a4fd686d3f55ca757d935d94c5be506f51baedaa0` | `scripts/verify-virtual-mesh-streaming-phaseb.mjs` 报告（35/35 PASS，含 A2 流式画质开关 12 项；本地无 10M+ 资产 skipped） |
| `run-streaming-phaseb.log` | 7448 | `0714eae826885e563b5f25d12c1cf7d483dcbcdaa0d1c20b1a62815024a62e0f` | 流式 Phase B 验收脚本运行日志 |
| `report-preview-online.json` | 9411 | `44e89a8cbfb35cb19ca054ab3e14aa425f6fe94c9c13493a0b287edcfc287898` | 线上 `preview/pr-1094` headless 实测报告（默认 / streaming / streaming-flags；0 error；URL/meta/sha） |
| `report-world-demo.json` | 17718 | `01f90dc76df0619a170458ec5bcf0c9da4f335214cb273f1b0f92e76c75eb199` | WorldDemo 既有验收报告（20/20 PASS） |
| `report-phase-a.json` | 74215 | `ca7eca6ad02d1f7dac044fe5d1a6aa4b1d44483e0550fa33bad297baabbb636a` | Phase A 画质验收报告（50/50 PASS） |
| `report-phase-b.json` | 132698 | `1fc8eec474f571d360ba02627612066564f71a431265420c4bf5e0ab3ac6f489` | Phase B 画质验收报告（15/15 PASS；`--big` 10M+ skipped） |

## 复现命令（干净 clone）

```sh
npm ci --ignore-scripts --prefer-offline --registry=https://registry.npmmirror.com --replace-registry-host=always
npm run build --workspace eslint-plugin-feng3d
npx vitest run packages/virtual-mesh
node scripts/verify-virtual-mesh-streaming-phaseb.mjs --out tmp/vm-streaming-phaseb
node scripts/verify-virtual-mesh-world-demo.mjs --out tmp/vm-world-evidence
# 另起 dev server 后运行 Phase A/Phase B 验收脚本（见 PR 正文）
```

## 关键结果

- 红→绿：修复前流式 `shadows=0&tricull=0` vs `shadows=1&tricull=1` 截图像素差 0；修复后流式差 14,454 px（强差异 8,885 px / 0.735%），与静态同参数强差异 3,220 px（0.266%）。
- 流式 `?streaming=1&shadows=1&tricull=1`：3 runtime 收敛 `[true,true,true]`；`getSnapshot().scenes` 3 scene `shadows/postProcess/triangleCulling=true`；GPU 统计 3 runtime `shadow.enabled=true`（1024²）、`triCull` 输入/可见 2,688→1,128 / 12→8 / 127→127、`drawArgs=[3,visible,0,0]`、`overflow=0`、`material.pbr/postProcess/hdrTarget=true`。
- 线上预览 `https://feng3d-labs.github.io/feng3d-previews/preview/pr-1094/engine/src/renderer/VirtualMeshWorldDemo.html`：meta sha=`a3d572e3c8a6cc756cd7798d2c3fc3343e0660b1`，默认 / `?streaming=1` / `?streaming=1&shadows=1&tricull=1` 均 HTTP 200、ready=true、fallback=null、0 console/page/validation/requestFailed/>=400 error。
- 回归：streaming phaseb 35/35 PASS（本地无 10M+ 资产；含 10M+ 52/52）、WorldDemo 20/20、Phase A 50/50、Phase B 15/15（未带 `--big`，10M+ skipped）、`virtual-mesh` 单测 236 passed + 3 skipped。
- 边界：流式 `verifyTriangleCulling()` 的 CPU 参考逐记录校验依赖静态路径 CPU 侧 arena 镜像，流式未维护，以 GPU 统计 + 画面对照验收；已文档标注留 Phase C。

## 说明

- 本目录为证据归档（独立 `pr-screenshots` 分支），不随源码仓库交付；仓库主分支不含截图/日志/临时文件。
- 本机工作区绝对路径未写入本目录报告/日志（本机盘符路径 0 命中）；Chrome 可执行文件若出现在历史报告元数据中为工具路径（非工作区路径）。

