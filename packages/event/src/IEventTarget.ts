/**
 * 派发事件的对象。
 */
export interface IEventTarget
{
    /**
     * 获取分享的平级目标列表。
     */
    getShareTargets?(): IEventTarget[];

    /**
     * 获取报告的上级目标列表。默认返回 `[this.parent]` 。
     */
    getBubbleTargets?(): IEventTarget[];

    /**
     * 获取广播的下级目标列表。默认返回 `this.children` 。
     */
    getBroadcastTargets?(): IEventTarget[];
}

/**
 * 目标事件钩子：事件流用于获取分享 / 冒泡 / 广播目标的一组可选函数。
 *
 * 为什么需要它：本仓的业务对象（`Object3D` / `Component` 等）是**纯数据接口**
 * （AGENTS.md §11.1 明确接口不含方法），无法像 `TreeNode` 那样把钩子写在目标对象上，
 * 而事件流只能从目标对象取钩子。注册表让「行为」留在 Logic 里、「数据」保持干净：
 * Logic 在构造时经 `EventEmitter.registerTargetHooks` 登记钩子即可。
 *
 * 目标对象自身实现了钩子时仍以自身实现为准（既有用法不受影响）。
 */
export type EventTargetHooks = Pick<IEventTarget, 'getShareTargets' | 'getBubbleTargets' | 'getBroadcastTargets'>;
