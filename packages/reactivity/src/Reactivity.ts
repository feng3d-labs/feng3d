import { type ComputedReactivity } from './computed';

/**
 * 全局变更计数：每次 trigger（值变化通知）递增。
 *
 * 用作按需呈现的脏标记（框架设计文档 4.2 render-on-demand）：
 * 帧循环对比两次采样间的计数即可判断"数据是否发生变化"，
 * 未变化则跳过渲染提交。markMutation 供 VideoTexture 等内容变化
 * 不经过响应式写入的源显式标记。
 */
let _mutationCount = 0;

/**
 * 变更计数是否启用（noMutationCount 守卫用）。
 *
 * @private
 */
let _mutationCountEnabled = true;

/**
 * 读取全局变更计数。
 */
export function getMutationCount(): number
{
    return _mutationCount;
}

/**
 * 显式标记变更（非响应式内容源使用，如视频纹理的帧内容更新）。
 */
export function markMutation(): void
{
    _mutationCount++;
}

/**
 * 在函数执行期间挂起变更计数（引擎内部呈现机制使用）。
 *
 * 提交执行期间引擎会写入自身的响应式状态（如 preSubmit/afterSubmit
 * 版本号、writeBuffers 队列），这些是数据变化的"结果"而非"原因"，
 * 不应推高脏标记（否则按需呈现的跳过永不生效）。
 *
 * @param fn 要执行的函数
 * @returns 函数的执行结果
 */
export function noMutationCount<T>(fn: () => T): T
{
    const pre = _mutationCountEnabled;

    _mutationCountEnabled = false;
    try
    {
        return fn();
    }
    finally
    {
        // 必须用 finally 恢复：runSubmit 把整段 GPU 编码包在此守卫内，
        // 若异常导致守卫永久关闭，变更计数不再增长 → submit 版本戳恒定
        // → webgpu.submit 永久跳过提交（画面冻结且不报错）。
        _mutationCountEnabled = pre;
    }
}

/**
 * 反应式节点基类。
 *
 * 拥有节点值以及被捕捉与触发的能力。
 * 用于被 computed、effect 等构建的节点所继承。
 *
 * 实现了响应式系统的核心功能：
 * 1. 值的存储和访问
 * 2. 依赖关系的建立（track）
 * 3. 变更通知的传播（trigger）
 */
export class Reactivity<T = unknown>
{
    /**
     * 获取当前节点值。
     *
     * 取值时将会建立与父节点的依赖关系。
     * 当其他响应式节点访问此值时，会自动建立依赖关系。
     */
    get value(): T
    {
        this.track();

        return this._value;
    }

    /**
     * @private
     */
    _value!: T;

    /**
     * 父反应节点集合。
     *
     * 记录了哪些节点依赖了当前节点。
     * 当当前节点值发生变化时，会通知所有父节点。
     *
     * Map 的 key 是父节点，value 是父节点的版本号。
     * 版本号用于判断依赖关系是否过期。
     *
     * @private
     */
    _parents = new Map<ComputedReactivity, number>();

    /**
     * 建立依赖关系。
     *
     * 当其他节点访问当前节点的值时，会调用此方法。
     * 将当前节点与访问者（父节点）建立依赖关系。
     *
     * 如果当前没有活动的响应式节点，或者不应该跟踪依赖，则不会建立依赖关系。
     */
    track()
    {
        if (!Reactivity.activeReactivity || !_shouldTrack) return;

        // 连接父节点和子节点。
        const parent = Reactivity.activeReactivity;

        if (parent)
        {
            this._parents.set(parent, parent._version);
        }
    }

    /**
     * 触发更新。
     *
     * 当节点值发生变化时，会调用此方法。
     * 通知所有依赖此节点的父节点进行更新。
     *
     * 更新过程：
     * 1. 遍历所有父节点
     * 2. 检查父节点的版本号是否匹配
     * 3. 触发父节点的更新
     * 4. 将当前节点添加到父节点的失效子节点集合中
     */
    trigger()
    {
        if (_mutationCountEnabled) _mutationCount++;

        // 冒泡到所有父节点，设置失效子节点字典。
        this._parents.forEach((version, parent) =>
        {
            if (parent._version !== version) return;

            parent.trigger();
            // 失效时添加子节点到父节点中。
            parent._children.set(this, this._value);
        });

        //
        this._parents.clear();
    }

    /**
     * 当前正在执行的反应式节点。
     *
     * 用于在依赖收集过程中标识当前正在执行的节点。
     * 当其他节点访问此节点的值时，会将其作为父节点。
     *
     * @internal
     */
    static activeReactivity: ComputedReactivity | undefined;
}

/**
 * 反应式节点链。
 *
 * 用于表示响应式节点之间的依赖关系链。
 * 每个节点包含：
 * 1. 节点本身
 * 2. 节点的值
 * 3. 下一个节点的引用
 */
export type ReactivityLink = { node: Reactivity, value: unknown, next: ReactivityLink };

/**
 * 强制跟踪依赖。
 *
 * 在函数执行期间强制启用依赖跟踪。
 * 即使当前处于不跟踪状态，也会建立依赖关系。
 *
 * @param fn 要执行的函数
 * @returns 函数的执行结果
 */
export function forceTrack<T>(fn: () => T): T
{
    const preShouldTrack = _shouldTrack;

    _shouldTrack = true;
    try
    {
        return fn();
    }
    finally
    {
        // 求值抛异常时也必须恢复（issue #154）：否则后续所有读取都停留在「强制跟踪」
        // 状态，依赖图被污染，最终可能沿父链递归到 `Maximum call stack size exceeded`。
        _shouldTrack = preShouldTrack;
    }
}

/**
 * 禁用依赖跟踪。
 *
 * 在函数执行期间禁用依赖跟踪。
 * 即使当前处于跟踪状态，也不会建立依赖关系。
 *
 * @param fn 要执行的函数
 * @returns 函数的执行结果
 */
export function noTrack<T>(fn: () => T): T
{
    const preShouldTrack = _shouldTrack;

    _shouldTrack = false;
    try
    {
        return fn();
    }
    finally
    {
        // 同上（issue #154）：异常路径也要恢复，不能让「禁止跟踪」泄漏到后续求值。
        _shouldTrack = preShouldTrack;
    }
}

/**
 * 是否应该跟踪依赖的标志。
 *
 * 控制是否进行依赖跟踪。
 * 可以通过 forceTrack 和 noTrack 函数临时修改此值。
 *
 * @private
 */
let _shouldTrack = true;
