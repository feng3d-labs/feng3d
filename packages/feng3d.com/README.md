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
- 升级版本号 = 修改 `package.json` 的 `version` 并提交；它决定页脚显示的版本，
  但**不再是** Pages 的部署触发条件（现在每次 master / dev 推送都会部署，见下）。

## Pages 发布（`.github/workflows/pages.yml`）

同一个 Pages 站点（<https://feng3d-labs.github.io/feng3d/>）里组装以下内容：

| 路径 | 内容 | 来源 | 更新时机 |
|---|---|---|---|
| `/` | 官网静态站（docsify 文档） | `packages/feng3d.com` | 每次 `main` / `master` 推送 |
| `/dev/` | dev 预览站 | `dev` 分支的 `packages/feng3d.com` | 每次 `dev` 推送 |
| `/preview/` | **验收预览**：`/preview/engine/`（引擎示例）、`/preview/webgpu/`（WebGPU 示例）、`/preview/editor/`（编辑器只读预览） | 由两个 examples 包与 `packages/editor` 在 CI 中 `vite build` | 每次 `main` / `master` 推送 |

- **触发**：push 到 `main` / `master` / `dev` 一律重新组装并部署（示例预览必须反映最新代码，
  因此不再用 `feng3d.com/package.json` 的版本号是否变化来决定「跳过部署」——旧规则见 git 历史）。
  PR 只有在改动本目录、两个 `examples` 目录、`packages/editor` 或本工作流时才触发，且**只构建、不部署**（验证构建与组装脚本本身没坏）。
  `workflow_dispatch` 手动触发时强制部署。
- **整体部署**：每次都重新组装「正式站（main/master 当前内容）+ `/dev/` 预览（dev 当前内容）+ `/preview/` 示例」，
  所以一次 dev 发布不会把正式站覆盖成 dev 内容。
- **安全阀**：正式分支、示例或编辑器构建产物缺少入口 `index.html` 时直接失败，拒绝用空站点覆盖线上 Pages。
- **前置条件**：仓库 Settings → Pages → Source 选「GitHub Actions」（本仓已配置 `build_type: workflow`）。
- 部署历史在 Actions 的 `github-pages` environment 里；每次发布会在 job summary 里记录版本号与触发的分支。
- **验收方式**：合并到 master 后打开 <https://feng3d-labs.github.io/feng3d/preview/>，
  页面会显示本次构建对应的 commit SHA，按入口点进对应示例即可验收；主页 `/preview/` 本身也是
  「这次部署的是哪个提交」的凭证。

## 本地预览

任意静态服务器指向本目录即可（docsify 通过相对路径加载 `docs/`）：

```bash
npx serve packages/feng3d.com
# 或
python -m http.server 8080 -d packages/feng3d.com
```

本地看到的页脚版本号来自 `index.html` 的 meta（默认 `0.1.0`）；发布环境以 `package.json` 为准。

两个示例站与编辑器也可以本地构建后预览（CI 里走的就是这三条命令，产物分别是
`packages/feng3d/examples/public`、`packages/webgpu/examples/public` 与 `packages/editor/public`）：

```bash
# 引擎示例（在 packages/feng3d/examples 下执行）
npx vite build --config vite.config.ts
# WebGPU 示例
npm run build --workspace webgpu-examples
# 编辑器
npm run build --workspace feng3d-editor
```

三个站点的 `vite` 配置都使用相对 `base`，产物可以放在任意子路径下直接打开。

编辑器预览必须放在 `/preview/editor/`：页面据该路径进入只读模式，跳过宿主探测与 AI 桥接。
本地可这样模拟 Pages 的子路径：

```bash
mkdir -p /tmp/feng3d-preview/preview/editor
cp -a packages/editor/public/. /tmp/feng3d-preview/preview/editor/
python -m http.server 8080 -d /tmp/feng3d-preview
# 打开 http://127.0.0.1:8080/preview/editor/
```

### 编辑器只读预览的能力边界

- 可浏览：内置默认场景、场景视图、层级、属性面板、地形面板与 ObjectView 设置等 UI。
- 不可用：项目目录读写、保存/导入/导出、宿主构建、本地用户 patch、AI 桥接（依赖 Node 宿主）。
- 预览中的面板开关与选中操作只影响当前浏览器会话；刷新后回到内置场景，不会写回仓库或用户项目。
- 该降级只发生在 `/preview/editor/` 路径；npm 包与宿主启动的编辑器仍使用原有完整能力。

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
