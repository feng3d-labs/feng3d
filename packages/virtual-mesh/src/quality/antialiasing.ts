/**
 * 抗锯齿模式与常量（M2 #1061 Phase C）。
 *
 * - `'fxaa'`：HDR 后处理链内 FXAA（全屏片元 luma 边缘检测 + 方向搜索，无需额外 pass/纹理）；
 * - `'msaa4'`：PBR 着色目标 4× MSAA（`RenderPassDescriptor.sampleCount = 4` + 4× 深度附件，
 *   `@feng3d/webgpu` 自动创建多重采样颜色纹理并 resolve 到 HDR/画布目标）；
 * - `'none'`：默认回退，与 Phase A/B 逐像素基线一致（既有验证脚本的像素对比口径不变）。
 */

/** 抗锯齿模式 */
export type VirtualMeshAntiAliasing = 'none' | 'fxaa' | 'msaa4';

/** 所有合法抗锯齿模式（顺序：0=none / 1=fxaa / 2=msaa4） */
export const VIRTUAL_MESH_ANTIALIASING_MODES: readonly VirtualMeshAntiAliasing[] = ['none', 'fxaa', 'msaa4'];

/** FXAA 常量（与后处理着色器共用，供文档/单测/量化口径引用） */
export const VM_FXAA_EDGE_THRESHOLD_MIN = 0.0312;
export const VM_FXAA_EDGE_THRESHOLD_MAX = 0.125;
export const VM_FXAA_SUBPIXEL_QUALITY = 0.55;
export const VM_FXAA_SEARCH_STEPS = 8;

/** 解析抗锯齿模式（兼容布尔/数字/大小写/空值；未知值回退 'none'） */
export function parseAntiAliasing(value: unknown): VirtualMeshAntiAliasing
{
    if (value === true || value === 1) return 'fxaa';
    if (value === false || value === null || value === undefined) return 'none';
    const text = String(value).trim().toLowerCase();

    if (text === 'fxaa' || text === 'on' || text === '1' || text === 'true') return 'fxaa';
    if (text === 'msaa' || text === 'msaa4' || text === 'msaa4x' || text === '4x' || text === '2') return 'msaa4';
    if (text === 'none' || text === 'off' || text === '0' || text === 'false') return 'none';

    return 'none';
}

/** 模式 → 数值（0=none / 1=fxaa / 2=msaa4） */
export function antiAliasingToNumber(mode: VirtualMeshAntiAliasing): number
{
    return Math.max(0, VIRTUAL_MESH_ANTIALIASING_MODES.indexOf(mode));
}

/** 是否启用 MSAA 4×（需要 4× 颜色/深度附件；与屏幕空间 AO 不叠加，AO 自动降级关闭） */
export function isMsaaAntiAliasing(mode: VirtualMeshAntiAliasing): boolean
{
    return mode === 'msaa4';
}

/** 是否启用 FXAA 后处理（仅 `postProcess` 开启时有效） */
export function isFxaaAntiAliasing(mode: VirtualMeshAntiAliasing): boolean
{
    return mode === 'fxaa';
}

/** FXAA luma（纯函数，与着色器 `dot(rgb, vec3(0.299, 0.587, 0.114))` 一致，供离线口径/单测） */
export function fxaaLuma(r: number, g: number, b: number): number
{
    return 0.299 * r + 0.587 * g + 0.114 * b;
}
