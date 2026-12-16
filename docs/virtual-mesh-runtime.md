# 虚拟几何运行时最小闭环（M1 #1055）：簇解码 + compute 选层/剔除 + indirect draw + TSL 最小着色

> 状态：**现行**。本文档记录 `@feng3d/virtual-mesh` 原型包与示例页 `VirtualMeshDemo` 的实现结构、关键参数与缓冲布局、AC-1..AC-6 验证方法与实测数据、与 webgpu-virtual-mesh 的对照口径、许可合规与 M2 遗留项；大资产与截图/日志不在仓库内（由脚本生成/存放于工作区与证据分支）。

- 关联 issue：[feng3d-labs/feng3d#1055](https://github.com/feng3d-labs/feng3d/issues/1055)（M1 milestone #10）
- 分支：`feat/virtual-mesh-runtime`（基于 `origin/master`）
- 包：`packages/virtual-mesh`（`@feng3d/virtual-mesh`，Layer 4）
- 示例：`packages/feng3d/examples/src/renderer/VirtualMeshDemo.html` + `VirtualMeshDemo.ts`
- 自动验证脚本：`packages/feng3d/examples/src/renderer/virtualMeshVerify.mjs`
- 前置资产：#1053 离线管线（`docs/virtual-mesh-offline-pipeline.md`）生成 `.vgm` v3（10M+ 主资产 `citadel --res 1024`：12,582,912 源三角形 / 226,443 簇 / 16 LOD / 11,708 页 / 154,191,370 B / sha256 `a3c73822e15dce9cfe50b1545e038e4b7ba9b9c58dd76776cab2ab6d77ddd746`）
- 前置能力：#1054 `@feng3d/webgpu` spike（`docs/virtual-mesh-webgpu-spike.md`）：≤8 storage buffer、动态 storage、`drawIndexedIndirect`、单 Submit、timestamp-query 回写 `noMutationCount` 修复
- **M2 流式扩展（#1059 Phase A，已落地）**：`createVirtualMeshRuntime` 新增可选 `streaming` 配置（VGC1 `.vgc` 自动走 HTTP Range 206 引导/分片 + Worker 解码池 + GPU 页池/LRU 淘汰 + feedback ring 反馈 + 页级 DAG 驻留；非 VGC1/Range 不支持/错误默认回退本文件静态整包路径）。缓冲/着色器/页面驻留与回退细节、可重复 demo 与量化数据见 [virtual-mesh-streaming.md](./virtual-mesh-streaming.md)；本文件 §2–§7 描述的静态整包路径与示例 `VirtualMeshDemo` 保持兼容不变。

## 1. 目标、范围与非目标

**目标**：在 feng3d 架构（WebGPU + TSL + `@feng3d/webgpu`）下打通虚拟几何运行时最小闭环——加载 #1053 的 `.vgm` v3 簇 DAG 资产 → 解码/上传 GPU 页池 → compute 选层/剔除并写间接绘制参数 → `drawIndexedIndirect` 4 桶绘制（baseVertex 0/512/1024/1536）→ TSL 最小材质/调试视图 → feng3d 示例页可视显示（Orbit 相机 + HUD + 调试/尺度/基线/回退）。

**范围**：
- 新包 `packages/virtual-mesh`：`.vgm` v3 解析、VMZ8 页解码（复用 Apache-2.0 解码器，见 §9）、CPU 解包为单资产 GPU 页池、CPU 参考选层/校验、运行时逻辑与 View pass 贡献者、TSL compute + vertex/fragment 着色器、静态网格基线重建。
- 示例页 `VirtualMeshDemo`：Orbit 相机、固定视角、自动旋转、调试视图（着色/簇色/LOD 色/线框/法线/腔体）、0.1×/1×/10× 尺度、虚拟几何 ↔ 静态网格基线（ForwardRenderer）切换、误差阈值/剔除开关、HUD 与诊断、回退提示。
- 自动验证脚本 `virtualMeshVerify.mjs`：截图 + 数据表 + AC 断言（21 项）。
- 不修改 `feng3d` 核心渲染链；不修改 `@feng3d/webgpu`/`@feng3d/tsl`（沿用 #1054 已合入的 `DispatchIndirect` 与 `WGPUTimestampQuery` 修复，但本原型 cull 用固定 `dispatchWorkgroups`、未使用间接 dispatch）。

**非目标（留到 M2）**：流式加载/HTTP Range/Worker/GPU 页池淘汰（**#1059**）；压缩编码/带宽优化（**#1060**）；Hi-Z 两阶段遮挡剔除、逐三角形剔除、Visibility Buffer/材质解析、阴影/后处理统一、小物体精度与移动端（**#1061**）；编辑器集成（**#1062**）；跨平台性能矩阵与工程化（**#1063**）；完整单元测试与边缘覆盖（**#1065**）；发布文档（**#1064**）。

## 2. 实现结构与关键参数

### 2.1 文件落点

| 文件 | 职责 |
|---|---|
| `packages/virtual-mesh/src/data/VirtualMeshScene.ts` | 纯数据 `VirtualMeshScene`（assetUrl / errorThresholdPx / modelScale / debugMode / mode / frustumCulling / backfaceCulling / revision）与 `createVirtualMeshScene` |
| `packages/virtual-mesh/src/format/vgm-format.ts` | `.vgm` v3 头（128 B）/ 簇元数据表（80 B×N）/ 页目录（32 B×P）/ 组目录（16 B×G）解析；4 桶常量（≤48/≤84/≤112/≤128、indexCount 144/252/336/384、baseVertex 0/512/1024/1536） |
| `packages/virtual-mesh/src/format/meshlet-decoder.ts` | VMZ8 页解码器（**复用** webgpu-virtual-mesh `src/engine/meshlet-decoder.ts`，Apache-2.0，仅移除 `math.ts` 类型依赖；文件头含修改声明，见 §9） |
| `packages/virtual-mesh/src/format/decode-pages.ts` | 逐页解码 `decodeAllVmz8Pages`（主线程同步，M1；Worker 池留 #1059） |
| `packages/virtual-mesh/src/GPU/page-pool.ts` | 位打包页解包为全局顶点/法线/索引流 + 80 B/簇 GPU 结构体（`buildGeometryBuffers`） |
| `packages/virtual-mesh/src/shaders/tsl/atomic.ts` | TSL 索引原子辅助（`atomicAdd(&counters[i], v)` 表达式；不改 TSL，沿用 `UInt` + `dependencies` 机制） |
| `packages/virtual-mesh/src/shaders/tsl/cull.ts` | TSL compute：`reset`（清零 32 计数器）/ `cull`（选层+剔除+4 桶压缩，workgroup 64）/ `finalize`（写 4 桶 indirect 参数 + stats 快照） |
| `packages/virtual-mesh/src/shaders/tsl/material.ts` | TSL 最小材质：vertex（按桶位/簇解包 u16 索引 + 八面体法线）/ fragment（Lambert+腔体；调试 1 簇色 / 2 LOD 色 / 3 线框 / 4 法线 / 5 腔体） |
| `packages/virtual-mesh/src/shaders/tsl/index.ts` | 懒构建/缓存全部 WGSL |
| `packages/virtual-mesh/src/logic/VirtualMeshCpuReference.ts` | CPU 参考选层（与 cull 同公式）、视锥平面提取、`verifySelection`（逐簇集合一致 + 父子互斥冲突数） |
| `packages/virtual-mesh/src/logic/StaticBaseline.ts` | LOD0 叶簇重建静态网格（positions/colors/indices）与 `VirtualMeshBaselineGeometry` geometry logic 注册（仅 a_position/a_color；光照烘焙进顶点色，与虚拟几何着色同公式） |
| `packages/virtual-mesh/src/logic/VirtualMeshRuntime.ts` | 资产加载、GPU 数据对象/绑定、View pass 贡献者 `VirtualMeshCull`（beforeMain，3 ComputePass）与 `VirtualMeshShade`（afterMain，1 RenderPass + 4×DrawIndexedIndirect）、HUD 数据/校验 API |
| `packages/virtual-mesh/test/*.spec.ts` + `test/fixtures/` | 单测与确定性夹具（9 个常规测试文件 / 69 条 + 1 个默认 skip 基准 spec：M1 15 条 + #1065 Phase A 41 条（格式往返/健壮错误、离线 DAG 不变量与变异、解码/页池/基线边界、CPU 选层/剔除/indirect、确定性夹具）+ #1060 Phase A 13 条（VGC1 编解码/分片/错误契约）；清单与覆盖缺口见 [`docs/virtual-mesh-tests.md`](./virtual-mesh-tests.md)，VGC1 契约见 [`docs/virtual-mesh-codec.md`](./virtual-mesh-codec.md)） |
| `packages/feng3d/examples/src/renderer/VirtualMeshDemo.*` | 示例页（HTML + TS） |
| `packages/feng3d/examples/src/renderer/virtualMeshVerify.mjs` | 自动验证（截图/数据/断言） |

### 2.2 数据流（每帧）

`Asset fetch → parseVgm → decodeVmz8SinglePage × pages → buildGeometryBuffers → GPU 页池数据对象`
（资产与解码为一次性加载；首帧由 `WGPUBuffer` `mappedAtCreation` 上传）。

每帧按 `View.passes = ['VirtualMeshCull', 'main', 'VirtualMeshShade']` 编码为**一个 Submit / 一个 CommandEncoder**：

1. `VirtualMeshCull`（`beforeMain`）产出 3 个 `ComputePass`：
   - **reset**：`counters[0..31] = 0`（非原子 `array<u32,32>`，1 workgroup）；
   - **cull**：固定 `dispatchWorkgroups(ceil(totalClusters/64), 1, 1)`（`citadel_1024`：3,539 workgroups），每线程 1 簇：父门 → 自身细分级 → 视锥（6 平面）→ 法线锥背面 → 4 桶压缩（`atomicAdd` 写桶计数、`selectedClusters[bucketBase[b]+idx] = cid`、可见三角形/LOD 直方图原子累计）；
   - **finalize**（1 workgroup）：写 `indirect[4×5]` = `[indexCount, instanceCount, firstIndex=0, baseVertex=b*512, firstInstance=0]`（indexCount = 144/252/336/384；baseVertex = 0/512/1024/1536 即 firstVertex 桶），并把 counters + indirect 复制进 `stats[64]` 供一次回读。
2. `main`（View 主 pass）：virtual 模式仅清屏（基线对象 `enabled=false`）；static 模式由 feng3d `ForwardRenderer` 绘制同模型 LOD0 静态网格（`VirtualMeshBaselineGeometry` + `MeshRenderer` + `ColorMaterial`）。
3. `VirtualMeshShade`（`afterMain`）产出 1 个 `RenderPass`（颜色 = 画布 `loadOp:'clear'` 背景色；深度 `depth32float` 清 1），内含 4 个共享同一 TSL pipeline 与绑定资源的 `RenderObject`，各自 `draw = DrawIndexedIndirect{ buffer: indirectBuffer, offset: b*20 }` 读取同一 `indirect` 缓冲（`Buffer.getBuffer` 同一对象身份）。顶点着色器以 `vertex_index>>9` 得桶号、`vertex_index&511` 得桶内槽位，`selectedClusters[bucketBase[bucket]+instance_index]` 得簇，按簇内 u16 索引（每 u32 打包 2 个）与全局顶点流解码位置/法线。

### 2.3 关键参数与 GPU 缓冲布局

| 数据 | 布局/参数 | 大小（citadel_1024） |
|---|---|---|
| 簇 | VMZ8 上限 128 tri / 144 vert（`MAX_CLUSTER_TRIS=128`）；16 KB 页；16 LOD；G=8 组 DAG（离线管线 #1053） | 226,443 簇 / 11,708 页 / 25,551 组 |
| `clusterU32` | 80 B/簇 = 20×u32：`cullSphere(vec4f)` `ownSphere(vec4f)` `parentSphere(vec4f)` `geom(uvec4: vertBase, indexBaseWord, triCount, vertCount \| lod<<8 \| groupId<<12)` `ownError(f32)` `parentError(f32)` `conePacked(u32)` `childGroupId(u32)` | 17.28 MiB |
| `vertexPos` | `vec4<f32>`/顶点：x,y,z, cavity∈[0,1]（14-bit 量化位置解码为世界坐标） | 17,871,347 顶点 → 272.70 MiB |
| `vertexNormal` | `u32`/顶点：`nxQ \| nyQ<<8`（8-bit 八面体原始量化，shader `decodeOctNormal` 还原） | 68.17 MiB |
| `indices` | `u32`/word：打包 2×u16 簇内索引（3 索引/三角形；每簇起始偶数 u16 对齐） | 37,735,971 words → 143.95 MiB |
| `selectedClusters` | `array<u32>`（totalClusters 槽，4 桶固定起始 `bucketBases = [0, 17704, 22732, 77924]`） | 0.86 MiB |
| `counters` | `array<atomic<u32>, 32>`：[0..3] 桶计数，[4] 可见三角形，[5] 视锥剔除，[6] 背面剔除，[7] 可见簇数，[8..23] LOD 直方图，[24] 父门剔除，[25] 自身细分剔除 | 128 B |
| `indirect` | `array<u32, 20>` = 4 桶×`[indexCount, instanceCount, firstIndex, baseVertex, firstInstance]` | 80 B |
| `stats` | `array<u32, 64>`：0..31 计数快照、32..51 间接参数副本、52 占位 | 256 B |
| cull uniform `vmCullUniforms` | 240 B：`viewProj(mat4)` + `frustumPlanes(array<vec4,6>)` + `camPosAndProjScale(vec4)` + `params0(vec4: τ, modelScale, 0, 0)` + `bucketBase(uvec4)` + `bucketCaps(uvec4)` + `flags(uvec4: 视锥启用, 背面启用, totalClusters, 0)` | 240 B |
| render uniform `vmRenderUniforms` | 128 B：`viewProj(mat4)` + `camPos(vec4)` + `params(vec4: debugMode, modelScale, 0, 0)` + `lightDir(vec4: 0,1,0,0)` + `bucketBase(uvec4)` | 128 B |
| 绑定（group 0） | cull：uniform 0 + storage 1..3（clusters/selectedClusters/counters，≤8）；finalize：storage 0..2；reset：storage 0；shade vertex：uniform 0 + storage 1..5（≤8）；shade fragment：uniform 0 | 全部 ≤8 storage / stage |
| 页池几何合计 | 顶点 272.70 + 法线 68.17 + 索引 143.95 + 簇 17.28 + 其它 0.86 | **502.96 MiB** |
| 静态基线合计 | positions 100 + colors 133 + indices 151（无 tangent/uv 零填充） | **462.32 MiB** |

**关键阈值/常量**：
- 屏幕误差阈值 τ 默认 **1.0 px**（可用 HUD 滑块 0.25–8 px 调整）；
- 投影误差公式：`projScale = viewportH * 0.5 * proj[1][1]`，`errPx = max(worldErr,0) * modelScale * projScale / max(|sphere.center*scale - camPos| - sphere.radius*scale, 1e-4)`；
  - 全尺度相对化：最小距离取 `1e-4`（无 100 m 世界假设，对应 VM issue #9 / AC-5）；球心/半径/误差统一乘 `modelScale`；
- 选层规则（全部组常驻，无流式）：
  1. `parentErrPx <= τ` → 剔除（父门，交给更粗层）；
  2. `ownErrPx > τ && childGroupId != INVALID_GROUP` → 剔除（交给更细子层）；
  3. 球-视锥 6 平面（法线朝内：`dot(n,c)+d < -r` 剔除）；
  4. 法线锥背面（球形锥-球精确测试；`cutoff >= 0.99` 不剔除）；
  5. 其余入选按三角形数分桶（≤48→桶 0，≤84→桶 1，≤112→桶 2，否则桶 3）。

**父子簇不同时被选中的保证**：设组 G 的误差 e_G、球 s_G。簇 C 属于组 G，其 `ownError/ownSphere = (e_G, s_G)`，`parentError/parentSphere = (e_P, s_P)`（父组 P）；子簇 C' 属于 G 的子组 H，其 `parentError/parentSphere = (e_G, s_G)`。
- 若父级簇 P（属于父组 P，`ownError/ownSphere = (e_G, s_G)`）被选中，则 `projectError(e_G, s_G) <= τ`；而子簇 C' 的父门使用同一 `(e_G, s_G)` → `parentErrPx(C') <= τ` → C' 被父门剔除；
- 若子簇 C' 被选中，则 `parentErrPx(C') > τ`，即 `projectError(e_G, s_G) > τ`；而父级簇 P 的 `ownErrPx = projectError(e_G, s_G) > τ` 且 `childGroupId(P) = H != INVALID` → P 因 `ownFiner` 被剔除；
- 因此任意根→叶路径上恰有一层被选中。GPU 侧结果由 CPU 参考逐簇比对 + `verifySelection` 冲突计数验证（全部测试视角 `parentChildConflicts = 0`，详见 §5）。

## 3. 与 feng3d 的集成与不变量

- **View / pass 接入**：示例显式声明 `View.passes = ['VirtualMeshCull', 'main', 'VirtualMeshShade']`；`VirtualMeshCull`（`registerViewPassContributor`，`stage:'beforeMain'`）返回 3 个 `ComputePass`；`VirtualMeshShade`（`stage:'afterMain'`）返回 1 个 `RenderPass`；pass 数据对象与绑定资源缓存复用，只在相机/视口/场景数据（误差阈值、尺度、调试模式、剔除开关、模式）变化时由 `computed` 失效重算/上传。
- **独占 device**：仅 `new WebGPU().init(options, descriptor)` 创建唯一 device（`requiredFeatures: ['timestamp-query'(若支持), 'bgra8unorm-storage']`；`requiredLimits: maxStorageBufferBindingSize/maxBufferSize = min(adapter, 512 MiB)`）；`@feng3d/virtual-mesh/src` 内 `requestDevice|getContext('webgpu')|queue.submit|navigator.gpu` 源码检索 **0 命中**（脚本每次验证；13 个文件）。
- **单 submit**：每帧渲染只调用 `webgpu.submit(viewLogic.submit)` 一次（1 个 `Submit` / 1 个 `CommandEncoder` 内含 3 ComputePass + main + Shade RenderPass）；统计回读仅在节流（≥160 ms）或显式调用时经 `@feng3d/webgpu` `webgpu.readBuffer`（与 #1054 T6 同口径，不改变 `WebGPU.submitCount`）。
- **按需呈现（静止不重复提交）**：相机、场景、阈值等不变化时，pass 构建 `build()` 只读响应式数据且不写回；`Submit.version = getMutationCount()` 不变 → `WebGPU.submit` 跳过编码/提交。实测 60 个 rAF：`submitCount 207→207`、`version 10892→10892`、`skippedStatic +60`。`WGPUTimestampQuery` 结果回写已在 #1054 包 `noMutationCount`，不会破坏静止帧。
- **画布上下文共享**：`VirtualMeshShade` 的颜色附件使用与 `View` 相同的 `CanvasContext.canvasId`（`HTMLCanvasElement` 元素对象），使 `WGPUTextureLike`/`WGPUCanvasTexture` 复用同一画布纹理/上下文（避免同一帧对同一 GPUCanvasContext 二次 configure 导致纹理失效）。
- **已知 `@feng3d/webgpu` 风险（未改核心，规避 + 回退）**：`WGPUCanvasContext` 画布 usage 固定带 `STORAGE_BINDING`，bgra8unorm 画布需可选特性 `bgra8unorm-storage`。示例按适配器支持请求该特性；不支持时给出**明确提示回退**（不白屏、不产生 validation error）。M2 建议（#1063/#1065）：画布 usage 仅保留 Core 可用用途或按 format/feature 条件添加（并配单测）。
- **最小回退**：
  - `navigator.gpu` 不可用 / 无 adapter / 无 `bgra8unorm-storage` / 显式 `?no-webgpu=1`：显示明确提示面板（无渲染输出、无 pageerror/console error）；
  - 资产缺失/损坏/初始化失败（如 `?asset=/virtual-mesh/__missing__.vgm`）：明确提示 + 回退到 feng3d 现有网格渲染路径（`MeshRenderer` + `CubeGeometry` + `ColorMaterial` + `ForwardRenderer`，同一 `WebGPU`/`View` 主 pass），以 `console.warn` 记录原因（不是 console.error）。
- **未改 `feng3d` 核心渲染链 / 未改 `@feng3d/webgpu` / 未改 `@feng3d/tsl`**：本 PR 仅新增 `packages/virtual-mesh`、示例页/验证脚本、文档/声明/`.gitignore`。

## 4. 示例页与交互

- 打开：`http://localhost:3000/src/renderer/VirtualMeshDemo.html`（`npm run dev --workspace feng3d-examples`）。M2 #1061 Phase A 起默认资产按同源 `virtual-mesh/manifest.json` 选择（清单含 `citadel_1024.vgm` 用完整资产，否则/失败回退 `citadel_128.vgm`），默认路径相对示例页解析，PR 预览/Pages 子路径同样可用；`?asset=` 可显式指定同源地址或相对路径。
- Orbit 相机：左键拖动旋转（theta/phi）、滚轮缩放（radius）、右键或 Shift+左键平移 target；`自动旋转` 复选框开启后每 rAF 推进 theta 并连续提交（用于帧时采样）。
- 固定视角：默认（theta=0.65, phi=1.18, radius=14×scale）/ 近景（0.27×）/ 中景（0.62×）/ 远景（2.35×），target = 资产 AABB 中心 × scale。
- 调试视图：着色 / 簇色（clusterId 哈希）/ LOD 色（按 LOD 序号循环 5 色相：L0 黄 / L1 橙红 / L2 紫 / L3 蓝 / L4 青）/ 线框（重心坐标边缘）/ 法线 / 腔体。
- 尺度：0.1× / 1× / 10×（同时缩放 VM `modelScale`、基线对象 `scale`、相机 target/radius/near/far，保持归一化视角）。
- 模式：虚拟几何 ↔ 静态网格基线（`Enabled=false/true` 切换基线 `MeshRenderer`；`VirtualMeshCull`/`VirtualMeshShade` 在 static 模式返回空 pass）。
- HUD（左上）：资产名/大小/sha256、源三角形、总簇/页/LOD/组、DAG 顶点/三角形、选中簇（GPU counter 与 4 桶之和）、绘制三角形、剔除率、4 桶计数（firstVertex 0/512/1024/1536）、4 桶 indirect args 回读、剔除分解、LOD 分布、rAF 帧间隔 p50/p95、`webgpu.submit` 调用耗时 p50/p95、GPU timestamp、renderedFrames/submitCount/skippedStatic/version/mutation、首次提交（含上传）耗时、页池显存分项、基线显存、设备 buffer 统计、加载/解码/解包/基线耗时、Diagnostics（console/page/validation error 计数）。
- 诊断（右下）：adapter info、adapter features、device limits、单 device/单 submit 入口、静止提交测试结果、CPU 参考校验结果、最近错误。
- 调试 API：`window.__vm`（`ready`、`getInfo`、`setView`、`setOrbit`、`setTarget`、`setDebugMode`、`setScale`、`setMode`、`setThreshold`、`setCulling`、`setAutoRotate`、`waitFrames`、`waitIdle`、`readGpuStats`、`verifyCpuReference`、`staticSubmitTest`、`getCpuReferenceSummary`、`getDiagnostics`、`getHud`）。

## 5. AC-1..AC-6 闭合与实测数据

环境（本次实测）：Windows 10 19045 / i7-10700F / 48 GB / **NVIDIA RTX 3070** / Chrome **159.0.8154.60**（headless，`--enable-unsafe-webgpu --enable-features=Vulkan,WebGPU --ignore-gpu-blocklist`）/ adapter `nvidia / ampere`（22 features，含 `timestamp-query`、`bgra8unorm-storage`、`indirect-first-instance`）/ device limits `maxStorageBuffersPerShaderStage=16, maxStorageBufferBindingSize=536870912, maxBufferSize=536870912` / 视口 **1440×840** / DPR=1 / Node 22.24.0 + Playwright 1.62.0。

脚本：`node packages/feng3d/examples/src/renderer/virtualMeshVerify.mjs --url http://127.0.0.1:3000/src/renderer/VirtualMeshDemo.html --out <证据目录>` → **RESULT: PASS (21/21)**；产物：`report.json`、`console-log.txt`、`run.log`、19 张 `1055-*.png`（见 §5.4 清单；PR 正文以 `pr-screenshots` 分支 `9ec16a29e86f6f13ee54acce4bfc227bf3eaadf8` 的 commit-pinned raw URL 嵌入）。

### 5.1 资产与加载（数据表 1 的加载部分）

| 项 | 实测 |
|---|---|
| 资产 | `citadel_1024.vgm`（离线管线 `--preset citadel --res 1024`，程序化预设，无第三方素材） |
| 大小 / sha256 | 154,191,370 B（147.05 MiB）/ `a3c73822e15dce9cfe50b1545e038e4b7ba9b9c58dd76776cab2ab6d77ddd746` |
| 源三角形 / 顶点 | **12,582,912** / 6,291,458 |
| 簇 / LOD / 页 / 组 | 226,443 / 16（maxLod=15）/ 11,708 / 25,551 |
| DAG 顶点 / 三角形 | 17,871,347 / 25,139,295 |
| 解码页总字节 | 158,435,580 B（151.10 MiB） |
| 耗时（`report.json` 实测） | fetch 360 ms · parse 22 ms · decode 4,420 ms · unpack 1,227 ms · baseline 368 ms · sha256（WebCrypto）· 首帧提交（含 GPU 缓冲创建/上传）约 **230 ms** |
| 页池显存（数据对象口径） | 顶点 285,941,552 B + 法线 71,485,388 B + 索引 150,943,884 B + 簇 18,115,440 B + `selectedClusters` 905,772 B + 计数/间接/统计 464 B = **527,392,500 B（502.96 MiB）** |
| 静态基线显存 | 484,781,464 B（462.32 MiB；仅首次进入 static 模式上传） |
| 桶容量/起始偏移 | caps `[17704, 5028, 55192, 148519]`，bases `[0, 17704, 22732, 77924]` |

### 5.2 运行时统计与 AC 对照

| 视角（1× / τ=1.0px） | 选中簇 | 绘制三角形 | 剔除率 | 4 桶（0/512/1024/1536） | LOD 分布 | CPU 参考/父子冲突 |
|---|---:|---:|---:|---|---|---|
| 默认（default） | 21,106 | 2,209,710 | 90.68% | 1155 / 844 / 11879 / 7228 | L1:1237 L2:12119 L3:7747 L4:3 | PASS，0 |
| 近景（near，radius=3.78） | 14,628 | 1,596,747 | 93.54% | 748 / 443 / 6129 / 7308 | L0:1711 L1:9219 L2:3698 | PASS，0 |
| 中景（mid，radius=8.68） | 31,977 | 3,382,511 | 85.88% | 1756 / 1194 / 16506 / 12521 | L0:65 L1:13461 L2:16025 L3:2425 L4:1 | PASS，0 |
| 远景（far，radius=32.9） | 9,392 | 965,639 | 95.85% | 655 / 463 / 5203 / 3071 | L2:168 L3:5322 L4:3211 L5:691 | PASS，0 |

- 默认视角剔除分解：父门 181,570 · 自身细分 22,606 · 视锥 0 · 背面 1,161（默认视角模型完全在视锥内）；默认间接参数回读：
  `[144,1155,0,0,0] [252,844,0,512,0] [336,11879,0,1024,0] [384,7228,0,1536,0]`（`indexCount,instanceCount,firstIndex,baseVertex,firstInstance`；`firstInstance=0`）。
- **AC-1**：示例页加载 12,582,912 源三角形资产并正确渲染（图 1：`1055-01-overview-hud.png`，HUD 显示源三角形 12,582,912、选中簇 21,106、绘制三角形 2,209,710）；0 validation / 0 console / 0 page error（图 7：`1055-07-diagnostics.png`）。
- **AC-2**：近景/远景同视角并排（左 VM / 右 feng3d 静态网格基线 ForwardRenderer）：`1055-02-compare-near.png`（像素平均绝对差 0.88/255，强差异像素 389/1.2M，近景模型充满视口）；`1055-03-compare-far.png`（覆盖率 IoU **0.9993**、平均绝对差 0.18/255、强差异 710 像素，远景 LOD3/4 粗簇与 LOD0 基线轮廓一致、无缺块/裂缝/错位）；全页带 HUD 版本 `1055-02a/02b/03a/03b`。自动旋转 3 关键帧 `1055-05-rotate-a/b/c.png` 连续稳定（114 帧旋转期间校验均 PASS、0 error）。
- **AC-3**：每帧 compute（reset→cull→finalize）+ `drawIndexedIndirect`；HUD 与回读输出 4 个 firstVertex 桶（0/512/1024/1536）计数、选中簇、绘制三角形、剔除率、剔除分解、LOD 分布（`stats` 回读一次 208 B）。调试视图 `1055-04-cluster.png`（簇色）/`1055-04-lod.png`（LOD 色，近景 LOD0 黄 / LOD1 橙红 / LOD3 蓝，远景 LOD3/4 蓝/青）/`1055-04-wireframe.png`（线框）；父子互斥在所有视角与旋转中 CPU 参考逐簇比对 `missing=0/extra=0/conflicts=0`。
- **AC-4**：
  - 单 device（`webgpu.device === device`）/ 单 submit（每渲染帧 `webgpu.submitCount` 仅 +1；每帧 1 Submit）：实测；
  - 静止 60 rAF：`submits 207→207`、`version 10892→10892`、`skipped +60`、`mutation` 不变 → PASS；
  - 源码检索 `requestDevice|getContext('webgpu')|queue.submit|navigator.gpu`：`packages/virtual-mesh/src` **0 命中 / 13 文件**；
  - 0 WebGPU validation error / 0 console error / 0 page error（Playwright 事件与页面自捕获均为 0；仅 2 条 `powerPreference is ignored on Windows` warning）；
  - 回退：`1055-08-fallback-nowebgpu.png`（`?no-webgpu=1` 明确提示）、`1055-08b-fallback-mesh.png`（资产缺失 → 现有网格路径 CubeGeometry + ForwardRenderer + 明确提示），两者均 0 pageerror / 0 console error。
- **AC-5**：0.1× / 1× / 10×（归一化视角，相机距离与 target 随尺度缩放）统计完全一致：选中 21,327 / 绘制三角形 2,226,958 / 剔除率 90.58% / 桶 `[1223,876,11944,7284]` / LOD `L0:2 L1:1453 L2:12059 L3:7804 L4:9`；三尺度 CPU 校验 PASS、父子冲突 0；截图 `1055-06-scale-0_1.png` / `1055-06-scale-1.png` / `1055-06-scale-10.png`。公式中无 100 m 常量（最小有效距离 1e-4，误差/球半径随 scale 缩放），对应 VM issue #9。
- **AC-6**：`npm run types:packages` / `npm run lint:ci` / `node scripts/check-docs-links.mjs` 全通过（结果见 PR 正文与工作区日志）；既有示例/测试不回归（`npm run test:run` 见 PR 正文；新增包最小单测 12 passed）；`git status` 无构建产物；未修改 feng3d 核心渲染链、未修改 `@feng3d/webgpu`/`@feng3d/tsl`。

### 5.3 性能与显存（数据表 1 的性能部分；口径分列）

自动旋转连续提交（1440×840 / DPR=1 / Chrome 159 headless / RTX 3070；headless rAF 受 60 Hz 上限约束）：

| 模式 | 采样帧 | rAF 帧间隔 p50 / p95 | `webgpu.submit` 调用 CPU p50 / p95 | GPU timestamp（本包 Shade pass） | 备注 |
|---|---:|---|---|---|---|
| 虚拟几何（默认视角旋转） | 169 | **16.70 ms / 16.80 ms** | 0.60 ms / 0.90 ms | **0.526 ms**（24 samples，GPU 耗时口径；多次运行 0.53–1.84 ms 波动） | 每帧 compute+render 单 Submit；rAF 被 60 Hz 封顶；旋转末帧统计：选中 21,353 / 三角形 2,229,165 |
| 静态网格基线（同模型 12,582,912 tri 单 draw ForwardRenderer） | 202 | 16.70 ms / 16.80 ms | 0.40 ms / 0.60 ms | N/A（timestamp 仅挂在本包 Shade pass） | rAF 同样被 60 Hz 封顶；单帧提交 CPU 更轻 |

显存：页池 502.96 MiB（分项见 §2.3）；静态基线 462.32 MiB（进入 static 模式后设备 buffer 统计 / total 从 502.96/512.19 MiB 升至 869.79/879.02 MiB，17 buffers）。**加载解码上传**：decode 4,420 ms + unpack 1,227 ms + baseline 368 ms + 首帧上传约 230 ms（主线程同步，M1 原型；Worker 池留 #1059）。

**与 VM 数字分列对照（不可直接对比；场景/硬件/分辨率/口径不同）**：
- VM 公开数字：**787 FPS**（AMD Radeon 8060S / Vulkan RADV / 1440×840 / 6 视角稳态 GPU 耗时 1.270 ms/帧换算，非浏览器 rAF）；**107.48M / 253.2M** 为 5 个 demo 世界场景有效三角形总数（每帧可见约 1–6.16M）；几何池 36–56 MB（代码默认 24 MB，压力档 16/32/36 MB）；另有 Hi-Z 两阶段、逐三角形剔除、`r32uint` Visibility Buffer + 8×8 tile 延迟材质/阴影/GTAO/后处理（均为 M2，不在 M1 验收）。
- 本任务：单个 12.58M 源三角形模型、RTX 3070、Windows/Chrome headless、浏览器 rAF 口径（被 60 Hz 封顶）；GPU timestamp 仅量本包 Shade pass（1.84 ms/帧，不含 cull/finalize/主 pass）；不使用 Hi-Z/逐三角形剔除/Vis Buffer。M1 不宣称达到 VM 完整场景能力与数字。

### 5.4 截图清单（脚本产物名；PR 正文嵌入 commit-pinned 链接）

| 图 | 文件 | 内容 |
|---|---|---|
| 图 1 | `1055-01-overview-hud.png` | 示例页默认视角 + HUD（源三角形/簇/选中簇/绘制三角形/桶/帧时/显存/加载耗时） |
| 图 2 | `1055-02-compare-near.png`（+ `1055-02a/02b` 全页） | 近景同视角并排：左 VM / 右静态网格基线（ForwardRenderer） |
| 图 3 | `1055-03-compare-far.png`（+ `1055-03a/03b` 全页） | 远景同视角并排（粗簇 LOD） |
| 图 4 | `1055-04-cluster.png` / `1055-04-lod.png` / `1055-04-wireframe.png` | 调试视图（簇色 / LOD 色 / 线框，证明父子不同时选、近细远粗） |
| 图 5 | `1055-05-rotate-a/b/c.png` | 自动旋转/LOD 切换连续关键帧（3 帧） |
| 图 6 | `1055-06-scale-0_1.png` / `1055-06-scale-1.png` / `1055-06-scale-10.png` | 0.1× / 1× / 10× 尺度 |
| 图 7 | `1055-07-diagnostics.png` | Console / WebGPU validation 0 error + adapter info/features/limits + 静止提交测试 + CPU 校验 |
| 图 8 | `1055-08-fallback-nowebgpu.png` / `1055-08b-fallback-mesh.png` | WebGPU 不可用提示回退 / 资产缺失回退现有网格路径 |

## 6. 验收步骤（干净 clone 可照做）

```sh
# 1) 依赖（Node 22；本机走 npmmirror 镜像）
git clone https://github.com/feng3d-labs/feng3d.git && cd feng3d
git checkout feat/virtual-mesh-runtime      # 或 PR head commit
npm ci
#（本机加速：npm ci --registry=https://registry.npmmirror.com/ --replace-registry-host=always --no-audit --no-fund）

# 2) 准备 10M+ 资产（大资产不入库；使用 #1053 离线管线，WSL2 g++ 13.3）
bash tools/vgm-offline/build-asset.sh --preset citadel --res 1024 --out tools/vgm-offline/out/citadel_1024.vgm
cp tools/vgm-offline/out/citadel_1024.vgm packages/feng3d/examples/resources/virtual-mesh/citadel_1024.vgm
sha256sum packages/feng3d/examples/resources/virtual-mesh/citadel_1024.vgm
#   期望 a3c73822e15dce9cfe50b1545e038e4b7ba9b9c58dd76776cab2ab6d77ddd746（154,191,370 B）

# 3) 启动示例 dev server
npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3000
# 浏览器打开：http://127.0.0.1:3000/src/renderer/VirtualMeshDemo.html
#   等 HUD 出现（加载约 6–8 s：decode ~4.5 s / unpack ~1.2 s / baseline ~0.4 s）；HUD 显示源三角形 12,582,912、
#   选中簇 >0、绘制三角形 >0、4 桶计数、Diagnostics 0 error；拖动/滚轮旋转；切调试视图/尺度/静态基线；点击
#   「回读 GPU 统计」「CPU 参考校验（含父子互斥）」「静止 60 rAF 提交测试」。
#   回退检查：http://127.0.0.1:3000/src/renderer/VirtualMeshDemo.html?no-webgpu=1 与
#             http://127.0.0.1:3000/src/renderer/VirtualMeshDemo.html?asset=/virtual-mesh/__missing__.vgm

# 4) 自动验证（另开终端；Node 22 + Playwright + 本机 Chrome；不弹窗 headless）
node packages/feng3d/examples/src/renderer/virtualMeshVerify.mjs \
  --url http://127.0.0.1:3000/src/renderer/VirtualMeshDemo.html --out ./vm-evidence
#   期望 RESULT: PASS (21/21 checks)；截图/报告/日志写入 ./vm-evidence

# 5) 门禁
npm run types:packages
npm run lint:ci
node scripts/check-docs-links.mjs
npx vitest run packages/virtual-mesh/test    # 可选；不阻塞 M1 验收（完整单测/边缘覆盖留 M2 #1065）
```

## 7. 许可合规

- **复用文件（Apache-2.0）**：`packages/virtual-mesh/src/format/meshlet-decoder.ts` 复用 webgpu-virtual-mesh `src/engine/meshlet-decoder.ts`（commit `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167`；上游无 NOTICE、源码无版权头）。处理：①`LICENSE-APACHE-2.0` 保留在仓库根（11,357 B，sha256 `c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4`，与上游 `LICENSE` 一致）；②`THIRD_PARTY_NOTICES.md` 登记来源 URL/commit/署名/无 NOTICE 事实/使用范围/修改说明；③文件头修改声明（2026-12-16，去除本地 `math.ts` 类型依赖，解码逻辑逐行一致）；④`test/fixtures/cube.vgm` 为本仓 `tools/vgm-builder` 对 12-triangle 合成 cube 生成的测试夹具（439 B，非上游素材）。
- **原创（MIT）**：`vgm-format.ts`（按 `tools/vgm-builder/vgm_format.hpp` 布局独立解析 `.vgm` v3）、`page-pool.ts`、`VirtualMeshRuntime.ts`、`VirtualMeshCpuReference.ts`、`StaticBaseline.ts`、TSL 着色器（`cull.ts` / `material.ts` / `atomic.ts`）、示例页与验证脚本、本文档。
- **仅借鉴思路/机制（未复制 VM 代码/着色器文本）**：cull 的阈值选层语义（`parentErrPx<=τ` 父门、`ownErrPx>τ` 细分、法线锥球锥背面测试、4 桶 ≤48/84/112/128 与 `firstVertex`/`baseVertex` 桶 0/512/1024/1536、`firstInstance=0`、5×u32 间接参数布局）；TSL 实现为 feng3d 原创。
- **商标与素材**：源码/文档/示例/截图标题统一称「虚拟几何 / micro-LOD / cluster DAG」，不含受保护引擎/产品商标字样；主资产为 `vgm-builder` 内置程序化预设（`citadel`），无第三方素材/CC0 依赖。

## 8. 已知限制与 M2 映射

- 单资产全量解码/上传（主线程同步、~503 MiB 常驻）；4 KB 共享 arena、LRU 淘汰、HTTP Range、Worker 解码池、feedback ring → **#1059**。
- 未做 VGS1/rANS 压缩资产加载（M1 直接读取 `.vgm` v3 的 VMZ8 页；VMZ8 解码器已在 CPU 复用；rANS/打包优化）→ **#1060**。
- **#1061 Phase A（本分支已交付，见 [virtual-mesh-quality.md](./virtual-mesh-quality.md)）**：Hi-Z 两阶段遮挡剔除 + 二次补洞（storage buffer 双金字塔、双相机、depth prepass、CPU 参考逐簇一致、遮挡开/关画质逐像素 0 差异）、r32uint Visibility Buffer/8×8 tile 分类/延迟材质解析最小闭环（GPU vs CPU 0 差异、空/边界 tile 清零）、调试可视化 `occlusion/hiz/visbuffer/tiles` + HUD/API 数据、小物体相对尺度最小修复与移动端评估结论；**仍留 Phase B**：逐三角形剔除/间接 dispatch、完整阴影/后处理/天空盒统一、真实 PBR 材质/贴图、移动端真机验证。
- `WGPUCanvasContext` 画布 usage 固定带 `STORAGE_BINDING`（需可选 `bgra8unorm-storage`）；当前规避 + 回退，未改核心 → M2 **#1063/#1065** 最小修复候选。
- 最小材质为 TSL Lambert + 腔体调制（无贴图/PBR/法线贴图）；UV 解码位被跳过（`hasUvs` 页仅跳过 UV 位数）→ **#1060/#1061**（#1061 Phase A 的延迟解析 UV 为切空间派生占位，材质槽为 `clusterId % materialCount` 占位，真实贴图/多材质留 Phase B）。
- 完整单元测试与边缘覆盖（异常资产/超大簇/非对齐页/多页边界/无 GPU 环境测试）→ **#1065**；跨平台/跨 GPU 性能矩阵 → **#1063**；编辑器集成 → **#1062**。
- 主线程同步解码/解包在 `citadel_1024` 上约 5.7 s（decode 4.5 s + unpack 1.2 s）；M1 记录在 HUD，不在性能结论中掩盖。
