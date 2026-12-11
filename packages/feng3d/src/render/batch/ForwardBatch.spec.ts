import { describe, expect, it } from 'vitest';

import {
    createForwardBatchPipeline,
    createForwardBatchVertexWGSL,
    findForwardBatchBindingSlot,
    FORWARD_BATCH_TRANSFORM_BINDING,
    FORWARD_BATCH_TRANSFORM_STRIDE,
    getForwardBatchBufferCapacity,
    writeForwardBatchTransforms,
} from './ForwardBatch';

describe('ForwardBatch', () =>
{
    function matrix(start: number)
    {
        return { elements: Array.from({ length: 16 }, (_, index) => start + index) };
    }

    it('实例缓冲区容量按 64、128、256 增长并复用足够容量', () =>
    {
        expect(getForwardBatchBufferCapacity(1)).toBe(64);
        expect(getForwardBatchBufferCapacity(64, 64)).toBe(64);
        expect(getForwardBatchBufferCapacity(65, 64)).toBe(128);
        expect(getForwardBatchBufferCapacity(129, 64)).toBe(256);
        expect(getForwardBatchBufferCapacity(10, 32)).toBe(32);
    });

    it('把模型矩阵与逆转置矩阵按实例写入连续数据', () =>
    {
        const data = new Float32Array(FORWARD_BATCH_TRANSFORM_STRIDE * 2);
        const count = writeForwardBatchTransforms(data, [
            { modelMatrix: matrix(1), inverseTransposeModelMatrix: matrix(101) },
            { modelMatrix: matrix(201), inverseTransposeModelMatrix: matrix(301) },
        ]);

        expect(count).toBe(2);
        expect([...data.slice(0, 3)]).toEqual([1, 2, 3]);
        expect([...data.slice(16, 19)]).toEqual([101, 102, 103]);
        expect([...data.slice(32, 35)]).toEqual([201, 202, 203]);
        expect([...data.slice(48, 51)]).toEqual([301, 302, 303]);
    });

    it('容量不足时拒绝越界写入', () =>
    {
        expect(() => writeForwardBatchTransforms(new Float32Array(31), [{
            modelMatrix: matrix(0),
            inverseTransposeModelMatrix: matrix(16),
        }])).toThrow('实例缓冲区容量不足');
    });

    it('避开顶点与片段着色器已有的 group 0 binding', () =>
    {
        const vertex = '@group(0) @binding(0) var<uniform> a: A;\n@group(0) @binding(3) var<uniform> b: B;';
        const fragment = '@group(0) @binding(7) var<uniform> c: C;';

        expect(findForwardBatchBindingSlot(vertex, fragment)).toBe(8);
    });

    it('派生实例化顶点着色器并替换模型矩阵读取', () =>
    {
        const source = [
            '@group(0) @binding(0) var<uniform> transform: TransformUniforms;',
            '@vertex',
            'fn main(@location(0) position: vec3<f32>) -> @builtin(position) vec4<f32> {',
            '    let world = transform.u_modelMatrix * vec4<f32>(position, 1.0);',
            '    return world;',
            '}',
        ].join('\n');

        const result = createForwardBatchVertexWGSL(source, 4);

        expect(result).toContain('@binding(4) var<storage, read> forwardBatchTransformStorage');
        expect(FORWARD_BATCH_TRANSFORM_BINDING).toBe('forwardBatchTransformStorage');
        expect(result).toContain('@builtin(instance_index) forwardBatchInstanceIndex: u32');
        expect(result).toContain('forwardBatchTransformStorage[forwardBatchInstanceIndex].u_modelMatrix');
        expect(result).not.toContain('transform.u_modelMatrix');
    });

    it('兼容 TSL 多行参数末尾已有的逗号', () =>
    {
        const source = [
            '@group(0) @binding(0) var<uniform> transform: TransformUniforms;',
            '@vertex',
            'fn main(',
            '    @location(0) a_position: vec3<f32>,',
            '    @location(1) a_color: vec4<f32>,',
            ') -> @builtin(position) vec4<f32> {',
            '    return transform.u_modelMatrix * vec4<f32>(a_position, 1.0);',
            '}',
        ].join('\n');

        const result = createForwardBatchVertexWGSL(source, 4);

        expect(result).toContain('@location(1) a_color: vec4<f32>, @builtin(instance_index)');
        expect(result).not.toContain(',,');
    });

    it('无法派生时返回 null，由渲染器回退', () =>
    {
        const source = '@vertex fn main() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); }';
        const pipeline = {
            vertex: { wgsl: source },
        };

        expect(createForwardBatchVertexWGSL(source, 0)).toBeNull();
        expect(createForwardBatchPipeline(pipeline, 0)).toBeNull();
    });
});
