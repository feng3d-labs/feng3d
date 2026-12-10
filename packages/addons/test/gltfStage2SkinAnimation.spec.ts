import { describe, expect, it } from 'vitest';

// feng3d barrel 会拉起 @feng3d/webgpu，先 stub 全局（与现有 GLTFLoader 用例同模式）
import './browser-stub';

import { parseGLTF } from '../src/loaders/GLTFLoader';

const IDENTITY_IBM = [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1,
];

interface Stage2GltfOptions
{
    readonly interpolation?: 'LINEAR' | 'STEP' | 'CUBICSPLINE';
    readonly joints?: readonly number[];
    readonly weights?: readonly number[];
    readonly inputAccessor?: number;
    readonly outputAccessor?: number;
    readonly outputCount?: number;
    readonly inverseBindAccessor?: number;
}

/**
 * 构造最小蒙皮 + 动画 glTF：三角形三个顶点都绑定到唯一骨骼。
 *
 * 动画 0→1 秒把骨骼 x 从 0 平移到 10；这样 LINEAR 在 0.5 秒应为 5，
 * STEP 应保持 0，CUBICSPLINE 在切线为 0 时中点同样为 5。
 */
function makeStage2Gltf(options: Stage2GltfOptions = {}): string
{
    const positions = new Float32Array([
        0, 0, 0,
        1, 0, 0,
        0, 1, 0,
    ]);
    const joints = new Uint8Array(options.joints ?? [
        0, 0, 0, 0,
        0, 0, 0, 0,
        0, 0, 0, 0,
    ]);
    const weights = new Float32Array(options.weights ?? [
        1, 0, 0, 0,
        1, 0, 0, 0,
        1, 0, 0, 0,
    ]);
    const inverseBindMatrices = new Float32Array(IDENTITY_IBM);
    const times = new Float32Array([0, 1]);
    const translations = options.interpolation === 'CUBICSPLINE'
        ? new Float32Array([
            0, 0, 0,
            0, 0, 0,
            0, 0, 0,
            0, 0, 0,
            10, 0, 0,
            0, 0, 0,
        ])
        : new Float32Array([
            0, 0, 0,
            10, 0, 0,
        ]);

    const segments = [
        new Uint8Array(positions.buffer, positions.byteOffset, positions.byteLength),
        new Uint8Array(joints.buffer, joints.byteOffset, joints.byteLength),
        align4(new Uint8Array(weights.buffer, weights.byteOffset, weights.byteLength)),
        new Uint8Array(inverseBindMatrices.buffer, inverseBindMatrices.byteOffset, inverseBindMatrices.byteLength),
        new Uint8Array(times.buffer, times.byteOffset, times.byteLength),
        new Uint8Array(translations.buffer, translations.byteOffset, translations.byteLength),
    ];
    const { bytes, offsets } = packSegments(segments);
    const bufferViews = segments.map((segment, index) => ({
        buffer: 0,
        byteOffset: offsets[index],
        byteLength: segment.length,
    }));
    const interpolation = options.interpolation ?? 'LINEAR';

    return JSON.stringify({
        asset: { version: '2.0' },
        scene: 0,
        scenes: [{ nodes: [0] }],
        buffers: [{
            byteLength: bytes.length,
            uri: `data:application/octet-stream;base64,${Buffer.from(bytes).toString('base64')}`,
        }],
        bufferViews,
        accessors: [
            { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' },
            { bufferView: 1, componentType: 5121, count: 3, type: 'VEC4' },
            { bufferView: 2, componentType: 5126, count: 3, type: 'VEC4' },
            { bufferView: 3, componentType: 5126, count: 1, type: 'MAT4' },
            { bufferView: 4, componentType: 5126, count: 2, type: 'SCALAR', min: [0], max: [1] },
            {
                bufferView: 5,
                componentType: 5126,
                count: options.outputCount ?? (interpolation === 'CUBICSPLINE' ? 6 : 2),
                type: 'VEC3',
            },
        ],
        meshes: [{
            primitives: [{
                attributes: {
                    POSITION: 0,
                    JOINTS_0: 1,
                    WEIGHTS_0: 2,
                },
            }],
        }],
        skins: [{
            name: 'Stage2Skin',
            joints: [1],
            inverseBindMatrices: options.inverseBindAccessor ?? 3,
        }],
        nodes: [
            { name: 'SkinnedRoot', mesh: 0, skin: 0, children: [1] },
            { name: 'RootBone' },
        ],
        animations: [{
            name: 'BoneMove',
            channels: [{
                sampler: 0,
                target: { node: 1, path: 'translation' },
            }],
            samplers: [{
                input: options.inputAccessor ?? 4,
                output: options.outputAccessor ?? 5,
                interpolation,
            }],
        }],
    });
}

function align4(bytes: Uint8Array): Uint8Array
{
    const alignedLength = Math.ceil(bytes.length / 4) * 4;
    if (alignedLength === bytes.length) return bytes;

    const aligned = new Uint8Array(alignedLength);
    aligned.set(bytes);

    return aligned;
}

function packSegments(segments: readonly Uint8Array[]): { bytes: Uint8Array; offsets: number[] }
{
    const total = segments.reduce((sum, segment) => sum + segment.length, 0);
    const bytes = new Uint8Array(total);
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

describe('glTF 阶段 2/3：蒙皮与动画边界', () =>
{
    it('LINEAR 在关键帧之间线性插值', () =>
    {
        const clip = parseGLTF(makeStage2Gltf()).animationClips[0];
        const value = clip.propertyClips[0].getValue(500) as { x: number };

        expect(value.x).toBe(5);
    });

    it('STEP 在关键帧之间保持前一个关键帧值', () =>
    {
        const clip = parseGLTF(makeStage2Gltf({ interpolation: 'STEP' })).animationClips[0];
        const value = clip.propertyClips[0].getValue(500) as { x: number };

        expect(value.x).toBe(0);
    });

    it('CUBICSPLINE 保留切线并执行 Hermite 采样', () =>
    {
        const clip = parseGLTF(makeStage2Gltf({ interpolation: 'CUBICSPLINE' })).animationClips[0];
        const value = clip.propertyClips[0].getValue(500) as { x: number };

        expect(clip.propertyClips[0].interpolation).toBe('CUBICSPLINE');
        expect(value.x).toBe(5);
    });

    it('逐顶点蒙皮权重和自动归一化', () =>
    {
        const geometry = parseGLTF(makeStage2Gltf({
            weights: [
                0.75, 0, 0, 0,
                1, 0, 0, 0,
                0.5, 0.25, 0.25, 0,
            ],
        })).primitives[0].geometry;
        const weights = Array.from(geometry.a_skinWeights!);

        expect(weights.slice(0, 4)).toEqual([1, 0, 0, 0]);
        for (let vertex = 0; vertex < 3; vertex++)
        {
            const offset = vertex * 4;
            const sum = weights[offset] + weights[offset + 1] + weights[offset + 2] + weights[offset + 3];
            expect(sum).toBeCloseTo(1, 6);
        }
    });

    it('JOINTS_0 的分量数与顶点数不匹配时报错', () =>
    {
        const gltf = JSON.parse(makeStage2Gltf());
        gltf.accessors[1].count = 2;

        expect(() => parseGLTF(JSON.stringify(gltf)))
            .toThrow(/JOINTS_0.*8 个分量.*3.*不匹配/);
    });

    it('WEIGHTS_0 accessor 越过所属 bufferView 时报错', () =>
    {
        expect(() => parseGLTF(makeStage2Gltf({ weights: [1, 0, 0, 0] })))
            .toThrow(/accessors\[2\].*bufferViews\[2\]/);
    });

    it('动画 output accessor 缺失时给出带 accessor 下标的错误', () =>
    {
        expect(() => parseGLTF(makeStage2Gltf({ outputAccessor: 99 })))
            .toThrow(/accessors\[99\].*不存在/);
    });

    it('动画 input accessor 缺失时给出带 channel 与 accessor 下标的错误', () =>
    {
        expect(() => parseGLTF(makeStage2Gltf({ inputAccessor: 99 })))
            .toThrow(/channels\[0\].*accessors\[99\].*不存在/);
    });

    it('动画关键帧数与 output 分量数不匹配时报错', () =>
    {
        expect(() => parseGLTF(makeStage2Gltf({ outputCount: 1 })))
            .toThrow(/output.*3 个分量.*2 个关键帧.*3 分量不匹配/);
    });

    it('inverseBindMatrices accessor 缺失时报错', () =>
    {
        expect(() => parseGLTF(makeStage2Gltf({ inverseBindAccessor: 99 })))
            .toThrow(/inverseBindMatrices.*accessors\[99\].*不存在/);
    });

    it('蒙皮 joint 下标超出 skin 骨骼范围时报错', () =>
    {
        expect(() => parseGLTF(makeStage2Gltf({
            joints: [
                1, 0, 0, 0,
                0, 0, 0, 0,
                0, 0, 0, 0,
            ],
        }))).toThrow(/joint 下标 1.*skins\[0\].*1 根骨骼/);
    });

    it('第三组及以上蒙皮权重显式拒绝，不静默忽略', () =>
    {
        const gltf = JSON.parse(makeStage2Gltf());
        gltf.meshes[0].primitives[0].attributes.JOINTS_2 = 1;

        expect(() => parseGLTF(JSON.stringify(gltf)))
            .toThrow(/JOINTS_2.*最多支持 2 组/);
    });
});
