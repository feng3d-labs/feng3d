#!/usr/bin/env node
/**
 * 构建 feng3d 虚拟几何（docsify）文档站静态产物。
 *
 * ## 为什么是「同步 + 重写」而不是手工复制
 *
 * 仓库 `docs/` 是文档的**单一事实源**；`docs-site/` 只保存 docsify 外壳与站点专属文件
 * （`index.html`、`_sidebar.md`、`_navbar.md`、`_coverpage.md`、首页 `README.md`、样式与插件）。
 * 构建脚本把 `docs/**` 同步到产物 `docs/`，并把 Markdown 链接改写为 docsify 可路由的形式：
 *
 * - 文档树内部的 `.md` 链接 → docsify 根相对路由（去掉 `./`/`../`，保留 `#anchor`）。
 *   docsify 的链接编译器**不会**按当前页面目录解析相对路径（实测 `sub/a.md` 在嵌套页会变成
 *   根路由），所以必须在构建期归一化为「相对 docs 根」。
 * - 文档树内部图片 → 保留相对当前页面的路径（docsify 图片按当前路由目录解析，源文件相对路径正好成立）。
 * - 指向仓库根 / 其他包 / 脚本 / `.github` / 非 `.md` 资产（如 `LICENSE`、`benchmarks/*.json`）
 *   的链接 → 指向 GitHub 仓库对应 blob/tree URL（避免把外部文件复制进站点、也不产生死链）。
 * - 外部链接、协议相对链接、纯页内锚点保持不变。
 *
 * docsify 运行时直接复用仓库已有依赖 `packages/feng3d.com/libs`（docsify、theme、search 插件、
 * prismjs 组件），不在仓库里复制第二份运行时；产物写到 `tmp/docs-site-dist`（`tmp/` 已 gitignore）。
 *
 * ## 用法
 *
 * ```bash
 * node scripts/build-docs-site.mjs                 # 输出 tmp/docs-site-dist
 * node scripts/build-docs-site.mjs --out <目录>     # 自定义输出目录
 * ```
 *
 * 本脚本只做本地构建（不部署、不发布、不访问网络）；对外部署由 `.github/workflows/pages.yml`
 * 构建并组装到 Pages 的 `/docs-site/` 子路径（#1064，2026-12-22 负责人授权部署）
 * （见 docs/virtual-mesh-docs-site.md 与 docs/virtual-mesh-release.md）。
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const SITE_SOURCE_DIR = join(ROOT, 'docs-site');
export const DOCS_SOURCE_DIR = join(ROOT, 'docs');
export const VENDOR_LIBS_DIR = join(ROOT, 'packages', 'feng3d.com', 'libs');
export const DEFAULT_OUT_DIR = join(ROOT, 'tmp', 'docs-site-dist');

/** 仓库 GitHub 地址与链接基准分支（文档站内指向仓库文件的链接统一用 master）。 */
export const REPO_URL = 'https://github.com/feng3d-labs/feng3d';
export const REPO_REF = 'master';

/** docs-site/ 站点专属外壳文件（必须存在，不来自 docs/）。 */
export const SITE_SHELL_FILES = ['index.html', '_sidebar.md', '_navbar.md', '_coverpage.md', 'README.md'];

/** 构建产物里必需的运行时/站点文件（相对产物根）。 */
export const REQUIRED_OUTPUT_FILES = [
    'index.html',
    '.nojekyll',
    ...['README.md', 'docs-center.md', '_sidebar.md', '_navbar.md', '_coverpage.md'].map((name) => ['docs', name].join('/')),
    'libs/docsify/lib/docsify.min.js',
    'libs/docsify/lib/plugins/search.min.js',
    'libs/docsify/lib/themes/vue.css',
    'libs/docsify/lib/themes/dark.css',
    'assets/docs-site.js',
    'assets/docs-site.css',
];

/** 站点首页固定为 docs/README.md；仓库 docs/README.md（全仓文档中心）同步为 `docs-center.md`。 */
export const SITE_HOMEPAGE_ROUTE = 'README';
export const DOCS_CENTER_ROUTE = 'docs-center';

/** 公开示例链接（GitHub Pages 主站 /preview/，文档站首页、导航与示例表必须指向这些有效地址）。 */
export const EXAMPLE_LINKS = [
    {
        key: 'preview',
        label: '预览验收入口',
        url: 'https://feng3d-labs.github.io/feng3d/preview/',
    },
    {
        key: 'demo',
        label: 'VirtualMeshDemo（运行时 / 画质调试）',
        url: 'https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshDemo.html',
    },
    {
        key: 'metrics',
        label: 'VirtualMeshMetricsDemo（指标与量化）',
        url: 'https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshMetricsDemo.html',
    },
    {
        key: 'streaming',
        label: 'VirtualMeshStreamingDemo（流式加载）',
        url: 'https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshStreamingDemo.html',
    },
    {
        key: 'world',
        label: 'VirtualMeshWorldDemo（多资产 PBR 世界包）',
        url: 'https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshWorldDemo.html',
    },
    {
        key: 'editor',
        label: '编辑器只读预览',
        url: 'https://feng3d-labs.github.io/feng3d/preview/editor/',
    },
];

/** 导航必须覆盖的文档（相对 docs/；缺失即文档站覆盖不完整）。 */
export const REQUIRED_DOC_PAGES = [
    'virtual-mesh-user-guide.md',
    'virtual-mesh-migration.md',
    'virtual-mesh-release.md',
    'virtual-mesh-docs-site.md',
    'virtual-mesh-streaming.md',
    'virtual-mesh-codec.md',
    'virtual-mesh-world.md',
    'virtual-mesh-quality.md',
    'virtual-mesh-editor.md',
    'virtual-mesh-runtime.md',
    'virtual-mesh-offline-pipeline.md',
    'virtual-mesh-tests.md',
    'virtual-mesh-ci-matrix.md',
    'virtual-mesh-benchmarks.md',
    'virtual-mesh-benchmark-thresholds.md',
    'virtual-mesh-same-asset.md',
    'virtual-mesh-sprint-report.md',
    'virtual-mesh-compliance.md',
    'virtual-mesh-prototype.md',
    'virtual-mesh-webgpu-spike.md',
    'releases/virtual-mesh-changelog.md',
    'ARCHITECTURE_V2.md',
    'CI.md',
    'README.md',
];

/** 侧边栏必须出现的导航分组/入口（文字关键词或目标文件其一命中即可）。 */
export const REQUIRED_NAV_COVERAGE = [
    { key: '快速开始', patterns: ['home.md', '快速开始'] },
    { key: '用户指南', patterns: ['virtual-mesh-user-guide.md'] },
    { key: '迁移', patterns: ['virtual-mesh-migration.md'] },
    { key: '流式', patterns: ['virtual-mesh-streaming.md'] },
    { key: '编码', patterns: ['virtual-mesh-codec.md'] },
    { key: '世界', patterns: ['virtual-mesh-world.md'] },
    { key: '画质', patterns: ['virtual-mesh-quality.md'] },
    { key: '编辑器', patterns: ['virtual-mesh-editor.md'] },
    { key: '测试', patterns: ['virtual-mesh-tests.md'] },
    { key: 'CI', patterns: ['CI.md', 'virtual-mesh-ci-matrix.md'] },
    { key: '基准', patterns: ['virtual-mesh-benchmarks.md', 'virtual-mesh-benchmark-thresholds.md'] },
    { key: '发布说明', patterns: ['virtual-mesh-release.md'] },
    { key: 'changelog', patterns: ['virtual-mesh-changelog.md'] },
    { key: '架构', patterns: ['ARCHITECTURE_V2.md'] },
    { key: '文档站', patterns: ['virtual-mesh-docs-site.md'] },
    { key: '示例链接', patterns: ['feng3d-labs.github.io/feng3d/preview/'] },
];

const toPosix = (p) => p.split(sep).join('/');

function walkFiles(dir, base = dir, out = [])
{
    for (const name of readdirSync(dir))
    {
        const abs = join(dir, name);
        const stat = statSync(abs);
        if (stat.isDirectory()) walkFiles(abs, base, out);
        else out.push(toPosix(relative(base, abs)));
    }
    return out.sort();
}

/** 归一化 docs 根内的相对路径；越出 docs 根返回 null。 */
function resolveInsideDocs(baseDir, target)
{
    const joined = posix.normalize(posix.join(baseDir, target));
    if (joined === '..' || joined.startsWith('../')) return null;
    return joined.replace(/^\.\//, '') || '';
}

/** 归一化仓库根内的相对路径（允许 .. 回到仓库根，越出仓库根返回 null）。 */
function resolveInsideRepo(repoDir, target)
{
    const joined = posix.normalize(posix.join(repoDir, target));
    if (joined === '..' || joined.startsWith('../')) return null;
    return joined.replace(/^\.\//, '');
}

function githubUrl(repoRel)
{
    const abs = join(ROOT, repoRel);
    const kind = existsSync(abs) && statSync(abs).isDirectory() ? 'tree' : 'blob';
    return `${REPO_URL}/${kind}/${REPO_REF}/${repoRel}`;
}

function splitSuffix(raw)
{
    const hashIndex = raw.indexOf('#');
    const beforeHash = hashIndex >= 0 ? raw.slice(0, hashIndex) : raw;
    const hash = hashIndex >= 0 ? raw.slice(hashIndex) : '';
    const queryIndex = beforeHash.indexOf('?');
    const pathPart = queryIndex >= 0 ? beforeHash.slice(0, queryIndex) : beforeHash;
    const query = queryIndex >= 0 ? beforeHash.slice(queryIndex) : '';

    return { pathPart, query, hash };
}

/**
 * 改写单个 Markdown 文本里的链接/图片。
 *
 * @param {string} text 原始 Markdown
 * @param {{ sourceRel: string, outPages: Set<string>, docsDir: string, mapDocsReadme?: boolean }} ctx
 *        sourceRel：该文件在 docs 输出里的相对路径（如 `adr/README.md`、`README.md`、`_sidebar.md`）；
 *        outPages：输出 docs/ 下已存在的页面集合（含站点首页 README.md 与 docs-center.md）；
 *        docsDir：仓库 docs/ 源目录；
 *        mapDocsReadme：为 true 时（来自仓库 docs/ 的文件）把指向 docs/README.md 的链接改到 docs-center.md。
 * @returns {{ text: string, rewritten: number, externalized: number }} 改写结果
 */
export function rewriteMarkdownLinks(text, ctx)
{
    const { sourceRel, outPages, docsDir, mapDocsReadme = false } = ctx;
    const sourceRepoRel = `docs/${sourceRel}`;
    const baseDir = posix.dirname(sourceRel) === '.' ? '' : posix.dirname(sourceRel);
    const repoDir = sourceRepoRel.includes('/') ? posix.dirname(sourceRepoRel) : 'docs';
    let rewritten = 0;
    let externalized = 0;

    const linkRe = /(!?)\[([^\]]*)\]\(([^)\s]+)((?:\s+(?:"[^"]*"|'[^']*'))?)\)/g;
    const out = text.replace(linkRe, (full, bang, label, rawTarget, titlePart) =>
    {
        const isImage = bang === '!';
        if (/^([a-z][a-z0-9+.-]*:|\/\/|#)/i.test(rawTarget)) return full;

        const { pathPart, query, hash } = splitSuffix(rawTarget);
        if (!pathPart) return full;
        const decoded = decodeURIComponent(pathPart);

        if (isImage)
        {
            // 图片：docs 树内保留相对当前页面的路径（docsify 按当前路由目录解析）；树外指向 GitHub raw。
            const inside = resolveInsideDocs(baseDir, decoded);
            const insideAbs = inside !== null ? join(join(docsDir, baseDir), decoded) : null;
            if (inside !== null && existsSync(insideAbs))
            {
                const rel = posix.normalize(posix.join(baseDir, decoded));
                return `${bang}[${label}](${rel}${query}${hash}${titlePart})`;
            }
            const repoRel = resolveInsideRepo(repoDir, decoded);
            if (repoRel !== null)
            {
                externalized++;
                return `${bang}[${label}](https://raw.githubusercontent.com/feng3d-labs/feng3d/${REPO_REF}/${repoRel}${titlePart})`;
            }
            return full;
        }

        // 普通链接：docs 树内的 .md → docsify 根相对路由；其余（目录/非 md/仓库其他文件）→ GitHub。
        const inside = resolveInsideDocs(baseDir, decoded);
        if (inside !== null && decoded.endsWith('.md') && (outPages.has(inside) || existsSync(join(docsDir, inside))))
        {
            rewritten++;
            const mapped = mapDocsReadme && inside === 'README.md' ? 'docs-center.md' : inside;
            const encoded = mapped.split('/').map((seg) => encodeURIComponent(seg)).join('/');
            return `[${label}](${encoded}${query}${hash}${titlePart})`;
        }
        if (inside !== null && !decoded.endsWith('.md') && existsSync(join(docsDir, inside)))
        {
            externalized++;
            return `[${label}](${githubUrl(`docs/${inside}`)}${titlePart})`;
        }
        if (inside !== null && existsSync(join(docsDir, inside)))
        {
            // 目录链接（如 docs/migrations/）：docsify 不能列目录，指向 GitHub tree。
            externalized++;
            return `[${label}](${githubUrl(`docs/${inside}`)}${titlePart})`;
        }

        const repoRel = resolveInsideRepo(repoDir, decoded);
        if (repoRel !== null)
        {
            externalized++;
            const suffix = decoded.endsWith('/') && !repoRel.endsWith('/') ? '/' : '';
            return `[${label}](${githubUrl(repoRel)}${suffix}${titlePart})`;
        }
        return full;
    });

    return { text: out, rewritten, externalized };
}

/**
 * 构建文档站静态产物。
 *
 * @param {{ outDir?: string, quiet?: boolean }} [options] 构建选项
 * @returns {{ outDir: string, pages: string[], assets: number, special: string[], stats: { docsRewritten: number, docsExternalized: number } }}
 */
export function buildDocsSite(options = {})
{
    const outDir = resolve(options.outDir || DEFAULT_OUT_DIR);

    for (const name of SITE_SHELL_FILES)
    {
        const abs = join(SITE_SOURCE_DIR, name);
        if (!existsSync(abs)) throw new Error(`docs-site 缺少必需文件：${toPosix(relative(ROOT, abs))}`);
    }
    if (!existsSync(VENDOR_LIBS_DIR)) throw new Error('缺少 docsify 运行时依赖目录 packages/feng3d.com/libs');

    rmSync(outDir, { recursive: true, force: true });
    mkdirSync(outDir, { recursive: true });

    // 1) 复制 docsify 运行时（复用 packages/feng3d.com/libs，不复制第二份到仓库）
    cpSync(VENDOR_LIBS_DIR, join(outDir, 'libs'), { recursive: true });
    // 主题 CSS 顶部带 Google Fonts @import：产物里剥离外部字体请求，保证本地/离线与 headless 校验自包含（回退系统 sans-serif）
    for (const rel of ['libs/docsify/lib/themes/vue.css', 'libs/docsify/lib/themes/dark.css'])
    {
        const abs = join(outDir, rel);
        if (!existsSync(abs)) continue;
        const raw = readFileSync(abs, 'utf8');
        const cleaned = raw.replace(/@import\s+url\(["']https:\/\/fonts\.googleapis\.com[^"']*["']\);/g, '');
        if (cleaned !== raw) writeFileSync(abs, cleaned, 'utf8');
    }

    // 2) 站点专属外壳：index.html、assets/*、首页与 docsify 特殊文件
    cpSync(join(SITE_SOURCE_DIR, 'index.html'), join(outDir, 'index.html'));
    cpSync(join(SITE_SOURCE_DIR, 'assets'), join(outDir, 'assets'), { recursive: true });
    writeFileSync(join(outDir, '.nojekyll'), '', 'utf8');

    const docsOutDir = join(outDir, 'docs');
    mkdirSync(docsOutDir, { recursive: true });

    // 3) 先确定输出页面集合（仓库 docs/ .md，其中 README.md 输出为 docs-center.md；再加站点首页 README.md）
    const docFiles = walkFiles(DOCS_SOURCE_DIR);
    const docPages = docFiles.filter((f) => f.endsWith('.md')).map((f) => (f === 'README.md' ? 'docs-center.md' : f));
    const outPages = new Set([...docPages, 'README.md']);

    let docsRewritten = 0;
    let docsExternalized = 0;
    let assetCount = 0;
    const pageTitles = [];

    // 4) 同步 docs/（Markdown 重写；其余资产原样复制）；仓库 docs/README.md 输出为文档中心 `docs-center.md`
    for (const rel of docFiles)
    {
        const src = join(DOCS_SOURCE_DIR, rel);
        const outRel = rel === 'README.md' ? 'docs-center.md' : rel;
        const dest = join(docsOutDir, outRel);
        mkdirSync(dirname(dest), { recursive: true });
        if (rel.endsWith('.md'))
        {
            const raw = readFileSync(src, 'utf8');
            const { text, rewritten, externalized } = rewriteMarkdownLinks(raw, {
                sourceRel: outRel,
                outPages,
                docsDir: DOCS_SOURCE_DIR,
                mapDocsReadme: true,
            });
            docsRewritten += rewritten;
            docsExternalized += externalized;
            writeFileSync(dest, text, 'utf8');
            const titleMatch = raw.match(/^#\s+(.+)$/m);
            pageTitles.push({ route: outRel.replace(/\.md$/, ''), title: titleMatch ? titleMatch[1].trim() : outRel });
        }
        else
        {
            cpSync(src, dest);
            assetCount++;
        }
    }

    // 5) 站点专属 Markdown：站点首页 docs/README.md + _sidebar/_navbar/_coverpage
    const specialSources = [
        ['README.md', 'README.md'],
        ['_sidebar.md', '_sidebar.md'],
        ['_navbar.md', '_navbar.md'],
        ['_coverpage.md', '_coverpage.md'],
    ];
    const special = [];
    let sidebarText = '';
    let navbarText = '';
    for (const [srcName, outRel] of specialSources)
    {
        const raw = readFileSync(join(SITE_SOURCE_DIR, srcName), 'utf8');
        const { text, rewritten, externalized } = rewriteMarkdownLinks(raw, { sourceRel: outRel, outPages, docsDir: DOCS_SOURCE_DIR });
        docsRewritten += rewritten;
        docsExternalized += externalized;
        writeFileSync(join(docsOutDir, outRel), text, 'utf8');
        special.push(`docs/${outRel}`);
        if (outRel === '_sidebar.md') sidebarText = text;
        if (outRel === '_navbar.md') navbarText = text;
        if (outRel === 'README.md')
        {
            const titleMatch = raw.match(/^#\s+(.+)$/m);
            pageTitles.push({ route: 'README', title: titleMatch ? titleMatch[1].trim() : 'README' });
        }
    }

    // 5.1) 嵌套目录页面（如 docs/releases/virtual-mesh-changelog）会触发 docsify 读取该目录的
    // _sidebar.md / _navbar.md（不存在会在浏览器控制台产生 404）；为含 .md 的子目录生成同一份
    // 侧边栏/导航栏副本（来自站点单一源，产物内生成、不入库），杜绝 404。
    const docsSubDirs = new Set();
    for (const rel of docFiles.filter((f) => f.endsWith('.md')))
    {
        const outRel = rel === 'README.md' ? 'docs-center.md' : rel;
        const dir = posix.dirname(outRel);
        if (dir !== '.') docsSubDirs.add(dir);
    }
    for (const dir of [...docsSubDirs].sort())
    {
        const absDir = join(docsOutDir, dir);
        mkdirSync(absDir, { recursive: true });
        writeFileSync(join(absDir, '_sidebar.md'), sidebarText, 'utf8');
        writeFileSync(join(absDir, '_navbar.md'), navbarText, 'utf8');
    }

    // 6) 站点清单（供校验脚本与审计核对；不含时间戳，保证构建确定性）
    const manifest = {
        generator: 'scripts/build-docs-site.mjs',
        source: 'docs/ + docs-site/',
        homepage: 'docs/README.md',
        special,
        pages: pageTitles.sort((a, b) => a.route.localeCompare(b.route)),
        assets: assetCount,
        exampleLinks: EXAMPLE_LINKS.map((item) => ({ key: item.key, label: item.label, url: item.url })),
    };
    writeFileSync(join(outDir, 'site-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

    const result = {
        outDir,
        pages: pageTitles.map((p) => p.route),
        assets: assetCount,
        special,
        stats: { docsRewritten, docsExternalized },
    };
    if (!options.quiet)
    {
        const relOut = toPosix(relative(ROOT, outDir)) || outDir;
        console.log(`文档站构建完成：${relOut}（页面 ${result.pages.length}、站点专属 ${special.length}、复制资产 ${assetCount}；链接重写 ${docsRewritten}、外链化 ${docsExternalized}）`);
    }

    return result;
}

function parseArgs(argv)
{
    const opts = {};
    for (let i = 0; i < argv.length; i++)
    {
        const arg = argv[i];
        if (arg === '--out')
        {
            opts.outDir = argv[++i];
            if (!opts.outDir) throw new Error('--out 需要一个目录参数');
        }
        else if (arg === '--quiet')
        {
            opts.quiet = true;
        }
        else if (arg === '--help' || arg === '-h')
        {
            console.log('用法：node scripts/build-docs-site.mjs [--out <目录>] [--quiet]');
            process.exit(0);
        }
        else
        {
            throw new Error(`未知参数：${arg}`);
        }
    }
    return opts;
}

function main()
{
    try
    {
        buildDocsSite(parseArgs(process.argv.slice(2)));
    }
    catch (error)
    {
        console.error(`文档站构建失败：${error && error.message ? error.message : error}`);
        process.exit(1);
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
{
    main();
}
