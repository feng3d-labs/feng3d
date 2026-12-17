/**
 * 画布配置 usage 条件生成（M2 #1061 Phase C / #1063）。
 *
 * 背景：`WGPUCanvasContext` 原先无条件把 `STORAGE_BINDING` 并进画布 usage。
 * 桌面 Chromium 的默认画布格式是 `bgra8unorm`，该格式的存储绑定依赖可选特性
 * `bgra8unorm-storage`；Android/Dawn 上常见不支持该特性，`configure()` 会直接校验失败。
 * 本模块按「格式能力 + 设备特性 + 调用方显式请求」生成最小必要 usage：
 * - 基础：`COPY_SRC | COPY_DST | TEXTURE_BINDING | RENDER_ATTACHMENT`（与既有渲染/读回路径兼容）；
 * - `STORAGE_BINDING` 仅在调用方显式在 `configuration.usage` 中请求、且格式与设备特性允许时加入；
 * - 显式请求但设备不支持时剔除该位并返回 warning（不抛错，调用方记录原因）。
 */

/** 画布 usage 解析输入 */
export interface CanvasUsageResolutionInput
{
    /** 画布纹理格式（通常为 `navigator.gpu.getPreferredCanvasFormat()` 或显式配置） */
    readonly format: GPUTextureFormat;
    /** 设备特性集合（`GPUDevice.features` 或测试替身） */
    readonly features?: { readonly has: (name: string) => boolean } | readonly string[];
    /** 调用方显式请求的 usage（`CanvasConfiguration.usage`） */
    readonly requestedUsage?: GPUTextureUsageFlags;
}

/** 画布 usage 解析结果 */
export interface CanvasUsageResolution
{
    /** 最终并入 `GPUCanvasConfiguration.usage` 的标志位 */
    readonly usage: GPUTextureUsageFlags;
    /** 最终是否包含 `STORAGE_BINDING` */
    readonly storageBinding: boolean;
    /** 降级/剔除说明（空数组 = 无降级） */
    readonly warnings: readonly string[];
}

function hasFeature(
    features: CanvasUsageResolutionInput['features'],
    name: string,
): boolean
{
    if (!features) return false;
    if (typeof (features as { has?: unknown }).has === 'function')
    {
        return (features as { has: (feature: string) => boolean }).has(name);
    }

    return (features as readonly string[]).includes(name);
}

/** 判断格式是否可带存储绑定（WebGPU 1.0 Core：`bgra8unorm` 需可选特性 `bgra8unorm-storage`） */
export function canCanvasFormatStorage(
    format: GPUTextureFormat,
    features?: CanvasUsageResolutionInput['features'],
): boolean
{
    if (format === 'rgba8unorm') return true;
    if (format === 'bgra8unorm') return hasFeature(features, 'bgra8unorm-storage');

    // 非典型画布格式：sRGB 等变体不支持存储绑定，其余保守判定为需要特性不支持
    return false;
}

/** 解析画布 usage（纯函数；与 `WGPUCanvasContext` 共用，单测覆盖） */
export function resolveCanvasUsage(input: CanvasUsageResolutionInput): CanvasUsageResolution
{
    const warnings: string[] = [];
    const requested = input.requestedUsage ?? 0;
    const base = (GPUTextureUsage.COPY_SRC
        | GPUTextureUsage.COPY_DST
        | GPUTextureUsage.TEXTURE_BINDING
        | GPUTextureUsage.RENDER_ATTACHMENT) >>> 0;
    const wantsStorage = (requested & GPUTextureUsage.STORAGE_BINDING) !== 0;
    const storageAllowed = wantsStorage && canCanvasFormatStorage(input.format, input.features);
    let usage = (base | requested) >>> 0;

    if (wantsStorage && !storageAllowed)
    {
        usage = (usage & ~GPUTextureUsage.STORAGE_BINDING) >>> 0;
        warnings.push(`画布格式 ${input.format} 不支持 STORAGE_BINDING（需要可选特性 bgra8unorm-storage）；已按需剔除该用途`);
    }
    else if (wantsStorage)
    {
        usage = (usage | GPUTextureUsage.STORAGE_BINDING) >>> 0;
    }
    else
    {
        usage = (usage & ~GPUTextureUsage.STORAGE_BINDING) >>> 0;
    }

    return {
        usage,
        storageBinding: (usage & GPUTextureUsage.STORAGE_BINDING) !== 0,
        warnings,
    };
}
