import { describe, expect, it } from 'vitest';
import { EventEmitter, IEvent, IEventTarget } from '../src';

/**
 * 目标钩子注册表（issue #43）。
 *
 * 纯数据对象（`Object3D` / `Component` 等只声明 readonly 字段、不含方法的对象）不能像
 * `TreeNode` 那样把冒泡 / 广播钩子写在对象自身上，改由它们的 Logic 经
 * `EventEmitter.registerTargetHooks` 登记。注册后的行为必须与「目标自身实现钩子」完全一致；
 * 目标自身实现了钩子时仍以自身为准。
 */
describe('EventEmitter.registerTargetHooks', () =>
{
    it('冒泡：注册的上级收到事件（自身先收到）', () =>
    {
        const parent: IEventTarget = {};
        const child: IEventTarget = {};
        EventEmitter.registerTargetHooks(child, { getBubbleTargets: () => [parent] });

        const calls: string[] = [];
        EventEmitter.getOrCreateEventEmitter(child).on('ping', () => calls.push('child'));
        EventEmitter.getOrCreateEventEmitter(parent).on('ping', () => calls.push('parent'));

        EventEmitter.getOrCreateEventEmitter(child).bubbles('ping');

        expect(calls).toEqual(['child', 'parent']);
    });

    it('广播：注册的下级收到事件（递归到孙级）', () =>
    {
        const root: IEventTarget = {};
        const child: IEventTarget = {};
        const grand: IEventTarget = {};
        EventEmitter.registerTargetHooks(root, { getBroadcastTargets: () => [child] });
        EventEmitter.registerTargetHooks(child, { getBroadcastTargets: () => [grand] });

        const calls: string[] = [];
        EventEmitter.getOrCreateEventEmitter(root).on('ping', () => calls.push('root'));
        EventEmitter.getOrCreateEventEmitter(child).on('ping', () => calls.push('child'));
        EventEmitter.getOrCreateEventEmitter(grand).on('ping', () => calls.push('grand'));

        EventEmitter.getOrCreateEventEmitter(root).broadcast('ping');

        expect(calls).toEqual(['root', 'child', 'grand']);
    });

    it('分享：注册的平级收到事件', () =>
    {
        const left: IEventTarget = {};
        const right: IEventTarget = {};
        EventEmitter.registerTargetHooks(left, { getShareTargets: () => [right] });

        const calls: string[] = [];
        EventEmitter.getOrCreateEventEmitter(left).on('ping', () => calls.push('left'));
        EventEmitter.getOrCreateEventEmitter(right).on('ping', () => calls.push('right'));

        EventEmitter.getOrCreateEventEmitter(left).emit('ping');

        expect(calls).toEqual(['left', 'right']);
    });

    it('未注册钩子且无 parent / children：只自身收到，不抛', () =>
    {
        const lone: IEventTarget = {};
        const calls: string[] = [];
        EventEmitter.getOrCreateEventEmitter(lone).on('ping', () => calls.push('lone'));

        let event: IEvent | undefined;
        expect(() => { event = EventEmitter.getOrCreateEventEmitter(lone).emit('ping', undefined, true, true); }).not.toThrow();

        expect(calls).toEqual(['lone']);
        expect(event!.targets).toEqual([lone]);
    });

    it('目标自身的方法优先于注册表', () =>
    {
        class CustomTarget extends EventEmitter implements IEventTarget
        {
            /** 自身方法指向的目标 */
            ownTarget: IEventTarget = {};

            getBubbleTargets()
            {
                return [this.ownTarget];
            }
        }

        const custom = new CustomTarget();
        const registryTarget: IEventTarget = {};
        EventEmitter.registerTargetHooks(custom, { getBubbleTargets: () => [registryTarget] });

        const calls: string[] = [];
        EventEmitter.getOrCreateEventEmitter(custom.ownTarget).on('ping', () => calls.push('own'));
        EventEmitter.getOrCreateEventEmitter(registryTarget).on('ping', () => calls.push('registry'));

        EventEmitter.getOrCreateEventEmitter(custom).bubbles('ping');

        // 注册表里的目标收不到：自身实现优先
        expect(calls).toEqual(['own']);
    });

    it('同一目标重复注册时后注册的覆盖先注册的', () =>
    {
        const first: IEventTarget = {};
        const second: IEventTarget = {};
        const child: IEventTarget = {};
        EventEmitter.registerTargetHooks(child, { getBubbleTargets: () => [first] });
        EventEmitter.registerTargetHooks(child, { getBubbleTargets: () => [second] });

        const calls: string[] = [];
        EventEmitter.getOrCreateEventEmitter(first).on('ping', () => calls.push('first'));
        EventEmitter.getOrCreateEventEmitter(second).on('ping', () => calls.push('second'));

        EventEmitter.getOrCreateEventEmitter(child).bubbles('ping');

        expect(calls).toEqual(['second']);
    });
});
