import { describe, expect, it } from 'vitest';

import { createBlackboard } from './Blackboard';

describe('Blackboard 键值黑板', () =>
{
    it('初始对象按插入顺序复制，支持泛型读取', () =>
    {
        const blackboard = createBlackboard({ a: 1, b: 'two' });

        expect(blackboard.get<number>('a')).toBe(1);
        expect(blackboard.get<string>('b')).toBe('two');
        expect(blackboard.keys()).toEqual(['a', 'b']);
    });

    it('不存在的键返回 undefined', () =>
    {
        const blackboard = createBlackboard();

        expect(blackboard.get('missing')).toBeUndefined();
        expect(blackboard.has('missing')).toBe(false);
    });

    it('写入会覆盖旧值，删除返回是否成功', () =>
    {
        const blackboard = createBlackboard({ value: 1 });

        blackboard.set('value', 2);
        blackboard.set('other', true);

        expect(blackboard.get('value')).toBe(2);
        expect(blackboard.has('other')).toBe(true);
        expect(blackboard.delete('other')).toBe(true);
        expect(blackboard.delete('other')).toBe(false);
        expect(blackboard.has('other')).toBe(false);
    });

    it('clear 清空全部键值', () =>
    {
        const blackboard = createBlackboard({ a: 1, b: 2 });

        blackboard.clear();

        expect(blackboard.keys()).toEqual([]);
        expect(blackboard.snapshot()).toEqual({});
    });

    it('snapshot 是浅拷贝，修改副本不影响黑板', () =>
    {
        const blackboard = createBlackboard({ a: 1 });
        const snapshot = blackboard.snapshot() as { a: number };

        snapshot.a = 99;

        expect(blackboard.get('a')).toBe(1);
        expect(blackboard.snapshot()).toEqual({ a: 1 });
    });

    it('值可以是对象，取出的是同一引用', () =>
    {
        const state = { hp: 10 };
        const blackboard = createBlackboard({ state });

        expect(blackboard.get<typeof state>('state')).toBe(state);
    });
});
