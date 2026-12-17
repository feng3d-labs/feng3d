#!/usr/bin/env node
/**
 * **重复实现 / 孤儿副本门禁**（issue #596）。
 *
 * ## 它防的是什么
 *
 * 仓库根目录 `src/` 曾是 monorepo 化之前的引擎源码。`d160dd221` 把 `src/*` 移到
 * `packages/feng3d/src` 之后，它本该消失；但 `f4f28533e` 合并 GitHub master 时按「保留两侧」
 * 解决了冲突，把整套旧 `src/`（426 files / 63253 insertions）又带了回来，且**安静存在了两个月**：
 * 它不在 `workspaces` 里，不被 lint / 类型检查 / 构建 / 测试 / CI 覆盖，全仓也没有任何引用。
 * 后果不是「多几个文件」，而是检索会搜到早已废弃的那一份、重构会误改另一份、
 * 「哪份是生效实现」需要考古才能回答。
 *
 * 这些 `src/` 文件已被整体删除（迁移完整性核对记录见 issue #595）。本脚本是**防复发门禁**：
 * 同一类「多份实现」再出现时，必须在 PR 阶段就变红，而不是靠下一个人恰好搜到。
 *
 * ## 四条判据
 *
 * | # | 判据 | 判定 |
 * |---|---|---|
 * | 1 | 根目录不得再出现 `src/` | `<仓库根>/src` 存在（目录或文件）即失败；**空目录也失败**（不必等文件入库） |
 * | 2 | 一级目录必须是「已知合法目录」或 npm 包源码 | 仓库根一级目录若含源码文件却不在 `ALLOWED_ROOT_DIRS` 里，报「孤儿源码目录」——典型形态是 `old-src/` / `legacy/` 这类搬家遗留副本 |
 * | 3 | 同名 feature 文件不得同时存在于「非包目录」与 `packages/<包>/src` | 比较**父目录名 + 文件名**（如 `math/Vector3D.ts`）与仓库根文件名；命中即失败。`index.*` 这类 barrel 与 `*.d.ts` 声明文件不参与比较（同名是常态，不是重复实现） |
 * | 4 | `packages/<包>/src` 内不得成片出现「内容完全相同」的实现 | 对 `.ts/.tsx/.mts/.cts`（≥300 字节，排除 `*.spec.ts` / `*.test.ts` / `*.d.ts` / `index.*`）算 sha256；≤3 组只警告，>3 组或加 `--strict-identical` 才失败（**谨慎，避免误红**：少量同内容文件可能是搬运/占位，需人工判断） |
 *
 * 判据 2 与 3 的分工：判据 2 管「目录整体就是孤儿」，判据 3 管「目录本身合法、但里面藏了
 * 一份与包内同名同路径的实现」（例如有人把旧 `src/math/Vector3D.ts` 塞进 `e2e/` 或 `scripts/`）。
 *
 * ## 白名单（扩容方式）
 *
 * - **合法一级目录**：`ALLOWED_ROOT_DIRS`。新增仓库级目录（如 `benchmarks/`）时在这里登记，
 *   值必须写中文理由；判据 2 只按目录名判断，不按内容猜测。
 * - **允许的同名/同内容重复**：`DUPLICATE_PATH_ALLOWLIST`。条目形如
 *   `{ prefix: 'docs/archive/', reason: '……' }`：以 `/` 结尾按目录前缀匹配，否则按精确文件路径匹配。
 *   典型对象是 `docs/archive/` 下的历史着色器样本——它们**有意**按原相对路径归档（AGENTS.md §9），
 *   与 `packages/feng3d/src` 里的 TSL／GLSL 同名不是重复实现。
 * - **同内容重复的阈值**：`IDENTICAL_WARN_LIMIT`（默认 3 组）。
 *
 * 白名单不是「关掉判据」：每条都必须有理由，且只影响判据 3 / 4，根目录 `src/` 永远不允许存在。
 *
 * ## 改坏即红（自证）
 *
 * 脚本**每次启动先跑内置合成样例自检**（`runSelfCheck`，10 条），覆盖「该报的报、不该报的不报」：
 * 正常树 / 根 `src/` / 同名重复 / 白名单 / 孤儿目录 / barrel 误报 / 同内容警告 / 同内容超限 /
 * 扫描量自证 / 白名单与目录清单自身有效。任何一条不符合预期即 `exit 1`，不会带着坏掉的判据去扫仓库。
 * 退出码回归另见 `scripts/test/duplicateImplementations.spec.ts`（临时仓库 + 真实子进程）。
 *
 * ## 用法
 *
 * ```bash
 * node scripts/check-duplicate-implementations.mjs                 # CI / prelint:ci 用；命中即失败
 * node scripts/check-duplicate-implementations.mjs --self-test     # 只跑判据自检（不扫仓库）
 * node scripts/check-duplicate-implementations.mjs --strict-identical  # 同内容重复 1 组即失败
 * node scripts/check-duplicate-implementations.mjs --root <目录>    # 扫指定仓库（git archive / 临时检出）
 * ```
 *
 * 进 CI 的方式：挂在根 `package.json` 的 `prelint:ci` 钩子上（`npm run lint:ci` 会先跑它），
 * 与其它门禁同一条路——本仓惯例是门禁优先走 `prelint:ci`，而不是改 `.github/workflows/**`
 * （推送 workflow 需要额外 scope）。
 *
 * 判据实现在 `evaluate()` 里并导出：它不读文件系统（文件清单与 `readFile` 由调用方注入），
 * 因此自带自检与单测都能直接喂合成树。
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

/** 判据版本（自检输出用，改判据时一并更新，便于从日志区分口径） */
const GATE_VERSION = 1;

/** 允许出现在仓库根的一级目录（按名字；值必须写理由） */
const ALLOWED_ROOT_DIRS = new Map([
    ['packages', 'npm workspace 根；源码按约定放在 packages/<包>/src，由判据 3 覆盖'],
    ['scripts', '仓库级门禁、生成器与工具脚本（含 scripts/test）'],
    ['tools', '仓库级离线工具链目录（#1053：tools/vgm-builder C++ 虚拟几何构建器 + tools/vgm-offline 打包/校验脚本；非 npm 包、不参与运行时构建，说明见 docs/virtual-mesh-offline-pipeline.md）'],
    ['docs', '文档、归档样本与迁移记录'],
    ['docs-site', 'docsify 文档站源（#1064 Phase B）：静态站点外壳/导航/首页/样式与浏览器插件（index.html、_sidebar.md、_navbar.md、_coverpage.md、assets/ 等）；不参与 npm 发布/运行时构建，构建产物由 scripts/build-docs-site.mjs 生成到 tmp/docs-site-dist（复用 packages/feng3d.com/libs），站内页面与链接由 scripts/check-docs-site.mjs 校验，说明见 docs/virtual-mesh-docs-site.md'],
    ['e2e', 'Playwright 端到端用例与视觉基线配置'],
    ['.github', 'GitHub workflow 与 issue 模板'],
    ['.vscode', '编辑器共享配置'],
    ['.verify', '视觉回归基线 PNG 与取证产物'],
    ['.git', 'Git 元数据'],
    ['node_modules', '依赖产物（不入库）'],
    ['coverage', '覆盖率产物（不入库）'],
    ['dist', '构建产物（不入库）'],
    ['lib', '构建产物（不入库）'],
    ['public', '构建产物（不入库）'],
    ['tmp', '本地临时目录（不入库，PR 正文等放这里）'],
    ['.cache', '工具缓存（不入库）'],
    ['.temp', '临时目录（不入库）'],
    ['.nyc_output', '覆盖率中间产物（不入库）'],
    ['.playwright-mcp', 'Playwright 截图输出（不入库）'],
    ['test-results', 'Playwright 运行结果（不入库）'],
]);

/** 递归扫描时整棵跳过的目录名（体积大 / 非源码 / 不入库） */
const SKIP_DIR_NAMES = new Set(['node_modules', 'dist', 'lib', 'public', '.git', 'coverage', 'tmp', '.cache', '.temp', '.nyc_output', '.playwright-mcp', 'test-results', '.verify']);

/** 视为「源码」的扩展名（只有这些文件会让一个目录被当成源码树） */
const SOURCE_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs', '.vue', '.glsl', '.wgsl']);

/**
 * 判据 3 不参与比较的通用文件名。
 *
 * 这些名字在几乎每个包里都存在（`packages/<包>/src/index.ts`，同名会重复出现几十次），且通常只是
 * barrel / 入口声明——「同名」是结构常态，不是第二份实现。把实现级文件（如 `Vector3D.ts`）
 * 留在这里判，才不会让门禁一上来就被 24 条误报淹没。
 */
const GENERIC_BASENAMES = new Set(['index.ts', 'index.tsx', 'index.mts', 'index.cts', 'index.js', 'index.mjs', 'index.cjs', 'index.d.ts', 'mod.ts', 'mod.js']);

/**
 * 允许「同名 / 同内容」的路径白名单。
 *
 * `prefix` 以 `/` 结尾表示目录前缀，否则表示精确文件路径；`reason` 必填。
 * 只豁免判据 3 / 4——根目录 `src/` 没有任何豁免。
 */
const DUPLICATE_PATH_ALLOWLIST = [
    {
        prefix: 'docs/archive/',
        reason: '历史 GLSL 参考样本（AGENTS.md §9）：有意按原相对路径归档供对照，不参与构建、不进发布包，与 packages/feng3d/src 同名不是第二份实现',
    },
];

/** 判据 4 的警告阈值：≤ 该组数只警告，超过才失败 */
const IDENTICAL_WARN_LIMIT = 3;

/** 判据 4 只统计「实现文件」：这些扩展名 + 最小字节数 */
const IDENTICAL_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts']);
const IDENTICAL_MIN_BYTES = 300;

/**
 * 判断路径是否位于 `packages/<包>/src` 下。
 *
 * @param {string} file 仓库根相对路径（正斜杠）
 * @returns {boolean} 是则 true
 */
function isPackageSrcFile(file)
{
    return /^packages\/[^/]+\/src\//.test(file);
}

/**
 * 往 `Map<string, string[]>` 里追加，保持首次出现顺序。
 *
 * @param {Map<string, string[]>} map 目标表
 * @param {string} key 键
 * @param {string} value 值
 * @returns {void}
 */
function pushMap(map, key, value)
{
    const list = map.get(key);

    if (list) list.push(value);
    else map.set(key, [value]);
}

/**
 * 路径是否命中白名单。
 *
 * @param {string} file 仓库根相对路径（正斜杠）
 * @returns {boolean} 命中则 true
 */
function isAllowlisted(file)
{
    return DUPLICATE_PATH_ALLOWLIST.some((entry) => (entry.prefix.endsWith('/')
        ? file.startsWith(entry.prefix)
        : file === entry.prefix));
}

/**
 * 判据 3 的「feature 键」：父目录名 + 文件名。
 *
 * 例：`packages/feng3d/src/math/Vector3D.ts` 与 `old-src/math/Vector3D.ts` 都是
 * `math/Vector3D.ts`——路径前缀不同，但父目录与文件名同时相同，是典型的「第二份实现」。
 *
 * @param {string} file 仓库根相对路径（正斜杠）
 * @returns {string} feature 键
 */
function featureKey(file)
{
    return `${basename(dirname(file))}/${basename(file)}`;
}

/**
 * 判据 4 是否统计该文件。
 *
 * @param {string} file 仓库根相对路径（正斜杠）
 * @returns {boolean} 统计则 true
 */
function isIdenticalCandidate(file)
{
    const name = basename(file);

    if (!IDENTICAL_EXTS.has(extname(name).toLowerCase())) return false;
    if (name.endsWith('.d.ts')) return false;
    if (/\.(spec|test)\.[cm]?tsx?$/.test(name)) return false;
    if (GENERIC_BASENAMES.has(name)) return false;

    return true;
}

/**
 * 判据核心：不读文件系统，只吃「文件清单 + 可选的内容读取器」。
 *
 * @param {object} tree 合成树
 * @param {boolean} [tree.rootSrcExists] 仓库根是否存在 `src`
 * @param {string[]} [tree.topDirs] 仓库根一级目录名
 * @param {string[]} [tree.files] 全部源码文件的仓库根相对路径（正斜杠）
 * @param {(file: string) => (string | Buffer | null)} [tree.readFile] 读文件内容（判据 4 用）
 * @param {boolean} [tree.strictIdentical] 同内容重复 1 组即失败
 * @param {number} [tree.identicalWarnLimit] 警告阈值（默认 `IDENTICAL_WARN_LIMIT`）
 * @returns {{ errors: string[], warnings: string[], stats: object }} 判据结果
 */
export function evaluate({
    rootSrcExists = false,
    topDirs = [],
    files = [],
    readFile = () => null,
    strictIdentical = false,
    identicalWarnLimit = IDENTICAL_WARN_LIMIT,
} = {})
{
    const errors = [];
    const warnings = [];
    const packageFiles = files.filter(isPackageSrcFile);
    const nonPackageFiles = files.filter((file) => !isPackageSrcFile(file) && file.includes('/'));
    const rootFiles = files.filter((file) => !isPackageSrcFile(file) && !file.includes('/'));

    // ---------- 判据 1：根目录 src/ 不得存在 ----------
    if (rootSrcExists)
    {
        errors.push(
            '根目录 `src/` 又出现了（issue #596：它曾是搬家遗留的孤儿副本，426 个文件既不在 workspaces 里，'
            + '也不被 lint / 类型检查 / 构建 / 测试覆盖）。处置：删除它——已跟踪时 `git rm -r src`，'
            + '未跟踪时删掉该目录；新代码一律放进 `packages/<包>/src/`。历史版本可从 git 取回（见 issue #595）。',
        );
    }

    // ---------- 判据 2：一级目录必须是已知目录或 package 源码 ----------
    for (const dir of topDirs)
    {
        if (ALLOWED_ROOT_DIRS.has(dir) || dir === 'packages' || dir === 'src') continue;

        const dirFiles = files.filter((file) => file.startsWith(`${dir}/`));

        if (dirFiles.length === 0) continue;

        const sample = dirFiles.slice(0, 5).map((file) => `\`${file}\``).join('、');

        errors.push(
            `孤儿源码目录 \`${dir}/\`：含 ${dirFiles.length} 个源码文件（例如 ${sample}），`
            + '但它不在允许的一级目录清单里——这不是 npm 包，构建 / 类型检查 / 测试都不会覆盖它（issue #596）。'
            + '处置：删除它；确属仓库级目录时在脚本的 `ALLOWED_ROOT_DIRS` 里登记并写明理由。',
        );
    }

    // ---------- 判据 3：同名 feature 文件不得同时存在于非包目录与 packages/*/src ----------
    const pkgByFeature = new Map();
    const pkgByBasename = new Map();

    for (const file of packageFiles)
    {
        const name = basename(file);

        if (GENERIC_BASENAMES.has(name) || name.endsWith('.d.ts')) continue;

        pushMap(pkgByFeature, featureKey(file), file);
        pushMap(pkgByBasename, name, file);
    }

    const reportedPairs = new Set();

    /**
     * 记录一对「非包路径 → 包内路径」的重复（同一对只报一次）。
     *
     * @param {string} file 非包侧路径
     * @param {string} peer 包内路径
     * @param {string} label 报告前缀
     * @returns {void}
     */
    function reportPair(file, peer, label)
    {
        const pair = `${file}\u0000${peer}`;

        if (reportedPairs.has(pair)) return;

        reportedPairs.add(pair);
        errors.push(
            `${label}：\`${file}\` 与 \`${peer}\` 的父目录名与文件名都相同（${featureKey(peer)}）。`
            + '第二份副本无论是否被引用都会误导检索与重构（issue #596）；'
            + '处置：删除非包侧副本；确有归档需要时登记到 `DUPLICATE_PATH_ALLOWLIST` 并写明理由。',
        );
    }

    for (const file of nonPackageFiles)
    {
        const name = basename(file);

        if (GENERIC_BASENAMES.has(name) || name.endsWith('.d.ts') || isAllowlisted(file)) continue;

        for (const peer of pkgByFeature.get(featureKey(file)) ?? []) reportPair(file, peer, '同名文件同时存在于非包目录与 packages/*/src');
    }

    for (const file of rootFiles)
    {
        const name = basename(file);

        if (GENERIC_BASENAMES.has(name) || name.endsWith('.d.ts') || isAllowlisted(file)) continue;

        for (const peer of pkgByBasename.get(name) ?? []) reportPair(file, peer, '仓库根文件与 packages/*/src 下的文件同名');
    }

    // ---------- 判据 4：packages/*/src 内内容完全相同的实现 ----------
    const hashGroups = new Map();

    for (const file of packageFiles)
    {
        if (!isIdenticalCandidate(file)) continue;

        let content = null;

        try
        {
            content = readFile(file);
        }
        catch
        {
            // 读不到就跳过：判据 4 是「额外兜底」，不能因为单个文件读失败让整个门禁崩掉。
        }

        if (content === null || content === undefined) continue;

        const buffer = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');

        if (buffer.length < IDENTICAL_MIN_BYTES) continue;

        const hash = createHash('sha256').update(buffer).digest('hex');

        pushMap(hashGroups, hash, file);
    }

    const identicalGroups = [...hashGroups.entries()]
        .filter(([, list]) => list.length > 1)
        .filter(([, list]) => !list.every((file) => isAllowlisted(file)))
        .map(([hash, list]) => ({ hash, files: list.sort() }))
        .sort((a, b) => a.files[0].localeCompare(b.files[0]));

    if (identicalGroups.length > 0)
    {
        warnings.push(`同内容重复：${identicalGroups.length} 组文件内容完全相同（sha256 相同，路径不同），请人工确认是否为复制粘贴的第二份实现：`);
        identicalGroups.forEach((group) =>
        {
            warnings.push(`  · ${group.hash.slice(0, 12)}…：${group.files.map((file) => `\`${file}\``).join(' | ')}`);
        });

        if (strictIdentical || identicalGroups.length > identicalWarnLimit)
        {
            errors.push(
                `同内容重复超过阈值：${identicalGroups.length} 组 > ${identicalWarnLimit} 组（或启用了 --strict-identical）。`
                + '第二份逐字相同的实现会让重构只改到其中一份（issue #596）；'
                + '处置：合并为单一实现并让另一处 import 它；确属有意复制时登记 `DUPLICATE_PATH_ALLOWLIST`。',
            );
        }
    }

    // ---------- 扫描量自证：判据不在空集合上平凡通过 ----------
    if (packageFiles.length === 0)
    {
        errors.unshift(
            '扫描量自证失败：`packages/*/src` 下没有扫到任何源码文件——'
            + '当前工作目录不是仓库根，或扫描器坏了。否则判据 3 / 4 会在空集合上平凡通过。',
        );
    }

    return {
        errors,
        warnings,
        stats: {
            packageFiles: packageFiles.length,
            nonPackageFiles: nonPackageFiles.length,
            rootFiles: rootFiles.length,
            identicalGroups: identicalGroups.length,
        },
    };
}

/**
 * 内置合成样例自检：判据写坏时「该报的没报 / 不该报的报了」都会在这里变红。
 *
 * @returns {{ total: number, passed: number, problems: string[] }} 自检结果
 */
export function runSelfCheck()
{
    const cleanPackage = 'packages/feng3d/src/math/Vector3D.ts';
    const longText = `// 合成样例：用于判据 4 的重复实现检测\n${'export const sample = 1;\n'.repeat(20)}`;
    const makeIdenticalGroup = (index) => ([`packages/sample-a/src/copy-${index}a.ts`, `packages/sample-a/src/copy-${index}b.ts`]);
    const identicalContent = (file) =>
    {
        const matched = /copy-(\d+)[ab]\.ts$/.exec(file);

        return matched ? `// 第 ${matched[1]} 组\n${longText}` : '// 独一无二的实现\n';
    };

    const cases = [
        {
            name: '正常树（包源码 + 合法一级目录 + 仓库根配置）→ 绿',
            tree: {
                topDirs: ['packages', 'docs', 'scripts', 'e2e', '.github'],
                files: [cleanPackage, 'scripts/check-x.mjs', 'e2e/a.spec.ts', 'vitest.config.ts'],
            },
            check: (result) => result.errors.length === 0 && result.warnings.length === 0,
        },
        {
            name: '根目录 src/ 回来 → 红，并带 issue #596 背景',
            tree: {
                rootSrcExists: true,
                topDirs: ['packages', 'src'],
                files: [cleanPackage],
            },
            check: (result) => result.errors.some((one) => one.includes('issue #596') && one.includes('`src/`')),
        },
        {
            name: '同名 feature 文件同时存在于 e2e/ 与 packages/*/src → 红',
            tree: {
                topDirs: ['packages', 'e2e'],
                files: [cleanPackage, 'e2e/math/Vector3D.ts'],
            },
            check: (result) => result.errors.some((one) => one.includes('e2e/math/Vector3D.ts') && one.includes(cleanPackage)),
        },
        {
            name: '白名单目录（docs/archive/）命中同名 → 不误报',
            tree: {
                topDirs: ['packages', 'docs'],
                files: ['packages/feng3d/src/materials/Foo.glsl', 'docs/archive/shaders/feng3d/materials/Foo.glsl'],
            },
            check: (result) => result.errors.length === 0,
        },
        {
            name: '孤儿源码目录（old-src/）→ 红，并报「孤儿源码目录」',
            tree: {
                topDirs: ['packages', 'old-src'],
                files: [cleanPackage, 'old-src/math/Vector3D.ts'],
            },
            check: (result) => result.errors.some((one) => one.includes('孤儿源码目录') && one.includes('old-src/')),
        },
        {
            name: 'barrel / 声明文件同名 → 不误报（index.ts 几乎每个包都有，是常态）',
            tree: {
                topDirs: ['packages', 'e2e'],
                files: ['packages/feng3d/src/index.ts', 'e2e/index.ts', 'index.ts', 'packages/feng3d/src/types.d.ts', 'types.d.ts'],
            },
            check: (result) => result.errors.length === 0,
        },
        {
            name: '同内容重复 1 组（未超阈值）→ 只警告、不红',
            tree: {
                topDirs: ['packages'],
                files: [cleanPackage, ...makeIdenticalGroup(1)],
                readFile: (file) => (file === cleanPackage ? '// 独有的实现\n' : longText),
            },
            check: (result) => result.errors.length === 0 && result.warnings.some((one) => one.includes('同内容重复')),
        },
        {
            name: '同内容重复 + --strict-identical → 红',
            tree: {
                topDirs: ['packages'],
                files: [cleanPackage, ...makeIdenticalGroup(1)],
                readFile: (file) => (file === cleanPackage ? '// 独有的实现\n' : longText),
                strictIdentical: true,
            },
            check: (result) => result.errors.some((one) => one.includes('同内容重复超过阈值')),
        },
        {
            name: '同内容重复超过警告阈值（4 组）→ 红',
            tree: {
                topDirs: ['packages'],
                files: [cleanPackage, ...makeIdenticalGroup(1), ...makeIdenticalGroup(2), ...makeIdenticalGroup(3), ...makeIdenticalGroup(4)],
                readFile: identicalContent,
            },
            check: (result) => result.errors.some((one) => one.includes('同内容重复超过阈值')),
        },
        {
            name: '扫描量自证：packages/*/src 为空 → 红（判据不许平凡通过）',
            tree: {
                topDirs: ['packages', 'docs'],
                files: ['docs/demo.ts'],
            },
            check: (result) => result.errors.some((one) => one.includes('扫描量自证失败')),
        },
    ];

    const problems = [];

    if (ALLOWED_ROOT_DIRS.size < 5)
    {
        problems.push(`ALLOWED_ROOT_DIRS 只有 ${ALLOWED_ROOT_DIRS.size} 条——目录清单被清空或读坏了`);
    }

    for (const [name, reason] of ALLOWED_ROOT_DIRS)
    {
        if (typeof reason !== 'string' || reason.trim() === '') problems.push(`ALLOWED_ROOT_DIRS 的 \`${name}\` 缺少中文理由`);
    }

    for (const entry of DUPLICATE_PATH_ALLOWLIST)
    {
        if (typeof entry.prefix !== 'string' || entry.prefix.trim() === '') problems.push('DUPLICATE_PATH_ALLOWLIST 有条目缺少 prefix');
        if (typeof entry.reason !== 'string' || entry.reason.trim() === '') problems.push(`DUPLICATE_PATH_ALLOWLIST 的 \`${entry.prefix}\` 缺少中文理由`);
    }

    let passed = 0;

    console.log(`--- 重复实现 / 孤儿副本门禁自检（v${GATE_VERSION}）---`);

    for (const item of cases)
    {
        let result;

        try
        {
            result = evaluate(item.tree);
        }
        catch (error)
        {
            problems.push(`${item.name}：判据抛出异常 ${String(error?.stack ?? error)}`);
            console.error(`  FAIL  ${item.name}（判据抛出异常）`);
            continue;
        }

        const ok = item.check(result);

        if (ok) passed += 1;
        else
        {
            problems.push(`${item.name}：实际 errors=${JSON.stringify(result.errors)}，warnings=${JSON.stringify(result.warnings)}`);
        }

        console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${item.name}`);
    }

    if (problems.length > 0)
    {
        console.error(`\n❌ 判据自检未通过（${cases.length - passed}/${cases.length} 条失败）：`);
        problems.forEach((one) => console.error(`  · ${one}`));
    }
    else
    {
        console.log(`✅ 判据自检通过（${passed}/${cases.length} 条合成样例；全部清单条目都有理由）`);
    }

    return { total: cases.length, passed, problems };
}

/**
 * 递归收集源码文件（返回仓库根相对路径，正斜杠）。
 *
 * @param {string} absDir 绝对路径
 * @param {string} relDir 仓库根相对目录（正斜杠；根为空串）
 * @param {string[]} out 累积器
 * @returns {void}
 */
function walkSourceFiles(absDir, relDir, out)
{
    let names;

    try
    {
        names = readdirSync(absDir);
    }
    catch
    {
        return;
    }

    for (const name of names)
    {
        if (SKIP_DIR_NAMES.has(name)) continue;

        const abs = join(absDir, name);
        let info;

        try
        {
            info = statSync(abs);
        }
        catch
        {
            continue;
        }

        const rel = relDir === '' ? name : `${relDir}/${name}`;

        if (info.isDirectory()) walkSourceFiles(abs, rel, out);
        else if (info.isFile() && SOURCE_EXTS.has(extname(name).toLowerCase())) out.push(rel);
    }
}

/**
 * 从真实仓库收集判据输入。
 *
 * @param {string} root 仓库根绝对路径
 * @returns {object} `evaluate()` 所需的树 + 包数
 */
export function collectTree(root)
{
    const topDirs = readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
    const files = [];
    const packagesDir = join(root, 'packages');
    const packageNames = existsSync(packagesDir)
        ? readdirSync(packagesDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
        : [];
    let packageCount = 0;

    for (const name of packageNames)
    {
        const src = join(packagesDir, name, 'src');

        if (!existsSync(src)) continue;

        packageCount += 1;
        walkSourceFiles(src, `packages/${name}/src`, files);
    }

    for (const name of topDirs)
    {
        if (name === 'packages' || name === 'src' || SKIP_DIR_NAMES.has(name)) continue;

        walkSourceFiles(join(root, name), name, files);
    }

    // 仓库根的单文件（如 vitest.config.ts）：不构成「目录」，但同样可能是第二份实现
    for (const entry of readdirSync(root, { withFileTypes: true }))
    {
        if (entry.isFile() && SOURCE_EXTS.has(extname(entry.name).toLowerCase())) files.push(entry.name);
    }

    return {
        root,
        rootSrcExists: existsSync(join(root, 'src')),
        topDirs,
        files,
        packageCount,
    };
}

/**
 * 解析命令行参数。
 *
 * @param {string[]} argv `process.argv.slice(2)`
 * @returns {{ help: boolean, selfTestOnly: boolean, strictIdentical: boolean, root: string | null, unknown: string[] }} 参数
 */
function parseArgs(argv)
{
    const parsed = { help: false, selfTestOnly: false, strictIdentical: false, root: null, unknown: [] };

    for (let index = 0; index < argv.length; index += 1)
    {
        const arg = argv[index];

        if (arg === '--help' || arg === '-h') parsed.help = true;
        else if (arg === '--self-test') parsed.selfTestOnly = true;
        else if (arg === '--strict-identical') parsed.strictIdentical = true;
        else if (arg === '--root')
        {
            index += 1;
            parsed.root = argv[index] ?? null;
        }
        else if (arg.startsWith('--root=')) parsed.root = arg.slice('--root='.length);
        else parsed.unknown.push(arg);
    }

    return parsed;
}

/**
 * 打印用法。
 *
 * @returns {void}
 */
function printUsage()
{
    console.log('用法：node scripts/check-duplicate-implementations.mjs [选项]');
    console.log('');
    console.log('  --self-test         只跑判据自检（不扫仓库）');
    console.log('  --strict-identical  同内容重复 1 组即失败（默认 ≤3 组只警告）');
    console.log('  --root <目录>       扫指定仓库根（默认 process.cwd()）');
    console.log('  -h, --help          显示本帮助');
}

/**
 * CLI 入口（返回退出码，不直接 `process.exit`，便于被单测 import）。
 *
 * @param {string[]} [argv] 参数
 * @returns {number} 退出码：0 通过；1 判据失败；2 参数错误
 */
export function main(argv = process.argv.slice(2))
{
    const args = parseArgs(argv);

    if (args.help)
    {
        printUsage();

        return 0;
    }

    if (args.unknown.length > 0)
    {
        console.error(`❌ 未知参数：${args.unknown.join(' ')}`);
        printUsage();

        return 2;
    }

    const selfCheck = runSelfCheck();

    if (selfCheck.problems.length > 0) return 1;

    if (args.selfTestOnly)
    {
        console.log(`✅ 判据自检通过，且未扫描仓库（--self-test，v${GATE_VERSION}）`);

        return 0;
    }

    const root = args.root ? resolve(args.root) : process.cwd();

    if (!existsSync(join(root, 'package.json')))
    {
        console.error(`❌ 找不到 ${join(root, 'package.json')}——--root / cwd 不是仓库根，拒绝在错误目录上给「通过」结论。`);

        return 1;
    }

    const tree = collectTree(root);
    const result = evaluate({
        rootSrcExists: tree.rootSrcExists,
        topDirs: tree.topDirs,
        files: tree.files,
        readFile: (file) => readFileSync(join(root, file.split('/').join(sep))),
        strictIdentical: args.strictIdentical,
    });

    console.log('--- 重复实现 / 孤儿副本扫描（issue #596）---');
    console.log(`  仓库根：${root}`);
    console.log(`  根目录 src/：${tree.rootSrcExists ? '存在（违规）' : '不存在'}`);
    console.log(`  一级目录 ${tree.topDirs.length} 个：${tree.topDirs.join(' / ')}`);
    console.log(`  packages/*/src：${tree.packageCount} 个包 / ${result.stats.packageFiles} 个源码文件`);
    console.log(`  非包目录：${result.stats.nonPackageFiles} 个源码文件；仓库根文件：${result.stats.rootFiles} 个`);

    if (result.warnings.length > 0)
    {
        console.warn(`\n⚠️ 有 ${result.warnings.length} 条警告（不阻塞，但请人工确认）：`);
        result.warnings.forEach((one) => console.warn(`  ${one}`));
    }

    if (result.errors.length > 0)
    {
        console.error(`\n❌ 发现 ${result.errors.length} 处重复实现 / 孤儿副本（issue #596）：`);
        result.errors.forEach((one) => console.error(`  · ${one}`));
        console.error('\n处置原则：一个 feature 只保留一份实现；旧副本删除，确有归档需要时登记白名单并写明理由。');

        return 1;
    }

    console.log(`✅ 重复实现 / 孤儿副本检查通过（共扫 ${result.stats.packageFiles + result.stats.nonPackageFiles + result.stats.rootFiles} 个源码文件）`);

    return 0;
}

// 只有直接运行才执行；被 scripts/test/ import 时零副作用。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
{
    process.exit(main());
}
