import { loadViewerSource } from '@feng3d/addons/viewer';
import { box3GetCenter, box3GetSize } from '@feng3d/math';
import { WebGPU } from '@feng3d/webgpu';
import { logicOrThrow, reactive, ticker } from 'feng3d';
import type
{
    Color4,
    Object3D,
    PerspectiveCamera,
    Scene,
    View,
} from 'feng3d';

/** VS Code Webview API 的最小声明。 */
interface VsCodeApi
{
    postMessage(message: unknown): void;
}

declare function acquireVsCodeApi(): VsCodeApi;

const vscode = acquireVsCodeApi();
const viewer = requireElement<HTMLElement>('viewer');
const canvas = requireElement<HTMLCanvasElement>('preview-canvas');
const status = requireElement<HTMLElement>('status');
const resetButton = requireElement<HTMLButtonElement>('reset-view');
const modelUri = viewer.dataset.modelUri ?? '';

/** 页面入口：加载模型、装配纯数据场景并启动帧循环。 */
async function main(): Promise<void>
{
    if (!modelUri) throw new Error('Webview 缺少模型 URI');

    const source = await loadViewerSource(modelUri);
    const camera: PerspectiveCamera = {
        __type__: 'PerspectiveCamera',
        fov: 45,
        aspect: 1,
        near: 0.001,
        far: 100,
    };
    const cameraObject: Object3D = {
        __type__: 'Object3D',
        name: 'preview-camera',
        position: { x: 0, y: 0, z: 5 },
        components: [camera],
        children: [{
            __type__: 'Object3D',
            name: 'preview-light',
            components: [{
                __type__: 'DirectionalLight',
                color: { __type__: 'Color3', r: 1, g: 1, b: 1 },
                intensity: 3,
            }],
        }],
    };
    const background: Color4 = { __type__: 'Color4', r: 0.07, g: 0.08, b: 0.1, a: 1 };
    const ambientColor: Color4 = { __type__: 'Color4', r: 0.55, g: 0.55, b: 0.6, a: 1 };
    const scene: Scene = { __type__: 'Scene', background, ambientColor };
    const view: View = {
        __type__: 'View',
        canvas,
        root: {
            __type__: 'Object3D',
            name: 'preview-root',
            components: [scene],
            children: [cameraObject, source.root],
        },
    };

    const webgpu = await new WebGPU({ canvasId: canvas }).init();
    const viewLogic = logicOrThrow(view);
    const sceneLogic = logicOrThrow(scene);
    const cameraLogic = logicOrThrow(cameraObject);
    const bounds = logicOrThrow(source.root).boundingBox.worldBounds;
    const center = box3GetCenter(bounds);
    const size = box3GetSize(bounds);
    const radius = Math.max(size.x, size.y, size.z) / 2;
    const safeRadius = Number.isFinite(radius) && radius > 0 ? radius : 1;
    const fov = 45;
    const distance = safeRadius / Math.tan(fov * Math.PI / 360) * 1.4;
    const target = { x: center.x, y: center.y, z: center.z };
    const initialState = {
        yaw: 0.18,
        pitch: 0.25,
        distance,
        minDistance: Math.max(safeRadius * 0.05, 0.01),
        maxDistance: Math.max(safeRadius * 100, 100),
    };
    let yaw = initialState.yaw;
    let pitch = initialState.pitch;
    let viewDistance = initialState.distance;

    resizeCanvas();
    applyCameraAspect();
    applyCamera();

    const resizeObserver = new ResizeObserver(() =>
    {
        resizeCanvas();
        applyCameraAspect();
    });
    resizeObserver.observe(canvas);

    const renderFrame = (interval: number): void =>
    {
        sceneLogic.update(interval);
        webgpu.submit(viewLogic.submit);
    };

    resetButton.addEventListener('click', () =>
    {
        yaw = initialState.yaw;
        pitch = initialState.pitch;
        viewDistance = initialState.distance;
        applyCamera();
        applyCameraAspect();
        sceneLogic.update();
        webgpu.submit(viewLogic.submit);
    });

    bindOrbitControls();
    ticker.onframe(renderFrame);
    setStatus(null);
    vscode.postMessage({ type: 'ready', model: viewer.dataset.modelName ?? '' });

    function resizeCanvas(): void
    {
        const ratio = Math.max(window.devicePixelRatio || 1, 1);
        const width = Math.max(Math.round(canvas.clientWidth * ratio), 1);
        const height = Math.max(Math.round(canvas.clientHeight * ratio), 1);

        if (canvas.width !== width) canvas.width = width;
        if (canvas.height !== height) canvas.height = height;
    }

    function applyCameraAspect(): void
    {
        reactive(camera).aspect = canvas.width / Math.max(canvas.height, 1);
    }

    /** 按球坐标把相机放到目标点外，并朝向模型中心。 */
    function applyCamera(): void
    {
        const horizontal = Math.cos(pitch) * viewDistance;

        reactive(cameraObject).position = {
            x: target.x + Math.sin(yaw) * horizontal,
            y: target.y + Math.sin(pitch) * viewDistance,
            z: target.z + Math.cos(yaw) * horizontal,
        };
        cameraLogic.lookAt(target);
    }

    /** 左键/单指旋转，右键拖动平移，滚轮缩放。 */
    function bindOrbitControls(): void
    {
        let activePointer: number | null = null;
        let action: 'rotate' | 'pan' = 'rotate';
        let lastX = 0;
        let lastY = 0;

        canvas.addEventListener('contextmenu', (event) => event.preventDefault());
        canvas.addEventListener('pointerdown', (event) =>
        {
            if (event.button !== 0 && event.button !== 2) return;

            activePointer = event.pointerId;
            action = event.button === 2 ? 'pan' : 'rotate';
            lastX = event.clientX;
            lastY = event.clientY;
            canvas.setPointerCapture(event.pointerId);
        });
        canvas.addEventListener('pointermove', (event) =>
        {
            if (activePointer !== event.pointerId) return;

            const dx = event.clientX - lastX;
            const dy = event.clientY - lastY;
            lastX = event.clientX;
            lastY = event.clientY;

            if (action === 'rotate')
            {
                yaw -= dx * 0.005;
                pitch = Math.max(-1.45, Math.min(1.45, pitch + dy * 0.005));
            }
            else
            {
                const scale = viewDistance * 0.0015;
                target.x -= Math.cos(yaw) * dx * scale;
                target.z += Math.sin(yaw) * dx * scale;
                target.y += dy * scale;
            }

            applyCamera();
        });
        const release = (event: PointerEvent): void =>
        {
            if (activePointer !== event.pointerId) return;

            activePointer = null;
            if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
        };

        canvas.addEventListener('pointerup', release);
        canvas.addEventListener('pointercancel', release);
        canvas.addEventListener('wheel', (event) =>
        {
            event.preventDefault();
            viewDistance = Math.max(
                initialState.minDistance,
                Math.min(initialState.maxDistance, viewDistance * Math.exp(event.deltaY * 0.001)),
            );
            applyCamera();
        }, { passive: false });
    }
}

/** 错误统一展示在 Webview 遮罩，并上报扩展宿主。 */
function reportError(error: unknown): void
{
    const message = error instanceof Error ? error.message : String(error);

    setStatus(message, true);
    vscode.postMessage({ type: 'error', message });
    console.error('[vscode-3dviewer]', error);
}

/** 更新遮罩；`null` 表示隐藏。 */
function setStatus(message: string | null, isError = false): void
{
    status.hidden = message === null;
    status.textContent = message ?? '';
    status.classList.toggle('error', isError);
}

/** 按 id 取必存在元素。 */
function requireElement<T extends HTMLElement>(id: string): T
{
    const element = document.getElementById(id);
    if (!element) throw new Error(`Webview 缺少 #${id}`);

    return element as T;
}

void main().catch(reportError);
