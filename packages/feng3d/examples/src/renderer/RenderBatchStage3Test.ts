import { WebGPU } from '@feng3d/webgpu';
import {
    batchRenderData,
    collectRenderData,
    createSameMaterialGeometryInstanceMergePlugin,
    forwardRenderer,
    getDefaultRenderSortPlugins,
    logic,
    renderBatchGroupSortPlugin,
    renderGeometrySortPlugin,
    renderMaterialSortPlugin,
    renderStateSortPlugin,
    ticker,
} from 'feng3d';
import type {
    Camera,
    RenderDataSource,
    RenderSortPlugin,
    Scene,
    View,
} from 'feng3d';
import type { RenderObject } from '@feng3d/webgpu';

/**
 * 渲染合批阶段 3 验证页（issue #128）。
 *
 * 页面用 12 个同几何立方体展示“同材质类型 + 参数容差内”的规划合批，再混入 4 个
 * 不同几何球体展示不可合批回退。HUD 展示规划前后的 draw call、实例数、批次数、
 * 回退数；实际 GPU 实例化物化依赖阶段 2（PR #1045），本页明确标注“计划”读数。
 *
 * URL 参数：
 * - `?batch=0` 以关闭合批计划启动；
 * - `?strategy=material|geometry|batch` 选择初始稳定排序策略；
 * - `?tolerance=0.02` 设置材质参数绝对容差。
 */

const params = new URLSearchParams(location.search);
const staticMode = params.get('static') === '1';
const canvas = document.getElementById('webgpu') as HTMLCanvasElement;
const statsElement = document.getElementById('stats') as HTMLDivElement;
const detailElement = document.getElementById('detail') as HTMLDivElement;
const toggleButton = document.getElementById('toggle') as HTMLButtonElement;
const strategySelect = document.getElementById('strategy') as HTMLSelectElement;
const toleranceInput = document.getElementById('tolerance') as HTMLInputElement;
const toleranceValue = document.getElementById('tolerance-value') as HTMLSpanElement;

strategySelect.value = params.get('strategy') ?? 'batch';
toleranceInput.value = params.get('tolerance') ?? '0.02';
toleranceValue.textContent = Number(toleranceInput.value).toFixed(3);
forwardRenderer.materialParameterTolerance = Number(toleranceInput.value);
forwardRenderer.batchingEnabled = params.get('batch') !== '0';

const webgpu = await new WebGPU().init();
const cubeGeometry = { __type__: 'CubeGeometry' } as const;
const sphereGeometry = { __type__: 'SphereGeometry' } as const;
const cubeMaterialA = {
    __type__: 'ColorMaterial',
    uniforms: {
        u_diffuseInput: { __type__: 'Color4', r: 0.16, g: 0.54, b: 0.82, a: 1 },
    },
} as const;
const cubeMaterialB = {
    __type__: 'ColorMaterial',
    uniforms: {
        u_diffuseInput: { __type__: 'Color4', r: 0.17, g: 0.55, b: 0.83, a: 1 },
    },
} as const;
const cubeMaterialC = {
    __type__: 'ColorMaterial',
    uniforms: {
        u_diffuseInput: { __type__: 'Color4', r: 0.175, g: 0.555, b: 0.835, a: 1 },
    },
} as const;
const sphereMaterialA = {
    __type__: 'ColorMaterial',
    uniforms: {
        u_diffuseInput: { __type__: 'Color4', r: 0.92, g: 0.32, b: 0.22, a: 1 },
    },
} as const;

const scene = {
    __type__: 'Scene',
    background: { __type__: 'Color4', r: 0.025, g: 0.04, b: 0.065, a: 1 },
} as const;
const camera = {
    __type__: 'PerspectiveCamera',
} as const;
const view: View = {
    __type__: 'View',
    canvas,
    root: {
        __type__: 'Object3D',
        name: 'RenderBatchStage3Scene',
        components: [scene],
        children: [{
            __type__: 'Object3D',
            name: 'Main Camera',
            position: { x: 0, y: 0.2, z: 13 },
            components: [camera],
        }, {
            __type__: 'Object3D',
            name: 'Tolerance Cubes',
            children: [{
                __type__: 'Object3D',
                name: 'Cube_A_0',
                position: { x: -3, y: 1.55, z: 0 },
                rotation: { x: 0.12, y: 0.18, z: 0 },
                scale: { x: 0.72, y: 0.72, z: 0.72 },
                components: [{ __type__: 'MeshRenderer', geometry: cubeGeometry, material: cubeMaterialA }],
            }, {
                __type__: 'Object3D',
                name: 'Cube_B_0',
                position: { x: -1, y: 1.55, z: 0 },
                rotation: { x: -0.08, y: 0.12, z: 0.04 },
                scale: { x: 0.72, y: 0.72, z: 0.72 },
                components: [{ __type__: 'MeshRenderer', geometry: cubeGeometry, material: cubeMaterialB }],
            }, {
                __type__: 'Object3D',
                name: 'Cube_C_0',
                position: { x: 1, y: 1.55, z: 0 },
                rotation: { x: 0.1, y: -0.16, z: -0.03 },
                scale: { x: 0.72, y: 0.72, z: 0.72 },
                components: [{ __type__: 'MeshRenderer', geometry: cubeGeometry, material: cubeMaterialC }],
            }, {
                __type__: 'Object3D',
                name: 'Cube_A_1',
                position: { x: 3, y: 1.55, z: 0 },
                rotation: { x: -0.14, y: 0.08, z: 0 },
                scale: { x: 0.72, y: 0.72, z: 0.72 },
                components: [{ __type__: 'MeshRenderer', geometry: cubeGeometry, material: cubeMaterialA }],
            }, {
                __type__: 'Object3D',
                name: 'Cube_B_1',
                position: { x: -3, y: -0.25, z: 0 },
                rotation: { x: 0.08, y: 0.14, z: 0.02 },
                scale: { x: 0.72, y: 0.72, z: 0.72 },
                components: [{ __type__: 'MeshRenderer', geometry: cubeGeometry, material: cubeMaterialB }],
            }, {
                __type__: 'Object3D',
                name: 'Cube_C_1',
                position: { x: -1, y: -0.25, z: 0 },
                rotation: { x: -0.1, y: -0.12, z: 0.03 },
                scale: { x: 0.72, y: 0.72, z: 0.72 },
                components: [{ __type__: 'MeshRenderer', geometry: cubeGeometry, material: cubeMaterialC }],
            }, {
                __type__: 'Object3D',
                name: 'Cube_A_2',
                position: { x: 1, y: -0.25, z: 0 },
                rotation: { x: 0.16, y: 0.06, z: -0.04 },
                scale: { x: 0.72, y: 0.72, z: 0.72 },
                components: [{ __type__: 'MeshRenderer', geometry: cubeGeometry, material: cubeMaterialA }],
            }, {
                __type__: 'Object3D',
                name: 'Cube_B_2',
                position: { x: 3, y: -0.25, z: 0 },
                rotation: { x: -0.06, y: 0.2, z: 0 },
                scale: { x: 0.72, y: 0.72, z: 0.72 },
                components: [{ __type__: 'MeshRenderer', geometry: cubeGeometry, material: cubeMaterialB }],
            }, {
                __type__: 'Object3D',
                name: 'Cube_C_2',
                position: { x: -3, y: -2.05, z: 0 },
                rotation: { x: 0.12, y: -0.1, z: 0.03 },
                scale: { x: 0.72, y: 0.72, z: 0.72 },
                components: [{ __type__: 'MeshRenderer', geometry: cubeGeometry, material: cubeMaterialC }],
            }, {
                __type__: 'Object3D',
                name: 'Cube_A_3',
                position: { x: -1, y: -2.05, z: 0 },
                rotation: { x: -0.12, y: 0.1, z: -0.02 },
                scale: { x: 0.72, y: 0.72, z: 0.72 },
                components: [{ __type__: 'MeshRenderer', geometry: cubeGeometry, material: cubeMaterialA }],
            }, {
                __type__: 'Object3D',
                name: 'Cube_B_3',
                position: { x: 1, y: -2.05, z: 0 },
                rotation: { x: 0.05, y: 0.15, z: 0 },
                scale: { x: 0.72, y: 0.72, z: 0.72 },
                components: [{ __type__: 'MeshRenderer', geometry: cubeGeometry, material: cubeMaterialB }],
            }, {
                __type__: 'Object3D',
                name: 'Cube_C_3',
                position: { x: 3, y: -2.05, z: 0 },
                rotation: { x: -0.1, y: -0.18, z: 0.02 },
                scale: { x: 0.72, y: 0.72, z: 0.72 },
                components: [{ __type__: 'MeshRenderer', geometry: cubeGeometry, material: cubeMaterialC }],
            }],
        }, {
            __type__: 'Object3D',
            name: 'Fallback Spheres',
            children: [{
                __type__: 'Object3D',
                name: 'Sphere_A',
                position: { x: -4.8, y: 0, z: -2.2 },
                scale: { x: 0.42, y: 0.42, z: 0.42 },
                components: [{ __type__: 'MeshRenderer', geometry: sphereGeometry, material: cubeMaterialA }],
            }, {
                __type__: 'Object3D',
                name: 'Sphere_B',
                position: { x: -1.6, y: 0, z: -2.2 },
                scale: { x: 0.42, y: 0.42, z: 0.42 },
                components: [{ __type__: 'MeshRenderer', geometry: sphereGeometry, material: cubeMaterialB }],
            }, {
                __type__: 'Object3D',
                name: 'Sphere_C',
                position: { x: 1.6, y: 0, z: -2.2 },
                scale: { x: 0.42, y: 0.42, z: 0.42 },
                components: [{ __type__: 'MeshRenderer', geometry: sphereGeometry, material: cubeMaterialC }],
            }, {
                __type__: 'Object3D',
                name: 'Sphere_D',
                position: { x: 4.8, y: 0, z: -2.2 },
                scale: { x: 0.42, y: 0.42, z: 0.42 },
                components: [{ __type__: 'MeshRenderer', geometry: sphereGeometry, material: sphereMaterialA }],
            }],
        }],
    },
};
const viewLogic = logic(view);
const planRenderObject = { pipeline: {} } as RenderObject;
const planSources: readonly RenderDataSource[] = [{
    id: 'Cube_A_0',
    renderObject: planRenderObject,
    materialKey: 'cube-material-a',
    geometryKey: 'cube-geometry',
    materialTypeKey: 'ColorMaterial',
    materialParameters: { tint: [0.16, 0.54, 0.82], roughness: 0.62 },
    stateKey: 'opaque',
}, {
    id: 'Cube_B_0',
    renderObject: planRenderObject,
    materialKey: 'cube-material-b',
    geometryKey: 'cube-geometry',
    materialTypeKey: 'ColorMaterial',
    materialParameters: { tint: [0.17, 0.55, 0.83], roughness: 0.625 },
    stateKey: 'opaque',
}, {
    id: 'Cube_C_0',
    renderObject: planRenderObject,
    materialKey: 'cube-material-c',
    geometryKey: 'cube-geometry',
    materialTypeKey: 'ColorMaterial',
    materialParameters: { tint: [0.175, 0.555, 0.835], roughness: 0.63 },
    stateKey: 'opaque',
}, {
    id: 'Cube_A_1',
    renderObject: planRenderObject,
    materialKey: 'cube-material-a',
    geometryKey: 'cube-geometry',
    materialTypeKey: 'ColorMaterial',
    materialParameters: { tint: [0.16, 0.54, 0.82], roughness: 0.62 },
    stateKey: 'opaque',
}, {
    id: 'Cube_B_1',
    renderObject: planRenderObject,
    materialKey: 'cube-material-b',
    geometryKey: 'cube-geometry',
    materialTypeKey: 'ColorMaterial',
    materialParameters: { tint: [0.17, 0.55, 0.83], roughness: 0.625 },
    stateKey: 'opaque',
}, {
    id: 'Cube_C_1',
    renderObject: planRenderObject,
    materialKey: 'cube-material-c',
    geometryKey: 'cube-geometry',
    materialTypeKey: 'ColorMaterial',
    materialParameters: { tint: [0.175, 0.555, 0.835], roughness: 0.63 },
    stateKey: 'opaque',
}, {
    id: 'Cube_A_2',
    renderObject: planRenderObject,
    materialKey: 'cube-material-a',
    geometryKey: 'cube-geometry',
    materialTypeKey: 'ColorMaterial',
    materialParameters: { tint: [0.16, 0.54, 0.82], roughness: 0.62 },
    stateKey: 'opaque',
}, {
    id: 'Cube_B_2',
    renderObject: planRenderObject,
    materialKey: 'cube-material-b',
    geometryKey: 'cube-geometry',
    materialTypeKey: 'ColorMaterial',
    materialParameters: { tint: [0.17, 0.55, 0.83], roughness: 0.625 },
    stateKey: 'opaque',
}, {
    id: 'Cube_C_2',
    renderObject: planRenderObject,
    materialKey: 'cube-material-c',
    geometryKey: 'cube-geometry',
    materialTypeKey: 'ColorMaterial',
    materialParameters: { tint: [0.175, 0.555, 0.835], roughness: 0.63 },
    stateKey: 'opaque',
}, {
    id: 'Cube_A_3',
    renderObject: planRenderObject,
    materialKey: 'cube-material-a',
    geometryKey: 'cube-geometry',
    materialTypeKey: 'ColorMaterial',
    materialParameters: { tint: [0.16, 0.54, 0.82], roughness: 0.62 },
    stateKey: 'opaque',
}, {
    id: 'Cube_B_3',
    renderObject: planRenderObject,
    materialKey: 'cube-material-b',
    geometryKey: 'cube-geometry',
    materialTypeKey: 'ColorMaterial',
    materialParameters: { tint: [0.17, 0.55, 0.83], roughness: 0.625 },
    stateKey: 'opaque',
}, {
    id: 'Cube_C_3',
    renderObject: planRenderObject,
    materialKey: 'cube-material-c',
    geometryKey: 'cube-geometry',
    materialTypeKey: 'ColorMaterial',
    materialParameters: { tint: [0.175, 0.555, 0.835], roughness: 0.63 },
    stateKey: 'opaque',
}, {
    id: 'Sphere_A',
    renderObject: planRenderObject,
    materialKey: 'cube-material-a',
    geometryKey: 'sphere-geometry-a',
    materialTypeKey: 'ColorMaterial',
    materialParameters: { tint: [0.16, 0.54, 0.82], roughness: 0.62 },
    stateKey: 'opaque',
}, {
    id: 'Sphere_B',
    renderObject: planRenderObject,
    materialKey: 'cube-material-b',
    geometryKey: 'sphere-geometry-b',
    materialTypeKey: 'ColorMaterial',
    materialParameters: { tint: [0.17, 0.55, 0.83], roughness: 0.625 },
    stateKey: 'opaque',
}, {
    id: 'Sphere_C',
    renderObject: planRenderObject,
    materialKey: 'cube-material-c',
    geometryKey: 'sphere-geometry-c',
    materialTypeKey: 'ColorMaterial',
    materialParameters: { tint: [0.175, 0.555, 0.835], roughness: 0.63 },
    stateKey: 'opaque',
}, {
    id: 'Sphere_D',
    renderObject: planRenderObject,
    materialKey: 'sphere-material-d',
    geometryKey: 'sphere-geometry-d',
    materialTypeKey: 'ColorMaterial',
    materialParameters: { tint: [0.92, 0.32, 0.22], roughness: 0.24 },
    stateKey: 'opaque',
}];
const planData = collectRenderData(planSources);

function getSortPlugins(): readonly RenderSortPlugin[]
{
    if (strategySelect.value === 'geometry') return [renderStateSortPlugin, renderGeometrySortPlugin, renderMaterialSortPlugin];
    if (strategySelect.value === 'material') return getDefaultRenderSortPlugins();

    return [renderBatchGroupSortPlugin];
}

function updateHud()
{
    const tolerance = Number(toleranceInput.value);
    forwardRenderer.materialParameterTolerance = tolerance;
    const batchEnabled = forwardRenderer.batchingEnabled;
    const mergePlugins = batchEnabled
        ? [createSameMaterialGeometryInstanceMergePlugin({ parameterTolerance: tolerance })]
        : [];
    const result = batchRenderData(planData, {
        sortPlugins: getSortPlugins(),
        mergePlugins,
    });
    const reduction = result.stats.drawCallBefore - result.stats.drawCallAfter;
    const actual = forwardRenderer.getBatchStats(scene as Scene, camera as Camera);
    const actualInput = actual?.inputObjects ?? planData.length;
    const actualDrawCalls = actual?.drawCalls ?? (batchEnabled ? result.stats.drawCallAfter : actualInput);
    const actualInstances = actual?.instances ?? actualInput;

    statsElement.textContent = `${batchEnabled ? '真实合批开启' : '真实合批关闭'}`
        + ` · 实际 draw ${actualInput} → ${actualDrawCalls}`
        + ` · 实例 ${actualInput} → ${actualInstances}`;
    detailElement.textContent = `实际批 ${actual?.batchCount ?? 0}`
        + ` · 实际回退 ${actual?.fallbackObjects ?? actualInput}`
        + ` · 计划 draw ${result.stats.drawCallBefore} → ${result.stats.drawCallAfter}`
        + ` · 计划批 ${result.stats.batchCount}`
        + ` · 计划回退 ${result.stats.fallbackCount}`
        + ` · 减少 draw ${reduction}`
        + ` · 容差 ${tolerance.toFixed(3)}`
        + ` · 策略 ${strategySelect.options[strategySelect.selectedIndex].text}`;
    toggleButton.textContent = batchEnabled ? '关闭合批' : '开启合批';
    toleranceValue.textContent = tolerance.toFixed(3);

    return {
        batchEnabled,
        strategy: strategySelect.value,
        tolerance,
        actualStats: actual,
        planStats: result.stats,
        ...result.stats,
    };
}

toggleButton.addEventListener('click', () =>
{
    forwardRenderer.batchingEnabled = !forwardRenderer.batchingEnabled;
    updateHud();
});
strategySelect.addEventListener('change', updateHud);
toleranceInput.addEventListener('input', () =>
{
    forwardRenderer.materialParameterTolerance = Number(toleranceInput.value);
    updateHud();
});

let frames = 0;
const cubeRow = view.root.children![1].children![0];
ticker.onframe(() =>
{
    if (!staticMode)
    {
        const rotation = cubeRow.rotation as { readonly y: number };
        (cubeRow.rotation as { y: number }).y = rotation.y + 0.0015;
    }

    webgpu.submit(viewLogic.submit);
    frames++;
});

const host = window as unknown as {
    __renderBatchStage3Ready: boolean;
    __renderBatchStage3Stats: () => unknown;
    __renderBatchStage3Frame: () => unknown;
};

host.__renderBatchStage3Frame = () =>
{
    webgpu.submit(viewLogic.submit);
    frames++;

    return {
        ...((updateHud() as object)),
        frames,
    };
};
host.__renderBatchStage3Stats = () => ({
    ...((updateHud() as object)),
    frames,
});

host.__renderBatchStage3Frame();
setTimeout(() =>
{
    updateHud();
    host.__renderBatchStage3Ready = true;
}, 900);
