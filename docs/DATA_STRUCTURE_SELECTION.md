# 数据结构库选型（issue #45）

> 状态：**决策文档**（2026-12，issue #45）。回答三个问题——引擎里各类数据结构场景的**硬需求**是什么、
> 候选库在**五个维度**上各付什么代价、以及**哪些继续用原生、哪些可以引入、哪些明确不引入**。
> 每条结论都带可核实的证据：本仓源码位置（`文件:行`）、npm 注册表读数、GitHub API 读数，
> 以及可重跑的实测命令（[`scripts/bench/data-structure-bench.mjs`](../scripts/bench/data-structure-bench.mjs)）。

---

## 1. 结论（TL;DR）

1. **默认立场：不引入第三方数据结构库**。这不是口味问题，而是四条硬约束共同决定的结果（§4.2）：
   包体天花板只给了 **约 7.4 KB 裸体积**的余量（R9，core 档 380 309 B × 2%）、
   模块级副作用基线「新增即失败」（R2）、响应式系统只认四种原生集合形状（§3.4）、
   序列化层只产出 `Object` + `Array`（§3.6）。而「用原生写一遍」在本仓的实际代价是 **10–30 行**
   （§3.1 实测自研产物 185–284 B gzip）。
2. **需要容器语义的地方，现状已经全是原生**：`packages/*/src` 里 `Map` 33 处、`Set` 41 处、`WeakMap` 18 处、
   `WeakSet` 5 处、自研 `ChainMap` 32 处（口径与复跑命令见 §2.1）。**没有一处**是被第三方库替代会明显变好的。
3. **三类不该换**：
   - 场景数据（`Object3D.components` / `children`）必须保持**原生数组**——它是 JSON 的一部分，
     顺序即序列化顺序，且响应式数组插桩支持 `push/splice`（§2.2 第 1 项）。
   - 资源/GPU 缓存必须保持**弱键**（`WeakMap` / `ChainMap`）——`LRU` 之类的**强键**缓存会延长
     GPU 资源的生命周期，语义正好相反（§2.2 第 3 项）。
   - 事件派发必须保持**同步 + 优先级插入 + 派发前快照**——这是 `docs/EVENT_HIERARCHY.md` 已定的语义（§2.2 第 2 项）。
4. **两处现在就该改（都是零依赖，不涉及选型）**：
   - `EventEmitter` 里「目标 → 发射器」「发射器 → 目标」两张静态**强** `Map` 没有任何删除路径，
     把每个用过事件的目标对象**永久固定**——这是真实泄漏，改 `WeakMap` 即可（§5.1）；
   - 场景遍历的同一处写法共 **4 处**（`ScenePickCache.collectActiveModels`、`Scene.collectComponentsInChildren`、
     `Scene.mouseCheckObjects`、`SceneUtil.getActiveRenderers`）都在用 `X = X.concat(children)` 展开实体树，
     实测比 `push` 写法慢 **约 30–60×**（一个数量级以上，§5.2 逐处列出）。
5. **两处暂不引入**：**空间索引**（rbush / quadtree）与**有序映射**（ordered-map）。
   前者实测单次 10 000 对象拾取 60–110 µs、而建一次均匀网格就要 0.6–1.0 ms——拾取是**低频事件**，索引的维护成本收不回来（§6.1）；
   后者本仓没有「按 key 范围遍历」的需求，两个候选一个停更 12 年、一个 3.4 KB gzip 换不来收益（§3.5）。
6. **两处明确不引入**：
   - **immer**：它与本仓是**两套互斥的变更模型**（copy-on-write vs 代理写入）。实测 `produce()` 的产出被
     **深度冻结**，而 `reactive()` 对 `Object.isExtensible === false` 的对象直接**不代理**
     （`packages/reactivity/src/shared/general.ts:43-48`）——接上就是「写了没反应」。
   - **mobx**：它自带完整的响应式引擎（observable Proxy + 自己的依赖图与调度），与 `@feng3d/reactivity` 功能重叠且互斥。
7. **例外条件**（4 条，同时满足才可引入）：只进**运行时私有结构**（不进 JSON、不进公开数据接口）、
   裸体积 ≤ 约 7.4 KB 且 ESM + 自带 `.d.ts` + `sideEffects:false`、**不新增** R2 基线、有本仓场景的实测收益（§4.2）。

---

## 2. 现状盘点：引擎里的数据结构场景与硬需求

### 2.1 总量快照

口径：`packages/*/src/**/*.ts`，**排除** `examples/`、`node_modules/` 与 `*.spec.ts`；统计「源码里出现 `new X(` 的次数」。
这是**快照**，会随代码变化——复跑方式见本节末。

| 包 | `Map` | `Set` | `WeakMap` | `WeakSet` | `ChainMap` | 主要用途 |
|---|---:|---:|---:|---:|---:|---|
| `webgpu` | 12 | 4 | 8 | 2 | **30** | GPU 对象缓存（按 device + 描述符多键）、资源池 |
| `feng3d` | 2 | 12 | 6 | 2 | 0 | 类型判定集合、组件类型注册表、渲染缓存 |
| `editor` | 7 | 8 | 0 | 0 | 1 | 应用层（不受本文约束，见 §4.2 末段） |
| `tsl` | 1 | 9 | 0 | 0 | 0 | 着色器节点去重 |
| `reactivity` | 4 | 3 | 2 | 1 | 0 | 代理缓存、依赖表 |
| `event` | 3 | 0 | 1 | 0 | 0 | 目标↔发射器表、监听器表、目标钩子 |
| `feng3d.com` | 3 | 0 | 0 | 0 | 0 | 站点快照（不参与构建） |
| `eslint-plugin-feng3d` | 0 | 3 | 0 | 0 | 1 | 门禁插件（工具链） |
| `serialization` | 1 | 0 | 1 | 0 | 0 | 循环检测 `seen` / 去重 `serializedMap` |
| `navigation` | 0 | 1 | 0 | 0 | 0 | A* 的 `closed` 位图（其余用 `TypedArray`） |
| `addons` | 0 | 1 | 0 | 0 | 0 | — |
| **合计** | **33** | **41** | **18** | **5** | **32** | — |

`TypedArray` 是另一类同样重要的「数据结构」，源码中出现次数：`Float32Array` 648、`Uint32Array` 106、`Int32Array` 90、
`Uint16Array` 86。它们承载顶点 / 索引 / uniform / A* 的数值表，**没有一个候选库能替代**（这是内存布局问题，不是容器选型问题）。

复跑（PowerShell，Windows）：

```powershell
$files = Get-ChildItem packages -Recurse -File -Include *.ts | Where-Object {
  $_.FullName -notmatch '\\node_modules\\' -and $_.FullName -notmatch '\\examples\\' -and $_.Name -notmatch '\.spec\.ts$' }
$joined = ($files | ForEach-Object { Get-Content $_.FullName -Raw }) -join "`n"
foreach ($p in 'new Map\(', 'new Set\(', 'new WeakMap\(', 'new WeakSet\(', 'new ChainMap\(') {
  "$p : " + ([regex]::Matches($joined, $p)).Count }
```

### 2.2 逐类硬需求

| # | 场景 | 位置（证据） | 当前结构 | 硬需求 |
|---|---|---|---|---|
| 1 | 实体 / 组件存储 | `packages/feng3d/src/core/Entity.ts:23`（数据）、`Container.ts:20`（数据） | `readonly Components[]` / `Container[]` + `computed` | **可序列化**（JSON 数组）、**顺序即语义**（子对象顺序、组件顺序）、**响应式插桩**（`push/splice` 可追踪）、删除 O(k)（k = 每实体组件数，通常 < 10） |
| 2 | 事件派发 | `packages/event/src/EventEmitter.ts:330,344,504-535` | 普通对象（按事件名）+ 监听器数组 | **同步派发**、优先级有序、`once`、派发期间增删安全（**快照** `callListeners`）、**零外部依赖**（事件是命令式，不进 `effect`，见 `docs/EVENT_HIERARCHY.md`） |
| 3 | 资源 / GPU 缓存 | `packages/assets/src/AssetData.ts:171,176`；`packages/webgpu/src/caches/*`（30 处 `ChainMap`）；`ForwardRenderer.ts:209-228`；资源池见 [RESOURCE_POOL.md](./RESOURCE_POOL.md) | 双向强 `Map`、嵌套 `WeakMap`、`ChainMap` | 强 / 弱引用**按语义分开**：资源 id 表要**枚举全部**（`getAllLoadedAssetDatas`）→ 只能强 `Map` + 显式 `delete`；GPU 对象要**随 device / scene 释放** → 必须弱键；多键缓存要**链式弱键**；**不序列化**、**不响应式** |
| 4 | 空间分区（拾取 / 剔除） | `packages/feng3d/src/pick/Raycaster.ts:25-37`（线性）、`:91-102`（层级包围盒剔除）；`scene/ScenePickCache.ts:29-66`（视锥剔除） | **无索引**，线性扫描 + 可选剔除 | 场景**动态**（对象每帧可移动 / 增删）、查询**低频**（鼠标事件、视锥剔除在 computed 里随失效重算）、包围盒是 **3D** `Box3{min,max}`；索引必须能低成本失效 |
| 5 | 任务 / 帧调度 | `packages/feng3d/src/utils/Ticker.ts:188,247-291`（周期回调）；`utils/TaskScheduler.ts:304,367,390-422`（分帧任务，见 [TASK_SCHEDULER.md](./TASK_SCHEDULER.md)） | Ticker：数组 + **每帧 `sort`**；TaskScheduler：**插入时保持有序**的数组 + 帧初快照 + 帧末 O(n) 清理 | 优先级顺序、**稳定**（同优先级按注册序）、帧内注册要安全（快照 / `affers` 延后到帧末）、`once` 去重、每帧预算（TaskScheduler 的 `timeBudget` / `stepBudget`） |
| 6 | 序列化 / 注册表 | `packages/serialization/src/Serialization.ts:4,206,229,241`（JSON 构造 / `seen` / `serializedMap`）；`packages/polyfill/src/ClassUtils.ts:76-95,103,181` | 普通对象当字典 + `Map/WeakMap` | 输出必须是 **`Object` + `Array`** 组合（文档注释「可由 JSON.stringify 处理的简单结构」）；**键来自外部 JSON**（`__class__` / `__type__`）→ 不能撞原型链；循环引用检测用 `WeakMap`（不延长对象寿命） |
| 7 | 数值批量数据 | `packages/math`（`mat4` / `vec3` 全部纯函数）、`packages/navigation/src/NavMeshQuery.ts:252-254` | `Float32Array` / `Int32Array` / `Uint8Array` | 内存连续、可传给 WebGPU、零装箱；**不需要**第三方向量 / 矩阵 / 集合库 |

两处值得单独点出的现状，它们说明「本仓的默认答案就是自研」：

- **A\* 的开放列表已经是自研二叉堆 + TypedArray**（`packages/navigation/src/NavMeshQuery.ts:248-296`，
  `heapPush` / `heapPop` 在 `:326-368`），用「重复入堆 + `closed` 位图跳过」代替 `decreaseKey`。
  即：**需要优先队列时，本仓的做法是约 40 行自研，而不是引库**。
- **GPU 资源池也是自研**（`packages/webgpu/src/utils/ResourcePool.ts:63-223`）：`Map<string, T[]>` + 每个 device 一份
  `WeakMap` 状态，两级容量淘汰。

---

## 3. 五个维度上的候选对比

### 3.1 包体（实测，不是我说的）

方法：把「典型用法」写成入口，用 esbuild（`bundle + minify`, `format: esm`）打包，再 gzip(level 9)。
**这不是注册表里的解包体积**，而是**真正会进产物的字节数**。复现命令见 §6.2。

| 候选 | 典型用法 | min | gzip | 注册表解包体积 |
|---|---|---:|---:|---:|
| immer 11.2.14 | `produce(state, fn)` | 12 485 B | 4 959 B | 1 028 515 B |
| mobx 7.1.8 | `observable` + `autorun` + `computed` | 53 880 B | 16 016 B | 4 905 215 B |
| rbush 4.0.1 | `new RBush()` | 5 756 B | 2 220 B | 48 823 B |
| mnemonist 0.40.8 | 子路径 `LRUCache`（**必须**给 `require` 条件） | 7 233 B | 2 562 B | 384 720 B |
| mnemonist 0.40.8 | 根入口 `{ LRUCache }`（纯 `import` 条件） | 20 843 B | 6 389 B | 同上 |
| mnemonist 0.40.8 | 根入口（含 `require` 条件 → 解析到 CJS） | **102 740 B** | **24 686 B** | 同上 |
| @js-sdsl/ordered-map 4.4.2 | `new OrderedMap()` | 10 652 B | 3 377 B | 400 201 B |
| denque 2.1.0 | `new Denque()` | 6 249 B | 1 743 B | 30 361 B |
| （自研）环缓冲 | 12 行 | **219 B** | **185 B** | — |
| （自研）二叉堆 | 11 行 | **479 B** | **284 B** | — |
| （自研）多级弱键缓存 | 18 行 | **314 B** | **221 B** | — |

**换算到本仓门禁**：R9 的 core 档基线是 380 309 B（gzip 102 100 B），容差 2%
（`scripts/check-bundle-size.mjs:30` 的 `TOLERANCE = 0.02`），
即**新依赖只要被 `feng3d` 导出链引用，超过约 7.4 KB 裸体积就会把 R9 打红**（除非在同一 PR 说明理由并改基线）。
按上表：immer / mobx / js-sdsl / mnemonist（任一入口形态）全部超线；rbush 5 756 B / denque 6 249 B 在线下，
mnemonist 子路径 7 233 B 基本贴着线；**但这只是「不撞门禁」，不是「值得引入」**——§3.2–§3.6 才是判据。

### 3.2 tree-shaking

| 候选 | 结论 | 证据 |
|---|---|---|
| immer / mobx / rbush / js-sdsl | 单入口可用；`sideEffects:false` + `exports` 条件齐全 | registry `latest` 字段（本次抓取：immer / mobx / rbush / js-sdsl 均 `sideEffects:false`，均带 `exports`） |
| **mnemonist** | **子路径在纯 ESM 解析下找不到；根入口只能部分 tree-shake** | `exports` 的 `"./*"` **只声明了 `require` 条件、没有 `import`**，esbuild 用 `conditions:['import']` 直接报 `Could not resolve "mnemonist/lru-cache"`；给它 `require` 条件后子路径是 7 233 B，但同一条件下根入口 `{ LRUCache }` 会解析到 CJS 的 `index.js` 并整库进包（102 740 B ≈ 24.7 KB gzip）。纯 `import` 条件走 ESM 根入口是 20 843 B——仍被 `index.mjs` 里 `const MinHeap = Heap.MinHeap` 一类顶层取值拖住 |
| 自研 | 天然可 tree-shake（模块级零副作用，符合 R2） | 219–479 B，见 §3.1 |

**这条对「包体小」的直觉是个反例**：mnemonist 解包 384 KB，比 mobx（4.9 MB）小一个数量级，
但按本仓的解析条件，要么子路径解析不到、要么根入口整库进包（24.7 KB gzip），只有「额外声明 `require` 条件 + 走子路径」才拿到 2.6 KB。

### 3.3 类型支持

| 候选 | 自带 `.d.ts` | 类型质量与代价 |
|---|---|---|
| immer | ✔ | 类型体操重（`Draft<T>` / `Immutable<T>`）：`Draft<T>` 的语义是**剥掉 `readonly` 才可写**，与本仓满地 `readonly` 的数据接口（AGENTS §11.6）正好相反，接进来等于给每个字段加断言 |
| mobx | ✔ | 完整，但注解式 API（`makeObservable`）要求「class + 注解」，与 AGENTS §11.1「纯数据接口不含方法」直接冲突 |
| rbush | ✔ | `RBush<T>` 泛型可用；但要求元素带 `minX/minY/maxX/maxY`（2D 扁平字段），与 `Box3{min:{x,y,z},max:…}` 需双向转换 |
| mnemonist | ✔ | 类型齐全（子路径也有 `.d.ts`），但受 §3.2 的解析问题拖累 |
| js-sdsl | ✔ | C++ STL 风格 API（迭代器 + `eraseElementByKey` / `eraseElementByIterator`），与本仓「纯数据 + 逻辑函数」的风格差异最大 |
| denque | ✔ | 简单；但仓库已 **archived**（§3.5） |
| 自研 | 由本仓类型系统定义 | 与 AGENTS §11.6「属性与数组都只读」、§8「响应式纪律」天然一致，不需要适配层 |

### 3.4 与 `@feng3d/reactivity` 的兼容性（决定性维度）

响应式系统对「外来对象」的判据有三条，都在源码里：

1. **不可扩展 = 不代理**。`getTargetType` 第一行 `if (!Object.isExtensible(value)) return TargetType.INVALID`
   （`packages/reactivity/src/shared/general.ts:43-48`），`reactive()` 随之**原样返回**
   （`packages/reactivity/src/reactive.ts:49-55`）——**不报错、不警告**。
2. **只有四种原生集合走集合处理器**。`targetTypeMap` 只认 `Map/Set/WeakMap/WeakSet`
   （`general.ts:26-41`）；其余对象（含第三方 `OrderedMap`、`RBush` 实例）一律按**普通对象**代理——
   它们的方法调用与内部字段写入不会得到集合语义的依赖追踪，却会被逐个属性追踪。
3. **数据对象按身份缓存 Logic**。`logic()` 用 `WeakMap<object, unknown>` 挂行为
   （`packages/reactivity/src/logic.ts:70-97`），第三方结构一旦进入数据树，就会以「普通数据对象」的身份参与序列化 / diff / 失效传播。

由此得到三条否决：

- **immer**：实测 `produce()` 的产出**深度冻结**——`Object.isFrozen(next) === true`、`Object.isExtensible(next) === false`
  （`immer@11.2.14` 本地实测，见 §6.3）。把它接到 `reactive()` 上，就是判据 1 的「静默不代理」：
  代码不报错，界面不更新。这不是适配问题，是**变更模型互斥**（immer 是 copy-on-write：每次产出新对象、旧对象当快照；
  本仓是代理原地写 + 细粒度失效）。
- **mobx**：mobx 官方文档《observable-state》原文写明「`observable` 返回的是 **Proxy**」「class 实例默认不被 observable 化」
  （本机直连该站点不可达，故只写文字引用，**不把外链作为验收依据**）。它是**另一套引擎**：双 Proxy、双依赖图、双调度，
  与本仓 `effectScope` / `batchRun` / `logic()` 全链路无法共存。
- **mnemonist / js-sdsl / denque 的容器实例**：可以被代理，但**没有意义**——索引这类结构应当放在**逻辑层闭包**里
  （不响应式、不进序列化），只在数据变化时重建或失效，而不是塞进数据模型（§4.1「拾取」行的同一个道理）。

### 3.5 可维护性（本次实测读数）

| 仓库 | stars | 最后推送 | 状态 | 备注 |
|---|---:|---|---|---|
| immerjs/immer | 28 999 | 2026-12-10 | 活跃 | — |
| mobxjs/mobx | 28 205 | 2026-12-06 | 活跃 | — |
| mourner/rbush | 2 792 | 2026-11-26 | 活跃 | 依赖 `quickselect` |
| Yomguithereal/mnemonist | 2 442 | 2026-11-23 | 活跃 | 依赖 `obliterator`；exports 有 §3.2 的坑 |
| js-sdsl/js-sdsl | 799 | 2026-04-14 | 低活跃 | `@js-sdsl/ordered-map` 4.4.2 |
| invertase/denque | 372 | 2023-03-04 | **仓库已 archived** | 最后发布 2022-07（2.1.0） |
| npm `ordered-map` | — | 2014-11-04（唯一版本 0.1.0） | **停更 12 年** | 无 `.d.ts`、无依赖、无构建，`main` 直指手写 `index.js` |

「活跃」不等于「该用」，但它决定了两件事：**安全修复能不能等到**、以及**类型要不要自己维护**。
`ordered-map` 与 `denque` 属于「名字在候选清单里，但实际不可选」。

### 3.6 可序列化（本仓特有维度）

`packages/serialization/src/Serialization.ts:4` 的注释就是契约：
「可被序列化保存的基础数据（可由 JSON.stringify 处理的简单结构）」。
整条链路（`serialize` / `deserialize` / `different` / `setValue`）只处理 `Object` + `Array`。

推论：**任何 `Map` / `Set` / 第三方容器都不能出现在场景数据里**——`JSON.stringify(new Map())` 是 `{}`，
它不会报错，只会**静默丢数据**。这条直接排除了「用 `Map` 存组件 / 用 `Set` 存子对象 / 用 `OrderedMap` 存属性」这一整类想法。

---

## 4. 推荐决策

### 4.1 逐类决策表

| 场景 | 决策 | 理由 | 风险 / 缓解 |
|---|---|---|---|
| 实体 / 组件存储 | **保持原生数组** | 必须可序列化 + 顺序即语义 + 数组插桩可追踪（§2.2 第 1 项）；按类型查是 O(k)，k 通常 < 10 | 类型查找是线性；若将来单实体组件数上百，改「类型名 → 下标」的 side index（仍原生） |
| 组件类型注册表 | **保持 `Map`（懒初始化）** | O(1) 名字查找、需枚举；`Map` 是响应式集合，可被追踪 | 无 |
| 类型判定集合（`isRenderable` 等） | **保持 `Set`** | 值语义、`has` O(1)、可读性好 | 新增类型要同步多处判定表（既有风险，与选型无关） |
| 事件监听器 | **保持「普通对象 + 数组」** | 实测三种写法持平（9–10 ns 级，差异 <20% 且换次运行会翻转）；优先级插入排序、派发前快照的语义都建立在数组上 | 大量监听器时 `splice` 是 O(n)；当前 n 小，且派发路径零分配更重要 |
| 事件目标 ↔ 发射器 | **改弱引用**（§5.1） | 两张静态强 `Map` 都没有删除路径 → 目标与监听器闭包永不被回收；同文件夹的 `targetHooks` 已是 `WeakMap` | 需保证 key 是对象（`IEventTarget` 本就是对象）；行为变化仅「对象被回收后再取发射器得到新实例」，这是正确语义 |
| 资源 id 表 | **保持强 `Map` + 显式 `delete`** | 需要枚举全部（`getAllLoadedAssetDatas`）；`WeakMap` 不可枚举 | 忘 `delete` 即泄漏（`AssetData.ts:92-103` 是唯一清理路径，建议加测试盯住） |
| GPU 缓存 | **保持 `WeakMap` / `ChainMap`** | 弱键随 device / scene 释放；多键链式避免字符串拼接 | `ChainMap` 的 primitive key 包装表是无界强 `Map`（`ChainMap.ts:128-145`），见 §8 |
| GPU 资源池 | **保持自研 `createResourcePool`** | 池的是同步 `destroy()` 的对象，`generic-pool` 那类异步池语义不匹配 | 单 device 淘汰要扫桶（`ResourcePool.ts:124-141`，O(buckets)） |
| 场景遍历 / 剔除 | **4 处一处不漏地改**：`concat` → `push`（§5.2） | 实测 30–60×（一个数量级以上）；零依赖、零语义变化 | 同一 `computed` 的失效粒度不变；四处一起改并有「遍历序列不变」断言 |
| 拾取 | **暂不引入空间索引**；先维持线性 + 层级包围盒剔除 | 实测 10 000 对象单次查询 60–110 µs；建一次 2D 网格 0.6–1.0 ms；拾取是低频事件，且**索引要跟着每帧变换维护**。若真要做，索引也放逻辑层闭包（不响应式、不进序列化） | 10 万级场景或「每帧多次查询」出现时另立 issue：先自研均匀网格（§6.1 脚本里的实现约 40 行） |
| ticker 调度 | **加脏标记**（P1，可选） | 实测 2000 项每帧 25–50 µs → 脏标记后 <0.1 µs；每帧 sort 是纯浪费。**同类问题的正解已经在本仓落地**：`TaskScheduler` 用「插入时保持有序 + 帧初快照」绕开了每帧 sort（`TaskScheduler.ts:367,390`） | 动的是调度核心；需补「帧内注册 / 优先级变更」回归用例 |
| A* 优先队列 | **保持自研二叉堆 + TypedArray** | 已是既有实现（`NavMeshQuery.ts:326-368`，约 40 行），零依赖、可复用 | 无 |
| 有序映射 | **不引入** | 无「按 key 范围遍历」需求；`ordered-map` 停更 12 年、`@js-sdsl/ordered-map` 3.4 KB gzip 换不来收益 | 若将来出现范围查询需求：优先自研 Treap / 跳表，或按 §4.2 例外条件评审 |
| 不可变数据 | **不引入 immer** | 产出冻结 → 响应式静默失效（§3.4）；两套变更模型互斥 | — |
| 响应式引擎替代 | **不引入 mobx** | 功能重叠且互斥（§3.4）；53.9 KB min | — |
| 环缓冲 | **暂不引入**（需要时自研） | 当前无 FIFO 场景；实测 `shift` 与环缓冲差约 7×，但**没有场景**就不该加结构 | 真需要时照 §3.1 的 12 行版本写，185 B gzip |
| 空间索引库（rbush / quadtree） | **暂不引入** | rbush 是 **2D** R-tree（npm 描述原文 `2D spatial index for rectangles`），本仓包围盒是 3D；索引一致性成本高于收益 | 例外条件见 §4.2；3D 需求出现时优先自研网格 / BVH |
| 字典键（名字注册表） | **裸 `{}` 改 `Object.create(null)` 或 `Map`**（§5.3） | 键来自外部 JSON（`__class__`），实测会撞上 `constructor` / `toString` / `__proto__`；且 `Object.create(null)` 与 `{}` **同速**（噪声内） | 动 `ClassUtils` 全链路，需补「非法 `__class__` 不崩、不污染原型」用例 |

### 4.2 例外条件：什么情况下**可以**引入第三方数据结构库

四条**同时**满足才进入评审（缺一条就按「不引入」处理）：

1. **只在运行时私有结构里**：不进 JSON、不进 `readonly` 数据接口、不被 `logic()` 托管。
   ——因为序列化只认 `Object`+`Array`（§3.6），响应式只认四种原生集合（§3.4）。
2. **包体不过线**：典型用法 **≤ 约 7.4 KB 裸体积**（R9 core 档 380 309 B × 2%），且 ESM + 自带 `.d.ts` + `sideEffects:false` + 有可用的子路径 `exports`（§3.2 反例：mnemonist）。
3. **不新增 R2 基线**：`node scripts/check-module-side-effects.mjs --strict` 与
   `node scripts/check-toplevel-new.mjs` 都绿——模块级 `new Map/Set/WeakMap/…`、启动型调用、`globalThis` 写入都算新增。
4. **有本仓场景的实测收益**：拿出 `scripts/bench/` 下的对照数据（像 §6.1 那样），证明「收益 > 维护成本」；
   不接受「权威库说它快」。

**明确不受这四条约束的**：`packages/editor` 是**应用层**（它已经有 `element-plus` / `pinia` / `cordis` 等一堆依赖），
编辑器内部用第三方容器不在本文的「引擎」范围内；`packages/math` 的 `earcut` 是**算法**依赖（多边形三角化），
不是容器，也不适用本文。

### 4.3 评审清单（提 PR 时用）

1. 它进的是**数据模型**还是**运行时私有结构**？（数据模型 → 一律原生）
2. 典型用法**打包后**多少字节？跑过 §6.2 吗？
3. `conditions: ['import']` 能解析吗？（子路径 `exports` 只写 `require` 的库会在 ESM 下炸）
4. R2 两条门禁是否仍绿？新依赖有没有在 import 时分配缓存？
5. 收益有**本仓场景**的对照数据吗？（不是 upstream benchmark）

---

## 5. 现在就该改的三处（零依赖，不含选型）

> 本 PR **只做决策与验证**，不动这三处代码；它们各自的改动范围、验收与风险记在这里，作为后续 issue 的依据。

### 5.1 事件目标表：静态强 `Map` → `WeakMap`（泄漏）

**现状**（`packages/event/src/EventEmitter.ts`，行号为本文撰写时的 HEAD）：

| 表 | 类型 | 写入 | 删除 |
|---|---|---|---|
| `targetEmitterMap`（目标 → 发射器） | `Map<unknown, EventEmitter>`（`:40-50`） | 构造时 `:165` | **无** |
| `emitterTargetMap`（发射器 → 目标） | `Map<EventEmitter, IEventTarget>`（`:55-65`） | 构造时 `:166` | **无** |
| `emitterListenerMap`（发射器 → 按事件名的监听器表） | `Map<EventEmitter, ObjectListener>`（`:70-80`） | `on()` 时 `:326` | `off()` 不带 type 时 `:360` |

`emitterTargetMap` 不是死代码——派发时要靠它拿 `event.target`（`:214,495,558,584,626`）；
`targetHooks` 已经是 `WeakMap`（`:85-97`），说明「目标 → X」这类表用弱引用是本文件夹里**已有的做法**。

**后果**：只要某个目标对象取过一次发射器（`logic(obj).emitter` / `eventEmitterOf(obj)`），
它的条目就永远留在 `targetEmitterMap` 里（没有删除路径，也没有 `dispose` / `clear` API），
于是**场景 `dispose()` 之后，目标对象、它的发射器及其监听器闭包都回收不掉**。
`emitterListenerMap` 只在 `off()` 不带参数时清空，因此不能指望它兜底。

**改法**：
- `targetEmitterMap` → `WeakMap`（键是对象，本来就是 `IEventTarget`）；
- `emitterTargetMap` → `WeakMap`（键是发射器实例）；
- `emitterListenerMap`：把监听器表搬到发射器**实例字段**（`:326` 处本来就是在给 `this` 建表），
  这样连 `WeakMap` 都不需要，也不会出现「发射器被回收、表里残留」的问题。
- 注意 `Map<unknown, …>` 的 `unknown` 键意味着**理论上**允许非对象键；改弱引用前要先确认调用方只传对象
  （`IEventTarget` 的定义就是对象，`getEventEmitter(target: IEventTarget)`）。

**验收**：`packages/event/test/` 加用例——清空监听后再 `emit` 不再触达旧监听器
（私有表没法直接断言，用这条语义验证）；`docs/EVENT_HIERARCHY.md` §四补一句「目标表是弱引用，随对象回收」。

### 5.2 场景遍历：`concat` → `push`（实测 30–60×，同模式共 **4 处**）

**现状**：四处**同构**写法——用数组当栈 / 队列展开实体树，每展开一个节点就整体复制一次剩余队列：

| # | 位置 | 函数 / 场景 | 当前写法 |
|---|---|---|---|
| 1 | `packages/feng3d/src/scene/ScenePickCache.ts:36-63`（复制在 `:62`） | `collectActiveModels`（渲染 / 拾取候选，`computed`） | `object3Ds = object3Ds.concat((r_object3D.children ?? []).map(c => toRaw(c)))` |
| 2 | `packages/feng3d/src/scene/Scene.ts:64-83`（复制在 `:79`） | `collectComponentsInChildren`（响应式遍历收集指定类型组件，供 `behaviours` 用） | `object3Ds = object3Ds.concat((r_object3D.children ?? []).map(c => toRaw(c)))` |
| 3 | `packages/feng3d/src/scene/Scene.ts:287-313`（复制在 `:308`） | `mouseCheckObjects`（拾取候选，帧内缓存，下标扫描） | `checkList = checkList.concat((reactive(checkObject).children ?? []).slice())` |
| 4 | `packages/feng3d/src/scene/SceneUtil.ts:25-50`（复制在 `:46`） | `getActiveRenderers`（收集渲染对象 + 视锥剔除） | `object3Ds = object3Ds.concat((object3D.children ?? []))` |

> 表中的代码片段略去了 `as Object3D` / `as Object3D[]` 类型断言，只为对照写法。

**实测**（§6.1 `scene` 组，多次运行，1000 / 5000 节点）：`concat` 170–440 µs / 1.1–2.4 ms，
`push` 7–10 µs / 40–43 µs——比值落在 **30–60×**（`concat` 的成本 ≈ 节点数 × 队列平均长度，队列越长越糟）。
量级已经超出「微优化」范畴：第 1 处是 `computed`（动画场景里每次失效都重跑），第 3 处是拾取候选收集。
微基准复刻的是第 1 处的写法，但四处**逐字同构**（都是「`X = X.concat(children)` 之后 `pop()` 或按下标扫描」），
修法与收益同量级。

**改法**（**四处一起改**，一个 issue / 一个 PR，避免「只改一处漏三处」）：
- 栈式（#1 / #2 / #4）：`for (const child of children) object3Ds.push(child)`；
- 下标扫描式（#3）：`for (const child of children) checkList.push(child)`；
- 其余不动：`toRaw(...)` / `slice()` 的映射照旧。

**风险 / 验收**：遍历顺序必须一致——`concat` 与逐个 `push` 都是「按 `children` 顺序追加到末尾」，
`pop()` 仍取最后一个（#3 的 `checkList[i++]` 也仍按原序扫描），所以命中顺序不变。
验收除现有 `SceneCulling.spec.ts` / `SceneGate.spec.ts` / `ScenePickCache` 相关用例兜底外，
再逐处对照「改前 / 改后遍历到的对象序列」完全相同（四处各一条断言）。

### 5.3 名字注册表：裸 `{}` → `Object.create(null)`（原型链碰撞）

**现状**：`packages/polyfill/src/ClassUtils.ts:76-95` 的 `_definitionCache`（模块级 `{}`，`:181`）与
`defaultInstMap`（`:103`）都是裸对象字典，而键来自反序列化的 `__class__`
（`Serialization.ts:911,945` 用 `spv[__class__]` 直接查）。

**实测**（§6.3 `safety` 组）：`({})['constructor']` 是 `function`、`'constructor' in {}` 为 `true`、
`obj['__proto__'] = {…}` 会**改原型**；`Object.create(null)` 与 `Map` 都对这三项免疫。
且 `Object.create(null)` 与 `{}` 的查找**同速**（多次运行 ×0.96–×1.05，噪声内），而 `Map` 慢 **25–40%**。

**改法**：两处字典改 `Object.create(null)`（**不到 10 个字符**的改动），保持其余逻辑不动。
**验收**：加「`__class__` 为 `constructor` / `__proto__` / `toString` 时反序列化不崩、不污染原型」的用例。
**风险**：`console.warn` 路径（`:98`）在未注册时仍会「沿 `globalThis` 路径查找」——那是另一条更大权限的路径，
**不在本决策范围**，但值得单独立 issue（它允许 JSON 指定任意全局路径）。

---

## 6. 可执行验证

### 6.1 微基准

```sh
node scripts/bench/data-structure-bench.mjs            # 全部
node scripts/bench/data-structure-bench.mjs --only=ticker
```

采样方式：每个用例取 **7 次采样的最小值**（这台机器常有后台负载，中位数会被尖峰污染）；
`scene` 组每个样本内重复遍历 N 次再换算成「一次遍历」。
**同机重复运行的绝对值会差 1.5–2 倍，只有 ×比值稳定**——所以下面每行都带 ×。

某次运行的原始输出（Node v22.23.2 / win32 x64；该次机器有负载，绝对值偏高）：

```text
[scene · 1000 节点（50 组 × 20）· 一次完整遍历]
  concat 展开（现状）                                   388.95 µs
  push 展开                                           9.25 µs  ×0.02
[scene · 5000 节点（50 组 × 100）· 一次完整遍历]
  concat 展开（现状）                                     2.39 ms
  push 展开                                          39.73 µs  ×0.02
[ticker · 2000 个注册项 · 每帧成本]
  每帧 sort（输入已排序）                                   49.11 µs
  每帧 sort（帧内有新注册）                                  52.15 µs  ×1.06
  脏标记：只在变化后 sort                                    80.0 ns  ×0.00
[pick · 10000 个矩形 · 单次查询（建索引 999 µs 未计入）]
  线性扫描                                            107.40 µs
  网格索引查询                                            9.41 µs  ×0.09
[dispatch · 6 种事件 × 每种 6 个监听器]
  普通对象 + 数组（现状）                                      9.0 ns
  Map + 数组                                           9.2 ns  ×1.01
  Map + Set                                         10.5 ns  ×1.16
[queue · 定长 FIFO]
  Array.shift（定长 1024）                             185.6 ns
  环缓冲（定长 1024）                                      26.1 ns  ×0.14
[pool · 临时向量]
  每次新建对象                                            37.4 ns
  对象池复用（预热 1024）                                    25.2 ns  ×0.67
[dict · 1000 个字符串键]
  普通对象（{}）                                          27.0 ns
  无原型对象（Object.create(null)）                        25.9 ns  ×0.96
  Map                                               34.8 ns  ×1.29
```

**怎么读这张表**（这几条正是 §4.1 的依据）：

| 观察（多次运行的稳定结论） | 结论 |
|---|---|
| `concat` 写法比 `push` 慢 **30–60×**（1000 / 5000 节点都是这个量级） | §5.2 是**确定要改**的，收益大于任何选型收益 |
| ticker 每帧 sort 在 2000 项时 **25–50 µs**（≈60 fps 帧预算的 0.15–0.3%） | 不是首要瓶颈；脏标记是「顺手清理」级（降到 <0.1 µs），**不**值得为它引库 |
| 拾取 10 000 对象线性 **60–110 µs**，而建一次网格 **0.6–1.0 ms** | 拾取是低频事件：**索引要摊销大约 10 次查询才回本** → 暂不引入（§4.1） |
| 三种派发写法在 **9–10 ns** 级（差异 <20%，且换次运行会翻转） | 事件表没有换的理由；`Map + Set` 略慢 |
| 环缓冲比 `shift` 快 **约 7×**（两次运行 7.1 / 7.1） | 但**没有使用场景**——「更快的结构」不等于「该出现的结构」 |
| 对象池 vs 每次新建：两次运行分别 **×0.67 与 ×1.15** | 池**没有稳定的速度收益**；它的价值是复用（GC 抖动 / GPU 资源），别当性能优化引入 |
| `Object.create(null)` 与 `{}` 同速（×0.96–×1.05），`Map` 慢 **25–40%** | 安全修正是**免费的**（§5.3）；「为了安全改用 `Map`」在本场景还要付 25–40% |

### 6.2 包体实测（复现 §3.1）

候选库装在**仓库外**的临时目录（**不进 `package.json` / 锁文件**）：

```sh
# 1) 临时目录装候选（不碰本仓依赖）
mkdir -p "$TEMP/feng3d-ds-candidates" && cd "$TEMP/feng3d-ds-candidates"
echo '{"name":"ds-candidates","private":true,"version":"0.0.0"}' > package.json
npm install --no-save immer@11.2.14 mobx@7.1.8 rbush@4.0.1 mnemonist@0.40.8 \
  @js-sdsl/ordered-map@4.4.2 denque@2.1.0

# 2) 把下面这段存成 tmp/measure-sizes.mjs，在**本仓根目录**运行（借用本仓的 esbuild）
node tmp/measure-sizes.mjs
```

```js
// tmp/measure-sizes.mjs（临时文件，不提交；与本仓 scripts/check-bundle-size.mjs 同一口径：esbuild + minify + gzip9）
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import * as esbuild from 'esbuild';

const WORK = join(process.env.TEMP ?? process.env.TMPDIR, 'feng3d-ds-candidates');
const cases = {
    immer: { api: "import { produce } from 'immer';\nexport const use = (s) => produce(s, (d) => { d.x += 1; });\n" },
    mobx: { api: "import { observable, autorun, computed } from 'mobx';\nexport const use = (v) => { const o = observable({ v }); autorun(() => computed(() => o.v)); };\n" },
    rbush: { api: "import RBush from 'rbush';\nexport const use = () => new RBush();\n" },
    jsSdsl: { api: "import { OrderedMap } from '@js-sdsl/ordered-map';\nexport const use = () => new OrderedMap();\n" },
    denque: { api: "import Denque from 'denque';\nexport const use = () => new Denque();\n" },
    // mnemonist 的 "./*" 子路径只声明了 require 条件：纯 ESM 解析会失败，加 require 才拿得到体积
    'mnemonist(import)': { api: "import LRUCache from 'mnemonist/lru-cache';\nexport const use = (cap) => new LRUCache(cap);\n" },
    'mnemonist(import+require)': { api: "import LRUCache from 'mnemonist/lru-cache';\nexport const use = (cap) => new LRUCache(cap);\n", conditions: ['import', 'require'] },
    'mnemonist(root)': { api: "import { LRUCache } from 'mnemonist';\nexport const use = (cap) => new LRUCache(cap);\n" },
};

for (const [name, c] of Object.entries(cases))
{
    const entry = join(WORK, `entry-${name}.mjs`);
    writeFileSync(entry, c.api, 'utf8');
    try
    {
        const out = await esbuild.build({
            entryPoints: [entry], bundle: true, minify: true, write: false,
            format: 'esm', platform: 'neutral', mainFields: ['module', 'main'],
            conditions: c.conditions ?? ['import'], logLevel: 'silent', absWorkingDir: WORK,
        });
        const bytes = Buffer.from(out.outputFiles[0].contents);
        console.log(name, bytes.length, gzipSync(bytes, { level: 9 }).length);
    }
    catch
    {
        console.log(name, 'ERROR（解析失败）');
    }
}
```

实测输出（本次运行）：

```text
immer 12485 4959
mobx 53880 16016
rbush 5756 2220
jsSdsl 10652 3377
denque 6249 1743
mnemonist(import) ERROR（解析失败）
mnemonist(import+require) 7233 2562
mnemonist(root) 20843 6389
```

要点：`conditions: ['import']` 是**故意**的——它就是本仓（Vite / esbuild 默认）的解析条件；
mnemonist 子路径在这里直接报 `Could not resolve`（§3.2），补上 `require` 才得到 7 233 B。
若把 `require` 条件同时用于**根入口**，esbuild 会解析到 CJS 的 `index.js`，体积变成 102 740 B（上表最后一行）。

### 6.3 正确性验证

`node scripts/bench/data-structure-bench.mjs --only=safety` 的输出（同一次运行的尾部）：

```text
[safety] 普通对象当字典的原型链碰撞
  plain["constructor"]         → function
  plain["toString"]            → function
  "constructor" in plain       → true
  nullProto["constructor"]     → undefined
  map.get("constructor")       → undefined
  obj["__proto__"] = {polluted:true} 后 "polluted" in obj → true
  null-proto 同操作后 "polluted" in obj → false
```

immer 的冻结行为（在临时目录里跑，`immer@11.2.14`）：

```sh
cd "$TEMP/feng3d-ds-candidates" && node -e "
import('immer').then(({ produce }) => {
  const base = { nested: { v: 1 } };
  const next = produce(base, (d) => { d.nested.v = 2; });
  console.log('frozen:', Object.isFrozen(next), 'extensible:', Object.isExtensible(next));
});"
# frozen: true extensible: false
```

---

## 7. 落地清单（按 ROI 排序）

| 优先级 | 事项 | 预期收益 | 验收 |
|---|---|---|---|
| **P0** | §5.1 事件目标表改弱引用 | 消除「用过事件的对象永不回收」 | `packages/event/test/` 新增用例 + R2 两门禁绿 |
| **P0** | §5.3 `ClassUtils` 字典改 `Object.create(null)` | 外部 `__class__` 不再撞原型链 | 新用例覆盖 `constructor` / `__proto__` / `toString` |
| **P1** | §5.2 场景遍历的 **4 处**一起改 `push` | 场景收集快 30–60×（每次失效重算都受益） | `SceneCulling.spec.ts` / `SceneGate.spec.ts` 绿 + 四处「遍历序列不变」断言 + §6.1 前后对比 |
| **P1** | `Ticker` 加脏标记 | 2000 项时每帧省 25–50 µs | `Ticker.spec.ts` 补「帧内注册 / 优先级变更」用例 |
| **P2** | 拾取空间索引（仅当出现 10 万级 / 每帧多次查询的场景） | 单查询降一个量级 | 先自研均匀网格，用 §6.1 的 `pick` 组证明摊销回本 |
| **P2** | `ChainMap` primitive key 包装表（`ChainMap.ts:128-145` 的 `keyMap` 是**无界强 Map**，`delete` 不清理） | 消除「大量不同字符串 key 常驻」的隐患 | 改成「只包对象 key / 或加 LRU 上限」+ 用例 |

## 8. 风险与未决

| 风险 | 影响 | 缓解 |
|---|---|---|
| 本文的「不用第三方」被当成「永远不能引库」 | 将来确有需求时寸步难行 | §4.2 给了 4 条例外条件，照它走即可 |
| §2.1 的计数会随代码漂移 | 文档与实现不符 | 计数标了「快照」并附复跑命令；引用一律以脚本输出为准 |
| §5.1 改 `WeakMap` 后，「对象被回收 → 再取发射器得到新实例」 | 若有人依赖「同一对象永远同一发射器」的错觉，会拿到空监听器表 | 对象被回收意味着没人持有它，不存在「同一对象」；用例明确这条 |
| §5.3 的 `ClassUtils` 还有 `getDefinitionByName` 的「沿 `globalThis` 路径查找」 | 外部 JSON 可指定任意全局路径（比原型链碰撞更宽的权限） | 单独立 issue，不在本决策范围 |
| `ChainMap` 的 `keyMap` 无界 | 长时间运行 + 大量字符串 key 的缓存（如 `WGPUPipelineLayout` 的 `shaderKey`）会缓慢增长 | §7 P2 |
| 微基准只代表本机 Node | 浏览器 / 移动端可能不同（尤其 JIT 与 GC） | 结论只用「数量级」；真要量化浏览器端，用 `BENCHMARK_BASELINE.md` 那套示例页测帧时间 |

---

## 附录 A：本次实测来源

| 论断 | 来源（实测方式） |
|---|---|
| 包体（min / gzip） | 本仓 `node_modules/esbuild` 打包 + `zlib.gzipSync`（§6.2 命令） |
| 注册表解包体积 / 版本 / 依赖 / `sideEffects` / `exports` | `registry.npmjs.org/<pkg>/latest` 直查（本次抓取） |
| stars / 最后推送 / archived | `api.github.com/repos/<owner>/<repo>` 直查（本次抓取） |
| `ordered-map` 停更 | `registry.npmjs.org/ordered-map` 的 `time`（`0.1.0` = 2014-11-04，其后无版本） |
| 微基准数字 | `node scripts/bench/data-structure-bench.mjs`（Node v22.23.2 / win32 x64） |
| 结构计数 | §2.1 的 PowerShell 命令（`packages/*/src`，排除 spec / examples） |
| 响应式判据 | `packages/reactivity/src/shared/general.ts:26-48`、`reactive.ts:49-71`、`logic.ts:70-97` |
| 序列化契约 | `packages/serialization/src/Serialization.ts:4,206-241` |
| immer 产出被冻结 | `immer@11.2.14` 本地实测（§6.3） |
| mobx 是 Proxy 引擎 | mobx 官方文档《observable-state》：「The object returned by `observable` will be a Proxy」（本机直连该站不可达，只作文字引用、未作为验收链接） |
| 包体门禁与容差 | `scripts/check-bundle-size.mjs:30,33-57`、`scripts/bundle-size-baseline.json` |
| R2 门禁 | `scripts/check-module-side-effects.mjs`、`scripts/check-toplevel-new.mjs`、`scripts/toplevel-new-baseline.json` |

## 附录 B：不引入清单（一句话理由）

| 候选 | 结论 | 一句话 |
|---|---|---|
| `ordered-map` 0.1.0 | 不引入 | 2014 年唯一版本，无类型、无构建、停更 12 年 |
| `@js-sdsl/ordered-map` 4.4.2 | 不引入 | 3.4 KB gzip + C++ STL 风格 API，本仓无范围查询需求 |
| immer | 不引入 | 产出冻结 → 响应式静默不代理；与代理写入是两套模型 |
| mobx | 不引入 | 完整响应式引擎，与 `@feng3d/reactivity` 重叠且互斥 |
| rbush / quadtree | 暂不引入 | 2D 索引 + 一致性维护成本，换不来低频查询的收益 |
| mnemonist | 不引入 | 子路径缺 `import` 条件（纯 ESM 解析失败）；根入口 20.8 KB min / 6.4 KB gzip，给 `require` 条件则解析到 CJS 整库 24.7 KB gzip |
| denque | 不引入（仓库已归档） | 无 FIFO 场景；真需要时 12 行自研 185 B gzip |
| generic-pool 类异步池 | 不引入 | 池的是同步 `destroy()` 的 GPU 对象，语义不匹配 |
| 第三方向量 / 矩阵 | 不引入（不适用） | `@feng3d/math` 已纯函数化，数值层用 `TypedArray` + 模块级纯函数 |
