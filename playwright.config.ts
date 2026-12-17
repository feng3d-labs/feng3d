import { defineConfig, devices } from 'playwright/test';
import { fileURLToPath } from 'node:url';

// ESM 下没有 __dirname，手动构造
const __dirname = fileURLToPath(new URL('.', import.meta.url));
// 可选：本机并行工作树/调试时指定 dev server 端口与基址（默认 3000 不变，CI 不设置）
const DEV_PORT = process.env.PLAYWRIGHT_DEV_PORT || '3000';
const BASE_URL = process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:3000';

/**
 * Playwright 视觉回归测试配置。
 *
 * - 自动启动 examples 的 vite dev server（端口 3000），已运行则复用
 * - 串行执行（fullyParallel: false）避免多页面抢占 GPU 导致渲染抖动
 * - 截图基线存放在仓库根 .verify/ 目录
 *
 * 用法：
 *   首次生成基线：npx playwright test --update-snapshots
 *   常规验证：    npm run test:e2e
 *   交互调试：    npm run test:e2e:ui
 */
export default defineConfig({
    testDir: './e2e',
    fullyParallel: false,
    workers: 1,
    // 视觉回归在粒子系示例存在偶发小抖动（ratio ~0.02-0.05），重试一次消化
    retries: 1,
    reporter: [['list'], ['html', { open: 'never', outputFolder: '.verify/report' }]],

    // 基线截图输出位置：.verify/<测试文件名>/<截图名>.png
    snapshotPathTemplate: '.verify/{testFileName}/{arg}{ext}',
    outputDir: '.verify/output',

    use: {
        // dev server 基址（配合 webServer 配置），测试里用相对路径 goto
        baseURL: BASE_URL,
        // WebGPU 需要稳定视口，固定尺寸保证像素可复现
        viewport: { width: 800, height: 600 },
        // WebGPU 在某些系统下 headless 不可用，默认 headed；CI 可设 PLAYWRIGHT_HEADLESS=1
        headless: !!process.env.PLAYWRIGHT_HEADLESS,
        // 截图比较容差：抗不同 GPU 厂商间的细微像素差
        screenshot: 'off',
        trace: 'retain-on-failure',
    },

    // 截图断言默认阈值：允许 1% 像素不同
    expect: {
        toHaveScreenshot: {
            maxDiffPixelRatio: 0.01,
            animations: 'disabled',
        },
        timeout: 15000,
    },

    projects: [
        {
            name: 'chromium',
            use: {
                ...devices['Desktop Chrome'],
                // 优先使用系统已装的 Chrome 稳定版（避免依赖 playwright 下载的 CFT）。
                // 若未装系统 Chrome，需先 `npx playwright install chromium` 并移除下面 channel。
                // 可用 PLAYWRIGHT_CHANNEL=msedge 在 Edge 上跑同一套用例（跨浏览器验证，默认仍为 chrome）。
                channel: process.env.PLAYWRIGHT_CHANNEL || 'chrome',
                // 显式启用 WebGPU 相关特性
                launchOptions: {
                    args: [
                        '--enable-unsafe-webgpu',
                        '--enable-features=Vulkan',
                        '--ignore-gpu-blocklist',
                        // CI runner 没有 GPU：允许 Chrome 退回软件 WebGPU（SwiftShader），
                        // 这样 `e2e/particlesystem.spec.ts` 的「运行期无错误」层在 CI 上也真的会执行，
                        // 而不是因为 `navigator.gpu` 不存在、示例初始化就抛错而全红。
                        '--enable-unsafe-swiftshader',
                        // 可选附加参数（空格分隔）：如 `--use-webgpu-adapter=swiftshader` 强制软件冒烟 /
                        // `--use-webgpu-adapter=d3d12` 指定 Windows 后端；默认不附加，不影响既有用例。
                        ...(process.env.VM_E2E_CHROME_ARGS ? process.env.VM_E2E_CHROME_ARGS.split(/\s+/).filter(Boolean) : []),
                    ],
                },
            },
        },
    ],

    // 自动启动 examples dev server
    webServer: {
        command: `npm --prefix packages/feng3d/examples run dev -- --host 127.0.0.1 --port ${DEV_PORT} --strictPort`,
        url: BASE_URL,
        reuseExistingServer: true,
        timeout: 120_000,
        cwd: __dirname,
    },
});
