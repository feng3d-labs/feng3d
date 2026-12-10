// registerLogic / reactive 直接从 @feng3d/reactivity 导入（不经 feng3d barrel）：
// barrel 的模块求值顺序在 node/vitest 下可能取到未初始化的绑定（与 ParticleSystem 同模式）
import { logicOrThrow as getLogicOrThrow, reactive, registerLogic, UnReadonly } from '@feng3d/reactivity';
import { mat4GetPosition, Matrix4x4 } from '@feng3d/math';
import { BufferBinding } from '@feng3d/webgpu';
import { createRenderableLogicBase, registerComponentType, Renderable, RenderableLogic } from 'feng3d';
import type { Color4 } from 'feng3d';
import type { CustomGeometry } from 'feng3d';
import type { Object3D } from 'feng3d';
import type { Vector3Like } from 'feng3d';
import type { ColorMaterial } from 'feng3d';
import { buildTrailGeometry, createTrailHistory, TrailColor, TrailHistory, TrailPoint } from './trail';

declare module '@feng3d/reactivity'
{
    interface LogicMap
    {
        TrailRenderer: TrailRendererLogic;
    }
}

declare module 'feng3d'
{
    export interface ComponentMap
    {
        TrailRenderer: TrailRenderer;
    }
}

/**
 * 拖尾渲染器（纯数据接口）。
 *
 * 每帧记录 `target` 的世界位置，用历史点生成一条朝向相机（或缺省朝上）的带状网格，
 * 并以 `ColorMaterial`（顶点色 + alpha 混合、双面）绘制。几何体由组件自行创建与维护，
 * 请勿在数据里再指定 `geometry`（会被覆盖）。
 *
 * 典型用法是把本组件挂在一个**静止**的宿主对象上，`target` 指向要拖尾的移动对象，
 * 这样缓冲区里的世界坐标不会被宿主自身的变换二次移动：
 *
 * ```ts
 * const trailObj: Object3D = {
 *     __type__: 'Object3D',
 *     components: [{
 *         __type__: 'TrailRenderer',
 *         target: mover,
 *         maxPoints: 64,
 *         minDistance: 0.1,
 *         startWidth: 0.5,
 *         endWidth: 0,
 *     }],
 * };
 * ```
 *
 * 生命周期参数缺省值：`maxPoints = 64`、`minDistance = 0.1`、`minInterval = 0`、
 * `startWidth = 0.5`、`endWidth = 0`、`facing = 'billboard'`、起点色白色不透明、
 * 终点色蓝色全透明。
 */
export interface TrailRenderer extends Renderable
{
    readonly __type__: 'TrailRenderer';

    /**
     * 要记录世界位置的目标对象（缺省为宿主自身）。
     *
     * ⚠️ 若指向宿主自身，宿主移动时拖尾网格会随宿主一起被变换——通常应指向另一个移动对象。
     */
    readonly target?: Object3D;

    /** 最大点数（历史缓冲上限，缺省 64） */
    readonly maxPoints?: number;

    /** 最小间距（新点距最新点小于它时丢弃，缺省 0.1） */
    readonly minDistance?: number;

    /** 采样节流（两次记录之间的最小间隔，毫秒；缺省 0 = 每帧记录） */
    readonly minInterval?: number;

    /** 头部宽度（缺省 0.5） */
    readonly startWidth?: number;

    /** 尾部宽度（缺省 0） */
    readonly endWidth?: number;

    /** 头部颜色（缺省白色不透明） */
    readonly startColor?: Color4;

    /** 尾部颜色（缺省蓝色全透明，用于 alpha 渐隐） */
    readonly endColor?: Color4;

    /** 朝向模式：`'billboard'` 每帧朝相机 / `'up'` 法线朝上（缺省 `'billboard'`） */
    readonly facing?: 'billboard' | 'up';

    /** up 模式使用的上方向（缺省 (0, 1, 0)） */
    readonly up?: Vector3Like;
}

/**
 * 拖尾渲染器 logic 接口。
 *
 * 在 {@link RenderableLogic} 基础上增加拖尾状态查询与清空能力。
 */
export interface TrailRendererLogic extends RenderableLogic
{
    /** 当前历史点数 */
    readonly trailPointCount: number;

    /** 清空拖尾历史并立即清空网格 */
    clearTrail(): void;
}

/** 相机 uniform 的最小形状（只读 u_cameraMatrix，避免依赖完整 uniform 类型） */
interface CameraUniformsLike
{
    readonly u_cameraMatrix?: Matrix4x4;
}

/** 默认头部颜色：白色不透明 */
const DEFAULT_START_COLOR: TrailColor = { r: 1, g: 1, b: 1, a: 1 };
/** 默认尾部颜色：蓝色、全透明（alpha 渐隐） */
const DEFAULT_END_COLOR: TrailColor = { r: 0.2, g: 0.45, b: 1, a: 0 };

/**
 * 创建拖尾默认材质：顶点色 × 白色、alpha 混合、双面、不写深度。
 *
 * - **alpha 混合**让尾部颜色渐变（a → 0）真正透明，而不是只暗下去；
 * - **双面**保证 billboard 绕序在相机环绕时不会因背面剔除而消失；
 * - **不写深度**避免拖尾相互遮挡出现硬边。
 */
function createDefaultTrailMaterial(): ColorMaterial
{
    return {
        __type__: 'ColorMaterial',
        uniforms: { u_diffuseInput: { __type__: 'Color4', r: 1, g: 1, b: 1, a: 1 } },
        blend: {
            color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
            alpha: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
        },
        cullFace: 'none',
        depthWrite: false,
    };
}

/**
 * 把逐分量读出的颜色组装成纯逻辑层的 TrailColor（缺省分量按 fallback 兜底）。
 *
 * 刻意接收标量而不是 `Color4` 对象：调用方从 `reactive(data)` 读出的是响应式代理，
 * 禁止把代理整体当参数传出（`feng3d/no-reactive-argument`），这里在边界处只传数值。
 */
function toTrailColor(r: number | undefined, g: number | undefined, b: number | undefined, a: number | undefined, fallback: TrailColor): TrailColor
{
    return {
        r: r ?? fallback.r,
        g: g ?? fallback.g,
        b: b ?? fallback.b,
        a: a ?? fallback.a,
    };
}

/**
 * 工厂函数：TrailRendererLogic 的唯一创建入口（registerLogic 注册它）。
 *
 * 运行时状态（历史缓冲、相机位置缓存、节流累计）全部是闭包内的 `const` / `let`，
 * 不进响应式系统；对外数据通过 `reactive(data)` 读取，GUI 改参数下一帧即可生效。
 *
 * @param data 拖尾渲染器数据（raw）
 */
export function trailRendererLogic(data: TrailRenderer): TrailRendererLogic
{
    const { members } = createRenderableLogicBase(data);

    // 数据写侧视图（纯数据接口只读，几何体由本组件管理）
    const w_data = data as UnReadonly<TrailRenderer>;
    const r_data = reactive(data);

    // 几何体在实例创建时建立（非模块级 new，符合 R2）
    const geometry: CustomGeometry = { __type__: 'CustomGeometry' };
    w_data.geometry = geometry;
    w_data.material ??= createDefaultTrailMaterial();

    // 历史缓冲的容量 / 间距在创建时确定（运行期改 maxPoints 不改变已建缓冲的容量；
    // 需要换容量时重建组件即可，阶段 1 不做缓冲热重建）
    const history: TrailHistory = createTrailHistory({
        maxPoints: data.maxPoints ?? 64,
        minDistance: data.minDistance ?? 0.1,
    });

    /** 相机世界位置缓存（在 beforeRender 从 cameraUniforms 读取，供 billboard 使用） */
    let cameraPosition: TrailPoint | null = null;
    /** 采样节流累计时间（毫秒） */
    let elapsed = 0;

    /**
     * 由当前历史点重建条带几何并写回几何数据（响应式写入触发顶点属性重算）。
     */
    function rebuild(): void
    {
        const startColor = r_data.startColor;
        const endColor = r_data.endColor;
        const up = r_data.up;
        const geometryData = buildTrailGeometry(history.points, {
            startWidth: r_data.startWidth ?? 0.5,
            endWidth: r_data.endWidth ?? 0,
            startColor: toTrailColor(startColor?.r, startColor?.g, startColor?.b, startColor?.a, DEFAULT_START_COLOR),
            endColor: toTrailColor(endColor?.r, endColor?.g, endColor?.b, endColor?.a, DEFAULT_END_COLOR),
            facing: r_data.facing ?? 'billboard',
            up: up ? { x: up.x, y: up.y, z: up.z } : { x: 0, y: 1, z: 0 },
            cameraPosition,
        });

        const r_geometry = reactive(geometry) as UnReadonly<CustomGeometry>;
        r_geometry.positions = geometryData.positions;
        r_geometry.normals = geometryData.normals;
        r_geometry.uvs = geometryData.uvs;
        r_geometry.colors = geometryData.colors;
        r_geometry.indices = geometryData.indices;
    }

    const logic: TrailRendererLogic = {
        get component() { return members.component; },
        get entity() { return members.entity; },
        get isVisibleAndEnabled() { return members.isVisibleAndEnabled; },
        get lightPicker() { return members.lightPicker; },
        get renderObject() { return members.renderObject; },
        get selfLocalBounds() { return members.selfLocalBounds; },
        get selfWorldBounds() { return members.selfWorldBounds; },
        get isLoaded() { return members.isLoaded; },
        get trailPointCount() { return history.count; },
        clearTrail()
        {
            history.clear();
            rebuild();
        },
        baseBeforeRender(renderObject) { members.baseBeforeRender(renderObject); },
        beforeRender(renderObject)
        {
            members.beforeRender(renderObject);

            // 相机 uniform 由 ForwardRenderer 在绘制前注入；缺失时保持上一帧缓存
            const cameraUniforms = (renderObject.bindingResources as { cameraUniforms?: BufferBinding } | undefined)?.cameraUniforms;
            const cameraMatrix = (cameraUniforms?.value as CameraUniformsLike | undefined)?.u_cameraMatrix;
            if (cameraMatrix)
            {
                const position = mat4GetPosition(cameraMatrix);
                cameraPosition = { x: position.x, y: position.y, z: position.z };
            }
        },
        init(object3D) { members.init(object3D); },
        update(interval)
        {
            members.update(interval);

            // 采样节流：累计到 minInterval 才记录一次
            elapsed += interval;
            const minInterval = Math.max(0, r_data.minInterval ?? 0);
            if (elapsed < minInterval) return;
            elapsed = 0;

            const target = data.target ?? members.entity;
            if (!target) return;

            const worldPosition = getLogicOrThrow(target).worldPosition;
            history.push({ x: worldPosition.x, y: worldPosition.y, z: worldPosition.z });

            // 即使本帧因最小间距被丢弃，也要重建：相机动时 billboard 朝向需要更新
            rebuild();
        },
        localRayIntersection(localRay) { return members.localRayIntersection(localRay); },
        worldRayIntersection(worldRay) { return members.worldRayIntersection(worldRay); },
        dispose()
        {
            history.clear();
            members.dispose();
        },
    };

    return logic;
}

// 注册到 logic 分发表
registerLogic('TrailRenderer', trailRendererLogic);

// 登记组件类型：ScenePickCache 用 isRenderable 筛选渲染列表，未登记的上层包组件不会渲染。
registerComponentType('TrailRenderer', { baseTypes: ['Renderable'] });
