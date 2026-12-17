import { describe, expect, it } from 'vitest';
import { lazy } from '../src/Types';

describe('@feng3d/polyfill lazy.getvalue', () =>
{
    it('工厂函数按需求值，普通值原样返回', () =>
    {
        let calls = 0;
        const factory = () =>
        {
            calls++;

            return 42;
        };

        expect(lazy.getvalue(factory)).toBe(42);
        expect(calls).toBe(1);
        expect(lazy.getvalue(7)).toBe(7);
        expect(lazy.getvalue('text')).toBe('text');
        expect(calls).toBe(1);
    });
});
