const fs = require('fs');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');
const esbuild = require('esbuild');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..', '..');
const OUT = path.join(__dirname, 'out');

function buildAliases() {
    const alias = {};
    const packagesDir = path.join(ROOT, 'packages');
    for (const dir of fs.readdirSync(packagesDir)) {
        const pkgPath = path.join(packagesDir, dir, 'package.json');
        if (!fs.existsSync(pkgPath)) continue;
        try {
            const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
            const src = path.join(packagesDir, dir, 'src', 'index.ts');
            if (pkg.name && fs.existsSync(src)) {
                if (pkg.name.startsWith('@feng3d/')) alias[pkg.name] = src;
                if (pkg.name === 'feng3d') alias['feng3d'] = src;
            }
        } catch (_) { /* ignore */ }
    }
    return alias;
}

async function bundle() {
    fs.mkdirSync(OUT, { recursive: true });
    const result = await esbuild.build({
        entryPoints: [path.join(__dirname, 'harness.ts')],
        bundle: true,
        format: 'iife',
        outfile: path.join(__dirname, 'harness.js'),
        alias: buildAliases(),
        platform: 'browser',
        target: 'es2022',
        sourcemap: false,
        logLevel: 'warning',
    });
    return result;
}

function startServer(dir) {
    return new Promise((resolve) => {
        const server = http.createServer((req, res) => {
            const url = (req.url || '/').split('?')[0];
            if (url === '/favicon.ico') { res.writeHead(204); res.end(); return; }
            const file = path.join(dir, url === '/' ? 'index.html' : url);
            if (!fs.existsSync(file)) { res.writeHead(404); res.end('not found'); return; }
            const ext = path.extname(file);
            const type = ext === '.html' ? 'text/html' : ext === '.js' ? 'text/javascript' : ext === '.png' ? 'image/png' : 'application/octet-stream';
            res.writeHead(200, { 'Content-Type': type });
            fs.createReadStream(file).pipe(res);
        });
        server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
    });
}

(async () => {
    await bundle();
    fs.writeFileSync(path.join(__dirname, 'index.html'), `<!doctype html><html><body style="margin:0;background:#000"><script src="/harness.js"></script></body></html>`);
    const { server, port } = await startServer(__dirname);
    const browser = await chromium.launch({
        headless: true,
        channel: 'chrome',
        args: [
            '--enable-unsafe-webgpu',
            '--enable-features=Vulkan',
            '--ignore-gpu-blocklist',
            '--use-angle=swiftshader',
            '--enable-unsafe-swiftshader',
            '--disable-gpu-sandbox',
        ],
    });
    const page = await browser.newPage();
    const pageErrors = [];
    const consoleMessages = [];
    page.on('pageerror', (e) => pageErrors.push(String(e)));
    page.on('console', (msg) => consoleMessages.push({ type: msg.type(), text: msg.text() }));
    await page.goto(`http://127.0.0.1:${port}/`);
    const git = (args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
    const gitHead = git(['rev-parse', 'HEAD']);
    const workingTreeDirty = git(['status', '--porcelain']).length > 0;
    const report = {
        meta: {
            gitHead,
            workingTreeDirty,
            command: 'node tmp/verify/run.cjs',
            timestamp: new Date().toISOString(),
            browserVersion: browser.version(),
            userAgent: await page.evaluate(() => navigator.userAgent),
            nodeVersion: process.version,
            platform: process.platform,
            policy: 'default legacy (opt-in tsl via ?glslSource=tsl / setMaterialGlslSource / RenderBackend option)',
        },
        pageErrors,
        console: consoleMessages,
    };
    try {
        report.compile = await page.evaluate(() => window.__h.compileCheck('webgl2'));
        report.compile1 = await page.evaluate(() => window.__h.compileCheck('webgl'));
        const saveShot = async (name, dataUrl) => {
            if (!dataUrl) return;
            const b64 = dataUrl.split(',')[1];
            fs.writeFileSync(path.join(OUT, name + '.png'), Buffer.from(b64, 'base64'));
        };
        const runs = [
            ['webgl2-default', { backend: 'webgl', webglVersion: 2, includePbr: true }],
            ['webgl2-tsl', { backend: 'webgl', webglVersion: 2, glslSource: 'tsl', includePbr: true }],
            ['webgl2-legacy', { backend: 'webgl', webglVersion: 2, glslSource: 'legacy', includePbr: true }],
            ['webgl2-tsl-nopbr', { backend: 'webgl', webglVersion: 2, glslSource: 'tsl', includePbr: false }],
            ['webgl2-legacy-nopbr', { backend: 'webgl', webglVersion: 2, glslSource: 'legacy', includePbr: false }],
            ['webgl1-tsl-nopbr', { backend: 'webgl', webglVersion: 1, glslSource: 'tsl', includePbr: false }],
            ['webgl1-tsl-pbr', { backend: 'webgl', webglVersion: 1, glslSource: 'tsl', includePbr: true }],
            ['webgl1-only-point', { backend: 'webgl', webglVersion: 1, glslSource: 'tsl', includePbr: false, only: 'points' }],
            ['webgl2-only-point', { backend: 'webgl', webglVersion: 2, glslSource: 'tsl', includePbr: false, only: 'points' }],
            ['webgl1-only-standard', { backend: 'webgl', webglVersion: 1, glslSource: 'tsl', includePbr: false, only: 'litCube' }],
            ['webgl2-only-standard', { backend: 'webgl', webglVersion: 2, glslSource: 'tsl', includePbr: false, only: 'litCube' }],
            ['webgl2-only-pbr', { backend: 'webgl', webglVersion: 2, glslSource: 'tsl', includePbr: true, only: 'pbrCube' }],
            ['webgpu', { backend: 'webgpu', includePbr: true }],
            ['webgpu-nopbr', { backend: 'webgpu', includePbr: false }],
            ['webgl2-shadow', { backend: 'webgl', webglVersion: 2, glslSource: 'tsl', includePbr: true, shadow: true }],
            ['webgl1-shadow', { backend: 'webgl', webglVersion: 1, glslSource: 'tsl', includePbr: true, shadow: true }],
            ['webgpu-shadow', { backend: 'webgpu', includePbr: true, shadow: true }],
            // 默认 legacy 在 WebGL1 缺少 ES1.00 子集（手写 GLSL 仅 ES3.00），应显式报错而非静默失败
            ['webgl1-default', { backend: 'webgl', webglVersion: 1, includePbr: false }],
        ];
        report.runs = {};
        for (const [name, opts] of runs) {
            const r = await page.evaluate((o) => window.__h.render(o), opts);
            if (r.dataUrl) await saveShot(name, r.dataUrl);
            delete r.dataUrl;
            report.runs[name] = r;
        }
        // save shader layout summary
        const sets = await page.evaluate(() => window.__h.shaderSets());
        fs.writeFileSync(path.join(OUT, 'shader-sets.json'), JSON.stringify(sets, null, 2));
        for (const k of Object.keys(sets)) {
            // drop source code content, keep lengths + layouts
            sets[k].glsl = {
                es3: sets[k].glsl.es3 ? { v: sets[k].glsl.es3.vertex.length, f: sets[k].glsl.es3.fragment.length } : null,
                es1: sets[k].glsl.es1 ? { v: sets[k].glsl.es1.vertex.length, f: sets[k].glsl.es1.fragment.length } : null,
            };
        }
        report.sets = sets;
    } catch (e) {
        report.fatal = String(e && e.stack || e);
    }
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({
        pageErrors: report.pageErrors,
        fatal: report.fatal,
        compile: Object.fromEntries(Object.entries(report.compile?.results || {}).map(([k, v]) => [k, v.link ? (v.vOk && v.fOk && v.link.ok ? 'OK' : { vOk: v.vOk, fOk: v.fOk, link: v.link, vLog: v.vLog, fLog: v.fLog }) : v])),
        compile1: Object.fromEntries(Object.entries(report.compile1?.results || {}).map(([k, v]) => [k, v.link ? (v.vOk && v.fOk && v.link.ok ? 'OK' : { vOk: v.vOk, fOk: v.fOk, link: v.link, vLog: v.vLog, fLog: v.fLog }) : v])),
        runs: Object.fromEntries(Object.entries(report.runs || {}).map(([k, v]) => [k, v.ok ? { backend: v.backend, webglVersion: v.webglVersion, glslSource: v.glslSource, nonBg: v.stats?.nonBg, glErrors: v.glErrors, glTrace: v.glTrace, errors: v.errors?.slice(0, 4), warnings: v.warnings?.slice(0, 4), status: v.status } : { ok: false, error: v.error, errors: v.errors?.slice(0, 4), warnings: v.warnings?.slice(0, 4), glslSource: v.glslSource }])),
    }, null, 2));
    await browser.close();
    server.close();
})();
