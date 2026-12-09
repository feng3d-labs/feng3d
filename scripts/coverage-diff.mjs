#!/usr/bin/env node
/**
 * 比较两次 `vitest run --coverage` 的产物，按**文件 / 行**列出差异（issue #642 的取证工具）。
 *
 * ## 为什么需要它
 *
 * `feng3d` 包在 CI 上有 run-to-run 摆动（issue #642），但 `coverage-summary.json` 只有汇总百分比，
 * 只能告诉你「68.2 还是 67.1」，**指不出是哪几行在摆**。CI 现在会把 `coverage/` 整份上传为
 * artifact（quality job 最后一步，`if: always()`），于是定位路径变成：
 *
 * ```bash
 * gh run download <runA> -n coverage-<runA>-attempt1 -D /tmp/cov-a
 * gh run download <runB> -n coverage-<runB>-attempt1 -D /tmp/cov-b
 * node scripts/coverage-diff.mjs /tmp/cov-a/coverage-final.json /tmp/cov-b/coverage-final.json --package feng3d
 * ```
 *
 * 差异行就是摆动源；再按「谁执行了这些行」回溯到具体测试（这一步仍然要靠人读代码）。
 *
 * ## 支持两种输入（自动识别）
 *
 * - `coverage-final.json`（istanbul 明细，`json` reporter 产出）：按 `l`（行 → 命中次数）
 *   **逐行**比对，能给出具体行号——定位摆动要用它，`coverage-summary.json` 做不到；
 * - `coverage-summary.json`（`json-summary` 产出）：只能按文件的 `lines.covered` 比对，
 *   用来快速确认「差在哪个文件」，不給行号。
 *
 * 两者的 key 都是**绝对路径**（Windows 上是反斜杠），所以先归一化再按 `packages/<包名>/` 聚合。
 *
 * 用法：
 *   node scripts/coverage-diff.mjs <A.json> <B.json> [--package <包名>] [--top <N>]
 *
 * 退出码：正常 0（有差异也是 0——它是取证工具、不是门禁）；参数/解析/自检失败 1。
 */
import { readFileSync } from 'node:fs';

/** 自检失败时的退出提示前缀（与其它门禁脚本的习惯一致：先跑自检，失败即退出） */
const SELF_CHECK_FAILURE = 'coverage-diff 的自检未通过';

/**
 * 把产物里的绝对路径归一化成**仓库相对路径**。
 *
 * 产物的 key 是 runner 上的绝对路径：Windows 上是 `C:\...\packages\feng3d\src\A.ts`，
 * Linux CI 上是 `/home/runner/work/.../packages/feng3d/src/A.ts`。两次 run 的**前缀必然不同**，
 * 不归一化就一个文件都对不上——那样工具会「静默地报告 100% 全新文件」，比不比对更误导。
 *
 * 归一化规则：切成 `packages/...`（或 `scripts/...`）之后的相对路径；不在这些目录下的文件
 * 保留原样（例如 `vitest.config.ts` 之类不该进覆盖率统计的条目，出现即说明配置有问题）。
 *
 * @param rawPath 产物里的原始 key
 * @returns 归一化后的仓库相对路径（`/` 分隔）
 */
function normalizeCoveragePath(rawPath)
{
    const normalized = rawPath.replace(/\\/g, '/');
    const matched = /\/((?:packages|scripts)\/.+)$/.exec(normalized);

    return matched === null ? normalized : matched[1];
}

/**
 * 识别输入产物是 istanbul 明细（`coverage-final.json`）还是汇总（`coverage-summary.json`）。
 *
 * 判据是**条目自身的形状**而不是文件名：`coverage-final.json` 的每个条目都有 `statementMap` + `s`，
 * `coverage-summary.json` 的每个条目有 `lines.covered` 但没有 `statementMap`。
 * 两种产物可能被重命名（artifact 下载目录里就是裸文件名），按内容判断更稳。
 *
 * @param json 解析后的产物对象
 * @returns `'final'` | `'summary'`
 */
function detectFormat(json)
{
    for (const key of Object.keys(json))
    {
        if (key === 'total') continue;
        const entry = json[key];
        if (entry && typeof entry === 'object' && entry.statementMap !== undefined && entry.s !== undefined)
        {
            return 'final';
        }
    }

    return 'summary';
}

/**
 * 取一个文件的**行覆盖表**（`行号 → 该行是否有语句命中`）。
 *
 * 优先用 istanbul 明细里的 `l`（行 → 命中次数）；本仓自定义 provider 的产物**没有 `l`**
 * （实测 `scripts/vitest-v8-coverage-provider.mjs` 的输出只有 `s` / `statementMap`），
 * 所以退化路径是主要路径：按 `statementMap` 把每条语句映射到起始行、再用 `s` 判断该行是否被覆盖。
 *
 * @param entry istanbul 明细条目
 * @returns `Map<行号, 是否命中>`
 */
function lineCoverageOfFinalEntry(entry)
{
    const out = new Map();

    if (entry.l !== undefined)
    {
        for (const [line, count] of Object.entries(entry.l))
        {
            out.set(Number(line), count > 0);
        }

        return out;
    }

    for (const [id, count] of Object.entries(entry.s ?? {}))
    {
        const statement = entry.statementMap?.[id];
        if (statement === undefined) continue;
        const line = statement.start.line;
        // 同一行有多条语句时，命中任一条即算该行被覆盖（与 `l` 的语义一致）
        out.set(line, (out.get(line) ?? false) || count > 0);
    }

    return out;
}

/**
 * 找出「命中状态翻转」的行号。
 *
 * 两种判据，按产物形态自动选：
 * - **有 `l`**：直接按行比对（`l` 就是逐行命中次数）；
 * - **没有 `l`**（本仓现状）：按**语句 id** 比对，返回翻转语句的起始行。
 *   这比「按行 OR 后比对」更灵敏——同一行上有多条语句时，其中一条翻转不会被另一条掩盖
 *   （实测 `TransformLayout.ts:140` 就是这种：一条语句 263 次、另一条 0 次）。
 *   两次产物的语句 id 集合不一致（被测代码不同）时退化成按行 OR 比对，避免错配出假差异。
 *
 * @param entryA 产物 A 的条目
 * @param entryB 产物 B 的条目
 * @returns `{ onlyA, onlyB }`（翻转语句所在行的数组，升序去重）
 */
function flippedLines(entryA, entryB)
{
    const onlyA = [];
    const onlyB = [];

    const sameStatementIds = entryA.statementMap !== undefined
        && entryB.statementMap !== undefined
        && entryA.l === undefined
        && entryB.l === undefined
        && Object.keys(entryA.s ?? {}).length === Object.keys(entryB.s ?? {}).length
        && Object.keys(entryA.s ?? {}).every((id) => (entryB.s ?? {})[id] !== undefined);

    if (sameStatementIds)
    {
        for (const id of Object.keys(entryA.s))
        {
            const hitA = entryA.s[id] > 0;
            const hitB = entryB.s[id] > 0;
            if (hitA === hitB) continue;
            const line = entryA.statementMap[id].start.line;
            (hitA ? onlyA : onlyB).push(line);
        }
    }
    else
    {
        const linesA = lineCoverageOfFinalEntry(entryA);
        const linesB = lineCoverageOfFinalEntry(entryB);
        for (const line of new Set([...linesA.keys(), ...linesB.keys()]))
        {
            const hitA = linesA.get(line) ?? false;
            const hitB = linesB.get(line) ?? false;
            if (hitA === hitB) continue;
            (hitA ? onlyA : onlyB).push(line);
        }
    }

    const unique = (lines) => [...new Set(lines)].sort((x, y) => x - y);

    return { onlyA: unique(onlyA), onlyB: unique(onlyB) };
}

/**
 * 只保留 `packages/<包名>/` 条目并归一化 key（两种格式共用）。
 *
 * @param json 解析后的产物
 * @returns `Map<归一化路径, 条目>`
 */
function entriesByPath(json)
{
    const out = new Map();

    for (const [key, entry] of Object.entries(json))
    {
        if (key === 'total') continue;
        out.set(normalizeCoveragePath(key), entry);
    }

    return out;
}

/**
 * 从归一化路径里取包名（`packages/feng3d/src/A.ts` → `feng3d`），取不到返回 `null`。
 *
 * @param path 归一化后的仓库相对路径
 */
function packageOf(path)
{
    const matched = /^packages\/([^/]+)\//.exec(path);

    return matched === null ? null : matched[1];
}

/**
 * 比对两份产物，返回**逐文件差异**与**逐包差异**。
 *
 * 差异的判据统一为「行是否被命中」（而不是命中次数）：覆盖率报的是行覆盖，
 * 同一行跑 27 次还是 3 次不影响百分比，只有「命中 / 未命中」翻转才是读数摆动的原因。
 *
 * @param jsonA 产物 A（任一种格式）
 * @param jsonB 产物 B（任一种格式）
 * @returns `{ files, packages }`
 */
function diffCoverage(jsonA, jsonB)
{
    const format = detectFormat(jsonA);
    const a = entriesByPath(jsonA);
    const b = entriesByPath(jsonB);
    const files = [];
    const packages = new Map();

    const bump = (name, coveredA, coveredB, totalA, totalB) =>
    {
        const entry = packages.get(name) ?? { coveredA: 0, coveredB: 0, totalA: 0, totalB: 0 };
        entry.coveredA += coveredA;
        entry.coveredB += coveredB;
        entry.totalA += totalA;
        entry.totalB += totalB;
        packages.set(name, entry);
    };

    for (const path of new Set([...a.keys(), ...b.keys()]))
    {
        const name = packageOf(path);
        const entryA = a.get(path);
        const entryB = b.get(path);

        if (entryA === undefined || entryB === undefined)
        {
            files.push({ path, missingIn: entryA === undefined ? 'A' : 'B' });
            continue;
        }

        let coveredA;
        let coveredB;
        let total;
        let flips = { onlyA: [], onlyB: [] };

        if (format === 'final')
        {
            const linesA = lineCoverageOfFinalEntry(entryA);
            const linesB = lineCoverageOfFinalEntry(entryB);
            total = new Set([...linesA.keys(), ...linesB.keys()]).size;
            coveredA = [...linesA.values()].filter(Boolean).length;
            coveredB = [...linesB.values()].filter(Boolean).length;
            flips = flippedLines(entryA, entryB);
        }
        else
        {
            // 汇总格式没有逐行数据，只能比「该文件命中多少行」
            total = entryA.lines.total;
            coveredA = entryA.lines.covered;
            coveredB = entryB.lines.covered;
        }

        if (name !== null) bump(name, coveredA, coveredB, total, total);

        // 行数与逐语句翻转都一致才算「无差异」：行数相同但**交换了命中的行**同样是摆动
        if (coveredA === coveredB && flips.onlyA.length === 0 && flips.onlyB.length === 0) continue;

        files.push({
            path,
            coveredA,
            coveredB,
            total,
            hitOnlyInA: flips.onlyA,
            hitOnlyInB: flips.onlyB,
        });
    }

    files.sort((x, y) => Math.abs((y.coveredB ?? 0) - (y.coveredA ?? 0)) - Math.abs((x.coveredB ?? 0) - (x.coveredA ?? 0)));

    return { format, files, packages };
}

/**
 * 自检：用合成样例覆盖「路径归一化 / 格式识别 / 逐行翻转（含无 `l` 时的语句级翻转）/ 包聚合」。
 *
 * 与 `scripts/coverage-by-package.mjs` 的解析自检同一个道理：判据写歪时，真产物照样能被
 * 「解析出 0 条差异」然后静默通过——所以启动时先跑样例，失败即退出。
 */
function selfCheck()
{
    const finalA = {
        'C:\\repo\\packages\\feng3d\\src\\A.ts': {
            statementMap: { 0: { start: { line: 1 }, end: { line: 1 } }, 1: { start: { line: 2 }, end: { line: 2 } } },
            s: { 0: 1, 1: 0 },
            l: { 1: 1, 2: 0, 3: 1 },
        },
        'C:\\repo\\packages\\ui\\src\\B.ts': { statementMap: {}, s: {}, l: { 1: 1 } },
    };
    const finalB = {
        '/home/runner/work/feng3d/packages/feng3d/src/A.ts': {
            statementMap: { 0: { start: { line: 1 }, end: { line: 1 } }, 1: { start: { line: 2 }, end: { line: 2 } } },
            s: { 0: 1, 1: 1 },
            l: { 1: 1, 2: 1, 3: 0 },
        },
        '/home/runner/work/feng3d/packages/ui/src/B.ts': { statementMap: {}, s: {}, l: { 1: 1 } },
    };
    const final = diffCoverage(finalA, finalB);
    const aEntry = final.files.find((file) => file.path === 'packages/feng3d/src/A.ts');

    const ok = final.format === 'final'
        && aEntry !== undefined
        && aEntry.coveredA === 2
        && aEntry.coveredB === 2
        && aEntry.hitOnlyInA.length === 1
        && aEntry.hitOnlyInA[0] === 3
        && aEntry.hitOnlyInB.length === 1
        && aEntry.hitOnlyInB[0] === 2
        // ui 的 B.ts 两次一致，不应出现在差异里
        && final.files.every((file) => file.path !== 'packages/ui/src/B.ts')
        && final.packages.get('feng3d')?.coveredA === 2
        && final.packages.get('feng3d')?.coveredB === 2;

    const summary = diffCoverage(
        { 'C:\\repo\\packages\\feng3d\\src\\A.ts': { lines: { covered: 2, total: 3 } }, total: {} },
        { '/w/packages/feng3d/src/A.ts': { lines: { covered: 1, total: 3 } }, total: {} },
    );
    const okSummary = summary.format === 'summary'
        && summary.files.length === 1
        && summary.files[0].coveredA === 2
        && summary.files[0].coveredB === 1
        && summary.packages.get('feng3d')?.coveredB === 1;

    // 本仓自定义 provider 的产物**没有 `l`**，所以必须验「按语句 id 比对」这条主路径：
    // 同一行两条语句、只有一条翻转时，仍要报出该行（否则 TransformLayout.ts:140 这类会被漏掉）。
    const noLineA = {
        'C:\\repo\\packages\\feng3d\\src\\C.ts': {
            statementMap: { 0: { start: { line: 5 }, end: { line: 5 } }, 1: { start: { line: 5 }, end: { line: 5 } } },
            s: { 0: 1, 1: 0 },
        },
    };
    const noLineB = {
        '/w/packages/feng3d/src/C.ts': {
            statementMap: { 0: { start: { line: 5 }, end: { line: 5 } }, 1: { start: { line: 5 }, end: { line: 5 } } },
            s: { 0: 1, 1: 1 },
        },
    };
    const noLine = diffCoverage(noLineA, noLineB);
    const okStatementOnly = noLine.files.length === 1
        && noLine.files[0].coveredA === 1
        && noLine.files[0].coveredB === 1
        && noLine.files[0].hitOnlyInB.length === 1
        && noLine.files[0].hitOnlyInB[0] === 5;

    if (!ok || !okSummary || !okStatementOnly)
    {
        console.error(`❌ ${SELF_CHECK_FAILURE}：路径归一化 / 格式识别 / 逐行翻转 / 包聚合里有一条不准`
            + `（final=${JSON.stringify(final.files)}；summary=${JSON.stringify(summary.files)}；`
            + `无 l 的语句级=${JSON.stringify(noLine.files)}）`);
        process.exit(1);
    }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
const args = process.argv.slice(2);

if (args.length === 0 || args.includes('--help') || args.includes('-h'))
{
    console.log(`用法：node scripts/coverage-diff.mjs <A.json> <B.json> [--package <包名>] [--top <N>]

比较两次 \`vitest run --coverage\` 的产物（coverage-final.json 或 coverage-summary.json，自动识别）。
换成 coverage-final.json 能给出**具体行号**——定位 run-to-run 摆动要用它（issue #642）。

  --package <包名>   只看某个包（如 feng3d）
  --top <N>          最多列出 N 个文件差异（默认 20）`);
    process.exit(0);
}

const inputs = [];
let packageFilter = null;
let top = 20;
for (let i = 0; i < args.length; i++)
{
    if (args[i] === '--package')
    {
        packageFilter = args[++i];
        continue;
    }
    if (args[i] === '--top')
    {
        top = Number(args[++i]);
        continue;
    }
    inputs.push(args[i]);
}

if (inputs.length !== 2 || !Number.isFinite(top) || top < 1)
{
    console.error('❌ 需要两个产物路径：node scripts/coverage-diff.mjs <A.json> <B.json> [--package <包名>] [--top <N>]');
    process.exit(1);
}

selfCheck();

let jsonA;
let jsonB;
try
{
    jsonA = JSON.parse(readFileSync(inputs[0], 'utf8'));
    jsonB = JSON.parse(readFileSync(inputs[1], 'utf8'));
}
catch (error)
{
    console.error(`❌ 读不到或解析不了产物：${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
}

if (detectFormat(jsonA) !== detectFormat(jsonB))
{
    console.error('❌ 两份产物的格式不一致：一份是 coverage-final.json（逐语句明细）、另一份是'
        + ' coverage-summary.json（只有文件级汇总）。请传同一类型的两份产物（推荐都用 coverage-final.json）。');
    process.exit(1);
}

const { format, files, packages } = diffCoverage(jsonA, jsonB);
const pct = (covered, total) => (total === 0 ? '0.00' : ((covered * 100) / total).toFixed(2));
const scopedPackages = [...packages.entries()].filter(([name]) => packageFilter === null || name === packageFilter);
const scopedFiles = files.filter((file) => packageFilter === null || packageOf(file.path) === packageFilter);

console.log(`产物格式：${format === 'final' ? 'coverage-final.json（逐行）' : 'coverage-summary.json（仅文件级）'}`);
if (packageFilter !== null) console.log(`只看包：${packageFilter}`);

const changedPackages = scopedPackages.filter(([, entry]) => entry.coveredA !== entry.coveredB);

console.log(`\n包级差异（行覆盖${format === 'final' ? '，总行数取两次的并集' : ''}）：`);
if (changedPackages.length === 0)
{
    console.log('  （无——两次产物的行命中完全一致）');
}
else
{
    for (const [name, entry] of changedPackages.sort((x, y) => Math.abs(y[1].coveredB - y[1].coveredA) - Math.abs(x[1].coveredB - x[1].coveredA)))
    {
        const delta = entry.coveredB - entry.coveredA;
        const deltaPct = Number(pct(entry.coveredB, entry.totalB)) - Number(pct(entry.coveredA, entry.totalA));
        console.log(`  \`${name}\`：${entry.coveredA}/${entry.totalA} → ${entry.coveredB}/${entry.totalB}`
            + `（${delta > 0 ? '+' : ''}${delta} 行，${deltaPct > 0 ? '+' : ''}${deltaPct.toFixed(2)} 个百分点）`);
    }
}

console.log(`\n文件级差异（${scopedFiles.length} 个，最多列出 ${top} 个）：`);
if (scopedFiles.length === 0)
{
    console.log('  （无）');
}
else
{
    for (const file of scopedFiles.slice(0, top))
    {
        if (file.missingIn !== undefined)
        {
            console.log(`  · ${file.path}：只在 ${file.missingIn === 'A' ? 'B' : 'A'} 里出现（另一次没有这个文件）`);
            continue;
        }
        const head = `  · ${file.path}：${file.coveredA}/${file.total} → ${file.coveredB}/${file.total}`;
        if (format !== 'final')
        {
            console.log(`${head}（行差值 ${file.coveredB - file.coveredA}；换成 coverage-final.json 可给出具体行号）`);
            continue;
        }
        const parts = [];
        if (file.hitOnlyInA.length > 0) parts.push(`A 命中而 B 未命中：行 ${file.hitOnlyInA.join('、')}`);
        if (file.hitOnlyInB.length > 0) parts.push(`B 命中而 A 未命中：行 ${file.hitOnlyInB.join('、')}`);
        console.log(`${head}`);
        for (const part of parts) console.log(`      ${part}`);
    }
    if (scopedFiles.length > top) console.log(`  ……另有 ${scopedFiles.length - top} 个，加 --top 可看更多`);
}

console.log('\n下一步：差异行就是摆动源。按这些行回溯到「谁执行了它」——通常是帧驱动 / 定时器回调，'
    + '它们在**另一个测试文件的覆盖率窗口**里被执行，是否赶在快照前取决于调度（issue #642 的取证记录见 docs/CI.md §1.3）。');
