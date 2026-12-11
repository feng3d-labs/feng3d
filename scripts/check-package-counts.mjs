#!/usr/bin/env node
/**
 * **包数量写死数字门禁**（issue #593）。
 *
 * ## 为什么需要它
 *
 * `packages/` 下的包数量会增长，而文档 / workflow 注释 / 配置注释里写死的「N 个包」
 * 不会自己跟着变。PR #582 修过一批，issue #593 又发现三处口径不一：
 *
 * | 位置 | 原文 | 问题 |
 * |---|---|---|
 * | `.github/workflows/release.yml` | 「20 包构建与打包校验」 | 写死数字，与 `release:dry-run` 实际打包的公共包数脱节 |
 * | `docs/ARCHITECTURE_V2.md`（TSL 收编行） | 「与其它 21 个包同等待遇」「第 22 个包」 | 历史批次的目录数口径，无法唯一换算成今天某个口径 |
 * | `scripts/vitest.worktree.config.ts` | 「`@feng3d/<pkg>` 覆盖其余 18 个包」 | 别名正则只匹配 `@feng3d/*` 包名，数字既不是「全部包」也不是「`@feng3d/*` 包」 |
 *
 * 光把数字改对只解决一次；下一个人加包时同样的漂移还会发生。所以这条门禁做两件事：
 *
 * 1. **可判的现状断言**：显式登记「哪句话在说哪个口径」，每次从 `packages/` 下各
 *    `package.json` 实测后比对，数字不符即失败（`SITES`）；
 * 2. **不许再新增写死数字**：扫描约定的文件集合，凡是「N 个包」的表述，必须要么是已登记的
 *    现状断言、要么是显式豁免项（历史读数 / 不同口径，带理由），否则失败（`UNREGISTERED`）；
 *    明确「不写数字」的位置直接禁写（`NO_NUMBER`）。
 *
 * ## 口径（全部从 `packages/` 下各 `package.json` 实测，不读任何写死值）
 *
 * | key | 含义 | 本仓当前值 |
 * |---|---|---|
 * | `all` | `packages/` 下带 `package.json` 的目录数 | 25 |
 * | `publishable` | 其中 `private !== true` 的（`release:dry-run` 实际打包的包） | 23 |
 * | `scoped` | 包名以 `@feng3d/` 开头的（含 private 的 `@feng3d/ui`） | 21 |
 * | `alias` | 包名匹配 `^@feng3d/[a-z0-9-]+$` 的（`vitest.worktree.config.ts` 别名可覆盖的） | 21 |
 * | `withTypes` | 有 `scripts.types` 的（`npm run types:packages` 跑的） | 23 |
 * | `withBuild` | 有 `scripts.build` 的（`npm run build:packages` 跑的） | 24 |
 *
 * 当前值只作说明，判据里**没有任何一个数字被写死**；新增 / 删除 / 私有化包后本脚本自动改口径。
 *
 * ## 判据
 *
 * | # | 判据 | 少了它会漏掉什么 |
 * |---|---|---|
 * | 1 | 每条 `SITES` 的措辞仍存在，且捕获的数字 == 实测口径 | 数字漂移；措辞改动后判据平凡通过 |
 * | 2 | 禁用数字的位置（`NO_NUMBER`）里没有「N 个包」 | 把不可换算的历史口径又写死回去 |
 * | 3 | 扫描文件里每一处「N 个包」都已被登记或豁免 | 新增一处写死数字，没人发现 |
 * | 4 | 每条豁免项仍能在文件里命中 | 豁免清单腐化成死条目，越留越像真的 |
 * | 5 | 扫描量自证（包数 / 文件数 / 命中数下限） | 扫描根改名 / 正则写坏后，判据 3 会**平凡通过** |
 * | 6 | 自检：逐条篡改 `SITES` 的数字、往 `NO_NUMBER` 文件塞数字，判据必须变红 | 判据本身写错（与被测同文件同进程，防单点回归） |
 *
 * ## 接线位置
 *
 * 挂在根 `package.json` 的 `prelint:ci` 上（随 `npm run lint:ci` 进 CI 的质量门禁第 1 步）。
 * `scripts/check-verifier-wiring.mjs` 会顺带核对它「有执行者」，`scripts/check-doc-workflow-refs.mjs`
 * 会核对 `AGENTS.md` 里「`prelint:ci` 先跑 N 条」的条数与 `package.json` 一致。
 *
 * ## 如何扩容
 *
 * - **新增一个包**：不用改本脚本。若新包让某个登记口径的数字变了，判据 1 会红并打印
 *   「文件说 X，实测是 Y」——把对应文案改成新数字，或（推荐）改成不带数字的表述；
 * - **新增一句「N 个包」**：如果它是**现状断言**，加进 `SITES`（写清 pattern 与口径 key）；
 *   如果是**历史读数 / 不同口径**，加进 `EXEMPTIONS` 并写明「哪一刻 / 什么口径」；
 *   两者都不加就会红——这是有意的，防止同一个问题再长出来；
 * - **某个文件以后不该再写死包数**：把文件加进 `NO_NUMBER`（整文件禁写）或给
 *   `NO_NUMBER` 条目加 `linePattern`（只禁含该标记的行）。
 *
 * 用法：`node scripts/check-package-counts.mjs`
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** `packages/` 目录（相对仓库根） */
export const PACKAGES_DIR = 'packages';

/** 被扫描的文件集合：这些文件里出现「N 个包」必须登记或豁免 */
export const SCAN_FILES = [
    '.github/workflows/ci.yml',
    '.github/workflows/release.yml',
    'AGENTS.md',
    'docs/ARCHITECTURE_V2.md',
    'docs/CI.md',
    'scripts/vitest.worktree.config.ts',
];

/**
 * 受管的**现状断言**。
 *
 * `pattern` 的第一个捕获组是数字；`count` 是口径 key，或「由口径推算」的函数。
 * 每条 pattern 至少要在文件里命中一次——**找不到也算失败**：措辞一变，判据就会
 * 悄悄变成「什么都没比」，这正是「门禁空转」的典型来源。
 */
export const SITES = [
    {
        file: '.github/workflows/release.yml',
        pattern: /前面已经白跑完 eslint \+ 全量单测 \+ (\d+) 包构建与打包校验/,
        count: 'publishable',
        label: '发布预演实际打包的公共包数（private 包不发布）',
    },
    {
        file: 'AGENTS.md',
        pattern: /(\d+) 个包的类型检查与编辑器产物构建/,
        count: 'withTypes',
        label: '有 `scripts.types` 的包数（`types:packages` 实际跑的包）',
    },
    {
        file: 'docs/CI.md',
        pattern: /\*\*(\d+) 个包\*\*的 `tsc`/,
        count: 'withTypes',
        label: '第 15 步类型检查覆盖的包数',
    },
    {
        file: 'docs/CI.md',
        pattern: /其余 (\d+) 个包的 `build` 与 `types` 同为 `tsc`/,
        count: (counts) => counts.withBuild - 1,
        label: '除 `feng3d-editor`（`vite build`）之外有 `scripts.build` 的包数',
    },
    {
        file: 'docs/CI.md',
        pattern: /npm i <(\d+) 个包@版本>/,
        count: 'publishable',
        label: '发布台账里整批安装的包数',
    },
    {
        file: 'docs/CI.md',
        pattern: /（(\d+) 个包里唯一真正产生产物/,
        count: 'withBuild',
        label: '`build:packages` 覆盖的包数（eslint-plugin 是其中唯一产出 dist 的）',
    },
    {
        file: 'docs/CI.md',
        pattern: /npm run types:packages {3}# (\d+) 个包类型检查/,
        count: 'withTypes',
        label: '本地命令速查里的类型检查包数',
    },
    {
        file: 'docs/CI.md',
        pattern: /npm run build:packages {3}# (\d+) 个包构建/,
        count: 'withBuild',
        label: '本地命令速查里的构建包数',
    },
    {
        file: 'AGENTS.md',
        pattern: /全部 \*\*(\d+) 个公共子包\*\*/,
        count: 'publishable',
        label: '§16 发布段：会发到 npm 的公共子包数',
    },
    {
        file: 'AGENTS.md',
        pattern: /`release:dry-run` 实测发布 \*\*(\d+)\*\* 个包/,
        count: 'publishable',
        label: '§16 发布段：`release:dry-run` 实测打包的包数',
    },
];

/**
 * **禁止写死包数量**的位置（issue #593 判定「不可唯一换算」的那两处）。
 *
 * `linePattern` 存在时只检查命中该标记的行；否则整文件禁写。
 */
export const NO_NUMBER = [
    {
        file: '.github/workflows/ci.yml',
        pattern: /\d+\s*个包/,
        linePattern: /其余各包的 `build` 与 `types` 是同一条 `tsc`/,
        reason: 'ci.yml 的「其余各包」是相对量（除 editor 外），写死数字必随包数漂移（issue #593）',
    },
    {
        file: 'scripts/vitest.worktree.config.ts',
        pattern: /\d+\s*个包/,
        reason: '别名只匹配 `@feng3d/*` 包名，口径不是「全部包」；数字没有任何唯一换算（issue #593）',
    },
    {
        file: 'docs/ARCHITECTURE_V2.md',
        pattern: /\d+\s*个包/,
        linePattern: /`packages\/tsl` 收进主仓/,
        reason: 'TSL 收编行是历史批次快照，当年的目录数口径已不可考，不能换算成今天某个数（issue #593）',
    },
];

/**
 * **历史读数 / 不同口径**的豁免项。
 *
 * 每条都必须写明「哪一刻 / 什么口径」，并且必须在文件里真的命中（判据 4）。
 */
export const EXEMPTIONS = [
    {
        file: 'AGENTS.md',
        pattern: /23 个包迁移为 git submodule/,
        reason: '历史：`bb19b24f` 当时的目录数，不是现状',
    },
    {
        file: 'AGENTS.md',
        pattern: /全部 25 个包/,
        reason: 'R6 口径：开了 `strictNullChecks` 的包数（由 `check-strict-packages.mjs` 守），不是 `packages/` 目录数',
    },
    {
        file: 'AGENTS.md',
        pattern: /25\/25 个包已清零/,
        reason: 'R6 口径：strict 覆盖数（同上）',
    },
    {
        file: 'AGENTS.md',
        pattern: /其余 23 个包直接开各自/,
        reason: 'R6 口径：除 `feng3d` / `editor` 外直接开 tsconfig 的包数（同上）',
    },
    {
        file: 'docs/ARCHITECTURE_V2.md',
        pattern: /25\/25 个包已开/,
        reason: 'R6 口径：strict 覆盖数（由 `check-strict-packages.mjs` 守）',
    },
    {
        file: 'docs/ARCHITECTURE_V2.md',
        pattern: /全仓 23 个包/,
        reason: '历史快照：P1 阶段的目录数，不是现状',
    },
    {
        file: 'docs/ARCHITECTURE_V2.md',
        pattern: /其余 21 个包直接开各自/,
        reason: '历史快照：P1 阶段除 `feng3d` / `editor` 外的包数（同上）',
    },
    {
        file: 'docs/CI.md',
        pattern: /把.{0,2}21 个包.{0,2}判成对的/,
        reason: '历史教训：记录当时踩过的误判，数字是那次事件的读数',
    },
    {
        file: 'docs/CI.md',
        pattern: /作为第 \*\*22\*\* 个包进入分母/,
        reason: '历史快照：#709 收编批当时的包序号，不是现状',
    },
];

/**
 * 匹配「N 个包 / N 个公共包 / N 个 npm 包 / N 个子包」的通用正则（扫描未登记表述用）。
 *
 * 数字两侧允许 Markdown 强调符（`**23** 个包`）——原先的 `(\d+)\s*个包` 漏掉了带 `**` 的写法，
 * 而 AGENTS.md §16 恰好是那种写法（issue #593 实测漏过）。
 */
const PHRASE = /(\d+)\*{0,2}\s*个(?:公共|npm|workspace)?\s*子?包/g;

/** 取正则的全部匹配（不受 `lastIndex` 影响） */
function allMatches(text, pattern)
{
    return [...text.matchAll(new RegExp(pattern.source, 'g'))];
}

/** 某个下标所在的行号（1 起） */
function lineNumberAt(text, index)
{
    return text.slice(0, index).split('\n').length;
}

/**
 * 读 `packages/*\/package.json`，得到每个包的目录名、包名、private / types / build。
 *
 * @param {string} root 仓库根目录
 * @returns {Array<{ dir: string, name: string, private: boolean, types: boolean, build: boolean }>}
 */
export function collectPackages(root)
{
    const dir = resolve(root, PACKAGES_DIR);

    if (!existsSync(dir)) throw new Error(`找不到 ${PACKAGES_DIR} 目录：${dir}`);

    const packages = [];

    for (const entry of readdirSync(dir, { withFileTypes: true }))
    {
        if (!entry.isDirectory()) continue;

        const manifestPath = join(dir, entry.name, 'package.json');

        if (!existsSync(manifestPath)) continue;

        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

        packages.push({
            dir: entry.name,
            name: manifest.name,
            private: manifest.private === true,
            types: Boolean(manifest.scripts && manifest.scripts.types),
            build: Boolean(manifest.scripts && manifest.scripts.build),
        });
    }

    return packages.sort((a, b) => a.dir.localeCompare(b.dir));
}

/**
 * 从包清单算出口径。**判据里不写死任何数字**，全部在这里动态计算。
 *
 * @param {ReturnType<typeof collectPackages>} packages 包清单
 * @returns {{ all: number, publishable: number, scoped: number, alias: number, withTypes: number, withBuild: number }}
 */
export function computeCounts(packages)
{
    return {
        all: packages.length,
        publishable: packages.filter((pkg) => !pkg.private).length,
        scoped: packages.filter((pkg) => pkg.name.startsWith('@feng3d/')).length,
        alias: packages.filter((pkg) => /^@feng3d\/[a-z0-9-]+$/.test(pkg.name)).length,
        withTypes: packages.filter((pkg) => pkg.types).length,
        withBuild: packages.filter((pkg) => pkg.build).length,
    };
}

/** 某条 `SITES` 期望的数字 */
function expectedOf(site, counts)
{
    return typeof site.count === 'function' ? site.count(counts) : counts[site.count];
}

/**
 * 判据本体：对一组文件文本与实测口径做全部断言。
 *
 * @param {Record<string, string | undefined>} texts 文件名 → 文本（缺失为 undefined）
 * @param {ReturnType<typeof computeCounts>} counts 实测口径
 * @returns {{ problems: string[], notes: string[], phrases: number }}
 */
export function evaluate(texts, counts)
{
    const problems = [];
    const notes = [];
    /** 已登记的「文件:行:数字」，供未登记扫描排除 */
    const registered = new Set();
    let phrases = 0;

    for (const file of SCAN_FILES)
    {
        if (texts[file] === undefined) problems.push(`扫描文件缺失：${file}`);
    }

    // ---------- 判据 1：受管现状断言 ----------
    for (const site of SITES)
    {
        const text = texts[site.file];

        if (text === undefined) continue;

        const matches = allMatches(text, site.pattern);

        if (matches.length === 0)
        {
            problems.push(`${site.file} 里找不到断言「${site.pattern}」——措辞可能改了，判据会平凡通过（更新 SITES 或把该处改成不写数字）`);
            continue;
        }

        const expected = expectedOf(site, counts);

        for (const matched of matches)
        {
            const stated = Number(matched[1]);

            registered.add(`${site.file}:${lineNumberAt(text, matched.index)}:${stated}`);

            if (stated !== expected)
            {
                problems.push(`${site.file} 说「${matched[0]}」，按「${site.label}」口径实测是 ${expected}（口径 key: ${typeof site.count === 'function' ? '推算' : site.count}）`);
            }
            else
            {
                notes.push(`${site.file}：「${matched[0]}」（${site.label}）`);
            }
        }
    }

    // ---------- 判据 2：禁止写死的位置 ----------
    for (const rule of NO_NUMBER)
    {
        const text = texts[rule.file];

        if (text === undefined) continue;

        const lines = text.split('\n');

        lines.forEach((line, index) =>
        {
            if (rule.linePattern && !rule.linePattern.test(line)) return;

            const matched = line.match(rule.pattern);

            if (matched) problems.push(`${rule.file}:${index + 1} 写了「${matched[0]}」，而这里禁止写死包数量：${rule.reason}`);
        });
    }

    // ---------- 判据 3：每一处「N 个包」都必须登记或豁免 ----------
    for (const file of SCAN_FILES)
    {
        const text = texts[file];

        if (text === undefined) continue;

        const lines = text.split('\n');

        lines.forEach((line, index) =>
        {
            for (const matched of line.matchAll(PHRASE))
            {
                phrases += 1;

                const key = `${file}:${index + 1}:${matched[1]}`;

                if (registered.has(key)) continue;

                if (EXEMPTIONS.some((one) => one.file === file && one.pattern.test(line))) continue;

                problems.push(`${file}:${index + 1} 写死了包数量「${matched[0]}」（${line.trim().slice(0, 100)}），但既不是已登记的现状断言（SITES）也不是豁免项（EXEMPTIONS）`);
            }
        });
    }

    // ---------- 判据 4：豁免项必须仍然命中（防清单腐化）----------
    for (const one of EXEMPTIONS)
    {
        const text = texts[one.file];

        if (text === undefined) continue;

        if (allMatches(text, one.pattern).length === 0)
        {
            problems.push(`${one.file} 的豁免项「${one.pattern}」已找不到——措辞变了或该处删了，请删掉这条豁免，别让它骗人：${one.reason}`);
        }
    }

    // ---------- 判据 5：扫描量自证 ----------
    if (counts.all < 20) problems.push(`只扫到 ${counts.all} 个包（预期 ≥ 20）——扫描根可能被改名，判据会平凡通过`);

    if (SCAN_FILES.length < 6) problems.push(`只扫描 ${SCAN_FILES.length} 个文件（预期 ≥ 6）——扫描集合被改小，判据会漏`);

    if (phrases < 8) problems.push(`只扫到 ${phrases} 处「N 个包」表述（预期 ≥ 8）——正则写坏或文件被改名，判据会平凡通过`);

    // 别名按目录名拼路径（`packages/$1/src/index.ts`）：包名末段必须等于目录名，否则别名指到不存在的文件
    return { problems, notes, phrases };
}

/**
 * 自检：用真实文本做**破坏性**验证——每条断言篡改后必须变红。
 *
 * 它防的是「判据写错 / 被改坏后仍自我感觉良好」（与本判据同文件同进程，只能防单点回归；
 * 判据形状的独立回归由 `scripts/test/` 那一族用例承担）。
 *
 * @param {Record<string, string | undefined>} texts 文件名 → 文本
 * @param {ReturnType<typeof computeCounts>} counts 实测口径
 * @returns {string[]} 自检失败项
 */
export function selfTest(texts, counts)
{
    const problems = [];

    if (SITES.length < 6) problems.push(`SITES 只有 ${SITES.length} 条（预期 ≥ 6）——登记表被删小，判据会漏`);
    if (NO_NUMBER.length < 2) problems.push(`NO_NUMBER 只有 ${NO_NUMBER.length} 条（预期 ≥ 2）——禁写清单被删小，判据会漏`);

    // 1. 逐条篡改 SITES 的数字 → 必须报「实测是 X」
    for (const site of SITES)
    {
        const text = texts[site.file];

        if (text === undefined) continue;

        const matched = text.match(site.pattern);

        if (!matched) continue;

        const expected = expectedOf(site, counts);
        const stated = Number(matched[1]);
        // 篡改值必须**偏离期望值**（不是「原值 +1」：原值本来就错时 +1 可能恰好等于期望值，自检会假通过）
        const wrong = expected + (stated === expected + 1 ? 2 : 1);
        const tampered = text.replace(site.pattern, matched[0].replace(matched[1], String(wrong)));
        const result = evaluate({ ...texts, [site.file]: tampered }, counts);

        if (!result.problems.some((one) => one.startsWith(`${site.file} 说`)))
        {
            problems.push(`自检失败：把 ${site.file} 的「${matched[0]}」改成 ${wrong} 后，判据没有变红（期望 ${expected}）`);
        }
    }

    // 2. 往每个 NO_NUMBER 文件里塞一个数字 → 必须红
    for (const rule of NO_NUMBER)
    {
        const text = texts[rule.file];

        if (text === undefined) continue;

        const marker = rule.linePattern ? '\n// 其余各包的 `build` 与 `types` 是同一条 `tsc`，共 999 个包\n' : '\n// 自检注入：999 个包\n';
        const result = evaluate({ ...texts, [rule.file]: `${text}${marker}` }, counts);

        if (!result.problems.some((one) => one.startsWith(`${rule.file}:`) && one.includes('999 个包')))
        {
            problems.push(`自检失败：往 ${rule.file} 注入「999 个包」后，判据没有变红`);
        }
    }

    // 3. 往有 SITES 的文件里塞一个未登记数字 → 必须报「未登记」
    {
        const result = evaluate({ ...texts, 'AGENTS.md': `${texts['AGENTS.md'] ?? ''}\n自检注入：999 个包\n` }, counts);

        if (!result.problems.some((one) => one.includes('AGENTS.md:') && one.includes('999 个包') && one.includes('SITES')))
        {
            problems.push('自检失败：往 AGENTS.md 注入「999 个包」后，判据没有报「未登记」');
        }
    }

    // 4. 口径本身必须自洽：publishable ≤ all、withTypes ≤ all
    if (counts.publishable > counts.all) problems.push(`口径矛盾：可发布包 ${counts.publishable} > 总包数 ${counts.all}`);
    if (counts.withTypes > counts.all) problems.push(`口径矛盾：有 types 脚本的包 ${counts.withTypes} > 总包数 ${counts.all}`);

    return problems;
}

/** 主流程：读包 → 算口径 → 读文本 → 自检 → 判据 → 打印 / 退出码 */
export function main()
{
    const root = process.cwd();
    const packages = collectPackages(root);
    const counts = computeCounts(packages);
    /** @type {Record<string, string | undefined>} */
    const texts = {};

    for (const file of SCAN_FILES) texts[file] = existsSync(resolve(root, file)) ? readFileSync(resolve(root, file), 'utf8') : undefined;

    console.log('--- 包数量写死数字门禁（issue #593）---');
    console.log(`  扫描 ${SCAN_FILES.length} 个文件 / packages 下 ${counts.all} 个包`);
    console.log(`  口径：可发布 ${counts.publishable} / @feng3d/* ${counts.scoped}（别名可覆盖 ${counts.alias}） / 有 types 脚本 ${counts.withTypes} / 有 build 脚本 ${counts.withBuild}`);

    // 包名唯一 + 别名映射自证（`packages/$1/src/index.ts` 按目录名拼路径）
    const names = packages.map((one) => one.name);
    const duplicated = names.filter((name, index) => names.indexOf(name) !== index);
    const aliasMismatch = packages.filter((one) => one.name.startsWith('@feng3d/') && one.name.slice('@feng3d/'.length) !== one.dir);
    const wiringProblems = [];

    if (duplicated.length > 0) wiringProblems.push(`包名重复：${duplicated.join(' / ')}`);
    if (aliasMismatch.length > 0) wiringProblems.push(`包名末段与目录名不一致（vitest 别名按目录名拼路径会指到不存在的文件）：${aliasMismatch.map((one) => `${one.name} → packages/${one.dir}`).join(' / ')}`);

    const selfProblems = selfTest(texts, counts);

    if (wiringProblems.length > 0 || selfProblems.length > 0)
    {
        console.error('\n❌ 门禁自检失败：');
        for (const one of [...wiringProblems, ...selfProblems]) console.error(`  · ${one}`);
        process.exit(1);
    }

    const { problems, notes } = evaluate(texts, counts);

    for (const note of notes) console.log(`  PASS  ${note}`);

    if (problems.length > 0)
    {
        console.error(`\n❌ 包数量表述与实测不一致（${problems.length} 项）：`);
        for (const one of problems) console.error(`  · ${one}`);
        console.error('\n口径与扩容方式见本脚本文件头；要么改成实测数字，要么改成不写数字的表述（推荐）。');
        process.exit(1);
    }

    console.log(`\n✅ 包数量表述全部与实测一致（${notes.length} 条现状断言，${EXEMPTIONS.length} 条历史/不同口径豁免）`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main();
