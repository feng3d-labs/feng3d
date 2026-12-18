#!/usr/bin/env node
/**
 * glTF / GLB → 虚拟几何 `.vgm` / `.vgc` 离线转换工具（feng3d 原创，MIT）。
 *
 * 用途：把任意标准 glTF 2.0 / GLB 场景的三角网格（多 mesh / 多 primitive / 节点变换 / 实例）
 * 烘焙为世界空间静态网格，经现有 `tools/vgm-builder` 生成 cluster-DAG `.vgm`，可选经
 * `vgc-codec.mjs` 打包为 VGC1 流式容器 `.vgc`。贴图/材质不进入 VM 几何（VM 路径使用 VWP1/VTC1
 * 或运行时 PBR 材质；小场景/原生 PBR 材质直接走 `loadGLTFWithExternalBuffersFromUrl` 直渲）。
 *
 * 强制先烘焙世界空间：与 `GLTFLoader` 一致，顶点直接变换到世界空间再合并，因此节点层级/实例不需要
 * VM 运行时理解 glTF 场景图。多 primitive 合并为单网格（重复顶点保留，索引重排）。
 *
 * 用法：
 *   node tools/vgm-offline/gltf-to-vm.mjs --gltf <scene.glb|scene.gltf> --out <asset.vgm>
 *        [--page-bytes 16384|32768|65536] [--pack] [--out-dir <dir>] [--name <id>]
 *        [--pages-per-slice 4] [--merge-disconnected] [--no-merge-disconnected]
 *        [--vgm-builder <path>] [--wsl-distro Ubuntu-24.04] [--json]
 *
 * Windows 下会自动通过 WSL（默认 `Ubuntu-24.04`）调用 Linux 版 `vgm-builder`（现有离线链路约定）。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { encodeVgc1, verifyVgc1Structure } from './vgc-codec.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const GLB_MAGIC = 0x46546c67;
const GLB_CHUNK_JSON = 0x4e4f534a;
const GLB_CHUNK_BIN = 0x004e4942;
const ALLOWED_PAGE_BYTES = [16384, 32768, 65536];
const COMPONENT_TYPES = {
    5120: Int8Array,
    5121: Uint8Array,
    5122: Int16Array,
    5123: Uint16Array,
    5125: Uint32Array,
    5126: Float32Array,
};
const TYPE_COMPONENTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };

function parseArgs(argv)
{
    const args = {};

    for (let i = 2; i < argv.length; i++)
    {
        const a = argv[i];

        if (a === '--pack' || a === '--json' || a === '--merge-disconnected' || a === '--no-merge-disconnected' || a === '--help' || a === '-h')
        {
            args[a.replace(/^--?/, '').replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] = true;
            continue;
        }
        if (!a.startsWith('--')) throw new Error(`Unexpected positional argument: ${a}`);
        const key = a.slice(2).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        const val = argv[++i];

        if (val === undefined) throw new Error(`Missing value for --${a.slice(2)}`);
        args[key] = val;
    }

    return args;
}

const USAGE = `Usage:
  node tools/vgm-offline/gltf-to-vm.mjs --gltf <file.glb|.gltf> --out <asset.vgm|asset.vgc>
       [--page-bytes 16384|32768|65536] [--pack] [--out-dir <dir>] [--name <id>]
       [--pages-per-slice 4] [--metadata-codec auto|vmt3|vmr3] [--merge-disconnected|--no-merge-disconnected]
       [--vgm-builder <path>] [--wsl-distro Ubuntu-24.04] [--work-dir <dir>] [--json]`;

function sha256(buffer)
{
    return crypto.createHash('sha256').update(buffer).digest('hex');
}

function toWslPath(p)
{
    const abs = path.resolve(p);
    const m = /^([A-Za-z]):\\(.*)$/.exec(abs);

    if (m) return `/mnt/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}`;

    return abs.replace(/\\/g, '/');
}

function decodeDataUri(uri)
{
    const comma = uri.indexOf(',');

    if (comma < 0) throw new Error('data URI 缺少逗号');
    const meta = uri.slice(5, comma);
    const payload = uri.slice(comma + 1);

    if (meta.includes(';base64')) return Buffer.from(payload, 'base64');

    return Buffer.from(decodeURIComponent(payload), 'binary');
}

async function readUriBuffer(uri, baseDir)
{
    if (uri.startsWith('data:')) return decodeDataUri(uri);
    if (/^https?:\/\//i.test(uri)) throw new Error(`暂不支持远程 buffer URI：${uri}（请先下载 glTF 及其 .bin 到本地）`);
    const filePath = path.resolve(baseDir, decodeURIComponent(uri));
    const buf = fs.readFileSync(filePath);

    return buf;
}

async function loadGltfSource(filePath)
{
    const input = fs.readFileSync(filePath);
    const baseDir = path.dirname(path.resolve(filePath));
    let json;
    let binChunk = null;

    if (input.length >= 12 && input.readUInt32LE(0) === GLB_MAGIC)
    {
        const totalLength = input.readUInt32LE(8);
        let offset = 12;
        let jsonChunk = null;

        while (offset + 8 <= totalLength && offset + 8 <= input.length)
        {
            const chunkLength = input.readUInt32LE(offset);
            const chunkType = input.readUInt32LE(offset + 4);
            const chunkData = input.subarray(offset + 8, offset + 8 + chunkLength);

            if (chunkType === GLB_CHUNK_JSON) jsonChunk = chunkData;
            else if (chunkType === GLB_CHUNK_BIN) binChunk = chunkData;
            offset += 8 + chunkLength;
            if (offset % 4 !== 0) offset += 4 - (offset % 4);
        }
        if (!jsonChunk) throw new Error('GLB 缺少 JSON chunk');
        json = JSON.parse(jsonChunk.toString('utf8'));
    }
    else
    {
        json = JSON.parse(input.toString('utf8'));
    }

    const buffers = [];

    for (let i = 0; i < (json.buffers || []).length; i++)
    {
        const def = json.buffers[i];

        if (def.uri === undefined)
        {
            if (!binChunk) throw new Error(`buffers[${i}] 没有 uri 且无 GLB BIN chunk`);
            buffers.push(binChunk);
        }
        else
        {
            buffers.push(await readUriBuffer(def.uri, baseDir));
        }
    }

    return { json, buffers, inputBytes: input.length };
}

function ensureSupportedExtensions(json)
{
    const required = json.extensionsRequired || [];
    const unsupported = required.filter((ext) => ext === 'KHR_draco_mesh_compression' || ext === 'EXT_meshopt_compression');

    if (unsupported.length > 0) throw new Error(`glTF 必需扩展 ${unsupported.join(', ')} 暂不支持（Draco/Meshopt 压缩几何）`);
    if (json.extensionsUsed?.includes('KHR_draco_mesh_compression') || json.extensionsUsed?.includes('EXT_meshopt_compression'))
    {
        // 非 required 但有压缩扩展也常见：若 primitive 实际使用，读取时仍会检查
        // 这里只提示，不直接失败（可能只是声明未用）
        process.stderr.write('[gltf-to-vm] 提示：文档声明了 Draco/Meshopt 扩展，未压缩 primitive 可正常转换\n');
    }
}

function readAccessor(json, buffers, index)
{
    const acc = json.accessors?.[index];

    if (!acc) throw new Error(`accessors[${index}] 不存在`);
    if (acc.bufferView === undefined) throw new Error(`accessors[${index}] 缺少 bufferView（sparse accessor 未支持）`);
    const bv = json.bufferViews?.[acc.bufferView];
    const buffer = buffers[bv?.buffer ?? 0];
    const Ctor = COMPONENT_TYPES[acc.componentType];

    if (!bv || !buffer) throw new Error(`accessors[${index}] 的 bufferView/buffer 缺失`);
    if (!Ctor) throw new Error(`未知 componentType ${acc.componentType}`);
    const comps = TYPE_COMPONENTS[acc.type] || 1;
    const byteOffset = (bv.byteOffset || 0) + (acc.byteOffset || 0);
    const elementBytes = comps * Ctor.BYTES_PER_ELEMENT;
    const stride = bv.byteStride ?? elementBytes;
    const viewRequiredBytes = acc.count === 0 ? (acc.byteOffset || 0) : ((acc.byteOffset || 0) + (acc.count - 1) * stride + elementBytes);

    if (!Number.isInteger(stride) || stride < elementBytes || viewRequiredBytes > bv.byteLength || (bv.byteOffset || 0) + viewRequiredBytes > buffer.length)
    {
        throw new Error(`accessors[${index}] 越界或 byteStride 非法`);
    }

    let view;

    if (stride === elementBytes)
    {
        const slice = buffer.buffer.slice(buffer.byteOffset + byteOffset, buffer.byteOffset + byteOffset + acc.count * elementBytes);
        view = new Ctor(slice);
    }
    else
    {
        // 交错顶点缓冲：逐元素拷贝为紧凑数组
        const compact = new Ctor(acc.count * comps);
        const src = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
        const dst = new Uint8Array(compact.buffer);

        for (let i = 0; i < acc.count; i++)
        {
            const start = byteOffset + i * stride;

            dst.set(src.subarray(start, start + elementBytes), i * elementBytes);
        }
        view = compact;
    }
    const out = new Array(view.length);

    if (acc.normalized)
    {
        const div = { 5120: 127, 5121: 255, 5122: 32767, 5123: 65535 }[acc.componentType] || 1;
        const unsigned = acc.componentType === 5121 || acc.componentType === 5123;

        for (let i = 0; i < view.length; i++) out[i] = unsigned ? view[i] / div : Math.max(view[i] / div, -1);
    }
    else
    {
        for (let i = 0; i < view.length; i++) out[i] = view[i];
    }

    return out;
}

function identityMat4()
{
    return new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
}

function multiplyMat4(a, b)
{
    const out = new Float64Array(16);

    for (let c = 0; c < 4; c++)
    {
        for (let r = 0; r < 4; r++)
        {
            out[c * 4 + r] = a[0 * 4 + r] * b[c * 4 + 0] + a[1 * 4 + r] * b[c * 4 + 1]
                + a[2 * 4 + r] * b[c * 4 + 2] + a[3 * 4 + r] * b[c * 4 + 3];
        }
    }

    return out;
}

function composeLocalMatrix(node)
{
    if (node.matrix) return Float64Array.from(node.matrix);
    const t = node.translation || [0, 0, 0];
    const q = node.rotation || [0, 0, 0, 1];
    const s = node.scale || [1, 1, 1];
    const [x, y, z, w] = q;
    const x2 = x + x, y2 = y + y, z2 = z + z;
    const xx = x * x2, xy = x * y2, xz = x * z2;
    const yy = y * y2, yz = y * z2, zz = z * z2;
    const wx = w * x2, wy = w * y2, wz = w * z2;
    const sx = s[0], sy = s[1], sz = s[2];

    return new Float64Array([
        (1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0,
        (xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0,
        (xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0,
        t[0], t[1], t[2], 1,
    ]);
}

function transformPoint(m, x, y, z, out, offset)
{
    out[offset] = m[0] * x + m[4] * y + m[8] * z + m[12];
    out[offset + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
    out[offset + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
}

function expandIndices(indices, mode)
{
    if (mode === 4) return indices;
    if (mode !== 5 && mode !== 6)
    {
        throw new Error(`primitive mode ${mode} 不支持（仅支持 4 TRIANGLES / 5 STRIP / 6 FAN；POINTS/LINES 请先转三角网格）`);
    }
    const out = [];

    if (mode === 5)
    {
        for (let i = 0; i + 2 < indices.length; i++)
        {
            if (i % 2 === 0) out.push(indices[i], indices[i + 1], indices[i + 2]);
            else out.push(indices[i + 1], indices[i], indices[i + 2]);
        }
    }
    else
    {
        for (let i = 1; i + 1 < indices.length; i++) out.push(indices[0], indices[i], indices[i + 1]);
    }

    return out;
}

function extractSceneGeometry(json, buffers)
{
    ensureSupportedExtensions(json);
    const nodes = json.nodes || [];
    const meshes = json.meshes || [];
    const scenes = json.scenes || [];
    const scene = scenes[json.scene ?? 0] || (nodes.length > 0 ? { nodes: [0] } : { nodes: [] });
    const worldMatrices = new Map();
    const visiting = new Set();

    function computeWorld(index, parentMatrix)
    {
        if (worldMatrices.has(index)) return worldMatrices.get(index);
        if (visiting.has(index)) throw new Error(`glTF 节点环：nodes[${index}]`);
        visiting.add(index);
        const node = nodes[index];

        if (!node) throw new Error(`nodes[${index}] 不存在`);
        const local = composeLocalMatrix(node);
        const world = parentMatrix ? multiplyMat4(parentMatrix, local) : local;

        worldMatrices.set(index, world);
        visiting.delete(index);

        return world;
    }

    function visit(index, parentMatrix)
    {
        const world = computeWorld(index, parentMatrix);
        const node = nodes[index];

        if (node?.mesh !== undefined) processMesh(node.mesh, world);
        for (const child of node?.children || []) visit(child, world);
    }

    const positions = [];
    const indices = [];
    let primitiveCount = 0;
    let materialSet = new Set();
    let nodeInstanceCount = 0;
    let skippedPrimitives = 0;

    function processMesh(meshIndex, world)
    {
        const mesh = meshes[meshIndex];

        if (!mesh) throw new Error(`meshes[${meshIndex}] 不存在`);
        nodeInstanceCount++;

        for (let pi = 0; pi < mesh.primitives.length; pi++)
        {
            const prim = mesh.primitives[pi];

            if (prim.attributes?.POSITION === undefined)
            {
                skippedPrimitives++;
                continue;
            }
            if (prim.extensions?.KHR_draco_mesh_compression || prim.extensions?.EXT_meshopt_compression)
            {
                throw new Error(`meshes[${meshIndex}].primitives[${pi}] 使用了 Draco/Meshopt 压缩，当前工具不支持`);
            }

            const localPositions = readAccessor(json, buffers, prim.attributes.POSITION);
            const vertexCount = localPositions.length / 3;
            const baseVertex = positions.length / 3;
            const transformed = new Array(localPositions.length);

            for (let v = 0; v < vertexCount; v++)
            {
                transformPoint(world, localPositions[v * 3], localPositions[v * 3 + 1], localPositions[v * 3 + 2], transformed, v * 3);
            }
            for (let i = 0; i < transformed.length; i++) positions.push(transformed[i]);

            let localIndices = prim.indices !== undefined
                ? readAccessor(json, buffers, prim.indices)
                : Array.from({ length: vertexCount }, (_, i) => i);
            localIndices = expandIndices(localIndices, prim.mode ?? 4);

            for (let i = 0; i < localIndices.length; i++)
            {
                const idx = localIndices[i];

                if (!Number.isInteger(idx) || idx < 0 || idx >= vertexCount)
                {
                    throw new Error(`meshes[${meshIndex}].primitives[${pi}] 索引越界：${idx} / ${vertexCount}`);
                }
                indices.push(baseVertex + idx);
            }
            if (prim.material !== undefined) materialSet.add(prim.material);
            primitiveCount++;
        }
    }

    const sceneRoots = scene.nodes || [];

    for (const root of sceneRoots) visit(root, null);
    // 未被场景引用的 mesh 也包含（与 GLTFLoader 的“全部 primitive 平铺列表”一致，便于纯模型文件导入）
    if (sceneRoots.length === 0)
    {
        for (let i = 0; i < nodes.length; i++) visit(i, null);
        if (nodes.length === 0 && meshes.length > 0) for (let i = 0; i < meshes.length; i++) processMesh(i, identityMat4());
    }

    if (indices.length === 0) throw new Error('glTF 场景没有可转换的三角网格');
    if (indices.length % 3 !== 0) throw new Error(`索引数量 ${indices.length} 不是 3 的倍数`);

    return {
        positions: Float32Array.from(positions),
        indices: Uint32Array.from(indices),
        stats: {
            primitiveCount,
            skippedPrimitives,
            meshCount: meshes.length,
            nodeInstanceCount,
            materialCount: materialSet.size,
            vertexCount: positions.length / 3,
            triangleCount: indices.length / 3,
        },
    };
}

function writeVmesh2(filePath, positions, indices)
{
    const nv = positions.length / 3;
    const nt = indices.length / 3;
    const headerBytes = 16;
    const positionsBytes = nv * 3 * 4;
    const normalsBytes = nv * 3 * 4;
    const uvsBytes = nv * 2 * 4;
    const cavityBytes = nv * 4;
    const indicesBytes = nt * 3 * 4;
    const total = headerBytes + positionsBytes + normalsBytes + uvsBytes + cavityBytes + indicesBytes;
    const buffer = Buffer.alloc(total);

    buffer.write('VMS2', 0, 4, 'ascii');
    buffer.writeUInt32LE(0, 4); // flags: 无 UV（由 vgm-builder 计算法线/腔体）
    buffer.writeUInt32LE(nv, 8);
    buffer.writeUInt32LE(nt, 12);
    let offset = headerBytes;

    for (let i = 0; i < nv * 3; i++) buffer.writeFloatLE(positions[i], offset + i * 4);
    offset += positionsBytes;
    // normals/uvs/cavity 留零（loadVmesh2 在 hasUvs=false 时重新计算）
    offset += normalsBytes + uvsBytes + cavityBytes;
    for (let i = 0; i < indices.length; i++) buffer.writeUInt32LE(indices[i], offset + i * 4);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, buffer);

    return total;
}

function runVgmBuilder(args, builderPath, vmeshPath, pageBytes, outVgm, mergeDisconnected, workDir)
{
    const builderArgs = ['--vmesh2', vmeshPath, '--page-bytes', String(pageBytes), '--out', outVgm];

    if (mergeDisconnected) builderArgs.push('--merge-disconnected');
    let command;
    let commandArgs;

    if (process.platform === 'win32')
    {
        const distro = args.wslDistro || 'Ubuntu-24.04';
        command = 'wsl.exe';
        commandArgs = ['-d', distro, '--', toWslPath(builderPath), ...builderArgs.map((a) => (/^[A-Za-z]:\\/.test(a) ? toWslPath(a) : a))];
    }
    else
    {
        command = builderPath;
        commandArgs = builderArgs;
    }
    const result = spawnSync(command, commandArgs, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });

    if (result.error) throw new Error(`vgm-builder 启动失败：${result.error.message}`);
    if (result.status !== 0)
    {
        throw new Error(`vgm-builder 失败（exit ${result.status}）：\n${result.stdout || ''}\n${result.stderr || ''}`);
    }

    return { stdout: result.stdout || '', stderr: result.stderr || '', command: [command, ...commandArgs], workDir };
}

function sanitizeName(input)
{
    const name = String(input).replace(/\.[^.]+$/, '').replace(/[^A-Za-z0-9_.-]/g, '_');

    if (!name || name === '.' || name === '..') return 'asset';

    return name;
}

async function main()
{
    const args = parseArgs(process.argv);

    if (args.help || args.h)
    {
        console.log(USAGE);

        return;
    }
    if (!args.gltf) throw new Error('缺少 --gltf <file.glb|.gltf>');

    const pageBytes = args.pageBytes === undefined ? 16384 : Number(args.pageBytes);

    if (!ALLOWED_PAGE_BYTES.includes(pageBytes))
    {
        throw new Error(`--page-bytes 必须是 ${ALLOWED_PAGE_BYTES.join(' / ')}，实际 ${args.pageBytes}`);
    }

    const gltfPath = path.resolve(args.gltf);

    if (!fs.existsSync(gltfPath)) throw new Error(`glTF 文件不存在：${gltfPath}`);
    const t0 = performance.now();
    const { json, buffers, inputBytes } = await loadGltfSource(gltfPath);
    const geometry = extractSceneGeometry(json, buffers);
    const extractMs = performance.now() - t0;
    const name = sanitizeName(args.name || path.basename(gltfPath));
    const outDir = args.outDir ? path.resolve(args.outDir) : (args.out ? path.dirname(path.resolve(args.out)) : process.cwd());
    const outVgm = args.out && /\.vgm$/i.test(args.out) ? path.resolve(args.out) : path.join(outDir, `${name}.vgm`);
    const outVgc = args.out && /\.vgc$/i.test(args.out)
        ? path.resolve(args.out)
        : (args.pack ? path.join(outDir, `${name}.vgc`) : null);
    const workDir = args.workDir ? path.resolve(args.workDir) : path.join(outDir, `.${name}.vgm-work`);
    const vmeshPath = path.join(workDir, `${name}.vmesh2`);
    const builderPath = path.resolve(args.vgmBuilder || path.join(repoRoot, 'tools/vgm-builder/vgm-builder'));
    const mergeDisconnected = args.noMergeDisconnected ? false : true;
    const t1 = performance.now();
    const vmeshBytes = writeVmesh2(vmeshPath, geometry.positions, geometry.indices);
    fs.mkdirSync(path.dirname(outVgm), { recursive: true });
    const buildResult = runVgmBuilder(args, builderPath, vmeshPath, pageBytes, outVgm, mergeDisconnected, workDir);

    if (!fs.existsSync(outVgm)) throw new Error(`vgm-builder 未产出 ${outVgm}`);
    const vgmBuffer = fs.readFileSync(outVgm);
    const buildMs = performance.now() - t1;
    const dv = new DataView(vgmBuffer.buffer, vgmBuffer.byteOffset, vgmBuffer.byteLength);
    const summary = {
        format: 'f3d-gltf-to-vm/1',
        source: {
            file: path.basename(gltfPath),
            bytes: inputBytes,
            triangles: geometry.stats.triangleCount,
            vertices: geometry.stats.vertexCount,
            meshes: geometry.stats.meshCount,
            primitives: geometry.stats.primitiveCount,
            materialCount: geometry.stats.materialCount,
        },
        output: {
            vgm: outVgm,
            vgmBytes: vgmBuffer.length,
            vgmSha256: sha256(vgmBuffer),
            pageSizeBytes: dv.getUint32(40, true),
            totalPages: dv.getUint32(16, true),
            totalClusters: dv.getUint32(12, true),
            totalGroups: dv.getUint32(44, true),
            maxLodLevel: dv.getUint32(24, true),
        },
        options: { pageBytes, mergeDisconnected, vmeshBytes },
        timing: { extractMs: Math.round(extractMs), buildMs: Math.round(buildMs), totalMs: Math.round(performance.now() - t0) },
        buildLog: buildResult.stdout.split('\n').filter((line) => /Source tris|DAG clusters|Streaming pages|File size|Done/.test(line)),
    };

    if (outVgc)
    {
        const t2 = performance.now();
        const pagesPerSlice = args.pagesPerSlice ? Number(args.pagesPerSlice) : 4;
        const metadataCodec = args.metadataCodec || 'auto';
        const enc = encodeVgc1(vgmBuffer, { pagesPerSlice, metadataCodec, verify: true });
        const verification = verifyVgc1Structure(enc.buffer);

        if (!verification.ok) throw new Error(`VGC1 校验失败：${verification.errors.slice(0, 3).join('; ')}`);
        fs.mkdirSync(path.dirname(outVgc), { recursive: true });
        fs.writeFileSync(outVgc, enc.buffer);
        summary.output.vgc = outVgc;
        summary.output.vgcBytes = enc.buffer.length;
        summary.output.vgcSha256 = sha256(enc.buffer);
        summary.timing.packMs = Math.round(performance.now() - t2);
    }

    if (!args.keepWork)
    {
        try
        {
            fs.rmSync(workDir, { recursive: true, force: true });
        }
        catch
        {
            // 临时目录清理失败不影响交付
        }
    }

    const manifestPath = path.join(outDir, `${name}.gltf-vm.json`);

    fs.writeFileSync(manifestPath, `${JSON.stringify(summary, null, 2)}\n`);
    summary.manifest = manifestPath;

    if (args.json)
    {
        console.log(JSON.stringify(summary, null, 2));
    }
    else
    {
        console.log(`[gltf-to-vm] ${path.basename(gltfPath)} → ${path.basename(outVgm)}`
            + ` (${summary.source.triangles} tris, ${summary.output.totalPages} pages @ ${summary.output.pageSizeBytes} B, ${summary.output.vgmBytes} B)`);
        console.log(`  clusters=${summary.output.totalClusters} groups=${summary.output.totalGroups} lod=${summary.output.maxLodLevel + 1} build=${summary.timing.buildMs}ms`);
        if (outVgc) console.log(`  VGC1: ${path.basename(outVgc)} (${summary.output.vgcBytes} B, ${summary.timing.packMs}ms)`);
        console.log(`  manifest: ${manifestPath}`);
    }
}

main().catch((err) =>
{
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
});
