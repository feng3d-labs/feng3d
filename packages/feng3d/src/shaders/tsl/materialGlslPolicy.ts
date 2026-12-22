/**
 * 材质 GLSL 来源开关。
 *
 * 架构路线：同一套 TSL 材质定义生成 WGSL（WebGPU）与 GLSL（WebGL2 ES3.00 / WebGL1 ES1.00），
 * 但保留历史手写 GLSL 作为回退路径，便于灰度验证与紧急回滚。
 *
 * - `'legacy'`（默认）：使用历史手写 GLSL（WebGL2），保持 opt-in 安全默认；合并验证后再另提切换默认。
 * - `'tsl'`：显式启用 TSL 生成的 GLSL；WebGL2 编译/链接失败时 @feng3d/webgl 会显式
 *   console.warn 并回退到 `glslLegacy`（手写 GLSL）；WebGL1 仅使用 TSL 生成的 ES1.00 子集。
 */
import type { TslRenderStateLayout } from '@feng3d/tsl';

export type MaterialGlslSource = 'tsl' | 'legacy';

/**
 * 统一渲染状态映射：把材质 RenderPipeline 的 primitive / depthStencil / targets 归一化为
 * 与 TSL 统一布局共享的纯数据形状。
 */
export interface MaterialRenderPipelineLike
{
    readonly primitive?: {
        readonly topology?: string;
        readonly cullFace?: 'back' | 'front' | 'none';
        readonly frontFace?: 'ccw' | 'cw';
    };
    readonly depthStencil?: {
        readonly depthWriteEnabled?: boolean;
        readonly depthCompare?: string;
    };
    readonly fragment?: {
        readonly targets?: readonly { readonly blend?: unknown; }[];
    };
}

/**
 * 从 RenderPipeline 形态提取统一渲染状态布局。
 *
 * @param pipeline 具有 primitive/depthStencil/fragment.targets 的管线数据
 * @returns 统一渲染状态描述
 */
export function describeMaterialRenderState(pipeline: MaterialRenderPipelineLike): TslRenderStateLayout
{
    const targets = pipeline.fragment?.targets;
    const blend = targets?.some((target) => target.blend !== undefined);

    return {
        topology: pipeline.primitive?.topology,
        cullFace: pipeline.primitive?.cullFace,
        frontFace: pipeline.primitive?.frontFace,
        depthWriteEnabled: pipeline.depthStencil?.depthWriteEnabled,
        depthCompare: pipeline.depthStencil?.depthCompare,
        blend: blend ?? false,
        colorTargetCount: targets?.length ?? 0,
    };
}

/** ColorMaterial 默认统一渲染状态。 */
export const COLOR_MATERIAL_RENDER_STATE: TslRenderStateLayout = Object.freeze({
    topology: 'triangle-list',
    cullFace: 'back',
    frontFace: 'ccw',
    depthWriteEnabled: true,
    depthCompare: 'less',
    blend: false,
    colorTargetCount: 1,
});

/** PointMaterial 默认统一渲染状态。 */
export const POINT_MATERIAL_RENDER_STATE: TslRenderStateLayout = Object.freeze({
    topology: 'triangle-list',
    cullFace: 'none',
    frontFace: 'ccw',
    depthWriteEnabled: true,
    depthCompare: 'less',
    blend: false,
    colorTargetCount: 1,
});

/** SegmentMaterial 默认统一渲染状态（alpha 混合线列表）。 */
export const SEGMENT_MATERIAL_RENDER_STATE: TslRenderStateLayout = Object.freeze({
    topology: 'line-list',
    cullFace: 'none',
    frontFace: 'ccw',
    depthWriteEnabled: true,
    depthCompare: 'less',
    blend: true,
    colorTargetCount: 1,
});

/** StandardMaterial 默认统一渲染状态。 */
export const STANDARD_MATERIAL_RENDER_STATE: TslRenderStateLayout = Object.freeze({
    topology: 'triangle-list',
    cullFace: 'back',
    frontFace: 'ccw',
    depthWriteEnabled: true,
    depthCompare: 'less',
    blend: false,
    colorTargetCount: 1,
});

/** 运行时覆盖（undefined 时按默认 'legacy'，仅显式启用才走 TSL GLSL）。 */
let materialGlslSourceOverride: MaterialGlslSource | undefined;

/**
 * 设置材质 GLSL 来源（'tsl' = 优先 TSL 生成，'legacy' = 回退手写 GLSL，undefined = 恢复默认）。
 *
 * @param source 来源
 */
export function setMaterialGlslSource(source: MaterialGlslSource | undefined): void
{
    materialGlslSourceOverride = source;
}

/**
 * 获取当前材质 GLSL 来源（默认 'legacy'，仅显式 opt-in 才返回 'tsl'）。
 *
 * @returns 当前来源
 */
export function getMaterialGlslSource(): MaterialGlslSource
{
    return materialGlslSourceOverride ?? 'legacy';
}

/**
 * 构造 VertexState / FragmentState 共用的 GLSL 变体字段。
 *
 * @param tslGlsl TSL 生成的 GLSL（ES3.00）
 * @param tslGlsl1 TSL 生成的 GLSL（WebGL1 ES1.00 子集，可选）
 * @param legacyGlsl 历史手写 GLSL（ES3.00，回退）
 * @returns 可展开进 VertexState / FragmentState 的字段
 */
export function buildMaterialGlslVariants(
    tslGlsl: string | undefined,
    tslGlsl1: string | undefined,
    legacyGlsl: string | undefined,
): { glsl?: string; glsl1?: string; glslLegacy?: string }
{
    if (getMaterialGlslSource() === 'legacy')
    {
        return { glsl: legacyGlsl, glslLegacy: legacyGlsl };
    }

    return {
        glsl: tslGlsl ?? legacyGlsl,
        glsl1: tslGlsl1,
        glslLegacy: legacyGlsl && legacyGlsl !== tslGlsl ? legacyGlsl : undefined,
    };
}
