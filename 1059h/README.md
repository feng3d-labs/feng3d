# #1059 Phase F-B Phase 2 — GPU 虚拟地址/多级页表 浏览器验收证据（1059h）

- **绑定仓库 head**：`73b78290b24656689f24190ac4b04d5e4b63d2a1`（base master `b7c88fda3`；分支 `feat/virtual-mesh-1059-virtual-memory-phase2`）
- **干净树**：`workingTreeDirty=false`（采集时 `git status --porcelain --untracked-files=all` 为空，含 untracked、不含 .gitignore 忽略项；报告记录 `meta.cleanTreeCheck`）
- **证据提交**：`pr-screenshots@1af4543`（短 SHA；本目录 `1059h/`，完整 40 位 SHA 见 PR 正文/manifest 或 GitHub API）
- **环境**：win32/x64 · Node v20.19.0 · Chromium/159.0.8154.60 headless（Playwright chromium，system chrome）· adapterInfo `nvidia / ampere /  / `（**具体 GPU 型号未由 report 采集**，仅可证 NVIDIA Ampere）· viewport 1440×840 DPR=1
- **采集命令**（仓库根，干净树）：
  ```sh
  node scripts/verify-virtual-mesh-virtual-memory-phase2.mjs --out tmp/vm-phase2-browser --port 3057
  ```
- **场景**：同一 VWP1 世界包 `world_demo.vwp1`（3 资产 / 4 VTC1 贴图 / 3 实例 / 3 runtime）；baseline `streaming=1&bc=1`（现有共享 GPU 4 KB 页池）vs Phase 2 `streaming=1&bc=1&vm=1`（GPU 虚拟地址/多级页表桥接，显式 opt-in）；同相机（default 视角，autoRotate=false，HUD 隐藏），同机同 headless 浏览器顺序采集。
- **检查结果**：**43/43 PASS，0 failed**；两用例 0 console/page/validation/requestFailed error（`zeroErrors` 纳入 requestFailed，另有独立 `zeroRequestFailures` 检查）；验证项列表见 `report.json#checks`。
- **画面（0 回归）**：两用例 `#webgpu` 截图 1440×840、非背景 14.6%（meanLuminance 21.55），PNG 字节完全一致：297471 B / sha256 `c357f8a922e8bb0f9f3b1e8766bf7d97b6461f29b68abaad89c42c42724007cb`；逐像素差异 **0 / 1209600**（mean=0、p95=0、max=0；阈值 mean≤0.5 / p95≤2 / differing≤0.05%）。
- **GPU bytes/元数据**：
  - `getDeviceBufferStats().bufferMemory`：off 27754972 B → on 28017116 B，差值 **262144 B** = 页表缓冲容量（maxTables 64 × 4096 B）；
  - 共享页池 `gpuBufferBytes` 两用例均 8383488 B（未复制页池显存）；页表实际使用 16384 B（4 页表页 = root+L1+L2+L3）；同步 5 次 / 写 8 页表页 / 32768 B；
  - 映射页 **5** = 共享页池驻留页 **5**（3 owners），物理页槽在用 5/峰值 5，reconcile 漂移 0，桥接 errors=0；
  - 反馈调用 9 次 / 触达 12 / 命中 10 / 缺页 2，驻留未映射 0；ghost bypass 9 次 / 跳过祖先 3 / 旁路页 6 / 祖先误映射 0。
- **查表正确性/耗时**（真实 GPU compute 执行 TSL 查表着色器）：
  - CPU 镜像校验：checked=11 valid=10 unmapped=1 mismatches=0；
  - GPU 页表缓冲回读 262144 B 与 CPU 序列化 mismatches=0；查表 8 查询（6 valid / 2 unmapped）mismatches=0；generation 检查 5 页 mismatches=0；shader 编译 errors=0 warnings=0；
  - 微基准（16384 查询 × 4 repeats，同 VA 集合）：本次 pinned 采集 GPU compute 3.30 ms（≈50.35 ns/query）+ 回读 3.30 ms；CPU translate 6.20 ms（≈94.60 ns/query）；本次约 1.88× CPU translate。多次采集权威范围：GPU compute 2.5–4.5 ms（≈35–75 ns/query）+ 回读 1.5–5.0 ms，CPU translate 5.0–11.0 ms（≈90–170 ns/query），GPU 约 1.2–4.0× CPU translate（与仓库 `docs/benchmarks/1059h-virtual-memory-phase2-summary.json` 及文档一致，逐次精确值以 pinned report 为准）。**单机单次采集**，非跨 GPU 矩阵，不代表端到端渲染必然提速。
- **帧时间**（收敛后稳态 120 帧 requestRender，rAF 间隔）：off p50 16.6 / p95 18.7 ms；on p50 16.6 / p95 17.5 ms（阈值 on p95 ≤ off p95×1.5+4 ms）；加载/收敛期采样（off 93 帧 / on 63 帧）样本数随收敛轮次/网络波动，不作比例判据。
- **workerJobs / 主线程阻塞**：世界流式 `workerJobs=4`、共享解码池 `totalJobs=4`、贴图 mip `workerJobs=4`、decode `workerJobs=0`（`bc=1` 直传不 RGBA8 解码）；`mainThreadBlockMs`：世界主线程解码 0 ms、贴图 mip 0 ms、贴图 decode 0 ms。
- **释放**：`dispose()` 后 `virtualMemory.disposed=true`、`pageTable.disposed=true`、共享页池 `residentPages=0` / `owners=0` / `usedBytes=13312 B`（仅哑页块），无新增错误。
- **限制/结论**：Phase 2 为显式 opt-in（`?vm=1`），默认共享页池渲染路径不替换（本场景稳态帧时间无改善；额外固定 256 KiB 页表元数据缓冲；WebGPU 无硬件 VA/物理绑定未解除；实时世界 5 驻留页/0 淘汰，淘汰/重装/remap generation/stale 由单测覆盖；空页表 `compact()`/显存回收查询留后续）；单机 Chrome headless / NVIDIA Ampere（adapterInfo 仅 nvidia/ampere，具体型号未由 report 采集），非跨 GPU/移动端矩阵。完整口径见仓库 `docs/virtual-mesh-virtual-memory.md`、`docs/virtual-mesh-streaming.md` §9.8、`docs/virtual-mesh-tests.md` §22。
- **文件清单**（本目录）：`report.json`（完整报告含 43 项 checks/原始统计/console 捕获）、`vm-off.png`、`vm-on.png`、`README.md`、`manifest.json`。
