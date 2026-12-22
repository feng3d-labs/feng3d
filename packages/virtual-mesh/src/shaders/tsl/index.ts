/**
 * 虚拟几何运行时着色器入口：懒构建 + 缓存全部 TSL 生成的 WGSL（R2：模块 import 期零副作用）。
 */
import { buildVmClusterDispatchArgsShader, buildVmCullShaders, type VmCullShaderSet } from './cull';
import { buildVmRenderShaders, type VmRenderShaderSet } from './material';
import { buildVmPbrShaders, buildVmPbrTriangleShaders } from './pbr';
import { buildVmStudioShaders, buildVmStudioSkyShaders } from './studio';
import { buildVmPostShaders, type VmPostShaderSet } from './postprocess';
import { buildVmGtaoShaders, type VmGtaoShaderSet } from './gtao';
import { buildVmGtao2MipShaders, type VmGtao2MipShaderSet } from './gtao2mip';
import { buildVmShadowVertexShader } from './shadow';
import { buildVmTriCullDispatchArgsShader, buildVmTriCullShaders, type VmTriCullShaderSet } from './triCull';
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
    /** Phase C：簇 cull 的 DispatchIndirect 参数写入（GPU-driven） */
    readonly clusterDispatchArgs: string;
    readonly shade: VmRenderShaderSet;
    readonly pbr: VmRenderShaderSet;
    /** #1061 Phase B：逐三角形剔除路径的 PBR 着色器（DrawIndirect 3 顶点 × 可见三角形数） */
    readonly pbrTri: VmRenderShaderSet;
    /** VM Studio PBR 公平对比材质（与 webgpu-virtual-mesh 单资产默认管线同算法/同参数/同输出编码） */
    readonly studio: VmRenderShaderSet;
    /** VM Studio 屏幕空间天空（全屏三角形渐变背景） */
    readonly studioSky: VmRenderShaderSet;
    /** #1061 Phase B：方向光阴影贴图深度顶点着色器（无 fragment） */
    readonly shadowVertex: string;
    /** #1061 Phase B：HDR 后处理全屏链（色调映射 + sRGB 编码 + 混合叠加） */
    readonly post: VmPostShaderSet;
    /** 核心冲刺 A：半分辨率 GTAO + 双边去噪两 pass 全屏链 */
    readonly gtao: VmGtaoShaderSet;
    /** 核心冲刺 C：GTAO 2-Mip 线性深度金字塔 + LDS 共享内存双边去噪（`gtaoMode='2mip'` 默认） */
    readonly gtao2Mip: VmGtao2MipShaderSet;
    /** #1061 Phase B：逐三角形剔除 + 间接绘制参数 compute */
    readonly triCull: VmTriCullShaderSet;
    readonly hiz: VmHizShaderSet;
    readonly visibility: VmVisibilityShaderSet;
}

let cachedShaders: VirtualMeshShaderSet | null = null;

/** 获取全部虚拟几何 WGSL（cull/phase2/Hi-Z/VisBuffer/延迟解析/调试 + PBR/阴影/后处理/逐三角形剔除/shade）。 */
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
            clusterDispatchArgs: buildVmClusterDispatchArgsShader(),
            shade: buildVmRenderShaders(),
            pbr: buildVmPbrShaders(),
            pbrTri: buildVmPbrTriangleShaders(),
            studio: buildVmStudioShaders(),
            studioSky: buildVmStudioSkyShaders(),
            shadowVertex: buildVmShadowVertexShader(),
            post: buildVmPostShaders(),
            gtao: buildVmGtaoShaders(),
            gtao2Mip: buildVmGtao2MipShaders(),
            triCull: buildVmTriCullShaders(64),
            hiz: buildVmHizShaders(),
            visibility: buildVmVisibilityShaders(),
        };
    }

    return cachedShaders;
}

export { buildVmCullShaders, buildVmClusterDispatchArgsShader, buildVmRenderShaders, buildVmPbrShaders, buildVmPbrTriangleShaders, buildVmStudioShaders, buildVmStudioSkyShaders, buildVmFeedbackShaders, buildVmHizShaders, buildVmVisibilityShaders, buildVmShadowVertexShader, buildVmPostShaders, buildVmGtaoShaders, buildVmGtao2MipShaders, buildVmTriCullShaders, buildVmTriCullDispatchArgsShader };
export { VM_STUDIO_PBR_CONSTANTS, VM_STUDIO_SKY_CONSTANTS } from './studio';
export type { VmCullShaderSet, VmRenderShaderSet, VmFeedbackShaderSet, VmHizShaderSet, VmVisibilityShaderSet, VmPostShaderSet, VmGtaoShaderSet, VmGtao2MipShaderSet, VmTriCullShaderSet };
export { COUNTER, INVALID_GROUP_ID, RESCUED_CLUSTER_BIT, vmClusterStruct, vmCullUniformsStruct } from './cull';
export { vmRenderUniformsStruct } from './material';
export { vmPbrMaterialUniformsStruct, VM_PBR_SHADOW_MAP_SIZE } from './pbr';
export { vmShadowUniformsStruct } from './shadow';
export { vmPostUniformsStruct } from './postprocess';
export { vmGtaoUniformsStruct, vmGtaoBlurUniformsStruct } from './gtao';
export { vmTriCullUniformsStruct, TRI_CULL_STAT } from './triCull';
export { vmFeedbackUniformsStruct } from './feedback';
export { buildHizUniformStruct } from './hiz';
export { vmVisResolveUniformsStruct, vmVisDebugUniformsStruct, vmVisClassifyUniformsStruct } from './visibility';
export { buildVmPageTableLookupShader, vmPageTableLookupUniformsStruct, VM_PAGE_TABLE_SHADER_LAYOUT, VM_PAGE_TABLE_REQUEST_WORDS, VM_PAGE_TABLE_RESULT_WORDS } from './virtualMemory';
