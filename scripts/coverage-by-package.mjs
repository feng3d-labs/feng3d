#!/usr/bin/env node
/**
 * 按包汇总覆盖率 + 与 `docs/CI.md` §1.3 的表比对（issue #367 / #369）。
 *
 * ⚠️ **本脚本只校验「文档与实测一致」，不是「按包覆盖率不许下降」**（issue #594 立项时的原话）。
 * 按包防下降的地板门禁是 `scripts/coverage-by-package-floors.mjs`——它与本脚本**共用**
 * `scripts/coverage-summary-by-package.mjs` 的聚合口径，但判据完全不同：
 *   - 本脚本：文档写了 84.0、实测 84.0 → 绿；实测掉到 60.0、把文档也改成 60.0 → **也绿**；
 *   - 地板门禁：实测跌破 `scripts/coverage-floors-baseline.json` 的地板 → **红**，改文档没用。
 *
 * 用法：
 *   node scripts/coverage-by-package.mjs            # 打印 Markdown 表格
 *   node scripts/coverage-by-package.mjs --check     # 与 docs/CI.md §1.3 的表比对，不一致则非零退出
 *
 * `--check` 比对三部分（issue #667 收尾把第三部分补上）：
 *   - 分包**行覆盖率**：留 ±0.5 个百分点容差（环境差异，见 TOLERANCE 注释）；
 *   - 分包**文件数**（`已覆盖/总数`）：**漂移只警告、不阻塞**（见 {@link drifts} 的注释）；
 *     但**写歪了解析不出来**仍是失败（那是文档坏了，不是漂移）；
 *   - **全局阈值表**（§1.3 的「指标 | 阈值 | 实测基线 | 余量」4 行）：实测基线留
 *     {@link TOLERANCE} 容差，**阈值列与 `vitest.config.ts` 的 `coverage.thresholds`**
 *     **精确比对**（防「阈值改了、文档没改」）。
 *
 * 文件数为什么要进 `--check`（issue #134 A3 收尾批）：这一列原先"只供人看"，
 * 结果 math 从 `67/76` 一路漂到 `70/79` 而**没有任何门禁发现**——是 A3 的子代理
 * 人工比对时才察觉的。文件数随新增文件跳变确实比百分比频繁，但它跳变时**必然**
 * 有人加了文件（正常情况会连带同步文档），所以"不一致"几乎总是文档腐化而非环境抖动。
 * 注意：覆盖率有约 ±0.1 个百分点的跑动（issue #356 实测过），所以只有行覆盖率留容差。
 *
 * **2026-10-05（issue #731，方向 B）修订**：文件列的漂移**降级为警告**。理由是"文档腐化"
 * 与"代码坏了"是两类事 —— #731 记录的 4 次 rebase 全部是前者（别人加文件没同步表），
 * 而后者（某个文件被漏测）由**行覆盖率那一列**抓得住（少覆盖一个文件，跌幅通常远超 0.5）。
 * 继续把前者当失败，只会让人反复为"与本次改动无关的原因"重跑覆盖率与解冲突。
 */
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectCoverageByPackage } from './coverage-summary-by-package.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SUMMARY = join(ROOT, 'coverage', 'coverage-summary.json');
const CI_DOC = join(ROOT, 'docs', 'CI.md');
const VITEST_CONFIG = join(ROOT, 'vitest.config.ts');

/**
 * 比对容差（百分点）。
 *
 * 本机同一环境下两次跑的差异在 ±0.1 量级，但 **CI 与本机之间还可能有额外差异**，
 * 所以接进 CI（issue #369）时把它从 0.11 放宽到 0.5。
 *
 * ⚠️ 这个容差是为了**容忍环境差异**，不是为了容忍文档腐化——它仍能抓住
 * `particlesystem` 那种 25.3 → 0.1 量级的偏差，那才是这张表要防的事。
 * **不要再把它继续放大**；若 CI 上真的差得超过它，正确做法是把这条检查降级为
 * 非阻塞提示并说明原因，而不是放宽到它永远不报。
 */
const TOLERANCE = 0.5;

/**
 * 逐包放宽的容差（百分点）。
 *
 * 默认容差（{@link TOLERANCE} = 0.5）挡不住**同一份被测代码在 CI 上 run-to-run 的摆动**时，
 * 才在这里按包登记实测幅度，并在注释中给出同一个 commit 的多次读数。
 * `feng3d` 曾因 0.7 摆动临时登记为 0.8；issue #642 修复了一个确定性放大器
 * （`TransformLayout` 的帧回调泄漏），但 0.7 摆动在旧代码重跑中未复现。
 * 当前同 commit 两次 artifact 均为 69.070、逐语句 0 差异，因此基于当前观测收回默认 0.5。
 * 若摆动回来，恢复 `feng3d: 0.8` 并登记两次 run 与行级 diff 证据。
 */
const PACKAGE_TOLERANCES = new Map();

/** 取某个包的比对容差（未登记的用默认 {@link TOLERANCE}） */
function toleranceOf(name)
{
    return PACKAGE_TOLERANCES.get(name) ?? TOLERANCE;
}

/**
 * 解析文档表格「文件」列的 `已覆盖/总数`（如 `70/79`）。
 *
 * 不是这个形式就返回 `null` —— 调用方会把它当成一条 problem 报出来，
 * **不静默放过**（否则一个写歪的单元格就能让该包逃过文件数校验）。
 */
function parseFileCell(cell)
{
    const matched = /^(\d+)\s*\/\s*(\d+)$/.exec(cell.trim());

    return matched === null ? null : { covered: Number(matched[1]), total: Number(matched[2]) };
}

/**
 * docs/CI.md §1.3 **全局阈值表**的表头（「指标 | 阈值 | 实测基线 | 余量」）。
 *
 * 用表头唯一定位这张表，而不是按行内容匹配——文档里还有别的表可能以「语句」之类开头。
 */
const GLOBAL_TABLE_HEADER = /^\|\s*指标\s*\|\s*阈值\s*\|/;

/** 全局阈值表的指标名 → `coverage-summary.json` 的 `total` 字段 */
const GLOBAL_METRIC_KEYS = new Map([
    ['语句', 'statements'],
    ['分支', 'branches'],
    ['函数', 'functions'],
    ['行', 'lines'],
]);

/**
 * 解析 docs/CI.md §1.3 的**全局阈值表**（4 行：语句 / 分支 / 函数 / 行）。
 *
 * 这张表此前「至今没有任何门禁校验」（文档原话），issue #667 收尾把它纳入 `--check`。
 *
 * 解析不到表头、行数不足 4、或某一行的「实测基线」不是 `xx.xx%` 形式时返回 `null`
 * ——调用方把它当成一条 problem 报出来，**不静默放过**（否则一个写歪的单元格就能让整张表逃过校验）。
 *
 * @param doc docs/CI.md 全文
 * @returns `{ metric, threshold, baseline }[]` 或 `null`
 */
function parseGlobalThresholdRows(doc)
{
    const lines = doc.split('\n');
    const header = lines.findIndex((line) => GLOBAL_TABLE_HEADER.test(line));

    if (header === -1) return null;

    const out = [];

    // header + 1 是 `|---|---|---|---|` 分隔行，之后逐行读指标
    for (let i = header + 2; i < lines.length && out.length < 4; i++)
    {
        const cells = lines[i].split('|').map((cell) => cell.trim());

        // 4 列表格行 split 后是 6 段（首尾各一个空串）；空行或结构变了就停
        if (cells.length < 6) break;

        const pct = /^([\d.]+)%/.exec(cells[3]);

        if (pct === null) return null;

        out.push({ metric: cells[1], threshold: Number(cells[2]), baseline: Number(pct[1]) });
    }

    return out.length === 4 ? out : null;
}

/**
 * 解析 `vitest.config.ts` 的 `coverage.thresholds`（4 项整数）。
 *
 * 文档阈值表的阈值列必须与它一致——否则「阈值改了、文档没改」这类腐化仍然要靠人眼看出来。
 * 解析不到时返回 `null`（调用方报 problem，不静默）。
 *
 * @param text vitest.config.ts 全文
 * @returns 形如 `{ statements, branches, functions, lines }` 或 `null`
 */
function parseConfigThresholds(text)
{
    const block = /thresholds:\s*\{([\s\S]*?)\}/.exec(text);

    if (block === null) return null;

    const out = {};

    for (const matched of block[1].matchAll(/(statements|branches|functions|lines)\s*:\s*(\d+)/g))
    {
        out[matched[1]] = Number(matched[2]);
    }

    return Object.keys(out).length === 4 ? out : null;
}

/**
 * {@link parseGlobalThresholdRows} 的合成样例自检。
 *
 * 判据写歪（正则改坏、表结构假设变化）时，真文档照样能被「解析出 0 行然后跳过」——
 * 与 `scripts/r2-module-scope.mjs` 的自检同一个道理：**启动时先跑，失败即退出**。
 */
function selfCheckGlobalTableParser()
{
    const sample = [
        '| 指标 | 阈值 | 实测基线（某某批） | 余量 |',
        '|---|---|---|---|',
        '| 语句 | 52 | 54.69%（18398/33638） | 2.69 |',
        '| 分支 | 42 | 44.56%（6706/15046） | 2.56 |',
        '| 函数 | 49 | 51.56%（2971/5762） | 2.56 |',
        '| 行 | 52 | 54.65%（16403/30012） | 2.65 |',
    ].join('\n');
    const parsed = parseGlobalThresholdRows(sample);

    if (parsed === null
        || parsed.length !== 4
        || parsed[0].metric !== '语句'
        || parsed[3].metric !== '行'
        || parsed[3].baseline !== 54.65
        || parsed[0].threshold !== 52)
    {
        console.error('❌ coverage-by-package 的全局阈值表解析自检未通过（parseGlobalThresholdRows 被改坏？）');
        process.exit(1);
    }
}

/**
 * 已查明的**真实平台差异**（行覆盖率）。
 *
 * `path` 包里有路径分隔符相关的分支：Windows 本地走一条、Linux CI 走另一条，
 * 于是同一份代码本地 90.9 / CI 90.2（差 0.7，超出 TOLERANCE）。这不是文档腐化，
 * 所以**不能**靠"按本地读数改文档"来消掉——那样 CI 上会反过来报错。
 *
 * 登记后的行为：
 *   - **非 CI 环境**：跳过该包的本地行覆盖率比对，但一定打印一行提示（不静默），
 *     并要求文档写的是登记在案的 CI 值（写歪了照样失败）；
 *   - **CI 环境**（`process.env.CI`）：照常比对，文档必须与 CI 实测一致；
 *   - **文件数永不豁免**：它与平台无关。
 *
 * ⚠️ 这里只登记**已查明原因**的平台差异，不许拿它当"测试没过"的逃生口。
 * 详见 docs/CI.md §1.3 表下方的说明。
 */
// 2026-12-23 item213 后 `path` 本机与 CI 实测均为 90.9，原 90.2/90.9 平台差异已消失，移除过期豁免（保留机制供未来登记）。
const PLATFORM_DIFFS = new Map();

/**
 * 从 `coverage-summary.json` 按包聚合（按 `covered / total` 加权，不用"平均百分比"——那是错的算法）。
 *
 * 聚合口径已抽到 `scripts/coverage-summary-by-package.mjs`（issue #594）：按包地板门禁
 * （`scripts/coverage-by-package-floors.mjs`）必须与本脚本读**同一份数字**，否则「文档一致」
 * 与「地板」会各说各话。本脚本只保留自己的判据（§1.3 表比对），不复制聚合逻辑。
 */
const { rows, total, jsonEntries } = collectCoverageByPackage(SUMMARY);
const fmt = (n) => `${n.toFixed(1)}`;

const table = [
    '| 包 | 行 | 文件 | 语句 | 分支 | 函数 |',
    '|---|---|---|---|---|---|',
    ...rows.map((r) => `| \`${r.name}\` | ${fmt(r.lines)} | ${r.coveredFiles}/${r.files} | ${fmt(r.statements)} | ${fmt(r.branches)} | ${fmt(r.functions)} |`),
].join('\n');

// 按行覆盖率分档（沿用 §1.3 原来的三档切法）
const bands = (min, max) => rows.filter((r) => r.lines >= min && r.lines < max)
    .map((r) => `\`${r.name}\` ${fmt(r.lines)}（文件 ${r.coveredFiles}/${r.files}）`).join(' / ');

console.log(table);
console.log('');
console.log('各包（按行覆盖率）：');
console.log(`- 已过 60%：${bands(60, Infinity) || '（无）'}`);
console.log(`- 30%~60%：${bands(30, 60) || '（无）'}`);
console.log(`- 30% 以下：${bands(0, 30) || '（无）'}`);
console.log('');
console.log(`全局（coverage-summary 的 total）：语句 ${fmt(total.statements.pct)} / 分支 ${fmt(total.branches.pct)} / 函数 ${fmt(total.functions.pct)} / 行 ${fmt(total.lines.pct)}`);

// 把"各包之和"与 total 对一下：这条能抓住"把 total 当成某个包"或漏包
{
    // 自检之一：各包文件数之和必须等于 json 里的**非 total 条目数**
    const sumFiles = rows.reduce((s, r) => s + r.files, 0);
    if (sumFiles !== jsonEntries)
    {
        console.log(`\n⚠ 各包文件数之和 ${sumFiles} 与 json 条目数 ${jsonEntries} 不等，聚合可能漏包或重复计数`);
    }

    const sumLines = rows.reduce((s, r) => s + r.linesTotal, 0);
    const diff = Math.abs(sumLines - total.lines.total) / total.lines.total;

    if (diff > 0.02)
    {
        console.log(`\n⚠ 各包行总数 ${sumLines} 与全局 ${total.lines.total} 差 ${(diff * 100).toFixed(1)}%，聚合可能漏包或多算`);
    }
}

if (process.argv.includes('--check'))
{
    selfCheckGlobalTableParser();

    // 从 docs/CI.md §1.3 的表里抓 `| `包名` | 行 | 文件 | 语句 | 分支 | 函数 |`，逐包比对**行**与**文件数**
    const doc = readFileSync(CI_DOC, 'utf8');
    // 只认**本表**的行：它每行 6 列（包 / 行 / 文件 / 语句 / 分支 / 函数），
    // 这样不会抓到 §6 等其它表格（那里也有形如 | \`包名\` | 数字 | 的行，会把 feng3d-editor 之类误算进来）
    const found = [...doc.matchAll(/^\|\s*`([a-z0-9-]+)`\s*\|\s*([\d.]+)\s*\|\s*([^|]+?)\s*\|\s*[\d.]+\s*\|\s*[\d.]+\s*\|\s*[\d.]+\s*\|/gm)]
        .map((m) => ({ name: m[1], lines: Number(m[2]), files: parseFileCell(m[3]) }));
    const docMap = new Map(found.map((f) => [f.name, f]));

    if (docMap.size === 0)
    {
        console.error('❌ 在 docs/CI.md 里没找到按包的分档表（期望形如 `| `包名` | 40.1 | 8/10 | ...`）');
        process.exit(1);
    }

    /** **失败**类：真信号（行覆盖率 / 阈值 / 结构问题） */
    const problems = [];
    /**
     * **漂移**类：文件列与文档不一致 —— **只警告、不阻塞**（issue #731 方向 B）。
     *
     * 为什么单独一类而不是塞进 `problems`：它必然是"有人加了文件、没同步这张表"，
     * 与"代码有问题"无关；继续当失败会让每个 PR 都为别人的改动重跑覆盖率、解同一处冲突
     *（#731 记了 4 次）。而"文件被漏测"这个真问题由行覆盖率那列抓。
     */
    const drifts = [];
    const notes = [];

    for (const r of rows)
    {
        const inDoc = docMap.get(r.name);

        if (inDoc === undefined)
        {
            problems.push(`${r.name}：实测有，文档里没有`);
            continue;
        }

        const platformDiff = PLATFORM_DIFFS.get(r.name);

        if (platformDiff !== undefined && !process.env.CI)
        {
            // 本地与 CI 走的是不同的平台分支，本地读数不参与比对；
            // 但文档必须写登记在案的 CI 值——否则这个包就彻底没人管了
            if (Math.abs(inDoc.lines - platformDiff.ci) > 0.05)
            {
                problems.push(`${r.name}：文档 ${inDoc.lines}，应为登记的平台差异 CI 值 ${platformDiff.ci}`);
            }
            else
            {
                notes.push(`${r.name}：本地 ${fmt(r.lines)} / CI ${platformDiff.ci}——已登记的平台差异，本地跳过行覆盖率比对（文件数照常比对）`);
            }
        }
        else if (Math.abs(inDoc.lines - r.lines) > toleranceOf(r.name))
        {
            problems.push(`${r.name}：文档 ${inDoc.lines}，实测 ${fmt(r.lines)}（差 ${Math.abs(inDoc.lines - r.lines).toFixed(1)}，容差 ${toleranceOf(r.name)}）`);
        }

        // **解析不出来 → 失败**：一个写歪的单元格会让这个包静默逃过校验，那是文档坏了。
        if (inDoc.files === null)
        {
            problems.push(`${r.name}：文档的文件列不是 \`已覆盖/总数\` 形式，无法校验（实测 ${r.coveredFiles}/${r.files}）`);
        }
        // **漂移 → 只警告**（issue #731 方向 B）：这必然是"有人加了文件、没同步这张表"——
        // 与"代码坏了"无关，而后者（文件被漏测）由行覆盖率那列抓。
        else if (inDoc.files.covered !== r.coveredFiles || inDoc.files.total !== r.files)
        {
            drifts.push(`${r.name}：文件列 文档 ${inDoc.files.covered}/${inDoc.files.total}，实测 ${r.coveredFiles}/${r.files}`);
        }
    }

    for (const name of docMap.keys())
    {
        if (!rows.some((r) => r.name === name)) problems.push(`${name}：文档里有，实测没有`);
    }

    // ---- 全局阈值表（issue #667 收尾纳入）----
    let configThresholds;

    try
    {
        configThresholds = parseConfigThresholds(readFileSync(VITEST_CONFIG, 'utf8'));
    }
    catch
    {
        configThresholds = null;
    }

    const globalRows = parseGlobalThresholdRows(doc);

    if (globalRows === null)
    {
        problems.push('docs/CI.md §1.3 的全局阈值表（`| 指标 | 阈值 | 实测基线 | 余量 |`）解析失败：表头缺失、行数不足 4、或「实测基线」不是 `xx.xx%` 形式');
    }
    else if (configThresholds === null)
    {
        problems.push('vitest.config.ts 的 `coverage.thresholds` 解析失败（期望 4 项整数）');
    }
    else
    {
        for (const row of globalRows)
        {
            const key = GLOBAL_METRIC_KEYS.get(row.metric);

            if (key === undefined)
            {
                problems.push(`全局阈值表出现未知指标「${row.metric}」`);
                continue;
            }

            if (row.threshold !== configThresholds[key])
            {
                problems.push(`全局「${row.metric}」阈值：文档 ${row.threshold}，vitest.config.ts ${configThresholds[key]}`);
            }

            const actual = total[key].pct;

            if (Math.abs(row.baseline - actual) > TOLERANCE)
            {
                problems.push(`全局「${row.metric}」实测基线：文档 ${row.baseline}，实测 ${fmt(actual)}（差 ${Math.abs(row.baseline - actual).toFixed(2)}，容差 ${TOLERANCE}）`);
            }
        }
    }

    if (problems.length > 0)
    {
        console.error(`\n❌ 覆盖率与 docs/CI.md §1.3 不一致（分包行覆盖率容差默认 ${TOLERANCE}，逐包放宽见 PACKAGE_TOLERANCES；全局阈值精确比对；文件列漂移只警告、不进这里）：`);
        problems.forEach((p) => console.error(`  · ${p}`));
        process.exit(1);
    }

    // **漂移警告**（issue #731 方向 B）：可见、但不阻塞。
    // 放在这里而不是塞进 `problems`：它们不是"门禁失败"，而是"这张表该同步了"。
    if (drifts.length > 0)
    {
        // **用 stdout 而不是 stderr**：它是提示、不是错误 —— 而 `--check` 此时退出码是 0，
        // 打到 stderr 会让它落在"错误流"里（翻转验证正是这么发现原来那版的）。
        console.log(`\n⚠ 文档的文件列有 ${drifts.length} 处漂移（**不阻塞**：必然是有人加了文件没同步这张表；`
            + `真正的漏测由行覆盖率那一列抓，issue #731 方向 B）：`);
        drifts.forEach((one) => console.log(`  · ${one}`));
        console.log('  建议顺手更新 `docs/CI.md` §1.3（本机跑 `node scripts/coverage-by-package.mjs` 可打印整表）');
    }

    // 被跳过的比对照样说清楚，不静默（否则"绿"得让人以为这一行也验过了）
    notes.forEach((n) => console.log(`ℹ ${n}`));

    console.log(`\n✅ 覆盖率与 docs/CI.md §1.3 一致（${rows.length} 个包的行 + 文件数，加全局 4 项实测基线与阈值；行覆盖率容差默认 ${TOLERANCE}（逐包放宽见 PACKAGE_TOLERANCES）；全局阈值精确比对；**文件列漂移只警告、不阻塞**（issue #731 方向 B））`);
}
