# Feng3D 代码三分类法与纯函数层（R13）

> 现状：✅ 分类口径已定，第 ② 类的机器门禁已落地（[check-pure-modules.mjs](../scripts/check-pure-modules.mjs) +
> [pure-modules.json](../scripts/pure-modules.json)，随根 `package.json` 的 `prelint:ci` 进 CI）。
> 清单已由 issue #659 从初版扩批到 **16 项 / 96 个 `.ts`**（取数：`node scripts/check-pure-modules.mjs --stats`）；
> 「值级污染能否静态判定」与「随机 / 时间函数的长期口径」两项评估的结论见 §7.1 / §7.2。
> 🔶 第 ③ 类的**形态**正在从 class 迁移为工厂函数（issue #653），本文按**职责**而非形态定义它，
> 因此该迁移不会让本文过时。
>
> 关联：[AGENTS.md](../AGENTS.md) §2 / §3 / §8 / §11 / §15；
> [FRAMEWORK_DESIGN.md](../FRAMEWORK_DESIGN.md)（G1 数据即应用 / G2 最小计算 / G3 计算图）；
> [ARCHITECTURE_V2.md](./ARCHITECTURE_V2.md) §2.1 分层蓝图 / §3.1 规范与执行者；
> [MATH_PURE_FUNCTIONS_MIGRATION.md](./migrations/MATH_PURE_FUNCTIONS_MIGRATION.md)（第 ② 类最大的落地案例）；
> [READONLY_SHAPES_MIGRATION.md](./migrations/READONLY_SHAPES_MIGRATION.md)（第 ① 类的只读口径）；
> [CI.md](./CI.md) §2.1（门禁登记）。

---

## 1. 结论：3 个主类 + 3 个附属角色

项目代码可以分成**三个主类**（数据流的三个环节）和**三个必须显式登记的附属角色**
（它们装不进主类，硬塞会制造"没有执行者"的夹缝）：

| # | 类 | 一句话职责 | 进 JSON |
|---|---|---|---|
| ① | **纯数据** | 状态的唯一载体 | ✅ **只有它** |
| ② | **纯计算函数** | 输入 → 输出，不碰任何外部世界 | — |
| ③ | **逻辑** | 把无行为的数据变成有行为的实体：派生、命令、编排 | ❌ 由数据重建 |
| ⓪ | **响应式运行时** | `reactive` / `computed` / `effect` 机制本身 | ❌ |
| ④ | **边界** | 全项目**唯一**允许副作用与可变性的地方 | ❌ |
| ⑤ | **类型层** | 只在编译期存在，运行时代码为零 | — |

三个主类正好构成一条闭环数据流：

```
        读 reactive(data)
   ③ 逻辑 ────────────────▶ ① 纯数据（状态）
      │                          ▲
      │ 调纯函数                  │ 返回新数据
      ▼                          │
   ② 纯计算函数 ─────────────────┘
      │
      │ 副作用只挂在 effect 上
      ▼
   ④ 边界（GPU / DOM / IO / 注册表）
```

**两个容易搞错的点**（本文的主要价值）：

1. **"响应式"不是第 ③ 类的定义特征**。它是第 ① 类数据的属性（§8.5 全 `readonly`、§8.3 `r_` 前缀）
   加上 **⓪ 这一层机制**。第 ③ 类的定义特征是"把无行为的数据变成有行为的实体"。
2. **分类单位是声明（declaration），不是文件**。AGENTS §4 要求纯数据接口与逻辑**合并到同一文件**
   （如 `Behaviour.ts` 同时含 `interface Behaviour` 与它的 Logic），所以"把项目所有**文件**分成三类"做不到，
   只有按语法单元分类才成立。

---

## 2. 三个主类

### ① 纯数据（Pure Data）

**定义**：可序列化、无方法、字段全 `readonly` 的值形状。

**判据（全部满足）**：

| 条件 | 说明 |
|---|---|
| 可序列化 | 只有 JSON 能表达的值；无函数、无 Symbol、无宿主对象 |
| 每字段 `readonly` | §11.1；会被响应式追踪的字段更是硬要求（§8.5） |
| 无方法 | 行为放第 ③ 类 |
| 具体子接口带 `__type__` 字面量 | §11.4；抽象基接口**不带** `__type__`、不直接构造 |
| 构造参数字段可选 | §11.5，默认值由第 ③ 类补 |
| 数组属性与数组都只读 | §11.6：`readonly T[]`，写侧另立 `WritableXxxLike` |

**形态与命名**：

| 用途 | 命名 | 例子 |
|---|---|---|
| 具体数据接口（带判别字段） | `Xxx` | [Vector3](../packages/math/src/geom/vector3.ts)、`CubeGeometry` |
| 只读的"最小形状" | `XxxLike` | `Vector3Like`、`FrustumLike` |
| 可写目标（只用于 `out` / 装配） | `WritableXxxLike` | [WritableVector3Like](../packages/math/src/geom/vector3.ts) |

**两个正式的例外**，都是"显式登记"而不是默认允许：

- **宿主锚点**（Host Anchors）：canvas 等无法序列化的叶子，允许作为数据里的叶子存在，
  以引用（元素 id）替代序列化——[FRAMEWORK_DESIGN.md §3.3](../FRAMEWORK_DESIGN.md)。锚点集合**封闭**，不做常规扩展手段。
- **常量 / 默认值 / 枚举**：不是"结构"而是"值"，同属本类，但不参与 `__type__` 分发、不被响应式追踪。

**明确的排除项**（"readonly 接口"≠"纯数据接口"，硬套会天天误报）：
`packages/webgpu` 的 WebGPU 描述符（§10：不要靠删 `readonly` 修，用 `TypeConvert.ts` 转换）、
`packages/addons` 的 GLTF / OBJ 解析中间类型、`packages/editor` 的 UI 类型。
它们在 [READONLY_SHAPES_MIGRATION.md §2.2](./migrations/READONLY_SHAPES_MIGRATION.md) 里被明确列为"只统计、不失败"。

**可机器执行的判据**：

| 判据 | 执行者 |
|---|---|
| 数组属性与数组都只读 | `scripts/check-readonly-array-fields.mjs`（§11.6 / issue #605，进 CI） |
| 不许 `new` 纯数据类 | `scripts/check-imperative-construction.mjs`（R3，基线已归零、新增即失败） |
| 字段 `readonly` 本身 | `tsc`（strict 已全包开启，R6） |

---

### ② 纯计算函数（Pure Functions）

**定义**：输入 → 输出，过程不修改输入、不触碰任何外部世界。

**判据（四条）**：

| 条件 | 说明 |
|---|---|
| **引用透明** | 同输入必同输出，与调用次数、顺序、时机无关 |
| **零副作用** | 不写 `console`*、不写 `globalThis`、不碰 GPU / DOM / IO |
| **入参只读且不改传递闭包** | TS 的 `readonly` 是浅层的，`a.b.c = x` 不会被类型挡住 |
| **模块不知道代理存在**（核心，见下） | 入参必须是干净的纯数据 |

**核心判据：模块不得依赖响应式运行时**

"输入必须是干净的纯数据"如果只写成函数签名约定，机器挡不住，因为：

1. 类型系统**区分不了**原始对象与 `reactive()` 代理——两者是同一种 `readonly` 形状；
2. reactivity **不提供**反制手段（§8.7 明确不支持 `markRaw` / `readonly` / `shallowReadonly`），运行时除了 `toRaw` 无从"洗代理"；
3. **`toRaw()` 本身来自 reactivity**——纯函数模块一旦 import 它，就等于承认"入参可能是代理"，
   那已经是第 ③ 类的活。

所以这条约束的正确落点是**模块边界**，而不是每个函数签名：

> **第 ② 类模块连 `toRaw()` 都不调用——它根本不知道"代理"这个概念存在。**
> 清洗动作（`toRaw`）由调用方在第 ③ 类的边界完成。

```ts
// ✗ 反例：纯函数模块里知道代理存在
import { toRaw } from '@feng3d/reactivity';
export function vec3Length(v: Vector3Like): number
{
    const raw = toRaw(v as object) as Vector3Like;   // ← 这一行就是违规信号
    return Math.sqrt(raw.x * raw.x + raw.y * raw.y + raw.z * raw.z);
}

// ✓ 纯函数层：零 reactivity 依赖，直接算
export function vec3Length(v: Vector3Like): number
{
    return Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
}

// ✓ 第 ③ 类逻辑：清洗在边界完成
const r_object3D = reactive(object3D);
const s_radius = computed(() =>
{
    const raw = toRaw(r_object3D);        // 代理 → 原始对象只发生在这一侧
    return vec3Length(raw.position!);
});
```

这条不是新增约束，而是 **R1 在 Layer 0 上的推论**：`@feng3d/math` 与 `@feng3d/reactivity`
同属 Layer 0，而 R1 的铁律是"同层之间不得互相依赖"。

**入参 / 出参的读写信封**（math 的既定口径）：

- **入参**一律 `XxxLike`（只读形状）；
- **`out` 参数**允许 `WritableXxxLike`——它是**输出**不是输入，且函数承诺不读它；
- **返回值**必须是原始对象（新建的），不得返回代理、也不得返回内部可变结构的引用。

**与 `computed` 的分界**（最常归错的一处）：
`computed` 的 getter 可以是纯的，但 `computed` **节点本身**有身份、缓存、依赖与版本号——
它是响应式图里的节点，属于第 ③ 类。判别口诀：**读了响应式代理 / 建立了依赖的，就不是第 ② 类**。

**引用透明的两个显式例外**（现状，有意保留）：

- **随机 / 时间函数**：math 有意保留 `Math.random()`（见 `plane.ts` / `euler.ts` / `matrix4x4.ts`
  的 `*Random`，为与旧 class 行为逐字一致），属"非确定性纯函数"；
- **诊断输出**：`console.error`（如 `matrix4x4.ts` 的"无法获取逆矩阵"）是 math 存量，
  与旧实现的报错路径逐字一致。

两者都**不在 R13 判据内**——R13 只拦"依赖响应式与上层包"，不拦随机与诊断。
长期口径（保留而不是收敛）与重新评估的触发条件见 §7.2。

**可机器执行的判据**：

| 判据 | 执行者 |
|---|---|
| 不依赖 `@feng3d/reactivity` 与上层包 | `scripts/check-pure-modules.mjs`（**R13**，进 CI；清单 `scripts/pure-modules.json`） |
| 入参只读 / `out` 可写 | `tsc`（`XxxLike` vs `WritableXxxLike`） |
| 传参前清洗代理 | R4 规则 `feng3d/no-reactive-argument` + §8.6（**责任在调用方**） |

---

### ③ 逻辑（Logic）

**定义**：把无行为的数据变成有行为的实体——派生（computed）、命令（方法）、编排（谁在何时读谁）。
**按职责定义，不绑形态**。

> **形态现状**：**全部是工厂函数、且工厂闭包直接返回对象字面量**（2026-10-05 收口：全仓 0 个
> `export class XxxLogic`，`createLogicProto` 公共 API 已删除）。判据都是下面几条职责，
> 因此本文不随形态改口径。

**判据**：

| 判据 | 说明 |
|---|---|
| **唯一入口** | 只能经 `logic(data)` 获取，WeakMap 按原始对象缓存；注册用 `registerLogic` |
| **对外只读** | 字段一律 `readonly` getter / computed，不暴露 setter 与可写字段（§11.2） |
| **写数据经代理** | 改的是 `reactive(data).field = v`，不是 Logic 实例（§11.3） |
| **副作用有边界** | effect 只允许按白名单使用，且必须有注解（R5） |
| **不序列化** | Logic 实例、computed 缓存都不进 JSON（[FRAMEWORK_DESIGN.md §3.5](../FRAMEWORK_DESIGN.md)） |

**两个物种，约束不同，不要混写**：

| 物种 | 是什么 | 例子 | 约束 |
|---|---|---|---|
| **Entity-Logic** | 与某个数据 1:1，`logic(data)` 取得，注册在 `LogicMap` | 98 个 `XxxLogic` | AGENTS §11 全套 |
| **System / Service** | 跨对象、无对应数据、生命周期由 View 驱动 | `Renderer`、`View.submit`、`submitComputed`、`LookAtController` | 允许持有状态与更多 effect，是"编排器"而非"数据的行为" |

**可机器执行的判据**：

| 判据 | 执行者 |
|---|---|
| 响应式纪律（命名 / 不导出 / 不传参 / effect 注解） | R4 四条 eslint 规则（随 `lint:ci`） |
| effect 使用点与清单一致 | R5 `scripts/check-effect-inventory.mjs`（进 CI） |
| 可空性显式（`logic()` 可返回 `null`） | R6 `check-strict-dirs.mjs` + `check-strict-packages.mjs` |

---

## 3. 三个附属角色

它们装不进主类，但必须显式登记——否则会变成"谁都没管"的夹缝。

### ⓪ 响应式运行时（Reactivity Runtime）

**是什么**：`reactive` / `computed` / `effect` / `ref` / `batchRun` / `track` 的**机制实现**本身
（[packages/reactivity](../packages/reactivity/src/index.ts)）。

**为什么装不进主类**：它不是业务代码，也不能要求它"纯"——`effect` 的实现天然有全局依赖图与副作用。
它是让 ① 能驱动 ③ 的**引擎**，本身不受三分类约束。

**现状标记**：`EFFECT_INVENTORY.md` 里的「**框架内部**」类目就是它
（[`reactivity/src/ReactiveObject.ts`](../EFFECT_INVENTORY.md)、`webgpu/src/ReactiveObject.ts`）。

### ④ 边界（Boundary / Bridge）

**是什么**：命令式世界 ↔ 响应式世界的**唯一桥**。项目文档里的说法是
"异步完成的写入与用户改 position 在响应式系统眼中完全等价"
（[FRAMEWORK_DESIGN.md §3.2.1](../FRAMEWORK_DESIGN.md)）。

**内容**：`TypeConvert.ts`（§10）、`toRaw` 清洗、`Writable*Like` 断言、`registerLogic` / `setAssetTypeClass`
等注册表、GPU 资源缓存与回收、asset loader / fetch、DOM 事件与定时器。

**核心规则**：

> **副作用与可变性只允许出现在这里**。
> 每一个"不得不可变 / 不得不有副作用"的位置，都必须能指认到本类并给出理由。

**现状标记**：`EFFECT_INVENTORY.md` 的「**边界**」类目（音频外设同步、DOM 指针同步、
资源就绪通知、GPU 缓冲写入等），以及 R2 的 `ENTRY_FILES` / 模块级单例冻结基线。

### ⑤ 类型层（Type Layer）

**是什么**：只在编译期存在的工具——泛型映射类型（`UnReadonly<T>`、`DeepReadonly<T>`）、
`declare module` 扩展（如 [`LogicMap`](../packages/reactivity/src/logic.ts)）、条件类型、重载签名。

**为什么装不进主类**：运行时代码为零，既不是数据也不是计算也不是逻辑。

---

## 4. 四条交叉不变量

分类只是"贴标签"，能不能守住靠的是类与类之间的**方向约束**。这四条比分类本身更值钱：

1. **唯一写入口**：改数据只能 `reactive(raw).field = v`；`readonly` 接口与 Logic 都不许开 setter（§11.2 / §11.3）。
2. **单向依赖**：① 不 import ②③；② 不 import ③；③ 可 import ①②④。对应 R1"依赖只向下"，
   且 **G3 要求"数据只向下流"**——任何模块不得改写其他模块的输出。
3. **副作用只在边界**：② 内绝不出现副作用；③ 内的副作用必须挂在 `effect` 上并进白名单（R5）。
4. **序列化等价**：① 之外的一切（Logic 实例、computed 缓存、GPU 资源）都不进 JSON；
   反过来，**任何无法进入 JSON 的运行态都必须是显式声明的锚点**，否则就是设计缺陷。

---

## 5. 判定决策树

```
这段代码在运行时会不会带来"数据之外的东西"？
（GPU / DOM / IO / 定时器 / 事件 / 全局注册）
├─ 会 ──▶ ④ 边界
│         └─ 若是"某数据的 1:1 行为"，写在它的逻辑里，但副作用隔离到 effect；否则独立成 System
└─ 不会 ─▶ 它只描述"一个值长什么样"吗？（可序列化 + 无方法 + 字段只读）
          ├─ 是 ──▶ ① 纯数据
          │         ├─ 带 __type__ 吗？带 = 具体数据接口，不带 = 最小形状 XxxLike
          │         └─ 是"值"而非"结构"吗？是 = 常量 / 默认值 / 枚举
          └─ 否 ─▶ 它读响应式代理 / 建立依赖 / 持有跨调用状态吗？
                   ├─ 不读 ──▶ ② 纯计算函数（注意 out 型变体）
                   └─ 读 ───▶ ③ 逻辑
```

---

## 6. 执行者对照（R13 的落点）

| 类 | 规范编号 | 执行者 | 进 CI |
|---|---|---|---|
| ① 纯数据 | §11.6 / R3 / R6 | `check-readonly-array-fields.mjs`、`check-imperative-construction.mjs`、`tsc` | ✅ |
| ② 纯计算函数 | **R13** | `check-pure-modules.mjs` + `scripts/pure-modules.json` | ✅（`prelint:ci`） |
| ③ 逻辑 | R4 / R5 / R6 | 4 条 eslint 规则、`check-effect-inventory.mjs`、strict 三层 | ✅ |
| ⓪ 响应式运行时 | —— | 不受三分类约束（框架内部） | — |
| ④ 边界 | R2 / §10 | `check-module-side-effects.mjs --strict`、`check-toplevel-new.mjs`、`TypeConvert.ts` 约定 | ✅ / 🔶 |
| ⑤ 类型层 | R6 | `tsc` | ✅ |

**R13 的判据**（`check-pure-modules.mjs`）：

- 清单 `scripts/pure-modules.json` 显式登记纯函数模块（包目录或单文件），每项**必须写理由**；
- 禁止的模块说明符写在清单的 `forbidden` 里（`@feng3d/reactivity` 为首）；
- 检查位置：静态 `import` / `export ... from` / `import x = require('...')` / 动态 `import('...')` / `require('...')`；
- **反向校验**：登记项必须存在、且其下至少 1 个 `.ts`——清单不会悄悄腐化；
- 命令：`node scripts/check-pure-modules.mjs`（校验）、`--stats`（打印登记项与扫描面）。

当前清单 **16 项 / 96 个 `.ts`**（issue #659 扩批；取数以 `node scripts/check-pure-modules.mjs --stats` 为准）：

| 登记项 | 粒度 | 理由（核实依据） |
|---|---|---|
| `packages/math` | 整包 | Layer 0 纯数值 / 几何运算层，去 class 化已收口（`export class` 为 0）；导出函数数量随批次变化，不写死，详见 [MATH_PURE_FUNCTIONS_MIGRATION.md](./migrations/MATH_PURE_FUNCTIONS_MIGRATION.md) |
| `packages/feng3d/src/core/eyeRelative.ts` | 单文件 | 眼相对变换纯函数（issue #99），只依赖 `@feng3d/math` |
| `packages/feng3d/src/shaders/tsl` | 整目录（19 个 `.ts`） | 内置 TSL 着色器构建纯函数（#711 / #712）；只 import `@feng3d/tsl`（Layer 2，自身零依赖）与目录内相对模块；构建懒加载、模块顶层不执行（R2） |
| `packages/feng3d/src/shaders/particleMaterial.ts` | 单文件 | 粒子材质 TSL 着色器构建纯函数；只依赖 `@feng3d/tsl` 与已登记的 `./tsl/uniforms` |
| `packages/feng3d/src/core/Color3.ts`、`Color4.ts`、`HideFlags.ts`、`RunEnvironment.ts` | 单文件 ×4 | 纯数据接口 / 位掩码与运行环境枚举，零 import；响应式追踪由调用方（第 ③ 类）经 `reactive` 建立，模块自身不知道代理存在 |
| `packages/feng3d/src/assets/AssetType.ts` | 单文件 | 资源类型枚举（序列化与 UI 的映射键），零 import |
| `packages/feng3d/src/assets/MD5Anim.ts`、`MD5Mesh.ts` | 单文件 ×2 | MD5 动画 / 网格解析纯函数（`parseMD5Anim` / `parseMD5Mesh` 等），只依赖 `@feng3d/math` 的向量 / 四元数纯函数 |
| `packages/feng3d/src/cameras/enums/CameraClearFlags.ts`、`light/LightType.ts`、`light/shadow/ShadowType.ts`、`render/data/enums.ts` | 单文件 ×4 | 枚举 / 常量（`CullFace` / `BlendFactor` 等），零 import |
| `packages/feng3d/src/utils/ObjectViewDefinitions.ts` | 单文件 | 对象视图字段参数（`OAVVector3Param` 等）纯数据接口，零 import |

**为什么整目录与单文件两种粒度并存**：整目录登记要求该目录下**每个** `.ts` 都经核实，新增文件自动纳入判据；
目录里混有第 ③ 类模块时（如 `packages/feng3d/src/core/`、`animators/`），只能逐个登记单文件——这比"整包跳过"
更能拦住真实污染，也不会因为一个逻辑文件把整目录挡在门外。`scripts/pure-modules.json` 的 `note` 里写了这条。

**扩批的逐项核实方法**（每一项都做了，不是抽样）：

1. **直接依赖**：列出登记项的全部 import 说明符（静态 `import` / `export ... from` / `import = require` / 动态 `import()` / `require()`）；
2. **间接依赖**：对登记项做**相对 import 闭包**扫描，闭包内不得出现 `forbidden` 说明符——`shaders/tsl` 的闭包只到
   `@feng3d/tsl`（该包零依赖），`particleMaterial` 的闭包到 `./tsl/uniforms`（已登记），MD5 解析的闭包到 `@feng3d/math`；
3. **值级**：参数 / 返回值 / 字段里不出现响应式或代理类型；新登记项的**代码**里零 `reactive` 引用（只有 `Color3` / `Color4`
   的注释说明"由调用方 reactive 驱动"，模块自身零 import）；
4. **副作用**：新登记项无 `console` / 定时器 / DOM / `globalThis` / `Math.random`（math 的随机例外见 §7.2）；
5. **门禁改坏即红**：对"整目录"与"单文件"两种粒度各注入一次 `import { toRaw } from '@feng3d/reactivity'`，
   门禁均 exit 1 并报到具体文件行号；还原后 exit 0（演示见 issue #659 的 PR 正文）。

**本轮明确未登记（及理由）**——"未登记"不等于"判定它不纯"，而是它不属于第 ② 类：

| 未登记位置（示例） | 理由 |
|---|---|
| `core/` 的 `Object3D` / `Entity` / `Container` / `Renderable` / `View` / `MeshRenderer` / `Script` / `TransformLayout` / `Mouse3DManager` / `GetByPath` / `EventHooks` / `Prefab` / `Ref` / `BoundingBox` / `RayCastable` | 第 ③ 类逻辑：直接依赖 `@feng3d/reactivity`（多数还依赖 `@feng3d/webgpu`） |
| `animators/` 的 `MorphMeshRenderer` / `Skeleton` / `SkinnedMeshRenderer` / `BoneAttachment` | 同上：响应式 + 渲染边界 |
| `core/CodedError.ts`、`core/Validate.ts` | 模块级可变计数 / 开关 + `console` / `process.env`：诊断与边界，不是第 ② 类——登记它会把"引用透明"混进"依赖纯度"判据 |
| `utils/Ticker.ts`、`utils/Stats.ts`、`utils/ImageUtil.ts`、`Menu.ts`、`render/renderer/MouseRenderer.ts` | 定时器 / DOM / 模块级可变注册表 / 单例：第 ④ 边界或第 ③ 系统 |
| `animation/AnimationClip.ts`（`extends EventEmitter`）、`animation/PropertyClip.ts`（`console.error` 诊断） | 行为载体 / 诊断输出 |
| `utils/FunctionWarp.ts`、`utils/RegExps.ts`、`utils/Uuid.ts` | 模块级 `new` 单例（R2 冻结基线）；`Uuid` 还依赖随机源——先把 R2 存量与随机口径分开，见 §7.2 |
| `test/webgpu-stub.ts` | 测试桩，不属于引擎运行时代码 |

---

## 7. 已知局限与两项评估（issue #659）

> 本节把**现状局限**与 issue #659 要求的两项**评估结论**分开写：局限是"现在查不到什么"，
> 评估是"能不能补、值不值得补"。评估只给结论与依据，不实现静态分析（本轮不扩大门禁的判据面）。

| 局限 | 说明 |
|---|---|
| **漏登记无法自动发现** | "一个模块该不该是纯函数"没有客观状态可推断（不像 R6 的 strict 开关写在 `tsconfig.json` 里）。新增纯函数模块必须**手工登记**，补强只能靠 code review。评估见 §7.1 |
| **值级污染类型系统看不见** | 代理经变量传递后，`fn(proxy)` 与 `fn(raw)` 编译结果一样。责任闭环：纯函数层靠"不 import reactivity"自证，调用方靠 §8.6 + `no-reactive-argument` 保证。评估见 §7.1 |
| **高阶回调是暗门** | `sort(cmp)` / `forEach(fn)` 这类若回调内部读代理，纯函数被间接污染，静态判据查不到。约定：纯函数层不接收"会读代理"的回调。评估见 §7.1 |
| **随机 / 时间不进判据** | `Math.random()` 等是 math 的**有意现状**（与旧 class 逐字一致），强行禁止会误伤合法的 `*Random` 工具函数。长期口径见 §7.2 |
| **分类单位是声明不是文件** | §4 要求数据与逻辑同文件，所以门禁只能按声明判定；"文件级分类"与既有规范冲突 |

### 7.1 值级污染的静态可判性：**零误报下不可判**

**结论**：代理经变量传进纯函数这件事，用静态分析**判不出来**；能判的只有"模块边界"与"标记形式"，
而标记形式要先做一次目录迁移，本轮**不实施**，只登记为候选项。

| 候选方向 | 可判性 | 依据 / 代价 | 本轮结论 |
|---|---|---|---|
| **值级**（看签名或实参是不是代理） | ❌ 不可判 | `reactive()` 的代理与原始对象在类型层**同构**（都是 `readonly` 形状），`fn(proxy)` 与 `fn(raw)` 的 AST 与类型完全相同；reactivity 又明确不提供 `markRaw` / 品牌类型（§8.7），没有可判别的类型标记 | 不做。责任闭环维持："纯层不 import reactivity"自证 + 调用方 §8.6 / `no-reactive-argument` 收口 |
| **目录 / 后缀标记**（如 `pure/`、`*.pure.ts`） | ✅ 可判（但需先迁移） | 可做**双向校验**：标记目录下的 `.ts` 必须全部登记；清单里的每一项必须落在标记目录。代价：本仓分类单位是**声明**不是文件（§1，数据与逻辑同文件），要先把纯函数模块搬进标记目录，并同步相对 import / 构建入口 | 不实施。前置条件（目录迁移）与判据形状已写清；收益要在"纯层模块多到 review 看不过来"时才成立 |
| **清单反向补全**（自动发现"该登记却没登记"） | ❌ 不可判（无客观状态） | 与 R6 不同：strict 是 `tsconfig.json` 里的一个开关，可读；"这个模块想不想纯"没有任何配置文件承载，只能由人判断 | 维持"手工登记 + review"，`pure-modules.json` 的 `note` 已如实写明这是边界而不是缺陷 |
| **高阶回调**（禁止纯层接收函数类型参数） | ❌ 会大面积误伤 | 纯层只看得到自己的函数体，看不到调用方传入的回调；零误报只能靠"禁止函数类型参数"，而**登记面内已有 15 处**（8 个不同声明位置，含重载重复）：`packages/math/src/bezier/equationSolving.ts` 的求根回调 `f: (x) => number`、`packages/math/src/geom/triangleGeometry.ts` 的 `compare` 等——机械禁止会直接误伤合法的数值算法 | 不做。维持约定"纯回调"，靠 review |
| **"只判新增"的最小形态**（存量冻结成基线，新增函数类型参数即失败） | ✅ 可实现 | 与 R2 `check-toplevel-new` 同一套路：把现存 15 处冻结，新增即失败。但要为 15 处建基线、且只覆盖"新增"；没有实际的回调污染事故支撑这笔维护成本 | 暂不立项。若未来出现一次真实的"纯层回调读代理"事故，按这条立项 |

**一句话判据**：R13 的机器执行者是**依赖纯度**（模块不 import 什么），不是**引用透明**（函数是否读代理）。
值级污染属于后者，责任在调用方的边界（第 ③ 类）与 code review。

### 7.2 随机 / 时间函数：**保留，不进判据**

**结论**：保留 `Math.random()` 与 `console.error` 为**显式例外**，不收敛进 R13 判据；
重新评估的触发条件写在下面。三选一（保留 / 收敛 / 分批）中的答案是**保留**。

**现状（机器可核）**：

- `Math.random()`：`packages/math` 的 15 个导出 `*Random` 函数（`vec2Random` / `vec3Random` / `vec4Random` /
  `color4Random` / `eulerRandom` / `mat4Random` / `planeRandom` / `quatRandom` / `tri3Random` 等），
  以及 `minMaxCurveGetValue(minMaxCurve, time, randomBetween = Math.random())` 这类**缺省参数即随机源**的形态；
- `console.error`：`packages/math/src/geom/matrix4x4.ts` 的"无法获取逆矩阵"与"错误旋转顺序"两处诊断；
- 登记面内**没有任何时间函数**（`Date.now` / `performance.now` / 定时器）；时间读只出现在未登记的
  `utils/Ticker.ts`（第 ④ 类边界）。

**为什么保留**：

1. 它们是**非确定性纯函数**：没有外部状态、没有依赖方向问题，只是"同输入不同输出"；R13 判据是**依赖纯度**，
   随机与诊断不构成对 reactivity / 上层包的依赖；
2. **调用次数与顺序是既有行为**的一部分（math 去 class 化时逐字保留，见
   [MATH_PURE_FUNCTIONS_MIGRATION.md](./migrations/MATH_PURE_FUNCTIONS_MIGRATION.md)），收掉会破坏依赖固定随机序列的用例；
3. 收掉也**不会让门禁更能拦真问题**：真正的风险是"纯层读了代理"，与随机无关；强行禁止只会制造
   "为了过门禁而把随机搬到第 ③ 类"的假迁移。

**长期口径（保留的边界）**：

- 例外只针对"函数内部产生随机值 / 打印诊断"，**不构成**"纯层可以读时间、读全局"的通行证——纯层的入参 / 返回值
  仍然必须是干净纯数据；
- 新增代码推荐"随机源参数注入"形态（`randomBetween` 就是范本），这样需要可复现时调用方传固定值即可；
- **触发重新评估的条件（任一）**：① 视觉回归或单测出现随机不稳定；② 需要 Node / SSR 下可复现；
  ③ 纯层引入时间读（`Date.now` / `performance.now`）。届时按"注入随机源 / 时间源"改造，而不是简单禁止。

---

## 8. 与其他文档的分工

| 文档 | 回答什么 |
|---|---|
| **本文** | 代码分几类、每类的判据、类之间的方向约束、每类的执行者 |
| [AGENTS.md](../AGENTS.md) §11 | 纯数据接口与逻辑的**具体写法**（可选字段补默认、数组只读、基接口不构造……） |
| [AGENTS.md](../AGENTS.md) §15 / [ARCHITECTURE_V2.md](./ARCHITECTURE_V2.md) §3.1 | R1–R13 **规范与执行者**的权威状态表 |
| [FRAMEWORK_DESIGN.md](../FRAMEWORK_DESIGN.md) | **目标架构**（G1 数据即应用 / G2 最小计算 / G3 计算图 / 单 JSON 模型） |
| [MATH_PURE_FUNCTIONS_MIGRATION.md](./migrations/MATH_PURE_FUNCTIONS_MIGRATION.md) | 第 ② 类的**最大落地案例**（math 去 class 化全流程） |
| [CI.md](./CI.md) §2.1 | 每条门禁**在 quality job 的哪一步跑、跑什么命令** |
