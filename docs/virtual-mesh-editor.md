# 虚拟几何编辑器集成（M2 #1062 Phase A）：VirtualMeshAsset/组件、导入导出、编辑器面板、序列化与回退

> 状态：**现行**。本文档记录虚拟几何资产（`VirtualMeshAsset`）与场景组件（`VirtualMeshRenderer`）的纯数据声明、编辑器面板（`VirtualMeshView`）与预览控制器、导入/导出/校验 CLI、场景保存/加载往返、回退语义、测试与 headless 验收步骤及数据、与 #1063/#1064/#1065 的分工和 Phase B 剩余项。仓库不提交截图/日志/大资产（AGENTS.md §18.2）；小型确定性资产沿用已入库的 `packages/feng3d/examples/resources/virtual-mesh/citadel_128.vgm`。

- 关联 issue：[feng3d-labs/feng3d#1062](https://github.com/feng3d-labs/feng3d/issues/1062)（M2 milestone #11；本批为 **Phase A 最小闭环**，合并后 #1062 保持 OPEN，#1063/#1064/#1065 分工见 §9）
- 工作树/分支：`feat/virtual-mesh-m2-editor`（base `origin/master = 30b1aeb3`）
- 依赖前置（均已合入 master）：`@feng3d/virtual-mesh` 运行时（#1055）、VGC1 编解码（#1060 Phase A）、流式加载（#1059 Phase A）、Hi-Z/Visibility Buffer（#1061 Phase A）、单元测试基线（#1065 Phase A）
- 代码落点：
  - `packages/virtual-mesh/src/data/VirtualMeshAsset.ts`：`VirtualMeshAsset` 纯数据、校验、格式/相对路径解析；
  - `packages/virtual-mesh/src/data/VirtualMeshComponent.ts`：`VirtualMeshRenderer` 纯数据组件 + Logic 工厂（复用 `RenderableLogic` 回退网格）+ `createVirtualMeshSceneFromRenderer`；
  - `packages/editor/src/assets/VirtualMeshAssetFile.ts`：编辑器资源类（`ObjectAsset` 子类，资源文件后缀 `.virtualmesh.json`）；
  - `packages/editor/src/feng3d/virtualMeshPreviewScene.ts` / `virtualMeshPreview.ts`：预览纯数据视图（虚拟几何 pass 序列 / 回退 `MeshRenderer` 视图）与预览控制器；
  - `packages/editor/src/vue-app/views/VirtualMeshView.{vue,ts}`：面板视图与组合式逻辑（`window.__vmEditor` 自动化接口）；
  - `packages/editor/src/plugins/builtinPanels.ts`：`VIRTUAL_MESH_PLUGIN`（面板 id `virtualMesh`，落位 `bottom` order 3，选中 `VirtualMeshRenderer` 自动打开）；
  - `packages/editor/vite.config.js`：`virtualMeshAssetsPlugin`（dev/preview `/virtual-mesh/*` 静态 + HTTP Range 206 + 按需 `.vgc` 编码；`manifest.json`；build 只打包 ≤8 MiB 的入库小资产）；
  - `tools/vgm-offline/virtual-mesh-import.mjs`：导入 / 导出 / 校验 CLI（调用既有 `vgc-codec.mjs` 打包）；
  - `scripts/virtual-mesh-editor-verify.mjs`：headless Chrome 验收脚本。

## 1. 目标、范围与非目标

**目标**：让虚拟几何资产与组件进入 feng3d/editor 工作流——资产可导入/引用/校验、组件可挂载并在场景中保存/加载、面板可预览与调参并显示簇/LOD/显存/流式状态、关闭虚拟几何或无 WebGPU 时有明确回退且不破坏既有编辑器功能与门禁。

**范围（Phase A 最小闭环）**：
1. `VirtualMeshAsset` 纯数据资产声明（引用 `.vgm`/`.vgc`、相对路径、导入元数据、校验）+ `VirtualMeshRenderer` 场景组件（streaming/预算/workers/feedback、errorThresholdPx、modelScale、debugMode、mode、4 个剔除/调试开关、materialCount、enabled + 回退网格 `geometry`/`material`）。
2. 纯数据序列化/反序列化往返与场景保存/加载（含资产相对路径引用与回退几何/材质）；编辑器资源类 `VirtualMeshAssetFile`（`AssetType.virtualMesh`，`.virtualmesh.json`）。
3. 导入/导出/校验 CLI：`.vgm`/`.vgc` 源 → 资产目录 + `VirtualMeshAsset` 描述（可 `--pack` 生成 VGC1 `.vgc`）；`--export` 复制/重写描述；`--verify` 校验描述 + 文件大小/sha256/头计数。
4. 编辑器面板：加载 `.vgm`/`.vgc` 或本地文件预览、可用资产清单、簇/LOD/页/GPU 选中与剔除/显存/流式/诊断显示、参数与调试视图实时生效、视角预设/轨道操作、挂载/更新 `VirtualMeshRenderer` 组件、选中组件自动同步。
5. 回退：`enabled=false` → 现有网格渲染视图（`MeshRenderer` + ForwardRenderer）；资产/运行时失败 → 回退网格并记录原因；无 WebGPU → 明确提示、不崩溃；面板预览不干扰编辑器主视口（复用编辑器共享设备或自建设备，独立 `View`）。
6. 测试/文档/证据：单元测试（资产/组件/往返/路径/面板接线/预览纯函数）、headless 验收脚本 51 项、截图与数据记录。

**非目标（留 Phase B / 其他 issue）**：
- 编辑器主视口直接以虚拟几何 pass 渲染 `VirtualMeshRenderer`（含挂在 Object3D 上的变换/多组件/拾取/阴影统一）；Phase A 组件在场景中以回退网格（默认 Cube + StandardMaterial）呈现，实时虚拟几何预览在面板内完成。
- 面板内"导入并写入项目资源树"的完整 UI（Phase A 本地文件用于预览；写入项目走 CLI，并可用资源菜单创建 `VirtualMeshAsset` 描述）；完整资产引用解析（`assetId` 间接引用/资源浏览器缩略图/右键菜单）留 Phase B。
- 多组件共享页池/资产实例缓存、面板持久化布局、属性检查器专属控件；`VirtualMeshRenderer` 在属性面板走通用字段回退展示。
- 大资产（`citadel_1024.vgm` 等）入库/浏览器实测（#1063 大资产基准）；e2e 视觉基线/跨 GPU 性能矩阵（#1063）；npm 发布与站点文档收口（#1064）；完整边缘单测清单（#1065 Phase B/C）。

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
- 自动化接口：面板挂载后暴露 `window.__vmEditor`（`ready/getSnapshot/getPanelState/loadAsset/setParams/setEnabled/setDebugMode/setView/setOrbit/requestRender/mountToScene/reload/waitForConverged/getRuntime/getWebGPU`）；URL 参数：`?vmAsset=<url>` 指定初始资产、`?vm-nowebgpu=1` 模拟无 WebGPU。

## 5. 回退语义

| 条件 | 预览行为 | 场景组件行为 |
|---|---|---|
| `enabled=false`（面板关闭虚拟几何） | 释放虚拟几何运行时，切换到现有 `MeshRenderer` + ForwardRenderer 回退视图（默认回退几何/材质或组件上的回退几何/材质），状态 `fallback` + 原因 `虚拟几何已关闭（enabled=false）` | 组件仍以回退网格渲染（`RenderableLogic`），不显示虚拟几何 |
| 资产缺失/损坏/运行时初始化异常 | `createVirtualMeshRuntime` 抛错被捕获 → 回退网格视图并记录 `fallbackReason`，不产生未捕获异常 | 同上（回退网格） |
| 流式不可用（非 VGC1 / 服务端不支持 Range / 错误） | 运行时按其 `fallbackToStatic` 回退整包静态加载；面板流式区块显示 `fallback.reason` 与 `active=false` | 同运行时 |
| 无 WebGPU（真实环境或 `?vm-nowebgpu=1`） | 状态 `nowebgpu` + 明确提示「无 WebGPU：无法渲染（已明确提示，未崩溃）」，不创建设备/不渲染 | 引擎本身 WebGPU-only；编辑器主界面同样无法渲染 |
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

- `packages/virtual-mesh/test/editorAsset.spec.ts`（9 条）：`VirtualMeshAsset` 默认值/校验逐项错误/格式嗅探/路径归一化与基准解析（文件路径、页面 URL、绝对路径、blob）/序列化往返；`VirtualMeshRenderer` 默认参数与场景映射/参数写入响应式派生/回退网格（Renderable 包围盒+renderObject）/场景保存加载往返（含相对路径与嵌套组件）/相对路径引用解析；覆盖“缺 `geometry`/`material` 的旧数据由工厂补齐”回归。
- `packages/editor/test/virtualMeshPanel.spec.ts`（11 条）：面板插件清单（标签键/落位 `bottom` order 3/图标/独立插件开关/选中 `VirtualMeshRenderer` 自动打开/视图文件存在）/中英文 i18n 键完整/`VirtualMeshAssetFile` 注册与默认数据/纯数据往返/预览场景纯函数（轨道相机、VM 视图 pass、回退视图 MeshRenderer）/`resolvePreviewAssetUrl`。
- `packages/editor/test/virtualMeshPreview.spec.ts`（5 条）：Node 环境覆盖预览控制器控制面（默认参数/快照、轨道钳制、视角预设、自动旋转、空资产/模拟无 WebGPU/无 `navigator.gpu` 的 `nowebgpu` 状态、参数合并与重载触发、`loadRenderer`、帧循环空转、释放、`resolvePreviewAssetUrl`、空统计契约）；真实 WebGPU 渲染由 headless 验收覆盖。
- `packages/editor/test/virtualMeshPreviewIntegration.spec.ts`（#1065 Phase B，5 条）：mock `@feng3d/webgpu` WebGPU 与 `@feng3d/virtual-mesh` 运行时，覆盖共享设备复用/自建设备与释放归属、虚拟几何加载成功与取景、实时参数（派生场景 revision）与重载参数（streaming 选项透传）、回退现有网格渲染/无 WebGPU/初始化失败提示、帧循环画布同步/提交/自动旋转/统计回读与失败/设备 `uncapturederror` 上限 20/提交抛错、流式收敛与并发加载代数取消、`loadRenderer` 透传。
- `packages/editor/test/virtualMeshView.spec.ts`（#1065 Phase B，6 条）：mock Vue 生命周期与预览控制器/选中同步/editorStore，覆盖 `useVirtualMeshPanel` 的 onMounted（清单抓取成功/失败/缺失、`vmAsset`/`vm-nowebgpu`）、`window.__vmEditor` 调试 API、快照同步、本地文件选择（blob/错误/清空）、挂载到选中/新建对象/无场景报错、选中联动参数同步、鼠标拖拽/平移/滚轮/右键菜单/视角预设、卸载清理。
- `packages/virtual-mesh/test/assetEdge.spec.ts` 与 `importCli.spec.ts`（#1065 Phase B 各 4 条）：资产校验/格式嗅探/路径解析边界、组件脏数据与基座成员委托、`tools/vgm-offline/virtual-mesh-import.mjs` 导入/导出/校验 CLI 全部错误分支；并修复 `resolveVirtualMeshAssetUrl` 无斜杠基准路径与预览控制器初始化错误原因被覆盖两处边界缺陷。
- 既有编辑器单测同步更新面板数（9→10）与 `bottom` 面板顺序（`inspector, animation, terrain, virtualMesh`）；`scripts/editor-slots.mjs` 登记新面板标签「虚拟几何」；`packages/editor/docs/PLUGINS.md` 登记新面板插件与贡献点（`pluginTable.spec.ts` 文档一致性门禁）。
- 本批合计新增 **25 条**单测（virtual-mesh 9 + editor 16）；本机全量（排除 Windows 临时目录抖动的无关 `gateExitCodesRoster.spec.ts`，该 spec 单独 23 条通过）**437 files（436 passed + 1 skipped）/ 4,891 passed + 2 skipped**；CI 全量口径为 **438 files（437 passed + 1 skipped）/ 4,914 passed + 2 skipped**；覆盖率实测：`virtual-mesh` 行 **79.4** / 语句 76.5 / 分支 69.4 / 函数 83.3、`editor` 行 **21.3** / 语句 21.3 / 分支 18.1 / 函数 19.5（均高于按包地板，未改动地板基线）；全局 **66.3 / 56.6 / 60.9 / 67.3**（语句/分支/函数/行，阈值 `52/42/45/52` 未变）；`check-coverage-inflation` 通过（基线 5 个不变）、`docs/CI.md` §1.3 表已同步。

### 6.2 Headless 验收（Playwright + 本机 Chrome）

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

## 7. 已知限制与 Phase B 映射

| 限制/风险 | 影响 | 后续 |
|---|---|---|
| 编辑器主视口不直接跑虚拟几何 pass；挂载的 `VirtualMeshRenderer` 在场景中以回退网格（Cube + StandardMaterial）显示 | 场景里看到的是占位网格，实时虚拟几何只在面板预览中显示；不支持对象变换/多组件同时 VM 渲染 | **Phase B**：#1062 后续（编辑器主视口 VM pass 集成/变换同步/多组件页池共享/拾取）；与 #1063 视觉基线衔接 |
| 面板本地文件导入仅用于预览（blob URL），写入项目资源需 CLI；资产资源类已注册但无完整项目资源导入 UI/引用解析 | 编辑器内"一键导入到项目"尚未提供 | **Phase B**：面板调用 `fs.writeFile` + 创建 `VirtualMeshAsset` 资源 + 资源浏览器缩略图/右键导入；#1064 文档 |
| 属性检查器对 `VirtualMeshRenderer` 走通用字段回退展示（无专属控件/分组） | 检查组件的字段可读可改但无专用 UI；面板是主编辑入口 | **Phase B**：objectview 专属配置/控件（若需） |
| Node 宿主静态服务不支持 HTTP Range（dev/preview Vite 中间件支持 206）；GitHub Pages 对 206 支持未实测 | 在宿主静态服务/可能 Pages 上流式会回退整包静态加载（面板显示回退原因，不报错） | **Phase B/#1064**：宿主静态服务支持 Range 或文档指明用 dev/支持 Range 的服务器；Pages 实测 |
| 面板/预览为独立 WebGPU `View`；若主视图未就绪会自建第二设备（同页临时双设备） | 极端布局（关闭场景面板后开虚拟几何面板）下多一个设备；不影响正确性 | **Phase B**：统一设备注入/生命周期 |
| 浏览器验收仅 `citadel_128`（2.36 MiB）；大资产未在编辑器内实测 | 大资产加载/流式在面板内的时延/显存未实测 | **#1063** 大资产基准/跨 GPU；**#1065** 边缘单测 |
| 资产加载失败/损坏的浏览器级回退未逐一截图（仅单测+流式示例覆盖同类路径）；真实无 GPU 环境编辑器主界面本身无法渲染 | 无 WebGPU 时仅面板提示可验证（`?vm-nowebgpu=1` 模拟） | **#1065** 边缘覆盖 / **#1064** 回退文档 |
| 默认布局下面板位于右侧窄栏，统计区需要滚动（可拖拽 Splitter 加宽） | 面板初始可用宽度约 270 px | 体验优化（Phase B/用户布局偏好） |

## 8. 与现状 / VM 参考对照与口径差异

- **与 feng3d 现状**：`VirtualMeshScene` / `createVirtualMeshRuntime`（#1055+#1059+#1061）保持原接口不变；本批只新增纯数据声明/组件/编辑器面板/预览控制器/资源类/CLI 与 Vite 资产中间件；`AssetType` 新增 `virtualMesh` 枚举成员；编辑器插件清单新增 `VIRTUAL_MESH_PLUGIN`（面板数 9→10、`bottom` 顺序更新）。既有 `MeshRenderer`/`ForwardRenderer`/场景序列化/Editor 门禁均未改动；面板预览独立 `View`，不改变编辑器主视口渲染链。
- **与 VM 参考（webgpu-virtual-mesh @ `563e2b04`）**：VM 参考仓是运行时/离线管线原型，**没有编辑器集成**（无资产资源类型、无编辑器组件/面板/场景保存加载流程），因此**编辑器集成维度为 N/A，不做 1:1 对照**；仅借鉴其"资产元数据 + 运行时参数（误差阈值/调试视图/流式/页池预算）分层"的思路，未复制其代码/着色器/资产（许可按非商用口径记录，见 `docs/virtual-mesh-compliance.md`）。可对照的仅有运行时指标口径（与 #1059/#1061 一致，不与 VM 宣传数字混用）。

## 9. 分工与关闭口径

- 本批（#1062 Phase A）负责：资产/组件纯数据、编辑器资源类、导入导出校验 CLI、编辑器面板/预览/回退、场景保存加载往返、对应测试/文档/验收脚本。
- 不重复：**#1063** 负责 e2e 视觉基线、CI 资产构建、跨 GPU/浏览器性能基准（本批未新增 workflow，复用既有 editor build 与测试套件）；**#1065 Phase B/C** 负责后续流式/编解码/画质边缘单测清单（本批只补 #1062 自身 20 条新增单测与验收脚本）；**#1064** 负责发布/文档收口（本批 docs 仅新增本文与最小索引同步）。
- **关闭口径**：Phase A 交付合并后 **#1062 保持 OPEN**，评论 Phase A 交付/Phase B 剩余（主视口 VM 渲染/完整导入 UI/资源引用/面板深化等）；条目 #118 合并后关闭。

## 10. 许可与来源声明

- 本批新增代码（`VirtualMeshAsset.ts`、`VirtualMeshComponent.ts`、`VirtualMeshAssetFile.ts`、`virtualMeshPreviewScene.ts`、`virtualMeshPreview.ts`、`VirtualMeshView.{vue,ts}`、`virtual-mesh-import.mjs`、`virtual-mesh-editor-verify.mjs`、测试/文档）均为 feng3d 原创（MIT）。
- 未复制 `webgpu-virtual-mesh` 代码/着色器/资产；CLI 复用本仓既有的 `tools/vgm-offline/vgc-codec.mjs`（VGC1 编解码，#1060 Phase A 原创实现，见 `docs/virtual-mesh-codec.md`），预览复用既有 `@feng3d/virtual-mesh` 运行时与 `@feng3d/webgpu` 设备；小型资产 `citadel_128.vgm` 为仓库既有入库预览资产（来源/许可见 `docs/virtual-mesh-compliance.md`）。
- 截图/证据/临时项目只位于本机 `tmp/`（不提交仓库，AGENTS.md §18.2）；文档与脚本不含本地绝对路径。
