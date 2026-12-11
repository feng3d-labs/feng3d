import type { RenderObject } from '@feng3d/webgpu';
import { describe, expect, it } from 'vitest';

import type { RenderData, RenderDataBatch, RenderDataKey, RenderMergePlugin } from './RenderBatch';
import {
    batchRenderData,
    collectRenderData,
    flattenRenderBatchNode,
    renderGeometrySortPlugin,
    renderMaterialSortPlugin,
    renderStateSortPlugin,
    sameMaterialGeometryInstanceMergePlugin,
    sortRenderData,
} from './RenderBatch';

function makeRenderData(
    id: string,
    materialKey: RenderDataKey,
    geometryKey: RenderDataKey,
    stateKey?: RenderDataKey,
): RenderData
{
    return collectRenderData([{
        id,
        renderObject: { pipeline: {} } as RenderObject,
        materialKey,
        geometryKey,
        stateKey,
    }])[0] as RenderData;
}

describe('RenderBatch 数据收集与排序（issue #128 阶段 1）', () =>
{
    it('收集时保留渲染对象、三类键和原始下标', () =>
    {
        const renderObject = { pipeline: {} } as RenderObject;
        const data = collectRenderData([{
            id: 'alpha',
            renderObject,
            materialKey: 'material-a',
            geometryKey: 'geometry-a',
            stateKey: 'opaque',
        }]);

        expect(data).toEqual([{
            kind: 'renderData',
            id: 'alpha',
            renderObject,
            materialKey: 'material-a',
            geometryKey: 'geometry-a',
            stateKey: 'opaque',
            sourceIndex: 0,
        }]);
    });

    it('稳定排序把同键条目聚在一起，完全相等时保持原序', () =>
    {
        const alpha = makeRenderData('alpha', 'material-a', 'geometry-a');
        const beta = makeRenderData('beta', 'material-b', 'geometry-b');
        const gamma = makeRenderData('gamma', 'material-a', 'geometry-a');
        const delta = makeRenderData('delta', 'material-a', 'geometry-a');

        const sorted = sortRenderData([alpha, beta, gamma, delta], [renderMaterialSortPlugin]);

        expect(sorted.map((item) => item.id)).toEqual(['alpha', 'gamma', 'delta', 'beta']);
    });

    it('排序插件按数组顺序组成词典序，状态优先后可再按材质与几何分组', () =>
    {
        const alpha = makeRenderData('alpha', 'material-b', 'geometry-b', 'opaque');
        const beta = makeRenderData('beta', 'material-a', 'geometry-a', 'transparent');
        const gamma = makeRenderData('gamma', 'material-b', 'geometry-b', 'opaque');
        const delta = makeRenderData('delta', 'material-b', 'geometry-a', 'opaque');

        const sorted = sortRenderData(
            [alpha, beta, gamma, delta],
            [renderStateSortPlugin, renderMaterialSortPlugin, renderGeometrySortPlugin],
        );

        expect(sorted.map((item) => item.id)).toEqual(['alpha', 'gamma', 'delta', 'beta']);
    });

    it('缺失状态的条目排在已声明状态之后', () =>
    {
        const missing = makeRenderData('missing', 'material-a', 'geometry-a');
        const opaque = makeRenderData('opaque', 'material-b', 'geometry-b', 'opaque');

        const sorted = sortRenderData([missing, opaque], [renderStateSortPlugin]);

        expect(sorted.map((item) => item.id)).toEqual(['opaque', 'missing']);
    });
});

describe('RenderBatch 合并（issue #128 阶段 1）', () =>
{
    it('同材质同几何相邻条目合并为多层批处理节点，叶顺序不变', () =>
    {
        const alpha = makeRenderData('alpha', 'material-a', 'geometry-a', 'opaque');
        const beta = makeRenderData('beta', 'material-a', 'geometry-a', 'opaque');
        const gamma = makeRenderData('gamma', 'material-a', 'geometry-a', 'opaque');

        const result = batchRenderData([alpha, beta, gamma], {
            sortPlugins: [],
            mergePlugins: [sameMaterialGeometryInstanceMergePlugin],
        });

        expect(result.nodes).toHaveLength(1);
        const batch = result.nodes[0];
        expect(batch.kind).toBe('renderBatch');
        if (batch.kind !== 'renderBatch') throw new Error('预期批处理节点');
        expect(batch.renderDataCount).toBe(3);
        expect(batch.depth).toBe(2);
        expect(flattenRenderBatchNode(batch).map((item) => item.id)).toEqual(['alpha', 'beta', 'gamma']);
        expect(result.stats).toEqual({
            inputCount: 3,
            outputCount: 1,
            drawCallBefore: 3,
            drawCallAfter: 1,
            instanceCountBefore: 3,
            instanceCountAfter: 3,
            batchCount: 1,
            fallbackCount: 0,
            mergeCount: 2,
            byPlugin: [{ plugin: 'same-material-geometry-instance', mergeCount: 2 }],
        });
    });

    it('不可合并的条目保持原序，也不会被跨条目合并', () =>
    {
        const alpha = makeRenderData('alpha', 'material-a', 'geometry-a');
        const beta = makeRenderData('beta', 'material-a', 'geometry-b');
        const gamma = makeRenderData('gamma', 'material-a', 'geometry-a');

        const result = batchRenderData([alpha, beta, gamma], {
            sortPlugins: [],
            mergePlugins: [sameMaterialGeometryInstanceMergePlugin],
        });

        expect(result.nodes.map((node) => node.id)).toEqual(['alpha', 'beta', 'gamma']);
        expect(result.stats.mergeCount).toBe(0);
        expect(result.stats.outputCount).toBe(3);
    });

    it('空列表输出空结果且统计为零', () =>
    {
        const result = batchRenderData([]);

        expect(result.input).toEqual([]);
        expect(result.ordered).toEqual([]);
        expect(result.nodes).toEqual([]);
        expect(result.stats).toEqual({
            inputCount: 0,
            outputCount: 0,
            drawCallBefore: 0,
            drawCallAfter: 0,
            instanceCountBefore: 0,
            instanceCountAfter: 0,
            batchCount: 0,
            fallbackCount: 0,
            mergeCount: 0,
            byPlugin: [],
        });
    });

    it('单元素输入保持原节点，不发生合并', () =>
    {
        const alpha = makeRenderData('alpha', 'material-a', 'geometry-a');
        const result = batchRenderData([alpha]);

        expect(result.nodes).toEqual([alpha]);
        expect(result.stats).toEqual({
            inputCount: 1,
            outputCount: 1,
            drawCallBefore: 1,
            drawCallAfter: 1,
            instanceCountBefore: 1,
            instanceCountAfter: 1,
            batchCount: 0,
            fallbackCount: 1,
            mergeCount: 0,
            byPlugin: [],
        });
    });

    it('合并插件返回旧节点时抛出明确错误', () =>
    {
        const invalidMergePlugin: RenderMergePlugin = {
            name: 'invalid',
            canMerge: () => true,
            merge: (left) => left as unknown as RenderDataBatch,
        };
        const alpha = makeRenderData('alpha', 'material-a', 'geometry-a');
        const beta = makeRenderData('beta', 'material-b', 'geometry-b');

        expect(() => batchRenderData([alpha, beta], {
            sortPlugins: [],
            mergePlugins: [invalidMergePlugin],
        })).toThrow('[RenderBatch] 合并插件「invalid」必须返回新节点。');
    });
});
