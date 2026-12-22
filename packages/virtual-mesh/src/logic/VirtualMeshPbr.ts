/**
 * 虚拟几何 PBR 材质贴图数据（M2 #1060 Phase B 最小示例 → #1061 Phase B 完整整合；feng3d 原创 MIT）。
 *
 * 将解码后的 VTC1 贴图（`Vtc1DecodedTexture`）包装为 @feng3d/webgpu 的 `Texture` 数据对象：
 * - baseColor/emissive：`rgba8unorm-srgb`（硬件 sRGB 解码到线性空间参与 BRDF）；
 * - normal/orm：`rgba8unorm`（线性数据）；
 * - 默认 `generateMipmap: true`（CPU 上传后由 @feng3d/webgpu 生成 mip 链，采样器 linear/linear/linear
 *   + 各向异性 4，按屏幕投影自动选 mip；无 mip 的设备能力问题不存在——rgba8 是 WebGPU 1.0 Core 可渲染格式）；
 * - 缺省通道回退 1×1 纯色（无贴图路径/回退仍可用）。
 *
 * 供 `createVirtualMeshRuntime({ pbrMaterial })` 的 PBR 着色器绑定（baseColor/normal/orm/emissive 采样）；
 * 材质参数与 BRDF 近似见 `shaders/tsl/pbr.ts`。
 */
import type { Texture } from '@feng3d/webgpu';
import { VTC1_COLOR_SRGB, VTC1_ENC_BC5_RG, VTC1_SEM_ORM, type Vtc1DecodedTexture } from '../format/vtc1';
import { isFxaaAntiAliasing, type VirtualMeshAntiAliasing } from '../quality/antialiasing';
import { buildSsaoUniformParams } from '../quality/ssao';

/** PBR 材质四通道贴图（数据对象，按 VTC1 解码结果或 1×1 回退生成） */
export interface VirtualMeshPbrTextures
{
    readonly baseColor: Texture;
    readonly normal: Texture;
    readonly orm: Texture;
    readonly emissive: Texture;
}

/** PBR 材质描述（与 `shaders/tsl/pbr.ts` uniform 布局对应；全部可选字段有保守默认值） */
export interface VirtualMeshPbrMaterial
{
    readonly textures: VirtualMeshPbrTextures;
    /**
     * 核心冲刺 C：BC4x3 ORM 直传时拆分出的 G（roughness）/ B（metalness）通道纹理（orm 主纹理为 R=AO）。
     * 缺省（未拆分）时着色器从 orm 单纹理 `.g`/`.b` 采样；提供时改从这两张纹理 `.r` 采样。
     */
    readonly ormSplit?: { readonly g: Texture; readonly b: Texture };
    /**
     * #212 ORM Cb-null 固定金属度模式：ORM 贴图为 2 通道（BC5_RG：R=AO、G=roughness），
     * 不逐像素读取 metalness；着色器直接使用 `metallicFactor` scalar（默认 0；无逐像素金属度）。
     * 缺省 false（RGB ORM：B=metalness，旧行为不变）。
     */
    readonly ormFixedMetalness?: boolean;
    readonly baseColorFactor?: readonly [number, number, number, number];
    readonly metallicFactor?: number;
    readonly roughnessFactor?: number;
    readonly emissiveStrength?: number;
    /** 法线贴图强度（默认 1） */
    readonly normalScale?: number;
    /** AO 强度（orm.r；默认 1） */
    readonly occlusionStrength?: number;
    /** alpha 透明测试阈值（0 = 关闭；默认 0） */
    readonly alphaCutoff?: number;
    /** 双面渲染标记（当前 PBR 路径作为元数据；几何剔除仍由 scene.backfaceCulling 控制） */
    readonly doubleSided?: boolean;
    /** Phase C：triplanar 重复尺度（世界空间相乘系数；缺省 0.85，约每 1.18 世界单位重复一次） */
    readonly uvScale?: number;
    /** Phase C：triplanar UV 偏移（[offsetX, offsetY]；缺省 [0,0]） */
    readonly uvOffset?: readonly [number, number];
}

/** #1061 Phase B：PBR 光照/环境/后处理配置（运行时可选项；缺省匹配示例场景 DirectionalLight/Scene ambient） */
export interface VirtualMeshLighting
{
    /** 世界空间光源方向（表面指向光源；默认 (0,1,0)） */
    readonly lightDirection?: readonly [number, number, number];
    readonly lightColor?: readonly [number, number, number];
    readonly lightIntensity?: number;
    readonly ambientSkyColor?: readonly [number, number, number];
    readonly ambientSkyIntensity?: number;
    readonly ambientGroundColor?: readonly [number, number, number];
    readonly ambientGroundIntensity?: number;
    /** 后处理曝光（默认 1.0） */
    readonly exposure?: number;
    /** 色调映射：aces（默认）/ reinhard / linear */
    readonly toneMap?: 'aces' | 'reinhard' | 'linear';
    /** 阴影强度 0..1（默认 1） */
    readonly shadowStrength?: number;
}

/** 解析后的 PBR 光照配置（全部字段必填） */
export type ResolvedVirtualMeshLighting = Required<VirtualMeshLighting>;

/** 默认 PBR 光照/环境/后处理配置（与示例场景 DirectionalLight 顶部照明 + Scene ambientColor 近似一致） */
export const DEFAULT_VIRTUAL_MESH_LIGHTING: ResolvedVirtualMeshLighting = {
    lightDirection: [0, 1, 0],
    lightColor: [1, 1, 1],
    lightIntensity: 2.6,
    ambientSkyColor: [0.55, 0.60, 0.68],
    ambientSkyIntensity: 1.0,
    ambientGroundColor: [0.12, 0.13, 0.15],
    ambientGroundIntensity: 1.0,
    exposure: 1.0,
    toneMap: 'aces',
    shadowStrength: 1.0,
};

/** 合并运行时 lighting 选项与默认值（纯函数） */
export function resolveVirtualMeshLighting(input?: VirtualMeshLighting): ResolvedVirtualMeshLighting
{
    const src = input ?? {};

    return {
        lightDirection: src.lightDirection ?? DEFAULT_VIRTUAL_MESH_LIGHTING.lightDirection,
        lightColor: src.lightColor ?? DEFAULT_VIRTUAL_MESH_LIGHTING.lightColor,
        lightIntensity: src.lightIntensity ?? DEFAULT_VIRTUAL_MESH_LIGHTING.lightIntensity,
        ambientSkyColor: src.ambientSkyColor ?? DEFAULT_VIRTUAL_MESH_LIGHTING.ambientSkyColor,
        ambientSkyIntensity: src.ambientSkyIntensity ?? DEFAULT_VIRTUAL_MESH_LIGHTING.ambientSkyIntensity,
        ambientGroundColor: src.ambientGroundColor ?? DEFAULT_VIRTUAL_MESH_LIGHTING.ambientGroundColor,
        ambientGroundIntensity: src.ambientGroundIntensity ?? DEFAULT_VIRTUAL_MESH_LIGHTING.ambientGroundIntensity,
        exposure: src.exposure ?? DEFAULT_VIRTUAL_MESH_LIGHTING.exposure,
        toneMap: src.toneMap ?? DEFAULT_VIRTUAL_MESH_LIGHTING.toneMap,
        shadowStrength: src.shadowStrength ?? DEFAULT_VIRTUAL_MESH_LIGHTING.shadowStrength,
    };
}

/** PBR 材质 uniform 数据（与 `vmPbrMaterialUniformsStruct` 字段一一对应） */
export interface PbrMaterialUniformValues
{
    readonly baseColorFactor: Float32Array;
    readonly params: Float32Array;
    readonly params2: Float32Array;
    readonly lightColor: Float32Array;
    readonly ambientSky: Float32Array;
    readonly ambientGround: Float32Array;
    /** Phase C：`[uvScale, uvOffsetX, uvOffsetY, iblEnabled]` */
    readonly params3: Float32Array;
    /** Phase C/#212：`[environmentIntensity, envMaxLod, ormFixedMetalness(1=ORM Cb-null 2 通道+scalar), ormSeparateChannels(1=BC4x3 拆 3 纹理)]` */
    readonly params4: Float32Array;
}

/** Phase C：IBL 与环境贴图 uniform 选项（缺省 ibl 关闭，与 Phase B 像素基线一致） */
export interface PbrEnvironmentUniformOptions
{
    readonly iblEnabled?: boolean;
    readonly environmentIntensity?: number;
    readonly envMaxLod?: number;
}

/** 缺省 triplanar 重复尺度（与 Phase B 硬编码 0.85 一致） */
export const VM_PBR_DEFAULT_UV_SCALE = 0.85;

/**
 * 构建 PBR 材质 uniform 数据（纯函数；无材质时返回安全默认值）。
 *
 * @param material PBR 材质（null = 无贴图回退）
 * @param postActive 是否输出线性 HDR 供后处理链
 * @param shadowsActive 是否启用阴影采样
 * @param lighting 已解析光照配置
 */
export function buildPbrUniformValues(
    material: VirtualMeshPbrMaterial | null,
    postActive: boolean,
    shadowsActive: boolean,
    lighting: ResolvedVirtualMeshLighting,
    environment: PbrEnvironmentUniformOptions = {},
): PbrMaterialUniformValues
{
    const iblEnabled = environment.iblEnabled === true ? 1 : 0;
    const environmentIntensity = Number.isFinite(environment.environmentIntensity)
        ? Math.max(0, environment.environmentIntensity as number)
        : 1;
    const envMaxLod = Number.isFinite(environment.envMaxLod) ? Math.max(0, environment.envMaxLod as number) : 0;

    if (!material)
    {
        return {
            baseColorFactor: new Float32Array([1, 1, 1, 1]),
            params: new Float32Array([1, 1, 1, 1]),
            params2: new Float32Array([1, 0, 0, 0]),
            lightColor: new Float32Array([1, 1, 1, 1]),
            ambientSky: new Float32Array([0.5, 0.5, 0.5, 1]),
            ambientGround: new Float32Array([0.1, 0.1, 0.1, 1]),
            params3: new Float32Array([VM_PBR_DEFAULT_UV_SCALE, 0, 0, iblEnabled]),
            params4: new Float32Array([environmentIntensity, envMaxLod, 0, 0]),
        };
    }
    const f = material.baseColorFactor ?? [1, 1, 1, 1];
    const uvScale = Number.isFinite(material.uvScale) ? material.uvScale as number : VM_PBR_DEFAULT_UV_SCALE;
    const uvOffset = material.uvOffset ?? [0, 0];
    const ormSeparateChannels = material.ormSplit ? 1 : 0;
    const ormFixedMetalness = material.ormFixedMetalness ? 1 : 0;

    return {
        baseColorFactor: new Float32Array([f[0], f[1], f[2], f[3]]),
        params: new Float32Array([
            material.metallicFactor ?? 1,
            material.roughnessFactor ?? 1,
            material.emissiveStrength ?? 1,
            material.normalScale ?? 1,
        ]),
        params2: new Float32Array([
            material.occlusionStrength ?? 1,
            material.alphaCutoff ?? 0,
            postActive ? 1 : 0,
            shadowsActive ? 1 : 0,
        ]),
        lightColor: new Float32Array([
            lighting.lightColor[0],
            lighting.lightColor[1],
            lighting.lightColor[2],
            lighting.lightIntensity,
        ]),
        ambientSky: new Float32Array([
            lighting.ambientSkyColor[0],
            lighting.ambientSkyColor[1],
            lighting.ambientSkyColor[2],
            lighting.ambientSkyIntensity,
        ]),
        ambientGround: new Float32Array([
            lighting.ambientGroundColor[0],
            lighting.ambientGroundColor[1],
            lighting.ambientGroundColor[2],
            lighting.ambientGroundIntensity,
        ]),
        params3: new Float32Array([
            uvScale,
            Number.isFinite(uvOffset[0]) ? uvOffset[0] : 0,
            Number.isFinite(uvOffset[1]) ? uvOffset[1] : 0,
            iblEnabled,
        ]),
        params4: new Float32Array([environmentIntensity, envMaxLod, ormFixedMetalness, ormSeparateChannels]),
    };
}

/** 后处理 uniform 数据（与 `vmPostUniformsStruct` 字段对应） */
export interface PostUniformValues
{
    readonly params: Float32Array;
    readonly background: Float32Array;
    /** Phase C：`[fxaaEnabled, invWidth, invHeight, 0]` */
    readonly params2: Float32Array;
    /** Phase C：`[aoEnabled, aoIntensity, aoRadiusWorld, aoBiasWorld]` */
    readonly params3: Float32Array;
    /** Phase C：`[near, far, projScale, 0]` */
    readonly params4: Float32Array;
}

/** Phase C：后处理 uniform 选项（抗锯齿/SSAO/相机参数；全部可选，缺省与 Phase B 基线一致） */
export interface PostUniformOptions
{
    readonly width?: number;
    readonly height?: number;
    readonly antiAliasing?: VirtualMeshAntiAliasing;
    readonly ssao?: boolean;
    readonly ssaoIntensity?: number;
    readonly ssaoBiasWorld?: number;
    readonly ssaoRadiusFactor?: number;
    /** 模型世界对角尺寸（用于 AO 尺度归一化半径；缺省 0 → AO 自动关闭） */
    readonly modelDiagonalWorld?: number;
    readonly cameraNear?: number;
    readonly cameraFar?: number;
    /** 像素/世界投影尺度：`viewportHeight * 0.5 * proj[5]`（与 cull uniform 同口径） */
    readonly projScale?: number;
}

/** 构建后处理 uniform 数据（纯函数：曝光 / 色调映射模式 / gamma 编码 / 背景色 / FXAA / SSAO / 相机）。 */
export function buildPostUniformValues(
    lighting: ResolvedVirtualMeshLighting,
    background: readonly [number, number, number, number],
    options: PostUniformOptions = {},
): PostUniformValues
{
    const toneMode = lighting.toneMap === 'linear' ? 0 : (lighting.toneMap === 'reinhard' ? 1 : 2);
    const width = Math.max(1, Math.floor(options.width ?? 1));
    const height = Math.max(1, Math.floor(options.height ?? 1));
    const antiAliasing = options.antiAliasing ?? 'none';
    const fxaaEnabled = isFxaaAntiAliasing(antiAliasing) ? 1 : 0;
    // MSAA 4× 时深度附件为多重采样纹理，不参与后处理深度采样 → AO 自动关闭
    const aoEnabled = options.ssao === true && antiAliasing !== 'msaa4';
    const ssao = buildSsaoUniformParams({
        enabled: aoEnabled,
        intensity: options.ssaoIntensity,
        biasWorld: options.ssaoBiasWorld,
        modelDiagonalWorld: options.modelDiagonalWorld ?? 0,
        radiusFactor: options.ssaoRadiusFactor,
    });
    const near = Number.isFinite(options.cameraNear) ? options.cameraNear as number : 0.05;
    const far = Number.isFinite(options.cameraFar) && (options.cameraFar as number) > near
        ? options.cameraFar as number
        : 2000;
    const projScale = Number.isFinite(options.projScale) ? Math.max(0, options.projScale as number) : height * 0.5;

    return {
        params: new Float32Array([lighting.exposure, toneMode, 1, 0]),
        background: new Float32Array([background[0], background[1], background[2], background[3]]),
        params2: new Float32Array([fxaaEnabled, 1 / width, 1 / height, 0]),
        params3: ssao.params,
        params4: new Float32Array([near, far, projScale, 0]),
    };
}

/** 统计 PBR 材质贴图数量与解码后 RGBA8 字节（纯函数；用于移动端评估/显存口径）。 */
export function summarizePbrTextureBytes(material: VirtualMeshPbrMaterial | null): { textureCount: number; textureRawBytes: number }
{
    if (!material) return { textureCount: 0, textureRawBytes: 0 };
    let textureCount = 0;
    let textureRawBytes = 0;
    const textures = material.textures;

    const list = [textures.baseColor, textures.normal, textures.orm, textures.emissive];

    if (material.ormSplit) list.push(material.ormSplit.g, material.ormSplit.b);

    for (const tex of list)
    {
        const size = (tex as { descriptor?: { size?: readonly number[] } } | undefined)?.descriptor?.size;
        const w = Number(size?.[0] ?? 0);
        const h = Number(size?.[1] ?? 0);

        textureCount++;
        textureRawBytes += w * h * 4;
    }

    return { textureCount, textureRawBytes };
}

/** VTC1 贴图数据对象选项 */
export interface Vtc1TextureDataOptions
{
    /** 是否生成 mip 链（默认 true；无 mip 时采样器 mipmapFilter 会被自动降级并警告） */
    readonly generateMipmap?: boolean;
}

/**
 * 将 VTC1 解码结果包装为 @feng3d/webgpu `Texture` 数据对象（rgba8unorm / rgba8unorm-srgb）。
 *
 * @param decoded `decodeVtc1` 输出
 * @param label 可选纹理标签
 * @param options 可选 mipmap 生成开关（默认 true）
 */
export function createVtc1TextureData(decoded: Vtc1DecodedTexture, label?: string, options: Vtc1TextureDataOptions = {}): Texture
{
    const width = decoded.width;
    const height = decoded.height;
    const format = decoded.colorSpace === VTC1_COLOR_SRGB ? 'rgba8unorm-srgb' : 'rgba8unorm';
    const data = new Uint8Array(decoded.rgba.byteLength);

    data.set(decoded.rgba);

    return {
        descriptor: {
            label: label ?? `Vtc1Texture_${width}x${height}`,
            size: [width, height, 1],
            format,
            generateMipmap: options.generateMipmap ?? true,
        },
        sources: [{
            __type__: 'TextureDataSource',
            data,
            dataLayout: { width, height },
            size: [width, height, 1],
        }],
    };
}

/** 1×1 纯色回退贴图数据对象（无贴图通道的保守回退；rgba8unorm 线性空间）。 */
export function createSolidPbrTextureData(
    r: number,
    g: number,
    b: number,
    a = 255,
    label = 'PbrSolidFallback',
): Texture
{
    const data = new Uint8Array([
        Math.max(0, Math.min(255, Math.round(r))),
        Math.max(0, Math.min(255, Math.round(g))),
        Math.max(0, Math.min(255, Math.round(b))),
        Math.max(0, Math.min(255, Math.round(a))),
    ]);

    return {
        descriptor: {
            label,
            size: [1, 1, 1],
            format: 'rgba8unorm',
            generateMipmap: false,
        },
        sources: [{ __type__: 'TextureDataSource', data, dataLayout: { width: 1, height: 1 }, size: [1, 1, 1] }],
    };
}

/** PBR 四通道缺省回退色（baseColor 灰、normal 平面 (128,128,255)、orm AO=1/rough=0.7/metal=0、emissive 黑）。 */
export const PBR_FALLBACK_COLORS = {
    baseColor: [180, 170, 160, 255] as const,
    normal: [128, 128, 255, 255] as const,
    orm: [255, 180, 0, 255] as const,
    emissive: [0, 0, 0, 255] as const,
};

/**
 * 构建单通道 PBR 贴图：有解码结果用 VTC1 数据对象（sRGB/linear + mipmap），否则回退 1×1 纯色。
 *
 * @param decoded 解码后的 VTC1 贴图（null/undefined 回退纯色）
 * @param fallback 回退 RGBA8 颜色
 * @param label 纹理标签
 * @param options mipmap 开关
 */
export function createPbrTextureChannel(
    decoded: Vtc1DecodedTexture | null | undefined,
    fallback: readonly [number, number, number, number],
    label: string,
    options: Vtc1TextureDataOptions = {},
): Texture
{
    if (decoded) return createVtc1TextureData(decoded, label, options);

    return createSolidPbrTextureData(fallback[0], fallback[1], fallback[2], fallback[3], `${label}_fallback`);
}

/**
 * 由「材质贴图引用 + 解码贴图表」构建 PBR 材质数据对象（VWP1/示例共用；缺省通道 1×1 回退）。
 *
 * @param material 材质记录（baseColorTexture 等为贴图 id 或 null；VWP1 Material 形状兼容）
 * @param textures 贴图 id → 解码结果（Map）
 * @param options mipmap 开关
 */
export function createPbrMaterialFromTextures(
    material: {
        readonly baseColorTexture?: string | null;
        readonly normalTexture?: string | null;
        readonly ormTexture?: string | null;
        readonly emissiveTexture?: string | null;
        readonly baseColorFactor?: readonly [number, number, number, number];
        readonly metallicFactor?: number;
        readonly roughnessFactor?: number;
        readonly emissiveStrength?: number;
        readonly flags?: number;
        readonly doubleSided?: boolean;
    } | null | undefined,
    textures: ReadonlyMap<string, Vtc1DecodedTexture>,
    options: Vtc1TextureDataOptions = {},
): VirtualMeshPbrMaterial
{
    const pick = (id: string | null | undefined): Vtc1DecodedTexture | null => (id ? textures.get(id) ?? null : null);
    const ormDecoded = pick(material?.ormTexture);
    const ormFixedMetalness = !!ormDecoded && ormDecoded.semantic === VTC1_SEM_ORM && ormDecoded.encoding === VTC1_ENC_BC5_RG;
    const metallicRaw = material?.metallicFactor;
    const metallicFactor = Number.isFinite(metallicRaw)
        ? Math.min(1, Math.max(0, metallicRaw as number))
        : (ormFixedMetalness ? 0 : 1);
    const mat: VirtualMeshPbrMaterial = {
        textures: {
            baseColor: createPbrTextureChannel(pick(material?.baseColorTexture), PBR_FALLBACK_COLORS.baseColor, 'PBR_baseColor', options),
            normal: createPbrTextureChannel(pick(material?.normalTexture), PBR_FALLBACK_COLORS.normal, 'PBR_normal', options),
            orm: createPbrTextureChannel(ormDecoded, PBR_FALLBACK_COLORS.orm, 'PBR_orm', options),
            emissive: createPbrTextureChannel(pick(material?.emissiveTexture), PBR_FALLBACK_COLORS.emissive, 'PBR_emissive', options),
        },
        ...(ormFixedMetalness ? { ormFixedMetalness: true } : {}),
        baseColorFactor: material?.baseColorFactor ?? [1, 1, 1, 1],
        metallicFactor,
        roughnessFactor: material?.roughnessFactor ?? 1,
        emissiveStrength: material?.emissiveStrength ?? 0.8,
        normalScale: 1,
        occlusionStrength: 1,
        alphaCutoff: 0,
        doubleSided: material?.doubleSided ?? (((material?.flags ?? 0) & 1) !== 0),
    };

    return mat;
}
