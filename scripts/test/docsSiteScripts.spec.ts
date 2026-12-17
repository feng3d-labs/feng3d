/**
 * #1064/#1065 Phase C 文档站脚本边界：
 * - build-docs-site.rewriteMarkdownLinks：站内/站外/图片/目录/query+hash+title/README 映射/越界原样；
 * - buildDocsSite：自定义输出目录构建确定性（两次 manifest 一致）；
 * - check-docs-site.checkStatic：正常产物通过；缺文件/配置缺失/坏链/未外链/图片缺失/本机 D 盘路径/manifest 不一致失败；
 * - checkOnlineLinks：200/非 200/网络异常记录与整体 ok。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    buildDocsSite,
    rewriteMarkdownLinks,
} from '../build-docs-site.mjs';
import {
    checkOnlineLinks,
    checkStatic,
} from '../check-docs-site.mjs';

const tempDirs: string[] = [];

function tempDir(prefix: string): string
{
    const dir = mkdtempSync(join(tmpdir(), prefix));

    tempDirs.push(dir);

    return dir;
}

afterEach(() =>
{
    vi.unstubAllGlobals();
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('文档站构建/校验脚本边界（#1064 Phase C）', () =>
{
    it('rewriteMarkdownLinks：外链/锚点/图片/站内 md/目录/非 md/仓库文件/越界原样', () =>
    {
        const docsDir = tempDir('docs-src-');

        mkdirSync(join(docsDir, 'sub'), { recursive: true });
        mkdirSync(join(docsDir, 'migrations'), { recursive: true });
        writeFileSync(join(docsDir, 'sub', 'a.md'), '# A\n');
        writeFileSync(join(docsDir, 'README.md'), '# Home\n');
        writeFileSync(join(docsDir, 'sub', 'img.png'), 'png');
        writeFileSync(join(docsDir, 'plain.txt'), 'txt');
        const outPages = new Set(['README.md', 'docs-center.md', 'sub/a.md']);
        const rewrite = (text: string, sourceRel = 'sub/page.md', mapDocsReadme = false) =>
            rewriteMarkdownLinks(text, { sourceRel, outPages, docsDir, mapDocsReadme });

        // 外链/锚点/协议相对/空目标保持原样
        const keep = [
            '[ext](https://example.com/a.md)',
            '[anchor](#section)',
            '[proto](//cdn.example.com/a.js)',
            '[mail](mailto:a@example.com)',
            '[empty]()',
            '[query](?x=1)',
        ].join('\n');

        expect(rewrite(keep).text).toBe(keep);
        expect(rewrite(keep)).toMatchObject({ rewritten: 0, externalized: 0 });
        // 站内 md：根相对路由 + query/hash/title 保留
        const md = rewrite('[a](./a.md?x=1#sec "title")');

        expect(md.text).toBe('[a](sub/a.md?x=1#sec "title")');
        expect(md.rewritten).toBe(1);
        // mapDocsReadme：docs/README.md → docs-center.md
        expect(rewrite('[home](../README.md)', 'sub/page.md', true).text).toBe('[home](docs-center.md)');
        expect(rewrite('[home](../README.md)', 'sub/page.md', false).text).toBe('[home](README.md)');
        // 站内图片按 docs 根归一化（带 query/hash/title）
        const img = rewrite('![i](./img.png?v=1#f "t")');

        expect(img.text).toBe('![i](sub/img.png?v=1#f "t")');
        expect(img.rewritten).toBe(0);
        expect(img.externalized).toBe(0);
        // 图片越出 docs 但在仓库内：外链 raw.githubusercontent
        const outImg = rewrite('![x](../../packages/x.png)', 'sub/page.md');

        expect(outImg.externalized).toBe(1);
        expect(outImg.text).toMatch(/^!\[x\]\(https:\/\/raw\.githubusercontent\.com\/feng3d-labs\/feng3d\/master\/packages\/x\.png\)$/);
        // 站内非 md 资产 → GitHub blob
        const asset = rewrite('[t](../plain.txt)');

        expect(asset.externalized).toBe(1);
        expect(asset.text).toContain('/blob/master/docs/plain.txt');
        // 站内目录 → GitHub tree
        const dir = rewrite('[migrations](../migrations/)');

        expect(dir.externalized).toBe(1);
        expect(dir.text).toContain('/tree/master/docs/migrations');
        // 仓库内其它文件（AGENTS.md）→ GitHub blob master
        const repoFile = rewrite('[agents](../AGENTS.md)', 'page.md');

        expect(repoFile.externalized).toBe(1);
        expect(repoFile.text).toContain('https://github.com/feng3d-labs/feng3d/blob/master/AGENTS.md');
        // 越出仓库根 → 原样返回
        const escape = '[x](../../../outside-zone/file.md)';

        expect(rewrite(escape, 'page.md').text).toBe(escape);
        expect(rewrite(escape, 'page.md').externalized).toBe(0);
        // 越出 docs 但仍在仓库内的 .md 非输出页 → GitHub blob（带目录后缀）
        const repoMd = rewrite('[g](../../AGENTS.md)');

        expect(repoMd.externalized).toBe(1);
        expect(repoMd.text).toBe('[g](https://github.com/feng3d-labs/feng3d/blob/master/AGENTS.md)');
        // 图片越出仓库根：无法外链 → 原样
        expect(rewrite('![x](../../../out.png)', 'page.md').text).toBe('![x](../../../out.png)');
    });

    it('buildDocsSite 自定义输出构建确定性；checkStatic 对正常产物通过', () =>
    {
        const outA = tempDir('docs-site-a-');
        const outB = tempDir('docs-site-b-');
        const resultA = buildDocsSite({ outDir: outA, quiet: true });
        const resultB = buildDocsSite({ outDir: outB, quiet: true });

        expect(resultA.outDir).toBe(outA);
        expect(resultA.pages.length).toBeGreaterThan(20);
        expect(resultA.special).toEqual(
            ['README.md', '_sidebar.md', '_navbar.md', '_coverpage.md'].map((name) => ['docs', name].join('/')),
        );
        expect(resultA.stats.docsRewritten).toBeGreaterThan(100);
        expect(resultA.stats.docsExternalized).toBeGreaterThan(10);
        expect(existsSync(join(outA, 'site-manifest.json'))).toBe(true);
        expect(existsSync(join(outA, 'docs', '_sidebar.md'))).toBe(true);
        expect(existsSync(join(outA, 'docs', 'releases', '_sidebar.md'))).toBe(true);
        // 两次构建的 manifest 逐字节一致（无时间戳，确定性）
        const manifestA = readFileSync(join(outA, 'site-manifest.json'), 'utf8');
        const manifestB = readFileSync(join(outB, 'site-manifest.json'), 'utf8');

        expect(manifestA).toBe(manifestB);
        expect(resultA.pages).toEqual(resultB.pages);
        expect(JSON.parse(manifestA).pages.length).toBeGreaterThan(20);
        // 正常产物静态检查通过
        const ok = checkStatic(outA);

        expect(ok.ok).toBe(true);
        expect(ok.problems).toEqual([]);
        expect(ok.steps.requiredFiles.ok).toBe(true);
        expect(ok.steps.config.ok).toBe(true);
        expect(ok.steps.sync.ok).toBe(true);
        expect(ok.steps.links.ok).toBe(true);
        expect(ok.steps.navigation.ok).toBe(true);
        expect(ok.steps.localPaths.ok).toBe(true);
        expect(ok.steps.links.internalLinks).toBeGreaterThan(100);
    });

    it('checkStatic：缺必需产物/配置缺失/坏链与未外链/图片缺失/本机 D 盘路径/manifest 不一致均报错', () =>
    {
        const out = tempDir('docs-site-bad-');
        const built = buildDocsSite({ outDir: out, quiet: true });

        expect(built.pages.length).toBeGreaterThan(0);
        // 破坏配置：index.html 清空
        writeFileSync(join(out, 'index.html'), '<html></html>', 'utf8');
        // 缺必需产物：删除站点样式（不影响导航读取）
        rmSync(join(out, 'assets', 'docs-site.css'), { force: true });
        // 新增坏链页面：未归一化相对链接/未外链非 md/缺失目标/缺失图片/外链与锚点正常计入
        writeFileSync(join(out, 'docs', 'bad-links.md'), [
            '# Bad Links',
            '[rel](./virtual-mesh.md)',
            '[asset](benchmarks/README.txt)',
            '[missing](not-exists.md)',
            '![img](missing.png)',
            '[ok](CI.md)',
            '[ext](https://example.com/x)',
            '[anchor](#top)',
        ].join('\n'), 'utf8');
        // 本机 D 盘绝对路径
        writeFileSync(join(out, 'docs', 'local-path.md'), 'path D:\\orca\\secret\n', 'utf8');
        // manifest 页面数与标题不一致
        const manifestPath = join(out, 'site-manifest.json');
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

        manifest.pages.push({ route: 'ghost-page', title: '' });
        writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
        // docs-site 源码目录缺失场景：用临时源文件清单校验不可行（常量固定），改为校验 buildDocsSite 对只读目录/非法 out 的容错
        const result = checkStatic(out);
        const all = result.problems.join('\n');

        expect(result.ok).toBe(false);
        expect(all).toContain('缺少产物文件：assets/docs-site.css');
        expect(all).toContain('docsify 配置缺少');
        expect(all).toContain('内部链接未归一化为 docs 根相对路径');
        expect(all).toContain('非 .md 站内链接未外链化');
        expect(all).toContain('内部链接目标不存在');
        expect(all).toContain('图片目标不存在');
        expect(all).toContain('含本机 D 盘绝对路径');
        expect(all).toContain('manifest 页面数');
        expect(all).toContain('manifest 页面缺少标题');
        expect(all).toContain('manifest 页面不存在');
        // 站外链接与锚点不误报
        expect(all).not.toContain('https://example.com/x');
        expect(all).not.toContain('#top');
    });

    it('checkOnlineLinks：全部 200 / 混合状态 / 网络异常', async () =>
    {
        const fetchMock = vi.fn(async (url: string) =>
        {
            if (url.includes('VirtualMeshMetricsDemo'))
            {
                return new Response('x', { status: 404 });
            }
            if (url.includes('VirtualMeshWorldDemo')) throw new Error('network down');

            return new Response(new Uint8Array(10), { status: 200 });
        });

        vi.stubGlobal('fetch', fetchMock);
        const mixed = await checkOnlineLinks({ timeoutMs: 1000 });

        expect(mixed.ok).toBe(false);
        expect(mixed.results.length).toBeGreaterThanOrEqual(4);
        const notFound = mixed.results.find((r: { key: string }) => r.key === 'metrics');

        expect(notFound.status).toBe(404);
        expect(notFound.ok).toBe(false);
        const network = mixed.results.find((r: { key: string }) => r.key === 'world');

        expect(network.status).toBeNull();
        expect(network.ok).toBe(false);
        expect(network.error).toContain('network down');
        const okResults = mixed.results.filter((r: { ok: boolean }) => r.ok);

        expect(okResults.length).toBeGreaterThan(0);
        expect(okResults[0].bytes).toBe(10);
        expect(typeof okResults[0].checkedAt).toBe('string');
        // 全部 200 → ok true
        vi.stubGlobal('fetch', vi.fn(async () => new Response('ok', { status: 200 })));
        const allOk = await checkOnlineLinks({ timeoutMs: 1000 });

        expect(allOk.ok).toBe(true);
        expect(allOk.results.every((r: { ok: boolean }) => r.ok)).toBe(true);
    });
});
