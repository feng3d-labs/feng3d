import { spawnSync } from 'node:child_process';
import { closeSync, copyFileSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * R1 聚合桶门禁 `scripts/check-feng3d-barrel-exports.mjs` 的退出码回归（issue #652 收尾）。
 *
 * ## 为什么挑这个脚本
 *
 * R1 的三个执行者里，`check-layer-direction.mjs` / `check-layer-deps.mjs` 已有判据层单测
 * （`gateCriteriaUnits.spec.ts`）与退出码用例（`gateExitCodes.spec.ts`），只有
 * `check-feng3d-barrel-exports.mjs` **四类保护（判据单测 / 内联自检 / 退出码 / 扫描量自证）一个都没有**。
 * 它守的是 `import { X } from 'feng3d'` 的公开聚合面：判据写坏（正则失效、白名单反向校验漏掉）时，
 * 「某个子包从 `feng3d` 静默消失」不会有任何测试或 CI 步骤变红，只会在下游 import 时才炸。
 *
 * ## 为什么把脚本复制进临时仓库（与其它退出码用例不同）
 *
 * 本脚本的 `ROOT` 取自 `import.meta.dirname` 的上一级，**不是 `process.cwd()`**，
 * 所以「`cwd` 指向合成仓库」驱动不了它（那样它会去读真实仓库）。
 * 把脚本**原样复制**到 `临时仓库/scripts/` 后，`import.meta.dirname` 自然指向合成仓库，
 * 既不用改生产脚本（本 PR 只加测试），又保证测的是它当前的真实内容；
 * 将来若它改了 `ROOT` 取值方式，这条用例会跟着红，提示需要重写驱动方式。
 *
 * 子进程输出**重定向到临时文件**（而不是 `stdio: 'pipe'`）：受限沙箱禁止命名管道，
 * pipe 会直接 `spawn EPERM`，整套门禁测试都无法运行（与 `gateExitCodes.spec.ts` 同法）。
 */

const REPO = process.cwd();
const SCRIPT = 'check-feng3d-barrel-exports.mjs';
const INDEX_PATH = 'packages/feng3d/src/index.ts';
const PKG_PATH = 'packages/feng3d/package.json';

/**
 * 造一个最小 `feng3d/package.json` 内容。
 *
 * @param dependencies 依赖表
 * @returns JSON 文本
 */
function packageJson(dependencies: Record<string, string>): string
{
    return `${JSON.stringify({ name: 'feng3d', dependencies }, null, 4)}\n`;
}

/**
 * 造聚合桶内容（每个名字一行 `export * from`）。
 *
 * @param names 子包名
 * @returns `index.ts` 文本
 */
function barrel(names: string[]): string
{
    return names.map((name) => `export * from '${name}';\n`).join('');
}

/**
 * 一份**干净**的合成仓库底稿：桶里导出 `@feng3d/math`，白名单里的 tsl / webgpu 都已声明。
 *
 * 白名单（`NON_BARREL_PACKAGES`）是脚本里的硬编码清单，两条反向校验要求
 * 「清单里的包必须仍是依赖、且不在桶里」——所以底稿必须把它们声明上，否则干净用例自己就红。
 *
 * @returns 相对路径 → 内容
 */
function cleanFiles(): Record<string, string>
{
    return {
        [INDEX_PATH]: barrel(['@feng3d/math']),
        [PKG_PATH]: packageJson({
            '@feng3d/math': '*',
            '@feng3d/tsl': '*',
            '@feng3d/webgpu': '*',
            '@feng3d/webgl': '*',
        }),
    };
}

/**
 * 文件内容里是否出现（用于让失败信息更可读）。
 *
 * @param text 文本
 * @param part 片段
 * @returns 出现则 true
 */
function contains(text: string, part: string): boolean
{
    return text.includes(part);
}

/**
 * 在临时仓库根下写一个文件（自动建父目录）。
 *
 * @param root 临时仓库根
 * @param rel 相对仓库根路径
 * @param content 文件内容
 */
function writeFile(root: string, rel: string, content: string): void
{
    const full = join(root, rel);

    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
}

/**
 * 造一个最小临时仓库、复制门禁脚本进去，跑真实子进程并返回退出码与输出。
 *
 * @param files 合成仓库的文件（相对仓库根 → 内容）
 * @returns 退出码、stdout、stderr
 */
function runGate(files: Record<string, string>)
{
    const root = mkdtempSync(join(tmpdir(), 'feng3d-barrel-gate-'));
    const outFile = join(root, '__stdout.log');
    const errFile = join(root, '__stderr.log');

    try
    {
        // 复制而不是软链：脚本的 ROOT 来自 import.meta.dirname 的上一级，
        // 复制到 <临时仓库>/scripts/ 才能让它把临时仓库当成仓库根。
        mkdirSync(join(root, 'scripts'), { recursive: true });
        copyFileSync(join(REPO, 'scripts', SCRIPT), join(root, 'scripts', SCRIPT));

        for (const [rel, content] of Object.entries(files)) writeFile(root, rel, content);

        const out = openSync(outFile, 'w');
        const err = openSync(errFile, 'w');
        let result;

        try
        {
            result = spawnSync(process.execPath, [join(root, 'scripts', SCRIPT)], {
                cwd: root,
                stdio: ['ignore', out, err],
            });
        }
        finally
        {
            closeSync(out);
            closeSync(err);
        }

        return { status: result.status, stdout: readFileSync(outFile, 'utf8'), stderr: readFileSync(errFile, 'utf8') };
    }
    finally
    {
        rmSync(root, { recursive: true, force: true });
    }
}

describe('check-feng3d-barrel-exports.mjs 的退出码（R1 聚合桶可见性，issue #592）', () =>
{
    it('干净：桶里每个包都已声明、无重复、白名单条目仍有效 → 退出码 0', () =>
    {
        const result = runGate(cleanFiles());

        expect(result.status).toBe(0);
        expect(contains(result.stdout, '聚合桶可见性')).toBe(true);
        expect(result.stderr).toBe('');
    }, 30000);

    it('★ 桶里导出了 dependencies 没有的包 → 退出码 1，且报「用了却没声明」', () =>
    {
        const result = runGate({
            ...cleanFiles(),
            [INDEX_PATH]: barrel(['@feng3d/math', '@feng3d/objectview']),
        });

        expect(result.status).toBe(1);
        expect(contains(result.stderr, '用了却没声明')).toBe(true);
        expect(contains(result.stderr, '@feng3d/objectview')).toBe(true);
    }, 30000);

    it('★ 同一个包在桶里出现两次 → 退出码 1，且报「重复导出」（其中一行会静默失效）', () =>
    {
        const result = runGate({
            ...cleanFiles(),
            [INDEX_PATH]: barrel(['@feng3d/math', '@feng3d/math']),
        });

        expect(result.status).toBe(1);
        expect(contains(result.stderr, '重复导出')).toBe(true);
    }, 30000);

    it('★ 已声明为依赖、却既不在桶里也不在白名单 → 退出码 1，且报「声明了却从桶里漏掉」', () =>
    {
        const result = runGate({
            [INDEX_PATH]: barrel(['@feng3d/math']),
            [PKG_PATH]: packageJson({
                '@feng3d/math': '*',
                '@feng3d/objectview': '*',
                '@feng3d/tsl': '*',
                '@feng3d/webgpu': '*',
            }),
        });

        expect(result.status).toBe(1);
        expect(contains(result.stderr, '声明了却从桶里漏掉')).toBe(true);
        expect(contains(result.stderr, '@feng3d/objectview')).toBe(true);
    }, 30000);

    it('★ 白名单条目已不是依赖 → 退出码 1（白名单腐化不能静默通过）', () =>
    {
        const result = runGate({
            [INDEX_PATH]: barrel(['@feng3d/math']),
            // 故意漏掉 webgpu：它仍在脚本的 NON_BARREL_PACKAGES 里
            [PKG_PATH]: packageJson({
                '@feng3d/math': '*',
                '@feng3d/tsl': '*',
            }),
        });

        expect(result.status).toBe(1);
        expect(contains(result.stderr, '已不是 feng3d 的依赖')).toBe(true);
        expect(contains(result.stderr, '@feng3d/webgpu')).toBe(true);
    }, 30000);

    it('★ 白名单条目其实已经在桶里 → 退出码 1（白名单不许留无用的例外）', () =>
    {
        const result = runGate({
            [INDEX_PATH]: barrel(['@feng3d/math', '@feng3d/webgpu']),
            [PKG_PATH]: packageJson({
                '@feng3d/math': '*',
                '@feng3d/tsl': '*',
                '@feng3d/webgpu': '*',
            }),
        });

        expect(result.status).toBe(1);
        expect(contains(result.stderr, '其实已经在桶里了')).toBe(true);
    }, 30000);

    it('★ 桶里解析不到任何 `export *` → 退出码 1（空转自证，判据不在空集合上平凡通过）', () =>
    {
        const result = runGate({
            ...cleanFiles(),
            [INDEX_PATH]: '// 这里没有任何 export *\n',
        });

        expect(result.status).toBe(1);
        expect(contains(result.stderr, '判据空转')).toBe(true);
    }, 30000);

    it('`export * as ns from` 形态也被认成桶导出（不误报成「声明了却漏掉」）', () =>
    {
        const result = runGate({
            ...cleanFiles(),
            [INDEX_PATH]: "export * as math from '@feng3d/math';\n",
        });

        expect(result.status).toBe(0);
        expect(contains(result.stdout, '聚合桶可见性')).toBe(true);
    }, 30000);
});
