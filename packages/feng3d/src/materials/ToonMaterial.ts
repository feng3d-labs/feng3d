declare module '@feng3d/reactivity'
{
    interface LogicMap
    {
        ToonMaterial: MaterialLogic;
    }
}

import type { Color4 } from '../core/Color4';
import { RenderPipeline, Sampler, Texture, TextureView } from '@feng3d/webgpu';
import { defaultTexture } from '../textures/createTexture';
import { isTextureFieldLoaded, resolveTexture, TextureField, TextureResource } from '../textures/TextureResource';
import { Material, MaterialLogic, materialLogic, writeMaterialBase, writeTextureBindings } from './Material';
import { getToonShaderWGSL } from '../shaders/tsl/toonMaterial';
import { effect, reactive, registerLogic, computed, toRaw } from '@feng3d/reactivity';

/**
 * 把声明式纹理引用收窄成 `TextureField`（两套 lib.dom / WebGPU 声明的同名类型，见 #133 / #360）。
 */
const asTextureField = (value: unknown): TextureField => value as TextureField;

/**
 * 默认采样器（线性过滤 + repeat 寻址，**不设 `mipmapFilter`**，理由同 StandardMaterial：
 * 1×1 默认纹理不生成 mipmap，设了会每帧告警）。
 */
const DEFAULT_SAMPLER: Sampler = {
    addressModeU: 'repeat',
    addressModeV: 'repeat',
    magFilter: 'linear',
    minFilter: 'linear',
    maxAnisotropy: 1,
};

/** 从纹理构建 TextureView（cube / cube-array 用 cube 视图，其余 2d），与 StandardMaterial 一致。 */
function buildTextureView(texture: Texture): TextureView
{
    const dimension = texture.descriptor?.dimension;
    if (dimension === 'cube' || dimension === 'cube-array')
    {
        return {
            texture: texture as unknown as TextureView['texture'],
            dimension: 'cube',
            arrayLayerCount: 6,
        };
    }

    return {
        texture: texture as unknown as TextureView['texture'],
        dimension: '2d',
    };
}

declare module './Material'
{
    export interface MaterialMap
    {
        ToonMaterial: ToonMaterial;
    }
}

/**
 * ToonMaterial 的 uniform 配置（全部可选，缺省值见 {@link resolveToonUniforms}）。
 *
 * 阈值语义：`N·L ∈ [0,1]` 依次与 `u_toonThreshold0..2` 比较，落在第几档由通过的阈值个数决定。
 * 只有前 `u_toonBands - 1` 个阈值有效，其余由 {@link resolveToonUniforms} 置为 1（永不通过）。
 */
export interface ToonUniforms
{
    /** 漫反射颜色（与漫反射纹理相乘） */
    readonly u_diffuse?: Color4;
    /** 环境光颜色（alpha 作为强度，与场景环境色相乘） */
    readonly u_ambient?: Color4;
    /** 量化高光颜色（仅 `u_specularMode >= 0.5` 时生效） */
    readonly u_specular?: Color4;
    /** Phong 高光指数（越大高光越集中） */
    readonly u_glossiness?: number;
    /** 色阶数量，合法范围 2..4；越界 / 非整数会被夹紧并取整 */
    readonly u_toonBands?: number;
    /** 第 1 个色阶阈值（0..1） */
    readonly u_toonThreshold0?: number;
    /** 第 2 个色阶阈值（0..1） */
    readonly u_toonThreshold1?: number;
    /** 第 3 个色阶阈值（0..1） */
    readonly u_toonThreshold2?: number;
    /** 高光模式：0 = 关闭高光，1 = 二值化高光（默认 0） */
    readonly u_specularMode?: number;
    /** 二值化高光的阈值（0..1） */
    readonly u_specularThreshold?: number;
    /** 边缘光颜色 */
    readonly u_rimColor?: Color4;
    /** 边缘光衰减指数（越大越靠轮廓） */
    readonly u_rimPower?: number;
    /** 边缘光强度（0 = 关闭，默认 0） */
    readonly u_rimStrength?: number;
}

/**
 * 已补齐默认值、阈值已排序的 ToonMaterial uniform（写入 GPU 的最终数据）。
 */
export interface ResolvedToonUniforms
{
    readonly u_diffuse: Color4;
    readonly u_ambient: Color4;
    readonly u_specular: Color4;
    readonly u_glossiness: number;
    readonly u_toonBands: number;
    readonly u_toonThreshold0: number;
    readonly u_toonThreshold1: number;
    readonly u_toonThreshold2: number;
    readonly u_specularMode: number;
    readonly u_specularThreshold: number;
    readonly u_rimColor: Color4;
    readonly u_rimPower: number;
    readonly u_rimStrength: number;
}

/**
 * 卡通材质（纯数据接口）。
 *
 * 使用 toon 着色器：漫反射色阶量化 + 可选量化高光 + 可选边缘光。描边由独立的
 * {@link ToonOutlineMaterial} 以「反向外壳」方式绘制（放在同一几何体的子节点上），
 * 本材质不直接绘制描边。
 *
 * 阶段 1 限制：不支持阴影 / PBR / 法线贴图 / 雾 / 环境反射；色彩空间与默认 StandardMaterial 相同。
 */
export interface ToonMaterial extends Material
{
    readonly __type__: 'ToonMaterial';
    readonly uniforms?: ToonUniforms;
    /** 漫反射纹理（运行时 Texture 或 `{ __type__: 'Texture', url }` 声明式引用） */
    readonly s_diffuse?: Texture | TextureResource;
    /** `s_diffuse` 的采样器；缺省为线性 + repeat */
    readonly samplers?: { readonly s_diffuse?: Sampler };
    /**
     * 背面剔除模式（缺省 `'back'`）。
     *
     * 描边材质需要 `'none'` / 单独材质，本字段只控制 Toon 本体。
     */
    readonly cullFace?: 'back' | 'front' | 'none';
    /** 是否写入深度缓冲（缺省 `true`） */
    readonly depthWrite?: boolean;
}

/** 颜色缺省值（逐分量补齐；无外部引用共享，每次调用新建）。 */
const DEFAULT_DIFFUSE = { r: 1, g: 1, b: 1, a: 1 } as const;
const DEFAULT_AMBIENT = { r: 1, g: 1, b: 1, a: 1 } as const;
const DEFAULT_SPECULAR = { r: 0.5, g: 0.5, b: 0.5, a: 1 } as const;
const DEFAULT_RIM_COLOR = { r: 1, g: 1, b: 1, a: 1 } as const;

/**
 * 把任意数值夹到有限值（非有限值回落到默认）。
 *
 * @param value 输入值
 * @param fallback 默认值
 * @returns 有限数值
 */
function finiteOr(value: number | undefined, fallback: number): number
{
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * 逐分量补齐 Color4（缺省/非有限分量回落到 fallback）。
 *
 * @param value 用户颜色
 * @param fallback 默认分量
 * @returns 完整 Color4
 */
function resolveColor4(value: Color4 | undefined, fallback: { r: number; g: number; b: number; a: number }): Color4
{
    return {
        __type__: 'Color4',
        r: finiteOr(value?.r, fallback.r),
        g: finiteOr(value?.g, fallback.g),
        b: finiteOr(value?.b, fallback.b),
        a: finiteOr(value?.a, fallback.a),
    };
}

/**
 * 归一化色阶数量：取整并夹到 2..4；非有限值回落到 3。
 *
 * @param value 用户值
 * @returns 2 | 3 | 4
 */
export function normalizeToonBands(value: number | undefined): number
{
    if (typeof value !== 'number' || !Number.isFinite(value)) return 3;

    return Math.min(4, Math.max(2, Math.round(value)));
}

/**
 * 归一化阈值：只取前 `bands - 1` 个有效阈值，逐个夹到 0..1，升序排序，
 * 其余位置置 1（`step(1, N·L)` 永不通过，等价于该档不存在）。
 *
 * @param bands 已归一化的色阶数（2..4）
 * @param values 用户阈值（最多 3 个）
 * @returns `[t0, t1, t2]`，保证升序且 t2 = 1（bands < 4 时）
 */
export function normalizeToonThresholds(bands: number, values: readonly (number | undefined)[]): [number, number, number]
{
    const count = Math.max(0, bands - 1);
    const effective: number[] = [];
    for (let i = 0; i < count; i++)
    {
        const fallback = (i + 1) / bands;
        const raw = finiteOr(values[i], fallback);
        effective.push(Math.min(1, Math.max(0, raw)));
    }
    effective.sort((a, b) => a - b);

    return [
        effective[0] ?? 1,
        effective[1] ?? 1,
        effective[2] ?? 1,
    ];
}

/**
 * 解析 ToonMaterial uniform：补齐默认值、夹紧非法值、排序阈值。
 *
 * 纯函数，可直接单测（无 GPU / 无响应式依赖）。
 *
 * @param user 用户配置
 * @returns 写入 uniform 缓冲的完整数据
 */
export function resolveToonUniforms(user?: ToonUniforms): ResolvedToonUniforms
{
    const bands = normalizeToonBands(user?.u_toonBands);
    const thresholds = normalizeToonThresholds(bands, [
        user?.u_toonThreshold0,
        user?.u_toonThreshold1,
        user?.u_toonThreshold2,
    ]);
    const specularMode = finiteOr(user?.u_specularMode, 0) >= 0.5 ? 1 : 0;

    return {
        u_diffuse: resolveColor4(user?.u_diffuse, DEFAULT_DIFFUSE),
        u_ambient: resolveColor4(user?.u_ambient, DEFAULT_AMBIENT),
        u_specular: resolveColor4(user?.u_specular, DEFAULT_SPECULAR),
        u_glossiness: Math.max(0, finiteOr(user?.u_glossiness, 32)),
        u_toonBands: bands,
        u_toonThreshold0: thresholds[0],
        u_toonThreshold1: thresholds[1],
        u_toonThreshold2: thresholds[2],
        u_specularMode: specularMode,
        u_specularThreshold: Math.min(1, Math.max(0, finiteOr(user?.u_specularThreshold, 0.5))),
        u_rimColor: resolveColor4(user?.u_rimColor, DEFAULT_RIM_COLOR),
        u_rimPower: Math.max(0.0001, finiteOr(user?.u_rimPower, 3)),
        u_rimStrength: Math.max(0, finiteOr(user?.u_rimStrength, 0)),
    };
}

/**
 * ToonMaterial 逻辑类。
 */
export interface ToonMaterialLogic extends MaterialLogic
{
}

/**
 * 工厂函数：ToonMaterialLogic 的唯一创建入口（registerLogic 注册它）。
 *
 * @param data 材质数据（raw）
 */
export function toonMaterialLogic(data: ToonMaterial): ToonMaterialLogic
{
    const r_material = reactive(data);
    const s_diffuse = () => resolveTexture(asTextureField(toRaw(r_material.s_diffuse)), defaultTexture);
    const cullFace = () => r_material.cullFace ?? 'back';
    const depthWrite = () => r_material.depthWrite ?? true;

    // 用户可能只声明部分字段：每次解析都补齐默认并排序阈值（不写回原始对象）。
    // 逐字段读响应式代理，字段变化时才失效；对象字面量入参避免触发 no-reactive-argument。
    const uniforms = computed<ResolvedToonUniforms>(() =>
    {
        const u = r_material.uniforms;
        if (!u) return resolveToonUniforms(undefined);

        return resolveToonUniforms({
            u_diffuse: u.u_diffuse,
            u_ambient: u.u_ambient,
            u_specular: u.u_specular,
            u_glossiness: u.u_glossiness,
            u_toonBands: u.u_toonBands,
            u_toonThreshold0: u.u_toonThreshold0,
            u_toonThreshold1: u.u_toonThreshold1,
            u_toonThreshold2: u.u_toonThreshold2,
            u_specularMode: u.u_specularMode,
            u_specularThreshold: u.u_specularThreshold,
            u_rimColor: u.u_rimColor,
            u_rimPower: u.u_rimPower,
            u_rimStrength: u.u_rimStrength,
        });
    });

    const shaderWGSL = getToonShaderWGSL();
    const renderPipeline = reactive({
        vertex: { wgsl: shaderWGSL.vertex },
        fragment: { wgsl: shaderWGSL.fragment, targets: [{}] },
        primitive: { topology: 'triangle-list', cullFace: 'back', frontFace: 'ccw' },
        depthStencil: { depthWriteEnabled: depthWrite(), depthCompare: 'less' },
    }) as RenderPipeline;

    // @过渡 effect：cullFace → pipeline 派生字段可 computed 化（与 StandardMaterial 同模式）
    effect(() =>
    {
        (reactive(renderPipeline).primitive as { cullFace: 'back' | 'front' | 'none' }).cullFace = cullFace();
    });
    // @过渡 effect：depthWrite → pipeline 派生字段可 computed 化
    effect(() =>
    {
        (reactive(renderPipeline).depthStencil as { depthWriteEnabled: boolean }).depthWriteEnabled = depthWrite();
    });

    // 纹理视图缓存：同一 Texture 复用同一 TextureView（稳定引用，避免缓存失效与纹理重建泄漏）
    const viewCache = new Map<Texture, TextureView>();
    const textureViewOf = (texture: Texture): TextureView =>
    {
        let view = viewCache.get(texture);
        if (!view)
        {
            view = buildTextureView(texture);
            viewCache.set(texture, view);
        }

        return view;
    };

    // 采样器键名遵循 TSL 展开约定：s_diffuse_texture（纹理）+ s_diffuse（采样器）
    const bindingResources = computed<Record<string, import('@feng3d/webgpu').BindingResource>>(() => ({
        s_diffuse_texture: textureViewOf(s_diffuse()),
        s_diffuse: isTextureFieldLoaded(asTextureField(toRaw(r_material.s_diffuse)))
            ? r_material.samplers?.s_diffuse ?? DEFAULT_SAMPLER
            : DEFAULT_SAMPLER,
    }));

    const base = materialLogic(data);

    const logic: ToonMaterialLogic = {
        get isTransparent() { return base.isTransparent; },
        get isPrimitivesTopology() { return base.isPrimitivesTopology; },
        get isLoaded() { return isTextureFieldLoaded(asTextureField(toRaw(r_material.s_diffuse))); },
        beforeRender(renderObject)
        {
            writeMaterialBase(renderObject, renderPipeline, () => uniforms.value);
            writeTextureBindings(renderObject, bindingResources.value);
        },
    };

    return logic;
}

// 注册到 logic 分发表
registerLogic('ToonMaterial', toonMaterialLogic);
