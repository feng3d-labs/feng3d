# 分帧多任务调度（TaskScheduler）

> 状态：**现行**。issue #57 阶段 1 的落地文档——模块 `packages/feng3d/src/utils/TaskScheduler.ts`、
> 单测 `packages/feng3d/src/utils/TaskScheduler.spec.ts`、示例页
> `packages/feng3d/examples/src/base/TaskSchedulerTest.ts` 均已并入主干；issue #57 的剩余项见 §7。

把「可以切成多步」的工作摊到多帧里做，避免一帧内长时间阻塞：批量创建对象、批量加载 / 解析资源、
分批初始化大表……这些都是典型的「一帧做完会掉帧，但又必须尽快做完」的工作。

模块就一个文件，导出三样东西：

| 导出 | 用途 |
|---|---|
| `createTaskScheduler(options)` | 自建调度器（独立预算，自己决定何时 `update()`） |
| `getTaskScheduler()` | 引擎全局调度器（`View` 每帧驱动它，**注册即自动推进**） |
| `resetTaskScheduler()` | 丢弃全局调度器（主要给单测用） |

## 1. 方案界限（先说清楚不做什么）

- **主线程分帧**：任务始终在引擎主线程上执行，只是「一帧只做预算内的那么多步」。
  **不用 Web Worker，也不引入 async / await**——没有线程、没有跨线程通信、没有微任务时序问题。
- **不抢占**：一个任务体内部不会被中断。要「可中断」，就把工作切成多次 `step`（或写成生成器）。
  整帧任务（`kind: 'frame'`）一旦开始必定跑完，它只适合很短、无法切分的工作。
- **不保证公平**：高优先级任务可能连续多帧占满预算，低优先级任务一直顺延。要保证某些工作
  不被饿死，请给它更高的优先级。
- **预算只算调度器自己**：`timeBudget` 统计的是「调度器推进任务」的耗时，不含渲染、物理、
  DOM 等帧内其它工作的耗时。

## 2. 快速上手

```ts
import { getTaskScheduler } from 'feng3d';

// 任务注册在引擎全局调度器上，View 每帧会推进它，不需要自己挂 ticker
const handle = getTaskScheduler().add({
    kind: 'step',                 // 分步任务
    name: 'spawn-cubes',
    priority: 0,                  // 数值越大越先执行，默认 0
    totalSteps: 20,               // 用于进度 0..1（可选）
    step: () =>
    {
        // 做「一步」的工作；返回 true 表示任务完成
        return spawnBatch();
    },
});

// 任意时刻查询进度 / 取消
handle.progress;   // 0..1
handle.state;      // pending | running | done | failed | canceled
handle.cancel();   // true = 真的取消了
```

需要独立预算（例如「加载专用调度器每帧 4ms」）时自建：

```ts
import { createTaskScheduler } from 'feng3d';

const loader = createTaskScheduler({ timeBudget: 4, stepBudget: 0 });

function frame()
{
    loader.update();   // 自己每帧调用一次
}
```

### 三种任务形态

| `kind` | 语义 | 适合 |
|---|---|---|
| `'step'` | 每步调用一次 `step(context)`，返回 `true` 表示完成 | 最常见；工作天然是循环体 |
| `'generator'` | 每次推进 = 一次 `next()`，迭代器 `done` 即完成 | 已有 `yield` 风格的代码 |
| `'frame'` | 轮到它时**一次性执行完毕**，不可中断 | 很短、无法切分的工作（实例化一个对象） |

生成器任务有一个 JS 语义带来的细节：`yield` 了 N 次的生成器要**第 N+1 次** `next()` 才返回
`done`。那一次收尾推进不计步数（`doneSteps` 只数 `yield`），但仍占用一次推进配额。要精打细算
`stepBudget` 时用 `'step'` 形态。

## 3. 预算语义

每帧 `update()` 时：

1. 记录帧开始时间，重置本帧已推进步数；
2. 按优先级从高到低遍历任务，每个任务连续推进，直到它完成或预算耗尽；
3. 预算耗尽就让出本帧，下一帧从剩下的位置继续。

四条硬规则：

| 规则 | 说明 |
|---|---|
| **每帧重置** | `timeBudget` / `stepBudget` 都是「每帧额度」，不是累计额度 |
| **`<= 0` = 该维度不限制** | `stepBudget: 0` 表示只按时间让出，`timeBudget: 0` 表示只按步数让出；两个都是 0 则本帧把能推进的任务全部跑完 |
| **每帧至少推进 1 步** | 即使预算为 0 或极紧（每步都超预算），也不会一步都不做——避免「预算配小了任务永远不前进」的死锁 |
| **按优先级、同优先级按注册顺序** | 队列按 `priority` 降序 + 注册序号升序维护，注册即插入到正确位置 |

默认值：`timeBudget = 8`（毫秒，约半帧）、`stepBudget = 8`（步）。

`lastFrameSteps` / `lastFrameTime` 暴露上一帧实际推进了多少步、花了多少毫秒，便于调预算和做
调试面板（示例页就是这么显示「本帧推进 N 步」的）。

## 4. 进度、取消与错误

- **进度**：`handle.progress`，取值 0..1。
  - 给了有效 `totalSteps`（正整数）：`已完成步数 / 总步数`，夹在 0..1；
  - 没给（生成器 / 分步任务事先常常不知道总步数）：只在完成时变成 1，之前一直是 0。
  - `totalSteps <= 0` 或非整数按「没给」处理。
- **取消**：`handle.cancel()` 从队列移除任务，返回是否真的取消（已结束 / 已失败 / 已取消返回
  `false`）。任务体里可以 `handle.cancel()` 取消自己。`scheduler.cancelAll()` 清空所有未结束任务。
- **错误隔离**：任务体（含生成器创建）抛错时，该任务被标记 `failed` 并从队列移除，异常对象保留在
  `handle.error` 上；**同帧其它任务照常执行**。传了 `onError(error, handle)` 就会收到通知，不传则
  静默（只体现在句柄状态上）。

## 5. 与 View 每帧更新对接

`packages/feng3d/src/core/View.ts` 的 `updateView()` 里，在

> 场景 `update()`（Behaviour 每帧更新）→ 骨骼挂点同步 → **`getTaskScheduler().update()`** →
> 画布尺寸同步 → 额外 Pass 的每帧准备 → 渲染链求值

的位置调用全局调度器。放在渲染链求值**之前**是硬要求：任务体通常创建 / 修改场景数据，晚于求值
就会「本帧新建的对象下一帧才画得出来」，并且等于在 computed 求值期间写回依赖（自激失效）。

所以：**注册到 `getTaskScheduler()` 的任务，随 `viewLogic.submit` 自动逐帧推进**。页面 / 编辑器
不需要额外挂 `ticker`，也不会因为忘记调用 `update()` 而永远不前进。

## 6. 示例

- 在线示例（合并后由 Pages 部署）：
  <https://feng3d-labs.github.io/feng3d/preview/engine/src/base/TaskSchedulerTest.html>
- 源码：`packages/feng3d/examples/src/base/TaskSchedulerTest.ts`
- 演示内容：默认 400 个立方体，每步生成 20 个（`?count=` / `?perStep=` 可调），左侧面板显示
  进度、每帧实际推进的步数与耗时；点「重新开始」重跑。任务只注册到全局调度器，页面**不手动调用**
  `update()`——跑通即代表 §5 的对接链路是通的。
- `?render=0` 是无绘制模式：不初始化 WebGPU、不提交渲染，只跑分帧任务并刷新面板。给没有可用
  WebGPU 适配器的验收环境（如 headless 截图机）用；它仍然读 `viewLogic.submit`，所以
  「View 每帧驱动调度器」这条链路照样被执行。

## 7. 限制与 issue #57 的剩余项

本阶段（阶段 1）只做「分帧执行」这一层，以下**明确没做**：

- **任务依赖（前置任务）**：issue #57 要求「任务可选 0..N 个前置任务、前置完成后才开始」，
  本阶段没有实现，需要时用 `step` 任务在首步检查依赖是否完成（或在后续阶段补）。
- **起止 / 等待时间记录**：issue #57 的「记录每个任务起始等待与结束时间」未实现；
  目前只有 `lastFrameSteps` / `lastFrameTime` 这类帧级读数。
- **按名字注册任务、按名字绑定前置**：未实现；`name` 目前只用于展示与调试。
- **worker / async-await**：按 §1 有意不做。
- **嵌套调度**：同一帧里若在某任务的 `step` 里调用 `scheduler.update()`，行为未定义
  （会重入当前帧预算），不要这样用。

## 依据

- 规范：根 [AGENTS.md](../AGENTS.md) §3（Logic 工厂函数化——本模块用「接口 + 工厂闭包对象字面量」形态）、
  §6（风格）、§13（新功能必加测试）
- issue [#57](https://github.com/feng3d-labs/feng3d/issues/57)：多任务处理模块
- 相关门禁：[CI.md](./CI.md)（lint / `tsc` / 覆盖率 / R2 零模块级副作用——全局调度器因此是惰性创建）
