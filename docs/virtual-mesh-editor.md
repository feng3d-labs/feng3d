# 虚拟几何编辑器集成（M2 #1062 Phase A + Phase B）：VirtualMeshAsset/组件、主视口虚拟几何、项目导入、检查器控件、序列化与回退

> 状态：**现行**。本文档记录虚拟几何资产（`VirtualMeshAsset`）与场景组件（`VirtualMeshRenderer`）的纯数据声明、编辑器面板（`VirtualMeshView`）与预览控制器、导入/导出/校验 CLI、场景保存/加载往返、回退语义，以及 **Phase B** 交付：编辑器主视口虚拟几何渲染（pass/视口 camera/等价相机变换/多组件实例/增删启用禁用/拾取与真实包围盒）、项目资源导入 UI / 引用解析 / 缩略图、检查器专属资产控件与分组、宿主静态服务 `/virtual-mesh/*` 映射与 HTTP Range 206、主视口虚拟几何控制器生命周期与测试/截图证据。仓库不提交截图/日志/大资产（AGENTS.md §18.2）；小型确定性资产沿用已入库的 `packages/feng3d/examples/resources/virtual-mesh/citadel_128.vgm` 与 `packages/virtual-mesh/test/fixtures/cube.vgm`。

- 关联 issue：[feng3d-labs/feng3d#1062](https://github.com/feng3d-labs/feng3d/issues/1062)（M2 milestone #11；Phase A 已合并 `10540d081`；本批为 **Phase B 主体交付**，合并后 #1062 仍保持 OPEN，剩余 Phase C 项与 #1063/#1064/#1065 分工见 §9）
- 分支：`feat/virtual-mesh-m2p2-editor`（base `origin/master = 83f483d13`）
- 依赖前置（均已合入 master）：`@feng3d/virtual-mesh` 运行时（#1055）、VGC1 编解码（#1060 Phase A）、流式加载（#1059 Phase A）、Hi-Z/Visibility Buffer（#1061 Phase A）、单元测试基线（#1065 Phase A/Phase B）、编辑器 Phase A（#1062 Phase A）
- 代码落点（Phase A 沿用 + Phase B 新增）：
  - `packages/virtual-mesh/src/data/VirtualMeshAsset.ts`：`VirtualMeshAsset` 纯数据、校验、格式/相对路径解析；Phase B 新增可选 `thumbnail`（相对路径或 data URL）；
  - `packages/virtual-mesh/src/data/VirtualMeshComponent.ts`：`VirtualMeshRenderer` 纯数据组件 + Logic 工厂（复用 `RenderableLogic` 回退网格）+ `createVirtualMeshSceneFromRenderer`；Phase B 新增 `setVirtualMeshFallbackSuppressed` / `isVirtualMeshFallbackSuppressed`、`setVirtualMeshRendererRuntimeBounds` / `getVirtualMeshRendererRuntimeBounds`（主视口接管时隐藏回退网格并注入真实资产 AABB，`enabled=false` 仍可见回退网格）；
  - `packages/virtual-mesh/src/logic/VirtualMeshRuntime.ts`：Phase B 新增 `overlay` 选项（颜色附件 `loadOp:'load'` 叠加到已有画面）、`dispose` 幂等并从 view 登记表移除；
  - `packages/editor/src/assets/VirtualMeshAssetFile.ts`：编辑器资源类（`ObjectAsset` 子类，资源文件后缀 `.virtualmesh.json`）；
  - `packages/editor/src/assets/virtualMeshProject.ts`：Phase B 项目导入（浏览器侧写入 `Assets/virtual-mesh` 资产 + 描述 + 确定性 SVG 缩略图）、项目资产清单、引用解析（相对路径/`Assets/`/描述文件）、缩略图读取/占位生成；
  - `packages/editor/src/feng3d/virtualMeshViewport.ts`：Phase B 主视口虚拟几何控制器（扫描场景树、按组件独立运行时 + 辅助 `View`、等价相机 `W' = M^-1 × C`、多组件/增删/禁用/参数实时与重建、回退、快照接口、等待与释放）；
  - `packages/editor/src/feng3d/EditorView.ts`：Phase B 渲染/截帧组合提交（主 View pass + 虚拟几何 overlay pass 单 Submit）、`virtualMeshViewport`、`getVirtualMeshViewportSnapshot`、`waitForVirtualMeshComponent`、`dispose`；
  - `packages/editor/src/feng3d/virtualMeshPreviewScene.ts` / `virtualMeshPreview.ts`：预览纯数据视图与预览控制器（Phase A 沿用）；
  - `packages/editor/src/vue-app/views/VirtualMeshView.{vue,ts}`：面板视图与组合式逻辑（`window.__vmEditor` 自动化接口）；Phase B 增加缩略图/宿主状态/项目资产清单/导入到项目/引用解析/主视口状态区块与调试 API；
  - `packages/editor/src/vue-app/objectview/oav/{OAVVirtualMeshAsset.vue,useOAVVirtualMeshAsset.ts}`：检查器专属资产控件（URL/项目资产选择/缩略图/引用解析/应用/刷新）；
  - `packages/editor/src/configs/objectViewSchema.ts` + `scripts/gen-objectview-schema.mjs` + `generated/dataTypeSchema.ts`：`VirtualMeshRenderer`/`VirtualMeshAsset` 检查器分组与字段配置；schema 生成器纳入 `packages/virtual-mesh/src`（128 类 / 785 字段）；
  - `packages/editor/bin/host/{staticServer.mjs,httpFiles.mjs}` + `serve.mjs`：宿主 `/virtual-mesh/*` 映射项目 `Assets/virtual-mesh`（优先）与构建产物、清单合并、HTTP Range 206（含 `?r=`、416、HEAD），普通静态文件同 Range；
  - `packages/editor/src/vue-app/views/SceneView.vue`：卸载时调用 `EditorView.dispose`（释放主视口虚拟几何运行时/渲染循环）；拾取集合纳入 `VirtualMeshRenderer`（真实资产包围盒）；
  - `packages/editor/src/plugins/builtinPanels.ts`：`VIRTUAL_MESH_PLUGIN`（面板 id `virtualMesh`，落位 `bottom` order 3，选中 `VirtualMeshRenderer` 自动打开）；
  - `packages/editor/vite.config.js`：`virtualMeshAssetsPlugin`（dev/preview `/virtual-mesh/*` 静态 + HTTP Range 206 + 按需 `.vgc` 编码；`manifest.json`；build 只打包 ≤8 MiB 的入库小资产）；
  - `tools/vgm-offline/virtual-mesh-import.mjs`：导入 / 导出 / 校验 CLI（调用既有 `vgc-codec.mjs` 打包）；
  - `scripts/virtual-mesh-editor-verify.mjs`：Phase A headless 验收脚本；`scripts/virtual-mesh-editor-phaseb-verify.mjs`：Phase B headless 验收脚本（宿主 Range + 主视口/变换/多组件/拾取/检查器/导入/生命周期/诊断）。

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
- WebGPU 设备优先复用当前 `EditorView` 的 `webgpu`（`getActiveEditorView()`，同页单设备，不干扰主视口）；主视图尚未就绪时自建 `new WebGPU().init()` 并在 `dispose` 时销毁自建实例；
- 控制器的帧循环调用 `webgpu.submit(viewLogic.submit)`（静止场景由 `Submit.version` 跳过编码）；虚拟几何参数写入响应式 `VirtualMeshScene`（`revision` 递增触发重提交）；流式/预算/Worker/Feedback/开关变化重建运行时；失败/关闭切换到回退 `View`（`createFallbackPreviewView`）；
- 自动化接口：面板挂载后暴露 `window.__vmEditor`（`ready/getSnapshot/getPanelState/loadAsset/setParams/setEnabled/setDebugMode/setView/setOrbit/requestRender/mountToScene/reload/waitForConverged/getRuntime/getWebGPU`；Phase B 增加 `refreshProjectAssets/resolveReference/importToProject/getViewportSnapshot/getThumbnailDataUrl`）；URL 参数：`?vmAsset=<url>` 指定初始资产、`?vm-nowebgpu=1` 模拟无 WebGPU。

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

- `scripts/gen-objectview-schema.mjs` 的扫描目录加入 `packages/virtual-mesh/src`（生成产物 128 类型 / 785 字段），`OBJECT_VIEW_CONFIG` 新增：
  - `VirtualMeshRenderer` 分组：`虚拟几何资产` / `虚拟几何渲染`（误差阈值/模型缩放/渲染模式/材质槽）/ `剔除与调试`（调试视图/视锥/背面/遮挡/VisBuffer）/ `流式加载`（streaming/显存预算/Worker)/`行为`（启用）；`asset` 字段覆盖为专属控件 `OAVVirtualMeshAsset`；
  - `VirtualMeshAsset` 分组：`资产引用`（assetUrl/format/name/thumbnail）/`导入元数据`（sourceBytes/sha256/三角形/簇/页/组/LOD/assetId）。
- `OAVVirtualMeshAsset`（`createOAVComponent` 注册）：显示缩略图、资产 URL 输入、项目资产/内置清单下拉、当前元数据（格式/三角形/簇/页/LOD/大小）与解析后的运行期 URL；「应用」写回组件 `asset`（经 `createWriteBridge` 通知引擎响应式），「解析引用」显示 `resolveVirtualMeshRuntimeReference` 结果，「刷新项目资产」重读 `Assets/virtual-mesh`。
- 面板深化：顶部显示缩略图、宿主状态（`Assets/virtual-mesh 可写（Range 206）`/无宿主提示）、引用解析 URL、项目资产下拉；新增「主视口虚拟几何（Phase B）」区块显示 WebGPU/追加 pass 数与每个主视口条目的名称/状态/资产/三角形/簇/LOD/显存/流式 Range/错误；调试 API 与面板状态快照同步暴露。

### 4.6 项目资产导入 UI（Phase B）

- 面板文件选择本地 `.vgm`/`.vgc` → 读取字节、解析元数据并生成确定性占位缩略图、`blob:` 预览；点「导入到项目」调用 `importVirtualMeshToProject` 写入项目（见 §3.1），成功后刷新项目资产列表与缩略图、切换面板与预览到 `virtual-mesh/<file>`、更新解析 URL 与反馈信息（描述/资产/缩略图路径与元数据）、调用 `invalidateAssettree()`；导入成功后消费待导入字节，重复点击不会重复写入。
- 项目资产下拉选择描述或原始文件 → 载入描述元数据/缩略图并预览；检查器资产控件可直接应用项目资产到场景组件，主视口控制器随后按新引用重建运行时（保存/重载后仍能按宿主路由加载）。
- 缩略图证据：面板 `data-testid="vm-thumb"`、检查器 `data-testid="oav-vm-thumb"`；`Assets/virtual-mesh/cube.virtualmesh.thumb.svg` 实测 814 B，导入描述 `cube.vgm` 源头 12 tri / 1 簇、`sha256=76d8adbb…`（439 B 夹具），宿主 `/virtual-mesh/cube.vgm` Range 206 `bytes 0-15/439`。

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
- 既有编辑器单测同步更新面板数（9→10）与 `bottom` 面板顺序（`inspector, animation, terrain, virtualMesh`）；`scripts/editor-slots.mjs` 登记新面板标签「虚拟几何」；`packages/editor/docs/PLUGINS.md` 登记新面板插件与贡献点（`pluginTable.spec.ts` 文档一致性门禁）。
- **Phase B 全量测试/覆盖率实测（2026-12-17，合并 master `b2b896d24`（含 #1089 Phase B 资产世界包）后本机 `npx vitest run --coverage --exclude scripts/test/gateExitCodesRoster.spec.ts`）**：**459 files（457 passed + 2 skipped）/ 5,010 passed + 3 skipped**（排除的无关 `gateExitCodesRoster.spec.ts` 为 Windows 临时目录 EBUSY 已知环境抖动，25 条本机单独跑 25/25 通过；CI Linux 全量口径约 **460 files（458 passed + 2 skipped）/ 5,035 passed + 3 skipped**）；覆盖率：`virtual-mesh` 行 **82.0** / 语句 **79.4** / 分支 **74.5** / 函数 **87.6**（文件 46/49）、`editor` 行 **29.4** / 语句 **29.3** / 分支 **25.8** / 函数 **24.8**（文件 104/204）；全局 **67.94 / 58.64 / 62.16 / 68.93**（语句/分支/函数/行，阈值 `52/42/45/52` 未变）；按包地板通过（`virtual-mesh` 地板 81.08 行 / 78.70 语句 / 74.28 分支 / 86.62 函数，`editor` 地板 25.02 / 24.96 / 21.47 / 22.01 均未下调）；`check-coverage-inflation` 通过（基线 5 个不变）；`coverage-by-package --check` 通过（`docs/CI.md` §1.3 已同步 editor/virtual-mesh 行）；`docs/ARCHITECTURE_V2.md` §3.1 marker 同步为 128 类型 / 785 字段。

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

## 7. 已知限制与后续（Phase C / 其他 issue）

| 限制/风险 | 影响 | 后续 |
|---|---|---|
| 主视口 overlay 使用运行时自有 `depth32float`，**不与场景主 pass/地面网格/其它虚拟几何组件共享深度**（颜色 `loadOp:'load'` 叠加，绘制顺序为场景遍历顺序） | 虚拟几何不会遮挡或被现有网格正确遮挡；多虚拟几何组件互相遮挡依赖顺序；光照方向固定模型空间 `(0,1,0)`，组件旋转时高光/明暗不随世界光向旋转 | **Phase C**：与主 View 共享深度/阴影/后处理统一（与 #1061 画质进阶衔接）；或在运行时加入模型矩阵与场景深度接入 |
| 多组件各自独立运行时、独立解码/上传全量资产页池（无共享实例缓存/共享页池） | 多组件同资产重复显存/加载时间；大资产/多资产内存压力 | **Phase C/#1063**：资产实例缓存/共享页池/多资产世界包（#1059B/#1060B 分工外不重复） |
| 主视口面板状态区块为同步快照（加载统计/显存/流式/pass/帧数/错误），未在主视口做异步 GPU 选层/簇/LOD/遮挡回读（GPU 统计仍由面板预览运行时 `readGpuStats` 展示） | 主视口条目的簇/LOD/剔除明细需选中面板预览或在面板查看 | **Phase C**：主视口异步节流回读与 HUD；或合并两套统计源 |
| 资源管理器完整缩略图网格/右键导入菜单/`assetId` 间接引用未做；当前为面板/检查器项目资产列表与导入、资源树文件可见、相对/描述引用解析 | 项目资产选择入口在面板/检查器而非资源浏览器缩略图墙 | **Phase C/#1064**：资源浏览器集成与缩略图缓存策略 |
| 预览控制器在编辑器主视图未就绪时仍可能自建设备（Phase A 回退逻辑未改）；主视口控制器已完全复用编辑器 WebGPU 且卸载释放 | 极端布局下预览仍多一个设备 | **Phase C**：统一设备注入/生命周期 |
| 无宿主（dev/静态 Pages 只读）时「导入到项目」disabled + 提示；只读预览不能保存/加载项目场景/写资产 | 线上预览仅验证加载/主视口/检查器内置资产，不验证磁盘导入 | #1064 文档/站点说明；本地宿主验收见 §6.3 |
| 浏览器验收仅 `citadel_128`（2.36 MiB）与 `cube.vgm`（439 B）；大资产在编辑器主视口未实测 | 大资产加载/显存/交互时延未实测 | **#1063** 大资产基准/跨 GPU/e2e 视觉基线；**#1065** 边缘单测 |
| 真实无 GPU 环境编辑器主界面本身无法渲染；无 WebGPU 回退仅在面板（`?vm-nowebgpu=1`）与控制器单测覆盖 | 主视口无设备时释放运行时并恢复回退网格（受限于主界面无 WebGPU） | **#1065** 边缘覆盖 / **#1064** 回退文档 |
| 默认布局下面板位于右侧窄栏，新增缩略图/主视口区块后统计区仍需滚动（可拖拽 Splitter 加宽） | 面板初始可用宽度约 270 px | 体验优化/用户布局偏好 |

## 8. 与现状 / VM 参考对照与口径差异

- **与 feng3d 现状**：`VirtualMeshScene` / `createVirtualMeshRuntime`（#1055+#1059+#1061）保持兼容接口；Phase B 仅新增可选 `overlay` 与更安全的 `dispose`、组件运行时附加（回退抑制/真实包围盒）与编辑器侧控制器/项目资产/检查器/宿主路由；`AssetType` 新增 `virtualMesh`；编辑器插件清单新增 `VIRTUAL_MESH_PLUGIN`（面板数 9→10）；schema 生成器纳入 `packages/virtual-mesh/src`（128 类型 / 785 字段）；既有 `MeshRenderer`/`ForwardRenderer`/场景序列化/Editor 门禁未破坏，Phase A 25 条 + Phase B 新增 27 条单测与 51/57 项 headless 均通过。
- **与 VM 参考（webgpu-virtual-mesh @ `563e2b04`）**：VM 参考仓是运行时/离线管线原型，**没有编辑器集成**（无资产资源类型、无编辑器组件/面板/场景保存加载流程），因此**编辑器集成维度为 N/A，不做 1:1 对照**；Phase B 同样未复制其代码/着色器/资产（许可按非商用口径记录，见 `docs/virtual-mesh-compliance.md`）。可对照的仅有运行时指标口径（与 #1059/#1061 一致，不与 VM 宣传数字混用）。

## 9. 分工与关闭口径

- 本批（#1062 Phase B）负责：主视口虚拟几何渲染 pass/等价相机变换/多组件/增删启禁/拾取与真实包围盒；项目导入 UI/引用解析/确定性缩略图；检查器专属控件与面板深化；宿主 `/virtual-mesh/*` 映射与 Range 206（含 Pages 实测）；主视口控制器/Runtime/场景视图生命周期；对应单测（27 条）/headless 验收（57 项）/文档/截图证据/Draft PR。
- 不重复：**#1063** 负责 e2e 视觉基线、CI 资产构建、跨 GPU/浏览器性能基准（本批未新增 workflow，复用既有 editor build/测试套件）；**#1065 Phase B/C** 负责流式/编解码/画质边缘单测清单（本批只补 #1062 自身 27 条新增单测与验收脚本）；**#1060B/#1059B/#1061** 负责多资产世界包/贴图/阴影/遮挡画质进阶；**#1064** 负责发布/文档收口（本批 docs 更新本文 + README 索引 + 必要现状说明 + CI 覆盖率表/ARCHITECTURE_V2 计数）。
- **关闭口径**：Phase B 交付合并后 **#1062 仍保持 OPEN**（AC-1 主视口/导入/检查器/宿主 Range 已闭合，剩余 Phase C 项见 §7：深度/阴影统一、多组件共享池、资源浏览器完整缩略图、主视口 GPU 回读、设备统一、大资产基准等）；条目 **#125 合并后关闭**（本批 PR Refs #1062 不关闭 issue）。

## 10. 许可与来源声明

- 本批（Phase A + Phase B）新增代码（`VirtualMeshAsset.ts`、`VirtualMeshComponent.ts`、`VirtualMeshRuntime.ts` 的 overlay/dispose 增量、`VirtualMeshAssetFile.ts`、`virtualMeshProject.ts`、`virtualMeshViewport.ts`、`virtualMeshPreviewScene.ts`、`virtualMeshPreview.ts`、`VirtualMeshView.{vue,ts}`、`OAVVirtualMeshAsset.vue`/`useOAVVirtualMeshAsset.ts`、`EditorView.ts`/`SceneView.vue` 增量、宿主 `staticServer.mjs`/`httpFiles.mjs`/`serve.mjs` Range 路由、`virtual-mesh-import.mjs`、`virtual-mesh-editor-{verify,phaseb-verify}.mjs`、测试/文档）均为 feng3d 原创（MIT）。
- 未复制 `webgpu-virtual-mesh` 代码/着色器/资产；CLI 复用本仓既有的 `tools/vgm-offline/vgc-codec.mjs`（VGC1 编解码，#1060 Phase A 原创实现，见 `docs/virtual-mesh-codec.md`），预览/主视口复用既有 `@feng3d/virtual-mesh` 运行时与 `@feng3d/webgpu` 设备；小型资产 `citadel_128.vgm`（仓库既有入库预览资产）与 `cube.vgm`（仓库既有测试夹具）来源/许可见 `docs/virtual-mesh-compliance.md`。
- 截图/证据/临时项目只位于本机 `tmp/`（不提交仓库，AGENTS.md §18.2）；文档与脚本不含本地绝对路径。
