#!/usr/bin/env node
/**
 * PR 预览的「按需触发 + 最小范围构建」目标规划（`.github/workflows/pr-preview.yml` 的判据实现）。
 *
 * ## 它解决什么
 *
 * 旧版 PR 预览对同仓库任意非 Draft 的代码 PR 都会整套构建并发布 `engine/` + `webgpu/` +
 * `editor/`。对小 bugfix 来说成本过高（构建时间、gh-pages 体积、CI 机时都不划算）；
 * issue #1069 起改为：
 *
 *   1. **按需触发**：PR 带 `preview`（或 `preview:<目标>`）标签、或 `workflow_dispatch`
 *      手动触发时才构建；未带标签的 PR 由 workflow 的 gate job 明确跳过。
 *   2. **最小范围**：只构建目标子站 / 目标示例页，不再默认整套三站。
 *
 * ## 目标来源（优先级从高到低）
 *
 *   - `workflow_dispatch` 输入 `example`：指定单个示例（示例名、目录名或入口相对路径，如
 *     `virtualMeshCapabilitySpike` / `src/material/WaterMaterialTest.html`）；输入 `app`
 *     可指定 `engine` / `webgpu` / `editor` / `all` / `auto`。显式输入优先于 PR 标签。
 *   - PR 标签 `preview:<spec>`（可多个）：
 *       * `preview:all` —— 三个子站全量（旧行为）；
 *       * `preview:engine` / `preview:webgpu` / `preview:editor` —— 对应子站整站；
 *       * `preview:vm` —— 别名，等价于 `preview:virtualMeshCapabilitySpike`（VM 原型演示页）；
 *       * `preview:<示例名>` —— 只构建该单个示例页（按示例文件名 / 目录名 / 入口相对路径匹配，
 *         重名时必须给更具体的路径，避免静默选错）。
 *   - 只有 `preview` 标签（无 `preview:*`）或 `workflow_dispatch` 的 `app=auto`：按 PR 改动
 *     路径推断最小子站 / 示例（见 {@link planFromPaths}）：
 *       * 命中某个示例的 `.html` / 同名 `.ts` / 同目录 `index.html` → 只建该示例页；
 *       * 命中 examples 的共享文件（配置 / 资源 / 公共 src）→ 该子站整站；
 *       * 命中 `packages/editor/**` → 只建编辑器；
 *       * 命中 `packages/webgpu/**` → 只建 WebGPU 示例；命中引擎 / 公共包 → 只建引擎示例；
 *       * 命中根依赖清单或本 workflow → 三站全量（影响所有构建，宁可全量）；
 *       * 一个子站都没命中（例如只改 `docs/`）→ 默认只建引擎示例（预览主体）。
 *
 * ## 与构建的衔接
 *
 * 规划结果里的 `entries` 是**相对于 examples 根目录的 HTML 入口路径**（如
 * `src/webgpu/virtualMeshCapabilitySpike/index.html`）。workflow 把它写进环境变量
 * `FENG3D_PREVIEW_ENTRIES`（逗号分隔）交给 examples 的 vite 配置做入口过滤；整站构建时该
 * 变量为空，vite 行为与 `pages.yml` 完全一致。
 *
 * ## 用法
 *
 * ```bash
 * node scripts/preview-plan.mjs --event pull_request --labels "preview,preview:vm" \
 *     --changed-files /tmp/changed-files.txt --github-output "$GITHUB_OUTPUT" \
 *     --summary-file "$GITHUB_STEP_SUMMARY"
 * ```
 *
 * 退出码：`0` 正常；`1` 参数错误 / 目标标签或示例名无法解析 / `workflow_dispatch` 输入冲突。
 */
import { appendFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** 触发预览的标签前缀（`preview` 自身或 `preview:<目标>`）。 */
export const PREVIEW_LABEL = 'preview';

/** 预览可构建的子站（顺序即规划结果与入口页展示顺序）。 */
export const PREVIEW_APPS = ['engine', 'webgpu', 'editor'];

/** 无任何目标信息时默认构建的子站（预览主体）。 */
export const DEFAULT_APP = 'engine';

/** `preview:vm` 的别名目标名。 */
export const VM_ALIAS = 'vm';

/** VM 原型演示页的目录名（`packages/webgpu/examples/src/webgpu/virtualMeshCapabilitySpike/index.html`）。 */
export const VM_EXAMPLE = 'virtualMeshCapabilitySpike';

/** 有 HTML 入口可过滤的两个示例子站 → 仓库内相对目录。 */
export const APP_DIRS = {
    engine: 'packages/feng3d/examples',
    webgpu: 'packages/webgpu/examples',
};

/**
 * 判断单个标签是否属于预览触发 / 目标标签。
 *
 * @param {unknown} label PR 标签名
 * @returns {boolean} `preview` 或 `preview:*` 返回 true
 */
export function isPreviewLabel(label)
{
    const text = String(label ?? '').trim();

    return text === PREVIEW_LABEL || text.startsWith(`${PREVIEW_LABEL}:`);
}

/**
 * 标签列表里是否至少有一个预览标签（workflow 的 gate job 用同一判据）。
 *
 * @param {readonly unknown[]} labels PR 标签名列表
 * @returns {boolean} 是否需要构建预览
 */
export function hasPreviewTrigger(labels)
{
    return (labels ?? []).some(isPreviewLabel);
}

/**
 * 提取 `preview:<spec>` 里的目标列表（裸 `preview` 只负责触发，不产生目标）。
 *
 * @param {readonly unknown[]} labels PR 标签名列表
 * @returns {string[]} 去空白后的目标 spec 列表（保持标签顺序）
 */
export function parseTargetLabels(labels)
{
    return (labels ?? [])
        .map((label) => String(label ?? '').trim())
        .filter((label) => label.startsWith(`${PREVIEW_LABEL}:`))
        .map((label) => label.slice(PREVIEW_LABEL.length + 1).trim())
        .filter(Boolean);
}

/**
 * 递归收集两个示例子站的 HTML 入口（相对各自 examples 根目录，`src/...` 形式）。
 *
 * @param {string} [root] 仓库根目录
 * @returns {{ app: 'engine' | 'webgpu', entry: string }[]} 入口列表（稳定排序）
 */
export function collectExampleEntries(root = process.cwd())
{
    const entries = [];

    for (const app of ['engine', 'webgpu'])
    {
        const srcDir = resolve(root, APP_DIRS[app], 'src');

        for (const rel of walkHtml(srcDir))
        {
            entries.push({ app, entry: `src/${rel}` });
        }
    }

    return entries.sort((a, b) =>
    {
        if (a.app !== b.app) return a.app.localeCompare(b.app);

        return a.entry.localeCompare(b.entry);
    });
}

/**
 * 递归列出目录下所有 `.html` 文件（跳过 node_modules / public / out）。
 *
 * @param {string} dir 起始目录
 * @param {string} [prefix] 当前相对前缀（POSIX 分隔）
 * @param {string[]} [out] 累积结果
 * @returns {string[]} 相对起始目录的路径列表
 */
function walkHtml(dir, prefix = '', out = [])
{
    if (!existsSync(dir))
    {
        return out;
    }

    for (const entry of readdirSync(dir, { withFileTypes: true }))
    {
        if (entry.name === 'node_modules' || entry.name === 'public' || entry.name === 'out')
        {
            continue;
        }

        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const full = join(dir, entry.name);

        if (entry.isDirectory())
        {
            walkHtml(full, rel, out);
        }
        else if (entry.isFile() && entry.name.endsWith('.html'))
        {
            out.push(rel);
        }
    }

    return out;
}

/**
 * 入口相对路径 → 人类可读的示例名（`.../index.html` 取父目录名，其余取文件名去扩展名）。
 *
 * @param {string} entry 入口相对路径
 * @returns {string} 示例名
 */
export function entryName(entry)
{
    const parts = entry.split('/');
    const base = parts[parts.length - 1];

    if (base === 'index.html' && parts.length >= 2)
    {
        return parts[parts.length - 2];
    }

    return base.replace(/\.html$/, '');
}

/**
 * 判断入口是否命中示例名 / 路径描述。
 *
 * 支持：完整相对路径（`src/...html`）、带 app 前缀的后缀路径
 * （`webgpu/src/webgpu/.../index.html`）、文件名（`WaterMaterialTest`）、
 * `index.html` 所在目录名（`virtualMeshCapabilitySpike`）。
 * 裸 `index` 有意不匹配（webgpu 示例全是 `index.html`，会歧义）。
 *
 * @param {string} entry 入口相对路径
 * @param {string} needle 归一化后的描述
 * @returns {boolean} 是否命中
 */
function matchesExample(entry, needle)
{
    if (entry === needle || entry === `src/${needle}`)
    {
        return true;
    }

    if (!needle.endsWith('.html') && entry === `src/${needle}.html`)
    {
        return true;
    }

    if (entry.endsWith(`/${needle}`))
    {
        return true;
    }

    const parts = entry.split('/');
    const base = parts[parts.length - 1];
    const baseNoExt = base.replace(/\.html$/, '');

    if (baseNoExt !== 'index' && baseNoExt === needle)
    {
        return true;
    }

    if (base === 'index.html' && parts.length >= 2 && parts[parts.length - 2] === needle)
    {
        return true;
    }

    return false;
}

/**
 * 把目标描述解析成唯一一个示例入口。
 *
 * @param {string} spec 示例名 / 目录名 / 入口路径（支持 `vm` 别名与 app 前缀）
 * @param {{ app: string, entry: string }[]} entries 全部示例入口
 * @param {object} [options] 选项
 * @param {string | null} [options.app] 限定子站（`engine` / `webgpu`），不传则跨两个示例子站查找
 * @returns {{ app: string, entry: string }} 唯一命中入口
 * @throws {Error} 未找到或命中多个入口时抛出
 */
export function resolveExampleSpec(spec, entries, { app = null } = {})
{
    let needle = String(spec ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
    let scopedApp = app;

    if (!needle)
    {
        throw new Error('示例目标不能为空');
    }

    const pkgMatch = /^packages\/(feng3d|webgpu)\/examples\/(.+)$/.exec(needle);

    if (pkgMatch)
    {
        scopedApp = pkgMatch[1] === 'feng3d' ? 'engine' : 'webgpu';
        needle = pkgMatch[2];
    }
    else
    {
        const appPrefix = /^(engine|webgpu)\/(.+)$/.exec(needle);

        if (appPrefix)
        {
            scopedApp = appPrefix[1];
            needle = appPrefix[2];
        }
    }

    needle = needle.replace(/^\.\//, '');

    if (needle === VM_ALIAS)
    {
        needle = VM_EXAMPLE;
    }

    const candidates = entries.filter((item) => !scopedApp || item.app === scopedApp);
    const matched = candidates.filter((item) => matchesExample(item.entry, needle));
    const unique = [];
    const seen = new Set();

    for (const item of matched)
    {
        const key = `${item.app}:${item.entry}`;

        if (!seen.has(key))
        {
            seen.add(key);
            unique.push(item);
        }
    }

    if (unique.length === 0)
    {
        throw new Error(
            `未找到示例目标：${String(spec)}（支持示例名、目录名或入口路径，如 virtualMeshCapabilitySpike / `
            + 'src/material/WaterMaterialTest.html；也可以直接用 preview:engine / preview:webgpu / preview:editor）',
        );
    }

    if (unique.length > 1)
    {
        const preview = unique.slice(0, 5).map((item) => `${item.app}/${item.entry}`).join('、');
        const more = unique.length > 5 ? ` 等 ${unique.length} 个` : '';

        throw new Error(
            `示例目标 ${String(spec)} 不唯一：命中 ${preview}${more}；`
            + '请给更具体的入口路径（如 preview:src/material/WaterMaterialTest.html）',
        );
    }

    return unique[0];
}

/**
 * 把改动文件映射到示例入口（命中单个示例）或整站。
 *
 * @param {'engine' | 'webgpu'} app 子站
 * @param {string} file 相对仓库根的改动文件路径
 * @param {{ app: string, entry: string }[]} entries 全部示例入口
 * @returns {{ kind: 'entry', entry: string } | { kind: 'full' } | { kind: 'none' }} 命中结果
 */
export function resolveChangedEntry(app, file, entries)
{
    const prefix = `${APP_DIRS[app]}/`;

    if (!file.startsWith(prefix))
    {
        return { kind: 'none' };
    }

    const rel = file.slice(prefix.length);

    // 非 src 的入口页 / 配置 / 资源改动影响整个子站
    if (!rel.startsWith('src/'))
    {
        return { kind: 'full' };
    }

    const appEntries = new Set(entries.filter((item) => item.app === app).map((item) => item.entry));

    if (rel.endsWith('.html'))
    {
        return appEntries.has(rel) ? { kind: 'entry', entry: rel } : { kind: 'full' };
    }

    // 同目录（或祖先目录）的 index.html：webgpu 示例按目录组织
    let dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';

    while (dir && dir.startsWith('src'))
    {
        const indexEntry = `${dir}/index.html`;

        if (appEntries.has(indexEntry))
        {
            return { kind: 'entry', entry: indexEntry };
        }

        if (dir === 'src' || !dir.includes('/'))
        {
            break;
        }

        dir = dir.slice(0, dir.lastIndexOf('/'));
    }

    // 同名 .html：feng3d 示例按 `Foo.html` + `Foo.ts` 组织
    const sibling = rel.replace(/\.[^./]+$/, '.html');

    if (appEntries.has(sibling))
    {
        return { kind: 'entry', entry: sibling };
    }

    return { kind: 'full' };
}

/**
 * 生成一个规划结果（统一补上 `apps` / `targets` / `mode`）。
 *
 * @param {Map<string, { full: boolean, entries: Set<string> }>} appMap 子站 → 目标状态
 * @param {string} reason 判定依据（写进日志与 job summary）
 * @returns {{ shouldRun: boolean, mode: 'full' | 'minimal', apps: { key: string, full: boolean, entries: string[] }[], targets: { app: string, entry: string, name: string }[], reason: string }} 规划结果
 */
function finalizePlan(appMap, reason)
{
    const apps = [];
    const targets = [];

    for (const key of PREVIEW_APPS)
    {
        const state = appMap.get(key);

        if (!state)
        {
            continue;
        }

        // editor 是单页应用，没有「单示例过滤」，始终按整站构建
        const full = state.full || key === 'editor';
        const entries = full ? [] : [...state.entries].sort();

        if (!full && entries.length === 0)
        {
            continue;
        }

        apps.push({ key, full, entries });

        if (!full)
        {
            for (const entry of entries)
            {
                targets.push({ app: key, entry, name: entryName(entry) });
            }
        }
    }

    if (apps.length === 0)
    {
        apps.push({ key: DEFAULT_APP, full: true, entries: [] });
    }

    const mode = apps.every((app) => app.full) ? 'full' : 'minimal';

    return {
        shouldRun: true,
        mode,
        apps,
        targets,
        reason: String(reason ?? '').replace(/\s+/g, ' ').trim(),
    };
}

/**
 * 按改动路径推断最小构建范围（无显式目标时使用）。
 *
 * @param {readonly string[]} changedFiles 改动文件（相对仓库根）
 * @param {{ app: string, entry: string }[]} entries 全部示例入口
 * @returns {Map<string, { full: boolean, entries: Set<string> }>} 子站目标表
 */
export function planFromPaths(changedFiles, entries)
{
    const appMap = new Map();
    const notes = [];
    const ensure = (app) =>
    {
        let state = appMap.get(app);

        if (!state)
        {
            state = { full: false, entries: new Set() };
            appMap.set(app, state);
        }

        return state;
    };
    const markFull = (app) =>
    {
        ensure(app).full = true;
    };
    const markEntry = (app, entry) =>
    {
        ensure(app).entries.add(entry);
    };
    const markAllFull = () =>
    {
        for (const app of PREVIEW_APPS)
        {
            markFull(app);
        }
    };
    const files = (changedFiles ?? []).map((file) => String(file).replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean);

    if (files.length === 0)
    {
        markFull(DEFAULT_APP);
        notes.push(`无改动路径信息，默认只构建 ${DEFAULT_APP} 示例`);

        return { appMap, notes };
    }

    let matched = false;

    for (const file of files)
    {
        if (
            file === '.github/workflows/pr-preview.yml'
            || file === 'package.json'
            || file === 'package-lock.json'
        )
        {
            markAllFull();
            notes.push('命中根依赖清单 / 本工作流（影响全部构建），按全量处理');

            return { appMap, notes };
        }

        if (file.startsWith('packages/editor/'))
        {
            markFull('editor');
            notes.push('命中 packages/editor');
            matched = true;
            continue;
        }

        if (file.startsWith(`${APP_DIRS.webgpu}/`))
        {
            const resolved = resolveChangedEntry('webgpu', file, entries);

            if (resolved.kind === 'entry')
            {
                markEntry('webgpu', resolved.entry);
                notes.push(`命中 WebGPU 示例 ${resolved.entry}`);
            }
            else
            {
                markFull('webgpu');
                notes.push('命中 packages/webgpu/examples 共享文件 / 入口配置');
            }

            matched = true;
            continue;
        }

        if (file.startsWith(`${APP_DIRS.engine}/`))
        {
            const resolved = resolveChangedEntry('engine', file, entries);

            if (resolved.kind === 'entry')
            {
                markEntry('engine', resolved.entry);
                notes.push(`命中引擎示例 ${resolved.entry}`);
            }
            else
            {
                markFull('engine');
                notes.push('命中 packages/feng3d/examples 共享文件 / 入口配置');
            }

            matched = true;
            continue;
        }

        if (file.startsWith('packages/webgpu/'))
        {
            markFull('webgpu');
            notes.push('命中 packages/webgpu');
            matched = true;
            continue;
        }

        if (/^packages\/(tsl|reactivity|watcher)\//.test(file))
        {
            markFull('webgpu');
            markFull('engine');
            notes.push('命中引擎共享依赖（tsl / reactivity / watcher）');
            matched = true;
            continue;
        }

        if (file.startsWith('packages/feng3d.com/'))
        {
            markFull('engine');
            notes.push('命中站点快照目录，按引擎示例验证');
            matched = true;
            continue;
        }

        if (file.startsWith('scripts/preview-'))
        {
            markFull('engine');
            notes.push('命中预览脚本，按引擎示例验证组装');
            matched = true;
            continue;
        }

        if (/^packages\/[^/]+\/src\//.test(file) || /^packages\/[^/]+\/package\.json$/.test(file))
        {
            markFull('engine');
            notes.push('命中引擎 / 公共包改动');
            matched = true;
            continue;
        }
    }

    if (!matched)
    {
        markFull(DEFAULT_APP);
        notes.push(`改动未命中任何预览子站路径，默认只构建 ${DEFAULT_APP} 示例`);
    }

    return { appMap, notes };
}

/**
 * 生成预览构建计划（纯函数，便于单测；文件系统只用于扫描示例入口）。
 *
 * @param {object} [options] 选项
 * @param {readonly string[]} [options.labels] PR 标签列表
 * @param {readonly string[]} [options.changedFiles] 改动文件（相对仓库根）
 * @param {'pull_request' | 'workflow_dispatch'} [options.event] 事件类型
 * @param {string} [options.dispatchApp] workflow_dispatch 的 `app` 输入（`auto` / `engine` / `webgpu` / `editor` / `all`）
 * @param {string} [options.dispatchExample] workflow_dispatch 的 `example` 输入
 * @param {{ app: string, entry: string }[] | null} [options.entries] 示例入口表（默认扫描 `root`）
 * @param {string} [options.root] 仓库根目录
 * @returns {{ shouldRun: boolean, mode: 'full' | 'minimal', apps: { key: string, full: boolean, entries: string[] }[], targets: { app: string, entry: string, name: string }[], reason: string }} 规划结果
 * @throws {Error} 标签目标 / 示例名无法解析，或 dispatch 输入冲突时抛出
 */
export function planPreview({
    labels = [],
    changedFiles = [],
    event = 'pull_request',
    dispatchApp = 'auto',
    dispatchExample = '',
    entries = null,
    root = process.cwd(),
} = {})
{
    const normalizedLabels = (labels ?? []).map((label) => String(label ?? '').trim()).filter(Boolean);
    const allEntries = entries ?? collectExampleEntries(root);
    const specs = parseTargetLabels(normalizedLabels);
    const appMap = new Map();
    const ensure = (app) =>
    {
        let state = appMap.get(app);

        if (!state)
        {
            state = { full: false, entries: new Set() };
            appMap.set(app, state);
        }

        return state;
    };
    const markFull = (app) =>
    {
        ensure(app).full = true;
    };
    const markEntry = (app, entry) =>
    {
        ensure(app).entries.add(entry);
    };
    const markAllFull = () =>
    {
        for (const app of PREVIEW_APPS)
        {
            markFull(app);
        }
    };

    const isDispatch = event === 'workflow_dispatch';
    const appInput = String(dispatchApp ?? 'auto').trim() || 'auto';
    const exampleInput = String(dispatchExample ?? '').trim();

    if (isDispatch && exampleInput)
    {
        if (appInput === 'all')
        {
            throw new Error('workflow_dispatch 的 app=all 与 example 不能同时指定（二选一）');
        }

        const appFilter = appInput !== 'auto' && appInput !== 'all' ? appInput : null;

        if (appFilter && !PREVIEW_APPS.includes(appFilter))
        {
            throw new Error(`workflow_dispatch 的 app 只能是 auto / engine / webgpu / editor / all，收到：${appInput}`);
        }

        const matched = resolveExampleSpec(exampleInput, allEntries, { app: appFilter });
        markEntry(matched.app, matched.entry);

        return finalizePlan(
            appMap,
            `workflow_dispatch 指定示例 ${exampleInput} → ${matched.app}/${matched.entry}`,
        );
    }

    if (isDispatch && appInput !== 'auto')
    {
        if (appInput === 'all')
        {
            markAllFull();

            return finalizePlan(appMap, 'workflow_dispatch 指定 app=all → 全量构建 engine + webgpu + editor');
        }

        if (!PREVIEW_APPS.includes(appInput))
        {
            throw new Error(`workflow_dispatch 的 app 只能是 auto / engine / webgpu / editor / all，收到：${appInput}`);
        }

        markFull(appInput);

        return finalizePlan(appMap, `workflow_dispatch 指定 app=${appInput} → 构建 ${appInput} 整站`);
    }

    if (specs.length > 0)
    {
        const notes = [];

        for (const spec of specs)
        {
            if (spec === 'all')
            {
                markAllFull();
                notes.push('preview:all → 全量构建');
            }
            else if (PREVIEW_APPS.includes(spec))
            {
                markFull(spec);
                notes.push(`preview:${spec} → ${spec} 整站`);
            }
            else
            {
                const matched = resolveExampleSpec(spec, allEntries);
                markEntry(matched.app, matched.entry);
                notes.push(`preview:${spec} → ${matched.app}/${matched.entry}`);
            }
        }

        return finalizePlan(appMap, `按 PR 标签目标构建：${notes.join('；')}`);
    }

    const pathResult = planFromPaths(changedFiles, allEntries);
    const prefix = isDispatch ? 'workflow_dispatch app=auto（按改动路径推断）' : 'preview 标签（无显式目标，按改动路径推断）';

    return finalizePlan(pathResult.appMap, `${prefix}：${[...new Set(pathResult.notes)].join('；')}`);
}

/**
 * 把规划结果转成 GitHub Actions step outputs（键值均为单行字符串）。
 *
 * @param {{ mode: string, apps: { key: string, full: boolean, entries: string[] }[], targets: { app: string, entry: string }[], reason: string }} plan 规划结果
 * @returns {Record<string, string>} 输出表
 */
export function toGithubOutputs(plan)
{
    const byKey = new Map(plan.apps.map((app) => [app.key, app]));
    const entriesOf = (key) =>
    {
        const app = byKey.get(key);

        return app && !app.full ? app.entries.join(',') : '';
    };

    return {
        apps: plan.apps.map((app) => app.key).join(' '),
        build_engine: String(Boolean(byKey.has('engine'))),
        build_webgpu: String(Boolean(byKey.has('webgpu'))),
        build_editor: String(Boolean(byKey.has('editor'))),
        engine_entries: entriesOf('engine'),
        webgpu_entries: entriesOf('webgpu'),
        targets: plan.targets.map((target) => `${target.app}:${target.entry}`).join(' '),
        mode: plan.mode,
        reason: String(plan.reason ?? '').replace(/[\r\n]+/g, ' ').trim(),
    };
}

/**
 * 生成写进 job summary 的 Markdown 片段。
 *
 * @param {{ mode: string, apps: { key: string, full: boolean, entries: string[] }[], targets: { app: string, entry: string }[], reason: string }} plan 规划结果
 * @returns {string} Markdown 文本
 */
export function formatSummary(plan)
{
    const scope = plan.apps
        .map((app) => (app.full ? `\`${app.key}\`（整站）` : `\`${app.key}\`（${app.entries.length} 个示例页：${app.entries.map((entry) => `\`${entry}\``).join('、')}）`))
        .join('；');
    const targetLines = plan.targets.length > 0
        ? plan.targets.map((target) => `- \`${target.app}/${target.entry}\``).join('\n')
        : '- （无，本次为整站构建）';

    return [
        '### PR 预览构建范围',
        '',
        `- 模式：\`${plan.mode}\`（\`full\` = 整站，\`minimal\` = 只构建目标示例页）`,
        `- 子站：${scope}`,
        '- 目标示例页：',
        targetLines,
        `- 判定依据：${plan.reason}`,
        '',
    ].join('\n');
}

/** 打印帮助。 */
function printHelp()
{
    console.log(`用法：node scripts/preview-plan.mjs [--event pull_request|workflow_dispatch] [--labels <逗号分隔>] [--changed-files <文件>] [--dispatch-app <auto|engine|webgpu|editor|all>] [--dispatch-example <示例>] [--root <目录>] [--github-output <文件>] [--summary-file <文件>] [--json] [--help]

按 PR 标签 / workflow_dispatch 输入 / 改动路径规划 PR 预览的构建范围（最小子站或单个示例页）。

  --event <类型>             pull_request（默认）或 workflow_dispatch
  --labels <标签列表>        PR 标签（逗号分隔），识别 preview 与 preview:<目标>
  --changed-files <文件>     PR 改动文件列表（每行一个，相对仓库根）
  --dispatch-app <值>        workflow_dispatch 的 app 输入，默认 auto
  --dispatch-example <示例>  workflow_dispatch 的 example 输入（示例名 / 目录名 / 入口路径）
  --root <目录>              仓库根目录，默认当前目录
  --github-output <文件>     追加 GitHub Actions outputs（key=value 每行）
  --summary-file <文件>      追加 Markdown 摘要（通常传 GITHUB_STEP_SUMMARY）
  --json                     把规划结果 JSON 打印到 stdout
  -h, --help                 显示本帮助

退出码：0 正常；1 参数错误 / 目标无法解析 / dispatch 输入冲突。`);
}

/**
 * 解析命令行参数。
 *
 * @param {string[]} argv 不含 `node` 与脚本名的参数
 * @returns {object} 选项
 * @throws {Error} 参数缺失 / 取值非法时抛出
 */
export function parseArgs(argv)
{
    const options = {
        event: 'pull_request',
        labels: [],
        changedFiles: null,
        dispatchApp: 'auto',
        dispatchExample: '',
        root: process.cwd(),
        githubOutput: null,
        summaryFile: null,
        json: false,
        help: false,
    };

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
            case '--event':
                {
                    const value = takeValue(i, '--event');

                    if (value !== 'pull_request' && value !== 'workflow_dispatch')
                    {
                        throw new Error(`--event 只能是 pull_request 或 workflow_dispatch，收到：${value}`);
                    }

                    options.event = value;
                    i++;
                }
                break;

            case '--labels':
                {
                    const value = takeValue(i, '--labels');
                    options.labels = value.split(',').map((label) => label.trim()).filter(Boolean);
                    i++;
                }
                break;

            case '--changed-files':
                options.changedFiles = resolve(takeValue(i, '--changed-files'));
                i++;
                break;

            case '--dispatch-app':
                options.dispatchApp = takeValue(i, '--dispatch-app');
                i++;
                break;

            case '--dispatch-example':
                options.dispatchExample = takeValue(i, '--dispatch-example');
                i++;
                break;

            case '--root':
                options.root = resolve(takeValue(i, '--root'));
                i++;
                break;

            case '--github-output':
                options.githubOutput = resolve(takeValue(i, '--github-output'));
                i++;
                break;

            case '--summary-file':
                options.summaryFile = resolve(takeValue(i, '--summary-file'));
                i++;
                break;

            case '--json':
                options.json = true;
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
 * 入口：解析参数 → 规划 → 写 outputs / summary → 返回退出码。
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
        let changedFiles = [];

        if (options.changedFiles !== null)
        {
            if (!existsSync(options.changedFiles))
            {
                throw new Error(`--changed-files 指向的文件不存在：${options.changedFiles}`);
            }

            changedFiles = readFileSync(options.changedFiles, 'utf8')
                .split(/\r?\n/)
                .map((line) => line.trim())
                .filter(Boolean);
        }

        const plan = planPreview({
            labels: options.labels,
            changedFiles,
            event: options.event,
            dispatchApp: options.dispatchApp,
            dispatchExample: options.dispatchExample,
            root: options.root,
        });
        const outputs = toGithubOutputs(plan);
        const summary = formatSummary(plan);

        if (options.json)
        {
            console.log(JSON.stringify(plan, null, 2));
        }
        else
        {
            console.log(`✅ 预览构建范围：${plan.mode}；子站：${outputs.apps || '（无）'}；目标：${outputs.targets || '（整站）'}`);
            console.log(`   判定依据：${plan.reason}`);
        }

        if (options.githubOutput)
        {
            appendFileSync(
                options.githubOutput,
                Object.entries(outputs).map(([key, value]) => `${key}=${value}`).join('\n') + '\n',
                'utf8',
            );
        }

        if (options.summaryFile)
        {
            appendFileSync(options.summaryFile, `${summary}\n`, 'utf8');
        }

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
