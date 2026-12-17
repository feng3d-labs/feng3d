/**
 * #1060 Phase B 运行时基准采集（仅设置 VM_ASSETS_BENCH_FILES 时运行；CI 默认 skip）。
 *
 * 对每个资产读取 v1.0（metadataCodec=VMT3）与 v1.1（metadataCodec=VMR3）`.vgc`：
 * - 测量 parseVgc（索引+元数据解压/还原）与 decodeAllVgcPages 的中位耗时；
 * - 验证两者逐页 payload bit-exact；
 * - 可选加载世界包并测量 loadVirtualWorldAsset 分项耗时。
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'vitest';
import { parseVgc } from '../src/format/vgc-format';
import { decodeAllVgcPages } from '../src/format/vgc-decode';

const configPath = process.env.VM_ASSETS_BENCH_FILES;
const outPath = process.env.VM_ASSETS_BENCH_OUT;
const worldPath = process.env.VM_ASSETS_BENCH_WORLD;
const iterations = Math.max(1, Number(process.env.VM_ASSETS_BENCH_ITER || 3));
const suite = configPath && outPath ? describe : describe.skip;

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer
{
    const out = new Uint8Array(bytes.byteLength);

    out.set(bytes);

    return out.buffer;
}

function median(values: number[]): number
{
    const s = [...values].sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);

    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function round(v: number, digits = 2): number
{
    const p = 10 ** digits;

    return Math.round(v * p) / p;
}

function benchVgc(file: string): { fileBytes: number; metadataCodec: number; minorVersion: number; metadataStoredBytes: number; parseMs: number[]; decodeMs: number[]; totalDecodedBytes: number }
{
    const bytes = readFileSync(file);
    // 预热 1 次
    const warm = parseVgc(toArrayBuffer(bytes));

    decodeAllVgcPages(warm, toArrayBuffer(bytes));
    const parseMs: number[] = [];
    const decodeMs: number[] = [];

    for (let i = 0; i < iterations; i++)
    {
        const t0 = performance.now();
        const parsed = parseVgc(toArrayBuffer(bytes));
        const t1 = performance.now();
        const decoded = decodeAllVgcPages(parsed, toArrayBuffer(bytes));
        const t2 = performance.now();

        parseMs.push(t1 - t0);
        decodeMs.push(t2 - t1);
        void decoded;
    }
    const parsed = parseVgc(toArrayBuffer(bytes));

    return {
        fileBytes: bytes.length,
        metadataCodec: parsed.header.metadataCodec,
        minorVersion: parsed.header.minorVersion,
        metadataStoredBytes: parsed.header.metadataStoredBytes,
        parseMs,
        decodeMs,
        totalDecodedBytes: parsed.header.totalDecodedBytes,
    };
}

suite('VGC1/VWP1 Phase B runtime benchmark (#1060 Phase B)', () =>
{
    it('collect runtime parse/decode/world-load timings', async () =>
    {
        // 仅在基准实际运行时加载世界加载器（默认 skip 时不加载运行时/着色器模块，避免 coverage 统计失真）
        const { loadVirtualWorldAsset } = await import('../src/world/virtual-world-loader');
        const config = JSON.parse(readFileSync(configPath!, 'utf8')) as {
            assets: Array<{ asset: string; vmt3: string; vmr3: string }>;
        };
        const results: Record<string, unknown> = { assets: {}, world: null };

            for (const item of config.assets)
            {
                const a = benchVgc(item.vmt3);
                const b = benchVgc(item.vmr3);
                // 逐页 bit-exact 校验（两套元数据 codec 的解析结果应完全一致）
                const bytesA = readFileSync(item.vmt3);
                const bytesB = readFileSync(item.vmr3);
                const da = decodeAllVgcPages(parseVgc(toArrayBuffer(bytesA)), toArrayBuffer(bytesA));
                const db = decodeAllVgcPages(parseVgc(toArrayBuffer(bytesB)), toArrayBuffer(bytesB));
                let pagesEqual = da.payloads.length === db.payloads.length;

                if (pagesEqual)
                {
                    for (let p = 0; p < da.payloads.length; p++)
                    {
                        if (Buffer.compare(Buffer.from(da.payloads[p]), Buffer.from(db.payloads[p])) !== 0)
                        {
                            pagesEqual = false;
                            break;
                        }
                    }
                }
                results.assets[item.asset] = {
                    vmt3: {
                        fileBytes: a.fileBytes,
                        minorVersion: a.minorVersion,
                        metadataCodec: a.metadataCodec,
                        metadataStoredBytes: a.metadataStoredBytes,
                        parseMsMedian: round(median(a.parseMs)),
                        parseMsAll: a.parseMs.map((v) => round(v)),
                        decodeMsMedian: round(median(a.decodeMs)),
                        decodeMsAll: a.decodeMs.map((v) => round(v)),
                        totalDecodedBytes: a.totalDecodedBytes,
                    },
                    vmr3: {
                        fileBytes: b.fileBytes,
                        minorVersion: b.minorVersion,
                        metadataCodec: b.metadataCodec,
                        metadataStoredBytes: b.metadataStoredBytes,
                        parseMsMedian: round(median(b.parseMs)),
                        parseMsAll: b.parseMs.map((v) => round(v)),
                        decodeMsMedian: round(median(b.decodeMs)),
                        decodeMsAll: b.decodeMs.map((v) => round(v)),
                        totalDecodedBytes: b.totalDecodedBytes,
                    },
                    pagesEqual,
                    pages: da.payloads.length,
                };
            }

            if (worldPath)
            {
                const worldBytes = readFileSync(worldPath);
                const loadWorld = async (): Promise<Record<string, unknown>> =>
                {
                    const t0 = performance.now();
                    const loaded = await loadVirtualWorldAsset('/bench/world.vwp1', {
                        fetchWorld: async () => ({ arrayBuffer: toArrayBuffer(worldBytes), fetchMs: 0 }),
                    });

                    return {
                        totalMs: round(performance.now() - t0),
                        stats: loaded.stats,
                        textureCount: loaded.textures.size,
                        assetCount: loaded.assets.size,
                    };
                };

                await loadWorld();
                const runs: Record<string, unknown>[] = [];

                for (let i = 0; i < iterations; i++) runs.push(await loadWorld());
                results.world = {
                    fileBytes: worldBytes.length,
                    runs,
                    medianTotalMs: round(median(runs.map((r) => r.totalMs as number))),
                };
            }
            mkdirSync(dirname(resolve(outPath!)), { recursive: true });
            writeFileSync(resolve(outPath!), JSON.stringify({ format: 'f3d-vm-assets-runtime-bench/1', env: { node: process.version }, results }, null, 2) + '\n');
    }, 900000);
});
