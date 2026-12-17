/**
 * 虚拟几何屏幕空间 GTAO 着色器（TSL 单源；M2 #1061 核心冲刺 A）。
 *
 * 两 pass（均全屏三角形 + 半分辨率 `rgba8unorm` 目标）：
 * - AO pass：由 `depth32float` 重建视空间位置/法线（相邻深度最小差方向），沿 3 组对向方向 × 4 步
 *   做 horizon 积分（XeGTAO/VM 同口径的 sin 厚度、距离衰减与对比度整形），输出 `vec4(ao, depth16.g, depth16.b, 1)`；
 * - 双边去噪 pass：5×5 可分离空间权重 × 深度双边权重（打包视深），输出模糊后的 AO。
 *
 * 绑定（AO pass）：0 vmGtaoUniforms / 1 depthTexture（depthSampler · textureLoad）。
 * 绑定（去噪 pass）：0 vmGtaoBlurUniforms / 1 aoSrc（sampler2D textureOnly · texelFetch）。
 */
import {
    abs,
    builtin,
    clamp,
    cos,
    cross,
    depthSampler,
    dot,
    exp,
    float,
    floor,
    fract,
    fragment,
    gl_Position,
    if_,
    ivec2,
    let_,
    max,
    normalize,
    return_,
    sampler2D,
    select,
    sin,
    sqrt,
    struct,
    texelFetch,
    uint,
    uniform,
    var_,
    varying,
    vec2,
    vec3,
    vec4,
    vertex,
} from '@feng3d/tsl';
import type { StructMembers, StructType } from '@feng3d/tsl';
import {
    VM_GTAO_BLUR_DEPTH_SENSITIVITY,
    VM_GTAO_BLUR_DEPTH_SIGMA,
    VM_GTAO_BLUR_WEIGHTS_1D,
    VM_GTAO_CONTRAST_MIX,
    VM_GTAO_DIRECTION_COUNT,
    VM_GTAO_FALLOFF_SCALE,
    VM_GTAO_MAX_DISTANCE_SCALE,
    VM_GTAO_MIN_AO,
    VM_GTAO_SIN_THICKNESS,
    VM_GTAO_SLICE_COUNT,
    VM_GTAO_STEPS,
} from '../../quality/gtao';

export interface VmGtaoShaderSet
{
    readonly vertex: string;
    /** 去噪 pass 顶点（与 AO pass 代码独立，避免 @feng3d/webgpu 以 vertex+fragment 缓存管线布局时的共享顶点键冲突） */
    readonly blurVertex: string;
    readonly aoFragment: string;
    readonly blurFragment: string;
}

/** AO pass uniform（48 B）：size + params + camera。 */
export function vmGtaoUniformsStruct(): StructType<StructMembers>
{
    return struct('VmGtaoUniforms', {
        /** x=aoW, y=aoH, z=fullW, w=fullH */
        size: vec4,
        /** x=radiusWorld, y=strength, z=biasWorld, w=0 */
        params: vec4,
        /** x=near, y=far, z=proj00, w=proj11 */
        camera: vec4,
    });
}

/** 双边去噪 pass uniform（32 B）：size + params。 */
export function vmGtaoBlurUniformsStruct(): StructType<StructMembers>
{
    return struct('VmGtaoBlurUniforms', {
        /** x=aoW, y=aoH, z=0, w=0 */
        size: vec4,
        /** x=blurRadiusPx, y=0, z=0, w=0 */
        params: vec4,
    });
}

const GTAO_PI = Math.PI;

/** 构建全屏三角形顶点着色器（varying `vmGtaoUv`；prefix 区分 AO / 去噪两份顶点源码）。 */
function buildVertex(prefix: string)
{
    const vid = uint(builtin('gl_VertexID'));
    const vUv = vec2(varying('vmGtaoUv', 0));

    return vertex('main', () =>
    {
        const x = let_(`${prefix}Vx`, select(vid.equals(uint(0)), float(-1.0), select(vid.equals(uint(1)), float(3.0), float(-1.0))));
        const y = let_(`${prefix}Vy`, select(vid.equals(uint(0)), float(-1.0), select(vid.equals(uint(1)), float(-1.0), float(3.0))));

        gl_Position.assign(vec4(x, y, float(0.0), float(1.0)));
        vUv.assign(vec2(x.multiply(float(0.5)).add(float(0.5)), float(0.5).subtract(y.multiply(float(0.5)))));
    });
}

/** 构建 AO pass 片元（重建法线 + horizon 积分 + 视深打包）。 */
function buildAoFragment(PostUniforms: StructType<StructMembers>)
{
    const u = PostUniforms(uniform('vmGtaoUniforms', 0, 0)) as any;
    const depthTex = depthSampler(uniform('depthTexture', 0, 1));
    const uv = vec2(varying('vmGtaoUv', 0)) as any;

    return fragment('main', () =>
    {
        const aoW = let_('gtaoAoW', u.size.x as any) as any;
        const aoH = let_('gtaoAoH', u.size.y as any) as any;
        const scaleX = let_('gtaoScaleX', (u.size.z as any).divide(u.size.x as any) as any) as any;
        const scaleY = let_('gtaoScaleY', (u.size.w as any).divide(u.size.y as any) as any) as any;
        const maxFull = let_(
            'gtaoMaxFull',
            vec2((u.size.z as any).subtract(float(1.0)) as any, (u.size.w as any).subtract(float(1.0)) as any) as any,
        ) as any;
        const px = let_('gtaoPx', uv.multiply(vec2(aoW, aoH) as any) as any) as any;
        const near = let_('gtaoNear', u.camera.x as any) as any;
        const far = let_('gtaoFar', u.camera.y as any) as any;
        const proj00 = let_('gtaoProj00', u.camera.z as any) as any;
        const proj11 = let_('gtaoProj11', u.camera.w as any) as any;
        const farMinusNear = let_('gtaoFarMinusNear', far.subtract(near) as any) as any;
        const radiusWorld = let_('gtaoRadiusWorld', u.params.x as any) as any;
        const strength = let_('gtaoStrength', u.params.y as any) as any;
        const biasWorld = let_('gtaoBiasWorld', u.params.z as any) as any;

        /** 以 AO 像素坐标（像素中心）采样全分辨率深度并线性化为正 viewZ；天空/越界返回 0 */
        const loadZ = (pxExpr: any, tag: string): any =>
        {
            const fullCoord = let_(
                `gtaoFc${tag}`,
                clamp(
                    vec2((pxExpr.x as any).multiply(scaleX) as any, (pxExpr.y as any).multiply(scaleY) as any) as any,
                    vec2(float(0.0), float(0.0)) as any,
                    maxFull as any,
                ) as any,
            ) as any;
            const d = let_(`gtaoD${tag}`, texelFetch(depthTex, ivec2(fullCoord as any) as any, 0) as any) as any;
            const denom = let_(`gtaoDen${tag}`, max(far.subtract(d.multiply(farMinusNear) as any) as any, float(1e-6) as any) as any) as any;

            return let_(
                `gtaoZ${tag}`,
                select(
                    (d as any).lessThan(float(0.99999)) as any,
                    near.multiply(far).divide(denom) as any,
                    float(0.0) as any,
                ) as any,
            ) as any;
        };

        /** 由 AO 像素坐标与正 viewZ 重建视空间位置（相机看向 -Z，P.z=-viewZ） */
        const viewPos = (pxExpr: any, z: any, tag: string): any =>
        {
            const ndcX = let_(
                `gtaoNdcX${tag}`,
                (pxExpr.x as any).divide(aoW).multiply(float(2.0)).subtract(float(1.0)) as any,
            ) as any;
            const ndcY = let_(
                `gtaoNdcY${tag}`,
                float(1.0).subtract((pxExpr.y as any).divide(aoH).multiply(float(2.0)) as any) as any,
            ) as any;

            return let_(
                `gtaoP${tag}`,
                vec3(
                    ndcX.multiply(z).divide(proj00) as any,
                    ndcY.multiply(z).divide(proj11) as any,
                    (z as any).negate() as any,
                ) as any,
            ) as any;
        };

        const z0 = loadZ(px, '0') as any;
        const isSky = (z0 as any).lessThanOrEqual(float(0.0)) as any;
        const radiusZero = (radiusWorld as any).lessThanOrEqual(float(0.0)) as any;

        if_((isSky as any).or(radiusZero as any) as any, () =>
        {
            return_(vec4(float(1.0), float(0.0), float(0.0), float(1.0)) as any);
        });

        const p0 = viewPos(px, z0, '0') as any;
        const stepX = let_('gtaoStep', float(1.0) as any) as any;
        const pxL = let_('gtaoPxL', vec2((px.x as any).subtract(stepX) as any, px.y as any) as any) as any;
        const pxR = let_('gtaoPxR', vec2((px.x as any).add(stepX) as any, px.y as any) as any) as any;
        const pxU = let_('gtaoPxU', vec2(px.x as any, (px.y as any).subtract(stepX) as any) as any) as any;
        const pxD = let_('gtaoPxD', vec2(px.x as any, (px.y as any).add(stepX) as any) as any) as any;

        const zL = loadZ(pxL, 'L') as any;
        const zR = loadZ(pxR, 'R') as any;
        const zU = loadZ(pxU, 'U') as any;
        const zD = loadZ(pxD, 'D') as any;
        // 天空邻居退回中心深度（避免轮廓处法线被背景深度拉飞）
        const zLe = let_('gtaoZLe', select((zL as any).greaterThan(float(0.0)) as any, zL, z0) as any) as any;
        const zRe = let_('gtaoZRe', select((zR as any).greaterThan(float(0.0)) as any, zR, z0) as any) as any;
        const zUe = let_('gtaoZUe', select((zU as any).greaterThan(float(0.0)) as any, zU, z0) as any) as any;
        const zDe = let_('gtaoZDe', select((zD as any).greaterThan(float(0.0)) as any, zD, z0) as any) as any;

        const useL = let_(
            'gtaoUseL',
            abs((zLe as any).subtract(z0) as any).lessThan(abs((zRe as any).subtract(z0) as any) as any) as any,
        ) as any;
        const useU = let_(
            'gtaoUseU',
            abs((zUe as any).subtract(z0) as any).lessThan(abs((zDe as any).subtract(z0) as any) as any) as any,
        ) as any;

        const pL = viewPos(pxL, zLe, 'L') as any;
        const pR = viewPos(pxR, zRe, 'R') as any;
        const pU = viewPos(pxU, zUe, 'U') as any;
        const pD = viewPos(pxD, zDe, 'D') as any;

        // dPx 恒指向视空间 +X；dPy 恒指向视空间 -Y（uv.y 向下 = 视空间 -Y）；cross(dPy, dPx) 朝向相机 +Z
        const dPx = let_('gtaoDPx', select(useL as any, (p0 as any).subtract(pL) as any, (pR as any).subtract(p0) as any) as any) as any;
        const dPy = let_('gtaoDPy', select(useU as any, (p0 as any).subtract(pU) as any, (pD as any).subtract(p0) as any) as any) as any;
        const nRaw = let_('gtaoNRaw', cross(dPy as any, dPx as any) as any) as any;
        const nLenSq = let_('gtaoNLenSq', dot(nRaw as any, nRaw as any) as any) as any;
        const nUnit = let_('gtaoNUnit', normalize(nRaw as any) as any) as any;
        const nFlip = let_('gtaoNFlip', (dot(nUnit as any, p0 as any) as any).greaterThan(float(0.0)) as any) as any;
        const nFacing = let_('gtaoNFacing', select(nFlip as any, (nUnit as any).negate() as any, nUnit) as any) as any;
        const nFallback = let_('gtaoNFallback', normalize((p0 as any).negate() as any) as any) as any;
        const N = let_(
            'gtaoN',
            select((nLenSq as any).greaterThan(float(1e-10)) as any, nFacing, nFallback) as any,
        ) as any;

        // 屏幕像素半径（半分辨率 AO 像素）
        const aoProjScale = let_('gtaoAoProj', aoH.multiply(float(0.5)).multiply(proj11) as any) as any;
        const radiusRaw = let_('gtaoRadRaw', radiusWorld.multiply(aoProjScale).divide(max(z0 as any, float(1e-4) as any) as any) as any) as any;
        const radiusPx = let_(
            'gtaoRadPx',
            clamp(radiusRaw as any, float(1.5) as any, max(float(1.5) as any, aoH.multiply(float(0.12)) as any) as any) as any,
        ) as any;

        // 世界空间距离阈值（视空间单位，半径尺度归一化）
        const radius2 = let_('gtaoR2', radiusWorld.multiply(radiusWorld) as any) as any;
        const maxR2 = let_('gtaoMaxR2', radius2.multiply(float(VM_GTAO_MAX_DISTANCE_SCALE * VM_GTAO_MAX_DISTANCE_SCALE)) as any) as any;
        const invFalloffR2 = let_(
            'gtaoInvFalloffR2',
            float(1.0).divide(
                radius2.multiply(float(VM_GTAO_FALLOFF_SCALE * VM_GTAO_FALLOFF_SCALE)) as any,
            ) as any,
        ) as any;
        const bias2 = let_(
            'gtaoBias2',
            max(biasWorld.multiply(biasWorld) as any, float(1e-10) as any) as any,
        ) as any;

        // 像素级抖动（interleaved gradient noise）+ 3 组 60° 对向方向
        const jitter = let_(
            'gtaoJitter',
            fract(
                float(52.9829189).multiply(
                    fract(dot(px as any, vec2(float(0.06711056), float(0.00583715)) as any) as any) as any,
                ) as any,
            ) as any,
        ) as any;
        const baseAngle = let_('gtaoBaseAngle', jitter.multiply(float(GTAO_PI)) as any) as any;
        const occSum = var_('gtaoOccSum', float(0.0) as any) as any;

        for (let slice = 0; slice < VM_GTAO_SLICE_COUNT; slice++)
        {
            const angle = let_(
                `gtaoAng${slice}`,
                baseAngle.add(float((slice * GTAO_PI) / 3)) as any,
            ) as any;
            const dir = let_(
                `gtaoDir${slice}`,
                vec2(cos(angle) as any, sin(angle) as any).multiply(radiusPx as any) as any,
            ) as any;
            const maxP = var_(`gtaoMaxP${slice}`, float(0.0) as any) as any;
            const maxN = var_(`gtaoMaxN${slice}`, float(0.0) as any) as any;

            for (let si = 1; si <= VM_GTAO_STEPS; si++)
            {
                // 步长二次分布（近密远疏）：stepFrac = (si - 0.35 + jitter × 0.45) × 0.25；offset = dir × stepFrac²
                const stepFrac = let_(
                    `gtaoT${slice}_${si}`,
                    float((si - 0.35) * 0.25).add(jitter.multiply(float(0.45 * 0.25)) as any) as any,
                ) as any;
                const s2 = let_(`gtaoS${slice}_${si}`, stepFrac.multiply(stepFrac) as any) as any;

                for (let signIdx = 0; signIdx < 2; signIdx++)
                {
                    const sign = signIdx === 0 ? 1 : -1;
                    const tag = `${slice}_${si}_${signIdx}`;
                    const samplePx = let_(
                        `gtaoQ${tag}`,
                        (px as any).add(dir.multiply(s2.multiply(float(sign)) as any) as any) as any,
                    ) as any;
                    const inBounds = let_(
                        `gtaoIn${tag}`,
                        (samplePx.x as any).greaterThanOrEqual(float(0.0))
                            .and((samplePx.x as any).lessThan(aoW as any))
                            .and((samplePx.y as any).greaterThanOrEqual(float(0.0)))
                            .and((samplePx.y as any).lessThan(aoH as any)) as any,
                    ) as any;
                    const zS = loadZ(samplePx, tag) as any;
                    const pS = viewPos(samplePx, zS, tag) as any;
                    const diff = let_(`gtaoDiff${tag}`, (pS as any).subtract(p0) as any) as any;
                    const d2 = let_(`gtaoD2${tag}`, dot(diff as any, diff as any) as any) as any;
                    const nd = let_(`gtaoNd${tag}`, dot(diff as any, N as any) as any) as any;
                    const ok = (inBounds as any)
                        .and((zS as any).greaterThan(float(0.0)) as any)
                        .and((d2 as any).greaterThan(bias2 as any) as any)
                        .and((d2 as any).lessThan(maxR2 as any) as any)
                        .and((nd as any).greaterThan(float(0.0)) as any) as any;
                    const sinH = let_(
                        `gtaoSin${tag}`,
                        (nd as any).divide(sqrt(max(d2 as any, float(1e-12) as any) as any) as any) as any,
                    ) as any;
                    const fall = let_(
                        `gtaoFall${tag}`,
                        clamp(
                            float(1.0).subtract((d2 as any).multiply(invFalloffR2) as any) as any,
                            float(0.0),
                            float(1.0),
                        ) as any,
                    ) as any;
                    const contrib = let_(
                        `gtaoC${tag}`,
                        select(
                            ok as any,
                            max((sinH as any).subtract(float(VM_GTAO_SIN_THICKNESS)) as any, float(0.0) as any).multiply(fall as any) as any,
                            float(0.0) as any,
                        ) as any,
                    ) as any;

                    if (sign > 0) maxP.assign(max(maxP as any, contrib as any) as any);
                    else maxN.assign(max(maxN as any, contrib as any) as any);
                }
            }
            occSum.assign((occSum as any).add(maxP as any).add(maxN as any) as any);
        }

        const invDirs = let_('gtaoInvDirs', float(1.0 / VM_GTAO_DIRECTION_COUNT) as any) as any;
        const rawAo = let_(
            'gtaoRawAo',
            clamp(
                float(1.0).subtract((occSum as any).multiply(invDirs as any).multiply(strength as any) as any) as any,
                float(VM_GTAO_MIN_AO),
                float(1.0),
            ) as any,
        ) as any;
        const sqrtRaw = let_('gtaoSqrtRaw', sqrt(rawAo as any) as any) as any;
        const shapeMix = let_(
            'gtaoShapeMix',
            sqrtRaw.multiply(float(1.0 - VM_GTAO_CONTRAST_MIX) as any)
                .add((rawAo as any).multiply(float(VM_GTAO_CONTRAST_MIX)) as any) as any,
        ) as any;
        const ao = let_('gtaoAo', (rawAo as any).multiply(shapeMix as any) as any) as any;

        // 视深打包到 GB（16-bit sqrt 空间，[0..256] 世界单位）
        const viewDist = let_('gtaoViewDist', max(z0 as any, float(0.1) as any) as any) as any;
        const normZ = let_(
            'gtaoPackNorm',
            sqrt(clamp(viewDist.multiply(float(1.0 / 256.0)) as any, float(0.0), float(1.0)) as any) as any,
        ) as any;
        const qz = let_('gtaoPackQ', floor((normZ as any).multiply(float(65535.0)).add(float(0.5)) as any) as any) as any;
        const hi = let_('gtaoPackHi', floor((qz as any).divide(float(256.0)) as any) as any) as any;
        const lo = let_(
            'gtaoPackLo',
            (qz as any).subtract((hi as any).multiply(float(256.0)) as any) as any,
        ) as any;
        const pkG = let_('gtaoPackG', (hi as any).divide(float(255.0)) as any) as any;
        const pkB = let_('gtaoPackB', (lo as any).divide(float(255.0)) as any) as any;

        return_(vec4(ao as any, pkG as any, pkB as any, float(1.0)) as any);
    });
}

/** 构建双边去噪 pass 片元（5×5 空间权重 × 深度双边权重）。 */
function buildBlurFragment(BlurUniforms: StructType<StructMembers>)
{
    const u = BlurUniforms(uniform('vmGtaoBlurUniforms', 0, 0)) as any;
    const aoSrc = sampler2D(uniform('aoSrc', 0, 1), { textureOnly: true });
    const uv = vec2(varying('vmGtaoUv', 0)) as any;

    return fragment('main', () =>
    {
        const aoW = let_('gtaoBAoW', u.size.x as any) as any;
        const aoH = let_('gtaoBAoH', u.size.y as any) as any;
        const maxC = let_(
            'gtaoBMaxC',
            vec2((aoW as any).subtract(float(1.0)) as any, (aoH as any).subtract(float(1.0)) as any) as any,
        ) as any;
        const px = let_('gtaoBPx', uv.multiply(vec2(aoW, aoH) as any) as any) as any;

        const readTexel = (pxExpr: any, ox: number, oy: number, prefix: string): any =>
        {
            const tag = `${prefix}${ox < 0 ? 'm' : ''}${Math.abs(ox)}_${oy < 0 ? 'm' : ''}${Math.abs(oy)}`;
            const c = let_(
                `gtaoBC${tag}`,
                clamp(
                    vec2(
                        (pxExpr.x as any).add(float(ox)) as any,
                        (pxExpr.y as any).add(float(oy)) as any,
                    ) as any,
                    vec2(float(0.0), float(0.0)) as any,
                    maxC as any,
                ) as any,
            ) as any;

            return let_(`gtaoBT${tag}`, texelFetch(aoSrc, ivec2(c as any) as any, 0) as any) as any;
        };

        const unpack = (texel: any, tag: string): any =>
        {
            const hi = let_(
                `gtaoBHi${tag}`,
                floor((texel.g as any).multiply(float(255.0)).add(float(0.5)) as any) as any,
            ) as any;
            const lo = let_(
                `gtaoBLo${tag}`,
                floor((texel.b as any).multiply(float(255.0)).add(float(0.5)) as any) as any,
            ) as any;
            const s = let_(
                `gtaoBS${tag}`,
                (hi as any).multiply(float(256.0)).add(lo as any).divide(float(65535.0)) as any,
            ) as any;

            return let_(
                `gtaoBZ${tag}`,
                (s as any).multiply(s as any).multiply(float(256.0)) as any,
            ) as any;
        };

        const center = readTexel(px, 0, 0, 'C') as any;
        const z0 = unpack(center, 'c') as any;

        if_((z0 as any).lessThanOrEqual(float(0.0)) as any, () =>
        {
            return_(vec4(float(1.0), float(0.0), float(0.0), float(1.0)) as any);
        });

        const invScaleZ = let_(
            'gtaoBInvScaleZ',
            float(1.0).divide(
                max(
                    (z0 as any).multiply(float(VM_GTAO_BLUR_DEPTH_SENSITIVITY)) as any,
                    float(0.25) as any,
                ) as any,
            ) as any,
        ) as any;
        const centerZ = let_('gtaoBCenterZ', z0 as any) as any;
        const accAo = var_('gtaoBAccAo', float(0.0) as any) as any;
        const accW = var_('gtaoBAccW', float(0.0) as any) as any;

        for (let dy = -2; dy <= 2; dy++)
        {
            for (let dx = -2; dx <= 2; dx++)
            {
                const tag = `L${dx < 0 ? 'm' : ''}${Math.abs(dx)}_${dy < 0 ? 'm' : ''}${Math.abs(dy)}`;
                const texel = readTexel(px, dx, dy, 'L') as any;
                const zt = dx === 0 && dy === 0 ? centerZ : unpack(texel, tag);
                const spatial = VM_GTAO_BLUR_WEIGHTS_1D[Math.abs(dx)] * VM_GTAO_BLUR_WEIGHTS_1D[Math.abs(dy)];
                const dz = let_(
                    `gtaoBDz${tag}`,
                    (zt as any).subtract(centerZ as any).multiply(invScaleZ as any) as any,
                ) as any;
                const depthW = let_(
                    `gtaoBDw${tag}`,
                    exp((dz as any).multiply(dz as any).multiply(float(-VM_GTAO_BLUR_DEPTH_SIGMA)) as any) as any,
                ) as any;
                const w = let_(
                    `gtaoBW${tag}`,
                    (depthW as any).multiply(float(spatial)) as any,
                ) as any;

                accAo.assign((accAo as any).add((texel.r as any).multiply(w as any) as any) as any);
                accW.assign((accW as any).add(w as any) as any);
            }
        }
        // 中心权重补齐（上面循环含 (0,0)，其空间权重 = 1；无需重复）

        const blurred = let_(
            'gtaoBBlurred',
            clamp(
                (accAo as any).divide(max(accW as any, float(1e-4) as any) as any) as any,
                float(0.0),
                float(1.0),
            ) as any,
        ) as any;

        return_(vec4(blurred as any, center.g as any, center.b as any, float(1.0)) as any);
    });
}

/** 构建 GTAO 顶点/AO/去噪 WGSL（单源 TSL；缓存由调用方负责）。 */
export function buildVmGtaoShaders(): VmGtaoShaderSet
{
    const aoVertex = buildVertex('gtao');
    const blurVertex = buildVertex('gtaoBlur');
    const aoUniforms = vmGtaoUniformsStruct();
    const blurUniforms = vmGtaoBlurUniformsStruct();
    const aoFragment = buildAoFragment(aoUniforms);
    const blurFragment = buildBlurFragment(blurUniforms);

    return {
        vertex: aoVertex.toWGSL(),
        blurVertex: blurVertex.toWGSL(),
        aoFragment: aoFragment.toWGSL(aoVertex),
        blurFragment: blurFragment.toWGSL(blurVertex),
    };
}
