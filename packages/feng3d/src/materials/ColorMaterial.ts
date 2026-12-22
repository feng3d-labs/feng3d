declare module '@feng3d/reactivity'
{
    interface LogicMap
    {
        ColorMaterial: MaterialLogic;
    }
}

import { effect, reactive, registerLogic } from '@feng3d/reactivity';
import { BlendState, RenderPipeline } from '@feng3d/webgpu';
import type { Color4 } from '../core/Color4';
import { getColorShaderSet } from '../shaders/tsl/colorMaterial';
import { colorFragmentGLSL, colorVertexGLSL } from '../shaders/glsl/colorMaterial';
import { buildMaterialGlslVariants } from '../shaders/tsl/materialGlslPolicy';
import { Material, MaterialLogic, materialLogic, writeMaterialBase } from './Material';

declare module './Material'
{
    export interface MaterialMap
    {
        ColorMaterial: ColorMaterial;
    }
}

/**
 * ColorMaterial uniforms（漫反射颜色）。
 */
export interface ColorUniforms
{
    /**
     * 漫反射颜色（纯数据 Color4）。
     *
     * 修改任一分量（如 `reactive(mat.uniforms.u_diffuseInput).r = 0.5`）
     * 会被响应式系统捕获，实时更新到 GPU。
     */
    readonly u_diffuseInput: Color4;
}

/**
 * 颜色材质（纯数据接口）。
 *
 * 使用 color 着色器（顶点颜色 × 漫反射颜色）。shader 与渲染状态由 materialLogic 在
 * 创建时填充到 renderPipeline。漫反射颜色直接作为 uniforms.u_diffuseInput。
 */
export interface ColorMaterial extends Material
{
    readonly __type__: 'ColorMaterial';
    readonly uniforms: ColorUniforms;
    /**
     * 是否写入深度缓冲（缺省取该材质原默认值）。
     *
     * 关闭后该材质的片元不更新深度，常用于图标 / 辅助线 / 描边等不希望互相遮挡、
     * 也不希望挡住场景的绘制（见 issue #157）。
     */
    readonly depthWrite?: boolean;
    /**
     * 可选混合状态（省略时不启用 blend）。
     *
     * 材质语义属性（对应 three.js Material.blending/blendSrc/blendDst/blendEquation），
     * 经响应式修改可运行时切换（pipeline 由 logic 内部监听同步）。
     * 拖尾这类需要 alpha 渐隐的效果用它开启半透明。
     */
    readonly blend?: BlendState;
    /**
     * 面剔除方式（缺省 `'back'`，与历史默认一致）。
     *
     * `'none'` 为双面渲染，用于 billboard 条带这类朝向随相机变化的几何。
     */
    readonly cullFace?: 'back' | 'front' | 'none';
}

/**
 * ColorMaterial 逻辑类：填入 color 着色器。
 *
 * 通过 registerLogic('ColorMaterial', colorMaterial) 注册，
 * 调用方用 `logic(material)` 获取实例。
 */
export interface ColorMaterialLogic extends MaterialLogic
{
}

/**
 * 工厂函数：ColorMaterialLogic 的唯一创建入口（registerLogic 注册它）。
 *
 * @param data 材质数据（raw）
 */
export function colorMaterialLogic(data: ColorMaterial): ColorMaterialLogic
{
    // 默认值 accessor（uniforms 为纯数据 Color4 字面量，每次新建避免共享引用）
    const r_material = reactive(data);
    // uniforms 兜底：逐字段补齐（不能只判断 uniforms 整体是否存在——调用方可能只声明了
    // 部分字段，缺字段会让 WGPUBufferBinding 取不到值并放弃上传，GPU 侧该字段恒为 0）
    const uniforms = () => (r_material.uniforms?.u_diffuseInput
        ? r_material.uniforms
        : {
            ...r_material.uniforms,
            u_diffuseInput: { __type__: 'Color4', r: 1, g: 1, b: 1, a: 1 },
        });
    const depthWrite = () => r_material.depthWrite ?? true; // 缺省沿用该材质原默认值（issue #157）
    const cullFace = () => r_material.cullFace ?? 'back';

    // TSL 统一着色器集合（WGSL / GLSL ES3.00 / GLSL ES1.00 子集 + 统一布局）
    const shaderSet = getColorShaderSet();

    const renderPipeline = reactive({
        vertex: { wgsl: shaderSet.wgsl.vertex, ...buildMaterialGlslVariants(shaderSet.glsl.es3?.vertex, shaderSet.glsl.es1?.vertex, colorVertexGLSL) },
        fragment: { wgsl: shaderSet.wgsl.fragment, ...buildMaterialGlslVariants(shaderSet.glsl.es3?.fragment, shaderSet.glsl.es1?.fragment, colorFragmentGLSL), targets: [{}] },
        primitive: { topology: 'triangle-list', cullFace: cullFace(), frontFace: 'ccw' },
        depthStencil: { depthWriteEnabled: depthWrite(), depthCompare: 'less' },
        tslLayout: shaderSet.layout,
    }) as RenderPipeline;

    // @过渡 effect：blend → pipeline 派生字段可 computed 化（与 TextureMaterial 同模式）
    effect(() =>
    {
        const target0 = reactive(renderPipeline).fragment?.targets?.[0] as { blend?: BlendState } | undefined;

        if (target0)
        {
            target0.blend = r_material.blend ? { ...r_material.blend } : undefined;
        }
    });

    // @过渡 effect：cullFace → pipeline 派生字段可 computed 化（与 StandardMaterial 同模式）
    effect(() =>
    {
        (reactive(renderPipeline).primitive as { cullFace: 'back' | 'front' | 'none' }).cullFace = cullFace();
    });

    // 组合基类工厂：未覆写的成员显式委托（不要用 ...base 展开——会把 getter 立刻求值）
    const base = materialLogic(data);

    const logic: ColorMaterialLogic = {
        get isTransparent() { return !!r_material.blend; },
        get isPrimitivesTopology() { return base.isPrimitivesTopology; },
        get isLoaded() { return base.isLoaded; },
        beforeRender(renderObject) { writeMaterialBase(renderObject, renderPipeline, uniforms); },
    };

    return logic;
}

// 注册到 logic 分发表
registerLogic('ColorMaterial', colorMaterialLogic);
