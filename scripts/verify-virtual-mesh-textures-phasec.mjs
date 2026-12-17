#!/usr/bin/env node
/* global window */
/**
 * #1060 Phase C 贴图 GPU 直传 / mip / 真实渲染验收脚本（Node 22 + Playwright headless Chrome + WebGPU）。
 *
 * 覆盖：
 * 1) 1K 程序化 PBR 贴图集（baseColor/normal/ORM/emissive）经 runtime `uploadVtc1ToGpuTexture`：
 *    - 支持 `texture-compression-bc` 设备：BC1 / BC5 / BC4x3 直传 + CPU 重编码 mip 链（11 层）；
 *    - 无 BC 特性设备：CPU 解码 RGBA8 + mip 链回退；
 * 2) WebGPU 真实采样渲染对比（BC1 baseColor / BC5 normal 重建 Z / BC4x3 ORM 三通道 / emissive）：
 *    直传路径 vs RGBA8 回退路径的渲染 PSNR；mip 线性过滤 vs 仅 level 0 的缩小走样对比（相对 CPU box 参考）；
 * 3) 上传/mip 耗时与显存口径（base / 完整 mip 链），0 console/page/validation error；
 * 4) 输出 report.json 与 PNG 截图（不入库，默认 tmp/）。
 *
 * Usage: node scripts/verify-virtual-mesh-textures-phasec.mjs [--out tmp/vm-texture-evidence] [--size 1024]
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { generatePbrSet } from '../tools/vgm-offline/pbr-procedural.mjs';
import {
    VTC1_COLOR_LINEAR, VTC1_COLOR_SRGB, VTC1_ENC_BC1_RGB, VTC1_ENC_BC4X3_RGB, VTC1_ENC_BC5_RG,
    VTC1_SEM_BASE_COLOR, VTC1_SEM_EMISSIVE, VTC1_SEM_NORMAL, VTC1_SEM_ORM, encodeVtc1,
} from '../tools/vgm-offline/vtc1.mjs';
import { encodePng } from '../tools/vgm-offline/avif-interop.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const esbuild = require('esbuild');
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function parseArgs(argv)
{
    const args = {};

    for (let i = 2; i < argv.length; i++)
    {
        const a = argv[i];

        if (!a.startsWith('--')) throw new Error(`Unexpected positional argument: ${a}`);
        const key = a.slice(2).replace(/-([a-z0-9])/g, (_, ch) => ch.toUpperCase());
        const val = argv[++i];

        if (val === undefined) throw new Error(`Missing value for ${a}`);
        args[key] = val;
    }

    return args;
}

const args = parseArgs(process.argv);
const outDir = path.resolve(args.out || path.join(repoRoot, 'tmp/vm-texture-evidence'));
const size = Number(args.size || 1024);
const VIEWPORT = { width: 1440, height: 840 };

function sanitizeText(text)
{
    let s = String(text);

    s = s.split(repoRoot).join('<repo>');
    s = s.replace(/(?<![A-Za-z])[A-Za-z]:[\\/][^\s"'`,;)]*/g, '<local-path>');
    s = s.replace(/(?<![A-Za-z0-9_.-])\/(?:home|Users|tmp|var|mnt|private)\/[^\s"'`,;)]*/g, '<local-path>');

    return s;
}

function sanitizeValue(value)
{
    if (typeof value === 'string') return sanitizeText(value);
    if (Array.isArray(value)) return value.map((v) => sanitizeValue(v));
    if (value && typeof value === 'object')
    {
        const out = {};

        for (const [k, v] of Object.entries(value)) out[k] = sanitizeValue(v);

        return out;
    }

    return value;
}

function gitBinding()
{
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' });
    const status = spawnSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: repoRoot, encoding: 'utf8' });
    const gitHead = head.status === 0 ? head.stdout.trim() : null;
    const dirtyEntries = status.status === 0 ? status.stdout.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => l.slice(3).trim()) : [];

    return { gitHead, workingTreeDirtyAtRun: dirtyEntries.length > 0, dirtyEntries };
}

const gitInfo = gitBinding();
const measuredAt = new Date().toISOString();
const report = {
    format: 'f3d-vm-phasec-textures-gpu-verify/2',
    runId: `1060c-gpu-${measuredAt}`,
    measuredAt,
    date: measuredAt,
    measuredCodeCommit: gitInfo.gitHead,
    gitHead: gitInfo.gitHead,
    workingTreeDirtyAtRun: gitInfo.workingTreeDirtyAtRun,
    dirtyEntries: gitInfo.dirtyEntries,
    command: sanitizeText(`node scripts/verify-virtual-mesh-textures-phasec.mjs ${process.argv.slice(2).join(' ')}`.trim()),
    env: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        osRelease: `${os.type()} ${os.release()}`,
        osVersion: typeof os.version === 'function' ? os.version() : null,
    },
    size,
    checks: [],
    scenarios: {},
    screenshots: [],
};

function log(msg)
{
    console.log(`[vm-tex] ${msg}`);
}

function check(id, pass, detail)
{
    report.checks.push({ id, pass: Boolean(pass), detail: String(detail ?? '') });
    log(`${pass ? 'PASS' : 'FAIL'} ${id}${detail ? ` — ${detail}` : ''}`);
}

function chromeExecutable()
{
    const candidates = [
        process.env.CHROME_PATH,
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        '/usr/bin/google-chrome',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
    ].filter(Boolean);

    return candidates.find((p) => fs.existsSync(p)) || null;
}

async function main()
{
    fs.mkdirSync(path.join(outDir, 'assets'), { recursive: true });
    log(`生成 ${size}² 程序化 PBR 贴图并编码 VTC1 → ${outDir}/assets`);
    const maps = generatePbrSet(size);
    const defs = [
        { name: 'baseColor', semantic: VTC1_SEM_BASE_COLOR, encoding: VTC1_ENC_BC1_RGB, colorSpace: VTC1_COLOR_SRGB },
        { name: 'normal', semantic: VTC1_SEM_NORMAL, encoding: VTC1_ENC_BC5_RG, colorSpace: VTC1_COLOR_LINEAR },
        { name: 'orm', semantic: VTC1_SEM_ORM, encoding: VTC1_ENC_BC4X3_RGB, colorSpace: VTC1_COLOR_LINEAR },
        { name: 'emissive', semantic: VTC1_SEM_EMISSIVE, encoding: VTC1_ENC_BC1_RGB, colorSpace: VTC1_COLOR_SRGB },
    ];
    const assetBytes = {};

    for (const def of defs)
    {
        const enc = encodeVtc1(maps[def.name], size, size, { encoding: def.encoding, semantic: def.semantic, colorSpace: def.colorSpace });

        assetBytes[def.name] = enc.buffer.length;
        fs.writeFileSync(path.join(outDir, 'assets', `${def.name}.vtc1`), enc.buffer);
    }
    report.assets = assetBytes;

    // 浏览器端 bundle：仅打包纯 texture-upload / vtc1 / vtc1-mip（不拉入引擎/渲染器）
    const src = (p) => path.resolve(repoRoot, p).replace(/\\/g, '/');
    const entryPath = path.join(outDir, 'browser-entry.ts');
    const bundlePath = path.join(outDir, 'bundle.js');

    fs.writeFileSync(entryPath, [
        `export { uploadVtc1ToGpuTexture, resolveVtc1GpuFormat } from '${src('packages/virtual-mesh/src/GPU/texture-upload.ts')}';`,
        `export { decodeVtc1 } from '${src('packages/virtual-mesh/src/format/vtc1.ts')}';`,
        `export { generateVtc1MipChain, downsampleRgba8, computeVtc1GpuByteLength } from '${src('packages/virtual-mesh/src/format/vtc1-mip.ts')}';`,
        '',
    ].join('\n'));
    await esbuild.build({
        entryPoints: [entryPath],
        bundle: true,
        format: 'iife',
        globalName: 'VMCBundle',
        platform: 'browser',
        target: 'es2022',
        outfile: bundlePath,
        logLevel: 'silent',
    });

    const pageJs = `/* global VMCBundle, window, document, navigator, performance, btoa, Uint8Array, ArrayBuffer, GPUTextureUsage */
'use strict';
(function () {
  const report = { checks: [], scenarios: {}, screenshots: {} };
  function toBase64(u8) {
    let s = '';
    const chunk = 0x8000;
    for (let i = 0; i < u8.length; i += chunk) s += String.fromCharCode.apply(null, u8.subarray(i, i + chunk));
    return btoa(s);
  }
  function nonBlack(u8, w, h) {
    let n = 0; const hist = new Set();
    for (let i = 0; i < u8.length; i += 4) {
      if (u8[i] > 6 || u8[i+1] > 6 || u8[i+2] > 6) { n++; hist.add((u8[i]>>4)+','+(u8[i+1]>>4)+','+(u8[i+2]>>4)); }
    }
    return { width: w, height: h, nonBgPixels: n, nonBgRatio: Number((n / (w*h)).toFixed(4)), distinctColorBuckets: hist.size };
  }
  function psnrRgba(a, b) {
    let mse = 0, n = 0;
    for (let i = 0; i < a.length; i += 4) for (let c = 0; c < 3; c++) { const d = a[i+c] - b[i+c]; mse += d*d; n++; }
    mse /= Math.max(1, n);
    return mse < 1e-12 ? 99 : 10 * Math.log10(255*255 / mse);
  }
  function meanAbsEnergy(a, w, h) {
    let sum = 0, n = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w - 1; x++) {
      const o = (y*w + x)*4, o2 = o + 4;
      sum += Math.abs((a[o]+a[o+1]+a[o+2])/3 - (a[o2]+a[o2+1]+a[o2+2])/3); n++;
    }
    return sum / Math.max(1, n);
  }
  const WGSL = \`
struct Uniforms { mode: u32, ormDirect: u32, tiling: f32, pad: f32 };
@group(0) @binding(0) var samp: sampler;
@group(0) @binding(1) var baseColorTex: texture_2d<f32>;
@group(0) @binding(2) var normalTex: texture_2d<f32>;
@group(0) @binding(3) var ormRTex: texture_2d<f32>;
@group(0) @binding(4) var ormGTex: texture_2d<f32>;
@group(0) @binding(5) var ormBTex: texture_2d<f32>;
@group(0) @binding(6) var emissiveTex: texture_2d<f32>;
@group(0) @binding(7) var<uniform> u: Uniforms;
struct VOut { @builtin(position) pos: vec4f, @location(0) uv: vec2f };
@vertex fn vs(@builtin(vertex_index) vi: u32) -> VOut {
  var p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  let xy = p[vi];
  var o: VOut;
  o.pos = vec4f(xy, 0.0, 1.0);
  o.uv = vec2f((xy.x + 1.0) * 0.5, (1.0 - xy.y) * 0.5);
  return o;
}
fn toDisplay(c: vec3f) -> vec3f {
  let cc = max(c, vec3f(0.0));
  let lo = cc * 12.92;
  let hi = 1.055 * pow(cc, vec3f(1.0 / 2.4)) - 0.055;
  return clamp(select(hi, lo, cc <= vec3f(0.0031308)), vec3f(0.0), vec3f(1.0));
}
fn sampleOrm(uv: vec2f) -> vec3f {
  let oR = textureSample(ormRTex, samp, uv);
  let oG = textureSample(ormGTex, samp, uv);
  let oB = textureSample(ormBTex, samp, uv);
  return select(oR.rgb, vec3f(oR.r, oG.r, oB.r), u.ormDirect == 1u);
}
fn sampleNormal(uv: vec2f) -> vec3f {
  let t = textureSample(normalTex, samp, uv);
  let nx = t.r * 2.0 - 1.0;
  let ny = t.g * 2.0 - 1.0;
  let nz = sqrt(max(0.0, 1.0 - nx * nx - ny * ny));
  return normalize(vec3f(nx, ny, nz));
}
fn litFrom(base: vec3f, N: vec3f, orm: vec3f, em: vec3f) -> vec3f {
  let L = normalize(vec3f(0.4, 0.55, 0.75));
  let ndl = max(dot(N, L), 0.0);
  let ao = orm.r;
  let rough = clamp(orm.g, 0.08, 1.0);
  let metal = clamp(orm.b, 0.0, 1.0);
  let spec = pow(ndl, mix(64.0, 4.0, rough)) * mix(0.04, 0.6, metal);
  let col = base * (0.18 * ao + ndl * (0.85 / (0.4 + rough)) * ao) + vec3f(spec) * mix(vec3f(0.5), base, metal);
  return vec3f(col) + em * 0.55;
}
@fragment fn fs(in: VOut) -> @location(0) vec4f {
  let uv = in.uv;
  let tile = vec2f(floor(uv.x * 2.0), floor(uv.y * 2.0));
  let local = fract(uv * 2.0);
  // 所有 textureSample 在统一控制流内无条件执行（WGSL 采样导数要求）
  let bcLocal = textureSample(baseColorTex, samp, local).rgb;
  let nLocal = sampleNormal(local);
  let ormLocal = sampleOrm(local);
  let emLocal = textureSample(emissiveTex, samp, local).rgb;
  let bcMain = textureSample(baseColorTex, samp, uv * 2.0).rgb;
  let nMain = sampleNormal(uv * 2.0);
  let ormMain = sampleOrm(uv * 2.0);
  let emMain = textureSample(emissiveTex, samp, uv * 2.0).rgb;
  let bcTile = textureSample(baseColorTex, samp, uv * u.tiling).rgb;
  if (u.mode == 0u) {
    if (tile.x < 0.5 && tile.y < 0.5) {
      return vec4f(toDisplay(bcLocal), 1.0);
    }
    if (tile.x >= 0.5 && tile.y < 0.5) {
      return vec4f(nLocal * 0.5 + 0.5, 1.0);
    }
    if (tile.x < 0.5 && tile.y >= 0.5) {
      return vec4f(ormLocal, 1.0);
    }
    return vec4f(toDisplay(litFrom(bcLocal, nLocal, ormLocal, emLocal)), 1.0);
  }
  if (u.mode == 1u) {
    return vec4f(toDisplay(bcTile), 1.0);
  }
  if (u.mode == 2u) {
    return vec4f(toDisplay(bcMain), 1.0);
  }
  if (u.mode == 3u) {
    return vec4f(nMain * 0.5 + 0.5, 1.0);
  }
  if (u.mode == 4u) {
    return vec4f(ormMain, 1.0);
  }
  return vec4f(toDisplay(litFrom(bcMain, nMain, ormMain, emMain)), 1.0);
}
\`;
  async function readTexture(device, texture, width, height) {
    const bytesPerRow = Math.ceil(width * 4 / 256) * 256;
    const buf = device.createBuffer({ size: bytesPerRow * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const enc = device.createCommandEncoder();
    enc.copyTextureToBuffer({ texture }, { buffer: buf, bytesPerRow, rowsPerImage: height }, { width, height });
    device.queue.submit([enc.finish()]);
    await buf.mapAsync(GPUMapMode.READ);
    const src = new Uint8Array(buf.getMappedRange());
    const out = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) out.set(src.subarray(y * bytesPerRow, y * bytesPerRow + width * 4), y * width * 4);
    buf.unmap(); buf.destroy();
    return out;
  }
  async function renderMode(device, pipeline, textures, sampler, width, height, mode, opts) {
    const target = device.createTexture({ size: [width, height, 1], format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    const ubuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const data = new ArrayBuffer(16);
    const dv = new DataView(data);
    dv.setUint32(0, mode, true); dv.setUint32(4, opts.ormDirect ? 1 : 0, true); dv.setFloat32(8, opts.tiling ?? 1, true); dv.setFloat32(12, 0, true);
    device.queue.writeBuffer(ubuf, 0, data);
    const entries = [];
    const tk = textures;
    const mkView = (tex, noMip) => noMip ? tex.createView({ baseMipLevel: 0, mipLevelCount: 1 }) : tex.createView();
    const noMip = !!opts.noMip && mode === 1;
    entries.push({ binding: 0, resource: sampler });
    entries.push({ binding: 1, resource: mkView(tk.baseColor, noMip) });
    entries.push({ binding: 2, resource: mkView(tk.normal, noMip) });
    entries.push({ binding: 3, resource: mkView(tk.orm[0], noMip) });
    entries.push({ binding: 4, resource: mkView(tk.orm[1], noMip) });
    entries.push({ binding: 5, resource: mkView(tk.orm[2], noMip) });
    entries.push({ binding: 6, resource: mkView(tk.emissive, noMip) });
    entries.push({ binding: 7, resource: { buffer: ubuf } });
    const bg = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries });
    const enc = device.createCommandEncoder();
    const pass = enc.beginRenderPass({ colorAttachments: [{ view: target.createView(), clearValue: { r: 0, g: 0, b: 0, a: 1 }, loadOp: 'clear', storeOp: 'store' }] });
    pass.setPipeline(pipeline); pass.setBindGroup(0, bg); pass.draw(3); pass.end();
    device.queue.submit([enc.finish()]);
    const pixels = await readTexture(device, target, width, height);
    target.destroy(); ubuf.destroy();
    return pixels;
  }
  async function uploadAll(device, files, label) {
    const out = {};
    for (const [name, bytes] of Object.entries(files)) {
      const runs = [];
      let tex = null;
      for (let i = 0; i < 3; i++) {
        if (tex) tex.dispose();
        tex = VMCBundle.uploadVtc1ToGpuTexture(device, bytes, { label: label + '_' + name });
        runs.push({ uploadMs: tex.uploadMs, mipMs: tex.mipMs });
      }
      out[name] = { tex, runs, info: { directCompressed: tex.directCompressed, format: tex.format, formats: tex.formats, requiresNormalReconstructZ: tex.requiresNormalReconstructZ, mipLevelCount: tex.mipLevelCount, mipGenerated: tex.mipGenerated, baseGpuBytes: tex.baseGpuBytes, gpuByteLength: tex.gpuByteLength, decodedRgbaBytes: tex.decodedRgbaBytes, textures: tex.textures.length } };
    }
    return out;
  }
  window.__run = async function () {
    const errors = [];
    report.scenarios.browser = { userAgent: navigator.userAgent };
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) throw new Error('无 WebGPU adapter');
    const hasBc = adapter.features.has('texture-compression-bc');
    report.scenarios.adapter = { hasBc, features: Array.from(adapter.features), info: adapter.info ? { vendor: adapter.info.vendor, architecture: adapter.info.architecture, device: adapter.info.device, description: adapter.info.description } : null };
    const device = await adapter.requestDevice({ requiredFeatures: hasBc ? ['texture-compression-bc'] : [] });
    const adapterNoBc = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    const deviceNoBc = await adapterNoBc.requestDevice({});
    report.scenarios.device = { bcEnabled: device.features.has('texture-compression-bc'), noBcEnabled: deviceNoBc.features.has('texture-compression-bc') };
    device.addEventListener('uncapturederror', (e) => errors.push('validation:' + e.error.message));
    deviceNoBc.addEventListener('uncapturederror', (e) => errors.push('fallbackValidation:' + e.error.message));
    const files = {};
    for (const name of ['baseColor', 'normal', 'orm', 'emissive']) {
      const r = await fetch('/assets/' + name + '.vtc1');
      files[name] = new Uint8Array(await r.arrayBuffer());
    }
    // 上传：直传设备 + 无 BC 回退设备
    const direct = await uploadAll(device, files, 'direct');
    const fallback = await uploadAll(deviceNoBc, files, 'fallback');
    const directSummary = Object.fromEntries(Object.entries(direct).map(([k, v]) => [k, { info: v.info, runs: v.runs }]));
    const fallbackSummary = Object.fromEntries(Object.entries(fallback).map(([k, v]) => [k, { info: v.info, runs: v.runs }]));
    report.scenarios.direct = directSummary;
    report.scenarios.fallback = fallbackSummary;
    const median = (arr) => { const s = [...arr].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
    const sum = (o, key) => Object.values(o).reduce((s, v) => s + median(v.runs.map((r) => r[key])), 0);
    report.scenarios.timing = {
      directUploadMsTotal: sum(direct, 'uploadMs'),
      directMipMsTotal: sum(direct, 'mipMs'),
      fallbackUploadMsTotal: sum(fallback, 'uploadMs'),
      fallbackMipMsTotal: sum(fallback, 'mipMs'),
      directGpuBytesTotal: Object.values(direct).reduce((s, v) => s + v.info.gpuByteLength, 0),
      directBaseGpuBytesTotal: Object.values(direct).reduce((s, v) => s + v.info.baseGpuBytes, 0),
      fallbackGpuBytesTotal: Object.values(fallback).reduce((s, v) => s + v.info.gpuByteLength, 0),
      fallbackBaseGpuBytesTotal: Object.values(fallback).reduce((s, v) => s + v.info.baseGpuBytes, 0),
    };
    // 渲染管线（直传设备与回退设备各自独立 pipeline/sampler，纹理不可跨设备使用）
    async function makePipeline(dev) {
      const smp = dev.createSampler({ addressModeU: 'repeat', addressModeV: 'repeat', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' });
      const mod = dev.createShaderModule({ code: WGSL });
      const comp = await mod.getCompilationInfo();
      if (comp.messages.some((m) => m.type === 'error')) throw new Error('WGSL: ' + comp.messages.filter((m) => m.type === 'error').map((m) => m.lineNum + ':' + m.message).join(' | '));
      const pipe = await dev.createRenderPipelineAsync({ layout: 'auto', vertex: { module: mod, entryPoint: 'vs' }, fragment: { module: mod, entryPoint: 'fs', targets: [{ format: 'rgba8unorm' }] }, primitive: { topology: 'triangle-list' } });
      return { sampler: smp, pipeline: pipe };
    }
    const ctxDirect = await makePipeline(device);
    const ctxFallback = await makePipeline(deviceNoBc);
    const sampler = ctxDirect.sampler;
    const pipeline = ctxDirect.pipeline;
    const texDirect = {
      baseColor: direct.baseColor.tex.texture,
      normal: direct.normal.tex.texture,
      orm: direct.orm.tex.textures,
      emissive: direct.emissive.tex.texture,
    };
    const texFallback = {
      baseColor: fallback.baseColor.tex.texture,
      normal: fallback.normal.tex.texture,
      orm: [fallback.orm.tex.texture, fallback.orm.tex.texture, fallback.orm.tex.texture],
      emissive: fallback.emissive.tex.texture,
    };
    // 1) 渲染对比：直传 BC vs CPU 回退 RGBA8（baseColor/normal/orm/lit）
    const W = 256;
    const modes = { baseColor: 2, normal: 3, orm: 4, lit: 5 };
    const renderCompare = {};
    for (const [name, mode] of Object.entries(modes)) {
      const a = await renderMode(device, ctxDirect.pipeline, texDirect, ctxDirect.sampler, W, W, mode, { ormDirect: true });
      const b = await renderMode(deviceNoBc, ctxFallback.pipeline, texFallback, ctxFallback.sampler, W, W, mode, { ormDirect: false });
      renderCompare[name] = { psnrDb: Number(psnrRgba(a, b).toFixed(2)), maxDiff: (() => { let m = 0; for (let i = 0; i < a.length; i += 4) for (let c = 0; c < 3; c++) m = Math.max(m, Math.abs(a[i+c] - b[i+c])); return m; })() };
    }
    report.scenarios.renderCompare = renderCompare;
    // 2) mip 测试：uv * 16 平铺缩小（输出像素覆盖 16×16 texel 的 64×64 区块? 1024*16/256=64 texel → mip6 16×16）；线性 mip 链 vs 仅 level 0；CPU box 参考（downsample 1024→16）
    const M = 256;
    const tiling = 16;
    const refDim = 16;
    const mipImg = await renderMode(device, ctxDirect.pipeline, texDirect, ctxDirect.sampler, M, M, 1, { ormDirect: true, tiling, noMip: false });
    const noMipImg = await renderMode(device, ctxDirect.pipeline, texDirect, ctxDirect.sampler, M, M, 1, { ormDirect: true, tiling, noMip: true });
    const srcRgba = VMCBundle.decodeVtc1(files.baseColor).rgba;
    const smallRef = VMCBundle.downsampleRgba8(srcRgba, 1024, 1024, refDim, refDim, { srgb: true });
    const refImg = new Uint8Array(M * M * 4);
    for (let y = 0; y < M; y++) for (let x = 0; x < M; x++) {
      const so = ((y % refDim) * refDim + (x % refDim)) * 4;
      const doff = (y * M + x) * 4;
      // reference 为 sRGB 编码值，replicate 作为显示参考；与 GPU 输出（toDisplay 后）同空间近似比较
      refImg[doff] = smallRef[so]; refImg[doff+1] = smallRef[so+1]; refImg[doff+2] = smallRef[so+2]; refImg[doff+3] = 255;
    }
    const mipCompare = {
      width: M, height: M, tiling,
      psnrMipVsCpuRef: Number(psnrRgba(mipImg, refImg).toFixed(2)),
      psnrNoMipVsCpuRef: Number(psnrRgba(noMipImg, refImg).toFixed(2)),
      energyMip: Number(meanAbsEnergy(mipImg, M, M).toFixed(2)),
      energyNoMip: Number(meanAbsEnergy(noMipImg, M, M).toFixed(2)),
      psnrMipVsNoMip: Number(psnrRgba(mipImg, noMipImg).toFixed(2)),
    };
    report.scenarios.mip = mipCompare;
    // mip 对比截图：左 no-mip，右 mip（各 256×256 → 512×256）
    const mipShot = new Uint8Array(M * 2 * M * 4);
    for (let y = 0; y < M; y++) {
      mipShot.set(noMipImg.subarray(y * M * 4, (y + 1) * M * 4), y * M * 2 * 4);
      mipShot.set(mipImg.subarray(y * M * 4, (y + 1) * M * 4), y * M * 2 * 4 + M * 4);
    }
    report.screenshots.mipComparison = { width: M * 2, height: M, base64: toBase64(mipShot), stats: nonBlack(mipShot, M * 2, M) };
    // 3) 视觉 mosaic（1024×640？用 512×512 足够；直传 BC 路径四象限）
    const S = 512;
    const mosaicDirect = await renderMode(device, ctxDirect.pipeline, texDirect, ctxDirect.sampler, S, S, 0, { ormDirect: true });
    const mosaicFallback = await renderMode(deviceNoBc, ctxFallback.pipeline, texFallback, ctxFallback.sampler, S, S, 0, { ormDirect: false });
    report.scenarios.mosaicPsnrDirectVsFallback = Number(psnrRgba(mosaicDirect, mosaicFallback).toFixed(2));
    report.screenshots.mosaicDirect = { width: S, height: S, base64: toBase64(mosaicDirect), stats: nonBlack(mosaicDirect, S, S) };
    report.screenshots.mosaicFallback = { width: S, height: S, base64: toBase64(mosaicFallback), stats: nonBlack(mosaicFallback, S, S) };
    report.scenarios.validationErrors = errors;
    report.scenarios.uploadChecks = {
      directAllCompressed: Object.values(direct).every((v) => v.info.directCompressed),
      fallbackNoneCompressed: Object.values(fallback).every((v) => !v.info.directCompressed),
    };
    return report;
  };
  window.__ready = true;
})();
`;

    fs.writeFileSync(path.join(outDir, 'page.js'), pageJs);
    fs.writeFileSync(path.join(outDir, 'index.html'), `<!doctype html><html><head><meta charset="utf-8"><title>vm textures gpu</title></head><body style="margin:0;background:#000"><canvas id="c" width="16" height="16"></canvas><script src="/bundle.js"></script><script src="/page.js"></script></body></html>`);

    const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.vtc1': 'application/octet-stream', '.png': 'image/png', '.json': 'application/json' };
    const server = http.createServer((req, res) =>
    {
        const urlPath = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
        const file = path.join(outDir, urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, ''));

        if (urlPath === '/favicon.ico')
        {
            res.writeHead(204);

            res.end();

            return;
        }
        if (!file.startsWith(outDir) || !fs.existsSync(file) || fs.statSync(file).isDirectory())
        {
            res.writeHead(404);

            res.end('not found');

            return;
        }
        res.writeHead(200, { 'Content-Type': mime[path.extname(file)] || 'application/octet-stream' });

        fs.createReadStream(file).pipe(res);
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const chromePath = chromeExecutable();

    if (!chromePath) throw new Error('未找到 Chrome 可执行文件（可用 CHROME_PATH 指定）');
    log(`启动 headless Chrome（${chromePath}）→ http://127.0.0.1:${port}/`);
    const browser = await chromium.launch({
        headless: true,
        executablePath: chromePath,
        args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan,WebGPU', '--ignore-gpu-blocklist', '--disable-gpu-sandbox', '--no-sandbox', '--disable-dev-shm-usage'],
    });
    const page = await browser.newPage({ viewport: VIEWPORT, deviceScaleFactor: 1 });
    const consoleErrors = [];
    const pageErrors = [];

    page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
    page.on('pageerror', (err) => pageErrors.push(String(err)));
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'load' });

    const result = await page.evaluate(async () =>
    {
        // 等待 bundle/page 就绪（module/iife 同步加载；仍做一次轮询保护）
        for (let i = 0; i < 50; i++)
        {
            if (window.__ready) break;
            await new Promise((r) => setTimeout(r, 20));
        }
        if (!window.__run) throw new Error('page __run 未就绪');

        return window.__run();
    });

    const browserVersion = browser.version();

    await browser.close();
    server.close();

    report.chrome = { version: browserVersion, headless: true, viewport: { ...VIEWPORT }, deviceScaleFactor: 1, executable: path.basename(chromePath) };
    report.consoleErrors = consoleErrors;
    report.pageErrors = pageErrors;

    // 截图保存 PNG（base64 → PNG）
    for (const [name, shot] of Object.entries(result.screenshots || {}))
    {
        const rgba = Buffer.from(shot.base64, 'base64');
        const pngBuf = encodePng(new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength), shot.width, shot.height);
        const file = path.join(outDir, `${name}.png`);

        fs.writeFileSync(file, pngBuf);
        report.screenshots.push({ name, file: path.basename(file), width: shot.width, height: shot.height, bytes: pngBuf.length, nonBlack: shot.stats });
    }
    report.scenarios = { ...result.scenarios, checksFromPage: result.checks };
    // 判定
    const direct = result.scenarios.direct;
    const fallback = result.scenarios.fallback;
    const expected = {
        baseColor: { format: 'bc1-rgba-unorm-srgb', mipLevelCount: 11 },
        normal: { format: 'bc5-rg-unorm', mipLevelCount: 11, requiresNormalReconstructZ: true },
        orm: { format: 'bc4-r-unorm', mipLevelCount: 11, textures: 3 },
        emissive: { format: 'bc1-rgba-unorm-srgb', mipLevelCount: 11 },
    };

    check('adapterWebGPU', Boolean(result.scenarios.adapter), JSON.stringify(result.scenarios.adapter?.info || {}));
    check('adapterBcFeature', result.scenarios.adapter.hasBc === true, `texture-compression-bc=${result.scenarios.adapter.hasBc}`);
    check('deviceBcEnabled', result.scenarios.device.bcEnabled === true, `bcEnabled=${result.scenarios.device.bcEnabled}`);
    check('deviceNoBcFallback', result.scenarios.device.noBcEnabled === false, `noBcEnabled=${result.scenarios.device.noBcEnabled}`);
    for (const [name, exp] of Object.entries(expected))
    {
        const info = direct[name].info;

        check(`direct_${name}`, info.directCompressed === true && info.format === exp.format && info.mipLevelCount === exp.mipLevelCount
            && (exp.requiresNormalReconstructZ === undefined || info.requiresNormalReconstructZ === exp.requiresNormalReconstructZ)
            && (exp.textures === undefined || info.textures === exp.textures),
        JSON.stringify(info));
        const fb = fallback[name].info;

        check(`fallback_${name}`, fb.directCompressed === false && fb.mipLevelCount === 11 && fb.format.startsWith('rgba8unorm') && fb.decodedRgbaBytes === size * size * 4, JSON.stringify(fb));
    }
    const timing = result.scenarios.timing;

    check('gpuMemoryDirect', timing.directGpuBytesTotal === 4893448, `directFullMip=${timing.directGpuBytesTotal} B base=${timing.directBaseGpuBytesTotal} B`);
    check('gpuMemoryFallback', timing.fallbackGpuBytesTotal === 22369616, `fallbackFullMip=${timing.fallbackGpuBytesTotal} B base=${timing.fallbackBaseGpuBytesTotal} B`);
    check('gpuMemorySaving', timing.fallbackGpuBytesTotal / timing.directGpuBytesTotal > 4.5, `${(timing.fallbackGpuBytesTotal / timing.directGpuBytesTotal).toFixed(2)}×`);
    for (const name of ['baseColor', 'normal', 'orm', 'lit'])
    {
        const psnr = result.scenarios.renderCompare[name].psnrDb;

        check(`renderPsnr_${name}`, psnr > 35, `${psnr} dB (maxDiff=${result.scenarios.renderCompare[name].maxDiff})`);
    }
    const mip = result.scenarios.mip;

    check('mipPsnrMipVsCpuRef', mip.psnrMipVsCpuRef > mip.psnrNoMipVsCpuRef + 5, `mip=${mip.psnrMipVsCpuRef} dB vs no-mip=${mip.psnrNoMipVsCpuRef} dB`);
    check('mipDiffersFromNoMip', mip.psnrMipVsNoMip < 45, `psnrMipVsNoMip=${mip.psnrMipVsNoMip} dB`);
    log(`mip 能量（信息性）：mip=${mip.energyMip} vs no-mip=${mip.energyNoMip}`);
    check('mosaicNonBlack', result.screenshots.mosaicDirect.stats.nonBgRatio > 0.5, `nonBg=${result.screenshots.mosaicDirect.stats.nonBgRatio}`);
    check('mosaicDirectVsFallback', result.scenarios.mosaicPsnrDirectVsFallback > 35, `${result.scenarios.mosaicPsnrDirectVsFallback} dB`);
    check('validationErrors0', (result.scenarios.validationErrors || []).length === 0, `count=${(result.scenarios.validationErrors || []).length}`);
    check('consoleErrors0', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));
    check('pageErrors0', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
    check('uploadPaths', result.scenarios.uploadChecks.directAllCompressed === true && result.scenarios.uploadChecks.fallbackNoneCompressed === true, JSON.stringify(result.scenarios.uploadChecks));

    const finalReport = sanitizeValue(report);

    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(finalReport, null, 2) + '\n');
    const failed = report.checks.filter((c) => !c.pass);

    log(`report: ${path.join(outDir, 'report.json')}（${report.checks.length - failed.length}/${report.checks.length} pass）`);
    for (const s of report.screenshots) log(`截图 ${s.name}: ${s.width}×${s.height} ${s.bytes} B nonBg=${s.nonBlack.nonBgRatio} buckets=${s.nonBlack.distinctColorBuckets}`);
    log(`直传上传合计 ${timing.directUploadMsTotal.toFixed(1)} ms（mip ${timing.directMipMsTotal.toFixed(1)} ms） / 回退 ${timing.fallbackUploadMsTotal.toFixed(1)} ms（mip ${timing.fallbackMipMsTotal.toFixed(1)} ms）`);
    if (failed.length > 0)
    {
        for (const f of failed) console.error(`FAIL ${f.id}: ${f.detail}`);
        process.exit(1);
    }
    log(`RESULT: PASS (${report.checks.length}/${report.checks.length})`);
}

main().catch((err) =>
{
    console.error(err?.stack || err);
    process.exit(1);
});
