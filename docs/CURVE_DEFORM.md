# 基于曲线的网格形变（Curve Deform）现状与边界

> issue #129（阶段 1）。本文件记录曲线形变的**纯函数 API**、**数学语义**、**限制**，
> 以及**阶段 2** 尚未覆盖的能力，避免按"看起来该支持"推断完成度。

## 是什么

`curveDeformPositions` 是 `@feng3d/addons` 提供的一个**无 GPU、纯函数**的顶点变形工具：
输入一份扁平顶点坐标与一条曲线，返回形变后的**新数组**以及位移统计。
参考 Blender 的 Simple Deform / Curve modifier 思路自行实现，不依赖渲染管线，
因此可以在 Node / 单测 / 构建期直接调用。

- 实现：[`packages/addons/src/deform/CurveDeform.ts`](../packages/addons/src/deform/CurveDeform.ts)
- 单测：[`packages/addons/test/CurveDeform.spec.ts`](../packages/addons/test/CurveDeform.spec.ts)
- 示例：[`packages/feng3d/examples/src/geometry/CurveDeformTest.ts`](../packages/feng3d/examples/src/geometry/CurveDeformTest.ts)
  （`geometry/CurveDeformTest.html`；上方蓝色为弯曲结果，下方灰色为未形变对照，黄色折线为曲线本身）

## 纯函数 API

```ts
import { curveDeformPositions, curveDeformCurveLength } from '@feng3d/addons';

const result = curveDeformPositions(positions, {
    axis: 'z',           // 形变轴：'x' | 'y' | 'z' | 0 | 1 | 2，默认 'z'
    mode: 'bend',        // 'bend'（默认）| 'twist'
    curve: [             // bend 必填；twist 可省略
        { x: 0, y: 0, z: 0 },
        { x: 0, y: 0, z: 2 },
    ],
    twist: 0,            // twist 模式总角度（弧度），按 twist * t 渐进施加
    rangeMin: 0,         // 可选：沿轴的参数范围；缺省取顶点在该轴上的 min/max
    rangeMax: 2,
    segments: 64,        // 可选：curve 为采样器时的采样段数
});

result.positions;            // number[]：形变后的新坐标（输入数组不被修改）
result.maxDisplacement;      // 最大顶点位移（欧氏距离）
result.averageDisplacement;  // 平均顶点位移
result.curveLength;          // 曲线总长度（twist 模式为 0）
result.axis;                 // 解析后的轴索引 0/1/2
result.vertexCount;          // 顶点数
```

曲线输入支持两种形态（结构上兼容 `@feng3d/math` 的曲线族）：

1. **控制点数组**：`readonly Vector3Like[]`，直接当作折线顶点（保留拐角）；
2. **采样器对象**：提供 `getPoint(t)`（`t ∈ [0, 1]`），如 `LineCurve3` / `Curve` 子类。
   本函数会在 `[0, 1]` 上等距采样 `segments` 段，再按**弧长**重新参数化，
   因此对非弧长参数化的曲线同样成立。

## 数学语义

设形变轴为 `a`，顶点沿该轴的分量归一化为
`t = clamp01((p[a] - rangeMin) / (rangeMax - rangeMin))`，取值范围缺省取顶点的轴向上 min/max。

### 弯曲（bend）

1. 把曲线串成折线并计算累计弧长；`t` 作为**弧长比例**在曲线上采样，得到位置 `C(t)` 与逐段参考标架 `(e1, e2)`。
   标架由形变轴垂直平面内的两根世界轴出发，沿折线做**旋转最小化**（parallel transport）传播。
2. 顶点在轴垂直平面内的偏移 `(o1, o2)` 沿 `(e1, e2)` 落位：
   `p' = C(t) + o1 · e1 + o2 · e2`。

**退化情形的性质**：

- 曲线是**沿形变轴、穿过原点**的直线（且端点覆盖顶点的轴向范围）时，映射为**恒等**；
- `t = 0` / `t = 1` 的顶点分别**精确**落在曲线起点 / 终点（叠加各自的垂直偏移）；
- 曲线**总长度为 0**（控制点全部重合，或采样器恒返回同一点）时抛错。

### 扭转（twist）

顶点在轴垂直平面内的偏移绕形变轴旋转 `twist * t`，轴向位置不变：

- `twist = 0`：恒等；
- `twist = 2π`：末端截面旋转一整圈后与起始朝向重合（`t = 0`、`t = 1` 均为恒等）；
- 中间截面按 `t` 线性渐进。

## 限制（阶段 1 有意不做）

- **折线曲线**：控制点之间按直线连接；需要平滑曲线时请传入采样器（如 `CatmullRomCurve3`）
  或自己给出足够密的控制点。折线拐角处标架会发生跳变，拐角附近的**离轴**顶点可能有折叠——
  这是尖角弯曲的固有问题。
- **交叉方向的偏移是绝对坐标**：`o1`/`o2` 取顶点在两根世界轴上的分量（相对过原点的轴向直线）。
  因此形变会把网格**平移/摆放到曲线上**；恒等只有在曲线就是原轴向直线（过原点）时才成立。
- **`bend` 与 `twist` 互斥**：`mode` 只取其一，暂不支持同一次调用同时弯曲并扭转。
- **不重算法线 / 切线**：只输出位置。用受光材质渲染时需自行按新位置重算法线，
  `ColorMaterial` / `SegmentMaterial` 这类无光照材质则不受影响。
- **不修改输入**：返回新数组；不写回 `CustomGeometry.positions`，由调用方决定是否写回。

## 阶段 2（未实现）

- 沿曲线**扫掠 / 放样**（按曲线切线生成截面，而不仅是变形既有网格）；
- **动画曲线**驱动（逐帧求值，需与 `Ticker` / 属性动画整合）；
- **LOD** 与大规模顶点下的性能优化（当前每顶点对曲线做一次二分查找；折线段数多时可预建加速结构）；
- 可选的**法线重算**与 bend + twist 组合。

## 边界与验收

- 纯函数、不依赖 GPU：`packages/addons/test/CurveDeform.spec.ts` 覆盖直线恒等、90° 折线弯曲已知点、
  零长度曲线报错、不同轴、扭转 0 / 360°、曲线端点行为、输入不改写与位移统计。
- 示例页 `CurveDeformTest` 自带未形变对照条带与曲线可视化，可直接目视验收。
