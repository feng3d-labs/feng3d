/**
 * 解码页载荷 LRU 缓存（#1059）：按 `pageId → 解码后 GPU 页载荷字节` 缓存（默认 16 KiB/页），
 * 有界字节预算与条目上限；淘汰仅使缓存条目失效（不影响 GPU 页池驻留）。
 *
 * 页载荷由 Worker 解码得到（bit-exact 于整包解码），重新驻留时可先查本缓存避免重复 Range/解码。
 */
export interface DecodedPageCacheStats
{
    readonly entries: number;
    readonly bytes: number;
    readonly maxBytes: number;
    readonly hits: number;
    readonly misses: number;
    readonly puts: number;
    readonly evictions: number;
    readonly evictedBytes: number;
    readonly oversizedSkips: number;
}

export interface DecodedPageCacheOptions
{
    /** 最大缓存字节数（默认 8 MiB；<= 0 等价禁用） */
    readonly maxBytes?: number;
    /** 最大条目数（默认 1024；<= 0 不限制） */
    readonly maxEntries?: number;
}

export interface DecodedPageCache
{
    readonly get: (pageId: number) => Uint8Array | null;
    /** 写入（只读共享载荷，调用方不得修改）；超上限直接跳过不抛错 */
    readonly put: (pageId: number, payload: Uint8Array) => void;
    readonly has: (pageId: number) => boolean;
    readonly delete: (pageId: number) => boolean;
    readonly stats: () => DecodedPageCacheStats;
    readonly clear: () => void;
}

export function createDecodedPageCache(options: DecodedPageCacheOptions = {}): DecodedPageCache
{
    const maxBytes = Math.max(0, options.maxBytes ?? 8 * 1024 * 1024);
    const maxEntries = options.maxEntries ?? 1024;
    const entries = new Map<number, Uint8Array>();
    let bytes = 0;
    let hits = 0;
    let misses = 0;
    let puts = 0;
    let evictions = 0;
    let evictedBytes = 0;
    let oversizedSkips = 0;

    function deleteEntry(pageId: number): boolean
    {
        const existing = entries.get(pageId);

        if (existing === undefined) return false;
        entries.delete(pageId);
        bytes -= existing.byteLength;
        evictions++;
        evictedBytes += existing.byteLength;

        return true;
    }

    function evictIfNeeded(): void
    {
        while ((bytes > maxBytes || (maxEntries > 0 && entries.size > maxEntries)) && entries.size > 0)
        {
            const oldestKey = entries.keys().next().value as number;

            deleteEntry(oldestKey);
        }
    }

    return {
        get: (pageId: number): Uint8Array | null =>
        {
            if (maxBytes <= 0) return null;
            const existing = entries.get(pageId);

            if (existing === undefined)
            {
                misses++;

                return null;
            }
            hits++;
            entries.delete(pageId);
            entries.set(pageId, existing);

            return existing;
        },
        put: (pageId: number, payload: Uint8Array): void =>
        {
            if (maxBytes <= 0) return;
            puts++;
            if (payload.byteLength > maxBytes)
            {
                oversizedSkips++;

                return;
            }
            const existing = entries.get(pageId);

            if (existing !== undefined)
            {
                entries.delete(pageId);
                bytes -= existing.byteLength;
            }
            entries.set(pageId, payload);
            bytes += payload.byteLength;
            evictIfNeeded();
        },
        has: (pageId: number) => entries.has(pageId),
        delete: (pageId: number) =>
        {
            const existing = entries.get(pageId);

            if (existing === undefined) return false;
            entries.delete(pageId);
            bytes -= existing.byteLength;

            return true;
        },
        stats: () => ({
            entries: entries.size,
            bytes,
            maxBytes,
            hits,
            misses,
            puts,
            evictions,
            evictedBytes,
            oversizedSkips,
        }),
        clear: () =>
        {
            entries.clear();
            bytes = 0;
        },
    };
}
