# feng3d PR 截图与证据托管分支（`pr-screenshots`）

本分支是 feng3d **Virtual Geometry（VM）原型冲刺 / PR 验收**专用的截图与证据托管分支，是一个与源码主仓历史无关的 **orphan 分支**（仅承载证据文件，不承载引擎源码）。

> English: `pr-screenshots` is an orphan branch that hosts screenshots, logs and acceptance evidence for feng3d Virtual Geometry (VM) prototype sprints and PRs. Commit and push evidence directly to this branch; never open a PR from it, never merge it into `master`, and never force-push.

## 重要约定（务必遵守）

1. **只放证据**：本分支仅用于存放 PR / issue 的截图、日志、报告等验收证据，不放置业务源码或构建产物。
2. **直接提交、不合并**：证据直接提交并推送到本分支（`git push origin HEAD:pr-screenshots`），**不向本分支开 PR，也绝不把本分支合并进 `master`**。请勿将本分支并入 `master`，也不要把这些截图 / 大文件提交进 `master` 或功能分支（除非对应文档明确引用）。
3. **只追加、不重写**：历史提交只追加不重写，**不要 force push**；推送前先同步远端，若被拒先 `fetch` 再 `rebase`，保持 fast-forward。
4. **按 commit SHA 固定引用**：图片/文件通常按 `pr-screenshots` 上的具体 commit SHA pin 链接引用，避免分支继续前进导致 PR/issue 中的链接指向漂移。示例：
   - Raw 链接：`https://raw.githubusercontent.com/feng3d-labs/feng3d/<pr-screenshots-commit>/<目录>/<file>`
   - GitHub Blob 链接：`https://github.com/feng3d-labs/feng3d/blob/<pr-screenshots-commit>/<目录>/<file>`
   - 例如（以实际 commit 替换 `<sha>`）：`https://raw.githubusercontent.com/feng3d-labs/feng3d/<sha>/1054/1054-01-overview-hud.png`

## 目录约定

- 按 **issue / PR 编号** 分目录，例如 `1052/`、`1054/`、`1055/`、`1066/` 等；每个目录对应该 issue / PR 的验收截图、数据表与日志。
- **已有目录只增不改**：新证据只新增文件，不覆盖已有验收证据；如需更新，新增文件名或版本号（如 `xxx-v2.png`）并在对应 PR/issue 中记录说明。

### 现有目录清单

以 `pr-screenshots` 当前树为准：

| 目录 | 内容说明 |
| --- | --- |
| `1052/` | issue #1052 文档 / 架构证据：架构图、数据流图、文档渲染预览与示例冒烟截图（`architecture.png`、`dataflow.png`、`doc-render-ac.png`、`doc-render-contracts.png`、`doc-render-tables.png`、`example-smoke.png`）。 |
| `1054/` | issue #1054 WebGPU Virtual Mesh 能力 spike 的验收证据：T1–T6 各项 HUD / 渲染截图（`1054-*.png`），以及浏览器控制台日志 `console-log.txt`、完整运行日志 `run.log`、结构化报告 `report.json`。 |

> 新目录按上述编号规则直接新增，并在此表中补充说明。

## 文件要求

- **禁止敏感信息**：不得包含 token / 密钥、个人本地绝对路径、浏览器 cookie、账号信息等。日志与 JSON 需脱敏（去掉本地路径前缀、主机名、用户名等）。
- **截图需附 caption 元数据**：每张截图应记录拍摄日期、对应源码 commit、运行环境（如 Chrome 159 / Windows / RTX 3070）及用途说明；可在文件名、同目录说明文件或对应 PR 评论中注明。
- **文件命名**：建议 `<issue>-<序号>-<主题>.png`（如 `1054-01-overview-hud.png`），日志与报告使用可读的稳定文件名。
- **不要放源码 / 构建产物**：本分支不放引擎源码、依赖包、`dist/`、coverage 等构建或临时产物；证据之外的改动请走正常分支与 PR 流程。

## 维护者与来源

- 本分支证据由 **feng-pc-助理** 及其 worker 生成并提交。
- 审核员 / 督办仅对本分支内容做**只读核对**，不修改已有证据。
- PR 中引用方式示例（建议 pin 到具体 SHA）：

```markdown
![#1054 spike 总览](https://raw.githubusercontent.com/feng3d-labs/feng3d/<pr-screenshots-commit>/1054/1054-01-overview-hud.png)
```

或：

```markdown
[#1054 运行报告](https://github.com/feng3d-labs/feng3d/blob/<pr-screenshots-commit>/1054/report.json)
```

---

维护提示：修改本 README 或新增证据后，直接提交并推送到 `pr-screenshots`（普通 fast-forward push），不要开 PR、不要合并、不要 force push。
