import { logic, reactive } from '@feng3d/reactivity';
import { WebGPU } from '@feng3d/webgpu';
import { WebGL as Feng3DWebGL } from '@feng3d/webgl';
import type { View } from '../core/View';
import { forwardRenderer } from './renderer/ForwardRenderer';
import { getWebGLRenderCapabilities, WEBGPU_RENDER_CAPABILITIES, type RenderCapabilities } from './RenderCapabilities';
import { setMaterialGlslSource, type MaterialGlslSource } from '../shaders/tsl/materialGlslPolicy';

/** 实际运行的后端类型。 */
export type RenderBackendKind = 'webgl' | 'webgpu';

/**
 * 后端选择偏好：
 * - `auto`：默认优先 WebGL 通用路径（手机浏览器 / Android WebView / LAN HTTP 非安全上下文 / 旧桌面 / 无 WebGPU 均可完整 3D）；WebGPU 仅作为可选增强。
 * - `webgl`：强制 WebGL。
 * - `webgpu`：尝试 WebGPU；安全上下文/支持/初始化/提交任一失败时无感回退 WebGL 并给出原因。
 */
export type RenderBackendPreference = 'auto' | 'webgl' | 'webgpu';

/** 后端状态（用于徽标/选择器如实显示）。 */
export interface RenderBackendStatus
{
    /** 当前实际后端。 */
    readonly backend: RenderBackendKind;
    /** 当前选择偏好。 */
    readonly preference: RenderBackendPreference;
    /** WebGL 是否可用。 */
    readonly webglAvailable: boolean;
    /** WebGPU 是否探测可用（安全上下文 + navigator.gpu + adapter）。 */
    readonly webgpuAvailable: boolean;
    /** WebGPU 不可用原因（可用时为空串）。 */
    readonly webgpuReason: string;
    /** 最近一次自动回退的原因（无回退时为空串）。 */
    readonly fallbackReason: string;
    /** 切换次数。 */
    readonly switchCount: number;
    /** 后端代次（每次实际切换成功递增）。 */
    readonly generation: number;
    /** 最近一次提交错误（无错误为空串）。 */
    readonly lastError: string;
    /** 当前 WebGL 版本（WebGL 后端：1 或 2；WebGPU 后端为 0）。 */
    readonly webglVersion: 1 | 2 | 0;
    /** 当前后端的统一渲染能力矩阵（未初始化时为 null）。 */
    readonly capabilities: RenderCapabilities | null;
}

/** `RenderBackend` 初始化与切换选项。 */
export interface RenderBackendOptions
{
    /** 视图数据；切换时会替换其 `canvas` 字段以复用同一场景/相机/选择等全部状态。 */
    readonly view?: View;
    /** 当前画布（默认取 `view.canvas`，字符串则按 id 解析）。 */
    readonly canvas?: HTMLCanvasElement;
    /** 画布宿主容器（默认取旧画布 parentElement）。 */
    readonly container?: HTMLElement | null;
    /** 初始偏好，默认 `auto`（优先 WebGL）。 */
    readonly preference?: RenderBackendPreference;
    /**
     * WebGL 上下文版本：`'auto'`（默认，优先 WebGL2 失败降级 WebGL1）/ `1`（强制 WebGL1 能力子集）/
     * `2`（强制 WebGL2）。
     */
    readonly webglVersion?: 'auto' | 1 | 2;
    /**
     * 材质 GLSL 来源：缺省不覆盖（使用 getMaterialGlslSource() 的默认 `'legacy'`）；
     * 显式 `'tsl'` 才启用 TSL 生成的 GLSL（opt-in）。
     */
    readonly glslSource?: MaterialGlslSource;
    /** WebGL 上下文属性（默认 depth/stencil/antialias，preserveDrawingBuffer 见选项）。 */
    readonly webglContextAttributes?: WebGLContextAttributes;
    /** 是否保留绘制缓冲（截图/readPixels 需要，默认 true）。 */
    readonly preserveDrawingBuffer?: boolean;
    /** 是否异步探测 WebGPU 可用性用于 UI 提示（默认 true，不自动启用）。 */
    readonly probeWebGPU?: boolean;
    /** 替换画布后的回调（宿主可重新绑定指针/键盘焦点/事件监听）。 */
    readonly onCanvasChange?: (canvas: HTMLCanvasElement, info: {
        readonly oldCanvas: HTMLCanvasElement | null;
        readonly backend: RenderBackendKind;
        readonly preference: RenderBackendPreference;
        readonly fallbackReason: string;
    }) => void;
    /** 状态变化回调（徽标/UI）。 */
    readonly onStatusChange?: (status: RenderBackendStatus) => void;
}

/** WebGPU 基础支持检查（同步，不创建 adapter/device）。 */
export function checkWebGPUSupport(): { ok: boolean; reason: string }
{
    if (typeof navigator === 'undefined')
    {
        return { ok: false, reason: '当前环境没有 navigator' };
    }
    if (typeof window !== 'undefined' && (window as unknown as { isSecureContext?: boolean }).isSecureContext === false)
    {
        return { ok: false, reason: '非安全上下文（WebGPU 需要 HTTPS 或 localhost）' };
    }
    const nav = navigator as unknown as { gpu?: { requestAdapter?: unknown } };
    if (!nav.gpu || typeof nav.gpu.requestAdapter !== 'function')
    {
        return { ok: false, reason: '当前浏览器不支持 WebGPU（navigator.gpu 不可用）' };
    }
    return { ok: true, reason: '' };
}

/** 探测 WebGPU 可用性（安全上下文 + navigator.gpu + requestAdapter）。 */
export async function probeWebGPU(): Promise<{ ok: boolean; reason: string }>
{
    const basic = checkWebGPUSupport();
    if (!basic.ok) return basic;
    try
    {
        const gpu = (navigator as unknown as { gpu: { requestAdapter: () => Promise<unknown> } }).gpu;
        const adapter = await gpu.requestAdapter();
        if (!adapter) return { ok: false, reason: 'WebGPU 适配器不可用（requestAdapter 返回 null；无 GPU/无头/SwiftShader/旧驱动等）' };
        return { ok: true, reason: '' };
    }
    catch (e)
    {
        return { ok: false, reason: `WebGPU 适配器请求失败：${errorMessage(e)}` };
    }
}

function errorMessage(e: unknown): string
{
    return String((e as { message?: string })?.message ?? e ?? 'unknown error');
}

interface BackendInstance
{
    readonly kind: RenderBackendKind;
    readonly webgl?: Feng3DWebGL;
    readonly webgpu?: WebGPU;
}

function resolveCanvasElement(canvas: HTMLCanvasElement | string | undefined): HTMLCanvasElement | null
{
    if (!canvas) return null;
    if (typeof canvas === 'string') return document.getElementById(canvas) as HTMLCanvasElement | null;
    return canvas;
}

/**
 * feng3d 统一渲染后端：同一场景/View 对象可在 WebGL 与 WebGPU 之间**免刷新页面实时切换**。
 *
 * 设计要点：
 * - 默认 `auto` 优先 WebGL（通用兼容路径）；WebGPU 仅在显式选择且安全上下文 + 支持 + 初始化成功时启用，失败自动回退 WebGL 并给出原因；
 * - 切换时新建 canvas/context 并在离屏首帧就绪后替换显示，销毁旧后端 GPU 资源/事件监听/UniformBlock effect；
 * - 同一 `View`/场景对象/相机位姿/选择等数据完全保留（只替换 `view.canvas`）；
 * - WebGL 模式下关闭 ForwardBatch 合批（合批管线是 WebGPU 专用派生 WGSL 管线），WebGPU 模式恢复。
 */
export class RenderBackend
{
    readonly view?: View;

    private _preference: RenderBackendPreference;
    private _kind: RenderBackendKind = 'webgl';
    private _canvas: HTMLCanvasElement;
    private _container: HTMLElement | null;
    private _instance: BackendInstance | null = null;
    private _webglAvailable = false;
    private _webgpuAvailable = false;
    private _webgpuReason = '';
    private _fallbackReason = '';
    private _switchCount = 0;
    private _generation = 0;
    private _lastError = '';
    private _destroyed = false;
    private _switching = false;
    private _ready = false;
    private _options: RenderBackendOptions;
    private _submitCount = 0;
    private _pendingSwitch: Promise<RenderBackendStatus> | null = null;
    private _fallbackScheduled = false;
    private _webglContextAttributes: WebGLContextAttributes;
    private _capabilities: RenderCapabilities | null = null;

    constructor(options: RenderBackendOptions)
    {
        this._options = options;
        this.view = options.view;
        this._preference = options.preference ?? 'auto';
        if (options.glslSource !== undefined)
        {
            setMaterialGlslSource(options.glslSource);
        }

        const initial = options.canvas ?? resolveCanvasElement((options.view as { canvas?: HTMLCanvasElement | string } | undefined)?.canvas);
        if (!initial)
        {
            throw new Error('RenderBackend 缺少初始 canvas（请提供 options.canvas 或 view.canvas）');
        }
        this._canvas = initial;
        this._container = options.container ?? initial.parentElement ?? null;
        this._webglContextAttributes = {
            alpha: false,
            depth: true,
            stencil: true,
            antialias: true,
            premultipliedAlpha: false,
            preserveDrawingBuffer: options.preserveDrawingBuffer !== false,
            powerPreference: 'default',
            failIfMajorPerformanceCaveat: false,
            ...(options.webglContextAttributes ?? {}),
        };
    }

    /** 当前实际后端。 */
    get backend(): RenderBackendKind
    {
        return this._kind;
    }

    /** 当前选择偏好。 */
    get preference(): RenderBackendPreference
    {
        return this._preference;
    }

    /** 当前画布。 */
    get canvas(): HTMLCanvasElement
    {
        return this._canvas;
    }

    /** 当前 WebGL 渲染器实例（仅 WebGL 后端）。 */
    get webgl(): Feng3DWebGL | null
    {
        return this._instance?.webgl ?? null;
    }

    /** 当前 WebGPU 渲染器实例（仅 WebGPU 后端）。 */
    get webgpu(): WebGPU | null
    {
        return this._instance?.webgpu ?? null;
    }

    /** 已提交帧数。 */
    get submitCount(): number
    {
        return this._submitCount;
    }

    /** 是否已初始化。 */
    get ready(): boolean
    {
        return this._ready;
    }

    /** 状态快照。 */
    get status(): RenderBackendStatus
    {
        return {
            backend: this._kind,
            preference: this._preference,
            webglAvailable: this._webglAvailable,
            webgpuAvailable: this._webgpuAvailable,
            webgpuReason: this._webgpuReason,
            fallbackReason: this._fallbackReason,
            switchCount: this._switchCount,
            generation: this._generation,
            lastError: this._lastError,
            webglVersion: this._kind === 'webgl' && this._instance?.webgl ? this._instance.webgl.webglVersion : 0,
            capabilities: this._capabilities,
        };
    }

    /** 初始化后端（默认优先 WebGL）。 */
    async init(): Promise<this>
    {
        if (this._destroyed) throw new Error('RenderBackend 已销毁');
        if (this._ready) return this;

        const pref = this._preference;

        if (pref === 'webgpu')
        {
            const support = checkWebGPUSupport();
            if (!support.ok)
            {
                this._webgpuAvailable = false;
                this._webgpuReason = support.reason;
                await this._activateInitial('webgl', support.reason);
            }
            else
            {
                try
                {
                    await this._activateInitial('webgpu', '');
                }
                catch (e)
                {
                    this._webgpuAvailable = false;
                    this._webgpuReason = errorMessage(e);
                    await this._activateInitial('webgl', `WebGPU 初始化失败：${this._webgpuReason}`);
                }
            }
        }
        else
        {
            try
            {
                await this._activateInitial('webgl', '');
            }
            catch (e)
            {
                // WebGL 完全不可用时，若允许则尝试 WebGPU 作为兜底
                const support = checkWebGPUSupport();
                if (pref === 'auto' && support.ok)
                {
                    this._fallbackReason = `WebGL 初始化失败：${errorMessage(e)}`;
                    await this._activateInitial('webgpu', this._fallbackReason);
                }
                else
                {
                    throw e;
                }
            }
        }

        this._ready = true;
        if (this._options.probeWebGPU !== false)
        {
            void this._probeWebGPUAsync();
        }
        this._emitStatus();
        return this;
    }

    /**
     * 在同一场景上实时切换后端/偏好（无需刷新页面、无需 reload）。
     * 新建 canvas/context 并先在后台完成首帧渲染，成功后再替换显示并销毁旧后端；
     * WebGPU 不可用时保持在/回退 WebGL 并在返回状态中说明原因。
     */
    switchTo(preference: RenderBackendPreference): Promise<RenderBackendStatus>
    {
        if (this._pendingSwitch)
        {
            return this._pendingSwitch.then(() => this._doSwitch(preference));
        }
        this._pendingSwitch = this._doSwitch(preference).finally(() =>
        {
            this._pendingSwitch = null;
        });
        return this._pendingSwitch;
    }

    private async _doSwitch(preference: RenderBackendPreference): Promise<RenderBackendStatus>
    {
        if (this._destroyed) throw new Error('RenderBackend 已销毁');
        this._preference = preference;
        this._webgpuReason = '';
        this._fallbackReason = '';

        if (preference === 'webgl' || preference === 'auto')
        {
            if (this._kind === 'webgl' && this._instance)
            {
                this._emitStatus();
                return this.status;
            }
            try
            {
                await this._switchKind('webgl');
            }
            catch (e)
            {
                this._lastError = errorMessage(e);
                this._fallbackReason = `WebGL 初始化失败：${this._lastError}`;
                this._emitStatus();
            }
            this._emitStatus();
            return this.status;
        }

        // preference === 'webgpu'
        if (this._kind === 'webgpu' && this._instance)
        {
            this._emitStatus();
            return this.status;
        }

        const support = checkWebGPUSupport();
        if (!support.ok)
        {
            this._webgpuAvailable = false;
            this._webgpuReason = support.reason;
            this._fallbackReason = support.reason;
            // 保持现有 WebGL；如尚未初始化 WebGL 则确保激活
            if (!this._instance)
            {
                try { await this._activateInitial('webgl', support.reason); } catch (e) { this._lastError = errorMessage(e); }
            }
            this._emitStatus();
            return this.status;
        }

        try
        {
            await this._switchKind('webgpu');
            this._webgpuAvailable = true;
        }
        catch (e)
        {
            this._webgpuAvailable = false;
            this._webgpuReason = errorMessage(e);
            this._fallbackReason = `WebGPU 初始化失败：${this._webgpuReason}`;
            this._lastError = this._fallbackReason;
            // 无痛回退/保持 WebGL
            if (this._kind === 'webgpu' || !this._instance)
            {
                try { await this._switchKind('webgl'); } catch (e2) { this._lastError = errorMessage(e2); }
            }
        }
        this._emitStatus();
        return this.status;
    }

    /**
     * 提交一帧。
     * 不传 `submit` 时自动从当前 `view` 获取 `logic(view).submit`；为兼容现有示例/宿主，
     * 传入的 `submit` 会被直接提交到当前后端。切换进行中跳过提交以避免旧/新后端同帧渲染导致闪烁。
     */
    submit(submit?: unknown): boolean
    {
        if (this._destroyed || this._switching || !this._instance) return false;
        let s = submit;
        if (s === undefined)
        {
            if (!this.view) throw new Error('RenderBackend.submit 需要 submit 参数或构造时的 view');
            s = (logic(this.view) as unknown as { submit: unknown }).submit;
        }
        try
        {
            if (this._instance.kind === 'webgl')
            {
                this._instance.webgl!.submit(s as never);
            }
            else
            {
                this._instance.webgpu!.submit(s as never);
            }
            this._submitCount++;
            return true;
        }
        catch (e)
        {
            this._lastError = errorMessage(e);
            if (this._instance.kind === 'webgpu')
            {
                // WebGPU 提交期失败：自动回退 WebGL（下一帧/异步），并给出原因
                this._webgpuAvailable = false;
                this._webgpuReason = `WebGPU 提交失败：${this._lastError}`;
                this._fallbackReason = this._webgpuReason;
                this._scheduleFallback();
                return false;
            }
            this._emitStatus();
            throw e;
        }
    }

    /** 销毁当前后端并释放 GPU 资源/事件监听。 */
    destroy(): void
    {
        if (this._destroyed) return;
        this._destroyed = true;
        this._disposeInstance(this._instance);
        this._instance = null;
    }

    private _scheduleFallback(): void
    {
        if (this._fallbackScheduled || this._destroyed) return;
        this._fallbackScheduled = true;
        void Promise.resolve().then(async () =>
        {
            this._fallbackScheduled = false;
            if (this._destroyed) return;
            // 回退到 WebGL，偏好保持 auto（避免反复尝试失败的 WebGPU）
            this._preference = 'auto';
            try
            {
                await this._switchKind('webgl');
            }
            catch (e)
            {
                this._lastError = errorMessage(e);
            }
            this._emitStatus();
        });
    }

    private async _probeWebGPUAsync(): Promise<void>
    {
        const r = await probeWebGPU();
        if (this._destroyed) return;
        this._webgpuAvailable = r.ok;
        this._webgpuReason = r.reason;
        this._emitStatus();
    }

    private _emitStatus(): void
    {
        try { this._options.onStatusChange?.(this.status); } catch { /* ignore */ }
    }

    private _createCanvasContext(canvas: HTMLCanvasElement): Feng3DWebGL
    {
        const requested = this._options.webglVersion ?? 'auto';
        const webGLcontextId = requested === 1 ? 'webgl' : requested === 2 ? 'webgl2' : undefined;

        return new Feng3DWebGL({
            canvasId: canvas,
            webGLcontextId,
            webGLContextAttributes: this._webglContextAttributes,
        } as never);
    }

    private async _activateInitial(kind: RenderBackendKind, fallbackReason: string): Promise<void>
    {
        if (kind === 'webgl')
        {
            const webgl = this._createCanvasContext(this._canvas);
            this._instance = { kind: 'webgl', webgl };
            this._kind = 'webgl';
            this._webglAvailable = true;
            this._capabilities = getWebGLRenderCapabilities(webgl.capabilities);
            forwardRenderer.batchingEnabled = false;
        }
        else
        {
            const webgpu = new WebGPU();
            try
            {
                await webgpu.init();
            }
            catch (e)
            {
                try { webgpu.destroy?.(); } catch { /* ignore */ }
                throw e;
            }
            this._instance = { kind: 'webgpu', webgpu };
            this._kind = 'webgpu';
            this._webgpuAvailable = true;
            this._webgpuReason = '';
            this._capabilities = WEBGPU_RENDER_CAPABILITIES;
            forwardRenderer.batchingEnabled = true;
        }
        this._fallbackReason = fallbackReason;
        this._generation++;
        // 将 view.canvas 指向当前画布（首次初始化时与原画布一致）
        if (this.view)
        {
            try { (reactive(this.view as never) as { canvas: HTMLCanvasElement }).canvas = this._canvas; } catch { /* ignore */ }
        }
        this._emitStatus();
    }

    private async _createInstanceFor(kind: RenderBackendKind, canvas: HTMLCanvasElement): Promise<BackendInstance>
    {
        if (kind === 'webgl')
        {
            const webgl = this._createCanvasContext(canvas);
            this._capabilities = getWebGLRenderCapabilities(webgl.capabilities);

            return { kind: 'webgl', webgl };
        }
        const support = checkWebGPUSupport();
        if (!support.ok) throw new Error(support.reason);
        const webgpu = new WebGPU();
        await webgpu.init();
        this._capabilities = WEBGPU_RENDER_CAPABILITIES;

        return { kind: 'webgpu', webgpu };
    }

    private async _renderFirstFrame(instance: BackendInstance, submit: unknown): Promise<void>
    {
        if (instance.kind === 'webgl')
        {
            instance.webgl!.submit(submit as never);
            try { instance.webgl!.gl.finish(); } catch { /* ignore */ }
        }
        else
        {
            instance.webgpu!.submit(submit as never);
            const device = (instance.webgpu as unknown as { device?: GPUDevice }).device;
            if (device?.queue?.onSubmittedWorkDone)
            {
                await device.queue.onSubmittedWorkDone();
            }
        }
    }

    private _disposeInstance(instance: BackendInstance | null): void
    {
        if (!instance) return;
        try
        {
            if (instance.webgl) instance.webgl.destroy();
            if (instance.webgpu) instance.webgpu.destroy?.();
        }
        catch { /* ignore */ }
    }

    private _createReplacementCanvas(oldCanvas: HTMLCanvasElement): { canvas: HTMLCanvasElement; restoreStyle: () => void }
    {
        const canvas = document.createElement('canvas');
        for (const attr of Array.from(oldCanvas.attributes))
        {
            if (attr.name === 'id') continue;
            try { canvas.setAttribute(attr.name, attr.value); } catch { /* ignore */ }
        }
        if (oldCanvas.width > 0) canvas.width = oldCanvas.width;
        if (oldCanvas.height > 0) canvas.height = oldCanvas.height;
        const originalStyle = canvas.style.cssText;
        const rect = oldCanvas.getBoundingClientRect();
        // 先叠在原位置离屏预热首帧，避免切换瞬间黑屏/布局跳动
        canvas.style.position = 'fixed';
        canvas.style.left = `${rect.left}px`;
        canvas.style.top = `${rect.top}px`;
        canvas.style.width = `${rect.width}px`;
        canvas.style.height = `${rect.height}px`;
        canvas.style.visibility = 'hidden';
        canvas.style.pointerEvents = 'none';
        canvas.style.zIndex = oldCanvas.style.zIndex || '1';
        const parent = oldCanvas.parentElement ?? this._container ?? document.body;
        parent.insertBefore(canvas, oldCanvas);
        return {
            canvas,
            restoreStyle: () =>
            {
                canvas.style.cssText = originalStyle;
            },
        };
    }

    private async _switchKind(target: RenderBackendKind): Promise<void>
    {
        if (this._destroyed) throw new Error('RenderBackend 已销毁');
        this._switching = true;
        const oldCanvas = this._canvas;
        const oldInstance = this._instance;
        const viewReactive = this.view ? reactive(this.view as never) as { canvas: HTMLCanvasElement | string } : null;
        const previousViewCanvas = viewReactive ? viewReactive.canvas : undefined;
        let replacement: { canvas: HTMLCanvasElement; restoreStyle: () => void } | null = null;
        let newInstance: BackendInstance | null = null;

        try
        {
            replacement = this._createReplacementCanvas(oldCanvas);
            const newCanvas = replacement.canvas;
            if (viewReactive) viewReactive.canvas = newCanvas;

            newInstance = await this._createInstanceFor(target, newCanvas);

            // 先切换合批开关再取 submit：WebGL 关闭 ForwardBatch 实例化派生管线（该管线仅含 WGSL），
            // 否则从 WebGPU 切回 WebGL 会拿到缓存的合批管线导致片段着色器缺失 GLSL。
            const previousBatching = forwardRenderer.batchingEnabled;
            forwardRenderer.batchingEnabled = target === 'webgpu';

            let submit: unknown;
            let renderFailed: unknown = null;
            try
            {
                // 触发一次新的 submit 计算，在隐藏的新画布上完成首帧渲染
                if (this.view)
                {
                    submit = (logic(this.view) as unknown as { submit: unknown }).submit;
                }
                if (submit === undefined)
                {
                    throw new Error('切换后端时无法从 View 获取 submit');
                }
                await this._renderFirstFrame(newInstance, submit);
            }
            catch (e)
            {
                renderFailed = e;
            }
            if (renderFailed !== null)
            {
                forwardRenderer.batchingEnabled = previousBatching;
                // 重新计算 submit 前先恢复 view.canvas（旧后端仍在用）
                if (viewReactive) viewReactive.canvas = previousViewCanvas ?? oldCanvas;
                throw renderFailed;
            }

            // 首帧就绪：替换显示
            replacement.restoreStyle();
            replacement.canvas.style.visibility = '';
            replacement.canvas.style.pointerEvents = '';
            if (oldCanvas.parentElement)
            {
                oldCanvas.parentElement.removeChild(oldCanvas);
            }

            const oldCreated = oldInstance;
            this._instance = newInstance;
            this._kind = target;
            this._canvas = replacement.canvas;
            this._container = replacement.canvas.parentElement ?? this._container;
            this._webglAvailable = target === 'webgl' ? true : this._webglAvailable;
            this._switchCount++;
            this._generation++;
            this._webglAvailable = true;
            this._disposeInstance(oldCreated);
            replacement = null; // 已转正，不再清理
            newInstance = null;

            this._switching = false;

            try
            {
                this._options.onCanvasChange?.(this._canvas, {
                    oldCanvas,
                    backend: this._kind,
                    preference: this._preference,
                    fallbackReason: this._fallbackReason,
                });
            }
            catch { /* ignore */ }
            this._emitStatus();

            // 等待一个显示帧，确保新画布已上屏
            if (typeof requestAnimationFrame === 'function')
            {
                await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
            }
        }
        catch (e)
        {
            // 切换失败：清理新画布，恢复旧画布与旧后端
            if (viewReactive && previousViewCanvas !== undefined) viewReactive.canvas = previousViewCanvas;
            try { this._disposeInstance(newInstance); } catch { /* ignore */ }
            if (replacement?.canvas.parentElement)
            {
                replacement.canvas.parentElement.removeChild(replacement.canvas);
            }
            if (oldInstance)
            {
                forwardRenderer.batchingEnabled = oldInstance.kind === 'webgpu';
            }
            this._switching = false;
            throw e;
        }
    }
}
