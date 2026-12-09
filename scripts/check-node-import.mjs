/**
 * Node import 冒烟（R2 的**运行时**验收，issue #631）。
 *
 * ## 为什么需要它
 *
 * 静态判据（`check-module-side-effects.mjs` 的 `HOST_GLOBALS`）只能拦住「模块顶层**读取**未声明的
 * 宿主全局」。判据管不了「宿主全局存在但能力不全」——例如 Node 有 `navigator` 但没有 `navigator.gpu`、
 * 在浏览器外 `self` 不是事件目标、`document` 的替身能力不足。这类问题只有**真的在 Node 里 import**
 * 才暴露（issue #631 §5.1.6 的原话）。
 *
 * 本脚本把三个**会被别人 import 的包入口**用 esbuild 打成 ESM（`platform: node`），
 * 再在 Node 里 `import` 一次，断言导入成功且导出非空：
 *
 *   - `@feng3d/feng3d`：聚合入口，`export *` 了 webgpu / shortcut / tsl / reactivity 等；
 *   - `@feng3d/webgpu`：`GPUBufferUsage` / `GPUTexture` 的根因包（#624 首个崩点）；
 *   - `@feng3d/shortcut`：`self` 的根因包（#624 第三个崩点）。
 *
 * ## 为什么是「打包后 import」而不是直接 import 源码
 *
 * 包入口与源码用 TS + workspace 包名（`@feng3d/*`），Node 无法直接加载；先打包等价于
 * 「用户在自己的 Node / SSR 工程里 import 本包」的真实路径（消费的是打包后的 ESM 产物）。
 *
 * ## 方法自证（避免「永远绿」）
 *
 * 如果 esbuild 配置写错（比如产物为空 / 入口没进来），三个入口都会 import 成功——这个门禁就恒真。
 * 所以先打一个**已知内容**的合成入口（`probe.ts`，导出一个标记常量），断言打包 + import 链路
 * 真的能把导出带过来。这一条先跑，失败即 exit 1。
 *
 * ## 本机沙箱限制
 *
 * esbuild 的 JS API 会启动一个二进制服务进程（通过管道通信）。在禁止子进程管道的沙箱里会
 * `spawn EPERM`——此时本脚本**如实 exit 1**（不静默跳过，否则门禁会空转），并打印说明；
 * CI（`ubuntu-latest`）上没有这个限制。脚本本身不调用 `child_process`、不依赖 shell 管道。
 *
 * 用法：`node scripts/check-node-import.mjs`
 */
import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();
const WORK = join(ROOT, 'tmp', 'node-import');

/** 会被别人 import 的三个包入口（仓库根相对路径） */
const ENTRIES = [
    ['shortcut', 'packages/shortcut/src/index.ts'],
    ['webgpu', 'packages/webgpu/src/index.ts'],
    ['feng3d', 'packages/feng3d/src/index.ts'],
];

/**
 * 加载 esbuild（它随 vitest 的依赖链安装，不需要新增依赖）。
 *
 * 先探测一次：本机沙箱禁止子进程时，`import('esbuild')` 本身不报，但第一次 build 会 `spawn EPERM`；
 * 这里把「找不到包」与「沙箱不允许」区分开，给出可操作的提示。
 */
const esbuild = await import('esbuild').catch(() =>
{
    console.error('❌ 找不到 esbuild：它应随 vitest 的依赖链安装，先跑一次 `npm ci`');
    process.exit(1);
});

mkdirSync(WORK, { recursive: true });

/**
 * 用 esbuild 把一个入口打成单文件 ESM 产物，返回产物路径。
 *
 * `treeShaking: false`：本脚本验的是「入口图整张被 import 时会不会崩」，
 * 不能因为导出没被使用就把模块消掉（那会让冒烟失去意义）。
 *
 * @param {string} name 产物短名
 * @param {string} entry 入口绝对路径
 * @returns {Promise<string>} 产物绝对路径
 */
async function bundle(name, entry)
{
    const outfile = join(WORK, `${name}.mjs`);

    await esbuild.build({
        entryPoints: [entry],
        outfile,
        bundle: true,
        format: 'esm',
        platform: 'node',
        treeShaking: false,
        logLevel: 'silent',
    });

    return outfile;
}

/**
 * 在 Node 里 import 一个产物，返回它的命名空间。
 *
 * @param {string} file 产物绝对路径
 * @returns {Promise<Record<string, unknown>>} 模块命名空间
 */
async function importBundle(file)
{
    return import(pathToFileURL(file).href);
}

/**
 * 统一处理 esbuild 的启动失败：沙箱 `spawn EPERM` 要给出明确说明，而不是一串栈。
 *
 * @param {unknown} error 捕获到的错误
 * @param {string} what 正在做的事
 * @returns {never} 总是 exit 1
 */
function failWith(error, what)
{
    const message = error instanceof Error ? error.message : String(error);

    if (message.includes('spawn EPERM') || message.includes('EPERM'))
    {
        console.error(`❌ ${what}失败：本机沙箱禁止子进程（esbuild 服务无法启动，spawn EPERM）。`);
        console.error('   这是环境限制，不是代码问题：本脚本不静默跳过，请在 CI 上验证'
            + '（CI 的 quality job 会跑 node scripts/check-node-import.mjs）。');
    }
    else
    {
        console.error(`❌ ${what}失败：${message}`);

        if (error instanceof Error && error.stack) console.error(error.stack);
    }

    process.exit(1);
}

// ---- 方法自证：打包 + import 链路本身有效 ----
const probeEntry = join(WORK, 'probe.ts');

writeFileSync(probeEntry, 'export const marker = \'R2_NODE_IMPORT_SELF_CHECK\';\n', 'utf8');

try
{
    const probe = await importBundle(await bundle('probe', probeEntry));

    if (probe.marker !== 'R2_NODE_IMPORT_SELF_CHECK')
    {
        console.error('❌ 方法自证失败：打包产物里没有预期的导出——esbuild 的打包/导入链路本身没生效，'
            + '后面三个入口的「成功」不可信。');
        process.exit(1);
    }
}
catch (error)
{
    failWith(error, '方法自证（打包 + import 合成入口）');
}

// ---- 三个真实入口 ----
const problems = [];

for (const [name, rel] of ENTRIES)
{
    const entry = join(ROOT, rel);

    try
    {
        const started = Date.now();
        const outfile = await bundle(name, entry);
        const namespace = await importBundle(outfile);
        const exportCount = Object.keys(namespace).length;
        const size = statSync(outfile).size;

        if (exportCount === 0)
        {
            problems.push(`${rel}：import 成功但**没有任何导出**——入口图可能没被真的打包进来，冒烟不可信`);
            continue;
        }

        console.log(`  PASS  ${rel}：import 成功（产物 ${(size / 1024).toFixed(0)} KB、导出 ${exportCount} 个、`
            + `耗时 ${Date.now() - started}ms）`);
    }
    catch (error)
    {
        const message = error instanceof Error ? error.message : String(error);

        problems.push(`${rel}：${message}`);
    }
}

if (problems.length > 0)
{
    console.error(`❌ Node import 冒烟失败（R2 运行时验收，issue #631）：${problems.length} 个入口不能 import`);
    for (const problem of problems) console.error(`  - ${problem}`);
    console.error('   这类回归的典型根因是「模块顶层读取未声明的宿主全局 / 执行了模块级代码」'
        + '（issue #624 / #631，静态判据见 scripts/check-module-side-effects.mjs）。');
    console.error('   修法：把读取移进函数 / 惰性 getter，或加 typeof 守卫；不要让 import 依赖宿主能力。');
    process.exit(1);
}

// 产物是临时文件：成功路径删掉，失败路径保留一份便于排查（失败已在上面 exit）。
rmSync(WORK, { recursive: true, force: true });

console.log(`✅ Node import 冒烟通过：${ENTRIES.length} 个包入口（${ENTRIES.map(([, rel]) => rel.split('/')[1]).join(' / ')}）`
    + '在 Node 里 import 均成功（esbuild 打包 → ESM import，issue #631）。');
