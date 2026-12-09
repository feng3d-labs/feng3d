import { EventEmitter, IEventTarget } from '@feng3d/event';
import { toRaw } from '@feng3d/reactivity';

/**
 * 把场景里的**纯数据对象**当作事件目标使用时的辅助函数（issue #43）。
 *
 * ## 为什么需要这一层
 *
 * 事件冒泡 / 广播机制在 `@feng3d/event` 里是完整的：`EventEmitter.bubbles()` 向上、
 * `broadcast()` 向下，取目标的方式是**目标对象上的** `getBubbleTargets()` /
 * `getBroadcastTargets()`。但本仓的场景对象（`Object3D`）与组件（`Component`）都是纯数据接口
 * （AGENTS.md §11.1：只声明 readonly 字段、不含方法），不能在数据上挂钩子；`parent` 也只存在于
 * Logic 上，事件系统的 `eventTarget['parent']` 回退分支同样取不到。
 *
 * 所以钩子改由 Logic 在构造时经 `EventEmitter.registerTargetHooks` 登记（机制见
 * `packages/event/src/EventEmitter.ts`），数据对象本身保持干净。本模块提供两个入口：
 * - {@link eventEmitterOf}：取数据对象的事件发射器（监听 / 派发）；
 * - {@link asEventTarget}：把数据对象按事件目标类型使用（绕开 TypeScript 的弱类型检测）。
 *
 * 已接线的对象：`Object3D`（冒泡到父对象、广播到子对象，见 `core/Object3D.ts`）、
 * 组件（冒泡到宿主实体，见 `component/Component.ts`）。
 */

/**
 * 把一个对象视作事件目标。
 *
 * `IEventTarget` 的成员**全部可选**，所以运行期任何对象都是合法的事件目标；但 TypeScript 的
 * 「弱类型检测」会拒绝「与 `IEventTarget` 没有一个同名字段」的对象直接赋值，故统一经本函数转换，
 * 免得每个调用点各写一次断言。
 *
 * @param target 事件目标（任意对象）
 * @returns 同一对象（类型上视作 {@link IEventTarget}）
 */
export function asEventTarget(target: object): IEventTarget
{
    return target as IEventTarget;
}

/**
 * 取数据对象的事件发射器（必要时创建；同一数据对象全局唯一）。
 *
 * 传入响应式代理时先用 `toRaw` 归一：`EventEmitter` 的「目标 → 发射器」映射按**数据对象身份**
 * 登记，代理与原始对象会各自建一份发射器，监听与派发就会对不上（事件系统的既有约束）。
 *
 * @param target 事件目标数据对象（raw 或响应式代理）
 * @returns 该对象的事件发射器
 */
export function eventEmitterOf(target: object): EventEmitter
{
    return EventEmitter.getOrCreateEventEmitter(asEventTarget(toRaw(target)));
}
