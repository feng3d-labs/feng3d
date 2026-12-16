#!/usr/bin/env node
/**
 * `@feng3d/virtual-mesh` 测试夹具清单校验（`#1065` Phase A）。
 *
 * 校验 `packages/virtual-mesh/test/fixtures/manifest.json`：
 *   - 清单列出的每个 `.vgm` 夹具与 `sources/*.obj` 的字节数 / sha256 与磁盘文件一致；
 *   - 目录内不存在未登记在清单里的 `.vgm` 夹具（防止手工塞入不可复现资产）；
 *   - `expectValid: true` 的夹具通过 `verify-vgm-invariants.mjs` 全部不变量；
 *   - `expectValid: false` 的夹具（如空 OBJ 产出的 `empty.vgm`）返回预期错误码。
 *
 * 用法：node tools/vgm-offline/verify-test-fixtures.mjs
 * 退出码：0 = 全部通过（RESULT=OK），1 = 有失败（RESULT=FAIL），2 = 读取错误。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { verifyVgmInvariants } from './verify-vgm-invariants.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..', '..');
export const DEFAULT_FIXTURE_DIR = path.join(REPO_ROOT, 'packages', 'virtual-mesh', 'test', 'fixtures');

function sha256(buffer)
{
    return createHash('sha256').update(buffer).digest('hex');
}

/**
 * 校验夹具目录与 manifest.json。
 *
 * @param {string} [fixtureDir] 夹具目录（默认仓库内 packages/virtual-mesh/test/fixtures）
 * @returns {{ ok: boolean, errors: string[], fixtures: Record<string, unknown>[] }}
 */
export function verifyTestFixtures(fixtureDir = DEFAULT_FIXTURE_DIR)
{
    const errors = [];
    const fail = (msg) =>
    {
        if (errors.length < 100) errors.push(msg);
    };
    const manifestPath = path.join(fixtureDir, 'manifest.json');

    if (!fs.existsSync(manifestPath))
    {
        return { ok: false, errors: [`manifest not found: ${manifestPath}`], fixtures: [] };
    }
    let manifest;

    try
    {
        manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    }
    catch (err)
    {
        return { ok: false, errors: [`manifest parse error: ${err && err.message ? err.message : err}`], fixtures: [] };
    }
    if (manifest.format !== 'feng3d-vgm-test-fixtures/1') fail(`unexpected manifest format: ${manifest.format}`);
    if (!Array.isArray(manifest.fixtures)) fail('manifest.fixtures missing');

    const listed = new Set();
    const results = [];

    for (const entry of manifest.fixtures || [])
    {
        const filePath = path.join(fixtureDir, entry.file);

        listed.add(entry.file);
        if (!fs.existsSync(filePath))
        {
            fail(`missing fixture file: ${entry.file}`);
            continue;
        }
        const buffer = fs.readFileSync(filePath);
        const bytes = buffer.byteLength;
        const digest = sha256(buffer);

        if (bytes !== entry.bytes) fail(`${entry.file}: size ${bytes} != manifest ${entry.bytes}`);
        if (digest !== entry.sha256) fail(`${entry.file}: sha256 ${digest} != manifest ${entry.sha256}`);
        const result = verifyVgmInvariants(buffer);
        const expectValid = entry.expectValid !== false;

        if (expectValid)
        {
            if (!result.ok)
            {
                for (const e of result.errors.slice(0, 8)) fail(`${entry.file}: invariant failure: ${e}`);
            }
            else if (result.summary)
            {
                const s = result.summary;
                const checks = [
                    ['sourceTriangles', entry.sourceTriangles, s.sourceTriangles],
                    ['totalClusters', entry.totalClusters, s.totalClusters],
                    ['totalPages', entry.totalPages, s.totalPages],
                    ['totalGroups', entry.totalGroups, s.totalGroups],
                    ['maxLodLevel', entry.maxLodLevel, s.maxLodLevel],
                ];

                for (const [name, expected, actual] of checks)
                {
                    if (expected !== undefined && expected !== actual) fail(`${entry.file}: manifest ${name}=${expected} != actual ${actual}`);
                }
            }
        }
        else
        {
            if (result.ok) fail(`${entry.file}: expected invalid fixture but invariants passed`);
            for (const code of entry.expectedErrorCodes || [])
            {
                if (!result.errors.some((e) => e.startsWith(`${code}:`))) fail(`${entry.file}: missing expected error code ${code}`);
            }
        }
        results.push({ file: entry.file, bytes, sha256: digest, ok: result.ok, errors: result.errors });
    }

    // 目录内所有 .vgm 夹具都必须登记在清单中（未登记 = 不可复现）
    for (const name of fs.readdirSync(fixtureDir))
    {
        if (name.endsWith('.vgm') && !listed.has(name)) fail(`unlisted .vgm fixture: ${name}`);
    }
    for (const src of manifest.sources || [])
    {
        const p = path.join(fixtureDir, src.file);

        if (!fs.existsSync(p))
        {
            fail(`missing source fixture: ${src.file}`);
            continue;
        }
        const b = fs.readFileSync(p);

        if (b.byteLength !== src.bytes) fail(`${src.file}: size ${b.byteLength} != manifest ${src.bytes}`);
        if (sha256(b) !== src.sha256) fail(`${src.file}: sha256 mismatch`);
    }

    return { ok: errors.length === 0, errors, fixtures: results };
}

function main()
{
    const r = verifyTestFixtures();

    for (const f of r.fixtures)
    {
        console.log(`fixture=${f.file} bytes=${f.bytes} sha256=${f.sha256} invariants=${f.ok ? 'OK' : 'FAIL'}`);
    }
    if (r.ok)
    {
        console.log('RESULT=OK');
        process.exit(0);
    }
    for (const e of r.errors) console.error(`ERROR: ${e}`);
    console.log('RESULT=FAIL');
    process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
{
    main();
}
