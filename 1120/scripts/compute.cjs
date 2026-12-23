const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { PNG } = require('pngjs');

const r = require('./out/report.json');
const OUT = path.join(__dirname, 'out');

function read(n) { return PNG.sync.read(fs.readFileSync(path.join(OUT, n + '.png'))); }
// 像素差异定义：全帧 diff = 任一 RGB 通道差 > 0 的像素；内部区域 diff = 排除两图任一 3x3 梯度 > 24 的边缘并膨胀 2px 后的像素。
function analyze(a, b)
{
    const A = read(a), B = read(b), W = A.width, H = A.height;
    const edge = new Uint8Array(W * H);
    for (const P of [A, B]) for (let y = 0; y < H; y++) for (let x = 0; x < W; x++)
    {
        const i = (y * W + x) * 4;
        for (const [dx, dy] of [[1, 0], [0, 1], [1, 1], [1, -1]])
        {
            const nx = x + dx, ny = y + dy;
            if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
            const j = (ny * W + nx) * 4;
            const d = Math.abs(P.data[i] - P.data[j]) + Math.abs(P.data[i + 1] - P.data[j + 1]) + Math.abs(P.data[i + 2] - P.data[j + 2]);
            if (d > 24) { edge[y * W + x] = 1; edge[ny * W + nx] = 1; }
        }
    }
    const dil = new Uint8Array(W * H), R = 2;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++)
    {
        if (!edge[y * W + x]) continue;
        for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++)
        {
            const nx = x + dx, ny = y + dy;
            if (nx >= 0 && ny >= 0 && nx < W && ny < H) dil[ny * W + nx] = 1;
        }
    }
    let diffAll = 0, diffInt = 0, maxInt = 0, sumInt = 0, maxAll = 0;
    const total = W * H;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++)
    {
        const i = (y * W + x) * 4;
        const d = Math.max(Math.abs(A.data[i] - B.data[i]), Math.abs(A.data[i + 1] - B.data[i + 1]), Math.abs(A.data[i + 2] - B.data[i + 2]));
        if (d > 0)
        {
            diffAll++;
            if (d > maxAll) maxAll = d;
            if (!dil[y * W + x])
            {
                diffInt++;
                if (d > maxInt) maxInt = d;
                sumInt += d;
            }
        }
    }
    return {
        pairs: [a, b], width: W, height: H,
        diffPixels: diffAll, diffRatio: +(diffAll / total).toFixed(4),
        interiorDiffPixels: diffInt, interiorDiffRatio: +(diffInt / total).toFixed(5),
        maxChannelDiff: maxAll, maxInteriorChannelDiff: maxInt,
        meanInteriorDiff: +(sumInt / total).toFixed(4),
    };
}

const out = {
    meta: r.meta,
    thresholds: {
        pixelDiffRule: 'RGB 任一通道差 > 0 记为不同像素；全帧以 256x256 总像素为分母；内部区域排除任一图 3x3 梯度 > 24 的边缘并膨胀 2px',
        pairs: {
            'webgl2-tsl~webgpu': { fullMaxRatio: 0.05, interiorMaxRatio: 0.005, maxInteriorMax: 16 },
            'webgl2-tsl-nopbr~webgpu-nopbr': { fullMaxRatio: 0.05, interiorMaxRatio: 0.002, maxInteriorMax: 16 },
            'webgl2-tsl~webgl2-legacy': { fullMaxRatio: 0.12, interiorMaxRatio: 0.08, maxInteriorMax: 96, note: '仅 PBR 方块区域应不同（手写 GLSL 无 PBR 金属粗糙度）；no-PBR 必须 0 差异' },
            'webgl1-tsl-nopbr~webgl2-tsl-nopbr': { fullMaxRatio: 0, interiorMaxRatio: 0, maxInteriorMax: 0 },
            'webgl1-tsl-pbr~webgl2-tsl': { fullMaxRatio: 0, interiorMaxRatio: 0, maxInteriorMax: 0 },
            'webgl1-only-standard~webgl2-only-standard': { fullMaxRatio: 0, interiorMaxRatio: 0, maxInteriorMax: 0 },
            'webgl1-only-point~webgl2-only-point': { fullMaxRatio: 0, interiorMaxRatio: 0, maxInteriorMax: 0 },
            'webgl2-default~webgl2-legacy': { fullMaxRatio: 0, interiorMaxRatio: 0, maxInteriorMax: 0 },
            'webgl2-tsl-nopbr~webgl2-legacy-nopbr': { fullMaxRatio: 0, interiorMaxRatio: 0, maxInteriorMax: 0 },
            'webgl2-shadow~webgpu-shadow': { fullMaxRatio: 0.05, interiorMaxRatio: 0.005, maxInteriorMax: 16 },
        },
    },
    compile: r.compile,
    compile1: r.compile1,
    pageErrors: r.pageErrors,
    console: r.console || [],
    runs: {},
};
for (const [k, v] of Object.entries(r.runs))
{
    out.runs[k] = v.ok
        ? {
            backend: v.backend, webglVersion: v.webglVersion, glslSource: v.glslSource,
            capabilities: v.capabilities, nonBg: v.stats?.nonBg,
            glErrors: v.glErrors, errors: v.errors?.slice(0, 5), warnings: v.warnings?.slice(0, 5), status: v.status,
        }
        : { ok: false, error: v.error, errors: v.errors, warnings: v.warnings, glslSource: v.glslSource };
}

const pairs = [
    ['webgl2-tsl', 'webgpu'],
    ['webgl2-tsl-nopbr', 'webgpu-nopbr'],
    ['webgl2-tsl', 'webgl2-legacy'],
    ['webgl2-tsl-nopbr', 'webgl2-legacy-nopbr'],
    ['webgl2-default', 'webgl2-legacy'],
    ['webgl2-only-pbr', 'webgl2-only-standard'],
    ['webgl1-tsl-nopbr', 'webgl2-tsl-nopbr'],
    ['webgl1-tsl-pbr', 'webgl2-tsl'],
    ['webgl1-only-standard', 'webgl2-only-standard'],
    ['webgl1-only-point', 'webgl2-only-point'],
    ['webgl1-shadow', 'webgl2-shadow'],
    ['webgl2-shadow', 'webgpu-shadow'],
    ['webgl2-tsl', 'webgl2-shadow'],
    ['webgpu', 'webgpu-shadow'],
];
out.diffs = pairs.map(([a, b]) => analyze(a, b));

// 验收判定
const failures = [];
if (!r.meta || r.meta.workingTreeDirty !== false) failures.push('workingTreeDirty 非 false');
if (r.fatal) failures.push('fatal: ' + r.fatal);
if (r.pageErrors?.length) failures.push('pageErrors 非空');
const compileOk = (c) => Object.values(c?.results || {}).every((x) => x.vOk && x.fOk && x.link?.ok);
if (!compileOk(r.compile)) failures.push('WebGL2 着色器编译/链接失败');
if (!compileOk(r.compile1)) failures.push('WebGL1 着色器编译/链接失败');
for (const [k, v] of Object.entries(r.runs))
{
    if (k === 'webgl1-default')
    {
        if (v.ok) failures.push('webgl1-default 应显式失败');
        if (!String(v.error || '').includes('[WebGL1]')) failures.push('webgl1-default 缺少 WebGL1 显式错误');
        continue;
    }
    if (!v.ok) failures.push(`${k} 运行失败: ${v.error}`);
    if (v.glErrors?.length) failures.push(`${k} 存在 glErrors`);
    if (v.errors?.length) failures.push(`${k} 存在 console.error`);
    if (v.warnings?.some((w) => w.includes('回退到历史手写 GLSL'))) failures.push(`${k} 意外触发 TSL→legacy 回退`);
}
const byName = Object.fromEntries(out.diffs.map((d) => [d.pairs.join('~'), d]));
function checkPair(name, rules)
{
    const d = byName[name];
    if (!d) { failures.push(`缺少 diff ${name}`); return; }
    if (d.diffRatio > rules.fullMaxRatio) failures.push(`${name} 全帧差异 ${d.diffRatio} > ${rules.fullMaxRatio}`);
    if (d.interiorDiffRatio > rules.interiorMaxRatio) failures.push(`${name} 内部差异 ${d.interiorDiffRatio} > ${rules.interiorMaxRatio}`);
    if (d.maxInteriorChannelDiff > rules.maxInteriorMax) failures.push(`${name} 内部最大通道差 ${d.maxInteriorChannelDiff} > ${rules.maxInteriorMax}`);
}
for (const [name, rules] of Object.entries(out.thresholds.pairs)) checkPair(name, rules);

// 显式行为断言
const warns = (k) => (r.runs[k]?.warnings || []).join('\n');
if (!warns('webgl1-tsl-pbr').includes('shadowMap, pointLights, spotLights, envMap')) failures.push('WebGL1 未声明降级特性清单');
if (!warns('webgl1-shadow').includes('跳过 depth-only 渲染通道')) failures.push('WebGL1 shadow 未跳过 depth-only 并告警');
const shadowEffectGL2 = byName['webgl2-tsl~webgl2-shadow'];
const shadowEffectGPU = byName['webgpu~webgpu-shadow'];
if (shadowEffectGL2 && shadowEffectGPU)
{
    if (Math.abs(shadowEffectGL2.diffRatio - shadowEffectGPU.diffRatio) > 0.005) failures.push('WebGL2 阴影效果变化量与 WebGPU 偏差过大');
    if (Math.abs(shadowEffectGL2.meanInteriorDiff - shadowEffectGPU.meanInteriorDiff) > 0.02) failures.push('WebGL2 阴影效果平均内部差与 WebGPU 偏差过大');
}
const webgl1ShadowDiff = byName['webgl1-shadow~webgl2-shadow'];
if (webgl1ShadowDiff && webgl1ShadowDiff.diffRatio <= 0) failures.push('WebGL1 shadow 跳过阴影 Pass 后应产生可见差异（不应与 WebGL2 完全相同）');
out.verdict = { ok: failures.length === 0, failures };

// 产物 SHA256 清单（report/summary 之外先算现有文件；summary 写入后补 summary 自身 SHA 到 manifest）
function sha(file)
{
    const b = fs.readFileSync(file);
    return { bytes: b.length, sha256: crypto.createHash('sha256').update(b).digest('hex') };
}
fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify(out, null, 2));
const artifactFiles = fs.readdirSync(OUT).filter((f) => f !== 'artifact-sha256.json' && (f.endsWith('.png') || f.endsWith('.json'))).sort();
const artifacts = {};
for (const f of artifactFiles) artifacts[f] = sha(path.join(OUT, f));
fs.writeFileSync(path.join(OUT, 'artifact-sha256.json'), JSON.stringify({ gitHead: r.meta?.gitHead, generatedAt: new Date().toISOString(), artifacts }, null, 2));

const allOk = compileOk(r.compile) && compileOk(r.compile1);
console.log('allCompileOk', allOk, 'runs', Object.keys(out.runs).length, 'fatal', r.fatal || null, 'verdict', out.verdict);
for (const [k, v] of Object.entries(out.runs)) if ((v.glErrors?.length || v.errors?.length) && k !== 'webgl1-default') console.log('WARN', k, v.glErrors, v.errors);
for (const d of out.diffs) console.log(JSON.stringify(d));
