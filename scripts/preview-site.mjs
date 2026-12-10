#!/usr/bin/env node
/**
 * 生成 PR 预览目录里的 `meta.json` 与入口 `index.html`。
 *
 * 调用方是 `.github/workflows/pr-preview.yml`：它先把本次重建的子站拷进
 * `preview/pr-<号>/`（未重建的子站沿用上一次构建），再调用本脚本补上：
 *
 *   - `meta.json`：`pr` / `sha` / `builtAt` / `title` / `apps` / `url`，
 *     定时清理脚本（`scripts/preview-cleanup.mjs`）按 `builtAt` 判过期；
 *   - `index.html`：给人看的入口页，只列出**目录里真实存在**的子站。
 *
 * 为什么单独抽脚本、而不是在 workflow 里拼 heredoc：
 * PR 标题是**用户可控文本**，直接拼进 HTML 会有注入与转义问题；这里统一做 HTML 转义，
 * 顺便让「哪些子站该出现在入口页」有单测可守（`scripts/test/previewSite.spec.ts`）。
 *
 * ## 用法
 *
 * ```bash
 * node scripts/preview-site.mjs --out <预览目录> --pr 42 --sha <commit> \
 *     --title "PR 标题" --built-at 2026-01-01T00:00:00Z \
 *     --url https://feng3d-labs.github.io/feng3d-previews/preview/pr-42/
 * ```
 *
 * 退出码：`0` 正常；`1` 参数错误 / 目录不存在 / 一个子站产物都没有。
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * 预览里可能出现的子站，顺序即入口页展示顺序。
 *
 * `key` 同时是预览目录下的子目录名与 URL 段（如 `engine/`）。
 */
export const PREVIEW_APPS = [
    {
        key: 'engine',
        label: '引擎示例',
        description: 'packages/feng3d/examples（WebGL / WebGPU 引擎功能验收）',
    },
    {
        key: 'webgpu',
        label: 'WebGPU 示例',
        description: 'packages/webgpu/examples（原生 WebGPU 后端验收，需要浏览器支持 WebGPU）',
    },
    {
        key: 'editor',
        label: '编辑器只读预览',
        description: 'packages/editor（内置默认场景，可浏览层级 / 属性 / 场景，不连接宿主、不保存项目）',
    },
];

/** 入口页与 meta 里的通用说明。 */
const GENERATOR = 'feng3d/.github/workflows/pr-preview.yml';

/**
 * 查出预览目录里真实存在的子站（判据：`<key>/index.html` 存在）。
 *
 * @param {string} outDir 预览目录（如 `preview/pr-42`）
 * @returns {{ key: string, label: string, description: string }[]} 按 {@link PREVIEW_APPS} 顺序
 */
export function detectApps(outDir)
{
    return PREVIEW_APPS.filter((app) => existsSync(join(outDir, app.key, 'index.html')));
}

/**
 * HTML 转义（PR 标题等用户可控文本一律先过这里）。
 *
 * @param {unknown} text 待转义内容
 * @returns {string} 可安全嵌入 HTML 文本 / 属性值的字符串
 */
export function escapeHtml(text)
{
    const replacements = {
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
    };

    return String(text).replace(/[&<>"']/g, (char) => replacements[char]);
}

/**
 * 组装 `meta.json` 的内容。
 *
 * @param {object} options 选项
 * @param {number} options.pr PR 号
 * @param {string} options.sha 被构建的提交（PR head）
 * @param {string} options.title PR 标题
 * @param {string} options.builtAt 构建时间（ISO8601，清理脚本按它判过期）
 * @param {string} options.url 预览入口 URL
 * @param {{ key: string }[]} options.apps 本次实际存在的子站
 * @returns {Record<string, unknown>} meta 对象
 */
export function buildMeta({ pr, sha, title, builtAt, url, apps })
{
    return {
        pr: Number(pr),
        sha,
        title,
        builtAt,
        url,
        apps: apps.map((app) => app.key),
        generator: GENERATOR,
    };
}

/**
 * 组装入口 `index.html`。
 *
 * @param {object} options 选项（同 {@link buildMeta}，另有 `repo`）
 * @param {string} options.repo `owner/name`，用于拼 PR 链接
 * @returns {string} 完整 HTML
 */
export function buildIndexHtml({ pr, sha, title, builtAt, url, apps, repo })
{
    const safeTitle = escapeHtml(title);
    const safeSha = escapeHtml(sha);
    const shortSha = escapeHtml(String(sha).slice(0, 7));
    const safeBuiltAt = escapeHtml(builtAt);
    const prUrl = `https://github.com/${repo}/pull/${Number(pr)}`;
    const entries = apps
        .map((app) => `<li><a href="${escapeHtml(app.key)}/">${escapeHtml(app.label)}</a> —— ${escapeHtml(app.description)}</li>`)
        .join('\n        ');

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>PR #${Number(pr)} 预览 · feng3d</title>
<style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
           max-width: 760px; margin: 48px auto; padding: 0 16px; color: #222; line-height: 1.7; }
    h1 { font-size: 22px; }
    code { background: #f4f4f4; padding: 2px 6px; border-radius: 4px; font-size: 13px; }
    ul { padding-left: 20px; }
    li { margin: 10px 0; }
    .meta, .note { color: #666; font-size: 13px; }
</style>
</head>
<body>
    <h1>PR #${Number(pr)} 预览：${safeTitle}</h1>
    <p class="meta">
        提交 <code title="${safeSha}">${shortSha}</code>
        · 构建时间 <code>${safeBuiltAt}</code>
        · <a href="${escapeHtml(prUrl)}">查看 PR</a>
    </p>
    <ul>
        ${entries}
    </ul>
    <p class="note">
        本页与产物由 CI 生成（${GENERATOR}）。只有改动命中的子站会重建，
        其余子站沿用上一次构建；开放 PR 不自动清理，合并 / 关闭后默认保留 30 天。
    </p>
    <p class="note">预览入口：<a href="${escapeHtml(url)}">${escapeHtml(url)}</a></p>
</body>
</html>
`;
}

/**
 * 生成并写出 `meta.json` 与 `index.html`。
 *
 * @param {object} options 选项
 * @param {string} options.out 预览目录（不存在会创建）
 * @param {number} options.pr PR 号
 * @param {string} options.sha 被构建的提交
 * @param {string} [options.title] PR 标题（缺省用 `PR #<号>`）
 * @param {string} [options.builtAt] 构建时间，缺省取当前时间
 * @param {string} [options.url] 预览入口 URL
 * @param {string} [options.repo] `owner/name`，默认 `feng3d-labs/feng3d`
 * @returns {{ apps: { key: string }[], meta: Record<string, unknown> }} 生成结果
 * @throws {Error} 预览目录不存在且创建失败，或一个子站产物都没有时抛出
 */
export function generatePreviewSite({
    out,
    pr,
    sha,
    title,
    builtAt = new Date().toISOString(),
    url = '',
    repo = 'feng3d-labs/feng3d',
})
{
    const outDir = resolve(out);

    if (!existsSync(outDir))
    {
        mkdirSync(outDir, { recursive: true });
    }

    const apps = detectApps(outDir);

    if (apps.length === 0)
    {
        throw new Error(`预览目录里没有任何子站产物（应有 engine/ 等）：${outDir}`);
    }

    const appOptions = { pr, sha, title: title || `PR #${pr}`, builtAt, url, apps };
    const meta = buildMeta(appOptions);
    const html = buildIndexHtml({ ...appOptions, repo });

    writeFileSync(join(outDir, 'meta.json'), `${JSON.stringify(meta, null, 4)}\n`, 'utf8');
    writeFileSync(join(outDir, 'index.html'), html, 'utf8');

    return { apps, meta };
}

/** 打印帮助。 */
function printHelp()
{
    console.log(`用法：node scripts/preview-site.mjs --out <目录> --pr <号> --sha <提交> [--title <标题>] [--built-at <ISO8601>] [--url <URL>] [--repo <owner/name>]

生成 PR 预览目录的 meta.json 与入口 index.html（只列出目录里真实存在的子站）。

  --out <目录>       预览目录，如 _previews/preview/pr-42（不存在则创建）
  --pr <号>          PR 号
  --sha <提交>       被构建的 PR head 提交
  --title <标题>     PR 标题（会做 HTML 转义）
  --built-at <时间>  构建时间，默认当前时间
  --url <URL>        预览入口地址
  --repo <owner/name> PR 所属仓库，默认 feng3d-labs/feng3d
  -h, --help         显示本帮助

退出码：0 正常；1 参数错误 / 目录不存在 / 没有任何子站产物。`);
}

/**
 * 解析命令行参数。
 *
 * @param {string[]} argv 不含 `node` 与脚本名的参数
 * @returns {Record<string, string>} 参数表（`help` 为 `'true'` 表示要打印帮助）
 * @throws {Error} 参数缺失 / 取值非法时抛出
 */
export function parseArgs(argv)
{
    const options = {};
    const known = new Set([
        'out',
        'pr',
        'sha',
        'title',
        'built-at',
        'url',
        'repo',
    ]);

    for (let i = 0; i < argv.length; i++)
    {
        const arg = argv[i];

        if (arg === '-h' || arg === '--help')
        {
            options.help = 'true';
            continue;
        }

        if (!arg.startsWith('--'))
        {
            throw new Error(`未知参数：${arg}（--help 查看用法）`);
        }

        const key = arg.slice(2);

        if (!known.has(key))
        {
            throw new Error(`未知参数：${arg}（--help 查看用法）`);
        }

        const value = argv[i + 1];

        if (value === undefined || value.startsWith('--'))
        {
            throw new Error(`${arg} 需要一个值`);
        }

        options[key] = value;
        i++;
    }

    return options;
}

/**
 * 入口：解析参数 → 生成文件 → 返回退出码。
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

    if (options.help === 'true')
    {
        printHelp();

        return 0;
    }

    const pr = Number(options.pr);

    if (!options.out || !Number.isInteger(pr) || pr <= 0 || !options.sha)
    {
        console.error('❌ 缺少必填参数：--out、--pr（正整数）、--sha');

        return 1;
    }

    try
    {
        const { meta } = generatePreviewSite({
            out: options.out,
            pr,
            sha: options.sha,
            title: options.title,
            builtAt: options['built-at'],
            url: options.url,
            repo: options.repo,
        });

        console.log(`✅ 已生成 ${options.out}/meta.json 与 index.html（子站：${meta.apps.join('、')}；提交 ${options.sha.slice(0, 7)}）`);

        return 0;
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
