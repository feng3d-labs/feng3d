#!/usr/bin/env node
/**
 * golden 图防无声更新门禁（issue #72）。
 *
 * 背景：视觉回归基线（`.verify/<spec>.ts/*.png`）入库在 git 里，`--update-snapshots`
 * 会直接改写它们。只看 PR 的二进制 diff 无法知道"哪些基线动了、为什么动"，
 * 阈值也管不住一次全量重扫。这里给每个基线记录 sha256：
 *
 *  - 任何新增 / 修改 / 删除基线，都必须同步更新清单（`scripts/e2e-golden-baseline.json`）；
 *  - 清单更新本身是 PR 里的**文本 diff**，review 时能逐条看到哪个 golden 变了；
 *  - 未更新清单就改图 → 直接失败，杜绝"跑一次 update 就悄悄绿了"。
 *
 * 用法：
 *   校验：`node scripts/check-e2e-golden.mjs`（或 `npm run golden:check`）
 *   有意的基线更新后刷新清单：`node scripts/check-e2e-golden.mjs --update`
 *   （或 `npm run golden:update`）。刷新后必须在 PR 描述里逐项说明变更原因。
 *
 * 测试可用 `--root <dir>` 指向临时目录，避免依赖真实仓库。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

const DEFAULT_MANIFEST = 'scripts/e2e-golden-baseline.json';
const GOLDEN_ROOT = '.verify';
// 非基线的产物目录（见 .gitignore），永远不纳入清单
const SKIP_DIRS = new Set(['output', 'report', 'webgpu-examples-output', 'editor-output', 'editor-report', 'editor-project']);

/** 解析命令行参数。 */
function parseArgs(argv)
{
    const options = { update: false, root: process.cwd(), manifest: null };
    for (let i = 0; i < argv.length; i++)
    {
        const arg = argv[i];
        if (arg === '--update') options.update = true;
        else if (arg === '--root') options.root = resolve(argv[++i]);
        else if (arg.startsWith('--root=')) options.root = resolve(arg.slice('--root='.length));
        else if (arg === '--manifest') options.manifest = resolve(argv[++i]);
        else if (arg.startsWith('--manifest=')) options.manifest = resolve(arg.slice('--manifest='.length));
        else
        {
            console.error(`未知参数：${arg}`);
            process.exit(2);
        }
    }
    options.manifest = options.manifest || resolve(options.root, DEFAULT_MANIFEST);
    return options;
}

/** 递归收集 golden 基线的 posix 相对路径。 */
function collectGoldenFiles(root)
{
    const goldenRoot = join(root, GOLDEN_ROOT);
    if (!existsSync(goldenRoot)) return [];

    const files = [];
    const walk = (dir) =>
    {
        for (const entry of readdirSync(dir, { withFileTypes: true }))
        {
            const full = join(dir, entry.name);
            if (entry.isDirectory())
            {
                if (SKIP_DIRS.has(entry.name)) continue;
                walk(full);
            }
            else if (entry.isFile() && entry.name.toLowerCase().endsWith('.png'))
            {
                files.push(relative(root, full).split(sep).join('/'));
            }
        }
    };
    walk(goldenRoot);
    return files.sort();
}

/** 计算文件 sha256。 */
function hashFile(filePath)
{
    return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

/** 生成「路径 → sha256」映射。 */
function buildSnapshot(root)
{
    const snapshot = {};
    for (const relPath of collectGoldenFiles(root))
    {
        snapshot[relPath] = hashFile(join(root, relPath));
    }
    return snapshot;
}

const options = parseArgs(process.argv.slice(2));
const snapshot = buildSnapshot(options.root);

if (options.update)
{
    const payload = {
        description: 'golden 视觉基线 sha256 清单（issue #72）。改动基线后执行 npm run golden:update，并在 PR 描述中说明原因。',
        files: snapshot,
    };
    mkdirSync(dirname(options.manifest), { recursive: true });
    writeFileSync(options.manifest, `${JSON.stringify(payload, null, 2)}\n`);
    console.log(`✅ 已更新 golden 清单：${relative(options.root, options.manifest)}（${Object.keys(snapshot).length} 个基线）`);
    process.exit(0);
}

if (!existsSync(options.manifest))
{
    console.error(`❌ 找不到 golden 清单：${options.manifest}`);
    console.error('   首次运行请执行 `npm run golden:update` 生成清单。');
    process.exit(1);
}

const baseline = JSON.parse(readFileSync(options.manifest, 'utf8')).files || {};
const added = [];
const changed = [];
const removed = [];

for (const [relPath, hash] of Object.entries(snapshot))
{
    if (!(relPath in baseline)) added.push(relPath);
    else if (baseline[relPath] !== hash) changed.push(relPath);
}
for (const relPath of Object.keys(baseline))
{
    if (!(relPath in snapshot)) removed.push(relPath);
}

if (added.length || changed.length || removed.length)
{
    console.error('❌ golden 基线发生变化（禁止无声更新，issue #72）：');
    if (added.length) console.error(`  新增 ${added.length} 个：\n    ${added.join('\n    ')}`);
    if (changed.length) console.error(`  修改 ${changed.length} 个：\n    ${changed.join('\n    ')}`);
    if (removed.length) console.error(`  删除 ${removed.length} 个：\n    ${removed.join('\n    ')}`);
    console.error('\n若确为有意的基线更新：');
    console.error('  1. 运行 `npm run golden:update` 刷新 scripts/e2e-golden-baseline.json；');
    console.error('  2. 在 PR 描述里逐项说明每个 golden 的变化原因；');
    console.error('  3. 清单 diff 会作为"显式声明"进入 review。');
    process.exit(1);
}

console.log(`✅ golden 基线未变化（${Object.keys(snapshot).length} 个，与清单一致）`);
