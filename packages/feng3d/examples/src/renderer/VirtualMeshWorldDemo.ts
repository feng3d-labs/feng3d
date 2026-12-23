/**
 * 虚拟几何多资产 PBR 世界包示例（M2 #1060 Phase B 最小闭环）。
 *
 * - URL 参数：`?world=`（默认 `../../virtual-mesh/world/world_demo.vwp1`；相对示例页路径解析，
 *   dev/Pages 子路径均可；资源由 `tools/vgm-offline/make-world-demo.mjs` 确定性生成并随仓库跟踪）、
 *   `?no-webgpu=1`（模拟无 WebGPU 回退提示）、`?fallback=<单资产 .vgc/.vgm>`（世界包不可用时的静态回退）。
 * - #1059 Phase B：`?streaming=1` 走 VWP1 多资产并发 Range 流式（世界前缀/资产引导/slice/贴图均映射
 *   为世界绝对偏移 Range 206；`?budget=`、`?workers=`、`?feedbackInterval=`、`?feedbackThrottle=adaptive`），
 *   每个实例用 `streamingAsset` + `instanceTransform` 装配流式 runtime；流式不可用/失败时回退整包静态 VWP1。
 * - 加载：`loadVirtualWorldWithFallback` 解析 VWP1（manifest/Asset/Texture/Material/Instance 表）
 *   + 逐资产 VGC1 解码 + VTC1 贴图解码；世界包损坏/缺失时回退单资产静态加载（Lambert 着色）。
 * - 渲染：每个世界实例创建一个 `VirtualMeshRuntime`（预加载变换后的虚拟几何 + VTC1 PBR 贴图数据对象，
 *   共享同一 View：`VirtualMeshCull`/`VirtualMeshShade` 贡献者按注册顺序拼接，后续实例 `shadeOverlay`
 *   保留前序颜色；最小 triplanar PBR 着色：albedo/normal/orm/emissive）。
 * - 画质开关（#1061 Phase B）：静态与 `?streaming=1` 流式分支共用同一 `WORLD_SCENE_OPTIONS`
 *   （`shadows` 默认开 `?shadows=0` 关、`triangleCulling` `?tricull=1` 开、`postProcess` 开），
 *   避免流式分支静默丢失参数；流式模式下阴影/逐三角形剔除在 GPU 上生效，但 `verifyTriangleCulling()`
 *   的 CPU 参考依赖的 CPU 侧 arena 镜像仅在静态路径维护（流式请用 `getRuntimeStates()` 的 GPU 统计与画面对照）。
 * - HUD：世界包字节/分项、资产/贴图/材质/实例计数、各实例三角形/簇/页/几何显存、VTC1 贴图体积与
 *   解码比率、诊断（console/page/validation error 0）；`window.__vmWorld` 调试 API 供 headless 验收驱动。
 */
import { WebGPU, getGPUDeviceStats } from '@feng3d/webgpu';
import {
    VIRTUAL_MESH_BACKGROUND,
    buildWorldAssetUrl,
    createPbrMaterialFromTextures,
    createPbrMaterialFromVtc1Bytes,
    createSharedGpuPagePool,
    createSharedWorkerDecodePool,
    createVirtualMemoryPoolBridge,
    computePageUnpackLayout,
    createVirtualMeshRuntime,
    createVirtualMeshScene,
    createWorldAssetFetcher,
    createWorldPageFetchScheduler,
    decodeVgcRootPage,
    loadVirtualMeshAsset,
    loadVirtualWorldWithFallback,
    openVwp1StreamingWorld,
    recommendSharedGpuStreamShares,
    transformLoadedVirtualMeshAsset,
    unpackPagePayload,
    type LoadedVirtualWorld,
    type SharedGpuPagePool,
    type SharedWorkerDecodePool,
    type VirtualMeshPbrMaterial,
    type VirtualMeshRuntime,
    type VirtualMeshScene,
    parsePbrTextureMipMode,
    type VirtualMeshStreamingOptions,
    type VirtualMeshTextureMipMode,
    type VirtualMeshWorldTextureGpuStats,
    type VirtualMemoryPoolBridge,
    type Vwp1StreamingWorld,
    type WorldPageFetchScheduler,
} from '@feng3d/virtual-mesh';
import {
    logic,
    reactive,
    ticker,
    type Camera,
    type Object3D,
    type View,
} from 'feng3d';

function byId<T extends HTMLElement = HTMLElement>(id: string): T
{
    const el = document.getElementById(id);

    if (!el) throw new Error(`#${id} 不存在`);

    return el as T;
}

function byIdText(id: string, text: string): void
{
    byId(id).textContent = text;
}

function setStatus(text: string): void
{
    byIdText('status', `状态：${text}`);
}

function hideProgress(): void
{
    byId('progress').style.display = 'none';
}

function showBanner(title: string, detail: string): void
{
    byIdText('banner-title', title);
    byIdText('banner-detail', detail);
    byId('banner').style.display = 'block';
}

function fmtBytes(n: number): string
{
    if (n >= 1048576) return `${(n / 1048576).toFixed(2)} MiB`;
    if (n >= 1024) return `${(n / 1024).toFixed(1)} KiB`;

    return `${n} B`;
}

function ensureWorldPageScheduler(world: Vwp1StreamingWorld): WorldPageFetchScheduler | null
{
    if (!STREAMING_WORLD_PLANNER) return null;
    let scheduler = worldPageSchedulers.get(world);

    if (!scheduler)
    {
        scheduler = createWorldPageFetchScheduler(world, { batchWindowMs: STREAMING_WORLD_PLAN_BATCH_MS });
        worldPageSchedulers.set(world, scheduler);
    }

    return scheduler;
}

function disposeSharedStreamingResources(): void
{
    if (virtualMemoryBridge)
    {
        virtualMemoryBridge.dispose();
        lastDisposedVirtualMemoryStats = virtualMemoryBridge.stats();
        virtualMemoryBridge = null;
    }
    if (sharedGpuPool)
    {
        sharedGpuPool.dispose();
        lastDisposedSharedGpuPoolStats = sharedGpuPool.stats();
        sharedGpuPool = null;
    }
    if (sharedDecodePool)
    {
        sharedDecodePool.dispose();
        sharedDecodePool = null;
    }
}

function setHudVisible(visible: boolean): void
{
    byId('hud').style.display = visible ? 'block' : 'none';
}

const params = new URLSearchParams(window.location.search);
const DEFAULT_WORLD_PATH = '../../virtual-mesh/world/world_demo.vwp1';
const FALLBACK_ASSET_PATH = '../../virtual-mesh/citadel_128.vgm';
const worldUrl = params.get('world') || DEFAULT_WORLD_PATH;
const fallbackAssetUrl = params.get('fallback') ?? FALLBACK_ASSET_PATH;
const DISABLE_WEBGPU = params.get('no-webgpu') === '1';
// #1061 Phase B：阴影默认开启（?shadows=0 关闭）；逐三角形剔除默认关闭（?tricull=1 开启）
const SHADOWS_ENABLED = params.get('shadows') !== '0';
const TRIANGLE_CULLING_ENABLED = params.get('tricull') === '1';
// #1059 Phase B：?streaming=1 走 VWP1 多资产并发 Range 流式（世界绝对偏移 Range 206 + Worker 解码 + 页池）
const STREAMING_REQUESTED = params.get('streaming') === '1';
// #1059 Phase E：同资产多实例共享同一流式资产（Range/解码页缓存去重，实例变换/GPU 上传仍各自独立；?shareAssets=0 回退旧的每实例副本）
const STREAMING_SHARE_INSTANCES = params.get('shareAssets') !== '0';
// #1059 Phase E：世界流式 RTT 自适应 HTTP/2 gap planner（默认开；?rangeGap=0 回退静态 256B/512KiB）
const STREAMING_RANGE_GAP_ADAPTIVE = params.get('rangeGap') !== '0';
// #1059 Phase E2：世界运行时走世界级 planner（默认开；?worldPlanner=0 回退控制器直调 asset.fetchDecodePages）
const STREAMING_WORLD_PLANNER = params.get('worldPlanner') !== '0';
// 跨 runtime 页面请求聚合窗口（ms；默认 4，?worldPlanBatchMs= 可调）
const STREAMING_WORLD_PLAN_BATCH_MS = Math.max(0, Number(params.get('worldPlanBatchMs') ?? '4') || 0);
// #1059 Phase E2：小世界资产引导合并（默认开 64 KiB 上限；?bootstrapMerge=0 回退逐资产引导）
const STREAMING_BOOTSTRAP_MERGE = params.get('bootstrapMerge') !== '0';
const STREAMING_CROSS_ASSET_BOOTSTRAP_BRIDGE = params.get('bootstrapBridge') === '1';
// #1059：同资产不同变换实例解码流去重（vertexPos/vertexNormal/indices/payload 四流共享 GPU 块/上传；实例变换由着色器施加；?dedupeDecoded=0 回退）
const STREAMING_DEDUPE_DECODED = params.get('dedupeDecoded') !== '0';
const STREAMING_BUDGET_MB = Math.max(1, Number(params.get('budget') ?? '8') || 8);
const STREAMING_FEEDBACK_INTERVAL = Math.max(1, Number(params.get('feedbackInterval') ?? '2') || 2);
const STREAMING_ADAPTIVE = params.get('feedbackThrottle') === 'adaptive';
const STREAMING_WORKERS = params.get('workers') !== null ? Math.max(0, Number(params.get('workers')) || 0) : undefined;
// #1059 Phase C：跨 runtime 统一 GPU 4 KB 页池（默认开启；?sharedGpu=0 回退每 runtime 独立 arena 对照）
const STREAMING_SHARED_GPU = params.get('sharedGpu') !== '0';
// #1059 Phase F-B Phase 2b：GPU 虚拟地址/多级页表页池桥接（显式 opt-in；?vm=1 开启，默认关闭保持现有共享页池路径）
const STREAMING_VIRTUAL_MEMORY = params.get('vm') === '1';
// 低预算（≤48 MB）默认启用准入/背压/可见集保护；?admission=1 强制开、=0 关闭
const STREAMING_ADMISSION_PARAM = params.get('admission');
const STREAMING_ADMISSION = STREAMING_ADMISSION_PARAM === '1'
    || (STREAMING_ADMISSION_PARAM !== '0' && STREAMING_BUDGET_MB <= 48);
const STREAMING_ADMISSION_COOLDOWN = Math.max(0, Number(params.get('admissionCooldown') ?? '30') || 30);
// 世界贴图并行 Range 并发（默认 4；?texConcurrency=1 顺序）
const STREAMING_TEXTURE_CONCURRENCY = Math.max(1, Number(params.get('texConcurrency') ?? '4') || 4);
// feedback ring 槽位数（缺省按场景规模自适应；?ringSize= 固定）
const STREAMING_RING_SIZE = params.get('ringSize') ? Math.max(16, Math.floor(Number(params.get('ringSize')) || 0)) : undefined;
// 核心冲刺 E2：世界贴图全通道 BC 直传（`?bc=1` 显式开启，保持默认 RGBA8 像素基线）/ mip 模式 / VTC1 贴图 Worker 解码
const WORLD_BC_DIRECT = params.get('bc') === '1';
const WORLD_MIP_MODE: VirtualMeshTextureMipMode = parsePbrTextureMipMode(params.get('mip') ?? 'auto');
const WORLD_TEXTURE_DECODE_WORKER = params.get('texdec') !== 'main';
let worldHasBcFeature = false;
const worldMaterialCache = new Map<string, VirtualMeshPbrMaterial>();
let worldTextureGpuStats: VirtualMeshWorldTextureGpuStats | null = null;
let worldTextureBuildMs = 0;
// 静态与流式分支共用同一画质参数，防止流式分支静默丢失 shadows/triangleCulling/postProcess（#1061 Phase B）
const WORLD_SCENE_OPTIONS = {
    errorThresholdPx: 1.5,
    occlusionCulling: false,
    visibilityBuffer: false,
    frustumCulling: true,
    backfaceCulling: true,
    shadows: SHADOWS_ENABLED,
    postProcess: true,
    triangleCulling: TRIANGLE_CULLING_ENABLED,
} as const;

const canvas = byId<HTMLCanvasElement>('webgpu');
let webgpu: WebGPU | null = null;
let device: GPUDevice | null = null;
let cameraObject: Object3D | null = null;
let cameraData: Camera | null = null;
let viewLogic: ReturnType<typeof logic> | null = null;
let worldState: LoadedVirtualWorld | null = null;
let streamingWorld: Vwp1StreamingWorld | null = null;
let streamingFallbackReason: string | null = null;
let sharedGpuPool: SharedGpuPagePool | null = null;
let sharedDecodePool: SharedWorkerDecodePool | null = null;
const worldPageSchedulers = new Map<Vwp1StreamingWorld, WorldPageFetchScheduler>();
let lastDisposedSharedGpuPoolStats: ReturnType<SharedGpuPagePool['stats']> | null = null;
let virtualMemoryBridge: VirtualMemoryPoolBridge | null = null;
let lastDisposedVirtualMemoryStats: ReturnType<VirtualMemoryPoolBridge['stats']> | null = null;
const extraStreamingWorlds: Vwp1StreamingWorld[] = [];
const runtimeOwnerInfo: Array<{ ownerId: string; assetId: string; instanceIndex: number }> = [];
let fallbackState: { reason: string; assetUrl: string; triangles: number; pages: number } | null = null;
let runtimeList: VirtualMeshRuntime[] = [];
let sceneList: VirtualMeshScene[] = [];
let instanceRows: Array<{ name: string; assetId: string; triangles: number; pages: number; clusters: number; geometryBytes: number }> = [];
let ready = false;
let adapterInfoText = 'N/A';
let adapterIsFallback = false;
let hasTimestampQuery = false;
let autoRotate = false;
let hudVisible = true;
let lastHudAt = 0;
let renderedFrames = 0;
let skippedStaticFrames = 0;
let rafFrames = 0;
let submitCountAtLastHud = 0;
const validationErrors: string[] = [];
const consoleErrors: string[] = [];
const pageErrors: string[] = [];
const orbit = { target: [0.6, 1.3, 0.0] as [number, number, number], theta: 0.72, phi: 1.2, radius: 18 };

window.addEventListener('error', (ev) =>
{
    if (consoleErrors.length < 16) consoleErrors.push(String(ev.message));
});
window.addEventListener('unhandledrejection', (ev) =>
{
    if (pageErrors.length < 16) pageErrors.push(String(ev.reason));
});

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
    logic(cameraObject)!.lookAt({ x: orbit.target[0], y: orbit.target[1], z: orbit.target[2] });
}

function setViewPreset(name: string): void
{
    if (name === 'close')
    {
        orbit.target = [0.0, 1.6, 0.0];
        orbit.theta = 0.62;
        orbit.phi = 1.28;
        orbit.radius = 10.5;
    }
    else if (name === 'far')
    {
        orbit.target = [0.6, 1.3, 0.0];
        orbit.theta = 0.95;
        orbit.phi = 1.05;
        orbit.radius = 28;
    }
    else
    {
        orbit.target = [0.6, 1.3, 0.0];
        orbit.theta = 0.72;
        orbit.phi = 1.2;
        orbit.radius = 18;
    }
    document.querySelectorAll<HTMLButtonElement>('#controls button[data-view]').forEach((b) =>
    {
        b.classList.toggle('active', b.dataset.view === name);
    });
    applyCamera();
    requestRender();
}

function requestRender(): void
{
    if (!worldState && !fallbackState) return;
    for (const scene of sceneList)
    {
        const r = reactive(scene) as { revision: number };

        r.revision = scene.revision + 1;
    }
}

/**
 * #1061 Phase B：按实例的 materialId 解析 VWP1 材质与 VTC1 贴图（缺省通道回退 1×1 纯色）。
 *
 * 核心冲刺 E2：`?bc=1` 且设备支持 `texture-compression-bc` 时用原始 VTC1 字节全通道 BC 直传
 * （BC1/BC5/BC4x3 + ORM 拆分 + Worker/同步 mip；按 materialId 缓存避免多实例重复建纹理）；
 * 否则保留已解码 RGBA8 路径（无 BC/`?bc=1` 未传/回退）。
 */
async function buildInstancePbrMaterial(world: LoadedVirtualWorld, materialId: string | null): Promise<VirtualMeshPbrMaterial>
{
    const material = (materialId ? world.materials.get(materialId) : undefined)
        ?? world.materials.values().next().value
        ?? null;
    const cacheKey = material?.id ?? '__first__';

    if (WORLD_BC_DIRECT && worldHasBcFeature)
    {
        const cached = worldMaterialCache.get(cacheKey);

        if (cached) return cached;
        const tBuild = performance.now();
        const built = await createPbrMaterialFromVtc1Bytes({
            material: material as never,
            textureBytes: world.textureBytes,
            mipCacheBytes: world.textureMipCaches,
            decodedTextures: world.textures,
            hasBcFeature: true,
            preferCompressedGpuFormat: true,
            mipMode: WORLD_MIP_MODE,
            useDecodeWorker: WORLD_TEXTURE_DECODE_WORKER,
            labelPrefix: 'PBRWorld',
        });

        worldTextureBuildMs = performance.now() - tBuild;
        worldTextureGpuStats = built.stats;
        worldMaterialCache.set(cacheKey, built.material);

        return built.material;
    }

    return createPbrMaterialFromTextures(material as never, world.textures);
}

function drawTexturePreviews(world: LoadedVirtualWorld): void
{
    const pairs: Array<[string, string]> = [
        ['tex-baseColor', 'pbr_baseColor'],
        ['tex-normal', 'pbr_normal'],
        ['tex-orm', 'pbr_orm'],
        ['tex-emissive', 'pbr_emissive'],
    ];

    for (const [canvasId, textureId] of pairs)
    {
        const tex = world.textures.get(textureId);

        if (!tex) continue;
        const el = byId<HTMLCanvasElement>(canvasId);
        const ctx = el.getContext('2d');

        if (!ctx) continue;
        if (el.width !== tex.width) el.width = tex.width;
        if (el.height !== tex.height) el.height = tex.height;
        const image = new ImageData(new Uint8ClampedArray(tex.rgba), tex.width, tex.height);

        ctx.putImageData(image, 0, 0);
    }
}

/** 由流式世界句柄构造 HUD/材质/贴图预览共用的世界视图（assets 留空，实例几何由流式 runtime 提供）。 */
function makeWorldViewFromStreaming(sw: Vwp1StreamingWorld, loadMs: number): LoadedVirtualWorld
{
    const worldStats = sw.stats();
    let sourceTriangles = 0;
    let totalPages = 0;
    let totalClusters = 0;
    let assetsMs = 0;
    let textureRawBytes = 0;
    let textureStoredBytes = 0;

    for (const asset of sw.assets.values())
    {
        sourceTriangles += asset.header.sourceTriangleCount;
        totalPages += asset.header.totalPages;
        totalClusters += asset.header.totalClusters;
        assetsMs += worldStats.assetOpenMs[asset.assetId] ?? 0;
    }
    for (const t of sw.parsed.textures) textureStoredBytes += t.length;
    for (const d of sw.textures.values()) textureRawBytes += d.rgba.byteLength;
    const seenOffsets = new Set<number>();
    let textureUniqueStoredBytes = 0;

    for (const t of sw.parsed.textures)
    {
        if (seenOffsets.has(t.offset)) continue;
        seenOffsets.add(t.offset);
        textureUniqueStoredBytes += t.length;
    }
    const textureUniqueCount = new Set(Array.from(sw.textures.values())).size;
    const stats = {
        url: sw.url,
        worldBytes: sw.fileBytes,
        fetchMs: worldStats.worldBootstrapMs,
        parseMs: 0,
        assetsMs,
        texturesMs: 0,
        totalMs: loadMs,
        assetCount: sw.parsed.assets.length,
        loadedAssetCount: sw.assets.size,
        textureCount: sw.textures.size,
        textureUniqueCount,
        materialCount: sw.materials.size,
        instanceCount: sw.instances.length,
        textureStoredBytes,
        textureUniqueStoredBytes,
        textureDedupeSavedBytes: textureStoredBytes - textureUniqueStoredBytes,
        textureRawBytes,
        textureDecodeMs: 0,
        sourceTriangles,
        totalPages,
        totalClusters,
    };

    const swStats = sw.stats();
    const statsWithTextureDecode = {
        ...stats,
        textureDecodeSource: swStats.textureDecodeSource,
        textureWorkerJobs: swStats.textureDecodeWorkerJobs,
        textureMainThreadDecodeMs: swStats.textureMainThreadDecodeMs,
        textureMipCacheCount: swStats.textureMipCacheCount,
        textureMipCacheBytes: swStats.textureMipCacheBytes,
        textureAvifDirectCount: swStats.textureAvifDirectCount,
        textureAvifDirectRequests: swStats.textureAvifDirectRequests,
        textureAvifDirectBytes: swStats.textureAvifDirectBytes,
        textureAvifDirectDecodeMs: swStats.textureAvifDirectDecodeMs,
        textureAvifDirectFailures: swStats.textureAvifDirectFailures,
    };

    return {
        url: sw.url,
        world: sw.parsed,
        manifest: sw.manifest,
        assets: new Map(),
        textures: sw.textures,
        textureBytes: sw.textureBytes,
        textureMipCaches: sw.textureMipCaches,
        materials: sw.materials,
        instances: sw.instances,
        stats: statsWithTextureDecode,
    };
}

function updateHud(force = false): void
{
    const now = performance.now();

    if (!force && now - lastHudAt < 250) return;
    lastHudAt = now;
    const lines: string[] = [];

    lines.push('<span class="title">VirtualMeshWorldDemo · VWP1 多资产 PBR 世界包</span>');

    if (worldState)
    {
        const s = worldState.stats;
        const world = worldState.world;
        const manifest = world.manifest as unknown as {
            worldId: string; title: string; description: string;
        };

        lines.push(`<span class="dim">世界</span> ${manifest.worldId} · ${manifest.title}`);
        lines.push(`<span class="dim">包体</span> ${fmtBytes(s.worldBytes)}（world ${world.assets.length} 资产 / ${world.textures.length} 贴图 / ${world.materials.length} 材质 / ${world.instances.length} 实例）`);
        lines.push(`<span class="dim">加载</span> fetch ${s.fetchMs.toFixed(1)} ms / parse ${s.parseMs.toFixed(1)} ms / assets ${s.assetsMs.toFixed(1)} ms / textures ${s.texturesMs.toFixed(1)} ms / total ${s.totalMs.toFixed(1)} ms`);
        lines.push(`<span class="dim">几何</span> 源三角形 ${s.sourceTriangles.toLocaleString()} · 页 ${s.totalPages} · 簇 ${s.totalClusters.toLocaleString()}`);
        lines.push(`<span class="dim">贴图</span> 存储 ${fmtBytes(s.textureStoredBytes)} → 解码 RGBA8 ${fmtBytes(s.textureRawBytes)}（${(s.textureStoredBytes / Math.max(1, s.textureRawBytes) * 100).toFixed(1)}%，${(s.textureRawBytes / Math.max(1, s.textureStoredBytes)).toFixed(2)}×，解码 ${s.textureDecodeMs.toFixed(2)} ms）`);
        lines.push('<span class="sec">实例渲染（多 runtime 共享同一 View）</span>');
        for (const row of instanceRows)
        {
            lines.push(`  ${row.name} · ${row.assetId} · 源三角 ${row.triangles.toLocaleString()} · 页 ${row.pages} · 簇 ${row.clusters.toLocaleString()} · 几何 ${fmtBytes(row.geometryBytes)}`);
        }
        lines.push('<span class="sec">VTC1 贴图（VWP1 内嵌）</span>');
        for (const t of world.textures)
        {
            const ratio = t.rawBytes > 0 ? (t.length / t.rawBytes * 100).toFixed(1) : '?';

            lines.push(`  ${t.id} · ${t.width}x${t.height} · enc=${t.encoding} sem=${t.semantic} · ${t.length} B / ${t.rawBytes} B = ${ratio}%`);
        }
        if (streamingWorld)
        {
            const ss = streamingWorld.stats();

            lines.push('<span class="sec">VWP1 多资产流式（Range 206 + 共享 Worker + 统一 GPU 4 KB 页池/反馈/ghost 旁路）</span>');
            lines.push(`  Range ${ss.rangeRequests206}×206 / ${ss.rangeRequestsTotal} 次 · ${fmtBytes(ss.rangeBytesFetched)} · 失败 ${ss.rangeRequestsFailed} · 200 整包 ${ss.rangeRequestsFull200}`);
            lines.push(`  资产 ${ss.openedAssetCount}/${ss.assetCount} · 并发峰值 ${ss.peakConcurrentSlices} · 贴图 Range ${ss.textureRangeRequests} 次 / 并发峰值 ${ss.texturePeakConcurrent} / ${ss.textureLoadMs.toFixed(1)} ms · 共享 Worker ${ss.decodePoolMode}/${ss.decodePoolWorkerCount}w 资产 ${ss.decodePoolAssetCount} 任务 ${ss.workerJobs} / 解码 ${ss.workerDecodeMs.toFixed(1)} ms / 主线程解码 ${ss.mainThreadDecodeMs.toFixed(1)} ms`);
            lines.push(`  世界级 planner：调用 ${ss.worldPlanCalls} · span ${ss.worldPlannedSpans}（合并 ${ss.worldMergedSpans} / ${ss.worldMergedSlices} slice · 跨资产 ${ss.worldCrossAssetSpans} span / ${ss.worldCrossAssetSlices} slice / fetch ${ss.worldCrossAssetFetches} 次 ${fmtBytes(ss.worldCrossAssetFetchedBytes)}）· 去重页 ${ss.worldDedupedPages} · 请求页 ${ss.worldRequestedPages}（${STREAMING_WORLD_PLANNER ? 'world.fetchDecodePages' : '?worldPlanner=0 回退 asset.fetchDecodePages'}）`);
            lines.push(`  资产引导合并：${ss.assetBootstrapMergedAssets} 资产 / ${ss.assetBootstrapMergedRangeRequests} 次 Range ${fmtBytes(ss.assetBootstrapMergedBytes)} · 省 ${ss.assetBootstrapMergeSavedRequests} 次请求`);
            if (sharedGpuPool)
            {
                const gp = sharedGpuPool.stats();

                lines.push(`  统一 GPU 4 KB 页池：缓冲 ${fmtBytes(gp.gpuBufferBytes)}（pos ${fmtBytes(gp.gpuBuffers.vertexPosBytes)} / normal ${fmtBytes(gp.gpuBuffers.vertexNormalBytes)} / idx ${fmtBytes(gp.gpuBuffers.indicesBytes)} / payload ${fmtBytes(gp.gpuBuffers.payloadBytes)}）· 已用 ${fmtBytes(gp.usedBytes)} 峰值 ${fmtBytes(gp.peakUsedBytes)} · 页 ${gp.residentPages} · owner ${gp.owners} · 安装 ${gp.installs} · 淘汰 ${gp.evictions} · 块复用失败 ${gp.budgetExhausted} · 解码流共享 ${gp.sharedStreamPages} 页/命中 ${gp.sharedStreamHits}/省 idx+payload ${gp.sharedStreamBlocksSaved} 块 ${fmtBytes(gp.sharedStreamBytesSaved)} + 顶点流 ${gp.sharedStreamVertexBlocksSaved} 块 ${fmtBytes(gp.sharedStreamVertexBytesSaved)}`);
            }
            if (virtualMemoryBridge)
            {
                const vm = virtualMemoryBridge.stats();

                lines.push(`  GPU 虚拟地址/页表（?vm=1 opt-in）：${vm.mode} · 页表缓冲 ${fmtBytes(vm.gpuPageTableBytes)}（表 ${vm.pageTableTables}/${vm.pageTableMaxTables} · 用 ${fmtBytes(vm.pageTableUsedBytes)}）· 映射页 ${vm.mappedPages} · 写入 ${vm.pageTableWrites} 页表页/${fmtBytes(vm.pageTableBytesWritten)} · generation+${vm.generationIncrements} · 反馈触达 ${vm.feedbackTouches} · ghost 旁路 ${vm.ghostBypassedPages}`);
            }
            for (const r of runtimeList)
            {
                const st = r.getStreamingStats();
                const c = st.controller;
                const p = st.pool;

                lines.push(`  ${st.assetUrl.split('#').pop()} · ${st.workerMode}/${st.workerCount}w · ring ${st.feedbackRingSize}/${st.feedbackRingCapacity} · 驻留 ${p?.residentSlots ?? 0}/${p?.capacitySlots ?? 0} 页 · 命中 ${((p?.hitRate ?? 0) * 100).toFixed(1)}% · 淘汰 ${p?.evictions ?? 0} · grounded ${c?.gpuFeedbackFrames ?? 0} · 跳过 ${c?.feedbackSkippedReads ?? 0} · 准入 ${c?.admissionAdmitted ?? 0}/${c?.admissionDeferred ?? 0}（冷却 ${c?.admissionCooldownSkipped ?? 0}，覆盖 ${((c?.lastDemandCoverage ?? 0) * 100).toFixed(1)}%） · ghost 旁路 ${c?.ghostAncestorsSkipped ?? 0} 祖先/${c?.ghostBypassedEdges ?? 0} 边`);
            }
        }
        else if (streamingFallbackReason)
        {
            lines.push(`<span class="bad">流式回退：${streamingFallbackReason} → 整包静态加载</span>`);
        }
    }
    else if (fallbackState)
    {
        lines.push('<span class="bad">回退模式：世界包不可用，已回退单资产静态加载（Lambert 着色）</span>');
        lines.push(`  <span class="dim">原因</span> ${fallbackState.reason}`);
        lines.push(`  <span class="dim">回退资产</span> ${fallbackState.assetUrl}`);
        lines.push(`  <span class="dim">源三角形</span> ${fallbackState.triangles.toLocaleString()} · 页 ${fallbackState.pages}`);
    }
    else
    {
        lines.push('<span class="dim">加载中…</span>');
    }

    lines.push(`<span class="dim">帧</span> rAF ${rafFrames} · 渲染 ${renderedFrames} · 跳过静止帧 ${skippedStaticFrames} · 提交 ${webgpu?.submitCount ?? 0}`);
    const errCount = consoleErrors.length + pageErrors.length + validationErrors.length;

    lines.push(`<span class="${errCount === 0 ? 'ok' : 'bad'}">诊断</span> console error=${consoleErrors.length} · page error=${pageErrors.length} · validation error=${validationErrors.length}`);
    byId('hud').innerHTML = lines.join('\n');
}

function updateDiagnostics(adapterInfo: string, features: string[]): void
{
    const errCount = consoleErrors.length + pageErrors.length + validationErrors.length;
    const lines = [
        `adapter: ${adapterInfo}`,
        `features: ${features.length} 项（texture-compression-bc=${features.includes('texture-compression-bc') ? '有' : '无'}，timestamp-query=${features.includes('timestamp-query') ? '有' : '无'}）`,
        `world: ${worldState ? 'VWP1' : fallbackState ? 'fallback' : 'none'} · runtimes=${runtimeList.length}`,
        `errors: console=${consoleErrors.length} page=${pageErrors.length} validation=${validationErrors.length}`,
    ];

    if (errCount > 0)
    {
        for (const e of [...validationErrors, ...consoleErrors, ...pageErrors].slice(0, 4)) lines.push(`  ${e}`);
    }
    byIdText('diagnostics', lines.join('\n'));
}

async function main(): Promise<void>
{
    if (DISABLE_WEBGPU)
    {
        setStatus('回退：无可用 WebGPU（?no-webgpu=1）');
        showBanner('WebGPU 不可用', '当前页面以 ?no-webgpu=1 模拟无 WebGPU 环境：不创建渲染输出，仅展示回退提示。');
        hideProgress();
        byIdText('hud', '回退：无可用 WebGPU（?no-webgpu=1）');
        byId('controls').style.display = 'none';

        return;
    }
    if (typeof navigator === 'undefined' || !navigator.gpu)
    {
        setStatus('回退：浏览器不支持 WebGPU');
        showBanner('WebGPU 不可用', '当前浏览器/环境不支持 navigator.gpu：无法渲染虚拟几何，仅展示提示。');
        hideProgress();
        byIdText('hud', '回退：浏览器不支持 WebGPU');
        byId('controls').style.display = 'none';

        return;
    }
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });

    if (!adapter)
    {
        setStatus('回退：未获取到 WebGPU 适配器');
        showBanner('WebGPU 适配器不可用', 'requestAdapter() 返回 null：无法创建设备。');
        hideProgress();
        byIdText('hud', '回退：未获取到 WebGPU 适配器');
        byId('controls').style.display = 'none';

        return;
    }
    const features = Array.from(adapter.features ?? []);
    const adapterInfo = (() =>
    {
        const info = (adapter as unknown as { info?: { vendor?: string; architecture?: string; device?: string; description?: string } }).info;

        return info ? `${info.vendor ?? '?'} / ${info.architecture ?? '?'} / ${info.device ?? '?'} / ${info.description ?? ''}` : 'N/A';
    })();
    adapterInfoText = adapterInfo;
    adapterIsFallback = (adapter as unknown as { isFallbackAdapter?: boolean }).isFallbackAdapter === true;
    hasTimestampQuery = features.includes('timestamp-query');
    worldHasBcFeature = features.includes('texture-compression-bc');
    const hasBgraStorage = features.includes('bgra8unorm-storage');

    if (!hasBgraStorage)
    {
        setStatus('回退：适配器不支持 bgra8unorm-storage');
        showBanner('WebGPU 能力不足', '适配器不支持 bgra8unorm-storage（@feng3d/webgpu 画布呈现要求）。');
        hideProgress();
        byIdText('hud', '回退：适配器不支持 bgra8unorm-storage');
        byId('controls').style.display = 'none';

        return;
    }
    const requestFeatures: GPUFeatureName[] = ['bgra8unorm-storage'];

    if (features.includes('timestamp-query')) requestFeatures.push('timestamp-query');
    // 核心冲刺 E2：世界贴图全通道 BC 直传（`?bc=1`）；仅在适配器支持时请求
    if (WORLD_BC_DIRECT && worldHasBcFeature) requestFeatures.push('texture-compression-bc');
    setStatus('初始化 @feng3d/webgpu（独占 device）…');
    webgpu = await new WebGPU().init({ powerPreference: 'high-performance' }, {
        requiredFeatures: requestFeatures,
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

    try
    {
        if (STREAMING_REQUESTED)
        {
            // #1059 Phase C：世界级共享解码池（跨资产/实例）+ 跨 runtime 统一 GPU 4 KB 页池
            sharedDecodePool = createSharedWorkerDecodePool({
                workerCount: STREAMING_WORKERS,
                allowMainThreadFallback: true,
            });
        }
        setStatus('加载 VWP1 世界包（manifest/资产/贴图）…');
        let result: Awaited<ReturnType<typeof loadVirtualWorldWithFallback>>;
        let streamingLoadMs = 0;

        if (STREAMING_REQUESTED)
        {
            const tStream = performance.now();

            setStatus('流式加载 VWP1 世界包（世界绝对偏移 Range 206 + Worker 解码 + 页池）…');
            try
            {
                const opened = await openVwp1StreamingWorld({
                    url: worldUrl,
                    workerCount: STREAMING_WORKERS,
                    sharedWorkerPool: sharedDecodePool ?? undefined,
                    textureConcurrency: STREAMING_TEXTURE_CONCURRENCY,
                    maxRetries: 1,
                    retryDelayMs: 50,
                    maxConcurrentSlices: 4,
                    workerFetch: new URLSearchParams(location.search).get('workerFetch') !== '0',
                    rangeMergeMaxSlices: 8,
                    rangeGapAdaptive: STREAMING_RANGE_GAP_ADAPTIVE,
                    bootstrapMergeMaxBytes: STREAMING_BOOTSTRAP_MERGE ? 64 * 1024 : 0,
                    crossAssetBootstrapBridge: STREAMING_CROSS_ASSET_BOOTSTRAP_BRIDGE,
                    useTextureWorker: WORLD_TEXTURE_DECODE_WORKER,
                    onProgress: (stage) => setStatus(`流式世界包（${stage}）…`),
                });

                if (opened.kind === 'streaming')
                {
                    await opened.world.loadAllTextures();
                    if (opened.world.assets.size > 0 && opened.world.textures.size > 0)
                    {
                        streamingWorld = opened.world;
                        streamingLoadMs = performance.now() - tStream;
                    }
                    else
                    {
                        opened.world.dispose();
                        streamingFallbackReason = '流式世界包未打开任何资产或贴图';
                    }
                }
                else
                {
                    streamingFallbackReason = `Range 不可用（${opened.reason}）`;
                }
            }
            catch (err)
            {
                streamingFallbackReason = `流式加载失败：${err instanceof Error ? err.message : String(err)}`;
            }
        }
        if (streamingWorld)
        {
            result = { kind: 'world', world: makeWorldViewFromStreaming(streamingWorld, streamingLoadMs) };
            if (streamingWorld.assets.size < streamingWorld.parsed.assets.length)
            {
                console.warn('[VirtualMeshWorldDemo] 部分资产流式打开失败（已隔离）：', streamingWorld.assetErrors);
            }
        }
        else
        {
            disposeSharedStreamingResources();
            result = await loadVirtualWorldWithFallback(worldUrl, {
                fallbackAssetUrl: fallbackAssetUrl || undefined,
                useTextureWorker: WORLD_TEXTURE_DECODE_WORKER,
                onProgress: (stage) => setStatus(`加载世界包（${stage}）…`),
            });
        }
        const camObj: Object3D = {
            __type__: 'Object3D',
            name: 'Main Camera',
            position: { x: 0, y: 4, z: 16 },
            components: [{ __type__: 'PerspectiveCamera', fov: 50, near: 0.05, far: 2000, aspect: 1 }],
        };

        cameraObject = camObj;
        const lightObject: Object3D = {
            __type__: 'Object3D',
            name: 'Sun',
            rotation: { x: Math.PI / 2.2, y: 0.4, z: 0 },
            components: [{
                __type__: 'DirectionalLight',
                intensity: 2.4,
                color: { __type__: 'Color3', r: 1, g: 1, b: 1 },
                shadowType: 0,
            }],
        };
        const root: Object3D = {
            __type__: 'Object3D',
            name: 'VirtualMeshWorldDemo',
            components: [{
                __type__: 'Scene',
                background: { __type__: 'Color4', r: VIRTUAL_MESH_BACKGROUND[0], g: VIRTUAL_MESH_BACKGROUND[1], b: VIRTUAL_MESH_BACKGROUND[2], a: 1 },
                ambientColor: { __type__: 'Color4', r: 0.55, g: 0.60, b: 0.68, a: 0.35 },
            }],
            children: [camObj, lightObject],
        };
        const view: View = {
            __type__: 'View',
            canvas,
            root,
            passes: ['VirtualMeshCull', 'main', 'VirtualMeshShade'],
        };

        if (result.kind === 'world')
        {
            const world = result.world;

            worldState = world;
            drawTexturePreviews(world);
            const usedAssets = new Set<string>();
            const worldFetcher = createWorldAssetFetcher(world.world);
            const instanceRowsLocal: typeof instanceRows = [];

            if (streamingWorld)
            {
                // #1059 Phase C：按世界全部资产真实页数据推荐流预算比例，创建跨 runtime 统一 GPU 4 KB 页池
                if (STREAMING_SHARED_GPU && !sharedGpuPool)
                {
                    const extents: Array<{ vertexCount: number; indexWordCount: number; payloadBytes: number }> = [];

                    for (const a of streamingWorld.assets.values())
                    {
                        for (let p = 0; p < a.vgc.header.totalPages; p++)
                        {
                            const l = computePageUnpackLayout(a.vgc.parsed, p);

                            extents.push({
                                vertexCount: l.vertexCount,
                                indexWordCount: l.indexWordCount,
                                payloadBytes: a.vgc.pageEntries[p].decodedByteSize,
                            });
                        }
                    }
                    sharedGpuPool = createSharedGpuPagePool({
                        device: device!,
                        webgpu: webgpu!,
                        memoryBudgetMB: STREAMING_BUDGET_MB,
                        maxPageBytes: 16384,
                        streamShares: recommendSharedGpuStreamShares(extents),
                        dedupeDecodedStreams: STREAMING_DEDUPE_DECODED,
                    });
                    if (STREAMING_VIRTUAL_MEMORY && !virtualMemoryBridge)
                    {
                        // #1059 Phase F-B Phase 2b：opt-in GPU 页表桥（共享页池 → 48-bit VA / 4 级页表 storage buffer）
                        virtualMemoryBridge = createVirtualMemoryPoolBridge({
                            sharedPool: sharedGpuPool,
                            device: device!,
                            webgpu: webgpu!,
                            maxTables: 64,
                            maxPhysicalPages: 4096,
                        });
                    }
                }
                // #1059 Phase B：每个实例复用流式资产（VWP1 内嵌 VGC1 经世界绝对偏移 Range 打开）装配流式运行时
                const usedStreamingAssets = new Set<string>();

                for (let i = 0; i < world.instances.length; i++)
                {
                    const inst = world.instances[i];
                    const assetUrl = buildWorldAssetUrl(worldUrl, inst.assetId);
                    let asset = streamingWorld.getAsset(inst.assetId);
                    let assetWorld: Vwp1StreamingWorld = streamingWorld;

                    if (!asset)
                    {
                        // 单资产打开失败已隔离：跳过该实例，其余资产继续渲染（不拖垮全场景）
                        console.warn('[VirtualMeshWorldDemo] 流式资产打开失败，跳过实例：', inst.assetId, streamingWorld.assetErrors.get(inst.assetId));
                        instanceRowsLocal.push({
                            name: inst.name,
                            assetId: inst.assetId,
                            triangles: 0,
                            pages: 0,
                            clusters: 0,
                            geometryBytes: 0,
                        });
                        continue;
                    }

                    if (usedStreamingAssets.has(inst.assetId) && !STREAMING_SHARE_INSTANCES)
                    {
                        // 同资产多实例（兼容回退）：独立打开一份流式资产副本（独立 Worker/缓存/控制器，避免 dispose 互相影响）
                        const dup = await openVwp1StreamingWorld({
                            url: worldUrl,
                            assetIds: [inst.assetId],
                            workerCount: STREAMING_WORKERS,
                            sharedWorkerPool: sharedDecodePool ?? undefined,
                            textureConcurrency: STREAMING_TEXTURE_CONCURRENCY,
                            maxRetries: 1,
                            retryDelayMs: 50,
                            maxConcurrentSlices: 4,
                            workerFetch: new URLSearchParams(location.search).get('workerFetch') !== '0',
                            rangeMergeMaxSlices: 8,
                            rangeGapAdaptive: STREAMING_RANGE_GAP_ADAPTIVE,
                            bootstrapMergeMaxBytes: STREAMING_BOOTSTRAP_MERGE ? 64 * 1024 : 0,
                            crossAssetBootstrapBridge: STREAMING_CROSS_ASSET_BOOTSTRAP_BRIDGE,
                            useTextureWorker: WORLD_TEXTURE_DECODE_WORKER,
                        });

                        if (dup.kind !== 'streaming') throw new Error(`流式重复实例资产 ${inst.assetId} 打开失败`);
                        extraStreamingWorlds.push(dup.world);
                        const dupAsset = dup.world.getAsset(inst.assetId);

                        if (!dupAsset) throw new Error(`流式重复实例资产 ${inst.assetId} 缺少`);
                        asset = dupAsset;
                        assetWorld = dup.world;
                    }
                    usedStreamingAssets.add(inst.assetId);
                    const scale = (inst.scale[0] + inst.scale[1] + inst.scale[2]) / 3;
                    const pageScheduler = ensureWorldPageScheduler(assetWorld);
                    const pageFetcher = pageScheduler ? pageScheduler.forAsset(inst.assetId).fetchDecodePages : undefined;
                    const scene = createVirtualMeshScene({
                        assetUrl,
                        ...WORLD_SCENE_OPTIONS,
                    });
                    const streamingOptions: VirtualMeshStreamingOptions = {
                        memoryBudgetMB: STREAMING_BUDGET_MB,
                        workerCount: STREAMING_WORKERS,
                        sharedGpuPool: sharedGpuPool ?? undefined,
                        sharedGpuOwnerId: `${inst.assetId}#${i}`,
                        feedbackRingSize: STREAMING_RING_SIZE,
                        feedbackIntervalFrames: STREAMING_FEEDBACK_INTERVAL,
                        admissionControl: STREAMING_ADMISSION
                            ? { enabled: true, evictionCooldownFrames: STREAMING_ADMISSION_COOLDOWN, protectDemand: true, prioritize: 'cluster-count' }
                            : undefined,
                        feedbackThrottle: STREAMING_ADAPTIVE
                            ? {
                                mode: 'adaptive',
                                minIntervalFrames: STREAMING_FEEDBACK_INTERVAL,
                                maxIntervalFrames: Math.max(STREAMING_FEEDBACK_INTERVAL, 8),
                                targetReadMs: 12,
                            }
                            : undefined,
                        ghostAncestorBypass: true,
                        instanceTransform: {
                            translation: [inst.translation[0], inst.translation[1], inst.translation[2]],
                            scale,
                        },
                        maxConcurrentSlices: 4,
                        feedbackMode: 'gpu',
                        fallbackToStatic: false,
                        // #1059 Phase E：同资产多实例共享流式资产（Range/解码去重）时由世界统一释放；回退路径保持每 runtime 自释放
                        disposeAssetOnDispose: !STREAMING_SHARE_INSTANCES,
                        // #1059 Phase E2：控制器页面取回走世界级调度器 → world.fetchDecodePages / planWorldSliceSpans
                        fetchDecodePages: pageFetcher,
                        // #1059 Phase F-B Phase 2b：显式 opt-in 虚拟地址/页表桥接（?vm=1；默认 undefined 路径不变）
                        virtualMemory: STREAMING_VIRTUAL_MEMORY ? (virtualMemoryBridge ?? undefined) : undefined,
                        // #1059：同资产不同变换实例共享 vertexPos/vertexNormal/indices/payload GPU 块与上传（实例变换由着色器施加）
                        sharedGpuDecodedShareKey: STREAMING_DEDUPE_DECODED ? inst.assetId : undefined,
                    };
                    const pbrMaterial = await buildInstancePbrMaterial(world, inst.materialId);
                    const runtime = await createVirtualMeshRuntime({
                        webgpu,
                        view,
                        data: scene,
                        streaming: streamingOptions,
                        streamingAsset: asset,
                        pbrMaterial,
                        lighting: {
                            lightDirection: [0, 1, 0],
                            lightColor: [1, 1, 1],
                            lightIntensity: 2.4,
                            ambientSkyColor: [0.55, 0.60, 0.68],
                            ambientSkyIntensity: 0.8,
                            ambientGroundColor: [0.12, 0.13, 0.15],
                            ambientGroundIntensity: 0.4,
                            exposure: 1.0,
                            toneMap: 'aces',
                        },
                        shadeOverlay: runtimeList.length > 0,
                        buildBaseline: false,
                        onProgress: (stage) => setStatus(`流式实例 ${inst.name}（${stage}）…`),
                    });

                    runtimeList.push(runtime);
                    sceneList.push(scene);
                    runtimeOwnerInfo.push({ ownerId: `${inst.assetId}#${i}`, assetId: inst.assetId, instanceIndex: i });
                    const st = runtime.getStreamingStats();
                    const ls = runtime.loadStats;

                    instanceRowsLocal.push({
                        name: inst.name,
                        assetId: inst.assetId,
                        triangles: ls.sourceTriangles,
                        pages: ls.totalPages,
                        clusters: ls.totalClusters,
                        geometryBytes: (st.memory?.sharedGpuArena
                            ? (st.memory.sharedGpuOwnerUsedBytes ?? 0)
                            : (st.memory?.payloadArenaBytes ?? 0) + (st.memory?.renderArenaBytes ?? 0))
                            + (st.memory?.clusterMetadataBytes ?? 0),
                    });
                }
                instanceRows = instanceRowsLocal;
                setStatus(streamingWorld.assetErrors.size > 0
                    ? `就绪（VWP1 流式世界包：${streamingWorld.assets.size}/${streamingWorld.parsed.assets.length} 资产，已隔离 ${streamingWorld.assetErrors.size} 个失败资产）`
                    : `就绪（VWP1 流式世界包：${streamingWorld.assets.size} 资产 / ${streamingWorld.textures.size} 贴图 / ${world.instances.length} 实例，Range + Worker + 流式页池）`);
            }
            else
            {
                for (let i = 0; i < world.instances.length; i++)
                {
                    const inst = world.instances[i];
                    const assetUrl = buildWorldAssetUrl(worldUrl, inst.assetId);
                    let loaded = world.assets.get(inst.assetId)?.loaded;

                    if (!loaded) throw new Error(`世界包缺少已加载资产 ${inst.assetId}`);

                    if (usedAssets.has(inst.assetId))
                    {
                        // 同一资产多实例：重新加载一份独立副本，避免变换互相覆盖
                        loaded = await loadVirtualMeshAsset(assetUrl, undefined, worldFetcher);
                    }
                    usedAssets.add(inst.assetId);
                    const scale = (inst.scale[0] + inst.scale[1] + inst.scale[2]) / 3;

                    transformLoadedVirtualMeshAsset(loaded, {
                        translation: [inst.translation[0], inst.translation[1], inst.translation[2]],
                        scale,
                    });
                    const pbrMaterial = await buildInstancePbrMaterial(world, inst.materialId);
                    const scene = createVirtualMeshScene({
                        assetUrl,
                        ...WORLD_SCENE_OPTIONS,
                    });
                    const runtime = await createVirtualMeshRuntime({
                        webgpu,
                        view,
                        data: scene,
                        preloaded: {
                            parsed: loaded.parsed,
                            geometry: loaded.geometry,
                            baseline: loaded.baseline,
                            stats: loaded.stats,
                        },
                        pbrMaterial,
                        lighting: {
                            lightDirection: [0, 1, 0],
                            lightColor: [1, 1, 1],
                            lightIntensity: 2.4,
                            ambientSkyColor: [0.55, 0.60, 0.68],
                            ambientSkyIntensity: 0.8,
                            ambientGroundColor: [0.12, 0.13, 0.15],
                            ambientGroundIntensity: 0.4,
                            exposure: 1.0,
                            toneMap: 'aces',
                        },
                        shadeOverlay: runtimeList.length > 0,
                        buildBaseline: false,
                        onProgress: (stage) => setStatus(`加载实例 ${inst.name}（${stage}）…`),
                    });

                    runtimeList.push(runtime);
                    sceneList.push(scene);
                    const ls = runtime.loadStats;
                    const geometryBytes = loaded.geometry.vertexPos.byteLength + loaded.geometry.vertexNormal.byteLength
                        + loaded.geometry.indices.byteLength + loaded.geometry.clusterU32.byteLength;

                    instanceRowsLocal.push({
                        name: inst.name,
                        assetId: inst.assetId,
                        triangles: ls.sourceTriangles,
                        pages: ls.totalPages,
                        clusters: ls.totalClusters,
                        geometryBytes,
                    });
                }
                instanceRows = instanceRowsLocal;
                setStatus(streamingFallbackReason
                    ? `就绪（流式回退：${streamingFallbackReason} → 整包静态 VWP1 世界包）`
                    : `就绪（VWP1 世界包：${world.assets.size} 资产 / ${world.textures.size} 贴图 / ${world.instances.length} 实例，PBR 渲染）`);
            }
        }
        else
        {
            fallbackState = {
                reason: result.reason,
                assetUrl: result.assetUrl,
                triangles: result.loaded.stats.sourceTriangles,
                pages: result.loaded.stats.totalPages,
            };
            const scene = createVirtualMeshScene({
                assetUrl: result.assetUrl,
                errorThresholdPx: 1.5,
                occlusionCulling: false,
                visibilityBuffer: false,
            });
            const runtime = await createVirtualMeshRuntime({
                webgpu,
                view,
                data: scene,
                preloaded: {
                    parsed: result.loaded.parsed,
                    geometry: result.loaded.geometry,
                    baseline: result.loaded.baseline,
                    stats: result.loaded.stats,
                },
                buildBaseline: false,
            });

            runtimeList.push(runtime);
            sceneList.push(scene);
            setViewPreset('close');
            showBanner('世界包不可用，已回退单资产静态加载', result.reason);
            setStatus(`就绪（回退单资产：${result.assetUrl}）`);
        }

        viewLogic = logic(view);
        cameraData = camObj.components![0] as unknown as Camera;
        if (!fallbackState) setViewPreset('default');
        applyCamera();
        updateHud(true);
        updateDiagnostics(adapterInfo, features);
        hideProgress();
        ready = true;

        ticker.onframe(() =>
        {
            rafFrames++;
            if (autoRotate)
            {
                orbit.theta += 0.008;
                applyCamera();
            }
            if (!webgpu || !viewLogic) return;
            const before = webgpu.submitCount;

            webgpu.submit(viewLogic.submit);
            if (webgpu.submitCount > before) renderedFrames++;
            else skippedStaticFrames++;
            if (rafFrames % 10 === 0) updateHud();
            if (webgpu.submitCount !== submitCountAtLastHud)
            {
                submitCountAtLastHud = webgpu.submitCount;
                updateDiagnostics(adapterInfo, features);
            }
        });

        ticker.onframe(() => { /* 保持 ticker 回调存在，确保 requestAnimationFrame 循环启动 */ });
    }
    catch (err)
    {
        const msg = err instanceof Error ? err.message : String(err);

        console.warn('[VirtualMeshWorldDemo] 初始化失败：', err);
        setStatus(`回退：初始化失败（${msg.slice(0, 80)}）`);
        showBanner('初始化失败', msg);
        hideProgress();
        updateDiagnostics(adapterInfo, features);
    }
}

// 交互：指针拖拽旋转 + 滚轮缩放
canvas.addEventListener('contextmenu', (ev) => ev.preventDefault());
canvas.addEventListener('pointerdown', (ev) =>
{
    canvas.classList.add('dragging');
    canvas.setPointerCapture(ev.pointerId);
    let lastX = ev.clientX;
    let lastY = ev.clientY;

    const move = (me: PointerEvent): void =>
    {
        orbit.theta -= (me.clientX - lastX) * 0.006;
        orbit.phi = Math.max(0.15, Math.min(Math.PI - 0.15, orbit.phi - (me.clientY - lastY) * 0.006));
        lastX = me.clientX;
        lastY = me.clientY;
        applyCamera();
    };
    const up = (): void =>
    {
        canvas.classList.remove('dragging');
        canvas.removeEventListener('pointermove', move);
        canvas.removeEventListener('pointerup', up);
    };

    canvas.addEventListener('pointermove', move);
    canvas.addEventListener('pointerup', up);
});
canvas.addEventListener('wheel', (ev) =>
{
    ev.preventDefault();
    orbit.radius = Math.max(2, Math.min(80, orbit.radius * Math.exp(ev.deltaY * 0.0012)));
    applyCamera();
}, { passive: false });
document.querySelectorAll<HTMLButtonElement>('#controls button[data-view]').forEach((btn) =>
{
    btn.addEventListener('click', () => setViewPreset(btn.dataset.view ?? 'default'));
});
byId<HTMLInputElement>('auto-rotate').addEventListener('change', (ev) =>
{
    autoRotate = (ev.target as HTMLInputElement).checked;
});

const api = {
    isReady: () => ready,
    isFallback: () => fallbackState !== null,
    getInfo: () => ({
        assetUrl: fallbackState ? fallbackState.assetUrl : worldUrl,
        worldUrl,
        fallbackAssetUrl,
        adapterInfo: adapterInfoText,
        isFallbackAdapter: adapterIsFallback,
        hasTimestampQuery,
        hasBcFeature: worldHasBcFeature,
        canvas: { width: canvas.width, height: canvas.height, clientWidth: canvas.clientWidth, clientHeight: canvas.clientHeight, dpr: devicePixelRatio },
    }),
    getTextureGpuStats: () => (worldTextureGpuStats ? { ...worldTextureGpuStats, buildMs: worldTextureBuildMs } : null),
    getDiagnostics: () => ({ consoleErrors: [...consoleErrors], pageErrors: [...pageErrors], validationErrors: [...validationErrors] }),
    getCameraState: () =>
    {
        let viewProjection: number[] | null = null;

        try
        {
            const cl = cameraData ? logic(cameraData) as unknown as { viewProjection?: { elements: ArrayLike<number> } } : null;

            if (cl?.viewProjection) viewProjection = Array.from(cl.viewProjection.elements);
        }
        catch
        { /* 相机未就绪时退回 orbit */ }
        const pos = cameraObject ? (cameraObject as unknown as { position?: { x: number; y: number; z: number } }).position : null;

        return {
            orbit: { theta: orbit.theta, phi: orbit.phi, radius: orbit.radius, target: [...orbit.target] },
            position: pos ? [pos.x, pos.y, pos.z] : null,
            viewProjection,
        };
    },
    waitIdle: async () =>
    {
        await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        if (device) await device.queue.onSubmittedWorkDone();
    },
    getSnapshot: () => ({
        ready,
        adapterInfo: adapterInfoText,
        isFallbackAdapter: adapterIsFallback,
        fallback: fallbackState,
        world: worldState ? {
            worldId: (worldState.manifest as unknown as { worldId: string }).worldId,
            title: (worldState.manifest as unknown as { title: string }).title,
            stats: worldState.stats,
            assets: worldState.world.assets.map((a) => ({ id: a.id, length: a.length, sliceCount: a.sliceCount, totalPages: a.totalPages, sourceTriangles: a.sourceTriangles })),
            textures: worldState.world.textures.map((t) => ({ id: t.id, length: t.length, rawBytes: t.rawBytes, encoding: t.encoding, semantic: t.semantic, width: t.width, height: t.height })),
            materials: worldState.world.materials.map((m) => ({ id: m.id, baseColorTexture: m.baseColorTexture, normalTexture: m.normalTexture, ormTexture: m.ormTexture, emissiveTexture: m.emissiveTexture })),
            instances: worldState.world.instances,
        } : null,
        instances: instanceRows,
        // 实际应用到每个 runtime 场景的开关（不是仅回显 URL 常量；#1061 Phase B 流式修复）
        requested: { shadows: SHADOWS_ENABLED, triangleCulling: TRIANGLE_CULLING_ENABLED, postProcess: true },
        shadows: sceneList.length > 0 ? sceneList.every((s) => s.shadows === true) : SHADOWS_ENABLED,
        triangleCulling: sceneList.length > 0 ? sceneList.every((s) => s.triangleCulling === true) : TRIANGLE_CULLING_ENABLED,
        scenes: sceneList.map((s) => ({
            assetUrl: s.assetUrl,
            shadows: s.shadows === true,
            postProcess: s.postProcess !== false,
            triangleCulling: s.triangleCulling === true,
        })),
        runtimes: runtimeList.length,
        textureGpu: worldTextureGpuStats ? { ...worldTextureGpuStats, buildMs: worldTextureBuildMs } : null,
        renderedFrames,
        skippedStaticFrames,
        rafFrames,
        submitCount: webgpu?.submitCount ?? 0,
        orbit: { target: [...orbit.target], theta: orbit.theta, phi: orbit.phi, radius: orbit.radius },
        diagnostics: { consoleErrors: [...consoleErrors], pageErrors: [...pageErrors], validationErrors: [...validationErrors] },
    }),
    setView: (name: string) => setViewPreset(name),
    setAutoRotate: (on: boolean) =>
    {
        autoRotate = on;
        byId<HTMLInputElement>('auto-rotate').checked = on;
    },
    setHudVisible,
    requestRender,
    /** 回读每个 runtime 的 GPU 统计（阴影/逐三角形剔除/PBR 实际生效证据；流式与静态通用） */
    getRuntimeStates: async () =>
    {
        const out = [];

        for (let i = 0; i < runtimeList.length; i++)
        {
            const runtime = runtimeList[i];
            const scene = sceneList[i] ?? runtime.scene;
            const gpu = await runtime.readGpuStats();

            out.push({
                index: i,
                streaming: runtime.streaming !== null,
                scene: {
                    shadows: scene.shadows === true,
                    postProcess: scene.postProcess !== false,
                    triangleCulling: scene.triangleCulling === true,
                },
                shadow: gpu.shadow,
                triCull: gpu.triCull,
                material: gpu.material,
                bucketCounts: gpu.bucketCounts,
                visibleTriangles: gpu.visibleTriangles,
            });
        }

        return out;
    },
    getStreamingSnapshot: () =>
    {
        const world = streamingWorld;

        return {
            requested: STREAMING_REQUESTED,
            active: !!world,
            fallbackReason: streamingFallbackReason,
            world: world ? {
                stats: world.stats(),
                rangePlan: world.rangePlan(),
                rangeLog: world.rangeLog().slice(-500),
                assetErrors: Array.from(world.assetErrors.entries()),
            } : null,
            // #1059 Phase E 口径：world.stats() 仅汇总主 streamingWorld；同资产多实例回退（?shareAssets=0）时
            // 额外打开的 extraStreamingWorlds 单独列出，供验收脚本与浏览器 network 计数对账。
            worldStatsScope: 'primaryStreamingWorldOnly',
            worldPlanner: STREAMING_WORLD_PLANNER,
            worldPlanBatchMs: STREAMING_WORLD_PLAN_BATCH_MS,
            worldPageScheduler: world ? (worldPageSchedulers.get(world)?.stats() ?? null) : null,
            extraWorlds: extraStreamingWorlds.map((w) => ({
                stats: w.stats(),
                rangeLog: w.rangeLog().slice(-200),
                pageScheduler: worldPageSchedulers.get(w)?.stats() ?? null,
            })),
            sharedGpuPool: sharedGpuPool?.stats() ?? null,
            sharedDecodePool: sharedDecodePool?.stats() ?? null,
            virtualMemoryRequested: STREAMING_VIRTUAL_MEMORY,
            virtualMemory: virtualMemoryBridge?.stats() ?? null,
            runtimes: runtimeList.map((r) =>
            {
                const s = r.getStreamingStats();

                return {
                    active: s.active,
                    assetUrl: s.assetUrl,
                    assetKind: s.assetKind,
                    budgetMB: s.budgetMB,
                    totalPages: s.totalPages,
                    workerMode: s.workerMode,
                    workerCount: s.workerCount,
                    bootstrapMs: s.bootstrapMs,
                    bootstrapBytes: s.bootstrapBytes,
                    rangeRequestsTotal: s.rangeRequestsTotal,
                    rangeBytesFetched: s.rangeBytesFetched,
                    decodedPagesTotal: s.decodedPagesTotal,
                    feedbackRingSize: s.feedbackRingSize,
                    feedbackRingCapacity: s.feedbackRingCapacity,
                    feedbackRingAdaptive: s.feedbackRingAdaptive,
                    sharedGpuOwnerId: s.sharedGpuOwnerId,
                    feedbackReadbackMs: s.feedbackReadbackMs,
                    feedbackReadbackCount: s.feedbackReadbackCount,
                    firstFeedbackMs: s.firstFeedbackMs,
                    firstPageInstallMs: s.firstPageInstallMs,
                    firstConvergedMs: s.firstConvergedMs,
                    pool: s.pool,
                    controller: s.controller,
                    pageFetcher: s.pageFetcher ?? 'asset',
                    memory: s.memory,
                    integrity: s.integrity,
                    worker: s.asset?.worker ?? null,
                    range: s.asset?.range ?? null,
                    fallback: s.fallback,
                };
            }),
        };
    },
    getSharedGpuPoolStats: () => sharedGpuPool?.stats() ?? null,
    getLastDisposedSharedGpuPoolStats: () => lastDisposedSharedGpuPoolStats,
    // #1059 Phase F-B Phase 2b：opt-in GPU 虚拟地址/页表桥接验收 API（?vm=1）
    getVirtualMemoryStats: () => virtualMemoryBridge?.stats() ?? null,
    getLastDisposedVirtualMemoryStats: () => lastDisposedVirtualMemoryStats,
    getVirtualMemoryMapping: (ownerId: string, pageId: number) => virtualMemoryBridge?.getMapping(ownerId, pageId) ?? null,
    listVirtualMemoryMappings: () => virtualMemoryBridge?.listMappings() ?? [],
    reconcileVirtualMemory: () => virtualMemoryBridge?.reconcile() ?? { added: 0, removed: 0, mismatches: 0, poolResident: 0, bridgeMapped: 0 },
    verifyVirtualMemoryCpu: () =>
    {
        if (!virtualMemoryBridge) return { ok: false, reason: 'virtual-memory-disabled' };
        const cpu = virtualMemoryBridge.verifyCpuLookup();
        const stats = virtualMemoryBridge.stats();

        return { ok: cpu.mismatches === 0 && stats.errors === 0 && stats.feedbackResidentUnmapped === 0, cpu, stats };
    },
    verifyVirtualMemoryLookup: async (options?: { benchQueries?: number; repeats?: number }) =>
    {
        if (!virtualMemoryBridge) return { ok: false, reason: 'virtual-memory-disabled' };

        return virtualMemoryBridge.verifyGpuLookup(options);
    },
    getSharedDecodePoolStats: () => sharedDecodePool?.stats() ?? null,
    getSharedGpuPageLayout: (ownerId: string, pageId: number) => sharedGpuPool?.getLayout(ownerId, pageId) ?? null,
    getDeviceBufferStats: () =>
    {
        return device ? getGPUDeviceStats(device) : null;
    },
    /**
     * 真实 GPU 内容校验：回读共享 4 KB 页池中指定 owner 的根页块，与离线解码 + 解包后的
     * 期望字节逐字节对比（vertexPos/vertexNormal/indices/payload）；#1059 跨变换实例共享后
     * 顶点流保存资产局部坐标（实例平移+均匀缩放由着色器 `instanceTransform` 施加），
     * 因此同资产不同变换实例的期望字节完全一致，可逐字节校验共享块的复用正确性。
     */
    verifySharedGpuPageContent: async (ownerId: string, pageId = 0) =>
    {
        if (!sharedGpuPool) return { ok: false, reason: 'shared-gpu-pool-disabled' };
        const layout = sharedGpuPool.getLayout(ownerId, pageId);

        if (!layout) return { ok: false, reason: 'page-not-resident', layout: null };
        const info = runtimeOwnerInfo.find((r) => r.ownerId === ownerId);

        if (!info) return { ok: false, reason: 'owner-not-found', layout };
        const allWorlds = [streamingWorld, ...extraStreamingWorlds].filter((w): w is Vwp1StreamingWorld => !!w);
        let asset = null as null | { vgc: any; rootDataBytes: Uint8Array };

        for (const w of allWorlds)
        {
            const a = w.getAsset(info.assetId);

            if (a)
            {
                asset = a;
                break;
            }
        }
        if (!asset) return { ok: false, reason: 'asset-not-found', layout };
        if (pageId >= asset.vgc.header.rootPageCount) return { ok: false, reason: 'only-root-page-supported', layout };
        const payload = decodeVgcRootPage(asset.vgc, asset.rootDataBytes, pageId);
        const unpacked = unpackPagePayload(asset.vgc.parsed, pageId, payload);
        const inst = worldState?.instances?.[info.instanceIndex];
        let scale = 1;
        let tx = 0;
        let ty = 0;
        let tz = 0;

        if (inst)
        {
            scale = (inst.scale[0] + inst.scale[1] + inst.scale[2]) / 3;
            tx = inst.translation[0];
            ty = inst.translation[1];
            tz = inst.translation[2];
        }
        const vp = unpacked.vertexPos;
        const expected = {
            vertexPos: new Uint8Array(vp.buffer, 0, Math.min(vp.byteLength, layout.vertexCount * 16)),
            vertexNormal: new Uint8Array(unpacked.vertexNormal.buffer, 0, Math.min(unpacked.vertexNormal.byteLength, layout.vertexCount * 4)),
            indices: new Uint8Array(unpacked.indices.buffer, 0, Math.min(unpacked.indices.byteLength, layout.indexWordCount * 4)),
            payload,
        };
        const diffs: Record<string, { mismatches: number; length: number }> = {};
        const readAndCompare = async (stream: 'vertexPos' | 'vertexNormal' | 'indices' | 'payload', byteOffset: number, exp: Uint8Array) =>
        {
            const got = await sharedGpuPool!.readStreamBytes(stream, byteOffset, exp.byteLength);
            let mismatches = 0;

            for (let i = 0; i < exp.byteLength; i++) if (got[i] !== exp[i]) mismatches++;
            diffs[stream] = { mismatches, length: exp.byteLength };
        };

        await readAndCompare('vertexPos', layout.vertexPosByteOffset, expected.vertexPos);
        await readAndCompare('vertexNormal', layout.vertexNormalByteOffset, expected.vertexNormal);
        if (layout.indexBlockCount > 0) await readAndCompare('indices', layout.indicesByteOffset, expected.indices);
        if (layout.payloadBlockCount > 0) await readAndCompare('payload', layout.payloadByteOffset, expected.payload);
        const ok = Object.values(diffs).every((d) => d.mismatches === 0);

        return {
            ok,
            layout,
            pageId,
            ownerId,
            vertexCount: unpacked.vertexCount,
            indexWordCount: unpacked.indexWordCount,
            payloadBytes: payload.byteLength,
            instanceTransform: { translation: [tx, ty, tz], scale },
            storedAssetLocal: true,
            diffs,
        };
    },
    readSharedGpuStream: async (stream: 'vertexPos' | 'vertexNormal' | 'indices' | 'payload', byteOffset: number, byteLength: number): Promise<Uint8Array> =>
    {
        if (!sharedGpuPool) throw new Error('共享 GPU 页池未启用');
        const bytes = await sharedGpuPool.readStreamBytes(stream, byteOffset, byteLength);

        return bytes;
    },
    dispose: () =>
    {
        for (const runtime of runtimeList) runtime.dispose();
        runtimeList = [];
        sceneList = [];
        for (const scheduler of worldPageSchedulers.values()) scheduler.dispose();
        worldPageSchedulers.clear();
        streamingWorld?.dispose();
        streamingWorld = null;
        for (const w of extraStreamingWorlds) w.dispose();
        extraStreamingWorlds.length = 0;
        runtimeOwnerInfo.length = 0;
        disposeSharedStreamingResources();
    },
    waitStreamingConverged: async (options?: { maxIterations?: number; timeoutMs?: number; pollIntervalMs?: number }): Promise<boolean[]> =>
    {
        // #1059 Phase E2：并发驱动全部 runtime 收敛（同一批请求进入世界级调度器，产生真实去重/跨资产合并）
        const results = await Promise.all(runtimeList.map(async (runtime) =>
        {
            if (!runtime.streaming) return false;
            let ok = false;

            for (let round = 0; round < 12 && !ok; round++)
            {
                requestRender();
                await new Promise<void>((resolve) => setTimeout(resolve, 40));
                ok = await runtime.streaming.waitForConverged({
                    maxIterations: options?.maxIterations ?? 12,
                    timeoutMs: options?.timeoutMs ?? 2500,
                    pollIntervalMs: options?.pollIntervalMs ?? 20,
                });
            }

            return ok || (runtime.streaming.stats().controller?.converged ?? false);
        }));

        updateHud(true);

        return results;
    },
};

(window as unknown as { __vmWorld: typeof api }).__vmWorld = api;

setHudVisible(hudVisible);
setViewPreset('default');
main().catch((err) =>
{
    console.warn('[VirtualMeshWorldDemo] 顶层异常：', err);
    showBanner('初始化异常', String(err));
    hideProgress();
});
