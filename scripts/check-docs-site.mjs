#!/usr/bin/env node
/**
 * 文档站（docsify）构建校验：离线静态检查 + 本地 HTTP 静态服务 headless 检查 + 示例链接可达性。
 *
 * ## 检查内容
 *
 * 1. **静态（默认，零浏览器/零网络依赖，CI 质量门禁使用）**
 *    - 构建产物必需文件齐全（index.html、docsify/search/theme 运行时、站点专属页、home/README/_sidebar/_navbar/_coverpage）；
 *    - docsify 配置齐全（basePath/homepage/loadSidebar/loadNavbar/coverpage/search/深色主题/插件）；
 *    - `docs/` 单一来源同步完整（仓库 docs/ 所有页面都在产物中，必需页面清单齐全，manifest 与产物一致）；
 *    - 站内 Markdown 链接/图片检查：内部 `.md` 必须是 docs 根相对路径且目标存在；不允许残留 `./`/`../` 内部链接；
 *      非图片的站内相对链接应已外链化为 GitHub URL；图片相对当前页面解析且目标存在；
 *    - 导航覆盖检查：`_sidebar.md` 覆盖快速开始/用户指南/迁移/流式/编码/世界/画质/编辑器/测试/CI/基准/发布说明/
 *      changelog/架构/文档站/示例链接；`_navbar.md` 与 `_coverpage.md` 关键入口齐全；
 *    - 首页关键章节与 6 个公开示例链接（GitHub Pages `/preview/`）齐全；
 *    - 产物中无本机盘符绝对路径（任务约束：不得出现本机 D 盘盘符 + 路径分隔符形式）。
 *
 * 2. **headless 浏览器（`--browser`）**
 *    - 启动本地 `127.0.0.1` 静态服务（仅本地验收，不是对外验收链接），用 Playwright headless Chromium/Chrome 打开；
 *    - 首页封面 → 首页内容 → 18 个关键页面（用户指南/迁移/发布/文档站/流式/编码/世界/画质/编辑器/测试/CI/CI 矩阵/
 *      基准/阈值/changelog/架构/文档中心）渲染、h1 非空、0 console error / 0 pageerror / 0 失败本地请求；
 *    - 侧边栏导航链接存在且 6 个公开示例链接出现在 DOM；
 *    - 搜索：输入查询并验证结果面板出现结果链接；
 *    - 深色主题切换：点击按钮切换 dark.css/vue.css 并验证 body.dark；
 *    - 上一页/下一页分页：`.docs-page-nav` 存在且链接可导航；
 *    - 可选 `--screenshots <目录>` 保存首页/关键页/搜索/深色主题截图并统计尺寸、非背景像素占比、平均亮度。
 *
 * 3. **示例链接可达性（`--online`）**
 *    - 对 6 个 GitHub Pages 公开示例 URL 逐一 GET，记录 HTTP 状态/字节数/耗时/UTC 时间；要求 200。
 *
 * ## 不做什么
 *
 * - **不部署、不发布**：本脚本只做本地构建与校验；对外部署由 `.github/workflows/pages.yml`
 *   在 master 合并后组装到 Pages `/docs-site/` 子路径（#1064，2026-12-22 负责人授权部署）
 *   （见 docs/virtual-mesh-docs-site.md）。静态模式不访问网络，适合挂 CI 门禁；`--online` 才访问公网示例地址。
 *
 * ## 用法
 *
 * ```bash
 * node scripts/check-docs-site.mjs                         # 静态校验（自动构建到 tmp/docs-site-dist）
 * node scripts/check-docs-site.mjs --browser               # + 本地 HTTP 服务 + headless 检查
 * node scripts/check-docs-site.mjs --browser --online --report-json tmp/docs-site-report.json \
 *      --screenshots tmp/docs-site-screens                 # + 示例链接 200 核对 + 报告 + 截图
 * node scripts/check-docs-site.mjs --serve --port 8080     # 构建并本地预览（Ctrl+C 结束）
 * ```
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
/* global document, location */
import {
    buildDocsSite,
    DEFAULT_OUT_DIR,
    DOCS_SOURCE_DIR,
    EXAMPLE_LINKS,
    REQUIRED_DOC_PAGES,
    REQUIRED_NAV_COVERAGE,
    REQUIRED_OUTPUT_FILES,
    SITE_SOURCE_DIR,
    SITE_SHELL_FILES,
} from './build-docs-site.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const toPosix = (p) => p.split(sep).join('/');

/** headless 校验的关键页面路由（与 _sidebar.md 导航一致）。 */
export const BROWSER_ROUTES = [
    { key: 'home', route: 'README', expect: 'feng3d 虚拟几何文档站' },
    { key: 'docs-center', route: 'docs-center', expect: '文档中心' },
    { key: 'user-guide', route: 'virtual-mesh-user-guide', expect: '虚拟几何用户指南' },
    { key: 'migration', route: 'virtual-mesh-migration', expect: '虚拟几何迁移与回退' },
    { key: 'release', route: 'virtual-mesh-release', expect: '虚拟几何发布与文档站点' },
    { key: 'docs-site', route: 'virtual-mesh-docs-site', expect: '虚拟几何文档站' },
    { key: 'streaming', route: 'virtual-mesh-streaming', expect: '流式' },
    { key: 'codec', route: 'virtual-mesh-codec', expect: '编解码' },
    { key: 'world', route: 'virtual-mesh-world', expect: '世界' },
    { key: 'quality', route: 'virtual-mesh-quality', expect: '画质' },
    { key: 'editor', route: 'virtual-mesh-editor', expect: '编辑器' },
    { key: 'tests', route: 'virtual-mesh-tests', expect: '测试' },
    { key: 'ci', route: 'CI', expect: 'CI' },
    { key: 'ci-matrix', route: 'virtual-mesh-ci-matrix', expect: 'CI' },
    { key: 'benchmarks', route: 'virtual-mesh-benchmarks', expect: '指标' },
    { key: 'benchmark-thresholds', route: 'virtual-mesh-benchmark-thresholds', expect: '基准' },
    { key: 'changelog', route: 'releases/virtual-mesh-changelog', expect: '变更记录' },
    { key: 'architecture', route: 'ARCHITECTURE_V2', expect: '架构' },
];

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.md': 'text/markdown; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
    '.csv': 'text/csv; charset=utf-8',
    '.glsl': 'text/plain; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
};

const LINK_RE = /(!?)\[([^\]]*)\]\(([^)\s]+)((?:\s+(?:"[^"]*"|'[^']*'))?)\)/g;
// 本机盘符路径（任务约束：文档/产物中不得出现本机 D 盘盘符绝对路径；C 盘系统目录示例不受此约束）
const LOCAL_PATH_RE = /(^|[^A-Za-z0-9_])[Dd]:[\\/]/;

function walkFiles(dir, base = dir, out = [])
{
    if (!existsSync(dir)) return out;
    for (const name of readdirSync(dir))
    {
        const abs = join(dir, name);
        const stat = statSync(abs);
        if (stat.isDirectory()) walkFiles(abs, base, out);
        else out.push(toPosix(relative(base, abs)));
    }
    return out.sort();
}

function splitTarget(raw)
{
    const hashIndex = raw.indexOf('#');
    const beforeHash = hashIndex >= 0 ? raw.slice(0, hashIndex) : raw;
    const hash = hashIndex >= 0 ? raw.slice(hashIndex) : '';
    const queryIndex = beforeHash.indexOf('?');
    const pathPart = queryIndex >= 0 ? beforeHash.slice(0, queryIndex) : beforeHash;
    const query = queryIndex >= 0 ? beforeHash.slice(queryIndex) : '';

    return { pathPart, query, hash };
}

function collectMarkdownLinks(text)
{
    const links = [];
    for (const match of text.matchAll(LINK_RE))
    {
        links.push({
            isImage: match[1] === '!',
            label: match[2],
            target: match[3],
            title: match[4] || '',
        });
    }
    return links;
}

/** 校验生成的 docs 目录内所有 Markdown 的内部链接/图片。 */
function checkSyncedMarkdownLinks(outDir)
{
    const docsOut = join(outDir, 'docs');
    const pages = walkFiles(docsOut).filter((f) => f.endsWith('.md'));
    const problems = [];
    let internalLinks = 0;
    let externalLinks = 0;
    let imageRefs = 0;
    for (const rel of pages)
    {
        const text = readFileSync(join(docsOut, rel), 'utf8');
        const pageDir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
        for (const link of collectMarkdownLinks(text))
        {
            const target = link.target;
            if (!target || /^([a-z][a-z0-9+.-]*:|\/\/|#)/i.test(target)) 
            {
                if (/^https?:\/\//i.test(target)) externalLinks++;
                continue;
            }
            const { pathPart } = splitTarget(target);
            if (!pathPart) continue;
            const decoded = decodeURIComponent(pathPart);
            if (link.isImage)
            {
                imageRefs++;
                if (/^\.{1,2}\//.test(decoded) || !decoded.includes('/'))
                {
                    const imagePath = join(docsOut, pageDir, decoded);
                    if (!existsSync(imagePath)) problems.push(`docs/${rel}: 图片目标不存在 -> ${target}`);
                }
                else
                {
                    // 生成器会把 docs 树外图片改为 https://raw.githubusercontent.com/...，相对路径按当前页目录解析
                    const imagePath = join(docsOut, pageDir, decoded);
                    if (!existsSync(imagePath)) problems.push(`docs/${rel}: 图片目标不存在 -> ${target}`);
                }
                continue;
            }
            internalLinks++;
            if (decoded.startsWith('./') || decoded.startsWith('../') || decoded.startsWith('/'))
            {
                problems.push(`docs/${rel}: 内部链接未归一化为 docs 根相对路径 -> ${target}`);
                continue;
            }
            if (!decoded.endsWith('.md'))
            {
                problems.push(`docs/${rel}: 非 .md 站内链接未外链化 -> ${target}`);
                continue;
            }
            if (!existsSync(join(docsOut, decoded)))
            {
                problems.push(`docs/${rel}: 内部链接目标不存在 -> ${target}`);
            }
        }
    }
    return { pages: pages.length, internalLinks, externalLinks, imageRefs, problems };
}

function checkRequiredFiles(outDir)
{
    const problems = [];
    for (const rel of REQUIRED_OUTPUT_FILES)
    {
        if (!existsSync(join(outDir, rel))) problems.push(`缺少产物文件：${rel}`);
    }
    return problems;
}

function checkDocsifyConfig(outDir)
{
    const problems = [];
    const html = readFileSync(join(outDir, 'index.html'), 'utf8');
    const js = readFileSync(join(outDir, 'assets', 'docs-site.js'), 'utf8');
    const combined = `${html}\n${js}`;
    const expectations = [
        ['basePath ./docs', "basePath: './docs'"],
        ['loadSidebar', 'loadSidebar: true'],
        ['loadNavbar', 'loadNavbar: true'],
        ['coverpage', 'coverpage: true'],
        ['noEmoji（避免外链 emoji CDN 404）', 'noEmoji: true'],
        ['search config', 'search: {'],
        ['search paths auto', "paths: 'auto'"],
        ['search placeholder', 'placeholder:'],
        ['dark theme stylesheet', 'libs/docsify/lib/themes/dark.css'],
        ['vue theme stylesheet', 'libs/docsify/lib/themes/vue.css'],
        ['themeToggle plugin', 'themeToggle'],
        ['pageNav plugin', 'pageNav'],
        ['footer plugin', 'footer'],
        ['docsify runtime', 'libs/docsify/lib/docsify.min.js'],
        ['search plugin', 'libs/docsify/lib/plugins/search.min.js'],
    ];
    for (const [label, needle] of expectations)
    {
        if (!combined.includes(needle)) problems.push(`docsify 配置缺少：${label}（未找到 ${needle}）`);
    }
    if (!existsSync(join(outDir, '.nojekyll'))) problems.push('缺少 .nojekyll（静态站点禁用 Jekyll）');
    for (const [name, file] of [['index.html', html], ['assets/docs-site.js', js]])
    {
        if (LOCAL_PATH_RE.test(file)) problems.push(`${name} 含本机 D 盘绝对路径`);
    }
    for (const rel of ['libs/docsify/lib/themes/vue.css', 'libs/docsify/lib/themes/dark.css'])
    {
        const abs = join(outDir, rel);
        if (existsSync(abs) && readFileSync(abs, 'utf8').includes('fonts.googleapis.com'))
        {
            problems.push(`${rel} 仍含外部 Google Fonts 引入（应剥离以保证离线/headless 自包含）`);
        }
    }
    return problems;
}

function checkSyncAndManifest(outDir)
{
    const problems = [];
    const docsOut = join(outDir, 'docs');
    const sourcePages = walkFiles(DOCS_SOURCE_DIR).filter((f) => f.endsWith('.md'));
    const mapOutput = (rel) => (rel === 'README.md' ? 'docs-center.md' : rel);
    for (const rel of sourcePages)
    {
        if (!existsSync(join(docsOut, mapOutput(rel)))) problems.push(`docs 源页面未同步：docs/${rel}`);
    }
    for (const rel of REQUIRED_DOC_PAGES)
    {
        if (!existsSync(join(docsOut, mapOutput(rel)))) problems.push(`必需页面缺失：docs/${rel}`);
        if (!existsSync(join(DOCS_SOURCE_DIR, rel))) problems.push(`仓库 docs/ 缺少必需页面：docs/${rel}`);
    }
    if (!existsSync(join(docsOut, 'README.md'))) problems.push('缺少文档站首页 docs/README.md');
    for (const name of SITE_SHELL_FILES)
    {
        if (!existsSync(join(SITE_SOURCE_DIR, name))) problems.push(`docs-site 缺少源文件：${name}`);
    }
    const manifestPath = join(outDir, 'site-manifest.json');
    if (!existsSync(manifestPath))
    {
        problems.push('缺少 site-manifest.json');
    }
    else
    {
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
        // 产物 docs/ 下 _sidebar.md / _navbar.md / _coverpage.md 是 docsify 特殊文件，不计入页面清单
        const outputPages = walkFiles(docsOut).filter((f) => f.endsWith('.md') && !basename(f).startsWith('_'));
        if (manifest.pages.length !== outputPages.length)
        {
            problems.push(`manifest 页面数 ${manifest.pages.length} 与产物页面数 ${outputPages.length} 不一致`);
        }
        for (const page of manifest.pages)
        {
            if (!existsSync(join(docsOut, `${page.route}.md`))) problems.push(`manifest 页面不存在：docs/${page.route}.md`);
            if (!page.title) problems.push(`manifest 页面缺少标题：${page.route}`);
        }
        for (const item of EXAMPLE_LINKS)
        {
            if (!manifest.exampleLinks.some((entry) => entry.url === item.url))
            {
                problems.push(`manifest 缺少示例链接：${item.url}`);
            }
        }
    }
    return { problems, sourcePages: sourcePages.length };
}

function checkNavigation(outDir)
{
    const problems = [];
    const docsOut = join(outDir, 'docs');
    const sidebar = readFileSync(join(docsOut, '_sidebar.md'), 'utf8');
    const navbar = readFileSync(join(docsOut, '_navbar.md'), 'utf8');
    const cover = readFileSync(join(docsOut, '_coverpage.md'), 'utf8');
    const home = readFileSync(join(docsOut, 'README.md'), 'utf8');

    for (const item of REQUIRED_NAV_COVERAGE)
    {
        if (!item.patterns.some((p) => sidebar.includes(p)))
        {
            problems.push(`_sidebar.md 导航缺少覆盖项：${item.key}`);
        }
    }
    const sidebarLinks = collectMarkdownLinks(sidebar);
    if (sidebarLinks.length < 25) problems.push(`_sidebar.md 链接过少：${sidebarLinks.length}（期望 ≥ 25）`);
    const sidebarInternal = sidebarLinks.filter((l) => !/^([a-z][a-z0-9+.-]*:|\/\/|#)/i.test(l.target));
    for (const link of sidebarInternal)
    {
        const { pathPart } = splitTarget(link.target);
        const decoded = decodeURIComponent(pathPart);
        if (decoded.startsWith('./') || decoded.startsWith('../') || decoded.startsWith('/'))
        {
            problems.push(`_sidebar.md 链接未归一化：${link.target}`);
            continue;
        }
        if (!existsSync(join(docsOut, decoded))) problems.push(`_sidebar.md 链接目标不存在：${link.target}`);
    }
    for (const required of ['README.md', 'virtual-mesh-user-guide.md', 'virtual-mesh-migration.md', 'virtual-mesh-release.md', 'virtual-mesh-docs-site.md'])
    {
        if (!navbar.includes(required)) problems.push(`_navbar.md 缺少入口：${required}`);
        if (!cover.includes(required) && !cover.includes('https://feng3d-labs.github.io/feng3d/preview/'))
        {
            problems.push(`_coverpage.md 缺少入口：${required}`);
        }
    }
    for (const item of EXAMPLE_LINKS)
    {
        if (!sidebar.includes(item.url)) problems.push(`_sidebar.md 缺少示例链接：${item.url}`);
        if (!home.includes(item.url)) problems.push(`首页 README.md 缺少示例链接：${item.url}`);
    }
    const homeHeadings = ['## 快速开始', '## 在线示例', '## 当前已合并能力与示例', '## 已知边界与 Phase C 剩余', '## 发布流程', '## 文档导航'];
    for (const heading of homeHeadings)
    {
        if (!home.includes(heading)) problems.push(`首页 README.md 缺少章节：${heading}`);
    }
    const homeLinks = collectMarkdownLinks(home);
    for (const link of homeLinks)
    {
        const { pathPart } = splitTarget(link.target);
        if (!pathPart || /^([a-z][a-z0-9+.-]*:|\/\/|#)/i.test(link.target)) continue;
        const decoded = decodeURIComponent(pathPart);
        if (!existsSync(join(docsOut, decoded)))
        {
            problems.push(`首页 README.md 链接目标不存在：${link.target}`);
        }
    }
    return {
        problems,
        sidebarLinks: sidebarLinks.length,
        navbarLinks: collectMarkdownLinks(navbar).length,
        coverLinks: collectMarkdownLinks(cover).length,
        homeLinks: homeLinks.length,
    };
}

function checkNoLocalPaths(outDir)
{
    const problems = [];
    // 只检查本站产物（排除 packages/feng3d.com/libs 的 vendored 运行时压缩源码）
    const files = walkFiles(outDir).filter((f) => !f.startsWith('libs/') && /\.(md|html|js|css|json)$/.test(f));
    for (const rel of files)
    {
        const text = readFileSync(join(outDir, rel), 'utf8');
        if (LOCAL_PATH_RE.test(text)) problems.push(`产物含本机 D 盘绝对路径：${rel}`);
    }
    return problems;
}

/** 静态检查总入口。 */
export function checkStatic(outDir)
{
    const problems = [];
    const steps = {};
    const requiredProblems = checkRequiredFiles(outDir);
    steps.requiredFiles = { ok: requiredProblems.length === 0, problems: requiredProblems };
    problems.push(...requiredProblems);

    const configProblems = checkDocsifyConfig(outDir);
    steps.config = { ok: configProblems.length === 0, problems: configProblems };
    problems.push(...configProblems);

    const sync = checkSyncAndManifest(outDir);
    const outputPageFiles = walkFiles(join(outDir, 'docs')).filter((f) => f.endsWith('.md') && !basename(f).startsWith('_'));
    steps.sync = { ok: sync.problems.length === 0, sourcePages: sync.sourcePages, outputPages: outputPageFiles.length, problems: sync.problems };
    problems.push(...sync.problems);

    const links = checkSyncedMarkdownLinks(outDir);
    steps.links = { ok: links.problems.length === 0, ...links };
    problems.push(...links.problems);

    const nav = checkNavigation(outDir);
    steps.navigation = { ok: nav.problems.length === 0, ...nav };
    problems.push(...nav.problems);

    const pathProblems = checkNoLocalPaths(outDir);
    steps.localPaths = { ok: pathProblems.length === 0, problems: pathProblems };
    problems.push(...pathProblems);

    return { ok: problems.length === 0, problems, steps };
}

function createStaticServer(rootDir, options = {})
{
    const requests = [];
    const server = createServer((req, res) =>
    {
        let pathname;
        try
        {
            pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
        }
        catch
        {
            res.writeHead(400);
            res.end('bad request');
            return;
        }
        let relPath = pathname.replace(/^\/+/, '');
        if (relPath === '' || relPath.endsWith('/')) relPath += 'index.html';
        const abs = resolve(rootDir, relPath);
        const rootAbs = resolve(rootDir);
        if (abs !== rootAbs && !abs.startsWith(rootAbs + sep))
        {
            res.writeHead(403);
            res.end('forbidden');
            return;
        }
        if (!existsSync(abs) || statSync(abs).isDirectory())
        {
            requests.push({ path: pathname, status: 404 });
            res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
            res.end('not found');
            return;
        }
        requests.push({ path: pathname, status: 200 });
        res.writeHead(200, { 'content-type': MIME[extname(abs)] || 'application/octet-stream' });
        res.end(readFileSync(abs));
    });
    return new Promise((resolvePromise) =>
    {
        server.listen(options.port ?? 0, '127.0.0.1', () => resolvePromise({ server, port: server.address().port, requests }));
    });
}

async function launchBrowser()
{
    const { chromium } = await import('playwright');
    const attempts = [];
    if (process.env.DOCS_SITE_BROWSER_CHANNEL)
    {
        attempts.push({ channel: process.env.DOCS_SITE_BROWSER_CHANNEL });
    }
    attempts.push({});
    attempts.push({ channel: 'chrome' });
    let lastError;
    for (const options of attempts)
    {
        try
        {
            return await chromium.launch({ headless: true, ...options });
        }
        catch (error)
        {
            lastError = error;
        }
    }
    throw lastError;
}

async function analyzeScreenshot(filePath)
{
    const { PNG } = await import('pngjs');
    const png = PNG.sync.read(readFileSync(filePath));
    const width = png.width;
    const height = png.height;
    const channels = png.data.length / (width * height);
    const bgIndex = Math.floor(channels / 2) < 3 ? 0 : 0;
    const bgR = png.data[bgIndex];
    const bgG = png.data[bgIndex + 1];
    const bgB = png.data[bgIndex + 2];
    let nonBg = 0;
    let brightnessSum = 0;
    const pixels = width * height;
    for (let i = 0; i < png.data.length; i += channels)
    {
        const r = png.data[i];
        const g = png.data[i + 1];
        const b = png.data[i + 2];
        brightnessSum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
        if (Math.abs(r - bgR) > 12 || Math.abs(g - bgG) > 12 || Math.abs(b - bgB) > 12) nonBg++;
    }
    return {
        width,
        height,
        pixels,
        nonBackgroundPixels: nonBg,
        nonBackgroundRatioPct: Number(((nonBg / pixels) * 100).toFixed(2)),
        avgBrightness: Number((brightnessSum / pixels).toFixed(2)),
    };
}

function repoRelative(target)
{
    const abs = resolve(target);
    const rel = toPosix(relative(ROOT, abs));
    return rel.startsWith('..') ? toPosix(abs).replace(/^[A-Za-z]:\//, '') : rel;
}

/** headless 浏览器校验：本地静态服务 + 首页/关键页/导航/搜索/主题/分页/0 error。 */
export async function checkBrowser(outDir, options = {})
{
    const problems = [];
    const { server, port, requests } = await createStaticServer(outDir);
    const baseUrl = `http://127.0.0.1:${port}`;
    let browser;
    const result = {
        baseUrl: 'local-static-server',
        ok: false,
        routes: [],
        search: null,
        theme: null,
        pagination: null,
        exampleLinksInDom: 0,
        sidebarLinkCount: 0,
        consoleErrors: [],
        pageErrors: [],
        failedRequests: [],
        externalRequests: [],
        screenshots: [],
    };
    const screenshotsDir = options.screenshots ? resolve(options.screenshots) : null;
    if (screenshotsDir) mkdirSync(screenshotsDir, { recursive: true });

    try
    {
        browser = await launchBrowser();
        const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
        let currentLabel = 'init';
        page.on('console', (message) =>
        {
            if (message.type() === 'error') result.consoleErrors.push({ page: currentLabel, text: message.text() });
        });
        page.on('pageerror', (error) =>
        {
            result.pageErrors.push({ page: currentLabel, text: String(error && error.message ? error.message : error) });
        });
        page.on('response', (response) =>
        {
            if (response.status() >= 400)
            {
                result.failedRequests.push({ page: currentLabel, url: response.url(), status: response.status() });
            }
        });
        page.on('requestfailed', (request) =>
        {
            const failure = request.failure();
            result.failedRequests.push({
                page: currentLabel,
                url: request.url(),
                status: null,
                failure: failure ? failure.errorText : 'requestfailed',
            });
        });
        page.on('request', (request) =>
        {
            const url = request.url();
            if (!url.startsWith(baseUrl) && !/^(data|blob):/.test(url))
            {
                result.externalRequests.push({ page: currentLabel, url });
            }
        });

        const capture = async (name, description) =>
        {
            if (!screenshotsDir) return;
            const filePath = join(screenshotsDir, name);
            await page.screenshot({ path: filePath, fullPage: false });
            const stats = await analyzeScreenshot(filePath);
            result.screenshots.push({ name, path: repoRelative(filePath), description, ...stats });
        };

        // 1) 封面页
        currentLabel = 'cover';
        await page.goto(`${baseUrl}/`, { waitUntil: 'networkidle' });
        await page.waitForSelector('.cover-main', { timeout: 15000 });
        const coverTitle = (await page.textContent('.cover-main h1')) || '';
        if (!/feng3d/i.test(coverTitle)) problems.push(`封面标题异常：${coverTitle}`);
        const coverLinks = await page.$$eval('.cover-main a', (as) => as.map((a) => [a.textContent.trim(), a.getAttribute('href')]));
        if (coverLinks.length < 3) problems.push(`封面链接过少：${coverLinks.length}`);
        await capture('docs-01-cover.png', '文档站封面页（本地 preview 截图，非对外验收链接）');

        // 2) 点击「快速开始」进入首页内容
        currentLabel = 'home-click';
        const startLink = page.locator('.cover-main a', { hasText: '快速开始' }).first();
        if (await startLink.count() === 0) problems.push('封面缺少「快速开始」入口');
        else
        {
            await startLink.click();
            await page.waitForFunction(
                () => {
                    const h = document.querySelector('.markdown-section h1');
                    return !!h && h.textContent.includes('feng3d 虚拟几何文档站');
                },
                null,
                { timeout: 10000 },
            );
        }
        await page.waitForTimeout(300);
        const homeHeading = ((await page.textContent('.markdown-section h1')) || '').trim();
        if (!homeHeading.includes('feng3d 虚拟几何文档站')) problems.push(`首页标题异常：${homeHeading}`);
        const sidebarLinkCount = await page.$$eval('.sidebar-nav a', (as) => as.length);
        result.sidebarLinkCount = sidebarLinkCount;
        if (sidebarLinkCount < 25) problems.push(`侧边栏链接过少：${sidebarLinkCount}`);
        const domHrefs = await page.$$eval('a', (as) => as.map((a) => a.href));
        for (const item of EXAMPLE_LINKS)
        {
            if (domHrefs.some((href) => href.startsWith(item.url))) result.exampleLinksInDom++;
            else problems.push(`页面 DOM 缺少示例链接：${item.url}`);
        }
        await capture('docs-02-home.png', '文档站首页内容（本地 preview 截图，非对外验收链接）');

        // 3) 关键页面导航渲染
        const manifest = JSON.parse(readFileSync(join(outDir, 'site-manifest.json'), 'utf8'));
        for (const routeInfo of BROWSER_ROUTES)
        {
            currentLabel = routeInfo.key;
            await page.goto(`${baseUrl}/#/${routeInfo.route}`, { waitUntil: 'networkidle' });
            await page.waitForFunction(
                (expected) => {
                    const h = document.querySelector('.markdown-section h1');
                    return !!h && h.textContent.trim().length > 0 && h.textContent.includes(expected);
                },
                routeInfo.expect,
                { timeout: 15000 },
            ).catch(() => {});
            await page.waitForTimeout(150);
            const heading = ((await page.textContent('.markdown-section h1').catch(() => '')) || '').trim();
            const expectedFile = `${routeInfo.route}.md`;
            const manifestEntry = manifest.pages.find((p) => p.route === routeInfo.route);
            const ok = heading.includes(routeInfo.expect) && !!manifestEntry;
            if (!heading.includes(routeInfo.expect)) problems.push(`页面 #/${routeInfo.route} 标题异常：${heading}（期望包含 ${routeInfo.expect}）`);
            if (!manifestEntry) problems.push(`页面 #/${routeInfo.route} 不在站点 manifest 页面清单中`);
            result.routes.push({
                key: routeInfo.key,
                route: routeInfo.route,
                heading,
                manifestTitle: manifestEntry ? manifestEntry.title : null,
                expectedFile,
                ok,
            });
            if (routeInfo.key === 'user-guide')
            {
                await capture('docs-03-user-guide.png', '用户指南页（本地 preview 截图）');
            }
            if (routeInfo.key === 'release')
            {
                await capture('docs-04-release.png', '发布说明页（本地 preview 截图）');
            }
        }

        // 3.1) 页面 Markdown 实际请求核对（docsify 会预取侧边栏链接，故在整轮结束后核对每个页面都以 200 取到）
        await page.waitForTimeout(300);
        for (const routeInfo of result.routes)
        {
            const requestPath = `/docs/${routeInfo.expectedFile}`;
            const matched = requests.filter((r) => r.path === requestPath);
            const last = matched[matched.length - 1];
            routeInfo.request = last ? { path: last.path, status: last.status } : null;
            if (!last)
            {
                problems.push(`页面 #/${routeInfo.route} 未从本地静态服务请求到 ${requestPath}`);
                routeInfo.ok = false;
            }
            else if (last.status !== 200)
            {
                problems.push(`页面 #/${routeInfo.route} 请求 ${requestPath} 状态 ${last.status}`);
                routeInfo.ok = false;
            }
        }

        // 4) 分页（上一页/下一页）
        currentLabel = 'pagination';
        await page.goto(`${baseUrl}/#/virtual-mesh-user-guide`, { waitUntil: 'networkidle' });
        await page.waitForSelector('.docs-page-nav', { timeout: 10000 }).catch(() => {});
        const pageNavLinks = await page.$$eval('.docs-page-nav a', (as) => as.map((a) => ({ text: a.textContent.trim(), href: a.getAttribute('href') })));
        if (pageNavLinks.length < 1) problems.push('页面缺少上一页/下一页分页导航（.docs-page-nav）');
        result.pagination = { linkCount: pageNavLinks.length, links: pageNavLinks };
        if (pageNavLinks.length > 0)
        {
            const next = pageNavLinks.find((l) => l.href && l.href.startsWith('#/'));
            if (next)
            {
                await page.click('.docs-page-nav a:last-child');
                await page.waitForTimeout(400);
                const hashAfter = await page.evaluate(() => location.hash);
                result.pagination.afterNextHash = hashAfter;
                if (hashAfter === '#/virtual-mesh-user-guide') problems.push('点击下一页分页链接后路由未变化');
            }
        }

        // 5) 搜索
        currentLabel = 'search';
        await page.goto(`${baseUrl}/#/README`, { waitUntil: 'networkidle' });
        await page.waitForSelector('.markdown-section h1', { timeout: 15000 });
        await page.waitForSelector('.search input', { timeout: 10000 }).catch(() => {});
        const searchInput = page.locator('.search input').first();
        if (await searchInput.count() === 0)
        {
            problems.push('未找到搜索输入框（.search input）');
            result.search = { ok: false, reason: 'search input missing' };
        }
        else
        {
            await searchInput.click();
            await searchInput.fill('虚拟几何');
            await page.waitForTimeout(1200);
            try
            {
                await page.waitForFunction(
                    () => {
                        const panel = document.querySelector('.search .results-panel');
                        return !!panel && panel.querySelectorAll('a').length > 0;
                    },
                    null,
                    { timeout: 20000 },
                );
            }
            catch
            {
                // 下方统一记录失败
            }
            const searchResults = await page.$$eval('.search .results-panel a', (as) => as.slice(0, 8).map((a) => ({ text: a.textContent.trim(), href: a.getAttribute('href') })));
            const searchOk = searchResults.length > 0;
            result.search = { ok: searchOk, query: '虚拟几何', resultCount: searchResults.length, results: searchResults };
            if (!searchOk) problems.push('搜索「虚拟几何」未返回结果');
            await capture('docs-05-search.png', '搜索「虚拟几何」结果面板（本地 preview 截图）');
        }

        // 6) 深色主题切换
        currentLabel = 'theme';
        await page.goto(`${baseUrl}/#/README`, { waitUntil: 'networkidle' });
        await page.waitForSelector('#docs-theme-toggle', { timeout: 10000 }).catch(() => {});
        const toggle = page.locator('#docs-theme-toggle').first();
        if (await toggle.count() === 0)
        {
            problems.push('未找到深色主题切换按钮（#docs-theme-toggle）');
            result.theme = { ok: false, reason: 'toggle missing' };
        }
        else
        {
            await toggle.click();
            await page.waitForTimeout(200);
            const themeState = await page.evaluate(() =>
            {
                const vue = document.querySelector('link[rel="stylesheet"][title="vue"]');
                const dark = document.querySelector('link[rel="stylesheet"][title="dark"]');
                return {
                    vueDisabled: !!vue && vue.disabled,
                    darkDisabled: !!dark && dark.disabled,
                    bodyDark: document.body.classList.contains('dark'),
                };
            });
            const themeOk = themeState.darkDisabled === false && themeState.vueDisabled === true && themeState.bodyDark;
            result.theme = { ok: themeOk, state: themeState };
            if (!themeOk) problems.push(`深色主题切换失败：${JSON.stringify(themeState)}`);
            await capture('docs-06-home-dark.png', '深色主题首页（本地 preview 截图）');
            await toggle.click();
            await page.waitForTimeout(150);
        }

        // 7) 全局 console/page error 汇总
        if (result.consoleErrors.length > 0) problems.push(`存在 console error：${result.consoleErrors.length} 条`);
        if (result.pageErrors.length > 0) problems.push(`存在 page error：${result.pageErrors.length} 条`);
        if (result.failedRequests.length > 0) problems.push(`存在失败请求（>=400）：${result.failedRequests.length} 条`);
        if (result.externalRequests.length > 0) problems.push(`存在外部网络请求（文档站应自包含）：${result.externalRequests.length} 条`);
    }
    catch (error)
    {
        problems.push(`headless 校验异常：${error && error.message ? error.message : error}`);
    }
    finally
    {
        if (browser) await browser.close().catch(() => {});
        await new Promise((resolvePromise) => server.close(resolvePromise));
    }

    result.ok = problems.length === 0;
    result.problems = problems;
    return result;
}

/** 示例链接可达性（GET，记录 URL/状态/字节/耗时/UTC 时间）。 */
export async function checkOnlineLinks(options = {})
{
    const timeoutMs = options.timeoutMs || 30000;
    const results = [];
    for (const item of EXAMPLE_LINKS)
    {
        const checkedAt = new Date().toISOString();
        const started = Date.now();
        try
        {
            const response = await fetch(item.url, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
            const buffer = await response.arrayBuffer();
            results.push({
                key: item.key,
                label: item.label,
                url: item.url,
                status: response.status,
                ok: response.status === 200,
                bytes: buffer.byteLength,
                ms: Date.now() - started,
                checkedAt,
            });
        }
        catch (error)
        {
            results.push({
                key: item.key,
                label: item.label,
                url: item.url,
                status: null,
                ok: false,
                bytes: 0,
                ms: Date.now() - started,
                checkedAt,
                error: String(error && error.message ? error.message : error),
            });
        }
    }
    return { ok: results.every((r) => r.ok), results };
}

function printStaticReport(staticResult)
{
    const { steps } = staticResult;
    console.log('\n[静态检查]');
    console.log(`- 必需产物文件：${steps.requiredFiles.ok ? 'PASS' : `FAIL（${steps.requiredFiles.problems.length}）`}`);
    console.log(`- docsify 配置：${steps.config.ok ? 'PASS' : `FAIL（${steps.config.problems.length}）`}`);
    console.log(`- docs 单一来源同步：${steps.sync.ok ? 'PASS' : `FAIL（${steps.sync.problems.length}）`}（源页面 ${steps.sync.sourcePages}，产物页面 ${steps.sync.outputPages}）`);
    console.log(`- 站内 Markdown 链接：${steps.links.ok ? 'PASS' : `FAIL（${steps.links.problems.length}）`}（文件 ${steps.links.pages}，内部链接 ${steps.links.internalLinks}，外部链接 ${steps.links.externalLinks}，图片 ${steps.links.imageRefs}）`);
    console.log(`- 导航覆盖：${steps.navigation.ok ? 'PASS' : `FAIL（${steps.navigation.problems.length}）`}（sidebar ${steps.navigation.sidebarLinks}，navbar ${steps.navigation.navbarLinks}，cover ${steps.navigation.coverLinks}，home ${steps.navigation.homeLinks}）`);
    console.log(`- 本机 D 盘路径：${steps.localPaths.ok ? 'PASS（0 命中）' : `FAIL（${steps.localPaths.problems.length}）`}`);
}

function printProblems(label, problems)
{
    if (problems.length === 0) return;
    console.error(`\n[${label}] 失败项：`);
    for (const problem of problems) console.error(`  - ${problem}`);
}

function parseArgs(argv)
{
    const opts = {
        browser: false,
        online: false,
        serve: false,
        port: 8080,
        outDir: DEFAULT_OUT_DIR,
        reportJson: null,
        screenshots: null,
    };
    for (let i = 0; i < argv.length; i++)
    {
        const arg = argv[i];
        if (arg === '--browser') opts.browser = true;
        else if (arg === '--online') opts.online = true;
        else if (arg === '--serve') opts.serve = true;
        else if (arg === '--out') opts.outDir = argv[++i];
        else if (arg === '--port')
        {
            opts.port = Number(argv[++i]);
            if (!Number.isInteger(opts.port) || opts.port <= 0) throw new Error('--port 需要正整数');
        }
        else if (arg === '--report-json') opts.reportJson = argv[++i];
        else if (arg === '--screenshots') opts.screenshots = argv[++i];
        else if (arg === '--help' || arg === '-h')
        {
            console.log('用法：node scripts/check-docs-site.mjs [--browser] [--online] [--out <目录>] [--report-json <文件>] [--screenshots <目录>]');
            console.log('      node scripts/check-docs-site.mjs --serve [--port 8080] [--out <目录>]');
            process.exit(0);
        }
        else
        {
            throw new Error(`未知参数：${arg}`);
        }
    }
    if (!opts.outDir) throw new Error('--out 需要一个目录参数');
    if (opts.reportJson && !argv.includes('--report-json')) throw new Error('--report-json 需要文件参数');
    if (opts.screenshots && !argv.includes('--screenshots')) throw new Error('--screenshots 需要目录参数');
    return opts;
}

/** 绑定报告到当前 git head 与已跟踪工作树是否脏（证据可复核；无 git 环境返回 unknown）。 */
function readGitInfo()
{
    try
    {
        const gitHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
        const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: ROOT, encoding: 'utf8' }).trim();

        return { gitHead, workingTreeDirty: status.length > 0 };
    }
    catch
    {
        return { gitHead: 'unknown', workingTreeDirty: null };
    }
}

function writeReport(reportPath, report)
{
    const abs = resolve(reportPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    return repoRelative(abs);
}

async function main()
{
    let opts;
    try
    {
        opts = parseArgs(process.argv.slice(2));
    }
    catch (error)
    {
        console.error(`参数错误：${error.message}`);
        process.exit(1);
        return;
    }

    let build;
    try
    {
        build = buildDocsSite({ outDir: opts.outDir, quiet: opts.serve });
    }
    catch (error)
    {
        console.error(`文档站构建失败：${error && error.message ? error.message : error}`);
        process.exit(1);
        return;
    }
    const outDir = resolve(opts.outDir);

    if (opts.serve)
    {
        const { server, port } = await createStaticServer(outDir, { port: opts.port });
        console.log(`本地预览：http://127.0.0.1:${port}/（仅本地验收地址，不是对外验收链接；Ctrl+C 结束；公开站点由 pages.yml 部署到 /feng3d/docs-site/）`);
        await new Promise(() => {});
        server.close();
        return;
    }

    const staticResult = checkStatic(outDir);
    printStaticReport(staticResult);
    printProblems('静态检查', staticResult.problems);

    const report = {
        generator: 'scripts/check-docs-site.mjs',
        generatedAt: new Date().toISOString(),
        ...readGitInfo(),
        node: process.version,
        platform: process.platform,
        outDir: repoRelative(outDir),
        build: {
            pages: build.pages.length,
            assets: build.assets,
            special: build.special,
            linksRewritten: build.stats.docsRewritten,
            linksExternalized: build.stats.docsExternalized,
        },
        static: staticResult,
        browser: null,
        online: null,
    };

    let ok = staticResult.ok;

    if (opts.browser)
    {
        const browserResult = await checkBrowser(outDir, { screenshots: opts.screenshots });
        report.browser = browserResult;
        ok = ok && browserResult.ok;
        console.log('\n[headless 浏览器校验]');
        console.log(`- 关键页面渲染：${browserResult.routes.filter((r) => r.ok).length}/${browserResult.routes.length} 通过`);
        console.log(`- 侧边栏链接数：${browserResult.sidebarLinkCount}；DOM 示例链接：${browserResult.exampleLinksInDom}/${EXAMPLE_LINKS.length}`);
        console.log(`- 搜索：${browserResult.search && browserResult.search.ok ? `PASS（结果 ${browserResult.search.resultCount} 条）` : 'FAIL'}`);
        console.log(`- 深色主题切换：${browserResult.theme && browserResult.theme.ok ? 'PASS' : 'FAIL'}`);
        console.log(`- 上一页/下一页分页：${browserResult.pagination && browserResult.pagination.linkCount >= 1 ? `PASS（${browserResult.pagination.linkCount} 链接）` : 'FAIL'}`);
        console.log(`- console error / page error / 失败请求 / 外部请求：${browserResult.consoleErrors.length} / ${browserResult.pageErrors.length} / ${browserResult.failedRequests.length} / ${browserResult.externalRequests.length}`);
        if (browserResult.screenshots.length > 0)
        {
            console.log(`- 截图：${browserResult.screenshots.length} 张`);
            for (const shot of browserResult.screenshots)
            {
                console.log(`  · ${shot.name} ${shot.width}x${shot.height} 非背景 ${shot.nonBackgroundRatioPct}% 平均亮度 ${shot.avgBrightness}（${shot.path}）`);
            }
        }
        printProblems('headless 校验', browserResult.problems);
    }

    if (opts.online)
    {
        const onlineResult = await checkOnlineLinks();
        report.online = onlineResult;
        ok = ok && onlineResult.ok;
        console.log('\n[示例链接可达性（GitHub Pages 公开地址）]');
        for (const item of onlineResult.results)
        {
            console.log(`- ${item.status ?? 'ERR'} ${item.bytes} B ${item.ms} ms ${item.checkedAt} ${item.url}`);
        }
        if (!onlineResult.ok)
        {
            printProblems('示例链接可达性', onlineResult.results.filter((r) => !r.ok).map((r) => `${r.url} -> ${r.status ?? r.error}`));
        }
    }

    report.ok = ok;
    if (opts.reportJson)
    {
        const saved = writeReport(opts.reportJson, report);
        console.log(`\n报告已写入：${saved}`);
    }

    if (ok)
    {
        console.log(`\n文档站校验结果：PASS（${opts.browser ? '静态 + headless' : '静态'}${opts.online ? ' + 示例链接' : ''}；部署由 pages.yml 在 master 合并后执行）`);
    }
    else
    {
        console.error('\n文档站校验结果：FAIL');
    }
    process.exit(ok ? 0 : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
{
    main();
}
