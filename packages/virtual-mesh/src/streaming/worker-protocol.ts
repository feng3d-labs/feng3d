/**
 * Worker 解码池消息协议（#1059）：主线程 ↔ VGC1 解码 Worker。
 *
 * 设计要点：
 * - 每个 Worker 仅初始化一次资产元数据（header/页目录/slice 目录/物理顺序/码本），之后每次只传
 *   单个 slice 字节（约 20 KB，可转移）与 sliceIndex；解码复用运行时 `decodeVgcSliceRange`
 *   （VGC1/VGS1 解码与主线程完全同一实现 → bit-exact，无重复实现）；
 * - 结果页载荷以 Transferable ArrayBuffer 零拷贝回传；
 * - 错误统一为 `{ type: 'error', jobId, message }`，不抛出未捕获异常。
 */
import type { VgcHeader, VgcPageEntry, VgcParsed, VgcSliceEntry } from '../format/vgc-format';

/** 可结构化克隆的 VGC1 解码所需元数据（不含函数/Map）。 */
export interface SerializedVgcDecodeInfo
{
    readonly header: VgcHeader;
    readonly pageEntries: readonly VgcPageEntry[];
    readonly sliceEntries: readonly VgcSliceEntry[];
    readonly physOrder: Uint32Array;
    readonly aabbExtent: readonly [number, number, number];
    readonly numCodebooks: number;
    readonly codebookBlob: Uint8Array;
}

export interface DecodeWorkerInitRequest
{
    readonly type: 'init';
    readonly jobId: number;
    /** #1059 Phase C：跨资产共享 Worker 池的资产键（缺省沿用单资产默认槽） */
    readonly assetId?: string;
    readonly info: SerializedVgcDecodeInfo;
}

export interface DecodeWorkerSliceRequest
{
    readonly type: 'decode-slice';
    readonly jobId: number;
    readonly assetId?: string;
    readonly sliceIndex: number;
    readonly sliceBytes: ArrayBuffer;
}

export interface DecodeWorkerRootRequest
{
    readonly type: 'decode-root';
    readonly jobId: number;
    readonly assetId?: string;
    readonly rootDataBytes: ArrayBuffer;
    readonly pageId: number;
}

export type DecodeWorkerRequest = DecodeWorkerInitRequest | DecodeWorkerSliceRequest | DecodeWorkerRootRequest;

export interface DecodeWorkerReadyResponse
{
    readonly type: 'ready';
    readonly jobId: number;
}

export interface DecodeWorkerSliceResponse
{
    readonly type: 'decoded-slice';
    readonly jobId: number;
    readonly sliceIndex: number;
    readonly pages: Array<{ readonly pageId: number; readonly payload: ArrayBuffer }>;
    /** Worker 内实际解码耗时（ms，performance.now 口径） */
    readonly decodeMs: number;
}

export interface DecodeWorkerRootResponse
{
    readonly type: 'decoded-root';
    readonly jobId: number;
    readonly pageId: number;
    readonly payload: ArrayBuffer;
    /** Worker 内实际解码耗时（ms） */
    readonly decodeMs: number;
}

export interface DecodeWorkerErrorResponse
{
    readonly type: 'error';
    readonly jobId: number;
    readonly message: string;
}

export type DecodeWorkerResponse =
    | DecodeWorkerReadyResponse
    | DecodeWorkerSliceResponse
    | DecodeWorkerRootResponse
    | DecodeWorkerErrorResponse;

/** Worker 全局作用域最小接口（不依赖 WebWorker lib，便于 Node/TS 类型检查）。 */
export interface DecodeWorkerScope
{
    onmessage: ((ev: { data: DecodeWorkerRequest }) => void) | null;
    postMessage(message: DecodeWorkerResponse, transfer?: Transferable[]): void;
}

/** 从 VgcParsed 提取可克隆元数据（TypedArray 内容结构化克隆，不共享底层）。 */
export function serializeVgcDecodeInfo(vgc: VgcParsed): SerializedVgcDecodeInfo
{
    return {
        header: vgc.header,
        pageEntries: vgc.pageEntries,
        sliceEntries: vgc.sliceEntries,
        physOrder: vgc.physOrder,
        aabbExtent: vgc.parsed.header.aabbExtent,
        numCodebooks: vgc.numCodebooks,
        codebookBlob: vgc.codebookBlob,
    };
}

/** 在 Worker 端由序列化元数据重建 `decodeVgcSliceRange` / `decodeVgcRootPage` 所需的 VgcParsed 最小视图。 */
export function rebuildVgcForDecode(info: SerializedVgcDecodeInfo): VgcParsed
{
    return {
        header: info.header,
        pageEntries: info.pageEntries,
        sliceEntries: info.sliceEntries,
        physOrder: info.physOrder,
        parsed: { header: { aabbExtent: info.aabbExtent } },
        numCodebooks: info.numCodebooks,
        codebookBlob: info.codebookBlob,
    } as unknown as VgcParsed;
}

/** 把字节拷贝为独立 ArrayBuffer（确保可转移且不 detach 调用方缓存）。 */
export function copyToTransferable(bytes: Uint8Array): ArrayBuffer
{
    const copy = new Uint8Array(bytes.byteLength);

    copy.set(bytes);

    return copy.buffer;
}
