/**
 * 虚拟几何资产资源（编辑器侧 FileAsset 包装，M2 #1062 Phase A）。
 *
 * 资源文件内容就是纯数据 `VirtualMeshAsset`（`<name>.virtualmesh.json`，见 AGENTS.md §14 后缀约定），
 * 读写走 `ObjectAsset` 的纯数据分支（`serialization.serialize` / `deserialize`），
 * 与场景中的 `VirtualMeshRenderer.asset` 共用同一份数据声明。
 */
import { AssetType, ObjectAsset, setAssetTypeClass } from 'feng3d';
import { createVirtualMeshAsset, type VirtualMeshAsset } from '@feng3d/virtual-mesh';

declare global
{
    export interface MixinsAssetTypeClassMap
    {
        'virtualMesh': new () => VirtualMeshAssetFile;
    }
}

/**
 * 虚拟几何资产资源。
 *
 * 主文件为资产描述（.virtualmesh.json）：`.vgm` / `.vgc` 大文件按约定放在项目
 * `Assets/virtual-mesh/`（或构建发布的 `virtual-mesh/`），描述里保留相对路径与导入元数据。
 */
export class VirtualMeshAssetFile extends ObjectAsset
{
    static extenson = '.virtualmesh.json';

    declare data: VirtualMeshAsset;

    assetType = AssetType.virtualMesh;

    initAsset()
    {
        this.data = this.data || createVirtualMeshAsset({ assetUrl: '' });
    }
}

/**
 * 注册虚拟几何资产类型（显式安装点：由入口 `vue-app/main.ts` 调用；对齐编辑器 R2 零模块级副作用）。
 */
export function registerVirtualMeshAssetType(): void
{
    setAssetTypeClass('virtualMesh', VirtualMeshAssetFile);
}
