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
 *
 * 完成后暴露：
 * - `window.__benchReady = true`
 * - `window.__benchResult = { off, on, comparison, recommendation, report }`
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
function makeBufferConfig(seed: number): { size: number; data: ArrayBuffer }
{
    const data = new Uint8Array(bufferSize);

    for (let i = 0; i < data.length; i++) data[i] = (seed + i) & 0xff;

    return { size: bufferSize, data: data.buffer };
}

/** 单 mip、sources 完整覆盖的 rgba8unorm 纹理（池化复用前提） */
function makeTextureConfig(seed: number)
{
    const data = new Uint8Array(textureSize * textureSize * 4);

    data.fill(seed & 0xff);

    return {
        descriptor: {
            size: [textureSize, textureSize] as [number, number],
            format: 'rgba8unorm' as const,
        },
        sources: [{
            __type__: 'TextureDataSource' as const,
            data,
            size: [textureSize, textureSize] as [number, number],
        }],
    };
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
        '状态：完成（window.__benchResult 可读取结构化结果）',
    ]);

    const host = window as unknown as {
        __benchReady: boolean;
        __benchResult: { off: BenchmarkRun; on: BenchmarkRun; comparison: unknown; recommendation: unknown; report: string };
    };

    host.__benchResult = { off, on, comparison, recommendation, report };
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
