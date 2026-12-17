# 虚拟几何编辑器集成（M2 #1062 Phase A + Phase B + Phase C）：VirtualMeshAsset/组件、主视口虚拟几何与深度/阴影统一、多组件共享缓存、资源浏览器缩略图网格与 assetId、异步 GPU 统计、序列化与回退

> 状态：**现行**。本文档记录虚拟几何资产（`VirtualMeshAsset`）与场景组件（`VirtualMeshRenderer`）的纯数据声明、编辑器面板（`VirtualMeshView`）与预览控制器、导入/导出/校验 CLI、场景保存/加载往返、回退语义，以及 **Phase B** 交付（主视口虚拟几何渲染、项目导入 UI、检查器专属控件、宿主 Range 206）与 **Phase C** 交付：主视口 overlay 与主场景共享深度/场景光照/阴影/后处理统一、多组件共享资产实例缓存（共享几何/GPU 缓冲/纹理缓存 + 引用计数）、资源浏览器完整缩略图网格/列表/右键导入/`assetId` 间接引用（保存/重载/缺失回退）、主视口异步 GPU 统计回读与 HUD、预览设备统一（共享 `EditorView.waitForWebGPU`）、对应单测/headless 验收/截图证据。**#1062 保持 OPEN；AC-1 部分达成/未闭合**（场景阴影图完全共享/多光源/IBL #1061C、流式 VGC1 跨运行时 GPU 页池/DAG 驻留 #1059C、`timestamp-query`/`gpuTimeMs`、大资产/跨 GPU/Android/几何缩略图离屏缓存 #1063/#1064/#1061C 等剩余项见 §6.5/§7），AC-2/AC-3 在最小闭环/门禁范围内满足（门禁数值以 CI run `50012786229` 为准）。仓库不提交截图/日志/大资产（AGENTS.md §18.2）；小型确定性资产沿用已入库的 `packages/feng3d/examples/resources/virtual-mesh/citadel_128.vgm` 与 `packages/virtual-mesh/test/fixtures/cube.vgm`。

- 关联 issue：[feng3d-labs/feng3d#1062](https://github.com/feng3d-labs/feng3d/issues/1062)（M2 milestone #11；Phase A 已合并 `10540d081`，Phase B 已合并 `9dbfe57f`；本批为 **Phase C 编辑器侧补全**，合并后 #1062 仍保持 OPEN，剩余项与 #1063/#1064/#1065 分工见 §7/§9）
- 分支：`feat/virtual-mesh-m2p3-editor`（base `origin/master = 8aa96d820`）
- 依赖前置（均已合入 master）：`@feng3d/virtual-mesh` 运行时（#1055）、VGC1 编解码（#1060 Phase A）、流式加载（#1059 Phase A）、Hi-Z/Visibility Buffer（#1061 Phase A）、单元测试基线（#1065 Phase A/Phase B）、编辑器 Phase A（#1062 Phase A）
- 代码落点（Phase A 沿用 + Phase B 新增）：
  - `packages/virtual-mesh/src/data/VirtualMeshAsset.ts`：`VirtualMeshAsset` 纯数据、校验、格式/相对路径解析；Phase B 新增可选 `thumbnail`（相对路径或 data URL）；
  - `packages/virtual-mesh/src/data/VirtualMeshComponent.ts`：`VirtualMeshRenderer` 纯数据组件 + Logic 工厂（复用 `RenderableLogic` 回退网格）+ `createVirtualMeshSceneFromRenderer`；Phase B 新增 `setVirtualMeshFallbackSuppressed` / `isVirtualMeshFallbackSuppressed`、`setVirtualMeshRendererRuntimeBounds` / `getVirtualMeshRendererRuntimeBounds`（主视口接管时隐藏回退网格并注入真实资产 AABB，`enabled=false` 仍可见回退网格）；
  - `packages/virtual-mesh/src/logic/VirtualMeshRuntime.ts`：Phase B 新增 `overlay` 选项（颜色附件 `loadOp:'load'` 叠加到已有画面）、`dispose` 幂等并从 view 登记表移除；Phase C 新增 `overlayDepth`（与主场景共享深度附件，overlay shade/fullscreen 以 `depthLoadOp:'load'` 复用并写回深度、遮挡剔除路径写深度形成跨组件遮挡）、`sharedAssetCache`/`sharedAssetKey`（共享资产实例缓存租约）、`setLighting`（场景光照/阴影/后处理动态同步）、`getSharedAssetInfo`，`renderUniforms.lightDir` 跟随 `lighting.lightDirection`（缺省仍为 `(0,1,0)`）；
  - `packages/virtual-mesh/src/logic/shared-asset-cache.ts`（Phase C 新增）：共享虚拟几何资产实例缓存（同缓存键并发加载去重、`parsed/geometry/baseline/stats` 复用、引用计数、`loads/hits/misses/uniqueGeometryBytes/savedGeometryBytes` 统计、失败重试、lazy-init 无模块级副作用）；
  - `packages/feng3d/src/core/View.ts`：`ViewLogic.depthTexture` 只读暴露主 pass 深度纹理（`depth24plus-stencil8`），供叠加渲染共享场景深度；
  - `packages/editor/src/assets/VirtualMeshAssetFile.ts`：编辑器资源类（`ObjectAsset` 子类，资源文件后缀 `.virtualmesh.json`）；
  - `packages/editor/src/assets/virtualMeshProject.ts`：Phase B 项目导入（浏览器侧写入 `Assets/virtual-mesh` 资产 + 描述 + 确定性 SVG 缩略图）、项目资产清单、引用解析（相对路径/`Assets/`/描述文件）、缩略图读取/占位生成；
  - `packages/editor/src/feng3d/virtualMeshViewport.ts`：Phase B 主视口虚拟几何控制器（扫描场景树、按组件独立运行时 + 辅助 `View`、等价相机 `W' = M^-1 × C`、多组件/增删/禁用/参数实时与重建、回退、快照接口、等待与释放）；Phase C 新增共享主场景深度、场景光照/阴影同步（`setLighting`）、默认共享 PBR 材质、共享资产缓存键/统计、`assetId` 间接引用解析与回退警告、异步节流 GPU 统计回读、条目独立 `passCount` 与 CPU 帧时 `frameMs`；
  - `packages/editor/src/feng3d/virtualMeshSceneLighting.ts`（Phase C 新增）：场景方向光/环境色/阴影提取、世界光方向→组件局部空间变换、默认共享 PBR 材质（4 通道 1×1 纹理缓存）；
  - `packages/editor/src/feng3d/editorWebGPU.ts`（Phase C 新增）：编辑器 WebGPU 统一初始化（能力检测/失败原因/设备销毁），主视口与预览共用；
  - `packages/editor/src/feng3d/EditorView.ts`：Phase B 渲染/截帧组合提交（主 View pass + 虚拟几何 overlay pass 单 Submit）、`virtualMeshViewport`、`getVirtualMeshViewportSnapshot`、`waitForVirtualMeshComponent`、`dispose`；Phase C 传递主场景共享深度附件、`assetId` 解析器（`ReadRS.rs` + `.meta` 回退）、`waitForWebGPU()`/`webgpuError`；
  - `packages/editor/src/feng3d/virtualMeshPreviewScene.ts` / `virtualMeshPreview.ts`：预览纯数据视图与预览控制器（Phase A 沿用）；Phase C 设备统一：`ensureWebGPU` 优先 `EditorView.waitForWebGPU(5000)` 复用共享设备（`deviceSource='editor'`），无主视口/失败才自建（`'own'`，仅 dispose 销毁自建），初始化走 `initEditorWebGPU`；
  - `packages/editor/src/vue-app/views/virtualMeshBrowser.ts` + `ProjectView.vue`（Phase C）：资源浏览器虚拟几何缩略图网格/列表模式、项目资产缩略图卡片（assetId/元数据/SVG 缩略图）、右键菜单导入/刷新/复制 assetId、隐藏文件输入 + 工具栏「导入虚拟几何」；
  - `packages/editor/src/ui/assets/virtualMeshImport.ts` + `EditorAsset.ts`（Phase C）：资源浏览器批量导入（`importVirtualMeshFilesToProject`，逐文件错误隔离）、导入后把 `.virtualmesh.json` 登记为 `VirtualMeshAssetFile`（写 `.meta` 持久化 assetId）并刷新资源树；
  - `packages/editor/src/vue-app/views/VirtualMeshView.{vue,ts}`：面板视图与组合式逻辑（`window.__vmEditor` 自动化接口）；Phase B 增加缩略图/宿主状态/项目资产清单/导入到项目/引用解析/主视口状态区块与调试 API；
  - `packages/editor/src/vue-app/objectview/oav/{OAVVirtualMeshAsset.vue,useOAVVirtualMeshAsset.ts}`：检查器专属资产控件（URL/项目资产选择/缩略图/引用解析/应用/刷新）；
  - `packages/editor/src/configs/objectViewSchema.ts` + `scripts/gen-objectview-schema.mjs` + `generated/dataTypeSchema.ts`：`VirtualMeshRenderer`/`VirtualMeshAsset` 检查器分组与字段配置；schema 生成器纳入 `packages/virtual-mesh/src`（128 类 / 790 字段）；
  - `packages/editor/bin/host/{staticServer.mjs,httpFiles.mjs}` + `serve.mjs`：宿主 `/virtual-mesh/*` 映射项目 `Assets/virtual-mesh`（优先）与构建产物、清单合并、HTTP Range 206（含 `?r=`、416、HEAD），普通静态文件同 Range；
  - `packages/editor/src/vue-app/views/SceneView.vue`：卸载时调用 `EditorView.dispose`（释放主视口虚拟几何运行时/渲染循环）；拾取集合纳入 `VirtualMeshRenderer`（真实资产包围盒）；
  - `packages/editor/src/plugins/builtinPanels.ts`：`VIRTUAL_MESH_PLUGIN`（面板 id `virtualMesh`，落位 `bottom` order 3，选中 `VirtualMeshRenderer` 自动打开）；
  - `packages/editor/vite.config.js`：`virtualMeshAssetsPlugin`（dev/preview `/virtual-mesh/*` 静态 + HTTP Range 206 + 按需 `.vgc` 编码；`manifest.json`；build 只打包 ≤8 MiB 的入库小资产）；
  - `tools/vgm-offline/virtual-mesh-import.mjs`：导入 / 导出 / 校验 CLI（调用既有 `vgc-codec.mjs` 打包）；
  - `scripts/virtual-mesh-editor-verify.mjs`：Phase A headless 验收脚本；`scripts/virtual-mesh-editor-phaseb-verify.mjs`：Phase B headless 验收脚本（宿主 Range + 主视口/变换/多组件/拾取/检查器/导入/生命周期/诊断）；`scripts/virtual-mesh-editor-phasec-verify.mjs`：Phase C headless 验收脚本（共享深度/光照/阴影、共享资产缓存与引用计数、异步 GPU 统计、资源浏览器缩略图网格/右键导入、assetId 间接引用、预览设备统一、诊断）。

## 1. 目标、范围与非目标

**目标**：让虚拟几何资产与组件进入 feng3d/editor 工作流——资产可导入/引用/校验、组件可挂载并在场景中保存/加载、面板可预览与调参并显示簇/LOD/显存/流式状态、关闭虚拟几何或无 WebGPU 时有明确回退且不破坏既有编辑器功能与门禁。

**范围（Phase A 最小闭环，已完成并合并 `10540d081`）**：
1. `VirtualMeshAsset` 纯数据资产声明（引用 `.vgm`/`.vgc`、相对路径、导入元数据、校验）+ `VirtualMeshRenderer` 场景组件（streaming/预算/workers/feedback、errorThresholdPx、modelScale、debugMode、mode、4 个剔除/调试开关、materialCount、enabled + 回退网格 `geometry`/`material`）。
2. 纯数据序列化/反序列化往返与场景保存/加载（含资产相对路径引用与回退几何/材质）；编辑器资源类 `VirtualMeshAssetFile`（`AssetType.virtualMesh`，`.virtualmesh.json`）。
3. 导入/导出/校验 CLI：`.vgm`/`.vgc` 源 → 资产目录 + `VirtualMeshAsset` 描述（可 `--pack` 生成 VGC1 `.vgc`）；`--export` 复制/重写描述；`--verify` 校验描述 + 文件大小/sha256/头计数。
4. 编辑器面板：加载 `.vgm`/`.vgc` 或本地文件预览、可用资产清单、簇/LOD/页/GPU 选中与剔除/显存/流式/诊断显示、参数与调试视图实时生效、视角预设/轨道操作、挂载/更新 `VirtualMeshRenderer` 组件、选中组件自动同步。
5. 回退：`enabled=false` → 现有网格渲染视图（`MeshRenderer` + ForwardRenderer）；资产/运行时失败 → 回退网格并记录原因；无 WebGPU → 明确提示、不崩溃；面板预览不干扰编辑器主视口（复用编辑器共享设备或自建设备，独立 `View`）。
6. 测试/文档/证据：单元测试（资产/组件/往返/路径/面板接线/预览纯函数）、headless 验收脚本 51 项、截图与数据记录。

**范围（Phase B 本批新增）**：
1. **主视口虚拟几何渲染集成（核心）**：`virtualMeshViewport.ts` 每帧扫描场景树中的 `VirtualMeshRenderer`，为每个组件创建独立运行时 + 辅助 `View`（显式 `passes = ['VirtualMeshCull','VirtualMeshShade']`，`overlay: true` 不清屏叠加），由 `EditorView` 把各组件 pass 追加到主 View 的同一 Submit（`render()` 与 `captureFrame()` 共用组合逻辑）；等价相机 `W' = M_component^-1 × W_camera` 支持组件位置/旋转/缩放（含父子变换）；多组件并存、组件增删/`enabled` 开关/节点 `activeSelf`/资产切换/参数实时与重建；运行时成功接管时抑制回退网格，失败/禁用/无 WebGPU 时恢复回退网格；把资产真实 AABB 注入组件 `selfLocalBounds`/`selfWorldBounds`，供 `SceneView` 包围盒拾取与 `EditorView.focusOn`/`camera.focus` 使用。
2. **项目资源导入 UI / 引用解析 / 缩略图（最小可用）**：面板「导入到项目」把本地 `.vgm`/`.vgc` 写入宿主项目 `Assets/virtual-mesh/`（源资产 + `.virtualmesh.json` 描述含头元数据/sha256 + 确定性 `<name>.virtualmesh.thumb.svg`），刷新项目资产列表与资源树（`invalidateAssettree`）；`virtualMeshProject.ts` 解析 `virtual-mesh/<name>`、`Assets/virtual-mesh/<name>`、相对场景 `../Assets/...`、`.virtualmesh.json` 描述引用；面板/检查器显示缩略图（项目 SVG 或按元数据生成的确定性占位图）；宿主静态服务把 `/virtual-mesh/*` 映射到项目 `Assets/virtual-mesh`（优先）并合并清单 + HTTP Range 206。
3. **检查器专属控件/面板深化**：`OBJECT_VIEW_CONFIG.VirtualMeshRenderer` 专属分组（虚拟几何资产/虚拟几何渲染/剔除与调试/流式加载/行为）+ `OAVVirtualMeshAsset` 控件（资产 URL、项目资产/内置清单选择、缩略图、引用解析、应用/刷新）；面板新增缩略图、宿主/项目资产清单、引用解析显示、主视口虚拟几何状态区块（组件/状态/资产/簇/LOD/显存/流式 pass）与调试 API；参数（streaming/预算/worker/feedback/occlusionCulling/visibilityBuffer/debugMode 等）实时或重建生效并随保存/加载保持。
4. **宿主 / 设备生命周期 / Range**：`EditorView.dispose()` 在场景视图卸载时释放主视口运行时与控制器的帧循环；`createVirtualMeshRuntime` 的 `dispose` 幂等并移除 view 登记；连续 `editor.reloadScene` 不重复初始化；宿主静态服务实现 `/virtual-mesh/*` Range 206、`?r=`、416、HEAD 与普通静态文件 Range；GitHub Pages 对 `preview/editor/virtual-mesh/*` 实测支持 Range 206（见 §6.3），不支持时仍保留整包回退。
5. **测试/文档/证据/交付**：新增组件侧/主视口控制器/项目资源/面板 Phase B/检查器配置/专属控件/宿主 Range 单元测试与 headless Phase B 验收脚本（57 项，见 §6）；截图、report.json、run.log 仅存 `tmp/` 并按 AGENTS.md §18.3 记录/上传 `pr-screenshots`；更新本文与必要文档索引。

**非目标（留 Phase C / 其他 issue）**：
- 主视口虚拟几何与现有场景网格/地面网格的**深度合成**（当前 overlay 使用运行时自有 `depth32float`，只做本运行时内部遮挡；多个虚拟几何组件之间也不互相深度遮挡）；与 `ShadowRenderer`/后处理/天空盒的完整统一（#1061/#1063）。
- 多组件共享资产页池/实例缓存（当前每组件独立运行时/解码上传）；大资产（`citadel_1024.vgm` 等）入库/浏览器实测与性能基准（#1063）。
- 资源浏览器完整缩略图网格/右键导入菜单/`assetId` 间接引用（当前为面板/检查器导入选择 + 资源树文件可见 + 相对引用解析）；面板持久化布局。
- 预览控制器自建设备与主视口设备统一（仅主视口控制器完全复用编辑器中；面板预览仍保留 Phase A 的自建回退逻辑）。
- npm 发布与站点文档收口（#1064）；真实 Android/移动端（#1061/#1063）；完整边缘单测清单（#1065 Phase B/C）。

## 2. 数据模型（纯数据声明）

### 2.1 `VirtualMeshAsset`（`packages/virtual-mesh/src/data/VirtualMeshAsset.ts`）

| 字段 | 类型 | 说明 |
|---|---|---|
| `__type__` | `'VirtualMeshAsset'` | 类型字面量 |
| `assetUrl` | `string` | `.vgm` / `.vgc` 地址：相对路径（相对场景/资产所在目录或页面 base）或同源 http(s)/blob URL |
| `format` | `'auto' \| 'vgm' \| 'vgc'` | 缺省 `auto`：按 URL 后缀嗅探（运行时再按魔数嗅探） |
| `name` | `string?` | 展示名（缺省取 URL 文件名） |
| `sourceBytes` / `sha256` | `number?` / `string?` | 所引用资产文件大小与 SHA-256（导入脚本写入） |
| `sourceTriangles` / `totalClusters` / `totalPages` / `totalGroups` / `maxLodLevel` | `number?` | 导入时缓存的 `.vgm`/VGC1 头元数据（面板/资源浏览器免加载展示） |
| `thumbnail` | `string?` | Phase B：缩略图引用（相对描述文件目录路径如 `<name>.virtualmesh.thumb.svg` 或 `data:` URL；缺失时按元数据生成确定性占位图） |
| `assetId` | `string?` | 编辑器资源系统动态附加 |

辅助函数：`createVirtualMeshAsset`（补默认）、`validateVirtualMeshAsset`（数据层校验：URL 非空/无空字符、format 合法、数值为非负整数、sha256 为 64 位小写十六进制）、`isVirtualMeshAsset`、`detectVirtualMeshAssetFormat`、`resolveVirtualMeshAssetFormat`、`normalizeVirtualMeshAssetPath`、`resolveVirtualMeshAssetUrl(assetUrl, baseUrl?)`（相对场景/资源文件目录或页面 URL 解析，支持 `../` 归一化）、`getVirtualMeshAssetDisplayName`、`virtualMeshAssetFileName` / `VIRTUAL_MESH_ASSET_FILE_SUFFIX = '.virtualmesh.json'`。

### 2.2 `VirtualMeshRenderer`（`packages/virtual-mesh/src/data/VirtualMeshComponent.ts`）

继承 `Renderable`，因此拥有 `geometry` / `material`（**回退网格**）、`castShadows` / `receiveShadows` 等字段；虚拟几何参数全部可选、由 Logic 工厂补默认（AGENTS.md §11.5）：

| 字段 | 默认 | 说明 |
|---|---|---|
| `__type__` | `'VirtualMeshRenderer'` | 类型字面量 |
| `asset` | 空 `VirtualMeshAsset` | 虚拟几何资产（内联描述，含相对 `assetUrl` 与可选元数据） |
| `enabled` | `true` | 虚拟几何总开关；`false` → 关闭并走回退网格渲染 |
| `errorThresholdPx` | `1.0` | 屏幕误差阈值（像素） |
| `modelScale` | `1` | 模型缩放 |
| `debugMode` | `'shaded'` | 调试视图（10 种：`shaded/cluster/lod/wireframe/normal/cavity/occlusion/hiz/visbuffer/tiles`） |
| `mode` | `'virtual'` | `virtual` 虚拟几何 / `static` 静态基线 |
| `frustumCulling` / `backfaceCulling` | `true` / `true` | 视锥 / 法线锥背面剔除 |
| `occlusionCulling` | `true` | Hi-Z 两阶段遮挡剔除（#1061 Phase A） |
| `visibilityBuffer` | `false` | Visibility Buffer + 8×8 tile 延迟解析（#1061 Phase A） |
| `materialCount` | `1` | 延迟材质解析材质槽数（Phase A 占位） |
| `streaming` | `false` | 流式加载（VGC1 `.vgc` 走 HTTP Range 206 + Worker + 页池） |
| `memoryBudgetMB` | `8` | 页池显存预算（MB） |
| `workerCount` | 省略（自动） | Worker 解码池大小（0 = 主线程） |
| `feedbackMode` | `'gpu'` | feedback 驱动（`gpu` / `cpu`） |
| `geometry` / `material` | `CubeGeometry` / `StandardMaterial`（蓝灰） | 回退网格几何/材质；**显式写入组件数据**：关闭虚拟几何时走现有 `MeshRenderer`/ForwardRenderer 渲染链，同时满足引擎阴影收集对 `renderable.material` 的读取假设 |

映射与注册：
- `createVirtualMeshSceneFromRenderer(renderer, revision?)`：组件字段 → `VirtualMeshScene` 纯数据（与 `VirtualMeshScene.ts` 字段一一对应），面板/运行时共用；
- `virtualMeshRendererLogic(data)`：工厂函数，复用 `createRenderableLogicBase(data)`（回退网格渲染），额外暴露 `asset`、`virtualMeshScene`（computed，响应式写入自动更新）、`virtualMeshEnabled`、`fallbackActive`；
- 模块顶层 `registerLogic('VirtualMeshRenderer', virtualMeshRendererLogic)` + `registerComponentType('VirtualMeshRenderer', { baseTypes: ['Renderable'] })`（对齐 `CanvasRenderer` 等上层扩展组件模式，导入 `@feng3d/virtual-mesh` 即注册）。
- **Phase B 运行时附加点（引擎组件层不依赖编辑器）**：
  - `setVirtualMeshFallbackSuppressed(renderer, suppressed)` / `isVirtualMeshFallbackSuppressed(renderer)`：主视口虚拟几何运行时成功接管时抑制回退网格；`enabled=false` 语义是「关闭虚拟几何走回退网格」，因此回退网格可见性只按节点 `activeSelf` 与抑制状态判定（不会把回退网格一并隐藏）；状态经 lazy-init 响应式版本号驱动 computed 失效；
  - `setVirtualMeshRendererRuntimeBounds(renderer, bounds|null)` / `getVirtualMeshRendererRuntimeBounds(renderer)`：注入资产真实 AABB（局部空间、按 `modelScale` 缩放），`selfLocalBounds`/`selfWorldBounds`、`SceneView.pickNearestObject` 包围盒拾取与 `EditorView.focusOn`/`camera.focus` 使用真实包围盒；
  - `VirtualMeshRuntime` 的 `CreateVirtualMeshRuntimeOptions.overlay`：`true` 时颜色附件 `loadOp:'load'`（不清屏）以叠加到编辑器主视口；`false` 缺省仍是替换语义（示例/预览行为不变）。

### 2.3 序列化与场景保存/加载

- 组件与资产均为**纯数据字面量**：`serialization.serialize` 产出 `{ "__type__": "VirtualMeshRenderer", "asset": { "__type__": "VirtualMeshAsset", ... }, geometry, material, ... }`，`serialization.deserialize` 原样读回；
- 编辑器 `scene.save` 写 `scenes/default.scene.json`（纯数据），`editor.reloadScene` / 启动加载 `EditorAsset.readScene` 走纯数据分支；选中对象含 `VirtualMeshRenderer` 时面板按 `openOnSelectionComponent` 自动打开并同步参数；
- 资源类 `VirtualMeshAssetFile`（`ObjectAsset` 子类，`AssetType.virtualMesh`，后缀 `.virtualmesh.json`）读写纯数据 `VirtualMeshAsset`（编辑器资源菜单「创建 → 虚拟几何资产」可新建描述）；显式注册入口 `registerVirtualMeshAssetType()` 在 `src/vue-app/main.ts` 调用（对齐编辑器 R2 零模块级副作用）。

### 2.4 路径约定

| 场景 | 约定 |
|---|---|
| 资源描述文件 | `<目录>/<name>.virtualmesh.json`（后缀类型标记，AGENTS.md §14） |
| 项目内源资产 | `Assets/virtual-mesh/<name>.vgm`（源）与可选 `<name>.vgc`（流式分片容器） |
| 运行期 URL（`VirtualMeshAsset.assetUrl`） | `virtual-mesh/<name>.vgm` 或 `virtual-mesh/<name>.vgc`（相对编辑器/示例页 base；`<base>/virtual-mesh/...`，子路径部署同样有效） |
| 相对场景/资源路径 | `resolveVirtualMeshAssetUrl('../virtual-mesh/hero.vgc', 'Assets/scenes/hero.scene.json')` → `Assets/virtual-mesh/hero.vgc` |
| 编辑器 dev/preview/build 服务 | `/virtual-mesh/*` 静态 + HTTP Range 206（`Range` 头或 `?r=start-end`）+ 按需 `.vgc` 编码；`/virtual-mesh/manifest.json` 列出可用 `.vgm`；构建产物只拷贝 ≤8 MiB 的入库小资产（当前仅 `citadel_128.vgm` 及其生成的 `.vgc`、`manifest.json`） |
| 编辑器 Node 宿主（Phase B） | `/virtual-mesh/*` 优先映射打开项目的 `Assets/virtual-mesh/<file>`，否则回落构建产物 `public/virtual-mesh/<file>`；HTTP Range 206（`Range` 头 / `?r=start-end` / HEAD / 416）对虚拟几何资产与其它静态文件均生效（HTML 仍整页注入入口图）；`/virtual-mesh/manifest.json` 动态合并项目 `.vgm/.vgc` 与构建清单；虚拟几何路径缺失返回 404（不回落 `index.html`） |
| 项目导入描述（Phase B） | 描述仍写运行期相对 URL `virtual-mesh/<file>`（`<name>.virtualmesh.json` 位于 `Assets/virtual-mesh/`，`thumbnail` 为相对描述目录的 `<name>.virtualmesh.thumb.svg`；`assetUrl` 也可写 `Assets/virtual-mesh/...` 或相对场景 `../Assets/virtual-mesh/...`，运行时由 `resolveVirtualMeshRuntimeReference` 归一为 `virtual-mesh/<file>`） |

## 3. 导入 / 导出 / 校验流程

CLI：`tools/vgm-offline/virtual-mesh-import.mjs`（feng3d 原创，MIT；调用既有 `encodeVgc1` / `verifyVgc1Structure`）。

```bash
# 1) 生成/取得源资产（大资产不入库；离线构建需 WSL/Linux，见 docs/virtual-mesh-offline-pipeline.md）
#    bash tools/vgm-offline/build-asset.sh --preset citadel --res 128 --out out/citadel_128.vgm

# 2) 导入到项目资产目录：复制 .vgm、按需打包 .vgc、生成 <name>.virtualmesh.json
node tools/vgm-offline/virtual-mesh-import.mjs \
  --src packages/feng3d/examples/resources/virtual-mesh/citadel_128.vgm \
  --out-dir Assets/virtual-mesh --pack --json

# 3) 校验描述与资产文件（大小 / sha256 / 格式 / 头计数一致）
node tools/vgm-offline/virtual-mesh-import.mjs --verify Assets/virtual-mesh/citadel_128.virtualmesh.json --base-dir Assets/virtual-mesh --json

# 4) 导出（复制资产 + 规范化为 virtual-mesh/<file> 引用，用于交付/迁移）
node tools/vgm-offline/virtual-mesh-import.mjs --export Assets/virtual-mesh/citadel_128.virtualmesh.json \
  --out-dir tmp/vm-export --base-dir Assets/virtual-mesh --json
```

- 导入输出（`citadel_128.vgm` 实测）：`citadel_128.vgm` 2,470,327 B / `citadel_128.vgc` 1,265,377 B；描述含 `sourceTriangles=196608, totalClusters=3520, totalPages=200, totalGroups=405, maxLodLevel=9`，`sha256` 为**被引用目标文件**（`--pack` 时即 `.vgc`）的 sha256，`--verify` 保持一致；未 `--pack` 时目标为 `.vgm`（`assetUrl: virtual-mesh/<name>.vgm`、`format: 'vgm'`）。
- 源 `.vgm` 与 `.vgc` 同时保留在输出目录；`--asset-url` 可覆盖描述中的运行期 URL；`--name` 可指定资产名（非法字符拒绝）。
- 资产描述可被编辑器识别（`AssetType.virtualMesh` / `VirtualMeshAssetFile`）；在面板里可直接输入 `virtual-mesh/<name>.vgm|vgc` 或选择本地文件预览。

### 3.1 浏览器侧项目导入（Phase B：面板「导入到项目」）

宿主方式打开项目后，面板的本地文件选择会保存待导入字节，点「导入到项目」调用 `importVirtualMeshToProject(fileName, bytes)`：

1. 校验扩展名（仅 `.vgm`/`.vgc`）与头 magic（`parseVgmHeader` / `parseVgcBootstrapHeader`），解析源三角形/簇/页/组/最大 LOD 元数据并计算 SHA-256（SubtleCrypto 不可用时省略）；
2. 写入项目 `Assets/virtual-mesh/<name>.<ext>`（源资产）；
3. 生成确定性 SVG 缩略图 `<name>.virtualmesh.thumb.svg`（同输入同输出，可复现）并写入；
4. 写入 `<name>.virtualmesh.json` 描述（`assetUrl: 'virtual-mesh/<name>.<ext>'`、元数据、`sha256`、`thumbnail`），刷新面板项目资产列表/缩略图、`invalidateAssettree()` 让资源树可见新文件，并把面板/预览切到该资产；
5. 无宿主（dev 纯前端 / 静态 Pages 只读预览）时如实提示「未连接宿主项目」，不写本地副本；写入项目仍可走 CLI（§3）。

引用解析（`virtualMeshProject.ts`）：`resolveVirtualMeshRuntimeReference(assetUrl, baseDir?)` 支持外部 URL 原样、`virtual-mesh/<file>`、`Assets/virtual-mesh/<file>`、相对场景/描述目录的 `../Assets/virtual-mesh/<file>`，以及指向 `.virtualmesh.json` 的描述引用（宿主可读时读取描述再解析其 `assetUrl`）；无法映射时回退页面相对地址。缩略图优先读取描述引用的 SVG（`data:` URL 原样），缺失/无宿主时由 `createVirtualMeshThumbnailSvg` 生成确定性占位图（160×120，含资产名/格式/三角形/簇数）。

## 4. 编辑器面板与预览

### 4.1 打开与操作步骤

1. 启动编辑器：
   - 宿主方式（可保存/加载场景，推荐验收）：先 `npm run build --workspace feng3d-editor`，再 `node packages/editor/bin/serve.mjs --port 3000 --new tmp/vm-editor-project`（或 `--project <已有项目>`），浏览器打开 `http://127.0.0.1:3000/`；
   - dev 方式（流式 Range 206 生效）：`npm run dev --workspace feng3d-editor -- --port 3130`，打开 `http://127.0.0.1:3130/`；
   - 只读静态预览（合并后）：`https://feng3d-labs.github.io/feng3d/preview/editor/`（无 Node 宿主：不保存/加载项目场景，只读默认场景 + 面板内存操作）。
2. 点击右侧/底部标签「**虚拟几何**」（`panels.virtualMesh`；选中含 `VirtualMeshRenderer` 组件的对象时会自动打开）。
3. 资产：默认加载 `virtual-mesh/citadel_128.vgm`（面板打开即加载）；可修改地址后点「加载」，或从「可用资产」下拉选择（读 `virtual-mesh/manifest.json`），或用文件选择器导入本地 `.vgm`/`.vgc`（`blob:` URL 仅用于预览）；点「重载」重新创建运行时。
4. 预览：在画布上左键拖拽旋转、右键/Shift 拖拽平移、滚轮缩放；「默认视角 / 近景 / 中景 / 远景」预设视角；「自动旋转」连续出帧。
5. 调参（实时生效，无需重载）：误差阈值滑块（0.1–5 px）、缩放（0.01–100）、材质槽、调试视图（10 种）、视锥/背面/遮挡剔除、Visibility Buffer、`virtual`/`static` 渲染模式；改「虚拟几何」开关/流式开关/页池预算/Worker/Feedback 会自动重建运行时。
6. 挂载组件：点「挂载到场景」——无选中时在场景根下新建 `VirtualMesh` 对象并挂 `VirtualMeshRenderer`（带当前资产与参数，含默认回退几何/材质），并选中该对象；已选中对象/已有组件时原地更新（不重复添加，按钮变为「更新已选组件」）。
7. 保存/加载：编辑器保存场景（`scene.save`，或关闭页面前的自动写回）把组件纯数据写入 `scenes/default.scene.json`；重新打开项目或 `editor.reloadScene` 读回后，选中 `VirtualMesh` 对象，面板自动同步其资产/参数并恢复预览。
8. 回退：把「虚拟几何」开关关掉 → 面板预览切到回退网格视图（`MeshRenderer` + ForwardRenderer，画布显示回退几何立方体），状态条显示 `FALLBACK` 与原因；重新打开恢复虚拟几何；无 WebGPU 环境（可用 `?vm-nowebgpu=1` 模拟）显示 `NOWEBGPU` 与明确提示、不崩溃。

### 4.2 面板数据显示（来源）

| 区块 | 显示项 | 数据来源 |
|---|---|---|
| 资产 / 簇 / LOD | 源三角形、簇总数、组总数、最大 LOD、页总数、资产大小、加载耗时（fetch/parse/decode/unpack） | `runtime.loadStats`（`createVirtualMeshRuntime` 返回值） |
| GPU 选层与调试 | 选中簇、可见三角形、剔除率、4 桶计数、LOD 分布、遮挡（阶段一/补洞/最终）、Visibility/过绘 | `runtime.readGpuStats()`（约 320 ms 节流异步回读） |
| 显存 | 几何缓冲、页池容量/已用、设备 Buffer、设备纹理、设备总计、画质资源（Hi-Z/Visibility） | `runtime.getMemoryStats()` |
| 流式状态 | 启用状态与资产类型、预算/解码池、页池驻留/容量/淘汰/命中率、是否收敛、Range 请求数/字节、回退原因、初始化/收敛耗时 | `runtime.getStreamingStats()`（含 `pool`/`controller`/`integrity`） |
| 诊断 | 渲染帧数/总帧数、提交次数、画布尺寸、WebGPU validation error 数、最近回读错误 | 控制器帧循环 + `device` `uncapturederror` 监听 + 统计回读异常捕获 |

### 4.3 预览控制器与设备

- `createVirtualMeshPreviewController({ canvas, ... })` 为面板创建**独立预览 `View`**（`passes = ['VirtualMeshCull', 'main', 'VirtualMeshShade']`，相机 `PerspectiveCamera` + 轨道），不介入编辑器场景 `View`；
- WebGPU 设备统一（Phase C）：`ensureWebGPU` 先等待并复用当前 `EditorView.waitForWebGPU(5000)`（主视图初始化尚未完成时不再自建第二个设备，快照 `deviceSource='editor'`）；仅当无活动编辑器视图/主视图返回 null/失败时才经 `initEditorWebGPU({ powerPreference: 'high-performance' })` 自建（`deviceSource='own'`），`dispose` 只销毁自建设备且幂等；无 WebGPU/初始化失败给出可读原因（`no-webgpu` / `init-failed` 原始消息）；
- 控制器的帧循环调用 `webgpu.submit(viewLogic.submit)`（静止场景由 `Submit.version` 跳过编码）；虚拟几何参数写入响应式 `VirtualMeshScene`（`revision` 递增触发重提交）；流式/预算/Worker/Feedback/开关变化重建运行时；失败/关闭切换到回退 `View`（`createFallbackPreviewView`）；
- 自动化接口：面板挂载后暴露 `window.__vmEditor`（`ready/getSnapshot/getPanelState/loadAsset/setParams/setEnabled/setDebugMode/setView/setOrbit/requestRender/mountToScene/reload/waitForConverged/getRuntime/getWebGPU`；Phase B 增加 `refreshProjectAssets/resolveReference/importToProject/getViewportSnapshot/getThumbnailDataUrl`；Phase C 增加 `getDeviceSource`）；URL 参数：`?vmAsset=<url>` 指定初始资产、`?vm-nowebgpu=1` 模拟无 WebGPU。

### 4.4 主视口虚拟几何集成（Phase B，`virtualMeshViewport.ts` + `EditorView`）

- **控制器**：`EditorView` 懒创建 `createVirtualMeshViewportController({ canvas, getMainCamera, getScene, resolveAssetUrl })`；`render()`/`captureFrame()` 先求值主 View `submit`，再收集各组件 pass，追加到同一个组合 `Submit`（单命令编码器内主 pass → 虚拟几何 pass），`WebGPU.submit` 按主提交版本号按需呈现；无 `VirtualMeshRenderer` 时追加列表为空、主视口行为与 Phase A 一致。
- **每组件运行时 + 辅助 `View`**：每帧遍历场景树（`getComponentsInChildren('VirtualMeshRenderer', true)`），按组件创建辅助 `View`（同一主画布、`passes = ['VirtualMeshCull','VirtualMeshShade']`、根下等价相机）并 `createVirtualMeshRuntime({ overlay: true, buildBaseline: false, streaming? })`；运行时以 `overlay: true` 的 `loadOp:'load'` 叠加到主画布，不清屏；多组件各自独立运行时/辅助 View，互不覆盖登记（运行时 WeakMap 以 `View` 为键）。
- **视口 camera 与变换**：不修改运行时着色器，使用等价相机世界矩阵 `W' = M_component^-1 × W_camera`（`mat4Invert` + `mat4Append` + `mat4GetPosition/GetRotation/GetScale`），把主相机、fov/near/far 同步到辅助相机并每帧按组件世界矩阵更新；等价于运行时既有 `viewProj` 直接作用在组件局部空间，因此视锥/背面/Hi-Z 两阶段/Visibility Buffer 的相机空间计算保持自洽。组件位置/旋转/缩放变化下一帧即反映到主视口画面（静止时不重复写响应式）。
- **增删/启用禁用/参数**：组件出现→异步解析引用并加载；`enabled=false`/节点 `activeSelf=false`/不在场景/无主相机→释放运行时并恢复回退网格；资产引用/`streaming`/`memoryBudgetMB`/`workerCount`/`feedbackMode` 变化触发重建；其余参数（阈值/缩放/调试视图/模式/剔除/VisBuffer/材质槽）实时写入响应式 `VirtualMeshScene` 并递增 `revision`。
- **回退**：运行时失败/资产解析失败/无 WebGPU/禁用时调用 `setVirtualMeshFallbackSuppressed(component,false)` 并把错误写入快照 `entries[].error`/`lastError`（失败后同一重建键不自动重试，等待组件变化）；成功接管时抑制回退网格并注入真实 AABB（`loadStats.aabbMin/aabbMax × modelScale`）。
- **拾取/高亮最小实现**：`SceneView.pickNearestObject` 纳入 `VirtualMeshRenderer` 并用组件 `logic.selfWorldBounds`（真实资产 AABB），点击主视口可选中场景对象并驱动面板/检查器选中联动；`EditorView.focusOn`/`camera.focus` 同样基于真实包围盒取景。
- **生命周期**：`EditorView.dispose()` 停止渲染循环并释放控制器全部运行时/辅助视图（`SceneView` 卸载时调用）；运行时 `dispose` 幂等并清理 view 登记；连续 `editor.reloadScene` 保持每组件单实例、无重复初始化。
- **自动化接口**：`EditorView.getVirtualMeshViewportSnapshot()` / `waitForVirtualMeshComponent(component)`；面板调试 API `getViewportSnapshot()` 返回最新快照（`webgpuAvailable/active/entries[]/passCount/passTypes/lastError`，条目含 `entityName/status/assetUrl/resolvedAssetUrl/error/loadStats/memoryStats/streamingStats/modelScale/errorThresholdPx/debugMode/mode/occlusionCulling/visibilityBuffer/streaming/passCount/renderedFrames`）。

### 4.5 检查器专属控件与配置（Phase B）

- `scripts/gen-objectview-schema.mjs` 的扫描目录加入 `packages/virtual-mesh/src`（生成产物 128 类型 / 790 字段），`OBJECT_VIEW_CONFIG` 新增：
  - `VirtualMeshRenderer` 分组：`虚拟几何资产` / `虚拟几何渲染`（误差阈值/模型缩放/渲染模式/材质槽）/ `剔除与调试`（调试视图/视锥/背面/遮挡/VisBuffer）/ `流式加载`（streaming/显存预算/Worker)/`行为`（启用）；`asset` 字段覆盖为专属控件 `OAVVirtualMeshAsset`；
  - `VirtualMeshAsset` 分组：`资产引用`（assetUrl/format/name/thumbnail）/`导入元数据`（sourceBytes/sha256/三角形/簇/页/组/LOD/assetId）。
- `OAVVirtualMeshAsset`（`createOAVComponent` 注册）：显示缩略图、资产 URL 输入、项目资产/内置清单下拉、当前元数据（格式/三角形/簇/页/LOD/大小）与解析后的运行期 URL；「应用」写回组件 `asset`（经 `createWriteBridge` 通知引擎响应式），「解析引用」显示 `resolveVirtualMeshRuntimeReference` 结果，「刷新项目资产」重读 `Assets/virtual-mesh`。
- 面板深化：顶部显示缩略图、宿主状态（`Assets/virtual-mesh 可写（Range 206）`/无宿主提示）、引用解析 URL、项目资产下拉；新增「主视口虚拟几何（Phase B）」区块显示 WebGPU/追加 pass 数与每个主视口条目的名称/状态/资产/三角形/簇/LOD/显存/流式 Range/错误；调试 API 与面板状态快照同步暴露。

### 4.6 项目资产导入 UI（Phase B）

- 面板文件选择本地 `.vgm`/`.vgc` → 读取字节、解析元数据并生成确定性占位缩略图、`blob:` 预览；点「导入到项目」调用 `importVirtualMeshToProject` 写入项目（见 §3.1），成功后刷新项目资产列表与缩略图、切换面板与预览到 `virtual-mesh/<file>`、更新解析 URL 与反馈信息（描述/资产/缩略图路径与元数据）、调用 `invalidateAssettree()`；导入成功后消费待导入字节，重复点击不会重复写入。
- 项目资产下拉选择描述或原始文件 → 载入描述元数据/缩略图并预览；检查器资产控件可直接应用项目资产到场景组件，主视口控制器随后按新引用重建运行时（保存/重载后仍能按宿主路由加载）。
- 缩略图证据：面板 `data-testid="vm-thumb"`、检查器 `data-testid="oav-vm-thumb"`；`Assets/virtual-mesh/cube.virtualmesh.thumb.svg` 实测 814 B，导入描述 `cube.vgm` 源头 12 tri / 1 簇、`sha256=76d8adbb…`（439 B 夹具），宿主 `/virtual-mesh/cube.vgm` Range 206 `bytes 0-15/439`。

### 4.7 Phase C 编辑器侧补全（主视口深度/阴影统一、共享缓存、资源浏览器、异步统计、设备统一）

- **主视口 overlay 与场景深度/光照/阴影统一**：
  - `ViewLogic.depthTexture` 暴露主 pass 深度纹理（`depth24plus-stencil8`）；`EditorView` 将其作为 `overlayDepth: { view: { texture: depthTexture }, hasStencil: true }` 传给每个虚拟几何运行时；运行时 overlay shade/fullscreen pass 改用该深度视图并以 `depthLoadOp:'load'`/`depthStoreOp:'store'`（带 stencil 时补 `stencilLoadOp/StoreOp:'load'/'store'`）**永不清理场景深度**，管线改为 `depthWriteEnabled: true + depthCompare:'less'`（遮挡剔除路径同样写深度），实现与场景网格互相遮挡及多虚拟几何组件按深度正确遮挡；运行时自有 `depth32float` 仅保留给内部 Hi-Z 遮挡深度预通道与 visibility 深度。
  - 新增 `virtualMeshSceneLighting.ts`：从场景树读取启用方向光（`logic(light).direction` 为光线传播方向，取反为「表面指向光源」世界方向）、颜色/强度、方向光 `shadowType`（`No_Shadows` 关闭阴影，硬/PCF/PCF_Soft 开启）与 `Scene.ambientColor`；世界光方向经组件世界旋转逆变换到组件局部空间（等价相机位于组件局部空间），环境色映射为 PBR 半球环境光（sky=`ambientColor`、ground=0.35×）。主视口运行时统一传 `pbrMaterial: getDefaultEditorVirtualMeshMaterial()`（4 通道 1×1 纯色贴图回退，lazy 单例共享）、`lighting`、`shadows`、`postProcess: true`、`preserveBackground: true`；组件旋转/场景方向光/强度/环境色变化经 `runtime.setLighting()` 实时同步并递增 revision 重渲染（无变化不写响应式）。
- **多组件共享资产实例缓存（按资产引用复用资源）**：
  - 运行时新增 `sharedAssetCache: true` + `sharedAssetKey`（编辑器取解析后 URL），静态加载路径经 `shared-asset-cache.ts` 的租约获取同一份 `parsed/geometry/baseline/stats`（并发加载去重；同一份 typed array 经 `@feng3d/webgpu` `Buffer.getBuffer` WeakMap 复用 `WGPUBuffer`，避免重复显存/重复解码解包）；运行时 `dispose()` 释放租约，引用计数归零移除缓存条目；`getSharedAssetInfo()` 暴露 `key/reused/refCount/geometryBytes/loadMs`。
  - 实测（citadel_128，8,144,896 B 几何；绑定证据 `1062-phasec/report.json`，源码 `a0fa7b303`）：单组件 `loads=1/hits=0/loadMs=497.9 ms`；duplicate 第二组件后 `loads 仍=1/hits=1/entries=1`、第二条目 `reused=true/loadMs=0`、`savedGeometryBytes=8,144,896`（避免 ~7.77 MiB 重复几何/GPU 缓冲）；禁用第二组件引用计数 2→1；删除后回 1；禁用唯一组件缓存条目归零；重新启用 `loads+1` 重建。组件变换/场景光照/默认 PBR 材质仍按组件独立维护；流式路径暂仍按运行时独立页池（见 §7）。线上最终 head（Ready）同资产 `loadMs=341.5 ms`（见 `1062-phasec/ready-final/online-preview-final.json`）。
- **资源浏览器缩略图网格 / 右键导入 / assetId 间接引用**：
  - `ProjectView.vue` 新增网格/列表模式切换（`viewMode`）、项目虚拟几何资产缩略图网格区块（`data-testid="vm-browser-grid"`，卡片 `data-testid="vm-browser-card"` 含 `data-asset-id`/`data-descriptor`、SVG 缩略图、格式/三角形/簇/assetId 元数据）、文件列表虚拟几何文件缩略图（`virtualMeshBrowser.ts` 纯函数映射，项目条目优先，未命中按文件名生成确定性占位图）；右键菜单（网格卡片与网格空白）提供「导入虚拟几何资产 (.vgm/.vgc)...」「刷新虚拟几何资产」「复制 assetId」，工具栏提供「导入虚拟几何」按钮 + 隐藏文件输入。
  - `EditorAsset.importVirtualMeshFiles` / `virtualMeshImport.ts`：批量导入调用 `importVirtualMeshToProject` 写 `Assets/virtual-mesh/` 三件套（逐文件错误隔离），随后把 `.virtualmesh.json` 经 `VirtualMeshAssetFile` 登记进资源树（写 `.meta` 持久化 assetId）并调用 `invalidateAssettree()`；面板「导入到项目」写入确定性 assetId（`vm<fnv32><sha256 前 8 位>`，同输入同输出）。
  - `VirtualMeshAsset` 支持**仅 assetId 间接引用**（`assetUrl` 可空但两者皆空仍非法，`assetId` 非字符串非法）；`virtualMeshProject.ts` 新增 `resolveVirtualMeshAssetId`（优先注入的编辑器 `ReadRS.rs.getAssetById`，否则宿主扫描 `Assets/virtual-mesh/*.virtualmesh.json` 的 `.meta.guid` 与描述内 `assetId`，重命名跟随 `.meta`；原始 `.vgm/.vgc` 也支持 `.meta`）与 `resolveVirtualMeshAssetReference`（assetId 命中取描述 `assetUrl`+元数据并合并；缺失回退 `assetUrl` 并 `warning`/`fallbackToUrl=true`；两者皆无 → `resolvedVia='missing'`/`runtimeUrl=''`）；`resolveVirtualMeshRuntimeReference` 支持 `assetId:<id>` 令牌（先于外部 URL 协议判定，缺失抛出可读错误）。主视口控制器新增 `resolveAssetReference`（缺省兼容 `resolveAssetUrl`），条目快照新增 `assetId/resolvedVia/resolutionWarning`；缺失资源回退现有网格并记录 `status='error'`/`error`；`VirtualMeshView`/`useOAVVirtualMeshAsset` 的项目条目匹配与解析也支持 assetId。
- **主视口异步 GPU 统计回读与 HUD**：
  - 控制器在每帧收集 pass 后按 `gpuStatsIntervalMs`（默认 500 ms，首次立即）异步调用 `runtime.readGpuStats()`（`statsBusy` 防重入、代次校验丢弃过期结果、失败记录但不崩溃、完成后释放 busy），快照条目新增 `gpuStats/gpuStatsAt/gpuStatsPending`、`gpuTimeMs`（运行时 timestamp 可用时）、`frameMs`（主循环帧间隔 EMA）、独立 `passCount`（修正 Phase B 全局 lastPassCount 问题）；快照新增 `sharedAssetCache/sceneLighting/sharedTextureCount/gpuStatsReadbacks`。面板「主视口虚拟几何（Phase C）」区块展示共享缓存、场景阴影/共享纹理、异步回读簇/三角/剔除率/LOD/阴影/三角剔除、帧时与 GPU 时间、共享资产引用计数、阴影/深度状态与解析警告。
- **预览设备统一**：见 §4.3；`initEditorWebGPU` 统一能力检测/初始化/失败原因与无效设备销毁；预览 `deviceSource` 暴露于快照与调试 API。
- Phase C 单测与 headless 证据见 §6；其余剩余项（流式共享 GPU 页池、GPU timestamp 特性请求、大资产/Android 等）见 §7。

## 5. 回退语义

| 条件 | 预览行为 | 场景组件/主视口行为 |
|---|---|---|
| `enabled=false`（面板/组件关闭虚拟几何） | 释放虚拟几何运行时，切换到现有 `MeshRenderer` + ForwardRenderer 回退视图（默认回退几何/材质或组件上的回退几何/材质），状态 `fallback` + 原因 `虚拟几何已关闭（enabled=false）` | 主视口释放该组件虚拟几何运行时、解除回退网格抑制；组件仍以回退 `geometry`/`material` 走现有网格渲染（Phase B 修正：`enabled=false` 不再连带隐藏回退网格） |
| 资产缺失/损坏/运行时初始化异常 | `createVirtualMeshRuntime` 抛错被捕获 → 回退网格视图并记录 `fallbackReason`，不产生未捕获异常 | 主视口条目 `status='error'`/`lastError` 记录原因并恢复回退网格；同一重建键不自动重试，组件变化后重试 |
| 流式不可用（非 VGC1 / 服务端不支持 Range / 错误） | 运行时按其 `fallbackToStatic` 回退整包静态加载；面板流式区块显示 `fallback.reason` 与 `active=false` | 同运行时（宿主静态服务与 Pages 实测均支持 Range 206，见 §6.3；不支持时仍整包回退） |
| 无 WebGPU（真实环境或 `?vm-nowebgpu=1`） | 状态 `nowebgpu` + 明确提示「无 WebGPU：无法渲染（已明确提示，未崩溃）」，不创建设备/不渲染 | 主视口控制器释放全部运行时并恢复回退网格（引擎本身 WebGPU-only；编辑器主界面同样无法渲染） |
| 关闭虚拟几何/资产未加载 | 面板不持有 VM 运行时（`loadStats/gpuStats/memoryStats/streamingStats` 清空） | 回退网格照常渲染 |

**实现注意（本批修复）**：引擎阴影收集 `Scene.getPickByDirectionalLight` 会直接读取 `renderable.material`；`VirtualMeshRenderer` 若省略 `material`（依赖 Renderable 内部 fallback）会在 `editor.reloadScene` 后使编辑器主视口 `submit` 求值抛错（`Cannot read properties of undefined (reading '__type__')`，并因降级复用旧提交触发 `Buffer ... used in submit while destroyed`）。因此组件工厂/构造器**显式补齐默认回退 `geometry`/`material`**，场景保存的组件也包含回退网格数据；回归见 `packages/virtual-mesh/test/editorAsset.spec.ts` 与 `scripts/virtual-mesh-editor-verify.mjs` 的保存/加载步骤。

## 6. 测试与验收

### 6.1 单元测试（Vitest）

```bash
npx vitest run packages/virtual-mesh/test/editorAsset.spec.ts packages/virtual-mesh/test/assetEdge.spec.ts \
  packages/virtual-mesh/test/importCli.spec.ts packages/editor/test/virtualMeshPanel.spec.ts \
  packages/editor/test/virtualMeshPreview.spec.ts packages/editor/test/virtualMeshPreviewIntegration.spec.ts \
  packages/editor/test/virtualMeshView.spec.ts
# 或全量：npx vitest run packages/virtual-mesh packages/editor
```

- **Phase A 原有单测**（均保留通过）：`packages/virtual-mesh/test/{editorAsset,assetEdge,importCli}.spec.ts`（17 条：资产默认值/校验/格式嗅探/路径解析/序列化往返、组件回退网格与脏数据、导入/导出/校验 CLI）；`packages/editor/test/{virtualMeshPanel,virtualMeshPreview,virtualMeshPreviewIntegration,virtualMeshView}.spec.ts`（27 条：面板插件/i18n/资源类/预览场景、预览控制器控制面、mock WebGPU/runtime 集成边界、面板组合式逻辑）。
- **Phase B 新增单测（7 文件 / 27 条）**：
  - `packages/virtual-mesh/test/phaseBComponent.spec.ts`（3 条）：`thumbnail` 字段工厂/校验；回退网格抑制 `isVisibleAndEnabled` 响应（`enabled=false` 仍可见回退、`activeSelf=false` 隐藏、幂等）；运行时 AABB 注入 `selfLocalBounds`/`selfWorldBounds` 随宿主平移、幂等与清除恢复回退几何包围盒。
  - `packages/editor/test/virtualMeshViewport.spec.ts`（6 条）：mock runtime + 轻量 pass 贡献者覆盖主视口控制器全链路——异步加载/overlay 标志/pass 收集与 `passTypes`、回退抑制与真实包围盒注入、等价相机 `W'=M^-1×C` 矩阵与组件/主相机移动/投影跟随、多组件实例（2 运行时/pass 4 条/禁用释放-启用恢复/移除删除）、实时参数写入与 `revision`/streaming-预算-worker-feedback 重建透传、无 WebGPU / 运行时失败 / 引用解析失败回退且不自动重试、设备丢失释放/`dispose` 幂等/空场景与无相机安全。
  - `packages/editor/test/virtualMeshProject.spec.ts`（7 条）：路径/引用映射与文件名清洗；`.vgm` 头元数据与非法输入；内存 FS 导入写入资产/描述/确定性缩略图（两次导入一致）；无宿主/坏资产/坏描述/原始文件列表；描述引用解析/外部 URL/缺失描述回退；缩略图 `data:`/SVG 读取/缺失占位与 XML 转义。
  - `packages/editor/test/oavVirtualMeshAsset.spec.ts`（2 条）：mock Vue 生命周期/项目 FS，覆盖专属资产控件组合式逻辑（清单/项目资产/内置资产选择、`resolveReference` 文案与解析 URL、元数据/缩略图、直接 URL 应用、非法描述拒绝、加载失败静默、既有资产缩略图兜底）。
  - `packages/editor/test/virtualMeshInspector.spec.ts`（3 条）：`VirtualMeshRenderer`/`VirtualMeshAsset` 检查器分组与字段与生成描述表一致、专属控件已注册且 DOM 含自动化 testid。
  - `packages/editor/test/virtualMeshViewPhaseB.spec.ts`（3 条）：面板 Phase B——项目资产清单/引用解析/选择项目资产/准备资产（命中与未命中）/刷新失败静默/调试 API（`refreshProjectAssets/resolveReference/getViewportSnapshot/getThumbnailDataUrl/importToProject`）；本地文件选择→导入到项目成功/失败/消费字节；无宿主/读取失败/无条目解析回退。
  - `scripts/test/editorHostRange.spec.ts`（3 条）：Range 解析纯函数；真实 `StaticServer` 起停 + 临时项目验证 `/virtual-mesh/*` 项目优先/构建产物回落/Range 206/`?r=`/416/404/manifest 合并/HEAD/HTML 整页 200。
- **Phase C 新增单测（6 文件 / 25 条；另有既有 Phase B 面板测试 1 条断言随项目条目可选 assetId 同步兼容）**：
  - `packages/virtual-mesh/test/phaseCSharedCache.spec.ts`（4 条）：共享缓存并发去重/复用同一对象/引用计数/幂等释放/条目移除后重载、统计 `unique/allocated/savedGeometryBytes` 与 `geometryBytes/loadMs`；加载失败移除条目允许重试、不同缓存键隔离、空缓存/重复重置/在途加载 `inFlight`/在途重置不入缓存与失败清理；`validateVirtualMeshAsset` assetId-only 引用合法、两者皆空/非字符串 assetId 非法；
  - `packages/editor/test/virtualMeshSceneLighting.spec.ts`（4 条）：空场景默认光照；方向光取反为表面指向光源、颜色/强度/环境色/阴影开关（`No_Shadows`/缺省/硬/PCF）；世界光方向逆变换到组件局部空间（长度 1，经组件旋转可还原世界方向，解析键随旋转变化）；默认 PBR 材质单例/4 通道 1×1 纹理/场景友好参数；
  - `packages/editor/test/editorWebGPU.spec.ts`（4 条）：`initEditorWebGPU` 无 WebGPU/模拟无 WebGPU/初始化失败原始消息/成功/无效设备销毁；预览 `waitForWebGPU` 复用共享设备（`deviceSource='editor'`，不销毁共享设备），无设备/等待失败回退自建（`'own'`，dispose 销毁且幂等）；
  - `packages/editor/test/virtualMeshViewportPhaseC.spec.ts`（5 条，mock runtime）：共享深度 `overlayDepth`/共享资产缓存键/默认共享 PBR 材质/场景光照/阴影/`preserveBackground` 传参、局部光方向经组件世界旋转还原、多组件同缓存键与 `sharedAsset` 复用/引用计数；组件旋转与场景光照强度变化触发 `setLighting`（无变化不重复）；异步 GPU 统计先 pending 后写入/节流不重复/失败释放 busy 可重试/`frameMs` 与独立 `passCount`；`assetId` 间接引用（命中/回退警告/仅 assetId/缺失无回退 error 且回退网格可见）；
  - `packages/editor/test/virtualMeshProjectPhaseC.spec.ts`（5 条）：导入确定性 assetId、清单 assetId、`.meta.guid` 优先；`resolveVirtualMeshAssetId` 注入解析器/描述内 assetId/`.meta` 扫描/重命名跟随 meta/缺失；`resolveVirtualMeshAssetReference` assetId 命中合并元数据/缺失回退 assetUrl 警告/两者皆无/普通路径；`assetId:<id>` 令牌解析与缺失抛错；`importVirtualMeshFilesToProject` 批量导入逐文件错误隔离与无宿主报错；
  - `packages/editor/test/virtualMeshBrowser.spec.ts`（3 条）：虚拟几何文件识别；缩略图映射表（描述路径/`Assets` 原始路径/展示名/assetId）；文件缩略图优先级与未命中确定性占位/普通文件空。
- 既有编辑器单测同步更新面板数（9→10）与 `bottom` 面板顺序（`inspector, animation, terrain, virtualMesh`）；`scripts/editor-slots.mjs` 登记新面板标签「虚拟几何」；`packages/editor/docs/PLUGINS.md` 登记新面板插件与贡献点（`pluginTable.spec.ts` 文档一致性门禁）。
- **Phase B 全量测试/覆盖率实测（2026-12-17，合并 master `b2b896d24`（含 #1089 Phase B 资产世界包）后本机 `npx vitest run --coverage --exclude scripts/test/gateExitCodesRoster.spec.ts`）**：**459 files（457 passed + 2 skipped）/ 5,010 passed + 3 skipped**（排除的无关 `gateExitCodesRoster.spec.ts` 为 Windows 临时目录 EBUSY 已知环境抖动，25 条本机单独跑 25/25 通过；CI Linux 全量口径约 **460 files（458 passed + 2 skipped）/ 5,035 passed + 3 skipped**）；覆盖率：`virtual-mesh` 行 **82.0** / 语句 **79.4** / 分支 **74.5** / 函数 **87.6**（文件 46/49）、`editor` 行 **29.4** / 语句 **29.3** / 分支 **25.8** / 函数 **24.8**（文件 104/204）；全局 **67.94 / 58.64 / 62.16 / 68.93**（语句/分支/函数/行，阈值 `52/42/45/52` 未变）；按包地板通过（`virtual-mesh` 地板 81.08 行 / 78.70 语句 / 74.28 分支 / 86.62 函数，`editor` 地板 25.02 / 24.96 / 21.47 / 22.01 均未下调）；`check-coverage-inflation` 通过（基线 5 个不变）；`coverage-by-package --check` 通过（`docs/CI.md` §1.3 已同步 editor/virtual-mesh 行）；`docs/ARCHITECTURE_V2.md` §3.1 marker 同步为 128 类型 / 790 字段。
- **Phase C 全量测试/覆盖率实测（2026-12-17，本机 `npx vitest run --coverage --exclude scripts/test/gateExitCodesRoster.spec.ts`）**：**本机 466 passed + 3 skipped（469 files）/ 5,075 passed + 4 skipped（5,079）**（本机排除已知 Windows 临时目录 EBUSY 的无关 `scripts/test/gateExitCodesRoster.spec.ts` 25 条；CI run `50012786229` Linux 口径 **467 passed + 3 skipped（470 files）/ 5,100 passed + 4 skipped（5,104）**，差异即该 1 文件 25 条；**AC-3/门禁数值以 CI run `50012786229` 为准**）；本机覆盖率：`virtual-mesh` 行 **82.9** / 语句 **80.5** / 分支 **74.5** / 函数 **87.3**（文件 58/61）、`editor` 行 **31.0** / 语句 **30.8** / 分支 **27.9** / 函数 **25.8**（文件 108/208）；全局 **68.60 / 59.43 / 62.78 / 69.62**（语句/分支/函数/行，阈值 `52/42/45/52` 未变）；CI run `50012786229` 覆盖率实测全局 **68.60 / 59.41 / 62.77 / 69.62**（语句/分支/函数/行，四舍五入到 2 位；与本地微小差异来自平台/该额外 spec，均高于阈值且按包地板通过、inflation 通过）；本机 `check-coverage-inflation` 通过（基线 5 个 `function-count-only` 不变）；`docs/CI.md` §1.3 表已同步 `virtual-mesh`/`editor` 行（新增 Phase C 说明）；当前 schema 为 128 类型 / 790 字段。

### 6.2 Phase A Headless 验收（Playwright + 本机 Chrome）

```bash
# 1) 构建编辑器（含 virtual-mesh 资产 emit）
npm run build --workspace feng3d-editor
# 2) 可选：启动 dev server 验流式（Range 206）
npm run dev --workspace feng3d-editor -- --host 127.0.0.1 --port 3130
# 3) 运行验收（未给 --url 时自动启动 Node 宿主 + 临时项目；输出只写 tmp/）
node scripts/virtual-mesh-editor-verify.mjs --out tmp/vm-editor-evidence \
  --screenshots tmp/vm-editor-evidence/screens --dev-url http://127.0.0.1:3130
```

**实测结果（2026-12-17，本机 Windows + Node v22.24.0 + Chrome 159.0.8154.60 headless，1600×1000）**：**51/51 PASS，0 skipped，0 pageerror / 0 console error / 0 WebGPU validation error**（`report.json`/`run.log` 位于 `tmp/vm-editor-evidence/`，不入库）。**证据绑定**：脚本在 `report.json` 的顶层 `commit`/`branch` 与 `env.commit`/`env.branch`/`env.worktreeDirty` 记录验收时的 git HEAD 与工作区状态，并在 `run.log` 首行打印「证据绑定：commit=… branch=… worktreeDirty=…」；本批最终证据归属的 commit 以 PR #1085 正文和 pr-screenshots 证据目录（`1062/`、`1062-review/`、`1062-online/`、`1062-online-review/`）标注为准。

| 类别 | 关键数据 |
|---|---|
| 资产/加载 | `citadel_128.vgm`：源三角形 196,608 / 簇 3,520 / 组 405 / 最大 LOD 9 / 页 200 / 资产 2.36 MB；加载 fetch 261.2 / decode 104.8 / unpack 27.2 ms |
| GPU/显存（默认视角） | 选中簇 485、可见三角形 51,863、剔除率 86.2%、桶 `[35,17,202,231]`；遮挡阶段一/补间/最终 210/0/210；设备总显存 11,704,824 B（几何缓冲 7.78 MB） |
| 参数实时生效 | 阈值 2.5 / 缩放 0.1 / `debugMode=lod` / 关闭遮挡 / 开 VisibilityBuffer / 材质槽 4 → 选中簇 24、可见三角形 2,438、帧 83→202；画布像素差异 10,597/57,116（18.55%，均差 12.25） |
| 挂载/更新/保存/加载 | 挂载到 `/Untitled/VirtualMesh`（`VirtualMeshRenderer` ×1）；保存 `scenes/default.scene.json`（6,714 B 含 `VirtualMeshAsset`/`VirtualMeshRenderer`/回退 `CubeGeometry`+`StandardMaterial`）；移除后 `editor.reloadScene` 恢复对象与参数（`assetUrl=virtual-mesh/citadel_128.vgm, debugMode=lod, threshold=2, enabled=true`）；选中后面板同步 `mode=virtual` |
| 回退 | `enabled=false` → `fallback`（回退画布非背景占比 23.19%、meanLuma 48.77）；重新开启恢复 3,520 簇；`?vm-nowebgpu=1` → `nowebgpu` 提示、0 error |
| 流式（vite dev） | `virtual-mesh/citadel_128.vgc`：`active=true`、`assetKind=vgc-streaming`、`workerMode=worker`（`workerCount=2`）、Range 25 次/680,782 B、页池驻留 56/129（8 MB 预算，命中率 66.7%，命中 110/未命中 55）、收敛 647.6 ms、GPU 选中簇 489、设备总显存 17,086,310 B、0 error |

**截图（headless，输出到 `tmp/vm-editor-evidence/screens/`，不提交仓库；按 AGENTS.md §18.3 记录路径/尺寸/像素统计）**

| 文件 | 尺寸 | 非背景像素占比 | 平均亮度 | 用途/画面描述 |
|---|---|---:|---:|---|
| `vm-editor-panel.png` | 1600×1000 | 68.23% | 39.68 | 编辑器全界面：左侧层级/主场景视口（默认场景）、右侧虚拟几何面板（资产地址/加载/预览 citadel_128/调试开关）；headless Playwright |
| `vm-editor-panel-stats.png` | 1600×1000 | 70.99% | 40.02 | 面板滚动到统计区：资产/簇/LOD、GPU 选层与调试、显存、流式状态、诊断；headless |
| `vm-editor-mounted-scene.png` | 1600×1000 | 68.28% | 40.43 | 挂载后：层级树出现 `VirtualMesh`（选中），场景视口出现回退网格立方体（组件 `geometry/material`），面板预览为 `cluster` 调试视图；headless |
| `vm-editor-fallback.png` | 1600×1000 | 68.21% | 40.55 | 关闭虚拟几何：面板状态条 `FALLBACK` + 原因，预览为回退网格立方体（现有 `MeshRenderer`/ForwardRenderer 路径）；headless |
| `vm-editor-nowebgpu.png` | 1600×1000 | 67.73% | 39.41 | `?vm-nowebgpu=1`：状态 `NOWEBGPU` + 明确提示，无崩溃；headless |
| `vm-editor-streaming.png` | 1600×1000 | 69.67% | 39.97 | vite dev 流式 VGC1：面板流式状态/页池/Range/收敛数据与预览；headless |
| `vm-editor-panel-debug-lod.png` | 1600×1000 | 68.24% | 40.24 | 参数区 + `lod` 调试视图（阈值/缩放/遮挡/VisBuffer/材质槽）；headless |
| `vm-editor-reloaded-selection.png` | 1600×1000 | 68.29% | 40.19 | `editor.reloadScene` 后选中 `/Untitled/VirtualMesh`，面板同步 `debugMode=lod, threshold=2` 并预览；headless |
| `vm-editor-canvas-shaded.png` | 262×218 | 24.51% | 29.37 | 预览画布默认 `shaded` 视图（非背景占比 24.51%） |
| `vm-editor-canvas-lod.png` | 262×218 | 6.14% | 16.82 | 缩放 0.1 + `lod` 调试视图（与 shaded 差异 18.55%；模式色块可见） |
| `vm-editor-canvas-cluster.png` | 262×218 | 24.52% | 44.79 | 挂载后的 `cluster` 调试视图画布 |
| `vm-editor-canvas-fallback.png` | 262×218 | 23.19% | 48.77 | 关闭虚拟几何后的回退网格画布 |
| `vm-editor-canvas-streaming.png` | 262×218 | 25.37% | 30.75 | 流式 VGC1 预览画布（收敛后） |

> 因网络/环境限制，本批截图未提交进仓库（AGENTS.md §18.2）；PR 正文/评论按 §18.3 记录绝对路径、尺寸、像素统计与生成方式。合并后可在 GitHub Pages 编辑器只读预览验收：`https://feng3d-labs.github.io/feng3d/preview/editor/`（PR 预览：`https://feng3d-labs.github.io/feng3d-previews/preview/pr-<号>/editor/`，需带 `preview` 标签构建（自动按改动范围包含 `editor`）；只读预览无宿主，面板资产加载与内存挂载可用，场景磁盘保存/加载需本地宿主）。

### 6.3 Phase B Headless 验收（Playwright + 本机 Chrome）

```bash
# 1) 构建编辑器（含 virtual-mesh 资产 emit）
npm run build --workspace feng3d-editor
# 2) 运行 Phase B 验收（自动启动 Node 宿主 + 临时项目；输出只写 tmp/）
node scripts/virtual-mesh-editor-phaseb-verify.mjs --out tmp/vm-editor-phaseb-evidence
```

**实测结果（2026-12-17，本机 Windows + Node v22.24.0 + Chrome 159.0.8154.60 headless，1600×1000）**：**57/57 PASS，0 pageerror / 0 console error / 0 失败网络请求 / 主视口 `lastError=null`**（`report.json`/`run.log`/`screens/` 位于 `tmp/vm-editor-phaseb-evidence/`，不入库；`report.json` 记录 `git.commit`/`branch`/`worktreeDirty` 与 `env` 同源字段；本批最终证据绑定 commit 以 PR 正文和 `pr-screenshots` 分支 `1062-phaseb/` 标注为准）。

| 类别 | 关键数据 |
|---|---|
| 宿主 Range / 路由 | `/virtual-mesh/citadel_128.vgc` `Range: bytes=0-15` → 206 / `Accept-Ranges: bytes` / `Content-Range: bytes 0-15/1265377` / 16 B；`?r=100-199` → 206/100 B；越界 → 416 `bytes */1265377`；HEAD+Range → 206/len 4；缺失 → 404；`manifest.json` 列出 `citadel_128.vgm` |
| 主视口接管 | 挂载 `/Untitled/VirtualMesh` 后条目 active、`passCount=32`（30×`ComputePass` + 2×`RenderPass`）、`renderedFrames>0`、`error=null`；`citadel_128.vgm` 196,608 tri / 3,520 簇 / 200 页 / LOD 9 / 2,470,327 B；`memoryStats.deviceTotalMemory=23,929,645.7 B`；主画布像素差异 `150,971/590,226 = 25.58%`（均差 11.45），`view.probe` uniqueColors 129→173、meanLuminance 0.20→0.222 |
| 变换（等价相机） | `scene.setFields` 移动 `position.x=2, position.y=0.5` → 主画布差异 `243,556/590,226 = 41.26%`（均差 20.44）；`scene.bounds` 真实 AABB 平移 `(+2, +0.5)`（min x -3.5906→-1.5906、min y -2.0582→-1.5582）；条目仍 active |
| 多组件实例 | `scene.duplicate` 生成 `/Untitled/VirtualMeshCopy`；两条目均 active，追加 pass `32→64`；副本移到 x=-4 后主画布差异 `77,389/590,226=13.11%`；禁用副本 → 1 active + 1 fallback；重新启用 → 2 active；删除副本 → 条目回到 1 |
| 保存/加载/重载 | `scene.save` 写 `scenes/default.scene.json`（6,718 B，含 `VirtualMeshRenderer`/`VirtualMeshAsset`/`debugMode=lod`/`errorThresholdPx=2.5`）；`editor.reloadScene` 后条目重新 active（`debugMode=lod`）；连续重载两次仍 1 条目；禁用 `enabled=false` 保存再加载 → 组件 `enabled=false` + 主视口 `fallback`；重新启用恢复 active |
| 拾取 | `camera.setView iso` + `scene.get includeScreen` 得画布点 `(541,273)`，点击主视口后 `selection.get` 命中 `/Untitled/VirtualMesh`（真实 AABB 拾取） |
| 检查器专属控件 | 展开分组：`虚拟几何资产`/`虚拟几何渲染`/`剔除与调试`/`流式加载`/`行为`；资产控件显示缩略图与 `virtual-mesh/citadel_128.vgm`；DOM 切换 `streaming=true`/`occlusionCulling=false`/`visibilityBuffer=true` 写入组件并同步到主视口条目（重建后仍 active） |
| 项目导入 UI/引用/缩略图 | 本地 `cube.vgm`（439 B）→ 写 `Assets/virtual-mesh/{cube.vgm,cube.virtualmesh.json,cube.virtualmesh.thumb.svg}`（缩略图 814 B）；描述含 12 tri / 1 簇 / 1 页 / LOD 0 / `sha256=76d8adbbc900…a06841` / `thumbnail=cube.virtualmesh.thumb.svg`；面板项目资产列表出现描述、显示缩略图与解析 URL；宿主 `/virtual-mesh/cube.vgm` Range 206 `bytes 0-15/439`；`manifest.json` 合并为 `["citadel_128.vgm","cube.vgm"]`；检查器应用 `virtual-mesh/cube.vgm` → 主视口条目 active（1 簇）并保存/重载后仍可加载 |
| 删除/回退/诊断 | 删除全部虚拟几何组件 → 条目清空、`active=false`，主画布与 active 差异 `306,823/590,226=51.98%`；全程 0 pageerror / 0 console error / 0 failed request |

**Phase B 截图（headless，输出到 `tmp/vm-editor-phaseb-evidence/screens/`；按 AGENTS.md §18.3 记录绝对路径/尺寸/像素统计，上传 `pr-screenshots` 分支）**

| 文件 | 尺寸 | 非背景像素占比 | 平均亮度 | 用途/画面描述 |
|---|---|---:|---:|---|
| `phaseb-editor-panel.png` | 1600×1000 | 67.99% | 39.69 | 编辑器全界面：虚拟几何面板（Phase B 缩略图/宿主/项目资产/导入到项目/主视口状态区块前）|
| `phaseb-editor-main-viewport.png` | 1600×1000 | 72.77% | 41.86 | 主视口虚拟几何接管全界面（选中 VirtualMesh，主视口红蓝几何体可见）|
| `phaseb-main-before.png` | 1081×546 | 59.71% | 50.85 | 挂载前主视口（默认场景基线）|
| `phaseb-main-active.png` | 1081×546 | 72.70% | 56.46 | 挂载后主视口渲染 citadel_128 虚拟几何（与 before 差异 25.58%）|
| `phaseb-main-transformed.png` | 1081×546 | 79.70% | 61.3 | 移动对象 `(2,0.5)` 后主视口（与 active 差异 41.26%，等价相机变换）|
| `phaseb-main-multi.png` | 1081×546 | 80.06% | 58.99 | 多组件实例：两个 VirtualMeshRenderer 同时在主视口（与单组件差异 13.11%）|
| `phaseb-editor-multi.png` | 1600×1000 | 75.48% | 42.89 | 多组件全界面（层级树含副本，主视口两实例，面板主视口条目 2 条）|
| `phaseb-editor-reloaded.png` | 1600×1000 | 75.40% | 66.17 | `scene.save`/`editor.reloadScene` 后重新加载主视口虚拟几何（debugMode=lod）|
| `phaseb-editor-picked.png` | 1600×1000 | 61.88% | 36.9 | 主视口点击拾取 `/Untitled/VirtualMesh`（iso 取景 + 选中）|
| `phaseb-editor-inspector.png` | 1600×1000 | 54.17% | 35.56 | 检查器专属分组与 `OAVVirtualMeshAsset`（缩略图/URL/解析引用/应用）及 streaming/遮挡/VisBuffer 开关|
| `phaseb-editor-import-ui.png` | 1600×1000 | 62.97% | 39.46 | 面板「导入到项目」后：项目资产列表、缩略图、解析引用 `.../virtual-mesh/cube.vgm` 与反馈 |
| `phaseb-editor-inspector-project-asset.png` | 1600×1000 | 67.48% | 70.26 | 检查器应用项目资产 `virtual-mesh/cube.vgm` 后主视口切换（条目 1 簇）|
| `phaseb-main-cube.png` | 1081×546 | 76.04% | 134.96 | 主视口渲染导入的项目资产 `cube.vgm` |
| `phaseb-main-removed.png` | 1081×546 | 42.98% | 41.58 | 删除全部虚拟几何组件后主视口回到无 VM 状态（与 active 差异 51.98%）|
| `phaseb-editor-removed.png` | 1600×1000 | 64.35% | 34.65 | 删除全部组件后的编辑器全界面（主视口条目清空/非 active）|

### 6.4 GitHub Pages Range 与链接可达性（实测）

- **Pages Range 实测（2026-12-17 04:33–04:45 UTC，GitHub Pages 公开地址）**：`preview/editor/virtual-mesh/citadel_128.vgc` 带 `Range: bytes=0-15` 返回 **206**、`Accept-Ranges: bytes`、`Content-Range: bytes 0-15/<total>`、响应体 16 B（`content-length=16`）；`.vgm` 后缀 Range `bytes=-16` 返回 206（`Content-Range: bytes 2470311-2470326/2470327`）。结论：**GitHub Pages 当前支持静态资源 Range 206**（早先「Pages 不支持 Range」的假设已不成立）；但运行时仍保留 `fallbackToStatic` 整包回退，以防其它不支持 Range 的静态托管返回 200。
- **注意**：测量时公开主站 `/preview/editor/` 由 master/dev 构建（实测 root 200、manifest 200、`citadel_128.vgm` HEAD 200 但 size 1,474,144 B、`.vgc` Range 206 total 1,254,817 B，与本地本批构建的 2,470,327 / 1,265,377 B 不同，说明该时刻公开站点并非本 PR 构建）。
- **PR 预览实测（2026-12-17 05:06 UTC，`https://feng3d-labs.github.io/feng3d-previews/preview/pr-1090/editor/`，构建 commit `6a84bfe`）**：入口 200（2,390 B HTML、`meta viewport` 存在、标题 `feng3d-editor -- newproject`）；`virtual-mesh/manifest.json` 200（60 B）；`virtual-mesh/citadel_128.vgm` 200（2,470,327 B，与仓库一致）；`virtual-mesh/citadel_128.vgc` Range `bytes=0-15` → 206（`Accept-Ranges: bytes`、`Content-Range: bytes 0-15/1254817`、16 B）；headless Chrome 打开后切虚拟几何面板 `ready=true`、`assetUrl=virtual-mesh/citadel_128.vgm`、缩略图占位/解析 URL 正常、`mountToScene` 挂载 `VirtualMeshRenderer` 后主视口条目 active、追加 pass 32、`196,608 tri / 3,520 簇`、`error=null`，**0 console error / 0 pageerror / 0 失败请求**。只读限制如实：`hostAvailable=false`，无宿主不能磁盘导入/保存场景（导入到项目按钮 disabled）；验证完成后 PR 恢复为 Draft（预览产物仍保留在 `preview/pr-1090/`，合并/关闭后默认保留 30 天）；PR 预览由 `preview` 标签触发（`pr-preview.yml` 仅对非 Draft 同仓库 PR 构建）。
- **链接可达性核对表（实测时间 2026-12-17 04:45–05:06 UTC）**：

| URL | 状态 | 说明/时间 |
|---|---|---|
| `https://github.com/feng3d-labs/feng3d/issues/1062` | 200/OPEN | 目标 issue（Phase A 已合并，Phase B 交付，保持 OPEN） |
| `https://github.com/feng3d-labs/feng3d/pull/1090` | 200/Draft | 本 PR（Refs #1062，不关闭；已恢复 Draft） |
| `https://github.com/feng3d-labs/feng3d/actions/runs/49979373647` | success | PR CI（质量门禁、编辑器 lint+类型、编辑器 e2e、VM e2e/资产链、Pages 组装均通过） |
| `https://github.com/feng3d-labs/feng3d/actions/runs/49980049301` | success | PR 预览构建/部署（commit `6a84bfe`） |
| `https://raw.githubusercontent.com/feng3d-labs/feng3d/cbe4ae121a79dfdfbc2dd11fbdcfac2a31195054/1062-phaseb/report.json` | 200 | 证据报告（绑定 `6a84bfe`、57/57 PASS） |
| `https://raw.githubusercontent.com/feng3d-labs/feng3d/cbe4ae121a79dfdfbc2dd11fbdcfac2a31195054/1062-phaseb/online-preview.json` | 200 | 线上 PR 预览验收数据（URL 状态/浏览器结果/0 error） |
| `https://feng3d-labs.github.io/feng3d/preview/editor/` | 200 | 380 ms（1193 B HTML）；测量时刻为 master/dev 构建，非本 PR 预览 |
| `https://feng3d-labs.github.io/feng3d/preview/editor/virtual-mesh/manifest.json` | 200 | 322 ms，`{version:1, assets:["citadel_128.vgm"]}` |
| `https://feng3d-labs.github.io/feng3d/preview/editor/virtual-mesh/citadel_128.vgm` | 200 (HEAD) | 485 ms，len 1,474,144 B（公开部署版本，与本地 2,470,327 B 不同） |
| `https://feng3d-labs.github.io/feng3d/preview/editor/virtual-mesh/citadel_128.vgc` | 206 | 452 ms，Range `bytes=0-15` → `bytes 0-15/1254817`，16 B |
| `https://feng3d-labs.github.io/feng3d-previews/preview/pr-1090/editor/` | 200 | 81 ms（2,390 B HTML）；PR 预览；资产/主视口/面板/检查器内置资产可用，无宿主（只读） |

### 6.5 Phase C Headless 验收（Playwright + 本机 Chrome）

```bash
# 1) 构建编辑器
npm run build --workspace feng3d-editor
# 2) 运行 Phase C 验收（自动启动 Node 宿主 + 临时项目；输出只写 tmp/）
node scripts/virtual-mesh-editor-phasec-verify.mjs --out tmp/vm-editor-phasec-evidence
# 可选：回归 Phase B 57 项
node scripts/virtual-mesh-editor-phaseb-verify.mjs --out tmp/vm-editor-phasec-regression
```

**Phase C 实测（2026-12-17，headless Chrome，`citadel_128.vgm` + `cube.vgm` + 右键导入 `cube-import.vgm`；环境：Windows 10 专业版 10.0.19045 / NVIDIA GeForce RTX 3070（驱动 32.0.15.6094）/ Chrome 159.0.8154.60 headless（`--enable-unsafe-webgpu --use-angle=d3d11 --enable-features=Vulkan --disable-gpu-sandbox --no-sandbox`，无可见窗口/无弹窗）/ Node v22.24.0；本机路径已脱敏，run.log/report.json 为同一环境）**：**48/48 PASS**，`0 pageerror / 0 console error / 0 失败请求`，最终 `lastError=null`。关键数据（全部绑定 `1062-phasec/report.json`，源码 `a0fa7b303`）：

- 预览设备统一：`deviceSource=editor`、`snapSource=editor`、共享 `WebGPU` 有设备、预览模式 `virtual`（主视图已就绪时不再自建设备）。
- 单组件：条目 active、**独立 `passCount=34`**（ComputePass + 3 个 RenderPass：阴影/PBR shade/后处理）、`overlayDepthShared=true`、`shadows=true`、`sceneLighting={ hasDirectionalLight:true, lightColor:[1,1,1], lightIntensity:1, ambientColor:[0.4,0.4,0.4], shadowsEnabled:true }`、`sharedTextureCount=4`、`gpuStats.material={ pbr:true, postProcess:true, hdrTarget:true }`、`gpuStats.shadow={ enabled:true, mapSize:1024, strength:1 }`、`selectedClusters=570`、`visibleTriangles=67,869`、LOD 直方图 16 桶、`gpuStatsReadbacks=2`、本地绑定报告 `frameMs=18.28`、`sharedAsset={ key:'virtual-mesh/citadel_128.vgm', reused:false, refCount:1, geometryBytes:8,144,896, loadMs=497.9 ms }`；虚拟几何接管前后主画布差异 29.50%。线上最终 head（Ready）单组件 `loadMs=341.5 ms`、`frameMs=17.99`、`selectedClusters=551`、`visibleTriangles=65,408`、`gpuStatsReadbacks=2`（见 `1062-phasec/ready-final/online-preview-final.json`）。
- 场景光照同步：旋转 `DirectionalLight` 后 `sceneLighting.lightDirectionWorld` 由 `[-0.5,-0.663,0.557]` 变为 `[-0.5,-0.857,0.128]`，主视口画面差异 2.24%（13,230 像素）；恢复后继续验证。
- 多组件共享资产缓存：duplicate 第二组件后两条目 active、pass 34→68、`sharedAssetCache={ entries:1, loads:1, hits:1, uniqueGeometryBytes:8,144,896, allocatedGeometryBytes:16,289,792, savedGeometryBytes:8,144,896 }`、第二条目 `reused:true/refCount:2/loadMs:0`；禁用第二组件引用计数 2→1；重新启用 `entries=1` 未重复加载（`hits=2`）；删除第二对象回 1 条目；禁用唯一组件 `entries=0`（缓存条目释放）；重新启用 `loads` 1→2 重建；双组件画面与单组件差异 3.79%。
- 资源浏览器：虚拟几何缩略图卡片含 `data-testid="vm-browser-card"`/`data-asset-id`/`data-descriptor`、SVG data URL 缩略图与 `VGM · 12 tri · 1 簇 · id …` 元数据；网格/列表切换生效；右键菜单含「导入虚拟几何资产 (.vgm/.vgc)...」「刷新虚拟几何资产」「复制 assetId」；右键导入 `cube-import.vgm` 写入 439 B 原始资产 + 描述（`assetUrl=virtual-mesh/cube-import.vgm`）+ SVG 缩略图 + 资源树 `.meta`（guid `A474D8E7-4205-477A-BC21-A62CE9636A80`，绑定证据 `1062-phasec/report.json`/`run.log`），网格卡片同步显示该 assetId。
- `assetId` 间接引用：组件 `{ assetId, assetUrl:'' }` → 主视口 `status=active`、`resolvedVia='assetId'`、`resolvedAssetUrl='virtual-mesh/cube-import.vgm'`、`warning=null`；场景保存含 assetId 字符串，`editor.reloadScene` 后仍 `active` + `resolvedVia='assetId'`；缺失 assetId + 有效 assetUrl → 回退 `resolvedVia='url'`、`resolvedAssetUrl='virtual-mesh/cube.vgm'`、`warning='资产编号 missing-asset-id 未找到，已回退到资产路径 virtual-mesh/cube.vgm'`；仅缺失 assetId（无路径）→ `status='error'`、`error='资产编号 missing-only-id 未找到且没有可回退的资产路径'`；恢复内置资产后重新 active 且 `lastError=null`。
- 回归：Phase B 57/57 在 Phase C 代码上继续通过（单组件 pass 由 32→34：新增阴影/后处理 pass；多组件 34→68；0 pageerror / 0 console error / 0 失败请求）。

**AC 达成状态（#1062，如实口径；AC-1 部分达成/未闭合，pr-screenshots 绑定的 `1062-phasec` 证据为源码 `a0fa7b303`）**

| AC | 状态 | 口径与证据 |
|---|---|---|
| AC-1 编辑器内可导入资产、挂载组件、调整参数并预览；面板显示簇/LOD/显存/流式状态 | **部分达成 / 未闭合** | 编辑器侧最小闭环已交付（Phase A/B + Phase C 主视口共享深度/场景光照/阴影/后处理、共享资产缓存、资源浏览器缩略图网格/右键导入/assetId、异步 GPU 统计 HUD、设备统一；本地 headless 48/48 + Phase B 57/57；线上最终 head 单/双组件 active、0 error）；**未闭合剩余项**：场景阴影图完全共享/多光源/IBL（#1061C）、流式 VGC1 跨运行时 GPU 页池/DAG 驻留（#1059C）、`timestamp-query`/`gpuTimeMs`、大资产/跨 GPU/Android/几何缩略图离屏缓存（#1063/#1064/#1061C）；分项表中「主体达成/达成」仅指该 Phase C 分项的编辑器侧交付，不表示 AC-1 闭合 |
| AC-2 资产与场景可保存/加载；有最小单元测试与文档 | **最小闭环范围内满足** | assetId 间接引用保存/重载/重命名/缺失回退实测；6 文件 25 条新单测 + Phase B 57 项回归；文档/README/tests/changelog/CI 表已同步；仍受 AC-1 剩余项边界约束 |
| AC-3 不破坏现有编辑器功能与门禁 | **门禁范围内满足（以 CI run `50012786229` 为准）** | CI Linux 实测 **467 passed + 3 skipped（470 files）/ 5,100 passed + 4 skipped（5,104）**（含本机因 Windows EBUSY 排除的 `gateExitCodesRoster.spec.ts` 25 条；本机 466/5,075 口径见 §6.1）；CI 覆盖率全局 68.60/59.41/62.77/69.62（语句/分支/函数/行），阈值 52/42/45/52 未变、各包地板未下调/inflation 通过；CI run `50012786229` 全绿（质量门禁、编辑器 lint+类型、编辑器 e2e、VM 示例 e2e、离线资产链） |

**Phase C 截图（headless，输出到 `tmp/vm-editor-phasec-evidence/screens/`；非背景像素占比/平均亮度见下；按 AGENTS.md §18.3 记录绝对路径/尺寸/像素统计并上传 `pr-screenshots` 分支）**

| 文件 | 尺寸 | 非背景像素占比 | 平均亮度 | 画面描述 |
|---|---|---|---|---|
| `phasec-main-before.png` | 1081×546 | 59.71% | 50.85 | 挂载前主视口（场景背景/网格基线） |
| `phasec-main-depth-shadow.png` | 1081×546 | 71.49% | 83.04 | 单组件接管：PBR + 场景方向光 + 阴影 + 共享场景深度 overlay |
| `phasec-main-lighting-change.png` | 1081×546 | 71.49% | 82.66 | 旋转场景方向光后主视口光照同步变化（像素差异 2.24%） |
| `phasec-main-dual-shared.png` | 1081×546 | 71.49% | 86.39 | 双组件共享同一资产实例缓存（第二个复用几何/GPU 缓冲） |
| `phasec-editor-panel-hud.png` | 1600×1000 | 72.44% | 51.77 | 编辑器全界面：虚拟几何面板 + Phase C 主视口 HUD（异步 GPU 统计/共享缓存/阴影/深度） |
| `phasec-editor-dual-shared.png` | 1600×1000 | 72.44% | 53.06 | 双组件共享缓存场景下的编辑器全界面 |
| `phasec-browser-grid.png` | 1600×1000 | 66.16% | 52.12 | 资源浏览器：项目虚拟几何资产缩略图网格（SVG 缩略图/元数据/assetId） |
| `phasec-browser-list.png` | 1600×1000 | 66.16% | 52.12 | 资源浏览器：列表模式（缩略图 + 名称） |
| `phasec-browser-context-menu.png` | 1600×1000 | 65.59% | 52.21 | 资源浏览器：缩略图卡片右键菜单（导入/刷新/复制 assetId） |
| `phasec-browser-import.png` | 1600×1000 | 65.48% | 52.22 | 资源浏览器：右键/菜单导入 `cube-import.vgm` 后网格出现新卡片（含 `.meta` assetId） |
| `phasec-editor-removed.png` | 1600×1000 | 62.19% | 40.26 | 删除全部虚拟几何组件后编辑器回退状态 |
| `phasec-main-removed.png` | 1081×546 | 59.71% | 50.85 | 删除组件后主视口回到无虚拟几何基线（与 active 差异 29.51%） |

## 7. 已知限制与后续（Phase C 之后 / 其他 issue）

> **口径说明**：下表中「✅ Phase C 已解决 / 主体达成 / 达成」仅指该 Phase C 编辑器侧分项的交付状态，**不代表 AC-1 闭合**；AC-1 保持 **部分达成 / 未闭合**（剩余项见下与 §6.5 AC 表），**#1062 保持 OPEN**。

| 限制/风险 | 影响 | 后续 |
|---|---|---|
| ✅ Phase C 已解决（主视口 overlay 深度/光照/阴影）：共享主 pass 深度附件（`overlayDepth`，`loadOp:'load'` 不清理场景深度、写深度形成跨组件遮挡）、场景方向光/环境色/阴影参数统一（`setLighting`）、默认共享 PBR 材质 + 后处理叠加 `preserveBackground`；实测单组件 34 pass / 双组件 68 pass、GPU 阴影统计 mapSize=1024、光照旋转像素差异 2.24% 且 0 WebGPU 校验错误 | 仍受限于：虚拟几何接收阴影使用自身 1024² shadow map（按同一场景光方向/强度/偏置算法重绘），**未直接采样 feng3d 场景 `DirectionalLight.shadowDepthTexture` 阴影图**；点光/聚光/IBL 仅使用场景环境色近似；阴影强度固定 1 | 如需与场景阴影图完全共享（阴影图集/多光源/接触阴影）→ **#1061 Phase C / #1063**；主视口场景网格与虚拟几何的交叉遮挡可视化像素基线归 **#1063 e2e 视觉基线** |
| ✅ Phase C 已解决（静态资产共享实例缓存）：同资产多组件共享 `parsed/geometry/baseline/stats` + GPU 缓冲（typed array 复用），引用计数释放；实测 citadel_128 双组件 `loads=1/hits=1/savedGeometryBytes=8,144,896 B`、第二组件 `loadMs=0` | **流式（VGC1 Range/Worker）路径**仍由每运行时各自创建 `createStreamingSetup` 页池/arena（共享了打开后的资产对象与 Range/解码缓存，但 GPU 页池尚未跨运行时共享）；大资产/多资产流式显存压力仍在 | **#1059 Phase C** 共享 GPU 页池/跨 runtime arena 与 DAG 驻留；大资产编辑器基准归 **#1063** |
| ✅ Phase C 已解决（异步 GPU 统计）：主视口节流异步回读 `readGpuStats`（帧时/簇/LOD/遮挡/阴影/三角剔除/材质与回读计数）+ 条目独立 `passCount` + CPU `frameMs` + 面板 HUD | 未请求 `timestamp-query` 设备特性，`gpuTimeMs` 在编辑器设备上为 null（面板显示 CPU 帧时）；GPU 选层/簇/LOD 为最近一次回读（≤500 ms 节流），不是每帧同步 | 如需 GPU timestamp 帧时 → 在设备初始化请求 `timestamp-query`（与示例页一致，需能力探测）；逐帧 HUD 采样策略归后续优化 |
| ✅ Phase C 已解决（资源浏览器）：完整缩略图网格/列表切换、项目虚拟几何卡片（SVG 缩略图/元数据/assetId）、右键导入/刷新/复制 assetId、隐藏文件输入 + 工具栏导入；`assetId` 间接引用（仅 assetId / 重命名跟随 `.meta` / 保存重载保持 / 缺失回退 assetUrl 告警 / 无回退报错） | 面板「导入到项目」直接写盘未登记资源树 `.meta`（描述内确定性 assetId 仍可解析）；资源浏览器右键导入会登记 `VirtualMeshAssetFile` + `.meta`；缩略图为确定性 SVG 占位（未做几何缩略图离屏渲染缓存）；`assetId:<id>` 令牌在 OAV 输入框可直接使用 | 几何缩略图离屏渲染缓存、跨项目资产重命名批量更新引用归 **#1064/#1063**；导入校验 CLI 已衔接（§3） |
| ✅ Phase C 已解决（设备统一）：`initEditorWebGPU` 统一初始化/失败原因/无效设备销毁；预览优先 `EditorView.waitForWebGPU(5000)` 复用共享设备（`deviceSource='editor'`），无主视口/失败才自建（`'own'`，dispose 只销毁自建） | 预览无主视图时仍会自建一个设备（与主站示例相同的回退）；主视口 `EditorView.dispose()` 不销毁共享 WebGPU 实例（保持既有生命周期，SceneView 重挂载可复用） | 设备丢失重建后的预览恢复策略/多预览共享由后续统一设备服务承接 |
| 无宿主（dev/静态 Pages 只读）时「导入到项目」disabled + 提示；只读预览不能保存/加载项目场景/写资产；资源浏览器缩略图网格依赖宿主扫描 `Assets/virtual-mesh`（无宿主时为空） | 线上预览仅验证加载/主视口/检查器内置资产，不验证磁盘导入/资源浏览器 | #1064 文档/站点说明；本地宿主验收见 §6.5 |
| 浏览器验收仅 `citadel_128`（2.36 MiB）与 `cube.vgm`（439 B）；大资产在编辑器主视口未实测 | 大资产加载/显存/交互时延未实测 | **#1063** 大资产基准/跨 GPU/e2e 视觉基线；**#1065** 边缘单测 |
| 真实无 GPU 环境编辑器主界面本身无法渲染；无 WebGPU 回退仅在面板（`?vm-nowebgpu=1`）与控制器单测覆盖 | 主视口无设备时释放运行时并恢复回退网格（受限于主界面无 WebGPU） | **#1065** 边缘覆盖 / **#1064** 回退文档 |
| 真实 Android/iOS 移动端兼容（VM issue #7）与真机小物体尺度常量未在编辑器主视口验证 | 本机无 Android 设备；仅运行时/画质层已有评估逻辑 | **#1061 Phase C / #1063** |
| 默认布局下面板位于右侧窄栏，新增缩略图/主视口区块/Phase C HUD 后统计区仍需滚动（可拖拽 Splitter 加宽） | 面板初始可用宽度约 270 px | 体验优化/用户布局偏好 |

## 8. 与现状 / VM 参考对照与口径差异

- **与 feng3d 现状**：`VirtualMeshScene` / `createVirtualMeshRuntime`（#1055+#1059+#1061）保持兼容接口；Phase B 仅新增可选 `overlay` 与更安全的 `dispose`、组件运行时附加（回退抑制/真实包围盒）与编辑器侧控制器/项目资产/检查器/宿主路由；Phase C 新增可选 `overlayDepth`、`sharedAssetCache/sharedAssetKey`、`setLighting`、`getSharedAssetInfo` 与 `ViewLogic.depthTexture`（`VirtualMeshAsset` 校验允许 assetId-only 引用），其余均为编辑器侧新增模块/路由；`AssetType` 新增 `virtualMesh`；编辑器插件清单新增 `VIRTUAL_MESH_PLUGIN`（面板数 9→10）；schema 生成器纳入 `packages/virtual-mesh/src`（128 类型 / 790 字段）；既有 `MeshRenderer`/`ForwardRenderer`/场景序列化/Editor 门禁未破坏，Phase A 25 条 + Phase B 新增 27 条 + Phase C 新增 25 条单测与 51/57/48 项 headless 均通过（Phase B 57 项在 Phase C 代码上回归通过）。
- **与 VM 参考（webgpu-virtual-mesh @ `563e2b04`）**：VM 参考仓是运行时/离线管线原型，**没有编辑器集成**（无资产资源类型、无编辑器组件/面板/场景保存加载流程），因此**编辑器集成维度为 N/A，不做 1:1 对照**；Phase B/Phase C 同样未复制其代码/着色器/资产（许可按非商用口径记录，见 `docs/virtual-mesh-compliance.md`）。可对照的仅有运行时指标口径（与 #1059/#1061 一致，不与 VM 宣传数字混用）。

## 9. 分工与关闭口径

- 本批（#1062 Phase C 编辑器侧补全）负责：主视口 overlay 与场景共享深度/场景光照/阴影/后处理统一；多组件共享资产实例缓存（静态几何/GPU 缓冲复用 + 引用计数 + 量化）；资源浏览器缩略图网格/列表/右键导入/`assetId` 间接引用（保存/重载/缺失回退）；主视口异步 GPU 统计回读与 HUD；预览设备统一；对应单测（25 条）/headless 验收（48 项，另回归 Phase B 57 项）/文档/截图证据/PR #1096（Ready，暂不合并，送审核员按最终 head 验收；合并后 #1062 仍保持 OPEN）。
- 不重复：**#1063** 负责 e2e 视觉基线、CI 资产构建、跨 GPU/浏览器性能基准与大资产基准（本批未新增 workflow，复用既有 editor build/测试套件）；**#1065 Phase B/C** 负责流式/编解码/画质边缘单测清单（本批只补 #1062 Phase C 自身 25 条新增单测与验收脚本）；**#1060C/#1059C/#1061C** 负责多资产世界包/贴图/流式共享 GPU 页池/阴影图集/画质进阶；**#1064** 负责发布/文档收口（本批只更新本文 + README/tests/changelog 索引最小必要说明）。
- **关闭口径**：**AC-1 部分达成/未闭合**（编辑器侧最小闭环已交付；场景阴影图完全共享/多光源/IBL（#1061C）、流式 VGC1 跨运行时 GPU 页池/DAG 驻留（#1059C）、`timestamp-query`/`gpuTimeMs`、大资产/跨 GPU/Android/几何缩略图离屏缓存（#1063/#1064/#1061C）等剩余项未闭合），AC-2/AC-3 在最小闭环/门禁范围内满足；Phase C 交付合并后 **#1062 仍保持 OPEN**（剩余项见 §6.5 AC 表与 §7）；本轮条目 **#131 合并后关闭**（#125 属于 #1090 Phase B；本 PR Ref #1062 不关闭 issue，无 Closes）。

## 10. 许可与来源声明

- 本批（Phase A + Phase B + Phase C）新增代码（`VirtualMeshAsset.ts`、`VirtualMeshComponent.ts`、`VirtualMeshRuntime.ts` 的 overlay/dispose/overlayDepth/sharedAssetCache/setLighting 增量、`shared-asset-cache.ts`、`VirtualMeshAssetFile.ts`、`virtualMeshProject.ts`、`virtualMeshViewport.ts`、`virtualMeshSceneLighting.ts`、`editorWebGPU.ts`、`virtualMeshBrowser.ts`、`virtualMeshImport.ts`、`virtualMeshPreviewScene.ts`、`virtualMeshPreview.ts`、`VirtualMeshView.{vue,ts}`、`ProjectView.vue` 增量、`OAVVirtualMeshAsset.vue`/`useOAVVirtualMeshAsset.ts`、`EditorView.ts`/`SceneView.vue` 增量、`packages/feng3d/src/core/View.ts` 的 depthTexture 只读暴露、宿主 `staticServer.mjs`/`httpFiles.mjs`/`serve.mjs` Range 路由、`virtual-mesh-import.mjs`、`virtual-mesh-editor-{verify,phaseb-verify,phasec-verify}.mjs`、测试/文档）均为 feng3d 原创（MIT）。
- 未复制 `webgpu-virtual-mesh` 代码/着色器/资产；CLI 复用本仓既有的 `tools/vgm-offline/vgc-codec.mjs`（VGC1 编解码，#1060 Phase A 原创实现，见 `docs/virtual-mesh-codec.md`），预览/主视口复用既有 `@feng3d/virtual-mesh` 运行时与 `@feng3d/webgpu` 设备；小型资产 `citadel_128.vgm`（仓库既有入库预览资产）与 `cube.vgm`（仓库既有测试夹具）来源/许可见 `docs/virtual-mesh-compliance.md`。
- 截图/证据/临时项目只位于本机 `tmp/`（不提交仓库，AGENTS.md §18.2）；文档与脚本不含本地绝对路径。
