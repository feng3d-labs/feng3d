import { WebGPU } from '@feng3d/webgpu';
import { forwardRenderer, logic, reactive, ticker } from 'feng3d';
import type { Camera, Object3D, Scene, View } from 'feng3d';

/**
 * ForwardRenderer 实例合批验证页（issue #128 阶段 2）。
 *
 * 64 个立方体共享同一材质与几何：关闭合批时每个对象独立 draw，开启后合并为一次
 * instanced draw。HUD 同时显示 draw call、实例数、实例批与回退数，便于视觉和统计对照。
 *
 * URL 参数：
 * - `?batch=0` 以关闭合批启动，用于 before/after 截图；
 * - 默认开启合批。
 */

const params = new URLSearchParams(location.search);
const staticMode = params.get('static') === '1';
forwardRenderer.batchingEnabled = params.get('batch') !== '0';

const canvas = document.getElementById('webgpu') as HTMLCanvasElement;
const statsElement = document.getElementById('stats') as HTMLDivElement;
const toggleButton = document.getElementById('toggle') as HTMLButtonElement;
const webgpu = await new WebGPU().init();

const geometry = { __type__: 'CubeGeometry' } as const;
const material = {
    __type__: 'ColorMaterial',
    uniforms: {
        u_diffuseInput: { __type__: 'Color4', r: 0.24, g: 0.68, b: 0.92, a: 1 },
    },
} as const;

const gridSize = 8;
const spacing = 1.05;
const cubes: Object3D[] = [];
for (let row = 0; row < gridSize; row++)
{
    for (let column = 0; column < gridSize; column++)
    {
        cubes.push({
            __type__: 'Object3D',
            name: `Cube_${row}_${column}`,
            position: {
                x: (column - (gridSize - 1) / 2) * spacing,
                y: (row - (gridSize - 1) / 2) * spacing,
                z: Math.sin((row + column) * 0.65) * 0.38,
            },
            rotation: {
                x: Math.sin(row * 0.7) * 0.18,
                y: Math.cos(column * 0.6) * 0.18,
                z: 0,
            },
            scale: { x: 0.42, y: 0.42, z: 0.42 },
            components: [{
                __type__: 'MeshRenderer',
                geometry,
                material,
            }],
        });
    }
}

const scene = {
    __type__: 'Scene',
    background: { __type__: 'Color4', r: 0.035, g: 0.055, b: 0.085, a: 1 },
} as const;
const camera = {
    __type__: 'PerspectiveCamera',
} as const;
const view: View = {
    __type__: 'View',
    canvas,
    root: {
        __type__: 'Object3D',
        name: 'RenderBatchScene',
        components: [scene],
        children: [{
            __type__: 'Object3D',
            name: 'Main Camera',
            position: { x: 0, y: 0, z: 12 },
            components: [camera],
        }, {
            __type__: 'Object3D',
            name: 'CubeGrid',
            rotation: { x: 0, y: 0, z: 0 },
            children: cubes,
        }],
    },
};
const viewLogic = logic(view);
const grid = view.root.children![1];

let frames = 0;
function updateHud()
{
    const stats = forwardRenderer.getBatchStats(scene as Scene, camera as Camera);
    if (!stats)
    {
        statsElement.textContent = '等待首帧统计…';

        return;
    }

    statsElement.textContent = `${stats.batchingEnabled ? '合批开启' : '合批关闭'}`
        + ` · draw ${stats.drawCalls}`
        + ` · 实例 ${stats.instances}`
        + ` · 实例批 ${stats.batchCount}`
        + ` · 回退 ${stats.fallbackObjects}`;
    toggleButton.textContent = stats.batchingEnabled ? '关闭合批' : '开启合批';
}

toggleButton.addEventListener('click', () =>
{
    forwardRenderer.batchingEnabled = !forwardRenderer.batchingEnabled;
    updateHud();
});

ticker.onframe(() =>
{
    if (!staticMode)
    {
        const rotation = grid.rotation as { readonly y: number };
        reactive(grid.rotation as { y: number }).y = rotation.y + 0.002;
    }

    webgpu.submit(viewLogic.submit);
    frames++;

    if (frames % 10 === 0) updateHud();
});

const host = window as unknown as {
    __renderBatchReady: boolean;
    __renderBatchStats: () => unknown;
    __renderBatchFrame: () => unknown;
};

host.__renderBatchFrame = () =>
{
    webgpu.submit(viewLogic.submit);
    frames++;
    updateHud();

    return host.__renderBatchStats();
};

host.__renderBatchStats = () =>
{
    const stats = forwardRenderer.getBatchStats(
        scene as Scene,
        camera as Camera,
    );

    return {
        ...stats,
        frames,
        batchingEnabled: forwardRenderer.batchingEnabled,
    };
};

host.__renderBatchFrame();

setTimeout(() =>
{
    updateHud();
    host.__renderBatchReady = true;
}, 1500);
