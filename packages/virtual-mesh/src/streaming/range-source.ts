/**
 * #1059 流式加载传输层：HTTP Range 206 拉取、Content-Range 校验、重试/超时/取消与统计。
 *
 * 契约（docs/virtual-mesh-codec.md §4.2）：
 * - 请求 `Range: bytes=start-end`（或确定性 `?r=start-end` 查询参数模式），期望
 *   `206 Partial Content` + 合法 `Content-Range: bytes start-end/total`；
 * - 服务端不支持 Range 而返回 `200` 整包时标记 `kind='full'`，由调用方降级为整包静态加载；
 * - 网络错误 / 408 / 429 / 5xx 指数退避重试；404 / 416 / Content-Range 不一致不重试；
 * - 全部失败抛带 `VGC1 Range` 前缀的 `Error`，不静默返回坏数据。
 *
 * 本文件为纯逻辑（fetch 可注入），浏览器运行时与 Node 单测/集成测试共用同一实现。
 */
import {
    VGC1_HEADER_BYTES,
    VGC1_MAGIC,
    getVgcBootstrapEnd,
    parseVgcBootstrapHeader,
    parseVgcStreaming,
    type VgcHeader,
    type VgcParsed,
} from '../format/vgc-format';

/** 单次 Range 请求的结果类型：`partial` = 206 分片；`full` = 200 整包（服务端忽略 Range）。 */
export type RangeResponseKind = 'partial' | 'full';

/** Range 请求日志（可重复 demo 验收：方法/状态/Range/字节/耗时/回退）。 */
export interface RangeRequestLogEntry
{
    readonly url: string;
    readonly rangeStart: number;
    readonly rangeEnd: number;
    readonly mode: 'header' | 'query';
    readonly attempt: number;
    /** HTTP 状态（网络错误/超时为 0） */
    readonly status: number;
    /** 本次尝试收到的字节数（失败为 0） */
    readonly bytes: number;
    readonly durationMs: number;
    readonly contentRange: string | null;
    readonly kind: RangeResponseKind | 'error';
    readonly error?: string;
}

export interface HttpRangeSourceStats
{
    /** HTTP 尝试总次数（含失败与重试） */
    readonly requests: number;
    /** 成功 206 分片响应数 */
    readonly rangeRequests: number;
    /** 200 整包响应数（Range 不支持/回退） */
    readonly fullResponses: number;
    /** 第 2 次及以后的重试尝试数 */
    readonly retries: number;
    /** 抛错的尝试数 */
    readonly failures: number;
    /** 成功收到的字节总数（含 200 整包） */
    readonly bytesFetched: number;
    /** 请求总耗时（ms） */
    readonly totalDurationMs: number;
}

export interface HttpRangeSourceOptions
{
    /** 注入 fetch（默认 globalThis.fetch；Node 单测/集成用） */
    readonly fetchImpl?: typeof fetch;
    /** 最大重试次数（默认 2，即最多 3 次尝试） */
    readonly maxRetries?: number;
    /** 首次重试延迟 ms（默认 100；指数退避） */
    readonly retryDelayMs?: number;
    /** 退避倍率（默认 2） */
    readonly retryBackoff?: number;
    /** 可注入 sleep（测试用 0 延迟） */
    readonly sleep?: (ms: number) => Promise<void>;
    /** Range 传递方式：`header`（默认，Range 头）或 `query`（?r=start-end） */
    readonly rangeMode?: 'header' | 'query';
    /** 单次请求超时 ms（0 = 不启用，默认 0） */
    readonly timeoutMs?: number;
    /** 每次尝试回调（demo 请求日志 / 测试断言） */
    readonly onRequest?: (entry: RangeRequestLogEntry) => void;
    /** 重试回调 */
    readonly onRetry?: (info: { url: string; rangeStart: number; rangeEnd: number; attempt: number; error: string; delayMs: number }) => void;
}

export interface RangeResponse
{
    readonly bytes: Uint8Array;
    readonly status: number;
    readonly kind: RangeResponseKind;
    readonly contentRange: string | null;
    readonly totalBytes: number | null;
    readonly attempts: number;
    readonly durationMs: number;
}

export interface FetchRangeOptions
{
    /** 期望的文件总字节数（206 时校验 Content-Range 的 total） */
    readonly expectedTotal?: number;
    readonly signal?: AbortSignal;
}

export interface HttpRangeSource
{
    readonly fetchRange: (url: string, start: number, endInclusive: number, options?: FetchRangeOptions) => Promise<RangeResponse>;
    readonly stats: () => HttpRangeSourceStats;
    readonly log: () => readonly RangeRequestLogEntry[];
    readonly clearLog: () => void;
}

/** 解析 `Content-Range: bytes start-end/total` 或 `bytes * /total`。 */
export function parseContentRange(value: string | null): { start: number; end: number; total: number; unsatisfied: boolean } | null
{
    if (!value) return null;
    const text = value.trim();
    const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(text);

    if (match)
    {
        const start = Number(match[1]);
        const end = Number(match[2]);
        const total = match[3] === '*' ? Number.NaN : Number(match[3]);

        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) return null;
        if (match[3] !== '*' && (!Number.isSafeInteger(total) || total < 0 || end >= total)) return null;

        return { start, end, total, unsatisfied: false };
    }
    const unsat = /^bytes\s+\*\/(\d+)$/i.exec(text);

    if (unsat)
    {
        const total = Number(unsat[1]);

        if (!Number.isSafeInteger(total) || total < 0) return null;

        return { start: 0, end: -1, total, unsatisfied: true };
    }

    return null;
}

/** 确定性 Range URL：`?r=start-end`（保留已有 query/hash）。 */
export function buildRangeQueryUrl(url: string, start: number, endInclusive: number): string
{
    const hashIndex = url.indexOf('#');
    const base = hashIndex >= 0 ? url.slice(0, hashIndex) : url;
    const hash = hashIndex >= 0 ? url.slice(hashIndex) : '';
    const sep = base.includes('?') ? '&' : '?';

    return `${base}${sep}r=${start}-${endInclusive}${hash}`;
}

function isAbortError(err: unknown): boolean
{
    return err instanceof Error && (err.name === 'AbortError');
}

function makeAbortError(message = '已取消'): Error
{
    const err = new Error(message);

    err.name = 'AbortError';

    return err;
}

function defaultSleep(ms: number): Promise<void>
{
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableStatus(status: number): boolean
{
    return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function isRetryableError(error: Error): boolean
{
    if (isAbortError(error)) return false;
    const message = error.message;

    if (/HTTP (400|401|403|404|405|410|416)\b/.test(message)) return false;
    if (/Content-Range|字节数|超出文件|VGC1/.test(message)) return false;

    return true;
}

/** 创建 Range 传输源（闭包状态，无模块级副作用）。 */
export function createHttpRangeSource(options: HttpRangeSourceOptions = {}): HttpRangeSource
{
    const fetchImpl = options.fetchImpl ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
    const maxRetries = Math.max(0, options.maxRetries ?? 2);
    const retryDelayMs = Math.max(0, options.retryDelayMs ?? 100);
    const retryBackoff = options.retryBackoff ?? 2;
    const sleep = options.sleep ?? defaultSleep;
    const rangeMode = options.rangeMode ?? 'header';
    const timeoutMs = Math.max(0, options.timeoutMs ?? 0);

    let requests = 0;
    let rangeRequests = 0;
    let fullResponses = 0;
    let retries = 0;
    let failures = 0;
    let bytesFetched = 0;
    let totalDurationMs = 0;
    const entries: RangeRequestLogEntry[] = [];

    const record = (entry: RangeRequestLogEntry): void =>
    {
        entries.push(entry);
        if (options.onRequest) options.onRequest(entry);
    };

    async function fetchOnce(url: string, start: number, endInclusive: number, attempt: number, signal?: AbortSignal): Promise<{
        status: number;
        bytes: Uint8Array;
        contentRange: string | null;
        kind: RangeResponseKind;
        totalBytes: number | null;
        durationMs: number;
    }>
    {
        const mode = rangeMode;
        const requestUrl = mode === 'query' ? buildRangeQueryUrl(url, start, endInclusive) : url;
        const headers: Record<string, string> = {};

        if (mode === 'header') headers.Range = `bytes=${start}-${endInclusive}`;
        let controller: AbortController | null = null;
        let timer: ReturnType<typeof setTimeout> | null = null;
        let onExternalAbort: (() => void) | null = null;

        if (timeoutMs > 0 || signal)
        {
            controller = new AbortController();
            if (signal)
            {
                if (signal.aborted) throw makeAbortError();
                onExternalAbort = () => controller!.abort();
                signal.addEventListener('abort', onExternalAbort, { once: true });
            }
            if (timeoutMs > 0)
            {
                timer = setTimeout(() => controller!.abort(), timeoutMs);
            }
        }
        const t0 = performance.now();
        let response: Response | null = null;
        let bytes: Uint8Array = new Uint8Array(0);
        let contentRange: string | null = null;
        let status = 0;
        let kind: RangeResponseKind | 'error' = 'error';
        let totalBytes: number | null = null;
        let errorMessage: string | undefined;
        let durationMs = 0;

        try
        {
            response = await fetchImpl(requestUrl, {
                method: 'GET',
                headers,
                signal: controller ? controller.signal : signal,
            });
            status = response.status;
            if (status === 206)
            {
                contentRange = response.headers.get('content-range');
                const parsed = parseContentRange(contentRange);

                if (!parsed || parsed.unsatisfied)
                {
                    throw new Error(`HTTP 206 Content-Range 非法：${contentRange ?? '(缺失)'}`);
                }
                if (parsed.start !== start || parsed.end !== endInclusive)
                {
                    throw new Error(`HTTP 206 Content-Range 与请求不一致：请求 ${start}-${endInclusive}，响应 ${parsed.start}-${parsed.end}`);
                }
                totalBytes = parsed.total;
                const buffer = await response.arrayBuffer();

                bytes = new Uint8Array(buffer);
                if (bytes.byteLength !== endInclusive - start + 1)
                {
                    throw new Error(`HTTP 206 字节数不一致：期望 ${endInclusive - start + 1}，实际 ${bytes.byteLength}`);
                }
                kind = 'partial';
            }
            else if (status === 200)
            {
                const buffer = await response.arrayBuffer();

                bytes = new Uint8Array(buffer);
                kind = 'full';
                contentRange = response.headers.get('content-range');
                totalBytes = bytes.byteLength;
            }
            else if (status === 416)
            {
                contentRange = response.headers.get('content-range');
                const parsed = parseContentRange(contentRange);

                throw new Error(`HTTP 416 Range Not Satisfiable（请求 ${start}-${endInclusive}${parsed ? `，total=${parsed.total}` : ''}）`);
            }
            else
            {
                throw new Error(`HTTP ${status}`);
            }
        }
        catch (err)
        {
            const message = err instanceof Error ? err.message : String(err);

            errorMessage = isAbortError(err) && controller && !controller.signal.aborted ? '已取消' : message;
            if (isAbortError(err) && signal?.aborted) throw makeAbortError();
            if (errorMessage.startsWith('HTTP 206') || errorMessage.startsWith('HTTP 416'))
            {
                // 响应头/长度不一致属于确定性问题：包装为不可重试错误并记录
                const error = new Error(errorMessage);

                (error as { nonRetryable?: boolean }).nonRetryable = true;
                throw error;
            }
            if (errorMessage.startsWith('HTTP '))
            {
                const error = new Error(errorMessage);

                (error as { nonRetryable?: boolean }).nonRetryable = !isRetryableStatus(status);
                throw error;
            }
            // 网络异常 / 超时 / 读取 body 失败：可重试
            throw new Error(`网络错误：${message}`);
        }
        finally
        {
            if (timer) clearTimeout(timer);
            if (signal && onExternalAbort) signal.removeEventListener('abort', onExternalAbort);
            durationMs = performance.now() - t0;

            if (response && errorMessage === undefined)
            {
                record({
                    url: requestUrl,
                    rangeStart: start,
                    rangeEnd: endInclusive,
                    mode,
                    attempt,
                    status,
                    bytes: bytes.byteLength,
                    durationMs,
                    contentRange,
                    kind,
                });
            }
            else
            {
                record({
                    url: requestUrl,
                    rangeStart: start,
                    rangeEnd: endInclusive,
                    mode,
                    attempt,
                    status,
                    bytes: bytes.byteLength,
                    durationMs,
                    contentRange,
                    kind: 'error',
                    error: errorMessage ?? '未知错误',
                });
            }
            totalDurationMs += durationMs;
        }

        return {
            status,
            bytes,
            contentRange,
            kind: kind === 'full' ? 'full' : 'partial',
            totalBytes,
            durationMs,
        };
    }

    async function fetchRange(url: string, start: number, endInclusive: number, fetchOptions: FetchRangeOptions = {}): Promise<RangeResponse>
    {
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(endInclusive) || start < 0 || endInclusive < start)
        {
            throw new Error(`VGC1 Range 非法：[${start}, ${endInclusive}]`);
        }
        const t0 = performance.now();
        let lastError: Error | null = null;

        for (let attempt = 1; attempt <= maxRetries + 1; attempt++)
        {
            if (fetchOptions.signal?.aborted) throw makeAbortError();
            if (attempt > 1) retries++;
            requests++;
            try
            {
                const result = await fetchOnce(url, start, endInclusive, attempt, fetchOptions.signal);

                if (result.kind === 'partial')
                {
                    if (fetchOptions.expectedTotal !== undefined && result.totalBytes !== null && result.totalBytes !== fetchOptions.expectedTotal)
                    {
                        throw new Error(`HTTP 206 Content-Range total=${result.totalBytes} 与期望文件长度 ${fetchOptions.expectedTotal} 不一致`);
                    }
                    rangeRequests++;
                    bytesFetched += result.bytes.byteLength;

                    return {
                        bytes: result.bytes,
                        status: result.status,
                        kind: 'partial',
                        contentRange: result.contentRange,
                        totalBytes: result.totalBytes,
                        attempts: attempt,
                        durationMs: performance.now() - t0,
                    };
                }
                // 200 整包：不重试，交由上层降级
                fullResponses++;
                bytesFetched += result.bytes.byteLength;

                return {
                    bytes: result.bytes,
                    status: result.status,
                    kind: 'full',
                    contentRange: result.contentRange,
                    totalBytes: result.totalBytes,
                    attempts: attempt,
                    durationMs: performance.now() - t0,
                };
            }
            catch (err)
            {
                const error = err instanceof Error ? err : new Error(String(err));

                failures++;
                lastError = error;
                if (isAbortError(error) || fetchOptions.signal?.aborted)
                {
                    throw makeAbortError();
                }
                const nonRetryable = (error as { nonRetryable?: boolean }).nonRetryable ?? !isRetryableError(error);

                if (nonRetryable || attempt > maxRetries)
                {
                    throw new Error(`VGC1 Range 请求失败：${url} [${start}-${endInclusive}] 尝试 ${attempt}/${maxRetries + 1}：${error.message}`);
                }
                const delayMs = retryDelayMs * Math.pow(retryBackoff, attempt - 1);

                options.onRetry?.({ url, rangeStart: start, rangeEnd: endInclusive, attempt, error: error.message, delayMs });
                if (delayMs > 0) await sleep(delayMs);
            }
        }
        throw new Error(`VGC1 Range 请求失败：${url} [${start}-${endInclusive}]：${lastError?.message ?? '未知错误'}`);
    }

    return {
        fetchRange,
        stats: () => ({ requests, rangeRequests, fullResponses, retries, failures, bytesFetched, totalDurationMs }),
        log: () => entries,
        clearLog: () =>
        {
            entries.length = 0;
        },
    };
}

export interface VgcProbeResult
{
    readonly isVgc: boolean;
    readonly magic: number;
    readonly headerBytes: Uint8Array;
    readonly header?: VgcHeader;
    readonly fileBytes?: number;
    readonly indexEnd?: number;
    /** 服务端返回 200 整包时的完整字节（引导探测已一次取回） */
    readonly fullBody?: Uint8Array;
    readonly rangeUnsupported: boolean;
}

/** 探测资产头：先取 Header（Range 0-255）；若服务端忽略 Range 返回 200 则保留整包供降级。 */
export async function probeVgcHeader(source: HttpRangeSource, url: string, options: { signal?: AbortSignal } = {}): Promise<VgcProbeResult>
{
    const response = await source.fetchRange(url, 0, VGC1_HEADER_BYTES - 1, { signal: options.signal });

    if (response.kind === 'full')
    {
        const bytes = response.bytes;
        const magic = bytes.byteLength >= 4 ? new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true) : 0;
        const isVgc = magic === VGC1_MAGIC;

        if (!isVgc)
        {
            return { isVgc: false, magic, headerBytes: bytes, fullBody: bytes, rangeUnsupported: true };
        }
        if (bytes.byteLength < VGC1_HEADER_BYTES)
        {
            throw new Error(`VGC1 文件过短：${bytes.byteLength} B`);
        }
        const header = parseVgcBootstrapHeader(bytes, bytes.byteLength);

        return {
            isVgc: true,
            magic,
            headerBytes: bytes.subarray(0, VGC1_HEADER_BYTES),
            header,
            fileBytes: bytes.byteLength,
            indexEnd: getVgcBootstrapEnd(header),
            fullBody: bytes,
            rangeUnsupported: true,
        };
    }
    const bytes = response.bytes;
    const magic = bytes.byteLength >= 4 ? new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true) : 0;

    if (magic !== VGC1_MAGIC)
    {
        return { isVgc: false, magic, headerBytes: bytes, rangeUnsupported: false };
    }
    if (response.totalBytes === null || response.totalBytes < VGC1_HEADER_BYTES)
    {
        throw new Error(`VGC1 Content-Range 缺少合法总长度：${response.contentRange ?? '(null)'}`);
    }
    const fileBytes = response.totalBytes;
    const header = parseVgcBootstrapHeader(bytes, fileBytes);

    return {
        isVgc: true,
        magic,
        headerBytes: bytes,
        header,
        fileBytes,
        indexEnd: getVgcBootstrapEnd(header),
        rangeUnsupported: false,
    };
}

export type VgcBootstrapResult =
    | {
        readonly kind: 'vgc-prefix';
        readonly vgc: VgcParsed;
        readonly header: VgcHeader;
        readonly fileBytes: number;
        readonly prefixBytes: number;
        readonly headerBytes: number;
        /** RootData 段原始字节（根页 VMZ8 blob 连续拼接；位于引导前缀内，用于根页解码） */
        readonly rootDataBytes: Uint8Array;
        readonly bootstrapRangeRequests: number;
        readonly bootstrapMs: number;
        /** 引导阶段已校验的 CRC/完整性摘要（索引全部 CRC + 头） */
        readonly integrity: {
            readonly format: 'VGC1';
            readonly version: `${number}.${number}`;
            readonly headerCrc32: number;
            readonly metadataCodec: number;
            readonly pageRecordFormat: number;
            readonly pages: number;
            readonly slices: number;
        };
    }
    | {
        readonly kind: 'fallback';
        readonly reason: 'asset-not-vgc' | 'range-unsupported';
        readonly magic?: number;
        readonly fileBytes?: number;
        /** 200 整包回退时已取回的完整字节（调用方可直接静态解码，避免二次请求） */
        readonly fullBody?: Uint8Array;
    };

/**
 * 引导 VGC1 流式资产：
 * 1. Range 0-255 取 Header（校验 CRC/版本/flags/总长度）；
 * 2. Range 256..indexEnd-1 取连续引导前缀（码本+元数据+目录+RootData）并校验全部索引 CRC；
 * 3. 返回解析结果；非 VGC1 或服务端不支持 Range 时返回 `kind='fallback'` 由运行时静态回退。
 */
export async function bootstrapVgcStreaming(
    source: HttpRangeSource,
    url: string,
    options: { signal?: AbortSignal; onProgress?: (stage: string) => void } = {},
): Promise<VgcBootstrapResult>
{
    const t0 = performance.now();
    let rangeCount = 0;

    options.onProgress?.('probe');
    const probe = await probeVgcHeader(source, url, { signal: options.signal });

    rangeCount += 1;
    if (!probe.isVgc)
    {
        return { kind: 'fallback', reason: 'asset-not-vgc', magic: probe.magic, fullBody: probe.fullBody };
    }
    if (probe.rangeUnsupported)
    {
        return {
            kind: 'fallback',
            reason: 'range-unsupported',
            magic: probe.magic,
            fileBytes: probe.fileBytes,
            fullBody: probe.fullBody,
        };
    }
    const header = probe.header!;
    const fileBytes = probe.fileBytes!;
    const indexEnd = probe.indexEnd!;

    if (indexEnd <= VGC1_HEADER_BYTES)
    {
        throw new Error(`VGC1 引导前缀长度非法：indexEnd=${indexEnd}`);
    }
    options.onProgress?.('bootstrap');
    let prefix: Uint8Array;

    if (indexEnd === VGC1_HEADER_BYTES)
    {
        prefix = probe.headerBytes.slice();
    }
    else
    {
        const rest = await source.fetchRange(url, VGC1_HEADER_BYTES, indexEnd - 1, {
            expectedTotal: fileBytes,
            signal: options.signal,
        });

        rangeCount += 1;
        if (rest.kind === 'full')
        {
            // 第一次 206 而第二次 200：服务端不支持稳定 Range → 降级整包
            return {
                kind: 'fallback',
                reason: 'range-unsupported',
                magic: probe.magic,
                fileBytes: rest.bytes.byteLength,
                fullBody: rest.bytes,
            };
        }
        prefix = new Uint8Array(indexEnd);
        prefix.set(probe.headerBytes.subarray(0, VGC1_HEADER_BYTES), 0);
        prefix.set(rest.bytes, VGC1_HEADER_BYTES);
    }

    const vgc = parseVgcStreaming(prefix, fileBytes);

    options.onProgress?.('bootstrap-done');

    return {
        kind: 'vgc-prefix',
        vgc,
        header,
        fileBytes,
        prefixBytes: prefix.byteLength,
        headerBytes: VGC1_HEADER_BYTES,
        rootDataBytes: prefix.subarray(header.rootDataOffset, header.rootDataOffset + header.rootDataBytes),
        bootstrapRangeRequests: rangeCount,
        bootstrapMs: performance.now() - t0,
        integrity: {
            format: 'VGC1',
            version: `${header.majorVersion}.${header.minorVersion}`,
            headerCrc32: header.headerCrc32,
            metadataCodec: header.metadataCodec,
            pageRecordFormat: header.pageRecordFormat,
            pages: header.totalPages,
            slices: header.sliceCount,
        },
    };
}
