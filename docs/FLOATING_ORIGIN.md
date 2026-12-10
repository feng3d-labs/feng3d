# Floating Origin / 高精度矩阵（大坐标场景）

> 现状：部分完成——纯函数与量化证据由 PR #228 合入，渲染链上传由 PR #994 合入；
> 真机像素级验收、示例页与前后对比截图待后续（本仓 CI 无 GPU）。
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
`worldPosition` 的语义，且尚未完成真机像素验收，与 `setGpuBufferPoolEnabled` 同一条判定——
真机验收前不默认开启。

## 4. 无 GPU 的量化证据

`core/eyeRelative.spec.ts` 覆盖：f32 间隔表、相机在原点时的退化、眼相对的平移量、
`VP′ × M′ == VP × M` 恒等性、精度收益量化，以及**上传边界的 f32 量化模拟**：

| 世界坐标量级 | 直接上传屏幕误差（NDC） | 眼相对上传屏幕误差（NDC） | 提升倍数 |
|---|---|---|---|
| `1e6` | `2.96e-3`（约 0.3% 屏宽） | `8.12e-9` | ≈ `3.6e5` |
| `1e7` | `2.63e-2`（约 2.6% 屏宽） | `7.83e-9` | ≈ `3.4e6` |

量化模拟只把**上传的矩阵元素**取到 f32（CPU f64 → `mat4x4<f32>`），乘法本身用 f64，
从而把误差来源隔离为「上传精度」本身；GPU 内部逐运算舍入是另一层误差，但它无法抵消
世界坐标量级带来的上传损失。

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
- **默认关闭**：需真机像素级验收后再决定是否默认开启。
- **未做**：大坐标示例页、开关前后对比截图、真机像素验收（CI 无 GPU）。

## 6. 下一阶段

1. 增加大坐标示例页（相机与物体在 `1e6` 量级），注册进示例清单，可在 Pages 预览打开。
2. 在有 GPU 的真机上做开关前后的像素级对比，确认抖动消失后评估是否默认开启。
3. 极端量级（`1e9+`）评估 floating origin 重定基或 shader double-single 仿真。
4. 为自定义 shader 的「相对相机世界坐标」约定补文档与迁移指引。
