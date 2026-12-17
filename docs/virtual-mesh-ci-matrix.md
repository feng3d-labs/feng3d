# 虚拟几何 M2 工程化：跨 GPU / 浏览器 / Windows D3D12 验证矩阵与 CI 资产链路（#1063 Phase A）

> 现状：🔶 **Phase A 已落地**（2026-12-17）：e2e 视觉基线（3 个示例页 + 阈值/golden 门禁）、CI 离线资产构建/打包/验证链路（Linux g++ + Node 22）、M2 轻量基准与阈值比较脚本、跨 GPU/浏览器/Windows 后端验证记录；跨 GPU 全矩阵、自托管 GPU 像素门禁、10M+ 跨机基准与更多场景留 **Phase B**（见 §7）。
>
> 关联 issue：[feng3d-labs/feng3d#1063](https://github.com/feng3d-labs/feng3d/issues/1063)（M2 里程碑 #11；Phase A 部分交付，issue 保持 OPEN）；分工：#1065 负责单元/不变量/边缘测试（本批不重复）；#1059/#1060/#1061/#1076 的脚本、指标与资产作为输入。
>
> 相关文档：[virtual-mesh-benchmark-thresholds.md](./virtual-mesh-benchmark-thresholds.md)（基准/阈值口径）、[virtual-mesh-tests.md](./virtual-mesh-tests.md)（单测清单与命令）、[virtual-mesh-benchmarks.md](./virtual-mesh-benchmarks.md)（#1056 指标口径）、[virtual-mesh-quality.md](./virtual-mesh-quality.md)（#1061 画质）、[virtual-mesh-streaming.md](./virtual-mesh-streaming.md)（#1059 流式）、[virtual-mesh-codec.md](./virtual-mesh-codec.md)（#1060 编解码）、[CI.md](./CI.md)（CI 全景）。

## 1. 验证矩阵（实测记录，未验证项如实列出）

| 环境 | 浏览器 / 版本 | WebGPU 适配器 / 后端证据 | 验证项与命令 | 结果 | 证据 |
|---|---|---|---|---|---|
| Windows 10 Pro 19045 · i7-10700F · 48 GB · NVIDIA RTX 3070（驱动 32.0.15.6094） | Chrome 159.0.8154.60 headless | `adapterInfo=nvidia / ampere /  / `；`isFallbackAdapter=false`；22 个 adapter features（含 `timestamp-query`、`bgra8unorm-storage`、`indirect-first-instance`、`chromium-experimental-multi-draw-indirect`）；CDP `SystemInfo`：设备 `NVIDIA GeForce RTX 3070` + `Microsoft Basic Render Driver`，`featureStatus.webgpu=enabled` | ① e2e 视觉基线 `npm run test:e2e:virtual-mesh`（3 页，1440×840 DPR=1）<br>② M2 轻量基准 `npm run bench:virtual-mesh:m2` + `node scripts/check-virtual-mesh-bench.mjs --measured ...`<br>③ 既有 #1061 画质验收脚本 `packages/feng3d/examples/src/renderer/virtualMeshQualityVerify.mjs`（`citadel_128.vgm`）<br>④ 基准比较器单测 `npx vitest run scripts/test/virtualMeshBenchThresholds.spec.ts` | ① **3/3 PASS**（连续 3 次重跑像素差异 0）<br>② **29/29 检查 PASS**，比较器硬门禁 15/15 + 性能阈值 **22/22 PASS**<br>③ **50/50 PASS**（Hi-Z/VisBuffer/回退/静止 60 rAF/0 error）<br>④ **9/9 PASS** | `.verify/virtualMesh.spec.ts/*.png`（基线）；`pr-screenshots` 分支 `1063/`（日志/截图/基准 JSON）；本文件 §3–§5 |
| 同上（Windows 10 + RTX 3070） | Chrome 159 headless + **`--use-webgpu-adapter=d3d12`**（强制 Windows D3D12 路径） | `adapterInfo=nvidia / ampere /  / `；`hasGpu=true`；强制 flag 下适配器/特性与默认一致 | `VM_E2E_CHROME_ARGS="--use-webgpu-adapter=d3d12" npm run test:e2e:virtual-mesh` | **3/3 PASS**（基线像素与默认 Chrome 完全一致） | `pr-screenshots/1063/` e2e-d3d12 日志 |
| 同上（Windows 10 + RTX 3070） | **Edge 159.0.4402.55** headless | `adapterInfo=nvidia / ampere /  / `；UA 含 `Edg/159.0.0.0` | ① `PLAYWRIGHT_CHANNEL=msedge npm run test:e2e:virtual-mesh`（与 Chrome 生成的基线比对）<br>② `node scripts/bench-virtual-mesh-m2.mjs --browser msedge` + 比较器（跨浏览器 → 性能阈值 SKIP） | ① **3/3 PASS**（像素与 Chrome 基线一致）<br>② **29/29 硬门禁 PASS**；比较器硬门禁 12/12，性能阈值 22 项 `SKIP(cross-env: browser msedge≠chrome; browser.version ...)`；记录值：`rafP50=17.5 ms`、`gpuP50=0.036 ms`、流式 `rangeRequests=28 / bytes=707,129 / decodedPages=104` | `pr-screenshots/1063/bench-edge.json` / 日志 |
| 同上（Windows 10 + RTX 3070 的 CPU/软件渲染） | Chrome 159 headless + **`--use-webgpu-adapter=swiftshader`** | `adapterInfo=google / swiftshader /  / `（软件适配器，`isFallbackAdapter` 语义由 `adapter.info` 判别） | ① `VM_E2E_CHROME_ARGS="--use-webgpu-adapter=swiftshader" npm run test:e2e:virtual-mesh`<br>② `node scripts/bench-virtual-mesh-m2.mjs --adapter swiftshader --allow-software --warmup 10 --frames 30` + 比较器 | ① **3/3 PASS**（仅行为层：就绪/非回退/资产 `citadel_128`/0 error；软件渲染下记录亮像素 annotation，但**不作亮像素阈值/截图断言**，像素基线按设计跳过）<br>② **29/29 硬门禁 PASS**；性能阈值 22 项 `SKIP(software-renderer)`；`gpuP50=12.179 ms`、`rafP50=43 ms`（与硬件 0.127 ms / 17.4 ms 对比证明软件耗时不可作性能依据） | `pr-screenshots/1063/bench-swiftshader.json` / 日志 |
| WSL2 Ubuntu 24.04 · g++ 13.3.0 · Node v22.24.0（无浏览器/无 GPU） | —（纯离线链路） | — | `node scripts/vm-asset-pipeline.mjs --out tmp/vm-asset-pipeline --res 32`（等价 GitHub Actions `virtual-mesh-assets` job）与 `--builder ...` 缓存复用复跑 | **11/11 PASS**（首次含编译 11.26 s：编译 9.98 s + 链路 1.29 s）；缓存复用 **10/10 PASS / 1.31 s** | `pr-screenshots/1063/vm-asset-pipeline.report.json` / `run.log` |
| GitHub Actions `ubuntu-latest`（CI） | 系统 Chrome + SwiftShader（无 GPU） | `virtual-mesh-e2e` job 中由页面 `adapterInfo` 判定软件适配器 | ① `virtual-mesh-assets`：`vm-asset-pipeline.mjs` + `check-virtual-mesh-bench --check-baseline`（CI 首次冷缓存 job 墙钟 23 s，其中编译 7.54 s / pipeline 8.39 s；缓存命中 job 墙钟 13–15 s，PASS）<br>② `virtual-mesh-e2e`：`npm run test:e2e:virtual-mesh`（软件适配器 → 仅严格校验行为层：就绪/非回退/资产/0 error；像素/亮像素阈值/截图/流式收敛在真实 GPU 上校验） | **CI run 49948501462（head `efb9409ac`）与 49949505855（head `ca13cb878`）均全绿**：`virtual-mesh-assets` 15 s / 13 s pass、`virtual-mesh-e2e` 59 s / 63 s pass、质量门禁 5m11s / 6m24s pass、编辑器 46 s / 44 s pass、编辑器 e2e 3m47s / 3m57s pass。首次 run 49947155979 暴露托管 runner 的 SwiftShader 设备数秒后被回收（画布截图为黑、流式收敛卡在提交帧），已按本行口径修正后连续两次全绿 | 本地强制 SwiftShader 行仅为软件适配器冒烟；完整像素/基准在真实 GPU 上运行 |
| **未验证（Phase B）** | Firefox / Safari / 移动端浏览器 | AMD / Intel / 集成 GPU / 其他驱动；Linux 硬件 GPU；macOS；Android / iOS 真机；Vulkan 后端 | 跨 GPU/浏览器全矩阵、5 world 多资产场景、10M+ 资产跨机基准、Windows 其它驱动 | **未验证**（不虚报；本机仅 NVIDIA RTX 3070 + Chrome/Edge 159） | 见 §7 风险 → Phase B |

### 1.1 后端证据口径（不虚报）

- 浏览器 WebGPU API **不暴露 Dawn 后端名字符串**（`GPUAdapter.info` 只有 `vendor/architecture/device/description`）。因此：
  - Windows 上 Chrome/Edge 默认启动与 `--use-webgpu-adapter=d3d12` 强制启动都返回 `nvidia / ampere`，且强制 D3D12 下 e2e 3/3 通过——本文件记录为「**Windows 强制 D3D12 flag 路径实测通过**」；不把 `chrome://gpu` 或未验证的 Vulkan 路径写成已验证。
  - CDP `SystemInfo.getInfo().gpu.auxAttributes` 的 `glImplementationParts=(gl=egl-angle,angle=d3d11)` / `supportsDx12=false` 描述的是 **ANGLE GL 上下文能力**，不是 Dawn/WebGPU 后端，不能拿来冒充 WebGPU D3D12 证据；该输出仅作为系统 GPU 设备（RTX 3070 + Basic Render Driver）与 `webgpu=enabled` 的旁证。
  - 软件路径可用 `--use-webgpu-adapter=swiftshader` 明确切换，`adapterInfo` 变为 `google / swiftshader`，与硬件 `nvidia / ampere` 可区分；`--use-webgpu-adapter=vulkan` 在本机 `supportsVulkan=false` 环境下仍返回 `nvidia / ampere`，**无法确认实际后端**，不计入 Vulkan 已验证。
- 采样协议：headless Chrome/Edge，视口 1440×840、DPR=1；rAF 60 Hz vsync 上限；GPU timestamp 仅覆盖 `@feng3d/virtual-mesh` 的 `VirtualMeshShade` RenderPass（非整帧，且受频率/功耗波动，见 [virtual-mesh-benchmark-thresholds.md](./virtual-mesh-benchmark-thresholds.md)）。

## 2. e2e 视觉基线（核心交付）

### 2.1 接入方式

| 项 | 内容 |
|---|---|
| 清单 | `e2e/virtualMesh.config.ts`：3 个示例页（`VirtualMeshDemo`、`VirtualMeshMetricsDemo`、`VirtualMeshStreamingDemo`），每项含 `url`、页面调试 API 名、确定性视角、`maxDiffPixelRatio=0.01`、`minLitPixels=20000` |
| 用例 | `e2e/virtualMesh.spec.ts`：复用根 `playwright.config.ts`（dev server 3000、单 worker、`channel: chrome`、`.verify/{testFileName}/{arg}{ext}` 快照路径） |
| 命令 | `npm run test:e2e:virtual-mesh`（校验）；`npm run test:e2e:virtual-mesh:update`（真实 GPU 重新生成基线，之后必须 `npm run golden:update` 显式刷新 `scripts/e2e-golden-baseline.json`） |
| 基线位置 | `.verify/virtualMesh.spec.ts/{VirtualMeshDemo,VirtualMeshMetricsDemo,VirtualMeshStreamingDemo}.png`（沿用仓库既有 `.verify/` 基线入库约定；`e2e-golden-baseline.json` 共 201 个基线） |
| 输入资产 | 仓库内轻量预览资产 `packages/feng3d/examples/resources/virtual-mesh/citadel_128.vgm`（2,470,327 B / sha256 `7c937be1…e12646`；页面默认清单直接加载，零 404 探测、非回退） |
| 画面口径 | 1440×840 DPR=1；隐藏覆盖层（`.panel, #banner, #progress`）后只比较 WebGPU 画布；确定性视角：Demo 默认全貌 / Metrics 视角 A / Streaming `near`（收敛后）；`toHaveScreenshot` 容差 `0.01`（未放宽，R8 例外 0/1） |
| 判定层次 | **行为层**（所有环境含无 GPU CI）：就绪且非回退、资产为 `citadel_128`、页面自身与 Playwright 收集的 console/page/validation error 为 0（软件渲染下仅放行 device/gpu/instance dropped 环境噪声；软件渲染下亮像素仅记录 annotation，**不作亮像素阈值/截图断言**）；**真实 GPU 追加**：画布亮像素 ≥ 20000（防黑屏）、流式收敛且解码页 CRC 校验数=解码页数、Range 请求 > 0、与像素基线比对；**像素层**（仅真实 GPU）：与基线比对 |
| CI 能力说明 | GitHub 托管 runner 无 GPU：实测其软件 WebGPU（SwiftShader）设备在数秒后被回收、画布截图为黑、流式收敛等待会卡在「提交帧」——与 `docs/CI.md` §2.3 对无 GPU runner 的记录一致。因此 `virtual-mesh-e2e` job 只严格校验行为层（就绪/非回退/资产/0 error），检测到软件适配器后跳过像素基线、画布黑屏与流式收敛断言（亮像素仅记 annotation），**不作亮像素阈值/截图断言**；**CI 托管 runner 的 SwiftShader 仅验证行为层；真实 GPU 像素基线由本地实测证据覆盖，自托管 GPU 像素门禁为 Phase B**；完整基准同样在真实 GPU 上运行（本地/自托管 GPU runner） |

### 2.2 基线记录（环境 / commit / 阈值 / 统计）

| 项 | 值 |
|---|---|
| 生成时间 | 2026-12-17 |
| 生成代码基线 | 分支 `feat/virtual-mesh-m2-engineering`（base `origin/master=30b1aeb3d`；基线图随本 PR 提交，合并后以 PR head 为准） |
| 环境 | Windows 10 Pro 19045 · Chrome 159.0.8154.60 headless · NVIDIA RTX 3070（驱动 32.0.15.6094）· adapter `nvidia / ampere` · Viewport 1440×840 DPR=1 · `PLAYWRIGHT_HEADLESS=1` |
| 资产 | `citadel_128.vgm` 2,470,327 B / sha256 `7c937be174eb659449032be0dd930bdb63c210148eaf7f83332fc12395e12646` |
| 收敛/等待 | 页面 `waitIdle`/`waitForConverged` + 5 个 rAF + 隐藏面板后再等 2 个 rAF；无动画/随机（`setAutoRotate(false)`、`setContinuousRender(false)`） |
| 基线 PNG | 3 张（明细见下表） |
| 稳定性 | 同机连续 3 次运行（1 次生成 + 2 次校验）均 3/3 PASS，像素差异 0 像素；Edge 159 使用同一基线 3/3 PASS；强制 D3D12 3/3 PASS |
| 阈值 | `maxDiffPixelRatio=0.01`（与全局默认一致；`scripts/check-e2e-thresholds.mjs` 已纳入 `e2e/virtualMesh.config.ts` 扫描，放宽上限 1 项且须中文理由，当前 0/1） |
| 门禁联动 | `scripts/check-e2e-golden.mjs` 自动覆盖 `.verify/virtualMesh.spec.ts/*.png`（当前 201 个基线，未显式刷新清单即失败）；`npm run test:e2e` 也会执行该 spec |

| 基线文件 | 视角/说明 | 尺寸 | 大小 | sha256 | 亮像素（RGB 和 > 50） | 亮像素占比 | 高亮像素（>160） | 平均 RGB 和 |
|---|---|---|---:|---|---:|---:|---:|---:|
| `.verify/virtualMesh.spec.ts/VirtualMeshDemo.png` | 默认全貌（Hi-Z + VisBuffer 默认开启） | 1440×840 | 251,250 B | `92e7aae3…f54f7c` | 161,703 | 13.37% | 106,831 | 55.15 |
| `.verify/virtualMesh.spec.ts/VirtualMeshMetricsDemo.png` | 固定视角 A 全貌 | 1440×840 | 251,250 B | `92e7aae3…f54f7c` | 161,703 | 13.37% | 106,831 | 55.15 |
| `.verify/virtualMesh.spec.ts/VirtualMeshStreamingDemo.png` | 流式收敛后近景 `near` | 1440×840 | 510,854 B | `16995f6b…658ae` | 1,209,600 | 100.00% | 784,459 | 222.95 |

> 说明：Demo 与 Metrics 使用同一视角（默认全貌）且同资产同时刻，画面逐字节一致（sha256 相同，属确定性证据，不是漏测）；Streaming 用 `near` 近景覆盖不同 LOD/页集合路径。

### 2.3 干净 clone 复核命令

```bash
npm ci
npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3000 --strictPort   # 或让 Playwright 自起
PLAYWRIGHT_HEADLESS=1 npm run test:e2e:virtual-mesh              # 真实 GPU：行为层 + 亮像素≥20000 + 像素基线；软件/无 GPU：仅严格行为层（亮像素只记 annotation，不作阈值/截图断言，跳过像素基线）
node scripts/check-e2e-thresholds.mjs && node scripts/check-e2e-golden.mjs
# 跨浏览器/软件冒烟（可选）：
PLAYWRIGHT_HEADLESS=1 PLAYWRIGHT_CHANNEL=msedge npm run test:e2e:virtual-mesh
PLAYWRIGHT_HEADLESS=1 VM_E2E_CHROME_ARGS="--use-webgpu-adapter=swiftshader" npm run test:e2e:virtual-mesh
```

## 3. CI 离线资产构建链路（`virtual-mesh-assets` job）

### 3.1 链路与命令

`scripts/vm-asset-pipeline.mjs`（零 npm 依赖，只需 system g++ 与 Node 22）在 `ci.yml` 末尾的 `virtual-mesh-assets` job 中运行：

```bash
node scripts/vm-asset-pipeline.mjs --out tmp/vm-asset-pipeline --builder .ci-cache/vgm-builder --res 32
node scripts/check-virtual-mesh-bench.mjs --check-baseline
```

链路步骤（每步均有 PASS/FAIL 检查项与耗时记录，写入 `report.json` / `run.log`）：

1. **编译/复用 `vgm-builder`**（`tools/vgm-builder` C++20 + OpenMP）：`--builder .ci-cache/vgm-builder` 已存在（缓存命中）则跳过编译，否则 `g++ -O3 -std=c++20 -fopenmp -Wall -Wextra tools/vgm-builder/main.cpp -o <builder>`；
2. **小型确定性资产**：`--preset small --res 32` 连续构建两次到临时文件，断言逐字节一致（本次实测 `159,274 B` / sha256 `910aba48…ee4b476`，同参数双次构建一致；不跨编译器冻结 C++ 产物 sha256，避免 runner 升级误红）；
3. **结构/不变量校验**：`tools/vgm-offline/verify-vgm.mjs` + `verify-vgm-invariants.mjs`（`RESULT=OK`）；
4. **打包与解码校验**：`pack-vgc1.mjs --verify --manifest --stats --pages-per-slice 4` → 再打包一次比对 `.vgc` 确定性 → `verify-vgc.mjs --vgm <源> --decode`（逐页 VMZ8 重组与源 `.vgm` bit-exact）；
5. **仓库内预览资产 `citadel_128.vgm` 全量链路**：校验源 sha256= `7c937be1…e12646` → `verify-vgm-invariants` → `pack-vgc1 --verify` → 断言默认（#1060 Phase B v1.1/VMR3 元数据）`.vgc` 字节 `1,254,817 B` 与 sha256 `9dcca53a7cc0737feaca54aca6ba29d3321f79faa17faccf371211919f0f2750`，另以 `--metadata-codec vmt3` 断言 Phase A v1.0 字节 `1,265,377 B` / sha256 `1841d6c9d971c89f57e3f98e5248b9e8facc1f54279a57514a697317f8dd9a8b`（兼容回归）→ `verify-vgc --decode --vgm`（200 页结构/CRC/逐页解码）；
6. 上传 `report.json` / `run.log` / manifest 为 Actions artifact（`vm-asset-pipeline-<run_id>-attempt<n>`，保留 14 天）。

### 3.2 缓存策略与耗时（实测）

| 场景 | 命令 | 耗时 | 结果 |
|---|---|---:|---|
| 冷缓存（编译 builder） | `node scripts/vm-asset-pipeline.mjs --out tmp/vm-asset-pipeline --res 32`（WSL Ubuntu 24.04 g++ 13.3 / Node 22.24.0） | 总 **11.26 s**（编译 9.98 s；两次 small 构建 0.35 s；verify 0.09 s；small pack 0.21 s + 解码校验 0.07 s；citadel pack 0.29 s + 解码校验 0.12 s） | 11/11 PASS |
| 命中缓存（复用 builder） | `--builder <已编译 builder>` | 总 **1.31 s** | 10/10 PASS |

- Actions 缓存：`actions/cache@v4` 缓存 `.ci-cache/vgm-builder`，key=`vgm-builder-${{ runner.os }}-${{ hashFiles('tools/vgm-builder/**') }}`，源码变更自动失效；命中时脚本直接复用（省 ~10 s 编译）。
- 大资产不入库：`tmp/vm-asset-pipeline/` 被 `.gitignore` 忽略；仓库唯一入库 `.vgm` 仍是 `citadel_128.vgm`（2.36 MiB，`.gitignore` 单文件例外，见 #1076）。GitHub runner 自带 g++ 13.3 / Node 22，job 不执行 `npm ci`、不依赖 GPU。

## 4. 基准与阈值门禁（概述）

完整口径、22 项性能阈值表与限制见 [virtual-mesh-benchmark-thresholds.md](./virtual-mesh-benchmark-thresholds.md)。要点：

- 新增 `scripts/bench-virtual-mesh-m2.mjs`：使用 `citadel_128.vgm` 对三个示例页采集冷/热缓存加载、Metrics 视角 A 帧时（rAF/CPU/submit/GPU timestamp）、流式 Range 请求/字节/Worker 解码/页完整性/收敛，输出小型 JSON + CSV + 可选截图（硬件实测 29/29 检查 PASS）；
- 新增 `scripts/check-virtual-mesh-bench.mjs`：`--check-baseline` 离线校验基线 schema/常量/阈值防止无声放宽（CI `virtual-mesh-assets` job）；`--measured` 比较实测与基线，硬门禁始终执行，性能阈值仅在真实 GPU 且环境指纹一致时按 `max(baseline×maxRatio, baseline+allowance)` 判定，软件渲染/跨环境如实 `SKIP` 不误判；
- 基线文件 `docs/benchmarks/1063-virtual-mesh-bench-baseline.json`（约 9.5 KB）与摘要 `docs/benchmarks/1063-virtual-mesh-bench.csv`（约 1.1 KB）；比较器单测 `scripts/test/virtualMeshBenchThresholds.spec.ts`（9 条，含阈值回归可发现/软件环境跳过/跨环境跳过/基线防漂移/流式整包回退检测）；
- 口径诚实：不把 webgpu-virtual-mesh（VM）公开数字（5 world 0.9921 / 39.80 dB / 787 FPS）当阈值（场景/资产/口径不可比，仅作口径参考）；软件 WebGPU 耗时（如 `gpuP50=12.179 ms` vs 硬件 `0.127 ms`）只记录不作性能证据；GPU timestamp 波动大（#1056 记录 0.217–2.140 ms），阈值允许宽容差且跨机不判定。

## 5. 门禁集成与文档同步

| 门禁/环节 | 衔接方式 |
|---|---|
| eslint（`lint:ci`） | 新增 `scripts/*.mjs`、`scripts/test/*.ts` 自动纳入既有 `scripts/**` 扫描（零警告口径）；`e2e/` 按仓库既有约定不在 eslint 范围 |
| 单元测试 / 覆盖率 | `scripts/test/virtualMeshBenchThresholds.spec.ts` 自动被 `scripts/test/**/*.spec.ts` 收集；不改变 `packages/*/src` 覆盖率分母，覆盖率地板/阈值无需调整 |
| R8 视觉阈值防漂移 | `scripts/check-e2e-thresholds.mjs` 扩充扫描 `e2e/virtualMesh.config.ts`（必须存在且登记 ≥1 页面；放宽项上限 1、须中文理由） |
| golden 防无声更新 | `scripts/check-e2e-golden.mjs` 自动纳入 `.verify/virtualMesh.spec.ts/*.png`，清单 `scripts/e2e-golden-baseline.json` 已刷新（201 个） |
| 文档漂移 | `scripts/check-docs-links.mjs` / `check-doc-refs-in-code.mjs` 覆盖本文件与基准文档/脚本引用；`docs/CI.md` 已同步 §2.4、R8 行、§6/§7 |
| 许可合规 | 新增脚本/文档/基准为 feng3d 原创 MIT；`node scripts/check-license-compliance.mjs` 99 项判据通过；不新增 / 不扩写许可检查（按负责人 2026-12-16 口径），不因许可阻断 |
| CI 执行 | `ci.yml` 末尾新增 `virtual-mesh-assets`（资产链路 + 基线离线校验 + artifact，CI 首次冷缓存 job 墙钟 23 s（编译 7.54 s / pipeline 8.39 s）、缓存命中 job 墙钟 13–15 s PASS）与 `virtual-mesh-e2e`（无 GPU 仅行为层 e2e + 失败诊断 artifact，CI 实测 59–63 s PASS）两个 job，均在现有 job 之后追加，不改既有步骤行号；基准硬门禁的实测比较在真实 GPU 上运行（`bench-virtual-mesh-m2` + `check-virtual-mesh-bench --measured`），CI 中由 `virtual-mesh-assets` 的 `--check-baseline` 与质量门禁的比较器单测（9 条）守住基线与判据 |
| 文档漂移 | `check-doc-refs-in-code.mjs` 本机实测 2804 文件 / 231 引用，CI 实测 2784 文件 / 231 引用（差异来自文件集合/平台临时文件，**以 CI 为准**）；`check-docs-links.mjs` 104 文件 / 808 链接坏链 0（本机与 CI 一致） |

## 6. 本地/CI 验收步骤（干净 clone）

```bash
# A. 纯 Node 离线门禁（无需浏览器/GPU）
node scripts/check-e2e-thresholds.mjs
node scripts/check-e2e-golden.mjs
node scripts/check-virtual-mesh-bench.mjs --check-baseline
npx vitest run scripts/test/virtualMeshBenchThresholds.spec.ts
node tools/vgm-offline/verify-test-fixtures.mjs

# B. 离线资产链路（Linux / WSL2，g++ C++20 + OpenMP + Node 22）
node scripts/vm-asset-pipeline.mjs --out tmp/vm-asset-pipeline --res 32

# C. e2e 视觉基线（真实 GPU：行为层 + 亮像素≥20000 + 像素基线比对；软件/无 GPU：仅严格行为层，亮像素只记录 annotation，不作亮像素阈值/截图断言）
npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3000 --strictPort
PLAYWRIGHT_HEADLESS=1 npm run test:e2e:virtual-mesh

# D. M2 轻量基准 + 阈值比较（真实 GPU 判定性能阈值；软件渲染需 --allow-software）
node scripts/bench-virtual-mesh-m2.mjs --out tmp/vm-bench/bench.json --screenshots tmp/vm-1063-evidence/bench
node scripts/check-virtual-mesh-bench.mjs --measured tmp/vm-bench/bench.json
```

预期：A 全部 `exit 0`（golden 201 个一致、阈值 0/1 放宽）；B `RESULT: PASS (11/11)`（缓存命中 10/10）；C 3 passed（真实 GPU 比对 3 张基线 + 亮像素≥20000；软件渲染仅严格行为层，亮像素只打印 `software-renderer` annotation，不作亮像素阈值/截图断言）；D `RESULT: PASS (29/29)` 且比较器硬门禁 15/15 + 性能阈值 22/22（同参考环境）或 `SKIP(software-renderer)`。

## 7. 风险与 Phase B 映射（不虚报）

| 项 | Phase A 现状 | 风险/限制 | Phase B 映射 |
|---|---|---|---|
| 跨 GPU 矩阵 | 仅本机 NVIDIA RTX 3070（Chrome/Edge 159 + SwiftShader 软件） | AMD/Intel/其他驱动/其他 GPU 未验证；阈值不跨 GPU 判定 | 多机/自托管 GPU runner 分环境基线；Windows/Linux/macOS 矩阵 |
| Windows D3D12 验证 | `--use-webgpu-adapter=d3d12` 强制路径下 e2e 3/3 + 适配器实测；默认启动同适配器 | 浏览器 API 不暴露后端名，无法打印 Dawn 后端字符串；未单独验证 Vulkan/其他后端 | 使用 Chromium 日志/Dawn 调试开关或独立构建确认后端名，并补 Vulkan/ANGLE 路径对照 |
| e2e 像素基线进 CI | 真实 GPU 本地/标签环境可跑；CI `virtual-mesh-e2e` 为无 GPU 行为层（像素/画布/流式收敛自动跳过并 annotation） | 托管 runner 无 GPU 且 SwiftShader 设备数秒后被回收——像素/收敛回归只能本地/自托管发现 | 接入自托管 GPU runner（Phase B）；软件环境基线仅作可选冒烟 |
| 视觉场景覆盖 | 3 个核心页面各 1 个确定性视角（3 张基线） | 未覆盖调试视图、多视角、静态基线并排、Hi-Z/VisBuffer 调试模式等 | 追加更多确定性场景/视角基线并控制基线与时长预算 |
| 性能基准 | `citadel_128` 轻量基准（29 项硬门禁 + 22 项同环境阈值）+ #1056/#1059/#1060/#1061 既有数据引用 | 非 10M+ 资产吞吐；GPU timestamp 波动大；阈值同机同浏览器才判定 | 10M+ 资产跨机基准与分环境阈值；rAF/GPU timestamp 统计稳定化；独立 perf runner |
| 流式/多资产/10M+ | 验证 `citadel_128.vgc` Range 206/Worker/页池收敛与 CRC 完整性 | 未覆盖 10M+ `citadel_1024` 流式、多资产世界/共享 arena、Android | #1059/#1061 Phase B + #1063 Phase B 世界级场景与移动端矩阵 |
| CI 时长 | CI 实测（run 49948501462 / 49949505855）：`virtual-mesh-assets` 缓存命中 job 墙钟 15 s / 13 s、首次冷缓存 job 墙钟 23 s（编译 7.54 s / pipeline 8.39 s）；`virtual-mesh-e2e` 59 s / 63 s；均并行于既有 job，质量门禁 5m11s / 6m24s 未受明显影响 | 托管 runner 无 GPU：完整基准/像素层若接入 Runner 需另行评估耗时 | 按 CI 实测调优；自托管 GPU 时再接像素/基准 |
| 编辑器集成 | 本次不改编辑器源码（与 #1062 并行分工） | 编辑器内 VM 面板/e2e 由 #1062 负责 | #1062 / #1064 |
| 许可 | 仅原创新增文件；未复制 VM 代码/资产；不新增许可门禁（按负责人口径） | 许可非商用不阻断；L19（合规清单口径）未扩写 | #1064 发布侧许可自动化 |

## 8. 证据与链接

- 本 PR 正文（commit-pinned raw 链接）：`pr-screenshots` 分支 `1063/` 目录——e2e 日志（Chrome/Edge/D3D12/SwiftShader）、benchmark JSON/CSV/日志、资产链路 `report.json`/`run.log`、基线截图与 draw 截图。
- 仓库内基线：`.verify/virtualMesh.spec.ts/*.png`（3 张，随本 PR 提交并由 golden 清单守护）。
- 仓库内数据：`docs/benchmarks/1063-virtual-mesh-bench-baseline.json`、`docs/benchmarks/1063-virtual-mesh-bench.csv`、`docs/benchmarks/1060-codec-bench.json`（既有）、`docs/benchmarks/1056-virtual-mesh-metrics.json`（既有）。
- **参考基线绑定说明（P2）**：`docs/benchmarks/1063-virtual-mesh-bench-baseline.json` 的 `referenceRun.gitHeadAtRun=30b1aeb3d`、`workingTreeDirtyAtRun=true`；pr-screenshots 证据中的 `1063-bench.json` / `1063-bench-edge.json` / `1063-bench-swiftshader.json` 同为 `gitHeadAtRun=30b1aeb3d`、`workingTreeDirtyAtRun=true`；`1063-asset-pipeline-report.json` 的 `meta.gitHead=null`（WSL 内未取到 git 头）。以上均为 **Phase A 参考基线**（在 base `30b1aeb3d` 上运行、工作树含本批未提交改动），**不是干净 head 的权威基线**；权威基线留 Phase B 在干净 checkout head 重跑并更新 JSON（本轮未重跑，避免再改证据/阈值）。
- **证据文本与本地路径（P3）**：仓库文档与 PR 正文无 Windows 本机绝对路径；pr-screenshots 证据为原始运行产物（不入仓库），其中 `1063-bench-compare-windows.json` 含本机 resolved 路径、`1063-quality-verify-report.json` 含浏览器可执行文件路径，仅存在于证据副本；如需清洗证据文本留 Phase B / 证据归档时处理。
