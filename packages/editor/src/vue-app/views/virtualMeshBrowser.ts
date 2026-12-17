/**
 * 资源浏览器虚拟几何缩略图网格辅助（M2 #1062 Phase C，纯函数便于单测）。
 *
 * - 由 `listProjectVirtualMeshAssets` 的条目建立「描述路径 / 运行期 URL 项目路径 / 展示名 /
 *   assetId → 缩略图 data URL」映射，供资源树文件列表与缩略图网格复用；
 * - 非项目资产文件（`.virtualmesh.json` / `.vgm` / `.vgc` / `.virtualmesh.thumb.svg`）按文件名
 *   生成确定性占位缩略图（复用 Phase B 的 `createVirtualMeshThumbnailDataUrl`）。
 */
import { createVirtualMeshAsset } from '@feng3d/virtual-mesh';
import {
    VIRTUAL_MESH_PROJECT_DIR,
    createVirtualMeshThumbnailDataUrl,
    type ProjectVirtualMeshAssetEntry,
} from '../../assets/virtualMeshProject';

/** 文件路径/标签是否属于虚拟几何资产文件（描述、原始资产或缩略图） */
export function isVirtualMeshBrowserFile(assetPath: string): boolean
{
    return assetPath.endsWith('.virtualmesh.json')
        || /\.(vgm|vgc)$/i.test(assetPath)
        || assetPath.endsWith('.virtualmesh.thumb.svg');
}

/**
 * 建立虚拟几何资产缩略图映射表（项目条目优先；键为描述路径、`Assets/virtual-mesh/<file>`、
 * 展示名、assetId）。
 */
export function createVirtualMeshBrowserThumbnailMap(
    entries: readonly ProjectVirtualMeshAssetEntry[],
): Record<string, string>
{
    const map: Record<string, string> = {};

    for (const entry of entries)
    {
        map[entry.descriptorPath] = entry.thumbnailDataUrl;
        const file = entry.runtimeUrl.replace(/^virtual-mesh\//, '');

        map[`${VIRTUAL_MESH_PROJECT_DIR}/${file}`] = entry.thumbnailDataUrl;
        if (entry.asset.name) map[entry.asset.name] = entry.thumbnailDataUrl;
        if (entry.asset.assetId) map[entry.asset.assetId] = entry.thumbnailDataUrl;
    }

    return map;
}

/**
 * 取文件列表项的缩略图：优先已建映射（assetId / 路径 / 标签）；虚拟几何文件未命中时生成确定性占位图。
 *
 * @param assetPath 资源路径
 * @param label 文件展示名
 * @param assetId 资源编号（可选）
 * @param thumbnails 映射表
 */
export function resolveVirtualMeshFileThumbnail(
    assetPath: string,
    label: string,
    assetId: string | undefined,
    thumbnails: Readonly<Record<string, string>>,
): string
{
    const hit = (assetId ? thumbnails[assetId] : undefined)
        ?? thumbnails[assetPath]
        ?? thumbnails[label];

    if (hit) return hit;
    if (!isVirtualMeshBrowserFile(assetPath)) return '';

    return createVirtualMeshThumbnailDataUrl(createVirtualMeshAsset({ assetUrl: label, name: label }));
}
