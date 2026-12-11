import {
    WGPUBuffer,
    WGPUTexture,
    WebGPU,
    advanceGpuBufferPoolFrame,
    advanceGpuTexturePoolFrame,
    clearGpuBufferPool,
    clearGpuTexturePool,
    compareBenchmarkRuns,
    formatBenchmarkReport,
    getGPUDeviceStats,
    getGpuBufferPoolStats,
    getGpuTexturePoolStats,
    recommendPoolDefault,
    setGpuBufferPoolEnabled,
    setGpuTexturePoolEnabled,
} from '@feng3d/webgpu';
import type {
    BenchmarkAdapterInfo,
    BenchmarkDeviceCounters,
    BenchmarkParams,
    BenchmarkPoolCounters,
    BenchmarkRun,
} from '@feng3d/webgpu';

/**
 * GPU 资源池真实基准页（issue #98 阶段 2，**benchmark 专用**，不进示例导航）。
 *
 * 场景：每轮创建 N 个同规格 Buffer 与 N 个同规格 Texture，立刻销毁，循环若干轮，
 * 制造换装 churn。页面在同一设备上先跑「池化关闭」再跑「池化开启」，用两组数据给出
 * 分配次数、每轮耗时、显存与 JS 堆的对比，并按纯函数 `recommendPoolDefault` 给出
 * 「是否默认开启」的结论。
 *
 * 关键口径：
 * - **分配次数**统计的是真实 `device.createBuffer()` / `device.createTexture()` 调用，
 *   由页面在 device 上包一层计数得到——WGPU 包装类每次都会新建，不能直接用来衡量 GPU 分配。
 * - **每轮耗时**只包住同步的「创建 + 上传 + 销毁 + 推进池帧」，不含等待浏览器的 yield，
 *   避免把 rAF/setTimeout 的调度时间混进来。
 * - **显存**取 `getGPUDeviceStats().totalMemory`（引擎口径）；池化开启时闲置资源仍驻留，
 *   所以运行结束时显存更高是预期行为，也是「默认开启」判定要约束的部分。
 * - **JS 堆**取 `performance.memory`（Chromium 专有），仅作参考。
 *
 * URL 参数（都可选）：
 *   `buffers`（默认 8）、`textures`（默认 8）、`bufferSize`（默认 4096，字节，4 的倍数）、
 *   `textureSize`（默认 64，正方形 rgba8unorm）、`cycles`（默认 90）、`warmup`（默认 10）。
 * 阶段 3 混合字节预算场景另有：`mixBuffers`（默认 32）、`mixBufferSize`（默认 4096）、
 *   `mixTextures`（默认 4）、`mixTextureSize`（默认 512）、`mixBufferBytes`（默认一半总量）、
 *   `mixTextureBytes`（默认一半总量）、`mixCycles`（默认 12）、`mixWarmup`（默认 2）。
 *
 * 完成后暴露：
 * - `window.__benchReady = true`
 * - `window.__benchResult = { off, on, comparison, recommendation, report }`
 * - `window.__mixedResult`（阶段 3 混合字节预算场景的结构化结果）
 * - `window.__benchError`（失败时的错误文本，便于 e2e 定位）
 */

const params = new URLSearchParams(location.search);

function readInt(name: string, fallback: number, min: number): number
{
    const value = Number.parseInt(params.get(name) ?? '', 10);

    return Number.isFinite(value) ? Math.max(min, value) : fallback;
}

const buffers = readInt('buffers', 8, 1);
const textures = readInt('textures', 8, 1);
const bufferSize = Math.max(4, Math.ceil(readInt('bufferSize', 4096, 4) / 4) * 4);
const textureSize = readInt('textureSize', 64, 1);
const cycles = readInt('cycles', 90, 1);
const warmupCycles = readInt('warmup', 10, 0);

// 阶段 3：大纹理 + 小 buffer 混合场景的参数与字节预算
const mixBuffers = readInt('mixBuffers', 32, 1);
const mixBufferSize = Math.max(4, Math.ceil(readInt('mixBufferSize', 4096, 4) / 4) * 4);
const mixTextures = readInt('mixTextures', 4, 1);
const mixTextureSize = readInt('mixTextureSize', 512, 1);
const mixCycles = readInt('mixCycles', 12, 1);
const mixWarmupCycles = readInt('mixWarmup', 2, 0);
const mixBufferBytesTotal = mixBuffers * mixBufferSize;
const mixTextureBytesTotal = mixTextures * mixTextureSize * mixTextureSize * 4;
const mixBufferBytes = readInt('mixBufferBytes', Math.floor(mixBufferBytesTotal / 2), 1);
const mixTextureBytes = readInt('mixTextureBytes', Math.floor(mixTextureBytesTotal / 2), 1);

const hud = document.getElementById('hud') as HTMLDivElement;

function renderHud(lines: readonly string[]): void
{
    hud.textContent = lines.join('\n');
}

function currentHeap(): number
{
    const memory = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;

    return memory ? memory.usedJSHeapSize : 0;
}

/**
 * 让出一次事件循环，给浏览器驱动与 GC 处理机会。
 *
 * 用 `setTimeout(0)` 而不是 rAF：headless 下 rAF 受 60Hz 节流，会把调度时间混进
 * 整体帧节奏；这里只需要把同步 churn 段之间的执行权交回事件循环。
 */
function yieldToBrowser(): Promise<void>
{
    return new Promise((resolve) => setTimeout(resolve, 0));
}

/** 初始数据完整覆盖整个缓冲区（池化复用前提） */
function makeBufferConfigWithSize(seed: number, size: number): { size: number; data: ArrayBuffer }
{
    const data = new Uint8Array(size);

    for (let i = 0; i < data.length; i++) data[i] = (seed + i) & 0xff;

    return { size, data: data.buffer };
}

/** 单 mip、sources 完整覆盖的 rgba8unorm 纹理（池化复用前提） */
function makeTextureConfigWithSize(seed: number, size: number)
{
    const data = new Uint8Array(size * size * 4);

    data.fill(seed & 0xff);

    return {
        descriptor: {
            size: [size, size] as [number, number],
            format: 'rgba8unorm' as const,
        },
        sources: [{
            __type__: 'TextureDataSource' as const,
            data,
            size: [size, size] as [number, number],
        }],
    };
}

/** 基准主场景的 buffer 配置（沿用 `bufferSize` 参数） */
function makeBufferConfig(seed: number)
{
    return makeBufferConfigWithSize(seed, bufferSize);
}

/** 基准主场景的纹理配置（沿用 `textureSize` 参数） */
function makeTextureConfig(seed: number)
{
    return makeTextureConfigWithSize(seed, textureSize);
}

/** 把池读数转成基准数据结构（结构完全一致，仅做类型收窄） */
function toPoolCounters(stats: ReturnType<typeof getGpuBufferPoolStats>): BenchmarkPoolCounters
{
    return {
        hits: stats.hits,
        misses: stats.misses,
        creates: stats.creates,
        reused: stats.reused,
        released: stats.released,
        expired: stats.expired,
        destroyed: stats.destroyed,
        idle: stats.idle,
    };
}

/** 阶段 3 混合场景的池读数快照（含字节维度） */
interface MixedPoolSnapshot
{
    idle: number;
    idleBytes: number;
    releasedBytes: number;
    reused: number;
    reusedBytes: number;
    destroyed: number;
    destroyedBytes: number;
    peakIdleBytes: number;
}

/** 阶段 3 每个周期的采样 */
interface MixedCycleSample
{
    cycle: number;
    bufferCreated: number;
    textureCreated: number;
    bufferIdleBytes: number;
    textureIdleBytes: number;
}

/** 阶段 3 混合字节预算场景结果（window.__mixedResult） */
interface MixedByteResult
{
    budgets: { bufferBytes: number; textureBytes: number };
    params: { buffers: number; bufferSize: number; textures: number; textureSize: number; cycles: number; warmup: number };
    cycles: MixedCycleSample[];
    final: { buffer: MixedPoolSnapshot; texture: MixedPoolSnapshot };
}

/** 只保留字节场景关心的读数 */
function toMixedSnapshot(stats: ReturnType<typeof getGpuBufferPoolStats>): MixedPoolSnapshot
{
    return {
        idle: stats.idle,
        idleBytes: stats.idleBytes,
        releasedBytes: stats.releasedBytes,
        reused: stats.reused,
        reusedBytes: stats.reusedBytes,
        destroyed: stats.destroyed,
        destroyedBytes: stats.destroyedBytes,
        peakIdleBytes: stats.peakIdleBytes,
    };
}

/** 人类可读的字节数 */
function formatBytes(bytes: number): string
{
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;

    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;

    return `${bytes} B`;
}

const benchmarkParams: BenchmarkParams = {
    buffers,
    bufferSize,
    textures,
    textureSize,
    cycles,
    warmupCycles,
};

async function main(): Promise<void>
{
    const adapter = await navigator.gpu?.requestAdapter();

    if (!adapter)
    {
        throw new Error('当前环境没有可用的 WebGPU 适配器');
    }

    const adapterInfo: BenchmarkAdapterInfo = {
        vendor: adapter.info?.vendor ?? 'unknown',
        architecture: adapter.info?.architecture ?? 'unknown',
        device: adapter.info?.device ?? '',
        description: adapter.info?.description ?? '',
        fallback: adapter.isFallbackAdapter,
    };

    const webgpu = await new WebGPU().init();
    const device = webgpu.device;

    // 真实 GPU 分配 / 销毁计数：WGPU 包装类每轮都新建，计数必须挂在 device / GPU 对象上
    let bufferCreates = 0;
    let textureCreates = 0;
    let bufferDestroys = 0;
    let textureDestroys = 0;

    const createBuffer = device.createBuffer.bind(device);

    device.createBuffer = (descriptor: GPUBufferDescriptor) =>
    {
        bufferCreates++;
        const buffer = createBuffer(descriptor);
        const destroy = buffer.destroy.bind(buffer);

        buffer.destroy = () =>
        {
            bufferDestroys++;
            destroy();
        };

        return buffer;
    };

    const createTexture = device.createTexture.bind(device);

    device.createTexture = (descriptor: GPUTextureDescriptor) =>
    {
        textureCreates++;
        const texture = createTexture(descriptor);
        const destroy = texture.destroy.bind(texture);

        texture.destroy = () =>
        {
            textureDestroys++;
            destroy();
        };

        return texture;
    };

    /** 跑一轮 churn，返回同步段耗时（毫秒） */
    async function churnCycle(seed: number): Promise<number>
    {
        const start = performance.now();
        const created: { destroy(): void }[] = [];

        for (let i = 0; i < buffers; i++)
        {
            const wgpuBuffer = WGPUBuffer.getInstance(device, makeBufferConfig(seed + i));

            // 触发 computed，真正分配 / 复用 GPU 缓冲区
            void wgpuBuffer.gpuBuffer;
            created.push(wgpuBuffer);
        }

        for (let i = 0; i < textures; i++)
        {
            const wgpuTexture = WGPUTexture.getInstance(device, makeTextureConfig(seed + i));

            void wgpuTexture.gpuTexture;
            created.push(wgpuTexture);
        }

        // 反向销毁，模拟数据侧 dispose：池化开启时归还入池，否则立即 destroy
        for (let i = created.length - 1; i >= 0; i--) created[i].destroy();

        advanceGpuBufferPoolFrame(device);
        advanceGpuTexturePoolFrame(device);

        const elapsed = performance.now() - start;

        await yieldToBrowser();

        return elapsed;
    }

    async function runScenario(scenario: 'pool-off' | 'pool-on'): Promise<BenchmarkRun>
    {
        // 池化开启：容量足够容纳一轮的全部对象，并保留 2 帧供复用
        if (scenario === 'pool-on')
        {
            setGpuBufferPoolEnabled(true, Math.max(64, buffers * 4), 2, Math.max(8, buffers * 2));
            setGpuTexturePoolEnabled(true, Math.max(64, textures * 4), 2, Math.max(8, textures * 2));
        }

        const heapBefore = currentHeap();
        let heapPeak = heapBefore;

        for (let i = 0; i < warmupCycles; i++)
        {
            await churnCycle(1000 + i);
            heapPeak = Math.max(heapPeak, currentHeap());
        }

        // 测量段起点：真实分配 / 销毁、池读数都按增量计算，排除预热
        const bufferCreatesAtStart = bufferCreates;
        const textureCreatesAtStart = textureCreates;
        const bufferDestroysAtStart = bufferDestroys;
        const textureDestroysAtStart = textureDestroys;
        const bufferPoolAtStart = toPoolCounters(getGpuBufferPoolStats(device));
        const texturePoolAtStart = toPoolCounters(getGpuTexturePoolStats(device));

        const cycleTimes: number[] = [];

        for (let i = 0; i < cycles; i++)
        {
            cycleTimes.push(await churnCycle(i));
            heapPeak = Math.max(heapPeak, currentHeap());
        }

        // 等 GPU 队列排空后再读显存，避免统计落后于提交
        await device.queue.onSubmittedWorkDone();

        const deviceStats = getGPUDeviceStats(device);
        const bufferPoolEnd = toPoolCounters(getGpuBufferPoolStats(device));
        const texturePoolEnd = toPoolCounters(getGpuTexturePoolStats(device));

        const deviceCounters: BenchmarkDeviceCounters = {
            bufferCreated: bufferCreates - bufferCreatesAtStart,
            bufferFreed: bufferDestroys - bufferDestroysAtStart,
            textureCreated: textureCreates - textureCreatesAtStart,
            textureFreed: textureDestroys - textureDestroysAtStart,
            bufferMemory: deviceStats.bufferMemory,
            textureMemory: deviceStats.textureMemory,
            totalMemory: deviceStats.totalMemory,
        };

        return {
            scenario,
            adapter: adapterInfo,
            params: benchmarkParams,
            cycleTimes,
            pool: {
                buffer: subtractPoolCounters(bufferPoolEnd, bufferPoolAtStart),
                texture: subtractPoolCounters(texturePoolEnd, texturePoolAtStart),
            },
            device: deviceCounters,
            jsHeap: { before: heapBefore, after: currentHeap(), peak: heapPeak },
        };
    }

    /**
     * 阶段 3：大纹理 + 小 buffer 混合场景，验证**字节预算**淘汰。
     *
     * 条数上限故意放大到不会触发（1024），只让 `maxIdleBytes` 生效：每轮创建
     * `mixBuffers` 条 4 KiB buffer 与 `mixTextures` 张 512² rgba8 纹理（各 1 MiB），
     * 全部归还后由字节预算决定能留下多少。稳态下每轮真实分配应约为
     * 「总量 − 预算能容纳的量」，池内字节数不超过预算。
     */
    async function runMixedByteScenario(): Promise<MixedByteResult>
    {
        clearGpuBufferPool(device);
        clearGpuTexturePool(device);
        // 预算分别取总量的一半，确保既有淘汰也有复用
        setGpuBufferPoolEnabled(true, 1024, 2, 1024, mixBufferBytes);
        setGpuTexturePoolEnabled(true, 1024, 2, 1024, mixTextureBytes);

        const cycles: MixedCycleSample[] = [];

        for (let cycle = -mixWarmupCycles; cycle < mixCycles; cycle++)
        {
            const bufferCreatesBefore = bufferCreates;
            const textureCreatesBefore = textureCreates;
            const created: { destroy(): void }[] = [];

            for (let i = 0; i < mixBuffers; i++)
            {
                const wgpuBuffer = WGPUBuffer.getInstance(device, makeBufferConfigWithSize(cycle * 1000 + i, mixBufferSize));

                void wgpuBuffer.gpuBuffer;
                created.push(wgpuBuffer);
            }

            for (let i = 0; i < mixTextures; i++)
            {
                const wgpuTexture = WGPUTexture.getInstance(device, makeTextureConfigWithSize(cycle * 1000 + i, mixTextureSize));

                void wgpuTexture.gpuTexture;
                created.push(wgpuTexture);
            }

            for (let i = created.length - 1; i >= 0; i--) created[i].destroy();
            advanceGpuBufferPoolFrame(device);
            advanceGpuTexturePoolFrame(device);

            if (cycle >= 0)
            {
                const bufferStats = getGpuBufferPoolStats(device);
                const textureStats = getGpuTexturePoolStats(device);

                cycles.push({
                    cycle,
                    bufferCreated: bufferCreates - bufferCreatesBefore,
                    textureCreated: textureCreates - textureCreatesBefore,
                    bufferIdleBytes: bufferStats.idleBytes,
                    textureIdleBytes: textureStats.idleBytes,
                });
            }

            await yieldToBrowser();
        }

        const result: MixedByteResult = {
            budgets: { bufferBytes: mixBufferBytes, textureBytes: mixTextureBytes },
            params: {
                buffers: mixBuffers,
                bufferSize: mixBufferSize,
                textures: mixTextures,
                textureSize: mixTextureSize,
                cycles: mixCycles,
                warmup: mixWarmupCycles,
            },
            cycles,
            final: {
                buffer: toMixedSnapshot(getGpuBufferPoolStats(device)),
                texture: toMixedSnapshot(getGpuTexturePoolStats(device)),
            },
        };

        clearGpuBufferPool(device);
        clearGpuTexturePool(device);
        setGpuBufferPoolEnabled(false);
        setGpuTexturePoolEnabled(false);

        return result;
    }

    renderHud([
        'GPU 资源池基准（issue #98 阶段 2）',
        `适配器：${adapterInfo.vendor} / ${adapterInfo.architecture}${adapterInfo.fallback ? '（软件回退）' : '（硬件）'}`,
        `参数：${buffers} buffers × ${bufferSize}B，${textures} textures × ${textureSize}²，`
        + `${cycles} 轮（+${warmupCycles} 预热）`,
        '',
        '正在运行“池化关闭”…',
    ]);

    const off = await runScenario('pool-off');

    renderHud([
        'GPU 资源池基准（issue #98 阶段 2）',
        `适配器：${adapterInfo.vendor} / ${adapterInfo.architecture}`,
        `参数：${buffers} buffers × ${bufferSize}B，${textures} textures × ${textureSize}²，`
        + `${cycles} 轮（+${warmupCycles} 预热）`,
        '',
        '正在运行“池化开启”…',
        `关闭侧已采集：buffer 分配 ${off.device.bufferCreated} 次，`
        + `texture 分配 ${off.device.textureCreated} 次`,
    ]);

    const on = await runScenario('pool-on');

    // 阶段 3：大纹理 + 小 buffer 混合场景（字节预算）
    renderHud([
        'GPU 资源池基准（issue #98 阶段 2）',
        `适配器：${adapterInfo.vendor} / ${adapterInfo.architecture}`,
        '',
        '正在运行阶段 3「大纹理 + 小 buffer 混合字节预算」场景…',
    ]);

    const mixed = await runMixedByteScenario();
    const steady = mixed.cycles.slice(-3);
    const steadyBufferCreated = Math.round(steady.reduce((sum, sample) => sum + sample.bufferCreated, 0) / steady.length);
    const steadyTextureCreated = Math.round(steady.reduce((sum, sample) => sum + sample.textureCreated, 0) / steady.length);

    // 释放池中闲置资源，避免页面后续操作继续占用显存（结果已采集）
    clearGpuBufferPool(device);
    clearGpuTexturePool(device);
    setGpuBufferPoolEnabled(false);
    setGpuTexturePoolEnabled(false);

    const comparison = compareBenchmarkRuns(off, on);
    const recommendation = recommendPoolDefault(comparison);
    const report = formatBenchmarkReport(comparison, recommendation);

    renderHud([
        'GPU 资源池基准（issue #98 阶段 2）',
        `适配器：${adapterInfo.vendor} / ${adapterInfo.architecture}${adapterInfo.fallback ? '（软件回退）' : '（硬件）'}`,
        `参数：${buffers} buffers × ${bufferSize}B，${textures} textures × ${textureSize}²，`
        + `${cycles} 轮（+${warmupCycles} 预热）`,
        '',
        report,
        '',
        `真实分配：关闭 ${off.device.bufferCreated}+${off.device.textureCreated} 次 → `
        + `开启 ${on.device.bufferCreated}+${on.device.textureCreated} 次（buffer+texture）`,
        `显存：关闭 ${(off.device.totalMemory / 1024).toFixed(1)} KiB → `
        + `开启 ${(on.device.totalMemory / 1024).toFixed(1)} KiB`,
        '',
        '阶段 3 混合字节预算（大纹理 + 小 buffer，条数上限不设限）：',
        `  参数：${mixBuffers} buffer × ${formatBytes(mixBufferSize)}，`
        + `${mixTextures} texture × ${mixTextureSize}²（${formatBytes(mixTextureSize * mixTextureSize * 4)}），`
        + `${mixCycles} 轮（+${mixWarmupCycles} 预热）`,
        `  buffer：预算 ${formatBytes(mixed.budgets.bufferBytes)}，池内 ${formatBytes(mixed.final.buffer.idleBytes)}，`
        + `稳态每轮新建 ${steadyBufferCreated} 条`,
        `  texture：预算 ${formatBytes(mixed.budgets.textureBytes)}，池内 ${formatBytes(mixed.final.texture.idleBytes)}，`
        + `稳态每轮新建 ${steadyTextureCreated} 张`,
        `  淘汰字节：buffer ${formatBytes(mixed.final.buffer.destroyedBytes)}，`
        + `texture ${formatBytes(mixed.final.texture.destroyedBytes)}`,
        '',
        '状态：完成（window.__benchResult / window.__mixedResult 可读取结构化结果）',
    ]);

    const host = window as unknown as {
        __benchReady: boolean;
        __benchResult: { off: BenchmarkRun; on: BenchmarkRun; comparison: unknown; recommendation: unknown; report: string };
        __mixedResult: MixedByteResult;
    };

    host.__benchResult = { off, on, comparison, recommendation, report };
    host.__mixedResult = mixed;
    host.__benchReady = true;
}

/** 测量段池读数的增量（池统计是累计值） */
function subtractPoolCounters(
    end: BenchmarkPoolCounters,
    start: BenchmarkPoolCounters,
): BenchmarkPoolCounters
{
    return {
        hits: end.hits - start.hits,
        misses: end.misses - start.misses,
        creates: end.creates - start.creates,
        reused: end.reused - start.reused,
        released: end.released - start.released,
        expired: end.expired - start.expired,
        destroyed: end.destroyed - start.destroyed,
        idle: end.idle,
    };
}

main().catch((error) =>
{
    const host = window as unknown as { __benchError: string };

    host.__benchError = String(error);
    renderHud([`基准运行失败：${String(error)}`]);
});
