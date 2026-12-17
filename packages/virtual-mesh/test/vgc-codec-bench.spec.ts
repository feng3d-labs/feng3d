/**
 * VGC1 运行时解码基准采集（仅在设置 VM_CODEC_BENCH_INPUT 时运行，CI 全量测试默认 skip）。
 *
 * 由 scripts/bench-virtual-mesh-codec.mjs 驱动：输入 JSON 列出资产（.vgm 与 .vgc 路径），
 * 本用例测量 `.vgm`（VMZ8）与 `.vgc`（VGC1）的解析/全页解码耗时与吞吐、逐页 bit-exact 对比、
 * 单 slice 独立解码延迟、loadVirtualMeshAsset 端到端加载与内存增量，结果写入 VM_CODEC_BENCH_OUT。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseVgm } from '../src/format/vgm-format';
import { decodeAllVmz8Pages } from '../src/format/decode-pages';
import { parseVgc } from '../src/format/vgc-format';
import {
    decodeAllVgcPages,
    decodeVgcSliceRange,
    parseVgcCodebooks,
} from '../src/format/vgc-decode';

const benchInputPath = process.env.VM_CODEC_BENCH_INPUT;
const benchOutPath = process.env.VM_CODEC_BENCH_OUT;
const suite = benchInputPath ? describe : describe.skip;

interface BenchAssetInput
{
    readonly name: string;
    readonly vgmPath: string;
    readonly vgcPath: string;
}

interface BenchInput
{
    readonly iterations: number;
    readonly assets: readonly BenchAssetInput[];
}

function toArrayBuffer(bytes: Buffer): ArrayBuffer
{
    const copy = new Uint8Array(bytes.byteLength);

    copy.set(bytes);

    return copy.buffer;
}

function median(values: readonly number[]): number
{
    const s = [...values].sort((a, b) => a - b);

    if (s.length === 0) return 0;
    const mid = s.length >> 1;

    return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function round(v: number, digits = 3): number
{
    const m = 10 ** digits;

    return Math.round(v * m) / m;
}

/** 若进程带 --expose-gc，则在每次计时迭代前主动回收，降低大资产 GC 抖动（中位数口径）。 */
function maybeGc(): void
{
    const g = (globalThis as unknown as { gc?: () => void }).gc;

    if (g) g();
}

function payloadBytesEqual(a: Uint8Array, b: Uint8Array): boolean
{
    if (a.byteLength !== b.byteLength) return false;

    for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;

    return true;
}

suite('VGC1 codec runtime benchmark (#1060 Phase A)', () =>
{
    it('采集解析/解码/单 slice/运行时加载基准并验证逐页 bit-exact', async () =>
    {
        expect(benchOutPath).toBeTruthy();
        const root = process.cwd();
        const input = JSON.parse(readFileSync(path.resolve(root, benchInputPath), 'utf8')) as BenchInput;
        const iterations = Math.max(1, input.iterations ?? 3);
        const results: any[] = [];
        // 仅在基准实际运行时加载 VirtualMeshRuntime（默认 skip 时不在 collection 期导入，避免无谓模块加载）
        const { loadVirtualMeshAsset } = await import('../src/logic/VirtualMeshRuntime');

        for (const asset of input.assets)
        {
            const vgmBuf = readFileSync(path.resolve(root, asset.vgmPath));
            const vgcBuf = readFileSync(path.resolve(root, asset.vgcPath));
            const vgmAb = toArrayBuffer(vgmBuf);
            const vgcAb = toArrayBuffer(vgcBuf);

            // --- .vgm 基线：parse + VMZ8 全页解码 ---
            const vgmParseTimes: number[] = [];
            let vgmParsed = null as any;

            for (let i = 0; i < iterations; i++)
            {
                const t0 = performance.now();

                vgmParsed = parseVgm(vgmAb);
                vgmParseTimes.push(performance.now() - t0);
            }
            const vgmDecodeTimes: number[] = [];
            let vgmDecoded = null as any;

            // warmup
            vgmDecoded = decodeAllVmz8Pages(vgmParsed, vgmAb);
            for (let i = 0; i < iterations; i++)
            {
                vgmDecoded = null;
                maybeGc();
                const t0 = performance.now();

                vgmDecoded = decodeAllVmz8Pages(vgmParsed, vgmAb);
                vgmDecodeTimes.push(performance.now() - t0);
            }
            const vgmDecodedBytes = vgmDecoded.totalDecodedBytes;

            // --- VGC1：parse（索引/元数据）+ VGS1/VMZ8 全页解码 ---
            const vgcParseTimes: number[] = [];
            let vgcParsed = null as any;

            for (let i = 0; i < iterations; i++)
            {
                vgcParsed = null;
                maybeGc();
                const t0 = performance.now();

                vgcParsed = parseVgc(vgcAb);
                vgcParseTimes.push(performance.now() - t0);
            }
            const cbTimes: number[] = [];
            let cbSet = null as any;

            for (let i = 0; i < iterations; i++)
            {
                const t0 = performance.now();

                cbSet = parseVgcCodebooks(vgcParsed);
                cbTimes.push(performance.now() - t0);
            }
            const vgcDecodeTimes: number[] = [];
            let vgcDecoded = null as any;

            vgcDecoded = decodeAllVgcPages(vgcParsed, vgcAb);
            for (let i = 0; i < iterations; i++)
            {
                vgcDecoded = null;
                maybeGc();
                const t0 = performance.now();

                vgcDecoded = decodeAllVgcPages(vgcParsed, vgcAb);
                vgcDecodeTimes.push(performance.now() - t0);
            }
            const vgcDecodedBytes = vgcDecoded.totalDecodedBytes;

            // 逐页 bit-exact 对比
            expect(vgcDecoded.payloads.length).toBe(vgmDecoded.payloads.length);
            let allEqual = true;

            for (let p = 0; p < vgmDecoded.payloads.length; p++)
            {
                if (!payloadBytesEqual(vgcDecoded.payloads[p], vgmDecoded.payloads[p]))
                {
                    allEqual = false;
                    break;
                }
            }
            expect(allEqual).toBe(true);
            expect(vgcDecoded.totalDecodedBytes).toBe(vgmDecodedBytes);
            expect(vgcParsed.header.totalPages).toBe(vgmParsed.header.totalPages);

            // 单 slice 独立 Range 解码延迟（抽 12 个均匀分布 slice，含首尾）
            const sliceIdxSet = new Set<number>();

            if (vgcParsed.sliceEntries.length > 0)
            {
                const n = vgcParsed.sliceEntries.length;

                for (let k = 0; k < 12; k++) sliceIdxSet.add(Math.min(n - 1, Math.floor((k * (n - 1)) / 11)));
            }
            const sliceTimes: number[] = [];
            let slicePages = 0;
            let sliceCompressedBytes = 0;

            for (const s of sliceIdxSet)
            {
                const se = vgcParsed.sliceEntries[s];
                const sliceBytes = vgcBuf.subarray(se.byteOffset, se.byteOffset + se.byteLength);
                const t0 = performance.now();
                const out = decodeVgcSliceRange(vgcParsed, s, sliceBytes, cbSet);
                const ms = performance.now() - t0;

                sliceTimes.push(ms);
                slicePages += out.length;
                sliceCompressedBytes += se.byteLength;
                expect(out.length).toBe(se.pageCount);
            }

            // 端到端运行时加载（loadVirtualMeshAsset 嗅探 VGC1 → parse/decode/unpack/baseline）
            const tLoad = performance.now();
            const loaded = await loadVirtualMeshAsset(asset.vgcPath, undefined, async () => ({
                arrayBuffer: vgcAb,
                fetchMs: 0,
            }));
            const loadWallMs = performance.now() - tLoad;

            expect(loaded.geometry.stats.mismatchCount).toBe(0);
            expect(loaded.stats.baselineTriangleCount).toBe(loaded.stats.sourceTriangles);
            expect(loaded.stats.totalDecodedBytes).toBe(vgmDecodedBytes);
            expect(loaded.stats.totalClusters).toBe(vgmParsed.header.totalClusters);
            expect(loaded.stats.totalPages).toBe(vgmParsed.header.totalPages);
            const geometryBytes = loaded.geometry.vertexPos.byteLength + loaded.geometry.vertexNormal.byteLength +
                loaded.geometry.indices.byteLength + loaded.geometry.clusterU32.byteLength;
            const baselineBytes = loaded.baseline.positions.byteLength + loaded.baseline.normals.byteLength +
                loaded.baseline.colors.byteLength + loaded.baseline.indices.byteLength;

            const vgmParseMs = median(vgmParseTimes);
            const vgcParseMs = median(vgcParseTimes);
            const vgmDecodeMs = median(vgmDecodeTimes);
            const vgcDecodeMs = median(vgcDecodeTimes);
            const cbMs = median(cbTimes);
            const sliceMs = median(sliceTimes);
            const decodedMB = vgcDecodedBytes / 1e6;
            const vgcMB = vgcBuf.length / 1e6;

            results.push({
                name: asset.name,
                bytes: {
                    vgm: vgmBuf.length,
                    vgc: vgcBuf.length,
                    metadata: vgcParsed.header.metadataStoredBytes,
                    pageRecords: vgcParsed.header.totalCompressedPageBytes,
                    decodedPayload: vgcDecodedBytes,
                    slices: vgcParsed.header.sliceCount,
                    pages: vgcParsed.header.totalPages,
                    nonRootPages: vgcParsed.header.totalPages - vgcParsed.header.rootPageCount,
                    clusters: vgcParsed.header.totalClusters,
                    groups: vgcParsed.header.totalGroups,
                    codebooks: vgcParsed.header.numCodebooks,
                    metadataCodec: vgcParsed.header.metadataCodec === 1 ? 'VMT3' : vgcParsed.header.metadataCodec === 3 ? 'VMR3' : 'RAW_PREFIX',
                },
                iterations,
                parse: {
                    vgmMsMedian: round(vgmParseMs),
                    vgmMsAll: vgmParseTimes.map((v) => round(v)),
                    vgcMsMedian: round(vgcParseMs),
                    vgcMsAll: vgcParseTimes.map((v) => round(v)),
                    vgcCodebooksMsMedian: round(cbMs),
                },
                decode: {
                    vgmMsMedian: round(vgmDecodeMs),
                    vgmMsAll: vgmDecodeTimes.map((v) => round(v)),
                    vgmThroughputDecodedMBs: round(decodedMB / (vgmDecodeMs / 1000)),
                    vgcMsMedian: round(vgcDecodeMs),
                    vgcMsAll: vgcDecodeTimes.map((v) => round(v)),
                    vgcThroughputDecodedMBs: round(decodedMB / (vgcDecodeMs / 1000)),
                    vgcThroughputCompressedMBs: round(vgcMB / (vgcDecodeMs / 1000)),
                    vgcMsPerPage: round(vgcDecodeMs / vgcParsed.header.totalPages, 4),
                    vgmMsPerPage: round(vgmDecodeMs / vgmParsed.header.totalPages, 4),
                    decodeTimeRatioVgcOverVgm: round(vgcDecodeMs / vgmDecodeMs, 3),
                    bitExactPayloads: allEqual,
                },
                sliceRange: {
                    slicesSampled: sliceTimes.length,
                    pagesDecoded: slicePages,
                    compressedBytes: sliceCompressedBytes,
                    medianMs: round(sliceMs, 4),
                    msPerSlice: round(sliceMs, 4),
                    msPerPage: round(sliceMs / Math.max(1, slicePages / Math.max(1, sliceTimes.length)), 4),
                    throughputCompressedMBs: round((sliceCompressedBytes / 1e6) / (sliceTimes.reduce((s, v) => s + v, 0) / 1000), 2),
                },
                runtimeLoad: {
                    wallMs: round(loadWallMs, 2),
                    parseMs: round(loaded.stats.parseMs, 2),
                    decodeMs: round(loaded.stats.decodeMs, 2),
                    unpackMs: round(loaded.stats.unpackMs, 2),
                    baselineMs: round(loaded.stats.baselineMs, 2),
                    hashMs: round(loaded.stats.hashMs, 2),
                    totalVertices: loaded.stats.totalVertices,
                    totalTriangles: loaded.stats.totalTriangles,
                    baselineTriangles: loaded.stats.baselineTriangleCount,
                    geometryBytes,
                    baselineBytes,
                    mismatchCount: loaded.geometry.stats.mismatchCount,
                },
                memory: {
                    // 进程峰值 RSS（每个资产独立 vitest 进程；含 vitest 自身、输入文件缓冲、解码载荷、运行时几何/基线）
                    processMaxRssKb: process.resourceUsage().maxRSS,
                    processRssAtEndBytes: process.memoryUsage().rss,
                    payloadBytes: vgcDecodedBytes,
                    geometryBytes,
                    baselineBytes,
                    note: '解码载荷/几何/基线为确定性字节数；processMaxRss 为独立进程峰值（含 vitest 与输入缓冲）',
                },
            });
        }

        writeFileSync(path.resolve(root, benchOutPath!), JSON.stringify({ format: 'f3d-vgc1-decode-bench/1', assets: results }, null, 2) + '\n');
    }, 900000);
});
