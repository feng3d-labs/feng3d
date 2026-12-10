import {
    box3FormPositions,
    Box3,
    Line3Like,
    mat4TransformPoint3,
    mat4TransformRay,
    Ray3,
    vec3Dot,
    vec3Length,
    vec3NormalizeThickness,
    vec3Sub,
    Vector2Like,
    Vector3Like,
} from '@feng3d/math';
import { logic as getLogic } from '@feng3d/reactivity';
import type { Skeleton, SkeletonLogic } from '../animators/skeleton/Skeleton';
import type { CameraLogic } from '../cameras/Camera';
import type { Component } from '../component/Component';
import type { Object3D } from '../core/Object3D';
import type { Renderable } from '../core/Renderable';
import type { GeometryLogic } from '../geometry/Geometry';
import { geometryUtils } from '../geometry/GeometryUtils';
import {
    cpuSkinPositions,
    GpuVertexPickHit,
    GpuVertexPickPointStrategy,
    pickBoundsByRay,
    readVertexAttribute,
} from './gpuVertexPicking';

/**
 * GPU 顶点处理对象的拾取（issue #59 **阶段 1**：CPU 侧近似，不做 GPU 回读）。
 *
 * ## 为什么现有的 `Raycaster` 拾取不到
 *
 * 蒙皮 / 粒子这类对象的顶点在**顶点着色器里**才被变换：
 * - 蒙皮网格的 `a_position` 是**绑定姿态**，真正的姿态由 `SkinnedMeshRenderer` 每帧写入的
 *   骨骼矩阵在 GPU 侧加权得到；CPU 侧几何与包围盒都停在绑定姿态。
 * - 粒子系统的四边形是**几何模板**，每个粒子的位置 / 尺寸 / 旋转是实例属性，由着色器
 *   展开；`QuadGeometry` 的包围盒与任何真实粒子都对不上。
 *
 * 所以 `Raycaster` 用 CPU 几何做的三角形求交，要么命中绑定姿态（穿模），要么命中一个
 * 与粒子团无关的四边形（错位）。
 *
 * ## 阶段 1 的做法
 *
 * 按组件 `__type__` 分发到**拾取 provider**，由 provider 在 CPU 侧重建一个足够好的近似：
 * - `SkinnedMeshRenderer`：用 `cpuSkinPositions` 按 `SkeletonLogic.globalMatrices` 重算顶点，
 *   再走几何射线求交（精确到蒙皮后的三角形）；无骨骼 / 无蒙皮权重时回退到绑定姿态或包围盒。
 * - `ParticleSystem`：由 `@feng3d/particlesystem` 注册 provider，按
 *   {@link GpuVertexPickOptions.particleStrategy} 做包围盒或最近粒子中心拾取。
 *
 * 上层扩展包可经 {@link registerGpuVertexPickProvider} 注册自己的 provider——`feng3d` 是地基，
 * 不能反过来 import 上层包。精度限制、方案比较与阶段 2（GPU id buffer / 深度回读）见
 * [docs/GPU_VERTEX_PICKING.md](../../../../docs/GPU_VERTEX_PICKING.md)。
 */

/**
 * 本次命中使用的近似方法。
 *
 * - `cpu-skinning`：CPU 侧按骨骼矩阵重算顶点后做三角形求交（蒙皮对象，最精确）
 * - `bind-pose`：没有骨骼/权重，按**绑定姿态**做三角形求交（静态回退）
 * - `bounds`：只做包围体求交（无索引几何、粒子 `bounds` 策略）
 * - `nearest-particle`：命中最近粒子的中心（粒子 `nearest-center` 策略）
 */
export type GpuVertexPickMethod = 'cpu-skinning' | 'bind-pose' | 'bounds' | 'nearest-particle';

/**
 * 未命中的原因（供调用方区分「没点中」与「这个对象根本没法拾取」）。
 */
export type GpuVertexPickMissReason =
    | 'no-object'
    | 'no-transform'
    | 'unsupported-component'
    | 'no-geometry'
    | 'empty-particles'
    | 'miss';

/**
 * 拾取诊断信息（可选；主要给测试与调试用）。
 */
export interface GpuVertexPickDetail
{
    /** 命中的组件类型（`__type__`）；无组件时为 `null` */
    readonly componentType?: string | null;

    /** 未命中原因；命中时省略 */
    readonly reason?: GpuVertexPickMissReason;

    /** 蒙皮：是否真的执行了 CPU 蒙皮（`false` 表示走了绑定姿态回退） */
    readonly skinned?: boolean;

    /** 蒙皮：参与判定的顶点数 */
    readonly vertexCount?: number;

    /** 蒙皮：命中的三角形下标（`raycast().index / 3`） */
    readonly triangleIndex?: number;

    /** 粒子：被选中的粒子下标（`-1` 表示包围盒策略或未选中具体粒子） */
    readonly particleIndex?: number;

    /** 粒子：实际使用的策略 */
    readonly particleStrategy?: GpuVertexPickPointStrategy;
}

/**
 * 拾取选项。
 */
export interface GpuVertexPickOptions
{
    /**
     * 相机（可选）。
     *
     * 提供时结果里的 `screen` 会由 `camera.project()` 算出；不提供则 `screen` 为 `null`。
     * 相机只影响输出，不参与命中判定——射线仍由调用方给出。
     */
    readonly camera?: CameraLogic | null;

    /**
     * 粒子拾取策略，默认 `nearest-center`。
     *
     * 仅对注册了粒子 provider 的对象生效；两种策略的精度差异见
     * {@link GpuVertexPickPointStrategy} 与文档。
     */
    readonly particleStrategy?: GpuVertexPickPointStrategy;
}

/**
 * 拾取结果。
 *
 * `point` 是**世界坐标**；`screen` 是相机投到 NDC 的坐标（`-1..1`，与
 * `Camera.getRay3D(x, y)` 的入参同一空间，可直接喂回去反查射线）。
 */
export interface GpuVertexPickResult
{
    /** 是否命中 */
    readonly hit: boolean;

    /** 沿射线方向的世界空间距离；未命中为 `Infinity` */
    readonly distance: number;

    /** 世界空间命中点；未命中为 `null` */
    readonly point: Vector3Like | null;

    /** 命中的对象；未命中为 `null` */
    readonly object: Object3D | null;

    /** 命中所用的近似方法；未命中为 `null` */
    readonly method: GpuVertexPickMethod | null;

    /** 屏幕投影（NDC）；未命中或未提供相机时为 `null` */
    readonly screen: Vector2Like | null;

    /** 诊断信息 */
    readonly detail: GpuVertexPickDetail;
}

/**
 * provider 的调用上下文。
 */
export interface GpuVertexPickProviderContext
{
    /** 被拾取的对象（已初始化） */
    readonly object: Object3D;

    /** 命中的组件数据（registry 按它的 `__type__` 找到 provider） */
    readonly component: Component;

    /** 世界空间射线（方向可能不是单位向量，provider 应自行归一化） */
    readonly ray: Line3Like;

    /** 调用方选项 */
    readonly options: GpuVertexPickOptions;
}

/**
 * provider 对一次拾取的贡献。
 *
 * 返回 `hit: false` 时 `detail.reason` 会透传到最终结果的 `detail`——调用方因此能区分
 * 「射线没打中」和「这个对象没有可拾取的几何」。
 */
export interface GpuVertexPickContribution extends GpuVertexPickHit
{
    /** 本次判定使用的近似方法 */
    readonly method: GpuVertexPickMethod;

    /** 诊断信息 */
    readonly detail?: GpuVertexPickDetail;
}

/**
 * 拾取 provider：按组件类型在 CPU 侧重建 GPU 顶点结果并做求交。
 */
export type GpuVertexPickProvider = (context: GpuVertexPickProviderContext) => GpuVertexPickContribution | null;

/**
 * `__type__` → provider 登记表。
 *
 * 缓存 lazy-init（R2，issue #606）：模块级 `new Map()` 会被
 * `scripts/check-module-side-effects.mjs --strict` 判为 import 期副作用。
 */
let _gpuVertexPickProviders: Map<string, GpuVertexPickProvider> | null = null;

/** 取登记表（首次使用时创建） */
function getGpuVertexPickProviders(): Map<string, GpuVertexPickProvider>
{
    if (!_gpuVertexPickProviders) _gpuVertexPickProviders = new Map();

    return _gpuVertexPickProviders;
}

/**
 * 登记一个拾取 provider。
 *
 * 与 `registerLogic` / `registerComponentType` 同一模式：上层包在模块顶层登记自己的类型，
 * 地基包（`feng3d`）不必知道上层包的存在。
 *
 * @param typeName 组件类型名（`__type__` 字面量）
 * @param provider 拾取实现
 */
export function registerGpuVertexPickProvider(typeName: string, provider: GpuVertexPickProvider): void
{
    getGpuVertexPickProviders().set(typeName, provider);
}

/**
 * 取消登记（主要供测试清理）。
 *
 * @param typeName 组件类型名（`__type__` 字面量）
 */
export function unregisterGpuVertexPickProvider(typeName: string): void
{
    getGpuVertexPickProviders().delete(typeName);
}

/**
 * 查询某个组件类型登记的 provider。
 *
 * @param typeName 组件类型名（`__type__` 字面量）
 * @returns provider；未登记时为 `null`
 */
export function getGpuVertexPickProvider(typeName: string): GpuVertexPickProvider | null
{
    return getGpuVertexPickProviders().get(typeName) ?? null;
}

/**
 * 拾取一个「顶点在 GPU 侧处理」的对象（issue #59 阶段 1 API）。
 *
 * 遍历对象的组件，按 `__type__` 找到登记的 provider；同一对象有多个可拾取组件时，
 * **第一个命中的生效**。没有任何 provider 时返回未命中（`reason: 'unsupported-component'`）。
 *
 * @param ray 世界空间射线（方向不必是单位向量）
 * @param object 被拾取的对象；`null` / `undefined` 直接返回未命中
 * @param options 选项（相机 / 粒子策略）
 * @returns 命中对象、沿射线距离、世界坐标点、屏幕 NDC 与诊断信息
 *
 * @example
 * ```ts
 * const hit = pickGpuVertexObject(camera.getRay3D(0.1, -0.2), skinnedObject, { camera });
 * if (hit.hit) console.log(hit.object, hit.point, hit.screen);
 * ```
 */
export function pickGpuVertexObject(
    ray: Line3Like,
    object: Object3D | null | undefined,
    options: GpuVertexPickOptions = {},
): GpuVertexPickResult
{
    if (!object)
    {
        return createMiss('no-object', null);
    }

    const components = object.components ?? [];
    let lastContribution: GpuVertexPickContribution | null = null;
    let lastComponentType: string | null = null;

    for (const component of components)
    {
        const typeName = (component as { __type__?: unknown }).__type__;
        if (typeof typeName !== 'string') continue;

        const provider = getGpuVertexPickProvider(typeName);
        if (!provider) continue;

        const contribution = provider({
            object,
            component: component as Component,
            ray,
            options,
        });

        if (!contribution) continue;

        if (contribution.hit)
        {
            const point = contribution.point ? { ...contribution.point } : null;

            return {
                hit: true,
                distance: contribution.distance,
                point,
                object,
                method: contribution.method,
                screen: projectToScreen(options.camera, point),
                detail: { ...contribution.detail, componentType: typeName },
            };
        }

        lastContribution = contribution;
        lastComponentType = typeName;
    }

    if (lastContribution)
    {
        return createMiss(lastContribution.detail?.reason ?? 'miss', lastComponentType, lastContribution.detail);
    }

    return createMiss('unsupported-component', null);
}

/**
 * 拼接一个未命中结果。
 */
function createMiss(
    reason: GpuVertexPickMissReason,
    componentType: string | null,
    detail: GpuVertexPickDetail = {},
): GpuVertexPickResult
{
    return {
        hit: false,
        distance: Infinity,
        point: null,
        object: null,
        method: null,
        screen: null,
        detail: { ...detail, componentType, reason },
    };
}

/**
 * 用相机把世界点投到 NDC；没有相机或投影结果非有限值时返回 `null`。
 */
function projectToScreen(camera: CameraLogic | null | undefined, point: Vector3Like | null): Vector2Like | null
{
    if (!camera || !point) return null;

    const ndc = camera.project(point);

    if (!Number.isFinite(ndc.x) || !Number.isFinite(ndc.y)) return null;

    return { x: ndc.x, y: ndc.y };
}

/**
 * 世界空间射线起点到命中点、沿射线方向的距离。
 *
 * 用「位移在射线方向上的投影」而不是直线距离：调用方给的方向可能不是单位向量
 * （例如经对象变换后的射线），投影才是与 `Distance` 语义一致的读数。
 */
function distanceAlongRay(ray: Line3Like, point: Vector3Like): number
{
    const directionLength = vec3Length(ray.direction);
    const offset = vec3Sub(point, ray.origin);

    if (!Number.isFinite(directionLength) || directionLength === 0)
    {
        return vec3Length(offset);
    }

    return vec3Dot(offset, ray.direction) / directionLength;
}

/**
 * 构造一个蒙皮 provider 的未命中贡献（保留方法名，便于调用方区分回退路径）。
 */
function skinnedMiss(
    reason: GpuVertexPickMissReason,
    method: GpuVertexPickMethod,
    detail: GpuVertexPickDetail = {},
): GpuVertexPickContribution
{
    return {
        hit: false,
        distance: Infinity,
        point: null,
        method,
        detail: { ...detail, reason },
    };
}

/**
 * `SkinnedMeshRenderer` 的拾取 provider（阶段 1：CPU 蒙皮）。
 *
 * 决策顺序：
 * 1. 有几何 + 有骨骼矩阵 + 有蒙皮权重 → CPU 蒙皮后三角形求交（`cpu-skinning`）；
 * 2. 无骨骼 / 无权重但有索引 → 绑定姿态三角形求交（`bind-pose`，静态网格的回退）；
 * 3. 无索引（点云等）→ 包围体求交（`bounds`）。
 *
 * 先做一次顶点包围盒预筛，射线没进包围盒就不必遍历三角形。
 *
 * @param context provider 上下文
 */
export const skinnedMeshPickProvider: GpuVertexPickProvider = (context) =>
{
    const renderable = context.component as Renderable;
    const geometry = renderable.geometry;

    if (!geometry)
    {
        return skinnedMiss('no-geometry', 'cpu-skinning');
    }

    const geometryLogic = getLogic(geometry) as GeometryLogic | null;
    const vertices = geometryLogic?.vertices;
    const positions = vertices?.a_position?.data;
    const vertexCount = positions ? Math.floor(positions.length / 3) : 0;

    if (!geometryLogic || !vertices || !positions || vertexCount === 0)
    {
        return skinnedMiss('no-geometry', 'cpu-skinning');
    }

    const objectLogic = getLogic(context.object);
    if (!objectLogic)
    {
        return skinnedMiss('no-transform', 'cpu-skinning');
    }

    const skeleton = objectLogic.getComponentInParent<Skeleton>('Skeleton');
    const skeletonLogic = skeleton ? getLogic(skeleton) as SkeletonLogic | null : null;
    const matrices = skeletonLogic?.globalMatrices ?? [];
    const hasSkinWeights = !!(vertices.a_skinWeights || vertices.a_skinWeights1);
    const useSkinning = matrices.length > 0 && hasSkinWeights;

    // 蒙皮属性在引擎里是**交错**的（共享 data + 字节 offset/stride），先解交错再算
    const skinIndices = readVertexAttribute(vertices.a_skinIndices, 4, vertexCount);
    const skinWeights = readVertexAttribute(vertices.a_skinWeights, 4, vertexCount);
    const skinIndices1 = readVertexAttribute(vertices.a_skinIndices1, 4, vertexCount);
    const skinWeights1 = readVertexAttribute(vertices.a_skinWeights1, 4, vertexCount);

    const localPositions = useSkinning
        ? cpuSkinPositions(positions, skinIndices, skinWeights, skinIndices1, skinWeights1, matrices) as unknown as number[]
        : positions as unknown as number[];

    const indices = geometryLogic.vertexIndices;
    const method: GpuVertexPickMethod = useSkinning
        ? 'cpu-skinning'
        : (indices.length > 0 ? 'bind-pose' : 'bounds');

    // 世界射线 → 局部空间射线；归一化方向（slab 判据按方向长度计距离，非单位向量会放大 t）
    const localRay: Ray3 = { __type__: 'Line3', origin: { x: 0, y: 0, z: 0 }, direction: { x: 0, y: 0, z: 1 } };
    mat4TransformRay(objectLogic.world2local, context.ray, localRay);
    vec3NormalizeThickness(localRay.direction, 1, localRay.direction);

    const localBounds: Box3 = { __type__: 'Box3', ...box3FormPositions(localPositions) };
    const boundsHit = pickBoundsByRay(localRay, localBounds);
    const detail: GpuVertexPickDetail = { skinned: useSkinning, vertexCount };

    if (!boundsHit.hit)
    {
        return skinnedMiss('miss', method, detail);
    }

    // 无索引几何只能停在包围体层面（点云类）
    if (indices.length === 0)
    {
        const localPoint = boundsHit.point!;
        const point = mat4TransformPoint3(objectLogic.local2world, localPoint);

        return {
            hit: true,
            distance: distanceAlongRay(context.ray, point),
            point,
            method,
            detail,
        };
    }

    const uvs = vertices.a_uv?.data as unknown as number[] | undefined;
    const triangleHit = geometryUtils.raycast(
        localRay,
        indices,
        localPositions,
        uvs ?? [],
        Number.MAX_VALUE,
    );

    if (!triangleHit)
    {
        return skinnedMiss('miss', method, detail);
    }

    const point = mat4TransformPoint3(objectLogic.local2world, triangleHit.localPosition);

    return {
        hit: true,
        distance: distanceAlongRay(context.ray, point),
        point,
        method,
        detail: {
            ...detail,
            triangleIndex: Math.floor(triangleHit.index / 3),
        },
    };
};

// 引擎内置的蒙皮 provider：与 registerLogic / registerComponentType 同一注册模式。
registerGpuVertexPickProvider('SkinnedMeshRenderer', skinnedMeshPickProvider);
