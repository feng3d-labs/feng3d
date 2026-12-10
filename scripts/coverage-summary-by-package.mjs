/**
 * 把 `coverage/coverage-summary.json` 按 `packages/<包>` 聚合（issue #367 引入，issue #594 抽出共用）。
 *
 * 为什么需要它：`vitest.config.ts` 的 `json-summary` reporter 产出的 key 是**绝对路径**
 * （Windows 上是 `C:\...\packages\addons\src\index.ts`），必须先归一化分隔符再按包聚合；
 * 而且**不能**用「各文件百分比的算术平均」——那会让只有 1 个文件的小包与 130 个文件的大包同权，
 * 正确算法是按 `covered / total` **加权**（本模块做的是这件事）。
 *
 * 唯一消费者原本是 `scripts/coverage-by-package.mjs`（文档一致性门禁，issue #369）；
 * issue #594 的按包地板门禁（`scripts/coverage-by-package-floors.mjs`）需要**同一份数字**，
 * 于是把聚合抽到这里——两条门禁读数一旦分叉，「文档一致性」与「地板」就会各说各话。
 *
 * ⚠️ 这一层只做**聚合**，不做任何判定：`--check`（与文档表比对）与 `--floors`（与地板比对）
 * 的判据各自留在自己的脚本里，避免读数字的口径与判数字的口径绑在一起。
 */
import { readFileSync } from 'node:fs';

/** 本模块汇总的四个指标（顺序与 `coverage-summary.json` 的字段名一致） */
export const COVERAGE_METRICS = ['statements', 'branches', 'functions', 'lines'];

/**
 * 读取 `coverage-summary.json` 并按 `packages/<包名>/` 聚合。
 *
 * @param summaryFile `coverage-summary.json` 的绝对路径
 * @returns {{
 *   rows: { name: string, files: number, coveredFiles: number, statements: number, branches: number,
 *           functions: number, lines: number, linesTotal: number }[],
 *   total: Record<string, { pct: number, covered: number, total: number }>,
 *   jsonEntries: number,
 * }}
 *        `rows` 按行覆盖率降序（与 §1.3 原表的「分档」意图一致：一眼看出谁高谁低）；
 *        `total` 是 json 自带的全局四指标；`jsonEntries` 是非 `total` 条目的文件数。
 * @throws 读不到 / 解析不了时抛错（调用方负责转成人话，不要静默当成 0 个包）
 */
export function collectCoverageByPackage(summaryFile)
{
    let json;
    try
    {
        json = JSON.parse(readFileSync(summaryFile, 'utf8'));
    }
    catch
    {
        throw new Error(`读不到 ${summaryFile}，请先跑 \`npm run test:coverage\``);
    }

    const byPackage = new Map();

    for (const [path, metrics] of Object.entries(json))
    {
        if (path === 'total') continue;

        // key 是绝对路径且用平台分隔符（Windows 上是反斜杠），先归一化
        const normalized = path.replace(/\\/g, '/');
        const matched = normalized.match(/\/packages\/([^/]+)\//);

        if (!matched) continue;

        const name = matched[1];
        const entry = byPackage.get(name) ?? {
            statements: [0, 0], branches: [0, 0], functions: [0, 0], lines: [0, 0],
            files: 0, coveredFiles: 0,
        };

        // 「文件覆盖」这一列是本模块自己对每个条的判断：该文件有任何一行被命中即算"有覆盖"。
        // 加它的原因（issue #371）：只看百分比分不出"0.1% 因为整包只测了 1 个文件"和
        // "0.1% 因为测试被 exclude 了"——前者要补测试，后者是配置 bug，应对完全不同。
        //
        // ✅ **issue #667 之后这一列已可信**：此前它**高估**覆盖文件数——只被其它模块间接
        // `import`、自身一行都没执行的模块会被 v8 provider 整份算成 100%（`lines.covered > 0`
        // 必然为真），实测 `webgpu` 的 `58/132` 里有 9 个是虚高文件。issue #667 修掉了根因
        // （内置 v8 provider 跨 worker 合并 V8 coverage 时丢函数条目，见
        // `scripts/vitest-v8-coverage-provider.mjs`），那些文件现在按真实覆盖参与判断。
        //
        // 函数级失真（含修复后残留的「函数计数被夸大、语句真实」文件，见 issue #693）由
        // `scripts/check-coverage-inflation.mjs`（随 `test:coverage` 进 CI）独立守住。
        entry.files += 1;
        if (metrics.lines.covered > 0) entry.coveredFiles += 1;

        for (const key of COVERAGE_METRICS)
        {
            entry[key][0] += metrics[key].covered;
            entry[key][1] += metrics[key].total;
        }

        byPackage.set(name, entry);
    }

    const rows = [];
    for (const [name, entry] of byPackage)
    {
        const pct = (pair) => (pair[1] === 0 ? 0 : (pair[0] * 100) / pair[1]);
        rows.push({
            name,
            files: entry.files,
            coveredFiles: entry.coveredFiles,
            statements: pct(entry.statements),
            branches: pct(entry.branches),
            functions: pct(entry.functions),
            lines: pct(entry.lines),
            linesTotal: entry.lines[1],
        });
    }

    rows.sort((a, b) => b.lines - a.lines);

    return { rows, total: json.total, jsonEntries: Object.keys(json).filter((k) => k !== 'total').length };
}
