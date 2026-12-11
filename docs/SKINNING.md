# 蒙皮（Skinning）现状与边界

> issue #337 与 issue #96 阶段 3。本文件记录 WGSL 蒙皮的**已落地链路**、**关键约束**与**明确的边界 / 欠账**，
> 避免读者按"看起来该支持"去推断完成度。

## 数据链（已落地）

1. **顶点属性**：`CustomGeometry` 的 `positions` / `a_skinIndices` / `a_skinWeights` /
   `a_skinIndices1` / `a_skinWeights1` 经 computed 桥接到顶点属性表
   （`packages/feng3d/src/geometry/CustomGeometry.ts`）。
2. **glTF 加载**：`JOINTS_0`/`WEIGHTS_0` 与 `JOINTS_1`/`WEIGHTS_1` 解析到上述字段
   （`packages/addons/src/loaders/GLTFLoader.ts`），每顶点最多 8 根骨骼。两组的权重会按顶点
   统一归一化到和为 1；发现 `JOINTS_2` 及以上编号时显式报错，不静默丢权重。
3. **骨骼矩阵**：`Skeleton` 提供 `boneNames`/`boneInverses`，
   `SkeletonLogic.globalMatrices` 算出每根骨骼的蒙皮矩阵。
4. **渲染**：`SkinnedMeshRenderer` 的 `beforeRender` 把骨骼矩阵补齐到 `SKIN_MATRIX_COUNT`（150）
   写入 `@group(3) @binding(0)`，并把标准材质顶点着色器换装成蒙皮变体
   （`packages/feng3d/src/shaders/tsl/skeleton.ts`——原 `modules/skeleton.wgsl.ts` 已迁为 TSL、
   `packages/feng3d/src/materials/standardVertexShader.ts`）。

## glTF 骨骼蒙皮与动画（issue #96）

### 支持范围

- `skins`：逐个读取 `joints` 的节点引用并映射为节点名；`inverseBindMatrices` 必须是
  `FLOAT MAT4`，矩阵数量必须与 `joints` 数量一致，元素按 glTF 列主序直接写入
  `Matrix4x4.elements`。省略 `inverseBindMatrices` 时按单位矩阵填充。
- 顶点属性：支持 `JOINTS_0`/`WEIGHTS_0` 与第二组 `JOINTS_1`/`WEIGHTS_1`。
  Joints 只接受 `UNSIGNED_BYTE` / `UNSIGNED_SHORT` 的 `VEC4`；joint 下标必须落在该 skin
  的骨骼范围内。所有已出现的权重组一起校验：不能含负值；总和为正时按顶点统一归一化到 1，
  全零组保持全零并由着色器的零权重分支兜底。
- `animations`：支持 `translation` / `rotation` / `scale`（并保留既有 `weights` 形变通道），
  sampler 的 `input` 必须是 `FLOAT SCALAR`，`output` 必须与目标分量数匹配，关键帧时间严格递增。
- 插值：`LINEAR` / `STEP` / `CUBICSPLINE` 三种方式均保留到运行时 `PropertyClip`。
  CUBICSPLINE 读取 `(inTangent, value, outTangent)` 三元组，切线时间单位随关键帧从秒换算为毫秒，
  再用 Hermite 公式采样。
- 四元数：LINEAR 使用 slerp，`dot < 0` 时翻转终点取最短弧；采样后转换为
  `Object3D.rotation` 所需的欧拉角。CUBICSPLINE 四元数在 4D 分量上做 Hermite，
  端点符号对齐后归一化。

### 与引擎的接入点

1. 带 `node.skin` 的节点同时得到 `SkinnedMeshRenderer` 与 `Skeleton` 组件；几何上的
   `a_skinIndices`/`a_skinWeights`（及第二组）供蒙皮顶点着色器读取。
2. `Skeleton.boneNames` 用于沿场景树查找骨骼节点，`Skeleton.boneInverses` 提供逆绑定姿态；
   `SkeletonLogic.globalMatrices` 产出当前 `jointWorld × inverseBind` 矩阵，交给
   `SkinnedMeshRenderer` 上传。
3. 每个 glTF animation 产出一项 `GLTFResult.animationClips`。把 `Animation` 组件挂到
   `GLTFResult.root`（或具有相同名称路径的祖先/目标节点），`animation` 指向该 clip，即可由
   现有 `AnimationLogic` 驱动节点属性；示例见
   `packages/feng3d/examples/src/animator/GltfSkinningAnimationTest.ts`。

### 阶段 3 已完成、阶段 4 已落地与剩余欠账

- CUBICSPLINE 切线、Hermite 采样与四元数 slerp 已完成（阶段 3）。
- 当前最多支持两组 `JOINTS_n`/`WEIGHTS_n`（每顶点最多 8 根骨骼），第三组及以上显式报错。
  扩展到 4 组需要同步扩展顶点交错布局、TSL 输入与 GPU 缓冲预算。
- 动画混合、遮罩已由 issue #96 阶段 4 落地**纯逻辑混合层**（`AnimationMixer`：多 clip 加权、
  按通道 / 骨骼遮罩、每 clip 独立时间与 `timeScale`），见 [ANIMATION_BLENDING.md](./ANIMATION_BLENDING.md)。
  仍欠：**状态机 / 过渡**（阶段 5）、以及把混合层接成组件（当前 `Animation` 组件一次只播一个 clip）。
- 可视验收：`packages/feng3d/examples/src/animator/SkinningTest.html?stage3=1`
  同时展示 LINEAR+slerp、CUBICSPLINE 和两组关节权重。

## 顶点缓冲布局（关键约束）

WebGPU 默认 `maxVertexBuffers = 8`，而顶点缓冲按"属性数据对象"（同一个 TypedArray 引用）分组
（`packages/webgpu/src/caches/WGPUVertexBufferLayout.ts`）。

标准材质 5 个属性（position / normal / tangent / uv / color）+ 两组蒙皮 4 个属性 = 9 个缓冲，
会让 `CreateRenderPipeline` 直接报 "Vertex buffer count (9) exceeds ... (8)"。
因此 4 个蒙皮属性在 `CustomGeometry` 侧**交错进同一个顶点缓冲**
（`interleaveSkinAttributes`）：每顶点 16 个 float、`arrayStride` 64 字节，
`offset` 0 / 16 / 32 / 48 对应着色器 location 5 / 6 / 7 / 8。归并后蒙皮管线共 **6 个**缓冲。

## 已明确的边界与欠账

- **拾取（issue #59 阶段 1）**：蒙皮顶点在 GPU 侧才定型，`Raycaster` 默认按绑定姿态求交。
  现由 `pickGpuVertexObject` 走 CPU 蒙皮重算 + 三角形求交（无骨骼时回退绑定姿态）；
  方案比较、精度限制与阶段 2（GPU id buffer / 深度回读）见 [GPU_VERTEX_PICKING.md](./GPU_VERTEX_PICKING.md)。
- **法线不参与蒙皮**：与 GLSL 旧源 [`skeleton_pars_vert.glsl`](./archive/shaders/feng3d/shaders/modules/skeleton_pars_vert.glsl) 一致，只蒙皮位置。
  严格来说蒙皮旋转（尤其非均匀缩放）下法线应使用骨骼矩阵的逆转置 3×3 变换；
  当前实现不做，因此蒙皮大形变时光照沿用绑定姿态法线。
  改成蒙皮法线会改变既有场景的逐像素结果，需单独一批并重跑可视基线。
- **只有标准材质有蒙皮变体**：`SkinnedMeshRenderer` 只识别 `standardVertexWGSL`，
  ColorMaterial / TextureMaterial / PointMaterial 等材质的管线不换装——用它们渲染
  `SkinnedMeshRenderer` 时网格随节点刚性移动、不蒙皮。为其他材质补变体需要各材质提供
  蒙皮顶点着色器与顶点输入声明，属后续工作。
- **骨骼数上限**：`SKIN_MATRIX_COUNT = 150`，骨骼矩阵数组长度是 WGSL 编译期常量，
  超出上限的骨骼被截断（glTF 实际模型通常远小于它）。
- **最多两组蒙皮权重**：当前顶点布局与 TSL 着色器固定为 `JOINTS_0/1` + `WEIGHTS_0/1`
  （每顶点最多 8 根骨骼）；加载器对 `JOINTS_2/WEIGHTS_2` 以上编号显式报错。扩展为 4 组需要同步
  扩顶点交错布局、TSL 输入与 GPU 缓冲预算，留作后续。
- **两组关系**：第一组与第二组的权重跨组累加；两组权重和为 0 时 `skinPosition` 原样返回位置
  （顶点属性缺失时引擎零填充为 0 的兜底）。这与 GLSL 旧源略有差异——旧源在权重全 0 时返回
  `(0, 0, 0, position.w)`，即把位置归零；WGSL 侧改为原样返回是有意的健壮性改进。
- **动画混合 / 遮罩 / 状态机**：仍未实现，属于 issue #96 的后续阶段；当前每个 `Animation`
  组件直接采样并写入属性，不做多 clip 混合、骨骼遮罩或状态迁移。

## 验收

- 单测：`packages/feng3d/src/animators/skeleton/SkinnedMeshRenderer.spec.ts`（WGSL 结构、
  location 5–8、管线换装缓存）、`skinningVertexLayout.spec.ts`（交错后 6 个缓冲 ≤ 8、location 0–8）、
  `packages/feng3d/src/geometry/Geometry.spec.ts`（交错布局与缺失组补零）、
  `packages/addons/test/gltfLoaderSkinAttributes.spec.ts`（JOINTS_0/1 解析、两组权重归一化与超限拒绝）、
  `packages/addons/test/gltfStage2SkinAnimation.spec.ts`（LINEAR / STEP / CUBICSPLINE /
  权重与 accessor 错误路径）、
  `packages/addons/test/gltfAnimationInterpolation.spec.ts`（CUBICSPLINE Hermite、
  四元数 slerp / 符号、非法输入）。
- 可视：`packages/feng3d/examples/src/animator/SkinningTest.ts` 与 e2e 基线
  `.verify/examples.spec.ts/SkinningTest.png`；阶段 3 预览加 `?stage3=1`。
  issue #96 阶段 2 的内联 glTF 页面仍为
  `packages/feng3d/examples/src/animator/GltfSkinningAnimationTest.html`。
