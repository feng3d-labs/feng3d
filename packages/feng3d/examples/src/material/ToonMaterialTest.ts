import { Object3D, ticker, View, logic } from 'feng3d';
import { WebGPU } from '@feng3d/webgpu';

/**
 * 卡通渲染（Toon / Cel shading）示例：左侧为 ToonMaterial + 反向外壳描边，
 * 右侧为同参数的 StandardMaterial，用于直观对比色阶量化与描边的差异。
 *
 * 场景刻意保持静止（不旋转），方便截图与像素统计复现。
 */

let camera: Object3D;

const webgpuCanvas = document.getElementById('webgpu') as HTMLCanvasElement;
const webgpu = await new WebGPU().init();

/** 基础色（两侧一致，差异只来自着色模型） */
const BASE_COLOR = { __type__: 'Color4', r: 0.7, g: 0.34, b: 0.16, a: 1 } as const;
/** 方块基础色 */
const CUBE_COLOR = { __type__: 'Color4', r: 0.22, g: 0.45, b: 0.72, a: 1 } as const;
/** 描边颜色（近黑，略带紫） */
const OUTLINE_COLOR = { __type__: 'Color4', r: 0.04, g: 0.03, b: 0.06, a: 1 } as const;

const view: View = {
    __type__: 'View',
    canvas: webgpuCanvas,
    root: {
        __type__: 'Object3D',
        name: 'Untitled',
        components: [{
            __type__: 'Scene',
            background: { __type__: 'Color4', r: 0.11, g: 0.12, b: 0.15, a: 1.0 },
            ambientColor: { __type__: 'Color4', r: 1, g: 1, b: 1, a: 0.25 },
        }],
        children: [camera = {
            __type__: 'Object3D',
            name: 'Main Camera',
            position: { x: 0, y: 0.4, z: 9 },
            components: [{ __type__: 'PerspectiveCamera' }],
        }, {
            __type__: 'Object3D',
            name: 'light',
            // 光源方向 = 本地 -Z；让光从右上前方斜照，色阶分界不会被正面光冲淡
            rotation: { x: -0.75, y: 0.55, z: 0 },
            components: [{
                __type__: 'DirectionalLight',
                intensity: 1.4,
                color: { __type__: 'Color3', r: 1, g: 0.97, b: 0.9 },
            }],
        }, {
            // ---- 左：Toon 球（含描边子节点）----
            __type__: 'Object3D',
            name: 'toon-sphere',
            position: { x: -2.3, y: 1.1, z: 0 },
            components: [{
                __type__: 'MeshRenderer',
                geometry: { __type__: 'SphereGeometry', radius: 1.1, segmentsW: 48, segmentsH: 32 },
                material: {
                    __type__: 'ToonMaterial',
                    uniforms: {
                        u_diffuse: BASE_COLOR,
                        u_toonBands: 3,
                        u_toonThreshold0: 0.3,
                        u_toonThreshold1: 0.65,
                        u_specularMode: 1,
                        u_specularThreshold: 0.8,
                        u_specular: { __type__: 'Color4', r: 0.9, g: 0.9, b: 0.9, a: 1 },
                        u_glossiness: 40,
                        u_rimColor: { __type__: 'Color4', r: 1, g: 0.86, b: 0.62, a: 1 },
                        u_rimPower: 3.5,
                        u_rimStrength: 0.35,
                    },
                },
            }],
            children: [{
                __type__: 'Object3D',
                name: 'toon-sphere-outline',
                components: [{
                    __type__: 'MeshRenderer',
                    geometry: { __type__: 'SphereGeometry', radius: 1.1, segmentsW: 48, segmentsH: 32 },
                    material: {
                        __type__: 'ToonOutlineMaterial',
                        uniforms: { u_outlineColor: OUTLINE_COLOR, u_outlineWidth: 0.045 },
                    },
                }],
            }],
        }, {
            // ---- 右：同参数 StandardMaterial 对照 ----
            __type__: 'Object3D',
            name: 'standard-sphere',
            position: { x: 2.3, y: 1.1, z: 0 },
            components: [{
                __type__: 'MeshRenderer',
                geometry: { __type__: 'SphereGeometry', radius: 1.1, segmentsW: 48, segmentsH: 32 },
                material: {
                    __type__: 'StandardMaterial',
                    uniforms: {
                        u_diffuse: BASE_COLOR,
                        u_specular: { __type__: 'Color4', r: 0.35, g: 0.35, b: 0.35, a: 1 },
                        u_glossiness: 40,
                    },
                },
            }],
        }, {
            // ---- 左下：Toon 方块（含描边，验证硬边几何）----
            __type__: 'Object3D',
            name: 'toon-cube',
            position: { x: -2.3, y: -1.35, z: 0 },
            // 稍微转向，让两个面分别落在 2 档的两侧（一个亮面、一个暗面）
            rotation: { x: 0, y: 0.55, z: 0 },
            components: [{
                __type__: 'MeshRenderer',
                geometry: { __type__: 'CubeGeometry', width: 1.5, height: 1.5, depth: 1.5 },
                material: {
                    __type__: 'ToonMaterial',
                    uniforms: {
                        u_diffuse: CUBE_COLOR,
                        u_toonBands: 2,
                        u_toonThreshold0: 0.5,
                        u_specularMode: 0,
                    },
                },
            }],
            children: [{
                __type__: 'Object3D',
                name: 'toon-cube-outline',
                components: [{
                    __type__: 'MeshRenderer',
                    geometry: { __type__: 'CubeGeometry', width: 1.5, height: 1.5, depth: 1.5 },
                    material: {
                        __type__: 'ToonOutlineMaterial',
                        uniforms: { u_outlineColor: OUTLINE_COLOR, u_outlineWidth: 0.05 },
                    },
                }],
            }],
        }, {
            // ---- 右下：StandardMaterial 方块对照 ----
            __type__: 'Object3D',
            name: 'standard-cube',
            position: { x: 2.3, y: -1.35, z: 0 },
            rotation: { x: 0, y: 0.55, z: 0 },
            components: [{
                __type__: 'MeshRenderer',
                geometry: { __type__: 'CubeGeometry', width: 1.5, height: 1.5, depth: 1.5 },
                material: {
                    __type__: 'StandardMaterial',
                    uniforms: {
                        u_diffuse: CUBE_COLOR,
                    },
                },
            }],
        }],
    },
};

const viewLogic = logic(view);

// 相机看向两列物体的中间位置
logic(camera).lookAt({ x: 0, y: -0.1, z: 0 });

ticker.onframe(() => { webgpu.submit(viewLogic.submit); });
