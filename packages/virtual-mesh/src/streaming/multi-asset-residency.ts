/**
 * 多资产/多实例页级 DAG 驻留管理器（#1059 Phase B）。
 *
 * - 每个资产注册自己的 VGC1 页级 DAG（`buildPageDag`），多个实例（同一资产多实例或不同资产）各自维护
 *   选层计划；`plan()` 把各实例计划合并为**页键 `assetId#pageId` 去重的多根请求计划**，并给出引用计数
 *   （同一页被多个实例选中时只请求一次，显存/请求不重复）；
 * - 支持多根（每资产根页常驻）与实例释放（`removeInstance` 返回引用归零、可释放的页键）；
 * - 可叠加 ghost-ancestor 旁路（`plan({ ghostAncestorBypass: true, isResident, ghostPagesByAsset })`）：
 *   父/祖先页缺失时仍保留子页请求、不阻塞，并统计被旁路的祖先与边数；被其它实例/页显式选中的页不算 ghost。
 */
import type { VgcParsed } from '../format/vgc-format';
import { encodeSharedPageKey, type SharedPageKey } from '../GPU/shared-page-pool';
import {
    buildPageDag,
    computeGhostAncestorBypass,
    planResidencyForSelection,
    type PageDag,
    type ResidencyPlan,
} from './dag-residency';

export interface MultiAssetSelectionOptions
{
    /** 是否纳入父页闭包（缺省 false：只请求选中页） */
    readonly includeAncestors?: boolean;
    /** 本实例页预算（非根页数量上限） */
    readonly maxPages?: number;
}

export interface MultiAssetResidencyOptions
{
    readonly ghostAncestorBypass?: boolean;
    /** 页是否已驻留（按资产/页号；缺省 false） */
    readonly isResident?: (assetId: string, pageId: number) => boolean;
    /** 额外视为 ghost 的页（按资产） */
    readonly ghostPagesByAsset?: Readonly<Record<string, ReadonlySet<number>>>;
}

export interface MultiAssetPageRef extends SharedPageKey
{
    readonly key: string;
    readonly lodLevel: number;
    readonly root: boolean;
    /** 被多少实例选中/引用 */
    readonly refCount: number;
    /** 仅被旁路（缺失祖先不作为请求、子页仍请求） */
    readonly ghostBypass: boolean;
}

export interface MultiAssetResidencyStats
{
    readonly assets: number;
    readonly instances: number;
    readonly uniquePages: number;
    readonly totalRefs: number;
    readonly sharedPages: number;
    /** 因多实例共享而省去的重复驻留/请求页数（totalRefs - uniquePages） */
    readonly extraRefsSaved: number;
    readonly rootPages: number;
    readonly ghostAncestors: number;
    readonly bypassedPages: number;
    readonly bypassedEdges: number;
    readonly perAsset: Readonly<Record<string, {
        readonly instances: number;
        readonly uniquePages: number;
        readonly totalRefs: number;
        readonly sharedPages: number;
        readonly rootPages: number;
        readonly ghostAncestors: number;
    }>>;
}

export interface MultiAssetResidencyPlan
{
    /** 去重后的页引用（含根页；按 assetId、pageId 排序） */
    readonly pages: readonly MultiAssetPageRef[];
    /** 多根：所有已注册资产的根页（去重） */
    readonly roots: readonly MultiAssetPageRef[];
    /** 仅非根请求页（方便直接喂给页池/调度器） */
    readonly requests: readonly MultiAssetPageRef[];
    readonly ghostAncestors: readonly SharedPageKey[];
    readonly bypassedPages: readonly SharedPageKey[];
    readonly bypassedEdges: number;
    readonly stats: MultiAssetResidencyStats;
}

export interface MultiAssetInstanceInfo
{
    readonly instanceId: string;
    readonly assetId: string;
    readonly plan: ResidencyPlan;
}

export interface MultiAssetDagResidency
{
    readonly registerAsset: (assetId: string, vgc: VgcParsed) => PageDag;
    readonly getDag: (assetId: string) => PageDag | null;
    readonly setInstanceSelection: (
        instanceId: string,
        assetId: string,
        selectedClusters: ArrayLike<number>,
        options?: MultiAssetSelectionOptions,
    ) => ResidencyPlan;
    readonly removeInstance: (instanceId: string) => string[];
    readonly instances: () => readonly MultiAssetInstanceInfo[];
    readonly plan: (options?: MultiAssetResidencyOptions) => MultiAssetResidencyPlan;
    readonly stats: () => MultiAssetResidencyStats;
    readonly clear: () => void;
}

interface AssetEntry
{
    readonly assetId: string;
    readonly vgc: VgcParsed;
    readonly dag: PageDag;
}

interface SelectionEntry
{
    readonly instanceId: string;
    readonly assetId: string;
    readonly selectedClusters: number[];
    readonly options: MultiAssetSelectionOptions;
    plane: ResidencyPlan;
    planeDirty: boolean;
}

export function createMultiAssetDagResidency(): MultiAssetDagResidency
{
    const assets = new Map<string, AssetEntry>();
    const selections = new Map<string, SelectionEntry>();

    function registerAsset(assetId: string, vgc: VgcParsed): PageDag
    {
        if (!assetId) throw new Error('多资产 DAG 驻留：assetId 不能为空');
        const existing = assets.get(assetId);

        if (existing)
        {
            if (existing.vgc === vgc) return existing.dag;
            throw new Error(`多资产 DAG 驻留：资产 ${assetId} 已注册（不同 VGC 解析结果）`);
        }
        const dag = buildPageDag(vgc);

        assets.set(assetId, { assetId, vgc, dag });

        return dag;
    }

    function recompute(selection: SelectionEntry): void
    {
        if (!selection.planeDirty) return;
        const asset = assets.get(selection.assetId);

        if (!asset) throw new Error(`多资产 DAG 驻留：未知资产 ${selection.assetId}`);
        selection.plane = planResidencyForSelection(asset.vgc, asset.dag, selection.selectedClusters, {
            includeAncestors: selection.options.includeAncestors,
            maxPages: selection.options.maxPages,
        });
        selection.planeDirty = false;
    }

    function setInstanceSelection(
        instanceId: string,
        assetId: string,
        selectedClusters: ArrayLike<number>,
        options: MultiAssetSelectionOptions = {},
    ): ResidencyPlan
    {
        if (!instanceId) throw new Error('多资产 DAG 驻留：instanceId 不能为空');
        const asset = assets.get(assetId);

        if (!asset) throw new Error(`多资产 DAG 驻留：未知资产 ${assetId}`);
        const clusters: number[] = [];

        for (let i = 0; i < selectedClusters.length; i++) clusters.push(selectedClusters[i]);
        const selection: SelectionEntry = {
            instanceId,
            assetId,
            selectedClusters: clusters,
            options: { includeAncestors: options.includeAncestors, maxPages: options.maxPages },
            plane: { pages: [], rootPages: asset.dag.rootPages, truncated: 0, pageSet: new Set(asset.dag.rootPages) },
            planeDirty: true,
        };

        recompute(selection);
        selections.set(instanceId, selection);

        return selection.plane;
    }

    function keyOfSelection(asset: AssetEntry, pageId: number): string
    {
        return encodeSharedPageKey(asset.assetId, pageId);
    }

    function refsOfSelection(selection: SelectionEntry): Set<string>
    {
        recompute(selection);
        const asset = assets.get(selection.assetId)!;
        const refs = new Set<string>();

        for (const root of selection.plane.rootPages) refs.add(keyOfSelection(asset, root));
        for (const page of selection.plane.pages) refs.add(keyOfSelection(asset, page));

        return refs;
    }

    function removeInstance(instanceId: string): string[]
    {
        const removed = selections.get(instanceId);

        if (!removed) return [];
        const removedRefs = refsOfSelection(removed);
        const stillReferenced = new Set<string>();

        // 根页属于已注册资产的常驻多根（即使无实例仍常驻），不随实例释放
        for (const asset of assets.values())
        {
            for (const root of asset.dag.rootPages) stillReferenced.add(keyOfSelection(asset, root));
        }
        for (const [id, selection] of selections)
        {
            if (id === instanceId) continue;
            for (const key of refsOfSelection(selection)) stillReferenced.add(key);
        }
        selections.delete(instanceId);

        return Array.from(removedRefs).filter((key) => !stillReferenced.has(key)).sort();
    }

    function plan(options: MultiAssetResidencyOptions = {}): MultiAssetResidencyPlan
    {
        const refMap = new Map<string, { assetId: string; pageId: number; lodLevel: number; root: boolean; refCount: number; ghostBypass: boolean }>();
        const assetInstanceCounts = new Map<string, number>();
        const addRef = (assetId: string, pageId: number, lodLevel: number, root: boolean): void =>
        {
            const key = encodeSharedPageKey(assetId, pageId);
            const existing = refMap.get(key);

            if (existing) existing.refCount++;
            else
            {
                refMap.set(key, { assetId, pageId, lodLevel, root, refCount: 1, ghostBypass: false });
            }
        };

        for (const selection of selections.values())
        {
            recompute(selection);
            const asset = assets.get(selection.assetId)!;

            assetInstanceCounts.set(asset.assetId, (assetInstanceCounts.get(asset.assetId) ?? 0) + 1);
            for (const root of selection.plane.rootPages) addRef(asset.assetId, root, asset.dag.pageLod[root] ?? 0, true);
            for (const page of selection.plane.pages) addRef(asset.assetId, page, asset.dag.pageLod[page] ?? 0, false);
        }
        // 每个已注册但暂无实例的资产也保留根页（多根常驻；确定性）
        for (const asset of assets.values())
        {
            if (assetInstanceCounts.has(asset.assetId)) continue;
            for (const root of asset.dag.rootPages) addRef(asset.assetId, root, asset.dag.pageLod[root] ?? 0, true);
        }

        const ghostAncestorsMap = new Map<string, { assetId: string; pageId: number }>();
        const bypassedPagesMap = new Map<string, { assetId: string; pageId: number }>();
        let bypassedEdges = 0;

        if (options.ghostAncestorBypass)
        {
            for (const selection of selections.values())
            {
                const asset = assets.get(selection.assetId)!;
                const bypass = computeGhostAncestorBypass(asset.dag, selection.plane.pageSet, {
                    isResident: (pageId) => options.isResident?.(asset.assetId, pageId) ?? false,
                    ghostPages: options.ghostPagesByAsset?.[asset.assetId],
                });

                for (const ghost of bypass.ghostAncestors)
                {
                    const key = encodeSharedPageKey(asset.assetId, ghost);

                    // 被其它实例/页显式请求的页不算 ghost 祖先
                    if (refMap.has(key)) continue;
                    if (!ghostAncestorsMap.has(key)) ghostAncestorsMap.set(key, { assetId: asset.assetId, pageId: ghost });
                }
                for (const page of bypass.bypassedPages)
                {
                    const key = encodeSharedPageKey(asset.assetId, page);

                    if (!bypassedPagesMap.has(key)) bypassedPagesMap.set(key, { assetId: asset.assetId, pageId: page });
                }
                bypassedEdges += bypass.bypassedEdges;
            }
        }

        const pages: MultiAssetPageRef[] = Array.from(refMap.entries())
            .map(([key, ref]) => ({
                key,
                assetId: ref.assetId,
                pageId: ref.pageId,
                lodLevel: ref.lodLevel,
                root: ref.root,
                refCount: ref.refCount,
                ghostBypass: options.ghostAncestorBypass ? bypassedPagesMap.has(key) : false,
            }))
            .sort((a, b) => (a.assetId === b.assetId ? a.pageId - b.pageId : a.assetId < b.assetId ? -1 : 1));
        const roots = pages.filter((p) => p.root);
        const requests = pages.filter((p) => !p.root);
        const ghostAncestors: SharedPageKey[] = Array.from(ghostAncestorsMap.values())
            .map((g) => ({ assetId: g.assetId, pageId: g.pageId }))
            .sort((a, b) => (a.assetId === b.assetId ? a.pageId - b.pageId : a.assetId < b.assetId ? -1 : 1));
        const bypassedPages: SharedPageKey[] = Array.from(bypassedPagesMap.values())
            .map((g) => ({ assetId: g.assetId, pageId: g.pageId }))
            .sort((a, b) => (a.assetId === b.assetId ? a.pageId - b.pageId : a.assetId < b.assetId ? -1 : 1));

        const perAsset: Record<string, { instances: number; uniquePages: number; totalRefs: number; sharedPages: number; rootPages: number; ghostAncestors: number }> = {};

        for (const assetId of assets.keys())
        {
            perAsset[assetId] = { instances: 0, uniquePages: 0, totalRefs: 0, sharedPages: 0, rootPages: 0, ghostAncestors: 0 };
        }
        let totalRefs = 0;
        let sharedPages = 0;
        let totalUniquePages = 0;
        let rootPagesCount = 0;

        for (const page of pages)
        {
            const entry = perAsset[page.assetId];

            if (entry)
            {
                entry.uniquePages++;
                entry.totalRefs += page.refCount;
                if (page.refCount > 1) entry.sharedPages++;
                if (page.root) entry.rootPages++;
            }
            totalUniquePages++;
            totalRefs += page.refCount;
            if (page.refCount > 1) sharedPages++;
            if (page.root) rootPagesCount++;
        }
        for (const [assetId, count] of assetInstanceCounts) perAsset[assetId].instances = count;
        for (const ghost of ghostAncestors)
        {
            const entry = perAsset[ghost.assetId];

            if (entry) entry.ghostAncestors++;
        }
        const stats: MultiAssetResidencyStats = {
            assets: assets.size,
            instances: selections.size,
            uniquePages: totalUniquePages,
            totalRefs,
            sharedPages,
            extraRefsSaved: totalRefs - totalUniquePages,
            rootPages: rootPagesCount,
            ghostAncestors: ghostAncestors.length,
            bypassedPages: bypassedPages.length,
            bypassedEdges,
            perAsset,
        };

        return { pages, roots, requests, ghostAncestors, bypassedPages, bypassedEdges, stats };
    }

    function instances(): readonly MultiAssetInstanceInfo[]
    {
        const out: MultiAssetInstanceInfo[] = [];

        for (const selection of selections.values())
        {
            recompute(selection);
            out.push({ instanceId: selection.instanceId, assetId: selection.assetId, plan: selection.plane });
        }

        return out;
    }

    return {
        registerAsset,
        getDag: (assetId: string) => assets.get(assetId)?.dag ?? null,
        setInstanceSelection,
        removeInstance,
        instances,
        plan,
        stats: () => plan().stats,
        clear: () =>
        {
            selections.clear();
            assets.clear();
        },
    };
}
