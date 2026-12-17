# #1064 Phase B 文档站证据（docsify 源构建/本地 headless/示例链接核对）

- 任务：feng3d M2 #1064 Phase B「官方文档站（docsify）内容与配置就绪、导航/搜索/示例/迁移/发布说明整合、本地构建与校验；发布就绪但不实际对外发布」
- 关联 issue：[feng3d-labs/feng3d#1064](https://github.com/feng3d-labs/feng3d/issues/1064)（**保持 OPEN**；不关闭）
- 交付 PR：Draft，`Refs #1064`（不关闭）；分支 `feat/virtual-mesh-m2p4-docs-site`；base `master = adecce56e`
- **证据绑定源码 commit**：`531c83944357e163912f79664ebed5c76e23e532`（工作树干净，证据生成于该提交）
- 环境：Windows 10 Pro（build 19045.6456）· Node v22.24.0 · Chrome 159.0.8154.60 headless（Playwright `channel: 'chrome'`，`DOCS_SITE_BROWSER_CHANNEL=chrome`）· 视口 1440×900 DPR=1 · 本地静态服务 `127.0.0.1` 随机端口（不对外）
- 命令：

```bash
# 静态校验（离线、无浏览器/无网络）
node scripts/check-docs-site.mjs
# 本地静态 HTTP 服务 + headless 浏览器校验 + 6 个 GitHub Pages 公开示例链接可达性 + 报告 + 截图
DOCS_SITE_BROWSER_CHANNEL=chrome node scripts/check-docs-site.mjs --browser --online \
  --report-json tmp/docs-site-report.json --screenshots tmp/docs-site-screens
```

> 说明：本证据生成于本机 `127.0.0.1` 本地预览（**本地 preview 地址不是公开验收链接**）；本批**不部署、不发布文档站**（官方 Pages 未接入 `docs-site/`，`packages/feng3d.com` 2020 快照与 `pages.yml` 未改）。公开验收地址为 §2 中 GitHub Pages `/preview/` 示例地址。

## 1. 校验结果摘要（`report.json` 为完整结构化结果）

- 离线静态：**PASS**（必需产物/配置/docs 单一来源/manifest/站内链接/导航覆盖/首页章节/示例链接格式/本机 D 盘路径 0）
  - 页面：源页面 58 → 产物 59 页（含站点首页 `README.md`；仓库 `docs/README.md` 输出为 `docs-center.md`）；站点专属 4；复制资产 104；链接重写 632、外链化 279
  - 产物 Markdown 74 个（59 页 + 根/子目录 docsify 特殊文件 15）；内部链接 866、外部链接 449、图片 1；坏链 **0**
  - 导航：sidebar 40 / navbar 7 / cover 4 / home 48 链接；覆盖快速开始、用户指南、迁移、流式、编码、世界、画质、编辑器、测试、CI、CI 矩阵、基准、基准阈值、发布说明、文档站、changelog、架构、示例链接
  - 本机 D 盘绝对路径：0 命中
- headless 本地预览：**PASS**
  - 封面 + 点击「快速开始」进入首页：PASS（标题 `feng3d 虚拟几何文档站（docsify 源）`）
  - 18 个关键页面渲染：**18/18**（首页、文档中心、用户指南、迁移、发布说明、文档站说明、流式、编码、世界、画质、编辑器、测试、CI、CI 矩阵、基准、基准阈值、changelog、架构；每页 `/docs/<route>.md` 均 HTTP 200）
  - 侧边栏链接 40；DOM 中 6/6 公开示例链接存在
  - 搜索（输入「虚拟几何」）：PASS（结果面板返回结果链接 8 条）
  - 深色主题切换（`#docs-theme-toggle`）：PASS（`dark.css` enabled / `vue.css` disabled / `body.dark`）
  - 上一页 / 下一页分页（`.docs-page-nav`）：PASS（2 链接；点击下一页路由变化）
  - console error / pageerror / 失败请求（>=400 或 requestfailed）/ 外部网络请求：**0 / 0 / 0 / 0**（文档站自包含：构建时剥离主题 CSS 的 Google Fonts `@import`；不打开外部示例页面）
- 示例链接可达性（`--online`，Node 22 fetch GET）：**6/6 HTTP 200**（详见 `report.json` 的 `online.results`）

## 2. 示例链接可达性核对（2026-12-17T10:36:20Z UTC，GET）

| URL | 状态 | 字节 | 耗时 |
|---|---|---:|---:|
| https://feng3d-labs.github.io/feng3d/preview/ | 200 | 1,329 | 78 ms |
| https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshDemo.html | 200 | 6,316 | 22 ms |
| https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshMetricsDemo.html | 200 | 5,906 | 22 ms |
| https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshStreamingDemo.html | 200 | 5,968 | 20 ms |
| https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshWorldDemo.html | 200 | 5,407 | 19 ms |
| https://feng3d-labs.github.io/feng3d/preview/editor/ | 200 | 2,390 | 19 ms |

> 这些 URL 是文档站首页示例表、侧边栏「示例（GitHub Pages 公开）」与 `site-manifest.json` 指向的公开地址；本批未改示例与外部站点，合并后由现有 `pages.yml` 重建 `/preview/`。

## 3. headless 截图（1440×900 DPR=1，本地 preview 证据）

| 文件 | 用途/画面 | 尺寸 | 非背景像素占比 | 平均亮度 |
|---|---|---|---:|---:|
| `screens/docs-01-cover.png` | 文档站封面页（深色渐变 + 标题/标语 + 4 入口按钮 + 顶部导航） | 1440×900 | 96.43% | 53.84 |
| `screens/docs-02-home.png` | 首页内容（侧边栏 + 快速开始/安装示例/本地构建校验命令 + 搜索框） | 1440×900 | 6.25% | 247.84 |
| `screens/docs-03-user-guide.png` | 用户指南页（导航/正文/页脚渲染） | 1440×900 | 9.26% | 245.30 |
| `screens/docs-04-release.png` | 发布说明页（Phase A + Phase B 发布就绪/未实际发布） | 1440×900 | 10.09% | 244.31 |
| `screens/docs-05-search.png` | 搜索「虚拟几何」结果面板（结果链接列表） | 1440×900 | 6.97% | 245.89 |
| `screens/docs-06-home-dark.png` | 深色主题首页（dark.css + 主题切换按钮） | 1440×900 | 37.93% | 60.03 |

- 生成方式：Playwright headless Chrome（无可见窗口/弹窗），`page.screenshot({ fullPage: false })`；非背景像素占比/平均亮度由 `scripts/check-docs-site.mjs` 用 `pngjs` 计算（以左上角像素为背景、通道差 >12 记为非背景）。
- 以上截图与 `report.json` 仅作为本 PR 证据存放在 `pr-screenshots` 分支 `1064b/`，**不入库源码分支**（AGENTS.md §18.2）。

## 4. 文件清单

- `report.json`：完整结构化校验报告（静态 / headless / 在线示例链接 / 截图统计）
- `screens/docs-01-cover.png` … `screens/docs-06-home-dark.png`：6 张 1440×900 截图
- `README.md`：本说明
