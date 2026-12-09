import { createComponentLogicBase, logicOrThrow, ticker } from 'feng3d';
import type { Camera, Component3D, Component3DLogic, CustomGeometry, Object3D } from 'feng3d';
import { reactive, toRaw, UnReadonly } from '@feng3d/reactivity';
import type { GroundGridMaterial, GroundGridMaterialUniforms } from './GroundGridMaterial';

/**
 * 地面网格（纯数据接口）。
 *
 * 迁移自旧写法 `class GroundGrid extends Component` + `@RegisterComponent()`：
 * 在新范式中组件是纯数据接口，行为由 Logic 提供。
 */
export interface GroundGrid extends Component3D
{
    readonly __type__: 'GroundGrid';

    /** 基础网格间距（默认 1，对应 Unity Grid Size） */
    readonly gridSize?: number;

    /** 网格整体不透明度（默认 0.62） */
    readonly opacity?: number;

    /** 编辑器相机（由编辑器注入） */
    readonly editorCamera?: Camera;
}

declare module 'feng3d'
{
    interface ComponentMap
    {
        GroundGrid: GroundGrid;
    }
}

declare module '@feng3d/reactivity'
{
    interface LogicMap
    {
        GroundGrid: GroundGridLogic;
    }
}

/** 无限网格的视觉覆盖面半长；对象会跟随相机 x/z，世界网格坐标保持固定 */
const GRID_HALF_EXTENT = 20000;

/**
 * 覆盖面每个轴上的分块数。
 *
 * **为什么必须分块（issue #939 的真实根因）**：覆盖面是一个包住相机的大四边形。
 * 相机位于它内部时，它的顶点在近裁剪面上被切出 w 跨越极大的三角形；光栅化对这类
 * 极端透视三角形插值深度，会在共面的 y=0 位置产生约 1e-3（NDC）量级的深度误差——
 * 比顶点着色器里 `1e-4` 的裁剪空间前移还大。于是默认 Plane 与网格共面时，某些相机
 * 距离/姿态下 Plane 的深度会反超网格，`less-equal` 测试整片失败，前景网格消失；
 * 相机移动时这个误差随姿态变化，表现就是“间歇消失”。把覆盖面切成小瓦片后，每个
 * 三角形的 w 范围被限制在分块尺度内，插值误差远小于前移量，共面网格稳定可见。
 *
 * 64 是实测余量：单块（1×1）在 front 相机距离 2.6~4.6 时整片丢失，2×2 起不再出现，
 * 这里取远大于阈值的 64，代价只是几千个静态顶点、仍是一次 draw。
 */
const GRID_COVERAGE_SEGMENTS = 64;

/**
 * 生成网格覆盖面的几何体（由 `segments × segments` 个小四边形拼成）。
 *
 * 线本身由 `GroundGridMaterial` 的片元着色器解析绘制；这里只提供一个覆盖网格范围的
 * 平面。相比把每一条线做成世界空间中的极细三角形，片元着色器可以用屏幕空间导数把
 * 线宽稳定在约 1 像素，远处不会因亚像素采样退化成随机散点。
 *
 * 分块的必要性见 {@link GRID_COVERAGE_SEGMENTS}。
 *
 * 绕序：从 +Y 观察为逆时针（每个单元格 `(a,c,b) + (b,c,d)`），与 `frontFace: 'ccw'` 的正面一致。
 *
 * @param halfNum 网格半长（网格范围 [-halfNum, halfNum]）
 * @param segments 每轴分块数（默认 {@link GRID_COVERAGE_SEGMENTS}；测试可传入小值）
 */
export function createGroundGridGeometry(halfNum: number, segments = GRID_COVERAGE_SEGMENTS): CustomGeometry
{
    const positions: number[] = [];
    const normals: number[] = [];
    const uvs: number[] = [];
    const indices: number[] = [];
    const n = Math.max(1, Math.floor(segments));
    const step = (halfNum * 2) / n;
    for (let iz = 0; iz <= n; iz++)
    {
        const z = -halfNum + iz * step;
        for (let ix = 0; ix <= n; ix++)
        {
            const x = -halfNum + ix * step;
            positions.push(x, 0, z);
            normals.push(0, 1, 0);
            uvs.push(ix / n, iz / n);
        }
    }
    for (let iz = 0; iz < n; iz++)
    {
        for (let ix = 0; ix < n; ix++)
        {
            const a = iz * (n + 1) + ix;
            const b = a + 1;
            const c = a + (n + 1);
            const d = c + 1;
            indices.push(a, c, b, b, c, d);
        }
    }

    return { __type__: 'CustomGeometry', positions, normals, uvs, indices };
}

/** 生成不受光照、带屏幕空间抗锯齿、LOD 和距离淡出的网格材质 */
function createGridMaterial(data: GroundGrid): GroundGridMaterial
{
    return {
        __type__: 'GroundGridMaterial',
        uniforms: {
            u_gridSize: data.gridSize ?? 1,
            u_opacity: data.opacity ?? 0.66,
        },
    };
}

/**
 * GroundGridLogic 逻辑接口。
 *
 * 职责：在宿主对象下挂一个覆盖网格范围的平面，由 `GroundGridMaterial` 在屏幕空间
 * 绘制普通线 / 每 10 条加重的线 / X 轴线（红）/ Z 轴线（蓝），并按距离淡出。
 *
 * 迁移自旧写法 `class GroundGrid extends Component`（旧 `init` 用
 * `new Object3D()` + `addComponent(Renderable)` + `Material.getDefault('Segment-Material')`，
 * 旧 `update` 里命令式构造 `Vector3` / `Color4` 并整体替换 `segmentGeometry.segments`）。
 */
export interface GroundGridLogic extends Component3DLogic
{
    /**
     * 重建网格覆盖面几何。
     */
    update(): void;
}

/**
 * 工厂函数：GroundGridLogic 的唯一创建入口。
 *
 * @param data 组件数据（raw）
 */
export function groundGridLogic(data: GroundGrid): GroundGridLogic
{
    // 默认值填充
    const writable = data as UnReadonly<GroundGrid>;
    if (data.gridSize === undefined) writable.gridSize = 1;
    if (data.opacity === undefined) writable.opacity = 0.66;

    const { state, members } = createComponentLogicBase(data);

    /** 网格覆盖面几何体 */
    const geometry: CustomGeometry = { __type__: 'CustomGeometry' };

    /** 网格材质与可运行时更新的 uniforms */
    const gridMaterial = createGridMaterial(data);
    const gridUniforms = gridMaterial.uniforms
        ? reactive(gridMaterial.uniforms) as UnReadonly<GroundGridMaterialUniforms>
        : null;

    /** 网格子对象（不参与鼠标拾取） */
    let gridObject: Object3D;

    /** 网格实际挂载到的父对象（编辑器视图根，避开 gizmo 场景缩放） */
    let gridParent: Object3D | null = null;

    /** 组件宿主（editorScene） */
    let hostObject: Object3D | null = null;

    /** 网格跟随相机，使有限覆盖面在视觉上无限延伸 */
    let followingCamera = false;

    const logic: GroundGridLogic = {
        /** 关联的组件数据（raw） */
        get component() { return members.component; },
        /** 所属 Object3D（覆写基类 getter，把 entity 收窄为 Object3D） */
        get entity() { return state.entity as Object3D | null; },
        init(entity)
        {
            members.init(entity);

            const host = (entity ?? state.entity) as Object3D | null;
            if (!host) return;
            hostObject = host;

            // editorScene 同时承载 MRSTool；该工具会按相机距离缩放宿主对象。
            // 地面网格挂到视图根，避免 1 单位网格随 gizmo 缩放而漂移。
            moveGridToParent(logicOrThrow(host).parent as Object3D | null ?? host);
            if (!followingCamera)
            {
                ticker.onframe(followCamera);
                followingCamera = true;
            }
        },
        /**
         * 重建网格覆盖面几何。
         */
        update()
        {
            const nextGeometry = createGroundGridGeometry(GRID_HALF_EXTENT);
            const r_geometry = reactive(geometry);
            r_geometry.positions = nextGeometry.positions;
            r_geometry.normals = nextGeometry.normals;
            r_geometry.uvs = nextGeometry.uvs;
            r_geometry.indices = nextGeometry.indices;
        },
        /** 渲染前回调（默认空） */
        beforeRender(renderObject) { members.beforeRender(renderObject); },
        /** 是否加载完成（继承 Component 基类） */
        get isLoaded() { return members.isLoaded; },
        /** 释放（默认空） */
        dispose()
        {
            if (followingCamera)
            {
                ticker.offframe(followCamera);
                followingCamera = false;
            }
            if (gridParent)
            {
                const children = reactive(gridParent).children;
                if (children)
                {
                    const index = children.findIndex((child) => toRaw(child) === gridObject);
                    if (index >= 0) children.splice(index, 1);
                }
                gridParent = null;
            }
            members.dispose();
        },
    };

    /** 创建网格子对象与几何体数据（构造期一次性完成，不依赖相机） */
    function createGridObject(): void
    {
        gridObject = {
            __type__: 'Object3D',
            name: 'GroundGrid',
            // Unity 的地面网格固定在 XZ 平面 y = 0；材质用 less-equal 与共面地面正确混合
            position: { x: 0, y: 0, z: 0 },
            // 与旧实现 `groundGridObject.mouseEnabled = false` 一致：网格不挡拾取
            mouseEnabled: false,
            components: [{
                __type__: 'MeshRenderer',
                geometry,
                material: gridMaterial,
            }],
        };

        logic.update();
    }

    /** 每帧把视觉覆盖面移动到相机正下方；世界坐标仍固定，因此网格线不会漂移 */
    function followCamera(): void
    {
        if (hostObject)
        {
            moveGridToParent(logicOrThrow(hostObject).parent as Object3D | null ?? hostObject);
        }
        const camera = data.editorCamera;
        const cameraEntity = camera ? logicOrThrow(camera).entity : null;
        const cameraPosition = cameraEntity ? logicOrThrow(cameraEntity).worldPosition : null;
        if (!cameraPosition) return;

        if (gridUniforms)
        {
            const far = (camera as { far?: number } | undefined)?.far;
            gridUniforms.u_gridSize = data.gridSize ?? 1;
            gridUniforms.u_opacity = data.opacity ?? 0.66;
            if (typeof far === 'number' && far > 0)
            {
                gridUniforms.u_fadeStart = far * 0.45;
                gridUniforms.u_fadeEnd = far * 0.9;
            }
        }

        reactive(gridObject).position = {
            x: cameraPosition.x,
            y: 0,
            z: cameraPosition.z,
        };
    }

    /** 把网格挂到不会随 gizmo 缩放的视图父节点 */
    function moveGridToParent(parent: Object3D): void
    {
        if (gridParent === parent) return;

        if (gridParent)
        {
            const oldChildren = reactive(gridParent).children;
            if (oldChildren)
            {
                const oldIndex = oldChildren.findIndex((child) => toRaw(child) === gridObject);
                if (oldIndex >= 0) oldChildren.splice(oldIndex, 1);
            }
        }

        gridParent = parent;
        const r_parent = reactive(parent);
        if (!r_parent.children) (parent as { children: Object3D[] }).children = [];
        r_parent.children!.push(gridObject);
    }

    createGridObject();

    return logic;
}
