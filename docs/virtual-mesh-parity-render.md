# 虚拟几何核心冲刺 A（#1061）：渲染 / 素材 / 画质对齐 webgpu-virtual-mesh

> 状态：**现行（2026-12-18）**。本文档记录 M2 核心冲刺 A 的交付与量化证据：GTAO 屏幕空间环境遮蔽、
> 阴影 2048² 默认（1024² 回退）、真实照片级 PBR 素材 + AVIF 运行时/默认/回退、以及同场景/10M+ 对比数据与
> 更新后的 VM 对比表。运行时/示例验收脚本：`packages/feng3d/examples/src/renderer/virtualMeshParityVerify.mjs`；
> 唯一入库量化数据：[`benchmarks/1061d-parity-metrics.json`](./benchmarks/1061d-parity-metrics.json)。

- 分支：`feat/virtual-mesh-parity-render`（base `origin/master=2fed6f6d8`，含 #1100 Phase C）
- 关联 issue：Refs #1061（**保持 OPEN**，本批为核心冲刺 A，剩余项见 §6）、Refs #1060（真实素材/AVIF 默认链路决策，**不关闭**）
- VM 参考：webgpu-virtual-mesh commit `563e2b04`（**仅借鉴算法思路/格式语义，未复制代码或素材，未修改 VM 任何数字**）
- 环境（仅使用可证字段）：Windows 10 Pro 19045 · Intel Core i7-10700F（8c16t）· 48 GB · Node v22.24.0 ·
  Chrome 159.0.8154.60 headless · 1440×840 DPR=1 · adapter `nvidia / ampere /  /`（不写具体 GPU 型号）
- 证据采集代码：运行时/示例 `4243868a6`（其后仅验证脚本/文档/基准落盘变更）；真实素材与 10M+ 资产本地临时放置，
  验证后删除、**不入库**；截图/报告随 `pr-screenshots` 分支 `1061-parity/` 归档（commit-pinned raw 链接见 PR 正文）。

---

## 1. 结论摘要

1. **GTAO 替代 Phase C 深度 SSAO**：`scene.ssao=true`（示例 `?ssao=1` / 面板「GTAO 环境遮蔽」）现运行
   **2-pass 半分辨率 GTAO**（AO pass 重建法线 + 6 方向 × 4 步 horizon 积分 + 双线性深度去噪 pass，5×5 双边），
   输出 2 张半分辨率 `rgba8unorm`（R=AO、GB=16-bit 压缩视深，1440×840 共 **2,419,200 B / 2.31 MiB**）；
   参数可调（`ssaoIntensity` 0..1 → horizon 强度 ×1.6；`ssaoRadius` 模型对角比例，缺省 0.015）。
   - 128 场景开/关（前景口径）：**161,578 px 变化（13.36%）**，强差异 130,131 px（10.76%），**全部为变暗**，
     平均绝对差 **2.190/255**，PSNR 22.22 dB，SSIM 0.92525；凹陷/接触区变暗、外轮廓不脏（见证据截图）。
   - 尺度归一化：`modelScale=0.1/1/10` 时 AO 世界半径 0.0198139 / 0.198139 / 1.98139（等比 10×），
     `radiusWorld / 相机距离` 恒为 **0.0141528**（屏幕像素半径恒定）。
   - 默认关闭（`ssao=false` 与 Phase B/C 像素基线一致）；MSAA 4× / overlay 共享深度时自动关闭（无自有 depth32float）。
2. **阴影默认 2048²（对齐 VM 单方向光 2048² PCF），保留 1024² 回退**：
   - 自有阴影图默认 `VM_SHADOW_MAP_SIZE=2048`（16 MiB depth32float），示例共享主场景 `DirectionalLight.shadowMapSize`
     同步为 2048²（DirectionalLight 默认仍 1024，由示例显式设 2048；共享图 `ShadowRenderer` 写入 `depth24plus` 16 MiB）；
   - 回退/对照：`scene.shadowMapSize=1024`、示例 `?shadowmap=1024` 或面板「阴影贴图 1024²（回退）」、共享光源 `shadowMapSize` 设 1024；
     `recommendQualityProfile`：high 2048 / medium 1024 / low 512；
   - 2048 vs 1024（同 128 场景/同相机）：4,060 px 差异（0.34%）、强差异 804 px（0.067%）、平均绝对差 0.018/255、
     PSNR 45.28 dB、SSIM 0.99753，阴影贴图显存 **16 MiB vs 4 MiB**；PCF 保持 3×3（9 tap，纹素偏移由 uniform 提供，
     任意贴图尺寸有效）。
3. **真实照片级 PBR 素材 + AVIF 运行时/默认/回退**：
   - 素材：Khronos glTF Sample Assets `Models/DamagedHelmet`（**CC-BY-4.0**，2K：albedo / normal / metalRoughness / AO / emissive），
     组合为本仓 4 通道（baseColor / normal / ORM=AO+Rough+Metal / emissive），生成 2K（2048²）与 1K（1024²）× PNG / AVIF / VTC1；
     **大素材仅本地临时放置，不入库**（生成命令行见 §4.3，工具 `tools/vgm-offline/build-real-pbr-bench.mjs`）。
   - AVIF 运行时加载（`quality/VirtualMeshTextureLoader.ts`）：浏览器 `createImageBitmap(blob, { colorSpaceConversion:'none' })`
     原生解码 AVIF/PNG（无额外 WASM/依赖），VTC1 走同步 CPU 解码；默认策略 `auto = AVIF → PNG → VTC1`，
     显式格式优先但仍保留回退；示例可切换 `?assetmat=real|procedural`（默认 `procedural` 程序化 VTC1，离线/预览零依赖）、
     `?texfmt=auto|avif|png|vtc1`、`?texres=1k|2k`；真实素材缺失/解码失败自动回退程序化 VTC1 并在 HUD 显示原因。
   - 体积（2K 4 通道）：PNG **20,358,519 B**、VTC1 **14,680,320 B**（72.1% PNG / 21.88% RGBA8）、
     AVIF 4:4:4 **1,127,042 B**（PNG 的 **5.54%**、VTC1 的 **7.68%**）；1K：PNG 5,816,766 / VTC1 3,670,272 / AVIF **338,333 B**。
   - 运行时加载（localhost dev server，4 通道并行）：AVIF 2K 墙钟 **260–299 ms**（单通道解码 120–261 ms）、
     VTC1 2K **546–568 ms**（14.68 MB 传输 + 140–223 ms/通道解码）、PNG 2K **321–393 ms**（20.36 MB）；1K AVIF **58–73 ms**。
   - 画质（128 场景渲染像素，PNG 为参考）：AVIF vs PNG 仅 **3 px 强差异（0.0002%）**、平均绝对差 0.034/255、
     PSNR **53.46 dB**、SSIM **0.99988**；AVIF vs VTC1 强差异 9 px、PSNR 51.23 dB、SSIM 0.99980；
     离线单通道 PSNR：AVIF baseColor 39.64 / normal 44.67（法线角 0.57°）/ ORM 37.71 / emissive 52.38 dB
     （VTC1 35.21 / 53.09（0.11°）/ 45.48 / 45.77 dB；“相对 RGBA8 源”口径，素材/编码器与 VM 不同不可直接横比）。
   - GPU 开销：2K 4 通道 RGBA8 + mip 使设备显存从 **58.8 MB → 149.1 MB**（+90.3 MB）；1K 或 AVIF→BC 直传可降低（后续项）。
4. **10M+（本地 `citadel_1024.vgm` 154,191,370 B / 12,582,912 源三角，不入库）**：
   全开（PBR 真实 2K AVIF + 共享 2048² 阴影 + GTAO + cubemap IBL + FXAA + 逐三角形剔除 + 共享主场景阴影）
   加载 **7.38 s**（基线 7.20 s）；选中簇 9,700 / 绘制三角形 1,009,043（剔除率 95.72%）、Hi-Z 最终剔除 11,406；
   逐三角形剔除输入 1,009,043 → 可见 **419,796（剔除 58.40%，overflow 0）**、DrawIndirect `[3,419796,0,0]`；
   质量显存分项 **50,783,356 B（48.43 MiB）**（2048² 阴影 16 MiB + GTAO 2.31 MiB + Hi-Z 12.31 MB + HDR 9.23 MB + 逐三角形缓冲 7.63 MiB 等）；
   设备总显存 **694,040,893 B（661.9 MiB，含 2K 真实贴图 mip 约 128 MB 纹理显存）**；submit p50/p95 0.9/3.2 ms、rAF p50/p95 17.6/18.4 ms；
   全开 vs 基线（程序化 PBR + 2048² 自阴影）差异 13.44% 像素（含真实材质/IBL/FXAA/GTAO 综合效果）。
5. **验证**：`virtualMeshParityVerify.mjs --big` **10/10 PASS**（0 console/page/validation error；真实回退场景预期 404
   网络日志不计入应用错误，page/validation/console.error 仍为 0）；新增单测 `qualityParity.spec.ts`（6 条）与
   `textureLoaderParity.spec.ts`（9 条）；`vitest run packages/virtual-mesh` **43 files / 351 passed + 4 skipped**；
   `types:packages` 25 包通过；许可门禁 99 项 0 失败；文档/体积/模块副作用等门禁通过。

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
> 均仅作同机相对趋势、不是跨机性能承诺。

### 3.1 128 场景（`citadel_128.vgm`，196,608 源三角 / 3,520 簇）

| 变体 | 对基线 diff / 强差异 | 前景 meanAbsDiff | PSNR / SSIM | 变暗 / 变亮 | submit p50/p95 (ms) | rAF p50/p95 (ms) | gpuDoneWait p50/p95 (ms) | 质量显存分项 / 设备总显存 |
|---|---|---:|---|---:|---:|---:|---:|---|
| 基线（PBR + 2048² 自阴影） | — | — | — | — | 0.6 / 2.1 | 17.5 / 18.3 | 3.7 / 5.1 | 39,447,824 B / 58.8 MB |
| **GTAO 开（`?ssao=1`）** | 161,578 px（13.36%）/ 130,131 px（10.76%） | **2.190** | 22.22 dB / 0.92525 | 130,131 / 0 | 0.6 / 2.4 | 17.5 / 18.3 | 3.9 / 5.3 | 41,867,024 B（+2,419,200）/ 60.0 MB |
| 阴影 1024² 回退（`?shadowmap=1024`） | 4,060 px（0.34%）/ 804 px（0.067%） | 0.018 | 45.28 dB / 0.99753 | 149 / 655 | 0.7 / 2.5 | 17.5 / 18.2 | 3.9 / 5.1 | 阴影 16,777,216 → 4,194,304 B |
| 真实 2K AVIF（`assetmat=real&texfmt=auto`，含 GTAO） | 对比 2K PNG：82,176 px / **3 px 强差异** | 0.034 | **53.46 dB / 0.99988** | 3 / 0 | 0.7 / 2.4 | 17.5 / 18.6 | 4.1 / 7.0 | 41,867,024 B / 149.1 MB（纹理 128.05 MB） |
| 真实 2K VTC1 | 对比 2K PNG：88,844 px / 8 px 强差异 | 0.042 | 51.56 dB / 0.99984 | 5 / 3 | 0.8 / 2.7 | 17.5 / 18.2 | 5.9 / 7.6 | 贴图字节 14,680,320 B；加载 545.8 ms |
| 真实 2K PNG（参考） | — | — | — | — | 0.7 / 2.6 | 17.4 / 18.5 | 4.2 / 8.1 | 贴图字节 20,358,519 B；加载 321.3 ms |
| 真实 1K AVIF | 对比 2K AVIF：99,819 px / 4 px 强差异 | 0.051 | 50.88 dB / 0.99969 | 3 / 1 | 0.6 / 2.5 | 17.5 / 18.5 | 3.9 / 6.1 | 贴图字节 338,333 B；加载 58.3 ms |

- GTAO 尺度归一化（`getPhaseCState().gtao`）：0.1× → radiusWorld 0.0198139 / 相机半径 1.4 / 比值 0.0141528；
  1× → 0.198139 / 14 / 0.0141528；10× → 1.98139 / 140 / 0.0141528（屏幕像素半径恒定）。
- 真实素材缺失回退（拦截 `real/*` 为 404）：`source=fallback-procedural`、HUD notice 明确提示、程序化 VTC1 4/4 通道加载、
  page/validation/console.error 均为 0（浏览器网络 404 日志为预期）。
- 示例切换 API：`setMaterialSource('real')→setTextureFormat('vtc1')→setTextureResolution('1k')→setShadowMapSize(1024)`
  均生效（阴影状态 1024²，最终恢复 procedural/2048²），0 error。

### 3.2 真实照片级 2K / 1K 贴图离线基准（PNG / AVIF 4:4:4 / VTC1）

工具：`node tools/vgm-offline/build-real-pbr-bench.mjs --src <本地素材目录> --modules <含 sharp/@jsquash/avif 的临时目录> --out <输出目录>`
（AVIF：`@jsquash/avif@2.1.1` / libavif 1.0.1 WASM，Apache-2.0，**仅离线评估不入仓库依赖**；4:4:4 BT.709；
quality baseColor 62 / normal 66 / ORM 58 / emissive 62；VTC1：BC1 / BC5 / BC4x3 / BC1；素材：DamagedHelmet，CC-BY-4.0）。

| 分辨率 | 通道 | PNG B | AVIF B | AVIF PSNR / 法线角 | VTC1 B | VTC1 PSNR / 法线角 | AVIF 编 / 解 ms | VTC1 编 / 解 ms |
|---|---|---:|---:|---|---:|---|---:|---:|
| 2K | baseColor | 7,013,766 | 565,194 | 39.64 dB | 2,097,216 | 35.21 dB | 6,764 / 761 | 390 / 81 |
| 2K | normal | 3,062,798 | 113,278 | 44.67 dB / 0.57° | 4,194,368 | 53.09 dB / 0.11° | 4,859 / 309 | 505 / 200 |
| 2K | ORM | 10,004,203 | 429,563 | 37.71 dB | 6,291,520 | 45.48 dB | 9,491 / 671 | 734 / 196 |
| 2K | emissive | 277,752 | 19,007 | 52.38 dB | 2,097,216 | 45.77 dB | 1,304 / 130 | 240 / 84 |
| **2K 合计** | 4 通道 | **20,358,519** | **1,127,042**（5.54%） | — | **14,680,320**（72.11%） | — | — | — |
| **1K 合计** | 4 通道 | 5,816,766 | **338,333**（5.82%） | — | 3,670,272（63.10%） | — | — | — |

- 说明：AVIF/PNG 基准是**无损 PNG**（RGBA8 像素参考），VM `compress-textures.py` 是真实 JPEG 照片→AVIF（JSON 43→21 MB ≈ −51.2%、37.5–40 dB、法线 1.91°），
  素材/源格式/分辨率/编码器（libavif 1.0.1 WASM vs avifenc CLI）不同，**不可直接横比**；
  本批 2K AVIF 体积 1.13 MB、baseColor 39.64 dB / normal 0.57° 与 VM 照片结果同量级（仅量级参考）。
- 运行时（浏览器）AVIF 解码由 Chrome 原生 `createImageBitmap` 完成：2K 4 通道并行墙钟 260–299 ms（单通道 120–261 ms），
  显著快于离线 Node WASM 解码（1.87 s 串行合计），且无需 `@jsquash/avif` 运行时依赖。
- 未做 Cb-null 2 通道（VM 对 normal/ARM 置 Cb=0）与纹理 BC5/BC4x3 直传：本仓 2K 四通道保持全 RGB 4:4:4，体积可再降但
  会牺牲 ORM B 通道（金属度）/normal Z；记录为后续项（§6）。

### 3.3 10M+（本地 `citadel_1024.vgm`，154,191,370 B，sha256 `a3c73822…ddd746`）

| 指标 | 全开（PBR 真实 2K AVIF + 共享 2048² 阴影 + GTAO + IBL + FXAA + triCull + 共享主场景阴影） | 基线（程序化 PBR + 2048² 自阴影） |
|---|---:|---:|
| 加载墙钟（含首帧/贴图） | **7,381 ms** | 7,195 ms |
| 选中簇 / 绘制三角形 | 9,700 / 1,009,043（剔除率 95.72%） | — |
| Hi-Z 两阶段遮挡（阶段一 / 补洞 / 最终） | 11,406 / 0 / 11,406 | — |
| 逐三角形剔除（输入 → 可见 / overflow / DrawIndirect） | 1,009,043 → **419,796（58.40%）** / 0 / `[3,419796,0,0]` | — |
| 质量显存分项 / 设备总显存 | **50,783,356 B（48.43 MiB）** / **694,040,893 B（661.9 MiB）** | — |
| 纹理显存 / 缓冲显存 | 144,830,293 B / 549,210,600 B | — |
| submit p50/p95 / rAF p50/p95 | 0.9 / 3.2 ms；17.6 / 18.4 ms | 0.7 / 2.4 ms；17.5 / 18.5 ms |
| 画面差异（全开 vs 基线） | 162,613 px（13.44%）强差异；meanAbsDiff 6.825；PSNR 12.08 dB；SSIM 0.1137 | — |
| 错误 | 0 console/page/validation error | 0 |

- 说明：10M+ 全开包含真实 2K 贴图 mip（纹理显存约 128 MB）与共享 2048² 阴影（16 MiB），设备总显存明显高于
  Phase C 记录的 550.6 MB（后者为 128² 程序化贴图 + 1024² 阴影）；**Phase C 的 10M+ 阈值（`maxQualityBytes=40 MiB`）
  为历史口径**，本批 2048² 阴影（+12 MiB）与 GTAO（+2.31 MiB）使质量分项升至 48.43 MiB，本文件与
  `1061d-parity-metrics.json` 为新口径；`1061c-quality-summary.json`/`thresholds.json` 保持历史不改（单测仍通过）。
- 10M+ 资产不入库，测量时临时放置 `packages/feng3d/examples/resources/virtual-mesh/citadel_1024.vgm`；脚本 `--big` 自动探测
  `citadel_1024.vgc`（优先）或 `.vgm`，缺失则记录 skipped。

---

## 4. 验收入口与复跑

### 4.1 本地复跑（干净 clone，Node 22）

```bash
npm ci --ignore-scripts --registry=https://registry.npmmirror.com --replace-registry-host=always
npm run build --workspace eslint-plugin-feng3d
npx vitest run packages/virtual-mesh
npm run types:packages

# 启动 dev server（另一终端；无可见窗口）
npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3000

# 128 场景 + 真实素材（本地有 resources/virtual-mesh/real/ 时自动验收；10M+ 本地有 citadel_1024 时加 --big）
node packages/feng3d/examples/src/renderer/virtualMeshParityVerify.mjs \
  --url http://127.0.0.1:3000/src/renderer/VirtualMeshDemo.html \
  --out ./tmp/vm-parity-evidence --screenshots ./tmp/vm-parity-evidence [--big]
```

### 4.2 本地准备真实素材 / 10M+（不入库）

- 真实素材：从 Khronos glTF Sample Assets `Models/DamagedHelmet/glTF`（CC-BY-4.0）获取 5 张 JPG 到本地目录（如 `tmp/real-assets/src/`），
  安装临时工具链（`sharp` + `@jsquash/avif@2.1.1`，例如 `npm install --prefix tmp/aviftools sharp @jsquash/avif@2.1.1`），执行：

```bash
node tools/vgm-offline/build-real-pbr-bench.mjs --src tmp/real-assets/src --modules tmp/aviftools \
  --out tmp/real-assets/out --copy-to packages/feng3d/examples/resources/virtual-mesh/real
```

  验证完成后删除 `packages/feng3d/examples/resources/virtual-mesh/real/`（不入库；`tmp/` 已在 `.gitignore`）。
- 10M+：按 `docs/virtual-mesh-offline-pipeline.md` 生成/放置 `citadel_1024.vgm`（或 `.vgc`）到
  `packages/feng3d/examples/resources/virtual-mesh/`（`.gitignore` 已忽略），验证后删除。

### 4.3 复跑离线基准（真实素材体积/PSNR/法线角）

```bash
node tools/vgm-offline/build-real-pbr-bench.mjs --src tmp/real-assets/src --modules tmp/aviftools --out tmp/real-assets/out
```

### 4.4 截图/证据（`pr-screenshots@<evidence-commit>:1061-parity/`）

| 文件 | 用途 | 尺寸 | 非背景像素/占比 |
|---|---|---|---|
| `parity-128-base-canvas.png` | 128 基线纯画布（PBR+2048² 阴影） | 1440×840 | 161,703 / 13.37% |
| `parity-128-gtao-canvas.png` | **GTAO 开**纯画布（凹陷变暗；与基线 diff 13.36%） | 1440×840 | 161,703 / 13.37% |
| `parity-128-shadow1024-canvas.png` | 阴影 1024² 回退纯画布 | 1440×840 | 161,703 / 13.37% |
| `parity-real-2k-avif-canvas.png` | **真实 2K AVIF** 纯画布 | 1440×840 | 145,745 / 12.05% |
| `parity-real-2k-vtc1-canvas.png` | 真实 2K VTC1 纯画布 | 1440×840 | 145,720 / 12.05% |
| `parity-real-2k-png-canvas.png` | 真实 2K PNG 纯画布（参考） | 1440×840 | 145,644 / 12.04% |
| `parity-real-1k-avif-canvas.png` | 真实 1K AVIF 纯画布 | 1440×840 | 145,495 / 12.03% |
| `parity-real-fallback-canvas.png` | 真实素材缺失→程序化 VTC1 回退 | 1440×840 | 161,703 / 13.37% |
| `parity-128-base-hud.png` / `parity-128-gtao-hud.png` | HUD 全量数据（GTAO/阴影/材质/性能） | 1440×840 | 见 report |
| `parity-real-2k-avif-hud.png` | 真实 2K AVIF HUD（格式/字节/加载耗时） | 1440×840 | 见 report |
| `parity-10m-all-canvas.png` / `-hud.png` | 10M+ 全开纯画布 / HUD（本地资产） | 1440×840 | 149,640 / 12.37% |
| `report.json` / `run.log` | 10 项检查、逐场景指标/截图统计/日志 | — | 10/10 PASS |
| `metrics-offline-real-pbr.json` | 离线 2K/1K PNG/AVIF/VTC1 基准（无本机路径） | — | — |
| `1061d-parity-metrics.json` | 入库 canonical 量化数据副本 | — | — |

---

## 5. 与 webgpu-virtual-mesh 对比（更新；VM 数字仅参考、非同一资产/硬件/口径不直接横比）

| 效果/能力 | VM 参考（commit `563e2b04`） | 我们已达成（本批） | 还差什么 / 后续 |
|---|---|---|---|
| 环境遮蔽 | XeGTAO 半分辨率 2-Mip 线性深度 + LDS 双边去噪 | **2-pass 半分辨率 GTAO**（法线重建 + 6 方向×4 步 horizon + 5×5 双边深度去噪）；128 场景变暗 13.36%/强差异 10.76%/meanAbsDiff 2.19；尺度 0.1×/1×/10× 归一；显存 2.31 MiB；开关回退基线 | VM 2-Mip 深度金字塔 + LDS 共享内存双侧去噪、半分辨率 1-pass 打包更省带宽；后续可做 2-mip/LDS（非必须，效果已接近） |
| 阴影 | 单方向光 **2048²** + 5-tap rotated PCF（无多光源图集） | 默认 **2048²**（自阴影/示例共享主场景 DirectionalLight 2048²），3×3 PCF（9 tap，≥ VM 5-tap），1024² 回退；2048 vs 1024 强差异 0.067%/PSNR 45.28 dB；显存 16 MiB vs 4 MiB；`shadowMapSize` 可调/可回退 | 5-tap rotated PCF 为近似等价实现（3×3 更平滑）；多光源阴影/图集仍留后续（VM 非必须）；Phase C 10M+ 历史阈值口径未更新 |
| 真实素材 + 压缩 | 真实照片扫描世界 + AVIF 4:4:4（normal/ARM Cb-null 2 通道）+ WTX1 | **真实照片级 2K/1K PBR 4 通道（DamagedHelmet，CC-BY-4.0）+ AVIF 运行时加载**（`createImageBitmap`，无依赖）；默认 `auto=AVIF→PNG→VTC1`；2K AVIF 1.13 MB（PNG 5.54%、VTC1 7.68%），渲染 vs PNG 强差异 3 px/PSNR 53.46 dB/SSIM 0.99988；缺失回退程序化 VTC1 | 真实素材包不入库（仅本地/文档命令），未做 Cb-null 2 通道（可再降体积）、AVIF 默认入库/托管策略（#1060 决策）、全通道 BC 直传与 1K/2K 素材打包 |
| 材质/光照 | 编译期材质/光照 hook；5 个扫描世界 | 现有 4 通道 PBR + GGX/Smith/Schlick + 真实 2K 贴图运行时 + 默认程序化 VTC1 回退 | 与 feng3d 标准材质/PBR Texture 对象/编辑器统一（后续） |
| IBL / 天空 | 可插拔程序化天空/光照 hook，无预过滤 IBL/BRDF LUT | 程序化 32²×6 cubemap（24 KiB）环境光/反射（Phase C） | 预过滤 mip/BRDF LUT、外部 SkyBox 自动接入（后续，VM 也无） |
| 抗锯齿 | 源码未见独立 AA pass | FXAA（−18% 边缘梯度）+ MSAA 4×（+58 MB），默认关（Phase C） | 完整 TAA 留后续（VM 也无） |
| 遮挡剔除 / 逐三角形 | 两阶段 Hi-Z + 逐三角形 LDS 压缩；107.48M 单世界 / 253.2M 五世界 | 两阶段 Hi-Z + GPU 间接分发 + 逐三角形剔除：10M+ 输入 1,009,043→可见 419,796（overflow 0，DrawIndirect `[3,419796,0,0]`）；128 场景同 Phase C | 100M+ 多世界、同口径基准（#1063）；本批未改剔除实现 |
| 同资源 10M+ 性能/显存 | #1075 A2 同资产（`citadel_1024` 12.58M）：VM 页池 36–56 MB 级、全帧 GPU/离线 787 FPS 仅参考；未改其数字 | 本地 `citadel_1024` 全开：加载 7.38 s、submit p95 3.2 ms、rAF p50 17.6 ms、质量显存 48.43 MiB、设备总显存 661.9 MiB（含真实 2K 纹理 128 MB）；0 error | 同条件（同素材/同开关/同显存口径）完整基准与紧致 2K 纹理 GPU 直传留 #1063 / #1060；本批不同口径仅作量级参考 |
| 流式/预算 | 12 Worker Range + 32 MB 紧预算收敛 | Phase C/#1059 既有能力保持，本批未改 | B 流式冲刺负责（非本批范围） |

> 口径声明：VM 的 2048²/5-tap PCF、XeGTAO 2-Mip/LDS、AVIF 42.92→20.95 MB（−51.2%、37.5–40 dB、法线 1.91°）、
> 107.48M/253.2M 三角、787 FPS / SSIM 0.9921 / 39.80 dB 等数字全部来自 VM commit `563e2b04`/公开资料，**仅作参考且未修改**；
> 场景、素材、硬件（VM 公开成绩为 AMD 8060S；本机 adapter `nvidia/ampere`）、统计口径（VM 全帧 GPU/不同世界 vs 本仓
> shade/post pass 子集 + CPU submit + 单资产 citadel）不同，**不直接横比、不作为本仓阈值/性能承诺**。

---

## 6. 剩余项 / 风险与后续映射

| 剩余/边界 | 影响 | 后续映射 |
|---|---|---|
| 真实 PBR 素材当前仅本地（`tmp/` + 临时 resources），不入库 | 干净 clone/预览默认程序化 VTC1；需本地准备素材才能看真实 2K 效果 | #1060 真实素材来源/托管/默认策略决策；本批提供 `tools/vgm-offline/build-real-pbr-bench.mjs` 与文档命令 |
| AVIF 解码依赖浏览器 `createImageBitmap`（Chrome/Safari/Firefox 支持；Node 单测注入 mock） | 极旧浏览器无 AVIF 时自动回退 PNG/VTC1（已验证 HTTP 404 回退）；无运行时 WASM 依赖 | 已含回退；Node/离线仍用 `@jsquash/avif` 仅作评估 |
| 未做 normal/ORM Cb-null 2 通道、BC5/BC4x3 GPU 直传、纹理 BC mip | 真实 2K 贴图 GPU 显存 128 MB（RGBA8+mip）；AVIF 体积可再降但改通道精度 | #1060 后续（BC 直传已有 `uploadVtc1ToGpuTexture`，引擎 `Texture` 对象接入留后续） |
| GTAO 为半分辨率单 mip 深度（每像素读全分辨率 depth32float，29 次 textureLoad/半分辨率像素）而非 VM 的 2-Mip 线性深度金字塔 + LDS | 画质接近 VM，带宽略高；显存仅 2.31 MiB | 可后续优化 2-mip/LDS；非 VM 齐平阻塞项 |
| GPU timestamp 仅覆盖 shade/post（AO pass 未纳入 timestampQuery），`gpuDoneWaitMs` 含 vsync/合成抖动 | 性能只作同机相对趋势，不构成跨机承诺 | #1063 跨机/自托管 GPU 基准；AO pass 计时可选 |
| Phase C 10M+ 历史阈值（`maxQualityBytes=40 MiB`）早于 2048² 阴影 + GTAO（新质量分项 48.43 MiB） | 历史 `1061c-quality-summary.json` 不改；重跑旧 Phase C `--big` 阈值脚本会以新默认值超阈值 | 本批新口径见 `1061d-parity-metrics.json`；阈值迁移留 #1063/后续，不在本批改历史基线 |
| 多光源阴影/图集、预过滤 cubemap IBL/BRDF LUT、完整 TAA | VM 非必须/也未实现全部；属更高阶效果 | 列为后续（§5 表），不阻塞本批 |
| 真实素材许可 | DamagedHelmet CC-BY-4.0（作者 ctxwing / theblueturtle_，来源 Khronos glTF Sample Assets）；仅本地评估、不入库；本仓代码/着色器/脚本均为原创 MIT，未复制 VM 代码/素材 | 使用/入库前保留署名与许可声明；非商用口径按负责人决定不阻断 |
| 10M+ 设备总显存 661.9 MiB 含 2K 纹理 128 MB | 低显存档位可回退 1K/程序化或 1024² 阴影/关 AO | `recommendQualityProfile` 与示例开关可分别关闭/降档 |

---

## 7. 文件落点

- 运行时/着色器：`packages/virtual-mesh/src/quality/gtao.ts`（参数/尺度/视深压缩/纯函数）、
  `packages/virtual-mesh/src/shaders/tsl/gtao.ts`（AO + 双边去噪 TSL）、`shaders/tsl/postprocess.ts`（采样模糊 AO）、
  `quality/shadow.ts`（默认 2048/回退 1024/`resolveShadowMapSize`）、`data/VirtualMeshScene.ts`（`shadowMapSize`）、
  `logic/VirtualMeshTextureLoader.ts`（真实贴图 AVIF/PNG/VTC1 运行时加载/回退/统计）、`logic/VirtualMeshRuntime.ts`（AO pass/2048 阴影/显存分项）、
  `quality/mobile-compat.ts`（GTAO/2048 档位）、`shaders/tsl/pbr.ts`（默认常数 2048）。
- 示例：`packages/feng3d/examples/src/renderer/VirtualMeshDemo.{html,ts}`（GTAO 文案、真实 PBR 材质/格式/分辨率/阴影尺寸控件与 API、HUD/Debug 诊断）、
  `virtualMeshParityVerify.mjs`（10 项 headless 验收）。
- 测试：`packages/virtual-mesh/test/qualityParity.spec.ts`、`textureLoaderParity.spec.ts`，并同步 `qualityPhaseC.spec.ts`/`shaders.spec.ts` 的 2048/GTAO 预期。
- 工具/数据：`tools/vgm-offline/build-real-pbr-bench.mjs`、`docs/benchmarks/1061d-parity-metrics.json`、`docs/benchmarks/README.md`、`docs/virtual-mesh-quality.md` §27。
