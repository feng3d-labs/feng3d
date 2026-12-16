/**
 * 虚拟几何示例页与量化指标（M1 #1056 原型）。
 *
 * - 资产加载顺序（#1076）：`?asset=<url>`（同源校验） → 默认 `/virtual-mesh/citadel_1024.vgm`
 *   （10M+ 完整资产：12,582,912 源三角形 / 226,443 簇 / 16 LOD / 11,708 页；大资产不入库，按
 *   `docs/virtual-mesh-benchmarks.md` 生成并放入 `packages/feng3d/examples/resources/virtual-mesh/`，存在时用）
 *   → 缺失时自动回退到随仓库发布的轻量预览资产 `/virtual-mesh/citadel_128.vgm`
 *   （#1053 离线管线 `--preset citadel --res 128`：2.36 MiB / 196,608 源三角形 / 3,520 簇 /
 *   10 LOD / 200 页，sha256 7c937be1…e12646），并在状态/HUD 提示「在线预览使用轻量资产；完整 10M+ 请
 *   放置 citadel_1024.vgm 或用 ?asset=」。Vite 插件生成的 `/virtual-mesh/manifest.json` 列出可用 `.vgm`：
 *   在线预览/静态站清单只含 citadel_128.vgm 时直接加载预览资产（默认零 404 探测）；清单不可用/本地存在
 *   citadel_1024.vgm 时按完整→预览顺序探测且 404/失败自动回退。资产 URL 从示例页相对解析（向上两级
 *   `../../virtual-mesh/`），在 `/preview/engine/` 等子路径部署下同样有效；`?asset=` 仅接受同源 http(s)
 *   地址或按示例页解析的相对路径。
 * - 渲染：复用 #1055 已合并的 `@feng3d/virtual-mesh` 运行时（不重做渲染器）：
 *   `View.passes = ['VirtualMeshCull', 'main', 'VirtualMeshShade']`（compute 选层/剔除 → 清屏/静态基线
 *   → 4 桶 `drawIndexedIndirect`）。
 * - 示例页能力：Orbit 相机控制 + 3 个固定视角书签（A 全貌 / B 近景细簇 / C 远景粗簇，参数可记录）；
 *   同相机对齐参数（`?fov=<度>` 与 `__vmMetrics.setFov()`，默认 50；`?hud=0` 隐藏覆盖层）；
 *   调试开关（簇/LOD 统计显示、调试视图 着色/簇色/LOD 色/线框/法线/腔体、视锥/背面剔除、误差阈值 τ、
 *   虚拟几何 ↔ 静态网格基线、连续渲染）；HUD 显示帧时（rAF p50/p95/FPS、GPU timestamp p50/p95、
 *   主线程 CPU 帧时）、显存分项（页池容量/占用、GPUBuffer、纹理、资产 MB、B/源三角形）、
 *   加载分项（fetch/parse/decode/unpack/baseline/hash/upload/合计 + ResourceTiming 缓存提示）、
 *   簇/LOD 统计（源三角形/簇/选中簇/绘制三角形/剔除率/桶/LOD 分布）与调试开关状态。
 * - 量化接口：`window.__vmMetrics`（供 `scripts/bench-virtual-mesh.mjs` 驱动采样、导出 JSON/CSV 与截图）。
 * - 回退：无 WebGPU / 不支持 bgra8unorm-storage → 明确提示；仅当预览轻量资产也加载失败/初始化失败时
 *   才回退现有网格路径（默认与 `?asset=` 路径不会直接回退到 CubeGeometry）。
 *
 * 许可：本文件为 feng3d 原创（MIT），未复制 webgpu-virtual-mesh 的代码/着色器；指标口径仅借鉴
 * 其公开 bench 口径（见 THIRD_PARTY_NOTICES.md）。
 */
import { WebGPU } from '@feng3d/webgpu';
import { getMutationCount } from '@feng3d/reactivity';
import {
    createVirtualMeshRuntime,
    createVirtualMeshScene,
    VIRTUAL_MESH_BACKGROUND,
    type VirtualMeshCpuVerification,
    type VirtualMeshDebugMode,
    type VirtualMeshGpuStats,
    type VirtualMeshLoadStats,
    type VirtualMeshMemoryStats,
    type VirtualMeshRuntime,
    type VirtualMeshScene,
} from '@feng3d/virtual-mesh';
import {
    logic,
    reactive,
    ticker,
    type Camera,
    type Geometrys,
    type Object3D,
    type View,
} from 'feng3d';

// ---------------------------------------------------------------------------
// 小工具与诊断
// ---------------------------------------------------------------------------
function byId<T extends HTMLElement = HTMLElement>(id: string): T
{
    const el = document.getElementById(id);

    if (!el) throw new Error(`缺少元素 #${id}`);

    return el as T;
}

function fmt(n: number): string
{
    return Number.isInteger(n) ? n.toLocaleString('en-US') : n.toFixed(2);
}

function fmtMB(bytes: number): string
{
    return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function round(n: number, digits = 3): number
{
    if (!Number.isFinite(n)) return 0;
    const k = 10 ** digits;

    return Math.round(n * k) / k;
}

function percentile(values: number[], p: number): number
{
    if (values.length === 0) return 0;
    const sorted = values.slice().sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));

    return sorted[idx];
}

function mean(values: number[]): number
{
    if (values.length === 0) return 0;

    return values.reduce((s, v) => s + v, 0) / values.length;
}

function summarize(values: number[]): { p50: number; p95: number; mean: number; min: number; max: number; count: number }
{
    if (values.length === 0) return { p50: 0, p95: 0, mean: 0, min: 0, max: 0, count: 0 };

    return {
        p50: round(percentile(values, 50)),
        p95: round(percentile(values, 95)),
        mean: round(mean(values)),
        min: round(Math.min(...values)),
        max: round(Math.max(...values)),
        count: values.length,
    };
}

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
    pageErrors.push(String((ev as ErrorEvent).error?.message ?? (ev as ErrorEvent).message));
});
window.addEventListener('unhandledrejection', (ev) =>
{
    pageErrors.push(`unhandledrejection: ${String((ev as PromiseRejectionEvent).reason)}`);
});

function showBanner(title: string, detail: string): void
{
    const banner = byId('banner');

    byId('banner-title').textContent = title;
    byId('banner-detail').textContent = detail;
    banner.style.display = 'block';
}

function setStatus(text: string): void
{
    const el = byId('status-text');

    el.textContent = `状态：${text}`;
}

function setNotice(text: string): void
{
    const el = document.getElementById('notice');

    if (!el) return;
    el.textContent = text;
    el.style.display = text ? 'block' : 'none';
}

function escapeHtml(text: string): string
{
    return text.replace(/[&<>"']/g, (ch) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
    } as Record<string, string>)[ch]);
}

function hideProgress(): void
{
    byId('progress').style.display = 'none';
}

// ---------------------------------------------------------------------------
// 固定视角书签与参数
// ---------------------------------------------------------------------------
interface ViewBookmark
{
    readonly id: 'A' | 'B' | 'C';
    readonly label: string;
    readonly description: string;
    /** 球坐标（相对目标点）：theta 方位角、phi 极角、radiusRadii 为默认半径 14 的倍数 */
    readonly theta: number;
    readonly phi: number;
    readonly radiusRadii: number;
}

const DEFAULT_RADIUS = 14;
const VIEW_BOOKMARKS: readonly ViewBookmark[] = [
    { id: 'A', label: 'A 全貌（默认）', description: '默认视角（模型全貌）', theta: 0.65, phi: 1.18, radiusRadii: 1.0 },
    { id: 'B', label: 'B 近景（细簇）', description: '近景（0.27× 半径，细簇/高 LOD）', theta: 0.65, phi: 1.24, radiusRadii: 0.27 },
    { id: 'C', label: 'C 远景（粗簇）', description: '远景（2.35× 半径，粗簇/低 LOD）', theta: 0.65, phi: 1.08, radiusRadii: 2.35 },
];
type ViewId = 'A' | 'B' | 'C';

// ---------------------------------------------------------------------------
// 参数与全局状态
// ---------------------------------------------------------------------------
function clampFov(fov: number): number
{
    if (!Number.isFinite(fov) || fov <= 0) return 50;

    return Math.min(170, Math.max(1, fov));
}

const params = new URLSearchParams(location.search);
const rawAssetParam = params.get('asset');
const initialThreshold = Number(params.get('threshold') ?? '1.0');
const initialFov = clampFov(Number(params.get('fov') ?? '50'));
const hudVisible = params.get('hud') !== '0';
const simulateNoWebGpu = params.get('no-webgpu') === '1';
const assetCacheEnabled = params.get('assetCache') === '1';
const ASSET_CACHE_NAME = 'feng3d-virtual-mesh-assets-1056';
const assetCacheState = {
    enabled: assetCacheEnabled,
    hit: false,
    cacheName: ASSET_CACHE_NAME,
    cacheReadMs: 0,
    putMs: 0,
    error: '',
};

// ---------------------------------------------------------------------------
// 资产选择（#1076）：?asset= → 默认完整资产 citadel_1024.vgm → 随仓库发布的预览轻量资产 citadel_128.vgm
//
// 路径一律相对示例页（向上两级 `../../virtual-mesh/`）解析：dev server 下得到 `/virtual-mesh/...`，
// 在 `/preview/engine/` 等子路径部署下得到 `<base>/virtual-mesh/...`，避免绝对根路径 404。
// 可用资产清单由 `vite.config.ts` 的 `virtual-mesh-asset-manifest` 插件生成（`virtual-mesh/manifest.json`，
// 扫描 `resources/virtual-mesh/*.vgm`）：清单存在且不含 citadel_1024.vgm 时直接加载预览轻量资产、不发起
// 404 探测；清单缺失/不可用时仍回退为「探测 citadel_1024.vgm → 404/失败回退 citadel_128.vgm」。
// ---------------------------------------------------------------------------
const DEFAULT_FULL_ASSET_PATH = '../../virtual-mesh/citadel_1024.vgm';
const PREVIEW_ASSET_PATH = '../../virtual-mesh/citadel_128.vgm';
const MANIFEST_ASSET_PATH = '../../virtual-mesh/manifest.json';
const FULL_ASSET_FILENAME = 'citadel_1024.vgm';
const PREVIEW_ASSET_NOTICE = '在线预览使用轻量资产；完整 10M+ 请放置 citadel_1024.vgm 或用 ?asset=';

type AssetSource = 'asset-param' | 'default-full' | 'preview-fallback';

interface AssetCandidate
{
    /** 同源绝对 URL（fetch 用） */
    readonly url: string;
    /** 同源 `pathname + search`（`loadStats.assetUrl` / HUD 展示用，等价于原 `/virtual-mesh/...` 形式） */
    readonly displayUrl: string;
    readonly source: AssetSource;
}

interface AssetAttempt
{
    readonly url: string;
    readonly source: AssetSource;
    readonly ok: boolean;
    readonly error?: string;
}

interface AssetManifestState
{
    readonly url: string;
    /** null 表示清单不可用（走完整资产探测 + 404 回退） */
    readonly assets: string[] | null;
    readonly error: string;
}

/**
 * 解析并校验 `?asset=` / 默认资产路径：仅允许同源 http(s) URL（相对路径按示例页解析），
 * 拒绝跨源、非 http(s) 协议、带凭据 URL 与空值。
 */
function resolveSameOriginAsset(raw: string): { url: string; displayUrl: string }
{
    const text = raw.trim();

    if (!text) throw new Error('资产地址为空');
    let parsed: URL;

    try
    {
        parsed = new URL(text, location.href);
    }
    catch
    {
        throw new Error(`不是合法 URL：${text}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error(`不支持的协议 ${parsed.protocol}`);
    if (parsed.origin !== location.origin) throw new Error(`仅允许同源资产 URL（已拒绝跨源 ${parsed.origin}）`);
    if (parsed.username || parsed.password) throw new Error('资产 URL 不允许包含凭据信息');

    return { url: parsed.href, displayUrl: `${parsed.pathname}${parsed.search}` };
}

/**
 * 构建候选链：`?asset=` 指定优先；否则按资产清单决定是否先探测完整资产 citadel_1024.vgm，
 * 最后始终以预览轻量资产 citadel_128.vgm 兜底（仅当它也失败时才回退 CubeGeometry）。
 */
function buildAssetCandidates(manifestAssets: string[] | null): { candidates: AssetCandidate[]; invalidParamNotice: string }
{
    const candidates: AssetCandidate[] = [];
    let invalidParamNotice = '';
    const preview = resolveSameOriginAsset(PREVIEW_ASSET_PATH);

    if (rawAssetParam !== null)
    {
        try
        {
            const resolved = resolveSameOriginAsset(rawAssetParam);

            candidates.push({ ...resolved, source: 'asset-param' });
            if (resolved.url !== preview.url)
            {
                candidates.push({ ...preview, source: 'preview-fallback' });
            }

            return { candidates, invalidParamNotice };
        }
        catch (err)
        {
            invalidParamNotice = `?asset= 参数无效（${err instanceof Error ? err.message : String(err)}），已忽略并使用默认加载顺序`;
        }
    }

    const full = resolveSameOriginAsset(DEFAULT_FULL_ASSET_PATH);
    // 清单可用且明确不含 citadel_1024.vgm → 直接加载预览轻量资产（在线预览零 404 探测）；
    // 清单不可用或列出完整资产 → 先尝试 citadel_1024.vgm，404/失败再回退预览资产。
    const tryFull = manifestAssets === null || manifestAssets.includes(FULL_ASSET_FILENAME);

    if (tryFull)
    {
        candidates.push({ ...full, source: 'default-full' });
        if (full.url !== preview.url)
        {
            candidates.push({ ...preview, source: 'preview-fallback' });
        }
    }
    else
    {
        candidates.push({ ...preview, source: 'preview-fallback' });
    }

    return { candidates, invalidParamNotice };
}

/** 读取 Vite 插件生成的虚拟几何资产清单；任何失败都返回 assets=null（走保守的探测+回退链）。 */
async function fetchVirtualMeshManifest(): Promise<AssetManifestState>
{
    let displayUrl = '/virtual-mesh/manifest.json';

    try
    {
        const resolved = resolveSameOriginAsset(MANIFEST_ASSET_PATH);

        displayUrl = resolved.displayUrl;
        const response = await fetch(resolved.displayUrl);

        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json() as { assets?: unknown };

        if (!Array.isArray(data.assets)) throw new Error('assets 字段缺失或不是数组');
        const assets = data.assets.filter((item): item is string => typeof item === 'string');

        return { url: displayUrl, assets, error: '' };
    }
    catch (err)
    {
        return { url: displayUrl, assets: null, error: err instanceof Error ? err.message : String(err) };
    }
}

let assetPlan = buildAssetCandidates(null);
let assetManifestState: AssetManifestState = { url: '/virtual-mesh/manifest.json', assets: null, error: '未读取' };
let assetUrl = assetPlan.candidates[0].displayUrl;
let assetSource: AssetSource = assetPlan.candidates[0].source;
let assetPreviewFallback = false;
let assetNotice = assetPlan.invalidParamNotice;
let assetAttempts: AssetAttempt[] = [];

/** 校验下载内容是否为 VGM3 资产（dev server/SPA 宿主可能对缺失文件返回 200 HTML 回退页）。 */
function isVgmBuffer(arrayBuffer: ArrayBuffer): boolean
{
    if (arrayBuffer.byteLength < 128) return false;
    const view = new DataView(arrayBuffer);

    return view.getUint32(0, true) === 0x334d4756 && view.getUint32(4, true) === 3;
}

function assetSourceLabel(source: AssetSource): string
{
    if (source === 'asset-param') return '?asset= 指定';
    if (source === 'default-full') return '默认完整资产 citadel_1024.vgm';

    return '在线预览轻量资产 citadel_128.vgm';
}

function assetSelectionSnapshot(): {
    requestedAssetParam: string | null;
    invalidParamNotice: string;
    assetUrl: string;
    source: AssetSource;
    sourceLabel: string;
    previewFallback: boolean;
    notice: string;
    attempts: AssetAttempt[];
    candidates: { displayUrl: string; source: AssetSource }[];
    manifest: AssetManifestState;
}
{
    return {
        requestedAssetParam: rawAssetParam,
        invalidParamNotice: assetPlan.invalidParamNotice,
        assetUrl,
        source: assetSource,
        sourceLabel: assetSourceLabel(assetSource),
        previewFallback: assetPreviewFallback,
        notice: assetNotice,
        attempts: assetAttempts.map((attempt) => ({ ...attempt })),
        candidates: assetPlan.candidates.map((candidate) => ({ displayUrl: candidate.displayUrl, source: candidate.source })),
        manifest: {
            url: assetManifestState.url,
            assets: assetManifestState.assets ? assetManifestState.assets.slice() : null,
            error: assetManifestState.error,
        },
    };
}

const canvas = byId<HTMLCanvasElement>('webgpu');

interface OrbitState
{
    theta: number;
    phi: number;
    radius: number;
    target: [number, number, number];
}
const orbit: OrbitState = { theta: 0.65, phi: 1.18, radius: DEFAULT_RADIUS, target: [0, 1.8, 0] };
let currentViewId: ViewId = 'A';
let modelCenter: [number, number, number] = [0.08, 1.82, -0.02];
let autoRotate = false;
let continuousRender = false;
let showClusterStats = true;
let cameraObject: Object3D | null = null;
let cameraData: Camera | null = null;
let vmRuntime: VirtualMeshRuntime | null = null;
let vmSceneData: VirtualMeshScene | null = null;
interface BaselineMeshRendererData { __type__: 'MeshRenderer'; geometry: unknown; material: unknown; castShadows: boolean; enabled: boolean; }
let baselineMeshRenderer: BaselineMeshRendererData | null = null;
let baselineObject: Object3D | null = null;
let webgpu: WebGPU | null = null;
let viewLogic: ReturnType<typeof logic> | null = null;
let lastSubmitVersion: number | undefined;
let lastGpuStats: VirtualMeshGpuStats | null = null;
let lastStatsError = '';
let statsReading: Promise<void> | null = null;
let lastStatsReadAt = 0;
let lastStatsReadFrame = -1;
let renderedFrames = 0;
let skippedStaticFrames = 0;
let rafFrames = 0;
let lastRafTs = 0;
let lastRafDt = 0;
let lastVerification: VirtualMeshCpuVerification | null = null;
let lastVerificationError = '';
let adapterInfoText = 'N/A';
let adapterFeatures: string[] = [];
let deviceFeatures: string[] = [];
let deviceLimitsText = '';
let adapterLimitsText = '';
let hasTimestampQuery = false;
let lastGpuMs: number | undefined;
let gpuTimeSamples = 0;
let memoryStats: VirtualMeshMemoryStats | null = null;
let loadStats: VirtualMeshLoadStats | null = null;
let fallbackMode = false;
let readyResolve: (() => void) | null = null;
const readyPromise = new Promise<void>((resolve) => { readyResolve = resolve; });
const mainStartAt = performance.now();
let firstFrameWallMs = 0;

// 滚动窗口（HUD 实时显示；采样时用独立采集器）
const rolling = {
    rafMs: [] as number[],
    cpuFrameMs: [] as number[],
    renderCpuMs: [] as number[],
    submitMs: [] as number[],
    gpuMs: [] as number[],
};
const ROLLING_MAX = 240;

function pushRolling(key: keyof typeof rolling, value: number): void
{
    const arr = rolling[key];

    arr.push(value);
    if (arr.length > ROLLING_MAX) arr.shift();
}

// ---------------------------------------------------------------------------
// 相机 / 视图 / 调试开关
// ---------------------------------------------------------------------------
function applyCamera(): void
{
    if (!cameraObject || !cameraData) return;
    const sinPhi = Math.sin(orbit.phi);
    const pos = {
        x: orbit.target[0] + orbit.radius * sinPhi * Math.sin(orbit.theta),
        y: orbit.target[1] + orbit.radius * Math.cos(orbit.phi),
        z: orbit.target[2] + orbit.radius * sinPhi * Math.cos(orbit.theta),
    };

    reactive(cameraObject).position = pos;
    logic(cameraObject).lookAt({ x: orbit.target[0], y: orbit.target[1], z: orbit.target[2] });
}

function setOrbit(theta: number, phi: number, radius: number): void
{
    orbit.theta = theta;
    orbit.phi = Math.min(Math.PI - 0.12, Math.max(0.12, phi));
    orbit.radius = Math.max(0.05, radius);
    applyCamera();
}

/** 设置相机垂直视场角（度；用于与 VM Studio 视角 fov=48 对齐，默认仍为 50） */
function setFov(fov: number): void
{
    const clamped = clampFov(fov);

    if (cameraData) reactive(cameraData as unknown as { fov: number }).fov = clamped;
    if (vmSceneData) reactive(vmSceneData as { revision: number }).revision = vmSceneData.revision + 1;
    applyCamera();
    updateHud(performance.now(), true);
}

/** 显示/隐藏覆盖层（HUD/状态/诊断/控制面板；用于无 HUD 并排截图） */
function setHudVisible(visible: boolean): void
{
    for (const id of ['hud', 'status', 'diagnostics', 'controls'])
    {
        const el = document.getElementById(id);

        if (el) el.style.display = visible ? '' : 'none';
    }
}

function setViewBookmark(id: string): void
{
    const bookmark = VIEW_BOOKMARKS.find((b) => b.id === id) ?? VIEW_BOOKMARKS[0];

    currentViewId = bookmark.id;
    orbit.target = [modelCenter[0], modelCenter[1], modelCenter[2]];
    setOrbit(bookmark.theta, bookmark.phi, bookmark.radiusRadii * DEFAULT_RADIUS);
    syncActiveButtons();
    updateHud(performance.now(), true);
}

function getCameraState(): {
    view: ViewId; bookmark: ViewBookmark; theta: number; phi: number; radius: number;
    target: [number, number, number]; position?: { x: number; y: number; z: number };
    fov: number; near: number; far: number; aspect: number; modelScale: number;
    canvas: { width: number; height: number; clientWidth: number; clientHeight: number; dpr: number };
} 
{
    const cam = cameraObject as unknown as { position?: { x: number; y: number; z: number }; components?: unknown[] } | null;
    const camComp = (cam?.components?.[0] ?? {}) as { fov?: number; near?: number; far?: number; aspect?: number };
    const bookmark = VIEW_BOOKMARKS.find((b) => b.id === currentViewId) ?? VIEW_BOOKMARKS[0];

    return {
        view: currentViewId,
        bookmark,
        theta: orbit.theta,
        phi: orbit.phi,
        radius: orbit.radius,
        target: [...orbit.target] as [number, number, number],
        position: cam?.position ? { x: cam.position.x, y: cam.position.y, z: cam.position.z } : undefined,
        fov: camComp.fov ?? 50,
        near: camComp.near ?? 0.05,
        far: camComp.far ?? 2000,
        aspect: camComp.aspect ?? 1,
        modelScale: 1,
        canvas: { width: canvas.width, height: canvas.height, clientWidth: canvas.clientWidth, clientHeight: canvas.clientHeight, dpr: devicePixelRatio },
    };
}

function setDebugMode(mode: VirtualMeshDebugMode): void
{
    if (!vmSceneData) return;
    reactive(vmSceneData as { debugMode: VirtualMeshDebugMode }).debugMode = mode;
    syncActiveButtons();
    updateHud(performance.now(), true);
}

function setMode(mode: 'virtual' | 'static'): void
{
    if (!vmSceneData) return;
    reactive(vmSceneData as { mode: 'virtual' | 'static' }).mode = mode;
    if (baselineMeshRenderer) reactive(baselineMeshRenderer as { enabled: boolean }).enabled = mode === 'static';
    syncActiveButtons();
    updateHud(performance.now(), true);
}

function setThreshold(px: number): void
{
    if (!vmSceneData) return;
    reactive(vmSceneData as { errorThresholdPx: number }).errorThresholdPx = px;
    byId<HTMLInputElement>('threshold').value = String(px);
    byId('threshold-val').textContent = `${px.toFixed(2)} px`;
    updateHud(performance.now(), true);
}

function setCulling(frustum: boolean, backface: boolean): void
{
    if (!vmSceneData) return;
    reactive(vmSceneData as { frustumCulling: boolean }).frustumCulling = frustum;
    reactive(vmSceneData as { backfaceCulling: boolean }).backfaceCulling = backface;
    (byId<HTMLInputElement>('frustum-cull')).checked = frustum;
    (byId<HTMLInputElement>('backface-cull')).checked = backface;
    updateHud(performance.now(), true);
}

function setShowClusterStats(on: boolean): void
{
    showClusterStats = on;
    (byId<HTMLInputElement>('show-cluster-stats')).checked = on;
    updateHud(performance.now(), true);
}

function setContinuousRender(on: boolean): void
{
    continuousRender = on;
    (byId<HTMLInputElement>('continuous-render')).checked = on;
}

function syncActiveButtons(): void
{
    document.querySelectorAll<HTMLButtonElement>('#controls button[data-view]').forEach((b) =>
    {
        b.classList.toggle('active', b.dataset.view === currentViewId);
    });
    document.querySelectorAll<HTMLButtonElement>('#controls button[data-debug]').forEach((b) =>
    {
        b.classList.toggle('active', vmSceneData !== null && b.dataset.debug === vmSceneData.debugMode);
    });
    document.querySelectorAll<HTMLButtonElement>('#controls button[data-mode]').forEach((b) =>
    {
        b.classList.toggle('active', vmSceneData !== null && b.dataset.mode === vmSceneData.mode);
    });
}

function reactiveSceneGet<K extends 'mode' | 'debugMode' | 'errorThresholdPx'>(key: K): VirtualMeshScene[K]
{
    return (reactive(vmSceneData as VirtualMeshScene) as VirtualMeshScene)[key];
}

// ---------------------------------------------------------------------------
// 回退路径
// ---------------------------------------------------------------------------
function showNoWebGpuFallback(reason: string): void
{
    fallbackMode = true;
    hideProgress();
    setStatus('回退：无可用 WebGPU');
    showBanner(
        'WebGPU 不可用（已给出明确提示，未白屏崩溃）',
        `${reason}\n\n`
        + '虚拟几何示例页需要支持 WebGPU 的桌面 Chrome/Edge（WebGPU 1.0 Core + bgra8unorm-storage）。\n'
        + '请使用 Chrome/Edge 113+（本验收环境：Chrome 159 headless），或检查 chrome://gpu。',
    );
    byId('hud').textContent = '回退模式：WebGPU 不可用（无渲染输出，仅提示）。';
    byId('controls').style.display = 'none';
    readyResolve?.();
}

async function runMeshFallbackScene(reason: string): Promise<void>
{
    fallbackMode = true;
    hideProgress();
    setStatus('回退：现有网格渲染路径（CubeGeometry）');
    showBanner(
        '虚拟几何不可用，已回退到现有网格渲染路径',
        `${reason}\n\n回退场景：feng3d 现有 MeshRenderer + CubeGeometry + ForwardRenderer（不依赖虚拟几何资产）。`,
    );
    if (!webgpu) return;
    const fallbackView: View = {
        __type__: 'View',
        canvas,
        root: {
            __type__: 'Object3D',
            name: 'FallbackScene',
            components: [{
                __type__: 'Scene',
                background: { __type__: 'Color4', r: 0.05, g: 0.07, b: 0.1, a: 1 },
            }],
            children: [{
                __type__: 'Object3D',
                name: 'FallbackCamera',
                position: { x: 0, y: 0.8, z: 3.4 },
                rotation: { x: -0.23, y: 0, z: 0 },
                components: [{ __type__: 'PerspectiveCamera', fov: 50 }],
            }, {
                __type__: 'Object3D',
                name: 'FallbackCube',
                rotation: { x: 0.35, y: 0.6, z: 0 },
                components: [{
                    __type__: 'MeshRenderer',
                    geometry: { __type__: 'CubeGeometry' },
                    material: {
                        __type__: 'ColorMaterial',
                        uniforms: { u_diffuseInput: { __type__: 'Color4', r: 0.35, g: 0.72, b: 0.95, a: 1 } },
                    },
                }],
            }],
        },
    };
    const fbLogic = logic(fallbackView);

    viewLogic = fbLogic as unknown as ReturnType<typeof logic>;
    ticker.onframe(() => { webgpu?.submit(fbLogic.submit); });
    byId('hud').textContent = `回退模式：现有网格渲染路径\n原因：${reason}`;
    readyResolve?.();
}

// ---------------------------------------------------------------------------
// 可选冷/热缓存资产获取（?assetCache=1：Cache Storage 持久缓存）
//
// 说明：M1 为整包 fetch 加载。Chromium 的 HTTP 缓存不保留 154 MB 大条目（实测二次导航仍全量
// 传输），因此热缓存对照走示例页可选的 Cache Storage 路径：首次网络 fetch 后写入 Cache Storage
// （putMs 单列、不计入 fetchMs），再次加载从 Cache Storage 读出（fetchMs = 缓存读取耗时）。
// 默认关闭（不传 assetCache=1 时仍走运行时内置 fetch）。
// ---------------------------------------------------------------------------
async function cachedAssetFetcher(targetUrl: string): Promise<{ arrayBuffer: ArrayBuffer; fetchMs: number }>
{
    const cache = await caches.open(ASSET_CACHE_NAME);
    const tLookup = performance.now();

    try
    {
        const hit = await cache.match(targetUrl);

        if (hit)
        {
            const arrayBuffer = await hit.arrayBuffer();
            const fetchMs = performance.now() - tLookup;

            assetCacheState.hit = true;
            assetCacheState.cacheReadMs = fetchMs;

            return { arrayBuffer, fetchMs };
        }
    }
    catch (e)
    {
        assetCacheState.error = String(e);
    }

    const t0 = performance.now();
    const response = await fetch(targetUrl);

    if (!response.ok) throw new Error(`资产加载失败：${targetUrl}（HTTP ${response.status}）`);
    const arrayBuffer = await response.arrayBuffer();
    const fetchMs = performance.now() - t0;

    try
    {
        const tPut = performance.now();

        await cache.put(targetUrl, new Response(arrayBuffer));
        assetCacheState.putMs = performance.now() - tPut;
    }
    catch (e)
    {
        assetCacheState.error = String(e);
    }

    return { arrayBuffer, fetchMs };
}

/** 按候选资产取字节：`?assetCache=1` 时走 Cache Storage，否则直接 fetch（含 HTTP 状态错误）。 */
async function fetchAssetBuffer(candidate: AssetCandidate): Promise<{ arrayBuffer: ArrayBuffer; fetchMs: number }>
{
    if (assetCacheEnabled) return cachedAssetFetcher(candidate.displayUrl);
    const t0 = performance.now();
    const response = await fetch(candidate.displayUrl);

    if (!response.ok) throw new Error(`资产加载失败：${candidate.displayUrl}（HTTP ${response.status}）`);
    const arrayBuffer = await response.arrayBuffer();

    return { arrayBuffer, fetchMs: performance.now() - t0 };
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
async function main(): Promise<void>
{
    // Vite dev 下模块请求较多，默认 resource timing 缓冲（250 条）会把 154 MB 资产条目挤掉；扩到 2000 条
    if (typeof performance.setResourceTimingBufferSize === 'function') performance.setResourceTimingBufferSize(2000);

    if (simulateNoWebGpu || !navigator.gpu)
    {
        showNoWebGpuFallback(simulateNoWebGpu ? 'URL 参数 no-webgpu=1（模拟 WebGPU 不可用）' : 'navigator.gpu 不存在（浏览器不支持 WebGPU 或未启用）');

        return;
    }

    setStatus('请求 WebGPU adapter…');
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });

    if (!adapter)
    {
        showNoWebGpuFallback('navigator.gpu.requestAdapter() 返回 null（无可用 GPU 适配器）');

        return;
    }

    adapter.features.forEach((f) => adapterFeatures.push(f));
    adapterInfoText = (() =>
    {
        const info = (adapter as unknown as { info?: { vendor?: string; architecture?: string; device?: string; description?: string } }).info;

        return info
            ? `${info.vendor ?? '?'} / ${info.architecture ?? '?'} / ${info.device ?? '?'} / ${info.description ?? ''}`
            : 'N/A';
    })();
    const hasBgraStorage = adapterFeatures.includes('bgra8unorm-storage');

    hasTimestampQuery = adapterFeatures.includes('timestamp-query');
    adapterLimitsText = `maxStorageBuffersPerShaderStage=${adapter.limits.maxStorageBuffersPerShaderStage}, maxStorageBufferBindingSize=${adapter.limits.maxStorageBufferBindingSize}, maxBufferSize=${adapter.limits.maxBufferSize}`;

    if (!hasBgraStorage)
    {
        showNoWebGpuFallback('适配器不支持 bgra8unorm-storage（@feng3d/webgpu 画布配置当前固定请求 STORAGE_BINDING）');

        return;
    }

    const requestFeatures: GPUFeatureName[] = [];

    if (hasTimestampQuery) requestFeatures.push('timestamp-query');
    requestFeatures.push('bgra8unorm-storage');
    const requestedLimits = {
        maxStorageBufferBindingSize: Math.min(adapter.limits.maxStorageBufferBindingSize, 512 * 1024 * 1024),
        maxBufferSize: Math.min(adapter.limits.maxBufferSize, 512 * 1024 * 1024),
    };

    setStatus('初始化 @feng3d/webgpu（独占 device）…');
    webgpu = await new WebGPU().init({ powerPreference: 'high-performance' }, {
        requiredFeatures: requestFeatures,
        requiredLimits: requestedLimits,
    });
    const device = webgpu.device;

    device.features.forEach((f) => deviceFeatures.push(f));
    deviceLimitsText = `maxStorageBuffersPerShaderStage=${device.limits.maxStorageBuffersPerShaderStage}, maxStorageBufferBindingSize=${device.limits.maxStorageBufferBindingSize}, maxBufferSize=${device.limits.maxBufferSize}`;
    device.addEventListener('uncapturederror', (ev) =>
    {
        validationErrors.push((ev as GPUUncapturedErrorEvent).error.message);
    });

    try
    {
        const tInit = performance.now();

        // 1) 资产选择与预取：#1076 加载顺序 `?asset=` → 默认完整资产 citadel_1024.vgm →
        //    随仓库发布的预览轻量资产 citadel_128.vgm（404/加载失败逐级回退；只有预览资产也失败时
        //    才由外层 catch 回退现有网格路径，不直接回退 CubeGeometry）。
        //    先读 Vite 插件生成的资产清单：在线预览/静态站清单只含 citadel_128.vgm 时直接加载预览资产，
        //    不发起 citadel_1024.vgm 的 404 探测；本地放入完整资产或清单不可用时按完整→预览回退。
        if (assetPlan.candidates[0].source !== 'asset-param')
        {
            assetManifestState = await fetchVirtualMeshManifest();
            assetPlan = buildAssetCandidates(assetManifestState.assets);
            assetUrl = assetPlan.candidates[0].displayUrl;
            assetSource = assetPlan.candidates[0].source;
        }
        const attempts: AssetAttempt[] = [];
        let prefetched: { candidate: AssetCandidate; arrayBuffer: ArrayBuffer; fetchMs: number } | null = null;

        for (const candidate of assetPlan.candidates)
        {
            const displayName = candidate.displayUrl.split('/').pop() ?? candidate.displayUrl;

            setStatus(`加载虚拟几何资产（fetch ${displayName}）…`);
            try
            {
                const fetched = await fetchAssetBuffer(candidate);

                if (!isVgmBuffer(fetched.arrayBuffer))
                {
                    if (assetCacheEnabled)
                    {
                        // 避免把 SPA/HTML 回退页缓存进 Cache Storage
                        try
                        {
                            const cache = await caches.open(ASSET_CACHE_NAME);

                            await cache.delete(candidate.displayUrl);
                        }
                        catch { /* 忽略缓存清理失败 */ }
                    }
                    throw new Error(`资产内容不是合法的 VGM3（${fetched.arrayBuffer.byteLength} B；可能是 dev server/SPA 对缺失文件的 HTML 回退）`);
                }
                prefetched = { candidate, ...fetched };
                attempts.push({ url: candidate.displayUrl, source: candidate.source, ok: true });
                break;
            }
            catch (err)
            {
                const message = err instanceof Error ? err.message : String(err);

                attempts.push({ url: candidate.displayUrl, source: candidate.source, ok: false, error: message });
                console.info(`[VirtualMeshMetricsDemo] 资产候选不可用（${candidate.source}）：${message}`);
            }
        }
        assetAttempts = attempts;
        if (!prefetched)
        {
            const detail = attempts.map((attempt) => `${attempt.url}（${attempt.error ?? '未知错误'}）`).join('；');

            throw new Error(`资产加载失败（候选均不可用：${detail}）`);
        }
        assetUrl = prefetched.candidate.displayUrl;
        assetSource = prefetched.candidate.source;
        assetPreviewFallback = prefetched.candidate.source === 'preview-fallback';
        const noticeLines: string[] = [];

        if (assetPlan.invalidParamNotice) noticeLines.push(assetPlan.invalidParamNotice);
        if (assetPreviewFallback)
        {
            const failures = attempts.filter((attempt) => !attempt.ok);
            const failureDetail = failures.map((attempt) => `${attempt.url}${attempt.error ? `：${attempt.error}` : ''}`).join('；');
            const fallbackFile = assetUrl.split('/').pop() ?? assetUrl;

            noticeLines.push(`${PREVIEW_ASSET_NOTICE}（当前离线页加载 ${fallbackFile} 轻量资产${failureDetail ? `；前置候选失败：${failureDetail}` : ''}）`);
        }
        assetNotice = noticeLines.join('\n');
        setNotice(assetNotice);

        // 预取结果直接注入运行时，避免二次 fetch；运行时仅首次调用 fetchAsset 时消费预取缓冲
        const prefetchedAsset = prefetched;
        let prefetchedConsumed = false;
        const fetchAsset = async (requestedUrl: string) =>
        {
            if (!prefetchedConsumed)
            {
                prefetchedConsumed = true;

                return { arrayBuffer: prefetchedAsset.arrayBuffer, fetchMs: prefetchedAsset.fetchMs };
            }
            const fallbackCandidate: AssetCandidate = { url: requestedUrl, displayUrl: requestedUrl, source: assetSource };

            return fetchAssetBuffer(fallbackCandidate);
        };

        vmSceneData = createVirtualMeshScene({ assetUrl, errorThresholdPx: initialThreshold });
        const camObj: Object3D = {
            __type__: 'Object3D',
            name: 'Main Camera',
            position: { x: 6, y: 6, z: 9 },
            components: [{ __type__: 'PerspectiveCamera', fov: initialFov, near: 0.05, far: 2000, aspect: 1 }],
        };
        cameraObject = camObj;
        const lightObject: Object3D = {
            __type__: 'Object3D',
            name: 'Sun',
            rotation: { x: Math.PI / 2, y: 0, z: 0 },
            components: [{
                __type__: 'DirectionalLight',
                intensity: 2.6,
                color: { __type__: 'Color3', r: 1, g: 1, b: 1 },
                shadowType: 0,
            }],
        };
        const root: Object3D = {
            __type__: 'Object3D',
            name: 'VirtualMeshMetricsDemo',
            components: [{
                __type__: 'Scene',
                background: { __type__: 'Color4', r: VIRTUAL_MESH_BACKGROUND[0], g: VIRTUAL_MESH_BACKGROUND[1], b: VIRTUAL_MESH_BACKGROUND[2], a: 1 },
                ambientColor: { __type__: 'Color4', r: 1, g: 1, b: 1, a: 0.55 },
            }],
            children: [camObj, lightObject],
        };
        const view: View = {
            __type__: 'View',
            canvas,
            root,
            // 显式声明 pass 序列：Cull（compute）→ main（清屏/静态基线）→ Shade（间接绘制）
            passes: ['VirtualMeshCull', 'main', 'VirtualMeshShade'],
        };

        // 2) 加载/解码/解包（纯 CPU）+ 注册 pass 贡献者与运行时
        vmRuntime = await createVirtualMeshRuntime({
            webgpu,
            view,
            data: vmSceneData,
            enableTimestamp: hasTimestampQuery,
            onProgress: (stage) => setStatus(`加载虚拟几何资产（${stage}）…`),
            fetchAsset,
        });
        loadStats = vmRuntime.loadStats;
        const runtimeCreateMs = performance.now() - tInit;
        (window as unknown as { __vmMetricsRuntimeCreateMs?: number }).__vmMetricsRuntimeCreateMs = runtimeCreateMs;
        const center: [number, number, number] = [
            (loadStats.aabbMin[0] + loadStats.aabbMax[0]) * 0.5,
            (loadStats.aabbMin[1] + loadStats.aabbMax[1]) * 0.5,
            (loadStats.aabbMin[2] + loadStats.aabbMax[2]) * 0.5,
        ];

        modelCenter = center;

        // 2) 静态网格基线（LOD0 叶簇，同解码数据）挂到场景（默认关闭，静态基线模式启用）
        baselineMeshRenderer = {
            __type__: 'MeshRenderer',
            geometry: vmRuntime.baseline as unknown as Geometrys,
            material: {
                __type__: 'ColorMaterial',
                uniforms: {
                    u_diffuseInput: { __type__: 'Color4', r: 1, g: 1, b: 1, a: 1 },
                },
            },
            castShadows: false,
            enabled: false,
        };
        baselineObject = {
            __type__: 'Object3D',
            name: 'StaticBaseline',
            scale: { x: 1, y: 1, z: 1 },
            components: [baselineMeshRenderer as never],
        };
        (root.children as Object3D[]).push(baselineObject);

        // 3) 创建 ViewLogic（此后所有渲染统一走 webgpu.submit(viewLogic.submit)）
        viewLogic = logic(view);

        // 4) 初始相机（固定视角书签 A）与 HUD
        cameraData = camObj.components![0] as unknown as Camera;
        setViewBookmark('A');
        hideProgress();
        setStatus(assetPreviewFallback
            ? `就绪（虚拟几何示例页与量化指标；在线预览轻量资产 ${assetUrl.split('/').pop() ?? assetUrl}）`
            : '就绪（虚拟几何示例页与量化指标）');
        if (!hudVisible) setHudVisible(false);
        syncActiveButtons();

        // 5) 帧循环（ticker rAF）
        ticker.onframe(() =>
        {
            const now = performance.now();

            if (lastRafTs > 0) lastRafDt = now - lastRafTs;
            lastRafTs = now;
            rafFrames++;
            if (autoRotate)
            {
                orbit.theta += 0.012;
                applyCamera();
            }
            if (continuousRender)
            {
                // 基准连续渲染：不改变相机/阈值，仅递增 revision（运行时 uniform computed 依赖它）并刷新相机对象
                // 触发按需呈现重新提交；关闭后仍保持「静止不重复提交」不变量。
                if (vmSceneData) reactive(vmSceneData as { revision: number }).revision = vmSceneData.revision + 1;
                applyCamera();
            }
            const wg = webgpu;
            const vl = viewLogic;
            const tFrameStart = performance.now();
            let submitMs = 0;
            let submitted = false;

            if (wg && vl)
            {
                const before = wg.submitCount;
                const submit = vl.submit;
                const version = (submit as { version?: number }).version;
                const t0 = performance.now();

                wg.submit(submit);
                submitMs = performance.now() - t0;
                const after = wg.submitCount;

                lastSubmitVersion = version;
                if (after > before)
                {
                    submitted = true;
                    if (renderedFrames === 0 && vmRuntime)
                    {
                        vmRuntime.uploadSubmitMs = submitMs;
                        firstFrameWallMs = performance.now() - mainStartAt;
                    }
                    renderedFrames++;
                    resolveFrameWaiters();
                }
                else
                {
                    skippedStaticFrames++;
                }
            }
            const tAfterRender = performance.now();

            maybeReadStats(now);
            updateHud(now);
            const tEnd = performance.now();

            // GPU timestamp 采样（仅 timestamp-query 可用；runtime 在本包 VirtualMeshShade pass 上打点）
            let gpuSample: number | undefined;

            if (vmRuntime && hasTimestampQuery && !fallbackMode)
            {
                const cur = vmRuntime.getGpuTimeMs();
                const countNow = vmRuntime.getGpuTimeSamples();

                if (countNow > gpuTimeSamples && cur !== undefined)
                {
                    gpuSample = cur;
                    gpuTimeSamples = countNow;
                    lastGpuMs = cur;
                }
            }

            if (submitted || continuousRender)
            {
                if (lastRafDt > 0) pushRolling('rafMs', lastRafDt);
                pushRolling('cpuFrameMs', tEnd - tFrameStart);
                pushRolling('renderCpuMs', tAfterRender - tFrameStart);
                pushRolling('submitMs', submitMs);
                if (gpuSample !== undefined) pushRolling('gpuMs', gpuSample);
            }
            if (collector && collector.active)
            {
                collectFrame({
                    rafMs: lastRafDt > 0 ? lastRafDt : null,
                    cpuFrameMs: tEnd - tFrameStart,
                    renderCpuMs: tAfterRender - tFrameStart,
                    submitMs,
                    gpuMs: gpuSample ?? null,
                    submitted,
                });
            }
        });

        readyResolve?.();
    }
    catch (err)
    {
        console.warn('[VirtualMeshMetricsDemo] 虚拟几何初始化失败，回退到现有网格路径：', err);
        await runMeshFallbackScene(`虚拟几何初始化失败：${err instanceof Error ? err.message : String(err)}`);
    }
}

// ---------------------------------------------------------------------------
// 帧等待 / 统计回读 / 采样
// ---------------------------------------------------------------------------
const frameWaiters: { target: number; resolve: () => void }[] = [];

function waitFrames(count: number): Promise<void>
{
    if (count <= 0) return Promise.resolve();

    return new Promise<void>((resolve) => frameWaiters.push({ target: renderedFrames + count, resolve }));
}

function waitRafFrames(count: number): Promise<void>
{
    if (count <= 0) return Promise.resolve();

    return new Promise<void>((resolve) =>
    {
        let n = 0;
        const step = () =>
        {
            n++;
            if (n >= count) resolve();
            else requestAnimationFrame(step);
        };

        requestAnimationFrame(step);
    });
}

function resolveFrameWaiters(): void
{
    for (let i = frameWaiters.length - 1; i >= 0; i--)
    {
        if (renderedFrames >= frameWaiters[i].target)
        {
            const w = frameWaiters.splice(i, 1)[0];

            w.resolve();
        }
    }
}

interface FrameCollector
{
    active: boolean;
    remaining: number;
    frames: number;
    samples: {
        rafMs: number[];
        cpuFrameMs: number[];
        renderCpuMs: number[];
        submitMs: number[];
        gpuMs: number[];
    };
    startedAt: number;
    submitBefore: number;
    renderedBefore: number;
    resolve: () => void;
}
let collector: FrameCollector | null = null;

function collectFrame(frame: { rafMs: number | null; cpuFrameMs: number; renderCpuMs: number; submitMs: number; gpuMs: number | null; submitted: boolean }): void
{
    if (!collector || !collector.active) return;
    const s = collector.samples;

    collector.frames++;
    if (frame.rafMs !== null) s.rafMs.push(round(frame.rafMs, 3));
    s.cpuFrameMs.push(round(frame.cpuFrameMs, 3));
    s.renderCpuMs.push(round(frame.renderCpuMs, 3));
    s.submitMs.push(round(frame.submitMs, 3));
    if (frame.gpuMs !== null) s.gpuMs.push(round(frame.gpuMs, 4));
    collector.remaining--;
    if (collector.remaining <= 0)
    {
        collector.active = false;
        collector.resolve();
    }
}

function maybeReadStats(now: number): void
{
    if (!vmRuntime || statsReading) return;
    if (renderedFrames === lastStatsReadFrame || renderedFrames === 0) return;
    if (now - lastStatsReadAt < 160) return;
    const readingFrame = renderedFrames;

    statsReading = (async () =>
    {
        try
        {
            lastGpuStats = await vmRuntime!.readGpuStats();
            lastStatsError = '';
            memoryStats = vmRuntime!.getMemoryStats();
        }
        catch (e)
        {
            lastStatsError = String(e);
        }
        finally
        {
            lastStatsReadFrame = readingFrame;
            lastStatsReadAt = performance.now();
            statsReading = null;
        }
    })();
}

async function waitIdle(): Promise<void>
{
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    if (statsReading) await statsReading;
    if (webgpu) await webgpu.device.queue.onSubmittedWorkDone();
    if (statsReading) await statsReading;
}

// ---------------------------------------------------------------------------
// 量化指标：加载 / 显存 / 采样
// ---------------------------------------------------------------------------
function resourceTimingForAsset(): {
    duration: number; transferSize: number; encodedBodySize: number; decodedBodySize: number;
    nextHopProtocol: string; deliveryType?: string; fetchStart: number; responseEnd: number;
} | null
{
    const entries = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
    const name = assetUrl.split('/').pop() ?? assetUrl;
    const hit = entries.filter((e) => e.name.includes(name)).pop();

    if (!hit) return null;

    return {
        duration: round(hit.duration, 2),
        transferSize: hit.transferSize,
        encodedBodySize: hit.encodedBodySize,
        decodedBodySize: hit.decodedBodySize,
        nextHopProtocol: hit.nextHopProtocol,
        deliveryType: (hit as PerformanceResourceTiming & { deliveryType?: string }).deliveryType,
        fetchStart: round(hit.fetchStart, 2),
        responseEnd: round(hit.responseEnd, 2),
    };
}

function getLoadInfo(): {
    loadStats: VirtualMeshLoadStats | null;
    uploadSubmitMs: number;
    runtimeCreateMs: number;
    initToFirstFrameMs: number;
    pipelineTotalMs: number;
    cacheHint: string;
    assetCache: { enabled: boolean; hit: boolean; cacheName: string; cacheReadMs: number; putMs: number; error: string };
    resourceTiming: ReturnType<typeof resourceTimingForAsset>;
    navigation: { domContentLoadedMs: number; loadEventMs: number; transferSize: number } | null;
} 
{
    const ls = loadStats;
    const rt = resourceTimingForAsset();
    const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    const uploadSubmitMs = vmRuntime?.uploadSubmitMs ?? 0;
    const runtimeCreateMs = (window as unknown as { __vmMetricsRuntimeCreateMs?: number }).__vmMetricsRuntimeCreateMs ?? 0;
    const pipelineTotalMs = ls
        ? ls.fetchMs + ls.parseMs + ls.decodeMs + ls.unpackMs + ls.baselineMs + ls.hashMs + uploadSubmitMs
        : 0;
    const cacheHint = rt
        ? (rt.transferSize === 0
            ? 'memory/disk cache hit（transferSize=0）'
            : (rt.transferSize < rt.encodedBodySize
                ? `HTTP cache reused/revalidated（transferSize=${rt.transferSize} < encodedBodySize=${rt.encodedBodySize}）`
                : 'full body transferred（network）'))
        : 'unknown';

    return {
        loadStats: ls ? { ...ls, aabbMin: [...ls.aabbMin] as [number, number, number], aabbMax: [...ls.aabbMax] as [number, number, number],
            decodedAabbMin: [...ls.decodedAabbMin] as [number, number, number], decodedAabbMax: [...ls.decodedAabbMax] as [number, number, number],
            bucketBases: [...ls.bucketBases] as [number, number, number, number], bucketCaps: [...ls.bucketCaps] as [number, number, number, number] } : null,
        uploadSubmitMs: round(uploadSubmitMs, 3),
        runtimeCreateMs: round(runtimeCreateMs, 2),
        initToFirstFrameMs: round(firstFrameWallMs, 2),
        pipelineTotalMs: round(pipelineTotalMs, 2),
        cacheHint,
        assetCache: {
            enabled: assetCacheState.enabled,
            hit: assetCacheState.hit,
            cacheName: assetCacheState.cacheName,
            cacheReadMs: round(assetCacheState.cacheReadMs, 2),
            putMs: round(assetCacheState.putMs, 2),
            error: assetCacheState.error,
        },
        resourceTiming: rt,
        navigation: nav ? {
            domContentLoadedMs: round(nav.domContentLoadedEventEnd, 2),
            loadEventMs: round(nav.loadEventEnd, 2),
            transferSize: nav.transferSize,
        } : null,
    };
}

function getMemoryBreakdown(): {
    stats: VirtualMeshMemoryStats | null;
    pagePool: { pageCount: number; pageSizeBytes: number; capacityBytes: number; capacityMiB: number; decodedBytes: number; decodedMiB: number };
    geometryBytes: VirtualMeshMemoryStats['geometryBytes'] | null;
    geometryTotalMiB: number;
    staticBaselineBytes: number;
    asset: { bytes: number; MiB: number; bytesPerSourceTriangle: number; sourceTriangles: number; sourceVertices: number; dagTriangles: number; totalClusters: number; totalPages: number; totalGroups: number; maxLodLevel: number } | null;
    gpubuffer: { bufferMemoryBytes: number; bufferMemoryMiB: number; bufferCount: number; textureMemoryBytes: number; textureMemoryMiB: number; textureCount: number; deviceTotalBytes: number; deviceTotalMiB: number };
} 
{
    const ms = vmRuntime ? vmRuntime.getMemoryStats() : memoryStats;
    const ls = loadStats;
    const pageSizeBytes = ls?.pageSizeBytes ?? 0;
    const pageCount = ls?.totalPages ?? 0;

    return {
        stats: ms,
        pagePool: {
            pageCount,
            pageSizeBytes,
            capacityBytes: pageCount * pageSizeBytes,
            capacityMiB: round((pageCount * pageSizeBytes) / 1024 / 1024, 2),
            decodedBytes: ls?.totalDecodedBytes ?? 0,
            decodedMiB: round((ls?.totalDecodedBytes ?? 0) / 1024 / 1024, 2),
        },
        geometryBytes: ms?.geometryBytes ?? null,
        geometryTotalMiB: round((ms?.geometryBytes.total ?? 0) / 1024 / 1024, 2),
        staticBaselineBytes: ms?.baselineBytes ?? 0,
        asset: ls ? {
            bytes: ls.assetBytes,
            MiB: round(ls.assetBytes / 1024 / 1024, 2),
            bytesPerSourceTriangle: round(ls.assetBytes / Math.max(1, ls.sourceTriangles), 3),
            sourceTriangles: ls.sourceTriangles,
            sourceVertices: ls.sourceVertices,
            dagTriangles: ls.dagTriangles,
            totalClusters: ls.totalClusters,
            totalPages: ls.totalPages,
            totalGroups: ls.totalGroups,
            maxLodLevel: ls.maxLodLevel,
        } : null,
        gpubuffer: {
            bufferMemoryBytes: ms?.deviceBufferMemory ?? 0,
            bufferMemoryMiB: round((ms?.deviceBufferMemory ?? 0) / 1024 / 1024, 2),
            bufferCount: ms?.bufferCount ?? 0,
            textureMemoryBytes: ms?.textureMemory ?? 0,
            textureMemoryMiB: round((ms?.textureMemory ?? 0) / 1024 / 1024, 2),
            textureCount: ms?.textureCount ?? 0,
            deviceTotalBytes: ms?.deviceTotalMemory ?? 0,
            deviceTotalMiB: round((ms?.deviceTotalMemory ?? 0) / 1024 / 1024, 2),
        },
    };
}

interface SamplingOptions
{
    view?: string;
    mode?: 'virtual' | 'static';
    warmupFrames?: number;
    sampleFrames?: number;
    /** 为 true 时保持调用前设置的相机（target/orbit/fov），不重置为 A/B/C 书签（同资产同相机对比用） */
    keepCamera?: boolean;
}

interface SamplingResult
{
    view: ViewId;
    mode: 'virtual' | 'static';
    keepCamera: boolean;
    warmupFrames: number;
    sampleFrames: number;
    renderedDuringWarmup: number;
    renderedDuringSample: number;
    submitDelta: number;
    durationMs: number;
    startedAt: string;
    camera: ReturnType<typeof getCameraState>;
    summary: {
        rafMs: ReturnType<typeof summarize> & { fpsP50: number; fpsP95: number };
        cpuFrameMs: ReturnType<typeof summarize>;
        renderCpuMs: ReturnType<typeof summarize>;
        submitMs: ReturnType<typeof summarize>;
        gpuMs: ReturnType<typeof summarize> & { available: boolean; gpuFpsP50: number; gpuFpsP95: number; note: string };
    };
    gpuStats: VirtualMeshGpuStats | null;
    statistics: {
        method: string;
        camera: string;
        warmupFrames: number;
        sampleFrames: number;
        percentile: string;
        gpuTimestampScope: string;
        continuousRender: string;
    };
    samples: {
        rafMs: number[];
        cpuFrameMs: number[];
        renderCpuMs: number[];
        submitMs: number[];
        gpuMs: number[];
    };
}

let lastSample: {
    view: ViewId; mode: 'virtual' | 'static'; warmupFrames: number; sampleFrames: number;
    summary: SamplingResult['summary']; gpuStats: VirtualMeshGpuStats | null;
} | null = null;

async function runSampling(options: SamplingOptions = {}): Promise<SamplingResult>
{
    if (!vmRuntime || !webgpu) throw new Error('runtime 未就绪');
    if (fallbackMode) throw new Error('当前处于回退模式，无法采样');
    if (collector) throw new Error('采样已在进行中');
    const view = (['A', 'B', 'C'].includes(String(options.view)) ? String(options.view) : currentViewId) as ViewId;
    const mode: 'virtual' | 'static' = options.mode === 'static' ? 'static' : 'virtual';
    const keepCamera = options.keepCamera === true;
    const warmupFrames = Math.max(0, Math.floor(options.warmupFrames ?? 60));
    const sampleFrames = Math.max(1, Math.floor(options.sampleFrames ?? 300));
    const prevAutoRotate = autoRotate;
    const prevContinuous = continuousRender;

    autoRotate = false;
    (byId<HTMLInputElement>('auto-rotate')).checked = false;
    setContinuousRender(true);
    setMode(mode);
    if (!keepCamera) setViewBookmark(view);
    await waitIdle();
    await waitRafFrames(2);
    await waitIdle();

    // 预热：等待 ≥warmupFrames 个实际渲染提交帧（按 renderedFrames 计，避免 rAF 抖动/跳帧导致实际预热不足），不记录样本
    const warmupRenderedBefore = renderedFrames;

    await waitFrames(warmupFrames);
    await waitIdle();
    const renderedDuringWarmup = renderedFrames - warmupRenderedBefore;

    // 采样：每个 rAF 由 ticker 采集 rafMs / cpuFrameMs / renderCpuMs / submitMs / gpuMs
    const gpuSamplesBefore = vmRuntime.getGpuTimeSamples();
    const submitBefore = webgpu.submitCount;
    const renderedBefore = renderedFrames;
    const startedAtMs = performance.now();
    const resultPromise = new Promise<FrameCollector>((resolve) =>
    {
        collector = {
            active: true,
            remaining: sampleFrames,
            frames: 0,
            samples: { rafMs: [], cpuFrameMs: [], renderCpuMs: [], submitMs: [], gpuMs: [] },
            startedAt: startedAtMs,
            submitBefore,
            renderedBefore,
            resolve: null as unknown as () => void,
        };
        collector.resolve = () => resolve(collector!);
    });
    const done = await resultPromise;
    const durationMs = performance.now() - startedAtMs;
    const renderedDuringSample = renderedFrames - renderedBefore;
    const submitDelta = webgpu.submitCount - submitBefore;
    collector = null;

    await waitIdle();
    // GPU 结果有异步回读延迟：把采样窗口末尾仍在途的少量结果也并入（同视角/同模式稳态）
    const gpuAfter = vmRuntime.getGpuTimeSamples();

    if (gpuAfter > gpuSamplesBefore && done.samples.gpuMs.length < gpuAfter - gpuSamplesBefore)
    {
        const cur = vmRuntime.getGpuTimeMs();

        if (cur !== undefined && done.samples.gpuMs.length === 0) done.samples.gpuMs.push(round(cur, 4));
    }
    let gpuStats: VirtualMeshGpuStats | null = null;

    try
    {
        if (mode === 'virtual')
        {
            gpuStats = await vmRuntime.readGpuStats();
            lastGpuStats = gpuStats;
        }
        else
        {
            // 静态网格基线（ForwardRenderer 主 pass）不经过本包 Cull/Shade，无本包 GPU 选层统计/时间戳
            gpuStats = null;
        }
        memoryStats = vmRuntime.getMemoryStats();
    }
    catch (e)
    {
        lastStatsError = String(e);
    }

    autoRotate = prevAutoRotate;
    setContinuousRender(prevContinuous);

    const rafSummary = summarize(done.samples.rafMs);
    const gpuSummary = summarize(done.samples.gpuMs);
    const gpuAvailable = hasTimestampQuery && gpuSummary.count > 0;
    const gpuNote = !hasTimestampQuery
        ? 'N/A：adapter/device 不支持 timestamp-query'
        : 'GPU timestamp 仅覆盖本包 VirtualMeshShade RenderPass（不含 cull/finalize compute 与主 pass；与 VM 787 FPS 的 GPU 耗时口径同类但范围/硬件/场景不同，分列不混比）';
    const result: SamplingResult = {
        view,
        mode,
        keepCamera,
        warmupFrames,
        sampleFrames,
        renderedDuringWarmup,
        renderedDuringSample,
        submitDelta,
        durationMs: round(durationMs, 2),
        startedAt: new Date().toISOString(),
        camera: getCameraState(),
        summary: {
            rafMs: { ...rafSummary, fpsP50: rafSummary.p50 > 0 ? round(1000 / rafSummary.p50, 2) : 0, fpsP95: rafSummary.p95 > 0 ? round(1000 / rafSummary.p95, 2) : 0 },
            cpuFrameMs: summarize(done.samples.cpuFrameMs),
            renderCpuMs: summarize(done.samples.renderCpuMs),
            submitMs: summarize(done.samples.submitMs),
            gpuMs: {
                ...gpuSummary,
                available: gpuAvailable,
                gpuFpsP50: gpuSummary.p50 > 0 ? round(1000 / gpuSummary.p50, 2) : 0,
                gpuFpsP95: gpuSummary.p95 > 0 ? round(1000 / gpuSummary.p95, 2) : 0,
                note: gpuAvailable ? gpuNote : (!hasTimestampQuery ? gpuNote : `N/A：采样窗口内无 timestamp 结果（samples=${gpuSummary.count}）`),
            },
        },
        gpuStats,
        statistics: {
            method: 'rAF 帧间隔（相邻 ticker rAF 时间戳差）+ 主线程 CPU 帧时（ticker 回调起止）+ webgpu.submit 调用耗时 + GPU timestamp（VirtualMeshShade RenderPass）',
            camera: keepCamera ? 'custom-pose（keepCamera=true：采样期间保持调用前设置的 target/orbit/fov，不重置为 A/B/C 书签）' : 'view-bookmark（采样前重置为所选视角书签 A/B/C）',
            warmupFrames,
            sampleFrames,
            percentile: 'nearest-rank：排序后取 ceil(p/100*n)-1（与 #1055 验证脚本及 VM bench/metrics.mjs 的 percentile 同口径）',
            gpuTimestampScope: 'runtime TimestampQuery 仅挂在 VirtualMeshShade RenderPass 的 beginning/end（不含 VirtualMeshCull compute 与 main pass）；timestamp-query 可用时才采集',
            continuousRender: '采样期间 continuousRender=true：每帧递增 scene.revision（运行时 uniform computed 依赖）并刷新相机对象以强制按需呈现逐帧提交；相机参数/画面保持不变',
        },
        samples: {
            rafMs: done.samples.rafMs,
            cpuFrameMs: done.samples.cpuFrameMs,
            renderCpuMs: done.samples.renderCpuMs,
            submitMs: done.samples.submitMs,
            gpuMs: done.samples.gpuMs,
        },
    };

    lastSample = { view, mode, warmupFrames, sampleFrames, summary: result.summary, gpuStats };
    updateHud(performance.now(), true);

    return result;
}

// ---------------------------------------------------------------------------
// 诊断快照 / HUD
// ---------------------------------------------------------------------------
function diagnosticsSnapshot(): {
    consoleErrors: string[]; pageErrors: string[]; validationErrors: string[]; adapterInfo: string;
    adapterFeatures: string[]; deviceFeatures: string[]; adapterLimits: string; deviceLimits: string;
    singleDevice: boolean; submitEntry: string; assetSelection: ReturnType<typeof assetSelectionSnapshot>;
} 
{
    return {
        consoleErrors: consoleErrors.slice(),
        pageErrors: pageErrors.slice(),
        validationErrors: validationErrors.slice(),
        adapterInfo: adapterInfoText,
        adapterFeatures: adapterFeatures.slice(),
        deviceFeatures: deviceFeatures.slice(),
        adapterLimits: adapterLimitsText,
        deviceLimits: deviceLimitsText,
        singleDevice: Boolean(webgpu && webgpu.device),
        submitEntry: 'webgpu.submit(viewLogic.submit)',
        assetSelection: assetSelectionSnapshot(),
    };
}

function updateHud(now: number, force = false): void
{
    const hud = byId('hud');
    const diagEl = byId('diagnostics');

    if (!hud || !diagEl) return;
    const lastHud = Number(hud.dataset.lastUpdate ?? '0');

    if (!force && now - lastHud < 120) return;
    hud.dataset.lastUpdate = String(now);

    const lines: string[] = [];
    const push = (s: string) => lines.push(s);

    if (!vmRuntime || !loadStats)
    {
        hud.textContent = fallbackMode ? `回退模式\n${byId('banner-detail').textContent ?? ''}` : '加载中…';
        diagEl.textContent = `console error=${consoleErrors.length} page=${pageErrors.length} validation=${validationErrors.length}`;

        return;
    }

    const ls = loadStats;
    const gs = lastGpuStats;
    const loadInfo = getLoadInfo();
    const mem = getMemoryBreakdown();
    const submitCount = webgpu?.submitCount ?? 0;

    push(`<div class="title">虚拟几何示例页与量化指标（M1 #1056 原型）</div>`);
    push(`<span class="dim">资产</span> ${escapeHtml(ls.assetUrl.split('/').pop() ?? ls.assetUrl)} · ${fmtMB(ls.assetBytes)} · sha256 ${ls.assetSha256.slice(0, 16)}… · 来源 ${assetSourceLabel(assetSource)}`);
    if (assetNotice) push(`<span class="warn">提示</span> ${escapeHtml(assetNotice.replace(/\n/g, '；'))}`);
    push(`<span class="dim">模式</span> ${reactiveSceneGet('mode')} · 调试视图 ${reactiveSceneGet('debugMode')} · 视角书签 ${currentViewId} · τ=${reactiveSceneGet('errorThresholdPx').toFixed(2)} px · 连续渲染 ${continuousRender ? 'ON' : 'OFF'}`);
    push(`<span class="dim">调试开关</span> 簇/LOD 统计 ${showClusterStats ? 'ON' : 'OFF'} · 视锥剔除 ${(byId<HTMLInputElement>('frustum-cull')).checked ? 'ON' : 'OFF'} · 背面剔除 ${(byId<HTMLInputElement>('backface-cull')).checked ? 'ON' : 'OFF'}`);

    if (showClusterStats)
    {
        push('');
        push('<span class="sec">几何 / 簇与 LOD 统计</span>');
        push(`源三角形 ${fmt(ls.sourceTriangles)} · 顶点 ${fmt(ls.sourceVertices)} · 总簇 ${fmt(ls.totalClusters)} · LOD ${ls.maxLodLevel + 1} · 页 ${fmt(ls.totalPages)} · 组 ${fmt(ls.totalGroups)}`);
        push(`DAG 顶点 ${fmt(ls.totalVertices)} · DAG 三角形 ${fmt(ls.totalTriangles)}`);
        if (gs)
        {
            const bucketLabels = ['0', '512', '1024', '1536'];
            const args = gs.indirectArgs;
            const argsLine = [0, 1, 2, 3].map((b) => `[${args[b * 5]},${args[b * 5 + 1]},${args[b * 5 + 2]},${args[b * 5 + 3]},${args[b * 5 + 4]}]`).join(' ');
            const lodText = gs.lodHistogram.map((n, i) => (n > 0 ? `L${i}:${n}` : '')).filter(Boolean).join(' ');

            push(`<span class="ok">选中簇 ${fmt(gs.selectedClustersSum)}</span>（GPU counter ${fmt(gs.selectedClusters)}） · <span class="ok">绘制三角形 ${fmt(gs.visibleTriangles)}</span> · 剔除率 ${(gs.cullRate * 100).toFixed(2)}%`);
            push(`桶（firstVertex 0/512/1024/1536）: ${bucketLabels.map((l, i) => `${l}→${fmt(gs.bucketCounts[i])}`).join('  ')}`);
            push(`indirect args 4×[iCount,instCount,firstIdx,baseVtx,firstInst]: ${argsLine}`);
            push(`剔除分解: 父门 ${fmt(gs.parentGateCulled)} · 自身细分 ${fmt(gs.ownFinerCulled)} · 视锥 ${fmt(gs.frustumCulled)} · 背面 ${fmt(gs.backfaceCulled)}`);
            push(`LOD 分布: ${lodText || '(空)'}`);
        }
        else
        {
            push(`<span class="dim">等待 GPU 统计回读…${lastStatsError ? `（${lastStatsError}）` : ''}</span>`);
        }
    }
    else
    {
        push(`<span class="dim">（簇/LOD 统计已关闭：勾选「显示簇/LOD 统计」恢复）</span>`);
    }

    push('');
    push('<span class="sec">帧时</span>');
    const rafNow = summarize(rolling.rafMs);
    const cpuNow = summarize(rolling.cpuFrameMs);
    const renderNow = summarize(rolling.renderCpuMs);
    const submitNow = summarize(rolling.submitMs);

    push(`滚动窗口（最近 ${rolling.rafMs.length} 提交帧）rAF p50=${rafNow.p50.toFixed(2)} ms / p95=${rafNow.p95.toFixed(2)} ms · FPS(p50)=${rafNow.p50 > 0 ? (1000 / rafNow.p50).toFixed(1) : '0'} / FPS(p95)=${rafNow.p95 > 0 ? (1000 / rafNow.p95).toFixed(1) : '0'}`);
    push(`CPU 主线程帧时 p50=${cpuNow.p50.toFixed(2)} / p95=${cpuNow.p95.toFixed(2)} ms · 渲染工作 p50=${renderNow.p50.toFixed(2)} ms · webgpu.submit p50=${submitNow.p50.toFixed(2)} / p95=${submitNow.p95.toFixed(2)} ms`);
    if (lastSample)
    {
        const s = lastSample.summary;
        const g = s.gpuMs;

        push(`<span class="ok">最近采样（${lastSample.view}/${lastSample.mode}，预热 ${lastSample.warmupFrames}+采样 ${lastSample.sampleFrames} 帧×1 次）</span>`);
        push(`  rAF 帧时 p50=${s.rafMs.p50.toFixed(3)} / p95=${s.rafMs.p95.toFixed(3)} ms（FPS(p50)=${s.rafMs.fpsP50}）· 主线程 CPU p50=${s.cpuFrameMs.p50.toFixed(3)}/p95=${s.cpuFrameMs.p95.toFixed(3)} ms · submit p50=${s.submitMs.p50.toFixed(3)} ms`);
        push(`  GPU timestamp(Shade pass) p50=${g.p50.toFixed(3)} / p95=${g.p95.toFixed(3)} ms · GPU-FPS(p50)=${g.gpuFpsP50} · 样本 ${g.count}${g.available ? '' : '（N/A）'}`);
    }
    else
    {
        push(`GPU timestamp: ${hasTimestampQuery ? (lastGpuMs !== undefined ? `${lastGpuMs.toFixed(3)} ms（${gpuTimeSamples} samples，VirtualMeshShade pass）` : '已请求，等待首个结果…') : '适配器不支持（N/A）'}`);
    }
    push(`提交: rendered=${renderedFrames} · submitCount=${submitCount} · skippedStatic=${skippedStaticFrames} · rAF=${rafFrames} · version=${lastSubmitVersion ?? 'n/a'}`);

    push('');
    push('<span class="sec">显存</span>');
    push(`页池: ${mem.pagePool.pageCount} 页 × ${fmtMB(mem.pagePool.pageSizeBytes)} = 容量 ${fmtMB(mem.pagePool.capacityBytes)}（${mem.pagePool.capacityMiB} MiB）· 解码载荷 ${fmtMB(mem.pagePool.decodedBytes)}（${mem.pagePool.decodedMiB} MiB）· M1 全量常驻/无淘汰`);
    if (memoryStats)
    {
        const g = memoryStats.geometryBytes;

        push(`GPU 页池几何缓冲: 顶点 ${fmtMB(g.vertexPos)} + 法线 ${fmtMB(g.vertexNormal)} + 索引 ${fmtMB(g.indices)} + 簇 ${fmtMB(g.clusters)} + 其它 ${fmtMB(g.selectedClusters + g.countersIndirectStats)} = ${fmtMB(g.total)}`);
        push(`GPUBuffer 合计 ${fmtMB(mem.gpubuffer.bufferMemoryBytes)}（${mem.gpubuffer.bufferCount} buffers）· 纹理 ${fmtMB(mem.gpubuffer.textureMemoryBytes)}（${mem.gpubuffer.textureCount}）· 设备合计 ${fmtMB(mem.gpubuffer.deviceTotalBytes)} · 静态基线 ${fmtMB(memoryStats.baselineBytes)}`);
    }
    push(`资产 ${fmtMB(ls.assetBytes)} = ${fmt(ls.sourceTriangles)} 源三角形 → ${ls.assetBytes / Math.max(1, ls.sourceTriangles) > 0 ? (ls.assetBytes / ls.sourceTriangles).toFixed(3) : '0'} B/源三角形`);
    push(`加载分项: fetch ${ls.fetchMs.toFixed(0)} · parse ${ls.parseMs.toFixed(0)} · decode ${ls.decodeMs.toFixed(0)} · unpack ${ls.unpackMs.toFixed(0)} · baseline ${ls.baselineMs.toFixed(0)} · hash ${ls.hashMs.toFixed(0)} · upload(首次提交) ${loadInfo.uploadSubmitMs.toFixed(0)} · 合计 ${loadInfo.pipelineTotalMs.toFixed(0)} ms`);
    push(`初始化(页面脚本起→首帧): ${loadInfo.initToFirstFrameMs.toFixed(0)} ms · RT: ${loadInfo.resourceTiming ? `transfer=${loadInfo.resourceTiming.transferSize}, encoded=${loadInfo.resourceTiming.encodedBodySize}, dur=${loadInfo.resourceTiming.duration} ms（${loadInfo.cacheHint}）` : 'N/A'}`);

    const diag = diagnosticsSnapshot();
    const totalErrors = diag.consoleErrors.length + diag.pageErrors.length + diag.validationErrors.length;

    push(`<span class="${totalErrors === 0 ? 'ok' : 'bad'}">Diagnostics: console error=${diag.consoleErrors.length} · page error=${diag.pageErrors.length} · validation error=${diag.validationErrors.length}</span>`);

    hud.innerHTML = lines.join('\n');

    const diagLines: string[] = [];
    const cam = getCameraState();

    const assetSel = assetSelectionSnapshot();

    diagLines.push(`adapter: ${adapterInfoText}`);
    diagLines.push(`asset: ${assetSel.assetUrl} · source=${assetSel.source} · previewFallback=${assetSel.previewFallback} · requested=${assetSel.requestedAssetParam ?? '(default)'} · attempts=${assetSel.attempts.map((a) => `${a.source}:${a.ok ? 'OK' : (a.error ?? 'FAIL')}`).join(' | ')}`);
    diagLines.push(`adapter features(${adapterFeatures.length}): ${adapterFeatures.join(', ')}`);
    diagLines.push(`device limits: ${deviceLimitsText}`);
    diagLines.push(`adapter limits: ${adapterLimitsText}`);
    diagLines.push(`single device=${diag.singleDevice} · submit 入口: ${diag.submitEntry} · timestamp-query=${hasTimestampQuery ? 'ON' : 'N/A'}`);
    diagLines.push(`camera: view=${cam.view} θ=${cam.theta.toFixed(3)} φ=${cam.phi.toFixed(3)} r=${cam.radius.toFixed(3)} target=[${cam.target.map((v) => v.toFixed(3)).join(', ')}] fov=${cam.fov} near=${cam.near} far=${cam.far}`);
    diagLines.push(`viewport: canvas ${cam.canvas.width}×${cam.canvas.height} · client ${cam.canvas.clientWidth}×${cam.canvas.clientHeight} · DPR=${cam.canvas.dpr}`);
    diagLines.push(`console errors=${diag.consoleErrors.length} · page errors=${diag.pageErrors.length} · validation errors=${diag.validationErrors.length}`);
    diagLines.push(`CPU reference: ${lastVerification ? (lastVerification.pass ? 'PASS' : 'FAIL') + ` (gpu=${lastVerification.gpuSelected}, cpu=${lastVerification.cpuSelected}, missing=${lastVerification.missing}, extra=${lastVerification.extra}, parentChildConflicts=${lastVerification.parentChildConflicts})` : lastVerificationError || '未运行'}`);
    if (diag.consoleErrors.length > 0) diagLines.push(`last console.error: ${diag.consoleErrors[diag.consoleErrors.length - 1].slice(0, 200)}`);
    if (diag.pageErrors.length > 0) diagLines.push(`last pageerror: ${diag.pageErrors[diag.pageErrors.length - 1].slice(0, 200)}`);
    if (diag.validationErrors.length > 0) diagLines.push(`last validation: ${diag.validationErrors[diag.validationErrors.length - 1].slice(0, 200)}`);
    diagEl.textContent = diagLines.join('\n');
}

// ---------------------------------------------------------------------------
// 控制面板事件
// ---------------------------------------------------------------------------
document.querySelectorAll<HTMLButtonElement>('#controls button[data-view]').forEach((btn) =>
{
    btn.addEventListener('click', () => setViewBookmark(btn.dataset.view ?? 'A'));
});
document.querySelectorAll<HTMLButtonElement>('#controls button[data-debug]').forEach((btn) =>
{
    btn.addEventListener('click', () => setDebugMode((btn.dataset.debug ?? 'shaded') as VirtualMeshDebugMode));
});
document.querySelectorAll<HTMLButtonElement>('#controls button[data-mode]').forEach((btn) =>
{
    btn.addEventListener('click', () => setMode((btn.dataset.mode ?? 'virtual') as 'virtual' | 'static'));
});
byId<HTMLInputElement>('threshold').addEventListener('input', (ev) =>
{
    setThreshold(Number((ev.target as HTMLInputElement).value));
});
byId<HTMLInputElement>('frustum-cull').addEventListener('change', (ev) =>
{
    setCulling((ev.target as HTMLInputElement).checked, byId<HTMLInputElement>('backface-cull').checked);
});
byId<HTMLInputElement>('backface-cull').addEventListener('change', (ev) =>
{
    setCulling(byId<HTMLInputElement>('frustum-cull').checked, (ev.target as HTMLInputElement).checked);
});
byId<HTMLInputElement>('show-cluster-stats').addEventListener('change', (ev) =>
{
    setShowClusterStats((ev.target as HTMLInputElement).checked);
    updateHud(performance.now(), true);
});
byId<HTMLInputElement>('continuous-render').addEventListener('change', (ev) =>
{
    setContinuousRender((ev.target as HTMLInputElement).checked);
});
byId<HTMLInputElement>('auto-rotate').addEventListener('change', (ev) =>
{
    autoRotate = (ev.target as HTMLInputElement).checked;
});
byId('btn-sample').addEventListener('click', async () =>
{
    try
    {
        if (!vmSceneData) return;
        await runSampling({ view: currentViewId, mode: reactiveSceneGet('mode') as 'virtual' | 'static', warmupFrames: 60, sampleFrames: 300 });
    }
    catch (e)
    {
        setStatus(`采样失败：${e instanceof Error ? e.message : String(e)}`);
    }
});
byId('btn-stats').addEventListener('click', async () =>
{
    if (!vmRuntime) return;
    try
    {
        lastGpuStats = await vmRuntime.readGpuStats();
        memoryStats = vmRuntime.getMemoryStats();
    }
    catch (e) { lastStatsError = String(e); }
    updateHud(performance.now(), true);
});
byId('btn-verify').addEventListener('click', async () =>
{
    if (!vmRuntime) return;
    try
    {
        lastVerification = await vmRuntime.verifyCpuReference();
        lastVerificationError = '';
    }
    catch (e) { lastVerificationError = String(e); }
    updateHud(performance.now(), true);
});

// ---------------------------------------------------------------------------
// Orbit 交互（左键旋转 / 滚轮缩放 / 右键或 Shift+左键平移）
// ---------------------------------------------------------------------------
let dragging = false;
let dragButton = 0;
let lastX = 0;
let lastY = 0;

canvas.addEventListener('contextmenu', (ev) => ev.preventDefault());
canvas.addEventListener('pointerdown', (ev) =>
{
    dragging = true;
    dragButton = ev.button;
    lastX = ev.clientX;
    lastY = ev.clientY;
    canvas.classList.add('dragging');
    canvas.setPointerCapture(ev.pointerId);
});
canvas.addEventListener('pointerup', (ev) =>
{
    dragging = false;
    canvas.classList.remove('dragging');
    canvas.releasePointerCapture(ev.pointerId);
});
canvas.addEventListener('pointermove', (ev) =>
{
    if (!dragging) return;
    const dx = ev.clientX - lastX;
    const dy = ev.clientY - lastY;

    lastX = ev.clientX;
    lastY = ev.clientY;
    if (dragButton === 2 || ev.shiftKey)
    {
        const rightX = Math.cos(orbit.theta);
        const rightZ = -Math.sin(orbit.theta);
        const upY = Math.cos(orbit.phi);
        const scale = orbit.radius * 0.0016;

        orbit.target[0] -= (rightX * dx) * scale;
        orbit.target[2] -= (rightZ * dx) * scale;
        orbit.target[1] += upY * dy * scale;
        applyCamera();
    }
    else
    {
        orbit.theta -= dx * 0.006;
        orbit.phi = Math.min(Math.PI - 0.12, Math.max(0.12, orbit.phi - dy * 0.006));
        applyCamera();
    }
});
canvas.addEventListener('wheel', (ev) =>
{
    ev.preventDefault();
    orbit.radius = Math.max(0.05, orbit.radius * Math.exp(ev.deltaY * 0.0012));
    applyCamera();
}, { passive: false });

// ---------------------------------------------------------------------------
// 调试 API（自动化基准脚本 / DevTools）
// ---------------------------------------------------------------------------
const api = {
    ready: readyPromise,
    isReady: () => vmRuntime !== null && !fallbackMode,
    isFallback: () => fallbackMode,
    get assetUrl() { return assetUrl; },
    getAssetSelection: () => assetSelectionSnapshot(),
    viewBookmarks: VIEW_BOOKMARKS,
    getInfo: () => ({
        assetUrl,
        assetSelection: assetSelectionSnapshot(),
        loadStats,
        adapterInfo: adapterInfoText,
        adapterFeatures,
        deviceFeatures,
        adapterLimits: adapterLimitsText,
        deviceLimits: deviceLimitsText,
        canvas: { width: canvas.width, height: canvas.height, clientWidth: canvas.clientWidth, clientHeight: canvas.clientHeight, dpr: devicePixelRatio },
        hasTimestampQuery,
        userAgent: navigator.userAgent,
        hardwareConcurrency: navigator.hardwareConcurrency,
        deviceMemoryGb: (navigator as unknown as { deviceMemory?: number }).deviceMemory ?? null,
        viewport: { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio },
        screen: { width: screen.width, height: screen.height },
        loadInfo: getLoadInfo(),
        memory: getMemoryBreakdown(),
        diagnostics: diagnosticsSnapshot(),
    }),
    getViewBookmarks: () => VIEW_BOOKMARKS.map((b) => ({ ...b })),
    setView: (name: string) => setViewBookmark(name),
    getView: () => currentViewId,
    setOrbit: (theta: number, phi: number, radius: number) => setOrbit(theta, phi, radius),
    setTarget: (x: number, y: number, z: number) => { orbit.target = [x, y, z]; applyCamera(); },
    setFov: (fov: number) => setFov(fov),
    setHudVisible: (visible: boolean) => setHudVisible(visible),
    getCamera: () => getCameraState(),
    setDebugMode: (mode: VirtualMeshDebugMode) => setDebugMode(mode),
    getDebugMode: () => reactiveSceneGet('debugMode'),
    setMode: (mode: 'virtual' | 'static') => setMode(mode),
    setThreshold: (px: number) => setThreshold(px),
    setCulling: (frustum: boolean, backface: boolean) => setCulling(frustum, backface),
    setShowClusterStats: (on: boolean) => { setShowClusterStats(on); updateHud(performance.now(), true); },
    setContinuousRender: (on: boolean) => setContinuousRender(on),
    setAutoRotate: (on: boolean) =>
    {
        autoRotate = on;
        (byId<HTMLInputElement>('auto-rotate')).checked = on;
    },
    waitFrames,
    waitRafFrames,
    waitIdle,
    runSampling,
    getLastSample: () => lastSample,
    getLoadInfo: () => getLoadInfo(),
    getMemoryBreakdown: () => getMemoryBreakdown(),
    readGpuStats: async () =>
    {
        if (!vmRuntime) throw new Error('runtime 未就绪');
        lastGpuStats = await vmRuntime.readGpuStats();
        memoryStats = vmRuntime.getMemoryStats();
        updateHud(performance.now(), true);

        return lastGpuStats;
    },
    verifyCpuReference: async () =>
    {
        if (!vmRuntime) throw new Error('runtime 未就绪');
        lastVerification = await vmRuntime.verifyCpuReference();
        lastVerificationError = '';
        updateHud(performance.now(), true);

        return lastVerification;
    },
    getDiagnostics: diagnosticsSnapshot,
    getHud: () => ({
        renderedFrames,
        skippedStaticFrames,
        rafFrames,
        submitCount: webgpu?.submitCount ?? 0,
        lastSubmitVersion,
        lastGpuMs,
        gpuTimeSamples,
        rolling: {
            rafMs: summarize(rolling.rafMs),
            cpuFrameMs: summarize(rolling.cpuFrameMs),
            renderCpuMs: summarize(rolling.renderCpuMs),
            submitMs: summarize(rolling.submitMs),
            gpuMs: summarize(rolling.gpuMs),
        },
        orbit: { ...orbit, target: [...orbit.target] },
        view: currentViewId,
        camera: getCameraState(),
        loadInfo: getLoadInfo(),
        memory: getMemoryBreakdown(),
        gpuStats: lastGpuStats,
        lastSample,
        verification: lastVerification,
        diagnostics: diagnosticsSnapshot(),
    }),
    getRuntime: () => vmRuntime,
    getWebGPU: () => webgpu,
};

(window as unknown as { __vmMetrics: typeof api }).__vmMetrics = api;

// 暴露 mutation count 以便诊断/静止提交测试（不影响运行时行为）
(window as unknown as { __vmMutation: () => number }).__vmMutation = getMutationCount;

main().catch((err) =>
{
    console.warn('[VirtualMeshMetricsDemo] 顶层异常：', err);
    showBanner('初始化异常', String(err));
    hideProgress();
    readyResolve?.();
});
