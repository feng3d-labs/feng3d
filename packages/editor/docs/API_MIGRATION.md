# Editor → 主仓 API 迁移指南

> 分支：`feat/editor-api-migration`
> 基线：`npm run type-check --workspace feng3d-editor`（vue-tsc）→ **1337 行错误**
> 本指南是批量迁移的**唯一执行依据**：每条规则都来自实测，可直接机械套用。
>
> **⚠️ 迁移已完成（2026-09 复核）**：type 迁移批次（§5）全部完成，旧范式写法全仓清零
> （见 §5 的复核表）。因此本文中**带数字的现状描述可能已过时**——
> 用它做规划前，请按文末「复核方法」重新核对，或直接看 §5 / §8 标注了核实日期的表。
> 仍然长期有效的是**范式对照规则**（§3、§9）与**遗留缺口**（§8）。

---

## 1. 为什么需要迁移：不是改名，是换范式

editor 最后一次适配主仓在 **2026-07-04**。此后主仓经历三轮架构演进：

| 提交 | 删除/变更内容 | 对 editor 的影响 |
|---|---|---|
| `e4f11d92` (07-19) | 删除 assets 子系统（1399 行） | 资源/文件 API 消失 |
| `f80a182a` (07-25) | 移除 filesystem / assets / ui / tsl | 同上 |
| `f9671019` | 移除 `Feng3dObject` | 组件基类消失 |
| `c7a61f11` / `b289b462` | 移除 `createXxx()` 命令式 API | 构造方式变更 |
| — | `transformLogic` → `logic` 统一 | 取 Logic 方式变更 |

**关键结论**：旧的「class + 继承 + 字符串事件」范式在主仓**已整体不存在**。
editor 的 1337 个错误中，绝大多数不是「拼错了名字」，而是「整段代码用了已废弃的范式」。

---

## 2. 错误码分布（实测）

| 错误码 | 数量 | 含义 | 性质 |
|---|---|---|---|
| `TS2339` | 441 | 属性不存在 | 逐处对照 |
| `TS2693` | **348** | **类型仅表示类型，不能用作值** | **机械可改（范式）** |
| `TS2540` | **51** | **不能赋值给只读属性** | **机械可改（范式）** |
| `TS2305` | 51 | 模块没有导出成员 | 替换导入 |
| `TS2345` | 29 | 参数类型不匹配 | 逐处对照 |
| `TS2689` | 18 | 不能继承接口 | 机械可改（范式） |
| `TS2551` | 13 | 属性不存在（含拼写建议） | 逐处对照 |
| `TS2322` | 9 | 类型不可赋值 | 逐处对照 |
| 其他 | ~19 | TS2578 / TS2300 / TS2367 / TS2554 | 逐处 |

**优先信号**：`TS2693` + `TS2540` + `TS2689` = **417 处（31%）来自三个纯范式根因**，修完这三类即可消除约三分之一错误，且规则完全机械。

---

## 3. 核心范式对照表（机械规则）

### 3.1 类型不能作值（TS2693，348 处）

新范式中 `DirectionalLight`、`Component`、`Object3D` 等是**纯数据 interface**，只能出现在类型位置，
不能用于 `instanceof` / `new` / 作参数 / 作 `Map` 键。

| ✗ 旧写法 | ✓ 新写法 |
|---|---|
| `component instanceof DirectionalLight` | `component.__type__ === 'DirectionalLight'` |
| `new Object3D()` | `({ __type__: 'Object3D', name: 'x' }) as Object3D` |
| `getComponentsInChildren(Component)` | `logic(container).getComponentsInChildren('Component')` |
| `new Map<DirectionalLight, Icon>()` | `new Map<string, Icon>()`（键用 `__type__` + id，或改用数组） |
| `@RegisterComponent()` | `registerLogic('X', xLogic)`（见 §4；#674 起一律工厂函数） |
| `class X extends Component` | `interface X extends Component3D` + `interface XLogic extends Component3DLogic` + `function xLogic(data): XLogic` |

> 主仓的类型判别工具：`isRenderable(component)` / `isRayCastable(component)`（内部用 `__type__` 字符串 Set）。

### 3.2 只读字段必须经响应式写入（TS2540，51 处）

纯数据接口的字段类型上一律 `readonly`（根规范 §8.5），**直接赋值会报 TS2540**：

```ts
// ✗ 旧写法
object3D.name = 'DirectionLightIcon';
component.light = null;

// ✓ 新写法
import { reactive } from '@feng3d/reactivity';
reactive(object3D).name = 'DirectionLightIcon';
reactive(component).light = null;
```

注意 §8.4：**避免「读响应式再写回」**。从 raw 读当前值，向代理写新值。

### 3.3 取 Logic 统一走 `logic()`（替代所有 `xxxLogic` 函数）

```ts
// ✗ 旧
transformLogic(object3D).position
componentLogic(component)

// ✓ 新
import { logic } from '@feng3d/reactivity';
logic(object3D).position
logic(component)
```

签名（`packages/reactivity/src/logic.ts:110`）：

```ts
export function logic<K extends keyof LogicMap>(data: { __type__: K }): LogicMap[K]
```

> ⚠️ 类型声明为**非空**，但运行时未注册类型会返回 `null`（R6 已知违规项）。
> 迁移时按「可能为 null」防御性编写，不要依赖类型声明的非空。

### 3.4 组件实例事件 → `effect()` 响应式

> ⚠️ **本节曾判断错误，已修正**。此前写作「主仓没有 `globalEmitter` / `anyEmitter`」是**错的**——
> 只搜了 `packages/feng3d/src` 目录内部，漏掉了 `feng3d/src/index.ts:106` 的
> `export * from '@feng3d/event'` 这条 re-export 通道。

**必须区分两类事件**：

| 类型 | 现状 | 处理 |
|---|---|---|
| **全局事件总线** `globalEmitter` / `anyEmitter` | ✅ **仍然存在**（`packages/event/src/GlobalEmitter.ts:16`、`AnyEmitter.ts:184`） | **保留原样，不要改** |
| **组件 / 对象实例事件**：`'addComponent'`、`'removeComponent'`、`'addChild'`、`'removeChild'`、`'scenetransformChanged'`、`'lensChanged'`、`'addedToScene'` | ❌ **已废除**（`Entity` / `Container` 改用 `effect` 驱动结构同步） | 改为 `effect()` 读 `reactive(entity).components` |

旧**实例事件**必须改为响应式：

```ts
// ✗ 旧：组件实例事件
scene.on('addComponent', this._onAddComponent, this);
scene.off('removeComponent', this._onRemoveComponent, this);

// ✓ 新：effect 监听数据变化
effect(() =>
{
    const r_components = reactive(entity).components;   // 建立依赖
    // 响应结构变化
});
```

参考实现：`packages/feng3d/src/core/Entity.ts:116`（主仓自己如何响应 components 变化）。

**规模**：editor 中 `.on/.off/.once` 共 **114 处**，其中组件/子对象**实例**事件名 **10 处**。
其余 100+ 处是 UI/DOM/自定义/全局事件，不一定要改——**只有依赖已废除 API 的才需迁移**。

### 3.5 `serialization.setValue(...)` → 推荐改为纯数据字面量

> ⚠️ **本节曾判断错误，已修正**。**`serialization` 仍然存在**：
> `packages/serialization/src/Serialization.ts:451` 有 `export const serialization = new Serialization()`，
> `setValue<T>(target: T, source: gPartial<T>)` 在 **354 行**（`@feng3d/serialization`，
> 经 `feng3d/src/index.ts:114` 的 `export * from '@feng3d/serialization'` 挂到 `feng3d`）。

迁移中**仍推荐**改用纯数据字面量——理由**不是 API 缺失**，而是字面量更符合
「纯数据声明式」范式（根规范 §2 / §11），而 `setValue` 是命令式赋值：

```ts
// ⚠️ 旧写法（能编译，但命令式）
serialization.setValue(icon, { light: null });

// ✓ 推荐：纯数据字面量 / 响应式赋值
reactive(icon).light = null;
logic(icon.object3D).dispose();
```

### 3.6 关键 API 变更总表（均已实测确认）

| 旧 API（editor 在用） | 主仓现状 | 替代写法 |
|---|---|---|
| `@RegisterComponent()` | **已删除** | `registerLogic('X', xLogic)` |
| `MixinsComponentMap` | **已删除** | `declare module 'feng3d' { interface ComponentMap { X: X } }` |
| `class X extends Component` / `Behaviour` / `Script` | **接口不能继承**（TS2689） | `interface X extends Behaviour` + `class XLogic extends BehaviourLogic` |
| `Camera` + `PerspectiveLens`（`camera.lens`、`instanceof PerspectiveLens`） | **已合并进相机** | `PerspectiveCamera`（内联 `fov` / `aspect` / `near` / `far`）；判别用 `__type__ === 'PerspectiveCamera'` |
| `Camera` + `OrthographicLens` | **已合并进相机** | `OrthographicCamera`（内联 `left` / `right` / `top` / `bottom` / `near` / `far`） |
| `new Texture2D()` | **已删除** | `{ __type__: 'Texture', ... }`（见 `packages/feng3d/src/textures/TextureResource.ts`） |
| `Transform` / `this.transform` | **已删除**（无独立 Transform 对象） | `logic(object3D).local2world`（`local2world` 直接挂在 Object3D 的 logic 上） |
| 组件内 `this.object3D`（访问所属实体） | **已删除** | `logic(component).entity`（`Component3DLogic.entity: Object3D \| null`） |
| `serialization.setValue(obj, { ... })` | **存在**（`@feng3d/serialization`，`Serialization.ts:354`） | 推荐改字面量（范式更纯）；运行时赋值仍可用 `setValue` 或 `reactive(obj).field = v` |
| `globalEmitter` / `anyEmitter`（全局事件总线） | ✅ **存在**（`@feng3d/event`，经 `feng3d` re-export） | **保留原样** |
| `scene.on('addComponent' / 'addChild' / ...)`（**组件实例事件**） | ❌ **已废除** | `effect(() => { const r_c = reactive(entity).components; ... })` |
| `getComponentsInChildren(SomeClass)` | **签名变更** | `logic(container).getComponentsInChildren('TypeName')`（传 `__type__` 字符串） |
| `xxxLogic(obj)` / `transformLogic(obj)` | **已统一** | `logic(obj)`（局部重名时用别名 `getLogic`，见 AGENTS §4） |
| `watcher.watch(obj, 'field', fn, this)` | **存在** | ✅ 用法可能微调，见 `packages/watcher/` |
| `ticker` / `shortcut` | 待确认 | — |
| `Feng3dObject`（组件基类） | **已删除** | — |

> 核对方式：任何「疑似已删除」的 API，用 `grep` 在主仓 `packages/*/src` 搜 `__type__: '<名字>'`
> 或 `interface <名字>` 确认现状，**不要凭猜测改写**。

### 3.7 属性面板（`@oav()`）的范式冲突 —— **已解决**（issue #147）

> ⚠️ **措辞修正**：`oav` **并未被删除**，它仍是可用 API。

editor 的属性检查器曾用**装饰器**标注可编辑字段：

```ts
@oav()
private num = 100;
```

`oav` 的实现（`packages/objectview/src/ObjectView.ts` 的 `addOAV`）是标准**属性装饰器**，
而装饰器只能作用于 class —— 新范式下数据类型是纯 interface，**装饰器无处可施**。

**结论（#147，已合入）**：字段发现改成**按 `__type__` 查两张表**，不再需要装饰器参与。

1. **描述表（生成）**：`scripts/gen-objectview-schema.mjs` 用 TS Compiler API 解析
   `packages/feng3d` 里所有自带 `readonly __type__: '<字面量>'` 的导出 interface
   （判据是接口自己声明的 `__type__`，所以新增组件按范式写接口就自动跟上），产出
   `packages/editor/src/vue-app/objectview/generated/dataTypeSchema.ts`（56 个类型 / 328 个字段）。
   字段清单来自**类型**而不是运行时值，因此 AI 写的裸字面量
   （`{ __type__: 'PerspectiveCamera' }`）也能列出全部可编辑字段；控件种类（number / Boolean /
   Vector3 / Color4 / Enum / Components …）也由类型给出，不会退化成默认视图。
2. **人工配置（手写）**：`src/configs/objectViewSchema.ts`，按同一个 `__type__` 配**分组、显示名、
   取值范围、对象级视图**，也可追加描述表里没有的字段。这是原先 `@oav(分组、显示名…)` /
   `@OVComponent()` 的替代品。查询时与描述表合并，**配置优先**。
3. **兜底**：两张表都没覆盖的 `__type__` 退回「对象上**实际存在**的字段」
   （`objectview` 的 `getDefaultClassConfig`）。这条的固有天花板是类型只能由运行时值推断——
   `{x,y,z}` 会被认成普通对象而不是 `Vector3`——主来源补的正是这一点。

落地要点（详见各文件注释）：

- `objectview` 只提供 `setDataTypeSchema` / `setObjectViewConfig` 两个注册口，两张表都由**编辑器**
  注入：`objectview` 是下层包，不该依赖上层的类型（根规范 §15 R1）。
- **分层**：描述表（生成）管"有哪些字段、各用什么控件"；人工配置（`configs/objectViewSchema.ts`）
  管"分组、显示名、取值范围、对象级视图"——后者是原先 `@oav(分组、显示名…)` / `@OVComponent()`
  承载的东西。查询时合并，**配置优先**。完整说明见
  **[OBJECT_VIEW_CONFIG.md](OBJECT_VIEW_CONFIG.md)**。
- 类型上 `readonly` 的字段**不影响面板可编辑**（纯数据接口里被响应式追踪的字段一律 readonly，
  §8.5）；可编辑性另判，且「类型上声明但对象上没赋值」的字段可编辑（写入时才落到数据上）。
- 写入必须通知引擎：控件写的是 **Vue 的** `reactive`，而引擎用 `@feng3d/reactivity`，
  两套依赖表不互通。`utils/createWriteBridge.ts` 把写给控件的 `owner` 换成转发到
  `reactive(data).field = v` 的桥（§11.3）。`useOAVVector2/3/4` 原先「就地改分量」
  （`value.x = …`）不经过字段的 set，也一并改为整体写回字段。
- **`Object3D.components` 用组件列表控件**（`OAVComponentList`）：这个控件一直存在却从未注册到
  任何类型上，于是组件的属性视图从来没被渲染出来——描述表把它标成 `Components` 才接上。
  在此之前 `ComponentView.vue` 还有一处给旧 class 写的代码
  （`classUtils.getQualifiedClassName(...).split('.')`，对纯数据对象返回 `null`）会抛
  `Cannot read properties of null (reading 'split')`，已改用 `__type__`。
- `@oav()` **已清零**（`scripts/editor-legacy-audit.mjs` 统计，并已从「剩余待办」移进
  「旧范式残留」——再出现就变红，遵循根规范 §15「每条规范必须有机器执行者」）。
  原先最后 2 处标在 `NavigationLogic` 的 `clear()` / `bake()` 上，实测是**死代码**：
  面板显示的始终是纯数据（组件数据 / 对象 / 资源），而那两个是 **Logic 上的方法**，
  全仓没有任何一处把 Logic 实例交给 `getObjectView`，那段元数据永远匹配不上、按钮从来没出现过。
  要做「配置声明动作 + 绑定到 Logic 方法」得另开事项，不该以留一段够不着的装饰器来假装支持。

已建 issue 跟踪：[#147](https://github.com/feng3d-labs/feng3d/issues/147)（该 issue 已记录
「遍历对象字段无法发现完整字段」这个推翻原设想的实测结论，上面的方案即由它推导而来）。

同样性质的问题：`@RegisterComponent()`（已由 `registerLogic` 解决，见 §4）。

### 3.8 实测 API 对照表（`scripts/` 范本组编译通过后回填）

以下对照均已在 `scripts/` 组实际通过 `vue-tsc`，后续批次**可直接套用**：

| 旧写法 | 新写法（主仓实测签名） |
|---|---|
| `@RegisterComponent()` + `class X extends EditorScript` | `interface X extends EditorScript { readonly __type__: 'X'; ... }` + `interface XLogic extends EditorScriptLogic` + `function xLogic(data)` + `registerLogic('X', xLogic)`（#674） |
| `declare global { interface MixinsComponentMap { X: X } }` | `declare module 'feng3d' { export interface ComponentMap { X: X } }` + `declare module '@feng3d/reactivity' { interface LogicMap { X: XLogic } }` |
| `new Object3D()` + `addChild()` | `{ __type__: 'Object3D', children: [...] }`；运行时挂载用 `reactive(host).children.push(...)` |
| `addComponent(MeshRenderer)` | `components: [{ __type__: 'MeshRenderer', geometry, material }]` |
| `getComponent(Renderable)` | `getLogic(obj).getComponent<MeshRenderer>('MeshRenderer')`（**`Renderable` 不在 `ComponentMap`**） |
| `component.object3D` | `getLogic(component).entity` |
| `this.transform` / `logic(this.transform)` | 直接 `logic(object3D)`（`Object3DLogic` 自带全部矩阵 getter） |
| `logic(transform).worldPosition.value` | `logic(obj).worldPosition`（已是 `Vector3`，**非 `Computed`**） |
| `obj.activeSelf = v` | `reactive(obj).activeSelf = v`（logic 侧只读 getter） |
| `this.enabled = false` | `super.dispose()`（`BehaviourLogic.dispose` 内部写 `enabled = false`） |
| `watcher.watch(this, 'light', cb, this)` | `effect(() => { reactive(data).light; const light = data.light; ... })`（§8.4：代理建依赖、raw 取值） |
| `on('scenetransformChanged' / 'lensChanged')` | `effect` 读 `logic(cameraObj).local2world` / `logic(camera).projectionMatrix` |
| `new Texture2D(); t.source = { url }; t.format = RGBA` | `s_texture: { __type__: 'Texture', url }`（`TextureResource`，消费点懒加载换装） |
| `new TextureMaterial()` + 逐字段赋值 | `{ __type__: 'TextureMaterial', uniforms, s_texture, blend }`（`uniforms` / `s_texture` **必填**） |
| `setBlendEnabled(mat, true)` | `blend: ALPHA_BLEND`（数据字段） |
| `reactive(mat.uniforms).u_x = new Color4(...)` | 字面量内 `uniforms: { u_x: { __type__: 'Color4', r, g, b, a } }` |
| `new Color4()` / `new Color3()` / `color.toColor4()` | `{ __type__: 'Color4', r, g, b, a }`（Color3/Color4 已是纯数据接口，**无方法、不可 `new`**） |
| `new Segment()` | `{ start, end, startColor, endColor }`（**四项全必填**） |
| `geo.segments.length = 0; geo.addSegment(s)` | `reactive(geo).segments = segments`（**无 `addSegment`**） |
| `new PointGeometry()` / `PlaneGeometry()` / `SphereGeometry()` | `{ __type__: 'PointGeometry', points }` / `{ __type__: 'PlaneGeometry', width, height, segmentsW, segmentsH, yUp }` / `{ __type__: 'SphereGeometry', radius }` |
| `BillboardComponent` + `.camera =` | `{ __type__: 'Billboard' }`（**无 camera 字段**，从 cameraUniforms 自动取） |
| `HoldSizeComponent` + `.camera =` | `{ __type__: 'HoldSize', holdSize }`（同样无 camera） |
| `camera.lens.*` | `(camera as PerspectiveCamera).fov/aspect/near/far`；正交用 `(camera as OrthographicCamera).left/right/top/bottom/near/far` |
| `serialization.setValue(obj, { ... })` | 推荐改纯数据字面量（`serialization` 本身仍存在，见 §3.5） |
| `object3D.remove()` | `logic(obj).dispose()` |
| `Transform.inverseTransformDirection(v)` | `Matrix4x4.transformVector3` |
| `Transform.world2localPoint(p)` | `Matrix4x4.transformPoint3` |
| `Transform.setLocal2world(m)` | **无替代** → 自建（见 `packages/editor/src/scripts/iconUtils.ts` 的 `setWorldMatrix`） |

> **声明合并已硬性验证**：`ComponentMap` 增强可使 editor 组件类型并入 `Components` 联合并可作为
> `Object3D.components`；`LogicMap` 增强可使 `logic(cameraIcon)` 正确推断为 `CameraIconLogic`。
> `declare module 'feng3d'` 对 `export *` 重导出的空接口增强**有效**——其余 15 个 editor 组件可放心沿用。

---

## 4. 自定义组件的接入机制（editor 的 16 个组件）

主仓通过**可合并的空 interface** 开放扩展点，`packages/addons/src/geometries/CircleGeometry.ts` 是标准范例：

```ts
// packages/feng3d/src/component/Component.ts:7
export interface ComponentMap { }                        // ← 空接口，供 declaration merging
export type Components = ComponentMap[keyof ComponentMap];
```

editor 的每个自定义组件按此模式接入：

```ts
import { Component3D, ComponentLogic } from 'feng3d';
import { registerLogic, reactive } from '@feng3d/reactivity';

// 1) 注册到主仓的两个映射表
declare module 'feng3d'
{
    interface ComponentMap
    {
        CameraIcon: CameraIcon;
    }
}

declare module '@feng3d/reactivity'
{
    interface LogicMap
    {
        CameraIcon: CameraIconLogic;
    }
}

// 2) 纯数据接口（只读字段；构造参数可选，工厂补默认）
export interface CameraIcon extends Component3D
{
    readonly __type__: 'CameraIcon';
    readonly camera?: Camera;
    readonly editorCamera?: Camera;
}

// 3) Logic（行为；interface + 工厂闭包对象字面量，issue #674）
export interface CameraIconLogic extends Component3DLogic
{
    selectCamera(): void;
}

export function cameraIconLogic(data: CameraIcon): CameraIconLogic
{
    const { state, members } = createComponentLogicBase(data);
    // 自身状态：闭包 const / let

    const logic: CameraIconLogic = {
        get component() { return members.component; },
        get entity() { return state.entity as Object3D | null; },
        init(entity) { members.init(entity); },
        beforeRender(renderObject) { members.beforeRender(renderObject); },
        get isLoaded() { return members.isLoaded; },
        dispose() { members.dispose(); },
        selectCamera() { /* 行为 */ },
    };

    return logic;
}

// 4) 注册
registerLogic('CameraIcon', cameraIconLogic);
```

**待迁移的自定义组件清单（16 个，全部 `extends Component`）**：

| 文件 | 行数 |
|---|---|
| `feng3d/mrsTool/MRSToolTarget.ts` | 352 |
| `feng3d/mrsTool/models/RToolModel.ts` | 343 |
| `feng3d/scene/SceneRotateTool.ts` | 294 |
| `feng3d/Feng3dScreenShot.ts` | 256 |
| `feng3d/mrsTool/models/MToolModel.ts` | 248 |
| `feng3d/hierarchy/Hierarchy.ts` | 225 |
| `feng3d/mrsTool/RTool.ts` | 194 |
| `feng3d/mrsTool/MTool.ts` | 184 |
| `feng3d/EditorComponent.ts` | 183 |
| `feng3d/mrsTool/STool.ts` | 161 |
| `feng3d/mrsTool/MRSTool.ts` | 161 |
| `feng3d/mrsTool/MRSToolBase.ts` | 155 |
| `feng3d/EditorView.ts` | 131 |
| `feng3d/mrsTool/models/SToolModel.ts` | 115 |
| `feng3d/hierarchy/HierarchyNode.ts` | 87 |
| `feng3d/GroundGrid.ts` | 77 |
| `navigation/Navigation.ts` | — |

> `MToolModel.ts` / `RToolModel.ts` / `SToolModel.ts` 各含多个组件类，实际类别数 > 16。

---

## 5. 分批迁移计划

### 5.1 实测错误分布（按模块）

用 `vue-tsc` 输出的错误日志按目录聚合（总约 968 处）：

| 模块 | 错误数 | 说明 |
|---|---|---|
| `feng3d/mrsTool/` | **279** | 最复杂（移动/旋转/缩放工具 + 坐标轴模型），建议最后做 |
| `scripts/`（4 个 Icon + MouseRayTest） | **203** | `PointLightIcon` 64 / `SpotLightIcon` 56 / `CameraIcon` 44 / `DirectionLightIcon` 32 / `MouseRayTestScript` 7 |
| `vue-app/` | **209** | `components` 87 / `objectview` 63 / `views` 57 / `stores` 2 |
| `feng3d/`（除 mrsTool） | **175** | `EditorComponent` 46 / `EditorView` 31 / `Feng3dScreenShot` 27 / `hierarchy` 24 / `scene` 22 / `src` 13 / `GroundGrid` 12 |
| `navigation/` | **53** | `Navigation` 33 / `NavigationProcess` 20 |
| 其他 | **41** | `ui/assets` 17 / `run.ts` 6 / `shortcut` 6 / `utils/materialRenderState` 5 / `configs` 5 / `polyfill` 2 |

### 5.2 批次划分

按「先建立范本 → 再机械铺开 → 最后攻坚」排序：

| 批次 | 范围 | 原错误数 | 状态 |
|---|---|---|---|
| **3a** | `transformLogic` → `logic`（18 文件，78 处） | 984 → 966 | ✅ 已提交 `73f2278b` |
| **3b** | 验证已删除 API 清单（`Transform`/`Feng3dObject`/`createXxx`/`addComponent` 等） | — | ✅ 已完成 |
| **3c** | **范本组**：`scripts/`（`EditorScript` 基类 + 4 个 Icon） | 203 | ✅ 已完成 |
| **3d** | `feng3d/` 核心：`EditorComponent` + `EditorView` + `GroundGrid` + `hierarchy` + `scene` | 175 | ✅ 已完成 |
| **3e** | `vue-app/`（Vue 层） | 209 | ✅ 已完成 |
| **3f** | `navigation/` + 其他零散 | 94 | ✅ 已完成 |
| **3g** | `feng3d/mrsTool/`（最复杂） | 279 | ✅ 已完成 |

> **2026-09 复核（issue #151）**：上表原记的是「3c 进行中、3d–3g 待做」，实测**七个批次全部完成**。
> 各批次范围目录的旧范式写法已清零：

| 批次目录 | 旧范式（`extends Component` / `@RegisterComponent` / `new Color4()`） | 新范式（`registerLogic(` / `extends XxxLogic`） |
|---|---|---|
| `scripts/` | **0** | 11 |
| `feng3d/` | **0** | 20 |
| `vue-app/` | **0** | 0（Vue 层本就不用这两者） |
| `navigation/` | **0** | 1 |
| `feng3d/mrsTool/` | **0** | 17 |

全仓合计：`registerLogic(` **23** 处、`extends XxxLogic` **9** 处；
`@RegisterComponent` **0**、`extends Component` **0**、`new Color4()` / `new Color3()` **0**、
`@oav(` **0**。

`@oav` 原先在 `navigation/Navigation.ts` 有 6 处，已随 issue #147 全部清零
（4 处是数据字段，由「对象上已有字段」的兜底覆盖；2 处标在 Logic 方法上，实测是够不着的死代码）。
`@oav` 本身仍是可用 API，只是编辑器不再需要它。

**为什么 `scripts/` 是范本组**：`EditorScript` 是 4 个 Icon 的公共基类，而 Icon 又是
「组件创建 + 子对象 + 材质/几何体 + 只读写入 + 类型判别 + 事件」六种范式的全集，
改完这一组即验证了本指南的**全部规则**，后续批次可直接照抄结构。

---

## 6. 验收标准

> 本节是**迁移期**每批次的验收口径，迁移已完成（见 §5），保留作历史参考。
> 当前主仓的常设门禁见 [docs/CI.md](../../../docs/CI.md)。

每批次完成必须满足：

1. `npm run type-check --workspace feng3d-editor` 错误数**严格下降**且记录到本文件 §5 表格
2. 主仓基线不回退：`feng3d` / `webgpu` / `reactivity` / `filesystem` / `assets` 的 `tsc --noEmit` 均 exit=0
3. 主仓测试基线保持（迁移期的数字是 **70 文件 / 632 测试**；当前已增至 **78 文件 / 730 用例**，见 docs/CI.md）
4. 提交规范：Conventional Commits + 简体中文，一次提交只做一类改动
5. 每批完成即在 `feat/editor-api-migration` 上提交，阶段成果经 PR 合入 `master`

---

## 7. 重要约束

> **2026-09 复核更新**：本节的第 1 条原写「API 迁移完成后必须移除该 ignore」——前提
> 已不成立，且做法也需要修正。实际结论如下。

- **根 `eslint.config.js` 仍整体忽略 `packages/editor/**`**，但**这不再代表编辑器没有规则检查**：
  编辑器有自己的 `packages/editor/eslint.config.js`，且已接入 `eslint-plugin-feng3d` 的
  四条响应式纪律规则（`reactive-naming` / `no-reactive-export` / `no-reactive-argument` /
  `effect-annotation`），`npm run lint --workspace feng3d-editor` 为 0 问题
  （issue #149 完成，此前有 17 处违规无人检查）。
  之所以不并入根配置：编辑器的规则集与主仓不同（Vue SFC、不同的 globals），
  直接纳入会引入大量与本仓规范无关的报错。
- editor 的 `tsconfig.json` 与主仓**严格度不同**：迁移时不要把主仓的 `strictNullChecks` 等设置直接套用。
- **不要为通过类型检查而放宽类型**（加 `any` / `@ts-ignore` / 关 strict）。
  错误数下降必须来自真实适配，否则只是把债务换了形式。

---

## 8. 已知功能缺口（迁移导致的行为退化）

> **本节已于 2026-09 逐项复核**（issue #148）。原表写于迁移过程中，多处数字与结论
> 已与当前代码不符——复核时发现「按文档判断」会得出过时结论（例如 `premulAlpha`
> 已经全仓无消费方、`hideFlags` 的 21 处匹配其实全在注释里）。
> 下表的「实测」列是复核当次的结果，核对方法见本节末。

迁移中确认主仓**已删除且无替代**的能力。这些**不是类型问题，而是功能损失**，
需要独立决策（补主仓能力 / 换实现 / 接受退化）：

| 缺口 | 原用途 | 实测现状 | 最终判定 |
|---|---|---|---|
| `Object3D.hideFlags` | 图标对象在层级面板中隐藏 | 编辑器内 21 处匹配**全在注释/TODO 里，0 处真实消费**；主仓 `Object3D` 无该字段（`HideFlags` 枚举仍在 `packages/feng3d/src/core/HideFlags.ts:4` 定义，**全仓 0 消费方** = 孤儿导出） | **仍缺失**。编辑器已移除该判断并留 TODO（`hierarchy/Hierarchy.ts:341`）。可接受退化：图标在层级面板可见是轻微体验问题，不值得为它加主仓字段 |
| 组件 per-object `mousedown` 事件 | 点击图标选中相机 / 光源 | 编辑器有 `selectCamera()` / `selectLight()` 公开方法并标 TODO；**主仓 `Mouse3DManager` 已提供 `pickClick` 回调**（`core/Mouse3DManager.ts:18`，注释写明「纯数据 Object3D 无 emit，通过回调通知点击」），但**全仓 0 处实例化它** | **仍缺失，但主仓能力已就位**——缺的是编辑器接线，不是主仓能力。修法明确：编辑器实例化 `Mouse3DManager` 并接 `pickClick` |
| `setDepthWrite(material, false)` | 关闭深度写入 | ✅ **已解决**（issue #157）：主仓 7 个材质的接口都新增了可选 `depthWrite` 字段，各 Logic 读取它写入 pipeline（缺省沿用各材质原默认值，`DebugShadowMapMaterial` 仍是 `false`）；编辑器 `setDepthWrite` 改为写数据字段，不再 `warnUnsupported` |
| `Texture2D.premulAlpha` / `TextureFormat.RGBA` | 纹理格式控制 | 主仓 0 处、编辑器 0 处 | **不再需要**（全仓无消费方，从缺口清单移除） |
| `Scene.mouseRay3D` | 鼠标射线 | 编辑器 17 处使用 | ✅ **已解决**：用场景相机 `getRay3D(ndcX, ndcY)` 现算替代（NDC 按窗口尺寸换算，注释已说明视口假设） |

### 复核后的行动项

| 行动 | 对象 | 说明 |
|---|---|---|
| ✅ 已完成 | per-object 拾取 | 编辑器在集中点击拾取点分派到 `selectCamera()` / `selectLight()`（#156）。**未采用 `Mouse3DManager`**——实测它是半成品：类内 0 处调用自身 `pick()`、无人设置 `selectedObject3D`，`pickClick` 永不触发 |
| ✅ 已完成 | `depthWrite` | 采用「主仓暴露数据字段」方案（#157）：7 个材质各加可选 `depthWrite`，编辑器 `setDepthWrite` 改为写该字段 |
| 关闭 | `premulAlpha` / 纹理格式 | 无消费方，不再跟踪 |
| 保持 | `hideFlags` | 接受退化，不加主仓字段 |

### 复核方法（可复现）

```bash
# 逐项统计真实消费点（注意：要排除注释，否则会把「迁移说明」算成消费）
# 复核时最初用 Select-String 得到「hideFlags 21 处」，逐行看才发现全在注释里
Get-ChildItem 'packages/editor/src','packages/feng3d/src' -Recurse -Filter *.ts |
    Select-String 'hideFlags|depthWrite|premulAlpha|pickClick'

# 确认某类是否被实例化/使用
Select-String -Path 'packages/**/*.ts' -Pattern 'new Mouse3DManager'   # → 0 处
```

---

## 9. 类型可构造性矩阵（决定 `new X()` 是否合法）

**这是最容易踩的坑**。`feng3d` 桶**同时**导出两套颜色 / 数学类型名，且
**显式命名导出优先于 `export *`**：

```ts
export type { Color3 } from './core/Color3';   // ← 本包的纯数据 interface（分量可选）
export type { Color4 } from './core/Color4';   // ← 本包的纯数据 interface
export * from '@feng3d/math';                  // ← math 的同名 interface（分量必填）
```

因此 `import { Color4 } from 'feng3d'` 拿到的是**本包的** interface，`new Color4()` 运行时抛
`TypeError: Color4 is not a constructor`。

> **issue #603 批 E 之后**：`packages/math/src` 全树 `export class` 已归零，所有原 math class 名字
> 现在都是纯数据接口、类型别名或工厂返回的兼容对象。来自 `@feng3d/math` 的这些类型均不可用 `new` 构造；
> 具体迁移见 `docs/migrations/MATH_PURE_FUNCTIONS_MIGRATION.md` §11.22。
>
> **时效性**：下表「形态 / `new` 是否合法」是**当前口径**，随 math 各批推进而变化（issue #604）。
> 本节表格由 `scripts/check-doc-stale-assertions.mjs` 机器校验：形态列写 `interface` / `纯函数` /
> 类型别名而「`new` 是否合法」写 `✅` 会直接变红；类型清单与数量仍以 `--stats` 输出为准。

| 类型 | 形态 | `new` 是否合法 | 来源 |
|---|---|---|---|
| `Vector3` / `Vector2` / `Vector4` | **interface**（issue #134 阶段 C-f 起） | ❌ 崩 | `@feng3d/math/src/geom/vector{2,3,4}.ts`（原 `Vector*.ts` 已删除） |
| `Matrix4x4` / `Matrix3x3` | **interface**（阶段 C-e 起） | ❌ 崩 | `@feng3d/math/src/geom/matrix{3x3,4x4}.ts` |
| `Plane` | **interface**（阶段 C-e 起） | ❌ 崩 | `@feng3d/math/src/geom/plane.ts` |
| `Box3` | **interface**（阶段 C-e 起） | ❌ 崩 | `@feng3d/math/src/geom/box3.ts` |
| `Quaternion` | **interface**（阶段 C-e 起；第 38 行的同名 interface 曾只是 `MixinsQuaternion` 的声明合并） | ❌ 崩 | `@feng3d/math/src/geom/quaternion.ts` |
| **`Rectangle`** | **interface**（issue #134 阶段 C-a 起） | ❌ 崩 | `@feng3d/math/src/geom/rectangle.ts`（原 `Rectangle.ts` 已删除） |
| **`Euler`** | **interface**（issue #134 阶段 C-a 起） | ❌ 崩 | `@feng3d/math/src/geom/euler.ts`（原 `Euler.ts` 已删除） |
| **`TriangleGeometry`** | **interface**（issue #134 阶段 C-a 起） | ❌ 崩 | `@feng3d/math/src/geom/triangleGeometry.ts`（原 `TriangleGeometry.ts` 已删除） |
| **`Color3`** | **interface** | ❌ 崩 | `feng3d/src/core/Color3.ts`（显式导出优先） |
| **`Color4`** | **interface** | ❌ 崩 | `feng3d/src/core/Color4.ts`（显式导出优先） |
| **`Gradient`** | **interface**（issue #134 第二批·渐变族起） | ❌ 崩 | `@feng3d/math/src/gradient/gradient.ts`（原 `Gradient.ts` 已删除） |
| **`MinMaxGradient`** | **interface**（issue #134 第二批·渐变族起） | ❌ 崩 | `@feng3d/math/src/gradient/minMaxGradient.ts`（原 `MinMaxGradient.ts` 已删除） |
| **`MinMaxCurve` / `AnimationCurve` / `AnimationCurveVector3` / `MinMaxCurveVector3`** | **interface**（issue #603 批 B 起；默认工厂 `animationCurveDefault()` / `minMaxCurveDefault()` / `minMaxCurveVector3Default()` + 取值纯函数） | ❌ 崩（改用默认工厂） | `@feng3d/math/src/curve/animationCurve.ts` 等 |
| **`BezierCurve`** | **纯函数**（issue #603 批 B 起；22 个 `bezierCurve*` 名字保留为别名） | ❌ 崩（改用 `bezierCurve*` 函数） | `@feng3d/math/src/curve/bezierCurve.ts`（别名层；唯一实现在 `bezier/bezier.ts`） |
| **`Bezier`** | **类型别名 + 纯函数对象**（issue #603 批 C 起：`export type Bezier = typeof bezier`，`bezier` 是纯函数命名空间对象，`new Bezier()` 不再可用） | ❌ 崩（改用 `bezier` 对象 / `bezier*` 函数） | `@feng3d/math/src/bezier/bezier.ts`（原 `bezier/Bezier.ts` 已删除） |
| **`Curve` / `CurvePath` / `Path2` / `Shape2` / `ShapePath2`** | **interface + 对象字面量工厂**（issue #603 批 D 起：`curveDefault()` / `curvePathDefault()` / `path2Default()` / `shape2Default()` / `shapePath2Default()`；`new Xxx()` 不再可用，方法面与原 class 一致） | ❌ 崩（改用默认工厂） | `@feng3d/math/src/shape/core/{curve,curvePath,path2,shape2,shapePath2}.ts`（原 PascalCase 文件已删除） |
| `LineCurve2` / `LineCurve3` / `QuadraticBezierCurve2/3` / `CubicBezierCurve2/3` / `EllipseCurve2` / `ArcCurve2` / `SplineCurve2` / `CatmullRomCurve3` | **interface 只读数据 + 纯函数 + 工厂兼容对象**（issue #603 批 E 起：`lineCurve2(...)` / 同名小驼峰工厂；方法面保留） | ❌ 崩 | `@feng3d/math/src/shape/curves/*` |
| `Font` / `Noise` | **纯函数 + 工厂兼容对象**（issue #603 批 E 起：`font(data)` / `noiseDefault(seed?)`） | ❌ 崩 | `@feng3d/math/src/shape/core/Font.ts` / `Noise.ts` |

**迁移写法**：

```ts
// ✗ 运行时崩
const c = new Color4(1, 0, 0, 0.5);
const g = new Gradient().fromColors([0xff0000, 0x0000ff]);   // ← 第二批起也崩

// ✓ 纯数据字面量 / 纯函数
const c: Color4 = { __type__: 'Color4', r: 1, g: 0, b: 0, a: 0.5 };
const g = gradientFromColors([0xff0000, 0x0000ff]);         // 只需 GradientLike 的入参就够
const g2: Gradient = { __type__: 'Gradient', ...gradientFromColors([0xff0000, 0x0000ff]) };

// 曲线 / 字体 / 噪声：工厂返回兼容对象，实例方法仍可直接调用
const line = lineCurve2({ x: 0, y: 0 }, { x: 1, y: 0 });
line.getPoints(4);
const textFont = font(fontData);
textFont.calculateGeometry('feng3d', 16);
const perlin = noiseDefault(42);
perlin.perlin2(0.5, 0.25);
```

注意 `Color4` / `Color3`（**本包这一套**）的字段**全部可选**（缺失时由消费方补默认），
且**没有** `fromUnit()` / `fromUnit24()` / `BLACK` 等静态成员 —— editor 中这些调用需一并改写。
math 那套 color / gradient 接口的字段是**必填**，且纯函数层**不产判别字段**（需要时在装配点显式写）。

**受影响范围**（实测约 30 处）：`ColorPicker.vue`、`ColorPickerView.vue`、`OAVColorPicker.vue`、
`MinMaxCurveEditor.vue`、`MinMaxCurveView.vue`、`MinMaxGradientView.vue`、`GradientEditor.vue` 等颜色 / 渐变编辑组件。
这些崩在**组件挂载 / 交互时**（不是模块加载期），不阻塞编辑器启动，
但会让属性面板的颜色 / 渐变编辑整体不可用。

**判别原则**：改写任何 `new X()` 之前，先确认 X 的形态，**不要凭印象**：

```powershell
Get-ChildItem 'packages/<pkg>/src' -Recurse -Filter *.ts |
    Select-String "export (class|interface) X\b"
```

---

## 10. 颜色编辑迁移成果与长期边界

颜色编辑已在 `vue-app/components/` 与 `objectview/oav/` 两处完成迁移，旧 class 方法**统一收敛到新模块**
`packages/editor/src/utils/colorUtils.ts`（纯函数、无副作用、不写数据）。

### 10.1 工具函数替代关系

| 旧 class 方法 / 静态成员 | 新工具函数 |
|---|---|
| `toInt()` / `toHexString()` | `colorToInt()` / `colorToHexString()`（后者保留旧语义：大写，Color4 为 `AARRGGBB`） |
| `fromUnit(v)`（ARGB 语义）/ `fromUnit24(v)` | `colorFromUnit(v, a?)` / `colorFromUnit24(v, a=1)` |
| `toColor3()` / Color3 → Color4 | `color4ToColor3()` / `color3ToColor4()` |
| `mix()` / `mixTo()` | `color3Mix(a, b, rate)`（**非变异**） |
| `equals()` | `color3Equals()`（1e-6 精度，与旧实现一致） |
| `Color4.BLACK` / `.WHITE` | `COLOR4_BLACK` / `COLOR4_WHITE`（`COLOR3_*` 同理） |
| —— | `colorToHex()`（`#rrggbb` 小写）、`colorToCssRgb()` / `colorToCssRgba()` |

判别统一用 `isColor4()` / `isColor3()`（基于 `__type__`），**不要用 `instanceof`**（运行时没有构造器）。

### 10.2 一个容易漏掉的响应式陷阱（Vue 侧）

**Vue 的 props 是 `shallowReactive`**：`props.color` 是原始对象，直接读 `props.color.r`
**不会建立响应式依赖**，因此输入框 / 取色矩形不会随颜色变化刷新——这是「颜色面板不可用」
除 `new` 崩溃之外的另一半原因。正确做法是在闭包内经 Vue 的 `reactive()` 代理读字段，
返回**普通快照**（代理不外泄，符合根规范 §8.2 / §8.6）。

### 10.3 长期存在的形态边界（需主仓根治）

| 边界 | 说明 | 现状处理 |
|---|---|---|
| ~~`ImageUtil` 参数仍是 math class `Color4`~~ **✅ 已解决** | `ImageUtil` 各方法已改为接受 **`ImageUtilColorLike`**（`{ readonly r?, g?, b?, a? }`，`packages/feng3d/src/utils/ImageUtil.ts:13`），内部原先对 `mix` / `clone` 的调用也已换成纯函数 | 不再需要 `toImageUtilColor()` 边界转换（该方法已从代码中移除）；`colorUtils.ts` 现在只是通用颜色工具集，**不再承担 `ImageUtil` 兼容职责** |
| ~~`Gradient` / `MinMaxGradient` 仍是 math class~~ **✅ 已解决**（issue #134 第二批·渐变族） | 两个类型已迁为**带 `__type__` 的纯数据接口**（`gradient.ts` / `minMaxGradient.ts`），关键点颜色本来就已是纯数据；`Gradient.getColor()` 的 `v.mixTo(...)` 在阶段 C-b 就换成了纯函数 | 读取侧仍可用 `ColorLike`（只读 r/g/b/a）兼容；**写入侧**：字段类型上是 `readonly`，要改经 `reactive(...) as WritableMinMaxGradientLike` / `WritableGradientLike`（`MinMaxGradientView.vue` / `GradientEditor.vue` 已按此改）。`ImageUtil.drawMinMaxGradient` 的入参同时放宽为 `GradientLike`，调用方不必补判别字段 |
| ~~**`MinMaxCurve` 仍是 math class**~~ **✅ 已解决**（issue #603 批 B / 批 C） | 曲线族已迁为「纯数据接口 + 纯函数」：`animationCurveDefault()` / `minMaxCurveDefault()` / `minMaxCurveVector3Default()` 补默认字段，`animationCurveGetValue` / `minMaxCurveGetValue` 取值；`BezierCurve` 的 22 个方法变成 `bezierCurve*`（实现在 `bezier/bezier.ts` 的 `bezier*`），`Bezier` 的 class 名保留为 `typeof bezier` 的**类型别名** | 读取侧用数字形态即可（`minMaxCurveGetValue(curve, t)` 返回 `number`）；**不要**假定可整体替换为空字面量——`curve` / `curveMin` / `curveMax` 现在是 `AnimationCurve` **纯数据接口**，字段可选、由默认工厂补全 |
| **默认值口径不一致** | `colorToHexString` 按主仓约定缺失分量补 `1`（白，依据 `webgpu/caches/color4Logic.ts` 的 `?? 1`），而部分 editor 代码补 `0`（黑） | 字段齐全时完全等价；仅「漏写 r/g/b 的异常字面量」会出现色块与 Hex 框不一致，后续统一到 `colorToCssRgb` / `colorToCssRgba` |

> 根治需主仓把这些类型迁为纯数据接口。在此之前，**`colorUtils.ts` 是唯一合法的颜色形态转换层**，
> 不要在业务代码里各自 `as any` 绕过。

---

## 11. 定向类型检查的正确姿势（避免假阳性）

各批次为规避 `vue-tsc` 的耗时与并发限制，普遍采用「临时 tsconfig + 白名单 + 纯 `tsc`」自验。
手法有效，但**白名单必须包含 `src/polyfill/**`**，否则会看到一批**假报错**。

**原因**：`globalEmitter` 的事件名依赖 `src/polyfill/feng3d/EventDispatcher.ts` 里的

```ts
declare global { interface MixinsGlobalEvents { /* ... */ } }
```

声明合并。若白名单未把它纳入编译图，合并不生效，于是所有 `globalEmitter.emit('xxx')` /
`.on('xxx')` 都会报类型不匹配。

**实测受影响**（加 include 后**全部消失**，均非真实缺陷）：

| 文件 | 假报错内容 |
|---|---|
| `vue-app/components/MenuAdapter.ts` | `'menu.show'`（3 条） |
| `vue-app/stores/editorStore.ts` | `'editor.toolTypeChanged'` 等（3 条） |
| `ui/assets/EditorAsset.ts` | 6 条事件名 |

**正确做法**：

- 白名单至少 include：目标目录 + `src/polyfill/**/*.ts` + `src/vue-shims.d.ts`（跑 `.vue` 时）
- **不要**在调用点加 `as any` / `@ts-ignore` 绕过——那会把假报错固化成真债务

**另一条经验**：白名单跑 `.vue` 时需把 `<script setup>` 抽出为临时 `.ts`（SFC 宏用 `declare` 模拟），
且**临时文件要放在 `src/` 之外**，否则会污染并行批次的 `src` 目录类型检查范围。

---

## 12. WebGPU 离屏渲染取像素的正确姿势（`Feng3dScreenShot` 缩略图）

迁移动机：`Feng3dScreenShot` 原本走命令式渲染（`ForwardRenderer.draw(gl, ...)` /
`View.setSize()` / `View.render()` / `camera.lens`），这些 API 已全部移除，导致
资源缩略图整体不可用（`drawTexture` / `drawMaterial` / `drawGeometry` /
`drawObject3D` / `toDataURL` 全是待迁移占位）。

**关键结论（实测得出）**：

1. **不要用 `canvas.toDataURL()` 取 WebGPU 画布的像素**。
   对 WebGPU 画布，`toDataURL` 拿到的内容**取决于浏览器合成时机**，提交后立即调用通常得到空白帧，
   属于不可靠做法。

2. **正确姿势是 `webgpu.readPixels()`**：GPU → CPU 拷贝，`await` 返回即代表像素已就绪，
   而不是靠定时器猜时机。

   ```ts
   const webgpu = await this.#ensureWebGPU();
   // 标记一次数据变更：`WebGPU.submit` 对版本号未变的 Submit 会**跳过**（按需呈现）
   // ...（触发一次被追踪的数据写入）
   webgpu.submit(this.viewLogic.submit);          // submit 是 getter，同步构建提交链
   const pixels = await webgpu.readPixels({ ... }); // 队列中顺序执行，await 即完成
   return this.#pixelsToDataURL(pixels.result, pixels.format, width, height);
   ```

3. **签名必须是异步**（`Promise<string>`）。因为第 2 步只能 await，而同步签名无法表达
   「等待 GPU 完成」。调用方 `AssetNode.#updatePreview` 已适配
   `() => string | Promise<string>` + `await`，因此同步实现（如 2D canvas 绘制的
   `drawTexture`）也能共存。

4. **单次触发渲染是可行的**（无需 ticker）：参考 `examples/src/base/Container3DTest.ts`
   与 `PrefabTest.ts`，它们直接 `webgpu.submit(viewLogic.submit)` 而不依赖帧循环。

5. **需要串行化**：多次缩略图生成会共享 WebGPU 设备/画布，必须排队
   （`Feng3dScreenShot` 内部用私有 `#enqueue` 把并发请求串行化），否则互相覆盖。

**教训**：这里的难点不是"API 改名"，而是**渲染模型的范式差异**——命令式"画一次读一次"
变成了"提交 → 等待 GPU → 读回"。这类改动必须重新设计，不能靠替换符号完成。

---

## 13. 复核方法（本文数字如何重算）

本文写于迁移过程中，**带数字的现状描述会随代码推进而过时**（§5 与 §8 已在 2026-09
重核并标注；其余章节的数字请按需重算）。本节给出可复现的命令。

### 13.1 旧范式是否清零

统计时**必须先剥掉注释**——直接用 `Select-String` 会把「迁移自旧写法…」这类说明文字
算成真实消费（§8 的 `hideFlags` 一度就因此得到「21 处在用」的错误结论）。

```bash
node scripts/editor-legacy-audit.mjs
```

`scripts/editor-legacy-audit.mjs` 会输出三组数字：旧范式残留、新范式铺开程度、剩余待办。
2026-09 的期望值：

| 指标 | 期望 |
|---|---|
| `@RegisterComponent` | **0** |
| `extends Component` | **0** |
| `new Color4(` / `new Color3(` | **0** |
| `@oav(` | **0**（随 #147 清零，见 §3.7；再出现即回退，审计直接失败） |
| `registerLogic(` | 23 |
| `extends XxxLogic` | 9 |
| 剩余待办 | 无 |

### 13.2 相关常设门禁

迁移已完成，当前的持续门禁不在本文，而在：

| 门禁 | 位置 |
|---|---|
| 单元测试 + lint + 类型 + 构建 + 发布预演 | [docs/CI.md](../../../docs/CI.md) |
| 编辑器浏览器 e2e | `npm run test:e2e:editor`（见 docs/CI.md §2.3） |
| 编辑器 lint（含响应式纪律） | `npm run lint --workspace feng3d-editor` |

