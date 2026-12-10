# @feng3d/navigation

对应 issue #1「导航网格寻路功能」的**阶段 1**：导航网格数据结构、从三角网格生成可行走区域、
基于 A* / 漏斗算法的路径查询。多 agent 避障、更高级的路径平滑与编辑器烘焙可视化在后续阶段。

独立子包形态：`@feng3d/navigation` 只依赖 `@feng3d/math`，不进 `feng3d` 聚合桶，
未使用时可被 tree-shake（核心包 `full` 档体积不受影响）。

## 依赖取舍

**不引入** recastnavigation / Detour / recast-wasm / node_recast 等外部依赖：

| 方案 | 问题 |
|---|---|
| recastnavigation（C++） | 需要 Emscripten / WASM 构建链，产物体积大、启动异步，与「源码发布、可 tree-shake」的子包形态冲突 |
| recast-wasm / node_recast | 同样是 WASM / 原生绑定，浏览器与 Node 双端加载策略复杂，且难以在本仓做逐行类型检查 |

因此本阶段用**纯 TypeScript** 实现生成与查询主干：

- 生成：顶点焊接 → 坡度筛选 → 同平面相邻三角形贪心合并为凸多边形 → 面积过滤 → 邻接表；
- 查询：点定位（XZ 投影）→ 多边形邻接图 A* → 简单愚蠢漏斗（string pulling）拉直。

## 对外 API

```ts
import { navMeshBuild, navMeshFindPath } from '@feng3d/navigation';

// 1. 从网格模型生成导航网格（positions / indices 与 Geometry 同形）
const navMesh = navMeshBuild({ positions, indices }, { maxSlope: 45, minArea: 0.01 });

// 2. 查询路径；端点必须落在网格内（可用 maxSnapDistance 放宽吸附）
const path = navMeshFindPath(navMesh, start, end, { maxSnapDistance: 0.5 });
// path.points   起点 + 拐点 + 终点（已吸附到网格表面）
// path.polygons 经过的多边形下标
// path.length   路径总长度
```

辅助查询：`navMeshGetPolygonAt`（点所在多边形）、`navMeshFindNearestPolygon`（最近多边形）。

构建参数：

| 参数 | 默认 | 说明 |
|---|---|---|
| `maxSlope` | 45 | 允许行走的最大坡度（角度）；坡度用 `|normal.y|` 判定，与环绕方向无关 |
| `minArea` | 1e-4 | 面积小于该值的多边形被丢弃 |
| `weldTolerance` | 1e-4 | 顶点焊接容差；0 表示按精确坐标焊接 |
| `flipNormals` | false | 为 `true` 时把法线朝下的三角形翻转为朝上，兼容反向环绕的导入模型 |

生成结果里还有 `navMesh.stats`：`inputTriangleCount` / `walkableTriangleCount` /
`skippedMergePlaneCount`，可用于诊断这次是否发生了合并降级。

## 阶段划分

| 阶段 | 内容 | 状态 |
|---|---|---|
| 1 | 数据结构 + 网格生成 + A*/漏斗路径查询 + 单元测试 | ✅ 本阶段 |
| 2 | 路径平滑增强（按 agent 半径收缩走廊、曲线插值、部分路径）+ 分块（tile）构建 + T 形接缝 | 待办 |
| 3 | 多 agent 局部避障（ORCA / RVO 风格） | 待办 |
| 4 | 编辑器烘焙按钮与导航网格可视化（收敛现有 editor 侧原型） | 待办 |

### 阶段 2 的 tile 化 API 兼容策略

计划保持 `navMeshBuild(input, settings)` 与 `navMeshFindPath(navMesh, start, end, options)`
两个公开入口不变：

- `settings` 增加可选的 `tileSize`（不传 = 单块，行为与阶段 1 一致）；
- `NavMesh` 增加 `tiles` 字段，同时保留扁平的 `vertices` / `polygons` 视图作为兼容层；
- 跨 tile 的邻接仍体现在 `NavMeshPolygon.neighbors` 上，查询方无需感知 tile 边界；
- 现有调用方升级后无需改代码，只有需要按 tile 增量烘焙的高级用法才读取新字段。

## 已知限制

- **多层 / XZ 重叠**：点定位只比较 XZ 投影。若不同高度的可行走面（如二层楼板与一层地面）在
  XZ 上重叠，会选中 `polygons` 数组顺序靠前的那个，无法按高度区分；阶段 2 的 tile/分层构建
  会加高度过滤。当前版本请避免在同一 XZ 区域堆叠可行走面。
- **A* 代价是近似**：节点代价用多边形中心距，启发用中心到终点的欧氏距离，因此走廊不保证
  几何最优；漏斗只在选中走廊内拉直。阶段 2 可改为按门户中点计费。
- **适用规模**：贪心合并最坏 O(n²)，同一平面初始三角形超过 `MAX_MERGE_TRIANGLES`（4000）时
  跳过合并并 `console.warn`，此时以三角形为多边形（仍是合法导航网格，只是没简化）。
  适合小 / 中型场景；超大开放世界需要阶段 2 的 tile 化。
- **T 形接缝**：顶点未对齐的相邻网格不会自动连通（阶段 2 处理）。
- **环绕方向**：默认只接受法线朝上的面；反向环绕的模型设置 `flipNormals: true`。
  注意该选项会把真正的天花板也视为可行走面，请按数据源判断是否开启。
- **路径拉直在 XZ 投影上完成**：对缓坡够用，陡坡精度与按 agent 半径收缩走廊留待阶段 2。
- **暂不支持**：动态障碍、off-mesh link、部分路径、多 agent 避障、运行时 NavMeshAgent 组件。

## 测试

```bash
npx vitest run packages/navigation
```

覆盖：合并简化、面积守恒、坡度筛选、反向环绕 + `flipNormals`、背面剔除、`minArea` 过滤、
空/退化输入、越界索引、顶点焊接、合并上限告警降级、L 形拐角、镂空绕行、斜坡 3D 路径、
不连通 / 邻接表损坏返回 `null`、端点吸附、点定位与最近多边形。
