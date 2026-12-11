import { describe, expect, it } from 'vitest';

import {
    compareBenchmarkRuns,
    formatBenchmarkReport,
    recommendPoolDefault,
    summarizeSamples,
} from '../src/utils/benchmarkStats';
import type {
    BenchmarkPoolCounters,
    BenchmarkRun,
} from '../src/utils/benchmarkStats';

/**
 * 资源池基准的数据整理纯函数（issue #98 阶段 2）。
 *
 * 这些函数只处理数字，与 GPU 无关：分位数口径、开/关对比、默认开启阈值都应当是
 * 确定的、可在无 GPU 的 CI 上断言的。
 */

const EMPTY_POOL: BenchmarkPoolCounters = {
    hits: 0,
    misses: 0,
    creates: 0,
    reused: 0,
    released: 0,
    expired: 0,
    destroyed: 0,
    idle: 0,
};

/** 构造一个最小可用的场景结果，只覆盖被测对比函数关心的字段 */
function makeRun(overrides: {
    scenario: 'pool-off' | 'pool-on';
    cycleTimes: number[];
    bufferCreated: number;
    textureCreated: number;
    bufferReused?: number;
    textureReused?: number;
    totalMemory?: number;
    heapAfter?: number;
}): BenchmarkRun
{
    return {
        scenario: overrides.scenario,
        adapter: { vendor: 'test', architecture: 'test', device: '', description: '', fallback: false },
        params: { buffers: 4, bufferSize: 256, textures: 4, textureSize: 8, cycles: overrides.cycleTimes.length, warmupCycles: 0 },
        cycleTimes: overrides.cycleTimes,
        pool: {
            buffer: { ...EMPTY_POOL, reused: overrides.bufferReused ?? 0 },
            texture: { ...EMPTY_POOL, reused: overrides.textureReused ?? 0 },
        },
        device: {
            bufferCreated: overrides.bufferCreated,
            bufferFreed: overrides.bufferCreated,
            textureCreated: overrides.textureCreated,
            textureFreed: overrides.textureCreated,
            bufferMemory: 0,
            textureMemory: 0,
            totalMemory: overrides.totalMemory ?? 0,
        },
        jsHeap: { before: 0, after: overrides.heapAfter ?? 0, peak: 0 },
    };
}

describe('summarizeSamples（issue #98 阶段 2）', () =>
{
    it('空采样返回全 0，不抛错', () =>
    {
        expect(summarizeSamples([])).toEqual({
            count: 0, min: 0, max: 0, mean: 0, median: 0, p95: 0, stddev: 0,
        });
    });

    it('奇数个采样：中位数取正中间，p95 取最近秩', () =>
    {
        const summary = summarizeSamples([5, 1, 3]);

        expect(summary.count).toBe(3);
        expect(summary.min).toBe(1);
        expect(summary.max).toBe(5);
        expect(summary.mean).toBe(3);
        expect(summary.median).toBe(3);
        // ceil(3 × 0.95) = 3 → 第 3 个（末项）
        expect(summary.p95).toBe(5);
    });

    it('偶数个采样：中位数取中间两项均值', () =>
    {
        expect(summarizeSamples([1, 2, 3, 4]).median).toBe(2.5);
    });

    it('p95 用最近秩法而不是插值', () =>
    {
        // ceil(20 × 0.95) = 19 → 第 19 个（排序后为 19）
        const values = Array.from({ length: 20 }, (_value, index) => index + 1);

        expect(summarizeSamples(values).p95).toBe(19);
    });

    it('总体标准差按 count 归一，且不修改输入数组', () =>
    {
        const values = [2, 4, 4, 4, 5, 5, 7, 9];
        const summary = summarizeSamples(values);

        expect(summary.mean).toBe(5);
        expect(summary.stddev).toBe(2);
        expect(values).toEqual([2, 4, 4, 4, 5, 5, 7, 9]);
    });
});

describe('compareBenchmarkRuns（issue #98 阶段 2）', () =>
{
    it('计算分配下降比例、复用次数、耗时变化与显存差', () =>
    {
        const off = makeRun({
            scenario: 'pool-off',
            cycleTimes: [4, 4, 4],
            bufferCreated: 100,
            textureCreated: 50,
            totalMemory: 1000,
            heapAfter: 2000,
        });
        const on = makeRun({
            scenario: 'pool-on',
            cycleTimes: [2, 2, 2],
            bufferCreated: 10,
            textureCreated: 5,
            bufferReused: 90,
            textureReused: 45,
            totalMemory: 1600,
            heapAfter: 1500,
        });

        const comparison = compareBenchmarkRuns(off, on);

        expect(comparison.offTime.mean).toBe(4);
        expect(comparison.onTime.mean).toBe(2);
        expect(comparison.timeDeltaPct).toBe(-50);
        expect(comparison.bufferCreateReduction).toBeCloseTo(0.9);
        expect(comparison.textureCreateReduction).toBeCloseTo(0.9);
        expect(comparison.bufferReused).toBe(90);
        expect(comparison.textureReused).toBe(45);
        expect(comparison.memoryDeltaBytes).toBe(600);
        expect(comparison.heapDeltaBytes).toBe(-500);
    });

    it('关闭侧分配为 0 时下降比例按 0 处理（避免除零）', () =>
    {
        const off = makeRun({ scenario: 'pool-off', cycleTimes: [1], bufferCreated: 0, textureCreated: 0 });
        const on = makeRun({ scenario: 'pool-on', cycleTimes: [1], bufferCreated: 0, textureCreated: 0 });

        const comparison = compareBenchmarkRuns(off, on);

        expect(comparison.bufferCreateReduction).toBe(0);
        expect(comparison.textureCreateReduction).toBe(0);
        expect(comparison.timeDeltaPct).toBe(0);
    });
});

describe('recommendPoolDefault（issue #98 阶段 2）', () =>
{
    /** 典型「池化明显占优」的对比 */
    function goodComparison()
    {
        return compareBenchmarkRuns(
            makeRun({ scenario: 'pool-off', cycleTimes: [4], bufferCreated: 100, textureCreated: 50, totalMemory: 1000 }),
            makeRun({
                scenario: 'pool-on',
                cycleTimes: [3.8],
                bufferCreated: 10,
                textureCreated: 5,
                bufferReused: 90,
                textureReused: 45,
                totalMemory: 2 * 1024 * 1024,
            }),
        );
    }

    it('分配明显下降、耗时不回退、显存可控时建议默认开启', () =>
    {
        const recommendation = recommendPoolDefault(goodComparison());

        expect(recommendation.defaultOn).toBe(true);
        expect(recommendation.reasons.join('\n')).toContain('建议默认开启');
    });

    it('耗时回退超过阈值时保持默认关闭', () =>
    {
        const comparison = compareBenchmarkRuns(
            makeRun({ scenario: 'pool-off', cycleTimes: [2], bufferCreated: 100, textureCreated: 50 }),
            makeRun({
                scenario: 'pool-on',
                cycleTimes: [2.5],
                bufferCreated: 10,
                textureCreated: 5,
                bufferReused: 90,
                textureReused: 45,
            }),
        );
        const recommendation = recommendPoolDefault(comparison);

        expect(recommendation.defaultOn).toBe(false);
        expect(recommendation.reasons.join('\n')).toContain('平均耗时回退');
    });

    it('分配下降不明显时保持默认关闭', () =>
    {
        const comparison = compareBenchmarkRuns(
            makeRun({ scenario: 'pool-off', cycleTimes: [2], bufferCreated: 100, textureCreated: 50 }),
            makeRun({ scenario: 'pool-on', cycleTimes: [2], bufferCreated: 95, textureCreated: 48 }),
        );

        expect(recommendPoolDefault(comparison).defaultOn).toBe(false);
    });

    it('显存驻留超过上限时保持默认关闭', () =>
    {
        const comparison = compareBenchmarkRuns(
            makeRun({ scenario: 'pool-off', cycleTimes: [2], bufferCreated: 100, textureCreated: 50, totalMemory: 0 }),
            makeRun({
                scenario: 'pool-on',
                cycleTimes: [2],
                bufferCreated: 10,
                textureCreated: 5,
                totalMemory: 32 * 1024 * 1024,
            }),
        );
        const recommendation = recommendPoolDefault(comparison);

        expect(recommendation.defaultOn).toBe(false);
        expect(recommendation.reasons.join('\n')).toContain('显存驻留超过上限');
    });

    it('阈值可通过参数覆盖', () =>
    {
        const comparison = compareBenchmarkRuns(
            makeRun({ scenario: 'pool-off', cycleTimes: [2], bufferCreated: 100, textureCreated: 50 }),
            // 只下降 10%，按默认 50% 门槛不通过；把门槛降到 5% 后通过
            makeRun({ scenario: 'pool-on', cycleTimes: [2], bufferCreated: 90, textureCreated: 45 }),
        );

        expect(recommendPoolDefault(comparison).defaultOn).toBe(false);
        expect(recommendPoolDefault(comparison, { minCreateReduction: 0.05 }).defaultOn).toBe(true);
    });
});

describe('formatBenchmarkReport（issue #98 阶段 2）', () =>
{
    it('报告包含耗时、分配下降、复用与结论', () =>
    {
        const comparison = compareBenchmarkRuns(
            makeRun({ scenario: 'pool-off', cycleTimes: [4], bufferCreated: 100, textureCreated: 50 }),
            makeRun({
                scenario: 'pool-on',
                cycleTimes: [3],
                bufferCreated: 10,
                textureCreated: 5,
                bufferReused: 90,
                textureReused: 45,
            }),
        );
        const report = formatBenchmarkReport(comparison, recommendPoolDefault(comparison));

        expect(report).toContain('池化关闭');
        expect(report).toContain('池化开启');
        expect(report).toContain('耗时变化');
        expect(report).toContain('GPU 分配下降');
        expect(report).toContain('复用次数');
        expect(report).toContain('结论');
    });
});
