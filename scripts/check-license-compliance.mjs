#!/usr/bin/env node
/**
 * #1057 许可与合规基础门禁。
 *
 * ## 它防的是什么
 *
 * M1 复用了 webgpu-virtual-mesh（Apache-2.0，commit 563e2b04…）的离线工具与两份 WGSL 测试样本。
 * Apache-2.0 §4 的义务（许可证副本、第三方声明、修改声明、保留署名）以及本仓的命名/资产纪律，
 * 此前只写在 issue 与文档里，**没有机器执行者**：副本被改、声明漏登、文件头被删、禁用词混入、
 * 本地绝对路径遗留或大资产误入库，都不会让任何既有门禁变红。
 *
 * 本脚本把 #1057 AC-1..AC-4 的仓库内可判定部分变成可重复检查，并挂在 `prelint:ci` 上（随
 * `npm run lint:ci` 进 CI）。它**不依赖 git / 网络 / 第三方包**，干净 clone 可直接运行。
 *
 * ## 判据
 *
 * | # | 判据 | 依据 |
 * |---|---|---|
 * | 1 | `LICENSE-APACHE-2.0` 为上游 Apache-2.0 原件（11,357 B、sha256 一致）；根 `LICENSE`（feng3d MIT）未改动 | #1057 AC-1 / AC-4 |
 * | 2 | `THIRD_PARTY_NOTICES.md` 含项目名/来源 URL/commit/许可证/署名/无 NOTICE 事实/使用范围/修改说明/日期/CC0 说明，且每个复用/改写文件都登记、无重复行 | #1057 AC-1 |
 * | 3 | 每个复用/改写/原文 fixture 文件头（前 5 行）含来源 URL、commit、修改日期与 `THIRD_PARTY_NOTICES.md` 指针 | #1057 AC-2 |
 * | 4 | VM 相关新增/修改内容中商标禁用词 0 命中（范围见 `TRADEMARK_SCAN_PATHS`） | #1057 AC-3 |
 * | 5 | VM 相关文本无本地绝对路径残留（盘符 `D:` / WSL 挂载路径等）；VM 相关目录无二进制/大资产入库 | #1057 验收步骤 |
 * | 6 | `@feng3d/webgpu` 许可声明仍为 MIT（与实际第三方代码一致；原型阶段无新包） | #1057 AC-4 |
 *
 * 判定对象是**仓库内容**；`scripts/` 下门禁自身不参与商标/路径扫描（其中的判定正则需要包含禁用词，
 * 已用字符串拼接避免源码里出现连续词形）。仓库既有 `packages/editor` 的导航方案文案不属于 VM 内容。
 *
 * 用法：`node scripts/check-license-compliance.mjs`
 * 退出码：0 通过；1 存在失败项（逐条打印原因）。
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertScanVolume } from './scan-volume.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** 上游来源与锁定 commit（与 THIRD_PARTY_NOTICES.md 一致） */
const VM_URL = 'https://github.com/ericflo/webgpu-virtual-mesh';
const VM_COMMIT = '563e2b04bdfeeb52ebbcc7da6d061f2a433a4167';
const VM_MODIFIED_DATE = '2026-12-16';

/** Apache-2.0 副本（上游 LICENSE 原件，11,357 B）与 feng3d MIT LICENSE 的冻结读数 */
const APACHE2_LICENSE = {
    path: 'LICENSE-APACHE-2.0',
    bytes: 11357,
    sha256: 'c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4',
};
const FENG3D_LICENSE = {
    path: 'LICENSE',
    sha256: 'fe1e2df99cbb11f3c5fb9adb89f840dbfb8485360f96b170ea02a751a2c960ae',
};
const NOTICES_PATH = 'THIRD_PARTY_NOTICES.md';
const COMPLIANCE_DOC = 'docs/virtual-mesh-compliance.md';

/**
 * 已复用/改写/原文入库的 VM 文件清单（与 THIRD_PARTY_NOTICES.md 登记表逐行对应）。
 * 新增复用必须先补 `THIRD_PARTY_NOTICES.md`、文件头声明与本清单。
 */
const REUSED_FILES = [
    { path: 'tools/vgm-builder/main.cpp', upstream: 'tools/vgm-builder/main.cpp', kind: '原样 vendor（仅加声明头）' },
    { path: 'tools/vgm-builder/cluster_dag.hpp', upstream: 'tools/vgm-builder/cluster_dag.hpp', kind: '原样 vendor（仅加声明头）' },
    { path: 'tools/vgm-builder/meshlet_partition.hpp', upstream: 'tools/vgm-builder/meshlet_partition.hpp', kind: '原样 vendor（仅加声明头）' },
    { path: 'tools/vgm-builder/vgm_format.hpp', upstream: 'tools/vgm-builder/vgm_format.hpp', kind: '原样 vendor（仅加声明头）' },
    { path: 'tools/vgm-builder/mesh_gen.hpp', upstream: 'tools/vgm-builder/mesh_gen.hpp', kind: '原样 vendor（仅加声明头）' },
    { path: 'tools/vgm-offline/vgm-meta.mjs', upstream: 'tools/vgm-meta.mjs', kind: '原样 vendor（仅加声明头）' },
    { path: 'tools/vgm-offline/compress-textures.py', upstream: 'tools/compress-textures.py', kind: '改写' },
    { path: 'tools/vgm-offline/pack-static-min.mjs', upstream: 'tools/pack-static.mjs', kind: '改写' },
    { path: 'packages/webgpu/test/fixtures/vm/cull_select.wgsl', upstream: 'src/engine/shaders/cull_select.wgsl', kind: '原文测试 fixture（仅加声明头）' },
    { path: 'packages/webgpu/test/fixtures/vm/hiz_build.wgsl', upstream: 'src/engine/shaders/hiz_build.wgsl', kind: '原文测试 fixture（仅加声明头）' },
];

/** 商标禁用词扫描范围：VM 相关新增/修改内容（含 #1057 文档与检查范围） */
const TRADEMARK_SCAN_PATHS = [
    'tools',
    'THIRD_PARTY_NOTICES.md',
    'README.md',
    'docs/README.md',
    'docs/virtual-mesh-prototype.md',
    'docs/virtual-mesh-offline-pipeline.md',
    'docs/virtual-mesh-webgpu-spike.md',
    COMPLIANCE_DOC,
    'packages/webgpu/examples/src/webgpu/virtualMeshCapabilitySpike',
    'packages/webgpu/test/fixtures/vm',
    'packages/webgpu/test/virtualMeshCapabilitySpike.spec.ts',
    'packages/webgpu/src/data/DispatchIndirect.ts',
    'packages/webgpu/src/data/ComputeObject.ts',
    'packages/webgpu/src/internal/runComputeObject.ts',
    'packages/webgpu/src/caches/WGPUTimestampQuery.ts',
    'packages/feng3d/examples/src',
    'packages/virtual-mesh',
];

/** 资产体积/二进制扫描范围：仅 VM 相关目录与文件（不含体量较大的既有示例树） */
const ASSET_SCAN_PATHS = [
    'tools',
    'THIRD_PARTY_NOTICES.md',
    'docs/virtual-mesh-prototype.md',
    'docs/virtual-mesh-offline-pipeline.md',
    'docs/virtual-mesh-webgpu-spike.md',
    COMPLIANCE_DOC,
    'packages/webgpu/examples/src/webgpu/virtualMeshCapabilitySpike',
    'packages/webgpu/test/fixtures/vm',
    'packages/webgpu/test/virtualMeshCapabilitySpike.spec.ts',
    'packages/webgpu/src/data/DispatchIndirect.ts',
    'packages/webgpu/src/data/ComputeObject.ts',
    'packages/webgpu/src/internal/runComputeObject.ts',
    'packages/webgpu/src/caches/WGPUTimestampQuery.ts',
];

/** 必须存在的核心路径（防止扫描根改名后判据平凡通过） */
const REQUIRED_PATHS = [
    APACHE2_LICENSE.path,
    FENG3D_LICENSE.path,
    NOTICES_PATH,
    COMPLIANCE_DOC,
    'tools/vgm-builder',
    'tools/vgm-offline',
    'packages/webgpu/test/fixtures/vm',
    'packages/webgpu/examples/src/webgpu/virtualMeshCapabilitySpike',
];

/** 商标禁用词（口径沿用 VM 的 `check:trademarks` 禁用词清单：受保护引擎/产品名称及其常见缩写，忽略大小写、按词边界） */
const BANNED_TRADEMARK_PATTERN = new RegExp(
    '\\b(na' + 'nite|un' + 'real(?:\\s+' + 'engine)?|ue[45])\\b',
    'i',
);

/** 本地绝对路径残留（盘符 D: 与 WSL 挂载路径 /mnt/<盘符>；URL 中的 C: 等不在此列） */
const LOCAL_PATH_PATTERNS = [
    /(?:^|[^A-Za-z])D:[\\/]/,
    /\/mnt\/[a-z](?:\/|\b)/,
];

/** 不应入库的大资产/二进制扩展名，以及 VM 相关单文件体积上限（当前最大源码约 129 KB） */
const BINARY_EXTENSIONS = new Set([
    '.vgm', '.vgs', '.vtex', '.wtex', '.bin', '.png', '.jpg', '.jpeg', '.webp', '.avif', '.gif',
    '.glb', '.gltf', '.obj', '.fbx', '.zip', '.gz', '.wasm', '.exe', '.dll', '.so', '.dylib', '.o', '.a', '.pdf',
]);
const MAX_VM_FILE_BYTES = 512 * 1024;

const results = [];
let failed = 0;

/**
 * 记一条判据并打印 PASS/FAIL。
 *
 * @param {string} title 判据标题
 * @param {boolean} ok 是否通过
 * @param {string} [detail] 证据/说明
 */
function check(title, ok, detail = '')
{
    if (!ok) failed += 1;
    results.push({ title, ok, detail });
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${title}${detail ? ` — ${detail}` : ''}`);
}

/** @param {string} text */
function sha256(text)
{
    return createHash('sha256').update(text).digest('hex');
}

/** 递归收集文件（跳过 node_modules / .git） */
function walk(abs, out = [])
{
    if (!existsSync(abs)) return out;

    const stat = statSync(abs);

    if (stat.isFile())
    {
        out.push(abs);
    }
    else if (stat.isDirectory())
    {
        for (const name of readdirSync(abs))
        {
            if (name === 'node_modules' || name === '.git') continue;
            walk(join(abs, name), out);
        }
    }

    return out;
}

/** 按仓库相对路径收集去重后的文件列表 */
function collect(roots)
{
    const seen = new Set();
    const files = [];

    for (const root of roots)
    {
        for (const abs of walk(join(ROOT, root)))
        {
            const rel = relative(ROOT, abs).split(sep).join('/');

            if (seen.has(rel)) continue;
            seen.add(rel);
            files.push({ rel, abs });
        }
    }

    return files;
}

function exists(rel)
{
    return existsSync(join(ROOT, rel));
}

// ---------- 0. 核心路径存在（先防止空扫描） ----------

console.log('--- 0. 扫描范围与核心路径 ---');

for (const rel of REQUIRED_PATHS)
{
    check(`核心路径存在：${rel}`, exists(rel));
}
const scanFiles = collect(TRADEMARK_SCAN_PATHS);
assertScanVolume({
    label: '#1057 商标/路径扫描（VM 相关文本文件）',
    count: scanFiles.length,
    min: 1,
    detail: `扫描根：${TRADEMARK_SCAN_PATHS.join(' / ')}`,
});
console.log(`  ℹ 商标/路径扫描范围：${scanFiles.length} 个文件（${TRADEMARK_SCAN_PATHS.join(' / ')}）`);

// ---------- 1. 许可证副本与 feng3d MIT LICENSE ----------

console.log('--- 1. 许可证副本（AC-1 / AC-4） ---');

{
    const rel = APACHE2_LICENSE.path;

    if (!exists(rel))
    {
        check(`${rel} 存在`, false);
    }
    else
    {
        const bytes = statSync(join(ROOT, rel)).size;
        const actual = sha256(readFileSync(join(ROOT, rel)));

        check(`${rel} 大小 = ${APACHE2_LICENSE.bytes} B`, bytes === APACHE2_LICENSE.bytes, `实测 ${bytes} B`);
        check(`${rel} sha256 与 VM 原件一致`, actual === APACHE2_LICENSE.sha256, actual);
    }
}

{
    const rel = FENG3D_LICENSE.path;

    if (!exists(rel))
    {
        check(`${rel} 存在`, false);
    }
    else
    {
        const actual = sha256(readFileSync(join(ROOT, rel)));

        check(`${rel}（feng3d MIT）未改动`, actual === FENG3D_LICENSE.sha256, actual);
    }
}

// ---------- 2. THIRD_PARTY_NOTICES 内容与修改声明（AC-1 / AC-2） ----------

console.log('--- 2. THIRD_PARTY_NOTICES 与修改声明（AC-1 / AC-2） ---');

const notices = exists(NOTICES_PATH) ? readFileSync(join(ROOT, NOTICES_PATH), 'utf8') : '';
const noticeChecks = [
    ['项目名 webgpu-virtual-mesh', /webgpu-virtual-mesh/],
    ['来源 URL', new RegExp(VM_URL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))],
    ['锁定 commit 563e2b04…', new RegExp(VM_COMMIT)],
    ['许可证 Apache-2.0', /Apache(?: License)? 2\.0/],
    ['署名 contributors', /contributors/],
    ['上游无 NOTICE 事实', /没有[^\n]*NOTICE[^\n]*文件/],
    ['许可证副本指针 LICENSE-APACHE-2.0', /LICENSE-APACHE-2\.0/],
    ['使用范围说明', /使用范围/],
    [`修改日期 ${VM_MODIFIED_DATE}`, new RegExp(VM_MODIFIED_DATE)],
    ['未复制/未引入范围说明', /未复制|未引入/],
    ['CC0 素材 credits / 无第三方素材说明', /CC0|无第三方素材/],
];

for (const [label, pattern] of noticeChecks)
{
    check(`THIRD_PARTY_NOTICES 含 ${label}`, pattern.test(notices));
}

// 表格首列登记：每个复用文件恰好登记一次（无重复、无遗漏）
const registeredRows = new Map();

for (const line of notices.split(/\r?\n/))
{
    const matched = line.match(/^\|\s*`([^`]+)`\s*\|/);

    if (!matched) continue;
    registeredRows.set(matched[1], (registeredRows.get(matched[1]) ?? 0) + 1);
}

for (const file of REUSED_FILES)
{
    const count = registeredRows.get(file.path) ?? 0;

    check(`NOTICES 登记：${file.path}`, count === 1, `${count} 次（期望 1 次）`);

    const upstreamRegistered = notices.includes(`\`${file.upstream}\``);

    check(`NOTICES 记载上游路径：${file.path} ← ${file.upstream}`, upstreamRegistered);

    if (!exists(file.path))
    {
        check(`复用文件存在：${file.path}`, false);
        continue;
    }

    const lines = readFileSync(join(ROOT, file.path), 'utf8').split(/\r?\n/).slice(0, 5).join('\n');
    const headerOk = [
        ['修改自 webgpu-virtual-mesh', lines.includes('修改自 webgpu-virtual-mesh')],
        ['来源 URL', lines.includes(VM_URL)],
        ['commit 563e2b04…', lines.includes(VM_COMMIT)],
        ['修改日期 2026-12-16', lines.includes(VM_MODIFIED_DATE)],
        ['THIRD_PARTY_NOTICES.md 指针', lines.includes('THIRD_PARTY_NOTICES.md')],
    ];

    for (const [label, ok] of headerOk)
    {
        check(`修改声明（${file.kind}）：${file.path} 含${label}`, ok);
    }
}

const duplicatedRows = [...registeredRows.entries()].filter(([, count]) => count > 1);

check('THIRD_PARTY_NOTICES 登记表无重复文件行', duplicatedRows.length === 0,
    duplicatedRows.length === 0 ? '无重复' : duplicatedRows.map(([name, count]) => `${name}×${count}`).join(' / '));

// ---------- 3. 商标与命名规避（AC-3） ----------

console.log('--- 3. 商标与命名规避（AC-3） ---');

const trademarkHits = [];
const localPathHits = [];

for (const file of scanFiles)
{
    let text;

    try
    {
        text = readFileSync(file.abs, 'utf8');
    }
    catch
    {
        continue;
    }

    for (const [index, line] of text.split(/\r?\n/).entries())
    {
        if (BANNED_TRADEMARK_PATTERN.test(line))
        {
            trademarkHits.push(`${file.rel}:${index + 1}  ${line.trim().slice(0, 120)}`);
        }

        if (LOCAL_PATH_PATTERNS.some((pattern) => pattern.test(line)))
        {
            localPathHits.push(`${file.rel}:${index + 1}  ${line.trim().slice(0, 120)}`);
        }
    }
}

check('商标禁用词 0 命中（VM 相关源码/着色器/文档/示例/注释）', trademarkHits.length === 0,
    trademarkHits.length === 0
        ? `扫描 ${scanFiles.length} 个文件，0 命中`
        : `命中 ${trademarkHits.length} 处：${trademarkHits.slice(0, 5).join(' | ')}`);

// ---------- 4. 本地路径与资产体积 ----------

console.log('--- 4. 本地绝对路径与入库资产（#1057 验收步骤） ---');

check('VM 相关文本无本地绝对路径残留（Windows 盘符路径 / WSL 挂载路径）', localPathHits.length === 0,
    localPathHits.length === 0
        ? `扫描 ${scanFiles.length} 个文件，0 命中`
        : `命中 ${localPathHits.length} 处：${localPathHits.slice(0, 5).join(' | ')}`);

const assetFiles = collect(ASSET_SCAN_PATHS);
assertScanVolume({
    label: '#1057 资产体积/二进制扫描（VM 相关目录）',
    count: assetFiles.length,
    min: 1,
    detail: `扫描根：${ASSET_SCAN_PATHS.join(' / ')}`,
});

const binaryHits = [];
const oversizedHits = [];
let maxAsset = { rel: '', bytes: 0 };

for (const file of assetFiles)
{
    const bytes = statSync(file.abs).size;
    const dot = file.rel.lastIndexOf('.');
    const ext = dot >= 0 ? file.rel.slice(dot).toLowerCase() : '';

    if (bytes > maxAsset.bytes) maxAsset = { rel: file.rel, bytes };

    if (BINARY_EXTENSIONS.has(ext)) binaryHits.push(`${file.rel} (${bytes} B)`);
    if (bytes > MAX_VM_FILE_BYTES) oversizedHits.push(`${file.rel} (${bytes} B)`);
}

check('VM 相关目录无二进制/大资产扩展名文件入库', binaryHits.length === 0,
    binaryHits.length === 0
        ? `扫描 ${assetFiles.length} 个文件，0 命中；最大 ${maxAsset.rel}（${maxAsset.bytes} B）`
        : binaryHits.join(' / '));
check(`VM 相关单文件 ≤ ${MAX_VM_FILE_BYTES / 1024} KB`, oversizedHits.length === 0,
    oversizedHits.length === 0 ? `最大 ${maxAsset.rel}（${maxAsset.bytes} B）` : oversizedHits.join(' / '));

// ---------- 5. 包许可声明（AC-4） ----------

console.log('--- 5. 包许可声明（AC-4） ---');

{
    const webgpuPkgPath = 'packages/webgpu/package.json';

    if (exists(webgpuPkgPath))
    {
        const pkg = JSON.parse(readFileSync(join(ROOT, webgpuPkgPath), 'utf8'));

        check('@feng3d/webgpu license 声明为 MIT（与实际第三方代码一致；fixture 仅在 test/ 不随包发布）',
            pkg.license === 'MIT', `license=${String(pkg.license)}`);
    }
    else
    {
        check('@feng3d/webgpu package.json 存在', false);
    }

    // 原型阶段尚未建立 packages/virtual-mesh；若后续新增，要求显式声明 license 字段（AC-4）
    const virtualMeshPkgPath = 'packages/virtual-mesh/package.json';
    const virtualMeshExists = exists(virtualMeshPkgPath);

    if (virtualMeshExists)
    {
        const pkg = JSON.parse(readFileSync(join(ROOT, virtualMeshPkgPath), 'utf8'));

        check('新包 packages/virtual-mesh 声明 license 字段', typeof pkg.license === 'string' && pkg.license.length > 0,
            `license=${String(pkg.license)}`);
    }
    else
    {
        console.log('  ℹ 原型阶段尚未创建 packages/virtual-mesh（#1055/#1056 落地时按 AC-4 声明 license 并登记第三方代码）');
    }
}

// ---------- 汇总 ----------

console.log(`\n许可合规检查：${results.length} 项判据，失败 ${failed} 项`);

if (failed > 0)
{
    console.error('\n❌ #1057 许可与合规基础检查未通过，失败项：');
    for (const one of results.filter((item) => !item.ok))
    {
        console.error(`  - ${one.title}${one.detail ? `（${one.detail}）` : ''}`);
    }
    process.exit(1);
}

console.log('✅ #1057 许可与合规基础检查通过（许可证副本 / 第三方声明 / 修改声明 / 商标 / 本地路径 / 资产体积 / 包许可）');
