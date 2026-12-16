/**
 * Visibility Buffer 的 r32uint ID 编解码（与 GPU 着色器 `shaders/tsl/visibility.ts` 共用契约）。
 *
 * 编码：`visId = (((clusterId + 1) & 0xFFFFF) << 7) | (triIndex & 0x7F)`；
 * 0 保留为空像素；`clusterId` 范围 0..0xFFFFE，`triIndex` 范围 0..127（与 4 桶上限 128 一致）。
 */

/** 空像素值 */
export const VIS_EMPTY = 0;
/** 簇 id 位宽（20 bit，加 1 后编码避开 0） */
export const VIS_ID_CLUSTER_BITS = 20;
/** 三角形局部序号位宽（7 bit，最大 127） */
export const VIS_ID_TRI_BITS = 7;
/** 簇 id 掩码 */
export const VIS_ID_CLUSTER_MASK = 0xfffff;
/** 三角形序号掩码 */
export const VIS_ID_TRI_MASK = 0x7f;

/** 编码 visibility ID（clusterId/triIndex 越界位截断，clusterId=0xFFFFF 会回绕为 0 → 非法输入返回 0）。 */
export function encodeVisId(clusterId: number, triIndex: number): number
{
    const c = Math.floor(clusterId);
    const t = Math.floor(triIndex);

    if (!Number.isFinite(c) || !Number.isFinite(t) || c < 0 || c >= VIS_ID_CLUSTER_MASK || t < 0 || t > VIS_ID_TRI_MASK) return 0;

    return ((((c + 1) & VIS_ID_CLUSTER_MASK) << VIS_ID_TRI_BITS) | (t & VIS_ID_TRI_MASK)) >>> 0;
}

/** 解码 visibility ID；空/非法（0）返回 null。 */
export function decodeVisId(visId: number): { clusterId: number; triIndex: number } | null
{
    const v = visId >>> 0;

    if (v === 0) return null;
    // 编码仅使用低 27 bit（7 + 20）；高位保留位必须为 0
    if ((v >>> (VIS_ID_TRI_BITS + VIS_ID_CLUSTER_BITS)) !== 0) return null;
    const c = ((v >>> VIS_ID_TRI_BITS) & VIS_ID_CLUSTER_MASK);
    const clusterId = c - 1;

    if (clusterId < 0) return null;

    return { clusterId, triIndex: v & VIS_ID_TRI_MASK };
}

/** 判断 visibility ID 是否有效（非 0 且解码簇 id 非负）。 */
export function isValidVisId(visId: number): boolean
{
    return decodeVisId(visId) !== null;
}
