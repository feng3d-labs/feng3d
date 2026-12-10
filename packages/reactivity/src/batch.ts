import { ComputedReactivity } from './computed';
import { Reactivity } from './Reactivity';

/**
 * 合批处理依赖。
 *
 * 将依赖添加到待处理队列中，根据依赖的运行状态决定处理方式：
 * 1. 如果依赖正在运行，添加到已运行队列
 * 2. 如果依赖未运行，添加到待运行队列
 *
 * @param dep 要处理的依赖
 * @param isRunning 依赖是否正在运行
 */
export function batch(dep: ComputedReactivity, isRunning: boolean): void
{
    if (isRunning)
    {
        // 如果依赖已经在队列中，直接返回，避免重复添加
        if (_isRunedDeps.indexOf(dep) !== -1)
        {
            return;
        }

        _isRunedDeps.push(dep);
    }
    else
    {
        // 如果依赖已经在队列中，直接返回，避免重复添加
        if (_needEffectDeps.indexOf(dep) !== -1)
        {
            return;
        }

        _needEffectDeps.push(dep);
    }
}

/**
 * 批次执行多次修改反应式对象。
 *
 * 将多个响应式更新合并为一个批次执行，可以减少不必要的反应式触发。
 * 在批次执行期间：
 * 1. 所有响应式更新都会被收集
 * 2. 批次结束后统一处理所有更新
 * 3. 避免中间状态触发不必要的更新
 *
 * 示例：
 * ```ts
 * batchRun(() => {
 *     // 修改反应式对象
 *     reactiveObj.a = 1;
 *     reactiveObj.b = 2;
 * })
 * ```
 *
 * @param fn 要执行的函数，在此函数中多次修改反应式对象
 * @returns 函数的执行结果
 */
export function batchRun<T>(fn: () => T): T
{
    _batchDepth++;

    let result!: T;

    try
    {
        result = fn();
    }
    finally
    {
        // 必须用 finally 递减：异常后 _batchDepth 若永久卡在 >0，
        // 之后每次 batchRun 都直接 return、依赖队列永不 flush → 所有 effect 失效
        // （属性写入本身也经 batchRun，故影响是全局的）。
        _batchDepth--;
    }

    if (_batchDepth > 0)
    {
        return result;
    }

    // 处理已经运行过的依赖
    if (_isRunedDeps.length > 0)
    {
        _isRunedDeps.forEach((dep) =>
        {
            // 此时依赖以及子依赖都已经运行过了，只需修复与子节点关系
            console.assert(dep._isDirty === false, 'dep.dirty === false');

            // 修复与子节点关系
            dep._children.forEach((version, node) =>
            {
                node._parents.set(dep, dep._version);
            });
            dep._children.clear();
        });
        _isRunedDeps.length = 0;
    }

    // 批次处理待运行的依赖
    if (_needEffectDeps.length > 0)
    {
        // **先摘队列再执行**（与 `flushDeferredReleases` 同一口径，issue #154）：
        // 某个依赖求值抛异常时，若先执行后清空，异常会让剩下的依赖与整个队列原样滞留；
        // 它们的 `batch()` 去重判断会认为「已在队列中」，于是永不重新入队——effect
        // 从此不再触发，表现为画面冻结。摘空后即便抛异常也没有残留，下一批能重新排。
        // 执行期间新入队的依赖留在 `_needEffectDeps` 里，由下一批处理（不在本批丢弃）。
        const deps = _needEffectDeps.splice(0);

        // 单个依赖抛异常不能拖垮同批其它依赖：先捕获并继续跑完，最后把第一个错误
        // 原样抛给调用方。若像旧实现那样在第一个异常处中断，后面的 effect 本批就不会
        // 执行——而属性 trigger 已清空父链，它们也不会重新订阅，等于永久失效。
        let firstError: unknown;
        let hasError = false;

        for (let i = 0; i < deps.length; i++)
        {
            const dep = deps[i];

            // 独立执行回调，避免影响其他依赖
            const pre = Reactivity.activeReactivity;

            Reactivity.activeReactivity = undefined;

            try
            {
                dep.runIfDirty();
            }
            catch (e)
            {
                if (!hasError)
                {
                    hasError = true;
                    firstError = e;
                }
            }
            finally
            {
                // 依赖求值抛异常（如设备丢失）时也必须恢复活动节点（issue #154），
                // 否则全局活动节点会残留错误值，后续依赖收集错位。
                Reactivity.activeReactivity = pre;
            }
        }

        if (hasError) throw firstError;
    }

    return result;
}

/**
 * 批次深度。
 *
 * 用于跟踪嵌套的批次执行。
 * 当深度大于 0 时，表示当前正在批次执行中。
 */
let _batchDepth = 0;

/**
 * 待运行的依赖队列。
 *
 * 存储需要执行但尚未执行的依赖。
 * 在批次执行结束后，会统一处理这些依赖。
 */
const _needEffectDeps: ComputedReactivity[] = [];

/**
 * 已运行的依赖队列。
 *
 * 存储已经执行过的依赖。
 * 这些依赖只需要修复与子节点的关系，不需要重新执行。
 */
const _isRunedDeps: ComputedReactivity[] = [];
