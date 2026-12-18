/**
 * 通用场景导入示例（Phase 1）：任意 glTF 2.0 / GLB（含 KTX2/Basis 贴图）+ VM/VGC/VGM 虚拟几何。
 *
 * URL 参数：
 * - `?gltf=<url>` / `?glb=<url>`：直渲 glTF/GLB（支持 CORS 的公开 URL 或相对示例页路径；
 *   `.gltf` 会自动取回外部 buffer 与贴图，KTX2/Basis 经 `basis_transcoder` 转码为 RGBA8）；
 * - `?vm=<url>` / `?vgc=<url>` / `?vgm=<url>`：加载 `.vgm`/`.vgc` 虚拟几何资产（VM 运行时）；
 * - `?sample=damagedhelmet|flighthelmet|chronographwatch|sponza|large-vm`：Khronos 样例/本地大样例；
 * - `?streaming=1`：VM 路径优先尝试 VGC1 HTTP Range 流式（不支持 Range 时回退整包静态）；
 * - `?shadows=0` / `?ibl=0` / `?gtao=0` / `?post=0`：关闭 VM 画质项（默认全开）；
 * - `?threshold=<px>`：VM 屏幕误差阈值（默认 1.5）；`?hud=0` 隐藏 HUD；`?no-webgpu=1` 模拟无 WebGPU。
 *
 * 交互：URL 输入框、文件选择、拖拽 `.glb`/自包含 `.gltf`；左键旋转 / 滚轮缩放 / 右键平移。
 * 调试 API：`window.__vmImport`（ready / kind / metrics / errors / info），供 headless 量化验收。
 */
import { WebGPU, getGPUDeviceStats } from '@feng3d/webgpu';
import {
    loadGLTFWithExternalBuffersFromUrl,
    loadGLTFFromBuffer,
    type GLTFResult,
} from '@feng3d/addons';
import {
    VIRTUAL_MESH_BACKGROUND,
    createPbrMaterialFromTextures,
    createVirtualMeshRuntime,
    createVirtualMeshScene,
    loadPbrMaterialFromUrls,
    type VirtualMeshPbrMaterial,
    type VirtualMeshRuntime,
    type VirtualMeshScene,
} from '@feng3d/virtual-mesh';
import {
    getTextureLoadStatus,
    logic,
    reactive,
    requestTextureLoad,
    ticker,
    type Camera,
    type Object3D,
    type View,
} from 'feng3d';

function byId<T extends HTMLElement = HTMLElement>(id: string): T
{
    const el = document.getElementById(id);

    if (!el) throw new Error(`缺少元素 #${id}`);

    return el as T;
}

function byIdText(id: string, text: string): void
{
    byId(id).textContent = text;
}

const progressEl = byId('progress');
const hudEl = byId('hud');
const statusEl = byId('status');
const diagEl = byId('diagnostics');
const bannerEl = byId('banner');
const canvas = byId<HTMLCanvasElement>('webgpu');

function setStatus(text: string): void
{
    statusEl.textContent = `状态：${text}`;
}

function showProgress(text: string): void
{
    progressEl.textContent = text;
    progressEl.style.display = 'block';
}

function hideProgress(): void
{
    progressEl.style.display = 'none';
}

function showBanner(title: string, detail: string): void
{
    byIdText('banner-title', title);
    byIdText('banner-detail', detail);
    bannerEl.style.display = 'block';
}

function hideBanner(): void
{
    bannerEl.style.display = 'none';
}

function fmt(n: number): string
{
    return Number.isInteger(n) ? n.toLocaleString('en-US') : n.toFixed(2);
}

function fmtBytes(n: number): string
{
    if (n >= 1048576) return `${(n / 1048576).toFixed(2)} MiB`;

    return `${(n / 1024).toFixed(1)} KiB`;
}

// ---------------------------------------------------------------------------
// 参数 / 诊断 / 全局状态
// ---------------------------------------------------------------------------
const params = new URLSearchParams(location.search);
const DISABLE_WEBGPU = params.get('no-webgpu') === '1';
const HUD_VISIBLE = params.get('hud') !== '0';
const STREAMING_REQUESTED = params.get('streaming') === '1';
const INITIAL_THRESHOLD = Number(params.get('threshold') ?? '1.5');
const OPTIONS = {
    shadows: params.get('shadows') !== '0',
    ibl: params.get('ibl') !== '0',
    gtao: params.get('gtao') !== '0',
    post: params.get('post') !== '0',
};

const consoleErrors: string[] = [];
const pageErrors: string[] = [];
const validationErrors: string[] = [];
const originalConsoleError = console.error.bind(console);

console.error = (...args: unknown[]) =>
{
    consoleErrors.push(args.map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : String(a))).join(' '));
    originalConsoleError(...args);
};
window.addEventListener('error', (ev) =>
{
    if (pageErrors.length < 32) pageErrors.push(String((ev as ErrorEvent).error?.message ?? (ev as ErrorEvent).message));
});
window.addEventListener('unhandledrejection', (ev) =>
{
    if (pageErrors.length < 32) pageErrors.push(`unhandledrejection: ${String((ev as PromiseRejectionEvent).reason)}`);
});

const KTX2_CONFIG = {
    jsUrl: new URL('../../basis/basis_transcoder.js', location.href).href,
    wasmUrl: new URL('../../basis/basis_transcoder.wasm', location.href).href,
};

// Khronos glTF-Sample-Assets 公开 CDN（jsDelivr，支持 CORS；raw.githubusercontent 在部分网络不可达）
const RAW = 'https://cdn.jsdelivr.net/gh/KhronosGroup/glTF-Sample-Assets@main/Models/';
const SAMPLES: Record<string, { kind: 'gltf' | 'vm'; url: string; label: string; note: string }> = {
    damagedhelmet: {
        kind: 'gltf',
        url: `${RAW}DamagedHelmet/glTF-Binary/DamagedHelmet.glb`,
        label: 'DamagedHelmet (GLB, CC-BY-4.0)',
        note: 'Khronos glTF-Sample-Assets / DamagedHelmet（CC-BY-4.0；外部公开 URL，CORS 允许）',
    },
    flighthelmet: {
        kind: 'gltf',
        url: `${RAW}FlightHelmet/glTF-KTX-BasisU/FlightHelmet.gltf`,
        label: 'FlightHelmet (glTF + KTX2/Basis, CC0/CC-BY-4.0)',
        note: 'Khronos glTF-Sample-Assets / FlightHelmet glTF-KTX-BasisU（15 张贴图全部 KTX2/Basis，CC0/CC-BY-4.0）',
    },
    chronographwatch: {
        kind: 'gltf',
        url: `${RAW}ChronographWatch/glTF-KTX-BasisU/ChronographWatch.gltf`,
        label: 'ChronographWatch (glTF + KTX2/Basis, CC-BY-4.0)',
        note: 'Khronos glTF-Sample-Assets / ChronographWatch glTF-KTX-BasisU（9 张 KTX2/Basis 贴图，CC-BY-4.0）',
    },
    sponza: {
        kind: 'gltf',
        url: `${RAW}Sponza/glTF/Sponza.gltf`,
        label: 'Sponza (glTF, Cryengine license)',
        note: 'Khronos glTF-Sample-Assets / Sponza（52 MB，69 张贴图，Cryengine Limited License Agreement）',
    },
    'large-vm': {
        kind: 'vm',
        url: '../../gltf-samples/large_1m_64k.vgc',
        label: 'LargeProceduralTerrain 1,002,528 tris → VM VGC1 64KiB',
        note: '由 tools/vgm-offline/make-large-gltf.mjs + gltf-to-vm.mjs 本地生成（不入库；见 README/tools）',
    },
};

let webgpu: WebGPU | null = null;
let device: GPUDevice | null = null;
let adapterInfoText = 'N/A';
let adapterFeatures: string[] = [];
let hasTimestampQuery = false;

let currentViewLogic: ReturnType<typeof logic> | null = null;
let currentRuntime: VirtualMeshRuntime | null = null;
let currentScene: VirtualMeshScene | null = null;
let currentKind: 'gltf' | 'vm' | null = null;
let currentUrl = '';
let currentSampleNote = '';
let currentPbrSource = '';
let currentStreaming = false;
let currentShadowMapSize = 1024;
let cameraObject: Object3D | null = null;
let cameraData: Camera | null = null;
let ready = false;
let loadGeneration = 0;
let loadStart = 0;
let loadMs = 0;
let firstFrameMs = 0;
let renderedFrames = 0;
let rafFrames = 0;
let fpsWindowStart = performance.now();
let lastFps = 0;
let lastHudUpdate = 0;
let autoRotate = false;
let lastMetrics: Record<string, unknown> = {};
const pendingTextures = new Set<string>();
const textureErrors = new Set<string>();
const orbit = {
    target: [0, 0, 0] as [number, number, number],
    theta: 0.72,
    phi: 1.18,
    radius: 3,
};

function setHudVisible(visible: boolean): void
{
    hudEl.style.display = visible ? 'block' : 'none';
}

function syncCanvasSize(): { readonly width: number; readonly height: number; readonly aspect: number }
{
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.max(1, Math.floor((canvas.clientWidth || 1440) * dpr));
    const height = Math.max(1, Math.floor((canvas.clientHeight || 900) * dpr));

    if (canvas.width !== width || canvas.height !== height)
    {
        canvas.width = width;
        canvas.height = height;
    }

    return { width, height, aspect: width / height };
}

function applyCamera(): void
{
    if (!cameraObject) return;
    const sinPhi = Math.sin(orbit.phi);
    const pos = {
        x: orbit.target[0] + orbit.radius * sinPhi * Math.sin(orbit.theta),
        y: orbit.target[1] + orbit.radius * Math.cos(orbit.phi),
        z: orbit.target[2] + orbit.radius * sinPhi * Math.cos(orbit.theta),
    };

    reactive(cameraObject).position = pos;
    logic(cameraObject)!.lookAt({ x: orbit.target[0], y: orbit.target[1], z: orbit.target[2] });
}

function fitBounds(min: readonly [number, number, number], max: readonly [number, number, number]): void
{
    const center: [number, number, number] = [
        (min[0] + max[0]) * 0.5,
        (min[1] + max[1]) * 0.5,
        (min[2] + max[2]) * 0.5,
    ];
    const dx = Math.max(1e-3, max[0] - min[0]);
    const dy = Math.max(1e-3, max[1] - min[1]);
    const dz = Math.max(1e-3, max[2] - min[2]);
    const diag = Math.sqrt(dx * dx + dy * dy + dz * dz);

    orbit.target = center;
    orbit.radius = Math.max(0.25, diag * 1.15);
    orbit.theta = 0.72;
    orbit.phi = 1.15;
    applyCamera();
}

function resetCurrent(): void
{
    if (currentRuntime)
    {
        try
        {
            currentRuntime.dispose();
        }
        catch
        {
            // dispose 失败不阻塞重载
        }
        currentRuntime = null;
    }
    currentScene = null;
    currentViewLogic = null;
    cameraObject = null;
    cameraData = null;
    currentKind = null;
    ready = false;
    pendingTextures.clear();
    textureErrors.clear();
    firstFrameMs = 0;
    renderedFrames = 0;
    rafFrames = 0;
    lastFps = 0;
    fpsWindowStart = performance.now();
    lastMetrics = {};
}

function makeCamera(fov: number, near: number, far: number, aspect: number): { obj: Object3D; data: Camera }
{
    const comp = { __type__: 'PerspectiveCamera' as const, fov, near, far, aspect };
    const obj: Object3D = {
        __type__: 'Object3D',
        name: 'Main Camera',
        position: { x: 0, y: 0, z: 3 },
        components: [comp as never],
    };

    return { obj, data: comp as unknown as Camera };
}

function makeRoot(camera: Object3D, light: Object3D, background: readonly [number, number, number]): Object3D
{
    return {
        __type__: 'Object3D',
        name: 'VirtualMeshImportDemo',
        components: [{
            __type__: 'Scene',
            background: { __type__: 'Color4', r: background[0], g: background[1], b: background[2], a: 1 },
            ambientColor: { __type__: 'Color4', r: 0.55, g: 0.60, b: 0.68, a: 0.35 },
        }],
        children: [camera, light],
    };
}

function collectTextureUrls(result: GLTFResult): string[]
{
    const urls = new Set<string>();
    const fields = ['s_diffuse', 's_metallicRoughness', 's_normal', 's_emissive'] as const;

    for (const primitive of result.primitives)
    {
        const material = primitive.material as unknown as Record<string, unknown>;

        for (const field of fields)
        {
            const value = material[field] as { __type__?: string; url?: string } | undefined;

            if (value && value.__type__ === 'Texture' && typeof value.url === 'string')
            {
                urls.add(value.url);
            }
        }
    }

    return Array.from(urls);
}

function computeGltfBounds(result: GLTFResult): { min: [number, number, number]; max: [number, number, number] }
{
    const min: [number, number, number] = [Infinity, Infinity, Infinity];
    const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];

    for (const primitive of result.primitives)
    {
        const positions = primitive.geometry.positions || [];

        for (let i = 0; i + 2 < positions.length; i += 3)
        {
            for (let k = 0; k < 3; k++)
            {
                if (positions[i + k] < min[k]) min[k] = positions[i + k];
                if (positions[i + k] > max[k]) max[k] = positions[i + k];
            }
        }
    }

    if (!Number.isFinite(min[0]) || !Number.isFinite(max[0]))
    {
        return { min: [-1, -1, -1], max: [1, 1, 1] };
    }

    return { min, max };
}

function buildMetrics(): Record<string, unknown>
{
    const base = { ...lastMetrics };

    base.ready = ready;
    base.kind = currentKind;
    base.url = currentUrl;
    base.renderedFrames = renderedFrames;
    base.fps = lastFps;
    base.loadMs = Math.round(loadMs);
    base.firstFrameMs = Math.round(firstFrameMs);
    base.texturesPending = pendingTextures.size;
    base.textureErrors = textureErrors.size;
    base.consoleErrors = consoleErrors.length;
    base.pageErrors = pageErrors.length;
    base.validationErrors = validationErrors.length;

    if (device)
    {
        const stats = getGPUDeviceStats(device);

        base.gpuTextureMemory = stats.textureMemory;
        base.gpuBufferMemory = stats.bufferMemory;
        base.gpuTotalMemory = stats.totalMemory;
        base.gpuTextures = stats.texture.count;
        base.gpuBuffers = stats.buffer.count;
    }

    return base;
}

function updateDiagnostics(): void
{
    const lines = [
        `adapter: ${adapterInfoText}`,
        `features: ${adapterFeatures.join(', ') || 'N/A'}`,
        `console errors: ${consoleErrors.length} · page errors: ${pageErrors.length} · validation errors: ${validationErrors.length}`,
        `texture pending: ${pendingTextures.size} · errors: ${textureErrors.size}`,
    ];

    if (consoleErrors.length > 0) lines.push(`console: ${consoleErrors.slice(0, 2).join(' | ')}`);
    if (pageErrors.length > 0) lines.push(`page: ${pageErrors.slice(0, 2).join(' | ')}`);
    if (validationErrors.length > 0) lines.push(`validation: ${validationErrors.slice(0, 2).join(' | ')}`);
    diagEl.textContent = lines.join('\n');
}

function updateHud(force = false): void
{
    const now = performance.now();

    if (!force && now - lastHudUpdate < 250) return;
    lastHudUpdate = now;

    if (!HUD_VISIBLE)
    {
        hudEl.style.display = 'none';

        return;
    }
    hudEl.style.display = 'block';

    const m = buildMetrics();
    const lines: string[] = [];

    lines.push('<span class="title">通用场景导入（glTF/GLB + KTX2/Basis + VM/VGC）</span>');
    lines.push(`模式：<span class="ok">${currentKind === 'vm' ? 'VM 虚拟几何（.vgm/.vgc）' : (currentKind === 'gltf' ? 'glTF/GLB 直渲（StandardMaterial PBR）' : '未加载')}</span>`);
    if (currentUrl) lines.push(`来源：${currentUrl.length > 110 ? `${currentUrl.slice(0, 107)}…` : currentUrl}`);
    if (currentSampleNote) lines.push(`<span class="dim">${currentSampleNote}</span>`);
    lines.push(`<span class="sec">加载/帧率</span> 加载 ${fmt(Number(m.loadMs))} ms · 首帧 ${fmt(Number(m.firstFrameMs))} ms · FPS ${lastFps.toFixed(1)}（${renderedFrames} 帧）`);
    lines.push(`<span class="sec">场景</span> 三角形 ${fmt(Number(m.triangles ?? 0))} · 顶点 ${fmt(Number(m.vertices ?? 0))} · mesh ${fmt(Number(m.meshes ?? 0))} · primitive ${fmt(Number(m.primitives ?? 0))} · 材质 ${fmt(Number(m.materials ?? 0))} · 贴图 ${fmt(Number(m.textures ?? 0))}（KTX2 ${fmt(Number(m.ktx2Textures ?? 0))}）`);
    if (currentKind === 'gltf')
    {
        lines.push(`<span class="sec">glTF</span> 相机 ${fmt(Number(m.cameras ?? 0))} · 灯光 ${fmt(Number(m.lights ?? 0))} · 动画 ${fmt(Number(m.animations ?? 0))} · 蒙皮 ${fmt(Number(m.skins ?? 0))} · KTX2 转码 ${fmt(Number(m.ktx2DecodedBytes ?? 0))} B`);
        lines.push(`<span class="sec">贴图加载</span> 进行中 ${pendingTextures.size} · 失败 ${textureErrors.size}（PNG/JPG/WebP/AVIF 由浏览器解码；KTX2 已转 RGBA8）`);
    }
    if (currentKind === 'vm')
    {
        lines.push(`<span class="sec">虚拟几何</span> 页大小 ${fmt(Number(m.pageSizeBytes ?? 0))} B（${fmt(Number(m.pageSizeBytes ?? 0) / 1024)} KiB）· 页 ${fmt(Number(m.totalPages ?? 0))} · 簇 ${fmt(Number(m.totalClusters ?? 0))} · LOD ${fmt(Number(m.maxLodLevel ?? 0) + 1)} · 流式 ${currentStreaming ? '开/回退静态' : '关'}`);
        lines.push(`<span class="sec">PBR/画质</span> 材质 ${currentPbrSource || 'N/A'} · 阴影 ${OPTIONS.shadows ? `开（${currentShadowMapSize}²）` : '关'} · IBL ${OPTIONS.ibl ? '开' : '关'} · GTAO ${OPTIONS.gtao ? '开' : '关'} · ACES 后处理 ${OPTIONS.post ? '开' : '关'}`);
        lines.push(`<span class="sec">显存</span> GPU 纹理 ${fmtBytes(Number(m.gpuTextureMemory ?? 0))} · 缓冲 ${fmtBytes(Number(m.gpuBufferMemory ?? 0))} · 合计 ${fmtBytes(Number(m.gpuTotalMemory ?? 0))}`);
    }
    lines.push(`<span class="sec">错误</span> console ${consoleErrors.length} · page ${pageErrors.length} · validation ${validationErrors.length} · texture ${textureErrors.size}`);
    lines.push('<span class="dim">glTF 直渲保留原生材质/贴图/相机灯光元数据；.vgm/.vgc 走现有 VM 虚拟几何（PBR 光照 + GTAO/阴影/IBL/ACES）。大场景 glTF 可经 tools/vgm-offline/gltf-to-vm.mjs 转 VM。</span>');

    hudEl.innerHTML = lines.join('<br>');
}

function requestRender(): void
{
    updateHud();
}

// ---------------------------------------------------------------------------
// glTF 直渲路径
// ---------------------------------------------------------------------------
async function loadGltfUrl(rawUrl: string, sampleNote = ''): Promise<void>
{
    const gen = ++loadGeneration;

    resetCurrent();
    currentKind = 'gltf';
    currentUrl = rawUrl;
    currentSampleNote = sampleNote;
    currentPbrSource = '';
    currentStreaming = false;
    loadStart = performance.now();
    hideBanner();
    showProgress('加载 glTF/GLB（含 KTX2/Basis 转码）…');
    setStatus(`加载 glTF/GLB：${rawUrl}`);
    byId<HTMLInputElement>('url-input').value = rawUrl;

    try
    {
        const url = new URL(rawUrl, location.href).href;
        const result = await loadGLTFWithExternalBuffersFromUrl(url, { ktx2: KTX2_CONFIG });

        if (gen !== loadGeneration) return;
        loadMs = performance.now() - loadStart;

        const { min, max } = computeGltfBounds(result);
        const size = syncCanvasSize();
        const gltfCamera = result.cameras[0];
        const fov = gltfCamera?.type === 'perspective' && gltfCamera.yfov && Number.isFinite(gltfCamera.yfov)
            ? Math.max(10, Math.min(100, (gltfCamera.yfov * 180) / Math.PI))
            : 45;
        const near = gltfCamera?.znear && gltfCamera.znear > 0 ? gltfCamera.znear : 0.01;
        const far = gltfCamera?.zfar && gltfCamera.zfar > near ? Math.max(gltfCamera.zfar, 1000) : 2000;
        const camera = makeCamera(fov, near, far, size.aspect);
        const lightDef = result.lights[0];
        const lightColor = lightDef?.color ?? [1, 1, 1];
        const lightIntensity = lightDef?.intensity && Number.isFinite(lightDef.intensity) ? Math.max(0.1, Math.min(10, lightDef.intensity)) : 3;
        const light: Object3D = {
            __type__: 'Object3D',
            name: 'KeyLight',
            position: { x: 1, y: 2, z: 2 },
            rotation: { x: 0.55, y: 0.6, z: 0 },
            components: [{
                __type__: 'DirectionalLight',
                color: { __type__: 'Color3', r: lightColor[0], g: lightColor[1], b: lightColor[2] },
                intensity: lightIntensity,
            } as never],
        };
        const root = makeRoot(camera.obj, light, [0.08, 0.09, 0.11]);

        (root.children as Object3D[]).push(result.root);
        const view: View = { __type__: 'View', canvas, root };
        const viewLogic = logic(view);

        currentViewLogic = viewLogic;
        cameraObject = camera.obj;
        cameraData = camera.data;
        fitBounds([min[0], min[1], min[2]], [max[0], max[1], max[2]]);

        const textureUrls = collectTextureUrls(result);

        for (const url of textureUrls)
        {
            const status = getTextureLoadStatus(url);

            if (status === 'none') requestTextureLoad(url);
            if (status !== 'loaded' && status !== 'error') pendingTextures.add(url);
            if (status === 'error') textureErrors.add(url);
        }

        let triangles = 0;
        let vertices = 0;
        let geometryBytes = 0;
        const materialKeys = new Set<string>();

        for (const primitive of result.primitives)
        {
            triangles += Math.floor((primitive.geometry.indices?.length ?? 0) / 3);
            vertices += Math.floor((primitive.geometry.positions?.length ?? 0) / 3);
            const geometry = primitive.geometry;

            geometryBytes += (geometry.positions?.length ?? 0) * 4
                + (geometry.normals?.length ?? 0) * 4
                + (geometry.uvs?.length ?? 0) * 4
                + (geometry.tangents?.length ?? 0) * 4
                + (geometry.colors?.length ?? 0) * 4
                + (geometry.indices?.length ?? 0) * 4;
            materialKeys.add(primitive.material.name || `material#${materialKeys.size}`);
        }
        const ktx2DecodedBytes = result.ktx2Textures.reduce((sum, t) => sum + t.width * t.height * 4, 0);

        lastMetrics = {
            triangles,
            vertices,
            meshes: result.meshes.length,
            primitives: result.primitives.length,
            materials: materialKeys.size,
            textures: result.textures.length,
            ktx2Textures: result.ktx2Textures.length,
            ktx2DecodedBytes,
            cameras: result.cameras.length,
            lights: result.lights.length,
            animations: result.animationClips.length,
            skins: result.skins.length,
            geometryBytes,
            camera: gltfCamera ? `${gltfCamera.type}${gltfCamera.name ? `/${gltfCamera.name}` : ''}` : 'default-perspective',
        };
        loadMs = performance.now() - loadStart;
        ready = true;
        hideProgress();
        setStatus(`就绪（glTF/GLB 直渲：${fmt(triangles)} 三角形 / ${fmt(result.primitives.length)} primitive / ${result.ktx2Textures.length} 张 KTX2）`);
        updateDiagnostics();
        updateHud(true);
        requestRender();
    }
    catch (err)
    {
        if (gen !== loadGeneration) return;
        const message = err instanceof Error ? err.message : String(err);
        loadMs = performance.now() - loadStart;
        hideProgress();
        setStatus(`加载失败：${message}`);
        showBanner('glTF/GLB 加载失败', `${message}\n\n请检查：\n- URL 是否可达且允许 CORS（公开 URL 或本地示例资源）；\n- .gltf 的外部 .bin / 贴图是否同目录可达（文件拖拽请用 .glb）；\n- KTX2/Basis 贴图需要 basis transcoder（示例页已内置 ../../basis/）`);
        updateDiagnostics();
        updateHud(true);
        pageErrors.push(`load failed: ${message}`);
    }
}

// ---------------------------------------------------------------------------
// VM 虚拟几何路径（.vgm / .vgc）
// ---------------------------------------------------------------------------
async function loadVmUrl(rawUrl: string, sampleNote = ''): Promise<void>
{
    const gen = ++loadGeneration;

    resetCurrent();
    currentKind = 'vm';
    currentUrl = rawUrl;
    currentSampleNote = sampleNote;
    currentStreaming = false;
    loadStart = performance.now();
    hideBanner();
    showProgress('加载虚拟几何（.vgm/.vgc：解析/解码/解包/PBR 材质）…');
    setStatus(`加载 VM 资产：${rawUrl}`);
    byId<HTMLInputElement>('url-input').value = rawUrl;

    try
    {
        const url = new URL(rawUrl, location.href).href;
        const threshold = Number.isFinite(INITIAL_THRESHOLD) && INITIAL_THRESHOLD > 0 ? INITIAL_THRESHOLD : 1.5;
        const scene = createVirtualMeshScene({
            assetUrl: url,
            errorThresholdPx: threshold,
            occlusionCulling: false,
            visibilityBuffer: false,
            frustumCulling: true,
            backfaceCulling: true,
            shadows: OPTIONS.shadows,
            postProcess: OPTIONS.post,
            ibl: OPTIONS.ibl,
            ssao: OPTIONS.gtao,
            gtaoMode: '2mip',
            antiAliasing: 'fxaa',
            shadowMapSize: currentShadowMapSize,
        });

        currentScene = scene;

        // PBR 材质：优先仓库随附 1K AVIF 真实 PBR 贴图；不可用时回退纯色 PBR（仍走完整 PBR/阴影/ACES 路径）
        let pbrMaterial: VirtualMeshPbrMaterial;

        try
        {
            const loaded = await loadPbrMaterialFromUrls({
                baseUrl: new URL('../../virtual-mesh/real/', location.href).href,
                resolution: '1k',
                format: 'auto',
                preferCompressedGpuFormat: false,
                hasBcFeature: false,
                mipMode: 'sync',
                useDecodeWorker: false,
            });

            pbrMaterial = loaded.material;
            currentPbrSource = `real-1k（${loaded.stats.loaded}/4 通道）`;
        }
        catch
        {
            pbrMaterial = createPbrMaterialFromTextures({
                baseColorFactor: [0.72, 0.76, 0.82, 1],
                metallicFactor: 0.15,
                roughnessFactor: 0.55,
                emissiveStrength: 0.2,
            }, new Map());
            currentPbrSource = 'solid-fallback';
        }
        if (gen !== loadGeneration) return;

        const size = syncCanvasSize();
        const camera = makeCamera(50, 0.05, 2000, size.aspect);
        const light: Object3D = {
            __type__: 'Object3D',
            name: 'Sun',
            position: { x: 0, y: 20, z: 0 },
            rotation: { x: -Math.PI / 2, y: 0, z: 0 },
            components: [{
                __type__: 'DirectionalLight',
                intensity: 2.6,
                color: { __type__: 'Color3', r: 1, g: 1, b: 1 },
                shadowType: 0,
                shadowMapSize: { x: currentShadowMapSize, y: currentShadowMapSize },
            } as never],
        };
        const root = makeRoot(camera.obj, light, [VIRTUAL_MESH_BACKGROUND[0], VIRTUAL_MESH_BACKGROUND[1], VIRTUAL_MESH_BACKGROUND[2]]);
        const view: View = {
            __type__: 'View',
            canvas,
            root,
            passes: ['VirtualMeshCull', 'main', 'VirtualMeshShade'],
        };

        const runtime = await createVirtualMeshRuntime({
            webgpu: webgpu!,
            view,
            data: scene,
            pbrMaterial,
            lighting: {
                lightDirection: [0, 1, 0],
                lightColor: [1, 1, 1],
                lightIntensity: 2.6,
                ambientSkyColor: [0.55, 0.60, 0.68],
                ambientSkyIntensity: 1.0,
                ambientGroundColor: [0.12, 0.13, 0.15],
                ambientGroundIntensity: 1.0,
                exposure: 1.0,
                toneMap: 'aces',
            },
            buildBaseline: false,
            ...(STREAMING_REQUESTED ? { streaming: { memoryBudgetMB: 32, workerCount: 2, fallbackToStatic: true } } : {}),
            onProgress: (stage) => setStatus(`VM 资产（${stage}）…`),
        });

        if (gen !== loadGeneration)
        {
            runtime.dispose();

            return;
        }

        currentRuntime = runtime;
        currentViewLogic = logic(view);
        cameraObject = camera.obj;
        cameraData = camera.data;
        loadMs = performance.now() - loadStart;

        const ls = runtime.loadStats;
        let streamingStats: ReturnType<VirtualMeshRuntime['getStreamingStats']> | null = null;

        try
        {
            streamingStats = runtime.getStreamingStats();
        }
        catch
        {
            streamingStats = null;
        }
        currentStreaming = !!(streamingStats && streamingStats.active);

        lastMetrics = {
            triangles: ls.sourceTriangles,
            vertices: ls.sourceVertices,
            meshes: 1,
            primitives: 1,
            materials: 1,
            textures: 0,
            ktx2Textures: 0,
            pageSizeBytes: ls.pageSizeBytes,
            totalPages: ls.totalPages,
            totalClusters: ls.totalClusters,
            maxLodLevel: ls.maxLodLevel,
            totalGroups: ls.totalGroups,
            assetBytes: ls.assetBytes,
            decodedBytes: ls.totalDecodedBytes,
            fetchMs: Math.round(ls.fetchMs),
            decodeMs: Math.round(ls.decodeMs),
            unpackMs: Math.round(ls.unpackMs),
            streaming: currentStreaming,
            streamingAttempted: streamingStats?.fallback.attempted ?? false,
            streamingFallbackReason: streamingStats?.fallback.reason ?? undefined,
            streamingAssetKind: streamingStats?.assetKind ?? 'none',
            streamingRangeRequests: streamingStats?.rangeRequestsTotal ?? 0,
            streamingRangeBytes: streamingStats?.rangeBytesFetched ?? 0,
            pbrMaterialSource: currentPbrSource,
            shadows: OPTIONS.shadows,
            ibl: OPTIONS.ibl,
            gtao: OPTIONS.gtao,
            postProcess: OPTIONS.post,
            toneMap: 'aces',
        };
        fitBounds([ls.aabbMin[0], ls.aabbMin[1], ls.aabbMin[2]], [ls.aabbMax[0], ls.aabbMax[1], ls.aabbMax[2]]);
        ready = true;
        hideProgress();
        setStatus(`就绪（VM：${fmt(ls.sourceTriangles)} 三角形 / ${fmt(ls.totalPages)} 页 @ ${ls.pageSizeBytes} B / ${fmt(ls.totalClusters)} 簇）`);
        updateDiagnostics();
        updateHud(true);
        requestRender();
    }
    catch (err)
    {
        if (gen !== loadGeneration) return;
        const message = err instanceof Error ? err.message : String(err);
        loadMs = performance.now() - loadStart;
        hideProgress();
        setStatus(`加载失败：${message}`);
        showBanner('VM 资产加载失败', `${message}\n\n大样例可由以下命令本地生成（不入库）：\nnode tools/vgm-offline/make-large-gltf.mjs --tris 1000000 --out packages/feng3d/examples/resources/gltf-samples/large_1m.glb\nnode tools/vgm-offline/gltf-to-vm.mjs --gltf packages/feng3d/examples/resources/gltf-samples/large_1m.glb --out packages/feng3d/examples/resources/gltf-samples/large_1m_64k.vgc --page-bytes 65536 --pack`);
        updateDiagnostics();
        updateHud(true);
        pageErrors.push(`vm load failed: ${message}`);
    }
}

async function loadFile(file: File): Promise<void>
{
    const gen = ++loadGeneration;

    resetCurrent();
    currentKind = 'gltf';
    currentUrl = file.name;
    currentSampleNote = `本地文件拖拽/选择：${file.name}（${fmtBytes(file.size)}）`;
    currentPbrSource = '';
    currentStreaming = false;
    loadStart = performance.now();
    hideBanner();
    showProgress(`读取本地文件 ${file.name}…`);
    setStatus(`读取本地文件：${file.name}`);
    byId<HTMLInputElement>('url-input').value = file.name;

    try
    {
        const buffer = await file.arrayBuffer();
        const result = await loadGLTFFromBuffer(buffer, { ktx2: KTX2_CONFIG });

        if (gen !== loadGeneration) return;
        loadMs = performance.now() - loadStart;
        const { min, max } = computeGltfBounds(result);
        const size = syncCanvasSize();
        const camera = makeCamera(45, 0.01, 2000, size.aspect);
        const light: Object3D = {
            __type__: 'Object3D',
            name: 'KeyLight',
            position: { x: 1, y: 2, z: 2 },
            rotation: { x: 0.55, y: 0.6, z: 0 },
            components: [{ __type__: 'DirectionalLight', intensity: 3, color: { __type__: 'Color3', r: 1, g: 1, b: 1 } } as never],
        };
        const root = makeRoot(camera.obj, light, [0.08, 0.09, 0.11]);

        (root.children as Object3D[]).push(result.root);
        const view: View = { __type__: 'View', canvas, root };
        currentViewLogic = logic(view);
        cameraObject = camera.obj;
        cameraData = camera.data;
        fitBounds([min[0], min[1], min[2]], [max[0], max[1], max[2]]);

        const textureUrls = collectTextureUrls(result);

        for (const url of textureUrls)
        {
            const status = getTextureLoadStatus(url);

            if (status === 'none') requestTextureLoad(url);
            if (status !== 'loaded' && status !== 'error') pendingTextures.add(url);
            if (status === 'error') textureErrors.add(url);
        }

        let triangles = 0;
        let vertices = 0;
        let geometryBytes = 0;

        for (const primitive of result.primitives)
        {
            triangles += Math.floor((primitive.geometry.indices?.length ?? 0) / 3);
            vertices += Math.floor((primitive.geometry.positions?.length ?? 0) / 3);
            geometryBytes += (primitive.geometry.indices?.length ?? 0) * 4
                + (primitive.geometry.positions?.length ?? 0) * 4
                + (primitive.geometry.normals?.length ?? 0) * 4
                + (primitive.geometry.uvs?.length ?? 0) * 4
                + (primitive.geometry.tangents?.length ?? 0) * 4
                + (primitive.geometry.colors?.length ?? 0) * 4;
        }
        lastMetrics = {
            triangles,
            vertices,
            meshes: result.meshes.length,
            primitives: result.primitives.length,
            materials: new Set(result.primitives.map((p) => p.material.name || p.material)).size,
            textures: result.textures.length,
            ktx2Textures: result.ktx2Textures.length,
            ktx2DecodedBytes: result.ktx2Textures.reduce((sum, t) => sum + t.width * t.height * 4, 0),
            cameras: result.cameras.length,
            lights: result.lights.length,
            animations: result.animationClips.length,
            skins: result.skins.length,
            geometryBytes,
            fileBytes: file.size,
            camera: 'default-perspective',
        };
        ready = true;
        hideProgress();
        setStatus(`就绪（本地 glTF/GLB：${fmt(triangles)} 三角形 / ${fmt(result.primitives.length)} primitive）`);
        updateDiagnostics();
        updateHud(true);
    }
    catch (err)
    {
        if (gen !== loadGeneration) return;
        const message = err instanceof Error ? err.message : String(err);
        loadMs = performance.now() - loadStart;
        hideProgress();
        setStatus(`加载失败：${message}`);
        showBanner('本地文件加载失败', `${message}\n\n本地拖拽请优先使用 .glb（自包含）或内嵌 buffer/贴图的 .gltf；含外部 .bin 的 .gltf 请通过 URL 加载。`);
        updateDiagnostics();
        updateHud(true);
        pageErrors.push(`file load failed: ${message}`);
    }
}

// ---------------------------------------------------------------------------
// 交互 / 事件绑定 / 渲染循环
// ---------------------------------------------------------------------------
function setupOrbit(): void
{
    let dragging = false;
    let lastX = 0;
    let lastY = 0;
    let panning = false;

    canvas.addEventListener('contextmenu', (ev) => ev.preventDefault());
    canvas.addEventListener('pointerdown', (ev) =>
    {
        dragging = true;
        panning = ev.button === 2;
        lastX = ev.clientX;
        lastY = ev.clientY;
        canvas.setPointerCapture(ev.pointerId);
        canvas.classList.add('dragging');
    });
    canvas.addEventListener('pointermove', (ev) =>
    {
        if (!dragging) return;
        const dx = ev.clientX - lastX;
        const dy = ev.clientY - lastY;

        lastX = ev.clientX;
        lastY = ev.clientY;
        if (panning)
        {
            const scale = orbit.radius * 0.002;
            const right = [Math.cos(orbit.theta), 0, -Math.sin(orbit.theta)];
            const up = [Math.sin(orbit.theta) * Math.sin(orbit.phi), Math.cos(orbit.phi), Math.cos(orbit.theta) * Math.sin(orbit.phi)];

            orbit.target[0] -= right[0] * dx * scale + up[0] * dy * scale;
            orbit.target[1] -= right[1] * dx * scale + up[1] * dy * scale;
            orbit.target[2] -= right[2] * dx * scale + up[2] * dy * scale;
        }
        else
        {
            orbit.theta -= dx * 0.006;
            orbit.phi = Math.max(0.08, Math.min(Math.PI - 0.08, orbit.phi - dy * 0.006));
        }
        applyCamera();
        requestRender();
    });
    const endDrag = (ev: PointerEvent): void =>
    {
        dragging = false;
        canvas.classList.remove('dragging');
        try
        {
            canvas.releasePointerCapture(ev.pointerId);
        }
        catch
        {
            // ignore
        }
    };

    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);
    canvas.addEventListener('wheel', (ev) =>
    {
        ev.preventDefault();
        orbit.radius = Math.max(0.05, orbit.radius * Math.exp(ev.deltaY * 0.001));
        applyCamera();
        requestRender();
    }, { passive: false });
}

function bindQualityOptions(): void
{
    const bind = (id: string, key: keyof typeof OPTIONS): void =>
    {
        const el = byId<HTMLInputElement>(id);

        el.checked = OPTIONS[key];
        el.addEventListener('change', () =>
        {
            OPTIONS[key] = el.checked;

            if (currentScene)
            {
                const r_scene = reactive(currentScene) as unknown as Record<string, unknown>;

                if (key === 'shadows') r_scene.shadows = el.checked;
                if (key === 'ibl') r_scene.ibl = el.checked;
                if (key === 'gtao') r_scene.ssao = el.checked;
                if (key === 'post') r_scene.postProcess = el.checked;
                requestRender();
            }
        });
    };

    bind('opt-shadows', 'shadows');
    bind('opt-ibl', 'ibl');
    bind('opt-gtao', 'gtao');
    bind('opt-post', 'post');
    byId<HTMLInputElement>('opt-autorotate').addEventListener('change', (ev) =>
    {
        autoRotate = (ev.target as HTMLInputElement).checked;
    });
}

function bindUi(): void
{
    const urlInput = byId<HTMLInputElement>('url-input');

    byId('load-url-btn').addEventListener('click', () =>
    {
        const value = urlInput.value.trim();

        if (value) loadGltfUrl(value);
    });
    byId('load-vm-btn').addEventListener('click', () =>
    {
        const value = urlInput.value.trim();

        if (value) loadVmUrl(value);
    });
    urlInput.addEventListener('keydown', (ev) =>
    {
        if (ev.key === 'Enter')
        {
            const value = urlInput.value.trim();

            if (!value) return;
            if (/\.(vgm|vgc)(\?|$)/i.test(value)) loadVmUrl(value);
            else loadGltfUrl(value);
        }
    });
    const fileInput = byId<HTMLInputElement>('file-input');

    fileInput.addEventListener('change', () =>
    {
        const file = fileInput.files?.[0];

        if (file) loadFile(file);
        fileInput.value = '';
    });
    for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('button[data-sample]')))
    {
        btn.addEventListener('click', () =>
        {
            const sample = SAMPLES[btn.dataset.sample || ''];

            if (!sample) return;

            if (sample.kind === 'vm') loadVmUrl(sample.url, sample.note);
            else loadGltfUrl(sample.url, sample.note);
        });
    }
    document.addEventListener('dragover', (ev) =>
    {
        ev.preventDefault();
        canvas.classList.add('dragging');
    });
    document.addEventListener('dragleave', (ev) =>
    {
        if (ev.target === document.documentElement || ev.target === document.body) canvas.classList.remove('dragging');
    });
    document.addEventListener('drop', (ev) =>
    {
        ev.preventDefault();
        canvas.classList.remove('dragging');
        const file = ev.dataTransfer?.files?.[0];

        if (file) loadFile(file);
    });
    window.addEventListener('resize', () =>
    {
        const { aspect } = syncCanvasSize();

        if (cameraData)
        {
            // 引擎相机 aspect 是响应式纯数据字段，经 reactive 写入触发投影更新
            (reactive(cameraData) as unknown as { aspect: number }).aspect = aspect;
        }
        applyCamera();
    });
    setHudVisible(HUD_VISIBLE);
}

function startTicker(): void
{
    let lastTextureCheck = 0;
    let lastDiagUpdate = 0;

    ticker.onframe(() =>
    {
        if (!webgpu || !currentViewLogic) return;

        if (autoRotate && cameraObject)
        {
            orbit.theta += 0.005;
            applyCamera();
        }
        webgpu.submit(currentViewLogic.submit);
        renderedFrames++;
        rafFrames++;
        if (firstFrameMs === 0 && loadStart > 0) firstFrameMs = performance.now() - loadStart;

        const now = performance.now();
        const elapsed = now - fpsWindowStart;

        if (elapsed >= 500)
        {
            lastFps = (rafFrames * 1000) / elapsed;
            rafFrames = 0;
            fpsWindowStart = now;
        }
        if (pendingTextures.size > 0 && now - lastTextureCheck > 120)
        {
            lastTextureCheck = now;
            let changed = false;

            for (const url of Array.from(pendingTextures))
            {
                const status = getTextureLoadStatus(url);

                if (status === 'loaded')
                {
                    pendingTextures.delete(url);
                    changed = true;
                }
                else if (status === 'error')
                {
                    pendingTextures.delete(url);
                    textureErrors.add(url);
                    changed = true;
                }
            }
            if (changed)
            {
                updateHud(true);
                updateDiagnostics();
            }
        }
        if (now - lastDiagUpdate > 1000)
        {
            lastDiagUpdate = now;
            updateDiagnostics();
        }
        updateHud();
    });
}

function resolveInitialLoad(): { kind: 'gltf' | 'vm'; url: string; note: string }
{
    const sampleName = params.get('sample');

    if (sampleName)
    {
        const sample = SAMPLES[sampleName];

        if (!sample) throw new Error(`未知 sample=${sampleName}（可选：${Object.keys(SAMPLES).join(' / ')}）`);

        return { kind: sample.kind, url: sample.url, note: sample.note };
    }
    const gltf = params.get('gltf') ?? params.get('glb');

    if (gltf) return { kind: 'gltf', url: gltf, note: 'URL 参数 gltf/glb' };

    const vm = params.get('vm') ?? params.get('vgc') ?? params.get('vgm');

    if (vm) return { kind: 'vm', url: vm, note: 'URL 参数 vm/vgc/vgm' };

    return { kind: 'gltf', url: '../../CompareMetallic.glb', note: '默认本地样例 CompareMetallic.glb（PBR 金属/粗糙度）' };
}

async function main(): Promise<void>
{
    setHudVisible(HUD_VISIBLE);
    bindUi();
    bindQualityOptions();
    setupOrbit();
    startTicker();

    if (DISABLE_WEBGPU || !navigator.gpu)
    {
        showBanner('WebGPU 不可用', '当前浏览器/环境不支持 navigator.gpu：示例仅展示提示，不渲染。');
        setStatus('回退：浏览器不支持 WebGPU');
        hideProgress();

        return;
    }

    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });

    if (!adapter)
    {
        showBanner('WebGPU 适配器不可用', 'requestAdapter() 返回 null：无法创建设备。');
        setStatus('回退：未获取到 WebGPU 适配器');
        hideProgress();

        return;
    }
    adapterFeatures = Array.from(adapter.features ?? []);
    hasTimestampQuery = adapterFeatures.includes('timestamp-query');
    adapterInfoText = (() =>
    {
        const info = (adapter as unknown as { info?: { vendor?: string; architecture?: string; device?: string; description?: string } }).info;

        return info ? `${info.vendor ?? '?'} / ${info.architecture ?? '?'} / ${info.device ?? '?'} / ${info.description ?? ''}` : 'N/A';
    })();
    if (!adapterFeatures.includes('bgra8unorm-storage'))
    {
        showBanner('WebGPU 能力不足', '适配器不支持 bgra8unorm-storage（@feng3d/webgpu 画布呈现要求）。');
        setStatus('回退：适配器不支持 bgra8unorm-storage');
        hideProgress();

        return;
    }
    syncCanvasSize();
    showProgress('初始化 @feng3d/webgpu（独占 device）…');
    webgpu = await new WebGPU().init({ powerPreference: 'high-performance' }, {
        requiredFeatures: ['bgra8unorm-storage'] as GPUFeatureName[],
        requiredLimits: {
            maxStorageBufferBindingSize: Math.min(adapter.limits.maxStorageBufferBindingSize, 512 * 1024 * 1024),
            maxBufferSize: Math.min(adapter.limits.maxBufferSize, 512 * 1024 * 1024),
        },
    });
    device = webgpu.device!;
    device.addEventListener('uncapturederror', (ev) =>
    {
        validationErrors.push((ev as GPUUncapturedErrorEvent).error.message);
    });
    updateDiagnostics();

    try
    {
        const initial = resolveInitialLoad();

        if (initial.kind === 'vm') await loadVmUrl(initial.url, initial.note);
        else await loadGltfUrl(initial.url, initial.note);
    }
    catch (err)
    {
        const message = err instanceof Error ? err.message : String(err);
        hideProgress();
        setStatus(`初始化失败：${message}`);
        showBanner('初始化失败', message);
        pageErrors.push(`init failed: ${message}`);
    }
}

// 调试/验收 API（headless 脚本读取）
const debugApi = {
    get ready(): boolean
    {
        return ready;
    },
    get kind(): string | null
    {
        return currentKind;
    },
    get metrics(): Record<string, unknown>
    {
        return buildMetrics();
    },
    get errors(): { readonly console: string[]; readonly page: string[]; readonly validation: string[]; readonly texture: string[] }
    {
        return {
            console: consoleErrors.slice(),
            page: pageErrors.slice(),
            validation: validationErrors.slice(),
            texture: Array.from(textureErrors),
        };
    },
    get info(): Record<string, unknown>
    {
        return {
            adapter: adapterInfoText,
            adapterFeatures,
            hasTimestampQuery,
            shadowMapSize: currentShadowMapSize,
            canLoadGltf: true,
            canLoadVm: true,
            ktx2: KTX2_CONFIG,
            options: { ...OPTIONS },
            samples: Object.keys(SAMPLES),
        };
    },
    loadGltf: (url: string): Promise<void> => loadGltfUrl(url),
    loadVm: (url: string): Promise<void> => loadVmUrl(url),
};

(window as unknown as { __vmImport: typeof debugApi }).__vmImport = debugApi;

main().catch((err) =>
{
    const message = err instanceof Error ? err.message : String(err);

    hideProgress();
    setStatus(`初始化失败：${message}`);
    showBanner('初始化失败', message);
    updateDiagnostics();
});
