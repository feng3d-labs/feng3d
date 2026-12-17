/**
 * #1065 Phase B —— 虚拟几何资产导入/导出/校验 CLI（`tools/vgm-offline/virtual-mesh-import.mjs`，#1062）：
 * 覆盖 import（.vgm / .vgc / --pack / --name / --asset-url / --json / 进度与错误分支）、
 * export（复制/重写描述/显式 --src/--base-dir/错误分支）与 verify（通过/缺文件/坏 JSON/字段不一致）。
 *
 * 全部使用临时目录 + 仓库小型确定性夹具（cube.vgm / small_16.vgm），不写仓库目录、不联网。
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { encodeVgc1 } from '../../../tools/vgm-offline/vgc-codec.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const toolsDir = resolve(here, '../../../tools/vgm-offline');
const cubePath = join(here, 'fixtures/cube.vgm');
const small16Path = join(here, 'fixtures/small_16.vgm');

function sha256(buffer: Uint8Array): string
{
    return createHash('sha256').update(buffer).digest('hex');
}

function runImport(args: string[]): { status: number | null; stdout: string; stderr: string; json: any }
{
    const result = spawnSync(process.execPath, [join(toolsDir, 'virtual-mesh-import.mjs'), ...args], {
        encoding: 'utf8',
        timeout: 60000,
    });
    const stdout = result.stdout ?? '';
    let json: any = null;

    try
    {
        json = JSON.parse(stdout);
    }
    catch
    {
        json = null;
    }

    return { status: result.status, stdout, stderr: result.stderr ?? '', json };
}

describe('@feng3d/virtual-mesh 资产导入/导出/校验 CLI（#1065 Phase B）', () =>
{
    const tempDirs: string[] = [];

    function makeTempDir(): string
    {
        const dir = mkdtempSync(join(tmpdir(), 'vm1065b-import-'));

        tempDirs.push(dir);

        return dir;
    }

    afterEach(() =>
    {
        while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
    });

    it('import：--src cube.vgm 生成资产描述与副本；--pack/--asset-url/--name/--json 分支', () =>
    {
        const dir = makeTempDir();
        const outDir = join(dir, 'assets');
        const cubeBytes = readFileSync(cubePath);
        const res = runImport(['--src', cubePath, '--out-dir', outDir, '--json']);

        expect(res.status).toBe(0);
        expect(res.json.ok).toBe(true);
        expect(res.json.command).toBe('import');
        expect(res.json.name).toBe('cube');
        expect(res.json.format).toBe('vgm');
        expect(res.json.packedBytes).toBe(0);
        expect(res.json.header).toMatchObject({ sourceTriangles: 12, totalClusters: 1, totalPages: 1 });
        expect(res.json.descriptor).toMatchObject({
            __type__: 'VirtualMeshAsset',
            assetUrl: 'virtual-mesh/cube.vgm',
            format: 'vgm',
            name: 'cube.vgm',
            sourceBytes: cubeBytes.length,
            sha256: sha256(cubeBytes),
        });
        expect(res.json.files.some((f: string) => f.endsWith('cube.vgm'))).toBe(true);
        expect(res.json.files.some((f: string) => f.endsWith('cube.virtualmesh.json'))).toBe(true);
        expect(existsSync(join(outDir, 'cube.vgm'))).toBe(true);
        expect(existsSync(join(outDir, 'cube.virtualmesh.json'))).toBe(true);
        const descriptor = JSON.parse(readFileSync(join(outDir, 'cube.virtualmesh.json'), 'utf8'));

        expect(descriptor).toEqual(res.json.descriptor);
        // --pack：生成 .vgc 并把描述指向打包产物
        const packedOut = join(dir, 'packed');
        const packed = runImport(['--src', cubePath, '--out-dir', packedOut, '--pack', '--name', 'packed demo', '--asset-url', 'custom/packed.vgc', '--json']);

        expect(packed.status).toBe(0);
        expect(packed.json.name).toBe('packed_demo');
        expect(packed.json.format).toBe('vgc');
        expect(packed.json.packedBytes).toBeGreaterThan(0);
        expect(packed.json.descriptor.assetUrl).toBe('custom/packed.vgc');
        expect(packed.json.descriptor.format).toBe('vgc');
        expect(existsSync(join(packedOut, 'packed_demo.vgm'))).toBe(true);
        expect(existsSync(join(packedOut, 'packed_demo.vgc'))).toBe(true);
        const vgcBytes = readFileSync(join(packedOut, 'packed_demo.vgc'));

        expect(packed.json.descriptor.sourceBytes).toBe(vgcBytes.length);
        expect(packed.json.descriptor.sha256).toBe(sha256(vgcBytes));
        // 非 --json：文本成功输出
        const textOut = join(dir, 'text');
        const textRes = runImport(['--src', cubePath, '--out-dir', textOut]);

        expect(textRes.status).toBe(0);
        expect(textRes.stdout).toContain('导入完成');
        expect(textRes.json).toBeNull();
        // --help
        const help = runImport(['--help']);

        expect(help.status).toBe(0);
        expect(help.stdout).toContain('Usage:');
        // --name 末尾扩展名剥离 / 驱动非法名
        const namedOut = join(dir, 'named');
        const named = runImport(['--src', cubePath, '--out-dir', namedOut, '--name', 'a.b.vgm', '--json']);

        expect(named.status).toBe(0);
        expect(named.json.name).toBe('a.b');
        const badName = runImport(['--src', cubePath, '--out-dir', dir, '--name', '..']);

        expect(badName.status).toBe(2);
        expect(badName.stderr).toContain('非法资产名');
    });

    it('import：.vgc 源文件 / 参数错误 / 缺失与非法资产文件', () =>
    {
        const dir = makeTempDir();
        // 由 cube.vgm 生成合法 .vgc 源
        const vgcBuffer = encodeVgc1(readFileSync(cubePath), { pagesPerSlice: 4, verify: false }).buffer;
        const vgcPath = join(dir, 'cube.vgc');

        writeFileSync(vgcPath, vgcBuffer);
        const res = runImport(['--src', vgcPath, '--out-dir', join(dir, 'out'), '--json']);

        expect(res.status).toBe(0);
        expect(res.json.format).toBe('vgc');
        expect(res.json.descriptor.format).toBe('vgc');
        expect(res.json.descriptor.assetUrl).toBe('virtual-mesh/cube.vgc');
        expect(res.json.vgcSummary).toBeTruthy();
        expect(res.json.vgcSummary.totalPages).toBe(1);
        // 参数错误（退出码 2）
        expect(runImport([]).status).toBe(2);
        expect(runImport(['positional']).status).toBe(2);
        const missingVal = runImport(['--src']);

        expect(missingVal.status).toBe(2);
        expect(missingVal.stderr).toContain('Missing value');
        const missingFile = runImport(['--src', join(dir, 'nope.vgm'), '--out-dir', join(dir, 'x')]);

        expect(missingFile.status).toBe(2);
        expect(missingFile.stderr).toContain('源文件不存在');
        expect(runImport(['--src', cubePath]).status).toBe(2);
        expect(runImport(['--out-dir', dir]).status).toBe(2);
        // 过短 / 非法 magic / 不支持版本 / 损坏 VGC1
        const shortPath = join(dir, 'short.vgm');

        writeFileSync(shortPath, new Uint8Array(64));
        const shortRes = runImport(['--src', shortPath, '--out-dir', dir]);

        expect(shortRes.status).toBe(2);
        expect(shortRes.stderr).toContain('文件过短');
        const badMagicPath = join(dir, 'badmagic.vgm');
        const badMagic = Buffer.alloc(128);

        badMagic.writeUInt32LE(0x12345678, 0);
        writeFileSync(badMagicPath, badMagic);
        const badMagicRes = runImport(['--src', badMagicPath, '--out-dir', dir]);

        expect(badMagicRes.status).toBe(2);
        expect(badMagicRes.stderr).toContain('未知资产 magic');
        const badVersionPath = join(dir, 'badversion.vgm');
        const badVersion = Buffer.from(readFileSync(cubePath));

        badVersion.writeUInt32LE(2, 4);
        writeFileSync(badVersionPath, badVersion);
        const badVersionRes = runImport(['--src', badVersionPath, '--out-dir', dir]);

        expect(badVersionRes.status).toBe(2);
        expect(badVersionRes.stderr).toContain('不支持的 .vgm 版本');
        const corruptVgcPath = join(dir, 'corrupt.vgc');
        const corruptVgc = Buffer.alloc(256);

        corruptVgc.write('VGC1', 0, 'ascii');
        writeFileSync(corruptVgcPath, corruptVgc);
        const corruptRes = runImport(['--src', corruptVgcPath, '--out-dir', dir]);

        expect(corruptRes.status).toBe(2);
        expect(corruptRes.stderr).toContain('VGC1');
    });

    it('verify：合法描述通过（描述目录 / --base-dir / URL query）；缺文件/坏JSON/字段不一致失败', () =>
    {
        const dir = makeTempDir();
        const outDir = join(dir, 'assets');
        const imported = runImport(['--src', small16Path, '--out-dir', outDir, '--json']);
        const descPath = join(outDir, 'small_16.virtualmesh.json');

        expect(imported.status).toBe(0);
        const ok = runImport(['--verify', descPath, '--json']);

        expect(ok.status).toBe(0);
        expect(ok.json.ok).toBe(true);
        expect(ok.json.actualBytes).toBe(readFileSync(small16Path).length);
        expect(ok.json.actualSha256).toBe(sha256(readFileSync(small16Path)));
        expect(ok.json.header).toMatchObject({ format: 'vgm', sourceTriangles: 3072, totalClusters: 49, totalPages: 4 });
        // 文本输出
        const textOk = runImport(['--verify', descPath]);

        expect(textOk.status).toBe(0);
        expect(textOk.stdout).toContain('校验通过');
        // URL 带 query：解析 basename 仍能找到资产
        const queryDesc = join(outDir, 'query.virtualmesh.json');
        const queryData = JSON.parse(readFileSync(descPath, 'utf8'));

        queryData.assetUrl = 'virtual-mesh/small_16.vgm?v=2';
        writeFileSync(queryDesc, JSON.stringify(queryData));
        expect(runImport(['--verify', queryDesc, '--json']).status).toBe(0);
        // --base-dir 解析：资产位于 baseDir/virtual-mesh/ 或 baseDir/basename
        const farDir = join(dir, 'far');
        const baseDir = join(dir, 'base');

        mkdirSync(farDir, { recursive: true });
        mkdirSync(join(baseDir, 'virtual-mesh'), { recursive: true });
        writeFileSync(join(baseDir, 'virtual-mesh', 'small_16.vgm'), readFileSync(small16Path));
        const farDesc = join(farDir, 'small.virtualmesh.json');

        writeFileSync(farDesc, JSON.stringify({ ...queryData, assetUrl: 'virtual-mesh/small_16.vgm' }));
        const baseOk = runImport(['--verify', farDesc, '--base-dir', baseDir, '--json']);

        expect(baseOk.status).toBe(0);
        expect(baseOk.json.ok).toBe(true);
        // 缺描述文件
        const missingDesc = runImport(['--verify', join(dir, 'nope.virtualmesh.json'), '--json']);

        expect(missingDesc.status).toBe(1);
        expect(missingDesc.json.ok).toBe(false);
        expect(missingDesc.json.errors[0]).toContain('描述文件不存在');
        // 坏 JSON
        const badJsonPath = join(dir, 'bad.virtualmesh.json');

        writeFileSync(badJsonPath, '{ not json');
        const badJson = runImport(['--verify', badJsonPath, '--json']);

        expect(badJson.status).toBe(1);
        expect(badJson.json.errors[0]).toContain('JSON 解析失败');
        // 描述结构非法
        const schemaBadPath = join(dir, 'schema.virtualmesh.json');

        writeFileSync(schemaBadPath, JSON.stringify({
            __type__: 'Wrong',
            assetUrl: '',
            format: 'obj',
            sourceBytes: -1,
            sha256: 'xyz',
        }));
        const schemaBad = runImport(['--verify', schemaBadPath, '--json']);

        expect(schemaBad.status).toBe(1);
        expect(schemaBad.json.errors.join('\n')).toContain('__type__');
        expect(schemaBad.json.errors.join('\n')).toContain('assetUrl');
        expect(schemaBad.json.errors.join('\n')).toContain('format 非法');
        expect(schemaBad.json.errors.join('\n')).toContain('sourceBytes');
        expect(schemaBad.json.errors.join('\n')).toContain('sha256');
        // 找不到资产文件
        const noAssetDir = join(dir, 'noasset');

        mkdirSync(noAssetDir, { recursive: true });
        const noAssetDesc = join(noAssetDir, 'a.virtualmesh.json');

        writeFileSync(noAssetDesc, JSON.stringify({ ...queryData, assetUrl: 'virtual-mesh/missing.vgm' }));
        const noAsset = runImport(['--verify', noAssetDesc, '--json']);

        expect(noAsset.status).toBe(1);
        expect(noAsset.json.errors.join('\n')).toContain('找不到资产文件');
        // 字段不一致：sourceBytes / sha256 / header 计数 / format / 损坏资产头
        const mismatchDir = join(dir, 'mismatch');

        mkdirSync(mismatchDir, { recursive: true });
        writeFileSync(join(mismatchDir, 'small_16.vgm'), readFileSync(small16Path));
        const mismatchDesc = join(mismatchDir, 'm.virtualmesh.json');

        writeFileSync(mismatchDesc, JSON.stringify({
            ...queryData,
            assetUrl: 'virtual-mesh/small_16.vgm',
            format: 'vgc',
            sourceBytes: 1,
            sha256: '0'.repeat(64),
            sourceTriangles: 1,
            totalClusters: 2,
            totalPages: 3,
            totalGroups: 4,
            maxLodLevel: 5,
        }));
        const mismatch = runImport(['--verify', mismatchDesc, '--json']);

        expect(mismatch.status).toBe(1);
        const errorText = mismatch.json.errors.join('\n');

        expect(errorText).toContain('sourceBytes 不一致');
        expect(errorText).toContain('sha256 不一致');
        expect(errorText).toContain('format 不一致');
        for (const field of ['sourceTriangles', 'totalClusters', 'totalPages', 'totalGroups', 'maxLodLevel'])
        {
            expect(errorText).toContain(`${field} 不一致`);
        }
        // 资产文件本身损坏（magic 错）：记录解析错误但仍统计字节/sha
        const corruptDir = join(dir, 'corrupt');

        mkdirSync(corruptDir, { recursive: true });
        const corruptAsset = Buffer.alloc(128);

        corruptAsset.writeUInt32LE(0x12345678, 0);
        writeFileSync(join(corruptDir, 'bad.vgm'), corruptAsset);
        const corruptDesc = join(corruptDir, 'bad.virtualmesh.json');

        writeFileSync(corruptDesc, JSON.stringify({ ...queryData, assetUrl: 'bad.vgm' }));
        const corrupt = runImport(['--verify', corruptDesc, '--json']);

        expect(corrupt.status).toBe(1);
        expect(corrupt.json.errors.join('\n')).toContain('未知资产 magic');
        // verify 缺少 --verify 值 → 走 import 分支（参数校验退出 2）
        expect(runImport(['--verify']).status).toBe(2);
    });

    it('export：复制资产并重写描述；显式 --src / --base-dir / 错误分支', () =>
    {
        const dir = makeTempDir();
        const outDir = join(dir, 'assets');
        const imported = runImport(['--src', small16Path, '--out-dir', outDir, '--json']);
        const descPath = join(outDir, 'small_16.virtualmesh.json');
        const exportDir = join(dir, 'exported');
        const res = runImport(['--export', descPath, '--out-dir', exportDir, '--json']);

        expect(imported.status).toBe(0);
        expect(res.status).toBe(0);
        expect(res.json.ok).toBe(true);
        expect(res.json.command).toBe('export');
        expect(res.json.copiedAsset).toBe(true);
        expect(res.json.descriptor.assetUrl).toBe('virtual-mesh/small_16.vgm');
        expect(existsSync(join(exportDir, 'small_16.vgm'))).toBe(true);
        expect(existsSync(join(exportDir, 'small_16.virtualmesh.json'))).toBe(true);
        expect(JSON.parse(readFileSync(join(exportDir, 'small_16.virtualmesh.json'), 'utf8'))).toEqual(res.json.descriptor);
        // 重写描述到新目录后仍可通过 verify
        expect(runImport(['--verify', join(exportDir, 'small_16.virtualmesh.json'), '--base-dir', exportDir, '--json']).status).toBe(0);
        // 显式 --src 复制另一个资产文件
        const explicitDir = join(dir, 'explicit');
        const explicit = runImport(['--export', descPath, '--out-dir', explicitDir, '--src', cubePath, '--json']);

        expect(explicit.status).toBe(0);
        expect(explicit.json.descriptor.assetUrl).toBe('virtual-mesh/cube.vgm');
        expect(existsSync(join(explicitDir, 'cube.vgm'))).toBe(true);
        // 无资产可复制（--src 指向不存在则退出 2；描述 assetUrl 找不到时仍写描述但不复制）
        const noCopyDesc = join(dir, 'nocopy.virtualmesh.json');
        const noCopyData = JSON.parse(readFileSync(descPath, 'utf8'));

        noCopyData.assetUrl = 'virtual-mesh/missing.vgm';
        writeFileSync(noCopyDesc, JSON.stringify(noCopyData));
        const noCopyOut = join(dir, 'nocopy-out');
        const noCopy = runImport(['--export', noCopyDesc, '--out-dir', noCopyOut, '--json']);

        expect(noCopy.status).toBe(0);
        expect(noCopy.json.copiedAsset).toBe(false);
        expect(noCopy.json.descriptor.assetUrl).toBe('virtual-mesh/missing.vgm');
        // 错误分支：缺参数/缺文件/坏 JSON/描述非法/显式 --src 缺失
        expect(runImport(['--export', descPath]).status).toBe(2);
        expect(runImport(['--out-dir', dir]).status).toBe(2);
        expect(runImport(['--export', join(dir, 'nope.json'), '--out-dir', dir]).status).toBe(2);
        const badJson = join(dir, 'bad-export.virtualmesh.json');

        writeFileSync(badJson, 'not json');
        const badExport = runImport(['--export', badJson, '--out-dir', dir]);

        expect(badExport.status).toBe(2);
        expect(badExport.stderr).toContain('描述文件不是合法 JSON');
        const badSchema = join(dir, 'bad-schema.virtualmesh.json');

        writeFileSync(badSchema, JSON.stringify({ __type__: 'X', assetUrl: '' }));
        const schemaExport = runImport(['--export', badSchema, '--out-dir', dir]);

        expect(schemaExport.status).toBe(2);
        expect(schemaExport.stderr).toContain('描述校验失败');
        const missingSrc = runImport(['--export', descPath, '--out-dir', join(dir, 'm'), '--src', join(dir, 'nope.vgm')]);

        expect(missingSrc.status).toBe(2);
        expect(missingSrc.stderr).toContain('ENOENT');
        // 导出非法描述文件名（.json 保留名）
        const weirdDesc = join(dir, '..virtualmesh.json');

        writeFileSync(weirdDesc, readFileSync(descPath));
        const weird = runImport(['--export', weirdDesc, '--out-dir', join(dir, 'weird'), '--json']);

        expect(weird.status).toBe(2);
        expect(weird.stderr).toContain('非法资产名');
    });
});
