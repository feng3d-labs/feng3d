/**
 * 虚拟几何运行时着色器入口：懒构建 + 缓存全部 TSL 生成的 WGSL（R2：模块 import 期零副作用）。
 */
import { buildVmCullShaders, type VmCullShaderSet } from './cull';
import { buildVmRenderShaders, type VmRenderShaderSet } from './material';
import { buildVmPbrShaders } from './pbr';
import { buildVmFeedbackShaders, type VmFeedbackShaderSet } from './feedback';
import { buildVmHizShaders, type VmHizShaderSet } from './hiz';
import { buildVmVisibilityShaders, type VmVisibilityShaderSet } from './visibility';

export interface VirtualMeshShaderSet
{
    readonly reset: string;
    readonly cull: string;
    readonly finalize: string;
    readonly finalizeP1: string;
    readonly phase2: string;
    readonly updateOcclusionState: string;
    readonly shade: VmRenderShaderSet;
    readonly pbr: VmRenderShaderSet;
    readonly hiz: VmHizShaderSet;
    readonly visibility: VmVisibilityShaderSet;
}

let cachedShaders: VirtualMeshShaderSet | null = null;

/** 获取全部虚拟几何 WGSL（cull/phase2/Hi-Z/VisBuffer/延迟解析/调试 + shade vertex/fragment）。 */
export function getVirtualMeshShaders(): VirtualMeshShaderSet
{
    if (cachedShaders === null)
    {
        const cullSet: VmCullShaderSet = buildVmCullShaders(64);

        cachedShaders = {
            reset: cullSet.reset,
            cull: cullSet.cull,
            finalize: cullSet.finalize,
            finalizeP1: cullSet.finalizeP1,
            phase2: cullSet.phase2,
            updateOcclusionState: cullSet.updateOcclusionState,
            shade: buildVmRenderShaders(),
            pbr: buildVmPbrShaders(),
            hiz: buildVmHizShaders(),
            visibility: buildVmVisibilityShaders(),
        };
    }

    return cachedShaders;
}

export { buildVmCullShaders, buildVmRenderShaders, buildVmPbrShaders, buildVmFeedbackShaders, buildVmHizShaders, buildVmVisibilityShaders };
export type { VmCullShaderSet, VmRenderShaderSet, VmFeedbackShaderSet, VmHizShaderSet, VmVisibilityShaderSet };
export { COUNTER, INVALID_GROUP_ID, RESCUED_CLUSTER_BIT, vmClusterStruct, vmCullUniformsStruct } from './cull';
export { vmRenderUniformsStruct } from './material';
export { vmPbrMaterialUniformsStruct } from './pbr';
export { vmFeedbackUniformsStruct } from './feedback';
export { buildHizUniformStruct } from './hiz';
export { vmVisResolveUniformsStruct, vmVisDebugUniformsStruct, vmVisClassifyUniformsStruct } from './visibility';


