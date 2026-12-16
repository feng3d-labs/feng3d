// vite.config.js
import fg from 'fast-glob';
import { resolve } from 'path';
import { defineConfig } from 'vite';

/**
 * PR 预览最小构建的入口过滤环境变量（由 `scripts/preview-plan.mjs` 规划、`pr-preview.yml` 传入）。
 *
 * 未设置或为空时构建全部示例，行为与 `pages.yml` 的主站构建完全一致。
 * 值为逗号分隔的入口相对路径列表（相对 packages/webgpu/examples，如
 * `src/webgpu/virtualMeshCapabilitySpike/index.html`）。过滤时**始终保留根 `index.html`**：
 * 预览站以 `<app>/index.html` 判断子站是否存在（`scripts/preview-site.mjs` 的 detectApps）。
 */
const PREVIEW_ENTRIES_ENV = 'FENG3D_PREVIEW_ENTRIES';

/** 解析 PR 预览入口过滤列表（未设置 / 为空 → null 表示不过滤）。 */
function getPreviewEntryFilter()
{
    const raw = process.env[PREVIEW_ENTRIES_ENV]?.trim();

    if (!raw) return null;

    const tokens = raw.split(',').map((item) => item.trim()).filter(Boolean);

    return tokens.length > 0 ? tokens : null;
}

/**
 * 按 `FENG3D_PREVIEW_ENTRIES` 过滤 HTML 入口；未设置时原样返回。
 *
 * @param entries 相对 examples 根目录的 html 入口路径
 * @returns 过滤后的入口路径
 */
function filterHtmlEntries(entries)
{
    const filter = getPreviewEntryFilter();

    if (!filter) return entries;

    const selected = new Set();

    for (const token of filter)
    {
        if (!entries.includes(token))
        {
            throw new Error(`${PREVIEW_ENTRIES_ENV} 指定的入口不存在：${token}`);
        }

        selected.add(token);
    }

    if (entries.includes('index.html')) selected.add('index.html');

    return entries.filter((entry) => selected.has(entry));
}

function getHtmlNamesObject()
{
    const entries = filterHtmlEntries(fg.sync(['index.html', 'src/**/*.html'], { dot: true }));

    const obj = entries.reduce((pv, cv) =>
    {
        const ps = cv.split('.');

        if (ps[ps.length - 1] === 'html')
        {
            pv[cv] = resolve(__dirname, cv);
        }

        return pv;
    }, {});

    return obj;
}

function shaderToString()
{
    return {
        name: 'vite-plugin-string',
        async transform(source, id)
        {
            if (!['glsl', 'wgsl', 'vert', 'frag', 'vs', 'fs'].includes(id.split('.').pop())) return;

            const esm = `export default \`${source}\`;`;

            return { code: esm, map: { mappings: '' } };
        },
    };
}

// defineConfig 放在文件末尾：入口表 getHtmlNamesObject() 依赖上方已初始化的常量与函数
export default defineConfig({
    publicDir: 'resources',
    build: {
        rollupOptions: {
            input: getHtmlNamesObject(),
        },
        sourcemap: false,
        minify: true,
        outDir: 'public',
    },
    base: './',
    assetsInclude: ['**/*.gltf'],
    plugins: [
        shaderToString(),
    ],
    worker: {
        // 为worker启用插件
        plugins: [
            shaderToString(),
        ],
    },
});
