/**
 * 虚拟几何运行时着色器入口：懒构建 + 缓存全部 TSL 生成的 WGSL（R2：模块 import 期零副作用）。
 */
import { buildVmCullShaders, type VmCullShaderSet } from './cull';
import { buildVmRenderShaders, type VmRenderShaderSet } from './material';
import { buildVmFeedbackShaders, type VmFeedbackShaderSet } from './feedback';

export interface VirtualMeshShaderSet
{
    readonly reset: string;
    readonly cull: string;
    readonly finalize: string;
    readonly shade: VmRenderShaderSet;
}

let cachedShaders: VirtualMeshShaderSet | null = null;

/** 获取全部虚拟几何 WGSL（reset / cull / finalize compute + shade vertex / fragment）。 */
export function getVirtualMeshShaders(): VirtualMeshShaderSet
{
    if (cachedShaders === null)
    {
        const cullSet: VmCullShaderSet = buildVmCullShaders(64);

        cachedShaders = {
            reset: cullSet.reset,
            cull: cullSet.cull,
            finalize: cullSet.finalize,
            shade: buildVmRenderShaders(),
        };
    }

    return cachedShaders;
}

export { buildVmCullShaders, buildVmRenderShaders, buildVmFeedbackShaders };
export type { VmCullShaderSet, VmRenderShaderSet, VmFeedbackShaderSet };
export { COUNTER, INVALID_GROUP_ID, vmClusterStruct, vmCullUniformsStruct } from './cull';
export { vmRenderUniformsStruct } from './material';
export { vmFeedbackUniformsStruct } from './feedback';


