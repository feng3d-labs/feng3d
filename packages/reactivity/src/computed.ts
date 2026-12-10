import { batch } from './batch';
import { Reactivity, forceTrack } from './Reactivity';

/**
 * 调试计数：全进程 computed 实际求值次数（每次 run() 重算递增）。
 *
 * 供 benchmark / devtools 统计每帧响应式运算量（框架设计文档 G2 的量化标尺）。
 * 递增发生在求值路径上，成本相对求值本身可忽略，不做条件开关。
 */
let _evalCount = 0;

/**
 * 读取 computed 求值计数（调试用）。
 */
export function getComputedEvalCount(): number
{
    return _evalCount;
}

/**
 * 重置 computed 求值计数（调试用，配合每帧采样）。
 */
export function resetComputedEvalCount(): void
{
    _evalCount = 0;
}

/**
 * 创建计算反应式对象。
 *
 * 计算属性会缓存计算结果，只有当依赖发生变化时才会重新计算。
 *
 * @param func 计算函数，可以访问其他响应式数据，并返回计算结果
 * @returns 包含 value 属性的计算属性对象
 */
export function computed<T>(func: (oldValue?: T) => T): Computed<T>
{
    return new ComputedReactivity(func);
}

/**
 * 计算属性接口。
 *
 * 定义了计算属性的基本结构：
 * 1. value: 计算属性的当前值
 * 2. ComputedSymbol: 用于标识这是一个计算属性
 */
export interface Computed<T = unknown>
{
    readonly value: T
    [ComputedSymbol]: true
}
declare const ComputedSymbol: unique symbol;

/**
 * 计算反应式节点接口。
 *
 * 继承自 Computed 接口，表示这是一个计算反应式节点。
 */
export interface ComputedReactivity<T = unknown> extends Computed<T> { }

/**
 * 计算反应式节点类。
 *
 * 当使用 computed 函数时，会创建一个 ComputedReactivity 对象。
 * 实现了计算属性的核心功能：
 * 1. 缓存计算结果
 * 2. 按需重新计算
 * 3. 依赖追踪
 * 4. 变更通知
 */
let profilingEnabled = false;

/**
 * 开启计算图采样（依赖边 / 失效计数 / 求值耗时，issue #95）。
 *
 * 默认关闭：这些统计会带来额外开销（依赖边采样 + 每次求值取一次时钟），
 * 生产路径不应默认付这笔钱。devtools / 调试场景显式打开。
 */
export function enableComputedProfiling(enable = true): void
{
    profilingEnabled = enable;
}

/** 当前是否开启计算图采样 */
export function isComputedProfilingEnabled(): boolean
{
    return profilingEnabled;
}

/** 单调时钟（浏览器 performance / Node 的 performance 全局；都没有则退化为 Date.now） */
function now(): number
{
    if (typeof performance !== 'undefined' && typeof performance.now === 'function')
    {
        return performance.now();
    }

    return Date.now();
}

export class ComputedReactivity<T = unknown> extends Reactivity<T>
{
    /**
     * 标识这是一个 ref 对象。
     *
     * @internal
     */
    readonly __v_isRef = true;

    /**
     * 计算函数。
     *
     * 用于计算属性值的函数，可以访问其他响应式数据。
     * 当依赖发生变化时，会重新执行此函数。
     */
    protected _func: (oldValue?: T) => T;

    /**
     * 失效子节点集合。
     *
     * 记录所有依赖此计算属性的子节点。
     * 当计算属性重新计算时，会通知这些子节点。
     *
     * @private
     */
    _children = new Map<Reactivity, unknown>();

    /**
     * 脏标记。
     *
     * 表示计算属性是否需要重新计算。
     * 当依赖发生变化时，会设置此标记。
     * 重新计算后会清除此标记。
     *
     * @private
     */
    _isDirty = true;

    /**
     * 版本号。
     *
     * 每次重新计算后自动递增。
     * 用于判断子节点中的父节点引用是否过期。
     * 当子节点发现父节点的版本号不匹配时，会重新建立依赖关系。
     *
     * @private
     */
    _version = -1;

    /**
     * 依赖边采样（devtools，issue #95）。
     *
     * 记录本节点**依赖的其它 computed**。只能在失效传播期采样——静止态 `_children` 为空。
     * 仅在 profiling 开启时累积。
     */
    _deps: Set<ComputedReactivity> | null = null;

    /** 因上游变化（`isChildrenChanged` 为真）导致的重算次数（devtools） */
    _invalidateCount = 0;

    /** 上次求值耗时（毫秒；profiling 开启时才有意义） */
    _lastDurationMs = 0;

    /**
     * 获取计算属性的值。
     *
     * 取值时会：
     * 1. 检查是否需要重新计算
     * 2. 建立与父节点的依赖关系
     * 3. 返回当前值
     */
    get value(): T
    {
        this.runIfDirty();
        this.track();

        return this._value;
    }

    /**
     * 创建计算反应式节点。
     *
     * @param func 计算函数，可以访问其他响应式数据，并返回计算结果
     */
    constructor(func: (oldValue?: T) => T)
    {
        super();
        this._func = func;
    }

    /**
     * 触发更新。
     *
     * 当依赖发生变化时，会调用此方法。
     * 如果当前正在执行计算，会将更新延迟到计算完成后。
     * 否则，立即通知所有父节点进行更新。
     */
    trigger(): void
    {
        // 正在运行时被触发，需要在运行结束后修复父子节点关系
        if (Reactivity.activeReactivity === this)
        {
            // 泛型不变性下 ComputedReactivity<T> 不能直接赋给 ComputedReactivity<unknown>，断言桥接
            batch(this as unknown as ComputedReactivity<unknown>, Reactivity.activeReactivity === this);
        }

        super.trigger();
    }

    /**
     * 执行计算。
     *
     * 执行计算函数，更新当前值。
     * 在计算过程中会：
     * 1. 强制启用依赖跟踪
     * 2. 保存并设置当前活动节点
     * 3. 执行计算函数
     * 4. 恢复活动节点
     */
    run()
    {
        // 不受嵌套的 effect 影响
        forceTrack(() =>
        {
            // 保存当前节点作为父节点
            const parentReactiveNode = Reactivity.activeReactivity;

            // 设置当前节点为活跃节点（泛型不变性，断言桥接，同 trigger）
            Reactivity.activeReactivity = this as unknown as ComputedReactivity<unknown>;

            _evalCount++;
            this._version++;
            const startedAt = profilingEnabled ? now() : 0;

            try
            {
                this._value = this._func(this._value);
            }
            catch (e)
            {
                // 求值失败必须**恢复脏标记**：否则这次失败会被缓存，之后一直返回
                // 陈旧值 / undefined，下游拿到非法对象再抛别的错。下一帧允许重试，
                // 异常本身原样抛出（调用方决定如何降级）。
                this._isDirty = true;
                throw e;
            }
            finally
            {
                // **必须在 finally 恢复父节点**（issue #154）：求值中抛异常时若不恢复，
                // `Reactivity.activeReactivity` 会一直指向本节点，后续读到别的响应式
                // 数据时都会把它错记成父节点；下一次读取本节点时 `track()` 就会把它
                // 自己登记为自己的父节点，之后一次属性变更便在 `trigger()` 里沿
                // `_parents` 自我递归，最终 `Maximum call stack size exceeded`。
                Reactivity.activeReactivity = parentReactiveNode;
            }
            if (profilingEnabled)
            {
                this._lastDurationMs = now() - startedAt;
            }
        });
    }

    /**
     * 检查并执行计算。
     *
     * 检查当前节点是否需要重新计算：
     * 1. 如果脏标记为 true，需要重新计算
     * 2. 如果子节点发生变化，需要重新计算
     *
     * 重新计算后会清除脏标记。
     */
    runIfDirty()
    {
        // 检查是否存在失效子节点字典
        this._isDirty = this._isDirty || this.isChildrenChanged();

        // 标记为脏的情况下，执行计算
        if (this._isDirty)
        {
            // 立即去除脏标记，避免循环多重计算
            this._isDirty = false;

            // 执行计算
            this.run();
        }
    }

    /** 采样当前依赖边：把 `_children` 里的 computed 记入 `_deps`（devtools，issue #95） */
    private sampleDeps(): void
    {
        this._children.forEach((_version, node) =>
        {
            if (node instanceof ComputedReactivity)
            {
                if (!this._deps)
                {
                    this._deps = new Set();
                }
                this._deps.add(node as unknown as ComputedReactivity);
            }
        });
    }

    /**
     * 检查子节点是否发生变化。
     *
     * 遍历所有子节点，检查它们的值是否发生变化。
     * 如果发生变化，返回 true，否则返回 false。
     *
     * 在检查过程中会：
     * 1. 临时禁用依赖跟踪
     * 2. 检查每个子节点的值
     * 3. 如果子节点没有变化，重新建立依赖关系
     * 4. 清空子节点集合
     *
     * @returns 是否有子节点发生变化
     */
    protected isChildrenChanged()
    {
        if (this._children.size === 0) return false;

        // devtools：失效传播期采样依赖边（静止态 _children 为空，只有这里能采到）
        if (profilingEnabled) this.sampleDeps();

        // 检查是否存在子节点发生变化
        let isChanged = false;

        // 避免在检查过程建立依赖关系
        const preReactiveNode = Reactivity.activeReactivity;

        Reactivity.activeReactivity = undefined;

        try
        {
            // 检查子节点是否发生变化
            this._children.forEach((value, node) =>
            {
                if (isChanged) return;
                if (node.value !== value)
                {
                    // 子节点变化，需要重新计算
                    isChanged = true;

                    return;
                }
            });
        }
        finally
        {
            // 子节点求值可能抛异常（如设备丢失后的 createBuffer 失败），
            // 恢复父节点同样必须走 finally，否则全局活动节点会残留（issue #154）。
            Reactivity.activeReactivity = preReactiveNode;
        }

        if (!isChanged)
        {
            // 修复与子节点关系（泛型不变性，断言桥接，同 trigger）
            const self = this as unknown as ComputedReactivity<unknown>;

            this._children.forEach((version, node) =>
            {
                node._parents.set(self, this._version);
            });
        }

        // 上游变化导致的重算（devtools 统计）
        if (isChanged) this._invalidateCount++;

        // 清空子节点
        this._children.clear();

        return isChanged;
    }
}

