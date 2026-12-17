/**
 * 虚拟几何编辑器预览的纯数据场景构造（M2 #1062 Phase A）。
 *
 * 只构造纯数据 `View` 与相机轨道参数（无 WebGPU / 无 DOM 依赖以外的副作用），
 * 供 `VirtualMeshPreviewController` 与单元测试复用：
 * - 虚拟几何预览视图：`passes = ['VirtualMeshCull', 'main', 'VirtualMeshShade']`；
 * - 回退网格视图：现有 `MeshRenderer` + `ForwardRenderer`（主 pass 默认渲染链）。
 */
import { VIRTUAL_MESH_BACKGROUND } from '@feng3d/virtual-mesh';
import type { Camera, Geometrys, Materials, Object3D, View } from 'feng3d';

/** 预览相机轨道状态 */
export interface VirtualMeshPreviewOrbit
{
    /** 水平角（弧度） */
    theta: number;
    /** 极角（弧度，0..π） */
    phi: number;
    /** 相机到目标距离 */
    radius: number;
    /** 观察目标 */
    target: [number, number, number];
}

/** 默认预览轨道（与引擎示例页默认视角一致） */
export function createDefaultPreviewOrbit(): VirtualMeshPreviewOrbit
{
    return { theta: 0.65, phi: 1.18, radius: 14, target: [0, 0, 0] };
}

/**
 * 按轨道参数计算相机位置（与示例页 `applyCamera` 同一球坐标约定）。
 *
 * @param orbit 轨道状态
 * @returns 世界坐标位置
 */
export function computePreviewOrbitPosition(orbit: VirtualMeshPreviewOrbit): { x: number; y: number; z: number }
{
    const sinPhi = Math.sin(orbit.phi);

    return {
        x: orbit.target[0] + orbit.radius * sinPhi * Math.sin(orbit.theta),
        y: orbit.target[1] + orbit.radius * Math.cos(orbit.phi),
        z: orbit.target[2] + orbit.radius * sinPhi * Math.cos(orbit.theta),
    };
}

/** 预览视图构造结果 */
export interface VirtualMeshPreviewViewSet
{
    /** 纯数据视图（`logic(view)` 的输入） */
    readonly view: View;
    /** 预览相机宿主对象（orbit 更新位置 / lookAt 用） */
    readonly cameraObject: Object3D;
    /** 预览相机组件数据 */
    readonly camera: Camera;
}

/**
 * 构造虚拟几何预览视图（含相机；虚拟几何运行时按 `view` 登记 pass）。
 *
 * @param canvas 预览画布
 * @param orbit 初始轨道（决定相机初始位置；调用方在 `logic(view)` 后按 new target `lookAt`）
 */
export function createVirtualMeshPreviewView(canvas: HTMLCanvasElement, orbit: VirtualMeshPreviewOrbit): VirtualMeshPreviewViewSet
{
    const camera: Camera = {
        __type__: 'PerspectiveCamera',
        fov: 50,
        aspect: 1,
        near: 0.05,
        far: 2000,
    } as Camera;
    const cameraObject: Object3D = {
        __type__: 'Object3D',
        name: 'VirtualMeshPreviewCamera',
        position: computePreviewOrbitPosition(orbit),
        components: [camera],
    };
    const view: View = {
        __type__: 'View',
        canvas,
        root: {
            __type__: 'Object3D',
            name: 'VirtualMeshPreview',
            components: [{
                __type__: 'Scene',
                background: {
                    __type__: 'Color4',
                    r: VIRTUAL_MESH_BACKGROUND[0],
                    g: VIRTUAL_MESH_BACKGROUND[1],
                    b: VIRTUAL_MESH_BACKGROUND[2],
                    a: VIRTUAL_MESH_BACKGROUND[3],
                },
            }],
            children: [cameraObject],
        },
        // 显式声明 pass 序列：compute 选层/剔除 → 清屏/静态基线 → 间接绘制
        passes: ['VirtualMeshCull', 'main', 'VirtualMeshShade'],
    };

    return { view, cameraObject, camera };
}

/**
 * 构造回退网格预览视图（现有 `MeshRenderer` + `ForwardRenderer` 渲染链）。
 *
 * 用途：无虚拟几何（开关关闭）/ 资产加载失败 / 虚拟几何初始化失败时，回到「现有网格渲染」路径，
 * 在同一个预览画布上继续出图；缺省使用 `CubeGeometry` + `ColorMaterial`。
 *
 * @param canvas 预览画布
 * @param fallback 可选的回退几何/材质（来自组件字段）；缺省用内置立方体
 */
export function createFallbackPreviewView(
    canvas: HTMLCanvasElement,
    fallback: { readonly geometry?: Geometrys; readonly material?: Materials } = {},
): View
{
    const geometry: Geometrys = fallback.geometry ?? { __type__: 'CubeGeometry' };
    const material: Materials = fallback.material ?? {
        __type__: 'ColorMaterial',
        uniforms: { u_diffuseInput: { __type__: 'Color4', r: 0.35, g: 0.72, b: 0.95, a: 1 } },
    };

    return {
        __type__: 'View',
        canvas,
        root: {
            __type__: 'Object3D',
            name: 'VirtualMeshFallbackScene',
            components: [{
                __type__: 'Scene',
                background: { __type__: 'Color4', r: 0.05, g: 0.07, b: 0.1, a: 1 },
            }],
            children: [{
                __type__: 'Object3D',
                name: 'FallbackCamera',
                position: { x: 0, y: 0.8, z: 3.4 },
                rotation: { x: -0.23, y: 0, z: 0 },
                components: [{ __type__: 'PerspectiveCamera', fov: 50, aspect: 1, near: 0.1, far: 100 }],
            }, {
                __type__: 'Object3D',
                name: 'FallbackMesh',
                rotation: { x: 0.35, y: 0.6, z: 0 },
                components: [{
                    __type__: 'MeshRenderer',
                    geometry,
                    material,
                    castShadows: false,
                    receiveShadows: false,
                }],
            }],
        },
    };
}
