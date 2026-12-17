/**
 * 色调映射 / 色彩空间编码表达式辅助（TSL 表达式组合，内联进 WGSL；M2 #1061 Phase B）。
 *
 * - `acesToneMapVec3`：Narkowicz ACES 近似拟合 `(x*(2.51x+0.03))/(x*(2.43x+0.59)+0.14)`；
 * - `srgbEncodeVec3`：gamma 2.2 编码（把线性 HDR 结果编码到 bgra8unorm 画布）；
 * - PBR 片元（直写画布时内联）与后处理全屏片元（HDR 目标路径）**共用同一组公式**，
 *   保证 `postProcess` 开/关两条路径画面一致（仅差 rgba16float 量化）。
 */
import { clamp, float, pow, vec3 } from '@feng3d/tsl';

/** ACES 电影色调映射（Vec3 表达式；exposure 为标量表达式/数值） */
export function acesToneMapVec3(color: any, exposure: any = 1): any
{
    const x = color.multiply(exposure);
    const num = x.multiply(x.multiply(float(2.51)).add(float(0.03)));
    const den = x.multiply(x.multiply(float(2.43)).add(float(0.59))).add(float(0.14));

    return clamp(num.divide(den), 0, 1);
}

/** Reinhard 色调映射（Vec3 表达式；备选后处理模式，测试/低端对比用） */
export function reinhardToneMapVec3(color: any, exposure: any = 1): any
{
    const x = color.multiply(exposure);

    return clamp(x.divide(x.add(vec3(1, 1, 1))), 0, 1);
}

/** gamma 2.2 编码（Vec3 表达式；输入钳制到 [0,1]） */
export function srgbEncodeVec3(color: any): any
{
    const inv = float(1 / 2.2);

    return pow(clamp(color, 0, 1) as any, vec3(inv, inv, inv) as any) as any;
}
