/**
 * 「示例浏览」的纯逻辑：清单解析 / 过滤 / base URL 解析 / 页面链接拼装。
 *
 * 这里刻意不碰 Vue、不读 `window`（调用方把 `search` / `pathname` 传进来），
 * 于是解析、过滤、URL 拼装这些容易出错的规则都能在 Node 里直接单测，
 * 不需要 GPU、浏览器或真实网络。
 *
 * ## 清单从哪来
 *
 * `packages/feng3d/examples` 的构建产物根目录里有 `files.json`（由该包的
 * `vite.config.ts` 按 `src/<分类>/<文件>.html` 源码目录生成，见 `examplesManifestPlugin`）。
 * 编辑器部署在独立子站（`/preview/editor/`），所以运行时按 **示例 base URL + files.json**
 * 取清单；本地开发把 base 指向示例 dev server 即可。
 */

/** 清单文件名（相对示例 base URL） */
export const EXAMPLES_MANIFEST_FILE = 'files.json';

/** base URL 在 localStorage 里的键（面板里「应用」后持久化） */
export const EXAMPLES_BASE_STORAGE_KEY = 'feng3d.editor.examplesBase';

/** 拿不到更具体线索时的默认示例站地址（Pages 上引擎示例的位置） */
export const DEFAULT_EXAMPLES_BASE = '/preview/engine/';

/** 清单里的一条示例 */
export interface ExampleItem
{
    /** 条目显示名（通常是文件名，不含 `.html`） */
    readonly name: string;

    /** 相对示例站根目录的页面路径（如 `src/base/Container3DTest.html`） */
    readonly path: string;
}

/** 清单里的一个分类 */
export interface ExampleCategory
{
    /** 分类名（`src/` 下的第一段目录） */
    readonly name: string;

    /** 该分类下的示例 */
    readonly items: readonly ExampleItem[];
}

/** 示例清单 */
export interface ExamplesManifest
{
    /** 清单版本（当前为 1） */
    readonly version: number;

    /** 分类列表 */
    readonly categories: readonly ExampleCategory[];
}

/** 取一份空清单（加载失败 / 尚未加载时用它，界面不必判空） */
export function emptyExamplesManifest(): ExamplesManifest
{
    return { version: 1, categories: [] };
}

/**
 * 判断一个值是不是普通 JSON 对象（排除 `null` 与数组）。
 *
 * @param value 待判定值
 * @returns 是对象时返回 `true`
 */
function isRecord(value: unknown): value is Record<string, unknown>
{
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 归一化一条示例。
 *
 * 支持两种写法：
 * - 字符串：`'Container3DTest'` → 路径按 `src/<分类>/<名字>.html` 推导；
 * - 对象：`{ name, path }`（构建产物 `files.json` 的写法）。
 *
 * @param category 所属分类名（推导字符串条目路径时用）
 * @param raw 原始条目
 * @returns 合法条目；字段缺失时返回 `null`
 */
function normalizeItem(category: string, raw: unknown): ExampleItem | null
{
    if (typeof raw === 'string')
    {
        const name = raw.trim();

        return name ? { name, path: `src/${category}/${name}.html` } : null;
    }

    if (!isRecord(raw)) return null;

    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    const path = typeof raw.path === 'string' ? raw.path.trim() : '';

    return name && path ? { name, path } : null;
}

/**
 * 归一化一个分类。
 *
 * @param raw 原始分类
 * @returns 合法分类；`name` 缺失或 `items` 不是数组时返回 `null`
 */
function normalizeCategory(raw: unknown): ExampleCategory | null
{
    if (!isRecord(raw)) return null;

    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!name || !Array.isArray(raw.items)) return null;

    const items: ExampleItem[] = [];

    for (const rawItem of raw.items)
    {
        const item = normalizeItem(name, rawItem);
        if (item) items.push(item);
    }

    return { name, items };
}

/**
 * 把 `files.json` 的 JSON 解析成清单。
 *
 * 兼容两种顶层结构：
 * - **规范格式**：`{ version, categories: [{ name, items: [{ name, path }] }] }`
 *   （示例站构建产物用的就是它）；
 * - **旧格式**：`{ 分类: [条目名…] }`（示例站 `index.js` / `src/files.ts` 的写法），
 *   条目路径按 `src/<分类>/<名字>.html` 推导。
 *
 * 顶层不是对象、或对象里出现无法识别的字段时**抛错**——空清单只允许是 `{}` /
 * `{ categories: [] }`，不能把「字段拼错」伪装成「没有示例」。
 *
 * @param raw `JSON.parse` 的结果
 * @returns 归一化后的清单
 * @throws 顶层结构不可识别时抛 `TypeError`
 */
export function parseExamplesManifest(raw: unknown): ExamplesManifest
{
    if (!isRecord(raw))
    {
        throw new TypeError('示例清单必须是 JSON 对象');
    }

    if (Array.isArray(raw.categories))
    {
        const categories: ExampleCategory[] = [];

        for (const rawCategory of raw.categories)
        {
            const category = normalizeCategory(rawCategory);
            if (category) categories.push(category);
        }

        return { version: typeof raw.version === 'number' ? raw.version : 1, categories };
    }

    const categories: ExampleCategory[] = [];

    for (const [name, value] of Object.entries(raw))
    {
        if (!Array.isArray(value)) continue;

        const items: ExampleItem[] = [];

        for (const rawItem of value)
        {
            const item = normalizeItem(name, rawItem);
            if (item) items.push(item);
        }

        categories.push({ name, items });
    }

    if (categories.length === 0 && Object.keys(raw).length > 0)
    {
        throw new TypeError('示例清单没有可识别的分类（应为 categories 数组或 { 分类: [条目…] }）');
    }

    return { version: 1, categories };
}

/**
 * 按关键字过滤清单（大小写不敏感）。
 *
 * 规则：命中**分类名**则该分类整体保留；否则只保留命中**条目名或路径**的条目。
 * 空关键字原样返回，不做无谓复制。
 *
 * @param manifest 原清单
 * @param query 关键字
 * @returns 过滤后的清单
 */
export function filterExamplesManifest(manifest: ExamplesManifest, query: string): ExamplesManifest
{
    const needle = query.trim().toLowerCase();
    if (!needle) return manifest;

    const categories: ExampleCategory[] = [];

    for (const category of manifest.categories)
    {
        const categoryMatched = category.name.toLowerCase().includes(needle);
        const items = categoryMatched
            ? category.items
            : category.items.filter((item) => item.name.toLowerCase().includes(needle)
                || item.path.toLowerCase().includes(needle));

        if (categoryMatched || items.length > 0)
        {
            categories.push({ name: category.name, items });
        }
    }

    return { version: manifest.version, categories };
}

/**
 * 统计清单里的示例条目总数。
 *
 * @param manifest 清单
 * @returns 各分类条目数之和
 */
export function countExamples(manifest: ExamplesManifest): number
{
    return manifest.categories.reduce((sum, category) => sum + category.items.length, 0);
}

/** 示例计数摘要（面板标题据此显示「共 N 个」或「筛选后 M 个 / 共 N 个」） */
export interface ExamplesCountSummary
{
    /** 清单条目总数（不受搜索关键字影响） */
    readonly total: number;

    /** 当前关键字下实际可见的条目数 */
    readonly visible: number;

    /** 是否处于筛选状态（关键字去掉首尾空白后非空） */
    readonly filtering: boolean;
}

/**
 * 计算当前筛选状态下的计数摘要。
 *
 * 计数规则与 i18n 文案解耦：无筛选时 `visible === total`、`filtering === false`；
 * 有关键字时 `visible` 是命中条目数、`total` 仍是清单总数；0 结果时
 * `visible === 0` 且 `filtering === true`。面板据此避免「过滤后仍显示总数」。
 *
 * @param manifest 原清单
 * @param query 搜索关键字
 * @returns 计数摘要
 */
export function summarizeExamples(manifest: ExamplesManifest, query: string): ExamplesCountSummary
{
    return {
        total: countExamples(manifest),
        visible: countExamples(filterExamplesManifest(manifest, query)),
        filtering: query.trim().length > 0,
    };
}

/**
 * 拼装示例页面链接（base + 相对路径）。
 *
 * base 允许是**绝对 URL**（`https://host/preview/engine/`）、**绝对路径**
 * （`/preview/engine`）或**相对路径**（`../engine/`）。相对 base 保持相对形式返回，
 * 交给浏览器按当前页面解析——这样 PR 预览（`/preview/pr-<号>/editor/`）不必知道站点根。
 *
 * @param baseUrl 示例 base URL
 * @param path 相对示例根目录的路径
 * @returns 可直接放进 `href` / `window.open` 的链接
 */
export function buildExampleUrl(baseUrl: string, path: string): string
{
    const relativePath = path.trim().replace(/^\/+/, '');
    const base = baseUrl.trim();

    if (!base) return relativePath;

    const trimmedBase = base.replace(/\/+$/, '');

    return trimmedBase === '' ? `/${relativePath}` : `${trimmedBase}/${relativePath}`;
}

/**
 * 从查询串里读 `examplesBase`（面板分享 / 本地开发临时覆盖）。
 *
 * @param search `location.search`（可带 `?`）
 * @returns 非空值；没有时返回 `null`
 */
export function readExamplesBaseFromSearch(search: string): string | null
{
    if (!search) return null;

    const value = new URLSearchParams(search).get('examplesBase');
    const trimmed = value?.trim();

    return trimmed ? trimmed : null;
}

/**
 * 从编辑器页面路径推导示例站地址。
 *
 * 部署形态是同一站点下的兄弟目录（`/preview/editor/` ↔ `/preview/engine/`、
 * PR 预览的 `/preview/pr-<号>/editor/` ↔ `/preview/pr-<号>/engine/`），
 * 所以把路径里**最后一段 `editor`** 换成 `engine` 即可；对不上时回退到
 * {@link DEFAULT_EXAMPLES_BASE}（本地 dev 需要显式配置 base，见文档）。
 *
 * @param pathname `location.pathname`
 * @returns 示例 base URL（以 `/` 开头的绝对路径）
 */
export function deriveExamplesBase(pathname: string): string
{
    const clean = pathname.replace(/[?#].*$/, '');
    const segments = clean.split('/').filter(Boolean);

    // 允许以 /preview/editor/index.html 打开：末尾的文件名不是目录，先去掉
    if (segments.length > 0 && segments[segments.length - 1].includes('.'))
    {
        segments.pop();
    }

    const editorIndex = segments.lastIndexOf('editor');
    if (editorIndex !== -1)
    {
        segments[editorIndex] = 'engine';

        return `/${segments.join('/')}/`;
    }

    return DEFAULT_EXAMPLES_BASE;
}

/** {@link resolveExamplesBase} 的输入 */
export interface ExamplesBaseOptions
{
    /** 编辑器页面的查询串（`location.search`） */
    readonly search?: string;

    /** 已持久化的 base（`localStorage`） */
    readonly stored?: string | null;

    /** 编辑器页面的路径（`location.pathname`） */
    readonly pathname?: string;
}

/**
 * 解析当前应当使用的示例 base URL。
 *
 * 优先级：**查询串 `?examplesBase=` > 已持久化值 > 按路径推导**。
 * 查询串排第一是为了「分享一个带临时 base 的链接」时不用改别人机器上的设置。
 *
 * @param options 解析输入
 * @returns 示例 base URL
 */
export function resolveExamplesBase(options: ExamplesBaseOptions = {}): string
{
    const fromSearch = readExamplesBaseFromSearch(options.search ?? '');
    if (fromSearch) return fromSearch;

    const stored = options.stored?.trim();
    if (stored) return stored;

    return deriveExamplesBase(options.pathname ?? '');
}

/** 清单加载用的最小 fetch 契约（测试可注入假实现，不依赖真实网络） */
export type ManifestFetch = (url: string) => Promise<{
    readonly ok: boolean;
    readonly status: number;
    json(): Promise<unknown>;
}>;

/**
 * 拉取并解析示例清单。
 *
 * 失败一律抛出带**具体 URL 与状态码**的错误——面板把它原样显示给用户，
 * 「加载失败」四个字在排查 base URL 配错时没有任何信息量。
 *
 * @param baseUrl 示例 base URL
 * @param fetchImpl fetch 实现（默认全局 `fetch`，测试注入假的）
 * @returns 解析后的清单
 * @throws HTTP 非 2xx / 响应不是合法 JSON / 清单结构不可识别时抛 `Error`
 */
export async function loadExamplesManifest(baseUrl: string, fetchImpl: ManifestFetch = fetch as ManifestFetch): Promise<ExamplesManifest>
{
    const url = buildExampleUrl(baseUrl, EXAMPLES_MANIFEST_FILE);
    const response = await fetchImpl(url);

    if (!response.ok)
    {
        throw new Error(`示例清单加载失败（HTTP ${response.status}）：${url}`);
    }

    let raw: unknown;

    try
    {
        raw = await response.json();
    }
    catch
    {
        throw new Error(`示例清单不是合法 JSON：${url}`);
    }

    return parseExamplesManifest(raw);
}
