import { describe, expect, it } from 'vitest';
import { TextMetrics } from '../src/text/TextMetrics';

/**
 * TextMetrics 纯逻辑回归（不依赖真实 Canvas，避免 UI 模块只被间接 import、覆盖率虚高）。
 */
describe('TextMetrics', () =>
{
    it('tokenize / trimRight / addLine 处理空白与换行', () =>
    {
        expect(TextMetrics.tokenize('hello world\nnext')).toEqual(['hello', ' ', 'world', '\n', 'next']);
        expect(TextMetrics.tokenize(123 as unknown as string)).toEqual([]);
        expect(TextMetrics.trimRight('abc   ')).toBe('abc');
        expect(TextMetrics.trimRight(123 as unknown as string)).toBe('');
        expect(TextMetrics.addLine('abc  ')).toBe('abc\n');
        expect(TextMetrics.addLine('abc', false)).toBe('abc');
    });

    it('isNewline / isBreakingSpace / collapseSpaces / collapseNewlines', () =>
    {
        expect(TextMetrics.isNewline('\n')).toBe(true);
        expect(TextMetrics.isNewline('\r')).toBe(true);
        expect(TextMetrics.isNewline('a')).toBe(false);
        expect(TextMetrics.isNewline(1 as unknown as string)).toBe(false);
        expect(TextMetrics.isBreakingSpace(' ')).toBe(true);
        expect(TextMetrics.isBreakingSpace('\t')).toBe(true);
        expect(TextMetrics.isBreakingSpace('a')).toBe(false);
        expect(TextMetrics.isBreakingSpace(1 as unknown as string)).toBe(false);
        expect(TextMetrics.collapseSpaces('normal')).toBe(true);
        expect(TextMetrics.collapseSpaces('pre-line')).toBe(true);
        expect(TextMetrics.collapseSpaces('pre')).toBe(false);
        expect(TextMetrics.collapseNewlines('normal')).toBe(true);
        expect(TextMetrics.collapseNewlines('pre-line')).toBe(false);
    });

    it('可重写断词钩子与缓存测量', () =>
    {
        expect(TextMetrics.canBreakWords('token', true)).toBe(true);
        expect(TextMetrics.canBreakWords('token', false)).toBe(false);
        expect(TextMetrics.canBreakChars('a', 'b', 'ab', 0, true)).toBe(true);
        expect(TextMetrics.wordWrapSplit('ab')).toEqual(['a', 'b']);

        let measured = 0;
        const context = {
            measureText: (key: string) =>
            {
                measured++;

                return { width: key.length * 2 };
            },
        } as unknown as CanvasRenderingContext2D;
        const cache: { [key: string]: number } = {};

        expect(TextMetrics.getFromCache('ab', 1, cache, context)).toBe(6);
        expect(TextMetrics.getFromCache('ab', 1, cache, context)).toBe(6);
        expect(measured).toBe(1);
        expect(cache.ab).toBe(6);
    });
});
