# 虚拟几何文档站（docsify 源，已授权并接入 Pages）

> 状态：**现行**（2026-12-22；M2 issue [#1064](https://github.com/feng3d-labs/feng3d/issues/1064) Phase C「负责人授权部署」）。**已授权且 `.github/workflows/pages.yml` 已接入 `/docs-site/`；PR 仅构建校验，合并 master 后由 Deploy pages 自动部署到 <https://feng3d-labs.github.io/feng3d/docs-site/>；Phase C 合并前 `/docs-site/` 仍 404；合并后现已上线 200（2026-12-22）；旧站 `/`、`/preview/`、`/dev/` 不替换；`@feng3d/virtual-mesh` 不发布 npm、不推 tag**。本文件说明 docsify 文档站源 `docs-site/` 的结构、单一来源同步规则、构建/本地预览/校验命令、验证结果、示例链接核对、部署与回滚（§7）。**npm 仍未 `npm publish`、未推 tag、未改许可文件/`dist` 决策**（2026-12-17 决定保持发布就绪；2026-12-22 仅授权文档站部署）。

- 关联 issue：[feng3d-labs/feng3d#1064](https://github.com/feng3d-labs/feng3d/issues/1064)（M2 milestone #11；**保持 OPEN**：AC-2 文档站部署/示例/文档覆盖已达成，AC-1 npm 发布待另行授权）
- 关联文档：[用户指南与文档索引](./virtual-mesh-user-guide.md)、[迁移与回退](./virtual-mesh-migration.md)、[发布说明](./virtual-mesh-release.md)、[变更记录](./releases/virtual-mesh-changelog.md)、[CI.md](./CI.md)（发布/Pages/预览）、[虚拟几何合规说明](./virtual-mesh-compliance.md)
- 基准：`origin/master`（含 M2 Phase A–F 与 #1107/#1108 通用场景导入；Phase F 合并 `451db4a61`）；本批分支 `feat/virtual-mesh-docs-site-deploy`（`Refs #1064`，不关闭 issue）
- 文档站源：`docs-site/`（[README](../docs-site/README.md) / [index.html](../docs-site/index.html) / [_sidebar.md](../docs-site/_sidebar.md) / [_navbar.md](../docs-site/_navbar.md) / [_coverpage.md](../docs-site/_coverpage.md)）；构建脚本 [scripts/build-docs-site.mjs](../scripts/build-docs-site.mjs)；校验脚本 [scripts/check-docs-site.mjs](../scripts/check-docs-site.mjs)

---

## 1. 目标、范围与非目标

| 项 | 内容 |
|---|---|
| 目标 | 基于仓库真实 `docs/` 建立**发布就绪**的 docsify 文档站源（`docs-site/`）与本地构建/校验能力：导航完整覆盖、搜索/深色主题/上一页下一页/页脚配置、示例链接指向有效公开地址、与仓库 `docs/` 单一来源避免手工复制漂移；本地静态 + headless 验证首页/关键页/搜索/主题/分页/0 console error；示例链接实测 200 |
| 范围 | ① `docs-site/` 站点外壳（`index.html`、`_sidebar.md`、`_navbar.md`、`_coverpage.md`、首页 `README.md`、`assets/docs-site.{js,css}`）；② `scripts/build-docs-site.mjs` 从仓库 `docs/` 单一来源同步 + 链接重写；③ `scripts/check-docs-site.mjs`（静态 / headless / `--online` / `--serve` / `--report-json` / `--screenshots`）；④ 文档内容同步：新首页与文档站说明、用户指南/迁移/发布/变更记录/文档中心索引更新，修正 Phase A 遗留的过时表述；⑤ CI 接入构建校验步骤（**只校验构建、不新增对外部署/发布**）；⑥ 截图/证据上传 `pr-screenshots` 与 Draft PR 正文 |
| 非目标（本批不做） | **不实际对外发布站点/不部署新站点/不修改或触发 Pages 对外发布步骤/不 `npm publish`/不推 tag/不触发 release workflow**；不改 `packages/feng3d.com`（2020 官网快照，上游同步目录）；不改运行时/渲染/测试逻辑与基线；不改许可文件/许可检查（按负责人 2026-12-16 非商用口径）；不改变 `dist`/源码发布策略决策；不把未授权的外部发布项写成已完成 |

---

## 2. 站点结构与单一来源

### 2.1 源目录 `docs-site/`（入库）

| 路径 | 作用 |
|---|---|
| `docs-site/index.html` | docsify 外壳与配置：`basePath: './docs'`、`loadSidebar`、`loadNavbar`、`coverpage`、`mergeNavbar`、`auto2top`、`noEmoji: true`（关闭已不可用的 GitHub emoji CDN，避免外部图片请求与 console error）、`search`（`paths: 'auto'`、`placeholder`、`noData`、`maxAge`、`depth: 2`）、浅色 `vue.css` + 深色 `dark.css` 两套主题、站点插件 `themeToggle` / `pageNav` / `footer` |
| `docs-site/_sidebar.md` | 侧边栏导航（40 链接）：首页/全仓文档中心；快速开始（首页快速开始、用户指南、迁移与回退、发布说明、文档站说明）；虚拟几何（用户指南、迁移、运行时、流式、编码、世界包、画质、编辑器、离线资产管线、WebGPU spike、基准、基准阈值、测试、同资产对比、阶段报告、合规、原型）；工程与发布（CI、CI 矩阵、发布说明、文档站、changelog、架构 ARCHITECTURE_V2、代码审查、定位、数据结构选型、基准基线）；示例（6 个 GitHub Pages 公开地址） |
| `docs-site/_navbar.md` | 顶部导航（7 链接）：首页、用户指南、迁移与回退、发布说明、文档站、示例（公开 Pages）、GitHub 仓库 |
| `docs-site/_coverpage.md` | 封面：项目名/标语/公开地址 `https://feng3d-labs.github.io/feng3d/docs-site/` 提示 + 快速开始、用户指南、迁移与回退、在线示例入口 |
| `docs-site/README.md` | 文档站首页源（构建输出为站点 `docs/README.md`）：快速开始（环境/安装/运行示例/文档站构建预览校验/测试命令）、在线示例 6 链接、当前已合并能力与示例（`VirtualMeshDemo` / `VirtualMeshMetricsDemo` / `VirtualMeshStreamingDemo` / `VirtualMeshWorldDemo` / 编辑器 / 文档站 / 工程化测试）、已知边界与 Phase C 剩余、发布流程（保持不发布）、文档导航 |
| `docs-site/assets/docs-site.js` | 站点插件：深色/浅色主题切换（localStorage 记忆 + `.docs-theme-toggle` 按钮）、上一页/下一页分页（按侧边栏顺序生成 `.docs-page-nav`）、页脚（公开地址 `/feng3d/docs-site/` + 单一来源 + 命令 + 示例入口） |
| `docs-site/assets/docs-site.css` | 站点补充样式：封面渐变/白色标题、封面顶部导航浅色文字、主题按钮、分页、页脚、深色主题适配、窄屏布局 |

### 2.2 构建产物（`tmp/docs-site-dist/`，不入库、不部署）

`node scripts/build-docs-site.mjs` 生成自包含静态站：

- `index.html` + `assets/` + `libs/`（**复用**仓库 `packages/feng3d.com/libs` 的 docsify / search 插件 / vue·dark 主题 / prismjs 组件，不在仓库复制第二份运行时）+ `.nojekyll`；构建时剥离两份主题 CSS 顶部的 Google Fonts `@import`（回退系统 sans-serif），使本地预览/headless 校验**完全自包含（外部网络请求 0）**；
- `docs/`：仓库 `docs/**` 全部页面与资产单一来源同步（当前 58 个源 Markdown 页面 → 产物 59 个页面，含站点首页 `README.md`；104 个非 Markdown 资产原样复制，如基准 CSV/JSON/SVG 与归档 GLSL 样本）；仓库 `docs/README.md`（全仓文档中心）同步为 `docs/docs-center.md`（把 `README.md` 让给站点首页）；
- docsify 特殊文件：`docs/README.md`（站点首页）、`docs/docs-center.md`、`docs/_sidebar.md`、`docs/_navbar.md`、`docs/_coverpage.md`；并为含 Markdown 的子目录（`releases/`、`migrations/`、`adr/`、`benchmarks/`、`archive/` 等）生成同一份 `_sidebar.md` / `_navbar.md` 副本，避免 docsify 在嵌套路由请求子目录侧边栏时出现 404 console error（产物内生成、源仍为 `docs-site/` 单一来源）；
- `site-manifest.json`：页面清单（route/title）、特殊文件、示例链接、生成器（不含时间戳，构建确定性）。

### 2.3 链接改写规则（`docs/` 单一来源 → docsify 路由）

docsify 的链接编译器按 **docs 根**解析，不会按当前页面目录解析嵌套页面的相对链接（实测 `sub/a.md` 在嵌套页会变成根路由）；因此构建脚本对同步后的 Markdown 做确定性改写（`docs/` 源文件保持仓库相对链接不变，继续受 `node scripts/check-docs-links.mjs` 门禁守护）：

| 源链接类型 | 产物中改写为 | 示例 |
|---|---|---|
| docs 树内 `.md`（含 `./`、`../`、嵌套目录） | docs 根相对路由（去掉 `./`/`../`，保留 `#anchor`/`?query`） | `./adr/README.md` 中 `../ARCHITECTURE_V2.md` → `ARCHITECTURE_V2.md`；`./README.md`（仓库 docs 文档中心）→ `docs-center.md` |
| docs 树内图片（相对当前页面） | 保留/归一化为相对当前页面的路径（docsify 图片按路由目录解析） | `./benchmarks/1060-codec-bench.svg` → `benchmarks/1060-codec-bench.svg` |
| 指向仓库根/其他包/脚本/`.github`/许可文件的链接 | GitHub 仓库 blob/tree URL（固定 `master`） | `../AGENTS.md` → `https://github.com/feng3d-labs/feng3d/blob/master/AGENTS.md`；`../../packages/math` → `.../tree/master/packages/math`；`../.github/workflows/ci.yml` → `.../blob/master/.github/workflows/ci.yml` |
| docs 树内非 `.md` 资产链接（benchmark CSV/JSON/SVG、归档 GLSL） | GitHub blob URL（不在 docsify 路由里伪造下载页；产物仍复制该资产供图片/直链） | `./benchmarks/1060-codec-bench.json` → `https://github.com/feng3d-labs/feng3d/blob/master/docs/benchmarks/1060-codec-bench.json` |
| docs 树内目录链接（`docs/migrations/` 等） | GitHub tree URL（docsify 不能列目录） | `./migrations/` → `https://github.com/feng3d-labs/feng3d/tree/master/docs/migrations` |
| 外部链接 / 协议相对 / 纯锚点 `#...` | 保持不变 | `https://feng3d-labs.github.io/feng3d/preview/...`、`#11-文档索引避免重复` |

本次构建实测：页面 59、站点专属 4、复制资产 104；链接重写 **632**、外链化 **279**（由脚本每次重新计算，不手写）。

> 为什么不在 `packages/feng3d.com/docs` 上直接改：`packages/feng3d.com` 是上游 `gitee.com/feng3d/feng3d.com` 2020 快照（其 README 的同步流程 `rsync --delete` 会覆盖手改内容），且对外站点变更需负责人授权；所以本批在仓库内建立独立 `docs-site/` 源并保持 `packages/feng3d.com` 原样，Phase C（2026-12-22 授权）已按 §7 接入 `pages.yml`（PR 仅构建校验，合并 master 后自动部署；Phase C 合并前 `/docs-site/` 仍 404；合并后现已上线 200（2026-12-22））。

---

## 3. 构建、本地预览与校验命令

所有命令均在仓库根执行（Node 22；`npm ci` 安装依赖；**不部署、不发布、不访问 npm 发布接口**）：

```bash
# 1) 构建到 tmp/docs-site-dist（tmp/ 已 gitignore，不入库）
node scripts/build-docs-site.mjs
# 可选自定义产物目录：node scripts/build-docs-site.mjs --out tmp/docs-site-dist

# 2) 离线静态校验（零浏览器/零网络，CI 的 virtual-mesh-e2e job 与本地均执行；耗时约 1 秒）
node scripts/check-docs-site.mjs

# 3) 本地静态 HTTP 服务 + headless 浏览器校验（首页/18 关键页/导航/搜索/深色主题/分页/0 console error）
node scripts/check-docs-site.mjs --browser

# 4) + 6 个 GitHub Pages 公开示例链接可达性核对（GET 记录 URL/状态/字节/耗时/时间，要求 200）
node scripts/check-docs-site.mjs --browser --online

# 5) 输出结构化报告与 headless 截图（证据/截图上传 pr-screenshots，本地产物不入库）
node scripts/check-docs-site.mjs --browser --online \
     --report-json tmp/docs-site-report.json --screenshots tmp/docs-site-screens

# 6) 本地预览（只监听 127.0.0.1；仅本地检查，不是对外验收链接）
node scripts/check-docs-site.mjs --serve --port 8080
# 或任意静态服务器指向产物：npx serve tmp/docs-site-dist
```

- 本地预览地址 `http://127.0.0.1:8080/`（或 `npx serve` 输出的本地端口）**仅本地验收，不是公开验收链接**；公开验收地址（示例页）见 §5，合并到 master 后由现有 Pages workflow 重建 `/preview/`。
- headless 浏览器：本地默认 Playwright 自带 Chromium；本机未安装自带浏览器时设置 `DOCS_SITE_BROWSER_CHANNEL=chrome` 使用桌面 Chrome（headless，无可见窗口/弹窗）；CI 的 `virtual-mesh-e2e` job 已安装 Playwright chromium，使用默认自带浏览器即可。
- `--serve` 只读本地产物，不写仓库、不部署；Ctrl+C 结束。

---

## 4. 校验项与运行结果（**Phase B 2026-12-17 历史快照，非当前；Phase C 当前验证见 §7.2/§7.4**，本机 Node v22.24.0 / Chrome 159.0.8154.60 headless）

### 4.1 离线静态校验（`node scripts/check-docs-site.mjs`，exit 0）

| 检查项 | 结果 |
|---|---|
| 必需产物文件（index/.nojekyll/home/文档中心/sidebar/navbar/cover/docsify/search/vue·dark 主题/站点 js·css） | **PASS** |
| docsify 配置（basePath/homepage/loadSidebar/loadNavbar/coverpage/noEmoji/search/深色主题/三插件/运行时/搜索插件/`.nojekyll`） | **PASS** |
| `docs/` 单一来源同步（源页面 **58** → 产物页面 **59**，必需页面 24 项齐全，manifest 页面数/标题/示例链接一致） | **PASS** |
| 站内 Markdown 链接/图片（**Phase B 历史数据**：**74** 个产物 Markdown 文件、内部链接 **866**、外部链接 **449**、图片 **1**；当前 Phase C 数据见 §7.2 与 pinned report；内部链接均为 docs 根相对且目标存在、无残留 `./`/`../`、无未外链化非 `.md` 站内链接） | **PASS（坏链 0）** |
| 导航覆盖（sidebar **40** / navbar **7** / cover **4** / home **48** 链接；覆盖快速开始、用户指南、迁移、流式、编码、世界、画质、编辑器、测试、CI、基准、发布说明、changelog、架构、文档站、示例链接；首页 6 个必需章节齐全） | **PASS** |
| 本机 D 盘绝对路径（docs/站点 html·js·css·json，排除 vendored libs） | **PASS（0 命中）** |

### 4.2 headless 浏览器校验（`--browser`，本地 127.0.0.1 静态服务，exit 0）

| 检查项 | 结果 |
|---|---|
| 首页封面（`.cover-main` 标题/链接） | **PASS**（标题 `feng3d 虚拟几何`；封面 4 链接） |
| 点击封面「快速开始」→ 首页内容 | **PASS**（标题 `feng3d 虚拟几何文档站（docsify 源）`） |
| 18 个关键页面渲染（首页、文档中心、用户指南、迁移、发布说明、文档站说明、流式、编码、世界、画质、编辑器、测试、CI、CI 矩阵、基准、基准阈值、changelog、架构） | **18/18 PASS**（标题与 manifest 一致；每页 `/docs/<route>.md` 均以 HTTP 200 取到） |
| 侧边栏链接数 / DOM 中 6 个公开示例链接 | **40** / **6/6** |
| 搜索（输入「虚拟几何」） | **PASS**（结果面板出现结果链接，记录前 8 条） |
| 深色主题切换（点击 `#docs-theme-toggle`） | **PASS**（`dark.css` enabled、`vue.css` disabled、`body.dark`） |
| 上一页/下一页分页（`.docs-page-nav`） | **PASS**（2 链接；点击「下一页」路由变化） |
| console error / pageerror / 失败请求（>=400 或 requestfailed）/ 外部网络请求（非本地 `127.0.0.1`） | **0 / 0 / 0 / 0**（文档站自包含；示例链接仅作为链接存在，headless 不访问外部页面） |
| headless 截图（1440×900 DPR=1，非背景像素占比/平均亮度） | **6 张**（见 §4.3） |

### 4.3 headless 截图（本地 preview 证据，PNG 上传 `pr-screenshots`，不入库）

| 文件 | 画面 | 尺寸 | 非背景像素占比 | 平均亮度 |
|---|---|---|---:|---:|
| `docs-01-cover.png` | 文档站封面页（深色渐变 + 标识 + 4 入口按钮 + 顶部导航） | 1440×900 | 96.43% | 53.84 |
| `docs-02-home.png` | 首页内容（侧边栏 + 快速开始/安装/示例命令 + 搜索框） | 1440×900 | 6.25% | 247.84 |
| `docs-03-user-guide.png` | 用户指南页（导航/正文/页脚渲染） | 1440×900 | 9.26% | 245.30 |
| `docs-04-release.png` | 发布说明页（Phase A 发布就绪/发布清单，当前为未发布会话） | 1440×900 | 10.09% | 244.31 |
| `docs-05-search.png` | 搜索「虚拟几何」结果面板（结果链接列表） | 1440×900 | 6.97% | 245.89 |
| `docs-06-home-dark.png` | 深色主题首页（dark.css + 主题按钮切换态） | 1440×900 | 37.93% | 60.03 |

> 截图证据存放于 `pr-screenshots` 分支 `1064b/` 目录（commit-pinned raw 链接嵌入 PR 正文），**不提交进源码分支**（AGENTS.md §18.2）；本地截图在 `tmp/docs-site-screens/` 仅用于生成与核对。

---

## 5. 示例链接与链接可达性核对

### 5.1 文档站指向的公开示例地址（主站 GitHub Pages）

| 入口 | URL | 本次实测（2026-12-17T10:35:39Z UTC，Node 22 fetch GET） |
|---|---|---|
| 预览验收入口 | <https://feng3d-labs.github.io/feng3d/preview/> | **200**（1,329 B） |
| `VirtualMeshDemo` | <https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshDemo.html> | **200**（6,316 B） |
| `VirtualMeshMetricsDemo` | <https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshMetricsDemo.html> | **200**（5,906 B） |
| `VirtualMeshStreamingDemo` | <https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshStreamingDemo.html> | **200**（5,968 B） |
| `VirtualMeshWorldDemo` | <https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshWorldDemo.html> | **200**（5,407 B） |
| 编辑器只读预览 | <https://feng3d-labs.github.io/feng3d/preview/editor/> | **200**（2,390 B） |

- 以上 6 个地址同时出现在首页示例表、侧边栏「示例（GitHub Pages 公开）」与 `site-manifest.json`，并由 `--online` 校验返回 200（不一致即失败）；`_navbar.md` 指向预览验收入口。
- **本地预览示例地址**（`http://127.0.0.1:8080/` 等）**仅本地验收、不是公开验收链接**，不写入首页/导航作为对外示例；公开验收使用上表 GitHub Pages 地址。
- 门户文档站已授权并接入 `pages.yml`（2026-12-22，§7）：PR 仅构建校验，合并 master 后自动部署到 <https://feng3d-labs.github.io/feng3d/docs-site/>；Phase C 合并前 `/docs-site/` 仍 404；合并后现已上线 200（2026-12-22）；旧站 `packages/feng3d.com`、`/preview/`、`/dev/` 保持不变（旧站仍为上游快照）；公开 URL 复验记录见合并后 PR 与 issue #1064 评论。

### 5.2 文档站/文档内部链接

- 站内改写后链接由静态校验逐条解析（**Phase B 2026-12-17 历史数据**：74 文件 / 866 内部链接 / 449 外部链接 / 图片 1，坏链 0；**当前 Phase C 数据见 §7.2 与 pinned report**）；`docs/` 源相对链接仍由 `node scripts/check-docs-links.mjs` 门禁检查（本批新增 `docs-site` 加入 `check-docs-links` 的 `SKIP_PATHS`——docsify 根相对路径由 `check-docs-site.mjs` 在产物上校验）。
- 代码内文档路径由 `node scripts/check-doc-refs-in-code.mjs` 守护（本批脚本引用的 `docs/` 路径均真实存在）。

---

## 6. 测试、门禁与 CI 接入

### 6.1 本批新增/修改的门禁与脚本

| 文件 | 作用 |
|---|---|
| `scripts/build-docs-site.mjs` | 构建文档站（同步 `docs/` + 重写链接 + 复用 docsify 运行时并剥离外部字体 import + manifest），零网络/零部署 |
| `scripts/check-docs-site.mjs` | 静态校验（CI `virtual-mesh-e2e` job 执行）/ `--browser`（本地/CI headless）/ `--online`（示例链接 200）/ `--serve`（本地预览）/ `--report-json` / `--screenshots` |
| `docs-site/**` | docsify 站点外壳与站点专属页面（见 §2） |
| `.github/workflows/ci.yml` | `virtual-mesh-e2e` job 在 Playwright chromium 安装后新增一步 `node scripts/check-docs-site.mjs && node scripts/check-docs-site.mjs --browser`（Phase B 当时静态 + 本地 headless；复用该 job 已安装的 chromium，不访问外部示例链接、不部署/不发布；Phase B 当时 `pages.yml` 未改，**Phase C 已接入 `pages.yml` 见 §7.2**） |
| `scripts/check-docs-links.mjs` | `SKIP_PATHS` 增加 `docs-site`（docsify 根相对路由由 `check-docs-site.mjs` 校验），仓库 `docs/` 门禁口径不变 |
| `scripts/check-duplicate-implementations.mjs` | `ALLOWED_ROOT_DIRS` 登记 `docs-site`（含理由：静态文档站源，不参与 npm 发布/运行时构建，产物在 `tmp/docs-site-dist` 且由 `check-docs-site.mjs` 校验），避免「孤儿源码目录」误判 |

- **Phase C（2026-12-22 授权部署）修改** `.github/workflows/pages.yml`：`pull_request.paths` 增加 `docs-site/**`、`docs/**`、`scripts/build-docs-site.mjs`、`scripts/check-docs-site.mjs`；组装步骤新增 `node scripts/check-docs-site.mjs` 并复制 `tmp/docs-site-dist` 到 `_site/docs-site/`；`/preview/` 入口页新增文档站链接；PR 仍只构建校验不部署（§7.2）。
- 不修改运行时/渲染/测试/覆盖率基线/许可文件/`package.json` 依赖与发布字段。

### 6.2 本地验证命令与结果（2026-12-17）

```bash
node scripts/check-docs-site.mjs                              # PASS（静态；exit 0）
node scripts/check-docs-site.mjs --browser --online           # PASS（静态 + headless 18/18 + 示例链接 6/6 200；exit 0）
npx vitest run packages/virtual-mesh                          # 36 文件（33 passed / 3 skipped 基准）/ 254 条（251 passed + 3 skipped）
node scripts/check-docs-links.mjs                             # 仓库相对链接门禁（含本批新增/修改文档）
node scripts/check-doc-refs-in-code.mjs                       # 代码内文档路径
node scripts/check-license-compliance.mjs                     # 许可门禁（未改动）
npm run lint:ci && npm run lint:examples && npm run types:packages
```

> 测试计数以本机实测记录（2026-12-17；`npx vitest run packages/virtual-mesh` 36 文件 / 251 passed + 3 skipped，3 个默认 skip 基准 spec）；CI 结果以 PR 最新 head 的 run 为准（见 PR 正文）。

---

## 7. 发布流程（Phase C：已授权并接入 `pages.yml`，合并 master 后部署；npm 仍未发布）

### 7.1 当前状态

- `@feng3d/virtual-mesh` 仓库版本 `0.1.0`，**从未发布 npm**、**未推 tag**、**未触发 release workflow**；发布就绪验证见 [发布说明](./virtual-mesh-release.md) §2–§4。负责人 2026-12-17 决定暂不发布 npm、保持发布就绪；**2026-12-22 对 #1064 授权「部署」**（文档站部署，见下），npm 发布/版本与发布包许可/`dist` 决策仍待另行授权与维护者决策。
- **文档站已授权且 `pages.yml` 已接入（2026-12-22）**：`.github/workflows/pages.yml` 在 master 推送 / `workflow_dispatch` 时执行 `node scripts/check-docs-site.mjs`（构建 `docs-site/` + `docs/` 到 `tmp/docs-site-dist` 并静态校验）→ 复制到 `_site/docs-site/` → 与正式站（`packages/feng3d.com` 站点根）、`/preview/`、`/dev/` 一起由 Deploy pages 部署；**PR 仅构建校验、不部署**。**合并 master 后自动部署到 <https://feng3d-labs.github.io/feng3d/docs-site/>；Phase C 合并前 `/docs-site/` 仍 404；合并后现已上线 200（2026-12-22）**。**不替换** `packages/feng3d.com` 旧站、`/preview/`、`/dev/`；npm 不发布、不推 tag。
- 不改许可文件/第三方声明、不改发布包 `files`/`dist` 决策（按负责人 2026-12-16 非商用口径）。
- issue **#1064 保持 OPEN**：AC-2 的 Phase C 实现/本地与 PR 构建验证已达成，公开 URL 复验待合并后记录在 PR/issue #1064；AC-1 npm 发布未获授权（保持发布就绪、待另行授权）；不虚报全部 AC 达成。

### 7.2 部署配置与变更（本批）

- `.github/workflows/pages.yml`：`on.pull_request.paths` 增加 `docs-site/**`、`docs/**`、`scripts/build-docs-site.mjs`、`scripts/check-docs-site.mjs`；组装步骤新增 `node scripts/check-docs-site.mjs` → 校验 `tmp/docs-site-dist/index.html` 与 `tmp/docs-site-dist/docs` 目录存在（workflow 使用 `[ -d tmp/docs-site-dist/docs ]`；首页 `docs/README.md` 由 `check-docs-site` 校验）→ `mkdir -p _site/docs-site && cp -a tmp/docs-site-dist/. _site/docs-site/ && touch _site/docs-site/.nojekyll`；`/preview/` 入口页新增「虚拟几何文档站」链接（`../docs-site/`）；`du -sh` 体积统计包含 `_site/docs-site`；YAML 顶部注释同步说明四块内容。
- `docs-site/`：封面/页脚/导航去掉「未对外发布」表述并指向 `/docs-site/` 公开地址（合并后生效）；首页 `docs-site/README.md` 更新为 Phase F 当前口径（能力/示例/边界/发布流程/链接/计数）。
- 本地验证（2026-12-22，Node v22.24.0 / Chrome 159 headless）：`node scripts/check-docs-site.mjs --browser --online` 通过（静态：产物/配置/单一来源 60→61 页/站内 Markdown 链接 913 条（76 文件/466 外部链接/图片 1，坏链 0）/导航覆盖；headless：18/18 页面、搜索、深色主题、分页、0 console/page/failed/外部请求；6/6 公开示例链接 200）；`/docs-site/` 子路径模拟（`_site` 根 + `docs-site/` 子目录）headless 通过：标题/封面公开 URL/首页/流式页 Phase F 内容/页脚、43 个 `/docs-site/` 前缀请求、0 error。最新一次完整验证（含 gitHead/workingTreeDirty）见 PR pinned report。
- 线上复验（合并 master 后执行，结果记录在 PR 与 issue #1064 评论）：`https://feng3d-labs.github.io/feng3d/docs-site/` 首页/封面/关键页/搜索/深色主题/分页 200 且 0 error；`/docs-site/docs/README.md`、`/docs-site/libs/...`、`/docs-site/assets/...` 200；旧站 `/`、`/preview/`、`/preview/engine/...` 200 且 `/preview/` 出现文档站链接；`.vgc`/`.vwp1` Range `bytes=0-255` 仍为 206；`/docs-site/` 产物无本机绝对路径。

### 7.3 回滚（部署后如需撤销）

1. **快速回滚（仅撤文档站，不影响旧站/示例）**：revert 接入 `pages.yml` 的 commit（或从 `pages.yml` 移除 docs-site 构建/复制块）→ 合并 master；Pages 自动重部署后 `/docs-site/` 404，旧站 `/`、`/preview/`、`/dev/` 保持原状。
2. **整站回滚（Pages 部署异常）**：在 Actions 对上一个成功的 `Deploy pages` run 重新运行（re-run all jobs），或在仓库 Pages 历史部署中选择上一个成功部署；由于本批只增加 `/docs-site/` 子路径、不改 `packages/feng3d.com` 与 `/preview/` 构建逻辑，整站回滚非必需（快速回滚足够）。
3. **内容回滚**：仅在 `docs-site/`/`docs/` 的文档 commit 上 revert 即可，构建脚本与 `pages.yml` 无需回退；`docs/` 为单一来源，sidebar/导航会随构建重新校验。
4. **验证回滚完成**：`/docs-site/` 返回 404（若快速回滚）且 `/`、`/preview/`、示例页 200、Range 206 不变；合并前 PR 上 `Deploy pages` 仅构建（不部署），不会影响线上。

### 7.4 #1064 AC 状态与证据（Phase C，2026-12-22）

| AC（issue #1064 正文） | 状态 | 证据 | 未闭合 / 待授权 |
|---|---|---|---|
| AC-1 包可安装、可发布（或已发布到 npm），版本与变更记录清晰；发布包包含许可/第三方声明 | **部分达成 / 未闭合（发布就绪、未发布 npm）** | Phase A 已核对 `npm pack` 44 文件 / 165,162 B、临时安装 + 183 导出冒烟、`release:dry-run` 打包校验通过；[发布说明](./virtual-mesh-release.md) §2–§4 与 [变更记录](./releases/virtual-mesh-changelog.md) 完整 | **未实际 `npm publish`/未推 tag**（负责人 2026-12-17 决定暂不发布；2026-12-22 仅授权部署）；发布包许可/第三方声明与 `dist` 决策待维护者决定（本批未改） |
| AC-2 示例站点可访问且演示稳定；文档覆盖接入/构建/限制/回退 | **实现/本地与 PR 构建验证达成；公开 URL 复验待合并后闭合**（示例站点已可访问 + 文档覆盖；文档站已接入 `pages.yml`，合并 master 后自动部署） | 6 个公开示例 + 文档站 `/docs-site/`（`pages.yml` 子路径；<https://feng3d-labs.github.io/feng3d/docs-site/>，**Phase C 合并前 404；合并后现已上线 200（2026-12-22）**）；本地 `check-docs-site` 静态 + headless + online 通过 + 子路径模拟通过；合并后公开复验记录在 issue #1064/PR；文档覆盖用户/迁移/发布/流式/编码/世界/画质/编辑器/测试/CI/基准 | 文档站后续内容维护随 `docs/` 同步；旧站 `packages/feng3d.com` 仍为上游快照（按设计不替换） |
| AC-3 回退路径有验证与说明 | **达成** | [迁移与回退说明](./virtual-mesh-migration.md)（扫描/回退矩阵/复跑）+ [用户指南](./virtual-mesh-user-guide.md) §9–§10 + 文档站导航可达 + §7.3 部署回滚步骤；运行时回退单测/验收保持通过 | 真机 Android/跨平台全矩阵仍归 #1063/#1065（本批不虚报） |

---

## 8. 与现状 / VM 参考对照及口径说明

| 维度 | 现状 / webgpu-virtual-mesh（VM，仅参考） | feng3d 本批（#1064 Phase B） | 口径差异 / 不混用 |
|---|---|---|---|
| 官方文档站 | `packages/feng3d.com` 是 2020 docsify 快照（`/` 站点根，保持不变）；VM：README/ARCHITECTURE/report，无用户/迁移/发布文档站 | 仓库内 `docs-site/` docsify 源（基于 `docs/` 单一来源同步）+ 构建/静态/headless/示例链接校验；**2026-12-22 已授权并接入 `pages.yml`**（PR 仅构建校验，合并 master 后自动部署到 `/docs-site/` <https://feng3d-labs.github.io/feng3d/docs-site/>；Phase C 合并前 `/docs-site/` 仍 404；合并后现已上线 200（2026-12-22）），不替换旧站、`/preview/`、`/dev/` | VM 无公开文档站机制，**不可拿 VM 有无文档站作为本项目 AC 证据或反例**；本批验证 feng3d 文档站源、本地校验与 Pages 子路径部署 |
| 文档内容 | 仓库 `docs/` 57 篇（本批新增文档站说明后 58 篇）+ 用户指南/迁移/发布/变更记录（Phase A） | 更新首页与文档站说明、修正迁移/发布/用户指南中 Phase A 遗留过时表述（Phase B/C 已合并能力与示例、Phase C 剩余）、文档中心/根 README/changelog 索引 | 文档内容为本仓自研，不复制 VM 文档；不把本批文档站规模/页面数与 VM 文档数量混用 |
| 示例链接 | 主站 `/preview/` 6 个入口（Demo/Metrics/Streaming/World/editor/预览验收）+ PR 预览站 | 文档站首页/导航/示例表指向同一批公开 Pages 地址，`--online` 实测 6/6 200；文档站自身部署于 `/docs-site/`；首页示例表并补充 `VirtualMeshImportDemo`（Phase 1 通用场景导入） | 公开验收使用 GitHub Pages 地址；本地 `127.0.0.1` 预览不计入验收链接 |
| 发布/站点部署 | VM 原型仓 `private`、无 npm/tag/站点发布；主站 Pages 托管旧站 + `/preview/` | **2026-12-22 授权并接入 `pages.yml`**（PR 仅构建校验，合并 master 后自动部署到 `/docs-site/`；Phase C 合并前 `/docs-site/` 仍 404；合并后现已上线 200（2026-12-22）；不替换旧站、`/preview/`、`/dev/`）；npm 仍保持发布就绪：不 `npm publish`、不推 tag、不改 `packages/feng3d.com`；部署/回滚见 §7 | VM 无发布流程的事实不等于 feng3d 无需发布就绪；npm 口径与 Phase A [发布说明](./virtual-mesh-release.md) §7 一致 |

---

## 9. 风险 → 后续映射

| 风险 / 待决项 | 影响 | 后续 / 责任 |
|---|---|---|
| 文档站已接入 `pages.yml`（合并 master 后部署）后的回归/回滚 | `/docs-site/` 部署异常或旧站/`/preview/` 受影响 | `pages.yml` 构建失败即不覆盖线上；快速回滚仅 revert `pages.yml` 文档站块（旧站/`/preview/` 不受影响）或重跑上一个成功 Pages 部署；合并后按 §7.2 复验公开 URL 与 Range 206（§7.3） |
| 文档站内容漂移 | `docs/` 更新后导航/页面缺失或站内坏链 | CI `virtual-mesh-e2e` job 执行 `node scripts/check-docs-site.mjs` 静态校验（必需页面/导航覆盖/站内链接/示例链接/manifest 同步）+ `--browser` headless 校验（同一步）；`docs-site/_sidebar.md` 与 `docs/` 变更同 PR 维护 |
| docsify 运行时来自 `packages/feng3d.com/libs` | 若上游快照目录同步/清理影响 libs，文档站构建缺依赖 | 构建脚本显式校验 `packages/feng3d.com/libs` 存在；`docs-site` 文档记录来源与升级方式（或授权部署时改为独立版本化运行时） |
| 外部示例链接变更/不可达 | 文档站示例链接失效（跨仓库/Pages 改名） | `--online` 本地/发布核对表实测 200；合并到 master 后 Pages 重建复验；外部链接不阻塞离线 CI（静态校验只查 URL 格式与必备清单） |
| 本地 headless 依赖桌面 Chrome/Playwright | 无 Playwright 浏览器时无法跑 `--browser` | 静态 + headless 同放已有 Playwright 的 `virtual-mesh-e2e` job（自带 chromium）；本地未装自带浏览器时 `DOCS_SITE_BROWSER_CHANNEL=chrome` 使用桌面 Chrome 兜底 |
| 发布授权 / npm / 许可 / dist 决策 | AC-1 未闭合；用户暂不能 `npm i @feng3d/virtual-mesh` | 按负责人 2026-12-17 决定保持发布就绪；授权后按 [发布说明](./virtual-mesh-release.md) §4 执行；许可/第三方声明与 `dist` 由维护者决定（本批未新增/未改） |
| 旧站快照与文档站切换方式 | 未来替换站点根会影响 `packages/feng3d.com` 既有页面/链接 | 授权部署前评审采用 `/docs-site/` 子路径或替换站点根；保留旧站链接兼容与 Range 206 回归（`.vgm`/`.vgc`/`.vwp1`） |

---

## 10. 相关文档与依据

- 文档站首页/导航源：[docs-site/README.md](../docs-site/README.md)、[docs-site/_sidebar.md](../docs-site/_sidebar.md)、[docs-site/_navbar.md](../docs-site/_navbar.md)、[docs-site/_coverpage.md](../docs-site/_coverpage.md)
- 构建/校验脚本：[scripts/build-docs-site.mjs](../scripts/build-docs-site.mjs)、[scripts/check-docs-site.mjs](../scripts/check-docs-site.mjs)
- 使用与迁移：[virtual-mesh-user-guide.md](./virtual-mesh-user-guide.md)、[virtual-mesh-migration.md](./virtual-mesh-migration.md)、[virtual-mesh-release.md](./virtual-mesh-release.md)、[releases/virtual-mesh-changelog.md](./releases/virtual-mesh-changelog.md)
- CI/发布/Pages：[CI.md](./CI.md) §3–§5/§8、[AGENTS.md](../AGENTS.md) §16/§18、[.github/workflows/ci.yml](../.github/workflows/ci.yml)、[.github/workflows/pages.yml](../.github/workflows/pages.yml)
- 旧站快照说明：[packages/feng3d.com/README.md](../packages/feng3d.com/README.md)
