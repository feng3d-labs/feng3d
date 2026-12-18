/**
 * 贴图 Worker 运行时（核心冲刺 E2；feng3d 原创 MIT）。
 *
 * 处理三类 CPU 密集贴图任务（主线程零阻塞，结果以 Transferable 返回）：
 * - `mip-chain`：对 VTC1 源字节生成 level ≥1 的 BC mip 链（与主线程 `generateVtc1MipChain` 同一实现，逐字节一致）；
 * - `decode-vtc1`：VTC1 → canonical RGBA8（世界/贴图回退路径的 Worker 解码）；
 * - `decode-image`：AVIF/PNG/JPEG → `createImageBitmap` + OffscreenCanvas → RGBA8（Worker 内原生解码）。
 *
 * 模块本身零副作用（由 `texture-worker.ts` 入口调用 `startTextureWorker(globalThis)` 启动，符合 AGENTS.md R2）。
 */
import { decodeImagePixelsWithBitmap } from '../format/image-decode';
import { decodeVtc1, type Vtc1Header } from '../format/vtc1';
import { generateVtc1MipChain } from '../format/vtc1-mip';

export interface TextureWorkerScope
{
    onmessage: ((ev: { data: TextureWorkerRequest }) => void) | null;
    postMessage(message: TextureWorkerResponse, transfer?: Transferable[]): void;
}

export interface SerializedMipLevel
{
    readonly level: number;
    readonly width: number;
    readonly height: number;
    readonly blocksX: number;
    readonly blocksY: number;
    readonly payload: ArrayBuffer;
}

export type TextureWorkerRequest =
    | {
        readonly type: 'mip-chain';
        readonly jobId: number;
        readonly bytes: ArrayBuffer;
        readonly maxMipLevels?: number;
        readonly normalAware?: boolean;
    }
    | {
        readonly type: 'decode-vtc1';
        readonly jobId: number;
        readonly bytes: ArrayBuffer;
    }
    | {
        readonly type: 'decode-image';
        readonly jobId: number;
        readonly bytes: ArrayBuffer;
        readonly mime: string;
        readonly colorSpace: 'srgb' | 'linear';
    };

export interface SerializedVtc1Decoded
{
    readonly header: Vtc1Header;
    readonly width: number;
    readonly height: number;
    readonly encoding: number;
    readonly semantic: number;
    readonly colorSpace: number;
    readonly decodeMs: number;
}

export type TextureWorkerResponse =
    | {
        readonly type: 'mip-chain';
        readonly jobId: number;
        readonly header: Vtc1Header;
        readonly mipLevelCount: number;
        readonly levels: readonly SerializedMipLevel[];
        readonly reencodeMs: number;
    }
    | ({ readonly type: 'decoded-vtc1'; readonly jobId: number; readonly rgba: ArrayBuffer } & SerializedVtc1Decoded)
    | {
        readonly type: 'decoded-image';
        readonly jobId: number;
        readonly width: number;
        readonly height: number;
        readonly rgba: ArrayBuffer;
        readonly decodeMs: number;
    }
    | { readonly type: 'error'; readonly jobId: number; readonly message: string };

function toTransferableExact(bytes: Uint8Array): ArrayBuffer
{
    if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) return bytes.buffer as ArrayBuffer;

    return bytes.slice().buffer as ArrayBuffer;
}

/** 启动贴图 Worker 消息循环（幂等：重复调用重置 onmessage）。 */
export function startTextureWorker(scope: TextureWorkerScope): void
{
    async function handleRequest(req: TextureWorkerRequest): Promise<void>
    {
        try
        {
            if (req.type === 'mip-chain')
            {
                const source = new Uint8Array(req.bytes);
                const chain = generateVtc1MipChain(source, {
                    ...(req.maxMipLevels !== undefined ? { maxMipLevels: req.maxMipLevels } : {}),
                    ...(req.normalAware !== undefined ? { normalAware: req.normalAware } : {}),
                });
                const levels: SerializedMipLevel[] = [];
                const transfers: Transferable[] = [];

                for (let i = 1; i < chain.levels.length; i++)
                {
                    const lv = chain.levels[i];
                    const payload = toTransferableExact(lv.payload);

                    levels.push({ level: lv.level, width: lv.width, height: lv.height, blocksX: lv.blocksX, blocksY: lv.blocksY, payload });
                    transfers.push(payload);
                }
                scope.postMessage({
                    type: 'mip-chain',
                    jobId: req.jobId,
                    header: chain.header,
                    mipLevelCount: chain.mipLevelCount,
                    levels,
                    reencodeMs: chain.reencodeMs,
                }, transfers);

                return;
            }
            if (req.type === 'decode-vtc1')
            {
                const decoded = decodeVtc1(new Uint8Array(req.bytes));
                const rgba = toTransferableExact(decoded.rgba);

                scope.postMessage({
                    type: 'decoded-vtc1',
                    jobId: req.jobId,
                    header: decoded.header,
                    width: decoded.width,
                    height: decoded.height,
                    encoding: decoded.encoding,
                    semantic: decoded.semantic,
                    colorSpace: decoded.colorSpace,
                    decodeMs: decoded.decodeMs,
                    rgba,
                }, [rgba]);

                return;
            }
            const t0 = performance.now();
            const pixels = await decodeImagePixelsWithBitmap(new Uint8Array(req.bytes), req.mime, req.colorSpace);
            const decodeMs = performance.now() - t0;
            const rgba = toTransferableExact(pixels.rgba);

            scope.postMessage({
                type: 'decoded-image',
                jobId: req.jobId,
                width: pixels.width,
                height: pixels.height,
                decodeMs,
                rgba,
            }, [rgba]);
        }
        catch (err)
        {
            scope.postMessage({ type: 'error', jobId: req.jobId, message: err instanceof Error ? err.message : String(err) });
        }
    }

    scope.onmessage = (ev: { data: TextureWorkerRequest }) =>
    {
        void handleRequest(ev.data);
    };
}
