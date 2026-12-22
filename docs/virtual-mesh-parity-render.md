# 虚拟几何核心冲刺 A（#1061）：渲染 / 素材 / 画质对齐 webgpu-virtual-mesh

> 状态：**现行（2026-12-18）**。本文档记录 M2 核心冲刺 A 的交付与量化证据：GTAO 屏幕空间环境遮蔽、
> 阴影 2048² 默认（1024² 回退）、真实照片级 PBR 素材 + AVIF 运行时/默认/回退、以及同场景/10M+ 对比数据与
> 更新后的 VM 对比表。运行时/示例验收脚本：`packages/feng3d/examples/src/renderer/virtualMeshParityVerify.mjs`；
> 唯一入库量化数据：[`benchmarks/1061d-parity-metrics.json`](./benchmarks/1061d-parity-metrics.json)（`format=f3d-vm-1061d-parity-metrics/2`）。

- 分支：`feat/virtual-mesh-parity-render`（base `origin/master=2fed6f6d8`，含 #1100 Phase C）
- 关联 issue：Refs #1061（**保持 OPEN**，本批为核心冲刺 A，剩余项见 §6）、Refs #1060（真实素材/AVIF 默认链路决策，**不关闭**）
- VM 参考：webgpu-virtual-mesh commit `563e2b04`（**仅借鉴算法思路/格式语义，未复制代码或素材，未修改 VM 任何数字**）
- 环境（仅使用可证字段）：Windows 10 Pro 19045 · Intel Core i7-10700F（8c16t）· 48 GB · Node v22.24.0 ·
  Chrome 159.0.8154.60 headless · 1440×840 DPR=1 · adapter `nvidia / ampere /  /`（不写具体 GPU 型号）
- **证据绑定（v2 口径）**：证据必须绑定待审 head 的 clean checkout（`report.json` 的 `meta.gitHead` = 最终 head、
  `meta.workingTreeDirty=false`、`meta.canonicalCheck.expectedMatch=true`、`timingBoundsPass=true`）。
  证据由 `virtualMeshParityVerify.mjs --require-clean --canonical docs/benchmarks/1061d-parity-metrics.json --big --offline-metrics <离线基准.json>`
  在 clean checkout 采集；截图/报告随 `pr-screenshots` 分支 `1061-parity/` 归档（commit-pinned 链接与核对时间见 PR 正文），
  本地临时目录 `tmp/vm-parity-evidence/`（不入库）。真实素材与 10M+ 资产由 `.gitignore` 忽略、仅本地放置、验证后删除、**不入库**。
- **历史数据标注**：Phase A/B/C 的历史数据/回归（如 §1–§26 的 Phase B/C 画质数字、10M+ 550.6 MB、PBR ~13% 等）为历史归档或
  作者本地自述，**未在本 PR 以 pinned 复跑，非本轮独立验证**；本轮验收仅以 clean-head pinned `1061-parity` 报告为准。
- **数字口径**：确定性指标（像素差异/字节/PSNR/SSIM/显存/计数/相机哈希）须与 `1061d-parity-metrics.json` 的
  `expected` 与 pinned `report.json` 逐项一致；耗时/帧时随运行波动，入库 JSON/文档/正文统一引用 `timingBounds`
  验收区间，逐次原始值由脚本写入 pinned `report.json`（`timingActual` / `metrics`）并校验落入区间。

---

## 1. 结论摘要

1. **GTAO 替代 Phase C 深度 SSAO**：`scene.ssao=true`（示例 `?ssao=1` / 面板「GTAO 环境遮蔽」）现运行
   **2-pass 半分辨率 GTAO**（AO pass 重建法线 + 6 方向 × 4 步 horizon 积分 + 双边去噪 pass，5×5 双边），
   输出 2 张半分辨率 `rgba8unorm`（R=AO、GB=16-bit 压缩视深，1440×840 共 **2,419,200 B / 2.31 MiB**）；
   参数可调（`ssaoIntensity` 0..1 → horizon 强度 ×1.6；`ssaoRadius` 模型对角比例，缺省 0.015）。
   - 128 场景开/关（前景口径）：**161,578 px 变化（13.358%）**，强差异 130,131 px（10.758%），**全部为变暗**
     （darkened 130,131 / brightened 0），平均绝对差 **2.190/255**，maxDiff 173，PSNR 22.22 dB，SSIM 0.92525。
   - 尺度归一化：`modelScale=0.1/1/10` 时 AO 世界半径等比 10×，`radiusWorld / 相机距离` 恒为 **0.014152782**
     （1× 世界半径 0.198138954）；AO 强度 1.2。
   - 显存：128 场景质量显存分项 39,447,824 → **41,867,024 B**（+2,419,200 B），设备总显存 58,795,973 → 60,005,653 B。
   - 默认关闭（`ssao=false` 与 Phase B/C 像素基线一致）；MSAA 4× / overlay 共享深度时自动关闭（无自有 depth32float）。
2. **阴影默认 2048²（对齐 VM 单方向光 2048² PCF），保留 1024² 回退**：
   - 自有阴影图默认 `VM_SHADOW_MAP_SIZE=2048`（16,777,216 B depth32float），示例共享主场景 `DirectionalLight.shadowMapSize`
     同步 2048²（DirectionalLight 默认仍 1024，由示例显式设 2048；共享图由 `ShadowRenderer` 写入 `depth24plus`）；
   - 回退/对照：`scene.shadowMapSize=1024`、示例 `?shadowmap=1024` 或面板「阴影贴图 1024²（回退）」、共享光源 `shadowMapSize` 设 1024；
     `recommendQualityProfile`：high/medium/low = 2048/1024/512；
   - 2048 vs 1024（同 128 场景/同相机）：4,060 px 差异（0.336%）、强差异 804 px（0.066%）、平均绝对差 0.018/255、
     PSNR 45.28 dB、SSIM 0.99753，阴影贴图显存 **16,777,216 vs 4,194,304 B**；PCF 保持 3×3（9 tap，纹素偏移由 uniform 提供）。
3. **真实照片级 PBR 素材 + AVIF 运行时/默认/回退**：
   - 素材：Khronos glTF Sample Assets `Models/DamagedHelmet`（**CC-BY-4.0**，作者 ctxwing / theblueturtle_）；2K（2048²）与
     1K（1024²）四通道（baseColor / normal / ORM=AO+Rough+Metal / emissive），PNG / AVIF 4:4:4 / VTC1（BC1/BC5/BC4x3/BC1）三格式；
     **大素材仅本地临时放置（`.gitignore` 忽略），不入库**；本地文件清单/字节/sha256 记录在 `1061d-parity-metrics.json.assets` 与 pinned `report.json`。
   - AVIF 运行时加载（`logic/VirtualMeshTextureLoader.ts`）：浏览器 `createImageBitmap(blob, { colorSpaceConversion:'none' })`
     原生解码 AVIF/PNG（无额外 WASM/依赖），VTC1 走同步 CPU 解码；默认策略 `auto = AVIF → PNG → VTC1`，
     显式格式优先但仍保留回退；示例可切换 `?assetmat=real|procedural`（默认 `procedural` 程序化 VTC1，离线/预览零依赖）、
     `?texfmt=auto|avif|png|vtc1`、`?texres=1k|2k`；真实素材缺失/解码失败自动回退程序化 VTC1 并在 HUD 显示原因。
   - 体积（2K 4 通道）：PNG **20,358,519 B**、VTC1 **14,680,320 B**（72.11% PNG / 21.88% RGBA8）、
     **AVIF 4:4:4 1,127,042 B**（PNG 的 **5.54%**、VTC1 的 **7.68%**）；1K：PNG 5,816,766 / VTC1 3,670,272 / **AVIF 338,333 B**。
     2K AVIF 逐通道：baseColor 565,194 B / normal 113,278 B / ORM 429,563 B / emissive 19,007 B。
   - 运行时加载（4 通道并行，材质加载墙钟；验收区间见 `timingBounds`，pinned 原始值见 report）：AVIF 2K
     **150–500 ms**、VTC1 2K **350–900 ms**、PNG 2K **200–600 ms**、1K AVIF **30–150 ms**、10M+ 真实 2K AVIF **100–500 ms**。
   - 画质（128 场景渲染像素，PNG 为参考）：AVIF vs PNG 仅 **3 px 强差异（0%）**、全画布 82,176 px 有差异（6.794%）、
     平均绝对差 0.034/255、PSNR **53.46 dB**、SSIM **0.99988**；AVIF vs VTC1 强差异 9 px（0.001%）/ PSNR 51.23 dB / SSIM 0.99980；
     VTC1 vs PNG 强差异 8 px / PSNR 51.56 dB / SSIM 0.99984；1K vs 2K AVIF 强差异 4 px / PSNR 50.88 dB / SSIM 0.99969。
     离线单通道 PSNR（相对 RGBA8 源，确定性）：AVIF baseColor 39.64 / normal 44.67（法线角 0.57°）/ ORM 37.71 / emissive 52.38 dB
     （VTC1 35.21 / 53.09（0.11°）/ 45.48 / 45.77 dB）；离线编解码耗时见随证据归档的 `metrics-offline-real-pbr.json`（不纳入正文数值口径）。
   - GPU 开销：真实 2K 四通道 RGBA8+mip 使设备总显存 58,795,973 → **149,134,613 B**（纹理显存 128,053,077 B）。
4. **10M+（本地 `citadel_1024.vgm` 154,191,370 B，sha256 `a3c73822e15dce9cfe50b1545e038e4b7ba9b9c58dd76776cab2ab6d77ddd746`，不入库）**：
   全开（真实 2K AVIF + 共享 2048² 阴影 + GTAO + cubemap IBL + FXAA + 逐三角形剔除 + 共享主场景阴影）
   整页加载 **6.5–9.0 s 区间**（基线同为 6.5–9.0 s 区间；pinned 原始值见 report）；12,582,912 源三角 / 选中簇 9,700 /
   绘制三角形 1,009,043（簇剔除率 95.72%）；Hi-Z 阶段一 11,406 / 补洞 0 / 最终剔除 11,406；
   逐三角形剔除输入 1,009,043 → 可见 **419,796（58.40%，overflow 0）**、DrawIndirect `[3,419796,0,0]`；
   质量显存分项 **50,783,356 B（48.43 MiB）**（2048² 阴影 16,777,216 + Hi-Z 12,903,904 + HDR 9,676,800 + 逐三角形缓冲 8,000,048 +
   GTAO 2,419,200 + 环境 cubemap 24,576 + 其它）；设备总显存 **694,040,893 B（661.9 MiB）**（缓冲 549,210,600 / 纹理 144,830,293）；
   全开 vs 基线（程序化 PBR + 2048² 自阴影，同相机）差异 162,613 px（13.444%，强差异 162,593 / 13.442%，含真实材质/IBL/FXAA/GTAO 综合效果）。
   性能验收区间：submit p50 0.4–1.2 ms / p95 0.5–6 ms、rAF p50 15–21 ms / p95 16–22 ms、gpuDoneWait p50 2.5–7 ms / p95 3–12 ms
   （128 基线与 GTAO/真实 2K/10M+ 同区间；`gpuDoneWaitMs` 含 vsync/合成抖动，仅同机相对趋势）。
5. **验证**：`virtualMeshParityVerify.mjs --big --require-clean --canonical ...` **10/10 PASS** 且 canonicalCheck 通过
   （0 console/page/validation error；真实回退场景预期 404 网络日志不计入应用错误）；新增单测 **16 条**
   （`qualityParity.spec.ts` 8 + `textureLoaderParity.spec.ts` 8）；`vitest run packages/virtual-mesh`
   **43 files passed + 4 skipped（47）/ 351 passed + 4 skipped（355）**；`types:packages` 25 包通过；许可门禁 99 项 0 失败。
   > 合并 #1101（流式 Phase D，+`streamingPhaseD.spec.ts` 5 条）后：`virtual-mesh` **44 files passed + 4 skipped（48）/ 356 passed + 4 skipped（360）**；全仓 **485 files passed + 4 skipped（489）/ 5,237 passed + 5 skipped（5,242）**；上文 43/351 为 #1102 合并前口径，保留不改。

---

## 2. 效果与开关

| 能力 | 场景字段 / 运行时选项 | 示例 URL / UI / API | 缺省与回退 |
|---|---|---|---|
| GTAO | `ssao?: boolean`（默认 false）、`ssaoIntensity`（0.75）、`ssaoRadius`（0.015，模型对角比例） | `?ssao=1`；面板「GTAO 环境遮蔽」；`__vm.setSsao/setSsaoIntensity/setSsaoRadius/getGtaoState` | 关闭=Phase B/C 基线（不生成 AO pass）；MSAA 4×/overlay 自动关；两 pass 仅 rgba8unorm 核心格式 |
| 阴影 2048² | `shadows?: boolean`、`shadowMapSize?: number`（默认 2048；合法 256..4096） | `?shadows=1`、`?shadowmap=2048|1024`；面板「阴影贴图 2048²/1024²（回退）」；`__vm.setShadowMapSize`；共享源读取 `DirectionalLight.shadowMapSize` | 1024² 回退（4 MiB）；`shadows=false` 不采样；共享源缺失回自有图 |
| 真实 PBR 素材 | 运行时 `loadPbrMaterialFromUrls({ baseUrl, resolution, format })`、`createPbrMaterialFromPixels` | `?assetmat=real|procedural`、`?texfmt=auto|avif|png|vtc1`、`?texres=1k|2k`；面板「PBR 材质/贴图格式/分辨率」；`__vm.setMaterialSource/setTextureFormat/setTextureResolution/getMaterialInfo` | 默认 `procedural`（随仓库 128² VTC1）；`real` 缺素材/解码失败/浏览器不支持 AVIF → 自动回退程序化并在 HUD 提示；逐通道 `AVIF→PNG→VTC1` |

补充：`createVirtualMeshRuntime` 运行时 `pbrMaterial` 可传任意 `VirtualMeshPbrMaterial`；真实贴图加载结果可直接
`createPbrMaterialFromPixels()` 或在示例内通过 `loadPbrMaterialFromUrls()` 获得。示例默认保持 `procedural`，
因此干净 clone / 在线预览 / Pages 不依赖本地大资产；本地放入真实素材后即可切换验证。

---

## 3. 量化数据（1440×840 / Chrome 159.0.8154.60 headless / Node v22.24.0 / adapter `nvidia / ampere`）

> 完整 JSON：[`benchmarks/1061d-parity-metrics.json`](./benchmarks/1061d-parity-metrics.json)（唯一入库口径）。
> 所有像素对比均在前景（非背景）掩码内计算 PSNR（RGB MSE）与 SSIM（8×8 亮度窗、≥25% 前景像素的窗）；
> diff/strong 为全画面口径（阈值 `|Δr|+|Δg|+|Δb|` > 0 / > 24）；`gpuTimestampMs` 仅覆盖带 timestampQuery 的
> shade/post pass（非整帧），`gpuDoneWaitMs` 为 CPU 等待 `queue.onSubmittedWorkDone` 的整帧 GPU+队列耗时（含 vsync/合成抖动），
> 均仅作同机相对趋势、不是跨机性能承诺。相机：默认视角（fov 50 / near 0.05 / far 2000 / orbit θ=0.65 φ=1.18 radius=14 /
> target=[0.07819, 1.81298, -0.02118]），128 资产 9 个场景相机哈希一致（`b09dd5c4…`），10M+ 两场景相机哈希一致（`ade063b6…`），
> 完整相机参数/哈希与截图 sha256 记录在 pinned `report.json`。

### 3.1 128 场景（`citadel_128.vgm`，196,608 源三角 / 3,520 簇，sha256 `7c937be1…`）

| 变体 | 对基线 diff / 强差异 | 前景 meanAbsDiff | PSNR / SSIM | 变暗 / 变亮 | 加载验收区间（pinned 原始值见 report） | 质量显存分项 / 设备总显存 |
|---|---|---:|---|---:|---|---|
| 基线（PBR + 2048² 自阴影） | — | — | — | — | — | 39,447,824 B / 58,795,973 B |
| **GTAO 开（`?ssao=1`）** | 161,578 px（13.358%）/ 130,131 px（10.758%） | **2.190** | 22.22 dB / 0.92525 | 130,131 / 0 | — | 41,867,024 B（+2,419,200）/ 60,005,653 B |
| 阴影 1024² 回退（`?shadowmap=1024`） | 4,060 px（0.336%）/ 804 px（0.066%） | 0.018 | 45.28 dB / 0.99753 | 149 / 655 | — | 阴影 16,777,216 → 4,194,304 B |
| 真实 2K AVIF（`assetmat=real&texfmt=auto`，含 GTAO） | 对比 2K PNG：82,176 px 差异 / **3 px 强差异（0%）** | 0.034 | **53.46 dB / 0.99988** | 3 / 0 | 150–500 ms | 41,867,024 B / 149,134,613 B（纹理 128,053,077 B） |
| 真实 2K VTC1 | 对比 2K PNG：88,844 px / 8 px 强差异 | 0.042 | 51.56 dB / 0.99984 | 5 / 3 | 350–900 ms | 贴图字节 14,680,320 B |
| 真实 2K PNG（参考） | — | — | — | — | 200–600 ms | 贴图字节 20,358,519 B |
| 真实 1K AVIF | 对比 2K AVIF：99,819 px / 4 px 强差异 | 0.051 | 50.88 dB / 0.99969 | 3 / 1 | 30–150 ms | 贴图字节 338,333 B |

- 性能（128 基线 / GTAO / 阴影回退 / 真实 2K AVIF）：submit p50 0.4–1.2 ms、submit p95 0.5–6 ms、
  rAF p50 15–21 ms、rAF p95 16–22 ms、gpuDoneWait p50 2.5–7 ms / p95 3–12 ms（每场景 90 帧自动旋转采样 + 60 帧
  `onSubmittedWorkDone` 等待；pinned 原始 p50/p95 见 report）。
- GTAO 尺度归一化（`getPhaseCState().gtao`）：0.1×/1×/10× 世界半径 0.0198139 / 0.198139 / 1.98139，屏幕像素半径比恒
  0.014152782（pinned `report.json` `canonicalActual.gtao.scaleRatio`）。
- 真实素材缺失回退（拦截 `real/*` 为 404）：`source=fallback-procedural`、HUD notice 明确提示、程序化 VTC1 4/4 通道加载、
  page/validation/console.error 均为 0（浏览器网络 404 日志为预期）。
- 示例切换 API：`setMaterialSource('real')→setTextureFormat('vtc1')→setTextureResolution('1k')→setShadowMapSize(1024)`
  均生效（阴影状态 1024²，最终恢复 procedural/2048²），0 error。

### 3.2 真实照片级 2K / 1K 贴图离线基准（PNG / AVIF 4:4:4 / VTC1）

工具：`node tools/vgm-offline/build-real-pbr-bench.mjs --src <本地素材目录> --modules <含 sharp/@jsquash/avif 的临时目录> --out <输出目录>`
（AVIF：`@jsquash/avif@2.1.1` / libavif 1.0.1 WASM，Apache-2.0，**仅离线评估不入仓库依赖**；4:4:4 BT.709；
quality baseColor 62 / normal 66 / ORM 58 / emissive 62；VTC1：BC1 / BC5 / BC4x3 / BC1；素材：DamagedHelmet，CC-BY-4.0）。
离线结果文件随 pinned 证据归档（`metrics-offline-real-pbr.json`；与 `1061d-parity-metrics.json.offlineRealAssets` 同源）；
体积/PSNR/法线角/sha256 为确定性字段（`expected.real.offlineTotals` 纳入 canonical 校验），编解码耗时为该次离线测量（随证据归档）。

| 分辨率 | 通道 | PNG B | AVIF B | AVIF PSNR / 法线角 | VTC1 B | VTC1 PSNR / 法线角 |
|---|---|---:|---:|---|---:|---|
| 2K | baseColor | 7,013,766 | 565,194 | 39.64 dB | 2,097,216 | 35.21 dB |
| 2K | normal | 3,062,798 | 113,278 | 44.67 dB / 0.57° | 4,194,368 | 53.09 dB / 0.11° |
| 2K | ORM | 10,004,203 | 429,563 | 37.71 dB | 6,291,520 | 45.48 dB |
| 2K | emissive | 277,752 | 19,007 | 52.38 dB | 2,097,216 | 45.77 dB |
| **2K 合计** | 4 通道 | **20,358,519** | **1,127,042**（5.54%） | — | **14,680,320**（72.11%） | — |
| **1K 合计** | 4 通道 | 5,816,766 | **338,333**（5.82%） | — | 3,670,272（63.10%） | — |

- 说明：AVIF/PNG 基准是**无损 PNG**（RGBA8 像素参考），VM `compress-textures.py` 是真实 JPEG 照片→AVIF（JSON 43→21 MB ≈ −51.2%、37.5–40 dB、法线 1.91°），
  素材/源格式/分辨率/编码器（libavif 1.0.1 WASM vs avifenc CLI）不同，**不可直接横比**；
  本批 2K AVIF 体积 1.13 MB、baseColor 39.64 dB / normal 0.57° 与 VM 照片结果同量级（仅量级参考）。
- 运行时（浏览器）AVIF 解码由 Chrome 原生 `createImageBitmap` 完成；离线 Node WASM 解码较慢，仅作体积/画质评估。
- 未做 Cb-null 2 通道（VM 对 normal/ARM 置 Cb=0）与纹理 BC5/BC4x3 直传：本仓 2K 四通道保持全 RGB 4:4:4，体积可再降但
  会牺牲 ORM B 通道（金属度）/normal Z；记录为后续项（§6）。

### 3.3 10M+（本地 `citadel_1024.vgm`，154,191,370 B）

| 指标 | 全开（PBR 真实 2K AVIF + 共享 2048² 阴影 + GTAO + IBL + FXAA + triCull + 共享主场景阴影） | 基线（程序化 PBR + 2048² 自阴影） |
|---|---:|---:|
| 整页加载（goto→ready，验收区间） | **6.5–9.0 s**（区间内原始值见 report） | 6.5–9.0 s（原始值见 report） |
| 真实 2K AVIF 材质加载（验收区间） | 0.1–0.5 s（原始值见 report） | — |
| 选中簇 / 绘制三角形 | 9,700 / 1,009,043（簇剔除率 95.72%） | — |
| Hi-Z 两阶段遮挡（阶段一 / 补洞 / 最终） | 11,406 / 0 / 11,406 | — |
| 逐三角形剔除（输入 → 可见 / overflow / DrawIndirect） | 1,009,043 → **419,796（58.40%）** / 0 / `[3,419796,0,0]` | — |
| 质量显存分项 / 设备总显存 | **50,783,356 B（48.43 MiB）** / **694,040,893 B（661.9 MiB）** | — |
| 纹理显存 / 缓冲显存 | 144,830,293 B / 549,210,600 B | — |
| submit p50/p95 / rAF p50/p95（验收区间） | 0.4–1.2 / 0.5–6 ms；15–21 / 16–22 ms | 同左 |
| 画面差异（全开 vs 基线，同相机） | 162,613 px（13.444%）差异，强差异 162,593（13.442%）；meanAbsDiff 6.825；PSNR 12.08 dB；SSIM 0.1137 | — |
| 错误 | 0 console/page/validation error | 0 |

- 说明：10M+ 全开包含真实 2K 贴图 mip（纹理显存 144,830,293 B，含 HDR/cubemap 等）与共享 2048² 阴影（16,777,216 B），设备总显存明显高于
  Phase C 历史记录的 550.6 MB（后者为 128² 程序化贴图 + 1024² 阴影，历史归档非本轮复测）；**Phase C 的 10M+ 阈值（`maxQualityBytes=40 MiB`）
  为历史口径**，本批 2048² 阴影（+12 MiB）与 GTAO（+2.31 MiB）使质量分项升至 48.43 MiB，本文件与
  `1061d-parity-metrics.json` 为新口径；`1061c-quality-summary.json`/`thresholds.json` 保持历史不改（单测仍通过）。
- 10M+ 资产不入库，测量时临时放置 `packages/feng3d/examples/resources/virtual-mesh/citadel_1024.vgm`（`.gitignore` 忽略，验证后删除）；
  脚本 `--big` 自动探测 `citadel_1024.vgc`（优先）或 `.vgm`，缺失则记录 skipped。

---

## 4. 验收入口与复跑

### 4.1 本地复跑（干净 clone，Node 22）

```bash
npm ci --ignore-scripts --registry=https://registry.npmmirror.com --replace-registry-host=always
npm run build --workspace eslint-plugin-feng3d
npx vitest run packages/virtual-mesh && npm run types:packages

npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3000

# clean checkout + 本地真实素材/10M+ 资产（均 .gitignore 忽略）后：
node packages/feng3d/examples/src/renderer/virtualMeshParityVerify.mjs \
  --url http://127.0.0.1:3000/src/renderer/VirtualMeshDemo.html \
  --out ./tmp/vm-parity-evidence --screenshots ./tmp/vm-parity-evidence \
  --big --require-clean --offline-metrics tmp/real-assets/out/metrics.json \
  --canonical docs/benchmarks/1061d-parity-metrics.json
# 期望 RESULT: PASS (10/10 checks; gitHead=<当前 head>; dirty=false; canonical=expectedMatch=true,timingBoundsPass=true)
```

### 4.2 本地准备真实素材 / 10M+（不入库；`.gitignore` 已忽略）

- 真实素材：从 Khronos glTF Sample Assets `Models/DamagedHelmet/glTF`（CC-BY-4.0）获取 5 张 JPG 到本地目录（如 `tmp/real-assets/src/`），
  安装临时工具链（`sharp` + `@jsquash/avif@2.1.1`，例如 `npm install --prefix tmp/aviftools sharp @jsquash/avif@2.1.1`），执行：

```bash
node tools/vgm-offline/build-real-pbr-bench.mjs --src tmp/real-assets/src --modules tmp/aviftools \
  --out tmp/real-assets/out --copy-to packages/feng3d/examples/resources/virtual-mesh/real
```

  验证完成后删除 `packages/feng3d/examples/resources/virtual-mesh/real/`（`.gitignore` 已忽略，不入库；`tmp/` 已忽略）。
- 10M+：按 `docs/virtual-mesh-offline-pipeline.md` 生成/放置 `citadel_1024.vgm`（或 `.vgc`）到
  `packages/feng3d/examples/resources/virtual-mesh/`（`.gitignore` 已忽略），验证后删除。

### 4.3 复跑离线基准（真实素材体积/PSNR/法线角）

```bash
node tools/vgm-offline/build-real-pbr-bench.mjs --src tmp/real-assets/src --modules tmp/aviftools --out tmp/real-assets/out
```

### 4.4 截图/证据（`pr-screenshots` 分支 `1061-parity/`；commit-pinned 链接见 PR 正文）

共 **15 张 PNG**（11 画布 + 4 HUD，全部 1440×840 headless）+ `report.json` / `run.log` / `metrics-offline-real-pbr.json` / `1061d-parity-metrics.json`：

| 文件 | 用途 | 非背景像素/占比 |
|---|---|---|
| `parity-128-base-canvas.png` | 128 基线纯画布（PBR+2048² 阴影） | 161,703 / 13.37% |
| `parity-128-gtao-canvas.png` | **GTAO 开**纯画布（与基线 diff 13.358%） | 161,703 / 13.37% |
| `parity-128-shadow1024-canvas.png` | 阴影 1024² 回退纯画布 | 161,703 / 13.37% |
| `parity-128-switch-canvas.png` | 运行时切换 API 后画布（恢复 procedural/2048²） | 161,703 / 13.37% |
| `parity-real-2k-avif-canvas.png` | **真实 2K AVIF** 纯画布 | 145,745 / 12.05% |
| `parity-real-2k-vtc1-canvas.png` | 真实 2K VTC1 纯画布 | 145,720 / 12.05% |
| `parity-real-2k-png-canvas.png` | 真实 2K PNG 纯画布（参考） | 145,644 / 12.04% |
| `parity-real-1k-avif-canvas.png` | 真实 1K AVIF 纯画布 | 145,495 / 12.03% |
| `parity-real-fallback-canvas.png` | 真实素材缺失→程序化 VTC1 回退纯画布 | 161,703 / 13.37% |
| `parity-128-base-hud.png` / `parity-128-gtao-hud.png` | HUD 全量数据（基线 / GTAO） | 全页截图 |
| `parity-real-2k-avif-hud.png` | 真实 2K AVIF HUD（格式/字节/加载耗时） | 全页截图 |
| `parity-10m-all-canvas.png` / `parity-10m-all-hud.png` | 10M+ 全开纯画布 / HUD（本地资产） | 149,640 / 12.37% |
| `parity-10m-base-canvas.png` | 10M+ 基线纯画布（程序化 PBR + 2048² 自阴影） | 162,613 / 13.44% |

---

## 5. 与 webgpu-virtual-mesh 对比（更新；VM 数字仅参考、非同一资产/硬件/口径不直接横比）

| 效果/能力 | VM 参考（commit `563e2b04`） | 我们已达成（本批） | 还差什么 / 后续 |
|---|---|---|---|
| 环境遮蔽 | XeGTAO 半分辨率 2-Mip 线性深度 + LDS 双边去噪 | **2-pass 半分辨率 GTAO**（法线重建 + 6 方向×4 步 horizon + 5×5 双边深度去噪）；128 变暗 13.358%/强差异 10.758%/meanAbsDiff 2.190；尺度 0.1×/1×/10× 归一；显存 2.31 MiB；开关回退基线 | VM 2-Mip 深度金字塔 + LDS 共享内存双侧去噪、半分辨率 1-pass 打包更省带宽；后续可做 2-mip/LDS（非必须，效果已接近） |
| 阴影 | 单方向光 **2048²** + 5-tap rotated PCF（无多光源图集） | 默认 **2048²**（自阴影/示例共享主场景 DirectionalLight 2048²），3×3 PCF（9 tap，≥ VM 5-tap），1024² 回退；强差异 0.066%/PSNR 45.28 dB/SSIM 0.99753；显存 16,777,216 vs 4,194,304 B；`shadowMapSize` 可调/可回退 | 多光源阴影/图集（VM 非必须）；Phase C 10M+ 历史阈值口径未更新 |
| 真实素材 + 压缩 | 真实照片扫描世界 + AVIF 4:4:4（normal/ARM Cb-null 2 通道）+ WTX1 | **真实照片级 2K/1K PBR 四通道（DamagedHelmet，CC-BY-4.0）+ AVIF 运行时加载/默认/回退**（`createImageBitmap`，无依赖）；默认 `auto=AVIF→PNG→VTC1`；2K AVIF 1,127,042 B（PNG 5.54%、VTC1 7.68%），渲染 vs PNG 强差异 3 px/PSNR 53.46 dB/SSIM 0.99988；缺失回退程序化 VTC1 | 真实素材包不入库（仅本地/文档命令），未做 Cb-null 2 通道（可再降体积）、AVIF 默认入库/托管策略（#1060 决策）、全通道 BC 直传与 1K/2K 素材打包 |
| 材质/光照 | 编译期材质/光照 hook；5 个扫描世界 | 现有 4 通道 PBR + GGX/Smith/Schlick + 真实 2K 贴图运行时 + 默认程序化 VTC1 回退 | 与 feng3d 标准材质/PBR Texture 对象/编辑器统一（后续） |
| IBL / 天空 | 可插拔程序化天空/光照 hook，无预过滤 IBL/BRDF LUT | 程序化 32²×6 cubemap（24,576 B）环境光/反射（Phase C） | 预过滤 mip/BRDF LUT、外部 SkyBox 自动接入（后续，VM 也无） |
| 抗锯齿 | 源码未见独立 AA pass | FXAA（−18% 边缘梯度）+ MSAA 4×（+58 MB），默认关（Phase C，历史数据非本轮复测） | 完整 TAA 留后续（VM 也无） |
| 遮挡剔除 / 逐三角形 | 两阶段 Hi-Z + 逐三角形 LDS 压缩；107.48M 单世界 / 253.2M 五世界 | 两阶段 Hi-Z + GPU 间接分发 + 逐三角形剔除：10M+ 输入 1,009,043→可见 419,796（58.40%，overflow 0，DrawIndirect `[3,419796,0,0]`）；128 场景同 Phase C | 100M+ 多世界、同口径基准（#1063）；本批未改剔除实现 |
| 同资源 10M+ 性能/显存 | #1075 A2 同资产（`citadel_1024` 12.58M）：VM 页池 36–56 MB 级、全帧 GPU/离线 787 FPS 仅参考；未改其数字 | 本地 `citadel_1024` 全开：加载 6.5–9.0 s 区间、submit p95 0.5–6 ms、rAF p50 15–21 ms、质量显存 48.43 MiB、设备总显存 661.9 MiB（含真实 2K 纹理 144,830,293 B）；0 error | 同条件（同素材/同开关/同显存口径）完整基准与紧致 2K 纹理 GPU 直传留 #1063 / #1060 |
| 流式/预算 | 12 Worker Range + 32 MB 紧预算收敛 | Phase C/#1059 既有能力保持，本批未改 | B 流式冲刺负责（非本批范围） |

> 口径声明：VM 的 2048²/5-tap PCF、XeGTAO 2-Mip/LDS、AVIF 42.92→20.95 MB（−51.2%、37.5–40 dB、法线 1.91°）、
> 107.48M/253.2M 三角、787 FPS / SSIM 0.9921 / 39.80 dB 等数字全部来自 VM commit `563e2b04`/公开资料，**仅作参考且未修改**；
> 场景、素材、硬件（VM 公开成绩为 AMD 8060S；本机 adapter `nvidia/ampere`）、统计口径（VM 全帧 GPU/不同世界 vs 本仓
> shade/post pass 子集 + CPU submit + 单资产 citadel）不同，**不直接横比、不作为本仓阈值/性能承诺**。
> Phase A/B/C 历史数字（FXAA/MSAA/PBR/阴影历史百分比、10M+ Phase C 550.6 MB 等）为历史归档或作者本地自述，非本轮 pinned 复测。

---

## 6. 剩余项 / 风险与后续映射

| 剩余/边界 | 影响 | 后续映射 |
|---|---|---|
| 真实 PBR 素材当前仅本地（`tmp/` + `resources/virtual-mesh/real/`，`.gitignore` 忽略），不入库 | 干净 clone/预览默认程序化 VTC1；需本地准备素材才能看真实 2K 效果 | #1060 真实素材来源/托管/默认策略决策；本批提供 `tools/vgm-offline/build-real-pbr-bench.mjs` 与文档命令 |
| AVIF 解码依赖浏览器 `createImageBitmap`（Chrome/Safari/Firefox 支持；Node 单测注入 mock） | 极旧浏览器无 AVIF 时自动回退 PNG/VTC1（已验证 404 回退）；无运行时 WASM 依赖 | 已含回退；Node/离线仍用 `@jsquash/avif` 仅作评估 |
| 未做 normal/ORM Cb-null 2 通道、BC5/BC4x3 GPU 直传、纹理 BC mip | 真实 2K 贴图 GPU 纹理显存 128,053,077 B（RGBA8+mip）；AVIF 体积可再降但改通道精度 | #1060 后续（BC 直传已有 `uploadVtc1ToGpuTexture`，引擎 `Texture` 对象接入留后续） |
| GTAO 为半分辨率单 mip 深度（每像素读全分辨率 depth32float，29 次 textureLoad/半分辨率像素）而非 VM 的 2-Mip 线性深度金字塔 + LDS | 画质接近 VM，带宽略高；显存仅 2.31 MiB | 可后续优化 2-mip/LDS；非 VM 齐平阻塞项 |
| GPU timestamp 仅覆盖 shade/post（AO pass 未纳入 timestampQuery），`gpuDoneWaitMs` 含 vsync/合成抖动 | 性能只作同机相对趋势，不构成跨机承诺 | #1063 跨机/自托管 GPU 基准；AO pass 计时可选 |
| Phase C 10M+ 历史阈值（`maxQualityBytes=40 MiB`）早于 2048² 阴影 + GTAO（新质量分项 48.43 MiB） | 历史 `1061c-quality-summary.json` 不改；重跑旧 Phase C `--big` 阈值脚本会以新默认值超阈值 | 本批新口径见 `1061d-parity-metrics.json`；阈值迁移留 #1063/后续，不在本批改历史基线 |
| 多光源阴影/图集、预过滤 cubemap IBL/BRDF LUT、完整 TAA | VM 非必须/也未实现全部；属更高阶效果 | 列为后续（§5 表），不阻塞本批 |
| 真实素材许可 | DamagedHelmet CC-BY-4.0（作者 ctxwing / theblueturtle_，来源 Khronos glTF Sample Assets）；仅本地评估、不入库；本仓代码/着色器/脚本均为原创 MIT，未复制 VM 代码/素材 | 使用/入库前保留署名与许可声明；非商用口径按负责人决定不阻断 |
| 10M+ 设备总显存 661.9 MiB 含 2K 纹理显存 144,830,293 B | 低显存档位可回退 1K/程序化或 1024² 阴影/关 AO | `recommendQualityProfile` 与示例开关可分别关闭/降档 |

---

## 7. 文件落点

- 运行时/着色器：`packages/virtual-mesh/src/quality/gtao.ts`（参数/尺度/视深压缩/纯函数）、
  `packages/virtual-mesh/src/shaders/tsl/gtao.ts`（AO + 双边去噪 TSL）、`shaders/tsl/postprocess.ts`（采样模糊 AO）、
  `quality/shadow.ts`（默认 2048/回退 1024/`resolveShadowMapSize`）、`data/VirtualMeshScene.ts`（`shadowMapSize`）、
  `logic/VirtualMeshTextureLoader.ts`（真实贴图 AVIF/PNG/VTC1 运行时加载/回退/统计）、`logic/VirtualMeshRuntime.ts`（AO pass/2048 阴影/显存分项）、
  `quality/mobile-compat.ts`（GTAO/2048 档位）、`shaders/tsl/pbr.ts`（默认常数 2048）。
- 示例：`packages/feng3d/examples/src/renderer/VirtualMeshDemo.{html,ts}`（GTAO 文案、真实 PBR 材质/格式/分辨率/阴影尺寸控件与 API、HUD/Debug 诊断、证据采集相机状态 API）、
  `virtualMeshParityVerify.mjs`（10 项 headless 验收 + clean-head/canonical/相机/资产哈希绑定）。
- 测试：`packages/virtual-mesh/test/qualityParity.spec.ts`（8 条）、`textureLoaderParity.spec.ts`（8 条），并同步 `qualityPhaseC.spec.ts`/`shaders.spec.ts` 的 2048/GTAO 预期。
- 工具/数据：`tools/vgm-offline/build-real-pbr-bench.mjs`、`docs/benchmarks/1061d-parity-metrics.json`（v2：`expected` + `timingBounds`）、`docs/benchmarks/README.md`、`docs/virtual-mesh-quality.md` §27、`.gitignore`（忽略本地真实素材目录）。

---

## 8. 核心冲刺 C（#1061 / #1060）：GTAO 2-Mip+LDS、BC 直传/mip、真实素材与 AVIF 默认策略收尾（2026-12-18）

> 状态：**现行（2026-12-18）**。§1–§7 为冲刺 A 历史记录（保留不改）；本批为负责人「对齐 VM 实际剩余差距」的核心冲刺 C，
> 唯一入库量化数据 [`benchmarks/1061e-parity-metrics.json`](./benchmarks/1061e-parity-metrics.json)（`format=f3d-vm-1061e-parity-metrics/2`）。
> 验收脚本：`packages/feng3d/examples/src/renderer/virtualMeshParityVerify.mjs`（**13/13 checks**）；本地真实 2K 与 PNG/VTC1 仍不入库，
> 仅 **1K AVIF 4 文件（335,284 B）+ 许可/署名文本** 入库（`.gitignore` 仅放行该小样）。证据绑定口径同 §1（clean checkout、
> `meta.gitHead`=最终待审 head、`workingTreeDirty=false`、`canonicalCheck.expectedMatch=true && timingBoundsPass=true`）。

### 8.1 GTAO 2-Mip 线性深度金字塔 + LDS 共享内存双边去噪（默认；保留 legacy 回退）

- 新增 `scene.gtaoMode: '2mip' | 'legacy'`（缺省 `2mip`）：示例 `?gtaomode=2mip|legacy`、面板「GTAO 路径」、`__vm.setGtaoMode()`；
  `getPhaseCState().gtao.technique` / `getGtaoState().technique` 暴露当前路径。`legacy` 为冲刺 A 单 mip 深度 + 片段 5×5 双边去噪回退。
- `2mip` 实现（`packages/virtual-mesh/src/shaders/tsl/gtao2mip.ts`，TSL 单源）：
  - 2 个全屏深度金字塔 pass 将全分辨率 `depth32float` 预线性化为 `rgba8unorm` 16-bit sqrt 打包视深：mip0 半分辨率（720×420）、
    mip1 为其 2×2 点采样（360×210，避免跨深度边缘平均 halo），共 **1,512,000 B**（mip0 1,209,600 + mip1 302,400）；
  - AO 片段 pass 的 6 方向×4 步 horizon 积分：中心/法线邻域与近步（step 1–2）读 mip0，远步（step 3–4）读 mip1，
    **循环内不再读全分辨率深度、也不做逐 tap near/far 逆投影除法**；
  - 去噪 pass 改为 8×8 工作组 compute + **workgroup 共享内存（LDS 等价，12×12 瓦片 × AO/深度 2 数组 = 1,152 B）**：
    64 线程预载 144 texel（约 2.25 次读/像素）+ barrier 后从共享内存做 5×5 双边加权（空间权重 [1,0.6,0.25] 可分离 × `exp(-dz²×2.5)`），
    每像素 1 次纹理写，替代旧片段路径 25 次纹理读。
- 量化（1440×840 / 128 场景 / 同相机）：
  - 2-Mip 开 vs 基线（关 GTAO）：前景 diff **161,392 px（13.343%）**、强差异 **135,359 px（11.190%，全部变暗）**、平均绝对差 **2.203/255**、
    maxDiff 280、PSNR **22.27 dB**、SSIM **0.90538**；尺度归一化 0.1×/1×/10× 半径比恒 **0.014152782**（1× 世界半径 0.198138954）；
  - 2-Mip vs legacy（同 128 场景/同相机）：diff 158,433 px（13.098%）、强差异 **59,603 px（4.927%）**、平均绝对差 0.952、
    PSNR **28.61 dB**、SSIM **0.9352**（mip1 粗粒度远步采样与去噪从片段 25 tap 改为 LDS 5×5 导致边缘小幅差异，无结构性变化）；
  - 显存：`gtaoTargets` 2,419,200 B（不变）+ `gtaoDepthPyramid` **1,512,000 B** → 质量分项 41,867,024 → **43,379,024 B**（legacy 仍 41,867,024 B）；
    设备总显存 60,005,657 → **61,517,753 B**（+1,512,096 B）；
  - 性能（验收区间，pinned 原始值见 report）：2-Mip/legacy submit p50 0.4–3 ms、p95 0.5–8 ms、rAF p50 14–22 / p95 15–25 ms、
    gpuDoneWait p50 2–10 / p95 3–16 ms；GPU timestamp 仅覆盖 shade/post，AO 未纳入 timestamp，仅作同机相对趋势；
  - 回退：`gtaomode=legacy` / `scene.gtaoMode='legacy'` 走原两 pass 全屏片段路径（`gtaoDepthPyramid=0`，0 error）；MSAA 4×/overlay/关闭开关语义保持。

### 8.2 真实 PBR 素材 + AVIF 默认策略 + Cb-null normal（#1060 剩余，接口/示例/文档侧）

- 素材与许可：Khronos glTF Sample Assets `Models/DamagedHelmet`（上游 `LICENSE.md` 同时列出 **CC-BY-4.0** 与早期版本 **CC-BY-NC-4.0**；
  署名 ctxwing / theblueturtle_）。**入库小样**：`packages/feng3d/examples/resources/virtual-mesh/real/1k/avif/` 4 文件（335,284 B）
  + `LICENSE.md` / `metadata.json` / `ATTRIBUTION.md`；2K 与 PNG/VTC1 仍本地生成/放置（`.gitignore` 忽略、不入库）；
  如不接受 NC 条款可移除小样，`assetmat=auto` 自动回退程序化 VTC1。许可/署名核验见 `ATTRIBUTION.md`、`THIRD_PARTY_NOTICES.md`。
- AVIF 默认策略落地：示例默认 `assetmat=auto`（缺省先加载随仓库 **1K AVIF** 小样，`texfmt=auto` = AVIF→PNG→VTC1 回退链；
  `?noavif=1` 模拟无 AVIF 支持跳过 AVIF 候选；真实素材缺失/全部候选失败 → 程序化 VTC1 + HUD notice）。`assetmat=real|procedural` 保留。
- Cb-null 2 通道：离线 `build-real-pbr-bench.mjs` 对 normal 语义应用 BT.709 Cb-null（`B=(0.2126·R+0.7152·G)/0.9278`，`avifCbNull=true`）；
  运行时 PBR 着色器法线 Z 统一由 XY 重建（兼容 Cb-null AVIF 2 通道、BC5 直传与普通 3 通道法线图）。
- 量化（确定性字段见 `1061e-parity-metrics.json`；耗时验收区间见 `timingBounds`）：
  - 2K 4 通道体积：PNG **20,358,519 B**、AVIF **1,117,528 B**（PNG 的 **5.49%**、VTC1 14,680,320 B 的 **7.61%**）、VTC1 14,680,320 B；
    AVIF normal 单通道 103,764 B（Cb-null 前 113,278 B，−8.4%）；1K 4 通道：PNG 5,816,766 / AVIF **335,284 B** / VTC1 3,670,272；
  - 渲染画质（2K，PNG 为参考）：AVIF vs PNG 强差异 **1 px（0%）**、平均绝对差 0.035、PSNR **53.28 dB**、SSIM **0.99987**；
    AVIF vs VTC1(BC 直传) 强差异 5,024 px（0.415%）、PSNR 36.79 dB、SSIM 0.99426；1K AVIF vs 2K AVIF 强差异 5 px（0%）、PSNR 50.89 dB；
    离线单通道 PSNR（相对 RGBA8 源）：AVIF baseColor 39.64 / normal 44.57（法线角 0.62°）/ ORM 37.71 / emissive 52.38 dB；
  - 默认/回退：`assetmat=auto` 1K AVIF 4/4 通道加载 0 error（验收区间 40–300 ms，pinned 原始值见 report）；
    `noavif=1` 跳过 AVIF（`failedCandidates` 无 `avif:`）回退本地 1K PNG（5,816,766 B，验收区间 50–450 ms）；
    干净 clone 无本地 PNG/VTC1 时继续回退程序化 VTC1；真实素材全部缺失回退程序化 VTC1 0 error（预期 404 网络日志不计）。

### 8.3 BC 直传 / mip 补齐与 #1102 PBR 路径衔接（#1060 剩余）

- 引擎（`@feng3d/webgpu`）：`TextureDataSource`/`TextureDataLayout` 支持显式 `bytesPerRow`/`rowsPerImage`（256 B 行对齐 + mip 逐层
  `writeTexture`）；`WGPUTexture` 对 BC 压缩格式不请求 `STORAGE_BINDING`/`RENDER_ATTACHMENT`、按 4×4 块逐 mip 精确统计显存（不再按 0 低估）。
- 运行时（`packages/virtual-mesh`）：`createVtc1GpuTextureData()` 将 VTC1 直接转为 BC 纹理数据对象（BC1/BC5/BC4x3 + CPU mip 链，
  level0 直传原始块、level ≥1 重编码并 256 B 行对齐；不保留 RGBA8 GPU 中间纹理）；`VirtualMeshTextureLoader` 在 `hasBcFeature=true`
  且 `preferCompressedGpuFormat=true` 时对 VTC1 走 BC 直传，否则回退 RGBA8（`?bc=0` 可强制对照）；PBR 材质新增 `ormSplit`
  （BC4x3 → 3 张 `bc4-r-unorm`，R=AO 主纹理、G=roughness、B=metalness；着色器 `params4.w` 开关），BC5 normal 与 Cb-null AVIF 共用 XY 重建 Z。
- 量化（2K 4 通道 VTC1，1440×840，同相机）：
  - 4/4 通道直传：baseColor/emissive `bc1-rgba-unorm-srgb`、normal `bc5-rg-unorm`、ORM `3×bc4-r-unorm`，mip 12 层；
    `gpuDirectChannels=4`、`decodedRgbaBytes=0`（RGBA8 回退为 0 / 67,108,864 B）；
  - GPU 纹理字节：**19,573,512 B**（BC 完整 mip）vs **89,478,480 B**（RGBA8 完整 mip，−78.13%）；纹理显存 129,565,081 → **59,660,104 B**
    （−69,904,977 B / −53.96%）；设备总显存 150,646,713 → **80,741,736 B**（同差值）；
  - 画质（BC 直传 vs RGBA8 回退）：强差异 6,367 px（**0.526%**）、平均绝对差 0.327、PSNR **34.20 dB**、SSIM **0.98988**
    （差异来自 CPU BC mip 重编码 vs 引擎 RGBA8 mip 下采样；level0 块一致）；
  - 加载耗时（材质 4 通道墙钟，验收区间见 `timingBounds`）：BC 直传 **700–3000 ms** vs RGBA8 回退 **350–1400 ms**
    （pinned 原始值见 report；BC 直传含 CPU mip 重编码，约比 RGBA8 回退慢 0.7–0.9 s）；**代价**：CPU mip 重编码使 2K VTC1 加载明显变慢，
    换取纹理显存 −70 MB；后续可在 Worker/离线预生成 mip（记录为剩余项）；1K VTC1 直传约 0.3–0.9 s。

### 8.4 文件落点、验证与复跑

- 运行时/着色器：`packages/virtual-mesh/src/shaders/tsl/gtao2mip.ts`（2-Mip 深度金字塔 + AO + LDS compute 去噪）、
  `quality/gtao.ts`（模式/金字塔尺寸与显存纯函数）、`logic/VirtualMeshRuntime.ts`（默认 2mip + legacy 回退 pass、`gtaoDepthPyramid` 显存分项、
  `technique` 状态、PBR `ormG/ormB` 绑定）、`logic/VirtualMeshTextureLoader.ts`（BC 直传/回退/`disableAvif`、gpu 统计）、
  `GPU/texture-upload.ts`（`createVtc1GpuTextureData`）、`logic/VirtualMeshPbr.ts`（`ormSplit` + `params4.w`）、
  `shaders/tsl/pbr.ts`（法线 Z 重建 + ORM 拆分采样）、`data/VirtualMeshScene.ts`（`gtaoMode`）。
- 引擎：`packages/webgpu/src/data/TextureSharedTypes.ts`（行布局字段）、`caches/WGPUTexture.ts`（压缩格式 usage/显存/行布局）。
- 示例/验收：`VirtualMeshDemo.{html,ts}`（GTAO 路径下拉、PBR 默认 auto、`?bc=0`/`?noavif=1`/`?texres`/`?assetmat`、请求 `texture-compression-bc`）、
  `virtualMeshParityVerify.mjs`（13 checks：基线、GTAO 2mip/legacy、阴影、AVIF、BC 直传/回退、auto/noavif、缺失回退、切换）；
  `docs/benchmarks/1061e-parity-metrics.json`（v2 expected + timingBounds）、`docs/benchmarks/README.md`、§27/§28 文档同步；
  许可/署名：`packages/feng3d/examples/resources/virtual-mesh/real/{LICENSE.md,metadata.json,ATTRIBUTION.md}`、`THIRD_PARTY_NOTICES.md`。
- 测试：新增 7 条（`qualityParity.spec.ts` +1、`textureLoaderParity.spec.ts` +2、`packages/webgpu/test/compressedTextureUpload.spec.ts` +4）；
  `vitest run packages/virtual-mesh` **44 files passed + 4 skipped（48）/ 359 passed + 4 skipped（363）**；webgpu 压缩纹理单测 4/4。
- 复跑（干净 clone，Node 22；真实 2K 与 PNG/VTC1 本地放置，1K AVIF 随仓库）：

```bash
npm ci --ignore-scripts --registry=https://registry.npmmirror.com --replace-registry-host=always
npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3000
node packages/feng3d/examples/src/renderer/virtualMeshParityVerify.mjs \
  --url http://127.0.0.1:3000/src/renderer/VirtualMeshDemo.html \
  --out ./tmp/vm-parity-evidence --screenshots ./tmp/vm-parity-evidence \
  --require-clean --offline-metrics tmp/real-assets/out/metrics.json \
  --canonical docs/benchmarks/1061e-parity-metrics.json
# 期望 RESULT: PASS (13/13 checks; gitHead=<最终 head>; dirty=false; canonical=expectedMatch=true,timingBoundsPass=true)
```

### 8.5 更新后的 VM 对比要点（VM 仅参考、未改其数字、不直接横比）

| 能力 | VM 参考（commit `563e2b04`） | 本批已达成 | 仍差什么 / 后续 |
|---|---|---|---|
| 环境遮蔽 | XeGTAO 半分辨率 2-Mip 线性深度 + LDS 双边去噪 | 默认 **2-Mip 线性深度金字塔（mip0/mip1）+ 8×8 工作组 LDS 共享内存 5×5 双边去噪**（compute）；保留 legacy 片段回退；显存 +1.51 MB 金字塔；2mip vs legacy 强差异 4.927% / PSNR 28.61 dB；1,152 B 共享内存/瓦片 | VM 为 8×8 可分离 H/V 两 dispatch + r32float 金字塔；本仓用 rgba8 打包 16-bit 视深 + 单 dispatch 5×5；跨 GPU 性能矩阵与 AO pass timestamp 留 #1063 |
| 真实素材/压缩 | 真实照片世界 + AVIF 4:4:4（normal/ARM Cb-null 2 通道）+ 离线 avifenc | **1K AVIF 小样入库 + auto 默认优先 AVIF + 无 AVIF/失败回退 PNG/VTC1/程序化**；normal Cb-null 2 通道（B 重建 Z）；2K AVIF 1,117,528 B（PNG 5.49%）；AVIF vs PNG 强差异 1 px / PSNR 53.28 dB | ORM 因本仓使用 metalness B 未做 Cb-null（保留 RGB，质量优先）；真实 2K/PNG 大文件不入库（本地生成）；素材托管/商用条款由负责人决策 |
| BC 直传/mip | 离线 WTX1/BC + 运行时段传（源码未见 PBR 引擎 BC4x3/BC5 三纹理解绑） | **BC1/BC5/BC4x3 GPU 直传 + CPU mip 链 + 256 B 行对齐 + ORM 3 纹理拆分**；2K 4 通道 GPU 字节 19.57 MB vs RGBA8 89.48 MB（−78.1%）、纹理显存 −69.9 MB（−54.0%）；无 BC 特性/`?bc=0` 回退 RGBA8；画质强差异 0.526% | CPU mip 重编码使 2K VTC1 加载约 +0.9 s（trial 1.64 s vs 0.77 s）；Worker/离线预生成 mip、AVIF 直接 GPU 压缩（本仓 AVIF 走 RGBA8）留后续 |
| 阴影/IBL/AA/剔除/流式 | 2048² PCF / 无预过滤 IBL / 无独立 AA / Hi-Z+逐三角形 / Worker Range | 冲刺 A/B 已达成部分保持（§1–§7）；本批未改 | 同 §6；多光源阴影/图集、预过滤 cubemap IBL/BRDF LUT、完整 TAA 留后续（VM 亦非必须）；10M+ 本批未重跑（沿用冲刺 A/B 数据） |

### 8.6 剩余 / 风险（如实）

| 剩余/边界 | 影响 | 后续映射 |
|---|---|---|
| BC 直传需 CPU mip 重编码（2K VTC1 trial 1,638 ms vs RGBA8 769 ms，+869 ms） | 首次材质加载变慢，主线程同步 CPU 峰值 | Worker/离线预生成 VTC1 mip 容器；或设备支持时用压缩格式存储 mip（WebGPU 不能对 BC 做 compute mipmap） |
| AVIF 解码仍走浏览器 `createImageBitmap` + RGBA8 上传（2K 4 通道 RGBA8 mip 89.48 MB） | AVIF 体积小但 GPU 显存高；AVIF normal 外的通道未 GPU 压缩 | 后续可评估 AVIF→BC 离线转码/BC7 容器；无 AVIF 支持时已回退 PNG/VTC1/程序化 |
| ORM 未做 Cb-null（保留 metalness B） | AVIF ORM 体积未再降（2K 429,563 B） | 若材质可接受固定 metalness 或拆分金属度贴图，可再评估；当前质量优先（与 VM ARM 仅 RG 不同） |
| BC 直传 vs RGBA8 画质 PSNR 34.20 dB / 强差异 0.526% | CPU BC mip 重编码 vs 引擎 RGBA8 mip 下采样的固有差异；level0 一致 | 已在 canonical 记录；如追求更高画质可用更高质量 mip 编码或仅 level0 直传 + 后续 mip 方案 |
| GTAO 2-Mip 与 legacy 差异 4.927% 强差异；AO pass 未纳入 GPU timestamp | 画面小幅变化（mip1 粗采样/LDS 5×5）；性能仅同机相对趋势 | 已在 `?gtaomode=legacy` 保留回退；AO pass timestamp/跨机矩阵留 #1063 |
| 1K AVIF 小样许可含上游早期版本 CC-BY-NC-4.0 | 再分发/商用需保留署名或替换 | `ATTRIBUTION.md` 已记录；可一行移除小样回退程序化；负责人决策 |
| 10M+ 未在本批重跑（无本地大资产） | 10M+ 全开 GTAO/BC/AVIF 增量未在本批 pinned 复测 | 沿用冲刺 A/B 记录；本地放置 `citadel_1024.vgm` 后加 `--big` 即可复跑（阈值迁移留 #1063） |

## 9. 核心冲刺 E2 更新（2026-12-18）：上传/压缩最后缺口（BC mip Worker、离线 VTCM 缓存、贴图 Worker 解码、世界贴图全通道 BC 直传）

> canonical：[`benchmarks/1061e2-parity-upload.json`](./benchmarks/1061e2-parity-upload.json)（不含时间字段的确定性 expected + `timingBounds`）；
> 证据：pinned `pr-screenshots` 分支 `1061f/`（16 画布 + 3 HUD + `report.json` + `run.log`）与 `1061f-world/`（7 PNG + `report.json` + `run.log`；commit-pinned raw 见 PR 正文）；
> 世界验收脚本：`scripts/verify-virtual-mesh-upload-phasee2.mjs`（8/8 checks，单独 report/截图，同样绑定最终 clean head）。

### 9.1 已落地

1. **BC mip 重编码移入贴图 Worker 池**（`GPU/texture-worker-pool.ts` + `texture-worker-runtime.ts` + `texture-worker.ts`）：
   VTC1 BC 直传的 level ≥1 mip 默认由共享 Worker 池 4 通道并发生成（`?mip=worker|auto`），主线程只做校验/打包/writeTexture；
   `?mip=sync` 保留旧同步路径；Worker 不可用/异常回退同步；输出与同步逐字节一致。
2. **离线预生成 VTCM 缓存**（`format/vtc1-mip-cache.ts` + `tools/vgm-offline/vtc1-mip-cache.mjs` + `pack-textures.mjs --mip-cache`）：
   sidecar `<channel>.vtc1.mip`（40 B 头 + level ≥1 载荷，源/头/载荷 CRC32 与格式摘要校验）；`?mip=pregen` 直接上传缓存、不触发 Worker；
   缺失/损坏自动回退 Worker/同步；默认不探测 sidecar（无 404 噪声）。
3. **贴图 Worker 解码 + AVIF 上传中转优化**：AVIF/PNG 由 Worker 内 `createImageBitmap`+OffscreenCanvas 解码（`?texdec=main` 对照），
   VTC1 RGBA8 回退与世界/流式贴图解码同样可走 Worker（`useTextureWorker`/`textureWorkerPool`）；`createPixelsTextureData(reuseBuffer)` 复用独占缓冲，
   省去 2K×4 通道 67,108,864 B 拷贝（默认仍复制隔离）。
4. **世界贴图全通道 BC 直传**（`createPbrMaterialFromVtc1Bytes` + `LoadedVirtualWorld.textureBytes`/`Vwp1StreamingWorld.textureBytes`）：
   WorldDemo `?bc=1`（默认 RGBA8 像素基线不变；需设备 `texture-compression-bc`）从 VWP1 内嵌 VTC1 原始字节直接走 BC1/BC5/BC4x3 + ORM 拆分 + Worker mip，
   materialId 缓存避免多实例重复建纹理；静态与 `?streaming=1` 流式路径均生效，`?bc=0` 保留 RGBA8 回退。

### 9.2 量化（同机 headless Chrome 159.0.8154.60 / 1440×840 / adapter `nvidia / ampere /  /`；逐次耗时见 pinned report，确定性字段见 canonical）

> 耗时口径：本文档统一写 canonical `timingBounds` 验收区间（逐次 pinned 原始值见 `pr-screenshots` 证据 report）；确定性指标（像素/字节/显存/计数/`diffPixels`）写精确值。

| 指标 | 结果 |
|---|---|
| Demo 2K VTC1 BC 直传 4 通道加载（worker mip） | 验收区间 0.2–1.5 s（pinned 原始值见 report）；主线程 mip 阻塞 0 ms；`workerJobs=4`、`syncFallbacks=0` |
| Demo 2K VTC1 同步 mip 对照（`?mip=sync`） | 验收区间 0.7–3.5 s；主线程阻塞非 0（pinned 原始值见 report）；`syncFallbacks=4`；GPU 字节/纹理显存/渲染像素与 Worker **完全一致**（`diffPixels=0`） |
| Demo 2K VTC1 离线 VTCM（`?mip=pregen`） | 验收区间 0.04–0.7 s（pinned 原始值见 report）；4/4 命中、sidecar 4,893,608 B；`workerJobs=0`、主线程阻塞 0；像素与 Worker/同步 `diffPixels=0` |
| Demo 2K AVIF Worker 解码（默认） | `workerJobs=4`、主线程解码调用 0 ms；`?texdec=main` 4/4 主线程（调用非 0，pinned 原始值见 report）；渲染像素 `diffPixels=0`、纹理显存 129,565,081 B 一致 |
| Demo 2K BC 直传显存/画质（保持冲刺 C） | GPU 字节 19,573,512 vs RGBA8 89,478,480 B（−78.13%）；纹理显存 59,660,104 vs 129,565,081 B（−53.96%）；BC vs RGBA8 强差异 0.526%（全画布口径，PSNR 34.20 dB / SSIM 0.98988） |
| 世界包真实 2K（`world_real_eval.vwp1` 15,963,904 B）BC 直传 | 4/4 直传（BC1/BC5/BC4x3 + ORM 拆分）；GPU 字节 19,573,512 B；mip Worker 4 通道/主线程阻塞 0；构建 Worker 约 0.4–0.6 s vs 同步约 1.1–1.4 s（pinned 原始值见 report）；Worker vs 同步 `diffPixels=0`；BC vs RGBA8 强差异 **0.4148%（5,017 px）**（全画布口径、相机哈希一致） |
| 世界包真实 2K 贴图 Worker 解码（RGBA8 回退） | 4/4 Worker（`textureWorkerJobs=4`、`textureMainThreadDecodeMs=0`）vs `?texdec=main` 4/4 主线程（约 0.4–1.0 s，pinned 原始值见 report）；渲染像素 `diffPixels=0` |
| 世界流式（`?streaming=1&bc=1`） | 贴图 4/4 Worker 解码 + 4×206 / 14,680,320 B（0 失败/0 整包）、`textureLoadMs` 约 0.2–0.5 s（pinned 原始值见 report）、BC 4/4 直传 + Worker mip、0 error；`?streaming=1&bc=0` RGBA8 回退 4/4 Worker 解码 + 4×206 |

### 9.3 更新后的 VM 对比（VM 参考 commit `563e2b04`；未改 VM 数字、仅参考、不直接横比）

| 能力 | VM 参考 | 本仓已达成（E2 更新） | 仍差 / 后续 |
|---|---|---|---|
| BC 直传/mip | 离线 WTX1/BC + 运行时段传（源码未见 PBR BC4x3/BC5 三纹理解绑） | **BC1/BC5/BC4x3 GPU 直传 + mip**；mip 默认 **贴图 Worker 4 通道并行**（主线程阻塞 0）或 **离线 VTCM sidecar**；2K VTC1 加载由冲刺 C 的 0.7–3.0 s 降至约 **0.4–0.6 s（Worker）/0.1–0.2 s（预生成）**（验收区间见 canonical `timingBounds`；pinned 原始值见 report），同步路径保留；世界贴图（静态/流式）同样 **4/4 BC 直传 + ORM 3 纹理**；`?mip=sync`/`?bc=0`/无 BC/无 AVIF/无主线程 Worker 回退齐全 | AVIF 直接 GPU 压缩（AVIF 仍 RGBA8 上传，无 BC7/AVIF→BC 离线转码）；VWP1 内嵌离线 VTCM sidecar（当前预生成仅单贴图 URL 路径）；跨 GPU/移动端矩阵留 #1063/#1065 |
| 真实素材/压缩 | 真实照片世界 + AVIF 4:4:4（normal/ARM Cb-null 2 通道）+ 离线 avifenc | 真实 2K/1K PBR + AVIF 默认/回退（冲刺 A/C 保持）；**AVIF/PNG 解码走贴图 Worker（主线程零解码调用），与主线程解码像素 `diffPixels=0`**；normal Cb-null 2 通道；2K AVIF 1,117,528 B | ORM Cb-null（保留 metalness B，质量优先）；AVIF 直存 VWP1（VWP1 贴图仍 VTC1）；素材托管/商用条款由负责人决策 |
| 效果/性能/流式（冲刺 A–E 既有项） | XeGTAO 2-Mip+LDS / 2048² PCF / 过时 IBL / TAA / Hi-Z+逐三角形 / Worker Range | 冲刺 A–E 已达成部分保持（GTAO 2-Mip+LDS、2048² 阴影、真实 PBR+AVIF、世界/流式 BC 直传与 Worker 贴图解码）；本批未改其它画质项（Phase A/B/C 数据为历史归档/作者自述） | 多光源阴影/预过滤 cubemap IBL/BRDF LUT/完整 TAA、10M+ 重跑留后续（VM 仅参考） |

### 9.4 复跑与验证

- 新增单测 5 条：`packages/virtual-mesh/test/textureWorkerPhaseE2.spec.ts`（VTCM 双向/损坏拒绝、Worker 池协议/统计/回退、decode-vtc1/decode-image、loader Worker/pregen 命中与未命中回退/sync/无 BC Worker 解码、世界贴图 BC 直传/回退/reuseBuffer）。
- `vitest run packages/virtual-mesh`：**47 passed files + 4 skipped（51）/ 374 passed + 4 skipped（378）**（合并 #1106 世界/流式 Phase E2 后）。
- `virtualMeshParityVerify.mjs` **16/16 checks**（新增 3 项 E2：Worker mip / VTCM 预生成 / AVIF Worker 解码）；`scripts/verify-virtual-mesh-upload-phasee2.mjs` **8/8 checks**。
- 复跑（干净 clone，Node 22；真实 2K 与 PNG/VTC1 本地放置不入库；1K AVIF 随仓库；本地生成 VTCM sidecar 与 2K 世界包）：

```bash
npm ci --ignore-scripts --registry=https://registry.npmmirror.com --replace-registry-host=always
npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3000
# 可选：本地真实 2K VTC1 的离线 mip sidecar（.gitignore 忽略）
node tools/vgm-offline/vtc1-mip-cache.mjs --dir packages/feng3d/examples/resources/virtual-mesh/real/2k/vtc1
# Demo：Worker mip / pregen / sync / AVIF Worker 解码（16 checks）
node packages/feng3d/examples/src/renderer/virtualMeshParityVerify.mjs \
  --url http://127.0.0.1:3000/src/renderer/VirtualMeshDemo.html \
  --out ./tmp/vm-parity-evidence --screenshots ./tmp/vm-parity-evidence \
  --require-clean --offline-metrics tmp/real-assets/out/metrics.json \
  --canonical docs/benchmarks/1061e2-parity-upload.json
# 世界贴图全通道 BC 直传 + Worker 贴图解码（8 checks；需本地 world_real_eval.vwp1）
node scripts/verify-virtual-mesh-upload-phasee2.mjs \
  --url http://127.0.0.1:3000 --out ./tmp/vm-upload-phasee2 --require-clean \
  --real-world packages/feng3d/examples/resources/virtual-mesh/real/world_real_eval.vwp1
# 期望 RESULT: PASS（16/16 + 8/8；gitHead=<最终 head>；dirty=false；canonical=expectedMatch=true,timingBoundsPass=true）
```

### 9.5 剩余 / 风险（如实）

- **AVIF 直存 VWP1（未做）**：VWP1 贴图条目仍为 VTC1（`parseVwp1` 校验 VTC1 magic），AVIF 仍解码为 RGBA8 上传（2K 4 通道 RGBA8 mip 89.48 MB）；BC7 未做。**离线 AVIF→VTC1(BC) 批量链路 + VWP1 内嵌离线 VTCM 已由 #1060 Phase F（2026-12-22）补齐**，见 [virtual-mesh-world.md](./virtual-mesh-world.md) §16（1K AVIF 335,284 B → VTC1 3,670,272 B + VTCM 1,223,592 B，浏览器 pregen 4/4 命中、0 error）。
- **ORM Cb-null（#212 已决策/实现，opt-in 固定金属度）**：负责人 2026-12-22 选定「固定金属度」（默认 metalness=0、每材质 scalar 覆盖、不新增独立 metalness 贴图）；默认仍 RGB ORM（BC4x3 保留 metalness B，2K RGB ORM AVIF 429,563 B 基线不变），仅显式 `--orm-cb-null`/ORM BC5_RG 两通道启用；1K 样本 AVIF −29.35%、VTC1/GPU 显存 −33.33%（无逐像素 metalness，金属材质细节会丢失，不宣称视觉无损）；详见 [virtual-mesh-world.md](./virtual-mesh-world.md) §16.6 与 [user-guide.md](./virtual-mesh-user-guide.md)。
- **VWP1 AVIF 直存（#1060 Phase F-B 已实现，显式 opt-in；默认仍 VTC1+VTCM）**：VWP1 encoding=4 直接存 AVIF 原始字节（minor=1、manifest avif 摘要必填/与二进制一致/AVIF 与 mipCache 互斥、旧 VTC1 golden 字节不变）；运行时 Range 取回 + `createImageBitmap`→RGBA8 上传（Node 可注入 `decodeAvif`、失败 1×1 占位+统计、`textureDecodeSource='main'` 耗时计入 `textureAvifDirectDecodeMs`/`textureMainThreadDecodeMs`；`mainThreadBlockMs=0` 仅 VTC1 mip Worker 指标、不代表 AVIF 解码零耗时），1K 世界 VWP1 365,936 B；同相机 VTC1+VTCM 参考 A/B（参考截图 462,653 B sha256 `1a07e2f7…` vs AVIF 452,343 B sha256 `1a164bf9…`；mean max-channel 差 2.0049/255、p95 4、max 162、PSNR 30.088 dB、>32/255 1.168%，满足 mean≤4/p95≤8/PSNR≥28 dB/>32≤2% 阈值，偏差来自浏览器解码 RGBA8 vs 离线 BC 重编码与 VTCM mip）；代价 RGBA8 GPU 显存 22.37 MB vs BC 4.89 MB（4.57×）、压缩 `gpuBytes` 统计不含 RGBA8 path；详见 [virtual-mesh-world.md](./virtual-mesh-world.md) §16.7 与 [virtual-mesh-avif-vwp1.md](./virtual-mesh-avif-vwp1.md)。
- **世界贴图离线预生成**：Phase F §16 已新增 VWP1 manifest 内嵌离线 VTCM（`mipCache`，流式按需 Range 取回、同偏移共享与并发 in-flight 去重），`pregen`/`auto` 直接使用内嵌缓存（0 Worker/0 主线程阻塞）；单贴图 URL 路径仍支持 `<channel>.vtc1.mip` sidecar；无内嵌缓存或旧包回退 Worker/同步 mip。
- **贴图 Worker 解码主线程耗时口径**：图像解码的 `mainThreadBlockMs` 含 `createImageBitmap` 异步等待 + Canvas 取像素的调用墙钟（非纯主线程同步 CPU 阻塞）；Worker 路径该值为 0。
- **像素对比口径**：Demo 的 Worker/同步/pregen 对比统一 `perf:true`（同渲染帧序列）保证逐像素可比；非 perf 与 perf 路径截图存在渲染序列差异（与贴图内容无关，验证脚本按同条件对比）。
- **10M+/跨 GPU**：本批未重跑 10M+（无本地大资产）；跨 GPU/移动端/CI 端到端矩阵留 #1063/#1065；VM 数字仅参考、不直接横比；`#1059/#1060` 保持 OPEN。
