import { spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 重复实现 / 孤儿副本门禁 `scripts/check-duplicate-implementations.mjs` 的退出码回归（issue #596）。
 *
 * ## 为什么用临时仓库 + 真实子进程
 *
 * 门禁的判据是「文件树里出现了什么」，而不是某个纯函数返回值——只有真的让脚本扫一棵树、
 * 再读它的退出码，才能证明「根目录 `src/` 真的会 exit 1」而不是「判据只打印了一行字」。
 * 脚本的 `ROOT` 取自 `process.cwd()` / `--root`，所以把子进程的 `cwd` 指到合成仓库即可，
 * 不必复制脚本（被测的永远是仓库里那份真实文件）。
 *
 * 子进程输出**重定向到临时文件**：受限沙箱禁止命名管道，`stdio: 'pipe'` 会直接 `spawn EPERM`，
 * 整套门禁测试都无法运行（与 `gateExitCodes.spec.ts` / `feng3dBarrelExports.spec.ts` 同法）。
 */

const REPO = process.cwd();
const SCRIPT = 'scripts/check-duplicate-implementations.mjs';
const PKG_FILE = 'packages/feng3d/src/math/Vector3D.ts';

/** 判据 4 用的同内容文本（需 >300 字节） */
const IDENTICAL_TEXT = `// 合成重复实现\n${'export const value = 1;\n'.repeat(20)}`;

/**
 * 造一个最小仓库 `package.json`（门禁拒绝在非仓库根上给「通过」结论）。
 *
 * @returns JSON 文本
 */
function rootPackageJson(): string
{
    return `${JSON.stringify({ name: 'duplicate-impl-fixture', private: true }, null, 4)}\n`;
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
 * 造一个临时仓库、铺文件、跑真实子进程，返回退出码与输出。
 *
 * @param files 合成仓库的文件（相对仓库根 → 内容）
 * @param options `args` 追加参数、`dirs` 只建空目录
 * @returns 退出码、stdout、stderr
 */
function runGate(files: Record<string, string>, options: { args?: string[]; dirs?: string[] } = {})
{
    const root = mkdtempSync(join(tmpdir(), 'feng3d-dup-impl-'));
    const outFile = join(root, '__stdout.log');
    const errFile = join(root, '__stderr.log');

    try
    {
        writeFile(root, 'package.json', rootPackageJson());

        for (const dir of options.dirs ?? []) mkdirSync(join(root, dir), { recursive: true });
        for (const [rel, content] of Object.entries(files)) writeFile(root, rel, content);

        const out = openSync(outFile, 'w');
        const err = openSync(errFile, 'w');
        let result;

        try
        {
            result = spawnSync(process.execPath, [join(REPO, SCRIPT), ...(options.args ?? [])], {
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
        // Windows 上子进程刚退出时目录句柄可能还挂着（EBUSY）；不重试会「断言全对、却死在清理上」。
        rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
}

describe('check-duplicate-implementations.mjs 的退出码（issue #596）', () =>
{
    it('正常树（包源码 + 合法一级目录）→ 退出码 0', () =>
    {
        const result = runGate({
            [PKG_FILE]: 'export const vector3D = 1;\n',
            'scripts/helper.mjs': 'export const helper = 1;\n',
            'e2e/demo.spec.ts': 'export const demo = 1;\n',
            'vitest.config.ts': 'export default {};\n',
        });

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('重复实现 / 孤儿副本检查通过');
        expect(result.stderr).toBe('');
    }, 30000);

    it('★ 根目录 src/ 重新出现（含空目录）→ 退出码 1，并附 issue #596 背景', () =>
    {
        const result = runGate({
            [PKG_FILE]: 'export const vector3D = 1;\n',
        }, { dirs: ['src'] });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('issue #596');
        expect(result.stderr).toContain('`src/`');
    }, 30000);

    it('★ 同名 feature 文件同时存在于 e2e/ 与 packages/*/src → 退出码 1，并同时点名两份', () =>
    {
        const result = runGate({
            [PKG_FILE]: 'export const vector3D = 1;\n',
            'e2e/math/Vector3D.ts': 'export const legacy = 1;\n',
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('e2e/math/Vector3D.ts');
        expect(result.stderr).toContain(PKG_FILE);
        expect(result.stderr).toContain('同名文件同时存在于非包目录与 packages/*/src');
    }, 30000);

    it('白名单目录（docs/archive/）命中同名 → 不误报、退出码 0', () =>
    {
        const result = runGate({
            'packages/feng3d/src/materials/Foo.glsl': '// 当前实现\n',
            'docs/archive/shaders/feng3d/materials/Foo.glsl': '// 历史参考样本\n',
        });

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('重复实现 / 孤儿副本检查通过');
    }, 30000);

    it('★ 孤儿源码目录（old-src/）→ 退出码 1，并报「孤儿源码目录」', () =>
    {
        const result = runGate({
            [PKG_FILE]: 'export const vector3D = 1;\n',
            'old-src/math/Vector3D.ts': 'export const legacy = 1;\n',
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('孤儿源码目录');
        expect(result.stderr).toContain('old-src/');
    }, 30000);

    it('barrel / 声明文件同名（index.ts / *.d.ts）→ 不误报、退出码 0', () =>
    {
        const result = runGate({
            'packages/feng3d/src/index.ts': 'export * from \'./math/Vector3D\';\n',
            'e2e/index.ts': 'export const entry = 1;\n',
            'index.ts': 'export const root = 1;\n',
            'packages/feng3d/src/types.d.ts': 'export interface Types { readonly a: string }\n',
            'types.d.ts': 'export interface RootTypes { readonly b: string }\n',
        });

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('重复实现 / 孤儿副本检查通过');
    }, 30000);

    it('同内容重复 1 组（未超阈值）→ 只警告、退出码仍是 0', () =>
    {
        const result = runGate({
            [PKG_FILE]: 'export const vector3D = 1;\n',
            'packages/sample/src/a.ts': IDENTICAL_TEXT,
            'packages/sample/src/b.ts': IDENTICAL_TEXT,
        });

        expect(result.status).toBe(0);
        expect(result.stderr).toContain('同内容重复');
        expect(result.stdout).toContain('重复实现 / 孤儿副本检查通过');
    }, 30000);

    it('★ 同内容重复 + --strict-identical → 退出码 1', () =>
    {
        const result = runGate({
            [PKG_FILE]: 'export const vector3D = 1;\n',
            'packages/sample/src/a.ts': IDENTICAL_TEXT,
            'packages/sample/src/b.ts': IDENTICAL_TEXT,
        }, { args: ['--strict-identical'] });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('同内容重复超过阈值');
    }, 30000);

    it('★ 同内容重复超过阈值（4 组）→ 退出码 1', () =>
    {
        const files: Record<string, string> = { [PKG_FILE]: 'export const vector3D = 1;\n' };

        for (let index = 1; index <= 4; index += 1)
        {
            const content = `// 第 ${index} 组重复实现\n${IDENTICAL_TEXT}`;

            files[`packages/sample/src/group-${index}a.ts`] = content;
            files[`packages/sample/src/group-${index}b.ts`] = content;
        }

        const result = runGate(files);

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('同内容重复超过阈值');
    }, 30000);

    it('--self-test 只跑判据自检 → 退出码 0（不依赖仓库内容）', () =>
    {
        const result = runGate({}, { args: ['--self-test'] });

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('判据自检通过');
        expect(result.stdout).toContain('--self-test');
    }, 30000);

    it('--root 指向没有 package.json 的目录 → 退出码 1（拒绝在错误目录上给通过）', () =>
    {
        const root = mkdtempSync(join(tmpdir(), 'feng3d-dup-impl-empty-'));

        try
        {
            const outFile = join(root, 'out.log');
            const errFile = join(root, 'err.log');
            const out = openSync(outFile, 'w');
            const err = openSync(errFile, 'w');
            let result;

            try
            {
                result = spawnSync(process.execPath, [join(REPO, SCRIPT), '--root', root], {
                    cwd: REPO,
                    stdio: ['ignore', out, err],
                });
            }
            finally
            {
                closeSync(out);
                closeSync(err);
            }

            expect(result.status).toBe(1);
            expect(readFileSync(errFile, 'utf8')).toContain('找不到');
        }
        finally
        {
            rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
    }, 30000);
});
