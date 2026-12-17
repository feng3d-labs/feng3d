/**
 * 虚拟几何流式加载示例（M2 #1059 Phase A 最小闭环）。
 *
 * - URL 参数：`?asset=`（默认 `../../virtual-mesh/citadel_128.vgc`——相对示例页路径：dev 下解析为
 *   `/virtual-mesh/citadel_128.vgc`，PR 预览/Pages 子路径下解析为 `<base>/virtual-mesh/citadel_128.vgc`，
 *   避免绝对根路径在子路径部署 404；dev/preview 中间件按需由
 *   `citadel_128.vgm` 生成 VGC1 分片并支持 HTTP Range 206）、`?streaming=1|0`（流式 ↔ 整包静态加载对照）、
 *   `?budget=4`（页池显存预算 MB）、`?workers=`（Worker 数，0=主线程降级）、`?range=header|query`
 *   （Range 头或确定性 `?r=start-end`）、`?feedback=gpu|cpu`（GPU feedback ring ↔ CPU 参考兜底）、
 *   `?feedbackInterval=`、`?threshold=`、`?view=default|near|mid|far`、`?no-webgpu=1`。
 * - 流式链路：Range 引导前缀 → VGC1 索引/RootData → 根页常驻 → 每帧 cull 选中簇反馈 ring（GPU
 *   feedback compute pass）→ 异步回读 → LRU 页池驻留/淘汰 → 缺页按 slice Range 拉取 → Worker 解码
 *   （主线程零解码阻塞）→ 解包上传 GPU arena → 重新提交直到收敛；流式不可用/失败回退整包静态加载。
 * - HUD：Range 请求/字节、Worker 解码耗时、页池命中率/占用/淘汰、feedback 回读、加载/收敛时延、
 *   主线程 rAF 帧时与提交耗时、GPU 统计；`window.__vmStream` 调试 API 供自动化验收脚本驱动。
 */
import { WebGPU } from '@feng3d/webgpu';
import {
    createVirtualMeshRuntime,
    createVirtualMeshScene,
    VIRTUAL_MESH_BACKGROUND,
    type RangeRequestLogEntry,
    type VirtualMeshCpuVerification,
    type VirtualMeshDebugMode,
    type VirtualMeshGpuStats,
    type VirtualMeshLoadStats,
    type VirtualMeshMemoryStats,
    type VirtualMeshRuntime,
    type VirtualMeshScene,
    type VirtualMeshStreamingOptions,
    type VirtualMeshStreamingStats,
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

    if (!el) throw new Error(`缺少元素 #${id}`);

    return el as T;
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

const params = new URLSearchParams(location.search);
const assetUrl = params.get('asset') ?? '../../virtual-mesh/citadel_128.vgc';
const streamingEnabled = params.get('streaming') !== '0';
const budgetMB = Number(params.get('budget') ?? '8');
const workersParam = params.get('workers');
const rangeMode = params.get('range') === 'query' ? 'query' : 'header';
const feedbackMode = params.get('feedback') === 'cpu' ? 'cpu' : 'gpu';
const feedbackIntervalFrames = Number(params.get('feedbackInterval') ?? '2');
const feedbackThrottleAdaptive = params.get('feedbackThrottle') === 'adaptive' || params.get('throttle') === 'adaptive';
const ghostBypassEnabled = params.get('ghost') !== '0';
const feedbackRingSizeParam = params.get('ringSize') ? Math.max(16, Math.floor(Number(params.get('ringSize')) || 0)) : undefined;
// #1059 Phase C：中低预算（16–48 MB，含 32 MB 压力档）默认启用准入/背压/可见集保护；
// 更小预算（<16 MB，Phase A 2MB/6MB 极小预算 demo 口径）保持关闭兼容；?admission=1 强制开、=0 关闭
const admissionParam = params.get('admission');
const admissionEnabled = admissionParam === '1' || (admissionParam !== '0' && budgetMB >= 16 && budgetMB <= 48);
const admissionCooldownFrames = Math.max(0, Number(params.get('admissionCooldown') ?? '30') || 30);
const admissionMaxRequests = params.get('admissionMaxRequests') ? Math.max(1, Math.floor(Number(params.get('admissionMaxRequests')) || 0)) : undefined;
// #1059 Phase D：预算感知 LOD / 阈值降级默认在紧预算（≤48 MB 且准入开启）启用；?budgetLod=1 强制开、=0 关闭
const budgetLodParam = params.get('budgetLod');
const budgetLodEnabled = budgetLodParam === '1' || (budgetLodParam !== '0' && admissionEnabled && budgetMB <= 48);
const budgetLodMaxScale = params.get('budgetLodMaxScale') ? Math.max(1, Number(params.get('budgetLodMaxScale')) || 16) : undefined;
// #1059 Phase D：Worker 内 fetch / 多段合并 Range（默认开；?workerFetch=0 或 ?merge=0 回退主线程/单 slice）
const workerFetchEnabled = params.get('workerFetch') !== '0';
const rangeMergeEnabled = params.get('merge') !== '0';
const rangeMergeMaxSlices = params.get('mergeMaxSlices') ? Math.max(1, Math.floor(Number(params.get('mergeMaxSlices')) || 8)) : undefined;
const rangeMergeGapBytes = params.get('mergeGapBytes') !== null ? Math.max(0, Math.floor(Number(params.get('mergeGapBytes')) || 0)) : undefined;
const initialThreshold = Number(params.get('threshold') ?? '1.0');
const simulateNoWebGpu = params.get('no-webgpu') === '1';

const canvas = byId<HTMLCanvasElement>('webgpu');

interface OrbitState { theta: number; phi: number; radius: number; target: [number, number, number]; }
const orbit: OrbitState = { theta: 0.65, phi: 1.18, radius: 14, target: [0, 1.8, 0] };
let autoRotate = false;
let cameraObject: Object3D | null = null;
let cameraData: Camera | null = null;
let vmRuntime: VirtualMeshRuntime | null = null;
let vmSceneData: VirtualMeshScene | null = null;
let webgpu: WebGPU | null = null;
let fallbackMode = false;
let readyResolve: (() => void) | null = null;
const readyPromise = new Promise<void>((resolve) => { readyResolve = resolve; });

const rangeLog: RangeRequestLogEntry[] = [];
const MAX_RANGE_LOG = 6000;

let renderedFrames = 0;
let skippedStaticFrames = 0;
let rafFrames = 0;
let frameDts: number[] = [];
let submitDurations: number[] = [];
let lastRenderedAt = 0;
let lastSubmitVersion: number | undefined;
let loadedAtMs = 0;
let loadElapsedMs = 0;
let convergedElapsedMs = 0;
let lastGpuStats: VirtualMeshGpuStats | null = null;
let lastVerification: VirtualMeshCpuVerification | null = null;
let lastMemoryStats: VirtualMeshMemoryStats | null = null;
let lastStatsError = '';
let adapterInfoText = 'N/A';
let adapterIsFallback = false;
let hasTimestampQuery = false;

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
    const base = 14;

    if (name === 'near') setOrbit(0.65, 1.24, base * 0.27);
    else if (name === 'mid') setOrbit(1.45, 1.18, base * 0.62);
    else if (name === 'far') setOrbit(0.65, 1.08, base * 2.35);
    else setOrbit(0.65, 1.18, base);
    syncActiveButtons();
}

function setDebugMode(mode: VirtualMeshDebugMode): void
{
    if (!vmSceneData) return;
    reactive(vmSceneData as { debugMode: VirtualMeshDebugMode }).debugMode = mode;
    syncActiveButtons();
}

function setThreshold(px: number): void
{
    if (!vmSceneData) return;
    reactive(vmSceneData as { errorThresholdPx: number }).errorThresholdPx = px;
    byId<HTMLInputElement>('threshold').value = String(px);
    byIdText('threshold-val', `${px.toFixed(2)} px`);
}

function setCulling(frustum: boolean, backface: boolean): void
{
    if (!vmSceneData) return;
    reactive(vmSceneData as { frustumCulling: boolean }).frustumCulling = frustum;
    reactive(vmSceneData as { backfaceCulling: boolean }).backfaceCulling = backface;
    (byId<HTMLInputElement>('frustum-cull')).checked = frustum;
    (byId<HTMLInputElement>('backface-cull')).checked = backface;
}

function syncActiveButtons(): void
{
    document.querySelectorAll<HTMLButtonElement>('#controls button[data-debug]').forEach((b) =>
    {
        b.classList.toggle('active', vmSceneData !== null && b.dataset.debug === vmSceneData.debugMode);
    });
}

function getStreamingStats(): VirtualMeshStreamingStats | null
{
    return vmRuntime ? vmRuntime.getStreamingStats() : null;
}

function updateHud(): void
{
    const hud = byId('hud');
    const s = getStreamingStats();
    const lines: string[] = [];
    const fmt = (n: number, digits = 2) => Number.isFinite(n) ? n.toFixed(digits) : '0';
    const mb = (bytes: number) => `${(bytes / 1048576).toFixed(2)} MB`;

    lines.push(`<span class="title">VirtualMesh 流式加载（#1059 Phase A）</span>`);
    lines.push(`模式：${vmRuntime?.streaming ? '流式（Range + Worker + GPU 页池/淘汰/反馈）' : (streamingEnabled ? '回退静态整包' : '静态整包（?streaming=0）')}`);
    lines.push(`资产：${assetUrl}（${(s?.totalAssetBytes ?? 0) / 1048576 >= 1 ? mb(s?.totalAssetBytes ?? 0) : `${s?.totalAssetBytes ?? 0} B`}，${s?.totalPages ?? 0} 页）`);
    if (s?.fallback.reason) lines.push(`<span class="bad">回退原因：${s.fallback.reason}</span>`);
    if (s?.integrity) lines.push(`完整性：VGC1 v${s.integrity.version} headerCRC=0x${s.integrity.headerCrc32.toString(16).padStart(8, '0')} 已解码 ${s.integrity.pagesDecoded}/${s.integrity.pages} 页 / sliceCRC ${s.integrity.slicesCrcVerified}/${s.integrity.slices}`);
    lines.push('');
    lines.push(`<span class="sec">加载/收敛时延</span>`);
    lines.push(`加载初始化：${fmt(loadElapsedMs, 1)} ms（引导 ${fmt(s?.bootstrapMs ?? 0, 1)} ms / ${s?.bootstrapRangeRequests ?? 0} 次 Range，前缀 ${s?.bootstrapBytes ?? 0} B）`);
    lines.push(`首帧反馈：${fmt(s?.firstFeedbackMs ?? 0, 1)} ms  首页驻留：${fmt(s?.firstPageInstallMs ?? 0, 1)} ms  收敛：${fmt(s?.firstConvergedMs ?? convergedElapsedMs, 1)} ms`);
    lines.push(`流式成功：${vmRuntime?.streaming ? '是' : '否'}  工作线程模式：${s?.workerMode ?? 'none'}（${s?.workerCount ?? 0} workers）`);
    lines.push('');
    if (s?.asset)
    {
        const a = s.asset;
        lines.push(`<span class="sec">HTTP Range（${rangeMode === 'query' ? '?r=start-end' : 'Range 头'}）</span>`);
        lines.push(`请求 ${a.range.requests}（206=${a.range.rangeRequests}，200 整包=${a.range.fullResponses}，重试=${a.range.retries}，失败=${a.range.failures}）；Worker fetch ${a.workerFetchRequests}（206=${a.workerFetch206}，回退=${a.workerFetchFallbacks}，${fmt(a.workerFetchMs, 1)} ms）`);
        lines.push(`分片取回：slice 请求 ${a.slices.sliceRequests}（缓存命中 ${a.slices.cacheHits}，在途合并 ${a.slices.inflightDedup}，未命中 ${a.slices.cacheMisses}），合计请求 ${s.rangeRequestsTotal} / wire ${s.rangeBytesFetched} B / ${mb(s.rangeBytesFetched)}（主线程 ${s.rangeRequestsFromMainThread ?? a.range.requests} 次 / Worker ${a.workerFetchRequests} 次）；合并 span ${s.rangeSpansRequested ?? 0}（多 slice 合并 ${s.mergedRangeRequests ?? 0}，合并 slice ${s.mergedSlices ?? 0}）`);
        lines.push(`解码页缓存：${a.cache.entries} 页 / ${mb(a.cache.bytes)}（命中 ${a.cache.hits}，未命中 ${a.cache.misses}，淘汰 ${a.cache.evictions}）`);
        lines.push('');
        lines.push(`<span class="sec">Worker 解码池</span>`);
        lines.push(`模式=${a.worker.mode}${a.worker.fallbackReason ? `（${a.worker.fallbackReason}）` : ''}  worker 数=${a.worker.workerCount} 活跃=${a.worker.activeWorkers}`);
        lines.push(`任务：worker=${a.worker.workerJobs}，主线程降级=${a.worker.mainThreadJobs}，失败=${a.worker.failedJobs}，取消=${a.worker.cancelledJobs}，重启=${a.worker.workerRestarts}`);
        lines.push(`解码耗时：worker 平均 ${fmt(a.worker.averageWorkerDecodeMs, 2)} ms/任务，总 ${fmt(a.worker.workerDecodeMs, 1)} ms；主线程阻塞解码总 ${fmt(a.worker.mainThreadDecodeMs, 2)} ms`);
        lines.push(`往返平均 ${fmt(a.worker.averageRoundTripMs, 2)} ms；unpack 总 ${fmt(s.unpackMsTotal, 1)} ms；上传 ${mb(s.arenaUploadBytes)}`);
    }
    if (s?.pool)
    {
        const p = s.pool;
        lines.push('');
        lines.push(`<span class="sec">GPU 页池 / 淘汰</span>`);
        lines.push(`预算 ${s.budgetMB} MB（${p.capacitySlots} 槽 × ${p.slotBytes} B = ${mb(p.budgetBytes)}），驻留 ${p.residentSlots}/${p.capacitySlots}（pinned ${p.pinnedSlots}，已用 ${mb(p.usedBytes)}，峰值 ${p.peakResidentSlots}）`);
        lines.push(`安装 ${p.installs}（上传 ${p.uploads} / ${mb(p.uploadBytes)}），淘汰 ${p.evictions}（LRU=${p.evictionReasons.lru}，预算=${p.evictionReasons.budget}，manual=${p.evictionReasons.manual}）`);
        lines.push(`命中 ${p.hits} / 未命中 ${p.misses}  命中率 ${(p.hitRate * 100).toFixed(1)}%  touch ${p.touches}`);
    }
    if (s?.controller)
    {
        const c = s.controller;
        lines.push('');
        lines.push(`<span class="sec">Feedback ring → 驻留闭环</span>`);
        lines.push(`ring ${s.feedbackRingSize}/${s.feedbackRingCapacity} 槽（${s.feedbackRingAdaptive ? '自适应' : '固定'}，${s.feedbackPassEnabled ? 'GPU compute pass' : 'CPU 参考模式'}）；回读 ${s.feedbackReadbackCount} 次 / ${fmt(s.feedbackReadbackMs, 1)} ms；touched ${c.feedbackTouches}，GPU 反馈帧 ${c.gpuFeedbackFrames}，CPU 兜底帧 ${c.cpuFallbackDemandFrames}；截断帧 ${c.feedbackRingOverflowFrames}，扩容 ${c.feedbackRingExpansions}，最大计数 ${c.feedbackMaxFeedbackCount}`);
        lines.push(`pump ${c.pumpCalls}：需求 ${c.lastDemandPages} 页，未解决 ${c.lastUnresolvedPages}，计划请求 ${c.plannedRequests}（延迟 ${c.deferredRequests}），slice 任务 ${c.slicesCompleted}/${c.slicesRequested} 失败 ${c.slicesFailed}，缓存直装 ${c.cacheFastInstalls}，淘汰 ${c.planEvictions}`);
        lines.push(`准入=${c.admissionEnabled ? '开' : '关'}：准入 ${c.admissionAdmitted} / 延迟 ${c.admissionDeferred} / 冷却跳过 ${c.admissionCooldownSkipped} / 无槽拒绝 ${c.admissionRejectedNoSlot}；需求驻留 ${c.lastDemandResidentPages}/${c.lastDemandPages}（覆盖 ${(c.lastDemandCoverage * 100).toFixed(1)}%）`);
        lines.push(`预算感知 LOD=${c.budgetLodEnabled ? '开' : '关'}：阈值倍率 ${fmt(c.budgetLodScale, 2)}×（目标 ≤ ${c.budgetLodTargetPages} 页，估算 ${c.budgetLodEstimatedPages} 页），升级 ${c.budgetLodUpgrades} / 回落 ${c.budgetLodDowngrades} / 等帧 ${c.budgetLodAwaitingFrame}`);
        lines.push(`收敛=${c.converged ? '<span class="ok">true</span>' : '<span class="bad">false</span>'}  源=${c.lastDemandSource ?? '-'}  最后错误：${c.lastError || '-'}`);
        lines.push(`时间分项：worker 解码总 ${fmt(c.decodeMsTotal, 1)} ms，主线程解码总 ${fmt(c.mainThreadDecodeMsTotal, 2)} ms，往返总 ${fmt(c.roundTripMsTotal, 1)} ms，安装 ${fmt(c.installMsTotal, 1)} ms`);
    }
    lines.push('');
    lines.push(`<span class="sec">渲染 / 主线程</span>`);
    lines.push(`渲染帧 ${renderedFrames}（跳过静止帧 ${skippedStaticFrames}）rAF ${rafFrames}；rAF 帧时 p50=${fmt(percentile(frameDts, 50), 1)} ms p95=${fmt(percentile(frameDts, 95), 1)} ms；提交 p50=${fmt(percentile(submitDurations, 50), 2)} ms p95=${fmt(percentile(submitDurations, 95), 2)} ms`);
    if (lastGpuStats)
    {
        lines.push(`GPU 选中簇=${lastGpuStats.selectedClusters}（sum=${lastGpuStats.selectedClustersSum}），可见三角形=${lastGpuStats.visibleTriangles}，剔除率=${(lastGpuStats.cullRate * 100).toFixed(1)}%，桶=[${lastGpuStats.bucketCounts.join(',')}]`);
    }
    if (lastMemoryStats)
    {
        const m = lastMemoryStats;

        lines.push(`显存：device buffer=${mb(m.deviceBufferMemory)}，texture=${mb(m.textureMemory)}，总计=${mb(m.deviceTotalMemory)}；页池预算=${mb(m.pagePoolCapacityBytes)}，已上传=${mb(m.pagePoolDecodedBytes)}`);
    }
    if (lastVerification)
    {
        lines.push(`CPU 参考校验：${lastVerification.pass ? '<span class="ok">PASS</span>' : '<span class="bad">FAIL</span>'}（冲突=${lastVerification.parentChildConflicts}，gpu 选中=${lastVerification.gpuSelected}，cpu 选中=${lastVerification.cpuSelected}）`);
    }
    if (lastStatsError) lines.push(`<span class="bad">统计回读错误：${lastStatsError}</span>`);
    lines.push('');
    lines.push(`<span class="dim">诊断：console error=${consoleErrors.length}，page error=${pageErrors.length}，validation error=${validationErrors.length}；Range 日志 ${rangeLog.length} 条</span>`);
    hud.innerHTML = lines.join('\n');

    const diag = byId('diagnostics');

    diag.textContent = `adapter: ${adapterInfoText}\n`
        + `consoleErrors=${consoleErrors.length} pageErrors=${pageErrors.length} validationErrors=${validationErrors.length}\n`
        + `last range: ${rangeLog.length > 0 ? JSON.stringify(rangeLog[rangeLog.length - 1]) : '-'}\n`
        + `errors:\n${[...consoleErrors, ...pageErrors, ...validationErrors].slice(0, 5).join('\n') || '(none)'}`;
}

function diagnosticsSnapshot(): { consoleErrors: string[]; pageErrors: string[]; validationErrors: string[] }
{
    return { consoleErrors: consoleErrors.slice(), pageErrors: pageErrors.slice(), validationErrors: validationErrors.slice() };
}

function showNoWebGpuFallback(reason: string): void
{
    fallbackMode = true;
    hideProgress();
    setStatus('回退：无可用 WebGPU');
    showBanner('WebGPU 不可用（已给出明确提示，未白屏崩溃）', `${reason}\n\n虚拟几何流式演示需要支持 WebGPU 的桌面 Chrome/Edge（WebGPU 1.0 Core + bgra8unorm-storage）。`);
    byIdText('hud', '回退模式：WebGPU 不可用（无渲染输出，仅提示）。');
    byId('controls').style.display = 'none';
    readyResolve?.();
}

async function runMeshFallbackScene(reason: string): Promise<void>
{
    fallbackMode = true;
    hideProgress();
    setStatus('回退：现有网格渲染路径（CubeGeometry）');
    showBanner('虚拟几何不可用，已回退到现有网格渲染路径', `${reason}\n\n回退场景：feng3d 现有 MeshRenderer + CubeGeometry + ForwardRenderer。`);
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
    byIdText('hud', `回退模式：现有网格渲染路径\n原因：${reason}`);
    readyResolve?.();
}

async function main(): Promise<void>
{
    if (simulateNoWebGpu || !navigator.gpu)
    {
        showNoWebGpuFallback(simulateNoWebGpu ? 'URL 参数 no-webgpu=1（模拟 WebGPU 不可用）' : 'navigator.gpu 不存在');

        return;
    }
    setStatus('请求 WebGPU adapter…');
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });

    if (!adapter)
    {
        showNoWebGpuFallback('navigator.gpu.requestAdapter() 返回 null');

        return;
    }
    adapterInfoText = (() =>
    {
        const info = (adapter as unknown as { info?: { vendor?: string; architecture?: string; device?: string; description?: string } }).info;

        return info ? `${info.vendor ?? '?'} / ${info.architecture ?? '?'} / ${info.device ?? '?'} / ${info.description ?? ''}` : 'N/A';
    })();
    adapterIsFallback = (adapter as unknown as { isFallbackAdapter?: boolean }).isFallbackAdapter === true;
    const features = Array.from(adapter.features ?? []);
    const hasBgraStorage = features.includes('bgra8unorm-storage');

    hasTimestampQuery = features.includes('timestamp-query');
    if (!hasBgraStorage)
    {
        showNoWebGpuFallback('适配器不支持 bgra8unorm-storage');

        return;
    }
    const requestFeatures: GPUFeatureName[] = ['bgra8unorm-storage'];

    if (hasTimestampQuery) requestFeatures.push('timestamp-query');
    setStatus('初始化 @feng3d/webgpu（独占 device）…');
    webgpu = await new WebGPU().init({ powerPreference: 'high-performance' }, {
        requiredFeatures: requestFeatures,
        requiredLimits: {
            maxStorageBufferBindingSize: Math.min(adapter.limits.maxStorageBufferBindingSize, 512 * 1024 * 1024),
            maxBufferSize: Math.min(adapter.limits.maxBufferSize, 512 * 1024 * 1024),
        },
    });
    const device = webgpu.device!;

    device.addEventListener('uncapturederror', (ev) =>
    {
        validationErrors.push((ev as GPUUncapturedErrorEvent).error.message);
    });

    try
    {
        vmSceneData = createVirtualMeshScene({ assetUrl, errorThresholdPx: initialThreshold });
        const camObj: Object3D = {
            __type__: 'Object3D',
            name: 'Main Camera',
            position: { x: 6, y: 6, z: 9 },
            components: [{ __type__: 'PerspectiveCamera', fov: 50, near: 0.05, far: 2000, aspect: 1 }],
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
            name: 'VirtualMeshStreamingDemo',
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
            passes: ['VirtualMeshCull', 'main', 'VirtualMeshShade'],
        };
        const streamingOptions: VirtualMeshStreamingOptions = {
            memoryBudgetMB: budgetMB,
            workerCount: workersParam !== null ? Number(workersParam) : undefined,
            rangeMode,
            feedbackMode,
            feedbackIntervalFrames,
            feedbackRingSize: feedbackRingSizeParam,
            feedbackThrottle: feedbackThrottleAdaptive
                ? {
                    mode: 'adaptive',
                    minIntervalFrames: feedbackIntervalFrames,
                    maxIntervalFrames: Math.max(feedbackIntervalFrames, 8),
                    targetReadMs: 12,
                }
                : undefined,
            ghostAncestorBypass: ghostBypassEnabled,
            admissionControl: admissionEnabled
                ? {
                    enabled: true,
                    protectDemand: true,
                    evictionCooldownFrames: admissionCooldownFrames,
                    maxRequestsPerPump: admissionMaxRequests,
                    prioritize: 'cluster-count',
                }
                : undefined,
            budgetLod: budgetLodEnabled
                ? {
                    enabled: true,
                    maxScale: budgetLodMaxScale,
                }
                : { enabled: false },
            workerFetch: workerFetchEnabled,
            rangeMergeMaxSlices: rangeMergeEnabled ? rangeMergeMaxSlices : 1,
            rangeMergeGapBytes: rangeMergeEnabled ? rangeMergeGapBytes : 0,
            onRangeRequest: (entry) =>
            {
                if (rangeLog.length < MAX_RANGE_LOG) rangeLog.push(entry);
            },
        };
        const loadStart = performance.now();

        vmRuntime = await createVirtualMeshRuntime({
            webgpu,
            view,
            data: vmSceneData,
            enableTimestamp: hasTimestampQuery,
            streaming: streamingEnabled ? streamingOptions : undefined,
            onProgress: (stage) => setStatus(`加载虚拟几何（${stage}）…`),
        });
        loadElapsedMs = performance.now() - loadStart;
        loadedAtMs = performance.now();
        const loadStats: VirtualMeshLoadStats = vmRuntime.loadStats;
        const center: [number, number, number] = [
            (loadStats.aabbMin[0] + loadStats.aabbMax[0]) * 0.5,
            (loadStats.aabbMin[1] + loadStats.aabbMax[1]) * 0.5,
            (loadStats.aabbMin[2] + loadStats.aabbMax[2]) * 0.5,
        ];

        orbit.target = [center[0], center[1], center[2]];
        orbit.radius = 14;
        setViewPreset(params.get('view') ?? 'default');
        const viewLogic = logic(view);

        cameraData = camObj.components![0] as unknown as Camera;
        applyCamera();
        hideProgress();
        const st = vmRuntime.getStreamingStats();

        setStatus(vmRuntime.streaming ? '就绪（流式加载中，等待页驻留收敛）' : (st.fallback.reason ? `就绪（已回退整包静态加载）` : '就绪（静态整包）'));
        byId<HTMLSelectElement>('budget').value = String(Math.round(budgetMB));
        byId<HTMLSelectElement>('feedback-mode').value = streamingEnabled ? feedbackMode : 'off';
        syncActiveButtons();

        let statsReading = false;
        let lastStatsReadAt = 0;
        let lastHudAt = 0;

        ticker.onframe(() =>
        {
            rafFrames++;
            if (autoRotate)
            {
                orbit.theta += 0.012;
                applyCamera();
            }
            if (!webgpu || !viewLogic) return;
            const now = performance.now();
            const before = webgpu.submitCount;
            const submit = viewLogic.submit;
            const t0 = performance.now();

            webgpu.submit(submit);
            const submitMs = performance.now() - t0;
            const after = webgpu.submitCount;

            lastSubmitVersion = (submit as { version?: number }).version;
            if (after > before)
            {
                renderedFrames++;
                if (lastRenderedAt > 0)
                {
                    frameDts.push(now - lastRenderedAt);
                    if (frameDts.length > 360) frameDts.shift();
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
            // 统计回读节流（避免与 streaming readback 抢占队列；~250ms 一次）
            if (!statsReading && vmRuntime && renderedFrames > 0 && now - lastStatsReadAt > 250)
            {
                lastStatsReadAt = now;
                statsReading = true;
                (async () =>
                {
                    try
                    {
                        const w = webgpu;

                        if (!w) return;
                        await device.queue.onSubmittedWorkDone();
                        lastGpuStats = await vmRuntime!.readGpuStats();
                        lastMemoryStats = vmRuntime!.getMemoryStats();
                        lastStatsError = '';
                    }
                    catch (err)
                    {
                        lastStatsError = err instanceof Error ? err.message : String(err);
                    }
                    finally
                    {
                        statsReading = false;
                    }
                })();
            }
            const stNow = vmRuntime?.getStreamingStats();

            if (stNow?.controller?.converged && convergedElapsedMs === 0)
            {
                convergedElapsedMs = performance.now() - loadedAtMs;
                setStatus('就绪（流式页驻留已收敛）');
            }
            if (now - lastHudAt > 150)
            {
                lastHudAt = now;
                updateHud();
            }
        });

        readyResolve?.();
    }
    catch (err)
    {
        console.warn('[VirtualMeshStreamingDemo] 初始化失败，回退到现有网格路径：', err);
        await runMeshFallbackScene(`虚拟几何初始化失败：${err instanceof Error ? err.message : String(err)}`);
    }
}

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

function requestRender(): void
{
    if (!vmSceneData) return;
    reactive(vmSceneData as { revision: number }).revision = vmSceneData.revision + 1;
}

async function waitForConverged(options: { maxIterations?: number; timeoutMs?: number; pollIntervalMs?: number } = {}): Promise<boolean>
{
    if (!vmRuntime) return false;
    if (!vmRuntime.streaming) return true;
    // 强制提交一帧，确保 GPU feedback ring 反映当前选层需求（静止相机下 submit 会被跳过）
    requestRender();
    await waitFrames(1);
    const ok = await vmRuntime.streaming.waitForConverged({
        maxIterations: options.maxIterations ?? 400,
        timeoutMs: options.timeoutMs ?? 30000,
        pollIntervalMs: options.pollIntervalMs ?? 8,
    });

    // 收敛后再强制渲染一帧并回读统计，确保画面与计数包含最终驻留结果
    requestRender();
    await waitFrames(1);
    if (vmRuntime) lastMemoryStats = vmRuntime.getMemoryStats();
    if (vmRuntime) lastGpuStats = await vmRuntime.readGpuStats();

    return ok;
}

// Orbit 交互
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

// 控制面板
document.querySelectorAll<HTMLButtonElement>('#controls button[data-view]').forEach((btn) =>
{
    btn.addEventListener('click', () => setViewPreset(btn.dataset.view ?? 'default'));
});
document.querySelectorAll<HTMLButtonElement>('#controls button[data-debug]').forEach((btn) =>
{
    btn.addEventListener('click', () => setDebugMode((btn.dataset.debug ?? 'shaded') as VirtualMeshDebugMode));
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
byId<HTMLInputElement>('threshold').addEventListener('input', (ev) => setThreshold(Number((ev.target as HTMLInputElement).value)));
byId<HTMLInputElement>('frustum-cull').addEventListener('change', (ev) => setCulling((ev.target as HTMLInputElement).checked, byId<HTMLInputElement>('backface-cull').checked));
byId<HTMLInputElement>('backface-cull').addEventListener('change', (ev) => setCulling(byId<HTMLInputElement>('frustum-cull').checked, (ev.target as HTMLInputElement).checked));
byId('btn-stats').addEventListener('click', () =>
{
    if (!vmRuntime) return;
    void vmRuntime.readGpuStats().then((s) => { lastGpuStats = s; lastMemoryStats = vmRuntime!.getMemoryStats(); }).catch((e) => { lastStatsError = String(e); });
});
byId('btn-verify').addEventListener('click', () =>
{
    if (!vmRuntime) return;
    void vmRuntime.verifyCpuReference().then((v) => { lastVerification = v; }).catch((e) => { lastStatsError = String(e); });
});
byId('btn-reload').addEventListener('click', () =>
{
    const next = new URLSearchParams(location.search);
    const budget = byId<HTMLSelectElement>('budget').value;
    const fb = byId<HTMLSelectElement>('feedback-mode').value;

    next.set('budget', budget);
    if (fb === 'off') next.set('streaming', '0');
    else { next.set('streaming', '1'); next.set('feedback', fb); }
    location.search = next.toString();
});

// 调试 API
const api = {
    ready: readyPromise,
    isReady: () => vmRuntime !== null && !fallbackMode,
    isFallback: () => fallbackMode,
    assetUrl,
    streamingEnabled,
    getInfo: () => ({
        assetUrl,
        streamingEnabled,
        budgetMB,
        rangeMode,
        feedbackMode,
        feedbackIntervalFrames,
        feedbackThrottleAdaptive,
        ghostBypassEnabled,
        feedbackRingSizeParam: feedbackRingSizeParam ?? null,
        feedbackRingAdaptive: feedbackRingSizeParam === undefined,
        admissionEnabled,
        admissionCooldownFrames,
        admissionMaxRequests: admissionMaxRequests ?? null,
        budgetLodEnabled,
        budgetLodMaxScale: budgetLodMaxScale ?? 16,
        workerFetchEnabled,
        rangeMergeEnabled,
        rangeMergeMaxSlices: rangeMergeMaxSlices ?? 8,
        rangeMergeGapBytes: rangeMergeGapBytes ?? 256,
        workersParam,
        adapterInfo: adapterInfoText,
        isFallbackAdapter: adapterIsFallback,
        hasTimestampQuery,
        canvas: { width: canvas.width, height: canvas.height, clientWidth: canvas.clientWidth, clientHeight: canvas.clientHeight, dpr: devicePixelRatio },
        loadElapsedMs,
        loadStats: vmRuntime?.loadStats ?? null,
        loadedAtMs,
    }),
    getStreamingStats: () => getStreamingStats(),
    getRangeLog: () => rangeLog.slice(),
    clearRangeLog: () => { rangeLog.length = 0; },
    getHud: () => ({
        renderedFrames,
        skippedStaticFrames,
        rafFrames,
        submitCount: webgpu?.submitCount ?? 0,
        lastSubmitVersion,
        frameDtP50: percentile(frameDts, 50),
        frameDtP95: percentile(frameDts, 95),
        submitP50: percentile(submitDurations, 50),
        submitP95: percentile(submitDurations, 95),
        loadElapsedMs,
        convergedElapsedMs,
        orbit: { ...orbit, target: [...orbit.target] },
        gpuStats: lastGpuStats,
        memoryStats: lastMemoryStats,
        verification: lastVerification,
        streaming: getStreamingStats(),
        diagnostics: diagnosticsSnapshot(),
    }),
    setView: (name: string) => setViewPreset(name),
    setOrbit: (theta: number, phi: number, radius: number) => setOrbit(theta, phi, radius),
    setDebugMode: (mode: VirtualMeshDebugMode) => setDebugMode(mode),
    setThreshold: (px: number) => setThreshold(px),
    setCulling: (frustum: boolean, backface: boolean) => setCulling(frustum, backface),
    setAutoRotate: (on: boolean) =>
    {
        autoRotate = on;
        (byId<HTMLInputElement>('auto-rotate')).checked = on;
        if (on) { frameDts = []; submitDurations = []; }
    },
    requestRender,
    waitFrames,
    waitForConverged,
    pumpOnce: async () =>
    {
        await vmRuntime?.streaming?.pumpOnce();
    },
    readGpuStats: async () =>
    {
        if (!vmRuntime) throw new Error('runtime 未就绪');

        lastGpuStats = await vmRuntime.readGpuStats();
        lastMemoryStats = vmRuntime.getMemoryStats();
        updateHud();

        return lastGpuStats;
    },
    verifyCpuReference: async () =>
    {
        if (!vmRuntime) throw new Error('runtime 未就绪');

        lastVerification = await vmRuntime.verifyCpuReference();

        return lastVerification;
    },
    getRuntime: () => vmRuntime,
    getWebGPU: () => webgpu,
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
};

(window as unknown as { __vmStream: typeof api }).__vmStream = api;

main().catch((err) =>
{
    console.warn('[VirtualMeshStreamingDemo] 顶层异常：', err);
    showBanner('初始化异常', String(err));
    hideProgress();
    readyResolve?.();
});
