# GPU 顶点处理对象的拾取

> 状态：**现行**。issue #59 **阶段 1**（CPU 侧近似，不做 GPU 回读）已落地
> （证据：`packages/feng3d/src/pick/GpuVertexPick.ts`、`packages/feng3d/src/pick/gpuVertexPicking.ts`、
> `packages/particlesystem/src/GpuVertexPick.ts`）。

## 1. 问题：为什么现有 `Raycaster` 拾取不到

`Raycaster` / `Mouse3DManager` 走的是「世界射线 → 局部射线 → CPU 几何三角形求交」。
这条路假设**顶点在 CPU 侧就是最终位置**。蒙皮网格与粒子系统都不满足这个假设：

| 对象 | GPU 侧发生的事 | CPU 侧还是什么 | 后果 |
|---|---|---|---|
| `SkinnedMeshRenderer` | 顶点着色器用 `SkeletonLogic.globalMatrices` 加权 `a_position` | **绑定姿态**顶点、绑定姿态包围盒 | 角色动到别处后，拾取仍命中绑定姿态（穿模 / 点空） |
| `ParticleSystem` | 每个粒子的位置 / 尺寸 / 旋转是**实例属性**，由顶点着色器展开四边形 | `QuadGeometry` 的模板四边形（通常只有 1 个 quad） | 命中一个与粒子团无关的四边形，或完全点不到 |

两者的共同点：**顶点在 GPU 侧才定型**，CPU 侧任何「按几何三角形求交」的做法都会错位。

## 2. 阶段 1 API

```ts
import { pickGpuVertexObject } from 'feng3d';

const ray = camera.getRay3D(ndcX, ndcY);
const result = pickGpuVertexObject(ray, object3D, {
    camera,                          // 可选：提供时结果带 screen（NDC）
    particleStrategy: 'nearest-center', // 可选：粒子策略
});

// result: { hit, distance, point, object, method, screen, detail }
```

| 字段 | 含义 |
|---|---|
| `hit` | 是否命中 |
| `distance` | 沿射线方向的世界空间距离；未命中为 `Infinity` |
| `point` | 世界空间命中点；未命中为 `null` |
| `object` | 命中的 `Object3D`；未命中为 `null` |
| `method` | `cpu-skinning` / `bind-pose` / `bounds` / `nearest-particle` |
| `screen` | 相机投影后的 NDC 坐标（`-1..1`，与 `Camera.getRay3D(x, y)` 入参同一空间）；未命中或没给相机为 `null` |
| `detail` | 诊断信息：`componentType`、`reason`、`skinned`、`vertexCount`、`triangleIndex`、`particleIndex`、`particleStrategy` |

`reason` 让调用方区分「射线没打中」与「这个对象根本没法拾取」：
`no-object` / `no-transform` / `unsupported-component` / `no-geometry` / `empty-particles` / `miss`。

### 扩展点：provider 注册

`feng3d` 是地基包，不能反过来 import 上层包（R1）。上层包按组件 `__type__` 注册自己的
拾取实现，与 `registerLogic` / `registerComponentType` 同一模式：

```ts
import { registerGpuVertexPickProvider } from 'feng3d';

registerGpuVertexPickProvider('MyGpuMeshRenderer', (context) => {
    // context: { object, component, ray, options }
    // 返回 { hit, distance, point, method, detail? } 或 null（表示不处理）
    return null;
});
```

`pickGpuVertexObject` 遍历对象的组件，**第一个命中的 provider 生效**；没有 provider 时返回
`unsupported-component`。

## 3. 方案比较

| 方案 | 精度 | 单次成本 | 依赖 | 结论 |
|---|---|---|---|---|
| **CPU 蒙皮 + 三角形求交**（本阶段，蒙皮） | 高：与 GPU 蒙皮后的三角形同形（法线除外，见 §4） | `O(V × 骨骼数 + T)`，每次拾取重算 | 无（纯 CPU） | ✅ 阶段 1 默认 |
| **绑定姿态三角形 / 包围体**（本阶段，回退） | 中 / 低：静态网格精确；动画网格错位 | `O(T)` / `O(V)` | 无 | ✅ 无骨骼、无索引时的回退；也是性能保底 |
| **粒子中心投影**（本阶段，粒子） | 中：命中「最近粒子的中心 + 半径圆柱」，不是公告牌表面 | `O(n)`（`n` = 活跃粒子数） | 无 | ✅ 阶段 1 默认 |
| **粒子团包围盒**（本阶段，粒子） | 低：只判「射线是否穿过整个粒子团」 | `O(n)`（只算包围盒） | 无 | ✅ 可配置，`particleStrategy: 'bounds'` |
| **GPU id buffer + readback**（阶段 2） | 最高：逐像素、含透明度/深度，所见即所拾 | 1 个额外 pass + 1 次 `mapAsync`（异步、1–2 帧延迟） | WebGPU 回读、CPU/GPU 同步 | ⬜ 未实现，见 §7 |
| **深度缓冲回读拾取**（阶段 2） | 高：利用已有深度附件，无需额外 id pass | 1 次 `copyTextureToBuffer` + 回读 | WebGPU 回读 | ⬜ 未实现，见 §7 |

结论：阶段 1 选「CPU 蒙皮 + 粒子中心」是因为它**无 GPU 依赖、可离线测试、精度足够做选中/悬停**；
真正的「像素级所见即所拾」留给阶段 2。

## 4. 蒙皮：实现与边界

`skinnedMeshPickProvider`（`packages/feng3d/src/pick/GpuVertexPick.ts`）的决策顺序：

1. 有几何 + 骨骼矩阵 + 蒙皮权重 → `cpuSkinPositions` 重算顶点 → 三角形求交（`cpu-skinning`）；
2. 无骨骼 / 无权重但有索引 → 绑定姿态三角形求交（`bind-pose`）；
3. 无索引（点云等）→ 顶点包围盒求交（`bounds`）。

`cpuSkinPositions` 与 WGSL `skinPosition` 同语义：`Σ (矩阵[骨骼下标] × position × 权重)`，
两组骨骼（每顶点最多 8 根）累加、**不做归一化**、权重和为 0 时原样返回 position；
骨骼下标越界按单位矩阵兜底（对齐着色器侧 150 槽位的零填充）。

**蒙皮属性必须解交错**：本仓 `CustomGeometry` 把 4 个蒙皮属性交错进同一个缓冲
（`a_skinIndices` / `a_skinWeights` / `a_skinIndices1` / `a_skinWeights1` 共享 data，
字节 offset 0/16/32/48、stride 64）。CPU 侧用 `readVertexAttribute` 按 offset/stride 抽出
每顶点连续分量；直接把整块 data 当紧凑数组读会读到「别的属性」。

已知限制：

- **法线不参与蒙皮**：与 [SKINNING.md](./SKINNING.md) 的既有边界一致（着色器只蒙皮位置）。
  本阶段结果只返回世界命中点，不返回法线；若要用法线做吸附，需另行补蒙皮法线（逆转置骨骼矩阵）。
- **只有标准材质有蒙皮变体**：`SkinnedMeshRenderer` 换装的判据是 `standardVertexWGSL`。
  用其他材质渲染时网格本来就不会蒙皮，本拾取会按**实际渲染结果**（绑定姿态）回退——这是对的。
- **morph target 未纳入**：`MorphMeshRenderer` 的顶点形变同样发生在 GPU 侧，本阶段未提供
  provider；需要时按同一模式补 `cpuMorphPositions`。
- **每次拾取重算**：`O(V × 骨骼数)`。选中/悬停（每帧一次）可接受；大规模点选（视锥内全部对象）
  应先用 `raycaster.cullByHierarchy` 的包围盒粗筛，或等阶段 2 的 GPU 回读。
- **正反面**：本 provider 用 `CullFace.NONE`（双面命中），与 `Renderable.localRayIntersection`
  从管线读 `cullFace` 的行为不同；需要严格单面拾取时应在 provider 层补管线读取。

## 5. 粒子：实现、策略与精度

`particleSystemPickProvider`（`packages/particlesystem/src/GpuVertexPick.ts`）把每个活跃粒子
投影成「世界中心 + 半径」：

- `center`：`simulationSpace === World` 时直接用粒子位置；`Local` 时乘宿主 `local2world`；
- `radius`：粒子尺寸最大分量的**一半**（公告牌面片的半尺寸近似），网格模式同样取半轴上界。

两种策略：

- `nearest-center`（默认）：取沿射线**最先到达**、且中心到射线距离 ≤ 半径的粒子中心。
  命中点是粒子中心，`detail.particleIndex` 给出下标。
- `bounds`：把整个粒子团的中心 ± 半径并成包围盒，与射线求交。便宜，但射线穿过粒子之间的空隙
  也会命中；`particleIndex` 恒为 `-1`。

精度限制：

- **圆形近似 vs 公告牌四边形**：实际渲染是朝向相机的矩形（`size.x × size.y`），本拾取用半径
  圆盘包含它——边缘附近可能「看得到但点不中」，或「点在四角外却算命中」。
- **透明度不参与判定**：`color.a` 很低的粒子、被贴图 alpha 裁掉的像素仍算命中；阶段 2 的
  id buffer 才能按实际像素判定。
- **旋转未建模**：公告牌绕 z 的旋转不影响圆形近似；非公告牌模式下旋转后的 OBB 会被圆盘近似。
- **排序/遮挡**：`nearest-center` 只比较「沿射线距离」，不做半透明排序；重叠粒子取最近者，
  与 `ScenePickCache` 的渲染排序无关。
- **每帧快照**：`particlePickPoints` 每次读取构建数组，`O(n)` 分配；高频拾取（如每帧多次）
  应缓存或改用 `bounds`。

## 6. 测试（不依赖 GPU）

| 用例文件 | 覆盖 |
|---|---|
| `packages/feng3d/src/pick/GpuVertexPick.spec.ts` | 包围体命中/未命中/起点在盒内、方向归一化、CPU 蒙皮（单位/平移/双骨骼/零权重/越界下标/第二组骨骼）、`readVertexAttribute` 解交错、粒子中心与包围盒策略、无骨骼回退、无索引回退、无几何、空对象、屏幕投影（已知 NDC 数值） |
| `packages/particlesystem/test/gpuVertexPick.spec.ts` | `particlePickPoints` 世界中心/半径、Local vs World 空间、多粒子选最近、顺序无关、`bounds` 策略、空粒子、未命中 |

命令：

```bash
npx vitest run packages/feng3d/src/pick/GpuVertexPick.spec.ts packages/particlesystem/test/gpuVertexPick.spec.ts
```

## 7. 阶段 2（未实现）

1. **GPU id buffer**：新增一个只写 `R32Uint`（对象 id / 实例 id）的拾取 pass，`copyTextureToBuffer`
   后 `mapAsync` 回读光标 1×1 像素。优点：逐像素、含透明度与真实深度，所见即所拾；
   代价：额外 pass + 异步回读（1–2 帧延迟），需要处理 device lost / 回读失败。
2. **深度缓冲回读拾取**：复用渲染 pass 的深度附件，把光标处深度反投影成世界点，再按对象 id
   解析（若无 id 附件，则需把候选对象重新投影比较）。比方案 1 少一个 pass，但无法区分同深度的
   不同对象，且半透明物体不写深度。
3. **GPU 蒙皮结果回读**：把蒙皮后的顶点写进 storage buffer 并读回 CPU（仅在需要 CPU 精确
   几何时，如编辑器吸附）。比每帧 CPU 蒙皮更省，但引入同步与带宽成本。
4. **粒子 GPU 模拟**：若粒子模拟也迁到 GPU（compute），CPU 侧将不再有 center 列表，届时必须
   使用方案 1/2；本阶段的 `particlePickPoints` 接口正是为这种迁移保留的收口点
   （迁移后由 GPU 回读填充）。
5. **统一入口**：`Raycaster.pick` 可直接在 `worldRayIntersection` 返回 null 时回退到
   `pickGpuVertexObject`（需要把 `Raycaster` 对 `Geometrys` 的强依赖解耦）。

## 相关文档

- [SKINNING.md](./SKINNING.md) — 蒙皮数据链、顶点缓冲布局与已知边界
- [ARCHITECTURE_V2.md](./ARCHITECTURE_V2.md) §2.1 — 分层与依赖方向（`feng3d` 不 import 上层包）
