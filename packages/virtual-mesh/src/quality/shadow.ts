/**
 * 方向光阴影贴图相机与偏置（M2 #1061 Phase B，纯函数、可单测）。
 *
 * 为虚拟几何提供最小自阴影（self-shadow）：
 * - 由模型 AABB 与光源方向（表面指向光源，如 `(0,1,0)`）构造正交光源相机；
 * - 输出列主序 4×4 `viewProj`（xy → NDC [-1,1]，z → [0,1]，WebGPU 约定）；
 * - 偏置按**阴影贴图纹素世界尺寸**归一化（`VM_SHADOW_*_TEXELS`），不使用 VM #9 记录的
 *   世界绝对偏移（`N*0.14 + sunDir*0.10`），在 0.1×/1×/10× 与 0.25 m 小物体尺度下保持一致；
 * - 仅作最小统一：虚拟几何写入自有阴影贴图并 PCF 采样；与 feng3d ForwardRenderer
 *   共享阴影图集/cubemap IBL 留后续（见 docs/virtual-mesh-quality.md Phase B 边界）。
 */
import { resolveInstanceTransformVec4, type VmInstanceTransformLike } from './scale-constants';

/** 默认阴影贴图尺寸（2048×2048，depth32float；对齐 VM 单方向光 2048² PCF 口径） */
export const VM_SHADOW_MAP_SIZE = 2048;

/** 低端/回退阴影贴图尺寸（原 Phase B/C 1024²；可通过 `scene.shadowMapSize` 或共享光源尺寸回退） */
export const VM_SHADOW_MAP_SIZE_FALLBACK = 1024;

/** 阴影贴图允许范围（像素；1..4096 内取整，非法值回退默认） */
export const VM_SHADOW_MAP_SIZE_MIN = 256;
export const VM_SHADOW_MAP_SIZE_MAX = 4096;

/** 归一化阴影贴图边长（非法/非有限回退默认 2048；钳制到 [256, 4096]） */
export function resolveShadowMapSize(size: unknown, fallback = VM_SHADOW_MAP_SIZE): number
{
    if (typeof size !== 'number' || !Number.isFinite(size) || size < 1) return fallback;

    return Math.max(VM_SHADOW_MAP_SIZE_MIN, Math.min(VM_SHADOW_MAP_SIZE_MAX, Math.floor(size)));
}

/** 深度比较偏置（单位：阴影贴图纹素） */
export const VM_SHADOW_BIAS_TEXELS = 1.5;

/** 法线方向偏移（单位：阴影贴图纹素；按 (1 - N·L) 放大） */
export const VM_SHADOW_NORMAL_BIAS_TEXELS = 2.5;

/** 阴影贴图正交包围盒额外留边比例（避免边界裁切） */
export const VM_SHADOW_AABB_PADDING = 0.05;

/** 方向光阴影相机构建结果 */
export interface ShadowLightCamera
{
    /** 列主序 4×4 光空间 viewProj（xy ∈ [-1,1]，z ∈ [0,1]） */
    readonly viewProj: Float32Array;
    /** 阴影贴图一个纹素对应的世界尺寸（世界单位/纹素） */
    readonly texelWorldSize: number;
    /** 光源正交深度范围（世界单位） */
    readonly depthRange: number;
    /** 世界空间光源方向（单位向量，表面指向光源） */
    readonly lightDir: readonly [number, number, number];
    /** 光照空间 AABB 中心/半宽高（供调试/测试） */
    readonly center: readonly [number, number, number];
    readonly halfExtent: readonly [number, number];
    /** 深度偏置（NDC 深度单位，= texelWorldSize * VM_SHADOW_BIAS_TEXELS / depthRange） */
    readonly depthBias: number;
    readonly mapSize: number;
}

/**
 * 构建方向光阴影相机（纯函数）。
 *
 * @param aabbMin 世界空间 AABB 最小角
 * @param aabbMax 世界空间 AABB 最大角（无效/退化时按至少 1 单位立方体处理）
 * @param lightDir 世界空间光源方向（从表面指向光源；零向量回退 (0,1,0)）
 * @param mapSize 阴影贴图边长（默认 2048；低端/回退可传 1024）
 */
export function buildDirectionalShadowCamera(
    aabbMin: readonly [number, number, number],
    aabbMax: readonly [number, number, number],
    lightDir: readonly [number, number, number],
    mapSize = VM_SHADOW_MAP_SIZE,
): ShadowLightCamera
{
    const size = Math.max(1, Math.floor(mapSize));
    const min: [number, number, number] = [
        Number.isFinite(aabbMin[0]) ? aabbMin[0] : 0,
        Number.isFinite(aabbMin[1]) ? aabbMin[1] : 0,
        Number.isFinite(aabbMin[2]) ? aabbMin[2] : 0,
    ];
    let max: [number, number, number] = [
        Number.isFinite(aabbMax[0]) ? aabbMax[0] : 1,
        Number.isFinite(aabbMax[1]) ? aabbMax[1] : 1,
        Number.isFinite(aabbMax[2]) ? aabbMax[2] : 1,
    ];

    for (let i = 0; i < 3; i++)
    {
        if (!(max[i] > min[i])) max = [min[0] + 1, min[1] + 1, min[2] + 1];
    }

    // 世界空间光源方向（单位化；零/非法向量回退 +Y）
    let lx = lightDir[0];
    let ly = lightDir[1];
    let lz = lightDir[2];

    if (!(Number.isFinite(lx) && Number.isFinite(ly) && Number.isFinite(lz)))
    {
        lx = 0; ly = 1; lz = 0;
    }
    const lLen = Math.hypot(lx, ly, lz);

    if (!(lLen > 1e-9))
    {
        lx = 0; ly = 1; lz = 0;
    }
    else
    {
        lx /= lLen; ly /= lLen; lz /= lLen;
    }
    const dir: readonly [number, number, number] = [lx, ly, lz];

    // 光线传播方向 = -lightDir；相机沿视线看（forward = -lightDir）
    const fx = -lx;
    const fy = -ly;
    const fz = -lz;
    // 选 up（避免与 forward 平行）
    const upX = Math.abs(fy) > 0.99 ? 0 : 0;
    const upY = Math.abs(fy) > 0.99 ? 0 : 1;
    const upZ = Math.abs(fy) > 0.99 ? 1 : 0;

    // right = normalize(cross(forward, up))
    let rx = fy * upZ - fz * upY;
    let ry = fz * upX - fx * upZ;
    let rz = fx * upY - fy * upX;
    const rLen = Math.hypot(rx, ry, rz) || 1;

    rx /= rLen; ry /= rLen; rz /= rLen;
    // trueUp = cross(right, forward)
    const ux = ry * fz - rz * fy;
    const uy = rz * fx - rx * fz;
    const uz = rx * fy - ry * fx;

    // AABB 8 角点 → 光照空间
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    const cornersX = [min[0], max[0]];
    const cornersY = [min[1], max[1]];
    const cornersZ = [min[2], max[2]];

    for (let ix = 0; ix < 2; ix++)
    {
        for (let iy = 0; iy < 2; iy++)
        {
            for (let iz = 0; iz < 2; iz++)
            {
                const px = cornersX[ix];
                const py = cornersY[iy];
                const pz = cornersZ[iz];
                const ax = px * rx + py * ry + pz * rz;
                const ay = px * ux + py * uy + pz * uz;
                const az = px * fx + py * fy + pz * fz;

                if (ax < minX) minX = ax;
                if (ax > maxX) maxX = ax;
                if (ay < minY) minY = ay;
                if (ay > maxY) maxY = ay;
                if (az < minZ) minZ = az;
                if (az > maxZ) maxZ = az;
            }
        }
    }

    const pad = 1 + VM_SHADOW_AABB_PADDING;
    const halfX = Math.max(1e-3, (maxX - minX) * 0.5 * pad);
    const halfY = Math.max(1e-3, (maxY - minY) * 0.5 * pad);
    const depthRange = Math.max(1e-3, (maxZ - minZ) * pad);
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    const zCenter = (minZ + maxZ) * 0.5;
    const zMin = zCenter - depthRange * 0.5;

    // 行向量（列主序存储：elements[col*4+row]）
    const row0 = [rx / halfX, ry / halfX, rz / halfX, -cx / halfX];
    const row1 = [ux / halfY, uy / halfY, uz / halfY, -cy / halfY];
    const row2 = [fx / depthRange, fy / depthRange, fz / depthRange, -zMin / depthRange];
    const row3 = [0, 0, 0, 1];
    const viewProj = new Float32Array(16);

    for (let col = 0; col < 4; col++)
    {
        viewProj[col * 4 + 0] = row0[col];
        viewProj[col * 4 + 1] = row1[col];
        viewProj[col * 4 + 2] = row2[col];
        viewProj[col * 4 + 3] = row3[col];
    }

    const texelWorldSize = (Math.max(halfX, halfY) * 2) / size;
    const depthBias = (texelWorldSize * VM_SHADOW_BIAS_TEXELS) / depthRange;

    return {
        viewProj,
        texelWorldSize,
        depthRange,
        lightDir: dir,
        center: [cx, cy, zCenter],
        halfExtent: [halfX, halfY],
        depthBias,
        mapSize: size,
    };
}

/**
 * 计算 PCF 深度偏置与法线偏移（与 shader 同一公式；用于单测与文档口径）。
 *
 * @param camera 阴影相机
 * @param ndotl 表面法线与光源方向点积（0..1）
 */
export function computeShadowBias(camera: ShadowLightCamera, ndotl: number): {
    readonly depthBias: number;
    readonly normalBiasWorld: number;
    readonly normalBiasDepth: number;
}
{
    const cos = Math.max(0, Math.min(1, Number.isFinite(ndotl) ? ndotl : 0));
    // 法线偏移世界距离（按 (1 - N·L) 加大，并限制最大 1 纹素附近避免分离）
    const normalBiasWorld = camera.texelWorldSize * VM_SHADOW_NORMAL_BIAS_TEXELS * (1 - cos);
    const normalBiasDepth = (normalBiasWorld * cos) / camera.depthRange;

    return {
        depthBias: camera.depthBias,
        normalBiasWorld,
        normalBiasDepth,
    };
}

/** 阴影贴图运行时统计（与 runtime `VirtualMeshShadowStats` 字段一致） */
export interface ShadowStatsSnapshot
{
    readonly enabled: boolean;
    readonly mapSize: number;
    readonly texelWorldSize: number;
    readonly depthRange: number;
    readonly depthBias: number;
    readonly lightDirection: readonly [number, number, number];
    readonly strength: number;
    /** 阴影来源模式（Phase C）：`self` = 运行时自有阴影贴图；`shared` = 共享主场景阴影图 */
    readonly mode: 'self' | 'shared';
}

/** 阴影通道 uniform 数据（与 `vmShadowUniformsStruct` 对应）+ 统计快照 */
export interface ShadowUniformValues
{
    readonly lightViewProj: Float32Array;
    readonly bucketBase: Uint32Array;
    readonly params: Float32Array;
    /** Phase C：`[1/mapW, 1/mapH, mode(0=self/1=shared), 0]`（PCF 纹素偏移，取代着色器硬编码 1/1024） */
    readonly params2: Float32Array;
    /** #1059 跨变换实例共享：`[tx, ty, tz, scale]`（缺省 `[0, 0, 0, 1]`） */
    readonly instanceTransform: Float32Array;
    readonly stats: ShadowStatsSnapshot;
}

/**
 * 由簇包围球（20×u32/簇，word 0..3 = 球心 xyz + 半径；支持 `transformLoadedVirtualMeshAsset` 后的实例变换）
 * 保守求 AABB（纯函数）；全部退化/非有限时回退给定 AABB（或 1 单位立方体）。
 */
export function computeClusterSphereAabb(
    clusterU32: Uint32Array,
    clusterCount: number,
    modelScale: number,
    fallbackMin: readonly [number, number, number] = [0, 0, 0],
    fallbackMax: readonly [number, number, number] = [1, 1, 1],
): { readonly min: [number, number, number]; readonly max: [number, number, number] }
{
    const count = Math.min(Math.max(0, Math.floor(clusterCount)), Math.floor(clusterU32.length / 20));
    const f32 = new Float32Array(clusterU32.buffer, clusterU32.byteOffset, Math.floor(clusterU32.byteLength / 4));
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;

    for (let c = 0; c < count; c++)
    {
        const f = c * 20;
        const cx = f32[f] * modelScale;
        const cy = f32[f + 1] * modelScale;
        const cz = f32[f + 2] * modelScale;
        const r = Math.abs(f32[f + 3]) * modelScale;

        if (!(Number.isFinite(cx) && Number.isFinite(cy) && Number.isFinite(cz) && Number.isFinite(r))) continue;
        if (cx - r < minX) minX = cx - r;
        if (cy - r < minY) minY = cy - r;
        if (cz - r < minZ) minZ = cz - r;
        if (cx + r > maxX) maxX = cx + r;
        if (cy + r > maxY) maxY = cy + r;
        if (cz + r > maxZ) maxZ = cz + r;
    }
    if (!(minX <= maxX && minY <= maxY && minZ <= maxZ))
    {
        const s = modelScale > 0 ? modelScale : 1;

        return {
            min: [fallbackMin[0] * s, fallbackMin[1] * s, fallbackMin[2] * s],
            max: [fallbackMax[0] * s, fallbackMax[1] * s, fallbackMax[2] * s],
        };
    }

    return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
}

/**
 * 构建阴影通道 uniform 数据与统计（纯函数；runtime 的 computed 与单测共用）。
 */
export function buildShadowUniformValues(input: {
    readonly clusterU32: Uint32Array;
    readonly clusterCount: number;
    readonly modelScale: number;
    readonly lightDirection: readonly [number, number, number];
    readonly shadowStrength: number;
    readonly bucketBase: Uint32Array;
    readonly enabled: boolean;
    readonly fallbackMin?: readonly [number, number, number];
    readonly fallbackMax?: readonly [number, number, number];
    readonly mapSize?: number;
    /** #1059 跨变换实例共享：实例平移+均匀缩放（缺省恒等） */
    readonly instanceTransform?: VmInstanceTransformLike;
}): ShadowUniformValues
{
    const mapSize = input.mapSize ?? VM_SHADOW_MAP_SIZE;
    const bounds = computeClusterSphereAabb(
        input.clusterU32,
        input.clusterCount,
        input.modelScale,
        input.fallbackMin,
        input.fallbackMax,
    );
    const cam = buildDirectionalShadowCamera(bounds.min, bounds.max, input.lightDirection, mapSize);

    return {
        lightViewProj: cam.viewProj,
        bucketBase: input.bucketBase,
        params: new Float32Array([
            cam.depthBias,
            cam.texelWorldSize * VM_SHADOW_NORMAL_BIAS_TEXELS,
            input.shadowStrength,
            input.modelScale,
        ]),
        params2: new Float32Array([1 / mapSize, 1 / mapSize, 0, 0]),
        instanceTransform: new Float32Array(resolveInstanceTransformVec4(input.instanceTransform)),
        stats: {
            enabled: input.enabled,
            mapSize,
            texelWorldSize: cam.texelWorldSize,
            depthRange: cam.depthRange,
            depthBias: cam.depthBias,
            lightDirection: [cam.lightDir[0], cam.lightDir[1], cam.lightDir[2]],
            strength: input.shadowStrength,
            mode: 'self',
        },
    };
}

/**
 * 将世界坐标经光空间 viewProj 变换为阴影贴图坐标（xy 在 [-1,1]，z 在 [0,1]）；
 * 与 shader 中 `lightViewProj * vec4(worldPos, 1)` 完全一致。
 */
export function worldToShadowCoord(
    viewProj: ArrayLike<number>,
    p: readonly [number, number, number],
): readonly [number, number, number, number]
{
    const x = p[0];
    const y = p[1];
    const z = p[2];

    return [
        viewProj[0] * x + viewProj[4] * y + viewProj[8] * z + viewProj[12],
        viewProj[1] * x + viewProj[5] * y + viewProj[9] * z + viewProj[13],
        viewProj[2] * x + viewProj[6] * y + viewProj[10] * z + viewProj[14],
        viewProj[3] * x + viewProj[7] * y + viewProj[11] * z + viewProj[15],
    ];
}
