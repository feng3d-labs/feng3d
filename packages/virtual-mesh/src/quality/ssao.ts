/**
 * 屏幕空间环境遮蔽 / 接触遮蔽最小实现参数（M2 #1061 Phase C）。
 *
 * 说明：本仓未引入完整 GTAO（需要法线/深度 G-Buffer 与多步 horizon 积分）；本批实现
 * **深度屏幕空间 AO（SSAO / 接触遮蔽）**：在后处理全屏片元中读取 depth32float 深度，
 * 以固定 12 方向邻域采样比较视空间深度差，压暗接触/凹陷区域。参数全部做尺度归一化：
 * - 世界半径 = 模型对角尺寸 × `VM_SSAO_DEFAULT_RADIUS_FACTOR`（随 `modelScale` 一起缩放）；
 * - 投影到屏幕像素半径 = `radiusWorld * projScale / viewZ`，在 0.1×/1×/10× 归一化视角下保持恒定像素半径；
 * - 规则 12 采样（黄金角螺旋）避免抖动噪声，无需额外随机纹理。
 */

/** 缺省 AO 强度（0..1；乘到 HDR 线性颜色） */
export const VM_SSAO_DEFAULT_INTENSITY = 0.75;

/** 缺省 AO 半径系数（相对模型世界对角尺寸） */
export const VM_SSAO_DEFAULT_RADIUS_FACTOR = 0.015;

/** 缺省深度偏置（视空间世界单位；避免共面自遮蔽） */
export const VM_SSAO_DEFAULT_BIAS_WORLD = 0.0025;

/** 屏幕空间半径像素上限（避免近处半径爆炸） */
export const VM_SSAO_MAX_RADIUS_PX = 48;

/** AO 采样数（着色器固定 12 方向） */
export const VM_SSAO_SAMPLE_COUNT = 12;

/** AO uniform 参数（与后处理着色器 `vmPostUniforms.params3` 对应） */
export interface SsaoUniformParams
{
    /** `[enabled(0/1), intensity, radiusWorld, biasWorld]` */
    readonly params: Float32Array;
    /** 归一化后的世界半径（0 表示无有效模型尺寸） */
    readonly radiusWorld: number;
}

/** 计算模型世界对角尺寸（由本地 AABB 最小/最大角与 modelScale 推导） */
export function computeModelDiagonalWorld(
    aabbMin: readonly [number, number, number] | ArrayLike<number>,
    aabbMax: readonly [number, number, number] | ArrayLike<number>,
    modelScale: number,
): number
{
    const scale = Number.isFinite(modelScale) && modelScale > 0 ? modelScale : 1;
    const dx = (Number(aabbMax[0]) - Number(aabbMin[0])) * scale;
    const dy = (Number(aabbMax[1]) - Number(aabbMin[1])) * scale;
    const dz = (Number(aabbMax[2]) - Number(aabbMin[2])) * scale;
    const diag = Math.hypot(dx, dy, dz);

    return Number.isFinite(diag) && diag > 1e-6 ? diag : 0;
}

/** 计算归一化 AO 世界半径（模型对角 × 系数；非有限输入安全回退 0） */
export function computeSsaoRadiusWorld(
    modelDiagonalWorld: number,
    radiusFactor = VM_SSAO_DEFAULT_RADIUS_FACTOR,
): number
{
    if (!(Number.isFinite(modelDiagonalWorld) && modelDiagonalWorld > 0)) return 0;
    const factor = Number.isFinite(radiusFactor) ? Math.max(0, radiusFactor) : VM_SSAO_DEFAULT_RADIUS_FACTOR;

    return modelDiagonalWorld * factor;
}

/** 构建 AO uniform 参数（纯函数；关闭时全 0 参数且 shader 分支跳过） */
export function buildSsaoUniformParams(input: {
    readonly enabled: boolean;
    readonly intensity?: number;
    readonly biasWorld?: number;
    readonly modelDiagonalWorld: number;
    readonly radiusFactor?: number;
}): SsaoUniformParams
{
    const intensity = Number.isFinite(input.intensity)
        ? Math.max(0, Math.min(1, input.intensity as number))
        : VM_SSAO_DEFAULT_INTENSITY;
    const bias = Number.isFinite(input.biasWorld)
        ? Math.max(0, input.biasWorld as number)
        : VM_SSAO_DEFAULT_BIAS_WORLD;
    const radiusWorld = input.enabled ? computeSsaoRadiusWorld(input.modelDiagonalWorld, input.radiusFactor) : 0;

    return {
        radiusWorld,
        params: new Float32Array([input.enabled && radiusWorld > 0 ? 1 : 0, intensity, radiusWorld, bias]),
    };
}

/**
 * 线性化 WebGPU NDC 深度（[0,1]）→ 视空间正深度 `viewZ`（同一公式见后处理着色器/文档）。
 *
 * @param depthNdc NDC 深度（[0,1]）
 * @param near 近平面
 * @param far 远平面
 */
export function linearizeViewDepth(depthNdc: number, near: number, far: number): number
{
    const d = Math.max(0, Math.min(1, Number.isFinite(depthNdc) ? depthNdc : 1));
    const n = Number.isFinite(near) && near > 0 ? near : 0.05;
    const f = Number.isFinite(far) && far > n ? far : 2000;

    return (n * f) / Math.max(f - d * (f - n), 1e-9);
}

/** 从列主序透视投影矩阵提取 near/far（与 feng3d `PerspectiveCamera` 的 [0,1] 深度约定一致） */
export function extractPerspectiveNearFar(
    projElements: ArrayLike<number>,
    fallback: readonly [number, number] = [0.1, 1000],
): readonly [number, number]
{
    if (!projElements || projElements.length < 16) return fallback;
    // 列主序：m[10] = A = far/(near-far)，m[14] = B = far*near/(near-far)
    const a = Number(projElements[10]);
    const b = Number(projElements[14]);

    if (!(Number.isFinite(a) && Number.isFinite(b)) || Math.abs(a) < 1e-12 || Math.abs(a + 1) < 1e-12)
    {
        return fallback;
    }
    const near = b / a;
    const far = (a * near) / (a + 1);

    if (!(Number.isFinite(near) && Number.isFinite(far) && near > 0 && far > near)) return fallback;

    return [near, far];
}

/**
 * CPU 参考：给定单像素深度与邻域采样深度（视空间），计算深度屏幕空间 AO（与着色器同一启发式，
 * 供单测/文档口径；不含投影半径像素化）。
 */
export function computeDepthSsaoReference(input: {
    readonly centerViewZ: number;
    readonly neighborViewZ: readonly number[];
    readonly radiusWorld: number;
    readonly biasWorld: number;
    readonly intensity: number;
}): number
{
    const r = input.radiusWorld;
    const center = input.centerViewZ;

    if (!(Number.isFinite(center) && center > 0 && r > 0 && input.intensity > 0)) return 1;
    let occlusion = 0;
    let samples = 0;

    for (let i = 0; i < input.neighborViewZ.length; i++)
    {
        const z = input.neighborViewZ[i];

        if (!(Number.isFinite(z) && z > 0)) continue;
        samples++;
        const closer = center - z;
        const dist = Math.abs(center - z);

        // 邻域比中心更近（遮挡体在前）且深度差在半径内 → 线性遮蔽贡献
        if (closer > input.biasWorld && dist < r)
        {
            occlusion += (closer - input.biasWorld) / r * (1 - dist / r * 0.5);
        }
    }
    if (samples === 0) return 1;
    const ao = 1 - Math.max(0, Math.min(1, occlusion * input.intensity / samples));

    return Math.max(0, Math.min(1, ao));
}
