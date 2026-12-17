/**
 * 贴图 Worker 端口接口（核心冲刺 E2；浏览器 Worker 与测试替身共用，避免 runtime/pool 循环依赖）。
 */

/** Worker 最小端口接口（浏览器 Worker 或测试替身）。 */
export interface TextureWorkerPort
{
    postMessage(message: unknown, transfer?: Transferable[]): void;
    onmessage: ((ev: { data: unknown }) => void) | null;
    onerror: ((ev: { message?: string; error?: unknown }) => void) | null;
    terminate(): void;
}
