/**
 * 贴图 Worker 入口（核心冲刺 E2；由 `TextureWorkerPool` 通过 `new Worker(new URL(...), { type: 'module' })` 启动）。
 *
 * 入口仅调用 `startTextureWorker(globalThis)` 挂载消息处理；实际逻辑在 `texture-worker-runtime.ts`
 * （保持库模块 import 期零副作用，见 AGENTS.md R2）。
 */
import { startTextureWorker } from './texture-worker-runtime';
import type { TextureWorkerScope } from './texture-worker-runtime';

startTextureWorker(globalThis as unknown as TextureWorkerScope);
