# feng3d M2 #1063 工程化 Phase B 证据（PR #1092）

- Issue：[feng3d-labs/feng3d#1063](https://github.com/feng3d-labs/feng3d/issues/1063)（保持 OPEN；Phase C 剩余）
- PR：[feng3d-labs/feng3d#1092](https://github.com/feng3d-labs/feng3d/pull/1092)（Draft；Refs #1063，不关闭）
- 分支：`feat/virtual-mesh-m2p2-engineering`；PR head `5a350707715adca950016298976c342282e260ca`（含 master `e3a642bc1` 合并）；权威基准采样 commit `17f26db7bd5279a2b918578d42fab9b60658c304`；CI PR merge ref `866fc4958b7e625aefe42d7c9a517b9d38aebf92`
- CI run：[49992194765](https://github.com/feng3d-labs/feng3d/actions/runs/49992194765)（PR event）
- 证据托管：`pr-screenshots` 分支 `1063b/` 目录（仅新增本目录，不改旧目录、不 force）

## 目录

| 路径 | 说明 |
|---|---|
| `baselines/*.png` | 7 张真实 GPU e2e 视觉基线（1440×840 DPR=1；headless Chrome 159 + NVIDIA RTX 3070） |
| `hud/hud-*.png` | 新场景带 HUD/回退提示的 headless 截图（WorldDemo、WorldDemoFallback、StreamingDemoFallback、DemoVisBuffer） |
| `image-stats.json` / `baseline-index.json` | 截图尺寸/字节/亮像素/高亮/平均 RGB 与基线 sha256 |
| `bench.json` / `bench2.json` | 干净 head `17f26db7b` 两次独立权威基准运行（均 29/29 PASS、`workingTreeDirtyAtRun=false`） |
| `compare2.json` | 权威基线对比：硬门禁 15/15 + 性能阈值 22/22 PASS |
| `bench-edge.json` / `compare-edge.json` / `bench-edge.log` | Edge 159.0.4402.55 clean head 记录（29/29；硬门禁 12/12；性能 22 项 `SKIP(cross-env)`） |
| `bench-swiftshader.json` / `compare-swiftshader.json` / `bench-swiftshader.log` | SwiftShader 软件渲染记录（29/29；硬门禁 12/12；性能 22 项 `SKIP(software-renderer)`） |
| `logs/pw-update.log` / `pw-verify-1.log` / `pw-verify-2.log` | 本地 e2e 基线生成 + 连续两次校验（均 8 passed） |
| `logs/pw-edge.log` / `pw-d3d12.log` / `pw-swiftshader.log` | Edge / 强制 D3D12 / 强制 SwiftShader 校验（均 8 passed） |
| `logs/pw-handoff.log` | 本地等价资产 artifact 浏览器交接（2 passed） |
| `logs/full-vitest-merged.log` | 合并 master #1091 后本机全量 vitest（460 passed files + 3 skipped / 5054 passed + 4 skipped） |
| `logs/world-package.log` | 世界包确定性生成 + `verify-vwp1` 全量解码日志 |
| `ci/asset-pipeline-report.json` / `ci/asset-pipeline-run.log` | CI `virtual-mesh-assets` job 上传的权威资产报告与运行日志（`meta.gitHead=866fc495…`、`workingTreeDirtyAtRun=false`、16/16 PASS） |
| `ci/handoff-verify.log` | 对 CI artifact 运行 `verify-virtual-mesh-asset-handoff.mjs --expect-head … --require-clean` 的 16/16 PASS 输出 |
| `ci/log-<job>.txt` | CI 资产/交接 e2e/质量门禁/编辑器 job 日志（脱敏） |

## 截图统计（headless Playwright，1440×840，无可见窗口/弹窗）

| 文件 | 用途 | 尺寸 | 字节 | 亮像素（RGB 和 >50） | 占比 | 高亮（>160） | 平均 RGB 和 |
|---|---|---|---:|---:|---:|---:|---:|
| `baselines/VirtualMeshDemo.png` | Demo 默认全貌（既有） | 1440×840 | 251,250 | 161,703 | 13.37% | 106,831 | 55.15 |
| `baselines/VirtualMeshDemoVisBuffer.png` | Demo VisBuffer 调试视图 | 1440×840 | 347,419 | 475,633 | 39.32% | 475,633 | 199.68 |
| `baselines/VirtualMeshDemoOcclusion.png` | Demo Hi-Z 遮挡调试视图 | 1440×840 | 460,379 | 475,633 | 39.32% | 475,633 | 140.76 |
| `baselines/VirtualMeshMetricsDemo.png` | Metrics 视角 A（既有） | 1440×840 | 251,250 | 161,703 | 13.37% | 106,831 | 55.15 |
| `baselines/VirtualMeshStreamingDemo.png` | Streaming near 收敛后（既有） | 1440×840 | 510,854 | 1,209,600 | 100.00% | 784,459 | 222.95 |
| `baselines/VirtualMeshWorldDemo.png` | WorldDemo PBR 世界包 | 1440×840 | 212,292 | 70,633 | 5.84% | 5,692 | 33.19 |
| `baselines/VirtualMeshWorldDemoFallback.png` | WorldDemo 回退单资产 | 1440×840 | 384,450 | 302,990 | 25.05% | 185,720 | 74.87 |
| `hud/hud-VirtualMeshWorldDemo.png` | WorldDemo HUD 截图 | 1440×840 | 318,405 | 163,105 | 13.48% | 92,156 | 62.65 |
| `hud/hud-VirtualMeshWorldDemoFallback.png` | WorldDemo 回退提示 HUD | 1440×840 | 404,046 | 331,262 | 27.39% | 193,502 | 82.99 |
| `hud/hud-VirtualMeshStreamingDemoFallback.png` | Streaming 无 WebGPU 回退提示 | 1440×840 | 13,737 | 11,587 | 0.96% | 9,027 | 34.75 |
| `hud/hud-VirtualMeshDemoVisBuffer.png` | Demo VisBuffer HUD 截图 | 1440×840 | 469,623 | 579,601 | 47.92% | 468,518 | 204.38 |

## 脱敏说明

- 本目录所有 JSON/日志/README 由脱敏脚本处理：仓库根替换为 `<repo>/`，本机/runner 绝对路径（Windows 盘符路径与 POSIX 用户/临时目录）替换为 `<local-path>`，本地端口替换为 `<local-port>`；ANSI 转义序列已去除。
- 上传前扫描确认：文本证据中 Windows 盘符路径、POSIX runner/用户/临时目录路径、本机盘符路径字符命中 0。
- 仓库文档与 PR 正文无 Windows 盘符绝对路径；仓库内不含本证据目录（仅 `pr-screenshots` 分支 `1063b/`）。
