/**
 * 示例 Vite 配置使用的 `tools/vgm-offline/*.mjs` 脚本类型声明（脚本为纯 Node ESM，不参与包发布）。
 */
declare module '*/vgc-codec.mjs'
{
    export function encodeVgc1(input: Uint8Array, options?: { pagesPerSlice?: number; verify?: boolean }): {
        buffer: Uint8Array;
        stats: Record<string, unknown>;
    };
    export function verifyVgc1Structure(buffer: Uint8Array): {
        ok: boolean;
        errors: string[];
        summary: Record<string, number>;
    };
    export function crc32(bytes: Uint8Array, start?: number, end?: number): number;
}

declare module '*/range-server.mjs'
{
    export interface StaticRangeRequestEntry
    {
        method: string;
        path: string;
        query: string;
        rangeHeader: string | null;
        status: number;
        bytes: number;
        contentRange: string | null;
        acceptRanges: string;
        durationMs: number;
    }
    export function parseRangeHeader(value: string | undefined | null): { start: number | null; end: number | null; suffix?: boolean } | 'invalid' | null;
    export function parseRangeQuery(value: string | undefined | null): { start: number; end: number } | 'invalid' | null;
    export function createStaticRangeHandler(options?: {
        root?: string;
        enableRange?: boolean;
        queryRange?: boolean;
        resolveFile?: (pathname: string) => string | null;
        produce?: (pathname: string) => { bytes: Uint8Array; contentType?: string } | null;
        onRequest?: (entry: StaticRangeRequestEntry) => void;
    }): (req: unknown, res: unknown, next?: () => void) => boolean;
    export function startRangeServer(options: {
        root: string;
        port?: number;
        host?: string;
        enableRange?: boolean;
        queryRange?: boolean;
        onRequest?: (entry: StaticRangeRequestEntry) => void;
    }): Promise<{
        port: number;
        url: string;
        requests: StaticRangeRequestEntry[];
        close: () => Promise<void>;
    }>;
}
