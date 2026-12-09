/**
 * R11：`FRAMEWORK_DESIGN.md` 每章必须有「现状」标签（issue #78）。
 *
 * DESIGN 写的是**目标态**：读者照它评估完成度会系统性高估（仓库分析已经因此误判两处）。
 * 所以每个 `## ` 章节顶部必须有且只有一行状态标签：
 *
 *     > 现状：✅ 已落地 / 🔶 部分 / ⬜ 未开始（证据：文件:行 或 issue 号）
 *
 * 本脚本只校验「标签存在 + 状态符号合法 + 证据非空」——标签内容是否准确仍需人工判断，
 * 机器能做的是不让人**忘记**标注。
 *
 * ## 入口守卫与判据函数（issue #652）
 *
 * 原先模块顶层直接读文件并 `process.exit`，`scripts/test/` 无法 import 判据——测试只能跑真仓库，
 * 而判据漏报时真仓库当然也 exit 0。现在判据抽成纯函数 `checkStatusLabels(text, file)`，
 * 顶层执行收进 `main()`，并加入口守卫。判据回归见 `scripts/test/gateCriteriaUnits.spec.ts`
 * 与 `scripts/test/gateExitCodes.spec.ts`。
 *
 * 用法：`node scripts/check-doc-status-labels.mjs`
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** 被校验的文档（仓库根相对路径） */
export const FILE = 'FRAMEWORK_DESIGN.md';

/**
 * 判据本体：校验一份文档里每个 `## ` 章节的现状标签。
 *
 * @param {string} text 文档全文
 * @param {string} [file] 文档路径（只用于报错文案）
 * @returns {{ problems: string[], chapters: number, labeled: number }} 判据结果
 */
export function checkStatusLabels(text, file = FILE)
{
    const lines = text.split('\n');
    const problems = [];
    let chapters = 0;
    let labeled = 0;

    lines.forEach((line, i) =>
    {
        if (!/^## /.test(line)) return;
        chapters++;

        // 标题后 3 行内必须出现标签
        const label = lines.slice(i + 1, i + 4).find((l) => l.startsWith('> 现状：'));

        if (!label)
        {
            problems.push(`${file}:${i + 1} 「${line.trim()}」缺少 \`> 现状：\` 标签`);

            return;
        }
        labeled++;

        if (!/[✅🔶⬜]/u.test(label))
        {
            problems.push(`${file}:${i + 1} 「${line.trim()}」的标签缺少状态符号（✅ / 🔶 / ⬜）`);
        }

        // 证据：标签里应当有括号或 issue / 文件引用，避免写成空话
        if (!/[（(].+[）)]/.test(label))
        {
            problems.push(`${file}:${i + 1} 「${line.trim()}」的标签没有写证据（应带括号说明，如（issue #89））`);
        }
    });

    if (chapters === 0) problems.push(`${file} 里没有解析到任何 \`## \` 章节`);

    return { problems, chapters, labeled };
}

/** 主流程：读文档 → 判据 → 打印 / 退出码 */
export function main()
{
    const text = readFileSync(join(process.cwd(), FILE), 'utf8');
    const { problems, chapters, labeled } = checkStatusLabels(text);

    if (problems.length > 0)
    {
        console.error(`❌ 文档现状标签校验失败：${problems.length} 项`);

        for (const p of problems) console.error(`  - ${p}`);
        console.error('\n每个章节标题下方补一行：`> 现状：✅ 已落地（证据：文件:行）`');
        process.exit(1);
    }

    console.log(`✅ ${FILE} 现状标签校验通过：${chapters} 章全部带标签（${labeled} 处）`);
}

// 入口守卫：只有直接运行本文件才执行；被 scripts/test/ import 时不执行（issue #652）。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
