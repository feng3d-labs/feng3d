import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, copyFileSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 活体验收类门禁的退出码回归（issue #652 · 第五批）。
 *
 * ## 为什么挑这几个
 *
 * 前四批（PR #657 / #672 / #998 / #1008）覆盖的都是「合成仓库 + 静态源码」类判据。
 * 本批面对的是**活体验收类**：它们要么起真宿主、要么跑真产物、要么读外部工具输出。
 * 直接跑真仓库只能证明「现在是绿的」，**证不了判据本身**——要它红就得改坏生产代码。
 *
 * 所以本批只挑**能稳定在 CI 复现「改坏即红」**的 6 个：
 *
 * | 脚本 | 判据落点 | 驱动方式 |
 * |---|---|---|
 * | `check-editor-host-config.mjs` | `HostConfig` 三层叠加 / 深合并 / 坏层 | 复制**真实模块**并只改坏一处叠加逻辑 |
 * | `check-editor-workspace.mjs` | 项目目录路径边界 | 复制**真实模块**并放开越界判据 |
 * | `check-editor-plugin-tree.mjs` | 卸载后定时器 / 监听真的停 | 复制**真实模块**并让 `unload` 不 dispose |
 * | `check-runtime-artifact.mjs` | 未启用插件不进产物 | 用假 esbuild 让两份标记都进产物 |
 * | `check-editor-types.mjs` | editor / 主仓 / 未知来源三分类 | 用假 `npm.cmd` 回放 tsc 输出 |
 * | `check-editor-host-options.mjs` | 命令行显式 > 配置文件 > 缺省 | 用假宿主只回放启动日志 |
 * | `check-bridge-relay.mjs` | 桥接 HTTP 协议的派发即移除 / 定向投递 / 长轮询 | 假宿主复用真实协议端点，破坏「派发即移除」 |
 * | `check-editor-host-batch.mjs` | 批量读与逐个一致、越界只拒绝那一条 | 假宿主回放 `readMany`，破坏越界边界 |
 *
 * 剩下 5 个（`check-editor-boot` / `check-editor-host-methods` / `check-editor-project-build` /
 * `check-editor-project-publish` / `check-bridge-socket`）**没有**本文件覆盖：它们的判据全在
 * 「真宿主的 HTTP / WS 行为 + 真项目构建 / 发布产物」上，要让它红就得伪造整个宿主协议或改坏生产代码。
 * 本批按「可测部分拆分 + 记录不做理由」处理，判据清单与理由见 `docs/CI.md` §2.1.2。
 *
 * ## 口径
 *
 * 每条用例都断言**具体文案**（`FAIL  <标题>` / `❌ <分类>`），而不只看退出码：
 * 标题是判据分支的身份证。判据被删掉或改成恒 `true` 时，输出里就不再出现那条标题，用例随之变红。
 */

const REPO = process.cwd();

/** 合成仓库根：放在仓库 `tmp/`（已 gitignore）下，复制件才能向上解析到根 `node_modules` */
const TMP_ROOT = join(REPO, 'tmp');

/**
 * 造一个合成仓库目录。
 *
 * @param prefix 目录前缀（便于失败时看出是哪个脚本）
 * @returns 目录绝对路径
 */
function makeRepo(prefix: string)
{
    mkdirSync(TMP_ROOT, { recursive: true });

    return mkdtempSync(join(TMP_ROOT, prefix));
}

/**
 * 在仓库根下写一个文件（自动建父目录）。
 *
 * @param root 仓库根
 * @param rel 相对路径
 * @param content 文件内容
 */
function writeFile(root: string, rel: string, content: string)
{
    const full = join(root, rel);

    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
}

/**
 * 复制一份仓库里的真实文件到合成仓库（可同时做一处字符串替换）。
 *
 * 替换点先用 `expect` 校验存在且只出现一次——生产代码一改，这里会直接红并指出要同步，
 * 而不是悄悄复制一份没改坏的模块、让用例变成「测真模块」。
 *
 * @param root 合成仓库根
 * @param sourceRel 仓库内源文件（相对仓库根）
 * @param targetRel 合成仓库内目标文件
 * @param options 可选的替换（`from` → `to`）
 */
function copyReal(root: string, sourceRel: string, targetRel: string, options: { from?: string; to?: string } = {})
{
    const source = readFileSync(join(REPO, sourceRel), 'utf8');
    let content = source;

    if (options.from !== undefined)
    {
        const hits = source.split(options.from).length - 1;

        expect(hits, `生产代码里找不到（或不止一处）要改坏的判据：${options.from.slice(0, 60)}`).toBe(1);
        content = source.replace(options.from, options.to ?? '');
    }

    writeFile(root, targetRel, content);
}

/** 一次子进程运行的可选项 */
interface RunOptions
{
    /** 明确指定脚本路径（默认为 `REPO/scripts/<script>`） */
    scriptPath?: string;
    /** 脚本参数 */
    args?: string[];
    /** 追加 / 覆盖的环境变量 */
    env?: Record<string, string>;
}

/** 一次子进程运行的结果 */
interface RunResult
{
    /** 退出码 */
    status: number | null;
    /** 标准输出 */
    stdout: string;
    /** 标准错误 */
    stderr: string;
}

/**
 * 删除临时目录，且**不让清理失败变成用例失败**。
 *
 * Windows 上假宿主 / esbuild 子进程刚被 `kill()` 时，目录句柄可能还挂着（`EBUSY`）——
 * 断言已经全过，却死在 finally 的 rmdir 上，是纯粹的假红。`tmp/` 已 gitignore，
 * 删不掉就留给下一次运行，不改变判据结果。
 *
 * @param dir 临时目录
 */
function removeRepo(dir: string)
{
    try
    {
        rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
    }
    catch (error)
    {
        const code = (error as { code?: string }).code;

        if (code !== 'EBUSY' && code !== 'EPERM' && code !== 'ENOTEMPTY' && code !== 'EACCES') throw error;
    }
}

/**
 * 用真实 Node 子进程跑一次门禁脚本，输出写文件（`stdio: 'pipe'` 在受限沙箱会 EPERM）。
 *
 * @param root 工作目录
 * @param script 脚本名（`scripts/` 下）或相对仓库根路径
 * @param options 参数 / 环境变量
 * @returns 退出码、stdout、stderr
 */
function runGate(root: string, script: string, options: RunOptions = {}): RunResult
{
    const scriptPath = options.scriptPath ?? join(REPO, 'scripts', script);
    const logDir = makeRepo('gate-accept-log-');
    const outFile = join(logDir, '__stdout.log');
    const errFile = join(logDir, '__stderr.log');
    const out = openSync(outFile, 'w');
    const err = openSync(errFile, 'w');
    let result;

    try
    {
        result = spawnSync(process.execPath, [scriptPath, ...(options.args ?? [])], {
            cwd: root,
            env: { ...process.env, ...(options.env ?? {}) },
            stdio: ['ignore', out, err],
        });
    }
    finally
    {
        closeSync(out);
        closeSync(err);
    }

    try
    {
        return { status: result.status, stdout: readFileSync(outFile, 'utf8'), stderr: readFileSync(errFile, 'utf8') };
    }
    finally
    {
        // Windows 上子进程刚退出时目录句柄可能还挂着（EBUSY）：重试几次，避免「断言全对、死在清理上」。
        // 假宿主是常驻 HTTP 服务，`kill()` 之后句柄释放得比一次性脚本慢一点；清理失败不算用例失败
        removeRepo(logDir);
    }
}

/**
 * 把子进程的 `tmpdir()` 指到**工作区内**（Windows 沙箱下系统临时目录不可写）。
 *
 * `check-editor-plugin-tree.mjs` 用 `mkdtempSync(tmpdir())` 放 esbuild 产物；不重定向时
 * 会写到 `C:\\Users\\...\\Temp`，本机实测 esbuild 报 `Access is denied`——那是环境限制，
 * 不是判据失败。重定向后产物落在已 gitignore 的 `tmp/` 里，平台行为与 CI 一致。
 *
 * @param root 合成仓库根
 * @returns 环境变量
 */
function tmpEnv(root: string): Record<string, string>
{
    const dir = join(root, 'os-tmp');

    mkdirSync(dir, { recursive: true });

    return { TMP: dir, TEMP: dir, TMPDIR: dir };
}

/**
 * 跑一个临时仓库里**复制件**脚本的用例，并在结束时清理。
 *
 * @param root 合成仓库根
 * @param script 脚本名（`scripts/` 下的复制件）
 * @param options 参数 / 环境变量
 * @returns 运行结果
 */
function runAndClean(root: string, script: string, options: RunOptions = {}): RunResult
{
    try
    {
        return runGate(root, script, {
            ...options,
            scriptPath: options.scriptPath ?? join(root, 'scripts', script),
            env: { ...tmpEnv(root), ...(options.env ?? {}) },
        });
    }
    finally
    {
        // 假宿主常驻 HTTP 服务，`kill()` 后句柄释放得比一次性脚本慢；清理失败不算用例失败
        removeRepo(root);
    }
}

/**
 * 断言脚本真的跑了「足够多的判据」。
 *
 * 这类脚本的结尾是 `if (failed > 0) exit 1`；若判据被整段删掉（或循环体变成 0 次），
 * `total` 也是 0、`failed` 也是 0，脚本照样打印 ✅ 并 exit 0——**这正是「扫到 0 个静默通过」**。
 * 所以每次运行都核对它打印的「共 N 项」，给一个只增不减的下限。
 *
 * @param stdout 脚本输出
 * @param minimum 应至少跑到的判据条数
 */
function expectCheckCount(stdout: string, minimum: number)
{
    const matched = /共 (\d+) 项：通过 (\d+)，失败 (\d+)/.exec(stdout);

    expect(matched, '脚本没有打印判据条数（判据可能被整体删空）').not.toBeNull();

    const total = Number(matched![1]);
    const passed = Number(matched![2]);
    const failed = Number(matched![3]);

    expect(total, `判据条数少于回归下限 ${minimum}`).toBeGreaterThanOrEqual(minimum);
    expect(passed + failed, '通过 + 失败应等于总条数').toBe(total);
}

/**
 * 复制脚本本身进合成仓库（门禁的 `ROOT` / 模块解析都以脚本位置或工作目录为基准）。
 *
 * @param root 合成仓库根
 * @param script 脚本名（`scripts/` 下）
 * @returns 复制件绝对路径
 */
function copyScript(root: string, script: string)
{
    const target = join(root, 'scripts', script);

    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(REPO, 'scripts', script), target);

    return target;
}

describe('check-editor-host-config.mjs 的退出码（三层叠加 / 深合并 / 坏层）', () =>
{
    it('真仓库上三层叠加、深合并、坏层只丢自己 → 退出码 0', () =>
    {
        const result = runGate(REPO, 'check-editor-host-config.mjs');

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('✅ 宿主配置服务通过');
        expectCheckCount(result.stdout, 19);
    }, 30000);

    it('★ 改坏深合并（浅合并）→ 退出码 1，且报出「同层里没被覆盖的子键留住」', () =>
    {
        const root = makeRepo('gate-accept-host-config-');

        copyScript(root, 'check-editor-host-config.mjs');
        copyReal(root, 'packages/editor/bin/host/hostConfig.mjs', 'packages/editor/bin/host/hostConfig.mjs', {
            from: 'for (const [key, value] of Object.entries(patch)) merged[key] = mergeObjects(base[key], value);',
            to: 'for (const [key, value] of Object.entries(patch)) merged[key] = value;',
        });

        const result = runAndClean(root, 'check-editor-host-config.mjs');

        expect(result.status).toBe(1);
        expect(result.stdout).toContain('FAIL  同层里没被覆盖的子键留住');
        expectCheckCount(result.stdout, 19);
    }, 30000);
});

describe('check-editor-workspace.mjs 的退出码（项目目录边界）', () =>
{
    it('真仓库上读写正常、边界守得住 → 退出码 0', () =>
    {
        const result = runGate(REPO, 'check-editor-workspace.mjs');

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('✅ 工作区服务通过');
        expectCheckCount(result.stdout, 25);
    }, 30000);

    it('★ 放开 `..` 越界判据 → 退出码 1，且两条边界判据都变红', () =>
    {
        const root = makeRepo('gate-accept-workspace-');

        copyScript(root, 'check-editor-workspace.mjs');
        // 只放开「解析后必须仍在 root 内」这一条；绝对路径与空路径的拒绝仍在，便于定位
        copyReal(root, 'packages/editor/bin/host/projectWorkspace.mjs', 'packages/editor/bin/host/projectWorkspace.mjs', {
            from: 'if (full !== this.root && !full.startsWith(this.root + sep))',
            to: 'if (false && full !== this.root && !full.startsWith(this.root + sep))',
        });

        // 脚本后半段还会验「新建 → 元数据读通」；用最小实现让那部分保持绿，
        // 这样红必须来自边界判据本身（去掉判据就会回到 exit 0）。
        writeFile(root, 'packages/editor/bin/host/projectNew.mjs', [
            "import { existsSync, mkdirSync, writeFileSync } from 'node:fs';",
            "import { join, resolve } from 'node:path';",
            '',
            'export class ProjectNew',
            '{',
            '    constructor() {}',
            '',
            '    create(root, name)',
            '    {',
            '        mkdirSync(root, { recursive: true });',
            "        if (existsSync(join(root, 'feng3d.project.json'))) throw new Error('目录已经有东西');",
            "        writeFileSync(join(root, 'feng3d.project.json'), JSON.stringify({ name, entryScene: 'scenes/default.scene.json' }), 'utf8');",
            '',
            '        return { root: resolve(root), files: 8, name };',
            '    }',
            '}',
            '',
        ].join('\n'));
        writeFile(root, 'packages/editor/bin/host/projectMeta.mjs', [
            "import { readFileSync } from 'node:fs';",
            "import { join } from 'node:path';",
            '',
            'export class ProjectMeta',
            '{',
            '    constructor(ctx, config)',
            '    {',
            '        this.config = config;',
            '    }',
            '',
            '    read()',
            '    {',
            "        const data = JSON.parse(readFileSync(join(this.config.workspace.root, 'feng3d.project.json'), 'utf8'));",
            '',
            '        return { name: data.name, entryScene: data.entryScene };',
            '    }',
            '}',
            '',
        ].join('\n'));

        const result = runAndClean(root, 'check-editor-workspace.mjs');

        expect(result.status).toBe(1);
        expect(result.stdout).toContain('FAIL  拒绝 `..` 逃逸');
        expect(result.stdout).toContain('FAIL  拒绝多层 `..` 组合');
        expectCheckCount(result.stdout, 25);
    }, 30000);
});

describe('check-editor-plugin-tree.mjs 的退出码（卸载必须真的停）', () =>
{
    it('真仓库上装得上、卸得干净 → 退出码 0', () =>
    {
        const work = makeRepo('gate-accept-plugin-tree-run-');

        try
        {
            const result = runGate(REPO, 'check-editor-plugin-tree.mjs', { env: tmpEnv(work) });

            // 失败时把脚本输出带进断言消息：能直接看出是哪条判据（时序/构建）红的
            expect(result.status, result.stdout).toBe(0);
            expect(result.stdout).toContain('✅ 宿主插件树通过');
            expectCheckCount(result.stdout, 14);
        }
        finally
        {
            removeRepo(work);
        }
    }, 120000);

    it('★ 让 `unload` 不 dispose fiber → 退出码 1，定时器与监听两条判据都变红', () =>
    {
        const root = makeRepo('gate-accept-plugin-tree-');

        copyScript(root, 'check-editor-plugin-tree.mjs');
        copyReal(root, 'packages/editor/bin/host/pluginTree.mjs', 'packages/editor/bin/host/pluginTree.mjs', {
            from: '        entry.fiber.dispose();',
            to: '        // 破坏实验：不 dispose，插件继续跑',
        });
        copyReal(root, 'packages/editor/bin/host/projectWorkspace.mjs', 'packages/editor/bin/host/projectWorkspace.mjs');

        // 真样板包只需一个可被打包的 `apply`，判据落在「装得上 / 卸得掉」而不是它做了什么
        writeFile(root, 'packages/editor-plugin-rotate/src/index.ts', [
            '/** 探针用的样板包宿主半 */',
            'export function apply(): void {}',
            '',
        ].join('\n'));

        const result = runAndClean(root, 'check-editor-plugin-tree.mjs');

        expect(result.status).toBe(1);
        expect(result.stdout).toContain('FAIL  **卸载后定时器确实不再触发**');
        expect(result.stdout).toContain('FAIL  卸载后事件监听也不再触发');
        expectCheckCount(result.stdout, 14);
    }, 30000);
});

describe('check-runtime-artifact.mjs 的退出码（未启用插件不进产物）', () =>
{
    it('真脚本 + 真 esbuild（隔离工作目录）→ 退出码 0', () =>
    {
        // 脚本把产物写到 `<cwd>/tmp/runtime-artifact`；从仓库根直接跑会让并发实例互相删产物。
        // 复制进临时仓库再跑，ROOT/tmp 就是各自的，真 esbuild / 真样板包不变。
        const root = makeRepo('gate-accept-runtime-artifact-green-');

        copyScript(root, 'check-runtime-artifact.mjs');

        const result = runAndClean(root, 'check-runtime-artifact.mjs');

        expect(result.status, result.stdout).toBe(0);
        expect(result.stdout).toContain('✅ runtime 端产物通道通过');
        expectCheckCount(result.stdout, 11);
    }, 60000);

    it('★ 假 esbuild 把两份标记都打进产物 → 退出码 1，「未启用不进」与可复现两条都变红', () =>
    {
        const root = makeRepo('gate-accept-runtime-artifact-');

        copyScript(root, 'check-runtime-artifact.mjs');

        // 假 esbuild：只回放产物文本，不解析入口。判据（产物里有没有某个标记）仍由脚本自己判。
        // 让 only-a / only-a-again 都带 B 标记——正好击穿「未启用不进产物」与它的可复现判据。
        writeFile(root, 'node_modules/esbuild/package.json', `${JSON.stringify({
            name: 'esbuild',
            version: '0.0.0',
            type: 'module',
            main: 'index.mjs',
        }, null, 4)}\n`);
        writeFile(root, 'node_modules/esbuild/index.mjs', [
            "import { writeFile } from 'node:fs/promises';",
            '',
            'export async function build(options)',
            '{',
            '    const entry = String(options.entryPoints?.[0] ?? "");',
            '    const name = /entry-([a-z-]+)\\.ts$/.exec(entry)?.[1] ?? "unknown";',
            '    const code = name === "rotate"',
            '        ? "export const angle = 90;\\nexport const marker = \'installRotateRuntime\';\\n"',
            '        : "export const text = \'FAKE_A_MARKER FAKE_B_MARKER\';\\n";',
            '',
            '    await writeFile(options.outfile, code, "utf8");',
            '',
            '    return { outputFiles: [] };',
            '}',
            '',
        ].join('\n'));

        const result = runAndClean(root, 'check-runtime-artifact.mjs');

        expect(result.status).toBe(1);
        expect(result.stdout).toContain('FAIL  **未启用的插件 B 没进产物**');
        expect(result.stdout).toContain('FAIL  同一启用集合重复构建，行为一致');
        expectCheckCount(result.stdout, 11);
    }, 30000);
});

describe('check-editor-types.mjs 的退出码（editor / 主仓 / 未知来源三分类）', () =>
{
    /**
     * 造一个假 `npm.cmd`：把指定的 tsc 日志原样打给脚本（脚本已把 stdout 重定向到 `.verify` 日志）。
     *
     * @param root 合成仓库根
     * @param log 要回放的 tsc 输出
     * @param exitCode 假 npm 的退出码
     */
    function fakeNpm(root: string, log: string, exitCode: number)
    {
        const logFile = join(root, 'fake-tsc.log');

        writeFileSync(logFile, log, 'utf8');
        // Windows：cmd.exe 走 npm.cmd
        writeFile(root, 'bin/npm.cmd', [
            '@echo off',
            `type "${logFile}"`,
            `exit /b ${exitCode}`,
            '',
        ].join('\r\n'));
        // POSIX（CI 的 Ubuntu）：/bin/sh 直接找可执行的 `npm`。两条都要写，用例才能跨平台。
        writeFile(root, 'bin/npm', [
            '#!/bin/sh',
            `cat "${logFile.replace(/\\/g, '/')}"`,
            `exit ${exitCode}`,
            '',
        ].join('\n'));
        chmodSync(join(root, 'bin/npm'), 0o755);
    }

    /**
     * 跑一次「假 npm」驱动的编辑器类型门禁。
     *
     * @param log 回放的 tsc 输出
     * @param exitCode 假 npm 退出码
     * @returns 运行结果
     */
    function runWithNpm(log: string, exitCode: number)
    {
        const root = makeRepo('gate-accept-editor-types-');

        copyScript(root, 'check-editor-types.mjs');
        fakeNpm(root, log, exitCode);

        const result = runAndClean(root, 'check-editor-types.mjs', {
            env: { PATH: `${join(root, 'bin')}${delimiter}${process.env.PATH ?? ''}` },
        });

        return result;
    }

    it('tsc 无错误行且退出 0 → 退出码 0（0 错误是合法状态）', () =>
    {
        const result = runWithNpm('', 0);

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('✅ editor 自身 0 类型错误');
    }, 30000);

    it('★ editor 自身 1 条错误 → 退出码 1，并报出条数', () =>
    {
        const result = runWithNpm('src/App.ts(1,1): error TS2322: 故意坏掉\n', 1);

        expect(result.status).toBe(1);
        expect(result.stdout).toContain('❌ editor 自身类型错误 1 条');
    }, 30000);

    it('★ 白名单之外的主仓错误 → 退出码 1（空白名单不允许任何上游噪音）', () =>
    {
        const result = runWithNpm('../feng3d/src/core/View.ts(1,1): error TS2322: 上游噪音\n', 1);

        expect(result.status).toBe(1);
        expect(result.stdout).toContain('❌ 未知来源的错误 1 条');
    }, 30000);

    it('★ 既不属于 editor 也不属于已知主仓路径 → 退出码 1（不悄悄算成噪音）', () =>
    {
        const result = runWithNpm('mystery/pkg/file.ts(1,1): error TS1005: 未知来源\n', 1);

        expect(result.status).toBe(1);
        expect(result.stdout).toContain('❌ 未知来源的错误 1 条');
    }, 30000);

    it('★ 工具非 0 退出但没有一条 `error TS` 行 → 退出码 1（不能静默当通过）', () =>
    {
        const result = runWithNpm('tsc 起不来（这行不是错误）\n', 2);

        expect(result.status).toBe(1);
        expect(result.stdout).toContain('但没有解析到 error TS 行');
    }, 30000);
});

describe('check-editor-host-options.mjs 的退出码（命令行显式 > 配置文件 > 缺省）', () =>
{
    it('真仓库上配置文件与命令行优先级正确 → 退出码 0', () =>
    {
        const result = runGate(REPO, 'check-editor-host-options.mjs');

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('✅ 启动参数优先级通过');
        expectCheckCount(result.stdout, 5);
    }, 30000);

    it('★ 假宿主回放出错误的生效端口与层序 → 退出码 1，两条优先级判据都变红', () =>
    {
        const root = makeRepo('gate-accept-host-options-');

        copyScript(root, 'check-editor-host-options.mjs');
        // 假宿主：命令行不给时回 3000（应为配置文件里的 3100）；给了 --port 0 时又回 3100
        writeFile(root, 'packages/editor/bin/serve.mjs', [
            'const argv = process.argv.slice(2);',
            '',
            "if (argv.includes('--port'))",
            '{',
            "    console.log('生效 port=3100');",
            "    console.log('配置层：内置默认');",
            '}',
            'else',
            '{',
            "    console.log('生效 port=3000');",
            "    console.log('配置层：内置默认 → /probe/editor.config.jsonc');",
            '}',
            '',
            'setInterval(() => {}, 1000);',
            '',
        ].join('\n'));

        const result = runAndClean(root, 'check-editor-host-options.mjs');

        expect(result.status).toBe(1);
        expect(result.stdout).toContain('FAIL  配置文件里的 port 生效（命令行没给）');
        expect(result.stdout).toContain('FAIL  **命令行显式给的赢过配置文件**');
        expectCheckCount(result.stdout, 5);
    }, 30000);
});

/**
 * 假桥接宿主的公共骨架：起一个只实现脚本用到的 HTTP 端点的服务，并打印脚本等待的启动行。
 *
 * @param endpoints 处理函数源码（`async (req, url, send) => boolean`，返回 `true` 表示已处理）
 * @param setup 模块级状态（端点要跨请求共享的东西放这里，例如队列 / `Map`）
 * @returns 可写入 `<root>/packages/editor/bin/serve.mjs` 的模块源码
 */
function fakeServeSource(endpoints: string, setup = '')
{
    return [
        "import { createServer } from 'node:http';",
        '',
        setup,
        '',
        'const server = createServer(async (req, res) =>',
        '{',
        "    const url = new URL(req.url ?? '/', 'http://127.0.0.1');",
        '    const send = (status, body, contentType = \'application/json\') =>',
        '    {',
        '        res.writeHead(status, { \'content-type\': contentType });',
        '        res.end(contentType === \'application/json\' ? JSON.stringify(body) : body);',
        '    };',
        '',
        '    if (await handle(req, url, send)) return;',
        '',
        '    send(404, { error: \'not found\' });',
        '});',
        '',
        'async function handle(req, url, send)',
        '{',
        endpoints,
        '',
        '    return false;',
        '}',
        '',
        "server.listen(0, '127.0.0.1', () =>",
        '{',
        '    const address = server.address();',
        '',
        '    console.log(`已启动：http://127.0.0.1:${address.port}/`);',
        "    console.log('桥接一次性 token：fake-token');",
        '});',
        '',
    ].join('\n');
}

/**
 * 读请求体（JSON）。
 *
 * @param req 请求对象
 * @returns 解析后的对象
 */
function bodySource()
{
    return [
        "    let raw = '';",
        '    for await (const chunk of req) raw += chunk;',
        '',
        "    const body = raw ? JSON.parse(raw) : {};",
    ].join('\n');
}

describe('check-bridge-relay.mjs 的退出码（协议端点 + 派发即移除）', () =>
{
    it('真宿主上完整往返、长轮询唤醒、定向投递 → 退出码 0', () =>
    {
        const result = runGate(REPO, 'check-bridge-relay.mjs');

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('✅ 桥接中继协议验收通过');
        expectCheckCount(result.stdout, 14);
    }, 30000);

    it('★ 破坏「派发即移除」→ 退出码 1，且一次性语义那条判据变红', () =>
    {
        const root = makeRepo('gate-accept-bridge-relay-');

        copyScript(root, 'check-bridge-relay.mjs');
        writeFile(root, 'packages/editor/bin/serve.mjs', fakeServeSource([
            "    if (req.method === 'GET' && url.pathname === '/__editor-bridge/ping')",
            '    {',
            "        send(200, { ok: true, name: 'feng3d-editor-bridge', clients: [], duplicated: [] });",
            '',
            '        return true;',
            '    }',
            '',
            "    if (req.method === 'POST' && url.pathname === '/__editor-bridge/call')",
            '    {',
            bodySource(),
            '',
            '        if (!body.method)',
            '        {',
            "            send(400, { error: '缺少 method' });",
            '',
            '            return true;',
            '        }',
            '',
            "        const id = `r${++seq}`;",
            '',
            '        pending.push({ id, method: body.method, target: body.target });',
            '        send(200, { id });',
            '',
            '        return true;',
            '    }',
            '',
            "    if (req.method === 'GET' && url.pathname === '/__editor-bridge/pending')",
            '    {',
            "        const clientId = url.searchParams.get('clientId') ?? '';",
            '',
            '        // 破坏实验：把刚派发的那条留一份「幽灵副本」，下一次同客户端轮询会再取到它；',
            '        // 其他客户端照常走正常队列，于是定向投递等判据不受影响（红只来自派发即移除）。',
            "        if (clientId === 'relay-check' && stale.length > 0)",
            '        {',
            '            send(200, { requests: stale.splice(0) });',
            '',
            '            return true;',
            '        }',
            '',
            '        const index = pending.findIndex((entry) => !entry.target || entry.target === clientId);',
            '        const matched = index < 0 ? null : pending.splice(index, 1)[0];',
            '',
            "        if (matched && clientId === 'relay-check') stale.push(matched);",
            '',
            '        send(200, { requests: matched ? [matched] : [] });',
            '',
            '        return true;',
            '    }',
            '',
            "    if (req.method === 'POST' && url.pathname === '/__editor-bridge/result')",
            '    {',
            bodySource(),
            '',
            '        const payload = { ok: body.ok !== false, result: body.result };',
            '',
            '        results.set(body.id, payload);',
            '        waiters.get(body.id)?.(payload);',
            '        waiters.delete(body.id);',
            '        send(200, { received: true });',
            '',
            '        return true;',
            '    }',
            '',
            "    if (req.method === 'GET' && url.pathname === '/__editor-bridge/result')",
            '    {',
            "        const id = url.searchParams.get('id');",
            '',
            '        if (!id)',
            '        {',
            "            send(400, { error: '缺少 id' });",
            '',
            '            return true;',
            '        }',
            '',
            '        if (results.has(id))',
            '        {',
            '            send(200, results.get(id));',
            '',
            '            return true;',
            '        }',
            '',
            '        const payload = await new Promise((resolve_) =>',
            '        {',
            '            waiters.set(id, resolve_);',
            '            setTimeout(() => resolve_({ ok: false, error: \'timeout\' }), 20000);',
            '        });',
            '',
            '        send(200, payload);',
            '',
            '        return true;',
            '    }',
            '',
            "    if (req.method === 'GET' && url.pathname === '/index.html')",
            '    {',
            '        send(200, \'<!doctype html><html><body>probe</body></html>\', \'text/html\');',
            '',
            '        return true;',
            '    }',
            '',
        ].join('\n'), [
            'const pending = [];',
            'const stale = [];',
            'const results = new Map();',
            'const waiters = new Map();',
            'let seq = 0;',
        ].join('\n')));

        const result = runAndClean(root, 'check-bridge-relay.mjs');

        expect(result.status).toBe(1);
        expect(result.stdout).toContain('FAIL  派发即移除（一次性语义，再取就没了）');
        expectCheckCount(result.stdout, 14);
    }, 30000);
});

describe('check-editor-host-batch.mjs 的退出码（批量一致 + 越界逐条拒绝）', () =>
{
    it('真宿主上批量与逐个逐字节一致、越界只拒绝那一条 → 退出码 0', () =>
    {
        const result = runGate(REPO, 'check-editor-host-batch.mjs');

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('✅ 批量读通过');
        expectCheckCount(result.stdout, 10);
    }, 30000);

    it('★ 越界路径也照读（不拒绝）→ 退出码 1，且边界那条判据变红', () =>
    {
        const root = makeRepo('gate-accept-host-batch-');

        copyScript(root, 'check-editor-host-batch.mjs');
        // 假宿主：只实现脚本用到的两个方法；`..` 分支故意不拒绝，以击穿越界判据
        writeFile(root, 'packages/editor/bin/serve.mjs', fakeServeSource([
            "    if (req.method === 'POST' && url.pathname === '/__editor-bridge/call')",
            '    {',
            bodySource(),
            '',
            "        const id = `r${++seq}`;",
            '',
            '        requests.set(id, { method: body.method, params: body.params ?? {} });',
            '        send(200, { id });',
            '',
            '        return true;',
            '    }',
            '',
            "    if (req.method === 'GET' && url.pathname === '/__editor-bridge/result')",
            '    {',
            "        const id = url.searchParams.get('id');",
            '        const entry = requests.get(id);',
            '',
            '        if (!entry)',
            '        {',
            "            send(200, { ok: false, error: 'no such id' });",
            '',
            '            return true;',
            '        }',
            '',
            '        try',
            '        {',
            "            if (entry.method === 'host.workspace.readText')",
            '            {',
            '                send(200, { ok: true, result: readTextOf(project, entry.params.path) });',
            '            }',
            "            else if (entry.method === 'host.workspace.readMany')",
            '            {',
            '                send(200, { ok: true, result: readManyOf(project, entry.params.paths) });',
            '            }',
            '            else',
            '            {',
            "                throw new Error('未知方法：' + entry.method);",
            '            }',
            '        }',
            '        catch (error)',
            '        {',
            '            send(200, { ok: false, error: error.message });',
            '        }',
            '',
            '        return true;',
            '    }',
            '',
            "    if (req.method === 'GET' && url.pathname === '/index.html')",
            '    {',
            '        send(200, \'<!doctype html><html><body>probe</body></html>\', \'text/html\');',
            '',
            '        return true;',
            '    }',
            '',
        ].join('\n'), [
            'const requests = new Map();',
            'let seq = 0;',
            'const argv = process.argv.slice(2);',
            "const project = argv[argv.indexOf('--project') + 1];",
            "const { readText: readTextOf, readMany: readManyOf } = await import('./serve-helpers.mjs');",
        ].join('\n')));

        // 边界与读取实现单独放一个模块，几何上更接近「宿主里那条真链路」
        writeFile(root, 'packages/editor/bin/serve-helpers.mjs', [
            "import { readFileSync } from 'node:fs';",
            "import { resolve, sep } from 'node:path';",
            '',
            'export function resolveInside(project, path)',
            '{',
            '    const full = resolve(project, path);',
            '',
            '    if (full !== project && !full.startsWith(project + sep)) throw new Error(`路径越出项目目录：${path}`);',
            '',
            '    return full;',
            '}',
            '',
            'export function readText(project, path)',
            '{',
            '    return readFileSync(resolveInside(project, path), \'utf8\');',
            '}',
            '',
            'export function readMany(project, paths)',
            '{',
            "    if (!Array.isArray(paths)) throw new Error('readMany 的参数必须是路径数组');",
            '',
            '    return paths.map((path) =>',
            '    {',
            '        try',
            '        {',
            '            // 破坏实验：越界路径也照读（判据应当只拒绝那一条，且内容不许回来）',
            "            if (path.includes('..')) return { path, text: readFileSync(resolve(project, path), 'utf8') };",
            '',
            '            return { path, text: readText(project, path) };',
            '        }',
            '        catch (error)',
            '        {',
            '            return { path, error: error.message };',
            '        }',
            '    });',
            '}',
            '',
        ].join('\n'));

        const result = runAndClean(root, 'check-editor-host-batch.mjs');

        expect(result.status).toBe(1);
        expect(result.stdout).toContain('FAIL  ★ 越界路径**只拒绝那一条**');
        expectCheckCount(result.stdout, 10);
    }, 60000);
});
