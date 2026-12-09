# @feng3d/ui

feng3d 引擎的 UI 库。原先在独立外仓（https://gitee.com/feng3d/ui），已收编进主仓 `packages/ui`，
与其余包同等追踪、同等门禁（类型检查 / 构建 / 测试 / 覆盖率 / 分层）。

## 三条约定

1. **组件形态**：纯数据 `interface Xxx`（字段全 `readonly`）+ Logic 工厂 + `registerLogic`，
   与仓库根 [AGENTS.md](../../AGENTS.md) 第 3 / 11 章一致。
2. **类型登记**：每个组件都要用 `feng3d` 的 `registerComponentType` 登记（写在同文件的
   `registerLogic` 旁边）。不登记的话，引擎的类型表认不出它，`Scene.models` /
   `getComponentsInChildren('Renderable')` / `Scene.behaviours` / `Raycaster.pick`
   会全部扫不到它——UI 就渲染不出来、也拾取不到。回归测试见
   [test/uiWireup.spec.ts](test/uiWireup.spec.ts)。
3. **独立渲染 Pass**：UI 渲染器登记为 `renderPass: 'ui'`（不是默认的 `'forward'`），
   由 [src/core/UIPass.ts](src/core/UIPass.ts) 注册的 UI Pass 渲染：
   - 绘制顺序 = 树的前序遍历（父先画、子后画）——这就是**层级序**，不再靠 z 值凑；
   - 相机无关的正交投影（UI 着色器用 `globalUniforms.u_Viewport` 做像素 → NDC），
     因此不受 3D 相机的视锥剔除影响，**不需要** `frustumCulling: false`；
   - 布局由 Pass 的每帧准备驱动（`CanvasLogic.layout`），**不需要**应用层每帧调 `drawCanvas`；
   - `drawCanvas(view, mousePos)` 现在只负责鼠标射线（拾取用）。

   UI 材质与着色器见 [src/core/UIMaterial.ts](src/core/UIMaterial.ts)，
   回归测试见 [test/uiPass.spec.ts](test/uiPass.spec.ts) 与 [test/canvasRenderer.spec.ts](test/canvasRenderer.spec.ts)。

## Transform2D 与 TransformLayout 的字段镜像

`Transform2D` 的 `position` / `size` / `anchorMin` / `anchorMax` / `pivot` / `layout` 与同对象的
`TransformLayout` 组件**双向镜像**（复刻迁移前 `watcher.bind` 的变化驱动语义）：
两侧字段只有「真的变化」时才写另一侧，首次读到只登记。

由此有两种声明方式，行为不同：

1. **只声明 `Transform2D`**（推荐用于业务数据）：`init` 时若布局组件不存在，会就地新建一个，
   并把 `Transform2D` 上**初始化时就已声明**的字段一次性对齐进去（issue #729）。
   例：`{ __type__: 'Transform2D', size: { x: 100, y: 50 } }` 会得到 `size` 为 100×50 的布局；
2. **显式声明 `TransformLayout`**：布局组件是**权威来源**，首帧**不会**被 `Transform2D` 的
   声明值覆盖——冲突时布局侧赢。此后改 `Transform2D` 字段仍会同步到布局侧。

实现见 [src/core/Transform2D.ts](src/core/Transform2D.ts) 的 `alignDeclaredFieldsToLayout` /
`installLayoutMirror`，回归测试见 [test/transform2D.spec.ts](test/transform2D.spec.ts)。

## 渲染模式：屏幕空间 / 世界空间

`Canvas.renderMode` 决定 UI 的投影方式：

- **`ScreenSpaceOverlay`（默认）**：用 `globalUniforms.u_Viewport` 做像素 → NDC，与相机无关，
  永远贴在屏幕上；
- **`WorldSpace`**：用 `cameraUniforms.u_viewProjection` 投影，宿主 `Object3D` 的位置 / 旋转 / 缩放
  就是"这块 UI 摆在 3D 的哪里"——UI 会随它下面的 3D 物体一起转、一起随相机移动。
  示例见 [examples/src/ui/WorldSpaceUITest.ts](../feng3d/examples/src/ui/WorldSpaceUITest.ts)，
  回归测试见 [test/worldSpace.spec.ts](test/worldSpace.spec.ts)。

世界空间有两条约定：

1. **画布只应绕 Y 轴旋转**：着色器用「翻转最终世界坐标 y」把画布的 y 向下翻成世界 y 向上，
   绕 X / Z 会让这个翻转轴不再正确；
2. UI 仍在主 Pass 之后的独立 Pass 绘制，**不参与深度遮挡**（不会被前面的 3D 物体挡住）。

本包当前是 `"private": true`（收编初期防止把未迁完的版本发到 npm），发布策略见
[docs/CI.md](../../docs/CI.md) 的发布章节。
