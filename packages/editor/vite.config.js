import { defineConfig } from 'vite';
import { fileURLToPath, URL } from 'node:url';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import vue from '@vitejs/plugin-vue';
import vueDevtools from 'vite-plugin-vue-devtools';
import AutoImport from 'unplugin-auto-import/vite';
import Components from 'unplugin-vue-components/vite';
import { ElementPlusResolver } from 'unplugin-vue-components/resolvers';
import { editorBridgePlugin } from './bridge/vitePlugin.mjs';
import { encodeVgc1 } from '../../tools/vgm-offline/vgc-codec.mjs';
import { createStaticRangeHandler } from '../../tools/vgm-offline/range-server.mjs';

/**
 * 虚拟几何资产服务（M2 #1062 Phase A）：
 * - 开发/预览：为 `/virtual-mesh/*` 提供静态文件 + HTTP Range 206（`Range` 头或 `?r=start-end`），
 *   并按需由 `resources/virtual-mesh/<name>.vgm` 编码 `<name>.vgc`（进程内缓存）；
 * - 清单：`/virtual-mesh/manifest.json` 列出可用 `.vgm`（面板「可用资产」下拉）；
 * - 构建：把仓库自带的小资产（<= 8 MiB，如 `citadel_128.vgm`）及其 `.vgc`、`manifest.json`
 *   写入构建产物 `virtual-mesh/`（大资产不入库、不随构建打包）。
 * 源资产复用 `packages/feng3d/examples/resources/virtual-mesh/`（仓库唯一入库位置），
 * 本插件只在构建/运行时读取，不复制进 git。
 */
function virtualMeshAssetsPlugin()
{
    const sourceDir = fileURLToPath(new URL('../feng3d/examples/resources/virtual-mesh', import.meta.url));
    const vgcCache = new Map();
    const MAX_BUILD_VGM_BYTES = 8 * 1024 * 1024;
    let outDir = '';

    const listVgm = () => (existsSync(sourceDir)
        ? readdirSync(sourceDir).filter((name) => name.endsWith('.vgm')).sort()
        : []);

    const buildManifest = () => `${JSON.stringify({ version: 1, assets: listVgm() }, null, 2)}\n`;

    const encodeVgmToVgc = (vgmName) =>
    {
        if (vgcCache.has(vgmName)) return vgcCache.get(vgmName);
        const vgmPath = path.join(sourceDir, vgmName);

        if (!existsSync(vgmPath)) return null;
        const { buffer } = encodeVgc1(readFileSync(vgmPath), { pagesPerSlice: 4 });
        const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength).slice();

        vgcCache.set(vgmName, bytes);

        return bytes;
    };

    const makeHandler = (rootDir, produceOnDemand) => createStaticRangeHandler({
        root: rootDir,
        enableRange: true,
        queryRange: true,
        produce: produceOnDemand
            ? (pathname) =>
            {
                if (!pathname.startsWith('/virtual-mesh/') || !pathname.endsWith('.vgc')) return null;
                const name = pathname.slice('/virtual-mesh/'.length);

                if (name.includes('/') || name.includes('..')) return null;
                const bytes = encodeVgmToVgc(`${name.slice(0, -4)}.vgm`);

                return bytes ? { bytes, contentType: 'application/octet-stream' } : null;
            }
            : undefined,
    });

    const attach = (middlewares, handler) =>
    {
        middlewares.use((req, res, next) =>
        {
            const pathname = (req.url ?? '').split('?')[0];

            if (!pathname.startsWith('/virtual-mesh/') || pathname === '/virtual-mesh/manifest.json')
            {
                next();

                return;
            }
            handler(req, res, next);
        });
    };

    return {
        name: 'feng3d-editor-virtual-mesh-assets',
        configResolved(config)
        {
            outDir = resolveConfigOutDir(config);
        },
        configureServer(server)
        {
            // dev 模式 publicDir 关闭，根路径 favicon 由包根文件直接提供（index.html 引用 ./favicon.ico）
            const faviconPath = fileURLToPath(new URL('../favicon.ico', import.meta.url));

            server.middlewares.use((req, res, next) =>
            {
                if ((req.url ?? '').split('?')[0] !== '/favicon.ico' || !existsSync(faviconPath))
                {
                    next();

                    return;
                }
                res.setHeader('Content-Type', 'image/x-icon');
                res.end(readFileSync(faviconPath));
            });
            server.middlewares.use((req, res, next) =>
            {
                if ((req.url ?? '').split('?')[0] !== '/virtual-mesh/manifest.json')
                {
                    next();

                    return;
                }
                res.setHeader('Content-Type', 'application/json; charset=utf-8');
                res.setHeader('Cache-Control', 'no-store');
                res.end(buildManifest());
            });
            attach(server.middlewares, makeHandler(sourceDir, true));
        },
        configurePreviewServer(server)
        {
            server.middlewares.use((req, res, next) =>
            {
                if ((req.url ?? '').split('?')[0] !== '/virtual-mesh/manifest.json')
                {
                    next();

                    return;
                }
                res.setHeader('Content-Type', 'application/json; charset=utf-8');
                res.end(readManifestFromOutDir(outDir, buildManifest));
            });
            attach(server.middlewares, makeHandler(outDir, false));
        },
        generateBundle()
        {
            const names = listVgm();

            for (const vgmName of names)
            {
                const vgmPath = path.join(sourceDir, vgmName);
                const size = statSync(vgmPath).size;

                if (size > MAX_BUILD_VGM_BYTES) continue;
                this.emitFile({ type: 'asset', fileName: `virtual-mesh/${vgmName}`, source: readFileSync(vgmPath) });
                const bytes = encodeVgmToVgc(vgmName);

                if (bytes) this.emitFile({ type: 'asset', fileName: `virtual-mesh/${vgmName.slice(0, -4)}.vgc`, source: bytes });
            }
            this.emitFile({ type: 'asset', fileName: 'virtual-mesh/manifest.json', source: buildManifest() });
        },
    };
}

/** 取 Vite 构建输出目录（插件内避免与顶层 `resolve` 同名冲突） */
function resolveConfigOutDir(config)
{
    return path.resolve(config.root, config.build.outDir);
}

/** 预览服务读取构建产物里的清单；缺失时用当前源目录清单兜底 */
function readManifestFromOutDir(outDir, fallback)
{
    const manifestPath = path.join(outDir, 'virtual-mesh', 'manifest.json');

    return existsSync(manifestPath) ? readFileSync(manifestPath, 'utf8') : fallback();
}


// 复制 Iconify JSON 文件到构建输出目录的插件
function copyIconifyJsonFiles() {
    return {
        name: 'copy-iconify-json',
        async writeBundle() {
            // 使用 Node.js 内置模块
            const { resolve, dirname } = await import('node:path');
            const { existsSync, mkdirSync, copyFileSync } = await import('node:fs');
            const { fileURLToPath } = await import('node:url');
            const __filename = fileURLToPath(import.meta.url);
            const __dirname = dirname(__filename);

            const iconSets = ['mdi', 'material-symbols'];
            const outDir = resolve(__dirname, 'public');
            const iconifyDir = resolve(outDir, 'iconify');

            // 创建 iconify 目录
            if (!existsSync(iconifyDir)) {
                mkdirSync(iconifyDir, { recursive: true });
            }

            // 复制图标集 JSON 文件
            for (const iconSet of iconSets) {
                // npm workspaces 会把依赖提升到仓库根部；只查包内 node_modules 会漏掉它们，
                // 页面启动后再请求 ./iconify/*.json 就是 404。两个位置都查，优先包内本地安装。
                const relativeIconPath = `@iconify/json/json/${iconSet}.json`;
                const candidates = [
                    resolve(__dirname, 'node_modules', relativeIconPath),
                    resolve(__dirname, '../..', 'node_modules', relativeIconPath),
                ];
                const srcPath = candidates.find((candidate) => existsSync(candidate));
                const destPath = resolve(iconifyDir, `${iconSet}.json`);

                if (srcPath) {
                    try {
                        copyFileSync(srcPath, destPath);
                        console.log(`[Vite] 已复制图标集到构建目录: iconify/${iconSet}.json`);
                    } catch (error) {
                        console.warn(`[Vite] 复制图标集失败 ${iconSet}:`, error.message);
                    }
                } else {
                    console.warn(`[Vite] 找不到图标集 ${iconSet}，静态预览会缺少图标`);
                }
            }
        }
    };
}


// 复制静态资源的插件
function copyStaticAssets()
{
    return {
        name: 'copy-static-assets',
        async writeBundle()
        {
            // 使用 Node.js 内置模块（vite.config.js 在 Node.js 环境运行）
            const { resolve, dirname } = await import('node:path');
            const { existsSync, mkdirSync, copyFileSync, readdirSync, statSync } = await import('node:fs');
            const { fileURLToPath } = await import('node:url');
            const __filename = fileURLToPath(import.meta.url);
            const __dirname = dirname(__filename);

            // 递归复制目录的函数
            const copyDir = (src, dest) =>
            {
                if (!existsSync(src)) return;
                if (!existsSync(dest)) mkdirSync(dest, { recursive: true });

                const entries = readdirSync(src, { withFileTypes: true });
                for (const entry of entries)
                {
                    const srcPath = resolve(src, entry.name);
                    const destPath = resolve(dest, entry.name);

                    if (entry.isDirectory())
                    {
                        copyDir(srcPath, destPath);
                    }
                    else
                    {
                        copyFileSync(srcPath, destPath);
                    }
                }
            };

            const outDir = resolve(__dirname, 'public');
            const assetsToCopy = [
                { from: 'resource', to: 'resource' },
                { from: 'favicon.ico', to: 'favicon.ico' },
            ];

            for (const { from, to } of assetsToCopy)
            {
                const srcPath = resolve(__dirname, from);
                const destPath = resolve(outDir, to);

                if (existsSync(srcPath))
                {
                    try
                    {
                        const stat = statSync(srcPath);
                        if (stat.isDirectory())
                        {
                            copyDir(srcPath, destPath);
                        }
                        else
                        {
                            const destDir = dirname(destPath);
                            if (!existsSync(destDir)) mkdirSync(destDir, { recursive: true });
                            copyFileSync(srcPath, destPath);
                        }
                        console.log(`已复制: ${from} -> ${to}`);
                    }
                    catch (error)
                    {
                        console.warn(`复制失败 ${from}:`, error.message);
                    }
                }
            }
        }
    };
}

export default defineConfig(({ mode }) =>
{
    const isProduction = mode === 'production';

    // 读取 package.json 获取版本号
    const pkg = JSON.parse(readFileSync('./package.json', 'utf-8'));
    const now = new Date();

    return {
        // 基础路径 - 生产环境使用相对路径
        base: isProduction ? './' : '/',

        // 静态文件目录配置
        // 开发模式下禁用 public 目录，避免与构建输出冲突
        publicDir: isProduction ? 'public' : 'static',

        // 定义全局常量
        define: {
            __BUILD_TIME__: JSON.stringify(now.toISOString()),
            __BUILD_DATE__: JSON.stringify(now.toLocaleDateString('zh-CN')),
            __VERSION__: JSON.stringify(pkg.version),
        },

        // 开发服务器配置
        server: {
            port: 3000,
            open: false,
            cors: true,
            fs: {
                // 允许访问项目根目录外的文件。必须同时包含仓库根（'../..'）：editor 的依赖被
                // npm workspaces 提升到仓库根的 node_modules，只写 '..' 时它解析成 packages/，
                // 于是 element-plus 的样式被 403、整个页面白屏——实测只在 Vite **自动重启**后
                // 出现（重启前已加载的样式有缓存），排查时极易误判成自己的代码问题
                allow: ['..', '../..']
            },
            // 配置代理，使 @iconify/json 的 JSON 文件可以通过 HTTP 访问
            middlewareMode: false
        },

        // 构建配置 - 多页面应用
        build: {
            outDir: 'public',
            emptyOutDir: true,
            sourcemap: !isProduction,
            minify: isProduction ? 'esbuild' : false,
            rollupOptions: {
                // 多页面入口配置
            input: {
                index: fileURLToPath(new URL('./index.html', import.meta.url)),
                run: fileURLToPath(new URL('./run.html', import.meta.url))
            },
                output: {
                    // 保持目录结构
                    entryFileNames: 'assets/[name]-[hash].js',
                    chunkFileNames: 'assets/[name]-[hash].js',
                    assetFileNames: 'assets/[name]-[hash].[ext]',
                },
                // 外部化处理：不打包这些依赖
                //
                // `feng3d` **不再外部化**，改为内置进产物。原因：外部化就必须靠
                // importmap 指到 CDN，而实测这条路对本仓不可靠——
                //   · `esm.sh/feng3d@0.9.2` 只回 665B 的转发文件，再发 14 个子包请求
                //     （浏览器侧实测 500）；预构建的 0.8.0/0.9.0 bundle 里又没有
                //     `markMutation`（它来自 @feng3d/reactivity，靠 `export *` 透传）；
                //   · 本地 `packages/feng3d/package.json` 的 0.6.0 与源码不匹配。
                // 编辑器 tarball 本就含 64MB 资源（resource/ 与 projects/ 的 zip），
                // 内置几 MB JS 换来「打开即用、无外部网络依赖」是划算的。
                // `@feng3d/cannon-plugin` 同样**不再外部化**：原先 `@feng3d-plugins/*` 靠 importmap
                // 指向 esm.sh，而 CDN 上的是依赖旧版 feng3d dist 的 0.7.x，链接期就报
                // `does not provide an export named 'Behaviour'`（编辑器白屏的根因）。
                // 收回主仓后它与 `feng3d` 同仓库同版本、源码发布，内置进产物即可。
                external: (id) =>
                    // 外部化 libs、node_modules、packages、dist 下的文件
                    id.startsWith('./libs/')
                    || id.startsWith('../libs/')
                    || id.startsWith('./node_modules/')
                    || id.startsWith('../node_modules/')
                    || id.startsWith('./packages/')
                    || id.startsWith('../packages/')
                    || id.startsWith('./dist/')
                    || id.startsWith('../dist/')
                    || id === './run.js'
                    || id === '../run.js'
            }
        },

        // 插件配置
        plugins: [
            // 为 HTML 注入 importmap（必须排在其它插件前，见函数注释）
            injectImportMap(),
            vue(),
            vueDevtools({
                enabled: true,
            }),
            // configureCursorEditor(), // 配置 Cursor 编辑器
            // Element Plus 按需引入（组件与 API 按需，**样式不按需**）
            //
            // `importStyle: false`：本项目在 main.ts 里已经**整份**引入了
            // `element-plus/dist/index.css`，再让解析器按组件注入
            // `element-plus/es/components/<组件>/style/css` 是重复的。
            // 更要紧的是：那些注入出来的深路径**不在任何源码里**，依赖扫描器读原始源码看不到，
            // 于是 dev server 每次运行到某个面板才「发现新依赖」→ 打印
            // `optimized dependencies changed. reloading` → **强制整页重载**，
            // 编辑器被重建、gameScene 回到默认场景，**未保存的场景直接丢**。
            // 实测（冷启动，逐次发现 4 组）：关掉注入后不再出现该重载。
            AutoImport({
                resolvers: [ElementPlusResolver({ importStyle: false })],
            }),
            Components({
                resolvers: [ElementPlusResolver({ importStyle: false })],
            }),
            copyIconifyJsonFiles(), // 复制 Iconify JSON 文件到构建目录
            copyStaticAssets(),
            virtualMeshAssetsPlugin(), // #1062 虚拟几何资产（/virtual-mesh/* + manifest + Range 206）
            editorBridgePlugin() // P1 只读 AI 桥接（仅 dev server 生效）
        ],

        // 解析配置
        resolve: {
            alias: {
                '@': fileURLToPath(new URL('./src', import.meta.url))
            }
        },

        // 优化配置
        optimizeDeps: {
            // 排除不需要预构建的依赖
            //
            // 所有 @feng3d/* 都是「源码发布」workspace 包：package.json 的 main 指向 src/*.ts，
            // 没有 dist 构建产物。这类包**必须排除出预构建**，否则 Vite 会把跨包导入预先打成
            // bundle，过程中丢失部分具名导出（实测 @feng3d/polyfill 的 __class__ 丢失），
            // 触发链接期错误：
            //   does not provide an export named '__class__'
            // 排除后由 dev server 直接转换源码，也与「改主仓源码即时生效」的形态一致。
            exclude: [
                'feng3d',
                '@feng3d/addons',
                '@feng3d/assets',
                '@feng3d/error-logger',
                '@feng3d/event',
                '@feng3d/filesystem',
                '@feng3d/math',
                '@feng3d/objectview',
                '@feng3d/particlesystem',
                '@feng3d/path',
                '@feng3d/polyfill',
                '@feng3d/reactivity',
                '@feng3d/serialization',
                '@feng3d/shortcut',
                '@feng3d/terrain',
                '@feng3d/watcher',
                '@feng3d/webgpu',
                // 虚拟几何（#1062）：源码发布 workspace 包，必须排除预构建（理由同上）
                '@feng3d/virtual-mesh',
                // 物理插件：同样是源码发布 workspace 包，必须排除预构建（理由同上）
                '@feng3d/cannon-plugin'
            ],
            // 依赖扫描入口。
            //
            // 面板视图是**按需加载**的（插件清单里写成 `() => import('...')`，见 src/plugins/），
            // Vite 默认只从 `index.html` 做静态分析。加这两个 glob 让扫描器也覆盖视图与清单，
            // 减少运行期才发现依赖的机会。
            //
            // 但它**治不了**下面 `include` 里那几项：那些依赖根本不在源码里——
            // `unplugin-vue-components` 的 `ElementPlusResolver()` 在**转换时**注入
            // `element-plus/es/components/*/style/css`，而依赖扫描器读的是**原始源码**，看不到。
            entries: ['index.html', 'src/vue-app/**/*.vue', 'src/plugins/**/*.ts'],
            // 预先声明「运行期才会被发现」的依赖。
            //
            // 依据是 dev server 日志里那一行 `new dependencies optimized:`——实测（CI 与本地冷启动）
            // 每次都会发现这三项，紧接着打印 `optimized dependencies changed. reloading` 并
            // **强制整页重载**：编辑器被重建、gameScene 回到默认场景，**未保存的场景直接丢**。
            // #150 那条「相邻两次调用之间场景不变」的断言因此在 CI 上失败。
            //
            // 对照实验：在 master（未做插件化改造）上冷启动同样重载 → 这是**既有缺陷**，
            // 不是懒加载引入的。三项都是稳定的底层依赖（`element-plus/es` 是组件库入口，
            // 另两个是 feng3d 源码依赖的 npm 包），不随面板增减漂移，适合写在这里。
            //
            // 顺带删掉了原先的 `js-beautify`：editor 并未依赖它、也解析不到，
            // dev server 每次启动都打印 `Failed to resolve dependency: js-beautify`。
            include: [
                'element-plus/es',
                'earcut',
                'wgsl_reflect'
            ],
            // 保持类名不被修改
            esbuildOptions: {
                keepNames: true
            }
        }
    };
});

/**
 * 解析某依赖在 npm 上已安装的版本。
 *
 * 仅供 importmap 使用（当前只剩 `@feng3d-plugins/*` 需要外部化）。
 *
 * @param {string} depName 依赖名
 * @returns {string} 版本号；解析不到时返回空串
 */
function resolveCdnVersion(depName)
{
    // 按 node_modules 目录查找而不是 require.resolve：源码发布策略下包入口是
    // `./src/index.ts`，Node 不认识 .ts；部分包的 exports 也不导出 ./package.json
    const candidates = [];

    // 1) 仓库根（npm workspaces 提升位置）
    candidates.push(path.join(process.cwd(), 'node_modules', depName, 'package.json'));
    // 2) 从本包目录逐级向上
    let dir = __dirname;
    for (let i = 0; i < 5; i++)
    {
        candidates.push(path.join(dir, 'node_modules', depName, 'package.json'));
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }

    for (const manifestPath of candidates)
    {
        try
        {
            if (!existsSync(manifestPath)) continue;
            const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
            if (typeof manifest.version === 'string') return manifest.version;
        }
        catch
        {
            // 继续试下一个候选路径
        }
    }

    return '';
}

/**
 * 给 HTML 注入 importmap。
 *
 * 背景：vite 的 `build.rollupOptions.external` 把 `feng3d` 与两个插件标记为外部依赖
 * （`external` 的注释写着「通过 CDN 加载」），因此构建产物里保留**裸模块导入**
 * `import * as hf from "feng3d"`。浏览器解析裸说明符只能靠 importmap——
 * `run.html` 有、`index.html` 没有，于是编辑器主界面白屏
 * （`Failed to resolve module specifier "feng3d"`）。
 *
 * 这里统一为两个入口页注入，版本取自实际安装的依赖，避免再次写死过期版本。
 * 插件必须排在其它插件**之前**：@vitejs/plugin-vue 等也会实现 transformIndexHtml，
 * 而转换是串行的，排前面才能保证 importmap 落在注入的 module script 之前。
 *
 * @returns {object} vite 插件
 */
function injectImportMap()
{
    return {
        name: 'feng3d-inject-importmap',
        transformIndexHtml()
        {
            // 外部化的裸模块说明符（与 build.rollupOptions.external 保持一致）
            // 注意 `feng3d` 与 `@feng3d/cannon-plugin` 都已改为内置进产物，不再需要 CDN 解析，
            // 故这里当前为空数组；保留这个插件是为了将来若再有需要外部化的包时不必重搭。
            const externals = [];
            const imports = {};

            for (const depName of externals)
            {
                const version = resolveCdnVersion(depName);
                if (!version)
                {
                    console.warn(`[inject-importmap] 无法解析 ${depName} 的版本，跳过（importmap 将不含它）`);
                    continue;
                }
                imports[depName] = `https://esm.sh/${depName}@${version}`;
            }

            const importMap = { imports };

            return [
                {
                    tag: 'script',
                    attrs: { type: 'importmap' },
                    children: JSON.stringify(importMap, null, 4),
                    injectTo: 'head-prepend',
                },
            ];
        },
    };
}
