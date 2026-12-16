import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseVgc } from '../src/format/vgc-format';
import { createHttpRangeSource } from '../src/streaming/range-source';
import { createVgcSliceSource } from '../src/streaming/slice-source';
import { startRangeServer } from '../../../tools/vgm-offline/range-server.mjs';
import { encodeVgcFromFile, small16VgmPath } from './helpers/streamingFixtures';

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer
{
    const copy = new Uint8Array(bytes.byteLength);

    copy.set(bytes);

    return copy.buffer;
}

describe('@feng3d/virtual-mesh #1059 VGC1 切片字节源（缓存/在途合并/整包回退/URL）', () =>
{
    const tempDirs: string[] = [];
    const servers: Array<{ close: () => Promise<void> }> = [];

    afterEach(async () =>
    {
        while (servers.length > 0) await servers.pop()!.close();
        while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
    });

    async function serve(bytes: Uint8Array, enableRange = true)
    {
        const dir = mkdtempSync(join(tmpdir(), 'vm1059-slice-'));

        writeFileSync(join(dir, 'a.vgc'), bytes);
        tempDirs.push(dir);
        const started = await startRangeServer({ root: dir, enableRange, queryRange: true });

        servers.push(started);

        return { started, url: `${started.url}/a.vgc` };
    }

    it('slice 缓存命中/在途合并/确定性 URL/清缓存/禁用缓存/上限跳过', async () =>
    {
        const { buffer } = encodeVgcFromFile(small16VgmPath, 1);
        const vgc = parseVgc(toArrayBuffer(buffer));
        const { started, url } = await serve(buffer);
        const source = createHttpRangeSource();
        const sliceSource = createVgcSliceSource({ url, source, vgc, fileBytes: buffer.byteLength, maxCacheBytes: 1024 * 1024 });

        expect(vgc.sliceEntries.length).toBe(3);
        const range = sliceSource.sliceRange(0);
        const entry = vgc.sliceEntries[0];

        expect(range).toEqual({ start: entry.byteOffset, endInclusive: entry.byteOffset + entry.byteLength - 1, byteLength: entry.byteLength });
        expect(sliceSource.sliceUrl(0)).toBe(`${url}?r=${range.start}-${range.endInclusive}`);
        expect(sliceSource.hasInFlight()).toBe(false);

        const a = await sliceSource.fetchSliceBytes(0);
        const b = await sliceSource.fetchSliceBytes(0);

        expect(Array.from(a)).toEqual(Array.from(buffer.subarray(entry.byteOffset, entry.byteOffset + entry.byteLength)));
        expect(b).toBe(a);
        let stats = sliceSource.stats();

        expect(stats.sliceRequests).toBe(2);
        expect(stats.cacheHits).toBe(1);
        expect(stats.cacheMisses).toBe(1);
        expect(stats.rangeFetches).toBe(1);
        expect(stats.cacheEntries).toBe(1);
        expect(stats.cacheBytes).toBe(entry.byteLength);
        expect(started.requests.filter((r: any) => r.status === 206).length).toBe(1);

        // 同 slice 并发在途合并
        const [c1, c2] = await Promise.all([
            sliceSource.fetchSliceBytes(1),
            sliceSource.fetchSliceBytes(1),
        ]);

        expect(c1).toBe(c2);
        stats = sliceSource.stats();
        expect(stats.inflightDedup).toBeGreaterThanOrEqual(1);
        expect(stats.rangeFetches).toBe(2);
        expect(stats.cacheEntries).toBe(2);

        // clearCache 后再取 → 重新 Range
        sliceSource.clearCache();
        expect(sliceSource.stats().cacheEntries).toBe(0);
        expect(sliceSource.stats().cacheBytes).toBe(0);
        await sliceSource.fetchSliceBytes(0);
        expect(sliceSource.stats().cacheMisses).toBe(3);
        expect(sliceSource.stats().rangeFetches).toBe(3);

        // 禁用缓存
        const noCache = createVgcSliceSource({ url, source, vgc, fileBytes: buffer.byteLength, cacheSlices: false });

        await noCache.fetchSliceBytes(0);
        await noCache.fetchSliceBytes(0);
        expect(noCache.stats().cacheHits).toBe(0);
        expect(noCache.stats().cacheMisses).toBe(2);
        expect(noCache.stats().cacheEntries).toBe(0);

        // 单 slice 超过缓存上限 → 不缓存但返回正确
        const tinyCache = createVgcSliceSource({ url, source, vgc, fileBytes: buffer.byteLength, maxCacheBytes: 10 });

        const big = await tinyCache.fetchSliceBytes(0);

        expect(big.byteLength).toBe(entry.byteLength);
        expect(tinyCache.stats().cacheEntries).toBe(0);

        // 非法 sliceIndex / 越界 fileBytes
        await expect(sliceSource.fetchSliceBytes(-1)).rejects.toThrow(/越界/);
        await expect(sliceSource.fetchSliceBytes(99)).rejects.toThrow(/越界/);
        expect(() => sliceSource.sliceRange(99)).toThrow(/越界/);
        const tooShort = createVgcSliceSource({ url, source, vgc, fileBytes: 16 });

        expect(() => tooShort.sliceRange(0)).toThrow(/越界/);
        sliceSource.dispose();
        expect(sliceSource.stats().cacheEntries).toBe(0);
    });

    it('服务端 200 整包回退：从整包切出 slice（fullFallbacks 统计）；404 失败计数', async () =>
    {
        const { buffer } = encodeVgcFromFile(small16VgmPath, 1);
        const vgc = parseVgc(toArrayBuffer(buffer));
        const noRange = await serve(buffer, false);
        const source = createHttpRangeSource();
        const sliceSource = createVgcSliceSource({ url: noRange.url, source, vgc, fileBytes: buffer.byteLength, maxCacheBytes: 1024 });
        const entry = vgc.sliceEntries[0];
        const bytes = await sliceSource.fetchSliceBytes(0);

        expect(Array.from(bytes)).toEqual(Array.from(buffer.subarray(entry.byteOffset, entry.byteOffset + entry.byteLength)));
        const stats = sliceSource.stats();

        expect(stats.fullFallbacks).toBe(1);
        expect(stats.rangeFetches).toBe(0);
        expect(stats.bytesFetched).toBe(buffer.byteLength);
        expect(source.stats().fullResponses).toBe(1);

        // 404 → 抛错并记录 failedFetches
        const missing = createVgcSliceSource({ url: `${noRange.url}.missing`, source: createHttpRangeSource({ maxRetries: 0 }), vgc, fileBytes: buffer.byteLength });

        await expect(missing.fetchSliceBytes(0)).rejects.toThrow(/HTTP 404/);
        expect(missing.stats().failedFetches).toBe(1);
        expect(missing.stats().cacheEntries).toBe(0);
        missing.dispose();
    });
});
