#!/usr/bin/env node
/**
 * 新建项目模板的**独立运行冒烟**（#619 第一阶段）。
 *
 * 前提：调用者已对模板（或从模板新建出的项目）真实执行 `npm install && npm run build`。
 * 本脚本只读 `dist/`，用严格 headless Chromium 打开它，不启动可见窗口。
 *
 * 判据分两层：
 * 1. **环境无关**：页面无模块加载失败，`window.__RUN_PREVIEW__.objects > 0`（场景真的读进来了）；
 * 2. **有 WebGPU 时加强**：`started === true` 且提交帧数增长。
 *
 * 无 GPU 的 CI 可能停在 `started: false`，这是 WebGPU adapter 的环境边界；只要错误明确、
 * `objects > 0` 且没有加载失败，就证明 npm 依赖、Vite 产物、ESM 入口与场景数据链是通的。
 *
 * 用法：
 *   node scripts/editor-template-runtime-smoke.mjs [项目目录]
 */
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import { chromium } from 'playwright';

const PROJECT = resolve(process.argv[2] ?? 'packages/editor/resource/template');
const DIST = join(PROJECT, 'dist');
const INDEX = join(DIST, 'index.html');

if (!existsSync(INDEX))
{
    console.error(`❌ 找不到 ${INDEX}：先在 ${PROJECT} 执行 npm install && npm run build`);
    process.exit(1);
}

const CONTENT_TYPES = {
    '.css': 'text/css; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.map': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.wasm': 'application/wasm',
};

const server = createServer((request, response) =>
{
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const pathname = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
    const file = resolve(DIST, `.${pathname}`);

    if (file !== DIST && !file.startsWith(DIST + sep))
    {
        response.writeHead(403).end('Forbidden');
        return;
    }

    if (!existsSync(file) || !statSync(file).isFile())
    {
        response.writeHead(404).end('Not Found');
        return;
    }

    response.writeHead(200, {
        'Content-Type': CONTENT_TYPES[extname(file)] ?? 'application/octet-stream',
        'Cache-Control': 'no-store',
    });
    createReadStream(file).pipe(response);
});

await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));

const address = server.address();
const port = typeof address === 'object' && address ? address.port : 0;
const url = `http://127.0.0.1:${port}/`;
const browser = await chromium.launch({
    headless: true,
    args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--ignore-gpu-blocklist'],
});

let failed = 0;

/**
 * 记一条判据。
 *
 * @param {string} title 判据
 * @param {boolean} ok 是否通过
 * @param {string} detail 细节
 */
function check(title, ok, detail = '')
{
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${title}${detail ? ` — ${detail}` : ''}`);
    if (!ok) failed += 1;
}

try
{
    const page = await browser.newPage();
    const errors = [];

    page.on('console', (message) =>
    {
        if (message.type() === 'error') errors.push(message.text());
    });
    page.on('pageerror', (error) => errors.push(error.message));

    console.log(`[模板运行冒烟] ${PROJECT}`);
    await page.goto(url, { waitUntil: 'load' });
    await page.waitForFunction(() => globalThis.__RUN_PREVIEW__ !== undefined, null, { timeout: 30000 });

    const loadFailurePatterns = [
        /Failed to resolve module specifier/i,
        /does not provide an export named/i,
        /Failed to load resource/i,
        /net::ERR_/i,
        /Importing a module script failed/i,
    ];
    const state = await page.evaluate(() => globalThis.__RUN_PREVIEW__);
    const loadFailures = [...new Set(errors)].filter((text) =>
        loadFailurePatterns.some((pattern) => pattern.test(text)));

    check('模块与场景入口都已执行', typeof state?.objects === 'number', JSON.stringify(state));
    check('默认场景读到对象', state?.objects > 0, `objects=${state?.objects}`);
    check('没有产物加载类错误', loadFailures.length === 0, loadFailures.join(' | '));

    if (state?.started)
    {
        await page.waitForFunction(() => (globalThis.__RUN_PREVIEW__?.frames ?? 0) >= 10, null, { timeout: 10000 });
        const running = await page.evaluate(() => globalThis.__RUN_PREVIEW__);

        check('WebGPU 已启动并持续推进提交循环', running?.frames >= 10, `frames=${running?.frames}`);
    }
    else
    {
        console.log(`  SKIP  WebGPU 提交循环 — 当前环境无可用 adapter；objects=${state?.objects}`
            + ` error=${state?.error ?? '（未报告）'}`);
    }
}
finally
{
    await browser.close();
    await new Promise((resolveClose) => server.close(resolveClose));
}

if (failed > 0)
{
    console.error(`\n❌ 模板独立运行冒烟失败 ${failed} 项`);
    process.exit(1);
}

console.log('\n✅ 模板独立运行冒烟通过：npm 产物可加载，默认场景对象已进入运行入口');
