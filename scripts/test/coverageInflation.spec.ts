import { spawnSync } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 覆盖率虚高门禁 `scripts/check-coverage-inflation.mjs` 的判据回归（issue #693 任务 4）。
 *
 * 目的：**证明门禁没有空转**。用真实子进程在临时仓库里跑完整脚本，构造合成
 * `coverage/coverage-final.json` + 基线，断言两件事：
 *
 * 1. 「函数计数被夸大」的破坏性样例**必须 exit 1**（判据命中、基线外新增即失败）；
 * 2. 普通文件（函数计数互不相同）、函数计数全等但 ≠ 顶层计数、纯 enum / 常量模块
 *    **必须 exit 0**（不能把真执行或 `real-const` 误报成虚高）。
 *
 * 另有两条守基线语义（issue #693 方案 2）：已登记 `function-count-only` 的条目 exit 0 且提示
 * 「仅豁免函数维度的失真提示」；`type` 缺失 / 拼错必须 exit 1，避免字段退化成装饰。
 * 最后一条守 `--update` 不会把人工复核的 `function-count-only` 改回 `inflated`。
 *
 * 子进程输出**重定向到临时文件**（而不是 `stdio: 'pipe'`）：受限沙箱禁止命名管道，
 * pipe 会直接 `spawn EPERM`，整套门禁测试都无法运行（与 `imperativeConstruction.spec.ts` 同法）。
 */
const REPO = process.cwd();
const GATE = join(REPO, 'scripts', 'check-coverage-inflation.mjs');
const BASELINE = 'scripts/coverage-inflation-baseline.json';
const PROBE = 'packages/probe/src/Probe.ts';
const CONST_ONLY = 'packages/probe/src/ConstOnly.ts';
const PROBE_SOURCE = [
    'export class Probe',
    '{',
    '    static run() { return 1; }',
    '}',
    '',
].join('\n');

interface Loc
{
    start: { line: number; column: number };
    end: { line: number; column: number };
}

interface CoverageEntry
{
    statementMap: Record<number, Loc>;
    fnMap: Record<number, { name: string; loc: Loc }>;
    s: Record<number, number>;
    f: Record<number, number>;
}

interface BaselineFile
{
    entries?: Record<string, { type?: string; note?: string; statements?: number }>;
}

/**
 * 造一条 istanbul 语句范围。
 *
 * @param line 起始行
 * @returns 范围
 */
function loc(line: number): Loc
{
    return { start: { line, column: 0 }, end: { line, column: 5 } };
}

/**
 * 造一个文件的覆盖数据。
 *
 * 语句布局：顶层语句从第 1 行起；第 i 个函数体占第 `100 + i * 10` 起 8 行，函数体内语句
 * 放在该范围内——这样脚本「顶层 / 函数体内」的反选结果完全由入参决定。
 *
 * @param fnCounts 每个函数的 `f` 计数
 * @param topCounts 每条模块顶层语句的计数
 * @param bodyCounts 每个函数体内的语句计数（下标与 `fnCounts` 对齐）
 * @returns 覆盖数据
 */
function makeEntry(fnCounts: number[], topCounts: number[], bodyCounts: number[][]): CoverageEntry
{
    const entry: CoverageEntry = { statementMap: {}, fnMap: {}, s: {}, f: {} };
    let key = 0;

    /**
     * 追加一条语句。
     *
     * @param line 起始行
     * @param count 命中次数
     */
    function addStatement(line: number, count: number): void
    {
        entry.statementMap[key] = loc(line);
        entry.s[key] = count;
        key += 1;
    }

    topCounts.forEach((count, i) => addStatement(i + 1, count));

    fnCounts.forEach((count, i) =>
    {
        const startLine = 100 + i * 10;

        entry.fnMap[i] = {
            name: `fn${i}`,
            loc: { start: { line: startLine, column: 0 }, end: { line: startLine + 8, column: 0 } },
        };
        entry.f[i] = count;
        (bodyCounts[i] ?? []).forEach((bodyCount, j) => addStatement(startLine + 1 + j, bodyCount));
    });

    return entry;
}

/**
 * 把多个文件拼成 `coverage-final.json` 的内容（绝对路径用 `<ROOT>` 占位，由 `runGate` 替换）。
 *
 * @param files 相对仓库根路径 → 覆盖数据
 * @returns JSON 文本
 */
function coverageJson(files: Record<string, CoverageEntry>): string
{
    const json: Record<string, CoverageEntry> = {};

    for (const [rel, entry] of Object.entries(files)) json[`<ROOT>/${rel}`] = entry;

    return JSON.stringify(json);
}

/**
 * 造一份基线文件内容。
 *
 * @param entries 条目表
 * @returns JSON 文本
 */
function baselineJson(entries: Record<string, unknown>): string
{
    return JSON.stringify({ note: '测试用基线', criteria: 'test', entries }, null, 4);
}

/**
 * 在临时仓库里跑真实门禁脚本。
 *
 * @param files 探针文件（相对仓库根 → 内容，绝对路径用 `<ROOT>` 占位）
 * @param args 命令行参数
 * @returns 退出码、输出与跑完后的基线（存在时）
 */
function runGate(files: Record<string, string>, args: string[] = [])
{
    const root = mkdtempSync(join(tmpdir(), 'feng3d-coverage-gate-'));
    const outFile = join(root, '__stdout.log');
    const errFile = join(root, '__stderr.log');

    try
    {
        const gateFile = join(root, 'scripts', 'check-coverage-inflation.mjs');

        mkdirSync(dirname(gateFile), { recursive: true });
        copyFileSync(GATE, gateFile);

        const rootPosix = root.replace(/\\/g, '/');

        for (const [rel, content] of Object.entries(files))
        {
            const full = join(root, rel);

            mkdirSync(dirname(full), { recursive: true });
            writeFileSync(full, content.replaceAll('<ROOT>', rootPosix), 'utf8');
        }

        const out = openSync(outFile, 'w');
        const err = openSync(errFile, 'w');
        let result;

        try
        {
            result = spawnSync(process.execPath, [gateFile, ...args], { cwd: root, stdio: ['ignore', out, err] });
        }
        finally
        {
            closeSync(out);
            closeSync(err);
        }

        const baselineFile = join(root, BASELINE);

        return {
            status: result.status,
            stdout: readFileSync(outFile, 'utf8'),
            stderr: readFileSync(errFile, 'utf8'),
            baseline: existsSync(baselineFile) ? (JSON.parse(readFileSync(baselineFile, 'utf8')) as BaselineFile) : null,
        };
    }
    finally
    {
        rmSync(root, { recursive: true, force: true });
    }
}

describe('覆盖率虚高判据（脚本退出码）', () =>
{
    it('★ 破坏性：函数计数全等且等于顶层语句计数 → exit 1（基线外新增即失败）', () =>
    {
        const result = runGate({
            'coverage/coverage-final.json': coverageJson({ [PROBE]: makeEntry([5, 5], [5], [[4, 2]]) }),
            [PROBE]: PROBE_SOURCE,
            [BASELINE]: baselineJson({}),
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('新增了「覆盖率虚高」文件');
        expect(result.stderr).toContain(PROBE);
    }, 30000);

    it('普通文件：函数计数互不相同 → exit 0（真执行不能误报）', () =>
    {
        const result = runGate({
            'coverage/coverage-final.json': coverageJson({ [PROBE]: makeEntry([3, 7], [5], [[1], [2]]) }),
            [PROBE]: PROBE_SOURCE,
            [BASELINE]: baselineJson({}),
        });

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('没有新增覆盖率虚高文件');
    }, 30000);

    it('函数计数全等但 ≠ 顶层语句计数 → exit 0（判据要求两者相等）', () =>
    {
        const result = runGate({
            'coverage/coverage-final.json': coverageJson({ [PROBE]: makeEntry([5, 5], [9], [[4, 2]]) }),
            [PROBE]: PROBE_SOURCE,
            [BASELINE]: baselineJson({}),
        });

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('没有新增覆盖率虚高文件');
    }, 30000);

    it('纯 enum / 常量模块（源码无函数体）→ exit 0（判 real-const，不计入虚高）', () =>
    {
        const result = runGate({
            'coverage/coverage-final.json': coverageJson({ [CONST_ONLY]: makeEntry([9], [9], [[9]]) }),
            [CONST_ONLY]: 'export const A = 1;\n',
            [BASELINE]: baselineJson({}),
        });

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('real-const 1 个');
    }, 30000);
});

describe('基线 type 语义（issue #693 方案 2）', () =>
{
    it('已登记 function-count-only 的同型文件 → exit 0，并提示仅豁免函数维度', () =>
    {
        const entry = makeEntry([5, 5], [5], [[4, 2]]);

        const result = runGate({
            'coverage/coverage-final.json': coverageJson({ [PROBE]: entry }),
            [PROBE]: PROBE_SOURCE,
            [BASELINE]: baselineJson({
                [PROBE]: {
                    type: 'function-count-only',
                    statements: 3,
                    coveredStatements: 3,
                    functions: 2,
                    loadCount: 5,
                    note: '函数计数被夸大，语句 / 行覆盖真实',
                },
            }),
        });

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('仅豁免函数维度的失真提示');
        expect(result.stdout).toContain('没有新增覆盖率虚高文件');
    }, 30000);

    it('★ 基线 type 无法识别 → exit 1（字段不能退化成装饰）', () =>
    {
        const result = runGate({
            'coverage/coverage-final.json': coverageJson({ [PROBE]: makeEntry([5, 5], [5], [[4, 2]]) }),
            [PROBE]: PROBE_SOURCE,
            [BASELINE]: baselineJson({
                [PROBE]: {
                    type: 'mystery',
                    statements: 3,
                    coveredStatements: 3,
                    functions: 2,
                    loadCount: 5,
                },
            }),
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('type 缺失或无法识别');
    }, 30000);

    it('--update 保留已登记 type，新条目默认 inflated', () =>
    {
        const result = runGate({
            'coverage/coverage-final.json': coverageJson({
                [PROBE]: makeEntry([5, 5], [5], [[4, 2]]),
                'packages/probe/src/Fresh.ts': makeEntry([7, 7], [7], [[1, 3]]),
            }),
            [PROBE]: PROBE_SOURCE,
            'packages/probe/src/Fresh.ts': PROBE_SOURCE,
            [BASELINE]: baselineJson({
                [PROBE]: {
                    type: 'function-count-only',
                    statements: 3,
                    coveredStatements: 3,
                    functions: 2,
                    loadCount: 5,
                },
            }),
        }, ['--update']);

        expect(result.status).toBe(0);
        expect(result.baseline?.entries?.[PROBE]?.type).toBe('function-count-only');
        expect(result.baseline?.entries?.[PROBE]?.note).toContain('仅豁免函数维度');
        expect(result.baseline?.entries?.['packages/probe/src/Fresh.ts']?.type).toBe('inflated');
        expect(result.baseline?.entries?.['packages/probe/src/Fresh.ts']?.note).toContain('读数不可信');
    }, 30000);
});
