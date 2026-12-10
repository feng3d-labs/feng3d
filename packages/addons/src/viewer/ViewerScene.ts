/**
 * `<feng3d-viewer>` 的查看器场景装配（issue #125）。
 *
 * 职责：把「加载好的内容根节点」包装成一个可直接提交的 {@link View}：
 * - 生成 `Scene`（背景色 / 环境光）、透视相机、方向光；
 * - 按内容包围盒自动取景（相机位置 + `lookAt` 中心）；
 * - 可选地挂一个旋转节点实现 `auto-rotate`；
 * - 注册帧回调（默认走全局 `ticker`），并在 `dispose()` 时注销。
 *
 * 本文件不碰 DOM，`onFrame` / `render` 都是注入的：单元测试可以完全不启动
 * 真实帧循环与 GPU。实际使用见 `Feng3dViewerElement.ts`（注入 `webgpu.submit`）。
 */
import { box3GetCenter, box3GetSize } from '@feng3d/math';
import { logicOrThrow, reactive, ticker } from 'feng3d';
import type { Color4, Object3D, View, ViewLogic } from 'feng3d';

/** 每帧回调的注册函数（返回值是注销函数） */
export type ViewerFrameRegistrar = (callback: (interval: number) => void) => () => void;

/** 自动旋转角速度（弧度 / 毫秒，约 28.6° / 秒） */
const AUTO_ROTATE_SPEED = 0.0005;

/** 默认相机垂直视角（度） */
const DEFAULT_FOV = 45;

/** 装配查看器场景所需的输入 */
export interface ViewerSceneData
{
    /** 渲染目标画布 */
    readonly canvas: HTMLCanvasElement;
    /** 已加载的内容根节点（场景或模型） */
    readonly root: Object3D;
    /** 是否自动绕 Y 轴旋转内容 */
    readonly autoRotate: boolean;
    /** 画布宽高比（宽 / 高），用于首帧投影矩阵 */
    readonly aspect: number;
    /** 每帧渲染回调（实际使用中提交 WebGPU） */
    readonly render: (viewLogic: ViewLogic) => void;
    /** 帧回调注册；缺省使用全局 `ticker`。测试可注入假实现。 */
    readonly onFrame?: ViewerFrameRegistrar;
}

/** 查看器场景装配结果 */
export interface ViewerSceneLogic
{
    /** 纯数据的 `View` */
    readonly view: View;
    /** 由 `view` 派生的逻辑实例（渲染链入口） */
    readonly viewLogic: ViewLogic;
    /** 自动取景后的相机节点 */
    readonly camera: Object3D;
    /** 自动旋转节点；`auto-rotate` 未开启时为 `null` */
    readonly rotator: Object3D | null;
    /** 是否已释放 */
    readonly disposed: boolean;
    /**
     * 释放：注销帧回调并递归释放场景树。
     *
     * 幂等——重复调用不会再做第二次（避免同一帧回调被重复注销 / 场景被二次 dispose）。
     */
    dispose(): void;
}

/**
 * 装配查看器场景并启动帧循环。
 *
 * @param data 内容根节点、画布、自动旋转开关、渲染回调与可选的帧注册函数
 */
export function createViewerScene(data: ViewerSceneData): ViewerSceneLogic
{
    const rotation = { x: 0, y: 0, z: 0 };
    const rotator: Object3D | null = data.autoRotate
        ? {
            __type__: 'Object3D',
            name: 'feng3d-viewer-rotator',
            rotation,
            children: [data.root],
        }
        : null;
    const content = rotator ?? data.root;

    const light: Object3D = {
        __type__: 'Object3D',
        name: 'feng3d-viewer-light',
        position: { x: 0, y: 0, z: 0 },
        components: [{
            __type__: 'DirectionalLight',
            color: { __type__: 'Color3', r: 1, g: 1, b: 1 },
            intensity: 3,
        }],
    };

    // 方向光挂在相机下（「头灯」）：光源朝向跟随相机，自动旋转时始终照亮面向相机的一侧，
    // 不会转到背光面变成一团黑。方向光只取世界旋转、与位置无关。
    const camera: Object3D = {
        __type__: 'Object3D',
        name: 'feng3d-viewer-camera',
        components: [{
            __type__: 'PerspectiveCamera',
            fov: DEFAULT_FOV,
            aspect: data.aspect,
            near: 0.1,
            far: 100000,
        }],
        children: [light],
    };

    const background: Color4 = { __type__: 'Color4', r: 0.12, g: 0.13, b: 0.16, a: 1 };
    const ambientColor: Color4 = { __type__: 'Color4', r: 0.55, g: 0.55, b: 0.58, a: 1 };

    const view: View = {
        __type__: 'View',
        canvas: data.canvas,
        root: {
            __type__: 'Object3D',
            name: 'feng3d-viewer-stage',
            components: [{
                __type__: 'Scene',
                background,
                ambientColor,
            }],
            children: [camera, content],
        },
    };

    const viewLogic = logicOrThrow(view);

    frameContent(view, camera);

    let disposed = false;
    const frame = (interval: number): void =>
    {
        if (disposed) return;

        if (rotator)
        {
            // 规范 §8.4：从原始对象读当前值，向响应式代理写新值
            reactive(rotation).y = rotation.y + interval * AUTO_ROTATE_SPEED;
        }

        data.render(viewLogic);
    };

    const removeFrame = (data.onFrame ?? tickerFrameRegistrar)(frame);

    return {
        view,
        viewLogic,
        camera,
        rotator,
        get disposed() { return disposed; },
        dispose(): void
        {
            if (disposed) return;
            disposed = true;

            removeFrame();
            logicOrThrow(view.root).dispose();
        },
    };
}

/**
 * 按内容包围盒把相机摆到能看全内容的位置。
 *
 * 取景规则：中心点 = 内容世界包围盒中心；距离 = 最长边 / 2 / tan(fov/2) × 1.4
 * （1.4 是留白系数）。空场景（没有任何 `Renderable`）退化为半径 1、中心原点。
 */
function frameContent(view: View, camera: Object3D): void
{
    const bounds = logicOrThrow(view.root).boundingBox.worldBounds;
    const center = box3GetCenter(bounds);
    const size = box3GetSize(bounds);
    const radius = Math.max(size.x, size.y, size.z) / 2;
    const safeRadius = Number.isFinite(radius) && radius > 0 ? radius : 1;
    const halfFov = (DEFAULT_FOV * Math.PI / 180) / 2;
    const distance = safeRadius / Math.tan(halfFov) * 1.4;

    reactive(camera).position = {
        x: center.x + distance * 0.18,
        y: center.y + safeRadius * 0.25,
        z: center.z + distance,
    };
    logicOrThrow(camera).lookAt(center);
}

/** 默认帧回调注册：走全局 `ticker`，返回注销函数 */
function tickerFrameRegistrar(callback: (interval: number) => void): () => void
{
    ticker.onframe(callback);

    return () => ticker.offframe(callback);
}
