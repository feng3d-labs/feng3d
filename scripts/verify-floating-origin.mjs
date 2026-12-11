#!/usr/bin/env node
/**
 * Floating Origin / 眼相对（eye-relative）真机像素验收脚本（issue #99 阶段 2）。
 *
 * ## 验什么
 *
 * 打开 `packages/feng3d/examples/src/advanced/FloatingOriginTest.html`，让相机在 `1e7`
 * 米量级的世界坐标上以固定步长（默认 0.2 米/帧）横移，分别在**关闭 / 开启** eye-relative
 * 时抓取同一组确定帧，统计相邻帧的像素差：
 *
 *   - **关闭**：上传的是世界坐标，`1e7` 处 f32 间隔为 1 米。步长 0.2 米时，多数相邻帧
 *     因为相机与场景一起被吸附到同一 f32 栅格而**完全不变（像素差 0）**，只有越过栅格
 *     边界时才跳一下——即「冻结若干帧 + 偶尔一跳」的量化台阶，画面表现为卡顿/抖动；
 *   - **开启**：上传的是「物体到相机的距离」，每一步都产生平滑的小幅位移，无零差帧，
 *     步间像素差稳定（波动系数很小）。
 *
 * 脚本会同时输出开关前后的静态截图与帧序列拼图，并写一份 `floating-origin-report.md`，
 * 供 PR 正文 / 评论引用。判据不满足时以非 0 退出（证据无效，不能拿去宣称"抖动消失"）。
 *
 * ## 为什么单独写脚本，而不是加进 e2e 视觉基线
 *
 * 视觉基线的 `.verify/*.png` 需要与生成基线的机器（真实 GPU）逐像素一致；本脚本的目标
 * 恰好是**同一台机器上开关前后的相对差异**，不依赖跨机器基线，因此 headless Chrome +
 * WebGPU（含 SwiftShader 回退）即可运行。
 *
 * ## 用法
 *
 *   npm --prefix packages/feng3d/examples run dev -- --port 3000   # 先起示例站
 *   node scripts/verify-floating-origin.mjs --url http://localhost:3000
 *
 * 常用参数：
 *   --url <站点根>       默认 http://localhost:3000
 *   --out <输出目录>     默认 <系统临时目录>/feng3d-floating-origin-<时间戳>
 *   --samples <帧数>     默认 11
 *   --step <米>          默认 0.2
 *   --scale <量级>       默认 1e7（示例页支持 1e6 / 1e7）
 *   --channel <通道>     默认 chrome（用系统安装的 Chrome）
 *
 * 只以 headless 方式启动浏览器（本仓约定：禁止抢占用户桌面的有头浏览器；见根 AGENTS.md）。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// ---- 参数 ----
const args = process.argv.slice(2);
function argValue(name, fallback)
{
    const index = args.indexOf(name);

    return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback;
}
const url = argValue('--url', 'http://localhost:3000');
const outDir = resolve(argValue('--out', join(tmpdir(), `feng3d-floating-origin-${Date.now()}`)));
const sampleCount = Number(argValue('--samples', '11'));
const stepMeters = Number(argValue('--step', '0.2'));
const scale = Number(argValue('--scale', '1e7'));
const channel = argValue('--channel', 'chrome');

const PAGE_PATH = '/src/advanced/FloatingOriginTest.html';
const HUD_SWEEP = 0.5;
const SETTLE_FRAMES = 3;

mkdirSync(outDir, { recursive: true });

/**
 * 逐像素比较两张 PNG。
 *
 * 忽略 alpha；`changedRatio` 用「任一 RGB 通道差 > 2」的像素占比（规避截图编码噪声），
 * `meanAbsDiff` 是 RGB 三通道绝对差的均值（0~255）。
 */
function diffPng(a, b)
{
    if (a.width !== b.width || a.height !== b.height)
        throw new Error(`尺寸不一致：${a.width}x${a.height} vs ${b.width}x${b.height}`);

    let changed = 0;
    let sumAbs = 0;
    let maxDelta = 0;
    const pixels = a.width * a.height;

    for (let i = 0; i < pixels; i++)
    {
        const offset = i * 4;
        const dr = Math.abs(a.data[offset] - b.data[offset]);
        const dg = Math.abs(a.data[offset + 1] - b.data[offset + 1]);
        const db = Math.abs(a.data[offset + 2] - b.data[offset + 2]);
        const pixelMax = Math.max(dr, dg, db);

        sumAbs += dr + dg + db;
        if (pixelMax > 2) changed++;
        if (pixelMax > maxDelta) maxDelta = pixelMax;
    }

    return {
        meanAbsDiff: sumAbs / (pixels * 3),
        changedRatio: changed / pixels,
        maxDelta,
    };
}

/** 统计一列「相邻帧像素差」的形态：零差帧数、突跳帧数、均值波动系数 */
function summarizeSteps(steps)
{
    const values = steps.map((step) => step.meanAbsDiff);
    const zeros = values.filter((value) => value < 0.05).length;
    const bursts = values.filter((value) => value > 0.5).length;
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
    const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;

    return {
        steps: values.length,
        zeroSteps: zeros,
        burstSteps: bursts,
        maxStepMean: Math.max(...values),
        minStepMean: Math.min(...values),
        meanStepMean: mean,
        /** 波动系数：std / mean。陡峭的「零差 + 突跳」波形远大于平滑位移 */
        coefficientOfVariation: mean === 0 ? Infinity : Math.sqrt(variance) / mean,
    };
}

/** 把若干 PNG 横向拼成一张（帧序列拼图，帧之间留 4px 深色间隔） */
function montage(images, gap = 4)
{
    const width = images.reduce((sum, image) => sum + image.width, 0) + gap * (images.length - 1);
    const height = Math.max(...images.map((image) => image.height));
    const result = new PNG({ width, height });

    for (let i = 0; i < result.data.length; i += 4)
    {
        result.data[i] = 8;
        result.data[i + 1] = 10;
        result.data[i + 2] = 16;
        result.data[i + 3] = 255;
    }

    let offsetX = 0;
    for (const image of images)
    {
        PNG.bitblt(image, result, 0, 0, image.width, image.height, offsetX, 0);
        offsetX += image.width + gap;
    }

    return result;
}

async function waitFrames(page, count)
{
    const start = await page.evaluate(() => globalThis.__floatingOrigin.frames());

    await page.waitForFunction(
        (target) => globalThis.__floatingOrigin.frames() >= target,
        start + count,
        { timeout: 15000 },
    );
}

async function captureMode(page, enabled)
{
    await page.evaluate(([on]) => globalThis.__floatingOrigin.setEnabled(on), [enabled]);
    // 开关本身不是响应式信号：先动一下相机，确保 next frame 的 computed 必然重算
    await page.evaluate(() => globalThis.__floatingOrigin.setSweep(0.4));
    await waitFrames(page, SETTLE_FRAMES);

    const frames = [];

    for (let index = 0; index < sampleCount; index++)
    {
        const sweep = index * stepMeters;

        await page.evaluate((value) => globalThis.__floatingOrigin.setSweep(value), sweep);
        await waitFrames(page, SETTLE_FRAMES);

        const buffer = await page.locator('#webgpu').screenshot({ type: 'png' });
        const name = `${enabled ? 'on' : 'off'}-frame-${String(index).padStart(2, '0')}.png`;

        writeFileSync(join(outDir, name), buffer);
        frames.push({ sweep, name, buffer, png: PNG.sync.read(buffer) });
    }

    const steps = [];
    for (let index = 1; index < frames.length; index++)
    {
        steps.push({
            fromSweep: frames[index - 1].sweep,
            toSweep: frames[index].sweep,
            ...diffPng(frames[index - 1].png, frames[index].png),
        });
    }

    return { enabled, frames, steps, summary: summarizeSteps(steps) };
}

/** 取 HUD 可见的整页截图（供 PR 展示开关状态） */
async function captureHudScreenshot(page, enabled, name)
{
    await page.evaluate(() => globalThis.__floatingOrigin.setHudVisible(true));
    await page.evaluate(([on]) => globalThis.__floatingOrigin.setEnabled(on), [enabled]);
    // 同一个 sweep 连续赋值不会触发响应式更新：先用相邻值制造一次变化
    await page.evaluate(([sweep]) => globalThis.__floatingOrigin.setSweep(sweep + 0.01), [HUD_SWEEP]);
    await waitFrames(page, SETTLE_FRAMES);
    await page.evaluate(([sweep]) => globalThis.__floatingOrigin.setSweep(sweep), [HUD_SWEEP]);
    await waitFrames(page, SETTLE_FRAMES);

    const buffer = await page.screenshot({ type: 'png', path: join(outDir, name) });
    await page.evaluate(() => globalThis.__floatingOrigin.setHudVisible(false));

    return buffer;
}

/** 固定格式的小数（报告表格用） */
function fixed(value, digits = 4)
{
    return Number.isFinite(value) ? value.toFixed(digits) : String(value);
}

const browser = await chromium.launch({
    channel,
    headless: true,
    args: [
        '--enable-unsafe-webgpu',
        '--enable-features=Vulkan',
        '--ignore-gpu-blocklist',
        // 无独显 / CI runner 可能没有 GPU：允许 Chrome 退回软件 WebGPU（SwiftShader）
        '--enable-unsafe-swiftshader',
    ],
});
const page = await browser.newPage({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 1 });
const consoleErrors = [];
page.on('console', (message) =>
{
    if (message.type() !== 'error') return;
    // 示例页没有 favicon，浏览器会请求 /favicon.ico 得到 404；它不是页面运行错误。
    const text = message.text();
    const locationUrl = message.location()?.url ?? '';

    if (text.includes('favicon') || locationUrl.includes('favicon')) return;

    consoleErrors.push(text);
});
page.on('pageerror', (error) => consoleErrors.push(error.message));

try
{
    await page.goto(new URL(PAGE_PATH, url).href, { waitUntil: 'load', timeout: 60000 });

    const hasGpu = await page.evaluate(() => !!globalThis.navigator.gpu);

    if (!hasGpu) throw new Error('浏览器没有 navigator.gpu：本机 WebGPU 不可用，无法做像素验收');

    await page.waitForFunction(() => !!globalThis.__floatingOrigin, undefined, { timeout: 60000 });
    await waitFrames(page, 5);

    await page.evaluate(() => globalThis.__floatingOrigin.setHudVisible(false));
    await page.evaluate(() => globalThis.__floatingOrigin.setAuto(false));
    await page.evaluate(([value]) => globalThis.__floatingOrigin.setScale(value), [scale]);

    const off = await captureMode(page, false);
    const on = await captureMode(page, true);

    // 同一 sweep 下开关前后差异：证明「棋盘本身」也被 f32 量化过
    const midIndex = Math.floor(sampleCount / 2);
    const offVsOn = diffPng(off.frames[midIndex].png, on.frames[midIndex].png);

    // 帧序列拼图：围绕关闭模式下最大的那一跳，取 4 帧；开启模式取同样的帧号
    let burstIndex = -1;
    let burstValue = -1;
    off.steps.forEach((step, index) =>
    {
        if (step.meanAbsDiff > burstValue)
        {
            burstValue = step.meanAbsDiff;
            burstIndex = index;
        }
    });
    const sequenceStart = Math.max(0, Math.min(burstIndex, sampleCount - 5));

    writeFileSync(
        join(outDir, 'sequence-off.png'),
        PNG.sync.write(montage(off.frames.slice(sequenceStart, sequenceStart + 4).map((frame) => frame.png))),
    );
    writeFileSync(
        join(outDir, 'sequence-on.png'),
        PNG.sync.write(montage(on.frames.slice(sequenceStart, sequenceStart + 4).map((frame) => frame.png))),
    );

    await page.evaluate(() => globalThis.__floatingOrigin.setHudVisible(true));
    const offHud = await captureHudScreenshot(page, false, 'off-1e7-hud.png');
    const onHud = await captureHudScreenshot(page, true, 'on-1e7-hud.png');
    writeFileSync(
        join(outDir, 'compare-off-on-1e7.png'),
        PNG.sync.write(montage([PNG.sync.read(offHud), PNG.sync.read(onHud)], 8)),
    );

    // ---- 判据：关闭呈「量化冻结 + 偶尔一跳」的台阶，开启为逐步平滑位移 ----
    // 注意：期望的抖动形态是**多数帧完全不变**（相机与场景一起吸附到同一 f32 栅格），
    // 而不是"整幅大跳"——跳变幅度甚至可能比开启时每步的平滑位移还小，所以判据用
    // 「零差帧占比 + 步间波动系数」区分，而不是比较单步最大差。
    const failures = [];

    if (!(off.summary.zeroSteps >= 2))
        failures.push(`关闭 eye-relative 的零差帧只有 ${off.summary.zeroSteps} 个（期望 ≥ 2：量化冻结）`);
    if (!(off.summary.maxStepMean > 0.05))
        failures.push(`关闭 eye-relative 始终没有任何像素变化（最大步间差 ${fixed(off.summary.maxStepMean)}；期望越过栅格时有一次跳变）`);
    if (!(off.summary.coefficientOfVariation > on.summary.coefficientOfVariation * 3))
        failures.push(`关闭的波动系数 ${fixed(off.summary.coefficientOfVariation)} 未显著高于开启的 ${fixed(on.summary.coefficientOfVariation)}（期望 > 3 倍：冻结+跳变 vs 平滑）`);
    if (!(on.summary.zeroSteps === 0))
        failures.push(`开启 eye-relative 仍出现 ${on.summary.zeroSteps} 个零差帧（期望 0：每步都应平滑位移）`);
    if (!(on.summary.coefficientOfVariation < 0.75))
        failures.push(`开启 eye-relative 的步间波动系数 ${fixed(on.summary.coefficientOfVariation)} 偏大（期望 < 0.75）`);
    if (!(on.summary.minStepMean > 1))
        failures.push(`开启 eye-relative 存在几乎不动的步（最小步间差 ${fixed(on.summary.minStepMean)}，期望 > 1）`);
    if (!(offVsOn.changedRatio > 0.05))
        failures.push(`同一 sweep 下开关前后差异仅 ${fixed(offVsOn.changedRatio * 100, 2)}% 像素（期望 > 5%）`);
    if (consoleErrors.length > 0)
        failures.push(`页面运行期出现 ${consoleErrors.length} 条错误：${consoleErrors.join(' | ')}`);

    const stats = {
        generatedAt: new Date().toISOString(),
        url: new URL(PAGE_PATH, url).href,
        scale: `${scale.toExponential(0)} m`,
        sampleCount,
        stepMeters,
        off,
        on,
        offVsOn,
        sequenceStart,
        consoleErrors,
        failures,
        artifacts: {
            offHud: join(outDir, 'off-1e7-hud.png'),
            onHud: join(outDir, 'on-1e7-hud.png'),
            compare: join(outDir, 'compare-off-on-1e7.png'),
            sequenceOff: join(outDir, 'sequence-off.png'),
            sequenceOn: join(outDir, 'sequence-on.png'),
        },
    };
    stats.off.frames = stats.off.frames.map((frame) => frame.name);
    stats.on.frames = stats.on.frames.map((frame) => frame.name);
    writeFileSync(join(outDir, 'floating-origin-stats.json'), `${JSON.stringify(stats, null, 2)}\n`);

    const stepRows = off.steps.map((step, index) => {
        const onStep = on.steps[index];

        return `| ${step.fromSweep.toFixed(2)} → ${step.toSweep.toFixed(2)} | ${fixed(step.meanAbsDiff)} | ${fixed(step.changedRatio * 100, 2)}% | ${fixed(onStep.meanAbsDiff)} | ${fixed(onStep.changedRatio * 100, 2)}% |`;
    });
    const report = [
        '# Floating Origin 像素验收报告（issue #99 阶段 2）',
        '',
        `- 生成时间：${stats.generatedAt}`,
        `- 页面：${stats.url}`,
        `- 世界坐标量级：${stats.scale}`,
        `- 采样：${sampleCount} 帧，相机每帧横移 ${stepMeters} 米`,
        '',
        '## 结论',
        '',
        `- 关闭 eye-relative：${off.summary.zeroSteps} 个零差帧（共 ${off.summary.steps} 步，量化冻结）、${off.summary.burstSteps} 步有明显跳变（最大步间差 ${fixed(off.summary.maxStepMean)}，波动系数 ${fixed(off.summary.coefficientOfVariation)}）`,
        `- 开启 eye-relative：${on.summary.zeroSteps} 个零差帧（最大步间差 ${fixed(on.summary.maxStepMean)}，波动系数 ${fixed(on.summary.coefficientOfVariation)}）`,
        `- 同一 sweep 下开关前后：${fixed(offVsOn.changedRatio * 100, 2)}% 像素不同（最大通道差 ${offVsOn.maxDelta}）`,
        `- 判据：${failures.length === 0 ? '全部通过 ✅' : `未通过 ❌（${failures.join('；')}）`}`,
        '',
        '## 逐步像素差',
        '',
        '| sweep 区间（米） | 关闭 meanAbsDiff | 关闭变化像素 | 开启 meanAbsDiff | 开启变化像素 |',
        '|---|---|---|---|---|',
        ...stepRows,
        '',
        '## 产物',
        '',
        `- 开关前后整页截图（含 HUD）：${stats.artifacts.offHud} / ${stats.artifacts.onHud}`,
        `- 左右对比拼图：${stats.artifacts.compare}`,
        `- 帧序列拼图：${stats.artifacts.sequenceOff} / ${stats.artifacts.sequenceOn}`,
        `- 原始统计：${join(outDir, 'floating-origin-stats.json')}`,
        '',
    ].join('\n');
    writeFileSync(join(outDir, 'floating-origin-report.md'), report);

    console.log(`输出目录：${outDir}`);
    console.log(`关闭：零差帧 ${off.summary.zeroSteps}/${off.summary.steps}、最大步间差 ${fixed(off.summary.maxStepMean)}、波动系数 ${fixed(off.summary.coefficientOfVariation)}`);
    console.log(`开启：零差帧 ${on.summary.zeroSteps}、波动系数 ${fixed(on.summary.coefficientOfVariation)}、最大步间差 ${fixed(on.summary.maxStepMean)}`);
    console.log(`开关前后同帧差异：${fixed(offVsOn.changedRatio * 100, 2)}% 像素`);

    if (failures.length > 0)
    {
        console.error('像素验收未通过：');
        for (const failure of failures) console.error(`  - ${failure}`);
        process.exitCode = 1;
    }
    else
    {
        console.log('像素验收通过：关闭时呈「量化冻结 + 偶尔一跳」的台阶，开启后为逐步平滑位移。');
    }
}
catch (error)
{
    console.error(`像素验收脚本失败：${error.message}`);
    console.error(`示例站是否已启动？先运行：npm --prefix packages/feng3d/examples run dev`);
    console.error(`仓库根：${repoRoot}`);
    process.exitCode = 1;
}
finally
{
    await browser.close();
}
