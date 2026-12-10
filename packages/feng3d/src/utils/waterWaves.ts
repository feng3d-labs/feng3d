/**
 * 水面波浪的 CPU 侧纯函数（issue #47 阶段 1）。
 *
 * 与 `shaders/tsl/waterMaterial.ts` 共用同一套「三正弦叠加」模型：三维水面高度是
 * `Σ Aᵢ·sin(kᵢ·(dᵢ·p) - ωᵢ·t)`，法线由解析梯度得到。着色器为了单次绘制在片元里
 * 手算这三层，这里给出**可离线验证**的同一份公式——两者参数含义一致，改动时请对照修改。
 *
 * 本模块**不 import 响应式运行时 / WebGPU / 引擎核心**，是 R13 登记的纯函数层
 * （见 `scripts/pure-modules.json`）。入参必须是干净的纯数据，清洗代理由调用方负责。
 *
 * 已知限制（与着色器一致）：
 * - 只做**法线扰动**，不改顶点位置（阶段 2 才做 GPU 顶点波浪）；
 * - 不是 Gerstner 波，层与层之间只在高度上线性叠加，不处理陡峭处的自遮挡；
 * - 波浪参数没有物理单位（振幅同时充当法线扰动强度），不保证与真实水面一致。
 */

/** 最小波长（避免除零；着色器侧用 `max(u_waveLength, 0.001)` 做同样兜底）。 */
export const WATER_MIN_WAVELENGTH = 0.001;

/**
 * 三层波浪相对主参数的固定比例（着色器 `waterMaterial.ts` 里有同样的字面量）。
 *
 * 每一层相对主波浪方向旋转一个角度，并缩放波长 / 振幅 / 速度，让叠加结果不是
 * 单方向的规则条纹。角度用弧度。
 */
export const WATER_WAVE_LAYER_FACTORS = [
    { angle: 0, wavelengthScale: 1, amplitudeScale: 1, speedScale: 1 },
    { angle: 0.9, wavelengthScale: 0.63, amplitudeScale: 0.45, speedScale: 1.3 },
    { angle: -1.3, wavelengthScale: 0.41, amplitudeScale: 0.25, speedScale: 0.7 },
] as const;

/**
 * 单层波浪的参数（相位 = k·(d·p) − k·speed·t）。
 *
 * 方向由 `dirX` / `dirY` 给出（对应世界坐标的 X / Z 平面），调用方应传单位向量。
 */
export interface WaterWaveLayer
{
    readonly dirX: number;
    readonly dirY: number;
    /** 法线扰动强度（与高度振幅同值） */
    readonly amplitude: number;
    /** 波长（世界单位） */
    readonly wavelength: number;
    /** 波速（相位沿方向的推进速度，世界单位 / 秒） */
    readonly speed: number;
}

/**
 * 水面主参数：由材质 uniform 的「方向 / 振幅 / 波长 / 波速」四项生成三层波浪。
 */
export interface WaterWaveParameters
{
    /** 主波浪方向的 X 分量 */
    readonly directionX: number;
    /** 主波浪方向的 Z 分量 */
    readonly directionY: number;
    /** 法线扰动强度（<= 0 时视为平静水面） */
    readonly amplitude: number;
    /** 主波长（<= 0 时按 {@link WATER_MIN_WAVELENGTH} 处理） */
    readonly wavelength: number;
    /** 主波速（可为负数表示反向传播） */
    readonly speed: number;
}

/**
 * 纯数据三维向量（避免依赖 `@feng3d/math` 的运行时，保持本模块零依赖）。
 */
export interface WaterVec3
{
    readonly x: number;
    readonly y: number;
    readonly z: number;
}

/**
 * 由水面主参数生成三层波浪（确定性、无随机数）。
 *
 * 方向为 `(0, 0)` 时退化为沿 +X 方向；振幅为负按 0 处理；波长夹到
 * {@link WATER_MIN_WAVELENGTH}，因此不会出现除零。
 *
 * @param params 主参数
 * @returns 三层波浪参数
 */
export function waterWaveLayers(params: WaterWaveParameters): WaterWaveLayer[]
{
    const length = Math.hypot(params.directionX, params.directionY);
    const dirX = length > 1e-6 ? params.directionX / length : 1;
    const dirY = length > 1e-6 ? params.directionY / length : 0;
    const amplitude = Math.max(params.amplitude, 0);
    const wavelength = Math.max(params.wavelength, WATER_MIN_WAVELENGTH);

    return WATER_WAVE_LAYER_FACTORS.map((factor) =>
    {
        const cos = Math.cos(factor.angle);
        const sin = Math.sin(factor.angle);

        return {
            dirX: dirX * cos - dirY * sin,
            dirY: dirX * sin + dirY * cos,
            amplitude: amplitude * factor.amplitudeScale,
            wavelength: Math.max(wavelength * factor.wavelengthScale, WATER_MIN_WAVELENGTH),
            speed: params.speed * factor.speedScale,
        };
    });
}

/**
 * 单层波浪的相位：`k·(d·p) − k·speed·t`，其中 `k = 2π / 波长`。
 *
 * @param layer 单层参数
 * @param x 世界坐标 X
 * @param z 世界坐标 Z
 * @param time 时间（秒）
 * @returns 相位（弧度）
 */
export function waterWavePhase(layer: WaterWaveLayer, x: number, z: number, time: number): number
{
    const k = (Math.PI * 2) / Math.max(layer.wavelength, WATER_MIN_WAVELENGTH);

    return (layer.dirX * x + layer.dirY * z) * k - layer.speed * k * time;
}

/**
 * 水面高度（三层正弦叠加）。
 *
 * @param layers 波浪层
 * @param x 世界坐标 X
 * @param z 世界坐标 Z
 * @param time 时间（秒）
 * @returns 高度偏移（未加水面基准高度）
 */
export function waterWaveHeight(layers: readonly WaterWaveLayer[], x: number, z: number, time: number): number
{
    let height = 0;

    for (const layer of layers)
    {
        height += layer.amplitude * Math.sin(waterWavePhase(layer, x, z, time));
    }

    return height;
}

/**
 * 水面法线（高度场的解析梯度）。
 *
 * 对 `h(x, z)` 求偏导得到 `(∂h/∂x, ∂h/∂z)`，法线为 `normalize(-∂h/∂x, 1, -∂h/∂z)`。
 * 平水（层为空或振幅全 0）时返回 `(0, 1, 0)`。
 *
 * @param layers 波浪层
 * @param x 世界坐标 X
 * @param z 世界坐标 Z
 * @param time 时间（秒）
 * @returns 单位法线
 */
export function waterWaveNormal(layers: readonly WaterWaveLayer[], x: number, z: number, time: number): WaterVec3
{
    let dhdx = 0;
    let dhdz = 0;

    for (const layer of layers)
    {
        const k = (Math.PI * 2) / Math.max(layer.wavelength, WATER_MIN_WAVELENGTH);
        const cos = Math.cos(waterWavePhase(layer, x, z, time));

        dhdx += layer.amplitude * k * layer.dirX * cos;
        dhdz += layer.amplitude * k * layer.dirY * cos;
    }

    const nx = -dhdx;
    const nz = -dhdz;
    const length = Math.hypot(nx, 1, nz);

    // length >= 1（y 恒为 1），不会除零
    return { x: nx / length, y: 1 / length, z: nz / length };
}
