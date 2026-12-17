# feng3d 虚拟几何文档站（docsify 源）

> 状态：**现行 / 发布就绪（未对外发布）**。本页是文档站首页（源文件 `docs-site/README.md`，构建时生成到站点 `docs/README.md`）。正文与仓库 [`docs/`](docs-center.md) **单一来源**，由 `scripts/build-docs-site.mjs` 同步生成，不手工复制；**本批不实际对外发布站点、不 `npm publish`、不推 tag**，实际发布需负责人授权（见 [发布说明](virtual-mesh-release.md) 与 [文档站说明](virtual-mesh-docs-site.md)）。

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
```

编辑器：`npm run dev --workspace feng3d-editor -- --port 3130`（dev 中间件支持 `/virtual-mesh/*` Range 206）；或打开在线只读预览 <https://feng3d-labs.github.io/feng3d/preview/editor/>。

### 本地构建 / 预览 / 校验文档站（不对外发布）

```bash
# 1) 组装文档站到 tmp/docs-site-dist（tmp/ 已 gitignore，不入库）
node scripts/build-docs-site.mjs

# 2) 离线静态校验：必需页面/导航覆盖/站内链接/示例链接格式/无本机绝对路径
node scripts/check-docs-site.mjs

# 3) 本地静态服务 + headless 浏览器校验（导航/关键页/搜索/主题/分页/0 console error）
node scripts/check-docs-site.mjs --browser

# 4) 本地预览（只监听 127.0.0.1；仅本地验收，不是对外验收链接）
node scripts/check-docs-site.mjs --serve --port 8080
# 或任意静态服务器指向产物：npx serve tmp/docs-site-dist
```

> 本批**不启用/不触发**对外 Pages 部署：现有 `.github/workflows/pages.yml` 仍只组装 `packages/feng3d.com`（2020 快照站点根）与 `/preview/`，**未接入本 docs-site 源**；接入与对外部署留待负责人授权（步骤见 [文档站说明](virtual-mesh-docs-site.md)）。

### 测试与验证

```bash
npx vitest run packages/virtual-mesh                    # 36 文件（33 通过 / 3 默认 skip 基准）/ 251 通过 + 3 skip（2026-12-17 本机实测）
PLAYWRIGHT_HEADLESS=1 npm run test:e2e:virtual-mesh     # 8 场景 e2e（真实 GPU 7 张像素基线 + 回退行为层）
node scripts/check-docs-links.mjs                       # 仓库文档相对链接门禁
node scripts/check-docs-site.mjs                        # 文档站离线校验（CI virtual-mesh-e2e job 同款）
```

完整门禁、覆盖率与发布流程见 [CI.md](CI.md)；跨 GPU/浏览器验证矩阵与 CI 资产链路见 [虚拟几何 CI 矩阵](virtual-mesh-ci-matrix.md)；基线/阈值见 [基准阈值](virtual-mesh-benchmark-thresholds.md)。

## 在线示例（GitHub Pages 公开地址）

| 示例 | URL | 说明 |
|---|---|---|
| 预览验收入口 | <https://feng3d-labs.github.io/feng3d/preview/> | 显示本次部署 commit SHA 与三个子入口 |
| `VirtualMeshDemo` | <https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshDemo.html> | Hi-Z 两阶段遮挡剔除 / 二次补洞、Visibility Buffer + 8×8 tile、10 种调试视图、PBR 材质/自阴影/HDR 后处理/逐三角形剔除（`?pbr=1&shadows=1&tricull=1`、`?vis=0`、`?occlusion=0`） |
| `VirtualMeshMetricsDemo` | <https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshMetricsDemo.html> | 固定视角书签 / HUD / 采样 API / 指标与量化（`?fov=`、`?hud=0`、`?asset=`） |
| `VirtualMeshStreamingDemo` | <https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshStreamingDemo.html> | VGC1 HTTP Range 206 + Worker 解码池 + GPU 页池/淘汰/feedback；`?streaming=0` 整包对照；Phase B `?feedbackThrottle=adaptive`/`?ghost=0`/`?ringSize=` |
| `VirtualMeshWorldDemo` | <https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshWorldDemo.html> | VWP1 多资产 PBR 世界包（3 资产 / 4 张 VTC1 贴图 / 3 实例）；`?streaming=1` 多资产并发 Range 流式；`?fallback=` 单资产静态回退 |
| 编辑器只读预览 | <https://feng3d-labs.github.io/feng3d/preview/editor/> | 内置默认场景；无 Node 宿主（不可保存/导入项目），主视口虚拟几何/面板/检查器可用 |

> 以上 6 个公开示例地址在 2026-12-17 实测 HTTP 200（见 [文档站说明](virtual-mesh-docs-site.md) §链接可达性核对表）；本批未改示例/外部站点，合并到 master 后由现有 `pages.yml` 重建 `/preview/`。

## 当前已合并能力与示例（M2 Phase B/C）

| 示例 / 能力 | 已合并要点 | 文档 |
|---|---|---|
| `VirtualMeshDemo` | Hi-Z 两阶段遮挡剔除 + 二次补洞、`r32uint` Visibility Buffer + 8×8 tile 延迟材质解析、10 种调试视图；Phase B：PBR 材质/贴图、方向光自阴影、HDR 后处理、保留背景/半球环境光、逐三角形剔除 + DrawIndirect、移动端档位 | [quality.md](virtual-mesh-quality.md)、[user-guide.md](virtual-mesh-user-guide.md) §5/§8 |
| `VirtualMeshMetricsDemo` | 加载/帧时/显存/簇与 LOD 量化、固定视角书签、HUD 与采样 API、基准采集（#1056） | [benchmarks.md](virtual-mesh-benchmarks.md) |
| `VirtualMeshStreamingDemo` | HTTP Range 206 分片引导/切片、Worker 解码池、GPU 页池/LRU 淘汰/feedback/页级 DAG 驻留、静态回退；Phase B：多资产 VWP1 并发流式、共享 4 KB 块页池逻辑层、ghost-ancestor bypass、feedback 回读降频、10M+ 浏览器实测 | [streaming.md](virtual-mesh-streaming.md) |
| `VirtualMeshWorldDemo` | VTC1 PBR 贴图容器（BC1/BC5/BC4x3/RAW；GPU 直传 + 完整 mip 链）、VWP1 多资产世界包、VMR3 元数据熵压缩、贴图去重、世界包并发流式与回退 | [world.md](virtual-mesh-world.md)、[codec.md](virtual-mesh-codec.md) |
| 编辑器 | `VirtualMeshAsset` / `VirtualMeshRenderer` 纯数据与回退网格、导入/导出/校验 CLI、面板与预览；Phase B：主视口虚拟几何 pass/变换/多组件/拾取、项目导入/引用解析/缩略图、检查器专属控件、宿主 `/virtual-mesh/*` Range 206；Phase C：主视口共享场景深度/光照/阴影、多组件共享资产缓存与引用计数、资源浏览器缩略图网格/右键导入/assetId、异步 GPU 统计与 HUD、预览设备统一 | [editor.md](virtual-mesh-editor.md)、[migration.md](virtual-mesh-migration.md) |
| 文档站（本批 Phase B） | docsify 源 `docs-site/`（`index.html`、`_sidebar.md`、`_navbar.md`、`_coverpage.md`、首页、主题/分页/搜索/页脚）、构建脚本单一来源同步 `docs/`、静态 + headless 校验脚本；**发布就绪、未对外发布** | [docs-site.md](virtual-mesh-docs-site.md) |
| 工程化 / 测试 | e2e 视觉基线 8 场景 / 7 张真实 GPU 基线、CI 离线资产构建 → artifact 交接浏览器 e2e、22 项基准阈值、跨 GPU/浏览器/D3D12 记录；单测/边缘覆盖 36 文件 / 251 通过 + 3 skip | [ci-matrix.md](virtual-mesh-ci-matrix.md)、[tests.md](virtual-mesh-tests.md)、[benchmark-thresholds.md](virtual-mesh-benchmark-thresholds.md) |

## 已知边界与 Phase C 剩余（摘要）

- **发布状态**：`@feng3d/virtual-mesh` 仓库版本 `0.1.0`，**从未发布 npm**、无 tag；负责人 2026-12-17 决定**暂不发布、保持发布就绪**（不 `npm publish` / 不推 tag / 不做外部站点发布）；发布包是否纳入根级许可/第三方声明、是否产出 `dist` 待维护者决策（见 [发布说明](virtual-mesh-release.md) §2.4/§3/§4）。
- **流式（#1059 Phase C）**：跨 runtime 共享 GPU 4 KB 缓冲区偏移装配、32 MB 低预算 churn 准入控制、大场景 feedback ring 自动容量/截断检测、共享 decode pool/Worker 内 fetch、世界贴图并行 Range、跨 GPU/移动端矩阵。
- **编码/资产（#1060 Phase C）**：真实/照片级 PBR 素材来源许可与托管、AVIF 默认运行时/离线发布链路决策、引擎 PBR `Texture` 对象可选 BC 直传与 mip 预生成/Worker 分摊、VMR3 更强建模/免重组直解、VWP1 实例旋转/非均匀缩放/同实例多材质、与 VM 同资源 AVIF 对照。
- **画质（#1061 Phase C）**：共享 ForwardRenderer 阴影图集、feng3d `SkyBox` cubemap 真实 IBL、MSAA/FXAA 抗锯齿、间接 dispatch/可见表分块、Android 真机矩阵、10M+ 流式自动化门禁。
- **编辑器（#1062 Phase C 剩余）**：流式 VGC1 共享 GPU 页池/DAG 驻留、大资产编辑器基准、Android、几何缩略图离屏缓存、设备 `timestamp-query`。
- **工程化/测试（#1063/#1065 Phase C）**：自托管 GPU 像素/性能门禁、完整跨 GPU/浏览器/Windows D3D12/Android 矩阵、10M+ 跨机权威基准、更多视觉基线、随机 fuzz/属性测试与更多边界夹具组合。
- **文档站（本批）**：docsify 源与本地构建/校验已就绪；**未接入 `pages.yml` 对外部署**、未改 `packages/feng3d.com`（2020 快照）；对外部署与发布后验证留待授权（[文档站说明](virtual-mesh-docs-site.md)）。

## 发布流程（保持不发布）

1. **当前只到「发布就绪」**：`npm pack` 内容核对、临时目录安装 + esbuild 消费冒烟、`release:dry-run --include virtual-mesh` 打包校验通过（见 [发布说明](virtual-mesh-release.md) §2–§3）；**未执行 `npm publish`、未推 tag、未触发 `release.yml`、未部署 docs 站点**。
2. **授权后按清单执行**：[发布说明](virtual-mesh-release.md) §4（干净 master 检查 → `release:dry-run` 核对版本台账/tarball → tag/Release workflow 或授权单包 `--include` → 发布后检查/回滚）；发布前需维护者确认首发版本与许可/声明/`dist` 决策。
3. **文档站对外部署（另行授权）**：接入 `.github/workflows/pages.yml`（构建本 `docs-site/` 并组装到 Pages，例如站内子路径 `/docs-site/` 或经评审替换站点根）、合并后按公开 URL 复验首页/关键页/搜索/示例链接 200；本批不执行、不新增对外发布步骤（步骤草案见 [文档站说明](virtual-mesh-docs-site.md)）。

## 文档导航

- **使用入门**：[用户指南与文档索引](virtual-mesh-user-guide.md) · [迁移与回退](virtual-mesh-migration.md) · [发布说明](virtual-mesh-release.md) · [文档站说明](virtual-mesh-docs-site.md)
- **虚拟几何专项**：[运行时](virtual-mesh-runtime.md) · [流式加载与页缓存](virtual-mesh-streaming.md) · [编码与压缩 VGC1](virtual-mesh-codec.md) · [世界包与 PBR 贴图](virtual-mesh-world.md) · [画质进阶](virtual-mesh-quality.md) · [编辑器集成](virtual-mesh-editor.md) · [离线资产管线](virtual-mesh-offline-pipeline.md)
- **测试 / CI / 基准**：[测试与边缘覆盖](virtual-mesh-tests.md) · [CI 与发布流程](CI.md) · [虚拟几何 CI 矩阵](virtual-mesh-ci-matrix.md) · [基准与量化指标](virtual-mesh-benchmarks.md) · [基准阈值](virtual-mesh-benchmark-thresholds.md) · [同资产 1:1 对比](virtual-mesh-same-asset.md)
- **变更与架构**：[变更记录（changelog）](releases/virtual-mesh-changelog.md) · [架构规划 ARCHITECTURE_V2](ARCHITECTURE_V2.md) · [全仓文档中心](docs-center.md) · [M1 阶段报告](virtual-mesh-sprint-report.md) · [合规与许可现状](virtual-mesh-compliance.md) · [原型与 VM 复用映射](virtual-mesh-prototype.md)
