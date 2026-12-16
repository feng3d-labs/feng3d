import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
    bootstrapVgcStreaming,
    buildRangeQueryUrl,
    createHttpRangeSource,
    parseContentRange,
    probeVgcHeader,
    type RangeRequestLogEntry,
} from '../src/streaming/range-source';
import {
    getVgcBootstrapEnd,
    parseVgc,
    parseVgcBootstrapHeader,
    parseVgcStreaming,
} from '../src/format/vgc-format';
import { createStaticRangeHandler, parseRangeHeader, parseRangeQuery, startRangeServer } from '../../../tools/vgm-offline/range-server.mjs';
import { cubeVgmPath, encodeVgcFromFile, readFileBytes, small16VgmPath } from './helpers/streamingFixtures';

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer
{
    const copy = new Uint8Array(bytes.byteLength);

    copy.set(bytes);

    return copy.buffer;
}

function mockFetch(handler: (url: string, init?: RequestInit) => Promise<Response> | Response): typeof fetch
{
    return ((input: unknown, init?: RequestInit) => Promise.resolve(handler(String(input), init))) as unknown as typeof fetch;
}

describe('@feng3d/virtual-mesh #1059 HTTP Range 传输与引导前缀', () =>
{
    const tempDirs: string[] = [];
    const servers: Array<{ close: () => Promise<void> }> = [];

    afterEach(async () =>
    {
        while (servers.length > 0) await servers.pop()!.close();
        while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
    });

    async function serveBytes(bytes: Uint8Array, enableRange = true)
    {
        const dir = mkdtempSync(join(tmpdir(), 'vm1059-range-'));
        const file = join(dir, 'asset.vgc');

        writeFileSync(file, bytes);
        tempDirs.push(dir);
        const started = await startRangeServer({ root: dir, enableRange, queryRange: true });

        servers.push(started);

        return { started, url: `${started.url}/asset.vgc`, dir };
    }

    it('parseContentRange / parseRangeHeader / parseRangeQuery / buildRangeQueryUrl 边界解析', () =>
    {
        expect(parseContentRange('bytes 0-255/1234')).toEqual({ start: 0, end: 255, total: 1234, unsatisfied: false });
        expect(parseContentRange('bytes */1234')).toEqual({ start: 0, end: -1, total: 1234, unsatisfied: true });
        expect(parseContentRange('bytes */0')).toEqual({ start: 0, end: -1, total: 0, unsatisfied: true });
        expect(parseContentRange(null)).toBeNull();
        expect(parseContentRange('items 0-1/2')).toBeNull();
        expect(parseContentRange('bytes 5-4/10')).toBeNull();
        expect(parseContentRange('bytes 0-10/10')).toBeNull();
        expect(parseContentRange('bytes 0-3/*')).toEqual({ start: 0, end: 3, total: Number.NaN, unsatisfied: false });

        expect(parseRangeHeader(undefined)).toBeNull();
        expect(parseRangeHeader('bytes=10-19')).toEqual({ start: 10, end: 19 });
        expect(parseRangeHeader('bytes=10-')).toEqual({ start: 10, end: null });
        expect(parseRangeHeader('bytes=-8')).toEqual({ start: null, end: 8, suffix: true });
        expect(parseRangeHeader('bytes=0-1,3-4')).toBe('invalid');
        expect(parseRangeHeader('bytes=-')).toBe('invalid');
        expect(parseRangeHeader('bytes=9-3')).toBe('invalid');
        expect(parseRangeHeader('items=1-2')).toBe('invalid');

        expect(parseRangeQuery(undefined)).toBeNull();
        expect(parseRangeQuery('12-34')).toEqual({ start: 12, end: 34 });
        expect(parseRangeQuery('34-12')).toBe('invalid');
        expect(parseRangeQuery('x')).toBe('invalid');

        expect(buildRangeQueryUrl('/a.vgc', 10, 20)).toBe('/a.vgc?r=10-20');
        expect(buildRangeQueryUrl('/a.vgc?x=1#h', 10, 20)).toBe('/a.vgc?x=1&r=10-20#h');
    });

    it('HttpRangeSource：206 校验/Content-Range 不匹配不重试/200 整包回退/416/404/重试/取消/超时/query 模式', async () =>
    {
        const log: RangeRequestLogEntry[] = [];
        const source206 = createHttpRangeSource({
            onRequest: (e) => log.push(e),
            fetchImpl: mockFetch((url, init) =>
            {
                expect(url).toBe('/a.vgc');
                expect((init?.headers as Record<string, string>).Range).toBe('bytes=10-19');

                return new Response(new Uint8Array(10).fill(7), {
                    status: 206,
                    headers: { 'Content-Range': 'bytes 10-19/100', 'Content-Length': '10' },
                });
            }),
        });
        const r = await source206.fetchRange('/a.vgc', 10, 19, { expectedTotal: 100 });

        expect(r.kind).toBe('partial');
        expect(r.bytes.byteLength).toBe(10);
        expect(r.totalBytes).toBe(100);
        expect(r.attempts).toBe(1);
        expect(source206.stats()).toMatchObject({ requests: 1, rangeRequests: 1, bytesFetched: 10, retries: 0, failures: 0 });
        expect(log[0]).toMatchObject({ status: 206, kind: 'partial', bytes: 10, contentRange: 'bytes 10-19/100', mode: 'header' });

        // Content-Range total 与期望不一致 → 不重试
        let calls = 0;
        const badTotal = createHttpRangeSource({
            sleep: async () => {},
            fetchImpl: mockFetch(() =>
            {
                calls++;

                return new Response(new Uint8Array(10), { status: 206, headers: { 'Content-Range': 'bytes 10-19/999' } });
            }),
        });

        await expect(badTotal.fetchRange('/a.vgc', 10, 19, { expectedTotal: 100 })).rejects.toThrow(/Content-Range total=999/);
        expect(calls).toBe(1);

        // 206 但 Content-Range 区间不匹配 / 长度不匹配 / 缺失 → 不重试
        let callsCr = 0;
        const badRange = createHttpRangeSource({
            fetchImpl: mockFetch(() =>
            {
                callsCr++;

                return new Response(new Uint8Array(10), { status: 206, headers: { 'Content-Range': 'bytes 0-9/100' } });
            }),
        });

        await expect(badRange.fetchRange('/a.vgc', 10, 19)).rejects.toThrow(/Content-Range/);
        expect(callsCr).toBe(1);

        let callsLen = 0;
        const badLen = createHttpRangeSource({
            fetchImpl: mockFetch(() =>
            {
                callsLen++;

                return new Response(new Uint8Array(5), { status: 206, headers: { 'Content-Range': 'bytes 10-19/100' } });
            }),
        });

        await expect(badLen.fetchRange('/a.vgc', 10, 19)).rejects.toThrow(/字节数不一致/);
        expect(callsLen).toBe(1);

        const missingCr = createHttpRangeSource({
            fetchImpl: mockFetch(() => new Response(new Uint8Array(10), { status: 206 })),
        });

        await expect(missingCr.fetchRange('/a.vgc', 10, 19)).rejects.toThrow(/Content-Range/);

        // 200 整包回退
        const full = createHttpRangeSource({
            fetchImpl: mockFetch(() => new Response(new Uint8Array(64).fill(1), { status: 200 })),
        });
        const fullRes = await full.fetchRange('/a.vgc', 0, 15);

        expect(fullRes.kind).toBe('full');
        expect(fullRes.bytes.byteLength).toBe(64);
        expect(full.stats()).toMatchObject({ fullResponses: 1, rangeRequests: 0, bytesFetched: 64 });

        // 416 / 404 不重试
        let calls416 = 0;
        const r416 = createHttpRangeSource({
            sleep: async () => {},
            fetchImpl: mockFetch(() =>
            {
                calls416++;

                return new Response('', { status: 416, headers: { 'Content-Range': 'bytes */100' } });
            }),
        });

        await expect(r416.fetchRange('/a.vgc', 200, 300)).rejects.toThrow(/HTTP 416/);
        expect(calls416).toBe(1);

        let calls404 = 0;
        const r404 = createHttpRangeSource({
            sleep: async () => {},
            fetchImpl: mockFetch(() =>
            {
                calls404++;

                return new Response('missing', { status: 404 });
            }),
        });

        await expect(r404.fetchRange('/a.vgc', 0, 15)).rejects.toThrow(/HTTP 404/);
        expect(calls404).toBe(1);

        // 5xx 重试两次后成功；网络异常重试
        let attempt = 0;
        const retries: number[] = [];
        const flaky = createHttpRangeSource({
            maxRetries: 2,
            retryDelayMs: 100,
            sleep: async () => {},
            onRetry: (info) => retries.push(info.attempt),
            fetchImpl: mockFetch(() =>
            {
                attempt++;
                if (attempt === 1) return new Response('err', { status: 503 });
                if (attempt === 2) throw new TypeError('network down');

                return new Response(new Uint8Array(4), { status: 206, headers: { 'Content-Range': 'bytes 0-3/4' } });
            }),
        });
        const flakyRes = await flaky.fetchRange('/a.vgc', 0, 3);

        expect(flakyRes.attempts).toBe(3);
        expect(retries).toEqual([1, 2]);
        expect(flaky.stats()).toMatchObject({ requests: 3, retries: 2, failures: 2, rangeRequests: 1 });

        // 超过重试次数仍失败
        const alwaysFail = createHttpRangeSource({
            maxRetries: 1,
            sleep: async () => {},
            fetchImpl: mockFetch(() => new Response('err', { status: 500 })),
        });

        await expect(alwaysFail.fetchRange('/a.vgc', 0, 3)).rejects.toThrow(/尝试 2\/2/);
        expect(alwaysFail.stats().requests).toBe(2);

        // 预取消 / 外部取消
        const preAbort = new AbortController();
        const abortSource = createHttpRangeSource({ fetchImpl: mockFetch(() => new Response('', { status: 500 })) });

        preAbort.abort();
        await expect(abortSource.fetchRange('/a.vgc', 0, 3, { signal: preAbort.signal })).rejects.toMatchObject({ name: 'AbortError' });

        const external = new AbortController();
        let startedResolve: (() => void) | null = null;
        const startedPromise = new Promise<void>((resolve) => { startedResolve = resolve; });
        const hangSource = createHttpRangeSource({
            fetchImpl: ((_url: unknown, init?: RequestInit) =>
            {
                startedResolve?.();

                return new Promise<Response>((_resolve, reject) =>
                {
                    init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
                });
            }) as unknown as typeof fetch,
        });
        const pending = hangSource.fetchRange('/a.vgc', 0, 3, { signal: external.signal });

        await startedPromise;
        external.abort();
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });

        // 超时 → 重试后抛错
        const timeoutSource = createHttpRangeSource({
            timeoutMs: 5,
            maxRetries: 1,
            sleep: async () => {},
            fetchImpl: ((_url: unknown, init?: RequestInit) =>
            {
                return new Promise<Response>((_resolve, reject) =>
                {
                    init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('timeout'), { name: 'AbortError' })));
                });
            }) as unknown as typeof fetch,
        });

        await expect(timeoutSource.fetchRange('/a.vgc', 0, 3)).rejects.toThrow(/VGC1 Range 请求失败/);

        // query 模式：URL 带 ?r=start-end，不发 Range 头
        const queryLog: RangeRequestLogEntry[] = [];
        const querySource = createHttpRangeSource({
            rangeMode: 'query',
            onRequest: (e) => queryLog.push(e),
            fetchImpl: mockFetch((url, init) =>
            {
                expect(url).toBe('/a.vgc?r=4-7');
                expect((init?.headers as Record<string, string> | undefined)?.Range).toBeUndefined();

                return new Response(new Uint8Array(4), { status: 206, headers: { 'Content-Range': 'bytes 4-7/8' } });
            }),
        });
        const qr = await querySource.fetchRange('/a.vgc', 4, 7);

        expect(qr.kind).toBe('partial');
        expect(queryLog[0]).toMatchObject({ mode: 'query', url: '/a.vgc?r=4-7', status: 206 });

        // 非法区间参数
        await expect(querySource.fetchRange('/a.vgc', -1, 3)).rejects.toThrow(/Range 非法/);
        await expect(querySource.fetchRange('/a.vgc', 5, 3)).rejects.toThrow(/Range 非法/);
    });

    it('引导前缀解析：parseVgcBootstrapHeader / parseVgcStreaming 与整包 parseVgc 等价', () =>
    {
        for (const sourcePath of [cubeVgmPath, small16VgmPath])
        {
            const { buffer } = encodeVgcFromFile(sourcePath);
            const full = parseVgc(toArrayBuffer(buffer));
            const header = parseVgcBootstrapHeader(buffer.subarray(0, 256), buffer.byteLength);

            expect(header).toEqual(full.header);
            const indexEnd = getVgcBootstrapEnd(header);

            expect(indexEnd).toBeGreaterThanOrEqual(256);
            expect(indexEnd).toBeLessThanOrEqual(buffer.byteLength);
            const prefix = buffer.slice(0, indexEnd);
            const streaming = parseVgcStreaming(prefix, buffer.byteLength);

            expect(streaming.header).toEqual(full.header);
            expect(streaming.pageEntries).toEqual(full.pageEntries);
            expect(streaming.sliceEntries).toEqual(full.sliceEntries);
            expect(Array.from(streaming.physOrder)).toEqual(Array.from(full.physOrder));
            expect(Array.from(streaming.pidToPhysRank)).toEqual(Array.from(full.pidToPhysRank));
            expect(Array.from(streaming.codebookBlob)).toEqual(Array.from(full.codebookBlob));
            expect(streaming.parsed.header.totalClusters).toBe(full.parsed.header.totalClusters);
            expect(streaming.parsed.header.totalPages).toBe(full.parsed.header.totalPages);
            expect(streaming.parsed.header.rootPageCount).toBe(full.parsed.header.rootPageCount);
            expect(Array.from(streaming.parsed.clusters.groupId.slice(0, 20))).toEqual(Array.from(full.parsed.clusters.groupId.slice(0, 20)));

            // 前缀不足 → 明确错误
            expect(() => parseVgcStreaming(prefix.subarray(0, indexEnd - 1), buffer.byteLength)).toThrow(/引导前缀过短/);

            // 文件长度不一致 → 明确错误（头部校验）
            expect(() => parseVgcBootstrapHeader(buffer.subarray(0, 256), buffer.byteLength + 1)).toThrow(/文件字节数不匹配/);

            // 头被篡改 → header CRC 错误
            const bad = buffer.slice(0, 256);

            bad[8] ^= 0x01;
            expect(() => parseVgcBootstrapHeader(bad, buffer.byteLength)).toThrow(/文件头 CRC/);
        }
    });

    it('真实 Range 静态服务器：206/Content-Range/首尾 slice/416/HEAD/?r=/200 回退与请求日志', async () =>
    {
        const { buffer } = encodeVgcFromFile(small16VgmPath);
        const full = parseVgc(toArrayBuffer(buffer));
        const { started, url } = await serveBytes(buffer, true);
        const source = createHttpRangeSource({ maxRetries: 0 });

        // HEAD 请求：Accept-Ranges: bytes
        const head = await fetch(url, { method: 'HEAD' });

        expect(head.status).toBe(200);
        expect(head.headers.get('accept-ranges')).toBe('bytes');
        expect(Number(head.headers.get('content-length'))).toBe(buffer.byteLength);

        // 引导头 206
        const headerRes = await source.fetchRange(url, 0, 255);

        expect(headerRes.status).toBe(206);
        expect(headerRes.kind).toBe('partial');
        expect(headerRes.contentRange).toBe(`bytes 0-255/${buffer.byteLength}`);
        expect(headerRes.bytes.byteLength).toBe(256);

        // 首 slice / 尾 slice（边界页）206
        const sliceCount = full.sliceEntries.length;

        expect(sliceCount).toBeGreaterThanOrEqual(1);
        for (const sliceIndex of [0, sliceCount - 1])
        {
            const slice = full.sliceEntries[sliceIndex];
            const res = await source.fetchRange(url, slice.byteOffset, slice.byteOffset + slice.byteLength - 1);

            expect(res.status).toBe(206);
            expect(res.contentRange).toBe(`bytes ${slice.byteOffset}-${slice.byteOffset + slice.byteLength - 1}/${buffer.byteLength}`);
            expect(Array.from(res.bytes)).toEqual(Array.from(buffer.subarray(slice.byteOffset, slice.byteOffset + slice.byteLength)));
        }

        // 尾字节（单字节 Range）
        const last = await source.fetchRange(url, buffer.byteLength - 1, buffer.byteLength - 1);

        expect(last.status).toBe(206);
        expect(last.bytes[0]).toBe(buffer[buffer.byteLength - 1]);

        // 越界 → 416
        await expect(source.fetchRange(url, buffer.byteLength, buffer.byteLength + 10)).rejects.toThrow(/HTTP 416/);

        // 非法 Range 头直接请求 → 416 + Content-Range bytes */total
        const badRangeResp = await fetch(url, { headers: { Range: 'bytes=999999-1000000' } });

        expect(badRangeResp.status).toBe(416);
        expect(badRangeResp.headers.get('content-range')).toBe(`bytes */${buffer.byteLength}`);

        // ?r=start-end 查询模式 → 206
        const slice0 = full.sliceEntries[0];
        const qResp = await fetch(`${url}?r=${slice0.byteOffset}-${slice0.byteOffset + slice0.byteLength - 1}`);

        expect(qResp.status).toBe(206);
        expect(qResp.headers.get('content-range')).toBe(`bytes ${slice0.byteOffset}-${slice0.byteOffset + slice0.byteLength - 1}/${buffer.byteLength}`);
        expect((await qResp.arrayBuffer()).byteLength).toBe(slice0.byteLength);

        // 非法查询 → 416
        const badQuery = await fetch(`${url}?r=5-1`);

        expect(badQuery.status).toBe(416);

        // 服务端请求日志（method/range/status/bytes/contentRange）
        expect(started.requests.length).toBeGreaterThanOrEqual(6);
        expect(started.requests.some((e: any) => e.status === 206 && e.contentRange === `bytes 0-255/${buffer.byteLength}`)).toBe(true);
        expect(started.requests.some((e: any) => e.status === 416 && e.acceptRanges === 'bytes')).toBe(true);
        expect(started.requests.some((e: any) => e.method === 'HEAD' && e.status === 200)).toBe(true);

        // 兼容：未匹配文件/路径穿越/非 GET
        const notFound = await fetch(`${started.url}/missing.vgc`);

        expect(notFound.status).toBe(404);
        const traversal = await fetch(`${started.url}/..%2f..%2fetc%2fpasswd`);

        expect(traversal.status).toBe(404);
        const post = await fetch(url, { method: 'POST' });

        expect(post.status).toBe(404);
    });

    it('produce 虚拟文件中间件：Range 切片 + 200 整包 + 416', async () =>
    {
        const bytes = new Uint8Array(1000);

        for (let i = 0; i < bytes.length; i++) bytes[i] = i & 0xff;
        const entries: any[] = [];
        const handler = createStaticRangeHandler({
            produce: (pathname) =>
            {
                if (pathname === '/virtual-mesh/v.vgc') return { bytes, contentType: 'application/octet-stream' };

                return null;
            },
            onRequest: (e: any) => entries.push(e),
        });
        // 用一个最小 http server 承载 handler 验证真实响应
        const { createServer } = await import('node:http');
        const server = createServer((req, res) => { handler(req, res, () => { res.statusCode = 404; res.end(); }); });

        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
        const port = (server.address() as any).port;
        servers.push({ close: () => new Promise<void>((resolve) => server.close(() => resolve())) });
        const url = `http://127.0.0.1:${port}/virtual-mesh/v.vgc`;

        const resp = await fetch(url, { headers: { Range: 'bytes=10-19' } });

        expect(resp.status).toBe(206);
        expect(resp.headers.get('content-range')).toBe('bytes 10-19/1000');
        expect(Array.from(new Uint8Array(await resp.arrayBuffer()))).toEqual(Array.from(bytes.subarray(10, 20)));

        const fullResp = await fetch(url);

        expect(fullResp.status).toBe(200);
        expect((await fullResp.arrayBuffer()).byteLength).toBe(1000);

        const bad = await fetch(url, { headers: { Range: 'bytes=abc' } });

        expect(bad.status).toBe(416);
        expect(entries.length).toBe(3);
    });

    it('probe/bootstap 端到端（真实服务器）：VGC 前缀 / 非 VGC 回退 / Range 不支持整包回退', async () =>
    {
        const { buffer } = encodeVgcFromFile(small16VgmPath);
        const { url } = await serveBytes(buffer, true);
        const source = createHttpRangeSource();
        const probe = await probeVgcHeader(source, url);

        expect(probe.isVgc).toBe(true);
        expect(probe.rangeUnsupported).toBe(false);
        expect(probe.fileBytes).toBe(buffer.byteLength);
        expect(probe.header?.totalPages).toBeGreaterThan(0);

        const boot = await bootstrapVgcStreaming(source, url);

        expect(boot.kind).toBe('vgc-prefix');
        if (boot.kind === 'vgc-prefix')
        {
            const full = parseVgc(toArrayBuffer(buffer));

            expect(boot.bootstrapRangeRequests).toBe(2);
            expect(boot.prefixBytes).toBe(getVgcBootstrapEnd(full.header));
            expect(boot.integrity).toMatchObject({
                format: 'VGC1',
                pages: full.header.totalPages,
                slices: full.header.sliceCount,
                headerCrc32: full.header.headerCrc32,
            });
            expect(boot.vgc.pageEntries.length).toBe(full.pageEntries.length);
            expect(boot.rootDataBytes.byteLength).toBe(full.header.rootDataBytes);
            expect(Array.from(boot.rootDataBytes)).toEqual(Array.from(buffer.subarray(full.header.rootDataOffset, full.header.rootDataOffset + full.header.rootDataBytes)));
        }

        // 非 VGC 资产（.vgm）→ fallback asset-not-vgc，且不消耗多余请求
        const vgmBytes = readFileBytes(small16VgmPath);
        const vgmServed = await serveBytes(vgmBytes, true);
        const vgmProbe = await probeVgcHeader(createHttpRangeSource(), vgmServed.url);

        expect(vgmProbe.isVgc).toBe(false);
        const vgmBoot = await bootstrapVgcStreaming(createHttpRangeSource(), vgmServed.url);

        expect(vgmBoot).toEqual({ kind: 'fallback', reason: 'asset-not-vgc', magic: expect.any(Number), fullBody: undefined });

        // 服务端不支持 Range（200 整包）→ fallback range-unsupported + fullBody 可直接静态解码
        const noRange = await serveBytes(buffer, false);
        const noRangeBoot = await bootstrapVgcStreaming(createHttpRangeSource(), noRange.url);

        expect(noRangeBoot.kind).toBe('fallback');
        if (noRangeBoot.kind === 'fallback')
        {
            expect(noRangeBoot.reason).toBe('range-unsupported');
            expect(noRangeBoot.fullBody?.byteLength).toBe(buffer.byteLength);
            expect(Array.from(noRangeBoot.fullBody!)).toEqual(Array.from(buffer));
        }

        // 404 → 抛带 HTTP 状态错误
        await expect(bootstrapVgcStreaming(createHttpRangeSource(), `${url}.missing`)).rejects.toThrow(/HTTP 404/);
    });

    it('Range 分片边界：pagesPerSlice=1/3/4 的 slice 字节段独立取回与解析', async () =>
    {
        for (const pagesPerSlice of [1, 3, 4])
        {
            const { buffer } = encodeVgcFromFile(small16VgmPath, pagesPerSlice);
            const full = parseVgc(toArrayBuffer(buffer));
            const { url } = await serveBytes(buffer, true);
            const source = createHttpRangeSource();

            expect(full.sliceEntries.length).toBe(Math.ceil((full.header.totalPages - full.header.rootPageCount) / pagesPerSlice));
            for (let s = 0; s < full.sliceEntries.length; s++)
            {
                const slice = full.sliceEntries[s];
                const res = await source.fetchRange(url, slice.byteOffset, slice.byteOffset + slice.byteLength - 1);

                expect(res.kind).toBe('partial');
                expect(res.bytes.byteLength).toBe(slice.byteLength);
                expect(Array.from(res.bytes.subarray(0, 4))).toEqual(Array.from(new TextEncoder().encode('VSL1')));
            }
        }
    });
});
