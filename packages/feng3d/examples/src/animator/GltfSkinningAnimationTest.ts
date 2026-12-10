import { parseGLTF } from '@feng3d/addons';
import { WebGPU } from '@feng3d/webgpu';
import { findByName, logic, reactive, ticker, View } from 'feng3d';
import type { AnimationClipData, Object3D } from 'feng3d';

/**
 * issue #96 阶段 2 的内联 glTF 验收页。
 *
 * glTF 文档、buffer 与全部 accessor 都在本文件内生成，不依赖外部模型。
 * 两根骨骼驱动一条彩色带；按钮在 LINEAR 与 STEP 间切换，便于肉眼确认采样语义。
 */

const LEVELS = [0, 0.4, 0.8, 1.2, 1.6, 2];
const HALF_WIDTH = 0.35;
const JOINT_HEIGHT = 1;
const ANIMATION_SECONDS = 2;

function toBase64(bytes: Uint8Array): string
{
    let binary = '';
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);

    return btoa(binary);
}

function bytesOf(view: ArrayBufferView): Uint8Array
{
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}

function packSegments(segments: readonly Uint8Array[]): { bytes: Uint8Array; offsets: number[] }
{
    const bytes = new Uint8Array(segments.reduce((sum, segment) => sum + segment.length, 0));
    const offsets: number[] = [];
    let offset = 0;

    for (const segment of segments)
    {
        offsets.push(offset);
        bytes.set(segment, offset);
        offset += segment.length;
    }

    return { bytes, offsets };
}

/** 生成最小 glTF：蒙皮带、两根骨骼、一段 2 秒旋转变换动画。 */
function createInlineGltf(): string
{
    const positions: number[] = [];
    const joints: number[] = [];
    const weights: number[] = [];
    const indices: number[] = [];

    for (let level = 0; level < LEVELS.length; level++)
    {
        const y = LEVELS[level];
        for (const x of [-HALF_WIDTH, HALF_WIDTH])
        {
            positions.push(x, y, 0);
            joints.push(y > 1 ? 1 : 0, 0, 0, 0);
            if (y === 0.8)
            {
                weights.push(0.5, 0.5, 0, 0);
            }
            else
            {
                weights.push(y > 1 ? 0 : 1, y > 1 ? 1 : 0, 0, 0);
            }
        }
    }

    for (let level = 0; level < LEVELS.length - 1; level++)
    {
        const a = level * 2;
        const b = a + 1;
        const c = a + 2;
        const d = a + 3;
        indices.push(a, b, c, b, d, c);
    }

    const angles = [0, 0.9, 0];
    const quaternions: number[] = [];
    for (const angle of angles)
    {
        quaternions.push(0, 0, Math.sin(angle / 2), Math.cos(angle / 2));
    }
    const tipAngles = [0, -1.1, 0];
    const tipQuaternions: number[] = [];
    for (const angle of tipAngles)
    {
        tipQuaternions.push(0, 0, Math.sin(angle / 2), Math.cos(angle / 2));
    }

    const packed = [
        new Float32Array(positions),
        new Uint16Array(indices),
        new Uint8Array(joints),
        new Float32Array(weights),
        new Float32Array([
            1, 0, 0, 0,
            0, 1, 0, 0,
            0, 0, 1, 0,
            0, 0, 0, 1,
            1, 0, 0, 0,
            0, 1, 0, 0,
            0, 0, 1, 0,
            0, -JOINT_HEIGHT, 0, 1,
        ]),
        new Float32Array([0, 1, ANIMATION_SECONDS]),
        new Float32Array(quaternions),
        new Float32Array(tipQuaternions),
    ];
    const segments = packed.map(bytesOf);
    const { bytes, offsets } = packSegments(segments);
    const bufferViews = segments.map((segment, index) => ({
        buffer: 0,
        byteOffset: offsets[index],
        byteLength: segment.length,
    }));

    return JSON.stringify({
        asset: {
            version: '2.0',
            generator: 'feng3d issue #96 inline skinned animation fixture',
        },
        scene: 0,
        scenes: [{ nodes: [0] }],
        buffers: [{
            byteLength: bytes.length,
            uri: `data:application/octet-stream;base64,${toBase64(bytes)}`,
        }],
        bufferViews,
        accessors: [
            { bufferView: 0, componentType: 5126, count: LEVELS.length * 2, type: 'VEC3' },
            { bufferView: 1, componentType: 5123, count: indices.length, type: 'SCALAR' },
            { bufferView: 2, componentType: 5121, count: LEVELS.length * 2, type: 'VEC4' },
            { bufferView: 3, componentType: 5126, count: LEVELS.length * 2, type: 'VEC4' },
            { bufferView: 4, componentType: 5126, count: 2, type: 'MAT4' },
            { bufferView: 5, componentType: 5126, count: 3, type: 'SCALAR', min: [0], max: [ANIMATION_SECONDS] },
            { bufferView: 6, componentType: 5126, count: 3, type: 'VEC4' },
            { bufferView: 7, componentType: 5126, count: 3, type: 'VEC4' },
        ],
        materials: [{
            name: 'Ribbon',
            doubleSided: true,
            pbrMetallicRoughness: {
                baseColorFactor: [0.96, 0.54, 0.2, 1],
                metallicFactor: 0,
                roughnessFactor: 0.55,
            },
        }],
        meshes: [{
            name: 'SkinnedRibbon',
            primitives: [{
                attributes: {
                    POSITION: 0,
                    JOINTS_0: 2,
                    WEIGHTS_0: 3,
                },
                indices: 1,
                material: 0,
            }],
        }],
        skins: [{
            name: 'TwoBoneRig',
            joints: [1, 2],
            inverseBindMatrices: 4,
        }],
        nodes: [
            { name: 'SkinnedRoot', mesh: 0, skin: 0, children: [1] },
            { name: 'RootBone', children: [2] },
            { name: 'TipBone', translation: [0, JOINT_HEIGHT, 0] },
        ],
        animations: [{
            name: 'Wave',
            channels: [{
                sampler: 0,
                target: { node: 1, path: 'rotation' },
            }, {
                sampler: 1,
                target: { node: 2, path: 'rotation' },
            }],
            samplers: [
                { input: 5, output: 6, interpolation: 'LINEAR' },
                { input: 5, output: 7, interpolation: 'LINEAR' },
            ],
        }],
    });
}

const result = parseGLTF(createInlineGltf());
const clip = result.animationClips[0];
const params = new URLSearchParams(location.search);
let stepMode = params.has('step');

function applyInterpolation(): void
{
    for (const propertyClip of clip.propertyClips)
    {
        propertyClip.interpolation = stepMode ? 'step' : 'linear';
    }

    const button = document.getElementById('interpolation') as HTMLButtonElement | null;
    if (button) button.textContent = stepMode ? '切换为 LINEAR' : '切换为 STEP';

    const status = document.getElementById('status');
    if (status)
    {
        status.textContent = `skins ${result.skins.length} · joints ${result.skins[0].boneNames.length}`
            + ` · clip ${clip.length} ms · ${stepMode ? 'STEP' : 'LINEAR'}`;
    }
}

applyInterpolation();
document.getElementById('interpolation')?.addEventListener('click', () =>
{
    stepMode = !stepMode;
    applyInterpolation();
});

const animatedRoot: Object3D = {
    __type__: 'Object3D',
    name: result.root.name,
    components: [{
        __type__: 'Animation',
        animation: clip as AnimationClipData,
        time: 0,
        isplaying: true,
        playspeed: 1,
    }],
    children: result.root.children,
};

const canvas = document.getElementById('webgpu') as HTMLCanvasElement;
canvas.width = Math.max(1, Math.floor(canvas.clientWidth * devicePixelRatio));
canvas.height = Math.max(1, Math.floor(canvas.clientHeight * devicePixelRatio));

const view: View = {
    __type__: 'View',
    canvas,
    root: {
        __type__: 'Object3D',
        name: 'glTF skinned animation test',
        components: [{
            __type__: 'Scene',
            background: { __type__: 'Color4', r: 0.055, g: 0.07, b: 0.1, a: 1 },
            ambientColor: { __type__: 'Color4', r: 0.55, g: 0.55, b: 0.55, a: 1 },
        }],
        children: [
            {
                __type__: 'Object3D',
                name: 'Main Camera',
                position: { x: 0, y: 1, z: 4.8 },
                components: [{
                    __type__: 'PerspectiveCamera',
                    fov: 45,
                    aspect: canvas.width / canvas.height,
                    near: 0.01,
                    far: 100,
                }],
            },
            {
                __type__: 'Object3D',
                name: 'Key Light',
                position: { x: 2, y: 3, z: 4 },
                components: [{
                    __type__: 'DirectionalLight',
                    color: { __type__: 'Color3', r: 1, g: 0.96, b: 0.9 },
                    intensity: 3,
                }],
            },
            animatedRoot,
        ],
    },
};

const viewLogic = logic(view);
const webgpu = await new WebGPU().init();
const rootBone = findByName(view.root, 'RootBone')!;
const tipBone = findByName(view.root, 'TipBone')!;

(window as unknown as {
    __gltfSkinningDemo: {
        readonly ready: boolean;
        readonly skins: number;
        readonly joints: number;
        readonly clips: number;
        readonly clipLength: number;
        readonly interpolation: () => 'LINEAR' | 'STEP';
        readonly setTime: (time: number) => void;
        readonly boneRotations: () => { readonly rootZ: number; readonly tipZ: number };
    };
}).__gltfSkinningDemo = {
    ready: true,
    skins: result.skins.length,
    joints: result.skins[0].boneNames.length,
    clips: result.animationClips.length,
    clipLength: clip.length,
    interpolation: () => stepMode ? 'STEP' : 'LINEAR',
    setTime: (time: number) =>
    {
        const r_animation = reactive(animatedRoot.components![0] as {
            time: number;
            isplaying: boolean;
        });
        r_animation.isplaying = false;
        r_animation.time = time;
    },
    boneRotations: () => ({
        rootZ: rootBone.rotation?.z ?? 0,
        tipZ: tipBone.rotation?.z ?? 0,
    }),
};

ticker.onframe(() =>
{
    webgpu.submit(viewLogic.submit);
});
