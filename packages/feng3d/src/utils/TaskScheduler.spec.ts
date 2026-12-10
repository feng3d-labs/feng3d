import { logicOrThrow } from '@feng3d/reactivity';
import { describe, expect, it, vi } from 'vitest';

// View 集成用例要真的构造出 ViewLogic，先把用到的逻辑注册表加载进来
// （View.ts 里对 Object3D / Scene / Camera 的引用都是类型用法，运行时不会触发注册）
import '../core/Object3D';
import '../cameras/PerspectiveCamera';
import '../scene/Scene';
import '../core/View';
import type { View } from '../core/View';
import {
    createTaskScheduler,
    getTaskScheduler,
    resetTaskScheduler,
    type TaskHandle,
    type TaskScheduler,
} from './TaskScheduler';

/**
 * TaskScheduler 单元测试（issue #57 阶段 1）。
 *
 * 纯逻辑测试，不依赖 GPU：预算让出 / 恢复、任务完成移除、取消、优先级顺序、
 * 零预算边界、进度计算、错误隔离，以及「View 每帧驱动全局调度器」这条对接链路。
 *
 * 时间预算用注入的假时钟测：任务体自己 `tick()` 模拟「这一步花了 N 毫秒」，
 * 因此「第几帧推进几步」是确定的，不依赖机器快慢。
 */

/** 假时钟：`tick()` 由任务体调用，模拟该步的耗时（默认 1ms） */
interface FakeClock
{
    readonly now: () => number;
    readonly tick: (ms?: number) => void;
    readonly time: number;
}

function createFakeClock(): FakeClock
{
    let time = 0;

    return {
        now: () => time,
        tick: (ms = 1) => { time += ms; },
        get time() { return time; },
    };
}

/**
 * 注册一个「共 totalSteps 步、每步耗时 costMs、每步记录一次」的生成器任务。
 *
 * 生成器每次 `next()` 推进到下一个 `yield`，与真实的分帧任务形态一致。
 */
function addCostlyGenerator(
    scheduler: TaskScheduler,
    clock: FakeClock,
    totalSteps: number,
    executed: number[],
    costMs = 1,
    priority = 0,
): TaskHandle
{
    return scheduler.add({
        kind: 'generator',
        priority,
        totalSteps,
        generator: function* ()
        {
            for (let i = 0; i < totalSteps; i++)
            {
                clock.tick(costMs);
                executed.push(i);
                yield i;
            }
        },
    });
}

describe('TaskScheduler - 预算耗尽让出与恢复', () =>
{
    it('时间预算耗尽时让出，下一帧从下一步继续', () =>
    {
        const clock = createFakeClock();
        // stepBudget = 0 表示不按步数限制，只剩时间预算
        const scheduler = createTaskScheduler({ timeBudget: 3, stepBudget: 0, now: clock.now });
        const executed: number[] = [];
        const handle = addCostlyGenerator(scheduler, clock, 10, executed);

        scheduler.update();
        // 每步 1ms：第 3 步之后累计 3ms，达到预算即让出
        expect(executed).toEqual([0, 1, 2]);
        expect(scheduler.lastFrameSteps).toBe(3);
        expect(scheduler.lastFrameTime).toBe(3);
        expect(handle.state).toBe('running');
        expect(handle.progress).toBeCloseTo(3 / 10);

        scheduler.update();
        expect(executed).toEqual([0, 1, 2, 3, 4, 5]);
        expect(handle.progress).toBeCloseTo(6 / 10);

        scheduler.update();
        expect(executed).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
        expect(handle.state).toBe('running');

        // 最后一帧只有 1 步可做，完成后结束
        scheduler.update();
        expect(executed.length).toBe(10);
        expect(handle.state).toBe('done');
        expect(handle.progress).toBe(1);
        expect(scheduler.count).toBe(0);
    });

    it('步数预算耗尽时让出（时间预算不限制）', () =>
    {
        const clock = createFakeClock();
        const scheduler = createTaskScheduler({ timeBudget: 0, stepBudget: 2, now: clock.now });
        const executed: number[] = [];
        const handle = addCostlyGenerator(scheduler, clock, 5, executed);

        scheduler.update();
        expect(executed).toEqual([0, 1]);
        expect(scheduler.lastFrameSteps).toBe(2);

        scheduler.update();
        expect(executed).toEqual([0, 1, 2, 3]);

        scheduler.update();
        expect(executed).toEqual([0, 1, 2, 3, 4]);
        expect(handle.state).toBe('done');
    });

    it('两个预算都为 0 时视为不限制：一帧内跑完全部任务', () =>
    {
        const clock = createFakeClock();
        const scheduler = createTaskScheduler({ timeBudget: 0, stepBudget: 0, now: clock.now });
        const executed: number[] = [];

        addCostlyGenerator(scheduler, clock, 4, executed);
        addCostlyGenerator(scheduler, clock, 3, executed);

        scheduler.update();
        // 7 次 yield = 7 步；两个生成器各多一次收尾推进，故共 9 次推进
        expect(executed.length).toBe(7);
        expect(scheduler.lastFrameSteps).toBe(9);
        expect(scheduler.count).toBe(0);
    });

    it('时间预算极小时每帧仍至少推进 1 步（不会卡死）', () =>
    {
        const clock = createFakeClock();
        // 预算 0.5ms，而每步实际耗时 1ms：任何一步都必然「超预算」
        const scheduler = createTaskScheduler({ timeBudget: 0.5, stepBudget: 0, now: clock.now });
        const executed: number[] = [];
        const handle = addCostlyGenerator(scheduler, clock, 3, executed);

        scheduler.update();
        expect(executed).toEqual([0]);
        expect(scheduler.lastFrameSteps).toBe(1);

        scheduler.update();
        scheduler.update();
        expect(executed).toEqual([0, 1, 2]);
        expect(handle.state).toBe('running');

        // 第 4 帧的收尾推进把生成器置为完成
        scheduler.update();
        expect(handle.state).toBe('done');
    });

    it('整帧任务一次性完成，且同样受预算约束（顺延到下一帧）', () =>
    {
        const clock = createFakeClock();
        const scheduler = createTaskScheduler({ timeBudget: 0, stepBudget: 1, now: clock.now });
        const order: string[] = [];

        scheduler.add({ kind: 'frame', name: 'first', run: () => { clock.tick(); order.push('first'); } });
        scheduler.add({ kind: 'frame', name: 'second', run: () => { clock.tick(); order.push('second'); } });

        scheduler.update();
        expect(order).toEqual(['first']);
        expect(scheduler.count).toBe(1);

        scheduler.update();
        expect(order).toEqual(['first', 'second']);
        expect(scheduler.count).toBe(0);
    });
});

describe('TaskScheduler - 任务生命周期', () =>
{
    it('任务完成后移出队列，句柄保留完成状态与进度', () =>
    {
        const scheduler = createTaskScheduler();
        let runs = 0;
        const handle = scheduler.add({ kind: 'frame', run: () => { runs++; } });

        expect(scheduler.count).toBe(1);
        scheduler.update();

        expect(runs).toBe(1);
        expect(scheduler.count).toBe(0);
        expect(scheduler.getTasks()).toEqual([]);
        expect(handle.state).toBe('done');
        expect(handle.progress).toBe(1);
        expect(handle.doneSteps).toBe(1);
    });

    it('取消待开始任务后不再执行', () =>
    {
        const scheduler = createTaskScheduler();
        let runs = 0;
        const handle = scheduler.add({ kind: 'frame', run: () => { runs++; } });

        expect(handle.cancel()).toBe(true);
        expect(handle.state).toBe('canceled');
        expect(scheduler.count).toBe(0);

        scheduler.update();
        expect(runs).toBe(0);
        // 重复取消返回 false
        expect(handle.cancel()).toBe(false);
    });

    it('运行中的任务可以在步回调里取消自己', () =>
    {
        const scheduler = createTaskScheduler({ stepBudget: 1 });
        let steps = 0;
        let handle: TaskHandle;
        handle = scheduler.add({
            kind: 'step',
            step: () =>
            {
                steps++;
                handle.cancel();

                return false;
            },
        });

        scheduler.update();

        expect(steps).toBe(1);
        expect(handle.state).toBe('canceled');
        expect(scheduler.count).toBe(0);

        // 后续帧不再推进
        scheduler.update();
        expect(steps).toBe(1);
    });

    it('已结束任务 cancel 返回 false 且不改变状态', () =>
    {
        const scheduler = createTaskScheduler();
        const handle = scheduler.add({ kind: 'frame', run: () => undefined });

        scheduler.update();
        expect(handle.state).toBe('done');
        expect(handle.cancel()).toBe(false);
        expect(handle.state).toBe('done');
    });

    it('cancelAll 取消所有未结束任务', () =>
    {
        const scheduler = createTaskScheduler({ stepBudget: 1 });
        let steps = 0;
        const handles = [
            scheduler.add({ kind: 'step', step: () => { steps++; return false; } }),
            scheduler.add({ kind: 'step', step: () => { steps++; return false; } }),
        ];

        scheduler.cancelAll();
        expect(scheduler.count).toBe(0);
        handles.forEach((handle) => expect(handle.state).toBe('canceled'));

        scheduler.update();
        expect(steps).toBe(0);
    });

    it('生成器在第一步之前才被创建（注册不执行任务体）', () =>
    {
        const scheduler = createTaskScheduler();
        let created = 0;
        let ran = 0;

        scheduler.add({
            kind: 'generator',
            generator: function* ()
            {
                created++;
                ran++;
                yield 1;
            },
        });

        expect(created).toBe(0);
        expect(ran).toBe(0);

        scheduler.update();
        expect(created).toBe(1);
        expect(ran).toBe(1);
    });
});

describe('TaskScheduler - 优先级与顺序', () =>
{
    it('按优先级从高到低执行，同优先级按注册顺序', () =>
    {
        const scheduler = createTaskScheduler({ stepBudget: 1 });
        const order: string[] = [];
        const run = (name: string) => () => { order.push(name); };

        scheduler.add({ kind: 'frame', name: 'A', priority: 0, run: run('A') });
        scheduler.add({ kind: 'frame', name: 'B', priority: 10, run: run('B') });
        scheduler.add({ kind: 'frame', name: 'C', priority: 10, run: run('C') });
        scheduler.add({ kind: 'frame', name: 'D', priority: -5, run: run('D') });

        for (let i = 0; i < 4; i++) scheduler.update();

        expect(order).toEqual(['B', 'C', 'A', 'D']);
    });

    it('高优先级任务占满预算时，低优先级任务顺延到下一帧', () =>
    {
        const clock = createFakeClock();
        const scheduler = createTaskScheduler({ timeBudget: 0, stepBudget: 2, now: clock.now });
        const executed: string[] = [];

        scheduler.add({
            kind: 'step',
            name: 'low',
            priority: 0,
            step: () => { executed.push('low'); return true; },
        });
        scheduler.add({
            kind: 'generator',
            name: 'high',
            priority: 100,
            generator: function* ()
            {
                for (let i = 0; i < 3; i++)
                {
                    executed.push('high');
                    yield i;
                }
            },
        });

        scheduler.update();
        expect(executed).toEqual(['high', 'high']);

        scheduler.update();
        // 高优先级任务本帧走完最后一步 + 收尾推进（本帧共 2 步），低优先级仍未开始
        expect(executed).toEqual(['high', 'high', 'high']);
        expect(scheduler.count).toBe(1);

        scheduler.update();
        expect(executed).toEqual(['high', 'high', 'high', 'low']);
        expect(scheduler.count).toBe(0);
    });
});

describe('TaskScheduler - 进度计算', () =>
{
    it('有 totalSteps 时按步数返回 0..1 之间的进度', () =>
    {
        const scheduler = createTaskScheduler({ stepBudget: 1 });
        let done = 0;
        const handle = scheduler.add({
            kind: 'step',
            totalSteps: 4,
            step: () => { done++; return done >= 4; },
        });

        const progress: number[] = [handle.progress];
        for (let i = 0; i < 4; i++)
        {
            scheduler.update();
            progress.push(handle.progress);
        }

        expect(progress).toEqual([0, 0.25, 0.5, 0.75, 1]);
        expect(handle.doneSteps).toBe(4);
        expect(handle.totalSteps).toBe(4);
        expect(handle.state).toBe('done');
    });

    it('没有 totalSteps 时进度只在完成时变成 1', () =>
    {
        const scheduler = createTaskScheduler({ stepBudget: 1 });
        let done = 0;
        const handle = scheduler.add({
            kind: 'step',
            step: () => { done++; return done >= 2; },
        });

        expect(handle.progress).toBe(0);
        scheduler.update();
        expect(handle.progress).toBe(0);

        scheduler.update();
        expect(handle.progress).toBe(1);
        expect(handle.totalSteps).toBeUndefined();
    });

    it('totalSteps 非法时按「不填」处理', () =>
    {
        const scheduler = createTaskScheduler();
        const zero = scheduler.add({ kind: 'frame', totalSteps: 0, run: () => undefined });
        const negative = scheduler.add({ kind: 'frame', totalSteps: -3, run: () => undefined });

        expect(zero.totalSteps).toBeUndefined();
        expect(negative.totalSteps).toBeUndefined();
    });
});

describe('TaskScheduler - 错误处理', () =>
{
    it('任务抛错标记 failed 且不影响同帧其它任务', () =>
    {
        const onError = vi.fn();
        const scheduler = createTaskScheduler({ onError, timeBudget: 0, stepBudget: 0 });
        const error = new Error('boom');
        const executed: string[] = [];

        const broken = scheduler.add({
            kind: 'step',
            step: () => { throw error; },
        });
        scheduler.add({ kind: 'frame', name: 'healthy', run: () => { executed.push('healthy'); } });

        scheduler.update();

        expect(broken.state).toBe('failed');
        expect(broken.error).toBe(error);
        expect(onError).toHaveBeenCalledTimes(1);
        expect(onError).toHaveBeenCalledWith(error, broken);
        expect(executed).toEqual(['healthy']);
        expect(scheduler.count).toBe(0);
    });

    it('生成器创建时抛错同样算失败', () =>
    {
        const scheduler = createTaskScheduler();
        const error = new Error('bad generator');
        const handle = scheduler.add({
            kind: 'generator',
            generator: () => { throw error; },
        });

        scheduler.update();

        expect(handle.state).toBe('failed');
        expect(handle.error).toBe(error);
    });
});

describe('TaskScheduler - 引擎全局实例', () =>
{
    it('getTaskScheduler 幂等，resetTaskScheduler 后重建', () =>
    {
        resetTaskScheduler();
        const first = getTaskScheduler();

        expect(getTaskScheduler()).toBe(first);
        expect(first.timeBudget).toBeGreaterThan(0);
        expect(first.stepBudget).toBeGreaterThan(0);

        resetTaskScheduler();
        expect(getTaskScheduler()).not.toBe(first);
    });
});

describe('TaskScheduler - 与 View 每帧更新对接', () =>
{
    it('viewLogic.submit 每帧推进全局调度器注册的任务', () =>
    {
        resetTaskScheduler();
        const scheduler = getTaskScheduler();
        const executed: string[] = [];

        scheduler.add({
            kind: 'frame',
            name: 'spawn',
            run: () => { executed.push('spawn'); },
        });

        // 最小 View：一块假画布 + 只有 Scene 的 root（相机由 View 自动补默认值）
        const canvas = { width: 64, height: 64, clientWidth: 64, clientHeight: 64 } as unknown as HTMLCanvasElement;
        const view: View = {
            __type__: 'View',
            canvas,
            root: {
                __type__: 'Object3D',
                name: 'root',
                components: [{ __type__: 'Scene' }],
                children: [],
            },
        };
        const viewLogic = logicOrThrow(view);

        expect(executed).toEqual([]);

        // submit getter 内部先 updateView（推进调度器），再求值渲染链
        viewLogic.submit;
        expect(executed).toEqual(['spawn']);
        expect(scheduler.count).toBe(0);
    });
});
