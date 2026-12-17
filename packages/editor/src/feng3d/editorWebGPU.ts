/**
 * 编辑器 WebGPU 设备统一初始化（M2 #1062 Phase C）。
 *
 * 编辑器主视口（`EditorView`）与虚拟几何面板预览控制器（`virtualMeshPreview`）共用同一套
 * 「能力检测 → 初始化选项 → 失败/无 WebGPU 原因 → 设备可用性判定」逻辑：
 * - 无 `navigator.gpu` 或 `simulateNoWebGpu` → `reason: 'no-webgpu'`（明确提示，不抛异常）；
 * - 初始化抛错/设备丢失 → `reason: 'init-failed'` + 可读消息；
 * - 成功返回 `webgpu`（设备可用且未丢失）。
 *
 * 主视口与预览优先共享同一设备：`EditorView.waitForWebGPU()` 等待主视图设备就绪后复用，
 * 预览仅在无活动编辑器视图或主视图初始化失败时才回退自建设备（记录 `deviceSource`）。
 */
import { WebGPU } from '@feng3d/webgpu';

/** 编辑器 WebGPU 初始化失败原因 */
export type EditorWebGPUFailureReason = 'no-webgpu' | 'init-failed';

/** 统一初始化结果 */
export interface EditorWebGPUInitResult
{
    readonly ok: boolean;
    readonly webgpu?: WebGPU;
    readonly reason?: EditorWebGPUFailureReason;
    readonly message?: string;
}

/** 统一初始化选项 */
export interface EditorWebGPUInitOptions
{
    /** 主画布锚点（EditorView 传入；预览控制器自建时省略） */
    readonly canvasId?: HTMLCanvasElement | string;
    /** 适配器功耗偏好（缺省 high-performance） */
    readonly powerPreference?: GPUPowerPreference;
    /** 模拟无 WebGPU（验收脚本/测试用） */
    readonly simulateNoWebGpu?: boolean;
}

/** 当前运行环境是否声明支持 WebGPU（`navigator.gpu` 存在） */
export function isEditorWebGPUAvailable(): boolean
{
    return typeof navigator !== 'undefined' && Boolean((navigator as Navigator & { gpu?: unknown }).gpu);
}

/**
 * 统一初始化编辑器 WebGPU 设备。
 *
 * @param options 初始化选项
 */
export async function initEditorWebGPU(options: EditorWebGPUInitOptions = {}): Promise<EditorWebGPUInitResult>
{
    if (options.simulateNoWebGpu) return { ok: false, reason: 'no-webgpu', message: '模拟无 WebGPU（simulateNoWebGpu）' };
    if (!isEditorWebGPUAvailable()) return { ok: false, reason: 'no-webgpu', message: '当前环境无 WebGPU（navigator.gpu 不可用）' };
    try
    {
        const instance = options.canvasId !== undefined ? new WebGPU({ canvasId: options.canvasId }) : new WebGPU();
        const inited = await instance.init({ powerPreference: options.powerPreference ?? 'high-performance' });
        const webgpu = (inited ?? instance) as WebGPU;

        if (!webgpu.device || webgpu.deviceLost)
        {
            try { webgpu.destroy(); }
            catch { /* 忽略销毁失败 */ }

            return { ok: false, reason: 'init-failed', message: 'WebGPU 初始化完成但设备不可用（已丢失或未创建）' };
        }

        return { ok: true, webgpu };
    }
    catch (err)
    {
        return {
            ok: false,
            reason: 'init-failed',
            message: err instanceof Error ? err.message : String(err),
        };
    }
}
