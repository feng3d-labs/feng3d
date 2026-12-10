import { spawnSync } from 'node:child_process';
import { closeSync, copyFileSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

/**
 * 两条「外部工具驱动」的门禁的退出码回归（issue #652 · 第四批 · 做法 4）。
 *
 * ## 为什么这两条要特殊驱动
 *
 * `check-strict-dirs.mjs`（R6）与 `check-bundle-size.mjs`（R9）的判据都不在脚本里，而在
 * **外部工具的输出**上：
 *
 * | 脚本 | 判据 | 外部工具 |
 * |---|---|---|
 * | `check-strict-dirs.mjs` | 从 tsc 输出里按**路径**分类：白名单目录内的错误计入、跨包路径不计入 | `node_modules/typescript/bin/tsc` |
 * | `check-bundle-size.mjs` | 用 esbuild 真打 3 档入口、与基线比对 byte 天花板（含 2% 容忍） | `esbuild` |
 *
 * 直接跑真实工具只能验「当前仓库是绿的」，验不了判据：要让它红就得把仓库改坏（不可能），
 * 或者把阈值写错（那只是改基线，不是判据）。所以这两组用例**把外部工具换成桩**：
 * 脚本仍原样复制进临时仓库、走完整分支与 `process.exit`，只有 tsc / esbuild 的输出由用例控制。
 * 桩只替掉「测量」，被测的仍是脚本自己的**分类、计数、天花板、基线读取**。
 *
 * 桩的接线方式（与脚本的取值一致，改坏即红）：
 * - `check-strict-dirs.mjs` 用 `ROOT/node_modules/typescript/bin/tsc`，桩从环境变量
 *   `FAKE_TSC_OUTPUT` 回放输出；
 * - `check-bundle-size.mjs` 用 `await import('esbuild')`，复制件按模块解析规则会命中
 *   `临时仓库/node_modules/esbuild`，桩从 `FAKE_ESBUILD_SIZES` 取每档 raw 字节数。
 *
 * 若将来脚本改了取工具路径的方式，这些用例会**红**（而不是静默变成测真实工具），
 * 提示需要同步更新驱动方式。
 */

const REPO = process.cwd();

/** 桩 tsc 的回放变量 */
const FAKE_TSC_OUTPUT = 'FAKE_TSC_OUTPUT';

/** 桩 esbuild 的每档 raw 字节数（JSON） */
const FAKE_ESBUILD_SIZES = 'FAKE_ESBUILD_SIZES';

/** 两条被测脚本共用的「三档实测体积」 */
const SIZES = { minimal: 1000, core: 2000, full: 3000 };

/**
 * 在临时仓库根下写一个文件（自动建父目录）。
 *
 * @param root 临时仓库根
 * @param rel 相对仓库根路径
 * @param content 文件内容
 */
function writeFile(root: string, rel: string, content: string)
{
    const full = join(root, rel);

    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
}

/** 一次桩驱动用例的可选项 */
interface StubRunOptions
{
    /** 额外铺的文件（相对仓库根 → 内容） */
    files?: Record<string, string>;
    /** 传给子进程的环境变量（与 `process.env` 合并） */
    env?: Record<string, string>;
    /** 脚本参数 */
    args?: string[];
    /** 跑完后要读回的文件（相对仓库根），用于断言 `--update` 写出的基线 */
    readAfter?: string[];
}

/**
 * 把脚本原样复制进临时仓库，用桩外部工具跑一次，返回退出码与输出。
 *
 * @param script scripts/ 下的脚本名
 * @param options 文件 / 环境变量 / 参数 / 读回清单
 * @returns 退出码、stdout、stderr、读回的文件内容
 */
function runStubbed(script: string, options: StubRunOptions = {})
{
    const root = mkdtempSync(join(tmpdir(), 'feng3d-gate-stub-'));
    const outFile = join(root, '__stdout.log');
    const errFile = join(root, '__stderr.log');

    try
    {
        // 复制而不是软链：脚本的 ROOT 取 process.cwd()，复制进 <临时仓库>/scripts/ 后
        // 它对 node_modules 的解析也落在临时仓库里 —— 桩才能接管外来工具。
        mkdirSync(join(root, 'scripts'), { recursive: true });
        copyFileSync(join(REPO, 'scripts', script), join(root, 'scripts', script));

        for (const [rel, content] of Object.entries(options.files ?? {})) writeFile(root, rel, content);

        const out = openSync(outFile, 'w');
        const err = openSync(errFile, 'w');
        let result;

        try
        {
            result = spawnSync(process.execPath, [join(root, 'scripts', script), ...(options.args ?? [])], {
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

        const reads: Record<string, string> = {};

        for (const rel of options.readAfter ?? [])
        {
            try
            {
                reads[rel] = readFileSync(join(root, rel), 'utf8');
            }
            catch
            {
                reads[rel] = '';
            }
        }

        return { status: result.status, stdout: readFileSync(outFile, 'utf8'), stderr: readFileSync(errFile, 'utf8'), reads };
    }
    finally
    {
        // Windows 上子进程刚退出时目录句柄可能还挂着（EBUSY），重试几次再放弃：
        // 否则「用例断言全对、却死在清理上」，是纯粹的假红。
        rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
}

/** 桩 tsc：把 `FAKE_TSC_OUTPUT` 原样打到 stdout（不解析参数，与真 tsc 的出口一样是 0） */
const FAKE_TSC_FILES: Record<string, string> = {
    'node_modules/typescript/package.json': `${JSON.stringify({
        name: 'typescript',
        version: '0.0.0',
        type: 'commonjs',
    }, null, 4)}\n`,
    'node_modules/typescript/bin/tsc': 'process.stdout.write(process.env.FAKE_TSC_OUTPUT ?? "");\n',
};

describe('check-strict-dirs.mjs 的退出码（R6 目录白名单 + tsc 输出分类）', () =>
{
    it('白名单目录 0 错误 → 退出码 0', () =>
    {
        const result = runStubbed('check-strict-dirs.mjs', { files: FAKE_TSC_FILES });

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('白名单检查通过');
    }, 30000);

    it('★ 白名单目录内 1 条 strictNullChecks 错误 → 退出码 1 且报条数', () =>
    {
        const result = runStubbed('check-strict-dirs.mjs', {
            files: FAKE_TSC_FILES,
            env: { [FAKE_TSC_OUTPUT]: 'src/core/View.ts(10,5): error TS2322: 类型不匹配\n' },
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('还有 1 个错误');
        expect(result.stderr).toContain('src/core/View.ts');
    }, 30000);

    it('★ `packages/feng3d/src/...` 形式（tsc 的另一种前缀）同样计入 → 退出码 1', () =>
    {
        const result = runStubbed('check-strict-dirs.mjs', {
            files: FAKE_TSC_FILES,
            env: { [FAKE_TSC_OUTPUT]: 'packages/feng3d/src/core/View.ts(3,1): error TS2531: 可能为空\n' },
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('还有 1 个错误');
    }, 30000);

    it('★ 依赖包里的同名目录（`../math/src/...`）不计入 → 退出码 0（#91 的回归点）', () =>
    {
        const result = runStubbed('check-strict-dirs.mjs', {
            files: FAKE_TSC_FILES,
            env: { [FAKE_TSC_OUTPUT]: '../math/src/bezier/Bezier.ts(1,1): error TS2322: 不属于本目录\n' },
        });

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('0 错误');
        expect(result.stdout).toContain('跨包/其它噪音');
    }, 30000);

    it('★ 混合输出：只数白名单内的 1 条，跨包噪音不混进来 → 退出码 1', () =>
    {
        const result = runStubbed('check-strict-dirs.mjs', {
            files: FAKE_TSC_FILES,
            env: {
                [FAKE_TSC_OUTPUT]: [
                    '../math/src/bezier/Bezier.ts(1,1): error TS2322: 跨包',
                    'src/animation/Animation.ts(7,2): error TS2531: 本目录',
                    '../feng3d/src/core/other.ts(2,2): error TS2322: 别的包',
                    '',
                ].join('\n'),
            },
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('还有 1 个错误');
        expect(result.stderr).toContain('src/animation/Animation.ts');
    }, 30000);

    it('输出里没有 `error TS` 行（普通日志）→ 退出码 0（不误报）', () =>
    {
        const result = runStubbed('check-strict-dirs.mjs', {
            files: FAKE_TSC_FILES,
            env: { [FAKE_TSC_OUTPUT]: 'tsc 正在检查（这行不是错误）\n' },
        });

        expect(result.status).toBe(0);
    }, 30000);
});

/**
 * 造一份桩 esbuild 包（`await import('esbuild')` 从复制件的 `临时仓库/node_modules` 解析）。
 *
 * 每档体积由 `FAKE_ESBUILD_SIZES` 控制；`metafile` 给出一份最小的 chunk 分析，
 * 好让 `--report` 分支也能跑通。
 *
 * @returns 相对路径 → 内容
 */
function fakeEsbuildFiles(): Record<string, string>
{
    return {
        'node_modules/esbuild/package.json': `${JSON.stringify({
            name: 'esbuild',
            version: '0.0.0',
            type: 'module',
            main: 'index.mjs',
        }, null, 4)}\n`,
        'node_modules/esbuild/index.mjs': [
            'export async function build(options)',
            '{',
            '    const sizes = JSON.parse(process.env.FAKE_ESBUILD_SIZES ?? "{}");',
            '    const file = String(options.entryPoints?.[0] ?? "");',
            '    const tier = /bundle-size-([a-z]+)\\.ts$/.exec(file)?.[1] ?? "unknown";',
            '    const raw = sizes[tier] ?? 100;',
            '    const contents = Buffer.from("x".repeat(raw));',
            '',
            '    return {',
            '        outputFiles: [{ contents }],',
            '        metafile: {',
            '            outputs: {',
            '                [String(options.outfile ?? "out.js")]: { inputs: { "src/a.ts": { bytesInOutput: raw } } },',
            '            },',
            '        },',
            '    };',
            '}',
            '',
        ].join('\n'),
    };
}

/** 某一档 `raw` 字节数对应的 gzip 字节数（与脚本里的 `gzipSync(raw).length` 同一算法） */
function gzipOf(raw: number)
{
    return gzipSync(Buffer.from('x'.repeat(raw))).length;
}

/**
 * 造一份包体基线。
 *
 * @param tiers 每档的 `{ raw, gzip }`；省略的档位表示「基线里没有这一档」
 * @returns 基线 JSON 文本
 */
function baselineOf(tiers: Record<string, { raw: number; gzip: number }>)
{
    return `${JSON.stringify({ note: 'fixture', tolerance: 0.02, tiers }, null, 4)}\n`;
}

/** 三档都正好等于实测的基线（干净底稿） */
function exactBaseline()
{
    const tiers: Record<string, { raw: number; gzip: number }> = {};

    for (const [tier, raw] of Object.entries(SIZES)) tiers[tier] = { raw, gzip: gzipOf(raw) };

    return baselineOf(tiers);
}

describe('check-bundle-size.mjs 的退出码（R9 包体 byte 天花板）', () =>
{
    it('实测体积正好等于基线 → 退出码 0', () =>
    {
        const result = runStubbed('check-bundle-size.mjs', {
            files: { ...fakeEsbuildFiles(), 'scripts/bundle-size-baseline.json': exactBaseline() },
            env: { [FAKE_ESBUILD_SIZES]: JSON.stringify(SIZES) },
        });

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('包体在 byte 天花板之内');
    }, 30000);

    it('基线略小但仍在 2% 容忍内 → 退出码 0（边界，不误报）', () =>
    {
        const tiers = {
            minimal: { raw: 980, gzip: gzipOf(SIZES.minimal) },
            core: { raw: SIZES.core, gzip: gzipOf(SIZES.core) },
            full: { raw: SIZES.full, gzip: gzipOf(SIZES.full) },
        };

        const result = runStubbed('check-bundle-size.mjs', {
            files: { ...fakeEsbuildFiles(), 'scripts/bundle-size-baseline.json': baselineOf(tiers) },
            env: { [FAKE_ESBUILD_SIZES]: JSON.stringify(SIZES) },
        });

        expect(result.status).toBe(0);
    }, 30000);

    it('★ 超出容忍 1 字节（基线 979 → 天花板 999）→ 退出码 1', () =>
    {
        const tiers = {
            minimal: { raw: 979, gzip: gzipOf(SIZES.minimal) },
            core: { raw: SIZES.core, gzip: gzipOf(SIZES.core) },
            full: { raw: SIZES.full, gzip: gzipOf(SIZES.full) },
        };

        const result = runStubbed('check-bundle-size.mjs', {
            files: { ...fakeEsbuildFiles(), 'scripts/bundle-size-baseline.json': baselineOf(tiers) },
            env: { [FAKE_ESBUILD_SIZES]: JSON.stringify(SIZES) },
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('超过天花板 999 B');
        expect(result.stderr).toContain('包体超出天花板');
    }, 30000);

    it('★ gzip 维度单独越界 → 退出码 1（raw 在容忍内也要红）', () =>
    {
        const tiers = {
            minimal: { raw: SIZES.minimal, gzip: gzipOf(SIZES.minimal) - 10 },
            core: { raw: SIZES.core, gzip: gzipOf(SIZES.core) },
            full: { raw: SIZES.full, gzip: gzipOf(SIZES.full) },
        };

        const result = runStubbed('check-bundle-size.mjs', {
            files: { ...fakeEsbuildFiles(), 'scripts/bundle-size-baseline.json': baselineOf(tiers) },
            env: { [FAKE_ESBUILD_SIZES]: JSON.stringify(SIZES) },
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('的 gzip 体积');
    }, 30000);

    it('★ 基线里缺一档（新增档位后忘了 --update）→ 退出码 1', () =>
    {
        const tiers = {
            minimal: { raw: SIZES.minimal, gzip: gzipOf(SIZES.minimal) },
            core: { raw: SIZES.core, gzip: gzipOf(SIZES.core) },
        };

        const result = runStubbed('check-bundle-size.mjs', {
            files: { ...fakeEsbuildFiles(), 'scripts/bundle-size-baseline.json': baselineOf(tiers) },
            env: { [FAKE_ESBUILD_SIZES]: JSON.stringify(SIZES) },
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('基线里没有这一档');
    }, 30000);

    it('★ 读不到基线 → 退出码 1（不能用「没有基线」当零存量）', () =>
    {
        const result = runStubbed('check-bundle-size.mjs', {
            files: fakeEsbuildFiles(),
            env: { [FAKE_ESBUILD_SIZES]: JSON.stringify(SIZES) },
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('读不到基线');
    }, 30000);

    it('--report 只打印 chunk 分析、不判定 → 退出码 0', () =>
    {
        const result = runStubbed('check-bundle-size.mjs', {
            files: fakeEsbuildFiles(),
            env: { [FAKE_ESBUILD_SIZES]: JSON.stringify(SIZES) },
            args: ['--report'],
        });

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('最占地方的源文件');
    }, 30000);

    it('--update 重写基线（改基线的唯一入口）→ 退出码 0 且写入实测值', () =>
    {
        const result = runStubbed('check-bundle-size.mjs', {
            files: fakeEsbuildFiles(),
            env: { [FAKE_ESBUILD_SIZES]: JSON.stringify(SIZES) },
            args: ['--update'],
            readAfter: ['scripts/bundle-size-baseline.json'],
        });

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('已写入基线');

        const baseline = JSON.parse(result.reads['scripts/bundle-size-baseline.json']);

        expect(baseline.tiers.minimal.raw).toBe(SIZES.minimal);
        expect(baseline.tiers.full.raw).toBe(SIZES.full);
    }, 30000);
});
