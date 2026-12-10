import { spawnSync } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 按包覆盖率地板门禁 `scripts/coverage-by-package-floors.mjs` 的判据回归（issue #594）。
 *
 * 目的：**证明门禁没有空转**。用真实子进程在临时仓库里跑完整脚本，覆盖任务要求的四类行为：
 *
 * | 行为 | 用例 |
 * |---|---|
 * | 低于地板 → 红 | 掉 0.3 点（明确要红）/ 掉 0.21 点（刚越过 0.2 容差）|
 * | 等于 / 高于地板 → 绿 | 正好等于地板 / 正好等于「地板 − 容差」/ 高于地板 |
 * | `--update` | 首次生成 / 必须附理由 / 默认只升不降 / `--allow-lower` 显式下调 / history 记录 |
 * | 缺包 / 新增包 | 基线有实测无 → 红；实测有基线无 → 红 |
 *
 * 外加判据自身的空转防线：空基线、聚合漏包、读不到覆盖率产物都必须非零退出
 * （否则「判据坏了」会表现为「全绿」，与 `scripts/scan-volume.mjs` 的取向一致）。
 *
 * 子进程输出**重定向到临时文件**（而不是 `stdio: 'pipe'`）：受限沙箱禁止命名管道，
 * pipe 会直接 `spawn EPERM`，整套门禁测试都无法运行（与 `coverageInflation.spec.ts` 同法）。
 */
const REPO = process.cwd();
const SCRIPTS_DIR = join(REPO, 'scripts');

/** 门禁脚本依赖的本地模块（脚本按**自身位置**推仓库根，所以这三个必须一起复制进临时仓库） */
const GATE_MODULES = [
    'coverage-by-package-floors.mjs',
    'coverage-summary-by-package.mjs',
    'scan-volume.mjs',
];

const BASELINE = 'scripts/coverage-floors-baseline.json';
const SUMMARY = 'coverage/coverage-summary.json';

/** 四个指标的 `[covered, total]` */
type MetricPair = [number, number];

/** 一个包的四个指标 */
interface PackageMetrics
{
    statements?: MetricPair;
    branches?: MetricPair;
    functions?: MetricPair;
    lines?: MetricPair;
}

/** 地板基线文件的结构（只声明本测试用到的字段） */
interface BaselineFile
{
    note?: string;
    packages?: Record<string, Record<string, number>>;
    history?: { at?: string; reason?: string; changes?: string[] }[];
}

/**
 * 造一份 `coverage/coverage-summary.json`：每个包一个受统计文件。
 *
 * 用 `covered / total` 精确构造百分比（门禁自己按 `covered / total` 加权，不读 `pct` 字段），
 * 所以「掉 0.3 点」这类断言可以用 `[797, 1000]` 这种整数刻度精确表达，不依赖浮点巧合。
 *
 * @param packages 包名 → 四项指标的 `[covered, total]`
 * @returns JSON 文本（文件 key 用 `<ROOT>` 占位，由 {@link runGate} 替换成临时仓库根）
 */
function summaryJson(packages: Record<string, PackageMetrics>): string
{
    const json: Record<string, unknown> = {};

    for (const [name, metrics] of Object.entries(packages))
    {
        const entry: Record<string, unknown> = {};

        for (const key of ['statements', 'branches', 'functions', 'lines'] as const)
        {
            const [covered, total] = metrics[key] ?? [0, 0];

            entry[key] = { total, covered, skipped: 0, pct: total === 0 ? 0 : (covered * 100) / total };
        }

        json[`<ROOT>/packages/${name}/src/Probe.ts`] = entry;
    }

    return JSON.stringify(json);
}

/**
 * 造一份地板基线。
 *
 * @param packages 包名 → 四项地板值
 * @param history 历史记录（默认空）
 * @returns JSON 文本
 */
function baselineJson(
    packages: Record<string, Record<string, number>>,
    history: BaselineFile['history'] = [],
): string
{
    return `${JSON.stringify({ note: '测试用地板', packages, history }, null, 4)}\n`;
}

/**
 * 在临时仓库里跑真实门禁脚本。
 *
 * @param files 相对仓库根的合成文件（`<ROOT>` 会被替换成临时仓库根）
 * @param args 命令行参数
 * @returns 退出码、输出与跑完后的基线（存在时）
 */
function runGate(files: Record<string, string>, args: string[] = [])
{
    const root = mkdtempSync(join(tmpdir(), 'feng3d-coverage-floors-'));
    const outFile = join(root, '__stdout.log');
    const errFile = join(root, '__stderr.log');

    try
    {
        for (const module of GATE_MODULES)
        {
            const target = join(root, 'scripts', module);

            mkdirSync(dirname(target), { recursive: true });
            copyFileSync(join(SCRIPTS_DIR, module), target);
        }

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
            result = spawnSync(process.execPath, [join(root, 'scripts', 'coverage-by-package-floors.mjs'), ...args], {
                cwd: root,
                stdio: ['ignore', out, err],
            });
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
        // Windows 上子进程刚退出时目录句柄可能还挂着（EBUSY），重试几次再放弃
        rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
}

/** 一份「地板 80、实测 80」的干净底稿（四包，覆盖四个指标各一次失败用例） */
function cleanFiles(): Record<string, string>
{
    const metrics: PackageMetrics = {
        statements: [800, 1000],
        branches: [700, 1000],
        functions: [900, 1000],
        lines: [800, 1000],
    };

    return {
        [SUMMARY]: summaryJson({ 'pkg-a': metrics, 'pkg-b': metrics }),
        [BASELINE]: baselineJson({
            'pkg-a': { statements: 80, branches: 70, functions: 90, lines: 80 },
            'pkg-b': { statements: 80, branches: 70, functions: 90, lines: 80 },
        }),
    };
}

describe('按包地板：低于 / 等于 / 高于地板', () =>
{
    it('干净底稿（实测 = 地板）→ exit 0', () =>
    {
        const result = runGate(cleanFiles());

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('按包覆盖率不低于地板');
        expect(result.stdout).toContain('2 个包 × 4 项指标');
    }, 30000);

    it('★ 破坏性：某个包行覆盖率掉 0.3 点 → exit 1（「改坏即红」的核心判据）', () =>
    {
        const files = cleanFiles();

        files[SUMMARY] = summaryJson({
            'pkg-a': { statements: [800, 1000], branches: [700, 1000], functions: [900, 1000], lines: [797, 1000] },
            'pkg-b': { statements: [800, 1000], branches: [700, 1000], functions: [900, 1000], lines: [800, 1000] },
        });

        const result = runGate(files);

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('按包覆盖率跌破地板');
        expect(result.stderr).toContain('pkg-a：行 80.00 → 79.70');
        expect(result.stderr).toContain('跌 0.30 > 容差 0.20');
    }, 30000);

    it('★ 掉 0.21 点（刚越过 0.2 隐含容差）→ exit 1', () =>
    {
        const files = cleanFiles();

        files[SUMMARY] = summaryJson({
            'pkg-a': { statements: [800, 1000], branches: [697.9, 1000], functions: [900, 1000], lines: [800, 1000] },
            'pkg-b': { statements: [800, 1000], branches: [700, 1000], functions: [900, 1000], lines: [800, 1000] },
        });

        const result = runGate(files);

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('pkg-a：分支 70.00 → 69.79');
    }, 30000);

    it('正好等于「地板 − 容差」（跌 0.2，边界）→ exit 0（环境抖动不能误报）', () =>
    {
        const files = cleanFiles();

        files[SUMMARY] = summaryJson({
            'pkg-a': { statements: [800, 1000], branches: [698, 1000], functions: [900, 1000], lines: [800, 1000] },
            'pkg-b': { statements: [800, 1000], branches: [700, 1000], functions: [900, 1000], lines: [800, 1000] },
        });

        const result = runGate(files);

        expect(result.status).toBe(0);
    }, 30000);

    it('高于地板（覆盖率上涨）→ exit 0', () =>
    {
        const files = cleanFiles();

        files[SUMMARY] = summaryJson({
            'pkg-a': { statements: [810, 1000], branches: [710, 1000], functions: [910, 1000], lines: [810, 1000] },
            'pkg-b': { statements: [800, 1000], branches: [700, 1000], functions: [900, 1000], lines: [800, 1000] },
        });

        const result = runGate(files);

        expect(result.status).toBe(0);
    }, 30000);

    it('四个指标各自跌破都会报出来（不是只盯行覆盖率）', () =>
    {
        const files = cleanFiles();

        files[SUMMARY] = summaryJson({
            'pkg-a': { statements: [790, 1000], branches: [690, 1000], functions: [890, 1000], lines: [790, 1000] },
            'pkg-b': { statements: [800, 1000], branches: [700, 1000], functions: [900, 1000], lines: [800, 1000] },
        });

        const result = runGate(files);

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('pkg-a：语句 80.00 → 79.00');
        expect(result.stderr).toContain('pkg-a：分支 70.00 → 69.00');
        expect(result.stderr).toContain('pkg-a：函数 90.00 → 89.00');
        expect(result.stderr).toContain('pkg-a：行 80.00 → 79.00');
    }, 30000);
});

describe('按包地板：缺包 / 新增包', () =>
{
    it('★ 新增包（实测有、基线没有）→ exit 1，并提示纳入基线', () =>
    {
        const files = cleanFiles();

        files[SUMMARY] = summaryJson({
            'pkg-a': { statements: [800, 1000], branches: [700, 1000], functions: [900, 1000], lines: [800, 1000] },
            'pkg-b': { statements: [800, 1000], branches: [700, 1000], functions: [900, 1000], lines: [800, 1000] },
            'pkg-new': { statements: [500, 1000], branches: [500, 1000], functions: [500, 1000], lines: [500, 1000] },
        });

        const result = runGate(files);

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('pkg-new：本次覆盖率里**新增**了这个包');
        expect(result.stderr).toContain('--update --reason');
    }, 30000);

    it('★ 缺包（基线有、实测没有）→ exit 1（包被删/改名不能静默放过）', () =>
    {
        const files = cleanFiles();

        files[SUMMARY] = summaryJson({
            'pkg-a': { statements: [800, 1000], branches: [700, 1000], functions: [900, 1000], lines: [800, 1000] },
        });

        const result = runGate(files);

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('pkg-b：地板基线里有，本次覆盖率里**没有**');
    }, 30000);
});

describe('按包地板：--update 的语义', () =>
{
    it('★ --update 不附理由 → exit 1，且不改写基线文件', () =>
    {
        const result = runGate(cleanFiles(), ['--update']);
        const resultWithEmptyReason = runGate(cleanFiles(), ['--update', '--reason', '  ']);

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('必须用 --reason');
        expect(resultWithEmptyReason.status).toBe(1);
        // 拒绝执行时基线保持原样（不是被写了个空 history）
        expect(result.baseline?.packages?.['pkg-a']?.lines).toBe(80);
        expect(result.baseline?.history).toEqual([]);
    }, 30000);

    it('--update 上调地板：写入新值，并把理由与变化记进 history', () =>
    {
        const files = cleanFiles();

        files[SUMMARY] = summaryJson({
            'pkg-a': { statements: [800, 1000], branches: [700, 1000], functions: [900, 1000], lines: [830, 1000] },
            'pkg-b': { statements: [800, 1000], branches: [700, 1000], functions: [900, 1000], lines: [800, 1000] },
        });

        const result = runGate(files, ['--update', '--reason', '补了 pkg-a 的用例，地板按实测上调']);

        expect(result.status).toBe(0);
        expect(result.baseline?.packages?.['pkg-a']?.lines).toBe(83);
        expect(result.baseline?.history?.[0]?.reason).toContain('补了 pkg-a 的用例');
        expect(result.baseline?.history?.[0]?.changes).toContain('pkg-a.行 80.00 → 83.00');
        expect(result.stdout).toContain('按包地板已更新');
    }, 30000);

    it('★ --update 默认只升不降：下调被拒绝，基线文件保持原值', () =>
    {
        const files = cleanFiles();

        files[SUMMARY] = summaryJson({
            'pkg-a': { statements: [800, 1000], branches: [700, 1000], functions: [900, 1000], lines: [797, 1000] },
            'pkg-b': { statements: [800, 1000], branches: [700, 1000], functions: [900, 1000], lines: [800, 1000] },
        });

        const result = runGate(files, ['--update', '--reason', '这次想降低地板']);

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('拒绝下调地板');
        expect(result.stderr).toContain('pkg-a.行 80.00 → 79.70');
        expect(result.stderr).toContain('--allow-lower');
        expect(result.baseline?.packages?.['pkg-a']?.lines).toBe(80);
    }, 30000);

    it('--update --allow-lower：显式接受下调，并记录理由与下调项', () =>
    {
        const files = cleanFiles();

        files[SUMMARY] = summaryJson({
            'pkg-a': { statements: [800, 1000], branches: [700, 1000], functions: [900, 1000], lines: [797, 1000] },
            'pkg-b': { statements: [800, 1000], branches: [700, 1000], functions: [900, 1000], lines: [800, 1000] },
        });

        const result = runGate(files, ['--update', '--reason', '评审确认接受 pkg-a 的下调', '--allow-lower']);

        expect(result.status).toBe(0);
        expect(result.baseline?.packages?.['pkg-a']?.lines).toBe(79.7);
        expect(result.baseline?.history?.[0]?.reason).toContain('评审确认接受');
        expect(result.stdout).toContain('已由 --allow-lower 显式确认');
    }, 30000);

    it('--update 首次生成：没有基线文件时按实测创建（含 note / packages / history）', () =>
    {
        const files: Record<string, string> = {
            [SUMMARY]: summaryJson({
                'pkg-a': { statements: [800, 1000], branches: [700, 1000], functions: [900, 1000], lines: [800, 1000] },
            }),
        };

        const result = runGate(files, ['--update', '--reason', '初始地板：按 master 实测建立']);

        expect(result.status).toBe(0);
        expect(result.baseline?.packages?.['pkg-a']).toEqual({ statements: 80, branches: 70, functions: 90, lines: 80 });
        expect(result.baseline?.note).toContain('按包覆盖率地板');
        expect(result.baseline?.history?.[0]?.reason).toContain('初始地板');
    }, 30000);

    it('--update 无变化时不改写文件（history 不堆空记录）', () =>
    {
        const files = cleanFiles();

        files[BASELINE] = baselineJson(
            {
                'pkg-a': { statements: 80, branches: 70, functions: 90, lines: 80 },
                'pkg-b': { statements: 80, branches: 70, functions: 90, lines: 80 },
            },
            [{ at: '2026-12-10T00:00:00.000Z', reason: '上一轮', changes: ['x'] }],
        );

        const result = runGate(files, ['--update', '--reason', '再跑一次但没有变化']);

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('地板无变化');
        expect(result.baseline?.history?.length).toBe(1);
        expect(result.baseline?.history?.[0]?.reason).toBe('上一轮');
    }, 30000);

    it('--update 与 --list 互斥 → exit 1', () =>
    {
        const result = runGate(cleanFiles(), ['--update', '--list', '--reason', '互斥检查']);

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('不能同时用');
    }, 30000);
});

describe('按包地板：多份 --summary 合并（跨环境基线）', () =>
{
    it('--update 多份 --summary → 逐指标取最低值当地板', () =>
    {
        const files = cleanFiles();

        // 首次生成（没有旧基线）：否则「取最低值」低于原地板会被「只升不降」挡下，测不到合并语义
        delete files[BASELINE];

        files['tmp/summary-a.json'] = summaryJson({
            'pkg-a': { statements: [800, 1000], branches: [700, 1000], functions: [900, 1000], lines: [800, 1000] },
            'pkg-b': { statements: [810, 1000], branches: [700, 1000], functions: [900, 1000], lines: [810, 1000] },
        });
        files['tmp/summary-b.json'] = summaryJson({
            'pkg-a': { statements: [790, 1000], branches: [710, 1000], functions: [900, 1000], lines: [795, 1000] },
            'pkg-b': { statements: [800, 1000], branches: [690, 1000], functions: [900, 1000], lines: [800, 1000] },
        });

        const result = runGate(files, [
            '--update', '--reason', 'CI 与本机两份实测取最低值',
            '--summary', 'tmp/summary-a.json', '--summary', 'tmp/summary-b.json',
        ]);

        expect(result.status).toBe(0);
        // pkg-a：语句取 79、分支取 70、行取 79.5；pkg-b：语句 80、分支 69、行 80
        expect(result.baseline?.packages?.['pkg-a']).toEqual({ statements: 79, branches: 70, functions: 90, lines: 79.5 });
        expect(result.baseline?.packages?.['pkg-b']).toEqual({ statements: 80, branches: 69, functions: 90, lines: 80 });
        expect(result.stdout).toContain('2 份测量的逐指标**最低值**');
    }, 30000);

    it('★ 比对模式给多份 --summary → exit 1（合并只属于 --update）', () =>
    {
        const files = cleanFiles();

        files['tmp/summary-a.json'] = files[SUMMARY];
        files['tmp/summary-b.json'] = files[SUMMARY];

        const result = runGate(files, ['--summary', 'tmp/summary-a.json', '--summary', 'tmp/summary-b.json']);

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('只有 --update 能合并多份 --summary');
    }, 30000);

    it('★ 多份 --summary 的包集合不一致 → exit 1（缺包不能被「取最低值」吞掉）', () =>
    {
        const files = cleanFiles();

        files['tmp/summary-a.json'] = summaryJson({
            'pkg-a': { statements: [800, 1000], branches: [700, 1000], functions: [900, 1000], lines: [800, 1000] },
            'pkg-b': { statements: [800, 1000], branches: [700, 1000], functions: [900, 1000], lines: [800, 1000] },
        });
        files['tmp/summary-b.json'] = summaryJson({
            'pkg-a': { statements: [790, 1000], branches: [700, 1000], functions: [900, 1000], lines: [790, 1000] },
        });

        const result = runGate(files, [
            '--update', '--reason', '包集合不一致的合并',
            '--summary', 'tmp/summary-a.json', '--summary', 'tmp/summary-b.json',
        ]);

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('包集合不一致');
    }, 30000);
});

describe('按包地板：判据自身不能空转', () =>
{
    it('★ 基线 packages 为空 → exit 1（否则所有下跌都「通过」）', () =>
    {
        const files = cleanFiles();

        files[BASELINE] = baselineJson({});

        const result = runGate(files);

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('扫描量自证失败');
    }, 30000);

    it('★ 基线结构写坏（指标不是数字）→ exit 1', () =>
    {
        const files = cleanFiles();

        files[BASELINE] = baselineJson({
            'pkg-a': { statements: 80, branches: 70, functions: 90, lines: 'oops' } as unknown as Record<string, number>,
        });

        const result = runGate(files);

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('不是有限数字');
    }, 30000);

    it('★ 读不到 coverage-summary.json → exit 1，并提示先跑覆盖率', () =>
    {
        const files = cleanFiles();

        delete files[SUMMARY];

        const result = runGate(files);

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('请先跑');
    }, 30000);

    it('★ 聚合漏包（有文件不落在 packages/<包>/ 下）→ exit 1（不能少算一个包还绿）', () =>
    {
        const files = cleanFiles();

        const json = JSON.parse(files[SUMMARY].replaceAll('<ROOT>', 'ROOT')) as Record<string, unknown>;

        json['/somewhere/else/Orphan.ts'] = json[`ROOT/packages/pkg-a/src/Probe.ts`];
        files[SUMMARY] = JSON.stringify(json);

        const result = runGate(files);

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('按包聚合漏包');
    }, 30000);

    it('--list 打印「实测 vs 门槛」全表 → exit 0（只读，不做判定）', () =>
    {
        const result = runGate(cleanFiles(), ['--list']);

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('| 包 | 语句（门槛） |');
        expect(result.stdout).toContain('`pkg-a`');
    }, 30000);
});
