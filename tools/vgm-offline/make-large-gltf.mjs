#!/usr/bin/env node
/**
 * 生成程序化的大规模标准 GLB 样例（无第三方素材/许可限制），用于验证
 * `gltf-to-vm.mjs` → VM/VGC 虚拟几何链路在 10 万~100 万+ 三角形规模下的加载与展示。
 *
 * 产物默认输出到临时/忽略目录，不随仓库提交。
 *
 * 用法：
 *   node tools/vgm-offline/make-large-gltf.mjs --tris 1000000 --out <path.glb> [--json]
 */
import fs from 'node:fs';
import path from 'node:path';

function parseArgs(argv)
{
    const args = {};

    for (let i = 2; i < argv.length; i++)
    {
        const a = argv[i];

        if (a === '--json' || a === '--help' || a === '-h')
        {
            args[a.replace(/^--?/, '')] = true;
            continue;
        }
        if (!a.startsWith('--')) throw new Error(`Unexpected positional argument: ${a}`);
        const key = a.slice(2).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        const val = argv[++i];

        if (val === undefined) throw new Error(`Missing value for ${a}`);
        args[key] = val;
    }

    return args;
}

function align4(n)
{
    return (n + 3) & ~3;
}

function main()
{
    const args = parseArgs(process.argv);

    if (args.help || args.h)
    {
        console.log('Usage: node tools/vgm-offline/make-large-gltf.mjs --tris <targetTris> --out <file.glb> [--json]');
        return;
    }
    const targetTris = Math.max(1000, Math.floor(Number(args.tris || 1000000)));
    const n = Math.ceil(Math.sqrt(targetTris / 2));
    const actualTris = 2 * n * n;
    const side = n + 1;
    const vertexCount = side * side;
    const positions = new Float32Array(vertexCount * 3);
    let p = 0;
    let minY = Infinity;
    let maxY = -Infinity;

    for (let iz = 0; iz < side; iz++)
    {
        const z = (iz / n - 0.5) * 3.2;

        for (let ix = 0; ix < side; ix++)
        {
            const x = (ix / n - 0.5) * 3.2;
            const y = 0.35 * Math.sin(x * 2.4) * Math.cos(z * 2.0)
                + 0.18 * Math.sin(x * 5.3 + z * 3.1)
                + 0.10 * Math.cos(x * 1.3 - z * 4.7)
                + 0.55;

            positions[p++] = x;
            positions[p++] = y;
            positions[p++] = z;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
        }
    }

    const indices = new Uint32Array(actualTris * 3);
    let q = 0;

    for (let iz = 0; iz < n; iz++)
    {
        for (let ix = 0; ix < n; ix++)
        {
            const a = iz * side + ix;
            const b = a + 1;
            const c = a + side;
            const d = c + 1;
            // 交替对角线，减少规则网格对 cluster 划分的偏差
            if (((ix + iz) & 1) === 0)
            {
                indices[q++] = a; indices[q++] = c; indices[q++] = b;
                indices[q++] = b; indices[q++] = c; indices[q++] = d;
            }
            else
            {
                indices[q++] = a; indices[q++] = c; indices[q++] = d;
                indices[q++] = a; indices[q++] = d; indices[q++] = b;
            }
        }
    }

    const positionsBytes = positions.byteLength;
    const indicesBytes = indices.byteLength;
    const binBytes = align4(positionsBytes + indicesBytes);
    const bin = Buffer.alloc(binBytes);

    Buffer.from(positions.buffer).copy(bin, 0);
    Buffer.from(indices.buffer).copy(bin, positionsBytes);

    const json = {
        asset: { version: '2.0', generator: 'feng3d make-large-gltf.mjs' },
        scene: 0,
        scenes: [{ nodes: [0], name: 'LargeProceduralTerrain' }],
        nodes: [{ name: 'Terrain', mesh: 0 }],
        meshes: [{
            name: 'TerrainMesh',
            primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0, mode: 4 }],
        }],
        materials: [{
            name: 'TerrainPBR',
            pbrMetallicRoughness: {
                baseColorFactor: [0.62, 0.66, 0.58, 1],
                metallicFactor: 0.0,
                roughnessFactor: 0.85,
            },
        }],
        buffers: [{ byteLength: binBytes }],
        bufferViews: [
            { buffer: 0, byteOffset: 0, byteLength: positionsBytes, target: 34962 },
            { buffer: 0, byteOffset: positionsBytes, byteLength: indicesBytes, target: 34963 },
        ],
        accessors: [
            {
                bufferView: 0,
                componentType: 5126,
                count: vertexCount,
                type: 'VEC3',
                min: [-1.6, minY, -1.6],
                max: [1.6, maxY, 1.6],
            },
            { bufferView: 1, componentType: 5125, count: indices.length, type: 'SCALAR' },
        ],
    };
    const jsonRaw = Buffer.from(JSON.stringify(json), 'utf8');
    const jsonPadded = Buffer.alloc(align4(jsonRaw.length), 0x20);

    jsonRaw.copy(jsonPadded, 0);

    const totalBytes = 12 + 8 + jsonPadded.length + 8 + bin.length;
    const out = Buffer.alloc(totalBytes);

    out.writeUInt32LE(0x46546c67, 0); // glTF
    out.writeUInt32LE(2, 4);
    out.writeUInt32LE(totalBytes, 8);
    out.writeUInt32LE(jsonPadded.length, 12);
    out.writeUInt32LE(0x4e4f534a, 16); // JSON
    jsonPadded.copy(out, 20);
    let offset = 20 + jsonPadded.length;

    out.writeUInt32LE(bin.length, offset);
    out.writeUInt32LE(0x004e4942, offset + 4); // BIN
    bin.copy(out, offset + 8);

    const outPath = path.resolve(args.out || 'tmp/large.glb');

    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, out);

    const summary = {
        format: 'glb',
        out: outPath,
        bytes: totalBytes,
        triangles: actualTris,
        vertices: vertexCount,
        grid: `${n}x${n}`,
        positionsBytes,
        indicesBytes,
    };

    if (args.json) console.log(JSON.stringify(summary, null, 2));
    else console.log(`[make-large-gltf] ${outPath}: ${actualTris} tris / ${vertexCount} verts / ${(totalBytes / 1048576).toFixed(2)} MiB (grid ${n}x${n})`);
}

try
{
    main();
}
catch (err)
{
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
}
