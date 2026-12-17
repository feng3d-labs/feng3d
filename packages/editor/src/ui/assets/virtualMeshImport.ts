/**
 * 资源浏览器右键/菜单导入虚拟几何资产（M2 #1062 Phase C）。
 *
 * 接收浏览器 File/FileList（只依赖 `name` + `arrayBuffer()`，便于单测注入），逐个调用
 * `importVirtualMeshToProject` 写入项目 `Assets/virtual-mesh/`（源资产 + 描述 + 确定性缩略图）；
 * 单个失败不阻断其它文件，逐项收集 `{ imported, errors }`。
 */
import {
    importVirtualMeshToProject,
    type VirtualMeshProjectDeps,
    type VirtualMeshProjectImportResult,
} from '../../assets/virtualMeshProject';

/** 可导入文件的最小接口（File 天然满足） */
export interface VirtualMeshImportFile
{
    readonly name: string;
    arrayBuffer(): Promise<ArrayBuffer>;
}

/** 导入结果汇总 */
export interface VirtualMeshImportFilesResult
{
    readonly imported: readonly VirtualMeshProjectImportResult[];
    readonly errors: readonly { readonly fileName: string; readonly message: string }[];
}

/**
 * 批量导入本地 `.vgm` / `.vgc` 文件到项目资产目录。
 *
 * @param files 文件列表
 * @param deps 依赖注入（测试用；缺省使用宿主 FS）
 */
export async function importVirtualMeshFilesToProject(
    files: readonly VirtualMeshImportFile[],
    deps?: VirtualMeshProjectDeps,
): Promise<VirtualMeshImportFilesResult>
{
    const imported: VirtualMeshProjectImportResult[] = [];
    const errors: { fileName: string; message: string }[] = [];

    for (const file of files)
    {
        try
        {
            const bytes = await file.arrayBuffer();
            const result = await importVirtualMeshToProject(file.name, bytes, deps);

            imported.push(result);
        }
        catch (err)
        {
            errors.push({
                fileName: file?.name ?? '(未知文件)',
                message: err instanceof Error ? err.message : String(err),
            });
        }
    }

    return { imported, errors };
}
