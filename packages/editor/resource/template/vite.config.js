import { cpSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

/** 项目根；构建时要把场景与资源目录按原路径带进 dist。 */
const PROJECT_ROOT = fileURLToPath(new URL('.', import.meta.url));

/** npm 源码依赖里仍有 `@oav()` 等实验性装饰器，构建与 dev 预打包都要用同一份转换配置。 */
const DEPENDENCY_TSCONFIG_RAW = {
    compilerOptions: {
        experimentalDecorators: true,
    },
};

/**
 * 复制运行期静态目录。
 *
 * Vite 默认只复制 `public/`，而本项目的场景与资源约定是根目录下的 `scenes/`、`Assets/`。
 * `app.js` 按 `scenes/...` 相对页面路径读取，若不复制，`npm run build` 会得到一份缺场景的 dist。
 *
 * @param {string[]} dirs 要复制的项目根内目录
 * @returns {import('vite').Plugin} Vite 插件
 */
function copyProjectStaticDirs(dirs)
{
    return {
        name: 'feng3d-copy-project-static',
        apply: 'build',
        closeBundle()
        {
            const resourceManifest = resolve(PROJECT_ROOT, 'resource.json');

            if (existsSync(resourceManifest)) cpSync(resourceManifest, resolve(PROJECT_ROOT, 'dist', 'resource.json'));

            for (const dir of dirs)
            {
                const from = resolve(PROJECT_ROOT, dir);

                if (existsSync(from)) cpSync(from, resolve(PROJECT_ROOT, 'dist', dir), { recursive: true });
            }
        },
    };
}

/**
 * 项目自己的构建配置（D12 / 决策 13）。
 *
 * 编辑器**不硬编码构建工具**，只约定"调项目自己的 `npm run build`"——
 * 所以这一份可以整份替换（换成 rollup / esbuild / webpack 都行），
 * 只要 `package.json` 的 `scripts.build` 还在。
 */
export default defineConfig({
    plugins: [copyProjectStaticDirs(['scenes', 'Assets'])],
    // `feng3d` / `@feng3d/*` 采用 TypeScript 源码发布；其中仍有 `@oav()` 等旧装饰器。
    // Vite 的 esbuild 默认只按项目 tsconfig 处理应用源码，这里显式让 node_modules 的 TS
    // 也按实验性装饰器语法转换，否则真实安装后会在依赖源码处报 “Decorators are not valid here”。
    esbuild: {
        tsconfigRaw: DEPENDENCY_TSCONFIG_RAW,
    },
    // `npm run dev` 先由 optimizeDeps 预打包依赖，走的是另一条 esbuild 配置。
    optimizeDeps: {
        esbuildOptions: {
            tsconfigRaw: DEPENDENCY_TSCONFIG_RAW,
        },
    },
    // 产物要能由任意静态目录托管；相对 base 避免部署到子路径时资源仍指向站点根。
    base: './',
    build: {
        outDir: 'dist',
        // 引擎本体约 700 KB（gzip 后约 180 KB），默认 500 KB 警告没有可操作价值。
        chunkSizeWarningLimit: 1024,
        rollupOptions: {
            onwarn(warning, warn)
            {
                // Rollup 对“导入不存在的导出”默认只告警，仍会产出可执行但启动必崩的 bundle。
                // #619 的 0.6.0 快照正是这种“构建绿、运行红”，所以这里升级为硬失败。
                if (warning.code === 'MISSING_EXPORT')
                {
                    throw new Error(`依赖导出缺失：${warning.message}`);
                }

                warn(warning);
            },
        },
    },
});
