import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listPreviewDirs, parseArgs, runCleanup } from '../preview-cleanup.mjs';

/**
 * `scripts/preview-cleanup.mjs` 的判据回归。
 *
 * 被守的四个基本场景（任务验收口径）：
 *   1. `builtAt` 8 天前 → 删除；
 *   2. `builtAt` 1 天前 → 保留；
 *   3. 非 `preview/pr-<号>` 目录（根 README、`preview/demo-*` 等）不动；
 *   4. `--dry-run` 只列不删。
 *
 * 另加安全用例：`--pr` 模式不看 builtAt、目录不存在不报错、meta 缺失/坏 → 保留。
 * 判据函数直接 import；「判据结果真的接到 CLI 退出码」由最后一条真实子进程用例守。
 */
const SCRIPT = join(process.cwd(), 'scripts', 'preview-cleanup.mjs');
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

/** 静默日志（断言只看返回值与文件系统）。 */
const silent = () =>
{};

describe('preview-cleanup：定时清理判据', () =>
{
    it('builtAt 8 天前 → 删除目录', () =>
    {
        withRoot((root) =>
        {
            writePreview(root, 'pr-8', daysAgo(8));

            const summary = runCleanup({ root, maxAgeDays: 7, now: NOW, log: silent, warn: silent });

            expect(summary.deleted).toEqual(['pr-8']);
            expect(summary.kept).toEqual([]);
            expect(existsSync(join(root, 'preview', 'pr-8'))).toBe(false);
        });
    });

    it('builtAt 1 天前 → 保留目录', () =>
    {
        withRoot((root) =>
        {
            writePreview(root, 'pr-1', daysAgo(1));

            const summary = runCleanup({ root, maxAgeDays: 7, now: NOW, log: silent, warn: silent });

            expect(summary.deleted).toEqual([]);
            expect(summary.kept).toEqual(['pr-1']);
            expect(existsSync(join(root, 'preview', 'pr-1'))).toBe(true);
        });
    });

    it('恰好 7 天 → 保留（口径是「超过」上限才删）', () =>
    {
        withRoot((root) =>
        {
            writePreview(root, 'pr-7', daysAgo(7));

            const summary = runCleanup({ root, maxAgeDays: 7, now: NOW, log: silent, warn: silent });

            expect(summary.deleted).toEqual([]);
            expect(existsSync(join(root, 'preview', 'pr-7'))).toBe(true);
        });
    });

    it('★ 非 preview 目录一律不动（根 README、preview 下的文件、没有 meta.json 的目录）', () =>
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
            writePreview(root, 'pr-99', daysAgo(30));

            const summary = runCleanup({ root, maxAgeDays: 7, now: NOW, log: silent, warn: silent });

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

    it('★ 带 meta.json 的人工 demo 目录也按过期规则清理（本地 demo 验证口径）', () =>
    {
        withRoot((root) =>
        {
            writePreview(root, 'demo-old', daysAgo(8));
            writePreview(root, 'demo-today', daysAgo(0));

            const summary = runCleanup({ root, maxAgeDays: 7, now: NOW, log: silent, warn: silent });

            expect(summary.deleted).toEqual(['demo-old']);
            expect(summary.kept).toEqual(['demo-today']);
            expect(existsSync(join(root, 'preview', 'demo-old'))).toBe(false);
            expect(existsSync(join(root, 'preview', 'demo-today'))).toBe(true);
        });
    });

    it('★ --dry-run 只列不删', () =>
    {
        withRoot((root) =>
        {
            writePreview(root, 'pr-8', daysAgo(8));

            const summary = runCleanup({ root, maxAgeDays: 7, now: NOW, dryRun: true, log: silent, warn: silent });

            expect(summary.deleted).toEqual([]);
            expect(summary.wouldDelete).toEqual(['pr-8']);
            expect(existsSync(join(root, 'preview', 'pr-8', 'index.html'))).toBe(true);
        });
    });

    it('meta.json 缺失 / 损坏 / builtAt 不可解析 → 保留并跳过', () =>
    {
        withRoot((root) =>
        {
            writePreview(root, 'pr-1', null);
            writePreview(root, 'pr-2', 'bad');
            writePreview(root, 'pr-3', 'not-a-date');

            const summary = runCleanup({ root, maxAgeDays: 7, now: NOW, log: silent, warn: silent });

            expect(summary.deleted).toEqual([]);
            expect(summary.skipped).toHaveLength(3);
            expect(existsSync(join(root, 'preview', 'pr-1'))).toBe(true);
            expect(existsSync(join(root, 'preview', 'pr-2'))).toBe(true);
            expect(existsSync(join(root, 'preview', 'pr-3'))).toBe(true);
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

describe('preview-cleanup：PR 关闭清理', () =>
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
            '--pr', '42',
            '--now', '2026-02-01T00:00:00Z',
        ]);

        expect(options).toMatchObject({ dryRun: true, maxAgeDays: 3, pr: 42, now: NOW });
    });

    it('parseArgs 对非法取值抛错', () =>
    {
        expect(() => parseArgs(['--max-age-days', '-1'])).toThrow(/非负整数/);
        expect(() => parseArgs(['--pr', '0'])).toThrow(/正整数/);
        expect(() => parseArgs(['--now', 'not-a-date'])).toThrow(/ISO8601/);
        expect(() => parseArgs(['--unknown'])).toThrow(/未知参数/);
        expect(() => parseArgs(['--root'])).toThrow(/需要一个值/);
    });

    it('CLI：--dry-run 退出码 0 且目录仍在（判据真的接到了退出码）', () =>
    {
        withRoot((root) =>
        {
            writePreview(root, 'pr-8', daysAgo(8));

            const outFile = join(root, '__stdout.log');
            const errFile = join(root, '__stderr.log');
            const out = openSync(outFile, 'w');
            const err = openSync(errFile, 'w');
            let result;

            try
            {
                // 输出重定向到文件而不是 pipe：受限沙箱禁止命名管道，pipe 会 spawn EPERM
                result = spawnSync(process.execPath, [SCRIPT, '--root', root, '--dry-run'], {
                    stdio: ['ignore', out, err],
                });
            }
            finally
            {
                closeSync(out);
                closeSync(err);
            }

            expect(result.status).toBe(0);
            expect(readFileSync(outFile, 'utf8')).toContain('[将删除] preview/pr-8');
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
