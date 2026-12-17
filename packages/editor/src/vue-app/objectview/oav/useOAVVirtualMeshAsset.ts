import { computed, onMounted, reactive, ref, watch } from 'vue';
import {
    createVirtualMeshAsset,
    detectVirtualMeshAssetFormat,
    validateVirtualMeshAsset,
    type VirtualMeshAsset,
} from '@feng3d/virtual-mesh';
import { isHostAvailable } from '../../../assets/EditorRS';
import {
    createVirtualMeshThumbnailDataUrl,
    listProjectVirtualMeshAssets,
    loadVirtualMeshThumbnailDataUrl,
    resolveVirtualMeshAssetReference,
    resolveVirtualMeshRuntimeReference,
    type ProjectVirtualMeshAssetEntry,
} from '../../../assets/virtualMeshProject';
import { resolvePreviewAssetUrl } from '../../../feng3d/virtualMeshPreview';

/** OAVVirtualMeshAsset 组件 Props */
export interface OAVVirtualMeshAssetProps
{
    name: string;
    owner: Record<string, unknown>;
    editable: boolean;
    attributeViewInfo?: { label?: string };
}

/**
 * 虚拟几何资产专属控件（#1062 Phase B）：资产 URL 输入 + 项目资产选择 + 缩略图 + 引用解析。
 *
 * 写回走 `r_owner[name] = asset`（createOAVComponent 已把 owner 换成写桥，写入通知引擎响应式）；
 * 缩略图优先使用项目描述引用的 SVG，否则按元数据生成确定性占位图。
 */
export function useOAVVirtualMeshAsset(props: OAVVirtualMeshAssetProps)
{
    // 注意：props.owner 是写桥代理，reactive 包一层读取响应式更新、写入经代理落到 feng3d 响应式
    const r_owner = reactive(props.owner);
    const draft = ref('');
    const selectedPath = ref('');
    const entries = ref<ProjectVirtualMeshAssetEntry[]>([]);
    const manifestAssets = ref<string[]>([]);
    const resolvedUrl = ref('');
    const message = ref('');
    const thumbnailOverride = ref('');
    const busy = ref(false);
    const hostAvailable = ref(false);

    const label = computed(() => props.attributeViewInfo?.label || props.name);

    const currentAsset = computed<VirtualMeshAsset | undefined>(() =>
    {
        const value = r_owner[props.name];

        return value && typeof value === 'object' ? value as VirtualMeshAsset : undefined;
    });

    const currentEntry = computed<ProjectVirtualMeshAssetEntry | null>(() =>
    {
        const asset = currentAsset.value;

        if (!asset) return null;

        return entries.value.find((entry) =>
            Boolean(asset.assetId && entry.asset.assetId === asset.assetId)
            || entry.asset.assetUrl === asset.assetUrl
            || entry.asset.name === asset.name) ?? null;
    });

    const thumbnailUrl = computed(() =>
    {
        if (thumbnailOverride.value) return thumbnailOverride.value;
        const entry = currentEntry.value;

        if (entry?.thumbnailDataUrl) return entry.thumbnailDataUrl;
        if (currentAsset.value) return createVirtualMeshThumbnailDataUrl(currentAsset.value);

        return createVirtualMeshThumbnailDataUrl(createVirtualMeshAsset({ assetUrl: draft.value }));
    });

    const metadataText = computed(() =>
    {
        const asset = currentAsset.value;

        if (!asset) return '未设置资产';
        const parts: string[] = [];

        if (asset.format) parts.push(String(asset.format).toUpperCase());
        if (asset.sourceTriangles !== undefined) parts.push(`${asset.sourceTriangles.toLocaleString()} tri`);
        if (asset.totalClusters !== undefined) parts.push(`${asset.totalClusters} 簇`);
        if (asset.totalPages !== undefined) parts.push(`${asset.totalPages} 页`);
        if (asset.maxLodLevel !== undefined) parts.push(`LOD ${asset.maxLodLevel}`);
        if (asset.sourceBytes !== undefined) parts.push(`${(asset.sourceBytes / 1048576).toFixed(2)} MB`);

        return parts.length > 0 ? parts.join(' · ') : '仅引用（无缓存元数据）';
    });

    watch(currentAsset, (asset) =>
    {
        if (!asset) return;
        if (draft.value !== asset.assetUrl) draft.value = asset.assetUrl ?? '';
        const entry = entries.value.find((item) =>
            Boolean(asset.assetId && item.asset.assetId === asset.assetId)
            || item.asset.assetUrl === asset.assetUrl
            || item.asset.name === asset.name);

        selectedPath.value = entry?.descriptorPath ?? '';
        thumbnailOverride.value = '';
        void refreshResolved(asset.assetUrl ?? '', asset);
    }, { immediate: true });

    watch(draft, () =>
    {
        if (currentAsset.value?.assetUrl !== draft.value) selectedPath.value = '';
    });

    async function refreshResolved(assetUrl: string, asset?: VirtualMeshAsset): Promise<void>
    {
        const trimmed = assetUrl.trim();
        const assetId = asset?.assetId?.trim() ?? '';
        const token = trimmed || (assetId ? `assetId:${assetId}` : '');

        if (token === '')
        {
            resolvedUrl.value = '';
            message.value = '';

            return;
        }
        try
        {
            // #1062 Phase C：带 assetId 的引用优先按 id 解析（重命名跟随 meta；缺失回退 assetUrl）
            const resolution = asset && assetId
                ? await resolveVirtualMeshAssetReference(asset)
                : null;
            const runtime = resolution ? resolution.runtimeUrl : await resolveVirtualMeshRuntimeReference(token);
            const page = resolvePreviewAssetUrl(runtime);

            resolvedUrl.value = page;
            if (resolution?.warning)
            {
                message.value = resolution.warning;
            }
            else if (resolution && resolution.resolvedVia === 'assetId')
            {
                message.value = `资产编号解析：${assetId} → ${runtime}`;
            }
            else
            {
                message.value = runtime === trimmed ? '' : `引用解析：${token} → ${runtime}`;
            }
        }
        catch (err)
        {
            resolvedUrl.value = trimmed ? resolvePreviewAssetUrl(trimmed) : '';
            message.value = `引用解析失败：${err instanceof Error ? err.message : String(err)}`;
        }
    }

    async function resolveCurrent(): Promise<void>
    {
        await refreshResolved(draft.value, currentAsset.value);
    }

    /** 选择项目资产条目（或清单中的内置资产） */
    async function onSelectEntry(descriptorPath: string): Promise<void>
    {
        selectedPath.value = descriptorPath;
        const entry = entries.value.find((item) => item.descriptorPath === descriptorPath);

        if (!entry)
        {
            const assetUrl = descriptorPath.trim();

            draft.value = assetUrl;
            const asset = createVirtualMeshAsset({
                assetUrl,
                format: detectVirtualMeshAssetFormat(assetUrl),
            });

            thumbnailOverride.value = '';
            await applyAsset(asset);

            return;
        }
        const copy = createVirtualMeshAsset({ ...entry.asset });
        const validation = validateVirtualMeshAsset(copy);

        if (!validation.ok)
        {
            message.value = `资产描述不合法：${validation.errors.join('；')}`;

            return;
        }
        thumbnailOverride.value = entry.thumbnailDataUrl;
        await applyAsset(copy);
    }

    /** 应用输入框里的资产 URL（保留可解析的元数据：命中项目条目时复用描述） */
    async function applyDraft(): Promise<void>
    {
        const url = draft.value.trim();

        if (url === '')
        {
            message.value = '资产地址不能为空';

            return;
        }
        const matched = entries.value.find((entry) =>
            entry.descriptorPath === selectedPath.value
            || entry.asset.assetUrl === url
            || resolvePreviewAssetUrl(entry.runtimeUrl) === url);

        if (matched)
        {
            await onSelectEntry(matched.descriptorPath);

            return;
        }
        const asset = createVirtualMeshAsset({
            assetUrl: url,
            format: detectVirtualMeshAssetFormat(url),
        });

        thumbnailOverride.value = '';
        await applyAsset(asset);
    }

    async function applyAsset(asset: VirtualMeshAsset): Promise<void>
    {
        const validation = validateVirtualMeshAsset(asset);

        if (!validation.ok)
        {
            message.value = `资产描述不合法：${validation.errors.join('；')}`;

            return;
        }
        // 写桥：r_owner[props.name] = asset 会落到 reactive(原组件).asset
        (r_owner as Record<string, unknown>)[props.name] = asset;
        draft.value = asset.assetUrl;
        await refreshResolved(asset.assetUrl, asset);
        if (!message.value.startsWith('资产编号') && !message.value.includes('未找到'))
        {
            message.value = `已应用资产：${asset.assetUrl}${asset.assetId ? `（assetId ${asset.assetId}）` : ''}`;
        }
    }

    async function loadAssets(): Promise<void>
    {
        hostAvailable.value = isHostAvailable();
        entries.value = await listProjectVirtualMeshAssets();
        try
        {
            const response = await fetch(resolvePreviewAssetUrl('virtual-mesh/manifest.json'), { cache: 'no-store' });

            if (response.ok)
            {
                const payload = await response.json() as { assets?: unknown };

                if (Array.isArray(payload.assets))
                {
                    manifestAssets.value = payload.assets.filter((a): a is string => typeof a === 'string')
                        .map((name) => `virtual-mesh/${name}`);
                }
            }
        }
        catch
        {
            // 清单不可用不影响项目资产列表
        }
        const asset = currentAsset.value;

        if (asset?.thumbnail && !asset.thumbnail.startsWith('data:'))
        {
            // 记录当前描述路径后读取缩略图（项目资产条目已附带；这里兜底）
            const entry = currentEntry.value;

            if (!entry) thumbnailOverride.value = await loadVirtualMeshThumbnailDataUrl(asset);
        }
    }

    async function refreshProjectAssets(): Promise<void>
    {
        busy.value = true;
        try
        {
            entries.value = await listProjectVirtualMeshAssets();
            const asset = currentAsset.value;

            if (asset)
            {
                const entry = entries.value.find((item) => item.asset.assetUrl === asset.assetUrl);

                if (entry) thumbnailOverride.value = entry.thumbnailDataUrl;
            }
        }
        finally
        {
            busy.value = false;
        }
    }

    onMounted(() => { void loadAssets(); });

    return {
        label,
        draft,
        selectedPath,
        entries,
        manifestAssets,
        resolvedUrl,
        message,
        thumbnailUrl,
        metadataText,
        busy,
        hostAvailable,
        currentAsset,
        resolveCurrent,
        applyDraft,
        onSelectEntry,
        refreshProjectAssets,
    };
}
