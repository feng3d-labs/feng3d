import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
    extractExpectedOutput,
    extractTsSnippet,
    judgeApiMigrationTable,
    judgeMarkerBlocks,
    parseMarkerBlocks,
    stripComments,
} from '../check-doc-stale-assertions.mjs';

/**
 * `scripts/check-doc-stale-assertions.mjs`（issue #604）的判据层回归测试。
 *
 * 这个门禁的价值全在「**文档断言腐化时它真的红**」——所以用例按判据拆开：
 * marker 解析 / 计数比对、math README 示例抽取、API_MIGRATION 形态表自洽，
 * 每类都同时覆盖「正例通过」与「反例报出」。最后一条在真仓库上跑真实子进程，
 * 防止「判据函数对、入口没接上」。
 */

/** 合法的 marker 块（块引用形态也支持） */
const GOOD_BLOCK = [
    '> <!-- stale-doc-assertions:begin -->',
    '> - `math-target-types`：**33**',
    '> - `math-export-class`：**17**',
    '> - `schema-types`：**111**',
    '> - `schema-fields`：**687**',
    '> - `effect-points`：**66**',
    '> - `effect-files`：**36**',
    '> <!-- stale-doc-assertions:end -->',
].join('\n');

describe('marker 计数断言', () =>
{
    it('解析块引用形态的 marker，并读出键值', () =>
    {
        const { blocks, problems } = parseMarkerBlocks(GOOD_BLOCK, 'doc.md');

        expect(problems).toEqual([]);
        expect(blocks).toHaveLength(1);
        expect(blocks[0].entries.get('math-target-types')?.value).toBe(33);
        expect(blocks[0].entries.get('math-export-class')?.value).toBe(17);
    });

    it('同一块里重复声明同一个键 → 报问题', () =>
    {
        const text = GOOD_BLOCK.replace(
            '> - `math-export-class`：**17**',
            '> - `math-export-class`：**17**\n> - `math-export-class`：**17**',
        );
        const { problems } = parseMarkerBlocks(text, 'doc.md');

        expect(problems.some((one) => one.includes('重复声明'))).toBe(true);
    });

    it('开始标记没有结束标记 → 报问题', () =>
    {
        const { problems } = parseMarkerBlocks('<!-- stale-doc-assertions:begin -->\n- `a`：**1**', 'doc.md');

        expect(problems.some((one) => one.includes('没有结束标记'))).toBe(true);
    });

    it('``` 围栏里的格式示例不会被当成真断言', () =>
    {
        const text = ['```md', GOOD_BLOCK, '```'].join('\n');
        const { blocks, problems } = parseMarkerBlocks(text, 'doc.md');

        expect(problems).toEqual([]);
        expect(blocks).toHaveLength(0);
    });

    it('声明值 ≠ 实测值 → 报出「声明 / 实际 / 来源」', () =>
    {
        const { blocks } = parseMarkerBlocks(GOOD_BLOCK, 'doc.md');
        const problems = [];
        const counts = {
            'math-target-types': { value: 34, source: '--stats' },
            'math-export-class': { value: 17, source: '--stats' },
            'schema-types': { value: 111, source: 'schema' },
            'schema-fields': { value: 687, source: 'schema' },
            'effect-points': { value: 66, source: 'inventory' },
            'effect-files': { value: 36, source: 'inventory' },
        };

        judgeMarkerBlocks(blocks, counts, problems);

        expect(problems).toHaveLength(1);
        expect(problems[0]).toContain('声明 `math-target-types` = 33，实际是 34');
        expect(problems[0]).toContain('--stats');
    });

    it('必需键一个都没出现 → 报问题（防「删掉 marker 就平凡通过」）', () =>
    {
        const problems = [];
        const counts = {
            'math-target-types': { value: 33, source: '--stats' },
            'math-export-class': { value: 17, source: '--stats' },
            'schema-types': { value: 111, source: 'schema' },
            'schema-fields': { value: 687, source: 'schema' },
            'effect-points': { value: 66, source: 'inventory' },
            'effect-files': { value: 36, source: 'inventory' },
        };

        judgeMarkerBlocks([], counts, problems);

        expect(problems.filter((one) => one.includes('必需的口径键'))).toHaveLength(6);
    });
});

describe('math README 示例抽取', () =>
{
    it('恰好一个 ```ts 块 → 取出代码', () =>
    {
        const { code, problem } = extractTsSnippet('# x\n\n```ts\nconst a = 1;\n```\n');

        expect(problem).toBeNull();
        expect(code).toContain('const a = 1;');
    });

    it('没有 ts 块 → 报问题', () =>
    {
        const { problem } = extractTsSnippet('# x\n\n```bash\nnpm i\n```\n');

        expect(problem).toContain('应当恰好有 1 个');
    });

    it('删注释后还能看见可执行的 new，但注释里的 new 不算', () =>
    {
        const code = [
            '// 不要 new Vector3(1, 2, 3)',
            'const v = { x: 1 };',
            'const w = new Vector3();',
        ].join('\n');
        const cleaned = stripComments(code);

        expect(cleaned).not.toContain('不要 new');
        expect(cleaned).toContain('new Vector3()');
    });

    it('抽取注释里的期望输出数组；缺注释时报问题', () =>
    {
        expect(extractExpectedOutput('console.log(x); // [ -3, 6, -3 ]').expected).toEqual([-3, 6, -3]);
        expect(extractExpectedOutput('console.log(x); // 输出见上').problem).toContain('找不到形如');
    });
});

/**
 * 造一张 §9 形态表。
 *
 * @param rows `| 类型 | 形态 | new | 来源 |` 的数据行
 * @returns 文档全文
 */
function apiDoc(rows)
{
    return [
        '## 9. 类型可构造性矩阵',
        '',
        '| 类型 | 形态 | `new` 是否合法 | 来源 |',
        '|---|---|---|---|',
        ...rows,
        '',
    ].join('\n');
}

describe('API_MIGRATION §9 形态表自洽', () =>
{
    it('10+ 行且形态与 new 列一致 → 通过', () =>
    {
        const rows = [
            ...Array.from({ length: 8 }, (_, index) => `| \`I${index}\` | **interface**（批 ${index}） | ❌ 崩 | math |`),
            '| `SomeClass` | class（仍在） | ✅ | math |',
            '| `Bezier` | **类型别名 + 纯函数对象** | ❌ 崩 | math |',
        ];
        const { rows: parsed, problems } = judgeApiMigrationTable(apiDoc(rows));

        expect(problems).toEqual([]);
        expect(parsed).toBe(10);
    });

    it('interface 行却标「new 合法 ✅」→ 报问题（issue #604 的原始腐化形态）', () =>
    {
        const rows = [
            ...Array.from({ length: 9 }, (_, index) => `| \`I${index}\` | **interface** | ❌ 崩 | math |`),
            '| `MinMaxCurve` | **interface**（默认工厂 + 纯函数） | ✅ | math |',
        ];
        const { problems } = judgeApiMigrationTable(apiDoc(rows));

        expect(problems).toHaveLength(1);
        expect(problems[0]).toContain('MinMaxCurve');
        expect(problems[0]).toContain('应当是不可构造');
    });

    it('class 行却标「不可构造 ❌」→ 报问题（反向也判）', () =>
    {
        const rows = [
            ...Array.from({ length: 9 }, (_, index) => `| \`I${index}\` | **interface** | ❌ 崩 | math |`),
            '| `Curve` | class（仍在） | ❌ 崩 | math |',
        ];
        const { problems } = judgeApiMigrationTable(apiDoc(rows));

        expect(problems).toHaveLength(1);
        expect(problems[0]).toContain('Curve');
        expect(problems[0]).toContain('应当是可构造');
    });

    it('行数不足 10 → 报「判据会平凡通过」', () =>
    {
        const rows = Array.from({ length: 3 }, (_, index) => `| \`I${index}\` | **interface** | ❌ 崩 | math |`);
        const { problems } = judgeApiMigrationTable(apiDoc(rows));

        expect(problems.some((one) => one.includes('只解析出 3 个数据行'))).toBe(true);
    });
});

describe('真仓库接线', () =>
{
    it('node scripts/check-doc-stale-assertions.mjs 在当前仓库 exit 0', () =>
    {
        const run = spawnSync(process.execPath, ['scripts/check-doc-stale-assertions.mjs'], {
            cwd: process.cwd(),
            encoding: 'utf8',
        });

        expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
        expect(run.stdout).toContain('文档里的形态 / 计数断言与当前代码一致');
    });
});
