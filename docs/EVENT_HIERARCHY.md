# 对象树事件冒泡与广播

> 状态：**现行**。机制在 `@feng3d/event`，绑定在 `@feng3d/event` 的目标钩子表 + 场景对象 Logic（issue #43；执行者：`packages/feng3d/src/core/Object3DEvent.spec.ts`、`packages/event/test/targetHooks.spec.ts`）。

## 一、机制在哪

冒泡 / 广播本身由 `packages/event/src/EventEmitter.ts` 提供，`feng3d` 侧只负责**接线**：

| 入口 | 行为 |
|---|---|
| `emit(type, data, bubbles, broadcast, share)` | `bubbles` 向上、`broadcast` 向下、`share` 向平级（`share` 缺省 `true`） |
| `bubbles(type, data)` / `broadcast(type, data)` | 上面两者的简写 |
| `event.targets` | 事件实际流经的目标链；重复目标**只处理一次**（防环 + 防同一监听器被调多次） |

取目标（冒泡 / 广播 / 分享各一份）的顺序固定为三步：

1. **目标对象自身的方法**（`getBubbleTargets()` / `getBroadcastTargets()` / `getShareTargets()`）——`TreeNode` 等既有用法；
2. **目标钩子注册表**（`EventEmitter.registerTargetHooks(target, hooks)`）——供纯数据对象使用；
3. **回退**：冒泡用目标上的 `parent`，广播用目标上的 `children` 数组。

## 二、为什么不用"在数据上挂方法"

本仓场景对象是**纯数据接口**（AGENTS.md §11.1：接口只声明 readonly 字段、不含方法），`Object3D` 没有 `getBubbleTargets()` 可以写；而且 `parent` 只存在于 `Object3DLogic` 上（数据里不存父引用），第 3 步回退同样取不到。

所以钩子由 **Logic 在构造时注册**到目标钩子表，数据对象保持干净：

- 注册表是 `WeakMap<目标对象, 钩子>`（懒初始化，符合 R2）；目标被回收时条目自动消失，**不需要注销**；
- 钩子是 Logic 闭包，天然读到 `parent` / `children` / `entity` 的**当前值**（不冻结构造那一刻的状态）；
- 目标对象自己实现了同名方法时**以自身为准**——既有用法（`TreeNode`）行为不变。

## 三、现状：谁接上了

| 目标 | 冒泡目标（`getBubbleTargets`） | 广播目标（`getBroadcastTargets`） |
|---|---|---|
| `Object3D` | 父对象（无父级时为空） | 子对象（`children`） |
| 组件（`Component` / `Behaviour` 系） | 宿主 `Object3D`（`init` 注入） | 空（组件不是树节点） |

`Object3D` 的 API（`Object3DLogic`）：`emitter` 取事件发射器，`on` / `off` / `emit` 转发到它。组件没有这层转发（避免给全部组件 Logic 加必实现成员），直接用 `eventEmitterOf(component)` 取发射器。

```ts
const emitter = logic(object3D).emitter;      // 同一数据对象全局唯一
logic(object3D).on('ping', (e) => { /* ... */ });
logic(child).emit('ping', data, true);        // 冒泡：child → 父 → 祖父
logic(root).emit('ping', data, false, true);  // 广播：root → 各级子对象（深度优先）
eventEmitterOf(component).bubbles('ping');    // 组件 → 宿主 → 宿主的父对象
```

## 四、语义与缓存

- **冒泡**自下而上，**广播**自上而下（深度优先、按 `children` 顺序），两者可同时开启；同一目标在一条事件流里只处理一次（`event.targets.indexOf` 判据，父子成环也不会递归爆栈）。
- **`bubbles` 缺省 `false`**：不显式开启时事件不离开自身（与改动前一致）。
- **绑定缓存**：`Object3D` 的冒泡 / 广播目标用 `computed` 缓存，`parent` / `children` 未变时复用同一数组；组件的宿主是普通字段（不是响应式状态），按身份缓存。事件分发路径不新建数组。
- **不改成响应式**：事件是命令式派发（AGENTS.md §8 管的是数据读写），监听器不参与 `effect` / `computed` 依赖。

## 五、已知边界（未做）

- **广播只到子对象，不下发到自身组件**：「`Object3D` → 它的每个 `Component`」这条顺序语义未定，本批只做了「组件 → 宿主 → 父对象」这一条（issue #43 评论里的两条路线之一），要补需先定语义；
- **组件与宿主的绑定不会自动解除**：绑定来自 `init`，基类 `componentLogic.dispose()` 不写 `entity`（既有行为），因此组件从宿主移除后事件仍会冒泡到原宿主；`Behaviour` 系在 `dispose` 时清空 `entity`。需要解绑时再单独设计，不在本批范围。

## 依据

- issue #43（需求与两轮现状调研）；实现细节的 JSDoc 在 `packages/event/src/EventEmitter.ts`、`packages/feng3d/src/core/Object3D.ts`、`packages/feng3d/src/component/Component.ts`
- AGENTS.md §11.1（纯数据接口不含方法）、§8（响应式纪律）
