import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildIndexHtml, detectApps, escapeHtml, generatePreviewSite, parseArgs, parseTarget } from '../preview-site.mjs';

/**
 * `scripts/preview-site.mjs` 的判据回归。
 *
 * 它只做两件事：按「目录里真实存在 `<key>/index.html`」列出子站、把 PR 标题安全地写进
 * 入口页与 meta.json。后者是安全相关（PR 标题是用户可控文本），必须逐字符验证转义。
 */
function withOut(fn: (out: string) => void)
{
    const root = mkdtempSync(join(tmpdir(), 'feng3d-preview-site-'));
    const out = join(root, 'preview', 'pr-42');

    mkdirSync(out, { recursive: true });

    try
    {
        fn(out);
    }
    finally
    {
        rmSync(root, { recursive: true, force: true });
    }
}

/**
 * 往预览目录里放一个子站产物。
 *
 * @param out 预览目录
 * @param app 子站目录名（engine / webgpu / editor）
 */
function writeApp(out: string, app: string)
{
    mkdirSync(join(out, app), { recursive: true });
    writeFileSync(join(out, app, 'index.html'), '<!DOCTYPE html>', 'utf8');
}

describe('preview-site：子站检测', () =>
{
    it('只列出目录里真实存在 index.html 的子站，且保持固定顺序', () =>
    {
        withOut((out) =>
        {
            writeApp(out, 'editor');
            writeApp(out, 'engine');

            expect(detectApps(out).map((app) => app.key)).toEqual(['engine', 'editor']);
        });
    });

    it('只有引擎产物时入口页不列 webgpu / editor（未重建且从未构建过）', () =>
    {
        withOut((out) =>
        {
            writeApp(out, 'engine');

            const { apps } = generatePreviewSite({
                out,
                pr: 42,
                sha: 'abcdef1234567890',
                title: '修复渲染',
                builtAt: '2026-02-01T00:00:00Z',
                url: 'https://example.test/preview/pr-42/',
            });

            expect(apps.map((app) => app.key)).toEqual(['engine']);

            const html = readFileSync(join(out, 'index.html'), 'utf8');

            expect(html).toContain('href="engine/"');
            expect(html).not.toContain('href="webgpu/"');
            expect(html).not.toContain('href="editor/"');
        });
    });

    it('一个子站产物都没有 → 抛错（组装逻辑坏掉时要立刻暴露）', () =>
    {
        withOut((out) =>
        {
            expect(() => generatePreviewSite({ out, pr: 42, sha: 'abc', title: 'x' })).toThrow(/没有任何子站产物/);
        });
    });
});

describe('preview-site：meta.json 与入口页', () =>
{
    it('meta.json 含 pr / sha / builtAt / title / apps / url，且是合法 JSON', () =>
    {
        withOut((out) =>
        {
            writeApp(out, 'engine');

            generatePreviewSite({
                out,
                pr: 42,
                sha: 'abcdef1234567890',
                title: '修复渲染',
                builtAt: '2026-02-01T00:00:00Z',
                url: 'https://example.test/preview/pr-42/',
            });

            const meta = JSON.parse(readFileSync(join(out, 'meta.json'), 'utf8'));

            expect(meta).toMatchObject({
                pr: 42,
                sha: 'abcdef1234567890',
                title: '修复渲染',
                builtAt: '2026-02-01T00:00:00Z',
                url: 'https://example.test/preview/pr-42/',
                apps: ['engine'],
            });
        });
    });

    it('★ PR 标题里的 HTML 元字符被转义（防注入）', () =>
    {
        withOut((out) =>
        {
            writeApp(out, 'engine');

            generatePreviewSite({
                out,
                pr: 7,
                sha: 'deadbeef',
                title: '<script>alert("x")</script> & \'quote\'',
                builtAt: '2026-02-01T00:00:00Z',
            });

            const html = readFileSync(join(out, 'index.html'), 'utf8');

            expect(html).not.toContain('<script>alert');
            expect(html).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;quote&#39;');
        });
    });

    it('入口页给出 PR 链接、构建时间与预览入口 URL', () =>
    {
        withOut((out) =>
        {
            writeApp(out, 'engine');

            const html = buildIndexHtml({
                pr: 42,
                sha: 'abcdef1234',
                title: '标题',
                builtAt: '2026-02-01T00:00:00Z',
                url: 'https://example.test/preview/pr-42/',
                apps: detectApps(out),
                repo: 'feng3d-labs/feng3d',
            });

            expect(html).toContain('PR #42');
            expect(html).toContain('https://github.com/feng3d-labs/feng3d/pull/42');
            expect(html).toContain('2026-02-01T00:00:00Z');
            expect(html).toContain('https://example.test/preview/pr-42/');
            expect(html).toContain('abcdef1');
        });
    });

    it('escapeHtml 覆盖 5 个元字符', () =>
    {
        expect(escapeHtml(`&<>"'`)).toBe('&amp;&lt;&gt;&quot;&#39;');
    });

    it('title 缺省时用 `PR #<号>`，避免入口页空白', () =>
    {
        withOut((out) =>
        {
            writeApp(out, 'engine');

            const { meta } = generatePreviewSite({ out, pr: 9, sha: 'abc', title: undefined });

            expect(meta.title).toBe('PR #9');
        });
    });

    it('子站目录存在但没有 index.html（构建失败残留）不被列出', () =>
    {
        withOut((out) =>
        {
            writeApp(out, 'engine');
            mkdirSync(join(out, 'editor'));

            expect(detectApps(out).map((app) => app.key)).toEqual(['engine']);
        });
    });
});

describe('preview-site：目标示例页（issue #1069）', () =>
{
    /** 往预览目录里放一个目标示例页。 */
    function writeExample(out: string, app: string, entry: string)
    {
        const file = join(out, app, ...entry.split('/'));

        mkdirSync(join(file, '..'), { recursive: true });
        writeFileSync(file, '<!DOCTYPE html>', 'utf8');
    }

    it('--target 解析：子站 / 入口路径合法，非法格式与越界路径抛错', () =>
    {
        expect(parseTarget('webgpu:src/webgpu/virtualMeshCapabilitySpike/index.html')).toEqual({
            app: 'webgpu',
            entry: 'src/webgpu/virtualMeshCapabilitySpike/index.html',
        });
        expect(() => parseTarget('nope:src/a.html')).toThrow(/子站必须是/);
        expect(() => parseTarget('webgpu')).toThrow(/<app>:<入口路径>/);
        expect(() => parseTarget('webgpu:../secret.html')).toThrow(/入口路径非法/);
        expect(() => parseTarget('webgpu:src//a.html')).toThrow(/入口路径非法/);
    });

    it('meta.json 记录 targets，入口页额外列出目标示例页直达链接', () =>
    {
        withOut((out) =>
        {
            writeApp(out, 'webgpu');
            writeExample(out, 'webgpu', 'src/webgpu/virtualMeshCapabilitySpike/index.html');

            const result = generatePreviewSite({
                out,
                pr: 1069,
                sha: 'abcdef1234567890',
                title: 'VM 演示',
                builtAt: '2026-02-01T00:00:00Z',
                url: 'https://example.test/preview/pr-1069/',
                targets: ['webgpu:src/webgpu/virtualMeshCapabilitySpike/index.html'],
            });
            const meta = JSON.parse(readFileSync(join(out, 'meta.json'), 'utf8'));
            const html = readFileSync(join(out, 'index.html'), 'utf8');

            expect(result.targets).toEqual([{
                app: 'webgpu',
                entry: 'src/webgpu/virtualMeshCapabilitySpike/index.html',
            }]);
            expect(meta.apps).toEqual(['webgpu']);
            expect(meta.targets).toEqual([{
                app: 'webgpu',
                entry: 'src/webgpu/virtualMeshCapabilitySpike/index.html',
            }]);
            expect(html).toContain('本次构建目标');
            expect(html).toContain('href="webgpu/src/webgpu/virtualMeshCapabilitySpike/index.html"');
            expect(html).toContain('webgpu · virtualMeshCapabilitySpike');
        });
    });

    it('目标示例页产物缺失 → 抛错（构建与规划不一致要立刻暴露）', () =>
    {
        withOut((out) =>
        {
            writeApp(out, 'webgpu');

            expect(() => generatePreviewSite({
                out,
                pr: 42,
                sha: 'abc',
                title: 'x',
                targets: ['webgpu:src/webgpu/missing/index.html'],
            })).toThrow(/缺少目标示例页产物/);
        });
    });

    it('不传 --target 时 meta.targets 为空数组、入口页不出现“本次构建目标”', () =>
    {
        withOut((out) =>
        {
            writeApp(out, 'engine');

            const { meta } = generatePreviewSite({ out, pr: 42, sha: 'abc', title: 'x' });
            const html = readFileSync(join(out, 'index.html'), 'utf8');

            expect(meta.targets).toEqual([]);
            expect(html).not.toContain('本次构建目标');
        });
    });

    it('parseArgs 支持重复 --target 并保留其它参数', () =>
    {
        const options = parseArgs([
            '--out', '.', '--pr', '42', '--sha', 'abc',
            '--target', 'webgpu:src/a/index.html',
            '--target', 'engine:src/material/WaterMaterialTest.html',
        ]);

        expect(options.targets).toEqual([
            'webgpu:src/a/index.html',
            'engine:src/material/WaterMaterialTest.html',
        ]);
        expect(options.pr).toBe('42');
    });
});
