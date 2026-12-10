import { existsSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import {
    DEFAULT_EXAMPLES_BASE,
    EXAMPLES_MANIFEST_FILE,
    buildExampleUrl,
    countExamples,
    deriveExamplesBase,
    emptyExamplesManifest,
    filterExamplesManifest,
    loadExamplesManifest,
    parseExamplesManifest,
    readExamplesBaseFromSearch,
    resolveExamplesBase,
    summarizeExamples,
} from '../src/examples/examplesManifest';
import type { ExamplesManifest, ManifestFetch } from '../src/examples/examplesManifest';
import {
    EXAMPLES_PLUGIN,
    PANEL_PLUGINS,
    getPanelContributions,
    getPanelContributionsAt,
    installBuiltinPlugins,
    resetPluginState,
    resetPlugins,
    setPluginEnabled,
} from '../src/plugins';
import { en_US } from '../src/utils/i18n/en_US';
import { zh_CN } from '../src/utils/i18n/zh_CN';
import type { LanguageResources } from '../src/utils/i18n';

/** 测试用的规范清单 */
function sampleManifest(): ExamplesManifest
{
    return {
        version: 1,
        categories: [
            {
                name: 'base',
                items: [
                    { name: 'Container3DTest', path: 'src/base/Container3DTest.html' },
                    { name: 'SkyBoxTest', path: 'src/base/SkyBoxTest.html' },
                ],
            },
            {
                name: 'material',
                items: [
                    { name: 'ColorMaterialTest', path: 'src/material/ColorMaterialTest.html' },
                ],
            },
        ],
    };
}

/**
 * 示例浏览（issue #42 阶段 1）。
 *
 * 阶段 1 只做「浏览 + 打开外链」：清单来自示例站构建产物的 `files.json`，
 * 点击按 base URL 拼出示例页链接。这里守的都是不依赖 GPU / 浏览器的纯规则。
 */
describe('示例清单解析', () =>
{
    it('解析规范格式（categories + {name, path}）', () =>
    {
        const manifest = parseExamplesManifest(sampleManifest());

        expect(manifest.version).toBe(1);
        expect(manifest.categories.map((category) => category.name)).toEqual(['base', 'material']);
        expect(manifest.categories[0].items[1]).toEqual({
            name: 'SkyBoxTest',
            path: 'src/base/SkyBoxTest.html',
        });
    });

    it('兼容旧格式 { 分类: [条目名…] } 并推导路径', () =>
    {
        const manifest = parseExamplesManifest({
            base: ['Container3DTest', 'SkyBoxTest'],
            material: ['ColorMaterialTest'],
        });

        expect(manifest.categories.map((category) => category.name)).toEqual(['base', 'material']);
        expect(manifest.categories[0].items[0]).toEqual({
            name: 'Container3DTest',
            path: 'src/base/Container3DTest.html',
        });
    });

    it('规范格式里的字符串条目也按分类推导路径', () =>
    {
        const manifest = parseExamplesManifest({
            categories: [{ name: 'physics', items: ['BoxFallTest'] }],
        });

        expect(manifest.categories[0].items[0].path).toBe('src/physics/BoxFallTest.html');
    });

    it('空清单（{} / categories: []）合法且为空', () =>
    {
        expect(parseExamplesManifest({})).toEqual(emptyExamplesManifest());
        expect(parseExamplesManifest({ categories: [] })).toEqual(emptyExamplesManifest());
    });

    it('非法清单抛错，不把「字段拼错」伪装成「没有示例」', () =>
    {
        expect(() => parseExamplesManifest(null)).toThrow(TypeError);
        expect(() => parseExamplesManifest([])).toThrow(TypeError);
        expect(() => parseExamplesManifest('not-json')).toThrow(TypeError);
        expect(() => parseExamplesManifest({ categories: 'base' })).toThrow(TypeError);
        expect(() => parseExamplesManifest({ base: 'Container3DTest' })).toThrow(TypeError);
    });

    it('丢弃字段缺失的条目，保留合法的', () =>
    {
        const manifest = parseExamplesManifest({
            categories: [{
                name: 'base',
                items: [
                    { name: 'Good', path: 'src/base/Good.html' },
                    { name: '', path: 'src/base/Bad.html' },
                    { path: 'src/base/NoName.html' },
                    '',
                ],
            }],
        });

        expect(manifest.categories[0].items).toEqual([{ name: 'Good', path: 'src/base/Good.html' }]);
    });
});

describe('示例清单过滤', () =>
{
    it('空关键字原样返回（不复制）', () =>
    {
        const manifest = sampleManifest();

        expect(filterExamplesManifest(manifest, '   ')).toBe(manifest);
    });

    it('命中条目名时只保留该条目（大小写不敏感）', () =>
    {
        const filtered = filterExamplesManifest(sampleManifest(), 'skybox');

        expect(filtered.categories).toHaveLength(1);
        expect(filtered.categories[0].name).toBe('base');
        expect(filtered.categories[0].items.map((item) => item.name)).toEqual(['SkyBoxTest']);
    });

    it('命中分类名时保留该分类全部条目', () =>
    {
        const filtered = filterExamplesManifest(sampleManifest(), 'MATERIAL');

        expect(filtered.categories).toHaveLength(1);
        expect(filtered.categories[0].items).toHaveLength(1);
        expect(filtered.categories[0].items[0].name).toBe('ColorMaterialTest');
    });

    it('命中路径也能过滤', () =>
    {
        const filtered = filterExamplesManifest(sampleManifest(), 'src/base');

        expect(filtered.categories.map((category) => category.name)).toEqual(['base']);
        expect(filtered.categories[0].items).toHaveLength(2);
    });

    it('没有命中时返回空清单', () =>
    {
        const filtered = filterExamplesManifest(sampleManifest(), 'no-such-example');

        expect(filtered.categories).toEqual([]);
    });
});

/**
 * 计数摘要（issue #42 评审修正）。
 *
 * 面板标题必须跟着搜索走：无筛选显示「共 N 个」，筛选时显示「筛选后 M 个 / 共 N 个」，
 * 清空关键字后回到「共 N 个」。这里守的是计数规则本身，i18n 只负责套文案。
 */
describe('示例计数摘要（过滤后计数）', () =>
{
    it('countExamples 统计各分类条目数之和', () =>
    {
        expect(countExamples(sampleManifest())).toBe(3);
        expect(countExamples(emptyExamplesManifest())).toBe(0);
    });

    it('无筛选：可见数等于总数，不进入筛选状态', () =>
    {
        expect(summarizeExamples(sampleManifest(), '')).toEqual({ total: 3, visible: 3, filtering: false });
        expect(summarizeExamples(sampleManifest(), '   ')).toEqual({ total: 3, visible: 3, filtering: false });
    });

    it('有筛选：可见数是命中数，总数保持不变', () =>
    {
        expect(summarizeExamples(sampleManifest(), 'skybox')).toEqual({ total: 3, visible: 1, filtering: true });
        expect(summarizeExamples(sampleManifest(), 'MATERIAL')).toEqual({ total: 3, visible: 1, filtering: true });
    });

    it('0 结果：可见数为 0 但仍处于筛选状态（界面显示「没有匹配」）', () =>
    {
        expect(summarizeExamples(sampleManifest(), 'no-such-example')).toEqual({ total: 3, visible: 0, filtering: true });
    });

    it('清空搜索恢复：重新等于总数且退出筛选状态', () =>
    {
        const filtering = summarizeExamples(sampleManifest(), 'skybox');
        expect(filtering.visible).toBeLessThan(filtering.total);

        expect(summarizeExamples(sampleManifest(), '')).toEqual({ total: 3, visible: 3, filtering: false });
    });

    it('中英文都有「筛选后」文案，且占位符与计数摘要字段一致', () =>
    {
        const zh = (zh_CN.examples as LanguageResources).filtered as string;
        const en = (en_US.examples as LanguageResources).filtered as string;

        expect(zh).toContain('{visible}');
        expect(zh).toContain('{total}');
        expect(en).toContain('{visible}');
        expect(en).toContain('{total}');
    });
});

describe('示例链接拼装（相对 / 绝对 base）', () =>
{
    const path = 'src/base/Container3DTest.html';

    it('绝对 URL base（带 / 不带尾斜杠）', () =>
    {
        expect(buildExampleUrl('https://example.com/preview/engine/', path))
            .toBe('https://example.com/preview/engine/src/base/Container3DTest.html');
        expect(buildExampleUrl('https://example.com/preview/engine', path))
            .toBe('https://example.com/preview/engine/src/base/Container3DTest.html');
    });

    it('绝对路径 base 与根路径 base', () =>
    {
        expect(buildExampleUrl('/preview/engine', path)).toBe('/preview/engine/src/base/Container3DTest.html');
        expect(buildExampleUrl('/preview/engine/', path)).toBe('/preview/engine/src/base/Container3DTest.html');
        expect(buildExampleUrl('/', path)).toBe('/src/base/Container3DTest.html');
    });

    it('相对 base 保持相对形式（交给浏览器按当前页解析）', () =>
    {
        expect(buildExampleUrl('../engine/', path)).toBe('../engine/src/base/Container3DTest.html');
        expect(buildExampleUrl('./', path)).toBe('./src/base/Container3DTest.html');
    });

    it('空 base 直接返回相对路径；路径前导斜杠不产生双斜杠', () =>
    {
        expect(buildExampleUrl('', path)).toBe(path);
        expect(buildExampleUrl('   ', path)).toBe(path);
        expect(buildExampleUrl('/preview/engine/', '/src/base/Container3DTest.html'))
            .toBe('/preview/engine/src/base/Container3DTest.html');
    });

    it('清单文件名拼在 base 下', () =>
    {
        expect(buildExampleUrl('/preview/engine/', EXAMPLES_MANIFEST_FILE)).toBe('/preview/engine/files.json');
        expect(buildExampleUrl('../engine/', EXAMPLES_MANIFEST_FILE)).toBe('../engine/files.json');
    });
});

describe('示例 base URL 解析', () =>
{
    it('部署形态：编辑器与示例是兄弟目录', () =>
    {
        expect(deriveExamplesBase('/preview/editor/')).toBe('/preview/engine/');
        expect(deriveExamplesBase('/preview/pr-42/editor/')).toBe('/preview/pr-42/engine/');
        expect(deriveExamplesBase('/preview/editor/index.html')).toBe('/preview/engine/');
    });

    it('不是编辑器部署路径时回落到默认值', () =>
    {
        expect(deriveExamplesBase('/')).toBe(DEFAULT_EXAMPLES_BASE);
        expect(deriveExamplesBase('/preview/editor2/')).toBe(DEFAULT_EXAMPLES_BASE);
    });

    it('查询串 examplesBase 优先于已持久化值与路径推导', () =>
    {
        expect(resolveExamplesBase({
            search: '?examplesBase=http%3A%2F%2Flocalhost%3A3001%2F',
            stored: '../stored/',
            pathname: '/preview/editor/',
        })).toBe('http://localhost:3001/');
    });

    it('没有查询串时用已持久化值，再退到路径推导', () =>
    {
        expect(resolveExamplesBase({ stored: '../stored/', pathname: '/preview/editor/' })).toBe('../stored/');
        expect(resolveExamplesBase({ stored: '   ', pathname: '/preview/editor/' })).toBe('/preview/engine/');
        expect(resolveExamplesBase({ pathname: '/preview/editor/' })).toBe('/preview/engine/');
    });

    it('查询串工具只认非空值', () =>
    {
        expect(readExamplesBaseFromSearch('')).toBeNull();
        expect(readExamplesBaseFromSearch('?examplesBase=')).toBeNull();
        expect(readExamplesBaseFromSearch('?examplesBase=%20')).toBeNull();
        expect(readExamplesBaseFromSearch('?examplesBase=abc/')).toBe('abc/');
    });
});

describe('示例清单加载', () =>
{
    it('成功时按 base 拼出 files.json 并解析', async () =>
    {
        const seen: string[] = [];
        const fakeFetch: ManifestFetch = async (url) =>
        {
            seen.push(url);

            return { ok: true, status: 200, json: async () => sampleManifest() };
        };

        const manifest = await loadExamplesManifest('/preview/engine/', fakeFetch);

        expect(seen).toEqual(['/preview/engine/files.json']);
        expect(manifest.categories).toHaveLength(2);
    });

    it('HTTP 非 2xx 抛错，错误里带 URL 与状态码', async () =>
    {
        const fakeFetch: ManifestFetch = async () => ({ ok: false, status: 404, json: async () => ({}) });

        await expect(loadExamplesManifest('../engine/', fakeFetch))
            .rejects.toThrow('../engine/files.json');
        await expect(loadExamplesManifest('../engine/', fakeFetch))
            .rejects.toThrow('404');
    });

    it('响应不是合法 JSON 时抛错', async () =>
    {
        const fakeFetch: ManifestFetch = async () => ({
            ok: true,
            status: 200,
            json: async () => { throw new SyntaxError('bad json'); },
        });

        await expect(loadExamplesManifest('/preview/engine/', fakeFetch)).rejects.toThrow('不是合法 JSON');
    });
});

/**
 * 面板接线：加一个面板不该需要改 `MainLayout.vue`（插件清单约定）。
 */
describe('示例浏览面板接线（issue #42）', () =>
{
    beforeEach(() =>
    {
        resetPlugins();
        resetPluginState();
        localStorage.clear();
    });

    it('安装内置插件后，示例面板出现在可用面板清单里', () =>
    {
        installBuiltinPlugins();

        const panel = getPanelContributions().find((entry) => entry.id === 'examples');

        expect(panel, '示例面板必须出现在面板清单里').toBeDefined();
        expect(panel?.labelKey).toBe('panels.examples');
        expect(panel?.source).toBe(EXAMPLES_PLUGIN.id);
        expect(typeof panel?.view).toBe('function');
        expect(panel?.order).toBe(3);
        expect(getPanelContributionsAt('project').map((entry) => entry.id))
            .toEqual(expect.arrayContaining(['project', 'console', 'host', 'examples']));
    });

    it('示例面板是独立插件，可以单独关开', () =>
    {
        installBuiltinPlugins();
        expect(PANEL_PLUGINS.map((plugin) => plugin.id)).toContain(EXAMPLES_PLUGIN.id);

        expect(() => setPluginEnabled(EXAMPLES_PLUGIN.id, false)).not.toThrow();
        expect(getPanelContributions().map((panel) => panel.id)).not.toContain('examples');

        expect(() => setPluginEnabled(EXAMPLES_PLUGIN.id, true)).not.toThrow();
        expect(getPanelContributions().map((panel) => panel.id)).toContain('examples');
    });

    it('视图 loader 指向真实存在的 ExamplesView.vue', () =>
    {
        expect(existsSync(new URL('../src/vue-app/views/ExamplesView.vue', import.meta.url))).toBe(true);
        expect(existsSync(new URL('../src/vue-app/views/ExamplesView.ts', import.meta.url))).toBe(true);
    });

    it('面板标签在中英文 i18n 里都有翻译', () =>
    {
        expect((zh_CN.panels as LanguageResources).examples).toBe('示例');
        expect((en_US.panels as LanguageResources).examples).toBe('Examples');
    });
});
