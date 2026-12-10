import GUI from 'lil-gui';
import { WebGPU } from '@feng3d/webgpu';
import { logic, reactive, ticker, UnReadonly } from 'feng3d';
import type { Object3D, View } from 'feng3d';
// 副作用导入：显式触发 TrailRenderer 的 registerLogic / registerComponentType。
// 只用 `import type { TrailRenderer }` 会被 esbuild 整条擦除，组件不会被注册。
import '@feng3d/addons';
import type { TrailRenderer, TrailRendererLogic } from '@feng3d/addons';

/**
 * 拖尾（TrailRenderer）示例。
 *
 * 一个球沿三维 8 字 / 圆周轨迹移动，静止的拖尾宿主对象每帧读取球的世界位置，
 * 用 `TrailRenderer` 生成朝向相机的半透明条带。右侧面板可实时调宽度、朝向与开关，
 * 取消勾选「显示拖尾」即可对照「同一路径无拖尾」的效果。
 *
 * 关键结构：
 * - **移动对象**（球）只负责运动，不带任何拖尾组件；
 * - **拖尾宿主**（静止，位置为原点）上的 `TrailRenderer.target` 指向球——
 *   缓冲区存的是世界坐标，宿主自身不能移动，否则网格会被二次变换。
 */

const webgpuCanvas = document.getElementById('webgpu') as HTMLCanvasElement;
const webgpu = await new WebGPU().init();

/** 移动的球（先建对象，供拖尾组件按引用指向） */
const mover: Object3D = {
    __type__: 'Object3D',
    name: 'Mover',
    position: { x: 3, y: 1.5, z: 0 },
    components: [{
        __type__: 'MeshRenderer',
        geometry: { __type__: 'SphereGeometry', radius: 0.24, segmentsW: 20, segmentsH: 16 },
        material: {
            __type__: 'ColorMaterial',
            uniforms: { u_diffuseInput: { __type__: 'Color4', r: 1, g: 0.9, b: 0.7, a: 1 } },
        },
    }],
};

/** 拖尾组件数据（保留引用，供参数面板与示例逻辑读取 / 修改） */
const trail: TrailRenderer = {
    __type__: 'TrailRenderer',
    target: mover,
    maxPoints: 128,
    minDistance: 0.03,
    startWidth: 0.6,
    endWidth: 0.02,
    startColor: { __type__: 'Color4', r: 0.55, g: 1, b: 1, a: 0.95 },
    endColor: { __type__: 'Color4', r: 0.2, g: 0.25, b: 1, a: 0 },
    facing: 'billboard',
};

const view: View = {
    __type__: 'View',
    canvas: webgpuCanvas,
    root: {
        __type__: 'Object3D',
        name: 'Untitled',
        components: [{
            __type__: 'Scene',
            background: { __type__: 'Color4', r: 0.03, g: 0.04, b: 0.07, a: 1 },
        }],
        children: [{
            __type__: 'Object3D',
            name: 'Main Camera',
            position: { x: 0, y: 4.5, z: 11 },
            rotation: { x: -0.28, y: 0, z: 0 },
            components: [{ __type__: 'PerspectiveCamera' }],
        }, mover, {
            // 静止宿主：拖尾网格是全世界的，宿主自身不能移动
            __type__: 'Object3D',
            name: 'Trail',
            components: [trail],
        }],
    },
};

const viewLogic = logic(view);
const trailLogic = logic(trail) as TrailRendererLogic | null;

/** 参数面板：直接写回组件数据（只读接口经 UnReadonly 断言），下一帧生效 */
const writableTrail = reactive(trail) as UnReadonly<TrailRenderer>;
const gui = new GUI({ title: 'TrailRenderer' });
const settings = {
    get enabled() { return (trail.enabled ?? true) !== false; },
    set enabled(value: boolean) { writableTrail.enabled = value; },
    get startWidth() { return trail.startWidth ?? 0.55; },
    set startWidth(value: number) { writableTrail.startWidth = value; },
    get endWidth() { return trail.endWidth ?? 0; },
    set endWidth(value: number) { writableTrail.endWidth = value; },
    get facing() { return trail.facing ?? 'billboard'; },
    set facing(value: 'billboard' | 'up') { writableTrail.facing = value; },
};
gui.add(settings, 'enabled').name('显示拖尾（对照开关）');
gui.add(settings, 'startWidth', 0, 1.5, 0.01).name('头部宽度');
gui.add(settings, 'endWidth', 0, 1.5, 0.01).name('尾部宽度');
gui.add(settings, 'facing', ['billboard', 'up']).name('朝向模式');
gui.add({ clear: () => trailLogic?.clearTrail() }, 'clear').name('清空拖尾');

const r_mover = reactive(mover) as UnReadonly<Object3D>;
const startTime = performance.now();

ticker.onframe(() =>
{
    const seconds = (performance.now() - startTime) / 1000;

    // 圆周 + 上下起伏；ticker 回调里先移动，再 submit，确保本帧 update 读到新位置
    r_mover.position = {
        x: Math.cos(seconds * 1.4) * 3,
        y: 1.5 + Math.sin(seconds * 2.8) * 0.6,
        z: Math.sin(seconds * 1.4) * 3,
    };

    webgpu.submit(viewLogic.submit);
});
