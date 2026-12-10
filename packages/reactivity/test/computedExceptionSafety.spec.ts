import { describe, expect, it } from 'vitest';

import { computed, forceTrack, noTrack, reactive } from '../src';
import { Reactivity } from '../src/Reactivity';

/**
 * 计算求值抛异常时的作用域守卫（issue #154）。
 *
 * 现场：WebGPU 设备丢失后 `device.createBuffer()` 在计算求值中同步抛出
 * `RangeError`（"size (64) is too large ... mappedAtCreation == true"），随后刷出
 * `Maximum call stack size exceeded`。根因不是设备本身，而是响应式守卫在异常路径上
 * **不恢复全局活动节点**：
 *
 * 1. `ComputedReactivity.run()` 求值抛异常时不恢复 `Reactivity.activeReactivity`；
 * 2. 下一帧再次读取同一个 computed 时，`track()` 把残留的活动节点（就是它自己）
 *    登记成自己的父节点；
 * 3. 之后任意一次属性变更在 `Reactivity.trigger()` 里沿 `_parents` 自我递归，
 *    直到调用栈耗尽。
 *
 * 这些用例全部不依赖 GPU：用一个会抛一次的 computed 复现同一状态机。
 */
describe('reactivity/computed 异常安全（issue #154）', () =>
{
    it('computed 求值抛异常后恢复活动节点，不会把自己登记成父节点', () =>
    {
        const state = reactive({ x: 1 });
        let first = true;
        const p = computed(() =>
        {
            // 先读取响应式数据建立依赖，再抛异常（模拟设备丢失时 createBuffer 失败）
            state.x;
            if (first)
            {
                first = false;
                throw new RangeError('createBuffer failed');
            }

            return 1;
        });

        expect(() => p.value).toThrow('createBuffer failed');

        // 异常后不得残留活动节点，否则下一次取同一 computed 会把自己登记为父节点
        expect(Reactivity.activeReactivity).toBeUndefined();

        // 下一帧再次读取（设备丢失后每帧都会读同一个 computed）：应拿到重试结果
        expect(p.value).toBe(1);
        expect((p as unknown as { _parents: Map<unknown, unknown> })._parents.has(p)).toBe(false);
    });

    it('computed 抛异常后再次发生属性变更不会递归栈溢出', () =>
    {
        const state = reactive({ x: 1 });
        let first = true;
        const p = computed(() =>
        {
            state.x;
            if (first)
            {
                first = false;
                throw new RangeError('createBuffer failed');
            }

            return 1;
        });

        expect(() => p.value).toThrow('createBuffer failed');
        // 复现现场的关键一步：下一帧再读一次
        expect(p.value).toBe(1);

        // 修复前：这里沿 p -> p 的父链自我递归，抛 Maximum call stack size exceeded
        expect(() =>
        {
            reactive(state).x = 2;
        }).not.toThrow();
        expect(p.value).toBe(1);
    });

    it('computed 抛异常后恢复到外层正在求值的节点，而不是丢到 undefined', () =>
    {
        const state = reactive({ x: 1 });
        const inner = computed(() =>
        {
            state.x;
            throw new Error('inner failed');
        });
        const outer = computed(() =>
        {
            // 外层求值中读内层，内层抛异常
            inner.value;

            return 2;
        });

        expect(() => outer.value).toThrow('inner failed');

        // 修复前 activeReactivity 会残留为 inner；修复后外层 already 恢复为 undefined
        expect(Reactivity.activeReactivity).toBeUndefined();
    });

    it('forceTrack / noTrack 内抛异常后不泄漏跟踪开关状态', () =>
    {
        const state = reactive({ x: 1 });
        const p = computed(() => state.x);

        expect(() =>
        {
            forceTrack(() =>
            {
                throw new Error('forceTrack boom');
            });
        }).toThrow('forceTrack boom');
        expect(() =>
        {
            noTrack(() =>
            {
                throw new Error('noTrack boom');
            });
        }).toThrow('noTrack boom');

        // 开关恢复后，正常 computed 仍可求值与更新，没有被卡在异常状态
        expect(p.value).toBe(1);
        state.x = 2;
        expect(p.value).toBe(2);
    });
});
