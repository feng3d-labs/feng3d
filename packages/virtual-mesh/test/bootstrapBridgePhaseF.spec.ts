import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseVgc } from '../src/format/vgc-format';
import { decodeAllVgcPages } from '../src/format/vgc-decode';
import { planWorldSliceSpans } from '../src/streaming/range-gap-planner';
import { openVwp1StreamingWorld } from '../src/streaming/world-streaming';
import { startRangeServer } from '../../../tools/vgm-offline/range-server.mjs';
import { buildVwp1 } from '../../../tools/vgm-offline/vwp1-codec.mjs';
import { encodeVgcFromFile, small16VgmPath } from './helpers/streamingFixtures';

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer
{
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function arraysEqual(a: Uint8Array, b: Uint8Array): boolean
{
    if (a.byteLength !== b.byteLength) return false;
    for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;

    return true;
}

describe('@feng3d/virtual-mesh #1059 Phase F-A 跨资产引导前缀桥接', () =>
{
    const tempDirs: string[] = [];
    const servers: Array<{ close: () => Promise<void> }> = [];
    const worlds: Array<{ dispose: () => void }> = [];

    afterEach(async () =>
    {
        while (worlds.length > 0) worlds.pop()!.dispose();
        while (servers.length > 0) await servers.pop()!.close();
        while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
    });

    async function serveFile(bytes: Uint8Array, filename: string)
    {
        const dir = mkdtempSync(join(tmpdir(), 'vm1059fa-'));

        writeFileSync(join(dir, filename), bytes);
        tempDirs.push(dir);
        const started = await startRangeServer({ root: dir, enableRange: true, queryRange: true });

        servers.push(started as { close: () => Promise<void> });

        return { started, url: `${started.url}/${filename}` };
    }

    function buildWorldOfTwoSmallAssets(): Uint8Array
    {
        const { buffer } = encodeVgcFromFile(small16VgmPath, 1);
        const built = buildVwp1({
            worldId: 'phase-fa-bridge-world',
            assets: [{ id: 'a', bytes: buffer }, { id: 'b', bytes: buffer }],
            textures: [],
            materials: [],
            instances: [{ name: 'i0', asset: 'a' }, { name: 'i1', asset: 'b' }],
            dedupeTextures: false,
        });

        return new Uint8Array(built.buffer);
    }

    it('planWorldSliceSpans：低延迟 maxGap 下仅当 gap 完整覆盖引导前缀且回调允许时桥接合并；否则回退', () =>
    {
        // a slice 1000..1499 / b slice 1660..2159：gap=160；低延迟 maxGap=64，引导前缀按 128 B 桥接（padding 32 ≤ 64）
        const items = [
            { assetId: 'a', sliceIndex: 0, range: { start: 1000, endInclusive: 1499, byteLength: 500 }, pageIds: [1, 2], requestRank: 0 },
            { assetId: 'b', sliceIndex: 0, range: { start: 1660, endInclusive: 2159, byteLength: 500 }, pageIds: [3], requestRank: 1 },
        ];
        const bridge = (info: { fromAssetId: string; toAssetId: string; gapStart: number; gapEnd: number; gapBytes: number; maxGapBytes: number }) =>
        {
            if (info.fromAssetId === 'a' && info.toAssetId === 'b' && info.gapStart <= 1500 && info.gapEnd >= 1627) return 128;

            return 0;
        };
        const plain = planWorldSliceSpans(items, { maxGapBytes: 64, crossAssetMerge: true });

        expect(plain.crossAssetSpans).toBe(0);
        expect(plain.crossAssetBridgedSpans).toBe(0);
        const bridged = planWorldSliceSpans(items, { maxGapBytes: 64, crossAssetMerge: true, crossAssetGapBridge: bridge });

        expect(bridged.crossAssetSpans).toBe(1);
        expect(bridged.crossAssetBridgedSpans).toBe(1);
        expect(bridged.crossAssetBridgedGapBytes).toBe(160);
        expect(bridged.spans).toHaveLength(1);
        expect(bridged.spans[0]).toMatchObject({
            assetId: 'a',
            assetIds: ['a', 'b'],
            crossAsset: true,
            bridgeGapBytes: 160,
            gapBytes: 160,
            rangeStart: 1000,
            rangeEnd: 2159,
        });
        // 桥接只覆盖前缀：gap 超过 maxGap+前缀（160 > 64+64）不合并
        const tooFar = planWorldSliceSpans(items, {
            maxGapBytes: 64,
            crossAssetMerge: true,
            crossAssetGapBridge: (info) => (info.toAssetId === 'b' ? 64 : 0),
        });

        expect(tooFar.crossAssetSpans).toBe(0);
        // 回调返回 0 / gap 未完整覆盖前缀（gap 起点晚于前缀起点）不桥接
        const notCovered = planWorldSliceSpans(items, {
            maxGapBytes: 64,
            crossAssetMerge: true,
            crossAssetGapBridge: (info) => (info.gapStart <= 1499 ? 128 : 0),
        });

        expect(notCovered.crossAssetSpans).toBe(0);
        const notNeeded = planWorldSliceSpans(items.slice(0, 1), { maxGapBytes: 64, crossAssetMerge: true, crossAssetGapBridge: bridge });

        expect(notNeeded.crossAssetSpans).toBe(0);
    });

    it('world.fetchDecodePages：低延迟下桥接引导前缀合并为一次 Range（省 1 次请求、bit-exact）；可关闭回退', async () =>
    {
        const worldBytes = buildWorldOfTwoSmallAssets();
        const { url } = await serveFile(worldBytes, 'phase_fa_bridge.vwp1');
        const { buffer: assetBytes } = encodeVgcFromFile(small16VgmPath, 1);
        const parsedAsset = parseVgc(toArrayBuffer(assetBytes));
        const full = decodeAllVgcPages(parsedAsset, toArrayBuffer(assetBytes));
        const pageIds = Array.from({ length: parsedAsset.header.totalPages }, (_, i) => i);
        const baseOptions = {
            url,
            workerCount: 0,
            maxRetries: 0,
            retryDelayMs: 0,
            rangeGapAdaptive: false,
            rangeMergeGapBytes: 64,
            rangeMergeMaxSlices: 8,
            rangeMergeMaxBytes: 256 * 1024,
            maxConcurrentSlices: 2,
            crossAssetMerge: true,
            bootstrapMergeMaxBytes: 64 * 1024,
        };
        const request = [
            { assetId: 'a', pageIds },
            { assetId: 'b', pageIds },
        ];
        // 1) 关闭桥接：低延迟 64 B gap 不能跨资产合并，两资产各自 slice Range
        const offOpened = await openVwp1StreamingWorld({ ...baseOptions, crossAssetBootstrapBridge: false });

        expect(offOpened.kind).toBe('streaming');
        if (offOpened.kind !== 'streaming') return;
        worlds.push(offOpened.world);
        const offDecoded = await offOpened.world.fetchDecodePages(request);

        expect(offDecoded.failedAssets).toEqual([]);
        expect(offDecoded.failedTasks).toBe(0);
        expect(offDecoded.crossAssetSpans).toBe(0);
        expect(offDecoded.crossAssetBridgedSpans).toBe(0);
        expect(offDecoded.crossAssetBridgedGapBytes).toBe(0);
        const offStats = offOpened.world.stats();

        expect(offStats.worldCrossAssetSpans).toBe(0);
        expect(offStats.worldCrossAssetBridgedSpans).toBe(0);
        // 世界前缀 2 + 资产引导合并 1 + 两资产独立 span 2
        expect(offStats.rangeRequestsTotal).toBe(2 + 1 + 2);
        expect(offStats.rangeRequests206).toBe(offStats.rangeRequestsTotal);
        // 2) 开启桥接：gap 完整覆盖 b 的引导前缀（bootstrap），合并为一次 Range
        const onOpened = await openVwp1StreamingWorld({ ...baseOptions, crossAssetBootstrapBridge: true });

        expect(onOpened.kind).toBe('streaming');
        if (onOpened.kind !== 'streaming') return;
        worlds.push(onOpened.world);
        const onDecoded = await onOpened.world.fetchDecodePages(request);

        expect(onDecoded.failedAssets).toEqual([]);
        expect(onDecoded.failedTasks).toBe(0);
        expect(onDecoded.crossAssetSpans).toBe(1);
        expect(onDecoded.crossAssetSlices).toBe(6);
        expect(onDecoded.crossAssetFetches).toBe(1);
        expect(onDecoded.crossAssetFetchedBytes).toBeGreaterThan(0);
        expect(onDecoded.crossAssetBridgedSpans).toBe(1);
        expect(onDecoded.crossAssetBridgedGapBytes).toBeGreaterThan(0);
        // 下一资产 b 的引导前缀字节数（gap 至少覆盖它；另有 64 B 对齐 padding）
        const bBootstrapBytes = onOpened.world.stats().assetBootstrapBytes.b;

        expect(onDecoded.crossAssetBridgedGapBytes).toBeGreaterThanOrEqual(bBootstrapBytes);
        for (const assetId of ['a', 'b'])
        {
            const pages = onDecoded.pages.filter((p) => p.assetId === assetId);

            expect(pages).toHaveLength(parsedAsset.header.totalPages);
            for (const p of pages) expect(arraysEqual(p.payload, full.payloads[p.pageId])).toBe(true);
        }
        const onStats = onOpened.world.stats();

        expect(onStats.worldCrossAssetSpans).toBe(1);
        expect(onStats.worldCrossAssetSlices).toBe(6);
        expect(onStats.worldCrossAssetFetches).toBe(1);
        expect(onStats.worldCrossAssetBridgedSpans).toBe(1);
        expect(onStats.worldCrossAssetBridgedGapBytes).toBe(onDecoded.crossAssetBridgedGapBytes);
        // 世界前缀 2 + 资产引导合并 1 + 跨资产桥接 span 1 = 4（比关闭桥接省 1 次 Range）
        expect(onStats.rangeRequestsTotal).toBe(2 + 1 + 1);
        expect(onStats.rangeRequestsTotal).toBe(offStats.rangeRequestsTotal - 1);
        expect(onStats.rangeRequests206).toBe(onStats.rangeRequestsTotal);
        // 桥接代价：一次跨资产 Range 重新取回 gap（引导前缀+对齐填充），总字节增量 = bridgedGapBytes（9,694 B）
        expect(onStats.rangeBytesFetched - offStats.rangeBytesFetched).toBe(onDecoded.crossAssetBridgedGapBytes);
        expect(onDecoded.crossAssetBridgedGapBytes).toBe(9694);
        expect(onStats.rangeBytesFetched).toBe(87588);
        expect(offStats.rangeBytesFetched).toBe(77894);
        expect(onDecoded.crossAssetFetchedBytes).toBeGreaterThan(bBootstrapBytes);
    });
});
