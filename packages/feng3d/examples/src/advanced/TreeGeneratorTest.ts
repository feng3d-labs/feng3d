import { logic, ticker, View } from 'feng3d';
import type { CustomGeometry } from 'feng3d';
import { WebGPU } from '@feng3d/webgpu';
import { generateTree } from '@feng3d/addons';
import type { TreeMeshData } from '@feng3d/addons';

/**
 * 程序化树生成示例（issue #130 阶段 1）。
 *
 * 左侧：`TreeGenerator` 按 seed 生成的一棵树（树干 + 分支锥台 + 八面体叶簇）。
 * 右侧：用内置 `CylinderGeometry` + `SphereGeometry` 搭出的静态对照树。
 * 两棵树共用方向光 + 环境光，便于直接比较“程序化几何”和“手搭静态几何”。
 *
 * 页面暴露 `window.__treeGeneratorDemo`，供自动化验收读取统计与确定性校验。
 */

const PARAMS = {
    seed: 130,
    height: 12,
    trunkRadius: 0.5,
    branchLevels: 3,
    branchesPerLevel: 3,
    branchAngle: 0.5,
    branchAngleJitter: 0.1,
    branchLengthRatio: 0.7,
    branchLengthJitter: 0.08,
    branchRadiusRatio: 0.68,
    upwardBias: 0.65,
    bend: 0.14,
    radialSegments: 6,
    lengthSegments: 3,
    leafDensity: 1,
    leafSize: 0.85,
    leavesPerCluster: 4,
};

/** `TreeMeshData` → `CustomGeometry` 需要的只读数字数组。 */
function toCustomGeometry(mesh: TreeMeshData): CustomGeometry
{
    const vertexCount = mesh.positions.length / 3;

    return {
        __type__: 'CustomGeometry',
        positions: Array.from(mesh.positions),
        normals: Array.from(mesh.normals),
        uvs: Array.from(mesh.uvs),
        // StandardMaterial 的片元最终乘以顶点色；CustomGeometry 缺省 a_color 会被 WebGPU
        // 零填充导致整棵树变黑，这里显式补白色顶点色。
        colors: new Array(vertexCount * 4).fill(1),
        indices: Array.from(mesh.indices),
    };
}

const generated = generateTree(PARAMS);
const regenerated = generateTree(PARAMS);
const deterministic = JSON.stringify(Array.from(generated.woodMesh.positions)) === JSON.stringify(Array.from(regenerated.woodMesh.positions));

const woodMaterial = {
    __type__: 'StandardMaterial' as const,
    uniforms: {
        u_diffuse: { __type__: 'Color4' as const, r: 0.58, g: 0.4, b: 0.24, a: 1 },
        u_specular: { __type__: 'Color4' as const, r: 0.08, g: 0.08, b: 0.08, a: 1 },
        u_glossiness: 8,
    },
};

const leafMaterial = {
    __type__: 'StandardMaterial' as const,
    uniforms: {
        u_diffuse: { __type__: 'Color4' as const, r: 0.3, g: 0.62, b: 0.24, a: 1 },
        u_specular: { __type__: 'Color4' as const, r: 0.06, g: 0.1, b: 0.06, a: 1 },
        u_glossiness: 4,
        u_emissive: { __type__: 'Color4' as const, r: 0.02, g: 0.05, b: 0.02, a: 1 },
    },
};

const controlWoodMaterial = {
    __type__: 'StandardMaterial' as const,
    uniforms: {
        u_diffuse: { __type__: 'Color4' as const, r: 0.55, g: 0.45, b: 0.34, a: 1 },
        u_glossiness: 8,
    },
};

const controlLeafMaterial = {
    __type__: 'StandardMaterial' as const,
    uniforms: {
        u_diffuse: { __type__: 'Color4' as const, r: 0.45, g: 0.65, b: 0.32, a: 1 },
        u_glossiness: 4,
    },
};

const status = document.getElementById('status') as HTMLDivElement;
status.innerHTML = [
    `<b>TreeGenerator</b>（seed ${PARAMS.seed}，确定性 ${deterministic ? '✓' : '✗'}）`,
    `分支 ${generated.stats.branchCount} · 木头顶点 ${generated.stats.vertexCount} · 三角形 ${generated.stats.triangleCount}`,
    `叶簇 ${generated.stats.leafClusterCount} · 叶子顶点 ${generated.stats.leafVertexCount}`,
    '左：程序化生成 | 右：Cylinder + Sphere 静态对照',
].join('<br>');

const webgpuCanvas = document.getElementById('webgpu') as HTMLCanvasElement;
const webgpu = await new WebGPU().init();

const view: View = {
    __type__: 'View',
    canvas: webgpuCanvas,
    root: {
        __type__: 'Object3D',
        name: 'TreeGeneratorTest',
        components: [{
            __type__: 'Scene',
            background: { __type__: 'Color4', r: 0.09, g: 0.11, b: 0.14, a: 1 },
            ambientColor: { __type__: 'Color4', r: 0.55, g: 0.57, b: 0.62, a: 1 },
        }],
        children: [{
            __type__: 'Object3D',
            name: 'Main Camera',
            position: { x: 0, y: 20, z: 56.5 },
            components: [{
                __type__: 'PerspectiveCamera',
                fov: 45,
            }, {
                __type__: 'OrbitControls',
                target: { x: 0, y: 14, z: 0 },
                // 显式给出球坐标：OrbitControls 初始化时从 position 推断的路径在本仓
                // 依赖组件 init 顺序，未指定时可能落回默认 distance=5 导致画面空白。
                distance: 56.82,
                tiltAngle: 1.4653,
                panAngle: 0,
                autoRotate: false,
            }],
        }, {
            __type__: 'Object3D',
            name: 'sun',
            position: { x: 18, y: 32, z: 20 },
            components: [{
                __type__: 'DirectionalLight',
                color: { __type__: 'Color3', r: 1, g: 0.97, b: 0.9 },
                intensity: 1,
            }],
        }, {
            __type__: 'Object3D',
            name: 'ground',
            position: { x: 0, y: -0.05, z: 0 },
            components: [{
                __type__: 'MeshRenderer',
                geometry: { __type__: 'PlaneGeometry', width: 120, height: 120, segmentsW: 1, segmentsH: 1, yUp: true },
                material: {
                    __type__: 'ColorMaterial',
                    uniforms: { u_diffuseInput: { __type__: 'Color4', r: 0.24, g: 0.3, b: 0.2, a: 1 } },
                },
            }],
        }, {
            __type__: 'Object3D',
            name: 'generated-tree',
            position: { x: -7, y: 0, z: 0 },
            children: [{
                __type__: 'Object3D',
                name: 'wood',
                components: [{
                    __type__: 'MeshRenderer',
                    geometry: toCustomGeometry(generated.woodMesh),
                    material: woodMaterial,
                }],
            }, {
                __type__: 'Object3D',
                name: 'leaves',
                components: [{
                    __type__: 'MeshRenderer',
                    geometry: toCustomGeometry(generated.leafMesh),
                    material: leafMaterial,
                }],
            }],
        }, {
            __type__: 'Object3D',
            name: 'static-reference',
            position: { x: 8, y: 0, z: 0 },
            children: [{
                __type__: 'Object3D',
                name: 'reference-trunk',
                position: { x: 0, y: 6.5, z: 0 },
                components: [{
                    __type__: 'MeshRenderer',
                    geometry: { __type__: 'CylinderGeometry', topRadius: 0.34, bottomRadius: 0.55, height: 13, segmentsW: 10, segmentsH: 1, yUp: true },
                    material: controlWoodMaterial,
                }],
            }, {
                __type__: 'Object3D',
                name: 'reference-crown',
                position: { x: 0, y: 14.5, z: 0 },
                components: [{
                    __type__: 'MeshRenderer',
                    geometry: { __type__: 'SphereGeometry', radius: 3.6, segmentsW: 14, segmentsH: 10, yUp: true },
                    material: controlLeafMaterial,
                }],
            }, {
                __type__: 'Object3D',
                name: 'reference-branch-left',
                position: { x: -1.8, y: 10, z: 0 },
                rotation: { x: 0, y: 0, z: 0.9 },
                components: [{
                    __type__: 'MeshRenderer',
                    geometry: { __type__: 'ConeGeometry', topRadius: 0.04, bottomRadius: 0.24, height: 3.4, yUp: true },
                    material: controlWoodMaterial,
                }],
            }, {
                __type__: 'Object3D',
                name: 'reference-branch-right',
                position: { x: 1.8, y: 10, z: 0 },
                rotation: { x: 0, y: 0, z: -0.9 },
                components: [{
                    __type__: 'MeshRenderer',
                    geometry: { __type__: 'ConeGeometry', topRadius: 0.04, bottomRadius: 0.24, height: 3.4, yUp: true },
                    material: controlWoodMaterial,
                }],
            }],
        }],
    },
};
const viewLogic = logic(view);

(window as unknown as { __treeGeneratorDemo?: unknown }).__treeGeneratorDemo = {
    ready: true,
    seed: PARAMS.seed,
    deterministic,
    stats: generated.stats,
    segmentCount: generated.segments.length,
    leafPositions: generated.leafClusters.slice(0, 8).map((cluster) => cluster.position),
    /** 手动提交一帧（无头验收环境里 rAF 可能被节流，用它与 ticker 无关地抓稳定画面） */
    render: () => webgpu.submit(viewLogic.submit),
};

// 首帧立即提交一次，避免后台标签页 rAF 被节流时画布长时间空白
webgpu.submit(viewLogic.submit);

ticker.onframe(() =>
{
    webgpu.submit(viewLogic.submit);
});
