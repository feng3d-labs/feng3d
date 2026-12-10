/**
 * 行为树（Behavior Tree）运行时核心：纯逻辑、确定性、可手动 tick。
 *
 * 节点类型与状态：
 *
 * - 组合节点：`sequence`（顺序）、`selector`（选择）、`parallel`（并行 + 阈值）；
 * - 装饰节点：`inverter`（取反）、`repeater`（重复）；
 * - 叶子节点：`condition`（谓词）、`action`（回调）。
 *
 * 每个节点一次 tick 返回 {@link BehaviorStatus} 三态之一；组合节点按顺序 tick 子节点，
 * 某个子节点返回 `Running` 时**保留游标**，下一次 tick 从该子节点继续，不会重跑已经完成的
 * 前置子节点。`parallel` 会记录每个子节点的终态，下一次 tick 只继续未完成的子节点。
 *
 * 树从**纯数据声明**构建：
 *
 * ```ts
 * const data = {
 *     type: 'sequence',
 *     children: [
 *         { type: 'condition', condition: 'canSeeTarget' },
 *         { type: 'action', action: 'chaseTarget' },
 *     ],
 * } as const;
 * const tree = createBehaviorTree(data, { conditions: { canSeeTarget }, actions: { chaseTarget } });
 * tree.tick();
 * ```
 *
 * 数据与运行时分离：数据（{@link BehaviorNodeData}）是编辑器阶段 2 要编辑 / 存档的产物，
 * 运行时（{@link BehaviorTree}）负责执行、维护断点状态并提供可视化快照。节点 id 在构建时
 * 确定（显式 `id`，否则按树内路径生成），`getSnapshot()` / `getRunningNodes()` 是给可视化层
 * 的只读接口。
 *
 * 完整 API、状态语义与阶段 2 预留见 `docs/BEHAVIOR_TREE.md`。
 */

import { createBlackboard, type Blackboard } from './Blackboard';

/**
 * 节点一次 tick 的执行状态。
 */
export enum BehaviorStatus
{
    /** 执行成功。 */
    Success = 'success',
    /** 执行失败。 */
    Failure = 'failure',
    /** 仍在执行；下一次 tick 从断点继续。 */
    Running = 'running',
}

/**
 * 节点类型标识（与数据里的 `type` 字段一致）。
 */
export type BehaviorNodeType = 'sequence' | 'selector' | 'parallel' | 'inverter' | 'repeater' | 'condition' | 'action';

/**
 * 一次 tick 传给 `condition` / `action` 回调的上下文。
 *
 * 回调只通过它读取 / 写入黑板，不直接依赖行为树内部状态，便于单测与复用。
 */
export interface BehaviorTickContext
{
    /** 当前行为树的共享黑板。 */
    readonly blackboard: Blackboard;
    /** 正在执行回调的节点（运行时只读视图）。 */
    readonly node: BehaviorNode;
    /** 本次 tick 的序号，从 0 开始；同一棵树内单调递增。 */
    readonly tickIndex: number;
    /** 本次 tick 的时间步长（秒），由调用 `tick(deltaTime)` 的宿主提供。 */
    readonly deltaTime: number;
}

/**
 * 条件谓词：返回 `true` 表示成功，`false` 表示失败。
 */
export type BehaviorCondition = (context: BehaviorTickContext) => boolean;

/**
 * 行为回调：返回 {@link BehaviorStatus} 三态之一。
 */
export type BehaviorAction = (context: BehaviorTickContext) => BehaviorStatus;

/**
 * 所有节点数据共有的可选字段。
 */
export interface BehaviorNodeBaseData
{
    /**
     * 稳定节点 id（编辑器选中、存档、日志定位都用它）。
     *
     * 缺省时按树内路径生成：根为 `root`，组合节点的第 i 个子节点为 `<父 id>.<i>`，
     * 单子节点装饰器的子节点为 `<父 id>.child`。显式 id 必须非空且全树唯一。
     */
    readonly id?: string;
    /** 显示名；只用于编辑器 / 调试展示，不参与执行。 */
    readonly name?: string;
}

/**
 * 多子节点组合节点的公共数据。
 */
export interface BehaviorCompositeNodeData extends BehaviorNodeBaseData
{
    /** 子节点列表，至少 1 个。 */
    readonly children: readonly BehaviorNodeData[];
}

/**
 * 顺序节点：按顺序 tick 子节点；任一失败立即失败，全部成功才算成功。
 */
export interface SequenceNodeData extends BehaviorCompositeNodeData
{
    readonly type: 'sequence';
}

/**
 * 选择节点：按顺序 tick 子节点；任一成功立即成功（短路），全部失败才算失败。
 */
export interface SelectorNodeData extends BehaviorCompositeNodeData
{
    readonly type: 'selector';
}

/**
 * 并行节点：同一轮里依次 tick 尚未完成的子节点，按阈值决定结果。
 *
 * - `successThreshold`：需要成功的子节点数，缺省为 `children.length`（全部成功）；
 * - `failureThreshold`：允许失败的子节点数（达到即失败），缺省为 `1`（任一失败即失败）。
 *
 * 两者需满足 `successThreshold + failureThreshold <= children.length + 1`，否则会出现
 * 「所有子节点都有终态、却既不满足成功也不满足失败」的空洞组合，构建时直接报错。
 * 常见的两种策略：
 *
 * - 全部成功（默认）：`successThreshold = n`、`failureThreshold = 1`；
 * - 任一成功：`successThreshold = 1`、`failureThreshold = n`。
 */
export interface ParallelNodeData extends BehaviorCompositeNodeData
{
    readonly type: 'parallel';
    /** 需要成功的子节点数；缺省 `children.length`。 */
    readonly successThreshold?: number;
    /** 允许失败的子节点数（达到即失败）；缺省 `1`。 */
    readonly failureThreshold?: number;
}

/**
 * 单子节点装饰节点的公共数据。
 */
export interface BehaviorSingleChildNodeData extends BehaviorNodeBaseData
{
    /** 唯一子节点。 */
    readonly child: BehaviorNodeData;
}

/**
 * 取反节点：子节点成功则失败、失败则成功；`Running` 原样透传。
 */
export interface InverterNodeData extends BehaviorSingleChildNodeData
{
    readonly type: 'inverter';
}

/**
 * 重复节点：把子节点重复执行 `times` 次。
 *
 * - `times` 缺省 `1`（等价于直接透传子节点结果）；
 * - `times = -1` 表示永远重复（每次子节点成功后返回 `Running`，下一次 tick 继续）；
 * - 子节点任一失败立即失败；重复过程中返回 `Running`，不会在同一 tick 内空转。
 */
export interface RepeaterNodeData extends BehaviorSingleChildNodeData
{
    readonly type: 'repeater';
    /** 重复次数：正整数，或 `-1` 表示永远重复；缺省 `1`。 */
    readonly times?: number;
}

/**
 * 条件节点数据：通过名字引用 {@link BehaviorTreeOptions.conditions} 里的谓词。
 */
export interface ConditionNodeData extends BehaviorNodeBaseData
{
    readonly type: 'condition';
    /**
     * 条件回调，二选一：
     *
     * - 字符串：到 `options.conditions` 里按名查找（JSON 声明只能用它）；
     * - 函数：直接内联（代码构建时方便，但不可 JSON 序列化）。
     */
    readonly condition: string | BehaviorCondition;
}

/**
 * 行为节点数据：通过名字引用 {@link BehaviorTreeOptions.actions} 里的回调。
 */
export interface ActionNodeData extends BehaviorNodeBaseData
{
    readonly type: 'action';
    /**
     * 行为回调，二选一：
     *
     * - 字符串：到 `options.actions` 里按名查找（JSON 声明只能用它）；
     * - 函数：直接内联（代码构建时方便，但不可 JSON 序列化）。
     */
    readonly action: string | BehaviorAction;
}

/**
 * 行为树的数据声明（JSON 可序列化；`condition` / `action` 用函数时除外）。
 *
 * 未识别的额外字段会被忽略，便于编辑器附加展示信息而不破坏运行时。
 */
export type BehaviorNodeData =
    | SequenceNodeData
    | SelectorNodeData
    | ParallelNodeData
    | InverterNodeData
    | RepeaterNodeData
    | ConditionNodeData
    | ActionNodeData;

/**
 * 运行时节点视图（只读）。
 *
 * 由 {@link createBehaviorTree} 构建，随 `tick()` 更新；`data` 保留原始数据声明。
 */
export interface BehaviorNode
{
    /** 稳定 id（显式 id 或按树内路径生成）。 */
    readonly id: string;
    /** 显示名（`data.name`）。 */
    readonly name: string | undefined;
    /** 节点类型。 */
    readonly type: BehaviorNodeType;
    /** 原始数据声明。 */
    readonly data: BehaviorNodeData;
    /** 父节点；根节点为 `undefined`。 */
    readonly parent: BehaviorNode | undefined;
    /** 子节点（组合 / 装饰节点有，叶子为空数组）。 */
    readonly children: readonly BehaviorNode[];
    /** 最近一次 tick 的状态；从未 tick 过为 `undefined`。 */
    readonly status: BehaviorStatus | undefined;
    /** 最近一次 tick 是否被访问（父节点短路时，未访问的兄弟节点为 `false`）。 */
    readonly active: boolean;
}

/**
 * 编辑器可视化用的节点快照（扁平、先序遍历）。
 */
export interface BehaviorNodeSnapshot
{
    /** 节点 id。 */
    readonly id: string;
    /** 显示名。 */
    readonly name: string | undefined;
    /** 节点类型。 */
    readonly type: BehaviorNodeType;
    /** 相对根节点的深度（根为 0）。 */
    readonly depth: number;
    /** 最近一次 tick 的状态。 */
    readonly status: BehaviorStatus | undefined;
    /** 最近一次 tick 是否被访问。 */
    readonly active: boolean;
}

/**
 * 整棵树的只读快照。
 */
export interface BehaviorTreeSnapshot
{
    /** 累计 tick 次数（`reset()` 归零）。 */
    readonly tickCount: number;
    /** 根节点最近一次 tick 的状态。 */
    readonly rootStatus: BehaviorStatus | undefined;
    /** 先序遍历的节点快照。 */
    readonly nodes: readonly BehaviorNodeSnapshot[];
}

/**
 * 创建行为树时的选项。
 */
export interface BehaviorTreeOptions
{
    /** 共享黑板；缺省时自动创建一个空黑板。 */
    readonly blackboard?: Blackboard;
    /** 条件表：`condition` 字段用字符串时按名查找。 */
    readonly conditions?: Readonly<Record<string, BehaviorCondition>>;
    /** 行为表：`action` 字段用字符串时按名查找。 */
    readonly actions?: Readonly<Record<string, BehaviorAction>>;
}

/**
 * 行为树运行时接口。
 *
 * 所有时间推进都由宿主显式调用 `tick(deltaTime)` 驱动，不依赖引擎时钟 / `requestAnimationFrame`，
 * 因此可以在 Node 单测里按固定步长逐帧推进。
 */
export interface BehaviorTree
{
    /** 根节点。 */
    readonly root: BehaviorNode;
    /** 共享黑板。 */
    readonly blackboard: Blackboard;
    /** 累计 tick 次数（`reset()` 归零）。 */
    readonly tickCount: number;

    /**
     * 执行一次 tick。
     *
     * @param deltaTime 本次 tick 的时间步长（秒），缺省 `0`；必须是非负有限数
     * @returns 根节点本次的状态
     */
    tick(deltaTime?: number): BehaviorStatus;

    /**
     * 回到「从未 tick 过」的状态：清空全部节点状态与游标，`tickCount` 归零。
     *
     * **不清空黑板**——黑板是跨树 / 跨 reset 的共享数据，需要清空请显式调用
     * `tree.blackboard.clear()`。
     */
    reset(): void;

    /**
     * 按 id 查找节点。
     *
     * @param id 节点 id（显式 id 或自动生成的路径 id）
     * @returns 节点视图；不存在返回 `undefined`
     */
    getNode(id: string): BehaviorNode | undefined;

    /**
     * 最近一次 tick 中状态为 `Running` 的全部节点（先序）。
     *
     * 注意：父节点短路后，上一轮遗留的 `Running` 兄弟节点也可能出现在这里；
     * 需要「本次真正执行过的节点」请用 `getSnapshot()` 里的 `active` 字段。
     *
     * @returns 节点视图数组（新数组）
     */
    getRunningNodes(): readonly BehaviorNode[];

    /**
     * 取整棵树的只读快照（先序、带深度），供编辑器 / 调试面板绘制。
     *
     * @returns 快照对象
     */
    getSnapshot(): BehaviorTreeSnapshot;
}

/**
 * 非导出的运行时节点：内部状态可写，对外只暴露 {@link BehaviorNode} 视图。
 */
interface NodeRuntime
{
    readonly id: string;
    readonly name: string | undefined;
    readonly type: BehaviorNodeType;
    readonly data: BehaviorNodeData;
    readonly parent: NodeRuntime | undefined;
    readonly children: NodeRuntime[];
    condition: BehaviorCondition | undefined;
    action: BehaviorAction | undefined;
    successThreshold: number;
    failureThreshold: number;
    repeatTimes: number;
    status: BehaviorStatus | undefined;
    active: boolean;
    /** `sequence` 的断点游标（`selector` 每轮从 0 重新评估，不用它）。 */
    childIndex: number;
    /** `repeater` 已完成的迭代次数。 */
    repeatCount: number;
    /** `parallel` 每个子节点的终态；`undefined` 表示尚未完成。 */
    parallelResults: Array<BehaviorStatus | undefined>;
    facade: BehaviorNode | undefined;
}

/**
 * 构建期的共享状态。
 */
interface BuildState
{
    readonly nodesById: Map<string, NodeRuntime>;
    readonly conditions: Readonly<Record<string, BehaviorCondition>> | undefined;
    readonly actions: Readonly<Record<string, BehaviorAction>> | undefined;
}

/**
 * 一次 tick 的共享状态。
 */
interface TickState
{
    readonly blackboard: Blackboard;
    readonly tickIndex: number;
    readonly deltaTime: number;
}

/**
 * 抛出一条统一的「行为树数据非法」错误。
 *
 * @param message 具体原因（带节点路径）
 */
function fail(message: string): never
{
    throw new Error(`行为树数据非法：${message}`);
}

/**
 * 判断一个值是否为普通对象（排除数组与 `null`）。
 *
 * @param value 待判断值
 * @returns 是普通对象返回 `true`
 */
function isRecord(value: unknown): value is Record<string, unknown>
{
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 把未知值断言为普通对象。
 *
 * @param value 待断言值
 * @param path 节点路径（错误信息用）
 * @returns 普通对象
 */
function requireRecord(value: unknown, path: string): Record<string, unknown>
{
    if (!isRecord(value)) fail(`${path} 必须是对象`);

    return value;
}

/**
 * 判断字符串是否为合法节点类型。
 *
 * @param value 待判断值
 * @returns 是节点类型返回 `true`
 */
function isBehaviorNodeType(value: unknown): value is BehaviorNodeType
{
    switch (value)
    {
        case 'sequence':
        case 'selector':
        case 'parallel':
        case 'inverter':
        case 'repeater':
        case 'condition':
        case 'action':
            return true;
        default:
            return false;
    }
}

/**
 * 判断一个值是否为合法的执行状态。
 *
 * @param value 待判断值
 * @returns 是 {@link BehaviorStatus} 返回 `true`
 */
function isBehaviorStatus(value: unknown): value is BehaviorStatus
{
    return value === BehaviorStatus.Success || value === BehaviorStatus.Failure || value === BehaviorStatus.Running;
}

/**
 * 读取并校验节点类型。
 *
 * @param value 数据里的 `type`
 * @param path 节点路径
 * @returns 合法节点类型
 */
function readNodeType(value: unknown, path: string): BehaviorNodeType
{
    if (!isBehaviorNodeType(value))
    {
        fail(`${path}.type 必须是 sequence / selector / parallel / inverter / repeater / condition / action，收到 ${JSON.stringify(value)}`);
    }

    return value;
}

/**
 * 读取并校验节点 id。
 *
 * @param value 数据里的 `id`
 * @param suggestedId 缺省 id（按树内路径生成）
 * @param path 节点路径
 * @returns 非空 id
 */
function readNodeId(value: unknown, suggestedId: string, path: string): string
{
    if (value === undefined) return suggestedId;
    if (typeof value !== 'string' || value.trim() === '')
    {
        fail(`${path}.id 必须是非空字符串`);
    }

    return value;
}

/**
 * 读取并校验显示名。
 *
 * @param value 数据里的 `name`
 * @param path 节点路径
 * @returns 显示名或 `undefined`
 */
function readNodeName(value: unknown, path: string): string | undefined
{
    if (value === undefined) return undefined;
    if (typeof value !== 'string')
    {
        fail(`${path}.name 必须是字符串`);
    }

    return value;
}

/**
 * 读取并校验子节点列表。
 *
 * @param record 节点数据
 * @param path 节点路径
 * @returns 非空子节点数组
 */
function readChildren(record: Record<string, unknown>, path: string): readonly unknown[]
{
    if (!Array.isArray(record.children))
    {
        fail(`${path}.children 必须是数组`);
    }
    if (record.children.length === 0)
    {
        fail(`${path}.children 至少需要 1 个子节点`);
    }

    return record.children;
}

/**
 * 读取并校验单子节点。
 *
 * @param record 节点数据
 * @param path 节点路径
 * @returns 子节点数据
 */
function readChild(record: Record<string, unknown>, path: string): unknown
{
    if (record.child === undefined)
    {
        fail(`${path}.child 不能为空`);
    }

    return requireRecord(record.child, `${path}.child`);
}

/**
 * 读取并校验并行阈值。
 *
 * @param value 数据里的阈值
 * @param defaultValue 缺省值
 * @param max 允许的最大值（子节点数）
 * @param path 字段路径
 * @returns 合法阈值
 */
function readThreshold(value: unknown, defaultValue: number, max: number, path: string): number
{
    if (value === undefined) return defaultValue;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max)
    {
        fail(`${path} 必须是 1..${max} 之间的整数`);
    }

    return value;
}

/**
 * 读取并校验重复次数。
 *
 * @param value 数据里的 `times`
 * @param path 字段路径
 * @returns 正整数或 `-1`（永远重复）
 */
function readRepeatTimes(value: unknown, path: string): number
{
    if (value === undefined) return 1;
    if (value === -1) return -1;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1)
    {
        fail(`${path}.times 必须是正整数或 -1（永远重复）`);
    }

    return value;
}

/**
 * 解析条件回调：字符串查注册表，函数直接内联。
 *
 * @param value 数据里的 `condition`
 * @param path 字段路径
 * @param registry 条件注册表
 * @returns 条件回调
 */
function resolveCondition(
    value: unknown,
    path: string,
    registry: Readonly<Record<string, BehaviorCondition>> | undefined,
): BehaviorCondition
{
    if (typeof value === 'function') return value as BehaviorCondition;
    if (typeof value === 'string' && value.trim() !== '')
    {
        const handler = registry?.[value];

        if (typeof handler === 'function') return handler;

        const names = registry ? (Object.keys(registry).sort().join('、') || '（空）') : '（未提供条件表）';

        fail(`${path}.condition 引用了未注册的条件 "${value}"；已注册：${names}`);
    }

    fail(`${path}.condition 必须是非空字符串（引用条件表）或函数`);
}

/**
 * 解析行为回调：字符串查注册表，函数直接内联。
 *
 * @param value 数据里的 `action`
 * @param path 字段路径
 * @param registry 行为注册表
 * @returns 行为回调
 */
function resolveAction(
    value: unknown,
    path: string,
    registry: Readonly<Record<string, BehaviorAction>> | undefined,
): BehaviorAction
{
    if (typeof value === 'function') return value as BehaviorAction;
    if (typeof value === 'string' && value.trim() !== '')
    {
        const handler = registry?.[value];

        if (typeof handler === 'function') return handler;

        const names = registry ? (Object.keys(registry).sort().join('、') || '（空）') : '（未提供行为表）';

        fail(`${path}.action 引用了未注册的行为 "${value}"；已注册：${names}`);
    }

    fail(`${path}.action 必须是非空字符串（引用行为表）或函数`);
}

/**
 * 递归构建运行时节点（同时做结构校验与 id 唯一性校验）。
 *
 * @param raw 原始节点数据
 * @param parent 父节点
 * @param path 节点路径（错误信息用）
 * @param suggestedId 缺省 id
 * @param state 构建期共享状态
 * @returns 运行时节点
 */
function buildNode(
    raw: unknown,
    parent: NodeRuntime | undefined,
    path: string,
    suggestedId: string,
    state: BuildState,
): NodeRuntime
{
    const record = requireRecord(raw, path);
    const type = readNodeType(record.type, path);
    const id = readNodeId(record.id, suggestedId, path);

    if (state.nodesById.has(id))
    {
        fail(`节点 id 重复："${id}"（${path}）`);
    }

    const runtime: NodeRuntime = {
        id,
        name: readNodeName(record.name, path),
        type,
        data: record as unknown as BehaviorNodeData,
        parent,
        children: [],
        condition: undefined,
        action: undefined,
        successThreshold: 0,
        failureThreshold: 0,
        repeatTimes: 0,
        status: undefined,
        active: false,
        childIndex: 0,
        repeatCount: 0,
        parallelResults: [],
        facade: undefined,
    };

    state.nodesById.set(id, runtime);

    switch (type)
    {
        case 'sequence':
        case 'selector':
        {
            const children = readChildren(record, path);

            children.forEach((child, index) =>
            {
                runtime.children.push(buildNode(child, runtime, `${path}.children[${index}]`, `${id}.${index}`, state));
            });
            break;
        }
        case 'parallel':
        {
            const children = readChildren(record, path);

            runtime.successThreshold = readThreshold(record.successThreshold, children.length, children.length, `${path}.successThreshold`);
            runtime.failureThreshold = readThreshold(record.failureThreshold, 1, children.length, `${path}.failureThreshold`);

            if (runtime.successThreshold + runtime.failureThreshold > children.length + 1)
            {
                fail(`${path} 的 successThreshold(${runtime.successThreshold}) + failureThreshold(${runtime.failureThreshold}) 不能大于 children.length + 1(${children.length + 1})，否则会出现无法判定的终态组合`);
            }

            runtime.parallelResults = children.map(() => undefined);
            children.forEach((child, index) =>
            {
                runtime.children.push(buildNode(child, runtime, `${path}.children[${index}]`, `${id}.${index}`, state));
            });
            break;
        }
        case 'inverter':
        case 'repeater':
        {
            const child = readChild(record, path);

            if (type === 'repeater')
            {
                runtime.repeatTimes = readRepeatTimes(record.times, path);
            }

            runtime.children.push(buildNode(child, runtime, `${path}.child`, `${id}.child`, state));
            break;
        }
        case 'condition':
            runtime.condition = resolveCondition(record.condition, path, state.conditions);
            break;
        case 'action':
            runtime.action = resolveAction(record.action, path, state.actions);
            break;
    }

    return runtime;
}

/**
 * 取得节点的只读视图（按需创建并缓存，父子引用保持稳定）。
 *
 * @param runtime 运行时节点
 * @returns 只读视图
 */
function getFacade(runtime: NodeRuntime): BehaviorNode
{
    if (runtime.facade) return runtime.facade;

    const children = runtime.children.map((child) => getFacade(child));
    const facade: BehaviorNode = {
        get id()
        {
            return runtime.id;
        },
        get name()
        {
            return runtime.name;
        },
        get type()
        {
            return runtime.type;
        },
        get data()
        {
            return runtime.data;
        },
        get parent()
        {
            return runtime.parent ? getFacade(runtime.parent) : undefined;
        },
        children,
        get status()
        {
            return runtime.status;
        },
        get active()
        {
            return runtime.active;
        },
    };

    runtime.facade = facade;

    return facade;
}

/**
 * 组装一次回调所需的上下文。
 *
 * @param runtime 正在执行的节点
 * @param state 本次 tick 的共享状态
 * @returns tick 上下文
 */
function createTickContext(runtime: NodeRuntime, state: TickState): BehaviorTickContext
{
    return {
        blackboard: state.blackboard,
        node: getFacade(runtime),
        tickIndex: state.tickIndex,
        deltaTime: state.deltaTime,
    };
}

/**
 * 顺序节点 tick。
 *
 * @param runtime 节点
 * @param state tick 共享状态
 * @returns 执行状态
 */
function tickSequence(runtime: NodeRuntime, state: TickState): BehaviorStatus
{
    while (runtime.childIndex < runtime.children.length)
    {
        const childStatus = tickNode(runtime.children[runtime.childIndex], state);

        if (childStatus === BehaviorStatus.Running) return BehaviorStatus.Running;
        if (childStatus === BehaviorStatus.Failure)
        {
            runtime.childIndex = 0;

            return BehaviorStatus.Failure;
        }

        runtime.childIndex += 1;
    }

    runtime.childIndex = 0;

    return BehaviorStatus.Success;
}

/**
 * 选择节点 tick。
 *
 * 选择节点是**响应式**的：每次 tick 都从第一个子节点重新评估，这样高优先级的条件 / 分支
 * 才能在低优先级分支处于 `Running` 时把它打断（典型场景：巡逻中重新发现目标）。
 * 被跳过的 `Running` 子节点自身仍保留内部进度，下一次被 tick 到时从断点继续。
 *
 * @param runtime 节点
 * @param state tick 共享状态
 * @returns 执行状态
 */
function tickSelector(runtime: NodeRuntime, state: TickState): BehaviorStatus
{
    for (let index = 0; index < runtime.children.length; index++)
    {
        const childStatus = tickNode(runtime.children[index], state);

        if (childStatus === BehaviorStatus.Running) return BehaviorStatus.Running;
        if (childStatus === BehaviorStatus.Success) return BehaviorStatus.Success;
    }

    return BehaviorStatus.Failure;
}

/**
 * 清空并行节点本轮的子节点终态记录。
 *
 * @param runtime 并行节点
 */
function finishParallel(runtime: NodeRuntime): void
{
    for (let i = 0; i < runtime.parallelResults.length; i++)
    {
        runtime.parallelResults[i] = undefined;
    }
}

/**
 * 并行节点 tick。
 *
 * @param runtime 节点
 * @param state tick 共享状态
 * @returns 执行状态
 */
function tickParallel(runtime: NodeRuntime, state: TickState): BehaviorStatus
{
    let successCount = 0;
    let failureCount = 0;

    for (const result of runtime.parallelResults)
    {
        if (result === BehaviorStatus.Success) successCount += 1;
        else if (result === BehaviorStatus.Failure) failureCount += 1;
    }

    for (let i = 0; i < runtime.children.length; i++)
    {
        if (runtime.parallelResults[i] !== undefined) continue;

        const childStatus = tickNode(runtime.children[i], state);

        if (childStatus === BehaviorStatus.Running) continue;

        runtime.parallelResults[i] = childStatus;

        if (childStatus === BehaviorStatus.Success) successCount += 1;
        else failureCount += 1;

        if (failureCount >= runtime.failureThreshold)
        {
            finishParallel(runtime);

            return BehaviorStatus.Failure;
        }
        if (successCount >= runtime.successThreshold)
        {
            finishParallel(runtime);

            return BehaviorStatus.Success;
        }
    }

    if (successCount + failureCount === runtime.children.length)
    {
        finishParallel(runtime);

        return BehaviorStatus.Failure;
    }

    return BehaviorStatus.Running;
}

/**
 * 取反节点 tick。
 *
 * @param runtime 节点
 * @param state tick 共享状态
 * @returns 执行状态
 */
function tickInverter(runtime: NodeRuntime, state: TickState): BehaviorStatus
{
    const childStatus = tickNode(runtime.children[0], state);

    if (childStatus === BehaviorStatus.Running) return BehaviorStatus.Running;

    return childStatus === BehaviorStatus.Success ? BehaviorStatus.Failure : BehaviorStatus.Success;
}

/**
 * 重复节点 tick。
 *
 * @param runtime 节点
 * @param state tick 共享状态
 * @returns 执行状态
 */
function tickRepeater(runtime: NodeRuntime, state: TickState): BehaviorStatus
{
    const childStatus = tickNode(runtime.children[0], state);

    if (childStatus === BehaviorStatus.Failure)
    {
        runtime.repeatCount = 0;

        return BehaviorStatus.Failure;
    }
    if (childStatus === BehaviorStatus.Running) return BehaviorStatus.Running;

    runtime.repeatCount += 1;

    if (runtime.repeatTimes === -1) return BehaviorStatus.Running;
    if (runtime.repeatCount >= runtime.repeatTimes)
    {
        runtime.repeatCount = 0;

        return BehaviorStatus.Success;
    }

    return BehaviorStatus.Running;
}

/**
 * 条件节点 tick。
 *
 * @param runtime 节点
 * @param state tick 共享状态
 * @returns 执行状态
 */
function tickCondition(runtime: NodeRuntime, state: TickState): BehaviorStatus
{
    const condition = runtime.condition;

    if (!condition) throw new Error(`行为树节点 ${runtime.id} 缺少 condition 回调`);

    const passed = condition(createTickContext(runtime, state));

    if (typeof passed !== 'boolean') throw new TypeError(`行为树节点 ${runtime.id} 的 condition 返回值必须是 boolean`);

    return passed ? BehaviorStatus.Success : BehaviorStatus.Failure;
}

/**
 * 行为节点 tick。
 *
 * @param runtime 节点
 * @param state tick 共享状态
 * @returns 执行状态
 */
function tickAction(runtime: NodeRuntime, state: TickState): BehaviorStatus
{
    const action = runtime.action;

    if (!action) throw new Error(`行为树节点 ${runtime.id} 缺少 action 回调`);

    const result = action(createTickContext(runtime, state));

    if (!isBehaviorStatus(result)) throw new TypeError(`行为树节点 ${runtime.id} 的 action 返回值必须是 BehaviorStatus`);

    return result;
}

/**
 * 递归 tick 一个节点并记录状态。
 *
 * @param runtime 节点
 * @param state tick 共享状态
 * @returns 执行状态
 */
function tickNode(runtime: NodeRuntime, state: TickState): BehaviorStatus
{
    runtime.active = true;

    let status: BehaviorStatus;

    switch (runtime.type)
    {
        case 'sequence':
            status = tickSequence(runtime, state);
            break;
        case 'selector':
            status = tickSelector(runtime, state);
            break;
        case 'parallel':
            status = tickParallel(runtime, state);
            break;
        case 'inverter':
            status = tickInverter(runtime, state);
            break;
        case 'repeater':
            status = tickRepeater(runtime, state);
            break;
        case 'condition':
            status = tickCondition(runtime, state);
            break;
        case 'action':
            status = tickAction(runtime, state);
            break;
        default:
            throw new Error(`行为树节点 ${runtime.id} 的类型非法：${String(runtime.type)}`);
    }

    runtime.status = status;

    return status;
}

/**
 * 递归清空节点状态与游标。
 *
 * @param runtime 节点
 */
function resetNode(runtime: NodeRuntime): void
{
    runtime.status = undefined;
    runtime.active = false;
    runtime.childIndex = 0;
    runtime.repeatCount = 0;
    finishParallel(runtime);

    for (const child of runtime.children)
    {
        resetNode(child);
    }
}

/**
 * 递归标记节点为「本轮未访问」。
 *
 * @param runtime 节点
 */
function clearActive(runtime: NodeRuntime): void
{
    runtime.active = false;

    for (const child of runtime.children)
    {
        clearActive(child);
    }
}

/**
 * 递归收集 `Running` 节点。
 *
 * @param runtime 节点
 * @param out 收集器
 */
function collectRunning(runtime: NodeRuntime, out: BehaviorNode[]): void
{
    if (runtime.status === BehaviorStatus.Running) out.push(getFacade(runtime));

    for (const child of runtime.children)
    {
        collectRunning(child, out);
    }
}

/**
 * 递归收集节点快照（先序）。
 *
 * @param runtime 节点
 * @param depth 当前深度
 * @param out 收集器
 */
function collectSnapshot(runtime: NodeRuntime, depth: number, out: BehaviorNodeSnapshot[]): void
{
    out.push({
        id: runtime.id,
        name: runtime.name,
        type: runtime.type,
        depth,
        status: runtime.status,
        active: runtime.active,
    });

    for (const child of runtime.children)
    {
        collectSnapshot(child, depth + 1, out);
    }
}

/**
 * 从数据声明创建行为树，并完成结构校验。
 *
 * @param data 行为树数据（可来自 JSON.parse）
 * @param options 黑板与 `condition` / `action` 注册表
 * @returns 行为树运行时
 * @throws {Error} 节点结构非法、`id` 重复、`condition` / `action` 未注册、阈值非法时抛出，
 * 错误信息带节点路径
 *
 * @example
 * ```ts
 * const tree = createBehaviorTree(JSON.parse(json), {
 *     conditions: { canSeeTarget: ({ blackboard }) => blackboard.get('canSeeTarget') === true },
 *     actions: { patrol: () => BehaviorStatus.Running },
 * });
 * tree.tick(1 / 60);
 * ```
 */
export function createBehaviorTree(data: BehaviorNodeData, options: BehaviorTreeOptions = {}): BehaviorTree
{
    const blackboard = options.blackboard ?? createBlackboard();
    const buildState: BuildState = {
        nodesById: new Map<string, NodeRuntime>(),
        conditions: options.conditions,
        actions: options.actions,
    };
    const rootRuntime = buildNode(data, undefined, 'root', 'root', buildState);

    let tickCount = 0;
    let ticking = false;

    const tree: BehaviorTree = {
        get root()
        {
            return getFacade(rootRuntime);
        },
        blackboard,
        get tickCount()
        {
            return tickCount;
        },
        tick(deltaTime = 0): BehaviorStatus
        {
            if (ticking) throw new Error('行为树不可重入：tick() 执行期间不能再次 tick()');
            if (typeof deltaTime !== 'number' || !Number.isFinite(deltaTime) || deltaTime < 0)
            {
                throw new RangeError(`行为树 tick 的 deltaTime 必须是非负有限数，收到 ${String(deltaTime)}`);
            }

            ticking = true;
            try
            {
                clearActive(rootRuntime);

                const status = tickNode(rootRuntime, {
                    blackboard,
                    tickIndex: tickCount,
                    deltaTime,
                });

                tickCount += 1;

                return status;
            }
            finally
            {
                ticking = false;
            }
        },
        reset(): void
        {
            resetNode(rootRuntime);
            tickCount = 0;
        },
        getNode(id: string): BehaviorNode | undefined
        {
            const runtime = buildState.nodesById.get(id);

            return runtime ? getFacade(runtime) : undefined;
        },
        getRunningNodes(): readonly BehaviorNode[]
        {
            const nodes: BehaviorNode[] = [];

            collectRunning(rootRuntime, nodes);

            return nodes;
        },
        getSnapshot(): BehaviorTreeSnapshot
        {
            const nodes: BehaviorNodeSnapshot[] = [];

            collectSnapshot(rootRuntime, 0, nodes);

            return {
                tickCount,
                rootStatus: rootRuntime.status,
                nodes,
            };
        },
    };

    return tree;
}
