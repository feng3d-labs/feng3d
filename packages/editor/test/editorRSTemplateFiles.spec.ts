import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { templateurls, writeTemplateFilesTo } from '../src/assets/EditorRS';

/**
 * 新建项目的**模板拷贝链**（#619）。
 *
 * ## 它守的是哪条断路
 *
 * `writeTemplateFilesTo()` 对 `templateurls` 逐项 `loadText(url)`，而 `Loader.loadText`
 * 一失败就 **reject** —— 只要清单里有一项源文件在模板目录里不存在，`Promise.all` 整条失败，
 * "新建项目 / 升级项目"当场失败。模板现代化删掉 `libs/` 之后，清单里那 6 条 `libs/*`
 * 仍然挂着，于是每个新项目都建不出来。这里用**注入的 mock loader** 复现真实请求序列，
 * 把"清单悬空"直接变成测试失败——而不是等用户在浏览器里看到"新建项目失败"。
 */

const TEMPLATE_DIR = fileURLToPath(new URL('../resource/template/', import.meta.url));

/** 模板清单的源路径前缀（`templateurls` 第一项，相对编辑器页面） */
const TEMPLATE_URL_PREFIX = './resource/template/';

/**
 * 把清单里的源 URL 换回模板目录内的相对路径。
 *
 * @param url 清单里的源 URL
 * @returns 模板目录内相对路径
 */
function toTemplatePath(url: string): string
{
    return url.startsWith(TEMPLATE_URL_PREFIX) ? url.slice(TEMPLATE_URL_PREFIX.length) : url;
}

describe('新建项目模板拷贝（#619）', () =>
{
    it('★ 清单里每一项都真实存在，拷贝不会请求不存在的文件', async () =>
    {
        const requested: string[] = [];
        const written: string[] = [];

        /**
         * mock loader：与 `Loader.loadText` 同判据 —— 文件不存在就 reject。
         *
         * @param url 源 URL
         * @returns 文件内容
         */
        const loadText = async (url: string): Promise<string> =>
        {
            requested.push(url);

            const templatePath = toTemplatePath(url);

            if (!existsSync(resolve(TEMPLATE_DIR, templatePath)))
            {
                throw new Error(`${url} 加载失败：（模板目录里没有 ${templatePath}）`);
            }

            return `// ${templatePath}`;
        };

        const fs = {
            exists: async () => false,
            writeString: async (path: string) =>
            {
                written.push(path);
            },
        };

        await writeTemplateFilesTo(fs, loadText);

        // 请求数 = 清单长度（`exists` 恒 false，所以 createOnly 项也都会写）
        expect(requested).toHaveLength(templateurls.length);
        expect(written).toEqual(templateurls.map(([, target]) => target));

        // 全清单只剩"真实存在"的项：再显式钉一次"一个悬空项都没有"
        expect(requested.filter((url) => !existsSync(resolve(TEMPLATE_DIR, toTemplatePath(url))))).toEqual([]);
    });

    it('★ 清单里不再有 `libs/` 条目（引擎依赖统一来自 package.json）', () =>
    {
        const libsUrls = templateurls.map(([url]) => url).filter((url) => url.includes('/libs/'));

        expect(libsUrls).toEqual([]);
        expect(existsSync(resolve(TEMPLATE_DIR, 'libs')), '模板里不该再有 libs/ 引擎快照目录').toBe(false);
    });

    it('★ 模板 index.html 提供 app.js 需要的 `<canvas id="webgpu">`', () =>
    {
        const html = readFileSync(resolve(TEMPLATE_DIR, 'index.html'), 'utf8');

        // app.js 里 `if (!canvas) throw …`；没有这块画布，新项目启动即失败
        expect(html).toMatch(/<canvas[^>]*\bid=["']webgpu["'][^>]*>/);
    });
});
