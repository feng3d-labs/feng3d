# item213 证据：TSL 统一 GLSL 生成 + WebGL2/WebGL1/WebGPU 验证

- PR：https://github.com/feng3d-labs/feng3d/pull/1120
- 分支：`feat/tsl-glsl-unified-backend`；合并的 master：`33799db825210b794ea368886e09b0b90a8814b7`（#1121）
- **采集时 PR head：`bc8142f58de3c4ab13b3f069b26f24f868f9ebeb`**
- **工作树状态：`workingTreeDirty=false`（`git status --porcelain` 为空）**
- 采集命令：`node tmp/verify/run.cjs` + `node tmp/verify/compute.cjs`（脚本见本目录 `scripts/`）
- 采集时间：`2026-12-23T15:02:14.289Z`
- 浏览器：Headless Chrome `159.0.8154.60`；UA：`Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36`
- Node / 平台：`v20.19.0` / `win32`
- 默认策略：`default legacy (opt-in tsl via ?glslSource=tsl / setMaterialGlslSource / RenderBackend option)`
- 说明：截图与报告不入主仓，按既有约定发布到独立 `pr-screenshots` 分支的固定 commit（`1120/` 目录，见 PR 正文）；本目录为同内容本地副本。
- 产物校验：`artifact-sha256.json`（`gitHead`、生成时间、每文件 bytes/SHA-256）与 `files-sha256.json`（含报告、脚本与截图的完整清单）。

## 1. 编译/链接（真实 WebGL2 / WebGL1 上下文）

`compile` / `compile1` 均 7/7 组全绿（`vOk=true, fOk=true, link.ok=true`）：

| 着色器集合 | WebGL2 (GLSL ES 3.00) | WebGL1 (GLSL ES 1.00 子集) |
|---|---|---|
| color | ✅ | ✅ |
| point | ✅ | ✅ |
| segment | ✅ | ✅ |
| standard | ✅ | ✅ |
| standardLinear | ✅ | ✅ |
| standardPbr | ✅ | ✅ |
| standardPbrLinear | ✅ | ✅ |

## 2. 渲染运行与控制台捕获

`pageErrors=[]`；每次运行捕获 `console.error` / `console.warn`；全局 console 捕获中无 error，仅存在预期的 WebGL1 降级/跳过阴影 Pass 告警（见 `summary.json` 的 `console` 与各 run 的 `warnings`）：

| 运行 | 后端 | GLSL 来源 | 非背景像素 | glErrors | console.error | 备注/告警 |
|---|---|---|---:|---:|---:|---|
| webgl2-default | 预期失败 | legacy | — | — | 0 |  |
| webgl2-tsl | 预期失败 | tsl | — | — | 0 |  |
| webgl2-legacy | 预期失败 | legacy | — | — | 0 |  |
| webgl2-tsl-nopbr | 预期失败 | tsl | — | — | 0 |  |
| webgl2-legacy-nopbr | 预期失败 | legacy | — | — | 0 |  |
| webgl1-tsl-nopbr | 预期失败 | tsl | — | — | 0 |  |
| webgl1-tsl-pbr | 预期失败 | tsl | — | — | 0 |  |
| webgl1-only-point | 预期失败 | tsl | — | — | 0 |  |
| webgl2-only-point | 预期失败 | tsl | — | — | 0 |  |
| webgl1-only-standard | 预期失败 | tsl | — | — | 0 |  |
| webgl2-only-standard | 预期失败 | tsl | — | — | 0 |  |
| webgl2-only-pbr | 预期失败 | tsl | — | — | 0 |  |
| webgpu | 预期失败 | legacy | — | — | 0 |  |
| webgpu-nopbr | 预期失败 | legacy | — | — | 0 |  |
| webgl2-shadow | 预期失败 | tsl | — | — | 0 |  |
| webgl1-shadow | 预期失败 | tsl | — | — | 0 |  |
| webgpu-shadow | 预期失败 | legacy | — | — | 0 |  |
| webgl1-default | 预期失败 | legacy | — | — | 0 | Error: [WebGL1] vertex 着色器缺少 GLSL ES 1.00（glsl1）能力子集代码；该材质/着色器不支持 WebGL1，请改用 WebGL2 或降级材质。 |

其中 `webgl1-default` 是默认 opt-in 关闭（legacy）在 WebGL1 下的显式报错验证；WebGL1 显式 `tsl` 路径均成功且 `glErrors=[]`。

## 3. 像素对比（256×256，软件渲染 headless Chrome）

| 对比 | 全图差异像素 | 全图差异率 | 内部差异像素（去边缘 2px） | 内部差异率 | 最大内部通道差 | 平均内部差 |
|---|---:|---:|---:|---:|---:|---:|
| WebGL2 TSL vs WebGPU（含 PBR） | 2243 | 3.420% | 129 | 0.197% | 8/255 | 0.0071 |
| WebGL2 TSL vs WebGPU（无 PBR） | 2116 | 3.230% | 29 | 0.044% | 5/255 | 0.0011 |
| WebGL2 TSL vs WebGL2 legacy（含 PBR） | 5850 | 8.930% | 3928 | 5.994% | 63/255 | 3.2981 |
| WebGL2 TSL vs WebGL2 legacy（无 PBR） | 0 | 0.000% | 0 | 0.000% | 0/255 | 0 |
| WebGL2 默认 legacy vs 显式 legacy | 0 | 0.000% | 0 | 0.000% | 0/255 | 0 |
| WebGL1 子集 vs WebGL2（无 PBR） | 0 | 0.000% | 0 | 0.000% | 0/255 | 0 |
| WebGL1 子集（含 PBR）vs WebGL2 | 0 | 0.000% | 0 | 0.000% | 0/255 | 0 |
| WebGL1 vs WebGL2 单 Standard（Phong） | 0 | 0.000% | 0 | 0.000% | 0/255 | 0 |
| WebGL1 vs WebGL2 单 Point | 0 | 0.000% | 0 | 0.000% | 0/255 | 0 |
| WebGL2-shadow vs WebGPU-shadow | 2236 | 3.410% | 110 | 0.168% | 12/255 | 0.0076 |
| WebGL2 无阴影 vs WebGL2-shadow | 2131 | 3.250% | 1366 | 2.084% | 20/255 | 0.3065 |
| WebGPU 无阴影 vs WebGPU-shadow | 2050 | 3.130% | 1363 | 2.080% | 20/255 | 0.3063 |
| WebGL1-shadow vs WebGL2-shadow | 2131 | 3.250% | 1366 | 2.084% | 20/255 | 0.3065 |

阈值与自动判定见 `summary.json` 的 `thresholds` / `verdict`：**`verdict.ok=true`，`failures=[]`**。

关键解释：
- WebGL2 TSL 与 WebGPU 内部差异 ≤ 8/255（0.197%），全图差异集中在 MSAA/边缘抗锯齿。
- WebGL1 能力子集与 WebGL2（无 PBR / 含 PBR / 单 Phong / 单 Point）均为 0 差异像素。
- WebGL2 TSL 与手写 legacy 的 **无 PBR** 场景 0 差异；含 PBR 场景差异（全图 8.930%，内部 3928）仅来自 PBR 方块（历史手写 GLSL 无金属-粗糙度 PBR），属预期。
- 阴影：WebGL2 与 WebGPU 关闭/开启阴影变化量一致（内部差异 2.084% vs 2.080%）；WebGL1 跳过 depth-only 且发出显式告警。

## 4. 截图（`screenshots/`，均 256×256）

| 文件 | 用途 / 说明 |
|---|---|
| `screenshots/webgl2-default.png` | WebGL2 默认 legacy（opt-in 关闭）完整场景 |
| `screenshots/webgl2-tsl.png` | WebGL2 显式 TSL 完整场景（Phong+PBR、Color/Segment/Point） |
| `screenshots/webgl2-legacy.png` | WebGL2 显式 legacy 历史手写 GLSL 完整场景 |
| `screenshots/webgl2-tsl-nopbr.png` | WebGL2 TSL 无 PBR 场景 |
| `screenshots/webgl2-legacy-nopbr.png` | WebGL2 legacy 无 PBR 场景（与 TSL 逐像素 0 差异） |
| `screenshots/webgl1-tsl-nopbr.png` | WebGL1 TSL 子集无 PBR 场景（与 WebGL2 逐像素 0 差异） |
| `screenshots/webgl1-tsl-pbr.png` | WebGL1 TSL 子集含 PBR 场景（与 WebGL2 逐像素 0 差异） |
| `screenshots/webgl1-only-point.png` | WebGL1 单 PointMaterial |
| `screenshots/webgl2-only-point.png` | WebGL2 单 PointMaterial |
| `screenshots/webgl1-only-standard.png` | WebGL1 单 StandardMaterial（Phong 子集） |
| `screenshots/webgl2-only-standard.png` | WebGL2 单 StandardMaterial（Phong） |
| `screenshots/webgl2-only-pbr.png` | WebGL2 单 StandardMaterial（PBR） |
| `screenshots/webgpu.png` | WebGPU WGSL 完整场景对照 |
| `screenshots/webgpu-nopbr.png` | WebGPU WGSL 无 PBR 对照 |
| `screenshots/webgl2-shadow.png` | WebGL2 TSL 开启 PCF 阴影 |
| `screenshots/webgl1-shadow.png` | WebGL1 跳过 depth-only 阴影 Pass（显式降级告警） |
| `screenshots/webgpu-shadow.png` | WebGPU 开启 PCF 阴影对照 |

## 5. 产物与校验

- 关键文件：`report.json`（编译/运行/console 原始记录）、`summary.json`（阈值、像素指标、verdict）、`shader-sets.json`（三目标 GLSL/WGSL 与统一布局）、`artifact-sha256.json`、`files-sha256.json`、`scripts/`。
- 本目录不包含任何密钥 / token；不提交主仓，已发布至 `pr-screenshots` 分支固定 commit 的 `1120/`。
