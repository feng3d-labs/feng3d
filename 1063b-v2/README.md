# feng3d M2 #1063 工程化 Phase B 审核修复证据 v2（PR #1092）

- Issue：[feng3d-labs/feng3d#1063](https://github.com/feng3d-labs/feng3d/issues/1063)（保持 OPEN；Phase B 部分/主体交付，剩余转 Phase C）
- PR：[feng3d-labs/feng3d#1092](https://github.com/feng3d-labs/feng3d/pull/1092)（审核修复后转 Ready；未合并，送审核员按新 head 复审）
- 最终 head：`6191edb7aef26f17044e58acf30fc5591bb80801`
- **最终权威基线采样 commit：`68854b9b48808236b8692f06596ee77dc6316b51`**（工作树干净、`workingTreeDirtyAtRun=false`；该 commit 已包含 `5a3507077` 合并 origin/master `e3a642bc1`/#1091 与 `0c137b427` 合并 origin/master `8050f4afb`/#1093）
- 采样后仅基线/CSV/文档/证据提交：`git diff 68854b9b4..6191edb7a --stat -- packages/virtual-mesh/src` 为空（见 `git-diff-zero-runtime.txt`）；基线 diff 摘要见 `baseline-diff-summary.txt`
- 最终 CI run：[50001749562](https://github.com/feng3d-labs/feng3d/actions/runs/50001749562)（head `6191edb7a`；5 job 全绿：质量门禁 4m45s、资产 31 s、e2e+交接 2m22s、编辑器（lint+类型）44 s、编辑器（browser e2e）3m54s；PR preview 50001749232 / Deploy pages 50001749179 success，未打 preview label → 构建 skipped）
- 历史证据目录：`pr-screenshots` 分支 `1063b/`（保留不改，`@877fa8f6`；其中 `logs/pw-*.log` 与 `bench-edge/swiftshader.log` 为旧 Windows PowerShell 重定向产生的 **UTF-16LE 历史证据**）。本目录 `1063b-v2/` 为审核修复后新增（`pr-screenshots` 新 commit，仅新增不 force），全部文本/日志均规范化 **UTF-8（无 BOM、无 NUL）** 并脱敏；旧 `pw-*.log` 的 UTF-8 重编码副本见 `legacy-logs-utf8/`。

## 目录

| 路径 | 说明 |
|---|---|
| `baselines/*.png` | 7 张真实 GPU e2e 视觉基线（1440×840 DPR=1；合并 #1093 后 `VirtualMeshWorldDemo.png` 按新画面重生成，其余 6 张逐字节未变） |
| `hud/hud-*.png` | 最终代码线（`6191edb7a`）重采的新场景 HUD/回退提示截图 4 张（headless Playwright） |
| `image-stats.json` | 截图尺寸/字节/sha256/亮像素/高亮/平均 RGB 统计 |
| `bench1.json` / `bench2.json` | 最终代码线 `68854b9b4` 两次独立权威基准运行（均 29/29 PASS、`workingTreeDirtyAtRun=false`、`gitHeadAtRun=68854b9b4…`） |
| `compare1.json` / `compare2.json` | 最终权威基线对比：硬门禁 15/15 + 性能阈值 22/22 PASS（run1/run2 均通过） |
| `run1.log` / `run2.log` | 两次权威基准完整 stdout/日志（UTF-8 规范化、脱敏） |
| `bench-edge.json` / `compare-edge.json` / `bench-edge.log` | Edge 159.0.4402.55 最终代码线记录（29/29；硬门禁 12/12；性能 22 项 `SKIP(cross-env)`） |
| `bench-swiftshader.json` / `compare-swiftshader.json` / `bench-swiftshader.log` | SwiftShader 软件渲染最终代码线记录（29/29；硬门禁 12/12；性能 22 项 `SKIP(software-renderer)`） |
| `logs/pw-merged-*.log` | 最终代码线 e2e 8 场景日志（Chrome 更新/校验 8 passed；Edge 19.0 s / 强制 D3D12 17.6 s / 强制 SwiftShader 18.3 s 均 8 passed） |
| `logs/full-vitest-final.log` | 合并 #1091+#1093 后本机全量 vitest：461 passed files + 3 skipped（464）/ 5075 passed + 4 skipped（5079） |
| `logs/world-package.log` | 确定性世界包生成 + `verify-vwp1` 全量解码日志 |
| `legacy-logs-utf8/pw-*.log` | 旧 `1063b/logs/pw-*.log`（UTF-16LE）的 UTF-8 重编码副本（仅编码修复，内容为历史预演运行） |
| `ci/asset-pipeline-report.json` / `ci/asset-pipeline-run.log` | 最终 head CI run 50001749562 的资产报告与日志（`meta.gitHead=132e46684cbc0b62026262a2de66516e8f54af1c`（PR merge ref=`github.sha`）、`workingTreeDirtyAtRun=false`、16/16 PASS、**artifact 18 文件 / 2,753,617 B**） |
| `ci/handoff-verify.log` | 对最终 head artifact 运行 `verify-virtual-mesh-asset-handoff.mjs --expect-head 132e4668… --require-clean` 的 **16/16 PASS** 输出 |
| `ci/historical-run-49992194765-asset-report.json` | 历史 run 49992194765（head 5a3507077）资产报告（`meta.gitHead=866fc4958…`，artifact 18 文件 / 2,753,639 B） |
| `ci/historical-run-49994610386-asset-report.json` | 已审 head adda5c001 run 49994610386 资产报告（`meta.gitHead=082eb82e9c8562d531be43c61cfdf9da41799ee2`，artifact 18 文件 / 2,753,629 B） |
| `ci/final-*.txt` | 最终 head CI 5 个 job 日志（assets/e2e/quality/editor-lint+types/editor-e2e；UTF-8 规范化、脱敏） |
| `git-diff-zero-runtime.txt` | `git diff 68854b9b4..6191edb7a --stat -- packages/virtual-mesh/src` 为空（运行时零差异）+ 采样后变更仅 7 个基线/CSV/文档文件 |
| `baseline-diff-summary.txt` | 上一版基线（adda5c001）→ 最终基线（68854b9b4）22 项阈值 baseline/limit 变化、`maxRatio`/`allowance` 全部不变、5 项 note 更新 |

## 最终代码线权威基线读数（clean `68854b9b4`；run2 / run1 对照）

`Demo.loadMs` 2572 / 2444；`Metrics.loadMs` 1106 / 1041；`pipelineTotalMs` 192.7 / 194.6；`rafP50` 17.7 / 17.5；`gpuP50` 0.036 / 0.13；`Streaming.loadMs` 1240 / 1332；`firstConvergedMs` 737.9 / 743.1；`bootstrapMs` 192.4 / 200.4；`rangeRequestsTotal` 28 / 28；`rangeBytesFetched` 696,569 / 696,569；`decodedPages` 104 / 104；`workerDecodeMs` 231.3 / 246.6；`workerJobs` 27 / 27。两套读数均 29/29 PASS、比较器硬门禁 15/15 + 性能阈值 22/22 PASS；阈值 `maxRatio`/`allowance` 未变（未放宽）。Edge 记录：`Demo.loadMs=2858`、`Metrics.loadMs=1302`、`pipelineTotalMs=209.8`、`rafP50=17.9`、`gpuP50=0.036`、`Streaming.loadMs=1326`、`firstConvergedMs=778.4`、`range=28/696,569/104`。SwiftShader 记录：`gpuP50=12.264`、`rafP50=45.5`（软件耗时仅记录）。历史采样 `adda5c001`（#1091 后/#1093 前）与 `17f26db7b`（#1091 前）保留为历史记录，不再作为阈值来源（见 `docs/benchmarks/1063-virtual-mesh-bench-baseline.json` `referenceRun.history` 与 `docs/virtual-mesh-benchmark-thresholds.md` §3.2）。

## 最终 head CI 关键读数（run 50001749562）

- 质量门禁 4m45s：全量 **461 passed files + 3 skipped（464）/ 5075 passed + 4 skipped（5079）**；覆盖率 **68.56/59.34/62.75/69.56**（语句/分支/函数/行；Branches 59.34% = 16060/27060，历史 run 49994610386 为 59.03% / 15688/26573、历史 run 49992194765 为 59.02%）；虚高/包地板/分表一致通过；文档链接 **110 文件 / 1080 链接 / 坏链 0**；doc-refs **2865 文件 / 239 引用**；golden **205**；R8 **0/1**；许可 **99/0**；包数/重复实现/状态标签/workflow 行号（32）全通过。
- 虚拟几何离线资产链路 31 s：**16/16 PASS**（pipeline 1.88 s；artifact **18 文件 / 2,753,617 B**；`meta.gitHead=132e46684cbc0b62026262a2de66516e8f54af1c`；`--check-baseline` 通过：22 项性能阈值权威基线合法）。
- 虚拟几何示例 e2e + 交接 2m22s：离线校验 **16/16 PASS**、8 场景软件行为层 **8 passed（24.5 s）**、浏览器交接 **2 passed（1.1 m：WorldDemo 1.5 s + StreamingDemo 1.0 m，软件收敛等待按口径 annotation）**、cleanup 成功。
- 编辑器（lint+类型）44 s；编辑器（browser e2e）3m54s；PR preview / Deploy pages success（未打 preview label → 构建 skipped）。

## 截图统计（headless Playwright，1440×840，无可见窗口/弹窗）

| 文件 | 用途 | 尺寸 | 字节 | 亮像素（RGB 和 >50） | 占比 | 高亮（>160） | 平均 RGB 和 |
|---|---|---|---:|---:|---:|---:|---:|
| `baselines/VirtualMeshDemo.png` | Demo 默认全貌（既有，逐字节未变） | 1440×840 | 251,250 | 161,703 | 13.37% | 106,831 | 55.15 |
| `baselines/VirtualMeshDemoVisBuffer.png` | Demo VisBuffer 调试视图 | 1440×840 | 347,419 | 475,633 | 39.32% | 475,633 | 199.68 |
| `baselines/VirtualMeshDemoOcclusion.png` | Demo Hi-Z 遮挡调试视图 | 1440×840 | 460,379 | 475,633 | 39.32% | 475,633 | 140.76 |
| `baselines/VirtualMeshMetricsDemo.png` | Metrics 视角 A（既有，逐字节未变） | 1440×840 | 251,250 | 161,703 | 13.37% | 106,831 | 55.15 |
| `baselines/VirtualMeshStreamingDemo.png` | Streaming near 收敛后（既有，逐字节未变） | 1440×840 | 510,854 | 1,209,600 | 100.00% | 784,459 | 222.95 |
| `baselines/VirtualMeshWorldDemo.png` | WorldDemo PBR 世界包（合并 #1093 后重生成；sha256 `b13064dd…23467b`） | 1440×840 | 224,872 | 98,704 | 8.16% | 88,304 | 46.38 |
| `baselines/VirtualMeshWorldDemoFallback.png` | WorldDemo 回退单资产（逐字节未变） | 1440×840 | 384,450 | 302,990 | 25.05% | 185,720 | 74.87 |
| `hud/hud-VirtualMeshWorldDemo.png` | WorldDemo HUD（最终代码线） | 1440×840 | 335,120 | 191,308 | 15.82% | 174,617 | 75.83 |
| `hud/hud-VirtualMeshWorldDemoFallback.png` | WorldDemo 回退提示 HUD | 1440×840 | 404,046 | 331,262 | 27.39% | 193,502 | 82.99 |
| `hud/hud-VirtualMeshStreamingDemoFallback.png` | Streaming 无 WebGPU 回退提示 | 1440×840 | 13,737 | 11,587 | 0.96% | 9,027 | 34.75 |
| `hud/hud-VirtualMeshDemoVisBuffer.png` | Demo VisBuffer HUD | 1440×840 | 467,175 | 580,132 | 47.96% | 467,823 | 204.11 |

## 脱敏与编码说明

- 本目录全部 JSON/日志/README 已脱敏：仓库根替换为 `<repo>/`、本机/runner 绝对路径替换为 `<local-path>`、本地端口替换为 `<local-port>`、ANSI 序列去除；上传前扫描确认 Windows 盘符/POSIX runner·用户·临时目录/本机盘符路径命中 0。
- 本目录全部文本/日志为 **UTF-8（无 BOM、无 NUL）**；旧 `1063b/` 目录保留不改，其 `logs/pw-*.log` 与 `bench-edge/swiftshader.log` 为 **UTF-16LE 历史证据**，如需 UTF-8 版本见本目录 `legacy-logs-utf8/` 与重新采集的 `bench-edge.log`/`bench-swiftshader.log`。
- 仓库文档与 PR 正文 Windows 盘符绝对路径 0；仓库内不提交本证据目录（仅 7 张 e2e 基线按既有约定入库，golden 205 守护）。
