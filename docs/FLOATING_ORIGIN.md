# Floating Origin / 高精度矩阵（大坐标场景）

> 现状：已完成（阶段 2）——纯函数与量化证据（PR #228）、渲染链上传（PR #994）、
> 大坐标示例页与运行期开关、headless（真实 GPU）开关前后像素验收、`1e9` 量级评估均已落地。
> 像素验收脚本 `scripts/verify-floating-origin.mjs` 可在本机 GPU 上复现（本仓 CI 无 GPU）。
>
> 关联：issue #99；[ARCHITECTURE_V2.md](./ARCHITECTURE_V2.md) §1.4.4 ①；
> 代码 [eyeRelative.ts](../packages/feng3d/src/core/eyeRelative.ts) /
> [eyeRelativeRender.ts](../packages/feng3d/src/render/eyeRelativeRender.ts)。

---

## 1. 问题：f32 上传把世界坐标的精度吞掉

数字孪生 / GIS / 地球尺度场景的物体世界坐标可以达到 `1e6`~`1e7` 米。GPU 的
`mat4x4<f32>` 只有 24 位有效位：量级越大，能表示的最小间隔越大。

| 世界坐标量级 | f32 可表示间隔 | 视觉后果 |
|---|---|---|
| `1e3` | ≈ `6.1e-5` | 无感 |
| `1e6` | ≈ `6.25e-2` | 顶点抖动（厘米级） |
| `1e7` | `1` | 明显跳动（米级） |

问题不在 CPU（JS `number` 是 float64），而在**上传边界**：把带世界坐标平移的模型矩阵
直接写进 f32 uniform 后，顶点位置精度被量级吞掉，表现为远处物体随相机移动而抖动。

## 2. 三条路线的取舍

三者**并不完全互斥**：先要区分「CPU 侧世界坐标」与「GPU 侧上传精度」两段。

| 路线 | 做法 | 改动面 | 优点 | 代价 / 局限 |
|---|---|---|---|---|
| **eye-relative（相机相对上传）** | CPU 保留 float64 世界坐标；上传前把模型矩阵平移减去相机世界位置，同时把 `viewProjection` 右乘 `T(camPos)` 抵消 | 只在 GPU 上传边界改矩阵与少量 uniform | 画面结果恒等；不改场景数据；无 double 仿真开销；与 Babylon Lite 的 eye-relative upload 一致 | 相机到物体**本身**很远时仍受 f32 限制；自定义 shader 读到的 `worldPosition` 变成相对相机 |
| **floating origin（世界原点重定基）** | 相机偏离原点超过阈值时，整体平移所有物体的世界坐标，让相机回到原点附近 | 改场景根 / 所有 transform，可能波及序列化、物理、网络同步 | 所有系统都看到小坐标；对超大量级有效 | 全场景扰动；重定基瞬间需处理跨系统一致性；改动面大 |
| **F64 矩阵** | 矩阵用 float64 计算，再上传 GPU | CPU 数学层 + 上传层 | CPU 侧无精度损失 | WebGPU 无 f64；单独使用**无法**解决上传精度，必须配合 eye-relative；shader 内 emulated double（double-single）性能与复杂度高 |

**结论：本仓选择 eye-relative（相机相对上传）。** 理由是它用最小改动解决了真正的病灶
（f32 上传），且不引入全场景重定基的一致性风险；float64 世界坐标本来就由 JS `number`
提供，不需要额外「F64 矩阵」类型。floating origin 与 shader double 仿真留作极端量级
（`1e9+`）的补充选项，见 §6。

核心恒等式（列向量约定）：

```
modelMatrix′    = T(-camPos) × modelMatrix
viewProjection′ = viewProjection × T(camPos)
viewProjection′ × modelMatrix′ = viewProjection × modelMatrix
```

结果不变，但参与 f32 运算的平移量从「世界坐标」变成「物体到相机的距离」。

## 3. 本仓实现

| 文件 | 职责 |
|---|---|
| [core/eyeRelative.ts](../packages/feng3d/src/core/eyeRelative.ts) | 纯函数层：`float32Spacing`、`makeEyeRelative`、`makeCameraAtOrigin`、`eyeRelativeTranslationError` |
| [render/eyeRelativeRender.ts](../packages/feng3d/src/render/eyeRelativeRender.ts) | 渲染接入层：把相机 / 阴影 / 光源 / 模型 uniform 改成相机相对口径，并提供运行期开关 |
| `render/renderer/ForwardRenderer.ts` | 在主 Pass 的 GPU 上传边界调用上述映射 |
| [examples/src/advanced/FloatingOriginTest.ts](../packages/feng3d/examples/src/advanced/FloatingOriginTest.ts) | 大坐标示例页：`1e6` / `1e7` 量级的栅栏场 + 运行期开关键 + `window.__floatingOrigin` 可复现抓帧接口 |
| [scripts/verify-floating-origin.mjs](../scripts/verify-floating-origin.mjs) | headless Chrome（真实 GPU）开关前后像素验收：抓确定帧、统计零差 / 波动系数、生成截图与报告 |

上传边界与变换：

| 上传点 | 原值 | 眼相对后 |
|---|---|---|
| `transform.u_modelMatrix` | 世界矩阵 | `T(-camPos) × M` |
| `cameraUniforms.u_viewProjection` | `VP` | `VP × T(camPos)` |
| `cameraUniforms.u_viewMatrix` | `view` | `view × T(camPos)` |
| `cameraUniforms.u_cameraPos` | 相机世界位置 | `(0,0,0)` |
| `shadowData.u_shadowVP` | 光源 `VP` | `VP × T(camPos)` |
| `lights.u_pointLights[].position` / `u_spotLight.position` | 世界位置 | 减去 `camPos` |

`u_projectionMatrix`、`u_cameraMatrix` 与世界逆转置矩阵 `u_ITModelMatrix` **有意保持世界口径**：
前两者供 CPU 侧组件读取，后者是方向向量（平移列不参与运算）。

**默认关闭（opt-in）**：`setEyeRelativeEnabled(true)` 开启。它改变 shader 里
`worldPosition` 的语义，且尚未覆盖足够多的真实项目，与 `setGpuBufferPoolEnabled` 同一条判定——
在拿到真实数字孪生 / GIS 场测前不默认开启。

**运行期开关回归**：关闭时共享 uniform wrapper 的 `.value` 存的是光源 `computed`，开启时
产出的是普通对象。若直接写入，响应式 set 的「旧值是 ref、新值不是 ref」分支会走
`oldValue.value = value`，写到只读的 `Computed` 上抛 `TypeError`——示例页在运行期由关闭切到
开启时会触发。修复方式是用 `ref(...)` 包裹眼相对光源对象，使两侧都是 ref，set 直接替换
wrapper 的值；`WGPUBufferBinding` 会照常解包读取。回归用例见 `eyeRelativeRender.spec.ts`
的「共享光源 wrapper …」用例。

## 4. 量化证据（无 GPU 模拟 + 真实 GPU 像素验收）

`core/eyeRelative.spec.ts` 覆盖：f32 间隔表、相机在原点时的退化、眼相对的平移量、
`VP′ × M′ == VP × M` 恒等性、精度收益量化，以及**上传边界的 f32 量化模拟**：

| 世界坐标量级 | 直接上传屏幕误差（NDC） | 眼相对上传屏幕误差（NDC） | 提升倍数 |
|---|---|---|---|
| `1e6` | `2.96e-3`（约 0.3% 屏宽） | `8.12e-9` | ≈ `3.6e5` |
| `1e7` | `2.63e-2`（约 2.6% 屏宽） | `7.83e-9` | ≈ `3.4e6` |
| `1e9` | `1.71`（约 171% 屏宽，完全不可用） | `1.08e-8` | ≈ `1.6e8` |

量化模拟只把**上传的矩阵元素**取到 f32（CPU f64 → `mat4x4<f32>`），乘法本身用 f64，
从而把误差来源隔离为「上传精度」本身；GPU 内部逐运算舍入是另一层误差，但它无法抵消
世界坐标量级带来的上传损失。

### `1e9` 量级评估

结论先行：**只针对主 Pass、且相机贴着物体（近场）时，eye-relative 在 `1e9` 仍成立**。
上表 `1e9` 行给出证据——世界坐标量级从 `1e6` 涨到 `1e9`（f32 绝对间隔 64 米），
眼相对的屏幕误差几乎不变（`1e-8` 量级），因为上传的平移量始终是「相机到物体的距离」
（约 10 米），与绝对坐标无关。CPU 侧世界坐标是 JS `number`（f64），`1e9` 处的分辨率
约 `1e-7` 米，也远不构成瓶颈。

需要额外方案（floating origin 重定基或 shader double-single）的情形：

- **世界空间 GPU pass**：阴影贴图与主 Pass 都已被改成相机相对口径；但**自管 pass**
  （UI 等）和自定义 shader 若仍读取 / 上传绝对世界坐标，`1e9` 处 64 米的 f32 间隔会直接
  把它们画错。这类路径要么也接 eye-relative，要么用 floating origin 把世界坐标压回小量级。
- **相机到物体本身就很远**（> `1e5` 米）：此时「相对距离」也进入 f32 间隔变大的区间，
  eye-relative 自身的余量被耗尽，需要重定基或 double-single。
- **单 mesh 局部坐标跨度极大**：顶点缓冲区里若直接存世界坐标（而不是小尺寸局部几何 +
  大坐标模型矩阵），写入缓冲时就已经被量化，eye-relative 无法挽回。

因此 `1e9` 的推荐组合是：**保持局部几何为小坐标 + 模型矩阵承载大平移**（示例页即如此），
主 Pass 用 eye-relative；若场景还存在世界空间 GPU pass，再叠加 floating origin 重定基。

### 真实 GPU 像素验收（`1e7`，headless）

`scripts/verify-floating-origin.mjs` 在 headless Chrome + WebGPU（本机 RTX 3070）上打开示例页，
让相机在 `1e7` 米量级以 `0.2` 米/帧横移，抓 11 张确定帧作开关前后对比。实测：

| 指标 | 关闭 eye-relative | 开启 eye-relative |
|---|---|---|
| 零差帧（完全不变） | **8 / 10**（量化冻结） | **0 / 10** |
| 步间像素差均值 | 大多 `0`，偶尔 `0.37`（越过栅格一跳） | 每步约 `17`（≈ 9% 像素变化） |
| 步间波动系数（std / mean） | `1.76`（台阶状） | `0.034`（平滑） |
| 同一 sweep 下开关前后 | — | `7.48%` 像素不同，最大通道差 `250` |

同一 sweep 的对照截图还能直接看出精度损失的形态：关闭时细栅栏被压成不稳定细线、中心十字
几乎只剩一条线；开启后栅栏厚度与十字完整恢复。判据不满足时脚本以非 0 退出（不接受
"跑过了"作为证据）。

复现：

```bash
npm --prefix packages/feng3d/examples run dev -- --port 3000
node scripts/verify-floating-origin.mjs --url http://localhost:3000
```

> 本仓 CI 无 GPU，这条验收只能在本机 / 有 GPU 的 runner 上跑；脚本固定用 headless，
> 不接管桌面（见根 AGENTS.md）。

`render/eyeRelativeRender.spec.ts` 固定四类 uniform 的映射契约，并验证原对象不被修改。

## 5. 已知限制

- **GPU 单精度仍在**：眼相对只把参与运算的平移量降到「相机到物体的距离」。若物体离相机
  本身就超过约 `1e5` 米，f32 间隔仍会变大；单个 mesh 内部跨度极大的局部坐标也不在解决范围。
- **自定义着色器**：开启后 `v_worldPosition` 是「相对相机」坐标。把它当绝对世界坐标用的
  自定义 shader（拾取标记、大气散射等）需要自行加回相机位置。内置着色器不受影响。
- **自管 Pass 不做眼相对**：`ForwardRenderer.prepareExtraRenderObjects` 注入的仍是世界
  camera uniform（UI 等），其模型矩阵由各自渲染数据写入。
- **阴影**：阴影贴图本身仍是世界空间；主 Pass 采样时用相对的 `shadowVP` 对齐。
- **CPU 侧不受影响**：视锥剔除、包围盒仍用 float64 世界坐标；真正改变的只有上传到 GPU 的
  float32 矩阵。
- **默认关闭**：已在 `1e7` 真机像素验收，但尚未覆盖足够多的真实项目；默认开启仍需真实
  数字孪生 / GIS 场测。
- **像素验收需要 GPU**：`scripts/verify-floating-origin.mjs` 不能进本仓 CI（CI 无 GPU），
  只能在本机 / 有 GPU 的 runner 上跑。

## 6. 下一阶段

阶段 2 已完成示例页、运行期开关回归修复、`1e7` 真实 GPU 像素验收与 `1e9` 评估。剩余：

1. **`1e9+` 的世界空间 GPU pass**：若自管 pass / 自定义 shader / 后处理仍需绝对世界坐标，
   评估 floating origin 重定基（相机超阈值时整体平移场景根，回到原点附近）。
2. **自定义 shader 迁移指引**：为「开启后 `v_worldPosition` 是相对相机」的约定补文档与
   迁移示例，避免把相对坐标当绝对坐标用到拾取 / 大气散射等效果上。
3. **真实项目场测**：在数字孪生 / GIS 场景验证后，再决定是否把默认值从 opt-in 改为默认开启。
