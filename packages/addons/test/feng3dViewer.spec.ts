import { afterEach, describe, expect, it, vi } from 'vitest';

// 必须先于 feng3d barrel：补齐 Node 下缺失的浏览器 / WebGPU 全局
import './browser-stub';

import type { Object3D } from 'feng3d';
import {
    createViewerScene,
    defineFeng3dViewer,
    FENG3D_VIEWER_DEFAULT_HEIGHT,
    FENG3D_VIEWER_DEFAULT_WIDTH,
    FENG3D_VIEWER_TAG,
    Feng3dViewerElement,
    loadViewerSource,
    parseViewerOptions,
} from '../src/viewer';

/**
 * `<feng3d-viewer>` 回归测试（issue #125）。
 *
 * 覆盖三件事：
 * 1. 属性解析（默认值 / 合法值 / 非法值回退）与自定义元素注册（幂等）；
 * 2. 场景装配（取景 / auto-rotate / 帧回调）与销毁（注销帧回调、递归释放、幂等）；
 * 3. `src` 分流（场景 JSON / glTF JSON / HTTP 失败 / 非法内容）。
 *
 * 元素本身在 Node 下退化为空基类（见 `Feng3dViewerElement.ts` 的 `getHTMLElementBase`），
 * 因此这里只测「注册 / 释放」这类不需要真实 DOM 的部分；真实渲染由示例页的 headless
 * Playwright 验收覆盖。
 */

afterEach(() =>
{
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

/** 构造一个带 `MeshRenderer` 的最小内容根节点 */
function createCubeRoot(name = 'cube'): Object3D
{
    return {
        __type__: 'Object3D',
        name,
        components: [{
            __type__: 'MeshRenderer',
            geometry: { __type__: 'CubeGeometry' },
        }],
    };
}

describe('parseViewerOptions', () =>
{
    it('缺省时使用 300×300、不旋转、src 为 null', () =>
    {
        const options = parseViewerOptions({ getAttribute: () => null });

        expect(options).toEqual({
            src: null,
            width: FENG3D_VIEWER_DEFAULT_WIDTH,
            height: FENG3D_VIEWER_DEFAULT_HEIGHT,
            autoRotate: false,
        });
        expect(FENG3D_VIEWER_DEFAULT_WIDTH).toBe(300);
        expect(FENG3D_VIEWER_DEFAULT_HEIGHT).toBe(300);
    });

    it('解析 src / 尺寸（兼容 px 后缀）/ 布尔属性', () =>
    {
        const values: Record<string, string> = {
            'src': '  /models/a.glb  ',
            'width': '640px',
            'height': '480',
            'auto-rotate': '',
        };
        const options = parseViewerOptions({ getAttribute: (name) => values[name] ?? null });

        expect(options).toEqual({ src: '/models/a.glb', width: 640, height: 480, autoRotate: true });
    });

    it('非法尺寸回退默认值、空 src 视为未设置', () =>
    {
        const values: Record<string, string> = {
            'src': '   ',
            'width': '-10',
            'height': 'abc',
        };
        const options = parseViewerOptions({ getAttribute: (name) => values[name] ?? null });

        expect(options.width).toBe(FENG3D_VIEWER_DEFAULT_WIDTH);
        expect(options.height).toBe(FENG3D_VIEWER_DEFAULT_HEIGHT);
        expect(options.src).toBe(null);
    });

    it('auto-rotate 显式假值关闭、其它值开启', () =>
    {
        for (const text of ['false', ' FALSE ', '0', 'off', 'no'])
        {
            expect(parseViewerOptions({ getAttribute: () => text }).autoRotate).toBe(false);
        }
        for (const text of ['', 'true', 'yes', 'auto-rotate'])
        {
            expect(parseViewerOptions({ getAttribute: () => text }).autoRotate).toBe(true);
        }
    });
});

describe('defineFeng3dViewer', () =>
{
    it('注册标签名且幂等', () =>
    {
        const registry = new FakeCustomElementRegistry();
        const customElementRegistry = registry as unknown as CustomElementRegistry;

        expect(defineFeng3dViewer(customElementRegistry)).toBe(true);
        expect(registry.get(FENG3D_VIEWER_TAG)).toBe(Feng3dViewerElement);
        expect(defineFeng3dViewer(customElementRegistry)).toBe(false);
        expect(registry.defineCount).toBe(1);
    });

    it('元素声明了要观察的属性', () =>
    {
        expect(Feng3dViewerElement.observedAttributes).toEqual(['src', 'width', 'height', 'auto-rotate']);
    });
});

describe('createViewerScene', () =>
{
    it('auto-rotate 关闭：内容直接挂到舞台，帧回调只提交渲染', () =>
    {
        const frame = createFakeFrame();
        const render = vi.fn();
        const root = createCubeRoot();
        const scene = createViewerScene({
            canvas: {} as HTMLCanvasElement,
            root,
            autoRotate: false,
            aspect: 4 / 3,
            render,
            onFrame: frame.registrar,
        });

        expect(scene.rotator).toBe(null);
        expect(scene.view.root.children).toContain(root);
        expect(scene.view.root.children).toContain(scene.camera);

        frame.call(16);

        expect(render).toHaveBeenCalledTimes(1);
        expect(render.mock.calls[0][0]).toBe(scene.viewLogic);

        scene.dispose();
    });

    it('auto-rotate 开启：内容挂在旋转节点下，每帧累加 rotation.y', () =>
    {
        const frame = createFakeFrame();
        const render = vi.fn();
        const root = createCubeRoot();
        const scene = createViewerScene({
            canvas: {} as HTMLCanvasElement,
            root,
            autoRotate: true,
            aspect: 1,
            render,
            onFrame: frame.registrar,
        });

        expect(scene.rotator).not.toBe(null);
        expect(scene.rotator!.children).toContain(root);

        const rotation = scene.rotator!.rotation!;
        frame.call(1000);

        expect(rotation.y).toBeGreaterThan(0.4);
        expect(render).toHaveBeenCalledTimes(1);

        scene.dispose();
    });

    it('按内容包围盒把相机放到内容前方（取景结果有限且非零）', () =>
    {
        const frame = createFakeFrame();
        const scene = createViewerScene({
            canvas: {} as HTMLCanvasElement,
            root: createCubeRoot('framed-cube'),
            autoRotate: false,
            aspect: 1,
            render: () => { /* no-op */ },
            onFrame: frame.registrar,
        });

        const position = scene.camera.position!;
        expect(Number.isFinite(position.x)).toBe(true);
        expect(Number.isFinite(position.y)).toBe(true);
        expect(position.z).toBeGreaterThan(0);

        scene.dispose();
    });

    it('dispose：注销帧回调、递归释放场景树，且幂等', () =>
    {
        const frame = createFakeFrame();
        const scene = createViewerScene({
            canvas: {} as HTMLCanvasElement,
            root: createCubeRoot(),
            autoRotate: false,
            aspect: 1,
            render: () => { /* no-op */ },
            onFrame: frame.registrar,
        });

        expect(scene.disposed).toBe(false);

        scene.dispose();

        expect(scene.disposed).toBe(true);
        expect(frame.removeCount).toBe(1);
        expect(scene.view.root.children?.length ?? 0).toBe(0);

        scene.dispose();

        expect(frame.removeCount).toBe(1);
    });
});

describe('Feng3dViewerElement 释放', () =>
{
    it('dispose 释放注入的场景与 GPU 设备，且幂等', () =>
    {
        const element = new Feng3dViewerElement();
        const scene = { dispose: vi.fn() };
        const webgpu = { destroy: vi.fn() };
        const internals = element as unknown as {
            _scene: unknown;
            _webgpu: unknown;
        };

        internals._scene = scene;
        internals._webgpu = webgpu;

        element.dispose();
        element.dispose();

        expect(scene.dispose).toHaveBeenCalledTimes(1);
        expect(webgpu.destroy).toHaveBeenCalledTimes(1);
        expect(element.scene).toBe(null);
    });
});

describe('loadViewerSource', () =>
{
    it('场景 JSON 交给 serialization 还原为 Object3D', async () =>
    {
        stubFetch({
            ok: true,
            status: 200,
            statusText: 'OK',
            text: async () => JSON.stringify({
                __type__: 'Object3D',
                name: 'scene-root',
                children: [],
            }),
        });

        const source = await loadViewerSource('/scenes/demo.f.scene.json');

        expect(source.kind).toBe('scene');
        expect(source.root.__type__).toBe('Object3D');
        expect(source.root.name).toBe('scene-root');
    });

    it('.gltf 后缀走 glTF 加载器（自包含文档）', async () =>
    {
        stubFetch({
            ok: true,
            status: 200,
            statusText: 'OK',
            arrayBuffer: async () => new TextEncoder().encode(JSON.stringify({
                asset: { version: '2.0' },
                scenes: [{ nodes: [0] }],
                nodes: [{ name: 'node-0' }],
            })).buffer,
        });

        const source = await loadViewerSource('/models/minimal.gltf');

        expect(source.kind).toBe('model');
        expect(source.root.__type__).toBe('Object3D');
    });

    it('.json 后缀的 glTF 文档按 glTF 解析', async () =>
    {
        stubFetch({
            ok: true,
            status: 200,
            statusText: 'OK',
            text: async () => JSON.stringify({
                asset: { version: '2.0' },
                scenes: [{ nodes: [0] }],
                nodes: [{ name: 'node-0' }],
            }),
        });

        const source = await loadViewerSource('/models/minimal.json');

        expect(source.kind).toBe('model');
    });

    it('HTTP 失败时抛出带状态码的错误', async () =>
    {
        stubFetch({
            ok: false,
            status: 404,
            statusText: 'Not Found',
            text: async () => '',
        });

        await expect(loadViewerSource('/missing.scene.json')).rejects.toThrow(/HTTP 404/);
    });

    it('非法 JSON 与非法内容都抛出可读错误', async () =>
    {
        stubFetch({
            ok: true,
            status: 200,
            statusText: 'OK',
            text: async () => 'not-json',
        });
        await expect(loadViewerSource('/broken.json')).rejects.toThrow(/不是合法 JSON/);

        stubFetch({
            ok: true,
            status: 200,
            statusText: 'OK',
            text: async () => JSON.stringify({ foo: 1 }),
        });
        await expect(loadViewerSource('/wrong.json')).rejects.toThrow(/不是有效的 feng3d 场景/);
    });
});

/** 假的自定义元素注册表 */
class FakeCustomElementRegistry
{
    private readonly _elements = new Map<string, unknown>();

    defineCount = 0;

    get(name: string): unknown
    {
        return this._elements.get(name);
    }

    define(name: string, constructor: unknown): void
    {
        this.defineCount++;
        this._elements.set(name, constructor);
    }
}

/** 假帧循环：捕获回调，记录注销次数 */
function createFakeFrame()
{
    let callback: ((interval: number) => void) | null = null;
    let removeCount = 0;

    return {
        registrar: (cb: (interval: number) => void) =>
        {
            callback = cb;

            return () => { removeCount++; };
        },
        call(interval: number): void
        {
            callback?.(interval);
        },
        get removeCount()
        {
            return removeCount;
        },
    };
}

/** 只实现被测代码用到的 fetch 响应字段 */
function stubFetch(response: {
    readonly ok: boolean;
    readonly status: number;
    readonly statusText: string;
    readonly text?: () => Promise<string>;
    readonly arrayBuffer?: () => Promise<ArrayBuffer>;
}): void
{
    vi.stubGlobal('fetch', vi.fn(async () => response));
}
