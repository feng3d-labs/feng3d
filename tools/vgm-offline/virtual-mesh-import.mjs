#!/usr/bin/env node
/**
 * 虚拟几何资产导入 / 导出 / 校验 CLI（feng3d 原创，MIT；M2 #1062 Phase A）。
 *
 * 用途：把离线构建器（`tools/vgm-offline/build-asset.sh` / `vgm-builder`）产出的 `.vgm`（或已打包的
 * `.vgc`）导入项目资产目录，生成编辑器/场景共用的纯数据资产描述 `VirtualMeshAsset`
 * （`<name>.virtualmesh.json`，见 AGENTS.md §14 后缀约定），并可按需调用现有 VGC1 打包器（`vgc-codec.mjs`）
 * 生成流式分片容器；同时提供导出（复制/重写描述）与校验（描述 + 资产文件元数据/sha256/头计数核对）。
 *
 * 路径约定：
 * - 描述文件：`<out-dir>/<name>.virtualmesh.json`，内容 `{ __type__: 'VirtualMeshAsset', assetUrl, ... }`；
 * - 资产文件：`<out-dir>/<name>.vgm`（源资产，随描述保留）与可选 `<out-dir>/<name>.vgc`（流式分片容器）；
 * - `assetUrl` 默认写运行期约定路径 `virtual-mesh/<name>.vgm|vgc`（相对页面/资产根；编辑器 dev、预览站与
 *   静态站点均按该相对约定解析，子路径部署同样有效）；可用 `--asset-url <url>` 显式覆盖。
 *
 * 用法：
 *   node tools/vgm-offline/virtual-mesh-import.mjs --src <file.vgm|.vgc> --out-dir <dir>
 *        [--name <name>] [--pack] [--asset-url <url>] [--json]
 *   node tools/vgm-offline/virtual-mesh-import.mjs --export <asset.virtualmesh.json> --out-dir <dir>
 *        [--src <file>] [--base-dir <dir>] [--json]
 *   node tools/vgm-offline/virtual-mesh-import.mjs --verify <asset.virtualmesh.json>
 *        [--base-dir <dir>] [--json]
 *
 * 退出码：0 成功；1 校验/导入失败；2 参数错误。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { encodeVgc1, verifyVgc1Structure } from './vgc-codec.mjs';

const VGM_MAGIC = 0x334d4756; // VGM3
const VGC1_MAGIC = 0x31434756; // VGC1
const VGM_VERSION = 3;

function parseArgs(argv)
{
    const args = {};

    for (let i = 2; i < argv.length; i++)
    {
        const a = argv[i];

        if (a === '--pack' || a === '--json' || a === '--help' || a === '-h')
        {
            args[a.replace(/^--?/, '')] = true;
            continue;
        }
        if (!a.startsWith('--')) throw new Error(`Unexpected positional argument: ${a}`);
        const key = a.slice(2).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        const val = argv[++i];

        if (val === undefined) throw new Error(`Missing value for --${a}`);
        args[key] = val;
    }

    return args;
}

const USAGE = `Usage:
  node tools/vgm-offline/virtual-mesh-import.mjs --src <file.vgm|.vgc> --out-dir <dir> [--name <name>] [--pack] [--asset-url <url>] [--json]
  node tools/vgm-offline/virtual-mesh-import.mjs --export <asset.virtualmesh.json> --out-dir <dir> [--src <file>] [--base-dir <dir>] [--json]
  node tools/vgm-offline/virtual-mesh-import.mjs --verify <asset.virtualmesh.json> [--base-dir <dir>] [--json]
`;

function sha256(buffer)
{
    return crypto.createHash('sha256').update(buffer).digest('hex');
}

function toPosix(p)
{
    return p.split(path.sep).join('/');
}

function sanitizeName(input)
{
    const name = String(input).replace(/\.[^.]+$/, '').replace(/[^A-Za-z0-9_.-]/g, '_');

    if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\'))
    {
        throw new Error(`非法资产名：${input}`);
    }

    return name;
}

/** 读取 VGM3 / VGC1 共同前缀头（两者前 128 B 布局一致：计数/源三角形/组数等） */
function parseAssetHeader(buffer)
{
    if (buffer.length < 128) throw new Error(`文件过短（${buffer.length} B < 128 B）`);
    const dv = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    const magic = dv.getUint32(0, true);

    if (magic === VGM_MAGIC)
    {
        const version = dv.getUint32(4, true);

        if (version !== VGM_VERSION) throw new Error(`不支持的 .vgm 版本 ${version}（期望 ${VGM_VERSION}）`);

        return {
            format: 'vgm',
            sourceTriangles: dv.getUint32(28, true),
            sourceVertices: dv.getUint32(32, true),
            totalClusters: dv.getUint32(12, true),
            totalPages: dv.getUint32(16, true),
            maxLodLevel: dv.getUint32(24, true),
            totalGroups: dv.getUint32(44, true),
            aabbMin: [dv.getFloat32(48, true), dv.getFloat32(52, true), dv.getFloat32(56, true)],
            aabbMax: [dv.getFloat32(64, true), dv.getFloat32(68, true), dv.getFloat32(72, true)],
        };
    }

    if (magic === VGC1_MAGIC)
    {
        const verification = verifyVgc1Structure(buffer);

        if (!verification.ok) throw new Error(`VGC1 结构校验失败：${verification.errors.slice(0, 3).join('; ')}`);

        return {
            format: 'vgc',
            sourceTriangles: dv.getUint32(28, true),
            sourceVertices: dv.getUint32(32, true),
            totalClusters: dv.getUint32(12, true),
            totalPages: dv.getUint32(16, true),
            maxLodLevel: dv.getUint32(24, true),
            totalGroups: dv.getUint32(44, true),
            aabbMin: [0, 0, 0],
            aabbMax: [0, 0, 0],
            vgcSummary: verification.summary,
        };
    }

    throw new Error(`未知资产 magic：0x${magic.toString(16)}（期望 VGM3=0x334d4756 或 VGC1=0x31434756）`);
}

function validateDescriptorJson(json)
{
    const errors = [];

    if (!json || typeof json !== 'object' || Array.isArray(json))
    {
        return { ok: false, errors: ['描述不是 JSON 对象'] };
    }
    if (json.__type__ !== 'VirtualMeshAsset') errors.push('缺少 __type__: "VirtualMeshAsset"');
    if (typeof json.assetUrl !== 'string' || json.assetUrl.trim() === '') errors.push('assetUrl 必须为非空字符串');
    if (json.format !== undefined && !['auto', 'vgm', 'vgc'].includes(json.format)) errors.push(`format 非法：${json.format}`);
    for (const key of ['sourceBytes', 'sourceTriangles', 'totalClusters', 'totalPages', 'totalGroups', 'maxLodLevel'])
    {
        const v = json[key];

        if (v !== undefined && (!Number.isInteger(v) || v < 0)) errors.push(`${key} 必须为非负整数`);
    }
    if (json.sha256 !== undefined && !/^[0-9a-f]{64}$/.test(String(json.sha256))) errors.push('sha256 必须为 64 位小写十六进制');

    return { ok: errors.length === 0, errors };
}

function writeJson(filePath, value)
{
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

/** 在候选位置查找描述引用的资产文件 */
function resolveAssetFile(assetUrl, descriptorPath, baseDir)
{
    const urlPath = assetUrl.split('?')[0];
    const basename = path.basename(urlPath);
    const candidates = [];

    if (baseDir)
    {
        candidates.push(path.join(baseDir, urlPath), path.join(baseDir, basename));
        if (urlPath.startsWith('virtual-mesh/')) candidates.push(path.join(baseDir, urlPath.slice('virtual-mesh/'.length)));
    }
    const jsonDir = path.dirname(descriptorPath);

    candidates.push(path.join(jsonDir, basename), path.join(jsonDir, urlPath));
    if (urlPath.startsWith('virtual-mesh/')) candidates.push(path.join(jsonDir, urlPath.slice('virtual-mesh/'.length)));

    for (const candidate of candidates)
    {
        const resolved = path.resolve(candidate);

        if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) return resolved;
    }

    return null;
}

function importAsset(args)
{
    if (!args.src || !args.outDir) throw new Error('--src 与 --out-dir 均为必填');
    const srcPath = path.resolve(args.src);

    if (!fs.existsSync(srcPath)) throw new Error(`源文件不存在：${args.src}`);
    const input = fs.readFileSync(srcPath);
    const header = parseAssetHeader(input);
    const name = sanitizeName(args.name || path.basename(srcPath));
    const outDir = path.resolve(args.outDir);

    fs.mkdirSync(outDir, { recursive: true });

    const sourceExt = header.format === 'vgm' ? '.vgm' : '.vgc';
    const copiedSource = path.join(outDir, `${name}${sourceExt}`);

    fs.writeFileSync(copiedSource, input);

    let targetFormat = header.format;
    let targetFile = copiedSource;
    let packedBytes = 0;
    let targetInput = input;

    if (args.pack && header.format === 'vgm')
    {
        const { buffer } = encodeVgc1(input, { pagesPerSlice: 4, verify: true });
        const vgcPath = path.join(outDir, `${name}.vgc`);

        fs.writeFileSync(vgcPath, buffer);
        targetFile = vgcPath;
        targetFormat = 'vgc';
        packedBytes = buffer.length;
        // 描述指向实际运行期引用的文件（.vgc），元数据（大小/sha256）随该文件口径；
        // 源 `.vgm` 仍保留在同目录，可随时重新打包
        targetInput = buffer;
    }

    const assetUrl = args.assetUrl || `virtual-mesh/${name}${targetFormat === 'vgc' ? '.vgc' : '.vgm'}`;
    const descriptor = {
        __type__: 'VirtualMeshAsset',
        assetUrl,
        format: targetFormat,
        name: path.basename(srcPath),
        sourceBytes: targetInput.length,
        sha256: sha256(targetInput),
        sourceTriangles: header.sourceTriangles,
        totalClusters: header.totalClusters,
        totalPages: header.totalPages,
        totalGroups: header.totalGroups,
        maxLodLevel: header.maxLodLevel,
    };
    const descriptorPath = path.join(outDir, `${name}.virtualmesh.json`);

    writeJson(descriptorPath, descriptor);

    const result = {
        ok: true,
        command: 'import',
        name,
        format: targetFormat,
        outDir: toPosix(path.relative(process.cwd(), outDir) || '.'),
        files: [
            toPosix(path.relative(process.cwd(), copiedSource)),
            ...(targetFormat === 'vgc' && args.pack ? [toPosix(path.relative(process.cwd(), targetFile))] : []),
            toPosix(path.relative(process.cwd(), descriptorPath)),
        ],
        descriptor,
        packedBytes,
        sourceBytes: input.length,
        sourceSha256: sha256(input),
        header: {
            sourceTriangles: header.sourceTriangles,
            sourceVertices: header.sourceVertices,
            totalClusters: header.totalClusters,
            totalPages: header.totalPages,
            totalGroups: header.totalGroups,
            maxLodLevel: header.maxLodLevel,
        },
        vgcSummary: header.vgcSummary ?? null,
    };

    printResult(args, result, `导入完成：${result.files.join(' / ')}`);

    return 0;
}

function exportAsset(args)
{
    if (!args.export || !args.outDir) throw new Error('--export 与 --out-dir 均为必填');
    const descriptorPath = path.resolve(args.export);

    if (!fs.existsSync(descriptorPath)) throw new Error(`描述文件不存在：${args.export}`);
    let descriptor;

    try
    {
        descriptor = JSON.parse(fs.readFileSync(descriptorPath, 'utf8'));
    }
    catch (err)
    {
        throw new Error(`描述文件不是合法 JSON：${err.message}`);
    }
    const validation = validateDescriptorJson(descriptor);

    if (!validation.ok) throw new Error(`描述校验失败：${validation.errors.join('; ')}`);

    const baseDir = args.baseDir ? path.resolve(args.baseDir) : path.dirname(descriptorPath);
    const assetPath = args.src ? path.resolve(args.src) : resolveAssetFile(descriptor.assetUrl, descriptorPath, baseDir);
    const outDir = path.resolve(args.outDir);
    const exported = [];

    fs.mkdirSync(outDir, { recursive: true });
    let assetUrl = descriptor.assetUrl;

    if (assetPath)
    {
        const base = path.basename(assetPath);
        const dest = path.join(outDir, base);

        fs.writeFileSync(dest, fs.readFileSync(assetPath));
        exported.push(toPosix(path.relative(process.cwd(), dest)));
        if (!args.keepUrl) assetUrl = `virtual-mesh/${base}`;
    }

    const outDescriptor = { ...descriptor, assetUrl };
    const name = path.basename(descriptorPath).replace(/\.virtualmesh\.json$/, '').replace(/\.json$/, '');
    const outDescriptorPath = path.join(outDir, `${sanitizeName(name)}.virtualmesh.json`);

    writeJson(outDescriptorPath, outDescriptor);
    exported.push(toPosix(path.relative(process.cwd(), outDescriptorPath)));
    printResult(args, {
        ok: true,
        command: 'export',
        outDir: toPosix(path.relative(process.cwd(), outDir) || '.'),
        files: exported,
        copiedAsset: Boolean(assetPath),
        descriptor: outDescriptor,
    }, `导出完成：${exported.join(' / ')}`);

    return 0;
}

function verifyAsset(args)
{
    if (!args.verify) throw new Error('--verify 必填');
    const descriptorPath = path.resolve(args.verify);
    const failures = [];

    if (!fs.existsSync(descriptorPath))
    {
        printResult(args, { ok: false, command: 'verify', errors: [`描述文件不存在：${args.verify}`] }, `FAIL: 描述文件不存在：${args.verify}`, true);

        return 1;
    }
    let descriptor;

    try
    {
        descriptor = JSON.parse(fs.readFileSync(descriptorPath, 'utf8'));
    }
    catch (err)
    {
        printResult(args, { ok: false, command: 'verify', errors: [`JSON 解析失败：${err.message}`] }, 'FAIL: JSON 解析失败', true);

        return 1;
    }
    const validation = validateDescriptorJson(descriptor);

    failures.push(...validation.errors);
    const baseDir = args.baseDir ? path.resolve(args.baseDir) : null;
    let assetPath = null;
    let header = null;
    let actualBytes = 0;
    let actualSha = '';

    if (validation.ok)
    {
        assetPath = resolveAssetFile(descriptor.assetUrl, descriptorPath, baseDir);

        if (!assetPath)
        {
            failures.push(`找不到资产文件：${descriptor.assetUrl}（已搜索描述目录与 --base-dir）`);
        }
        else
        {
            const buffer = fs.readFileSync(assetPath);

            actualBytes = buffer.length;
            actualSha = sha256(buffer);
            try
            {
                header = parseAssetHeader(buffer);
            }
            catch (err)
            {
                failures.push(err.message);
            }
            if (descriptor.sourceBytes !== undefined && descriptor.sourceBytes !== actualBytes)
            {
                failures.push(`sourceBytes 不一致：描述 ${descriptor.sourceBytes} / 实际 ${actualBytes}`);
            }
            if (descriptor.sha256 !== undefined && descriptor.sha256 !== actualSha)
            {
                failures.push(`sha256 不一致：描述 ${descriptor.sha256} / 实际 ${actualSha}`);
            }
            const fields = ['sourceTriangles', 'totalClusters', 'totalPages', 'totalGroups', 'maxLodLevel'];

            for (const field of fields)
            {
                if (header && descriptor[field] !== undefined && descriptor[field] !== header[field])
                {
                    failures.push(`${field} 不一致：描述 ${descriptor[field]} / 资产头 ${header[field]}`);
                }
            }
            if (descriptor.format && descriptor.format !== 'auto' && header && descriptor.format !== header.format)
            {
                failures.push(`format 不一致：描述 ${descriptor.format} / 资产头 ${header.format}`);
            }
        }
    }

    const result = {
        ok: failures.length === 0,
        command: 'verify',
        descriptor: toPosix(path.relative(process.cwd(), descriptorPath)),
        assetFile: assetPath ? toPosix(path.relative(process.cwd(), assetPath)) : null,
        actualBytes,
        actualSha256: actualSha,
        header: header ? {
            format: header.format,
            sourceTriangles: header.sourceTriangles,
            totalClusters: header.totalClusters,
            totalPages: header.totalPages,
            totalGroups: header.totalGroups,
            maxLodLevel: header.maxLodLevel,
        } : null,
        errors: failures,
    };

    printResult(args, result, failures.length === 0 ? `校验通过：${result.descriptor} → ${result.assetFile}` : `FAIL: ${failures.join('; ')}`, failures.length > 0);

    return failures.length === 0 ? 0 : 1;
}

function printResult(args, result, text, isError = false)
{
    if (args.json)
    {
        console.log(JSON.stringify(result, null, 2));
    }
    else if (isError)
    {
        console.error(text);
    }
    else
    {
        console.log(text);
    }
}

function main()
{
    const args = parseArgs(process.argv);

    if (args.help || args.h)
    {
        console.log(USAGE);

        return 0;
    }
    if (args.verify) return verifyAsset(args);
    if (args.export) return exportAsset(args);

    return importAsset(args);
}

try
{
    process.exit(main());
}
catch (err)
{
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    console.error(USAGE);
    process.exit(2);
}
