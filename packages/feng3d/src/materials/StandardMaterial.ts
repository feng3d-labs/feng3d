declare module '@feng3d/reactivity'
{
    interface LogicMap
    {
        StandardMaterial: MaterialLogic;
    }
}

import type { Color4 } from '../core/Color4';
import { RenderPipeline, Sampler, Texture, TextureView } from '@feng3d/webgpu';
import { defaultCubeTexture, defaultNormalTexture, defaultTexture } from '../textures/createTexture';
import { isTextureFieldLoaded, resolveTexture, TextureField, TextureResource } from '../textures/TextureResource';
import { Material, MaterialLogic, materialLogic, writeMaterialBase, writeTextureBindings } from './Material';
import { reactive, effect, registerLogic, computed, toRaw } from '@feng3d/reactivity';
import { getStandardMaterialShaderSet } from '../shaders/tsl/standardMaterialShader';
import { buildMaterialGlslVariants } from '../shaders/tsl/materialGlslPolicy';
import {
    getStandardFragmentGLSL as getLegacyStandardFragmentGLSL,
    getStandardVertexGLSL as getLegacyStandardVertexGLSL,
} from '../shaders/glsl/standardMaterial';

/**
 * 把声明式纹理引用收窄成 `TextureField`。
 *
 * editor 的编译上下文里 `TextureField` 有**两种来源**（两套 lib.dom / WebGPU 声明），结构相同却不能互赋；
 * 传参边界经它做一次窄断言（运行时零变化）。根因与 `HTMLCanvasElement` 的同类，见 #133 / #360。
 */
const asTextureField = (value: unknown): TextureField => value as TextureField;

/**
 * 默认采样器（线性过滤 + repeat 寻址，**不设 `mipmapFilter`**）。
 *
 * 默认纹理（`defaultTexture`，1×1 白色）**不生成 mipmap**，设了 `mipmapFilter` 会让引擎每次采样
 * 都告警"纹理没有 mipmap"（TSL 的采样器展开约定让该检查首次能拿到真实纹理，见 ARCHITECTURE_V2 §P2）。
 * 而 `WGPUBindGroupEntry.adjustSamplerForTexture` 本就会把它忽略、并把 `lodMaxClamp` 设为 0——
 * 去掉这一项与保留它的实际采样行为**一致**（`WGPUSampler` 两种情况下都落到
 * `mipmapFilter: 'nearest'` + `lodMaxClamp: 0`），只是不再刷警告。口径与 `ParticleMaterial` 一致。
 */
const DEFAULT_SAMPLER: Sampler = {
    addressModeU: 'repeat',
    addressModeV: 'repeat',
    magFilter: 'linear',
    minFilter: 'linear',
    maxAnisotropy: 1,
};

/**
 * 从纹理构建 TextureView（cube/cube-array 用 cube 视图，其余 2d）。
 */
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
        StandardMaterial: StandardMaterial;
    }
}

/**
 * 雾模式
 */
export enum FogMode
{
    NONE = 0,
    EXP = 1,
    EXP2 = 2,
    LINEAR = 3
}

/**
 * StandardMaterial 各纹理槽位可选的采样器。
 *
 * 采样器属于“纹理在材质中的使用方式”，不应塞进按 url 缓存的 {@link TextureResource}：
 * 同一张图片可以被不同材质用不同 wrap/filter 采样。
 */
export interface StandardMaterialSamplers
{
    readonly s_diffuse?: Sampler;
    readonly s_normal?: Sampler;
    readonly s_specular?: Sampler;
    readonly s_ambient?: Sampler;
    readonly s_envMap?: Sampler;
    readonly s_metallicRoughness?: Sampler;
    readonly s_emissive?: Sampler;
}

/**
 * StandardMaterial uniforms。
 */
export interface StandardUniforms
{
    /** 漫反射颜色 */
    readonly u_diffuse?: Color4;
    /** 透明度阈值（alpha 测试） */
    readonly u_alphaThreshold?: number;
    /** 镜面反射颜色 */
    readonly u_specular?: Color4;
    /** 光泽度 */
    readonly u_glossiness?: number;
    /** PBR 金属度（0..1；仅 `pbr` 着色器变体消费） */
    readonly u_metallic?: number;
    /** PBR 粗糙度（0..1；仅 `pbr` 着色器变体消费） */
    readonly u_roughness?: number;
    /** 法线贴图 XY 分量缩放（glTF `normalTexture.scale`，缺省 1） */
    readonly u_normalScale?: number;
    /** 环境光颜色 */
    readonly u_ambient?: Color4;
    /** 反射率 */
    readonly u_reflectivity?: number;
    /**
     * 自发光颜色（对应 three.js MeshLambertMaterial/MeshPhongMaterial 的 emissive）。
     *
     * 加在光照结果之上：背光面因此保留自发光色。缺省黑（不影响既有示例）。
     */
    readonly u_emissive?: Color4;
    /** 雾起始距离 */
    readonly u_fogMinDistance?: number;
    /** 雾结束距离 */
    readonly u_fogMaxDistance?: number;
    /** 雾颜色 */
    readonly u_fogColor?: Color4;
    /** 雾密度 */
    readonly u_fogDensity?: number;
    /** 雾模式 */
    readonly u_fogMode?: FogMode;
}

/**
 * 标准材质（纯数据接口）。
 *
 * 使用 standard 着色器（漫反射纹理 + 环境光）。uniform 数据通过 {@link uniforms} 自动传递，
 * 纹理（s_diffuse / s_normal / s_specular / s_ambient / s_envMap）由 materialLogic 监听
 * 纹理字段变化重算 textureView/sampler 绑定，在 beforeRender 中写入 bindingResources。
 *
 * 注：地形 splat 纹理混合由独立的 TerrainMaterial 提供，本材质不含地形逻辑。
 */
export interface StandardMaterial extends Material
{
    readonly __type__: 'StandardMaterial';
    readonly uniforms?: StandardUniforms;
    /** 漫反射纹理（运行时 Texture 或 `{ __type__: 'Texture', url }` 声明式引用） */
    readonly s_diffuse?: Texture | TextureResource;
    /** 金属-粗糙度纹理（G=roughness，B=metallic） */
    readonly s_metallicRoughness?: Texture | TextureResource;
    /** 法线纹理 */
    readonly s_normal?: Texture | TextureResource;
    /** 自发光纹理 */
    readonly s_emissive?: Texture | TextureResource;
    /** 镜面反射光泽图 */
    readonly s_specular?: Texture | TextureResource;
    /** 环境纹理 */
    readonly s_ambient?: Texture | TextureResource;
    /** 环境映射贴图（立方体） */
    readonly s_envMap?: Texture | TextureResource;
    /** 各纹理槽位的采样器；缺省时使用引擎的线性 + repeat 采样器 */
    readonly samplers?: StandardMaterialSamplers;
    /**
     * 背面剔除模式：
     * - `'back'`（默认）：剔除背面（单面渲染）
     * - `'none'`：不剔除（双面渲染，对应 three.js `DoubleSide`）
     */
    readonly cullFace?: 'back' | 'front' | 'none';

    /**
     * 是否写入深度缓冲（缺省 `true`）。
     *
     * 关闭后该材质的片元不更新深度，常用于图标 / 辅助线 / 描边等不希望互相遮挡、
     * 也不希望挡住场景的绘制。编辑器原先调 `setDepthWrite(material, false)`，
     * 而该值当时写死在 Logic 构造里、数据接口未暴露，只能降级为 `warnUnsupported`
     * （见 issue #157）。
     */
    readonly depthWrite?: boolean;

    /**
     * 是否启用 PBR 金属-粗糙度着色器变体（缺省 false，保留历史 Phong 光照）。
     *
     * 该字段在 Logic 创建时选择着色器；运行时修改不会切换变体。
     */
    readonly pbr?: boolean;

    /**
     * 是否按**线性色彩空间**做光照并编码输出（缺省 `false`，即历史行为）。
     *
     * - `false`：材质色 / 顶点色 / 纹理采样值直接参与光照并直接输出（feng3d 不做色彩管理）。
     * - `true`：先把上述 sRGB 值解码到线性空间 → 光照 → 输出前编码回 sRGB，与 three.js 的
     *   色彩管理一致。对照 three.js 移植示例时按此设置，intensity 可直接用 three 的取值
     *   （feng3d 漫反射无 1/π 因子，需要时自行补上），暗面亮度则来自 u_emissive（线性值）。
     *
     * 该字段在 Logic 创建时读取一次以选择着色器变体（创建后修改不会重建管线）。
     */
    readonly linearLighting?: boolean;
}

/**
 * StandardMaterial 默认 uniforms 模板（缺失 uniforms 字段时使用）。
 *
 * 各 Color4 字面量随 uniforms 整体赋值，每次新建避免实例间共享引用。
 */
const STANDARD_DEFAULT_UNIFORMS = {
    u_diffuse: { __type__: 'Color4', r: 1, g: 1, b: 1, a: 1 },
    u_alphaThreshold: 0,
    u_specular: { __type__: 'Color4', r: 0, g: 0, b: 0, a: 1 },
    u_glossiness: 50,
    u_metallic: 0,
    u_roughness: 1,
    u_normalScale: 1,
    u_ambient: { __type__: 'Color4', r: 1, g: 1, b: 1, a: 1 },
    u_reflectivity: 1,
    u_emissive: { __type__: 'Color4', r: 0, g: 0, b: 0, a: 1 },
    u_fogMinDistance: 0,
    u_fogMaxDistance: 100,
    u_fogColor: { __type__: 'Color4', r: 0, g: 0, b: 0, a: 1 },
    u_fogDensity: 0.1,
    u_fogMode: FogMode.NONE,
};

/**
 * StandardMaterial logic：填入 standard 着色器，监听 9 个纹理变化重算绑定。
 *
 * 通过 registerLogic('StandardMaterial', standardMaterial) 注册，
 * 调用方用 `logic(material)` 获取实例。
 */
export interface StandardMaterialLogic extends MaterialLogic
{
}

/**
 * 工厂函数：StandardMaterialLogic 的唯一创建入口（registerLogic 注册它）。
 *
 * @param data 材质数据（raw）
 */
export function standardMaterialLogic(data: StandardMaterial): StandardMaterialLogic
{
    // 默认值 accessor：声明式引用经 resolveTexture 解析（占位符渐进换装，设计文档 3.2）。
    // 经代理读取建立字段依赖，传参用原始对象（规范 8.6）。
    const r_material = reactive(data);
    const s_diffuse = () => resolveTexture(asTextureField(toRaw(r_material.s_diffuse)), defaultTexture);
    const s_metallicRoughness = () => resolveTexture(asTextureField(toRaw(r_material.s_metallicRoughness)), defaultTexture);
    const s_normal = () => resolveTexture(asTextureField(toRaw(r_material.s_normal)), defaultNormalTexture);
    const s_emissive = () => resolveTexture(asTextureField(toRaw(r_material.s_emissive)), defaultTexture);
    const s_specular = () => resolveTexture(asTextureField(toRaw(r_material.s_specular)), defaultTexture);
    const s_ambient = () => resolveTexture(asTextureField(toRaw(r_material.s_ambient)), defaultTexture);
    const s_envMap = () => resolveTexture(asTextureField(toRaw(r_material.s_envMap)), defaultCubeTexture);
    const cullFace = () => r_material.cullFace ?? 'back';
    const depthWrite = () => r_material.depthWrite ?? true;

    // uniforms 解析：缺失时整体用默认；部分提供时按字段补默认（不写入原始对象，每次解析）
    const uniforms = computed<StandardUniforms>(() =>
    {
        const userUniforms = r_material.uniforms;
        if (!userUniforms)
        {
            return JSON.parse(JSON.stringify(STANDARD_DEFAULT_UNIFORMS)) as StandardUniforms;
        }
        const r_user = reactive(userUniforms);
        const result = {} as Record<string, unknown>;
        for (const key in STANDARD_DEFAULT_UNIFORMS)
        {
            const userVal = r_user[key];
            result[key] = userVal !== undefined
                ? userVal
                : JSON.parse(JSON.stringify(STANDARD_DEFAULT_UNIFORMS[key]));
        }

        return result as unknown as StandardUniforms;
    });

    // 线性光照是**着色器变体**：创建时选定（与 three.js 的色彩管理对齐，见数据接口注释）
    const linearLighting = r_material.linearLighting === true;
    const pbr = r_material.pbr === true;

    // TSL 统一着色器集合（WGSL / GLSL ES3.00 / GLSL ES1.00 子集）+ 历史手写 GLSL 回退
    const shaderSet = getStandardMaterialShaderSet(linearLighting, pbr);
    const glslVertex = buildMaterialGlslVariants(
        shaderSet.glsl.es3?.vertex,
        shaderSet.glsl.es1?.vertex,
        getLegacyStandardVertexGLSL(),
    );
    const glslFragment = buildMaterialGlslVariants(
        shaderSet.glsl.es3?.fragment,
        shaderSet.glsl.es1?.fragment,
        getLegacyStandardFragmentGLSL(linearLighting, pbr),
    );

    const renderPipeline = reactive({
        vertex: { wgsl: shaderSet.wgsl.vertex, ...glslVertex },
        fragment: { wgsl: shaderSet.wgsl.fragment, ...glslFragment, targets: [{}] },
        primitive: { topology: 'triangle-list', cullFace: 'back', frontFace: 'ccw' },
        depthStencil: { depthWriteEnabled: depthWrite(), depthCompare: 'less' },
        tslLayout: shaderSet.layout,
        tslDegradations: shaderSet.degradations.webgl1,
    }) as RenderPipeline;

    // @过渡 effect：cullFace → pipeline 派生字段可 computed 化
    // 监听 cullFace 变化（'back' 单面 / 'none' 双面 / 'front' 剔除正面）
    effect(() =>
    {
        (reactive(renderPipeline).primitive as { cullFace: 'back' | 'front' | 'none' }).cullFace
            = cullFace();
    });

    // @过渡 effect：depthWrite → pipeline 派生字段可 computed 化
    // 监听 depthWrite 变化（数据字段缺失时按 true，与历史默认一致）
    effect(() =>
    {
        (reactive(renderPipeline).depthStencil as { depthWriteEnabled: boolean }).depthWriteEnabled
            = depthWrite();
    });

    // 纹理视图缓存：同一 Texture 复用同一 TextureView（稳定引用，避免每次重算
    // 新建 view 对象导致 WGPUTextureView 缓存失效、GPU 纹理重建泄漏）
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

    // 纹理绑定（纯 computed）：纹理字段变化或声明式纹理加载完成（缓存写入）时精确失效
    const textureByKey: Record<keyof StandardMaterialSamplers, () => Texture> = {
        s_diffuse, s_normal, s_specular, s_ambient, s_envMap, s_metallicRoughness, s_emissive,
    };
    const bindingResources = computed<Record<string, import('@feng3d/webgpu').BindingResource>>(() =>
    {
        const result: Record<string, import('@feng3d/webgpu').BindingResource> = {};
        for (const key of Object.keys(textureByKey) as (keyof StandardMaterialSamplers)[])
        {
            // 键名按 TSL 的采样器展开约定：sampler2D(uniform('s_diffuse')) 展开成
            // s_diffuse_texture（纹理）+ s_diffuse（采样器），与手写的
            // s_diffuse（纹理）+ s_diffuseSampler（采样器）相反。见 shaders/tsl/standardFragment.ts。
            result[key + '_texture'] = textureViewOf(textureByKey[key]());
            // 占位纹理不生成 mip；加载完成前先用无 mipmapFilter 的默认采样器，
            // 避免首帧告警。声明式纹理状态是响应式的，加载完成后这里会自动换成材质采样器。
            result[key] = isTextureFieldLoaded(asTextureField(toRaw(r_material[key])))
                ? r_material.samplers?.[key] ?? DEFAULT_SAMPLER
                : DEFAULT_SAMPLER;
        }

        return result;
    });

    // 加载状态：声明式引用查缓存（未加载时 false），运行时 Texture 视为已加载
    const textureFields = () => [
        asTextureField(toRaw(r_material.s_diffuse)),
        asTextureField(toRaw(r_material.s_metallicRoughness)),
        asTextureField(toRaw(r_material.s_normal)),
        asTextureField(toRaw(r_material.s_emissive)),
        asTextureField(toRaw(r_material.s_specular)),
        asTextureField(toRaw(r_material.s_ambient)),
        asTextureField(toRaw(r_material.s_envMap)),
    ];

    // 组合基类工厂：未覆写的成员显式委托（不要用 ...base 展开——会把 getter 立刻求值）
    const base = materialLogic(data);

    const logic: StandardMaterialLogic = {
        get isTransparent() { return base.isTransparent; },
        get isPrimitivesTopology() { return base.isPrimitivesTopology; },
        get isLoaded() { return textureFields().every(f => isTextureFieldLoaded(f)); },
        beforeRender(renderObject)
        {
            writeMaterialBase(renderObject, renderPipeline, () => uniforms.value);
            writeTextureBindings(renderObject, bindingResources.value);
        },
    };

    return logic;
}

// 注册到 logic 分发表
registerLogic('StandardMaterial', standardMaterialLogic);

// 注册默认材质工厂（由 Material.ts 的 ensureDefaultMaterials 惰性调用）
// Default-Material 使用 StandardMaterial。

// 标准顶点着色器 WGSL（含蒙皮变体）见 ./standardVertexShader：
// 这里只做转发导出，保持既有从 StandardMaterial 导入 standardVertexWGSL 的路径不变。
export { standardSkinnedVertexWGSL, standardVertexWGSL } from './standardVertexShader';







