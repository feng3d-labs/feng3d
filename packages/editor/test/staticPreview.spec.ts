import { describe, expect, it } from 'vitest';
import { isStaticPreview } from '../src/preview/staticPreview';

describe('isStaticPreview（issue #990）', () =>
{
    it('识别仓库 Pages 的编辑器预览路径', () =>
    {
        expect(isStaticPreview('/preview/editor/')).toBe(true);
        expect(isStaticPreview('/feng3d/preview/editor/')).toBe(true);
    });

    it('识别 PR 预览站的编辑器预览路径（preview/pr-<号>/editor/）', () =>
    {
        expect(isStaticPreview('/preview/pr-42/editor/')).toBe(true);
        expect(isStaticPreview('/preview/pr-42/editor/index.html')).toBe(true);
        expect(isStaticPreview('/feng3d-previews/preview/pr-7/editor/')).toBe(true);
    });

    it('普通编辑器页与相邻示例页不进入只读预览', () =>
    {
        expect(isStaticPreview('/')).toBe(false);
        expect(isStaticPreview('/preview/engine/')).toBe(false);
        expect(isStaticPreview('/preview/editor2/')).toBe(false);
        // PR 预览里只有 editor 子站进只读模式，同级的 engine / webgpu 不进
        expect(isStaticPreview('/preview/pr-42/engine/')).toBe(false);
        expect(isStaticPreview('/preview/pr-42/editor2/')).toBe(false);
        expect(isStaticPreview('/preview/pr-42/webgpu/')).toBe(false);
    });
});
