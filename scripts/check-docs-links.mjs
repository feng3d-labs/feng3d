#!/usr/bin/env node
/**
 * 文档相对链接门禁：仓库内 Markdown 的相对链接必须指向真实存在的文件或目录。
 *
 * ## 为什么要门禁
 *
 * 文档移动、目录改名、文件重命名时，正文里的相对链接是最容易被漏掉的东西——
 * 链接断了既不报错也不让任何测试失败，只有读者点进去 404 才发现。实测本轮仓库里
 * 就有 6 条坏链：`FRAMEWORK_REFACTOR_PLAN.md` 归档到 `docs/archive/` 后 3 处仍在用旧路径、
 * editor 的 AGENTS.md 少写了 `.ts` 后缀、objectview 两处指向并不存在的包内 `LICENSE`。
 * 根规范 §15：每条规范必须有机器执行者——「文档链接必须有效」这条就是它。
 *
 * ## 判据
 *
 * - 只查**相对链接**（`[…](./x)` / `[…](../x)`）。`http(s):` / `mailto:` / 页内 `#anchor`
 *   一律跳过：外链有效性取决于网络与对方站点，做阻塞门禁会变成随机红灯。
 * - 目标按链接所在文件所在目录解析，`existsSync` 为真即通过（文件或目录都算）。
 * - 跳过 vendored 第三方目录 `packages/editor/libs/`（入库的 monaco-editor 源码，
 *   其 README 的坏链属上游，不在本仓维护范围）。
 *
 * 用法：node scripts/check-docs-links.mjs [文件...]
 *       不给参数则递归扫描全仓 Markdown。
 * 退出码：0 = 无坏链；1 = 存在坏链（逐条打印 文件 -> 链接）。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertScanVolume } from './scan-volume.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** 不参与扫描的目录（构建产物、依赖、vendored 第三方源码） */
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'lib', 'public', 'coverage', '.verify', '.playwright-mcp', 'tmp']);
/** vendored 第三方目录（相对仓库根，用 / 分隔） */
const SKIP_PATHS = [
    'packages/editor/libs',
    // 官网静态快照：文档里的链接是 docsify 路由（含 `/_images/...` 这种站点根路径），
    // 不是仓库内相对路径，按仓库相对解析必然误报（见 packages/feng3d.com/README.md）
    'packages/feng3d.com',
    // 文档站源（docs-site/）：首页/_sidebar/_navbar/_coverpage 的链接是 docsify 根相对路由
    // （构建时由 scripts/build-docs-site.mjs 按 docs/ 单一来源重写），不是仓库相对路径；
    // 其站内链接由 scripts/check-docs-site.mjs 在构建产物上校验
    'docs-site',
];

function isSkipped(abs)
{
    const rel = relative(ROOT, abs).split(sep).join('/');

    return SKIP_PATHS.some((p) => rel === p || rel.startsWith(`${p}/`));
}

function walk(dir, out = [])
{
    for (const name of readdirSync(dir))
    {
        if (SKIP_DIRS.has(name)) continue;

        const abs = join(dir, name);

        if (isSkipped(abs)) continue;

        if (statSync(abs).isDirectory()) walk(abs, out);
        else if (name.endsWith('.md')) out.push(abs);
    }

    return out;
}

const args = process.argv.slice(2);
const files = args.length > 0 ? args.map((f) => resolve(ROOT, f)) : walk(ROOT);

// 扫描量自证：walk(ROOT) 扫到 0 个 .md 时 broken 必然为空——那是「判据没扫到东西」，不是「全仓文档链接都对」。
// 断言写在读文件之前：扫描根被改名 / 移走导致 0 个时先失败，而不是打印「0 个文件、坏链 0 条」全绿。
assertScanVolume({
    label: '§14 文档相对链接扫描（仓库内 .md）',
    count: files.length,
    min: 1,
    detail: '扫描根：仓库根（跳过 node_modules/.git/dist/lib/public/coverage/... 与 packages/editor/libs）；显式传文件参数时即参数个数',
});

let checked = 0;
const broken = [];

for (const file of files)
{
    if (!existsSync(file)) throw new Error(`待检查的文件不存在：${file}`);
    if (!file.endsWith('.md')) continue;

    const dir = dirname(file);
    const text = readFileSync(file, 'utf8');

    // [文字](目标) / [文字](目标 "标题") / ![alt](目标)
    for (const m of text.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g))
    {
        const target = m[1];

        if (/^([a-z][a-z0-9+.-]*:|#)/i.test(target)) continue;   // http(s) / mailto / 页内锚点

        const pathPart = decodeURIComponent(target.split('#')[0].split('?')[0]);

        if (!pathPart) continue;

        checked++;

        if (!existsSync(resolve(dir, pathPart)))
        {
            broken.push(`${relative(ROOT, file).split(sep).join('/')} -> ${target}`);
        }
    }
}

for (const b of broken) console.error(`坏链 ${b}`);

console.log(`文档链接检查：${files.length} 个文件、${checked} 条相对链接，坏链 ${broken.length} 条`);

process.exit(broken.length === 0 ? 0 : 1);
