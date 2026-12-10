declare module '@feng3d/reactivity'
{
    interface LogicMap
    {
        WaterMaterial: MaterialLogic;
    }
}

import { computed, reactive, registerLogic } from '@feng3d/reactivity';
import type { Vector2, Vector3 } from '@feng3d/math';
import { RenderPipeline } from '@feng3d/webgpu';
import type { Color4 } from '../core/Color4';
import { getWaterShaderWGSL } from '../shaders/tsl/waterMaterial';
import { Material, MaterialLogic, materialLogic, writeMaterialBase } from './Material';

declare module './Material'
{
    export interface MaterialMap
    {
        WaterMaterial: WaterMaterial;
    }
}

/**
 * WaterMaterial uniforms（issue #47 阶段 1 的水面参数）。
 *
 * 所有字段都有默认值：调用方可以只声明关心的项（如示例的参数面板只改波速 / 振幅 / 颜色），
 * 缺失字段由 {@link waterMaterialLogic} 在解析时补齐——**不要**依赖「缺字段时 GPU 侧为 0」，
 * 那会让水面变成黑色且没有任何报错。
 */
export interface WaterUniforms
{
    /** 浅水色（近处 / 浅水） */
    readonly u_shallowColor?: Color4;
    /** 深水色（远处 / 深水） */
    readonly u_deepColor?: Color4;
    /** 地平线附近的天色（反射用） */
    readonly u_horizonColor?: Color4;
    /** 天顶色（反射用） */
    readonly u_skyColor?: Color4;
    /** 太阳颜色（高光用，只取 rgb） */
    readonly u_sunColor?: Color4;
    /** 太阳方向（指向太阳的单位向量；会归一化） */
    readonly u_sunDirection?: Vector3;
    /** 主波浪方向（世界 XZ 平面，会归一化） */
    readonly u_waveDirection?: Vector2;
    /** 时间（秒；由调用方每帧写入，驱动波浪动画） */
    readonly u_waveTime?: number;
    /** 波速（世界单位 / 秒；负值表示反向传播） */
    readonly u_waveSpeed?: number;
    /** 法线扰动强度（<= 0 时水面平静） */
    readonly u_waveAmplitude?: number;
    /** 主波长（世界单位；<= 0 时按 0.001 处理，避免除零） */
    readonly u_waveLength?: number;
    /** 菲涅耳底值（0..1，正对视角时的最小反射比例） */
    readonly u_fresnelBias?: number;
    /** 菲涅耳指数（越大，反射越集中在掠射角） */
    readonly u_fresnelPower?: number;
    /** 深浅水色的近似距离（世界单位；到相机距离除以它得到「深度」） */
    readonly u_fadeDistance?: number;
    /** 太阳高光指数（Blinn-Phong） */
    readonly u_specularPower?: number;
    /** 太阳高光强度 */
    readonly u_specularIntensity?: number;
}

/**
 * 水面材质（纯数据接口，issue #47 阶段 1）。
 *
 * 使用 TSL 水面着色器：程序化波浪法线 + 菲涅耳 + 深浅水色混合 + 太阳高光。
 * 阶段 1 **没有真实反射 / 折射、没有深度纹理、顶点不位移**，限制详见
 * `docs/WATER_EFFECT.md` 与 `shaders/tsl/waterMaterial.ts` 文件头。
 *
 * 时间动画由调用方驱动（示例里在 `ticker.onframe` 中写 `u_waveTime`），材质本身不读时钟——
 * 这样同一份场景数据可以被录制 / 回放，也便于单元测试。
 */
export interface WaterMaterial extends Material
{
    readonly __type__: 'WaterMaterial';
    readonly uniforms?: WaterUniforms;
    /**
     * 是否写入深度缓冲（缺省 `true`）。
     *
     * 该字段在 Logic 创建时读取一次（运行时修改不会更新管线）。
     */
    readonly depthWrite?: boolean;
}

/**
 * 默认 uniforms（每次调用新建，避免多个材质共享同一个 Color4 / Vector 引用）。
 *
 * @returns 一份完整的默认水面参数
 */
function createDefaultWaterUniforms(): Required<WaterUniforms>
{
    return {
        u_shallowColor: { __type__: 'Color4', r: 0.18, g: 0.52, b: 0.56, a: 1 },
        u_deepColor: { __type__: 'Color4', r: 0.015, g: 0.075, b: 0.16, a: 1 },
        u_horizonColor: { __type__: 'Color4', r: 0.62, g: 0.76, b: 0.9, a: 1 },
        u_skyColor: { __type__: 'Color4', r: 0.2, g: 0.42, b: 0.8, a: 1 },
        u_sunColor: { __type__: 'Color4', r: 1, g: 0.96, b: 0.84, a: 1 },
        u_sunDirection: { __type__: 'Vector3', x: 0.35, y: 0.82, z: 0.3 },
        u_waveDirection: { __type__: 'Vector2', x: 1, y: 0.25 },
        u_waveTime: 0,
        u_waveSpeed: 1.4,
        u_waveAmplitude: 0.35,
        u_waveLength: 7,
        u_fresnelBias: 0.06,
        u_fresnelPower: 4,
        u_fadeDistance: 180,
        u_specularPower: 96,
        u_specularIntensity: 0.9,
    };
}

/**
 * WaterMaterialLogic 逻辑类。
 *
 * 通过 `registerLogic('WaterMaterial', waterMaterialLogic)` 注册，
 * 调用方用 `logic(material)` 获取实例。
 */
export interface WaterMaterialLogic extends MaterialLogic
{
}

/**
 * 工厂函数：WaterMaterialLogic 的唯一创建入口（registerLogic 注册它）。
 *
 * @param data 材质数据（raw）
 */
export function waterMaterialLogic(data: WaterMaterial): WaterMaterialLogic
{
    const r_material = reactive(data);
    const depthWrite = () => r_material.depthWrite ?? true;

    // uniforms 解析：缺失字段按默认值补齐。computed 让「同一份数据」在依赖未变时
    // 返回同一对象（避免每帧新建对象导致无谓的上传重算）。
    const uniforms = computed<Required<WaterUniforms>>(() =>
    {
        const userUniforms = r_material.uniforms;
        const defaults = createDefaultWaterUniforms();

        if (userUniforms === undefined) return defaults;

        const r_user = reactive(userUniforms);

        return {
            u_shallowColor: r_user.u_shallowColor ?? defaults.u_shallowColor,
            u_deepColor: r_user.u_deepColor ?? defaults.u_deepColor,
            u_horizonColor: r_user.u_horizonColor ?? defaults.u_horizonColor,
            u_skyColor: r_user.u_skyColor ?? defaults.u_skyColor,
            u_sunColor: r_user.u_sunColor ?? defaults.u_sunColor,
            u_sunDirection: r_user.u_sunDirection ?? defaults.u_sunDirection,
            u_waveDirection: r_user.u_waveDirection ?? defaults.u_waveDirection,
            u_waveTime: r_user.u_waveTime ?? defaults.u_waveTime,
            u_waveSpeed: r_user.u_waveSpeed ?? defaults.u_waveSpeed,
            u_waveAmplitude: r_user.u_waveAmplitude ?? defaults.u_waveAmplitude,
            u_waveLength: r_user.u_waveLength ?? defaults.u_waveLength,
            u_fresnelBias: r_user.u_fresnelBias ?? defaults.u_fresnelBias,
            u_fresnelPower: r_user.u_fresnelPower ?? defaults.u_fresnelPower,
            u_fadeDistance: r_user.u_fadeDistance ?? defaults.u_fadeDistance,
            u_specularPower: r_user.u_specularPower ?? defaults.u_specularPower,
            u_specularIntensity: r_user.u_specularIntensity ?? defaults.u_specularIntensity,
        };
    });

    // TSL 构建的着色器（首次调用时构建并缓存）
    const shaderWGSL = getWaterShaderWGSL();

    const renderPipeline = reactive({
        vertex: { wgsl: shaderWGSL.vertex },
        fragment: { wgsl: shaderWGSL.fragment, targets: [{}] },
        primitive: { topology: 'triangle-list', cullFace: 'back', frontFace: 'ccw' },
        depthStencil: { depthWriteEnabled: depthWrite(), depthCompare: 'less' },
    }) as RenderPipeline;

    // 组合基类工厂：未覆写的成员显式委托（不要用 ...base 展开——会把 getter 立刻求值）
    const base = materialLogic(data);

    const logic: WaterMaterialLogic = {
        get isTransparent() { return base.isTransparent; },
        get isPrimitivesTopology() { return base.isPrimitivesTopology; },
        get isLoaded() { return base.isLoaded; },
        beforeRender(renderObject) { writeMaterialBase(renderObject, renderPipeline, () => uniforms.value); },
    };

    return logic;
}

// 注册到 logic 分发表
registerLogic('WaterMaterial', waterMaterialLogic);
