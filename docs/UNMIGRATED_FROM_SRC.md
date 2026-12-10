# src/ 删除记录：新架构无等价物的能力清单（issue #595）

> 状态：**现行**。根目录 `src/` 已整体删除（背景与防复发见 issue #596）。本文件是 issue #595 的
> **可核对版本**：逐项登记「删除即缺失」的能力、**当前**核对结论（完全缺失 / 部分保留 / 已迁移）、
> 新架构替代方案与追踪 issue，并给出重新实现时的起点。
>
> issue #595 **创建于 2026-10-05 08:18**（比删除提交 `bd696a489` 早 2 分钟），其中若干判断已被
> **同日晚些时候**的提交推翻（引擎 UI 就是一例，见 §3.1）。因此**本文件的核对结论优先于 issue 正文**；
> 两者不一致之处在 §6 逐条列出。
>
> 核对日期：**2026-12-11**。核对基线：`docs/595-unmigrated-record` 分支的起点 `5cc95a916`，
> 删除前基线为 `30108cfc7`（2026-10-02，`src/` 426 个文件齐全）。

## 1. 这份文档解决什么问题

删掉 `src/` 之后，「某个旧能力还在不在」变成需要考古才能回答的问题：

- 它可能**已迁移**，只是换了文件形态（class → 纯数据接口 + Logic + 纯函数）；
- 它可能**部分保留**，语义还在但换了抽象（旧 `RenderParams` → WebGPU 的 `RenderPipeline` 描述）；
- 它可能**确实没有等价物**，这时下次需要它的人要么从 git 历史取回、要么重写——两种成本差一个量级。

本文件把这三类分开登记，避免两种误判：**以为还在**（重复实现第二份），或**以为没了**（重复造轮子）。
它不记录已迁移项的实现细节，只保留「要不要取回」所需的判据。

## 2. 结论速览

按 issue #595 §2 的五组分类，逐组核对现状（文件数按基线 `30108cfc7` 实测）：

| 组 | 旧文件 | 数量 | 现状 | 新架构替代 / 追踪 |
|---|---|---|---|---|
| 引擎 UI | `src/ui/` | 14 | ✅ **已迁移** | 整包迁入 `packages/ui`（现 16 个 `.ts`、11 个测试、7 个示例）；无迁移追踪 issue |
| 旧 WebGL 渲染后端 | `src/renderer/` | 35 | ⬜ **后端未迁移**（已明确不做） | 渲染后端是 `packages/webgpu`；其中 13/17 个 GL 枚举与部分数据容器被吸收，见 §3.2；决策见 [ARCHITECTURE_V2.md](./ARCHITECTURE_V2.md) §2.4 |
| GLSL 预处理器 | `src/c-preprocessor/` | 17 | ⬜ **完全缺失**（且不需要） | TSL 单源生成 WGSL / GLSL，运行时不再做预处理；相关：#85、#708、#709 |
| 水体渲染 | `src/core/water/` + 2 个 `.glsl` | 4 | ⬜ **完全缺失** | 无替代；**无追踪 issue**，需先决策是否补做 |
| 旧渲染层残留与其它 | 见 §3.5 | 13 | 🔶 **逐项不同** | 4 已迁移 / 4 部分保留 / 3 不需要 / 2 真缺失 |

五组合计 **83 个文件**（issue 正文写 76，是约数，差值原因见 §6）。
截至核对日期，**真正「无等价物、且可能需要重建」的只有三类**：水体渲染、`debug.ts` 的调试开关、
`CoordinateSystem` 的坐标系切换；其余要么已迁移，要么被新抽象覆盖，要么是旧后端专用、不需要重建。

## 3. 逐项核对

### 3.1 引擎 UI（issue 原文「新架构完全没有引擎级 UI」已过时）

**现状：✅ 已迁移到 `packages/ui`。**

时间线有据可查——删除与收编只差约 1.5 小时：

| 时间 | 提交 | 事件 |
|---|---|---|
| 2026-10-05 08:20 | `bd696a489` | 删除 `src/` 其余孤儿副本 |
| 2026-10-05 09:47 | `9eec2339d` | 收编外仓 `gitee.com/feng3d/ui` 源码到 `packages/ui` |
| 2026-10-05 09:47 | `73a8c82e2` | 对齐主仓包配置并登记 workspace |

逐文件对应（旧 `src/ui/` 的 14 个文件里，13 个在 `packages/ui` 里有同名实现，第 14 个
`polyfill/View.ts` 被新机制取代）。注意：`packages/ui` 的代码
**来自外仓 `gitee.com/feng3d/ui`，不是从 `src/` 拷过去的**；两者是同一套能力的先后两代，
同名只是因为这批文件的命名一直没变。

| 旧文件 | 新位置（`packages/ui/src/`） | 说明 |
|---|---|---|
| `Button.ts` | `Button.ts` | 含状态机 `ButtonState` |
| `Image.ts` | `Image.ts` | |
| `Rect.ts` | `Rect.ts` | |
| `Text.ts` | `Text.ts` | |
| `core/Canvas.ts` | `core/Canvas.ts` | |
| `core/CanvasRenderer.ts` | `core/CanvasRenderer.ts` | |
| `core/Transform2D.ts` | `core/Transform2D.ts` | |
| `core/UIGeometry.ts` | `core/UIGeometry.ts` | |
| `core/UIMaterial.ts` | `core/UIMaterial.ts` | |
| `enums/UIRenderMode.ts` | `enums/UIRenderMode.ts` | 屏幕空间 / 世界空间两种投影 |
| `text/drawText.ts` | `text/drawText.ts` | |
| `text/TextMetrics.ts` | `text/TextMetrics.ts` | |
| `text/TextStyle.ts` | `text/TextStyle.ts` | |
| `polyfill/View.ts` | **无直接对应** | 旧文件是对 `View.prototype.render` 打 monkey patch；新实现改为独立 UI 渲染 Pass（`core/UIPass.ts`，经 `registerViewPass` 注册），不再改引擎原型 |

新增的三个文件（`index.ts`、`core/UIPass.ts`、`core/uiMaterialShader.ts`）是这个包能跑起来的关键，
不是「未迁移」：`core/UIPass.ts` 是 UI 独立 Pass（树序绘制、相机无关的正交投影、布局由 Pass 每帧驱动），
`core/uiMaterialShader.ts` 是 UI 材质 WGSL。
约定与回归测试见 [packages/ui/README.md](../packages/ui/README.md)（三条约定、Transform2D 镜像、
渲染模式）与 `packages/ui/test/` 下 11 个 `*.spec.ts`。

> 判据：`ls packages/ui/src` 列出 16 个 `.ts`；`packages/ui/src/index.ts` 导出上述全部组件。
> `packages/feng3d/examples/src/ui/` 有 7 个 UI 示例（Button / Image / Layout / Rect / Text / UI / WorldSpaceUI）。
>
> **追踪 issue**：没有。issue #123「新增 2D UI Button 组件」是 2020 年从 Gitee 迁来的功能需求
> （已关闭、无正文），**不是**这次迁移的追踪；迁移本身只体现在提交记录里。

### 3.2 旧 WebGL 渲染后端

**现状：⬜ 后端整体未迁移；其中枚举与数据容器被部分吸收。**

决策层面不模糊：[ARCHITECTURE_V2.md](./ARCHITECTURE_V2.md) §2.4「明确不做」写着
「不做 WebGL 后端（**除非**明确需要覆盖 WebGPU 不可用的浏览器）」。因此这一组不需要「补回 GL 后端」，
只需要确认**取回价值低的东西不要再被搬回来**。

基线 `src/renderer/` 共 **35 个文件**，按是否被新架构吸收分三类：

| 旧文件 | 现状 | 替代 / 说明 |
|---|---|---|
| `WebGLRenderer.ts`、`RenderBuffer.ts`、`gl/{GL,GLCache,GLCapabilities,GLExtension}.ts` | ⬜ 未迁移 | WebGPU 没有也不需要「GL 上下文包装 / 状态缓存 / 能力探测 / 扩展管理」这一层 |
| `data/{FrameBuffer,RenderAtomic,RenderParams,Shader}.ts`、`shader/{Macro,ShaderLib,ShaderMacroUtils}.ts` | ⬜ 未迁移（职责被取代） | 旧 `RenderAtomic` / `RenderParams`（shader、attributes、uniforms 与混合 / 深度 / 图元等渲染状态）的职责由 `RenderObject` + `RenderPipeline` 描述符承担（`packages/webgpu/src/data/RenderObject.ts`、`RenderPipeline.ts`：`vertex` / `fragment` / `primitive` / `depthStencil` / `multisample`）；shader 改由 TSL 生成，**没有宏展开系统** |
| `data/{Attribute,Attributes}.ts` | 🔶 部分保留 | 顶点属性改为 `VertexAttributes` / `VertexAttribute` / `VertexState`（`packages/webgpu/src/data/VertexAttributes.ts`），由 `format`（映射到 `GPUVertexFormat`）驱动，不再有 GL 的 `AttributeUsage` |
| `data/{Index,Texture,Uniform}.ts` | 🔶 部分保留 | `Index` / `Uniform` 在 `packages/feng3d/src/render/data/{Index,Uniform}.ts`；`Texture` 改为 `@feng3d/webgpu` 的纹理描述 + `WGPUTexture` 缓存；旧 GL buffer / 上传缓存逻辑不在 |
| `gl/enums/*.ts`（17 个） | 🔶 13 个已迁移，4 个缺失 | 见下表 |

GL 枚举的逐项对照（新位置：`packages/feng3d/src/render/data/enums.ts`）：

| 已迁移（13） | 缺失（4） |
|---|---|
| `RenderMode`、`CullFace`、`FrontFace`、`BlendFactor`、`BlendEquation`、`ColorMask`、`DepthFunc`、`TextureFormat`、`TextureType`、`TextureDataType`、`TextureWrap`、`TextureMinFilter`、`TextureMagFilter` | `AttributeUsage`、`GLArrayType`、`StencilFunc`、`StencilOp` |

两点差异要注意（不是缺陷，是口径变了）：

1. 迁移后的枚举是**字符串字面量**（`'TRIANGLES'` / `'LEQUAL'`），不再是 GL 数值常量；WebGPU 渲染路径
   直接用 GPU 侧的字符串字面量，声明见该文件头部注释；
2. 缺失的 4 个里，模板测试（stencil）能力**并没有丢**：WebGPU 用
   `packages/webgpu/src/data/DepthStencilState.ts` 与 `StencilFaceState.ts` 的
   `GPUCompareFunction` / `GPUStencilOperation` 字符串表达；`AttributeUsage` / `GLArrayType`
   是 GL 专用概念（缓冲用途提示、顶点数组类型），WebGPU 无对应物。

> **追踪**：无专门 issue；决策记录在 ARCHITECTURE_V2 §2.4。若确认放弃 WebGL 后端，本组可关闭。
> 四个缺失枚举的取回价值很低——按 WebGPU 规范重新声明比搬 GL 数值更省事。

### 3.3 GLSL 预处理器

**现状：⬜ 完全缺失，且当前架构不需要它。**

基线 `src/c-preprocessor/` 共 **17 个文件**：`compiler.ts`、`processor.ts`、`parse-next-line.ts`、
`string-helper.ts`、`fs.ts`、`index.ts`、`directives/{condition,define,directives,extra,include}.ts`（5）、
`system/{comments,conditions,constants,defines,macros,stack}.ts`（6）。
作用是 GLSL 的 `#include` / `#define` / `#ifdef` 展开与 include 解析——WebGL 时代 shader 编译链的一环。

判据（核对命令见 §4）：

- `git grep -n "c-preprocessor\|MixinsProcessor" -- packages` **在 `packages/` 下 0 命中**
  （不要把检索范围放到全仓：本文档自身的文字就会命中这个词，形成假阳性）；
- 新架构着色器是 TSL 单源（`packages/tsl`，规范见 [../AGENTS.md](../AGENTS.md) §9），
  引擎内置着色器在 `packages/feng3d/src/shaders/tsl/*.ts`，生成 WGSL（及 GLSL）结果直接交给 GPU，
  运行时**没有**预处理阶段。

唯一还能看到 `#include` 实现的地方是 2020 年站点快照（见 §4 末尾的「站点快照」警告）：
`packages/feng3d.com/feng3d/src/render/shader/ShaderLib.ts` 第 84–99 行用
`/#include<(.+)>/g` 做递归展开。它比删除前的 `src/c-preprocessor` 更旧，**不是等价物**，只是线索。

**相邻但不同的缺口（不是预处理器）**：归档的 79 个 `.glsl` 里有 **12 个没有对应的 TSL 源**
（outline / wireframe / fxaa / cartoon / meshPhong / terrainMerge / shadow.fragment / mouse），
原因与逐文件清单已在 [archive/shaders/README.md](./archive/shaders/README.md) §四登记。
其中 `OutlineRenderer` / `WireframeRenderer` 现在是**空实现**（`packages/feng3d/src/render/renderer/`，
文件头注明「TODO: 待接入 WebGPU 渲染路径」），这两项属于「组件还在、渲染未接」，不在 #595 的删除清单里。

> **追踪**：无专门 issue。相关：#85（GLSL 源码降级为参考样本）、#708 / #709（TSL 收编）。
> **取回时机**：只在要做「GLSL → WGSL 批量转换」或「在编辑器里编译用户 GLSL」时才值得取回；
> 那时起点是 `processor.ts` + `directives/include.ts`。

### 3.4 水体渲染

**现状：⬜ 完全缺失，需要先决策是否补做。**

| 旧文件 | 行数 | 作用 |
|---|---|---|
| `src/core/water/Water.ts` | 170 | 水面组件（`Water`，反射相机 + 水面网格） |
| `src/core/water/WaterMaterial.ts` | 71 | 水面材质与 uniform（`u_waterColor` 等） |
| `src/core/shaders/water.vertex.glsl` | 21 | 水面顶点着色器 |
| `src/core/shaders/water.fragment.glsl` | 68 | 水面片元着色器（噪声法线 + 反射采样） |

判据：`git grep -n "Water" -- 'packages/feng3d/src' 'packages/webgpu/src' 'packages/addons/src' 'packages/ui/src'`
**0 命中**；`packages/feng3d/src` 下没有任何 `Water` 组件、材质或着色器。

两个容易误判的「假等价物」，核对时都排除：

1. `packages/feng3d.com/feng3d/src/water/{Water,WaterMaterial}.ts`：2020-09-16 的站点快照（快照提交
   `b4d84bc`），比删除前的 `src/` 旧得多（后者内容最后改动停在 2026-04-06，提交 `282fab91e` 等，
   见 issue #596）；它不参与构建 / 类型检查 / 发布，抽象也是 `__class__` 那一代。
   **不是等价物**，只能当历史线索。
2. `packages/feng3d/examples/src/files.ts` 的 `"three.js"` 分组里有 `webgl_texture_water_canvas`：这是
   three.js 示例清单的条目名（水波纹画布纹理），与水体渲染无关；该目录下没有 `water/` 示例。

水体的两个 `.glsl` **也不在** `docs/archive/shaders/feng3d/` 的 79 个归档里（归档来自
`packages/feng3d/src/{shaders,materials}/**`，而水着色器当年在孤儿副本 `src/core/shaders/`），
所以取回必须走 git 历史基线，不能只翻归档目录。

> **追踪**：无。建议单开一个 issue 决策「做 / 不做」，不要让它挂在 #595 里无限期开着。

### 3.5 旧渲染层残留与其它（13 个）

| 旧文件 | 现状 | 替代 / 说明 |
|---|---|---|
| `src/core/render/data/TextureInfo.ts`（304） | 🔶 部分保留 | 旧 GL 纹理信息（格式转换、上传参数）。新架构把「纹理是什么」交给 `Texture` 描述（`descriptor` + `sources`），把「怎么上传 / 什么时候重建」交给 `WGPUTexture` 缓存（`packages/webgpu/src/caches/WGPUTexture.ts`）；没有同名的 `TextureInfo` 对象 |
| `src/core/render/FrameBufferObject.ts`（145） | 🔶 部分保留 | WebGPU 没有 FBO 句柄，渲染到哪些附件由 `RenderPassDescriptor` 的 `colorAttachments` / `depthStencilAttachment` 表达（`packages/webgpu/src/data/RenderPassDescriptor.ts`）；「FBO 对象 + attach/detach 生命周期」不再存在 |
| `src/core/render/shader/ShaderLib.ts`（8） | ⬜ 不需要 | 旧 shader 库入口（无导出）。新架构按材质直接 import TSL 生成函数（如 `getColorShaderWGSL()`） |
| `src/core/ShaderConfig.ts`（138） | ⬜ 不需要 | 旧 shader 配置表（GLSL 字符串 + uniform 声明）。新架构对应物是「材质数据 + TSL 着色器 + `RenderPipeline` 描述」，没有独立配置文件；这与 [AGENTS.md](../AGENTS.md) §9「着色器一律 TSL 单源」一致 |
| `src/core/skybox/SkyBoxRenderer.ts`（97） | ✅ 已迁移 | `packages/feng3d/src/skybox/SkyBox.ts`（`skyboxRenderObject`，由 `View` 组装）+ `packages/feng3d/src/shaders/tsl/skybox.ts`；入口 `packages/feng3d/src/core/View.ts:26` |
| `src/core/textures/CanvasTexture2D.ts`（20） | ✅ 已迁移 | `createTextureFromCanvas()`（`packages/feng3d/src/textures/createTexture.ts:151`） |
| `src/core/textures/ImageTexture2D.ts`（25） | ✅ 已迁移 | `createTextureFromUrl()`（同文件 `:123`，`HTMLImageElement` → `ImageUtil` → `ImageData`）；声明式写法见 `{ __type__: 'Texture', url }` 加载器 |
| `src/core/textures/ImageDataTexture2D.ts`（20） | ✅ 已迁移（低层） | 直接把 `ImageData` 放进 `Texture.sources[].image`（`packages/webgpu/src/data/TextureImageSource.ts:21`，类型为 `TexImageSource`）；`defaultTexture` 等就是这么造的（`createTexture.ts:60`） |
| `src/core/textures/VideoTexture2D.ts`（20） | 🔶 部分保留 | `@feng3d/webgpu` 有 `VideoTexture`（GPU 外部纹理，`packages/webgpu/src/data/VideoTexture.ts`），绑定路径见 `WGPUBindGroupEntry.ts:155`；**但 `packages/feng3d` 没有「从 `HTMLVideoElement` 建 `Texture`」的 helper**（`createTexture.ts` 只有 url / canvas 两个入口） |
| `src/core/textures/RenderTargetTexture2D.ts`（31） | 🔶 部分保留（无专门类） | 用普通 `Texture` + `RenderPassDescriptor` 附件表达；引擎创建纹理时自动带上 `RENDER_ATTACHMENT` 用途（`packages/webgpu/src/caches/WGPUTexture.ts:587,597`）。阴影贴图就是这么渲染到纹理的：`packages/feng3d/src/render/renderer/ShadowRenderer.ts:162,226,300` |
| `src/core/utils/debug.ts`（41） | ⬜ **真缺失** | 旧「调试开关」：全局 `debuger` 布尔 + `Debug` 类，把 `console.assert/error/warn` 包成「不通过就 `debugger`」，另有 `time()` 计时。新架构**没有**等价物：`CodedError` / `reportDegradation`（`packages/feng3d/src/core/CodedError.ts:121`）做的是错误码 + 降级计数，`@feng3d/error-logger` 是 vite 插件（收集控制台日志），都不是「断言即断点」 |
| `src/core/cameras/Projection.ts`（15） | ⬜ 不需要 | 旧「透视 / 正交」运行时枚举。新架构拆成两个纯数据相机组件：`packages/feng3d/src/cameras/PerspectiveCamera.ts`、`OrthographicCamera.ts`，没有投影类型枚举 |
| `src/math/enums/CoordinateSystem.ts`（35） | ⬜ **真缺失**（能力上） | 旧全局可切换坐标系（`DefaultCoordinateSystem = LEFT_HANDED`）。新 math 固定 WebGPU 约定（z→[0,1]、相机看 -Z），只在注释里提到 three.js 的 `WebGPUCoordinateSystem`（`packages/math/src/geom/matrix4x4.ts:1805,1825`）；若要支持左手 / 右手切换，需要重做矩阵生成，不是取回一个枚举就够 |

## 4. 核对方法（可复跑）

### 4.1 判读规则

- **0 命中 ≠ 完全缺失**：先按旧符号名找，再按语义找一遍（例：`TextureInfo` 0 命中，但纹理描述职责
  由 `Texture` + `WGPUTexture` 承担）。所以 §3 每行都写了「按什么找」与「对应物在哪」。
- **`git grep -- 'packages/*/src'` 的 `*` 不跨 `/`**：实测它不含 `packages/feng3d.com/feng3d/src`
  （2020 站点快照），但**含** `packages/editor/src`（编辑器自己的 DOM UI，与引擎 UI 不是一回事）。
  判断「引擎能力」时建议按包显式列路径，不要用 `packages/**`。

### 4.2 命令

```bash
# 0) src/ 已整体删除：应为 0
git ls-files src | wc -l

# 1) 旧文件清单与文件数（基线 = 删除前最后一个提交 30108cfc7）
git ls-tree -r --name-only 30108cfc7 src/ui | wc -l             # 14
git ls-tree -r --name-only 30108cfc7 src/renderer | wc -l       # 35
git ls-tree -r --name-only 30108cfc7 src/c-preprocessor | wc -l # 17
git ls-tree -r --name-only 30108cfc7 src/core/water | wc -l     # 2（另有 2 个 .glsl 在 src/core/shaders/）
git ls-tree -r --name-only 30108cfc7 src/renderer/gl/enums | wc -l  # 17

# 2) 在引擎包里找符号（0 命中 = 该符号没有同名实现）
git grep -n "Water" -- 'packages/feng3d/src' 'packages/webgpu/src' 'packages/addons/src' 'packages/ui/src'
git grep -n "c-preprocessor\|MixinsProcessor" -- packages   # 0 命中（本文档自身的文字引用除外）
git grep -n "export enum" -- 'packages/feng3d/src/render/data/enums.ts'  # 13 个枚举

# 3) 对照新架构对应物
ls packages/ui/src                     # 16 个 .ts
ls packages/feng3d/src/textures        # createTexture.ts / TextureResource.ts
git grep -n "createTextureFrom" -- 'packages/feng3d/src'
git grep -n "renderTargetTexture\|RenderTexture" -- 'packages/feng3d/src'   # 0 命中：没有专门类

# 4) 逐文件取回（任选）
git show 30108cfc7:src/ui/Button.ts > /tmp/Button.ts
git checkout 30108cfc7 -- src/ui src/core/water \
  src/core/shaders/water.vertex.glsl src/core/shaders/water.fragment.glsl src/c-preprocessor
# 全量恢复：git checkout 30108cfc7 -- src
```

### 4.3 站点快照不是等价物

`packages/feng3d.com/feng3d/src` 是 2020 年官网快照里的引擎源码副本（快照 `b4d84bc`，2020-09-16），
不构建、不做类型检查、不发布（工具链排除见 [packages/feng3d.com/README.md](../packages/feng3d.com/README.md) §工具链排除）。
它包含旧 UI（只有 `Image.ts`）、旧 WebGL 后端与水体，但**版本比删除前的 `src/` 更旧、抽象也不同**。
本清单除非特别说明，**不把它算作「仓库里还留着」**。

## 5. 重新实现时的起点建议

按「取回值不值得」排序。**取回一律从基线 `30108cfc7` 取**（删除前的 `src/`），不要从归档目录或站点快照拼。

| 能力 | 建议 | 起点 / 理由 |
|---|---|---|
| 引擎 UI | **不取回** | 已在 `packages/ui`（16 个 `.ts`、11 个测试、7 个示例）。做新控件照 `Button.ts` / `Text.ts` 的「纯数据接口 + Logic 工厂 + `registerComponentType`」形态，样式类注意 `TextStyle` 仍是 `EventEmitter` 子类 |
| WebGL 后端 | **不取回** | 已明确不做（ARCHITECTURE_V2 §2.4）。真要覆盖无 WebGPU 浏览器，应按 `render-api` 的接口**新写**后端，而不是搬 2026-04 的 GL 代码 |
| 4 个缺失 GL 枚举 | **不取回** | 按 WebGPU 规范用字符串枚举重新声明即可；`StencilFunc` / `StencilOp` 已由 `DepthStencilState` 覆盖 |
| GLSL 预处理器 | **按需取回** | 只在需要「批量把 GLSL 转 WGSL」或「运行时编译用户 GLSL」时取回；起点 `src/c-preprocessor/processor.ts` + `directives/include.ts`。若只是查旧着色器，用归档 79 个 + 其 §四的 12 个无对应物 |
| 水体渲染 | **先决策，后取回** | 建议单开 issue。取回 4 个文件后按新架构重写：材质照 `packages/feng3d/src/materials/TextureMaterial.ts` 的「数据 + TSL 着色器 + RenderPipeline」形态；反射相机可直接用 `Camera` 组件；uniform 写入参考 `packages/feng3d/src/materials/Material.ts` |
| 视频纹理 helper | **值得补（最小缺口）** | `createTextureFromVideo()` 可加在 `packages/feng3d/src/textures/createTexture.ts`；尺寸用 `TextureImageSource.getTexImageSourceSize`（已支持 `HTMLVideoElement`）。**未核实**：引擎是否支持逐帧 `writeTextures` 重传（视频要每帧刷新），补之前先确认 |
| 渲染目标 | **不需要专门类** | 用 `Texture` + `RenderPassDescriptor` 即可；照 `ShadowRenderer.ts:150-190` 的「renderPass + texture view 按光源缓存」写法，避免每帧新建导致缓存失效 |
| `debug.ts` | **按需取回（需改写）** | 41 行，但依赖已删除的 `FunctionWarp`（`git grep FunctionWarp -- 'packages/*/src'` 0 命中），取回后要改用原生 `console` 包装。若只是要错误上下文与耗时，`CodedError` + `error-logger` 已覆盖大半 |
| `Projection` 枚举 | **不取回** | 已被 `PerspectiveCamera` / `OrthographicCamera` 取代 |
| `CoordinateSystem` 切换 | **取回不足以完成** | 新 math 固定 WebGPU 约定；要支持左手 / 右手切换必须重做 `matrix4x4.ts` 的投影 / 视锥生成，属于新特性而不是迁移 |

## 6. 与 issue #595 原文的差异（以本次核对为准）

| issue 原文判断 | 核对结论 | 依据 |
|---|---|---|
| 「新架构**完全没有**引擎级 UI」，14 个文件、符号 0 命中 | ❌ **已过时**：整包已迁入 `packages/ui`（同日 09:47，晚于删除 1.5 小时） | `9eec2339d`、`73a8c82e2`；`packages/ui/src` 16 个 `.ts` |
| 「13 个文件中 `packages/**` 无同名文件；导出符号 0 命中」 | ❌ 同上 | 同上 |
| 「旧 WebGL 后端 30 个，符号 0 命中」 | 🔶 数量与命中都要修正：基线实际 **35 个**（正文表格只列了 28 项：15 行 + 13 个枚举，漏了 `data/{Index,Texture,Uniform}.ts` 与 4 个枚举）；其中 13 个 GL 枚举**已迁移**，`Attribute`/`Index`/`Uniform`/`Texture` **部分保留** | §3.2 两张表 |
| 「GLSL 预处理器 15 个」 | 🔶 基线实际 **17 个**（多 `system/constants.ts` 与 `index.ts`）；结论（未迁移）不变 | `git ls-tree` 见 §4 |
| 「水体 4 个，`Water` 0 命中」 | ✅ 结论不变（完全缺失）；补充：站点快照里有一份 2020 版、归档里没有水着色器 | §3.4 |
| 纹理子类「若新架构纹理来源不支持 canvas / video，这是能力缺口」（原文留待核实） | 🔶 核对后：canvas / url / `ImageData` 三条路已覆盖；`VideoTexture2D` 只剩低层 `VideoTexture`（缺 feng3d 层 helper）；`RenderTargetTexture2D` 无专门类，用 `Texture` + RenderPass 附件表达 | §3.5 对应行 |
| 五组「76 个」 | 🔶 按基线实测 **83 个**（WebGL 组 +5、预处理器组 +2；其余组一致） | §3、§4 |

## 7. 未核实项（写明原因）

| 项 | 状态 | 原因 |
|---|---|---|
| 426 个文件的「117 相同 / 199 不同 / 110 无对应」三分法 | **未重做** | 本次只按 issue 清单逐项核对**现状**，没有重新跑全量相对路径 + md5 比对；分类数字沿用删除时的核对结果（issue #596）。§6 里对文件数的修正只针对 §3 五组的分组计数，均来自 `git ls-tree` 实测 |
| `packages/feng3d.com` 快照与删除前 `src/` 的逐字节差异 | **未核对** | 只确认「快照是 2020-09-16、抽象更旧、不参与构建」，足以判定它不是等价物，不足以判定它能直接当参考实现 |
| 视频纹理的逐帧刷新语义 | **未核实** | 未查证 `writeTextures` 是否每帧重传；见 §5 对应行 |
| `packages/editor/projects/water.feng3d.zip` 的内容 | **未核实** | `git grep "u_waterColor"` 会命中该示例工程（本文档自身也有这个词），说明里面有水材质 / 着色器文本，但未解开确认可用性，**不作为实现依据** |

## 依据

- 删除背景、取回基线与防复发：issue #596；删除提交 `9fc5f88a9`（`src/math`）与 `bd696a489`（其余 367 个文件）
- 「不做 WebGL 后端」的决策：[ARCHITECTURE_V2.md](./ARCHITECTURE_V2.md) §2.4
- 着色器单源（TSL）规范：[AGENTS.md](../AGENTS.md) §9；归档与映射：[archive/shaders/README.md](./archive/shaders/README.md)
- 引擎 UI 的现状与约定：[packages/ui/README.md](../packages/ui/README.md)
- 文档链接由 `scripts/check-docs-links.mjs` 守在 CI 上（见 [CI.md](./CI.md)）
