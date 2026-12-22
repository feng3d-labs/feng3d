/**
 * 与主场景/ForwardRenderer 统一阴影图集的最小共享 API（M2 #1061 Phase C）。
 *
 * 目标：让虚拟几何既能**接收**主场景方向光阴影图（feng3d `DirectionalLight.shadowDepthTexture` /
 * `shadowViewProjection`，`ShadowRenderer` 每帧写入），也能在显式开启 `writeIntoSharedMap` 时
 * 把虚拟几何的深度**写入同一张共享阴影图**（`depthLoadOp:'load'`），从而与静态网格共用一张阴影图，
 * 而不是两个互不可见的 2048²（可回退 1024²）阴影贴图。
 *
 * 边界：
 * - 共享阴影图由外部渲染器（feng3d `ShadowRenderer`）拥有与清理；本运行时只按需 load/store 追加写入，
 *   不创建、不销毁该纹理；
 * - 外部光源 viewProj 为世界空间列主序 4×4；虚拟几何顶点为「模型局部 × modelScale」，示例中两者同为
 *   世界空间；组件带世界变换时可由调用方把 `viewProj * componentWorld` 预乘后传入；
 * - 深度偏置/法线偏移仍按纹素归一化（`depthBias` 可由外部传入；缺省使用 NDC 深度偏置常数），
 *   不引入 VM #9 记录的世界绝对偏移。
 */
import type { Texture } from '@feng3d/webgpu';
import { VM_SHADOW_MAP_SIZE, type ShadowStatsSnapshot } from './shadow';
import { resolveInstanceTransformVec4, type VmInstanceTransformLike } from './scale-constants';

/** 共享阴影缺省 NDC 深度偏置（外部深度图纹素信息不可得时的保守值） */
export const VM_SHARED_SHADOW_DEPTH_BIAS = 0.0015;

/** 共享阴影缺省法线方向世界偏移（世界单位；0 = 不额外偏移，由外部深度图偏置承担） */
export const VM_SHARED_SHADOW_NORMAL_BIAS_WORLD = 0;

/** 阴影矩阵输入：列主序 4×4 数组、`{ elements }`（feng3d `Matrix4x4` 形状）或返回它们 getter 函数 */
export type VirtualMeshShadowViewProj =
    | ArrayLike<number>
    | { readonly elements: ArrayLike<number> }
    | (() => ArrayLike<number> | { readonly elements: ArrayLike<number> });

/** 阴影图尺寸输入：边长、`[w,h]` 或 `{x,y}`（feng3d `Vector2` 形状） */
export type VirtualMeshShadowMapSizeInput =
    | number
    | readonly [number, number]
    | { readonly x: number; readonly y: number };

/**
 * 与主场景共享的阴影源（外部方向光阴影图）。
 *
 * 作为 `createVirtualMeshRuntime({ sharedShadowSource })` 或 `runtime.setSharedShadowSource()` 传入；
 * 提供后运行时不再渲染自有 `VirtualMeshShadowMap`（除非 `writeIntoSharedMap` 为 true 时改为向共享图追加深度），
 * PBR 片元使用外部 `viewProj` + `mapSize` 采样该共享图。
 */
export interface VirtualMeshSharedShadowSource
{
    /** 外部阴影深度纹理数据对象（如 feng3d `DirectionalLight.shadowDepthTexture`，depth24plus） */
    readonly texture: Texture;
    /** 外部方向光阴影 viewProj（列主序 4×4，世界空间；与外部阴影图匹配） */
    readonly viewProj: VirtualMeshShadowViewProj;
    /** 外部阴影图尺寸（像素；用于 3×3 PCF 纹素偏移） */
    readonly mapSize: VirtualMeshShadowMapSizeInput;
    /** 可覆盖 NDC 深度偏置（缺省 `VM_SHARED_SHADOW_DEPTH_BIAS`） */
    readonly depthBias?: number;
    /** 可覆盖法线方向世界偏移（缺省 `VM_SHARED_SHADOW_NORMAL_BIAS_WORLD`） */
    readonly normalBiasWorld?: number;
    /** 阴影强度 0..1（缺省取运行时 lighting.shadowStrength） */
    readonly strength?: number;
    /**
     * 是否把虚拟几何深度追加写入该共享阴影图（`depthLoadOp:'load'`）。
     * false（缺省）= 只接收外部阴影（不写共享图、不销毁共享图）；true = 接收 + 投射到同一张图。
     */
    readonly writeIntoSharedMap?: boolean;
}

/** 可提取阴影源的光源形状（feng3d `DirectionalLightLogic` / `DirectionalLight` 均满足） */
export interface ShadowCapableLight
{
    readonly shadowDepthTexture?: Texture | null;
    readonly shadowViewProjection?: ArrayLike<number> | { readonly elements: ArrayLike<number> } | null;
    readonly shadowMapSize?: { readonly x?: number; readonly y?: number } | null;
}

/** 解析、校验后的共享阴影源（纯数据；运行期用于 uniform/pass 构建） */
export interface ResolvedSharedShadowSource
{
    readonly texture: Texture;
    readonly viewProj: Float32Array;
    readonly mapSizeX: number;
    readonly mapSizeY: number;
    readonly depthBias: number;
    readonly normalBiasWorld: number;
    readonly strength: number;
    readonly writeIntoSharedMap: boolean;
}

/** 取阴影矩阵元素（支持列主序数组与 `{elements}`；非法/长度不足返回 null） */
export function extractShadowViewProj(viewProj: VirtualMeshShadowViewProj | null | undefined): Float32Array | null
{
    if (!viewProj) return null;
    let resolved: ArrayLike<number> | { readonly elements: ArrayLike<number> };

    try
    {
        resolved = typeof viewProj === 'function' ? viewProj() : viewProj;
    }
    catch
    {
        return null;
    }
    if (!resolved) return null;
    const raw = (resolved as { readonly elements?: ArrayLike<number> }).elements ?? resolved;
    const length = typeof (raw as ArrayLike<number>).length === 'number' ? (raw as ArrayLike<number>).length : 0;

    if (length < 16) return null;
    const out = new Float32Array(16);
    let anyFinite = false;

    for (let i = 0; i < 16; i++)
    {
        const v = Number((raw as ArrayLike<number>)[i]);

        if (!Number.isFinite(v)) return null;
        out[i] = v;
        if (v !== 0) anyFinite = true;
    }

    return anyFinite ? out : null;
}

/** 归一化阴影图尺寸（支持数字 / [w,h] / {x,y}；非法回退 `VM_SHADOW_MAP_SIZE`，默认 2048×2048） */
export function normalizeShadowMapSize(
    size: VirtualMeshShadowMapSizeInput | null | undefined,
    fallback = VM_SHADOW_MAP_SIZE,
): readonly [number, number]
{
    let w = fallback;
    let h = fallback;

    if (typeof size === 'number')
    {
        w = size;
        h = size;
    }
    else if (Array.isArray(size))
    {
        w = Number(size[0]);
        h = Number(size[1] ?? size[0]);
    }
    else if (size && typeof size === 'object')
    {
        const s = size as { readonly x?: number; readonly y?: number };

        w = Number(s.x ?? s.y ?? fallback);
        h = Number(s.y ?? s.x ?? fallback);
    }

    return [
        Number.isFinite(w) && w >= 1 ? Math.max(1, Math.floor(w)) : fallback,
        Number.isFinite(h) && h >= 1 ? Math.max(1, Math.floor(h)) : fallback,
    ];
}

/** 解析共享阴影源（缺失纹理/viewProj 返回 null，不抛错） */
export function resolveSharedShadowSource(
    source: VirtualMeshSharedShadowSource | null | undefined,
    options: { readonly fallbackStrength?: number } = {},
): ResolvedSharedShadowSource | null
{
    if (!source || !source.texture) return null;
    const viewProj = extractShadowViewProj(source.viewProj);

    if (!viewProj) return null;
    const [mapSizeX, mapSizeY] = normalizeShadowMapSize(source.mapSize);
    const strength = Number.isFinite(source.strength)
        ? Math.max(0, Math.min(1, source.strength as number))
        : Math.max(0, Math.min(1, options.fallbackStrength ?? 1));
    const depthBias = Number.isFinite(source.depthBias)
        ? Math.max(0, source.depthBias as number)
        : VM_SHARED_SHADOW_DEPTH_BIAS;
    const normalBiasWorld = Number.isFinite(source.normalBiasWorld)
        ? Math.max(0, source.normalBiasWorld as number)
        : VM_SHARED_SHADOW_NORMAL_BIAS_WORLD;

    return {
        texture: source.texture,
        viewProj,
        mapSizeX,
        mapSizeY,
        depthBias,
        normalBiasWorld,
        strength,
        writeIntoSharedMap: source.writeIntoSharedMap === true,
    };
}

/**
 * 从 feng3d 方向光（Logic 或数据对象）提取共享阴影源。
 *
 * @param light 满足 {@link ShadowCapableLight} 的光源（如 `logicOrThrow(directionalLight)`）
 * @param options 可选覆盖（强度/深度偏置/法线偏移/是否把虚拟几何写入共享图）
 * @returns 阴影源；光源无阴影深度纹理或无 viewProj 时返回 null
 */
export function createSharedShadowSourceFromLight(
    light: ShadowCapableLight | null | undefined,
    options: {
        readonly strength?: number;
        readonly depthBias?: number;
        readonly normalBiasWorld?: number;
        readonly writeIntoSharedMap?: boolean;
        /** 可选动态 viewProj 提供者（光源方向/包围盒变化时实时读取，避免持有旧 Matrix4x4 引用） */
        readonly viewProj?: VirtualMeshShadowViewProj;
    } = {},
): VirtualMeshSharedShadowSource | null
{
    if (!light || !light.shadowDepthTexture || (!light.shadowViewProjection && !options.viewProj)) return null;
    const size = light.shadowMapSize ?? { x: VM_SHADOW_MAP_SIZE, y: VM_SHADOW_MAP_SIZE };

    return {
        texture: light.shadowDepthTexture,
        viewProj: options.viewProj ?? light.shadowViewProjection as VirtualMeshShadowViewProj,
        mapSize: [size.x ?? VM_SHADOW_MAP_SIZE, size.y ?? VM_SHADOW_MAP_SIZE],
        ...(options.strength !== undefined ? { strength: options.strength } : {}),
        ...(options.depthBias !== undefined ? { depthBias: options.depthBias } : {}),
        ...(options.normalBiasWorld !== undefined ? { normalBiasWorld: options.normalBiasWorld } : {}),
        ...(options.writeIntoSharedMap !== undefined ? { writeIntoSharedMap: options.writeIntoSharedMap } : {}),
    };
}

/** 共享阴影 uniform 数据（与 `vmShadowUniformsStruct` 对应）+ 统计快照 */
export interface SharedShadowUniformValues
{
    readonly lightViewProj: Float32Array;
    readonly bucketBase: Uint32Array;
    readonly params: Float32Array;
    readonly params2: Float32Array;
    /** #1059 跨变换实例共享：`[tx, ty, tz, scale]`（缺省 `[0, 0, 0, 1]`） */
    readonly instanceTransform: Float32Array;
    readonly stats: ShadowStatsSnapshot;
}

/** 构建共享阴影 uniform（纯函数；`params2 = [1/mapW, 1/mapH, 1(shared), 0]`） */
export function buildSharedShadowUniformValues(input: {
    readonly source: ResolvedSharedShadowSource;
    readonly bucketBase: Uint32Array;
    readonly modelScale: number;
    readonly enabled: boolean;
    /** #1059 跨变换实例共享：实例平移+均匀缩放（缺省恒等） */
    readonly instanceTransform?: VmInstanceTransformLike;
}): SharedShadowUniformValues
{
    const { source } = input;

    return {
        lightViewProj: new Float32Array(source.viewProj),
        bucketBase: input.bucketBase,
        params: new Float32Array([
            source.depthBias,
            source.normalBiasWorld,
            source.strength,
            input.modelScale,
        ]),
        params2: new Float32Array([1 / source.mapSizeX, 1 / source.mapSizeY, 1, 0]),
        instanceTransform: new Float32Array(resolveInstanceTransformVec4(input.instanceTransform)),
        stats: {
            enabled: input.enabled,
            mapSize: Math.max(source.mapSizeX, source.mapSizeY),
            texelWorldSize: 0,
            depthRange: 0,
            depthBias: source.depthBias,
            lightDirection: [0, 1, 0],
            strength: source.strength,
            mode: 'shared',
        },
    };
}
