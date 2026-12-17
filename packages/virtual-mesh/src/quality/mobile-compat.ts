/**
 * 移动端 / Android 兼容性评估（M2 #1061 Phase A，参考 VM issue #7 现象与 WebGPU 能力边界）。
 *
 * 本文件只提供**可单测的纯评估逻辑**（无 GPU/浏览器依赖），运行时与文档共用同一结论：
 * - 输入：适配器 features / limits 与运行时配置（缓冲规模、页池内存等）；
 * - 输出：逐项检查结果（pass / warn / fail）与建议（降级 / 需专项验证），供 HUD、示例与
 *   `docs/virtual-mesh-quality.md` §6 引用。
 *
 * 背景结论（无法在本机实测 Android，如实标注）：
 * 1. VM issue #7「Android 上半数三角形不渲染且随视角变化」未给出根因；本仓实现与 VM 不同：
 *    无逐三角形剔除、无 indirect-first-instance 依赖、quad 桶 baseVertex 固定 0/512/1024/1536、
 *    无 64-bit 位域压缩。Phase A 通过「4 桶 indirect 参数 CPU/GPU 不变量测试 + 无 WebGPU/缺资产回退」
 *    把可离线验证的部分固定下来；真机 Android 验证列入 Phase B / #1063 跨平台矩阵。
 * 2. 已知硬约束（WebGPU 1.0 Core）：`bgra8unorm-storage` 是可选特性，而当前 `@feng3d/webgpu`
 *    画布上下文 usage 固定包含 `STORAGE_BINDING` → Android/Dawn 上可能不支持（示例已明确回退提示，
 *    根治候选在 #1063/#1065 改画布 usage 生成规则）；`maxStorageBufferBindingSize` 默认 128 MiB，
 *    10M+ 资产的几何缓冲（~500 MiB）必须申请提高 limit 或走流式/分页（#1059）。
 */

import { TRI_CULL_DEFAULT_MIN_PIXELS } from './tri-cull';

/** 移动端兼容性检查状态 */
export type MobileCheckStatus = 'pass' | 'warn' | 'fail';

/** 单项检查结果 */
export interface MobileCompatCheck
{
    readonly id: string;
    readonly title: string;
    readonly status: MobileCheckStatus;
    readonly detail: string;
    readonly recommendation: string;
}

/** 评估输入（可从 WebGPU adapter/device 读取；缺失字段按保守默认值处理） */
export interface MobileCompatInput
{
    /** adapter features（如 `bgra8unorm-storage`、`timestamp-query`） */
    readonly features?: readonly string[];
    /** device limits */
    readonly limits?: {
        readonly maxStorageBuffersPerShaderStage?: number;
        readonly maxStorageBufferBindingSize?: number;
        readonly maxBufferSize?: number;
    };
    /** 资产规模（源三角形；用于内存/带宽风险判断） */
    readonly sourceTriangles?: number;
    /** 几何缓冲峰值字节（顶点+法线+索引+簇） */
    readonly geometryBytes?: number;
    /** 是否启用流式加载（#1059） */
    readonly streaming?: boolean;
    /** 是否启用 Hi-Z 两阶段遮挡剔除（默认 true） */
    readonly occlusionCulling?: boolean;
    /** 是否启用 Visibility Buffer 延迟解析 */
    readonly visibilityBuffer?: boolean;
    /** #1061 Phase B：是否使用 PBR 贴图材质 */
    readonly pbr?: boolean;
    /** #1061 Phase B：是否启用阴影贴图（虚拟几何自阴影） */
    readonly shadows?: boolean;
    /** #1061 Phase B：是否启用 HDR 后处理链（色调映射/色彩空间） */
    readonly postProcess?: boolean;
    /** #1061 Phase B：是否启用逐三角形剔除 + 间接绘制 */
    readonly triangleCulling?: boolean;
    /** #1061 Phase B：PBR 贴图存储/原始字节（VTC1 统计口径） */
    readonly textureStoredBytes?: number;
    readonly textureRawBytes?: number;
    /** #1061 Phase B：PBR 贴图数量 */
    readonly textureCount?: number;
}

/** 移动端兼容性评估结果 */
export interface MobileCompatReport
{
    readonly checks: readonly MobileCompatCheck[];
    readonly pass: number;
    readonly warn: number;
    readonly fail: number;
    /** 综合结论：fail 为阻塞项（需回退/降级），warn 为需真机验证/调参 */
    readonly overall: MobileCheckStatus;
}

/** 本仓着色器每个 stage 的最大 storage buffer 数（cull=4 / vis=5 / resolve=4，均 ≤8 WebGPU 1.0 Core 默认上限） */
export const VM_MAX_STORAGE_BUFFERS_PER_STAGE = 5;

/** 本仓几何缓冲峰值常用上限参考（与设备默认 maxStorageBufferBindingSize=128 MiB 对照） */
export const VM_DEFAULT_STORAGE_BUFFER_BINDING_LIMIT = 128 * 1024 * 1024;

/**
 * 评估移动端兼容性（纯函数，可单测）。
 */
export function assessMobileCompatibility(input: MobileCompatInput): MobileCompatReport
{
    const checks: MobileCompatCheck[] = [];
    const features = input.features ?? [];
    const limits = input.limits ?? {};
    const hasBgraStorage = features.includes('bgra8unorm-storage');
    const hasTimestamp = features.includes('timestamp-query');
    const sourceTriangles = input.sourceTriangles ?? 0;
    const geometryBytes = input.geometryBytes ?? 0;
    const streaming = input.streaming ?? false;

    checks.push({
        id: 'canvas-bgra8unorm-storage',
        title: '画布上下文依赖可选特性 bgra8unorm-storage',
        status: hasBgraStorage ? 'pass' : 'warn',
        detail: hasBgraStorage
            ? '适配器支持 bgra8unorm-storage，画布可直接作为 storage/常规渲染目标'
            : '适配器不支持 bgra8unorm-storage（移动端常见）；当前 @feng3d/webgpu 画布 usage 固定含 STORAGE_BINDING，需要回退提示或改 usage 生成规则',
        recommendation: hasBgraStorage
            ? '保持现状；跨平台矩阵中记录该特性'
            : '示例/运行时给出明确回退提示（不白屏、无 validation error）；根治由 #1063/#1065 按 format/feature 条件生成画布 usage',
    });

    checks.push({
        id: 'timestamp-query-optional',
        title: 'GPU timestamp 为可选能力',
        status: hasTimestamp ? 'pass' : 'warn',
        detail: hasTimestamp ? '支持 timestamp-query，可采集 GPU 耗时' : '不支持 timestamp-query：不请求该特性，HUD 显示 N/A（不得据此报 0 error）',
        recommendation: '性能验收以 CPU 帧时/回读计数为主口径，GPU timestamp 仅作辅助',
    });

    const maxStorageBuffers = limits.maxStorageBuffersPerShaderStage ?? 8;
    const storageOk = maxStorageBuffers >= VM_MAX_STORAGE_BUFFERS_PER_STAGE;
    checks.push({
        id: 'storage-buffers-per-stage',
        title: `每 stage storage buffer 上限（本仓峰值 ${VM_MAX_STORAGE_BUFFERS_PER_STAGE}）`,
        status: storageOk ? 'pass' : 'fail',
        detail: `设备 maxStorageBuffersPerShaderStage=${maxStorageBuffers}，本仓 cull=4 / visibility=5 / resolve=4`,
        recommendation: storageOk ? '满足 WebGPU 1.0 Core 默认 8 约束' : '降低单 stage storage 绑定数或拆分 pass',
    });

    const maxBinding = limits.maxStorageBufferBindingSize ?? VM_DEFAULT_STORAGE_BUFFER_BINDING_LIMIT;
    const geometryBindingOk = geometryBytes === 0 || geometryBytes <= maxBinding;
    checks.push({
        id: 'storage-binding-size',
        title: '大几何缓冲与 maxStorageBufferBindingSize',
        status: geometryBindingOk ? (geometryBytes > (limits.maxBufferSize ?? maxBinding) ? 'warn' : 'pass') : (streaming ? 'warn' : 'fail'),
        detail: `几何峰值 ${(geometryBytes / 1024 / 1024).toFixed(1)} MiB，设备 storage binding 上限 ${(maxBinding / 1024 / 1024).toFixed(1)} MiB，streaming=${streaming}`,
        recommendation: geometryBindingOk
            ? '启动时按实际缓冲大小申请 requiredLimits（上限 min(adapter, 512 MiB)）；超限时走流式/分页'
            : '移动端默认 limit 下不可整包上传：必须申请更高 limit（可能被拒）或启用 #1059 流式页池',
    });

    const memoryRisk = sourceTriangles >= 10_000_000 && !streaming;
    checks.push({
        id: 'cpu-decode-memory',
        title: '主线程整包解码内存峰值',
        status: memoryRisk ? 'warn' : 'pass',
        detail: sourceTriangles >= 10_000_000
            ? (streaming ? '已启用流式加载（Worker 解码 + 页池预算）' : `源三角形 ${sourceTriangles}：整包解码 CPU 峰值可达 GB 级（10M+ 实测 ~2.1 GiB 进程 RSS）`)
            : `源三角形 ${sourceTriangles}（中小资产）`,
        recommendation: memoryRisk ? '移动端建议启用 #1059 流式加载并降低页池预算；非流式静态路径保留为桌面回退' : '可接受',
    });

    checks.push({
        id: 'hiz-visbuffer-formats',
        title: 'Hi-Z / Visibility Buffer 使用的纹理格式（r32float / r32uint / depth32float）',
        status: 'pass',
        detail: 'r32float storage/texture、r32uint render attachment/storage、depth32float 均为 WebGPU 1.0 Core 必需格式；不依赖 float32-filterable / bgra8unorm-storage 等可选特性；所有 textureLoad 用裸纹理（无采样器过滤）',
        recommendation: '满足 Core；若真机驱动存在兼容问题可在 Phase B 降级为「关闭遮挡剔除 + 仅颜色/深度通道」开关（已有 occlusionCulling/visibilityBuffer 开关）',
    });

    checks.push({
        id: 'precision',
        title: '精度与法线/UV 约定',
        status: 'pass',
        detail: 'Hi-Z 使用 NDC 深度相对偏置（与模型尺度无关）；法线八面体 8-bit 解码在 CPU/GPU 同公式；无 16-bit 浮点累加、无依赖 f16 的特性；visibility ID 为 27 bit 整数（不经过浮点）',
        recommendation: '真机需验证高 DPI / 小视口下 8×8 tile 与边界清零（已有 CPU tile 边界测试）',
    });

    checks.push({
        id: 'android-vm-issue-7',
        title: 'Android「半数三角形不渲染」现象（VM issue #7）',
        status: 'warn',
        detail: '本机无 Android 设备，无法实测；本仓实现不依赖逐三角形剔除/indirect-first-instance，indirect 参数固定 4 桶 baseVertex=0/512/1024/1536（有 CPU/GPU 不变量测试与回读校验）',
        recommendation: 'Phase B / #1063 在 Android Chrome/SwiftShader 真机跑 virtualMeshVerify 与截图对比；若复现优先检查 baseVertex、u16 索引打包与 storage 绑定',
    });

    checks.push({
        id: 'pipeline-bypass',
        title: '与 feng3d 阴影/后处理/天空盒统一',
        status: (input.pbr || input.shadows || input.postProcess) ? 'pass' : 'warn',
        detail: (input.pbr || input.shadows || input.postProcess)
            ? 'Phase B 最小统一：虚拟几何自阴影贴图（depth32float + sampler_comparison PCF 3×3）、HDR 场景目标 + 全屏后处理（ACES/Reinhard 色调映射 + sRGB 编码）、保留主 pass 背景/天空盒（loadOp:load + 混合）与半球环境光/解析 IBL；与 ForwardRenderer 共享阴影图集/cubemap IBL 仍为明确边界'
            : (input.visibilityBuffer
                ? 'Visibility Buffer 延迟解析（Phase A 最小闭环）当前独立于 ForwardRenderer 主 pass：不参与 feng3d 阴影贴图/后处理/天空盒，示例中虚拟几何 pass 在 main 之后独立渲染'
                : '虚拟几何当前使用独立 TSL 最小材质 pass，不参与 feng3d 阴影/后处理/天空盒'),
        recommendation: 'Phase B 已提供阴影/后处理/天空盒最小统一开关（scene.shadows/postProcess/preserveBackground + PBR 环境光）；完整共享 feng3d ForwardRenderer 管线留 Phase C（docs/virtual-mesh-quality.md Phase B 边界）',
    });

    // ---- #1061 Phase B：PBR 贴图/阴影/后处理/逐三角形剔除/画质档位 ----
    const hasBc = features.includes('texture-compression-bc');
    const hasPbr = input.pbr === true;
    const textureCount = input.textureCount ?? 0;
    const textureStored = input.textureStoredBytes ?? 0;
    const textureRaw = input.textureRawBytes ?? 0;

    checks.push({
        id: 'texture-compression-bc',
        title: 'PBR 贴图压缩（VTC1 BC1 直传 / 无 BC 特性回退 RAW 解码）',
        status: hasBc ? 'pass' : 'warn',
        detail: hasBc
            ? `支持 texture-compression-bc：BC1（baseColor/emissive）可直传 bc1-rgba-unorm(-srgb)；BC5/BC4x3 仍 CPU 解码 RGBA8${hasPbr ? `（贴图 ${textureCount} 张：${(textureStored / 1024).toFixed(1)} KiB 存储 → ${(textureRaw / 1024).toFixed(1)} KiB 解码）` : ''}`
            : `不支持 texture-compression-bc（移动端常见）：所有 VTC1 走 CPU 解码 RGBA8 回退（存储 ${(textureStored / 1024).toFixed(1)} KiB → 显存 ${(textureRaw / 1024).toFixed(1)} KiB，约 4× 放大；功能完整、无 feature 依赖）`,
        recommendation: hasBc ? '桌面/高端保持直传；BC5/BC4x3 如需省显存可扩展为 bc5/bc4 直传（后续）' : '无需阻塞：运行时自动 CPU 解码回退；低端可按 recommendQualityProfile 关闭 mipmaps/降低贴图尺寸',
    });

    checks.push({
        id: 'pbr-texture-pipeline',
        title: 'PBR 贴图采样格式/过滤/色彩空间（WebGPU 1.0 Core）',
        status: 'pass',
        detail: `baseColor/emissive 用 rgba8unorm-srgb（硬件 sRGB 解码）；normal/orm 用 rgba8unorm（线性）；采样器 linear/linear/linear mipmap + repeat + maxAnisotropy 4（不依赖 float32-filterable）；VTC1 mip 链在 CPU 端生成（rgba8 核心可渲染格式）${hasPbr ? '；当前 PBR 通道已启用' : '；当前为无贴图 Lambert 基线（可切换 PBR）'}`,
        recommendation: '保持 rgba8 + sRGB 格式；若真机驱动对 sRGB 采样有差异，可切 linear 纹理并在 shader 手动 pow(2.2)（已有 data 对象封装便于切换）',
    });

    checks.push({
        id: 'shadow-map',
        title: '方向光阴影贴图（depth32float + sampler_comparison，PCF 3×3）',
        status: 'pass',
        detail: input.shadows
            ? '已启用虚拟几何自阴影：1024×1024 depth32float 阴影贴图（4 MiB）+ sampler_comparison 3×3 PCF；偏置按纹素世界尺寸归一化（0.1×/1×/10× 尺度一致）'
            : '未启用（scene.shadows=false）；depth32float 与 comparison sampler 均为 WebGPU 1.0 Core 必需能力',
        recommendation: '低端设备建议关闭阴影或降为 512×512（见 recommendQualityProfile）；与 ForwardRenderer 共享图集留 Phase C',
    });

    checks.push({
        id: 'postprocess-hdr',
        title: 'HDR 场景目标 + 后处理链（rgba16float + 全屏色调映射/色彩空间）',
        status: 'pass',
        detail: input.postProcess
            ? '已启用：PBR 着色写 rgba16float HDR 目标（Core 可渲染格式），全屏后处理做曝光 + ACES/Reinhard 色调映射 + sRGB 编码；保留主 pass 背景时使用 loadOp:load + src-alpha 混合'
            : '未启用（默认直写画布，保持既有基线）；rgba16float 与全屏混合均为 WebGPU 1.0 Core 必需能力',
        recommendation: '低端设备可关闭后处理（降低半分辨率/带宽占用）；抗锯齿（MSAA/FXAA）留后续',
    });

    checks.push({
        id: 'triangle-culling',
        title: '逐三角形剔除 + 间接绘制（compute + DrawIndirect）',
        status: 'pass',
        detail: input.triangleCulling
            ? '已启用：compute 逐三角形剔除（退化/背面/微三角形阈值）+ 可见三角形压缩 + GPU 写 DrawIndirect 参数（3 顶点 × 可见三角形数）；compute 7 storage buffer ≤ 8 默认上限'
            : '未启用（scene.triangleCulling=false）；compute 与 DrawIndirect 均为 WebGPU 1.0 Core 必需能力',
        recommendation: '低端设备可关闭（省可见三角形缓冲 4 B/三角形）；开启时建议配合 mip/低阈值避免空洞（minPixels 默认 0.25 px²）',
    });

    const profile = recommendQualityProfile(input);

    checks.push({
        id: 'mobile-quality-profile',
        title: `建议画质档位：${profile.name}`,
        status: 'pass',
        detail: `档位 ${profile.name}（${profile.reasons.join('；')}）：遮挡剔除=${profile.occlusionCulling} 可见性缓冲=${profile.visibilityBuffer} PBR 贴图=${profile.pbrTextures} mipmap=${profile.generateMipmaps} 阴影=${profile.shadows}/${profile.shadowMapSize} 后处理=${profile.postProcess} 逐三角形剔除=${profile.triangleCulling}/${profile.triCullMinPixels}px 流式=${profile.streaming} 页池=${profile.memoryBudgetMB}MB`,
        recommendation: '按 recommendQualityProfile() 输出设置场景字段与流式预算；真机仍需按帧时/显存回读微调',
    });

    let pass = 0;
    let warn = 0;
    let fail = 0;

    for (const c of checks)
    {
        if (c.status === 'pass') pass++;
        else if (c.status === 'warn') warn++;
        else fail++;
    }

    return {
        checks,
        pass,
        warn,
        fail,
        overall: fail > 0 ? 'fail' : (warn > 0 ? 'warn' : 'pass'),
    };
}

/** 画质档位名称（低端移动 / 中端移动或集成 GPU / 桌面高端） */
export type MobileQualityProfileName = 'low' | 'medium' | 'high';

/** 画质档位建议（纯数据；可序列化到 HUD/文档） */
export interface MobileQualityProfile
{
    readonly name: MobileQualityProfileName;
    readonly reasons: readonly string[];
    readonly occlusionCulling: boolean;
    readonly visibilityBuffer: boolean;
    /** full = 全部 VTC1 贴图 + mipmap；compressed-fallback = 保留贴图但无 BC 时 CPU 解码回退、无 mipmap；none = 无贴图 */
    readonly pbrTextures: 'full' | 'compressed-fallback' | 'none';
    readonly generateMipmaps: boolean;
    readonly shadows: boolean;
    readonly shadowMapSize: number;
    readonly postProcess: boolean;
    readonly triangleCulling: boolean;
    readonly triCullMinPixels: number;
    readonly streaming: boolean;
    readonly memoryBudgetMB: number;
}

/**
 * 依据设备能力/资产规模给出推荐画质档位（纯函数，可单测；无真实 Android 设备时的降级策略口径）。
 *
 * - low：缺少 `bgra8unorm-storage`、每 stage storage < 8、或 10M+ 且未流式 / storage binding ≤ 128 MiB；
 *   关闭可见性缓冲/阴影/后处理/mipmap，保留 Hi-Z 遮挡与逐三角形剔除，强制/建议流式与 16 MB 页池；
 * - medium：storage binding < 512 MiB 或 10M+ 资产（已流式）；阴影 1024、后处理开、贴图 mipmap 开、页池 24 MB；
 * - high：其余（桌面高端）；全部画质功能开启、页池 48 MB。
 */
export function recommendQualityProfile(input: MobileCompatInput): MobileQualityProfile
{
    const features = input.features ?? [];
    const limits = input.limits ?? {};
    const hasBgraStorage = features.includes('bgra8unorm-storage');
    const maxStorageBuffers = limits.maxStorageBuffersPerShaderStage ?? 8;
    const maxBinding = limits.maxStorageBufferBindingSize ?? VM_DEFAULT_STORAGE_BUFFER_BINDING_LIMIT;
    const sourceTriangles = input.sourceTriangles ?? 0;
    const geometryBytes = input.geometryBytes ?? 0;
    const reasons: string[] = [];

    if (!hasBgraStorage) reasons.push('无 bgra8unorm-storage（移动端常见）');
    if (maxStorageBuffers < 8) reasons.push(`每 stage storage 上限 ${maxStorageBuffers} < 8`);
    if (maxBinding <= 128 * 1024 * 1024) reasons.push(`storage binding 上限 ${Math.round(maxBinding / 1024 / 1024)} MiB ≤ 128 MiB`);
    if (sourceTriangles >= 10_000_000 && !input.streaming) reasons.push(`10M+ 资产（${sourceTriangles} 三角形）未启用流式`);
    if (sourceTriangles >= 10_000_000 && input.streaming) reasons.push(`10M+ 资产（${sourceTriangles} 三角形）流式加载`);
    if (geometryBytes > 64 * 1024 * 1024) reasons.push(`几何缓冲 ${(geometryBytes / 1024 / 1024).toFixed(1)} MiB > 64 MiB`);

    const isLow = !hasBgraStorage
        || maxStorageBuffers < 8
        || (maxBinding <= 128 * 1024 * 1024 && (sourceTriangles >= 10_000_000 || geometryBytes > 64 * 1024 * 1024))
        || (sourceTriangles >= 10_000_000 && !input.streaming && geometryBytes > maxBinding);
    const isMedium = !isLow && (maxBinding < 512 * 1024 * 1024 || sourceTriangles >= 10_000_000 || geometryBytes > 64 * 1024 * 1024);

    if (reasons.length === 0) reasons.push('能力/规模满足桌面高端条件');

    if (isLow)
    {
        return {
            name: 'low',
            reasons,
            occlusionCulling: true,
            visibilityBuffer: false,
            pbrTextures: 'compressed-fallback',
            generateMipmaps: false,
            shadows: false,
            shadowMapSize: 512,
            postProcess: false,
            triangleCulling: maxStorageBuffers >= 7,
            triCullMinPixels: 0.5,
            streaming: true,
            memoryBudgetMB: 16,
        };
    }
    if (isMedium)
    {
        return {
            name: 'medium',
            reasons,
            occlusionCulling: true,
            visibilityBuffer: false,
            pbrTextures: 'full',
            generateMipmaps: true,
            shadows: true,
            shadowMapSize: 1024,
            postProcess: true,
            triangleCulling: true,
            triCullMinPixels: TRI_CULL_DEFAULT_MIN_PIXELS,
            streaming: sourceTriangles >= 10_000_000 || input.streaming === true,
            memoryBudgetMB: 24,
        };
    }

    return {
        name: 'high',
        reasons,
        occlusionCulling: true,
        visibilityBuffer: false,
        pbrTextures: 'full',
        generateMipmaps: true,
        shadows: true,
        shadowMapSize: 1024,
        postProcess: true,
        triangleCulling: true,
        triCullMinPixels: TRI_CULL_DEFAULT_MIN_PIXELS,
        streaming: input.streaming === true,
        memoryBudgetMB: 48,
    };
}

/** PBR 贴图上传路径选择（BC1 直传 vs CPU 解码 RGBA8 回退；纯函数）。 */
export function selectTextureUploadPath(
    features: readonly string[] | undefined,
    encoding: 'bc1' | 'bc5' | 'bc4x3' | 'raw',
): 'bc1-direct' | 'rgba8-cpu-decode'
{
    const hasBc = (features ?? []).includes('texture-compression-bc');

    return encoding === 'bc1' && hasBc ? 'bc1-direct' : 'rgba8-cpu-decode';
}
