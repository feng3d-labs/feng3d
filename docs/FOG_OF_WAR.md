# 战争迷雾（Fog of War）

> 状态：**阶段 1 已落地**（issue #119）。范围是可独立验收的 CPU 核心：网格三态、射线可见性、历史探索记忆、按阵营隔离与每帧更新。GPU 遮罩与视野平滑属于阶段 2，见文末「限制与后续」。

实现位置：`packages/addons/src/gameplay/FogOfWar.ts`（`@feng3d/addons`，无任何 `import`，可在 Node 里直接单测）。

示例页：`packages/feng3d/examples/src/gameplay/FogOfWarTest.html`（分类 `gameplay`）。

---

## 1. 三态与颜色

| 状态 | 枚举值 | 含义 | 默认颜色 |
|---|---|---|---|
| `FogState.Unexplored` | 0 | 从未进入任何观察者视野 | 近黑 `#080a10` |
| `FogState.Explored` | 1 | 曾经看到过、当前不在视野内 | 中灰 `#4a4e5a` |
| `FogState.Visible` | 2 | 当前可见 | 近白 `#e8ecf5` |

三态颜色可通过 `createFogOfWar({ colors })` 覆盖。默认三态都是不透明色，便于直接当纹理显示；
需要「雾覆盖在地形上」的半透明效果时，传入带 alpha 的颜色即可（示例页就是这么做的）。
颜色与状态的映射由 `getColorData()` 统一输出。

## 2. 快速开始

```ts
import { createFogOfWar, FogState } from '@feng3d/addons';

const fog = createFogOfWar({
    width: 32,
    height: 32,
    // 墙块：坐标数组或 (x, y) => boolean 回调
    opaque: [[5, 5], [6, 5], [7, 5]],
    observers: [{ teamId: 0, x: 2, y: 2, radius: 6 }],
});

fog.update();                       // 每帧对全部阵营重算
fog.getState(2, 2, 0);              // FogState.Visible
fog.getState(20, 20, 0);            // FogState.Unexplored

const rgba = fog.getColorData(0);   // Uint8ClampedArray，长度 width * height * 4
// 可直接 new ImageData(rgba, width, height) 或上传为纹理

// 移动观察者后再次 update()
fog.updateObserver(1, { x: 3, y: 2 });
fog.update();
```

多阵营各自独立：

```ts
const a = fog.addObserver({ teamId: 0, x: 1, y: 1, radius: 5 });
const b = fog.addObserver({ teamId: 1, x: 30, y: 30, radius: 5 });
fog.update();                        // 两个阵营分别在各自图层上计算
fog.getState(1, 1, 0);               // 阵营 0 可见
fog.getState(1, 1, 1);               // 阵营 1 未探索
```

## 3. API

`createFogOfWar(options: FogOfWarOptions): FogOfWar`

| 成员 | 说明 |
|---|---|
| `width` / `height` | 地图尺寸（格） |
| `colors` | 当前三态颜色 |
| `setOpaque(x, y, opaque?)` | 标记/取消阻挡格；越界忽略。下一次 `update()` 生效 |
| `isOpaque(x, y)` | 是否阻挡；越界返回 `false` |
| `addObserver(init): number` | 添加观察者并返回 `id`；坐标必须是地图内整数格，半径非负有限 |
| `removeObserver(id): boolean` | 移除观察者 |
| `getObserver(id)` | 观察者只读快照或 `undefined` |
| `getObservers(teamId?)` | 观察者列表，可按阵营过滤 |
| `updateObserver(id, patch)` | 更新坐标 / 半径 / 阵营 |
| `update(teamId?)` | 重算可见性并入历史探索；不传则更新全部阵营，每帧调用一次 |
| `getState(x, y, teamId?)` | 三态查询；越界或阵营无数据返回 `Unexplored` |
| `isVisible` / `isExplored` | 布尔快捷查询 |
| `getVisibleMask(teamId?)` | 当前可见位图（`Uint8Array`，长度 `w*h`，活引用、只读） |
| `getExploredMask(teamId?)` | 历史探索位图（同上） |
| `getColorData(teamId?)` | RGBA 颜色数组（`Uint8ClampedArray`，长度 `w*h*4`，行优先） |
| `reset(teamId?)` | 清空指定阵营（不传则全部）的可见与探索；观察者、阻挡格保留 |

`teamId` 缺省为 `0`。观察者坐标越界、半径非法会抛 `RangeError`；更新不存在的观察者会抛 `Error`。

## 4. 可见性算法

对视野圆包围盒内的每个格子，从观察者所在格向目标格投一条 **Bresenham 网格射线**：

- 半径按「格」计，判定使用 `(radius + 0.5)²` 的欧氏距离 —— 半径 `0` 只点亮自身，半径 `1` 点亮 3×3；
- 射线途中命中不透明格即不可见；
- **目标本身是墙时仍可见**（能看到墙面），但墙后的格子不可见；
- **角落遮挡**：一步同时跨 x 与 y（对角步进）时，若两侧正交格都不透明，则该对角格不可见；
  只挡一侧时可以擦着墙角看过去；
- 地图边界外按不透明处理，观察者贴边时只遍历地图内格子。

同一阵营的多个观察者取并集；历史探索只增不减，只有 `reset()` 才清空。不同阵营完全隔离。

## 5. 复杂度

- 空间：每个阵营两张 `Uint8Array`，`O(width × height)`；总空间 `O(width × height × 阵营数)`。
- 单次 `update()`：`O(观察者数 × 视野面积 × 视野半径)` —— 每个目标格投一条长度约等于半径的射线。
- `getColorData()`：`O(width × height)`，每次调用重新生成（便于直接喂纹理）。
- 射线逐个目标格计算，实现简单、可逐格验收；观察者很多或半径很大时开销明显，阶段 2 再优化。

## 6. 限制与后续（阶段 2）

- **纯 CPU**：不做 GPU 遮罩 / 后处理，颜色数据需要上层自行上传纹理；
- **无视野平滑**：边界是硬边格子，没有软边 / 渐变；
- **无高度 / 3D**：只处理 2D 网格，不感知地形高度、斜坡或 3D 遮挡；
- **逐格射线**：单观察者为 `O(视野面积 × 半径)`，可换阴影投射或 GPU 计算降到接近 `O(视野面积)`；
- **位图是活引用**：`getVisibleMask` / `getExploredMask` 返回内部数组，调用方只读；
- 阶段 2 计划接 GPU 遮罩与视野平滑，并评估增量更新（只重算变化观察者影响的区域）。

## 7. 测试与示例

- 单测：`packages/addons/test/FogOfWar.spec.ts`，覆盖射线通视、目标墙可见、角落遮挡（两侧都挡 / 只挡一侧）、探索记忆、同阵营并集与跨阵营隔离、半径 0 / 1、边界地图、颜色数据、位图活引用、重置、参数校验，共 18 项。
- 示例页：`packages/feng3d/examples/src/gameplay/FogOfWarTest.html`
  - 纯 2D canvas，无需 WebGPU；
  - `?frame=180` 定格确定画面，`?fog=0` 关闭迷雾看地形（before / after 对照）；
  - 按 `1` / `2` 切换显示阵营，空格暂停。
