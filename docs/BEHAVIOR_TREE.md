# 行为树（Behavior Tree）

> 状态：**阶段 1 已落地**（issue #49）。范围是引擎侧可独立验收的运行时核心：节点类型、三态语义、断点续跑、JSON 构建与校验、共享黑板、编辑器可视化所需的只读快照。图形化编辑器属于阶段 2，接口预留见 §8。

实现位置：`packages/feng3d/src/gameplay/ai/BehaviorTree.ts` 与 `packages/feng3d/src/gameplay/ai/Blackboard.ts`（`feng3d` 包，零外部 `import`，可在 Node 里直接单测）。

示例页：`packages/feng3d/examples/src/gameplay/BehaviorTreeTest.html`（分类 `gameplay`）。

---

## 1. 节点类型与状态

一次 tick 的结果只有三种状态：

| 状态 | 枚举值 | 含义 |
|---|---|---|
| 成功 | `BehaviorStatus.Success` = `'success'` | 本次执行完成且成功 |
| 失败 | `BehaviorStatus.Failure` = `'failure'` | 本次执行完成且失败 |
| 执行中 | `BehaviorStatus.Running` = `'running'` | 尚未完成，下一次 tick 从断点继续 |

节点类型：

| `type` | 类别 | 子节点 | 语义 |
|---|---|---|---|
| `sequence` | 组合 | ≥ 1 | 按顺序 tick；任一子节点失败立即失败（后续子节点本轮不执行）；全部成功才成功 |
| `selector` | 组合 | ≥ 1 | 每轮从第一个子节点重新评估（响应式）；任一子节点成功立即成功（短路）；全部失败才失败 |
| `parallel` | 组合 | ≥ 1 | 同一轮依次 tick 未完成的子节点，按成功 / 失败阈值判定；`Running` 的子节点下一轮继续 |
| `inverter` | 装饰 | 1 | 子节点成功 → 失败、失败 → 成功；`Running` 原样透传 |
| `repeater` | 装饰 | 1 | 子节点重复执行 `times` 次；`times = -1` 表示永远重复；子节点失败立即失败 |
| `condition` | 叶子 | 0 | 谓词返回 `true` → 成功，`false` → 失败 |
| `action` | 叶子 | 0 | 回调返回 `BehaviorStatus` 三态之一 |

组合节点 / 装饰节点的子节点数量在构建时校验：`sequence` / `selector` / `parallel` 至少 1 个子节点，`inverter` / `repeater` 恰好 1 个，叶子节点不接受子节点。

## 2. 快速开始

```ts
import { BehaviorStatus, createBehaviorTree } from 'feng3d';

const data = {
    type: 'selector',
    id: 'root',
    children: [
        {
            type: 'sequence',
            children: [
                { type: 'condition', condition: 'canSeeTarget' },
                { type: 'action', action: 'chaseTarget' },
            ],
        },
        { type: 'action', action: 'patrol' },
    ],
} as const;

const tree = createBehaviorTree(data, {
    conditions: {
        canSeeTarget: ({ blackboard }) => blackboard.get('canSeeTarget') === true,
    },
    actions: {
        chaseTarget: () => BehaviorStatus.Running,
        patrol: () => BehaviorStatus.Running,
    },
});

tree.tick(1 / 60); // 由宿主显式驱动，不依赖引擎时钟
```

数据也可以直接来自 `JSON.parse`（`condition` / `action` 用字符串引用注册表）：

```ts
const tree = createBehaviorTree(JSON.parse(json), { conditions, actions });
```

## 3. API

### 3.1 `createBehaviorTree(data, options?)`

从纯数据声明构建行为树，同时完成结构校验。`options`：

| 字段 | 说明 |
|---|---|
| `blackboard?` | 共享黑板；缺省自动创建空黑板 |
| `conditions?` | 条件表：`condition` 字段用字符串时按名查找 |
| `actions?` | 行为表：`action` 字段用字符串时按名查找 |

构建失败抛 `Error`，消息以「行为树数据非法：」开头并带节点路径（如 `root.children[1].children[0]`）。

### 3.2 `BehaviorTree`

| 成员 | 说明 |
|---|---|
| `root` | 根节点只读视图 |
| `blackboard` | 共享黑板（与 `options.blackboard` 是同一实例） |
| `tickCount` | 累计 tick 次数，`reset()` 归零 |
| `tick(deltaTime?)` | 执行一次 tick；`deltaTime` 缺省 `0`，必须是非负有限数；返回根节点状态 |
| `reset()` | 清空全部节点状态与游标、`tickCount` 归零；**不清空黑板** |
| `getNode(id)` | 按 id 查节点；不存在返回 `undefined` |
| `getRunningNodes()` | 最近一次 tick 中状态为 `Running` 的全部节点（先序） |
| `getSnapshot()` | 整棵树只读快照：`tickCount`、`rootStatus`、先序节点列表（含 `depth` / `status` / `active`） |

`tick()` 不可重入：回调里再次调用同一棵树的 `tick()` 会抛错。回调自身抛出的异常原样向上传播，树停在最后一次完成的 tick 状态，调用方可 `reset()` 后重试。

### 3.3 `BehaviorNode`

只读视图：`id`、`name`、`type`、`data`、`parent`、`children`、`status`（最近一次 tick 的状态，从未 tick 过为 `undefined`）、`active`（最近一次 tick 是否被访问）。父节点短路时，未访问的兄弟节点 `active === false`、`status` 保持上一轮的值。

### 3.4 `BehaviorNodeData`

| 字段 | 说明 |
|---|---|
| `type` | 必填，七种节点类型之一 |
| `id?` | 稳定 id；缺省按树内路径生成（见 §6） |
| `name?` | 显示名，只用于编辑器 / 调试 |
| `children` | 组合节点必填，至少 1 个 |
| `child` | `inverter` / `repeater` 必填 |
| `successThreshold?` / `failureThreshold?` | `parallel` 的成功 / 失败阈值 |
| `times?` | `repeater` 的重复次数（正整数或 `-1`） |
| `condition` / `action` | 字符串（注册表名字）或函数（代码内联；不可 JSON 序列化） |

未识别的额外字段会被忽略，便于编辑器附加展示信息而不破坏运行时。

### 3.5 `Blackboard`

`createBlackboard(initial?)` 创建一个键值共享黑板：

| 方法 | 说明 |
|---|---|
| `get<T>(key)` | 读取；不存在返回 `undefined` |
| `set(key, value)` | 写入 / 覆盖 |
| `has(key)` | 判断存在 |
| `delete(key)` | 删除，返回是否删除成功 |
| `keys()` | 按插入顺序返回键名数组（副本） |
| `clear()` | 清空 |
| `snapshot()` | 返回全部键值的浅拷贝 |

黑板只存原始值；需要响应式展示时由编辑器 / UI 层自行包装（本模块不依赖 `@feng3d/reactivity`）。

## 4. 断点续跑语义（Running）

「Running 中断后下次从断点继续」的精确含义：

- **`sequence`**：维护子节点游标。子节点返回 `Running` 时游标停在它身上；下一次 tick 只 tick 它，已经成功的**前置子节点不会重跑**。子节点失败时游标归零并返回失败；全部成功时游标归零并返回成功。
- **`selector`**：**响应式**——每次 tick 都从第一个子节点重新评估，这样高优先级的条件 / 分支才能在低优先级分支处于 `Running` 时把它打断（典型场景：巡逻中重新发现目标，见示例页）。遇到成功立即返回成功，遇到失败继续下一个子节点；某个子节点返回 `Running` 时本轮返回 `Running`，下一次 tick 仍从第一个子节点开始，一旦前面的条件变为成功就立即切换分支。被跳过的 `Running` 子节点保留自身进度，下次被 tick 到时从断点继续。
- **`parallel`**：为每个子节点记录终态（成功 / 失败）。下一次 tick 跳过已有终态的子节点，只 tick 未完成的子节点；达到任一阈值后本轮记录清空。
- **`repeater`**：`repeatCount` 记录已完成的迭代次数；子节点返回 `Running` 时不计数，下一次 tick 继续同一个子节点。
- **`inverter` / `condition` / `action`**：无内部游标；叶子节点的 `Running` 由调用方在下一 tick 再次调用（行为回调可从黑板恢复自己的进度）。

一个 tick 内**不会空转**：`repeater` 每次子节点成功后返回 `Running`（若还没到次数），`parallel` 只在子节点真正完成时累计阈值。

## 5. Parallel 阈值策略

- `successThreshold`：需要成功的子节点数，缺省 `children.length`（全部成功）；
- `failureThreshold`：允许失败的子节点数（达到即失败），缺省 `1`（任一失败即失败）；
- 两个阈值都必须是 `1..children.length` 的整数；
- 必须满足 `successThreshold + failureThreshold <= children.length + 1`。

最后一条是「任何终态组合都可判定」的充要条件：若 `S + F > n + 1`，存在某个终态分布（`s < S` 且 `f < F`）既不算成功也不算失败。构建时直接报错，而不是运行时落到未定义行为。

常见策略的写法：

| 策略 | `successThreshold` | `failureThreshold` |
|---|---|---|
| 全部成功（缺省） | `n`（省略） | `1`（省略） |
| 任一成功 | `1` | `n` |
| 至少 2 个成功、最多 1 个失败 | `2` | `2` |

同一轮内子节点按声明顺序 tick；达到阈值后立即短路，后续未 tick 的子节点下一轮重新开始（整棵并行节点已完成并清空记录）。

## 6. 数据声明与校验

节点 id：

- 显式 `id` 必须是非空字符串且全树唯一（显式 id 与自动路径撞车也算重复）；
- 缺省时根为 `root`，组合节点第 `i` 个子节点为 `<父 id>.<i>`，单子节点装饰器的子节点为 `<父 id>.child`；
- id 是编辑器选中、存档、日志定位的稳定标识，数据里显式写出的 id 会原样保留。

构建期校验（命中即抛错）：

| 情况 | 错误信息关键词 |
|---|---|
| 节点不是对象 | `必须是对象` |
| `type` 缺失 / 未知 | `.type 必须是` |
| 组合节点 `children` 非数组 / 空 | `children 必须是数组` / `至少需要 1 个子节点` |
| 装饰节点缺 `child` | `.child 不能为空` |
| `id` 为空 / 重复 | `id 必须是非空字符串` / `id 重复` |
| `name` 非字符串 | `name 必须是字符串` |
| 并行阈值越界 / 非整数 / 组合空洞 | `.successThreshold` / `.failureThreshold` / `不能大于` |
| 重复次数非法 | `.times 必须是正整数或 -1` |
| 条件 / 行为未注册 | `未注册的条件` / `未注册的行为`（并列出已注册名字） |

校验是「遇到第一个错误即抛」，不做错误聚合。阶段 2 若需要编辑器实时标红，可另加收集全部错误的 API（见 §8）。

## 7. 确定性

- 不使用 `Math.random()` / `Date.now()` / 全局计时器；
- 时间只来自宿主传入的 `deltaTime`，tick 次数由调用方控制；
- 相同数据 + 相同黑板初始值 + 相同 tick 序列，必然得到相同状态；
- 因此单测可以在 Node 里按固定步长逐帧推进，不需要 GPU / DOM。

## 8. 与编辑器可视化（阶段 2）的接口预留

阶段 1 的运行时已经为图形化编辑器留好边界，**核心不引入任何编辑器依赖**：

1. **数据是唯一事实来源**：编辑器编辑 / 存档的是 `BehaviorNodeData` 的 JSON；`createBehaviorTree` 只读这份数据，`BehaviorNode.data` 保留原始声明（含额外字段）。
2. **稳定 id**：显式 id 原样保留，缺省路径 id 可直接作为画布元素 key；重复 id 在构建时被拒绝，编辑器无需自己防重。
3. **只读可视化接口**：`getSnapshot()` 提供先序扁平列表（`id` / `name` / `type` / `depth` / `status` / `active`），`getRunningNodes()` 提供所有 `Running` 节点；编辑器只消费这两者，不触碰内部游标。
4. **运行时隔离**：编辑器可以随时 `reset()` 后重新 tick；树的构建 / tick 不依赖 DOM，可在编辑器主线程、Worker 或测试里运行。
5. **待补的编辑器接口**（阶段 2 范围）：
   - 收集全部校验错误的 `validateBehaviorTree(data)`（当前是首错即抛）；
   - 数据 → 画布的自动布局（`depth` 已提供，缺横向顺序与端口信息）；
   - 拖拽增删节点后的数据回写与撤销栈；
   - 节点类型面板 / 属性面板（`condition`、`action` 注册表来自宿主）；
   - 运行期状态高亮（`status` / `active` 已具备）。

## 9. 限制与后续

- 阶段 1 **不含图形化编辑器**，也没有节点模板库 / 导入导出 UI；
- 没有内建装饰器缓存（`untilSuccess` / `cooldown` 等），需要时可用 `condition` + 黑板组合；
- `repeater` 的 `times = -1` 是「每次成功返回 `Running`」，不是同一 tick 内循环；
- 回调抛异常时不做回滚，树停在最后一次完成的 tick；
- `condition` / `action` 支持内联函数，但这种数据不可 JSON 序列化——编辑器场景请统一用注册表名字；
- 阶段 2 计划：图形化树编辑器、节点模板、运行期断点 / 单步、与场景对象绑定。

## 10. 测试与示例

- 单测：`packages/feng3d/src/gameplay/ai/BehaviorTree.spec.ts`（47 条）与 `Blackboard.spec.ts`（6 条），覆盖：
  - Sequence 成功 / 失败 / 短路 / Running 断点恢复；
  - Selector 成功短路 / 全部失败 / 断点恢复；
  - Parallel 缺省策略、成功阈值、失败阈值、断点跳过已完成子节点、非法阈值；
  - Inverter 三态、Repeater 三次 / 单次 / 永远 / 失败 / 子节点 Running / 非法次数；
  - Condition / Action 分支、注册表解析、未注册报错、返回值校验、上下文与黑板共享；
  - JSON 构建、自动 / 显式 id、重复 id、未知类型、缺失子节点、非法字段、额外字段忽略；
  - `tickCount` / `reset` / `getSnapshot` / `getRunningNodes` / `active` / `deltaTime` / 重入保护。
- 示例页：`packages/feng3d/examples/src/gameplay/BehaviorTreeTest.html`
  - 守卫沿 4 个路点巡逻；目标沿确定性轨迹周期性进入 / 离开视野；
  - 行为树：`selector(sequence(condition 发现目标, sequence(action 追击, action 攻击)), action 巡逻)`；
  - 右侧面板直接消费 `getSnapshot()`，高亮本次 tick 访问的节点并显示三态；
  - `?frame=N` 定格到第 N 帧（确定性画面），空格暂停 / 继续，R 重置。
