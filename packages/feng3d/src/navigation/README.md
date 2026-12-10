# 导航网格（NavMesh）与寻路

对应 issue #1「导航网格寻路功能」的**第一阶段**：导航网格数据结构、从三角网格生成可行走区域、
基于 A* / 漏斗算法的路径查询。多 agent 避障、更高级的路径平滑与编辑器烘焙可视化在后续阶段。

## 依赖取舍

**不引入** recastnavigation / Detour / recast-wasm / node_recast 等外部依赖：

| 方案 | 问题 |
|---|---|
| recastnavigation（C++） | 需要 Emscripten / WASM 构建链，产物体积大、启动异步，与「源码发布、可 tree-shake」的子包形态冲突 |
| recast-wasm / node_recast | 同样是 WASM / 原生绑定，浏览器与 Node 双端加载策略复杂，且难以在本仓做逐行类型检查 |

因此本阶段用**纯 TypeScript** 实现生成与查询主干：

- 生成：顶点焊接 → 坡度筛选 → 同平面相邻三角形贪心合并为凸多边形 → 面积过滤 → 邻接表；
- 查询：点定位（XZ 投影）→ 多边形邻接图 A* → 简单愚蠢漏斗（string pulling）拉直。

`core` 包体档位零增长（未使用时被 tree-shake 掉）；`full` 档位因新增公开导出增长约 1.5%，
基线已按 `scripts/check-bundle-size.mjs` 的口径更新。

## 对外 API

```ts
import { navMeshBuild, navMeshFindPath } from 'feng3d';

// 1. 从网格模型生成导航网格（positions / indices 与 Geometry 同形）
const navMesh = navMeshBuild({ positions, indices }, { maxSlope: 45, minArea: 0.01 });

// 2. 查询路径；端点必须落在网格内（可用 maxSnapDistance 放宽吸附）
const path = navMeshFindPath(navMesh, start, end, { maxSnapDistance: 0.5 });
// path.points   起点 + 拐点 + 终点（已吸附到网格表面）
// path.polygons 经过的多边形下标
// path.length   路径总长度
```

辅助查询：`navMeshGetPolygonAt`（点所在多边形）、`navMeshFindNearestPolygon`（最近多边形）。

## 阶段划分

| 阶段 | 内容 | 状态 |
|---|---|---|
| 1 | 数据结构 + 网格生成 + A*/漏斗路径查询 + 单元测试 | ✅ 本次 |
| 2 | 路径平滑增强（按 agent 半径收缩走廊、曲线插值、部分路径）+ 分块（tile）构建 | 待办 |
| 3 | 多 agent 局部避障（ORCA / RVO 风格） | 待办 |
| 4 | 编辑器烘焙按钮与导航网格可视化（把现有 editor 侧原型收敛到本模块） | 待办 |

## 已知限制

- 贪心合并为 O(n²) 量级：同一平面初始三角形超过 4000 个时跳过合并，直接以三角形为多边形；
- 暂不处理 T 形接缝（顶点未对齐的相邻网格不会自动连通）、off-mesh link、动态障碍；
- 坡度判断依赖输入三角形的环绕方向（法线朝上的面才可行走）；
- 路径拉直在 XZ 投影上完成，陡坡上的近似精度留待阶段 2 收紧。
