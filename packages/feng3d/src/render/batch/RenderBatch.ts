import type { RenderObject } from '@feng3d/webgpu';

/**
 * 排序与合并键支持的原始类型。
 *
 * 调用方应使用能够稳定标识材质、几何或渲染状态的键；阶段 1 不要求键可序列化，
 * 但同一批输入中相同对象的键必须保持一致。
 */
export type RenderDataKey = string | number;

/**
 * 材质参数快照支持的数值。
 *
 * 标量对应单个 uniform，数组对应向量 / 矩阵参数。纹理、采样器等无法按数值
 * 插值的资源必须编码进材质实例键，不能依赖容差比较。
 */
export type RenderMaterialParameterValue = number | readonly number[];

/** 材质参数名到数值快照的只读映射。 */
export type RenderMaterialParameters = Readonly<Record<string, RenderMaterialParameterValue>>;

/**
 * 材质参数容差。
 *
 * `defaultTolerance` 是未单独配置参数的默认最大绝对误差；`byParameter`
 * 可为颜色、粗糙度等不同参数设置独立窗口。所有容差必须是非负有限数。
 */
export interface RenderMaterialParameterTolerance
{
    /** 未在 `byParameter` 中声明的参数使用的容差。 */
    readonly defaultTolerance: number;
    /** 按材质参数名覆盖的容差。 */
    readonly byParameter?: Readonly<Record<string, number>>;
}

/** 单一数值，或按参数名展开的容差配置。 */
export type RenderMaterialParameterToleranceValue = number | RenderMaterialParameterTolerance;

/**
 * 收集渲染数据时由渲染路径提供的最小描述。
 *
 * `renderObject` 保留现有渲染数据，排序键则把材质、几何与渲染状态的身份显式带入
 * 批处理层。这样批处理模块无需依赖 `Renderable` 或具体材质类型。
 */
export interface RenderDataSource
{
    /** 稳定标识，用于测试、诊断和合批结果追踪。 */
    readonly id: string;
    /** 现有渲染路径产出的渲染对象。 */
    readonly renderObject: RenderObject;
    /** 材质身份键；相同键表示可以进入同一材质组。 */
    readonly materialKey: RenderDataKey;
    /** 几何身份键；相同键表示可以复用同一份几何数据。 */
    readonly geometryKey: RenderDataKey;
    /** 材质类型键；参数快照相同时，不同材质实例可进入同一批。 */
    readonly materialTypeKey?: RenderDataKey;
    /** 参与合批判定的材质参数快照。 */
    readonly materialParameters?: RenderMaterialParameters;
    /** 可选渲染状态键，例如混合、深度或剔除状态组合。 */
    readonly stateKey?: RenderDataKey;
}

/**
 * 批处理层使用的不可变渲染数据条目。
 */
export interface RenderData
{
    /**
     * 批处理节点判别字段。
     *
     * 这里刻意不使用 `__type__`：批处理计划含运行时 `RenderObject` 与 GPU 绑定资源，
     * 不是可由编辑器属性面板构造的场景数据。
     */
    readonly kind: 'renderData';
    /** 稳定标识。 */
    readonly id: string;
    /** 现有渲染路径产出的渲染对象。 */
    readonly renderObject: RenderObject;
    /** 材质身份键。 */
    readonly materialKey: RenderDataKey;
    /** 几何身份键。 */
    readonly geometryKey: RenderDataKey;
    /** 材质类型键。 */
    readonly materialTypeKey?: RenderDataKey;
    /** 用于容差判定的材质参数快照。 */
    readonly materialParameters?: RenderMaterialParameters;
    /** 可选渲染状态键。 */
    readonly stateKey?: RenderDataKey;
    /** 收集时的原始下标，用于稳定排序与诊断。 */
    readonly sourceIndex: number;
}

/**
 * 一个已经由合并插件处理过的多层批处理节点。
 */
export interface RenderDataBatch
{
    /** 批处理节点判别字段；原因见 {@link RenderData.kind}。 */
    readonly kind: 'renderBatch';
    /** 本次批处理运行内的稳定标识。 */
    readonly id: string;
    /** 生成该节点的插件名。 */
    readonly plugin: string;
    /** 合并结果共同使用的材质身份键。 */
    readonly materialKey: RenderDataKey;
    /** 合并结果共同使用的几何身份键。 */
    readonly geometryKey: RenderDataKey;
    /** 合并结果共同使用的材质类型键。 */
    readonly materialTypeKey?: RenderDataKey;
    /** 合并结果采用的代表性材质参数快照。 */
    readonly materialParameters?: RenderMaterialParameters;
    /** 合并结果共同使用的可选渲染状态键。 */
    readonly stateKey?: RenderDataKey;
    /** 按原顺序保存的两侧节点；允许节点本身仍是批处理节点。 */
    readonly children: readonly RenderBatchNode[];
    /** 合并树深度，叶节点为 0。 */
    readonly depth: number;
    /** 当前节点覆盖的渲染数据数量。 */
    readonly renderDataCount: number;
}

/**
 * 批处理输入或合并结果节点。
 */
export type RenderBatchNode = RenderData | RenderDataBatch;

/**
 * 排序键类别。
 */
export type RenderSortKeyKind = 'material' | 'materialType' | 'geometry' | 'state';

/**
 * 一次稳定排序期间共享的键次序。
 *
 * 次序按键在输入中首次出现的位置建立。这样不会为了字典序而打乱场景原本倾向的绘制顺序，
 * 同时能把后续出现的同键条目放到同一组。
 */
export interface RenderSortContext
{
    /**
     * 获取某个键在输入中的首次出现序号。
     *
     * @param kind 排序键类别
     * @param key 键值
     * @returns 首次出现序号；未登记的键返回 `Number.MAX_SAFE_INTEGER`
     */
    rank(kind: RenderSortKeyKind, key?: RenderDataKey): number;
}

/**
 * 排序插件契约。
 *
 * 多个插件按数组顺序组成词典序比较器：前一个插件返回非零结果时即为最终结果，
 * 只在相等时继续询问后一个插件。最终仍相等时由排序器按 `sourceIndex` 保持原序。
 */
export interface RenderSortPlugin
{
    /** 插件名，用于诊断和排序插件组合。 */
    readonly name: string;
    /**
     * 比较两个渲染数据条目。
     *
     * @param left 左侧条目
     * @param right 右侧条目
     * @param context 本次排序的键次序
     * @returns 负数表示 `left` 在前，正数表示 `right` 在前，0 表示相等
     */
    compare(left: RenderData, right: RenderData, context: RenderSortContext): number;
}

/**
 * 合并插件调用上下文。
 */
export interface RenderMergeContext
{
    /**
     * 创建本次批处理运行内唯一的批处理节点标识。
     *
     * @param pluginName 正在创建节点的插件名
     * @returns 唯一标识
     */
    nextBatchId(pluginName: string): string;
}

/**
 * 合并插件契约。
 *
 * `canMerge` 必须是只读检查；`merge` 必须返回新节点且不能修改两侧输入。
 * 合并结果允许继续作为后续条目的 `canMerge` 输入，从而形成多层合并树。
 */
export interface RenderMergePlugin
{
    /** 插件名，用于诊断和统计。 */
    readonly name: string;
    /**
     * 检查两个相邻节点是否可以合并。
     *
     * @param left 左侧节点
     * @param right 右侧节点
     * @param context 合并上下文
     * @returns 可以合并时返回 true
     */
    canMerge(left: RenderBatchNode, right: RenderBatchNode, context: RenderMergeContext): boolean;
    /**
     * 合并两个相邻节点。
     *
     * @param left 左侧节点
     * @param right 右侧节点
     * @param context 合并上下文
     * @returns 新的合并节点
     */
    merge(left: RenderBatchNode, right: RenderBatchNode, context: RenderMergeContext): RenderDataBatch;
}

/**
 * 批处理选项。
 */
export interface RenderBatchOptions
{
    /** 排序插件；省略时使用状态、材质、几何的默认插件链。传入空数组表示不排序。 */
    readonly sortPlugins?: readonly RenderSortPlugin[];
    /** 合并插件；省略时使用同材质同几何实例合并插件。传入空数组表示不合并。 */
    readonly mergePlugins?: readonly RenderMergePlugin[];
}

/**
 * 单个合并插件的执行统计。
 */
export interface RenderMergePluginStats
{
    /** 插件名。 */
    readonly plugin: string;
    /** 实际执行的合并次数。 */
    readonly mergeCount: number;
}

/**
 * 批处理统计。
 */
export interface RenderBatchStats
{
    /** 输入条目数。 */
    readonly inputCount: number;
    /** 输出节点数。 */
    readonly outputCount: number;
    /** 合批前的计划 draw call 数。 */
    readonly drawCallBefore: number;
    /** 合批后的计划 draw call 数。 */
    readonly drawCallAfter: number;
    /** 合批前的计划实例数。 */
    readonly instanceCountBefore: number;
    /** 合批后的计划实例数。 */
    readonly instanceCountAfter: number;
    /** 顶层实例批数量。 */
    readonly batchCount: number;
    /** 无法合批、保留独立绘制的叶节点数量。 */
    readonly fallbackCount: number;
    /** 合并操作总次数。 */
    readonly mergeCount: number;
    /** 按插件拆分的合并次数。 */
    readonly byPlugin: readonly RenderMergePluginStats[];
}

/**
 * 批处理结果。
 */
export interface RenderBatchResult
{
    /** 收集后、排序前的原始条目。 */
    readonly input: readonly RenderData[];
    /** 排序后的条目。 */
    readonly ordered: readonly RenderData[];
    /** 合并后的顶层节点，顺序即为下一阶段应提交的顺序。 */
    readonly nodes: readonly RenderBatchNode[];
    /** 本次运行统计。 */
    readonly stats: RenderBatchStats;
}

/**
 * 把渲染路径提供的数据收集为批处理条目。
 *
 * @param sources 渲染路径的最小数据描述
 * @returns 新数组；每个条目的 `sourceIndex` 对应当前数组下标
 */
export function collectRenderData(sources: readonly RenderDataSource[]): readonly RenderData[]
{
    const result: RenderData[] = [];

    for (let i = 0; i < sources.length; i++)
    {
        const source = sources[i];
        result.push({
            kind: 'renderData',
            id: source.id,
            renderObject: source.renderObject,
            materialKey: source.materialKey,
            geometryKey: source.geometryKey,
            materialTypeKey: source.materialTypeKey,
            materialParameters: source.materialParameters,
            stateKey: source.stateKey,
            sourceIndex: i,
        });
    }

    return result;
}

function compareSortKey(
    kind: RenderSortKeyKind,
    left: RenderDataKey | undefined,
    right: RenderDataKey | undefined,
    context: RenderSortContext,
): number
{
    if (left === right) return 0;

    return context.rank(kind, left) - context.rank(kind, right);
}

/**
 * 按材质首次出现顺序排序。
 */
export const renderMaterialSortPlugin: RenderSortPlugin = {
    name: 'material',
    compare(left, right, context)
    {
        return compareSortKey('material', left.materialKey, right.materialKey, context);
    },
};

/**
 * 按几何首次出现顺序排序。
 */
export const renderGeometrySortPlugin: RenderSortPlugin = {
    name: 'geometry',
    compare(left, right, context)
    {
        return compareSortKey('geometry', left.geometryKey, right.geometryKey, context);
    },
};

/**
 * 按材质类型首次出现顺序排序。
 *
 * 未提供 `materialTypeKey` 时退回材质实例键，保持阶段 1 调用方现有语义。
 */
export const renderMaterialTypeSortPlugin: RenderSortPlugin = {
    name: 'material-type',
    compare(left, right, context)
    {
        return compareSortKey(
            'materialType',
            left.materialTypeKey ?? left.materialKey,
            right.materialTypeKey ?? right.materialKey,
            context,
        );
    },
};

/**
 * 按渲染状态首次出现顺序排序；缺失状态排在已声明状态之后。
 */
export const renderStateSortPlugin: RenderSortPlugin = {
    name: 'state',
    compare(left, right, context)
    {
        return compareSortKey('state', left.stateKey, right.stateKey, context);
    },
};

/**
 * 合批候选集策略：状态 → 几何 → 材质类型 → 材质实例。
 *
 * 先保证不可跨越的渲染状态，再把相同几何与材质类型相邻排列，使参数在容差内的
 * 材质实例更容易成为相邻节点。所有键相同时仍由 `sourceIndex` 保持稳定。
 */
export const renderBatchGroupSortPlugin: RenderSortPlugin = {
    name: 'batch-group',
    compare(left, right, context)
    {
        const byState = compareSortKey('state', left.stateKey, right.stateKey, context);
        if (byState !== 0) return byState;

        const byGeometry = compareSortKey('geometry', left.geometryKey, right.geometryKey, context);
        if (byGeometry !== 0) return byGeometry;

        const byMaterialType = compareSortKey(
            'materialType',
            left.materialTypeKey ?? left.materialKey,
            right.materialTypeKey ?? right.materialKey,
            context,
        );
        if (byMaterialType !== 0) return byMaterialType;

        return compareSortKey('material', left.materialKey, right.materialKey, context);
    },
};

/**
 * 获取默认排序插件链。
 *
 * 顺序为状态 → 材质 → 几何：先保证不可跨越的渲染状态，再缩小材质切换，最后复用几何。
 * 每次返回新数组，调用方修改结果不会污染其他批处理。
 *
 * @returns 默认排序插件数组
 */
export function getDefaultRenderSortPlugins(): readonly RenderSortPlugin[]
{
    return [renderStateSortPlugin, renderMaterialSortPlugin, renderGeometrySortPlugin];
}

function createRenderSortContext(data: readonly RenderData[]): RenderSortContext
{
    const materialRanks = collectRanks(data, 'material');
    const materialTypeRanks = collectMaterialTypeRanks(data);
    const geometryRanks = collectRanks(data, 'geometry');
    const stateRanks = collectRanks(data, 'state');

    return {
        rank(kind, key)
        {
            if (key === undefined) return Number.MAX_SAFE_INTEGER;

            const ranks = kind === 'material'
                ? materialRanks
                : kind === 'materialType'
                    ? materialTypeRanks
                    : kind === 'geometry'
                        ? geometryRanks
                        : stateRanks;

            return ranks.get(key) ?? Number.MAX_SAFE_INTEGER;
        },
    };
}

function collectRanks(data: readonly RenderData[], kind: RenderSortKeyKind): Map<RenderDataKey, number>
{
    const ranks = new Map<RenderDataKey, number>();

    for (let i = 0; i < data.length; i++)
    {
        const key = kind === 'material'
            ? data[i].materialKey
            : kind === 'geometry'
                ? data[i].geometryKey
                : data[i].stateKey;

        if (key !== undefined && !ranks.has(key)) ranks.set(key, ranks.size);
    }

    return ranks;
}

function collectMaterialTypeRanks(data: readonly RenderData[]): Map<RenderDataKey, number>
{
    const ranks = new Map<RenderDataKey, number>();

    for (let i = 0; i < data.length; i++)
    {
        const key = data[i].materialTypeKey ?? data[i].materialKey;
        if (!ranks.has(key)) ranks.set(key, ranks.size);
    }

    return ranks;
}

/**
 * 使用插件链稳定排序渲染数据。
 *
 * 排序器不修改输入数组；插件均返回相等时保持 `sourceIndex` 原序。
 *
 * @param data 待排序渲染数据
 * @param plugins 排序插件链，省略时使用 {@link getDefaultRenderSortPlugins}
 * @returns 排序后的新数组
 */
export function sortRenderData(
    data: readonly RenderData[],
    plugins: readonly RenderSortPlugin[] = getDefaultRenderSortPlugins(),
): readonly RenderData[]
{
    const context = createRenderSortContext(data);
    const indexed = data.map((item) => ({ item, sourceIndex: item.sourceIndex }));

    indexed.sort((left, right) =>
    {
        for (let i = 0; i < plugins.length; i++)
        {
            const compared = plugins[i].compare(left.item, right.item, context);
            if (compared !== 0) return compared < 0 ? -1 : 1;
        }

        return left.sourceIndex - right.sourceIndex;
    });

    return indexed.map((entry) => entry.item);
}

/**
 * 判断节点是否为叶渲染数据。
 *
 * @param node 批处理节点
 * @returns 是叶节点时返回 true
 */
export function isRenderData(node: RenderBatchNode): node is RenderData
{
    return node.kind === 'renderData';
}

function getRenderDataCount(node: RenderBatchNode): number
{
    return isRenderData(node) ? 1 : node.renderDataCount;
}

function createInstanceMergeBatch(
    pluginName: string,
    left: RenderBatchNode,
    right: RenderBatchNode,
    context: RenderMergeContext,
): RenderDataBatch
{
    return {
        kind: 'renderBatch',
        id: context.nextBatchId(pluginName),
        plugin: pluginName,
        materialKey: left.materialKey,
        geometryKey: left.geometryKey,
        materialTypeKey: left.materialTypeKey,
        materialParameters: left.materialParameters,
        stateKey: left.stateKey,
        children: [left, right],
        depth: Math.max(isRenderData(left) ? 0 : left.depth, isRenderData(right) ? 0 : right.depth) + 1,
        renderDataCount: getRenderDataCount(left) + getRenderDataCount(right),
    };
}

function getMaterialTypeKey(node: RenderBatchNode): RenderDataKey
{
    return node.materialTypeKey ?? node.materialKey;
}

function resolveParameterTolerance(
    parameterName: string,
    tolerance: RenderMaterialParameterToleranceValue,
): number
{
    if (typeof tolerance === 'number') return tolerance;

    return tolerance.byParameter?.[parameterName] ?? tolerance.defaultTolerance;
}

function isFiniteNonNegative(value: number): boolean
{
    return Number.isFinite(value) && value >= 0;
}

function isParameterWithinTolerance(
    left: RenderMaterialParameterValue,
    right: RenderMaterialParameterValue,
    tolerance: number,
): boolean
{
    const epsilon = 1e-12;

    if (typeof left === 'number' && typeof right === 'number')
    {
        return Number.isFinite(left)
            && Number.isFinite(right)
            && Math.abs(left - right) <= tolerance + epsilon;
    }

    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;

    for (let i = 0; i < left.length; i++)
    {
        if (!Number.isFinite(left[i]) || !Number.isFinite(right[i])) return false;
        if (Math.abs(left[i] - right[i]) > tolerance + epsilon) return false;
    }

    return true;
}

/**
 * 判断两份材质参数快照是否可共用一次绘制。
 *
 * 比较只接受数值标量和数值数组。参数集合必须完全相同；缺失参数不会被当作零。
 * 任一数值非有限、数组长度不同或绝对差超过对应容差时返回 `false`。
 *
 * @param left 左侧参数快照
 * @param right 右侧参数快照
 * @param tolerance 统一容差或按参数名配置的容差
 * @returns 所有参数均在容差内时返回 `true`
 */
export function isRenderMaterialParameterCompatible(
    left: RenderMaterialParameters,
    right: RenderMaterialParameters,
    tolerance: RenderMaterialParameterToleranceValue = 0,
): boolean
{
    if (typeof tolerance === 'number')
    {
        if (!isFiniteNonNegative(tolerance)) return false;
    }
    else
    {
        if (!isFiniteNonNegative(tolerance.defaultTolerance)) return false;

        const byParameter = tolerance.byParameter;
        if (byParameter)
        {
            const names = Object.keys(byParameter);
            for (let i = 0; i < names.length; i++)
            {
                if (!isFiniteNonNegative(byParameter[names[i]])) return false;
            }
        }
    }

    const leftNames = Object.keys(left);
    const rightNames = Object.keys(right);
    if (leftNames.length !== rightNames.length) return false;

    for (let i = 0; i < leftNames.length; i++)
    {
        const name = leftNames[i];
        if (!Object.prototype.hasOwnProperty.call(right, name)) return false;

        const parameterTolerance = resolveParameterTolerance(name, tolerance);
        if (!isParameterWithinTolerance(left[name], right[name], parameterTolerance)) return false;
    }

    return true;
}

function hasSameBatchKeys(
    left: RenderBatchNode,
    right: RenderBatchNode,
    tolerance: RenderMaterialParameterToleranceValue,
): boolean
{
    if (left.geometryKey !== right.geometryKey) return false;
    if (left.stateKey !== right.stateKey) return false;
    if (getMaterialTypeKey(left) !== getMaterialTypeKey(right)) return false;

    const leftParameters = left.materialParameters;
    const rightParameters = right.materialParameters;
    if (leftParameters === undefined || rightParameters === undefined)
    {
        return leftParameters === rightParameters && left.materialKey === right.materialKey;
    }

    return isRenderMaterialParameterCompatible(leftParameters, rightParameters, tolerance);
}

/** 同材质类型、同几何、同渲染状态实例合批插件的配置。 */
export interface SameMaterialGeometryInstanceMergePluginOptions
{
    /** 插件名；省略时使用稳定的默认名。 */
    readonly name?: string;
    /** 材质参数容差；省略时为 0（参数必须完全相同）。 */
    readonly parameterTolerance?: RenderMaterialParameterToleranceValue;
}

/**
 * 创建同材质类型、同几何、同渲染状态的实例合批插件。
 *
 * 未提供材质参数快照时保持阶段 1 的严格 `materialKey` 判定；两侧都提供快照时，
 * 才允许不同材质实例按容差合并。参数快照应由调用方包含所有 GPU 可见数值参数。
 *
 * @param options 插件名与参数容差
 * @returns 新的合并插件
 */
export function createSameMaterialGeometryInstanceMergePlugin(
    options: SameMaterialGeometryInstanceMergePluginOptions = {},
): RenderMergePlugin
{
    const pluginName = options.name ?? 'same-material-geometry-instance';
    const parameterTolerance = options.parameterTolerance ?? 0;

    return {
        name: pluginName,
        canMerge(left, right)
        {
            return hasSameBatchKeys(left, right, parameterTolerance);
        },
        merge(left, right, context)
        {
            return createInstanceMergeBatch(pluginName, left, right, context);
        },
    };
}

/**
 * 同材质类型、同几何、同渲染状态的实例合批插件。
 *
 * 兼容阶段 1 的严格材质实例键行为；需要跨材质实例按参数容差合批时，使用
 * {@link createSameMaterialGeometryInstanceMergePlugin} 注入容差配置。
 */
export const sameMaterialGeometryInstanceMergePlugin: RenderMergePlugin =
    createSameMaterialGeometryInstanceMergePlugin();

/**
 * 获取默认合并插件链。
 *
 * @returns 默认合并插件数组
 */
export function getDefaultRenderMergePlugins(): readonly RenderMergePlugin[]
{
    return [sameMaterialGeometryInstanceMergePlugin];
}

/**
 * 执行收集结果之后的完整批处理：稳定排序、按顺序合并且允许合并结果继续参与下一轮合并。
 *
 * @param input 已收集的渲染数据
 * @param options 排序与合并插件
 * @returns 合批结果与统计
 */
export function batchRenderData(
    input: readonly RenderData[],
    options: RenderBatchOptions = {},
): RenderBatchResult
{
    const sortPlugins = options.sortPlugins ?? getDefaultRenderSortPlugins();
    const mergePlugins = options.mergePlugins ?? getDefaultRenderMergePlugins();
    const ordered = sortRenderData(input, sortPlugins);
    const nodes: RenderBatchNode[] = [];
    const mergeCounts = new Map<string, number>();
    let nextBatchIndex = 0;
    const mergeContext: RenderMergeContext = {
        nextBatchId(pluginName)
        {
            nextBatchIndex++;
            return `${pluginName}:${nextBatchIndex}`;
        },
    };

    for (let i = 0; i < ordered.length; i++)
    {
        let current: RenderBatchNode = ordered[i];

        if (nodes.length > 0)
        {
            const left = nodes[nodes.length - 1];
            let merged = false;

            for (let j = 0; j < mergePlugins.length; j++)
            {
                const plugin = mergePlugins[j];
                if (!plugin.canMerge(left, current, mergeContext)) continue;

                const next = plugin.merge(left, current, mergeContext);
                if ((next as unknown) === left || (next as unknown) === current)
                {
                    throw new Error(`[RenderBatch] 合并插件「${plugin.name}」必须返回新节点。`);
                }

                nodes[nodes.length - 1] = next;
                mergeCounts.set(plugin.name, (mergeCounts.get(plugin.name) ?? 0) + 1);
                current = next;
                merged = true;
                break;
            }

            if (merged) continue;
        }

        nodes.push(current);
    }

    const byPlugin: RenderMergePluginStats[] = [];
    let mergeCount = 0;
    mergeCounts.forEach((count, plugin) =>
    {
        byPlugin.push({ plugin, mergeCount: count });
        mergeCount += count;
    });

    let instanceCountAfter = 0;
    let batchCount = 0;
    let fallbackCount = 0;
    for (let i = 0; i < nodes.length; i++)
    {
        const node = nodes[i];
        instanceCountAfter += getRenderDataCount(node);
        if (isRenderData(node)) fallbackCount++;
        else batchCount++;
    }

    return {
        input,
        ordered,
        nodes,
        stats: {
            inputCount: input.length,
            outputCount: nodes.length,
            drawCallBefore: input.length,
            drawCallAfter: nodes.length,
            instanceCountBefore: input.length,
            instanceCountAfter,
            batchCount,
            fallbackCount,
            mergeCount,
            byPlugin,
        },
    };
}

/**
 * 按顺序展开节点包含的叶渲染数据。
 *
 * @param node 批处理节点
 * @returns 新数组，顺序与合并前一致
 */
export function flattenRenderBatchNode(node: RenderBatchNode): readonly RenderData[]
{
    if (isRenderData(node)) return [node];

    const result: RenderData[] = [];
    for (let i = 0; i < node.children.length; i++)
    {
        result.push(...flattenRenderBatchNode(node.children[i]));
    }

    return result;
}
