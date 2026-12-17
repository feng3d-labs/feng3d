/**
 * VGC1 解码 Worker 运行时（#1059）：在 Worker 全局作用域中处理 init / decode-slice / decode-root 消息。
 *
 * 复用运行时 `decodeVgcSliceRange` / `decodeVgcRootPage`（VGC1 契约 §4.2 独立 Range 解码 API），
 * 与主线程整包解码 bit-exact；码本 LUT 按资产初始化一次。模块本身零副作用（由 `decode-worker.ts`
 * 入口调用 `startDecodeWorker(globalThis)` 启动）。
 *
 * #1059 Phase C：支持跨资产共享 Worker 池——按 `assetId` 保存多份资产状态（元数据/码本），
 * 缺省键保持单资产调用方兼容。
 */
import type { VgcParsed, VgcHeader } from '../format/vgc-format';
import { decodeVgcRootPage, decodeVgcSliceRange } from '../format/vgc-decode';
import { parseVgs1Codebooks, type Vgs1CodebookSet } from '../format/vgs1-decoder';
import {
    copyToTransferable,
    rebuildVgcForDecode,
    type DecodeWorkerRequest,
    type DecodeWorkerScope,
    type SerializedVgcDecodeInfo,
} from './worker-protocol';

interface WorkerAssetState
{
    readonly vgc: VgcParsed;
    readonly header: VgcHeader;
    codebooks: Vgs1CodebookSet | null;
}

/** 启动 Worker 消息循环（幂等：重复调用重置状态）。 */
export function startDecodeWorker(scope: DecodeWorkerScope): void
{
    // #1059 Phase C：多资产共享 Worker（按 assetId 保存独立码本/元数据；缺省键保持单资产兼容）
    const DEFAULT_ASSET_KEY = '';
    const states = new Map<string, WorkerAssetState>();

    function stateOf(req: { readonly assetId?: string }): WorkerAssetState
    {
        const state = states.get(req.assetId ?? DEFAULT_ASSET_KEY);

        if (!state) throw new Error('Worker 尚未初始化 VGC1 资产');

        return state;
    }

    function getCodebooks(state: WorkerAssetState): Vgs1CodebookSet
    {
        if (!state.codebooks)
        {
            if (state.header.numCodebooks <= 0 || state.vgc.codebookBlob.byteLength === 0)
            {
                throw new Error('VGC1 资产不含码本，无法解码非根页 slice');
            }
            state.codebooks = parseVgs1Codebooks(state.vgc.codebookBlob, state.header.numCodebooks);
        }

        return state.codebooks;
    }

    function handleRequest(req: DecodeWorkerRequest): void
    {
        try
        {
            if (req.type === 'init')
            {
                const info: SerializedVgcDecodeInfo = req.info;
                const vgc = rebuildVgcForDecode(info);

                states.set(req.assetId ?? DEFAULT_ASSET_KEY, { vgc, header: info.header, codebooks: null });
                scope.postMessage({ type: 'ready', jobId: req.jobId });

                return;
            }
            const state = stateOf(req);

            if (req.type === 'decode-slice')
            {
                const t0 = performance.now();
                const sliceBytes = new Uint8Array(req.sliceBytes);
                const pages = decodeVgcSliceRange(state.vgc, req.sliceIndex, sliceBytes, getCodebooks(state));
                const decodeMs = performance.now() - t0;
                const out = pages.map((p) => ({ pageId: p.pageId, payload: copyToTransferable(p.payload) }));

                scope.postMessage(
                    { type: 'decoded-slice', jobId: req.jobId, sliceIndex: req.sliceIndex, pages: out, decodeMs },
                    out.map((p) => p.payload),
                );

                return;
            }
            // decode-root
            const t0 = performance.now();
            const rootData = new Uint8Array(req.rootDataBytes);
            const payload = decodeVgcRootPage(state.vgc, rootData, req.pageId);
            const decodeMs = performance.now() - t0;
            const buffer = copyToTransferable(payload);

            scope.postMessage({ type: 'decoded-root', jobId: req.jobId, pageId: req.pageId, payload: buffer, decodeMs }, [buffer]);
        }
        catch (err)
        {
            const message = err instanceof Error ? err.message : String(err);
            scope.postMessage({ type: 'error', jobId: req.jobId, message });
        }
    }

    scope.onmessage = (ev: { data: DecodeWorkerRequest }) =>
    {
        handleRequest(ev.data);
    };
}
