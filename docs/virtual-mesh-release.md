# 虚拟几何发布与文档站点（M2 #1064 Phase A + Phase B + Phase C：npm 保持发布就绪未发布；文档站已授权并接入 Pages）

> 状态：**现行**（2026-12-22；对应 M2 issue [#1064](https://github.com/feng3d-labs/feng3d/issues/1064) 的 Phase A：npm 包/版本策略与打包验证、示例/文档站点核验与索引、文档整合、迁移/回退与发布清单；**Phase B**：docsify 文档站源 `docs-site/` 内容与配置就绪、单一来源构建/静态+headless 校验、示例链接核对与内容同步，见 §12 与 [文档站说明](./virtual-mesh-docs-site.md)）；**Phase C（2026-12-22 负责人授权部署）**：已授权且 `.github/workflows/pages.yml` 已接入 `/docs-site/`；**PR 仅构建校验，合并 master 后由 Deploy pages 自动部署；Phase C 合并前 `/docs-site/` 仍 404；合并后现已上线 200（2026-12-22）；旧站 `/`、`/preview/`、`/dev/` 不替换；`@feng3d/virtual-mesh` 不发布 npm、不推 tag**（发布就绪；未改许可/`dist` 决策、未修改仓库外部设置；2026-12-17 决定暂不发布 npm、2026-12-22 仅授权部署），详见 §13 与 [文档站说明](./virtual-mesh-docs-site.md) §7。因此 **#1064 保持 OPEN**：AC-2 的 Phase C 实现/本地与 PR 构建验证已达成、公开 URL 复验待合并后闭合；AC-1 npm 发布待另行授权。

- 关联 issue：[feng3d-labs/feng3d#1064](https://github.com/feng3d-labs/feng3d/issues/1064)（M2 milestone #11；Phase A 发布就绪/文档整合 + Phase B 文档站源 + Phase C 文档站已授权并接入 `pages.yml`；OPEN）
- 相关文档：[用户指南](./virtual-mesh-user-guide.md)、[迁移与回退](./virtual-mesh-migration.md)、[变更记录](./releases/virtual-mesh-changelog.md)、[CI.md](./CI.md)（发布流程/Pages/预览）、[compliance.md](./virtual-mesh-compliance.md)（许可合规现状）
- 基准基线：`origin/master = 451db4a61`（含 #1059 Phase F 合并 `451db4a61`；M2 Phase A–F 与 #1107/#1108）；本 PR 分支 `feat/virtual-mesh-docs-site-deploy`（PR #1110，`Refs #1064` 不关闭 issue；PR 仅构建校验，合并 master 后自动部署 `/docs-site/`）

---

## 1. 目标、范围与非目标

| 项 | 内容 |
|---|---|
| 目标 | 把 `@feng3d/virtual-mesh` 与虚拟几何文档整理为「可发布形式」：包内容与打包验证、版本策略与发布清单、示例/文档站点入口核验与索引、用户/格式/架构/API 文档整合入口、迁移/回退说明、变更记录、已知限制与 Phase B 路线 |
| 范围 | ① 包元数据（仅 `description` 与 `repository` 元数据规范化；`version`/`files`/`exports`/`main`/`types`/依赖不动）与 `npm pack`/`npm install`/`release:dry-run` 验证；② 新增用户指南/迁移回退/发布文档/变更记录并更新索引与示例页标题遗留；③ 示例站点与文档站点链接实测、Pages Range 206 实测；④ 回退路径单测与无头浏览器复跑证据；⑤ 已知限制/Phase B 汇总；⑥ Draft PR 验收正文 |
| 非目标（本批不做） | **不实际发布 npm、不推 tag、不触发 Release workflow、不使用 NPM_TOKEN、不创建/修改外部站点或服务、不改仓库外部设置**；不 bump `version`（理由见 §3.1）；不改运行时逻辑/渲染链/测试基线/CI workflow；不扩写或新增许可文件/许可检查（按负责人 2026-12-16 非商用口径，既有 `LICENSE`/`THIRD_PARTY_NOTICES.md` 保留不动）；不把 Phase B 未完成项写成已完成 |

---

## 2. npm 包与打包验证

### 2.1 包元数据（核查结果）

| 字段 | 当前值 / 核查结论 |
|---|---|
| `name` / `version` | `@feng3d/virtual-mesh` / `0.1.0`（未 bump；见 §3.1） |
| `license` | `MIT`；`author` `feng`；`type` `module`；`publishConfig.access` `public` |
| `description` | 本批**更新**为当前功能（`.vgm/.vgc` 解码、HTTP Range 流式页缓存、Hi-Z 两阶段遮挡剔除、Visibility Buffer、编辑器组件集成；M1 + M2 Phase A），移除旧「M1 #1055 原型」表述 |
| `repository` | 本批**规范化**为 `https://github.com/feng3d-labs/feng3d.git` + `directory: packages/virtual-mesh`（原指向 `gitee.com/feng3d/feng3d.git`；按 [CI.md](./CI.md) §3.7 开发已切到 GitHub、Gitee 为只读镜像。无门禁校验该字段，其它包未动，避免扩大改动面） |
| `main` / `types` / `exports` | `./src/index.ts` / `./src/index.ts` / `{ ".": { types: "./src/index.ts", import: "./src/index.ts" } }` —— 全仓**源码发布策略**（AGENTS.md §14；tsconfig `noEmit: true`，不产出 `lib/`/`dist/`），配置与其它公共包一致，无需调整 |
| `files` | `["src", "lib"]`（与其它公共包一致；`lib/` 实际不产出，tarball 只含 `src/` + 自动包含的 `README.md`/`package.json`）；`test/`、夹具、大资产、文档均不随包（npm 默认只带 README/LICENSE/package.json + files 匹配；`test/` 不在 `files`） |
| `dependencies` | `@feng3d/math`/`@feng3d/reactivity`/`@feng3d/tsl`/`@feng3d/webgpu`/`feng3d`（均为 `"*"`，仓库 workspace 内解析） |
| `README.md` | 存在且随包（本批更新：包定位、文档入口、在线示例链接、发布/变更记录入口） |
| 根级许可文件 | 仓库根存在 [`LICENSE`](../LICENSE)（MIT）、[`LICENSE-APACHE-2.0`](../LICENSE-APACHE-2.0)、[`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md)；**当前 tarball 未包含它们**（见 §2.4） |

### 2.2 `npm pack` 实际结果（2026-12-17，Node 22.24.0 / npm 10.9.9；临时产物不入库）

```sh
cd packages/virtual-mesh
npm pack --json --pack-destination <临时目录>   # 不发布，只生成 tarball 检查
```

| 项 | 实测值 |
|---|---|
| tarball | `feng3d-virtual-mesh-0.1.0.tgz` |
| 文件数 | **44**（`package.json` + `README.md` + `src/**` 42 个 `.ts` 文件） |
| 压缩大小 / 解包大小 | **165,162 B**（≈161 KiB）/ **663,923 B**（≈648 KiB） |
| sha256 | `537e3f23e05c7345ae6f1dde8bcf08cbfe0c45ccbc9c22cd16cc86cdca340297` |
| shasum (sha1) | `a767ba419ecc3f7887bec587edf2e2fc0f89273f` |
| 关键入口 | `package.json`、`README.md`、`src/index.ts`（入口实际存在，`files` 覆盖 `src/`）；`src/` 下 data/format/GPU/logic/quality/shaders/streaming 全量源码 |
| 不应出现的文件 | `test/`、`test/fixtures/*`（含 `.vgm` 夹具）、`tools/`、`docs/`、`*.vgm`/`*.vgc` 大资产、`lib/`/`dist/`、`LICENSE`/`THIRD_PARTY_NOTICES.md` —— **实测清单 0 命中** |

> 说明：tarball 内含源代码与 README 是仓库「源码发布策略」的既定形态（入口指向 `./src/index.ts`，下游需用 Vite 等可编译 `node_modules` TS 源码的打包器）。`lib` 虽在 `files` 中，但 `tsconfig.json` 为 `noEmit: true`，`npm run build`（`tsc`）不产出文件，因此发布包不含 `lib/`（与其它公共包一致，不是坏入口；`release-packages.mjs` 按实际存在的产物改写入口，校验通过）。

### 2.3 可安装/可用性验证（临时目录，不发布、不入库）

1. **发布脚本打包校验（不调用 `npm publish`）**：

```sh
node scripts/release-packages.mjs --dry-run --force --no-build --include virtual-mesh --tag v0.6.0
# 实测：待发布 1 个包 @feng3d/virtual-mesh@0.6.0（首次发布；--tag 只用于预演版本分配，工作区 package.json 在 finally 还原为 0.1.0）
# [release] @feng3d/virtual-mesh@0.6.0 打包校验通过（44 个文件）
# 预演通过 @feng3d/virtual-mesh@0.6.0；exit 0
```

> 说明：`release:dry-run` 只做构建（本次 `--no-build`，该包无产物）+ `npm pack` + 内容校验（tarball 含 `package.json`/入口/`src/`、`files` 覆盖、`checkPublishFiles` 运行时路径校验），**不发布**；`--force` 仅允许与 `--dry-run` 同用。该命令会访问 npm registry 查询已发布版本（实测返回未发布 → 首次发布）。

2. **临时目录安装 tarball + 关键导出冒烟**：

```sh
# 临时项目 package.json：@feng3d/virtual-mesh 依赖 file:<上述 tarball>，其余 @feng3d/* 与 feng3d
# 用仓库 workspace 本地包（file:）满足其 "*" 依赖，避免安装到 npm 上旧版本
npm install --ignore-scripts --no-audit --no-fund
# 实测：exit 0，added 15 packages in 781 ms；node_modules/@feng3d/virtual-mesh 为真实解包（package.json + README.md + src/）

# 使用仓库内 esbuild 对消费者入口打包并运行（模拟 Vite 等 TS 打包器消费源码包）
esbuild smoke.mjs --bundle --platform=node --format=esm --outfile=smoke-bundle.mjs
node smoke-bundle.mjs
```

实测输出（2026-12-17）：

```text
exportCount=183
hasCreateRuntime=true
hasCreateScene=true
hasParseVgc=true
hasDecodeAllVgcPages=true
hasVirtualMeshAsset=true
hasVirtualMeshRendererLogic=true
scene={"__type__":"VirtualMeshScene","assetUrl":"x.vgm","errorThresholdPx":1,"modelScale":1,"debugMode":"shaded","mode":"virtual","frustumCulling":true,"backfaceCulling":true,"occlusionCulling":true,"visibilityBuffer":false,"materialCount":1,"revision":0}
```

> 结论：**包可打包、可安装、关键入口与 183 个导出可用**；`createVirtualMeshScene` 默认值（`occlusionCulling:true`、`visibilityBuffer:false`）与 [迁移文档](./virtual-mesh-migration.md) §2 一致。浏览器渲染本身仍由示例页/Playwright 验收覆盖，不在 Node 冒烟范围。

3. **未做的事（如实）**：未执行 `npm publish`、未在 npm 上创建包/版本、未推 tag、未触发 `release.yml`（需负责人授权且需 `NPM_TOKEN` secret；见 §4）。

### 2.4 许可 / 第三方声明现状（按负责人口径如实记录，不新增声明）

| 项 | 现状 |
|---|---|
| 仓库根文件 | 存在 `LICENSE`（MIT）、`LICENSE-APACHE-2.0`（webgpu-virtual-mesh 原文，11,357 B）、`THIRD_PARTY_NOTICES.md`；`node scripts/check-license-compliance.mjs` 为既有门禁（本次未修改、未扩写、未新增许可检查） |
| 包内文件 | `packages/virtual-mesh/package.json` 声明 `license: MIT`；`README.md` 有「许可」小节说明复用 `src/format/meshlet-decoder.ts`（Apache-2.0 修改声明）；**tarball 内不含 `LICENSE` / `LICENSE-APACHE-2.0` / `THIRD_PARTY_NOTICES.md`**（根级文件不随子包打包，`files` 未列） |
| 本批处置 | 按负责人 2026-12-16 非商用口径：许可合规**不作为阻断/额外工作**；既有文件/门禁保持不动、不扩写、不新增声明；本批**未**把根级许可/声明复制进包 |
| 对 #1064 AC 的影响 | AC-1「发布包包含许可/第三方声明」：**部分达成/未闭合（发布就绪，待维护者决定）**。若维护者要求 npm 发布包内自带许可/第三方声明，需在首次发布前明确授权并决定纳入方式（复制/`files` 变更/打包脚本统一处理）；本批未擅自新增，避免与「不新增许可合规工作」口径冲突 |

---

## 3. 版本策略与变更记录

### 3.1 版本号决策：仓库内保持 `0.1.0`（不 bump）及理由

- **不改动 `packages/virtual-mesh/package.json` 的 `version`**（仍为 `0.1.0`），因此无需改 `package-lock.json`（其 `packages/virtual-mesh.version` 与之一致），也不触碰任何版本/部署门禁。
- 理由：
  1. 仓库发布脚本（[scripts/release-packages.mjs](../scripts/release-packages.mjs)、[docs/CI.md](./CI.md) §3）在发布时按 **tag 目标版本 + registry `latest`** 统一抬版并写回 `package.json`，发完在 `finally` 里还原；仓库里的版本号是开发态版本，**发布版本由 tag/发布流程决定**。单独 bump 在本地并不影响发布结果，反而会与发布时抬版重复。
  2. `@feng3d/virtual-mesh` **从未发布过**（`release:dry-run` 实测标为「首次发布」），没有需要对齐的 npm `latest`；首次发布版本由维护者在发布时选定（见 §3.2）。
  3. 本批是发布文档/元数据/验证为主，保持版本不动可让 CI（质量门禁/版本号与部署门禁/发布预演）零风险通过；变更记录在 [`releases/virtual-mesh-changelog.md`](./releases/virtual-mesh-changelog.md) 中按「当前仓库版本 0.1.0」与「M2 Phase A 未发布变更」明确区分。
- **未 bump 不是遗漏**：若维护者希望在首次发布前把开发版本抬到 `0.2.0`（语义上 M2 Phase A 新增流式/编解码/画质/编辑器能力，属功能新增），可在授权发布时同步改 `package.json` + `package-lock.json` + CHANGELOG，并走一次 `release:dry-run` 预演；本批不擅自执行。

### 3.2 版本语义与首次发布选项（供维护者决策）

| 项 | 说明 |
|---|---|
| 仓库发布机制 | 推 `v*` tag 触发 `.github/workflows/release.yml`：先跑 `verify`（lint、全量单测、`NPM_TOKEN` 校验、`release:dry-run --tag vX.Y.Z --force --bump-all`），再逐包 `clean/build/改写入口/抬版本/npm pack 校验/npm publish`，最后生成 GitHub Release；需 `NPM_TOKEN` secret（覆盖 `@feng3d`/`feng3d` scope）；推 tag 固定 `--bump-all`，手动 `workflow_dispatch` 可选 `dry_run` / `bump_all` |
| `--bump-all` 语义 | 每包取 `base = max(本地版本, npm latest 标签, 目标 tag 版本)`；未占用即用，否则沿该包版本序列递进 patch；绝不降级、不覆盖已有版本；未发布过的包按目标版本首次发布 |
| `@feng3d/virtual-mesh` 首次发布 | 当前本地 `0.1.0`、未发布过。若走仓库 tag 流程且 tag 为 `v0.6.x`，实际首次发布版本为 `0.6.x`（目标版本）；若希望独立包按自身 semver（如 `0.2.0`）首发，需维护者在授权发布前决定并可用 `release:packages --include @feng3d/virtual-mesh --tag v0.2.0`（或改本地版本后由 workflow 处理）——**本批不实际执行，仅列选项** |
| 后续建议 | 遵守 semver：破坏性变更升 major（1.0 之前可协商但需在 CHANGELOG 写明）；新功能升 minor；修复升 patch。仓库 tag 可继续按批发布（`--bump-all`），或对虚拟几何独立发版（`--include`/`--exclude` 控制范围，避免误发其他包）。每次发布同步更新 [`virtual-mesh-changelog.md`](./releases/virtual-mesh-changelog.md) 与本文件 §4 清单 |

### 3.3 变更记录

- M1 + M2 Phase A 的 PR/commit/特性/已知限制/Phase B 计划见：[`docs/releases/virtual-mesh-changelog.md`](./releases/virtual-mesh-changelog.md)。
- 关键 M2 Phase A 合并 commit（本批 base `79c7c422f`）：#1065 `8683eb5c4`、#1060 `4fbc768ac`、#1059 `b218d7ee8`、#1061 `30b1aeb3`、#1062 `10540d081`、#1063 `79c7c422f`；M1 关键 PR：#1066（#1052）、#1067（#1053）、#1068（#1054）、#1073（#1055）、#1074（#1056）、#1071（#1057）、#1077（#1058）、#1079（#1075）、#1078（#1076）、#1070（#1069）。

---

## 4. 发布清单与步骤（仅维护者授权后执行）

> **前置硬条件**：维护者/负责人明确授权对外发布（`npm publish`/tag）；确认 `NPM_TOKEN` secret 权限与目标版本号；确认 npm 发布包是否需包含许可/第三方声明（§2.4 待决策项）。**未授权前不执行以下任何发布动作**。

### 4.1 发布前检查（干净 master，全部通过才可发布）

```sh
# 1) 干净工作区 + 正确提交
git status --short                      # 期望：空
git rev-parse HEAD origin/master        # 期望：同一已审提交（或明确的发布提交）
git log --oneline -5

# 2) 仓库门禁（与 CI 质量门禁一致）
npm ci
npm run lint:ci
npm run lint:examples
npm run types:packages
npm run test:coverage
node scripts/check-docs-links.mjs
node scripts/check-doc-refs-in-code.mjs
node scripts/check-license-compliance.mjs
node scripts/check-package-counts.mjs
node scripts/check-doc-status-labels.mjs

# 3) 发布产物预演（不发布；核对目标版本分配与 44 文件 tarball）
npm run release:dry-run -- --force --no-build --tag vX.Y.Z
# 或只看虚拟几何单包：
node scripts/release-packages.mjs --dry-run --force --no-build --include virtual-mesh --tag vX.Y.Z
# 期望：@feng3d/virtual-mesh 打包校验通过（44 个文件）；如首次发布显示「首次发布」
```

### 4.2 发布执行（二选一，需授权）

| 方案 | 步骤 | 注意 |
|---|---|---|
| A. 仓库 Release 流程（推荐，整批/按 tag） | `git tag vX.Y.Z && git push origin vX.Y.Z`（或 Actions → Release → Run workflow，先勾 `dry_run=true` 预演）→ workflow 自动 `verify` + `publish` + GitHub Release | 推 tag 固定 `--bump-all`，会发布所有有变化/未发布过的公共包；确认 tag 版本与各包影响范围；先在预演核对版本台账 |
| B. 仅发布虚拟几何（需维护者授权且自行确保权限） | `NPM_TOKEN=... node scripts/release-packages.mjs --tag vX.Y.Z --include @feng3d/virtual-mesh`（先跑加 `--dry-run` 的同命令） | 不走 Release workflow 自动 GitHub Release/token 校验，需手动确认 npm scope 权限与 tag；不推荐未经审核使用 |

### 4.3 发布后检查

1. `npm view @feng3d/virtual-mesh version dist-tags --json`，核对版本与 `latest` 标签；
2. 在临时目录 `npm install @feng3d/virtual-mesh@<version> --ignore-scripts`（用支持 TS 源码的打包器做 import 冒烟，参考 §2.3）；
3. 检查 GitHub Release 版本台账包含 `@feng3d/virtual-mesh`；确认工作区未被发布脚本污染（release.yml 已有该检查）；
4. 合并后 master 自动重建 Pages：打开 <https://feng3d-labs.github.io/feng3d/preview/> 核对提交 SHA 与三个虚拟几何示例页（本次已修正页面标题，合并后生效；当前线上仍是旧标题）；
5. 更新 [`virtual-mesh-changelog.md`](./releases/virtual-mesh-changelog.md) 记录发布版本/日期/commit，并把 #1064 的剩余发布动作与 Phase B 进展回填到 issue 评论。

### 4.4 回滚 / 纠错

- npm 版本不可覆盖：**发布前必须完成 `release:dry-run` 与 §4.1 检查**；若误发布错误版本，标准做法是尽快发布修复版本（patch）或按 npm 政策 `npm deprecate` 标记，不要在未确认政策前依赖 `npm unpublish`（窗口/条件有限且会影响下游）。
- 回退运行时/包配置：本批未改运行时逻辑；如需回退文档/元数据改动，revert 对应 commit 即可（不涉及数据迁移）。

---

## 5. 示例/文档站点核验与索引

### 5.1 在线入口与实测状态（2026-12-17 02:09:37Z–02:10:20Z UTC / 10:09:37–10:10:20 CST；Node 22 `fetch` GET）

| 入口 | URL | 状态 | 备注 |
|---|---|---|---|
| GitHub Pages 主站（docsify 官网） | <https://feng3d-labs.github.io/feng3d/> | **200**（3,451 B） | 2020 快照站点（`packages/feng3d.com`），见 §5.4 |
| 官网 docsify 文档源 | <https://feng3d-labs.github.io/feng3d/docs/README.md> | **200**（1,108 B） | 2020 文档源，不含 M2 虚拟几何文档 |
| 预览验收入口 | <https://feng3d-labs.github.io/feng3d/preview/> | **200**（1,329 B） | 显示提交 SHA 与三个子入口 |
| 引擎示例站 | <https://feng3d-labs.github.io/feng3d/preview/engine/> | **200**（5,709 B） | 示例索引 |
| WebGPU 示例站 | <https://feng3d-labs.github.io/feng3d/preview/webgpu/> | **200**（2,469 B） | WebGPU 示例 |
| 编辑器只读预览 | <https://feng3d-labs.github.io/feng3d/preview/editor/> | **200**（2,390 B） | 只读默认场景，无宿主 |
| `VirtualMeshDemo.html` | <https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshDemo.html> | **200**（6,299 B） | 当前线上标题仍含旧 `#1055` 遗留（本 PR 已改源码标题，合并后 master 重建 Pages 生效） |
| `VirtualMeshMetricsDemo.html` | <https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshMetricsDemo.html> | **200**（5,920 B） | 当前线上标题仍含旧 `#1056` 遗留（同上） |
| `VirtualMeshStreamingDemo.html` | <https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshStreamingDemo.html> | **200**（5,973 B） | 当前线上标题仍含旧 `#1059` 遗留（同上） |
| 轻量资产 `.vgm` | <https://feng3d-labs.github.io/feng3d/preview/engine/virtual-mesh/citadel_128.vgm> | **200**（2,470,327 B） | 与入库文件大小一致 |
| 流式资产 `.vgc` | <https://feng3d-labs.github.io/feng3d/preview/engine/virtual-mesh/citadel_128.vgc> | **200**（1,265,377 B） | 构建产物，随 Pages 发布 |
| 资产清单 | <https://feng3d-labs.github.io/feng3d/preview/engine/virtual-mesh/manifest.json> | **200**（60 B） | 在线仅列预览轻量资产 |
| PR 预览站根 | <https://feng3d-labs.github.io/feng3d-previews/> | **200**（324 B） | `feng3d-previews` gh-pages，按需构建 |
| PR #1079 预览（Metrics） | <https://feng3d-labs.github.io/feng3d-previews/preview/pr-1079/engine/src/renderer/VirtualMeshMetricsDemo.html> | **200**（5,578 B） | 历史 PR 预览保留可访问（清理策略见 [CI.md](./CI.md) §8.6） |
| PR #1083 预览（Streaming） | <https://feng3d-labs.github.io/feng3d-previews/preview/pr-1083/engine/src/renderer/VirtualMeshStreamingDemo.html> | **200**（5,631 B） | 同上 |
| PR #1084 预览（Demo） | <https://feng3d-labs.github.io/feng3d-previews/preview/pr-1084/engine/src/renderer/VirtualMeshDemo.html> | **200**（5,957 B） | 同上（最小范围构建） |
| PR #1085 预览（editor） | <https://feng3d-labs.github.io/feng3d-previews/preview/pr-1085/editor/> | **200**（2,390 B） | 同上 |
| PR #1084 预览（Metrics） | <https://feng3d-labs.github.io/feng3d-previews/preview/pr-1084/engine/src/renderer/VirtualMeshMetricsDemo.html> | **404**（预期） | PR #1084 只构建目标示例 `VirtualMeshDemo`（最小范围构建），未包含 MetricsDemo，不是坏链 |
| 外部：本 issue | <https://github.com/feng3d-labs/feng3d/issues/1064> | **200** | 关联 issue |
| 外部：M2 相关 issue | `#1059`/`#1060`/`#1061`/`#1062`/`#1063`/`#1065`（`https://github.com/feng3d-labs/feng3d/issues/<号>`） | **200**（6/6） | 均保持 OPEN |
| 外部：VM 在线 demo（仅参考） | <https://webgpu-virtual-mesh.neuralcolumn.com/> | **200**（18,947 B） | webgpu-virtual-mesh 在线示例；仅作外部参考，不与 feng3d 数字混用 |
| 外部：VM 仓库（仅参考） | <https://github.com/ericflo/webgpu-virtual-mesh> | **200** | Apache-2.0、锁定 commit `563e2b04…`（M1 基线） |

> 未部署/未验证如实说明：**本 PR 未触发 PR 预览部署**（未打 `preview` 标签、不改外部站点；本 PR 仅示例页标题/文档/元数据改动）；合并到 master 后由 `pages.yml` 自动重建主站，届时线上标题更新为修正后的文本；本次未对线上页面做浏览器渲染回归（已有 #1063 e2e 基线与本次回退复跑覆盖行为层）。

### 5.2 GitHub Pages Range 206 实测（2026-12-17 02:09–02:10 UTC，Node 22 `fetch`）

| 请求 | 状态 | 响应体字节 | `Content-Range` | 备注 |
|---|---|---:|---|---|
| `GET citadel_128.vgm` | 200 | 2,470,327 | — | `Accept-Ranges: bytes`，`ETag: W/"6b234154-25b1b7"` |
| `GET citadel_128.vgm` + `Range: bytes=0-255` | **206** | 256 | `bytes 0-255/2470327` | 流式引导头请求形态 |
| `GET citadel_128.vgm` + `Range: bytes=2468330-2470326` | **206** | 1,997 | `bytes 2468330-2470326/2470327` | 尾部范围 |
| `GET citadel_128.vgc` | 200 | 1,265,377 | — | `Accept-Ranges: bytes`，`ETag: "6b234154-134c41"`（`Cache-Control: max-age=600`） |
| `GET citadel_128.vgc` + `Range: bytes=0-255` | **206** | 256 | `bytes 0-255/1265377` | 流式主路径 |
| `GET citadel_128.vgc` + `Range: bytes=1265112-1265376` | **206** | 265 | `bytes 1265112-1265376/1265377` | 最后一个 slice/尾字节 |
| `GET citadel_128.vgc?r=0-255` | 200 | 1,265,377 | — | GitHub Pages 忽略 `?r=` 查询参数，返回整包（`rangeMode:'query'` 会按设计检测 `Content-Range` 缺失并回退整包静态加载，见 [streaming.md](./virtual-mesh-streaming.md) §6） |

结论：**GitHub Pages 对静态资产支持单段 Range 206**（`Content-Range` 长度一致、`Accept-Ranges: bytes`），虚拟几何流式示例在主站部署具备 Range 条件；`?r=` 查询模式在 Pages 不可用，默认 `rangeMode:'header'` 可正常工作。缓存注意事项：Pages 返回 `Cache-Control: max-age=600`；`loadVirtualMeshAsset` 整包静态 fetch 已强制 `cache:'no-store'` 规避「206 部分响应被浏览器缓存误用于后续整包请求」问题（[streaming.md](./virtual-mesh-streaming.md) §6，单测覆盖）。

### 5.3 PR 预览站与历史证据说明

- **PR 预览站**：独立仓库 `feng3d-labs/feng3d-previews` 的 gh-pages（<https://feng3d-labs.github.io/feng3d-previews/>）；由 `.github/workflows/pr-preview.yml` 在 PR 带 `preview` / `preview:<目标>` 标签、非 Draft、同仓库分支时按需构建并只写 `preview/pr-<号>/`；只构建目标示例（`preview:engine`/`preview:webgpu`/`preview:editor` 或单示例最小范围），因此**某 PR 预览只含被构建的目标示例是预期行为**（如 pr-1084 只有 `VirtualMeshDemo`，`VirtualMeshMetricsDemo` 404 属预期，见 §5.1）。规则与清理生命周期见 [CI.md](./CI.md) §8。
- **历史证据**：各阶段验收的截图/日志/JSON 托管在 `pr-screenshots` 分支（按 issue 目录 `1052/`、`1054/`、`1055/`、`1056/`、`1057/`、`1058/`、`1059/`、`1060/`、`1061/`、`1062/`、`1063/`、`1075/`、`1079/`…），在各 PR 正文中以 commit-pinned raw 链接嵌入；证据不提交进源码分支（AGENTS.md §18.2）。本 PR 以文档/命令输出/链接核对表为证据，无 UI/渲染改动，**截图 N/A**；未上传新的 pr-screenshots 证据目录（如需可后续补充）。

### 5.4 文档站与文档索引

- **仓库文档是单一事实源**：[docs/README.md](./README.md) §四（全仓共享文档清单）与虚拟几何文档索引（[用户指南](./virtual-mesh-user-guide.md) §11）；新增本批文档后已登记到 `docs/README.md`、根 `README.md`（包与入口）、`packages/virtual-mesh/README.md`（随 npm 包发布）与 `packages/feng3d/examples/README.md`。
- **公开文档站现状（Phase C，2026-12-22 授权并接入 `pages.yml`）**：`.github/workflows/pages.yml` 已接入 `/docs-site/`（docsify；`docs-site/` + 仓库 `docs/` 单一来源，页面含 Phase F 当前口径）；**PR 仅构建校验，合并 master 后自动部署到 <https://feng3d-labs.github.io/feng3d/docs-site/>；Phase C 合并前 `/docs-site/` 仍 404；合并后现已上线 200（2026-12-22）；旧站 `/`、`/preview/`、`/dev/` 不替换；npm 不发布、不推 tag**；GitHub Pages 主站根 <https://feng3d-labs.github.io/feng3d/> 仍是 `packages/feng3d.com` 的 2020 年 docsify 快照（未替换，按设计保持不变）；`/preview/` 示例入口页新增文档站链接；部署/回滚/复验见 [文档站说明](./virtual-mesh-docs-site.md) §7 与本文 §13。
- **已修正的旧遗留**：三个示例页 `<title>` 中原带 `#1055`/`#1056`/`#1059` 的旧表述已改为功能描述（`VirtualMeshDemo.html`/`VirtualMeshMetricsDemo.html`/`VirtualMeshStreamingDemo.html`）；`packages/virtual-mesh/README.md` 标题中的旧 issue 串已收敛为版本状态段落。**线上主站页面标题需合并后自动重建 Pages 才更新**（本次实测线上仍是旧标题，如实记录；合并后复验见 §4.3）。
- **未同步的文档计数**：部分阶段文档的测试计数停留在各自合并时点（例如 `virtual-mesh-tests.md` 的早期计数）；本批以本次实测为准（`19 passed files / 134 passed tests + 1 skipped bench`），并在用户指南/本文件中统一给出当前读数；历史阶段文档的逐条回填不阻塞发布，留 Phase B 文档同步。

---

## 6. 已知限制与 Phase B 路线（清晰区分 Phase A 已交付 / 未完成）

> 总口径：M2 Phase A 为**部分交付**；以下 issue 均**保持 OPEN**（除已关闭的 #1075/#1076 等），不要把本文任何「Phase A 已交付」读成该 issue 全部完成。

| Issue | Phase A 已交付（本批 base 已合并） | Phase B / 后续未完成 | 文档 |
|---|---|---|---|
| [#1059](https://github.com/feng3d-labs/feng3d/issues/1059) 流式加载与页缓存 | HTTP Range 206 分片引导/切片、Worker 解码池、GPU 页池/淘汰/feedback、页级 DAG 驻留、静态回退、28 项验收与量化数据（`citadel_128`） | 多模型/10M+ 浏览器流式实测、跨资产共享 4KB 块 arena/按真实页尺寸压缩、ghost-ancestor bypass、feedback 回读降频/双缓冲/低预算准入控制、`VirtualMeshStreamingSetup`/Worker 入口 Node 覆盖、Pages 预览部署（本批已补 Range 206 实测） | [streaming.md](./virtual-mesh-streaming.md) §10 |
| [#1060](https://github.com/feng3d-labs/feng3d/issues/1060) 编码/压缩 | VGC1 v1.0 格式规范/错误与版本策略、离线编码器 `pack-vgc1.mjs` + 校验器、运行时解码 API（VGS1/rANS4 + VMT3/RAW）、压缩率/解码耗时量化与测试 | 真实 1K/2K PBR 贴图 AVIF 4:4:4 Cb-null/WTX1 管线、多资产/整站 WMT1/世界包、元数据 Order-1 rANS/免重组直解优化、真实素材托管/许可决策、与 VM 资产互转 | [codec.md](./virtual-mesh-codec.md) §10 |
| [#1061](https://github.com/feng3d-labs/feng3d/issues/1061) 画质进阶 | Hi-Z 两阶段遮挡剔除 + 二次补洞、`r32uint` Visibility Buffer + 8×8 tile 分类 + 延迟材质解析最小闭环、10 种调试视图与数据、小物体尺度常量审计/最小修复、移动端兼容评估 | 逐三角形剔除/间接 dispatch、与 feng3d 阴影/后处理/天空盒统一、完整 PBR 材质解析（真实贴图/材质槽）、Android 真机验证、`bgra8unorm-storage` 画布 usage 条件生成 | [quality.md](./virtual-mesh-quality.md) §14 |
| [#1062](https://github.com/feng3d-labs/feng3d/issues/1062) 编辑器集成 | Phase A：`VirtualMeshAsset`/`VirtualMeshRenderer` 纯数据、导入/导出/校验 CLI、编辑器面板与预览、场景保存/加载往返、回退网格、51/51 headless 验收；**Phase B**：主视口虚拟几何 pass/等价相机变换/多组件/拾取与真实包围盒、面板导入到项目+引用解析+缩略图、检查器专属资产控件、宿主 `/virtual-mesh/*` Range 206、57/57 headless 验收 | 主视口与现有网格/阴影深度统一、多组件共享页池/资产缓存、资源浏览器完整缩略图网格/右键菜单、主视口 GPU 统计异步回读、预览设备统一（Phase C）；大资产基准归 #1063 | [editor.md](./virtual-mesh-editor.md) §7 |
| [#1063](https://github.com/feng3d-labs/feng3d/issues/1063) 工程化 | e2e 视觉基线 3 页 + 阈值/golden 门禁、CI 离线资产构建链路（`virtual-mesh-assets`）、无 GPU 行为层 e2e、M2 轻量基准 + 22 项阈值比较器、跨 GPU/浏览器/Windows 验证记录 | 自托管 GPU 像素/基准门禁、AMD/Intel/Linux 硬件 GPU/macOS/Safari/Firefox/Android/iOS/Vulkan 全矩阵、Windows D3D12 后端名独立确认、10M+ 跨机基准、更多视觉基线场景、跨机阈值稳定化 | [ci-matrix.md](./virtual-mesh-ci-matrix.md) §7、[benchmark-thresholds.md](./virtual-mesh-benchmark-thresholds.md) §6 |
| [#1065](https://github.com/feng3d-labs/feng3d/issues/1065) 单测与边缘覆盖 | M1 基线单测/不变量/边界（离线 DAG 校验器、变异测试、确定性夹具）、与 #1060/#1059/#1061/#1062 合并后的测试（当前 19 常规文件 / 134 条通过 + 1 skip 基准 spec） | 随机 fuzz/属性测试、更多退化/非水密/空资产组合、10M+ 边界构造、流式/编解码/画质新功能的持续边缘收口、GPU mock 覆盖 `VirtualMeshStreamingSetup`/Worker 入口 | [tests.md](./virtual-mesh-tests.md) §7 |
| [#1064](https://github.com/feng3d-labs/feng3d/issues/1064) 发布与文档（Phase A + Phase B + Phase C） | Phase A：包打包/安装/发布预演验证、版本策略与发布清单、用户指南/迁移回退/发布文档/变更记录、站点与 Range 206 核验、回退复跑证据、已知限制；**Phase B（历史快照，§12，已被 Phase C 取代）**：docsify 文档站源 `docs-site/` + 单一来源构建与校验；**Phase C**：已授权并接入 `pages.yml`（PR 仅构建校验，合并 master 后自动部署到 `/docs-site/`；合并前仍 404；旧站、`/preview/`、`/dev/` 不替换；§13） | **npm 不发布、不推 tag**（发布就绪，待另行授权）；发布包许可/第三方声明与 `dist` 决策待维护者决定（§2.4）；**合并 master 后公开 URL 复验**（`/docs-site/` 200、Range 206、旧站/preview 不变，记录 PR/issue #1064）；旧站 `packages/feng3d.com` 2020 快照保持不动 | 本文、[docs-site.md](./virtual-mesh-docs-site.md)、[user-guide.md](./virtual-mesh-user-guide.md)、[migration.md](./virtual-mesh-migration.md)、[changelog](./releases/virtual-mesh-changelog.md) |
| [#1056](https://github.com/feng3d-labs/feng3d/issues/1056)（M1 已关闭）/ [#1075](https://github.com/feng3d-labs/feng3d/issues/1075)（已关闭） | 指标示例页/基准脚本/数据；同资产同相机 1:1 对比（A1/A2） | 完整 5 世界多资产场景同机对比与性能/画质指标（转 #1059/#1060/#1061/#1063） | [benchmarks.md](./virtual-mesh-benchmarks.md)、[same-asset.md](./virtual-mesh-same-asset.md) |

**跨领域已知限制（Phase A 如实列出）**：

1. **未发布 npm / 未上公开文档站**：本批只到「发布就绪」，实际发布和站点同步需授权/决策。
2. **源码发布策略**：包入口是 TypeScript 源码，下游需 Vite 等 TS 打包器；纯 Node/老 webpack 不能直接 import。
3. **移动端/Android 未真机验证**；`bgra8unorm-storage` 依赖在部分移动设备上可能不可用（示例有明确提示回退，根治留 Phase B）。
4. **10M+ 大资产未在流式/CI 自动门禁中实测**：CI/e2e 使用入库的 `citadel_128.vgm`；10M+ 需本地生成（离线管线）。
5. **阴影/后处理/天空盒/真实 PBR 贴图**：Phase A 旁路，仅最小 Lambert/占位材质，不能当作最终画质。
6. **编辑器主视口占位**与**宿主静态服务无 Range**。
7. **发布包许可/第三方声明未随包**（按非商用口径未新增；待决策）。
8. **公开文档站**：`packages/feng3d.com` 根路径仍为 2020 快照（未替换）；**Phase C（2026-12-22 授权）已把文档站接入 `pages.yml` `/docs-site/`（PR 仅构建校验，合并 master 后自动部署到 <https://feng3d-labs.github.io/feng3d/docs-site/>；Phase C 合并前 `/docs-site/` 仍 404；合并后现已上线 200（2026-12-22）；旧站、`/preview/`、`/dev/` 不替换）**，文档覆盖以该子站为准（旧站不改动）。

---

## 7. 与现状 / VM 参考对照及口径差异

| 维度 | webgpu-virtual-mesh（VM，仅参考） | feng3d 本批（#1064 Phase A） | 口径差异 / 不混用 |
|---|---|---|---|
| npm 包 | 原型仓 `private: true`、无 npm 发布/tag（M1 基线评估）；不作为可安装 npm 包 | `@feng3d/virtual-mesh` 独立包、`files/exports` 已配置、发布预演通过；**尚未实际发布**（待授权） | VM 无 npm 发布机制，**不可拿 VM「有无发布」当本项目 AC 证据或反例**；本批只验证 feng3d 自身发布就绪 |
| 站点/示例 | 在线 demo <https://webgpu-virtual-mesh.neuralcolumn.com/>（5 个 demo 世界，第三方托管） | GitHub Pages 主站 `/preview/`（引擎示例 + 3 个虚拟几何页 + 编辑器只读预览）+ `feng3d-previews` PR 预览站；Pages Range 206 本批实测通过 | VM 站点是第三方公开 demo；本项目是仓库 Pages 产物；**不把 VM 站点指标当验收阈值**，不混用 FPS/三角形/池容量数字 |
| 版本/变更记录 | 无 release/tag/CHANGELOG（研究型原型） | 仓库 tag 发布流程 + 本批新增 `docs/releases/virtual-mesh-changelog.md` + 发布清单；版本不 bump 说明（§3.1） | 参考 VM 的「无发布流程」事实，不等于 feng3d 无需版本/变更记录 |
| 文档 | README/ARCHITECTURE/report；无用户指南/迁移回退/发布文档 | 用户指南 + 迁移回退 + 发布文档 + 变更记录 + 既有 15 份专项文档索引 | 文档内容为本项目自研，未复制 VM 文档 |
| 许可 | Apache-2.0（无 NOTICE），参考 commit `563e2b04…` | feng3d MIT + 复用文件 Apache-2.0 声明；既有合规门禁保留；按负责人 2026-12-16 非商用口径不新增/不扩写许可工作 | 许可口径按负责人要求如实记录，不扩展工作、不阻断 |
| 性能/画质数字 | 787 FPS（GPU 耗时换算）/107.48M·253.2M（场景有效三角形）/池 36–56 MB 等 | 本项目自己的实测数字（见 [benchmarks.md](./virtual-mesh-benchmarks.md)、[quality.md](./virtual-mesh-quality.md)、[same-asset.md](./virtual-mesh-same-asset.md)）与阈值（[benchmark-thresholds.md](./virtual-mesh-benchmark-thresholds.md)） | **口径分列**：场景/资产/硬件/分辨率/统计量不同，仅同资产同相机 1:1（#1075）做过对齐；不混用 |

> 详细 VM 机制/性能对照与口径说明见 M1 阶段报告 [sprint-report.md](./virtual-mesh-sprint-report.md) §6 与 [same-asset.md](./virtual-mesh-same-asset.md)；本批不重复展开。

---

## 8. #1064 验收标准（AC）达成状态与证据表（Phase A，如实标注部分达成）

> issue 正文 AC 原文见 <https://github.com/feng3d-labs/feng3d/issues/1064>。**npm 未实际发布、未推 tag；文档站已授权并接入 `pages.yml`（PR 仅构建校验，合并 master 后自动部署；Phase C 合并前 `/docs-site/` 仍 404；合并后现已上线 200（2026-12-22）；旧站、`/preview/`、`/dev/` 不替换）**；发布相关项按「发布就绪、待授权/待决策」标注，不误用「全部达成」。

| AC | 要求（issue 正文） | 状态 | 证据 | 未闭合部分 / 说明 |
|---|---|---|---|---|
| AC-1 | 包可安装、可发布（或已发布到 npm），版本与变更记录清晰；发布包包含许可/第三方声明 | **部分达成 / 未闭合（发布就绪、待授权）** | 包可打包/可安装/导出冒烟通过（§2.2–§2.3：44 文件、165,162 B、183 导出、`release:dry-run` 通过）；版本策略与不 bump 理由（§3.1）；变更记录 [changelog](./releases/virtual-mesh-changelog.md) | **未实际 npm publish**（需负责人授权）；**发布包未包含 LICENSE/THIRD_PARTY_NOTICES**（根级文件存在，按 2026-12-16 非商用口径未新增/未复制；发布前是否纳入待维护者决定，§2.4） |
| AC-2 | 示例站点可访问且演示稳定；文档覆盖接入/构建/限制/回退 | **Phase C 实现/本地与 PR 构建验证达成；公开 URL 复验待合并后闭合**（Phase A 站点核验与文档 + Phase B 文档站源/本地校验/示例链接核验 + Phase C 授权并接入 `pages.yml` `/docs-site/`） | Phase A：主站验收入口/3 示例页/编辑器/资产/清单与 PR 预览站逐条 HTTP 实测 200（§5.1）；Pages Range 206 实测（§5.2）；示例稳定性证据见 #1063 e2e 基线/CI（[ci-matrix.md](./virtual-mesh-ci-matrix.md)）与回退复跑（[migration.md](./virtual-mesh-migration.md) §5）；文档覆盖接入/构建/限制/回退。**Phase B（§12）**：`docs-site/` docsify 源 + 单一来源构建/链接重写 + 静态校验 + headless 18/18 关键页/搜索/深色主题/分页/0 console·page·failed 请求；6 个公开示例地址 HTTP 200。**Phase C（§13）**：已授权并接入 `pages.yml`（PR 仅构建校验，合并 master 后自动部署到 `/docs-site/`；Phase C 合并前 `/docs-site/` 仍 404；合并后现已上线 200（2026-12-22）；旧站、`/preview/`、`/dev/` 不替换），首页/页脚/导航与 `docs/` 更新为 Phase F 当前口径；本地静态+headless+online 与 `/docs-site/` 子路径模拟通过；公开 URL 复验待合并后记录在 PR/issue #1064 | 旧站 `packages/feng3d.com` 仍为上游 2020 快照（按设计不替换）；文档站内容维护随 `docs/` 同步；真机 Android/跨平台矩阵归 #1063/#1065 |
| AC-3 | 回退路径有验证与说明 | **达成（Phase A 范围）** | [migration.md](./virtual-mesh-migration.md)（开关表、回退矩阵、迁移步骤、编辑器只读/宿主限制、兼容矩阵）；**本次复跑**：`npx vitest run packages/virtual-mesh` 19 文件/134 条通过（含回退相关 8+ 文件，§5.1）；headless Chrome 对已部署主站的 6 个回退场景实测（`?no-webgpu=1`×3、缺资产、`?streaming=0`、非 VGC 流式回退，§5.2）；既有验收 21/21、28/28、50/50、51/51（§5.3） | 真机 Android/其他浏览器回退未验证（#1063/#1065 Phase B）；不把「回退已说明+单测/无头复跑」扩展成跨平台全验证 |

---

## 9. 干净 clone 可复现命令与预期（摘要）

```sh
# 0) 依赖（Node 22）
npm ci

# 1) 包打包 / 元数据 / 安装冒烟（§2）
cd packages/virtual-mesh && npm pack --json --pack-destination <临时目录> && cd ../..
#   期望：44 文件、约 165 KB（README/package.json 改动会改变 sha256，以实际为准）；不含 test/fixtures/*.vgm/LICENSE
npm run release:dry-run -- --force --no-build --tag v0.6.0
#   期望：@feng3d/virtual-mesh 打包校验通过（44 个文件）；首次发布；不发布

# 2) 单元测试 + 回退路径（§5.1，[migration.md](./virtual-mesh-migration.md) §5.1）
npx vitest run packages/virtual-mesh
#   期望：Test Files 19 passed | 1 skipped (20)；Tests 134 passed | 1 skipped (135)

# 3) 文档与门禁（CI 同口径）
node scripts/check-docs-links.mjs              # 期望：坏链 0 条
node scripts/check-doc-refs-in-code.mjs        # 期望：失败 0
node scripts/check-doc-status-labels.mjs       # 期望：通过
node scripts/check-license-compliance.mjs      # 期望：通过（未改动）
node scripts/check-package-counts.mjs          # 期望：通过（未改动包数量表述）
node scripts/check-docs-site.mjs               # 文档站静态校验（Phase B；期望 PASS）
node scripts/check-docs-site.mjs --browser     # 可选：本地静态服务 + headless 校验（需 Playwright/Chrome）
npm run lint:ci && npm run lint:examples
npm run types:packages

# 4) 站点/链接核对（§5.1–§5.2；公网实测时间 2026-12-17 02:09:37Z–02:10:20Z）
#   对表内 URL 逐个 GET/带 Range GET，期望状态列一致；报告见 PR 正文链接核对表
```

- 本 PR 的 CI 结果、链接核对表（含文档/PR/证据 raw 链接）与完整验收正文见 PR #1110 正文（`Refs #1064`，不关闭 issue；Phase C 文档站已授权并接入 `pages.yml`，合并后自动部署 `/docs-site/`）。
- 未执行项：`npm publish` / tag / Release workflow / 外部站点部署（均需授权）；10M+ 大资产复测未在本批重跑（引用既有 #1055/#1063/#1075 证据并注明口径）。

---

## 10. 风险 → 后续（登记项）

| 风险 / 待决项 | 影响 | 后续 / 责任 |
|---|---|---|
| 未授权发布 / 首次发布版本号选择 | #1064 AC-1 未闭合；用户暂时 `npm i` 不到该包 | 维护者决定是否发布、首发版本（tag 流程 vs 独立 semver）与是否包含许可文件；授权后按 §4 执行 |
| 许可/第三方声明未随 npm 包 | 若下游要求包内自带许可文本则需补充 | 维护者决定是否在首次发布前复制/纳入根级 `LICENSE`/`LICENSE-APACHE-2.0`/`THIRD_PARTY_NOTICES.md`；本批按非商用口径未新增 |
| 合并后主站 Pages 标题/文档未复验 | 线上仍是旧标题，直到 master 推送触发 Pages 重建 | 合并后打开 <https://feng3d-labs.github.io/feng3d/preview/> 核对 3 个页面标题、资产与 Range 206（§4.3） |
| 公开文档主站根（`/`）仍为 2020 快照 | 官网访客在根路径看不到 M2 虚拟几何文档 | **Phase C（2026-12-22 授权）已接入 `pages.yml` 部署到 `/docs-site/`（PR 仅构建校验，合并 master 后自动部署；Phase C 合并前 `/docs-site/` 仍 404；合并后现已上线 200（2026-12-22）；旧站、`/preview/`、`/dev/` 不替换）**；`packages/feng3d.com` 旧站按设计保持不变；文档站维护/回滚见 [docs-site.md](./virtual-mesh-docs-site.md) §7 |
| 部分阶段文档计数滞后（如 tests.md 早期读数） | 读者可能看到旧测试计数 | 本批已在用户指南/发布文档统一给出当前实测读数；逐份回填留 Phase B 文档同步 |
| 下游打包器要求（源码发布 TS） | 纯 Node/旧构建工具无法直接使用 | 文档明确要求 Vite 等支持 TS 源码的打包器；是否产出 `lib/`/`dist/` 属仓库级发布策略决策，不在本批擅改 |
| 跨平台/移动端/大资产验证缺口 | 不能承诺全平台可用/性能 | 归 #1063/#1065 Phase B；本批不虚报 |
| 发布误操作风险（`--bump-all` 全仓发布、npm 版本不可覆盖） | 可能误发其他包或发错版本 | §4.1 先 `release:dry-run` 核对版本台账与 tarball；优先用 `workflow_dispatch` 的 `dry_run` 预演；授权与范围由维护者确认 |

---

## 11. 相关文档与来源

- 使用入口/文档索引：[virtual-mesh-user-guide.md](./virtual-mesh-user-guide.md) §11
- 迁移/回退与本次验证记录：[virtual-mesh-migration.md](./virtual-mesh-migration.md)
- 变更记录：[releases/virtual-mesh-changelog.md](./releases/virtual-mesh-changelog.md)
- 仓库发布/Pages/预览规则：[CI.md](./CI.md) §3–§5、§8；[AGENTS.md](../AGENTS.md) §16
- 许可合规现状：[virtual-mesh-compliance.md](./virtual-mesh-compliance.md)；根 `LICENSE` / `LICENSE-APACHE-2.0` / `THIRD_PARTY_NOTICES.md`（保留不动）
- 本批改动文件：`packages/virtual-mesh/package.json`（仅 description/repository 元数据）、`packages/virtual-mesh/README.md`、`packages/feng3d/examples/README.md`、三个示例页 `<title>`、`docs/virtual-mesh-user-guide.md`、`docs/virtual-mesh-migration.md`、`docs/virtual-mesh-release.md`、`docs/releases/virtual-mesh-changelog.md`、`docs/README.md`、根 `README.md`（索引行）；**无运行时逻辑、无测试/CI 配置、无许可文件改动**。

---

## 12. Phase B 补充（2026-12-17）：docsify 文档站源就绪（Phase B 历史快照；Phase C 授权部署见 §13）

> 本节为 #1064 **Phase B**（文档站内容与配置就绪）历史快照汇总；完整说明、结构与结果表见 [virtual-mesh-docs-site.md](./virtual-mesh-docs-site.md)。**Phase B 当时未 `npm publish`、未推 tag、未改 `pages.yml` 对外部署、未改 `packages/feng3d.com`、未改许可文件/`dist` 决策**；当前 Phase C（2026-12-22）已授权并接入 `pages.yml` `/docs-site/`（PR 仅构建校验，合并 master 后自动部署；Phase C 合并前 `/docs-site/` 仍 404；合并后现已上线 200（2026-12-22）；见 §13），npm 发布仍未授权。

- **文档站源**：仓库新增 `docs-site/`（`index.html`、`_sidebar.md`、`_navbar.md`、`_coverpage.md`、首页 `README.md`、`assets/docs-site.{js,css}`）；docsify 配置 `basePath: './docs'`、`loadSidebar`/`loadNavbar`/`coverpage`、`noEmoji: true`、搜索、浅色/深色主题切换、上一页/下一页分页、页脚；运行时复用 `packages/feng3d.com/libs`（不在仓库复制第二份运行时）。
- **单一来源与构建**：`scripts/build-docs-site.mjs` 同步仓库 `docs/**`（58 个源 Markdown 页面 → 产物 59 页 + 104 个资产；`docs/README.md` 输出为文档中心 `docs-center.md`，站点首页由 `docs-site/README.md` 生成），按确定性规则改写链接（docs 树内 `.md` → docs 根相对路由、图片保留相对路径、仓库其他文件/非 md/目录 → GitHub blob/tree URL）；产物 `tmp/docs-site-dist/` 不入库、不部署。
- **校验**：`scripts/check-docs-site.mjs`（静态 / `--browser` 本地静态服务 + headless / `--online` 示例链接 200 / `--serve` 本地预览 / `--report-json` / `--screenshots`）。实测（**Phase B 2026-12-17 历史快照；当前验证见 §13**）：静态 PASS（74 个产物 Markdown 文件/866 内部链接/0 坏链/导航覆盖 16 项/D 盘路径 0）；headless PASS（18/18 关键页、侧边栏 40 链接、6/6 公开示例链接在 DOM、搜索「虚拟几何」8 条结果、深色主题切换、上一页/下一页、0 console·page·failed 请求、6 张 1440×900 截图）；6 个公开示例地址 HTTP 200（2026-12-17 实测）。
- **内容同步**：新增 [virtual-mesh-docs-site.md](./virtual-mesh-docs-site.md) 与文档站首页；更新 [virtual-mesh-user-guide.md](./virtual-mesh-user-guide.md)（发布/文档边界与文档索引）、[virtual-mesh-migration.md](./virtual-mesh-migration.md)（Phase B/C 已合并边界：编辑器主视口虚拟几何/共享深度光照阴影/宿主 Range 206/导入到项目/资源浏览器；历史复跑标注）、本文件、[变更记录](./releases/virtual-mesh-changelog.md)、[docs/README.md](./README.md) 与根 `README.md`。
- **CI 接入（只构建校验、不发布）**：`.github/workflows/ci.yml` 的 `virtual-mesh-e2e` job 在 Playwright chromium 安装后新增 `node scripts/check-docs-site.mjs && node scripts/check-docs-site.mjs --browser` 步骤（复用该 job 的 chromium，不访问外部示例链接、不部署/不发布）；`pages.yml` **未改**；`scripts/check-docs-links.mjs` 的 `SKIP_PATHS` 增加 `docs-site`（docsify 根相对路由由 `check-docs-site.mjs` 在产物上校验）。
- **未做/待授权**：实际 `npm publish`/推 tag/对外部署文档站（负责人 2026-12-17 决定暂不发布，保持发布就绪）；`pages.yml` 接入 `docs-site/` 与合并后公开 URL 复验；发布包许可/第三方声明与 `dist` 决策。AC 状态见 [virtual-mesh-docs-site.md](./virtual-mesh-docs-site.md) §7.3。
- **Phase B 改动文件**：新增 `docs-site/**`、`scripts/build-docs-site.mjs`、`scripts/check-docs-site.mjs`、`docs/virtual-mesh-docs-site.md`；修改 `docs/virtual-mesh-user-guide.md`、`docs/virtual-mesh-migration.md`、`docs/virtual-mesh-release.md`、`docs/releases/virtual-mesh-changelog.md`、`docs/README.md`、`README.md`、`scripts/check-docs-links.mjs`、`scripts/check-duplicate-implementations.mjs`（`ALLOWED_ROOT_DIRS` 登记 `docs-site` 为合法一级目录并写明理由）、`.github/workflows/ci.yml`；**无运行时/渲染/测试/许可文件/发布字段改动**。

---

## 13. Phase C 补充（2026-12-22，负责人授权部署）：虚拟几何文档站接入 Pages `/docs-site/`

> 本节为 #1064 **Phase C**（负责人 2026-12-22 答复「#1064 发布/文档站部署 → 授权部署」）记录：**已授权且 `.github/workflows/pages.yml` 已接入 `/docs-site/`；PR 仅构建校验，合并 master 后由 Deploy pages 自动部署；Phase C 合并前 `/docs-site/` 仍 404；合并后现已上线 200（2026-12-22）；旧站 `/`、`/preview/`、`/dev/` 不替换；`@feng3d/virtual-mesh` 不发布 npm、不推 tag**（2026-12-17 决定保持发布就绪；发布包许可/第三方声明与 `dist` 决策待维护者决定）。#1064 保持 OPEN：AC-2 的 Phase C 实现/本地与 PR 构建验证已达成，公开 URL 复验待合并后记录在 PR/issue #1064；AC-1 npm 发布待另行授权。

- **部署方式**：`.github/workflows/pages.yml` 在 master 推送 / `workflow_dispatch` 时，于组装步骤执行 `node scripts/check-docs-site.mjs`（构建 `docs-site/` + `docs/` 单一来源到 `tmp/docs-site-dist` 并静态校验），校验 `tmp/docs-site-dist/index.html` 与 `tmp/docs-site-dist/docs` 目录存在（workflow 使用 `[ -d tmp/docs-site-dist/docs ]`；首页 `docs/README.md` 由 `check-docs-site` 校验）后复制到 `_site/docs-site/`（含 `.nojekyll`），与正式站根（`packages/feng3d.com` 旧站，保持不变）、`/preview/`（引擎/WebGPU/编辑器示例）、`/dev/` 一起由 Deploy pages 部署；`on.pull_request.paths` 增加 `docs-site/**`、`docs/**`、`scripts/build-docs-site.mjs`、`scripts/check-docs-site.mjs`，**PR 仅构建校验、不部署**；`/preview/` 入口页新增「虚拟几何文档站」链接（`../docs-site/`）。构建产物缺入口时步骤失败，不覆盖线上。
- **公开地址（合并 master 后生效）**：<https://feng3d-labs.github.io/feng3d/docs-site/>（首页/封面/关键页/搜索/深色主题/分页；`docs-site/` + 仓库 `docs/` 单一来源同步，含 Phase F 当前口径）。Phase C 合并前 `/docs-site/` 仍 404；合并后现已上线 200（2026-12-22）；旧站根 <https://feng3d-labs.github.io/feng3d/> 仍为 `packages/feng3d.com` 2020 快照（不替换），`/preview/` 示例地址保持不变。
- **内容同步**：`docs-site/` 封面/页脚/导航去掉「未对外发布」表述并指向 `/docs-site/` 公开地址（合并后生效）；`docs-site/README.md` 更新为 Phase F 当前口径（已合并能力/示例/已知边界/发布流程/计数 52 文件 / 378 通过 + 4 skip、全仓 495 文件 / 5,270 通过 + 5 skip、浏览器验收 78/78）；`docs/virtual-mesh-docs-site.md` §7 更新为授权/接入状态 + 配置 + 回滚；用户指南/发布说明/CI/变更记录同步。
- **本地验证（2026-12-22，Node v22.24.0 / Chrome 159 headless；最新可复核报告 pinned 到 PR）**：`node scripts/check-docs-site.mjs --browser --online` 通过（静态：必需产物/配置/单一来源 60→61 页/站内 Markdown 链接 913 条/0 坏链/导航覆盖 sidebar 40、navbar 7、cover 4、home 44；headless：18/18 页面、搜索、深色主题、分页、0 console/page/failed/外部请求；6/6 公开示例链接 200；6 张 1440×900 截图）；`/docs-site/` 子路径模拟（`_site` 根 + `docs-site/` 子目录）headless 通过（标题、封面公开地址、首页、流式页 Phase F 内容、页脚、43 个 `/docs-site/` 前缀请求、0 error）。报告记录 `gitHead`/`workingTreeDirty`。
- **线上复验与回滚**：**合并 master 后**由 Deploy pages 自动部署；届时复验 `/docs-site/` 首页/关键页/资源 200、旧站 `/` 与 `/preview/`/`/dev/` 200、`.vgc`/`.vwp1` Range `bytes=0-255` → 206，记录写入 PR 与 issue #1064 评论。回滚步骤（仅撤文档站 / 整站回退 / 内容回滚 / 验证）见 [virtual-mesh-docs-site.md](./virtual-mesh-docs-site.md) §7.3：revert `pages.yml` 文档站块即可让 `/docs-site/` 回到 404，旧站与 `/preview/`/`/dev/` 不受影响。
- **本批改动文件**：`.github/workflows/pages.yml`、`docs-site/{README.md,_coverpage.md,_sidebar.md,assets/docs-site.js}`、`scripts/{build-docs-site.mjs,check-docs-site.mjs}`（注释/日志措辞与报告 git 元数据）、`docs/{virtual-mesh-docs-site.md,virtual-mesh-release.md,virtual-mesh-user-guide.md,CI.md,releases/virtual-mesh-changelog.md}`；**无运行时/渲染/测试代码改动、无许可文件改动、无 npm publish/tag**。
