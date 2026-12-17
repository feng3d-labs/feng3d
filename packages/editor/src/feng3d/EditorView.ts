import { box3GetCenter, box3GetSize, ReadRS } from 'feng3d';
import type { ComponentLogic } from 'feng3d';
import type { Camera, Color4, Object3D, PerspectiveCamera, Ray3, Scene, Stats, View, ViewLogic } from 'feng3d';
import { logic, logicOrThrow as getLogicOrThrow, markMutation, mat4Identity, mat4SetRotation, mat4TransformVector3, reactive, ticker, Vector3 } from 'feng3d';
import { initEditorWebGPU } from './editorWebGPU';
import type { ReadPixels, Submit, TextureView, WebGPU } from '@feng3d/webgpu';
import type { EditorComponent } from './EditorComponent';
import { setActiveEditorView } from './editorViewRegistry';
import { hierarchy } from './hierarchy/Hierarchy';
import type { VirtualMeshAsset, VirtualMeshRenderer } from '@feng3d/virtual-mesh';
import { resolveVirtualMeshAssetReference } from '../assets/virtualMeshProject';
import {
    createVirtualMeshViewportController,
    type VirtualMeshViewportController,
    type VirtualMeshViewportSnapshot,
} from './virtualMeshViewport';

/** 角度 → 弧度 */
const DEG2RAD = Math.PI / 180;

/**
 * 编辑器视图。
 *
 * 迁移自旧写法 `class EditorView extends View`：主仓 `View` **已是纯数据 interface**
 * （运行时无值），`class X extends View` 会在**模块加载期**抛
 * `TypeError: Class extends value undefined`，导致整个模块图加载失败。
 *
 * 现按新范式实现（与 `Feng3dScreenShotRenderer` 同构）：
 * - `view`：纯数据 `{ __type__: 'View', canvas, root }`，`root` 即 {@link EditorView.root}；
 * - `viewLogic`：`logic(view)` 得到的渲染链入口，每帧读 `viewLogic.submit`；
 * - 渲染循环：`start()` 里 `ticker.onframe(...)` → `webgpu.submit(viewLogic.submit)`。
 *
 * **视图根的数据组织**（由调用方 `SceneView` 在构造后写入，随后 `logic(root)` 触发挂载）：
 * - `root.components`：视图 `Scene` 组件（渲染背景 / 环境光，`ViewLogic` 从 root 自身解析）；
 * - `root.children`：编辑器相机（**必须排在第一位**，`ViewLogic` 取子树第一个 Camera）、
 *   编辑器场景对象（网格 / 工具）、游戏场景对象。
 *
 * 游戏场景对象作为**子级**而非视图根本身，使游戏场景树保持干净：层级面板与
 * `保存场景`（序列化 `hierarchy.rootnode.object3D`）都不会带出编辑器对象。
 */
export class EditorView
{
    /**
     * 兼容旧 `View` 的类型判别字段。
     */
    readonly __type__ = 'View';

    /** 宿主画布 */
    readonly canvas: HTMLCanvasElement | string;

    /** 视图根 Object3D（渲染入口，见类注释的数据组织约定） */
    readonly root: Object3D;

    /** 编辑器相机（由 SceneView 注入） */
    camera: Camera | null = null;

    /** 当前游戏场景（由 SceneView 经 `EditorData` 同步） */
    scene: Scene | null = null;

    /** 编辑器场景（仅编辑器存在的对象：灯光图标、操作工具等） */
    editorScene: Scene | null = null;

    /** 编辑器模块组件（图标跟随逻辑） */
    editorComponent: EditorComponent | null = null;

    /** 编辑器模块组件的 logic */
    editorComponentLogic: ComponentLogic | null = null;

    /** Stats 实例（可选，由 SceneView 设置） */
    statsInstance: unknown;

    /** 线框颜色（画布上的选中对象线框） */
    readonly wireframeColor: Color4 = { __type__: 'Color4', r: 125 / 255, g: 176 / 255, b: 250 / 255, a: 1 };

    /**
     * 鼠标射线。
     *
     * TODO(P1 API 迁移)：旧 `View.render()` 每帧写入；新范式下改为按需现算——
     * `logic(cameraObject).local2world` + `logic(camera).getRay3D(ndcX, ndcY)`，
     * NDC 由 {@link EditorView.viewRect} 换算。拾取恢复前保持 null。
     */
    mouseRay3D: unknown = null;

    /** 选中对象（编辑器场景拾取结果） */
    selectedObject: { __type__?: string } | null = null;

    /** 纯数据视图（首次读取时构造，此时 root 必须已是最终形态） */
    #view: View | null = null;

    /** 视图 logic（渲染链入口） */
    #viewLogic: ViewLogic | null = null;

    /** WebGPU 实例（初始化完成前为 null，`render()` 跳过提交） */
    #webgpu: WebGPU | null = null;

    /** WebGPU 初始化 Promise（去重，避免每帧重复创建设备；resolve 后仍可通过 #webgpu 读取结果） */
    #webgpuInit: Promise<void> | null = null;

    /** WebGPU 初始化失败原因（成功后为 null） */
    #webgpuError: string | null = null;

    /** 主场景共享深度附件（懒创建，随视图销毁重置） */
    #overlayDepthTarget: { readonly view: TextureView; readonly hasStencil: boolean } | null = null;

    /** 每帧渲染回调（`start()` / `stop()` 配对） */
    #frame: (() => void) | null = null;

    /** 设备不可用的降级提示是否已记录（恢复后复位，避免每帧刷屏） */
    #deviceLostLogged = false;

    /** 主视口虚拟几何控制器（懒创建；随视图销毁释放） */
    #vmViewport: VirtualMeshViewportController | null = null;

    /** 组合提交对象（主视口 pass + 各虚拟几何组件 pass；引用稳定供按需呈现版本比较） */
    #compositeSubmit: Submit | null = null;

    /**
     * @param canvas 宿主画布
     */
    constructor(canvas?: HTMLCanvasElement | string)
    {
        this.canvas = canvas ?? document.createElement('canvas');
        // 视图根：调用方随后写入视图 Scene 组件与各子对象（见类注释）
        this.root = {
            __type__: 'Object3D',
            name: 'editorViewRoot',
            components: [],
            children: [],
        };

        // 登记为「当前编辑器视图」：非 Vue 模块（AI 桥接等）需要拿到它做主视图截帧
        setActiveEditorView(this);
    }

    /**
     * WebGPU 实例（**诊断用**：未初始化完成时为 null）。
     *
     * 为什么要公开：设备丢失（GPU 进程崩溃、驱动重置、被主动 `device.destroy()`）之后要能回答
     * "现在到底还有没有可用设备、渲染循环还在提交什么"——否则只能靠日志猜（issue #154）。
     * 只读暴露引用，不提供任何写入路径。
     */
    get webgpu(): WebGPU | null
    {
        return this.#webgpu;
    }

    /** 纯数据视图（`logic(view)` 的输入） */
    get view(): View
    {
        this.#view ||= { __type__: 'View', canvas: this.canvas, root: this.root };

        return this.#view;
    }

    /** 视图 logic（渲染链由响应式提交链承载） */
    get viewLogic(): ViewLogic
    {
        this.#viewLogic ||= getLogicOrThrow(this.view);

        return this.#viewLogic;
    }

    /** 视图场景（`ViewLogic` 从 root 自身组件解析出的 Scene） */
    get viewScene(): Scene | null
    {
        return getLogicOrThrow(this.root).getComponent<Scene>('Scene') ?? null;
    }

    /** 主视口虚拟几何控制器（按需创建；场景中无 `VirtualMeshRenderer` 时零渲染开销） */
    get virtualMeshViewport(): VirtualMeshViewportController
    {
        if (!this.#vmViewport)
        {
            const canvas = this.canvas;
            const isElement = typeof canvas !== 'string';
            const canvasElement = isElement
                ? canvas as HTMLCanvasElement
                : (document.getElementById(canvas) as HTMLCanvasElement);
            this.#vmViewport = createVirtualMeshViewportController({
                canvas: canvasElement,
                getMainCamera: () => this.camera,
                getScene: () => this.scene,
                resolveAssetUrl: (assetUrl) => resolveVirtualMeshAssetReference({ __type__: 'VirtualMeshAsset', assetUrl }).then((r) => r.runtimeUrl),
                // Phase C：支持 assetId 间接引用（编辑器资源系统 → 描述 .meta/描述内 assetId 回退）
                resolveAssetReference: (asset) => resolveVirtualMeshAssetReference(asset, undefined, { resolveAssetById: resolveEditorVirtualMeshAssetById }),
                // Phase C：与主场景主 pass 共享深度附件（depth24plus-stencil8，load 复用，不清理场景深度）
                getOverlayDepth: () => this.#getOverlayDepthTarget(),
            });
        }

        return this.#vmViewport;
    }

    /** 主场景共享深度附件（懒创建；同一深度纹理数据对象 → 同一 GPU 深度纹理） */
    #getOverlayDepthTarget(): { readonly view: TextureView; readonly hasStencil: boolean }
    {
        if (!this.#overlayDepthTarget)
        {
            this.#overlayDepthTarget = {
                view: { texture: this.viewLogic.depthTexture },
                hasStencil: true,
            };
        }

        return this.#overlayDepthTarget;
    }

    /** 读取主视口虚拟几何状态快照（面板/调试/验收） */
    getVirtualMeshViewportSnapshot(): VirtualMeshViewportSnapshot
    {
        if (!this.#vmViewport)
        {
            return {
                webgpuAvailable: Boolean(this.#webgpu?.device),
                active: false,
                entries: [],
                passCount: 0,
                passTypes: [],
                lastError: null,
                sharedAssetCache: null,
                sceneLighting: null,
                sharedTextureCount: 0,
                gpuStatsReadbacks: 0,
            };
        }

        return this.#vmViewport.getSnapshot();
    }

    /** 等待指定虚拟几何组件在主视口加载完成（验收/调试） */
    waitForVirtualMeshComponent(component: VirtualMeshRenderer, timeoutMs?: number): Promise<boolean>
    {
        return this.#vmViewport ? this.#vmViewport.waitForComponent(component, timeoutMs) : Promise.resolve(false);
    }

    /** 释放主视口虚拟几何运行时与渲染循环（宿主/场景视图卸载时调用，幂等） */
    dispose(): void
    {
        this.stop();
        this.#vmViewport?.dispose();
        this.#vmViewport = null;
        this.#compositeSubmit = null;
        this.#overlayDepthTarget = null;
    }

    /**
     * 视图矩形（屏幕坐标）。
     *
     * 旧 `View.viewRect` 的等价物：编辑器鼠标交互（旋转 / 拖拽场景相机）按它换算位移。
     */
    get viewRect(): { x: number, y: number, width: number, height: number }
    {
        const canvas = typeof this.canvas === 'string'
            ? document.getElementById(this.canvas) as HTMLCanvasElement | null
            : this.canvas;
        const rect = canvas?.getBoundingClientRect();

        return {
            x: rect?.left ?? 0,
            y: rect?.top ?? 0,
            width: rect?.width ?? 0,
            height: rect?.height ?? 0,
        };
    }

    /**
     * 同步画布显示尺寸。
     *
     * 渲染分辨率由 `ViewLogic` 每帧按 `canvas.clientWidth/Height` 同步，这里只写 CSS 尺寸
     * （宿主布局给了 0 尺寸时兜底）。
     *
     * @param width 显示宽度（像素）
     * @param height 显示高度（像素）
     */
    setSize(width: number, height: number): void
    {
        if (typeof this.canvas === 'string') return;

        this.canvas.style.width = `${width}px`;
        this.canvas.style.height = `${height}px`;
    }

    /** WebGPU 初始化失败原因（成功后为 null；无 WebGPU 环境下有可读说明） */
    get webgpuError(): string | null
    {
        return this.#webgpuError;
    }

    /**
     * 等待主视图 WebGPU 设备初始化完成（供预览等附属视图复用同一设备）。
     *
     * 初始化尚未开始时启动它；设备就绪返回实例，无 WebGPU/初始化失败/超时返回 null。
     *
     * @param timeoutMs 超时毫秒（缺省 5000；<= 0 表示不设超时）
     */
    waitForWebGPU(timeoutMs = 5000): Promise<WebGPU | null>
    {
        this.#ensureWebGPU();
        const ready = () => (this.#webgpu && this.#webgpu.device && !this.#webgpu.deviceLost ? this.#webgpu : null);
        const current = ready();

        if (current) return Promise.resolve(current);
        const init = this.#webgpuInit;

        if (!init) return Promise.resolve(null);
        if (timeoutMs <= 0) return init.then(ready);
        return new Promise<WebGPU | null>((resolve) =>
        {
            let settled = false;
            const finish = (value: WebGPU | null) =>
            {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve(value);
            };
            const timer = setTimeout(() => finish(ready()), timeoutMs);

            init.then(() => finish(ready()), () => finish(null));
        });
    }

    /** 启动渲染循环（每帧提交一次视图） */
    start(): void
    {
        if (this.#frame) return;

        this.#ensureWebGPU();
        const frame = () => { this.render(); };
        this.#frame = frame;
        ticker.onframe(frame);
    }

    /** 停止渲染循环 */
    stop(): void
    {
        if (!this.#frame) return;

        ticker.offframe(this.#frame);
        this.#frame = null;
    }

    /** WebGPU 懒初始化（统一走 editorWebGPU；失败只记录一次；渲染循环继续运行但不提交） */
    #ensureWebGPU(): void
    {
        if (this.#webgpuInit) return;

        this.#webgpuInit = initEditorWebGPU({ canvasId: this.canvas }).then((result) =>
        {
            if (result.ok && result.webgpu)
            {
                this.#webgpu = result.webgpu;
                this.#webgpuError = null;

                return;
            }
            this.#webgpuError = result.message ?? 'WebGPU 初始化失败';
            console.error('[EditorView] WebGPU 初始化失败：', this.#webgpuError);
        });
    }

    /**
     * 提交一个附属视图（复用编辑器已初始化的 WebGPU 设备）。
     *
     * 供编辑器内的独立小视图（如右上角场景旋转工具）使用，避免为每个小画布各建一个设备；
     * 设备尚未就绪时静默跳过（下一帧再提交）。
     *
     * @param submit 视图提交对象（`viewLogic.submit`）
     */
    submit(submit: Submit): void
    {
        this.#webgpu?.submit(submit);
    }

    /**
     * 绘制场景（每帧由渲染循环调用）。
     *
     * 读取 `viewLogic.submit` 会同步画布尺寸、更新场景并求值响应式渲染链，
     * 返回的 Submit 交 `webgpu.submit` 提交（版本未变时按需跳过）。
     */
    render(): void
    {
        const stats = this.statsInstance as Stats | undefined;
        if (stats) stats.begin();

        try
        {
            // 画布尺寸为 0 时**不要提交**（面板卸载后 canvas 已从 DOM 移除、窗口最小化、display:none）：
            // 此时申请画布纹理会得到 0×0，Dawn 判 "texture size is empty"，而一条错误会连锁出
            // CreateView / BeginRenderPass / Submit 全部失败——实测反复卸载/重建场景视图刷出 90 条
            // 未捕获错误（issue #154 记录的"错误风暴"，无 GPU 环境看不到这一层）。
            // 尺寸恢复后下一帧照常提交（`viewLogic.update` 会把新尺寸同步回响应式源）。
            if (!this.#hasRenderableCanvas()) return;

            // WebGPU 设备丢失 / 重建中：暂停提交并在**首次**给出降级提示（issue #154）。
            // 设备丢失后继续提交只会每帧失败一次，形成错误风暴；`WebGPU` 会在后台
            // 自动重建，重建完成后 `deviceLost` 变回 false，这里随即恢复提交。
            const webgpu = this.#webgpu;
            if (!webgpu) return;
            if (webgpu.deviceLost)
            {
                if (!this.#deviceLostLogged)
                {
                    this.#deviceLostLogged = true;
                    console.error('[EditorView] WebGPU 设备不可用（已丢失或重建中），已暂停提交；设备恢复后自动继续。');
                }

                return;
            }
            this.#deviceLostLogged = false;

            const mainSubmit = this.viewLogic.submit;
            const vmViewport = this.#vmViewport ?? (this.scene && typeof document !== 'undefined' ? this.virtualMeshViewport : null);
            const overlayPasses = vmViewport ? vmViewport.collectPassEncoders(webgpu) : [];

            if (overlayPasses.length > 0)
            {
                // 主视口 pass 之后追加各虚拟几何组件的 cull/shade（运行时 overlay 模式 loadOp:'load' 叠加）
                const composite = this.#getCompositeSubmit();
                const mainPasses = mainSubmit.commandEncoders[0]?.passEncoders ?? [];
                composite.commandEncoders[0]!.passEncoders = [...mainPasses, ...overlayPasses];
                composite.version = mainSubmit.version;
                webgpu.submit(composite);
            }
            else
            {
                webgpu.submit(mainSubmit);
            }
        }
        catch (e)
        {
            console.error('[EditorView] 提交渲染失败：', e);
        }
        finally
        {
            if (stats)
            {
                stats.end();
                stats.update();
            }
        }
    }

    /**
     * 画布是否还有可渲染尺寸。
     *
     * 判据用 canvas 的 **`width`/`height` 属性**（WebGPU 的画布纹理尺寸就是它），
     * 而不是 `clientWidth/clientHeight`：两者可能不一致（视图更新时会把 clientWidth 写进 width）。
     * 0 宽或 0 高时不允许申请画布纹理（`getCurrentTexture` 会报 "texture size is empty"
     * 并污染后续所有命令）。
     */
    #hasRenderableCanvas(): boolean
    {
        const canvas = typeof this.canvas === 'string'
            ? document.getElementById(this.canvas) as HTMLCanvasElement | null
            : this.canvas;

        return Boolean(canvas) && (canvas as HTMLCanvasElement).width > 0 && (canvas as HTMLCanvasElement).height > 0;
    }

    /**
     * 抓取当前主视图的一帧，返回读回的像素。
     *
     * 为什么需要它：WebGPU 画布未开 `preserveDrawingBuffer`，`canvas.toDataURL()` 取不到内容；
     * 而 `webgpu.readPixels` 的 `copyTextureToBuffer` 与渲染命令**在同一队列顺序执行**，
     * 「提交一帧 → 立刻读回」能确定性拿到刚渲染的画面（与资源预览截图同一机制，
     * 见 `Feng3dScreenShotRenderer.render`）。
     *
     * `markMutation()` 不能省：`WebGPU.submit` 对版本号未变的 Submit 会按需跳过，
     * 跳过时画布纹理仍是上一帧 present 的，读回会失效。
     *
     * @returns 读回的像素与格式（`result` / `format`），`copySize` 即画面尺寸
     */
    async captureFrame(): Promise<ReadPixels>
    {
        if (!this.#webgpu) throw new Error('编辑器 WebGPU 尚未初始化完成，请稍后重试');
        // 设备丢失期间不读回：读回的只会是上一帧或失败纹理，静默返回反而会误导调用方。
        if (this.#webgpu.deviceLost) throw new Error('WebGPU 设备不可用（已丢失或重建中），暂时无法截帧');

        const canvas = typeof this.canvas === 'string'
            ? document.getElementById(this.canvas) as HTMLCanvasElement | null
            : this.canvas;
        // 与 Feng3dScreenShotRenderer.render 同序：先取尺寸，再提交，最后读回
        const width = canvas?.clientWidth ?? 0;
        const height = canvas?.clientHeight ?? 0;
        if (!width || !height) throw new Error('场景画布尺寸为 0（视图尚未完成布局？）');

        markMutation();
        const mainSubmit = this.viewLogic.submit;
        const vmViewport = this.#vmViewport ?? (this.scene && typeof document !== 'undefined' ? this.virtualMeshViewport : null);
        const overlayPasses = vmViewport ? vmViewport.collectPassEncoders(this.#webgpu) : [];

        if (overlayPasses.length > 0)
        {
            const composite = this.#getCompositeSubmit();
            const mainPasses = mainSubmit.commandEncoders[0]?.passEncoders ?? [];

            composite.commandEncoders[0]!.passEncoders = [...mainPasses, ...overlayPasses];
            composite.version = undefined;
            this.#webgpu.submit(composite);
        }
        else
        {
            this.#webgpu.submit(mainSubmit);
        }

        const readPixels: ReadPixels = { origin: [0, 0], copySize: [width, height] };
        await this.#webgpu.readPixels(readPixels);

        return readPixels;
    }

    /**
     * 设置编辑器相机朝向（欧拉角，单位弧度）。
     *
     * 与 {@link focusOn} 配合即得到「从指定方向看某个对象」的固定视角：
     * `focusOn` 只调整距离与裁剪面、保留当前朝向，所以必须先设朝向再取景。
     *
     * @param rotation 相机宿主对象的旋转（弧度）
     */
    setCameraRotation(rotation: { x: number, y: number, z: number }): void
    {
        const camera = this.camera as PerspectiveCamera | null;
        if (!camera) throw new Error('编辑器相机尚未就绪（SceneView 还没注入相机）');

        const cameraObject = getLogicOrThrow(camera).entity as Object3D | null;
        if (!cameraObject) throw new Error('编辑器相机没有宿主对象');

        reactive(cameraObject).rotation = { x: rotation.x, y: rotation.y, z: rotation.z };
    }

    /**
     * 同时设置编辑器相机位置与朝向（欧拉角，单位弧度）。
     *
     * 路径式场景数据与活动编辑器相机可能是两个运行时实例；逐帧渲染验收必须写这里，
     * 才能确保后续 `view.probe` 读到的是刚设置的那一帧。
     *
     * @param position 相机宿主对象的位置
     * @param rotation 相机宿主对象的旋转
     */
    setCameraPose(
        position: { x: number, y: number, z: number },
        rotation: { x: number, y: number, z: number },
    ): void
    {
        const camera = this.camera as PerspectiveCamera | null;
        if (!camera) throw new Error('编辑器相机尚未就绪（SceneView 还没注入相机）');

        const cameraObject = getLogicOrThrow(camera).entity as Object3D | null;
        if (!cameraObject) throw new Error('编辑器相机没有宿主对象');

        const r_cameraObject = reactive(cameraObject);
        r_cameraObject.position = { x: position.x, y: position.y, z: position.z };
        r_cameraObject.rotation = { x: rotation.x, y: rotation.y, z: rotation.z };
    }

    /**
     * 把编辑器相机对准指定对象（框住它）。
     *
     * 与 `Feng3dScreenShotRenderer.updateCameraPosition` 用同一套取景算法（包围球 + fov），
     * 区别是作用于**主视图相机**：保留相机当前朝向，只调整距离与裁剪面，因此用户不会"迷失方向"。
     *
     * 与视口导航的关系：导航（用户拖拽）写的是相机宿主对象的变换，是增量式的，
     * 因此这里写入后不会被"弹回"，用户从新位置继续操作。
     *
     * @param object3D 目标对象
     * @param requestedDistance 相机到目标的距离；省略时按包围球自动取景（刚好框住它）。
     *   给更大的值即"退远点看整体"，更小的值看特写——自动取景表达不了这两种意图
     */
    focusOn(object3D: Object3D, requestedDistance?: number): void
    {
        const camera = this.camera as PerspectiveCamera | null;
        if (!camera) throw new Error('编辑器相机尚未就绪（SceneView 还没注入相机）');

        const cameraObject = getLogicOrThrow(camera).entity as Object3D | null;
        if (!cameraObject) throw new Error('编辑器相机没有宿主对象');

        const bounds = getLogicOrThrow(object3D).boundingBox.worldBounds;
        const center = box3GetCenter(bounds);
        const size = box3GetSize(bounds);
        // 包围球半径取半对角线：只取最长边会在目标旋转后露角
        const radius = 0.5 * Math.sqrt((size.x * size.x) + (size.y * size.y) + (size.z * size.z)) || 0.5;

        const fov = (camera.fov ?? 45) * DEG2RAD;
        // 球完全落入垂直视锥：distance = r / sin(fov/2)，乘 1.2 留边距
        const distance = requestedDistance ?? (radius / Math.sin(fov / 2)) * 1.2;

        // 相机前向 = 旋转矩阵 × (0,0,-1)（与 Object3DLogic 的矩阵构造同源，避免欧拉约定差异）
        // 阶段 C-e：`Matrix4x4` 的 class 已删除，链式调用换成「纯数据基准 + 纯函数」
        // （`setRotation` 的 `a` 提供位移与缩放，原 class 形态传的是刚 new 出来的单位矩阵）
        const rotation = getLogicOrThrow(cameraObject).rotation;
        const forward = mat4TransformVector3(
            mat4SetRotation(mat4Identity(), { x: rotation.x, y: rotation.y, z: rotation.z }),
            { x: 0, y: 0, z: -1 });

        const centerX = Number.isFinite(center.x) ? center.x : 0;
        const centerY = Number.isFinite(center.y) ? center.y : 0;
        const centerZ = Number.isFinite(center.z) ? center.z : 0;

        reactive(cameraObject).position = {
            x: centerX - (forward.x * distance),
            y: centerY - (forward.y * distance),
            z: centerZ - (forward.z * distance),
        };

        // 裁剪面随目标尺度自适应（过大被 far 裁掉 / 过小被 near 裁掉）
        reactive(camera).near = Math.max(distance * 0.01, 0.001);
        reactive(camera).far = (distance + radius) * 10;
    }

    /**
     * 把编辑器场景与游戏场景同步到本视图。
     *
     * @param scene 游戏场景
     */
    setScene(scene: Scene | null): void
    {
        this.scene = scene;
        // 渲染树由图结构决定（游戏场景对象是视图根的子级），
        // 这里只需维护编辑器侧引用（EditorComponent 图标跟随等）。
    }

    /**
     * 把编辑器相机与编辑器模块组件同步到本视图。
     *
     * @param camera 编辑器相机
     * @param editorComponent 编辑器模块组件（图标跟随逻辑）
     */
    setEditorContext(camera: Camera | null, editorComponent: EditorComponent | null): void
    {
        this.camera = camera;
        this.editorComponent = editorComponent;
        this.editorComponentLogic = editorComponent ? getLogicOrThrow(editorComponent) as ComponentLogic : null;

        // 经响应式代理写入组件数据字段（数据只读，写入必须走代理）——等价旧写法的
        // `editorComponent.scene = ...` / `editorComponent.editorCamera = ...`，
        // 由 EditorComponentLogic 的 effect 驱动图标创建与相机广播。
        if (editorComponent)
        {
            const r_editorComponent = reactive(editorComponent);
            r_editorComponent.scene = this.scene ?? undefined;
            r_editorComponent.editorCamera = this.camera ?? undefined;
        }
    }

    /**
     * 由屏幕坐标现算鼠标射线（旧 `View.mouseRay3D` 的按需替代）。
     *
     * 屏幕坐标 → GPU 坐标（-1~1，Y 翻转）→ 相机 `getRay3D`；
     * 与 `examples/src/base/MousePickTest.ts` 的换算一致。
     *
     * @param clientX 屏幕 X（client 坐标系）
     * @param clientY 屏幕 Y（client 坐标系）
     * @returns 鼠标射线；相机或视图尺寸缺失时返回 null
     */
    getRay3D(clientX: number, clientY: number): Ray3 | null
    {
        const camera = this.camera as PerspectiveCamera | null;
        if (!camera) return null;

        const rect = this.viewRect;
        if (!rect.width || !rect.height) return null;

        const gx = ((clientX - rect.x) * 2 - rect.width) / rect.width;
        const gy = -((clientY - rect.y) * 2 - rect.height) / rect.height;

        return getLogicOrThrow(camera).getRay3D(gx, gy);
    }

    /** 组合提交对象（主视口 pass + 虚拟几何叠加 pass；单命令编码器） */
    #getCompositeSubmit(): Submit
    {
        if (!this.#compositeSubmit)
        {
            this.#compositeSubmit = { commandEncoders: [{ passEncoders: [] }] };
        }

        return this.#compositeSubmit;
    }

    /** 层级树（同步 `rootObject3D`） */
    get hierarchy(): typeof hierarchy
    {
        return hierarchy;
    }
}

/**
 * 编辑器资源系统按 assetId 查虚拟几何资产描述（`ReadRS.rs` 全局槽位；#1062 Phase C）。
 *
 * `VirtualMeshAssetFile.data` 即 `VirtualMeshAsset` 纯数据（`ObjectAsset` 读写时附带 assetId）。
 * 资源系统未初始化/查无此 id/类型不符时返回 null（调用方继续宿主 `.meta` 扫描或路径回退）。
 */
function resolveEditorVirtualMeshAssetById(assetId: string): VirtualMeshAsset | null
{
    try
    {
        const rs = ReadRS.rs as unknown as {
            getAssetByIdOrNull?: (id: string) => unknown;
            getAssetById?: (id: string) => unknown;
        };
        const file = (rs.getAssetByIdOrNull ? rs.getAssetByIdOrNull(assetId) : undefined) ?? rs.getAssetById?.(assetId);
        const data = (file as { data?: unknown } | null | undefined)?.data;

        if (data && typeof data === 'object' && (data as { __type__?: unknown }).__type__ === 'VirtualMeshAsset')
        {
            return data as VirtualMeshAsset;
        }
    }
    catch
    {
        // 资源系统不可用 → null（回退其它解析途径）
    }

    return null;
}
