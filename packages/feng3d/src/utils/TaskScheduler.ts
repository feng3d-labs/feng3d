/**
 * 分帧多任务调度（issue #57 阶段 1）。
 *
 * 定位：引擎侧通用工具。把「可以切成多步」的工作摊到多帧里做，避免一帧内长时间阻塞
 * （典型场景：批量创建对象、批量加载 / 解析资源）。
 *
 * 方案边界（**有意为之**）：
 * - **主线程分帧**，不用 Web Worker、不引入 async / await——任务始终在引擎主线程上跑，
 *   只是「一帧只做预算内的那么多步」；
 * - 调度精度由每帧预算决定，不保证本帧一定推进某个具体任务（见下面的「预算语义」）。
 *
 * ## 两种任务形态
 * - `kind: 'frame'`：**整帧任务**，轮到它时一次性执行完毕，不可中断。
 *   适合很短、无法切分的工作（例如「实例化一个对象」）。
 * - `kind: 'step'` / `kind: 'generator'`：**分帧任务**，每次推进算一步：
 *   - `step` 回调每步被调用一次，返回 `true` 表示完成；
 *   - `generator` 每次推进等价于一次 `next()`，迭代器 `done === true` 即完成
 *     （`yield` N 次的生成器会多一次收尾推进，见 {@link GeneratorTask}）。
 *   预算耗尽时任务停在当前步，下一帧从下一步继续。
 *
 * ## 预算语义
 * - `timeBudget`（毫秒）与 `stepBudget`（步）**每帧重置**；
 * - `<= 0` 视为**该维度不限制**（两个都 `<= 0` 时，本帧会把能推进的任务全部跑完）；
 * - **每帧至少推进 1 步**：即使预算为 0 或极其紧张，也不会一步都不做——
 *   避免「预算配小了任务永远不前进」的死锁；
 * - 预算只统计调度器推进任务的耗时，不含渲染 / 物理等帧内其它工作。
 *
 * ## 与引擎的连接
 * `View` 的每帧更新（`View.ts` 的 `updateView`）会驱动引擎全局调度器
 * （{@link getTaskScheduler}），因此注册到全局调度器的任务随 `viewLogic.submit`
 * 逐帧推进，无需自己再挂 `ticker`。需要独立预算时用 {@link createTaskScheduler}
 * 自建一个调度器，自己决定何时调用它的 `update()`。
 *
 * 文档：docs/TASK_SCHEDULER.md（预算语义、限制与 issue #57 的剩余项）。
 */

/** 默认每帧时间预算（毫秒）。按 60 FPS 的一帧 16.7ms 折半，给渲染留余量 */
const DEFAULT_TIME_BUDGET = 8;

/** 默认每帧步数预算（步） */
const DEFAULT_STEP_BUDGET = 8;

/**
 * 任务状态。
 *
 * `pending`（待开始）→ `running`（已开始，跨帧推进中）→ `done` / `failed`；
 * `canceled` 由 {@link TaskHandle.cancel} 触发，可从 `pending` / `running` 直接进入。
 */
export type TaskState = 'pending' | 'running' | 'done' | 'failed' | 'canceled';

/**
 * 任务公共配置（三种任务形态共享）。
 */
interface TaskCommon
{
    /** 任务名（调试 / 展示用；缺省为 `task-<注册序号>`） */
    readonly name?: string;

    /**
     * 优先级：**数值越大越先执行**；同优先级按注册顺序（先注册先执行）。默认 0。
     *
     * 高优先级任务在预算耗尽时可能「吃掉」整帧预算，低优先级任务顺延到后续帧。
     */
    readonly priority?: number;

    /**
     * 总步数（用于进度计算）：进度 = 已完成步数 / 总步数，结果夹在 0..1。
     *
     * 不填时进度退化为「未完成 0 / 已完成 1」（`generator` / `step` 任务事先往往不知道总步数）。
     * `<= 0` 与非整数按「不填」处理。
     */
    readonly totalSteps?: number;
}

/**
 * 分步任务回调的上下文。
 */
export interface TaskStepContext
{
    /** 当前任务句柄（可用来读进度、取消自己） */
    readonly handle: TaskHandle;

    /** 本次是第几步（从 0 开始） */
    readonly step: number;
}

/**
 * 整帧任务：轮到它时**一次性执行完毕**，不可中断。
 *
 * 只适合「很短且无法切分」的工作；耗时较长的工作请改用分步任务，否则本帧预算会被它一次性击穿。
 */
export interface FrameTask extends TaskCommon
{
    readonly kind: 'frame';

    /** 任务体（只在开始的那一帧被调用一次） */
    readonly run: () => void;
}

/**
 * 分步任务：每步调用一次 `step`，返回 `true` 表示任务完成。
 */
export interface StepTask extends TaskCommon
{
    readonly kind: 'step';

    /**
     * 推进一步。
     *
     * @param context 步上下文（步序号从 0 开始）
     * @returns 返回 `true` 表示任务已完成；其余情况（`false` / `undefined`）表示还要继续
     */
    readonly step: (context: TaskStepContext) => boolean | void;
}

/**
 * 生成器任务：每次推进等价于一次 `next()`，迭代器 `done === true` 即完成。
 *
 * 生成器在**第一步之前**才被创建（注册时不会执行任务体里的任何代码）。
 *
 * 注意 JS 生成器语义：一次 `yield` 算一步，而 `yield` 了 N 次的生成器要**第 N+1 次**
 * `next()` 才返回 `done`（那一次通常只是收尾、几乎不耗时，且不计入 `doneSteps`）。
 * 因此「N 步的生成器」会占用 N+1 次推进；若按 `stepBudget` 精打细算，请改用 {@link StepTask}。
 */
export interface GeneratorTask extends TaskCommon
{
    readonly kind: 'generator';

    /** 创建生成器（惰性调用，可安全地用到闭包状态） */
    readonly generator: () => Generator<unknown, void, unknown>;
}

/**
 * 可注册的任务定义（按 `kind` 区分三种形态）。
 */
export type TaskDefinition = FrameTask | StepTask | GeneratorTask;

/**
 * 任务句柄：注册后用于**查询进度 / 取消**任务。
 *
 * 句柄在任务结束后仍然有效（状态与进度保留），可以直接丢掉引用。
 */
export interface TaskHandle
{
    /** 任务名 */
    readonly name: string;

    /** 当前状态 */
    readonly state: TaskState;

    /** 进度（0..1）：有 `totalSteps` 时按步数算，否则只在完成时变成 1 */
    readonly progress: number;

    /** 已完成的步数 */
    readonly doneSteps: number;

    /** 总步数（注册时给了有效 `totalSteps` 才有值） */
    readonly totalSteps: number | undefined;

    /** 任务抛出的异常（仅 `state === 'failed'` 时有值） */
    readonly error: unknown;

    /**
     * 取消任务（从队列移除，不再推进）。
     *
     * @returns 是否真的取消了；任务已结束 / 已失败 / 已取消时返回 `false`
     */
    cancel(): boolean;
}

/**
 * 任务调度器：逐帧推进注册的任务。
 *
 * 用 {@link createTaskScheduler} 创建，或直接用引擎全局调度器 {@link getTaskScheduler}。
 */
export interface TaskScheduler
{
    /** 每帧时间预算（毫秒）；`<= 0` 表示不按时间限制。可随时修改，下一帧生效 */
    timeBudget: number;

    /** 每帧步数预算；`<= 0` 表示不按步数限制。可随时修改，下一帧生效 */
    stepBudget: number;

    /** 未结束任务数（`pending` + `running`） */
    readonly count: number;

    /** 上一帧实际推进的步数 */
    readonly lastFrameSteps: number;

    /** 上一帧推进任务的耗时（毫秒） */
    readonly lastFrameTime: number;

    /**
     * 注册任务。
     *
     * 注册顺序即同优先级的执行顺序；注册后任务从下一帧的 `update()` 开始参与调度。
     *
     * @param task 任务定义
     * @returns 任务句柄（查询进度 / 取消）
     */
    add(task: TaskDefinition): TaskHandle;

    /**
     * 推进一帧：在预算内按优先级从高到低推进任务，超出预算即让出。
     *
     * `View` 已经每帧调用引擎全局调度器的本方法；自建调度器时由调用方每帧调用一次。
     */
    update(): void;

    /** 取消所有未结束的任务 */
    cancelAll(): void;

    /** 当前未结束任务的句柄快照（按执行顺序） */
    getTasks(): readonly TaskHandle[];
}

/**
 * 调度器配置。
 */
export interface TaskSchedulerOptions
{
    /** 每帧时间预算（毫秒），默认 8；`<= 0` 表示不按时间限制 */
    readonly timeBudget?: number;

    /** 每帧步数预算，默认 8；`<= 0` 表示不按步数限制 */
    readonly stepBudget?: number;

    /** 时间源（毫秒），默认 `performance.now()` / `Date.now()`；单测可注入假时钟 */
    readonly now?: () => number;

    /**
     * 任务异常回调（任务抛错时调用一次）。
     *
     * 异常**不会**中断当帧其它任务：出错任务被标记为 `failed` 并从队列移除，
     * 异常对象保留在句柄的 `error` 上。不传时异常被静默吞掉（只体现在句柄状态上）。
     */
    readonly onError?: (error: unknown, handle: TaskHandle) => void;
}

/** 默认时间源：优先单调的 `performance.now()`，退化到 `Date.now()` */
function defaultNow(): number
{
    return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

/** 内部任务记录（可变状态，句柄通过 getter 只读暴露） */
interface TaskRecord
{
    readonly def: TaskDefinition;
    readonly name: string;
    readonly priority: number;
    /** 注册序号（同优先级按它排序） */
    readonly order: number;
    readonly totalSteps: number | undefined;
    readonly handle: TaskHandle;

    state: TaskState;
    doneSteps: number;
    error: unknown;
    iterator: Generator<unknown, void, unknown> | undefined;
}

/** 单次推进的结果（用于预算计数与状态迁移） */
type AdvanceResult = 'progress' | 'done' | 'failed';

/** 任务是否还需要调度 */
function isActive(record: TaskRecord): boolean
{
    return record.state === 'pending' || record.state === 'running';
}

/** 把 `totalSteps` 归一化为「有效正整数」或 `undefined` */
function normalizeTotalSteps(totalSteps: number | undefined): number | undefined
{
    if (totalSteps === undefined) return undefined;
    if (!Number.isFinite(totalSteps) || totalSteps < 1) return undefined;

    return Math.floor(totalSteps);
}

/** 计算进度（0..1） */
function progressOf(record: TaskRecord): number
{
    if (record.state === 'done') return 1;
    if (record.totalSteps === undefined) return 0;

    return Math.min(record.doneSteps / record.totalSteps, 1);
}

/**
 * 创建任务调度器。
 *
 * @param options 预算 / 时间源 / 异常回调（都可省略）
 * @returns 调度器实例
 */
export function createTaskScheduler(options: TaskSchedulerOptions = {}): TaskScheduler
{
    let timeBudget = options.timeBudget ?? DEFAULT_TIME_BUDGET;
    let stepBudget = options.stepBudget ?? DEFAULT_STEP_BUDGET;
    const clock = options.now ?? defaultNow;
    const onError = options.onError;

    /** 未结束任务（优先级降序、注册顺序升序） */
    const records: TaskRecord[] = [];
    let nextOrder = 0;
    let lastFrameSteps = 0;
    let lastFrameTime = 0;

    const scheduler: TaskScheduler = {
        get timeBudget() { return timeBudget; },
        set timeBudget(value: number) { timeBudget = value; },
        get stepBudget() { return stepBudget; },
        set stepBudget(value: number) { stepBudget = value; },
        get count() { return records.length; },
        get lastFrameSteps() { return lastFrameSteps; },
        get lastFrameTime() { return lastFrameTime; },
        add,
        update,
        cancelAll,
        getTasks,
    };

    return scheduler;

    /**
     * 注册任务（按优先级插入，同优先级保持注册顺序）。
     */
    function add(def: TaskDefinition): TaskHandle
    {
        const order = nextOrder++;
        // 先声明句柄、后装配记录：句柄的 getter 首次读取时才解析 record（与 View 工厂同一手法）
        let record: TaskRecord;

        const handle: TaskHandle = {
            get name() { return record.name; },
            get state() { return record.state; },
            get progress() { return progressOf(record); },
            get doneSteps() { return record.doneSteps; },
            get totalSteps() { return record.totalSteps; },
            get error() { return record.error; },
            cancel() { return cancelRecord(record); },
        };

        record = {
            def,
            name: def.name ?? `task-${order}`,
            priority: def.priority ?? 0,
            order,
            totalSteps: normalizeTotalSteps(def.totalSteps),
            handle,
            state: 'pending',
            doneSteps: 0,
            error: undefined,
            iterator: undefined,
        };

        // 高优先级在前；同优先级时新任务排在已有同优先级任务之后（order 递增）
        let index = records.length;
        for (let i = 0; i < records.length; i++)
        {
            if (records[i].priority < record.priority)
            {
                index = i;
                break;
            }
        }
        records.splice(index, 0, record);

        return handle;
    }

    /**
     * 推进一帧。
     */
    function update(): void
    {
        // 空队列直接返回：每帧路径上不读时钟、不分配快照数组
        if (records.length === 0)
        {
            lastFrameSteps = 0;
            lastFrameTime = 0;

            return;
        }

        const frameStart = clock();
        let steps = 0;
        let timeUsed = 0;

        // 帧初快照：本帧内新增的任务留到下一帧，避免边遍历边插入导致同一任务被重复推进
        const snapshot = records.slice();

        outer: for (let i = 0; i < snapshot.length; i++)
        {
            const record = snapshot[i];

            for (;;)
            {
                if (!isActive(record)) break;

                // 预算耗尽即让出本帧；`steps > 0` 保证每帧至少推进 1 步（防死锁）
                if (steps > 0 && isBudgetExhausted(steps, timeUsed)) break outer;

                const result = advance(record);

                steps++;
                timeUsed = clock() - frameStart;

                if (result === 'failed') break;

                if (result === 'done')
                {
                    record.state = 'done';
                    break;
                }
            }
        }

        // 结束的任务移出队列（句柄仍然保留状态与进度）
        for (let i = records.length - 1; i >= 0; i--)
        {
            if (!isActive(records[i])) records.splice(i, 1);
        }

        lastFrameSteps = steps;
        lastFrameTime = timeUsed;
    }

    /**
     * 预算是否已耗尽（`<= 0` 的维度视为不限制）。
     */
    function isBudgetExhausted(steps: number, timeUsed: number): boolean
    {
        if (stepBudget > 0 && steps >= stepBudget) return true;
        if (timeBudget > 0 && timeUsed >= timeBudget) return true;

        return false;
    }

    /**
     * 推进一步（成功时累计步数；抛错则标记失败并交给回调）。
     */
    function advance(record: TaskRecord): AdvanceResult
    {
        if (record.state === 'pending') record.state = 'running';

        try
        {
            if (record.def.kind === 'frame')
            {
                record.def.run();
                record.doneSteps++;

                return 'done';
            }

            if (record.def.kind === 'step')
            {
                const done = record.def.step({ handle: record.handle, step: record.doneSteps });
                record.doneSteps++;

                return done === true ? 'done' : 'progress';
            }

            let iterator = record.iterator;
            if (!iterator)
            {
                iterator = record.def.generator();
                record.iterator = iterator;
            }
            const result = iterator.next();
            // 生成器语义：一次 `yield` 算一步；返回 `done` 的那次 `next()` 只是收尾
            // （`yield` N 次的生成器要第 N+1 次 `next()` 才返回 `done`），不计入步数
            if (result.done === true) return 'done';

            record.doneSteps++;

            return 'progress';
        }
        catch (error)
        {
            record.state = 'failed';
            record.error = error;
            onError?.(error, record.handle);

            return 'failed';
        }
    }

    /**
     * 取消任务。
     */
    function cancelRecord(record: TaskRecord): boolean
    {
        if (!isActive(record)) return false;

        record.state = 'canceled';
        const index = records.indexOf(record);
        if (index >= 0) records.splice(index, 1);

        return true;
    }

    /**
     * 取消所有未结束任务。
     */
    function cancelAll(): void
    {
        while (records.length > 0)
        {
            const record = records.pop();

            if (record) record.state = 'canceled';
        }
    }

    /**
     * 取未结束任务的句柄快照。
     */
    function getTasks(): readonly TaskHandle[]
    {
        return records.map((record) => record.handle);
    }
}

/** 引擎全局调度器（惰性创建；R2：import 期不创建缓存对象） */
let _globalScheduler: TaskScheduler | null = null;

/**
 * 取引擎全局任务调度器。
 *
 * `View` 的每帧更新（`updateView`）会调用它的 `update()`，因此注册到这里的任务随
 * `viewLogic.submit` 逐帧推进，**不需要**自己再挂 `ticker`。
 *
 * 全局调度器使用默认预算（时间 8ms / 步数 8）。需要独立预算时自建
 * {@link createTaskScheduler}，并自行在每帧调用它的 `update()`。
 */
export function getTaskScheduler(): TaskScheduler
{
    if (!_globalScheduler)
    {
        _globalScheduler = createTaskScheduler();
    }

    return _globalScheduler;
}

/**
 * 丢弃当前引擎全局调度器（下一次 {@link getTaskScheduler} 会新建一个）。
 *
 * 主要给单测用：清掉上一个用例注册的任务与改过的预算，避免用例互相污染。
 */
export function resetTaskScheduler(): void
{
    _globalScheduler = null;
}
