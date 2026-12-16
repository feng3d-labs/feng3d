# 开发规范（严格执行）

本文件是本项目所有开发规范的**唯一权威来源**。所有代码（含人工编写和 AI 辅助生成）都严格执行。DSH（DeepSeek Harness）会自动加载本文件作为项目指令。开发工具链统一为 DSH，**不再使用其他 AI 工具专属的配置文件**，规范一律写在本文件或子包的同名文件中。

---

## 1. 反馈回路：改前先红，改后看日志

### 1.1 改 bug 前：先建一个能红的复现

第一步不是读代码，是**让这个 bug 在一个可重跑的命令里红给你看**。
这一步是 [packages/editor/AGENTS.md](packages/editor/AGENTS.md) 里 Bug 修复流程「理解」阶段的落地判据——
**理解完成的标志是复现红了**，不是「我看懂了」。三条全中才算建好：

1. 你能**指名一条命令**（脚本路径 / 测试调用 / curl / 桥接调用如 `view.probe`）；
2. 你**已经至少跑过一次**，并把调用与输出展示出来（脱敏后再贴）；
3. 它在**当前代码**上必定失败，且打到**用户报告的那个症状**（不是相邻症状）。

- **最小化**：一次砍掉一个输入 / 调用方 / 配置 / 数据 / 步骤，砍到再砍任何一个环节它就不红了——
  剩下的每个元素都必须是承重的。
- **没有 loop 就不要开始猜**：拿不到可复现的环境时**停下并说明**——列出试过什么，
  然后向用户要三样之一：(a) 能复现的环境访问，(b) 脱敏的捕获物（HAR / 日志 / 录屏），(c) 允许加临时埋点。
- **先列假设再动手**：插桩前先写下 3–5 个**排好序**的假设并展示给用户（不阻塞，用户可以在你继续时回话）。
  说不出预测的假设只是感觉——丢掉，或写到能说出预测为止。
- **一次只改一个变量**：每个探针都要对应上面某个假设的预测。调试日志打**唯一前缀**
  （如 `[DEBUG-a4f2]`），收尾用**一次 grep** 清干净——没打标记的会活下来，打了标记的必死。
- **有正确 seam 时先写回归测试再修**。没有正确 seam，这件事本身就是发现——记下来，不要硬造 seam。
- **收尾**：原复现不再复现、回归测试通过（或记明「无 seam」）、`[DEBUG-` 全摘、
  一次性原型删除或移入带标记的目录、把**最终正确的假设**写进 commit message。

### 1.2 改完代码后：检查运行日志
- 路径：`packages/feng3d/examples/logs/frontend_*.log`（按时间排序，取最新的）
- 上下文压缩后也不能忘记
- 有报错必须修复后才能结束

## 2. 纯数据声明式风格
- 场景用单个 Object3D 字面量定义（参照 `packages/feng3d/examples/src/base/Container3DTest.ts`）
- 不使用 `new`、`createXxx()` 命令式 API
- 纯数据接口 + `__type__` 字面量

## 3. Logic 工厂函数化（issue #674）
- **所有 XxxLogic 都是工厂函数，不允许 class 定义**：`interface XxxLogic` 描述行为契约，`function xxxLogic(data): XxxLogic` 创建实例。
- **工厂闭包直接返回对象字面量**（2026-10-05 口径修订）：不要共享原型、不要 `Object.create(proto)`、不要 `this`、不要 `_` 前缀状态字段——
  私有状态一律工厂内的 `const` / `let`（闭包捕获）；每个实例各有自己的 getter / 方法闭包（用内存换直观）。原 `createLogicProto` API **已删除**。
- 注册值就是工厂函数：`registerLogic('Xxx', xxxLogic)`（`LogicFactory` 只接受函数，见 issue #653；门禁 `node scripts/check-register-logic-factory.mjs` 挂在 `prelint:ci` 上）。
- **继承 = 接口继承（类型层）+ 组合基座行为（运行时）**：
  - `interface SubLogic extends BaseLogic` 保住类型体系；
  - 基座导出 `createXxxLogicBase(...)`（返回 `{ state, members }`）或一组**模块级行为函数**（如 `geometryBounding(logic)`、`geometryRaycast(logic, ...)`、`initComponents(logic, state)`）；
  - 子类工厂**显式列出 / 委托**基类成员（`get indices() { return state.indices.value; }`、`init(entity) { members.init(entity); }`）；
  - **不要用 `...base` 展开或 `Object.assign` 合并**——那会把 getter 立刻求值成固定值，丢掉惰性。
- ComponentLogic.entity / .component 是 getter（只读）
- init() 接收可选 object3D 参数；覆写时显式调用基类行为（`members.init(entity)` 或基座函数）
- 需要「基座调子类覆写」时（如变换工具的场景回调），用 state 上的 `self` 字段：最派生工厂在 `return` 前写 `state.self = logic`，基座经它分派。
- **存量 class 已全部迁移完毕**（#674，批 0–3）：本仓不再有 `class XxxLogic`——门禁 `scripts/check-register-logic-factory.mjs` 按 AST 拦下新写的
  `class XxxLogic` / `class XxxLogicBase`（与「注册值必须是工厂函数」同一条判据，挂在 `prelint:ci` 上）。

完整范本（几何链，见 `packages/feng3d/src/geometry/Geometry.ts`、`packages/feng3d/src/primitives/CubeGeometry.ts`、`packages/feng3d/src/materials/Material.ts`）：

```ts
// 基座：computed 状态可组合 + 行为是模块级纯函数
export function createGeometryLogicState(getVertices, getVertexIndices, data): GeometryLogicState
export function geometryBounding(logic) / geometryRaycast(logic, ray, d, c) / geometryBeforeRender(logic, ro)

// 子类：闭包状态 + 对象字面量（显式列出继承成员）
export function cubeGeometryLogic(data: CubeGeometry): CubeGeometryLogic
{
    const attrTable = { /* ... */ };                 // 原实例状态 → 闭包 const
    const indicesComputed = computed(() => buildIndices());
    const state = createGeometryLogicState(() => attrTable, () => indicesComputed.value, data);

    const logic: CubeGeometryLogic = {
        get vertices() { return attrTable; },
        get vertexIndices() { return indicesComputed.value; },
        get indices() { return state.indices.value; },
        get draw() { return state.draw.value; },
        get bounding() { return geometryBounding(logic); },
        raycast(ray, shortestCollisionDistance, cullFace) { return geometryRaycast(logic, ray, shortestCollisionDistance, cullFace); },
        beforeRender(renderObject) { geometryBeforeRender(logic, renderObject); },
    };

    return logic;
}
registerLogic('CubeGeometry', cubeGeometryLogic);
```

> 组件链（Behaviour/Renderable/Entity/Container/Object3D）的基座都是 `createXxxLogicBase(data)` 返回 `{ state, members }` 的形态，
> 子类工厂 `const { state, members } = createBehaviourLogicBase(data);` 后逐项委托；`initComponents(logic, state)` 由**最派生**工厂在自身字段装完后调用（issue #222）。

## 4. 文件组织
- 纯数据接口与 Logic 合并到同一文件（如 Behaviour.ts 包含 interface Behaviour + `behaviourLogic` 工厂）
- import 用 `logic` 函数（不用 `componentLogic`），局部变量冲突时用 `getLogic` 别名
- 避免默认导出、避免不必要的导出
- 避免动态 `import('./x').Type`，改用顶部 `import type { Type } from './x'`

## 5. 命名规范
- 类：PascalCase
- 函数/变量：camelCase
- 常量：UPPER_SNAKE_CASE
- 响应式代理变量：`r_` 前缀（详见第 8 章）

## 6. 代码风格（由工具强制，勿手改）
- 4 空格缩进、LF 换行、UTF-8
- 大括号 Allman 风格（左大括号换行）
- 语句必须以分号结尾（根 eslint `semi: error`）
- 单引号、多行尾随逗号
- 由 `.editorconfig` + `.vscode/settings.json` + 各 `eslint.config.js` 执行
- 注释用简体中文，公共 API 必须有 JSDoc

## 7. 仓库形态（单仓多包）

- **当前形态**：`packages/*` 下每个目录都有 `package.json`（**包数以目录实测为准，本文不写死数字**；口径见 `scripts/check-package-counts.mjs`）**由主仓直接追踪**（普通目录，非 submodule），改动直接在主仓提交。其中 `packages/ui`（`@feng3d/ui`，收编自外仓）仍是 `"private": true`——不参与 npm 发布，详见 §16
- **站点快照**：`packages/feng3d.com` 是官网 <http://feng3d.com> 的静态站点源码（同步自 `gitee.com/feng3d/feng3d.com`），`"private": true`，**不参与构建 / 类型检查 / npm 发布**，只走 GitHub Pages 发布（见 §16）。它的文档与 `docs/_media/` 下的示例工程不套用本仓源码门禁，已排除的位置与理由见 [packages/feng3d.com/README.md](packages/feng3d.com/README.md)
- 仓库当前**不含任何 submodule**：原先作为外部参考源码的 `references/three.js` 已整体移除（它不参与构建与发布，移除不影响功能）。需要对照 three.js 实现时请从上游自行获取，不要再假设仓库内存在该目录
- **历史**：`bb19b24f` 曾把 23 个包迁移为 git submodule（多仓联邦），因「主仓每次重构都要手动逐个同步 submodule 指针」的摩擦成本过高，于 `18ef3a29` 全部转回主仓源码。**不要再按 submodule 流程操作 `packages/`**
- **配套仓库**：`@feng3d/tsl` **已收回主仓**——代码在 `packages/tsl`，是 workspace 成员（收编批 issue #709，总纲 #708）。它解决的是本仓最大的架构欠账「着色器双份人工维护」，后续阶段（feng3d 引擎着色器与 examples 的 TSL 化）见 `docs/ARCHITECTURE_V2.md` §P2。`@feng3d/editor` **已收回主仓**——代码就在 `packages/editor`（主仓追踪 **735 个文件**），是 **workspace 成员**（根 `workspaces` 的 `packages/*`），依赖写的是 `feng3d: "*"`，**不再是"独立在外仓、与主仓 API 失联"**；CI 有 `editor:` job（`npm run lint --workspace feng3d-editor` + `scripts/check-editor-types.mjs` 分类门禁）与 `editor-e2e:` job（浏览器端到端）。编辑器自身的形态、分期与结论见 [packages/editor/docs/ARCHITECTURE.md](packages/editor/docs/ARCHITECTURE.md)（§4 分层 / §8 P4 / §6 / §10）

## 8. 响应式对象使用规范（核心，由 eslint-plugin-feng3d 强制执行）

> 执行机制：根 `eslint.config.js` 启用 3 条自定义规则（源码 error、测试文件 off）：
> - `feng3d/reactive-naming`：`const x = reactive(...)` 的变量名必须 `r_` 前缀（可自动 fix）
> - `feng3d/no-reactive-export`：禁止导出响应式对象
> - `feng3d/no-reactive-argument`：禁止把响应式对象作为函数参数传递

### 8.1 核心原则
- 库默认不支持改变数据，仅支持读取；修改数据通过 `reactive()`/`computed()`/`effect()` 进行
- 响应式对象**始终仅存在于函数或闭包内**，不得作为属性存储、导出、或作为函数参数传递

### 8.2 不返回响应式对象
- 函数返回值、对象字段都返回/保存**原始对象（raw）**
- 仅在需要建立响应式依赖的闭包内用 `reactive()` 转换为代理
- `reactive()` 通过 WeakMap 缓存：多次调用 `reactive(obj)` 返回同一代理，无额外开销

### 8.3 响应式代理用 `r_` 前缀
- 持有响应式代理的变量/字段必须以 `r_` 开头（如 `r_stats`、`r_buffer`、`r_entity`）
- 原始对象不加前缀

### 8.4 写响应式数据：避免「读响应式再写回」
- ❌ `r_counter.x++`（读取响应式字段会建立依赖）
- ✅ 从原始对象读取当前值、向响应式代理赋值新值：
  ```ts
  const counter = stats[key];           // 原始子对象，读不建依赖
  const r_counter = reactive(counter);  // 响应式代理（r_ 前缀）
  r_counter.x = counter.x + 1;
  ```

### 8.5 所有响应式属性都应该是 `readonly`
- 纯数据接口中会被响应式系统追踪的字段，类型上一律 `readonly`
- 防止外部直接赋值破坏内部不变量；写入只通过专门函数/方法经响应式代理进行
- 数据类的基础属性默认 `readonly`，数据修改通过响应式系统进行

### 8.6 传参用原始对象
- 传给其他函数时用原始对象，不用响应式代理
- 从原始对象属性获取，或用 `toRaw()` 从响应式对象还原：
  ```ts
  // ✓
  entityLogic(entity.parent);
  entityLogic(toRaw(r_entity.parent));
  // ✗
  entityLogic(r_entity.parent);
  ```

### 8.7 reactivity 库 API 边界
- API 与 `@vue/reactivity` 保持一致
- **不支持**：markRaw / shallowRef / shallowReactive / shallowReadonly / readonly / computed setter / `__v_skip`
- 扩展规则：只有 `Object.isExtensible` 不通过的对象才不响应化（Float32Array 等可响应化）

## 9. 着色器（TSL 单源）
- **着色器一律用 TSL 编写**（`packages/tsl`；issue #708 总纲 / #709 收编），由 TSL **单源**生成 GLSL + WGSL——这是本仓消除「着色器双份人工维护」这一最大架构欠账的既定路线（见 [docs/ARCHITECTURE_V2.md](docs/ARCHITECTURE_V2.md) §P2）
- **引擎内置着色器**：`packages/feng3d/src/shaders/tsl/*.ts`。手写内联字符串形式的 `*.wgsl.ts` **已全部迁完**（`packages/feng3d/src/**/*.wgsl.ts` 归零）
- **示例着色器**：`packages/webgpu/examples/src/**/*.tsl.ts`——**与原 `.wgsl` 同目录、同名**，后缀固定 `.tsl.ts`（`basic.vert.wgsl` → `basic.vert.tsl.ts`）
- **examples 有意保持 wgsl 与 tsl 双轨并存**（issue #712 范围调整后定稿）：已迁出的走 TSL，未迁的仍是 `.wgsl`。新写着色器**优先 TSL**，但**不要**为了「统一」而批量改写尚未迁移的示例
- **运行时工具着色器**：`packages/webgpu/src/utils/*WGSL.ts`（`copyDepthTextureWGSL` / `generateMipmapWGSL` 等），同样由 TSL 生成
- **GLSL 原始文件已整体归档为参考样本**（原 `packages/feng3d/src/shaders/**/*.glsl` 与 `packages/feng3d/src/materials/**/*.glsl`，共 **79 个**）：现全部位于 [`docs/archive/shaders/feng3d/`](docs/archive/shaders/README.md)（`git mv` 保留历史，**原相对子目录结构未变**），并附 [.glsl → TSL 源映射表](docs/archive/shaders/README.md)（#885）。**每个文件首行已标注「历史参考样本」**，明确不参与构建、不进入发布包、不作为翻译基准；发布包排除（`packages/feng3d/package.json` 的 `"!src/**/*.glsl"`，#713）**保留不回退**。**不要新增 `.glsl`**（新着色器走 TSL），也不要为了让它们与 TSL 版「保持一致」而修改——它们只是历史样本
- **TSL 生成结果与手写 WGSL 不要求逐字节一致**：TSL 有自己的生成风格（结构体大括号换行、`vec4<f32>` 而非 `vec4f`、成员名小写、`let`/`var` 选择、常量折叠、广播折叠等）。回归保护由 `scripts/test/tslWgslParity.spec.ts` + `scripts/tsl-parity-baseline.json`（**规范化基线**，生成结果意外变化即失败）承担；浮点结合顺序一类的改写用本地审计模式逐条核对：`TSL_PARITY_CHECK_ORIGINAL=1 npx vitest run scripts/test/tslWgslParity.spec.ts`
- WGSL 与 GLSL 差异注意：
  - 不支持 swizzle 赋值
  - `textureSample` 需均匀控制流（非均匀流用 `textureSampleLevel`）
  - `@group/@binding` 在 vertex/fragment 间同名槽位必须一致
  - **TSL 的采样器展开是两个绑定：`<name>_texture`（纹理）+ `<name>`（采样器）**——与手写常见的「sampler 在前、texture 在后」顺序相反，迁移时数据侧 `bindGroup` 要按 TSL 的顺序写

## 10. WebGPU readonly 边界
- WebGPU API 要求数组可变，但库使用 readonly 数组
- 在与 WebGPU API 交互的边界处，用 `TypeConvert.ts` 工具函数转换
- **不要简单地移除 readonly 修饰符**

## 11. 纯数据接口与 Logic 分层（核心）

> 适用所有「纯数据接口 + Logic 工厂」组合（Geometry/GeometryLogic、Object3D/Object3DLogic、Material/MaterialLogic 等）。

### 11.1 数据与行为分离
- **纯数据接口**（`interface XxxGeometry` 等）：只声明 `readonly` 字段（含 `__type__` 字面量、构造参数、可响应式追踪的数据字段），不含方法
- **Logic**（`xxxLogic()` 工厂返回的实例）：提供行为（getter/computed/方法），**对外只读**
- 数据放在接口、行为放在 Logic，二者一一对应、合并到同一文件（符合第 4 章）

### 11.2 Logic 对外全部只读
- Logic 实例上的所有字段（含顶点数据、矩阵、状态等）一律 `readonly` getter，**不暴露 setter、不暴露可写字段**
- 需要修改时，改的是**纯数据接口的字段**（经响应式代理），不是 Logic
- Logic 只暴露方法（`clone()/raycast()/beforeRender()` 等）和 `setAttributes()` 这类配置方法；像 `setAttr()` 这类内部辅助方法不进公开接口

### 11.3 修改走纯数据接口（响应式）
- 修改数据通过 `reactive(data).field = value` 写入**原始数据对象**，不操作 Logic 实例
- Logic 用 `computed` 桥接数据接口字段：getter 内 `reactive(data).field` 读取，字段变化时 computed 自动失效
- 示例：
  ```ts
  // ✓ 写入纯数据接口字段
  reactive(data).field = value;
  // ✗ 直接写 Logic（字段只读，赋值报错）
  logicInstance.field = value;
  ```
- 涉及 TypedArray / WebGPU 原生 API 的边界转换细节（如 reactive 代理数组需先 `toRaw` 还原），写在各具体实现文件的注释里，不进本通用规范

### 11.4 基接口不直接构造
- 抽象基接口（如 `Geometry`）**不声明 `__type__`**，不应直接构造 `{ __type__: 'Geometry' }`
- 只构造具体子接口（`CubeGeometry`/`PlaneGeometry` 等），它们各自声明 `readonly __type__: '<字面量>'`
- 联合类型用具体子类型联合（`Geometrys = GeometryMap[keyof GeometryMap]`），不带基接口兜底
- 按基类型分发的位置（`clone()`/`getDefaultGeometry()` 等）入参/返回值用具体子类型联合

### 11.5 子接口字段可选，工厂补默认
- 具体子接口的构造参数字段（尺寸/分段数/开关等）一律声明为**可选** `readonly field?: T`
- 默认值由 Logic 工厂顶部统一填充（`if (data.field === undefined) writable.field = <默认>`，经 `UnReadonly<T>` 断言写入）
- 这样字面量声明可省略任意字段，由工厂补全；类型声明与实现保持一致（避免「类型必填、实现按可选处理」的矛盾）

### 11.6 判据内接口：属性与数组都只读（issue #605 定口径，#625 扩维度）

> **读侧纯数据接口的每个字段都必须是 `readonly`**（§11.1 的属性维度）；**数组字段还要求数组本身只读**（`readonly T[]`）。
> 2026-10-17 起门禁两个维度都判（issue #625）：原先只判数组字段，26 处非数组字段的属性可写完全没人管——
> 「看起来管了、其实只覆盖一个维度」。扩维度后 webgpu 的 27 处属性缺失与 MaterialLike 的 12 处已清零，
> 剩下的 13 处全是**数组维度**（#605 的范围，`Matrix4x4.elements` / `GradientLike.alphaKeys` 等）。
> 执行者：`scripts/check-readonly-array-fields.mjs`（新增即失败，存量冻结在
> `scripts/readonly-array-fields-baseline.json`；本地等价命令 `node scripts/check-readonly-array-fields.mjs`，
> 随 `prelint:ci` 进 CI）。存量清单与分批策略见 [docs/migrations/READONLY_SHAPES_MIGRATION.md](docs/migrations/READONLY_SHAPES_MIGRATION.md)。

- **适用对象**（两类，都可机械判定）：名字以 `Like` 结尾且不以 `Writable` 开头的接口；声明了 `__type__` 属性的纯数据接口
- 正例 / 反例：
  ```ts
  // ✓ 属性与数组都只读
  export interface FrustumLike { readonly planes: readonly PlaneLike[]; }
  // ✗ 属性只读、数组可变：读侧形状上能 push / splice / sort，写入口开在读侧
  export interface GradientLike { readonly alphaKeys: GradientAlphaKey[]; }
  // ✗ 属性也可变：§11.1 要求纯数据接口只声明 readonly 字段
  export interface FooLike { items: Item[]; }
  // ✗ 非数组字段也要 readonly：属性维度与数组维度是两个判据（#625）
  export interface BarLike { name: string; }
  ```
- **要就地改数组，改「可写形状」（§11.3），不改读侧类型**：
  ```ts
  export interface WritableGradientLike { alphaKeys: GradientAlphaKey[]; }
  // 装配点：const r_data = reactive(data) as WritableGradientLike;
  ```
  注意 `sort()` 在只读数组类型上**不存在**：必须「取出 → 排序 → 经可写形状整体赋回」或整体替换
- **不适用 / 排除项**：`Writable*` 形状（它们就是写侧）；WebGPU 边界（第 10 章）——
  `Matrix4x4.elements`、`RenderPassDescriptor.colorAttachments` 等**不要靠删 `readonly` 修**，
  按第 10 章用 `TypeConvert.ts` 转换，它们冻结在基线里；非纯数据接口（WebGPU 描述符、
  编辑器 UI 类型、GLTF 解析中间类型）**不参与判据**，只统计（否则会天天误报）
- **已知局限**（有意不查，见脚本注释）：类型别名里的数组、class 字段、type 字面量、
  嵌套数组的**内层**（纵深 1 层）、索引签名

## 12. 提交规范
- 使用约定式提交（Conventional Commits），**简体中文描述**：
  ```
  <类型>(<范围>): <简短描述>
  ```
- 类型：`feat` / `fix` / `refactor` / `perf` / `style` / `docs` / `test` / `chore` / `build` / `ci`
- 范围可选（如 `webgpu`、`render`、`shadow`）
- 第一行 ≤50 字符，祈使句（"添加"/"修复"/"优化"）
- 每个 commit 只做一件事
- 提交不含截图、日志文件等临时文件
- submodule 改动：仓库已无 submodule（`references/three.js` 已移除）；若确需新增 submodule，先在本文件第 7 章登记其用途与「是否参与构建」

## 13. 测试
- 测试框架：Vitest
- 新功能必加测试，修 bug 加回归测试，改公共 API 必更新测试
- **覆盖率由门禁守着**（issue #74）：`npm run test:coverage`（= `vitest run --coverage`）在跑完同一批测试后校验阈值，低于阈值即失败。阈值取「实测基线向下留余量」——作用是**防下降**，不是宣告达标；各包现状分档与冲击 80% 的路径见 [docs/CI.md](docs/CI.md) §1.3。上调阈值时同步更新该表。**读数虚高已修根因**（issue #667）：原先只被间接 `import`、自身一行都没执行的模块会被整份算成 100%（内置 v8 provider 跨 worker 合并 V8 coverage 时丢函数条目），现由自定义 provider `scripts/vitest-v8-coverage-provider.mjs` 修正；`test:coverage` 末尾仍追加 `node scripts/check-coverage-inflation.mjs` 拦函数级失真（新增即失败，基线 `scripts/coverage-inflation-baseline.json`；条目带 `type`：`inflated` = 整份读数不可信、`function-count-only` = 只有函数计数失真而语句 / 行覆盖真实，`type` 缺失或拼错直接失败，issue #693；判据与残留面见该脚本文件头）
- **按包防下降**（issue #594）：全局四项阈值会被其它包的体量平均掉，`coverage-by-package.mjs --check` 又只校验「文档与实测一致」（把表同步改低就能绿）——所以每个包的四项实测值另存为**地板**（`scripts/coverage-floors-baseline.json`），`scripts/coverage-by-package-floors.mjs` 判定「任一项跌破地板 − 隐含容差（默认 0.2 个百分点）即失败」，**改文档没用**、某个包掉 0.3 点必然红。地板用 `--update --reason "..."` 更新（理由必填、写进 `history`），**默认只升不降**，接受下跌须再加 `--allow-lower`。判据、逐指标容差与维护流程见 [docs/CI.md](docs/CI.md) §1.3.1
- **升级测试基础设施（vitest / coverage provider）后必须按新口径重测阈值**，不能沿用旧值：vitest 3.2.6 → 5.0.2 时同一份代码的语句总数从 56571 变 30142、分支分母从 4366 变 12996（插桩与 sourcemap 映射方式变了），旧阈值会让门禁立刻全红。**升级 vitest 时还要核对 `scripts/vitest-v8-coverage-provider.mjs` 是否仍与新版 `@vitest/coverage-v8` 的 `generateCoverage` 一致**（它 override 了对方内部实现），回归保护见 `scripts/test/coverageProviderMerge.spec.ts`；上游若修好 `mergeScriptCovs`，删掉该 provider 与 `scripts/vitest-v8-merge-script-covs.mjs`、改回内置 v8

## 14. 其他约定
- 截图（Playwright MCP 等）放 `.playwright-mcp/` 目录，不入根目录
- **资源文件后缀**（issue #40）：保留原后缀并在前面加类型标记，让编辑器与工具能靠后缀识别资源类型——
  `f.scene.json`（含 Scene 组件的场景）、`f.gameobject.json`（对象）、`f.material.json`、`f.geometry.json`、
  `f.anim.json`、`f.texture.json`、`f.texturecube.json`、`f.script.ts`、`f.shader.ts`。
  由 `scripts/test/resourceFormatGuard.spec.ts` **反向**守住：内容既然是某类资源，后缀就必须带上对应标记；
  资源目录里的配置类 json（JSONC，带注释）不受此约束
- 子包采用源码发布策略，不构建 dist
- `npm`：`save-exact`、`save-dev`、`audit-level=moderate`（见 `.npmrc`）
- 文档同步：增删改 API/类型/架构时同步对应 `docs/`
- 文档相对链接必须有效：移动/重命名文件或归档文档后，正文里的旧路径不会报错、不会让测试失败，
  只有读者点进去 404 才发现。本地跑 `node scripts/check-docs-links.mjs`（已进 CI 门禁）；
  只查仓库内相对链接，`http(s)` 外链与页内锚点不查（外链有效性受网络与对方站点影响）
- **代码里引用文档，优先用稳定标识**：`issue #NNN` / 规范编号（`R2` / `D12`）/ `AGENTS.md §N`——
  它们描述「哪件事」，不随目录调整失效。**文件路径会变，而且变了是静默失效**：`.md` 里的链接由
  `scripts/check-docs-links.mjs` 守，而 `.ts` / `.mjs` / `.json` 里的路径引用长期无人守
  （实测 140+ 处 / 85 个文件）。现由 `scripts/check-doc-refs-in-code.mjs` 补上（按「仓库根 /
  所属包根 / 文件所在目录」三种基准解析，解析不到即失败）。代价先例：3 份迁移文档移入
  `docs/migrations/` 时 **39 处引用失效**，散在 **26 个源码文件**的注释里，只能靠手工全仓扫描才发现
- **文档里引用 workflow 行号**（如 `ci.yml:118`）同样会被门禁查：`scripts/check-doc-workflow-refs.mjs`
  要求它指向**真实存在的行**。行号是最脆的引用形式——上面插一行、下面全部漂一格，而读者点进去会看到
  **另一条命令**，于是形成"以为某条门禁在 CI 上跑、其实没有"的假象（这正是 §15 元规则要防的"门禁空转"）。
  判据刻意**宽松**：只判"越界 / 空行"，**不判**"指到注释"——有的引用**有意**指注释（例如 R8 用
  `ci.yml:303` 说明"e2e 只跑 `test:e2e:editor`"，那一行的内容正是它的论据）。

## 15. 架构执行规范（R1–R13）

> **元规则**：每条规范必须有**机器执行者**（linter / 类型检查 / CI 门禁）。无执行者的只能写进「建议」，不算规范。
> 规范与实现冲突时，必须改文档或改代码，不允许长期并存。
> 完整 13 条与落地计划见 [docs/ARCHITECTURE_V2.md](docs/ARCHITECTURE_V2.md) §3。

以下四条为展开条文的核心规范（执行者均已落地）：

| 编号 | 规范 | 执行者（现状） |
|---|---|---|
| **R1** | **依赖方向只向下**：只允许上层依赖下层，同层之间不得互相依赖（分层见 ARCHITECTURE_V2 §2.1） | ✅ `scripts/check-layer-direction.mjs`（按包级依赖检查，存量 5 条向上依赖冻结在基线、新增即失败）+ `scripts/check-layer-deps.mjs`（地基白名单 / 无环）。~~`eslint import/no-restricted-paths`~~：`eslint-plugin-import` 在本仓 flat config + 新版 eslint 下装不上（ERESOLVE），改用等效脚本 |
| **R2** | **零模块级副作用**：模块不得在 import 时执行代码——禁止模块级 `new Map()` / `new WeakMap()` / `new Set()` / `new WeakSet()` / `new ChainMap()`（**泛型实参不影响判定**；`ChainMap` 是项目自有的缓存容器、判定不套空参限制）、`register*()` 调用、`globalThis` 写入、**模块顶层读取未声明的宿主全局**（Node / SSR 里 import 即崩，issue #631；黑名单实测生成 + `typeof` 守卫放行 + 应用层豁免）；缓存一律 lazy-init（`let cache = null; function getCache()`）。**其余**模块级 `new`（`export const x = new X()` 声明形式，含 `new Set([...])` 只读常量集合、**单个示例页的 `new GUI(...)`**、库代码单例）按存量基线冻结（`scripts/toplevel-new-baseline.json`），只允许减少。判据是 AST（覆盖类 `static` 字段 / 块、顶层 IIFE、多行声明、模块级块 / 对象字面量 / 回调），**应用入口按 `ENTRY_FILES` 清单整类豁免**（清单只含 3 个应用入口，逐条写明理由） | ✅ 五层：自研规则 `feng3d/no-module-side-effect`（源码 error / 测试 off）+ CI 脚本 `check-module-side-effects.mjs --strict`（缓存创建 / 启动型调用 / `globalThis` 写入 / 模块顶层读取宿主全局，**新增即失败**）+ CI 脚本 `check-toplevel-new.mjs`（其余模块级 `new`，**基线冻结、新增即失败**）+ 产物级 `check-tree-shaking.mjs` + 运行时冒烟 `check-node-import.mjs`（esbuild 打包三个包入口后在 Node 里 import）。前两条静态脚本共用 AST 判据层 `scripts/r2-module-scope.mjs` |
| **R3** | **纯数据声明式**：数据类（Geometry / Color / Material 等）一律用 `__type__` 字面量声明，禁止 `new` 构造（与第 2 章一致，此处补执行者） | ✅ `scripts/check-imperative-construction.mjs`（**基线 `entries` 已为空**——0 处存量、新增即失败）。~~自研规则 `feng3d/no-imperative-construction`~~：该规则一直**不存在**（issue #353 实测），改用等效脚本；名单取自 `gen-objectview-schema.mjs` 的产物（纯数据类数量以 `gen-objectview-schema.mjs --check` 的输出为准，本文不写死；历史读数：issue #134 收尾批把 `Gradient` / `MinMaxGradient` 迁为纯数据接口后 82 → 84，曲线族批把 `AnimationCurve` / `AnimationCurveVector3` / `MinMaxCurve` / `MinMaxCurveVector3` 迁为纯数据接口后 85 → 89，后续批次继续增长，当前值见 `docs/ARCHITECTURE_V2.md` §3.1 末的机器校验块）。**原「排除 `@feng3d/math` 的同名 class 与 `packages/math` 包内」两处豁免已在 issue #134 阶段 C 收尾收回**（math 的 19 个数值 / 几何 class 已全部删除，豁免再无对象），基线按实测从 13 处收紧到 1 处；R3 收尾把最后 1 处（cornell）判定为「本地 class 与纯数据类同名」的假阳性、用重命名消除，基线清零；issue #586 起判据**按导入来源区分**（`@feng3d/*` / 裸包名 `feng3d` / 解析后位于 `packages/<包>/src/` 才算引擎侧），本地同名 class 不再误报，别名也按来源判，并加脚本内自检与真实子进程回归 |
| **R6** | **可空性显式**：`logic()` 返回 `Logic \| null`，调用方必须显式处理；`strictNullChecks` 已在**全部 25 个包**开启（23 个直接用各自 `tsconfig.json`，`feng3d` / `editor` 走独立 `tsconfig.strict.json`） | ✅ 三层：`scripts/check-strict-dirs.mjs`（feng3d 与 editor 全部 src 必须 0 错误）+ `scripts/check-strict-packages.mjs`（包级清单双向校验：漏登记与误关闭都失败，清单 `scripts/strict-packages.json`）+ `npm run types:packages`（各包开的必须真的编译得过） |

**R1–R13 全表状态**（其余 8 条不在本节复述，以免两处各写一份而不同步；**唯一权威为 [docs/ARCHITECTURE_V2.md](docs/ARCHITECTURE_V2.md) §3.1 现状表**，下表只给一句话状态与执行者，抽查以 §3.1 为准）：

| 编号 | 规范 | 状态与执行者（详见 ARCHITECTURE_V2 §3.1） |
|---|---|---|
| R1 | 依赖方向只向下 | ✅ `check-layer-direction.mjs` + `check-layer-deps.mjs`（均进 CI） |
| R2 | 零模块级副作用 | ✅ 规则 + `check-module-side-effects.mjs --strict`（缓存 / 启动型调用 / `globalThis` / 模块顶层读取宿主全局，新增即失败）+ `check-toplevel-new.mjs`（其余模块级 `new`，基线冻结）+ `check-tree-shaking.mjs`（产物级）+ `check-node-import.mjs`（运行时冒烟）——均进 CI；前两条静态脚本的判据是**同一份 AST 实现** `scripts/r2-module-scope.mjs`（#614） |
| R3 | 纯数据声明式 | ✅ `check-imperative-construction.mjs`（进 CI，**基线已归零 / 0 处存量**；math 两处豁免已随阶段 C 收尾收回） |
| R4 | 响应式纪律 | 🔶 4 条规则在跑（随 lint 进 CI），但 `toReactive` / `logic()` 代理不被识别、`this.effect(` 不受检——**仍是真缺口** |
| R5 | effect 必须注解 | ✅ `check-effect-inventory.mjs`（进 CI；实测计数以本节末的机器校验块为准——当前 69 处 / 38 文件，旧读数曾为 55 / 32） |
| R6 | 可空性显式 | ✅ `check-strict-dirs.mjs` + `check-strict-packages.mjs` + `types:packages`（均进 CI） |
| R7 | 作用域守卫异常安全 | 🔶 机制已有（`batchRun` / `noMutationCount` 均 `try/finally` + API 级回归），但 11 个生产调用点没有逐个异常用例，**无执行者** |
| R8 | 视觉回归强度 | 🔶 容差集中配置：全局默认 0.01；主集 `e2e/examples.config.ts` 放宽 **5 处**（最宽 0.4），webgpu 独立套件 `e2e/webgpuExamples.config.ts` 收敛到 0.01、仅 `worker` 放宽到 0.1。**像素层未进 CI**（runner 无 GPU，基线与真实 GPU 不可比）；**行为层已进**：`e2e/particlesystem.spec.ts` 挂在 `editor-e2e` job 上，9 个粒子示例逐个校验「运行期无错误」+ 有 GPU 时「渲染循环在提交帧」。**机器执行者**：`scripts/check-e2e-thresholds.mjs`（两套配置的放宽项上限 / 中文理由 / 全局默认）+ `scripts/check-e2e-golden.mjs`（sha256 清单，golden 变更必须显式刷新清单），均挂 `prelint:ci` |
| R9 | 包体天花板 | ✅ `check-bundle-size.mjs` + `scripts/bundle-size-baseline.json`（进 CI） |
| R10 | 覆盖率门禁 | ✅ `vitest.config.ts` `coverage.thresholds`（**52/42/45/52**：函数阈值 2026-10-05 因 #674「Logic 改工厂闭包对象形态」让函数分母 +499、比例 53.5%→47.5% 而由 49 重定为 45；其余三项按 issue #667 新基线复测重定）+ `npm run test:coverage`（进 CI；末尾依次追加 `check-coverage-inflation.mjs` 拦新增的函数级失真、`coverage-by-package-floors.mjs` 拦**任一包任一指标跌破地板**，issue #594；根因修复见 `scripts/vitest-v8-coverage-provider.mjs`） |
| R11 | 文档现状标签 | ✅ `check-doc-status-labels.mjs`（进 CI） |
| R12 | 提交规范 | ✅ 约定式提交 + PR 评审（**无机器门禁**，有意为之） |
| R13 | 纯函数层 | ✅ `scripts/check-pure-modules.mjs` + `scripts/pure-modules.json`（进 CI：挂在 `prelint:ci` 上）——登记为纯函数的模块不得依赖 `@feng3d/reactivity` 与上层包；分类口径与已知局限见 [docs/CODE_TAXONOMY.md](docs/CODE_TAXONOMY.md) |

> **R5 的实测计数口径（机器校验，`scripts/check-doc-stale-assertions.mjs`）**
>
> <!-- stale-doc-assertions:begin -->
> - `effect-points`：**71**
> - `effect-files`：**39**
> <!-- stale-doc-assertions:end -->
>
> 取数口径：`node scripts/check-effect-inventory.mjs`。代码推进后按实测同步本块，否则 issue #604 的门禁变红；
> 纯数据类数量（R3）以 `gen-objectview-schema.mjs --check` 输出为准，见 `docs/ARCHITECTURE_V2.md` §3.1 末的机器校验块。

**当前已知违反项**（实测基线，见 ARCHITECTURE_V2 **§3.1 现状表**的「问题 / 缺口」列——R2 / R3 / R6 的违反项与存量都在那里；
R1 的分层依据另见 **§2.1 分层蓝图**，该节只含依赖方向一项）：

| 规范 | 违反位置 |
|---|---|
| R1 | ✅ **已修**（#87）：`@feng3d/math` 不再依赖 `@feng3d/objectview`（`@oav()` 注解冗余——字段描述由 `scripts/gen-objectview-schema.mjs` 从类型生成），并由 `scripts/check-layer-deps.mjs` 冻结依赖白名单。✅ **已修**（#86）：`feng3d` 不再依赖 `@feng3d/particlesystem` / `@feng3d/terrain`（改为上层扩展单向依赖 feng3d），并把它们的类型显式纳入 schema 生成器扫描。**~~存量~~ 已收敛（#592）**：`feng3d/src/index.ts` 聚合桶 `export *` 的可见性由 `scripts/check-feng3d-barrel-exports.mjs` 守住——桶里每个 `@feng3d/*` 必须在 dependencies 里、无重复，dependencies 里未聚合的必须在白名单并写明理由；**确切的子包数量以该脚本输出为准，文档不写死数字**。强口径（把 `export *` 拆成显式 `export { … }` 列表）见 issue #592 的评估与留账 |
| R2 | ✅ **已进 CI 门禁（两条脚本，职责互补，issue #606 明确；判据 AST 化见 issue #614）**：① `node scripts/check-module-side-effects.mjs --strict`（ci.yml:80）——**import 时执行**的缓存创建（内置的 `new Map/WeakMap/Set/WeakSet()` + **项目自有**的 `new ChainMap()`，**泛型实参不影响判定**；`ChainMap` 不套空参限制）、启动型调用（定时器 / rAF / ticker 启动）、`globalThis` 写入、**模块顶层读取未声明的宿主全局**（黑名单 `HOST_GLOBALS` 实测生成 + `typeof` 守卫放行 + 应用层整类豁免，issue #631）一律拦下；② `node scripts/check-toplevel-new.mjs`（ci.yml:146）——**其余**模块级 `new`（`export const x = new X()` 这类声明形式，含 `new Set([...])` 常量集合 / 库代码单例）按「文件::构造器」存量冻结在 `scripts/toplevel-new-baseline.json`（现 **94** 个组合；#614 的空参缓存欠账清掉 7 个键、#624 批次清掉 terrain 的 1 个键、ChainMap 批再清掉 29 个键），**新增即失败**、减少只提示；③ `node scripts/check-node-import.mjs`（ci.yml:92）——esbuild 打包 feng3d / webgpu / shortcut 三个包入口后在 Node 里 import，静态判据管不了「宿主全局存在但能力不全」（issue #631）。两条**静态**判据现在是**同一份 AST 实现**（`scripts/r2-module-scope.mjs`），覆盖类 `static` 字段 / `static` 块、顶层 IIFE、多行声明、模块级块 / 对象字面量 / 回调——原先的「行首无空白 = 模块顶层」行级判据实测漏掉 **62 处**（**这是 #614 立项时的口径**；当前读数是漏 **24 处**，见 `docs/CI.md` §2.1 的「再复测」——引用这类数字必须说清是哪一刻的口径，本仓已因此误判过多次，issue #604 / #652）。重叠处**有意重复报告**（去重比漏网好，避免"我以为你管了"）。**判据自身有三层回归保护（issue #652）**：判据层单测 `scripts/test/r2ModuleScope.spec.ts`（每个判据都有正/反例，含"带括号 IIFE 必须算模块级"这条破坏性验证用例）+ 两条脚本内的合成样例自检（各 28 / 12 条，**启动时先跑、失败即 exit 1**，`--update` 之前就拦下）+ 三份缓存容器名单的集合一致性断言（不一致即 exit 1）；自研规则的候选名单本批补齐了 `WeakSet`（原先只在脚本侧，属漏改而非有意，依据见 `docs/CI.md` §2.1.1 边界 4）。**应用入口按路径整类豁免**，清单集中在 `r2-module-scope.mjs` 的 `ENTRY_FILES`（两条脚本共用）：入口页 import 即执行是固有语义，**真副作用因此有意放行**（实测一处 `vue-app/main.ts:93` 的模块级 `setTimeout`），风险边界与收紧路径见 `docs/CI.md` §2.1.1。全仓 19 处模块级缓存已 lazy-init、`Ticker` 启动改惰性（#88），三处模块级 `new WeakSet()`（`Entity` / `WGPUBindGroupEntry` / `generate-mipmap`）已在 #606 改为 lazy-init；顶层 `registerLogic` / `setAssetTypeClass` 注册（65 处）属注册模型改造，`check-module-side-effects` 只统计 |
| R3 | ✅ **已进 CI 门禁**：`node scripts/check-imperative-construction.mjs`（**基线 `entries` 已为空**——0 处存量、新增即失败）。**issue #134 阶段 C 收尾已收回两处 math 豁免**——脚本原先整包跳过 `packages/math`、并把 `@feng3d/math` 当作「同名 class 的合法提供方」；math 的 19 个数值 / 几何 class 删完后这两处再无对象，属纯死代码（留着会把 `new Vector3()` 这类真违规放过去）。同批按实测把基线从 13 处收紧到 1 处：旧基线里 `examples/src` 的 12 处在 HEAD 上早已不存在。最后 1 处 `packages/webgpu/examples/src/webgpu/cornell/index.ts::Scene` 经核实**不是**真违规：它是示例**本地 class**（`import Scene from './scene'`，目标是同目录 `scene.ts` 的 `export default class Scene`，constructor 里构建顶点 / 索引 / quad 数据、无 `__type__`），而门禁判据是「名字有导入 + 名字在纯数据类名单里」、**不看导入来源**，因此误报——已重命名 `Scene` → `CornellScene` 消除同名歧义，判据与严格性未动。`addons` 与 `editor` 的**可执行代码是 0 处**——issue #353 正文统计的 36 处把注释里的旧写法示例（`editor` 22 处、`examples` 1 处）也算进去了，本门禁只统计可执行代码（核对了每一处）。**已知局限**：~~判据不看导入来源，任何「本地类型与纯数据类同名」的位置都会被误报~~——issue #586 已修：判据改为**按导入来源区分**（来源是 `@feng3d/*` / 裸包名 `feng3d` / 解析后位于仓库内 `packages/<包>/src/` 才视为引擎侧），本地同名 class 不再误报，别名（`import { Vector3 as V3 }`）也按来源判；脚本内置 8 条合成样例自检（含同名误报样例），判据形状由 `scripts/test/imperativeConstruction.spec.ts` 用真实子进程守 |
| R6 | ✅ **25/25 个包已清零**（`packages/ui` 为收尾批第 21 个，`packages/tsl` 为 #709 收编批第 22 个，`packages/editor-plugin-rotate` 为 #276 阶段 3 新增的第 23 个，`packages/navigation` 为 issue #1 拆包新增的第 24 个，`packages/vscode-3dviewer` 为 issue #33 新增的第 25 个）。两条路线并存：① `feng3d` 与 `editor` 走**独立 strict 配置**（`packages/{feng3d,editor}/tsconfig.strict.json`）+ `scripts/check-strict-dirs.mjs`（这两个包的 `tsconfig.json` 一开 strict，TS 就会连带用它们的检查上下文去看依赖包源码并报出并不属于本包的问题）；② 其余 23 个包直接开各自的 `tsconfig.json`。清单在 `scripts/strict-packages.json`（`packages` + `exempted`），由 `scripts/check-strict-packages.mjs` 双向守住（漏登记与误关闭都失败）——**"开到哪一步"以该脚本输出为准，本表不写死数字**。**存量**：① `feng3d` / `editor` 的 `tsconfig.json` **自身**仍关 4 项（走独立配置）。② 已修（#92）：`logic()` 签名改为 `Logic | null`（与运行期一致），期望非空的调用方一律改走新增的 `logicOrThrow()`（未注册即抛出带 `__type__` 与数据键的错误），确属可选查找的调用点保留 `logic()` 并显式判空 |

### 15.1 主观判断区（机器查不到的部分）

§15 的元规则把「无执行者」的内容排除在规范之外，这留下一块**空白**：
模块够不够深、抽象放得对不对、diff 是否忠实实现了 issue 的意图——这些**注定写不成脚本**。
空白不该等于「没人负责」，这一块由 **review 承担**：

- **审查走 [docs/CODE_REVIEW.md](docs/CODE_REVIEW.md)**：两轴（**规范** / **规格**）分开报告，
  用坏味道基线过一遍机器查不到的部分。
- **先跳过机器已强制的**：`scripts/check-*.mjs`、eslint、`tsc`、覆盖率门禁覆盖到的不重复报——
  重复会推高它的层级，并造成两处维护。
- **两轴不合并、不重排**：全部合规但做错了事，与完全照 issue 做但破坏了约定，是**两种**失败；
  结尾给每轴各自的发现数与最严重的一条，不跨轴挑总冠军。

---

## 16. CI 与发布（完整说明见 [docs/CI.md](docs/CI.md)）

- **CI 门禁**（`.github/workflows/ci.yml`）：PR 与 **master 推送**触发（feature 分支不再重复跑 `push`，避免同一提交两套 job，issue #964）。跑 eslint 零警告（覆盖 `packages/` + `scripts/`（含 `scripts/test/`）三块，见 issue #350）、全量单元测试 + **覆盖率门禁**（`npm run test:coverage`，阈值见 §13）、25 个包的类型检查与编辑器产物构建、以及**发布产物预演**（构建 + `npm pack` + 内容校验，不发布）。本地近似命令：`npm run ci`——它只覆盖 quality job 的**一部分**（`lint:ci`、`test:coverage`、`types:packages`、`build:packages`、`release:dry-run`；**`prelint:ci` 钩子还会先跑 14 条**：`build --workspace eslint-plugin-feng3d`、`check-math-no-class`、`check-doc-stale-assertions`、`check-readonly-array-fields`、`check-pure-modules`、`check-register-logic-factory`、`check-feng3d-barrel-exports`、`check-global-slot-writes`、`gates:host`、`check-e2e-thresholds`、`check-e2e-golden`、`check-duplicate-implementations`、`check-package-counts`、`check-license-compliance`——逐条对照见 [docs/CI.md](docs/CI.md) §2.1 与 §2.1.2），**不含** `lint:examples`、文档链接、R1/R2/R3/R5/R6/R9/R11 的那些独立脚本、R10 的分包覆盖率一致性、以及工作区污染检查，逐条对照见 [docs/CI.md](docs/CI.md) §2.1。
- **单元测试范围**：根 `vitest run` 一次跑完 `packages/feng3d/src/**/*.spec.ts`、`packages/*/test/**/*.spec.ts` 与仓库级 `scripts/test/**/*.spec.ts`。shortcut / terrain 所需的浏览器与 WebGPU 全局由 `vitest.setup.ts` 补齐，**已纳入覆盖**，不要再把它们写回 `exclude`。
- **发布**（`.github/workflows/release.yml`）：推 tag 即发布，如 `git tag v0.6.1 && git push origin v0.6.1`，会把全部 **24 个公共子包**（含 `feng3d-editor`）发布到 npm 并创建 GitHub Release。`packages/ui` **不在其中**——它是 `"private": true`（收编初期防止把未迁完的版本发到 npm），`release:dry-run` 实测发布 **24** 个包。要把它变成可发布包需先去掉该字段并跑一次 `release:dry-run` 核对打包内容（这是收尾批留下的待定决策，见对应 PR 正文）。
- **官网 + 示例预览 Pages**（`.github/workflows/pages.yml`）：同一个 Pages 站点里组装三块——**main（或 master）分支 → 正式站（站点根）+ 示例验收入口 `/preview/`**（`/preview/engine/` 引擎示例、`/preview/webgpu/` WebGPU 示例，均由 CI 构建），**dev 分支 → `/dev/` 预览**。每次 master / dev 推送都重新组装并整体部署（不再以 `packages/feng3d.com` 的版本号变化作为部署条件）；PR 只构建、不部署。合并后打开 <https://feng3d-labs.github.io/feng3d/preview/> 即可验收，页面显示对应的 commit SHA。规则与本地预览方式见 [packages/feng3d.com/README.md](packages/feng3d.com/README.md)
- **版本语义**：tag 版本是目标版本，默认**只升不降**且**版本已存在则跳过**，所以重复推同一个 tag 是幂等的。要让每个子包都发出新版本（含版本已被占用的），加 `--bump-all`。各包历史上独立发版，不强制统一版本号。
- **发布字段改动必须同步**：改子包的 `files` / `main` / `module` / `types` / `bin` 时，跑一次 `npm run release:dry-run -- --force` 确认打包内容校验通过——该步骤会把「入口指向的文件没打进 tarball」直接拦下来；**「运行时才取的仓库内路径没被 `files` 覆盖」也由它拦下**（#277 任务 3：判定与 `scripts/check-editor-publish-files.mjs` 共用同一份实现，`scripts/release-utils/publish-files.mjs` —— "本地正常、发布版 404"就是这一类）。
- **本地预演**：`npm run release:dry-run -- --force`（安全，不调用 npm publish）。

---

## 17. 编辑器 AI 桥接（要动编辑器场景时先看这里）

`packages/editor` 内置一条 **AI 桥接通道**：AI 可以用语义化方法直接查询与操作编辑器场景，
不必靠 DOM 选择器模拟点击，也不必把整个场景 JSON 塞进上下文。仓库里配合编辑器工作时优先走它。

- **文档**：[docs/EDITOR_AI_BRIDGE.md](docs/EDITOR_AI_BRIDGE.md)——协议、方法表、**§13 AI 工作流建议**、已知限制
- **DSH 里的工具名**：`mcp__feng3d-editor__*`（如 `scene_add`、`scene_batch`、`view_probe`、`camera_focus`）
- **前提**：dev server 在跑，且编辑器页面已在浏览器中打开；写能力**默认开启**，可在「设置 → AI 桥接」里关掉
- **自检**：`node scripts/editor-bridge-smoke.mjs`（冒烟）、`editor-bridge-fuzz.mjs`（非法/边界输入）、
  `editor-mcp-check.mjs`（MCP 工具表 ↔ 桥接方法表一致性，离线可跑）、`npm run test`（单元测试）
- **两条要点**：**改完场景必须看画面**——`view.probe` 几百字节就能判出"纯色 / 全黑 / 只有背景"，
  确认有变化再取图；**成组操作走 `scene.batch`**——中途失败自动回滚，不留半成品

---

## 18. 可视化验收与临时文件（所有代理必须遵守）

> 适用对象：所有在本仓工作的代理与子代理（DSH / Codex / Claude / Orca worker / 一次性脚本）。
> 违反本节的 PR **不得合并**。

### 18.1 有可视化验收的任务必须附截图

- 凡是改动 **UI / 编辑器 / 示例页 / 渲染效果** 的任务，必须提供 **headless 截图**作为验收证据：
  默认用 Playwright（`headless: true`），**禁止有头浏览器**（见全局规则）。
- 截图必须附在 **PR 描述或 PR 评论**中（图片内嵌），方便验收；每张图注明：用途、尺寸、
  非背景像素占比、画面描述。

### 18.2 截图与临时文件一律不进仓库

- **禁止**把截图、日志、临时脚本、覆盖率产物等提交进 git，**禁止**复制到仓库目录
  （含 `docs/`、`packages/`、根目录）长期存放。
- 本地截图只放 **worktree 的 `tmp/`（已在 `.gitignore`）或系统临时目录**，验收完成后清理。
- 提交前 `git status` 必须只含本次任务的**源码 / 测试 / 文档**改动；`tmp/`、`.verify/`、`coverage/`
  等不得出现在提交里。

### 18.3 平台无法直传图片时的降级规则

当运行环境无法把二进制图片上传到 PR（例如只有 `api.github.com` 可达，`github.com` 上传端点与
外部图床 HTTPS 被拦截）：

1. **仍不得**把截图提交进仓库；
2. 在 PR 评论里记录：截图绝对路径、尺寸、非背景像素占比、画面描述、生成方式（headless Playwright）；
3. 明确标注「因网络限制无法直传，请本地查看或手动拖拽上传」；
4. 交付报告（worker_done / 最终汇报）必须包含上述信息。

### 18.4 执行与审查

- 每个代理的交付报告必须列出：截图路径 / PR 链接、像素统计、headless 说明。
- 代码审查（§15.1）把「仓库内出现截图或临时测试文件」列为**阻塞项**，不因"反正是 gitignore"放行。
- 新增临时文件目录时，先确认它已在 `.gitignore`，否则不得创建。

### 18.5 验收 URL 必须是 GitHub Pages 公开地址

- 可视化验收的演示 / 验收 URL **一律使用 GitHub Pages 部署地址**
  （引擎示例：`https://feng3d-labs.github.io/feng3d/preview/engine/...`，
  WebGPU 示例：`https://feng3d-labs.github.io/feng3d/preview/webgpu/...`），
  **禁止** `localhost` / `127.0.0.1` / `file://` / 本地绝对路径。
- 截图必须是**公网可访问的图片链接**；受网络限制无法直传时，至少提供 Pages 上的
  **在线验收页**作为活体验收，并同时按 §18.3 记录截图的路径、尺寸与像素统计。
- 新增示例页时，确认它会被 `.github/workflows/pages.yml` 构建进 `/preview/engine/`
  或 `/preview/webgpu/`，并在 PR 给出**合并后的公开 URL**（路径与源码树一致，
  如 `packages/feng3d/examples/src/viewer/ViewerTest.html` →
  `/preview/engine/src/viewer/ViewerTest.html`）。
- 若目标页面尚未纳入 Pages 部署（例如编辑器），先评估能否部署；确实不能时在 PR
  写明原因与后续 issue，**不得用本地 URL 代替**。
