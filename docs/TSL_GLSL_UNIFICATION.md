# TSL 统一 GLSL / WebGL1–2 能力分层（item213 / PR #1120）

> 状态：待评审（默认策略已恢复为 **opt-in `legacy`**，等合并验证后再另提默认切换）。
> 范围：`@feng3d/tsl` 多目标编译、`@feng3d/webgl` WebGL1/2 能力分层接入、`feng3d` 材质与 `RenderBackend` 接线；
> 含**必要前置** `packages/webgl` 整包恢复（item204，已获负责人授权，详见 §0.2）。
> 分层蓝图见 [ARCHITECTURE_V2.md](./ARCHITECTURE_V2.md)，CI/覆盖率口径见 [CI.md](./CI.md)。

## 0. 范围、前置与诚实声明

### 0.1 本 PR 做什么 / 不做什么

- **做**：同一套 TSL 材质定义生成 WGSL（WebGPU）、GLSL ES 3.00（WebGL2）、GLSL ES 1.00 能力子集（WebGL1）；
  统一布局/精度/渲染状态/管线变体映射；WebGL 能力探测与 WebGL1/2 选择规则；显式降级与错误；
  WebGL2 TSL GLSL 编译/链接失败时的 `console.warn` + 手写 GLSL 显式回退；`RenderBackend` / `BackendSwitchTest` 接线。
- **默认策略**：`getMaterialGlslSource()` 默认 `'legacy'`（历史手写 GLSL），**仅显式** opt-in：
  `setMaterialGlslSource('tsl')`、`new RenderBackend({ glslSource: 'tsl' })` 或示例 URL `?glslSource=tsl`。
  `setMaterialGlslSource('legacy')` 可回滚；WebGL2 的 TSL 编译/链接失败自动回退仅作为 opt-in 下的保护，不替代 opt-in。
- **不做（本 PR 明确不包含）**：
  - 不修改根 `package.json` / 现有子包版本号（根与既有包保持 master 版本；新恢复的 `@feng3d/webgl` 为 `0.1.0` 源码包，不执行 dist/编译产物打包发布）；
  - 不修改任何 `LICENSE` / `THIRD_PARTY_NOTICES` / `CHANGELOG` 文件；
  - 不修改根 `package-lock.json` 的版本号（仅新增 `@feng3d/webgl` workspace 与 `@feng3d/render-api@0.1.0` 依赖条目）；
  - 不执行 npm publish、不推 tag、不修改发布流程/许可证文件；`.github/workflows/release.yml` 仅因新增公共包同步 1 处包数量文案（门禁 `check-package-counts` 要求）；
  - 不涉及 Pi / 手机 P40 / 系统层；未连接、未刷写、未改动相关设备。
- **版本/发布现状核实（合并前，如实记录）**：
  - 公网 npm 上 `feng3d@0.11.2` 与 `@feng3d/webgl@0.11.2` **已存在**（是本 PR 之前已发布的状态，不由本 PR 产生或修改）；
  - 远端仓库当前 **没有** `v0.11.x` git tag（只有早期 `v0.6.x` tag）；本 PR 不打 tag；
  - `npm run release:dry-run -- --force --no-build` 可安全预演，本 PR 只新增 `@feng3d/webgl` 到预演清单（25 个公共包），不调用 npm publish。

### 0.2 必要前置：`packages/webgl` 整包恢复（item204，已授权）

- 本 PR 需要 `@feng3d/webgl` 的真实实现来接线 WebGL1/2 能力分层与 `tslLayout`/`glsl`/`glsl1`/`glslLegacy` 字段；
  master 上没有 `packages/webgl`，因此按负责人已授权的 **item204 必要前置**恢复该包（来源：已发布 npm `@feng3d/webgl@0.1.0` 的 69 个 TS 源文件）。
- 仅恢复接入所需文件：`packages/webgl/src/**`、`packages/webgl/test/**`、`tsconfig.json`、源码发布的 `package.json`、
  `README.md`（不含 `LICENSE`/`CHANGELOG`/构建产物/dist 打包/版本发布脚本）。
- `packages/webgl/types.d.ts` 是给消费方 `strictNullChecks` 类型检查的公共 API 声明门面（运行时仍走 `src/index.ts` 源码），
  避免消费方在严格模式下展开还原的 WebGL1/2 源码报错，同时不引入 dist/lib 发布打包。
- 相关门禁登记（新建包所必需）：`check-layer-direction.mjs`（第 1 层）、`check-feng3d-barrel-exports.mjs`（非桶导出白名单）
  及对应单测 fixture、`package-lock.json` workspace 条目、包数量文案、覆盖率 `webgl` 地板行/文档行。
- 本 PR 不再包含 item204 的版本号提交（0.10.1 / 0.11.x）、13 个 LICENSE/CHANGELOG 改动、release 工作流发布改造、
  dist 打包/`build-dist.mjs`、`.gitignore`/AGENTS 权限模型/示例/编辑器等无关改动。

### 0.3 包体门禁（R9）与依赖去重
- 本 PR 新增同一套 TSL 的 GLSL ES3.00/ES1.00 能力与统一布局生成（`shaderBundle.ts`、`glslCapabilities.ts`）及历史手写 GLSL 回退/材质开关，进入 `logic()` 静态引用面后 core 参考面由 master 的 `403,106 B / 109,956 B`（raw/gzip）增长到 `409,129 B / 113,677 B`（+1.5% / +3.4%），故 `scripts/bundle-size-baseline.json` 按实测同步更新（容差仍为 +2%，天花板 `417,312 B / 115,951 B`，未放宽门槛）。full 参考面因完整导出新增的 `@feng3d/webgl` 与 `RenderBackend` 的 WebGL/WebGPU 实现（含 `wgsl_reflect`）增长到 `954,247 B / 255,156 B`。
- 修复 CI `core.raw 427,667 B` 超限根因（依赖去重，不是放宽基线）：`packages/{filesystem,objectview,reactivity}/examples` 原先依赖 npm 已发布的旧版 `@feng3d/*`，使 `npm ci` 把旧发布副本嵌套装进父包 `node_modules` 并遮蔽工作区源码，在 core/full 参考面各多算 18,538 B；改为依赖工作区 `*` 并清理 `package-lock.json` 嵌套旧副本后，CI 等效读数回到 `core 409,129 B / 113,677 B`、`full 954,247 B / 255,156 B`，均在基线内。

## 1. 能力分层与统一映射

### 1.1 能力矩阵（统一渲染能力，`RenderCapabilities`）

| 能力 | WebGPU (`WEBGPU_RENDER_CAPABILITIES`) | WebGL2 | WebGL1 |
|---|---|---|---|
| 着色语言 | WGSL | GLSL ES 3.00 | GLSL ES 1.00 能力子集 |
| compute / storage buffer / atomics | ✅ | ❌ 显式拒绝 | ❌ 显式拒绝 |
| indirect draw / pipeline overrides | ✅ / ✅ | ❌ 显式拒绝 | ❌ 显式拒绝 |
| transform feedback | **❌（本次修正为 false：WebGPU API 无此能力）** | ✅ | ❌ |
| Uniform Block (UBO) | ✅ | ✅ | ❌ 使用普通 struct uniform |
| uint / uvec、整数采样器、纹理数组、3D 纹理 | ✅ | ✅ | ❌ 显式拒绝 |
| 阴影比较采样器 / 阴影 Pass | ✅ | ✅（`sampler2DShadow` + WebGL 深度/UV 转换） | ❌ 跳过 depth-only 并告警 |
| point/spot 灯数组、env cubemap、完整 PBR | ✅ | ✅ | ❌ 子集（显式降级清单） |
| gl_VertexID / gl_InstanceID、显式 attribute location、interpolation | ✅ | ✅ / ❌（TSL 限制） | ❌ 显式拒绝 |
| 纹理采样 | WGSL 双绑定 | `texture()` / `sampler2DShadow` | `texture2D` / `textureCube` / `gl_FragColor` |
| varying | `@location` struct | `out`/`in`（`v_` 前缀防扁平冲突） | `attribute`/`varying`（`v_` 前缀） |

> 说明：`WEBGPU_RENDER_CAPABILITIES.transformFeedback` 已修正为 `false`；`RenderCapabilities.spec.ts` 覆盖 WebGPU/WebGL2/WebGL1 三套矩阵。
> `getWebGLRenderCapabilities` 对 WebGL2 标明 `transformFeedback: true`，WebGL1 为 false。

### 1.2 统一布局（`TslShaderLayout`，随 `tslLayout` 挂到 `RenderPipeline`）

`compileTslShaderSet()` 从同一份 TSL 依赖分析生成并返回：

- `attributes`（含 location/GLSL/WGSL 类型）
- `uniforms`（struct/plain、group/binding、blockNames、成员布局；WebGL2 UBO 以 `structName → instanceName` 映射绑定键）
- `samplers`（GLSL 采样器类型 / WGSL 绑定 / depth 标志）
- `varyings`（location、插值/采样、`v_` GLSL 名称）
- `vertexBuiltins` / `fragmentBuiltins` / `fragmentOutputs`
- **`precisions`**：顶点内置 `highp float/int`，片段显式 `precision(...)` 声明与 `float`/采样器默认精度（如 `sampler2DShadow` highp）
- **`state`**：可选统一渲染状态（topology / cullFace / frontFace / depthWriteEnabled / depthCompare / blend / colorTargetCount），
  与材质 `RenderPipeline` 的 `primitive` / `depthStencil` / `fragment.targets` 通过 `describeMaterialRenderState()` 映射；
  内置材质在 `CompileTslShaderOptions.state` 传入默认状态（Color/Point/Segment/Standard 四套常量）
- **`variants`**：三目标管线变体映射 `{ wgsl, glslEs3, glslEs1 }`，记录 target / language / source key / 顶点与片段入口点 / 源码可用性

### 1.3 GLSL 能力检查（TSL）

- `glslCapabilities.ts` 定义 `GLSLVersion = 1 | 2`、`GLSL1_CAPABILITIES` / `GLSL2_CAPABILITIES`、`GlslUnsupportedError`；
- WebGL1 显式拒绝：`uint/uvec`、UBO、显式 attribute location、interpolation、`sampler2DArray/3D/int/compare/depth`、
  `texelFetch`、`textureLod/Grad/Offset/Size/Dimensions`、导数、`gl_VertexID/InstanceID`、`switch`、`forU32_`、
  pipeline overrides、compute/storage/atomics/barriers/storage textures/indirect；
- WebGL2 显式拒绝 WebGPU-only：compute、storage buffer、atomics、barriers、storage textures、indirect draw、pipeline overrides；
- `buildShader()` 的 `try/finally` 与 `GlslUnsupportedError` 不产生多余 `console.error`；`ShaderFunc.toGLSL(version)` 按版本缓存；
- 编译失败记录在 `errors.es3` / `errors.es1`，不静默生成错误代码；`degradations.webgl1` 显式记录 WebGL1 子集省略项。

### 1.4 材质接线

| 材质 / 着色器 | WebGL2（显式 `tsl`） | WebGL1（显式 `tsl`） |
|---|---|---|
| Color / Point / Segment | TSL GLSL ES3.00（保留手写回退字段） | TSL GLSL ES1.00 子集 |
| StandardMaterial（Phong / PBR / 线性光照） | 完整 TSL GLSL：方向/点/聚光灯、阴影比较、env cubemap、2D 纹理、PBR 金属粗糙度、雾、alpha test | 子集：方向光+环境光+自发光+雾+2D 纹理+简化 PBR 直接光；显式降级 `['shadowMap','pointLights','spotLights','envMap']` |
| Shadow Pass 顶点 | TSL GLSL（含 ShadowCameraUniforms） | TSL GLSL 子集；WebGL1 跳过 depth-only 并告警（`runRenderPass`） |
| 蒙皮标准顶点 | UBO/普通 uniform 可用 | 子集可用 |
| Morph 标准顶点 | 使用 storage buffer（WebGPU-only）→ 显式 `GlslUnsupportedError`，不静默生成非法 GLSL | 同左 |
| 其它材质（Texture/Normal/Toon/Water/Skybox 等） | 仍为 WGSL-only（无 GLSL 产物） | 无 GLSL 产物，按能力显式报错 |

### 1.5 运行时选择与回退（`@feng3d/webgl`）

- `detectWebGLCapabilities(gl)` 按真实上下文探测 WebGL1/2；`WebGL.capabilities` / `webglVersion` / `glslVersion`；
- `selectStageSource(gl, stage, state)`：
  - **WebGL2**：主用 `glsl`（或 `code`）；`glslLegacy` 仅在编译/链接失败时作为显式回退；两者都失败抛组合错误；
  - **WebGL1**：仅 `glsl1`（或调用方直接提供的 `code`）；只有 ES3.00 `glsl` 时**显式抛错**（不静默把 ES3 交给 WebGL1）；
- 编译/链接失败回退时 `console.warn('[WebGL] TSL 生成 GLSL 编译/链接失败，显式回退到历史手写 GLSL：…')`；
- 程序缓存键包含实际选中的源码键与 transform feedback 配置；UBO 绑定键支持 TSL `structName`/`blockNames → instanceName`；
- WebGL1 普通 struct uniform 路径解析（`instance.member`）与按原始分量数上传（Color4/Vector3/Vector2/Matrix4x4/数组）；
- 阴影：WebGL2 深度纹理格式 + comparison sampler + 深度/UV 转换；WebGL1 depth-only 跳过并告警；
- WebGL 上下文严格按 `webGLcontextId` 创建，`destroy()` 清理每上下文 effect/事件监听/GPU 资源。

## 2. 验证（可审计证据链）

### 2.1 本地门禁命令（最终 head 上执行）

```bash
npm run lint:ci
node scripts/run-in-packages.mjs types --continue-on-error
node scripts/check-editor-types.mjs
npm run test:coverage
npm run release:dry-run -- --force --no-build
# 浏览器证据（headless Chrome；在工作树 clean 状态运行，输出仅存于 gitignore 的 tmp/verify/out）
node tmp/verify/run.cjs
node tmp/verify/compute.cjs
```

- 证据报告记录：`meta.gitHead`、`meta.workingTreeDirty=false`、`command`、`timestamp`、`browserVersion` / `userAgent`、`nodeVersion`、
  每次运行的 `errors` / `warnings` / `glErrors`、截图、`shader-sets.json`、`summary.json`、`artifact-sha256.json`；
- 截图/报告/摘要/shader-sets 不提交进仓库；在独立 `pr-screenshots` 分支的**固定 commit**上发布，PR #1120 正文按文件列出
  bytes / SHA256 / HTTP 200 核验结果（固定 commit raw URL 可公开访问）；合并前 Pages 路径仅以**纯文本**注明，不提供会 404 的链接。

### 2.2 像素差异口径与阈值

- 差异像素：任一 RGB 通道差 > 0；全帧比例分母为 256×256=65536 像素；
- **内部区域**：排除任一对比图 3×3 邻域 RGB 梯度和 > 24 的边缘像素，并向内/外膨胀 2px 后统计；
- 阈值（`summary.json` 的 `thresholds` 与 `verdict` 自动判定）：
  - `webgl2-tsl` vs `webgpu`：全帧 ≤5%，内部 ≤0.5%，内部最大通道差 ≤16；
  - `webgl2-tsl-nopbr` vs `webgpu-nopbr`：全帧 ≤5%，内部 ≤0.2%，内部最大通道差 ≤16；
  - WebGL1 vs WebGL2 同场景（no-PBR / PBR / 单标准材质 Phong / 单点材质）：**0 像素差**；
  - 默认 `legacy` vs 显式 `legacy`：0 像素差；TSL vs 手写 legacy 的 **no-PBR** 场景：0 像素差；
  - TSL vs 手写 legacy 的**含 PBR** 场景：全帧 ≤12%，内部 ≤8%，内部最大通道差 ≤96（预期仅 PBR 方块区域不同）；
  - `webgl2-shadow` vs `webgpu-shadow`：全帧 ≤5%，内部 ≤0.5%，内部最大通道差 ≤16；
  - 阴影开关效果：WebGL2 与 WebGPU 的 `diffRatio` 相差 ≤0.5 个百分点、平均内部差相差 ≤0.02；
  - WebGL1 shadow 跳过 depth-only 后相对 WebGL2 必须有可见差异，并触发跳过告警；
  - 所有成功运行：`glErrors=[]`、`console.error=[]`、无页面异常；WebGL1 材质运行必须出现降级告警；WebGL2 TSL 成功运行不得触发回退告警；
  - 默认 `legacy` 在 WebGL1 必须显式失败并报 `[WebGL1] ... glsl1`（因为手写 GLSL 仅 ES3.00）。

### 2.3 预期结果与解释

- 7 组 shader set 在 WebGL2 与 WebGL1 全部编译+链接通过；
- WebGL2 TSL 与 WebGPU 全帧差异约 3.42%，内部 0.197%、内部最大通道差 8（边缘/采样细微差异，远低于阈值）；
- **TSL vs 手写 legacy 含 PBR 场景约 8.93% 全帧 / 3928 内部像素**：唯一差异是 PBR `pbrCube` 区域——
  历史手写 StandardMaterial GLSL 没有金属-粗糙度 PBR，而 TSL 版本实现了 PBR 直接光；**no-PBR 场景两者 0 差异**（已由阈值强制），
  因此该差异是预期改进，不是回归；
- WebGL1 子集与 WebGL2 在相同特性子集场景下 0 差异；WebGL1 PBR 场景使用简化直接光子集，本场景与 WebGL2 PBR 一致（0 差异）；
- 阴影：WebGL2 TSL shadow 与 WebGPU shadow 内部差异约 0.168%、内部最大通道差 12；WebGL1 跳过 depth-only 并告警且无 GL 错误；
- 精确的最终数字以固定 commit 的 `report.json` / `summary.json` / `artifact-sha256.json` 为准（PR #1120 正文附 URL 与校验清单）。

### 2.4 单测/回归覆盖（本地测试）

- `packages/tsl/test/glslUnification.spec.ts`：三目标编译、WebGL1 显式错误/降级、统一布局（精度/状态/变体映射）；
- `packages/feng3d/src/shaders/tsl/materialGlsl.spec.ts`：默认 `legacy`、显式 `tsl`、回滚 `legacy`、TSL 失败落到手写字段、
  StandardMaterial Phong/PBR/线性/WebGL1 子集、阴影三目标、morph storage buffer 显式报错、精度/状态/变体映射与状态映射；
- `packages/feng3d/src/render/RenderCapabilities.spec.ts`：WebGPU `transformFeedback=false`、WebGL2/1 能力矩阵；
- `packages/feng3d/src/render/RenderBackend.spec.ts`：`glslSource` 选项仅显式覆盖，默认保持 `legacy`；
- `packages/webgl/test/webgl.spec.ts`：`selectStageSource` 选择/错误；强制 TSL GLSL 编译失败/链接失败 → `console.warn` + `glslLegacy` 回退；
  两侧均失败合并错误；WebGL1 缺 `glsl1` 显式抛错；WebGL1 运行期编译失败不静默回退 ES3；WebGL1 降级告警；
  统一布局/UBO/WebGL1 uniform 行为既有覆盖。

## 3. 已知限制与回滚

- WebGL1 是**能力子集**：阴影、点/聚光灯、env map 被显式降级；PBR 为简化直接光；morph 等 storage buffer 特性显式不支持；
- `packages/webgl` 的 `types.d.ts` 是消费方类型门面；新增 `@feng3d/webgl` 公共导出时需同步更新（源码内部仍有完整类型）；
- 默认仍为 `legacy`：WebGL1 需显式 `tsl`（或 URL `?glslSource=tsl` / `RenderBackend({ glslSource: 'tsl' })`），
  默认 `legacy` 在 WebGL1 会显式报错（手写 GLSL 仅 ES3.00），这是 opt-in 安全默认的预期行为；
- 回滚路径：`setMaterialGlslSource('legacy')`（或省略 `glslSource`）立即回到手写 GLSL（WebGL2）；
  `glslSource` 是全局运行时开关，测试/示例使用后应恢复默认（`setMaterialGlslSource(undefined)`）；
- 合并后建议：观察一个发布周期、补充更多材质/场景验证，再**单独 PR** 讨论是否把默认切到 `'tsl'`；
- 未触碰 Pi / P40 / 系统层；未改许可证、版本号、发布流程或 npm 发布状态。
