/**
 * 静态 HTTP Range 206 服务器（#1059 可重复 demo / 验收脚本；feng3d 原创 MIT）。
 *
 * 既可作为独立静态服务器运行，也导出 `createStaticRangeHandler` 供 Vite dev/preview 中间件复用：
 * - `GET/HEAD` 支持单段 `Range: bytes=start-end` / `bytes=start-` / `bytes=-suffix` → `206 Partial Content`
 *   + `Content-Range` + `Accept-Ranges: bytes` + `Content-Length`；
 * - 也支持确定性查询参数 `?r=start-end`（契约 docs/virtual-mesh-codec.md §4.2 的确定性 URL）；
 * - 越界/多段/非法 Range → `416 Range Not Satisfiable`（`Content-Range: bytes * /total`）；
 * - `--range=off`（或 `enableRange: false`）模拟**不支持 Range 的静态服务器**：忽略 Range/查询参数，
 *   始终 `200` 返回整包（用于验证客户端整包降级/静态回退路径）；
 * - 请求日志可输出 JSONL（method/path/range/status/bytes/Content-Range），供 demo 统计请求数/字节。
 *
 * 用法：
 *   node tools/vgm-offline/range-server.mjs --root packages/feng3d/examples/resources --port 8087
 *   node tools/vgm-offline/range-server.mjs --root <dir> --port 8087 --range=off --log tmp/range.log
 */
import { createReadStream, existsSync, openSync, readSync, closeSync, statSync, mkdirSync, appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const MIME_BY_EXT = new Map([
    ['.json', 'application/json; charset=utf-8'],
    ['.js', 'text/javascript; charset=utf-8'],
    ['.mjs', 'text/javascript; charset=utf-8'],
    ['.html', 'text/html; charset=utf-8'],
    ['.txt', 'text/plain; charset=utf-8'],
    ['.md', 'text/markdown; charset=utf-8'],
    ['.png', 'image/png'],
    ['.jpg', 'image/jpeg'],
    ['.jpeg', 'image/jpeg'],
    ['.svg', 'image/svg+xml'],
    ['.wgsl', 'text/plain; charset=utf-8'],
    ['.glsl', 'text/plain; charset=utf-8'],
]);

/** 解析单段 Range 头；返回 null（无 Range）、{ start, end }（闭区间）或 'invalid'。 */
export function parseRangeHeader(value)
{
    if (value === undefined || value === null || value === '') return null;
    const text = String(value).trim();
    if (!text.toLowerCase().startsWith('bytes=')) return 'invalid';
    const spec = text.slice(6).trim();
    if (spec.includes(',')) return 'invalid';
    const match = /^(\d*)-(\d*)$/.exec(spec);
    if (!match) return 'invalid';
    const startText = match[1];
    const endText = match[2];
    if (startText === '' && endText === '') return 'invalid';
    if (startText === '')
    {
        const suffix = Number(endText);
        if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'invalid';
        return { start: null, end: suffix, suffix: true };
    }
    const start = Number(startText);
    if (!Number.isSafeInteger(start) || start < 0) return 'invalid';
    if (endText === '') return { start, end: null };
    const end = Number(endText);
    if (!Number.isSafeInteger(end) || end < start) return 'invalid';
    return { start, end };
}

/** 解析 `?r=start-end` 查询参数；返回 { start, end } | 'invalid' | null。 */
export function parseRangeQuery(value)
{
    if (value === undefined || value === null || value === '') return null;
    const match = /^(\d+)-(\d+)$/.exec(String(value).trim());
    if (!match) return 'invalid';
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return 'invalid';
    return { start, end };
}

function normalizeRange(parsed, total)
{
    if (!parsed || parsed === 'invalid') return null;
    if (parsed.suffix === true)
    {
        const suffix = parsed.end;
        if (suffix <= 0 || total === 0) return null;
        const start = Math.max(0, total - suffix);
        return { start, end: total - 1 };
    }
    const start = parsed.start;
    const end = parsed.end === null ? total - 1 : Math.min(parsed.end, total - 1);
    if (start < 0 || start >= total || end < start) return null;
    return { start, end };
}

function contentTypeFor(pathname)
{
    return MIME_BY_EXT.get(extname(pathname).toLowerCase()) ?? 'application/octet-stream';
}

function safePathnameFromUrl(url)
{
    const raw = String(url ?? '/');
    const pathname = raw.split('?')[0].split('#')[0];
    let decoded;
    try
    {
        decoded = decodeURIComponent(pathname);
    }
    catch
    {
        return null;
    }
    if (decoded.includes('\0')) return null;
    return decoded;
}

/**
 * 创建 connect/Node 风格静态 Range 处理器（middleware）。
 *
 * @param {{
 *   root?: string;
 *   enableRange?: boolean;
 *   queryRange?: boolean;
 *   resolveFile?: (pathname: string) => string | null;
 *   produce?: (pathname: string) => { bytes: Uint8Array; contentType?: string } | null;
 *   onRequest?: (entry: object) => void;
 * }} options
 * @returns {(req: any, res: any, next?: () => void) => boolean}
 */
export function createStaticRangeHandler(options = {})
{
    const enableRange = options.enableRange !== false;
    const queryRangeEnabled = enableRange && options.queryRange !== false;
    const root = options.root ? resolve(options.root) : null;
    const resolveFile = options.resolveFile ?? ((pathname) =>
    {
        if (!root) return null;
        const rel = pathname.replace(/^\/+/, '').replace(/\//g, sep);
        const full = resolve(root, rel);
        if (full !== root && !full.startsWith(root + sep)) return null;
        return full;
    });

    return (req, res, next) =>
    {
        const method = (req.method ?? 'GET').toUpperCase();
        if (method !== 'GET' && method !== 'HEAD')
        {
            if (next) next();
            return false;
        }
        const pathname = safePathnameFromUrl(req.url);

        if (pathname === null)
        {
            if (next) next();
            return false;
        }
        const urlObj = new URL(req.url ?? '/', 'http://localhost');
        let produced = null;

        if (options.produce)
        {
            try
            {
                produced = options.produce(pathname);
            }
            catch (err)
            {
                res.statusCode = 500;
                res.setHeader('Content-Type', 'text/plain; charset=utf-8');
                res.end(`produce error: ${err instanceof Error ? err.message : String(err)}`);
                options.onRequest?.({
                    method,
                    path: pathname,
                    query: urlObj.search,
                    rangeHeader: req.headers.range ?? null,
                    status: 500,
                    bytes: 0,
                    contentRange: null,
                    acceptRanges: enableRange ? 'bytes' : 'none',
                });
                return true;
            }
        }
        let filePath = null;
        let total = 0;
        let contentType = contentTypeFor(pathname);
        let buffer = null;

        if (produced)
        {
            buffer = produced.bytes instanceof Uint8Array ? produced.bytes : new Uint8Array(produced.bytes);
            total = buffer.byteLength;
            if (produced.contentType) contentType = produced.contentType;
        }
        else
        {
            filePath = resolveFile(pathname);
            if (!filePath || !existsSync(filePath)) 
            {
                if (next) next();
                return false;
            }
            let stat;
            try
            {
                stat = statSync(filePath);
            }
            catch
            {
                if (next) next();
                return false;
            }
            if (!stat.isFile())
            {
                if (next) next();
                return false;
            }
            total = stat.size;
        }

        const t0 = performance.now();
        const logEntry = (status, bytes, contentRange) =>
        {
            const entry = {
                method,
                path: pathname,
                query: urlObj.search || '',
                rangeHeader: req.headers.range ?? null,
                status,
                bytes,
                contentRange: contentRange ?? null,
                acceptRanges: enableRange ? 'bytes' : 'none',
                durationMs: Number((performance.now() - t0).toFixed(3)),
            };
            options.onRequest?.(entry);
        };

        const headerRangeRaw = req.headers.range;
        const queryRangeRaw = urlObj.searchParams.get('r');
        let parsedRange = null;
        let source = null;

        if (enableRange)
        {
            if (queryRangeEnabled && queryRangeRaw !== null)
            {
                parsedRange = parseRangeQuery(queryRangeRaw);
                source = 'query';
            }
            else if (headerRangeRaw !== undefined)
            {
                parsedRange = parseRangeHeader(headerRangeRaw);
                source = 'header';
            }
        }
        const wantsRange = enableRange && source !== null && parsedRange !== null;
        let status = 200;
        let contentRange = null;
        let range = null;

        if (wantsRange)
        {
            if (parsedRange === 'invalid')
            {
                status = 416;
            }
            else
            {
                range = normalizeRange(parsedRange, total);
                if (!range) status = 416;
                else status = 206;
            }
        }
        const baseHeaders = {
            'Content-Type': contentType,
            'Accept-Ranges': enableRange ? 'bytes' : 'none',
            'Cache-Control': 'no-store',
        };

        if (status === 416)
        {
            res.writeHead(416, {
                ...baseHeaders,
                'Content-Range': `bytes */${total}`,
                'Content-Length': '0',
            });
            res.end();
            logEntry(416, 0, `bytes */${total}`);
            return true;
        }
        if (status === 206 && range)
        {
            const length = range.end - range.start + 1;
            contentRange = `bytes ${range.start}-${range.end}/${total}`;
            res.writeHead(206, {
                ...baseHeaders,
                'Content-Range': contentRange,
                'Content-Length': String(length),
            });
            if (method === 'HEAD')
            {
                res.end();
                logEntry(206, 0, contentRange);
                return true;
            }
            if (buffer)
            {
                res.end(Buffer.from(buffer.buffer, buffer.byteOffset + range.start, length));
            }
            else
            {
                const fd = openSync(filePath, 'r');
                try
                {
                    const chunk = Buffer.allocUnsafe(length);
                    const read = readSync(fd, chunk, 0, length, range.start);
                    res.end(chunk.subarray(0, read));
                }
                finally
                {
                    closeSync(fd);
                }
            }
            logEntry(206, length, contentRange);
            return true;
        }
        // 200 full（含 range=off 时忽略 Range）
        res.writeHead(200, {
            ...baseHeaders,
            'Content-Length': String(total),
        });
        if (method === 'HEAD')
        {
            res.end();
            logEntry(200, 0, null);
            return true;
        }
        if (buffer)
        {
            res.end(Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength));
        }
        else
        {
            createReadStream(filePath).pipe(res);
        }
        logEntry(200, total, null);
        return true;
    };
}

/**
 * 启动独立 Range 静态服务器（返回 { url, port, close, requests }）。
 *
 * @param {{
 *   root: string;
 *   port?: number;
 *   host?: string;
 *   enableRange?: boolean;
 *   queryRange?: boolean;
 *   onRequest?: (entry: object) => void;
 * }} options
 */
export async function startRangeServer(options)
{
    const requests = [];
    const handler = createStaticRangeHandler({
        root: options.root,
        enableRange: options.enableRange,
        queryRange: options.queryRange,
        onRequest: (entry) =>
        {
            requests.push(entry);
            options.onRequest?.(entry);
        },
    });
    const server = createServer((req, res) =>
    {
        if (!handler(req, res, () =>
        {
            res.statusCode = 404;
            res.setHeader('Content-Type', 'text/plain; charset=utf-8');
            res.end('not found');
        }))
        {
            // handler 已处理或已调用 next
        }
    });
    const host = options.host ?? '127.0.0.1';
    const port = options.port ?? 0;

    await new Promise((resolvePromise, reject) =>
    {
        server.once('error', reject);
        server.listen(port, host, () => resolvePromise());
    });
    const address = server.address();
    const actualPort = typeof address === 'object' && address ? address.port : port;

    return {
        server,
        port: actualPort,
        url: `http://${host}:${actualPort}`,
        requests,
        close: () => new Promise((resolvePromise) => server.close(() => resolvePromise())),
    };
}

function parseCliArgs(argv)
{
    const out = {};

    for (let i = 0; i < argv.length; i++)
    {
        const arg = argv[i];
        if (!arg.startsWith('--')) continue;
        const eq = arg.indexOf('=');
        if (eq > 0)
        {
            out[arg.slice(2, eq)] = arg.slice(eq + 1);
            continue;
        }
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--'))
        {
            out[key] = next;
            i++;
        }
        else
        {
            out[key] = true;
        }
    }

    return out;
}

async function main()
{
    const args = parseCliArgs(process.argv.slice(2));
    const root = resolve(args.root ?? 'packages/feng3d/examples/resources');
    const port = args.port !== undefined ? Number(args.port) : 8087;
    const host = args.host ?? '127.0.0.1';
    const enableRange = !(args.range === 'off' || args['no-range'] === true || args.range === false);
    const queryRange = !(args['query-range'] === 'off' || args['no-query-range'] === true);
    const logFile = args.log ? resolve(args.log) : null;
    const quiet = args.quiet === true;

    if (logFile) mkdirSync(dirname(logFile), { recursive: true });
    const onRequest = (entry) =>
    {
        if (logFile) appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
        if (!quiet) console.log(`[range-server] ${entry.method} ${entry.path} range=${entry.rangeHeader ?? '-'} query=${entry.query || '-'} -> ${entry.status} ${entry.bytes} B${entry.contentRange ? ` (${entry.contentRange})` : ''}`);
    };
    const started = await startRangeServer({ root, port, host, enableRange, queryRange, onRequest });

    console.log(`[range-server] serving ${root} at ${started.url} (range=${enableRange ? 'on' : 'off'}, queryRange=${queryRange ? 'on' : 'off'})`);

    const shutdown = async () =>
    {
        await started.close();
        process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMain)
{
    main().catch((err) =>
    {
        console.error(err);
        process.exit(1);
    });
}
