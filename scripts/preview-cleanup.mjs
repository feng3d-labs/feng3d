#!/usr/bin/env node
/**
 * PR 预览目录清理（`.github/workflows/pr-preview-cleanup.yml` 的判据实现）。
 *
 * ## 它清理什么
 *
 * 方案 A 的 PR 预览产物推在 **`feng3d-labs/feng3d-previews`** 仓库的 `gh-pages` 分支：
 * 每个同仓 PR 的产物位于 `preview/pr-<号>/`（由 `.github/workflows/pr-preview.yml` 写入）。
 * 预览站本身只增不减的话会一直堆，因此这里负责回收：
 *
 *   - **定时清理**：只删除**已合并或已关闭**、且 `meta.json.builtAt` 超过
 *     `--max-age-days`（默认 30）天的 `preview/pr-<号>/`；
 *   - **开放 PR 永不自动删**：即使超过保留期也保留，给主人充足验收时间；
 *   - **`--pr <号>` 验收后精确删除**：忽略保留期与 PR 状态，由主人验收完成后手动触发。
 *     清理工作流不挂 `pull_request: closed` 事件，避免刚合并就删。
 *
 * ## 什么算「预览目录」
 *
 * 定时模式只处理 `preview/pr-<号>/`，并且必须同时满足：workflow 采集到明确的 PR 状态、
 * 状态为 `merged` / `closed`、目录里有可解析 `meta.json.builtAt`、构建时间超过保留期。
 * 人工 demo 目录（实测 gh-pages 上有 `demo-*`）即使带 meta.json 也不自动删除。
 *
 * ## 安全边界（宁可漏删，不可错删）
 *
 * gh-pages 上不只有预览目录：根目录有 `index.html` / `README.md` / `.nojekyll`，
 * `preview/` 下也可能有人工放的文件或**没有 meta.json 的目录**。因此：
 *
 *   - 只处理 `preview/` 的**直属子目录**，`preview/` 之外的一律不动；
 *   - 定时模式下 PR 状态缺失 / 未知、`meta.json` 缺失 / JSON 损坏 / `builtAt` 解析不出
 *     → **保留**并告警；
 *   - 符号链接一律跳过（`Dirent.isDirectory()` 对链接为 false），避免顺着链接删到仓库外；
 *   - 删除前不跟随链接：`rmSync(dir, { recursive: true })` 只删目录项本身。
 *
 * ## 用法
 *
 * ```bash
 * # 本地干跑（只列不删）；对着任意 gh-pages 检出目录都能跑
 * node scripts/preview-cleanup.mjs --root <gh-pages 检出目录> --dry-run
 *
 * # 模拟定时清理（状态文件由清理 workflow 用 gh api 采集）
 * node scripts/preview-cleanup.mjs --root <目录> --status-file <status.json> --dry-run
 *
 * # 验收完成后：按目录名精确删除某个 PR 的预览（不看状态与 builtAt）
 * node scripts/preview-cleanup.mjs --root <目录> --pr 42
 * ```
 *
 * `--now <ISO8601>` 只用于测试与复算（把「现在」固定住），CI 不需要传。
 *
 * ## 退出码
 *
 * `0` 正常（含「没有可清理的目录」）；`1` 参数错误 / `--root` 不存在 / 有目录删除失败。
 */
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** 一天的毫秒数。 */
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** 默认保留天数：已合并 / 关闭 PR 的预览在验收窗口内保留 30 天。 */
export const DEFAULT_MAX_AGE_DAYS = 30;

/** 预览目录名：只认 `pr-<正整数>`，其余（README、人工演示目录等）一律不动。 */
export const PREVIEW_DIR_PATTERN = /^pr-(\d+)$/;

/** 打印帮助。 */
function printHelp()
{
    console.log(`用法：node scripts/preview-cleanup.mjs [--root <目录>] [--dry-run] [--max-age-days <天数>] [--status-file <文件>] [--pr <号>] [--now <ISO8601>]

  --root <目录>         gh-pages 检出目录（默认当前工作目录），其下应有 preview/ 子目录
  --dry-run             只列出将删除的目录，不实际删除
  --max-age-days <天数> 已合并 / 关闭 PR 的保留期（默认 ${DEFAULT_MAX_AGE_DAYS}；0 表示立即过期）
  --status-file <文件>  workflow 采集的 PR 状态 JSON（如 {"42":"merged","43":"open"}）
  --pr <号>             验收后立即删除 preview/pr-<号>/，不看 PR 状态与 builtAt
  --now <ISO8601>       把「现在」固定为指定时间（仅测试/复算用）
  -h, --help            显示本帮助

退出码：0 正常；1 参数错误 / 根目录不存在 / 删除失败。`);
}

/**
 * 解析命令行参数。
 *
 * @param {string[]} argv 不含 `node` 与脚本名的参数
 * @returns {{ root: string, maxAgeDays: number, dryRun: boolean, statusFile: string | null, pr: number | null, now: number, help: boolean }}
 * @throws {Error} 参数缺失 / 取值非法时抛出，由 {@link main} 转成退出码 1
 */
export function parseArgs(argv)
{
    const options = {
        root: process.cwd(),
        maxAgeDays: DEFAULT_MAX_AGE_DAYS,
        dryRun: false,
        statusFile: null,
        pr: null,
        now: Date.now(),
        help: false,
    };

    /** 读取 `--key value` 形式的下一个参数。 */
    const takeValue = (index, key) =>
    {
        const value = argv[index + 1];

        if (value === undefined || value.startsWith('--'))
        {
            throw new Error(`${key} 需要一个值`);
        }

        return value;
    };

    for (let i = 0; i < argv.length; i++)
    {
        const arg = argv[i];

        switch (arg)
        {
            case '--root':
                options.root = resolve(takeValue(i, '--root'));
                i++;
                break;

            case '--dry-run':
                options.dryRun = true;
                break;

            case '--max-age-days':
                {
                    const raw = takeValue(i, '--max-age-days');
                    const value = Number(raw);

                    if (!Number.isInteger(value) || value < 0)
                    {
                        throw new Error(`--max-age-days 需要非负整数，收到：${raw}`);
                    }

                    options.maxAgeDays = value;
                    i++;
                }
                break;

            case '--status-file':
                options.statusFile = resolve(takeValue(i, '--status-file'));
                i++;
                break;

            case '--pr':
                {
                    const raw = takeValue(i, '--pr');
                    const value = Number(raw);

                    if (!Number.isInteger(value) || value <= 0)
                    {
                        throw new Error(`--pr 需要正整数，收到：${raw}`);
                    }

                    options.pr = value;
                    i++;
                }
                break;

            case '--now':
                {
                    const raw = takeValue(i, '--now');
                    const value = Date.parse(raw);

                    if (!Number.isFinite(value))
                    {
                        throw new Error(`--now 需要可解析的 ISO8601 时间，收到：${raw}`);
                    }

                    options.now = value;
                    i++;
                }
                break;

            case '-h':
            case '--help':
                options.help = true;
                break;

            default:
                throw new Error(`未知参数：${arg}（--help 查看用法）`);
        }
    }

    return options;
}

/**
 * 读取 workflow 采集的 PR 状态文件。
 *
 * 文件格式为 `{ "<PR 号>": "open" | "merged" | "closed" | "unknown" }`。
 * 状态缺失时清理脚本一律保守保留，因此未知状态不需要伪造为关闭。
 *
 * @param {string} file 状态 JSON 文件
 * @returns {Map<number, 'open' | 'merged' | 'closed' | 'unknown'>} PR 号到状态的映射
 * @throws {Error} 文件无法读取 / JSON 非法 / 键或状态值非法时抛出
 */
export function readPrStatuses(file)
{
    let data;

    try
    {
        data = JSON.parse(readFileSync(file, 'utf8'));
    }
    catch (error)
    {
        throw new Error(
            `--status-file 读取失败：${file}（${error instanceof Error ? error.message : String(error)}）`,
            { cause: error },
        );
    }

    if (!data || typeof data !== 'object' || Array.isArray(data))
    {
        throw new Error('--status-file 必须是 { "<PR 号>": "open|merged|closed|unknown" } 对象');
    }

    const statuses = new Map();

    for (const [rawPr, rawState] of Object.entries(data))
    {
        const pr = Number(rawPr);

        if (!Number.isInteger(pr) || pr <= 0)
        {
            throw new Error(`--status-file 含非法 PR 号：${rawPr}`);
        }

        if (rawState !== 'open' && rawState !== 'merged' && rawState !== 'closed' && rawState !== 'unknown')
        {
            throw new Error(`--status-file 中 PR #${rawPr} 的状态非法：${String(rawState)}`);
        }

        statuses.set(pr, rawState);
    }

    return statuses;
}

/**
 * 列出 `<root>/preview/` 下的目录条目。
 *
 * 返回**所有真实目录**（定时模式再按 `meta.json` 判断是不是预览产物），
 * 文件与符号链接放进 `others` 供日志说明——定时模式不会碰它们。
 *
 * @param {string} root gh-pages 检出目录
 * @returns {{ previewRoot: string, dirs: { name: string, pr: number | null, dir: string }[], others: string[] }}
 */
export function listPreviewDirs(root)
{
    const previewRoot = join(root, 'preview');
    const result = { previewRoot, dirs: [], others: [] };

    if (!existsSync(previewRoot))
    {
        return result;
    }

    for (const entry of readdirSync(previewRoot, { withFileTypes: true }))
    {
        // 符号链接的 isDirectory() 为 false，天然被排除（不跟随链接）
        if (!entry.isDirectory())
        {
            result.others.push(entry.name);
            continue;
        }

        const matched = PREVIEW_DIR_PATTERN.exec(entry.name);

        result.dirs.push({
            name: entry.name,
            pr: matched ? Number(matched[1]) : null,
            dir: join(previewRoot, entry.name),
        });
    }

    // 排序只为日志稳定：pr-<号> 在前按号升序，其余按名字
    result.dirs.sort((a, b) =>
    {
        if (a.pr !== null && b.pr !== null) return a.pr - b.pr;
        if (a.pr !== null) return -1;
        if (b.pr !== null) return 1;

        return a.name.localeCompare(b.name);
    });

    return result;
}

/**
 * 读取预览目录里的 `meta.json`。
 *
 * @param {string} dir 预览目录
 * @returns {Record<string, unknown> | null} 解析失败 / 文件缺失 / 不是对象时为 `null`
 */
export function readMeta(dir)
{
    const file = join(dir, 'meta.json');

    if (!existsSync(file))
    {
        return null;
    }

    try
    {
        const meta = JSON.parse(readFileSync(file, 'utf8'));

        return meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : null;
    }
    catch
    {
        return null;
    }
}

/**
 * 读取预览目录的构建时间戳。
 *
 * @param {string} dir 预览目录
 * @returns {number} 毫秒时间戳；`meta.json` 缺失或 `builtAt` 不可解析时为 `NaN`
 */
export function readBuiltAt(dir)
{
    const meta = readMeta(dir);

    if (!meta || typeof meta.builtAt !== 'string')
    {
        return Number.NaN;
    }

    return Date.parse(meta.builtAt);
}

/**
 * 执行清理。
 *
 * @param {object} options 选项
 * @param {string} options.root gh-pages 检出目录
 * @param {number} [options.maxAgeDays] 过期天数，默认 {@link DEFAULT_MAX_AGE_DAYS}
 * @param {boolean} [options.dryRun] 只列不删
 * @param {number | null} [options.pr] 只删该 PR 的目录（手动 / 备用；不挂在 PR 关闭事件上）
 * @param {Map<number, 'open' | 'merged' | 'closed' | 'unknown'> | null} [options.prStatuses] 定时清理所需的 PR 状态
 * @param {number} [options.now] 注入「现在」（测试用）
 * @param {(...args: unknown[]) => void} [options.log] 普通日志
 * @param {(...args: unknown[]) => void} [options.warn] 告警日志
 * @returns {{ deleted: string[], wouldDelete: string[], kept: string[], skipped: { name: string, reason: string }[], errors: { name: string, message: string }[] }}
 * @throws {Error} `--root` 指向的目录不存在时抛出
 */
export function runCleanup({
    root,
    maxAgeDays = DEFAULT_MAX_AGE_DAYS,
    dryRun = false,
    pr = null,
    prStatuses = null,
    now = Date.now(),
    log = console.log,
    warn = console.warn,
})
{
    const rootPath = resolve(root);
    const summary = { deleted: [], wouldDelete: [], kept: [], skipped: [], errors: [] };

    if (!existsSync(rootPath))
    {
        throw new Error(`--root 指向的目录不存在：${rootPath}`);
    }

    /**
     * 删除（或干跑时只记录）一个预览目录。
     *
     * @param {string} name 目录名（如 `pr-42`）
     * @param {string} dir 绝对路径
     * @param {string} reason 删除理由（写进日志）
     */
    const remove = (name, dir, reason) =>
    {
        if (dryRun)
        {
            log(`[将删除] preview/${name}：${reason}（dry-run，未实际删除）`);
            summary.wouldDelete.push(name);

            return;
        }

        try
        {
            rmSync(dir, { recursive: true, force: true });
            log(`[删除] preview/${name}：${reason}`);
            summary.deleted.push(name);
        }
        catch (error)
        {
            warn(`[失败] preview/${name}：${error instanceof Error ? error.message : String(error)}`);
            summary.errors.push({ name, message: error instanceof Error ? error.message : String(error) });
        }
    };

    const { previewRoot, dirs, others } = listPreviewDirs(rootPath);

    if (pr !== null)
    {
        const name = `pr-${pr}`;
        const dir = join(previewRoot, name);
        const exists = existsSync(dir) && lstatSync(dir).isDirectory() && !lstatSync(dir).isSymbolicLink();

        if (!exists)
        {
            log(`[跳过] preview/${name}：目录不存在（可能从未发布或已清理）`);
            summary.skipped.push({ name, reason: '目录不存在' });
        }
        else
        {
            remove(name, dir, `验收后手动清理 PR #${pr} 的预览（忽略保留期）`);
        }
    }
    else
    {
        if (!existsSync(previewRoot))
        {
            log(`没有 preview/ 目录（${previewRoot}），没有可清理的预览。`);
        }

        for (const item of dirs)
        {
            if (item.pr === null)
            {
                log(`[跳过] preview/${item.name}：不是 pr-<号> 目录，不参与自动清理`);
                summary.skipped.push({ name: item.name, reason: '不是 pr-<号> 目录' });

                continue;
            }

            const prState = prStatuses?.get(item.pr) ?? 'unknown';

            if (prState === 'open')
            {
                log(`[保留] preview/${item.name}：开放 PR，不自动清理`);
                summary.kept.push(item.name);

                continue;
            }

            if (prState === 'unknown')
            {
                warn(`[跳过] preview/${item.name}：无法确认 PR 状态，保留不动`);
                summary.skipped.push({ name: item.name, reason: 'PR 状态未知' });

                continue;
            }

            const builtAt = readBuiltAt(item.dir);

            if (!Number.isFinite(builtAt))
            {
                warn(`[跳过] preview/${item.name}：meta.json 缺失或 builtAt 不可解析，保留不动`);
                summary.skipped.push({ name: item.name, reason: 'builtAt 不可解析' });

                continue;
            }

            const ageDays = (now - builtAt) / MS_PER_DAY;
            const stateLabel = prState === 'merged' ? '已合并 PR' : '已关闭 PR';

            if (ageDays > maxAgeDays)
            {
                remove(
                    item.name,
                    item.dir,
                    `${stateLabel}，${ageDays.toFixed(1)} 天前构建，超过 ${maxAgeDays} 天保留期`,
                );
            }
            else
            {
                log(`[保留] preview/${item.name}：${stateLabel}，${ageDays.toFixed(1)} 天前构建，未超过保留期`);
                summary.kept.push(item.name);
            }
        }

        for (const name of others)
        {
            log(`[跳过] preview/${name}：不是目录（文件 / 符号链接，保留）`);
            summary.skipped.push({ name, reason: '不是目录（文件 / 符号链接）' });
        }
    }

    const mode = pr === null ? `定时清理（保留 ${maxAgeDays} 天，仅合并 / 关闭 PR）` : `指定 PR 清理（验收后手动）`;

    log(
        `清理完成（${mode}${dryRun ? '，dry-run' : ''}）：`
        + `删除 ${summary.deleted.length} 个，将删除 ${summary.wouldDelete.length} 个，`
        + `保留 ${summary.kept.length} 个，跳过 ${summary.skipped.length} 个，失败 ${summary.errors.length} 个。`,
    );

    return summary;
}

/**
 * 入口：解析参数 → 清理 → 返回退出码。
 *
 * @param {string[]} [argv] 参数（默认取 `process.argv.slice(2)`）
 * @returns {number} 退出码
 */
export function main(argv = process.argv.slice(2))
{
    let options;

    try
    {
        options = parseArgs(argv);
    }
    catch (error)
    {
        console.error(`❌ ${error instanceof Error ? error.message : String(error)}`);

        return 1;
    }

    if (options.help)
    {
        printHelp();

        return 0;
    }

    try
    {
        if (options.pr === null && options.statusFile !== null)
        {
            options.prStatuses = readPrStatuses(options.statusFile);
        }

        const summary = runCleanup(options);

        return summary.errors.length > 0 ? 1 : 0;
    }
    catch (error)
    {
        console.error(`❌ ${error instanceof Error ? error.message : String(error)}`);

        return 1;
    }
}

// 入口守卫：只有直接运行本文件才执行；被 scripts/test/ import 时不执行。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
{
    process.exitCode = main();
}
