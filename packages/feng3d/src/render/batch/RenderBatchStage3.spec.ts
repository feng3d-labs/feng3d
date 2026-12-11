import type { RenderObject } from '@feng3d/webgpu';
import { describe, expect, it } from 'vitest';

import type { RenderData, RenderDataSource, RenderDataKey } from './RenderBatch';
import {
    batchRenderData,
    collectRenderData,
    createSameMaterialGeometryInstanceMergePlugin,
    isRenderMaterialParameterCompatible,
    renderBatchGroupSortPlugin,
    sortRenderData,
} from './RenderBatch';

function makeRenderData(
    id: string,
    materialKey: RenderDataKey,
    geometryKey: RenderDataKey,
    materialTypeKey: RenderDataKey,
    materialParameters?: Readonly<Record<string, number | readonly number[]>>,
    stateKey?: RenderDataKey,
): RenderData
{
    const source: RenderDataSource = {
        id,
        renderObject: { pipeline: {} } as RenderObject,
        materialKey,
        geometryKey,
        materialTypeKey,
        materialParameters,
        stateKey,
    };

    return collectRenderData([source])[0] as RenderData;
}

describe('RenderBatch 阶段 3 材质参数容差', () =>
{
    it('同材质类型且标量、向量参数均在容差内时允许合批', () =>
    {
        expect(isRenderMaterialParameterCompatible(
            { roughness: 0.5, tint: [0.2, 0.4, 0.6] },
            { roughness: 0.503, tint: [0.202, 0.4, 0.597] },
            0.01,
        )).toBe(true);

        const plugin = createSameMaterialGeometryInstanceMergePlugin({ parameterTolerance: 0.01 });
        const alpha = makeRenderData('alpha', 'material-a', 'geometry-a', 'StandardMaterial', {
            roughness: 0.5,
            tint: [0.2, 0.4, 0.6],
        }, 'opaque');
        const beta = makeRenderData('beta', 'material-b', 'geometry-a', 'StandardMaterial', {
            roughness: 0.503,
            tint: [0.202, 0.4, 0.597],
        }, 'opaque');

        const result = batchRenderData([alpha, beta], {
            sortPlugins: [],
            mergePlugins: [plugin],
        });

        expect(result.nodes).toHaveLength(1);
        const batch = result.nodes[0];
        expect(batch.kind).toBe('renderBatch');
        if (batch.kind !== 'renderBatch') throw new Error('预期批处理节点');
        expect(batch.renderDataCount).toBe(2);
    });

    it('任一参数超出默认容差即不合批并保留回退', () =>
    {
        expect(isRenderMaterialParameterCompatible(
            { roughness: 0.5 },
            { roughness: 0.52 },
            0.01,
        )).toBe(false);

        const plugin = createSameMaterialGeometryInstanceMergePlugin({ parameterTolerance: 0.01 });
        const alpha = makeRenderData('alpha', 'material-a', 'geometry-a', 'StandardMaterial', {
            roughness: 0.5,
        }, 'opaque');
        const beta = makeRenderData('beta', 'material-b', 'geometry-a', 'StandardMaterial', {
            roughness: 0.52,
        }, 'opaque');

        const result = batchRenderData([alpha, beta], {
            sortPlugins: [],
            mergePlugins: [plugin],
        });

        expect(result.nodes.map((node) => node.id)).toEqual(['alpha', 'beta']);
        expect(result.stats.drawCallAfter).toBe(2);
        expect(result.stats.fallbackCount).toBe(2);
    });

    it('材质类型不同时即使参数完全一致也不合批', () =>
    {
        const alpha = makeRenderData('alpha', 'material-a', 'geometry-a', 'StandardMaterial', {
            roughness: 0.5,
        }, 'opaque');
        const beta = makeRenderData('beta', 'material-b', 'geometry-a', 'ToonMaterial', {
            roughness: 0.5,
        }, 'opaque');

        const result = batchRenderData([alpha, beta], {
            sortPlugins: [],
            mergePlugins: [createSameMaterialGeometryInstanceMergePlugin({ parameterTolerance: 0.01 })],
        });

        expect(result.nodes.map((node) => node.id)).toEqual(['alpha', 'beta']);
        expect(result.stats.mergeCount).toBe(0);
    });

    it('支持按参数名收紧或放宽容差，缺失参数不会按零静默合并', () =>
    {
        const tolerance = {
            defaultTolerance: 0.01,
            byParameter: {
                roughness: 0.001,
                tint: 0.02,
            },
        };

        expect(isRenderMaterialParameterCompatible(
            { roughness: 0.5, tint: [0.2, 0.4, 0.6] },
            { roughness: 0.5005, tint: [0.215, 0.4, 0.6] },
            tolerance,
        )).toBe(true);
        expect(isRenderMaterialParameterCompatible(
            { roughness: 0.5 },
            { roughness: 0.502 },
            tolerance,
        )).toBe(false);
        expect(isRenderMaterialParameterCompatible(
            { roughness: 0.5 },
            { roughness: 0.5, emissive: 1 },
            1,
        )).toBe(false);
        expect(isRenderMaterialParameterCompatible(
            { tint: [0.2, 0.4] },
            { tint: [0.2, 0.4, 0.6] },
            1,
        )).toBe(false);
        expect(isRenderMaterialParameterCompatible({ roughness: 0.5 }, { roughness: 0.5 }, -0.1)).toBe(false);
    });
});

describe('RenderBatch 阶段 3 排序策略', () =>
{
    it('候选集策略按状态、几何、材质类型分组，完全相等时保持原序', () =>
    {
        const alpha = makeRenderData('alpha', 'material-b', 'geometry-a', 'StandardMaterial', undefined, 'opaque');
        const beta = makeRenderData('beta', 'material-a', 'geometry-a', 'StandardMaterial', undefined, 'opaque');
        const gamma = makeRenderData('gamma', 'material-c', 'geometry-b', 'StandardMaterial', undefined, 'opaque');
        const delta = makeRenderData('delta', 'material-d', 'geometry-a', 'StandardMaterial', undefined, 'opaque');

        const result = sortRenderData([alpha, gamma, beta, delta], [renderBatchGroupSortPlugin]);

        expect(result.map((item) => item.id)).toEqual(['alpha', 'beta', 'delta', 'gamma']);
    });

    it('候选集键完全相同时保持输入顺序', () =>
    {
        const alpha = makeRenderData('alpha', 'material-a', 'geometry-a', 'StandardMaterial', undefined, 'opaque');
        const beta = makeRenderData('beta', 'material-b', 'geometry-a', 'StandardMaterial', undefined, 'opaque');
        const gamma = makeRenderData('gamma', 'material-b', 'geometry-a', 'StandardMaterial', undefined, 'opaque');

        const result = sortRenderData([alpha, beta, gamma], [renderBatchGroupSortPlugin]);

        expect(result.map((item) => item.id)).toEqual(['alpha', 'beta', 'gamma']);
    });
});

describe('RenderBatch 阶段 3 统计', () =>
{
    it('统计合批前后 draw call、实例数、批次数与回退数', () =>
    {
        const alpha = makeRenderData('alpha', 'material-a', 'geometry-a', 'StandardMaterial', { roughness: 0.5 }, 'opaque');
        const beta = makeRenderData('beta', 'material-b', 'geometry-a', 'StandardMaterial', { roughness: 0.501 }, 'opaque');
        const gamma = makeRenderData('gamma', 'material-c', 'geometry-a', 'StandardMaterial', { roughness: 0.502 }, 'opaque');
        const fallback = makeRenderData('fallback', 'material-d', 'geometry-b', 'StandardMaterial', { roughness: 0.5 }, 'opaque');

        const result = batchRenderData([alpha, beta, gamma, fallback], {
            sortPlugins: [renderBatchGroupSortPlugin],
            mergePlugins: [createSameMaterialGeometryInstanceMergePlugin({ parameterTolerance: 0.01 })],
        });

        expect(result.stats).toMatchObject({
            inputCount: 4,
            outputCount: 2,
            drawCallBefore: 4,
            drawCallAfter: 2,
            instanceCountBefore: 4,
            instanceCountAfter: 4,
            batchCount: 1,
            fallbackCount: 1,
        });
    });
});
