/**
 * 虚拟几何场景纯数据接口（M1 原型 #1055；M2 #1061 Phase A 扩展画质开关/调试模式）。
 *
 * 遵循 feng3d 纯数据约定：只含可序列化字段（无 class / 无方法 / 模块 import 期零副作用），
 * 行为由 `@feng3d/virtual-mesh` 的运行时闭包提供；外部通过 `reactive(scene)` 写入字段驱动刷新。
 */
import type { VirtualMeshAntiAliasing } from '../quality/antialiasing';
import type { VirtualMeshGtaoMode } from '../quality/gtao';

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
    /**
     * 方向光阴影贴图开关（#1061 Phase B；默认关闭；仅 PBR 贴图材质路径生效：虚拟几何写自有
     * 1024² depth32float 阴影贴图 + PCF 3×3，偏置按纹素尺寸归一化；关闭即回 Phase A 无阴影基线）。
     */
    readonly shadows?: boolean;
    /**
     * HDR 后处理链开关（#1061 Phase B；默认开启；仅 PBR 贴图材质路径生效）：
     * 开启 = PBR 着色写 rgba16float HDR 目标 + 全屏后处理（曝光 + ACES 色调映射 + sRGB 编码）；
     * 关闭 = 着色器内联同一色调映射/编码直写画布（与原 Phase A PBR 直写路径等价，用于对比/旁路）。
     */
    readonly postProcess?: boolean;
    /**
     * 保留主 pass 背景/天空盒（#1061 Phase B；默认 false）：开启后颜色附件使用 `loadOp:'load'`，
     * PBR 路径经 post 全屏 pass 以 src-alpha 混合叠加到主 pass 已绘制的背景/天空盒上。
     */
    readonly preserveBackground?: boolean;
    /**
     * 逐三角形剔除 + 间接绘制开关（#1061 Phase B；默认关闭；仅 PBR 路径生效）：
     * compute 逐三角形退化/背面/微三角形剔除 + 可见三角形压缩 + GPU 写 DrawIndirect 参数。
     */
    readonly triangleCulling?: boolean;
    /** 逐三角形微剔除像素面积阈值（px²；默认 0.25；0 = 仅退化/背面剔除） */
    readonly triCullMinPixels?: number;
    /**
     * 抗锯齿模式（#1061 Phase C；默认 'none' 保持 Phase A/B 像素基线）：
     * 'fxaa' = HDR 后处理链内 FXAA；'msaa4' = PBR 着色 4× MSAA（自动 resolve 到 HDR/画布）；'none' = 关闭。
     */
    readonly antiAliasing?: VirtualMeshAntiAliasing;
    /**
     * SkyBox / cubemap IBL 开关（#1061 Phase C；默认 false）：开启后 PBR 环境光/反射采样环境 cubemap
     * （缺省程序化天空+地面+太阳贴图，或运行时 `environmentCube` 提供的外部 cubemap），与半球解析近似按开关切换。
     */
    readonly ibl?: boolean;
    /** 屏幕空间 AO / 接触遮蔽开关（#1061 Phase C；默认 false；后处理内读深度做 12 方向邻域 AO） */
    readonly ssao?: boolean;
    /** AO 强度 0..1（缺省 0.75） */
    readonly ssaoIntensity?: number;
    /** AO 半径系数（模型世界对角尺寸的比例；缺省 0.015，随 modelScale 尺度归一化） */
    readonly ssaoRadius?: number;
    /**
     * GTAO 画质模式（核心冲刺 C；缺省 `'2mip'`）：
     * `'2mip'` = XeGTAO 2-Mip 半分辨率线性深度金字塔（mip0/mip1）+ 8×8 工作组 LDS 共享内存 5×5 双边去噪；
     * `'legacy'` = 单 mip 全分辨率深度读取 + 片段 5×5 双边去噪回退（对照/兼容）。
     */
    readonly gtaoMode?: VirtualMeshGtaoMode;
    /**
     * 自有阴影贴图边长（像素；缺省 2048²，对齐 VM 单方向光 2048² PCF；低端/回退可设 1024）。
     * 共享主场景阴影源时以光源 `shadowMapSize` 为准；非法/非有限值回退默认 2048。
     */
    readonly shadowMapSize?: number;
    /**
     * VM Studio PBR 公平对比模式（默认 false）：
     * 开启后 `VirtualMeshShade` 使用与 `webgpu-virtual-mesh` 单资产默认管线相同的程序化 Studio PBR
     * （`shaders/tsl/studio.ts`：资产 AABB 分层 + cavity 调色/粗糙度/金属度 + 3 点棚拍光 + 半球环境光 +
     * ACES×1.15 + γ2.2 直写非 sRGB 画布）与屏幕空间天空（网格后 `less-equal` 全屏三角形），
     * 并强制不使用贴图 PBR / 阴影贴图 / GTAO / cubemap IBL / 后处理 / 抗锯齿（这些仅保留在高级模式）。
     */
    readonly studioPbr?: boolean;
    /** 任意变更版本号（HUD/调试/基准连续渲染用；运行时 uniform computed 读取它，变更即触发重提交） */
    readonly revision: number;
}

/** 创建虚拟几何场景纯数据（默认：阈值 1.0 px、缩放 1×、shaded、virtual 模式、剔除与遮挡全开、vis buffer 关、阴影/逐三角形剔除关、后处理开）。 */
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
        shadows: options.shadows ?? false,
        postProcess: options.postProcess ?? true,
        preserveBackground: options.preserveBackground ?? false,
        triangleCulling: options.triangleCulling ?? false,
        triCullMinPixels: options.triCullMinPixels ?? 0.25,
        antiAliasing: options.antiAliasing ?? 'none',
        ibl: options.ibl ?? false,
        ssao: options.ssao ?? false,
        ssaoIntensity: options.ssaoIntensity ?? 0.75,
        ssaoRadius: options.ssaoRadius ?? 0.015,
        gtaoMode: options.gtaoMode ?? '2mip',
        shadowMapSize: options.shadowMapSize ?? 2048,
        studioPbr: options.studioPbr ?? false,
        revision: options.revision ?? 0,
    };
}

/** 调试模式名 → 数值（0..9，与着色器 debugMode / 全屏调试模式对应）。 */
export function debugModeToNumber(mode: VirtualMeshDebugMode): number
{
    const index = VIRTUAL_MESH_DEBUG_MODES.indexOf(mode);

    return index < 0 ? 0 : index;
}
