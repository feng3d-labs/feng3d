import GUI from 'lil-gui';
import { type Color4, type Object3D, logic, reactive, ticker, View } from 'feng3d';
import { WebGPU } from '@feng3d/webgpu';
import type { WaterMaterial, WaterUniforms } from 'feng3d';

/**
 * 水面效果示例（issue #47 阶段 1）。
 *
 * 一个水平水面平面 + 纯色天空背景 + lil-gui 参数面板。水面由 WaterMaterial 渲染：
 * 程序化波浪法线、菲涅耳反射、深浅水色混合、太阳高光。**没有真实反射 / 折射与深度纹理**，
 * 限制与阶段 2 规划见 `docs/WATER_EFFECT.md`。
 *
 * 时间由这里驱动（每帧写 `u_waveTime`），材质本身不读时钟——暂停时水面冻结。
 */

const webgpuCanvas = document.getElementById('webgpu') as HTMLCanvasElement;
const webgpu = await new WebGPU().init();

/** 把 GUI 的 `#rrggbb` 转成引擎的纯数据 Color4 */
function hexToColor4(hex: string): Color4
{
    const value = parseInt(hex.slice(1), 16);

    return {
        __type__: 'Color4',
        r: ((value >> 16) & 0xff) / 255,
        g: ((value >> 8) & 0xff) / 255,
        b: (value & 0xff) / 255,
        a: 1,
    };
}

/** 水面参数（与材质默认值保持一致；面板直接改它并经 reactive 写入材质） */
const uniforms: WaterUniforms = {
    u_shallowColor: { __type__: 'Color4', r: 0.18, g: 0.52, b: 0.56, a: 1 },
    u_deepColor: { __type__: 'Color4', r: 0.015, g: 0.075, b: 0.16, a: 1 },
    u_horizonColor: { __type__: 'Color4', r: 0.62, g: 0.76, b: 0.9, a: 1 },
    u_skyColor: { __type__: 'Color4', r: 0.2, g: 0.42, b: 0.8, a: 1 },
    u_sunColor: { __type__: 'Color4', r: 1, g: 0.96, b: 0.84, a: 1 },
    u_sunDirection: { __type__: 'Vector3', x: 0.35, y: 0.82, z: 0.3 },
    u_waveDirection: { __type__: 'Vector2', x: 1, y: 0.25 },
    u_waveTime: 0,
    u_waveSpeed: 1.4,
    u_waveAmplitude: 0.35,
    u_waveLength: 7,
    u_fresnelBias: 0.06,
    u_fresnelPower: 4,
    u_fadeDistance: 180,
    u_specularPower: 96,
    u_specularIntensity: 0.9,
};
const r_uniforms = reactive(uniforms);

const waterMaterial: WaterMaterial = {
    __type__: 'WaterMaterial',
    name: 'water',
    uniforms,
};

let cameraEntity: Object3D;

const view: View = {
    __type__: 'View',
    canvas: webgpuCanvas,
    root: {
        __type__: 'Object3D',
        name: 'WaterScene',
        components: [{
            __type__: 'Scene',
            // 简单的天空背景（阶段 1 不做天空盒；水面的天空反射用 u_skyColor / u_horizonColor 近似）
            background: { __type__: 'Color4', r: 0.42, g: 0.6, b: 0.82, a: 1 },
        }],
        children: [cameraEntity = {
            __type__: 'Object3D',
            name: 'Main Camera',
            position: { x: 0, y: 24, z: 58 },
            components: [{
                __type__: 'PerspectiveCamera',
                fov: 45,
                near: 0.1,
                far: 2000,
            }],
        }, {
            __type__: 'Object3D',
            name: 'Water',
            components: [{
                __type__: 'MeshRenderer',
                geometry: { __type__: 'PlaneGeometry', width: 260, height: 260, segmentsW: 64, segmentsH: 64, yUp: true },
                material: waterMaterial,
            }],
        }],
    },
};
const viewLogic = logic(view);

// 固定机位：俯视水面中心（阶段 1 的验收重点是着色效果，不引入相机交互）
logic(cameraEntity).lookAt({ x: 0, y: 0, z: 0 });

// ---- 参数面板 ----
const settings = {
    waveSpeed: 1.4,
    waveAmplitude: 0.35,
    waveLength: 7,
    directionX: 1,
    directionY: 0.25,
    fresnelPower: 4,
    fadeDistance: 180,
    shallowColor: '#2e858f',
    deepColor: '#041329',
    skyColor: '#336bcc',
    paused: false,
};

/** 方向 / 颜色是复合值：面板改动时整体替换成新的纯数据字面量（触发响应式失效） */
function applyVectorAndColors(): void
{
    r_uniforms.u_waveDirection = { __type__: 'Vector2', x: settings.directionX, y: settings.directionY };
    r_uniforms.u_shallowColor = hexToColor4(settings.shallowColor);
    r_uniforms.u_deepColor = hexToColor4(settings.deepColor);
    r_uniforms.u_skyColor = hexToColor4(settings.skyColor);
}

const gui = new GUI({ title: '水面参数' });

gui.add(settings, 'waveSpeed', 0, 4, 0.01).name('波速').onChange((value: number) => { r_uniforms.u_waveSpeed = value; });
gui.add(settings, 'waveAmplitude', 0, 1, 0.01).name('振幅').onChange((value: number) => { r_uniforms.u_waveAmplitude = value; });
gui.add(settings, 'waveLength', 2, 24, 0.1).name('波长').onChange((value: number) => { r_uniforms.u_waveLength = value; });
gui.add(settings, 'directionX', -1, 1, 0.01).name('方向 X').onChange(applyVectorAndColors);
gui.add(settings, 'directionY', -1, 1, 0.01).name('方向 Z').onChange(applyVectorAndColors);
gui.add(settings, 'fresnelPower', 1, 12, 0.1).name('菲涅耳指数').onChange((value: number) => { r_uniforms.u_fresnelPower = value; });
gui.add(settings, 'fadeDistance', 20, 400, 1).name('深浅渐隐距离').onChange((value: number) => { r_uniforms.u_fadeDistance = value; });
gui.addColor(settings, 'shallowColor').name('浅水色').onChange(applyVectorAndColors);
gui.addColor(settings, 'deepColor').name('深水色').onChange(applyVectorAndColors);
gui.addColor(settings, 'skyColor').name('天空色').onChange(applyVectorAndColors);
gui.add(settings, 'paused').name('暂停');

// ---- 时间驱动 ----
let elapsed = 0;

ticker.onframe((interval: number) =>
{
    if (!settings.paused)
    {
        elapsed += interval / 1000;
        r_uniforms.u_waveTime = elapsed;
    }
    webgpu.submit(viewLogic.submit);
});
