# GLSL 参考样本归档（79 个）

> 状态：**历史归档（2026-12 归档，issue #885）**，不再作为执行依据。
>
> 这些文件**不参与构建、不进入发布包、不作为翻译基准**，每个文件首行均已标注
> 「历史参考样本」。着色器的唯一源是 TSL（[`packages/feng3d/src/shaders/tsl/`](../../../packages/feng3d/src/shaders/tsl/)
> 及各材质生成模块），规范见 [AGENTS.md](../../../AGENTS.md) §9。
>
> **不要新增或改写这些 `.glsl`**（新着色器一律走 TSL）。若要对照历史实现，
> 请按下方映射表找到当前生效的 TSL 源，以 TSL 为准。

## 一、归档规则

- 归档前的路径是 `packages/feng3d/src/<相对路径>`；
- 归档后的路径是 `docs/archive/shaders/feng3d/<相对路径>`（**原相对子目录结构完整保留**）；
- 79 个文件全部用 `git mv` 移动，git 历史可追溯；
- feng3d 发布包对 `.glsl` 的排除（`packages/feng3d/package.json` 的 `"!src/**/*.glsl"`）
  **保留不回退**——即使误加回 `src/` 也会被排除在 npm 包外（第一批 #713）。

## 二、数量与分布

| 原目录 | 数量 | 说明 |
|---|---|---|
| `shaders/*.glsl`（含 `postEffect/`） | 15 | 旧 WebGL 时代的整段着色器（材质 / 渲染器 / 后处理） |
| `shaders/modules/*.glsl` | 50 | 被整段着色器 `#include` 的模块 |
| `materials/**/*.glsl` | 14 | 7 个旧材质各自的 vertex / fragment |
| **合计** | **79** | |

映射结果：**67 个**能对应到现役 TSL 源；**12 个**无对应物（对应渲染路径未迁 TSL、
在 WebGPU 下已由其他机制取代、或本来就是未被使用的历史变体），表中标注
「无对应物 / 仅参考」。

## 三、`.glsl` → TSL 源映射表

> 表中「归档路径」相对 `docs/archive/shaders/feng3d/`；「TSL 源」相对仓库根。
> 映射依据是**真实文件名与 import / 组合关系**（TSL 文件头部与步骤注释里保留了
> 被翻译的模块名，例如 `standardFragment.ts` 的 `// ---- alphatest_frag ----`）。

### 3.1 旧材质整段着色器（14）

| 归档路径 | TSL 源 | 说明 |
|---|---|---|
| `materials/color/color.vertex.glsl` | `packages/feng3d/src/shaders/tsl/colorMaterial.ts` | `getColorShaderWGSL()` 的 vertex |
| `materials/color/color.fragment.glsl` | `packages/feng3d/src/shaders/tsl/colorMaterial.ts` | 同文件 fragment |
| `materials/point/point.vertex.glsl` | `packages/feng3d/src/shaders/tsl/pointMaterial.ts` | `getPointShaderWGSL()` |
| `materials/point/point.fragment.glsl` | `packages/feng3d/src/shaders/tsl/pointMaterial.ts` | 同文件 |
| `materials/segment/segment.vertex.glsl` | `packages/feng3d/src/shaders/tsl/segmentMaterial.ts` | `getSegmentShaderWGSL()` |
| `materials/segment/segment.fragment.glsl` | `packages/feng3d/src/shaders/tsl/segmentMaterial.ts` | 同文件 |
| `materials/skybox/skybox.vertex.glsl` | `packages/feng3d/src/shaders/tsl/skybox.ts` | `getSkyBoxShaderWGSL()` |
| `materials/skybox/skybox.fragment.glsl` | `packages/feng3d/src/shaders/tsl/skybox.ts` | 同文件 |
| `materials/standard/standard.vertex.glsl` | `packages/feng3d/src/shaders/tsl/standardVertex.ts` | 蒙皮 / 形变变体见 `tsl/skeleton.ts`、`tsl/morph.ts` |
| `materials/standard/standard.fragment.glsl` | `packages/feng3d/src/shaders/tsl/standardFragment.ts` | 光照见 `standardLightingMain.ts` / `standardLightingPars.ts`，雾见 `standardFogMain.ts` |
| `materials/texture/texture.vertex.glsl` | `packages/feng3d/src/shaders/tsl/textureMaterial.ts` | `getTextureShaderWGSL()` |
| `materials/texture/texture.fragment.glsl` | `packages/feng3d/src/shaders/tsl/textureMaterial.ts` | 同文件 |
| `materials/meshPhong/meshPhong.vertex.glsl` | 无对应物 / 仅参考 | 当前引擎无 Phong 材质；同类光照由 standard 材质覆盖 |
| `materials/meshPhong/meshPhong.fragment.glsl` | 无对应物 / 仅参考 | 同上 |

### 3.2 整段着色器（15）

| 归档路径 | TSL 源 | 说明 |
|---|---|---|
| `shaders/shadow.vertex.glsl` | `packages/feng3d/src/shaders/tsl/shadow.ts` | `ShadowRenderer` 的 vertex-only 深度管线 |
| `shaders/shadow.fragment.glsl` | 无对应物 / 仅参考 | WebGPU 直接写深度纹理，不再把深度打包成 RGBA；`ShadowRenderer` 只用 vertex 着色器 |
| `shaders/terrain.vertex.glsl` | `packages/feng3d/src/shaders/tsl/standardVertex.ts` | `TerrainMaterial` 直接复用 `standardVertexWGSL` |
| `shaders/terrain.fragment.glsl` | `packages/terrain/src/terrainFragment.ts` | 组合 `tsl/standardFragment.ts` + splat 混合 |
| `shaders/Particles_Additive.vertex.glsl` | `packages/feng3d/src/shaders/particleMaterial.ts` | 公共粒子顶点逻辑；加性混合改由 `ParticleMaterial.blend`（BlendState）表达 |
| `shaders/Particles_Additive.fragment.glsl` | `packages/feng3d/src/shaders/particleMaterial.ts` | 同文件；`u_TintColor` 见 `materials/ParticleMaterial.ts` |
| `shaders/Particles_AlphaBlendedPremultiply.vertex.glsl` | `packages/feng3d/src/shaders/particleMaterial.ts` | 同上；预乘 alpha 由 BlendState 表达 |
| `shaders/Particles_AlphaBlendedPremultiply.fragment.glsl` | `packages/feng3d/src/shaders/particleMaterial.ts` | 同上 |
| `shaders/mouse.vertex.glsl` | 无对应物 / 仅参考 | GPU 拾取已由 CPU 射线（`Mouse3DManager` + `Raycaster`）取代，`MouseRenderer` 为空实现 |
| `shaders/mouse.fragment.glsl` | 无对应物 / 仅参考 | 同上 |
| `shaders/outline.vertex.glsl` | 无对应物 / 仅参考 | `OutlineRenderer` 为空实现（待接入 WebGPU 渲染路径） |
| `shaders/outline.fragment.glsl` | 无对应物 / 仅参考 | 同上 |
| `shaders/wireframe.vertex.glsl` | 无对应物 / 仅参考 | `WireframeRenderer` 为空实现（待接入 WebGPU 渲染路径） |
| `shaders/wireframe.fragment.glsl` | 无对应物 / 仅参考 | 同上 |
| `shaders/postEffect/fxaa.fragment.glsl` | 无对应物 / 仅参考 | 后处理链尚未迁移 TSL |

### 3.3 着色器模块（50）

#### 顶点侧（17）

| 归档路径 | TSL 源 | 说明 |
|---|---|---|
| `shaders/modules/position_pars_vert.glsl` | `packages/feng3d/src/shaders/tsl/standardVertex.ts` | `attribute a_position` |
| `shaders/modules/position_vert.glsl` | `packages/feng3d/src/shaders/tsl/standardVertex.ts` | `// position_vert` 步骤 |
| `shaders/modules/normal_pars_vert.glsl` | `packages/feng3d/src/shaders/tsl/standardVertex.ts` | `attribute a_normal` |
| `shaders/modules/normal_vert.glsl` | `packages/feng3d/src/shaders/tsl/standardVertex.ts` | 法线属性读取 |
| `shaders/modules/tangent_pars_vert.glsl` | `packages/feng3d/src/shaders/tsl/standardVertex.ts` | `attribute a_tangent` |
| `shaders/modules/tangent_vert.glsl` | `packages/feng3d/src/shaders/tsl/standardVertex.ts` | 切线属性读取 |
| `shaders/modules/normalmap_pars_vert.glsl` | `packages/feng3d/src/shaders/tsl/standardVertex.ts` | `u_ITModelMatrix` 与法线 / 切线 varying |
| `shaders/modules/normalmap_vert.glsl` | `packages/feng3d/src/shaders/tsl/standardVertex.ts` | `// normalmap_vert` 步骤（含副切线） |
| `shaders/modules/uv_pars_vert.glsl` | `packages/feng3d/src/shaders/tsl/standardVertex.ts` | `attribute a_uv` / `varying uv` |
| `shaders/modules/uv_vert.glsl` | `packages/feng3d/src/shaders/tsl/standardVertex.ts` | `// uv_vert` 步骤（`textureMaterial.ts` 亦有 UV 传递） |
| `shaders/modules/color_pars_vert.glsl` | `packages/feng3d/src/shaders/tsl/standardVertex.ts` | `a_color` / `varying color`；`colorMaterial.ts`、`segmentMaterial.ts` 有同名逻辑 |
| `shaders/modules/color_vert.glsl` | `packages/feng3d/src/shaders/tsl/standardVertex.ts` | 同上 |
| `shaders/modules/worldposition_pars_vert.glsl` | `packages/feng3d/src/shaders/tsl/standardVertex.ts` | `u_modelMatrix` / `varying worldPosition` |
| `shaders/modules/worldposition_vert.glsl` | `packages/feng3d/src/shaders/tsl/standardVertex.ts` | `// worldposition_vert` 步骤 |
| `shaders/modules/project_pars_vert.glsl` | `packages/feng3d/src/shaders/tsl/standardVertex.ts` | `u_viewProjection` |
| `shaders/modules/project_vert.glsl` | `packages/feng3d/src/shaders/tsl/standardVertex.ts` | `// project_vert` 步骤 |
| `shaders/modules/lights_vert.glsl` | `packages/feng3d/src/shaders/tsl/standardVertex.ts` | `// shadow_vert`：写 `v_shadowPos`（原方向光 / 聚光阴影坐标） |

#### 顶点侧：蒙皮 / 点尺寸 / 粒子 / 灯光声明（7）

| 归档路径 | TSL 源 | 说明 |
|---|---|---|
| `shaders/modules/skeleton_pars_vert.glsl` | `packages/feng3d/src/shaders/tsl/skeleton.ts` | `createSkeletonUniforms()`（骨骼矩阵 uniform） |
| `shaders/modules/skeleton_vert.glsl` | `packages/feng3d/src/shaders/tsl/skeleton.ts` | `createSkinPositionFunc()` |
| `shaders/modules/pointsize_pars_vert.glsl` | `packages/feng3d/src/shaders/tsl/pointMaterial.ts` | `u_PointSize` |
| `shaders/modules/pointsize_vert.glsl` | `packages/feng3d/src/shaders/tsl/pointMaterial.ts` | NDC 屏幕空间点尺寸展开 |
| `shaders/modules/particle_pars_vert.glsl` | `packages/feng3d/src/shaders/particleMaterial.ts` | `a_particle_*` 实例属性与粒子 uniform |
| `shaders/modules/particle_vert.glsl` | `packages/feng3d/src/shaders/particleMaterial.ts` | 粒子缩放 / 旋转 / 公告板 / uv 翻转 |
| `shaders/modules/lights_pars_vert.glsl` | `packages/feng3d/src/shaders/tsl/standardLightingPars.ts` | `ShadowUniforms` 声明（片元侧经 `pars.shadowData`；顶点侧 `standardVertex.ts` 内有同布局的 `ShadowVPUniforms`） |

#### 片元侧（26）

| 归档路径 | TSL 源 | 说明 |
|---|---|---|
| `shaders/modules/color_pars_frag.glsl` | `packages/feng3d/src/shaders/tsl/standardFragment.ts` | `varying color`（location 5） |
| `shaders/modules/color_frag.glsl` | `packages/feng3d/src/shaders/tsl/standardFragment.ts` | `// ---- color_frag ----` |
| `shaders/modules/normal_pars_frag.glsl` | `packages/feng3d/src/shaders/tsl/standardFragment.ts` | 法线 / 切线 / 副切线 varying |
| `shaders/modules/normal_frag.glsl` | `packages/feng3d/src/shaders/tsl/standardFragment.ts` | `// ---- normal_frag ----` |
| `shaders/modules/diffuse_pars_frag.glsl` | `packages/feng3d/src/shaders/tsl/standardFragment.ts` | `u_diffuse` / `s_diffuse` |
| `shaders/modules/diffuse_frag.glsl` | `packages/feng3d/src/shaders/tsl/standardFragment.ts` | `// ---- diffuse_frag ----` |
| `shaders/modules/alphatest_pars_frag.glsl` | `packages/feng3d/src/shaders/tsl/standardFragment.ts` | `StandardUniforms.u_alphaThreshold` |
| `shaders/modules/alphatest_frag.glsl` | `packages/feng3d/src/shaders/tsl/standardFragment.ts` | `// ---- alphatest_frag ----`（`discard`） |
| `shaders/modules/envmap_pars_frag.glsl` | `packages/feng3d/src/shaders/tsl/standardFragment.ts` | `s_envMap` / `u_reflectivity` / `envmapMethod` |
| `shaders/modules/envmap_frag.glsl` | `packages/feng3d/src/shaders/tsl/standardFragment.ts` | `// ---- envmap_frag ----` |
| `shaders/modules/specular_pars_frag.glsl` | `packages/feng3d/src/shaders/tsl/standardFragment.ts` | `u_specular` / `u_glossiness` / `s_specular` |
| `shaders/modules/specular_frag.glsl` | `packages/feng3d/src/shaders/tsl/standardLightingMain.ts` | `// ---- specular_frag ----` |
| `shaders/modules/ambient_pars_frag.glsl` | `packages/feng3d/src/shaders/tsl/standardFragment.ts` | `u_ambient`（`u_sceneAmbientColor` 在 `tsl/uniforms.ts`） |
| `shaders/modules/ambient_frag.glsl` | `packages/feng3d/src/shaders/tsl/standardLightingMain.ts` | `// ---- ambient_frag ----` |
| `shaders/modules/lights_pars_frag.glsl` | `packages/feng3d/src/shaders/tsl/standardLightingPars.ts` | `// ---- lights_pars_frag: 数据 struct ----` |
| `shaders/modules/lights_frag.glsl` | `packages/feng3d/src/shaders/tsl/standardLightingMain.ts` | `// ---- lights_frag ----`（方向光 / 点光 / 聚光） |
| `shaders/modules/shadowmap_pars_frag.glsl` | `packages/feng3d/src/shaders/tsl/standardLightingPars.ts` | `// ---- shadowmap_pars_frag ----` + `getShadow` |
| `shaders/modules/fog_pars_frag.glsl` | `packages/feng3d/src/shaders/tsl/standardFogMain.ts` | 雾模式常量；`u_fog*` 字段并入 `standardFragment.ts` 的 `StandardUniforms` |
| `shaders/modules/fog_frag.glsl` | `packages/feng3d/src/shaders/tsl/standardFogMain.ts` | `applyStandardFog()`；调用点在 `standardFragment.ts` |
| `shaders/modules/particle_pars_frag.glsl` | `packages/feng3d/src/shaders/particleMaterial.ts` | 粒子片元声明 |
| `shaders/modules/particle_frag.glsl` | `packages/feng3d/src/shaders/particleMaterial.ts` | 粒子 uv 翻转 / 纹理 × 色调 |
| `shaders/modules/terrainDefault_pars_frag.glsl` | `packages/terrain/src/terrainFragment.ts` | `terrainDefault_pars_frag: splat 混合` |
| `shaders/modules/terrain_frag.glsl` | `packages/terrain/src/terrainFragment.ts` | `terrainMethod(diffuseColor, uv)` |
| `shaders/modules/terrain_pars_frag.glsl` | `packages/terrain/src/terrainFragment.ts` | 方法选择；`USE_TERRAIN_MERGE` 分支未迁（见下） |
| `shaders/modules/terrainMerge_pars_frag.glsl` | 无对应物 / 仅参考 | LOD 合并地形未迁 TSL；`packages/terrain/src/TerrainMergeMethod.ts` 仅保留数据类 |
| `shaders/modules/cartoon_pars_frag.glsl` | 无对应物 / 仅参考 | 卡通光照未迁 TSL；`OutlineRenderer` 为空实现 |

## 四、无对应物的 12 个（汇总）

| 原因 | 文件 |
|---|---|
| 对应渲染路径在 WebGPU 下未接（空实现 / 未迁移） | `shaders/outline.{vertex,fragment}.glsl`、`shaders/wireframe.{vertex,fragment}.glsl`、`shaders/postEffect/fxaa.fragment.glsl`、`shaders/modules/cartoon_pars_frag.glsl` |
| 已被其他机制取代 | `shaders/mouse.{vertex,fragment}.glsl`（CPU 射线拾取）、`shaders/shadow.fragment.glsl`（直接写深度纹理） |
| 当前引擎已无该材质 / 该地形分支未迁 | `materials/meshPhong/meshPhong.{vertex,fragment}.glsl`、`shaders/modules/terrainMerge_pars_frag.glsl` |

## 五、一致性

- 归档目录内不再有任何门禁读取这些文件；`packages/feng3d/src` 下 `.glsl` 数量为 **0**；
- npm 发布包 `.glsl` 条目为 **0**（#713 的 `"!src/**/*.glsl"` 排除保持）；
- 归档路径与文件名用 `git mv` 保留历史，可以直接 `git log --follow <归档路径>` 追溯。
