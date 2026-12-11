import { expect, test } from 'playwright/test';

/**
 * GPU 资源池真实基准（issue #98 阶段 2）。
 *
 * 页面 `src/base/PoolBenchmark.html` 在同一台 device 上先跑「池化关闭」再跑「池化开启」，
 * 每轮创建并销毁 N 个 Buffer / Texture，输出分配次数、每轮耗时、显存与 JS 堆对比。
 * 本用例在 headless Chromium（真实 WebGPU 适配器）里跑一次，守住：
 * - 池化开启后**真实 GPU 分配**降到 0（测量段），且确有复用；
 * - 耗时没有明显回退；
 * - 页面无控制台错误。
 *
 * CI runner 没有 GPU：默认跳过，本机用 `GPU_E2E=1` 运行。若真的没有适配器，
 * 用例会显式 skip 而不是把空白画面当通过。
 */

const EXAMPLES_URL = process.env.EXAMPLES_URL ?? 'http://localhost:3000';

interface PoolCounter
{
    hits: number;
    misses: number;
    creates: number;
    reused: number;
    released: number;
    expired: number;
    destroyed: number;
    idle: number;
}

interface BenchmarkRun
{
    scenario: 'pool-off' | 'pool-on';
    cycleTimes: number[];
    pool: { buffer: PoolCounter; texture: PoolCounter };
    device: {
        bufferCreated: number;
        bufferFreed: number;
        textureCreated: number;
        textureFreed: number;
        totalMemory: number;
    };
}

interface BenchResult
{
    off: BenchmarkRun;
    on: BenchmarkRun;
    comparison: {
        timeDeltaPct: number;
        bufferCreateReduction: number;
        textureCreateReduction: number;
        bufferReused: number;
        textureReused: number;
        memoryDeltaBytes: number;
    };
    recommendation: { defaultOn: boolean; reasons: string[] };
    report: string;
}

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

interface MixedByteResult
{
    budgets: { bufferBytes: number; textureBytes: number };
    params: { buffers: number; bufferSize: number; textures: number; textureSize: number; cycles: number; warmup: number };
    cycles: {
        cycle: number;
        bufferCreated: number;
        textureCreated: number;
        bufferIdleBytes: number;
        textureIdleBytes: number;
    }[];
    final: { buffer: MixedPoolSnapshot; texture: MixedPoolSnapshot };
}

test.skip(!process.env.GPU_E2E, '需要 GPU 环境：GPU_E2E=1 运行（headless）');

test.use({
    headless: true,
    // HUD 截图用固定视口，避免项目里的 Desktop Chrome 设备把视口改成 1280×720
    viewport: { width: 900, height: 700 },
    launchOptions: {
        args: [
            '--enable-unsafe-webgpu',
            '--enable-features=Vulkan',
            '--ignore-gpu-blocklist',
            '--enable-unsafe-swiftshader',
        ],
    },
});

test.describe('GPU 资源池真实基准（#98 阶段 2）', () =>
{
    test('池化开启：真实分配降到 0、确有复用、耗时无明显回退', async ({ page }, testInfo) =>
    {
        // 先进入 http 源：WebGPU 只在 secure context 暴露，about:blank 上 navigator.gpu 是 undefined
        await page.goto(`${EXAMPLES_URL}/`);

        const hasAdapter = await page.evaluate(async () =>
        {
            if (!navigator.gpu) return false;

            return !!(await navigator.gpu.requestAdapter());
        });

        test.skip(!hasAdapter, '当前环境没有可用的 WebGPU 适配器');

        const errors: string[] = [];

        page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
        page.on('pageerror', (error) => errors.push(String(error)));

        const query = 'buffers=8&textures=8&bufferSize=4096&textureSize=64&cycles=200&warmup=15';

        await page.goto(`${EXAMPLES_URL}/src/base/PoolBenchmark.html?${query}`);

        await page.waitForFunction(
            () => (window as unknown as { __benchReady?: boolean; __benchError?: string }).__benchReady === true
                || !!(window as unknown as { __benchError?: string }).__benchError,
            undefined,
            { timeout: 120000 },
        );

        const result = await page.evaluate(() => (window as unknown as {
            __benchResult?: BenchResult;
            __benchError?: string;
        }).__benchResult);
        const mixed = await page.evaluate(() => (window as unknown as {
            __mixedResult?: MixedByteResult;
        }).__mixedResult);

        const benchError = await page.evaluate(() => (window as unknown as { __benchError?: string }).__benchError);

        expect(benchError).toBeUndefined();
        expect(result).toBeTruthy();
        expect(mixed).toBeTruthy();

        const bench = result!;

        // 关闭侧每一轮都真实分配；开启侧测量段应完全没有新的 GPU 分配
        expect(bench.off.device.bufferCreated).toBeGreaterThan(0);
        expect(bench.off.device.textureCreated).toBeGreaterThan(0);
        expect(bench.on.device.bufferCreated).toBe(0);
        expect(bench.on.device.textureCreated).toBe(0);

        // 确有复用（缓冲区 + 纹理）
        expect(bench.comparison.bufferReused).toBeGreaterThan(0);
        expect(bench.comparison.textureReused).toBeGreaterThan(0);

        // 分配次数下降应为 100%
        expect(bench.comparison.bufferCreateReduction).toBeCloseTo(1, 5);
        expect(bench.comparison.textureCreateReduction).toBeCloseTo(1, 5);

        // 耗时不得明显回退（阈值与池化默认建议一致：5%）
        expect(bench.comparison.timeDeltaPct).toBeLessThanOrEqual(5);

        // 显存只多出「一轮闲置资源」的驻留，远低于默认建议的 16 MiB 上限
        expect(bench.comparison.memoryDeltaBytes).toBeGreaterThan(0);
        expect(bench.comparison.memoryDeltaBytes).toBeLessThan(16 * 1024 * 1024);

        // 数据完整到可以给出建议
        expect(bench.recommendation.reasons.length).toBeGreaterThan(0);
        expect(bench.report).toContain('GPU 分配下降');

        // ---- 阶段 3：大纹理 + 小 buffer 混合场景验证字节预算 ----
        const mix = mixed!;

        // 默认参数：32 × 4 KiB buffer（128 KiB，预算一半）与 4 × 512² rgba8（4 MiB，预算 2 MiB）
        expect(mix.budgets.bufferBytes).toBe(32 * 4096 / 2);
        expect(mix.budgets.textureBytes).toBe(4 * 512 * 512 * 4 / 2);

        // 条数上限不设限（1024），池内字节必须被字节预算挡住
        expect(mix.final.buffer.idleBytes).toBeLessThanOrEqual(mix.budgets.bufferBytes);
        expect(mix.final.texture.idleBytes).toBeLessThanOrEqual(mix.budgets.textureBytes);
        expect(mix.final.buffer.peakIdleBytes).toBeLessThanOrEqual(mix.budgets.bufferBytes);
        expect(mix.final.texture.peakIdleBytes).toBeLessThanOrEqual(mix.budgets.textureBytes);

        for (const sample of mix.cycles)
        {
            expect(sample.bufferIdleBytes).toBeLessThanOrEqual(mix.budgets.bufferBytes);
            expect(sample.textureIdleBytes).toBeLessThanOrEqual(mix.budgets.textureBytes);
        }

        // 字节预算确实触发淘汰，且存量资源被复用
        expect(mix.final.buffer.destroyedBytes).toBeGreaterThan(0);
        expect(mix.final.texture.destroyedBytes).toBeGreaterThan(0);
        expect(mix.final.buffer.reused).toBeGreaterThan(0);
        expect(mix.final.texture.reused).toBeGreaterThan(0);

        // 稳态：每轮只需补足预算装不下的部分（buffer 32-16=16，texture 4-2=2）
        const steady = mix.cycles.slice(-3);

        for (const sample of steady)
        {
            expect(sample.bufferCreated).toBe(16);
            expect(sample.textureCreated).toBe(2);
        }

        await page.screenshot({ path: testInfo.outputPath('pool-benchmark.png'), fullPage: true });

        // 方便本地采集数据（PR 证据 / docs 数字）：Playwright 输出里可直接复制
        console.log(`POOL_BENCH_RESULT=${JSON.stringify({
            off: bench.off.device,
            on: bench.on.device,
            comparison: bench.comparison,
            recommendation: bench.recommendation,
        })}`);
        console.log(`POOL_MIXED_RESULT=${JSON.stringify({ budgets: mix.budgets, cycles: mix.cycles, final: mix.final })}`);

        expect(errors).toEqual([]);
    });
});
