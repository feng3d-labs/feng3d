import { defineConfig, type Plugin } from 'vite';
import fg from 'fast-glob';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeVgc1 } from '../../../tools/vgm-offline/vgc-codec.mjs';
import { createStaticRangeHandler } from '../../../tools/vgm-offline/range-server.mjs';
// 直接从源码相对引入：error-logger 是在 vite 配置加载时（Node 环境）运行的插件，
// 不能走 package.json 入口（其指向 .ts 源码，Node 无法直接执行）。
// 相对引入会被 vite 的 esbuild 配置打包器内联转译，无需构建 lib/。
import { errorLoggerPlugin } from '../../error-logger/src/index.ts';

const __dirname = fileURLToPath(new URL('.', import.meta.url));

/** 需要转成字符串模块的着色器文件后缀 */
const SHADER_EXTENSIONS = ['glsl', 'wgsl', 'vert', 'frag', 'vs', 'fs'];

/**
 * 本仓 workspace 子包名（`@feng3d/<name>`），仅收录 `packages/<name>/src/index.ts` 真实存在的包。
 *
 * 这些包一律按源码参与 dev/build，不交给依赖预构建——避免嵌套 node_modules 里的
 * 历史 dist 副本被预构建后遮蔽源码。
 */
function getWorkspacePackageNames(): string[]
{
    return readdirSync(resolve(__dirname, '../..'), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => `@feng3d/${entry.name}`)
        .filter((name) => existsSync(resolve(__dirname, `../../${name.slice('@feng3d/'.length)}/src/index.ts`)));
}

/**
 * PR 预览最小构建的入口过滤环境变量（由 `scripts/preview-plan.mjs` 规划、`pr-preview.yml` 传入）。
 *
 * 未设置或为空时构建全部示例，行为与 `pages.yml` 的主站构建完全一致。
 * 值为逗号分隔的入口相对路径列表（相对 packages/feng3d/examples，如 `src/material/WaterMaterialTest.html`）。
 * 过滤时**始终保留根 `index.html`**：预览站以 `<app>/index.html` 判断子站是否存在
 * （`scripts/preview-site.mjs` 的 detectApps），且它是子站的入口页。
 */
const PREVIEW_ENTRIES_ENV = 'FENG3D_PREVIEW_ENTRIES';

/**
 * 解析 PR 预览入口过滤列表（未设置 / 为空 → `null` 表示不过滤）。
 *
 * @returns {string[] | null} 入口路径列表或 `null`
 */
function getPreviewEntryFilter(): string[] | null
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
 * @returns {string[]} 过滤后的入口路径
 * @throws {Error} 过滤列表里出现不存在的入口时抛出（避免静默退化成全量或空构建）
 */
function filterHtmlEntries(entries: string[]): string[]
{
    const filter = getPreviewEntryFilter();

    if (!filter) return entries;

    const selected = new Set<string>();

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

/**
 * 示例页面入口表（index.html + src 下全部示例 html）。
 *
 * 同时供 build.rollupOptions.input 与 optimizeDeps.entries 使用：Vite 6 在 dev 启动时
 * 按 build.rollupOptions.input 扫描依赖，两者保持一致才能保证「dev 扫描到的入口」
 * 与「build 会构建的入口」是同一批（任一示例 import 了不存在的导出，dev 启动即报错）。
 */
function getHtmlEntries(): Record<string, string>
{
    const entries = filterHtmlEntries(fg.sync(['index.html', 'src/**/*.html'], { dot: true, cwd: __dirname }));

    const obj: Record<string, string> = {};

    for (const entry of entries)
    {
        obj[entry] = resolve(__dirname, entry);
    }

    return obj;
}

/** 示例清单文件名（构建产物根目录；编辑器「示例浏览」按它读取） */
const EXAMPLES_MANIFEST_FILE = 'files.json';

/** 清单里的一条示例 */
interface ExamplesManifestItem
{
    readonly name: string;
    readonly path: string;
}

/** 清单里的一个分类 */
interface ExamplesManifestCategory
{
    readonly name: string;
    readonly items: readonly ExamplesManifestItem[];
}

/**
 * 按**源码目录**生成最小示例清单（项目里没有现成的 files.json/tags.json 时用它）。
 *
 * 来源就是 {@link getHtmlEntries} 扫到的 `src/<分类>/<文件>.html`：
 * 分类取 `src/` 下的第一段目录，条目名取文件名（不含 `.html`），`path` 是
 * **相对示例站根**的页面路径。分类与条目都按名字排序，保证同一份源码每次生成的
 * `files.json` 完全一致（避免无意义的产物 diff）。
 *
 * @param entries 相对示例根目录的 html 入口路径
 * @returns 清单 JSON 文本
 */
function buildExamplesManifest(entries: readonly string[]): string
{
    const byCategory = new Map<string, ExamplesManifestItem[]>();

    for (const entry of entries)
    {
        const matched = /^src\/([^/]+)\/(.+)\.html$/.exec(entry);
        if (!matched) continue;

        const category = matched[1];
        const relative = matched[2];
        const name = relative.split('/').pop() as string;
        const items = byCategory.get(category) ?? [];
        items.push({ name, path: `src/${category}/${relative}.html` });
        byCategory.set(category, items);
    }

    const categories: ExamplesManifestCategory[] = [...byCategory.keys()]
        .sort((a, b) => a.localeCompare(b))
        .map((name) => ({
            name,
            items: (byCategory.get(name) ?? []).sort((a, b) => a.name.localeCompare(b.name)),
        }));

    return `${JSON.stringify({ version: 1, categories }, null, 2)}\n`;
}

/**
 * 生成并分发示例清单 `files.json`。
 *
 * - **dev**：中间件在每次请求时重新扫源码，改完示例目录刷新编辑器即可看到新条目；
 * - **build**：作为独立 asset 写进构建产物根目录（与 `src/<分类>/<文件>.html`
 *   的页面路径对齐，Pages 上就是 `/preview/engine/files.json`）。
 *
 * 为什么在示例站生成、而不是编辑器直接读源码目录：编辑器部署在独立的静态子站
 * （`/preview/editor/`），运行时只能通过网络拿清单；把「源码 → 清单」放在拥有源码的
 * 示例构建里，两边都不需要跨包 import。
 */
function examplesManifestPlugin(): Plugin
{
    let manifest = '';

    const refresh = (): string =>
    {
        manifest = buildExamplesManifest(Object.keys(getHtmlEntries()));

        return manifest;
    };

    return {
        name: 'examples-manifest',
        configureServer(server)
        {
            server.middlewares.use((req, res, next) =>
            {
                if ((req.url ?? '').split('?')[0] !== `/${EXAMPLES_MANIFEST_FILE}`)
                {
                    next();

                    return;
                }

                res.setHeader('Content-Type', 'application/json; charset=utf-8');
                res.setHeader('Cache-Control', 'no-store');
                res.end(refresh());
            });
        },
        generateBundle()
        {
            this.emitFile({ type: 'asset', fileName: EXAMPLES_MANIFEST_FILE, source: refresh() });
        },
    };
}

/** 虚拟几何资产清单（示例页据此选择完整资产或预览轻量资产，避免对缺失的完整资产发起 404 探测） */
const VIRTUAL_MESH_MANIFEST_PATH = 'virtual-mesh/manifest.json';

/**
 * 生成并分发虚拟几何资产清单 `virtual-mesh/manifest.json`。
 *
 * 扫描 `resources/virtual-mesh/*.vgm`：dev 下每次请求重新扫描（本地放入 `citadel_1024.vgm` 后刷新即可），
 * build 时把扫描结果写入产物（PR 预览/Pages 只含入库的 `citadel_128.vgm`，示例页直接加载预览资产、零 404 探测）。
 */
function virtualMeshAssetManifestPlugin(): Plugin
{
    const assetsDir = resolve(__dirname, 'resources', 'virtual-mesh');

    const buildManifest = (): string =>
    {
        const assets = existsSync(assetsDir)
            ? readdirSync(assetsDir).filter((name) => name.endsWith('.vgm')).sort()
            : [];

        return `${JSON.stringify({ version: 1, assets }, null, 2)}\n`;
    };

    return {
        name: 'virtual-mesh-asset-manifest',
        configureServer(server)
        {
            server.middlewares.use((req, res, next) =>
            {
                if ((req.url ?? '').split('?')[0] !== `/${VIRTUAL_MESH_MANIFEST_PATH}`)
                {
                    next();

                    return;
                }

                res.setHeader('Content-Type', 'application/json; charset=utf-8');
                res.setHeader('Cache-Control', 'no-store');
                res.end(buildManifest());
            });
        },
        generateBundle()
        {
            this.emitFile({ type: 'asset', fileName: VIRTUAL_MESH_MANIFEST_PATH, source: buildManifest() });
        },
    };
}

/**
 * #1059 流式虚拟几何演示支持：
 * - dev/preview 中间件为 `/virtual-mesh/*` 提供 HTTP Range 206（`Range: bytes=...` 与 `?r=start-end`）；
 * - dev 下按需把 `resources/virtual-mesh/<name>.vgm` 编码为 VGC1 分片 `<name>.vgc`（进程内缓存）；
 * - build 时把小资产（<= 8 MiB，入库的 `citadel_128.vgm`）编码为 `.vgc` 产物（Pages/预览站可直接 Range 加载；
 *   大资产不入库、不在普通构建中编码，本地演示可在 dev 下按需编码）。
 */
function virtualMeshStreamingPlugin(): Plugin
{
    const resourcesDir = resolve(__dirname, 'resources');
    const assetsDir = resolve(resourcesDir, 'virtual-mesh');
    const vgcCache = new Map<string, Uint8Array>();
    const MAX_BUILD_VGC_SOURCE_BYTES = 8 * 1024 * 1024;
    let outDir = resolve(__dirname, 'public');

    const encodeVgmToVgc = (vgmName: string): Uint8Array | null =>
    {
        const cached = vgcCache.get(vgmName);

        if (cached) return cached;
        const vgmPath = resolve(assetsDir, vgmName);

        if (!existsSync(vgmPath)) return null;
        const bytes = readFileSync(vgmPath);
        const { buffer } = encodeVgc1(bytes, { pagesPerSlice: 4 });
        const out = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength).slice();

        vgcCache.set(vgmName, out);

        return out;
    };

    const makeHandler = (rootDir: string, produceOnDemand: boolean) => createStaticRangeHandler({
        root: rootDir,
        enableRange: true,
        queryRange: true,
        produce: produceOnDemand
            ? (pathname: string) =>
            {
                if (!pathname.startsWith('/virtual-mesh/') || !pathname.endsWith('.vgc')) return null;
                const name = pathname.slice('/virtual-mesh/'.length);

                if (name.includes('/') || name.includes('..')) return null;
                const bytes = encodeVgmToVgc(`${name.slice(0, -4)}.vgm`);

                return bytes ? { bytes, contentType: 'application/octet-stream' } : null;
            }
            : undefined,
    });

    const attach = (middlewares: { use: (fn: (req: any, res: any, next: () => void) => void) => void }, handler: ReturnType<typeof createStaticRangeHandler>): void =>
    {
        middlewares.use((req, res, next) =>
        {
            const pathname = (req.url ?? '').split('?')[0];

            if (!pathname.startsWith('/virtual-mesh/') || pathname === `/${VIRTUAL_MESH_MANIFEST_PATH}`)
            {
                next();

                return;
            }
            handler(req, res, next);
        });
    };

    return {
        name: 'virtual-mesh-streaming-range',
        configResolved(config)
        {
            outDir = resolve(config.root, config.build.outDir);
        },
        configureServer(server)
        {
            attach(server.middlewares, makeHandler(resourcesDir, true));
        },
        configurePreviewServer(server)
        {
            attach(server.middlewares, makeHandler(outDir, false));
        },
        generateBundle()
        {
            const names = existsSync(assetsDir) ? readdirSync(assetsDir).filter((n) => n.endsWith('.vgm')).sort() : [];

            for (const vgmName of names)
            {
                const vgmPath = resolve(assetsDir, vgmName);
                const size = statSync(vgmPath).size;

                if (size > MAX_BUILD_VGC_SOURCE_BYTES) continue;
                const bytes = encodeVgmToVgc(vgmName);

                if (!bytes) continue;
                this.emitFile({ type: 'asset', fileName: `virtual-mesh/${vgmName.slice(0, -4)}.vgc`, source: bytes });
            }
        },
    };
}

/** 把着色器文件（*.glsl / *.wgsl / ...）转成 `export default \`...\`` 模块 */
function shaderToString(): Plugin
{
    return {
        name: 'vite-plugin-string',
        async transform(source, id)
        {
            if (!SHADER_EXTENSIONS.includes(id.split('.').pop())) return;

            const esm = `export default \`${source}\`;`;

            return { code: esm, map: { mappings: '' } };
        },
    };
}

/**
 * 把 `@feng3d/<name>` 统一解析到 `packages/<name>/src/index.ts`（本仓子包源码发布，不构建 dist）。
 *
 * 必要性：嵌套的 `packages/<pkg>/node_modules/@feng3d/<name>` 里可能存在历史 npm 安装的
 * **旧 dist 副本**（如 `packages/filesystem/node_modules/@feng3d/polyfill/dist/index.js`），
 * 它们会遮蔽 workspace 源码——dev 时加载到旧版本（表现为「模块不提供导出 xxx」的运行时错误）。
 * 这里只解析 `packages/<name>/src/index.ts` 真实存在的包；其余（如外仓 `@feng3d/tsl`）
 * 返回 null 交回 Vite 默认解析。
 */
function feng3dSourceResolve(): Plugin
{
    return {
        name: 'feng3d-source-resolve',
        enforce: 'pre',
        resolveId(source)
        {
            const matched = /^@feng3d\/([\w.-]+)$/.exec(source);
            if (!matched) return null;

            const entry = resolve(__dirname, `../../${matched[1]}/src/index.ts`);

            return existsSync(entry) ? entry : null;
        },
    };
}

export default defineConfig({
    root: '.',
    publicDir: 'resources',
    base: './',
    assetsInclude: ['**/*.gltf'],
    resolve: {
        alias: {
            // feng3d 是 workspace 成员包（源码在 ../../feng3d/src），优先解析到源码而非 node_modules 里的旧 dist
            feng3d: fileURLToPath(new URL('../../feng3d/src/index.ts', import.meta.url)),
        },
    },
    server: {
        port: 3000,
        open: false,
        allowedHosts: true,
    },
    optimizeDeps: {
        // 与 build 入口一致：扫描全部示例页，任一示例 import 不到引擎导出就在 dev 启动时报错
        entries: Object.keys(getHtmlEntries()),
        // workspace 子包走源码（见 feng3dSourceResolve），不参与依赖预构建
        exclude: getWorkspacePackageNames(),
    },
    build: {
        // 示例入口普遍使用 top-level await（`const webgpu = await new WebGPU().init()`），
        // 属于 ES2022 特性：Vite 默认 target（chrome87/edge88/es2020/firefox78/safari14）会直接报
        // 「Top-level await is not available in the configured target environment」。
        target: 'esnext',
        rollupOptions: {
            input: getHtmlEntries(),
        },
        outDir: 'public',
        emptyOutDir: true,
        sourcemap: false,
        minify: true,
    },
    esbuild: {
        target: 'esnext',
    },
    plugins: [
        feng3dSourceResolve(),
        shaderToString(),
        examplesManifestPlugin(),
        virtualMeshAssetManifestPlugin(),
        virtualMeshStreamingPlugin(),
        errorLoggerPlugin(),
    ],
    worker: {
        // 为 worker 启用插件（Vite 6 要求 plugins 为返回数组的函数）
        plugins: () => [shaderToString()],
    },
});
