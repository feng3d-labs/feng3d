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
        status: 'warn',
        detail: input.visibilityBuffer
            ? 'Visibility Buffer 延迟解析（Phase A 最小闭环）当前独立于 ForwardRenderer 主 pass：不参与 feng3d 阴影贴图/后处理/天空盒，示例中虚拟几何 pass 在 main 之后独立渲染'
            : '虚拟几何当前使用独立 TSL 最小材质 pass，不参与 feng3d 阴影/后处理/天空盒',
        recommendation: 'Phase A 文档明确旁路边界（docs/virtual-mesh-quality.md §4）；完整统一（阴影/后处理/天空盒/材质）留 #1061 Phase B',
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
