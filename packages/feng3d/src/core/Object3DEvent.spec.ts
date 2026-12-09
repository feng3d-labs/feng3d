import { beforeAll, describe, expect, it } from 'vitest';
import { EventEmitter, IEvent } from '@feng3d/event';
import { logicOrThrow, reactive, registerLogic } from '@feng3d/reactivity';
import { componentLogic, type Components } from '../component/Component';
import type { Object3D } from './Object3D';
// 触发 registerLogic('Object3D', object3DLogic) 注册
import './Object3D';
import { eventEmitterOf } from './EventHooks';

/**
 * Object3D 的事件冒泡 / 广播（issue #43）。
 *
 * 场景对象是纯数据接口（AGENTS.md §11.1：接口不含方法），事件钩子由 `object3DLogic` 在构造时
 * 注册到 `@feng3d/event` 的目标钩子表：
 * - 冒泡目标 = 父对象（`getBubbleTargets`）；
 * - 广播目标 = 子对象（`getBroadcastTargets`）。
 *
 * 注意点（来自既有实现）：
 * - 必须先 `import './Object3D'` 触发 registerLogic，否则 `logicOrThrow(obj)` 抛错。
 * - `parent` 由 children→parent 同步 effect 维护：push 前先取一次父级的 `children`，
 *   让该 effect 建立依赖。
 * - 从响应式数组取出的元素是代理；事件目标链按 **raw 身份**记录，断言时直接用原始对象比较。
 */

/** 测试用组件：logic 走 `componentLogic` 基座（事件冒泡钩子由基座注册） */
interface EventTestComp
{
    __type__: 'EventTestComp';
}

beforeAll(() =>
{
    registerLogic('EventTestComp', (c: EventTestComp) => componentLogic(c as unknown as Components));
});

function createObject3D(): Object3D
{
    return ({ __type__: 'Object3D' } as Object3D);
}

/** 建立父子关系（先触发父级 children 的求值，children→parent 同步 effect 才会生效） */
function addChild(parent: Object3D, child: Object3D): void
{
    void logicOrThrow(parent).children.length;
    reactive(parent).children!.push(child);
}

/** 断言事件目标链（逐项按 raw 身份比较，避免 toEqual 深比较父子环） */
function expectTargets(event: IEvent, targets: object[]): void
{
    expect(event.targets.length).toBe(targets.length);
    for (let i = 0; i < targets.length; i++)
    {
        expect(event.targets[i]).toBe(targets[i]);
    }
}

describe('object3DLogic - 事件冒泡', () =>
{
    it('子对象 emit(bubbles) → 父对象、祖父对象自下而上依次收到', () =>
    {
        const root = createObject3D();
        const mid = createObject3D();
        const leaf = createObject3D();
        addChild(root, mid);
        addChild(mid, leaf);

        const calls: string[] = [];
        logicOrThrow(root).on('ping', () => calls.push('root'));
        logicOrThrow(mid).on('ping', () => calls.push('mid'));
        logicOrThrow(leaf).on('ping', () => calls.push('leaf'));

        const event = logicOrThrow(leaf).emit('ping', { value: 1 }, true);

        expect(calls).toEqual(['leaf', 'mid', 'root']);
        expect(event.target).toBe(leaf);
        expectTargets(event, [leaf, mid, root]);
        expect(event.data).toEqual({ value: 1 });
    });

    it('bubbles 缺省为 false：事件不离开自身', () =>
    {
        const parent = createObject3D();
        const child = createObject3D();
        addChild(parent, child);

        const calls: string[] = [];
        logicOrThrow(parent).on('ping', () => calls.push('parent'));
        logicOrThrow(child).on('ping', () => calls.push('child'));

        const event = logicOrThrow(child).emit('ping');

        expect(calls).toEqual(['child']);
        expectTargets(event, [child]);
    });

    it('没有父对象时冒泡不抛（到达根即止）', () =>
    {
        const lone = createObject3D();
        const l = logicOrThrow(lone);
        const calls: string[] = [];
        l.on('ping', () => calls.push('lone'));

        let event: IEvent | undefined;
        expect(() => { event = l.emit('ping', undefined, true); }).not.toThrow();

        expect(calls).toEqual(['lone']);
        expectTargets(event!, [lone]);
    });
});

describe('object3DLogic - 事件广播', () =>
{
    it('父对象 emit(broadcast) → 子对象自上而下收到（深度优先，按 children 顺序）', () =>
    {
        const root = createObject3D();
        const left = createObject3D();
        const right = createObject3D();
        const leftLeaf = createObject3D();
        addChild(root, left);
        addChild(root, right);
        addChild(left, leftLeaf);

        const calls: string[] = [];
        logicOrThrow(root).on('ping', () => calls.push('root'));
        logicOrThrow(left).on('ping', () => calls.push('left'));
        logicOrThrow(right).on('ping', () => calls.push('right'));
        logicOrThrow(leftLeaf).on('ping', () => calls.push('leftLeaf'));

        const event = logicOrThrow(root).emit('ping', undefined, false, true);

        expect(calls).toEqual(['root', 'left', 'leftLeaf', 'right']);
        expectTargets(event, [root, left, leftLeaf, right]);
    });

    it('没有子对象时广播不抛（到达叶子即止）', () =>
    {
        const leaf = createObject3D();
        const l = logicOrThrow(leaf);
        const calls: string[] = [];
        l.on('ping', () => calls.push('leaf'));

        let event: IEvent | undefined;
        expect(() => { event = l.emit('ping', undefined, false, true); }).not.toThrow();

        expect(calls).toEqual(['leaf']);
        expectTargets(event!, [leaf]);
    });

    it('冒泡与广播同时开启：向上到父级、向下到子对象', () =>
    {
        const root = createObject3D();
        const mid = createObject3D();
        const leaf = createObject3D();
        addChild(root, mid);
        addChild(mid, leaf);

        const calls: string[] = [];
        logicOrThrow(root).on('ping', () => calls.push('root'));
        logicOrThrow(mid).on('ping', () => calls.push('mid'));
        logicOrThrow(leaf).on('ping', () => calls.push('leaf'));

        logicOrThrow(mid).emit('ping', undefined, true, true);

        // 先自身 → 冒泡到 root → 再广播到 leaf（同一目标不会被处理两次）
        expect(calls).toEqual(['mid', 'root', 'leaf']);
    });
});

describe('object3DLogic - 事件防环', () =>
{
    it('父子成环时冒泡只处理一次（不递归爆栈）', () =>
    {
        const a = createObject3D();
        const b = createObject3D();
        // 人为构造环：a 的 children 含 b，b 的 children 含 a
        addChild(a, b);
        addChild(b, a);

        const calls: string[] = [];
        logicOrThrow(a).on('loop', () => calls.push('a'));
        logicOrThrow(b).on('loop', () => calls.push('b'));

        let event: IEvent | undefined;
        expect(() => { event = logicOrThrow(a).emit('loop', undefined, true); }).not.toThrow();

        expect(calls).toEqual(['a', 'b']);
        expectTargets(event!, [a, b]);
    });

    it('父子成环时广播只处理一次（不递归爆栈）', () =>
    {
        const a = createObject3D();
        const b = createObject3D();
        addChild(a, b);
        addChild(b, a);

        const calls: string[] = [];
        logicOrThrow(a).on('loop', () => calls.push('a'));
        logicOrThrow(b).on('loop', () => calls.push('b'));

        let event: IEvent | undefined;
        expect(() => { event = logicOrThrow(a).emit('loop', undefined, false, true); }).not.toThrow();

        expect(calls).toEqual(['a', 'b']);
        expectTargets(event!, [a, b]);
    });
});

describe('object3DLogic - 组件事件冒泡到宿主', () =>
{
    it('组件 emit(bubbles) → 宿主、宿主的父对象依次收到（issue #43 的原始诉求）', () =>
    {
        const root = createObject3D();
        const host = createObject3D();
        addChild(root, host);

        const hostLogic = logicOrThrow(host);
        const comp: EventTestComp = { __type__: 'EventTestComp' };
        // 触发 components computed 求值，建立「组件自动 init」effect 的依赖（init 才注入宿主）
        hostLogic.getComponents('');
        (reactive(host).components! as Components[]).push(comp as unknown as Components);

        const calls: string[] = [];
        eventEmitterOf(comp).on('ping', () => calls.push('component'));
        hostLogic.on('ping', () => calls.push('host'));
        logicOrThrow(root).on('ping', () => calls.push('root'));

        const event = eventEmitterOf(comp).bubbles('ping');

        expect(calls).toEqual(['component', 'host', 'root']);
        expectTargets(event, [comp, host, root]);
    });
});

describe('object3DLogic - 事件绑定', () =>
{
    it('on / off / emitter 都转发到同一数据对象的事件发射器', () =>
    {
        const obj = createObject3D();
        const l = logicOrThrow(obj);
        const calls: string[] = [];
        const listener = () => calls.push('ping');

        l.on('ping', listener);
        expect(l.emitter).toBe(eventEmitterOf(obj));

        l.emit('ping');
        expect(calls).toEqual(['ping']);

        l.off('ping', listener);
        l.emit('ping');
        expect(calls).toEqual(['ping']);
    });

    it('冒泡 / 广播目标数组被缓存：父对象 / 子对象未变时复用同一引用', () =>
    {
        const root = createObject3D();
        const child = createObject3D();
        addChild(root, child);

        const childHooks = EventEmitter.getTargetHooks(child)!;
        const bubbleFirst = childHooks.getBubbleTargets!();
        expect(bubbleFirst.length).toBe(1);
        expect(bubbleFirst[0]).toBe(root);
        // 未变化时不重建数组
        expect(childHooks.getBubbleTargets!()).toBe(bubbleFirst);

        const rootHooks = EventEmitter.getTargetHooks(root)!;
        const broadcastFirst = rootHooks.getBroadcastTargets!();
        expect(broadcastFirst.length).toBe(1);
        expect(broadcastFirst[0]).toBe(child);
        expect(rootHooks.getBroadcastTargets!()).toBe(broadcastFirst);

        // 新增子对象 → 广播目标数组重建，内容随之更新
        const sibling = createObject3D();
        addChild(root, sibling);
        const broadcastSecond = rootHooks.getBroadcastTargets!();
        expect(broadcastSecond).not.toBe(broadcastFirst);
        expect(broadcastSecond.length).toBe(2);
        expect(broadcastSecond[1]).toBe(sibling);
    });

    it('target → 发射器映射按 raw 数据对象登记：传响应式代理也命中同一发射器', () =>
    {
        const obj = createObject3D();
        const l = logicOrThrow(obj);
        const calls: string[] = [];
        l.on('ping', () => calls.push('ping'));

        // 代理与原始对象归一（否则会各自建一份发射器，监听与派发对不上）
        eventEmitterOf(reactive(obj)).emit('ping');

        expect(calls).toEqual(['ping']);
        expect(eventEmitterOf(reactive(obj))).toBe(l.emitter);
    });
});
