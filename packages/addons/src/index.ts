/**
 * @feng3d/addons 入口
 *
 * 非核心扩展模块（移植自 three.js 的几何体/函数库等）。
 *
 * 使用方式：显式 import 触发 registerLogic 副作用（与 three.js addons 模式一致）。
 * ```ts
 * import { ParametricGeometry, klein } from '@feng3d/addons';
 * ```
 *
 * 按目录分模块聚合导出：
 * - `geometries/`：移植自 three.js 的几何体（Polyhedron/Icosa/Octa/Tetra/Circle/Ring/Lathe/TorusKnot/Parametric）+ 参数曲面函数库
 */

// 几何体（类）
export * from './geometries/PolyhedronGeometry';
export * from './geometries/IcosahedronGeometry';
export * from './geometries/OctahedronGeometry';
export * from './geometries/TetrahedronGeometry';
export * from './geometries/CircleGeometry';
export * from './geometries/RingGeometry';
export * from './geometries/LatheGeometry';
export * from './geometries/TorusKnotGeometry';
export * from './geometries/ConvexGeometry';
export * from './geometries/TubeGeometry';
export * from './geometries/ShapeGeometry';
export * from './geometries/ExtrudeGeometry';
export * from './geometries/DodecahedronGeometry';
export * from './geometries/ParametricGeometry';

// 参数化曲面函数库（无类，仅函数）
export * from './geometries/ParametricFunctions';

// 玩法逻辑（纯 CPU，无渲染依赖）
export * from './gameplay/FogOfWar';

// 网格形变（无类，纯函数：基于曲线的弯曲 / 扭转）
export * from './deform/CurveDeform';

// 数学工具
export * from './math/ImprovedNoise';

// 曲线
export * from './curves/NURBSCurve';

// 程序化生成（issue #130：自动生成树）
export * from './procedural/TreeGenerator';

// 模型加载器
export * from './loaders/STLLoader';
export * from './loaders/OBJLoader';
export * from './loaders/PLYLoader';
export * from './loaders/GLTFLoader';
export * from './loaders/ktx2/KTX2Transcoder';
export * from './loaders/FBXLoader';

// 网页嵌入查看器（<feng3d-viewer> Web Component，issue #125）
export * from './viewer';

// 拖尾渲染（issue #7 阶段 1）：TrailRenderer 组件 + 纯逻辑（历史缓冲 / 条带几何）
export * from './trail/trail';
export * from './trail/TrailRenderer';
