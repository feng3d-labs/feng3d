import { WebGPU } from '@feng3d/webgpu';
import { loadGltfFromUrl } from '@feng3d/addons';
import { logic, reactive, View, ticker } from 'feng3d';

/**
 * glTF PBR 材质与 sampler 验收页。
 *
 * 使用 Khronos `TextureSettingsTest.glb`：五个测试框分别覆盖 REPEAT / CLAMP_TO_EDGE /
 * MIRRORED_REPEAT 与单双面。`?legacy-sampler=1` 只用于生成“改前”对照截图，
 * 会移除本轮新增的材质级 sampler，保留其余材质参数。
 */
const params = new URLSearchParams(location.search);
const compareMetallic = params.get('asset') === 'metallic';
const modelUrl = compareMetallic ? '/CompareMetallic.glb' : '/TextureSettingsTest.glb';
const legacySampler = params.has('legacy-sampler');
const legacyPbr = params.has('legacy-pbr');
const result = await loadGltfFromUrl(modelUrl);

if (legacySampler)
{
    for (const primitive of result.primitives)
    {
        const material = reactive(primitive.material) as { samplers?: unknown };
        material.samplers = undefined;
    }
}

if (legacyPbr)
{
    for (const primitive of result.primitives)
    {
        const material = reactive(primitive.material) as { pbr?: boolean; linearLighting?: boolean };
        material.pbr = false;
        material.linearLighting = false;
    }
}

let minX = Infinity;
let minY = Infinity;
let minZ = Infinity;
let maxX = -Infinity;
let maxY = -Infinity;
let maxZ = -Infinity;

for (const primitive of result.primitives)
{
    const positions = primitive.geometry.positions || [];
    for (let i = 0; i < positions.length; i += 3)
    {
        minX = Math.min(minX, positions[i]);
        minY = Math.min(minY, positions[i + 1]);
        minZ = Math.min(minZ, positions[i + 2]);
        maxX = Math.max(maxX, positions[i]);
        maxY = Math.max(maxY, positions[i + 1]);
        maxZ = Math.max(maxZ, positions[i + 2]);
    }
}

const center = { x: (minX + maxX) / 2, y: (minY + maxY) / 2, z: (minZ + maxZ) / 2 };
const width = Math.max(maxX - minX, 1);
const height = Math.max(maxY - minY, 1);
const depth = Math.max(maxZ - minZ, 1);

const canvas = document.getElementById('webgpu') as HTMLCanvasElement;
canvas.width = Math.max(1, Math.floor(canvas.clientWidth * devicePixelRatio));
canvas.height = Math.max(1, Math.floor(canvas.clientHeight * devicePixelRatio));
const aspect = canvas.width / canvas.height;
const verticalFov = Math.PI / 4;
const visibleHeight = Math.max(height, width / aspect);
const distance = (visibleHeight / (2 * Math.tan(verticalFov / 2))) * 1.5 + depth;

const webgpu = await new WebGPU().init();
const view: View = {
    __type__: 'View',
    canvas,
    root: {
        __type__: 'Object3D',
        name: 'glTF PBR sampler test',
        components: [{
            __type__: 'Scene',
            background: { __type__: 'Color4', r: 0.08, g: 0.09, b: 0.11, a: 1 },
            ambientColor: { __type__: 'Color4', r: 0.55, g: 0.55, b: 0.55, a: 1 },
        }],
        children: [
            {
                __type__: 'Object3D',
                name: 'Main Camera',
                position: { x: center.x, y: center.y, z: maxZ + distance },
                components: [
                    {
                        __type__: 'PerspectiveCamera',
                        fov: 45,
                        aspect,
                        near: 0.01,
                        far: Math.max(1000, distance * 10),
                    },
                ],
            },
            {
                __type__: 'Object3D',
                name: 'dirLight',
                position: { x: center.x + 1, y: center.y + 2, z: maxZ + 3 },
                components: [{
                    __type__: 'DirectionalLight',
                    color: { __type__: 'Color3', r: 1, g: 1, b: 1 },
                    intensity: 3,
                }],
            },
            result.root,
        ],
    },
};

const viewLogic = logic(view);
(window as unknown as {
    __gltfPbrDemo: {
        readonly ready: boolean;
        readonly asset: string;
        readonly legacySampler: boolean;
        readonly legacyPbr: boolean;
        readonly primitives: number;
        readonly bounds: { readonly min: { x: number; y: number; z: number }; readonly max: { x: number; y: number; z: number } };
        readonly distance: number;
    };
}).__gltfPbrDemo = {
    ready: true,
    asset: compareMetallic ? 'CompareMetallic' : 'TextureSettingsTest',
    legacySampler,
    legacyPbr,
    primitives: result.primitives.length,
    bounds: {
        min: { x: minX, y: minY, z: minZ },
        max: { x: maxX, y: maxY, z: maxZ },
    },
    distance,
};

ticker.onframe(() =>
{
    webgpu.submit(viewLogic.submit);
});
