import { describe, expect, it, vi } from 'vitest';

import { createBlackboard } from './Blackboard';
import { BehaviorStatus, createBehaviorTree } from './BehaviorTree';
import type { BehaviorAction, BehaviorCondition, BehaviorNodeData } from './BehaviorTree';

/** 固定返回某个状态的行为回调。 */
function actionOf(status: BehaviorStatus): BehaviorAction
{
    return () => status;
}

/** 固定返回某个布尔值的条件回调。 */
function conditionOf(value: boolean): BehaviorCondition
{
    return () => value;
}

describe('Sequence', () =>
{
    it('按顺序 tick，全部成功返回 Success', () =>
    {
        const calls: string[] = [];
        const tree = createBehaviorTree({
            type: 'sequence',
            children: [
                { type: 'action', action: () => { calls.push('a'); return BehaviorStatus.Success; } },
                { type: 'action', action: () => { calls.push('b'); return BehaviorStatus.Success; } },
            ],
        });

        expect(tree.tick()).toBe(BehaviorStatus.Success);
        expect(calls).toEqual(['a', 'b']);
    });

    it('任一子节点失败立即失败，后续子节点本轮不执行', () =>
    {
        const third = vi.fn<BehaviorAction>().mockReturnValue(BehaviorStatus.Success);
        const tree = createBehaviorTree({
            type: 'sequence',
            children: [
                { type: 'action', action: actionOf(BehaviorStatus.Success) },
                { type: 'action', action: actionOf(BehaviorStatus.Failure) },
                { type: 'action', action: third },
            ],
        });

        expect(tree.tick()).toBe(BehaviorStatus.Failure);
        expect(third).not.toHaveBeenCalled();
    });

    it('Running 中断后从断点继续，不重跑已完成的子节点', () =>
    {
        let firstTicks = 0;
        let runningChildTicks = 0;
        const third = vi.fn<BehaviorAction>().mockReturnValue(BehaviorStatus.Success);
        const tree = createBehaviorTree({
            type: 'sequence',
            children: [
                { type: 'action', action: () => { firstTicks += 1; return BehaviorStatus.Success; } },
                {
                    type: 'action',
                    action: () =>
                    {
                        runningChildTicks += 1;

                        return runningChildTicks < 3 ? BehaviorStatus.Running : BehaviorStatus.Success;
                    },
                },
                { type: 'action', action: third },
            ],
        });

        expect(tree.tick()).toBe(BehaviorStatus.Running);
        expect(tree.tick()).toBe(BehaviorStatus.Running);
        expect(tree.tick()).toBe(BehaviorStatus.Success);

        expect(firstTicks).toBe(1);
        expect(runningChildTicks).toBe(3);
        expect(third).toHaveBeenCalledTimes(1);
    });

    it('失败后状态复位，下一次 tick 从头开始', () =>
    {
        let firstTicks = 0;
        const tree = createBehaviorTree({
            type: 'sequence',
            children: [
                { type: 'action', action: () => { firstTicks += 1; return BehaviorStatus.Success; } },
                { type: 'action', action: actionOf(BehaviorStatus.Failure) },
            ],
        });

        tree.tick();
        tree.tick();

        expect(firstTicks).toBe(2);
    });
});

describe('Selector', () =>
{
    it('任一子节点成功立即短路，返回 Success', () =>
    {
        const second = vi.fn<BehaviorAction>().mockReturnValue(BehaviorStatus.Success);
        const third = vi.fn<BehaviorAction>().mockReturnValue(BehaviorStatus.Success);
        const tree = createBehaviorTree({
            type: 'selector',
            children: [
                { type: 'action', action: actionOf(BehaviorStatus.Success) },
                { type: 'action', action: second },
                { type: 'action', action: third },
            ],
        });

        expect(tree.tick()).toBe(BehaviorStatus.Success);
        expect(second).not.toHaveBeenCalled();
        expect(third).not.toHaveBeenCalled();
    });

    it('全部失败返回 Failure', () =>
    {
        const tree = createBehaviorTree({
            type: 'selector',
            children: [
                { type: 'action', action: actionOf(BehaviorStatus.Failure) },
                { type: 'action', action: actionOf(BehaviorStatus.Failure) },
            ],
        });

        expect(tree.tick()).toBe(BehaviorStatus.Failure);
    });

    it('Running 子节点下一次 tick 从断点继续', () =>
    {
        let secondTicks = 0;
        const tree = createBehaviorTree({
            type: 'selector',
            children: [
                { type: 'action', action: actionOf(BehaviorStatus.Failure) },
                {
                    type: 'action',
                    action: () =>
                    {
                        secondTicks += 1;

                        return secondTicks < 2 ? BehaviorStatus.Running : BehaviorStatus.Success;
                    },
                },
                { type: 'action', action: actionOf(BehaviorStatus.Success) },
            ],
        });

        expect(tree.tick()).toBe(BehaviorStatus.Running);
        expect(tree.tick()).toBe(BehaviorStatus.Success);
        expect(secondTicks).toBe(2);
    });

    it('每轮从第一个子节点重新评估，高优先级条件可打断低优先级 Running 分支', () =>
    {
        let canSee = false;
        let chaseTicks = 0;
        const tree = createBehaviorTree({
            type: 'selector',
            children: [
                {
                    type: 'sequence',
                    children: [
                        { type: 'condition', condition: () => canSee },
                        {
                            type: 'action',
                            action: () =>
                            {
                                chaseTicks += 1;

                                return BehaviorStatus.Running;
                            },
                        },
                    ],
                },
                { type: 'action', action: actionOf(BehaviorStatus.Running) },
            ],
        });

        expect(tree.tick()).toBe(BehaviorStatus.Running);
        expect(chaseTicks).toBe(0);

        canSee = true;

        expect(tree.tick()).toBe(BehaviorStatus.Running);
        expect(chaseTicks).toBe(1);
    });
});

describe('Parallel', () =>
{
    it('缺省策略：全部成功才成功', () =>
    {
        const tree = createBehaviorTree({
            type: 'parallel',
            children: [
                { type: 'action', action: actionOf(BehaviorStatus.Success) },
                { type: 'action', action: actionOf(BehaviorStatus.Success) },
            ],
        });

        expect(tree.tick()).toBe(BehaviorStatus.Success);
    });

    it('缺省策略：任一失败立即失败，后续子节点本轮不执行', () =>
    {
        const third = vi.fn<BehaviorAction>().mockReturnValue(BehaviorStatus.Success);
        const tree = createBehaviorTree({
            type: 'parallel',
            children: [
                { type: 'action', action: actionOf(BehaviorStatus.Success) },
                { type: 'action', action: actionOf(BehaviorStatus.Failure) },
                { type: 'action', action: third },
            ],
        });

        expect(tree.tick()).toBe(BehaviorStatus.Failure);
        expect(third).not.toHaveBeenCalled();
    });

    it('成功阈值 2：达到即成功（即使还有子节点在 Running）', () =>
    {
        const second = vi.fn<BehaviorAction>().mockReturnValue(BehaviorStatus.Success);
        const third = vi.fn<BehaviorAction>().mockReturnValue(BehaviorStatus.Success);
        const tree = createBehaviorTree({
            type: 'parallel',
            successThreshold: 2,
            children: [
                { type: 'action', action: actionOf(BehaviorStatus.Running) },
                { type: 'action', action: second },
                { type: 'action', action: third },
            ],
        });

        expect(tree.tick()).toBe(BehaviorStatus.Success);
        expect(second).toHaveBeenCalledTimes(1);
        expect(third).toHaveBeenCalledTimes(1);
    });

    it('失败阈值 2：第一个失败不结束，第二个失败才失败', () =>
    {
        const tree = createBehaviorTree({
            type: 'parallel',
            successThreshold: 2,
            failureThreshold: 2,
            children: [
                { type: 'action', action: actionOf(BehaviorStatus.Failure) },
                { type: 'action', action: actionOf(BehaviorStatus.Success) },
                { type: 'action', action: actionOf(BehaviorStatus.Failure) },
            ],
        });

        expect(tree.tick()).toBe(BehaviorStatus.Failure);
    });

    it('断点恢复：已完成子节点不重复 tick，只继续未完成子节点', () =>
    {
        let firstTicks = 0;
        const second = vi.fn<BehaviorAction>().mockReturnValue(BehaviorStatus.Success);
        let thirdTicks = 0;
        const tree = createBehaviorTree({
            type: 'parallel',
            successThreshold: 3,
            children: [
                {
                    type: 'action',
                    action: () =>
                    {
                        firstTicks += 1;

                        return firstTicks < 2 ? BehaviorStatus.Running : BehaviorStatus.Success;
                    },
                },
                { type: 'action', action: second },
                {
                    type: 'action',
                    action: () =>
                    {
                        thirdTicks += 1;

                        return thirdTicks < 2 ? BehaviorStatus.Running : BehaviorStatus.Success;
                    },
                },
            ],
        });

        expect(tree.tick()).toBe(BehaviorStatus.Running);
        expect(tree.tick()).toBe(BehaviorStatus.Success);

        expect(firstTicks).toBe(2);
        expect(second).toHaveBeenCalledTimes(1);
        expect(thirdTicks).toBe(2);
    });

    it('断点恢复：已失败子节点不重复 tick', () =>
    {
        const first = vi.fn<BehaviorAction>().mockReturnValue(BehaviorStatus.Failure);
        let thirdTicks = 0;
        const tree = createBehaviorTree({
            type: 'parallel',
            successThreshold: 2,
            failureThreshold: 2,
            children: [
                { type: 'action', action: first },
                { type: 'action', action: actionOf(BehaviorStatus.Success) },
                {
                    type: 'action',
                    action: () =>
                    {
                        thirdTicks += 1;

                        return thirdTicks < 2 ? BehaviorStatus.Running : BehaviorStatus.Failure;
                    },
                },
            ],
        });

        expect(tree.tick()).toBe(BehaviorStatus.Running);
        expect(tree.tick()).toBe(BehaviorStatus.Failure);
        expect(first).toHaveBeenCalledTimes(1);
    });

    it('阈值非法时构建报错', () =>
    {
        const children = [
            { type: 'action' as const, action: actionOf(BehaviorStatus.Success) },
            { type: 'action' as const, action: actionOf(BehaviorStatus.Success) },
        ];

        expect(() => createBehaviorTree({ type: 'parallel', successThreshold: 0, children })).toThrow(/successThreshold/);
        expect(() => createBehaviorTree({ type: 'parallel', successThreshold: 3, children })).toThrow(/successThreshold/);
        expect(() => createBehaviorTree({ type: 'parallel', successThreshold: 1.5, children })).toThrow(/successThreshold/);
        expect(() => createBehaviorTree({ type: 'parallel', failureThreshold: 0, children })).toThrow(/failureThreshold/);
        expect(() => createBehaviorTree({ type: 'parallel', failureThreshold: 9, children })).toThrow(/failureThreshold/);
        expect(() => createBehaviorTree({ type: 'parallel', successThreshold: 2, failureThreshold: 2, children })).toThrow(/不能大于/);
    });
});

describe('Inverter', () =>
{
    it('子节点成功 → 失败', () =>
    {
        const tree = createBehaviorTree({
            type: 'inverter',
            child: { type: 'action', action: actionOf(BehaviorStatus.Success) },
        });

        expect(tree.tick()).toBe(BehaviorStatus.Failure);
    });

    it('子节点失败 → 成功', () =>
    {
        const tree = createBehaviorTree({
            type: 'inverter',
            child: { type: 'action', action: actionOf(BehaviorStatus.Failure) },
        });

        expect(tree.tick()).toBe(BehaviorStatus.Success);
    });

    it('子节点 Running 原样透传', () =>
    {
        const tree = createBehaviorTree({
            type: 'inverter',
            child: { type: 'action', action: actionOf(BehaviorStatus.Running) },
        });

        expect(tree.tick()).toBe(BehaviorStatus.Running);
    });
});

describe('Repeater', () =>
{
    it('times=3 时跨 tick 重复三次，最后成功', () =>
    {
        const child = vi.fn<BehaviorAction>().mockReturnValue(BehaviorStatus.Success);
        const tree = createBehaviorTree({
            type: 'repeater',
            times: 3,
            child: { type: 'action', action: child },
        });

        expect(tree.tick()).toBe(BehaviorStatus.Running);
        expect(tree.tick()).toBe(BehaviorStatus.Running);
        expect(tree.tick()).toBe(BehaviorStatus.Success);
        expect(child).toHaveBeenCalledTimes(3);
    });

    it('缺省 times=1 等价于透传一次成功', () =>
    {
        const child = vi.fn<BehaviorAction>().mockReturnValue(BehaviorStatus.Success);
        const tree = createBehaviorTree({
            type: 'repeater',
            child: { type: 'action', action: child },
        });

        expect(tree.tick()).toBe(BehaviorStatus.Success);
        expect(child).toHaveBeenCalledTimes(1);
    });

    it('times=-1 永远重复，每次成功都返回 Running', () =>
    {
        const child = vi.fn<BehaviorAction>().mockReturnValue(BehaviorStatus.Success);
        const tree = createBehaviorTree({
            type: 'repeater',
            times: -1,
            child: { type: 'action', action: child },
        });

        expect(tree.tick()).toBe(BehaviorStatus.Running);
        expect(tree.tick()).toBe(BehaviorStatus.Running);
        expect(tree.tick()).toBe(BehaviorStatus.Running);
        expect(child).toHaveBeenCalledTimes(3);
    });

    it('子节点失败立即失败', () =>
    {
        const child = vi.fn<BehaviorAction>().mockReturnValue(BehaviorStatus.Failure);
        const tree = createBehaviorTree({
            type: 'repeater',
            times: 3,
            child: { type: 'action', action: child },
        });

        expect(tree.tick()).toBe(BehaviorStatus.Failure);
        expect(child).toHaveBeenCalledTimes(1);
    });

    it('子节点 Running 时继续等待，不提前计数', () =>
    {
        let childTicks = 0;
        const tree = createBehaviorTree({
            type: 'repeater',
            times: 2,
            child: {
                type: 'action',
                action: () =>
                {
                    childTicks += 1;

                    if (childTicks === 1) return BehaviorStatus.Running;

                    return BehaviorStatus.Success;
                },
            },
        });

        expect(tree.tick()).toBe(BehaviorStatus.Running);
        expect(tree.tick()).toBe(BehaviorStatus.Running);
        expect(tree.tick()).toBe(BehaviorStatus.Success);
        expect(childTicks).toBe(3);
    });

    it('times 非法时构建报错', () =>
    {
        const child = { type: 'action' as const, action: actionOf(BehaviorStatus.Success) };

        expect(() => createBehaviorTree({ type: 'repeater', times: 0, child })).toThrow(/times/);
        expect(() => createBehaviorTree({ type: 'repeater', times: -2, child })).toThrow(/times/);
        expect(() => createBehaviorTree({ type: 'repeater', times: 1.5, child })).toThrow(/times/);
    });
});

describe('Condition / Action', () =>
{
    it('条件谓词 true → Success，false → Failure', () =>
    {
        const pass = createBehaviorTree({ type: 'condition', condition: conditionOf(true) });
        const block = createBehaviorTree({ type: 'condition', condition: conditionOf(false) });

        expect(pass.tick()).toBe(BehaviorStatus.Success);
        expect(block.tick()).toBe(BehaviorStatus.Failure);
    });

    it('行为回调返回值原样作为节点状态', () =>
    {
        for (const status of [BehaviorStatus.Success, BehaviorStatus.Failure, BehaviorStatus.Running])
        {
            const tree = createBehaviorTree({ type: 'action', action: actionOf(status) });

            expect(tree.tick()).toBe(status);
        }
    });

    it('字符串 condition / action 从注册表解析', () =>
    {
        const condition = vi.fn<BehaviorCondition>().mockReturnValue(true);
        const action = vi.fn<BehaviorAction>().mockReturnValue(BehaviorStatus.Success);
        const tree = createBehaviorTree(
            {
                type: 'sequence',
                children: [
                    { type: 'condition', condition: 'canSee' },
                    { type: 'action', action: 'chase' },
                ],
            },
            { conditions: { canSee: condition }, actions: { chase: action } },
        );

        expect(tree.tick()).toBe(BehaviorStatus.Success);
        expect(condition).toHaveBeenCalledTimes(1);
        expect(action).toHaveBeenCalledTimes(1);
    });

    it('引用了未注册的 condition / action 时构建报错并列出可用名字', () =>
    {
        expect(() => createBehaviorTree(
            { type: 'condition', condition: 'missing' },
            { conditions: { known: conditionOf(true) } },
        )).toThrow(/未注册的条件 "missing".*known/);

        expect(() => createBehaviorTree(
            { type: 'action', action: 'missing' },
            { actions: { known: actionOf(BehaviorStatus.Success) } },
        )).toThrow(/未注册的行为 "missing".*known/);
    });

    it('condition / action 字段缺失或为空字符串时报错', () =>
    {
        const conditionMissing = { type: 'condition' } as unknown as BehaviorNodeData;
        const actionEmpty = { type: 'action', action: '  ' } as unknown as BehaviorNodeData;

        expect(() => createBehaviorTree(conditionMissing)).toThrow(/condition/);
        expect(() => createBehaviorTree(actionEmpty)).toThrow(/action/);
    });

    it('回调返回值类型非法时报错', () =>
    {
        const badCondition = createBehaviorTree({
            type: 'condition',
            condition: (() => 'yes') as unknown as BehaviorCondition,
        });
        const badAction = createBehaviorTree({
            type: 'action',
            action: (() => undefined) as unknown as BehaviorAction,
        });

        expect(() => badCondition.tick()).toThrow(/condition 返回值必须是 boolean/);
        expect(() => badAction.tick()).toThrow(/action 返回值必须是 BehaviorStatus/);
    });

    it('回调收到的上下文包含黑板、节点、tick 序号与 deltaTime', () =>
    {
        const contexts: Array<{ nodeId: string; tickIndex: number; deltaTime: number }> = [];
        const tree = createBehaviorTree({
            type: 'action',
            id: 'probe',
            action: ({ node, tickIndex, deltaTime }) =>
            {
                contexts.push({ nodeId: node.id, tickIndex, deltaTime });

                return BehaviorStatus.Success;
            },
        });

        tree.tick(0.5);
        tree.tick(0.25);

        expect(contexts).toEqual([
            { nodeId: 'probe', tickIndex: 0, deltaTime: 0.5 },
            { nodeId: 'probe', tickIndex: 1, deltaTime: 0.25 },
        ]);
    });

    it('同一棵树内 condition 能读到前面 action 写入的黑板值', () =>
    {
        const tree = createBehaviorTree({
            type: 'sequence',
            children: [
                {
                    type: 'action',
                    action: ({ blackboard }) =>
                    {
                        blackboard.set('ready', true);

                        return BehaviorStatus.Success;
                    },
                },
                {
                    type: 'condition',
                    condition: ({ blackboard }) => blackboard.get<boolean>('ready') === true,
                },
            ],
        });

        expect(tree.tick()).toBe(BehaviorStatus.Success);
    });
});

describe('JSON / 数据声明构建与校验', () =>
{
    it('可以从 JSON.parse 构建嵌套树', () =>
    {
        const json = JSON.stringify({
            type: 'selector',
            name: '根',
            children: [
                { type: 'condition', condition: 'see' },
                { type: 'action', action: 'patrol' },
            ],
        });
        const tree = createBehaviorTree(JSON.parse(json), {
            conditions: { see: conditionOf(false) },
            actions: { patrol: actionOf(BehaviorStatus.Running) },
        });

        expect(tree.root.type).toBe('selector');
        expect(tree.root.name).toBe('根');
        expect(tree.tick()).toBe(BehaviorStatus.Running);
    });

    it('缺省 id 按树内路径生成，显式 id 原样保留', () =>
    {
        const tree = createBehaviorTree({
            type: 'sequence',
            children: [
                { type: 'action', action: actionOf(BehaviorStatus.Success) },
                {
                    type: 'inverter',
                    id: 'custom',
                    child: { type: 'action', action: actionOf(BehaviorStatus.Failure) },
                },
            ],
        });

        expect(tree.root.id).toBe('root');
        expect(tree.getNode('root.0')?.type).toBe('action');
        expect(tree.getNode('custom')?.type).toBe('inverter');
        expect(tree.getNode('custom.child')?.type).toBe('action');
        expect(tree.getNode('missing')).toBeUndefined();
    });

    it('id 重复时报错（含显式 id 与自动路径撞车）', () =>
    {
        expect(() => createBehaviorTree({
            type: 'sequence',
            children: [
                { type: 'action', id: 'dup', action: actionOf(BehaviorStatus.Success) },
                { type: 'action', id: 'dup', action: actionOf(BehaviorStatus.Success) },
            ],
        })).toThrow(/id 重复/);

        expect(() => createBehaviorTree({
            type: 'sequence',
            children: [
                { type: 'action', id: 'root', action: actionOf(BehaviorStatus.Success) },
            ],
        })).toThrow(/id 重复/);
    });

    it('未知节点类型时报错', () =>
    {
        expect(() => createBehaviorTree({ type: 'unknown' } as unknown as BehaviorNodeData)).toThrow(/\.type 必须是/);
    });

    it('子节点缺失、为空或不是对象时报错', () =>
    {
        expect(() => createBehaviorTree({ type: 'sequence' } as unknown as BehaviorNodeData)).toThrow(/children 必须是数组/);
        expect(() => createBehaviorTree({ type: 'sequence', children: [] })).toThrow(/至少需要 1 个子节点/);
        expect(() => createBehaviorTree({
            type: 'sequence',
            children: [null as unknown as BehaviorNodeData],
        })).toThrow(/必须是对象/);
    });

    it('单子节点装饰器缺少 child 时报错', () =>
    {
        expect(() => createBehaviorTree({ type: 'inverter' } as unknown as BehaviorNodeData)).toThrow(/child 不能为空/);
        expect(() => createBehaviorTree({
            type: 'repeater',
            child: 42 as unknown as BehaviorNodeData,
        })).toThrow(/必须是对象/);
    });

    it('非法 name / id 时报错', () =>
    {
        expect(() => createBehaviorTree({
            type: 'action',
            name: 1 as unknown as string,
            action: actionOf(BehaviorStatus.Success),
        })).toThrow(/name 必须是字符串/);
        expect(() => createBehaviorTree({
            type: 'action',
            id: '   ',
            action: actionOf(BehaviorStatus.Success),
        })).toThrow(/id 必须是非空字符串/);
    });

    it('未识别的额外字段被忽略（便于编辑器附加展示信息）', () =>
    {
        const tree = createBehaviorTree({
            type: 'action',
            action: actionOf(BehaviorStatus.Success),
            note: '编辑器备注',
        } as unknown as BehaviorNodeData);

        expect(tree.tick()).toBe(BehaviorStatus.Success);
        expect((tree.root.data as unknown as { note: string }).note).toBe('编辑器备注');
    });
});

describe('BehaviorTree 运行时接口', () =>
{
    it('tickCount 单调递增，reset 归零并清空节点状态', () =>
    {
        const blackboard = createBlackboard({ keep: 1 });
        const tree = createBehaviorTree(
            { type: 'action', action: actionOf(BehaviorStatus.Success) },
            { blackboard },
        );

        tree.tick();
        tree.tick();
        expect(tree.tickCount).toBe(2);
        expect(tree.root.status).toBe(BehaviorStatus.Success);

        tree.reset();

        expect(tree.tickCount).toBe(0);
        expect(tree.root.status).toBeUndefined();
        expect(tree.root.active).toBe(false);
        expect(blackboard.get('keep')).toBe(1);
        expect(tree.blackboard).toBe(blackboard);
    });

    it('短路后未访问的兄弟节点 active=false', () =>
    {
        const tree = createBehaviorTree({
            type: 'selector',
            children: [
                { type: 'action', action: actionOf(BehaviorStatus.Success) },
                { type: 'action', action: actionOf(BehaviorStatus.Running) },
            ],
        });

        tree.tick();

        const snapshot = tree.getSnapshot();

        expect(snapshot.nodes.map((node) => node.id)).toEqual(['root', 'root.0', 'root.1']);
        expect(snapshot.nodes[0].active).toBe(true);
        expect(snapshot.nodes[1].active).toBe(true);
        expect(snapshot.nodes[2].active).toBe(false);
        expect(snapshot.nodes[2].status).toBeUndefined();
    });

    it('getSnapshot 先序、带深度、状态与名字', () =>
    {
        const tree = createBehaviorTree({
            type: 'sequence',
            name: '根',
            children: [
                { type: 'condition', name: '看见', condition: conditionOf(true) },
                {
                    type: 'repeater',
                    name: '重复',
                    times: 2,
                    child: { type: 'action', name: '动作', action: actionOf(BehaviorStatus.Success) },
                },
            ],
        });

        tree.tick();

        const snapshot = tree.getSnapshot();

        expect(snapshot.tickCount).toBe(1);
        expect(snapshot.rootStatus).toBe(BehaviorStatus.Running);
        expect(snapshot.nodes.map((node) => [node.id, node.depth, node.status, node.active])).toEqual([
            ['root', 0, BehaviorStatus.Running, true],
            ['root.0', 1, BehaviorStatus.Success, true],
            ['root.1', 1, BehaviorStatus.Running, true],
            ['root.1.child', 2, BehaviorStatus.Success, true],
        ]);
    });

    it('getRunningNodes 返回所有 Running 节点', () =>
    {
        const tree = createBehaviorTree({
            type: 'parallel',
            successThreshold: 2,
            children: [
                { type: 'action', action: actionOf(BehaviorStatus.Running) },
                { type: 'action', action: actionOf(BehaviorStatus.Running) },
                { type: 'action', action: actionOf(BehaviorStatus.Success) },
            ],
        });

        tree.tick();

        expect(tree.getRunningNodes().map((node) => node.id)).toEqual(['root', 'root.0', 'root.1']);
    });

    it('deltaTime 缺省 0，非法值抛 RangeError', () =>
    {
        const seen: number[] = [];
        const tree = createBehaviorTree({
            type: 'action',
            action: ({ deltaTime }) =>
            {
                seen.push(deltaTime);

                return BehaviorStatus.Success;
            },
        });

        tree.tick();
        expect(seen).toEqual([0]);
        expect(() => tree.tick(-1)).toThrow(RangeError);
        expect(() => tree.tick(Number.NaN)).toThrow(RangeError);
        expect(() => tree.tick(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    });

    it('tick 重入时报错', () =>
    {
        let tree: ReturnType<typeof createBehaviorTree>;
        const context = createBehaviorTree({
            type: 'action',
            action: () =>
            {
                tree.tick();

                return BehaviorStatus.Success;
            },
        });

        tree = context;

        expect(() => tree.tick()).toThrow(/不可重入/);
    });

    it('根节点 parent 为 undefined，子节点 parent 指向父节点', () =>
    {
        const tree = createBehaviorTree({
            type: 'inverter',
            child: { type: 'action', action: actionOf(BehaviorStatus.Success) },
        });

        expect(tree.root.parent).toBeUndefined();
        expect(tree.root.children[0].parent).toBe(tree.root);
        expect(tree.root.children[0].data.type).toBe('action');
    });
});
