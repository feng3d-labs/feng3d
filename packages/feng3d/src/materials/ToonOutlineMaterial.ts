declare module '@feng3d/reactivity'
{
    interface LogicMap
    {
        ToonOutlineMaterial: MaterialLogic;
    }
}

import type { Color4 } from '../core/Color4';
import { RenderPipeline } from '@feng3d/webgpu';
import { Material, MaterialLogic, materialLogic, writeMaterialBase } from './Material';
import { getToonOutlineShaderWGSL } from '../shaders/tsl/toonOutlineMaterial';
import { effect, reactive, registerLogic, computed } from '@feng3d/reactivity';

declare module './Material'
{
    export interface MaterialMap
    {
        ToonOutlineMaterial: ToonOutlineMaterial;
    }
}

/**
 * 描边材质 uniform。
 */
export interface ToonOutlineUniforms
{
    /** 描边颜色（默认黑色） */
    readonly u_outlineColor?: Color4;
    /** 沿法线外扩的宽度（物体空间，默认 0.03） */
    readonly u_outlineWidth?: number;
}

/** 写入 GPU 的完整描边 uniform。 */
export interface ResolvedToonOutlineUniforms
{
    readonly u_outlineColor: Color4;
    readonly u_outlineWidth: number;
}

/**
 * 反向外壳描边材质（纯数据接口）。
 *
 * 与 {@link ToonMaterial} 本体**成对使用**：把同一个几何体再挂一个子节点，材质换成本材质。
 * 渲染时只画外扩后的背面（`cullFace: 'front'`），在物体轮廓处形成描边。
 *
 * 用法见示例 `packages/feng3d/examples/src/material/ToonMaterialTest.ts`；
 * 限制（凸体、静态网格、物体空间宽度）见 `shaders/tsl/toonOutlineMaterial.ts` 文件头。
 */
export interface ToonOutlineMaterial extends Material
{
    readonly __type__: 'ToonOutlineMaterial';
    readonly uniforms?: ToonOutlineUniforms;
    /** 是否写入深度缓冲（缺省 `true`） */
    readonly depthWrite?: boolean;
}

/** 默认描边色（黑） */
const DEFAULT_OUTLINE_COLOR = { r: 0, g: 0, b: 0, a: 1 } as const;

/**
 * 归一化数值（非有限值回落默认）。
 *
 * @param value 输入
 * @param fallback 默认
 * @returns 有限数值
 */
function finiteOr(value: number | undefined, fallback: number): number
{
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * 解析描边 uniform（补齐默认值）。
 *
 * 纯函数，可直接单测。
 *
 * @param user 用户配置
 * @returns 完整 uniform
 */
export function resolveToonOutlineUniforms(user?: ToonOutlineUniforms): ResolvedToonOutlineUniforms
{
    return {
        u_outlineColor: {
            __type__: 'Color4',
            r: finiteOr(user?.u_outlineColor?.r, DEFAULT_OUTLINE_COLOR.r),
            g: finiteOr(user?.u_outlineColor?.g, DEFAULT_OUTLINE_COLOR.g),
            b: finiteOr(user?.u_outlineColor?.b, DEFAULT_OUTLINE_COLOR.b),
            a: finiteOr(user?.u_outlineColor?.a, DEFAULT_OUTLINE_COLOR.a),
        },
        u_outlineWidth: Math.max(0, finiteOr(user?.u_outlineWidth, 0.03)),
    };
}

/**
 * ToonOutlineMaterial 逻辑类。
 */
export interface ToonOutlineMaterialLogic extends MaterialLogic
{
}

/**
 * 工厂函数：ToonOutlineMaterialLogic 的唯一创建入口（registerLogic 注册它）。
 *
 * @param data 材质数据（raw）
 */
export function toonOutlineMaterialLogic(data: ToonOutlineMaterial): ToonOutlineMaterialLogic
{
    const r_material = reactive(data);
    const depthWrite = () => r_material.depthWrite ?? true;

    const uniforms = computed<ResolvedToonOutlineUniforms>(() =>
    {
        const u = r_material.uniforms;
        if (!u) return resolveToonOutlineUniforms(undefined);

        return resolveToonOutlineUniforms({
            u_outlineColor: u.u_outlineColor,
            u_outlineWidth: u.u_outlineWidth,
        });
    });

    const shaderWGSL = getToonOutlineShaderWGSL();
    const renderPipeline = reactive({
        vertex: { wgsl: shaderWGSL.vertex },
        fragment: { wgsl: shaderWGSL.fragment, targets: [{}] },
        // 只画背面：外扩后的背面从轮廓处露出，形成 inverted hull 描边
        primitive: { topology: 'triangle-list', cullFace: 'front', frontFace: 'ccw' },
        depthStencil: { depthWriteEnabled: depthWrite(), depthCompare: 'less' },
    }) as RenderPipeline;

    // @过渡 effect：depthWrite → pipeline 派生字段可 computed 化
    effect(() =>
    {
        (reactive(renderPipeline).depthStencil as { depthWriteEnabled: boolean }).depthWriteEnabled = depthWrite();
    });

    const base = materialLogic(data);

    const logic: ToonOutlineMaterialLogic = {
        get isTransparent() { return base.isTransparent; },
        get isPrimitivesTopology() { return base.isPrimitivesTopology; },
        get isLoaded() { return base.isLoaded; },
        beforeRender(renderObject) { writeMaterialBase(renderObject, renderPipeline, () => uniforms.value); },
    };

    return logic;
}

// 注册到 logic 分发表
registerLogic('ToonOutlineMaterial', toonOutlineMaterialLogic);
