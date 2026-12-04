# feng3d.com 站点源码（packages/feng3d.com）

http://feng3d.com 的**静态站点快照**，由 [gitee.com/feng3d/feng3d.com](https://gitee.com/feng3d/feng3d.com) 导入，
作为本仓的一个普通目录一并管理（非 submodule，主仓直接追踪）。
它 **不是 npm 包**：`"private": true`，不构建、不做类型检查、不发布到 npm，只用于 GitHub Pages 发布（见下）。

## 内容

| 路径 | 说明 |
|---|---|
| `index.html` | docsify 外壳：`basePath: 'docs'`、主题、搜索、页脚/编辑链接插件、站点版本号 |
| `_config.yml` | GitHub Pages（Jekyll）配置：`include: [_coverpage.md,_sidebar.md,_images,_media]` |
| `docs/` | 文档源：`_sidebar.md` / `_coverpage.md` / README 与各章节 markdown、`_images/`、`_media/` 示例工程 |
| `libs/` | docsify / prismjs 运行时依赖（`libs/docsify/lib/` 被根 .gitignore 的 `lib/` 规则误伤，已在根 .gitignore 加例外） |
| `api/` / `editor/` / `examples/` / `feng3d/` / `feng3d_demo_vehicle/` | 2020 年的构建产物与引擎源码副本（见下「来源与范围」） |
| `contribution.*` / `favicon.*` / `wikipedia.md` | 站点静态素材 |

## 来源与范围

- 来源：`https://gitee.com/feng3d/feng3d.com`，`master` @ `b4d84bc`（2020-09-16）。
- 导入**整站**内容（1489 个文件 / 约 135 MB），保留上游的 `api/`（Typedoc 440 个文件）、`editor/`（760 个，其中 281 个 `node_modules` 未导入）、`examples/`（129 个）、`feng3d/`（288 个）与 `feng3d_demo_vehicle/`（5 个）。
- 其中 `api/editor/examples` 是**2020 年的构建产物**，`feng3d/` 是 2020 年的引擎源码副本；它们让站点可以直接静态部署，但**不是本仓引擎的源码**。
- 导入时只排除了 `.git` 与 `editor/node_modules`（4.6 MB，上游误提交的依赖）。

## 版本号

- **唯一来源**：本目录 `package.json` 的 `version`。
- `index.html` 里有 `<meta name="feng3d.com-version" content="0.1.0">`，页面页脚据此显示 `vX.Y.Z`；
  发布时 workflow 会用 `package.json` 的版本覆盖这个 meta，**不要在发版时手改 `index.html`**。
- 升级版本号 = 修改 `package.json` 的 `version` 并提交；这是 Pages 发布的唯一触发条件。

## Pages 发布（`.github/workflows/pages.yml`）

| 分支 | 发布到 | 说明 |
|---|---|---|
| `main`（仓库尚无时回退 `master`） | 站点根 | 正式站 |
| `dev` | 站点 `/dev/` 子路径 | dev 预览站；分支不存在时只发正式站 |

- **版本号门禁**：与推送前的 `package.json` 版本相同则**不部署**（该 push 只跑检查）；版本号变化才发布。
  `workflow_dispatch` 手动触发时忽略该门禁、强制发布。
- **整体部署**：任一侧版本变化都会重新组装「正式站（main/master 当前内容）+ `/dev/` 预览（dev 当前内容）」，
  所以一次 dev 发布不会把正式站覆盖成 dev 内容。
- **安全阀**：正式分支缺少 `index.html` 时直接失败，拒绝用空站点覆盖线上 Pages。
- **前置条件**：仓库 Settings → Pages → Source 选「GitHub Actions」（本仓已配置 `build_type: workflow`）。
- 部署历史在 Actions 的 `github-pages` environment 里；每次发布会在 job summary 里记录版本号与触发的分支。

## 本地预览

任意静态服务器指向本目录即可（docsify 通过相对路径加载 `docs/`）：

```bash
npx serve packages/feng3d.com
# 或
python -m http.server 8080 -d packages/feng3d.com
```

本地看到的页脚版本号来自 `index.html` 的 meta（默认 `0.1.0`）；发布环境以 `package.json` 为准。

## 同步上游

```bash
git clone --depth 1 https://gitee.com/feng3d/feng3d.com.git /tmp/feng3d.com
rsync -a --delete \
  --exclude '.git' --exclude 'editor/node_modules' \
  /tmp/feng3d.com/ packages/feng3d.com/
```

同步后检查 `git status`，按需提交；**版本号变化**才需要发版。

## 与线上站点的差异（2026-12 核对）

逐文件比对 `http://feng3d.com` 与上游 `master@b4d84bc` 后确认：

- 站点主体（`index.html`、`docs/`、`libs/` 等）与上游仓库**内容一致**，仅换行不同（上游仓库是 CRLF，OSS 上是 LF）。
- `/api/` 在上游仓库里有、**线上已不存在**（侧边栏「API」链接当前 404）。
- `/feng3d/` 在上游仓库里是 2020 版引擎源码副本，**线上已被 2025-02 的新版示例站 + 新版 Typedoc 文档替换**；
  本目录保留的是上游 2020 版，发布后 `/feng3d/` 会回到 2020 版——如需 2025 版，应由引擎主仓构建后覆盖。

## 工具链排除（为什么这个目录不参与本仓门禁）

| 门禁 | 排除位置 |
|---|---|
| eslint | 根 `eslint.config.js` 的 `ignores: 'packages/feng3d.com/**'` |
| R2（模块级 `new` / 副作用） | `scripts/r2-module-scope.mjs` 的 `SKIP_DIRS` 增加 `feng3d.com` |
| R3（纯数据声明式） | `scripts/check-imperative-construction.mjs` 的 `SKIP_DIRS` 增加 `feng3d.com` |
| R5（effect 清单） | `scripts/check-effect-inventory.mjs` 跳过 `feng3d.com` |
| R1（依赖方向 / 包分层） | `scripts/check-layer-direction.mjs` 的 `NON_ENGINE_DIRS` |
| 文档相对链接 | `scripts/check-docs-links.mjs` 的 `SKIP_PATHS`（文档链接是 docsify 路由，不是仓库相对路径） |

理由：`docs/_media/` 下是 egret / layabox 示例工程源码，`feng3d/src` 是 2020 版引擎副本——它们不属本仓的源码规范范围。
`npm run build:packages` / `types:packages` 按「有对应脚本才跑」自动跳过本目录；`release:dry-run` 因 `"private": true` 跳过。
