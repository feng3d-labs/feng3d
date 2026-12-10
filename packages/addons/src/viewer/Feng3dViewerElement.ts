/**
 * `<feng3d-viewer>` 自定义元素（issue #125）。
 *
 * 用法见 `docs/FENG3D_VIEWER.md`，最小形态：
 * ```html
 * <script type="module">
 *   import { defineFeng3dViewer } from '@feng3d/addons/viewer';
 *   defineFeng3dViewer();
 * </script>
 * <feng3d-viewer src="/model.glb" width="640" height="480" auto-rotate></feng3d-viewer>
 * ```
 *
 * 注册是**显式**的（{@link defineFeng3dViewer}），不在模块顶层调 `customElements.define`：
 * 这符合 R2「零模块级副作用」——import 一个模块不该偷偷改全局自定义元素注册表；
 * 测试里也能用假注册表验证幂等。
 *
 * 元素在 Shadow DOM 内自建 `<canvas>` 与状态层，不污染宿主页面样式；断连时注销
 * `ticker` 帧回调、销毁 WebGPU 设备并递归释放场景树。
 */
import { WebGPU } from '@feng3d/webgpu';
import { loadViewerSource } from './ViewerSource';
import { createViewerScene, type ViewerSceneLogic } from './ViewerScene';
import { parseViewerOptions } from './ViewerOptions';

/** 自定义元素标签名 */
export const FENG3D_VIEWER_TAG = 'feng3d-viewer';

/** 元素触发的事件名 */
export const FENG3D_VIEWER_EVENTS = {
    /** 开始加载（detail：`{ src }`） */
    load: 'feng3d-viewer-load',
    /** 首帧场景装配完成（detail：`{ scene, source }`） */
    ready: 'feng3d-viewer-ready',
    /** 加载 / 初始化失败（detail：`{ error }`） */
    error: 'feng3d-viewer-error',
} as const;

/** 宿主要有尺寸，canvas 才能按 CSS 填满；状态层覆盖在 canvas 上 */
const VIEWER_STYLE = `
:host {
    display: inline-block;
    position: relative;
    overflow: hidden;
    vertical-align: top;
}
canvas {
    display: block;
    width: 100%;
    height: 100%;
}
.feng3d-viewer-status {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    box-sizing: border-box;
    padding: 12px;
    color: #cfd3da;
    background: rgba(18, 20, 24, 0.92);
    font: 13px/1.6 system-ui, -apple-system, "Segoe UI", sans-serif;
    text-align: center;
    white-space: pre-wrap;
    overflow: auto;
}
.feng3d-viewer-status[hidden] {
    display: none;
}
`;

/**
 * 取 `HTMLElement` 基类。
 *
 * 放在函数里而不是模块顶层，是为了让本模块在 Node（vitest / SSR）里也能被 import：
 * 直接 `class X extends HTMLElement` 会在 import 时抛 `ReferenceError`。
 * Node 下退化为空类——元素无法渲染，但属性解析、注册函数与场景装配仍可测试。
 */
function getHTMLElementBase(): typeof HTMLElement
{
    const scope = globalThis as typeof globalThis & { HTMLElement?: typeof HTMLElement };

    return scope.HTMLElement ?? (class { } as unknown as typeof HTMLElement);
}

const HTMLElementBase = getHTMLElementBase();

/**
 * `<feng3d-viewer>` 元素。
 *
 * 属性：
 * - `src`：场景 JSON / `.glb` / `.gltf` 地址（必填）；
 * - `width` / `height`：宿主尺寸（CSS 像素，默认 300 × 300）；
 * - `auto-rotate`：存在即开启自动旋转（显式 `"false"` / `"0"` / `"off"` / `"no"` 关闭）。
 */
export class Feng3dViewerElement extends HTMLElementBase
{
    /** 观察的属性；变化时重新加载或重设尺寸 */
    static get observedAttributes(): string[]
    {
        return ['src', 'width', 'height', 'auto-rotate'];
    }

    /** 当前场景装配结果（加载完成前为 `null`） */
    private _scene: ViewerSceneLogic | null = null;

    /** 当前 WebGPU 实例（释放时 `destroy`） */
    private _webgpu: WebGPU | null = null;

    /** Shadow DOM 根 */
    private _shadow: ShadowRoot | null = null;

    /** 元素内自建的画布 */
    private _canvas: HTMLCanvasElement | null = null;

    /** 状态覆盖层（加载中 / 错误信息） */
    private _status: HTMLDivElement | null = null;

    /**
     * 加载序号：用于丢弃「异步加载过程中属性又变了 / 元素被移除」的过期结果。
     * 每次 `_disposeScene()` 自增。
     */
    private _loadVersion = 0;

    /** 当前场景装配结果（供高级用法读取；销毁后为 `null`） */
    get scene(): ViewerSceneLogic | null
    {
        return this._scene;
    }

    /** 元素进入文档时创建画布并开始加载 */
    connectedCallback(): void
    {
        this._ensureShell();
        void this._load();
    }

    /** 元素离开文档时释放帧回调、GPU 设备与场景树 */
    disconnectedCallback(): void
    {
        this._disposeScene();
    }

    /** 属性变化：`src` / `auto-rotate` 重新加载，`width` / `height` 只重设尺寸 */
    attributeChangedCallback(name: string): void
    {
        if (!this.isConnected) return;

        if (name === 'width' || name === 'height')
        {
            this._applySize();
            return;
        }

        void this._load();
    }

    /** 手动重新加载（`src` 不变时也可用，比如服务端内容更新后） */
    reload(): void
    {
        void this._load();
    }

    /** 释放当前场景；幂等，可安全重复调用 */
    dispose(): void
    {
        this._disposeScene();
    }

    /** 创建 Shadow DOM 壳（画布 + 状态层），并同步尺寸 */
    private _ensureShell(): void
    {
        if (!this._shadow)
        {
            this._shadow = this.attachShadow({ mode: 'open' });

            const style = document.createElement('style');
            style.textContent = VIEWER_STYLE;

            this._canvas = document.createElement('canvas');
            this._status = document.createElement('div');
            this._status.className = 'feng3d-viewer-status';

            this._shadow.append(style, this._canvas, this._status);
        }

        this._applySize();
    }

    /** 把 `width` / `height` 属性同步到宿主尺寸（canvas 由 Shadow 样式填满宿主） */
    private _applySize(): void
    {
        if (!this.style) return;

        const options = parseViewerOptions(this);

        this.style.width = `${options.width}px`;
        this.style.height = `${options.height}px`;
    }

    /** 加载 `src` 并装配场景 */
    private async _load(): Promise<void>
    {
        const canvas = this._canvas;
        if (!canvas) return;

        this._disposeScene();

        const version = this._loadVersion;
        const options = parseViewerOptions(this);

        if (!options.src)
        {
            this._setStatus('缺少 src 属性：请指向场景 JSON 或 glTF / GLB 模型。');
            this._emitError(new Error('feng3d-viewer: 缺少 src 属性'), version);

            return;
        }

        this._applySize();
        this._setStatus('加载中…');
        this.dispatchEvent(new CustomEvent(FENG3D_VIEWER_EVENTS.load, {
            detail: { src: options.src },
            bubbles: true,
            composed: true,
        }));

        try
        {
            const source = await loadViewerSource(options.src);
            if (version !== this._loadVersion) return;

            const webgpu = await new WebGPU().init();
            if (version !== this._loadVersion)
            {
                webgpu.destroy();

                return;
            }
            this._webgpu = webgpu;

            const scene = createViewerScene({
                canvas,
                root: source.root,
                autoRotate: options.autoRotate,
                aspect: options.width / options.height,
                render: (viewLogic) => webgpu.submit(viewLogic.submit),
            });
            if (version !== this._loadVersion)
            {
                scene.dispose();

                return;
            }
            this._scene = scene;

            this._setStatus(null);
            this.dispatchEvent(new CustomEvent(FENG3D_VIEWER_EVENTS.ready, {
                detail: { scene, source },
                bubbles: true,
                composed: true,
            }));
        }
        catch (error)
        {
            if (version !== this._loadVersion) return;

            this._setStatus(error instanceof Error ? error.message : String(error));
            this._emitError(error, version);
            this._disposeScene();
        }
    }

    /** 释放场景 / GPU 设备；自增加载序号使在途加载作废 */
    private _disposeScene(): void
    {
        this._loadVersion++;

        const scene = this._scene;
        this._scene = null;
        scene?.dispose();

        const webgpu = this._webgpu;
        this._webgpu = null;
        webgpu?.destroy();
    }

    /** 更新状态层文案（`null` 隐藏） */
    private _setStatus(message: string | null): void
    {
        if (!this._status) return;

        this._status.hidden = message === null;
        this._status.textContent = message ?? '';
    }

    /** 派发错误事件（带控制台输出，方便页面无监听时排查） */
    private _emitError(error: unknown, version: number): void
    {
        if (version !== this._loadVersion) return;

        console.error('[feng3d-viewer]', error);
        this.dispatchEvent(new CustomEvent(FENG3D_VIEWER_EVENTS.error, {
            detail: { error },
            bubbles: true,
            composed: true,
        }));
    }
}

/**
 * 注册 `<feng3d-viewer>` 自定义元素。
 *
 * 幂等：已注册过（任意来源）时返回 `false`，不重复 `define`。
 * 非浏览器环境（`customElements` 不存在且未传入注册表）返回 `false`。
 *
 * @param registry 自定义元素注册表；缺省取全局 `customElements`（便于测试注入假注册表）
 * @returns 本次是否真正完成注册
 */
export function defineFeng3dViewer(registry?: CustomElementRegistry): boolean
{
    const target = registry ?? (typeof customElements === 'undefined' ? undefined : customElements);
    if (!target) return false;
    if (target.get(FENG3D_VIEWER_TAG)) return false;

    target.define(FENG3D_VIEWER_TAG, Feng3dViewerElement);

    return true;
}
