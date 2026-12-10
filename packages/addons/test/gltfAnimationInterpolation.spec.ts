import { describe, expect, it } from 'vitest';
import { parseGLTF } from '../src/loaders/GLTFLoader';

/**
 * glTF 关键帧插值（issue #96 阶段 3）。
 *
 * 这里只验证 CPU 侧数据链，不需要 GPU：
 * - CUBICSPLINE 的 `[inTangent, value, outTangent]` 三元组与 Hermite 公式；
 * - 四元数 LINEAR 通道走 slerp，并处理 dot < 0 的最短弧；
 * - 越界/缺失 accessor 与切线长度不匹配必须显式失败。
 */

/** 把若干字节段顺序拼接，返回 buffer 与每段起点 */
function packSegments(segments: Uint8Array[]): { buffer: Uint8Array; offsets: number[] }
{
    const total = segments.reduce((sum, segment) => sum + segment.byteLength, 0);
    const buffer = new Uint8Array(total);
    const offsets: number[] = [];
    let offset = 0;

    for (const segment of segments)
    {
        offsets.push(offset);
        buffer.set(segment, offset);
        offset += segment.byteLength;
    }

    return { buffer, offsets };
}

/** 构造一份只有时间与输出两个 accessor 的最小动画 glTF */
function makeAnimationGltf(options: {
    readonly times: readonly number[];
    readonly values: readonly number[];
    readonly outputCount: number;
    readonly outputType: 'VEC3' | 'VEC4';
    readonly path: 'translation' | 'rotation';
    readonly interpolation: 'LINEAR' | 'CUBICSPLINE';
    readonly outputAccessor?: number;
}): string
{
    const input = new Float32Array(options.times);
    const output = new Float32Array(options.values);
    const toBytes = (view: ArrayBufferView) => new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    const { buffer, offsets } = packSegments([toBytes(input), toBytes(output)]);

    return JSON.stringify({
        asset: { version: '2.0' },
        scene: 0,
        scenes: [{ nodes: [0] }],
        buffers: [{
            byteLength: buffer.byteLength,
            uri: `data:application/octet-stream;base64,${Buffer.from(buffer).toString('base64')}`,
        }],
        bufferViews: offsets.map((byteOffset, i) => ({
            buffer: 0,
            byteOffset,
            byteLength: i === 0 ? input.byteLength : output.byteLength,
        })),
        accessors: [
            {
                bufferView: 0,
                componentType: 5126,
                count: options.times.length,
                type: 'SCALAR',
                min: [options.times[0]],
                max: [options.times[options.times.length - 1]],
            },
            {
                bufferView: 1,
                componentType: 5126,
                count: options.outputCount,
                type: options.outputType,
            },
        ],
        nodes: [
            { name: 'Rig', children: [1] },
            { name: 'Bone' },
        ],
        animations: [{
            name: 'InterpolationTest',
            channels: [{
                sampler: 0,
                target: { node: 1, path: options.path },
            }],
            samplers: [{
                input: 0,
                output: options.outputAccessor ?? 1,
                interpolation: options.interpolation,
            }],
        }],
    });
}

describe('glTF CUBICSPLINE 插值', () =>
{
    it('按 Hermite 公式使用前后切线，而不是线性插值', () =>
    {
        const result = parseGLTF(makeAnimationGltf({
            times: [0, 1],
            outputCount: 6,
            outputType: 'VEC3',
            path: 'translation',
            interpolation: 'CUBICSPLINE',
            values: [
                // key 0: inTangent, value, outTangent
                0, 0, 0,
                0, 0, 0,
                2, 0, 0,
                // key 1: inTangent, value, outTangent
                0, 0, 0,
                1, 0, 0,
                0, 0, 0,
            ],
        }));

        const clip = result.animationClips[0].propertyClips[0];
        expect(clip.interpolation).toBe('CUBICSPLINE');
        expect(clip.values).toEqual([0, 0, 0, 1, 0, 0]);
        expect(clip.inTangents).toEqual([0, 0, 0, 0, 0, 0]);
        // glTF 切线按秒给出；clip 时间已换算为毫秒，切线同步变为每毫秒 0.002。
        expect(clip.outTangents).toEqual([0.002, 0, 0, 0, 0, 0]);

        // t=0.5 时线性插值会给 0.5；Hermite 的 outTangent=2 把结果推到 0.75。
        expect(clip.getValue(500)).toMatchObject({ x: 0.75, y: 0, z: 0 });
    });

    it('切线数量不足时报错，而不是静默截断', () =>
    {
        const gltf = makeAnimationGltf({
            times: [0, 1, 2],
            outputCount: 6,
            outputType: 'VEC3',
            path: 'translation',
            interpolation: 'CUBICSPLINE',
            values: new Array(18).fill(0),
        });

        expect(() => parseGLTF(gltf)).toThrow(/CUBICSPLINE.*需要 27.*实际 18/);
    });

    it('输出 accessor 缺失时报出具体下标', () =>
    {
        const gltf = makeAnimationGltf({
            times: [0, 1],
            outputCount: 6,
            outputType: 'VEC3',
            path: 'translation',
            interpolation: 'CUBICSPLINE',
            values: new Array(18).fill(0),
            outputAccessor: 99,
        });

        expect(() => parseGLTF(gltf)).toThrow(/accessors\[99\].*不存在/);
    });
});

describe('glTF 四元数插值', () =>
{
    it('LINEAR rotation 使用 slerp：180° 的 1/4 时刻对应半角 22.5°', () =>
    {
        const result = parseGLTF(makeAnimationGltf({
            times: [0, 1],
            outputCount: 2,
            outputType: 'VEC4',
            path: 'rotation',
            interpolation: 'LINEAR',
            values: [
                0, 0, 0, 1,
                0, 0, 1, 0,
            ],
        }));

        const clip = result.animationClips[0].propertyClips[0];
        expect(clip.interpolation).toBe('LINEAR');

        const quarter = clip.getValue(250) as { x: number; y: number; z: number; w: number };
        expect(quarter.x).toBeCloseTo(0, 6);
        expect(quarter.y).toBeCloseTo(0, 6);
        expect(quarter.z).toBeCloseTo(Math.sin(Math.PI / 8), 6);
        expect(quarter.w).toBeCloseTo(Math.cos(Math.PI / 8), 6);
    });

    it('dot < 0 时先取反终点：q 与 -q 的最短弧仍是 90°', () =>
    {
        const sqrtHalf = Math.SQRT1_2;
        const result = parseGLTF(makeAnimationGltf({
            times: [0, 1],
            outputCount: 2,
            outputType: 'VEC4',
            path: 'rotation',
            interpolation: 'LINEAR',
            values: [
                0, 0, 0, 1,
                0, 0, -sqrtHalf, -sqrtHalf,
            ],
        }));

        const clip = result.animationClips[0].propertyClips[0];
        const quarter = clip.getValue(250) as { x: number; y: number; z: number; w: number };
        expect(quarter.z).toBeCloseTo(Math.sin(Math.PI / 16), 6);
        expect(quarter.w).toBeCloseTo(Math.cos(Math.PI / 16), 6);
    });

    it('CUBICSPLINE 的 dot < 0 端点同步翻转终点与输入切线后再 Hermite', () =>
    {
        const sqrtHalf = Math.SQRT1_2;
        const makeClip = (negateEnd: boolean) => parseGLTF(makeAnimationGltf({
            times: [0, 1],
            outputCount: 6,
            outputType: 'VEC4',
            path: 'rotation',
            interpolation: 'CUBICSPLINE',
            values: [
                // key 0: inTangent, value, outTangent
                0, 0, 0, 0,
                0, 0, 0, 1,
                0, 0, 0, 0,
                // key 1: 同一切线的两种四元数符号表示
                0, 0, negateEnd ? -0.1 : 0.1, negateEnd ? -0.2 : 0.2,
                0, 0, negateEnd ? -sqrtHalf : sqrtHalf, negateEnd ? -sqrtHalf : sqrtHalf,
                0, 0, 0, 0,
            ],
        })).animationClips[0].propertyClips[0];

        const negatedMid = makeClip(true).getValue(500) as { x: number; y: number; z: number; w: number };
        const canonicalMid = makeClip(false).getValue(500) as { x: number; y: number; z: number; w: number };
        expect(negatedMid.x).toBeCloseTo(canonicalMid.x, 6);
        expect(negatedMid.y).toBeCloseTo(canonicalMid.y, 6);
        expect(negatedMid.z).toBeCloseTo(canonicalMid.z, 6);
        expect(negatedMid.w).toBeCloseTo(canonicalMid.w, 6);
    });
});
