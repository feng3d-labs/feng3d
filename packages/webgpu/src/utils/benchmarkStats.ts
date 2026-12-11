/**
 * GPU 资源池基准的数据整理纯函数（issue #98 阶段 2）。
 *
 * 示例页 `packages/feng3d/examples/src/base/PoolBenchmark` 在真实 WebGPU 环境跑完
 * 「池化开 / 关」两个场景后，把原始采样（每轮创建/销毁耗时、池统计、显存、JS 堆）
 * 交给本模块汇总。这里**不依赖 GPU**：只做排序、分位数、比例与阈值判定，
 * 因此可以用普通单测覆盖，不需要真实设备。
 */

/** 采样汇总（单位与输入一致；耗时单位为毫秒） */
export interface BenchmarkSamplesSummary
{
    /** 采样数 */
    readonly count: number;
    /** 最小值 */
    readonly min: number;
    /** 最大值 */
    readonly max: number;
    /** 算术平均值 */
    readonly mean: number;
    /** 中位数 */
    readonly median: number;
    /** 95 分位（最近秩法） */
    readonly p95: number;
    /** 总体标准差（分母为 count） */
    readonly stddev: number;
}

/** 空采样集的汇总（全 0，避免调用方处理 undefined） */
const EMPTY_SUMMARY: BenchmarkSamplesSummary = {
    count: 0,
    min: 0,
    max: 0,
    mean: 0,
    median: 0,
    p95: 0,
    stddev: 0,
};

/**
 * 汇总一组数值采样。
 *
 * p95 采用最近秩法：排序后取第 `ceil(count × 0.95)` 个（1 起算，越界取末项）。
 * 标准差采用总体口径（分母为 count），使同一批采样在任意机器上结果一致。
 *
 * @param values 原始采样（不要求有序，不会被修改）
 */
export function summarizeSamples(values: readonly number[]): BenchmarkSamplesSummary
{
    const count = values.length;

    if (count === 0) return EMPTY_SUMMARY;

    const sorted = [...values].sort((a, b) => a - b);
    let sum = 0;

    for (let i = 0; i < count; i++) sum += sorted[i];

    const mean = sum / count;
    let squared = 0;

    for (let i = 0; i < count; i++)
    {
        const delta = sorted[i] - mean;

        squared += delta * delta;
    }

    const median = count % 2 === 1
        ? sorted[(count - 1) / 2]
        : (sorted[count / 2 - 1] + sorted[count / 2]) / 2;
    const p95Index = Math.min(count - 1, Math.ceil(count * 0.95) - 1);

    return {
        count,
        min: sorted[0],
        max: sorted[count - 1],
        mean,
        median,
        p95: sorted[p95Index],
        stddev: Math.sqrt(squared / count),
    };
}

/** 单个池的读数快照（与 `ResourcePoolStats` 字段一致，便于跨场景对比） */
export interface BenchmarkPoolCounters
{
    readonly hits: number;
    readonly misses: number;
    readonly creates: number;
    readonly reused: number;
    readonly released: number;
    readonly expired: number;
    readonly destroyed: number;
    readonly idle: number;
}

/** GPU 设备资源统计快照（只取基准关心的字段） */
export interface BenchmarkDeviceCounters
{
    /** 累计创建的 GPU 缓冲区数量 */
    readonly bufferCreated: number;
    /** 累计释放的 GPU 缓冲区数量 */
    readonly bufferFreed: number;
    /** 累计创建的 GPU 纹理数量 */
    readonly textureCreated: number;
    /** 累计释放的 GPU 纹理数量 */
    readonly textureFreed: number;
    /** 缓冲区显存（字节） */
    readonly bufferMemory: number;
    /** 纹理显存（字节） */
    readonly textureMemory: number;
    /** 总显存（字节） */
    readonly totalMemory: number;
}

/** 场景参数（写进报告，保证可复现） */
export interface BenchmarkParams
{
    /** 每轮创建的缓冲区数量 */
    readonly buffers: number;
    /** 每个缓冲区字节数 */
    readonly bufferSize: number;
    /** 每轮创建的纹理数量 */
    readonly textures: number;
    /** 每张纹理边长（正方形，rgba8unorm） */
    readonly textureSize: number;
    /** 计入统计的轮数 */
    readonly cycles: number;
    /** 预热轮数（不计入统计） */
    readonly warmupCycles: number;
}

/** 适配器信息（真实 GPU 的可追溯依据） */
export interface BenchmarkAdapterInfo
{
    readonly vendor: string;
    readonly architecture: string;
    readonly device: string;
    readonly description: string;
    /** 是否为回退（软件）适配器 */
    readonly fallback: boolean;
}

/** 单个场景（池化开或关）的完整基准结果 */
export interface BenchmarkRun
{
    /** 场景标识 */
    readonly scenario: 'pool-off' | 'pool-on';
    /** 适配器信息 */
    readonly adapter: BenchmarkAdapterInfo;
    /** 场景参数 */
    readonly params: BenchmarkParams;
    /** 计入统计的每轮创建/销毁耗时（毫秒） */
    readonly cycleTimes: readonly number[];
    /** 两个池的读数快照 */
    readonly pool: {
        readonly buffer: BenchmarkPoolCounters;
        readonly texture: BenchmarkPoolCounters;
    };
    /** 设备资源统计快照 */
    readonly device: BenchmarkDeviceCounters;
    /** JS 堆（字节；浏览器不支持 performance.memory 时为 0） */
    readonly jsHeap: {
        readonly before: number;
        readonly after: number;
        readonly peak: number;
    };
}

/** 开 / 关两个场景的对比结果 */
export interface BenchmarkComparison
{
    readonly offTime: BenchmarkSamplesSummary;
    readonly onTime: BenchmarkSamplesSummary;
    /** 每轮平均耗时的变化百分比（正数表示开启池化后更慢） */
    readonly timeDeltaPct: number;
    /** 缓冲区 GPU 分配次数下降比例（0.95 = 少分配 95%） */
    readonly bufferCreateReduction: number;
    /** 纹理 GPU 分配次数下降比例 */
    readonly textureCreateReduction: number;
    /** 开启池化后的缓冲区复用次数 */
    readonly bufferReused: number;
    /** 开启池化后的纹理复用次数 */
    readonly textureReused: number;
    /** 运行结束时的显存差（开启 - 关闭，字节；正数表示池中驻留占用更多） */
    readonly memoryDeltaBytes: number;
    /** 运行结束时的 JS 堆差（开启 - 关闭，字节） */
    readonly heapDeltaBytes: number;
}

/** 下降比例：`(off - on) / off`；off 为 0 时返回 0 */
function reduction(off: number, on: number): number
{
    if (off <= 0) return 0;

    return (off - on) / off;
}

/**
 * 对比池化关闭与开启两个场景。
 *
 * @param off 关闭池化的结果
 * @param on 开启池化的结果
 */
export function compareBenchmarkRuns(off: BenchmarkRun, on: BenchmarkRun): BenchmarkComparison
{
    const offTime = summarizeSamples(off.cycleTimes);
    const onTime = summarizeSamples(on.cycleTimes);
    const timeDeltaPct = offTime.mean > 0 ? (onTime.mean - offTime.mean) / offTime.mean * 100 : 0;

    return {
        offTime,
        onTime,
        timeDeltaPct,
        bufferCreateReduction: reduction(off.device.bufferCreated, on.device.bufferCreated),
        textureCreateReduction: reduction(off.device.textureCreated, on.device.textureCreated),
        bufferReused: on.pool.buffer.reused,
        textureReused: on.pool.texture.reused,
        memoryDeltaBytes: on.device.totalMemory - off.device.totalMemory,
        heapDeltaBytes: on.jsHeap.after - off.jsHeap.after,
    };
}

/** 默认开启建议的判定阈值 */
export interface PoolDefaultThresholds
{
    /** 至少一类资源的分配次数下降比例达到该值（默认 0.5，即少一半） */
    readonly minCreateReduction?: number;
    /** 允许的平均耗时回退百分比（默认 5，即开启后不得慢过 5%） */
    readonly maxTimeRegressionPct?: number;
    /** 允许多驻留的显存上限（字节，默认 16 MiB） */
    readonly maxMemoryOverheadBytes?: number;
}

/** 默认开启建议 */
export interface PoolDefaultRecommendation
{
    /** 是否建议默认开启池化 */
    readonly defaultOn: boolean;
    /** 逐条理由（中文，可直接展示在 HUD / 文档） */
    readonly reasons: readonly string[];
}

/** 百分比格式化（保留一位小数） */
function pct(value: number): string
{
    return `${(value * 100).toFixed(1)}%`;
}

/**
 * 依据对比结果给出「是否默认开启池化」的建议。
 *
 * 判定必须同时满足三条：分配次数确有明显下降、平均耗时没有明显回退、
 * 运行结束时多驻留的显存不超过上限。任一不满足都保持默认关闭（opt-in），
 * 避免「收益不确定却先承担显存驻留风险」。
 *
 * @param comparison 开 / 关对比
 * @param thresholds 阈值（缺省用注解中的默认值）
 */
export function recommendPoolDefault(
    comparison: BenchmarkComparison,
    thresholds?: PoolDefaultThresholds,
): PoolDefaultRecommendation
{
    const minCreateReduction = thresholds?.minCreateReduction ?? 0.5;
    const maxTimeRegressionPct = thresholds?.maxTimeRegressionPct ?? 5;
    const maxMemoryOverheadBytes = thresholds?.maxMemoryOverheadBytes ?? 16 * 1024 * 1024;

    const maxReduction = Math.max(comparison.bufferCreateReduction, comparison.textureCreateReduction);
    const allocationEnough = maxReduction >= minCreateReduction;
    const timeOk = comparison.timeDeltaPct <= maxTimeRegressionPct;
    const memoryOk = comparison.memoryDeltaBytes <= maxMemoryOverheadBytes;

    const reasons: string[] = [
        `GPU 分配次数下降：缓冲区 ${pct(comparison.bufferCreateReduction)}、`
        + `纹理 ${pct(comparison.textureCreateReduction)}`
        + `（复用 ${comparison.bufferReused} / ${comparison.textureReused} 次）`,
        `每轮平均耗时 ${comparison.offTime.mean.toFixed(3)} ms → ${comparison.onTime.mean.toFixed(3)} ms`
        + `（${comparison.timeDeltaPct >= 0 ? '+' : ''}${comparison.timeDeltaPct.toFixed(1)}%）`,
        `运行结束显存差 ${comparison.memoryDeltaBytes >= 0 ? '+' : ''}`
        + `${(comparison.memoryDeltaBytes / 1024).toFixed(1)} KiB`
        + `（上限 ${(maxMemoryOverheadBytes / 1024).toFixed(0)} KiB）`,
    ];

    if (!allocationEnough)
    {
        reasons.push(`未达到分配下降门槛 ${pct(minCreateReduction)}，池化收益不足`);
    }
    if (!timeOk)
    {
        reasons.push(`平均耗时回退超过 ${maxTimeRegressionPct}%，开启后反而更慢`);
    }
    if (!memoryOk)
    {
        reasons.push('显存驻留超过上限，收益不足以抵消内存占用风险');
    }

    const defaultOn = allocationEnough && timeOk && memoryOk;

    reasons.push(defaultOn
        ? '结论：在该 churn 负载下建议默认开启（分配与耗时全面占优、显存可控）；'
        + '引擎库级默认仍保持 opt-in，由应用按实际负载决定'
        : '结论：保持默认关闭，由 churn 场景显式 opt-in');

    return { defaultOn, reasons };
}

/**
 * 生成可直接展示的文本报告（HUD / PR 证据均可复用）。
 *
 * @param comparison 开 / 关对比
 * @param recommendation 建议（通常由 {@link recommendPoolDefault} 得到）
 */
export function formatBenchmarkReport(
    comparison: BenchmarkComparison,
    recommendation: PoolDefaultRecommendation,
): string
{
    const lines = [
        `池化关闭：每轮均值 ${comparison.offTime.mean.toFixed(3)} ms，`
        + `中位数 ${comparison.offTime.median.toFixed(3)} ms，`
        + `p95 ${comparison.offTime.p95.toFixed(3)} ms`,
        `池化开启：每轮均值 ${comparison.onTime.mean.toFixed(3)} ms，`
        + `中位数 ${comparison.onTime.median.toFixed(3)} ms，`
        + `p95 ${comparison.onTime.p95.toFixed(3)} ms`,
        `耗时变化：${comparison.timeDeltaPct >= 0 ? '+' : ''}${comparison.timeDeltaPct.toFixed(1)}%`,
        `GPU 分配下降：缓冲区 ${pct(comparison.bufferCreateReduction)}、纹理 ${pct(comparison.textureCreateReduction)}`,
        `复用次数：缓冲区 ${comparison.bufferReused}、纹理 ${comparison.textureReused}`,
        `显存差：${(comparison.memoryDeltaBytes / 1024).toFixed(1)} KiB；`
        + `JS 堆差：${(comparison.heapDeltaBytes / 1024).toFixed(1)} KiB`,
        ...recommendation.reasons,
    ];

    return lines.join('\n');
}
