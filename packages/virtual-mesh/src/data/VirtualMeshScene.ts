/**
 * 虚拟几何场景纯数据接口（M1 原型 #1055；M2 #1061 Phase A 扩展画质开关/调试模式）。
 *
 * 遵循 feng3d 纯数据约定：只含可序列化字段（无 class / 无方法 / 模块 import 期零副作用），
 * 行为由 `@feng3d/virtual-mesh` 的运行时闭包提供；外部通过 `reactive(scene)` 写入字段驱动刷新。
 */

/** 调试视图（0..9 映射到着色器 debugMode / 全屏调试可视化模式） */
export type VirtualMeshDebugMode =
    | 'shaded'
    | 'cluster'
    | 'lod'
    | 'wireframe'
    | 'normal'
    | 'cavity'
    | 'occlusion'
    | 'hiz'
    | 'visbuffer'
    | 'tiles';

export const VIRTUAL_MESH_DEBUG_MODES: readonly VirtualMeshDebugMode[] = [
    'shaded',
    'cluster',
    'lod',
    'wireframe',
    'normal',
    'cavity',
    'occlusion',
    'hiz',
    'visbuffer',
    'tiles',
];

/** 运行时渲染模式：virtual = 虚拟几何闭环；static = 同模型静态网格（ForwardRenderer）基线 */
export type VirtualMeshRenderMode = 'virtual' | 'static';

export interface VirtualMeshScene
{
    readonly __type__: 'VirtualMeshScene';
    /** `.vgm` v3 资产 URL（由离线管线 #1053 生成，大资产不入库） */
    readonly assetUrl: string;
    /** 屏幕误差阈值（像素）：父组误差投影 ≤ 阈值时切到该层 */
    readonly errorThresholdPx: number;
    /** 统一模型缩放（AC-5：0.1× / 1× / 10×） */
    readonly modelScale: number;
    /** 调试视图 */
    readonly debugMode: VirtualMeshDebugMode;
    /** 渲染模式（virtual / static 基线） */
    readonly mode: VirtualMeshRenderMode;
    /** 视锥剔除开关 */
    readonly frustumCulling: boolean;
    /** 法线锥背面剔除开关 */
    readonly backfaceCulling: boolean;
    /**
     * Hi-Z 两阶段遮挡剔除开关（#1061 Phase A；默认开启；关闭时完全走 M1 基线 cull/finalize/shade 路径，
     * 行为、计数与图像与基线一致）。阶段一粗测 + 当前帧深度预通道 + 阶段二二次补洞。
     */
    readonly occlusionCulling?: boolean;
    /**
     * Visibility Buffer（r32uint）+ 8×8 tile 分类 + 延迟材质解析开关（#1061 Phase A；默认关闭以保持
     * 现有示例基线；开启后额外渲染 visibility pass 并在 shade 后运行 classify/resolve compute）。
     */
    readonly visibilityBuffer?: boolean;
    /** 延迟材质解析材质槽数量（Phase A 占位：`materialIndex = clusterId % materialCount`） */
    readonly materialCount?: number;
    /** 任意变更版本号（HUD/调试/基准连续渲染用；运行时 uniform computed 读取它，变更即触发重提交） */
    readonly revision: number;
}

/** 创建虚拟几何场景纯数据（默认：阈值 1.0 px、缩放 1×、shaded、virtual 模式、剔除与遮挡全开、vis buffer 关）。 */
export function createVirtualMeshScene(options: Partial<Omit<VirtualMeshScene, '__type__' | 'assetUrl'>> & { assetUrl: string }): VirtualMeshScene
{
    return {
        __type__: 'VirtualMeshScene',
        assetUrl: options.assetUrl,
        errorThresholdPx: options.errorThresholdPx ?? 1.0,
        modelScale: options.modelScale ?? 1,
        debugMode: options.debugMode ?? 'shaded',
        mode: options.mode ?? 'virtual',
        frustumCulling: options.frustumCulling ?? true,
        backfaceCulling: options.backfaceCulling ?? true,
        occlusionCulling: options.occlusionCulling ?? true,
        visibilityBuffer: options.visibilityBuffer ?? false,
        materialCount: options.materialCount ?? 1,
        revision: options.revision ?? 0,
    };
}

/** 调试模式名 → 数值（0..9，与着色器 debugMode / 全屏调试模式对应）。 */
export function debugModeToNumber(mode: VirtualMeshDebugMode): number
{
    const index = VIRTUAL_MESH_DEBUG_MODES.indexOf(mode);

    return index < 0 ? 0 : index;
}
