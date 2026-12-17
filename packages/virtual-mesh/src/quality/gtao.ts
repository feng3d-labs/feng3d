/**
 * 屏幕空间 GTAO（Ground-Truth Ambient Occlusion，XeGTAO 思路）参数与纯函数（M2 #1061 核心冲刺 A）。
 *
 * 相对 Phase C 的深度 12 方向启发式 SSAO，本批升级为 **2-pass 半分辨率 GTAO**：
 * 1. AO pass：由 `depth32float` 重建视空间位置与法线（相邻深度最小差方向），
 *    沿 3 组对向（6 方向 = 60° 旋转的 3 个 slice）、每向 4 步做 horizon 积分，
 *    乘距离衰减与 sin 空间厚度阈值（沿用 XeGTAO/VM 口径），输出 `rgba8unorm`（R=AO，GB=16-bit 压缩视深）；
 * 2. 双边去噪 pass：5×5 空间权重 × 深度双边权重（用打包视深），输出第二张 `rgba8unorm`；
 * 3. 后处理片元用线性采样读取模糊后的 AO 乘到 HDR 颜色（关闭开关即回 Phase B/C 基线，不改画面）。
 *
 * 尺度归一化：AO 世界半径 = 模型世界对角尺寸 × `radiusFactor`（缺省 0.015，与 Phase C 同口径），
 * 0.1×/1×/10× 下屏幕像素半径一致；法线/位置/衰减全部在视空间世界单位中计算，深度压缩与双边权重无量纲。
 */

import { computeSsaoRadiusWorld, VM_SSAO_DEFAULT_INTENSITY, VM_SSAO_DEFAULT_RADIUS_FACTOR } from './ssao';

/** 3 个对向 slice（= 6 个方向） */
export const VM_GTAO_SLICE_COUNT = 3;

/** 每个方向步进次数（正反两个方向各 4 步） */
export const VM_GTAO_STEPS = 4;

/** 方向数（= SLICE_COUNT × 2） */
export const VM_GTAO_DIRECTION_COUNT = VM_GTAO_SLICE_COUNT * 2;

/** horizon 厚度阈值（sin 空间；XeGTAO/VM 同口径） */
export const VM_GTAO_SIN_THICKNESS = 0.14;

/** 距离衰减半径倍数（falloff 半径 = radius × 1.65） */
export const VM_GTAO_FALLOFF_SCALE = 1.65;

/** 最大采样距离倍数（max distance = radius × 1.8） */
export const VM_GTAO_MAX_DISTANCE_SCALE = 1.8;

/** AO 下限（避免全黑） */
export const VM_GTAO_MIN_AO = 0.08;

/** 对比度整形：`ao = raw * mix(sqrt(raw), raw, 0.30)` */
export const VM_GTAO_CONTRAST_MIX = 0.30;

/** 半分辨率比例（AO/去噪目标 = 视口 × 0.5） */
export const VM_GTAO_RESOLUTION_SCALE = 0.5;

/** 强度映射：`ssaoIntensity`（0..1）→ GTAO horizon 强度 = intensity × 1.6（缺省 0.75 → 1.2，接近 VM 1.38） */
export const VM_GTAO_STRENGTH_MULTIPLIER = 1.6;

/** 深度偏置系数（相对 AO 世界半径；避免共面自遮蔽且尺度归一化） */
export const VM_GTAO_BIAS_RADIUS_FACTOR = 0.02;

/** 双边去噪深度敏感度（`1 / max(z0 × 0.08, 0.25)`，与 VM 同口径） */
export const VM_GTAO_BLUR_DEPTH_SENSITIVITY = 0.08;

/** 双边去噪深度权重指数系数（`exp(-dz² × 2.5)`，等价 VM `exp2(-dz² × 3.6067)`） */
export const VM_GTAO_BLUR_DEPTH_SIGMA = 2.5;

/** 双边去噪 5 抽头一维空间权重（中心 ±1 ±2；可分离成 5×5） */
export const VM_GTAO_BLUR_WEIGHTS_1D: readonly number[] = [1.0, 0.6, 0.25];

/** 计算半分辨率 AO 目标尺寸（至少 1×1） */
export function computeGtaoHalfResolution(width: number, height: number): readonly [number, number]
{
    const w = Math.max(1, Math.floor(Number.isFinite(width) ? width : 1));
    const h = Math.max(1, Math.floor(Number.isFinite(height) ? height : 1));

    return [
        Math.max(1, Math.ceil(w * VM_GTAO_RESOLUTION_SCALE)),
        Math.max(1, Math.ceil(h * VM_GTAO_RESOLUTION_SCALE)),
    ];
}

/** GTAO 2-Mip 线性深度金字塔层数（对齐 VM XeGTAO 2-Mip：mip0=半分辨率、mip1=1/4 分辨率） */
export const VM_GTAO_DEPTH_MIP_COUNT = 2;

/** GTAO 2-Mip 深度金字塔显存字节（每层 rgba8unorm 打包 16-bit 线性视深：R=hi, G=lo） */
export function computeGtaoDepthPyramidMemoryBytes(width: number, height: number): number
{
    if (!(width > 0 && height > 0)) return 0;
    const [w0, h0] = computeGtaoHalfResolution(width, height);
    const [w1, h1] = computeGtaoMipResolution(w0, h0);

    return (w0 * h0 + w1 * h1) * 4;
}

/** 计算 2-Mip 深度金字塔两级尺寸：mip0=半分辨率 AO 尺寸，mip1=其 1/2（至少 1×1） */
export function computeGtaoMipResolution(width: number, height: number): readonly [number, number]
{
    const w = Math.max(1, Math.floor(Number.isFinite(width) ? width : 1));
    const h = Math.max(1, Math.floor(Number.isFinite(height) ? height : 1));

    return [Math.max(1, Math.ceil(w * 0.5)), Math.max(1, Math.ceil(h * 0.5))];
}

/** GTAO 深度金字塔两级尺寸（mip0、mip1；仅 2-Mip 模式使用） */
export function computeGtaoDepthPyramidSizes(width: number, height: number): {
    readonly mip0: readonly [number, number];
    readonly mip1: readonly [number, number];
}
{
    const mip0 = computeGtaoHalfResolution(width, height);
    const mip1 = computeGtaoMipResolution(mip0[0], mip0[1]);

    return { mip0, mip1 };
}

/** GTAO 画质模式（`2mip` = XeGTAO 2-Mip 线性深度金字塔 + LDS 共享内存双边去噪；`legacy` = 单 mip 深度 + 片段双边去噪回退） */
export type VirtualMeshGtaoMode = '2mip' | 'legacy';

/** 归一化 GTAO 模式（未知值回退默认 `2mip`） */
export function parseGtaoMode(value: unknown): VirtualMeshGtaoMode
{
    return value === 'legacy' ? 'legacy' : '2mip';
}

/** GTAO 两模式各自显存口径：2-Mip 额外包含深度金字塔（mip0+mip1），legacy 仅 AO 两张目标 */
export function computeGtaoMemoryBytesForMode(
    width: number,
    height: number,
    mode: VirtualMeshGtaoMode,
): { readonly aoTargets: number; readonly depthPyramid: number; readonly total: number }
{
    const aoTargets = computeGtaoMemoryBytes(width, height);
    const depthPyramid = mode === '2mip' ? computeGtaoDepthPyramidMemoryBytes(width, height) : 0;

    return { aoTargets, depthPyramid, total: aoTargets + depthPyramid };
}

/**
 * 计算 AO 屏幕像素半径（半分辨率 AO 像素）：`radiusWorld * (aoH × 0.5 × proj11) / viewZ`；
 * 下限 1.5 px、上限 0.12 × aoH（避免近处/超半径爆炸）。
 */
export function computeGtaoRadiusPx(
    radiusWorld: number,
    viewZ: number,
    proj11: number,
    aoHeight: number,
): number
{
    if (!(Number.isFinite(radiusWorld) && radiusWorld > 0)) return 0;
    if (!(Number.isFinite(viewZ) && viewZ > 1e-4)) return 0;
    if (!(Number.isFinite(proj11) && proj11 > 0)) return 0;
    if (!(Number.isFinite(aoHeight) && aoHeight > 0)) return 0;
    const raw = (radiusWorld * aoHeight * 0.5 * proj11) / viewZ;
    const maxPx = Math.max(1.5, aoHeight * 0.12);

    return Math.max(1.5, Math.min(maxPx, raw));
}

/** 打包视空间正深度到 16-bit 压缩两通道（GB；与着色器同公式；用于 Blur 双边权重与单测） */
export function packGtaoDepth(viewZ: number): readonly [number, number]
{
    const z = Number.isFinite(viewZ) ? Math.max(0, viewZ) : 0;
    const norm = Math.sqrt(Math.max(0, Math.min(1, z / 256)));
    const q = Math.floor(norm * 65535 + 0.5);
    const hi = Math.floor(q / 256);
    const lo = q - hi * 256;

    return [hi / 255, lo / 255];
}

/** 解包 GB 两通道 → 视空间深度（与着色器同公式） */
export function unpackGtaoDepth(g: number, b: number): number
{
    const hi = Math.floor((Number.isFinite(g) ? Math.max(0, Math.min(1, g)) : 0) * 255 + 0.5);
    const lo = Math.floor((Number.isFinite(b) ? Math.max(0, Math.min(1, b)) : 0) * 255 + 0.5);
    const s = (hi * 256 + lo) / 65535;

    return s * s * 256;
}

/** GTAO 两 pass 的 uniform 数值（每 pass 三个 vec4 或两个 vec4；与 `vmGtaoUniformsStruct` / `vmGtaoBlurUniformsStruct` 对应） */
export interface GtaoUniformValues
{
    /** AO pass：size=[aoW,aoH,fullW,fullH]；params=[radiusWorld,strength,biasWorld,0]；camera=[near,far,proj00,proj11] */
    readonly ao: {
        readonly size: Float32Array;
        readonly params: Float32Array;
        readonly camera: Float32Array;
    };
    /** 双边去噪 pass：size=[aoW,aoH,0,0]；params=[blurRadiusPx,0,0,0] */
    readonly blur: {
        readonly size: Float32Array;
        readonly params: Float32Array;
    };
    readonly halfWidth: number;
    readonly halfHeight: number;
    readonly radiusWorld: number;
    readonly strength: number;
    readonly biasWorld: number;
}

/** 构建 GTAO uniform 数值（纯函数；非有限输入安全回退，关闭/无效时 radius=0） */
export function buildGtaoUniformValues(input: {
    readonly width: number;
    readonly height: number;
    readonly modelDiagonalWorld: number;
    readonly radiusFactor?: number;
    readonly intensity?: number;
    readonly near: number;
    readonly far: number;
    readonly proj00: number;
    readonly proj11: number;
}): GtaoUniformValues
{
    const width = Math.max(1, Math.floor(Number.isFinite(input.width) ? input.width : 1));
    const height = Math.max(1, Math.floor(Number.isFinite(input.height) ? input.height : 1));
    const [halfWidth, halfHeight] = computeGtaoHalfResolution(width, height);
    const intensity = Number.isFinite(input.intensity)
        ? Math.max(0, Math.min(1, input.intensity as number))
        : VM_SSAO_DEFAULT_INTENSITY;
    const radiusFactor = Number.isFinite(input.radiusFactor)
        ? Math.max(0, input.radiusFactor as number)
        : VM_SSAO_DEFAULT_RADIUS_FACTOR;
    const radiusWorld = computeSsaoRadiusWorld(input.modelDiagonalWorld, radiusFactor);
    const strength = radiusWorld > 0 ? intensity * VM_GTAO_STRENGTH_MULTIPLIER : 0;
    const biasWorld = radiusWorld > 0 ? Math.max(radiusWorld * VM_GTAO_BIAS_RADIUS_FACTOR, 1e-5) : 0;
    const near = Number.isFinite(input.near) && input.near > 0 ? input.near : 0.05;
    const far = Number.isFinite(input.far) && input.far > near ? input.far : 2000;
    const proj00 = Number.isFinite(input.proj00) && input.proj00 > 0 ? input.proj00 : 1;
    const proj11 = Number.isFinite(input.proj11) && input.proj11 > 0 ? input.proj11 : 1;

    return {
        ao: {
            size: new Float32Array([halfWidth, halfHeight, width, height]),
            params: new Float32Array([radiusWorld, strength, biasWorld, 0]),
            camera: new Float32Array([near, far, proj00, proj11]),
        },
        blur: {
            size: new Float32Array([halfWidth, halfHeight, 0, 0]),
            params: new Float32Array([2, 0, 0, 0]),
        },
        halfWidth,
        halfHeight,
        radiusWorld,
        strength,
        biasWorld,
    };
}

/** GTAO 两张半分辨率 rgba8unorm 目标的显存字节（AO + 去噪） */
export function computeGtaoMemoryBytes(width: number, height: number): number
{
    if (!(width > 0 && height > 0)) return 0;
    const [w, h] = computeGtaoHalfResolution(width, height);

    return w * h * 4 * 2;
}
