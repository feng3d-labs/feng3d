/**
 * 编辑器主视口虚拟几何与场景光照/阴影/纹理的统一（M2 #1062 Phase C）。
 *
 * - 从游戏场景读取方向光（`DirectionalLight`）与环境色（`Scene.ambientColor`），把世界空间
 *   「表面指向光源」方向变换到组件局部空间（主视口使用等价相机，虚拟几何顶点在组件局部空间），
 *   映射为 `VirtualMeshLighting` 供 `#1061 Phase B` 的 PBR/阴影/后处理管线使用；
 * - 场景方向光启用阴影（`shadowType !== No_Shadows`）时开启虚拟几何阴影接收；
 * - 默认 PBR 材质（1×1 纯色贴图回退）按需创建一次并在所有虚拟几何组件间共享：同一份 `Texture`
 *   数据对象经 `@feng3d/webgpu` 缓存复用 GPU 纹理（纹理缓存）。
 */
import {
    logicOrThrow,
    mat4GetRotation,
    mat4Identity,
    mat4Invert,
    mat4SetRotation,
    mat4TransformVector3,
    ShadowType,
    type DirectionalLight,
    type Object3D,
    type Scene,
} from 'feng3d';
import {
    createSolidPbrTextureData,
    PBR_FALLBACK_COLORS,
    type VirtualMeshLighting,
    type VirtualMeshPbrMaterial,
} from '@feng3d/virtual-mesh';

/** 场景光照快照（世界空间，供主视口/面板/测试读取） */
export interface VirtualMeshSceneLightSnapshot
{
    /** 场景是否找到启用的方向光 */
    readonly hasDirectionalLight: boolean;
    /** 方向光颜色（线性 0..1） */
    readonly lightColor: readonly [number, number, number];
    /** 方向光强度 */
    readonly lightIntensity: number;
    /** 世界空间光照方向（表面指向光源，单位向量） */
    readonly lightDirectionWorld: readonly [number, number, number];
    /** 场景环境色（线性 0..1） */
    readonly ambientColor: readonly [number, number, number];
    /** 方向光是否接收阴影（shadowType !== No_Shadows） */
    readonly shadowsEnabled: boolean;
}

const DEFAULT_LIGHT_COLOR: readonly [number, number, number] = [1, 1, 1];
const DEFAULT_LIGHT_DIRECTION_WORLD: readonly [number, number, number] = [0, 1, 0];

function normalize3(v: readonly [number, number, number], fallback: readonly [number, number, number]): [number, number, number]
{
    const len = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);

    if (!Number.isFinite(len) || len < 1e-8) return [fallback[0], fallback[1], fallback[2]];

    return [v[0] / len, v[1] / len, v[2] / len];
}

/** 从场景树收集启用的方向光（组件 enabled 且宿主 activeSelf） */
function collectActiveDirectionalLights(scene: Scene | null): DirectionalLight[]
{
    if (!scene) return [];
    let root: Object3D | null;

    try
    {
        root = (logicOrThrow(scene).entity as Object3D | null) ?? null;
    }
    catch
    {
        return [];
    }
    if (!root) return [];
    let lights: DirectionalLight[];

    try
    {
        lights = logicOrThrow(root).getComponentsInChildren<DirectionalLight>('DirectionalLight', true);
    }
    catch
    {
        return [];
    }

    return lights.filter((light) =>
    {
        if (light.enabled === false) return false;
        try
        {
            const entity = logicOrThrow(light).entity as Object3D | null;

            return Boolean(entity && logicOrThrow(entity).activeSelf);
        }
        catch
        {
            return false;
        }
    });
}

/**
 * 读取场景光照快照（世界空间）。
 *
 * - 取第一个启用的方向光；其逻辑 `direction` 为**光线传播方向**（本地 -Z），
 *   这里取反得到「表面指向光源」方向（与 `VirtualMeshLighting.lightDirection` 约定一致）；
 * - 场景环境色取 `Scene.ambientColor`（缺省白，与 ForwardRenderer 兜底一致）；
 * - 阴影开启判据：方向光 `shadowType` 非 `No_Shadows`（缺省无阴影）。
 *
 * @param scene 游戏场景（null 回退默认光照）
 */
export function extractVirtualMeshSceneLighting(scene: Scene | null): VirtualMeshSceneLightSnapshot
{
    const lights = collectActiveDirectionalLights(scene);
    const light = lights[0] ?? null;
    let lightDirectionWorld: readonly [number, number, number] = DEFAULT_LIGHT_DIRECTION_WORLD;

    if (light)
    {
        try
        {
            const emission = logicOrThrow(light).direction;
            const toLight: [number, number, number] = [-emission.x, -emission.y, -emission.z];

            lightDirectionWorld = normalize3(toLight, DEFAULT_LIGHT_DIRECTION_WORLD);
        }
        catch
        {
            lightDirectionWorld = DEFAULT_LIGHT_DIRECTION_WORLD;
        }
    }

    const color = light?.color as { r?: number; g?: number; b?: number } | undefined;
    const lightColor: [number, number, number] = light
        ? [color?.r ?? DEFAULT_LIGHT_COLOR[0], color?.g ?? DEFAULT_LIGHT_COLOR[1], color?.b ?? DEFAULT_LIGHT_COLOR[2]]
        : [DEFAULT_LIGHT_COLOR[0], DEFAULT_LIGHT_COLOR[1], DEFAULT_LIGHT_COLOR[2]];
    const ambient = scene?.ambientColor as { r?: number; g?: number; b?: number } | undefined;
    const ambientColor: [number, number, number] = [
        ambient?.r ?? 1,
        ambient?.g ?? 1,
        ambient?.b ?? 1,
    ];
    const shadowType = light?.shadowType;

    return {
        hasDirectionalLight: Boolean(light),
        lightColor,
        lightIntensity: light?.intensity ?? 1,
        lightDirectionWorld,
        ambientColor,
        shadowsEnabled: Boolean(light && shadowType !== undefined && shadowType !== ShadowType.No_Shadows),
    };
}

/**
 * 把世界空间光照方向变换到组件局部空间（组件世界旋转的逆转置；无缩放时等于逆旋转）。
 *
 * @param worldDirection 世界空间方向（表面指向光源）
 * @param componentWorld 组件世界矩阵（列主序）
 */
export function transformLightDirectionToLocal(
    worldDirection: readonly [number, number, number],
    componentWorld: { readonly elements: ArrayLike<number> },
): readonly [number, number, number]
{
    try
    {
        const rotation = mat4GetRotation(componentWorld);
        const invRotation = mat4Invert(mat4SetRotation(mat4Identity(), rotation));
        const local = mat4TransformVector3(invRotation, {
            x: worldDirection[0],
            y: worldDirection[1],
            z: worldDirection[2],
        });

        return normalize3([local.x, local.y, local.z], DEFAULT_LIGHT_DIRECTION_WORLD);
    }
    catch
    {
        return [worldDirection[0], worldDirection[1], worldDirection[2]];
    }
}

/** 解析后的组件局部空间光照（含稳定性键，用于判断是否需要调用 runtime.setLighting） */
export interface ResolvedEditorVirtualMeshLighting
{
    readonly lighting: VirtualMeshLighting;
    readonly key: string;
    readonly shadowsEnabled: boolean;
}

/**
 * 解析组件局部空间光照配置。
 *
 * @param snapshot 场景光照快照
 * @param componentWorld 组件世界矩阵
 */
export function resolveEditorVirtualMeshLighting(
    snapshot: VirtualMeshSceneLightSnapshot,
    componentWorld: { readonly elements: ArrayLike<number> },
): ResolvedEditorVirtualMeshLighting
{
    const localDir = transformLightDirectionToLocal(snapshot.lightDirectionWorld, componentWorld);
    const ambient = snapshot.ambientColor;
    const lighting: VirtualMeshLighting = {
        lightDirection: localDir,
        lightColor: snapshot.lightColor,
        lightIntensity: snapshot.lightIntensity,
        ambientSkyColor: [ambient[0], ambient[1], ambient[2]],
        ambientSkyIntensity: 1,
        ambientGroundColor: [ambient[0] * 0.35, ambient[1] * 0.35, ambient[2] * 0.35],
        ambientGroundIntensity: 1,
        exposure: 1,
        toneMap: 'aces',
        shadowStrength: 1,
    };
    const key = JSON.stringify([
        localDir.map((v) => Math.round(v * 1000) / 1000),
        snapshot.lightColor.map((v) => Math.round(v * 1000) / 1000),
        Math.round(snapshot.lightIntensity * 1000) / 1000,
        ambient.map((v) => Math.round(v * 1000) / 1000),
        snapshot.shadowsEnabled ? 1 : 0,
    ]);

    return { lighting, key, shadowsEnabled: snapshot.shadowsEnabled };
}

let defaultEditorMaterial: VirtualMeshPbrMaterial | null = null;

/**
 * 编辑器主视口默认 PBR 材质（1×1 纯色贴图回退；全部虚拟几何组件共享同一份数据对象/GPU 纹理）。
 *
 * 4 通道贴图数据对象 lazy 创建一次：baseColor 白（由 baseColorFactor 着色）、normal 平面、
 * orm（AO=1 / roughness≈0.7 / metallic=0）、emissive 黑。
 */
export function getDefaultEditorVirtualMeshMaterial(): VirtualMeshPbrMaterial
{
    if (!defaultEditorMaterial)
    {
        defaultEditorMaterial = {
            textures: {
                baseColor: createSolidPbrTextureData(255, 255, 255, 255, 'VMEditorDefaultBaseColor'),
                normal: createSolidPbrTextureData(PBR_FALLBACK_COLORS.normal[0], PBR_FALLBACK_COLORS.normal[1], PBR_FALLBACK_COLORS.normal[2], 255, 'VMEditorDefaultNormal'),
                orm: createSolidPbrTextureData(PBR_FALLBACK_COLORS.orm[0], PBR_FALLBACK_COLORS.orm[1], PBR_FALLBACK_COLORS.orm[2], 255, 'VMEditorDefaultOrm'),
                emissive: createSolidPbrTextureData(0, 0, 0, 255, 'VMEditorDefaultEmissive'),
            },
            baseColorFactor: [0.72, 0.78, 0.86, 1],
            metallicFactor: 0,
            roughnessFactor: 0.85,
            emissiveStrength: 0,
            normalScale: 1,
            occlusionStrength: 1,
            alphaCutoff: 0,
            doubleSided: false,
        };
    }

    return defaultEditorMaterial;
}

/** 默认材质共享纹理数（4 通道；面板/快照统计用） */
export function getDefaultEditorVirtualMeshTextureCount(): number
{
    return 4;
}
