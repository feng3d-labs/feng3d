# 拖尾渲染器 TrailRenderer

> 状态：**现行**。issue #7 阶段 1（核心带状网格 + 生命周期参数）已落地；阶段 2（纹理流动 / 风摆 / GPU 实例化）尚未开始，
> 见文末「阶段 2」。代码位于 `packages/addons/src/trail/`，单测 `packages/addons/test/trail.spec.ts`。

## 1. 是什么

`TrailRenderer` 是一个挂在 `Object3D` 上的 **Renderable 组件**：每帧记录目标对象的世界位置，
把历史点转成一条**面向相机（billboard）**或**法线朝上（up）**的带状网格，并用 `ColorMaterial`
（顶点色 + alpha 混合 + 双面）绘制。它适合做运动物体的拖影、武器挥砍轨迹、流星尾迹等。

组件注册为 `Renderable` 子类型（`registerComponentType('TrailRenderer', { baseTypes: ['Renderable'] })`），
因此会进 `Scene` 的渲染列表并参与每帧 `update`；拾取与包围盒复用 Renderable 的通用实现。

## 2. 模块与导入

```ts
// 必须保留副作用导入：显式触发 registerLogic / registerComponentType。
// 只用 `import type { TrailRenderer }` 会被 esbuild 整条擦除，组件不会被注册。
import '@feng3d/addons';
import type { TrailRenderer, TrailRendererLogic } from '@feng3d/addons';
```

- 组件与 logic：`packages/addons/src/trail/TrailRenderer.ts`
- 纯逻辑（历史 / 条带几何 / 采样）：`packages/addons/src/trail/trail.ts`（零 import，登记在 `scripts/pure-modules.json`）

## 3. 数据接口（API）

`TrailRenderer` 在 `Renderable` 的字段（`enabled` / `runEnvironment` / 材质等）之外新增：

| 字段 | 类型 | 缺省 | 说明 |
|---|---|---|---|
| `target` | `Object3D` | 宿主自身 | 每帧记录其 `worldPosition`。**通常应指向另一个移动对象**，见 §4 |
| `maxPoints` | `number` | `64` | 历史点数上限；超出后丢弃最旧点。**创建时确定**，运行期修改不重建缓冲 |
| `minDistance` | `number` | `0.1` | 新点与最新点距离小于它时丢弃。**创建时确定** |
| `minInterval` | `number` | `0` | 采样节流（毫秒）：距上次记录不足该值则跳过。运行期可改 |
| `startWidth` | `number` | `0.5` | 头部（`t = 0`）宽度，世界单位 |
| `endWidth` | `number` | `0` | 尾部（`t = 1`）宽度 |
| `startColor` | `Color4` | 白色不透明 | 头部顶点色 |
| `endColor` | `Color4` | 蓝色 `a = 0` | 尾部顶点色（alpha 渐隐） |
| `facing` | `'billboard' \| 'up'` | `'billboard'` | 每帧朝相机 / 法线朝上 |
| `up` | `Vector3Like` | `(0, 1, 0)` | `up` 模式的上方向 |

`geometry` **由组件自行创建并覆盖**（内部用 `CustomGeometry`），不要在数据里指定；
`material` 可省略，缺省是「顶点色 × 白色、alpha 混合、双面、不写深度」的 `ColorMaterial`。

`TrailRendererLogic`（`logic(trail)` 得到）在 `RenderableLogic` 之外新增：

- `trailPointCount: number`：当前历史点数；
- `clearTrail(): void`：清空历史并立即清空网格。

## 4. 坐标系与宿主约束（重要）

- 历史点是**世界坐标**，网格直接按世界坐标绘制。
- `TrailRenderer` 的宿主对象**应保持静止（单位变换）**，`target` 指向移动对象。
  若宿主自身移动，网格会被宿主的 `u_modelMatrix` 再次变换，拖尾会跟着宿主跑而不是留在原地。
- billboard 的相机位置从渲染阶段的 `cameraUniforms` 缓存，**可能滞后一帧**（相机移动很快时朝向会有一帧误差）；
  `up` 模式不依赖相机。

## 5. 几何生成规则

对历史点 `p[0]`（最新）… `p[n-1]`（最旧）：

1. 每个点沿侧向展开左右两个顶点：`side = normalize(cross(tangent, facingDir))`，
   `normal = normalize(cross(side, tangent))`；
   billboard 取 `facingDir = 相机位置 − p`，up 取 `facingDir = up`；
2. 宽度 `w(t) = lerp(startWidth, endWidth, t)`，`t = i / (n − 1)`；
3. 顶点色 `lerp(startColor, endColor, t)`（含 alpha）；
4. UV：`u` 左 0 / 右 1，`v = t`；
5. 每对相邻点生成 2 个三角形（`6 × (n − 1)` 个索引），绕序使法线侧为正面。

**点数不足 2 时不生成任何几何**（零历史 / 单点都不会画出退化三角形）。退化输入（重合点、
相机与切线共线）会回退到安全轴，输出仍为有限值（单测覆盖）。

## 6. 复杂度

记历史点数为 `n`（`n ≤ maxPoints`）。

| 操作 | 时间 | 空间 | 说明 |
|---|---|---|---|
| `history.push` | `O(n)` | `O(1)` 摊销 | 最新点在前用 `unshift`，`n` 很小（默认 64），换取「头部索引恒为 0」的直观 |
| `buildTrailGeometry` | `O(n)` | `O(n)` | 每点 2 顶点；输出约 `n×(3+3+2+4)` 个数 + `6(n−1)` 个索引 |
| 每帧重建 | `O(n)` | 新建 5 个属性数组 | 数据变化驱动，未新增点且相机静止时也重建（billboard 朝向需要） |

CPU 侧每帧写回 5 个属性数组，经 `CustomGeometry` 的 computed 触发顶点缓冲重传。
`maxPoints` 建议 ≤ 200；数量级到数千时应改走阶段 2 的 GPU 方案。

## 7. 已知限制

- `maxPoints` / `minDistance` 在 logic 创建时读取，修改后需重建组件才生效；
- 只有一种材质与一种拓扑（triangle-list 条带），无纹理、无 UV 流动；
- 拖尾寿命只由「点数 + 最小间距」决定，没有按时间淘汰；
- billboard 朝向基于缓存的相机位置（可能滞后一帧）；
- 每帧 CPU 重建整个条带，点数很大时 CPU / 带宽开销线性增长；
- 拾取复用 Renderable 的包围盒近似，细长拖尾的包围盒可能偏大。

## 8. 阶段 2（未实现）

1. **纹理流动**：透传 UV 并在片元/顶点着色器加 `v + time × speed` 偏移，记忆长度 / 拖尾纹理；
2. **风摆**：沿长度对侧向做正弦扰动（振幅随 `t` 衰减），让拖尾有飘动感；
3. **GPU 实例化 / 顶点生成**：历史点写入 storage buffer，由顶点着色器直接生成条带顶点
   （或几何着色器等价方案），CPU 不再每帧重建整个网格，支持数千点；
4. 时间维度淘汰（每点带时间戳，按寿命淡出）与多段拖尾。

## 9. 测试与验收

- 纯逻辑单测：`npx vitest run packages/addons/test/trail.spec.ts`（点数上限 / 最小间距 /
  宽度插值 / 颜色 alpha 渐变 / 零历史与单点不出几何 / 索引范围 / 退化输入）；
- 示例页：`packages/feng3d/examples/src/trail/TrailRendererTest.html`（移动球 + 拖尾，右侧面板可调宽度、朝向、开关）。
