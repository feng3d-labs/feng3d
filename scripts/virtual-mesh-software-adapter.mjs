/**
 * 识别软件 WebGPU 适配器（虚拟几何 e2e / 基准脚本共用，M2 #1063 Phase B）。
 *
 * 背景（Phase A 遗留）：旧正则 `/swiftshader|llvmpipe|software|basic render|microsoft basic|google/i`
 * 把裸 `google` 当作软件适配器判据——`google` 是厂商字段（`adapter.info.vendor`），
 * 并不等价于 SwiftShader（例如未来的硬件/虚拟化厂商或 ANGLE 组合），会把非软件环境误判降级。
 *
 * 收窄后的判据（按字段 + 显式 fallback 标记）：
 * 1. 文本/字段级软件特征：`swiftshader`、`llvmpipe`、`softpipe`、`software`、`basic render`、
 *    `microsoft basic`、独立词 `warp`（WARP 软件光栅化）、`lavapipe`（Mesa Vulkan 软件实现）；
 * 2. `isFallbackAdapter === true`（WebGPU 适配器显式回退标记，优先于字符串）；
 * 3. **不再**仅凭 `vendor=google` 判定——`google / swiftshader` 仍由第 1 条命中，
 *    `google / 某硬件架构` 不命中。
 *
 * 接受两种输入：
 * - 字符串：示例页 `adapterInfoText` 的 `vendor / architecture / device / description`；
 * - 对象：`{ vendor, architecture, device, description }` 或 `{ adapterInfo }`。
 *
 * 纯函数、零依赖，供 `e2e/virtualMesh.spec.ts`、`scripts/bench-virtual-mesh-m2.mjs` 与单测复用。
 */

/** 软件渲染适配器/后端特征（不含裸 `google`） */
const SOFTWARE_ADAPTER_PATTERN = /swiftshader|llvmpipe|softpipe|lavapipe|software|basic render|microsoft basic|\bwarp\b/i;

/**
 * @param {string | { vendor?: string; architecture?: string; device?: string; description?: string; adapterInfo?: string } | null | undefined} adapterInfo
 * @param {{ isFallbackAdapter?: boolean | null }} [options]
 * @returns {boolean}
 */
export function isSoftwareAdapter(adapterInfo, options = {})
{
    if (options && options.isFallbackAdapter === true) return true;

    let text = '';

    if (typeof adapterInfo === 'string')
    {
        text = adapterInfo;
    }
    else if (adapterInfo && typeof adapterInfo === 'object')
    {
        if (typeof adapterInfo.adapterInfo === 'string') text = adapterInfo.adapterInfo;
        else
        {
            text = [adapterInfo.vendor, adapterInfo.architecture, adapterInfo.device, adapterInfo.description]
                .map((v) => (v === undefined || v === null ? '' : String(v)))
                .join(' / ');
        }
    }

    if (!text.trim()) return false;

    return SOFTWARE_ADAPTER_PATTERN.test(text);
}

/**
 * 从示例页 `getInfo()` 返回对象提取软件适配器判定（`adapterInfo` + `isFallbackAdapter`）。
 * @param {{ adapterInfo?: string; isFallbackAdapter?: boolean }} [info]
 * @returns {boolean}
 */
export function isSoftwarePageInfo(info)
{
    if (!info) return false;

    return isSoftwareAdapter(info.adapterInfo, { isFallbackAdapter: info.isFallbackAdapter === true });
}
