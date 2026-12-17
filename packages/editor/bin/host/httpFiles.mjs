/**
 * 宿主侧的静态资源工具（#272 P0）。
 *
 * 从原 `bin/serve.mjs` 原样搬出来的纯函数：它们与 cordis 无关，
 * 单独一处便于测试，也让服务类只写"服务该管的事"。
 */
import { existsSync, statSync } from 'node:fs';
import { normalize, resolve, sep } from 'node:path';

/** 扩展名 → Content-Type。缺省用 application/octet-stream 让浏览器下载。 */
export const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.map': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.wasm': 'application/wasm',
    '.bin': 'application/octet-stream',
    '.txt': 'text/plain; charset=utf-8',
};

/**
 * 把 URL 路径解析成磁盘上的安全路径（拒绝越出根目录）。
 *
 * 注意 `decodeURIComponent` 对畸形百分号转义（如 `/%`、`/%zz`）会抛 URIError。
 * 这个函数运行在请求回调里，异常逃出去会直接打挂整个服务进程——
 * 任何人访问一次 `GET /%` 就能让编辑器服务下线，所以这里把解码失败
 * 归入「非法路径」处理，而不是让它冒泡。
 *
 * @param {string} root 静态根目录（绝对路径）
 * @param {string} urlPath 请求的 URL 路径
 * @returns {string | null} 合法则返回绝对路径；越界或解码失败返回 null
 */
export function resolveSafePath(root, urlPath)
{
    let decoded;

    try
    {
        decoded = decodeURIComponent(urlPath.split('?')[0]);
    }
    catch
    {
        return null;
    }

    const relative = normalize(decoded).replace(/^([/\\])+/, '');
    const full = resolve(root, relative);

    // 必须仍在根目录内：允许 full === root，或 full 以 root + 分隔符开头
    if (full !== root && !full.startsWith(root + sep)) return null;

    return full;
}

/**
 * 判断路径是否是目录（路径不存在或 stat 失败都算否，不抛异常）。
 *
 * @param {string} target 绝对路径
 * @returns {boolean} 是否目录
 */
export function isDirectory(target)
{
    try
    {
        return existsSync(target) && statSync(target).isDirectory();
    }
    catch
    {
        return false;
    }
}

/**
 * 判断路径是否是普通文件（路径不存在或 stat 失败都算否，不抛异常）。
 *
 * @param {string} target 绝对路径
 * @returns {boolean} 是否普通文件
 */
export function isFile(target)
{
    try
    {
        return existsSync(target) && statSync(target).isFile();
    }
    catch
    {
        return false;
    }
}

/**
 * 解析单段 `Range: bytes=start-end` 头（与 `tools/vgm-offline/range-server.mjs` 同口径）。
 *
 * @param {string | undefined | null} value Range 头
 * @returns {null | 'invalid' | { start: number | null, end: number | null, suffix?: boolean }} 解析结果
 */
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

/**
 * 解析确定性查询参数 `?r=start-end`（与 Phase A dev 中间件 / 文档 §4.2 同口径）。
 *
 * @param {string | undefined | null} value 查询值
 * @returns {null | 'invalid' | { start: number, end: number }} 解析结果
 */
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

/**
 * 结合总字节数归一化请求区间（优先 Range 头，其次 `?r=`）。
 *
 * @param {number} total 文件总字节数
 * @param {string | undefined | null} rangeHeader Range 头
 * @param {string | undefined | null} rangeQuery `?r=` 值
 * @returns {null | 'invalid' | { start: number, end: number }} `null` = 无范围请求；`'invalid'` = 416
 */
export function resolveByteRange(total, rangeHeader, rangeQuery)
{
    const parsed = parseRangeHeader(rangeHeader) ?? parseRangeQuery(rangeQuery);

    if (parsed === null) return null;
    if (parsed === 'invalid') return 'invalid';
    if (parsed.suffix === true)
    {
        if (parsed.end <= 0 || total === 0) return 'invalid';
        const start = Math.max(0, total - parsed.end);

        return { start, end: total - 1 };
    }
    const start = parsed.start;
    const end = parsed.end === null ? total - 1 : Math.min(parsed.end, total - 1);

    if (start < 0 || start >= total || end < start) return 'invalid';

    return { start, end };
}

/**
 * 用系统默认程序打开 URL（失败只提示，不影响服务）。
 *
 * @param {string} url 要打开的地址
 */
export async function openBrowser(url)
{
    const { spawn } = await import('node:child_process');
    const command = process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '', url]]
        : process.platform === 'darwin'
            ? ['open', [url]]
            : ['xdg-open', [url]];

    try
    {
        spawn(command[0], command[1], { stdio: 'ignore', detached: true }).unref();
    }
    catch (error)
    {
        console.warn(`[feng3d-editor] 自动打开浏览器失败：${error.message}`);
    }
}
