#!/usr/bin/env node
/**
 * **按包覆盖率地板门禁**（issue #594）。
 *
 * ## 它防的是什么（与另外两道覆盖率门禁的分工）
 *
 * 本仓原来有两道覆盖率门禁，都**不是**「按包不许下降」：
 *
 * | 门禁 | 位置 | 判定 |
 * |---|---|---|
 * | 全局四项阈值 | `vitest.config.ts` 的 `coverage.thresholds` | 全仓合计 **跌到 52 / 42 / 45 / 52 以下**才红——某个包掉几个点会被其它包的体量平均掉 |
 * | 分包表一致性 | `scripts/coverage-by-package.mjs --check` | `docs/CI.md` §1.3 的表与实测**一致**才绿——实测掉了**把表同步改掉也照样绿** |
 *
 * 于是「某个包的覆盖率被吃掉」这件事**没有执行者**（`AGENTS.md` §15 元规则针对的形态）。
 * 本脚本补上这一格：把每个包的四项实测值记成**地板**，任一项**跌破地板**即 `exit 1`。
 * 它与上表两道门禁**互补而不重叠**：口径都读同一份 `coverage/coverage-summary.json`
 * （聚合逻辑在 `scripts/coverage-summary-by-package.mjs`），但判据完全不同。
 *
 * ## 用法
 *
 * ```bash
 * npm run test:coverage                                      # 门禁随它一起跑（本脚本在末尾）
 * node scripts/coverage-by-package-floors.mjs                # 等价于 --check
 * node scripts/coverage-by-package-floors.mjs --list         # 打印「实测 vs 门槛」全表，不做判定
 * node scripts/coverage-by-package-floors.mjs --update --reason "补了 webgpu 用例，地板按实测上调"
 * node scripts/coverage-by-package-floors.mjs --update --reason "确认接受 terrain 下跌" --allow-lower
 * ```
 *
 * ## 判据
 *
 * 1. 每个包的 **语句 / 分支 / 函数 / 行** 四项都必须在**地板**之上；
 * 2. 「地板」= `scripts/coverage-floors-baseline.json` 里记录的**实测值**，
 *    比较时留 {@link DEFAULT_MARGIN} 个百分点的**隐含容差**（见下节），即门槛 = 地板 − 容差；
 * 3. **新增包**（实测有、基线没有）与**缺包**（基线有、实测没有）都算失败——
 *    它们是「仓库结构变了、地板需要人工复核」，不该由一条静默的 `continue` 吞掉；
 * 4. 覆盖率数据读不到、聚合出 0 个包、或聚合出的文件数与 json 条目数不等 → 失败
 *    （**判据坏了不能平凡通过**，与 `scripts/scan-volume.mjs` 同一取向）。
 *
 * ## 为什么地板要留隐含容差（而不是一有下跌就红）
 *
 * 同一份代码在**不同环境**的读数不同：CI（Ubuntu）与本机（Windows）历史实测差 0.1～0.5 个百分点
 * （`docs/CI.md` §1.3 记录了 `path` 包 90.9 / 90.2 的真实平台差异），同一环境 run-to-run 也有 ±0.1 量级。
 * 一有下跌就红 ⇒ 门禁会随机红，最后被人 `--no-verify` 掉，那比没有门禁更糟。
 * 所以门槛 = 实测基线 − {@link DEFAULT_MARGIN}（默认 0.2）：
 * **某个包掉 0.3 点必然红**（0.3 > 0.2），而 0.1～0.2 的环境抖动不会红。
 * 这是与根 `vitest.config.ts` 的全局阈值同一个口径——「取实测基线向下留余量」，
 * 作用是**防下降**，不是宣告达标。
 *
 * 若某个包某项指标的摆动**大于**默认容差（计时 / 调度敏感的用例、已确认的平台差异等），
 * 在 {@link METRIC_MARGINS} 里逐包逐指标登记并写明读数出处；**不要**把 {@link DEFAULT_MARGIN}
 * 整体放大（那会让所有包都失去 0.3 点的灵敏度）。
 *
 * ## 地板怎么维护（`--update` 不是「一键放宽」）
 *
 * - `--update` **必须带 `--reason "..."`**，理由会写进基线文件的 `history`（评审时在 PR diff 里可见）；
 * - `--update` **默认只升不降**：任何一项比原地板低都会被拒绝并列出「跌了多少」，
 *   要真下调必须再显式加 `--allow-lower`——这样「接受一次下跌」在 PR diff 里是两处**看得见**的改动
 *   （`--allow-lower` 参数 + `history` 里的理由），不会退化成一键放宽；
 * - 新增包会被自动纳入，缺包会被移除，两者都记录进 `history`。
 *
 * 维护流程与三道门禁的关系见 `docs/CI.md` §1.3。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertScanVolume } from './scan-volume.mjs';
import { COVERAGE_METRICS, collectCoverageByPackage } from './coverage-summary-by-package.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SUMMARY = join(ROOT, 'coverage', 'coverage-summary.json');
const BASELINE = join(ROOT, 'scripts', 'coverage-floors-baseline.json');

/** 指标名 → 中文名（输出用，顺序与 {@link COVERAGE_METRICS} 一致） */
const METRIC_LABELS = new Map([
    ['statements', '语句'],
    ['branches', '分支'],
    ['functions', '函数'],
    ['lines', '行'],
]);

/**
 * 默认隐含容差（百分点）。理由见文件头「为什么地板要留隐含容差」。
 * **不要**为了消掉某一次红而整体放大它——逐包逐指标登记到 {@link METRIC_MARGINS}。
 */
const DEFAULT_MARGIN = 0.2;

/**
 * 逐包 / 逐指标的隐含容差（百分点）。
 *
 * 只在**已查明原因**（计时/调度敏感的用例、已确认的平台差异），且实测表明摆动大于
 * {@link DEFAULT_MARGIN} 时才登记；注释里必须给出读数出处，否则下一个人无法判断能不能收窄。
 *
 * 当前登记的逐指标容差（单位：百分点；`particlesystem` / `polyfill` 的源码与测试在 rebase 前后未变，
 * 所以这些读数对新 base 继续有效；其余包的对应指标在多次测量里**逐位一致**）：
 *
 * | 包.指标 | 观测读数（同一 base 三次 + CI artifact + 一次探针 run） | 观测极差 | 登记值 |
 * |---|---|---|---|
 * | `particlesystem.分支` | 61.38（CI）/ 62.05 / 63.17 / 63.62 | 2.24 | **1.4** |
 * | `particlesystem.行` | 79.71 / 79.80 / 80.14 / 80.14 | 0.43 | **0.5** |
 * | `particlesystem.语句` | 79.19 / 79.27 / 79.59 / 79.59 | 0.40 | **0.4** |
 * | `polyfill.分支` | 67.52（三次）/ 66.88（一次）/ 67.52（CI） | 0.64 | **1.0** |
 * | `polyfill.语句` | 63.46（两次）/ 63.21（两次） | 0.25 | **0.6** |
 * | `polyfill.行` | 62.43（两次）/ 62.15（两次） | 0.28 | **0.6** |
 *
 * 登记值 = 观测极差的一半 + 0.2（向上取到 0.1），用于覆盖**未观测到的**抖动；摆动来自
 * **计时 / 调度敏感的用例**（同一个包其它指标与全仓其它包逐位一致），不是覆盖率退化。
 * 按默认 0.2 会随机红。代价要写在明处：**这两个包的对应指标只能防更大尺度的下跌**
 * （`particlesystem` 分支 1.4，行 / 语句 0.5 / 0.4；`polyfill` 0.4～0.6），
 * 其余所有包与这两个包的其它指标仍是 **0.3 点即红**。
 * 要收窄就先修用例的时序依赖（或把该指标换成更稳的口径），不要直接改这里的数字。
 */
const METRIC_MARGINS = new Map([
    ['particlesystem', new Map([['statements', 0.4], ['branches', 1.4], ['lines', 0.5]])],
    ['polyfill', new Map([['statements', 0.6], ['branches', 1.0], ['lines', 0.6]])],
]);

/**
 * `history` 最多保留多少条（防基线文件无限膨胀；每次 `--update` 一条）。
 * 更早的记录在 git 历史里，不需要在文件里堆着。
 */
const HISTORY_LIMIT = 30;

/** 理由最短长度——拦「fix」「update」这类等于没写的理由（不是判论文，只是别填占位符） */
const MIN_REASON_LENGTH = 6;

/**
 * 取某个包某项指标的隐含容差。
 *
 * @param name 包名
 * @param key 指标键
 * @returns 百分点
 */
function marginOf(name, key)
{
    return METRIC_MARGINS.get(name)?.get(key) ?? DEFAULT_MARGIN;
}

/** 已登记的逐指标容差条数（输出里要如实报出，不能让人以为全是默认 0.2） */
const REGISTERED_MARGINS = [...METRIC_MARGINS.values()].reduce((sum, metrics) => sum + metrics.size, 0);

/**
 * 保留两位小数（基线文件与输出都用它；`+ 0` 消掉 `-0`）。
 *
 * @param value 数值
 * @returns 两位小数的数
 */
function round2(value)
{
    return Number((value + 0).toFixed(2)) + 0;
}

/**
 * 从 `process.argv` 取 `--name value` 或 `--name=value` 的参数值。
 *
 * @param args 参数表
 * @param name 参数名（含 `--`）
 * @returns 值；未出现时为 `null`
 */
function optionValue(args, name)
{
    const index = args.indexOf(name);

    if (index !== -1) return args[index + 1] ?? null;

    const prefixed = args.find((arg) => arg.startsWith(`${name}=`));

    return prefixed === undefined ? null : prefixed.slice(name.length + 1);
}

/**
 * 取 `--name value` 与 `--name=value` 两种写法的**全部**取值（`--summary` 可重复）。
 *
 * @param args 参数表
 * @param name 参数名（含 `--`）
 * @returns 值数组（按出现顺序）
 */
function optionValues(args, name)
{
    const out = [];

    for (let i = 0; i < args.length; i += 1)
    {
        if (args[i] === name && args[i + 1] !== undefined)
        {
            out.push(args[i + 1]);
            i += 1;
        }
        else if (args[i].startsWith(`${name}=`))
        {
            out.push(args[i].slice(name.length + 1));
        }
    }

    return out;
}

/**
 * 打印用法并退出。
 *
 * @param code 退出码
 */
function usage(code)
{
    console.log([
        '按包覆盖率地板门禁（issue #594）',
        '',
        '用法：',
        '  node scripts/coverage-by-package-floors.mjs                          # 比对，跌破地板即 exit 1',
        '  node scripts/coverage-by-package-floors.mjs --list                   # 打印「实测 vs 门槛」全表',
        '  node scripts/coverage-by-package-floors.mjs --update --reason "..."  # 按实测更新地板（须附理由）',
        '  node scripts/coverage-by-package-floors.mjs --update --reason "..." --allow-lower',
        '                                                                       # 显式接受下调',
        '  node scripts/coverage-by-package-floors.mjs --summary <path>         # 改读另一份 coverage-summary.json',
        '                                                                       # （默认 coverage/coverage-summary.json；建基线时可用 CI artifact）',
        '  node scripts/coverage-by-package-floors.mjs --update --reason "..." --summary a.json --summary b.json',
        '                                                                       # 多份测量时逐指标取**最低值**当地板（跨环境安全）',
        '',
        '地板文件：scripts/coverage-floors-baseline.json',
        '前置条件：先跑 `npm run test:coverage`（或至少 `vitest run --coverage`）产出 coverage/coverage-summary.json',
    ].join('\n'));
    process.exit(code);
}

/**
 * 读实测覆盖率；数据不可用时 `exit 1`（**不静默跳过**）。
 *
 * @param summaryFile `coverage-summary.json` 路径（`--summary` 可指向另一份产物，便于用 CI artifact 建基线）
 * @returns {{ rows: object[], total: object, jsonEntries: number }}
 */
function readMeasurements(summaryFile)
{
    let collected;

    try
    {
        collected = collectCoverageByPackage(summaryFile);
    }
    catch (error)
    {
        console.error(`❌ ${error.message}（本门禁要读按包实测值，没有它就没法判定）`);
        process.exit(1);
    }

    // 判据自身的自证：聚合出 0 个包时不能「全部通过」（与 scripts/scan-volume.mjs 同一取向）
    assertScanVolume({
        label: '按包覆盖率聚合（coverage/coverage-summary.json）',
        count: collected.rows.length,
        detail: `读的是 ${summaryFile}`,
    });

    // 聚合口径的自证：每个受统计文件都必须落进某个包，否则「少算一个包」会被静默吞掉。
    // （`coverage.include` 只含 packages/*/src/**，正常应当严格相等；不等就是路径归一化或正则坏了。）
    const sumFiles = collected.rows.reduce((sum, row) => sum + row.files, 0);

    if (sumFiles !== collected.jsonEntries)
    {
        console.error(`❌ 按包聚合漏包：各包文件数之和 ${sumFiles} ≠ coverage-summary 条目数 ${collected.jsonEntries}`
            + '（路径归一化或包名正则坏了——此时「通过」不可信，先修判据）');
        process.exit(1);
    }

    return collected;
}

/**
 * 读并校验地板基线。
 *
 * @param allowMissing 基线不存在时是否容忍（`--update` 首次生成时需要）
 * @returns {{ packages: Map<string, object>, history: object[] } | null} 不存在且 `allowMissing` 时为 `null`
 */
function readBaseline(allowMissing)
{
    if (!existsSync(BASELINE))
    {
        if (allowMissing) return null;

        console.error(`❌ 找不到地板基线 ${BASELINE}`);
        console.error('   首次生成请跑：node scripts/coverage-by-package-floors.mjs --update --reason "初始地板：..."');
        process.exit(1);
    }

    let json;

    try
    {
        json = JSON.parse(readFileSync(BASELINE, 'utf8'));
    }
    catch (error)
    {
        console.error(`❌ 地板基线不是合法 JSON（${BASELINE}）：${error.message}`);
        process.exit(1);
    }

    const packages = json?.packages;

    if (packages === null || typeof packages !== 'object' || Array.isArray(packages))
    {
        console.error(`❌ 地板基线缺 \`packages\` 对象（${BASELINE}）——结构被改坏了`);
        process.exit(1);
    }

    const parsed = new Map();

    for (const [name, metrics] of Object.entries(packages))
    {
        for (const key of COVERAGE_METRICS)
        {
            const value = metrics?.[key];

            if (typeof value !== 'number' || !Number.isFinite(value))
            {
                console.error(`❌ 地板基线里 ${name}.${key} 不是有限数字（实际 ${JSON.stringify(value)}）——结构被改坏了`);
                process.exit(1);
            }
        }

        parsed.set(name, metrics);
    }

    // 空基线 = 门禁没有地板可比对，任何覆盖率的下跌都会「通过」——这属于空转，必须拦下
    assertScanVolume({
        label: '地板基线里的包（scripts/coverage-floors-baseline.json）',
        count: parsed.size,
        detail: '空基线时门禁等于空转；首次生成请用 --update --reason "..."',
    });

    return { packages: parsed, history: Array.isArray(json.history) ? json.history : [] };
}

/**
 * 拼一条「实测 vs 门槛」的说明（失败文案用）。
 *
 * @param name 包名
 * @param key 指标键
 * @param actual 实测值
 * @param floor 地板
 * @param margin 隐含容差
 * @returns 文案
 */
function describeBreach(name, key, actual, floor, margin)
{
    const gate = round2(floor - margin);
    const drop = round2(floor - actual);

    return `${name}：${METRIC_LABELS.get(key)} ${round2(floor).toFixed(2)} → ${round2(actual).toFixed(2)}`
        + `（跌 ${drop.toFixed(2)} > 容差 ${margin.toFixed(2)}，门槛 ${gate.toFixed(2)}）`;
}

/**
 * `--check`（默认）：任一项跌破地板即 `exit 1`。
 *
 * @param rows 实测行
 * @param baseline 基线
 * @param collected 聚合结果（要打全局信息）
 */
function check(rows, baseline, collected)
{
    const measured = new Map(rows.map((row) => [row.name, row]));
    const problems = [];
    const gates = [];

    for (const row of rows)
    {
        const floor = baseline.packages.get(row.name);

        if (floor === undefined)
        {
            problems.push(`${row.name}：本次覆盖率里**新增**了这个包，地板基线里没有`
                + '（确认它的覆盖率可接受后，跑 `--update --reason "..."` 纳入基线）');
            continue;
        }

        for (const key of COVERAGE_METRICS)
        {
            const margin = marginOf(row.name, key);
            const gate = floor[key] - margin;

            gates.push({ name: row.name, key, margin, headroom: row[key] - gate });

            // +1e-9：地板与实测都是两位小数，避免浮点表示误差制造「跌 0.00」的假红
            if (row[key] + 1e-9 < gate)
            {
                problems.push(describeBreach(row.name, key, row[key], floor[key], margin));
            }
        }
    }

    for (const name of baseline.packages.keys())
    {
        if (!measured.has(name))
        {
            problems.push(`${name}：地板基线里有，本次覆盖率里**没有**（包被删除或改名了？`
                + '确认后跑 `--update --reason "..."` 同步基线）');
        }
    }

    if (problems.length > 0)
    {
        console.error(`\n❌ 按包覆盖率跌破地板（issue #594，${problems.length} 项）：`);
        problems.forEach((problem) => console.error(`  · ${problem}`));
        console.error('\n  地板文件：scripts/coverage-floors-baseline.json（地板取实测基线，门槛 = 地板 − 隐含容差）');
        console.error('  若这是**有意的**质量取舍，请维护者在评审通过后用：');
        console.error('    node scripts/coverage-by-package-floors.mjs --update --reason "..." --allow-lower');
        console.error('  （`--update` 必须附理由，且默认只升不降——`--allow-lower` 会让下调在 PR diff 里显式可见）');
        process.exit(1);
    }

    // 「还差多少就红」最紧的一行：平时不用看，但它让「地板快被吃掉」在日志里可见，
    // 而不是等某天突然红。同分时按包名排序，输出稳定（便于 diff）。
    const tightest = gates
        .filter((one) => one.headroom < 1)
        .sort((a, b) => a.headroom - b.headroom || a.name.localeCompare(b.name))[0];

    console.log(`✅ 按包覆盖率不低于地板：${rows.length} 个包 × ${COVERAGE_METRICS.length} 项指标`
        + `（地板 ${baseline.packages.size} 个包；门槛 = 地板 − 隐含容差，默认 ${DEFAULT_MARGIN}，`
        + `另有 ${REGISTERED_MARGINS} 项按实测登记了更宽的容差）`);

    // 全局读数是 `coverage-summary.json` 的 `total` 字段，只作参考、不参与判定：
    // synthetic / 裁剪过的汇总可能没有它，此时少打一行比崩掉好。
    if (collected.total?.statements !== undefined)
    {
        console.log(`   全局读数（仅供参考）：语句 ${collected.total.statements.pct.toFixed(2)} / 分支 ${collected.total.branches.pct.toFixed(2)}`
            + ` / 函数 ${collected.total.functions.pct.toFixed(2)} / 行 ${collected.total.lines.pct.toFixed(2)}`);
    }

    if (tightest !== undefined)
    {
        console.log(`   最接近门槛的一项：\`${tightest.name}\` ${METRIC_LABELS.get(tightest.key)}`
            + ` 余量 ${tightest.headroom.toFixed(2)}（容差 ${tightest.margin.toFixed(2)}）`);
    }
}

/**
 * `--list`：打印「实测 vs 门槛」全表，不做判定（供人工巡检与写 PR 证据用）。
 *
 * @param rows 实测行
 * @param baseline 基线
 */
function list(rows, baseline)
{
    console.log('| 包 | 语句（门槛） | 分支（门槛） | 函数（门槛） | 行（门槛） |');
    console.log('|---|---|---|---|---|');

    for (const row of rows)
    {
        const floor = baseline.packages.get(row.name);

        if (floor === undefined)
        {
            console.log(`| \`${row.name}\` | 新增包，基线里没有 | | | |`);
            continue;
        }

        const cells = COVERAGE_METRICS.map((key) => `${row[key].toFixed(2)}（${(floor[key] - marginOf(row.name, key)).toFixed(2)}）`);

        console.log(`| \`${row.name}\` | ${cells.join(' | ')} |`);
    }

    console.log('');
    console.log(`门槛 = 地板 − 隐含容差（默认 ${DEFAULT_MARGIN}，另有 ${REGISTERED_MARGINS} 项按实测登记了更宽的容差）；`
        + '地板文件：scripts/coverage-floors-baseline.json');
}

/**
 * 合并多份测量：**逐指标取最低值**。
 *
 * 用途：地板在 CI（Ubuntu）与本机（Windows）都要不误报——同一份代码在两边的读数不是逐位相同
 * （计时敏感的用例尤其明显）。把两份读数逐指标取**最低值**当地板，再留隐含容差，
 * 比「随便挑一份、然后把容差整体放大」更精确：容差只需覆盖**未观测到的**抖动。
 *
 * 要求多份测量是**同一套包**（同一份代码/结构），否则「取最低值」会把缺包误当正常。
 *
 * @param collected 多份 `readMeasurements()` 结果
 * @returns 合并后的结果（结构同 `readMeasurements()`）
 */
function mergeMeasurements(collected)
{
    const names = collected[0].rows.map((row) => row.name).sort();

    for (const one of collected.slice(1))
    {
        const other = one.rows.map((row) => row.name).sort();

        if (other.length !== names.length || other.some((name, index) => name !== names[index]))
        {
            console.error('❌ 多份 --summary 的包集合不一致（只有同一份代码 / 同一套包的多环境测量才能合并）');
            console.error(`   第一份：${names.join(', ')}`);
            console.error(`   另一份：${other.join(', ')}`);
            process.exit(1);
        }
    }

    const rows = names.map((name) =>
    {
        const row = { name };

        for (const key of COVERAGE_METRICS)
        {
            row[key] = Math.min(...collected.map((one) => one.rows.find((item) => item.name === name)[key]));
        }

        return row;
    });

    return { rows, total: collected.at(-1).total, jsonEntries: collected.at(-1).jsonEntries };
}

/**
 * `--update`：按当前实测重写地板；默认**只升不降**。
 *
 * @param rows 实测行（多份测量已逐指标取最低值）
 * @param previous 旧基线（首次生成时为 `null`）
 * @param reason 维护者给的理由（必填）
 * @param allowLower 是否显式允许下调
 * @param sourceCount 参与合并的测量份数（>1 时在意外的下调提示里说清来源）
 * @returns 是否真的改写了文件
 */
function update(rows, previous, reason, allowLower, sourceCount)
{
    const changes = [];
    const lowered = [];
    const packages = new Map();

    for (const row of rows)
    {
        const next = {};

        for (const key of COVERAGE_METRICS) next[key] = round2(row[key]);

        packages.set(row.name, next);

        const old = previous?.packages.get(row.name);

        if (old === undefined)
        {
            changes.push(`${row.name}：新增（语句 ${next.statements} / 分支 ${next.branches}`
                + ` / 函数 ${next.functions} / 行 ${next.lines}）`);
            continue;
        }

        for (const key of COVERAGE_METRICS)
        {
            if (next[key] === round2(old[key])) continue;

            const line = `${row.name}.${METRIC_LABELS.get(key)} ${round2(old[key]).toFixed(2)} → ${next[key].toFixed(2)}`;

            changes.push(line);
            if (next[key] < round2(old[key])) lowered.push(line);
        }
    }

    for (const name of previous?.packages.keys() ?? [])
    {
        if (!packages.has(name)) changes.push(`${name}：移除（本次覆盖率里没有这个包）`);
    }

    if (lowered.length > 0 && !allowLower)
    {
        console.error(`\n❌ 拒绝下调地板：${lowered.length} 项比原地板低（\`--update\` 默认只升不降）：`);
        lowered.forEach((line) => console.error(`  · ${line}`));
        console.error('\n  「地板」的语义是**不许下降**。确实要接受这次下跌，请让维护者显式确认：');
        console.error('    node scripts/coverage-by-package-floors.mjs --update --reason "..." --allow-lower');
        console.error('  （这样下调会在 PR diff 里同时体现为 `--allow-lower` 与 history 里的理由，评审看得见）');
        process.exit(1);
    }

    if (changes.length === 0)
    {
        console.log('ℹ 地板无变化（当前实测与基线一致），未改写文件。');
        return false;
    }

    const baseline = {
        note: '按包覆盖率地板（issue #594）：每个包四项指标的实测值；任一项低于「地板 − 隐含容差」即失败。'
            + '不要手改——用 `node scripts/coverage-by-package-floors.mjs --update --reason "..."`（维护流程见 docs/CI.md §1.3）。',
        packages: Object.fromEntries([...packages.entries()].sort(([a], [b]) => a.localeCompare(b))),
        history: [
            {
                at: new Date().toISOString(),
                reason,
                changes,
            },
            ...(previous?.history ?? []),
        ].slice(0, HISTORY_LIMIT),
    };

    writeFileSync(BASELINE, `${JSON.stringify(baseline, null, 4)}\n`, 'utf8');

    console.log(`✅ 按包地板已更新：${packages.size} 个包，${changes.length} 项变化（scripts/coverage-floors-baseline.json）`);
    console.log(`   理由：${reason}`);
    if (sourceCount > 1) console.log(`   地板 = ${sourceCount} 份测量的逐指标**最低值**（跨环境不误报）`);
    changes.forEach((line) => console.log(`  · ${line}`));

    if (lowered.length > 0)
    {
        console.log(`\n⚠ 本次**下调**了 ${lowered.length} 项（已由 --allow-lower 显式确认，评审请核对是否确实可接受）：`);
        lowered.forEach((line) => console.log(`  · ${line}`));
    }

    return true;
}

// ---------- 入口 ----------

const args = process.argv.slice(2);

if (args.includes('--help') || args.includes('-h')) usage(0);

const wantsUpdate = args.includes('--update');
const wantsList = args.includes('--list');

// `--summary` 指到另一份 coverage-summary.json（默认仓库里的 `coverage/coverage-summary.json`），
// 可以**重复**：用途一是用 CI 的 coverage artifact 建基线（CI 是本门禁真正要跑的环境），
// 二是把「CI + 本机」多次测量逐指标取最低值当地板。
const summaryOptions = optionValues(args, '--summary');
const summaryFiles = summaryOptions.length === 0 ? [SUMMARY] : summaryOptions.map((one) => join(ROOT, one));

if (!wantsUpdate && summaryFiles.length > 1)
{
    console.error('❌ 只有 --update 能合并多份 --summary（逐指标取最低值）；比对 / --list 只接受一份');
    process.exit(1);
}

if (wantsUpdate && wantsList)
{
    console.error('❌ --update 与 --list 不能同时用（一个会改文件、一个只读）');
    usage(1);
}

if (wantsList)
{
    const { rows } = readMeasurements(summaryFiles[0]);

    list(rows, readBaseline(false));

    process.exit(0);
}

if (wantsUpdate)
{
    const reason = (optionValue(args, '--reason') ?? '').trim();

    if (reason.length < MIN_REASON_LENGTH)
    {
        console.error(`❌ --update 必须用 --reason "..." 附上理由（至少 ${MIN_REASON_LENGTH} 个字符）`);
        console.error('   理由会写进 scripts/coverage-floors-baseline.json 的 history，评审时在 PR diff 里可见。');
        console.error('   例：--reason "补了 webgpu 用例，按新实测上调地板"');
        process.exit(1);
    }

    const collected = summaryFiles.map((one) => readMeasurements(one));
    const { rows } = mergeMeasurements(collected);

    update(rows, readBaseline(true), reason, args.includes('--allow-lower'), summaryFiles.length);

    process.exit(0);
}

const measured = readMeasurements(summaryFiles[0]);

check(measured.rows, readBaseline(false), measured);
