# 体素与光线追踪渲染能力预研（Voxel / PathTracing）

> 状态：**现行**（预研 / 技术储备，issue #121）。本文回答三件事：引擎现在有什么、
> 两条候选路线（体素 + AO/软阴影 / 路径追踪）各自值不值得做、先做哪个最小原型。
> 全部论断尽量给可核实的文件或命令证据；拿不到证据的写「待验证」，不写成结论。
>
> 结论先行：**两条路线都不进引擎核心，先做「体素化 + 屏幕空间 AO」的独立示例原型**；
> 路径追踪只保留「静态场景 GI 预计算」的离线实验，不承诺实时。本 PR 先交付算法地基：
> 纯 CPU 的体素网格 + DDA 命中测试（`packages/math/src/geom/voxelGrid.ts`）与其单测。

---

## 1. 结论（TL;DR）

1. **引擎是纯 WebGPU 前向渲染器**：前向主渲染 + 阴影贴图 + 常量环境光，没有 AO、GI、
   后处理链，也没有任何计算管线（`@feng3d/webgpu` 有 `ComputePipeline`/`ComputePass`，
   但 `packages/feng3d/src` 内 0 处使用）。体素/光追不是「补一个模块」，而是新增一条
   渲染形态，成本按「新能力」估，不按「接入已有能力」估。
2. **体素/体积相关代码并非「无」**：`packages/webgpu/examples` 里已有 Cornell box 的
   软件光追 + 光子辐射度（GI 预计算）示例、3D 纹理 64 步 ray marching 示例；
   编辑器导航已有 CPU 体素化（`Recastnavigation`）；`@feng3d/math` 已有三角形→体素的
   纯函数 `tri3RasterizeCustom`。它们都是示例/导航用途，**没有一条接到引擎渲染管线**。
3. **#595 的旧 `src/` 不构成本题技术债**：全量检索旧目录后，与体素/体积/光追相关的只有
   `Triangle3.rasterizeCustom`（能力已迁到 `tri3RasterizeCustom`）；`Ray3` / `Raycaster`
   是网格拾取射线，不是光线追踪。
4. **建议顺序**：先体素路线（A），且最小原型只做「体素化 + 屏幕空间 AO」——
   它复用现有前向管线与阴影，风险最低、视觉收益直接，还能顺带打通「体素数据 → GPU」
   这条两条路线都要用的管道；路径追踪（B）等有明确的**静态场景 GI 预计算**需求再启动，
   最小原型是把 Cornell 示例的线性四边形扫描换成体素 DDA，不碰引擎主链。
5. **不做**：实时路径追踪、依赖硬件光追的路线（WebGPU 标准没有光追 API，见 §3）、
   把体素/光追写进引擎核心依赖。依据是 [POSITIONING.md](./POSITIONING.md) §5/§7：
   非目标与「每个新特性必须回答服务哪个场景」的固化判据。
6. **本 PR 的算法地基已落地**：纯 CPU 体素网格（密集存储）+ Amanatides & Woo DDA
   首次命中测试，覆盖空网格 / 单块 / 多块 / 边界 / 精度，并有「沿射线细采样」的参考实现
   交叉验证不隧穿。它是 GPU 版本的黄金参考，也可直接被导航 / 拾取复用。

---

## 2. 现状盘点

### 2.1 渲染管线（WebGPU 为主）

| 能力 | 现状 | 证据 |
|---|---|---|
| 渲染后端 | **仅 WebGPU**；`@feng3d/webgpu` 封装 Render/Compute Pass、Buffer、Texture、Sampler；引擎无 WebGL 后端 | `packages/webgpu/src/index.ts` |
| 主渲染器 | 前向渲染 `ForwardRenderer`：不透明先画、半透明后画，逐 RenderObject 注入共享相机/光源/阴影绑定 | `packages/feng3d/src/render/renderer/ForwardRenderer.ts:206`、`:384-434` |
| Pass 组织 | `ViewSequence` 按 `beforeMain` / `main` / `afterMain` 三段收集贡献者，已有可挂后处理的插槽；阴影、描边、线框都是独立 contributor | `packages/feng3d/src/render/renderer/ViewSequence.ts:25,52,128` |
| 阴影 | 阴影贴图 `ShadowRenderer`，每光源一个 RenderPass；`ShadowType` 支持硬阴影 / PCF / PCF_SOFT | `ShadowRenderer.ts:47`、`light/shadow/ShadowType.ts` |
| 光照 | 方向光 / 点光 / 聚光；点光上限 8；环境光只有场景常量 `ambientColor` | `ForwardRenderer.ts:30`（`MAX_POINT_LIGHTS = 8`）、`:310`；`shaders/tsl/standardLightingMain.ts:117` |
| 材质/着色器 | `StandardMaterial`（metallic / roughness 等 PBR 参数）走标准光照；着色器由 TSL 单源生成 WGSL | `packages/feng3d/src/materials/StandardMaterial.ts`、`packages/feng3d/src/shaders/tsl/`、[AGENTS.md](../AGENTS.md) §9 |
| 计算管线 | API 已有 `ComputePipeline` / `ComputePass`；**引擎 `src` 内 0 处使用**，只有 `packages/webgpu/examples` 用（bitonicSort / particles / deferredRendering / cornell） | 检索 `ComputePipeline|compute:` @ `packages/feng3d/src` 命中 0 |
| MSAA | 引擎主 pass 未设 `sampleCount`（默认 1）；示例里用 4 | 检索 `sampleCount` @ `packages/feng3d/src` 命中 0；`volumeRenderingTexture3D/index.ts:31` |
| 后处理 | 无后处理链；`afterMain` 插槽可挂新的 pass | `ViewSequence.ts:52,128` |
| 3D 纹理 | `TextureDimension` 已含 `'3d'`，可创建 3D 纹理并作为采样资源 | `packages/webgpu/src/data/Texture.ts:204` |

一句话：**「前向光栅化 + 阴影贴图 + 常量环境光」**。AO、软阴影（非阴影贴图 PCF 之外的）、
GI、体积效果都没有；新增能力要么挂 `afterMain` pass，要么加新的 Render/Compute Pass。

### 2.2 已有体素 / 体积相关代码（不是「无」）

| 位置 | 形态 | 对本题的意义 |
|---|---|---|
| `packages/webgpu/examples/src/webgpu/cornell/` | Cornell box 示例：`rasterizer` 与 `raytracer` 两种渲染器；`raytracer.wgsl` 每像素打 5 条反射光线（`NumReflectionRays = 5`）；`radiosity.wgsl` 用光子做 GI 预计算，`radiosity.ts` 每帧派发 1024 个 workgroup × 每 workgroup 256 个光子 | **路线 B 的现成可行性证据**；也是「线性扫描四边形」性能上限的样本 |
| `packages/webgpu/examples/src/webgpu/volumeRenderingTexture3D/` | 全屏三角形反投影出射线，片元里做 **64 步** ray marching，采样 3D 纹理（示例数据 180×216×180，`r8unorm`） | **体积采样 + 步进的现成证据**；步进逻辑可平移到体素网格 |
| `packages/editor/src/recastnavigation/Recastnavigation.ts` | CPU 体素化：三角形栅格化成 `Voxel[][][]`，体素尺寸默认 `agent.radius / 3`；用于导航可行走面 | **已有 CPU 体素化**，但没有射线遍历 / 命中查询 |
| `packages/math/src/geom/triangle3.ts:636` | `tri3RasterizeCustom`：三角形按 `voxelSize` / `origin` 栅格化成体素索引（纯函数） | **体素化基元**，可直接复用 |
| `packages/feng3d/examples/src/three.js/webgl_interactive_voxelpainter.ts:325-336` | 每个体素是一个 `Object3D` + `CubeGeometry` | 反面证据：对象级体素只适合「少量方块涂鸦」，不能作为体素渲染的数据结构 |
| `packages/navigation`（issue #1） | 导航网格生成 + 路径查询；`POSITIONING.md` §5 的既有例外 | 说明「体素化」在本仓已有非渲染用途，算法层可共享 |

结论：**有「体素化」与「体积步进」的零件，没有「体素渲染 / 光线追踪渲染」的能力**；
零件都在示例、编辑器与 math 层，没接到引擎主链。

### 2.3 #595 记录的旧 `src/` 遗留核对

旧 `src/` 已在 issue #595 整体删除，删除前基线是 `30108cfc7`。对本题做了一次全量检索：

```bash
git grep -l -i -E 'voxel|volume|raytrace|ray ?trac|raymarch' 30108cfc7 -- src
```

命中 9 个文件，逐个核对后：

- 7 个是**音频 `volume`**（`src/core/audio/AudioListener.ts`、`AudioSource.ts`）与
  **粒子发射体积**（`src/particlesystem/**` 的 `ConeVolume` / `VolumeShell`），与渲染无关；
- `src/math/geom/Triangle3.ts` 的 `rasterizeCustom` 是体素化基元，能力已迁到
  `packages/math/src/geom/triangle3.ts` 的 `tri3RasterizeCustom`（#134 阶段 C）；
- `src/core/pick/Raycaster.ts` / `src/math/geom/Ray3.ts` 是**网格拾取**用的射线与投射器，
  不是路径追踪。

**结论：旧 `src/` 没有体素渲染、体积渲染或路径追踪实现，#595 不构成本题的技术债。**
旧 WebGL 后端（`src/renderer/**`）与 GLSL 预处理器同样与本题无关——新架构已经是 WebGPU + TSL。

---

## 3. 设备与 WebGPU 限制（性能预期的前提）

以下是「性能预期」的硬边界，全部来自规格或本仓代码：

| 限制 | 值 | 对本题的影响 |
|---|---|---|
| 硬件光追 | 截至本文写作时，W3C WebGPU 规范中**没有**光线追踪 / 加速结构 API（规范 limits 表无相关项）；浏览器是否另有扩展**待验证** | 路线 B 只能是「compute 里软件求交 / DDA」，不能假设有 BVH 遍历硬件 |
| `maxTextureDimension3D` | 2048 | 3D 纹理最多 2048³；实际还受显存约束 |
| `maxStorageBufferBindingSize` | 128 MiB | 512³ 的 `r8` 体素表恰好 128 MiB（512³ = 134,217,728 B），再大必须换 3D 纹理或稀疏块 |
| `maxBufferSize` | 256 MiB | 4096×2160 RGBA32F 累积缓冲 ≈ 135 MiB，超过单 storage binding 上限，必须分块；3840×2160 也有 126.6 MiB，几乎没有余量 |
| `maxStorageBuffersPerShaderStage` | 默认 8 | 本仓 `getGPUDevice` 会把该上限抬到适配器上限（`packages/webgpu/src/utils/getGPUDevice.ts:34-43`） |
| `maxComputeInvocationsPerWorkgroup` | 256 | Cornell 示例的 workgroup 大小正好用满 256（`radiosity.ts:25`） |
| 设备差异 | 浏览器会把 limits 按档位上报（MDN 原文） | 「目标设备帧时间」必须真机实测，不能拿规格推算当结论 |
| CI 无 GPU | 像素级 e2e 基线在 CI runner 上不可比（[AGENTS.md](../AGENTS.md) §15 R8） | 两条路线的验收都不能只靠 CI 像素对比，需行为层 / CPU 参考实现 |

来源：MDN [`GPUSupportedLimits`](https://developer.mozilla.org/en-US/docs/Web/API/GPUSupportedLimits)
（默认值表）、W3C WebGPU 规范。

据此，体素数据的现实预算（`r8` 占用表，单字节 / 体素）：

| 分辨率 | 体素表大小 | 结论 |
|---|---|---|
| 128³ | 2 MiB | 轻松放进 storage buffer |
| 256³ | 16 MiB | 常见选择 |
| 512³ | 128 MiB | 正好卡在 `maxStorageBufferBindingSize`，无余量 |
| 1024³ | 1 GiB | storage buffer 放不下；必须稀疏（brick / SVO）或 3D 纹理分块 |

---

## 4. 路线 A：体素化 + AO / 软阴影

### 4.1 方案分层

| 层 | 做法 | 可复用 |
|---|---|---|
| A1 体素化 | 把场景三角形栅格化成体素表：CPU 复用 `tri3RasterizeCustom`（表面体素化）或写保守的三角形-盒覆盖；GPU 版用 compute 逐三角形写 3D 纹理 / storage buffer | `tri3RasterizeCustom`、`Recastnavigation` 的体素网格经验 |
| A2 数据上传 | 表面体素表 + 法线 / 反照率打包进 3D 纹理（2048³ 上限内）或 storage buffer | `Texture` 已支持 `'3d'` |
| A3 环境光遮蔽 | 屏幕空间 AO：从深度重建位置 / 法线，半球采样 N 个点，乘进环境光项；挂到 `ViewSequence` 的 `afterMain` pass | `ViewSequence` 插槽、`@feng3d/webgpu` 的 Render/Compute Pass |
| A4 软阴影 | 首选**复用现有阴影贴图**（PCF_SOFT 已有）；若要体素级软阴影，做体素锥追踪（VCT）：6 个方向锥 × 每锥若干步采样 3D 纹理 mip | `ShadowType.PCF_SOFT`、`ShadowRenderer` |

### 4.2 性能预期

- **A3 屏幕空间 AO**：1080p × 16 采样 ≈ 3,320 万次深度采样 / 帧（2,073,600 × 16）。
  这是一个全屏 pass 的量级，多数桌面 GPU 能承担；但**目标设备实测帧时间待验证**。
- **A4 体素锥追踪**：1080p × 6 锥 × 8 步 ≈ 1.0 亿次 3D 纹理采样 / 帧，且要额外
  mip 金字塔。对集显与移动端风险高，**待验证**；这也是建议「先屏幕空间 AO，后 VCT」的原因。
- **A1 体素化成本**：一次性的 CPU 成本与三角形数 × 单个三角形覆盖的体素数成正比；
  具体到本仓场景规模没有实测数据，**待验证**。体素分辨率与内存的预算见 §3。

### 4.3 实现成本

- 小到中：不需要改渲染主链，新增一个 AO pass + 一次体素化流程。
- 引擎侧目前**没有计算管线先例**；第一次引入 compute 需要补 binding 布局、
  workgroup 派发、3D 纹理测试等基础设施，这部分是主要成本。
- 可复用面较大：`ViewSequence` 插槽、阴影贴图、TSL、3D 纹理、`tri3RasterizeCustom`。

### 4.4 验收方式

1. **数据正确性**：体素化结果与 CPU 参考一致——用本 PR 的 `voxelGridRaycast` 在
   CPU 端对同一份体素表做命中测试，GPU 端（未来）与它对齐。
2. **视觉**：同一静态场景开 / 关 AO 与软阴影的截图对比（headless，按 AGENTS.md §18），
   检查接触阴影、角落变暗是否出现，且没有明显漏光 / 过暗。
3. **行为层**：e2e 只断言「运行期无错误 + 渲染循环在提交帧」这类可跨 GPU 的判据
   （与 R8 的现有做法一致）；像素基线只做本地参考。
4. **性能**：按 [BENCHMARK_BASELINE.md](./BENCHMARK_BASELINE.md) 的采集方法（同机、
   同视口、稳态均值）记录开 / 关 AO 的帧时间。

### 4.5 风险

- 屏幕空间 AO 的固有伪影（屏幕外遮挡、薄几何）；体素 AO/VCT 的分辨率与漏光；
- 动态场景每次变更都要重体素化，成本随场景规模增长（静态大场景可只在初始化做一次，
  这正好落在定位的场景 2）；
- 引擎没有后处理链，pass 接入方式需要先定（`afterMain` 是最小侵入点）；
- 体素分辨率越高，内存越接近 §3 的上限，稀疏结构是后续必答题。

---

## 5. 路线 B：路径追踪（WebGPU compute 光线步进，静态场景 / GI 预计算）

### 5.1 方案分层

| 层 | 做法 | 可复用 |
|---|---|---|
| B1 求交加速 | 体素网格 + DDA（本 PR 的 CPU 版转 WGSL）替代 Cornell 示例的「线性扫描所有四边形」（`common.wgsl:79-87`） | 本 PR 的 `voxelGridRaycast` 作为算法参考 |
| B2 采样 | 逐像素 path tracing：余弦加权半球采样、俄罗斯轮盘、累积缓冲；或光子辐射度（Cornell 的 `radiosity.wgsl`） | Cornell 的 RNG / 半球采样函数（`common.wgsl:89-147`） |
| B3 产物 | **只做静态场景**：把收敛后的结果写入 lightmap（按 surface 分页），引擎侧作为材质贴图使用；不做逐帧实时 | Cornell 的 lightmap / `texture_2d_array` 结构 |

### 5.2 性能预期（基于现有示例参数的推算，非实测）

- Cornell 示例每帧 1024 workgroup × 256 光子 = **262,144 条光子路径**，每条
  `PhotonBounces = 4`（共 5 次 bounce），每次 bounce 线性扫描所有四边形求交
  （`radiosity.wgsl:35,43-75`、`common.wgsl:79-87`）。这是**可以预计算的负载**，
  示例用逐帧累积的方式渐进收敛；具体帧率**待验证**。
- 若做像素级 path tracing：1080p 主光线 2,073,600 条 × 4 次 bounce ≈ 830 万次
  场景求交；换成 256³ 体素 DDA 后，每次求交的步数随射线穿过的体素数增长
  （数量级 10²），即每帧约 10⁹ 次体素访问。**实时 60 fps 不现实**；静态预计算允许
  秒级到分钟级，因此路线 B 的价值必须建立在「离线 / 一次性」定位上。
- 累积缓冲：1080p RGBA32F ≈ 33 MiB，可放进单 storage buffer；3840×2160 ≈ 126.6 MiB，
  已贴近 128 MiB 的单 binding 上限；4096×2160 ≈ 135 MiB，**必须分块**（§3）。
- **以上均为算术推算，真实吞吐必须在目标设备上实测**，本文不把它当验收基线。

### 5.3 实现成本

- 大：BVH 或体素 DDA、GPU 缓冲布局、累积 / 降噪、lightmap 分页与材质接入、
  引擎首个 compute 渲染链、静态场景资源失效策略；任何一项都不是「加个示例」的量级。
- 可复用：Cornell 已有 compute 管线模板、RNG、光子累积、lightmap 结构。

### 5.4 验收方式

1. **算法正确性**：GPU DDA 与 CPU `voxelGridRaycast` 在同一条射线上结果一致
   （CPU 参考可直接跑在 vitest 里，不依赖 GPU）。
2. **渲染正确性**：Cornell box 与已有 `radiosity` 版本对照——收敛后墙面亮度、颜色渗色、
   阴影软硬趋势一致；差异用像素差 / 目视记录，**不设自动阈值**（无 GPU CI）。
3. **收敛性**：固定采样数下噪声水平与收敛曲线（记录采样数-误差）；
4. **性能**：离线渲染耗时（秒 / 分钟）与产物质量，按场景规模记录。

### 5.5 风险

- **没有硬件光追**：软件求交 + DDA 的性能天花板低，实时化无路可走；
- 噪声 / 收敛 / 降噪是独立课题，没有降噪器时静态 lightmap 也要足够采样；
- 引擎零 compute 经验，首个 compute 渲染链的工程风险高于算法风险；
- 与定位的张力：`POSITIONING.md` §5 明确不做「实时游戏引擎全家桶」，
  §6 把 CSM / VAT / GPU Picking 都列为「客户明确要求前不做」；路径追踪的优先级只会更低。

---

## 6. 两条路线对比

| 维度 | A：体素化 + AO/软阴影 | B：路径追踪（静态 GI 预计算） |
|---|---|---|
| 视觉收益 | 接触阴影、角落变暗，静态场景质感提升明显 | 正确 GI、颜色渗色、软阴影；质量上限最高 |
| 实时性 | 屏幕空间 AO 可实时；VCT 视设备而定 | **不实时**；只做离线 / 一次性 |
| 内存 | 3D 纹理或 storage buffer，128³–512³ 可控 | 体素表 + 累积缓冲 + lightmap，更大 |
| 实现成本 | 小到中（新增 AO pass + 体素化） | 大（求交加速 + 累积 + lightmap + 首个 compute 链） |
| 风险 | 屏幕空间伪影、动态更新成本 | 无硬件光追、工程链长、收敛/降噪 |
| 与定位契合 | 服务场景 2（静态大场景质量）；场景 1 的 AI 生成场景也能受益 | 只服务「静态场景离线出图 / lightmap」，与实时叙事远 |
| 验收可行性 | 截图 + 行为层 e2e + 真机帧时间 | CPU 参考对拍 + Cornell 对照 + 离线耗时 |
| 建议 | **先做** | **有明确需求再做**，且只做离线原型 |

---

## 7. 推荐顺序与「先做哪个最小可行原型」

**顺序：0 → A（最小原型）→ A（接入引擎）→ B（仅在需求出现时）。**

0. **算法地基（本 PR 已完成）**：纯 CPU 体素网格 + DDA 命中测试 + 单测。
   它给两条路线提供同一份「正确答案」：GPU 版本可以用它做回归参考；
   导航 / 拾取也能直接复用。
1. **A 的最小可行原型（推荐先做）**：在 `packages/webgpu/examples` 里做**独立示例**，
   不接引擎核心：
   - CPU 体素化一个小场景（可复用 `tri3RasterizeCustom`），上传为 3D 纹理；
   - 用屏幕空间 AO（从深度/法线重建）或最简单的体素 AO（沿法线方向 DDA 查询邻域）；
   - 与关闭效果的同一场景做截图对比。
   选它的理由：只新增一条 pass + 一次体素化，复用现有光照/阴影；能验证「体素数据 → GPU
   → 着色」这条两条路线都要走的管道；失败也只影响一个示例。
2. **A 接入引擎**：把 AO 接到 `ViewSequence` 的 `afterMain` pass，材质侧读取 AO 结果；
   再评估是否需要 VCT 软阴影。到这一步才需要动引擎渲染链。
3. **B 的最小原型（若启动）**：把 Cornell 示例的线性四边形扫描换成体素 DDA，
   保持「离线 / 渐进累积」定位，产物是 lightmap；不接主渲染循环。
   这是最小改动验证「DDA + 路径追踪」的组合，而不是新建一个实时渲染器。

**明确不做**：实时路径追踪、硬件光追依赖、把体素/光追写进引擎核心依赖。
若未来要做，必须先按 [POSITIONING.md](./POSITIONING.md) §7 回答「服务 §2 的哪个场景」，
并单独开 issue 验收。

---

## 8. 本 PR 交付的 CPU 最小可行验证

实现位置：`packages/math/src/geom/voxelGrid.ts`（纯函数层，R13 的 `packages/math` 整包
已登记为纯函数模块），单测 `packages/math/test/geom/voxelGridOps.spec.ts`。

数据结构（密集存储）：

```ts
interface VoxelGridLike
{
    readonly min: Vector3Like;      // 网格最小角
    readonly cellSize: Vector3Like; // 单个体素尺寸（每轴可不同）
    readonly size: Vector3Like;     // 每轴体素数
    readonly data: Uint8Array;      // 占用表，非 0 = 实心
}
```

算法：slab 法求射线与网格包围盒的相交区间 → 从入射体素开始，
Amanatides & Woo 的 DDA 逐格步进（每步只跨一条网格平面），命中第一个实心体素。
复杂度 `O(经过的体素数)`，与「沿射线细采样」等价但不依赖步长。返回命中体素索引、
世界距离、命中点与入射面法线。

单测覆盖（issue #121 要求的口径）：

| 口径 | 用例 |
|---|---|
| 空网格 | 空表射线未命中；任一轴为 0 的网格；退化射线（零方向） |
| 单块 | 轴对齐入射（-x / +x / +z 三个面）、距离与法线手算 |
| 多块 | 最近命中、跳过空格、斜向对角命中、反向命中、`maxDistance` 遮挡查询 |
| 边界 | 起点在实心体内（距离 0、法线零向量）、体素面上向内/向外、贴网格最大面、网格最小面 |
| 精度 | 方向不归一化、非均匀体素尺寸 + 偏移原点、紧贴边界不隧穿、大空网格正常终止 |
| 交叉验证 | 确定性伪随机 60 条射线与「0.001 步长细采样」参考实现逐条比对命中体素与距离 |

**GPU 版本留后续**：DDA 的循环与分支结构可直译成 WGSL；到时用本文件的 CPU 结果做对拍。

---

## 9. 待验证清单

以下内容本文**没有**足够证据，落地前必须补测，不能当结论引用：

1. WebGPU 光追扩展的现状（当前规范无此 API；浏览器 / `wgpu` 后续是否引入）；
2. 目标设备上屏幕空间 AO、VCT 的真实帧时间（含集显 / 移动端）；
3. 体素化在典型场景（十万级三角形）的 CPU 耗时与体素数；
4. 体素分辨率与视觉质量的拐点（128³ / 256³ / 512³ 的对比）；
5. 路径追踪在目标设备上的收敛时间与可用采样数；
6. lightmap 分页、材质接入的现有引擎改造成本；
7. 动态场景的增量体素化成本（是否只在静态场景使用）。

---

## 10. 依据与参考

- 现状证据：`packages/webgpu/src/data/Texture.ts:204`、`packages/webgpu/src/utils/getGPUDevice.ts:34-43`、
  `packages/feng3d/src/render/renderer/{ForwardRenderer,ShadowRenderer,ViewSequence}.ts`、
  `packages/feng3d/src/shaders/tsl/standardLightingMain.ts:117`
- 已有示例：`packages/webgpu/examples/src/webgpu/cornell/{raytracer.wgsl,radiosity.wgsl,radiosity.ts,common.wgsl}`、
  `packages/webgpu/examples/src/webgpu/volumeRenderingTexture3D/{index.ts,volume.tsl.ts}`
- 已有体素化：`packages/editor/src/recastnavigation/Recastnavigation.ts`、
  `packages/math/src/geom/triangle3.ts:636`
- 旧目录核对：commit `30108cfc7` 的 `src/`，命令见 §2.3；issue #595
- 定位与判据：[POSITIONING.md](./POSITIONING.md) §5/§6/§7、[BENCHMARK_BASELINE.md](./BENCHMARK_BASELINE.md)、
  [ARCHITECTURE_V2.md](./ARCHITECTURE_V2.md) §1、[AGENTS.md](../AGENTS.md) §15 R8/R13
- WebGPU 限制：[MDN `GPUSupportedLimits`](https://developer.mozilla.org/en-US/docs/Web/API/GPUSupportedLimits)、
  [W3C WebGPU 规范（limits）](https://www.w3.org/TR/webgpu/#limits)
- 算法：Amanatides & Woo, *A Fast Voxel Traversal Algorithm for Ray Tracing*（1987）；
  [vixel](https://github.com/wwwtyro/vixel) 与
  [THREE.js-PathTracing-Renderer](https://github.com/erichlof/THREE.js-PathTracing-Renderer)
  （issue #121 原始参考，未在本仓验证）
