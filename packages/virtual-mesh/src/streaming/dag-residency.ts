/**
 * VGC1 页级 DAG 驻留策略（#1059，Phase A 最小闭环）。
 *
 * 从 VGC1 元数据（`VgmParsed` 簇表 + 页/组表）构建 **页级父子依赖图**：
 * - 组父子关系来自簇的 `groupId → childGroupId`（与 `verify-vgm-invariants.mjs` 的「组依赖 = 引用该组的父簇所在组集合」一致）；
 * - 页父子关系来自父簇所在 `pageId` → 子组所在 `childPageId/group.pageId`；
 * - 根页（pageId 0..rootPageCount-1）为常驻页（pinned）。
 *
 * 策略（Phase A）：
 * - `planResidencyForSelection`：消费运行时选层结果（`cullReference` 选中的簇集合）→ 仅请求被选中的
 *   页（最小必要集，不额外拉取未选中的兄弟/子页）；可选 `includeAncestors` 将父页闭包纳入（保守；
 *   VM 的 ghost-ancestor bypass 优化留 Phase B）；
 * - `computeAncestorClosure`：按 `(LOD 降序, pageId)` 排序的父页闭包（粗层优先，用于引导/回退顺序）；
 * - 预算 `maxPages` 时优先保留粗 LOD 页（`LOD 降序`）并报告被截断页数。
 */
import type { VgcParsed } from '../format/vgc-format';
import { INVALID_GROUP, INVALID_PAGE } from '../format/vgm-format';

export interface PageDag
{
    readonly totalPages: number;
    readonly rootPageCount: number;
    readonly rootPages: readonly number[];
    readonly pageLod: Uint16Array;
    readonly pageClusterStart: Uint32Array;
    readonly pageClusterCount: Uint32Array;
    /** 每个页的父页（依赖页；必须更粗/同时驻留，用于回退/保守闭包） */
    readonly parentPages: readonly (readonly number[])[];
    /** 每个页的子页（更细 LOD） */
    readonly childPages: readonly (readonly number[])[];
    readonly groupCount: number;
    readonly groupPage: Int32Array;
    readonly groupLod: Uint8Array;
    readonly groupParentGroups: readonly (readonly number[])[];
    readonly groupChildGroups: readonly (readonly number[])[];
    /** 去重后的父子页边数 */
    readonly pageEdgeCount: number;
}

export interface ResidencyPlan
{
    /** 需要请求/驻留的页（按优先级：LOD 降序、pageId 升序；不含常驻根页） */
    readonly pages: readonly number[];
    /** 常驻根页（pageId 0..rootPageCount-1） */
    readonly rootPages: readonly number[];
    /** 因 maxPages 预算被截断的页数 */
    readonly truncated: number;
    /** 选中页集合（用于 O(1) 判定） */
    readonly pageSet: ReadonlySet<number>;
}

/** 由页表与簇表构建页级 DAG。 */
export function buildPageDag(vgc: VgcParsed): PageDag
{
    const header = vgc.header;
    const P = header.totalPages;
    const R = header.rootPageCount;
    const G = header.totalGroups;
    const clusters = vgc.parsed.clusters;
    const groupPage = new Int32Array(G).fill(-1);
    const groupLod = new Uint8Array(G);
    const groups = vgc.parsed.groups;

    for (let g = 0; g < G && g < groups.length; g++)
    {
        const gp = groups[g].pageId;

        groupPage[g] = gp === INVALID_PAGE ? -1 : gp;
        groupLod[g] = Math.min(255, groups[g].lodLevel);
    }
    const groupEdgeSet = new Set<number>();
    const pageEdgeSet = new Set<number>();
    const groupChildren: number[][] = Array.from({ length: G }, () => []);
    const groupParents: number[][] = Array.from({ length: G }, () => []);
    const pageParents: number[][] = Array.from({ length: P }, () => []);
    const pageChildren: number[][] = Array.from({ length: P }, () => []);
    const pageLod = new Uint16Array(P);
    const pageClusterStart = new Uint32Array(P);
    const pageClusterCount = new Uint32Array(P);

    for (let p = 0; p < P; p++)
    {
        pageLod[p] = vgc.pageEntries[p].lodLevel;
        pageClusterStart[p] = vgc.pageEntries[p].clusterStart;
        pageClusterCount[p] = vgc.pageEntries[p].clusterCount;
    }

    const N = clusters.count;

    for (let c = 0; c < N; c++)
    {
        const childGroup = clusters.childGroupId[c];

        if (childGroup === INVALID_GROUP || childGroup >= G) continue;
        const parentGroup = clusters.groupId[c];

        if (parentGroup < G)
        {
            const groupKey = parentGroup * G + childGroup;

            if (!groupEdgeSet.has(groupKey))
            {
                groupEdgeSet.add(groupKey);
                groupChildren[parentGroup].push(childGroup);
                groupParents[childGroup].push(parentGroup);
            }
        }
        const parentPage = clusters.pageId[c];
        let childPage = clusters.childPageId[c];

        if (childPage === INVALID_PAGE) childPage = groupPage[childGroup];
        if (parentPage >= P || childPage < 0 || childPage >= P || childPage === parentPage) continue;
        const pageKey = parentPage * P + childPage;

        if (!pageEdgeSet.has(pageKey))
        {
            pageEdgeSet.add(pageKey);
            pageChildren[parentPage].push(childPage);
            pageParents[childPage].push(parentPage);
        }
    }
    for (let p = 0; p < P; p++)
    {
        pageParents[p].sort((a, b) => a - b);
        pageChildren[p].sort((a, b) => a - b);
    }
    for (let g = 0; g < G; g++)
    {
        groupParents[g].sort((a, b) => a - b);
        groupChildren[g].sort((a, b) => a - b);
    }
    const rootPages: number[] = [];

    for (let p = 0; p < R; p++) rootPages.push(p);

    return {
        totalPages: P,
        rootPageCount: R,
        rootPages,
        pageLod,
        pageClusterStart,
        pageClusterCount,
        parentPages: pageParents,
        childPages: pageChildren,
        groupCount: G,
        groupPage,
        groupLod,
        groupParentGroups: groupParents,
        groupChildGroups: groupChildren,
        pageEdgeCount: pageEdgeSet.size,
    };
}

/** 页优先级排序：LOD 降序（粗层优先），同 LOD 按 pageId 升序。 */
export function comparePagePriority(dag: PageDag, a: number, b: number): number
{
    const lodDiff = dag.pageLod[b] - dag.pageLod[a];

    if (lodDiff !== 0) return lodDiff;

    return a - b;
}

/** 选中簇集合 → 去重后的逻辑页集合（按页优先级排序）。 */
export function pageIdsOfSelection(vgc: VgcParsed, dag: PageDag, selectedClusters: ArrayLike<number>): number[]
{
    const clusters = vgc.parsed.clusters;
    const set = new Set<number>();

    for (let i = 0; i < selectedClusters.length; i++)
    {
        const cid = selectedClusters[i];

        if (!Number.isInteger(cid) || cid < 0 || cid >= clusters.count) continue;
        const page = clusters.pageId[cid];

        if (page >= 0 && page < dag.totalPages) set.add(page);
    }

    return Array.from(set).sort((a, b) => comparePagePriority(dag, a, b));
}

export interface AncestorClosureOptions
{
    /** 是否把常驻根页并入结果（默认 true） */
    readonly includeRoots?: boolean;
}

/**
 * 父页闭包：从给定页沿 `parentPages` 向上收集全部祖先页（防环；结果按优先级排序）。
 */
export function computeAncestorClosure(dag: PageDag, pages: Iterable<number>, options: AncestorClosureOptions = {}): number[]
{
    const includeRoots = options.includeRoots ?? true;
    const seen = new Set<number>();
    const stack: number[] = [];

    for (const page of pages)
    {
        if (!Number.isInteger(page) || page < 0 || page >= dag.totalPages) continue;
        if (!seen.has(page))
        {
            seen.add(page);
            stack.push(page);
        }
    }
    while (stack.length > 0)
    {
        const page = stack.pop()!;
        const parents = dag.parentPages[page];

        for (let i = 0; i < parents.length; i++)
        {
            const parent = parents[i];

            if (!seen.has(parent))
            {
                seen.add(parent);
                stack.push(parent);
            }
        }
    }
    if (includeRoots) for (const root of dag.rootPages) seen.add(root);

    return Array.from(seen).sort((a, b) => comparePagePriority(dag, a, b));
}

export interface SelectionResidencyOptions
{
    /** 是否把父页闭包并入请求计划（默认 false：只请求选中的最小必要页；true 为保守 DAG 闭包） */
    readonly includeAncestors?: boolean;
    /** 页预算（仅限制非根页数量；根页始终常驻；超出时优先保留粗 LOD 页） */
    readonly maxPages?: number;
}

/**
 * 由选层结果生成 DAG 驻留计划：
 * - 默认只包含选中簇所在页（不加载未选中的子页/兄弟页，不加载不必要簇）；
 * - 根页始终常驻；
 * - `maxPages` 限制非根页数量，超出时按 `(LOD 降序, pageId)` 截断并报告 `truncated`。
 */
export function planResidencyForSelection(
    vgc: VgcParsed,
    dag: PageDag,
    selectedClusters: ArrayLike<number>,
    options: SelectionResidencyOptions = {},
): ResidencyPlan
{
    const selectedPages = pageIdsOfSelection(vgc, dag, selectedClusters);
    let pages: number[];

    if (options.includeAncestors)
    {
        pages = computeAncestorClosure(dag, selectedPages, { includeRoots: false });
    }
    else
    {
        pages = selectedPages;
    }
    // 分离根页（根页由 pool 常驻；计划中的 pages 仅非根请求页）
    const nonRoot = pages.filter((p) => p >= dag.rootPageCount);
    let truncated = 0;
    let limited = nonRoot;

    if (options.maxPages !== undefined && options.maxPages >= 0 && nonRoot.length > options.maxPages)
    {
        limited = nonRoot.slice(0, options.maxPages);
        truncated = nonRoot.length - limited.length;
    }
    const pageSet = new Set<number>(limited);

    for (const root of dag.rootPages) pageSet.add(root);

    return {
        pages: limited,
        rootPages: dag.rootPages,
        truncated,
        pageSet,
    };
}

/**
 * 计算「计划页中尚未驻留且未在途」的待请求页（保持计划顺序）。
 */
export function selectMissingPages(plan: ResidencyPlan, isResident: (pageId: number) => boolean, inFlight?: ReadonlySet<number>): number[]
{
    const missing: number[] = [];

    for (const page of plan.pages)
    {
        if (isResident(page)) continue;
        if (inFlight && inFlight.has(page)) continue;
        missing.push(page);
    }

    return missing;
}

/** ghost-ancestor 旁路选项（#1059 Phase B）：父/祖先页缺失时不阻塞子页、不强制拉取祖先。 */
export interface GhostAncestorBypassOptions
{
    /** 页是否已驻留（缺省 false；根页视为常驻/无需祖先） */
    readonly isResident?: (pageId: number) => boolean;
    /** 额外视为 ghost 的页（例如刚被淘汰的祖先页） */
    readonly ghostPages?: ReadonlySet<number>;
}

export interface GhostAncestorBypassResult
{
    /** 选中页集合（原样保留，不因祖先缺失被丢弃/阻塞） */
    readonly selectedPages: readonly number[];
    /** 缺失/被旁路的祖先页（按优先级排序，去重） */
    readonly ghostAncestors: readonly number[];
    /** 存在至少一个缺失祖先的选中页 */
    readonly bypassedPages: readonly number[];
    /** 子→父边中指向缺失/ghost 祖先的边数 */
    readonly bypassedEdges: number;
    /** 从选中页向上遇到 ghost 祖先的最大深度（边数） */
    readonly maxGhostDepth: number;
}

/**
 * 计算选中页的 ghost-ancestor 旁路结果：沿页级 DAG 向上收集缺失（或已 ghost）的祖先页，
 * 但不把祖先页纳入请求、也不从选中集合中移除子页（非阻塞）；用于统计/验证 ghost bypass 与
 * 评估「跳过中间祖先下载」的收益。成环安全（已访问集合）。
 */
export function computeGhostAncestorBypass(
    dag: PageDag,
    selectedPages: Iterable<number>,
    options: GhostAncestorBypassOptions = {},
): GhostAncestorBypassResult
{
    const isResident = options.isResident ?? (() => false);
    const extraGhost = options.ghostPages ?? new Set<number>();
    const rootSet = new Set<number>(dag.rootPages);
    const selected: number[] = [];
    const selectedSet = new Set<number>();

    for (const page of selectedPages)
    {
        if (!Number.isInteger(page) || page < 0 || page >= dag.totalPages) continue;
        if (selectedSet.has(page)) continue;
        selectedSet.add(page);
        selected.push(page);
    }
    selected.sort((a, b) => comparePagePriority(dag, a, b));
    const ghostAncestors = new Set<number>();
    const bypassedPages: number[] = [];
    let bypassedEdges = 0;
    let maxGhostDepth = 0;

    for (const start of selected)
    {
        if (rootSet.has(start)) continue;
        const visited = new Set<number>([start]);
        const queue: { page: number; depth: number }[] = [{ page: start, depth: 0 }];
        let pageBypassed = false;

        while (queue.length > 0)
        {
            const { page, depth } = queue.shift()!;
            const parents = dag.parentPages[page];

            for (let i = 0; i < parents.length; i++)
            {
                const parent = parents[i];

                if (visited.has(parent)) continue;
                visited.add(parent);
                const missing = extraGhost.has(parent) || (!rootSet.has(parent) && !isResident(parent));

                if (missing)
                {
                    ghostAncestors.add(parent);
                    bypassedEdges++;
                    pageBypassed = true;
                    if (depth + 1 > maxGhostDepth) maxGhostDepth = depth + 1;
                    // 仍继续向上遍历以收集更高层祖先（ghost 链），但不再重复计边（visited 去重）
                    queue.push({ page: parent, depth: depth + 1 });
                }
                else
                {
                    queue.push({ page: parent, depth: depth + 1 });
                }
            }
        }
        if (pageBypassed) bypassedPages.push(start);
    }

    return {
        selectedPages: selected,
        ghostAncestors: Array.from(ghostAncestors).sort((a, b) => comparePagePriority(dag, a, b)),
        bypassedPages,
        bypassedEdges,
        maxGhostDepth,
    };
}

export interface GhostBypassResidencyOptions extends SelectionResidencyOptions, GhostAncestorBypassOptions
{
}

export interface GhostBypassResidencyPlan extends ResidencyPlan
{
    readonly ghostAncestors: readonly number[];
    readonly bypassedPages: readonly number[];
    readonly bypassedEdges: number;
    readonly maxGhostDepth: number;
    /** 因祖先缺失被阻塞的页（ghost bypass 语义下恒为空，保留字段供断言非阻塞） */
    readonly blockedPages: readonly number[];
}

/**
 * 带 ghost-ancestor 旁路的 DAG 驻留计划：在 `planResidencyForSelection` 基础上计算缺失祖先并统计旁路，
 * 选中页仍全部进入请求计划（父/祖先缺失不阻塞、不强制下载祖先；仅在显式 `includeAncestors` 时纳入闭包）。
 */
export function planResidencyWithGhostBypass(
    vgc: VgcParsed,
    dag: PageDag,
    selectedClusters: ArrayLike<number>,
    options: GhostBypassResidencyOptions = {},
): GhostBypassResidencyPlan
{
    const base = planResidencyForSelection(vgc, dag, selectedClusters, options);
    const selectedPages = pageIdsOfSelection(vgc, dag, selectedClusters);
    const bypass = computeGhostAncestorBypass(dag, selectedPages, {
        isResident: options.isResident,
        ghostPages: options.ghostPages,
    });
    // includeAncestors=true 时祖先已被纳入请求，不再算作旁路的 ghost 祖先（但保留统计口径说明）
    const requestedSet = new Set<number>(base.pages);

    for (const root of base.rootPages) requestedSet.add(root);
    const ghostAncestors = options.includeAncestors ? bypass.ghostAncestors.filter((p) => !requestedSet.has(p)) : bypass.ghostAncestors;

    return {
        ...base,
        ghostAncestors,
        bypassedPages: options.includeAncestors ? bypass.bypassedPages.filter((p) => base.pageSet.has(p)) : bypass.bypassedPages,
        bypassedEdges: bypass.bypassedEdges,
        maxGhostDepth: bypass.maxGhostDepth,
        blockedPages: [],
    };
}

export interface GhostAncestorTracker
{
    /** 用当前驻留页集合更新 ghost 祖先集合（祖先重新驻留时清除 ghost）；返回旁路统计 */
    readonly updateResident: (residentPages: Iterable<number>) => GhostAncestorBypassResult;
    /** 页被淘汰时：若仍有驻留后代，则标记该祖先为 ghost（后代保持驻留/可见，不被错误淘汰） */
    readonly onPageEvicted: (pageId: number) => { readonly ghosted: boolean; readonly affectedDescendants: readonly number[] };
    readonly isGhost: (pageId: number) => boolean;
    readonly ghostPages: () => number[];
    readonly isResident: (pageId: number) => boolean;
    readonly stats: () => GhostAncestorTrackerStats;
    readonly clear: () => void;
}

export interface GhostAncestorTrackerStats
{
    readonly bypassActivations: number;
    readonly ghostedPages: number;
    readonly clearedGhosts: number;
    readonly evictedAncestors: number;
    readonly affectedDescendantEvents: number;
    readonly currentGhostPages: number;
    readonly currentResidentPages: number;
}

/**
 * ghost-ancestor 状态跟踪器：维护驻留集合与 ghost 祖先集合，供控制器/多资产驻留统计与断言
 * 「祖先缺失不阻塞、不错误淘汰驻留后代、祖先回归后清除 ghost」。
 */
export function createGhostAncestorTracker(dag: PageDag): GhostAncestorTracker
{
    const resident = new Set<number>();
    let ghosts = new Set<number>();
    let bypassActivations = 0;
    let ghostedPages = 0;
    let clearedGhosts = 0;
    let evictedAncestors = 0;
    let affectedDescendantEvents = 0;

    function descendantsOf(pageId: number): number[]
    {
        const seen = new Set<number>();
        const stack: number[] = [pageId];
        const out: number[] = [];

        while (stack.length > 0)
        {
            const page = stack.pop()!;
            const children = dag.childPages[page] ?? [];

            for (const child of children)
            {
                if (seen.has(child)) continue;
                seen.add(child);
                out.push(child);
                if (resident.has(child)) affectedDescendantEvents++;
                stack.push(child);
            }
        }

        return out;
    }

    function updateResident(residentPages: Iterable<number>): GhostAncestorBypassResult
    {
        resident.clear();
        for (const p of residentPages)
        {
            if (Number.isInteger(p) && p >= 0 && p < dag.totalPages) resident.add(p);
        }
        for (const root of dag.rootPages) resident.add(root);
        const bypass = computeGhostAncestorBypass(dag, resident, { isResident: (p) => resident.has(p) });
        const nextGhosts = new Set<number>(bypass.ghostAncestors);

        for (const page of nextGhosts)
        {
            if (!ghosts.has(page))
            {
                bypassActivations++;
                ghostedPages++;
            }
        }
        for (const page of ghosts)
        {
            if (!nextGhosts.has(page)) clearedGhosts++;
        }
        ghosts = nextGhosts;

        return bypass;
    }

    function onPageEvicted(pageId: number): { readonly ghosted: boolean; readonly affectedDescendants: readonly number[] }
    {
        if (!resident.has(pageId)) return { ghosted: false, affectedDescendants: [] };
        resident.delete(pageId);
        const descendants = descendantsOf(pageId);
        const residentDescendants = descendants.filter((d) => resident.has(d));

        if (residentDescendants.length === 0)
        {
            if (ghosts.delete(pageId)) clearedGhosts++;

            return { ghosted: false, affectedDescendants: [] };
        }
        if (!ghosts.has(pageId))
        {
            ghosts.add(pageId);
            ghostedPages++;
            bypassActivations++;
        }
        evictedAncestors++;

        return { ghosted: true, affectedDescendants: residentDescendants };
    }

    return {
        updateResident,
        onPageEvicted,
        isGhost: (pageId: number) => ghosts.has(pageId),
        ghostPages: () => Array.from(ghosts).sort((a, b) => comparePagePriority(dag, a, b)),
        isResident: (pageId: number) => resident.has(pageId),
        stats: () => ({
            bypassActivations,
            ghostedPages,
            clearedGhosts,
            evictedAncestors,
            affectedDescendantEvents,
            currentGhostPages: ghosts.size,
            currentResidentPages: resident.size,
        }),
        clear: () =>
        {
            resident.clear();
            ghosts = new Set<number>();
        },
    };
}
