import { describe, expect, it } from 'vitest';
import { isStaticPreview } from '../src/preview/staticPreview';

describe('isStaticPreview（issue #990）', () =>
{
    it('识别仓库 Pages 的编辑器预览路径', () =>
    {
        expect(isStaticPreview('/preview/editor/')).toBe(true);
        expect(isStaticPreview('/feng3d/preview/editor/')).toBe(true);
    });

    it('普通编辑器页与相邻示例页不进入只读预览', () =>
    {
        expect(isStaticPreview('/')).toBe(false);
        expect(isStaticPreview('/preview/engine/')).toBe(false);
        expect(isStaticPreview('/preview/editor2/')).toBe(false);
    });
});
