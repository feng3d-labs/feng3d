import { registerViewObjectContributor } from './ViewSequence';
import { mat4Identity, Matrix4x4, Vector3, Vector3Like } from '@feng3d/math';
import { computed, Computed, logicOrThrow, reactive, ref, toRaw, UnReadonly } from '@feng3d/reactivity';
import {
    BindingResources,
    Buffer,
    BufferBinding,
    destroyGpuResourcesOf,
    IDraw,
    RenderObject,
    RenderPipeline,
    Sampler,
    Texture,
} from '@feng3d/webgpu';
import type { Camera } from '../../cameras/Camera';
import type { Color4 } from '../../core/Color4';
import {
    batchRenderData,
    collectRenderData,
    createSameMaterialGeometryInstanceMergePlugin,
    flattenRenderBatchNode,
    isRenderMaterialParameterCompatible,
    isRenderData,
    renderBatchGroupSortPlugin,
} from '../batch/RenderBatch';
import type {
    RenderBatchNode,
    RenderDataKey,
    RenderDataSource,
    RenderMaterialParameters,
} from '../batch/RenderBatch';
import {
    createForwardBatchPipeline,
    findForwardBatchBindingSlot,
    FORWARD_BATCH_TRANSFORM_BINDING,
    FORWARD_BATCH_TRANSFORM_STRIDE,
    getForwardBatchBufferCapacity,
    writeForwardBatchTransforms,
} from '../batch/ForwardBatch';
import type { ForwardBatchTransform } from '../batch/ForwardBatch';

// ---- BindingResources 类型扩展（ForwardRenderer 写入的 uniform bindings） ----

declare module '@feng3d/webgpu'
{
    interface BindingResources
    {
        lights?: BufferBinding<LightsUniform>;
        shadowData?: BufferBinding<ShadowDataUniform>;
    }
}
import type { Scene } from '../../scene/Scene';
import type { Renderable } from '../../core/Renderable';
import type { Object3DLogic, TransformUniforms } from '../../core/Object3D';
import { ShadowType } from '../../light/shadow/ShadowType';
import {
    getEyeRelativeOrigin,
    makeEyeRelativeCameraUniforms,
    makeEyeRelativeLights,
    makeEyeRelativeShadowData,
    makeEyeRelativeTransformUniforms,
} from '../eyeRelativeRender';

/** 点光源最大数量（与 WGSL array<PointLightData, 8> 一致） */
const MAX_POINT_LIGHTS = 8;

/** 阴影比较采样器（compare='less'，全场景共享，配置无状态） */
const SHADOW_MAP_COMPARISON_SAMPLER: Sampler = { compare: 'less' };

/**
 * ForwardRenderer 最近一帧的批处理统计。
 */
export interface ForwardRenderBatchStats
{
    /** 是否启用合批。 */
    readonly batchingEnabled: boolean;

    /** 本帧实际提交的 draw call 数量。 */
    readonly drawCalls: number;

    /** 本帧所有 draw 覆盖的实例数量（未合批对象按 1 计）。 */
    readonly instances: number;

    /** 成功物化的实例批数量。 */
    readonly batchCount: number;

    /** 参与实例批的对象数量。 */
    readonly instancedObjectCount: number;

    /** 进入绘制列表的对象总数（含透明对象）。 */
    readonly inputObjects: number;

    /** 未进入实例批、按原路径绘制的对象数量。 */
    readonly fallbackObjects: number;
}

/** 当前帧已完成材质 / 几何 / 变换准备的对象。 */
interface PreparedRenderable
{
    readonly renderable: Renderable;
    readonly renderObject: RenderObject;
    readonly materialKey: RenderDataKey;
    readonly materialTypeKey: RenderDataKey;
    readonly materialParameters?: RenderMaterialParameters;
    readonly geometryKey: RenderDataKey;
    readonly transform: ForwardBatchTransform | null;
}

/** 可复用的实例批 GPU 数据。 */
interface ForwardBatchCache
{
    readonly bindingResources: BindingResources;
    readonly renderObject: RenderObject;
    transformBinding: BufferBinding<Float32Array> | null;
    instanceData: Float32Array;
    capacity: number;
    sourcePipeline: RenderPipeline | null;
}

/** 不透明对象合批后的绘制结果。 */
interface ForwardBatchBuildResult
{
    readonly renderObjects: readonly RenderObject[];
    readonly batchCount: number;
    readonly instancedObjectCount: number;
}

/**
 * 方向光 uniform 数据（WGSL DirectionalLightData 布局）。
 */
interface DirectionalLightUniform
{
    direction: number[];
    intensity: number;
    color: number[];
    _pad0: number;
}

/**
 * 点光源 uniform 数据（WGSL PointLightData 布局）。
 */
interface PointLightUniform
{
    position: number[];
    range: number;
    color: number[];
    intensity: number;
}

/**
 * 聚光灯 uniform 数据（WGSL SpotLightData 布局）。
 *
 * 对应 StandardMaterial WGSL 的 SpotLightData struct（与 PointLightData 同布局 + 4 个 f32）：
 * position/range/color/intensity（与点光源一致）+ direction/coneCos/penumbraCos/_pad1。
 */
interface SpotLightUniform
{
    position: number[];
    range: number;
    color: number[];
    intensity: number;
    direction: number[];
    coneCos: number;
    penumbraCos: number;
    _pad1: number;
}

/**
 * 阴影 uniform 数据（WGSL ShadowData struct 布局）。
 */
export interface ShadowDataUniform
{
    u_shadowVP: Matrix4x4;
    u_lightPosition: Vector3Like | number[];
    u_shadowCameraNear: number;
    u_shadowCameraFar: number;
    u_shadowBias: number;
    u_shadowEnabled: number;
    /** 阴影类型（ShadowType：1=硬、2=PCF、3=PCF_SOFT） */
    u_shadowType: number;
    /** 阴影贴图尺寸（宽 × 高，像素）：PCF 用它换算纹素步长 */
    u_shadowMapSize: { x: number; y: number };
    /** 阴影采样半径（three.js 的 shadow.radius，缺省 1） */
    u_shadowRadius: number;
}

/**
 * 光源 uniform 数据（WGSL LightsUniform struct 布局）。
 */
export interface LightsUniform
{
    u_directionalLight: DirectionalLightUniform;
    u_pointLightCount: number;
    _pad0: number;
    _pad1: number;
    _pad2: number;
    u_pointLights: PointLightUniform[];
    u_spotLight: SpotLightUniform;
}

/**
 * 构建光源 uniform computed（按 WGSL LightsUniform struct 布局）。
 *
 * 返回 Computed，使 WGPUBufferBinding 的 effect 能追踪光源 position/direction 等
 * 响应式依赖，光源移动时自动重算。
 */
function createLightsUniformComputed(scene: Scene): Computed<LightsUniform>
{
    return computed(() => buildLightsUniform(scene));
}

/**
 * 构建光源 uniform 数据（按 WGSL LightsUniform struct 布局）。
 */
function buildLightsUniform(scene: Scene): LightsUniform
{
    const sLogic = logicOrThrow(scene);
    const dirLights = sLogic.activeDirectionalLights;
    const pointLights = sLogic.activePointLights;
    const spotLights = sLogic.activeSpotLights;

    // 方向光（取第一个）
    const dirLight = dirLights.length > 0 ? dirLights[0] : null;
    const dirDir = dirLight ? logicOrThrow(dirLight).direction : { x: 0, y: 0, z: 0 };
    const dirColor = dirLight ? dirLight.color : { r: 0, g: 0, b: 0 };
    const dirIntensity = dirLight ? (dirLight.intensity ?? 1) : 0;

    // 点光源（最多 MAX_POINT_LIGHTS 个）
    const pointLightCount = Math.min(pointLights.length, MAX_POINT_LIGHTS);
    const pointLightArray: PointLightUniform[] = [];
    for (let i = 0; i < MAX_POINT_LIGHTS; i++)
    {
        if (i < pointLightCount)
        {
            const pl = pointLights[i];
            const pos = logicOrThrow(pl).position as Vector3;
            pointLightArray.push({
                position: [pos.x, pos.y, pos.z],
                range: pl.range ?? 10,
                color: [pl.color?.r ?? 1, pl.color?.g ?? 1, pl.color?.b ?? 1],
                intensity: pl.intensity ?? 1,
            });
        }
        else
        {
            pointLightArray.push({
                position: [0, 0, 0],
                range: 0,
                color: [0, 0, 0],
                intensity: 0,
            });
        }
    }

    // 聚光灯（取第一个）
    const spotLight = spotLights.length > 0 ? spotLights[0] : null;
    const spotUniform: SpotLightUniform = (() =>
    {
        if (!spotLight) return {
            position: [0, 0, 0], range: 0, color: [0, 0, 0], intensity: 0,
            direction: [0, 0, 0], coneCos: 0, penumbraCos: 0, _pad1: 0,
        };
        const slLogic = logicOrThrow(spotLight);
        const pos = slLogic.position;
        const dir = slLogic.direction;

        return {
            position: [pos.x, pos.y, pos.z],
            range: spotLight.range ?? 10,
            color: [spotLight.color?.r ?? 1, spotLight.color?.g ?? 1, spotLight.color?.b ?? 1],
            intensity: spotLight.intensity ?? 1,
            direction: [dir.x, dir.y, dir.z],
            coneCos: slLogic.coneCos,
            penumbraCos: slLogic.penumbraCos,
            _pad1: 0,
        };
    })();

    return {
        u_directionalLight: {
            direction: [dirDir.x, dirDir.y, dirDir.z],
            intensity: dirIntensity,
            color: [dirColor?.r ?? 0, dirColor?.g ?? 0, dirColor?.b ?? 0],
            _pad0: 0,
        },
        u_pointLightCount: pointLightCount,
        _pad0: 0,
        _pad1: 0,
        _pad2: 0,
        u_pointLights: pointLightArray,
        u_spotLight: spotUniform,
    };
}

/**
 * 前向渲染器
 */
export class ForwardRenderer
{
    /** 合批开关；写入口通过 reactive 触发已缓存的渲染 computed 失效。 */
    private _batchSettings = { enabled: true, materialParameterTolerance: 0 };

    /** 材质对象身份编号（仅用于让同一对象在每帧获得相同键）。 */
    private _materialIdentity = new WeakMap<object, number>();

    /** 几何对象身份编号。 */
    private _geometryIdentity = new WeakMap<object, number>();

    /** 下一个对象身份编号。 */
    private _nextIdentity = 1;

    /** 按 scene → camera 缓存实例批资源，避免多个相机共享同一份逐帧实例矩阵。 */
    private _batchResources = new WeakMap<Scene, Map<Camera, Map<string, ForwardBatchCache>>>();

    /** 最近一帧批处理统计（按 scene → camera 缓存）。 */
    private _batchStats = new WeakMap<Scene, WeakMap<Camera, ForwardRenderBatchStats>>();

    /** 光源 uniform computed 缓存（按 scene 缓存，避免每帧重建） */
    private _lightsUniformCache = new WeakMap<Scene, Computed<LightsUniform>>();

    /**
     * 渲染对象列表 computed 缓存（按 scene → camera 嵌套缓存）。
     *
     * Scene/Camera 运行时均为普通对象，引用相等即可作 WeakMap key；对象 GC 时对应
     * computed 自动失效，无泄漏。
     */
    private _renderObjectsCache = new WeakMap<Scene, WeakMap<Camera, Computed<readonly RenderObject[]>>>();

    /**
     * 眼相对模式下每个 renderable 的**独立** transform binding（issue #99）。
     *
     * 不能复用 `Object3DLogic.transformUniforms`：阴影 Pass 与主 Pass 共享同一个 wrapper，
     * 阴影 Pass 上传的是世界矩阵（阴影贴图在世界空间生成），而主 Pass 要上传相对相机的位置。
     * 两个 Pass 上传不同数值到同一 buffer 时，后写入者会覆盖先写入者（同一 command buffer），
     * 于是阴影图与主 Pass 错位。这里给主 Pass 单开一个 wrapper（每对象额外一个 uniform buffer，
     * 仅眼相对模式、仅主 Pass 使用）。
     */
    private _eyeRelativeTransformCache = new WeakMap<Renderable, BufferBinding<TransformUniforms>>();
    /**
     * 阴影深度占位纹理（1×1 depth24plus）。
     *
     * 无方向光阴影时填充 s_shadowMap binding，避免 WGSL texture_depth_2d 绑定
     * 非 depth 格式纹理（如 defaultTexture）导致 sample type 校验失败。
     */
    private _placeholderShadowDepth: Texture | null = null;

    /** 是否启用 ForwardRenderer 实例合批。 */
    get batchingEnabled()
    {
        return this._batchSettings.enabled;
    }

    set batchingEnabled(value: boolean)
    {
        if (this._batchSettings.enabled === value) return;

        (reactive(this._batchSettings) as { enabled: boolean }).enabled = value;
    }

    /** 材质数值参数的最大绝对差；默认 0，表示参数必须完全一致。 */
    get materialParameterTolerance()
    {
        return this._batchSettings.materialParameterTolerance;
    }

    set materialParameterTolerance(value: number)
    {
        if (!Number.isFinite(value) || value < 0)
        {
            throw new RangeError('[ForwardRenderer] materialParameterTolerance 必须是非负有限数');
        }

        if (this._batchSettings.materialParameterTolerance === value) return;

        (reactive(this._batchSettings) as { materialParameterTolerance: number }).materialParameterTolerance = value;
    }

    /**
     * 获取某一帧的批处理统计。
     *
     * @param scene 场景
     * @param camera 相机
     * @returns 最近一次 `draw(scene, camera, viewport)` 的统计；尚未绘制时返回 `null`
     */
    getBatchStats(scene: Scene, camera: Camera): ForwardRenderBatchStats | null
    {
        return this._batchStats.get(toRaw(scene))?.get(toRaw(camera)) ?? null;
    }

    /**
     * 显式释放某个场景缓存的实例缓冲区与 bind group。
     *
     * 场景对象被回收时，WeakMap 也允许 GC 兜底；本方法用于确定性释放或测试。
     *
     * @param scene 要释放缓存的场景
     */
    clearBatchResources(scene: Scene): void
    {
        const rawScene = toRaw(scene);
        this.releaseSceneBatchResources(rawScene);
        this._batchStats.delete(rawScene);
    }

    /** 获取阴影深度占位纹理（懒创建） */
    private getPlaceholderShadowDepth(): Texture
    {
        if (!this._placeholderShadowDepth)
        {
            // 直接用 webgpu Texture 接口构造（与 DirectionalLight.shadowDepthTexture 同范式）
            this._placeholderShadowDepth = {
                descriptor: {
                    label: 'PlaceholderShadowDepth',
                    size: [1, 1],
                    format: 'depth24plus',
                },
            } as Texture;
        }

        return this._placeholderShadowDepth;
    }

    /**
     * 渲染
     *
     * 返回 `Computed<readonly RenderObject[]>`，按 (scene, camera) 缓存。
     * 变更驱动失效（框架设计文档 4.1）：scene 内容（拾取缓存 computed）、
     * 相机变换（cameraUniforms computed）、画布尺寸（viewport computed）、
     * 光源（lightsUniform computed）任一变化时自动重算；静态场景零重算。
     */
    draw(scene: Scene, camera: Camera, viewport: Computed<readonly [number, number]>): Computed<readonly RenderObject[]>
    {
        // 命中缓存直接返回同一 computed 实例，保证下游依赖稳定
        let cameraMap = this._renderObjectsCache.get(scene);
        if (!cameraMap)
        {
            cameraMap = new WeakMap();
            this._renderObjectsCache.set(scene, cameraMap);
        }
        const cached = cameraMap.get(camera);
        if (cached) return cached;

        const self = this;

        // ---- 共享绑定包装（设计文档 G3 / 6 章）----
        // 相机/全局/光源/阴影 uniform 对同一 (scene, camera) 的所有 renderObject 值相同：
        // 所有 renderObject 的 bindingResources 引用同一批 wrapper——WGPUBufferBinding 按
        // wrapper 缓存，N 个对象共享 1 个 GPUBuffer（原每对象一个、相机移动时千次 buffer 写入）；
        // 每帧只更新一次 .value，对象注入用身份比较跳过未变写入。
        const _sharedCameraUniforms: BufferBinding = { value: null as never };
        const _sharedGlobalUniforms: BufferBinding = { value: null as never };
        const _sharedLights: BufferBinding = { value: null as never };
        const _sharedShadowData: BufferBinding = { value: null as never };
        const _sharedShadowMap: { texture: Texture } = { texture: null as never };

        const computedRenderObjects = computed<readonly RenderObject[]>(() =>
        {
            const sLogic = logicOrThrow(scene);
            const blenditems = sLogic.getPickCache(camera).blenditems;
            const unblenditems = sLogic.getPickCache(camera).unblenditems;

            // cameraUniforms 是响应式 computed（CameraLogic.uniforms），其 .value 依赖
            // viewMatrix/lens 等，相机变换变化时自动失效。bindingResources 持有同一 computed 引用，
            // 上游 WGPUBufferBinding 会重新读取 .value 并上传到 GPU。
            //
            // 眼相对（Floating Origin，issue #99）：开关打开时以主相机世界位置为原点重新表达
            // 上传数据。相机 / 阴影 / 光源 uniform 与模型矩阵必须**同时**相对化，缺一处画面就会错位。
            const eyeRelativeOrigin = getEyeRelativeOrigin(camera);
            const rawCameraUniforms = logicOrThrow(camera).uniforms;
            const cameraUniforms = eyeRelativeOrigin
                ? makeEyeRelativeCameraUniforms(rawCameraUniforms, eyeRelativeOrigin)
                : rawCameraUniforms;
            const vp = viewport.value;
            const globalUniforms: GlobalUniforms = {
                // scene.ambientColor 已放宽为 `Color4Like | Color4`（issue #134）：uniform 侧字段
                // 仍要求纯数据 `Color4`（B5 只放宽了 u_Viewport），这里原样透传（不断言则
                // Color4Like 那一支不满足），保持引用身份不变——响应式依赖与 wrapper 身份比较都依赖它
                u_sceneAmbientColor: (scene.ambientColor ?? { __type__: 'Color4', r: 1, g: 1, b: 1, a: 1 }) as Color4,
                u_Viewport: { x: vp[0], y: vp[1] }
            };

            // 光源 uniform computed（按 scene 缓存，光源移动时自动重算）
            let lightsUniform = self._lightsUniformCache.get(scene);
            if (!lightsUniform)
            {
                lightsUniform = createLightsUniformComputed(scene);
                self._lightsUniformCache.set(scene, lightsUniform);
            }
            // 眼相对：点光 / 聚光的位置是世界坐标，需减去原点（方向光只有方向，原样保留）。
            // 相机移动时本 computed 会重算，这里产出的新对象随之上传。
            //
            // 关闭时共享 wrapper 存的是 `lightsUniform`（一个 Ref）。开启时若直接存普通
            // 对象，响应式 set 的「旧值是 ref、新值不是 ref」分支会走 `oldValue.value = value`，
            // 写到只读的 Computed 上抛 TypeError（运行期由关闭切到开启时复现）。用 `ref`
            // 包裹后两侧都是 ref，set 直接替换 wrapper 的 value，`WGPUBufferBinding` 解包照常工作。
            const lightsValue: unknown = eyeRelativeOrigin
                ? ref(makeEyeRelativeLights(lightsUniform.value, eyeRelativeOrigin))
                : lightsUniform;

            // 阴影数据（方向光）
            const dirLights = sLogic.activeDirectionalLights;
            const shadowLight = dirLights.find(l => (l.shadowType ?? ShadowType.No_Shadows) !== ShadowType.No_Shadows);
            let shadowDataValue: ShadowDataUniform | null = null;
            let shadowMapTexture: Texture | null = null;
            if (shadowLight)
            {
                const sLightLogic = logicOrThrow(shadowLight);
                // 直接用光源 logic 的 shadowViewProjection（ShadowRenderer 渲染阴影图时由
                // updateShadowByCamera 写入，与此处读取完全一致，避免时序/缓存不匹配）。
                const shadowVP = sLightLogic.shadowViewProjection;
                shadowDataValue = {
                    u_shadowVP: shadowVP,
                    u_lightPosition: sLightLogic.position,
                    u_shadowCameraNear: sLightLogic.shadowCameraNear,
                    u_shadowCameraFar: sLightLogic.shadowCameraFar,
                    u_shadowBias: shadowLight.shadowBias ?? 0,
                    u_shadowEnabled: 1,
                    u_shadowType: shadowLight.shadowType ?? ShadowType.No_Shadows,
                    u_shadowMapSize: sLightLogic.shadowMapSize,
                    u_shadowRadius: shadowLight.shadowRadius ?? 1,
                };
                // 阴影采样纹理：方向光用 depth24plus 深度纹理（ShadowRenderer 的 depth-only Pass 写入）
                shadowMapTexture = sLightLogic.shadowDepthTexture;
            }
            if (!shadowDataValue)
            {
                shadowDataValue = {
                    u_shadowVP: { __type__: 'Matrix4x4', ...mat4Identity() },
                    u_lightPosition: [0, 0, 0],
                    u_shadowCameraNear: 0,
                    u_shadowCameraFar: 1,
                    u_shadowBias: 0,
                    u_shadowEnabled: 0,
                    u_shadowType: ShadowType.No_Shadows,
                    u_shadowMapSize: { x: 1, y: 1 },
                    u_shadowRadius: 1,
                };
            }
            // 眼相对：阴影投影矩阵也要右乘 T(origin)，否则主 Pass 用相对坐标算出的
            // 光源空间坐标与世界空间阴影贴图对不上。占位（无阴影）分支保持单位阵不动。
            if (shadowLight && eyeRelativeOrigin)
            {
                shadowDataValue = makeEyeRelativeShadowData(shadowDataValue, eyeRelativeOrigin);
            }

            const renderObjects: RenderObject[] = [];

            // 更新共享绑定（每次重算各写一次，O(1)）
            reactive(_sharedCameraUniforms).value = cameraUniforms;
            reactive(_sharedGlobalUniforms).value = globalUniforms;
            reactive(_sharedLights).value = lightsValue;
            reactive(_sharedShadowData).value = shadowDataValue;
            reactive(_sharedShadowMap).texture = (shadowMapTexture || self.getPlaceholderShadowDepth()) as Texture;

            // 两次遍历保持原绘制语义：不透明先画、半透明后画（半透明已在 ScenePickCache
            // 里按深度排序）。同一次循环同时完成共享 uniform 注入、材质/几何键收集和变换准备。
            const prepareRenderable = (renderable: Renderable): PreparedRenderable =>
            {
                const renderObject = logicOrThrow(renderable).renderObject.value;

                const bindingResources = renderObject.bindingResources;

                // ---- 注入共享绑定（相机/全局/光源/阴影）----
                // 身份比较跳过未变写入：首帧赋值后，后续重算仅当 renderObject 重建时才写
                if (bindingResources.cameraUniforms !== _sharedCameraUniforms)
                {
                    const r_bindingResources = reactive(bindingResources);
                    r_bindingResources.cameraUniforms = _sharedCameraUniforms;
                    r_bindingResources.globalUniforms = _sharedGlobalUniforms;
                    r_bindingResources.lights = _sharedLights;
                    r_bindingResources.shadowData = _sharedShadowData;
                    // 阴影 depth 纹理用 webgpu Texture 接口（2d 视图）。
                    // depth24plus 是纯 depth 格式，直接绑定（与参考实现 shadowMapping 一致，
                    // 不需要 aspect:'depth-only'）。
                    // 键名按 TSL 的采样器展开约定：samplerComparison 会展开成
                    // s_shadowMap_texture（texture_depth_2d）+ s_shadowMap（sampler_comparison），
                    // 见 shaders/tsl/standardLightingPars.ts。
                    r_bindingResources.s_shadowMap_texture = _sharedShadowMap as never;
                    // 阴影采样器为比较采样器（sampler_comparison）：compare='less'
                    // textureSampleCompare 比较 depth_ref < texel_depth：片元深度比存储的最近表面
                    // 更近（没被遮挡）→ 1（照亮），否则 → 0（阴影）。这是标准阴影映射约定。
                    // addressMode 用 clamp-to-edge：越界 uv 钳到边界（边界处深度=clearValue 1.0，
                    // ref<1.0 → 照亮），避免 repeat 把阴影纹理另一侧的内容采到当前片元。
                    // filter 配置无意义：比较采样器只做深度比较，GPU 忽略 filter。
                    r_bindingResources.s_shadowMap = SHADOW_MAP_COMPARISON_SAMPLER;
                }

                logicOrThrow(renderable).beforeRender(renderObject);

                // 眼相对（issue #99）：模型矩阵是最关键的 float32 上传点（世界坐标 1e6 → 到相机
                // 距离 10 后 f32 间隔从 6.25e-2 降到 9.5e-7）。放在 beforeRender **之后**，
                // 这样 Billboard / HoldSize 等组件读到的仍是世界矩阵、写回的也是世界矩阵，
                // 由这里统一减去相机位置，组件逻辑无需感知眼相对。
                const transform = self.updateTransformBinding(renderObject, renderable, eyeRelativeOrigin);
                const material = (renderable as Renderable).material;
                const materialKey = self.getRenderableObjectKey(
                    'material',
                    material,
                    'StandardMaterial',
                );

                return {
                    renderable,
                    renderObject,
                    materialKey,
                    materialTypeKey: getMaterialTypeKey(material, materialKey),
                    materialParameters: collectRenderMaterialParameters(renderObject),
                    geometryKey: self.getRenderableObjectKey('geometry', (renderable as Renderable).geometry, 'CubeGeometry'),
                    transform,
                };
            };

            const opaque = [] as PreparedRenderable[];
            for (let i = 0; i < unblenditems.length; i++)
            {
                opaque.push(prepareRenderable(unblenditems[i]));
            }

            const r_batchSettings = reactive(self._batchSettings);
            const batchingEnabled = r_batchSettings.enabled;
            const materialParameterTolerance = r_batchSettings.materialParameterTolerance;
            const batchResult = batchingEnabled
                ? self.buildBatchedRenderObjects(scene, camera, opaque, materialParameterTolerance)
                : self.buildUnbatchedRenderObjects(scene, camera, opaque);
            renderObjects.push(...batchResult.renderObjects);

            for (let i = 0; i < blenditems.length; i++)
            {
                renderObjects.push(prepareRenderable(blenditems[i]).renderObject);
            }

            self.storeBatchStats(scene, camera, {
                batchingEnabled,
                drawCalls: renderObjects.length,
                instances: countRenderObjectInstances(renderObjects),
                batchCount: batchResult.batchCount,
                instancedObjectCount: batchResult.instancedObjectCount,
                inputObjects: unblenditems.length + blenditems.length,
                fallbackObjects: unblenditems.length + blenditems.length - batchResult.instancedObjectCount,
            });

            return renderObjects;
        });

        cameraMap.set(camera, computedRenderObjects);

        return computedRenderObjects;
    }

    /**
     * 让 renderObject 的 transform binding 指向主 Pass 该用的那一份（眼相对 / 世界）。
     *
     * **眼相对开启**：写入 `T(-origin) × local2world` 到本 renderable 独占的 transform binding。
     * 不能改共享的 `Object3DLogic.transformUniforms`——阴影 Pass 也在用同一 wrapper 上传世界矩阵，
     * 两个 Pass 写同一 buffer 会互相覆盖（见 `_eyeRelativeTransformCache` 的注释）。
     *
     * **关闭**：恢复共享 wrapper，保证运行期切换开关不会留下上一帧的相对矩阵。
     *
     * @param renderObject 主 Pass 的渲染对象
     * @param renderable 可渲染数据
     * @param eyeRelativeOrigin 眼相对原点（`null` = 关闭）
     */
    private updateTransformBinding(
        renderObject: RenderObject,
        renderable: Renderable,
        eyeRelativeOrigin: Vector3Like | null,
    ): ForwardBatchTransform | null
    {
        const bindingResources = renderObject.bindingResources;

        if (!bindingResources) return null;

        const entity = logicOrThrow(renderable).entity;

        if (!entity) return null;

        const entityLogic: Object3DLogic = logicOrThrow(entity);

        if (!eyeRelativeOrigin)
        {
            if (bindingResources.transform !== entityLogic.transformUniforms)
            {
                reactive(bindingResources).transform = entityLogic.transformUniforms;
            }

            return {
                modelMatrix: entityLogic.local2world,
                inverseTransposeModelMatrix: entityLogic.ITlocal2world,
            };
        }

        let eyeRelativeTransform = this._eyeRelativeTransformCache.get(renderable);

        if (!eyeRelativeTransform)
        {
            eyeRelativeTransform = { value: {} };
            this._eyeRelativeTransformCache.set(renderable, eyeRelativeTransform);
        }

        // 相机移动时本层会重算，相对矩阵必须重新求值（原地替换 value，wrapper 身份保持稳定）
        reactive(eyeRelativeTransform).value = makeEyeRelativeTransformUniforms(
            entityLogic.local2world,
            entityLogic.ITlocal2world,
            eyeRelativeOrigin,
        );

        if (bindingResources.transform !== eyeRelativeTransform)
        {
            reactive(bindingResources).transform = eyeRelativeTransform;
        }

        const transformUniforms = eyeRelativeTransform.value;
        if (!transformUniforms) return null;

        const modelMatrix = transformUniforms.u_modelMatrix;
        const inverseTransposeModelMatrix = transformUniforms.u_ITModelMatrix;
        if (!modelMatrix || !inverseTransposeModelMatrix) return null;

        return {
            modelMatrix,
            inverseTransposeModelMatrix,
        };
    }

    /**
     * 生成渲染对象身份键。
     *
     * 材质 / 几何仍用对象引用区分；默认回退对象没有稳定引用，因此用类型名作为键。
     */
    private getRenderableObjectKey(
        kind: 'material' | 'geometry',
        value: object | undefined,
        fallbackType: string,
    ): RenderDataKey
    {
        if (value === undefined || value === null) return `${kind}:default:${fallbackType}`;

        const identities = kind === 'material' ? this._materialIdentity : this._geometryIdentity;
        const rawValue = toRaw(value);
        let identity = identities.get(rawValue);

        if (!identity)
        {
            identity = this._nextIdentity++;
            identities.set(rawValue, identity);
        }

        return `${kind}:object:${identity}`;
    }

    /** 不合批时按原顺序返回不透明对象，并释放场景的实例批缓存。 */
    private buildUnbatchedRenderObjects(
        scene: Scene,
        camera: Camera,
        prepared: readonly PreparedRenderable[],
    ): ForwardBatchBuildResult
    {
        this.releaseCameraBatchResources(scene, camera);

        return {
            renderObjects: prepared.map((item) => item.renderObject),
            batchCount: 0,
            instancedObjectCount: 0,
        };
    }

    /**
     * 收集不透明对象键，调用阶段 1 的稳定合并计划，并把可兼容的批次物化为实例化 draw。
     *
     * 批次必须同时满足：相同材质/几何/状态、相同 pipeline、相同顶点/索引、除 transform
     * 外 bindingResources 身份一致。任一条件不满足就回退到原 `RenderObject`，避免损失
     * 组件写入的逐对象 uniform。
     */
    private buildBatchedRenderObjects(
        scene: Scene,
        camera: Camera,
        prepared: readonly PreparedRenderable[],
        materialParameterTolerance: number,
    ): ForwardBatchBuildResult
    {
        const preparedByRenderObject = new Map<RenderObject, PreparedRenderable>();
        const sources: RenderDataSource[] = [];

        for (let i = 0; i < prepared.length; i++)
        {
            const item = prepared[i];
            preparedByRenderObject.set(item.renderObject, item);
            sources.push({
                id: `forward-opaque:${i}`,
                renderObject: item.renderObject,
                materialKey: item.materialKey,
                geometryKey: item.geometryKey,
                materialTypeKey: item.materialTypeKey,
                materialParameters: item.materialParameters,
                stateKey: 'opaque',
            });
        }

        const plan = batchRenderData(collectRenderData(sources), {
            sortPlugins: [renderBatchGroupSortPlugin],
            mergePlugins: [createSameMaterialGeometryInstanceMergePlugin({
                parameterTolerance: materialParameterTolerance,
            })],
        });
        const resources = this.getBatchResourceMap(scene, camera);
        const activeKeys = new Set<string>();
        const occurrences = new Map<string, number>();
        const renderObjects: RenderObject[] = [];
        let batchCount = 0;
        let instancedObjectCount = 0;

        for (let i = 0; i < plan.nodes.length; i++)
        {
            const node = plan.nodes[i];

            if (isRenderData(node))
            {
                renderObjects.push(node.renderObject);
                continue;
            }

            const leaves = flattenRenderBatchNode(node);
            const batchItems: PreparedRenderable[] = [];
            for (let leafIndex = 0; leafIndex < leaves.length; leafIndex++)
            {
                const item = preparedByRenderObject.get(leaves[leafIndex].renderObject);
                if (item) batchItems.push(item);
            }

            if (batchItems.length === leaves.length
                && batchItems.length > 1
                && this.canMaterializeBatch(batchItems, materialParameterTolerance))
            {
                const baseKey = getBatchNodeKey(node);
                const occurrence = occurrences.get(baseKey) ?? 0;
                occurrences.set(baseKey, occurrence + 1);
                const cacheKey = `${baseKey}|${occurrence}`;
                const renderObject = this.materializeBatch(cacheKey, batchItems, resources);

                if (renderObject)
                {
                    activeKeys.add(cacheKey);
                    renderObjects.push(renderObject);
                    batchCount++;
                    instancedObjectCount += batchItems.length;
                    continue;
                }
            }

            for (let leafIndex = 0; leafIndex < leaves.length; leafIndex++)
            {
                renderObjects.push(leaves[leafIndex].renderObject);
            }
        }

        for (const [key, cache] of resources)
        {
            if (activeKeys.has(key)) continue;

            destroyGpuResourcesOf(cache.bindingResources);
            resources.delete(key);
        }

        return {
            renderObjects,
            batchCount,
            instancedObjectCount,
        };
    }

    /** 判断一组相邻叶节点是否具备安全实例化的完整条件。 */
    private canMaterializeBatch(
        prepared: readonly PreparedRenderable[],
        materialParameterTolerance: number,
    ): boolean
    {
        const first = prepared[0];
        const firstRenderObject = first.renderObject;
        const firstDraw = firstRenderObject.draw ?? RenderObject.getDraw(firstRenderObject);
        const firstDrawKey = getBatchDrawKey(firstDraw);

        if (!first.transform || !firstDrawKey || hasInstanceAttributes(firstRenderObject)) return false;

        for (let i = 1; i < prepared.length; i++)
        {
            const item = prepared[i];
            const renderObject = item.renderObject;
            const draw = renderObject.draw ?? RenderObject.getDraw(renderObject);

            if (!item.transform
                || !haveCompatiblePipeline(firstRenderObject.pipeline, renderObject.pipeline)
                || renderObject.vertices !== firstRenderObject.vertices
                || renderObject.indices !== firstRenderObject.indices
                || getBatchDrawKey(draw) !== firstDrawKey
                || hasInstanceAttributes(renderObject)
                || !haveCompatibleBindingResources(
                    firstRenderObject.bindingResources,
                    renderObject.bindingResources,
                    materialParameterTolerance,
                ))
            {
                return false;
            }
        }

        return true;
    }

    /** 获取或创建一批的稳定 RenderObject / storage binding。 */
    private materializeBatch(
        key: string,
        prepared: readonly PreparedRenderable[],
        resources: Map<string, ForwardBatchCache>,
    ): RenderObject | null
    {
        const first = prepared[0];
        const sourceRenderObject = first.renderObject;
        const sourcePipeline = sourceRenderObject.pipeline;
        let cache = resources.get(key);

        if (!cache)
        {
            const batchPipeline = this.createBatchPipeline(sourcePipeline);
            if (!batchPipeline) return null;

            const capacity = getForwardBatchBufferCapacity(prepared.length);
            const instanceData = new Float32Array(capacity * FORWARD_BATCH_TRANSFORM_STRIDE);
            const transformBinding: BufferBinding<Float32Array> = { bufferView: instanceData };
            const bindingResources: BindingResources = {
                ...(sourceRenderObject.bindingResources ?? {}),
                [FORWARD_BATCH_TRANSFORM_BINDING]: transformBinding,
            };
            const draw = createBatchDraw(
                sourceRenderObject.draw ?? RenderObject.getDraw(sourceRenderObject),
                prepared.length,
            );
            if (!draw) return null;

            const renderObject: RenderObject = {
                ...sourceRenderObject,
                pipeline: batchPipeline,
                draw,
                bindingResources,
                revision: 1,
            };
            cache = {
                bindingResources,
                renderObject,
                transformBinding,
                instanceData,
                capacity,
                sourcePipeline,
            };
            resources.set(key, cache);
        }
        else if (cache.sourcePipeline !== sourcePipeline)
        {
            const batchPipeline = this.createBatchPipeline(sourcePipeline);
            if (!batchPipeline) return null;

            cache.sourcePipeline = sourcePipeline;
            (reactive(cache.renderObject) as UnReadonly<RenderObject>).pipeline = batchPipeline;
        }

        const sourceBindings = sourceRenderObject.bindingResources;
        if (!sourceBindings || !this.updateBatchBindingResources(cache, sourceBindings)) return null;

        const capacity = getForwardBatchBufferCapacity(prepared.length, cache.capacity);
        if (capacity !== cache.capacity)
        {
            cache.capacity = capacity;
            cache.instanceData = new Float32Array(capacity * FORWARD_BATCH_TRANSFORM_STRIDE);
            cache.transformBinding = { bufferView: cache.instanceData };
            (reactive(cache.bindingResources) as { [key: string]: unknown })[FORWARD_BATCH_TRANSFORM_BINDING] = cache.transformBinding;
        }

        const transforms = prepared.map((item) => item.transform!);
        writeForwardBatchTransforms(cache.instanceData, transforms);

        const usedData = cache.instanceData.subarray(0, prepared.length * FORWARD_BATCH_TRANSFORM_STRIDE);
        (reactive(Buffer.getBuffer(usedData.buffer)) as UnReadonly<Buffer>).writeBuffers = [{ data: usedData }];

        const draw = createBatchDraw(
            sourceRenderObject.draw ?? RenderObject.getDraw(sourceRenderObject),
            prepared.length,
        );
        if (!draw) return null;

        const writableRenderObject = reactive(cache.renderObject) as UnReadonly<RenderObject>;
        writableRenderObject.draw = draw;
        writableRenderObject.vertices = sourceRenderObject.vertices;
        writableRenderObject.indices = sourceRenderObject.indices;
        writableRenderObject.viewport = sourceRenderObject.viewport;
        writableRenderObject.scissorRect = sourceRenderObject.scissorRect;
        writableRenderObject.revision = (cache.renderObject.revision ?? 0) + 1;

        return cache.renderObject;
    }

    /** 把代表对象的 binding 引用同步到稳定的批次 bindingResources 对象。 */
    private updateBatchBindingResources(cache: ForwardBatchCache, source: BindingResources): boolean
    {
        const target = reactive(cache.bindingResources) as { [key: string]: unknown };

        for (const key in source)
        {
            if (key === FORWARD_BATCH_TRANSFORM_BINDING) continue;

            if (cache.bindingResources[key] !== source[key])
            {
                target[key] = source[key];
            }
        }

        for (const key in cache.bindingResources)
        {
            if (key !== FORWARD_BATCH_TRANSFORM_BINDING && !(key in source))
            {
                delete target[key];
            }
        }

        return true;
    }

    /** 基于原材质管线派生实例化管线。 */
    private createBatchPipeline(source: RenderPipeline): RenderPipeline | null
    {
        const vertexWGSL = source.vertex.wgsl ?? source.vertex.code;
        if (!vertexWGSL) return null;

        const fragmentWGSL = source.fragment?.wgsl ?? source.fragment?.code;
        const bindingSlot = findForwardBatchBindingSlot(vertexWGSL, fragmentWGSL);

        return createForwardBatchPipeline(source, bindingSlot);
    }

    /** 获取场景的实例批资源表。 */
    private getBatchResourceMap(scene: Scene, camera: Camera): Map<string, ForwardBatchCache>
    {
        const rawScene = toRaw(scene);
        const rawCamera = toRaw(camera);
        let cameras = this._batchResources.get(rawScene);
        if (!cameras)
        {
            cameras = new Map();
            this._batchResources.set(rawScene, cameras);
        }

        let resources = cameras.get(rawCamera);
        if (!resources)
        {
            resources = new Map();
            cameras.set(rawCamera, resources);
        }

        return resources;
    }

    /** 确定性释放单个相机在当前场景下缓存的实例批资源。 */
    private releaseCameraBatchResources(scene: Scene, camera: Camera): void
    {
        const rawScene = toRaw(scene);
        const rawCamera = toRaw(camera);
        const cameras = this._batchResources.get(rawScene);
        if (!cameras) return;

        const resources = cameras.get(rawCamera);
        if (!resources) return;

        for (const cache of resources.values())
        {
            destroyGpuResourcesOf(cache.bindingResources);
        }
        resources.clear();
        cameras.delete(rawCamera);

        if (cameras.size === 0)
        {
            this._batchResources.delete(rawScene);
        }
    }

    /** 获取场景的实例批资源表。 */
    private getSceneBatchResources(scene: Scene): Map<Camera, Map<string, ForwardBatchCache>> | undefined
    {
        const rawScene = toRaw(scene);

        return this._batchResources.get(rawScene);
    }

    /** 确定性释放场景缓存的全部实例批资源。 */
    private releaseSceneBatchResources(scene: Scene): void
    {
        const rawScene = toRaw(scene);
        const cameras = this.getSceneBatchResources(rawScene);
        if (!cameras) return;

        for (const resources of cameras.values())
        {
            for (const cache of resources.values())
            {
                destroyGpuResourcesOf(cache.bindingResources);
            }
            resources.clear();
        }

        this._batchResources.delete(rawScene);
    }

    /** 保存统计快照。 */
    private storeBatchStats(scene: Scene, camera: Camera, stats: ForwardRenderBatchStats): void
    {
        const rawScene = toRaw(scene);
        const rawCamera = toRaw(camera);
        let cameraStats = this._batchStats.get(rawScene);
        if (!cameraStats)
        {
            cameraStats = new WeakMap();
            this._batchStats.set(rawScene, cameraStats);
        }
        cameraStats.set(rawCamera, stats);
    }

    /**
     * 为「自管 pass」的渲染对象注入全局 uniform 并产出渲染对象列表。
     *
     * 供上层扩展包的自定义渲染 pass 使用（如 `@feng3d/ui` 的 UI pass）：这类 pass 有自己的着色器，
     * **不参与**光照 / 阴影链路，但两种投影都可能有使用方——
     * 屏幕空间用 `globalUniforms.u_Viewport`（像素 → NDC），
     * 世界空间用 `cameraUniforms.u_viewProjection`（如 `UIRenderMode.WorldSpace` 的 UI，
     * 它挂在 3D 里的 Canvas 上）。两者都注入，使用方各自读需要的那个。
     *
     * 与 {@link draw} 的差异：不做 computed 缓存——调用方在每次渲染链求值时用同一列表重建
     * （写入 `RenderPass.renderPassObjects` 触发下游重算），语义与 `draw` 每次重算产出新数组一致。
     *
     * @param scene 场景（取环境光）
     * @param camera 相机（取相机 uniform：世界空间投影用）
     * @param viewport 画布像素尺寸
     * @param renderables 要渲染的对象（按绘制顺序）
     * @returns 渲染对象列表（顺序与 `renderables` 一致）
     */
    prepareExtraRenderObjects(scene: Scene, camera: Camera, viewport: readonly [number, number], renderables: readonly Renderable[]): RenderObject[]
    {
        const sharedGlobalUniforms: BufferBinding = { value: null as never };
        const sharedCameraUniforms: BufferBinding = { value: null as never };
        const globalUniforms: GlobalUniforms = {
            // 与 draw 同款回退：`Color4Like | Color4` 在 uniform 侧统一成纯数据 Color4
            u_sceneAmbientColor: (scene.ambientColor ?? { __type__: 'Color4', r: 1, g: 1, b: 1, a: 1 }) as Color4,
            u_Viewport: { x: viewport[0], y: viewport[1] },
        };
        reactive(sharedGlobalUniforms).value = globalUniforms;
        reactive(sharedCameraUniforms).value = logicOrThrow(camera).uniforms;

        const renderObjects: RenderObject[] = [];
        for (let i = 0; i < renderables.length; i++)
        {
            const renderable = renderables[i];
            const renderObject = logicOrThrow(renderable).renderObject.value;
            const bindingResources = renderObject.bindingResources;

            // 身份比较跳过未变写入（与 draw 的共享绑定注入同款）
            if (bindingResources.globalUniforms !== sharedGlobalUniforms)
            {
                reactive(bindingResources).globalUniforms = sharedGlobalUniforms;
                reactive(bindingResources).cameraUniforms = sharedCameraUniforms;
            }

            logicOrThrow(renderable).beforeRender(renderObject);

            renderObjects.push(renderObject);
        }

        return renderObjects;
    }
}

/** 材质类型键；未声明 `__type__` 时退回材质实例键。 */
function getMaterialTypeKey(material: Renderable['material'], materialKey: RenderDataKey): RenderDataKey
{
    const type = (material as { readonly __type__?: unknown } | undefined)?.__type__;

    return typeof type === 'string' ? `material-type:${type}` : materialKey;
}

/** 从材质 uniform 中收集可参与容差比较的数值参数。 */
function collectRenderMaterialParameters(renderObject: RenderObject): RenderMaterialParameters | undefined
{
    const binding = renderObject.bindingResources?.material_uniforms;
    if (!binding) return undefined;

    const rawBinding = toRawValue(binding) as BufferBinding | undefined;
    const value = rawBinding?.value ?? rawBinding?.bufferView;
    if (value === undefined) return undefined;

    return collectNumericMaterialParameters(value) ?? undefined;
}

/**
 * 把材质 uniform 值展开成稳定的数值参数快照。
 *
 * 不支持的值返回 `null`，调用方会按严格 binding 兼容性回退，避免静默忽略纹理引用或布尔开关。
 */
function collectNumericMaterialParameters(value: unknown): RenderMaterialParameters | null
{
    const parameters: Record<string, number> = {};

    if (!collectNumericMaterialParameter(value, '', parameters)) return null;

    return parameters;
}

function collectNumericMaterialParameter(
    value: unknown,
    path: string,
    parameters: Record<string, number>,
): boolean
{
    const rawValue = toRawValue(value);

    if (typeof rawValue === 'number')
    {
        if (!Number.isFinite(rawValue)) return false;
        parameters[path || 'value'] = rawValue;

        return true;
    }

    if (ArrayBuffer.isView(rawValue))
    {
        if (!Array.isArray(rawValue) && !('length' in rawValue)) return false;
        const values = rawValue as unknown as ArrayLike<unknown>;
        for (let i = 0; i < values.length; i++)
        {
            if (!collectNumericMaterialParameter(values[i], `${path}[${i}]`, parameters)) return false;
        }

        return true;
    }

    if (Array.isArray(rawValue))
    {
        for (let i = 0; i < rawValue.length; i++)
        {
            if (!collectNumericMaterialParameter(rawValue[i], `${path}[${i}]`, parameters)) return false;
        }

        return true;
    }

    if (rawValue === null || typeof rawValue !== 'object') return false;

    const record = rawValue as Record<string, unknown>;
    for (const key in record)
    {
        if (key === '__type__') continue;

        const childPath = path ? (key.startsWith('[') ? `${path}${key}` : `${path}.${key}`) : key;
        if (!collectNumericMaterialParameter(record[key], childPath, parameters)) return false;
    }

    return true;
}

/** 不同材质实例可以拥有结构相同的独立 pipeline。 */
function haveCompatiblePipeline(left: RenderPipeline, right: RenderPipeline): boolean
{
    return left === right || haveCompatibleBufferValue(left, right);
}

/** 批次缓存键：同键的相邻批次才复用同一份实例缓冲区。 */
function getBatchNodeKey(node: RenderBatchNode): string
{
    return `${String(node.materialKey)}|${String(node.geometryKey)}|${String(node.stateKey)}`;
}

/** 返回 draw 的兼容性键；间接绘制不进入实例合批。 */
function getBatchDrawKey(draw: IDraw): string | null
{
    if (draw.__type__ === 'DrawIndexed')
    {
        return `indexed:${draw.indexCount}:${draw.firstIndex ?? 0}:${draw.baseVertex ?? 0}:${draw.firstInstance ?? 0}`;
    }

    if (draw.__type__ === 'DrawVertex')
    {
        return `vertex:${draw.vertexCount}:${draw.firstVertex ?? 0}:${draw.firstInstance ?? 0}`;
    }

    return null;
}

/** 复制 draw 并替换实例数量；不修改代表对象的 draw。 */
function createBatchDraw(draw: IDraw, instanceCount: number): IDraw | null
{
    if (draw.__type__ === 'DrawIndexed')
    {
        return { ...draw, instanceCount };
    }

    if (draw.__type__ === 'DrawVertex')
    {
        return { ...draw, instanceCount };
    }

    return null;
}

/** 已有实例顶点属性的对象应走自身原路径，不能再次套批。 */
function hasInstanceAttributes(renderObject: RenderObject): boolean
{
    const vertices = renderObject.vertices;
    if (!vertices) return false;

    for (const key in vertices)
    {
        const attribute = vertices[key];
        if (attribute?.stepMode === 'instance' && attribute.data.byteLength > 0) return true;
    }

    return false;
}

/**
 * 除 transform 外，每个 binding 必须是同一数据侧对象。
 *
 * 这能拦住组件写入的逐对象颜色、Billboard uniform 等差异；只要有一个不同，就回退原路径。
 */
function haveCompatibleBindingResources(
    left: BindingResources | undefined,
    right: BindingResources | undefined,
    materialParameterTolerance: number,
): boolean
{
    if (left === right) return true;
    if (!left || !right) return false;

    const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
    for (const key of keys)
    {
        if (key === 'transform') continue;

        if (key === 'material_uniforms'
            && haveCompatibleMaterialUniforms(left[key], right[key], materialParameterTolerance))
        {
            continue;
        }

        if (!haveCompatibleBindingValue(left[key], right[key])) return false;
    }

    return true;
}

function haveCompatibleMaterialUniforms(
    left: unknown,
    right: unknown,
    materialParameterTolerance: number,
): boolean
{
    const leftBinding = asBufferBinding(toRawValue(left));
    const rightBinding = asBufferBinding(toRawValue(right));
    if (!leftBinding || !rightBinding) return false;

    const leftValue = leftBinding.value ?? leftBinding.bufferView;
    const rightValue = rightBinding.value ?? rightBinding.bufferView;
    if (leftValue === undefined || rightValue === undefined) return false;

    const leftParameters = collectNumericMaterialParameters(leftValue);
    const rightParameters = collectNumericMaterialParameters(rightValue);
    if (!leftParameters || !rightParameters) return false;

    return isRenderMaterialParameterCompatible(
        leftParameters,
        rightParameters,
        materialParameterTolerance,
    );
}

/** 比较 binding 包装；BufferBinding 包装可不同，但实际上传值必须兼容。 */
function haveCompatibleBindingValue(left: unknown, right: unknown): boolean
{
    const rawLeft = toRawValue(left);
    const rawRight = toRawValue(right);
    if (rawLeft === rawRight) return true;

    const leftBuffer = asBufferBinding(rawLeft);
    const rightBuffer = asBufferBinding(rawRight);
    if (leftBuffer || rightBuffer)
    {
        if (!leftBuffer || !rightBuffer) return false;
        if (!haveCompatibleBufferValue(leftBuffer.value, rightBuffer.value)) return false;

        return haveCompatibleBufferValue(leftBuffer.bufferView, rightBuffer.bufferView);
    }

    return false;
}

function asBufferBinding(value: unknown): BufferBinding | null
{
    if (value === null || typeof value !== 'object') return null;

    return 'value' in value || 'bufferView' in value
        ? value as BufferBinding
        : null;
}

/** 比较 BufferBinding 的 value / bufferView；普通对象做只读结构比较。 */
function haveCompatibleBufferValue(left: unknown, right: unknown, seen = new WeakMap<object, object>()): boolean
{
    const rawLeft = toRawValue(left);
    const rawRight = toRawValue(right);
    if (rawLeft === rawRight) return true;

    if (rawLeft === null || rawRight === null
        || typeof rawLeft !== 'object'
        || typeof rawRight !== 'object'
        || ArrayBuffer.isView(rawLeft)
        || ArrayBuffer.isView(rawRight))
    {
        return haveCompatibleTypedValue(rawLeft, rawRight);
    }

    const previous = seen.get(rawLeft);
    if (previous) return previous === rawRight;
    seen.set(rawLeft, rawRight);

    if (Array.isArray(rawLeft) || Array.isArray(rawRight))
    {
        if (!Array.isArray(rawLeft) || !Array.isArray(rawRight) || rawLeft.length !== rawRight.length) return false;

        for (let i = 0; i < rawLeft.length; i++)
        {
            if (!haveCompatibleBufferValue(rawLeft[i], rawRight[i], seen)) return false;
        }

        return true;
    }

    const leftRecord = rawLeft as Record<string, unknown>;
    const rightRecord = rawRight as Record<string, unknown>;
    const leftKeys = Object.keys(leftRecord);
    const rightKeys = Object.keys(rightRecord);
    if (leftKeys.length !== rightKeys.length) return false;

    for (let i = 0; i < leftKeys.length; i++)
    {
        const key = leftKeys[i];
        if (!(key in rightRecord) || !haveCompatibleBufferValue(leftRecord[key], rightRecord[key], seen)) return false;
    }

    return true;
}

function haveCompatibleTypedValue(left: unknown, right: unknown): boolean
{
    if (left === right) return true;
    if (!ArrayBuffer.isView(left) || !ArrayBuffer.isView(right)) return false;
    if (left.byteLength !== right.byteLength) return false;

    const leftBytes = new Uint8Array(left.buffer, left.byteOffset, left.byteLength);
    const rightBytes = new Uint8Array(right.buffer, right.byteOffset, right.byteLength);
    for (let i = 0; i < leftBytes.length; i++)
    {
        if (leftBytes[i] !== rightBytes[i]) return false;
    }

    return true;
}

function toRawValue(value: unknown): unknown
{
    return value !== null && typeof value === 'object' ? toRaw(value) : value;
}

/** 统计绘制列表覆盖的实例数。 */
function countRenderObjectInstances(renderObjects: readonly RenderObject[]): number
{
    let count = 0;

    for (let i = 0; i < renderObjects.length; i++)
    {
        const renderObject = renderObjects[i];
        const draw = renderObject.draw ?? RenderObject.getDraw(renderObject);

        if (draw.__type__ === 'DrawIndexed' || draw.__type__ === 'DrawVertex')
        {
            count += draw.instanceCount ?? 1;
        }
        else
        {
            count++;
        }
    }

    return count;
}

/**
 * 前向渲染器
 */
export const forwardRenderer = new ForwardRenderer();

// 渲染贡献者注册（issue #93：pass 编排声明化）。
// Forward 是主 pass 的对象来源之一（画在天空盒之后、其他叠加渲染器之前）：
// 它读场景（剔除结果 / 光照 / 相机 uniform）产出 RenderObject[]，内部 (scene, camera) 缓存不变。
registerViewObjectContributor({
    name: 'Forward',
    build: (_view, context) => forwardRenderer.draw(context.scene, context.camera, context.viewport).value,
});
