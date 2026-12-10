# 程序化树生成（TreeGenerator）

> 状态：**现行**。issue #130 阶段 1 的落地说明；参数、复杂度、确定性与阶段 2 边界。

## 1. 它是什么

`@feng3d/addons` 里的纯函数生成器 [`generateTree`](../packages/addons/src/procedural/TreeGenerator.ts)：
输入一组参数（种子、树高、干半径、分支层数 / 每层分支数、角度 / 弯曲、叶片密度等），输出

- **骨架**：每个分支的起点 / 终点 / 起止半径 / 层级（`segments`）；
- **木头网格**：把骨架按“沿弯曲中心线的锥台”烘焙成 `positions/normals/uvs/indices`（`woodMesh`）；
- **叶簇位置**：末梢叶簇的位置与尺寸（`leafClusters`，供阶段 2 的 billboard / 球簇消费）；
- **叶子网格**：阶段 1 用低面数八面体把叶簇烘焙成网格（`leafMesh`）；
- **统计**：分支数、木头顶点 / 三角形数、叶簇数、叶子顶点 / 三角形数（`stats`）。

示例页：[TreeGeneratorTest.html](../packages/feng3d/examples/src/advanced/TreeGeneratorTest.html)
（左侧程序化树，右侧 `CylinderGeometry + SphereGeometry` 静态对照，方向光 + 环境光）。

生成器不依赖响应式运行时、GPU 或全局状态，可单独用于离线烘焙、测试与后续编辑器工具。

## 2. 参数

所有字段可选，缺省值见 `DEFAULT_TREE_PARAMS`；非法值会被夹取到安全范围而不是抛异常。

| 参数 | 默认值 | 含义 |
|---|---:|---|
| `seed` | `1` | 随机种子（uint32）；同一 seed 输出逐位一致 |
| `height` | `12` | 树干高度 |
| `trunkRadius` | `0.45` | 树干底部半径；`0` 时只保留骨架，不生成木头网格 |
| `branchLevels` | `3` | 分支层数（`0` = 只有树干；`1` = 树干 + 一层分支） |
| `branchesPerLevel` | `3` | 每个分支在下一层生成的分支数；`0` 时没有子分支 |
| `branchAngle` | `0.55` | 子分支相对父分支的偏转角（弧度） |
| `branchAngleJitter` | `0.12` | 偏转角抖动（弧度） |
| `branchTwist` | 黄金角 | 同层子分支绕父轴的方位角步长（弧度） |
| `branchTwistJitter` | `0.18` | 方位角抖动（弧度） |
| `branchLengthRatio` | `0.72` | 子分支长度 / 父分支长度 |
| `branchLengthJitter` | `0.12` | 子分支长度抖动比例 |
| `branchRadiusRatio` | `0.65` | 子分支起始半径 / 父分支对应位置半径 |
| `branchStart` | `1` | 子分支在父分支上的出生位置（`0` 根部，`1` 末端） |
| `upwardBias` | `0.25` | 子分支方向的向上偏置 |
| `bend` | `0.16` | 弯曲强度（相对分支长度；`0` 为直线） |
| `trunkTaper` | `0.62` | 树干末端半径 / 底部半径 |
| `branchTaper` | `0.72` | 分支末端半径 / 起始半径 |
| `radialSegments` | `6` | 圆柱截面径向分段数（顶点数为该值 + 1，UV 不跨缝） |
| `lengthSegments` | `3` | 每个分支沿中心线的纵向分段数 |
| `leafDensity` | `1` | 叶簇密度（`0` 无叶，`1` 每个末梢一个叶簇） |
| `leafSize` | `0.55` | 叶簇基础尺寸 |
| `leavesPerCluster` | `3` | 每个叶簇烘焙的八面体叶片数（`0` 只输出位置） |

## 3. 确定性与数学

- PRNG 为 `mulberry32`，所有随机采样（弯曲方向、偏转角 / 方位角抖动、长度抖动、
  叶簇位置与叶片偏移）都走同一个实例，采样顺序固定；
- 同一 `seed` + 同一参数在同一 JS 运行时输出逐位一致；不同 `seed` 会改变分支方向与叶簇位置；
- 分支数为等比数列 `sum(b^i, i = 0..levels)`（`b = branchesPerLevel`）；
- 骨架中心线是二次贝塞尔曲线（控制点由 `bend` 与随机弯曲方向决定），网格沿曲线排布圆环。

## 4. 复杂度

设分支总数为 `B`、纵向分段 `S = lengthSegments`、径向分段 `R = radialSegments`：

| 量 | 复杂度 / 数值 |
|---|---|
| 分支数 | `B = sum(b^i)` |
| 木头顶点数 | `B × (S + 1) × (R + 1)` |
| 木头三角形数 | `B × S × R × 2` |
| 叶簇数（密度 1） | `b^levels` |
| 叶子顶点数 | `叶簇数 × leavesPerCluster × 6` |
| 时间 / 内存 | `O(顶点数)` |

默认参数（`b = 3, levels = 3, S = 3, R = 6`）下：40 个分支、1120 个木头顶点、
1440 个木头三角形、27 个叶簇、486 个叶子顶点。调大 `branchesPerLevel` / `levels`
会按指数增长，`resolveTreeParams` 分别把它们夹取到 `12` / `12`；分支生成另有
硬上限 `MAX_TREE_BRANCHES = 10000`，达到后停止新增分支，避免误用参数耗尽内存。

## 5. 用法

```ts
import { generateTree } from '@feng3d/addons';

const tree = generateTree({
    seed: 130,
    height: 14,
    branchLevels: 3,
    branchesPerLevel: 3,
    leafDensity: 1,
});

// tree.segments：骨架（start / end / startRadius / endRadius / level）
// tree.woodMesh / tree.leafMesh：positions(Float32Array) / normals / uvs / indices(Uint32Array)
// tree.leafClusters：叶簇位置与尺寸
// tree.stats：branchCount / vertexCount / triangleCount / leafClusterCount / ...
```

示例页把 `woodMesh` / `leafMesh` 直接转成 `CustomGeometry` 的只读数组后交给 `MeshRenderer`。

## 6. 阶段 2 欠账（本 PR 不做）

- **叶簇 billboard**：把 `leafClusters` 渲染成面向相机的 billboard / 实例化叶片；
  当前 `leafMesh` 只是低面数八面体占位；
- **风摆**：基于层级 / 相位在顶点着色器里做摆动，骨架层级与叶簇 `level` 已预留；
- **LOD**：按距离切换 `branchLevels` / `radialSegments`，骨架与统计字段可直接驱动；
- **更丰富的形态**：树皮纹理 UV（当前 UV 为 `t` × 周向比例）、根系、叶片贴图与法线；
- **与编辑器的结合**：参数面板、实时重建与序列化（生成器本身是纯函数，易接入）。

## 7. 验证

- 单测：`packages/addons/test/treeGenerator.spec.ts`（确定性、参数边界、公式、网格合法性）；
- 示例入口门禁：`node scripts/check-examples-imports.mjs`；
- 示例页：`http://localhost:3000/src/advanced/TreeGeneratorTest.html`（本地 `npm run dev --workspace feng3d-examples`）。
