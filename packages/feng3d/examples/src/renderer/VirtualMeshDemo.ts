/**
 * 虚拟几何运行时最小闭环示例（M1 #1055）。
 *
 * - 资产：`.vgm` v3（离线管线 #1053 生成；默认按 Vite 资产清单选择：清单含完整资产时优先
 *   `citadel_1024.vgm`（12,582,912 源三角形 / 226,443 簇 / 16 LOD / 11,708 页，大资产不入库，
 *   按 README/PR 生成并放入 `packages/feng3d/examples/resources/virtual-mesh/`），否则/失败时回退
 *   随仓库发布的轻量资产 `citadel_128.vgm`（2.36 MiB / 196,608 源三角形 / 3,520 簇 / 200 页）。
 *   资产路径一律相对示例页（向上两级 `../../virtual-mesh/`）解析，dev 与 `/preview/...` 子路径部署
 *   均有效；`?asset=` 仅接受同源 http(s) 地址或按示例页解析的相对路径（失败则回退现有网格路径）。
 * - 渲染链：View.passes 显式声明 `['VirtualMeshCull', 'main', 'VirtualMeshShade']`：
 *   `VirtualMeshCull`（beforeMain，3 个 ComputePass：reset → cull → finalize，写 4 桶间接参数）
 *   → `main`（清屏 + 静态基线 ForwardRenderer）→ `VirtualMeshShade`（RenderPass，
 *   4 次 drawIndexedIndirect：baseVertex = 0/512/1024/1536，TSL 最小材质 + 调试视图）。
 * - HUD：源三角形 / 总簇 / 选中簇 / 绘制三角形 / 剔除率 / 4 桶计数（firstVertex 0/512/1024/1536）
 *   / LOD 分布 / 帧时 / GPU timestamp / 显存 / 加载解码上传耗时 / 提交与静止帧统计 /
 *   0 console error + 0 validation error + adapter info。
 * - 交互：Orbit 相机（左键旋转 / 滚轮缩放 / 右键平移）、固定视角、自动旋转、调试视图
 *   （簇色 / LOD 色 / 线框 / 法线 / 腔体）、0.1×/1×/10× 缩放、虚拟几何 ↔ 静态网格基线切换、
 *   误差阈值/剔除开关、GPU 统计回读、CPU 参考校验、静止 60 rAF 提交测试。
 * - 回退：无 WebGPU / 适配器不支持 bgra8unorm-storage → 明确提示（不白屏崩溃）；
 *   资产加载失败/运行时初始化失败 → 明确提示 + 回退到 feng3d 现有网格渲染路径（CubeGeometry + ForwardRenderer）。
 * - 调试 API：`window.__vm`（供自动化验证脚本驱动与断言）。
 */
import { WebGPU } from '@feng3d/webgpu';
import { getMutationCount } from '@feng3d/reactivity';
import {
    createPbrMaterialFromTextures,
    createSharedShadowSourceFromLight,
    createVirtualMeshRuntime,
    createVirtualMeshScene,
    decodeVtc1,
    loadPbrMaterialFromUrls,
    parseAntiAliasing,
    parseGtaoMode,
    parsePbrTextureMipMode,
    parsePbrTexturePreference,
    parsePbrTextureResolution,
    VIRTUAL_MESH_BACKGROUND,
    type VirtualMeshAntiAliasing,
    type VirtualMeshDebugMode,
    type VirtualMeshGtaoMode,
    type VirtualMeshGpuStats,
    type VirtualMeshLoadStats,
    type VirtualMeshMemoryStats,
    type VirtualMeshPbrMaterial,
    type VirtualMeshPbrTextureLoadStats,
    type VirtualMeshPbrTexturePreference,
    type VirtualMeshTextureMipMode,
    type VirtualMeshPhaseCState,
    type VirtualMeshRuntime,
    type VirtualMeshScene,
    type VirtualMeshCpuVerification,
    type VirtualMeshVisibilityVerification,
    type VirtualMeshHizConsistencyVerification,
    type VirtualMeshTriCullVerification,
    type MobileCompatReport,
    type MobileQualityProfile,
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

function percentile(values: number[], p: number): number
{
    if (values.length === 0) return 0;
    const sorted = values.slice().sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));

    return sorted[idx];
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
    byId('status').textContent = `状态：${text}`;
}

function hideProgress(): void
{
    byId('progress').style.display = 'none';
}

// ---------------------------------------------------------------------------
// 参数与全局状态
// ---------------------------------------------------------------------------
const params = new URLSearchParams(location.search);
const initialThreshold = Number(params.get('threshold') ?? '1.0');
const simulateNoWebGpu = params.get('no-webgpu') === '1';
const initialOcclusion = params.get('occlusion') !== '0';
const initialVisibilityBuffer = params.get('vis') !== '0';
const initialMaterialCount = Math.max(1, Number(params.get('materials') ?? '1'));
// #1061 Phase B：PBR 贴图（VTC1）/ 阴影贴图 / 逐三角形剔除 / 后处理 / 保留背景（默认保持 Phase A 基线，按需开启）
const initialPbr = params.get('pbr') === '1';
const initialShadows = params.get('shadows') === '1';
const initialTriangleCulling = params.get('tricull') === '1';
const initialPostProcess = params.get('post') !== '0';
// VM Studio PBR 公平对比模式（与 webgpu-virtual-mesh 单资产默认同材质/同光照/同天空/同输出编码；
// 高级画质 PBR 贴图/阴影/GTAO/IBL/后处理/AA 保留为可选模式，不用于公平对比）。?studio=1 开启。
const initialStudio = params.get('studio') === '1';
/** 相机垂直视场角（度；用于与 VM Studio 视角对齐，默认 50） */
function clampFov(fov: number): number
{
    if (!Number.isFinite(fov) || fov <= 0) return 50;

    return Math.min(170, Math.max(1, fov));
}
const initialFov = clampFov(Number(params.get('fov') ?? '50'));
const initialNear = (() =>
{
    const v = Number(params.get('near') ?? '0.05');

    return Number.isFinite(v) && v > 0 ? v : 0.05;
})();
const initialFar = (() =>
{
    // VM 单资产默认 near=0.05 / far=160；非 Studio 模式保持既有 2000 默认
    const raw = params.get('far') ?? (initialStudio ? '160' : '2000');
    const v = Number(raw);

    return Number.isFinite(v) && v > initialNear ? v : (initialStudio ? 160 : 2000);
})();
const initialPreserveBackground = params.get('preservebg') === '1';
const initialTriCullMinPixels = params.get('tricullpx') !== null ? Number(params.get('tricullpx')) : 0.25;
// #1061 Phase C：抗锯齿 / cubemap IBL / 深度屏幕空间 AO / 共享主场景阴影图（默认保持 Phase B 基线）
const initialAntiAliasing: VirtualMeshAntiAliasing = parseAntiAliasing(params.get('aa') ?? 'none');
const initialIbl = params.get('ibl') === '1';
const initialSsao = params.get('ssao') === '1';
const initialSharedShadow = params.get('sharedshadow') === '1';
// 核心冲刺 A/C：真实 PBR 素材（AVIF 默认优先；auto 默认尝试随仓库 1K AVIF 小样，缺失/解码失败回退 PNG→VTC1→程序化）
const initialAssetMat: 'auto' | 'real' | 'procedural' = params.get('assetmat') === 'procedural'
    ? 'procedural'
    : (params.get('assetmat') === 'real' ? 'real' : 'auto');
const initialTexPreference: VirtualMeshPbrTexturePreference = parsePbrTexturePreference(params.get('texfmt') ?? 'auto');
const initialTexResolution = parsePbrTextureResolution(params.get('texres') ?? (initialAssetMat === 'real' ? '2k' : '1k'));
// 核心冲刺 C：真实素材 BC 直传默认开启（设备支持 texture-compression-bc 且未强制 ?bc=0）；?noavif=1 模拟无 AVIF 支持
const initialForceRgba8 = params.get('bc') === '0';
const initialDisableAvif = params.get('noavif') === '1';
// 核心冲刺 E2：BC mip 准备模式（auto/worker=Worker 池；sync=旧同步；pregen=离线 VTCM `<url>.mip` 缓存）与贴图解码 Worker
const initialMipMode: VirtualMeshTextureMipMode = parsePbrTextureMipMode(params.get('mip') ?? 'auto');
const initialUseDecodeWorker = params.get('texdec') !== 'main';
const initialGtaoMode: VirtualMeshGtaoMode = parseGtaoMode(params.get('gtaomode') ?? '2mip');
const initialShadowMapSize = (() =>
{
    const raw = Number(params.get('shadowmap') ?? '2048');

    return Number.isFinite(raw) ? Math.max(256, Math.min(4096, Math.floor(raw))) : 2048;
})();
// 10M+ 大资产/流式场景可跳过静态基线网格构建（ForwardRenderer 对比用；?baseline=0）
const initialBuildBaseline = params.get('baseline') !== '0';
// 10M+ 逐三角形剔除可见表容量覆盖（u32 条数；缺省 DAG 三角形总数）
const initialTriCullCapacity = params.get('tricullcap') !== null ? Math.max(1, Number(params.get('tricullcap'))) : undefined;
const PBR_TEXTURE_BASE = '../../virtual-mesh/world/';
const PBR_REAL_BASE = '../../virtual-mesh/real/';
const PBR_TEXTURE_FILES = {
    baseColor: 'pbr_baseColor.vtc1',
    normal: 'pbr_normal.vtc1',
    orm: 'pbr_orm.vtc1',
    emissive: 'pbr_emissive.vtc1',
} as const;

let pbrMaterial: VirtualMeshPbrMaterial | null = null;
let pbrEnabled = initialPbr;
let pbrTextureStats: { loaded: number; bytes: number; fallback: number } = { loaded: 0, bytes: 0, fallback: 0 };
let materialSource: 'auto' | 'procedural' | 'real' = initialAssetMat;
let texturePreference: VirtualMeshPbrTexturePreference = initialTexPreference;
let textureResolution = initialTexResolution;
const forceRgba8 = initialForceRgba8;
const disableAvif = initialDisableAvif;
let textureMipMode: VirtualMeshTextureMipMode = initialMipMode;
const useDecodeWorker = initialUseDecodeWorker;
const pbrRealMaterialStats: { source: 'procedural' | 'real' | 'fallback-procedural'; real: VirtualMeshPbrTextureLoadStats | null; notice: string } = {
    source: initialAssetMat === 'procedural' ? 'procedural' : 'real',
    real: null,
    notice: '',
};

/** 核心冲刺 C：当前设备是否允许 VTC1 → BC 直传（?bc=0 可强制 RGBA8 回退对照）。 */
function canUseBcCompression(): boolean
{
    if (forceRgba8) return false;
    const dev = webgpu?.device as GPUDevice | undefined;

    return !!dev && typeof dev.features?.has === 'function' && dev.features.has('texture-compression-bc');
}
let lastTriCullVerification: VirtualMeshTriCullVerification | null = null;
let lastTriCullVerificationError = '';
let lastQualityProfile: MobileQualityProfile | null = null;
// #1061 Phase C 状态
let shadowLightComponent: { __type__: 'DirectionalLight'; [key: string]: unknown } | null = null;
let shadowCasterObject: Object3D | null = null;
let sharedShadowEnabled = initialSharedShadow;
let sharedShadowApplied = false;
let lastPhaseCState: VirtualMeshPhaseCState | null = null;

/** #1061 Phase B：程序化 VTC1 PBR 贴图（随仓库发布，缺失通道回退 1×1 纯色）。 */
async function loadProceduralPbrMaterial(): Promise<VirtualMeshPbrMaterial>
{
    const textures = new Map<string, ReturnType<typeof decodeVtc1>>();
    let loaded = 0;
    let bytes = 0;

    for (const file of Object.values(PBR_TEXTURE_FILES))
    {
        try
        {
            const res = await fetch(`${PBR_TEXTURE_BASE}${file}`, { cache: 'no-store' });

            if (!res.ok) continue;
            const buf = new Uint8Array(await res.arrayBuffer());

            textures.set(file, decodeVtc1(buf));
            loaded++;
            bytes += buf.byteLength;
        }
        catch
        {
            // 缺失通道回退 1×1 纯色（保持无贴图/资源缺失回退）
        }
    }
    pbrTextureStats = { loaded, bytes, fallback: 4 - loaded };

    return createPbrMaterialFromTextures({
        baseColorTexture: PBR_TEXTURE_FILES.baseColor,
        normalTexture: PBR_TEXTURE_FILES.normal,
        ormTexture: PBR_TEXTURE_FILES.orm,
        emissiveTexture: PBR_TEXTURE_FILES.emissive,
        baseColorFactor: [1, 1, 1, 1],
        metallicFactor: 1,
        roughnessFactor: 1,
        emissiveStrength: 0.8,
    }, textures);
}

/**
 * 核心冲刺 A：按当前选择加载 PBR 材质（real = 真实照片 PBR 的 AVIF/PNG/VTC1 候选；缺失/解码失败自动回退程序化 VTC1）。
 */
async function loadSelectedPbrMaterial(): Promise<VirtualMeshPbrMaterial>
{
    if (materialSource === 'real' || materialSource === 'auto')
    {
        try
        {
            const loaded = await loadPbrMaterialFromUrls({
                baseUrl: PBR_REAL_BASE,
                resolution: textureResolution,
                format: texturePreference,
                preferCompressedGpuFormat: !forceRgba8,
                hasBcFeature: canUseBcCompression(),
                disableAvif,
                mipMode: textureMipMode,
                useDecodeWorker,
            });

            pbrTextureStats = { loaded: loaded.stats.loaded, bytes: loaded.stats.bytes, fallback: loaded.stats.fallback };
            pbrRealMaterialStats.source = 'real';
            pbrRealMaterialStats.real = loaded.stats;
            pbrRealMaterialStats.notice = '';

            return loaded.material;
        }
        catch (err)
        {
            const prefix = materialSource === 'auto' ? '真实 PBR 默认素材不可用' : '真实 PBR 贴图不可用';
            const notice = `${prefix}，已回退程序化 VTC1（${err instanceof Error ? err.message : String(err)}）`;
            const material = await loadProceduralPbrMaterial();

            pbrRealMaterialStats.source = 'fallback-procedural';
            pbrRealMaterialStats.real = null;
            pbrRealMaterialStats.notice = notice;

            return material;
        }
    }
    const material = await loadProceduralPbrMaterial();

    pbrRealMaterialStats.source = 'procedural';
    pbrRealMaterialStats.real = null;
    pbrRealMaterialStats.notice = '';

    return material;
}

/** 重载当前选择的 PBR 材质并应用到运行时（切换真实/程序化、格式、分辨率共用）。 */
async function reloadPbrMaterial(): Promise<{
    pbr: boolean;
    materialSource: 'auto' | 'procedural' | 'real';
    texturePreference: VirtualMeshPbrTexturePreference;
    textureResolution: string;
    textures: { loaded: number; bytes: number; fallback: number };
    real: VirtualMeshPbrTextureLoadStats | null;
    notice: string;
}>
{
    if (!vmRuntime || !vmSceneData) throw new Error('runtime 未就绪');
    pbrMaterial = await loadSelectedPbrMaterial();
    vmRuntime.setPbrMaterial(pbrEnabled ? pbrMaterial : null);
    reactive(vmSceneData as { revision: number }).revision = vmSceneData.revision + 1;
    updateHud(performance.now() + 1000);

    return {
        pbr: pbrEnabled,
        materialSource,
        texturePreference,
        textureResolution,
        textures: { ...pbrTextureStats },
        real: pbrRealMaterialStats.real,
        notice: pbrRealMaterialStats.notice,
    };
}

/** #1061 Phase B：动态开关 PBR 材质（保留无贴图 Lambert 回退路径）。 */
async function setPbrEnabled(on: boolean): Promise<{ pbr: boolean; textures: { loaded: number; bytes: number; fallback: number } }>
{
    if (!vmRuntime || !vmSceneData) throw new Error('runtime 未就绪');

    if (on && !pbrMaterial) pbrMaterial = await loadSelectedPbrMaterial();
    vmRuntime.setPbrMaterial(on ? pbrMaterial : null);
    pbrEnabled = on;
    reactive(vmSceneData as { revision: number }).revision = vmSceneData.revision + 1;

    return { pbr: on, textures: { ...pbrTextureStats } };
}

/** 核心冲刺 A：切换 PBR 材质来源（`procedural` 程序化 VTC1 / `real` 真实照片 PBR）。 */
async function setMaterialSource(source: string): Promise<ReturnType<typeof reloadPbrMaterial>>
{
    materialSource = source === 'real' ? 'real' : (source === 'auto' ? 'auto' : 'procedural');

    const sel = document.getElementById('asset-mat') as HTMLSelectElement | null;

    if (sel) sel.value = materialSource;

    return reloadPbrMaterial();
}

/** 核心冲刺 A：切换贴图格式偏好（auto/avif/png/vtc1，均保留后续回退）。 */
async function setTextureFormat(format: string): Promise<ReturnType<typeof reloadPbrMaterial>>
{
    texturePreference = parsePbrTexturePreference(format);
    const sel = document.getElementById('tex-fmt') as HTMLSelectElement | null;

    if (sel) sel.value = texturePreference;

    return reloadPbrMaterial();
}

/** 核心冲刺 A：切换真实贴图分辨率（1k/2k）。 */
async function setTextureResolution(res: string): Promise<ReturnType<typeof reloadPbrMaterial>>
{
    textureResolution = parsePbrTextureResolution(res);
    const sel = document.getElementById('tex-res') as HTMLSelectElement | null;

    if (sel) sel.value = textureResolution;

    return reloadPbrMaterial();
}

/** 核心冲刺 A：设置阴影贴图边长（默认 2048² 对齐 VM；1024² 回退对照）。 */
function setShadowMapSize(size: number): number
{
    const next = Math.max(256, Math.min(4096, Math.floor(Number.isFinite(size) ? size : 2048)));

    if (vmSceneData) setSceneField('shadowMapSize', next);
    if (shadowLightComponent)
    {
        reactive(shadowLightComponent).shadowMapSize = { x: next, y: next };
    }
    if (sharedShadowApplied)
    {
        // 重新解析共享阴影源（读取新的 mapSize）
        setSharedShadow(true);
    }
    const sel = document.getElementById('shadow-map-size') as HTMLSelectElement | null;

    if (sel) sel.value = String(next);
    updateHud(performance.now() + 1000);

    return next;
}

function setSceneField<K extends 'shadows' | 'postProcess' | 'preserveBackground' | 'triangleCulling' | 'triCullMinPixels' | 'antiAliasing' | 'ibl' | 'ssao' | 'ssaoIntensity' | 'ssaoRadius' | 'gtaoMode' | 'shadowMapSize' | 'studioPbr'>(key: K, value: VirtualMeshScene[K]): void
{
    if (!vmSceneData) return;
    reactive(vmSceneData as unknown as Record<string, unknown>)[key] = value;
    reactive(vmSceneData as { revision: number }).revision = vmSceneData.revision + 1;
}

/** 开启/关闭 VM Studio PBR 公平对比模式（runtime 侧优先于贴图 PBR/阴影/GTAO/IBL/后处理/AA）。 */
function setStudioPbr(enabled: boolean): boolean
{
    setSceneField('studioPbr', enabled);
    const el = document.getElementById('studio-pbr') as HTMLInputElement | null;

    if (el) el.checked = enabled;
    updateHud(performance.now() + 1000);

    return enabled;
}

/** 设置相机垂直视场角（度；与 VM Studio 视角对齐时用 50/48；默认 50）。 */
function setFov(fov: number): number
{
    const clamped = clampFov(fov);

    if (cameraData) reactive(cameraData as unknown as { fov: number }).fov = clamped;
    if (vmSceneData) reactive(vmSceneData as { revision: number }).revision = vmSceneData.revision + 1;
    updateHud(performance.now() + 1000);

    return clamped;
}

/** 设置相机裁剪面（VM 单资产默认 near=0.05 / far=160；非对比模式默认 far=2000）。 */
function setCameraClip(near: number, far: number): { near: number; far: number }
{
    const safeNear = Number.isFinite(near) && near > 0 ? near : 0.05;
    const safeFar = Number.isFinite(far) && far > safeNear ? far : Math.max(safeNear + 1, 2000);

    if (cameraData)
    {
        reactive(cameraData as unknown as { near: number }).near = safeNear;
        reactive(cameraData as unknown as { far: number }).far = safeFar;
    }
    if (vmSceneData) reactive(vmSceneData as { revision: number }).revision = vmSceneData.revision + 1;
    updateHud(performance.now() + 1000);

    return { near: safeNear, far: safeFar };
}

/** #1061 Phase C：启用/关闭共享主场景方向光阴影图（真实 ForwardRenderer 阴影图 + VM 追加写入/采样）。 */
function setSharedShadow(enabled: boolean): void
{
    sharedShadowEnabled = enabled;

    if (!vmRuntime || !vmSceneData || !shadowLightComponent)
    {
        return;
    }
    const lightData = shadowLightComponent;
    const lightLogic = logic(lightData as never) as unknown as {
        readonly shadowDepthTexture?: unknown;
        readonly shadowViewProjection?: { readonly elements: ArrayLike<number> };
        readonly shadowMapSize?: { readonly x: number; readonly y: number };
    };

    reactive(lightData).shadowType = enabled ? 1 : 0;
    if (shadowCasterObject)
    {
        reactive(shadowCasterObject).activeSelf = enabled;
    }
    if (enabled)
    {
        const source = createSharedShadowSourceFromLight(lightLogic as never, {
            writeIntoSharedMap: true,
            viewProj: () => lightLogic.shadowViewProjection?.elements ?? new Float32Array(16),
        });

        vmRuntime.setSharedShadowSource(source);
    }
    else
    {
        vmRuntime.setSharedShadowSource(null);
    }
    sharedShadowApplied = enabled;
    reactive(vmSceneData as { revision: number }).revision = vmSceneData.revision + 1;
    lastPhaseCState = vmRuntime.getPhaseCState();
}

/** #1061 Phase C：抗锯齿模式（none/fxaa/msaa4）；MSAA 4× 自动关闭 SSAO。 */
function setAntiAliasing(mode: string): VirtualMeshAntiAliasing
{
    const parsed = parseAntiAliasing(mode);

    setSceneField('antiAliasing', parsed);
    const select = document.getElementById('aa') as HTMLSelectElement | null;

    if (select) select.value = parsed;

    return parsed;
}

// ---------------------------------------------------------------------------
// 资产选择（#1061 线上预览修复，沿用 #1076/#1059 相对路径 + 清单 + 轻量回退约定）：
// `?asset=` 优先（同源校验，按示例页解析相对路径；显式指定失败则回退现有网格路径，不改语义）→
// 无 `?asset=` 时读取 Vite 插件生成的 `virtual-mesh/manifest.json`：
//   清单含 `citadel_1024.vgm`（本地已放置完整资产）或清单不可用 → 先试完整资产，再回退 `citadel_128.vgm`；
//   清单只含 `citadel_128.vgm`（在线预览/Pages）→ 直接加载轻量资产，零 404 探测。
// 所有默认路径相对示例页向上两级（`../../virtual-mesh/`：`<base>/engine/src/renderer/` →
// `<base>/engine/virtual-mesh/`），dev 与 PR 预览/Pages 子路径部署下同样有效。
// ---------------------------------------------------------------------------
const DEFAULT_FULL_ASSET_PATH = '../../virtual-mesh/citadel_1024.vgm';
const PREVIEW_ASSET_PATH = '../../virtual-mesh/citadel_128.vgm';
const MANIFEST_ASSET_PATH = '../../virtual-mesh/manifest.json';
const FULL_ASSET_FILENAME = 'citadel_1024.vgm';
const PREVIEW_ASSET_NOTICE = '在线预览使用轻量资产 citadel_128.vgm；完整 10M+ 请放置 citadel_1024.vgm 或用 ?asset=';
type VirtualMeshAssetSource = 'asset-param' | 'default-full' | 'preview-fallback';

interface VirtualMeshAssetCandidate
{
    readonly displayUrl: string;
    readonly source: VirtualMeshAssetSource;
}

let assetUrl = DEFAULT_FULL_ASSET_PATH;
let assetSource: VirtualMeshAssetSource = 'default-full';
let assetNotice = '';

/** 解析并校验 `?asset=` / 默认资产路径：仅允许同源 http(s) URL（相对路径按示例页解析）。 */
function resolveSameOriginAsset(raw: string): { displayUrl: string }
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

    return { displayUrl: `${parsed.pathname}${parsed.search}` };
}

/** 读取 Vite 插件生成的虚拟几何资产清单；任何失败返回 null（走保守的完整→轻量探测链）。 */
async function fetchVirtualMeshAssetManifest(): Promise<string[] | null>
{
    try
    {
        const resolved = resolveSameOriginAsset(MANIFEST_ASSET_PATH);
        const response = await fetch(resolved.displayUrl, { cache: 'no-store' });

        if (!response.ok) return null;
        const json = await response.json() as { assets?: unknown };
        const assets = Array.isArray(json.assets) ? json.assets.filter((name): name is string => typeof name === 'string') : null;

        return assets;
    }
    catch
    {
        return null;
    }
}

/** 校验 VGM3 头（区分 dev server/SPA 对缺失文件的 200 HTML 回退页）。 */
function isVgmBuffer(arrayBuffer: ArrayBuffer): boolean
{
    if (arrayBuffer.byteLength < 128) return false;
    const view = new DataView(arrayBuffer);
    const magic = view.getUint32(0, true);

    // VGM3（`.vgm` v3：magic 'VGM3' + version=3）或 VGC1（`.vgc` 压缩容器：#1060；静态整包解码路径）
    if (magic === 0x31434756) return true;

    return magic === 0x334d4756 && view.getUint32(4, true) === 3;
}

function assetSourceLabel(source: VirtualMeshAssetSource): string
{
    if (source === 'asset-param') return '?asset= 指定';
    if (source === 'default-full') return '默认完整资产 citadel_1024.vgm';

    return '在线预览轻量资产 citadel_128.vgm';
}

const canvas = byId<HTMLCanvasElement>('webgpu');

interface OrbitState
{
    theta: number;
    phi: number;
    radius: number;
    target: [number, number, number];
}
const orbit: OrbitState = {
    theta: 0.65,
    phi: 1.18,
    radius: 14,
    target: [0, 1.8, 0],
};
let orbitScale = 1;
let modelCenter: [number, number, number] = [0.08, 1.82, -0.02];
let autoRotate = false;
let cameraObject: Object3D | null = null;
let cameraData: Camera | null = null;
let vmRuntime: VirtualMeshRuntime | null = null;
let vmSceneData: VirtualMeshScene | null = null;
interface BaselineMeshRendererData { __type__: 'MeshRenderer'; geometry: unknown; material: unknown; castShadows: boolean; enabled: boolean; }
let baselineMeshRenderer: BaselineMeshRendererData | null = null;
let baselineObject: Object3D | null = null;
let webgpu: WebGPU | null = null;
let lastSubmitVersion: number | undefined;
let lastGpuStats: VirtualMeshGpuStats | null = null;
let lastStatsError = '';
let statsReading: Promise<void> | null = null;
let lastStatsReadAt = 0;
let lastStatsReadFrame = -1;
let renderedFrames = 0;
let skippedStaticFrames = 0;
let rafFrames = 0;
let frameDts: number[] = [];
let submitDurations: number[] = [];
let lastRenderedAt = 0;
let staticTestResult: {
    frames: number; submitBefore: number; submitAfter: number; versionBefore: number | undefined; versionAfter: number | undefined;
    skippedBefore: number; skippedAfter: number; pass: boolean;
} | null = null;
let lastVerification: VirtualMeshCpuVerification | null = null;
let lastVerificationError = '';
let lastVisVerification: VirtualMeshVisibilityVerification | null = null;
let lastVisVerificationError = '';
let lastHizVerification: VirtualMeshHizConsistencyVerification | null = null;
let lastMobileReport: MobileCompatReport | null = null;
let adapterInfoText = 'N/A';
let adapterIsFallback = false;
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

function setViewPreset(name: string): void
{
    const base = 14 * orbitScale;

    if (name === 'near')
    {
        setOrbit(0.65, 1.24, base * 0.27);
    }
    else if (name === 'mid')
    {
        setOrbit(1.45, 1.18, base * 0.62);
    }
    else if (name === 'far')
    {
        setOrbit(0.65, 1.08, base * 2.35);
    }
    else
    {
        setOrbit(0.65, 1.18, base);
    }
    syncActiveButtons();
}

function setDebugMode(mode: VirtualMeshDebugMode): void
{
    if (!vmSceneData) return;
    reactive(vmSceneData as { debugMode: VirtualMeshDebugMode }).debugMode = mode;
    syncActiveButtons();
}

/** Hi-Z 一致性校验：回读 prev/cur 金字塔，检查 CPU 重建与 GPU 回读的最大深度一致（当前用 GPU 回读值与更新状态）。 */
async function verifyHizConsistency(): Promise<VirtualMeshHizConsistencyVerification>
{
    if (!vmRuntime) throw new Error('runtime 未就绪');
    const prev = await vmRuntime.readHizPyramid('prev');
    const cur = await vmRuntime.readHizPyramid('cur');
    let prevMax = 0;
    let curMax = 0;

    for (const lvl of prev.levels) for (let i = 0; i < lvl.maxDepth.length; i++) if (lvl.maxDepth[i] < 0.999999 && lvl.maxDepth[i] > prevMax) prevMax = lvl.maxDepth[i];
    for (const lvl of cur.levels) for (let i = 0; i < lvl.maxDepth.length; i++) if (lvl.maxDepth[i] < 0.999999 && lvl.maxDepth[i] > curMax) curMax = lvl.maxDepth[i];
    const monotone = (pyramid: typeof prev) =>
    {
        for (let m = 1; m < pyramid.levels.length; m++)
        {
            const child = pyramid.levels[m - 1];
            const parent = pyramid.levels[m];

            for (let y = 0; y < parent.height; y++)
            {
                // ceil 半尺寸：每个父级 texel 覆盖最多 2×2 子级 texel
                const sy0 = Math.min(child.height - 1, y * 2);
                const sy1 = Math.min(child.height - 1, sy0 + 1);

                for (let x = 0; x < parent.width; x++)
                {
                    const pv = parent.maxDepth[y * parent.width + x];
                    const sx0 = Math.min(child.width - 1, x * 2);
                    const sx1 = Math.min(child.width - 1, sx0 + 1);

                    for (let sy = sy0; sy <= sy1; sy++)
                    {
                        for (let sx = sx0; sx <= sx1; sx++)
                        {
                            if (child.maxDepth[sy * child.width + sx] > pv + 1e-6) return false;
                        }
                    }
                }
            }
        }

        return true;
    };
    const pass = monotone(prev) && monotone(cur) && prev.levels.length === cur.levels.length;

    return {
        pass,
        prevHiz: { maxDepth: prevMax, levels: prev.levels.length, width: prev.width, height: prev.height },
        curHiz: { maxDepth: curMax, levels: cur.levels.length, width: cur.width, height: cur.height },
    };
}

function setScale(scale: number): void
{
    if (!vmSceneData || !baselineObject || !cameraData) return;
    const old = orbitScale;

    orbitScale = scale;
    reactive(vmSceneData as { modelScale: number }).modelScale = scale;
    reactive(baselineObject).scale = { x: scale, y: scale, z: scale };
    orbit.target = [modelCenter[0] * scale, modelCenter[1] * scale, modelCenter[2] * scale];
    orbit.radius = orbit.radius * (scale / old);
    reactive(cameraData as unknown as { near: number }).near = Math.max(0.005, orbit.radius * 0.0008);
    reactive(cameraData as unknown as { far: number }).far = Math.max(500, orbit.radius * 60);
    applyCamera();
    syncActiveButtons();
}

function setMode(mode: 'virtual' | 'static'): void
{
    if (!vmSceneData) return;
    reactive(vmSceneData as { mode: 'virtual' | 'static' }).mode = mode;
    if (baselineMeshRenderer) reactive(baselineMeshRenderer as { enabled: boolean }).enabled = mode === 'static';
    syncActiveButtons();
}

function setThreshold(px: number): void
{
    if (!vmSceneData) return;
    reactive(vmSceneData as { errorThresholdPx: number }).errorThresholdPx = px;
    byId<HTMLInputElement>('threshold').value = String(px);
    byId('threshold-val').textContent = `${px.toFixed(2)} px`;
}

function setCulling(frustum: boolean, backface: boolean): void
{
    if (!vmSceneData) return;
    reactive(vmSceneData as { frustumCulling: boolean }).frustumCulling = frustum;
    reactive(vmSceneData as { backfaceCulling: boolean }).backfaceCulling = backface;
    (byId<HTMLInputElement>('frustum-cull')).checked = frustum;
    (byId<HTMLInputElement>('backface-cull')).checked = backface;
}

function setOcclusion(enabled: boolean): void
{
    if (!vmSceneData) return;
    reactive(vmSceneData as { occlusionCulling: boolean }).occlusionCulling = enabled;
    (byId<HTMLInputElement>('occlusion-cull')).checked = enabled;
}

function setVisibilityBuffer(enabled: boolean): void
{
    if (!vmSceneData) return;
    reactive(vmSceneData as { visibilityBuffer: boolean }).visibilityBuffer = enabled;
    (byId<HTMLInputElement>('vis-buffer')).checked = enabled;
}

function syncActiveButtons(): void
{
    document.querySelectorAll<HTMLButtonElement>('#controls button[data-view]').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll<HTMLButtonElement>('#controls button[data-debug]').forEach((b) =>
    {
        b.classList.toggle('active', vmSceneData !== null && b.dataset.debug === vmSceneData.debugMode);
    });
    document.querySelectorAll<HTMLButtonElement>('#controls button[data-scale]').forEach((b) =>
    {
        b.classList.toggle('active', Number(b.dataset.scale) === orbitScale);
    });
    document.querySelectorAll<HTMLButtonElement>('#controls button[data-mode]').forEach((b) =>
    {
        b.classList.toggle('active', vmSceneData !== null && b.dataset.mode === vmSceneData.mode);
    });
}

// ---------------------------------------------------------------------------
// 回退路径（现有网格渲染路径 / 明确提示）
// ---------------------------------------------------------------------------
function showNoWebGpuFallback(reason: string): void
{
    fallbackMode = true;
    hideProgress();
    setStatus('回退：无可用 WebGPU');
    showBanner(
        'WebGPU 不可用（已给出明确提示，未白屏崩溃）',
        `${reason}\n\n`
        + '虚拟几何最小闭环需要支持 WebGPU 的桌面 Chrome/Edge（WebGPU 1.0 Core + bgra8unorm-storage）。\n'
        + '请使用 Chrome/Edge 113+（本验收环境：Chrome 159 headless / RTX 3070），或检查 chrome://gpu。',
    );
    byId('hud').textContent = '回退模式：WebGPU 不可用（无渲染输出，仅提示）。';
    byId('controls').style.display = 'none';
    readyResolve?.();
}

/** 资产/虚拟几何初始化失败时回退到 feng3d 现有网格路径（CubeGeometry + ForwardRenderer）。 */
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

    ticker.onframe(() => { webgpu?.submit(fbLogic.submit); });
    byId('hud').textContent = `回退模式：现有网格渲染路径\n原因：${reason}`;
    readyResolve?.();
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
async function main(): Promise<void>
{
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
    adapterIsFallback = (adapter as unknown as { isFallbackAdapter?: boolean }).isFallbackAdapter === true;
    const hasBgraStorage = adapterFeatures.includes('bgra8unorm-storage');

    hasTimestampQuery = adapterFeatures.includes('timestamp-query');
    adapterLimitsText = `maxStorageBuffersPerShaderStage=${adapter.limits.maxStorageBuffersPerShaderStage}, maxStorageBufferBindingSize=${adapter.limits.maxStorageBufferBindingSize}, maxBufferSize=${adapter.limits.maxBufferSize}`;

    if (!hasBgraStorage)
    {
        // 已知 @feng3d/webgpu 风险（#1054 记录）：WGPUCanvasContext 画布 usage 固定带 STORAGE_BINDING，
        // bgra8unorm 画布需要可选特性 bgra8unorm-storage；不支持时给出明确提示并回退（不产生 validation error）。
        showNoWebGpuFallback('适配器不支持 bgra8unorm-storage（@feng3d/webgpu 画布配置当前固定请求 STORAGE_BINDING）');

        return;
    }

    const requestFeatures: GPUFeatureName[] = [];

    if (hasTimestampQuery) requestFeatures.push('timestamp-query');
    requestFeatures.push('bgra8unorm-storage');
    // 核心冲刺 C：真实素材 VTC1 → BC 直传需要设备特性 texture-compression-bc（不支持时自动回退 RGBA8）
    if (typeof (adapter.features as unknown as { has?: (f: string) => boolean }).has === 'function'
        && (adapter.features as unknown as { has: (f: string) => boolean }).has('texture-compression-bc'))
    {
        requestFeatures.push('texture-compression-bc');
    }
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
        // 0) 资产候选选择与预取（沿用 #1076 约定：相对示例页路径 + 清单 + 轻量回退；显式 ?asset= 失败不改回退语义）
        const rawAssetParam = params.get('asset');
        let candidates: VirtualMeshAssetCandidate[];

        if (rawAssetParam !== null)
        {
            const resolved = resolveSameOriginAsset(rawAssetParam);

            candidates = [{ displayUrl: resolved.displayUrl, source: 'asset-param' }];
        }
        else
        {
            const manifestAssets = await fetchVirtualMeshAssetManifest();
            const full = resolveSameOriginAsset(DEFAULT_FULL_ASSET_PATH);
            const preview = resolveSameOriginAsset(PREVIEW_ASSET_PATH);
            const tryFull = manifestAssets === null || manifestAssets.includes(FULL_ASSET_FILENAME);

            candidates = tryFull
                ? [
                    { displayUrl: full.displayUrl, source: 'default-full' },
                    { displayUrl: preview.displayUrl, source: 'preview-fallback' },
                ]
                : [{ displayUrl: preview.displayUrl, source: 'preview-fallback' }];
        }
        const attempts: string[] = [];
        let prefetched: { candidate: VirtualMeshAssetCandidate; arrayBuffer: ArrayBuffer; fetchMs: number } | null = null;

        for (const candidate of candidates)
        {
            const displayName = candidate.displayUrl.split('/').pop() ?? candidate.displayUrl;

            setStatus(`加载虚拟几何资产（fetch ${displayName}）…`);
            const tFetch = performance.now();

            try
            {
                const response = await fetch(candidate.displayUrl, { cache: 'no-store' });

                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                const arrayBuffer = await response.arrayBuffer();

                if (!isVgmBuffer(arrayBuffer)) throw new Error(`内容不是 VGM3（${arrayBuffer.byteLength} B，可能是 dev server/SPA 的 HTML 回退页）`);
                prefetched = { candidate, arrayBuffer, fetchMs: performance.now() - tFetch };
                break;
            }
            catch (err)
            {
                const message = err instanceof Error ? err.message : String(err);

                attempts.push(`${candidate.displayUrl}（${message}）`);
                console.info(`[VirtualMeshDemo] 资产候选不可用（${candidate.source}）：${message}`);
            }
        }
        if (!prefetched)
        {
            throw new Error(`资产加载失败（候选均不可用：${attempts.join('；')}）`);
        }
        const prefetchedAsset = prefetched;

        assetUrl = prefetchedAsset.candidate.displayUrl;
        assetSource = prefetchedAsset.candidate.source;
        assetNotice = assetSource === 'preview-fallback' ? PREVIEW_ASSET_NOTICE : '';
        let prefetchedConsumed = false;
        const fetchAsset = async (requestedUrl: string) =>
        {
            if (!prefetchedConsumed)
            {
                prefetchedConsumed = true;

                return { arrayBuffer: prefetchedAsset.arrayBuffer, fetchMs: prefetchedAsset.fetchMs };
            }
            const tFetch = performance.now();
            const response = await fetch(requestedUrl, { cache: 'no-store' });

            if (!response.ok) throw new Error(`资产加载失败：${requestedUrl}（HTTP ${response.status}）`);

            return { arrayBuffer: await response.arrayBuffer(), fetchMs: performance.now() - tFetch };
        };

        vmSceneData = createVirtualMeshScene({
            assetUrl,
            errorThresholdPx: initialThreshold,
            occlusionCulling: initialOcclusion,
            visibilityBuffer: initialVisibilityBuffer,
            materialCount: initialMaterialCount,
            // Studio 对比模式固定关闭贴图 PBR/阴影/GTAO/IBL/后处理/AA（与 VM 单资产默认管线一致）
            shadows: initialStudio ? false : initialShadows,
            postProcess: initialStudio ? false : initialPostProcess,
            preserveBackground: initialPreserveBackground,
            triangleCulling: initialStudio ? false : initialTriangleCulling,
            triCullMinPixels: initialTriCullMinPixels,
            antiAliasing: initialStudio ? 'none' : initialAntiAliasing,
            ibl: initialStudio ? false : initialIbl,
            ssao: initialStudio ? false : initialSsao,
            gtaoMode: initialGtaoMode,
            shadowMapSize: initialShadowMapSize,
            studioPbr: initialStudio,
        });
        if (initialPbr && !initialStudio)
        {
            setStatus(materialSource === 'real'
                ? `加载真实 PBR 贴图（${textureResolution}/${texturePreference}：AVIF→PNG→VTC1 回退）…`
                : '加载 PBR 贴图（VTC1 baseColor/normal/orm/emissive）…');
            pbrMaterial = await loadSelectedPbrMaterial();
            pbrEnabled = true;
        }
        const camObj: Object3D = {
            __type__: 'Object3D',
            name: 'Main Camera',
            position: { x: 6, y: 6, z: 9 },
            components: [{ __type__: 'PerspectiveCamera', fov: initialFov, near: initialNear, far: initialFar, aspect: 1 }],
        };
        cameraObject = camObj;
        const lightObject: Object3D = {
            __type__: 'Object3D',
            name: 'Sun',
            position: { x: 0, y: 20, z: 0 },
            rotation: { x: -Math.PI / 2, y: 0, z: 0 },
            components: [{
                __type__: 'DirectionalLight',
                intensity: 2.6,
                color: { __type__: 'Color3', r: 1, g: 1, b: 1 },
                shadowType: initialSharedShadow ? 1 : 0,
                // 核心冲刺 A：共享主场景阴影对齐 VM 单方向光 2048²（可经 ?shadowmap=1024 回退）
                shadowMapSize: { x: initialShadowMapSize, y: initialShadowMapSize },
            }],
        };
        shadowLightComponent = lightObject.components![0] as unknown as { __type__: 'DirectionalLight'; [key: string]: unknown };
        const root: Object3D = {
            __type__: 'Object3D',
            name: 'VirtualMeshDemo',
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
            // 显式声明 pass 序列：Shadow（主场景方向光阴影图，仅在光源启用阴影时产出 pass）→ Cull（compute）→ main → Shade
            passes: ['Shadow', 'VirtualMeshCull', 'main', 'VirtualMeshShade'],
        };

        // 1) 加载/解码/解包（纯 CPU）+ 注册 pass 贡献者与运行时
        vmRuntime = await createVirtualMeshRuntime({
            webgpu,
            view,
            data: vmSceneData,
            enableTimestamp: hasTimestampQuery,
            buildBaseline: initialBuildBaseline,
            ...(initialTriCullCapacity !== undefined ? { triCullCapacity: initialTriCullCapacity } : {}),
            onProgress: (stage) => setStatus(`加载虚拟几何资产（${stage}）…`),
            fetchAsset,
            pbrMaterial: pbrMaterial ?? undefined,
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
        });
        loadStats = vmRuntime.loadStats;
        const center: [number, number, number] = [
            (loadStats.aabbMin[0] + loadStats.aabbMax[0]) * 0.5,
            (loadStats.aabbMin[1] + loadStats.aabbMax[1]) * 0.5,
            (loadStats.aabbMin[2] + loadStats.aabbMax[2]) * 0.5,
        ];

        modelCenter = center;

        // 2) 基线静态网格（LOD0 叶簇，同解码数据）挂到场景（默认关闭，静态基线模式启用）
        // 静态网格基线：feng3d ForwardRenderer + MeshRenderer + ColorMaterial
        // （顶点色已按与虚拟几何片元着色器同一 Lambert/腔体公式烘焙，画面可直接并排对照）
        baselineMeshRenderer = {
            __type__: 'MeshRenderer',
            geometry: vmRuntime.baseline as unknown as Geometrys,
            material: {
                __type__: 'ColorMaterial',
                uniforms: {
                    u_diffuseInput: { __type__: 'Color4', r: 1, g: 1, b: 1, a: 1 },
                },
            },
            castShadows: initialSharedShadow,
            enabled: false,
        };
        baselineObject = {
            __type__: 'Object3D',
            name: 'StaticBaseline',
            scale: { x: 1, y: 1, z: 1 },
            components: [baselineMeshRenderer as never],
        };
        (root.children as Object3D[]).push(baselineObject);

        // #1061 Phase C：共享主场景阴影图演示——显式阴影视锥覆盖模型 + 一个真实静态投影物体（立方体），
        // 其深度由 ForwardRenderer ShadowRenderer 写入同一张 DirectionalLight.shadowDepthTexture，
        // 虚拟几何再向同一张图追加写入自身深度并采样（共享阴影图集最小统一）。
        if (shadowLightComponent)
        {
            const min = loadStats.aabbMin;
            const max = loadStats.aabbMax;
            const cx = (min[0] + max[0]) * 0.5;
            const cy = (min[1] + max[1]) * 0.5;
            const cz = (min[2] + max[2]) * 0.5;
            const halfX = Math.max(0.5, (max[0] - min[0]) * 0.5);
            const halfY = Math.max(0.5, (max[1] - min[1]) * 0.5);
            const halfZ = Math.max(0.5, (max[2] - min[2]) * 0.5);
            const margin = Math.max(1.5, Math.max(halfX, halfZ) * 0.15);
            const lightHeight = halfY * 2 + 8;

            reactive(lightObject).position = { x: cx, y: cy + lightHeight, z: cz };
            reactive(lightObject).rotation = { x: -Math.PI / 2, y: 0, z: 0 };
            reactive(shadowLightComponent).shadowCameraLeft = -(halfZ + margin);
            reactive(shadowLightComponent).shadowCameraRight = halfZ + margin;
            reactive(shadowLightComponent).shadowCameraBottom = -(halfX + margin);
            reactive(shadowLightComponent).shadowCameraTop = halfX + margin;
            reactive(shadowLightComponent).shadowCameraNear = 0.1;
            reactive(shadowLightComponent).shadowCameraFar = lightHeight + halfY * 2 + 8;
            const casterSize = Math.max(0.8, Math.min(halfX, halfZ) * 0.35);

            shadowCasterObject = {
                __type__: 'Object3D',
                name: 'SharedShadowCaster',
                position: { x: cx + halfX * 0.35, y: max[1] + 2.4, z: cz },
                scale: { x: casterSize, y: 0.5, z: casterSize },
                activeSelf: initialSharedShadow,
                components: [{
                    __type__: 'MeshRenderer',
                    geometry: { __type__: 'CubeGeometry' },
                    material: {
                        __type__: 'ColorMaterial',
                        uniforms: { u_diffuseInput: { __type__: 'Color4', r: 0.82, g: 0.55, b: 0.32, a: 1 } },
                    },
                    castShadows: true,
                }],
            };
            (root.children as Object3D[]).push(shadowCasterObject);
        }

        // 3) 创建 ViewLogic（此后所有渲染统一走 webgpu.submit(viewLogic.submit)）
        const viewLogic = logic(view);

        // 4) 初始相机与 HUD
        cameraData = camObj.components![0] as unknown as Camera;
        orbit.target = [center[0], center[1], center[2]];
        orbit.radius = 14;
        orbit.theta = 0.65;
        orbit.phi = 1.18;
        applyCamera();
        hideProgress();
        setStatus('就绪（虚拟几何最小闭环）');
        syncActiveButtons();

        // 5) 帧循环（ticker rAF）：静止帧不写响应式数据 → Submit.version 不变 → WebGPU.submit 跳过
        ticker.onframe(() =>
        {
            rafFrames++;
            if (autoRotate)
            {
                orbit.theta += 0.012;
                applyCamera();
            }
            const wg = webgpu;

            if (!wg || !viewLogic) return;
            const now = performance.now();
            const before = wg.submitCount;
            const submit = viewLogic.submit;
            const version = (submit as { version?: number }).version;
            const t0 = performance.now();

            wg.submit(submit);
            const submitMs = performance.now() - t0;
            const after = wg.submitCount;

            lastSubmitVersion = version;
            if (after > before)
            {
                if (renderedFrames === 0 && vmRuntime) vmRuntime.uploadSubmitMs = submitMs;
                renderedFrames++;
                // 仅连续渲染（自动旋转）时统计「提交帧之间的 rAF 间隔」，避免把交互间隔误记为帧时
                if (autoRotate && lastRenderedAt > 0)
                {
                    frameDts.push(now - lastRenderedAt);
                    if (frameDts.length > 240) frameDts.shift();
                }
                lastRenderedAt = now;
                if (autoRotate)
                {
                    submitDurations.push(submitMs);
                    if (submitDurations.length > 240) submitDurations.shift();
                }
                resolveFrameWaiters();
            }
            else
            {
                skippedStaticFrames++;
            }
            maybeReadStats(now);
            updateHud(now);
            // #1061 Phase C：首帧后接入共享主场景阴影图（此时 ShadowRenderer 已更新 light.shadowViewProjection）
            if (sharedShadowEnabled && !sharedShadowApplied && vmRuntime && shadowLightComponent)
            {
                setSharedShadow(true);
            }
        });

        readyResolve?.();
    }
    catch (err)
    {
        // 资产缺失 / 解码失败 / 运行时初始化失败 → 回退到现有网格渲染路径（以 warning 提示，不产生 console error）
        console.warn('[VirtualMeshDemo] 虚拟几何初始化失败，回退到现有网格路径：', err);
        await runMeshFallbackScene(`虚拟几何初始化失败：${err instanceof Error ? err.message : String(err)}`);
    }
}

// ---------------------------------------------------------------------------
// 帧等待 / 统计回读 / HUD
// ---------------------------------------------------------------------------
const frameWaiters: { target: number; resolve: () => void }[] = [];

function waitFrames(count: number): Promise<void>
{
    if (count <= 0) return Promise.resolve();

    return new Promise<void>((resolve) => frameWaiters.push({ target: renderedFrames + count, resolve }));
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
            const gpuMs = vmRuntime!.getGpuTimeMs();

            if (gpuMs !== undefined)
            {
                lastGpuMs = gpuMs;
                gpuTimeSamples = vmRuntime!.getGpuTimeSamples();
            }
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

function diagnosticsSnapshot(): {
    consoleErrors: string[]; pageErrors: string[]; validationErrors: string[]; adapterInfo: string;
    adapterFeatures: string[]; deviceFeatures: string[]; adapterLimits: string; deviceLimits: string;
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
    };
}

function updateHud(now: number): void
{
    const hud = byId('hud');
    const diagEl = byId('diagnostics');

    if (!hud || !diagEl) return;
    const lastHud = Number(hud.dataset.lastUpdate ?? '0');

    if (now - lastHud < 120) return;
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
    const submitCount = webgpu?.submitCount ?? 0;

    push(`<div class="title">虚拟几何运行时最小闭环（M1 #1055 原型）</div>`);
    push(`<span class="dim">资产</span> ${ls.assetUrl.split('/').pop()} · ${fmtMB(ls.assetBytes)} · sha256 ${ls.assetSha256.slice(0, 16)}… · 来源 ${assetSourceLabel(assetSource)}`);
    if (assetNotice) push(`<span class="warn">提示</span> ${assetNotice}`);
    push(`<span class="dim">模式</span> ${reactiveGet('mode')} · 调试 ${reactiveGet('debugMode')} · 尺度 ${orbitScale}× · τ=${reactiveGet('errorThresholdPx').toFixed(2)} px`);
    push('');
    push('<span class="sec">几何 / 选层</span>');
    push(`源三角形 ${fmt(ls.sourceTriangles)}  ·  总簇 ${fmt(ls.totalClusters)}  ·  LOD ${ls.maxLodLevel + 1}  ·  页 ${fmt(ls.totalPages)}  ·  组 ${fmt(ls.totalGroups)}`);
    push(`DAG 顶点 ${fmt(ls.totalVertices)}  ·  DAG 三角形 ${fmt(ls.totalTriangles)}`);
    if (gs)
    {
        const bucketLabels = ['0', '512', '1024', '1536'];
        const args = gs.indirectArgs;
        const argsLine = [0, 1, 2, 3].map((b) => `[${args[b * 5]},${args[b * 5 + 1]},${args[b * 5 + 2]},${args[b * 5 + 3]},${args[b * 5 + 4]}]`).join(' ');
        const lodText = gs.lodHistogram.map((n, i) => (n > 0 ? `L${i}:${n}` : '')).filter(Boolean).join(' ');

        push(`<span class="ok">选中簇 ${fmt(gs.selectedClustersSum)}</span>（GPU counter ${fmt(gs.selectedClusters)}） · <span class="ok">绘制三角形 ${fmt(gs.visibleTriangles)}</span> · 剔除率 ${(gs.cullRate * 100).toFixed(2)}%`);
        push(`桶（firstVertex 0/512/1024/1536）: ${bucketLabels.map((l, i) => `${l}→${fmt(gs.bucketCounts[i])}`).join('  ')}`);
        push(`indirect args 4×[iCount,iCountInst,firstIdx,baseVtx,firstInst]: ${argsLine}`);
        push(`剔除分解: 父门 ${fmt(gs.parentGateCulled)} · 自身细分 ${fmt(gs.ownFinerCulled)} · 视锥 ${fmt(gs.frustumCulled)} · 背面 ${fmt(gs.backfaceCulled)}`);
        push(`LOD 分布: ${lodText || '(空)'}`);
        // #1061 Phase A：Hi-Z 两阶段遮挡剔除 / Visibility Buffer / 8×8 tile / overdraw
        push(`<span class="sec">遮挡剔除（Hi-Z 两阶段 + 二次补洞）</span> ${gs.occlusion.enabled ? '开' : '关'} · 阶段一剔除 ${fmt(gs.occlusion.phase1Occluded)} · 补洞回选 ${fmt(gs.occlusion.phase2Rescued)} · 最终剔除 ${fmt(gs.occlusion.occlusionCulled)}${gs.occlusion.hizApplied ? '' : ' · 等待第 2 帧 Hi-Z 预热'}`);
        if (gs.hiz) push(`Hi-Z 金字塔 ${gs.hiz.width}×${gs.hiz.height} / ${gs.hiz.mipCount} mip（上一帧 + 当前帧双缓冲）`);
        if (gs.visibility)
        {
            const v = gs.visibility;

            push(`<span class="sec">Visibility Buffer / 8×8 tile</span> 非空 ${fmt(v.nonEmptyTiles)}（部分 ${fmt(v.partialTiles)} / 全覆盖 ${fmt(v.fullTiles)}） · 空 ${fmt(v.emptyTiles)} · 边界 ${fmt(v.boundaryTiles)} · covered ${fmt(v.coveredPixels)} px · ${v.tilesX}×${v.tilesY} tile（padded ${v.paddedWidth}×${v.paddedHeight}）`);
            push(`过绘 proxy: vis pass 片元 ${fmt(gs.overdraw.fragmentInvocations)} / 像素 ${fmt(gs.overdraw.pixels)} = ${gs.overdraw.overdrawRatio.toFixed(3)}（/ covered = ${gs.overdraw.overdrawOfCovered.toFixed(3)}）`);
        }
        else
        {
            push(`<span class="dim">Visibility Buffer 未启用（勾选或 ?vis=1）</span>`);
        }
        // #1061 Phase B：PBR / 阴影 / 后处理 / 逐三角形剔除
        const realInfo = pbrRealMaterialStats.real;
        const mipInfo = realInfo
            ? ` · mip ${realInfo.mip.mode}（worker ${realInfo.mip.workerJobs} · pregen ${realInfo.mip.pregenHits} · sync ${realInfo.mip.syncFallbacks} · 主线程阻塞 ${realInfo.mip.mainThreadBlockMs.toFixed(1)} ms）· 解码 worker ${realInfo.decode.workerJobs}/main ${realInfo.decode.mainJobs}`
            : '';
        const matInfo = realInfo
            ? `真实 PBR · ${realInfo.resolution} · ${realInfo.format} · ${realInfo.loaded}/4 通道 · ${fmt(realInfo.bytes)} B · 加载 ${realInfo.loadMs.toFixed(1)} ms${mipInfo}`
            : (pbrRealMaterialStats.source === 'fallback-procedural'
                ? `程序化 VTC1（真实素材回退：${pbrRealMaterialStats.notice}）`
                : '程序化 VTC1（128²）');
        if (vmSceneData?.studioPbr === true)
        {
            push('<span class="sec">材质</span> <span class="ok">Studio PBR（VM 对比模式）</span> 程序化三点光 + 半球环境光 + ACES×1.15/γ2.2 直写画布 + 屏幕天空 · 无贴图/阴影/GTAO/IBL/后处理/AA');
        }
        else
        {
            push(`<span class="sec">PBR 材质</span> ${gs.material.pbr ? `贴图开启（${matInfo} · ${pbrTextureStats.loaded}/4 通道 · ${fmt(pbrTextureStats.bytes)} B 存储 · 回退 ${pbrTextureStats.fallback}）` : '关闭（Lambert 无贴图基线）'} · 后处理 ${gs.material.postProcess ? `HDR→ACES/曝光 ${gs.material.exposure}（${gs.material.toneMap}）` : '关'}`);
        }
        push(`<span class="sec">阴影贴图</span> ${gs.shadow.enabled ? `开（${gs.shadow.mapSize}² ${gs.shadow.mode === 'shared' ? '共享主场景阴影图' : 'depth32float 自有'} · 纹素 ${gs.shadow.texelWorldSize.toFixed(4)} · 偏置 ${gs.shadow.depthBias.toExponential(2)} · PCF3×3）` : '关'}`);
        if (gs.triCull)
        {
            push(`<span class="sec">逐三角形剔除</span> 输入 ${fmt(gs.triCull.inputTriangles)} · 可见 ${fmt(gs.triCull.visibleTriangles)} · 背面 ${fmt(gs.triCull.culledBackface)} · 退化 ${fmt(gs.triCull.culledDegenerate)} · 微三角 ${fmt(gs.triCull.culledSmall)} · 近平面保留 ${fmt(gs.triCull.keptNearClip)} · DrawIndirect [${gs.triCull.drawArgs.join(',')}]`);
        }
        else
        {
            push(`<span class="dim">逐三角形剔除未启用（?tricull=1 且 PBR 开启）</span>`);
        }
        // #1061 Phase C：抗锯齿 / cubemap IBL / SSAO / 共享阴影 / GPU 写 DispatchIndirect
        const phaseC = vmRuntime.getPhaseCState();

        lastPhaseCState = phaseC;
        push(`<span class="sec">Phase C 画质</span> ${phaseC.studioPbr ? 'Studio 对比模式（高级画质全部关闭） · ' : ''}抗锯齿 ${phaseC.antiAliasing}${phaseC.fxaa ? '（FXAA）' : ''}${phaseC.msaa.enabled ? `（MSAA ${phaseC.msaa.sampleCount}×）` : ''} · cubemap IBL ${phaseC.ibl ? `开（${phaseC.environmentCube.external ? '外部' : '程序化'} ${phaseC.environmentCube.faceSize}²×6）` : '关'} · GTAO 环境遮蔽 ${phaseC.gtao.enabled ? `开（强度 ${phaseC.ssao.intensity} · 半径 ${phaseC.gtao.radiusWorld.toFixed(3)} · 6 方向×4 步 + 5×5 双边去噪）` : '关'}`);
        if (gs.indirectDispatch)
        {
            const cd = gs.indirectDispatch.cullDispatch;
            const td = gs.indirectDispatch.triDispatch;

            push(`<span class="sec">DispatchIndirect</span> 簇 cull [${cd.actual.join(',')}] ${cd.pass ? 'PASS' : 'FAIL'}${td ? ` · 逐三角形 cull [${td.actual.join(',')}] ${td.pass ? 'PASS' : 'FAIL'}` : ''}（GPU 写参数 / dispatchWorkgroupsIndirect）`);
        }
    }
    else
    {
        push(`<span class="dim">等待 GPU 统计回读…${lastStatsError ? `（${lastStatsError}）` : ''}</span>`);
    }
    push('');
    push('<span class="sec">帧时 / 提交</span>');
    const p50 = percentile(frameDts, 50);
    const p95 = percentile(frameDts, 95);
    const submitP50 = percentile(submitDurations, 50);
    const submitP95 = percentile(submitDurations, 95);

    push(`rAF 帧间隔（提交帧）p50=${p50.toFixed(2)} ms / p95=${p95.toFixed(2)} ms · 样本 ${frameDts.length}`);
    push(`webgpu.submit 调用 p50=${submitP50.toFixed(2)} ms / p95=${submitP95.toFixed(2)} ms（编码+提交 CPU 口径）`);
    push(`GPU timestamp: ${hasTimestampQuery ? (lastGpuMs !== undefined ? `${lastGpuMs.toFixed(3)} ms（${gpuTimeSamples} samples）` : '已请求，等待首个结果…') : '适配器不支持（N/A）'}`);
    push(`提交: renderedFrames=${renderedFrames} · submitCount=${submitCount} · skippedStatic=${skippedStaticFrames} · rAF=${rafFrames} · version=${lastSubmitVersion ?? 'n/a'} · mutation=${lastMutationCount()}`);
    push(`首次提交（含 GPU 缓冲创建/上传）: ${vmRuntime.uploadSubmitMs.toFixed(1)} ms`);
    push('');
    push('<span class="sec">显存 / 耗时</span>');
    if (memoryStats)
    {
        const g = memoryStats.geometryBytes;

        push(`页池几何: 顶点 ${fmtMB(g.vertexPos)} + 法线 ${fmtMB(g.vertexNormal)} + 索引 ${fmtMB(g.indices)} + 簇 ${fmtMB(g.clusters)} + 其它 ${fmtMB(g.selectedClusters + g.countersIndirectStats)} = ${fmtMB(g.total)}`);
        push(`静态基线网格: ${fmtMB(memoryStats.baselineBytes)} · 设备 buffer 统计: ${fmtMB(memoryStats.deviceBufferMemory)} / total ${fmtMB(memoryStats.deviceTotalMemory)}（${memoryStats.bufferCount} buffers）`);
    }
    push(`加载: fetch ${ls.fetchMs.toFixed(0)} ms · parse ${ls.parseMs.toFixed(0)} ms · decode ${ls.decodeMs.toFixed(0)} ms（${fmtMB(ls.totalDecodedBytes)}） · unpack ${ls.unpackMs.toFixed(0)} ms · baseline ${ls.baselineMs.toFixed(0)} ms · sha256 已计算`);
    push('');
    const totalErrors = consoleErrors.length + pageErrors.length + validationErrors.length;

    push(`<span class="${totalErrors === 0 && validationErrors.length === 0 ? 'ok' : 'bad'}">Diagnostics: console error=${consoleErrors.length} · page error=${pageErrors.length} · validation error=${validationErrors.length}</span>`);

    hud.innerHTML = lines.join('\n');

    const diag: string[] = [];

    diag.push(`adapter: ${adapterInfoText}`);
    diag.push(`adapter features(${adapterFeatures.length}): ${adapterFeatures.join(', ')}`);
    diag.push(`device limits: ${deviceLimitsText}`);
    diag.push(`device: single (webgpu.device === device) · submit 入口: webgpu.submit(viewLogic.submit)`);
    diag.push(`static submit test: ${staticTestResult ? (staticTestResult.pass ? 'PASS' : 'FAIL') + ` submits ${staticTestResult.submitBefore}→${staticTestResult.submitAfter}, version ${staticTestResult.versionBefore}→${staticTestResult.versionAfter}, skipped +${staticTestResult.skippedAfter - staticTestResult.skippedBefore}` : '未运行'}`);
    diag.push(`CPU reference: ${lastVerification ? (lastVerification.pass ? 'PASS' : 'FAIL') + ` (gpu=${lastVerification.gpuSelected}, cpu=${lastVerification.cpuSelected}, missing=${lastVerification.missing}, extra=${lastVerification.extra}, parentChildConflicts=${lastVerification.parentChildConflicts}` + (lastVerification.occlusion ? `, 遮挡: 阶段一 ${lastVerification.occlusion.phase1.cpuOccluded}/${lastVerification.occlusion.phase1.gpuOccluded}, 补洞 ${lastVerification.occlusion.phase2.cpuRescued}/${lastVerification.occlusion.phase2.gpuRescued}, 最终剔除 ${lastVerification.occlusion.phase2.cpuOccluded}/${lastVerification.occlusion.phase2.gpuOccluded}` : '') + ')' : lastVerificationError || '未运行'}`);
    diag.push(`VisBuffer/Tile/解析校验: ${lastVisVerification ? (lastVisVerification.pass ? 'PASS' : 'FAIL') + ` (tile 分类 ${lastVisVerification.classificationMatch ? '一致' : `差异 ${lastVisVerification.tileWordMismatches}`}, tile ${lastVisVerification.nonEmptyTiles}/${lastVisVerification.tilesX * lastVisVerification.tilesY}, 解析像素 ${lastVisVerification.resolved.comparedPixels}, 差异 ${lastVisVerification.resolved.mismatchPixels}, 清零差异 ${lastVisVerification.resolved.zeroMismatchPixels})` : lastVisVerificationError || '未运行'}`);
    if (lastHizVerification) diag.push(`Hi-Z 一致性: ${lastHizVerification.pass ? 'PASS' : 'FAIL'} (prev max=${lastHizVerification.prevHiz.maxDepth.toFixed(4)}, cur max=${lastHizVerification.curHiz.maxDepth.toFixed(4)}, levels=${lastHizVerification.curHiz.levels})`);
    if (lastMobileReport) diag.push(`移动端/Android 兼容: ${lastMobileReport.overall.toUpperCase()} (pass=${lastMobileReport.pass}, warn=${lastMobileReport.warn}, fail=${lastMobileReport.fail})`);
    if (lastTriCullVerification) diag.push(`逐三角形剔除校验: ${lastTriCullVerification.pass ? 'PASS' : 'FAIL'} (counts=${lastTriCullVerification.countsMatch}, records=${lastTriCullVerification.recordsMatch}, missing=${lastTriCullVerification.missingCount}, extra=${lastTriCullVerification.extraCount})`);
    else if (lastTriCullVerificationError) diag.push(`逐三角形剔除校验: ${lastTriCullVerificationError}`);
    if (lastQualityProfile) diag.push(`推荐画质档位: ${lastQualityProfile.name}（${lastQualityProfile.reasons.join('；')}）`);
    if (lastPhaseCState) diag.push(`Phase C: aa=${lastPhaseCState.antiAliasing} fxaa=${lastPhaseCState.fxaa} msaa=${lastPhaseCState.msaa.enabled ? lastPhaseCState.msaa.sampleCount + 'x' : 'off'} ibl=${lastPhaseCState.ibl}（${lastPhaseCState.environmentCube.external ? '外部' : '程序化'}） ssao=${lastPhaseCState.ssao.enabled ? 'on' : 'off'} gtao=${lastPhaseCState.gtao.enabled ? `on(strength=${lastPhaseCState.gtao.strength.toFixed(2)},radius=${lastPhaseCState.gtao.radiusWorld.toFixed(3)})` : 'off'} shadow=${lastPhaseCState.sharedShadow.mode}${lastPhaseCState.sharedShadow.mapSize ? `(${lastPhaseCState.sharedShadow.mapSize.join('x')},write=${lastPhaseCState.sharedShadow.writeIntoSharedMap})` : ''}`);
    if (consoleErrors.length > 0) diag.push(`last console.error: ${consoleErrors[consoleErrors.length - 1].slice(0, 200)}`);
    if (pageErrors.length > 0) diag.push(`last pageerror: ${pageErrors[pageErrors.length - 1].slice(0, 200)}`);
    if (validationErrors.length > 0) diag.push(`last validation: ${validationErrors[validationErrors.length - 1].slice(0, 200)}`);
    diagEl.textContent = diag.join('\n');
}

function reactiveGet<K extends 'mode' | 'debugMode' | 'errorThresholdPx'>(key: K): VirtualMeshScene[K]
{
    return (reactive(vmSceneData as VirtualMeshScene) as VirtualMeshScene)[key];
}

function lastMutationCount(): number
{
    return (window as unknown as { __vmMutation?: () => number }).__vmMutation?.() ?? 0;
}

// ---------------------------------------------------------------------------
// 控制面板事件
// ---------------------------------------------------------------------------
document.querySelectorAll<HTMLButtonElement>('#controls button[data-view]').forEach((btn) =>
{
    btn.addEventListener('click', () => setViewPreset(btn.dataset.view ?? 'default'));
});
document.querySelectorAll<HTMLButtonElement>('#controls button[data-debug]').forEach((btn) =>
{
    btn.addEventListener('click', () => setDebugMode((btn.dataset.debug ?? 'shaded') as VirtualMeshDebugMode));
});
document.querySelectorAll<HTMLButtonElement>('#controls button[data-scale]').forEach((btn) =>
{
    btn.addEventListener('click', () => setScale(Number(btn.dataset.scale ?? '1')));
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
byId<HTMLInputElement>('occlusion-cull').addEventListener('change', (ev) =>
{
    setOcclusion((ev.target as HTMLInputElement).checked);
});
byId<HTMLInputElement>('vis-buffer').addEventListener('change', (ev) =>
{
    setVisibilityBuffer((ev.target as HTMLInputElement).checked);
});
// VM Studio PBR 公平对比模式开关
byId<HTMLInputElement>('studio-pbr').addEventListener('change', (ev) =>
{
    setStudioPbr((ev.target as HTMLInputElement).checked);
});
// #1061 Phase C 控件
(byId<HTMLSelectElement>('aa')).addEventListener('change', (ev) =>
{
    setAntiAliasing((ev.target as HTMLSelectElement).value);
});
(byId<HTMLInputElement>('ibl')).addEventListener('change', (ev) =>
{
    setSceneField('ibl', (ev.target as HTMLInputElement).checked);
});
(byId<HTMLInputElement>('ssao')).addEventListener('change', (ev) =>
{
    setSceneField('ssao', (ev.target as HTMLInputElement).checked);
});
(byId<HTMLInputElement>('shared-shadow')).addEventListener('change', (ev) =>
{
    setSharedShadow((ev.target as HTMLInputElement).checked);
});
// 核心冲刺 A：真实 PBR 素材/贴图格式/分辨率/阴影贴图尺寸控件
const assetMatEl = document.getElementById('asset-mat') as HTMLSelectElement | null;
if (assetMatEl) assetMatEl.addEventListener('change', (ev) => { void setMaterialSource((ev.target as HTMLSelectElement).value); });
const texFmtEl = document.getElementById('tex-fmt') as HTMLSelectElement | null;
if (texFmtEl) texFmtEl.addEventListener('change', (ev) => { void setTextureFormat((ev.target as HTMLSelectElement).value); });
const texResEl = document.getElementById('tex-res') as HTMLSelectElement | null;
if (texResEl) texResEl.addEventListener('change', (ev) => { void setTextureResolution((ev.target as HTMLSelectElement).value); });
const gtaoModeEl = document.getElementById('gtao-mode') as HTMLSelectElement | null;
if (gtaoModeEl) gtaoModeEl.addEventListener('change', (ev) => { setSceneField('gtaoMode', parseGtaoMode((ev.target as HTMLSelectElement).value)); });
const shadowMapSizeEl = document.getElementById('shadow-map-size') as HTMLSelectElement | null;
if (shadowMapSizeEl) shadowMapSizeEl.addEventListener('change', (ev) => { setShadowMapSize(Number((ev.target as HTMLSelectElement).value)); });
byId('btn-verify-vis').addEventListener('click', async () =>
{
    if (!vmRuntime) return;
    try
    {
        lastVisVerification = await vmRuntime.verifyVisibilityReference();
        lastHizVerification = await verifyHizConsistency();
        lastVisVerificationError = '';
    }
    catch (e) { lastVisVerificationError = String(e); }
    updateHud(performance.now() + 1000);
});
byId('btn-mobile').addEventListener('click', () =>
{
    if (!vmRuntime) return;
    lastMobileReport = vmRuntime.getMobileCompatReport();
    updateHud(performance.now() + 1000);
});
byId<HTMLInputElement>('auto-rotate').addEventListener('change', (ev) =>
{
    autoRotate = (ev.target as HTMLInputElement).checked;
    if (autoRotate)
    {
        frameDts = [];
        submitDurations = [];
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
    updateHud(performance.now() + 1000);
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
    updateHud(performance.now() + 1000);
});
byId('btn-static-test').addEventListener('click', async () =>
{
    const result = await staticSubmitTest(60);

    staticTestResult = result;
    updateHud(performance.now() + 1000);
});

async function staticSubmitTest(frames = 60): Promise<NonNullable<typeof staticTestResult>>
{
    autoRotate = false;
    (byId<HTMLInputElement>('auto-rotate')).checked = false;
    await waitIdle();
    const submitBefore = webgpu?.submitCount ?? 0;
    const skippedBefore = skippedStaticFrames;
    const versionBefore = lastSubmitVersion;
    const mutationBefore = (window as unknown as { __vmMutation?: () => number }).__vmMutation?.() ?? -1;

    await new Promise<void>((resolve) =>
    {
        let count = 0;
        const step = () =>
        {
            count++;
            if (count >= frames) resolve();
            else requestAnimationFrame(step);
        };

        requestAnimationFrame(step);
    });
    const submitAfter = webgpu?.submitCount ?? 0;
    const skippedAfter = skippedStaticFrames;
    const versionAfter = lastSubmitVersion;
    const mutationAfter = (window as unknown as { __vmMutation?: () => number }).__vmMutation?.() ?? -1;
    const pass = submitAfter === submitBefore && skippedAfter - skippedBefore >= frames - 2 && versionBefore === versionAfter && mutationBefore === mutationAfter;

    return { frames, submitBefore, submitAfter, versionBefore, versionAfter, skippedBefore, skippedAfter, pass };
}

// ---------------------------------------------------------------------------
// Orbit 交互（左键旋转 / 滚轮缩放 / 右键平移）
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
        // 平移：沿相机右/上方向移动 target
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
// 调试 API（自动化验证脚本 / DevTools）
// ---------------------------------------------------------------------------
const api = {
    ready: readyPromise,
    isReady: () => vmRuntime !== null && !fallbackMode,
    isFallback: () => fallbackMode,
    get assetUrl() { return assetUrl; },
    getInfo: () => ({
        assetUrl,
        assetSource,
        assetNotice,
        loadStats,
        adapterInfo: adapterInfoText,
        isFallbackAdapter: adapterIsFallback,
        adapterFeatures,
        deviceFeatures,
        adapterLimits: adapterLimitsText,
        deviceLimits: deviceLimitsText,
        canvas: { width: canvas.width, height: canvas.height, clientWidth: canvas.clientWidth, clientHeight: canvas.clientHeight, dpr: devicePixelRatio },
        hasTimestampQuery,
    }),
    setView: (name: string) => setViewPreset(name),
    setOrbit: (theta: number, phi: number, radius: number) => setOrbit(theta, phi, radius),
    setTarget: (x: number, y: number, z: number) => { orbit.target = [x, y, z]; applyCamera(); },
    getOrbit: () => ({ ...orbit, target: [...orbit.target], scale: orbitScale }),
    setDebugMode: (mode: VirtualMeshDebugMode) => setDebugMode(mode),
    setScale: (scale: number) => setScale(scale),
    setMode: (mode: 'virtual' | 'static') => setMode(mode),
    setThreshold: (px: number) => setThreshold(px),
    setCulling: (frustum: boolean, backface: boolean) => setCulling(frustum, backface),
    setOcclusion: (enabled: boolean) => setOcclusion(enabled),
    setVisibilityBuffer: (enabled: boolean) => setVisibilityBuffer(enabled),
    requestRender: () =>
    {
        if (!vmSceneData) return;
        reactive(vmSceneData as { revision: number }).revision = (vmSceneData.revision ?? 0) + 1;
    },
    verifyVisibilityReference: async () =>
    {
        if (!vmRuntime) throw new Error('runtime 未就绪');
        lastVisVerification = await vmRuntime.verifyVisibilityReference();
        lastHizVerification = await verifyHizConsistency();
        lastVisVerificationError = '';
        updateHud(performance.now() + 1000);

        return lastVisVerification;
    },
    verifyHizConsistency: async () =>
    {
        lastHizVerification = await verifyHizConsistency();
        updateHud(performance.now() + 1000);

        return lastHizVerification;
    },
    getMobileCompatReport: () =>
    {
        if (!vmRuntime) throw new Error('runtime 未就绪');
        lastMobileReport = vmRuntime.getMobileCompatReport();
        updateHud(performance.now() + 1000);

        return lastMobileReport;
    },
    getLastVisVerification: () => lastVisVerification,
    getLastHizVerification: () => lastHizVerification,
    // #1061 Phase B：PBR / 阴影 / 后处理 / 逐三角形剔除 / 画质档位
    setPbr: async (enabled: boolean) => setPbrEnabled(enabled),
    setShadows: (enabled: boolean) => setSceneField('shadows', enabled),
    setPostProcess: (enabled: boolean) => setSceneField('postProcess', enabled),
    setPreserveBackground: (enabled: boolean) => setSceneField('preserveBackground', enabled),
    setTriangleCulling: (enabled: boolean) => setSceneField('triangleCulling', enabled),
    setTriCullMinPixels: (px: number) => setSceneField('triCullMinPixels', px),
    // #1061 Phase C：抗锯齿 / cubemap IBL / 深度屏幕空间 AO / 共享主场景阴影图
    setAntiAliasing: (mode: string) => setAntiAliasing(mode),
    setIbl: (enabled: boolean) =>
    {
        setSceneField('ibl', enabled);
        const el = document.getElementById('ibl') as HTMLInputElement | null;

        if (el) el.checked = enabled;
    },
    setSsao: (enabled: boolean) =>
    {
        setSceneField('ssao', enabled);
        const el = document.getElementById('ssao') as HTMLInputElement | null;

        if (el) el.checked = enabled;
    },
    setSsaoIntensity: (value: number) => setSceneField('ssaoIntensity', Math.max(0, Math.min(1, Number(value) || 0))),
    setSsaoRadius: (value: number) => setSceneField('ssaoRadius', Math.max(0, Number(value) || 0)),
    /** 核心冲刺 C：切换 GTAO 技术路径（`2mip` 默认 / `legacy` 回退对照） */
    setGtaoMode: (mode: string) =>
    {
        const next = parseGtaoMode(mode);

        setSceneField('gtaoMode', next);
        const sel = document.getElementById('gtao-mode') as HTMLSelectElement | null;

        if (sel) sel.value = next;

        return next;
    },
    setSharedShadow: (enabled: boolean) => setSharedShadow(enabled),
    getPhaseCState: () =>
    {
        if (!vmRuntime) throw new Error('runtime 未就绪');
        lastPhaseCState = vmRuntime.getPhaseCState();

        return lastPhaseCState;
    },
    // 核心冲刺 A：真实 PBR 素材 / AVIF 运行时 / 阴影 2048² 可切换/可观测
    setMaterialSource: async (source: string) => setMaterialSource(source),
    setTextureFormat: async (format: string) => setTextureFormat(format),
    setTextureResolution: async (res: string) => setTextureResolution(res),
    // 核心冲刺 E2：切换 mip 准备模式（auto/worker/sync/pregen）并重载真实 PBR 材质
    setMipMode: async (mode: string) =>
    {
        textureMipMode = parsePbrTextureMipMode(mode);

        return reloadPbrMaterial();
    },
    setShadowMapSize: (size: number) => setShadowMapSize(size),
    getMaterialInfo: () => ({
        materialSource,
        texturePreference,
        textureResolution,
        source: pbrRealMaterialStats.source,
        notice: pbrRealMaterialStats.notice,
        real: pbrRealMaterialStats.real,
        textures: { ...pbrTextureStats },
        bcFeature: canUseBcCompression(),
        forceRgba8,
        disableAvif,
        mipMode: textureMipMode,
        useDecodeWorker,
        studioPbr: vmSceneData?.studioPbr === true,
    }),
    /** 核心冲刺 A：证据采集用相机/场景参数（固定视角复现口径；不含环境相关字段）。 */
    getCameraState: () =>
    {
        const camPos = cameraObject
            ? { x: cameraObject.position.x, y: cameraObject.position.y, z: cameraObject.position.z }
            : null;
        const camComp = (cameraObject?.components?.[0] ?? {}) as { fov?: number; near?: number; far?: number; aspect?: number };

        return {
            preset: 'default',
            fov: camComp.fov ?? initialFov,
            near: camComp.near ?? initialNear,
            far: camComp.far ?? initialFar,
            aspect: camComp.aspect ?? 1,
            orbit: { theta: orbit.theta, phi: orbit.phi, radius: orbit.radius, target: [orbit.target[0], orbit.target[1], orbit.target[2]] },
            orbitScale,
            cameraPosition: camPos,
            modelScale: vmSceneData?.modelScale ?? 1,
            errorThresholdPx: vmSceneData?.errorThresholdPx ?? 1,
            mode: vmSceneData?.mode ?? 'virtual',
            debugMode: vmSceneData?.debugMode ?? 'shaded',
            studioPbr: vmSceneData?.studioPbr === true,
            viewport: [window.innerWidth, window.innerHeight],
        };
    },
    /** VM Studio PBR 公平对比模式开关（与 webgpu-virtual-mesh 单资产默认同材质/同光照/同天空）。 */
    setStudioPbr: (enabled: boolean) => setStudioPbr(enabled),
    /** 设置相机垂直 FOV（度；与 VM Studio 视角对齐）。 */
    setFov: (fov: number) => setFov(fov),
    /** 设置相机 near/far（VM 单资产默认 0.05/160）。 */
    setCameraClip: (near: number, far: number) => setCameraClip(near, far),
    getGtaoState: () =>
    {
        if (!vmRuntime) throw new Error('runtime 未就绪');

        return vmRuntime.getPhaseCState().gtao;
    },
    getPbrState: () => ({ enabled: pbrEnabled, studioPbr: vmSceneData?.studioPbr === true, material: pbrMaterial ? {
        baseColorFactor: pbrMaterial.baseColorFactor,
        metallicFactor: pbrMaterial.metallicFactor,
        roughnessFactor: pbrMaterial.roughnessFactor,
        emissiveStrength: pbrMaterial.emissiveStrength,
        normalScale: pbrMaterial.normalScale,
        occlusionStrength: pbrMaterial.occlusionStrength,
        uvScale: pbrMaterial.uvScale,
        uvOffset: pbrMaterial.uvOffset,
    } : null, textures: { ...pbrTextureStats }, materialSource: pbrRealMaterialStats.source, real: pbrRealMaterialStats.real }),
    getTriangleCullingState: () => ({
        enabled: vmSceneData?.triangleCulling === true,
        minPixels: vmSceneData?.triCullMinPixels,
        verification: lastTriCullVerification,
        error: lastTriCullVerificationError,
    }),
    verifyTriangleCulling: async () =>
    {
        if (!vmRuntime) throw new Error('runtime 未就绪');
        try
        {
            lastTriCullVerification = await vmRuntime.verifyTriangleCulling();
            lastTriCullVerificationError = '';
        }
        catch (err)
        {
            lastTriCullVerificationError = err instanceof Error ? err.message : String(err);
            throw err;
        }
        updateHud(performance.now() + 1000);

        return lastTriCullVerification;
    },
    getLastTriCullVerification: () => lastTriCullVerification,
    getQualityProfile: () =>
    {
        if (!vmRuntime) throw new Error('runtime 未就绪');
        lastQualityProfile = vmRuntime.getQualityProfile();
        updateHud(performance.now() + 1000);

        return lastQualityProfile;
    },
    setAutoRotate: (on: boolean) =>
    {
        autoRotate = on;
        (byId<HTMLInputElement>('auto-rotate')).checked = on;
        if (on)
        {
            frameDts = [];
            submitDurations = [];
        }
    },
    resetPerf: () =>
    {
        frameDts = [];
        submitDurations = [];

        return true;
    },
    getPerfWindow: () => ({
        frameDts: frameDts.slice(),
        submitDurations: submitDurations.slice(),
        lastGpuMs,
        gpuTimeSamples,
        gpuTimeMs: vmRuntime ? vmRuntime.getGpuTimeMs() ?? null : null,
        renderedFrames,
        submitCount: webgpu?.submitCount ?? 0,
    }),
    waitFrames,
    waitIdle,
    readGpuStats: async () =>
    {
        if (!vmRuntime) throw new Error('runtime 未就绪');
        lastGpuStats = await vmRuntime.readGpuStats();
        memoryStats = vmRuntime.getMemoryStats();
        updateHud(performance.now() + 1000);

        return lastGpuStats;
    },
    verifyCpuReference: async () =>
    {
        if (!vmRuntime) throw new Error('runtime 未就绪');
        lastVerification = await vmRuntime.verifyCpuReference();
        lastVerificationError = '';
        updateHud(performance.now() + 1000);

        return lastVerification;
    },
    staticSubmitTest,
    getLastStaticTest: () => staticTestResult,
    getCpuReferenceSummary: () =>
    {
        const cpu = vmRuntime?.computeCpuReference();

        if (!cpu) return null;

        return {
            bucketCounts: [...cpu.bucketCounts],
            selectedClusters: cpu.selectedClusters,
            visibleTriangles: cpu.visibleTriangles,
            frustumCulled: cpu.frustumCulled,
            backfaceCulled: cpu.backfaceCulled,
            parentGateCulled: cpu.parentGateCulled,
            ownFinerCulled: cpu.ownFinerCulled,
            lodHistogram: [...cpu.lodHistogram],
        };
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
        frameDtP50: percentile(frameDts, 50),
        frameDtP95: percentile(frameDts, 95),
        submitP50: percentile(submitDurations, 50),
        submitP95: percentile(submitDurations, 95),
        orbit: { ...orbit, target: [...orbit.target], scale: orbitScale },
        loadStats,
        gpuStats: lastGpuStats,
        memoryStats,
        baseline: vmRuntime ? {
            vertexCount: loadStats?.baselineVertexCount,
            triangleCount: loadStats?.baselineTriangleCount,
        } : null,
        verification: lastVerification,
        staticTest: staticTestResult,
        diagnostics: diagnosticsSnapshot(),
    }),
    getRuntime: () => vmRuntime,
    getWebGPU: () => webgpu,
};

(window as unknown as { __vm: typeof api }).__vm = api;
// 初始开关状态与 URL 参数一致（避免仅 UI 显示错误）
(byId<HTMLInputElement>('occlusion-cull')).checked = initialOcclusion;
(byId<HTMLInputElement>('vis-buffer')).checked = initialVisibilityBuffer;
const aaSelectEl = document.getElementById('aa') as HTMLSelectElement | null;
if (aaSelectEl) aaSelectEl.value = initialAntiAliasing;
const studioPbrEl = document.getElementById('studio-pbr') as HTMLInputElement | null;
if (studioPbrEl) studioPbrEl.checked = initialStudio;
const iblEl = document.getElementById('ibl') as HTMLInputElement | null;
if (iblEl) iblEl.checked = initialIbl;
const ssaoEl = document.getElementById('ssao') as HTMLInputElement | null;
if (ssaoEl) ssaoEl.checked = initialSsao;
const sharedShadowEl = document.getElementById('shared-shadow') as HTMLInputElement | null;
if (sharedShadowEl) sharedShadowEl.checked = initialSharedShadow;
const assetMatSelEl = document.getElementById('asset-mat') as HTMLSelectElement | null;
if (assetMatSelEl) assetMatSelEl.value = materialSource;
const texFmtSelEl = document.getElementById('tex-fmt') as HTMLSelectElement | null;
if (texFmtSelEl) texFmtSelEl.value = texturePreference;
const texResSelEl = document.getElementById('tex-res') as HTMLSelectElement | null;
if (texResSelEl) texResSelEl.value = textureResolution;
const gtaoModeSelEl = document.getElementById('gtao-mode') as HTMLSelectElement | null;
if (gtaoModeSelEl) gtaoModeSelEl.value = initialGtaoMode;
const shadowMapSizeSelEl = document.getElementById('shadow-map-size') as HTMLSelectElement | null;
if (shadowMapSizeSelEl) shadowMapSizeSelEl.value = String(initialShadowMapSize);

// 暴露 mutation count 以便静止提交测试（不影响任何运行时行为）
(window as unknown as { __vmMutation: () => number }).__vmMutation = getMutationCount;

main().catch((err) =>
{
    console.warn('[VirtualMeshDemo] 顶层异常：', err);
    showBanner('初始化异常', String(err));
    hideProgress();
    readyResolve?.();
});


