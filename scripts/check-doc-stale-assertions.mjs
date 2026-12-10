#!/usr/bin/env node
/**
 * 文档「形态 / 计数」断言防腐化门禁（issue #604）。
 *
 * ## 它防的是什么
 *
 * 文档里有大量**手写的现状断言**：示例代码的写法、类型当前是 `class` 还是 `interface`、
 * 「math 全树还有 N 个 `export class`」「门禁名单有 N 个类型」。代码一推进，这些文字**不会报错、
 * 不会让测试失败**，只会静默变成假话——读者照着写就崩，或者以为某条门禁在守一个早已归零的名单。
 * 本仓已有 `check-doc-workflow-refs.mjs` 守「文档里的条数断言」，但它只覆盖 `gates:host` /
 * `prelint:ci` 两条命令链，管不到「math 的 class 数量」这类**随重构变化的领域数字**。
 *
 * ## 三组判据
 *
 * 1. **math 快速开始示例能跑**（`packages/math/README.md`）：
 *    - 抽出唯一的 ```ts 代码块，**先删注释**再断言里面没有 `new`（math 是纯数据 interface +
 *      纯函数层，`new Vector3()` 这类写法已不可构造）与 `as any` / `@ts-ignore` 逃逸；
 *    - 用 `packages/math/tsconfig.json` 的 compilerOptions 跑一次 `tsc`（**类型检查**）；
 *    - 用 esbuild 打包后真跑一遍，把 stdout 与代码注释里的期望输出（`// [ -3, 6, -3 ]`）比对——
 *      只查类型不查输出的话，「示例能编译但结果错了」仍然会腐化。
 * 2. **文档声明的计数与脚本实测一致**：文档里用
 *    `<!-- stale-doc-assertions:begin -->` / `<!-- stale-doc-assertions:end -->` 包住一组
 *    `- \`键\`：**数字**`。本脚本按 `PROVIDERS` 里的取数函数逐项比对：
 *    - `math-target-types` / `math-export-class` / `math-target-hits`
 *      取自 `node scripts/check-math-no-class.mjs --stats`；
 *    - `schema-types` / `schema-fields` 取自 `dataTypeSchema.ts` 的顶层键 / 字段条目数；
 *    - `effect-points` / `effect-files` 取自 `node scripts/check-effect-inventory.mjs`（R5 的处数 / 文件数）。
 *    必需键**必须至少在一份文档里出现一次**（防止「把 marker 删了就平凡通过」）。
 * 3. **`packages/editor/docs/API_MIGRATION.md` §9 的形态 / 可构造性一致**：
 *    形态列写 `interface` / `纯函数` / `类型别名` 的行，「`new` 是否合法」必须是 `❌`；
 *    写 `class` 的行必须是 `✅`。这正是 issue #604 里腐化过的形态：类型早已迁成接口，
 *    表格还标着「`new` 合法 ✅」。
 *
 * ## 怎么进 CI
 *
 * 挂在根 `package.json` 的 **`prelint:ci`** 钩子上（`npm run lint:ci` 会先跑它，CI 质量门禁 job
 * 的第一步就是 `npm run lint:ci`）。理由与 `check-math-no-class.mjs` 相同：改
 * `.github/workflows/ci.yml` 需要 `workflow` scope 的凭据，本仓推送凭据没有。
 *
 * ## 怎么扩容
 *
 * - **新增一条计数断言**：在 `PROVIDERS` 里登记「键 → 取数函数 / 来源说明」，在文档里加 marker 块
 *   （或往已有块里加一行），再在 `REQUIRED_KEYS` 里登记该键（可选：不登记也可以，但就没法防
 *   「文档里整块被删」）。
 * - **新增一份要扫 marker 的文档**：把路径加进 `MARKER_DOCS`。
 * - **新增一种文档形态判据**：在 `main()` 里追加一个 `judge*` 函数，并在本文件头补判据说明。
 *
 * 用法：
 *   node scripts/check-doc-stale-assertions.mjs
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();

/** 参与 marker 计数断言的文档（新增文档时加进这里） */
const MARKER_DOCS = [
    'AGENTS.md',
    'docs/ARCHITECTURE_V2.md',
    'docs/migrations/MATH_PURE_FUNCTIONS_MIGRATION.md',
    'packages/editor/docs/API_MIGRATION.md',
];

/** marker 块起止标记（写在 HTML 注释里，Markdown 渲染时不可见，但内容行照常显示） */
const MARKER_BEGIN = '<!-- stale-doc-assertions:begin -->';
const MARKER_END = '<!-- stale-doc-assertions:end -->';

/** 快速开始示例（示例必须能跑，且输出与注释一致） */
const MATH_README = 'packages/math/README.md';

/** 类型可构造性矩阵（形态列与 `new` 列必须自洽） */
const API_MIGRATION = 'packages/editor/docs/API_MIGRATION.md';

/** 纯数据类名单的产物（schema 计数口径） */
const SCHEMA_FILE = 'packages/editor/src/vue-app/objectview/generated/dataTypeSchema.ts';

/** math 去 class 门禁（计数口径与它保持同一份实现） */
const MATH_STATS_SCRIPT = 'scripts/check-math-no-class.mjs';

/** effect 盘点门禁（R5 的处数 / 文件数口径） */
const EFFECT_INVENTORY_SCRIPT = 'scripts/check-effect-inventory.mjs';

/** 临时文件放 `tmp/`（已在 `.gitignore`），跑完即删 */
const TMP_DIR = join(ROOT, 'tmp');
const SNIPPET_FILE = join(TMP_DIR, 'doc-stale-snippet.ts');
const TSCONFIG_FILE = join(TMP_DIR, 'doc-stale-tsconfig.json');
const BUNDLE_FILE = join(TMP_DIR, 'doc-stale-snippet.mjs');

/** 必需出现的 marker 键：删掉整块也会失败，而不是「没扫到就通过」 */
const REQUIRED_KEYS = [
    'math-target-types',
    'math-export-class',
    'schema-types',
    'schema-fields',
    'effect-points',
    'effect-files',
];

/**
 * 读仓库内文本文件（UTF-8）。
 *
 * @param relative 仓库根相对路径
 * @returns 文件内容
 */
function readText(relative)
{
    return readFileSync(join(ROOT, relative), 'utf8');
}

/**
 * 跑一个子进程并把 stdout / stderr 带回来。
 *
 * @param args 传给 node 的参数（第一项是脚本路径）
 * @returns spawnSync 结果
 */
function runNode(args)
{
    return spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8' });
}

/**
 * 把子进程失败写成一段可读信息（含「根本没启动起来」的情况）。
 *
 * @param run spawnSync 结果
 * @returns 失败描述
 */
function describeRunFailure(run)
{
    if (run.error) return `子进程无法启动：${run.error.message}`;

    return (run.stderr || run.stdout || '').trim() || '没有输出';
}

/**
 * 从文本里取第一个捕获组数字；取不到时报问题（否则输出格式一变判据就平凡通过）。
 *
 * @param text 文本
 * @param pattern 带一个捕获组的正则
 * @param label 人类可读的读数名
 * @param problems 问题收集数组
 * @returns 数字或 null
 */
function matchNumber(text, pattern, label, problems)
{
    const matched = text.match(pattern);

    if (!matched)
    {
        problems.push(`读不到「${label}」——${MATH_STATS_SCRIPT} 的输出格式变了，判据会平凡通过`);

        return null;
    }

    return Number(matched[1]);
}

/**
 * 取 math 去 class 门禁的实测读数。
 *
 * @param problems 问题收集数组
 * @returns `{ 'math-target-types': { value, source }, … }`
 */
function collectMathCounts(problems)
{
    const run = runNode([MATH_STATS_SCRIPT, '--stats']);

    if (run.status !== 0)
    {
        problems.push(`\`node ${MATH_STATS_SCRIPT} --stats\` 跑失败（exit ${run.status}）：${describeRunFailure(run)}`);

        return {};
    }

    const text = run.stdout;
    const source = `node ${MATH_STATS_SCRIPT} --stats`;

    return {
        'math-target-types': {
            value: matchNumber(text, /目标类型名单（写死在脚本里的 (\d+) 个）/, '判据目标类型数', problems),
            source,
        },
        'math-export-class': {
            value: matchNumber(text, /math 全树 export class（目标为 0(?:，分批收敛中)?）：(\d+) 个/, 'math 全树 export class 数', problems),
            source,
        },
        'math-target-hits': {
            value: matchNumber(text, /其中目标类型命中：(\d+) 个/, '目标类型命中数', problems),
            source,
        },
    };
}

/**
 * 取 effect 盘点的实测读数（R5 的处数 / 文件数）。
 *
 * @param problems 问题收集数组
 * @returns `{ 'effect-points': { value, source }, 'effect-files': {…} }`
 */
function collectEffectCounts(problems)
{
    const run = runNode([EFFECT_INVENTORY_SCRIPT]);

    if (run.status !== 0)
    {
        problems.push(`\`node ${EFFECT_INVENTORY_SCRIPT}\` 跑失败（exit ${run.status}）：${describeRunFailure(run)}——R5 的计数无法核对`);

        return {};
    }

    const source = `node ${EFFECT_INVENTORY_SCRIPT}`;
    const text = run.stdout;

    return {
        'effect-points': {
            value: matchNumber(text, /(\d+) 处 effect\( 调用点/, 'effect 调用点数', problems),
            source,
        },
        'effect-files': {
            value: matchNumber(text, /涉及 (\d+) 个文件/, 'effect 涉及文件数', problems),
            source,
        },
    };
}

/**
 * 取 schema 产物里的类型数 / 字段数（不跑生成器：产物本身就是计数口径）。
 *
 * @param problems 问题收集数组
 * @returns `{ 'schema-types': { value, source }, 'schema-fields': {…} }`
 */
function collectSchemaCounts(problems)
{
    const text = readText(SCHEMA_FILE);
    const types = (text.match(/^\s{4}'[^']+':\s*\[/gm) ?? []).length;
    const fields = (text.match(/^\s{8}\{ name: '/gm) ?? []).length;

    if (types === 0 || fields === 0)
    {
        problems.push(`从 ${SCHEMA_FILE} 解析出 ${types} 个类型 / ${fields} 个字段——正则与产物格式不一致，判据会平凡通过`);
    }

    return {
        'schema-types': { value: types, source: `${SCHEMA_FILE} 顶层键` },
        'schema-fields': { value: fields, source: `${SCHEMA_FILE} 字段条目` },
    };
}

/**
 * 解析文档里的 marker 块（跳过 ``` 围栏内的示例，避免文档里贴格式示例时被误判）。
 *
 * @param text 文档全文
 * @param file 文档路径（报错定位用）
 * @returns `{ blocks, problems }`；block = `{ file, line, entries: Map<key, { value, line }> }`
 */
export function parseMarkerBlocks(text, file)
{
    const problems = [];
    const blocks = [];
    const lines = text.split(/\r?\n/);
    let inFence = false;
    let current = null;

    for (const [index, line] of lines.entries())
    {
        const lineNumber = index + 1;

        if (/^\s*```/.test(line))
        {
            inFence = !inFence;
            continue;
        }

        if (inFence) continue;

        if (line.includes(MARKER_BEGIN))
        {
            if (current) problems.push(`${file}:${lineNumber} 上一个 marker 块没有结束`);
            current = { file, line: lineNumber, entries: new Map() };
            continue;
        }

        if (line.includes(MARKER_END))
        {
            if (!current)
            {
                problems.push(`${file}:${lineNumber} 出现了结束标记，但没有开始标记`);
                continue;
            }

            if (current.entries.size === 0) problems.push(`${file}:${current.line} 的 marker 块里一条断言都没有`);
            blocks.push(current);
            current = null;
            continue;
        }

        if (!current) continue;

        const matched = line.match(/^\s*(?:>\s*)*-\s*`?([a-z0-9-]+)`?\s*[：:]\s*\*{0,2}(\d+)\*{0,2}\s*$/);

        if (!matched)
        {
            problems.push(`${file}:${lineNumber} marker 块里有一行不符合「- \\\`键\\\`：**数字**」格式`);

            continue;
        }

        const [, key, value] = matched;

        if (current.entries.has(key)) problems.push(`${file}:${lineNumber} 同一个 marker 块里重复声明了 ${key}`);
        current.entries.set(key, { value: Number(value), line: lineNumber });
    }

    if (current) problems.push(`${file}:${current.line} 的 marker 块没有结束标记`);

    return { blocks, problems };
}

/**
 * 判定 marker 声明值与实测读数是否一致。
 *
 * @param blocks parseMarkerBlocks 的结果
 * @param counts 各键的实测值（`{ value, source }`）
 * @param problems 问题收集数组
 * @returns 断言条数
 */
export function judgeMarkerBlocks(blocks, counts, problems)
{
    const seen = new Set();
    let assertions = 0;

    for (const block of blocks)
    {
        for (const [key, entry] of block.entries)
        {
            seen.add(key);
            assertions += 1;

            const provider = counts[key];

            if (!provider)
            {
                problems.push(`${block.file}:${entry.line} 的 marker 键 \`${key}\` 没有登记在 PROVIDERS 里——先在脚本里登记取数口径`);
                continue;
            }

            if (entry.value !== provider.value)
            {
                problems.push(`${block.file}:${entry.line} 声明 \`${key}\` = ${entry.value}，实际是 ${provider.value}（来源：${provider.source}）`);
            }
        }
    }

    for (const key of REQUIRED_KEYS)
    {
        if (!seen.has(key)) problems.push(`没有任何文档声明必需的口径键 \`${key}\`——marker 被删掉也会让判据平凡通过`);
    }

    return assertions;
}

/**
 * 从 Markdown 里抽出唯一的 ```ts 代码块。
 *
 * @param text 文档全文
 * @returns `{ code, problem }`
 */
export function extractTsSnippet(text)
{
    const matches = [...text.matchAll(/```ts\r?\n([\s\S]*?)```/g)];

    if (matches.length !== 1) return { code: null, problem: `${MATH_README} 里应当恰好有 1 个 \`\`\`ts 代码块，实际有 ${matches.length} 个` };

    return { code: matches[0][1], problem: null };
}

/**
 * 删掉 JS / TS 注释（只留可执行代码），用于判断 `new` / 类型逃逸是不是真的写在示例里。
 *
 * @param code 代码
 * @returns 删注释后的代码
 */
export function stripComments(code)
{
    return code.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
}

/**
 * 从代码注释里抽期望输出（`// [ -3, 6, -3 ]`）。
 *
 * @param code 代码
 * @returns `{ expected, problem }`
 */
export function extractExpectedOutput(code)
{
    const matched = code.match(/\/\/\s*(\[[^\]\n]*\])/);

    if (!matched) return { expected: null, problem: `${MATH_README} 的示例里找不到形如 \`// [ -3, 6, -3 ]\` 的期望输出注释——删了注释就没法校验结果` };

    try
    {
        return { expected: JSON.parse(matched[1]), problem: null };
    }
    catch
    {
        return { expected: null, problem: `${MATH_README} 的期望输出注释不是合法 JSON 数组：${matched[1]}` };
    }
}

/**
 * 用 math 包自己的 compilerOptions 类型检查示例。
 *
 * @param code 示例代码
 * @param problems 问题收集数组
 * @returns 是否通过
 */
function typeCheckSnippet(code, problems)
{
    writeFileSync(SNIPPET_FILE, code, 'utf8');

    const mathTsconfig = JSON.parse(readText('packages/math/tsconfig.json'));
    const tsconfig = {
        compilerOptions: {
            ...mathTsconfig.compilerOptions,
            noEmit: true,
            rootDir: ROOT,
            outDir: join(TMP_DIR, 'doc-stale-out'),
        },
        files: [SNIPPET_FILE, join(ROOT, 'packages/math/src/earcut.d.ts')],
    };

    writeFileSync(TSCONFIG_FILE, `${JSON.stringify(tsconfig, null, 4)}\n`, 'utf8');

    const run = runNode([join('node_modules', 'typescript', 'bin', 'tsc'), '-p', TSCONFIG_FILE]);

    if (run.status !== 0)
    {
        problems.push(`${MATH_README} 的示例**类型检查失败**（tsc exit ${run.status}）：\n${describeRunFailure(run)}`);

        return false;
    }

    return true;
}

/**
 * 打包并执行示例，把 stdout 与注释里的期望输出比对。
 *
 * 用 esbuild 的 **Node API** 而不是 `node node_modules/esbuild/bin/esbuild`：后者在 Linux 上是
 * 原生 ELF 可执行文件，用 `node` 去跑会报 `SyntaxError: Invalid or unexpected token`（Windows 上
 * 它恰好是 JS 垫片，所以本机不复现——这是 CI 第一次跑就抓到的跨平台坑）。
 *
 * @param code 示例代码
 * @param expected 期望输出（已 JSON.parse）
 * @param problems 问题收集数组
 */
async function executeSnippet(code, expected, problems)
{
    writeFileSync(SNIPPET_FILE, code, 'utf8');

    try
    {
        const { build } = await import('esbuild');

        await build({
            entryPoints: [SNIPPET_FILE],
            bundle: true,
            format: 'esm',
            platform: 'node',
            outfile: BUNDLE_FILE,
            logLevel: 'warning',
        });
    }
    catch (error)
    {
        problems.push(`${MATH_README} 的示例**打包失败**（esbuild）：${error?.message ?? error}`);

        return;
    }

    const run = spawnSync(process.execPath, [BUNDLE_FILE], { cwd: ROOT, encoding: 'utf8' });

    if (run.status !== 0)
    {
        problems.push(`${MATH_README} 的示例**运行失败**（node exit ${run.status}）：\n${describeRunFailure(run)}`);

        return;
    }

    const actualText = run.stdout.trim().split(/\r?\n/).filter(Boolean).pop() ?? '';
    let actual;

    try
    {
        actual = JSON.parse(actualText);
    }
    catch
    {
        problems.push(`${MATH_README} 的示例输出了「${actualText}」，不是可解析的 JSON 数组`);

        return;
    }

    if (JSON.stringify(actual) !== JSON.stringify(expected))
    {
        problems.push(`${MATH_README} 的示例输出是 ${actualText}，与注释里的期望输出 ${JSON.stringify(expected)} 不一致`);
    }
}

/**
 * 判定 `API_MIGRATION.md` §9 的「形态」与「`new` 是否合法」两列是否自洽。
 *
 * @param text 文档全文
 * @returns `{ rows, problems }`
 */
export function judgeApiMigrationTable(text)
{
    const problems = [];
    const lines = text.split(/\r?\n/);
    const start = lines.findIndex((line) => /^##\s*9\.\s*类型可构造性矩阵/.test(line));

    if (start < 0) return { rows: 0, problems: [`${API_MIGRATION} 里找不到「## 9. 类型可构造性矩阵」一节——章节改名后判据会平凡通过`] };

    let end = lines.findIndex((line, index) => index > start && /^##\s/.test(line));

    if (end < 0) end = lines.length;

    let rows = 0;
    let sawHeader = false;

    for (let index = start + 1; index < end; index += 1)
    {
        const line = lines[index];

        if (!line.startsWith('|')) continue;
        if (/^\|\s*-/.test(line)) continue;

        const cells = line.split('|').slice(1, -1).map((cell) => cell.trim());

        if (cells.length !== 4) continue;

        if (!sawHeader && cells[0].includes('类型'))
        {
            sawHeader = true;
            continue;
        }

        rows += 1;

        const [type, shape, legal] = cells;
        // 形态列可能同时提到「interface」与「原 class 已删除」（历史沿革），以**现形态**为准：
        // 出现 interface / 纯函数 / 类型别名就是不可构造，后面的「原 class」只是说明，不参与判定。
        const nonConstructible = /interface|纯函数|类型别名/.test(shape);
        const constructible = /\bclass\b/.test(shape);

        if (nonConstructible && !/❌|—/.test(legal))
        {
            problems.push(`${API_MIGRATION} §9 的 \`${type}\` 形态是 interface/纯函数/类型别名，但「new 是否合法」写成「${legal}」——应当是不可构造（❌）`);
            continue;
        }

        if (!nonConstructible && constructible && !/✅/.test(legal))
        {
            problems.push(`${API_MIGRATION} §9 的 \`${type}\` 形态是 class，但「new 是否合法」写成「${legal}」——应当是可构造（✅）`);
            continue;
        }

        if (!nonConstructible && !constructible)
        {
            problems.push(`${API_MIGRATION} §9 的 \`${type}\` 形态列无法识别（既不是 interface/纯函数/类型别名，也不是 class）：「${shape}」`);
        }
    }

    if (!sawHeader) problems.push(`${API_MIGRATION} §9 的表格找不到表头（含「类型」列）——正则与表格格式不一致`);
    if (rows < 10) problems.push(`${API_MIGRATION} §9 的表格只解析出 ${rows} 个数据行（预期 ≥ 10）——表格格式变了，判据会平凡通过`);

    return { rows, problems };
}

/**
 * 主流程。
 */
async function main()
{
    const problems = [];

    // 1. 实测读数（各来源都先算出来，后面 marker 与表格判据共用）
    const mathCounts = collectMathCounts(problems);
    const schemaCounts = collectSchemaCounts(problems);
    const effectCounts = collectEffectCounts(problems);
    const counts = { ...mathCounts, ...schemaCounts, ...effectCounts };

    // 2. marker 计数断言
    const blocks = [];

    for (const doc of MARKER_DOCS)
    {
        const parsed = parseMarkerBlocks(readText(doc), doc);

        problems.push(...parsed.problems);
        blocks.push(...parsed.blocks);
    }

    const blockCount = blocks.length;
    const markerAssertions = judgeMarkerBlocks(blocks, counts, problems);

    // 3. math 快速开始：可构造性检查 + 类型检查 + 真跑输出比对
    const readme = readText(MATH_README);
    const { code, problem } = extractTsSnippet(readme);

    if (problem) problems.push(problem);

    if (code)
    {
        const executable = stripComments(code);

        if (/\bnew\s+[A-Za-z_$]/.test(executable))
        {
            problems.push(`${MATH_README} 的示例里出现 \`new\` 构造——math 的数据类型已是纯数据 interface / 纯函数，示例必须用字面量或默认工厂（issue #604）`);
        }

        if (/\bas\s+any\b|@ts-ignore|@ts-expect-error/.test(executable))
        {
            problems.push(`${MATH_README} 的示例用 \`as any\` / \`@ts-ignore\` / \`@ts-expect-error\` 绕过类型检查——示例是给人照抄的，不能靠逃逸通过`);
        }

        const { expected, problem: outputProblem } = extractExpectedOutput(code);

        if (outputProblem) problems.push(outputProblem);

        if (expected)
        {
            mkdirSync(TMP_DIR, { recursive: true });

            try
            {
                if (typeCheckSnippet(code, problems)) await executeSnippet(code, expected, problems);
            }
            finally
            {
                for (const file of [SNIPPET_FILE, TSCONFIG_FILE, BUNDLE_FILE]) rmSync(file, { force: true });
                rmSync(join(TMP_DIR, 'doc-stale-out'), { recursive: true, force: true });
            }
        }
    }

    // 4. API_MIGRATION §9 形态 / 可构造性一致
    const table = judgeApiMigrationTable(readText(API_MIGRATION));

    problems.push(...table.problems);

    const apiRows = table.rows;

    // 5. 汇总
    console.log('--- 文档形态 / 计数断言（issue #604）---');
    console.log(`  计数口径：判据目标类型 ${counts['math-target-types']?.value} 个 / math 全树 export class ${counts['math-export-class']?.value} 个 / 纯数据类 ${counts['schema-types']?.value} 个 / ${counts['schema-fields']?.value} 个字段 / effect ${counts['effect-points']?.value} 处 / ${counts['effect-files']?.value} 个文件`);
    console.log(`  marker：${blockCount} 块、${markerAssertions} 条断言（必需键 ${REQUIRED_KEYS.length} 个）`);
    console.log(`  math README 示例：删注释后无 new / 类型检查 / 执行输出比对`);
    console.log(`  ${API_MIGRATION} §9：${apiRows} 行形态与「new 是否合法」一致`);

    if (problems.length > 0)
    {
        console.error(`\n❌ 文档断言已腐化：${problems.length} 处`);
        problems.forEach((one) => console.error(`  · ${one}`));
        console.error('\n修法：把文档改成现状（或改成不写死数字、只留口径）；marker 块按实测同步；');
        console.error(`      示例必须能通过 tsc 且真跑输出与注释一致。口径实现见 ${MATH_STATS_SCRIPT}。`);

        process.exitCode = 1;

        return;
    }

    console.log('\n✅ 文档里的形态 / 计数断言与当前代码一致');
}

// 入口守卫：只有直接运行本文件才执行；被 scripts/test/ import 时不执行（issue #652 的做法）。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
