/**
 * VGC1 解码 Worker 入口（#1059；由 `DecodeWorkerPool` 通过 `new Worker(new URL(...), { type: 'module' })` 启动）。
 *
 * 入口仅调用 `startDecodeWorker(globalThis)` 挂载消息处理；实际逻辑在 `decode-worker-runtime.ts`
 * （保持库模块 import 期零副作用，见 AGENTS.md R2）。
 */
import { startDecodeWorker } from './decode-worker-runtime';
import type { DecodeWorkerScope } from './worker-protocol';

startDecodeWorker(globalThis as unknown as DecodeWorkerScope);
