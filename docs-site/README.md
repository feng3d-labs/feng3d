# feng3d 虚拟几何文档站（docsify 源）

> 状态：**现行 / 已授权并接入 `pages.yml`（2026-12-22，#1064 Phase C 负责人授权部署）**。**PR 仅构建校验；合并 master 后由 Deploy pages 自动部署到 <https://feng3d-labs.github.io/feng3d/docs-site/>（合并前 `/docs-site/` 仍 404）；旧站 `/`、`/preview/`、`/dev/` 不替换；`@feng3d/virtual-mesh` 不发布 npm、不推 tag**（`.github/workflows/pages.yml` 在 master 推送时把 `docs-site/` + 仓库 `docs/` 单一来源组装到 `/docs-site/` 子路径）。本页是文档站首页（源文件 `docs-site/README.md`，构建时生成到站点 `docs/README.md`）；正文与仓库 [`docs/`](docs-center.md) **单一来源**，由 `scripts/build-docs-site.mjs` 同步生成，不手工复制。`@feng3d/virtual-mesh` npm 包仍保持「发布就绪」未发布（待另行授权；见 [发布说明](virtual-mesh-release.md) 与 [文档站说明](virtual-mesh-docs-site.md)）。

## 快速开始

### 环境与安装

- Node 22（仓库 CI、示例与文档站构建统一使用 Node 22；本机实测 v22.24.0）。
- 浏览器：桌面 Chrome / Edge 稳定版并启用 WebGPU（实测 Chrome 159 headless）；无 WebGPU 时示例给出明确回退提示（不白屏）。
- 安装依赖并启动引擎示例（Vite dev server，端口 3000）：

```bash
npm ci
npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3000
# 打开示例页：
# http://127.0.0.1:3000/src/renderer/VirtualMeshDemo.html
# http://127.0.0.1:3000/src/renderer/VirtualMeshMetricsDemo.html
# http://127.0.0.1:3000/src/renderer/VirtualMeshStreamingDemo.html
# http://127.0.0.1:3000/src/renderer/VirtualMeshWorldDemo.html
# http://127.0.0.1:3000/src/renderer/VirtualMeshImportDemo.html
```

编辑器：`npm run dev --workspace feng3d-editor -- --port 3130`（dev 中间件支持 `/virtual-mesh/*` Range 206）；或打开在线只读预览 <https://feng3d-labs.github.io/feng3d/preview/editor/>。

### 构建 / 预览 / 校验文档站

```bash
# 1) 组装文档站到 tmp/docs-site-dist（tmp/ 已 gitignore，不入库；pages.yml 在同一构建步骤内同步执行）
node scripts/build-docs-site.mjs

# 2) 离线静态校验：必需页面/导航覆盖/站内链接/示例链接格式/无本机绝对路径
node scripts/check-docs-site.mjs

# 3) 本地静态服务 + headless 浏览器校验（导航/关键页/搜索/主题/分页/0 console error）
node scripts/check-docs-site.mjs --browser

# 4) 公开示例链接可达性核对（GET 记录 URL/状态/字节/耗时/时间，要求 200）
node scripts/check-docs-site.mjs --browser --online

# 5) 输出结构化报告与 headless 截图（证据上传 pr-screenshots，本地产物不入库）
node scripts/check-docs-site.mjs --browser --online --report-json tmp/docs-site-report.json --screenshots tmp/docs-site-screens

# 6) 本地预览（只监听 127.0.0.1；仅本地验收，不是对外验收链接）
node scripts/check-docs-site.mjs --serve --port 8080
```

> 对外部署：`.github/workflows/pages.yml` 在 master / workflow_dispatch 时构建并组装站点：正式站 `packages/feng3d.com`（站点根）+ `/preview/`（引擎/WebGPU/编辑器示例）+ `/docs-site/`（本虚拟几何文档站）；PR 只构建校验不部署。合并 master 后公开地址 <https://feng3d-labs.github.io/feng3d/docs-site/> 自动更新；回滚见 [文档站说明](virtual-mesh-docs-site.md) §7.3。

### 测试与验证

```bash
npx vitest run packages/virtual-mesh                    # 52 文件（48 通过 / 4 默认 skip 基准）/ 378 通过 + 4 skip（2026-12-22 本机实测）
PLAYWRIGHT_HEADLESS=1 npm run test:e2e:virtual-mesh     # 8 场景 e2e（真实 GPU 7 张像素基线 + 回退行为层）
node scripts/check-docs-links.mjs                       # 仓库文档相对链接门禁
node scripts/check-docs-site.mjs                        # 文档站离线校验（CI virtual-mesh-e2e job 同款）
```

完整门禁、覆盖率与发布流程见 [CI.md](CI.md)；跨 GPU/浏览器验证矩阵与 CI 资产链路见 [虚拟几何 CI 矩阵](virtual-mesh-ci-matrix.md)；基线/阈值见 [基准阈值](virtual-mesh-benchmark-thresholds.md)。

## 在线示例（GitHub Pages 公开地址）

| 示例 | URL | 说明 |
|---|---|---|
| 虚拟几何文档站 | <https://feng3d-labs.github.io/feng3d/docs-site/> | 本 docsify 文档站（`docs-site/` + `docs/` 单一来源；2026-12-22 授权部署） |
| 预览验收入口 | <https://feng3d-labs.github.io/feng3d/preview/> | 显示本次部署 commit SHA 与三个子入口 |
| `VirtualMeshDemo` | <https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshDemo.html> | Hi-Z 两阶段遮挡剔除 / 二次补洞、Visibility Buffer + 8×8 tile、10 种调试视图、PBR 材质/自阴影/GTAO/IBL/HDR 后处理/FXAA·MSAA/逐三角形剔除（`?pbr=1&shadows=1&ssao=1&tricull=1`、`?vis=0`、`?occlusion=0`） |
| `VirtualMeshMetricsDemo` | <https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshMetricsDemo.html> | 固定视角书签 / HUD / 采样 API / 指标与量化（`?fov=`、`?hud=0`、`?asset=`） |
| `VirtualMeshStreamingDemo` | <https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshStreamingDemo.html> | VGC1 HTTP Range 206 + Worker 解码池 + 统一 GPU 4 KB 页池/自适应 ring/准入/LOD/feedback；`?streaming=0` 整包对照；`?feedbackThrottle=adaptive`/`?ghost=0`/`?ringSize=` |
| `VirtualMeshWorldDemo` | <https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshWorldDemo.html> | VWP1 多资产 PBR 世界包（3 资产 / 4 张 VTC1 贴图 / 3 实例）；`?streaming=1` 多资产并发 Range 流式 + 世界级 planner + 跨变换实例四流共享（`?dedupeDecoded=0` 回退）；`?fallback=` 单资产静态回退 |
| `VirtualMeshImportDemo` | <https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshImportDemo.html> | glTF/GLB + KTX2/Basis 通用场景直渲与 16/32/64 KiB VM 页（`?sample=damagedhelmet|flighthelmet|chronographwatch|large-vm`、`?streaming=1`） |
| 编辑器只读预览 | <https://feng3d-labs.github.io/feng3d/preview/editor/> | 内置默认场景；无 Node 宿主（不可保存/导入项目），主视口虚拟几何/面板/检查器可用 |

> 公开示例地址随 master 合并由 `pages.yml` 重建 `/preview/`；文档站随同一 workflow 更新 `/docs-site/`。上述链接与示例页在 Phase F 合并（`451db4a61`）后复测 200。

## 当前已合并能力与示例（M2 Phase F 当前，2026-12-22）

| 示例 / 能力 | 已合并要点 | 文档 |
|---|---|---|
| `VirtualMeshDemo` | Hi-Z 两阶段遮挡剔除 + 二次补洞、`r32uint` Visibility Buffer + 8×8 tile 延迟材质解析、10 种调试视图；PBR 材质/贴图、2048² 方向光自阴影、GTAO 2-Mip/LDS、程序化 cubemap IBL、HDR 后处理（ACES/sRGB）、保留背景、FXAA/MSAA 4×、逐三角形剔除 + DrawIndirect、移动端档位 | [quality.md](virtual-mesh-quality.md)、[user-guide.md](virtual-mesh-user-guide.md) §5/§8 |
| `VirtualMeshMetricsDemo` | 加载/帧时/显存/簇与 LOD 量化、固定视角书签、HUD 与采样 API、基准采集（#1056） | [benchmarks.md](virtual-mesh-benchmarks.md) |
| `VirtualMeshStreamingDemo` | Range 206 分片引导/切片、Worker 解码池、统一 GPU 4 KB 页池、feedback ring 自适应、准入/背压、预算感知 LOD、Worker 内 fetch + 多段合并 Range、RTT 自适应 gap planner、世界级 planner（§9.5）；**Phase F 跨变换实例共享**：着色器 `instanceTransform` + vertexPos/vertexNormal/indices/payload 四流 GPU 共享（usedBytes 省 3,937,280 B / 28.78%、uploadBytes 省 3,937,280 B / 28.81%，真实 GPU 回读 0 mismatch，去重开关 0 px，流式 vs 静态同相机强差异 0.2698%，10M+ 96/32/36 MB 回归通过） | [streaming.md](virtual-mesh-streaming.md) §9.6、[world.md](virtual-mesh-world.md) |
| `VirtualMeshWorldDemo` | VTC1 PBR 贴图容器（BC1/BC5/BC4x3/RAW；GPU 直传 + mip 链 + Worker/离线 VTC1 mip 缓存）、VWP1 多资产世界包、VMR3 元数据熵压缩、贴图去重、世界包并发流式 + 世界兜底、AVIF/PNG/VTC1 运行时加载与 BC 直传回退 | [world.md](virtual-mesh-world.md)、[codec.md](virtual-mesh-codec.md) |
| `VirtualMeshImportDemo` | glTF/GLB（含外部 `.bin`、KTX2/Basis 转码、多 primitive/材质/实例/蒙皮顶点属性）+ `tools/vgm-offline/gltf-to-vm.mjs` 1M+ 场景接 VM/VGC；VM 页大小 16/32/64 KiB（#1107/#1108） | [gltf-import.md](gltf-import.md) |
| 编辑器 | `VirtualMeshAsset` / `VirtualMeshRenderer` 纯数据与回退网格、导入/导出/校验 CLI、面板与预览；主视口共享场景深度/光照/阴影、多组件共享资产缓存与引用计数、资源浏览器缩略图/assetId、异步 GPU 统计与 HUD、预览设备统一（负责人决定编辑器后续再支持 VM） | [editor.md](virtual-mesh-editor.md)、[migration.md](virtual-mesh-migration.md) |
| 文档站（#1064 Phase C，已授权并接入 `pages.yml`） | docsify 源 `docs-site/`（`index.html`、`_sidebar.md`、`_navbar.md`、`_coverpage.md`、首页、主题/分页/搜索/页脚）、构建脚本单一来源同步 `docs/`、静态 + headless 校验脚本；**已接入 `pages.yml`：PR 仅构建校验，合并 master 后自动部署到 `/docs-site/`（合并前 404；不替换旧站、`/preview/`、`/dev/`）** | [docs-site.md](virtual-mesh-docs-site.md) |
| 工程化 / 测试 | e2e 视觉基线 8 场景 / 7 张真实 GPU 基线、CI 离线资产构建 → artifact 交接浏览器 e2e、22 项基准阈值、跨 GPU/浏览器/D3D12 记录；单测 **52 文件（48 通过 / 4 默认 skip 基准）/ 378 通过 + 4 skip**（全仓 495 文件（491 passed + 4 skipped）/ 5,270 passed + 5 skipped），浏览器验收 78/78 PASS（`--large-asset --eval-world`） | [ci-matrix.md](virtual-mesh-ci-matrix.md)、[tests.md](virtual-mesh-tests.md)、[benchmark-thresholds.md](virtual-mesh-benchmark-thresholds.md) |

## 已知边界与 Phase C 剩余（摘要）

- **发布状态**：`@feng3d/virtual-mesh` 仓库版本 `0.1.0`，**从未发布 npm**、无 tag；负责人 2026-12-17 决定暂不发布、保持发布就绪；**2026-12-22 负责人授权文档站部署并已接入 `pages.yml`**（PR 仅构建校验，合并 master 后自动部署到 `/docs-site/`；合并前仍 404）；npm 发布/版本与发布包是否纳入根级许可/第三方声明、是否产出 `dist` 待另行授权与维护者决策（见 [发布说明](virtual-mesh-release.md) §2.4/§3/§4）。
- **流式（#1059 Phase F 后剩余）**：更深 GPU 虚拟地址/多级页表/显存回收查询；大世界跨资产引导前缀桥接/缓存复用；旋转/非均匀缩放实例变换；跨 GPU/移动端矩阵。
- **编码/资产（#1060 Phase C 后剩余）**：AVIF 直存 VWP1 / AVIF→BC；ORM Cb-null；VWP1 内嵌离线 VTCM；真实 2K 素材入库/托管策略与最终许可核验。
- **画质（#1061 剩余）**：多光源阴影/图集、预过滤 cubemap IBL/BRDF LUT、完整 TAA、Android 真机矩阵（负责人 2026-12-22 对高阶画质本次跳过，暂缓）。
- **编辑器（#1062）**：流式 VGC1 共享 GPU 页池/DAG 驻留、大资产编辑器基准、几何缩略图离屏缓存、设备 `timestamp-query`（负责人决定后续再支持）。
- **工程化/测试（#1063/#1065）**：自托管 GPU 像素/性能门禁、完整跨 GPU/浏览器/Windows D3D12/Android 矩阵、10M+ 跨机权威基准、真实 GPU/mock 补测与边缘收口。
- **文档站（#1064 Phase C）**：已授权并接入 `pages.yml`（PR 仅构建校验，合并 master 后自动部署到 `/docs-site/`；合并前 `/docs-site/` 仍 404）；旧站 `packages/feng3d.com`、`/preview/`、`/dev/` 不替换；npm 不发布、不推 tag；回滚/复验步骤见 [文档站说明](virtual-mesh-docs-site.md) §7。

## 发布流程

1. **文档站（已授权并接入 `pages.yml`，2026-12-22 起生效）**：`.github/workflows/pages.yml` 在 master 推送 / `workflow_dispatch` 时运行 `node scripts/check-docs-site.mjs`（构建 `docs-site/` → `tmp/docs-site-dist` 并静态校验）后复制到 `_site/docs-site/`，与官方站根 + `/preview/` + `/dev/` 一起部署；**PR 仅构建校验、不部署**。**合并 master 后自动部署到 <https://feng3d-labs.github.io/feng3d/docs-site/>；合并前 `/docs-site/` 仍 404**；旧站 `/`、`/preview/`、`/dev/` 不替换；npm 不发布、不推 tag。合并后复验 `/docs-site/` 与旧站/`/preview/`/Range 206；回滚见 [文档站说明](virtual-mesh-docs-site.md) §7.3。
2. **npm 包（仍待另行授权）**：`npm pack` 内容核对、临时目录安装 + esbuild 消费冒烟、`release:dry-run --include virtual-mesh` 打包校验通过（见 [发布说明](virtual-mesh-release.md) §2–§3）；**未执行 `npm publish`、未推 tag、未触发 `release.yml`**；发布前需要维护者确认首发版本与许可/声明/`dist` 决策，授权后按 [发布说明](virtual-mesh-release.md) §4 清单执行。
3. **内容维护**：`docs/` 单一来源更新后运行 `node scripts/check-docs-links.mjs` 与 `node scripts/check-docs-site.mjs`（静态；本地可加 `--browser --online`）；导航新增条目时同步 `docs-site/_sidebar.md` / `_navbar.md`。

## 文档导航

- **使用入门**：[用户指南与文档索引](virtual-mesh-user-guide.md) · [迁移与回退](virtual-mesh-migration.md) · [发布说明](virtual-mesh-release.md) · [文档站说明](virtual-mesh-docs-site.md) · [glTF/GLB 与 KTX2 导入](gltf-import.md)
- **虚拟几何专项**：[运行时](virtual-mesh-runtime.md) · [流式加载与页缓存](virtual-mesh-streaming.md) · [编码与压缩 VGC1](virtual-mesh-codec.md) · [世界包与 PBR 贴图](virtual-mesh-world.md) · [画质进阶](virtual-mesh-quality.md) · [编辑器集成](virtual-mesh-editor.md) · [离线资产管线](virtual-mesh-offline-pipeline.md)
- **测试 / CI / 基准**：[测试与边缘覆盖](virtual-mesh-tests.md) · [CI 与发布流程](CI.md) · [虚拟几何 CI 矩阵](virtual-mesh-ci-matrix.md) · [基准与量化指标](virtual-mesh-benchmarks.md) · [基准阈值](virtual-mesh-benchmark-thresholds.md) · [同资产 1:1 与同材质同颜色对比](virtual-mesh-same-asset.md)
