/**
 * Hi-Z（Hierarchical-Z）保守最大深度金字塔：CPU 参考实现 + GPU 着色器共用维度/偏置契约。
 *
 * 约定（M2 #1061 Phase A）：
 * - 深度为 WebGPU 标准 NDC 深度 `[0, 1]`（0 = 近平面，1 = 远平面），空像素 = 1；
 * - 每一级 mip 存储其覆盖区域的最大深度（`max`），因此「球体最近深度 > 该区域最大深度 + 偏置」
 *   即保守判定为被完全遮挡（球体所有像素都在遮挡物之后）；
 * - 不使用任何 100 m 世界尺度假设：投影/偏置全部基于 NDC 深度与像素几何，模型尺寸只通过
 *   `modelScale` 统一缩放（对应 VM issue #9 的小物体尺度风险）。
 */
import type { VgmClusterTable } from '../format/vgm-format';

/** Hi-Z 金字塔单级（行主序，`maxDepth[y * width + x]`）。 */
export interface HizPyramidLevel
{
    readonly width: number;
    readonly height: number;
    /** 该级最大深度（`[0, 1]`；1 表示空/远平面） */
    readonly maxDepth: Float32Array;
}

/** Hi-Z 金字塔（mip 0 = 全分辨率深度，逐级 2×2 取最大直到 1×1）。 */
export interface HizPyramid
{
    readonly width: number;
    readonly height: number;
    readonly levels: readonly HizPyramidLevel[];
}

/** 球体 Hi-Z 遮挡测试所需的相机投影参数（列主序矩阵，与 WGSL mat4x4<f32> 同布局）。 */
export interface HizCamera
{
    /** 列主序 4×4 view 矩阵 */
    readonly view: ArrayLike<number>;
    /** 列主序 4×4 projection 矩阵 */
    readonly proj: ArrayLike<number>;
}

/** Hi-Z 遮挡测试选项（默认值与 shader 内常量保持一致）。 */
export interface HizOcclusionOptions
{
    /** 绝对深度偏置（NDC） */
    readonly depthBiasBase?: number;
    /** 相对深度偏置（按 `1 - maxDepth` 缩放） */
    readonly depthBiasRel?: number;
    /** 屏幕矩形向外扩张的像素保护带（保守，避免边界像素抖动） */
    readonly screenGuardPx?: number;
}

/** 默认绝对深度偏置（NDC） */
export const HIZ_DEPTH_BIAS_BASE = 1e-5;
/** 默认相对深度偏置（按 `1 - maxDepth` 缩放） */
export const HIZ_DEPTH_BIAS_REL = 5e-4;
/** 默认屏幕矩形保护带（像素） */
export const HIZ_SCREEN_GUARD_PX = 0.5;

/** 计算 mip 级数（尺寸逐级 `ceil(prev / 2)` 直到 1×1）。 */
export function hizMipCount(width: number, height: number): number
{
    let w = Math.max(1, Math.floor(width));
    let h = Math.max(1, Math.floor(height));
    let count = 1;

    while (w > 1 || h > 1)
    {
        w = Math.max(1, Math.ceil(w / 2));
        h = Math.max(1, Math.ceil(h / 2));
        count++;
    }

    return count;
}

/** 计算指定 mip 的宽高（逐级 `ceil(prev / 2)`，保证每级 2×2 归约恰好覆盖全部源 texel）。 */
export function hizMipSize(width: number, height: number, mip: number): { width: number; height: number }
{
    let w = Math.max(1, Math.floor(width));
    let h = Math.max(1, Math.floor(height));

    for (let m = 0; m < mip; m++)
    {
        w = Math.max(1, Math.ceil(w / 2));
        h = Math.max(1, Math.ceil(h / 2));
    }

    return { width: w, height: h };
}

/** 从全分辨率深度构建保守最大深度金字塔（NaN/Inf 视为空深度 `emptyDepth`）。 */
export function buildHizPyramid(depth: ArrayLike<number>, width: number, height: number, emptyDepth = 1): HizPyramid
{
    const w0 = Math.max(1, Math.floor(width));
    const h0 = Math.max(1, Math.floor(height));
    const mipCount = hizMipCount(w0, h0);
    const levels: HizPyramidLevel[] = [];
    const base = new Float32Array(w0 * h0);

    for (let y = 0; y < h0; y++)
    {
        for (let x = 0; x < w0; x++)
        {
            const raw = depth[y * w0 + x];
            const v = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : emptyDepth;

            base[y * w0 + x] = v;
        }
    }
    levels.push({ width: w0, height: h0, maxDepth: base });

    for (let m = 1; m < mipCount; m++)
    {
        const prev = levels[m - 1];
        const { width: mw, height: mh } = hizMipSize(w0, h0, m);
        const cur = new Float32Array(mw * mh);

        for (let y = 0; y < mh; y++)
        {
            // ceil 半尺寸下，每个父级 texel 覆盖最多 2×2 源 texel（与 GPU reduce 同公式）
            const sy0 = Math.min(y * 2, prev.height - 1);
            const sy1 = Math.min(y * 2 + 1, prev.height - 1);

            for (let x = 0; x < mw; x++)
            {
                const sx0 = Math.min(x * 2, prev.width - 1);
                const sx1 = Math.min(x * 2 + 1, prev.width - 1);
                let value = 0;

                for (let sy = sy0; sy <= sy1; sy++)
                {
                    for (let sx = sx0; sx <= sx1; sx++)
                    {
                        const d = prev.maxDepth[sy * prev.width + sx];

                        if (d > value) value = d;
                    }
                }
                cur[y * mw + x] = value;
            }
        }
        levels.push({ width: mw, height: mh, maxDepth: cur });
    }

    return { width: w0, height: h0, levels };
}

/** 从投影矩阵推导近平面距离：`near = proj[3][2] / proj[2][2]`（列主序索引 14 / 10）。 */
export function nearPlaneFromProjection(proj: ArrayLike<number>): number
{
    const p22 = proj[10];
    const p32 = proj[14];

    if (!Number.isFinite(p22) || Math.abs(p22) < 1e-12 || !Number.isFinite(p32)) return 1e-4;

    return Math.max(1e-6, p32 / p22);
}

/** 遮挡测试的中间结果（供 HUD/调试与单元测试断言，不参与渲染路径）。 */
export interface HizOcclusionTestResult
{
    readonly occluded: boolean;
    /** 球体投影屏幕矩形（UV，[0,1]，左上原点） */
    readonly uvMinX: number;
    readonly uvMaxX: number;
    readonly uvMinY: number;
    readonly uvMaxY: number;
    /** 选中的 mip 级 */
    readonly mip: number;
    /** 球体最近点 NDC 深度（最小深度） */
    readonly minDepth: number;
    /** 球体屏幕矩形内 Hi-Z 最大深度 */
    readonly maxDepth: number;
    /** 判定为不被遮挡的原因（调试用） */
    readonly reason: 'occluded' | 'invalid-hiz' | 'near-plane' | 'offscreen' | 'depth-before-hiz' | 'too-near';
}

/** 默认遮挡测试结果（未遮挡）。 */
function notOccluded(reason: HizOcclusionTestResult['reason']): HizOcclusionTestResult
{
    return {
        occluded: false,
        uvMinX: 0,
        uvMaxX: 0,
        uvMinY: 0,
        uvMaxY: 0,
        mip: 0,
        minDepth: 0,
        maxDepth: 1,
        reason,
    };
}

/**
 * 保守球体 Hi-Z 遮挡测试（与 GPU `occTestSphere` 同一套公式）。
 *
 * @param sphere 世界空间球体 `[cx, cy, cz, radius]`（已乘 `modelScale`）
 * @param camera view / proj 矩阵（列主序）
 * @param hiz Hi-Z 金字塔
 * @param options 偏置/保护带
 */
export function testSphereOccludedByHiz(
    sphere: readonly [number, number, number, number],
    camera: HizCamera,
    hiz: HizPyramid | null,
    options: HizOcclusionOptions = {},
): HizOcclusionTestResult
{
    if (!hiz || hiz.levels.length === 0 || hiz.width <= 0 || hiz.height <= 0) return notOccluded('invalid-hiz');

    const biasBase = options.depthBiasBase ?? HIZ_DEPTH_BIAS_BASE;
    const biasRel = options.depthBiasRel ?? HIZ_DEPTH_BIAS_REL;
    const screenGuard = options.screenGuardPx ?? HIZ_SCREEN_GUARD_PX;
    const view = camera.view;
    const proj = camera.proj;
    const cx = sphere[0];
    const cy = sphere[1];
    const cz = sphere[2];
    const r = Math.max(0, sphere[3]);

    // 世界 → 观察空间（列主序 view * vec4(c, 1)）
    const vx = view[0] * cx + view[4] * cy + view[8] * cz + view[12];
    const vy = view[1] * cx + view[5] * cy + view[9] * cz + view[13];
    const vz = view[2] * cx + view[6] * cy + view[10] * cz + view[14];
    const z = -vz;
    const near = nearPlaneFromProjection(proj);

    if (z - r <= near * (1 + 1e-4)) return notOccluded('near-plane');

    const p00 = proj[0];
    const p11 = proj[5];
    const p22 = proj[10];
    const p32 = proj[14];

    // 球体在 x/z 与 y/z 平面上的切线张角 → 保守 NDC 范围
    let minNdcX = -1;
    let maxNdcX = 1;
    const lx2 = vx * vx + z * z;

    if (lx2 > r * r && lx2 > 1e-12)
    {
        const invL = 1 / Math.sqrt(lx2);
        const ux = vx * invL;
        const uz = z * invL;
        const sinA = Math.min(1, (r * invL));
        const cosA = Math.sqrt(Math.max(0, 1 - sinA * sinA));
        const leftX = ux * cosA - uz * sinA;
        const leftZ = uz * cosA + ux * sinA;
        const rightX = ux * cosA + uz * sinA;
        const rightZ = uz * cosA - ux * sinA;

        if (leftZ > 1e-4) minNdcX = p00 * (leftX / leftZ);
        if (rightZ > 1e-4) maxNdcX = p00 * (rightX / rightZ);
    }

    let minNdcY = -1;
    let maxNdcY = 1;
    const ly2 = vy * vy + z * z;

    if (ly2 > r * r && ly2 > 1e-12)
    {
        const invL = 1 / Math.sqrt(ly2);
        const uy = vy * invL;
        const uz = z * invL;
        const sinA = Math.min(1, (r * invL));
        const cosA = Math.sqrt(Math.max(0, 1 - sinA * sinA));
        const botY = uy * cosA - uz * sinA;
        const botZ = uz * cosA + uy * sinA;
        const topY = uy * cosA + uz * sinA;
        const topZ = uz * cosA - uy * sinA;

        if (botZ > 1e-4) minNdcY = p11 * (botY / botZ);
        if (topZ > 1e-4) maxNdcY = p11 * (topY / topZ);
    }

    const hizW = hiz.width;
    const hizH = hiz.height;
    let uvMinX = Math.min(1, Math.max(0, minNdcX * 0.5 + 0.5));
    let uvMaxX = Math.min(1, Math.max(0, maxNdcX * 0.5 + 0.5));
    let uvMinY = Math.min(1, Math.max(0, 0.5 - maxNdcY * 0.5));
    let uvMaxY = Math.min(1, Math.max(0, 0.5 - minNdcY * 0.5));

    if (!(uvMaxX > uvMinX) || !(uvMaxY > uvMinY)) return notOccluded('offscreen');

    // 屏幕矩形保护带（像素 → UV；不改变 clamp 后仍保守）
    uvMinX = Math.max(0, uvMinX - screenGuard / hizW);
    uvMaxX = Math.min(1, uvMaxX + screenGuard / hizW);
    uvMinY = Math.max(0, uvMinY - screenGuard / hizH);
    uvMaxY = Math.min(1, uvMaxY + screenGuard / hizH);

    // 球体最近点（沿视线方向）的 NDC 深度
    const zNearSphere = z - r;
    const minDepth = (p22 * -zNearSphere + p32) / zNearSphere;

    if (!(minDepth > 0) || !(minDepth <= 1)) return notOccluded('too-near');

    // 选择 mip：屏幕矩形在 mip 上的宽高 ≤ ~3-4 texel（floor(log2(max/3))，保守）
    const maxRect = Math.max((uvMaxX - uvMinX) * hizW, (uvMaxY - uvMinY) * hizH);
    const maxMip = hiz.levels.length - 1;
    let mip = 0;

    if (maxRect > 3)
    {
        mip = Math.floor(Math.log2(maxRect / 3));
        mip = Math.max(1, Math.min(maxMip, mip));
    }
    const level = hiz.levels[Math.min(mip, maxMip)];
    const mw = level.width;
    const mh = level.height;
    const x0 = Math.min(mw - 1, Math.max(0, Math.floor(uvMinX * mw)));
    const x1 = Math.min(mw - 1, Math.max(0, Math.floor(uvMaxX * mw)));
    const y0 = Math.min(mh - 1, Math.max(0, Math.floor(uvMinY * mh)));
    const y1 = Math.min(mh - 1, Math.max(0, Math.floor(uvMaxY * mh)));

    let maxDepth = 0;

    for (let y = y0; y <= y1; y++)
    {
        for (let x = x0; x <= x1; x++)
        {
            const d = level.maxDepth[y * mw + x];

            if (d > maxDepth) maxDepth = d;
        }
    }

    const bias = biasBase + biasRel * Math.max(0, 1 - maxDepth);
    const occluded = minDepth > maxDepth + bias;

    return {
        occluded,
        uvMinX,
        uvMaxX,
        uvMinY,
        uvMaxY,
        mip: Math.min(mip, maxMip),
        minDepth,
        maxDepth,
        reason: occluded ? 'occluded' : (minDepth <= maxDepth + bias ? 'depth-before-hiz' : 'too-near'),
    };
}

/** 取簇按 `modelScale` 缩放后的世界空间球体。 */
export function scaledSphere(cluster: VgmClusterTable, clusterId: number, modelScale: number): [number, number, number, number]
{
    const cs = clusterId * 4;

    return [
        cluster.cullSphere[cs] * modelScale,
        cluster.cullSphere[cs + 1] * modelScale,
        cluster.cullSphere[cs + 2] * modelScale,
        cluster.cullSphere[cs + 3] * modelScale,
    ];
}
