import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listPreviewDirs, parseArgs, readPrStatuses, runCleanup } from '../preview-cleanup.mjs';

/**
 * `scripts/preview-cleanup.mjs` 的判据回归。
 *
 * 被守的基本场景（任务验收口径）：
 *   1. 已合并 / 已关闭 PR 超过保留期 → 删除；
 *   2. 未超期的已合并 PR、开放 PR → 保留；
 *   3. 非 `preview/pr-<号>` 目录（根 README、`preview/demo-*` 等）不自动删；
 *   4. `--dry-run` 只列不删，并输出删除理由；
 *   5. `--pr` 按验收完成后的手动指令立即删除。
 *
 * 另加安全用例：`--pr` 模式不看 builtAt、目录不存在不报错、meta 缺失/坏 → 保留。
 * 判据函数直接 import；「判据结果真的接到 CLI 退出码」由最后一条真实子进程用例守。
 */
const SCRIPT = join(process.cwd(), 'scripts', 'preview-cleanup.mjs');
const WORKFLOW = join(process.cwd(), '.github', 'workflows', 'pr-preview-cleanup.yml');
const NOW = Date.parse('2026-02-01T00:00:00Z');
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** 造一个临时 gh-pages 检出目录，测试结束必删。 */
function withRoot(fn: (root: string) => void)
{
    const root = mkdtempSync(join(tmpdir(), 'feng3d-preview-cleanup-'));

    try
    {
        fn(root);
    }
    finally
    {
        rmSync(root, { recursive: true, force: true });
    }
}

/**
 * 写一个预览目录。
 *
 * @param root 临时 gh-pages 根
 * @param name 目录名（如 `pr-8`）
 * @param builtAt meta.json 的 builtAt；传 `null` 表示不写 meta.json，传 `'bad'` 表示写坏 JSON
 */
function writePreview(root: string, name: string, builtAt: string | null)
{
    const dir = join(root, 'preview', name);

    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'index.html'), '<!DOCTYPE html>', 'utf8');

    if (builtAt === null)
    {
        return;
    }

    const content = builtAt === 'bad' ? '{ not json' : JSON.stringify({ pr: Number(name.slice(3)), builtAt });

    writeFileSync(join(dir, 'meta.json'), content, 'utf8');
}

/** 相对 {@link NOW} 的 ISO 时间。 */
function daysAgo(days: number)
{
    return new Date(NOW - days * MS_PER_DAY).toISOString();
}

/** 写 workflow 采集的 PR 状态文件。 */
function writeStatuses(root: string, statuses: Record<string, string>, name = 'pr-statuses.json')
{
    const file = join(root, name);

    writeFileSync(file, JSON.stringify(statuses), 'utf8');

    return file;
}

/** 测试里直接注入的 PR 状态表。 */
function statusMap(entries: [number, 'open' | 'closed' | 'merged' | 'unknown'][])
{
    return new Map(entries);
}

/** 静默日志（断言只看返回值与文件系统）。 */
const silent = () =>
{};

describe('preview-cleanup：定时清理判据', () =>
{
    it('已合并 PR 超过 30 天 → 删除目录', () =>
    {
        withRoot((root) =>
        {
            writePreview(root, 'pr-8', daysAgo(31));

            const summary = runCleanup({
                root,
                maxAgeDays: 30,
                now: NOW,
                prStatuses: statusMap([[8, 'merged']]),
                log: silent,
                warn: silent,
            });

            expect(summary.deleted).toEqual(['pr-8']);
            expect(summary.kept).toEqual([]);
            expect(existsSync(join(root, 'preview', 'pr-8'))).toBe(false);
        });
    });

    it('已合并 PR 未超过 30 天 → 保留目录', () =>
    {
        withRoot((root) =>
        {
            writePreview(root, 'pr-1', daysAgo(1));

            const summary = runCleanup({
                root,
                maxAgeDays: 30,
                now: NOW,
                prStatuses: statusMap([[1, 'merged']]),
                log: silent,
                warn: silent,
            });

            expect(summary.deleted).toEqual([]);
            expect(summary.kept).toEqual(['pr-1']);
            expect(existsSync(join(root, 'preview', 'pr-1'))).toBe(true);
        });
    });

    it('★ 开放 PR 即使很久未更新也不自动删除', () =>
    {
        withRoot((root) =>
        {
            writePreview(root, 'pr-7', daysAgo(365));

            const summary = runCleanup({
                root,
                maxAgeDays: 30,
                now: NOW,
                prStatuses: statusMap([[7, 'open']]),
                log: silent,
                warn: silent,
            });

            expect(summary.deleted).toEqual([]);
            expect(summary.kept).toEqual(['pr-7']);
            expect(existsSync(join(root, 'preview', 'pr-7'))).toBe(true);
        });
    });

    it('已关闭但未合并的 PR 超过 30 天 → 删除目录', () =>
    {
        withRoot((root) =>
        {
            writePreview(root, 'pr-9', daysAgo(31));

            const summary = runCleanup({
                root,
                maxAgeDays: 30,
                now: NOW,
                prStatuses: statusMap([[9, 'closed']]),
                log: silent,
                warn: silent,
            });

            expect(summary.deleted).toEqual(['pr-9']);
            expect(existsSync(join(root, 'preview', 'pr-9'))).toBe(false);
        });
    });

    it('恰好 30 天 → 保留（口径是「超过」保留期才删）', () =>
    {
        withRoot((root) =>
        {
            writePreview(root, 'pr-30', daysAgo(30));

            const summary = runCleanup({
                root,
                maxAgeDays: 30,
                now: NOW,
                prStatuses: statusMap([[30, 'merged']]),
                log: silent,
                warn: silent,
            });

            expect(summary.deleted).toEqual([]);
            expect(existsSync(join(root, 'preview', 'pr-30'))).toBe(true);
        });
    });

    it('★ 非 preview 目录一律不自动删（根 README、preview 下的文件、没有 meta.json 的目录）', () =>
    {
        withRoot((root) =>
        {
            // 根目录的站点文件
            writeFileSync(join(root, 'README.md'), '# previews', 'utf8');
            writeFileSync(join(root, 'index.html'), '<!DOCTYPE html>', 'utf8');
            // preview 下没有 meta.json 的人工目录（无法判断年龄，必须保留）
            writePreview(root, 'demo-old', null);
            // preview 下的普通文件
            writeFileSync(join(root, 'preview', 'README.md'), 'preview 说明', 'utf8');
            // 正常的过期 PR 目录：证明这次运行确实做了删除，排除「什么都没扫到」的假绿
            writePreview(root, 'pr-99', daysAgo(31));

            const summary = runCleanup({
                root,
                maxAgeDays: 30,
                now: NOW,
                prStatuses: statusMap([[99, 'merged']]),
                log: silent,
                warn: silent,
            });

            expect(summary.deleted).toEqual(['pr-99']);
            expect(existsSync(join(root, 'README.md'))).toBe(true);
            expect(existsSync(join(root, 'index.html'))).toBe(true);
            expect(existsSync(join(root, 'preview', 'demo-old', 'index.html'))).toBe(true);
            expect(existsSync(join(root, 'preview', 'README.md'))).toBe(true);
            expect(summary.skipped.map((item) => item.name)).toEqual(
                expect.arrayContaining(['demo-old', 'README.md']),
            );
        });
    });

    it('★ 带 meta.json 的人工 demo 目录也不参与自动清理', () =>
    {
        withRoot((root) =>
        {
            writePreview(root, 'demo-old', daysAgo(365));
            writePreview(root, 'demo-today', daysAgo(0));

            const summary = runCleanup({ root, maxAgeDays: 30, now: NOW, log: silent, warn: silent });

            expect(summary.deleted).toEqual([]);
            expect(summary.kept).toEqual([]);
            expect(existsSync(join(root, 'preview', 'demo-old'))).toBe(true);
            expect(existsSync(join(root, 'preview', 'demo-today'))).toBe(true);
        });
    });

    it('★ --dry-run 只列不删，并输出删除理由', () =>
    {
        withRoot((root) =>
        {
            writePreview(root, 'pr-8', daysAgo(31));
            const lines: string[] = [];

            const summary = runCleanup({
                root,
                maxAgeDays: 30,
                now: NOW,
                dryRun: true,
                prStatuses: statusMap([[8, 'merged']]),
                log: (...args) => lines.push(args.join(' ')),
                warn: silent,
            });

            expect(summary.deleted).toEqual([]);
            expect(summary.wouldDelete).toEqual(['pr-8']);
            expect(existsSync(join(root, 'preview', 'pr-8', 'index.html'))).toBe(true);
            expect(lines).toContain(
                '[将删除] preview/pr-8：已合并 PR，31.0 天前构建，超过 30 天保留期（dry-run，未实际删除）',
            );
        });
    });

    it('meta.json 缺失 / 损坏 / builtAt 不可解析 → 保留并跳过', () =>
    {
        withRoot((root) =>
        {
            writePreview(root, 'pr-1', null);
            writePreview(root, 'pr-2', 'bad');
            writePreview(root, 'pr-3', 'not-a-date');

            const summary = runCleanup({
                root,
                maxAgeDays: 30,
                now: NOW,
                prStatuses: statusMap([[1, 'merged'], [2, 'merged'], [3, 'merged']]),
                log: silent,
                warn: silent,
            });

            expect(summary.deleted).toEqual([]);
            expect(summary.skipped).toHaveLength(3);
            expect(existsSync(join(root, 'preview', 'pr-1'))).toBe(true);
            expect(existsSync(join(root, 'preview', 'pr-2'))).toBe(true);
            expect(existsSync(join(root, 'preview', 'pr-3'))).toBe(true);
        });
    });

    it('PR 状态未知 → 安全保留并告警', () =>
    {
        withRoot((root) =>
        {
            writePreview(root, 'pr-5', daysAgo(365));
            const warnings: string[] = [];

            const summary = runCleanup({
                root,
                maxAgeDays: 30,
                now: NOW,
                prStatuses: statusMap([[5, 'unknown']]),
                log: silent,
                warn: (...args) => warnings.push(args.join(' ')),
            });

            expect(summary.deleted).toEqual([]);
            expect(summary.skipped).toEqual([{ name: 'pr-5', reason: 'PR 状态未知' }]);
            expect(warnings.join('\n')).toContain('无法确认 PR 状态，保留不动');
            expect(existsSync(join(root, 'preview', 'pr-5'))).toBe(true);
        });
    });

    it('没有 preview/ 目录 → 不报错，返回空结果', () =>
    {
        withRoot((root) =>
        {
            const summary = runCleanup({ root, now: NOW, log: silent, warn: silent });

            expect(summary).toEqual({
                deleted: [],
                wouldDelete: [],
                kept: [],
                skipped: [],
                errors: [],
            });
        });
    });

    it('--root 不存在 → 抛错（CI 上配置写错要立刻暴露，而不是静默 0 个）', () =>
    {
        expect(() => runCleanup({ root: join(tmpdir(), 'feng3d-does-not-exist-xyz'), log: silent, warn: silent }))
            .toThrow(/--root 指向的目录不存在/);
    });
});

describe('preview-cleanup：验收后手动清理', () =>
{
    it('--pr 模式精确删除该 PR 目录（即使 builtAt 很新）', () =>
    {
        withRoot((root) =>
        {
            writePreview(root, 'pr-42', daysAgo(0));
            writePreview(root, 'pr-43', daysAgo(0));

            const summary = runCleanup({ root, pr: 42, now: NOW, log: silent, warn: silent });

            expect(summary.deleted).toEqual(['pr-42']);
            expect(existsSync(join(root, 'preview', 'pr-42'))).toBe(false);
            expect(existsSync(join(root, 'preview', 'pr-43'))).toBe(true);
        });
    });

    it('--pr 模式目录不存在 → 跳过，不抛错', () =>
    {
        withRoot((root) =>
        {
            const summary = runCleanup({ root, pr: 404, now: NOW, log: silent, warn: silent });

            expect(summary.deleted).toEqual([]);
            expect(summary.skipped.map((item) => item.name)).toEqual(['pr-404']);
        });
    });

    it('兼容按需触发的最小预览目录（新版 meta.json 含 targets，只构建了 webgpu 子站）', () =>
    {
        withRoot((root) =>
        {
            const dir = join(root, 'preview', 'pr-1069');

            mkdirSync(join(dir, 'webgpu', 'src', 'webgpu', 'virtualMeshCapabilitySpike'), { recursive: true });
            writeFileSync(join(dir, 'index.html'), '<!DOCTYPE html>', 'utf8');
            writeFileSync(
                join(dir, 'meta.json'),
                JSON.stringify({
                    pr: 1069,
                    sha: 'abc',
                    builtAt: daysAgo(31),
                    apps: ['webgpu'],
                    targets: [{ app: 'webgpu', entry: 'src/webgpu/virtualMeshCapabilitySpike/index.html' }],
                }),
                'utf8',
            );

            const summary = runCleanup({
                root,
                maxAgeDays: 30,
                now: NOW,
                prStatuses: statusMap([[1069, 'merged']]),
                log: silent,
                warn: silent,
            });

            expect(summary.deleted).toEqual(['pr-1069']);
            expect(existsSync(dir)).toBe(false);
        });
    });
});

describe('preview-cleanup：目录扫描与参数解析', () =>
{
    it('listPreviewDirs 收全部真实目录（pr-<号> 在前按号排），文件进 others', () =>
    {
        withRoot((root) =>
        {
            writePreview(root, 'pr-10', daysAgo(1));
            writePreview(root, 'pr-2', daysAgo(1));
            writePreview(root, 'demo-old', daysAgo(1));
            writeFileSync(join(root, 'preview', 'pr-x'), '', 'utf8');

            const { dirs, others } = listPreviewDirs(root);

            expect(dirs.map((item) => item.name)).toEqual(['pr-2', 'pr-10', 'demo-old']);
            expect(others).toEqual(['pr-x']);
        });
    });

    it('parseArgs 解析全部选项', () =>
    {
        const options = parseArgs([
            '--root', '.',
            '--dry-run',
            '--max-age-days', '3',
            '--status-file', 'pr-statuses.json',
            '--pr', '42',
            '--now', '2026-02-01T00:00:00Z',
        ]);

        expect(options).toMatchObject({
            dryRun: true,
            maxAgeDays: 3,
            statusFile: join(process.cwd(), 'pr-statuses.json'),
            pr: 42,
            now: NOW,
        });
    });

    it('parseArgs 对非法取值抛错', () =>
    {
        expect(() => parseArgs(['--max-age-days', '-1'])).toThrow(/非负整数/);
        expect(() => parseArgs(['--status-file'])).toThrow(/需要一个值/);
        expect(() => parseArgs(['--pr', '0'])).toThrow(/正整数/);
        expect(() => parseArgs(['--now', 'not-a-date'])).toThrow(/ISO8601/);
        expect(() => parseArgs(['--unknown'])).toThrow(/未知参数/);
        expect(() => parseArgs(['--root'])).toThrow(/需要一个值/);
    });

    it('readPrStatuses 只接受明确且合法的 PR 状态', () =>
    {
        withRoot((root) =>
        {
            const valid = writeStatuses(root, { 42: 'merged', 43: 'open', 44: 'closed' });

            expect([...readPrStatuses(valid)]).toEqual([
                [42, 'merged'],
                [43, 'open'],
                [44, 'closed'],
            ]);

            const invalidPr = writeStatuses(root, { 'pr-42': 'merged' }, 'invalid-pr.json');
            const invalidState = writeStatuses(root, { 42: 'approved' }, 'invalid-state.json');

            expect(() => readPrStatuses(invalidPr)).toThrow(/PR 号/);
            expect(() => readPrStatuses(invalidState)).toThrow(/状态非法/);
            expect(() => readPrStatuses(join(root, 'missing.json'))).toThrow(/读取失败/);
        });
    });

    it('CLI：--dry-run + status-file 退出码 0，列出理由且目录仍在', () =>
    {
        withRoot((root) =>
        {
            writePreview(root, 'pr-8', daysAgo(31));
            const statusFile = writeStatuses(root, { 8: 'merged' });

            const outFile = join(root, '__stdout.log');
            const errFile = join(root, '__stderr.log');
            const out = openSync(outFile, 'w');
            const err = openSync(errFile, 'w');
            let result;

            try
            {
                // 输出重定向到文件而不是 pipe：受限沙箱禁止命名管道，pipe 会 spawn EPERM
                result = spawnSync(
                    process.execPath,
                    [
                        SCRIPT,
                        '--root',
                        root,
                        '--status-file',
                        statusFile,
                        '--dry-run',
                        '--now',
                        '2026-02-01T00:00:00Z',
                    ],
                    {
                        stdio: ['ignore', out, err],
                    },
                );
            }
            finally
            {
                closeSync(out);
                closeSync(err);
            }

            expect(result.status).toBe(0);
            expect(readFileSync(outFile, 'utf8')).toContain('[将删除] preview/pr-8');
            expect(readFileSync(outFile, 'utf8')).toContain('已合并 PR，31.0 天前构建，超过 30 天保留期');
            expect(existsSync(join(root, 'preview', 'pr-8'))).toBe(true);
        });
    });

    it('CLI：--root 不存在时退出码 1', () =>
    {
        const outFile = join(tmpdir(), `feng3d-preview-cli-${process.pid}.log`);
        const out = openSync(outFile, 'w');
        let result;

        try
        {
            result = spawnSync(process.execPath, [SCRIPT, '--root', join(tmpdir(), 'feng3d-missing-root-xyz')], {
                stdio: ['ignore', out, out],
            });
        }
        finally
        {
            closeSync(out);
        }

        try
        {
            expect(result.status).toBe(1);
            expect(readFileSync(outFile, 'utf8')).toContain('--root 指向的目录不存在');
        }
        finally
        {
            rmSync(outFile, { force: true });
        }
    });

    it('脚本文件存在且可被 node 解析（防路径写错导致 CI 静默跳过）', () =>
    {
        expect(existsSync(SCRIPT)).toBe(true);
        expect(dirname(SCRIPT)).toBe(join(process.cwd(), 'scripts'));
    });
});

describe('preview-cleanup：workflow 装配', () =>
{
    it('默认 30 天、支持仓库变量 / 单次覆盖，并接上 PR 状态或指定 PR', () =>
    {
        const workflow = readFileSync(WORKFLOW, 'utf8');

        expect(workflow).toContain('default: 30');
        expect(workflow).toContain('vars.PR_PREVIEW_RETENTION_DAYS');
        expect(workflow).toContain('pull-requests: read');
        expect(workflow).toContain('--status-file');
        expect(workflow).toContain('--pr "$target_pr"');
        expect(workflow).not.toMatch(/^ {2}pull_request:/m);
        expect(workflow).toContain('cat "$cleanup_log"');
    });
});
